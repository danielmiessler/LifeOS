"use client";

/**
 * HaloDial — the page ring for the security-and-risk pages (/risk, /achilles,
 * /security, /telos), drawn in the Halo vocabulary (HALO-GUIDE.md "Drawing a
 * ring"): a 2 px halo ring at r 150, a glass crystal inside it, and the page's
 * one readout in the centre. φ is measured clockwise from twelve o'clock.
 * Each page passes its own marks (sectors, ticks, bands) as children, drawn
 * in the same 440-unit coordinate space, so every mark comes from real data.
 *
 * Every text in the SVG is ≥ 14 units so it stays ≥ 11 px when the dial
 * shrinks to a 358 px phone column.
 */

import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export const DIAL = 440;
export const C = DIAL / 2;
export const RING = 150;

/** Point at radius r and angle φ (degrees clockwise from twelve). */
export const P = (r: number, phi: number): [number, number] => [
  C + r * Math.sin((phi * Math.PI) / 180),
  C - r * Math.cos((phi * Math.PI) / 180),
];

/** An arc path on radius r from φ0 to φ1 (clockwise). */
export const arc = (r: number, a0: number, a1: number): string => {
  const span = Math.min(359.99, Math.max(0, a1 - a0));
  const [x0, y0] = P(r, a0);
  const [x1, y1] = P(r, a0 + span);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${span > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};

/** A radial stroke (tick, notch) from r0 to r1 at φ. */
export function Radial({ phi, r0, r1, stroke = "var(--halo)", width = 1, opacity = 1, className }: {
  phi: number; r0: number; r1: number; stroke?: string; width?: number; opacity?: number; className?: string;
}) {
  const [x0, y0] = P(r0, phi);
  const [x1, y1] = P(r1, phi);
  return <line x1={x0} y1={y0} x2={x1} y2={y1} stroke={stroke} strokeWidth={width} strokeOpacity={opacity} className={className} />;
}

/** An upright label anchored away from the centre at radius r, φ. */
export function DialLabel({ phi, r, children, className, fill = "var(--ash)", mono = false, weight = 600 }: {
  phi: number; r: number; children: ReactNode; className?: string; fill?: string; mono?: boolean; weight?: number;
}) {
  const [x, y] = P(r, phi);
  const s = Math.sin((phi * Math.PI) / 180);
  const anchor = Math.abs(s) < 0.2 ? "middle" : s > 0 ? "start" : "end";
  return (
    <text x={x} y={y} textAnchor={anchor} dominantBaseline="central" fill={fill} fontSize={14}
      fontWeight={weight} className={cn(mono ? "font-mono" : "font-sans", className)}>
      {children}
    </text>
  );
}

// The crystal is about 200 units wide where the sub line sits, which holds 23 Geist Mono
// characters at 14. A longer string sub breaks at the " · " separator that gives the most
// even pair of lines.
const SUB_FIT = 23;
function subLines(sub: ReactNode): ReactNode[] {
  if (typeof sub !== "string" || sub.length <= SUB_FIT || !sub.includes(" · ")) return [sub];
  const parts = sub.split(" · ");
  let best: [string, string] = [parts[0], parts.slice(1).join(" · ")];
  for (let k = 2; k < parts.length; k++) {
    const pair: [string, string] = [parts.slice(0, k).join(" · "), parts.slice(k).join(" · ")];
    if (Math.max(pair[0].length, pair[1].length) < Math.max(best[0].length, best[1].length)) best = pair;
  }
  return best;
}

export function HaloDial({
  label,
  value,
  unit,
  caption,
  sub,
  alarm = false,
  hand = false,
  ring = true,
  children,
  className,
}: {
  /** Accessible description of the whole dial. */
  label: string;
  /** The big readout (Jura 300). */
  value: ReactNode;
  unit?: ReactNode;
  /** One Jura line under the readout. */
  caption?: ReactNode;
  /** One mono line under the caption. */
  sub?: ReactNode;
  /** The readout itself is a failure: it turns flare. */
  alarm?: boolean;
  /** Draw the chartreuse hand at twelve (now). Only for time rings. */
  hand?: boolean;
  /** Draw the full 2 px ring (off when the page's own bands make the ring). */
  ring?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox={`0 0 ${DIAL} ${DIAL}`} role="img" aria-label={label}
      className={cn("block w-full max-w-[440px] mx-auto overflow-visible select-none", className)}>
      <defs>
        <radialGradient id={`${id}-tint`} cx={C} cy={C - 12} r={124} gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--abyss)" stopOpacity={0.78} />
          <stop offset="0.7" stopColor="var(--midnight)" stopOpacity={0.66} />
          <stop offset="1" stopColor="var(--navy)" stopOpacity={0.42} />
        </radialGradient>
        <radialGradient id={`${id}-fres`} cx={C} cy={C} r={124} gradientUnits="userSpaceOnUse">
          <stop offset="0.72" stopColor="var(--halo)" stopOpacity={0} />
          <stop offset="0.95" stopColor="var(--halo)" stopOpacity={0.06} />
          <stop offset="1" stopColor="var(--halo)" stopOpacity={0.14} />
        </radialGradient>
      </defs>
      {/* the crystal: one piece of glass inside the ring */}
      <circle cx={C} cy={C + 8} r={124} fill="var(--abyss)" fillOpacity={0.35} style={{ filter: "blur(8px)" }} />
      <circle cx={C} cy={C} r={124} fill={`url(#${id}-tint)`} />
      <circle cx={C} cy={C} r={124} fill={`url(#${id}-fres)`} />
      <circle cx={C} cy={C} r={124} fill="none" stroke="var(--halo)" strokeOpacity={0.34} strokeWidth={1.2} />
      <circle cx={C} cy={C} r={118} fill="none" stroke="var(--halo)" strokeOpacity={0.08} strokeWidth={1} />
      {/* the ring */}
      {ring && <circle cx={C} cy={C} r={RING} fill="none" stroke="var(--halo)" strokeOpacity={0.9} strokeWidth={2} />}
      {children}
      {hand && (
        <g aria-hidden>
          <line x1={C} y1={C - 112} x2={C} y2={C - RING - 34} stroke="var(--hand)" strokeWidth={2.6} />
          <circle cx={C} cy={C - 112} r={3.4} fill="var(--hand)" />
          <path d={`M${C - 5} ${C - RING - 28} L${C} ${C - RING - 38} L${C + 5} ${C - RING - 28} Z`} fill="var(--hand)" />
        </g>
      )}
      {/* the readout */}
      <text x={C} y={caption || sub ? C + 4 : C + 14} textAnchor="middle" fontSize={48} fontWeight={300}
        fill={alarm ? "var(--flare)" : "var(--halo)"} className="font-sans">
        {value}
        {unit && <tspan fontSize={20} fontWeight={400} fill="var(--ash)" dx={4}>{unit}</tspan>}
      </text>
      {caption && (
        <text x={C} y={C + 34} textAnchor="middle" fontSize={15} fontWeight={700} fill="var(--bone)" className="font-sans">{caption}</text>
      )}
      {sub && subLines(sub).map((line, i) => (
        <text key={i} x={C} y={C + 56 + i * 19} textAnchor="middle" fontSize={14} fill="var(--pewter)" className="font-mono">{line}</text>
      ))}
    </svg>
  );
}
