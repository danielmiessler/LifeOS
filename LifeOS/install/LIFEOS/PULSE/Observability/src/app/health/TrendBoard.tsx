"use client";
// The Health tab's trend board: one small chart per metric over a 7 / 30 / 90
// day window, grouped Sleep · Recovery & vitals · Activity · Mind. Small
// multiples on purpose — one axis per chart (never two y-scales), and null
// renders as a gap (a zero would be a fake dip).
//
// Each group draws in its own accent from the series palette (Pulse ISA, ISC-833),
// the same family as /life: Sleep, Recovery & vitals, Activity, Body and Mind
// each take one series colour for their primary series and card wash; a second
// series in a chart is ash or a neighbouring series colour. Sign and position
// carry the rest (stress up / recovery down, temperature above / below
// baseline). Colours are theme variables only (HALO-13).

import { useEffect, useMemo, useState, type ReactNode } from "react";
import SampleMark from "@/components/SampleMark";
import { useHealthSample } from "./healthSample";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  Brain,
  Footprints,
  HeartPulse,
  Minus,
  Moon,
  Scale,
  Table2,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { fmtClock, fmtDayKeyParts } from "@/lib/time";

// ── Data shapes (mirror observability.ts HealthDay / HealthJournalDay) ──

export interface HealthDay {
  day: string;
  sleepScore: number | null;
  sleepH: number | null;
  sleepEff: number | null;
  deepH: number | null;
  remH: number | null;
  lightH: number | null;
  awakeH: number | null;
  sleepHr: number | null;
  hrv: number | null;
  restingHr: number | null;
  bedtime: string | null;
  wake: string | null;
  readiness: number | null;
  tempDev: number | null;
  activity: number | null;
  steps: number | null;
  activeCal: number | null;
  activeMin: number | null;
  spo2: number | null;
  bdi: number | null;
  stressMin: number | null;
  recoveryMin: number | null;
  weightKg: number | null;
  vo2max: number | null;
  respRate: number | null;
  /** "oura", "apple", or "oura+apple" — which stores fed this day. */
  src: string;
}

export interface HealthJournalDay {
  day: string;
  H: number | null;
  M: number | null;
  E: number | null;
  S: number | null;
  C: number | null;
  CF: number | null;
  W: boolean;
  K: boolean;
}

// Windows are tabs above the board. Past ~4 months a bar per day is a hairline,
// so long windows average into weekly (or monthly) buckets — the bucket size is
// named in the header so a "day" never silently becomes a week.
type RangeKey = "week" | "month" | "6mo" | "year" | "all";
interface RangePreset {
  key: RangeKey;
  label: string;
  days: number; // Infinity = everything stored
  title: string;
}
const RANGES: RangePreset[] = [
  { key: "week", label: "Week", days: 7, title: "last 7 days" },
  { key: "month", label: "Month", days: 30, title: "last 30 days" },
  { key: "6mo", label: "6 months", days: 183, title: "last 6 months" },
  { key: "year", label: "Year", days: 365, title: "last year" },
  { key: "all", label: "Lifetime", days: Number.POSITIVE_INFINITY, title: "everything recorded" },
];
const DEFAULT_RANGE: RangeKey = "month";
// Back-compat for the first deep-link form (?range=7|30|90).
const LEGACY_RANGE: Record<string, RangeKey> = { "7": "week", "30": "month", "90": "6mo" };

type Bucket = "day" | "week" | "month";
export function bucketFor(rowCount: number): Bucket {
  if (rowCount > 730) return "month";
  if (rowCount > 120) return "week";
  return "day";
}

// ISO-ish bucket key: Monday of the week, or the 1st of the month.
export function bucketKey(day: string, bucket: Bucket): string {
  if (bucket === "day") return day;
  const d = new Date(day + "T00:00:00");
  if (bucket === "month") return `${day.slice(0, 7)}-01`;
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - dow);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const NUMERIC_KEYS = [
  "sleepScore", "sleepH", "sleepEff", "deepH", "remH", "lightH", "awakeH", "sleepHr", "hrv", "restingHr",
  "readiness", "tempDev", "activity", "steps", "activeCal", "activeMin", "spo2", "bdi", "stressMin", "recoveryMin",
  "weightKg", "vo2max", "respRate",
] as const;

// Average each numeric field over the bucket (null-aware: a week with three
// recorded nights averages those three, and a week with none stays null).
export function bucketDays(rows: HealthDay[], bucket: Bucket): HealthDay[] {
  if (bucket === "day") return rows;
  const groups = new Map<string, HealthDay[]>();
  for (const r of rows) {
    const k = bucketKey(r.day, bucket);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  return [...groups.entries()].map(([day, g]) => {
    const out = { ...g[0], day, bedtime: null, wake: null } as HealthDay & { label?: string };
    for (const k of NUMERIC_KEYS) {
      const m = mean(g.map((r) => r[k]));
      out[k] = m === null ? null : Math.round(m * 100) / 100;
    }
    out.label = `${bucket === "week" ? "Week of" : "Month of"} ${shortDay(day, true)} · ${g.length} day${g.length === 1 ? "" : "s"}`;
    return out;
  });
}

type JournalRow = { day: string; label?: string; H: number | null; M: number | null; E: number | null; S: number | null };

export function bucketJournal(rows: JournalRow[], bucket: Bucket): JournalRow[] {
  if (bucket === "day") return rows;
  const groups = new Map<string, JournalRow[]>();
  for (const r of rows) {
    const k = bucketKey(r.day, bucket);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const avg = (xs: (number | null)[]) => {
    const m = mean(xs);
    return m === null ? null : Math.round(m * 10) / 10;
  };
  return [...groups.entries()].map(([day, g]) => ({
    day,
    label: `${bucket === "week" ? "Week of" : "Month of"} ${shortDay(day, true)}`,
    H: avg(g.map((r) => r.H)),
    M: avg(g.map((r) => r.M)),
    E: avg(g.map((r) => r.E)),
    S: avg(g.map((r) => r.S)),
  }));
}

// ── Palette (Pulse tokens; hex because these feed SVG fills) ──

const C = {
  halo: "var(--halo)", // the instrument: the primary series
  ash: "var(--ash)", // a second series
  past: "color-mix(in srgb, var(--halo) 34%, transparent)", // halo at 34%: a third series, or the quiet days
  ink3: "var(--pewter)",
  grid: "color-mix(in srgb, var(--ash) 13%, transparent)", // line-1
} as const;

/** Each group's accent. */
export const GROUP_ACCENT = {
  sleep: SERIES[4],
  recovery: SERIES[5],
  activity: SERIES[2],
  body: SERIES[3],
  mind: SERIES[1],
} as const;

// Sleep stages: deep in the sleep accent, REM in its blue neighbour, light a faint weight of the accent.
const STAGE = { deep: GROUP_ACCENT.sleep, rem: SERIES[1], light: tint(GROUP_ACCENT.sleep, 40) } as const;

// A night still in progress (just after midnight the store holds today with
// ~0 h slept) is not a reading; headlines skip it so they agree with the ring.
const SLEEP_KEYS = new Set<string>(["sleepScore", "sleepH", "sleepEff", "deepH", "remH", "lightH", "awakeH", "sleepHr"]);
function settled<T extends { sleepH?: number | null }>(rows: T[], key: string): T[] {
  if (!SLEEP_KEYS.has(key)) return rows;
  return rows.filter((r) => !(typeof r.sleepH === "number" && r.sleepH < 0.5));
}

// ── Helpers ──

function shortDay(day: string, withYear = false): string {
  // A day key has no zone: fmtDayKeyParts draws it in UTC so the principal's zone never shifts the day.
  // Composed as "Jan 5, 2026" (the bucket labels the trend tests pin) from the shared day-key parts.
  const md = `${fmtDayKeyParts(day, { month: "short" })} ${fmtDayKeyParts(day, { day: "numeric" })}`;
  return withYear ? `${md}, ${fmtDayKeyParts(day, { year: "numeric" })}` : md;
}

function mean(xs: (number | null)[]): number | null {
  const v = xs.filter((x): x is number => x != null);
  if (v.length === 0) return null;
  return v.reduce((a, b) => a + b, 0) / v.length;
}

function latest<T extends object>(rows: T[], key: keyof T): { value: number; day: string; label?: string } | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const v = rows[i][key];
    if (typeof v === "number") {
      const r = rows[i] as { day: string; label?: string };
      return { value: v, day: r.day, label: r.label };
    }
  }
  return null;
}

// Headline date: the bucket label ("Week of Jun 15, 2026 · 7 days") when rows are
// buckets, else the day.
function dayLabel(x: { day: string; label?: string }): string {
  return x.label ?? shortDay(x.day);
}

function fmt(v: number | null | undefined, unit: string, digits = 0): string {
  if (v == null) return "–";
  const s = digits > 0 ? v.toFixed(digits) : Math.round(v).toLocaleString();
  return unit ? `${s}${unit}` : s;
}

function clockFromIso(iso: string | null): string {
  return fmtClock(iso, "–");
}

// Ticks: first day, last day, and roughly weekly in between. Never every day.
function tickDays(rows: { day: string }[]): string[] {
  if (rows.length <= 8) return rows.map((r) => r.day);
  // ~5–6 ticks whatever the row count: weekly for a month, fortnightly for 90
  // days, and an even split once rows are already weekly/monthly buckets.
  const step = rows.length <= 35 ? 7 : rows.length <= 100 ? 14 : Math.ceil(rows.length / 6);
  const out: string[] = [];
  for (let i = rows.length - 1; i >= 0; i -= step) out.unshift(rows[i].day);
  return out;
}

function tickLabel(day: string, bucket: Bucket): string {
  if (bucket === "month") return fmtDayKeyParts(day, { month: "short", year: "2-digit" });
  return shortDay(day);
}

// ── Tooltip ──

interface Series {
  key: string;
  label: string;
  color: string;
  unit?: string;
  digits?: number;
}

function DayTooltip({
  active,
  payload,
  label,
  series,
  extra,
}: {
  active?: boolean;
  payload?: Array<{ dataKey?: string | number; value?: unknown; payload?: Record<string, unknown> }>;
  label?: string;
  series: Series[];
  extra?: (row: Record<string, unknown>) => ReactNode;
}) {
  if (!active || !payload?.length) return null;
  const row = (payload[0]?.payload ?? {}) as Record<string, unknown>;
  return (
    <div
      className="glass-raised rounded-md px-2.5 py-2 text-[12.5px] min-w-[9rem]"
      
      data-sensitive
    >
      <div className="font-bold text-halo mb-1">
        {typeof row.label === "string" ? row.label : typeof label === "string" ? shortDay(label) : ""}
      </div>
      <div className="space-y-1">
        {series.map((s) => {
          const v = row[s.key];
          return (
            <div key={s.key} className="flex items-center gap-2">
              <span className="inline-block w-3 h-[2px] rounded" style={{ backgroundColor: s.color }} />
              <span className="font-semibold text-ash flex-1">{s.label}</span>
              <span className="font-mono tabular-nums text-halo">
                {typeof v === "number" ? fmt(v, s.unit ?? "", s.digits ?? 0) : "–"}
              </span>
            </div>
          );
        })}
        {extra ? extra(row) : null}
      </div>
    </div>
  );
}

// ── Metric card ──

type Good = "up" | "down" | "flat";

function Delta({ now, prev, good, unit, digits }: { now: number | null; prev: number | null; good: Good; unit: string; digits: number }) {
  if (now == null || prev == null) return <span className="text-[12px] font-semibold text-pewter">no prior window</span>;
  const diff = now - prev;
  const tiny = Math.abs(diff) < (digits > 0 ? 0.05 : 0.5);
  const positive = diff > 0;
  const isGood = tiny ? null : good === "flat" ? null : (good === "up") === positive;
  const color = isGood == null ? "var(--pewter)" : isGood ? "var(--ok)" : "var(--warn)";
  const Icon = tiny ? Minus : positive ? ArrowUpRight : ArrowDownRight;
  return (
    <span className="inline-flex items-center gap-1 text-[12px]" style={{ color }}>
      <Icon className="w-3 h-3" />
      <span className="font-mono tabular-nums">
        {tiny ? "±0" : `${positive ? "+" : "−"}${fmt(Math.abs(diff), unit, digits)}`}
      </span>
      <span className="font-sans font-semibold text-pewter">vs prior</span>
    </span>
  );
}

function MetricCard({
  title,
  headline,
  headlineSub,
  delta,
  children,
  legend,
  accent,
}: {
  title: string;
  headline: string;
  headlineSub?: string;
  delta?: ReactNode;
  children: ReactNode;
  legend?: Series[];
  /** The card's group colour: a line along its top and a faint wash. */
  accent?: string;
}) {
  const a = accent ?? "var(--halo)";
  return (
    <Panel variant="crystal" className="min-w-0 relative overflow-hidden"
      style={{ backgroundImage: "linear-gradient(165deg, " + tint(a, 8) + ", transparent 60%)", boxShadow: "inset 0 0 0 1px " + tint(a, 16) }}>
      <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + a + ", " + tint(a, 0) + ")" }} />
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="min-w-0">
          <div className="text-[15.5px] font-bold text-halo">{title}</div>
          <div className="flex items-baseline gap-2" data-sensitive>
            <span className="text-[34px] font-light text-halo leading-tight">{headline}</span>
            {headlineSub && <span className="font-mono text-[12px] text-pewter">{headlineSub}</span>}
          </div>
        </div>
        {legend && legend.length > 1 && (
          <div className="flex flex-wrap gap-x-3 gap-y-1 justify-end text-[12.5px] font-semibold text-ash pt-1">
            {legend.map((s) => (
              <span key={s.key} className="inline-flex items-center gap-1.5">
                <span className="inline-block w-2 h-2 rounded-[2px]" style={{ backgroundColor: s.color }} />
                {s.label}
              </span>
            ))}
          </div>
        )}
      </div>
      <div data-sensitive className="mb-1.5">{delta}</div>
      <div className="h-[120px] w-full min-w-0" data-sensitive>
        {children}
      </div>
    </Panel>
  );
}

// ── Shared axis props ──

const axisTick = { fill: C.ink3, fontSize: 11, fontFamily: "var(--mono)" } as const;

// Recharts only recognises XAxis / YAxis as DIRECT children of a chart — a
// wrapper component around them is silently ignored (no axis, no domain, no
// reserved band). So these are prop builders, spread onto the real elements.
function xAxisProps(ticks: string[]) {
  return {
    dataKey: "day",
    ticks,
    // Monthly buckets key to the 1st of the month; label those "Aug 26" style.
    tickFormatter: (d: string) => tickLabel(d, ticks.length > 2 && ticks.every((t) => t.endsWith("-01")) ? "month" : "day"),
    tick: axisTick,
    axisLine: false,
    tickLine: false,
    // Keep the first and last date and drop any tick that would touch its
    // neighbour, so a phone-width chart shows 2–3 dates instead of 5 colliding.
    interval: "preserveStartEnd" as const,
    minTickGap: 14,
    height: 18,
  };
}

function yAxisProps({ domain, unit = "", width, tickCount = 3, abs = false }: { domain?: [number | string, number | string]; unit?: string; width?: number; tickCount?: number; abs?: boolean }) {
  // Width follows the longest plausible label ("100%", "-390m", "24ms") so the
  // first character never falls off the left edge.
  const w = width ?? (unit.length >= 2 ? 44 : unit ? 40 : 34);
  return {
    domain,
    tick: axisTick,
    axisLine: false,
    tickLine: false,
    width: w,
    tickCount,
    tickFormatter: (v: number) => {
      const raw = abs ? Math.abs(v) : v;
      // Bucketed means carry decimals; an axis tick never needs more than one.
      const n = Math.abs(raw) >= 10 ? Math.round(raw) : Math.round(raw * 10) / 10;
      return unit ? `${n}${unit}` : Number(n).toLocaleString();
    },
  };
}

const grid = <CartesianGrid vertical={false} stroke={C.grid} strokeWidth={1} />;

// ── Charts ──

function LineCard({
  rows,
  prev,
  ticks,
  title,
  dataKey,
  color,
  unit = "",
  digits = 0,
  good,
  domain,
  area = false,
  label,
}: {
  rows: HealthDay[];
  prev: HealthDay[];
  ticks: string[];
  title: string;
  dataKey: keyof HealthDay;
  color: string;
  unit?: string;
  digits?: number;
  good: Good;
  domain?: [number | string, number | string];
  area?: boolean;
  label: string;
}) {
  const last = latest(settled(rows, dataKey as string), dataKey);
  const now = mean(rows.map((r) => r[dataKey] as number | null));
  const before = mean(prev.map((r) => r[dataKey] as number | null));
  const series: Series[] = [{ key: dataKey as string, label, color, unit, digits }];
  const common = { data: rows, margin: { top: 6, right: 22, left: 0, bottom: 0 } };
  return (
    <MetricCard
      title={title}
      headline={last ? fmt(last.value, unit, digits) : "–"}
      headlineSub={last ? dayLabel(last) : undefined}
      delta={<Delta now={now} prev={before} good={good} unit={unit} digits={digits} />}
      accent={color}
    >
      <ResponsiveContainer width="100%" height="100%">
        {area ? (
          <AreaChart {...common}>
            {grid}
            <XAxis {...xAxisProps(ticks)} />
            <YAxis {...yAxisProps({ domain, unit })} />
            <Tooltip content={<DayTooltip series={series} />} cursor={{ stroke: "var(--line-3)", strokeWidth: 1 }} />
            <Area
              type="monotone"
              dataKey={dataKey as string}
              stroke={color}
              strokeWidth={2}
              fill={color}
              fillOpacity={0.1}
              dot={false}
              activeDot={{ r: 4, stroke: "var(--sheet-bg)", strokeWidth: 2 }}
              isAnimationActive={false}
            />
          </AreaChart>
        ) : (
          <LineChart {...common}>
            {grid}
            <XAxis {...xAxisProps(ticks)} />
            <YAxis {...yAxisProps({ domain, unit })} />
            <Tooltip content={<DayTooltip series={series} />} cursor={{ stroke: "var(--line-3)", strokeWidth: 1 }} />
            <Line
              type="monotone"
              dataKey={dataKey as string}
              stroke={color}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4, stroke: "var(--sheet-bg)", strokeWidth: 2 }}
              isAnimationActive={false}
            />
          </LineChart>
        )}
      </ResponsiveContainer>
    </MetricCard>
  );
}

function SleepStagesCard({ rows, prev, ticks }: { rows: HealthDay[]; prev: HealthDay[]; ticks: string[] }) {
  const last = latest(settled(rows, "sleepH"), "sleepH");
  const now = mean(rows.map((r) => r.sleepH));
  const before = mean(prev.map((r) => r.sleepH));
  const series: Series[] = [
    { key: "deepH", label: "Deep", color: STAGE.deep, unit: "h", digits: 1 },
    { key: "remH", label: "REM", color: STAGE.rem, unit: "h", digits: 1 },
    { key: "lightH", label: "Light", color: STAGE.light, unit: "h", digits: 1 },
  ];
  return (
    <MetricCard
      title="Sleep hours · stages"
      headline={last ? fmt(last.value, "h", 1) : "–"}
      headlineSub={last ? dayLabel(last) : undefined}
      delta={<Delta now={now} prev={before} good="up" unit="h" digits={1} />}
      legend={series}
      accent={GROUP_ACCENT.sleep}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 6, right: 22, left: 0, bottom: 0 }} barCategoryGap="30%">
          {grid}
          <XAxis {...xAxisProps(ticks)} />
          <YAxis {...yAxisProps({ unit: "h", })} />
          <Tooltip
            content={
              <DayTooltip
                series={series}
                extra={(row) => (
                  <>
                    <div className="flex items-center gap-2 pt-1 border-t" style={{ borderColor: "var(--line-1)" }}>
                      <span className="inline-block w-3" />
                      <span className="font-semibold text-ash flex-1">Total</span>
                      <span className="font-mono tabular-nums text-halo">{fmt(row.sleepH as number | null, "h", 1)}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="inline-block w-3" />
                      <span className="font-semibold text-ash flex-1">Bed → wake</span>
                      <span className="font-mono tabular-nums text-halo">
                        {clockFromIso(row.bedtime as string | null)} → {clockFromIso(row.wake as string | null)}
                      </span>
                    </div>
                  </>
                )}
              />
            }
            cursor={{ fill: "color-mix(in srgb, var(--halo) 5%, transparent)" }}
          />
          <Bar dataKey="deepH" stackId="s" fill={STAGE.deep} stroke="var(--sheet-bg)" strokeWidth={1} maxBarSize={24} isAnimationActive={false} />
          <Bar dataKey="remH" stackId="s" fill={STAGE.rem} stroke="var(--sheet-bg)" strokeWidth={1} maxBarSize={24} isAnimationActive={false} />
          <Bar dataKey="lightH" stackId="s" fill={STAGE.light} stroke="var(--sheet-bg)" strokeWidth={1} maxBarSize={24} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </MetricCard>
  );
}

// Diverging bars around zero: positive one hue, negative another, with a
// baseline reference line. Used for temperature deviation.
function DivergingCard({
  rows,
  prev,
  ticks,
  title,
  dataKey,
  unit,
  digits,
  label,
  up,
  down,
}: {
  rows: HealthDay[];
  prev: HealthDay[];
  ticks: string[];
  title: string;
  dataKey: keyof HealthDay;
  unit: string;
  digits: number;
  label: string;
  up: string;
  down: string;
}) {
  const last = latest(rows, dataKey);
  const now = mean(rows.map((r) => (r[dataKey] == null ? null : Math.abs(r[dataKey] as number))));
  const before = mean(prev.map((r) => (r[dataKey] == null ? null : Math.abs(r[dataKey] as number))));
  const maxAbs = Math.max(0.5, ...rows.map((r) => Math.abs((r[dataKey] as number | null) ?? 0)));
  const series: Series[] = [{ key: dataKey as string, label, color: up, unit, digits }];
  return (
    <MetricCard
      title={title}
      headline={last ? `${last.value > 0 ? "+" : ""}${fmt(last.value, unit, digits)}` : "–"}
      headlineSub={last ? dayLabel(last) : undefined}
      delta={<Delta now={now} prev={before} good="down" unit={unit} digits={digits} />}
      legend={[
        { key: "up", label: "above baseline", color: up },
        { key: "down", label: "below", color: down },
      ]}
      accent={up}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 6, right: 22, left: 0, bottom: 0 }} barCategoryGap="30%">
          {grid}
          <XAxis {...xAxisProps(ticks)} />
          <YAxis {...yAxisProps({ domain: [-maxAbs, maxAbs], unit, width: 48 })} />
          <ReferenceLine y={0} stroke="var(--line-3)" />
          <Tooltip content={<DayTooltip series={series} />} cursor={{ fill: "color-mix(in srgb, var(--halo) 5%, transparent)" }} />
          <Bar dataKey={dataKey as string} maxBarSize={24} isAnimationActive={false}>
            {rows.map((r) => {
              const v = r[dataKey] as number | null;
              return <Cell key={r.day} fill={v == null ? "transparent" : v >= 0 ? up : down} />;
            })}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </MetricCard>
  );
}

// Stress minutes up, recovery minutes down — one axis, sign carries the meaning.
/** The stress and recovery axis: minutes above the line are stress and minutes below are recovery, each tick an arrow in its series colour, so the two ends never read alike. */
function StressTick({ x, y, payload }: { x?: number; y?: number; payload?: { value: number } }) {
  const v = payload?.value ?? 0;
  const color = v > 0 ? SERIES[3] : v < 0 ? GROUP_ACCENT.recovery : "var(--pewter)";
  const a = Math.abs(v);
  const n = a >= 10 ? Math.round(a) : Math.round(a * 10) / 10;
  return (
    <text x={x} y={y} dy={4} textAnchor="end" fontSize={11} fontFamily="var(--mono)" fill={color}>
      {v === 0 ? "0" : (v > 0 ? "↑" : "↓") + n + "m"}
    </text>
  );
}

function StressCard({ rows, prev, ticks }: { rows: HealthDay[]; prev: HealthDay[]; ticks: string[] }) {
  const data = rows.map((r) => ({ ...r, recoveryNeg: r.recoveryMin == null ? null : -r.recoveryMin }));
  const lastS = latest(rows, "stressMin");
  const lastR = latest(rows, "recoveryMin");
  const now = mean(rows.map((r) => r.stressMin));
  const before = mean(prev.map((r) => r.stressMin));
  const maxAbs = Math.ceil(Math.max(30, ...rows.map((r) => Math.max(r.stressMin ?? 0, r.recoveryMin ?? 0))) / 30) * 30;
  const series: Series[] = [
    { key: "stressMin", label: "Stress", color: SERIES[3], unit: "m" },
    { key: "recoveryMin", label: "Recovery", color: GROUP_ACCENT.recovery, unit: "m" },
  ];
  return (
    <MetricCard
      title="Stress vs recovery"
      headline={fmt(lastS?.value ?? null, "m")}
      headlineSub={lastS ? `stress · ${dayLabel(lastS)} · recovery ${fmt(lastR?.value ?? null, "m")}` : undefined}
      delta={<Delta now={now} prev={before} good="down" unit="m" digits={0} />}
      legend={series}
      accent={GROUP_ACCENT.recovery}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 6, right: 22, left: 0, bottom: 0 }} barCategoryGap="30%" stackOffset="sign">
          {grid}
          <XAxis {...xAxisProps(ticks)} />
          <YAxis {...yAxisProps({ domain: [-maxAbs, maxAbs], unit: "m", abs: true, width: 52 })} tick={<StressTick />} />
          <ReferenceLine y={0} stroke="var(--line-3)" />
          <Tooltip content={<DayTooltip series={series} />} cursor={{ fill: "color-mix(in srgb, var(--halo) 5%, transparent)" }} />
          <Bar dataKey="stressMin" stackId="d" fill={SERIES[3]} maxBarSize={24} radius={[2, 2, 0, 0]} isAnimationActive={false} />
          <Bar dataKey="recoveryNeg" stackId="d" fill={GROUP_ACCENT.recovery} maxBarSize={24} radius={[0, 0, 2, 2]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </MetricCard>
  );
}

function ColumnCard({
  rows,
  prev,
  ticks,
  title,
  dataKey,
  color,
  unit = "",
  label,
  good,
  marks,
}: {
  rows: HealthDay[];
  prev: HealthDay[];
  ticks: string[];
  title: string;
  dataKey: keyof HealthDay;
  color: string;
  unit?: string;
  label: string;
  good: Good;
  /** Days to mark under the axis (workout / walk logged). */
  marks?: Map<string, { W: boolean; K: boolean }>;
}) {
  const last = latest(rows, dataKey);
  const now = mean(rows.map((r) => r[dataKey] as number | null));
  const before = mean(prev.map((r) => r[dataKey] as number | null));
  const series: Series[] = [{ key: dataKey as string, label, color, unit }];
  // Unitless thousands ("10,000") need a wider axis band than scores do.
  const maxVal = Math.max(0, ...rows.map((r) => (r[dataKey] as number | null) ?? 0));
  const axisWidth = maxVal >= 1000 ? 50 : undefined;
  // With marks, a plain day is a faint weight of the colour and a logged workout or walk
  // lights its bar (workout in the colour, walk in teal), so the marked days stand out.
  const quiet = tint(color, 42);
  const walk = SERIES[5];
  const legend: Series[] | undefined = marks
    ? [
        { key: dataKey as string, label, color: quiet },
        { key: "W", label: "workout", color },
        { key: "K", label: "walk", color: walk },
      ]
    : undefined;
  return (
    <MetricCard
      title={title}
      headline={last ? fmt(last.value, unit) : "–"}
      headlineSub={last ? dayLabel(last) : undefined}
      delta={<Delta now={now} prev={before} good={good} unit={unit} digits={0} />}
      legend={legend}
      accent={color}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 6, right: 22, left: 0, bottom: 0 }} barCategoryGap="30%">
          {grid}
          <XAxis {...xAxisProps(ticks)} />
          <YAxis {...yAxisProps({ unit, width: axisWidth })} />
          <Tooltip
            content={
              <DayTooltip
                series={series}
                extra={
                  marks
                    ? (row) => {
                        const m = marks.get(String(row.day));
                        if (!m || (!m.W && !m.K)) return null;
                        return (
                          <div className="text-ash pt-1">{[m.W ? "workout" : null, m.K ? "walk" : null].filter(Boolean).join(" · ")} logged</div>
                        );
                      }
                    : undefined
                }
              />
            }
            cursor={{ fill: "color-mix(in srgb, var(--halo) 5%, transparent)" }}
          />
          <Bar dataKey={dataKey as string} maxBarSize={24} radius={[2, 2, 0, 0]} isAnimationActive={false}>
            {rows.map((r) => {
              const m = marks?.get(r.day);
              // A logged workout or walk lights that day's bar (the legend names both weights).
              const fill = marks ? (m?.W ? color : m?.K ? walk : quiet) : color;
              return <Cell key={r.day} fill={fill} />;
            })}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </MetricCard>
  );
}

// Journal dims are 1–5 ratings logged on some days only; dots, no line across
// gaps, because a line would invent continuity that was never logged.
function JournalCard({
  rows,
  ticks,
  title,
  dataKey,
  color,
}: {
  rows: Array<{ day: string } & Partial<Record<"H" | "M" | "E" | "S", number | null>>>;
  ticks: string[];
  title: string;
  dataKey: "H" | "M" | "E" | "S";
  color: string;
}) {
  const logged = rows.filter((r) => typeof r[dataKey] === "number");
  const last = logged.length ? logged[logged.length - 1] : null;
  const avg = mean(logged.map((r) => r[dataKey] ?? null));
  const series: Series[] = [{ key: dataKey, label: title, color }];
  return (
    <MetricCard
      title={title}
      headline={last ? `${last[dataKey]}/5` : "–"}
      headlineSub={last ? dayLabel(last) : "not logged in window"}
      delta={
        <span className="text-[12.5px] font-semibold text-pewter" data-sensitive>
          {logged.length} logged · avg {avg == null ? "–" : avg.toFixed(1)}
        </span>
      }
      accent={color}
    >
      {logged.length === 0 ? (
        <div data-journal-empty={dataKey} className="h-full flex flex-col items-center justify-center gap-2 rounded-md text-center"
          style={{ background: tint(color, 5), boxShadow: "inset 0 0 0 1px " + tint(color, 12) }}>
          <span className="flex gap-1" aria-hidden>
            {[1, 2, 3, 4, 5].map((i) => <span key={i} className="w-2 h-2 rounded-full" style={{ background: tint(color, 22) }} />)}
          </span>
          <span className="text-[12.5px] font-semibold text-pewter">No ratings in this window</span>
        </div>
      ) : (
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={rows} margin={{ top: 8, right: 22, left: 0, bottom: 0 }}>
          {grid}
          <XAxis {...xAxisProps(ticks)} />
          <YAxis {...yAxisProps({ domain: [1, 5], tickCount: 5, width: 22, })} />
          <Tooltip content={<DayTooltip series={series} />} cursor={{ stroke: "var(--line-3)", strokeWidth: 1 }} />
          <Line
            dataKey={dataKey}
            stroke="transparent"
            dot={{ r: 4, fill: color, stroke: "var(--sheet-bg)", strokeWidth: 2 }}
            activeDot={{ r: 5, fill: color, stroke: "var(--sheet-bg)", strokeWidth: 2 }}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
      )}
    </MetricCard>
  );
}

// ── Table twin ──

/** A trend group; each Health tab draws its own (Pulse ISA F61), the board with none named draws them all. */
export type TableGroup = "sleep" | "recovery" | "activity" | "body" | "mind";

/** The table's groups: on a phone the table shows one group at a time, so every column fits the screen. */
export const TABLE_GROUPS: Array<{ id: TableGroup; label: string }> = [
  { id: "sleep", label: "Sleep" },
  { id: "recovery", label: "Recovery" },
  { id: "activity", label: "Activity" },
  { id: "body", label: "Body" },
  { id: "mind", label: "Mind" },
];

interface TableCol {
  key: string;
  label: string;
  group: TableGroup;
  cell: (r: HealthDay, j: HealthJournalDay | undefined) => string;
}

const num = (key: keyof HealthDay, unit = "", digits = 0) => (r: HealthDay) => fmt(r[key] as number | null, unit, digits);
const rating = (key: "H" | "M" | "E" | "S") => (_r: HealthDay, j: HealthJournalDay | undefined) => String(j?.[key] ?? "–");

/** Every plotted value, in the order the wide table reads them; each column belongs to one group. */
export const TABLE_COLS: TableCol[] = [
  { key: "sleepScore", label: "Sleep", group: "sleep", cell: num("sleepScore") },
  { key: "sleepH", label: "Hours", group: "sleep", cell: num("sleepH", "h", 1) },
  { key: "deepH", label: "Deep", group: "sleep", cell: num("deepH", "h", 1) },
  { key: "remH", label: "REM", group: "sleep", cell: num("remH", "h", 1) },
  { key: "lightH", label: "Light", group: "sleep", cell: num("lightH", "h", 1) },
  { key: "sleepEff", label: "Eff", group: "sleep", cell: num("sleepEff", "%") },
  { key: "readiness", label: "Ready", group: "recovery", cell: num("readiness") },
  { key: "hrv", label: "HRV", group: "recovery", cell: num("hrv", "ms") },
  { key: "restingHr", label: "RHR", group: "recovery", cell: num("restingHr") },
  { key: "spo2", label: "SpO2", group: "recovery", cell: num("spo2", "%", 1) },
  { key: "bdi", label: "BDI", group: "body", cell: num("bdi") },
  { key: "tempDev", label: "Temp Δ", group: "recovery", cell: num("tempDev", "°", 2) },
  { key: "stressMin", label: "Stress", group: "activity", cell: num("stressMin", "m") },
  { key: "recoveryMin", label: "Recov", group: "activity", cell: num("recoveryMin", "m") },
  { key: "activity", label: "Act", group: "activity", cell: num("activity") },
  { key: "steps", label: "Steps", group: "activity", cell: num("steps") },
  { key: "activeMin", label: "Active", group: "activity", cell: num("activeMin", "m") },
  { key: "weightKg", label: "Weight", group: "body", cell: num("weightKg", "kg", 1) },
  { key: "vo2max", label: "VO2", group: "body", cell: num("vo2max", "", 1) },
  { key: "respRate", label: "Resp", group: "body", cell: num("respRate", "", 1) },
  { key: "H", label: "OVR", group: "mind", cell: rating("H") },
  { key: "M", label: "Mood", group: "mind", cell: rating("M") },
  { key: "E", label: "Enrg", group: "mind", cell: rating("E") },
  { key: "S", label: "Slp★", group: "mind", cell: rating("S") },
  { key: "WK", label: "Move", group: "mind", cell: (_r, j) => (j ? [j.W ? "W" : null, j.K ? "K" : null].filter(Boolean).join("/") || "–" : "–") },
];

/**
 * The table twin: every plotted value per day. From the md breakpoint up it is one wide table; on a phone it shows one
 * group of columns at a time, picked above it, so no column runs past the screen's edge.
 */
function TableTwin({ rows, journal, groups }: { rows: HealthDay[]; journal: Map<string, HealthJournalDay>; groups?: TableGroup[] }) {
  // The table mounts only while open: a closed <details> still holds its
  // children in the DOM, where they stack invisibly over the block below.
  const [open, setOpen] = useState(false);
  const allowed = TABLE_GROUPS.filter((g) => !groups || groups.includes(g.id));
  const [group, setGroup] = useState<TableGroup>(allowed[0]?.id ?? "sleep");
  const wide = useWide();
  const mine = TABLE_COLS.filter((c) => allowed.some((g) => g.id === c.group));
  const cols = wide ? mine : mine.filter((c) => c.group === group);
  const pad = wide ? "px-2" : "px-1.5";
  return (
    <details className="group" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-[13px] font-semibold text-ash inline-flex items-center gap-1.5 select-none hover:text-halo">
        <Table2 className="w-3.5 h-3.5" /> Table view — every plotted value per day
      </summary>
      {open && !wide && allowed.length > 1 && (
        <div data-table-groups className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label="Table columns">
          {allowed.map((g) => {
            const on = g.id === group;
            const c = GROUP_ACCENT[g.id];
            return (
              <button key={g.id} type="button" role="tab" aria-selected={on} onClick={() => setGroup(g.id)}
                className="rounded-md px-2.5 py-1 text-[13px] font-semibold cursor-pointer"
                style={{ color: on ? c : "var(--ash)", background: on ? tint(c, 14) : "transparent", boxShadow: "inset 0 0 0 1px " + (on ? tint(c, 34) : "var(--line-1)") }}>
                {g.label}
              </button>
            );
          })}
        </div>
      )}
      {open && (
      <div data-table-twin={wide ? "all" : group} className="mt-3 overflow-x-auto" data-sensitive>
        <table className="text-[12.5px] font-mono tabular-nums whitespace-nowrap min-w-full">
          <thead>
            <tr className="font-sans text-pewter border-b border-line-2">
              <th className={"text-left py-1.5 font-semibold " + pad}>Day</th>
              {cols.map((c) => (
                <th key={c.key} className={"text-right py-1.5 font-semibold " + pad}>{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...rows].reverse().map((r) => {
              const j = journal.get(r.day);
              return (
                <tr key={r.day} className="text-halo border-b border-line-1">
                  <td className={"py-1 text-left font-sans font-semibold text-ash " + pad}>{shortDay(r.day)}</td>
                  {cols.map((c) => (
                    <td key={c.key} className={"py-1 text-right " + pad}>{c.cell(r, j)}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      )}
    </details>
  );
}

// ── Board ──

// ── Phone summary: each group as a drawn line per metric, its charts one tap away ──

/** True from the md breakpoint up. Starts true so the static export hydrates with the charts, then follows the screen. */
function useWide(): boolean {
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const apply = () => setWide(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  return wide;
}

/** A window of values as a small line (a break where a day has no reading), the newest a bead; dots only for sparse ratings. */
export function Spark({ values, color, label, dots = false }: { values: (number | null)[]; color: string; label: string; dots?: boolean }) {
  const W = 96, H = 28;
  const nums = values.filter((v): v is number => v != null);
  if (nums.length === 0) return <span className="text-[12px] font-semibold text-pewter text-right">no readings</span>;
  const min = Math.min(...nums), max = Math.max(...nums);
  const span = max - min || 1;
  const x = (i: number) => (values.length > 1 ? 2 + (i / (values.length - 1)) * (W - 6) : W / 2);
  const y = (v: number) => (max === min ? H / 2 : H - 4 - ((v - min) / span) * (H - 8));
  let d = "";
  let pen = false;
  values.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    d += (pen ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1);
    pen = true;
  });
  let lastI = -1;
  for (let i = values.length - 1; i >= 0; i--) if (values[i] != null) { lastI = i; break; }
  return (
    <svg data-spark={nums.length} width={W} height={H} viewBox={"0 0 " + W + " " + H} role="img" aria-label={label} className="shrink-0 justify-self-end">
      <title>{label}</title>
      {dots
        ? values.map((v, i) => (v == null ? null : <circle key={i} cx={x(i)} cy={y(v)} r={2.6} fill={color} />))
        : <path d={d} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" strokeLinecap="round" />}
      {!dots && lastI >= 0 && <circle cx={x(lastI)} cy={y(values[lastI] as number)} r={2.8} fill={color} />}
    </svg>
  );
}

/** A rating's line under its name: how many days it was logged in the window and their average. */
function journalNote(rows: Array<{ day: string } & Partial<Record<"H" | "M" | "E" | "S", number | null>>>, key: "H" | "M" | "E" | "S"): string {
  const logged = rows.map((r) => r[key]).filter((v): v is number => typeof v === "number");
  if (logged.length === 0) return "no ratings in this window";
  return logged.length + " logged · avg " + (logged.reduce((a, b) => a + b, 0) / logged.length).toFixed(1);
}

interface SummarySpec {
  key: string;
  label: string;
  unit: string;
  digits?: number;
  good: Good;
}

/** One metric as a line: its name, the latest value in the group colour and its day, the change on the prior window, and a spark. */
function SummaryRow<T extends { day: string; label?: string }>({ rows, prev, spec, color, dots = false, note }: { rows: T[]; prev: T[]; spec: SummarySpec; color: string; dots?: boolean; note?: string }) {
  const key = spec.key as keyof T;
  const values = rows.map((r) => (typeof r[key] === "number" ? (r[key] as unknown as number) : null));
  const last = latest(settled(rows as unknown as { sleepH?: number | null }[], spec.key) as unknown as T[], key);
  const now = mean(values);
  const before = mean(prev.map((r) => (typeof r[key] === "number" ? (r[key] as unknown as number) : null)));
  const digits = spec.digits ?? 0;
  return (
    <li data-trend-row={spec.key} className="grid items-center gap-x-3 py-2 border-b border-line-1 min-w-0" style={{ gridTemplateColumns: "minmax(0,1fr) 96px" }}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-[14px] font-semibold text-bone">{spec.label}</span>
          <span className="font-mono text-[15px] font-semibold" style={{ color }} data-sensitive>{last ? fmt(last.value, spec.unit, digits) : "–"}</span>
          {last && <span className="font-mono text-[12px] text-pewter">{dayLabel(last)}</span>}
        </div>
        <div className="mt-0.5" data-sensitive>
          {note ? <span className="text-[12px] font-semibold text-pewter">{note}</span> : <Delta now={now} prev={before} good={spec.good} unit={spec.unit} digits={digits} />}
        </div>
      </div>
      <Spark values={values} color={color} dots={dots} label={spec.label + ", " + values.filter((v) => v != null).length + " readings in this window"} />
    </li>
  );
}

/**
 * A trend group. From the md breakpoint up it draws its charts as before; on a phone it draws one summary line per
 * metric (latest value, change, spark) and keeps every chart one tap away, mounted only when opened.
 */
function TrendGroup({ icon, title, note, accent, count, gridClass, summary, children }: {
  icon: typeof Moon; title: string; note?: string; accent: string; count: number; gridClass: string; summary: ReactNode; children: ReactNode;
}) {
  const wide = useWide();
  const [open, setOpen] = useState(false);
  return (
    <section data-trend-section={title}>
      <GroupHeader icon={icon} title={title} note={note} accent={accent} />
      <ul data-trend-summary={title} className="md:hidden flex flex-col mb-2">{summary}</ul>
      <button type="button" data-trend-expand={title} aria-expanded={open} onClick={() => setOpen(!open)}
        className="md:hidden inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 mb-3 text-[13px] font-semibold cursor-pointer"
        style={{ color: accent, background: tint(accent, 10), boxShadow: "inset 0 0 0 1px " + tint(accent, 26) }}>
        {open ? "Hide the charts" : "Show the " + count + " chart" + (count === 1 ? "" : "s")}
      </button>
      {(wide || open) && <div className={(open ? "grid " : "hidden md:grid ") + gridClass}>{children}</div>}
    </section>
  );
}

function GroupHeader({ icon: Icon, title, note, accent }: { icon: typeof Moon; title: string; note?: string; accent: string }) {
  const sample = useHealthSample();
  return (
    <h3 data-trend-group={title} data-accent={accent} className="relative text-[17px] font-bold text-halo mb-3 pb-2 flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
        <Icon className="w-3.5 h-3.5" strokeWidth={1.8} />
      </span>
      {title}
      {note && <span className="text-[12.5px] font-semibold text-pewter" data-sensitive>· {note}</span>}
      {sample && <SampleMark sample={sample} compact />}
      <span aria-hidden className="absolute left-0 right-0 bottom-0 h-px" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 10) + " 40%, var(--line-1))" }} />
    </h3>
  );
}

export default function TrendBoard({ days, journal, groups }: { days: HealthDay[]; journal: HealthJournalDay[]; groups?: TableGroup[] }) {
  const show = (g: TableGroup) => !groups || groups.includes(g);
  const [range, setRange] = useState<RangeKey>(DEFAULT_RANGE);

  // Deep-linkable window: /health?range=week|month|6mo|year|all (query, never a
  // hash). Read after mount so the static export hydrates against the default.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("range") ?? "";
    const key = (RANGES.find((r) => r.key === q)?.key ?? LEGACY_RANGE[q]) as RangeKey | undefined;
    if (key) setRange(key);
  }, []);

  const preset = RANGES.find((r) => r.key === range) ?? RANGES[1];

  const { rows, prev, ticks, bucket, journalRows, journalMap, marks, dailyRows } = useMemo(() => {
    const n = Number.isFinite(preset.days) ? preset.days : days.length;
    const dailyRows = days.slice(-n);
    // The prior window only exists when there is a full one before this one.
    const prev = days.length >= 2 * n ? days.slice(-2 * n, -n) : [];
    const bucket = bucketFor(dailyRows.length);
    const rows = bucketDays(dailyRows, bucket);
    const ticks = tickDays(rows);
    const journalMap = new Map(journal.map((j) => [j.day, j]));
    const journalDaily: JournalRow[] = dailyRows.map((r) => {
      const j = journalMap.get(r.day);
      return { day: r.day, H: j?.H ?? null, M: j?.M ?? null, E: j?.E ?? null, S: j?.S ?? null };
    });
    const journalRows = bucketJournal(journalDaily, bucket);
    // Workout/walk marks only make sense per day; a weekly bar just counts them.
    const marks = new Map(
      bucket === "day"
        ? dailyRows.map((r) => [r.day, { W: journalMap.get(r.day)?.W ?? false, K: journalMap.get(r.day)?.K ?? false }] as const)
        : [],
    );
    return { rows, prev, ticks, bucket, journalRows, journalMap, marks, dailyRows };
  }, [days, journal, preset]);

  if (days.length < 2) return null;

  const loggedDays = dailyRows.filter((r) => {
    const j = journalMap.get(r.day);
    return j && (j.H != null || j.M != null || j.E != null || j.S != null);
  }).length;
  const first = dailyRows[0];
  // Body metrics only come from Apple Health; the group appears once any day has one.
  const hasBody = days.some((d) => d.weightKg != null || d.vo2max != null || d.respRate != null);
  const last = dailyRows[dailyRows.length - 1];
  const bucketNote = bucket === "day" ? "" : ` · ${bucket === "week" ? "weekly" : "monthly"} averages`;

  return (
    <div className="space-y-6">
      {/* One filter row, above everything it scopes. */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="text-[17px] font-bold text-halo flex items-center gap-2">
          <Activity className="w-4 h-4 text-pewter" strokeWidth={1.6} /> Trend · {preset.title}
          <span className="text-[12.5px] font-semibold text-pewter" data-sensitive>
            · {first ? shortDay(first.day, dailyRows.length > 300) : ""} → {last ? shortDay(last.day, dailyRows.length > 300) : ""} · {dailyRows.length} days{bucketNote}
          </span>
        </div>
        <div className="inline-flex items-end gap-4 border-b border-line-1" role="tablist" aria-label="Trend window">
          {RANGES.map((r) => {
            const active = r.key === range;
            return (
              <button
                key={r.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setRange(r.key)}
                className="-mb-px pb-1 pt-0.5 font-mono text-[13px] transition-colors border-b-2"
                style={{
                  borderColor: active ? "var(--hand)" : "transparent",
                  color: active ? "var(--hand)" : "var(--ash)", fontWeight: active ? 700 : 400,
                }}
              >
                {r.label}
              </button>
            );
          })}
        </div>
      </div>

      {show("sleep") && <TrendGroup icon={Moon} title="Sleep" accent={GROUP_ACCENT.sleep} count={3} gridClass="gap-x-10 gap-y-8 grid-cols-1 md:grid-cols-2 lg:grid-cols-3"
          summary={<>
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.sleep} spec={{ key: "sleepScore", label: "Sleep score", unit: "", good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.sleep} spec={{ key: "sleepH", label: "Sleep hours", unit: "h", digits: 1, good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.sleep} spec={{ key: "sleepEff", label: "Sleep efficiency", unit: "%", good: "up" }} />
          </>}>
          <LineCard rows={rows} prev={prev} ticks={ticks} title="Sleep score" dataKey="sleepScore" color={GROUP_ACCENT.sleep} good="up" domain={[0, 100]} area label="Sleep score" />
          <SleepStagesCard rows={rows} prev={prev} ticks={ticks} />
          <LineCard rows={rows} prev={prev} ticks={ticks} title="Sleep efficiency" dataKey="sleepEff" color={GROUP_ACCENT.sleep} unit="%" good="up" domain={[50, 100]} label="Efficiency" />
        </TrendGroup>}

      {show("recovery") && <TrendGroup icon={HeartPulse} title="Recovery & vitals" accent={GROUP_ACCENT.recovery} count={6} gridClass="gap-x-10 gap-y-8 grid-cols-1 md:grid-cols-2 lg:grid-cols-3"
          summary={<>
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.recovery} spec={{ key: "readiness", label: "Readiness", unit: "", good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.recovery} spec={{ key: "hrv", label: "HRV", unit: "ms", good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.recovery} spec={{ key: "restingHr", label: "Resting heart rate", unit: "", good: "down" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.recovery} spec={{ key: "spo2", label: "Blood oxygen", unit: "%", digits: 1, good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.recovery} spec={{ key: "tempDev", label: "Body temperature Δ", unit: "°", digits: 2, good: "flat" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.recovery} spec={{ key: "stressMin", label: "Stress", unit: "m", good: "down" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.recovery} spec={{ key: "recoveryMin", label: "Recovery", unit: "m", good: "up" }} />
          </>}>
          <LineCard rows={rows} prev={prev} ticks={ticks} title="Readiness" dataKey="readiness" color={GROUP_ACCENT.recovery} good="up" domain={[0, 100]} area label="Readiness" />
          <LineCard rows={rows} prev={prev} ticks={ticks} title="HRV (night avg)" dataKey="hrv" color={GROUP_ACCENT.recovery} unit="ms" good="up" domain={["auto", "auto"]} label="HRV" />
          <LineCard rows={rows} prev={prev} ticks={ticks} title="Resting heart rate" dataKey="restingHr" color={GROUP_ACCENT.recovery} unit="" good="down" domain={["auto", "auto"]} label="Lowest HR (bpm)" />
          <LineCard rows={rows} prev={prev} ticks={ticks} title="Blood oxygen" dataKey="spo2" color={GROUP_ACCENT.recovery} unit="%" digits={1} good="up" domain={[88, 100]} label="SpO2" />
          <DivergingCard rows={rows} prev={prev} ticks={ticks} title="Body temperature Δ" dataKey="tempDev" unit="°" digits={2} label="Temp deviation" up={GROUP_ACCENT.recovery} down={SERIES[3]} />
          <StressCard rows={rows} prev={prev} ticks={ticks} />
        </TrendGroup>}

      {show("activity") && <TrendGroup icon={Footprints} title="Activity" accent={GROUP_ACCENT.activity} count={3} gridClass="gap-x-10 gap-y-8 grid-cols-1 md:grid-cols-2 lg:grid-cols-3"
          summary={<>
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.activity} spec={{ key: "activity", label: "Activity score", unit: "", good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.activity} spec={{ key: "steps", label: "Steps", unit: "", good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.activity} spec={{ key: "activeMin", label: "Active minutes", unit: "m", good: "up" }} />
          </>}>
          <LineCard rows={rows} prev={prev} ticks={ticks} title="Activity score" dataKey="activity" color={GROUP_ACCENT.activity} good="up" domain={[0, 100]} area label="Activity score" />
          <ColumnCard rows={rows} prev={prev} ticks={ticks} title="Steps" dataKey="steps" color={GROUP_ACCENT.activity} label="Steps" good="up" marks={bucket === "day" ? marks : undefined} />
          <ColumnCard rows={rows} prev={prev} ticks={ticks} title="Active minutes" dataKey="activeMin" color={GROUP_ACCENT.activity} unit="m" label="Medium + high" good="up" />
        </TrendGroup>}

      {show("body") && hasBody && (
        <TrendGroup icon={Scale} title="Body" note="Apple Health" accent={GROUP_ACCENT.body} count={3} gridClass="gap-x-10 gap-y-8 grid-cols-1 md:grid-cols-2 lg:grid-cols-3"
            summary={<>
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.body} spec={{ key: "weightKg", label: "Weight", unit: "kg", digits: 1, good: "flat" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.body} spec={{ key: "vo2max", label: "VO2 max", unit: "", digits: 1, good: "up" }} />
            <SummaryRow rows={rows} prev={prev} color={GROUP_ACCENT.body} spec={{ key: "respRate", label: "Respiratory rate", unit: "", digits: 1, good: "flat" }} />
            </>}>
            <LineCard rows={rows} prev={prev} ticks={ticks} title="Weight" dataKey="weightKg" color={GROUP_ACCENT.body} unit="kg" digits={1} good="flat" domain={["auto", "auto"]} label="Weight" />
            <LineCard rows={rows} prev={prev} ticks={ticks} title="VO2 max" dataKey="vo2max" color={GROUP_ACCENT.body} digits={1} good="up" domain={["auto", "auto"]} label="VO2 max (mL/kg/min)" />
            <LineCard rows={rows} prev={prev} ticks={ticks} title="Respiratory rate" dataKey="respRate" color={GROUP_ACCENT.body} digits={1} good="flat" domain={["auto", "auto"]} label="Breaths/min (sleep)" />
          </TrendGroup>
      )}

      {show("mind") && <TrendGroup icon={Brain} title="Mind" note={loggedDays === 0 ? "nothing logged in this window" : `${loggedDays} logged day${loggedDays === 1 ? "" : "s"}, self-rated 1–5`} accent={GROUP_ACCENT.mind} count={4} gridClass="gap-x-10 gap-y-8 grid-cols-2 lg:grid-cols-4"
          summary={<>
            <SummaryRow rows={journalRows} prev={[]} color={GROUP_ACCENT.mind} dots spec={{ key: "H", label: "Overall", unit: "/5", good: "up" }} note={journalNote(journalRows, "H")} />
            <SummaryRow rows={journalRows} prev={[]} color={GROUP_ACCENT.mind} dots spec={{ key: "M", label: "Mood", unit: "/5", good: "up" }} note={journalNote(journalRows, "M")} />
            <SummaryRow rows={journalRows} prev={[]} color={GROUP_ACCENT.mind} dots spec={{ key: "E", label: "Energy", unit: "/5", good: "up" }} note={journalNote(journalRows, "E")} />
            <SummaryRow rows={journalRows} prev={[]} color={GROUP_ACCENT.mind} dots spec={{ key: "S", label: "Sleep (self-rated)", unit: "/5", good: "up" }} note={journalNote(journalRows, "S")} />
          </>}>
          <JournalCard rows={journalRows} ticks={ticks} title="Overall" dataKey="H" color={GROUP_ACCENT.mind} />
          <JournalCard rows={journalRows} ticks={ticks} title="Mood" dataKey="M" color={GROUP_ACCENT.mind} />
          <JournalCard rows={journalRows} ticks={ticks} title="Energy" dataKey="E" color={GROUP_ACCENT.mind} />
          <JournalCard rows={journalRows} ticks={ticks} title="Sleep (self-rated)" dataKey="S" color={GROUP_ACCENT.mind} />
        </TrendGroup>}

      <TableTwin rows={rows} journal={journalMap} groups={groups} />
    </div>
  );
}
