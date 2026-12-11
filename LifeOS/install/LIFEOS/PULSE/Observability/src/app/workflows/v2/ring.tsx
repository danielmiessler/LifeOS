"use client";

/**
 * The Dashboard's Halo ring: the last 24 hours of runs on a clock face, now at
 * twelve under the hand and the past turning clockwise toward it. Every tick is
 * real: hour marks on the ring, one radial bar per 15-minute slot whose length
 * is that slot's run count (halo at 34%, the past), and a flare bar just outside
 * the ring for each slot that had a failure. A chartreuse flow arc runs from the
 * oldest run still running to now. When the loaded history stops short of 24
 * hours, the span it does not cover is a dotted slate arc, so an empty stretch
 * is never read as "nothing ran". The centre reads the page's answer: how many
 * workflows need attention, and the 24-hour success rate.
 *
 * Presentational only: it draws the activity rows and stats the page already holds.
 */

import { useEffect, useRef, useState } from "react";
import { fmtClock } from "@/lib/time";
import type { DashboardStats } from "./dashboard";
import type { ActivityRow } from "./api";

const DAY_MS = 24 * 3_600_000;
const SLOT_MS = 15 * 60_000;
const SLOTS = DAY_MS / SLOT_MS;
const C = 200;
const R = 150;
const VIEW = 400;

const P = (r: number, phi: number) =>
  [C + r * Math.sin((phi * Math.PI) / 180), C - r * Math.cos((phi * Math.PI) / 180)] as const;
const arc = (r: number, a0: number, a1: number) => {
  const [x0, y0] = P(r, a0);
  const [x1, y1] = P(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};
/** Clockwise angle from twelve: 24 h ago is −360°, now is 0°. */
const phiOf = (t: number, now: number) => ((t - now) / DAY_MS) * 360;

/** The radius the centre's words stay inside: the hour ticks start at R − 22, and a line keeps a few units of air from them. */
const INNER = R - 28;
/** Average advance of a character, in ems: the mono face is fixed at 0.6; the sans label's letters average about 0.55. */
export const MONO_EM = 0.6;
export const SANS_EM = 0.55;

/**
 * A centre line fitted inside the ring at baseline `y` (viewBox units): kept as one line at `size` when it fits the chord
 * there, else made smaller down to `minSize`, else split in two at the word boundary that balances the halves, each
 * placed `gap` lower and shrunk the same way. The chord is measured at the glyphs' far edge from the centre, so no letter
 * reaches a tick (Pulse ISA F73: at 390 "no runs in the last 24 hours" ran across the ticks). Pure.
 */
export function centreLines(text: string, y: number, size: number, em: number, minSize: number, gap: number): { size: number; lines: string[]; fits: boolean } {
  const chord = (yy: number, s: number) => {
    const far = yy > C ? yy + s * 0.25 : yy - s * 0.8;
    const d = far - C;
    return d >= INNER || -d >= INNER ? 0 : 2 * Math.sqrt(INNER * INNER - d * d);
  };
  const fitSize = (lines: string[]) => {
    let s = size;
    lines.forEach((l, i) => {
      const room = chord(y + i * gap, s);
      if (l.length * em * s > room) s = Math.min(s, room / (l.length * em));
    });
    return s;
  };
  const one = fitSize([text]);
  if (one >= minSize) return { size: Math.min(size, one), lines: [text], fits: true };
  const words = text.split(" ");
  let best: string[] = [text];
  let bestLen = Infinity;
  for (let i = 1; i < words.length; i++) {
    const pair = [words.slice(0, i).join(" "), words.slice(i).join(" ")];
    const longest = Math.max(pair[0]!.length, pair[1]!.length);
    if (longest < bestLen) { bestLen = longest; best = pair; }
  }
  const two = fitSize(best);
  return { size: Math.max(minSize, Math.min(size, two)), lines: best, fits: two >= minSize };
}

/** How far the centre may rise: the big number's top stays clear of the hand's dot at C − 92. */
const MAX_LIFT = 48;

/**
 * The ring's centre laid out for `k` viewBox units per CSS pixel: the big number, the attention words and the runs line,
 * lifted in steps until every line fits inside the ticks at 11 px or more (a narrow phone needs the room). Pure.
 */
export function centreLayout(k: number, labelText: string, rateText: string) {
  const px = (n: number) => n * k;
  let out = null as null | { lift: number; numberY: number; label: ReturnType<typeof centreLines>; rate: ReturnType<typeof centreLines>; rateY: number; bottom: number };
  for (let lift = 0; lift <= MAX_LIFT; lift += 8) {
    const numberY = C + 8 - lift;
    const label = centreLines(labelText, numberY + px(26), px(14), SANS_EM, px(11), px(17));
    const rateY = numberY + px(26) + (label.lines.length - 1) * px(17) + px(22);
    const rate = centreLines(rateText, rateY, px(12.5), MONO_EM, px(11), px(16));
    out = { lift, numberY, label, rate, rateY, bottom: rateY + (rate.lines.length - 1) * px(16) + px(8) };
    if (label.fits && rate.fits) break;
  }
  return out!;
}

/** viewBox units per CSS pixel, so small labels can be sized in real pixels (never under 11 px on a phone). */
function useUnitsPerPx(viewW: number) {
  const ref = useRef<SVGSVGElement>(null);
  const [k, setK] = useState(1);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setK(viewW / w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [viewW]);
  return [ref, k] as const;
}

export function RunRing({ stats, rows, now, day, sampled = false, attention: attentionIn }: {
  stats: DashboardStats; rows: ActivityRow[] | null; now: number;
  /** The rows are the shipped sample's runs (a first install, or observer mode's stand-in): the centre and caption count
   *  the runs the bars draw, so the words always agree with the ring (Pulse ISA F67, F73). */
  sampled?: boolean;
  /** How many workflows need attention when the page counts them itself (a sampled Dashboard, from the sample's health). */
  attention?: number;
  /** The true 24-hour counts (?since=); when present the centre and caption read them, the bars still draw the loaded runs. */
  day?: { total: number; failed: number; complete: boolean } | null;
}) {
  const [svgRef, k] = useUnitsPerPx(VIEW);
  const px = (n: number) => n * k;
  const since = now - DAY_MS;
  const runs = new Array<number>(SLOTS).fill(0);
  const fails = new Array<number>(SLOTS).fill(0);
  let oldestRunning: number | null = null;
  let oldestRow: number | null = null;
  for (const a of rows ?? []) {
    const t = Date.parse(a.at);
    if (!Number.isFinite(t) || t > now) continue;
    oldestRow = oldestRow == null ? t : Math.min(oldestRow, t);
    if (t < since) continue;
    if (a.status === "running") oldestRunning = oldestRunning == null ? t : Math.min(oldestRunning, t);
    if (a.status === "skipped") continue;
    const i = Math.min(SLOTS - 1, Math.floor((t - since) / SLOT_MS));
    runs[i]++;
    if (a.status === "error") fails[i]++;
  }
  const peak = Math.max(1, ...runs);
  // The loaded history is truncated inside the window: mark the span it does not cover.
  const coverFrom = stats.runsFloor && oldestRow != null && oldestRow > since ? oldestRow : null;
  const coverPhi = coverFrom != null ? phiOf(coverFrom, now) : null;

  // Hour marks on the hour boundaries; every sixth one is major and labelled.
  const hours: { phi: number; label: string | null; major: boolean }[] = [];
  const firstHour = Math.ceil(since / 3_600_000) * 3_600_000;
  for (let t = firstHour; t <= now; t += 3_600_000) {
    const label = fmtClock(new Date(t).toISOString()).slice(0, 2);
    const major = Number(label) % 6 === 0;
    hours.push({ phi: phiOf(t, now), label: major ? label : null, major });
  }

  // An hour label that would land on the centre's words is left out (its tick still marks the hour): on a phone the words
  // are drawn larger against the face, and "06" sat on "nothing has run yet" (Pulse ISA ISC-1340). The box is the three
  // centre lines, the widest about 28 characters of 12.5 px mono, measured in real pixels.
  const underCentre = ([x, y]: readonly [number, number]) =>
    Math.abs(x - C) < px(118) && y > numberY - 24 - px(16) && y < centre.bottom;
  const drawnRuns = runs.reduce((n, v) => n + v, 0), drawnFails = fails.reduce((n, v) => n + v, 0);
  const runsTotal = sampled ? drawnRuns : day ? day.total : stats.runs24h;
  const failedTotal = sampled ? drawnFails : day ? day.failed : stats.failed24h;
  const floor = sampled || day ? false : stats.runsFloor;
  const attention = attentionIn ?? stats.attention;
  const pct =
    runsTotal && runsTotal > 0 && failedTotal != null
      ? Math.round(((runsTotal - failedTotal) / runsTotal) * 1000) / 10
      : null;
  const failing = attention > 0;
  const centre = centreLayout(
    k,
    attention === 1 ? "workflow needs attention" : "workflows need attention",
    runsTotal == null ? "runs not loaded" : pct == null ? "no runs in the last 24 hours" : `${pct}% succeeded · ${floor ? "≥" : ""}${runsTotal.toLocaleString("en-US")} runs`,
  );
  const { label, rate, rateY, numberY } = centre;

  return (
    <figure className="wf2-ring" aria-label={`Last 24 hours: ${runsTotal ?? "unknown"} runs, ${failedTotal ?? "unknown"} failed; ${attention} workflows need attention`}>
      <svg ref={svgRef} viewBox={`0 0 ${VIEW} ${VIEW}`} className="wf2-ring-svg" role="img" aria-hidden>
        <circle cx={C} cy={C} r={R + 30} fill="none" stroke="var(--line-1)" />
        <circle cx={C} cy={C} r={R} fill="none" stroke="var(--halo)" strokeWidth={2} style={{ filter: "drop-shadow(0 0 4px color-mix(in srgb, var(--halo) 35%, transparent))" }} />
        {coverPhi != null && coverPhi > -359 && (
          <path d={arc(R + 13, -360 + 0.01, coverPhi - 1)} fill="none" stroke="var(--slate)" strokeWidth={2} strokeDasharray="1 6" strokeLinecap="round" />
        )}
        {hours.map((h) => {
          const [a, b] = [P(R - 22, h.phi), P(h.major ? R - 8 : R - 14, h.phi)];
          return (
            <line key={h.phi} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]}
              stroke={h.major ? "var(--halo)" : "var(--bone)"} strokeOpacity={h.major ? 1 : 0.34} strokeWidth={h.major ? 2 : 1} />
          );
        })}
        {hours.filter((h) => h.label && Math.abs(h.phi) > 12 && h.phi > -348 && !underCentre(P(R - 40, h.phi))).map((h) => {
          const [x, y] = P(R - 40, h.phi);
          return (
            <text key={`l${h.phi}`} x={x} y={y + px(4)} textAnchor="middle" className="font-mono" fontSize={px(12)} fill="var(--pewter)">{h.label}</text>
          );
        })}
        {runs.map((n, i) => {
          if (n === 0) return null;
          const phi = phiOf(since + (i + 0.5) * SLOT_MS, now);
          const len = 4 + (n / peak) * 18;
          const [a, b] = [P(R + 4, phi), P(R + 4 + len, phi)];
          return <line key={`r${i}`} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--halo)" strokeOpacity={0.34} strokeWidth={2} />;
        })}
        {fails.map((n, i) => {
          if (n === 0) return null;
          const phi = phiOf(since + (i + 0.5) * SLOT_MS, now);
          const [a, b] = [P(R + 24, phi), P(R + 34, phi)];
          return <line key={`f${i}`} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--flare)" strokeWidth={2.4} strokeLinecap="round" />;
        })}
        {oldestRunning != null && phiOf(oldestRunning, now) < -0.5 && (
          <path d={arc(R, phiOf(oldestRunning, now), 0)} className="halo-flow" />
        )}
        <line x1={C} y1={C - R - 8} x2={C} y2={C - 92} stroke="var(--hand)" strokeWidth={2.6} />
        <circle cx={C} cy={C - 92} r={3.4} fill="var(--hand)" />
        <text x={C} y={numberY} textAnchor="middle" className="font-sans" fontWeight={300} fontSize={58} fill={failing ? "var(--flare)" : "var(--halo)"}>
          {attention}
        </text>
        <text x={C} y={numberY + px(26)} textAnchor="middle" className="font-sans" fontWeight={600} fontSize={label.size} fill="var(--ash)">
          {label.lines.map((l, i) => <tspan key={i} x={C} dy={i ? px(17) : 0}>{l}</tspan>)}
        </text>
        <text x={C} y={rateY} textAnchor="middle" className="font-mono" fontSize={rate.size} fill="var(--pewter)">
          {rate.lines.map((l, i) => <tspan key={i} x={C} dy={i ? px(16) : 0}>{l}</tspan>)}
        </text>
      </svg>
      <figcaption className="wf2-ring-cap">
        <span className="wf2-nowrap">Last 24 hours, now at the top</span>
        <span className="wf2-nowrap">· one bar per 15 min</span>
        {coverFrom != null ? <span className="wf2-nowrap">· bars from runs read from <span className="mono">{fmtClock(new Date(coverFrom).toISOString()).slice(0, 5)}</span> on, dotted before</span> : null}
        {failedTotal ? <span className="wf2-nowrap">· <span className="text-flare">{failedTotal.toLocaleString("en-US")} failed</span></span> : null}
      </figcaption>
    </figure>
  );
}
