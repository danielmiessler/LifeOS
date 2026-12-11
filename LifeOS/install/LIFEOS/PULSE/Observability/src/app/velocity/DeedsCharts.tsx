"use client";

/**
 * Deeds weekly chart: three bars per week, one each for caps, fixes and tends, side by side.
 * Never stacked and never summed: the three kinds are not units of one thing, so no bar, label or
 * tooltip row adds them. A cap that regressed or was removed counts -1, so the axis can go below zero.
 */

import { useState, type MouseEvent } from "react";
import { SERIES } from "@/lib/halo-series";
import { n0, useBoxWidth, edgeAnchor, keepAxisLabels } from "./VelocityCharts";

export interface DeedWeek { week: string; cap: number; fix: number; tend: number }
export const KINDS = [["cap", "Caps"], ["fix", "Fixes"], ["tend", "Tends"]] as const;
/** Caps grow in green, fixes mend in blue, tends keep in gold: one colour per kind on every Deeds mark. */
export const KIND_COLOR: Record<string, string> = { cap: SERIES[2], fix: SERIES[1], tend: SERIES[3] };

const GRID = "var(--line-1)", INK3 = "var(--pewter)";
const MONO = "var(--mono)";
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const day = (d: string) => `${MONTHS[+d.slice(5, 7) - 1]} ${+d.slice(8, 10)}`;
function niceStep(raw: number) { const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1))); const f = raw / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; }

export function DeedsBars({ weeks, width: widthProp, height = 200 }: { weeks: DeedWeek[]; width?: number; height?: number }) {
  const [box, measured] = useBoxWidth(1104);
  const width = widthProp ?? measured;
  const padL = 44, padR = 12, padT = 12, padB = 26;
  const plotW = width - padL - padR, plotH = height - padT - padB;
  const hi = Math.max(1, ...weeks.flatMap((w) => [w.cap, w.fix, w.tend]));
  const lo = Math.min(0, ...weeks.flatMap((w) => [w.cap, w.fix, w.tend]));
  const step = niceStep((hi - lo) / 4);
  const top = Math.ceil(hi / step) * step, bottom = Math.floor(lo / step) * step;
  const y = (v: number) => padT + plotH - ((v - bottom) / (top - bottom)) * plotH;
  const grid: number[] = []; for (let v = bottom; v <= top; v += step) grid.push(v);
  const slot = plotW / Math.max(weeks.length, 1), gap = Math.max(3, slot * 0.2), groupW = slot - gap, barW = groupW / 3;
  const every = Math.max(1, Math.ceil(58 / slot));
  const shownTicks = keepAxisLabels(weeks.map((w) => day(w.week)), (i) => padL + i * slot + gap / 2 + groupW / 2, width, every);
  const [hover, setHover] = useState<{ i: number; px: number; py: number; w: number } | null>(null);
  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const i = Math.floor(((px / r.width) * width - padL) / slot);
    if (i < 0 || i >= weeks.length) return setHover(null);
    setHover({ i, px, py, w: r.width });
  };
  const hw = hover ? weeks[hover.i] : null;
  const flip = hover ? hover.px > hover.w * 0.68 : false;
  return (
    <div className="relative" data-testid="deeds-weekly-chart" ref={box}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ display: "block", width: "100%", height: "auto" }} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {grid.map((v) => (
          <g key={v}>
            <line x1={padL} x2={width - padR} y1={y(v)} y2={y(v)} stroke={v === 0 ? INK3 : GRID} />
            <text x={padL - 8} y={y(v) + 4} textAnchor="end" fontFamily={MONO} fontSize={12} fill={INK3}>{n0(v)}</text>
          </g>
        ))}
        {hover && <rect x={padL + hover.i * slot} y={padT} width={slot} height={plotH} fill="var(--halo)" fillOpacity={0.06} />}
        {weeks.map((w, i) => {
          const x0 = padL + i * slot + gap / 2;
          return (
            <g key={w.week} opacity={hover && hover.i !== i ? 0.55 : 1}>
              {KINDS.map(([k], ki) => {
                const v = w[k]; const y0 = y(0), y1 = y(v);
                return <rect key={k} x={x0 + ki * barW + 0.5} y={Math.min(y0, y1)} width={Math.max(1, barW - 1)} height={Math.max(v === 0 ? 0 : 1, Math.abs(y0 - y1))} fill={KIND_COLOR[k]} rx={1} />;
              })}
              {(shownTicks.has(i) || hover?.i === i) && <text x={x0 + groupW / 2} y={height - padB + 17} textAnchor={edgeAnchor(x0 + groupW / 2, day(w.week), width)} fontFamily={MONO} fontSize={12} fill={hover?.i === i ? "var(--halo)" : INK3}>{day(w.week)}</text>}
            </g>
          );
        })}
      </svg>
      {hover && hw && (
        <div className="glass-raised rounded-md px-3 py-2 min-w-[170px] whitespace-nowrap" data-testid="chart-tip"
          style={{ position: "absolute", top: Math.max(0, hover.py - 12), pointerEvents: "none", zIndex: 5, ...(flip ? { right: hover.w - hover.px + 14 } : { left: hover.px + 14 }) }}>
          <div className="font-mono text-[12px] text-pewter mb-1">Week of {day(hw.week)}</div>
          {KINDS.map(([k, label]) => (
            <div key={k} className="flex items-center gap-2 text-[13px] leading-5">
              <i className="inline-block w-[3px] h-3 shrink-0" style={{ background: KIND_COLOR[k] }} />
              <span className="text-ash font-semibold">{label}</span>
              <span className="ml-auto font-mono text-halo pl-3">{n0(hw[k])}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
