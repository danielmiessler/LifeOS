"use client";

/**
 * The Algorithm page's Halo ring: the last 31 days on a dial, now at twelve
 * under the hand and the past turning clockwise toward it. Day ticks are real
 * days (a major tick each Monday); every frozen doctrine version in the window
 * is a halo bar just outside the ring at the moment it was frozen, the current
 * one lit and the older ones at 34%. The centre reads the live version.
 *
 * Small labels are sized in real pixels (viewBox units per CSS pixel are
 * measured), so nothing drops under 11 px when the dial shrinks. Below 470 px
 * the outside version leaders are left off (the Versions list beside the dial
 * names them) and the view crops to the ring.
 *
 * Presentational only: it draws the versions list /api/algorithm-tab returns.
 */

import { useEffect, useRef, useState } from "react";

const DAY_MS = 86_400_000;
const SPAN_DAYS = 31;
const C = 200;
const R = 150;
const WIDE = { box: "-90 -10 580 420", w: 580 };
const TIGHT = { box: "8 8 384 384", w: 384 };

const P = (r: number, phi: number) =>
  [C + r * Math.sin((phi * Math.PI) / 180), C - r * Math.cos((phi * Math.PI) / 180)] as const;
const phiOf = (t: number, now: number) => ((t - now) / (SPAN_DAYS * DAY_MS)) * 360;

const DAY_FMT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

export type Anchor = "start" | "middle" | "end";
export interface Box { x0: number; x1: number; y0: number; y1: number }

/**
 * The centre's text block in viewBox units (the version, then its frozen date and the file count), for `k` units per CSS
 * pixel. Omit a Monday date when its label would overlap the file count
 * (Pulse ISA F67 wave 7). Character widths are taken at 0.62 of the font size, the mono face's. Pure.
 */
export function centreBox(version: string, files: number, k: number): Box {
  const lines = [{ chars: version.length + 1, size: 44 }, { chars: 16, size: 12.5 * k }, { chars: String(files).length + 18, size: 12.5 * k }];
  const half = Math.max(...lines.map((l) => (l.chars * l.size * 0.62) / 2)) + 6 * k;
  return { x0: C - half, x1: C + half, y0: C + 12 - 36, y1: C + 12 + 54 * k };
}

/** True when a date label of `chars` characters, its baseline at (x, y) and anchored as given, stays clear of the box. Pure. */
export function labelClears(box: Box, x: number, y: number, anchor: Anchor, chars: number, k: number): boolean {
  const w = chars * 12 * k * 0.62;
  const x0 = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
  return x0 + w < box.x0 || x0 > box.x1 || y + 4 * k < box.y0 || y - 10 * k > box.y1;
}

/** Where a Monday's date label sits: its anchor point and side, just inside the tick ends. Pure. */
export function dateLabelAt(phi: number, k: number): { x: number; y: number; anchor: Anchor } {
  const s = Math.sin((phi * Math.PI) / 180);
  const anchor: Anchor = s > 0.45 ? "end" : s < -0.45 ? "start" : "middle";
  const [x, y] = P(anchor === "middle" ? R - 34 - 6 * k : R - 30, phi);
  return { x, y: y + 4 * k, anchor };
}

export function VersionRing({
  version,
  versions,
  files,
  now,
}: {
  version: string;
  versions: { version: string; mtime: string }[];
  /** How many files the chain holds (shown under the version). */
  files: number;
  now: number;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const [cssW, setCssW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setCssW(el.getBoundingClientRect().width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const narrow = cssW > 0 && cssW < 470;
  const view = narrow ? TIGHT : WIDE;
  const k = cssW > 0 ? view.w / cssW : 1;
  const px = (n: number) => n * k;

  const since = now - SPAN_DAYS * DAY_MS;
  const marks = versions
    .map((v) => ({ ...v, t: Date.parse(v.mtime) }))
    .filter((v) => Number.isFinite(v.t) && v.t >= since && v.t <= now)
    .sort((a, b) => b.t - a.t);
  const older = versions.length - marks.length;
  const current = versions.find((v) => v.version === version);
  const currentT = current ? Date.parse(current.mtime) : NaN;

  // Day ticks at local midnights; Mondays are major and carry the date.
  const days: { phi: number; major: boolean; label: string | null }[] = [];
  const d0 = new Date(since);
  d0.setHours(24, 0, 0, 0);
  for (let t = d0.getTime(); t <= now; t += DAY_MS) {
    const d = new Date(t);
    const major = d.getDay() === 1;
    days.push({ phi: phiOf(t, now), major, label: major ? DAY_FMT.format(d) : null });
  }

  // Label the newest four versions; the rest are bars only.
  const labelled = new Set(marks.slice(0, 4).map((m) => m.version));

  const centre = centreBox(version, files, k);
  const clearsCentre = (x: number, y: number, anchor: Anchor, chars: number) => labelClears(centre, x, y, anchor, chars, k);

  return (
    <figure className="m-0 flex flex-col items-center gap-1.5 min-w-0 w-full" aria-label={`Doctrine v${version}; ${marks.length} versions frozen in the last ${SPAN_DAYS} days`}>
      <svg ref={ref} viewBox={view.box} className="w-full max-w-[280px] sm:max-w-[520px] h-auto" role="img" aria-hidden>
        <circle cx={C} cy={C} r={R + 34} fill="none" stroke="var(--line-1)" />
        <circle cx={C} cy={C} r={R} fill="none" stroke="var(--halo)" strokeWidth={2} style={{ filter: "drop-shadow(0 0 4px color-mix(in srgb, var(--halo) 35%, transparent))" }} />
        {days.map((d) => {
          const [a, b] = [P(R - 22, d.phi), P(d.major ? R - 8 : R - 14, d.phi)];
          return (
            <line key={d.phi} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]}
              stroke={d.major ? "var(--halo)" : "var(--bone)"} strokeOpacity={d.major ? 1 : 0.34} strokeWidth={d.major ? 2 : 1} />
          );
        })}
        {days.filter((d) => d.label && Math.abs(d.phi) > 14 && d.phi > -346).map((d) => {
          // Anchor each date by its outer edge just inside the tick ends, so the text runs inward and never touches the Monday tick.
          const { x, y, anchor: side } = dateLabelAt(d.phi, k);
          if (!clearsCentre(x, y, side, d.label!.length)) return null;
          return (
            <text key={`l${d.phi}`} x={x} y={y} textAnchor={side} className="font-mono" fontSize={px(12)} fill="var(--pewter)">{d.label}</text>
          );
        })}
        {marks.map((m) => {
          const phi = phiOf(m.t, now);
          const isCur = m.version === version;
          const [a, b] = [P(R + 4, phi), P(R + (isCur ? 26 : 18), phi)];
          return (
            <line key={m.version} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--halo)"
              strokeOpacity={isCur ? 1 : 0.34} strokeWidth={isCur ? 3 : 2} strokeLinecap="round" />
          );
        })}
        {!narrow && marks.filter((m) => labelled.has(m.version)).map((m, i) => {
          const phi = phiOf(m.t, now);
          const isCur = m.version === version;
          // Upright labels anchored away from the centre, with a 1 px leader; alternate radii so neighbours do not collide.
          const rr = R + 46 + (i % 2) * 18;
          const [lx, ly] = P(R + 28, phi);
          const [tx, ty] = P(rr, phi);
          const right = Math.sin((phi * Math.PI) / 180) >= 0;
          return (
            <g key={`t${m.version}`}>
              <line x1={lx} y1={ly} x2={tx} y2={ty} stroke="var(--ash)" strokeOpacity={0.6} strokeWidth={1} />
              <text x={tx + (right ? 4 : -4)} y={ty + px(4)} textAnchor={right ? "start" : "end"} className="font-mono" fontSize={px(12)}
                fill={isCur ? "var(--halo)" : "var(--ash)"}>
                v{m.version}
              </text>
            </g>
          );
        })}
        <line x1={C} y1={C - R - 8} x2={C} y2={C - 92} stroke="var(--hand)" strokeWidth={2.6} />
        <circle cx={C} cy={C - 92} r={3.4} fill="var(--hand)" />
        <text x={C} y={C + 12} textAnchor="middle" className="font-sans" fontWeight={300} fontSize={44} fill="var(--halo)">v{version}</text>
        <text x={C} y={C + 12 + px(26)} textAnchor="middle" className="font-mono" fontSize={px(12.5)} fill="var(--ash)">
          {Number.isFinite(currentT) ? `frozen ${DAY_FMT.format(new Date(currentT))}` : "live doctrine"}
        </text>
        <text x={C} y={C + 12 + px(46)} textAnchor="middle" className="font-mono" fontSize={px(12.5)} fill="var(--pewter)">
          {files} files in the chain
        </text>
      </svg>
      <figcaption className="font-mono text-[12px] text-pewter text-center [text-wrap:balance]">
        Last {SPAN_DAYS} days, now at the top · {marks.length} version{marks.length === 1 ? "" : "s"} frozen{older > 0 ? ` · ${older} older` : ""}
      </figcaption>
    </figure>
  );
}
