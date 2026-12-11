/**
 * /assay's data shapes and the pure reads the views draw from (Pulse ISA F74). The shapes mirror Assay's overview read
 * (LIFEOS/ASSAY/Overview.ts, `Assay.ts overview --json`); this file computes nothing Assay did not report, it only
 * decides how each number reads (good, thin, broken) so the views and tests/assay-*.test.tsx share one rule.
 */
export type NotSetUp = { state: "not-set-up"; reason: string };
export type Section<T> = ({ state: "ok" } & T) | NotSetUp;

export type SuiteRow = { suite: string; type: string; status: "ok" | "no-verdict" | "unreadable"; reason: string | null; passed: boolean | null; score: number | null; pass_to_k: number | null; ts: string | null; cases: number; caseRows?: Array<{ id: string; score: number | null; pass_to_k: number | null }> };
export type SkillCoverage = { skill: string; outputs: number; receipted: number; coverage: number | null };
export type CallerRow = { caller: string; kind: "judgment" | "product"; mode: "shadow" | "enforce"; questions: number; enforced: number; waiver: "active" | "pending" | "expired" | "invalid" | "none"; waiver_expires: string | null; waiver_days_left: number | null; reverted: boolean; /** Enforces on the principal's standing decision, not earned labels (Assay ISA ISC-407.1). */ standing?: boolean };
export type IntentSkillRow = { skill: string; intents: number; withCases: number; cases: number };
export type FlagRow = { receipt_id: string; check_id: string; artifact: string; message: string; criterion: string | null; probability: number | null; caller: string | null; question: string | null };
export type MissRow = { erratum_id: string; ts: string; skill: string; complaint: string; defect: string | null; artifact: string | null; receipt_id: string; check: null | { id: string; skill: string; retired: boolean; fired: number }; blocker?: string | null };
export type Funnel = { complaints: number; aboutAnOutput: number; falsePasses: number; canLand: number; becameCheck: number; caughtAgain: number };
export type ReplyCheck = { check: string; replies: number; complained: number; auc: number | null; read: string };
export type Misses = Section<{ funnel?: Funnel; items: MissRow[]; withCheck: number; fired: number; landRun: string; blockers?: Array<{ reason: string; rows: number }>; replyChecks?: ReplyCheck[] }>;
export type AssayRun = { workflow: string; what: string; kind: "eval" | "labels" | "climb" };

export interface Overview {
  v: 1;
  generatedAt: string;
  servedAt?: string;
  configured?: false;
  reason?: string;
  errors?: { read?: string; misses?: string };
  misses?: Misses;
  missesAt?: string;
  suites: Section<{ path: string; items: SuiteRow[]; passing: number; failing: number; noVerdict: number }>;
  receipts: Section<{ path: string; at: string; window: string; reconciled: number; receipted: number; coverage: number | null; bySkill: SkillCoverage[] }>;
  callers: Section<{ path: string; items: CallerRow[] }>;
  intentSuites: Section<{ path: string; skills: number; intents: number; withCases: number; cases: number; bySkill: IntentSkillRow[]; unreadable: string[] }>;
  bunker: Section<{ path: string; at: string | null; rows: number; byStatus: Record<string, number>; byType: Record<string, Record<string, number>>; skipCauses: Array<{ cause: string; rows: number }> }>;
  flags: Section<{ path: string; items: FlagRow[]; grant: { built: false; blocker: string } }>;
  runs: AssayRun[];
}

export type Tone = "good" | "thin" | "broken" | "unset";

/** A suite with no run in this many days is dormant: folded away, never mixed in with the live ones (ISC-1480). */
export const DORMANT_DAYS = 30;
export function splitDormant<T extends { ts: string | null }>(items: readonly T[], now = Date.now()): { live: T[]; dormant: T[] } {
  const cut = now - DORMANT_DAYS * 86_400_000;
  const live: T[] = [], dormant: T[] = [];
  for (const s of items) (s.ts && Date.parse(s.ts) >= cut ? live : dormant).push(s);
  return { live, dormant };
}

/** Where a complaint stands: no check yet, a check that has not fired, or one that has caught the same thing again. */
export function missState(m: MissRow): { tone: Tone; word: string } {
  if (!m.check && m.blocker) return { tone: "unset", word: "Can't become a check" };
  if (!m.check) return { tone: "broken", word: "No check yet" };
  if (m.check.retired) return { tone: "thin", word: "Check retired" };
  return m.check.fired > 0 ? { tone: "good", word: "Check caught it " + m.check.fired + (m.check.fired === 1 ? " time" : " times") } : { tone: "thin", word: "Check landed, not fired yet" };
}

/** How a share reads: none of it is broken, under half is thin, the rest is good. A store that is not set up has no share. */
export function shareTone(part: number, whole: number): Tone {
  if (whole <= 0) return "thin";
  const r = part / whole;
  return r === 0 ? "broken" : r < 0.5 ? "thin" : "good";
}

export const pct = (part: number, whole: number): string => (whole > 0 ? Math.round((part / whole) * 100) + "%" : "–");

/** Enforce callers first, then by how soon a waiver ends; an expired or malformed waiver on an enforce caller reads broken. */
export function callerTone(c: CallerRow): Tone {
  if (c.standing) return "thin"; // ISC-1481: standing is the principal's word, never earned, so it never reads green
  if (c.mode !== "enforce") return "thin";
  if (c.waiver === "expired" || c.waiver === "invalid") return "broken";
  if (c.waiver === "active" && c.waiver_days_left !== null && c.waiver_days_left <= 3) return "thin";
  return "good";
}

/** A run's last outcome as the workflow inventory recorded it, and its live run id when one is running now. */
export interface RunState { lastAt: string | null; lastStatus: string; runId: string | null; startedAt: string | null }

export function runStates(runs: readonly AssayRun[], inventory: { records?: Array<{ id: string; evidence?: { lastRunAt?: string | null; lastStatus?: string } }> } | undefined, activity: { rows?: Array<{ recordId: string; status: string; runId: string | null; startedAt?: string | null; at: string }> } | undefined): Record<string, RunState> {
  const out: Record<string, RunState> = {};
  for (const r of runs) {
    const id = "workflow:" + r.workflow;
    const rec = inventory?.records?.find((x) => x.id === id);
    const live = activity?.rows?.find((x) => x.recordId === id && x.status === "running" && x.runId);
    out[r.workflow] = { lastAt: rec?.evidence?.lastRunAt ?? null, lastStatus: rec?.evidence?.lastStatus ?? "unknown", runId: live?.runId ?? null, startedAt: live ? live.startedAt ?? live.at : null };
  }
  return out;
}

/** Errata's blocker reason in plain words for the page; the reason itself is Errata's (OutputJoin.landBlocker). */
export function blockerWords(reason: string): string {
  if (/bytes are gone/.test(reason)) return "the output's file was deleted before a check could be proven on it";
  if (/no skill/.test(reason)) return "no skill was named, so there is nowhere to attach a check";
  return reason;
}

/** The funnel as the page draws it: each stage with how many complaints are still in it. */
export function funnelStages(f: Funnel): Array<{ key: string; label: string; value: number }> {
  return [
    { key: "complaints", label: "Complaints, corrections and bugs", value: f.complaints },
    { key: "output", label: "About an output on record", value: f.aboutAnOutput },
    { key: "passed", label: "Its checks passed it, then you called it wrong", value: f.falsePasses },
    { key: "land", label: "Can become a check", value: f.canLand },
    { key: "check", label: "Became a check", value: f.becameCheck },
    { key: "caught", label: "Caught it again", value: f.caughtAgain },
  ];
}

/** The artifact's file name only: the page never shows a home path. */
export const fileName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
