"use client";
// The views of /health (Pulse ISA, ISC-833): last night, today, the feeds, the bloodwork, the records and the
// supplement stack, each drawn as marks in theme colours with its own accent, in the same family as /life. Every view
// takes its data as props, so tests/glow-health.test.tsx renders them without a server; page.tsx is the thin reader
// that fetches /api/life/health and lays them out. Colours are theme variables only (HALO-13): the series palette for
// accents, warn and flare for what needs attention, the ink ladder for text. No view starts hidden or moves on load.
import { useState, type ReactNode } from "react";
import {
  Activity,
  Apple,
  ChevronDown,
  ClipboardList,
  Droplets,
  FileText,
  FlaskConical,
  Heart,
  Lock,
  Moon,
  Pill as PillIcon,
  Radio,
  Stethoscope,
  Wifi,
  type LucideIcon,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import SampleMark from "@/components/SampleMark";
import { useHealthSample } from "./healthSample";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { Donut, Ring } from "@/app/life/LifeViews";
import { fmtClock, fmtDateParts } from "@/lib/time";
import type { HealthDay, HealthJournalDay } from "./TrendBoard";

// ────────── Types (the shape /api/life/health serves) ──────────

export interface HealthFile {
  name: string;
  sections: string[];
}

export interface Section {
  heading: string;
  body: string;
}

export interface LiveDaily {
  day: string;
  sleep: number | null;
  readiness: number | null;
  activity: number | null;
  steps: number | null;
  spo2: number | null;
}

export interface LiveSource {
  status: string;
  records?: number;
  lastSuccess?: string | null;
  lastError?: string | null;
  note?: string;
}

export interface LiveCurrent {
  generated_at?: string;
  day?: string;
  last_night?: {
    oura_sleep_score?: number | null;
    oura_readiness_score?: number | null;
    sleep_duration_h?: number | null;
    sleep_efficiency?: number | null;
  };
  sources?: Record<string, LiveSource>;
}

export interface HealthLive {
  current: LiveCurrent | null;
  daily: LiveDaily[];
  days?: HealthDay[];
  journal?: HealthJournalDay[];
}

// ────────── Accents ──────────

/** Each section's accent, a series colour; series 1 (index 0) is the body-text tone and index 6 reads as an alarm, so neither marks a section. */
export const ACCENT = {
  night: SERIES[4],
  today: SERIES[2],
  sources: SERIES[5],
  bloodwork: SERIES[3],
  records: SERIES[1],
  stack: SERIES[2],
} as const;

/** How a reading stands: good in the health green, watch in gold, attention in warn (flare stays for failures). */
export type Standing = "good" | "watch" | "attention";
export const STANDING_COLOR: Record<Standing, string> = { good: SERIES[2], watch: SERIES[3], attention: "var(--warn)" };
const STANDING_WORD: Record<Standing, string> = { good: "on track", watch: "watch", attention: "needs attention" };

/** A 0–100 score's colour: 85 and over is good, 70 and over watch, under 70 attention. */
export const scoreColor = (v: number) => (v >= 85 ? STANDING_COLOR.good : v >= 70 ? STANDING_COLOR.watch : STANDING_COLOR.attention);

const CAPTION = "text-[12.5px] font-semibold text-pewter";

// ────────── Plain words ──────────

function humanize(name: string): string {
  const words = name.replace(/\.md$/i, "").split(/[_\-\s]+/).filter(Boolean);
  if (words.length === 0) return name;
  const lower = words.map((w) => (/^[A-Z0-9]+$/.test(w) && w.length <= 3 ? w : w.toLowerCase()));
  lower[0] = lower[0]!.charAt(0).toUpperCase() + lower[0]!.slice(1);
  return lower.join(" ");
}

/**
 * A heading as a reader should see it: no backticks, a file name as the record's name ("GENOMICS.md" reads
 * "Genomics"), and a path as its last part (a home or absolute path reads as the file it names). Pure.
 */
export function plainText(s: string): string {
  let t = s
    .replace(/\x60/g, "")
    .replace(/\s*\((?:paste|run|copy|set|add|edit|export|install)\b[^)]*\)/gi, "")
    .replace(/(?:~|\/(?:Users|opt|private|var|home))\/(?:[^\s,;)]*\/)?([^\s,;)/]+)/g, "$1")
    .replace(/\b([A-Za-z][\w-]*)\.md\b/g, (_m, n: string) => humanize(n))
    .replace(/\b([A-Za-z][\w-]*)\.app\b/g, "$1 app");
  for (const [re, word] of DEV_WORDS) t = t.replace(re, word);
  return t.replace(/\s{2,}/g, " ").replace(/\s+([,.;:)])/g, "$1").trim();
}

/**
 * Setup and config vocabulary as the words a reader uses: a dotfile is the private settings, a cron job a schedule, an
 * ingest an import, a REST endpoint the web, an OAuth app a sign-in app, a token a key, a schema a data format.
 */
const DEV_WORDS: Array<[RegExp, string]> = [
  [/(?<![\w/.~-])\.(?=[A-Za-z])[\w.-]*[A-Za-z0-9]/g, "private settings"],
  [/\benv\b/gi, "private settings"],
  [/\bcron(?:tab)?\b/gi, "schedule"],
  [/\bingest(?:ion)?\b/gi, "import"],
  [/\bREST\b/g, "the web"],
  [/\bOAuth\b/g, "sign-in"],
  [/\btokens?\b/gi, "key"],
  [/\bschema reference\b/gi, "Data format"],
  [/\bschema\b/gi, "data format"],
  [/\bpipeline\b/gi, "automatic sync"],
];

/** A health record's file name as its title: METRICS → "Metrics", lab_results_Mar2031 → "Labs · Mar 2031". */
export function recordTitle(name: string): string {
  if (name.startsWith("lab_results")) {
    const rest = name.replace(/^lab_results_?/, "");
    return "Labs · " + (readDate(rest) ?? humanize(rest));
  }
  return humanize(name);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A date as a file name spells it, read as a date: "Mar2031" → "Mar 2031", "Oct72031" → "Oct 7, 2031",
 * "December19_2030" → "Dec 19, 2030", "2031-02-09" → "Feb 9, 2031". Null when it is not a date. Pure.
 */
export function readDate(s: string): string | null {
  const t = s.replace(/[_\s]+/g, "");
  const iso = t.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (iso) {
    const m = parseInt(iso[2]!, 10), d = iso[3] ? parseInt(iso[3], 10) : null;
    if (m < 1 || m > 12 || (d !== null && (d < 1 || d > 31))) return null;
    const mon = MONTHS[m - 1]!;
    return mon[0]!.toUpperCase() + mon.slice(1) + (d !== null ? " " + d + "," : "") + " " + iso[1];
  }
  const named = t.match(/^([A-Za-z]{3,9})(\d{1,2})?(\d{4})$/);
  if (!named) return null;
  const i = MONTHS.indexOf(named[1]!.slice(0, 3).toLowerCase());
  if (i < 0 || !"january february march april may june july august september october november december".split(" ")[i]!.startsWith(named[1]!.toLowerCase())) return null;
  const day = named[2] ? parseInt(named[2], 10) : null;
  if (day !== null && (day < 1 || day > 31)) return null;
  const mon = MONTHS[i]!;
  return mon[0]!.toUpperCase() + mon.slice(1) + (day !== null ? " " + day + "," : "") + " " + named[3];
}

// ────────── Marks ──────────

/** A coloured section: one glass card with an accent line along its top, a faint wash of the accent, and its heading. */
export function Region({
  name, accent, title, icon: Icon, meta, children, className, bodyClassName,
}: {
  name: string;
  accent: string;
  title: ReactNode;
  icon?: LucideIcon;
  meta?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  const sample = useHealthSample();
  return (
    <section data-region={name} data-accent={accent} className={"min-w-0 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className="h-full relative overflow-hidden flex flex-col"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 9) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mb-3 min-w-0">
          {Icon && (
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
              <Icon className="w-3.5 h-3.5" strokeWidth={1.8} />
            </span>
          )}
          <h2 className="text-[17px] font-bold text-halo leading-[22px]">{title}</h2>
          {sample && <SampleMark sample={sample} compact />}
          {meta && <span className="ml-auto font-mono text-[12px] text-pewter">{meta}</span>}
        </div>
        <div className={"flex-1 min-w-0 " + (bodyClassName ?? "flex flex-col gap-4")}>{children}</div>
      </Panel>
    </section>
  );
}

/** A capsule in a colour: the word in the colour on a faint wash of it. */
/** A coloured word or short note. `wrap` lets a long note break inside its card instead of running past it at phone width. */
export function Capsule({ color, children, title, wrap = false }: { color: string; children: ReactNode; title?: string; wrap?: boolean }) {
  return (
    <span
      title={title}
      className={"inline-flex items-center gap-1.5 px-2 py-px text-[12px] font-semibold leading-[18px] " + (wrap ? "max-w-full whitespace-normal rounded-[9px]" : "shrink-0 whitespace-nowrap rounded-full")}
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}
    >
      {children}
    </span>
  );
}

/** A whole as one bar of segments, each in its colour and as wide as its share. */
export function SegmentBar({ parts, label, name, height = 8 }: { parts: { key: string; label: string; value: number; color: string }[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex rounded-full overflow-hidden gap-px w-full" style={{ height, background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={p.label} style={{ width: (p.value / Math.max(1e-9, total)) * 100 + "%", background: p.color }} />
      ))}
    </div>
  );
}

/** A legend for a segment bar: a square in each colour, its label and its value. */
function Legend({ items }: { items: { key: string; label: string; value: ReactNode; color: string }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
      {items.map((it) => (
        <li key={it.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden className="w-2 h-2 rounded-[2px]" style={{ background: it.color }} />
          <span className="text-ash">{it.label}</span>
          <span className="font-mono text-bone">{it.value}</span>
        </li>
      ))}
    </ul>
  );
}

/** Up to four small readouts in a row, each its label over its value in a colour on a wash of it. */
function MiniTiles({ name, tiles }: { name: string; tiles: Array<{ k: string; v: string; c: string }> }) {
  if (tiles.length === 0) return null;
  return (
    <div data-mini-tiles={name} className="grid gap-2 min-w-0 grid-cols-2 sm:grid-cols-4" data-sensitive>
      {tiles.map((t) => (
        <div key={t.k} className="min-w-0 rounded-md px-2.5 py-1.5" style={{ background: tint(t.c, 10), boxShadow: "inset 0 0 0 1px " + tint(t.c, 24) }}>
          <div className="text-[12px] font-semibold text-pewter whitespace-nowrap">{t.k}</div>
          <div className="font-mono text-[15px] font-semibold whitespace-nowrap" style={{ color: t.c }}>{t.v}</div>
        </div>
      ))}
    </div>
  );
}

/** A row of pips, one per real unit, the first lit in the colour. */
function Pips({ total, lit, color, label, name }: { total: number; lit: number; color: string; label: string; name: string }) {
  const n = Math.max(0, Math.min(40, total));
  return (
    <span data-pips={name} role="img" aria-label={label} title={label} className="inline-flex flex-wrap gap-[3px] items-center">
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className="block w-[7px] h-[7px] rounded-[2px]" style={{ background: i < lit ? color : "var(--lead)" }} />
      ))}
    </span>
  );
}

// ────────── Header ──────────

const lastOf = <T,>(xs: readonly T[] | undefined): T | null => (xs && xs.length ? xs[xs.length - 1]! : null);

/** The page's answer in one line: last night's sleep and readiness, HRV, resting heart rate, the biomarkers in range. */
export function HealthHeaderStats({ live, metrics }: { live?: HealthLive | null; metrics?: Section[] | null }) {
  const night = live?.current?.last_night;
  const day = lastOf(live?.days);
  const blood = parseBloodwork(metrics ?? []);
  const stats: Array<{ k: string; v: string; c: string }> = [];
  if (typeof night?.oura_sleep_score === "number") stats.push({ k: "sleep", v: String(night.oura_sleep_score), c: ACCENT.night });
  if (typeof night?.oura_readiness_score === "number") stats.push({ k: "ready", v: String(night.oura_readiness_score), c: ACCENT.today });
  if (typeof night?.sleep_duration_h === "number") stats.push({ k: "slept", v: night.sleep_duration_h.toFixed(1) + " h", c: ACCENT.night });
  if (typeof day?.hrv === "number") stats.push({ k: "HRV", v: day.hrv + " ms", c: SERIES[5] });
  if (typeof day?.restingHr === "number") stats.push({ k: "RHR", v: String(day.restingHr), c: SERIES[1] });
  if (blood.inRange) stats.push({ k: "in range", v: blood.inRange.n + "/" + blood.inRange.of, c: ACCENT.bloodwork });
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

// ────────── Last night: the sleep ring ──────────

const P = (cx: number, cy: number, r: number, phi: number) =>
  [cx + r * Math.sin((phi * Math.PI) / 180), cy - r * Math.cos((phi * Math.PI) / 180)] as const;
const arc = (cx: number, cy: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = P(cx, cy, r, a0);
  const [x1, y1] = P(cx, cy, r, a1);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
};

export interface Night {
  day: string;
  score: number | null;
  hours: number | null;
  ready: number | null;
}

const SECTORS = 15;
const SPAN = 360 / SECTORS;

export function shortDay(day: string): string {
  // A day key has no zone: anchor at noon UTC so the principal's zone never shifts the day.
  return fmtDateParts(day + "T12:00:00Z", { month: "short", day: "numeric" });
}

/**
 * The last 15 nights, one 24° sector per night, the newest under the chartreuse hand at twelve and older nights
 * running back counter-clockwise. Band thickness is the sleep score and its colour how the score stands; the inner arc
 * is readiness. Ticks mark the night boundaries (real units).
 */
export function SleepRing({ nights, hours, sleep, readiness }: { nights: Night[]; hours: number | null; sleep: number | null; readiness: number | null }) {
  const C = 200, R = 150;
  const shown = nights.slice(-SECTORS);
  const n = shown.length;
  return (
    <figure data-sleep-ring={n} className="min-w-0 w-full max-w-[400px] mx-auto" data-sensitive>
      <svg viewBox="0 0 400 400" className="w-full h-auto block" role="img"
        aria-label={"Last " + n + " nights of sleep. Last night " + (hours != null ? hours.toFixed(2) + " hours" : sleep != null ? "score " + sleep : "no reading") + "."}>
        <circle cx={C} cy={C} r={R} fill="none" stroke={tint(ACCENT.night, 40)} strokeWidth={2} />
        <circle cx={C} cy={C} r={128} fill="none" stroke="var(--lead)" strokeWidth={1} />
        {Array.from({ length: SECTORS }, (_, k) => {
          const phi = -k * SPAN + SPAN / 2;
          const [a, b] = [P(C, C, 136, phi), P(C, C, 143, phi)];
          return <line key={"t" + k} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="var(--ash)" strokeOpacity={0.34} strokeWidth={1} />;
        })}
        {shown.map((nt, idx) => {
          const k = n - 1 - idx; // 0 = the newest night
          const phi = -k * SPAN;
          const latest = k === 0;
          const [lx, ly] = P(C, C, 112, phi);
          const band = nt.score != null ? scoreColor(nt.score) : "var(--slate)";
          return (
            <g key={nt.day} data-night={nt.day}>
              {nt.score != null && (
                <path d={arc(C, C, R, phi - SPAN / 2 + 1.5, phi + SPAN / 2 - 1.5)} fill="none"
                  stroke={band} strokeOpacity={latest ? 1 : 0.62}
                  strokeWidth={3 + (Math.max(0, Math.min(100, nt.score)) / 100) * 9}
                  style={latest ? { filter: "drop-shadow(0 0 5px " + tint(band, 60) + ")" } : undefined}>
                  <title>{shortDay(nt.day) + " · sleep " + nt.score + (nt.hours != null ? " · " + nt.hours.toFixed(2) + " h" : "")}</title>
                </path>
              )}
              {nt.ready != null && (
                <path d={arc(C, C, 128, phi - SPAN / 2 + 3, phi + SPAN / 2 - 3)} fill="none"
                  stroke={ACCENT.today} strokeOpacity={latest ? 1 : 0.5}
                  strokeWidth={1.5 + (Math.max(0, Math.min(100, nt.ready)) / 100) * 4}>
                  <title>{shortDay(nt.day) + " · readiness " + nt.ready}</title>
                </path>
              )}
              {!latest && (
                <text x={lx} y={ly + 5} textAnchor="middle" fontSize={15}
                  className="font-mono" fill={k % 7 === 0 ? "var(--ash)" : "var(--pewter)"}>
                  {nt.day.slice(8, 10)}
                </text>
              )}
            </g>
          );
        })}
        <line x1={C} y1={22} x2={C} y2={86} stroke="var(--hand)" strokeWidth={2.6} />
        <path d={"M" + (C - 5) + " 30L" + C + " 20L" + (C + 5) + " 30"} fill="none" stroke="var(--hand)" strokeWidth={2} />
        <circle cx={C} cy={86} r={3.2} fill="var(--hand)" />
        <text x={C} y={C + 8} textAnchor="middle" className="font-sans" fontWeight={300} fontSize={46} fill="var(--halo)">
          {hours != null ? hours.toFixed(2) : sleep ?? "–"}
          {hours != null && <tspan fontSize={18} fill="var(--ash)" dx={6}>h</tspan>}
        </text>
        <text x={C} y={C + 36} textAnchor="middle" fontSize={15} className="font-mono" fill="var(--ash)">
          {"sleep " + (sleep ?? "–") + " · ready " + (readiness ?? "–")}
        </text>
      </svg>
      <figcaption className={CAPTION + " text-center mt-1"}>
        Last {n} night{n === 1 ? "" : "s"}, newest under the hand · band = sleep score · inner arc = readiness
      </figcaption>
    </figure>
  );
}

/** The nights the ring draws: the full day rows when served, else the 30-day summary rows. */
export function nightsOf(live: HealthLive): Night[] {
  return (live.days?.length ?? 0) > 0
    ? (live.days ?? []).map((d) => ({ day: d.day, score: d.sleepScore, hours: d.sleepH, ready: d.readiness }))
    : live.daily.map((d) => ({ day: d.day, score: d.sleep, hours: null, ready: d.readiness }));
}

const STAGES = [
  { key: "deepH", label: "Deep", color: SERIES[4] },
  { key: "remH", label: "REM", color: SERIES[1] },
  { key: "lightH", label: "Light", color: tint(SERIES[4], 45) },
  { key: "awakeH", label: "Awake", color: SERIES[3] },
] as const;

/** Last night: the sleep ring, then the night's stages as one bar, and when it started and ended. */
export function LastNight({ live }: { live: HealthLive }) {
  const cur = live.current;
  const today = lastOf(live.daily);
  const sleep = cur?.last_night?.oura_sleep_score ?? today?.sleep ?? null;
  const readiness = cur?.last_night?.oura_readiness_score ?? today?.readiness ?? null;
  const nights = nightsOf(live);
  const lastHours = cur?.last_night?.sleep_duration_h ?? (nights.length ? nights[nights.length - 1]!.hours : null);
  const night = [...(live.days ?? [])].reverse().find((d) => typeof d.sleepH === "number" && d.sleepH >= 0.5) ?? null;
  const stages = night ? STAGES.map((s) => ({ key: s.key, label: s.label, color: s.color, value: (night[s.key] as number | null) ?? 0 })) : [];
  const staged = stages.some((s) => s.value > 0);
  const eff = cur?.last_night?.sleep_efficiency ?? night?.sleepEff ?? null;
  const facts: string[] = [];
  if (night?.bedtime) facts.push("in bed " + fmtClock(night.bedtime));
  if (night?.wake) facts.push("up " + fmtClock(night.wake));
  if (typeof eff === "number") facts.push(eff + "% efficient");
  if (typeof night?.sleepHr === "number") facts.push("sleep HR " + night.sleepHr);
  return (
    <Region name="night" accent={ACCENT.night} title="Last night" icon={Moon} meta={night ? shortDay(night.day) : cur?.day ?? undefined}>
      {nights.length > 0 ? (
        <SleepRing nights={nights} hours={lastHours} sleep={sleep} readiness={readiness} />
      ) : (
        <p className="text-[14px] text-ash">No nights recorded yet.</p>
      )}
      {staged && (
        <div className="flex flex-col gap-2 mt-auto" data-stages data-sensitive>
          <SegmentBar name="stages" height={10} parts={stages.map((s) => ({ ...s, label: s.label + " " + s.value.toFixed(1) + " h" }))}
            label={"Sleep stages: " + stages.map((s) => s.label + " " + s.value.toFixed(1) + " h").join(", ")} />
          <Legend items={stages.map((s) => ({ key: s.key, label: s.label, value: s.value.toFixed(1) + " h", color: s.color }))} />
          {facts.length > 0 && <div className="font-mono text-[12.5px] text-bone">{facts.join(" · ")}</div>}
        </div>
      )}
    </Region>
  );
}

// ────────── Today ──────────

/** A score as a coloured ring with its name under it. */
function ScoreRing({ name, label, value, display, color }: { name: string; label: string; value: number | null; display?: string; color?: string }) {
  const c = value == null ? "var(--slate)" : color ?? scoreColor(value);
  return (
    <div data-score={name} data-value={value ?? "none"} className="flex flex-col items-center gap-1 min-w-0">
      <Ring pct={value} color={c} size={66} label={label + " " + (value == null ? "no reading" : display ?? value)} display={value == null ? "–" : display} />
      <span className="text-[12.5px] font-semibold text-ash text-center leading-tight">{label}</span>
    </div>
  );
}

/** Today: the readiness, sleep, oxygen and activity scores as rings, the steps, four vitals, and the last two weeks as paired bars. */
export function TodayRegion({ live, className }: { live: HealthLive; className?: string }) {
  const cur = live.current;
  const today = lastOf(live.daily);
  const sleep = cur?.last_night?.oura_sleep_score ?? today?.sleep ?? null;
  const readiness = cur?.last_night?.oura_readiness_score ?? today?.readiness ?? null;
  const spo2 = today?.spo2 ?? null;
  // Oura finalizes activity (incl. Apple Health-synced steps) at end of day: fall back to the most recent finalized day.
  const lastAct = [...live.daily].reverse().find((d) => d.activity != null || d.steps != null) ?? null;
  const actLabel = lastAct && lastAct !== today ? " · " + shortDay(lastAct.day) : "";
  const day = lastOf(live.days);
  const tiles: Array<{ k: string; v: string; c: string }> = [];
  if (typeof day?.hrv === "number") tiles.push({ k: "HRV", v: day.hrv + " ms", c: SERIES[5] });
  if (typeof day?.restingHr === "number") tiles.push({ k: "resting HR", v: day.restingHr + " bpm", c: SERIES[1] });
  if (typeof day?.tempDev === "number") tiles.push({ k: "temp Δ", v: (day.tempDev > 0 ? "+" : "") + day.tempDev.toFixed(2) + "°", c: SERIES[3] });
  if (typeof day?.recoveryMin === "number" || typeof day?.stressMin === "number")
    tiles.push({ k: "stress / recovery", v: (day?.stressMin ?? "–") + " / " + (day?.recoveryMin ?? "–") + " m", c: SERIES[4] });
  const fortnight = live.daily.slice(-14);
  const steps = live.daily.slice(-14).map((d) => d.steps ?? 0);
  const maxSteps = Math.max(1, ...steps);
  return (
    <Region name="today" accent={ACCENT.today} title="Live" icon={Heart} meta={cur?.day || "today"} className={className}>
      <div className="flex flex-wrap items-start gap-x-5 gap-y-4" data-sensitive>
        <ScoreRing name="sleep" label="Sleep Score" value={sleep} />
        <ScoreRing name="readiness" label="Readiness" value={readiness} />
        <ScoreRing name="spo2" label="SpO2" value={spo2} display={spo2 != null ? spo2.toFixed(1) : undefined} color={spo2 != null ? (spo2 >= 95 ? STANDING_COLOR.good : spo2 >= 92 ? STANDING_COLOR.watch : STANDING_COLOR.attention) : undefined} />
        <ScoreRing name="activity" label={"Activity" + actLabel} value={lastAct?.activity ?? null} />
        <div data-steps={lastAct?.steps ?? "none"} className="flex flex-col gap-1 min-w-[132px] flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="font-sans font-light text-[30px] leading-none text-halo tabular-nums">{lastAct?.steps != null ? lastAct.steps.toLocaleString("en-US") : "–"}</span>
          </div>
          <span className="text-[12.5px] font-semibold text-ash">{"Steps" + actLabel}</span>
          {steps.some((s) => s > 0) && (
            <div data-steps-spark={steps.length} className="flex items-end gap-[2px] h-[26px] mt-0.5" role="img" aria-label={"steps, last " + steps.length + " days"}>
              {fortnight.map((d) => (
                <span key={d.day} title={shortDay(d.day) + " · " + (d.steps ?? 0).toLocaleString("en-US") + " steps"} className="flex-1 min-w-[3px] rounded-t-[1px]"
                  style={{ height: Math.max(6, ((d.steps ?? 0) / maxSteps) * 100) + "%", background: d === lastAct ? ACCENT.today : tint(ACCENT.today, 45) }} />
              ))}
            </div>
          )}
        </div>
      </div>
      <MiniTiles name="vitals" tiles={tiles} />
      {fortnight.length > 1 && (
        <div className="flex flex-col gap-1.5 flex-1" data-sensitive>
          <div data-fortnight={fortnight.length} className="flex items-end gap-[5px] flex-1 min-h-[54px]" role="img" aria-label={"sleep score and readiness, last " + fortnight.length + " days"}>
            {fortnight.map((d) => (
              <span key={d.day} className="flex-1 flex items-end gap-[2px] h-full" title={shortDay(d.day) + " · sleep " + (d.sleep ?? "–") + " · readiness " + (d.readiness ?? "–")}>
                <span className="flex-1 rounded-t-[2px]" style={{ height: Math.max(4, d.sleep ?? 0) + "%", background: d.sleep == null ? "var(--lead)" : ACCENT.night }} />
                <span className="flex-1 rounded-t-[2px]" style={{ height: Math.max(4, d.readiness ?? 0) + "%", background: d.readiness == null ? "var(--lead)" : ACCENT.today }} />
              </span>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <Legend items={[
              { key: "s", label: "sleep", value: "", color: ACCENT.night },
              { key: "r", label: "readiness", value: "", color: ACCENT.today },
            ]} />
            <span className="font-mono text-[12px] text-pewter">last {fortnight.length} days · {shortDay(fortnight[0]!.day)} → {shortDay(fortnight[fortnight.length - 1]!.day)}</span>
          </div>
        </div>
      )}
    </Region>
  );
}

// ────────── Sources ──────────

const SOURCE_LABEL: Record<string, string> = {
  oura: "Oura",
  apple: "Apple Health",
  eightsleep: "Eight Sleep",
  function: "Function Health",
};

/** A feed's status as plain words and a colour: synced, waiting for its first export, not connected, or failing. Pure. */
export function sourceWords(s: LiveSource): { word: string; tone: string; detail: string | null; ok: boolean } {
  const st = (s.status || "").toLowerCase();
  if (st === "ok") {
    const parts = [typeof s.records === "number" ? s.records + " records" : null, s.lastSuccess ? "at " + fmtClock(s.lastSuccess) : null].filter(Boolean);
    return { word: "synced", tone: SERIES[2], detail: parts.length ? parts.join(" ") : null, ok: true };
  }
  if (st.startsWith("awaiting")) return { word: "waiting for first export", tone: SERIES[3], detail: null, ok: false };
  if (st === "unconfigured" || st === "disabled" || st === "deferred") return { word: "not connected", tone: "var(--pewter)", detail: null, ok: false };
  if (/err|fail/.test(st)) return { word: "sync failing", tone: "var(--flare)", detail: s.lastSuccess ? "last synced " + fmtDateParts(s.lastSuccess, { month: "short", day: "numeric" }) : "never synced", ok: false };
  return { word: st.replace(/[-_]+/g, " ") || "unknown", tone: "var(--ash)", detail: null, ok: false };
}

/** The feeds that fill this page, each with its state in plain words; never the raw error a feed reported. */
export function SourcesRegion({ sources }: { sources: Record<string, LiveSource> }) {
  const rows = Object.entries(sources).map(([key, s]) => ({ key, label: SOURCE_LABEL[key] || humanize(key), ...sourceWords(s) }));
  const ok = rows.filter((r) => r.ok).length;
  return (
    <Region name="sources" accent={ACCENT.sources} title="Sources" icon={Wifi} meta={ok + " of " + rows.length + " syncing"} bodyClassName="flex items-center gap-4">
      <Ring pct={rows.length ? (ok / rows.length) * 100 : null} color={ACCENT.sources} size={62} display={ok + "/" + rows.length} label={ok + " of " + rows.length + " sources syncing"} />
      <ul className="flex flex-col gap-1.5 min-w-0 flex-1">
        {rows.map((r) => (
          <li key={r.key} data-source={r.key} data-source-ok={r.ok ? "1" : "0"} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
            <span aria-hidden className="w-[7px] h-[7px] rounded-full shrink-0" style={{ background: r.tone, boxShadow: r.ok ? "0 0 6px " + tint(r.tone, 60) : undefined }} />
            <span className="text-[14px] font-semibold text-bone whitespace-nowrap">{r.label}</span>
            <Capsule color={r.tone}>{r.word}</Capsule>
            {r.detail && <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{r.detail}</span>}
          </li>
        ))}
      </ul>
    </Region>
  );
}

// ────────── Bloodwork ──────────

/** A markdown table's body rows as cells (the header and the rule dropped). Pure. */
export function parseTable(md?: string): string[][] {
  if (!md) return [];
  const lines = md.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("|"));
  const rows = lines.map((l) => l.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()));
  return rows.filter((r, i) => i > 0 && !r.every((c) => /^:?-{2,}:?$/.test(c)));
}

/** How a lab or body reading stands, from the words its record uses. Pure. */
export function standing(status: string): Standing {
  const s = status.toLowerCase();
  if (/low-end|slight|flat|needs|^\d+%$/.test(s)) return "watch";
  if (/high risk|above range|below range|above target|borderline|declin|\blow\b|\bhigh\b|worse/.test(s)) return "attention";
  if (/in range|healthy|positive|normal|improv|excellent|optimal|maintain/.test(s)) return "good";
  return "watch";
}

export interface KeyNumber { metric: string; value: string; status: string; target: string; standing: Standing }
export interface LabTrend { metric: string; from: string; to: string; direction: string; standing: Standing; rising: boolean | null }
export interface Bloodwork {
  asOf: string | null;
  numbers: KeyNumber[];
  trends: LabTrend[];
  trendSpan: string | null;
  inRange: { n: number; of: number } | null;
  bioAge: string | null;
  bloodType: string | null;
  panels: Array<{ provider: string; last: string; markers: string }>;
}

const firstNumber = (s: string): number | null => {
  const m = s.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
};
const paren = (s: string): string | null => s.match(/\(([^)]+)\)/)?.[1] ?? null;

/** The metrics record's key numbers, its lab trends and blood type, read from its tables. Pure. */
export function parseBloodwork(metrics: Section[]): Bloodwork {
  const key = metrics.find((s) => /^key numbers/i.test(s.heading));
  const trend = metrics.find((s) => /^trends/i.test(s.heading));
  const blood = metrics.find((s) => /^blood type/i.test(s.heading));
  const sources = metrics.find((s) => /^lab sources/i.test(s.heading));
  const numbers: KeyNumber[] = parseTable(key?.body)
    .filter((r) => r.length >= 3 && r[0])
    .map((r) => ({ metric: plainText(r[0]!), value: plainText(r[1] ?? ""), status: plainText(r[2] ?? ""), target: plainText(r[3] ?? ""), standing: standing(r[2] ?? "") }));
  const trends: LabTrend[] = parseTable(trend?.body)
    .filter((r) => r.length >= 4 && r[0])
    .map((r) => {
      const a = firstNumber(r[1]!), b = firstNumber(r[2]!);
      return { metric: plainText(r[0]!), from: plainText(r[1]!), to: plainText(r[2]!), direction: plainText(r[3]!), standing: standing(r[3]!), rising: a == null || b == null ? null : b > a ? true : b < a ? false : null };
    });
  const ir = numbers.find((n) => /biomarkers in range/i.test(n.metric));
  const irm = ir?.value.match(/(\d+)\s*\/\s*(\d+)/);
  const bio = numbers.find((n) => /biological age/i.test(n.metric));
  const bt = blood?.body ?? "";
  const abo = bt.match(/ABO Group:\s*([^\n]+)/i)?.[1]?.trim();
  const rh = bt.match(/Rhesus Factor:\s*([^\n]+)/i)?.[1]?.trim();
  return {
    asOf: key ? paren(key.heading) : null,
    numbers,
    trends,
    trendSpan: trend ? paren(trend.heading) : null,
    inRange: irm ? { n: parseInt(irm[1]!, 10), of: parseInt(irm[2]!, 10) } : null,
    bioAge: bio?.value ?? null,
    panels: parseTable(sources?.body).filter((r) => r.length >= 2 && r[0]).map((r) => ({ provider: plainText(r[0]!), last: plainText(r[1] ?? ""), markers: plainText(r[2] ?? "") })),
    bloodType: abo ? abo + (rh ? (/positive/i.test(rh) ? " Rh+" : /negative/i.test(rh) ? " Rh−" : " " + rh) : "") : null,
  };
}

/** A before and after as a short slope: two beads and the line between them, rising or falling. */
function Slope({ rising, color, label }: { rising: boolean | null; color: string; label: string }) {
  const y0 = rising === null ? 10 : rising ? 16 : 4, y1 = rising === null ? 10 : rising ? 4 : 16;
  return (
    <svg width={44} height={20} viewBox="0 0 44 20" role="img" aria-label={label} className="shrink-0">
      <title>{label}</title>
      <line x1={5} y1={y0} x2={39} y2={y1} stroke={color} strokeWidth={2} strokeLinecap="round" />
      <circle cx={5} cy={y0} r={3} fill="var(--lead)" stroke={color} strokeWidth={1.5} />
      <circle cx={39} cy={y1} r={3.4} fill={color} />
    </svg>
  );
}

/** The bloodwork: the share of biomarkers in range as a ring, each key number with its standing, and the trends between panels as slopes. */
export function BloodworkRegion({ metrics }: { metrics: Section[] }) {
  const b = parseBloodwork(metrics);
  const listed = b.numbers.filter((n) => !/biomarkers in range|biological age/i.test(n.metric));
  if (listed.length === 0 && b.trends.length === 0 && !b.inRange) return null;
  const order: Standing[] = ["attention", "watch", "good"];
  const sorted = [...listed].sort((x, y) => order.indexOf(x.standing) - order.indexOf(y.standing));
  const counts = order.map((s) => ({ key: s, label: STANDING_WORD[s], value: listed.filter((n) => n.standing === s).length, color: STANDING_COLOR[s] }));
  const pct = b.inRange ? Math.round((b.inRange.n / Math.max(1, b.inRange.of)) * 100) : null;
  return (
    <Region name="bloodwork" accent={ACCENT.bloodwork} title="Bloodwork" icon={Droplets} meta={b.asOf ?? undefined}
      bodyClassName="grid gap-x-8 gap-y-6 grid-cols-1 lg:grid-cols-[minmax(0,240px)_minmax(0,1fr)]">
      <div className="flex flex-col gap-4 min-w-0" data-sensitive>
        {b.inRange && (
          <div className="flex items-center gap-3">
            <Ring pct={pct} color={ACCENT.bloodwork} size={86} display={pct + "%"} label={b.inRange.n + " of " + b.inRange.of + " biomarkers in range"} />
            <div className="min-w-0">
              <div className="font-mono text-[20px] text-halo leading-none">{b.inRange.n}<span className="text-pewter text-[14px]">/{b.inRange.of}</span></div>
              <div className="text-[12.5px] font-semibold text-ash mt-1">biomarkers in range</div>
            </div>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {b.bioAge && (
            <div className="rounded-md px-2.5 py-1.5" style={{ background: tint(STANDING_COLOR.good, 10), boxShadow: "inset 0 0 0 1px " + tint(STANDING_COLOR.good, 24) }}>
              <div className="text-[12px] font-semibold text-pewter">biological age</div>
              <div className="font-mono text-[15px] font-semibold whitespace-nowrap" style={{ color: STANDING_COLOR.good }}>{b.bioAge}</div>
            </div>
          )}
          {b.bloodType && (
            <div className="rounded-md px-2.5 py-1.5" style={{ background: tint(SERIES[6], 10), boxShadow: "inset 0 0 0 1px " + tint(SERIES[6], 24) }}>
              <div className="text-[12px] font-semibold text-pewter">blood type</div>
              <div className="font-mono text-[15px] font-semibold whitespace-nowrap" style={{ color: SERIES[6] }}>{b.bloodType}</div>
            </div>
          )}
        </div>
        {listed.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <SegmentBar name="standing" parts={counts} label={counts.map((c) => c.value + " " + c.label).join(", ")} />
            <Legend items={counts.map((c) => ({ ...c, value: c.value }))} />
          </div>
        )}
        {b.panels.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <div className={CAPTION}>Panels</div>
            <ul data-lab-panels={b.panels.length} className="flex flex-col gap-1.5">
              {b.panels.map((p, i) => (
                <li key={p.provider} className="flex items-start gap-2 min-w-0">
                  <span aria-hidden className="w-[7px] h-[7px] rounded-full mt-[6px] shrink-0" style={{ background: i === 0 ? ACCENT.bloodwork : tint(ACCENT.bloodwork, 45) }} />
                  <div className="flex-1 min-w-0">
                    <div className="text-[13.5px] font-semibold text-bone leading-snug">{p.provider}</div>
                    <div className="text-[12.5px] text-pewter leading-snug">{[p.last, p.markers].filter(Boolean).join(" · ")}</div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {sorted.length > 0 && (
        <ul data-key-numbers={sorted.length} className="grid gap-x-6 gap-y-1 grid-cols-1 md:grid-cols-2 content-start min-w-0" data-sensitive>
          {sorted.map((n) => (
            <li key={n.metric} data-key-number={n.standing} className="flex items-stretch gap-2.5 min-w-0 py-1.5 border-b border-[color:var(--line-1)]">
              <span aria-hidden className="w-[3px] rounded-full shrink-0" style={{ background: STANDING_COLOR[n.standing] }} />
              <div className="min-w-0 flex-1 grid gap-x-3 gap-y-1 items-center" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
                <span className="text-[14px] font-semibold text-bone leading-snug">{n.metric}</span>
                <span className="font-mono text-[13px] text-right whitespace-nowrap" style={{ color: STANDING_COLOR[n.standing] }}>{n.value}</span>
                <span className="col-span-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
                  <Capsule color={STANDING_COLOR[n.standing]} wrap>{n.status}</Capsule>
                  {n.target && <span className="flex-1 min-w-[9rem] text-[12.5px] text-pewter leading-snug">target {n.target}</span>}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {b.trends.length > 0 && (
        <div className="flex flex-col gap-2 min-w-0 lg:col-span-2" data-sensitive>
          <div className={CAPTION}>Between panels{b.trendSpan ? " · " + b.trendSpan : ""}</div>
          <ul data-lab-trends={b.trends.length} className="grid gap-2 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4">
            {b.trends.map((t) => (
              <li key={t.metric} data-lab-trend={t.standing} className="grid items-center gap-x-2.5 min-w-0 rounded-md px-2.5 py-2"
                style={{ gridTemplateColumns: "44px minmax(0,1fr)", background: tint(STANDING_COLOR[t.standing], 7), boxShadow: "inset 0 0 0 1px " + tint(STANDING_COLOR[t.standing], 18) }}>
                <Slope rising={t.rising} color={STANDING_COLOR[t.standing]} label={t.metric + ": " + t.from + " to " + t.to + ", " + t.direction} />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-[13.5px] font-semibold text-bone">{t.metric}</span>
                    <span className="font-mono text-[12px] text-ash">{t.from} → <span style={{ color: STANDING_COLOR[t.standing] }}>{t.to}</span></span>
                  </div>
                  <div className="text-[12.5px]" style={{ color: STANDING_COLOR[t.standing] }}>{t.direction}</div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Region>
  );
}

// ────────── Records ──────────

export type RecordGroup = "labs" | "body" | "care" | "setup";
const GROUP_META: Record<RecordGroup, { label: string; color: string }> = {
  labs: { label: "Labs", color: SERIES[3] },
  body: { label: "Body", color: SERIES[2] },
  care: { label: "Care", color: SERIES[4] },
  setup: { label: "Setup and other", color: SERIES[7] },
};
const GROUP_ORDER: RecordGroup[] = ["labs", "body", "care", "setup"];
const BODY = new Set(["METRICS", "FITNESS", "NUTRITION", "MEDITATION", "ROUTINE", "HEALTH"]);
const CARE = new Set(["CONDITIONS", "MEDICATIONS", "SUPPLEMENTS", "PROVIDERS", "GENOMICS", "HISTORY"]);

/** Which shelf a record sits on. Pure. */
export function recordGroup(name: string): RecordGroup {
  if (name.startsWith("lab_results")) return "labs";
  const k = name.toUpperCase();
  if (BODY.has(k)) return "body";
  if (CARE.has(k)) return "care";
  return "setup";
}

const RECORD_ICON: Record<string, LucideIcon> = {
  METRICS: Activity, FITNESS: Heart, NUTRITION: Apple, CONDITIONS: ClipboardList, MEDICATIONS: PillIcon,
  SUPPLEMENTS: PillIcon, PROVIDERS: Stethoscope, HISTORY: FileText, MEDITATION: Moon,
};
const recordIcon = (name: string): LucideIcon => (name.startsWith("lab_results") ? FlaskConical : RECORD_ICON[name.toUpperCase()] ?? FileText);

const PREVIEW = 3;

/** A front-matter line a record's parser read as a heading ("provenance: …", "version: …"): file metadata, not health content. */
const FRONT_MATTER = /^(?:provenance|version|schema|generator|created|updated|modified|tags|uuid|id)\s*:/i;

/** A record's sections as the page draws them: front-matter lines dropped, the rest in plain words. Pure. */
export function recordSections(file: HealthFile): string[] {
  return file.sections.filter((s) => !FRONT_MATTER.test(s.trim())).map(plainText);
}

/** One record: its name, a pip per section, the first sections in plain words and the rest one click away. */
function RecordTile({ file }: { file: HealthFile }) {
  const [open, setOpen] = useState(false);
  const g = GROUP_META[recordGroup(file.name)];
  const Icon = recordIcon(file.name);
  const sections = recordSections(file);
  const shown = open ? sections : sections.slice(0, PREVIEW);
  const more = sections.length - PREVIEW;
  return (
    <div data-record={file.name} data-group={recordGroup(file.name)} className="relative min-w-0 rounded-lg pl-4 pr-3 py-3 flex flex-col gap-2"
      style={{ background: "linear-gradient(140deg, " + tint(g.color, 12) + ", " + tint(g.color, 2) + " 70%)", boxShadow: "inset 0 0 0 1px " + tint(g.color, 22) }}>
      <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-lg" style={{ background: g.color }} />
      <div className="flex items-center gap-2 min-w-0">
        <span className="inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0" style={{ background: tint(g.color, 18), color: g.color }}>
          <Icon className="w-3.5 h-3.5" strokeWidth={1.8} />
        </span>
        <span className="flex-1 text-[15px] font-bold text-halo min-w-0 leading-snug">{recordTitle(file.name)}</span>
        <span className="font-mono text-[12px] text-pewter whitespace-nowrap tabular-nums">{sections.length} section{sections.length === 1 ? "" : "s"}</span>
      </div>
      <Pips name={file.name} total={sections.length} lit={sections.length} color={g.color} label={sections.length + " sections"} />
      <ul className="flex flex-col gap-1" data-sensitive>
        {shown.map((s, i) => (
          <li key={i} className="flex items-start gap-2 text-[13.5px] font-medium text-ash min-w-0 leading-snug">
            <span aria-hidden className="block w-[3px] h-[7px] mt-[6px] shrink-0 rounded-[1px]" style={{ background: tint(g.color, 70) }} />
            <span className="flex-1 min-w-0 break-words">{s}</span>
          </li>
        ))}
      </ul>
      {more > 0 && (
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
          className="mt-auto self-start inline-flex items-center gap-1 whitespace-nowrap text-[12.5px] font-semibold text-ash hover:text-halo cursor-pointer">
          <ChevronDown className={"w-3.5 h-3.5 transition-transform " + (open ? "rotate-180" : "")} strokeWidth={1.8} />
          {open ? "Show fewer" : "Show all " + sections.length + " sections"}
        </button>
      )}
    </div>
  );
}

/** A count that is also a filter: its number in a colour on a wash of it, lit with the hand while applied. */
function FilterTile({ label, value, color, icon: Icon, active, onClick, name }: { label: string; value: ReactNode; color: string; icon: LucideIcon; active?: boolean; onClick?: () => void; name: string }) {
  const body = (
    <>
      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ash min-w-0">
        <Icon className="w-3.5 h-3.5 shrink-0 max-[420px]:hidden" strokeWidth={1.7} style={{ color }} /> <span className="min-w-0 leading-tight">{label}</span>
      </div>
      <div className="font-sans font-light text-[28px] leading-none mt-1 tabular-nums" style={{ color }} data-sensitive>{value}</div>
    </>
  );
  const style = {
    background: tint(color, active ? 18 : 9),
    boxShadow: "inset 0 0 0 1px " + (active ? "var(--hand)" : tint(color, 24)),
  };
  if (!onClick) return <div data-tile={name} className="rounded-md px-3 py-2 min-w-0" style={style}>{body}</div>;
  return (
    <button type="button" data-tile={name} aria-pressed={!!active} onClick={onClick} className="text-left rounded-md px-3 py-2 min-w-0 cursor-pointer hover:brightness-110" style={style}>
      {body}
    </button>
  );
}

export function PrivateNote() {
  return (
    <p className="text-[12.5px] font-semibold flex items-center gap-2 text-pewter">
      <Lock className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} /> Fully private. Observer mode shows example data in its place.
    </p>
  );
}

/** The health records: how many and on which shelf as one bar, a tile per record, and the lab panels as a filter. */
export function RecordsRegion({ files }: { files: HealthFile[] }) {
  const [labsOnly, setLabsOnly] = useState(false);
  const labs = files.filter((f) => recordGroup(f.name) === "labs");
  const sorted = [...files].sort((a, b) => GROUP_ORDER.indexOf(recordGroup(a.name)) - GROUP_ORDER.indexOf(recordGroup(b.name)));
  const shown = labsOnly ? labs : sorted;
  const totalSections = files.reduce((s, f) => s + recordSections(f).length, 0);
  const parts = GROUP_ORDER.map((g) => ({ key: g, label: GROUP_META[g].label, value: files.filter((f) => recordGroup(f.name) === g).length, color: GROUP_META[g].color }));
  if (files.length === 0) {
    return (
      <Region name="records" accent={ACCENT.records} title="Records" icon={FileText}>
        <HealthEmpty title="No health records yet" body="Lab results, fitness, nutrition and care notes draw here once there are any." />
      </Region>
    );
  }
  return (
    <Region name="records" accent={ACCENT.records} title="Records" icon={FileText} meta={totalSections + " sections"}>
      <div className="grid gap-x-6 gap-y-4 grid-cols-1 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)] items-center">
        <div className="grid grid-cols-2 gap-2">
          <FilterTile name="sources" label="Tracked Sources" value={files.length} color={ACCENT.records} icon={Activity} />
          <FilterTile name="labs" label="Lab Panels" value={labs.length} color={GROUP_META.labs.color} icon={FlaskConical} active={labsOnly} onClick={() => setLabsOnly(!labsOnly)} />
        </div>
        <div className="flex flex-col gap-2 min-w-0">
          <SegmentBar name="records" parts={parts} height={10} label={parts.map((p) => p.value + " " + p.label).join(", ")} />
          <Legend items={parts.map((p) => ({ key: p.key, label: p.label, value: p.value, color: p.color }))} />
          <PrivateNote />
        </div>
      </div>
      <div data-records={shown.length} className="grid gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 items-stretch">
        {shown.map((f) => <RecordTile key={f.name} file={f} />)}
      </div>
    </Region>
  );
}

// ────────── Supplements ──────────

export interface Supplement {
  name: string;
  dose?: string;
  purpose?: string;
  cadence?: string;
  category?: string;
  status?: string;
}

/** Category accents, taken in the order the record first names its categories; the neutral tone is for an item with none. */
const CATEGORY_PALETTE = [SERIES[2], SERIES[4], SERIES[1], SERIES[3], SERIES[5]];
export const categoryColor = (c: string | undefined, categories: readonly string[]) => {
  const i = c ? categories.indexOf(c) : -1;
  return i < 0 ? SERIES[7] : CATEGORY_PALETTE[i % CATEGORY_PALETTE.length]!;
};

function field(body: string, name: string): string | undefined {
  const m = body.match(new RegExp("\\*\\*" + name + ":\\*\\*\\s*(.+)"));
  return m ? m[1]!.trim() : undefined;
}

/** The supplement record's entries (a section with a dose or a category) and its notes. Pure. */
export function parseSupplements(sections: Section[]): { items: Supplement[]; notes?: string } {
  const items: Supplement[] = [];
  let notes: string | undefined;
  for (const s of sections) {
    if (s.heading.toLowerCase() === "notes") {
      notes = s.body;
      continue;
    }
    const dose = field(s.body, "Dose");
    const category = field(s.body, "Category");
    if (!dose && !category) continue;
    items.push({ name: s.heading, dose, purpose: field(s.body, "Purpose"), cadence: field(s.body, "Cadence"), category, status: field(s.body, "Status") });
  }
  return { items, notes };
}

const isActive = (s: Supplement) => !s.status || /^active/i.test(s.status);
const isDaily = (s: Supplement) => /daily/i.test(s.cadence || "");

function SupplementCard({ s, categories }: { s: Supplement; categories: readonly string[] }) {
  const c = categoryColor(s.category, categories);
  const active = isActive(s);
  return (
    <div data-supplement={s.name} data-category={s.category ?? "none"} className="relative min-w-0 rounded-lg pl-4 pr-3 py-3 flex flex-col gap-1.5"
      style={{ background: "linear-gradient(140deg, " + tint(c, 12) + ", " + tint(c, 2) + " 70%)", boxShadow: "inset 0 0 0 1px " + tint(c, 22) }}>
      <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-lg" style={{ background: c }} />
      <div className="flex items-start gap-2 min-w-0">
        <span className="flex-1 text-[15px] font-bold text-halo min-w-0 leading-snug" data-sensitive>{s.name}</span>
        {s.category && <span className="ml-auto"><Capsule color={c}>{s.category}</Capsule></span>}
      </div>
      <div className="flex flex-col gap-1" data-sensitive>
        {s.dose && <div className="font-mono text-[13px]" style={{ color: c }}>{s.dose}</div>}
        {s.cadence && (
          <div className="flex items-start gap-1.5 text-[12.5px] font-semibold text-ash">
            <span aria-hidden className="w-[6px] h-[6px] rounded-full mt-[5px] shrink-0" style={{ background: isDaily(s) ? c : "var(--slate)" }} />
            <span className="flex-1 min-w-0">{s.cadence}</span>
          </div>
        )}
        {s.purpose && <div className="text-[13.5px] font-medium text-ash leading-snug">{s.purpose}</div>}
        {s.status && (() => {
          const [word, ...rest] = s.status.split(/\s+[—–-]\s+/);
          return (
            <div className="pt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
              <Capsule color={active ? SERIES[2] : "var(--pewter)"}>{word}</Capsule>
              {rest.length > 0 && <span className="flex-1 min-w-[8rem] text-[12.5px] text-ash leading-snug">{rest.join(" — ")}</span>}
            </div>
          );
        })()}
      </div>
    </div>
  );
}

/** The supplement stack: its categories as a donut, daily against as-needed as one bar, a card per item coloured by its category. */
export function SupplementsView({ sections }: { sections: Section[] }) {
  const [dailyOnly, setDailyOnly] = useState(false);
  const { items, notes } = parseSupplements(sections);
  if (items.length === 0) {
    return (
      <Region name="stack" accent={ACCENT.stack} title="Supplements" icon={PillIcon}>
        <HealthEmpty title="No supplements recorded" body="Each supplement's dose, purpose and cadence draws here once the stack has entries." />
      </Region>
    );
  }
  const daily = items.filter(isDaily);
  const shown = dailyOnly ? daily : items;
  const categories = Array.from(new Set(items.map((s) => s.category).filter(Boolean) as string[]));
  const byCat = categories.map((c) => {
    const group = items.filter((s) => s.category === c);
    return { key: c, label: c, value: group.length, active: group.filter(isActive).length, color: categoryColor(c, categories) };
  });
  const ordered = [...shown].sort((a, b) => categories.indexOf(a.category ?? "") - categories.indexOf(b.category ?? ""));
  const activeCount = items.filter(isActive).length;
  return (
    <div className="flex flex-col gap-6">
      <Region name="stack" accent={ACCENT.stack} title="The stack" icon={PillIcon} meta={activeCount + " of " + items.length + " active"}
        bodyClassName="grid gap-x-8 gap-y-5 grid-cols-1 md:grid-cols-[auto_minmax(0,1fr)] xl:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] items-center">
        <div className="flex items-center gap-4" data-sensitive>
          <Donut name="supplements" parts={byCat} size={120} centre={items.length} sub="tracked" label={"Supplements by category: " + byCat.map((c) => c.label + " " + c.value).join(", ")} />
          <ul className="flex flex-col gap-1 min-w-0">
            {byCat.map((c) => (
              <li key={c.key} data-category-row={c.key} className="flex items-center gap-2 text-[13px] whitespace-nowrap">
                <span aria-hidden className="w-2 h-2 rounded-[2px]" style={{ background: c.color }} />
                <span className="text-bone font-semibold">{c.label}</span>
                <span className="font-mono text-ash">{c.value}</span>
                <Pips name={c.key} total={c.value} lit={c.active} color={c.color} label={c.active + " of " + c.value + " active"} />
              </li>
            ))}
          </ul>
        </div>
        <div className="grid grid-cols-3 gap-2 min-w-0">
          <FilterTile name="tracked" label="Tracked" value={items.length} color={ACCENT.stack} icon={PillIcon} />
          <FilterTile name="daily" label="Daily" value={daily.length} color={SERIES[5]} icon={Activity} active={dailyOnly} onClick={() => setDailyOnly(!dailyOnly)} />
          <FilterTile name="categories" label="Categories" value={categories.length} color={SERIES[4]} icon={Radio} />
        </div>
        <div className="flex flex-col gap-2 min-w-0 md:col-span-2 xl:col-span-1">
          <SegmentBar name="cadence" height={10}
            parts={[{ key: "daily", label: "daily " + daily.length, value: daily.length, color: SERIES[5] }, { key: "other", label: "as needed " + (items.length - daily.length), value: items.length - daily.length, color: SERIES[3] }]}
            label={daily.length + " daily, " + (items.length - daily.length) + " as needed"} />
          <Legend items={[{ key: "daily", label: "daily", value: daily.length, color: SERIES[5] }, { key: "other", label: "as needed", value: items.length - daily.length, color: SERIES[3] }]} />
          <PrivateNote />
        </div>
      </Region>

      <div data-supplements={ordered.length} className="grid gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 items-stretch">
        {ordered.map((s) => <SupplementCard key={s.name} s={s} categories={categories} />)}
      </div>

      {notes && (
        <Region name="notes" accent={SERIES[3]} title="Notes" icon={FileText}>
          <div className="text-[14px] font-medium leading-relaxed text-ash whitespace-pre-line max-w-[1000px]" data-sensitive>
            {plainText(notes.replace(/^- /gm, "• ").replace(/\*\*/g, ""))}
          </div>
        </Region>
      )}
    </div>
  );
}

// ────────── Empty and failed ──────────

/** A section with nothing to show, in plain words: what will draw here. Never how to make it appear. */
export function HealthEmpty({ title, body }: { title: string; body: string }) {
  return (
    <div data-empty className="flex items-start gap-3 rounded-md px-3 py-3" style={{ background: tint(SERIES[7], 8), boxShadow: "inset 0 0 0 1px " + tint(SERIES[7], 20) }}>
      <span aria-hidden className="mt-1 w-2 h-2 rounded-full shrink-0" style={{ background: "var(--pewter)" }} />
      <div className="min-w-0">
        <div className="text-[14px] font-semibold text-bone">{title}</div>
        <div className="text-[13px] text-pewter leading-snug">{body}</div>
      </div>
    </div>
  );
}

/** A failure as one short plain sentence: no command, path, stack frame or "error:" prefix. Empty when none survives. Pure. */
export function plainReason(raw: string | null | undefined): string {
  if (!raw) return "";
  for (const line of raw.split(/\r?\n/).map((l) => l.trim())) {
    if (!line || /^Command failed|^at\s|[\w.\-/]+:\d+:\d+/.test(line)) continue;
    let t = line.replace(/^(?:\w+Error|error|fatal)\s*:\s*/i, "");
    t = plainText(t);
    if (t.length < 3) continue;
    if (t.length > 140) t = t.slice(0, t.lastIndexOf(" ", 140));
    t = t[0]!.toUpperCase() + t.slice(1);
    return /[.!?]$/.test(t) ? t : t + ".";
  }
  return "";
}

/** The health feed failed: which feed, when it was asked, that nothing else shows, a reason in plain words, and a retry. */
export function HealthFailed({ reason, checkedAt, onRetry }: { reason?: string | null; checkedAt?: string | null; onRetry?: () => void }) {
  const c = "var(--warn)";
  const why = plainReason(reason);
  return (
    <div data-feed-failed="health" role="status" className="flex flex-col gap-1.5 rounded-lg px-4 py-3 min-w-0"
      style={{ background: "linear-gradient(90deg, " + tint(c, 10) + ", " + tint(c, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: c }} />
        <span className="text-[15px] font-semibold text-bone">The health feed could not be read</span>
        {checkedAt && <span className="font-mono text-[12px] text-pewter">checked {fmtClock(checkedAt)}</span>}
        {onRetry && (
          <button type="button" onClick={onRetry} className="ml-auto text-[12.5px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer">
            Try again
          </button>
        )}
      </div>
      <div className="text-[13.5px] text-ash">Sleep, vitals, bloodwork, records and supplements all come from this one feed, so none of them can show until it answers.</div>
      {why && <div className="text-[12.5px] text-pewter"><span className="font-semibold">Reason:</span> {why}</div>}
    </div>
  );
}
