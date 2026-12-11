"use client";

/**
 * Charts for the Velocity Workshop view. Every chart draws one measure on one axis: the model bars and the
 * tool-mix bars are plain HTML (they reflow at any width), and the two stacked pairs share one SVG and one
 * x-axis, so there is never a second y-axis on a plot. Series colours come from the theme (halo-series.ts).
 */

import { Fragment, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { SERIES } from "@/lib/halo-series";
import { n0, edgeAnchor, keepAxisLabels } from "./VelocityCharts";
import { Breakable } from "./velocityMarks";

/** One decimal, the surface's rounding for every per-prompt and per-day number. */
export const n1 = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** The element's own width: read once at mount (so the first paint is already the right size, even where observers are throttled), then followed by a ResizeObserver. */
function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const read = () => { const cw = Math.round(el.getBoundingClientRect().width); if (cw > 0) setW(cw); };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

const GRID = "var(--line-1)", INK2 = "var(--ash)", INK3 = "var(--pewter)", MONO = "var(--mono)";

/** A quiet line for a chart with nothing to draw. */
export function Quiet({ children = "Nothing recorded in this range." }: { children?: React.ReactNode }) {
  return <div className="text-pewter text-[14px] mt-2" data-testid="chart-empty">{children}</div>;
}

export interface ModelValue { model: string; value: number; sub?: string }
/** The series a model bar takes by its place, body ink (1) and the alarm red (7) left out. */
const BAR_SERIES = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];

/** One horizontal bar per model, the value written at the end of each bar. */
/** Bars in the given colour, or each model in its own series colour when none is given. */
export function ModelBars({ rows, color, format = n1, testid, subBelow = false }: { rows: ModelValue[]; color?: string; format?: (n: number) => string; testid: string; subBelow?: boolean }) {
  if (rows.length === 0) return <Quiet />;
  const max = Math.max(1e-9, ...rows.map((r) => r.value));
  return (
    <div className="mt-2 flex flex-col" data-testid={testid}>
      {rows.map((r, i) => (
        <div key={`${r.model}-${i}`} className="grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)_3.5rem] items-center gap-3 min-h-[34px] py-1 border-b border-line-1" data-testid="model-bar" data-model={r.model} data-value={r.value} title={r.sub ? `${r.model}: ${format(r.value)} (${r.sub})` : undefined}>
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-bone leading-snug break-words"><i className="inline-block w-2 h-2 rounded-[2px] mr-1.5 align-[1px]" style={{ background: color ?? BAR_SERIES[i % BAR_SERIES.length] }} /><Breakable s={r.model} /></div>
            {r.sub && !subBelow && <div className="text-[12px] text-pewter leading-snug">{r.sub}</div>}
          </div>
          <div className="min-w-0">
            <div className="h-[9px] rounded-full overflow-hidden" style={{ background: `color-mix(in srgb, ${color ?? BAR_SERIES[i % BAR_SERIES.length]} 14%, transparent)` }}><div className="h-[9px] rounded-full" style={{ width: `${Math.max(0, Math.min(1, r.value / max)) * 100}%`, background: color ?? BAR_SERIES[i % BAR_SERIES.length] }} /></div>
            {r.sub && subBelow && <div className="mt-1 text-[12px] text-pewter" data-testid="bar-sub">{r.sub}</div>}
          </div>
          <span className="font-mono text-[13px] text-right text-halo">{format(r.value)}</span>
        </div>
      ))}
    </div>
  );
}

export interface MixModel { model: string; band?: string; toolMix: { tool: string; n: number; share: number }[] }
const OTHER = "other", CODEMODE = "codemode", OTHER_COLOR = "var(--pewter)";
const toolLabel = (t: string) => (t.startsWith("bash:") ? `bash ${t.slice(5)}` : t);

/** The tools worth a colour: the biggest by calls across every model, the rest folded into "other". codemode always keeps its own segment, whatever its rank. */
export function mixCategories(models: MixModel[], keep = SERIES.length - 1): string[] {
  const totals = new Map<string, number>();
  for (const m of models) for (const t of m.toolMix) if (t.tool !== OTHER) totals.set(t.tool, (totals.get(t.tool) ?? 0) + t.n);
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  const kept = ranked.includes(CODEMODE) && !ranked.slice(0, keep).includes(CODEMODE) ? [...ranked.slice(0, keep - 1), CODEMODE] : ranked.slice(0, keep);
  return [...kept, OTHER];
}

/** Each model's tool use as one bar that always fills 100%, so models of different size compare by share. */
export function ToolMixBars({ models }: { models: MixModel[] }) {
  const rows = models.filter((m) => m.toolMix.some((t) => t.share > 0));
  if (rows.length === 0) return <Quiet>No tool calls recorded in this range.</Quiet>;
  const cats = mixCategories(rows);
  const color = (c: string) => (c === OTHER ? OTHER_COLOR : SERIES[cats.indexOf(c)]);
  const shareOf = (m: MixModel, c: string) => m.toolMix.reduce((s, t) => s + ((t.tool === c || (c === OTHER && !cats.includes(t.tool))) ? t.share : 0), 0);
  return (
    <div data-testid="tool-mix-chart">
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1" data-testid="tool-mix-legend">
        {cats.filter((c) => rows.some((m) => shareOf(m, c) > 0)).map((c) => (
          <span key={c} className="whitespace-nowrap font-sans text-[12.5px] font-semibold text-ash"><i className="inline-block w-[3px] h-3 mr-1.5 align-[-1px]" style={{ background: color(c) }} />{toolLabel(c)}</span>
        ))}
      </div>
      <div className="mt-3 flex flex-col">
        {rows.map((m, ri) => {
          const segs = cats.map((c) => ({ c, s: shareOf(m, c) })).filter((x) => x.s > 0);
          const sum = segs.reduce((a, x) => a + x.s, 0) || 1;
          return (
            <Fragment key={`${m.band ?? ""}-${m.model}-${ri}`}>
            {m.band && m.band !== rows[ri - 1]?.band && <div className="mt-3 first:mt-0 text-[12.5px] font-semibold text-pewter" data-testid="tool-mix-band">{m.band}</div>}
            <div className="grid grid-cols-1 sm:grid-cols-[7.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 py-1.5 border-b border-line-1" data-testid="tool-mix-row" data-model={m.model} data-band={m.band}>
              <div className="text-[14px] font-semibold text-bone leading-snug break-words"><Breakable s={m.model} /></div>
              <div className="flex h-[16px] w-full gap-px" role="img" aria-label={`${m.model} tool mix: ${segs.map((x) => `${toolLabel(x.c)} ${n1((x.s / sum) * 100)}%`).join(", ")}`}>
                {segs.map((x) => <div key={x.c} title={`${toolLabel(x.c)}: ${n1((x.s / sum) * 100)}%`} style={{ width: `${(x.s / sum) * 100}%`, background: color(x.c), minWidth: 1 }} />)}
              </div>
            </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

/** A tidy axis: a step of 1, 2 or 5 times a power of ten, and the ticks up to the first one above the data. */
export function niceScale(max: number, want = 3): { top: number; ticks: number[] } {
  const hi = max > 0 ? max : 1;
  const raw = hi / want, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  const top = Math.ceil(hi / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Number(v.toFixed(6)));
  return { top, ticks };
}
const tickText = (v: number) => (Number.isInteger(v) ? n0(v) : String(Number(v.toFixed(2))));

export interface StackPart { name: string; values: number[]; color: string }
/** `parts`, when given on a bars series, stack to `values` (their sum per column) in the parts' own colours. */
export interface PairSeries { name: string; values: number[]; kind: "line" | "bars"; color: string; format: (n: number) => string; parts?: StackPart[] }

/**
 * Two charts in one SVG, one above the other, on the same x positions. Each has its own y-axis and its own
 * title; there is never a second y-axis on one plot. Hovering a column reads both values at that x.
 */
export function PairChart({ labels, tips, top, bottom, every: everyProp, topHeight = 84, bottomHeight = 130, testid }: {
  labels: string[]; tips: string[]; top: PairSeries; bottom: PairSeries; every?: number; topHeight?: number; bottomHeight?: number; testid: string;
}) {
  const [box, width] = useWidth(1104);
  const n = labels.length;
  const [hover, setHover] = useState<{ i: number; px: number; py: number; w: number } | null>(null);
  const padL = 44, padR = 12, titleH = 20, gap = 14, padB = 26;
  const legendH = bottom.parts ? 16 : 0; // a stacked series draws its legend on a line of its own under the title
  const topY0 = titleH, botY0 = titleH + topHeight + gap + titleH + legendH;
  const height = botY0 + bottomHeight + padB;
  const slot = Math.max(40, width - padL - padR) / n;
  const every = everyProp ?? Math.max(1, Math.ceil(64 / slot));
  const xc = (i: number) => padL + slot * (i + 0.5);
  const sTop = niceScale(Math.max(0, ...top.values)), sBot = niceScale(Math.max(0, ...bottom.values));
  const yTop = (v: number) => topY0 + topHeight - (v / sTop.top) * topHeight;
  const yBot = (v: number) => botY0 + bottomHeight - (v / sBot.top) * bottomHeight;
  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const i = Math.floor(((px / r.width) * width - padL) / slot);
    if (i < 0 || i >= n) return setHover(null);
    setHover({ i, px, py, w: r.width });
  };
  const flip = hover ? hover.px > hover.w * 0.62 : false;
  const barW = Math.max(1, slot * 0.72);
  const plot = (s: PairSeries, y: (v: number) => number, base: number) => s.kind === "bars"
    ? (s.parts
        ? s.values.map((_, i) => {
            let acc = 0;
            return <g key={i} opacity={hover && hover.i !== i ? 0.55 : 1}>{s.parts!.map((p) => {
              const v = p.values[i] ?? 0, y0 = y(acc), y1 = y(acc + v); acc += v;
              return v > 0 ? <rect key={p.name} x={xc(i) - barW / 2} y={y1} width={barW} height={Math.max(1, y0 - y1)} fill={p.color} /> : null;
            })}</g>;
          })
        : s.values.map((v, i) => <rect key={i} x={xc(i) - barW / 2} y={y(v)} width={barW} height={Math.max(v > 0 ? 1 : 0, base - y(v))} fill={s.color} opacity={hover && hover.i !== i ? 0.55 : 1} />))
    : <>
        <polyline fill="none" stroke={s.color} strokeWidth={1.75} strokeLinejoin="round" points={s.values.map((v, i) => `${xc(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")} />
        {n <= 40 && s.values.map((v, i) => <circle key={i} cx={xc(i)} cy={y(v)} r={2.5} fill={s.color} />)}
      </>;
  const axis = (s: { top: number; ticks: number[] }, y: (v: number) => number) => s.ticks.map((v) => (
    <g key={v}>
      <line x1={padL} x2={width - padR} y1={y(v)} y2={y(v)} stroke={v === 0 ? INK3 : GRID} />
      <text x={padL - 8} y={y(v) + 4} textAnchor="end" fontFamily={MONO} fontSize={12} fill={INK3}>{tickText(v)}</text>
    </g>
  ));
  if (n === 0) return <div ref={box} data-testid={testid}><Quiet /></div>;
  return (
    <div className="relative" ref={box} data-testid={testid}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ display: "block", width: "100%", height: "auto" }} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        <text x={padL} y={13} fontFamily="var(--jura)" fontSize={12.5} fontWeight={600} fill={INK2}><tspan fill={top.color}>▍</tspan> {top.name}</text>
        {axis(sTop, yTop)}
        {plot(top, yTop, yTop(0))}
        {bottom.parts
          ? <>
              <text x={padL} y={botY0 - 7 - legendH} fontFamily="var(--jura)" fontSize={12.5} fontWeight={600} fill={INK2}>{bottom.name}</text>
              <text x={padL} y={botY0 - 7} fontFamily="var(--jura)" fontSize={12.5} fontWeight={600} fill={INK2}>{bottom.parts.map((p, k) => <tspan key={p.name} dx={k ? 14 : 0}><tspan fill={p.color}>▍</tspan> {p.name}</tspan>)}</text>
            </>
          : <text x={padL} y={botY0 - 7} fontFamily="var(--jura)" fontSize={12.5} fontWeight={600} fill={INK2}><tspan fill={bottom.color}>▍</tspan> {bottom.name}</text>}
        {axis(sBot, yBot)}
        {plot(bottom, yBot, yBot(0))}
        {hover && <rect x={padL + hover.i * slot} y={topY0} width={slot} height={botY0 + bottomHeight - topY0} fill="var(--halo)" fillOpacity={0.06} pointerEvents="none" />}
        {(() => { const shown = keepAxisLabels(labels, xc, width, every); return labels.map((l, i) => (shown.has(i) || hover?.i === i) && (
          <text key={i} x={xc(i)} y={height - padB + 17} textAnchor={edgeAnchor(xc(i), l, width)} fontFamily={MONO} fontSize={12} fill={hover?.i === i ? "var(--halo)" : INK3}>{l}</text>
        )); })()}
      </svg>
      {hover && (
        <div className="glass-raised rounded-md px-3 py-2 min-w-[170px] whitespace-nowrap" data-testid="chart-tip"
          style={{ position: "absolute", top: Math.max(0, hover.py - 12), pointerEvents: "none", zIndex: 5, ...(flip ? { right: hover.w - hover.px + 14 } : { left: hover.px + 14 }) }}>
          <div className="font-mono text-[12px] text-pewter mb-1">{tips[hover.i]}</div>
          {[top, ...(bottom.parts ?? []).map((p) => ({ ...p, format: bottom.format })), bottom].map((s, k) => (
            <div key={s.name + k} className="flex items-center gap-2 text-[13px] leading-5">
              <i className="inline-block w-[3px] h-3 shrink-0" style={{ background: s.color }} />
              <span className="text-ash font-semibold">{s.name}</span>
              <span className="ml-auto font-mono text-halo pl-3">{s.format(s.values[hover.i])}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** One bar per label on one axis: the monthly figures that are a single measure. Hovering a bar reads it; a month with no figure draws no bar. */
export function MonthBars({ labels, tips, values, color = SERIES[0], format = n1, height = 150, testid }: {
  labels: string[]; tips: string[]; values: (number | null)[]; color?: string; format?: (n: number) => string; height?: number; testid: string;
}) {
  const [box, width] = useWidth(1104);
  const [hi, setHi] = useState<number | null>(null);
  const n = labels.length;
  if (n === 0) return <div ref={box} data-testid={testid}><Quiet /></div>;
  const padL = 44, padR = 12, padT = 18, padB = 26;
  const slot = Math.max(40, width - padL - padR) / n;
  const every = Math.max(1, Math.ceil(64 / slot));
  const nums = values.map((v) => (v == null ? 0 : v));
  const sc = niceScale(Math.max(0, ...nums));
  const y = (v: number) => padT + height - (v / sc.top) * height;
  const barW = Math.max(1, Math.min(slot * 0.72, 56));
  const xc = (i: number) => padL + slot * (i + 0.5);
  return (
    <div className="relative" ref={box} data-testid={testid}>
      <svg viewBox={`0 0 ${width} ${padT + height + padB}`} style={{ display: "block", width: "100%", height: "auto" }} onMouseLeave={() => setHi(null)}>
        {sc.ticks.map((v) => (
          <g key={v}>
            <line x1={padL} x2={width - padR} y1={y(v)} y2={y(v)} stroke={v === 0 ? INK3 : GRID} />
            <text x={padL - 8} y={y(v) + 4} textAnchor="end" fontFamily={MONO} fontSize={12} fill={INK3}>{tickText(v)}</text>
          </g>
        ))}
        {nums.map((v, i) => (
          <g key={i} onMouseEnter={() => setHi(i)}>
            <rect x={padL + i * slot} y={padT} width={slot} height={height} fill="transparent" />
            {values[i] != null && v > 0 && <rect x={xc(i) - barW / 2} y={y(v)} width={barW} height={Math.max(1, y(0) - y(v))} fill={color} opacity={hi != null && hi !== i ? 0.55 : 1} />}
            {values[i] != null && <text x={xc(i)} y={y(v) - 5} textAnchor="middle" fontFamily={MONO} fontSize={12} fill={hi === i ? "var(--halo)" : INK2}>{format(v)}</text>}
          </g>
        ))}
        {(() => { const shown = keepAxisLabels(labels, xc, width, every); return labels.map((l, i) => (shown.has(i) || hi === i) && (
          <text key={i} x={xc(i)} y={padT + height + 17} textAnchor={edgeAnchor(xc(i), hi === i ? tips[i] : l, width)} fontFamily={MONO} fontSize={12} fill={hi === i ? "var(--halo)" : INK3}>{hi === i ? tips[i] : l}</text>
        )); })()}
      </svg>
    </div>
  );
}
