/** Vigil Pulse module — read-only local event surface. @version 0.0.9.0 */
import "../../TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pulsePort } from "../lib/module-caller";
const policyPath = join(import.meta.dir, "../../VIGIL/Policy.ts");
const adaptersPath = join(import.meta.dir, "../../VIGIL/adapters/index.ts");
const policyModule = existsSync(policyPath) ? await import(policyPath) : undefined;
const adaptersModule = existsSync(adaptersPath) ? await import(adaptersPath) : undefined;
const REGISTERED_ADAPTERS: string[] = adaptersModule?.REGISTERED_ADAPTERS ?? [];
const registryPath = join(import.meta.dir, "../../WATCHES/lib/registry.ts"), heartbeatsPath = join(import.meta.dir, "../../VIGIL/Heartbeats.ts");
const registryModule = existsSync(registryPath) ? await import(registryPath) : undefined;
const heartbeatsModule = existsSync(heartbeatsPath) ? await import(heartbeatsPath) : undefined;
/** The watch registry as source to cadence in minutes, read per compose so a watch added or removed shows at once. An unreadable registry yields no watch rows rather than breaking the page. */
function watchCadences(): Map<string, number | null> { const out = new Map<string, number | null>(); try { const reg = registryModule?.loadRegistry?.() as { watches: Record<string, { cadence_minutes?: number; interval_seconds?: number }> } | undefined; for (const [name, entry] of Object.entries(reg?.watches ?? {})) out.set(`watch-${name}`, typeof entry.cadence_minutes === "number" ? entry.cadence_minutes : typeof entry.interval_seconds === "number" ? entry.interval_seconds / 60 : null); } catch { /* no watch rows */ } return out; }
const emitPath = join(import.meta.dir, "../../VIGIL/Emit.ts");
const emitModule = existsSync(emitPath) ? await import(emitPath) : undefined;
/** While the page is open, Pulse reads the store's /stats itself this often, so the database figures move between five-minute ticks. */
const LIVE_PROBE_MS = 15_000;
type LiveProbe = { checked_at: string; reachable: boolean; rows: number | null; latency_ms: number; stats: Record<string, unknown> | null };
const live: { last: LiveProbe | null; history: Array<{ ts: string; ok: boolean; latency_ms: number; query_ms: number | null; rows: number | null }>; inFlight: boolean; startedAt: number } = { last: null, history: [], inFlight: false, startedAt: 0 };
/** One /stats read, timed end to end. Never throws; a failed read is recorded as unreachable. */
async function probeLive(fetchImpl: typeof fetch = fetch): Promise<void> {
  const credentials = emitModule?.vigilCredentials?.() as { url: string; token: string } | null | undefined;
  if (!credentials) return;
  live.inFlight = true; live.startedAt = Date.now();
  const started = performance.now(); let reachable = false, rows: number | null = null, stats: Record<string, unknown> | null = null;
  try {
    const res = await fetchImpl(`${credentials.url.replace(/\/$/, "")}/stats`, { headers: { Authorization: `Bearer ${credentials.token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.ok) { const body = await res.json() as Record<string, unknown>; if (typeof body.rows === "number" && Number.isFinite(body.rows)) { reachable = true; rows = body.rows; const { rows: _rows, ...extra } = body; stats = Object.keys(extra).length ? extra : null; } }
  } catch { /* recorded below as unreachable */ }
  const latency_ms = Math.round(performance.now() - started), checked_at = new Date().toISOString();
  live.last = { checked_at, reachable, rows, latency_ms, stats };
  live.history = [{ ts: checked_at, ok: reachable, latency_ms, query_ms: typeof stats?.query_ms === "number" ? stats.query_ms : null, rows }, ...live.history].slice(0, 24);
  live.inFlight = false; state.cache = null;
}

const MODULE_NAME = "vigil", STALE_MS = 10 * 60_000, DAY_MS = 86_400_000, CACHE_TTL_MS = 1_500, PING_TICKS = 12, FEED_ROWS = 100, HOUR_MS = 3_600_000;
const SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
const state: { running: boolean; cache: { payload: Payload; expiresAt: number } | null } = { running: false, cache: null };
type Event = { id?: string; ts: string; source: string; severity: string; kind: string; title?: string; ref?: string | null; summary?: string; meta?: Record<string, unknown>; [key: string]: unknown };
type ReadOutcome = { ok: boolean; ts: string | null; error: string | null; not_installed?: string };
type Emitter = { source: string; state: "live" | "quiet" | "watching" | "never" | "error" | "not_installed"; count_1h: number; count_24h: number; per_hour: number; tempo_24h: number[]; last_age_minutes: number | null; expected_cadence_minutes: number | null; last_read: ReadOutcome };
type Source = { source: string; count_1h: number; count_24h: number; per_hour: number; last_age_minutes: number; expected_cadence_minutes: number | null; quiet: boolean };
type StoreHealth = { configured: boolean; reachable: boolean | null; rows: number | null; checked_at: string | null; latency_ms: number | null; query_ms: number | null; rows_1h: number | null; rows_24h: number | null; oldest_ts: string | null; newest_ts: string | null; db_size_bytes: number | null; emitters: number | null; events_per_minute_1h: number | null; events_per_minute_24h: number | null };
type Health = { tick_age_minutes: number | null; tick_stale: boolean; tick_reason: string | null; runs_24h: number; store: StoreHealth; texts_24h: number; text_ceiling: number; digest_pending: number; held_24h: number; failed_24h: number };
type StoreProbe = { ts: string; ok: boolean; latency_ms: number; query_ms: number | null; rows: number | null };
type Database = { store: StoreHealth; probes: StoreProbe[]; outbox: { rows: number; rows_1h: number; rows_24h: number; bytes: number; oldest_ts: string | null; newest_ts: string | null; pulled_rows: number }; api: { compose_ms: number | null; cached: boolean } };
/** The strip above the verdict line (ISC-61..63). Rates are served raw: the page may truncate for display, never round up. */
type Stats = {
  window: { start: string; end: string; minutes: 60 };
  per_minute_60: number[];
  /** The busiest single minute in the window. */
  peak_per_minute: number;
  count_1h: number;
  per_hour: number;
  events_per_minute: number;
  count_24h: number;
  events_per_minute_24h: number;
  events_per_hour_24h: number;
  emitters: { reading_cleanly: number; registered: number };
  /** share is count / count_24h, served raw. */
  busiest_24h: { source: string; count: number; share: number } | null;
  last_event: { ts: string; source: string; age_minutes: number } | null;
};
/** One adapter's read on one tick, as Tick.ts records it (ISC-65). */
type Ping = { name: string; ok: boolean; error?: string; events: number; ms: number };
/** A tick row for the recent-pings panel (ISC-67). Lines written before ISC-65 carry only ts, so every other field may be null. */
type PingTick = { ts: string; duration_ms: number | null; collected: number | null; routed: number | null; baseline: boolean; dry_run: boolean; error: string | null; pings: Ping[] | null };
type Pings = { interval_seconds: number; registered: string[]; ticks: PingTick[] };
type KindRow = { kind: string; count_1h: number; count_24h: number; by_severity_24h: Record<string, number>; last_ts: string | null };
type Decision3 = "sent" | "held" | "failed";
/** Activity by type (ISC-68). Vigil's own rows are out of the kind counts: heartbeats entirely, notifications in their own block. */
type Kinds = { window: { hour_start: string; day_start: string }; rows: KindRow[]; total_1h: number; total_24h: number; notifications: Record<Decision3, { count_1h: number; count_24h: number }> };
/** The newest events and notifications, heartbeat excluded (ISC-68). A notification names the event it was about. */
type FeedRow = { id: string; ts: string; type: "event" | "notification"; source: string; kind: string; severity: string; title: string; summary: string | null; decision: Decision3 | null; reason: string | null; subject: { id: string; source: string; severity: string; kind: string; title: string } | null };
type Payload = { database: Database; pings: Pings; kinds: Kinds; feed: FeedRow[]; health: Health; stats: Stats; emitters: Emitter[]; counts: { by_source: Record<string, number>; by_severity: Record<string, number>; by_kind: Record<string, number> }; timeline: Array<{ hour_start: string; info: number; low: number; medium: number; high: number; critical: number }>; matrix: { kinds: string[]; severities: string[]; cells: number[][] }; ledger: Array<{ ts: string; decision: "sent" | "failed" | "held"; reason: string; event: { id: string; source: string; severity: string; title: string }; state_inputs: unknown }>; events: Event[]; sources: Source[]; tick: { stale: boolean; age_minutes: number | null; reason: string | null; never_ran: boolean };
  /** False, with a plain-words reason, until Vigil has ticked or posted once: nothing was set up, so nothing stopped. */
  configured?: false; reason?: string;
  /** What the page needs to count seconds between polls (ISC-66): the last tick to the second and when the next one is due. */
  clock: { last_tick_ts: string | null; interval_seconds: number; next_at: string | null; served_at: string }; digest_pending: number; held_24h: number };
const MINUTE_MS = 60_000;
/** A change-only adapter (services, socrates) posts only on a transition, so its last event ages past the cadence on a stable system. A good read inside 2x the cadence shows it is alive (public issues #2444 @jeroensangers, #2553 @hjbrandt); a dead tick stops the reads, so a stalled adapter still goes quiet. */
export function readFresh(read: { ok?: boolean; ts?: string }, cadenceMinutes: number, nowMs: number): boolean { if (read.ok !== true || typeof read.ts !== "string") return false; const age = nowMs - Date.parse(read.ts); return Number.isFinite(age) && age <= 2 * cadenceMinutes * MINUTE_MS; }
/**
 * The window is the last 60 COMPLETED wall-clock minutes, so every bucket is a whole minute,
 * the rate divides by exactly 60, and the per-minute buckets sum to count_1h by construction.
 * The in-progress minute is left out rather than counted as a partial minute.
 */
export function computeStats(allEvents: Event[], emitters: Emitter[], nowMs: number): Stats {
  const real = allEvents.flatMap((event) => { const ms = stamp(event.ts); return event.source !== "vigil" && Number.isFinite(ms) && ms <= nowMs ? [{ event, ms }] : []; });
  const windowEnd = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS, windowStart = windowEnd - 60 * MINUTE_MS;
  const per_minute_60 = Array.from({ length: 60 }, () => 0);
  for (const { ms } of real) if (ms >= windowStart && ms < windowEnd) per_minute_60[Math.floor((ms - windowStart) / MINUTE_MS)]!++;
  const count_1h = per_minute_60.reduce((sum, n) => sum + n, 0);
  const day = real.filter(({ ms }) => ms >= nowMs - DAY_MS), count_24h = day.length;
  const bySource = new Map<string, number>();
  for (const { event } of day) bySource.set(event.source, (bySource.get(event.source) ?? 0) + 1);
  // Ties break alphabetically so the busiest source does not flicker between refreshes.
  const busiest = [...bySource].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const newest = real.reduce<{ event: Event; ms: number } | null>((best, row) => (best === null || row.ms > best.ms ? row : best), null);
  const registered = new Set<string>(REGISTERED_ADAPTERS);
  const registeredRows = emitters.filter((row) => registered.has(row.source));
  return {
    window: { start: new Date(windowStart).toISOString(), end: new Date(windowEnd).toISOString(), minutes: 60 },
    per_minute_60,
    peak_per_minute: Math.max(...per_minute_60),
    count_1h,
    per_hour: count_1h,
    events_per_minute: count_1h / 60,
    count_24h,
    events_per_minute_24h: count_24h / 1440,
    events_per_hour_24h: count_24h / 24,
    emitters: { reading_cleanly: registeredRows.filter((row) => row.state !== "never" && row.state !== "error" && row.last_read.ok).length, registered: registered.size - registeredRows.filter((row) => row.state === "not_installed").length },
    busiest_24h: busiest ? { source: busiest[0], count: busiest[1], share: busiest[1] / count_24h } : null,
    last_event: newest ? { ts: newest.event.ts, source: newest.event.source, age_minutes: Math.floor((nowMs - newest.ms) / MINUTE_MS) } : null,
  };
}
const dir = () => process.env.VIGIL_STATE_DIR || join(homedir(), ".local/state/lifeos/vigil");
function lines<T>(name: string): T[] { const path = join(dir(), name); if (!existsSync(path)) return []; return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line) as T]; } catch { return []; } }); }
function json<T>(name: string, fallback: T): T { try { return JSON.parse(readFileSync(join(dir(), name), "utf8")) as T; } catch { return fallback; } }
function counters(rows: Event[]) { const by_source: Record<string, number> = {}, by_severity: Record<string, number> = {}, by_kind: Record<string, number> = {}; for (const event of rows) { by_source[event.source] = (by_source[event.source] ?? 0) + 1; by_severity[event.severity] = (by_severity[event.severity] ?? 0) + 1; by_kind[event.kind] = (by_kind[event.kind] ?? 0) + 1; } return { by_source, by_severity, by_kind }; }
/** Vigil's own liveness row. Its notifications are not heartbeats: they are what the tick decided. */
export function isHeartbeat(event: Event): boolean { return event.source === "vigil" && (event.kind === "heartbeat" || event.title === "Vigil heartbeat" || String(event.dedup_key ?? "").startsWith("vigil:heartbeat:")); }
const DECISIONS: readonly Decision3[] = ["sent", "held", "failed"];
function decisionOf(event: Event): Decision3 | null { const found = event.title?.match(/Vigil notification (sent|failed|held)$/)?.[1] ?? (typeof event.meta?.decision === "string" ? event.meta.decision : null); return DECISIONS.includes(found as Decision3) ? found as Decision3 : null; }
const num = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
/** The last PING_TICKS runs, newest first. A malformed ping is dropped rather than drawn as a guess. */
export function composePings(rows: Array<Record<string, unknown>>, intervalSeconds: number): Pings {
  const ticks = rows.filter((row) => typeof row.ts === "string" && Number.isFinite(Date.parse(row.ts))).sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, PING_TICKS).map<PingTick>((row) => ({
    ts: String(row.ts), duration_ms: num(row.duration_ms), collected: num(row.collected), routed: num(row.routed), baseline: row.baseline === true, dry_run: row.dry_run === true, error: typeof row.error === "string" ? row.error : null,
    pings: Array.isArray(row.pings) ? (row.pings as Array<Record<string, unknown>>).flatMap((ping) => typeof ping?.name === "string" && typeof ping.ok === "boolean" && num(ping.events) !== null && num(ping.ms) !== null ? [{ name: ping.name, ok: ping.ok, ...(ping.ok ? {} : { error: typeof ping.error === "string" ? ping.error : "read failed" }), events: ping.events as number, ms: ping.ms as number }] : []) : null,
  }));
  return { interval_seconds: intervalSeconds, registered: [...REGISTERED_ADAPTERS], ticks };
}
/** Counts by kind over the last 60 minutes and 24 hours, same windows as the stats strip's hour and day. */
export function composeKinds(allEvents: Event[], nowMs: number): Kinds {
  const hourStart = nowMs - HOUR_MS, dayStart = nowMs - DAY_MS, rows = new Map<string, KindRow>(), notifications = Object.fromEntries(DECISIONS.map((d) => [d, { count_1h: 0, count_24h: 0 }])) as Kinds["notifications"];
  let total_1h = 0, total_24h = 0;
  for (const event of allEvents) {
    const ms = stamp(event.ts); if (!Number.isFinite(ms) || ms < dayStart || ms > nowMs || isHeartbeat(event)) continue;
    const inHour = ms >= hourStart;
    if (event.source === "vigil") { const decision = event.kind === "notification" ? decisionOf(event) : null; if (decision) { notifications[decision].count_24h++; if (inHour) notifications[decision].count_1h++; } continue; }
    const row = rows.get(event.kind) ?? { kind: event.kind, count_1h: 0, count_24h: 0, by_severity_24h: Object.fromEntries(SEVERITIES.map((s) => [s, 0])), last_ts: null };
    row.count_24h++; total_24h++; if (inHour) { row.count_1h++; total_1h++; }
    row.by_severity_24h[event.severity] = (row.by_severity_24h[event.severity] ?? 0) + 1;
    if (row.last_ts === null || event.ts > row.last_ts) row.last_ts = event.ts;
    rows.set(event.kind, row);
  }
  return { window: { hour_start: new Date(hourStart).toISOString(), day_start: new Date(dayStart).toISOString() }, rows: [...rows.values()].sort((a, b) => b.count_1h - a.count_1h || b.count_24h - a.count_24h || a.kind.localeCompare(b.kind)), total_1h, total_24h, notifications };
}
/** allEvents arrives newest first. */
export function composeFeed(allEvents: Event[], nowMs: number, subjectOf: (ref: string) => Event | undefined = subjectsIn(allEvents)): FeedRow[] {
  return allEvents.filter((event) => !isHeartbeat(event) && stamp(event.ts) <= nowMs).slice(0, FEED_ROWS).map<FeedRow>((event) => {
    const decision = event.source === "vigil" && event.kind === "notification" ? decisionOf(event) : null, subject = decision && event.ref ? subjectOf(event.ref) : undefined;
    return { id: String(event.id ?? `${event.ts}:${event.source}`), ts: event.ts, type: decision ? "notification" : "event", source: event.source, kind: event.kind, severity: event.severity, title: String(event.title ?? event.summary ?? "Event"), summary: typeof event.summary === "string" ? event.summary : null, decision, reason: decision ? String(event.meta?.reason ?? event.summary ?? "") : null,
      subject: decision ? { id: String(subject?.id ?? event.ref ?? ""), source: String(subject?.source ?? "unknown"), severity: String(subject?.severity ?? "info"), kind: String(subject?.kind ?? "unknown"), title: String(subject?.title ?? "event no longer in the outbox") } : null };
  });
}
/** The subject lookup the feed has always used: every row by id, the last one in the list winning. */
function subjectsIn(rows: Event[]): (ref: string) => Event | undefined { const byId = new Map(rows.map((event) => [event.id, event])); return (ref) => byId.get(ref); }
/**
 * Read the outbox once, then read only appended bytes (F4b, ISC-21 and ISC-23). Keep these fields in memory to
 * avoid re-parsing the full file on each cache miss:
 *   rows     the newest rows in the order the whole file sorts to (newest first, ties in file order): every row of the last day plus an hour,
 *            and never fewer than OUTBOX_MIN_HEAD, so the feed, the events and the ledger can still be filled when the outbox has gone quiet;
 *   total, oldestTs, sources, ids   what the rows dropped off the end still contribute: how many there were, the oldest stamp, each source's newest
 *            stamp and place in the order, and a hash of every id (a notification may name a subject older than the kept rows).
 * A question the kept rows cannot answer exactly throws Uncovered and is answered from the whole file, the slow way, never approximately.
 */
const OUTBOX_RETAIN_MS = DAY_MS + HOUR_MS, OUTBOX_MIN_HEAD = 2_000, CHUNK_BYTES = 4 * 1024 * 1024, EDGE_BYTES = 1024, EVENT_ROWS = 200, LEDGER_ROWS = 50;
class Uncovered extends Error {}
const byNewest = (a: Event, b: Event): number => b.ts.localeCompare(a.ts);
/** Date.parse of a row stamp, remembered while the row is kept: a payload reads every kept row's stamp a dozen times. Rows that leave the kept window leave this too. */
const stamps = new Map<string, number>();
function stamp(ts: string): number { let ms = stamps.get(ts); if (ms === undefined) { ms = Date.parse(ts); if (stamps.size >= 100_000) stamps.clear(); stamps.set(ts, ms); } return ms; }
const idHash = (id: string): number => Number(BigInt.asUintN(53, Bun.hash.wyhash(id)));
const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** Runs a catch-up to its end, giving the event loop a turn between chunks so a cold read of the whole outbox never holds it. */
async function drive(steps: Generator<void>): Promise<void> { for (const _ of steps) await yieldLoop(); }
function runSync(steps: Generator<void>): void { for (const _ of steps); }
function readBytes(fd: number, start: number, length: number): Buffer { const buffer = Buffer.alloc(length); let read = 0; while (read < length) { const n = readSync(fd, buffer, read, length - read, start + read); if (n <= 0) break; read += n; } return read === length ? buffer : buffer.subarray(0, read); }
function isJson(text: string): boolean { try { JSON.parse(text); return true; } catch { return false; } }
/**
 * One append-only JSONL file, read by what it gained since the last call. The file counts as the same one while its inode, its first kilobyte and the
 * kilobyte before the read position are unchanged and it has not shrunk; a rotation, a rewrite or a truncation fails one of those and starts over.
 * A last line the writer has not finished is left until it ends (or until it is complete JSON).
 */
class JsonlTail {
  private path = ""; private ino = -1; private offset = 0; private head: Buffer = Buffer.alloc(0); private edge: Buffer = Buffer.alloc(0); private busy = false;
  constructor(private readonly onReset: () => void, private readonly onLines: (lines: string[]) => void) {}
  private restart(): void { this.ino = -1; this.offset = 0; this.head = Buffer.alloc(0); this.edge = Buffer.alloc(0); this.onReset(); }
  *catchUp(path: string): Generator<void> {
    if (this.busy) throw new Error("a catch-up of " + path + " began while another was unfinished");
    this.busy = true;
    try {
      if (path !== this.path) { this.path = path; this.restart(); }
      let fd: number;
      try { fd = openSync(path, "r"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.restart(); return; }
      try {
        const st = fstatSync(fd);
        if (!(st.ino === this.ino && st.size >= this.offset && readBytes(fd, 0, this.head.length).equals(this.head) && readBytes(fd, this.offset - this.edge.length, this.edge.length).equals(this.edge))) this.restart();
        this.ino = st.ino;
        while (this.offset < st.size) {
          let want = Math.min(CHUNK_BYTES, st.size - this.offset), chunk = readBytes(fd, this.offset, want), end = chunk.lastIndexOf(10) + 1;
          while (end === 0 && chunk.length === want && this.offset + want < st.size) { want = Math.min(want * 2, st.size - this.offset); chunk = readBytes(fd, this.offset, want); end = chunk.lastIndexOf(10) + 1; }
          if (chunk.length < want) break;
          const atEnd = this.offset + chunk.length >= st.size, unfinished = chunk.subarray(end).toString("utf8");
          let text = chunk.subarray(0, end).toString("utf8"), consumed = end;
          if (atEnd && unfinished !== "" && isJson(unfinished)) { text += unfinished; consumed = chunk.length; }
          else if (end === 0) break;
          this.onLines(text.split("\n").filter(Boolean));
          this.offset += consumed;
          yield;
        }
        const keep = Math.min(this.offset, EDGE_BYTES);
        this.head = readBytes(fd, 0, keep); this.edge = readBytes(fd, this.offset - keep, keep);
      } finally { closeSync(fd); }
    } finally { this.busy = false; }
  }
}
type SourceAgg = { maxMs: number; hasNaN: boolean; topTs: string; topSeq: number };
class OutboxIndex {
  rows: Event[] = []; total = 0; oldestTs: string | null = null;
  readonly sources = new Map<string, SourceAgg>(); readonly ids = new Set<number>(); readonly dupIds = new Set<number>();
  /** Some row was dropped off the end; droppedMaxMs is the newest of them. A row placed after dropped ones it should precede breaks the order: broken. */
  pruned = false; broken = false; droppedMaxMs = Number.NEGATIVE_INFINITY;
  private droppedMaxTs: string | null = null; private seq = 0;
  readonly tail = new JsonlTail(() => this.clear(), (lines) => this.ingest(lines));
  constructor(public floorMs: number) {}
  private clear(): void { this.rows = []; this.total = 0; this.oldestTs = null; this.sources.clear(); this.ids.clear(); this.dupIds.clear(); this.pruned = false; this.broken = false; this.droppedMaxMs = Number.NEGATIVE_INFINITY; this.droppedMaxTs = null; this.seq = 0; }
  /** Moves the kept window up to the clock and lets go of the rows that have fallen out of it. */
  advance(nowMs: number): void { this.floorMs = Math.max(this.floorMs, nowMs - OUTBOX_RETAIN_MS); this.prune(); }
  private prune(): void { while (this.rows.length > OUTBOX_MIN_HEAD) { const last = this.rows[this.rows.length - 1]!; if (!(Date.parse(last.ts) < this.floorMs)) break; this.rows.pop(); this.drop(last); } }
  private drop(event: Event): void { this.pruned = true; stamps.delete(event.ts); const ms = Date.parse(event.ts); if (ms > this.droppedMaxMs) this.droppedMaxMs = ms; if (this.droppedMaxTs === null || event.ts.localeCompare(this.droppedMaxTs) > 0) this.droppedMaxTs = event.ts; }
  private ingest(lines: string[]): void {
    const batch: Event[] = [];
    for (const line of lines) {
      let row: unknown; try { row = JSON.parse(line); } catch { continue; }
      if (typeof row !== "object" || row === null || typeof (row as Event).ts !== "string") throw new Error("outbox row " + (this.seq + batch.length + 1) + " has no ts, so it cannot be placed on the timeline");
      batch.push(row as Event);
    }
    for (const event of batch) this.account(event, ++this.seq);
    this.place(batch.sort(byNewest));
  }
  /** What every row, kept or not, adds to the totals. */
  private account(event: Event, seq: number): void {
    const ms = Date.parse(event.ts), key = String(event.source), agg = this.sources.get(key);
    this.total++;
    if (this.oldestTs === null || event.ts.localeCompare(this.oldestTs) <= 0) this.oldestTs = event.ts;
    if (!agg) this.sources.set(key, { maxMs: Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms, hasNaN: Number.isNaN(ms), topTs: event.ts, topSeq: seq });
    else { if (Number.isNaN(ms)) agg.hasNaN = true; else if (ms > agg.maxMs) agg.maxMs = ms; if (event.ts.localeCompare(agg.topTs) > 0) { agg.topTs = event.ts; agg.topSeq = seq; } }
    if (typeof event.id === "string") { const hash = idHash(event.id); if (this.ids.has(hash)) this.dupIds.add(hash); else this.ids.add(hash); }
  }
  /** Merges rows (newest first, all later in the file than every kept row) into the kept ones exactly as one stable sort of the whole file would. */
  private place(incoming: Event[]): void {
    const merged: Event[] = []; let i = 0, j = 0;
    while (i < this.rows.length && j < incoming.length) merged.push(this.rows[i]!.ts.localeCompare(incoming[j]!.ts) >= 0 ? this.rows[i++]! : incoming[j++]!);
    while (i < this.rows.length) merged.push(this.rows[i++]!);
    for (; j < incoming.length; j++) {
      const event = incoming[j]!;
      if (!this.pruned || event.ts.localeCompare(this.droppedMaxTs!) > 0) merged.push(event);
      else if (Date.parse(event.ts) < this.floorMs) this.drop(event);
      else { merged.push(event); this.broken = true; }
    }
    this.rows = merged; this.prune();
  }
}
/** A tail that only counts the lines it accepts. */
class CountTail { count = 0; readonly tail: JsonlTail; constructor(accepts: (line: string) => boolean) { this.tail = new JsonlTail(() => { this.count = 0; }, (lines) => { for (const line of lines) if (accepts(line)) this.count++; }); } }
/**
 * digest.jsonl is append-only and never drained: the brief takes the rows queued after the last brief (REPLAY/views/vigil-ledger.ts
 * legacy_digest, `raw.ts > last_brief`). So pending is that window, not the file's line count, which had grown to every row since
 * 2026-09-22 (114,637 on 2026-12-10 while the next brief held 664). Read by appended bytes only, like every tail here (ISC-21c).
 * Stamps more than two days older than the newest row are dropped, since the last brief is never older than a day; a row with no readable
 * ts is counted as pending, because when it queued cannot be known.
 */
class DigestTail {
  total = 0; unstamped = 0; newest = Number.NEGATIVE_INFINITY; stamps: number[] = [];
  readonly tail = new JsonlTail(() => { this.total = 0; this.unstamped = 0; this.newest = Number.NEGATIVE_INFINITY; this.stamps = []; }, (lines) => {
    for (const line of lines) {
      let row: unknown; try { row = JSON.parse(line); } catch { continue; }
      this.total++;
      const ts = row && typeof row === "object" ? Date.parse(String((row as { ts?: unknown }).ts ?? "")) : Number.NaN;
      if (!Number.isFinite(ts)) { this.unstamped++; continue; }
      this.stamps.push(ts);
      if (ts > this.newest) this.newest = ts;
    }
    const floor = this.newest - 2 * DAY_MS;
    if (this.stamps.length && this.stamps[0]! < floor) this.stamps = this.stamps.filter((ts) => ts >= floor);
  });
  pendingAfter(lastBriefMs: number): number { return this.unstamped + this.stamps.filter((ts) => ts > lastBriefMs).length; }
}
/** When the last brief went out, by the ledger's rule: the newest tick that sent one, else the most recent digest hour (local). */
export function lastBriefMs(nowMs: number, digestHour: number, ticks: Array<Record<string, unknown>>): number {
  const d = new Date(nowMs); d.setHours(digestHour, 0, 0, 0); if (d.getTime() > nowMs) d.setDate(d.getDate() - 1);
  let last = d.getTime();
  for (const t of ticks) if (t.brief_sent === true) { const ms = Date.parse(String(t.ts)); if (Number.isFinite(ms) && ms > last && ms <= nowMs) last = ms; }
  return last;
}
/** A tail that keeps every parsed row; for the small files (ticks.jsonl keeps a week). */
class RowTail { rows: unknown[] = []; readonly tail = new JsonlTail(() => { this.rows = []; }, (lines) => { for (const line of lines) { try { this.rows.push(JSON.parse(line)); } catch { /* a torn line */ } } }); }
type Files = { dir: string; outbox: OutboxIndex; digest: DigestTail; pulled: CountTail; ticks: RowTail };
let files: Files | null = null;
function filesFor(nowMs: number): Files {
  const here = dir();
  if (files?.dir !== here) files = { dir: here, outbox: new OutboxIndex(nowMs - OUTBOX_RETAIN_MS), digest: new DigestTail(), pulled: new CountTail(() => true), ticks: new RowTail() };
  return files;
}
function* sidecarSteps(f: Files): Generator<void> { yield* f.digest.tail.catchUp(join(f.dir, "digest.jsonl")); yield* f.pulled.tail.catchUp(join(f.dir, "pulled.jsonl")); yield* f.ticks.tail.catchUp(join(f.dir, "ticks.jsonl")); }
function* catchUpSteps(f: Files, nowMs: number): Generator<void> { yield* f.outbox.tail.catchUp(join(f.dir, "outbox.jsonl")); f.outbox.advance(nowMs); yield* sidecarSteps(f); }
let catching: Promise<void> = Promise.resolve();
/** Brings the kept outbox rows and the small files up to date without holding the event loop; one catch-up at a time. */
function catchUpAsync(nowMs: number): Promise<void> { const run = catching.then(() => drive(catchUpSteps(filesFor(nowMs), nowMs))); catching = run.catch(() => {}); return run; }
let uncoveredNote = "";
/** The index could not answer; say why once per reason, since a reason that stays is a cost that stays. */
function noteUncovered(error: Uncovered): void { if (error.message !== uncoveredNote) { uncoveredNote = error.message; console.warn("[" + MODULE_NAME + "] composing from the whole outbox: " + error.message); } }
/** A subject older than the kept rows may be among the dropped ones; a lookup that cannot tell throws Uncovered. */
function subjectLookup(index: OutboxIndex): (ref: string) => Event | undefined {
  let kept: Map<unknown, Event> | null = null;
  return (ref) => {
    kept ??= new Map(index.rows.map((event) => [event.id, event]));
    if (index.pruned) { const hash = typeof ref === "string" ? idHash(ref) : null; if (hash === null || (index.ids.has(hash) && (!kept.has(ref) || index.dupIds.has(hash)))) throw new Uncovered("the subject " + String(ref) + " may be older than the kept outbox rows"); }
    return kept.get(ref);
  };
}
/** The sources in the order the whole file's sort meets them first, as an object so its keys come out in the order Object.groupBy gave. */
function knownSources(index: OutboxIndex): Record<string, SourceAgg> { const known: Record<string, SourceAgg> = Object.create(null); for (const [source, agg] of [...index.sources].sort(([, a], [, b]) => b.topTs.localeCompare(a.topTs) || a.topSeq - b.topSeq)) known[source] = agg; return known; }
function newestAge(agg: SourceAgg | undefined, nowMs: number): number | null { return agg && Number.isFinite(agg.maxMs) ? Math.max(0, Math.round((nowMs - agg.maxMs) / 60_000)) : null; }
function composeFrom(index: OutboxIndex, f: Files, now: Date): Payload {
  const nowMs = now.getTime(), cutoff = nowMs - DAY_MS, recent = index.rows;
  if (index.pruned && (index.broken || index.droppedMaxMs >= cutoff)) throw new Uncovered(index.broken ? "a row arrived out of order beyond the kept outbox rows" : "the day asked for reaches rows the index let go");
  const events = recent.slice(0, EVENT_ROWS), real24h = recent.filter((event) => event.source !== "vigil" && stamp(event.ts) >= cutoff && stamp(event.ts) <= nowMs), policy = policyModule?.loadPolicy() ?? { text_ceiling_per_24h: 0, source_cadence_minutes: {} as Record<string, number> };
  const recentBySource = Object.groupBy(recent, (event) => event.source), known = knownSources(index), watches = watchCadences(), beats = new Map((heartbeatsModule?.heartbeatReport?.(now, dir()) as Array<{ source: string; stale: boolean }> | undefined ?? []).map((entry) => [entry.source, entry.stale] as const)), names = [...new Set<string>([...REGISTERED_ADAPTERS, ...watches.keys(), ...Object.keys(known)])];
  const hour = 3_600_000, currentHour = Math.floor(nowMs / hour) * hour, firstHour = currentHour - 23 * hour;
  const emitters: Emitter[] = names.map((source) => { const rows = recentBySource[source] ?? [], ages = rows.map((event) => nowMs - stamp(event.ts)).filter(Number.isFinite), lastAge = newestAge(index.sources.get(source), nowMs), count_1h = ages.filter((age) => age >= 0 && age <= 3_600_000).length, count_24h = ages.filter((age) => age >= 0 && age <= DAY_MS).length, tempo_24h = Array.from({ length: 24 }, () => 0), isWatch = watches.has(source), cadence = isWatch ? watches.get(source) ?? null : policy.source_cadence_minutes[source] ?? null, read = json<{ ok?: boolean; ts?: string; error?: string; not_installed?: string }>(join("cursors", `${source}.read.json`), {}), beat = isWatch ? json<{ ts?: string; ok?: boolean }>(join("heartbeats", `${source}.json`), {}) : {}, last_read: ReadOutcome = { ok: read.ok !== false, ts: read.ts ?? null, error: read.error ?? null, ...(typeof read.not_installed === "string" ? { not_installed: read.not_installed } : {}) }; for (const event of rows) { const index = Math.floor((Math.floor(stamp(event.ts) / hour) * hour - firstHour) / hour); if (index >= 0 && index < 24) tempo_24h[index]++; } const watchState: Emitter["state"] = beat.ok === false ? "error" : typeof beat.ts !== "string" ? lastAge === null ? "never" : "live" : beats.get(source) === false ? count_24h > 0 ? "live" : "watching" : "quiet"; const emitterState: Emitter["state"] = isWatch ? watchState : read.ok === false ? (typeof read.not_installed === "string" ? "not_installed" : "error") : lastAge === null ? read.ok === true && typeof read.ts === "string" ? "watching" : "never" : cadence !== null && lastAge > 2 * cadence ? (readFresh(read, cadence, nowMs) ? "watching" : "quiet") : "live"; return { source, state: emitterState, count_1h, count_24h, per_hour: Number((count_24h / 24).toFixed(1)), tempo_24h, last_age_minutes: lastAge, expected_cadence_minutes: cadence, last_read }; });
  const sources: Source[] = Object.entries(known).flatMap(([source, agg]) => { const ages = (recentBySource[source] ?? []).map((event) => nowMs - stamp(event.ts)), lastAge = agg.hasNaN ? Number.NaN : newestAge(agg, nowMs)!, count_1h = ages.filter((age) => age >= 0 && age <= 3_600_000).length, count_24h = ages.filter((age) => age >= 0 && age <= DAY_MS).length, cadence = policy.source_cadence_minutes[source] ?? null; return [{ source, count_1h, count_24h, per_hour: Number((count_24h / 24).toFixed(1)), last_age_minutes: lastAge, expected_cadence_minutes: cadence, quiet: cadence !== null && lastAge > 2 * cadence }]; }).sort((a, b) => b.count_24h - a.count_24h);
  const intervalSeconds = (policy.source_cadence_minutes.vigil ?? 5) * 60, tickTs = json<{ ts?: string }>("last-tick.json", {}).ts ?? null, tickAgeMs = tickTs ? nowMs - Date.parse(tickTs) : Number.POSITIVE_INFINITY;
  // A Vigil that has never ticked and never posted is not installed yet, which is different from one that stopped.
  const neverRan = tickTs === null && f.ticks.rows.length === 0 && index.total === 0, tickStale = !neverRan && (!Number.isFinite(tickAgeMs) || tickAgeMs > STALE_MS), tick = { stale: tickStale, age_minutes: Number.isFinite(tickAgeMs) ? Math.max(0, Math.round(tickAgeMs / 60_000)) : null, reason: tickStale ? tickTs ? "last tick is older than 10 minutes" : "last-tick.json is missing" : null, never_ran: neverRan };
  const clock = { last_tick_ts: Number.isFinite(tickAgeMs) ? tickTs : null, interval_seconds: intervalSeconds, next_at: Number.isFinite(tickAgeMs) && tickTs ? new Date(Date.parse(tickTs) + intervalSeconds * 1000).toISOString() : null, served_at: now.toISOString() };
  const timeline = Array.from({ length: 24 }, (_, index) => ({ hour_start: new Date(currentHour - (23 - index) * hour).toISOString(), info: 0, low: 0, medium: 0, high: 0, critical: 0 })); for (const event of real24h) { const index = Math.floor((Math.floor(stamp(event.ts) / hour) * hour - firstHour) / hour); if (index >= 0 && index < 24 && SEVERITIES.includes(event.severity as typeof SEVERITIES[number])) timeline[index]![event.severity as typeof SEVERITIES[number]]++; }
  const kinds = [...new Set(real24h.map((event) => event.kind))].sort(), cells = kinds.map((kind) => SEVERITIES.map((severity) => real24h.filter((event) => event.kind === kind && event.severity === severity).length));
  const subjectOf = subjectLookup(index), notices = recent.filter((event) => event.source === "vigil" && event.kind === "notification");
  if (index.pruned && notices.length < LEDGER_ROWS) throw new Uncovered("the kept outbox rows hold fewer than " + LEDGER_ROWS + " notifications");
  const ledger = notices.slice(0, 50).flatMap((notice) => { const decision = notice.title?.match(/Vigil notification (sent|failed|held)$/)?.[1] as "sent" | "failed" | "held" | undefined; if (!decision) return []; const subject = notice.ref ? subjectOf(notice.ref) : undefined; return [{ ts: notice.ts, decision, reason: String(notice.meta?.reason ?? notice.summary ?? ""), event: { id: String(subject?.id ?? notice.ref ?? notice.id ?? ""), source: String(subject?.source ?? "unknown"), severity: String(subject?.severity ?? "info"), title: String(subject?.title ?? "Unknown event") }, state_inputs: notice.meta?.state_inputs ?? {} }]; });
  const tickStore = json<{ checked_at?: string; reachable?: boolean; rows?: number | null; latency_ms?: number | null; stats?: Record<string, unknown> | null }>(join("cursors", "store.json"), {}), store = live.last && live.last.checked_at > (tickStore.checked_at ?? "") ? live.last : tickStore, recentNotices = notices.filter((event) => stamp(event.ts) >= cutoff && stamp(event.ts) <= nowMs), digest_pending = f.digest.pendingAfter(lastBriefMs(nowMs, Number.isInteger(policy.digest_hour_local) ? policy.digest_hour_local : 8, f.ticks.rows as Array<Record<string, unknown>>)), held_24h = recentNotices.filter((event) => event.title === "Vigil notification held").length;
  const tickRows = f.ticks.rows as Array<Record<string, unknown> & { ts: string }>;
  const extra = store.stats ?? {}, rows_1h = num(extra.rows_1h), rows_24h = num(extra.rows_24h);
  const storeHealth: StoreHealth = { configured: Boolean(process.env.VIGIL_URL), reachable: typeof store.reachable === "boolean" ? store.reachable : null, rows: num(store.rows), checked_at: store.checked_at ?? null, latency_ms: num(store.latency_ms), query_ms: num(extra.query_ms), rows_1h, rows_24h, oldest_ts: typeof extra.oldest_ts === "string" ? extra.oldest_ts : null, newest_ts: typeof extra.newest_ts === "string" ? extra.newest_ts : null, db_size_bytes: num(extra.db_size_bytes), emitters: num(extra.emitters), events_per_minute_1h: rows_1h === null ? null : rows_1h / 60, events_per_minute_24h: rows_24h === null ? null : rows_24h / 1440 };
  const health: Health = { tick_age_minutes: tick.age_minutes, tick_stale: tick.stale, tick_reason: tick.reason, runs_24h: tickRows.filter((row) => Date.parse(row.ts) >= cutoff && Date.parse(row.ts) <= nowMs).length, store: storeHealth, texts_24h: recentNotices.filter((event) => event.title === "Vigil notification sent").length, text_ceiling: policy.text_ceiling_per_24h, digest_pending, held_24h, failed_24h: recentNotices.filter((event) => event.title === "Vigil notification failed").length };
  const outboxPath = join(dir(), "outbox.jsonl"), outboxBytes = existsSync(outboxPath) ? statSync(outboxPath).size : 0;
  const probeRows = [...live.history, ...lines<Record<string, unknown>>("store-probes.jsonl")].filter((row) => typeof row.ts === "string" && typeof row.ok === "boolean" && num(row.latency_ms) !== null).sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, 24).map<StoreProbe>((row) => ({ ts: String(row.ts), ok: row.ok as boolean, latency_ms: row.latency_ms as number, query_ms: num(row.query_ms), rows: num(row.rows) }));
  const database: Database = { store: storeHealth, probes: probeRows, outbox: { rows: index.total, rows_1h: recent.filter((event) => { const ms = stamp(event.ts); return ms >= nowMs - HOUR_MS && ms <= nowMs; }).length, rows_24h: recent.filter((event) => { const ms = stamp(event.ts); return ms >= cutoff && ms <= nowMs; }).length, bytes: outboxBytes, oldest_ts: index.oldestTs, newest_ts: recent[0]?.ts ?? null, pulled_rows: f.pulled.count }, api: { compose_ms: null, cached: false } };
  const feed = composeFeed(recent, nowMs, subjectOf), stats = computeStats(recent, emitters, nowMs);
  if (index.pruned && feed.length < FEED_ROWS) throw new Uncovered("the kept outbox rows hold fewer than " + FEED_ROWS + " feed rows");
  if (index.pruned && (stats.last_event === null || Date.parse(stats.last_event.ts) < index.droppedMaxMs)) throw new Uncovered("the newest event may be among the rows the index let go");
  return { database, pings: composePings(tickRows, intervalSeconds), kinds: composeKinds(recent, nowMs), feed, health, stats, emitters, counts: counters(real24h), timeline, matrix: { kinds, severities: [...SEVERITIES], cells }, ledger, events, sources, tick, clock, digest_pending, held_24h, ...(neverRan ? { configured: false as const, reason: "Vigil has not started yet. Once it is installed it ticks every five minutes and this page fills in." } : {}) };
}
/** The payload from the whole outbox, read the slow way: what the kept rows must always agree with, and what answers when they cannot. */
export function composeAll(now = new Date()): Payload {
  const f = filesFor(now.getTime()), whole = new OutboxIndex(Number.NEGATIVE_INFINITY);
  runSync(whole.tail.catchUp(join(f.dir, "outbox.jsonl"))); runSync(sidecarSteps(f));
  return composeFrom(whole, f, now);
}
export function compose(now = new Date()): Payload {
  const nowMs = now.getTime(), f = filesFor(nowMs);
  runSync(catchUpSteps(f, nowMs));
  try { return composeFrom(f.outbox, f, now); } catch (error) { if (!(error instanceof Uncovered)) throw error; noteUncovered(error); return composeAll(now); }
}
/** What the request path runs: the same payload as compose, with the cold read of the outbox (and the slow answer, when it must be given) yielding to the event loop. */
async function composeAsync(now: Date): Promise<Payload> {
  const nowMs = now.getTime();
  await catchUpAsync(nowMs);
  const f = filesFor(nowMs);
  try { return composeFrom(f.outbox, f, now); } catch (error) {
    if (!(error instanceof Uncovered)) throw error;
    noteUncovered(error);
    const whole = new OutboxIndex(Number.NEGATIVE_INFINITY);
    await drive(whole.tail.catchUp(join(f.dir, "outbox.jsonl")));
    return composeFrom(whole, f, now);
  }
}
/** One request at a time builds the payload; the others wait for that one. */
let composing: Promise<Payload> | null = null;
function freshPayload(nowMs: number): Promise<Payload> {
  composing ??= (async () => { const started = performance.now(), payload = await composeAsync(new Date(nowMs)); payload.database.api.compose_ms = Math.round(performance.now() - started); lastComposeMs = payload.database.api.compose_ms; return payload; })().finally(() => { composing = null; });
  return composing;
}
/** One scan of everything long-running (LIFEOS/TOOLS/RunningScan.ts, running-work watch ISC-18), cached 30 s: a live scan asks launchd for schedules and is too slow to run on every request. Read-only. */
const RUNNING_TTL_MS = 30_000;
let runningCache: { at: number; value: unknown } | null = null;
async function runningScan(): Promise<unknown> {
  if (runningCache && Date.now() - runningCache.at < RUNNING_TTL_MS) return runningCache.value;
  try { const { liveScan } = await import("../../TOOLS/RunningScan"); runningCache = { at: Date.now(), value: { available: true, ...(await liveScan()) } }; }
  catch (error) { return { available: false, reason: `running scan failed: ${error instanceof Error ? error.message : String(error)}` }; }
  return runningCache.value;
}
/**
 * One health verdict over everything the watcher sees (LIFEOS/VIGIL/Health.ts, running-work watch M7), cached 10 s.
 * Read-only, and it never composes the Vigil payload: the outbox is read from its tail, once a minute.
 */
const HEALTH_TTL_MS = 10_000, CAUGHT_TTL_MS = 60_000, OUTSIDE_TTL_MS = 5 * 60_000, OUTSIDE_WAIT_MS = 2_500;
/** The tick's job on the cloud dead-man switch, as Tick.ts reports it. */
const TICK_HEARTBEAT = "heartbeat:com.lifeos.vigil-tick";
type Outside = { state: string; label: string } | null;
let healthCache: { at: number; value: unknown } | null = null, caughtCache: { at: number; value: Record<string, unknown> } | null = null, lastComposeMs: number | null = null;
let outsideCache: { at: number; value: Outside } | null = null, outsideInFlight: Promise<Outside> | null = null;
async function readOutside(): Promise<Outside> {
  let value: Outside = null;
  try { const { cloudHeartbeats } = await import("../../TOOLS/Heartbeat"); const app = (await cloudHeartbeats()).find((a: { name: string }) => a.name === TICK_HEARTBEAT); value = app ? { state: app.state, label: app.checks?.[0]?.label ?? "" } : null; }
  catch { /* no answer reads as no reading */ }
  outsideCache = { at: Date.now(), value };
  return value;
}
/** The cloud's view of the tick. A stale answer is served while a fresh one is fetched; the first ask waits a moment and then goes on without it. */
async function outsideWatcher(): Promise<Outside> {
  if (outsideCache && Date.now() - outsideCache.at < OUTSIDE_TTL_MS) return outsideCache.value;
  outsideInFlight ??= readOutside().finally(() => { outsideInFlight = null; });
  if (outsideCache) return outsideCache.value;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([outsideInFlight, new Promise<Outside>((resolve) => { timer = setTimeout(() => resolve(null), OUTSIDE_WAIT_MS); })]); }
  finally { clearTimeout(timer); }
}
/** A heartbeat nothing has ever written reads as no reading, not as stopped: only a beat that exists and went stale is wrong. */
export function seenBeats<T extends { beats: Array<{ ts: string | null }> }>(inputs: T): T { return { ...inputs, beats: inputs.beats.filter((beat) => beat.ts !== null) }; }
async function systemHealth(): Promise<unknown> {
  const now = Date.now();
  if (healthCache && now - healthCache.at < HEALTH_TTL_MS) return healthCache.value;
  try {
    const { readInputs, readCaught, judge } = await import("../../VIGIL/Health");
    const [scan, served, outside] = await Promise.all([
      runningScan() as Promise<{ available?: boolean; trees?: unknown[]; findings?: { kind: string; title: string }[] }>,
      fetch(`http://127.0.0.1:${pulsePort()}/healthz`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.json() as Promise<{ status?: string; reasons?: string[]; uptime?: number; memory?: { heapUsedMb?: number } }>).catch(() => null),
      outsideWatcher(),
    ]);
    if (!caughtCache || now - caughtCache.at >= CAUGHT_TTL_MS) caughtCache = { at: now, value: readCaught(new Date(now)) };
    // This handler answering means Pulse is serving; /healthz adds its reasons, uptime and memory when it can be reached.
    const pulse = served && typeof served.status === "string" ? { status: served.status, reasons: served.reasons ?? [], uptimeS: typeof served.uptime === "number" ? served.uptime : null, heapMb: served.memory?.heapUsedMb ?? null } : { status: "ok", reasons: [], uptimeS: Math.round(process.uptime()), heapMb: null };
    const value = { available: true, ...judge({ ...seenBeats(readInputs(new Date(now))), ...caughtCache.value, scan: scan.available && Array.isArray(scan.trees) ? { trees: scan.trees.length, findings: (scan.findings ?? []).map(({ kind, title }) => ({ kind, title })) } : null, pulse, outside, readMs: lastComposeMs }) };
    // A verdict made while the cloud's answer is still on its way is served once and not kept, so the next read has it.
    if (outside !== null || !outsideInFlight) healthCache = { at: now, value };
    return value;
  } catch (error) { return { available: false, reason: `health read failed: ${error instanceof Error ? error.message : String(error)}` }; }
}
/**
 * The watcher page's parts no watcher has filled yet (Pulse ISA F67, Decisions 2026-12-06 14:20). Before Vigil's first tick
 * every check a watcher reads has no reading, nothing has been caught, and no finding has been judged, so the health answer
 * files `checks` and `caught` and the running scan files `findings` under `unavailable`; the dashboard lays the vigil
 * sample over exactly those parts (samples/registry.ts). The live readings in the answer are untouched. Once Vigil has
 * ticked nothing is filed, so an install with its own watchers is never sampled (ISC-1331). Pure.
 */
export function firstBootParts(route: "/api/vigil/health" | "/api/vigil/running", answer: unknown, tickTs: string | null): unknown {
  if (tickTs !== null || !answer || typeof answer !== "object" || (answer as { available?: unknown }).available === false) return answer;
  const why = "Vigil has not ticked on this machine yet, so no watcher has read, caught or judged anything.";
  const unavailable = route === "/api/vigil/health" ? { checks: why, caught: why } : { findings: why };
  return { ...(answer as Record<string, unknown>), unavailable: { ...((answer as { unavailable?: Record<string, unknown> }).unavailable ?? {}), ...unavailable } };
}
/** When Vigil last ticked, as the health reader reads it (LIFEOS/VIGIL/Health.ts readInputs), or null before its first tick. */
export const lastTick = (): string | null => json<{ ts?: string } | null>("last-tick.json", null)?.ts ?? null;
export function start(): void { state.running = true; catchUpAsync(Date.now()).catch((error) => console.error(`[${MODULE_NAME}] outbox warm-up failed; the first request will retry it:`, error)); console.log(`[${MODULE_NAME}] Started — serving /api/vigil`); }
export async function handleRequest(req: Request, pathname: string): Promise<Response | null> { if (!pathname.startsWith("/api/vigil")) return null; if (!policyModule || !adaptersModule) return Response.json({ available: false, configured: false, reason: "Vigil is not part of this install." }); if (req.method !== "GET") return new Response("method not allowed", { status: 405 }); if (pathname === "/api/vigil/running") return Response.json(firstBootParts(pathname, await runningScan(), lastTick())); if (pathname === "/api/vigil/health") return Response.json(firstBootParts(pathname, await systemHealth(), lastTick())); const now = Date.now(); if (pathname !== "/api/vigil/banner" && !live.inFlight && now - live.startedAt >= LIVE_PROBE_MS) void probeLive(); const hit = state.cache && state.cache.expiresAt > now ? state.cache.payload : null, cached = hit !== null, p = hit ?? await freshPayload(now); if (!hit) state.cache = { payload: p, expiresAt: Date.now() + CACHE_TTL_MS }; if (pathname === "/api/vigil/banner") return Response.json({ alert: p.tick.stale || (p.counts.by_severity.critical ?? 0) > 0, critical_24h: p.events.filter((event) => event.severity === "critical" && Date.parse(event.ts) >= now - DAY_MS).length, stale: p.tick.stale }); return Response.json({ ...p, database: { ...p.database, api: { ...p.database.api, cached } } }); }
export function health(): { running: boolean } { return { running: state.running }; }
/** What the outbox index holds right now (the rows kept against every row counted), for the tests and for anyone asking what the cache costs; null before the first read. */
export function outboxCache(): { rows: number; total: number; pruned: boolean; sources: number } | null { return files ? { rows: files.outbox.rows.length, total: files.outbox.total, pruned: files.outbox.pruned, sources: files.outbox.sources.size } : null; }
