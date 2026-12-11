"use client";

/**
 * The strip in Today's page header (Pulse ISA F69, ISC-1351 to ISC-1355). One row of small groups that replaces the header
 * vitals, the Mind card and the Body band: last night's sleep and readiness with their last seven finished nights, mood
 * and energy that take a 1 to 5 tap when a check-in is due, the three habits with their done tap and the affirmation
 * being practised, the other State readings behind one control, and today's minutes creating against consuming.
 *
 * It draws from props and fetches nothing, so tests/today-strip.test.tsx renders it from fixtures. The page owns the
 * reads: /api/today gives health and mood, /api/conduit/today the conduit prop, /api/life/affirmation the affirmation
 * prop, and the page's check-in route sits behind onCheckin(dim, value?), exactly as the Mind card had it.
 */

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { Check, ChevronDown, Moon } from "lucide-react";
import { AskButton } from "@/components/Ask";
import { useApi } from "@/lib/api";
import { SERIES } from "@/lib/halo-series";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { KIND_COLOR } from "../conduit/conduitData";
import { ACCENT, ArcMark, SegmentBar, tint, type Part } from "./marks";
import { TIER_COLOR, ageLabel, dimColors, finishedNights, nothingLogged, type Health, type HealthDay, type MoodDim, type TodayPayload } from "./sections";

// ── Props ──

/** The slice of /api/conduit/today the strip reads. A sample answer carries "sample"; a never-captured one "configured: false". */
export interface ConduitToday {
  configured?: boolean;
  sample?: SampleTag | null;
  creationMinutes?: number;
  consumptionMinutes?: number;
  blocks?: Array<{ label: string; kind?: string; minutes: number }>;
}

/** The slice of /api/life/affirmation the strip reads: the sentence being practised, null when none is chosen. */
export interface AffirmationToday { active?: string | null; sample?: SampleTag | null }

export interface YouStripProps {
  health: Health | null;
  mood: TodayPayload["mood"];
  onCheckin: (dim: string, value?: number) => void;
  /** The page's busy key: "<dim><value>" while a check-in is in flight, else null. */
  busy: string | null;
  /** The sample tags on the page's health and mood parts (partSample); a sampled part wears the Sample mark. */
  healthSample?: SampleTag | null;
  moodSample?: SampleTag | null;
  /** The two extra reads. Null or undefined when unread or not set up: the strip draws nothing for them. */
  conduit?: ConduitToday | null;
  affirmation?: AffirmationToday | null;
  /** A source that failed to read says so in one small word instead of going quiet; one not set up draws nothing. */
  errors?: { health?: string; mood?: string };
  unavailable?: { health?: unknown; mood?: unknown };
  /** Opens the State readings control on first draw; the page leaves it closed (tests open it). */
  stateOpen?: boolean;
}

// ── Small pieces ──

const SLEEP = SERIES[4];
const READY = SERIES[2];
const MOODS = ["M", "E"] as const;
const HABITS = ["W", "K", "A"] as const;
/** The State readings behind the control, in the order the check-in lists them, each in the words the ISA uses. */
const STATE_ORDER: Array<{ dim: string; word: string }> = [
  { dim: "H", word: "Overall" },
  { dim: "S", word: "Sleep" },
  { dim: "C", word: "Creativity" },
  { dim: "CF", word: "Creative freedom" },
  { dim: "R", word: "Relationships" },
  { dim: "F", word: "Financial" },
];

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
/** How long ago in a chip: "43h", "Now", "Never". */
function ageShort(hours: number | null): string {
  if (hours === null) return "Never";
  if (hours < 1) return "Now";
  return ageLabel(hours);
}
/** How long ago, as words, where there is room: never "never ago" or "now ago". */
function agoWord(hours: number | null): string {
  if (hours === null) return "Never";
  if (hours < 1) return "Just now";
  return ageLabel(hours) + " ago";
}
/** Freshness over two weeks, as Mind drew it: a reading now is a full arc, one fourteen days old an empty one. */
const freshFrac = (h: number | null) => (h === null ? 0 : Math.max(0, 1 - h / (14 * 24)));
/** Minutes as "42m", "2h" or "1h 8m". */
function mins(m: number): string {
  const r = Math.round(m);
  if (r < 60) return r + "m";
  const h = Math.floor(r / 60), rest = r % 60;
  return rest ? h + "h " + rest + "m" : h + "h";
}

/** The strip's one quiet surface; everything inside it sits unboxed on one baseline. */
// Under sm (a phone) the line re-orders so it stays short: Workout, Walk and State share a row, then the Affirmation, then the
// Conduit part on its own two lines (the app name whole) with Ask beside it. Wider than that, the order is the DOM order.
const SURFACE = { background: "color-mix(in srgb, var(--surface-1) 80%, transparent)", boxShadow: "inset 0 0 0 1px var(--line-1)" };
/** Every direct child of the strip is at least this tall and centred, so the chips share a baseline. */
const ROW = "inline-flex items-center min-h-[28px] min-w-0 max-w-full";

/** Seven bars, one per finished night, the newest last and lit; a night with no reading is a short slate stub. */
function Spark({ nights, pick, color, name, label }: { nights: HealthDay[]; pick: (d: HealthDay) => number | null; color: string; name: string; label: string }) {
  const vals = nights.map(pick);
  const nums = vals.filter((v): v is number => v !== null);
  const hi = nums.length ? Math.max(...nums) : 1;
  const lo = nums.length ? Math.min(...nums) * 0.6 : 0;
  const span = hi - lo || 1;
  const W = 6, GAP = 2, H = 18;
  const width = nights.length * (W + GAP) - GAP;
  return (
    <svg data-mark="spark" data-spark={name} viewBox={"0 0 " + width + " " + H} width={width} height={H} className="shrink-0 overflow-visible" role="img"
      aria-label={label + ", last " + nights.length + " nights, newest on the right"}>
      {nights.map((d, i) => {
        const v = vals[i] ?? null;
        const h = v === null ? 2 : Math.max(3, ((v - lo) / span) * H);
        const newest = i === nights.length - 1;
        return (
          <rect key={d.date} data-night={d.date} x={i * (W + GAP)} y={H - h} width={W} height={h} rx={1.5}
            fill={v === null ? "var(--slate)" : color} fillOpacity={v === null || newest ? 1 : 0.5} />
        );
      })}
    </svg>
  );
}

/** Five small ticks filled to a 1 to 5 value, in the dimension's colour; an old reading is the colour at half strength. */
function Pips({ value, color, fresh }: { value: number | null; color: string; fresh: boolean }) {
  return (
    <span data-mark="pips" aria-hidden className="inline-flex items-end gap-[2px] h-[12px] shrink-0">
      {[1, 2, 3, 4, 5].map((i) => (
        <span key={i} className="w-[3px] rounded-[1px]"
          style={{ height: 5 + i * 1.4, background: value !== null && i <= value ? (fresh ? color : tint(color, 55)) : "var(--slate)" }} />
      ))}
    </span>
  );
}

/**
 * One check-in dimension on the reading line: its name, last value and age, and, when a check-in is due, five targets that log
 * 1 to 5 in place. A target is a dot growing with its value, its number in its label, so the reading is the only digit the strip
 * draws for the dimension.
 */
function RatingCell({ d, color, tappable, busy, onCheckin }: { d: MoodDim; color: string; tappable: boolean; busy: string | null; onCheckin: (dim: string, value?: number) => void }) {
  const fresh = d.tier === "fresh" || d.tier === "aging";
  return (
    <div data-strip={d.name} data-dim={d.dim} data-due={tappable ? "" : undefined} className={ROW + " gap-2 whitespace-nowrap"}
      title={d.note ? cap(d.name) + " · " + d.note : cap(d.name)}>
      <span className="text-[12.5px] font-semibold text-ash">{cap(d.name)}</span>
      <span data-reading className="font-sans font-light text-[18px] leading-none tabular-nums" style={{ color: d.value === null ? "var(--pewter)" : "var(--halo)" }}>{d.value ?? "–"}</span>
      {!tappable && <Pips value={d.value} color={color} fresh={fresh} />}
      <span className="inline-flex items-center gap-1 font-mono text-[12px]" style={{ color: TIER_COLOR[d.tier] }} title={agoWord(d.ageHours)}>
        <ArcMark frac={freshFrac(d.ageHours)} color={TIER_COLOR[d.tier]} size={11} />
        {ageShort(d.ageHours)}
      </span>
      {tappable && (
        <span role="group" aria-label={"Log " + d.name + ", 1 to 5"} data-taps={d.dim} className="inline-flex items-center gap-0.5">
          {[1, 2, 3, 4, 5].map((n) => (
            <button key={n} type="button" data-checkin={d.dim} data-value={n} disabled={busy !== null}
              aria-label={"Log " + d.name + " " + n + " of 5"} title={"Log " + d.name + " " + n + " of 5"}
              onClick={() => onCheckin(d.dim, n)}
              className="inline-flex items-center justify-center w-6 h-6 rounded-full font-mono text-[12px] font-semibold text-bone cursor-pointer transition-colors hover:text-halo disabled:opacity-50 disabled:cursor-default"
              style={{ background: tint(color, 12), boxShadow: "inset 0 0 0 1px " + tint(color, 40) }}>
              {busy === d.dim + n ? "…" : <span aria-hidden data-mark="tap-dot" className="block rounded-full" style={{ width: 3 + n * 1.6, height: 3 + n * 1.6, background: color }} />}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}

/**
 * A habit as one chip: its arc, name and how long ago it was done, with a tick that logs it done now. The affirmation's chip also
 * carries the sentence being practised, cut to one line (its title holds the whole).
 */
function HabitButton({ d, busy, onCheckin, sentence }: { d: MoodDim; busy: string | null; onCheckin: (dim: string) => void; sentence?: string | null }) {
  const c = TIER_COLOR[d.tier];
  return (
    <button type="button" data-habit={d.dim} disabled={busy !== null} onClick={() => onCheckin(d.dim)}
      title={"Log " + d.name + " done now" + (d.ageHours === null ? "" : ". Last done " + agoWord(d.ageHours))}
      aria-label={"Log " + d.name + " done now"}
      className={ROW + " group gap-1.5 rounded-full pl-1.5 pr-2 text-[13px] text-bone whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-default hover:text-halo" + (d.dim === "A" ? " max-sm:order-1" : "")}
      style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 28) }}>
      <ArcMark frac={freshFrac(d.ageHours)} color={c} size={14} />
      {cap(d.name)}
      <span className="font-mono text-[12px]" style={{ color: c }}>{ageShort(d.ageHours)}</span>
      {sentence && <span data-affirmation title={sentence} className="min-w-0 max-w-[min(260px,55vw)] truncate italic text-ash">“{sentence}”</span>}
      <span className="text-pewter group-hover:text-halo inline-flex" aria-hidden>{busy === d.dim ? "…" : <Check className="w-3.5 h-3.5" strokeWidth={2} />}</span>
    </button>
  );
}

/** The control and, once open, the other State readings as one row under the strip's line: each its value and age. */
function StateControl({ dims, colors, initialOpen }: { dims: Array<{ d: MoodDim; word: string }>; colors: Map<string, string>; initialOpen: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <>
      <button type="button" data-strip="state" aria-expanded={open} onClick={() => setOpen((o) => !o)} title="The other State readings"
        className={ROW + " gap-1 rounded-full px-2.5 text-[13px] font-semibold text-ash cursor-pointer transition-colors hover:text-halo"}
        style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
        State
        <ChevronDown className={"w-3.5 h-3.5 transition-transform " + (open ? "rotate-180" : "")} strokeWidth={1.8} aria-hidden />
      </button>
      {open && (
        <div data-state-panel role="group" aria-label="Other State readings"
          className="order-last basis-full flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-[color:var(--line-1)] pt-1.5">
          {dims.map(({ d, word }) => (
            <div key={d.dim} data-state-reading={d.dim} className="inline-flex items-center gap-2 min-w-0 whitespace-nowrap">
              <span className="text-[13px] text-bone">{word}</span>
              <Pips value={d.value} color={colors.get(d.dim) ?? ACCENT.mind} fresh={d.tier === "fresh" || d.tier === "aging"} />
              <span className="font-mono text-[13px]" style={{ color: d.value === null ? "var(--pewter)" : "var(--halo)" }}>{d.value === null ? "–" : d.value + "/5"}</span>
              <span className="font-mono text-[12px]" style={{ color: TIER_COLOR[d.tier] }}>{agoWord(d.ageHours)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Today's minutes creating against consuming as one split bar, with the app that took the most minutes. */
function ConduitBar({ conduit }: { conduit: ConduitToday }) {
  const create = Math.max(0, conduit.creationMinutes ?? 0);
  const consume = Math.max(0, conduit.consumptionMinutes ?? 0);
  const top = [...(conduit.blocks ?? [])].filter((b) => b.minutes > 0).sort((a, b) => b.minutes - a.minutes || a.label.localeCompare(b.label))[0];
  const parts: Part[] = [
    { key: "creation", label: "Creating", value: create, color: KIND_COLOR.creation },
    { key: "consumption", label: "Consuming", value: consume, color: KIND_COLOR.consumption },
  ];
  const words = "Creating " + mins(create) + ", consuming " + mins(consume) + (top ? ", most time in " + top.label + " " + mins(top.minutes) : "");
  return (
    <Link href="/conduit" data-strip="conduit" title={words} aria-label={words}
      className={ROW + " gap-x-2 whitespace-nowrap hover:brightness-125 transition-[filter] max-sm:order-2 max-sm:flex-wrap max-sm:w-[calc(100%-2.5rem)]"}>
      <span className="font-mono text-[12.5px]" style={{ color: KIND_COLOR.creation }}>Create {mins(create)}</span>
      <span className="block w-[72px] shrink-0"><SegmentBar name="strip-conduit" parts={parts} height={6} label={words} /></span>
      <span className="font-mono text-[12.5px]" style={{ color: KIND_COLOR.consumption }}>Consume {mins(consume)}</span>
      {top && <span data-top-app className="text-[12.5px] text-ash min-w-0 sm:truncate sm:max-w-[200px] max-sm:basis-full">Most: <span className="text-bone font-semibold">{top.label}</span></span>}
      {conduit.sample && <SampleMark sample={conduit.sample} compact />}
    </Link>
  );
}

// ── The strip ──

export function YouStrip({ health, mood, onCheckin, busy, healthSample = null, moodSample = null, conduit = null, affirmation = null, errors, unavailable, stateOpen = false }: YouStripProps) {
  const colors = dimColors(mood?.dims ?? []);
  const dimOf = (dim: string) => mood?.dims.find((x) => x.dim === dim);

  // Body: the nights are the finished ones only, so a night still being recorded is never last night.
  const nights = health ? finishedNights(health.series).slice(-7) : [];
  const lastNight = nights.at(-1);
  const ln = health?.last_night;
  const sleepH = lastNight ? lastNight.sleep_h : ln?.sleep_h ?? null;
  const readiness = lastNight ? lastNight.readiness : ln?.readiness ?? null;

  // Mind: a dimension takes the tap when its check-in is due; the first install and a sampled mood take it too, so the
  // first check-in is possible (it makes the part his own).
  const due = new Set(mood?.needsCheckin ?? []);
  const firstCheckin = nothingLogged(mood) || !!moodSample;
  const tappable = (dim: string) => firstCheckin || due.has(dim);
  const ratings = MOODS.map(dimOf).filter((d): d is MoodDim => !!d && d.kind === "rating");
  const habits = HABITS.map(dimOf).filter((d): d is MoodDim => !!d);
  const stateDims = STATE_ORDER.map(({ dim, word }) => ({ d: dimOf(dim), word })).filter((x): x is { d: MoodDim; word: string } => !!x.d && x.d.kind === "rating");
  const sentence = affirmation?.active?.trim() || null;

  const cleanConduit = conduit && conduit.configured !== false && (Math.max(0, conduit.creationMinutes ?? 0) + Math.max(0, conduit.consumptionMinutes ?? 0)) > 0 ? conduit : null;

  const Failed = ({ word }: { word: string }) => (
    <span data-strip-error className={ROW + " rounded-full px-2.5 text-[12.5px] font-semibold whitespace-nowrap"} style={{ color: "var(--warn)", background: tint("var(--warn)", 12), boxShadow: "inset 0 0 0 1px " + tint("var(--warn)", 30) }}>{word}</span>
  );

  const body: ReactNode = health ? (
    <>
      <Link href="/health" data-strip="sleep" title="Last night's sleep" className={ROW + " gap-1.5 whitespace-nowrap hover:brightness-125 transition-[filter]"}>
        <Moon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color: SLEEP }} aria-hidden />
        <span className="text-[12.5px] font-semibold text-ash">Sleep</span>
        <span className="font-sans font-light text-[18px] leading-none tabular-nums text-halo">{sleepH === null || sleepH === undefined ? "–" : sleepH.toFixed(1)}<small className="ml-0.5 text-[12px] font-normal text-ash">h</small></span>
        {nights.length > 1 && <Spark nights={nights} pick={(d) => d.sleep_h} color={SLEEP} name="sleep" label="Sleep hours" />}
      </Link>
      <Link href="/health" data-strip="readiness" title="Last night's readiness" className={ROW + " gap-1.5 whitespace-nowrap hover:brightness-125 transition-[filter]"}>
        <span className="text-[12.5px] font-semibold text-ash">Readiness</span>
        <span className="font-sans font-light text-[18px] leading-none tabular-nums text-halo">{readiness ?? "–"}</span>
        {nights.length > 1 && <Spark nights={nights} pick={(d) => d.readiness} color={READY} name="readiness" label="Readiness" />}
        {healthSample && <SampleMark sample={healthSample} compact />}
      </Link>
    </>
  ) : errors?.health && !unavailable?.health ? <Failed word="Health unread" /> : null;

  const mind: ReactNode = mood ? (
    <>
      {ratings.map((d) => (
        <RatingCell key={d.dim} d={d} color={colors.get(d.dim) ?? ACCENT.mind} tappable={tappable(d.dim)} busy={busy} onCheckin={onCheckin} />
      ))}
      {moodSample && ratings.length > 0 && <SampleMark sample={moodSample} compact />}
    </>
  ) : errors?.mood && !unavailable?.mood ? <Failed word="Check-ins unread" /> : null;

  const habitSample = (habits.length > 0 ? moodSample : null) ?? (sentence ? affirmation?.sample ?? null : null);
  const habitRow: ReactNode = mood ? (
    <>
      {habits.map((d) => <HabitButton key={d.dim} d={d} busy={busy} onCheckin={onCheckin} sentence={d.dim === "A" ? sentence : null} />)}
      {/* One mark for the row: the habit chips read the mood answer's dims and the affirmation chip its own answer, so a
          sampled mood (first install, or observer mode's stand-in) or a sampled affirmation marks the row once. */}
      {habitSample && <SampleMark sample={habitSample} className="max-sm:order-1" compact />}
    </>
  ) : null;

  return (
    <div data-section="strip" className="flex flex-wrap items-center gap-x-4 gap-y-1.5 w-full min-w-0 max-w-full rounded-lg px-3 py-1.5" style={SURFACE}>
      {body}
      {mind}
      {habitRow}
      {stateDims.length > 0 && <StateControl dims={stateDims} colors={colors} initialOpen={stateOpen} />}
      {cleanConduit && <ConduitBar conduit={cleanConduit} />}
      <AskButton target={{ kind: "section", label: "Your state" }} className="ml-auto max-sm:order-2 w-6 h-6 opacity-70 hover:opacity-100" />
    </div>
  );
}

/**
 * The strip with its two extra reads: today's Conduit minutes and the affirmation, each on its own cadence and each shipping a
 * sample, so a failed or absent read simply leaves its part out. The page mounts this; tests render YouStrip from fixtures.
 */
export function YouStripLive(props: Omit<YouStripProps, "conduit" | "affirmation">) {
  const conduit = useApi<ConduitToday>("/api/conduit/today", { retry: false, refetchInterval: 60_000 });
  const affirmation = useApi<AffirmationToday>("/api/life/affirmation", { retry: false });
  return <YouStrip {...props} conduit={conduit.data ?? null} affirmation={affirmation.data ?? null} />;
}
