/**
 * plans adapter — Vigil ISA F20 ISC-504 (Socrates F2: answers come from engines already running): is every plan {{PRINCIPAL_NAME}}
 * agreed by text in the last day on his calendar?
 *
 * refs: plans-on-calendar
 *
 * Reads the decision rows Vigil's plans path (LIFEOS/VIGIL/Plans.ts) wrote to Replay in the last 24 hours (stream
 * `vigil`, kind `plan-decision`). Every row whose verdict says the plan was settled (add, would-add, already-added,
 * already-on-calendar) names a start; each start is checked against the Personal calendar with gcal.ts list (the
 * calendar's own read). One settled plan with no event within an hour of its start fails the question, so the miss is
 * caught even when the live path is broken or still in dry-run. No settled plan in the window passes; a calendar read
 * that fails is unknown, never pass. Read-only: it never writes the calendar.
 * @version 1.0.0
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Adapter } from "./types";
import type { AnswerInput } from "../Store";
import type { Question } from "../Registry";

const VERSION = "plans/1.0.0";
const WINDOW_MS = 24 * 3_600_000;
const SAME_SLOT_MS = 60 * 60_000;
export const SETTLED = new Set(["add", "would-add", "already-added", "already-on-calendar"]);

export interface PlanRow { ts: string; pointer: string; verdict: string; start: string }
export interface PlansDeps {
  rows: (sinceMs: number) => PlanRow[];
  /** Event start times on the Personal calendar between two instants. */
  events: (fromIso: string, toIso: string) => Promise<string[]>;
  now: () => Date;
}

/** Settled plans from the last day, one per thread and start (a thread judged twice is one plan). */
export function settledPlans(rows: PlanRow[]): PlanRow[] {
  const seen = new Map<string, PlanRow>();
  for (const r of rows) if (SETTLED.has(r.verdict) && r.start) seen.set(`${r.pointer.replace(/:\d+$/, "")}|${r.start}`, r);
  return [...seen.values()];
}

export async function answerPlansOnCalendar(q: Question, deps: PlansDeps): Promise<AnswerInput> {
  const now = deps.now();
  const plans = settledPlans(deps.rows(now.getTime() - WINDOW_MS));
  const computed_from = { touched: ["Replay stream vigil, kind plan-decision (24 h)", "Personal calendar (gcal.ts list)"], untouched: ["threads the plans path never judged (the Messages reader's own health is the ops adapter's)"] };
  if (plans.length === 0) return { question_id: q.id, verdict: "pass", value: "0 plans", evidence: "no settled plan in the last 24 hours", computed_from, closer_version: VERSION };
  const missing: string[] = [];
  for (const p of plans) {
    const t = Date.parse(p.start);
    const starts = await deps.events(new Date(t - SAME_SLOT_MS).toISOString(), new Date(t + SAME_SLOT_MS).toISOString());
    if (!starts.some((s) => s.length > 10 && Math.abs(Date.parse(s) - t) <= SAME_SLOT_MS)) missing.push(`${p.start} (${p.pointer}, ${p.verdict})`);
  }
  return missing.length
    ? { question_id: q.id, verdict: "fail", value: `${missing.length}/${plans.length} missing`, evidence: `agreed plans with no Personal calendar event: ${missing.join("; ").slice(0, 400)}`, computed_from, closer_version: VERSION }
    : { question_id: q.id, verdict: "pass", value: `${plans.length}/${plans.length} on calendar`, evidence: "every settled plan of the last 24 hours has an event within an hour of its start", computed_from, closer_version: VERSION };
}

/** The calendar reader is a private skill a public install does not carry; without it the read is unknown, never pass. */
export function requireCalendarReader(path: string): void {
  if (!existsSync(path)) throw new Error(`no calendar reader installed (${path} is absent)`);
}

async function liveDeps(): Promise<PlansDeps> {
  const { scan } = await import("../../REPLAY/index");
  const gcal = join(import.meta.dir, "../../../skills/_CALENDAR/Tools/gcal.ts");
  return {
    now: () => new Date(),
    rows: (sinceMs) => scan({ streams: ["vigil"], classes: ["personal"], fromDate: new Date(sinceMs).toISOString().slice(0, 10) }).rows
      .filter((r) => r.kind === "plan-decision" && Date.parse(r.ts) >= sinceMs)
      .flatMap((r) => { const d = r.data as Partial<PlanRow>; return typeof d.verdict === "string" && typeof d.start === "string" && typeof d.pointer === "string" ? [{ ts: r.ts, pointer: d.pointer, verdict: d.verdict, start: d.start }] : []; }),
    events: async (from, to) => {
      if (process.env.NODE_ENV === "test") throw new Error("plans adapter: the real calendar is refused under NODE_ENV=test");
      requireCalendarReader(gcal);
      const { stdout } = await promisify(execFile)("bun", [gcal, "list", "--calendar", "personal", "--from", from, "--to", to], { timeout: 60_000, maxBuffer: 4 << 20 });
      const out = JSON.parse(stdout) as { items?: Array<{ start?: { dateTime?: string } }>; degraded?: unknown[] };
      if (!Array.isArray(out.items) || (out.degraded?.length ?? 0) > 0) throw new Error("calendar read incomplete");
      return out.items.flatMap((e) => (typeof e.start?.dateTime === "string" ? [e.start.dateTime] : []));
    },
  };
}

export const plans: Adapter = {
  name: "plans",
  version: VERSION,
  async answers(questions: Question[]): Promise<AnswerInput[]> {
    const deps = await liveDeps();
    const out: AnswerInput[] = [];
    for (const q of questions) {
      if (q.answerer?.ref !== "plans-on-calendar") { out.push({ question_id: q.id, verdict: "unknown", evidence: `unknown ref ${String(q.answerer?.ref)}`, computed_from: { touched: [], untouched: ["plans"] }, closer_version: VERSION }); continue; }
      try { out.push(await answerPlansOnCalendar(q, deps)); }
      catch (e) { out.push({ question_id: q.id, verdict: "unknown", evidence: `could not read: ${(e as Error).message.slice(0, 200)}`, computed_from: { touched: [], untouched: ["Personal calendar"] }, closer_version: VERSION }); }
    }
    return out;
  },
};
