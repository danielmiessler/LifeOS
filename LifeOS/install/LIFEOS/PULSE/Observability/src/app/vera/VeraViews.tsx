"use client";

/**
 * Vera drawn as marks (Pulse ISA ISC-1074): every profile as a tick on one dial by its VERA score, the score and
 * coverage spread as columns, the four branches as rings, which of the sixteen leaves have signal as bars, and the
 * claims by kind. Pure functions plus presentational components over the /api/vera payload.
 */

import { HaloDial as RingDial, Radial } from "@/app/risk/HaloDial";
import { SERIES } from "@/lib/halo-series";
import { GOOD, QUIET, WARN, Ring, type Part } from "@/app/atlas/atlasMarks";
import { tint } from "@/app/work/workPalette";

/** A score band's colour: 80 and up good, then the series tones down to 50, under 50 amber (a low score is never a failure colour). */
export function bandColor(s: number): string {
  if (s >= 80) return GOOD;
  if (s >= 70) return SERIES[1]!;
  if (s >= 60) return SERIES[4]!;
  if (s >= 50) return SERIES[5]!;
  return WARN;
}

export interface VPerson { slug: string; title: string; claims: number; vera?: { score: number; n: number; coverage: number }; branches?: { branch: string; composite: { score: number; n: number; coverage: number } }[]; leaves: { leaf: string; branch: string; insufficient: boolean }[] }

/** People by VERA score in ten-point bands, highest first; people with no composite apart. Pure. */
export function scoreBands(people: readonly VPerson[]): Part[] {
  const bands = [90, 80, 70, 60, 50, 40];
  const p: Part[] = bands.map((b) => ({ key: "b" + b, label: b === 40 ? "under 50" : b + "s", value: 0, color: bandColor(b) }));
  for (const x of people) {
    if (!x.vera) continue;
    const s = x.vera.score;
    const i = s >= 90 ? 0 : s >= 80 ? 1 : s >= 70 ? 2 : s >= 60 ? 3 : s >= 50 ? 4 : 5;
    p[i]!.value++;
  }
  return p;
}

/** People by evidence coverage in fifths. Pure. */
export function coverageBands(people: readonly VPerson[]): Part[] {
  const p: Part[] = ["under 20%", "20–39%", "40–59%", "60–79%", "80% and up"].map((label, i) => ({ key: "c" + i, label, value: 0, color: [QUIET, SERIES[5]!, SERIES[4]!, SERIES[1]!, GOOD][i]! }));
  for (const x of people) { const c = x.vera?.coverage ?? 0; p[Math.min(4, Math.floor(c * 5))]!.value++; }
  return p;
}

/** For each branch, the average branch score over the people with evidence there, and how many have it. Pure. */
export function branchAverages(people: readonly VPerson[], branches: readonly string[]): Array<{ branch: string; avg: number | null; covered: number }> {
  return branches.map((b) => {
    const xs = people.map((p) => p.branches?.find((x) => x.branch === b)?.composite).filter((c): c is { score: number; n: number; coverage: number } => !!c && c.coverage > 0);
    return { branch: b, avg: xs.length ? Math.round(xs.reduce((s, c) => s + c.score, 0) / xs.length) : null, covered: xs.length };
  });
}

/** For each leaf, how many people have enough signal on it. Pure. */
export function leafSignal(people: readonly VPerson[]): Array<{ leaf: string; branch: string; n: number }> {
  const m = new Map<string, { branch: string; n: number }>();
  for (const p of people) for (const l of p.leaves) {
    const e = m.get(l.leaf) ?? { branch: l.branch, n: 0 };
    if (!l.insufficient) e.n++;
    m.set(l.leaf, e);
  }
  return [...m.entries()].map(([leaf, e]) => ({ leaf, ...e }));
}

/** Every profile as a tick round the dial, highest score at twelve and clockwise down; length and colour by score; no signal is a short grey tick. */
export function ScoreDial({ people }: { people: readonly VPerson[] }) {
  const scored = [...people].sort((a, b) => (b.vera?.score ?? -1) - (a.vera?.score ?? -1));
  const n = scored.length;
  const vals = scored.filter((p) => p.vera).map((p) => p.vera!.score).sort((a, b) => a - b);
  const median = vals.length ? vals[Math.floor(vals.length / 2)]! : null;
  const step = 350 / Math.max(1, n);
  return (
    <div data-score-dial className="px-4 sm:px-8 min-w-0">
      <RingDial label={n + " profiles round the dial by VERA score, highest at twelve" + (median !== null ? "; median " + median : "")}
        value={median ?? "–"} caption={"median of " + n} sub={vals.length ? "range " + vals[0] + "–" + vals[vals.length - 1] : "no scores yet"}>
        {scored.map((p, i) => {
          const s = p.vera?.score;
          const none = s === undefined || p.leaves.every((l) => l.insufficient);
          return (
            <g key={p.slug}>
              <title>{p.title + (s !== undefined ? " · VERA " + s : " · no score")}</title>
              <Radial phi={5 + i * step} r0={156} r1={156 + (none ? 8 : 8 + Math.max(0, (s! - 40)) * 0.5)} stroke={none ? QUIET : bandColor(s!)} width={2.6} opacity={none ? 0.7 : 0.95} />
            </g>
          );
        })}
      </RingDial>
    </div>
  );
}

/** The four branches as rings: the average branch score among people with evidence there, and how many that is. */
export function BranchRings({ rows, total }: { rows: ReadonlyArray<{ branch: string; avg: number | null; covered: number }>; total: number }) {
  return (
    <div data-branch-rings className="grid grid-cols-2 sm:grid-cols-4 gap-3 min-w-0">
      {rows.map((r) => (
        <div key={r.branch} className="flex flex-col items-center gap-1.5 min-w-0" title={r.branch + ": average " + (r.avg ?? "none") + " over " + r.covered + " of " + total + " people with evidence"}>
          <Ring pct={r.avg} color={r.avg === null ? QUIET : bandColor(r.avg)} size={72} label={r.branch} display={r.avg ?? "–"} />
          <span className="text-[13px] font-semibold text-bone">{r.branch}</span>
          <span className="font-mono text-[12px] text-pewter">{r.covered} of {total}</span>
        </div>
      ))}
    </div>
  );
}

/** The sixteen leaves as a grid, one row per branch: each cell the leaf, how many people have signal on it, and a fill as wide as that share. */
export function LeafGrid({ leaves, branches, total }: { leaves: ReadonlyArray<{ leaf: string; branch: string; n: number }>; branches: readonly string[]; total: number }) {
  return (
    <div data-leaf-grid className="flex flex-col gap-1.5 min-w-0">
      {branches.map((b, bi) => {
        const c = SERIES[[1, 4, 5, 6][bi % 4]!]!;
        return (
          <div key={b} className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 min-w-0">
            {leaves.filter((l) => l.branch === b).map((l) => {
              const share = total ? l.n / total : 0;
              return (
                <div key={l.leaf} title={l.leaf + " (" + b + "): " + l.n + " of " + total + " people have signal"} className="relative rounded-md px-2 py-1.5 min-w-0 overflow-hidden" style={{ background: tint(c, 6), boxShadow: "inset 0 0 0 1px " + tint(c, 20) }}>
                  <span aria-hidden className="absolute left-0 bottom-0 h-[3px]" style={{ width: share * 100 + "%", background: c }} />
                  <div className="text-[12px] font-semibold text-ash leading-tight break-words">{l.leaf.replace(/-/g, " ").replace(/\b(\w{9})(\w{3,})\b/g, "$1\u00AD$2")}</div>
                  <div className="font-mono text-[14px] leading-snug" style={{ color: c }}>{l.n} <span className="font-sans text-[12px] text-pewter">{l.n === 1 ? "person" : "people"}</span></div>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
