"use client";
/** Vigil — the monitoring layer's own instrument. @version 0.0.7.0
 *
 * Reading order IS the design (Direction.md v3, council of four, 2026-09-24):
 *   is it alive and what needs me (one verdict sentence) → what arrived (one stream, events and routing decisions) → who
 *   fell silent (the roll call of every emitter)
 *   → the breakdowns, one tab each (activity, timeline, routing, ticks, store, raw).
 *
 * The page polls every 15 s; tick age and the countdown move every second on the page's own clock.
 *
 * The theme sans for every sentence, name and label; mono only for figures, times
 * and ids. Colour only where it carries state. Sort, not colour, is the primary signal.
 *
 * The page codes against the /api/vigil v2 contract and degrades honestly.
 * A field the API does not serve is named as missing — never faked, never
 * crashed over. Where a band can be rebuilt from data that IS present (the
 * raw event list), the band says so in its own footnote rather than passing
 * a derivation off as the real thing.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { SEV_TONE, STATE_TONE, VigilGlance } from "./VigilViews";
import { Gauge, PageHeader, PageShell, Pill, type Dim } from "@/components/ui/chrome";
import { useApi } from "@/lib/api";
import { fmtClock, fmtDateTime, zonedHour } from "@/lib/time";
import { liveReadWords } from "./liveRead";
import { chipDotColor, neverTickedWords } from "./firstRead";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { SampledCards, useSampledCards } from "@/app/atlas/atlasMarks";
import { sampleOf } from "@/lib/samples";

/* ──────────────────────────── contract ──────────────────────────── */

type EmitterState = "never" | "error" | "quiet" | "watching" | "live" | "not_installed";

interface VEvent {
  id?: string; ts: string; source: string; kind: string; severity: string;
  title?: string; summary?: string; ref?: string | null; dedup_key?: string;
  meta?: { state_inputs?: StateInputs } | null;
}
interface Store { configured?: boolean; reachable?: boolean; rows?: number | null; checked_at?: string | null; latency_ms?: number | null; query_ms?: number | null; rows_1h?: number | null; rows_24h?: number | null; oldest_ts?: string | null; newest_ts?: string | null; db_size_bytes?: number | null; emitters?: number | null; events_per_minute_1h?: number | null; events_per_minute_24h?: number | null }
interface Database { store?: Store | null; probes?: Array<{ ts: string; ok: boolean; latency_ms: number | null; query_ms: number | null; rows: number | null }> | null; outbox?: { rows?: number | null; rows_1h?: number | null; rows_24h?: number | null; bytes?: number | null; oldest_ts?: string | null; newest_ts?: string | null; pulled_rows?: number | null } | null; api?: { compose_ms?: number | null; cached?: boolean | null } | null }
interface Health {
  tick_age_minutes?: number | null; tick_stale?: boolean; tick_reason?: string | null;
  runs_24h?: number | null; expected_runs_24h?: number | null; store?: Store | null;
  texts_24h?: number | null; text_ceiling?: number | null; digest_pending?: number | null;
  held_24h?: number | null; failed_24h?: number | null;
}
interface ApiEmitter {
  source: string; state?: EmitterState; count_1h?: number | null; count_24h?: number | null;
  per_hour?: number | null; last_age_minutes?: number | null; expected_cadence_minutes?: number | null;
  last_read?: { ok?: boolean; ts?: string | null; error?: string | null; not_installed?: string | null } | null;
  tempo_24h?: number[] | null;
}
interface Bucket { hour_start: string; info?: number; low?: number; medium?: number; high?: number; critical?: number }
type StateInputs = Record<string, { read?: boolean; age_minutes?: number | null }>;
interface LedgerRow {
  ts: string; decision?: string; reason?: string | null;
  event?: { id?: string; source?: string; severity?: string; title?: string } | null;
  state_inputs?: StateInputs | null;
}
interface LegacySource {
  source: string; count_1h: number; count_24h: number; per_hour: number;
  last_age_minutes: number; expected_cadence_minutes: number | null; quiet: boolean;
}
/** The strip above the verdict. Every figure is computed by /api/vigil; the page only formats. */
interface Stats {
  window?: { start?: string; end?: string; minutes?: number } | null;
  per_minute_60?: number[] | null; peak_per_minute?: number | null;
  count_1h?: number | null; per_hour?: number | null; events_per_minute?: number | null;
  count_24h?: number | null; events_per_minute_24h?: number | null; events_per_hour_24h?: number | null;
  emitters?: { reading_cleanly?: number | null; registered?: number | null } | null;
  busiest_24h?: { source: string; count: number; share?: number | null } | null;
  last_event?: { ts: string; source: string; age_minutes: number } | null;
}
/** One adapter's read on one tick (ISC-65). */
interface Ping { name: string; ok: boolean; error?: string; events: number; ms: number }
/** A tick row. Ticks recorded before ISC-65 carry only ts, so pings is null. */
interface PingTick {
  ts: string; duration_ms?: number | null; collected?: number | null; routed?: number | null;
  baseline?: boolean; dry_run?: boolean; error?: string | null; pings?: Ping[] | null;
}
interface Pings { interval_seconds?: number | null; registered?: string[] | null; ticks?: PingTick[] | null }
interface KindRow { kind: string; count_1h: number; count_24h: number; by_severity_24h?: Record<string, number> | null; last_ts?: string | null }
type Decision3 = "sent" | "held" | "failed";
interface Kinds {
  rows?: KindRow[] | null; total_1h?: number | null; total_24h?: number | null;
  notifications?: Partial<Record<Decision3, { count_1h: number; count_24h: number }>> | null;
}
interface FeedRow {
  id: string; ts: string; type: "event" | "notification"; source: string; kind: string; severity: string;
  title: string; summary?: string | null; decision?: Decision3 | null; reason?: string | null;
  subject?: { id?: string; source: string; severity: string; kind: string; title: string } | null;
}
interface Clock { last_tick_ts?: string | null; interval_seconds?: number | null; next_at?: string | null; served_at?: string | null }
interface Payload {
  database?: Database | null;
  pings?: Pings | null;
  kinds?: Kinds | null;
  feed?: FeedRow[] | null;
  clock?: Clock | null;
  health?: Health | null;
  stats?: Stats | null;
  emitters?: ApiEmitter[] | null;
  counts?: { by_source?: Record<string, number>; by_severity?: Record<string, number>; by_kind?: Record<string, number> } | null;
  timeline?: Bucket[] | null;
  ledger?: LedgerRow[] | null;
  events?: VEvent[] | null;
  /** Retired by the v2 contract; read only as the emitters fallback. */
  sources?: LegacySource[] | null;
  tick?: { stale?: boolean; age_minutes?: number | null; reason?: string | null; never_ran?: boolean } | null;
  /** False, with a reason, on a Vigil that has not started yet: the page draws an invitation, not an alarm. */
  configured?: boolean;
  reason?: string;
  digest_pending?: number | null;
  held_24h?: number | null;
}

/* ──────────────────────────── constants ──────────────────────────── */

const HOUR = 3_600_000;
const SELF = "vigil"; // Vigil's own heartbeat: half ink, out of every total.
const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
type Severity = (typeof SEVERITIES)[number];

/** Severity ramp in Halo: flare is the alarm (critical full, high softened), medium is the
    instrument white, low and info step down through ash and pewter. Tokens only. */
const SEV_COLOR: Record<string, string> = SEV_TONE; // F44 ISC-1078: severity in colour (VigilViews)
const STATE_ORDER: Record<EmitterState, number> = { never: 0, error: 1, quiet: 2, watching: 3, live: 4, not_installed: 5 };
const STATE_COLOR: Record<EmitterState, string> = STATE_TONE;
/** A token at a given strength, for fills and traces (never text). */
const tint = (token: string, pct: number) => `color-mix(in srgb, ${token} ${pct.toFixed(1)}%, transparent)`;
const DECISION_DIM: Record<string, Dim> = {
  failed: "err", held: "neutral", sent: "neutral", text: "neutral", digest: "blue", dashboard: "neutral",
};
/** State inputs read this long ago are amber; unread is red. */
const STATE_INPUT_AMBER_MINUTES = 240;

/* Type (Direction v3): the theme sans for every sentence, name and label; mono only for
   figures, times and ids. Sizes 24 verdict · 15 body · 13.5 figures · 13 captions.
   Section heads are <h2>, which pulse-typography.css sets in the display face. */
const SANS = "var(--jura)";
const MONO = "var(--mono)";
/** The page's answer, Halo's "move" heading: Jura 700, halo white, a faint glow. */
const VERDICT: CSSProperties = { fontFamily: SANS, fontSize: "clamp(22px, 2.4vw, 32px)", fontWeight: 700, lineHeight: 1.2, letterSpacing: "-0.005em", textWrap: "balance", textShadow: "0 0 18px color-mix(in srgb, var(--glow) 25%, transparent)" } as CSSProperties;
/** Column heads and small labels: sentence case, pewter, no letterspacing. */
const LABEL: CSSProperties = { fontFamily: SANS, fontSize: 12.5, fontWeight: 600, color: "var(--pewter)", whiteSpace: "nowrap", flex: "none" };
/** A readout figure in the Activity tab: Halo's light numeral. */
const STAT: CSSProperties = { fontFamily: SANS, fontSize: 30, fontWeight: 300, fontVariantNumeric: "tabular-nums", lineHeight: 1.2, letterSpacing: "-0.01em" };
const BODY: CSSProperties = { fontFamily: SANS, fontSize: 15, fontWeight: 600, lineHeight: 1.45 };
/** Figures: counts, ages, clocks. Tabular so columns of them align. */
const FIG: CSSProperties = { fontFamily: MONO, fontSize: 13, fontWeight: 400, fontVariantNumeric: "tabular-nums" };
const CELL: CSSProperties = { ...BODY, padding: "8px 12px 8px 0", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", verticalAlign: "middle" };
const NUM: CSSProperties = { ...CELL, ...FIG, textAlign: "right", paddingRight: 16 };
const NOWRAP: CSSProperties = { whiteSpace: "nowrap" };
/** A narrative cell: wraps to two lines at its column width, then clips.
    The clamp lives on an inner box — `display: -webkit-box` on a <td> takes the cell
    out of the table formatting context and the columns collapse. */
const WRAP2: CSSProperties = { ...BODY, padding: "7px 10px 7px 0", verticalAlign: "top", whiteSpace: "normal" };
const CLAMP2: CSSProperties = {
  display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden",
} as CSSProperties;
/** State inputs carry four readings in a narrow column, so they get a third line. */
const CLAMP3: CSSProperties = { ...CLAMP2, WebkitLineClamp: 3 } as CSSProperties;
/** Rows carry their own hairline, so a run of like rows can read as one block. */
const HAIRLINE = "1px solid var(--line-1)";
/** The left flare tick that lifts a critical row out of a run of similar ones. Halo turns the
    tick flare, never the whole row, so the wash is gone. */
const CRIT_RULE = "inset 3px 0 0 var(--flare)";
const CRIT_WASH = "transparent";
/** Room for that left rule, matched on the header so the column stays aligned. */
const FIRST: CSSProperties = { paddingLeft: 10 };

/* ──────────────────────────── formatting ──────────────────────────── */

function ageText(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes)) return "—";
  if (minutes < 1) return "<1m";
  if (minutes < 90) return `${Math.round(minutes)}m`;
  const hours = minutes / 60;
  if (hours < 48) return `${hours < 10 ? hours.toFixed(1).replace(/\.0$/, "") : Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}
/** 24-hour clock everywhere in LifeOS. */
function clock(iso: string | null | undefined): string {
  return fmtClock(iso);
}
/** Two-digit hour ("07") of an instant in the principal's zone. */
function hourLabel(w: string | number): string {
  return String(zonedHour(w)).padStart(2, "0");
}
function count(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : value.toLocaleString("en-US");
}

/** A served rate, cut (never rounded) to three decimals. A quiet hour must read as quiet:
    0.2 stays 0.2, 7/60 shows as 0.116 rather than 0.12, and anything under a thousandth says so. */
function rate(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "—";
  if (value === 0) return "0";
  // The 1e-9 only absorbs binary float error (0.57 * 1000 is 569.999…); it cannot lift a real value a step.
  const cut = Math.floor(value * 1000 + 1e-9) / 1000;
  return cut === 0 ? "<0.001" : String(cut);
}

/** A number and its unit, welded into one nowrap run so they never break apart. */
function Num({ value, unit, tone }: { value: ReactNode; unit?: string; tone?: string }) {
  return (
    <span style={{ whiteSpace: "nowrap", fontFamily: MONO, fontVariantNumeric: "tabular-nums", fontSize: "0.9em", fontWeight: 400, color: tone }}>
      {value}
      {unit && <span style={{ opacity: 0.6 }}>{unit}</span>}
    </span>
  );
}

/* ──────────────────────────── normalisation ──────────────────────────── */

interface Row {
  source: string; state: EmitterState;
  count1h: number | null; count24h: number | null; perHour: number | null;
  lastAgeMinutes: number | null; cadenceMinutes: number | null;
  lastReadError: string | null; lastReadAt: string | null;
  /** 24 hourly counts, oldest first; null means that hour is outside what we can see. */
  tempo: Array<number | null>;
  tempoIsDerived: boolean;
  isSelf: boolean;
}

/** Hourly buckets for one source, from the raw event list. Hours we cannot see stay null. */
function deriveTempo(events: VEvent[], source: string, now: number, coveredFrom: number): Array<number | null> {
  const nowHour = Math.floor(now / HOUR);
  const tempo: Array<number | null> = Array.from({ length: 24 }, (_, i) => (i < coveredFrom ? null : 0));
  for (const event of events) {
    if (event.source !== source) continue;
    const ms = Date.parse(event.ts);
    if (!Number.isFinite(ms)) continue;
    const index = 23 + (Math.floor(ms / HOUR) - nowHour);
    if (index >= coveredFrom && index <= 23) tempo[index] = (tempo[index] ?? 0) + 1;
  }
  return tempo;
}

/** The oldest hour the loaded event list actually reaches. Everything before it is unknown, not zero. */
function coverageFrom(events: VEvent[], now: number): number {
  const stamps = events.map((event) => Date.parse(event.ts)).filter((ms) => Number.isFinite(ms));
  if (stamps.length === 0) return 24;
  const oldestHour = Math.floor(Math.min(...stamps) / HOUR);
  return Math.min(24, Math.max(0, 23 + (oldestHour - Math.floor(now / HOUR))));
}

function buildRows(data: Payload, events: VEvent[], now: number): { rows: Row[]; fromRegistry: boolean } {
  const coveredFrom = coverageFrom(events, now);
  const fromRegistry = Array.isArray(data.emitters);
  // Before Vigil's first tick no emitter has had a chance to post, so none is "never": they are simply not running yet.
  const notStarted = data.tick?.never_ran === true;
  const source: ApiEmitter[] = fromRegistry
    ? (data.emitters as ApiEmitter[])
    : (data.sources ?? []).map((legacy) => ({
        source: legacy.source,
        state: (legacy.quiet ? "quiet" : "live") as EmitterState,
        count_1h: legacy.count_1h, count_24h: legacy.count_24h, per_hour: legacy.per_hour,
        last_age_minutes: legacy.last_age_minutes, expected_cadence_minutes: legacy.expected_cadence_minutes,
      }));

  const rows = source.map<Row>((emitter) => {
    const served = Array.isArray(emitter.tempo_24h) && emitter.tempo_24h.length === 24;
    const served_state: EmitterState = emitter.state
      ?? (emitter.last_age_minutes == null ? "never"
        : emitter.expected_cadence_minutes != null && emitter.last_age_minutes > 2 * emitter.expected_cadence_minutes ? "quiet"
        : "live");
    const state: EmitterState = notStarted && served_state === "never" ? "not_installed" : served_state;
    return {
      source: emitter.source,
      state,
      count1h: emitter.count_1h ?? null,
      count24h: emitter.count_24h ?? null,
      perHour: emitter.per_hour ?? null,
      lastAgeMinutes: state === "never" ? null : emitter.last_age_minutes ?? null,
      cadenceMinutes: emitter.expected_cadence_minutes ?? null,
      lastReadError: emitter.last_read && emitter.last_read.ok === false && state !== "not_installed" ?(emitter.last_read.error ?? "read failed") : null,
      lastReadAt: emitter.last_read?.ts ?? null,
      tempo: served ? (emitter.tempo_24h as number[]).slice(0, 24) : deriveTempo(events, emitter.source, now, coveredFrom),
      tempoIsDerived: !served,
      isSelf: emitter.source === SELF,
    };
  });

  rows.sort((a, b) =>
    STATE_ORDER[a.state] - STATE_ORDER[b.state]
    || (b.count24h ?? -1) - (a.count24h ?? -1)
    || a.source.localeCompare(b.source));
  return { rows, fromRegistry };
}

/** The ledger, from the notification records in the event list, when the API serves no ledger. */
function deriveLedger(events: VEvent[]): LedgerRow[] {
  return events
    .filter((event) => event.kind === "notification")
    .slice(0, 20)
    .map((event) => {
      const tail = (event.dedup_key ?? "").split(":").pop() ?? "";
      const title = (event.title ?? "").toLowerCase();
      const decision = ["failed", "held", "sent"].includes(tail) ? tail
        : title.includes("failed") ? "failed"
        : title.includes("held") ? "held"
        : "sent";
      return {
        ts: event.ts,
        decision,
        reason: event.summary ?? null,
        event: { id: event.ref ?? undefined, source: event.source, severity: event.severity, title: event.title },
        state_inputs: event.meta?.state_inputs ?? null,
      };
    });
}

/** 24 hourly severity buckets from the raw event list, when the API serves no timeline. */
function deriveTimeline(events: VEvent[], now: number): Bucket[] {
  const nowHour = Math.floor(now / HOUR);
  const buckets: Bucket[] = Array.from({ length: 24 }, (_, i) => ({
    hour_start: new Date((nowHour - 23 + i) * HOUR).toISOString(),
    critical: 0, high: 0, medium: 0, low: 0, info: 0,
  }));
  for (const event of events) {
    const ms = Date.parse(event.ts);
    if (!Number.isFinite(ms)) continue;
    const index = 23 + (Math.floor(ms / HOUR) - nowHour);
    if (index < 0 || index > 23) continue;
    const key = (SEVERITIES as readonly string[]).includes(event.severity) ? (event.severity as Severity) : "info";
    buckets[index][key] = (buckets[index][key] ?? 0) + 1;
  }
  return buckets;
}

/** Vigil's own liveness row. Its notifications are not heartbeats: they are what the tick decided. */
function isHeartbeat(event: VEvent): boolean {
  return event.source === SELF && (event.kind === "heartbeat" || event.title === "Vigil heartbeat" || (event.dedup_key ?? "").startsWith("vigil:heartbeat:"));
}

/** The activity feed, from the raw event list, when the API serves no feed. */
function deriveFeed(events: VEvent[]): FeedRow[] {
  const byId = new Map(events.map((event) => [event.id, event]));
  return events.filter((event) => !isHeartbeat(event)).slice(0, 100).map<FeedRow>((event) => {
    const match = event.source === SELF && event.kind === "notification" ? (event.title ?? "").match(/(sent|held|failed)$/) : null;
    const decision = (match?.[1] ?? null) as Decision3 | null;
    const subject = decision && event.ref ? byId.get(event.ref) : undefined;
    return {
      id: event.id ?? `${event.ts}:${event.source}`, ts: event.ts, type: decision ? "notification" : "event",
      source: event.source, kind: event.kind, severity: event.severity, title: event.title ?? event.summary ?? "Event",
      summary: event.summary ?? null, decision, reason: decision ? event.summary ?? null : null,
      subject: decision ? { source: subject?.source ?? "unknown", severity: subject?.severity ?? "info", kind: subject?.kind ?? "unknown", title: subject?.title ?? "event no longer in the list" } : null,
    };
  });
}

/** What a feed row is ABOUT: a notification files under the event it decided on. */
function about(row: FeedRow): { source: string; kind: string; severity: string } {
  return row.subject ? { source: row.subject.source, kind: row.subject.kind, severity: row.subject.severity } : row;
}

/** A read's duration, in the unit that keeps it short. */
function msText(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

/** m:ss for a countdown, h:mm:ss past an hour. */
function mss(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** "2m 14s", "48s", "1h 3m": an age that visibly moves every second. */
function secondsAge(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** A wall clock that re-renders only the component that asks for it, once a second. */
function useSecond(): number {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setT(Date.now()), 1000); return () => clearInterval(id); }, []); // not-data: the age readout ticks each second
  return t;
}

/** How long a new tick or event keeps its "new" marker. The flash is motion; the marker is not. */
const FRESH_MS = 90_000;
/** How often the page asks /api/vigil while it is visible. A compose takes about 0.9 s and its inputs change per tick (five minutes), so a faster poll only burns the daemon (ISC-57). */
const POLL_MS = 15_000;
/** Consecutive failed reads before the verdict turns red; until then the last good data stays up. */
const MISSES_BEFORE_ERROR = 3;
/** Stream rows shown before "show more": enough to read, few enough that the emitters stay in reach below. */
const FEED_FOLD = 12;

/** Raw events in the Raw tab, heartbeat included, so their shape is visible. */
const LATEST_COUNT = 16;
/** The breakdowns below the stream, one tab each. Every figure the API serves stays reachable here. */
const TABS = [
  { id: "activity", label: "Activity" },
  { id: "timeline", label: "Timeline" },
  { id: "ledger", label: "Routing" },
  { id: "pings", label: "Ticks" },
  { id: "database", label: "Store" },
  { id: "latest", label: "Raw events" },
] as const;
type TabId = (typeof TABS)[number]["id"];
const TAB_KEY = "vigil.tab.v3";

/* ──────────────────────────── pieces ──────────────────────────── */

/** HH:mm:ss, 24-hour, so events a few seconds apart stay distinguishable. */
function clockSeconds(iso: string | null | undefined): string {
  return fmtClock(iso);
}

/** JSON syntax colours: keys, strings, numbers, true/false/null, punctuation. */
const JSON_COLOR = {
  key: "var(--ash)",
  string: "var(--halo)",
  number: "var(--bone)",
  literal: "var(--bone)",
  punct: "var(--pewter)",
} as const;
const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],])/g;

/** Pretty-printed, syntax-highlighted JSON. Plain text between tokens (whitespace) passes through untouched. */
function JsonCode({ value }: { value: unknown }) {
  const text = JSON.stringify(value, null, 2) ?? "undefined";
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(JSON_TOKEN)) {
    const at = match.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    const [whole, str, colon, literal, number, punct] = match;
    if (str !== undefined) {
      parts.push(<span key={at} style={{ color: colon ? JSON_COLOR.key : JSON_COLOR.string }}>{str}</span>);
      if (colon) parts.push(<span key={`${at}:`} style={{ color: JSON_COLOR.punct }}>{colon}</span>);
    } else if (literal !== undefined) parts.push(<span key={at} style={{ color: JSON_COLOR.literal }}>{literal}</span>);
    else if (number !== undefined) parts.push(<span key={at} style={{ color: JSON_COLOR.number }}>{number}</span>);
    else parts.push(<span key={at} style={{ color: JSON_COLOR.punct }}>{punct ?? whole}</span>);
    last = at + whole.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <code data-json style={{ fontFamily: "inherit" }}>{parts}</code>;
}

/** The newest events exactly as the API serves them. Click a row for its raw JSON. */
function LatestEvents({ events, fresh }: { events: VEvent[]; fresh: Map<string, number> }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [allRaw, setAllRaw] = useState(false);
  const latest = useMemo(
    () => [...events].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, LATEST_COUNT),
    [events]);
  const toggle = (key: string) => setOpen((old) => {
    const next = new Set(old);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  if (latest.length === 0) return <Missing>No events served yet.</Missing>;
  return (
    <>
      <table data-latest>
        {/* Widths live on the head cells (a fixed table takes them from its first row); a phone keeps time, source and the words. */}
        <thead>
          <tr>
            <th className="le-time" style={{ ...LABEL, ...FIRST }}>time</th>
            <th className="le-src" style={LABEL}>source</th>
            <th className="le-kind v-phone-hide" style={LABEL}>kind</th>
            <th className="le-sev v-phone-hide" style={LABEL}>severity</th>
            <th style={LABEL}>title · summary</th>
            <th className="le-ref v-phone-hide" style={LABEL}>ref · dedup key</th>
          </tr>
        </thead>
        <tbody>
          {latest.map((event, index) => {
            const key = event.id ?? `${event.ts}-${index}`;
            const expanded = allRaw || open.has(key);
            const self = event.source === SELF;
            return (
              <Fragment key={key}>
                <tr data-latest-event={event.id ?? ""} onClick={() => toggle(key)}
                  className={event.id && fresh.has(event.id) ? "vigil-arrived" : undefined}
                  style={{ borderTop: HAIRLINE, cursor: "pointer", opacity: self ? 0.55 : 1 }}>
                  <td style={{ ...CELL, ...FIG, ...FIRST, color: "var(--pewter)" }}>{clockSeconds(event.ts)}</td>
                  <td style={{ ...CELL, color: "var(--ink-1)" }} title={event.source}>{event.source}</td>
                  <td className="v-phone-hide" style={{ ...CELL, color: "var(--ink-2)" }} title={event.kind}>{event.kind}</td>
                  <td className="v-phone-hide" style={{ ...CELL, color: SEV_COLOR[event.severity] ?? "var(--ink-2)" }} title={event.severity}>{event.severity}</td>
                  {/* the event's own words, quoted as its emitter wrote them */}
                  <td style={WRAP2} title={event.summary ?? event.title} data-literal>
                    <span style={CLAMP2}>
                      <span style={{ color: "var(--ink-1)" }}>{event.title ?? "—"}</span>
                      {event.summary && <span style={{ color: "var(--ink-2)" }}> · {event.summary}</span>}
                    </span>
                  </td>
                  <td className="v-phone-hide" style={{ ...WRAP2, ...FIG, color: "var(--pewter)" }} title={`${event.ref ?? ""}\n${event.dedup_key ?? ""}`} data-literal>
                    <span style={CLAMP2}>{event.ref ?? "—"}{event.dedup_key ? ` · ${event.dedup_key}` : ""}</span>
                  </td>
                </tr>
                {expanded && (
                  <tr>
                    <td colSpan={6} style={{ padding: "0 0 10px 10px" }}>
                      <pre style={{ ...FIG, margin: 0, padding: "8px 12px", background: "var(--surface-1)", borderLeft: "1px solid var(--line-2)", color: "var(--ash)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                        <JsonCode value={event} />
                      </pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      <button type="button" onClick={() => { setAllRaw((value) => !value); setOpen(new Set()); }}
        className="vigil-link"
        style={{ ...BODY, fontSize: 14, background: "transparent", border: 0, padding: "8px 0 0", cursor: "pointer", color: "var(--ash)", textDecoration: "underline", textDecorationColor: "var(--line-2)", textUnderlineOffset: 3 }}>
        {allRaw ? "hide raw JSON" : `show raw JSON for all ${latest.length}`}
      </button>
    </>
  );
}

function Tabs({ active, onPick }: { active: TabId; onPick: (id: TabId) => void }) {
  return (
    <div role="tablist" aria-label="Vigil breakdowns" style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: "0 22px", borderBottom: "1px solid var(--line-1)" }}>
      {TABS.map((tab) => {
        const on = tab.id === active;
        // Halo tabs: the current one is chartreuse with a 2 px underline; the rest are ash.
        return (
          <button key={tab.id} type="button" role="tab" aria-selected={on} data-tab={tab.id} onClick={() => onPick(tab.id)}
            className="vigil-tab"
            style={{ ...BODY, fontSize: on ? 15 : 14, fontWeight: on ? 700 : 600, background: "transparent", border: 0, cursor: "pointer", padding: "8px 0 8px", marginBottom: -1, whiteSpace: "nowrap", flex: "none",
              color: on ? "var(--hand)" : "var(--ash)", boxShadow: on ? "inset 0 -2px 0 var(--hand)" : undefined }}>
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

/** A section: Halo's hairline with one lit tick, a Jura 700 heading, one pewter line of meta, then the content. */
function Band({ id, label, meta, children, rule = true, accent }: { id: string; label: string; meta?: ReactNode; children: ReactNode; rule?: boolean; accent?: string }) {
  // A band drawn from the sample marks itself in its own header (Pulse ISA F67); the page's setup action stands once at the top.
  const sample = useSampledCards();
  return (
    <section data-band={id} className={rule ? "halo-section" : undefined} style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", flexWrap: "wrap", gap: "2px 12px", marginBottom: 12, minWidth: 0 }}>
        {/* each section carries its own colour: a short bar before its heading (F44 ISC-1078) */}
        {accent && <span aria-hidden data-accent={accent} style={{ alignSelf: "center", width: 4, height: 18, borderRadius: 2, background: accent, boxShadow: "0 0 10px " + accent }} />}
        <h2 style={{ fontFamily: SANS, fontSize: 17, lineHeight: "22px", fontWeight: 700, margin: 0, color: "var(--halo)", letterSpacing: "0.01em" }}>{label}</h2>
        {meta != null && <span style={{ fontFamily: SANS, fontSize: 13, fontWeight: 600, lineHeight: 1.45, color: "var(--pewter)", minWidth: 0 }}>{meta}</span>}
        {sample && <SampleMark sample={sample} compact className="self-center" />}
      </div>
      {children}
    </section>
  );
}

/** Said out loud when the API does not serve a field. Never dressed up as data. */
/** A line where data would be. `quiet` is for nothing having happened yet, which is no warning. */
function Missing({ children, quiet }: { children: ReactNode; quiet?: boolean }) {
  return <p role="status" style={{ ...BODY, fontSize: 14, color: quiet ? "var(--pewter)" : "var(--warn)", padding: "8px 0" }}>{children}</p>;
}
function bytes(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value < 1024) return `${count(value)} B`;
  return value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KB` : `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
function eventTime(ts: string | null | undefined, now: number): string {
  if (!ts || !Number.isFinite(Date.parse(ts))) return "—";
  const ms = Date.parse(ts);
  // A row stamped ahead of the clock is a bad timestamp, not a fresh event; say so with its full date.
  if (ms > now + 60_000) return `${ts.slice(0, 10)} ${clock(ts)} · future-dated`;
  const day = now - ms >= 86_400_000 ? `${ts.slice(0, 10)} ` : "";
  return `${day}${clock(ts)} · ${ageText((now - ms) / 60_000)} ago`;
}
function DatabasePanel({ database, fallbackStore, now }: { database: Database | null | undefined; fallbackStore: Store | null | undefined; now: number }) {
  const store = database?.store ?? fallbackStore, probes = database?.probes ?? [], outbox = database?.outbox, api = database?.api;
  const healthy = probes.filter((probe) => probe.ok && probe.latency_ms != null && Number.isFinite(probe.latency_ms)).map((probe) => probe.latency_ms!).sort((a, b) => a - b);
  const percentile = (fraction: number) => healthy.length ? healthy[Math.ceil(fraction * healthy.length) - 1] : null;
  const extendedMissing = store?.rows != null && [store.rows_1h, store.rows_24h, store.oldest_ts, store.newest_ts, store.db_size_bytes, store.emitters, store.query_ms].every((value) => value == null);
  const max = Math.max(1, ...probes.map((probe) => probe.latency_ms ?? 0));
  const ms = (value: number | null | undefined) => value == null ? "—" : `${count(value)} ms`;
  const perMin = (rows: number | null | undefined, minutes: number) => rows == null ? null : rows / minutes;
  const head = (label: string, right = true, width?: number) => <th style={{ ...LABEL, textAlign: right ? "right" : "left", paddingRight: 14, width }}>{label}</th>;
  const futureNewest = store?.newest_ts != null && Date.parse(store.newest_ts) > now + 60_000;
  return (
    <>
      <table data-database-table>
        <thead>
          <tr>
            {head("", false, 172)}{head("rows", true, 84)}{head("1h", true, 64)}{head("24h", true, 74)}{head("per min 1h / 24h", true, 150)}{head("size", true, 90)}
            {head("oldest", false)}{head("newest", false)}{head("query · round-trip", true, 170)}
          </tr>
        </thead>
        <tbody>
          <tr data-db-row="store" style={{ borderTop: HAIRLINE }}>
            <td style={{ ...CELL, color: "var(--halo)" }} title="Remote event store">Remote event store{store?.reachable === false && <span style={{ color: "var(--flare)" }}> ✗</span>}</td>
            <td style={{ ...NUM, color: "var(--halo)" }}><Num value={count(store?.rows)} /></td>
            <td style={NUM}><Num value={count(store?.rows_1h)} /></td>
            <td style={NUM}><Num value={count(store?.rows_24h)} /></td>
            <td style={NUM}><Num value={`${rate(store?.events_per_minute_1h)} / ${rate(store?.events_per_minute_24h)}`} /></td>
            <td style={NUM}><Num value={bytes(store?.db_size_bytes)} /></td>
            <td style={{ ...WRAP2, verticalAlign: "middle", color: "var(--ink-2)" }}>{eventTime(store?.oldest_ts, now)}</td>
            <td style={{ ...WRAP2, verticalAlign: "middle", color: futureNewest ? "var(--warn)" : "var(--ink-2)" }} title={store?.newest_ts ?? undefined}>{eventTime(store?.newest_ts, now)}</td>
            <td style={NUM}><Num value={`${ms(store?.query_ms)} · ${ms(store?.latency_ms)}`} /></td>
          </tr>
          {/* below sm the columns 1h to query fold into this line, so a phone keeps every figure */}
          <tr className="vdb-sub" data-db-sub="store"><td colSpan={9} style={{ ...BODY, fontSize: 13, fontWeight: 500, color: "var(--ash)", padding: "0 0 8px 10px", whiteSpace: "normal" }}>
            1h {count(store?.rows_1h)} · 24h {count(store?.rows_24h)} · per min {rate(store?.events_per_minute_1h)} / {rate(store?.events_per_minute_24h)} · size {bytes(store?.db_size_bytes)} · oldest {eventTime(store?.oldest_ts, now)} · query {ms(store?.query_ms)} · round-trip {ms(store?.latency_ms)}
          </td></tr>
          <tr data-db-row="outbox" style={{ borderTop: HAIRLINE }}>
            <td style={{ ...CELL, color: "var(--halo)" }}>Local outbox</td>
            <td style={{ ...NUM, color: "var(--halo)" }}><Num value={count(outbox?.rows)} /></td>
            <td style={NUM}><Num value={count(outbox?.rows_1h)} /></td>
            <td style={NUM}><Num value={count(outbox?.rows_24h)} /></td>
            <td style={NUM}><Num value={`${rate(perMin(outbox?.rows_1h, 60))} / ${rate(perMin(outbox?.rows_24h, 1440))}`} /></td>
            <td style={NUM}><Num value={bytes(outbox?.bytes)} /></td>
            <td style={{ ...WRAP2, verticalAlign: "middle", color: "var(--ink-2)" }}>{eventTime(outbox?.oldest_ts, now)}</td>
            <td style={{ ...WRAP2, verticalAlign: "middle", color: "var(--ink-2)" }}>{eventTime(outbox?.newest_ts, now)}</td>
            <td style={NUM}><Num value={`compose ${ms(api?.compose_ms)}`} /></td>
          </tr>
          <tr className="vdb-sub" data-db-sub="outbox"><td colSpan={9} style={{ ...BODY, fontSize: 13, fontWeight: 500, color: "var(--ash)", padding: "0 0 8px 10px", whiteSpace: "normal" }}>
            1h {count(outbox?.rows_1h)} · 24h {count(outbox?.rows_24h)} · per min {rate(perMin(outbox?.rows_1h, 60))} / {rate(perMin(outbox?.rows_24h, 1440))} · size {bytes(outbox?.bytes)} · oldest {eventTime(outbox?.oldest_ts, now)} · compose {ms(api?.compose_ms)}
          </td></tr>
        </tbody>
      </table>
      <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", paddingTop: 8 }}>
        <span style={{ ...BODY, fontSize: 14, color: "var(--ash)" }}>
          store round-trip median {ms(percentile(0.5))} · p95 {ms(percentile(0.95))} · max {ms(healthy.at(-1))} over {probes.length} checks
          {" · "}{count(store?.emitters)} emitters · {count(outbox?.pulled_rows)} pulled from the store · API {api?.cached ? "cached" : "fresh"}
        </span>
        <span aria-label="Recent store round-trips" style={{ display: "flex", alignItems: "end", gap: 2, height: 16, marginLeft: "auto" }}>
          {[...probes].reverse().map((probe, index) => <span key={`${probe.ts}-${index}`} title={`${clock(probe.ts)} · ${probe.ok ? ms(probe.latency_ms) : "failed"}`} style={{ width: 3, borderRadius: 1, height: Math.max(2, Math.round(16 * (probe.latency_ms ?? 0) / max)), background: probe.ok ? "var(--halo)" : "var(--flare)", opacity: probe.ok ? 0.75 : 1 }} />)}
        </span>
      </div>
      {extendedMissing && <Missing>The event store serves only its row count; the extended store figures are not available from it.</Missing>}
    </>
  );
}
function Footnote({ children }: { children: ReactNode }) {
  return <p style={{ ...BODY, fontSize: 14, fontWeight: 500, color: "var(--ash)", paddingTop: 6 }}>{children}</p>;
}

/** 24 hours of ink. One cell per hour, one scale across every row, no axis to misread. */
function Tempo({ tempo, scale, dim }: { tempo: Array<number | null>; scale: number; dim: boolean }) {
  const nowHour = Math.floor(Date.now() / HOUR);
  return (
    <div style={{ display: "flex", gap: 2, alignItems: "stretch", height: 16, opacity: dim ? 0.5 : 1 }}>
      {tempo.map((value, index) => {
        const hour = hourLabel((nowHour - 23 + index) * HOUR);
        if (value == null) {
          return (
            <span key={index} title={`${hour}:00 — outside the loaded window`}
              style={{ flex: 1, minWidth: 3, alignSelf: "end", height: 1, background: "var(--slate)" }} />
          );
        }
        const weight = scale > 0 ? Math.sqrt(Math.min(value, scale) / scale) : 0;
        return (
          <span key={index} title={`${hour}:00 — ${value} event${value === 1 ? "" : "s"}`}
            style={{
              // Halo tick scale, not a row of blocks: an empty hour is a short unlit tick,
              // a busy one a taller, brighter tick. One scale across every row is preserved,
              // and a single event still reads at a glance (the ramp starts well clear of empty).
              flex: 1, minWidth: 3, borderRadius: 1, alignSelf: "end",
              height: value === 0 ? 3 : `${Math.round(38 + 62 * weight)}%`,
              background: value === 0 ? "var(--lead)" : tint("var(--halo)", (0.34 + 0.60 * weight) * 100),
            }} />
        );
      })}
    </div>
  );
}

/** A minute strip’s y-scale never drops below this, so one event in a quiet hour draws a short
    bar instead of a full-height one. The scale is printed on the strip’s own axis, never implied. */
const MINUTE_SCALE_FLOOR = 4;

/** Sixty minutes as sixty columns. Counts here are 0 to a few, so a column (not a line) is the
    honest mark: a line through mostly-zero integers draws spikes that look like noise. */
function MinuteStrip({ buckets, windowStart, windowEnd, top }: {
  buckets: number[]; windowStart: number | null; windowEnd: string | null; top: number;
}) {
  const tick: CSSProperties = { ...FIG, fontSize: 12, lineHeight: 1, color: "var(--pewter)" };
  return (
    <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", columnGap: 6 }}>
      {/* A two-tick y-axis beside the bars: 0 at the baseline, the scale top at the dashed rule. */}
      <div aria-hidden style={{ ...tick, display: "flex", flexDirection: "column", justifyContent: "space-between", alignItems: "flex-end" }}>
        <span>{top}</span><span>0</span>
      </div>
      <div role="img" aria-label={`Events per minute over the last 60 minutes, bar top = ${top} events`}
        style={{ display: "flex", gap: 1, alignItems: "flex-end", height: 36, borderBottom: "1px solid var(--slate)", borderTop: "1px dashed var(--line-2)" }}>
        {buckets.map((value, index) => {
          const at = windowStart == null ? null : clock(new Date(windowStart + index * 60_000).toISOString());
          return (
            // The hit target is the full column height; the ink inside it is the count.
            <span key={index} title={`${at ?? `minute ${index + 1}`} — ${value} event${value === 1 ? "" : "s"}`}
              style={{ flex: 1, minWidth: 2, height: "100%", display: "flex", alignItems: "flex-end" }}>
              <span style={{
                width: "100%", borderRadius: "1px 1px 0 0",
                height: value === 0 ? 0 : `${(value / top) * 100}%`,
                background: "var(--halo)", opacity: 0.82,
              }} />
            </span>
          );
        })}
      </div>
      <span />
      <div style={{ ...FIG, fontSize: 12, display: "flex", justifyContent: "space-between", color: "var(--pewter)", whiteSpace: "nowrap", gap: 8, paddingTop: 4, overflow: "hidden" }}>
        <span>{windowStart == null ? "—" : clock(new Date(windowStart).toISOString())}</span>
        <span>{clock(windowEnd)}</span>
      </div>
    </div>
  );
}

/** One readout: small-caps label, the figure at verdict size, one line of context under it. */
function Readout({ id, label, value, context, tone, title }: {
  id: string; label: string; value: ReactNode; context: ReactNode; tone?: string; title?: string;
}) {
  return (
    <div data-stat={id} className="vigil-readout" title={title}>
      {/* a readout wraps rather than cutting, so a narrow screen keeps every figure and its time */}
      <div style={{ ...LABEL, width: "auto", whiteSpace: "normal" }}>{label}</div>
      <div style={{ ...STAT, color: tone ?? "var(--halo)", overflowWrap: "anywhere", marginTop: 4 }}>{value}</div>
      <div style={{ ...FIG, fontSize: 12, color: "var(--pewter)", overflowWrap: "anywhere", marginTop: 2 }}>{context}</div>
    </div>
  );
}

/** Rate, shape of the hour, the day's volume, who is reading, who is loudest, how long since.
    None of these figures appears in the verdict or Needs-you lines below it. */
function StatsStrip({ stats, notStarted }: { stats: Stats; notStarted?: boolean }) {
  const buckets = Array.isArray(stats.per_minute_60) && stats.per_minute_60.length === 60 ? stats.per_minute_60 : null;
  const windowStart = stats.window?.start ? Date.parse(stats.window.start) : null;
  const windowEnd = stats.window?.end ?? null;
  const peak = stats.peak_per_minute ?? null;
  const top = Math.max(MINUTE_SCALE_FLOOR, peak ?? 0);
  const reading = stats.emitters?.reading_cleanly ?? null;
  const registered = stats.emitters?.registered ?? null;
  const busiest = stats.busiest_24h ?? null;
  const last = stats.last_event ?? null;
  return (
    <div data-band="stats" className="vigil-stats">
      <div data-stat="rate" className="vigil-readout vigil-rate"
        title={`${count(stats.count_1h)} events in the 60 full minutes ${clock(stats.window?.start)}–${clock(windowEnd)} ÷ 60 = ${stats.events_per_minute ?? "—"} per minute`}>
        <div style={LABEL}>Events per minute · last hour</div>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 16, marginTop: 4 }}>
          <div style={{ flex: "none" }}>
            <div style={{ ...STAT, color: "var(--halo)", whiteSpace: "nowrap" }}>
              {rate(stats.events_per_minute)}<span style={{ ...BODY, fontSize: 14, color: "var(--ash)" }}>/min</span>
            </div>
            <div style={{ ...FIG, fontSize: 12, color: "var(--pewter)", whiteSpace: "nowrap", marginTop: 2 }}>
              <span style={{ color: "var(--halo)" }}>{count(stats.per_hour ?? stats.count_1h)}</span>/h
              <span> · </span>peak <span style={{ color: "var(--halo)" }}>{peak ?? "—"}</span>/min
            </div>
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            {buckets
              ? <MinuteStrip buckets={buckets} windowStart={windowStart} windowEnd={windowEnd} top={top} />
              : <span style={{ ...BODY, color: "var(--warn)" }}>per-minute buckets not served</span>}
          </div>
        </div>
      </div>

      <Readout id="day" label="Last 24h"
        value={count(stats.count_24h)}
        context={<>avg {rate(stats.events_per_minute_24h)}/min</>}
        title={`${count(stats.count_24h)} events in 24h ÷ 1,440 minutes = ${stats.events_per_minute_24h ?? "—"}/min, ${rate(stats.events_per_hour_24h)}/h`} />

      <Readout id="reading" label="Adapters reading"
        tone={!notStarted && reading != null && registered != null && reading < registered ? "var(--warn)" : undefined}
        value={<>{count(reading)}<span style={{ ...BODY, fontSize: 14, color: "var(--ash)" }}> of {count(registered)}</span></>}
        context="Vigil not counted"
        title="Registered adapters whose last read succeeded: live, watching, or past cadence but still reading. Never-read and failed-read adapters are left out, and so is Vigil itself, which the emitters table lists as its own heartbeat row." />

      <Readout id="busiest" label="Busiest · 24h"
        value={busiest?.source ?? "—"}
        context={busiest
          ? <>{count(busiest.count)} events{busiest.share != null && Number.isFinite(busiest.share) ? ` · ${Math.floor(busiest.share * 100)}%` : ""}</>
          : "nothing posted"}
        title={busiest ? `${busiest.source} posted ${busiest.count} of the ${count(stats.count_24h)} events in the last 24h` : undefined} />

      <Readout id="last" label="Last event"
        value={last ? <>{ageText(last.age_minutes)}<span style={{ ...BODY, fontSize: 14, color: "var(--ash)" }}> ago</span></> : "—"}
        context={last ? <>{last.source} · {clock(last.ts)}</> : "none in the store"}
        title={last ? `${last.source} at ${last.ts}` : undefined} />
    </div>
  );
}

function StateInputsCell({ inputs }: { inputs: StateInputs | null | undefined }) {
  if (!inputs || Object.keys(inputs).length === 0) return <span style={{ color: "var(--ink-3)" }}>not recorded</span>;
  return (
    <>
      {Object.entries(inputs).map(([name, value], index) => {
        const unread = value?.read === false || value?.age_minutes == null;
        const stale = !unread && (value.age_minutes as number) > STATE_INPUT_AMBER_MINUTES;
        return (
          // The separator sits OUTSIDE the nowrap span so the list has somewhere to
          // break. Inside it, the cell had no break opportunity and clipped instead.
          <Fragment key={name}>
            {index > 0 && <span style={{ color: "var(--ink-3)" }}> · </span>}
            <span style={{ whiteSpace: "nowrap", color: unread ? "var(--flare)" : stale ? "var(--warn)" : undefined }}>
              {name} {unread ? "unread" : ageText(value.age_minutes)}
            </span>
          </Fragment>
        );
      })}
    </>
  );
}

/** The still marker for something that arrived while the page was open. A flash rides on
    top of it through CSS, and reduced motion keeps the marker and drops the flash. */
function NewTag() {
  // "new" is now: the one place chartreuse marks an arrival.
  return <span data-new style={{ ...BODY, fontSize: 13, color: "var(--hand)", whiteSpace: "nowrap" }}>new</span>;
}

/** Top-right of the head: whether the page itself is live, and how old its read is, to the second. */
function LiveRead({ fetchedAt, error, pollMs, notStarted = false }: { fetchedAt: number | null; error: boolean; pollMs: number; notStarted?: boolean }) {
  const t = useSecond();
  if (fetchedAt == null) return <span style={{ ...BODY, fontSize: 14, color: "var(--ash)", whiteSpace: "nowrap" }}>reading…</span>;
  const age = (t - fetchedAt) / 1000;
  const late = error || age > (pollMs / 1000) * 3;
  const words = liveReadWords({ late, notStarted });
  return (
    <span data-live={words.state === "late" ? "late" : words.state === "not-started" ? "not-started" : "live"} style={{ ...BODY, fontSize: 14, color: "var(--ash)", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center" }}
      title={`The page asks /api/vigil every ${pollMs / 1000}s. Last answer ${fmtClock(fetchedAt)}.`}>
      <span aria-hidden style={{ display: "inline-block", width: 6, height: 6, borderRadius: 3, background: late ? "var(--warn)" : words.state === "not-started" ? "var(--pewter)" : "var(--bone)", marginRight: 8 }} />
      {words.word}<span style={{ color: "var(--pewter)", whiteSpace: "pre" }}> · </span><span style={{ whiteSpace: "pre" }}>{words.verb} <Num value={secondsAge(age)} tone="var(--bone)" /> ago</span>
    </span>
  );
}

interface TickClockProps { clock: Clock | null; staleFromServer: boolean; fallbackMinutes: number | null; cadence: number | null }

/** Where the tick stands this second. Recomputed per render from the served clock, so it moves between polls. */
function tickNow(t: number, { clock, staleFromServer, cadence }: TickClockProps) {
  const last = clock?.last_tick_ts ? Date.parse(clock.last_tick_ts) : NaN;
  const interval = clock?.interval_seconds ?? (cadence != null ? cadence * 60 : null);
  const next = clock?.next_at ? Date.parse(clock.next_at) : NaN;
  const ageSeconds = Number.isFinite(last) ? (t - last) / 1000 : null;
  // Ten minutes is the server's stale line; the page crosses it on its own between polls.
  const stale = staleFromServer || (ageSeconds != null && ageSeconds > 600);
  const untilNext = Number.isFinite(next) ? (next - t) / 1000 : null;
  const fraction = untilNext != null && interval ? Math.min(1, Math.max(0, 1 - untilNext / interval)) : null;
  // A tick takes up to ~30 s after launchd fires it, so the first 90 s past due are "ticking", not late.
  const phase = untilNext == null ? null : untilNext > 0 ? "waiting" : untilNext > -90 ? "ticking" : "late";
  return { interval, ageSeconds, stale, untilNext, fraction, phase } as const;
}

/** The verdict's first figure: tick age to the second, beside the cadence it should keep. */
function TickAge(props: TickClockProps) {
  const { interval, ageSeconds, stale } = tickNow(useSecond(), props);
  return (
    <span style={NOWRAP} data-tick-age={ageSeconds == null ? "unknown" : Math.floor(ageSeconds)}
      title={props.clock?.last_tick_ts ? `last tick ${fmtDateTime(props.clock.last_tick_ts)}` : undefined}>
      <span aria-hidden style={{ display: "inline-block", width: 6, height: 6, borderRadius: 3, verticalAlign: "middle", background: stale ? "var(--flare)" : "var(--bone)" }} />{" "}
      Tick <Num value={ageSeconds != null ? secondsAge(ageSeconds) : ageText(props.fallbackMinutes)} tone={stale ? "var(--flare)" : "var(--halo)"} />
      {interval != null && <span style={{ opacity: 0.55 }}>/{Math.round(interval / 60)}m</span>}
    </span>
  );
}

/** A countdown to the next tick with the interval drawn as a filling bar. It sits on the
    Needs-you row so the verdict stays one line. */
function TickCountdown(props: TickClockProps) {
  const { stale, untilNext, fraction, phase } = tickNow(useSecond(), props);
  if (!phase) return null;
  return (
    <span data-countdown={phase} style={{ ...BODY, fontSize: 14, whiteSpace: "nowrap", color: "var(--ash)", display: "inline-flex", alignItems: "center", gap: 10 }}>
      {phase === "waiting" && <span>next tick in <Num value={mss(untilNext as number)} tone="var(--hand)" /></span>}
      {phase === "ticking" && <span className="vigil-pulse" style={{ color: "var(--hand)" }}>tick running now</span>}
      {phase === "late" && <span style={{ color: stale ? "var(--flare)" : "var(--warn)" }}>next tick <Num value={mss(-(untilNext as number))} /> late</span>}
      {fraction != null && (
        <span aria-hidden style={{ display: "inline-block", width: 72, height: 2, background: "var(--lead)", overflow: "hidden" }}>
          <span style={{ display: "block", height: "100%", width: `${(fraction * 100).toFixed(1)}%`, background: phase === "late" ? "var(--warn)" : "var(--halo)" }} />
        </span>
      )}
    </span>
  );
}

const MARK: CSSProperties = {
  ...BODY, lineHeight: "20px", height: 20, textAlign: "center", borderRadius: 2, overflow: "hidden",
};

/** One adapter's outcome on one tick: an empty cell is a clean read with nothing new, a number
    is what it emitted, ✕ is a failed read. Glyph and text carry the state; colour only repeats it. */
function PingMark({ ping, tickTs, scale }: { ping: Ping | undefined; tickTs: string; scale: number }) {
  if (!ping) {
    return <span role="cell" className="vp-a" title="no read recorded for this adapter on this tick" style={{ ...MARK, color: "var(--pewter)" }}>–</span>;
  }
  const at = clock(tickTs);
  if (!ping.ok) {
    return (
      <span role="cell" className="vp-a" data-ping="error" title={`${ping.name} · ${at} · read failed after ${msText(ping.ms)}: ${ping.error ?? "no reason recorded"}`}
        style={{ ...MARK, color: "var(--flare)", boxShadow: `inset 0 0 0 1px ${tint("var(--flare)", 60)}` }}>✕</span>
    );
  }
  if (ping.events > 0) {
    const weight = Math.sqrt(Math.min(ping.events, scale) / scale);
    return (
      <span role="cell" className="vp-a" data-ping="emitted" title={`${ping.name} · ${at} · emitted ${ping.events} event${ping.events === 1 ? "" : "s"} in ${msText(ping.ms)}`}
        style={{ ...MARK, ...FIG, fontSize: 12, lineHeight: "20px", color: "var(--halo)", background: tint("var(--halo)", (0.1 + 0.26 * weight) * 100) }}>{ping.events}</span>
    );
  }
  return (
    <span role="cell" className="vp-a" data-ping="clean" title={`${ping.name} · ${at} · clean read, nothing new, ${msText(ping.ms)}`}
      style={{ ...MARK, background: "var(--surface-1)", boxShadow: "inset 0 -1px 0 var(--line-1)" }} />
  );
}

/** Median of a list, or null. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** ISC-67. The last twelve ticks, newest first, one row each, one column per adapter (A–Z). */
function PingsPanel({ pings, freshTick }: { pings: Pings; freshTick: string | null }) {
  const ticks = pings.ticks ?? [];
  const adapters = useMemo(() => {
    const names = new Set<string>(pings.registered ?? []);
    for (const row of ticks) for (const ping of row.pings ?? []) names.add(ping.name);
    return [...names].sort();
  }, [pings.registered, ticks]);
  const scale = Math.max(1, ...ticks.flatMap((row) => (row.pings ?? []).map((ping) => ping.events)));
  const recorded = ticks.filter((row) => Array.isArray(row.pings));
  /** Consecutive ticks from before ISC-65 fold into one line: they say the same thing. A failed tick never folds. */
  const segments = useMemo(() => {
    const out: Array<{ kind: "tick"; row: PingTick } | { kind: "unrecorded"; rows: PingTick[] }> = [];
    for (const row of ticks) {
      const last = out[out.length - 1];
      if (row.pings == null && !row.error) {
        if (last?.kind === "unrecorded") last.rows.push(row); else out.push({ kind: "unrecorded", rows: [row] });
      } else out.push({ kind: "tick", row });
    }
    return out;
  }, [ticks]);

  // The window's reading, so no one has to hover to find the adapter that keeps failing.
  const summary = useMemo(() => {
    const errors = new Map<string, number>(), events = new Map<string, number>(), times = new Map<string, number[]>();
    for (const row of recorded) for (const ping of row.pings ?? []) {
      if (!ping.ok) errors.set(ping.name, (errors.get(ping.name) ?? 0) + 1);
      if (ping.events > 0) events.set(ping.name, (events.get(ping.name) ?? 0) + ping.events);
      times.set(ping.name, [...(times.get(ping.name) ?? []), ping.ms]);
    }
    const rank = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const slowest = [...times].map(([name, list]) => [name, median(list) ?? 0] as const).sort((a, b) => b[1] - a[1])[0] ?? null;
    return { errors: rank(errors), events: rank(events), slowest };
  }, [recorded]);

  // The column template is a variable so a phone can swap it: there the adapter matrix gives way to the tick list (time, took, events, failed reads).
  const grid = { display: "grid", "--vp-wide": `58px 44px repeat(${adapters.length}, minmax(18px, 1fr)) 72px 84px minmax(110px, 160px)`, columnGap: 3, alignItems: "center" } as CSSProperties;
  const head: CSSProperties = { ...BODY, fontSize: 13, color: "var(--pewter)", writingMode: "vertical-rl", transform: "rotate(180deg)", whiteSpace: "nowrap", lineHeight: 1, justifySelf: "center", alignSelf: "end", paddingTop: 4 };
  const right: CSSProperties = { ...FIG, fontSize: 12.5, textAlign: "right", whiteSpace: "nowrap", color: "var(--halo)" };

  return (
    <div role="table" aria-label="Recent ticks, one row per tick, one column per adapter" style={{ minWidth: 0, overflowX: "auto" }}>
      <div role="row" className="vigil-pings-row" style={{ ...grid, paddingBottom: 6, borderBottom: HAIRLINE }}>
        <span role="columnheader" style={{ ...LABEL, alignSelf: "end" }}>tick</span>
        <span role="columnheader" aria-label="arrival" />
        {adapters.map((name) => <span key={name} role="columnheader" title={name} className="vp-a" style={head}>{name}</span>)}
        <span role="columnheader" style={{ ...LABEL, alignSelf: "end", textAlign: "right" }}>took</span>
        <span role="columnheader" style={{ ...LABEL, alignSelf: "end", textAlign: "right" }}>events</span>
        <span role="columnheader" style={{ ...LABEL, alignSelf: "end", paddingLeft: 12 }}>failed reads</span>
      </div>
      {segments.map((segment, index) => {
        if (segment.kind === "unrecorded") {
          const newest = segment.rows[0]!, oldest = segment.rows[segment.rows.length - 1]!;
          return (
            <div role="row" key={`unrecorded-${newest.ts}`} data-unrecorded={segment.rows.length} className="vigil-pings-row"
              style={{ ...grid, padding: "3px 0", borderTop: index === 0 ? undefined : HAIRLINE }}>
              <span role="cell" style={{ ...FIG, fontSize: 12.5, color: "var(--pewter)", whiteSpace: "nowrap" }} title={`${fmtDateTime(oldest.ts)} – ${fmtDateTime(newest.ts)}`}>{clock(newest.ts)}</span>
              <span role="cell" />
              <span role="cell" style={{ ...BODY, fontSize: 14, fontWeight: 500, gridColumn: "3 / -1", color: "var(--pewter)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {segment.rows.length === 1
                  ? "this tick ran before per-adapter pings were logged"
                  : `these ${segment.rows.length} ticks, ${clock(oldest.ts)}–${clock(newest.ts)}, ran before per-adapter pings were logged`}
              </span>
            </div>
          );
        }
        const row = segment.row;
        const byName = new Map((row.pings ?? []).map((ping) => [ping.name, ping]));
        const failed = (row.pings ?? []).filter((ping) => !ping.ok).map((ping) => ping.name).sort();
        const fresh = freshTick != null && row.ts === freshTick;
        return (
          <div role="row" key={row.ts} data-tick={row.ts} className={fresh ? "vigil-pings-row vigil-arrived" : "vigil-pings-row"}
            style={{ ...grid, padding: "3px 0", borderTop: index === 0 ? undefined : HAIRLINE, boxShadow: fresh ? "inset 2px 0 0 var(--hand)" : undefined }}>
            <span role="cell" style={{ ...FIG, fontSize: 12.5, color: index === 0 ? "var(--halo)" : "var(--ash)", paddingLeft: fresh ? 6 : 0 }} title={fmtDateTime(row.ts)}>{clock(row.ts)}</span>
            <span role="cell">{fresh ? <NewTag /> : row.dry_run ? <span style={{ ...BODY, fontSize: 13, color: "var(--pewter)" }}>dry</span> : null}</span>
            {row.pings == null
              ? <span role="cell" className="vp-a" style={{ ...BODY, fontSize: 14, fontWeight: 500, gridColumn: `span ${adapters.length}`, color: "var(--pewter)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  not recorded — this tick ran before per-adapter pings were logged
                </span>
              : adapters.map((name) => <PingMark key={name} ping={byName.get(name)} tickTs={row.ts} scale={scale} />)}
            <span role="cell" style={{ ...right, color: "var(--ash)" }}>{msText(row.duration_ms)}</span>
            <span role="cell" style={right}>{row.collected == null ? "—" : count(row.collected)}</span>
            <span role="cell" title={row.error ?? (failed.length ? failed.join(", ") : undefined)}
              style={{ ...BODY, fontSize: 14, paddingLeft: 12, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: row.error || failed.length ? "var(--flare)" : "var(--pewter)" }}>
              {row.error ? `tick failed: ${row.error}` : row.pings == null ? "" : failed.length ? failed.join(", ") : "none"}
            </span>
          </div>
        );
      })}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 16px", paddingTop: 10 }}>
        <span style={{ ...BODY, fontSize: 13, color: "var(--ash)", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span style={{ ...MARK, width: 18, background: "var(--surface-1)", boxShadow: "inset 0 -1px 0 var(--line-1)" }} /> clean read, nothing new
        </span>
        <span style={{ ...BODY, fontSize: 13, color: "var(--ash)", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span style={{ ...MARK, ...FIG, fontSize: 12, lineHeight: "20px", width: 18, color: "var(--halo)", background: tint("var(--halo)", 24) }}>2</span> emitted that many events
        </span>
        <span style={{ ...BODY, fontSize: 13, color: "var(--ash)", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span style={{ ...MARK, width: 18, color: "var(--flare)", boxShadow: `inset 0 0 0 1px ${tint("var(--flare)", 60)}` }}>✕</span> read failed
        </span>
        <span style={{ ...BODY, fontSize: 13, color: "var(--ash)", whiteSpace: "nowrap" }}>– no read recorded</span>
        <span style={{ ...BODY, fontSize: 13, color: "var(--pewter)", marginLeft: "auto" }}>columns A–Z · hover a mark for adapter, time and read ms</span>
      </div>
      {recorded.length > 0 && (
        <Footnote>
          Across these {recorded.length} tick{recorded.length === 1 ? "" : "s"}:{" "}
          {summary.errors.length
            ? <span style={{ color: "var(--flare)" }}>failed reads {summary.errors.map(([name, n]) => `${name} ×${n}`).join(", ")}</span>
            : <span style={{ color: "var(--ok)" }}>no failed reads</span>}
          <span style={{ color: "var(--pewter)" }}> · </span>
          {summary.events.length ? <>emitted {summary.events.map(([name, n]) => `${name} ${n}`).join(", ")}</> : "nothing emitted"}
          {summary.slowest && <><span style={{ color: "var(--pewter)" }}> · </span>slowest read {summary.slowest[0]}, median {msText(summary.slowest[1])}</>}
        </Footnote>
      )}
    </div>
  );
}

/* ──────────────────────────── roll call and stream (v3) ──────────────────────────── */

/** Cadence in the unit that keeps it short: 15m, 2h, 1d. */
function cadenceText(minutes: number | null): string {
  if (minutes == null) return "no cadence";
  if (minutes < 90) return `≤${minutes}m`;
  if (minutes < 2880) return `≤${Math.round(minutes / 60)}h`;
  return `≤${Math.round(minutes / 1440)}d`;
}

const ROLL_STATE_WORD: Record<EmitterState, string> = {
  never: "never posted", error: "read failed", quiet: "past cadence", watching: "watching", live: "live", not_installed: "not set up",
};

/** Why a late emitter is late, in words. */
function lateReason(row: Row): ReactNode {
  if (row.state === "never") return "has never posted";
  // The reader's own error, up to where a code frame starts ("33 | return …"): the whole text stays in the row's title.
  if (row.state === "error") return `last read failed${row.lastReadError ? `: ${row.lastReadError.split(/\n|\s\d+\s\|\s/)[0]!.trim().slice(0, 160)}` : ""}`;
  return <>silent <b style={{ fontFamily: MONO, fontWeight: 500, fontSize: "0.95em" }}>{ageText(row.lastAgeMinutes)}</b>, expects an event every {cadenceText(row.cadenceMinutes).replace("≤", "")}</>;
}
/** How far past its cadence a late emitter is. Never-posted and failed reads outrank any lateness. */
function overdue(row: Row): number {
  if (row.state === "never" || row.state === "error") return Infinity;
  return row.lastAgeMinutes != null && row.cadenceMinutes ? row.lastAgeMinutes / row.cadenceMinutes : 0;
}
/** A small group heading inside a section. */
function GroupLabel({ children }: { children: ReactNode }) {
  return <div style={{ fontFamily: SANS, fontSize: 12.5, fontWeight: 600, lineHeight: 1.4, color: "var(--pewter)", margin: "0 0 6px" }}>{children}</div>;
}

/** Every registered emitter. The ones that need a look come first, each on its own line with the
    reason in words; the healthy rest follow as a compact roll, read down two columns. */
function RollCall({ rows: served, scale, active, onPick }: {
  rows: Row[]; scale: number; active: string | null; onPick: (source: string | null) => void;
}) {
  const isLate = (row: Row) => row.state === "never" || row.state === "error" || row.state === "quiet";
  const late = served.filter((row) => !row.isSelf && isLate(row)).sort((a, b) => overdue(b) - overdue(a));
  // Vigil's own heartbeat reads last: it is the instrument, not one of the voices.
  const rest = [...served.filter((row) => !row.isSelf && !isLate(row)), ...served.filter((row) => row.isSelf)];
  const half = Math.ceil(rest.length / 2);
  const pick = (row: Row) => onPick(active === row.source ? null : row.source);
  const hint = (row: Row) => `${row.source} · ${ROLL_STATE_WORD[row.state]}${row.lastReadError ? ` · ${row.lastReadError}` : ""}${row.isSelf ? " · Vigil's own heartbeat, out of every total" : ""} — click to ${active === row.source ? "show every source" : "filter the stream"}`;
  return (
    <div data-rollcall>
      {late.length > 0 && <GroupLabel>Need a look · {late.length}, most overdue first</GroupLabel>}
      {late.length > 0 && (
        <div data-roll-late className="vigil-late">
          {late.map((row) => {
            const on = active === row.source;
            return (
              <button key={row.source} type="button" data-emitter={row.source} data-emitter-state={row.state}
                aria-pressed={on} onClick={() => pick(row)} title={hint(row)} className="vigil-late-row"
                style={{ boxShadow: on ? "inset 2px 0 0 var(--hand)" : undefined, background: on ? "var(--surface-1)" : "transparent" }}>
                <span style={{ minWidth: 0 }}>
                  <span style={{ ...BODY, fontSize: 16, fontWeight: 700, display: "block", color: on ? "var(--hand)" : "var(--halo)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.source}</span>
                  <span className="vigil-late-why-inline" data-literal style={{ ...BODY, fontSize: 14, display: "none", color: STATE_COLOR[row.state] }}>{lateReason(row)}</span>
                </span>
                <span data-literal style={{ ...BODY, fontSize: 15, color: STATE_COLOR[row.state], minWidth: 0 }}>{lateReason(row)}</span>
                <Tempo tempo={row.tempo} scale={scale} dim={false} />
                <span style={{ ...FIG, fontSize: 12.5, textAlign: "right", color: "var(--halo)", whiteSpace: "nowrap" }}>
                  {row.count24h == null || row.state === "never" ? "—" : count(row.count24h)}<span style={{ color: "var(--pewter)" }}> /24h</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      <GroupLabel>{late.length > 0 ? "Healthy" : "All reporting"} · {rest.filter((row) => !row.isSelf).length}{rest.some((row) => row.state === "watching") ? `, ${rest.filter((row) => row.state === "watching").length} watching with nothing to report yet` : ""}</GroupLabel>
      <div className="vigil-roll" style={{ gridTemplateRows: `repeat(${half}, auto)` }}>
        {rest.map((row) => {
          const on = active === row.source;
          const age = row.state === "never" ? "never" : row.state === "watching" ? "watching" : row.state === "not_installed" ? "not set up" : ageText(row.lastAgeMinutes);
          return (
            <button key={row.source} type="button" data-emitter={row.source} data-emitter-state={row.state}
              aria-pressed={on} onClick={() => pick(row)} title={hint(row)} className="vigil-roll-row"
              style={{
                opacity: row.isSelf ? 0.5 : 1,
                boxShadow: on ? "inset 2px 0 0 var(--hand)" : undefined,
                background: on ? "var(--surface-1)" : undefined,
              }}>
              <span aria-hidden style={{ display: "block", width: 5, height: 5, borderRadius: 3, background: STATE_COLOR[row.state] }} />
              <span style={{ ...BODY, fontSize: 14, color: on ? "var(--hand)" : "var(--bone)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "left" }}>
                {row.isSelf ? <>Vigil<span style={{ color: "var(--pewter)" }}> · its own tick</span></> : row.source}
              </span>
              <span style={{ ...FIG, fontSize: 12, textAlign: "right", whiteSpace: "nowrap", color: "var(--pewter)" }}>
                {age}
                {row.cadenceMinutes != null && <span> / {cadenceText(row.cadenceMinutes)}</span>}
              </span>
              <Tempo tempo={row.tempo} scale={scale} dim={true} />
              <span style={{ ...FIG, fontSize: 12.5, textAlign: "right", color: "var(--halo)" }}>
                {row.state === "never" || row.state === "watching" || row.state === "not_installed" || row.count24h == null ? "—" : count(row.count24h)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Consecutive rows that say the same thing (same source, kind, title) fold into one line with a count. */
function foldRuns(rows: FeedRow[]): FeedRow[][] {
  const groups: FeedRow[][] = [];
  const same = (a: FeedRow, b: FeedRow) => a.type === b.type && a.decision === b.decision
    && about(a).source === about(b).source && about(a).kind === about(b).kind && about(a).severity === about(b).severity
    && (a.type === "notification" ? a.subject?.title === b.subject?.title : a.title === b.title);
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (last && same(last[0], row)) last.push(row); else groups.push([row]);
  }
  return groups;
}

/** One list for everything that arrived: events, and the tick's decisions about them.
    Routine rows (info, low) read quieter than the ones that matter; repeats fold. Click a row for its JSON. */
function Stream({ rows, events, fresh, now }: { rows: FeedRow[]; events: VEvent[]; fresh: Map<string, number>; now: number }) {
  const [open, setOpen] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<Set<string>>(() => new Set());
  const byId = useMemo(() => new Map(events.filter((event) => event.id).map((event) => [event.id as string, event])), [events]);
  const groups = useMemo(() => foldRuns(rows), [rows]);
  const line = (row: FeedRow, repeat: number, key: string, onClick: () => void) => {
    const subject = about(row);
    const arrived = fresh.get(row.id), isFresh = arrived != null && now - arrived < FRESH_MS;
    const routine = row.type === "event" && (subject.severity === "info" || subject.severity === "low");
    const critical = subject.severity === "critical";
    const decisionTone = row.decision === "failed" ? "var(--flare)" : "var(--ash)";
    // Halo's stream tick: its height says how much the row matters, flare only for critical and high.
    const tickHeight = critical ? 18 : subject.severity === "high" ? 15 : subject.severity === "medium" ? 11 : 7;
    const tickColor = routine ? "var(--slate)" : SEV_COLOR[subject.severity] ?? "var(--slate)";
    const title = row.type === "notification" ? row.subject?.title ?? "event no longer in the list" : row.title;
    const summary = row.type === "notification" ? row.reason : row.summary;
    return (
      <div key={key} role="listitem" data-stream-row={row.type} data-severity={subject.severity} data-repeat={repeat > 1 ? repeat : undefined}
        className={`vigil-stream-row${isFresh ? " vigil-arrived" : ""}`} onClick={onClick}
        style={{
          background: critical ? CRIT_WASH : open === row.id ? "var(--surface-1)" : undefined,
        }}>
        <span aria-hidden className={critical ? "halo-alarm" : undefined} style={{ display: "block", width: 3, height: tickHeight, borderRadius: 1, marginTop: 4, background: tickColor, boxShadow: critical ? "0 0 6px color-mix(in srgb, var(--flare) 55%, transparent)" : undefined }} />
        <span style={{ ...FIG, fontSize: 12.5, color: "var(--pewter)", paddingTop: 3 }} title={fmtDateTime(row.ts)}>{clock(row.ts)}</span>
        <span className="vigil-stream-what" style={{ minWidth: 0 }}>
          <span title={title} data-literal className="vigil-stream-title" style={{ ...BODY, fontSize: 15, display: "block", color: routine ? "var(--ash)" : "var(--halo)", fontWeight: routine ? 500 : 700 }}>
            {row.type === "notification" && (
              <span style={{ color: decisionTone }}>{row.decision === "held" ? "Notification held" : row.decision === "failed" ? "Notification failed" : "Notification sent"} → </span>
            )}
            {isFresh && <span style={{ color: "var(--hand)" }}>new · </span>}
            {title}
            {repeat > 1 && <span style={{ ...FIG, fontSize: 12, marginLeft: 8, color: "var(--ash)" }}>×{repeat}</span>}
          </span>
          {summary && (
            <span title={summary} data-literal style={{ ...BODY, ...CLAMP2, fontSize: 14, fontWeight: 500, lineHeight: 1.4, marginTop: 2, color: routine ? "var(--pewter)" : "var(--ash)" }}>
              {repeat > 1 ? `newest: ${summary}` : summary}
            </span>
          )}
        </span>
        <span className="vigil-stream-source" style={{ minWidth: 0, paddingTop: 2 }}>
          <span title={subject.source} style={{ ...BODY, fontSize: 14, display: "block", color: "var(--bone)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{subject.source}</span>
          <span style={{ ...FIG, fontSize: 12, display: "block", color: "var(--pewter)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {subject.kind} · <span style={{ color: SEV_COLOR[subject.severity] ?? "var(--pewter)" }}>{subject.severity}</span>
          </span>
        </span>
        <span style={{ ...FIG, fontSize: 12, color: "var(--pewter)", textAlign: "right", paddingTop: 3 }}>{ageText((now - Date.parse(row.ts)) / 60_000)}</span>
      </div>
    );
  };
  const json = (row: FeedRow) => (
    <pre key={`${row.id}:json`} style={{ ...FIG, margin: "0 0 8px 3px", padding: "10px 14px", background: "var(--surface-1)", borderLeft: "1px solid var(--line-2)", color: "var(--ash)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
      <JsonCode value={byId.get(row.id) ?? row} />
    </pre>
  );
  return (
    <div data-stream role="list">
      {groups.map((group) => {
        const head = group[0];
        const expandedRun = group.length > 1 && unfolded.has(head.id);
        if (group.length > 1 && !expandedRun) {
          return line(head, group.length, head.id, () => setUnfolded((old) => new Set(old).add(head.id)));
        }
        return group.map((row) => (
          <Fragment key={row.id}>
            {line(row, 1, row.id, () => setOpen(open === row.id ? null : row.id))}
            {open === row.id && json(row)}
          </Fragment>
        ));
      })}
    </div>
  );
}

/** A segmented filter: one button per value, the active one lit. */
function Segment({ options, value, onPick }: {
  options: Array<{ id: string | null; label: string; n?: number; tone?: string }>; value: string | null; onPick: (id: string | null) => void;
}) {
  return (
    <div role="group" style={{ display: "inline-flex", flexWrap: "wrap", gap: "2px 16px", maxWidth: "100%", minWidth: 0 }}>
      {options.map((option) => {
        const on = option.id === value;
        // Halo views: text, no capsule; the applied view is halo with a 2 px underline (as the concept draws it).
        return (
          <button key={option.label} type="button" aria-pressed={on} data-filter={option.id ?? "all"} onClick={() => onPick(on && option.id != null ? null : option.id)}
            className="vigil-view"
            style={{
              ...BODY, fontSize: 14, fontWeight: on ? 700 : 500, padding: "3px 0 4px", border: 0, cursor: "pointer", whiteSpace: "nowrap",
              background: "transparent", display: "inline-flex", alignItems: "center",
              boxShadow: on ? "inset 0 -2px 0 var(--halo)" : undefined,
              color: on ? "var(--halo)" : option.n === 0 ? "var(--pewter)" : "var(--ash)",
            }}>
            {option.tone && <span aria-hidden style={{ display: "inline-block", width: 5, height: 5, borderRadius: 3, background: chipDotColor(option.tone, option.n), marginRight: 6 }} />}
            {option.label}
            {option.n != null && <span style={{ ...FIG, fontSize: 12, marginLeft: 5, color: "var(--pewter)" }}>{count(option.n)}</span>}
          </button>
        );
      })}
    </div>
  );
}


/* ──────────────────────────── the halo (the day as one ring) ──────────────────────────── */

/** Halo geometry: φ in degrees, clockwise from twelve o'clock, where "now" sits under the hand. */
const dialPoint = (r: number, phi: number) =>
  [200 + r * Math.sin((phi * Math.PI) / 180), 200 - r * Math.cos((phi * Math.PI) / 180)] as const;
const dialArc = (r: number, a0: number, a1: number) => {
  const [x0, y0] = dialPoint(r, a0), [x1, y1] = dialPoint(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};
const RING_R = 138;
/** The hour's alerts: what the tick weighs for a notification (medium and up). */
const alertsIn = (bucket: Bucket) => (bucket.medium ?? 0) + (bucket.high ?? 0) + (bucket.critical ?? 0);
const totalIn = (bucket: Bucket) => SEVERITIES.reduce((sum, key) => sum + (bucket[key] ?? 0), 0);

/** The ring's centre: how long since the last tick, to the second, and when the next one is due. */
function DialCentre(props: TickClockProps) {
  const t = useSecond();
  const { interval, ageSeconds, stale, untilNext, phase } = tickNow(t, props);
  const lastTs = props.clock?.last_tick_ts ?? null;
  const big = ageSeconds != null ? secondsAge(ageSeconds) : ageText(props.fallbackMinutes);
  return (
    <g>
      <text x={200} y={164} textAnchor="middle" style={{ fontFamily: SANS, fontWeight: 600 }} fontSize={14} fill="var(--ash)">Last tick</text>
      <text x={200} y={212} textAnchor="middle" style={{ fontFamily: SANS, fontWeight: 300, letterSpacing: "0.01em" }} fontSize={big.length > 6 ? 38 : 46}
        fill={stale ? "var(--flare)" : "var(--halo)"}>{big}</text>
      <text x={200} y={238} textAnchor="middle" style={{ fontFamily: MONO }} fontSize={13} fill="var(--pewter)">
        {lastTs ? clock(lastTs) : "—"}{interval != null ? ` · every ${Math.round(interval / 60)}m` : ""}
      </text>
      {phase && (
        <text x={200} y={258} textAnchor="middle" style={{ fontFamily: MONO }} fontSize={13}
          fill={phase === "late" ? (stale ? "var(--flare)" : "var(--warn)") : "var(--hand)"}>
          {phase === "waiting" ? `next in ${mss(untilNext as number)}` : phase === "ticking" ? "ticking now" : `${mss(-(untilNext as number))} late`}
        </text>
      )}
    </g>
  );
}

/** Vigil as one halo: the last 24 hours around a white ring, now at twelve under the chartreuse hand,
    each hour's alerts traced outside the ring, and a flare band on every hour that held a critical event.
    Drawn only from the served (or honestly derived) timeline; an hour outside it is simply not drawn. */
function VigilDial({ timeline, now, tick }: { timeline: Bucket[]; now: number; tick: TickClockProps }) {
  const maxAlerts = Math.max(1, ...timeline.map(alertsIn));
  const busiestAlerts = timeline.reduce((best, bucket, index) => (alertsIn(bucket) > alertsIn(timeline[best] ?? bucket) ? index : best), 0);
  const phiOf = (ms: number) => ((ms - now) / HOUR) * 15;
  const hours = timeline.map((bucket, index) => {
    const start = Date.parse(bucket.hour_start);
    const a0 = Math.max(-359.5, phiOf(start));
    const a1 = Math.min(0, phiOf(start + HOUR));
    return { bucket, index, start, a0, a1, mid: (a0 + a1) / 2, alerts: alertsIn(bucket), total: totalIn(bucket), critical: bucket.critical ?? 0 };
  }).filter((hour) => Number.isFinite(hour.start) && hour.a1 > hour.a0);
  return (
    <svg viewBox="0 0 400 400" className="vigil-dial" role="img"
      aria-label="The last 24 hours as a ring, now at the top: the trace outside the ring is alerts per hour, flare marks hours with a critical event">
      <defs>
        <radialGradient id="vigil-crystal" cx="200" cy="200" r="112" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={{ stopColor: "var(--abyss)", stopOpacity: 0.78 }} />
          <stop offset="0.72" style={{ stopColor: "var(--midnight)", stopOpacity: 0.62 }} />
          <stop offset="1" style={{ stopColor: "var(--navy)", stopOpacity: 0.42 }} />
        </radialGradient>
      </defs>
      {/* The crystal at the centre, and the ring. */}
      <circle cx={200} cy={200} r={112} fill="url(#vigil-crystal)" stroke="var(--line-2)" strokeWidth={1} />
      <circle cx={200} cy={200} r={RING_R} fill="none" stroke="var(--halo)" strokeWidth={2}
        style={{ filter: "drop-shadow(0 0 4px color-mix(in srgb, var(--halo) 45%, transparent))" }} />
      {hours.map((hour) => {
        const zoned = zonedHour(hour.start);
        const major = zoned % 6 === 0;
        const [ix, iy] = dialPoint(major ? 122 : 125, hour.a0), [ox, oy] = dialPoint(133, hour.a0);
        // Labels sit a little inside the ticks so 06 and 18 never read as "06—" / "—18".
        const [lx, ly] = dialPoint(104, hour.a0);
        const showLabel = hour.a0 > -354 && hour.a0 < -7;
        const len = hour.alerts > 0 ? 4 + 30 * Math.sqrt(hour.alerts / maxAlerts) : 0;
        const [tx0, ty0] = dialPoint(147, hour.mid), [tx1, ty1] = dialPoint(147 + len, hour.mid);
        const isBusiest = hour.index === busiestAlerts && hour.alerts > 0;
        const span = hour.a1 - hour.a0;
        return (
          <g key={hour.bucket.hour_start ?? hour.index}>
            <title>{`${fmtClock(hour.start)}–${fmtClock(hour.start + HOUR)} · ${count(hour.total)} events · ${count(hour.alerts)} alerts${hour.critical ? ` · ${count(hour.critical)} critical` : ""}`}</title>
            {/* The hit area for the native tooltip: the hour's sector of the outer band. */}
            {span > 0.5 && <path d={dialArc(160, hour.a0, hour.a1)} fill="none" stroke="transparent" strokeWidth={46} style={{ pointerEvents: "stroke" }} />}
            <line x1={ix} y1={iy} x2={ox} y2={oy} stroke={major ? "var(--halo)" : "var(--bone)"} strokeOpacity={major ? 0.9 : 0.34} strokeWidth={major ? 2 : 1} />
            {showLabel && (
              <text x={lx} y={ly} textAnchor="middle" dominantBaseline="central" style={{ fontFamily: MONO }} fontSize={13}
                fill={major ? "var(--ash)" : "var(--pewter)"}>{hourLabel(hour.start)}</text>
            )}
            {hour.critical > 0 && span > 1.2 && (
              <path d={dialArc(144, hour.a0 + 0.6, hour.a1 - 0.6)} fill="none" stroke="var(--flare)" strokeWidth={3.4} className="halo-alarm" />
            )}
            {len > 0 && (
              <line x1={tx0} y1={ty0} x2={tx1} y2={ty1} stroke="var(--halo)" strokeLinecap="round"
                strokeOpacity={isBusiest ? 1 : 0.62} strokeWidth={isBusiest ? 2.4 : 1.6}
                style={isBusiest ? { filter: "drop-shadow(0 0 3px color-mix(in srgb, var(--halo) 60%, transparent))" } : undefined} />
            )}
          </g>
        );
      })}
      {/* The hand: now, at twelve. */}
      <line x1={200} y1={200 - 190} x2={200} y2={200 - 120} stroke="var(--hand)" strokeWidth={10} strokeOpacity={0.16} />
      <line x1={200} y1={200 - 190} x2={200} y2={200 - 120} stroke="var(--hand)" strokeWidth={2.6} />
      <circle cx={200} cy={200 - 120} r={3.6} fill="var(--hand)" />
      <DialCentre {...tick} />
    </svg>
  );
}

/* ──────────────────────────── page ──────────────────────────── */

export default function VigilPage() {
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [severityFilter, setSeverityFilter] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<string | null>(null);
  const [notificationsOnly, setNotificationsOnly] = useState(false);
  const [feedOpen, setFeedOpen] = useState(false);
  const [tab, setTab] = useState<TabId>("activity");
  useEffect(() => {
    try {
      const saved = localStorage.getItem(TAB_KEY);
      if (saved && TABS.some((entry) => entry.id === saved)) setTab(saved as TabId);
    } catch { /* storage blocked: the default tab is fine */ }
  }, []);
  const pickTab = useCallback((id: TabId) => {
    setTab(id);
    try { localStorage.setItem(TAB_KEY, id); } catch { /* per-viewer convenience only */ }
  }, []);
  /** What arrived while the page was open (ISC-66). The first load marks nothing: everything is old news then. */
  const [freshTick, setFreshTick] = useState<{ ts: string; at: number } | null>(null);
  const [freshIds, setFreshIds] = useState<Map<string, number>>(() => new Map());
  const seen = useRef<{ tick: string | null; ids: Set<string> } | null>(null);

  // Polls every POLL_MS; the query pauses while the browser tab is hidden and catches up when it comes back.
  const vigil = useApi<Payload>("/api/vigil", { refetchInterval: POLL_MS, retry: false });
  const data = vigil.data ?? null;
  /** The invented day a Vigil that never ticked is drawn from (Pulse ISA F67); null for the reader's own. */
  const sample = sampleOf(data);
  const fetchedAt = vigil.dataUpdatedAt || null;

  /** A single missed read never repaints the page as broken. */
  const misses = useRef(0);
  useEffect(() => {
    if (!vigil.errorUpdatedAt) return;
    misses.current += 1;
    if (misses.current >= MISSES_BEFORE_ERROR) setFetchError(`/api/vigil is unreachable — ${vigil.error?.message ?? "no answer"}`);
  }, [vigil.errorUpdatedAt, vigil.error]);

  useEffect(() => {
    const payload = vigil.data;
    const at = vigil.dataUpdatedAt;
    if (!payload || !at) return;
    misses.current = 0;
    const newestTick = payload.pings?.ticks?.[0]?.ts ?? payload.clock?.last_tick_ts ?? null;
    const feed = Array.isArray(payload.feed) ? payload.feed : deriveFeed(payload.events ?? []);
    const ids = new Set(feed.map((row) => row.id));
    if (seen.current) {
      const previous = seen.current;
      if (newestTick && newestTick !== previous.tick) setFreshTick({ ts: newestTick, at });
      const arrived = feed.filter((row) => !previous.ids.has(row.id)).map((row) => row.id);
      setFreshIds((old) => {
        const next = new Map([...old].filter(([, when]) => at - when < FRESH_MS));
        for (const id of arrived) next.set(id, at);
        return next;
      });
    }
    seen.current = { tick: newestTick, ids };
    setFetchError(null);
    setNow(at);
  }, [vigil.data, vigil.dataUpdatedAt]);

  const allEvents = useMemo(() => data?.events ?? [], [data]);
  const realEvents = useMemo(() => allEvents.filter((event) => event.source !== SELF), [allEvents]);
  const hiddenSelf = allEvents.length - realEvents.length;

  const { rows, fromRegistry } = useMemo(() => buildRows(data ?? {}, allEvents, now), [data, allEvents, now]);
  const feeders = rows.filter((row) => !row.isSelf);
  const tempoScale = useMemo(
    () => Math.max(1, ...feeders.flatMap((row) => row.tempo.map((value) => value ?? 0))),
    [feeders]);
  const tempoDerived = rows.some((row) => row.tempoIsDerived);
  const tempoCovered = useMemo(() => 24 - coverageFrom(allEvents, now), [allEvents, now]);

  const health = data?.health ?? null;
  const tickAge = health?.tick_age_minutes ?? data?.tick?.age_minutes ?? null;
  const tickStale = health?.tick_stale ?? data?.tick?.stale ?? false;
  const tickReason = health?.tick_reason ?? data?.tick?.reason ?? null;
  const notStarted = data?.tick?.never_ran === true;
  const store = health?.store ?? null;
  const storeBad = store != null && store.configured !== false && store.reachable === false;
  const selfCadence = rows.find((row) => row.isSelf)?.cadenceMinutes ?? null;
  const expectedRuns = health?.expected_runs_24h ?? (selfCadence ? Math.round(1440 / selfCadence) : null);
  const digestPending = health?.digest_pending ?? data?.digest_pending ?? null;
  const held = health?.held_24h ?? data?.held_24h ?? null;

  const timeline = useMemo(
    () => (Array.isArray(data?.timeline) ? data!.timeline! : realEvents.length ? deriveTimeline(realEvents, now) : []),
    [data, realEvents, now]);
  const timelineDerived = !Array.isArray(data?.timeline);
  const [hoverHour, setHoverHour] = useState<number | null>(null);
  /** Who posted in each hour, from the loaded events, for the timeline rollover. Keyed by hour start (ms). */
  const hourSources = useMemo(() => {
    const byHour = new Map<number, Map<string, number>>();
    for (const event of realEvents) {
      const ms = Date.parse(event.ts);
      if (!Number.isFinite(ms)) continue;
      const start = Math.floor(ms / HOUR) * HOUR;
      const counts = byHour.get(start) ?? new Map<string, number>();
      counts.set(event.source, (counts.get(event.source) ?? 0) + 1);
      byHour.set(start, counts);
    }
    return new Map([...byHour].map(([start, counts]) => [start, [...counts].sort((a, b) => b[1] - a[1])] as const));
  }, [realEvents]);
  const coverageStart = useMemo(() => {
    const stamps = allEvents.map((event) => Date.parse(event.ts)).filter((ms) => Number.isFinite(ms));
    return stamps.length ? Math.floor(Math.min(...stamps) / HOUR) * HOUR + HOUR : Infinity;
  }, [allEvents]);
  const timelineMax = Math.max(1, ...timeline.map((bucket) => SEVERITIES.reduce((sum, key) => sum + (bucket[key] ?? 0), 0)));
  /** The busiest hour, named, so the tall bar is not a mystery. */
  const peak = useMemo(() => {
    if (timeline.length === 0) return null;
    const totals = timeline.map((bucket) => SEVERITIES.reduce((sum, key) => sum + (bucket[key] ?? 0), 0));
    const index = totals.indexOf(Math.max(...totals));
    if (totals[index] === 0) return null;
    const top = feeders.reduce<Row | null>((best, row) =>
      (row.tempo[index] ?? 0) > (best?.tempo[index] ?? 0) ? row : best, null);
    return {
      index,
      total: totals[index],
      hour: hourLabel(timeline[index].hour_start),
      source: (top?.tempo[index] ?? 0) > 0 ? top?.source : undefined,
    };
  }, [timeline, feeders]);

  // Activity by type (ISC-68): served by the API, or counted from the loaded events and said so.
  const kinds = useMemo<Kinds>(() => {
    if (data?.kinds && Array.isArray(data.kinds.rows)) return data.kinds;
    const rowsByKind = new Map<string, KindRow>();
    for (const event of realEvents) {
      const ms = Date.parse(event.ts);
      if (!Number.isFinite(ms) || ms < now - 86_400_000 || ms > now) continue;
      const row = rowsByKind.get(event.kind) ?? { kind: event.kind, count_1h: 0, count_24h: 0, by_severity_24h: {}, last_ts: null };
      row.count_24h++; if (ms >= now - HOUR) row.count_1h++;
      row.by_severity_24h![event.severity] = (row.by_severity_24h![event.severity] ?? 0) + 1;
      if (!row.last_ts || event.ts > row.last_ts) row.last_ts = event.ts;
      rowsByKind.set(event.kind, row);
    }
    const list = [...rowsByKind.values()].sort((a, b) => b.count_1h - a.count_1h || b.count_24h - a.count_24h || a.kind.localeCompare(b.kind));
    return { rows: list, total_1h: list.reduce((n, r) => n + r.count_1h, 0), total_24h: list.reduce((n, r) => n + r.count_24h, 0), notifications: null };
  }, [data, realEvents, now]);
  const kindsDerived = !(data?.kinds && Array.isArray(data.kinds.rows));
  const kindMax = Math.max(1, ...(kinds.rows ?? []).flatMap((row) => SEVERITIES.map((severity) => row.by_severity_24h?.[severity] ?? 0)));
  // A sample never holds a critical or high event, so its table drops the severity columns no row fills instead of drawing
  // whole columns of dots (Pulse ISA F67, wave 7). The meta line still names the critical and high counts in words.
  const kindSeverities = sample
    ? SEVERITIES.filter((severity) => (kinds.rows ?? []).some((row) => (row.by_severity_24h?.[severity] ?? 0) > 0))
    : SEVERITIES;

  const ledger = useMemo(
    () => (Array.isArray(data?.ledger) ? data!.ledger!.slice(0, 20) : deriveLedger(allEvents)),
    [data, allEvents]);
  const ledgerDerived = !Array.isArray(data?.ledger);

  // The feed: newest events and notifications, heartbeat excluded. A notification files under the event it decided on.
  const feed = useMemo(() => (Array.isArray(data?.feed) ? data!.feed! : deriveFeed(allEvents)), [data, allEvents]);
  const feedDerived = !Array.isArray(data?.feed);
  // Chips in a FIXED order: the five severities, then every registered emitter.
  const severityCounts = SEVERITIES.map((severity) => ({ severity, n: feed.filter((row) => about(row).severity === severity).length }));
  const sourceChips = (rows.length ? rows.map((row) => row.source) : [...new Set(feed.map((row) => about(row).source))].sort())
    .filter((source) => source !== SELF);
  const shown = feed.filter((row) => {
    const subject = about(row);
    return (!severityFilter || subject.severity === severityFilter) && (!sourceFilter || subject.source === sourceFilter)
      && (!kindFilter || subject.kind === kindFilter) && (!notificationsOnly || row.type === "notification");
  });
  const filtering = severityFilter != null || sourceFilter != null || kindFilter != null || notificationsOnly;
  const visible = feedOpen || filtering ? shown : shown.slice(0, FEED_FOLD);
  const notes = kinds.notifications ?? null;
  const tickClock = data?.clock ?? null;

  // Totals over the timeline's own window, so the caption figure is the ink on the bars.
  const sum24 = (key: Severity) => timeline.reduce((total, bucket) => total + (bucket[key] ?? 0), 0);
  const critical24 = sum24("critical");
  const high24 = sum24("high");
  const total24 = SEVERITIES.reduce((total, key) => total + sum24(key), 0);
  // The Activity band reads the same rolling 24 h as its kinds table, so its summary and the table agree.
  const kindSeverity = (severity: Severity) => (kinds.rows ?? []).reduce((n, row) => n + (row.by_severity_24h?.[severity] ?? 0), 0);
  const kindCritical24 = kindSeverity("critical");
  const kindHigh24 = kindSeverity("high");

  // What is actually waiting on the user, as prose. Each clause appears only when non-zero,
  // so an empty line is the real answer and not a formatting accident.
  const needs = useMemo(() => {
    const clauses: Array<{ key: string; text: string; tone?: string }> = [];
    const names = (rows_: Row[]) => rows_.map((row) => row.source).join(", ");

    const failed = health?.failed_24h ?? 0;
    if (failed > 0) {
      const recent = ledger.filter((entry) => entry.decision === "failed" && now - Date.parse(entry.ts) <= 86_400_000);
      const bySeverity = SEVERITIES
        .map((severity) => ({ severity, n: recent.filter((entry) => entry.event?.severity === severity).length }))
        .filter((pair) => pair.n > 0);
      const sources = [...new Set(recent.map((entry) => entry.event?.source).filter(Boolean))];
      const detail = bySeverity.length
        ? ` (${bySeverity.map((pair) => `${pair.n} ${pair.severity}`).join(", ")}${sources.length ? ` — ${sources.join(", ")}` : ""})`
        : "";
      clauses.push({ key: "failed", text: `${failed} notification${failed === 1 ? "" : "s"} failed to send in the last 24h${detail}`, tone: "var(--err)" });
    }

    if (storeBad) clauses.push({ key: "store", text: "the event store is unreachable", tone: "var(--err)" });

    const never = feeders.filter((row) => row.state === "never");
    if (never.length) clauses.push({ key: "never", text: `${never.length} emitter${never.length === 1 ? " has" : "s have"} never posted (${names(never)})`, tone: "var(--err)" });

    const errored = feeders.filter((row) => row.state === "error");
    if (errored.length) clauses.push({ key: "error", text: `${errored.length} emitter${errored.length === 1 ? "" : "s"} failed the last read (${names(errored)})`, tone: "var(--err)" });

    const quiet = feeders.filter((row) => row.state === "quiet");
    if (quiet.length) clauses.push({ key: "quiet", text: `${quiet.length} emitter${quiet.length === 1 ? " is" : "s are"} past cadence (${names(quiet)})`, tone: "var(--warn)" });

    if ((held ?? 0) > 0) clauses.push({ key: "held", text: `${held} event${held === 1 ? "" : "s"} held back from notifying`, tone: "var(--warn)" });

    // A row stamped ahead of the clock is a bad timestamp somewhere upstream; the Store tab names it.
    const newest = (data?.database?.store ?? store)?.newest_ts;
    if (newest && Date.parse(newest) > now + 60_000) {
      clauses.push({ key: "future", text: `the store holds a row dated ${newest.slice(0, 10)}, in the future (Store tab)`, tone: "var(--warn)" });
    }

    return clauses;
  }, [health, ledger, storeBad, feeders, held, now, data, store]);

  const alarm = tickStale || storeBad || fetchError != null;
  const late = feeders.filter((row) => row.state === "never" || row.state === "error" || row.state === "quiet");
  const live = feeders.filter((row) => row.state === "live" || row.state === "watching");
  const sep = <span style={{ color: "var(--pewter)" }}> · </span>;
  // The headline: what needs the user, short. The full clauses sit in its title and in the roll call below.
  const headline = needs.map((clause) => ({
    key: clause.key, tone: clause.tone,
    text: clause.key === "quiet" ? `${feeders.filter((row) => row.state === "quiet").length} emitter${feeders.filter((row) => row.state === "quiet").length === 1 ? "" : "s"} past cadence`
      : clause.key === "never" ? `${feeders.filter((row) => row.state === "never").length} never posted`
      : clause.key === "error" ? `${feeders.filter((row) => row.state === "error").length} failed their read`
      : clause.key === "failed" ? `${health?.failed_24h ?? 0} notification${(health?.failed_24h ?? 0) === 1 ? "" : "s"} failed`
      : clause.key === "held" ? `${held} event${held === 1 ? "" : "s"} held back`
      : clause.key === "future" ? "the store holds a future-dated row"
      : clause.text,
  }));

  return (
    <PageShell className="vigil-instrument">
      {/* A sampled Vigil (Pulse ISA F67): every band marks itself and draws in the calm-sample scope. */}
      <SampledCards sample={sample}>
      <div className="contents" {...sampledScope(sample)}>
      <style>{`
        .vigil-instrument table { width: 100%; table-layout: fixed; border-collapse: collapse; }
        .vigil-instrument tbody tr:hover { background: var(--surface-1); }
        .vigil-instrument th { text-align: left; padding: 0 12px 8px 0; }
        .vigil-instrument thead tr { border-bottom: 1px solid var(--line-2); }
        /* The hero: the halo on the left, the answer beside it; stacked on a phone. */
        .vigil-hero { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px 48px; align-items: center; }
        @media (min-width: 900px) { .vigil-hero { grid-template-columns: minmax(300px, 400px) minmax(0, 1fr); } }
        .vigil-dial { display: block; width: 100%; max-width: 400px; height: auto; margin: 0 auto; overflow: visible; }
        .vigil-dial-legend { font-family: var(--jura); font-size: 12.5px; font-weight: 600; line-height: 1.5; color: var(--pewter); text-align: center; margin-top: 6px; }
        .vigil-gauges { display: flex; flex-wrap: wrap; gap: 8px 28px; margin-top: 18px; }
        /* A gauge is as wide as its label, so "Notifications today" is never cut to "Notifications to…". */
        .vigil-gauges > div { width: auto !important; min-width: 115px; }
        .vigil-tab:hover, .vigil-view:hover { color: var(--halo) !important; }
        .vigil-link:hover { color: var(--halo) !important; }
        /* Roll call: two columns read top to bottom, one on narrow screens. */
        .vigil-roll { display: grid; grid-auto-flow: column; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 40px; }
        .vigil-roll-row { display: grid; grid-template-columns: 12px minmax(90px, 1fr) 136px minmax(96px, 200px) 52px; align-items: center; column-gap: 14px;
          width: 100%; min-height: 30px; padding: 5px 8px 5px 10px; border: 0; border-bottom: 1px solid var(--line-1); background: transparent; cursor: pointer; text-align: left; color: inherit; }
        .vigil-roll-row:hover { background: var(--surface-1) !important; }
        /* Emitters that need a look: their own lines, reason in words (status colour on that text only), no box. */
        .vigil-late { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; margin-bottom: 20px; }
        .vigil-late-row { display: grid; grid-template-columns: minmax(160px, 260px) minmax(0, 1fr) minmax(160px, 420px) 84px; align-items: center; column-gap: 18px;
          width: 100%; padding: 11px 12px 11px 16px; border: 0; border-bottom: 1px solid var(--line-1); cursor: pointer; text-align: left; color: inherit; }
        .vigil-late-row:hover { background: var(--surface-1) !important; }
        @media (max-width: 900px) { .vigil-late-row { grid-template-columns: minmax(0, 1fr) 72px; } .vigil-late-row > :nth-child(2), .vigil-late-row > :nth-child(3) { display: none !important; } }
        @media (max-width: 900px) { .vigil-late-row .vigil-late-why-inline { display: block !important; } }
        @media (max-width: 1100px) { .vigil-roll { grid-auto-flow: row; grid-template-columns: minmax(0, 1fr); grid-template-rows: none !important; } }
        @media (max-width: 560px) { .vigil-roll-row { grid-template-columns: 12px minmax(0, 1fr) auto 44px; } .vigil-roll-row > :nth-child(4) { display: none !important; } }
        /* Stream rows: time · what · source · age. The source column folds away on a phone. */
        /* On a wide screen the source sits right after the time, before what happened, so a short title never leaves a wide
           gap between itself and its source (Pulse ISA F67, wave 7). */
        .vigil-stream-row { display: grid; grid-template-columns: 6px 48px minmax(140px, 190px) minmax(0, 1fr) 48px; column-gap: 14px; align-items: start;
          padding: 10px 6px 10px 2px; border-bottom: 1px solid var(--line-1); cursor: pointer; }
        .vigil-stream-row > .vigil-stream-source { grid-column: 3; grid-row: 1; }
        .vigil-stream-row > .vigil-stream-what { grid-column: 4; grid-row: 1; }
        .vigil-stream-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .vigil-stream-row:hover { background: var(--surface-1); }
        /* On a phone the source folds away and the title wraps instead of being cut. */
        @media (max-width: 760px) { .vigil-stream-row { grid-template-columns: 4px 44px minmax(0, 1fr) 36px; column-gap: 10px; } .vigil-stream-source { display: none; }
          .vigil-stream-row > .vigil-stream-what { grid-column: 3; } .vigil-stream-title { white-space: normal; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; } }
        /* The source filter: text on a hairline with a drawn chevron. No box, no fill. */
        .vigil-select { appearance: none; -webkit-appearance: none; field-sizing: content; font-family: var(--jura); font-weight: 500; font-size: 14px; color: var(--ash);
          border: 0; border-bottom: 1px solid var(--line-2); border-radius: 0; padding: 3px 16px 4px 0; max-width: 100%; cursor: pointer; outline: none;
          background-color: transparent; background-repeat: no-repeat; background-size: 4px 4px, 4px 4px; background-position: right 4px center, right 0 center;
          background-image: linear-gradient(45deg, transparent 50%, var(--ash) 50%), linear-gradient(135deg, var(--ash) 50%, transparent 50%); }
        .vigil-select:hover, .vigil-select:focus-visible { color: var(--halo); border-bottom-color: var(--line-3); }
        .vigil-select option { background: var(--navy); color: var(--bone); }
        /* The stats readouts, now inside the Activity tab. */
        .vigil-stats { display: grid; grid-template-columns: minmax(360px, 2.1fr) repeat(4, minmax(150px, 1fr)); border-top: 1px solid var(--line-1); margin-top: 18px; }
        .vigil-readout { min-width: 0; padding: 12px 16px; border-left: 1px solid var(--line-1); }
        .vigil-readout:first-child { padding-left: 0; border-left: 0; }
        .vigil-rate { padding-right: 28px; }
        @media (max-width: 1100px) {
          .vigil-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .vigil-rate { grid-column: 1 / -1; padding-left: 0; border-left: 0; }
          .vigil-readout:nth-child(2), .vigil-readout:nth-child(4) { padding-left: 0; border-left: 0; }
          .vigil-readout { border-top: 1px solid var(--line-1); }
          .vigil-rate { border-top: 0; }
        }
        /* A row that arrived while the page was open flashes once; its "new" marker stays. */
        @keyframes vigil-arrive { from { background-color: color-mix(in srgb, var(--halo) 12%, transparent); } to { background-color: transparent; } }
        .vigil-arrived { animation: vigil-arrive 2.4s ease-out 1; }
        /* Column widths for the tables (a fixed table reads them from its head row), and the phone layout: fewer columns, no sideways spill. */
        .vigil-instrument .le-time { width: 96px; } .vigil-instrument .le-src { width: 150px; } .vigil-instrument .le-kind { width: 90px; } .vigil-instrument .le-sev { width: 84px; } .vigil-instrument .le-ref { width: 22%; }
        .vigil-instrument .vk-kind { width: 190px; } .vigil-instrument .vk-n { width: 72px; } .vigil-instrument .vk-new { width: 96px; }
        .vigil-instrument table[data-kinds] { min-width: 780px; }
        .vigil-instrument .vdb-sub, .vigil-instrument .vk-sub, .vigil-instrument .vk-letter { display: none; }
        .vigil-pings-row { grid-template-columns: var(--vp-wide); }
        @media (max-width: 639px) {
          .vigil-instrument .v-phone-hide, .vigil-pings-row .vp-a { display: none !important; }
          .vigil-pings-row { grid-template-columns: 58px 30px 64px 70px minmax(0, 1fr); }
          .vigil-instrument table[data-kinds] { min-width: 0; }
          /* the store table keeps its name, rows and newest row on a phone; the rates, sizes and timings are on wider screens */
          .vigil-instrument table[data-database-table] :is(th, td):is(:nth-child(3), :nth-child(4), :nth-child(5), :nth-child(6), :nth-child(7), :nth-child(9)) { display: none; }
          .vigil-instrument table[data-database-table] th:first-child { width: 120px !important; }
          /* Activity by kind on a phone: every severity column stays, as a coloured dot head over a tight figure; the last hour and newest are on wider screens */
          .vigil-instrument table[data-kinds] .vk-1h, .vigil-instrument table[data-kinds] .vk-new, .vigil-instrument table[data-kinds] .vk-word { display: none; }
          .vigil-instrument .vdb-sub { display: table-row; } .vigil-instrument .vk-sub { display: block; } .vigil-instrument .vk-letter { display: inline; }
          .vigil-instrument table[data-kinds] td:first-child { white-space: normal !important; }
          .vigil-instrument .vk-kind { width: auto; } .vigil-instrument .vk-n { width: 50px; } .vigil-instrument th.vk-sev { width: 34px; } .vigil-instrument th.vk-info { width: 50px; }
          .vigil-instrument table[data-kinds] :is(th, td):not(:first-child) { padding-right: 4px !important; font-size: 12px !important; }
          .vigil-instrument .le-time { width: 70px; } .vigil-instrument .le-src { width: 112px; }
        }
        @keyframes vigil-breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
        .vigil-pulse { animation: vigil-breathe 2s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) { .vigil-instrument * { transition: none !important; animation: none !important; } }
      `}</style>

      <PageHeader title="Vigil" subtitle="Every subsystem logs here. The five-minute tick decides what reaches you."
        actions={<span style={{ ...BODY, fontSize: 14, color: "var(--ash)", display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: "6px 16px" }}>{sample ? <SampleMark sample={sample} compact /> : <LiveRead fetchedAt={fetchedAt} error={fetchError != null} pollMs={POLL_MS} notStarted={notStarted} />}</span>} />

      {/* ── The verdict: what needs the user, in one sentence, then every figure beside what it should be. ── */}
      {/* data-room-area: the backdrop keeps its words and sky objects (the Sun's telemetry among them) out of the hero, so
          nothing crowds the Install Vigil strip (Pulse ISA ISC-1340; lib/room-field AREA_SELECTOR). */}
      <section data-band="verdict" data-room-area="" data-tick-health={tickStale ? "stale" : "fresh"}
        style={{ paddingBottom: 24, borderBottom: `1px solid ${alarm ? "var(--flare)" : "var(--line-1)"}` }}>
        <div className="vigil-hero">
          {/* The halo: the day's alerts around the ring, now under the hand, the tick at the centre. */}
          <div style={{ minWidth: 0 }}>
            <VigilDial timeline={timeline} now={now}
              tick={{ clock: tickClock, staleFromServer: tickStale, fallbackMinutes: tickAge, cadence: selfCadence }} />
            {data && timeline.length > 0 && (
              <p className="vigil-dial-legend">
                Trace outside the ring: alerts per hour, medium and up
                {critical24 > 0 && <><br /><span style={{ color: "var(--flare)" }}>Flare</span>: <span style={{ ...FIG, fontSize: 12 }}>{count(critical24)}</span> critical in 24h</>}
                {peak && <><br />Busiest hour <span style={{ ...FIG, fontSize: 12 }}>{peak.hour}:00</span> · <span style={{ ...FIG, fontSize: 12 }}>{count(peak.total)}</span> events</>}
              </p>
            )}
          </div>
          <div style={{ minWidth: 0 }}>
        <p data-verdict style={{ ...VERDICT, margin: 0, color: alarm ? "var(--flare)" : "var(--halo)" }}
          title={needs.map((clause) => clause.text).join("\n") || undefined}>
          {!data && !fetchError && <span style={{ color: "var(--pewter)" }}>Reading /api/vigil…</span>}
          {fetchError && <>The page can&apos;t reach Vigil: {fetchError}</>}
          {data && !fetchError && notStarted && <span style={{ color: "var(--pewter)" }}>Vigil has not started yet. <span style={{ color: "var(--ash)", fontWeight: 300 }}>{(data.reason ?? "").replace(/^Vigil has not started yet\.\s*/, "") || "It ticks every five minutes once it is installed."}</span></span>}
          {data && !fetchError && tickStale && <>Vigil has stopped ticking{tickReason ? `: ${tickReason}` : ""}</>}
          {data && !fetchError && !tickStale && storeBad && <>The event store is unreachable</>}
          {data && !fetchError && !alarm && !notStarted && (headline.length === 0
            ? <span>All quiet. <span style={{ color: "var(--ash)", fontWeight: 300 }}>Nothing needs you.</span></span>
            : headline.map((clause, index) => (
                <Fragment key={clause.key}>
                  {index > 0 && " "}
                  {/* Each clause is one unit with its separator attached at its end, so no line starts
                      with a stranded dot and every line starts flush. The unit breaks inside only when the
                      clause alone is wider than the line. Flare for failures, halo white for the rest. */}
                  <span style={{ display: "inline-block", maxWidth: "100%", color: clause.tone === "var(--err)" || clause.tone === "var(--flare)" ? "var(--flare)" : "var(--halo)" }}>
                    {clause.text}
                    {index < headline.length - 1 && <span style={{ color: "var(--pewter)", fontWeight: 300 }}>{" ·"}</span>}
                  </span>
                </Fragment>
              )))}
        </p>
        {sample && <div data-band="sample" style={{ marginTop: 12 }}><SampleMark sample={sample} /></div>}
        {data && !fetchError && (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 24px", marginTop: 14 }}>
            <p data-needs-you style={{ ...BODY, fontSize: 14, lineHeight: 1.7, margin: 0, color: "var(--ash)", minWidth: 0 }}>
              {neverTickedWords(notStarted)
                ? <span style={NOWRAP} data-tick-age="never">{neverTickedWords(notStarted)}</span>
                : <>
                    <TickAge clock={tickClock} staleFromServer={tickStale} fallbackMinutes={tickAge} cadence={selfCadence} />
                    {sep}<span style={NOWRAP}><Num value={count(health?.runs_24h)} tone="var(--halo)" /> of <Num value={expectedRuns == null ? "—" : count(expectedRuns)} /> runs in 24h</span>
                  </>}
              {sep}<span style={NOWRAP}>notifications <Num value={count(health?.texts_24h)} tone="var(--halo)" /> of <Num value={count(health?.text_ceiling)} /> today</span>
              {sep}<span style={NOWRAP}>digest <Num value={count(digestPending)} tone="var(--halo)" /></span>
              {sep}<span style={NOWRAP}>held <Num value={count(held)} tone="var(--halo)" /></span>
              {sep}<span style={NOWRAP}>failed <Num value={count(health?.failed_24h)} tone={(health?.failed_24h ?? 0) > 0 ? "var(--flare)" : "var(--halo)"} /></span>
              {sep}{store == null ? <span style={NOWRAP}>store —</span>
                : store.configured === false ? <span style={NOWRAP}>store not configured</span>
                : store.reachable === false ? <span style={{ ...NOWRAP, color: "var(--flare)" }}>store unreachable</span>
                : store.reachable == null ? <span style={{ ...NOWRAP, color: "var(--warn)" }}>store not checked</span>
                : <span style={NOWRAP}>store <Num value={count(store.rows)} tone="var(--halo)" /> rows</span>}
            </p>
            <span style={{ flex: "none" }}>
              <TickCountdown clock={tickClock} staleFromServer={tickStale} fallbackMinutes={tickAge} cadence={selfCadence} />
            </span>
          </div>
        )}
        {data && health && !fetchError && (
          <div className="vigil-gauges">
            <Gauge value={health.texts_24h ?? null} max={health.text_ceiling ?? 0}
              display={count(health.texts_24h)} unit={health.text_ceiling != null ? `/${count(health.text_ceiling)}` : undefined}
              label="Notifications today" delta={`${count(held)} held`} size={92} />
            <Gauge value={health.runs_24h ?? null} max={expectedRuns ?? 0} size={92}
              display={count(health.runs_24h)} label="Runs in 24h" delta={`${expectedRuns == null ? "—" : count(expectedRuns)} expected`} />
          </div>
        )}
        {data && !health && !fetchError && (
          <p role="status" style={{ ...BODY, fontSize: 14, color: "var(--warn)", margin: "8px 0 0" }}>
            /api/vigil serves no health object yet, so runs, store, notifications and failures read “—”: unreported, not zero.
          </p>
        )}
          </div>
        </div>
      </section>

      {/* ── At a glance: the day by severity, the emitters by state, what reached the user, the busiest sources (F44 ISC-1078). ── */}
      {data && !fetchError && (
        <VigilGlance
          severity={Object.fromEntries(SEVERITIES.map((s) => [s, kindSeverity(s)]))}
          states={feeders.map((row) => row.state)}
          decisions={{ sent: health?.texts_24h ?? null, ceiling: health?.text_ceiling ?? null, held: held ?? null, failed: health?.failed_24h ?? null, digest: digestPending ?? null, runs: health?.runs_24h ?? null, expectedRuns: expectedRuns ?? null }}
          sources={feeders.map((row) => ({ source: row.source, state: row.state, n: row.count24h ?? row.tempo.reduce<number>((n, v) => n + (v ?? 0), 0) })).filter((s) => s.n > 0).sort((a, b) => b.n - a.n)}
          active={sourceFilter} onPickSource={setSourceFilter} />
      )}

      {/* ── The stream: one list, newest first, heartbeat left out. ── */}
      <Band id="stream" label="Events" accent="var(--series-7)"
        meta={data ? <>newest first · {count(kinds.total_1h)} in the last hour, {count(kinds.total_24h)} in 24h · heartbeat hidden · click a row for its JSON</> : "…"}>
        <div data-filters style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, paddingBottom: 12 }}>
          <Segment value={severityFilter} onPick={setSeverityFilter}
            options={[{ id: null, label: "All", n: feed.length }, ...severityCounts.map(({ severity, n }) => ({ id: severity, label: severity, n, tone: SEV_COLOR[severity] }))]} />
          <select className="vigil-select" aria-label="Filter by source" value={sourceFilter ?? ""}
            onChange={(event) => setSourceFilter(event.target.value || null)}>
            <option value="">every source</option>
            {sourceChips.map((source) => {
              const n = feed.filter((row) => about(row).source === source).length;
              return <option key={source} value={source}>{source} ({n})</option>;
            })}
          </select>
          <Segment value={notificationsOnly ? "texts" : null} onPick={(id) => setNotificationsOnly(id === "texts")}
            options={[{ id: "texts", label: "notifications only", n: feed.filter((row) => row.type === "notification").length }]} />
          {filtering && (
            <button type="button" data-clear-filters
              onClick={() => { setSeverityFilter(null); setSourceFilter(null); setKindFilter(null); setNotificationsOnly(false); }}
              style={{ ...BODY, fontSize: 14, marginLeft: "auto", background: "transparent", border: 0, padding: "2px 0", cursor: "pointer", color: "var(--ash)", textDecoration: "underline", textDecorationColor: "var(--line-2)", textUnderlineOffset: 3, whiteSpace: "nowrap" }}>
              clear filters{kindFilter ? ` (kind: ${kindFilter})` : ""}
            </button>
          )}
        </div>
        {shown.length === 0
          ? <Missing quiet={!!data && feed.length === 0}>{data ? (feed.length === 0 ? "Nothing in the feed yet." : "Nothing in the feed matches that filter.") : "…"}</Missing>
          : <Stream rows={visible} events={allEvents} fresh={freshIds} now={now} />}
        {data && shown.length > visible.length && (
          <button type="button" data-feed-more onClick={() => setFeedOpen(true)}
            style={{ ...BODY, fontSize: 14, background: "transparent", border: 0, padding: "10px 0 0", cursor: "pointer", color: "var(--ash)", textDecoration: "underline", textDecorationColor: "var(--line-2)", textUnderlineOffset: 3 }}>
            Show all {shown.length}
          </button>
        )}
        {data && feedOpen && !filtering && shown.length > FEED_FOLD && (
          <button type="button" onClick={() => setFeedOpen(false)}
            style={{ ...BODY, fontSize: 14, background: "transparent", border: 0, padding: "10px 0 0", cursor: "pointer", color: "var(--ash)", textDecoration: "underline", textDecorationColor: "var(--line-2)", textUnderlineOffset: 3 }}>
            Show the newest {FEED_FOLD}
          </button>
        )}
        {data && feedDerived && <Footnote>/api/vigil serves no feed yet; these rows are read from the loaded event list.</Footnote>}
      </Band>

      {/* ── Roll call: who feeds me, and who fell silent. ── */}
      <Band id="emitters" label="Emitters" accent="var(--series-3)"
        meta={data
          ? <>{feeders.length} registered{late.length ? <> · <span style={{ color: "var(--halo)" }}>{late.length} need a look</span></> : ""} · {live.length} live · bars are events per hour, last {!tempoDerived || tempoCovered >= 24 ? "24h" : `${tempoCovered}h`} · click one to filter</>
          : "…"}>
        {rows.length === 0
          ? <Missing>{data ? "No emitters served and no sources have posted." : "…"}</Missing>
          : <RollCall rows={rows} scale={tempoScale} active={sourceFilter} onPick={setSourceFilter} />}
        {data && !fromRegistry && (
          <Missing>/api/vigil serves no emitters array yet, so this lists only the sources that have posted. An emitter that never posted is missing.</Missing>
        )}
      </Band>

      {/* ── The breakdowns. Every figure the API serves stays one click away. ── */}
      <div>
        <Tabs active={tab} onPick={pickTab} />
        <div style={{ paddingTop: 20 }}>

      {tab === "activity" && <Band rule={false} id="activity" label="Activity by kind" accent="var(--series-6)"
        meta={data
          ? <>last 24h · heartbeat excluded · <span style={{ color: kindCritical24 > 0 ? "var(--err)" : undefined }}>{count(kindCritical24)} critical</span>, {count(kindHigh24)} high{kindsDerived ? " · counted from the loaded event list" : ""} · click a kind to filter the stream</>
          : "…"}>
        {(kinds.rows ?? []).length === 0
          ? <Missing quiet={!!data}>{data ? "No events in the last 24 hours once the heartbeat is excluded." : "…"}</Missing>
          : (
            <div data-kinds-scroll style={{ minWidth: 0, overflowX: "auto" }}>
            <table data-kinds>
              <thead>
                <tr>
                  <th className="vk-kind" style={{ ...LABEL, ...FIRST }}>kind</th>
                  <th className="vk-n vk-1h" style={{ ...LABEL, textAlign: "right", paddingRight: 14 }}>1h</th>
                  <th className="vk-n" style={{ ...LABEL, textAlign: "right", paddingRight: 14 }}>24h</th>
                  {kindSeverities.map((severity) => (
                    <th key={severity} className={"vk-sev" + (severity === "info" ? " vk-info" : "")} title={severity} style={{ ...LABEL, textAlign: "right", paddingRight: 14 }}>
                      <span style={{ display: "inline-block", width: 5, height: 5, borderRadius: 3, background: SEV_COLOR[severity], marginRight: 6, verticalAlign: "middle" }} /><span className="vk-word">{severity}</span><span className="vk-letter">{severity.charAt(0).toUpperCase()}</span>
                    </th>
                  ))}
                  <th className="vk-new" style={{ ...LABEL, textAlign: "right", paddingRight: 0 }}>newest</th>
                </tr>
              </thead>
              <tbody>
                {(kinds.rows ?? []).map((row) => {
                  const active = kindFilter === row.kind;
                  return (
                    <tr key={row.kind} data-kind={row.kind} style={{ borderTop: HAIRLINE, background: active ? "var(--surface-1)" : undefined }}>
                      <td style={{ ...CELL, ...FIRST, boxShadow: active ? "inset 2px 0 0 var(--hand)" : undefined }}>
                        <button type="button" aria-pressed={active} onClick={() => setKindFilter(active ? null : row.kind)}
                          title={active ? "Show every kind in the feed" : `Show only ${row.kind} in the feed below`}
                          className="vigil-link"
                          style={{ ...BODY, fontSize: 14, background: "transparent", border: 0, padding: 0, cursor: "pointer", color: active ? "var(--hand)" : "var(--bone)", textDecoration: active ? "none" : "underline", textDecorationColor: "var(--line-2)", textUnderlineOffset: 3 }}>
                          {row.kind}
                        </button>
                        {/* below sm the 1h and newest columns fold under the name */}
                        <span className="vk-sub" style={{ ...FIG, fontSize: 12, color: "var(--pewter)" }}>1h {row.count_1h === 0 ? "0" : count(row.count_1h)} · newest {row.last_ts ? clock(row.last_ts) : "—"}</span>
                      </td>
                      <td className="vk-1h" style={{ ...NUM, color: row.count_1h === 0 ? "var(--pewter)" : "var(--ash)" }}>{row.count_1h === 0 ? "·" : <Num value={count(row.count_1h)} />}</td>
                      <td style={{ ...NUM, color: "var(--halo)" }}><Num value={count(row.count_24h)} /></td>
                      {kindSeverities.map((severity) => {
                        const value = row.by_severity_24h?.[severity] ?? 0;
                        return (
                          <td key={severity} className="vk-sev" title={severity + ": " + value} style={{ ...NUM, color: value === 0 ? "var(--pewter)" : severity === "critical" ? "var(--flare)" : "var(--halo)", background: value === 0 ? undefined : tint("var(--halo)", (0.03 + 0.12 * Math.sqrt(value / kindMax)) * 100) }}>
                            {value === 0 ? "·" : <Num value={count(value)} />}
                          </td>
                        );
                      })}
                      <td className="vk-new" style={{ ...NUM, paddingRight: 0, color: "var(--ink-2)" }}>{row.last_ts ? <Num value={ageText((now - Date.parse(row.last_ts)) / 60_000)} unit=" ago" /> : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          )}

        {/* What the tick did about them: notifications sent, held, failed. */}
        <div data-notifications style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "4px 14px", padding: "10px 0 4px", borderTop: HAIRLINE }}>
          <span style={{ ...BODY, color: "var(--ink-2)" }}>Notifications, last hour / 24h</span>
          {notes
            ? (["sent", "held", "failed"] as const).map((decision) => {
                const value = notes[decision] ?? { count_1h: 0, count_24h: 0 };
                const tone = value.count_24h === 0 ? "var(--ink-3)" : decision === "failed" ? "var(--err)" : "var(--ink-1)";
                return (
                  <span key={decision} data-notification={decision} style={{ ...BODY, whiteSpace: "nowrap" }}>
                    <span style={{ color: "var(--ink-2)" }}>{decision} </span>
                    <span style={{ color: tone }}><Num value={count(value.count_1h)} /> / <Num value={count(value.count_24h)} /></span>
                  </span>
                );
              })
            : <span style={{ ...BODY, color: "var(--warn)" }}>not served — the notification counts are unreported, not zero</span>}
        </div>

        {data && !fetchError && (data.stats
          ? <StatsStrip stats={data.stats} notStarted={notStarted} />
          : <Missing>/api/vigil serves no stats object yet: the rate, the minute strip and the day&apos;s totals are unreported, not zero.</Missing>)}
      </Band>}

      {/* ── Recent pings: every adapter's read on each of the last twelve ticks (ISC-67). ── */}
      {tab === "pings" && <Band rule={false} id="pings" accent="var(--series-4)" label="Recent pings"
        meta={data?.pings
          ? `last ${data.pings.ticks?.length ?? 0} ticks, newest first · one mark per adapter per tick · a tick every ${Math.round((data.pings.interval_seconds ?? 300) / 60)}m`
          : data ? undefined : "…"}>
        {!data
          ? <Missing>…</Missing>
          : !data.pings
            ? <Missing>/api/vigil serves no pings yet — per-adapter reads are unreported, not clean.</Missing>
            : (data.pings.ticks ?? []).length === 0
              ? <Missing>No ticks recorded in ticks.jsonl yet.</Missing>
              : <PingsPanel pings={data.pings} freshTick={freshTick && now - freshTick.at < FRESH_MS ? freshTick.ts : null} />}
      </Band>}

      {/* ── What was decided to tell the user. A decision outranks an event, so it sits above the stream. ── */}
      {tab === "ledger" && <Band rule={false} id="ledger" accent="var(--series-1)" label="Routing ledger" meta={ledger.length ? `last ${ledger.length} decisions, newest first` : undefined}>
        {ledger.length === 0
          ? <Missing>{data ? "No routing decisions recorded in this window." : "…"}</Missing>
          : (
            <table>
              {/* The event is the row's subject, so it takes the widest column; source
                  rides in front of the title and the two narrative cells wrap instead. */}
              {/* Event takes half the row and reason 22%; severity rides in the event
                  prefix beside its source so both stay legible at this width. */}
              <thead>
                <tr>
                  <th style={{ ...LABEL, ...FIRST, width: 70 }}>time</th>
                  <th style={{ ...LABEL, width: 96 }}>decision</th>
                  <th style={{ ...LABEL, width: "50%" }}>event</th>
                  <th style={{ ...LABEL, width: "20%" }}>reason</th>
                  <th style={LABEL}>state inputs</th>
                </tr>
              </thead>
              <tbody>
                {ledger.map((entry, index) => {
                  const previous = ledger[index - 1];
                  const opensGroup = !previous
                    || previous.event?.source !== entry.event?.source
                    || previous.event?.severity !== entry.event?.severity;
                  const critical = entry.event?.severity === "critical";
                  return (
                    <tr key={`${entry.ts}-${index}`} data-decision={entry.decision ?? "unknown"}
                      style={{ borderTop: opensGroup ? HAIRLINE : "none", background: critical ? CRIT_WASH : undefined }}>
                      <td style={{ ...CELL, ...FIRST, color: "var(--ink-3)", boxShadow: critical ? CRIT_RULE : undefined }}>{clock(entry.ts)}</td>
                      <td style={CELL}><Pill dim={DECISION_DIM[entry.decision ?? ""] ?? "neutral"}>{entry.decision ?? "unknown"}</Pill></td>
                      <td style={CELL} title={entry.event?.title ?? undefined} data-literal>
                        <span style={{ color: "var(--ink-3)" }}>{entry.event?.source ?? "—"}{" · "}</span>
                        <span style={{ color: SEV_COLOR[entry.event?.severity ?? ""] ?? "var(--ink-3)" }}>{entry.event?.severity ?? "—"}{" · "}</span>
                        <span style={{ color: "var(--ink-1)", fontWeight: critical ? 700 : undefined }}>{entry.event?.title ?? "—"}</span>
                      </td>
                      <td style={{ ...WRAP2, color: "var(--ink-2)" }} title={entry.reason ?? undefined} data-literal>
                        <span style={CLAMP2}>{entry.reason ?? "no reason recorded"}</span>
                      </td>
                      <td style={{ ...WRAP2, color: "var(--ink-2)" }}>
                        <span style={CLAMP3}><StateInputsCell inputs={entry.state_inputs} /></span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        {data && ledgerDerived && (
          <Missing>
            /api/vigil serves no ledger array yet — these rows are read straight from the notification records in the event list, so a decision that wrote no record is not here.
          </Missing>
        )}
      </Band>}

      {/* ── The shape of the day. The kind-by-severity breakdown lives in the Activity band now. ── */}
      {tab === "timeline" && <Band rule={false} id="timeline" label="Timeline" accent="var(--series-2)">
        {timeline.length === 0
          ? <Missing quiet={!!data}>{data ? "No events in the last 24 hours once the heartbeat is excluded." : "…"}</Missing>
          : (
            <>
              {/* The spike explains itself: which hour, how many, and who sent them. */}
              <div style={{ position: "relative", height: 18 }}>
                {peak && (
                  <span style={{
                    ...BODY, position: "absolute", bottom: 0, whiteSpace: "nowrap", color: "var(--ink-2)",
                    ...(peak.index > 14
                      ? { right: `${((24 - peak.index - 1) / 24) * 100}%` }
                      : { left: `${(peak.index / 24) * 100}%` }),
                  }}>
                    {peak.hour}:00 <span style={{ color: "var(--ink-3)" }}>·</span> {peak.total} events
                    {peak.source && <> <span style={{ color: "var(--ink-3)" }}>·</span> {peak.source}</>}
                  </span>
                )}
              </div>
              {/* Gridline every six hours, the current hour washed, and a solid baseline
                  so an empty hour still reads as an hour rather than as missing data. */}
              <div style={{ position: "relative" }} onMouseLeave={() => setHoverHour(null)}>
              {hoverHour != null && timeline[hoverHour] && (() => {
                const bucket = timeline[hoverHour];
                const start = Date.parse(bucket.hour_start);
                const total = SEVERITIES.reduce((sum, key) => sum + (bucket[key] ?? 0), 0);
                const sources = hourSources.get(start) ?? [];
                const hour = fmtClock(start);
                const end = fmtClock(start + HOUR);
                const covered = start >= coverageStart;
                return (
                  <div data-timeline-tip role="tooltip" className="glass-raised" style={{
                    ...BODY, fontSize: 14, position: "absolute", bottom: "calc(100% + 8px)", zIndex: 5, minWidth: 220, maxWidth: 320,
                    padding: "8px 12px", borderRadius: 6, pointerEvents: "none",
                    ...(hoverHour > 14 ? { right: `${((timeline.length - hoverHour - 1) / timeline.length) * 100}%` } : { left: `${(hoverHour / timeline.length) * 100}%` }),
                  }}>
                    <div style={{ color: "var(--ink-1)" }}>{hour}–{end}{hoverHour === timeline.length - 1 ? " (current hour)" : ""} · {total} event{total === 1 ? "" : "s"}</div>
                    {SEVERITIES.filter((severity) => (bucket[severity] ?? 0) > 0).map((severity) => (
                      <div key={severity} style={{ display: "flex", alignItems: "center", color: "var(--ink-2)" }}>
                        <span style={{ display: "inline-block", width: 5, height: 5, borderRadius: 3, background: SEV_COLOR[severity], marginRight: 6 }} />
                        {severity}<span style={{ ...FIG, marginLeft: "auto", paddingLeft: 12, color: "var(--halo)" }}>{bucket[severity]}</span>
                      </div>
                    ))}
                    {sources.length > 0 && (
                      <div style={{ borderTop: HAIRLINE, marginTop: 6, paddingTop: 6 }}>
                        {sources.slice(0, 6).map(([source, n]) => (
                          <div key={source} style={{ display: "flex", color: "var(--ink-2)" }}>
                            {source}<span style={{ ...FIG, marginLeft: "auto", paddingLeft: 12, color: "var(--halo)" }}>{n}</span>
                          </div>
                        ))}
                        {sources.length > 6 && <div style={{ color: "var(--ink-3)" }}>+{sources.length - 6} more sources</div>}
                      </div>
                    )}
                    {!covered && total > 0 && <div style={{ color: "var(--ink-3)", marginTop: 4 }}>sources: older than the loaded event list</div>}
                  </div>
                );
              })()}
              <div style={{ display: "flex", gap: 3, alignItems: "flex-end", height: 72, borderBottom: "1px solid var(--slate)" }}>
                {timeline.map((bucket, index) => {
                  const isNow = index === timeline.length - 1;
                  return (
                    <div key={bucket.hour_start ?? index} data-hour={bucket.hour_start} onMouseEnter={() => setHoverHour(index)}
                      style={{
                        flex: 1, height: "100%", display: "flex", flexDirection: "column", justifyContent: "flex-end", cursor: "default",
                        borderLeft: index % 6 === 0 ? "1px solid var(--line-2)" : undefined,
                        background: hoverHour === index ? "var(--surface-3)" : isNow ? "var(--surface-1)" : undefined,
                        boxShadow: isNow ? "inset 0 2px 0 var(--hand)" : undefined,
                      }}>
                      {[...SEVERITIES].reverse().map((severity) => {
                        const value = bucket[severity] ?? 0;
                        if (value === 0) return null;
                        return <span key={severity} style={{ height: `${(value / timelineMax) * 100}%`, minHeight: 2, background: SEV_COLOR[severity] }} />;
                      })}
                    </div>
                  );
                })}
              </div>
              </div>
              <div style={{ display: "flex", gap: 3, marginTop: 4 }}>
                {timeline.map((bucket, index) => {
                  const isNow = index === timeline.length - 1;
                  const label = isNow ? "now" : index % 6 === 0 ? `${hourLabel(bucket.hour_start)}:00` : "";
                  return (
                    <span key={index} style={{ ...FIG, fontSize: 12, flex: 1, color: isNow ? "var(--hand)" : "var(--pewter)", textAlign: isNow ? "right" : "left", overflow: "visible", whiteSpace: "nowrap" }}>
                      {label}
                    </span>
                  );
                })}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 14px", paddingTop: 8 }}>
                <span style={{ ...BODY, color: "var(--ink-2)" }}>
                  events per hour, last 24h · bar = one hour · colour = severity · tallest bar {timelineMax}/h · heartbeat excluded ({hiddenSelf} hidden)
                  {timelineDerived && " · counted from the loaded event list, not a served timeline"}
                </span>
                <span style={{ ...BODY, marginLeft: "auto", whiteSpace: "nowrap" }}>
                  <span style={{ color: "var(--ink-2)" }}>24h total </span>
                  <Num value={count(total24)} />
                  <span style={{ color: "var(--ink-2)" }}> · </span>
                  <Num value={count(critical24)} tone={critical24 > 0 ? "var(--err)" : undefined} />
                  <span style={{ color: "var(--ink-2)" }}> critical · </span>
                  <Num value={count(high24)} />
                  <span style={{ color: "var(--ink-2)" }}> high</span>
                </span>
                <span style={{ display: "flex", gap: 12 }}>
                  {SEVERITIES.map((severity) => (
                    <span key={severity} style={{ ...BODY, fontSize: 13, color: "var(--ash)", whiteSpace: "nowrap" }}>
                      <span style={{ display: "inline-block", width: 5, height: 5, borderRadius: 3, verticalAlign: "middle", background: SEV_COLOR[severity], marginRight: 5 }} />
                      {severity}
                    </span>
                  ))}
                </span>
              </div>
            </>
          )}

      </Band>}
      {tab === "database" && <Band rule={false} id="database" label="Event store" accent="var(--series-5)" meta={data ? "the remote event store and the local outbox · re-read every 15 s while this page is open" : "…"}>
        {!data ? <Missing>…</Missing> : <DatabasePanel database={data.database} fallbackStore={data.health?.store} now={now} />}
      </Band>}

      {tab === "latest" && <Band rule={false} id="latest" label="Raw events" accent="var(--series-8)"
        meta={data ? `newest ${Math.min(LATEST_COUNT, allEvents.length)} of ${allEvents.length} loaded · every field as served, heartbeat included · click a row for its JSON` : "…"}>
        {!data ? <Missing>…</Missing> : <LatestEvents events={allEvents} fresh={freshIds} />}
      </Band>}

        </div>
      </div>

      <p style={{ ...BODY, fontSize: 13, color: "var(--ink-3)", margin: 0 }}>
        Vigil is part of LifeOS: every subsystem posts to it, and this page reads its event store.
      </p>
      </div>
      </SampledCards>
    </PageShell>
  );
}
