/**
 * moment.ts — "what was going on at T, across everything" from the record on this Mac (Replay ISA F24, ISC-544..548).
 *
 * A minute index lets queries find nearby events without parsing an entire day of the record:
 * for each segment, rows per minute by stream and the byte range holding each minute's rows, plus a small catalog
 * (per segment: its time span, quarter-hours, streams, size, sealed). The index is built by streaming each file in
 * bounded chunks and reading only two envelope fields per line, never parsing a row. It lives under the Replay state
 * dir (never MEMORY/STATE, which the drill counts), is derived, and can be deleted and rebuilt at any time.
 *
 * A past segment whose size has not moved is never read again; a growing segment is read from its saved offset.
 * moment() reads only the byte ranges of the window's minutes and returns envelopes: no data, ref or body leaves it.
 *
 * @version 1.0.0.0
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { listSegments, replayDir, replayStateDir, utcDate, type Segment } from "./record";
import { STREAMS } from "../streams";

const MIN = 60_000;
const QUARTER = 15 * MIN;
const CHUNK = 4 << 20;
/** v2 (2026-12-02): the seal check reads only the envelope, so every v1 "sealed" mark is recomputed. */
const INDEX_VERSION = 2;
export const MAX_WINDOW_MIN = 120;
/** Envelopes a moment hands back; every row still counts in the lanes and the counts. */
const ROW_CAP = 1000;
/** Two minute spans closer than this are read as one; farther apart, the bytes between them are skipped. */
const SPAN_GAP = 64 << 10;

const TS = Buffer.from('"ts":"');
const STREAM = Buffer.from('"stream":"');
const SEAL = Buffer.from('"kind":"seal"');
/** Where a row's envelope ends: the seal check never looks inside a row's data. */
const DATA = Buffer.from(',"data":');
const SYSTEM_ORIGIN = '"origin":"system"';
const QUOTE = 0x22;
const NL = 0x0a;

/** [rows, first byte, end byte, { stream: rows }] for one minute of one segment. */
type Cell = [number, number, number, Record<string, number>];
export interface SegEntry {
  rel: string; class: string; date: string; writer: string;
  /** Bytes indexed, always at a line end. */
  size: number; rows: number; bad: number;
  /** First and last minute (epoch minutes) of a row's own time; null for a segment with no row yet. */
  minMin: number | null; maxMin: number | null;
  /** Quarter-hours (epoch quarters) holding a row. */
  q: number[];
  streams: Record<string, number>;
  sealed: boolean;
}
interface DayFile { v: number; cells: Record<string, Record<string, Cell>> }
interface Catalog { v: number; segments: Record<string, SegEntry> }

export function momentDir(): string { return join(replayStateDir(), "moment", "v" + INDEX_VERSION); }
const catalogPath = () => join(momentDir(), "catalog.json");
const dayPath = (cls: string, date: string) => join(momentDir(), cls, date + ".json");

function readJson<T>(p: string, empty: T): T {
  try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return empty; }
}
function writeAtomic(p: string, value: unknown): void {
  const root = momentDir();
  invariant(p.startsWith(root + "/"), "the minute index writes only under its own dir: " + p);
  invariant(!p.includes("/MEMORY/STATE/"), "the minute index never lands under MEMORY/STATE");
  mkdirSync(dirname(p), { recursive: true });
  const tmp = p + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, p);
}

/** A string field's value inside one line, searched only within the line (a search past it would scan the whole chunk). */
function field(line: Buffer, key: Buffer): string | null {
  const at = line.indexOf(key);
  if (at < 0) return null;
  const from = at + key.length;
  const close = line.indexOf(QUOTE, from);
  if (close < 0) return null;
  return line.toString("latin1", from, close);
}

/**
 * Index one segment from `entry.size` to its last complete line, adding to its cells. Reads in CHUNK-sized pieces, so
 * memory stays bounded whatever the file's size.
 */
function indexSegment(abs: string, entry: SegEntry, cells: Record<string, Cell>, fileSize: number): void {
  invariant(entry.size <= fileSize, "a segment never shrinks below what was indexed: " + entry.rel);
  const fd = openSync(abs, "r");
  try {
    let pos = entry.size;
    // One buffer for the whole file: the unread tail of the last chunk is moved to its front and the next chunk read
    // in behind it, so nothing is allocated per chunk. It grows only for a line longer than a chunk.
    let buf = Buffer.allocUnsafe(CHUNK * 2);
    let have = 0;
    let haveAt = pos;
    const q = new Set(entry.q);
    let lastWasSeal = entry.sealed;
    while (pos < fileSize) {
      if (buf.length - have < CHUNK) { const bigger = Buffer.allocUnsafe(buf.length * 2); buf.copy(bigger, 0, 0, have); buf = bigger; }
      const want = Math.min(CHUNK, fileSize - pos);
      const got = readSync(fd, buf, have, want, pos);
      if (got <= 0) break;
      pos += got;
      const end = have + got;
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(NL, start);
        if (nl < 0 || nl >= end) break;
        const lineAt = haveAt + start;
        if (nl > start) {
          const line = buf.subarray(start, nl);
          const env = line.indexOf(DATA);
          if ((env < 0 ? line : line.subarray(0, env)).indexOf(SEAL) >= 0) { lastWasSeal = true; }
          else {
            lastWasSeal = false;
            const ts = field(line, TS);
            const stream = field(line, STREAM);
            const ms = ts ? Date.parse(ts) : NaN;
            if (!Number.isFinite(ms) || !stream) entry.bad++;
            else {
              const m = Math.floor(ms / MIN);
              const k = String(m);
              const lineEnd = lineAt + (nl - start) + 1;
              const c = cells[k] ?? (cells[k] = [0, lineAt, lineEnd, {}]);
              c[0]++;
              if (lineAt < c[1]) c[1] = lineAt;
              if (lineEnd > c[2]) c[2] = lineEnd;
              c[3][stream] = (c[3][stream] ?? 0) + 1;
              entry.rows++;
              entry.streams[stream] = (entry.streams[stream] ?? 0) + 1;
              entry.minMin = entry.minMin === null ? m : Math.min(entry.minMin, m);
              entry.maxMin = entry.maxMin === null ? m : Math.max(entry.maxMin, m);
              q.add(Math.floor(ms / QUARTER));
            }
          }
        }
        start = nl + 1;
      }
      buf.copy(buf, 0, start, end);
      have = end - start;
      haveAt += start;
      entry.size = haveAt;
    }
    entry.q = [...q].sort((a, b) => a - b);
    entry.sealed = lastWasSeal;
  } finally { closeSync(fd); }
}

/** True when the byte just before `at` is a newline, so indexing can resume there. */
function endsLineAt(abs: string, at: number): boolean {
  if (at === 0) return true;
  const fd = openSync(abs, "r");
  try { const one = Buffer.alloc(1); return readSync(fd, one, 0, 1, at - 1) === 1 && one[0] === NL; } finally { closeSync(fd); }
}

export interface RefreshResult { segments: number; read: number; bytes: number }

/**
 * Bring the index up to date for the given UTC dates (default: every date in the record). Segments whose size has not
 * moved are skipped on a stat alone, so a sealed past day costs nothing after its first index.
 */
export function refreshIndex(opts: { dates?: string[]; dir?: string } = {}): RefreshResult {
  const dir = opts.dir ?? replayDir();
  const cat = readJson<Catalog>(catalogPath(), { v: INDEX_VERSION, segments: {} });
  const want = opts.dates ? new Set(opts.dates) : null;
  const segs = listSegments(dir).filter((s) => s.class !== "customer" && (!want || want.has(s.date)));
  const byDay = new Map<string, Segment[]>();
  for (const s of segs) { const k = s.class + "/" + s.date; (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(s); }
  let read = 0, bytes = 0;
  for (const [k, list] of byDay) {
    const [cls, date] = k.split("/") as [string, string];
    let day: DayFile | null = null;
    for (const s of list) {
      let size: number;
      try { size = statSync(s.abs).size; } catch { continue; }
      const prior = cat.segments[s.rel];
      if (prior && prior.size === size) continue;
      day ??= readJson<DayFile>(dayPath(cls, date), { v: INDEX_VERSION, cells: {} });
      // A segment that shrank (a redaction) or no longer ends a line where the index stopped is indexed again from the start.
      const fresh = !prior || prior.size > size || !endsLineAt(s.abs, prior.size);
      const entry: SegEntry = fresh
        ? { rel: s.rel, class: cls, date, writer: s.rel.split("/").pop()!.replace(/\.jsonl$/, ""), size: 0, rows: 0, bad: 0, minMin: null, maxMin: null, q: [], streams: {}, sealed: false }
        : prior!;
      const cells = fresh ? (day.cells[s.rel] = {}) : (day.cells[s.rel] ??= {});
      const before = entry.size;
      indexSegment(s.abs, entry, cells, size);
      bytes += entry.size - before;
      read++;
      cat.segments[s.rel] = entry;
    }
    if (day) writeAtomic(dayPath(cls, date), day);
  }
  if (read) writeAtomic(catalogPath(), cat);
  return { segments: segs.length, read, bytes };
}

export function catalog(): Record<string, SegEntry> {
  return readJson<Catalog>(catalogPath(), { v: INDEX_VERSION, segments: {} }).segments;
}

// ── moment ──

export interface MomentRow {
  ts: string; writer: string; stream: string; class: string;
  kind?: string; severity?: string; op?: string; subject?: string; session?: string; app?: string; title?: string;
}
export interface Lane { key: string; label: string; rows: number; streams: Record<string, number>; perMinute: number[] }
export interface Moment {
  from: string; to: string; minutes: number;
  rows: MomentRow[]; truncated: boolean; total: number;
  lanes: Lane[];
  counts: { sessions: number; asks: number; toolCalls: number; commits: number; deploys: number; releases: number; refusals: number; events: number; appErrors: number; workflowRuns: number; conversations: number };
  sentence: string;
  blind: { silentWriters: string[]; unsealedDays: string[]; gaps: { day: string; check: string; count: number | null }[]; notIndexed: boolean };
}

/** Which lane each stream draws in; a stream not named here draws in "Other". */
export const LANES: { key: string; label: string; streams: string[] }[] = [
  { key: "sessions", label: "Sessions", streams: ["turn", "turn-end", "task-done", "tool-call", "route-turn", "verification", "skill-run", "tool-run", "worker-run"] },
  { key: "code", label: "Code and releases", streams: ["commit", "deploy", "release"] },
  { key: "apps", label: "Apps", streams: ["app-health", "app-event", "app-error"] },
  { key: "gates", label: "Gates", streams: ["move"] },
  { key: "watch", label: "Watching", streams: ["event", "vigil", "vigil-log", "observe"] },
  { key: "work", label: "Work and quality", streams: ["work", "work-board", "res", "campaign", "review", "errata", "output", "receipt", "label", "render"] },
  { key: "people", label: "People", streams: ["conversations", "mail", "relay", "messages", "memento", "amber", "learning"] },
  { key: "record", label: "The record", streams: ["statvs", "cloud", "collect", "turn-replay", "review-replay", "router-mode"] },
];
const laneOf = (stream: string) => LANES.find((l) => l.streams.includes(stream))?.key ?? "other";

const ENVELOPE = ["kind", "severity", "op", "subject", "session", "app", "title"] as const;

function project(line: string): MomentRow | null {
  let r: Record<string, unknown>;
  try { r = JSON.parse(line); } catch { return null; }
  if (typeof r.ts !== "string" || typeof r.stream !== "string" || typeof r.writer !== "string") return null;
  const out: MomentRow = { ts: r.ts, writer: r.writer, stream: r.stream, class: String(r.class ?? "") };
  for (const k of ENVELOPE) if (typeof r[k] === "string" && (r[k] as string).length) (out as any)[k] = (r[k] as string).slice(0, 200);
  return out;
}

function readRange(abs: string, a: number, b: number, onLine: (line: string) => void): void {
  const fd = openSync(abs, "r");
  try {
    let pos = a, carry = "";
    while (pos < b) {
      const want = Math.min(CHUNK, b - pos);
      const buf = Buffer.allocUnsafe(want);
      const got = readSync(fd, buf, 0, want, pos);
      if (got <= 0) break;
      pos += got;
      const text = carry + buf.toString("utf8", 0, got);
      const lines = text.split("\n");
      carry = lines.pop() ?? "";
      for (const l of lines) if (l) onLine(l);
    }
    if (carry) onLine(carry);
  } finally { closeSync(fd); }
}

/** Reconcile gaps recorded for a day: the statvs gap events (lib/reconcile.ts gapEvent), as check and count. */
function gapsOn(day: string, dir: string): { day: string; check: string; count: number | null }[] {
  const p = join(dir, "personal", day, "statvs.jsonl");
  if (!existsSync(p)) return [];
  const seen = new Map<string, number | null>();
  let size = 0;
  try { size = statSync(p).size; } catch { return []; }
  readRange(p, 0, size, (l) => {
    if (!l.includes("statvs-reconcile:")) return;
    try {
      const r = JSON.parse(l);
      const key = JSON.stringify(r).match(/statvs-reconcile:([a-z-]+):/);
      const check = key?.[1];
      if (!check) return;
      const n = typeof r.data?.meta?.count === "number" ? r.data.meta.count : typeof r.data?.count === "number" ? r.data.count : null;
      seen.set(check, n);
    } catch {}
  });
  return [...seen].map(([check, count]) => ({ day, check, count }));
}

function sentenceOf(minutes: number, c: Moment["counts"], total: number): string {
  if (total === 0) return "Nothing was recorded on this Mac in these " + minutes + " minutes.";
  const parts: string[] = [];
  const say = (n: number, one: string, many: string) => { if (n > 0) parts.push(n + " " + (n === 1 ? one : many)); };
  say(c.sessions, "session", "sessions");
  say(c.asks, "ask", "asks");
  say(c.toolCalls, "tool call", "tool calls");
  say(c.commits, "commit", "commits");
  say(c.deploys, "deploy", "deploys");
  say(c.releases, "release", "releases");
  say(c.workflowRuns, "workflow run", "workflow runs");
  say(c.refusals, "gate refusal", "gate refusals");
  say(c.events, "event", "events");
  say(c.appErrors, "app error", "app errors");
  say(c.conversations, "conversation row", "conversation rows");
  const head = parts.length ? parts.join(", ") : "only background rows";
  return "In these " + minutes + " minutes: " + head + " (" + total + " rows in all).";
}

/**
 * Every row whose own time falls in [from, to), from this Mac's record. Counts and lanes cover every row; the row list
 * holds at most ROW_CAP envelopes, most recent first kept when it is cut.
 */
export function moment(fromIn: Date | string | number, toIn: Date | string | number, opts: { dir?: string; now?: number; refresh?: boolean } = {}): Moment {
  const from = new Date(fromIn).getTime(), to = new Date(toIn).getTime();
  invariant(Number.isFinite(from) && Number.isFinite(to) && to > from, "a moment needs a window that ends after it starts");
  const minutes = Math.round((to - from) / MIN);
  invariant(minutes <= MAX_WINDOW_MIN, "a moment is at most " + MAX_WINDOW_MIN + " minutes");
  const dir = opts.dir ?? replayDir();
  const now = opts.now ?? Date.now();
  const fromMin = Math.floor(from / MIN), toMin = Math.ceil(to / MIN);
  const days = new Set<string>();
  for (let t = from - 86_400_000; t <= Math.min(to + 2 * 86_400_000, now + 86_400_000); t += 86_400_000) days.add(utcDate(t));
  days.add(utcDate(now));
  if (opts.refresh !== false) refreshIndex({ dates: [...days], dir });
  const cat = catalog();
  const hits = Object.values(cat).filter((e) => e.minMin !== null && e.maxMin! >= fromMin && e.minMin! < toMin);
  const lanes = new Map<string, Lane>();
  for (const l of [...LANES, { key: "other", label: "Other", streams: [] as string[] }]) lanes.set(l.key, { key: l.key, label: l.label, rows: 0, streams: {}, perMinute: new Array(minutes).fill(0) });
  const rows: MomentRow[] = [];
  const sessions = new Set<string>();
  const counts: Moment["counts"] = { sessions: 0, asks: 0, toolCalls: 0, commits: 0, deploys: 0, releases: 0, refusals: 0, events: 0, appErrors: 0, workflowRuns: 0, conversations: 0 };
  let total = 0;
  const dayFiles = new Map<string, DayFile>();
  const writersSeen = new Set<string>();
  for (const e of hits) {
    const key = e.class + "/" + e.date;
    const day = dayFiles.get(key) ?? dayFiles.set(key, readJson<DayFile>(dayPath(e.class, e.date), { v: INDEX_VERSION, cells: {} })).get(key)!;
    const cells = day.cells[e.rel] ?? {};
    // Each minute's byte span, merged where they touch: one late row at the end of a large segment then costs its own
    // span, never a read of everything between it and the window's other rows.
    const spans = Object.keys(cells).map(Number).filter((m) => m >= fromMin && m < toMin).map((m) => [cells[String(m)]![1], cells[String(m)]![2]] as [number, number]).sort((x, y) => x[0] - y[0]);
    const merged: [number, number][] = [];
    for (const s of spans) { const last = merged[merged.length - 1]; if (last && s[0] <= last[1] + SPAN_GAP) last[1] = Math.max(last[1], s[1]); else merged.push([s[0], s[1]]); }
    for (const [a, b] of merged) readRange(join(dir, e.rel), a, b, (line) => {
      const r = project(line);
      if (!r) return;
      const t = Date.parse(r.ts);
      if (!(t >= from && t < to) || r.kind === "seal") return;
      total++;
      writersSeen.add(e.writer);
      const lane = lanes.get(laneOf(r.stream))!;
      lane.rows++;
      lane.streams[r.stream] = (lane.streams[r.stream] ?? 0) + 1;
      lane.perMinute[Math.min(minutes - 1, Math.floor((t - from) / MIN))]++;
      if (r.session && ["turn", "tool-call", "turn-end"].includes(r.stream)) sessions.add(r.session);
      if (r.stream === "turn") { if (!line.includes(SYSTEM_ORIGIN)) counts.asks++; }
      else if (r.stream === "tool-call") counts.toolCalls++;
      else if (r.stream === "commit") counts.commits++;
      else if (r.stream === "deploy") counts.deploys++;
      else if (r.stream === "release") counts.releases++;
      else if (r.stream === "move") counts.refusals++;
      else if (r.stream === "event") counts.events++;
      else if (r.stream === "app-error") counts.appErrors++;
      else if (r.stream === "conversations") counts.conversations++;
      else if (r.stream === "res" && r.op === "create" && r.subject?.startsWith("run:")) counts.workflowRuns++;
      if (r.stream !== "tool-call") rows.push(r);
    });
  }
  counts.sessions = sessions.size;
  rows.sort((x, y) => (x.ts < y.ts ? 1 : x.ts > y.ts ? -1 : 0));
  const truncated = rows.length > ROW_CAP;

  // Blind spots: writers that usually write in these quarter-hours, days not sealed, gaps recorded on the days.
  const quarters: number[] = [];
  for (let q = Math.floor(from / QUARTER); q * QUARTER < to; q++) {
    const qs = Math.max(q * QUARTER, from), qe = Math.min((q + 1) * QUARTER, to, now);
    if (qe - qs >= QUARTER / 2) quarters.push(q);
  }
  const usual = new Map<string, Set<number>>();
  if (quarters.length) {
    const perDay = 96;
    for (const e of Object.values(cat)) {
      for (let k = 1; k <= 7; k++) {
        if (quarters.some((q) => e.q.includes(q - k * perDay))) {
          const s = usual.get(e.writer) ?? usual.set(e.writer, new Set()).get(e.writer)!;
          s.add(k);
        }
      }
    }
  }
  const silentWriters = [...usual].filter(([w, ks]) => ks.size >= 5 && !writersSeen.has(w)).map(([w]) => w).sort();
  const windowDays = [...new Set([utcDate(from), utcDate(to - 1)])];
  const today = utcDate(now);
  const unsealedDays = windowDays.filter((d) => d < today && Object.values(cat).some((e) => e.date === d && !e.sealed));
  const gaps = windowDays.flatMap((d) => gapsOn(d, dir));
  const notIndexed = !Object.values(cat).some((e) => e.date === utcDate(from));
  return {
    from: new Date(from).toISOString(), to: new Date(to).toISOString(), minutes,
    rows: rows.slice(0, ROW_CAP), truncated, total,
    lanes: [...lanes.values()].filter((l) => l.rows > 0),
    counts, sentence: sentenceOf(minutes, counts, total),
    blind: { silentWriters, unsealedDays, gaps, notIndexed },
  };
}

// ── footprint ──

export interface Footprint {
  days: string[];
  perDay: { date: string; bytes: number; byClass: Record<string, number> }[];
  writers: { writer: string; bytes: number; days: Record<string, number> }[];
  floods: { writer: string; date: string; bytes: number; median: number }[];
  total: number;
  silentStreams: string[];
}

const FLOOD_FACTOR = 10;
const FLOOD_FLOOR = 10 << 20;

/** Bytes per day per writer and per class from file sizes alone; a writer day over ten times its median (and 10 MB) is a flood. */
export function footprint(days = 30, opts: { dir?: string; now?: number } = {}): Footprint {
  const now = opts.now ?? Date.now();
  const dates: string[] = [];
  for (let k = days - 1; k >= 0; k--) dates.push(utcDate(now - k * 86_400_000));
  const want = new Set(dates);
  const perDay = new Map<string, { date: string; bytes: number; byClass: Record<string, number> }>(dates.map((d) => [d, { date: d, bytes: 0, byClass: {} }]));
  const writers = new Map<string, { writer: string; bytes: number; days: Record<string, number> }>();
  let total = 0;
  for (const s of listSegments(opts.dir ?? replayDir())) {
    if (s.class === "customer" || !want.has(s.date)) continue;
    let size = 0;
    try { size = statSync(s.abs).size; } catch { continue; }
    const w = s.rel.split("/").pop()!.replace(/\.jsonl$/, "");
    const d = perDay.get(s.date)!;
    d.bytes += size; d.byClass[s.class] = (d.byClass[s.class] ?? 0) + size;
    const wr = writers.get(w) ?? writers.set(w, { writer: w, bytes: 0, days: {} }).get(w)!;
    wr.bytes += size; wr.days[s.date] = (wr.days[s.date] ?? 0) + size;
    total += size;
  }
  const floods: Footprint["floods"] = [];
  for (const wr of writers.values()) {
    const vals = Object.values(wr.days).filter((v) => v > 0).sort((a, b) => a - b);
    if (vals.length < 5) continue;
    const median = vals[Math.floor(vals.length / 2)]!;
    for (const [date, bytes] of Object.entries(wr.days)) if (bytes > FLOOD_FACTOR * median && bytes > FLOOD_FLOOR) floods.push({ writer: wr.writer, date, bytes, median });
  }
  floods.sort((a, b) => (a.date < b.date ? -1 : 1));
  const seen = new Set<string>();
  for (const e of Object.values(catalog())) if (want.has(e.date)) for (const s of Object.keys(e.streams)) seen.add(s);
  const indexed = Object.values(catalog()).some((e) => want.has(e.date));
  const silentStreams = indexed ? Object.keys(STREAMS).filter((s) => !seen.has(s)).sort() : [];
  return { days: dates, perDay: [...perDay.values()], writers: [...writers.values()].sort((a, b) => b.bytes - a.bytes), floods, total, silentStreams };
}
