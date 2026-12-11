/**
 * Weeks — the Loop's daily speed over dated targets (Loop ISA ISC-18, 18.1, 45, 46, 47).
 *
 * The daily reconcile (`LIFEOS/IDEALSTATE/Reconcile.ts`) already measures every bound target and
 * gives it one tier. The weeks speed turns each tier into one Loop move:
 *
 *   on-track, drift  → let be     (drift is shown in Pulse; something is moving it)
 *   close-now        → text       (off pace with the deadline near, or a dead sensor)
 *   needs-input      → upgrade    (the next move needs the principal's judgment)
 *
 * Migration, as Vigil and Replay moved: the reconcile still sends its own close-now texts, so every
 * weeks row is info severity and marked `would_send`. Two deciders never text the same gap. At
 * cutover the reconcile stops emitting and these rows carry the moves.
 *
 * A target is written only when its tier differs from the last tier written for it. That memory is
 * a small derived file (`MEMORY/STATE/loop/weeks-last.json`); losing it costs one re-write per
 * target, never a lost change. A row the record refuses is not remembered, so the next run retries.
 * A report that is missing, malformed, stale (over 36 hours) or carries rows with no known tier is a
 * problem on the heartbeat, never a guess. A text the record's refusal check would reject is
 * withheld from the row, never allowed to drop the row.
 *
 * @version 0.0.2.0
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EventInput } from "../REPLAY/lib/event";
import { validateEvent } from "../REPLAY/lib/refuse";
import type { ReconcileReport } from "../IDEALSTATE/Reconcile";
import { TIERS } from "../IDEALSTATE/Tiers";
import { guarded, realWriter, shortId, type Writer } from "./Tick";

export type WeeksMove = { speed: "weeks"; rowId: string; tier: string; kind: "let-be" | "text" | "upgrade"; reason: string; text?: string; by: string };
export type Memory = { load: () => Record<string, string>; save: (last: Record<string, string>) => void };

export const STALE_HOURS = 36;
const ID_RE = /^IS-\d{4,}$/;
const KNOWN = new Set<string>(TIERS);
const ref = (key: string) => (ID_RE.test(key) ? key : `row-${shortId(key)}`);
export const WITHHELD = "Text withheld: the record would refuse it.";

export function weeksMoves(report: ReconcileReport): WeeksMove[] {
  return report.rows.flatMap((r): WeeksMove[] => {
    if (!r.tier || !KNOWN.has(r.tier)) return [];
    const base = { speed: "weeks" as const, rowId: ref(r.key), tier: r.tier, reason: r.tier_why ?? r.tier, by: r.by };
    if (r.tier === "close-now") return [{ ...base, kind: "text", text: r.next_move?.text ?? r.tier_why ?? "Off pace with the deadline close." }];
    if (r.tier === "needs-input") return [{ ...base, kind: "upgrade", text: r.next_move?.text ?? r.tier_why ?? "Needs a decision." }];
    return [{ ...base, kind: "let-be" }];
  });
}

/** Would the record accept this event? Its own refusal check, run on a copy. */
export function accepted(e: EventInput): boolean {
  try { validateEvent({ ...e, id: "00000000-0000-4000-8000-000000000000", ref: null, url: null }); return true; } catch { return false; }
}

/** The rows the moves write. Pure. Info only while the reconcile still sends (ISC-46). */
export function planWeeks(moves: WeeksMove[], now: string): EventInput[] {
  return moves.map((m) => {
    const e: EventInput = {
      source: "loop", ts: now, kind: "life", severity: "info",
      title: m.kind === "text" ? "Target needs closing now" : m.kind === "upgrade" ? "Target needs a decision" : "Target let be",
      summary: (m.text ?? m.reason).slice(0, 500),
      privacy_class: "personal",
      dedup_key: `loop:weeks:${m.rowId}:${m.tier}:${now.slice(0, 10)}`,
      meta: { speed: "weeks", move: m.kind, tier: m.tier, row: m.rowId, by: m.by, reason: m.reason.slice(0, 200), would_send: m.kind === "text" },
    };
    return accepted(e) ? e : { ...e, summary: WITHHELD, meta: { ...e.meta, reason: WITHHELD } };
  });
}

/** The derived memory of the last tier written per target. */
export function fileMemory(file = join(import.meta.dir, "..", "MEMORY", "STATE", "loop", "weeks-last.json")): Memory {
  return {
    load: () => { try { return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {}; } catch { return {}; } },
    save: (last) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(last, null, 2) + "\n"); },
  };
}
const ephemeral = (): Memory => { let last: Record<string, string> = {}; return { load: () => ({ ...last }), save: (m) => { last = { ...m }; } }; };

export type WeeksResult = { now: string; rows: number; moves: number; written: number; skipped: number; problems: string[] };

/** One weeks run, after the reconcile. Report, writer and memory are injectable; an injected writer gets an in-memory memory. */
export function weeks(opts: { now?: Date; report?: ReconcileReport | null; writer?: Writer; memory?: Memory } = {}): WeeksResult {
  const nowDate = opts.now ?? new Date();
  const now = nowDate.toISOString();
  const problems: string[] = [];
  let report = opts.report;
  if (report === undefined) {
    try {
      const { readJson, statePath } = require("../IDEALSTATE/Store") as typeof import("../IDEALSTATE/Store");
      report = readJson<ReconcileReport | null>(statePath("reconcile.json"), null);
    } catch (e) { problems.push(`reconcile report unreadable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`); report = null; }
  }
  let usable = false;
  if (!report) { if (!problems.length) problems.push("no reconcile report yet"); }
  else if (!Array.isArray(report.rows)) problems.push("reconcile report malformed: no rows");
  else {
    const age = nowDate.getTime() - Date.parse(report.generated_at ?? "");
    if (!Number.isFinite(age) || age > STALE_HOURS * 3_600_000) problems.push(`reconcile report stale: generated ${report.generated_at ?? "never"}`);
    else usable = true;
  }
  const rows = usable ? report!.rows : [];
  const unknown = rows.filter((r) => !r.tier || !KNOWN.has(r.tier)).length;
  if (unknown) problems.push(`${unknown} row(s) with no known tier`);
  const moves = usable ? weeksMoves(report!) : [];
  const writer = guarded(() => opts.writer ?? realWriter(1));
  const memory = opts.memory ?? (opts.writer ? ephemeral() : fileMemory());
  const last = memory.load();
  let written = 0, skipped = 0;
  for (const e of planWeeks(moves, now)) {
    const row = String(e.meta?.row), tier = String(e.meta?.tier);
    if (last[row] === tier) { skipped++; continue; }
    const r: { ok: boolean; skipped?: boolean; error?: string } = writer.once(e);
    if (!r.ok) { problems.push(`refused: ${row}${r.error ? ` (${r.error})` : ""}`); continue; }
    last[row] = tier;
    if (r.skipped) skipped++; else written++;
  }
  try { memory.save(last); } catch (e) { problems.push(`memory unwritable: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`); }
  const beat: EventInput = { source: "loop", ts: now, kind: "infra", severity: problems.length ? "medium" : "info", title: "Loop weeks run", summary: `${moves.length} target(s), ${written} written, ${skipped} unchanged, ${problems.length} problem(s)${problems.length ? `: ${problems[0]}` : ""}`.slice(0, 300), privacy_class: "personal", dedup_key: `loop:weeks-run:${now}`, meta: { speed: "weeks", rows: rows.length, moves: moves.length, written, skipped } };
  if (!writer.always(beat).ok) problems.push("heartbeat refused");
  return { now, rows: rows.length, moves: moves.length, written, skipped, problems };
}
