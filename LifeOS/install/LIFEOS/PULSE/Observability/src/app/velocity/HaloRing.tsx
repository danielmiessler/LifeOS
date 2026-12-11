"use client";

/**
 * HaloRing — the page's one central measure drawn as the Halo instrument
 * (HALO-GUIDE.md "Drawing a ring"). Every slot is a real unit (a week, a day,
 * a deploy) laid clockwise round the ring so the newest ends at twelve under
 * the chartreuse hand and the past runs on round the dial. A slot's band
 * width is its value; past bands are faint halo, the newest is full halo,
 * an alarm slot is a flare band just outside the ring. Used by Velocity,
 * Usage and Ledger. Presentational only: it is handed values, never fetches.
 */

import type { ReactNode } from "react";

export interface RingSlot {
  key: string;
  value: number;
  /** A failing unit: drawn as a flare band outside the ring. */
  alarm?: boolean;
  /** Tooltip text for the band. */
  title?: string;
}

const C = 200, R = 150;
const P = (r: number, phi: number) =>
  [C + r * Math.sin((phi * Math.PI) / 180), C - r * Math.cos((phi * Math.PI) / 180)] as const;
const arc = (r: number, a0: number, a1: number) => {
  const [x0, y0] = P(r, a0), [x1, y1] = P(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};

export function HaloRing({
  slots,
  value,
  unit,
  caption,
  sub,
  nowLabel,
  startLabel,
  ariaLabel,
  className,
  census = false,
}: {
  slots: RingSlot[];
  /** The big readout in the centre. */
  value: ReactNode;
  unit?: ReactNode;
  /** One Jura line under the readout. */
  caption?: ReactNode;
  /** One mono line under the caption. */
  sub?: ReactNode;
  /** Left of the hand: what the newest slot is ("this week"). */
  nowLabel?: ReactNode;
  /** Right of the hand: where the oldest slot begins ("Aug 17"). */
  startLabel?: ReactNode;
  ariaLabel: string;
  /** The slots are parts of one whole (kinds of asset), not time: every band is lit alike, no hand. */
  census?: boolean;
  className?: string;
}) {
  const n = slots.length;
  const w = n > 0 ? 360 / n : 360;
  const gap = Math.min(w * 0.18, 3);
  const max = Math.max(1e-9, ...slots.map((s) => Math.abs(s.value)));
  // slot i (0 = oldest) runs from φ = i·w to (i+1)·w, measured clockwise from twelve;
  // the newest therefore ends back at twelve, under the hand.
  // A census instead gives each part an arc in proportion to its share of the whole.
  const sum = slots.reduce((t, s) => t + Math.max(0, s.value), 0);
  const starts = slots.map((_, i) => slots.slice(0, i).reduce((t, s) => t + Math.max(0, s.value), 0));
  const startPhi = (i: number) => (census && sum > 0 ? (starts[i] / sum) * 360 : i * w);
  const endPhi = (i: number) => (census && sum > 0 ? ((starts[i] + Math.max(0, slots[i].value)) / sum) * 360 : (i + 1) * w);
  const a0 = (i: number) => startPhi(i) + Math.min(gap, (endPhi(i) - startPhi(i)) * 0.18) / 2;
  const a1 = (i: number) => endPhi(i) - Math.min(gap, (endPhi(i) - startPhi(i)) * 0.18) / 2;
  return (
    <figure className={`relative mx-auto w-full max-w-[380px] min-w-0 ${className ?? ""}`} role="img" aria-label={ariaLabel}>
      <svg viewBox="0 0 400 400" className="block w-full h-auto overflow-visible" aria-hidden>
        {/* the glow and the ring */}
        <circle cx={C} cy={C} r={R} fill="none" stroke="var(--halo)" strokeOpacity={0.06} strokeWidth={22} />
        <circle cx={C} cy={C} r={R} fill="none" stroke="var(--halo)" strokeWidth={2} />
        <circle cx={C} cy={C} r={R - 34} fill="none" stroke="var(--line-2)" strokeWidth={1} />
        {/* one tick per real unit */}
        {n > 0 && n <= 120 && slots.map((s, i) => {
          const phi = startPhi(i);
          const major = i === 0;
          const [x0, y0] = P(R - 22, phi), [x1, y1] = P(R - (major ? 8 : 14), phi);
          return <line key={`t-${s.key}`} x1={x0} y1={y0} x2={x1} y2={y1} stroke={major ? "var(--halo)" : "var(--bone)"} strokeOpacity={major ? 1 : 0.34} strokeWidth={major ? 2 : 1} />;
        })}
        {/* the bands: width is the value */}
        {slots.map((s, i) => {
          if (!s.value && !s.alarm) return null;
          const newest = !census && i === n - 1;
          const sw = census ? 7 : 2 + 10 * (Math.abs(s.value) / max);
          if (s.alarm) {
            return (
              <path key={s.key} d={arc(R + 9, a0(i), Math.max(a0(i) + 0.6, a1(i)))} fill="none" stroke="var(--flare)" strokeWidth={3.4} className={newest ? "halo-alarm" : undefined}>
                {s.title && <title>{s.title}</title>}
              </path>
            );
          }
          return (
            <path key={s.key} d={arc(R, a0(i), Math.max(a0(i) + 0.6, a1(i)))} fill="none" stroke="var(--halo)" strokeOpacity={newest ? 1 : census ? 0.78 : 0.4} strokeWidth={sw}
              style={newest ? { filter: "drop-shadow(0 0 4px color-mix(in srgb, var(--halo) 45%, transparent))" } : undefined}>
              {s.title && <title>{s.title}</title>}
            </path>
          );
        })}
        {/* the hand: now, at twelve (a census has no now) */}
        {!census && <>
        <line x1={C} y1={C - R - 22} x2={C} y2={C - R + 46} stroke="var(--hand)" strokeWidth={2.6} />
        <circle cx={C} cy={C - R + 46} r={3.2} fill="var(--hand)" />
        </>}
        {nowLabel && (
          <text x={C - 12} y={C - R - 14} textAnchor="end" fontFamily="var(--jura)" fontSize={17} fontWeight={600} fill="var(--hand)">{nowLabel}</text>
        )}
        {startLabel && (
          <text x={C + 12} y={C - R - 14} textAnchor="start" fontFamily="var(--mono)" fontSize={16} fill="var(--ash)">{startLabel}</text>
        )}
      </svg>
      {/* the readout sits in HTML so it wraps and keeps real type */}
      <figcaption className="absolute inset-x-[22%] top-[38%] flex flex-col items-center text-center min-w-0">
        <div className="flex items-baseline gap-1.5 font-sans font-light text-halo leading-none whitespace-nowrap" style={{ fontSize: "clamp(32px, 9vw, 46px)" }}>
          {value}
          {unit && <span className="text-[16px] font-normal text-ash">{unit}</span>}
        </div>
        {caption && <div className="mt-2 text-[13px] font-semibold text-ash leading-snug">{caption}</div>}
        {sub && <div className="mt-1 font-mono text-[12px] text-pewter leading-snug">{sub}</div>}
      </figcaption>
    </figure>
  );
}
