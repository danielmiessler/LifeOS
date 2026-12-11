/**
 * @version 1.0.2.9
 * work-events — append-only event log + derived snapshot for work.json.
 *
 * Write path (writers): diff → appendWorkEvents() → foldToSnapshot() under lock.
 * Read path (readers):  readLiveRegistry() = snapshot + suffix replay. Never writes.
 * Compaction: a compacted log moves to work-events-archive/ instead of being erased.
 *
 * Replay dual-write (Replay ISA F4, ISC-35/ISC-83): after the log append succeeds,
 * each valid event is also appended to Replay as one row in stream `work`
 * (writer `lib:work-events`, class `system`, kind `event`, data = the event).
 * The first write to a record seeds it with the current registry (a `seed` reset
 * row, then one `seed-row` per session) so the `work` view
 * (LIFEOS/REPLAY/views/work.ts) starts from live state. The seed runs once per
 * record, under a lock, recorded by `<replayStateDir>/work-seeded.json`.
 * The dual-write never throws out of appendWorkEvents and never changes its return
 * value or the log write; its failures go to work-anomalies.jsonl. It runs only
 * against the live log, or wherever STATVS_DIR points, and never under `bun test`
 * without STATVS_DIR, so tests cannot touch the live record. The Replay engine is
 * loaded lazily on the first dual-write, so hooks that only read pay nothing.
 *
 * Invariants (tested in hooks/work-events.test.ts):
 *   - File order is authoritative. The reducer never sorts by timestamp.
 *   - Replay is idempotent: re-applying a suffix converges to the same state,
 *     which is what makes the compaction crash window (snapshot written, log
 *     not yet archived) safe.
 *   - A torn trailing line (crash mid-append) is skipped silently; a corrupt
 *     MIDDLE line is skipped and reported to work-anomalies.jsonl.
 *   - Events without a non-empty slug are rejected at append time.
 *
 * Concurrency primitives (first-principles checked 2026-06-10):
 *   - One appendFileSync call per event batch → O_APPEND offset placement is
 *     atomic per write() on local filesystems; no interleaved lines.
 *   - mkdir lock with mtime-based stale takeover; a skipped fold is safe
 *     because readers replay the suffix themselves.
 *   - Snapshot replace stays tmp+rename (atomic on same filesystem).
 */

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { randomUUID } from 'crypto';
import { dirname, join, resolve } from 'path';
import { invariant, InvariantViolation } from '../../LIFEOS/TOOLS/Invariant';
import { ensurePrivateDir } from './event-capture';
import { lifeosPath } from './paths';

export interface WorkEvent {
  v: 1;
  ts: string;
  slug: string;
  op: 'upsert' | 'delete';
  /** Changed/added fields for upsert. Values may legitimately be null. */
  fields?: Record<string, unknown>;
  /** Field names removed from the row (kept separate so null stays a value). */
  unset?: string[];
  /** sessionUUID when the row carries one — identity for forensics. */
  uuid?: string;
  /** Writer tag, e.g. 'ISASync', 'SessionCleanup'. (Legacy events carry 'AlgoPhase' — tool retired 2026-07-14.) */
  src: string;
}

export interface Registry {
  sessions: Record<string, any>;
}

export interface Snapshot extends Registry {
  _events_offset?: number;
  _folded_at?: string;
}

export function workEventsPath(): string {
  return lifeosPath('MEMORY', 'STATE', 'work-events.jsonl');
}
export function workSnapshotPath(): string {
  return lifeosPath('MEMORY', 'STATE', 'work.json');
}
/** Compacted logs land here, one file per compaction, so the event history survives (AD-2). */
export function workEventsArchiveDir(logPath = workEventsPath()): string {
  return join(dirname(logPath), 'work-events-archive');
}
function lockPath(logPath: string): string {
  return logPath + '.lock';
}
function anomalyPath(): string {
  return lifeosPath('MEMORY', 'OBSERVABILITY', 'work-anomalies.jsonl');
}

const LOCK_STALE_MS = 10_000;
/** Compact when the log grows past this many bytes. */
export const COMPACT_THRESHOLD_BYTES = 1_048_576;

// ── Pure core ──────────────────────────────────────────────────────────────

/**
 * Fold events onto a base registry, in the order given (file order).
 * Pure: returns a new object; never mutates `base`; never consults clocks.
 */
export function foldEvents(base: Registry, events: WorkEvent[]): Registry {
  const sessions: Record<string, any> = {};
  for (const [slug, row] of Object.entries(base.sessions || {})) {
    sessions[slug] = { ...(row as Record<string, unknown>) };
  }
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (typeof ev.slug !== 'string' || ev.slug.length === 0) continue;
    if (ev.op === 'delete') {
      delete sessions[ev.slug];
      continue;
    }
    if (ev.op === 'upsert') {
      const row = sessions[ev.slug] ?? {};
      if (ev.fields) Object.assign(row, ev.fields);
      if (Array.isArray(ev.unset)) for (const k of ev.unset) delete row[k];
      sessions[ev.slug] = row;
    }
  }
  return { sessions };
}

/**
 * Parse raw log text into events. A final unterminated line is treated as a
 * torn tail and skipped silently; any other unparseable line is an anomaly.
 */
export function parseEventLines(
  raw: string,
  onAnomaly?: (line: string, index: number) => void,
): WorkEvent[] {
  const out: WorkEvent[] = [];
  const lines = raw.split('\n');
  const lastIdx = lines.length - 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object') out.push(ev as WorkEvent);
    } catch {
      const isTornTail = i === lastIdx && !raw.endsWith('\n');
      if (!isTornTail) onAnomaly?.(line, i);
    }
  }
  return out;
}

/**
 * Field-level diff: what events turn `prev` into `next`?
 * Compares per-row, per-field (JSON-encoded equality).
 */
export function diffRegistry(prev: Registry, next: Registry, src: string): WorkEvent[] {
  const events: WorkEvent[] = [];
  const ts = new Date().toISOString();
  const prevSessions = prev.sessions || {};
  const nextSessions = next.sessions || {};

  for (const [slug, nextRow] of Object.entries(nextSessions) as [string, Record<string, unknown>][]) {
    const prevRow = (prevSessions[slug] ?? {}) as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const [k, v] of Object.entries(nextRow)) {
      // A key carried with no value (`field: x || undefined`) means the field is gone. JSON drops it
      // from `fields`, so without the unset the old value stayed in the registry for good.
      if (v === undefined) continue;
      if (JSON.stringify(prevRow[k]) !== JSON.stringify(v)) fields[k] = v;
    }
    for (const k of Object.keys(prevRow)) {
      if (nextRow[k] === undefined && prevRow[k] !== undefined) unset.push(k);
    }
    // Empty-row creation still needs an event (fc counterexample, seed
    // 1619301911: prev={}, next={"s-alpha":{}} produced zero events).
    const isNewRow = !(slug in prevSessions);
    if (!isNewRow && Object.keys(fields).length === 0 && unset.length === 0) continue;
    const ev: WorkEvent = { v: 1, ts, slug, op: 'upsert', src };
    if (Object.keys(fields).length) ev.fields = fields;
    if (unset.length) ev.unset = unset;
    const uuid = nextRow['sessionUUID'];
    if (typeof uuid === 'string' && uuid) ev.uuid = uuid;
    events.push(ev);
  }
  for (const slug of Object.keys(prevSessions)) {
    if (!(slug in nextSessions)) events.push({ v: 1, ts, slug, op: 'delete', src });
  }
  return events;
}

// ── IO layer ───────────────────────────────────────────────────────────────

function reportAnomaly(line: string, index: number, logPath: string): void {
  try {
    appendFileSync(
      anomalyPath(),
      JSON.stringify({
        ts: new Date().toISOString(),
        type: 'work-events.corrupt-line',
        log: logPath,
        index,
        line: line.slice(0, 200),
      }) + '\n',
    );
  } catch {
    /* observability must never break the write path */
  }
}

/**
 * Run `action` under the log's append lock (`<log>.append.lock`), the lock every appender holds and
 * compaction takes around the archive rename. Returns false, without running `action`, when the lock cannot be had.
 * An error thrown by `action` propagates.
 */
function withAppendLock(logPath: string, action: () => void, deadlineMs = 2000): boolean {
  let ran = false;
  try {
    const core = require('../../LIFEOS/TOOLS/lib/LedgerCore') as LedgerCoreApi;
    const r = core.withKernelLock(`${logPath}.append.lock`, () => {
      ran = true;
      action();
    }, { deadlineMs, retryMs: 2 });
    return r.ok;
  } catch (e) {
    if (ran) throw e;
    return false;
  }
}

/** Append events (single write call). Slug-less events are dropped. */
export function appendWorkEvents(events: WorkEvent[], logPath = workEventsPath()): number {
  const valid = events.filter(
    (e) => e && typeof e.slug === 'string' && e.slug.length > 0 && (e.op === 'upsert' || e.op === 'delete'),
  );
  if (valid.length === 0) return 0;
  mkdirSync(dirname(logPath), { recursive: true });
  const body = valid.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const appended = withAppendLock(logPath, () => {
    const core = require('../../LIFEOS/TOOLS/lib/LedgerCore') as LedgerCoreApi;
    if (core.tailState(logPath).torn) {
      const quarantine = join(workEventsArchiveDir(logPath), 'quarantine');
      ensurePrivateDir(quarantine);
      core.quarantineTornTail(logPath, quarantine, { fileName: () => `torn-${randomUUID()}.txt` });
    }
    // The seed and dual-write share this append's position in the log order.
    const api = replayEnabledFor(logPath) ? replaySafe(logPath) : null;
    if (api) seedSafe(api, logPath);
    appendFileSync(logPath, body);
    if (api) dualWriteToReplay(api, valid, logPath);
  });
  if (!appended) throw new Error('work-events append lock unavailable');
  return valid.length;
}

// ── Replay dual-write (ISC-35, ISC-83) ─────────────────────────────────────

type ReplayApi = typeof import('../../LIFEOS/REPLAY/lib/record');
type LedgerCoreApi = typeof import('../../LIFEOS/TOOLS/lib/LedgerCore');
/** The subset of the Replay API the dual-write uses; tests may replace it. */
export type ReplayWriter = Pick<ReplayApi, 'append' | 'statvsDir' | 'statvsStateDir'>;

const STATVS_WRITER = 'lib:work-events';
/** Work rows carry the principal's own task and criteria text, so they are personal: they never sit in a file that may leave the machine. */
const WORK_CLASS = 'personal';
let replayOverride: ReplayWriter | null = null;
let replayLoaded: ReplayWriter | null = null;

/** Test seam: replace the Replay engine (ISC-83 forces it to throw). Pass null to restore. */
export function setReplayForTest(api: ReplayWriter | null): void {
  replayOverride = api;
}

function replay(): ReplayWriter {
  if (replayOverride) return replayOverride;
  // Lazy, and the record engine only: index.ts also pulls in views and the drill, which a
  // hook never needs. Most hooks only read work.json and never load it at all.
  return (replayLoaded ??= require('../../LIFEOS/REPLAY/lib/record') as ReplayApi);
}

/** The engine, or null after recording why it would not load. Never throws. */
function replaySafe(logPath: string): ReplayWriter | null {
  try {
    return replay();
  } catch (e) {
    replayAnomaly('work-events.statvs-error', (e as Error)?.message ?? String(e), logPath);
    return null;
  }
}

function seedSafe(api: ReplayWriter, logPath: string): void {
  try {
    seedIfNeeded(api, logPath);
  } catch (e) {
    const type = e instanceof InvariantViolation ? 'work-events.statvs-invariant' : 'work-events.statvs-error';
    replayAnomaly(type, (e as Error)?.message ?? String(e), logPath);
  }
}

/**
 * Whether this append may reach Replay: the live log, or a record STATVS_DIR names explicitly.
 * Keyed on the path alone, never on who is writing: an append that lands in the live log is
 * mirrored into the live record even under a test runner, so the record never falls behind
 * the log it must equal (ISC-36). A temp log without STATVS_DIR never reaches a record.
 */
function replayEnabledFor(logPath: string): boolean {
  if (process.env.STATVS_DIR) return true;
  return resolve(logPath) === resolve(workEventsPath());
}

/** The marker that records this record has been seeded. Keyed by record dir, so a new STATVS_DIR seeds again. */
function seedMarkerPath(api: ReplayWriter): string {
  return join(api.replayStateDir(), 'work-seeded.json');
}

/** v2 markers record the seed reset row. Reseed from v1 markers to apply the current capture rules. */
const SEED_MARKER_V = 2;

/**
 * Two paths name the same record when they resolve to the same real folder. Each account slot
 * (~/.claude-slots/<id>) reaches the one record through its own symlinked path, and the marker is
 * shared, so comparing the text reseeded the whole registry on every write from another slot:
 * Repeated seeds duplicate rows and inflate the event log.
 */
export function sameRecord(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a) return false;
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

function isSeeded(api: ReplayWriter): boolean {
  try {
    const m = JSON.parse(readFileSync(seedMarkerPath(api), 'utf-8'));
    if (!m || m.v !== SEED_MARKER_V || !sameRecord(m.dir, api.replayDir())) return false;
    // The marker lives outside the record. If the segment holding the reset row is gone
    // (a rollback of the MEMORY repo, a deleted segment), the record lost its seed: seed again.
    if (typeof m.segment === 'string') {
      invariant(!m.segment.split('/').includes('..'), 'seed segment must be a path inside the record');
      // A seed written under another class (the stream moved class) is not this stream's seed.
      if (m.segment.split('/')[0] !== WORK_CLASS) return false;
      return existsSync(join(api.replayDir(), m.segment));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Seed the work stream with the current registry: a `seed` reset row, then one
 * `seed-row` per session. Per-session rows keep one refused session from losing the
 * whole seed. Called under the log's append lock and BEFORE this call's own events are
 * logged, so the registry it reads holds exactly the events whose rows are already in
 * the record, and every event row lands after the seed rows.
 */
function seedIfNeeded(api: ReplayWriter, logPath: string): void {
  if (isSeeded(api)) return;
  const core = require('../../LIFEOS/TOOLS/lib/LedgerCore') as LedgerCoreApi;
  const marker = seedMarkerPath(api);
  mkdirSync(dirname(marker), { recursive: true });
  const r = core.withKernelLock(marker + '.lock', () => {
    if (isSeeded(api)) return;
    const registry = readLiveRegistry(join(dirname(logPath), 'work.json'), logPath);
    const slugs = Object.keys(registry.sessions || {});
    const reset = api.append({
      writer: STATVS_WRITER, stream: 'work', class: WORK_CLASS, kind: 'seed',
      data: { registry: { sessions: {} }, sessions: slugs.length },
    });
    const refused: string[] = [];
    let spooled = 0;
    for (const slug of slugs) {
      const res = api.append({
        writer: STATVS_WRITER, stream: 'work', class: WORK_CLASS, kind: 'seed-row',
        data: { slug, row: registry.sessions[slug] },
      });
      if (!res.ok && 'refused' in res) refused.push(slug);
      if (!res.ok && 'spooled' in res) spooled++;
    }
    const segment = reset.ok ? segmentRel(api, reset.row) : undefined;
    const body = JSON.stringify({
      v: SEED_MARKER_V,
      dir: api.replayDir(),
      segment,
      at: new Date().toISOString(),
      reset: reset.ok ? 'ok' : 'refused' in reset ? `refused: ${reset.refused}` : 'spooled',
      sessions: slugs.length,
      refused,
      spooled,
    });
    invariant(resolve(dirname(marker)) === resolve(api.replayStateDir()), 'seed marker must live in the Replay state dir');
    const tmp = `${marker}.${process.pid}.tmp`;
    writeFileSync(tmp, body + '\n');
    renameSync(tmp, marker);
    if (refused.length > 0) {
      replayAnomaly('work-events.statvs-seed-refused', `${refused.length}/${slugs.length} sessions refused`, logPath, refused.join(','));
    }
  });
  if (!r.ok) throw new Error(`work seed lock: ${r.message}`);
}

/** The record-relative segment path a row was written to (the record's own layout). */
function segmentRel(api: ReplayWriter, row: { class: string; app?: string; ts: string; hlc: string; writer: string }): string | undefined {
  const date = new Date(Number(row.hlc.slice(0, 13))).toISOString().slice(0, 10);
  const file = `${row.writer.replace(/[^A-Za-z0-9_.-]/g, '_')}.jsonl`;
  const parts = row.class === 'customer' ? ['customer', row.app ?? '', date, file] : [row.class, date, file];
  const rel = parts.join('/');
  return existsSync(join(api.replayDir(), rel)) ? rel : undefined;
}

function replayAnomaly(type: string, message: string, logPath: string, detail?: string): void {
  try {
    appendFileSync(
      anomalyPath(),
      JSON.stringify({ ts: new Date().toISOString(), type, log: logPath, message: message.slice(0, 300), detail: detail?.slice(0, 500) }) + '\n',
    );
  } catch {
    /* observability must never break the write path */
  }
}

/**
 * Write the events to Replay. Never throws (ISC-83). An InvariantViolation is not
 * turned into a return value: it is reported to work-anomalies.jsonl as an
 * impossible state, because the work-event append it rides on already succeeded
 * and must not fail.
 */
function dualWriteToReplay(api: ReplayWriter, events: WorkEvent[], logPath: string): void {
  try {
    let refused = 0;
    let firstRefusal = '';
    for (const ev of events) {
      const res = api.append({ writer: STATVS_WRITER, stream: 'work', class: WORK_CLASS, kind: 'event', data: ev });
      if (!res.ok && 'refused' in res) {
        refused++;
        firstRefusal ||= `${ev.slug}: ${res.refused}`;
      }
    }
    if (refused > 0) replayAnomaly('work-events.statvs-refused', `${refused}/${events.length} events refused`, logPath, firstRefusal);
  } catch (e) {
    const type = e instanceof InvariantViolation ? 'work-events.statvs-invariant' : 'work-events.statvs-error';
    replayAnomaly(type, (e as Error)?.message ?? String(e), logPath);
  }
}

function readSnapshot(snapPath: string): Snapshot {
  try {
    const data = JSON.parse(readFileSync(snapPath, 'utf-8'));
    return data && data.sessions ? data : { sessions: {} };
  } catch {
    return { sessions: {} };
  }
}

/**
 * The fold's read of the snapshot. Only an absent file (ENOENT) is a quiet empty
 * registry; a file that exists but cannot be read or parsed is a problem, and the
 * fold must not publish over it (public issue #2513, @drpaulobernardy).
 */
function readSnapshotChecked(snapPath: string): { snapshot: Snapshot; problem?: string } {
  let raw: string;
  try {
    raw = readFileSync(snapPath, 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { snapshot: { sessions: {} } };
    return { snapshot: { sessions: {} }, problem: `snapshot unreadable: ${(e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message}` };
  }
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && data.sessions && typeof data.sessions === 'object') return { snapshot: data };
    return { snapshot: { sessions: {} }, problem: 'snapshot has no sessions object' };
  } catch (e) {
    return { snapshot: { sessions: {} }, problem: `snapshot unparseable: ${(e as Error)?.message}` };
  }
}

/**
 * Replay the log suffix beyond the snapshot's offset onto the snapshot.
 * If the recorded offset exceeds the log size (rotation/compaction), replay
 * from 0 — safe because the reducer is idempotent.
 */
export function replayOntoSnapshot(
  snapshot: Snapshot,
  logPath = workEventsPath(),
  onAnomaly: (line: string, index: number) => void = (line, idx) => reportAnomaly(line, idx, logPath),
): { registry: Registry; offset: number; problem?: string } {
  let size = 0;
  try {
    size = statSync(logPath).size;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { registry: { sessions: snapshot.sessions || {} }, offset: 0 };
    return { registry: { sessions: snapshot.sessions || {} }, offset: 0, problem: `event log unreadable: ${code ?? (e as Error)?.message}` };
  }
  let offset = typeof snapshot._events_offset === 'number' ? snapshot._events_offset : 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) offset = 0;
  let suffix = '';
  try {
    const buf = readFileSync(logPath);
    // Clamp the replay range to the size measured by stat() above (PR #1462, author tjkang):
    // appends can happen alongside a fold, so the file can grow between the stat and this read.
    // Replaying past the measured size while returning that smaller size as the offset would
    // double-apply the extra events on the next replay. Events in [size, buf.length) sit after
    // the returned offset, so the next fold picks them up exactly once.
    const end = Math.min(size, buf.length);
    if (offset > end) offset = 0;
    // Older snapshots may have consumed the measured length of a torn tail.
    if (offset > 0 && buf[offset - 1] !== 10) offset = buf.lastIndexOf(10, offset - 1) + 1;
    size = offset + buf.subarray(offset, end).lastIndexOf(10) + 1;
    suffix = buf.subarray(offset, size).toString('utf-8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return {
      registry: { sessions: snapshot.sessions || {} },
      offset,
      ...(code === 'ENOENT' ? {} : { problem: `event log unreadable: ${code ?? (e as Error)?.message}` }),
    };
  }
  const events = parseEventLines(suffix, onAnomaly);
  return { registry: foldEvents({ sessions: snapshot.sessions || {} }, events), offset: size };
}

/**
 * Live read: snapshot + suffix replay. NEVER writes (ISC-39): a corrupt suffix line is skipped here and
 * reported by the fold, which replays the same suffix before it moves the offset past it, so the line is
 * still reported, once per fold instead of once per read. public issue #2711, @drpaulobernardy
 */
export function readLiveRegistry(
  snapPath = workSnapshotPath(),
  logPath = workEventsPath(),
): Registry {
  const snapshot = readSnapshot(snapPath);
  return replayOntoSnapshot(snapshot, logPath, () => {}).registry;
}

/** Staleness = no progress: newest of dir mtime and heartbeat-file mtime. */
function lockAgeMs(lock: string): number {
  let newest = 0;
  try {
    newest = statSync(lock).mtimeMs;
  } catch {
    return -1; // lock gone
  }
  try {
    const hb = statSync(join(lock, '.heartbeat')).mtimeMs;
    if (hb > newest) newest = hb;
  } catch {}
  return Date.now() - newest;
}

/**
 * The lock dir carries an owner nonce (`<lock>/owner`), so a fold whose lock was taken over as stale can tell,
 * and neither publishes nor removes the new owner's lock. public issue #2711, @drpaulobernardy
 */
const LOCK_OWNER_FILE = 'owner';

/** mkdir the lock and stamp it with a fresh nonce. Returns the nonce, or null when the lock is held or unstampable. */
function claimLock(lock: string): string | null {
  try {
    mkdirSync(lock);
  } catch {
    return null;
  }
  const owner = `${process.pid}:${randomUUID()}`;
  try {
    writeFileSync(join(lock, LOCK_OWNER_FILE), owner);
    return owner;
  } catch {
    // A lock nobody can prove they own would block every later release; give it up and skip this fold.
    try {
      rmSync(lock, { recursive: true, force: true });
    } catch {}
    return null;
  }
}

function acquireLock(lock: string): string | null {
  const owner = claimLock(lock);
  if (owner) return owner;
  const age = lockAgeMs(lock);
  if (age === -1 || age > LOCK_STALE_MS) {
    // Stale (no heartbeat for LOCK_STALE_MS) or vanished — take over.
    try {
      rmSync(lock, { recursive: true, force: true });
    } catch {}
    return claimLock(lock);
  }
  return null;
}

function holdsLock(lock: string, owner: string): boolean {
  try {
    return readFileSync(join(lock, LOCK_OWNER_FILE), 'utf-8') === owner;
  } catch {
    return false;
  }
}

/** Refresh the heartbeat, only while this fold still owns the lock. False = the lock was taken over. */
function heartbeatLock(lock: string, owner: string): boolean {
  if (!holdsLock(lock, owner)) return false;
  try {
    writeFileSync(join(lock, '.heartbeat'), String(Date.now()));
  } catch {}
  return true;
}

/** Remove the lock only when it is still ours; a lock taken over as stale belongs to its new owner. */
function releaseLock(lock: string, owner: string): void {
  if (!holdsLock(lock, owner)) return;
  try {
    rmSync(lock, { recursive: true, force: true });
  } catch {}
}

/**
 * Fold appended events into the snapshot (tmp+rename), under the mkdir lock.
 * On contention the fold is skipped — events stay in the log and the next
 * writer (or any live reader) picks them up. Compacts the log past the
 * threshold: snapshot is rewritten at offset 0 FIRST, then the log archived;
 * a crash between the two double-applies an idempotent suffix (converges).
 */
export function foldToSnapshot(
  snapPath = workSnapshotPath(),
  logPath = workEventsPath(),
  thresholdBytes = COMPACT_THRESHOLD_BYTES,
): boolean {
  const lock = lockPath(logPath);
  const owner = acquireLock(lock);
  if (!owner) return false;
  // Heartbeat: refreshed after every step, so "stale" means "no progress for 10s",
  // not "acquired 10s ago". Each refresh first checks the owner nonce: a fold
  // whose lock was taken over anyway (one step ran past 10s) stops before it
  // publishes, and its release leaves the new owner's lock alone.
  // public issue #2711, @drpaulobernardy
  const lockLost = (step: string): boolean => {
    if (heartbeatLock(lock, owner)) return false;
    replayAnomaly('work-events.fold-lock-lost', `fold lock taken over before ${step}`, logPath, lock);
    return true;
  };
  try {
    if (lockLost('the snapshot read')) return false;
    const { snapshot, problem: snapProblem } = readSnapshotChecked(snapPath);
    if (snapProblem) {
      replayAnomaly('work-events.fold-skipped', snapProblem, logPath, snapPath);
      return false;
    }
    if (lockLost('the replay')) return false;
    const { registry, offset, problem } = replayOntoSnapshot(snapshot, logPath);
    if (problem) {
      replayAnomaly('work-events.fold-skipped', problem, logPath, logPath);
      return false;
    }
    if (lockLost('the publish')) return false;
    const next: Snapshot = {
      sessions: registry.sessions,
      _events_offset: offset,
      _folded_at: new Date().toISOString(),
    };
    const publish = (value: Snapshot): void => {
      mkdirSync(dirname(snapPath), { recursive: true });
      const tmp = snapPath + '.tmp';
      writeFileSync(tmp, JSON.stringify(value, null, 2));
      renameSync(tmp, snapPath);
    };
    if (offset > thresholdBytes) {
      let lost = false;
      if (withAppendLock(logPath, () => {
        lost = lockLost('the compaction');
        if (lost) return;
        publish({ ...next, _events_offset: 0 });
        archiveCompactedLog(logPath, offset);
      })) return !lost;
    }
    // Monotonic publish guard: if a concurrent folder (double-steal window)
    // already published a snapshot with a HIGHER offset against the same log,
    // renaming ours over it would regress state. Compaction (offset 0 +
    // truncate) is exempt — it deliberately resets the offset.
    const current = readSnapshot(snapPath) as Snapshot;
    if (typeof current._events_offset === 'number' &&
        current._events_offset !== snapshot._events_offset && current._events_offset > offset) {
      return false;
    }
    if (lockLost('the snapshot publish')) return false;
    publish(next);
    return true;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    return false;
  } finally {
    releaseLock(lock, owner);
  }
}

/**
 * Move a compacted log into the archive instead of erasing it. Appends do not take
 * the fold lock, so events written after the fold measured `foldedBytes` are
 * copied into the fresh log, where the offset-0 snapshot will replay them. Those
 * few boundary events then sit in both files; replay is idempotent. The archive and
 * the swap run under the append lock, which appenders hold, so an append cannot finish
 * into the archived file after the copy has read it.
 *
 * Crash safety: the archive is a hard link (a copy where links are unsupported) taken
 * while the live log stays in place, and the fresh log replaces it by one atomic
 * rename. A crash at any point leaves either the full old log or the fresh log at
 * `logPath`, never neither, so no event lives only in the archive; a crash before
 * the swap just replays the full log onto the offset-0 snapshot, which converges.
 */
function archiveCompactedLog(logPath: string, foldedBytes: number): void {
  const dir = workEventsArchiveDir(logPath);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = join(dir, `work-events-${stamp}-${process.pid}.jsonl`);
  invariant(!existsSync(dest), `work-events archive already exists: ${dest}`);
  try {
    linkSync(logPath, dest);
  } catch {
    copyFileSync(logPath, dest);
  }
  // Always recreate the log, even empty, by rename over the old one: readers that stat it never see it missing.
  const tmp = `${logPath}.compact-${process.pid}.tmp`;
  writeFileSync(tmp, readFileSync(logPath).subarray(foldedBytes));
  renameSync(tmp, logPath);
}
