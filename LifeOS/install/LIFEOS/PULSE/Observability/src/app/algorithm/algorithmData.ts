// The facts /algorithm draws (Pulse ISA F44, ISC-998), worked out from the runs /api/algorithm returns and the chain
// /api/algorithm-tab returns: runs by phase, criteria closed against open, how old each run is, and the rule
// files by stage. Pure functions, so tests/glow-algorithm.test.tsx pins them without a server. Colours are theme
// variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

/** The fields of one run (an AlgorithmState from /api/algorithm) that the page draws. */
export interface RunLite {
  sessionId: string;
  taskDescription?: string;
  currentPhase: string;
  phaseStartedAt: number;
  algorithmStartedAt: number;
  completedAt?: number;
  alive?: boolean;
  tracked?: boolean;
  criteria?: Array<{ status: string }>;
  progress?: { done: number; total: number };
}

export interface Part { key: string; label: string; value: number; color: string }

/** Phases in the order a run moves through them, then the ones outside the climb. */
const PHASE_ORDER = ["OBSERVE", "THINK", "PLAN", "BUILD", "EXECUTE", "CLIMBING", "VERIFY", "MARKING", "LEARN", "MONITORING", "COMPLETE", "NATIVE"];
const PHASE_COLOR: Record<string, string> = {
  CLIMBING: SERIES[3], MONITORING: SERIES[4], MARKING: SERIES[5], COMPLETE: SERIES[2], NATIVE: "var(--slate)",
  OBSERVE: SERIES[7], THINK: SERIES[7], PLAN: SERIES[5], BUILD: SERIES[3], EXECUTE: SERIES[3], VERIFY: SERIES[4], LEARN: SERIES[4],
};
const PHASE_WORD: Record<string, string> = { NATIVE: "Native, no ISA" };

/** A phase name as words: "CLIMBING" → "Climbing". */
export function phaseWord(p: string): string {
  if (PHASE_WORD[p]) return PHASE_WORD[p]!;
  const s = p.toLowerCase().replace(/[_-]+/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
export const phaseColor = (p: string): string => PHASE_COLOR[p] ?? SERIES[1];
const phaseRank = (p: string) => { const i = PHASE_ORDER.indexOf(p); return i < 0 ? PHASE_ORDER.length : i; };

/** Runs per phase, in climb order. Pure. */
export function phaseParts(runs: readonly RunLite[]): Part[] {
  const n = new Map<string, number>();
  for (const r of runs) n.set(r.currentPhase || "UNKNOWN", (n.get(r.currentPhase || "UNKNOWN") ?? 0) + 1);
  return [...n.entries()]
    .sort((a, b) => phaseRank(a[0]) - phaseRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([p, v]) => ({ key: p, label: phaseWord(p), value: v, color: phaseColor(p) }));
}

export interface CriteriaTotals { closed: number; partial: number; open: number; total: number }

/** Every run's criteria counted as closed (completed), partly done (partial or in progress) or open (the rest). Pure. */
export function criteriaTotals(runs: readonly RunLite[]): CriteriaTotals {
  let closed = 0, partial = 0, open = 0;
  for (const r of runs) for (const c of r.criteria ?? []) {
    if (c.status === "completed") closed++;
    else if (c.status === "partial" || c.status === "in_progress") partial++;
    else open++;
  }
  return { closed, partial, open, total: closed + partial + open };
}

export interface RunProgress { id: string; name: string; phase: string; done: number; total: number; open: number; alive: boolean }

/** Runs that carry criteria, with closed and open counts, the most open first. Pure. */
export function runProgress(runs: readonly RunLite[]): RunProgress[] {
  return runs
    .map((r) => {
      const t = criteriaTotals([r]);
      return { id: r.sessionId, name: r.taskDescription || r.sessionId, phase: r.currentPhase, done: t.closed, total: t.total, open: t.total - t.closed, alive: !!r.alive };
    })
    .filter((r) => r.total > 0)
    .sort((a, b) => b.open - a.open || b.total - a.total || a.name.localeCompare(b.name));
}

export interface RunAge { id: string; name: string; phase: string; hours: number; alive: boolean }

/** Every run with how long ago it started, in hours, the oldest first. Pure. */
export function runAges(runs: readonly RunLite[], now: Date): RunAge[] {
  return runs
    .filter((r) => Number.isFinite(r.algorithmStartedAt))
    .map((r) => ({ id: r.sessionId, name: r.taskDescription || r.sessionId, phase: r.currentPhase, hours: Math.max(0, (now.getTime() - r.algorithmStartedAt) / 36e5), alive: !!r.alive }))
    .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));
}

/** An age in hours as words: "5 hours", "3 days", "4 weeks", "7 months". */
export function ageWords(h: number): string {
  if (h < 1) return "under an hour";
  if (h < 48) return Math.round(h) + " hours";
  const d = h / 24;
  if (d < 14) return Math.round(d) + " days";
  if (d < 60) return Math.round(d / 7) + " weeks";
  return Math.round(d / 30.4) + " months";
}

/** An age in a few characters, for a tile or an axis end: "<1h", "5h", "3d", "2w", "4mo". Pure. */
export function ageShort(h: number): string {
  if (h < 1) return "<1h";
  if (h < 48) return Math.round(h) + "h";
  const d = h / 24;
  if (d < 14) return Math.round(d) + "d";
  if (d < 60) return Math.round(d / 7) + "w";
  return Math.round(d / 30.4) + "mo";
}

/** Where an age sits on a log scale from 0 to 1, against the oldest. Pure. */
export const ageX = (h: number, maxH: number) => Math.log10(h + 1) / Math.log10(Math.max(2, maxH + 1));

export type Stage = "context" | "doctrine" | "isa" | "run" | "ondemand";
export const STAGE_COLOR: Record<Stage, string> = { context: SERIES[4], doctrine: SERIES[2], isa: SERIES[3], run: SERIES[5], ondemand: SERIES[7] };

/** Bytes of rule files per stage, in the chain's stage order. Pure. */
export function stageBytes(stages: readonly Stage[], chain: ReadonlyArray<{ stage: Stage; bytes: number }>, words: Record<Stage, string>): Part[] {
  return stages.map((s) => ({ key: s, label: words[s], value: chain.filter((c) => c.stage === s).reduce((n, c) => n + Math.max(0, c.bytes || 0), 0), color: STAGE_COLOR[s] }));
}
