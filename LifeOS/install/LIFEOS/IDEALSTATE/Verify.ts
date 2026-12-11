/**
 * Verify — the reconcile-side check that an applied move actually moved its target.
 *
 * An Upgrades record serves an ideal-state row when its claim, evidence, notes or target
 * surface name the row's IS- id. VERIFY_AFTER_DAYS after the record was applied, reconcile
 * compares the row's reading from before the apply with its latest reading since, and records
 * one verdict per record and row in the loop's state dir (verifications.jsonl):
 *
 *   closer       the reading moved toward the target
 *   not-closer   it held or moved away
 *   unreadable   no reading before the apply, none since, or the row reads nothing today
 *
 * This never changes an Upgrades record: moving one to `verified` stays a decision for the
 * principal or the tool that applied it. Pure; reconcile passes the stores in and writes the result.
 *
 * Moves (Loop ISA ISC-27, 27.1): every move the Loop made on a row is re-measured once its window ends. A move
 * is a goal text the reconcile or the pace check raised (sent, held or failed, as Vigil decided) or a Loop row the
 * weeks speed wrote (shadow: written, never sent). The window is the move's own rate period for a rate row, else
 * VERIFY_AFTER_DAYS. The verdict is a state word: closed (the target was met), moved (closer, not met), unchanged,
 * or unknown (no reading before or after). It says where the row stands, never that the move caused it, and each
 * recheck carries the move's delivery, so held and shadow moves are the control for sent ones.
 * A rate row is counted from its own item times inside the move's period (exact before and after counts, never the
 * nearest daily reading); RECHECK_METHOD versions the rules, and a move is rechecked once per method.
 *
 * @version 1.2.0.0
 */
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ReconcileReport } from "./Reconcile";
import { countIn, periodBounds } from "./Rate";
type RatePeriod = Parameters<typeof periodBounds>[0];
import { invariant } from "../TOOLS/Invariant";
import { vigilEvent, type VigilEvent } from "../TOOLS/lib/VigilOptional";

export const VERIFY_AFTER_DAYS = 14;
const DAY = 86_400_000;
const IS_ID = /\bIS-\d{4,}\b/g;

/** The fields of an Upgrades record this reads (LIFEOS/TOOLS/Upgrades.ts UpgradeRecord). */
export type UpgradeLike = { id: string; status: string; claim: string; evidence?: string[]; notes?: string[]; target_surface?: string; recommendation?: string };
export type Measurement = { ts: string; key: string; value: number; kind?: string };
export type Verdict = "closer" | "not-closer" | "unreadable";
export type Verification = { upgrade_id: string; row: string; applied_at: string; checked_at: string; before: number | null; after: number | null; target: number | null; verdict: Verdict };

/** The IS- ids an Upgrades record names, in order, each once. */
export function servedRows(u: UpgradeLike): string[] {
  const text = [u.claim, u.target_surface ?? "", u.recommendation ?? "", ...(u.evidence ?? []), ...(u.notes ?? [])].join("\n");
  return [...new Set(text.match(IS_ID) ?? [])];
}

/** When the record was applied, from its `<iso> — applied` note. */
export function appliedAt(u: UpgradeLike): string | null {
  for (const n of u.notes ?? []) { const m = n.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+—\s+applied\b/); if (m) return m[1]!; }
  return null;
}

/** Every applied record serving a bound row, due and not yet checked, with its verdict. */
export function verifyApplied(o: { now: Date; upgrades: UpgradeLike[]; report: ReconcileReport; history: Measurement[]; done: Verification[] }): Verification[] {
  const done = new Set(o.done.map((v) => `${v.upgrade_id}|${v.row}`));
  const rows = new Map(o.report.rows.map((r) => [r.key, r]));
  const out: Verification[] = [];
  for (const u of o.upgrades) {
    if (u.status !== "applied" && u.status !== "verified") continue;
    const at = appliedAt(u);
    if (!at || o.now.getTime() - Date.parse(at) < VERIFY_AFTER_DAYS * DAY) continue;
    for (const id of servedRows(u)) {
      const row = rows.get(id);
      if (!row || done.has(`${u.id}|${id}`)) continue; // serves no bound row, or already checked
      if (row.rate) continue; // a rate row's count resets each period, so before and after are not comparable
      const mine = o.history.filter((h) => h.key === id).sort((a, b) => a.ts.localeCompare(b.ts));
      const before = mine.filter((h) => h.ts <= at).at(-1)?.value ?? null;
      const after = row.state === "unreadable" ? null : (mine.filter((h) => h.ts > at && Date.parse(h.ts) <= o.now.getTime()).at(-1)?.value ?? null);
      const target = row.target ?? null;
      let verdict: Verdict = "unreadable";
      if (before !== null && after !== null && target !== null) verdict = Math.abs(target - after) < Math.abs(target - before) ? "closer" : "not-closer";
      out.push({ upgrade_id: u.id, row: id, applied_at: at, checked_at: o.now.toISOString(), before, after, target, verdict });
    }
  }
  return out;
}

/**
 * The Upgrades records, read-only. Under `bun test` it reads only a store a test names
 * (LIFEOS_UPGRADES_DIR), so no test ever depends on the live queue.
 */
export function liveUpgrades(): UpgradeLike[] {
  const dir = process.env.LIFEOS_UPGRADES_DIR;
  if (process.env.NODE_ENV === "test" && !dir) return [];
  if (dir && !existsSync(join(dir, "records"))) return [];
  const { listUpgrades } = require("../TOOLS/Upgrades") as { listUpgrades: () => unknown[] }; // loaded only when needed: reconcile stays light without it
  return listUpgrades() as unknown as UpgradeLike[];
}

/** One move on one row (Loop ISA ISC-27). delivery: what Vigil did with a text, or "shadow" for a Loop row that was only written. */
export type Move = { id: string; ts: string; row: string; kind: "text" | "upgrade"; origin: "reconcile" | "pace-check" | "loop-weeks"; delivery: "sent" | "held" | "failed" | "shadow" | "unknown" };
export type RecheckVerdict = "closed" | "moved" | "unchanged" | "unknown";
export type Recheck = { move_id: string; method: number; row: string; move_ts: string; kind: Move["kind"]; origin: Move["origin"]; delivery: Move["delivery"]; window_end: string; checked_at: string; before: number | null; after: number | null; target: number | null; verdict: RecheckVerdict };
/** A rate row's measure and this run's item times; times is null when the row could not be read this run (its moves wait). */
export type RateSource = { per: RatePeriod; target: number; times: number[] | null };
/** The event fields a move is read from (Replay's event rows, as Vigil's outbox holds them). */
export type EventLike = { id: string; source: string; ts: string; kind?: string; severity?: string; ref?: string | null; summary?: string; meta?: Record<string, unknown> };

/** Version of the recheck rules. Method 1 read rate rows from daily readings. Method 2 counts item times. */
export const RECHECK_METHOD = 2;
/** A rate row's window is its own period, capped so a monthly or yearly period is still re-measured within the lookback. */
export const RATE_WINDOW_CAP_DAYS = 31;
const ONE_ID = /^IS-\d{4,}$/;
const RANK: Record<string, number> = { sent: 3, failed: 2, held: 1 };

/** The moves in a run of events: goal texts with Vigil's decision on each, and the weeks speed's text and upgrade rows. Pure. */
export function movesFrom(events: EventLike[]): Move[] {
  const decided = new Map<string, Move["delivery"]>();
  for (const e of events) {
    if (e.source !== "vigil" || e.kind !== "notification" || !e.ref) continue;
    const d = String(e.meta?.decision ?? "");
    if (!(d in RANK)) continue;
    const had = decided.get(e.ref);
    if (!had || RANK[d]! > (RANK[had] ?? 0)) decided.set(e.ref, d as Move["delivery"]);
  }
  const out: Move[] = [];
  for (const e of events) {
    if (e.source === "ideal-state" && e.severity === "high" && e.ref) {
      const base = { ts: e.ts, kind: "text" as const, origin: (e.meta?.check === "pace" ? "pace-check" : "reconcile") as Move["origin"], delivery: decided.get(e.id) ?? "unknown" };
      if (ONE_ID.test(e.ref)) out.push({ ...base, id: e.id, row: e.ref });
      // The non-rate close-now text names several rows in one event: one move per row it names.
      else if (e.ref === "close-now") for (const row of new Set(e.summary?.match(IS_ID) ?? [])) out.push({ ...base, id: `${e.id}:${row}`, row });
    } else if (e.source === "loop" && e.meta?.speed === "weeks" && (e.meta.move === "text" || e.meta.move === "upgrade") && ONE_ID.test(String(e.meta.row ?? ""))) {
      out.push({ id: e.id, ts: e.ts, row: String(e.meta.row), kind: e.meta.move, origin: "loop-weeks", delivery: "shadow" });
    }
  }
  return out;
}

/** When a move's window ends: its own rate period (capped) for a rate row, else VERIFY_AFTER_DAYS after it. */
export function windowEnd(m: Move, rate?: Pick<RateSource, "per">): number {
  const t = Date.parse(m.ts);
  if (rate) return Math.min(periodBounds(rate.per, new Date(t)).end, t + RATE_WINDOW_CAP_DAYS * DAY);
  return t + VERIFY_AFTER_DAYS * DAY;
}

/**
 * Every move whose window has ended and has no recheck under this method, re-measured against its row. Pure.
 * A rate row counts its item times inside the move's period: before = items by the move, after = items by the window end.
 * Any other row takes its last reading by the move and its reading at check time, which must be from the window's last day.
 */
export function recheckMoves(o: { now: Date; moves: Move[]; report: ReconcileReport; history: Measurement[]; done: Array<{ move_id?: string; method?: number }>; rates?: Map<string, RateSource> }): Recheck[] {
  const done = new Set(o.done.filter((d) => (d.method ?? 1) === RECHECK_METHOD).map((d) => d.move_id).filter(Boolean));
  const rows = new Map(o.report.rows.map((r) => [r.key, r]));
  const now = o.now.getTime();
  const out: Recheck[] = [];
  for (const m of o.moves) {
    const row = rows.get(m.row);
    if (!row || done.has(m.id)) continue;
    const rate = o.rates?.get(m.row) ?? (row.rate ? null : undefined); // null: a rate row with no times this run
    if (rate === null || (rate && rate.times === null)) continue; // wait for a run that can read it
    const t = Date.parse(m.ts);
    const end = windowEnd(m, rate);
    if (end > now) continue; // still inside its window
    let before: number | null = null, after: number | null = null, target: number | null = null, verdict: RecheckVerdict = "unknown";
    if (rate) {
      const b = periodBounds(rate.per, new Date(t));
      before = countIn(rate.times!, b, t);
      after = countIn(rate.times!, b, end - 1);
      target = rate.target;
      verdict = after >= target ? "closed" : after > before ? "moved" : "unchanged";
    } else {
      const mine = o.history.filter((h) => h.key === m.row && h.kind !== "rate").sort((a, b) => a.ts.localeCompare(b.ts));
      before = mine.filter((h) => Date.parse(h.ts) <= t).at(-1)?.value ?? null;
      const last = mine.filter((h) => Date.parse(h.ts) > t && Date.parse(h.ts) <= now).at(-1);
      after = last && Date.parse(last.ts) >= end - DAY ? last.value : null; // a reading from before the window's last day is not a re-measurement
      target = row.target ?? null;
      if (before !== null && after !== null && target !== null) {
        const up = (row.baseline ?? before) <= target; // direction from where the row started, so a row sitting on its target still reads honestly
        verdict = (up ? after >= target : after <= target) ? "closed" : Math.abs(target - after) < Math.abs(target - before) ? "moved" : "unchanged";
      }
    }
    done.add(m.id);
    out.push({ move_id: m.id, method: RECHECK_METHOD, row: m.row, move_ts: m.ts, kind: m.kind, origin: m.origin, delivery: m.delivery, window_end: new Date(end).toISOString(), checked_at: o.now.toISOString(), before, after, target, verdict });
  }
  for (const r of out) invariant(r.move_id.length > 0 && ONE_ID.test(r.row) && Date.parse(r.window_end) <= now, "a recheck names its move, its row and a window that has ended");
  return out;
}

export const MOVE_LOOKBACK_DAYS = 45;

const NEEDLES = ['"source":"ideal-state"', '"source":"loop"', '"source":"vigil"'].map((s) => Buffer.from(s));
const NL = 10;

/** The whole lines in a buffer that contain one of the needles, each decoded once; every other line is never decoded. */
function* linesWith(buf: Buffer): Generator<string> {
  const starts = new Set<number>();
  for (const nd of NEEDLES) for (let i = buf.indexOf(nd); i >= 0; i = buf.indexOf(nd, i + nd.length)) starts.add(buf.lastIndexOf(NL, i) + 1);
  for (const s of [...starts].sort((a, b) => a - b)) { const e = buf.indexOf(NL, s); yield buf.toString("utf8", s, e < 0 ? buf.length : e); }
}

/** The lines of a file that can hold a move, found by byte search in 4 MB chunks, so a large archive is never decoded whole. */
function* candidateLines(path: string): Generator<string> {
  const fd = openSync(path, "r");
  const chunk = Buffer.alloc(1 << 22);
  let carry = Buffer.alloc(0);
  try {
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      const last = buf.lastIndexOf(NL);
      carry = Buffer.from(last < 0 ? buf : buf.subarray(last + 1)); // a copy: the chunk is reused
      if (last >= 0) yield* linesWith(buf.subarray(0, last + 1));
    }
    if (carry.length) yield* linesWith(carry);
  } finally { closeSync(fd); }
}

/** A line can hold a move or a decision on one; everything else is skipped before parsing. */
const mayMatter = (line: string) =>
  line.includes('"source":"ideal-state"') || (line.includes('"source":"loop"') && line.includes('"speed":"weeks"')) || (line.includes('"source":"vigil"') && line.includes('"decision":"'));

/**
 * The live moves, from the event rows Vigil's outbox and its daily archives hold over the lookback.
 * Under `bun test` it reads only a state dir a test names (VIGIL_STATE_DIR), so no test depends on the live record.
 */
export function liveMoves(now: Date): Move[] {
  const dir = process.env.VIGIL_STATE_DIR || (process.env.NODE_ENV === "test" ? "" : join(process.env.HOME ?? "", ".local/state/lifeos/vigil"));
  if (!dir || !existsSync(dir)) return [];
  const since = now.getTime() - MOVE_LOOKBACK_DAYS * DAY;
  const files = [join(dir, "outbox.jsonl")];
  const arch = join(dir, "archive");
  if (existsSync(arch)) for (const f of readdirSync(arch)) { const d = f.match(/^outbox-(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1]; if (d && Date.parse(d) >= since) files.push(join(arch, f)); }
  const events: EventLike[] = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const line of candidateLines(f)) {
      if (!mayMatter(line)) continue;
      try { const e = JSON.parse(line) as EventLike; if (Date.parse(e.ts) >= since) events.push(e); } catch { /* a torn line is skipped */ }
    }
  }
  const seen = new Set<string>();
  return movesFrom(events).filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

/** The Replay row for one recheck (ISC-27.1): info severity, so it is a record and never a text; deduped on the move and method. */
export function recheckEvent(r: Recheck): VigilEvent {
  const occ = createHash("sha256").update(`${r.move_id}|${r.method}`).digest("hex").slice(0, 16);
  return vigilEvent("loop", r.row, "recheck", "info", `Loop recheck: ${r.row} ${r.verdict}`,
    `${r.row} after a ${r.delivery} ${r.kind} from ${r.origin} on ${r.move_ts.slice(0, 10)}: ${r.before ?? "?"} then ${r.after ?? "?"} of ${r.target ?? "?"} by ${r.window_end.slice(0, 10)}, so ${r.verdict}.`, "life", null, occ);
}
