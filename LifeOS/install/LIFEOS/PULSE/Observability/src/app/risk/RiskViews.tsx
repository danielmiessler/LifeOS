"use client";
// The drawn parts of /risk added for Pulse ISA F44, ISC-1054: cover in colour (earned green through partial amber to an
// unearned or stale warning and a quiet stub for no claim), severity in its tone, the cover of every leg across the
// scenarios as bars, the scenarios by level, and the four counts as tiles. The written word in TELOS stays the ceiling:
// these only colour the state Cassandra already shows. Each view takes its data as props so tests/glow-risk.test.tsx
// renders them without a server. Colours are theme variables only (HALO-13).
import type { ReactNode } from "react";
import { countWord } from "@/lib/count-words";
import { Legend, Region, SegmentBar, BAD, GOOD, QUIET, WARN, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";

export type Shown = "earned" | "rehearsed" | "partial" | "unearned" | "stale" | "none" | "unknown" | "outside";
export type Leg = "prevent" | "detect" | "respond";
export const LEGS: Leg[] = ["prevent", "detect", "respond"];
export const LEG_WORD: Record<Leg, string> = { prevent: "Prevented", detect: "Watched", respond: "Answered" };

/** How much cover a state proves, as a colour: earned green, rehearsed blue, partial amber, unearned or stale a warning, no claim quiet. */
export const SHOWN_TONE: Record<Shown, string> = {
  earned: GOOD, rehearsed: SERIES[1]!, partial: SERIES[3]!, unearned: tint(WARN, 85), stale: tint(WARN, 60),
  none: QUIET, unknown: QUIET, outside: tint(QUIET, 70),
};
const SHOWN_ORDER: Shown[] = ["earned", "rehearsed", "partial", "unearned", "stale", "none", "unknown", "outside"];

/** A title read as words: a home-relative folder ("~/.claude") is named from where the home part ends, so no home path shows (ISC-830). Pure. */
export const plainTitle = (t: string) => t.replace(/(^|[\s(])~\//g, "$1");
/** A response written as a playbook file (".../Intents/EmergencyRotation.md") read as words ("Emergency rotation playbook"); anything else as written. Pure. */
export function playbookWords(r: string): string {
  const m = /([^/\s]+)\.md$/.exec(r.trim());
  if (!m) return plainTitle(r);
  const words = m[1]!.replace(/[-_]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1) + " playbook";
}

/** Severity tones: alarm and warning for the two that need action, a series colour and quiet for the rest. */
export const LEVEL_TONE: Record<string, string> = { Critical: BAD, High: WARN, Medium: SERIES[4]!, Low: QUIET };

export interface CoverNode { id: string; level: string; hot: { hot: boolean }; coverage: Record<Leg, { shown: Shown }> }

/** One leg's states across every scenario, in cover order, empty states left out. Pure. */
export function legParts(tree: readonly CoverNode[], leg: Leg): Part[] {
  return SHOWN_ORDER.map((s) => ({ key: s, label: s, value: tree.filter((n) => n.coverage[leg]?.shown === s).length, color: SHOWN_TONE[s] })).filter((p) => p.value > 0);
}
/** Every leg's states pooled, in cover order. Pure. */
export function allLegParts(tree: readonly CoverNode[]): Part[] {
  return SHOWN_ORDER.map((s) => ({ key: s, label: s, value: tree.reduce((n, x) => n + LEGS.filter((l) => x.coverage[l]?.shown === s).length, 0), color: SHOWN_TONE[s] })).filter((p) => p.value > 0);
}
/** The scenarios by level, most severe first. Pure. */
export function levelParts(tree: readonly CoverNode[]): Part[] {
  return ["Critical", "High", "Medium", "Low"].map((l) => ({ key: l, label: l.toLowerCase(), value: tree.filter((n) => n.level === l).length, color: LEVEL_TONE[l]! })).filter((p) => p.value > 0);
}

/** A count tile: its words, its number in a colour on a wash of it, a line under it. */
export function CountTile({ label, value, sub, color, testId }: { label: string; value: ReactNode; sub: ReactNode; color: string; testId?: string }) {
  return (
    <div data-testid={testId} className="rounded-lg px-3.5 py-2.5 min-w-0 flex flex-col gap-1.5"
      style={{ background: "linear-gradient(140deg, " + tint(color, 13) + ", " + tint(color, 2) + " 80%)", boxShadow: "inset 0 0 0 1px " + tint(color, 26) }}>
      <span className="text-[12.5px] font-semibold text-pewter">{label}</span>
      <span className="font-sans font-light text-[30px] leading-none tabular-nums" style={{ color }}>{value}</span>
      <span className="text-[12.5px] text-ash leading-snug">{sub}</span>
    </div>
  );
}

/** The cover of each leg across the scenarios, as three bars, and the scenarios by level. */
export function CoverBars({ tree, mark }: { tree: CoverNode[]; /** A sampled register's small mark, drawn in the card's header. */ mark?: ReactNode }) {
  const levels = levelParts(tree);
  const all = allLegParts(tree);
  return (
    <Region name="risk-cover" accent={SERIES[1]!} title="Cover by leg" meta={countWord(tree.length, "risk") + " · " + countWord(tree.length * 3, "leg")} actions={mark}>
      <div className="flex flex-col gap-3 min-w-0">
        {LEGS.map((leg) => {
          const parts = legParts(tree, leg);
          return (
            <div key={leg} data-leg={leg} className="grid grid-cols-[88px_minmax(0,1fr)] items-center gap-x-3 min-w-0">
              <span className="text-[13px] font-semibold text-bone">{LEG_WORD[leg]}</span>
              <SegmentBar parts={parts} name={"leg-" + leg} height={12} label={LEG_WORD[leg] + ": " + parts.map((p) => p.label + " " + p.value).join(", ")} />
            </div>
          );
        })}
        <Legend parts={all} />
      </div>
      <div className="flex flex-col gap-1.5 pt-3 border-t border-[color:var(--line-1)] min-w-0">
        <div className="text-[12.5px] font-semibold text-pewter">Risks by level</div>
        <SegmentBar parts={levels} name="risk-levels" label={"Risks by level: " + levels.map((p) => p.label + " " + p.value).join(", ")} />
        <Legend parts={levels} />
      </div>
    </Region>
  );
}
