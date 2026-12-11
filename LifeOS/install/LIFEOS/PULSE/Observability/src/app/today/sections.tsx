"use client";

/**
 * Today's sections, drawn from props so the tests render them from fixtures (tests/glow-today.test.tsx,
 * tests/today-layout.test.tsx). page.tsx holds the read of /api/today and the actions; this file holds no data of its own.
 *
 * Each section draws its facts as marks in theme colours with an accent of its own (Pulse ISA ISC-813), in the
 * vocabulary /work set: accent cards, capsules, segment bars, rings, pips and age arcs (marks.tsx). Every card is as tall
 * as what it holds, every list has a cap and says how many more there are, and each fact is drawn once (Pulse ISA F69).
 */

import { countWord } from "@/lib/count-words";
import { Children, createContext, useContext, useState, type ReactNode } from "react";
import Link from "next/link";
import { fmtClock, zonedDayKey } from "@/lib/time";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  Compass,
  Flame,
  Hourglass,
  Package,
  RefreshCw } from "lucide-react";
import { SERIES } from "@/lib/halo-series";
import { PRIORITY_ACCENT, statusAccent } from "../work/workPalette";
import SampleMark from "@/components/SampleMark";
import { type SampleTag } from "@/lib/samples";
import { type StartKind } from "@/components/StartSession";
import { ACCENT, ArcMark, Capsule, Dot, Prose, Section, SectionHead, SegmentBar, tint, type Part } from "./marks";

// ── Payload types (mirror modules/today.ts) ──

export type EvState = "past" | "now" | "next" | "later";
export interface AgendaEvent {
  id: string; title: string; calendar: string | null; start: string; end: string;
  startLabel: string; endLabel: string; minutes: number; location: string | null;
  link: string | null; state: EvState; minutesUntil: number | null;
}
export interface Agenda {
  date: string; events: AgendaEvent[]; allDay: Array<{ title: string; calendar: string | null }>;
  frames: Array<{ title: string; day: number; of: number }>; next: AgendaEvent | null;
  current: AgendaEvent | null; tomorrow: AgendaEvent[]; bookedMinutes: number; remainingMinutes: number;
}
export interface Blocker {
  id: string; source: "work" | "achilles" | "vigil" | "system"; severity: "critical" | "high" | "medium";
  title: string; detail: string | null; href: string; ts: string | null; count: number;
  /** Whose it is (Pulse ISA ISC-1366): "assistant" when an agent is fixing it, "you" otherwise. */
  owner: "you" | "assistant";
}
export interface RankedWork {
  number: number; title: string; url: string | null; column: string; priority: number | null;
  owner: "you" | "needs-you" | "unassigned" | "agent"; fire: boolean; updatedAt: string | null;
}
export interface Recommendation {
  id: string; title: string; why: string; next_action: string; priority: string; confidence: number;
  category: string; evidence: Array<{ label: string; url?: string; source: string; ref?: string }>; context: string[];
  alsoOnDeck: Array<{ id: string; title: string; priority: string }>; summary: string | null; generated_at: string | null;
  /** The first TELOS goal the move cites, null when it cites none (Pulse ISA ISC-1381). */
  goal?: string | null;
  /** Who makes the move (Pulse ISA ISC-1399). */
  actor?: "principal" | "assistant";
}
export interface HealthDay { date: string; sleep_score: number | null; readiness: number | null; sleep_h: number | null; hrv: number | null; steps: number | null }
export interface Health {
  generated_at: string | null;
  last_night: { sleep_h: number | null; efficiency: number | null; sleep_score: number | null; readiness: number | null };
  series: HealthDay[];
  averages: { sleep_h: number | null; sleep_score: number | null; readiness: number | null; hrv: number | null; steps: number | null };
  sources: Array<{ name: string; status: string; lastError: string | null; lastSuccess?: string | null }>;
}
/** A dated step of an open matter, today through seven days ahead (Pulse ISA ISC-1356). `when` is YYYY-MM-DD or YYYY-MM-DD HH:mm. */
export interface WeekStep { key: string; title: string; label: string; when: string; days: number }
export interface MoodDim {
  dim: string; name: string; label: string; kind: "rating" | "freshness"; value: number | null;
  ts: string | null; ageHours: number | null; tier: "fresh" | "aging" | "stale" | "never"; note: string | null;
}
export interface TodayPayload {
  generated_at: string; date: string; greeting: string;
  agenda: Agenda | null;
  blockers: { items: Blocker[]; total: number; counts: { board: number; achilles_open: number | null; achilles_high: number; exposure_line?: string | null; last_audit?: string | null } };
  work: { top: RankedWork[]; counts: Record<string, number>; stale: boolean; idle?: number } | null;
  recommendation: Recommendation | null;
  /** The top move the assistant makes once he okays it: Your call's first row (ISC-1400, ISC-1405). */
  call?: Recommendation | null;
  /** Review's open decisions, at most three; null when Review is absent or could not be read (Pulse ISA ISC-1135). */
  decisions?: Decision[] | null;
  waiting?: WaitingCard[] | null;
  motion?: MotionRow[] | null;
  /** What is on its way, from the Order skill's deliveries snapshot; null when it is not set up or failed (ISC-1141). */
  deliveries?: Deliveries | null;
  /** Dated matter steps through seven days; null when the Matters store could not be read (Pulse ISA ISC-1356). */
  week?: WeekStep[] | null;
  /** What today, this week and this month ask of him, tied to his goals; null when the goals are unset or unreadable (Pulse ISA F70). */
  horizons?: import("./ontask").Horizons | null;
  /** The reminders and follow-ups being tracked for him; null when none exist or they could not be read (Pulse ISA ISC-1390). */
  todos?: import("./todo").Todos | null;
  health: Health | null;
  mood: { dims: MoodDim[]; needsCheckin: string[] } | null;
  /** Sources that were set up and failed; absent when none did. */
  errors?: Record<string, string>;
  /** Sources absent from this install or not set up yet; rendered as designed empty states, never errors. */
  unavailable?: Record<string, Unavailable>;
  /** Parts the dashboard filled from the shipped sample because they were never set up (Pulse ISA F67); never sent by the daemon. */
  samples?: Record<string, SampleTag>;
}
export interface Unavailable { state: "not-installed" | "not-configured"; title: string; message: string | null }
export type Carrier = "amazon" | "ups" | "fedex" | "usps" | "dhl" | "ontrac";
export interface Delivery {
  merchant: string; order_id: string; status: string; eta_start: string | null; stage: string | null;
  shipped: boolean | null; carrier: Carrier | null; items: Array<{ title: string; qty: number }>;
}
export interface Delivered { merchant: string; order_id: string; status: string; delivered_on: string; items: Array<{ title: string; qty: number }> }
export interface Deliveries { as_of: string; age_hours: number; stale: boolean; items: Delivery[]; delivered?: Delivered[] }
/** One of the principal's calls on improving LifeOS, from Review. */
export interface Decision { id: string; kind: string; title: string; change: string; upgrade_id: string | null; settle?: "click" | "plan"; pick?: "yes" | "no" }
/** A card waiting on him (ISC-1188) and a row of what is moving (ISC-1191), as /api/today sends them. */
export interface WaitingCard { number: number; title: string; url: string | null; updatedAt: string | null }
export interface MotionRow { key: string; kind: "session" | "card"; title: string; state: string; detail: string | null; at: string | null; href: string | null; launch: string | null; card: number | null }

// ── Helpers ──

/** Severity as heat: critical is flare (and only critical pulses), high its lighter sibling warn, medium the gold series. */
export const SEV_COLOR: Record<Blocker["severity"], string> = { critical: "var(--flare)", high: "var(--warn)", medium: SERIES[3] };
/** Where a blocker comes from, each a series colour of its own. */
export const SOURCE_ACCENT: Record<Blocker["source"], string> = { achilles: SERIES[6], vigil: SERIES[5], work: SERIES[1], system: SERIES[7] };
export const SOURCE_LABEL: Record<Blocker["source"], string> = { work: "Board", achilles: "Achilles", vigil: "Vigil", system: "System" };

/** A work priority's heat, as /work draws it: P0 flare, P1 warn, P2 and P3 fainter warn, none the slate track. */
export const priorityAccent = (p: number | null) => (p === null ? PRIORITY_ACCENT.unprioritized : PRIORITY_ACCENT["p" + Math.min(3, Math.max(0, p))] ?? PRIORITY_ACCENT.unprioritized);

/** Prioritize ids carry their kind before the hash, for example `work-0123456789`. */

/**
 * Some board titles arrive already cut at 100 characters, mid-word.
 * Show such a title up to its last whole word with an ellipsis; the full text stays in the tooltip.
 */
export function displayTitle(t: string): string {
  if (t.length < 100 || /[.?!)\]"'…]$/.test(t)) return t;
  const cut = t.lastIndexOf(" ");
  return `${(cut > 40 ? t.slice(0, cut) : t).replace(/[\s—–:,;-]+$/, "")}…`;
}

export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  const m = Math.round((now - Date.parse(iso)) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/**
 * The accent a section of Blockers wears: the alarm colour only while something is stuck. With nothing stuck the section
 * reads as the calm green of "done", so a first install never opens on a red frame around a zero.
 */
export function blockersAccent(total: number, sample = false): string {
  return sample ? SAMPLE_CALM : total > 0 ? ACCENT.blockers : SERIES[2];
}

/**
 * The one colour a sampled card draws stuck or waiting things in: the lavender series tone, never an alarm (Pulse ISA F67).
 * Lavender keeps a sampled waiting state visually distinct from alarm pink.
 */
export const SAMPLE_CALM = SERIES[4];


/** True when no check-in has ever been logged: every dimension is "never". A first install is in this state, not behind. */
export function nothingLogged(mood: TodayPayload["mood"]): boolean {
  return !!mood && mood.dims.length > 0 && mood.dims.every((d) => d.tier === "never");
}

export function ageLabel(hours: number | null): string {
  if (hours === null) return "never";
  if (hours < 1) return "now";
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

/**
 * Raw failure text (a shell error, a stack, a gh trace) as one short plain sentence, with no command, absolute path,
 * stack frame or "error:" prefix (ISC-830). It keeps the first line that says what went wrong, taking the part after
 * the last "label: " ("gcal: personal: certificate has expired" reads "Certificate has expired."). Empty when no
 * line survives.
 */
const RAW_LINE = /^Command failed:|^at\s|^\^|(?:^|[\s("'])(?:\/Users\/|\/opt\/|\/private\/|\/home\/|\/var\/|~\/)|[\w.\-/]+:\d+:\d+/;
const ABS_PATH = /(?:\/(?:Users|opt|private|home|var)\/|~\/)\S*/g;
export function plainError(raw: string | null | undefined): string {
  if (!raw) return "";
  for (const line of raw.split(/\r?\n/).map((l) => l.trim())) {
    if (!line || RAW_LINE.test(line)) continue;
    const cut = line.lastIndexOf(": ");
    let t = (cut >= 0 ? line.slice(cut + 2) : line).trim();
    t = t.replace(/^(?:error|fatal|warning)\s*:\s*/i, "").replace(ABS_PATH, "a local file").trim();
    if (t.length < 3) continue;
    if (t.length > 140) t = t.slice(0, t.lastIndexOf(" ", 140)).replace(/[\s,;:—–-]+$/, "");
    t = t[0]!.toUpperCase() + t.slice(1);
    return /[.!?]$/.test(t) ? t : t + ".";
  }
  return "";
}

/** Text that carries raw failure output and must go through plainError before it is drawn. */
export const looksRaw = (t: string | null | undefined): boolean =>
  !!t && /Command failed|^\s*(?:error|fatal)\s*:|\/Users\/|\/opt\/|\/private\/|\/home\/|\w:\d+:\d+|^\s*at\s/im.test(t);

/** What a failed-feed card may offer: a retry (the page's fresh read) and when the page last asked. */
export const FeedContext = createContext<{ onRetry?: () => void; retrying?: boolean; checkedAt?: string | null }>({});

/**
 * A feed that failed, drawn as a designed state in plain words (ISC-830): which feed, since when, what still shows,
 * the reason as one short sanitized sentence, and a retry when the page has one. Never the raw output.
 */
export function FeedFailed({ feed, since, still, detail }: { feed: string; since?: string; still?: string; detail?: string }) {
  const { onRetry, retrying, checkedAt } = useContext(FeedContext);
  const when = since ?? (checkedAt ? `checked ${ago(checkedAt)}` : undefined);
  const c = "var(--warn)";
  return (
    <div data-feed-failed={feed} role="status" className="flex flex-col gap-1 rounded-md px-3 py-2.5 min-w-0"
      style={{ background: `linear-gradient(90deg, ${tint(c, 10)}, ${tint(c, 2)} 85%)`, boxShadow: `inset 0 0 0 1px ${tint(c, 24)}` }}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
        <AlertTriangle className="w-4 h-4 shrink-0" strokeWidth={1.8} style={{ color: c }} />
        <span className="text-[13.5px] font-semibold text-bone">{feed} could not be read</span>
        {when && <span className="font-mono text-[12px] text-pewter">{when}</span>}
        {onRetry && (
          <button type="button" onClick={onRetry} disabled={retrying} data-feed-retry
            className="ml-auto inline-flex items-center gap-1 text-[12.5px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] cursor-pointer disabled:opacity-50 disabled:cursor-default">
            <RefreshCw className={`w-3 h-3 ${retrying ? "animate-spin" : ""}`} strokeWidth={1.8} /> Try again
          </button>
        )}
      </div>
      {still && <div className="text-[13px] text-ash leading-snug">{still}</div>}
      {detail && <div className="text-[12.5px] text-pewter leading-snug"><span className="font-semibold">Reason:</span> {detail}</div>}
    </div>
  );
}

/** A failure from the payload's errors map, drawn as a failed-feed card. Null message renders nothing. */
export function ErrorLine({ msg, feed = "A feed", since, still }: { msg?: string; feed?: string; since?: string; still?: string }) {
  if (!msg) return null;
  return <FeedFailed feed={feed} since={since} still={still} detail={plainError(msg) || undefined} />;
}

/** A source this install does not have, or has not set up: what it is and how to set it up. Null message renders nothing. */
function NotSetUp({ info }: { info?: Unavailable }) {
  if (!info || !info.message) return null;
  return (
    <div className="flex flex-col gap-1 border-l border-[color:var(--line-2)] pl-3 py-1" data-testid="not-set-up">
      <div className="text-bone text-[14px] font-semibold">{info.title}</div>
      <div className="text-pewter text-[13px] leading-snug">{info.message}</div>
    </div>
  );
}


// ── Day frame (trip / multi-day context) ──

const FRAME_ACCENT = SERIES[3];

export function DayFrameBar({ frame }: { frame: { title: string; day: number; of: number } }) {
  const n = Math.max(1, Math.min(60, frame.of));
  return (
    <div data-section="frame" className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0 rounded-lg px-3.5 py-2.5"
      style={{ background: `linear-gradient(90deg, ${tint(FRAME_ACCENT, 14)}, ${tint(FRAME_ACCENT, 3)} 70%, transparent)`, boxShadow: `inset 0 0 0 1px ${tint(FRAME_ACCENT, 26)}` }}>
      <Compass className="w-4 h-4 shrink-0" strokeWidth={1.8} style={{ color: FRAME_ACCENT }} />
      <span className="text-bone text-[15px] font-semibold min-w-0">{frame.title}</span>
      <Capsule color={FRAME_ACCENT}>Day {frame.day} of {frame.of}</Capsule>
      <span data-mark="segments" role="img" aria-label={`day ${frame.day} of ${frame.of}`} title={`day ${frame.day} of ${frame.of}`}
        className="flex gap-[3px] w-full max-w-[220px] sm:w-[min(220px,24vw)]">
        {Array.from({ length: n }, (_, i) => {
          const d = i + 1;
          const cur = d === frame.day;
          return (
            <span key={i} className="h-[7px] flex-1 rounded-full"
              style={{ background: cur ? "var(--hand)" : d < frame.day ? FRAME_ACCENT : "var(--lead)", boxShadow: cur ? `0 0 8px ${tint("var(--hand)", 55)}` : undefined }} />
          );
        })}
      </span>
    </div>
  );
}


// ── Start on a recommendation ──

const HOUR = 3_600_000;
const DAY_MS = 24 * HOUR;

/**
 * What the Start control on Your call's top pick opens (Pulse ISA ISC-1359, ISC-1405): the first evidence it cites that is an open Achilles
 * entry, which Prioritize cites as ref "A-<entry id>". Prioritize has no Upgrades source (Prioritize.ts: improving LifeOS
 * reaches him through Review alone), so no evidence names an Upgrades record today and none is guessed at; a resolved
 * entry ("R-<id>") is never started. Null when it cites none, so it then draws no Start. Pure.
 */
export function moveStart(rec: Recommendation | null): { kind: Extract<StartKind, "achilles">; id: string } | null {
  for (const e of rec?.evidence ?? []) {
    const ach = /^A-(.+)$/.exec(e.ref?.trim() ?? "");
    if (ach) return { kind: "achilles", id: ach[1]! };
  }
  return null;
}


// ── Blockers ──

/** The one look of every "Show all" and "Show N more" control on Today: a text action with a hairline under it. */
export const MORE_CLASS = "self-start text-[12.5px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] cursor-pointer";

/** His blockers the card shows before "Show all" (Pulse ISA ISC-1367). */
export const BLOCKERS_TOP = 4;

/** The blockers that are his and the ones the assistant is working, in the order the payload ranks them (ISC-1366, ISC-1367). Pure. */
export function splitBlockers(items: Blocker[]): { mine: Blocker[]; theirs: Blocker[] } {
  return { mine: items.filter((b) => b.owner !== "assistant"), theirs: items.filter((b) => b.owner === "assistant") };
}

/**
 * One of his blockers (Pulse ISA ISC-1367, ISC-826): the severity as the edge, the whole title wrapping as it needs (a link to
 * where it lives), its source and age beside it, and its detail opened in place by a click, so no title is ever cut.
 */
function BlockerRow({ b, color, sample, open: initiallyOpen = false }: { b: Blocker; color: string; sample: boolean; open?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const external = b.href.startsWith("http");
  const detail = b.detail ? (looksRaw(b.detail) ? plainError(b.detail) : b.detail) : "";
  const titleCls = "min-w-0 flex-1 basis-[12rem] break-words text-[13.5px] leading-snug hover:underline " + (b.severity === "medium" ? "text-bone font-medium" : "text-halo font-semibold");
  const title = <><Prose text={b.title} />{b.count > 1 && <span className="font-mono text-[12px] text-pewter ml-1.5">×{b.count}</span>}</>;
  return (
    <li data-blocker={b.id} data-owner={b.owner} className="relative flex flex-col gap-1 min-w-0 py-1.5 pl-3 pr-2 rounded-md"
      style={{ background: "linear-gradient(90deg, " + tint(color, 9) + ", " + tint(color, 2) + " 80%)", boxShadow: "inset 0 0 0 1px " + tint(color, 16) }}>
      <span aria-hidden className={"absolute left-0 top-0 bottom-0 w-[3px] rounded-l-md" + (b.severity === "critical" && !sample ? " halo-alarm" : "")} style={{ background: color }} />
      <div data-blocker-row className="flex flex-wrap items-start gap-x-2 gap-y-1 min-w-0">
        {external
          ? <a href={b.href} target="_blank" rel="noreferrer" data-blocker-title className={titleCls}>{title}</a>
          : <Link href={b.href} data-blocker-title className={titleCls}>{title}</Link>}
        <span className="flex items-center gap-2 shrink-0 ml-auto pt-px">
          <Capsule color={SOURCE_ACCENT[b.source]} title={b.severity}>{SOURCE_LABEL[b.source]}</Capsule>
          {b.ts && <span className="font-mono text-[12px] text-pewter">{ago(b.ts)}</span>}
          {detail && (
            <button type="button" data-blocker-detail={b.id} aria-expanded={open} onClick={() => setOpen((v) => !v)}
              title={open ? "Hide the detail" : "Show the detail"} aria-label={open ? "Hide the detail" : "Show the detail"}
              className="inline-flex items-center text-pewter hover:text-halo cursor-pointer">
              <ChevronDown className={"w-3.5 h-3.5 transition-transform " + (open ? "rotate-180" : "")} strokeWidth={1.8} />
            </button>
          )}
        </span>
      </div>
      {open && detail && <div data-blocker-detail-text className="text-pewter text-[12.5px] leading-snug break-words min-w-0"><Prose text={detail} /></div>}
    </li>
  );
}

/**
 * What stands in the way (Pulse ISA ISC-1367): his counts once in the header, then only the blockers that are his, four at
 * most with the rest behind "Show all", each with its whole title, its source and age, and its detail a click away
 * (`details` opens them all, for tests); then one line with what the assistant is working, its critical and high counts
 * (it opens their list in place), and the open findings. With nothing to show the card is one line (ISC-1349).
 */
export function Blockers({ data, error, unavailable, sample, details = false }: { data: TodayPayload["blockers"]; error?: string; unavailable: Record<string, Unavailable>; sample?: SampleTag | null; details?: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const [showTheirs, setShowTheirs] = useState(false);
  const { mine, theirs } = splitBlockers(data.items);
  const shown = showAll ? mine : mine.slice(0, BLOCKERS_TOP);
  const sevOf = (list: Blocker[], s: Blocker["severity"]) => list.filter((b) => b.severity === s).length;
  // A sampled card draws every row in one calm tone: a sample shows what the card holds, never an alarm (Pulse ISA F67).
  const sevColor = (s: Blocker["severity"]) => (sample ? SAMPLE_CALM : SEV_COLOR[s]);
  // His counts, once, in the header: by severity, or one calm "waiting" count for a sample (Pulse ISA F67).
  const counts = sample
    ? [{ key: "waiting", text: mine.length + " waiting", color: SAMPLE_CALM, n: mine.length }]
    : (["critical", "high", "medium"] as const).map((k) => ({ key: k, text: sevOf(mine, k) + " " + k, color: sevColor(k), n: sevOf(mine, k) }));
  const accent = blockersAccent(mine.length, !!sample);
  const theirCrit = sevOf(theirs, "critical"), theirHigh = sevOf(theirs, "high");
  const findings = data.counts.achilles_open;
  const nothing = mine.length === 0 && theirs.length === 0;
  return (
    <Section name="blockers" accent={accent} id="today-blockers" sampled={!!sample}>
      <SectionHead
        title="Blockers"
        icon={sample ? Hourglass : AlertTriangle}
        accent={accent}
        actions={(
          <>
            {!nothing && (
              <span data-blocker-counts className="flex flex-wrap items-center gap-1.5">
                {counts.filter((c) => c.n > 0).map((c) => <Capsule key={c.key} color={c.color} mark="severity">{c.text}</Capsule>)}
              </span>
            )}
            {sample && <SampleMark sample={sample} compact />}
          </>
        )}
      />
      <ErrorLine msg={error} feed="A blocker source" still={data.items.length ? "The blockers below come from the sources that answered." : "Only the sources that answered are counted."} />
      {nothing ? (error ? null : (
        <div data-empty className="flex items-center gap-2 text-ash text-[14px]">
          <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.6} style={{ color: SERIES[2] }} /> Nothing is stuck.
        </div>
      )) : (
        <>
          {mine.length > 0 ? (
            <>
              {/* two to a row at xl, where the card is the full-width band under the stacks */}
              <ul className="grid grid-cols-1 xl:grid-cols-2 items-stretch gap-1.5 min-w-0" data-list="blockers">
                {shown.map((b) => <BlockerRow key={b.id} b={b} color={sevColor(b.severity)} sample={!!sample} open={details} />)}
              </ul>
              {mine.length > BLOCKERS_TOP && (
                <button type="button" data-blockers-toggle onClick={() => setShowAll((v) => !v)} aria-expanded={showAll} className={MORE_CLASS}>
                  {showAll ? "Show the top " + BLOCKERS_TOP : "Show all " + mine.length}
                </button>
              )}
            </>
          ) : (
            <div className="flex items-center gap-2 text-ash text-[14px]">
              <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.6} style={{ color: SERIES[2] }} /> Nothing is waiting on you.
            </div>
          )}
          {sample ? (
            <BlockerSources board={data.counts.board} />
          ) : (theirs.length > 0 || findings !== null) && (
            // One line under his rows: what the assistant is working (it opens their list in place) and the open findings.
            <div data-assistant-line className="flex flex-col gap-1 min-w-0 border-t border-[color:var(--line-1)] pt-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 text-[13px]">
                {theirs.length > 0 && (
                  <button type="button" data-assistant-blockers aria-expanded={showTheirs} onClick={() => setShowTheirs((v) => !v)}
                    className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 text-left text-ash hover:text-halo cursor-pointer">
                    <Bot className="w-4 h-4 shrink-0" strokeWidth={1.7} style={{ color: SOURCE_ACCENT.achilles }} />
                    <span>The assistant is working {countWord(theirs.length, "blocker")}</span>
                    {/* the counts and the chevron wrap as one, so the chevron never sits on a line of its own */}
                    <span className="inline-flex items-center gap-2 whitespace-nowrap">
                      {theirCrit > 0 && <Capsule color={sevColor("critical")}>{theirCrit} critical</Capsule>}
                      {theirHigh > 0 && <Capsule color={sevColor("high")}>{theirHigh} high</Capsule>}
                      <ChevronDown className={"w-3.5 h-3.5 shrink-0 transition-transform " + (showTheirs ? "rotate-180" : "")} strokeWidth={1.8} />
                    </span>
                  </button>
                )}
                {findings !== null && (
                  <Link href="/achilles" data-findings className="ml-auto inline-flex items-center gap-1 whitespace-nowrap text-[12.5px] font-semibold text-ash hover:text-halo">
                    <span className="font-mono" style={{ color: SOURCE_ACCENT.achilles }}>{findings}</span> open findings <ArrowRight className="w-3 h-3" />
                  </Link>
                )}
              </div>
              {showTheirs && (
                <ul className="grid grid-cols-1 xl:grid-cols-2 items-stretch gap-1.5 min-w-0" data-list="assistant-blockers">
                  {theirs.map((b) => <BlockerRow key={b.id} b={b} color={sevColor(b.severity)} sample={false} open={details} />)}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </Section>
  );
}

/** The three places a blocker comes from, in the words a first install reads: what each will put on this card. */
export const BLOCKER_SOURCES: Array<{ source: Blocker["source"]; name: string; href: string; line: (board: number) => string }> = [
  { source: "work", name: "Work board", href: "/work", line: (n) => `${countWord(n, "card")} waiting on something` },
  { source: "achilles", name: "Security audit", href: "/achilles", line: () => "Open findings from your audits will show here" },
  { source: "vigil", name: "Vigil", href: "/vigil", line: () => "System alerts that need you will show here" },
];

/**
 * A sampled Blockers card ends on where its rows come from, one calm line per source, instead of a lone count capsule:
 * it tells a first install what the card will hold and fills the column the card stretches to (Pulse ISA F67, wave 9).
 */
function BlockerSources({ board }: { board: number }) {
  return (
    <div data-blocker-sources className="flex flex-col gap-1.5 border-t border-[color:var(--line-1)] pt-2.5 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Where blockers come from</span>
      <ul className="flex flex-col gap-1.5 min-w-0">
        {BLOCKER_SOURCES.map(({ source, name, href, line }) => (
          <li key={source}>
            <Link href={href} className="flex items-center gap-2.5 rounded-md px-2.5 py-2 min-w-0 hover:brightness-125"
              style={{ background: `linear-gradient(90deg, ${tint(SOURCE_ACCENT[source], 8)}, ${tint(SOURCE_ACCENT[source], 2)} 80%)` }}>
              <Capsule color={SOURCE_ACCENT[source]}>{name}</Capsule>
              <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-ash">{line(board)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}


// ── Your call's answers (F63, F71): the pane is call.tsx ──

/** Rows Needs you shows at most: Review's decisions first, then the cards waiting on him (ISC-1189). */
export const NEEDS_YOU_MAX = 5;

type Send = (path: string, body: Record<string, string>) => Promise<unknown>;

/**
 * A Yes or No (ISC-1190): the answer goes to Review, then a yes starts the work on the Upgrades record the answer names,
 * which is the decision's own record or the one the yes filed. The start makes the record's Work card (Work ISA ISC-143).
 */
export async function answerDecision(d: Decision, yes: boolean, send: Send): Promise<void> {
  const res = (await send("/api/review/decide", { id: d.id, decision: yes ? "y" : "n" })) as { rec?: { upgrade_id?: string | null } } | null;
  const record = res?.rec?.upgrade_id ?? d.upgrade_id;
  if (yes && record) await send("/api/work/start", { kind: "upgrade", id: record });
}

/** Open the plan (ISC-1189): a session on the record shows the plan step by step and waits; Review is answered there. */
export async function openPlan(d: Decision, send: Send): Promise<void> {
  if (d.upgrade_id) await send("/api/work/start", { kind: "upgrade", id: d.upgrade_id });
}

// ── Deliveries ──

const CARRIER_NAME: Record<Carrier, string> = { amazon: "Amazon", ups: "UPS", fedex: "FedEx", usps: "USPS", dhl: "DHL", ontrac: "OnTrac" };

/** One row per arrival: orders with the same items and the same promise collapse, their quantities added. */
export interface DeliveryRow { key: string; when: string; carrier: Carrier | null; merchant: string; shipped: boolean | null; stage: string | null; items: Array<{ title: string; qty: number }>; orders: string[] }
export function deliveryRows(items: Delivery[]): DeliveryRow[] {
  const rows = new Map<string, DeliveryRow>();
  for (const d of items) {
    const key = [d.status, d.carrier ?? "", String(d.shipped), d.items.map((i) => i.title).join("|")].join("·");
    const when = d.status.replace(/^Arriving\s+/i, "")
      .replace(/\b(January|February|March|April|August|September|October|November|December)\b/g, (m) => m.slice(0, 3))
      .replace(/\s+-\s+/g, " – ").replace(/^\w/, (c) => c.toUpperCase());
    const row = rows.get(key);
    if (row) {
      row.orders.push(d.order_id);
      row.items = row.items.map((i, n) => ({ ...i, qty: i.qty + (d.items[n]?.qty ?? 0) }));
    } else rows.set(key, { key, when, carrier: d.carrier, merchant: d.merchant, shipped: d.shipped, stage: d.stage, items: d.items.map((i) => ({ ...i })), orders: [d.order_id] });
  }
  return [...rows.values()];
}

/** The mark a row carries: the carrier's logo once it ships, the store's until then. */
export function deliveryLogo(row: Pick<DeliveryRow, "carrier" | "merchant">): { src: string; alt: string } {
  const c = row.carrier ?? (row.merchant === "amazon" ? "amazon" : null);
  return c ? { src: "/carriers/" + c + ".svg", alt: CARRIER_NAME[c] } : { src: "", alt: row.merchant };
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The day a package arrived, said against today on the principal's calendar: "Delivered today", "Delivered yesterday", "Delivered Dec 3". */
export function deliveredWhen(on: string, today: string): string {
  const days = Math.round((Date.parse(today + "T12:00:00Z") - Date.parse(on + "T12:00:00Z")) / 86_400_000);
  if (days === 0) return "Delivered today";
  if (days === 1) return "Delivered yesterday";
  const [, m, d] = on.split("-").map(Number);
  return "Delivered " + MON[m! - 1] + " " + d;
}

type DeliveryTab = "way" | "delivered";
/** Each tab opens on its first three rows; the rest are one click away (Pulse ISA ISC-1368). */
export const DELIVERIES_SHOWN = 3;

/** One card row: the mark on a white tile, a headline with an optional note, and the items under it. */
function DeliveryLine({ order, logo, title, headline, note, items, orders = 1, accent, linked = true }: {
  order: string; logo: { src: string; alt: string }; title: string; headline: string; note: ReactNode;
  items: Array<{ title: string; qty: number }>; orders?: number; accent: string; linked?: boolean;
}) {
  const lead = items[0];
  // A sampled parcel has no order anywhere, so its row is the same card with nothing to open (Pulse ISA F67).
  const Row = linked ? "a" : "div";
  return (
    <li data-delivery={order}>
      <Row {...(linked ? { href: "https://www.amazon.com/your-orders/order-details?orderID=" + encodeURIComponent(order), target: "_blank", rel: "noreferrer" } : {})}
        className="flex items-center gap-3 rounded-md py-1.5 pl-1.5 pr-3 min-w-0 transition-colors hover:brightness-110"
        style={{ background: "linear-gradient(90deg, " + tint(accent, 10) + ", " + tint(accent, 2) + " 80%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}>
        <span title={title} className="flex items-center justify-center w-[60px] h-[34px] shrink-0 rounded-md bg-white px-2">
          {logo.src ? <img src={logo.src} alt={logo.alt} className="max-h-[22px] max-w-[52px] w-auto h-auto object-contain" /> : <Package className="w-5 h-5 text-zinc-500" />}
        </span>
        <span className="flex flex-col min-w-0 flex-1">
          <span className="flex items-baseline gap-2 min-w-0">
            <span className="text-halo text-[14.5px] font-semibold leading-snug whitespace-nowrap">{headline}</span>
            {note}
          </span>
          <span className="text-ash text-[13px] leading-snug truncate" title={items.map((i) => (i.qty > 1 ? i.qty + "× " : "") + i.title).join(", ")}>
            {lead ? (lead.qty > 1 ? lead.qty + "× " : "") + lead.title : "An order"}
            {items.length > 1 ? " and " + (items.length - 1) + " more" : ""}
            {orders > 1 ? " · " + orders + " orders" : ""}
          </span>
        </span>
      </Row>
    </li>
  );
}

/** The row under a capped tab: "Show all N" to open the rest in place, "Show fewer" to fold them again. */
function MoreRow({ tab, all, count, onToggle }: { tab: DeliveryTab; all: boolean; count: number; onToggle: () => void }) {
  return (
    <li>
      <button type="button" data-more={tab} aria-expanded={all} onClick={onToggle} className={MORE_CLASS}>
        {all ? "Show fewer" : "Show all " + count}
      </button>
    </li>
  );
}

export function Deliveries({ data, error, unavailable, sample, tab: initialTab = "way", today }: { data: Deliveries | null | undefined; error?: string; unavailable?: Unavailable; sample?: SampleTag | null; tab?: DeliveryTab; today?: string }) {
  const day = today ?? zonedDayKey();
  const accent = ACCENT.deliveries;
  const [tab, setTab] = useState<DeliveryTab>(initialTab);
  const [all, setAll] = useState(false);
  const rows = data ? deliveryRows(data.items) : [];
  const delivered = data?.delivered ?? [];
  const tabs: Array<{ key: DeliveryTab; label: string; count: number }> = [
    { key: "way", label: "On the way", count: rows.length },
    { key: "delivered", label: "Delivered", count: delivered.length },
  ];
  const switcher = data ? (
    <span role="tablist" aria-label="Deliveries" className="inline-flex items-center gap-0.5 rounded-md p-0.5" style={{ boxShadow: "inset 0 0 0 1px " + tint(accent, 22) }}>
      {tabs.map((t) => {
        const on = tab === t.key;
        return (
          <button key={t.key} type="button" role="tab" aria-selected={on} data-tab={t.key} onClick={() => { setTab(t.key); setAll(false); }}
            className={"inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[12px] font-medium transition-colors " + (on ? "text-halo" : "text-pewter hover:text-ash")}
            style={on ? { background: tint(accent, 18) } : undefined}>
            {t.label}<span className="tabular-nums" style={{ color: on ? accent : undefined }}>{t.count}</span>
          </button>
        );
      })}
    </span>
  ) : undefined;
  const quiet = (text: string) => (
    <div data-empty className="flex items-center gap-2 text-ash text-[14px]">
      <CheckCircle2 className="w-4 h-4" strokeWidth={1.6} style={{ color: SERIES[2] }} /> {text}
    </div>
  );
  return (
    <Section name="deliveries" accent={accent} id="today-deliveries" sampled={!!sample}>
      <SectionHead title="Deliveries" icon={Package} accent={accent} actions={sample ? <>{switcher}<SampleMark sample={sample} compact /></> : switcher} />
      <ErrorLine msg={error} feed="Deliveries" still="Incoming orders show again on the next good refresh." />
      {!data ? (unavailable && !error ? <div className="text-ash text-[13.5px]">{unavailable.title}. {unavailable.message}</div> : null)
        : tab === "delivered" ? (
          delivered.length === 0 ? quiet("Nothing delivered in the last two weeks.") : (
            <ul className="flex flex-col gap-2" data-list="delivered">
              {(all ? delivered : delivered.slice(0, DELIVERIES_SHOWN)).map((d) => (
                <DeliveryLine key={d.order_id + d.delivered_on + d.items.map((i) => i.title).join("|")} order={d.order_id} accent={accent} linked={!sample}
                  logo={deliveryLogo({ carrier: null, merchant: d.merchant })} title={"Delivered " + d.delivered_on}
                  headline={deliveredWhen(d.delivered_on, day)} note={null} items={d.items} />
              ))}
              {delivered.length > DELIVERIES_SHOWN && <MoreRow tab="delivered" all={all} count={delivered.length} onToggle={() => setAll((v) => !v)} />}
            </ul>
          )
        ) : rows.length === 0 ? quiet("Nothing on the way.") : (
          <ul className="flex flex-col gap-2" data-list="way">
            {(all ? rows : rows.slice(0, DELIVERIES_SHOWN)).map((r) => (
              <DeliveryLine key={r.key} order={r.orders[0]!} accent={accent} linked={!sample} logo={deliveryLogo(r)} items={r.items} orders={r.orders.length} headline={r.when}
                title={r.carrier ? "Shipping with " + CARRIER_NAME[r.carrier] : r.shipped === false ? "Not shipped yet" : "Carrier not known yet"}
                note={r.shipped === false ? <span className="text-pewter text-[11.5px] whitespace-nowrap">not shipped yet</span>
                  : r.shipped === true ? <span className="text-pewter text-[11.5px] whitespace-nowrap">{(r.stage ?? "Shipped").toLowerCase()}</span> : null} />
            ))}
            {rows.length > DELIVERIES_SHOWN && <MoreRow tab="way" all={all} count={rows.length} onToggle={() => setAll((v) => !v)} />}
          </ul>
        )}
      {data?.stale && <div className="text-pewter text-[11.5px]">As of {fmtClock(data.as_of)}; the refresh is behind.</div>}
    </Section>
  );
}


// ── Board totals ──

/**
 * The open work by state, each in the colour its column has on /work. A sampled board (`calm`) draws its blocked part in
 * the slate track instead of the alarm, since a sample never wears alarm colours (Pulse ISA F67).
 */
export function workParts(counts: Record<string, number>, calm = false): Part[] {
  return [
    { key: "running", label: "In progress", value: counts["In-Progress"] ?? 0, color: statusAccent("in-progress") },
    { key: "queued", label: "Queued", value: counts["Queued"] ?? 0, color: statusAccent("queued") },
    { key: "review", label: "In review", value: counts["In-Review"] ?? 0, color: statusAccent("in-review") },
    { key: "blocked", label: "Blocked", value: counts["Blocked"] ?? 0, color: calm ? SAMPLE_CALM : statusAccent("blocked") },
  ];
}


// ── In motion (F63) ──

const MOTION_STATE: Record<string, { text: string; color: string }> = {
  starting: { text: "Starting", color: statusAccent("ready") },
  working: { text: "Working", color: statusAccent("in-progress") },
  running: { text: "Running", color: statusAccent("in-progress") },
  "needs you": { text: "Needs you", color: statusAccent("needs-human") },
  done: { text: "Done", color: statusAccent("done") },
  error: { text: "Stopped", color: statusAccent("blocked") },
  closed: { text: "Closed", color: statusAccent("done") } };

/** Rows In motion shows before saying how many more there are (Pulse ISA ISC-1348). */
export const MOTION_MAX = 6;

/**
 * What is moving (ISC-1192, Pulse ISA ISC-1370): sessions and cards from the last day, one line each with its state, title
 * and age, six at most, then the board's totals behind one link.
 */
export function InMotion({ motion, work, error, unavailable, sample, now = Date.now() }: { motion: MotionRow[] | null; work: TodayPayload["work"]; error?: string; unavailable?: Unavailable; sample?: SampleTag | null; now?: number }) {
  const parts = work ? workParts(work.counts, !!sample) : [];
  const open = parts.reduce((s, p) => s + p.value, 0);
  const rows = motion ?? [];
  const more = rows.length - MOTION_MAX;
  return (
    <Section name="motion" accent={ACCENT.work} id="today-work" sampled={!!sample}>
      <SectionHead title="In motion" icon={Flame} accent={ACCENT.work} meta={rows.length ? "Last 24 hours" : undefined}
        actions={sample ? <SampleMark sample={sample} compact /> : undefined} />
      <ErrorLine msg={error} feed="The work board" still={rows.length ? "The rows below are from its last good read." : "Nothing can show until it reads again."} />
      <NotSetUp info={unavailable} />
      {motion && rows.length === 0 && <div data-empty className="text-ash text-[14px]">Nothing has moved in the last day.</div>}
      {rows.length > 0 && (
        <ul className="flex flex-col min-w-0" data-list="motion">
          {rows.slice(0, MOTION_MAX).map((r) => {
            const st = MOTION_STATE[r.state] ?? { text: cap(r.state), color: SERIES[7] };
            const hours = r.at ? (now - Date.parse(r.at)) / HOUR : null;
            const full = displayTitle(r.title) + (r.detail && r.kind === "session" ? " · " + r.detail : "");
            const body = (
              <>
                <span className="inline-flex items-center gap-1 shrink-0 w-[78px] font-mono text-[12px]" style={{ color: st.color }}><Dot color={st.color} size={6} />{st.text}</span>
                {/* one line from sm up; on a phone two lines, so a title is more than its first two words (ISC-814: the whole text is in
                    the row's title). The clamp sits on a span inside the flex item: a flex item's -webkit-box is blockified, which cuts
                    the third line without drawing the ellipsis. */}
                <span className="min-w-0 flex-1">
                  <span data-motion-title className="line-clamp-2 break-words sm:line-clamp-none sm:block sm:truncate text-[13.5px] text-bone font-semibold group-hover:text-halo"><Prose text={displayTitle(r.title)} /></span>
                </span>
                {r.at && (
                  <span className="inline-flex items-center gap-1 shrink-0 font-mono text-[12px] text-pewter">
                    <ArcMark frac={hours === null ? 0 : Math.max(0.05, 1 - hours / 24)} color={ACCENT.work} size={12} />{ago(r.at, now)}
                  </span>
                )}
              </>
            );
            const cls = "flex items-center gap-2 py-1 px-1 rounded-md min-w-0 group";
            return (
              <li key={r.key} data-motion={r.kind} data-state={r.state} title={full}>
                {r.href ? <a href={r.href} target="_blank" rel="noreferrer" className={cls}>{body}</a> : <div className={cls}>{body}</div>}
              </li>
            );
          })}
        </ul>
      )}
      {more > 0 && <Link href="/work" data-more="motion" className="self-start text-[12.5px] font-semibold text-ash hover:text-halo">{more} more on Work</Link>}
      {work && open > 0 && (
        <Link href="/work" className="flex flex-col gap-1.5 pt-1 hover:brightness-125" data-board-totals>
          <span className="font-mono text-[12px] text-pewter">On the board: {work.counts["In-Progress"] ?? 0} labelled in progress · {work.counts["Queued"] ?? 0} queued</span>
          <SegmentBar name="work-state" parts={parts} height={6} label={open + " open: " + parts.map((p) => p.label + " " + p.value).join(", ")} />
        </Link>
      )}
    </Section>
  );
}

// ── Kept for the strip: the check-in's colours and last night's finished nights ──

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** How fresh a reading is, as a colour: today's reads green, aging gold, stale warn (a nudge), never pewter. */
export const TIER_COLOR: Record<MoodDim["tier"], string> = { fresh: SERIES[2], aging: SERIES[3], stale: "var(--warn)", never: "var(--pewter)" };
/** Each dimension its own series colour, in the order the check-in lists them. */
const DIM_SERIES = [SERIES[4], SERIES[3], SERIES[1], SERIES[5], SERIES[2], SERIES[6], SERIES[7], SERIES[0]];

/** Each rating dimension's colour, by its place in the check-in's list. */
export function dimColors(dims: MoodDim[]): Map<string, string> {
  return new Map(dims.filter((d) => d.kind === "rating").map((d, i) => [d.dim, DIM_SERIES[i % DIM_SERIES.length]!]));
}

/**
 * The nights a spark draws, ending on last night. The newest file can be a night still being recorded (no score, no
 * readiness, a few minutes of sleep); trailing days like that are left off so the newest point is last night. Missing
 * calendar days stay in as empty points, so the window is the one the points actually cover.
 */
export function finishedNights(series: HealthDay[]): HealthDay[] {
  let end = series.length;
  while (end > 0 && series[end - 1]!.sleep_score === null && series[end - 1]!.readiness === null) end--;
  const done = series.slice(0, end);
  if (done.length < 2) return done;
  const byDate = new Map(done.map((d) => [d.date, d]));
  const t0 = Date.parse(done[0]!.date + "T00:00:00Z");
  const t1 = Date.parse(done[done.length - 1]!.date + "T00:00:00Z");
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return done;
  const out: HealthDay[] = [];
  for (let t = t0; t <= t1 && out.length < 31; t += DAY_MS) {
    const key = new Date(t).toISOString().slice(0, 10);
    out.push(byDate.get(key) ?? { date: key, sleep_score: null, readiness: null, sleep_h: null, hrv: null, steps: null });
  }
  return out;
}

// ── The layout: three independent column stacks over one full-width band ──

/** Where each card stands: its column at xl (5/4/3) and its place in the one reading order below xl (Pulse ISA ISC-1350). */
export const TODAY_ORDER = ["todo", "week", "call", "house", "motion", "deliveries", "blockers"] as const;
export type TodaySlot = (typeof TODAY_ORDER)[number];
export const TODAY_COLUMNS: ReadonlyArray<ReadonlyArray<TodaySlot>> = [["todo", "call"], ["week", "motion"], ["house", "deliveries"]];
/** The cards that run the full width under the three stacks at xl. */
export const TODAY_BAND: ReadonlyArray<TodaySlot> = ["blockers"];
const ORDER_CLASS: Record<TodaySlot, string> = {
  todo: "order-1", week: "order-2", call: "order-3", house: "order-4", motion: "order-5", deliveries: "order-6", blockers: "order-7" };

/**
 * The page under the strip (Pulse ISA ISC-1344, ISC-1350): at xl three columns, 5/4/3, each an independent stack aligned at
 * the top, so no card is stretched to end level with another (To do, Your call · Calendar, In motion · House, Deliveries; ISC-1406),
 * and Blockers as one band across the full width under them, where his rows sit two to a row. Below xl the columns
 * dissolve and the cards fall into one reading order, two to a row from md and one below: To do, Calendar, Your call,
 * House, then the rest, Blockers last. A slot whose card draws nothing takes no place.
 */
export function TodayGrid({ cards }: { cards: Partial<Record<TodaySlot, ReactNode>> }) {
  const slot = (name: TodaySlot, extra = "") => Children.count(cards[name]) > 0 && (
    <div key={name} data-slot={name} className={ORDER_CLASS[name] + " xl:order-none min-w-0 empty:hidden" + extra}>{cards[name]}</div>
  );
  return (
    <div data-today-grid className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,3fr)] items-start gap-x-6 gap-y-5 min-w-0">
      {TODAY_COLUMNS.map((col, i) => (
        <div key={i} data-column={i + 1} className="contents xl:flex xl:flex-col xl:gap-5 xl:min-w-0">
          {col.map((name) => slot(name))}
        </div>
      ))}
      {TODAY_BAND.map((name) => slot(name, " xl:col-span-3"))}
    </div>
  );
}
