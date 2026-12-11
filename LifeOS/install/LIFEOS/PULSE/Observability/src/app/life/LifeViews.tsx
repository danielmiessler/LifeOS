"use client";
// The views of /life (Pulse ISA, ISC-816): how life is going, the affirmation, each domain, the goals and the system
// context, each drawn as marks in theme colours with its own accent. Every view takes its data as props, so
// tests/glow-life.test.tsx renders them without a server; page.tsx is the thin reader that fetches and mounts them.
// Colours are theme variables only (HALO-13): the series palette for accents, flare and warn for alarms, the ink
// ladder for text. The Halo life-dimension tokens are steps on the grey text ladder, so accents come from SERIES.
import { useState, type ReactNode } from "react";
import { entryText, ownEntries } from "./telosEntries";
import Link from "next/link";
import {
  Activity,
  DollarSign,
  Briefcase,
  Building2,
  Target,
  Compass,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Lightbulb,
  CheckSquare,
  Square,
  Wind,
  PenLine,
  type LucideIcon,
} from "lucide-react";
import { Panel, PanelHeader, StatTile, Gauge, TickRule } from "@/components/ui/chrome";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { telosIdNumber, telosIdWords } from "@/app/telos/_v7/plain";

/** A goal or mission id as the shipped sample shows it: its number from one ("G0" → "1"), the same goal /telos calls
 *  "Goal 1" (Pulse ISA F67: no raw tokens, one story across pages). The reader's own ids draw as written. */
function idMark(id: string, sampled: boolean): string {
  return sampled ? String(telosIdNumber(id) ?? id) : id;
}

// ────────── Types (the shapes the /api/life/* and /api/user-index routes serve) ──────────

export interface HomeData {
  oneSentence: string | null;
  updated?: string | null;
  updatedBy?: string | null;
  domains?: Array<{ name: string; summary: string; body: string }>;
  current: {
    mood?: string;
    energy?: string;
    focus?: string;
    location?: string;
    last_meal?: string;
    sleep_last_night?: string;
    calendar_load?: string;
    inbox?: string;
    top_intent?: string;
  };
  topGoals?: Array<{ id: string; text: string }>;
  nextActions?: string[];
  spark?: string | null;
  sparkCount?: number;
  timelineBlockCount?: number;
}

export interface UserIndexStats {
  total_files: number;
  avg_completeness: number;
  frontmatter_coverage: number;
  by_kind: Record<string, number>;
  by_publish: Record<string, number>;
}

export interface UserIndex {
  configured?: boolean;
  reason?: string;
  files: unknown[];
  by_category: Record<string, unknown[]>;
  domains: unknown[];
  publish_feed: unknown[];
  stale_queue: unknown[];
  interview_gaps: unknown[];
  stats: UserIndexStats;
}

type Section = { heading: string; body: string };

export interface GoalsData {
  goals?: Array<{ id: string; text: string; progress?: number }>;
  mission?: Section[];
  problems?: Section[];
  status?: Section[];
  strategies?: Section[];
  challenges?: Section[];
}

export interface BusinessData {
  revenueSummary?: string;
  latestRevenueReport?: string;
  businessOverview?: Section[];
  revenueByProduct?: string;
}

export interface HealthNight {
  sleep_duration_h?: number | null;
  sleep_efficiency?: number | null;
  oura_sleep_score?: number | null;
  oura_readiness_score?: number | null;
}

export interface HealthData {
  files?: Array<{ name: string; sections: string[] }>;
  live?: {
    current?: { day?: string; last_night?: HealthNight };
    daily?: Array<{ day: string; sleep?: number | null; readiness?: number | null; steps?: number | null }>;
    days?: Array<{ day: string; hrv?: number | null; restingHr?: number | null; steps?: number | null }>;
  };
}

export interface FinancesData {
  accounts?: Section[];
  income?: { mrr_monthly?: number };
  overall?: { trend?: Array<{ month: string; income: number; outbound: number; net: number }> };
}

export interface WorkData {
  projects?: Array<{ name: string; path: string; url: string }>;
}

export interface AirMonitor {
  id: number;
  name: string;
  pm25: number | null;
  co2: number | null;
  temp: number | null;
  rh: number | null;
  aqi: number | null;
  aqiLabel: string | null;
  type: string | null;
}

export interface AirData {
  fetched_at: string | null;
  count: number;
  worst_aqi: number | null;
  worst_label: string | null;
  monitors: AirMonitor[];
  offline?: Array<{ id: number; name: string; lastSeen?: string | null }>;
  configured?: boolean;
  reason?: string;
  error?: string;
}

export interface AffirmationData {
  active: string | null;
  target?: string | null;
  started?: string | null;
  streak?: number;
  todayDone?: boolean;
  queue?: string[];
  queueCount?: number;
}

// ────────── Accents ──────────

/** Each section's accent, a series colour (series 1 is the body-text tone and 7 reads as an alarm, so neither marks a section). */
export const ACCENT = {
  now: "var(--hand)",
  affirmation: SERIES[4],
  business: SERIES[3],
  health: SERIES[2],
  work: SERIES[1],
  finances: SERIES[5],
  telos: SERIES[4],
  air: SERIES[7],
  goals: SERIES[4],
  actions: SERIES[2],
  spark: SERIES[3],
  context: SERIES[1],
} as const;

/** A Current State domain's accent by its name; a domain not listed takes one by its name. */
const DOMAIN_ACCENT: Record<string, string> = {
  health: SERIES[2],
  finances: SERIES[3],
  money: SERIES[3],
  business: SERIES[3],
  relationships: SERIES[4],
  "digital assistant": SERIES[1],
  work: SERIES[5],
  rhythms: SERIES[7],
};
const CYCLE = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];
export function domainAccent(name: string): string {
  const k = name.toLowerCase();
  if (DOMAIN_ACCENT[k]) return DOMAIN_ACCENT[k]!;
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CYCLE[h % CYCLE.length]!;
}
const cycle = (i: number) => CYCLE[((i % CYCLE.length) + CYCLE.length) % CYCLE.length]!;

const CAPTION = "text-[12.5px] font-semibold text-pewter";
const DAY = 86_400_000;

// ────────── Parsers ──────────

export function parseRatio(value?: string): number | null {
  if (!value) return null;
  const m = value.match(/(\d+(?:\.\d+)?)\s*\/\s*10/);
  if (m) return Math.round(parseFloat(m[1]!) * 10);
  const pct = value.match(/(\d+)%/);
  if (pct) return parseInt(pct[1]!, 10);
  return null;
}

export function parseMoodToScore(mood?: string): number | null {
  if (!mood) return null;
  const text = mood.toLowerCase();
  if (/\b(energized|clear|focused|great|amazing)\b/.test(text)) return 85;
  if (/\b(good|solid|fine|ok)\b/.test(text)) return 70;
  if (/\b(tired|foggy|slow)\b/.test(text)) return 45;
  if (/\b(bad|stressed|anxious|overwhelmed)\b/.test(text)) return 30;
  return 60;
}

export function parseRevenueSummary(md?: string): { total?: string; deals?: string; largest?: string; accounts?: string; avgDeal?: string; smallest?: string } {
  if (!md) return {};
  const out: Record<string, string> = {};
  for (const line of md.split("\n")) {
    const m = line.match(/\*\*([^*]+)\*\*\s*\|\s*([^|]+)\|/);
    if (m) out[m[1]!.trim().toLowerCase()] = m[2]!.trim();
  }
  const amount = (v?: string) => v?.match(/\$[\d,]+/)?.[0];
  return {
    total: out["total revenue"],
    deals: out["deals closed"],
    largest: out["largest single deal"],
    accounts: out["unique accounts"],
    avgDeal: amount(out["average deal (by line item)"]),
    smallest: amount(out["smallest single deal"]),
  };
}

export interface ProductShare { name: string; revenue: number; pct: number; deals: number }

/** The revenue-by-product table's rows: "| **Name** | $1,200 | 40.0% | 3 | …". */
export function parseRevenueByProduct(md?: string): ProductShare[] {
  if (!md) return [];
  const out: ProductShare[] = [];
  for (const line of md.split("\n")) {
    const m = line.match(/^\|\s*\*\*([^*]+)\*\*\s*\|\s*\$([\d,]+)\s*\|\s*([\d.]+)%\s*\|\s*(\d+)/);
    if (m) out.push({ name: m[1]!.trim(), revenue: parseInt(m[2]!.replace(/,/g, ""), 10), pct: parseFloat(m[3]!), deals: parseInt(m[4]!, 10) });
  }
  return out;
}

export type ProjectMark = "green" | "yellow" | "red" | "untagged";
/** A project's status mark as its name carries it (🟢 🟡 🔴), or untagged. */
export function projectMark(name: string): ProjectMark {
  if (name.includes("\u{1F7E2}")) return "green";
  if (name.includes("\u{1F7E1}")) return "yellow";
  if (name.includes("\u{1F534}")) return "red";
  return "untagged";
}
const MARK_COLOR: Record<ProjectMark, string> = { green: SERIES[2], yellow: SERIES[3], red: "var(--flare)", untagged: "var(--slate)" };

/** Whole days from an ISO date to now; null when it does not parse. */
export function daysSince(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / DAY));
}

const money = (n: number) => {
  const a = Math.abs(n), s = n < 0 ? "-" : "";
  return a >= 1000 ? s + "$" + (a >= 100_000 ? Math.round(a / 1000) : (a / 1000).toFixed(1).replace(/\.0$/, "")) + "K" : s + "$" + Math.round(a);
};

// ────────── Marks ──────────

/** A coloured section: one glass card with an accent line along its top and a faint wash of the accent. */
function Region({ name, accent, children, className, column = false, sample = null }: { name: string; accent: string; children: ReactNode; className?: string; column?: boolean; sample?: SampleTag | null }) {
  // A region drawn from the shipped sample sits in the calm-sample scope: its warn and alarm tones read as calm accents.
  return (
    <section data-region={name} data-accent={accent} {...sampledScope(sample)} className={"min-w-0 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className={"h-full relative overflow-hidden" + (column ? " flex flex-col" : "")}
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 9) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        {children}
      </Panel>
    </section>
  );
}

/** A capsule in a colour: the word in the colour on a faint wash of it. */
function Capsule({ color, children, title, wrap = false }: { color: string; children: ReactNode; title?: string; wrap?: boolean }) {
  return (
    <span
      title={title}
      className={"inline-flex items-center gap-1.5 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px] " + (wrap ? "min-w-0 max-w-full [overflow-wrap:anywhere]" : "whitespace-nowrap shrink-0")}
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}
    >
      {children}
    </span>
  );
}

/** A whole as one bar of segments, each in its colour and as wide as its share. */
function SegmentBar({ parts, label, name, height = 8 }: { parts: { key: string; label: string; value: number; color: string }[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex rounded-full overflow-hidden gap-px w-full" style={{ height, background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={p.label + " " + p.value} style={{ width: (p.value / Math.max(1, total)) * 100 + "%", background: p.color }} />
      ))}
    </div>
  );
}

/** A 0–100 share as a ring in a colour, the number inside. */
export function Ring({ pct, color, size = 52, label, display }: { pct: number | null; color: string; size?: number; label: string; display?: ReactNode }) {
  const r = size / 2 - 5, c = 2 * Math.PI * r;
  const frac = pct === null ? 0 : Math.max(0, Math.min(1, pct / 100));
  return (
    <svg data-ring={pct ?? "none"} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 20)} strokeWidth={4} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={4} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 4.5} textAnchor="middle" fontSize={size >= 56 ? 16 : 13} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">
        {display ?? (pct === null ? "–" : Math.round(pct))}
      </text>
    </svg>
  );
}

/** How old a reading is: an arc that fills over a month, warn past a week and flare past a month. */
function AgeArc({ days, label }: { days: number | null; label: string }) {
  const r = 6, c = 2 * Math.PI * r;
  const frac = days === null ? 0 : Math.min(1, days / 30);
  const color = days === null ? "var(--pewter)" : days >= 30 ? "var(--flare)" : days >= 7 ? "var(--warn)" : SERIES[2];
  return (
    <span data-age={days ?? "none"} title={label} className="inline-flex items-center gap-1 font-mono text-[12px] whitespace-nowrap" style={{ color }}>
      <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden>
        <circle cx={8} cy={8} r={r} fill="none" stroke="var(--lead)" strokeWidth={2} />
        {frac > 0 && <circle cx={8} cy={8} r={r} fill="none" stroke={color} strokeWidth={2} strokeDasharray={(c * frac).toFixed(2) + " " + c.toFixed(2)} transform="rotate(-90 8 8)" />}
      </svg>
      {days === null ? "undated" : days === 0 ? "today" : days + "d old"}
    </span>
  );
}

// ────────── How is life going ──────────

/** A 0–100 reading as a Halo gauge; a missing score draws the empty track with a dash. */
function RingMetric({ label, score, valueText }: { label: string; score: number | null; valueText?: string }) {
  return (
    <div className="flex flex-col items-center gap-0.5 min-w-0">
      <Gauge value={score} max={100} label={label} size={84} />
      {valueText && <div className="text-[12.5px] text-pewter text-center max-w-[120px] truncate" title={valueText}>{valueText}</div>}
    </div>
  );
}

/** Indoor CO₂ colour: fresh under 800 ppm, warn to 1200, flare above. */
const co2Color = (ppm: number) => (ppm < 800 ? SERIES[2] : ppm < 1200 ? "var(--warn)" : "var(--flare)");
const aqiColor = (aqi: number) => (aqi <= 50 ? SERIES[2] : aqi <= 100 ? "var(--warn)" : "var(--flare)");

// ────────── The life dial ──────────

/** A TELOS life dimension and the snapshot readings, as GET /api/telos/overview serves them. */
export interface LifeDimension { id: string; label: string; cur: number | null; ideal: number; velo?: number }
export interface LifeSnapshot { id: string; label: string; v: number | null; of: number }
export interface TelosOverview { dimensions?: LifeDimension[]; snapshot?: LifeSnapshot[] }

const DIM_ACCENT: Record<string, string> = {
  health: SERIES[2],
  finances: SERIES[3],
  money: SERIES[3],
  relationships: SERIES[4],
  creative_freedom: SERIES[5],
  "creative freedom": SERIES[5],
  freedom: SERIES[5],
};
/** A life dimension's accent: the same colour its domain row carries in How is life going. */
export const dimensionAccent = (id: string) => DIM_ACCENT[id.toLowerCase()] ?? domainAccent(id);

/**
 * How much of the ideal state the measured dimensions reach on average, as /telos reads it (its IdealDial): the mean
 * of the measured currents over the mean of their ideals. Null when nothing is measured.
 */
/**
 * A reader's own measurements only. Pulse knows when it is drawing the shipped template (the "You're looking at template
 * content" banner reads the same flag), and the template's dimensions carry sample currents: in that state none of
 * them is the reader's, so each reads as not measured and the ring never says "0%" beside "4 of 4 measured".
 */
export function ownDimensions(dims: readonly LifeDimension[], template: boolean): readonly LifeDimension[] {
  return template ? dims.map((d) => ({ ...d, cur: null })) : dims;
}

/** A count with its noun in the right number: "1 mission", "2 missions". */
export function countOf(n: number, one: string, many: string = one + "s"): string {
  return n + " " + (n === 1 ? one : many);
}

export function idealStatePct(dims: readonly LifeDimension[]): { pct: number | null; measured: number; total: number } {
  const measured = dims.filter((d): d is LifeDimension & { cur: number } => typeof d.cur === "number" && Number.isFinite(d.cur));
  if (measured.length === 0) return { pct: null, measured: 0, total: dims.length };
  const avg = measured.reduce((a, d) => a + d.cur, 0) / measured.length;
  const idealAvg = measured.reduce((a, d) => a + d.ideal, 0) / measured.length;
  return { pct: idealAvg > 0 ? Math.round((avg / idealAvg) * 100) : null, measured: measured.length, total: dims.length };
}

const DX = 240, DY = 240;
/**
 * The dial centre's stack, as baselines below the centre and font sizes: the streak above the big percentage, the caption
 * and the measured count under it. Each line's box (ascent 0.92 em, descent 0.25 em) clears the next by at least two units,
 * so the streak never sits on the percentage at any value (Pulse ISA F73).
 */
export const DIAL_CENTRE = [
  { key: "streak", y: -54, size: 12 },
  { key: "pct", y: 8, size: 58 },
  { key: "caption", y: 38, size: 13 },
  { key: "measured", y: 56, size: 12 },
] as const;
const centreY = (key: (typeof DIAL_CENTRE)[number]["key"]) => DY + DIAL_CENTRE.find((c) => c.key === key)!.y;
const dp = (r: number, phi: number, cx = DX, cy = DY): [number, number] => [cx + r * Math.sin((phi * Math.PI) / 180), cy - r * Math.cos((phi * Math.PI) / 180)];
const dArc = (r: number, a0: number, a1: number, cx = DX, cy = DY) => {
  const [x0, y0] = dp(r, a0, cx, cy), [x1, y1] = dp(r, a1, cx, cy);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
};
const clamp100 = (v: number) => Math.max(0, Math.min(100, v));

/**
 * How life is going as one drawing. The outer ring is the TELOS life dimensions, one sector each from twelve: the
 * lead track is the 0–100 scale, the band is where the dimension stands now in its colour, the white tick its ideal.
 * Inside it, mood and energy as two 270° gauges; inside those, the affirmation streak as a week of seven segments.
 * The centre reads the share of the ideal state the measured dimensions reach.
 */
export function LifeDial({ dimensions, snapshot = [], streak, week = 7 }: { dimensions: readonly LifeDimension[]; snapshot?: readonly LifeSnapshot[]; streak?: number | null; week?: number }) {
  const n = dimensions.length;
  const ideal = idealStatePct(dimensions);
  const GAP = n > 1 ? 7 : 0;
  const w = n > 0 ? (360 - GAP * n) / n : 360;
  const R1 = 176, R2 = 142, R3 = 124, R4 = 100;
  const mood = snapshot.find((s) => s.id === "mood");
  const energy = snapshot.find((s) => s.id === "energy");
  const gauges = [
    { s: mood, r: R2, color: SERIES[1], name: "Mood" },
    { s: energy, r: R3, color: SERIES[7], name: "Energy" },
  ];
  const G0 = 225, GSPAN = 270;
  const reading = (s?: LifeSnapshot) => (s && typeof s.v === "number" && s.of > 0 ? s.v + "/" + s.of : "—");
  const summary = "How life is going: " + (ideal.pct === null ? "no dimension measured yet" : ideal.pct + "% of the ideal state across " + ideal.measured + " of " + ideal.total + " measured dimensions") +
    "; " + dimensions.map((d) => d.label + " " + (d.cur === null ? "not measured" : Math.round(d.cur) + " of " + d.ideal)).join(", ") +
    "; mood " + reading(mood) + ", energy " + reading(energy) + (typeof streak === "number" ? "; affirmation streak " + streak + " of " + week + " days" : "");
  return (
    <figure data-life-dial data-ideal-pct={ideal.pct ?? "none"} className="min-w-0 m-0">
      <svg viewBox="0 0 480 480" className="block w-full h-auto" role="img" aria-label={summary}>
        <title>{summary}</title>
        {/* The lapis pool under the dial, as stacked translucent discs: the dial carries no id or url() reference at all,
            so nothing in it can defeat the DOM screenshot renderer (ISC-823). */}
        {[1, 0.86, 0.72, 0.58, 0.44, 0.3].map((k) => (
          <circle key={k} cx={DX} cy={DY} r={(R1 + 52) * k} fill={tint("var(--lapis)", 9)} />
        ))}
        <circle cx={DX} cy={DY} r={R1 + 22} fill="none" stroke="var(--line-1)" strokeWidth={1} />
        <circle cx={DX} cy={DY} r={R1 - 22} fill="none" stroke="var(--line-1)" strokeWidth={1} />

        {dimensions.map((d, i) => {
          const a0 = GAP / 2 + i * (w + GAP), a1 = a0 + w;
          const at = (v: number) => a0 + (w * clamp100(v)) / 100;
          const color = dimensionAccent(d.id);
          const cur = d.cur === null ? null : clamp100(d.cur);
          const mid = (((a0 + a1) / 2) % 360 + 360) % 360;
          // The label runs along the outside of its sector, upright on the lower half. Each glyph is its own rotated
          // text, because a textPath's href defeats the DOM screenshot renderer and blanks the page (ISC-823).
          const lower = mid > 90 && mid < 270;
          const value = cur === null ? "not measured" : Math.round(cur) + " / " + Math.round(d.ideal);
          return (
            <g key={d.id} data-dial-dim={d.id} data-cur={cur ?? "none"}>
              <title>{d.label + ": " + (cur === null ? "not measured" : Math.round(cur) + " of " + Math.round(d.ideal))}</title>
              <path d={dArc(R1, a0, a1)} fill="none" stroke="var(--lead)" strokeWidth={16} />
              {cur !== null && cur > 0 && (
                <>
                  <path d={dArc(R1, a0, Math.max(a0 + 1.2, at(cur)))} fill="none" stroke={tint(color, 22)} strokeWidth={30} />
                  <path d={dArc(R1, a0, Math.max(a0 + 1.2, at(cur)))} fill="none" stroke={color} strokeWidth={16} />
                </>
              )}
              {[0, 25, 50, 75, 100].map((v) => {
                const [x0, y0] = dp(R1 - 14, at(v)), [x1, y1] = dp(R1 - (v % 50 === 0 ? 22 : 19), at(v));
                return <line key={v} x1={x0} y1={y0} x2={x1} y2={y1} stroke="var(--halo)" strokeOpacity={v % 50 === 0 ? 0.6 : 0.3} strokeWidth={1} />;
              })}
              {(() => {
                const [x0, y0] = dp(R1 - 12, at(d.ideal)), [x1, y1] = dp(R1 + 12, at(d.ideal));
                return <line x1={x0} y1={y0} x2={x1} y2={y1} stroke="var(--halo)" strokeWidth={2.2} />;
              })()}
              <ArcLabel r={lower ? R1 + 34 : R1 + 21} mid={mid} lower={lower} label={d.label} room={w + GAP - 4}
                parts={[{ text: d.label, fill: color, weight: 700 }, { text: "  " + value, fill: cur === null ? "var(--pewter)" : "var(--halo)", weight: 400 }]} />
            </g>
          );
        })}

        {gauges.map(({ s, r, color, name }) => {
          const frac = s && typeof s.v === "number" && s.of > 0 ? Math.max(0, Math.min(1, s.v / s.of)) : null;
          return (
            <g key={name} data-dial-gauge={name.toLowerCase()} data-value={s?.v ?? "none"}>
              <title>{name + " " + reading(s)}</title>
              <path d={dArc(r, G0, G0 + GSPAN)} fill="none" stroke="var(--lead)" strokeWidth={9} strokeLinecap="round" />
              {frac !== null && frac > 0 && <path d={dArc(r, G0, G0 + GSPAN * frac)} fill="none" stroke={color} strokeWidth={9} strokeLinecap="round" />}
              {frac !== null && (() => { const [bx, by] = dp(r, G0 + GSPAN * frac); return <circle cx={bx} cy={by} r={6} fill={color} stroke="var(--abyss)" strokeWidth={2} />; })()}
            </g>
          );
        })}
        <text x={DX - 8} y={DY + 122} textAnchor="end" fontSize={14} fontWeight={700} fill={SERIES[1]}>Mood <tspan fontFamily="var(--mono)" fill="var(--halo)">{reading(mood)}</tspan></text>
        <text x={DX + 8} y={DY + 122} textAnchor="start" fontSize={14} fontWeight={700} fill={SERIES[7]}>Energy <tspan fontFamily="var(--mono)" fill="var(--halo)">{reading(energy)}</tspan></text>

        {typeof streak === "number" && (
          <g data-dial-streak={streak}>
            <title>{"Affirmation streak " + streak + " of " + week + " days"}</title>
            {Array.from({ length: week }, (_, i) => {
              const seg = 360 / week;
              const a0 = i * seg + 3, a1 = (i + 1) * seg - 3;
              return <path key={i} d={dArc(R4, a0, a1)} fill="none" stroke={i < streak ? ACCENT.affirmation : tint(ACCENT.affirmation, 22)} strokeWidth={5} strokeLinecap="round" />;
            })}
          </g>
        )}

        <text x={DX} y={centreY("pct")} textAnchor="middle" fontSize={58} fontWeight={300} fill="var(--halo)">
          {ideal.pct === null ? "—" : ideal.pct}
          {ideal.pct !== null && <tspan fontSize={24} fill="var(--ash)">%</tspan>}
        </text>
        <text x={DX} y={centreY("caption")} textAnchor="middle" fontSize={13} fill="var(--ash)">of your ideal state</text>
        <text x={DX} y={centreY("measured")} textAnchor="middle" fontSize={12} fontFamily="var(--mono)" fill="var(--pewter)">{ideal.measured === 0 ? "not measured yet" : ideal.measured + " of " + ideal.total + " measured"}</text>
        {typeof streak === "number" && (
          <text x={DX} y={centreY("streak")} textAnchor="middle" fontSize={12} fontFamily="var(--mono)" fill={ACCENT.affirmation}>streak {streak}/{week}</text>
        )}
      </svg>
    </figure>
  );
}

/**
 * Text set along a circle, one rotated glyph per character in the mono face (a fixed advance keeps the spacing true),
 * centred on the angle mid. On the lower half it runs the other way and turns over, so it reads upright.
 *
 * `room` is the arc the label may take (its sector, in degrees), so labels on neighbouring sectors never meet at any
 * length: a label too long for it steps its size down (to 11), then puts its later parts on a second line further out,
 * and a line still too long is set tighter until it fits (F73: a sample's longer dimension labels met their neighbours).
 */
function ArcLabel({ r, mid, lower, parts, label, fontSize = 14, room }: { r: number; mid: number; lower: boolean; parts: Array<{ text: string; fill: string; weight: number }>; label: string; fontSize?: number; room?: number }) {
  const lines = arcLabelLines(parts.map((p) => p.text), r, fontSize, room);
  return (
    <g data-dial-label={label} aria-hidden>
      {lines.map((line, li) => {
        const glyphs = line.parts.flatMap((pi) => [...(pi.text)].map((ch) => ({ ch, fill: parts[pi.index]!.fill, weight: parts[pi.index]!.weight })));
        // A second line goes further out: under the first on the lower half, and on the upper half the label moves out
        // above its value, so either way it reads label then value.
        const rr = r + (lower ? li : lines.length - 1 - li) * (fontSize + 2);
        const step = line.step * (r / rr);
        const span = step * glyphs.length;
        return glyphs.map((g, k) => {
          if (g.ch === " ") return null;
          const phi = lower ? mid + span / 2 - step * (k + 0.5) : mid - span / 2 + step * (k + 0.5);
          const [x, y] = dp(rr, phi);
          return (
            <text key={li + ":" + k} x={x.toFixed(2)} y={y.toFixed(2)} textAnchor="middle" fontSize={line.size} fontFamily="var(--mono)" fontWeight={g.weight} fill={g.fill}
              transform={"rotate(" + (lower ? phi - 180 : phi).toFixed(2) + " " + x.toFixed(2) + " " + y.toFixed(2) + ")"}>
              {g.ch}
            </text>
          );
        });
      })}
    </g>
  );
}

/**
 * How an arc label's parts sit in `room` degrees at radius r: one line, or the first part on one and the rest on a
 * second; each line's glyph size and its step in degrees, the step never wider than its share of the room. Pure.
 */
export function arcLabelLines(texts: readonly string[], r: number, fontSize: number, room?: number): Array<{ parts: Array<{ index: number; text: string }>; size: number; step: number }> {
  const deg = (size: number) => ((size * 0.62) / r) * (180 / Math.PI);
  const all = texts.map((text, index) => ({ index, text }));
  const len = (ps: ReadonlyArray<{ text: string }>) => ps.reduce((n, p) => n + [...p.text].length, 0);
  const fit = (ps: Array<{ index: number; text: string }>) => {
    const n = Math.max(1, len(ps));
    let size = fontSize;
    if (room !== undefined && deg(size) * n > room) size = Math.max(11, Math.floor((fontSize * room) / (deg(fontSize) * n) * 2) / 2);
    const step = room !== undefined ? Math.min(deg(size), room / n) : deg(size);
    return { parts: ps, size, step };
  };
  const one = fit(all);
  if (room === undefined || all.length < 2 || deg(one.size) * len(all) <= room) return [one];
  const rest = all.slice(1).map((p, i) => (i === 0 ? { ...p, text: p.text.trimStart() } : p));
  return [fit(all.slice(0, 1)), fit(rest)];
}

/** A whole as a ring of arcs, each in its colour and as long as its share, a number in the middle. */
export function Donut({ name, parts, size = 104, centre, sub, label }: { name: string; parts: { key: string; label: string; value: number; color: string }[]; size?: number; centre: ReactNode; sub?: string; label: string }) {
  const c = size / 2, r = size / 2 - 9;
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((s, p) => s + p.value, 0);
  const gap = shown.length > 1 ? 3 : 0;
  // The word under the number fits inside the ring: at its baseline (plus a descender) the ring's inner edge leaves a
  // chord, and a mono glyph is about 0.62 of its size wide, so a long word steps down rather than running into the ring.
  const chord = 2 * Math.sqrt(Math.max(0, (r - 6) ** 2 - 21 ** 2));
  const subSize = sub ? Math.min(10.5, Math.floor((chord / (0.62 * sub.length)) * 2) / 2) : 10.5;
  let at = 0;
  return (
    <svg data-donut={name} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={c} cy={c} r={r} fill="none" stroke="var(--lead)" strokeWidth={12} />
      {total > 0 && shown.map((p) => {
        const span = (p.value / total) * 360;
        const a0 = at + gap / 2, a1 = at + span - gap / 2;
        at += span;
        if (a1 - a0 >= 359.5) return <circle key={p.key} data-arc={p.key} cx={c} cy={c} r={r} fill="none" stroke={p.color} strokeWidth={12} />;
        return <path key={p.key} data-arc={p.key} d={dArc(r, a0, Math.max(a0 + 0.8, a1), c, c)} fill="none" stroke={p.color} strokeWidth={12}><title>{p.label + " " + p.value}</title></path>;
      })}
      <text x={c} y={sub ? c + 3 : c + 6} textAnchor="middle" fontSize={size >= 100 ? 22 : 18} fontWeight={300} fill="var(--halo)">{centre}</text>
      {sub && <text x={c} y={c + 19} textAnchor="middle" fontSize={subSize} fontFamily="var(--mono)" fill="var(--pewter)">{sub}</text>}
    </svg>
  );
}

/** One air monitor's CO₂ as a 270° gauge (400–1500 ppm), its AQI bead at the gauge's foot. */
function Co2Gauge({ m, fit = false }: { m: AirMonitor; fit?: boolean }) {
  const size = 70, c = size / 2, r = 26;
  const co2 = m.co2;
  const frac = co2 === null ? 0 : Math.max(0.03, Math.min(1, (co2 - 400) / 1100));
  const color = co2 === null ? "var(--pewter)" : co2Color(co2);
  const t = m.name + (m.aqi !== null ? " · AQI " + m.aqi : "") + (co2 !== null ? " · CO₂ " + co2 + "ppm" : "") + (m.temp !== null ? " · " + m.temp + "°C" : "");
  return (
    <div data-monitor={m.name} className="flex flex-col items-center min-w-0" title={t}>
      <svg width={fit ? undefined : size} height={fit ? undefined : size - 8} className={fit ? "w-full max-w-[70px] h-auto" : undefined} viewBox={"0 0 " + size + " " + (size - 8)} role="img" aria-label={t}>
        <path d={dArc(r, 225, 495, c, c)} fill="none" stroke="var(--lead)" strokeWidth={6} strokeLinecap="round" />
        {co2 !== null && <path d={dArc(r, 225, 225 + 270 * frac, c, c)} fill="none" stroke={color} strokeWidth={6} strokeLinecap="round" />}
        <text x={c} y={c + 3} textAnchor="middle" fontSize={14} fontFamily="var(--mono)" fill="var(--halo)">{co2 ?? "—"}</text>
        <text x={c} y={c + 15} textAnchor="middle" fontSize={9} fontFamily="var(--mono)" fill="var(--pewter)">ppm</text>
        {m.aqi !== null && <circle cx={c} cy={c + 26} r={3.5} fill={aqiColor(m.aqi)} />}
      </svg>
      <span className="text-[12px] text-ash text-center leading-tight [overflow-wrap:anywhere]">{m.name}</span>
    </div>
  );
}

export function NarrativeBanner({ home, overview, streak, now = Date.now(), failed = false, template = false, sample = null }: { home: HomeData | null; overview?: TelosOverview | null; streak?: number | null; now?: number; failed?: boolean; template?: boolean; sample?: SampleTag | null }) {
  if (!home) {
    // Still loading draws the skeleton; a read that finished without an answer says so quietly, never an endless loader.
    return (
      <Region name="state" accent={ACCENT.now}>
        {failed ? <p className="text-[14px] text-pewter">The Current State is not available right now.</p> : <div className="h-24 animate-pulse" />}
      </Region>
    );
  }
  const mood = parseMoodToScore(home.current?.mood);
  const energy = parseRatio(home.current?.energy);
  // Focus is categorical text, not a metric: render the text, never a
  // stand-in score (the ring read a constant 70 whenever any Focus line
  // existed). (public issue #2050, @lgertel)
  const focus = null;
  const hasRings = mood !== null || energy !== null || focus !== null;
  const domains = home.domains ?? [];
  const age = daysSince(home.updated, now);
  const cur = home.current ?? {};
  const facts: Array<[string, string, string]> = [];
  if (cur.focus) facts.push(["Focus", cur.focus, "var(--hand)"]);
  if (cur.location) facts.push(["Location", cur.location, SERIES[1]]);
  if (cur.sleep_last_night) facts.push(["Sleep", cur.sleep_last_night, SERIES[4]]);
  if (cur.calendar_load) facts.push(["Calendar", cur.calendar_load, SERIES[3]]);
  if (cur.last_meal) facts.push(["Meal", cur.last_meal, SERIES[2]]);
  // The dial draws TELOS's measured dimensions; with none served it still draws the Current State's domains, unmeasured.
  const dims: readonly LifeDimension[] = overview?.dimensions?.length
    ? ownDimensions(overview.dimensions, template)
    : domains.map((d) => ({ id: d.name, label: d.name, cur: null, ideal: 100 }));
  // On the shipped sample the top intent and the facts sit under the dial, filling the column the dial alone left half
  // empty beside the taller domain list (Pulse ISA F67, 1440). The reader's own state keeps them beside the domains.
  const underDial = !!sample && dims.length > 0;
  const intentLine = cur.top_intent ? (
    <p className={(underDial ? "" : "mt-4 ") + "text-[14px] text-bone"} data-sensitive>
      <span className="font-semibold" style={{ color: "var(--hand)" }}>Top intent:</span> {cur.top_intent}
    </p>
  ) : null;
  const factChips = facts.length > 0 ? (
    <div data-facts className={(underDial ? "" : "mt-3 ") + "flex flex-wrap gap-2 pt-3 border-t border-[color:var(--line-1)]"} data-sensitive>
      {facts.map(([k, v, c]) => (
        <Capsule key={k} color={c} title={k + " · " + v} wrap>
          <span aria-hidden className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: c }} />
          {/* The label never shrinks or breaks mid-word beside a long value at 390 ("Focu" / "s"); the value wraps instead. */}
          <span className="text-pewter font-medium shrink-0 whitespace-nowrap">{k}</span> <span className="min-w-0">{v}</span>
        </Capsule>
      ))}
    </div>
  ) : null;
  return (
    <Region name="state" accent={ACCENT.now} column sample={sample}>
      <PanelHeader
        title="How is life going"
        meta={home.updated ? <>as of {home.updated}{home.updatedBy ? " · via " + home.updatedBy : ""}</> : undefined}
        actions={sample || home.updated ? <>
          {sample && <SampleMark sample={sample} />}
          {home.updated && <AgeArc days={age} label={"Current State written " + home.updated + (age !== null ? ", " + age + " days ago" : "")} />}
        </> : undefined}
      />
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,470px)_minmax(0,1fr)] gap-x-6 gap-y-4 items-stretch min-w-0 flex-1">
        {dims.length > 0 && (
          <div className={"min-w-0 max-w-[480px] w-full mx-auto " + (underDial ? "self-stretch flex flex-col justify-center gap-4" : "self-center")} data-under-dial={underDial ? "" : undefined}>
            <LifeDial dimensions={dims} snapshot={overview?.snapshot ?? []} streak={streak} />
            {underDial && intentLine}
            {underDial && factChips}
          </div>
        )}
        <div className="min-w-0 flex flex-col">
          {domains.length > 1 && (
            <div className="mb-3">
              <SegmentBar
                name="domains"
                height={5}
                label={domains.length + " domains in the Current State: " + domains.map((d) => d.name).join(", ")}
                parts={domains.map((d) => ({ key: d.name, label: d.name, value: 1, color: domainAccent(d.name) }))}
              />
            </div>
          )}
          {home.oneSentence ? (
            <p className="font-sans font-light text-[26px] lg:text-[30px] leading-snug text-halo" data-sensitive>
              {home.oneSentence}
            </p>
          ) : domains.length > 0 ? (
            <div className="flex flex-col gap-2 lg:flex-1 lg:justify-between" data-sensitive>
              {domains.map((d) => {
                const color = domainAccent(d.name);
                return (
                  <div
                    key={d.name}
                    data-domain={d.name}
                    className="relative flex flex-col gap-1 min-w-0 rounded-md pl-3.5 pr-3 py-2.5 lg:py-3"
                    style={{ background: "linear-gradient(90deg, " + tint(color, 11) + ", " + tint(color, 1) + " 70%)" }}
                  >
                    <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-md" style={{ background: color }} />
                    <span className="flex items-center gap-2 text-[13px] font-bold min-w-0" style={{ color }}>
                      <span aria-hidden className="w-[7px] h-[7px] rounded-full shrink-0" style={{ background: color, boxShadow: "0 0 8px " + tint(color, 60) }} />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{d.name}</span>
                    </span>
                    {/* the answer itself: read first, so it is halo and a step larger than body rows */}
                    <p className="text-[15px] leading-snug text-halo min-w-0" title={d.body}>
                      {d.summary}
                    </p>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-[14px] text-pewter">
              No Current State written yet.
            </p>
          )}
          {!underDial && intentLine}
          {hasRings && (
            <div className="mt-4 flex items-start gap-4 sm:gap-6 flex-wrap" data-sensitive>
              <RingMetric label="Mood" score={mood} valueText={cur.mood} />
              <RingMetric label="Energy" score={energy} valueText={cur.energy} />
              <RingMetric label="Focus" score={focus} valueText={cur.focus} />
            </div>
          )}
          {!underDial && factChips}
        </div>
      </div>
    </Region>
  );
}

// ────────── Affirmation ──────────

/** The protocol runs an affirmation for one week of handwriting, then rotates. */
export const AFFIRMATION_WEEK = 7;

export function AffirmationCard({ data, now = Date.now(), sample = null, compact = false }: { data: AffirmationData | null; now?: number; sample?: SampleTag | null; compact?: boolean }) {
  if (!data?.active) return null;
  const accent = ACCENT.affirmation;
  const streak = data.streak ?? 0;
  const queue = data.queue ?? [];
  const held = daysSince(data.started, now);
  return (
    <Region name="affirmation" accent={accent} sample={sample}>
      <PanelHeader
        title="Affirmation"
        icon={PenLine}
        meta={data.started ? <>since {data.started}</> : undefined}
        actions={sample ? <SampleMark sample={sample} compact={compact} /> : undefined}
      />
      <div className="flex flex-col gap-3.5 min-w-0">
        <p className="font-sans font-light text-[22px] lg:text-[26px] leading-snug text-halo" data-sensitive>
          &ldquo;{data.active}&rdquo;
        </p>
        {data.target && <p className="text-[13px] text-ash" data-sensitive>{data.target}</p>}
        <div className="flex items-center gap-4 flex-wrap border-t border-[color:var(--line-1)] pt-3 min-w-0">
          <Ring pct={(Math.min(streak, AFFIRMATION_WEEK) / AFFIRMATION_WEEK) * 100} color={accent} size={60} display={streak} label={"streak " + streak + " of " + AFFIRMATION_WEEK + " days"} />
          <div className="flex flex-col gap-1.5 min-w-0 flex-1">
            <span className="text-[12.5px] font-semibold text-ash">streak <span className="font-mono text-pewter font-normal">{streak} days</span></span>
            <span data-week-pips={streak} className="flex gap-1" role="img" aria-label={streak + " of " + AFFIRMATION_WEEK + " days this week"}>
              {Array.from({ length: AFFIRMATION_WEEK }, (_, i) => (
                <span key={i} className="h-[8px] flex-1 max-w-[22px] rounded-[2px]" style={{ background: i < streak ? accent : "var(--lead)" }} />
              ))}
            </span>
            {held !== null && <span className="font-mono text-[12px] text-pewter">{held} days on this one</span>}
          </div>
          <Capsule color={data.todayDone ? SERIES[2] : "var(--warn)"}>
            <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: data.todayDone ? SERIES[2] : "var(--warn)" }} />
            {data.todayDone ? "today ✓" : "today open"}
          </Capsule>
        </div>
        {queue.length > 0 && (
          <div className="min-w-0" data-queue={queue.length}>
            <div className={CAPTION + " mb-1.5"}>Up next · {data.queueCount ?? queue.length} queued</div>
            <ol className="flex flex-col gap-1 min-w-0" data-sensitive>
              {queue.map((q, i) => (
                <li key={i} className="flex items-center gap-2.5 min-w-0 text-[13.5px]">
                  <span
                    className="inline-flex items-center justify-center w-5 h-5 rounded-full shrink-0 font-mono text-[11px] font-bold"
                    style={i === 0 ? { background: accent, color: "var(--abyss)" } : { color: accent, boxShadow: "inset 0 0 0 1px " + tint(accent, 45) }}
                  >
                    {i + 1}
                  </span>
                  <span className={"min-w-0 " + (i === 0 ? "text-bone font-medium" : "text-ash")}>{i === 0 ? "next: " : ""}{q}</span>
                </li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </Region>
  );
}

// ────────── Domains ──────────

/**
 * A card's Sample mark (Pulse ISA F67, ISC-1325). The card is a link, so the mark's own click (it copies the prompt) stops
 * there and never opens the card's page.
 */
function CardMark({ sample }: { sample: SampleTag }) {
  return (
    <span className="min-w-0" onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      <SampleMark sample={sample} />
    </span>
  );
}

function DomainCard({
  title, icon: Icon, href, headline, secondary, children, empty, accent, pulse = false, className, fill = false, sample = null, compactMark = false, center = false,
}: {
  title: string;
  icon: LucideIcon;
  href: string;
  headline?: string | null;
  secondary?: string | null;
  children?: ReactNode;
  empty?: string;
  accent: string;
  pulse?: boolean;
  className?: string;
  /** The drawing starts under the subtitle and grows to fill the card, so a card shorter than its row leaves no band. */
  fill?: boolean;
  /** Set while this card's source was never set up and draws the shipped sample (Pulse ISA F67). */
  sample?: SampleTag | null;
  /** The mark alone, in the card's own header: the page's one make-it-yours action already stands at the top. */
  compactMark?: boolean;
  /** With fill: the drawing sits centred in the space it fills, so a card stretched by its row keeps no empty band. */
  center?: boolean;
}) {
  return (
    <Link href={href} data-domain-card={title} {...sampledScope(sample)} className={"group h-full min-w-0 block " + (className ?? "")}>
      <div
        className={"relative h-full flex flex-col gap-2 min-w-0 rounded-lg pl-4 pr-3.5 py-3 transition-[filter] group-hover:brightness-110" + (pulse ? " pulse" : "")}
        style={{ background: "linear-gradient(140deg, " + tint(accent, 14) + ", " + tint(accent, 2) + " 70%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 26) }}
      >
        <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-lg" style={{ background: accent }} />
        <div className="flex items-center justify-between gap-3 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
              <Icon className="w-3.5 h-3.5" strokeWidth={1.8} />
            </span>
            <h2 className="text-[15px] font-bold text-halo whitespace-nowrap">{title}</h2>
            {/* The compact mark has no action of its own, so a click on it opens the card like the rest of it. */}
            {sample && compactMark && <SampleMark sample={sample} compact />}
          </div>
          <ArrowUpRight className="w-4 h-4 shrink-0 text-pewter group-hover:text-halo transition-colors" strokeWidth={1.6} />
        </div>
        {sample && !compactMark && <CardMark sample={sample} />}
        {headline ? (
          <>
            <div className="font-sans font-light text-[30px] leading-tight tabular-nums text-halo [overflow-wrap:anywhere]" data-sensitive>{headline}</div>
            {secondary && <div className="text-[13px] text-ash leading-snug" data-sensitive>{secondary}</div>}
          </>
        ) : empty ? (
          <div className="text-[13px] text-pewter py-1">{empty}</div>
        ) : null}
        {children && <div className={fill ? "flex-1 flex flex-col pt-1 min-w-0" + (center ? " justify-center" : "") : "mt-auto pt-1 min-w-0"}>{children}</div>}
      </div>
    </Link>
  );
}

/** Up to three small readouts in a row, each its label over its value in a colour on a wash of it. */
function MiniTiles({ name, tiles }: { name: string; tiles: Array<{ k: string; v: string; c: string }> }) {
  if (tiles.length === 0) return null;
  return (
    <div data-mini-tiles={name} className="mb-2.5 grid gap-2 min-w-0" style={{ gridTemplateColumns: "repeat(" + tiles.length + ", minmax(0, 1fr))" }} data-sensitive>
      {tiles.map((t) => (
        <div key={t.k} className="min-w-0 rounded-md px-2 py-1.5" style={{ background: tint(t.c, 10), boxShadow: "inset 0 0 0 1px " + tint(t.c, 24) }}>
          <div className="font-mono text-[11.5px] text-pewter whitespace-nowrap">{t.k}</div>
          <div className="font-mono text-[15px] font-semibold whitespace-nowrap" style={{ color: t.c }}>{t.v}</div>
        </div>
      ))}
    </div>
  );
}

function ProductSplit({ products }: { products: ProductShare[] }) {
  if (products.length === 0) return null;
  const parts = products.map((p, i) => ({ key: p.name, label: p.name, value: p.revenue, color: cycle(i + 1) }));
  return (
    <div className="flex items-center gap-3 min-w-0 flex-1" data-sensitive>
      <Donut name="business" parts={parts} size={92} centre={products.reduce((s, p) => s + p.deals, 0)} sub="deals"
        label={"Revenue by product: " + products.map((p) => p.name + " " + p.pct + "%").join(", ")} />
      <ul className="flex flex-col gap-0.5 min-w-0 flex-1">
        {products.map((p, i) => (
          <li key={p.name} data-product={p.name} className="grid items-baseline gap-x-2 text-[12.5px] min-w-0" style={{ gridTemplateColumns: "8px minmax(0,1fr) auto" }}>
            <span aria-hidden className="w-2 h-2 rounded-[2px] self-center" style={{ background: cycle(i + 1) }} />
            <span className="text-ash min-w-0 leading-snug">{p.name}</span>
            <span className="font-mono text-[12px] text-bone whitespace-nowrap">{p.pct}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Last night as two score rings (sleep, readiness) with hours and efficiency, over the last month of sleep scores. */
function HealthNightMarks({ live, accent }: { live?: HealthData["live"]; accent: string }) {
  const night = live?.current?.last_night;
  const daily = (live?.daily ?? []).filter((d) => typeof d.sleep === "number").slice(-30);
  const sleep = night?.oura_sleep_score ?? null, ready = night?.oura_readiness_score ?? null;
  if (sleep === null && ready === null && daily.length === 0) return null;
  const hours = typeof night?.sleep_duration_h === "number" ? night.sleep_duration_h.toFixed(1) + " h" : null;
  const eff = typeof night?.sleep_efficiency === "number" ? night.sleep_efficiency + "% efficient" : null;
  const scoreColor = (v: number) => (v >= 85 ? accent : v >= 70 ? SERIES[3] : "var(--warn)");
  const day = (live?.days ?? []).slice(-1)[0];
  const tiles: Array<{ k: string; v: string; c: string }> = [];
  if (typeof day?.steps === "number") tiles.push({ k: "steps", v: day.steps.toLocaleString("en-US"), c: SERIES[1] });
  if (typeof day?.hrv === "number") tiles.push({ k: "HRV", v: day.hrv + " ms", c: SERIES[4] });
  if (typeof day?.restingHr === "number") tiles.push({ k: "resting HR", v: day.restingHr + " bpm", c: SERIES[5] });
  return (
    <div className="flex flex-col gap-2 min-w-0 flex-1" data-health-night data-sensitive>
      <MiniTiles name="health" tiles={tiles} />
      <div className="flex items-center gap-3 flex-wrap">
        {sleep !== null && (
          <span className="flex items-center gap-1.5">
            <Ring pct={sleep} color={scoreColor(sleep)} size={50} label={"sleep score " + sleep + " last night"} />
            <span className="text-[12px] text-ash leading-tight">sleep<br />score</span>
          </span>
        )}
        {ready !== null && (
          <span className="flex items-center gap-1.5">
            <Ring pct={ready} color={scoreColor(ready)} size={50} label={"readiness " + ready + " today"} />
            <span className="text-[12px] text-ash leading-tight">readiness<br />score</span>
          </span>
        )}
      </div>
      {(hours || eff) && <div className="font-mono text-[12px] text-bone">last night · {[hours, eff].filter(Boolean).join(" · ")}</div>}
      {daily.length > 1 && (
        <div className="min-w-0 flex-1 flex flex-col">
          <div data-sleep-spark={daily.length} className="flex items-end gap-[2px] flex-1 min-h-[34px]" role="img" aria-label={"sleep score, last " + daily.length + " nights"}>
            {daily.map((d) => (
              <span key={d.day} title={d.day + " · sleep " + d.sleep} className="flex-1 min-w-[2px] rounded-t-[1px]"
                style={{ height: Math.max(8, (d.sleep as number)) + "%", background: scoreColor(d.sleep as number) }} />
            ))}
          </div>
          <div className="mt-1 font-mono text-[12px] text-pewter">sleep score · {daily.length} nights</div>
        </div>
      )}
    </div>
  );
}

function ProjectSplit({ projects }: { projects: Array<{ name: string }> }) {
  if (projects.length === 0) return null;
  const order: ProjectMark[] = ["green", "yellow", "red", "untagged"];
  const counts = order.map((k) => ({ k, names: projects.filter((p) => projectMark(p.name) === k).map((p) => p.name) })).filter((c) => c.names.length > 0);
  return (
    <div className="flex flex-col gap-2 min-w-0 flex-1">
      <div className="flex items-center gap-3 min-w-0 flex-1">
      <Donut name="work" size={92} centre={projects.length} sub="projects" label={projects.length + " projects: " + counts.map((c) => c.names.length + " " + c.k).join(", ")}
        parts={counts.map((c) => ({ key: c.k, label: c.k, value: c.names.length, color: MARK_COLOR[c.k] }))} />
      <div className="flex flex-col gap-1">
        {counts.map((c) => (
          <span key={c.k} data-project-mark={c.k} title={c.names.join(" · ")} className="inline-flex items-center gap-1.5 font-mono text-[12px] text-ash whitespace-nowrap">
            <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: MARK_COLOR[c.k] }} />
            {c.names.length} {c.k}
          </span>
        ))}
      </div>
      </div>
      <div className="flex flex-wrap gap-1 mt-0.5" data-project-tags={projects.length}>
        {projects.slice(0, PROJECT_TAGS).map((p) => {
          const c = MARK_COLOR[projectMark(p.name)];
          return (
            <span key={p.name} title={p.name} className="text-[12px] leading-[18px] px-1.5 rounded-sm whitespace-nowrap text-bone" style={{ background: tint(c, 16), boxShadow: "inset 0 0 0 1px " + tint(c, 30) }}>
              {projectShortName(p.name)}
            </span>
          );
        })}
        {projects.length > PROJECT_TAGS && (
          <span title={projects.slice(PROJECT_TAGS).map((p) => p.name).join(" · ")} className="font-mono text-[12px] leading-[18px] px-1 text-pewter whitespace-nowrap">+{projects.length - PROJECT_TAGS} more</span>
        )}
      </div>
    </div>
  );
}

/** How many project names the Work card names before "+N more". */
const PROJECT_TAGS = 9;
/** A project's name without its status mark and the words after it ("Example 🟢 LIVE" → "Example"). */
export function projectShortName(name: string): string {
  return name.split(/\s*[\u{1F7E2}\u{1F7E1}\u{1F534}]/u)[0]!.trim() || name;
}

function NetBars({ trend, mrr, accent }: { trend: Array<{ month: string; income: number; outbound: number; net: number }>; mrr?: number; accent: string }) {
  if (trend.length === 0 && mrr === undefined) return null;
  const max = Math.max(1, ...trend.map((t) => Math.abs(t.net)));
  const last = trend[trend.length - 1];
  return (
    <div className="min-w-0 flex-1 flex flex-col" data-sensitive>
      {last && (
        <div data-net-latest={last.month} className="mb-2 min-w-0">
        <div className="mb-1 font-mono text-[12px] text-pewter">latest month · {last.month}</div>
        <div className="grid grid-cols-3 gap-2 min-w-0">
          {([["in", last.income, accent], ["out", last.outbound, "var(--warn)"], ["net", last.net, last.net < 0 ? "var(--flare)" : accent]] as const).map(([k, v, c]) => (
            <div key={k} className="min-w-0 rounded-md px-2 py-1.5" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
              <div className="font-mono text-[11.5px] text-pewter">{k}</div>
              <div className="font-mono text-[15px] font-semibold" style={{ color: c }}>{money(v)}</div>
            </div>
          ))}
        </div>
        </div>
      )}
      {trend.length > 0 && (
        <div data-net-bars={trend.length} className="flex items-center gap-[3px] flex-1 min-h-[88px]" role="img" aria-label={"net by month, last " + trend.length}>
          {trend.map((t) => {
            const h = (Math.abs(t.net) / max) * 50;
            const neg = t.net < 0;
            return (
              <span key={t.month} className="relative flex-1 h-full min-w-[3px]" title={t.month + " net " + money(t.net) + " (in " + money(t.income) + " · out " + money(t.outbound) + ")"}>
                <span aria-hidden className="absolute left-0 right-0 top-1/2 h-px" style={{ background: "var(--line-1)" }} />
                <span className="absolute left-0 right-0 rounded-[1px]" style={neg ? { top: "50%", height: h + "%", background: "var(--flare)" } : { bottom: "50%", height: h + "%", background: accent }} />
              </span>
            );
          })}
        </div>
      )}
      <div className="mt-1 flex flex-wrap justify-between gap-x-3 font-mono text-[12px] text-pewter">
        {trend.length > 0 && <span>net by month · {trend.length} mo</span>}
        {typeof mrr === "number" && <span className="text-bone">{money(mrr)} MRR</span>}
      </div>
    </div>
  );
}

function GoalChips({ goals, top, sampled = false }: { goals: Array<{ id: string; text: string }>; top: Set<string>; sampled?: boolean }) {
  if (goals.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1" data-goal-chips={goals.length}>
      {goals.map((g, i) => {
        const c = cycle(i);
        const lit = top.has(g.id);
        return (
          <span key={g.id} data-goal-chip={g.id} title={(lit ? "top goal · " : "") + (sampled ? telosIdWords(g.id) : g.id) + ": " + g.text}
            className="font-mono text-[12px] leading-[18px] px-1.5 rounded-sm font-semibold"
            style={lit ? { background: c, color: "var(--abyss)" } : { color: c, background: tint(c, 14), boxShadow: "inset 0 0 0 1px " + tint(c, 30) }}>
            {idMark(g.id, sampled)}
          </span>
        );
      })}
    </div>
  );
}

/**
 * A goal's headline: its text up to the first whole-phrase break (a colon, an opening parenthesis, a semicolon or a
 * dash), so a long goal ends on a phrase, never mid-word. The whole goal is on /telos, one click away.
 */
export function goalHeadline(text: string): string {
  const m = text.match(/^(.{12,}?)(?::\s|\s\(|;\s|\s—\s)/);
  return m ? m[1]!.trim() : text;
}

/** The top goals Current State names, each by its headline; the full text is in the title and on /telos. */
function TopGoalRows({ goals, sampled = false }: { goals: Array<{ id: string; text: string }>; sampled?: boolean }) {
  if (goals.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 mb-2.5 min-w-0" data-top-goals={goals.length} data-sensitive>
      {goals.map((g) => (
        <li key={g.id} className="grid items-baseline gap-x-2 min-w-0 text-[13px]" style={{ gridTemplateColumns: "30px minmax(0,1fr)" }}>
          <span className="font-mono text-[12px] font-bold" style={{ color: "var(--hand)" }}>{idMark(g.id, sampled)}</span>
          <span className="text-bone leading-snug min-w-0" title={(sampled ? telosIdWords(g.id) : g.id) + ": " + g.text}>{goalHeadline(g.text)}</span>
        </li>
      ))}
    </ul>
  );
}

/** TELOS's entries by kind: a donut of the counts with each kind and its number beside it. */
function TelosSplit({ rows }: { rows: Array<{ label: string; value: number; color: string }> }) {
  const total = rows.reduce((s, r) => s + r.value, 0);
  return (
    <div className="flex items-center gap-3 min-w-0">
      <Donut name="telos" size={108} centre={total} sub="entries" label={"TELOS entries: " + rows.map((r) => r.label + " " + r.value).join(", ")}
        parts={rows.map((r) => ({ key: r.label, label: r.label, value: r.value, color: r.color }))} />
      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-0.5 min-w-0 flex-1" data-telos-kinds={rows.length}>
        {rows.map((r) => (
          <li key={r.label} className="grid items-baseline gap-x-1.5 min-w-0 text-[12.5px]" style={{ gridTemplateColumns: "8px minmax(0,1fr) auto" }}>
            <span aria-hidden className="w-2 h-2 rounded-[2px] self-center" style={{ background: r.value > 0 ? r.color : "var(--lead)" }} />
            <span className="text-ash whitespace-nowrap">{r.label}</span>
            <span className="font-mono text-[12px]" style={{ color: r.value > 0 ? "var(--halo)" : "var(--pewter)" }}>{r.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function MonitorRows({ monitors, offline, even = false }: { monitors: AirMonitor[]; offline: Array<{ name: string; lastSeen?: string | null }>; even?: boolean }) {
  if (monitors.length === 0 && offline.length === 0) return null;
  // The shipped sample's five gauges share one row at every width, each scaling down to fit a phone, so none is left alone
  // on a second line (Pulse ISA F67, 390). The reader's own monitors wrap as before.
  const row = even && monitors.length <= 5;
  return (
    <div className="flex flex-col gap-1.5 min-w-0" data-monitors={monitors.length}>
      <div className={row ? "grid gap-x-1.5 gap-y-2" : "flex flex-wrap justify-around gap-x-2 gap-y-2"} data-monitor-row={row ? monitors.length : undefined}
        style={row ? { gridTemplateColumns: "repeat(" + monitors.length + ", minmax(0, 1fr))" } : undefined}>
        {monitors.map((m) => <Co2Gauge key={m.id} m={m} fit={row} />)}
      </div>
      {offline.map((m) => (
        <div key={m.name} data-monitor-offline={m.name} className="flex items-center gap-2 min-w-0 font-mono text-[12px] text-pewter">
          <span aria-hidden className="w-2 h-2 rounded-full shrink-0" style={{ boxShadow: "inset 0 0 0 1.5px var(--pewter)" }} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{m.name} offline{m.lastSeen ? " since " + m.lastSeen.slice(0, 10) : ""}</span>
        </div>
      ))}
    </div>
  );
}

/** The domain cards whose source was never set up and draws the shipped sample, by card (Pulse ISA F67). */
export type DomainSamples = Partial<Record<"business" | "health" | "work" | "finances" | "goals" | "air", SampleTag | null>>;

export function DomainGrid({
  business, health, finances, work, goals, air, home, template = false, samples = {}, lead = null,
}: {
  business: BusinessData | null;
  health: HealthData | null;
  finances: FinancesData | null;
  work: WorkData | null;
  goals: GoalsData | null;
  air: AirData | null;
  home?: HomeData | null;
  /** The shipped template is on screen: its sample sources, accounts and projects are not the reader's own and are not counted. */
  template?: boolean;
  /** Cards drawn from the shipped sample, each marked as such. */
  samples?: DomainSamples;
  /** The source whose make-it-yours action stands at the top of the page. While one does, every sampled card here carries
   *  the mark alone in its header: the page asks the reader to make it theirs once, not beside every card (Pulse ISA F67). */
  lead?: string | null;
}) {
  const compact = (s: SampleTag | null | undefined) => !!s && !!lead;
  const rev = parseRevenueSummary(business?.revenueSummary);
  const products = parseRevenueByProduct(business?.revenueByProduct);
  const healthFiles = template ? [] : health?.files ?? [];
  const healthFileCount = healthFiles.length;
  const accountCount = template ? 0 : finances?.accounts?.length ?? 0;
  const projects = template ? [] : work?.projects ?? [];
  const projectCount = projects.length;
  const goalList = goals?.goals ?? [];
  const goalCount = goalList.length;
  const airMonitorCount = air?.count ?? 0;
  const worstAqi = air?.worst_aqi ?? null;
  const indoorCo2 = air?.monitors
    ?.filter((m) => m.type !== "outdoor")
    ?.reduce((max, m) => (m.co2 !== null && (max === null || m.co2 > max) ? m.co2 : max), null as number | null)
    ?? null;
  const airHeadline = worstAqi !== null ? "AQI " + worstAqi : null;
  const airSecondary = airMonitorCount > 0
    ? airMonitorCount + " monitors" + (air?.worst_label ? " · " + air.worst_label : "") + (indoorCo2 !== null ? " · indoor CO₂ " + indoorCo2 + "ppm" : "")
    : null;
  const top = new Set((home?.topGoals ?? []).map((g) => g.id));
  const missions = ownEntries(goals?.mission);
  const problems = ownEntries(goals?.problems);
  const telosRows = [
    { label: "Missions", value: missions.length, color: ACCENT.telos },
    { label: "Goals", value: goalCount, color: SERIES[1] },
    { label: "Problems", value: problems.length, color: "var(--warn)" },
    { label: "Strategies", value: ownEntries(goals?.strategies).length, color: SERIES[2] },
    { label: "Challenges", value: ownEntries(goals?.challenges).length, color: SERIES[3] },
    { label: "Status", value: goals?.status?.length ?? 0, color: SERIES[5] },
  ];

  return (
    <section data-region="domains" className="min-w-0">
      <PanelHeader title="Domains" meta="7 areas · each opens its page" className="mb-4" />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-12 items-stretch">
        <DomainCard fill title="Business" icon={Building2} href="/business" accent={ACCENT.business} className="lg:col-span-3" sample={samples.business} compactMark={compact(samples.business)}
          headline={rev.total || null}
          secondary={rev.deals ? rev.deals + " deals · largest " + (rev.largest ?? "—") : null}
          empty={!rev.total ? "No revenue figures yet" : undefined}
        >
          <MiniTiles name="business" tiles={[
            ...(rev.accounts ? [{ k: "accounts", v: rev.accounts, c: ACCENT.business }] : []),
            ...(rev.avgDeal ? [{ k: "avg deal", v: rev.avgDeal, c: SERIES[2] }] : []),
            ...(rev.smallest ? [{ k: "smallest", v: rev.smallest, c: SERIES[4] }] : []),
          ]} />
          <ProductSplit products={products} />
        </DomainCard>
        <DomainCard fill title="Health" icon={Activity} href="/health" accent={ACCENT.health} className="lg:col-span-3" sample={samples.health} compactMark={compact(samples.health)}
          headline={healthFileCount > 0 ? healthFileCount + " sources" : null}
          secondary={healthFileCount > 0 ? "Labs, fitness, nutrition tracked" : null}
          empty={healthFileCount === 0 ? "No health records yet" : undefined}
        >
          <HealthNightMarks live={template ? undefined : health?.live} accent={ACCENT.health} />
        </DomainCard>
        <DomainCard fill title="Work" icon={Briefcase} href="/work" accent={ACCENT.work} className="lg:col-span-3" sample={samples.work} compactMark={compact(samples.work)}
          pulse={projectCount > 0}
          headline={projectCount > 0 ? projectCount + " active" : null}
          secondary={projectCount > 0 ? "Projects in flight" : null}
          empty={projectCount === 0 ? "No active projects tracked" : undefined}
        >
          <ProjectSplit projects={projects} />
        </DomainCard>
        <DomainCard fill title="Finances" icon={DollarSign} href="/finances" accent={ACCENT.finances} className="lg:col-span-3" sample={samples.finances} compactMark={compact(samples.finances)}
          headline={accountCount > 0 ? accountCount + " accounts" : null}
          secondary={accountCount > 0 ? "Tracked accounts & categories" : null}
          empty={accountCount === 0 ? "No accounts tracked yet" : undefined}
        >
          <NetBars trend={template ? [] : finances?.overall?.trend ?? []} mrr={template ? undefined : finances?.income?.mrr_monthly} accent={ACCENT.finances} />
        </DomainCard>
        <DomainCard fill center title="Telos Goals" icon={Target} href="/telos" accent={ACCENT.goals} className="lg:col-span-4" sample={samples.goals} compactMark={compact(samples.goals)}
          headline={goalCount > 0 ? goalCount + " active" : null}
          secondary={missions[0] ? entryText(missions[0]).slice(0, 80) : "Telos mission & goals"}
          empty={goalCount === 0 ? "No goals set yet" : undefined}
        >
          <TopGoalRows goals={home?.topGoals ?? []} sampled={!!samples.goals} />
          <GoalChips goals={goalList} top={top} sampled={!!samples.goals} />
          {top.size > 0 && <div className="mt-1.5 font-mono text-[12px] text-pewter">{top.size} top goals lit</div>}
        </DomainCard>
        <DomainCard title="Telos" icon={Compass} href="/telos" accent={SERIES[7]} className="lg:col-span-4" sample={samples.goals} compactMark={compact(samples.goals)}
          headline={missions.length > 0 ? countOf(missions.length, "mission") : null}
          secondary={problems.length ? countOf(problems.length, "problem") + " · " + (goals?.status?.length ?? 0) + " status entries" : null}
          empty={missions.length === 0 && problems.length === 0 ? "No mission yet" : undefined}
        >
          {missions.length > 0 && (
            <ul className="flex flex-col gap-1 mb-3 min-w-0" data-missions={missions.length} data-sensitive>
              {missions.map((m, i) => (
                <li key={i} className="grid items-baseline gap-x-2 min-w-0 text-[13px]" style={{ gridTemplateColumns: "30px minmax(0,1fr)" }}>
                  <span className="font-mono text-[12px] font-bold" style={{ color: ACCENT.telos }}>{samples.goals ? i + 1 : "M" + i}</span>
                  <span className="text-bone leading-snug min-w-0">{entryText(m)}</span>
                </li>
              ))}
            </ul>
          )}
          <TelosSplit rows={telosRows} />
        </DomainCard>
        <DomainCard fill center title="Air Quality" icon={Wind} href="/air" accent={ACCENT.air} className="sm:col-span-2 lg:col-span-4" sample={samples.air} compactMark={compact(samples.air)}
          headline={airHeadline}
          secondary={airSecondary}
          empty={airMonitorCount === 0 ? "No air readings yet" : undefined}
        >
          <MonitorRows monitors={air?.monitors ?? []} offline={air?.offline ?? []} even={!!samples.air} />
        </DomainCard>
      </div>
    </section>
  );
}

// ────────── Header stats ──────────

/** The key life numbers for the page's title band, each a coloured bead and a mono reading, like /work's header. */
export function LifeHeaderStats({ overview, goals, affirmation, air, health, template = false }: {
  overview?: TelosOverview | null; goals?: GoalsData | null; affirmation?: AffirmationData | null; air?: AirData | null; health?: HealthData | null; template?: boolean;
}) {
  const ideal = idealStatePct(ownDimensions(overview?.dimensions ?? [], template));
  const snap = (id: string) => overview?.snapshot?.find((s) => s.id === id);
  const mood = snap("mood"), energy = snap("energy");
  const sleep = health?.live?.current?.last_night?.oura_sleep_score ?? null;
  const stats: Array<{ k: string; v: string; c: string }> = [];
  if (ideal.pct !== null) stats.push({ k: "ideal", v: ideal.pct + "%", c: "var(--hand)" });
  if (mood && typeof mood.v === "number") stats.push({ k: "mood", v: mood.v + "/" + mood.of, c: SERIES[1] });
  if (energy && typeof energy.v === "number") stats.push({ k: "energy", v: energy.v + "/" + energy.of, c: SERIES[7] });
  if (sleep !== null) stats.push({ k: "sleep", v: String(sleep), c: ACCENT.health });
  if (goals?.goals?.length) stats.push({ k: "goals", v: String(goals.goals.length), c: ACCENT.goals });
  if (affirmation?.active) stats.push({ k: "streak", v: (affirmation.streak ?? 0) + "/" + AFFIRMATION_WEEK, c: ACCENT.affirmation });
  if (typeof air?.worst_aqi === "number") stats.push({ k: "AQI", v: String(air.worst_aqi), c: ACCENT.air });
  if (stats.length === 0) return null;
  return (
    <div data-header-stats={stats.length} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[12.5px]" data-sensitive>
      {stats.map((s) => (
        <span key={s.k} data-header-stat={s.k} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: s.c, boxShadow: "0 0 6px " + tint(s.c, 60) }} />
          <span className="text-pewter">{s.k}</span>
          <span className="text-halo font-semibold">{s.v}</span>
        </span>
      ))}
    </div>
  );
}

// ────────── Goals, actions, spark ──────────

export function ActiveGoals({ goals, home, sample = null, compact = false }: { goals: GoalsData | null; home?: HomeData | null; sample?: SampleTag | null; compact?: boolean }) {
  const items = goals?.goals?.slice(0, 8) ?? [];
  if (items.length === 0) return null;
  const tracked = items.filter((g) => typeof g.progress === "number");
  const top = new Set((home?.topGoals ?? []).map((g) => g.id));
  const total = goals?.goals?.length ?? items.length;
  return (
    <Region name="goals" accent={ACCENT.goals} sample={sample}>
      <PanelHeader
        title="Active Goals"
        icon={Target}
        meta={total + " active" + (top.size > 0 ? " · " + top.size + " top" : "")}
        actions={<>{sample && <SampleMark sample={sample} compact={compact} />}<Link href="/telos" className="text-[12.5px] text-pewter hover:text-halo">see all →</Link></>}
      />
      {/* The tick scale stands for the reader's own goals; on the shipped sample each row's bar already says it. */}
      {tracked.length > 0 && !sample && (
        <TickRule
          total={tracked.length}
          heights={tracked.map((g) => Math.max(0, Math.min(1, (g.progress as number) / 100)))}
          label={tracked.length + " goals with progress"}
          className="!mt-0"
        />
      )}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-1.5 lg:gap-x-3" data-sensitive>
        {items.map((g, i) => {
          const c = cycle(i);
          const isTop = top.has(g.id);
          return (
            <div
              key={g.id}
              data-goal={g.id}
              className="relative grid grid-cols-[38px_minmax(0,1fr)] sm:grid-cols-[38px_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 min-h-[40px] min-w-0 rounded-md pl-2 pr-2.5 py-2"
              style={{ background: "linear-gradient(90deg, " + tint(c, isTop ? 13 : 7) + ", transparent 75%)" }}
            >
              <span
                className="inline-flex items-center justify-center h-6 rounded-md font-mono text-[12px] font-bold"
                style={isTop ? { background: c, color: "var(--abyss)" } : { color: c, background: tint(c, 14), boxShadow: "inset 0 0 0 1px " + tint(c, 35) }}
              >
                {idMark(g.id, !!sample)}
              </span>
              <span data-goal-title className={"text-[14px] leading-snug min-w-0 [overflow-wrap:anywhere] " + (isTop ? "font-semibold text-halo" : "font-medium text-bone")}>{g.text}</span>
              {/* Hand-set "- Progress: N%" renders as a bar (public PR #1929, @hjbrandt) */}
              {typeof g.progress === "number" ? (
                <div className="col-start-2 sm:col-start-auto flex items-center gap-2 shrink-0">
                  <div className="w-16 sm:w-24 h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                    <div className="h-full rounded-full" style={{ width: g.progress + "%", background: c }} />
                  </div>
                  <span className="font-mono text-[12.5px] text-halo w-10 text-right">{g.progress}%</span>
                </div>
              ) : (
                <span className="col-start-2 sm:col-start-auto flex items-center gap-1.5 shrink-0">
                  {isTop && <Capsule color="var(--hand)">top</Capsule>}
                  <Capsule color={c}>
                    <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: c }} />
                    active
                  </Capsule>
                </span>
              )}
            </div>
          );
        })}
      </div>
    </Region>
  );
}

/** The Current State's next actions; with none, the panel does not draw and the layout closes up (ISC-825). */
export function NextActions({ home, sample = null, compact = false }: { home: HomeData | null; sample?: SampleTag | null; compact?: boolean }) {
  const actions = home?.nextActions ?? [];
  const accent = ACCENT.actions;
  if (actions.length === 0) return null;
  return (
    <Region name="actions" accent={accent} sample={sample}>
      <PanelHeader title="Next Actions" icon={CheckSquare} meta={actions.length + " open"} actions={sample ? <SampleMark sample={sample} compact={compact} /> : undefined} />
      <ul className="flex flex-col gap-1.5 text-bone" data-sensitive>
          {actions.slice(0, 6).map((a, i) => (
            <li key={i} className="flex items-start gap-2.5 text-[14.5px] leading-snug">
              <Square className="w-3.5 h-3.5 mt-[3px] shrink-0" style={{ color: accent }} strokeWidth={1.8} />
              <span className="min-w-0">{a}</span>
            </li>
          ))}
        </ul>
    </Region>
  );
}

/** A spark from the deck; with none drawn, the panel does not draw (ISC-825). */
export function SparkPanel({ home, sample = null, compact = false }: { home: HomeData | null; sample?: SampleTag | null; compact?: boolean }) {
  const spark = home?.spark;
  const accent = ACCENT.spark;
  if (!spark) return null;
  return (
    <Region name="spark" accent={accent} column sample={sample}>
      <PanelHeader title="Spark" icon={Lightbulb} meta={typeof home?.sparkCount === "number" ? home.sparkCount + " in the deck" : undefined} actions={sample ? <SampleMark sample={sample} compact={compact} /> : undefined} />
      {/* The one spark sits centred in the panel, so beside a longer Next Actions list it leaves no empty band. */}
      <div className="flex-1 flex flex-col justify-center min-w-0">
        <p className="font-sans font-light text-[19px] leading-relaxed text-halo" style={{ borderLeft: "2px solid " + accent, paddingLeft: 12 }}>{spark}</p>
        {sample && <SparkDeck count={home?.sparkCount ?? null} accent={accent} />}
      </div>
    </Region>
  );
}

/**
 * The deck a spark is drawn from, as a row of cards with the drawn one lit, under the shipped sample's spark (Pulse ISA
 * F67): the panel shows what it holds instead of one line over an empty band. Only the deck's size is drawn; no idea in
 * it is invented beyond the one the sample names.
 */
export function SparkDeck({ count, accent }: { count: number | null; accent: string }) {
  if (typeof count !== "number" || count < 2) return null;
  const shown = Math.min(count, 12);
  return (
    <div data-spark-deck={count} className="mt-5 flex flex-col gap-2 min-w-0">
      <div className="flex items-end gap-1.5 min-w-0" role="img" aria-label={"1 of " + count + " ideas in the deck drawn"}>
        {Array.from({ length: shown }, (_, i) => (
          <span key={i} className="block rounded-[3px] shrink min-w-0"
            style={i === 0
              ? { width: 22, height: 30, background: tint(accent, 70), boxShadow: "0 0 10px " + tint(accent, 45) }
              : { width: 16, height: 24, background: tint(accent, 12), boxShadow: "inset 0 0 0 1px " + tint(accent, 32) }} />
        ))}
      </div>
      <span className="font-mono text-[12px] text-pewter">drawn from {count} ideas in the deck</span>
    </div>
  );
}

// ────────── System context ──────────

const CATEGORIES = ["identity", "voice", "mind", "taste", "shape", "ops", "domain"] as const;

export function SystemContextDrawer({ index, defaultOpen = false, template = false, sample = null, compact = false }: { index: UserIndex | null; defaultOpen?: boolean; template?: boolean; sample?: SampleTag | null; compact?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  if (!index?.stats) return null;
  // The files, gaps and stale counts of the shipped template are not the reader's: say what this card will hold, count
  // nothing. The shipped sample index is drawn instead, under its mark (Pulse ISA F67).
  if (template && !sample) {
    return (
      <Region name="context" accent={ACCENT.context}>
        <span className="text-[17px] font-bold text-halo">System Context</span>
        <p data-context-template className="mt-1.5 text-[13.5px] leading-snug text-ash">
          This fills in as you add your own files. The template's sample files are not counted here.
        </p>
      </Region>
    );
  }
  const byCat = index.by_category;
  const daemonCount = (index.stats.by_publish.daemon || 0) + (index.stats.by_publish["daemon-summary"] || 0);
  const accent = ACCENT.context;
  const cats = Object.entries(byCat).map(([k, v]) => ({ k, n: v.length })).filter((c) => c.n > 0).sort((a, b) => b.n - a.n);
  const catColor = (k: string, i: number) => (k === "unknown" ? "var(--slate)" : cycle(i + 1));

  return (
    <Region name="context" accent={accent} sample={sample}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full flex flex-wrap items-center justify-between gap-2 text-left pb-2 cursor-pointer min-w-0"
      >
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
          <span className="self-center">{open ? <ChevronDown className="w-4 h-4 text-pewter" /> : <ChevronRight className="w-4 h-4 text-pewter" />}</span>
          <span className="text-[17px] font-bold text-halo">System Context</span>
          {sample && compact && <span className="self-center"><SampleMark sample={sample} compact /></span>}
          <span className="font-mono text-[12px] text-pewter">
            {index.stats.total_files} files · {daemonCount} broadcast · {index.interview_gaps.length} gaps
          </span>
        </div>
        <Capsule color={accent}>{open ? "collapse" : "expand"}</Capsule>
      </button>
      {sample && !compact && <div className="pb-2 min-w-0"><SampleMark sample={sample} /></div>}
      <div className="flex items-center gap-x-5 gap-y-2 flex-wrap min-w-0 mt-1">
        <div className="flex items-center gap-2">
          <Ring pct={index.stats.avg_completeness} color={accent} size={44} label={"average completeness " + index.stats.avg_completeness + "%"} />
          <span className="text-[12.5px] text-ash">avg complete</span>
        </div>
        <div className="flex items-center gap-2">
          <Ring pct={index.stats.frontmatter_coverage} color={SERIES[5]} size={44} label={"frontmatter coverage " + index.stats.frontmatter_coverage + "%"} />
          <span className="text-[12.5px] text-ash">frontmatter</span>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[12px]">
        <span style={{ color: index.interview_gaps.length > 0 ? "var(--warn)" : "var(--pewter)" }}>{index.interview_gaps.length} interview gaps</span>
        <span className="text-ash">{index.stale_queue.length} stale</span>
        <span className="text-ash">{daemonCount} broadcast</span>
      </div>
      {cats.length > 0 && (
        <div className="mt-3 min-w-0">
          <SegmentBar name="context" label={"files by category: " + cats.map((c) => c.k + " " + c.n).join(", ")} parts={cats.map((c, i) => ({ key: c.k, label: c.k, value: c.n, color: catColor(c.k, i) }))} />
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
            {cats.map((c, i) => (
              <span key={c.k} className="inline-flex items-center gap-1.5 font-mono text-[12px] text-ash whitespace-nowrap">
                <span aria-hidden className="w-2 h-2 rounded-[2px]" style={{ background: catColor(c.k, i) }} />
                {c.k} {c.n}
              </span>
            ))}
          </div>
        </div>
      )}
      {open && (
        <div data-context-tiles className="mt-4 grid gap-x-6 gap-y-4 grid-cols-2 sm:grid-cols-3">
          {CATEGORIES.map((cat) => {
            const files = byCat[cat] ?? [];
            if (files.length === 0) return null;
            return <StatTile key={cat} label={cat} value={files.length} sub="files" />;
          })}
        </div>
      )}
    </Region>
  );
}

