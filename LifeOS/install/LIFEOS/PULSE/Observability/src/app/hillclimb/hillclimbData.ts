// The facts /hillclimb draws (Pulse ISA F44, ISC-1022), worked out from /api/hillclimb: every climb by state, each
// target's metric against its baseline and goal, experiments run, kept and dropped, the hills by source and the ideas by
// kind and judged chance. Pure functions, so tests/glow-hillclimb.test.tsx pins them without a server. Colours are
// theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

export interface PointView { n: number; at: string; value: number | null; train: number | null; kept: boolean; kind: string | null; origin: string | null; hypothesis: string }
export interface ClimbView {
  id: string; status: "open" | "closed" | "verified"; type: string; target: string; why: string; metric: string; direction: "higher" | "lower";
  created: string; closedAt: string | null; baseline: number | null; best: number | null; noise: number | null; ceiling: number | null;
  lastAt: string; idleDays: number;
  experiments: number; kept: number; series: PointView[];
  budget: { limit: number | null; used: number; left: number | null } | null;
  stop: { reason: string; note: string | null } | null;
  win: boolean; check: "open" | "verified" | "unchecked"; needs: string | null;
}
export interface Hill { score: number; type: string; target: string; workflow: string; source: string; evidence: string }
export interface Proposal { climb: string; target: string; climbStatus: string; generation: number; id: string; hypothesis: string; kind: string | null; origin: string | null; p: number | null }
export interface ReviewIdea { id: string; claim: string; status: string; created: string; target: string | null }
export interface Status {
  generatedAt: string; climbs: ClimbView[];
  hills: { at: string | null; since: string | null; loading: boolean; error: string | null; unavailable: Array<{ source: string; reason: string }>; list: Hill[]; unverifiedUpgrades: number };
  ideas: { review: ReviewIdea[]; proposals: Proposal[]; proposalsTotal: number };
  counts: { running: number; idle: number; closed: number; experiments: number; kept: number; wins: number; unchecked: number; hills: number; ideas: number };
  errors?: Record<string, string>;
}
export interface Part { key: string; label: string; value: number; color: string }

export const SOURCE_LABEL: Record<string, string> = {
  "errata:false-pass": "Passed its check, then you rejected it",
  "errata:skills": "Skill drawing complaints",
  "errata:v4-broken-rules": "Rule broken often",
  "assay:suites": "Eval suite failing",
  "assay:residue": "Judged miss left over",
  "hillclimb:closed-unverified": "Closed climb never re-checked",
  "upgrades:applied-unverified": "Applied upgrade never checked",
};
const SOURCE_COLOR: Record<string, string> = {
  "errata:false-pass": "var(--flare)", "errata:skills": SERIES[5], "errata:v4-broken-rules": "var(--warn)", "assay:suites": SERIES[3],
  "assay:residue": SERIES[4], "hillclimb:closed-unverified": SERIES[7], "upgrades:applied-unverified": SERIES[2],
};
export const sourceColor = (s: string) => SOURCE_COLOR[s] ?? SERIES[1];
export const sourceLabel = (s: string) => SOURCE_LABEL[s] ?? s.replace(/[:_-]+/g, " ");
export const STOP_LABEL: Record<string, string> = { plateau: "Plateaued", target: "Hit target", budget: "Budget spent", abort: "Stopped early", reviewed: "Reviewed" };

export type ClimbState = "running" | "idle" | "win" | "plateau" | "target" | "budget" | "abort" | "reviewed" | "closed";
export const STATE_WORD: Record<ClimbState, string> = {
  running: "Running", idle: "Idle 14+ days", win: "Win", plateau: "Plateaued", target: "Hit target", budget: "Budget spent", abort: "Stopped early", reviewed: "Reviewed", closed: "Closed",
};
export const STATE_COLOR: Record<ClimbState, string> = {
  running: SERIES[3], idle: "var(--warn)", win: SERIES[2], plateau: SERIES[5], target: SERIES[2], budget: SERIES[4], abort: "var(--slate)", reviewed: SERIES[7], closed: "var(--pewter)",
};
const STATE_ORDER: ClimbState[] = ["running", "idle", "win", "target", "plateau", "budget", "reviewed", "abort", "closed"];

/** Where a climb stands: running or idle while open; once closed, a win when HillClimb recorded one, else why it stopped. Pure. */
export function climbState(c: Pick<ClimbView, "status" | "idleDays" | "win" | "stop">): ClimbState {
  if (c.status === "open") return c.idleDays >= 14 ? "idle" : "running";
  if (c.win) return "win";
  const r = c.stop?.reason;
  return r && r in STOP_LABEL ? (r as ClimbState) : "closed";
}

/** Climbs per state, in a fixed order, only the states that have one. Pure. */
export function stateParts(climbs: readonly ClimbView[]): Part[] {
  const n = new Map<ClimbState, number>();
  for (const c of climbs) n.set(climbState(c), (n.get(climbState(c)) ?? 0) + 1);
  return STATE_ORDER.filter((s) => n.get(s)).map((s) => ({ key: s, label: STATE_WORD[s], value: n.get(s)!, color: STATE_COLOR[s] }));
}

/** The best result's move from baseline, in the direction that counts as better; null without both. Pure. */
export function gain(c: Pick<ClimbView, "baseline" | "best" | "direction">): number | null {
  if (c.baseline == null || c.best == null) return null;
  return c.direction === "higher" ? c.best - c.baseline : c.baseline - c.best;
}

/** How far the best result has come from baseline toward the goal (the ceiling), 0 to 100; null without a goal. Pure. */
export function towardGoal(c: Pick<ClimbView, "baseline" | "best" | "ceiling" | "direction">): number | null {
  if (c.baseline == null || c.best == null || c.ceiling == null) return null;
  const span = c.direction === "higher" ? c.ceiling - c.baseline : c.baseline - c.ceiling;
  if (!(span > 0)) return null;
  return Math.max(0, Math.min(100, ((gain(c) ?? 0) / span) * 100));
}

/** Numbers as the page has always shown them: 3 significant-ish digits, trailing zeros dropped. */
export const num = (v: number | null | undefined) =>
  v == null || !Number.isFinite(v) ? "—" : Math.abs(v) >= 100 ? v.toFixed(1).replace(/\.0$/, "") : Math.abs(v) >= 1 ? v.toFixed(2).replace(/0$/, "").replace(/\.0$/, "") : v.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
export const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** Count of a field's values, largest first. Pure. */
export function tally<T>(items: readonly T[], key: (t: T) => string): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const it of items) m.set(key(it), (m.get(key(it)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Proposals by judged chance of helping, in five 20-point bands from lowest; proposals with no chance are left out. Pure. */
export function chanceBands(ps: readonly Proposal[]): Array<{ key: string; label: string; value: number }> {
  const bands = [0, 0, 0, 0, 0];
  for (const p of ps) if (p.p != null && Number.isFinite(p.p)) bands[Math.min(4, Math.max(0, Math.floor(p.p * 5)))]!++;
  return bands.map((v, i) => ({ key: "b" + i, label: i * 20 + "–" + (i + 1) * 20 + "%", value: v }));
}
