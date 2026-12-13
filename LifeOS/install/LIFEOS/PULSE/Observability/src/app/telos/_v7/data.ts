// TELOS data model — 11 first-class primitives with bidirectional links.
// IdealState -> Problems -> Mission -> Goals -> Metrics -> Challenges -> Strategies -> Projects -> Work -> Team -> Budget

export interface Owner {
  name: string;
  day: string;
  streak: number;
}

export interface IdealState {
  horizon: string;
  note: string;
}

export interface Dimension {
  id: string;
  label: string;
  /** Measured progress 0..100, or null when nothing measures the dimension (drawn as a dash). */
  cur: number | null;
  ideal: number;
  /** Percentage points per month, or null when no history exists to measure it from (nothing is drawn, never "steady"). */
  velo: number | null;
  color: string;
}

/** How an unmeasured dimension's number is drawn: a dash, never 0. */
export const UNMEASURED = "—";
export const fmtCur = (cur: number | null): string => (cur === null ? UNMEASURED : String(Math.round(cur)));
/** The dimensions something measures; an unmeasured one never enters an average. */
export const measuredDims = <T extends { cur: number | null }>(dims: readonly T[]): Array<T & { cur: number }> =>
  dims.filter((d): d is T & { cur: number } => d.cur !== null);

/**
 * A reader's own measurements only. While Pulse draws the shipped template (the flag /life reads, `templateMode` from
 * /api/onboarding/state) the dimensions carry sample currents that are none of the reader's: each reads as not
 * measured, so the ring says "not measured yet" here as it does on /life, never "0%" beside "4 of 4 measured".
 */
export const ownTelosDimensions = <T extends { cur: number | null }>(dims: readonly T[], template: boolean): readonly T[] =>
  template ? dims.map((d) => ({ ...d, cur: null })) : dims;

export interface SnapshotMetric {
  id: string;
  label: string;
  v: number;
  of: number;
}

export interface Problem {
  id: string;
  title: string;
  summary?: string;
  note: string;
  severity: "high" | "med" | "low";
  affects: readonly string[];
}

export interface Mission {
  id: string;
  title: string;
  summary?: string;
  horizon: string;
  active?: boolean;
  addresses?: readonly string[];
}

export interface Goal {
  id: string;
  title: string;
  summary?: string;
  kpi: string;
  target: string;
  pct: number;
  delta: number;
  dims: readonly string[];
  metrics: readonly string[];
}

export interface Metric {
  id: string;
  label: string;
  value: string;
  unit: string;
  trend: number;
  spark: readonly number[];
  feeds: readonly string[];
  color: string;
}

export interface Challenge {
  id: string;
  title: string;
  summary?: string;
  note: string;
  blocks: readonly string[];
}

export interface Strategy {
  id: string;
  title: string;
  summary?: string;
  overcomes: readonly string[];
  implements: readonly string[];
  active?: boolean;
}

export interface Work {
  id: string;
  title: string;
  strategy: string;
  eta: string;
  status: "green" | "amber" | "red";
  owner: string;
}

export interface Project {
  id: string;
  title: string;
  strategy: string;
  dims: readonly string[];
  status: "green" | "amber" | "red";
  work: readonly Work[];
  team?: readonly string[];
}

export interface Team {
  id: string;
  name: string;
  role: string;
  kind: "human" | "agent";
  owns: readonly string[];
  avatar: string;
  note: string;
}

export interface Budget {
  id: string;
  kind: "money" | "time" | "attention";
  label: string;
  value: string;
  of: string;
  pct: number;
  funds: readonly string[];
  note: string;
  warn?: boolean;
}

export interface Recommendation {
  id: string;
  action: string;
  because: string;
  upstream: readonly string[];
  effort: string;
  impact: "high" | "med" | "low";
}

export interface StrandedWork {
  id: string;
  title: string;
  owner: string;
  age: string;
}

export interface StrandedGoal {
  id: string;
  title: string;
  reason: string;
}

export interface StrandedStrategy {
  id: string;
  title: string;
  reason: string;
}

export interface Stranded {
  work_no_goal: readonly StrandedWork[];
  goals_no_strategy: readonly StrandedGoal[];
  strategies_idle: readonly StrandedStrategy[];
}

export interface Subtab {
  id: string;
  label: string;
  dim: string;
  cur: number;
  ideal: number;
  velo: number;
  target: string;
  top: string;
}

export interface PreferenceContext {
  books: readonly string[];
  films: readonly string[];
  anime: readonly string[];
  characters: readonly string[];
  aphorisms: readonly string[];
  hobbies: readonly string[];
  literature: readonly string[];
}

export interface NarrativeSeed {
  days_into: number;
  push_name: string;
  current_work: string;
  via_strategy: string;
  addresses: string;
  moves_goal: string;
  serves_mission: string;
}

export interface WorkNarrative {
  summary: string;
  inProgress: number;
  done: number;
  ready: number;
  inbox: number;
}

export interface Telos {
  owner: Owner;
  idealState: IdealState;
  dimensions: readonly Dimension[];
  snapshot: readonly SnapshotMetric[];
  problems: readonly Problem[];
  missions: readonly Mission[];
  goals: readonly Goal[];
  metrics: readonly Metric[];
  challenges: readonly Challenge[];
  strategies: readonly Strategy[];
  projects: readonly Project[];
  team: readonly Team[];
  budget: readonly Budget[];
  recommendations: readonly Recommendation[];
  stranded: Stranded;
  subtabs: readonly Subtab[];
  preferences: PreferenceContext;
  narrativeSeed: NarrativeSeed;
  workNarrative: WorkNarrative | null;
  // Server-synthesized prose. All are null on a fresh install with no
  // populated TELOS.md — never empty strings, never fixture text.
  currentStateNarrative: string | null;
  idealStateNarrative: string | null;
  currentStateBullets: ReadonlyArray<{ label: string; value: string }> | null;
  idealStateBullets: ReadonlyArray<{ label: string; value: string }> | null;
  synthesisParagraph: string | null;
  synthesisSegments: ReadonlyArray<SynthesisSegment> | null;
  recommendedNextAction: string | null;
}

// Structured synthesis — typed segments rendered as runs of styled (and
// optionally clickable) inline tokens. `kind: "text"` is plain prose; the
// other kinds map to TELOS primitives and route through the trace overlay
// when the renderer wires `id` to onTrace.
export type SynthesisSegment =
  | { kind: "text"; text: string }
  | { kind: "mission" | "problem" | "challenge" | "strategy" | "goal" | "work"; text: string; id?: string };
