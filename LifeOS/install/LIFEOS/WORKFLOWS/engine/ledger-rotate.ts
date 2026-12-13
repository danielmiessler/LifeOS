/**
 * Run-ledger rotation (ERR-20261211-043958-e0c4): rows older than the retention window move from `runs.jsonl` into
 * gzipped archives beside it, so the ledger stops growing without bound (790 MB on 2026-12-10, about 14,000 rows and
 * 10 MB a day). Nothing a reader relies on changes:
 *
 *   - Only a prefix of whole lines leaves, and never past the occurrence index's covered boundary (which is itself
 *     before the 16 MB tail `readLedger` reads). Every archived occurrence is already in the index, so ISC-341 still
 *     refuses it, and every tail reader (workflow runs, Pulse, the streak and rate alarms, Relay) sees the same rows.
 *   - The byte-offset caches beside the ledger (the evidence index ISC-84 reads, the trailing-30-day stats index, the
 *     occurrence index's boundary) are brought up to date first and then shifted by the bytes removed, so the evidence
 *     index keeps whole-history run counts and last runs (Review's Health.ts and Vigil read it) and nothing rescans.
 *     A cache whose offset cannot be shifted is deleted, and its reader rebuilds it from the kept rows.
 *   - The file is never missing: the kept rows are copied to a temp file, which replaces the ledger by rename. Appenders
 *     open by path for every row, so a row appended to the old file after the last copy is caught by a re-read of the
 *     old inode after a short settle and appended to the new file (the move-aside approach in TOOLS/lib/JsonlPrune.ts
 *     would leave a moment with no ledger, in which a dedup check reads nothing).
 *
 * Archives use JsonlPrune's naming (`runs.before-<cutoff day>.<ms>-<uuid>.jsonl.gz`) in `archive/` beside the
 * ledger, one gzip member per chunk, so `gunzip -c` reads them whole. The dispatcher calls `rotateLedgerIfDue` once a
 * pass; it does the work at most once a day, a bounded amount per pass, under an exclusive lock.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { invariant } from "../../TOOLS/Invariant.ts";
import { ensureInside, evidenceIndexPath, indexOccurrencesBeforeTail, ledgerEvidence, occurrenceIndexDir, writeFileAtomic } from "./ledger.ts";

/** How long a run's ledger row stays in runs.jsonl. The ISA names no retention for the ledger; 30 days covers the trailing-30-day stats (ISC-146). */
export const LEDGER_RETENTION_DAYS = 30;
/** Rotation runs at most this often. */
export const ROTATE_EVERY_MS = 24 * 60 * 60_000;
/** The most bytes one rotation archives, so a pass of the dispatcher stays short; a capped rotation is due again next pass. */
export const ROTATE_MAX_BYTES = 128 * 1024 * 1024;
/** How long the old file is given for an append already holding it to land, before its tail is re-read. */
export const SETTLE_MS = 250;
const CHUNK = 16 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;
const LOCK_STALE_MS = 60 * 60_000;
const FINISHED = /"finished_at":"([^"\\]+)"/;

export const archiveDirOf = (ledger: string): string => join(dirname(ledger), "archive");
/** The byte-offset caches beside a ledger; each holds `bytes`, the ledger offset it has read to. */
export const offsetCaches = (ledger: string): string[] => [evidenceIndexPath(ledger), `${ledger}.stats.json`, join(occurrenceIndexDir(ledger), "covered.json")];

export interface RotateReport {
  archivedRows: number;
  /** Bytes removed from the front of the ledger; every byte offset into the old file moves down by this much. */
  shift: number;
  archive: string | null;
  /** Rows appended to the old file after the last copy, re-read and appended to the new one. */
  lateBytes: number;
  /** True when the cap stopped it short of the cutoff, so more is due. */
  capped: boolean;
  skipped?: string;
}

const none = (skipped: string): RotateReport => ({ archivedRows: 0, shift: 0, archive: null, lateBytes: 0, capped: false, skipped });

function readAt(fd: number, from: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, from + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

/** Copies `[from, to)` of `src` to the end of `dst` in chunks. */
function copyRange(src: number, dst: number, from: number, to: number): void {
  for (let at = from; at < to; at += CHUNK) {
    const part = readAt(src, at, Math.min(CHUNK, to - at));
    invariant(part.length === Math.min(CHUNK, to - at), "Ledger shrank while it was being copied");
    writeSync(dst, part);
  }
}

/**
 * The end of the longest prefix of whole lines that finished before `cutoff` and ends at or before `limit`. A line with
 * no readable finish time inside the prefix goes with it (no reader can use it); the first line at or after the cutoff
 * ends the prefix, since the ledger is appended as runs finish.
 */
export function archiveBoundary(fd: number, size: number, cutoff: number, limit: number): { end: number; rows: number; capped: boolean } {
  let end = 0, rows = 0, at = 0;
  let carry = Buffer.alloc(0);
  while (at < size) {
    const chunk = readAt(fd, at, Math.min(CHUNK, size - at));
    const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    const bufStart = at - carry.length;
    at += chunk.length;
    let lineStart = 0;
    for (let nl = buf.indexOf(10, lineStart); nl >= 0; nl = buf.indexOf(10, lineStart)) {
      const lineEnd = bufStart + nl + 1;
      if (lineEnd > limit) return { end, rows, capped: true };
      const m = buf.toString("latin1", lineStart, Math.min(nl, lineStart + 4096)).match(FINISHED);
      const t = m ? Date.parse(m[1]!) : Number.NaN;
      if (Number.isFinite(t) && t >= cutoff) return { end, rows, capped: false };
      end = lineEnd;
      rows++;
      lineStart = nl + 1;
    }
    carry = Buffer.from(buf.subarray(lineStart));
    if (chunk.length === 0) break;
  }
  return { end, rows, capped: false };
}

/** Moves one offset cache down by `shift`; a cache that read less than the removed prefix, or past what was copied, is deleted. */
function shiftCache(path: string, shift: number, copiedEnd: number): void {
  if (!existsSync(path)) return;
  let saved: { bytes?: unknown } | null = null;
  try { saved = JSON.parse(readFileSync(path, "utf8")) as { bytes?: unknown }; } catch { saved = null; }
  const bytes = saved?.bytes;
  if (saved && Number.isInteger(bytes) && (bytes as number) >= shift && (bytes as number) <= copiedEnd) {
    writeFileAtomic(path, JSON.stringify({ ...saved, bytes: (bytes as number) - shift }));
  } else {
    unlinkSync(path);
  }
}

/**
 * Archives the rows that finished more than `retentionDays` ago, up to `maxBytes`. See the file comment for what each
 * step keeps true. `afterSwap` runs right after the rename (tests use it to append to the old file as a late writer).
 */
export function rotateLedger(ledger: string, o: { now: Date; retentionDays?: number; maxBytes?: number; settleMs?: number; afterSwap?: () => void }): RotateReport {
  const retention = o.retentionDays ?? LEDGER_RETENTION_DAYS;
  invariant(Number.isFinite(retention) && retention > 0, "Ledger retention must be a positive number of days");
  invariant(ledger.endsWith(".jsonl"), `Ledger path must be a .jsonl file: ${ledger}`);
  if (!existsSync(ledger)) return none("no ledger");
  if (lstatSync(ledger).isSymbolicLink()) return none("the ledger is a symlink; a rename would replace the link, not the file");
  const cutoff = o.now.getTime() - retention * DAY_MS;

  // Every cache first reads through the old rows, so shifting it later keeps what they counted.
  const covered = indexOccurrencesBeforeTail(ledger);
  ledgerEvidence(ledger);
  let evidenceBytes = 0;
  try { evidenceBytes = (JSON.parse(readFileSync(evidenceIndexPath(ledger), "utf8")) as { bytes: number }).bytes; } catch { evidenceBytes = 0; }
  const limit = Math.min(covered, Number.isInteger(evidenceBytes) ? evidenceBytes : 0, o.maxBytes ?? ROTATE_MAX_BYTES);

  const dir = dirname(ledger);
  const archiveDir = archiveDirOf(ledger);
  const old = openSync(ledger, "r");
  try {
    const size = fstatSync(old).size;
    const cut = archiveBoundary(old, size, cutoff, limit);
    if (cut.end === 0) return none(cut.capped ? "nothing old enough sits before the indexed boundary" : "nothing older than the retention window");

    mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    ensureInside(dir, join(archiveDir, "x"), "Ledger archive");
    const mode = statSync(ledger).mode & 0o666;
    const archive = join(archiveDir, `${basename(ledger, ".jsonl")}.before-${new Date(cutoff).toISOString().slice(0, 10)}.${o.now.getTime()}-${randomUUID()}.jsonl.gz`);
    const out = openSync(archive, "wx", mode & 0o600);
    try {
      for (let at = 0; at < cut.end; at += CHUNK) writeSync(out, gzipSync(readAt(old, at, Math.min(CHUNK, cut.end - at))));
    } finally {
      closeSync(out);
    }
    invariant(statSync(archive).size > 0, `Empty ledger archive written: ${archive}`);

    // The kept rows go to a temp file that replaces the ledger by rename, so the ledger path always names a whole file.
    const tmp = join(dir, `.${basename(ledger)}.rotate-${randomUUID()}.tmp`);
    const next = openSync(tmp, "wx", mode);
    let copied = cut.end;
    try {
      for (let pass = 0; pass < 10; pass++) {
        const now = fstatSync(old).size;
        if (now === copied && pass > 0) break;
        copyRange(old, next, copied, now);
        copied = now;
      }
      invariant(fstatSync(next).size === copied - cut.end, "Rotated ledger is not the kept rows byte for byte");
    } catch (error) {
      closeSync(next);
      unlinkSync(tmp);
      throw error;
    }
    closeSync(next);
    renameSync(tmp, ledger);
    for (const cache of offsetCaches(ledger)) shiftCache(cache, cut.end, copied);
    o.afterSwap?.();

    // An append that opened the old file before the rename lands there; give it a moment, then carry it over.
    Bun.sleepSync(o.settleMs ?? SETTLE_MS);
    const finalOld = fstatSync(old).size;
    const late = finalOld > copied ? readAt(old, copied, finalOld - copied) : Buffer.alloc(0);
    if (late.length) appendFileSync(ledger, late);
    // Capped means the byte cap stopped it, so more is due next pass; a stop at the indexed boundary waits for the ledger to grow.
    const capped = cut.capped && (o.maxBytes ?? ROTATE_MAX_BYTES) < Math.min(covered, evidenceBytes);
    return { archivedRows: cut.rows, shift: cut.end, archive, lateBytes: late.length, capped };
  } finally {
    closeSync(old);
  }
}

/**
 * Rotates when a day has passed since the last rotation (stamp file in the archive directory, as store.ts stamps its
 * prune) or the last one was capped. One rotator at a time: an exclusive lock file, taken over after an hour.
 */
export function rotateLedgerIfDue(ledger: string, now: Date = new Date(), o: { everyMs?: number; retentionDays?: number; maxBytes?: number } = {}): RotateReport | null {
  if (!existsSync(ledger)) return null;
  const archiveDir = archiveDirOf(ledger);
  const stamp = join(archiveDir, ".last-rotate");
  const lock = join(archiveDir, ".rotating");
  const t = now.getTime();
  if (existsSync(stamp) && t - statSync(stamp).mtimeMs < (o.everyMs ?? ROTATE_EVERY_MS) && readFileSync(stamp, "utf8").trim() !== "capped") return null;
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  ensureInside(dirname(ledger), lock, "Ledger rotation lock");
  if (existsSync(lock) && t - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    return null; // another rotator holds it
  }
  try {
    const report = rotateLedger(ledger, { now, retentionDays: o.retentionDays, maxBytes: o.maxBytes });
    writeFileSync(stamp, report.capped ? "capped" : now.toISOString());
    utimesSync(stamp, t / 1000, t / 1000);
    return report;
  } finally {
    unlinkSync(lock);
  }
}
