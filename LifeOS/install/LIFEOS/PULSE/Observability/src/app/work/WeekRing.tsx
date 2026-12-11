"use client";
// The work week as one Halo ring (Halo concept 03-work): the last seven days
// of issues, one tick per issue, inner run closed and outer run opened, now at
// twelve under the chartreuse hand. Presentational only: it reads the same
// /api/work items the page already holds. An issue's "opened" moment is its
// createdAt (or now minus ageHours); a closed issue counts on the day it was
// last updated, since the feed carries no closedAt.
import { useState } from "react";
import { PanelHeader } from "@/components/ui/chrome";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { CLOSED_ACCENT, OPENED_ACCENT } from "./workPalette";

export interface RingIssue {
  state: string;
  ageHours: number;
  updatedAt: string;
  createdAt?: string;
}

const DAY_MS = 86_400_000;
const DAYS = 7;
const CX = 280, CY = 236, R = 150;

const P = (r: number, phi: number): [number, number] => [
  CX + r * Math.sin((phi * Math.PI) / 180),
  CY - r * Math.cos((phi * Math.PI) / 180),
];
const arc = (r: number, a0: number, a1: number) => {
  const [x0, y0] = P(r, a0), [x1, y1] = P(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};
const wedge = (r0: number, r1: number, a0: number, a1: number) => {
  const [ax, ay] = P(r1, a0), [bx, by] = P(r1, a1), [cx, cy] = P(r0, a1), [dx, dy] = P(r0, a0);
  const big = a1 - a0 > 180 ? 1 : 0;
  return `M${ax} ${ay}A${r1} ${r1} 0 ${big} 1 ${bx} ${by}L${cx} ${cy}A${r0} ${r0} 0 ${big} 0 ${dx} ${dy}Z`;
};

const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface Day { start: number; end: number; opened: number; closed: number; label: string; long: string; today: boolean }

function buildDays(items: RingIssue[], now: number): Day[] {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const days: Day[] = [];
  for (let k = DAYS - 1; k >= 0; k--) {
    const s = new Date(midnight);
    s.setDate(s.getDate() - k);
    const e = new Date(s);
    e.setDate(e.getDate() + 1);
    days.push({
      start: s.getTime(), end: e.getTime(), opened: 0, closed: 0,
      label: k === 0 ? "Today" : `${WEEKDAY[s.getDay()]} ${s.getDate()}`,
      long: k === 0 ? "today" : `${WEEKDAY_LONG[s.getDay()]} ${s.getDate()}`,
      today: k === 0,
    });
  }
  const find = (t: number) => days.find((d) => t >= d.start && t < d.end);
  for (const it of items) {
    const created = it.createdAt ? Date.parse(it.createdAt) : now - (it.ageHours || 0) * 3_600_000;
    const o = Number.isFinite(created) ? find(created) : undefined;
    if (o) o.opened++;
    if (/closed/i.test(it.state)) {
      const c = find(Date.parse(it.updatedAt));
      if (c) c.closed++;
    }
  }
  return days;
}

/** A run of ticks, one per issue, packed from a sector's start; it compresses when the day is busy. */
function TickRun({ a0, a1, n, r0, r1, color }: { a0: number; a1: number; n: number; r0: number; r1: number; color: string }) {
  if (n <= 0) return null;
  const pad = 1.2;
  const span = Math.max(0, a1 - a0 - pad * 2);
  const step = Math.min(1.15, span / Math.max(1, n));
  return (
    <g>
      {Array.from({ length: n }, (_, i) => {
        const phi = a0 + pad + i * step;
        const [x0, y0] = P(r0, phi), [x1, y1] = P(r1, phi);
        return <line key={i} x1={x0} y1={y0} x2={x1} y2={y1} stroke={color} strokeOpacity={0.85} strokeWidth={1.1} />;
      })}
    </g>
  );
}

/**
 * Spread the day labels round the ring so no two collide and none sits on the
 * hand. Each label wants its sector's middle; labels keep their order going
 * clockwise from twelve, stay at least MIN_GAP degrees apart, and keep
 * HAND_CLEAR degrees either side of twelve free. Early in the day today's
 * sector is a sliver beside the hand, and yesterday's middle is close to it;
 * this is what keeps "Today" and yesterday apart.
 */
const MIN_GAP = 40, HAND_CLEAR = 16;
function placeLabels(mids: number[]): number[] {
  const norm = mids.map((m) => ((m % 360) + 360) % 360);
  const order = norm.map((_, i) => i).sort((a, b) => norm[a] - norm[b]);
  const pos = order.map((i) => norm[i]);
  const lo = HAND_CLEAR, hi = 360 - HAND_CLEAR, last = pos.length - 1;
  for (let k = 0; k <= last; k++) pos[k] = Math.max(pos[k], k ? pos[k - 1] + MIN_GAP : lo);
  for (let k = last; k >= 0; k--) pos[k] = Math.min(pos[k], k < last ? pos[k + 1] - MIN_GAP : hi);
  for (let k = 0; k <= last; k++) pos[k] = Math.max(pos[k], k ? pos[k - 1] + MIN_GAP : lo);
  const out: number[] = new Array(mids.length);
  order.forEach((i, k) => { out[i] = pos[k]; });
  return out;
}

function fmtLeft(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(m / 60);
  return h > 0 ? `${h} h ${m % 60} min` : `${m} min`;
}

/** `sample`: the issues are the shipped work sample's (Pulse ISA F67), so the heading carries the compact mark. */
export default function WeekRing({ items, sample = null }: { items: RingIssue[]; sample?: SampleTag | null }) {
  const [hover, setHover] = useState<number | null>(null);
  const now = Date.now();
  const days = buildDays(items, now);
  // φ clockwise from twelve; now sits at twelve, the week turns underneath.
  const phi = (t: number) => ((t - now) / (DAYS * DAY_MS)) * 360;
  const today = days[DAYS - 1];
  const left = today.end - now;
  const remPhi = phi(today.end);
  const sectors = days.map((d) => {
    // Every day is in the past (negative φ); the oldest lands just after
    // today's remainder going clockwise, so the week closes the circle.
    const a0 = phi(d.start);
    const a1 = phi(d.end);
    return { d, a0, a1 };
  });
  const totalOpened = days.reduce((n, d) => n + d.opened, 0);
  const totalClosed = days.reduce((n, d) => n + d.closed, 0);
  const shown = hover !== null ? days[hover] : today;
  // Each label's true middle (where its leader starts) and its placed angle.
  const trueMids = sectors.map(({ d, a0, a1 }) => (d.today ? a0 / 2 : (a0 + a1) / 2));
  const placed = placeLabels(trueMids);

  return (
    // Phone: the SVG's side margins only hold the day labels, which are hidden
    // there, so the drawing is set 150% wide and centred, the empty sides clipped
    // by the figure; the ring then fills the width and the readout has room.
    <figure className="min-w-0 overflow-hidden sm:overflow-visible" data-week-ring>
      <PanelHeader title={sample ? <>This week <SampleMark sample={sample} compact /></> : "This week"} ask="This week" meta={`${totalOpened} opened · ${totalClosed} closed`} />
      <div className="relative w-[150%] ml-[-25%] -mt-[28px] -mb-[36px] sm:w-full sm:max-w-[560px] sm:mx-auto sm:my-0">
        <svg viewBox="0 0 560 472" className="block w-full h-auto overflow-visible" role="img"
          aria-label={`Last seven days of work: ${totalOpened} issues opened, ${totalClosed} closed; today ${today.closed} closed and ${today.opened} opened`}>
          <defs>
            <radialGradient id="wr-pool" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="var(--lapis)" stopOpacity={0.55} />
              <stop offset="70%" stopColor="var(--lapis)" stopOpacity={0.18} />
              <stop offset="100%" stopColor="var(--lapis)" stopOpacity={0} />
            </radialGradient>
          </defs>
          <circle cx={CX} cy={CY} r={R + 40} fill="url(#wr-pool)" />
          <circle cx={CX} cy={CY} r={R - 22} fill="none" stroke="var(--line-1)" strokeWidth={1} />
          <circle cx={CX} cy={CY} r={R + 26} fill="none" stroke="var(--line-1)" strokeWidth={1} />
          {/* glow, then the ring itself */}
          <circle cx={CX} cy={CY} r={R} fill="none" stroke="var(--halo)" strokeOpacity={0.08} strokeWidth={14} />
          <circle cx={CX} cy={CY} r={R} fill="none" stroke="var(--halo)" strokeWidth={2} />

          {sectors.map(({ d, a0, a1 }, i) => {
            const pastEnd = d.today ? 0 : a1;
            const lit = hover === i;
            return (
              <g key={d.start}>
                {/* the day's past span, a faint band on the ring */}
                <path d={arc(R, a0 + 0.6, pastEnd - 0.6)} fill="none" stroke="var(--halo)" strokeOpacity={lit ? 0.5 : d.today ? 0.34 : 0.14} strokeWidth={6} />
                <TickRun a0={a0} a1={pastEnd} n={d.closed} r0={R - 18} r1={R - 7} color={CLOSED_ACCENT} />
                <TickRun a0={a0} a1={pastEnd} n={d.opened} r0={R + 7} r1={R + 20} color={OPENED_ACCENT} />
              </g>
            );
          })}

          {/* midnight boundaries: major ticks across the ring */}
          {sectors.map(({ d, a0 }) => {
            const [x0, y0] = P(R - 24, a0), [x1, y1] = P(R + 28, a0);
            return <line key={`b${d.start}`} x1={x0} y1={y0} x2={x1} y2={y1} stroke="var(--halo)" strokeOpacity={0.7} strokeWidth={1.4} />;
          })}

          {/* now → end of today: the one ambient motion */}
          {remPhi > 0.5 && <path d={arc(R, 0, remPhi)} className="halo-flow" />}

          {/* day labels, upright and anchored away from the centre */}
          <g className="hidden sm:inline">
            {sectors.map(({ d }, i) => {
              const mid = placed[i];
              const [lx, ly] = P(R + 46, mid);
              const [t0x, t0y] = P(R + 30, trueMids[i]), [t1x, t1y] = P(R + 40, mid);
              const s = Math.sin((mid * Math.PI) / 180);
              const anchor = s > 0.25 ? "start" : s < -0.25 ? "end" : "middle";
              const c = Math.cos((mid * Math.PI) / 180);
              const dy = c > 0.6 ? -16 : c < -0.6 ? 6 : -4;
              return (
                <g key={`l${d.start}`}>
                  <line x1={t0x} y1={t0y} x2={t1x} y2={t1y} stroke={d.today ? "var(--halo)" : "var(--pewter)"} strokeWidth={1.2} />
                  <text x={lx} y={ly + dy} textAnchor={anchor} className="font-sans" fontSize={14} fontWeight={d.today ? 700 : 600} fill={d.today ? "var(--halo)" : "var(--bone)"}>{d.label}</text>
                  <text x={lx} y={ly + dy + 17} textAnchor={anchor} className="font-mono" fontSize={12.5} fill="var(--ash)"><tspan fill={OPENED_ACCENT}>{d.opened} in</tspan> · <tspan fill={CLOSED_ACCENT}>{d.closed} done</tspan></text>
                </g>
              );
            })}
          </g>

          {/* scrub a day: hover a sector to read it in the centre */}
          {sectors.map(({ d, a0, a1 }, i) => (
            <path key={`h${d.start}`} d={wedge(R - 30, R + 34, a0, d.today ? remPhi : a1)} fill="var(--halo)" fillOpacity={hover === i ? 0.06 : 0}
              style={{ cursor: "crosshair" }} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover((h) => (h === i ? null : h))} />
          ))}

          {/* the hand: now, at twelve */}
          <g opacity={hover !== null ? 0.35 : 1} style={{ transition: "opacity .25s ease" }}>
            <line x1={CX} y1={CY - R - 38} x2={CX} y2={CY - R + 30} stroke="var(--hand)" strokeOpacity={0.16} strokeWidth={10} />
            <line x1={CX} y1={CY - R - 38} x2={CX} y2={CY - R + 30} stroke="var(--hand)" strokeWidth={2.6} />
            <path d={`M${CX - 5} ${CY - R - 32}L${CX} ${CY - R - 42}L${CX + 5} ${CY - R - 32}Z`} fill="var(--hand)" />
            <circle cx={CX} cy={CY - R + 30} r={3.4} fill="var(--hand)" />
          </g>
        </svg>

        {/* the readout, as HTML so its type keeps real sizes at phone width */}
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="text-center max-w-[44%]">
            <div className="font-sans font-light leading-none text-[40px] sm:text-[48px]" style={{ color: CLOSED_ACCENT }} data-ring-closed>{shown.closed}</div>
            <div className="mt-2 text-[13px] sm:text-[14px] leading-snug text-bone">
              <span className="font-mono text-[12px] text-ash">closed {shown.long} ·</span>{" "}
              <span className="font-bold" style={{ color: OPENED_ACCENT }} data-ring-opened>{shown.opened} opened</span>
            </div>
            {hover === null && <div className="mt-1 font-mono text-[12px] text-hand">day ends in {fmtLeft(left)}</div>}
          </div>
        </div>
      </div>

      {/* phone: the day labels as a list, since the ring's own labels would fall under 11 px */}
      <ul className="sm:hidden mt-3 grid grid-cols-1 gap-y-1.5">
        {[...days].reverse().map((d) => (
          <li key={d.start} className="flex items-baseline justify-between gap-2 min-w-0">
            <span className={(d.today ? "text-[14px] font-bold text-halo" : "text-[13.5px] font-semibold text-bone") + " whitespace-nowrap"}>{d.label}</span>
            <span className="font-mono text-[12px] text-ash whitespace-nowrap"><span style={{ color: OPENED_ACCENT }}>{d.opened} in</span> · <span style={{ color: CLOSED_ACCENT }}>{d.closed} done</span></span>
          </li>
        ))}
      </ul>
      <figcaption className="mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 font-mono text-[12px] text-pewter">
        <span>Last 7 days · one tick per issue</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-3 h-[3px] rounded-full" style={{ background: CLOSED_ACCENT }} />inner run closed</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-3 h-[3px] rounded-full" style={{ background: OPENED_ACCENT }} />outer run opened</span>
      </figcaption>
    </figure>
  );
}
