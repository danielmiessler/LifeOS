import { PRIVATE_SKILL_NAMES } from "../../TOOLS/CodeDataBoundary.ts";
import { DIMENSIONS, freshnessTier, readLog, deriveCurrent } from "../../TOOLS/State.ts";
/**
 * Today Pulse module — the daily front door (the `/` and `/today` pages).
 *
 * Composes one payload from sources the system already owns and never invents
 * a number: the calendar tool (agenda), the Work board + Achilles + Vigil
 * (blockers), the Work board (top work), Prioritize (the recommended move),
 * HealthSync's daily files (body) and the State journal (mood). Every probe is
 * fail-soft: a failing source fills `errors[source]` and its panel renders the
 * error, never a blank page. A source that is absent from this install (a private
 * subsystem a public install does not carry) or not yet set up is not an error:
 * its probe throws `SourceUnavailable` and it lands in `unavailable[source]`,
 * which the panel renders as a designed empty state (or nothing, when the
 * source does not apply to this install).
 *
 * Routes:
 *   GET  /api/today            → composed payload (?fresh=1 bypasses the cache)
 *   POST /api/today/checkin    → { dim, value? } appended through State.ts log
 *   POST /api/today/todo       → { key, action: "done" | "delete" } closes one follow-up through the Workflows CLI
 *
 * Who may call: the payload is the principal's day (calendar titles, places and meeting links, sleep and health
 * figures, mood notes, open work), so every route answers only a caller Pulse's own gates admit, and this module
 * checks that itself rather than trusting a gate it cannot see (todayCallerRefusal below). pulse.ts passes the
 * socket's peer address and its port; a call without them is refused. A non-loopback peer must be one of the
 * principal's tailnet devices (lanCallerRefusal); a loopback peer must pass the tailnet identity gate and the
 * anti-DNS-rebinding Host check (callerRefusal); the check-in write is also held to the cross-site write gate.
 * Pulse has no sign-in, so the socket peer and those gates are the authority (lib/host-guard.ts).
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { hub, liveResponse, startLive, type LiveSource } from "./live.ts";
import { isSampleEntry } from "../lib/scaffold.ts";
import { definitionsDir, NAME_RE } from "../../WORKFLOWS/engine/paths.ts";
import { OVERDUE_DAYS, REMINDED_DAYS, followupEnded, followupFacts, followupStateDir, lastReply } from "../../TOOLS/FollowUpRetire.ts";
import { promisify } from "node:util";
import { getClaudeDir } from "../../TOOLS/Paths.ts";
import { principalTimezone } from "../../TOOLS/lib/Timezone.ts";
import { isIdle } from "../../TOOLS/lib/CurrentWork.ts";
import { startRun as startPrioritizeRun } from "./prioritize.ts";
import { callerRefusal, isForbiddenCrossSiteWrite, isLoopbackPeer, lanCallerRefusal } from "../lib/host-guard.ts";
import { loadTailnetAccess } from "../lib/tailnet-identity.ts";

const run = promisify(execFile);
const MODULE_NAME = "today";
const REMOTE_TTL_MS = 60_000;
// Every Today source is at most a minute old, the calendar included, so a moved appointment shows in the next poll (ISC-661).
const CALENDAR_TTL_MS = 60_000;

function claudeDir(): string {
  return getClaudeDir();
}
const lifeosDir = () => join(claudeDir(), "LIFEOS");
const userDir = () => join(lifeosDir(), "USER");
const pulseOrigin = () => `http://127.0.0.1:${process.env.PULSE_PORT || "31337"}`;

// ── Types ──

export type Severity = "critical" | "high" | "medium";

export interface CalendarItem {
  id?: string;
  summary?: string;
  status?: string;
  calendar?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  attendees?: Array<{ self?: boolean; responseStatus?: string }>;
}

export interface AgendaEvent {
  id: string;
  title: string;
  calendar: string | null;
  start: string;
  end: string;
  startLabel: string;
  endLabel: string;
  minutes: number;
  location: string | null;
  link: string | null;
  state: "past" | "now" | "next" | "later";
  minutesUntil: number | null;
}

export interface DayFrame { title: string; day: number; of: number; calendar: string | null }

export interface Agenda {
  date: string;
  events: AgendaEvent[];
  allDay: Array<{ title: string; calendar: string | null }>;
  frames: DayFrame[];
  next: AgendaEvent | null;
  current: AgendaEvent | null;
  tomorrow: AgendaEvent[];
  bookedMinutes: number;
  remainingMinutes: number;
}

/** Whose move a blocker is: the principal's, or something the assistant can work on its own (ISC-1366). */
export type BlockerOwner = "you" | "assistant";

export interface Blocker {
  id: string;
  source: "work" | "achilles" | "vigil" | "system";
  severity: Severity;
  title: string;
  detail: string | null;
  href: string;
  ts: string | null;
  count: number;
  owner: BlockerOwner;
}

export interface WorkIssue {
  number: number;
  title: string;
  url?: string;
  state?: string;
  labels: string[];
  updatedAt?: string;
  column: string;
}

export interface RankedWork {
  number: number;
  title: string;
  url: string | null;
  column: string;
  priority: number | null;
  owner: "you" | "needs-you" | "unassigned" | "agent";
  fire: boolean;
  updatedAt: string | null;
}

export interface Recommendation {
  id: string;
  title: string;
  why: string;
  next_action: string;
  priority: string;
  confidence: number;
  category: string;
  evidence: Array<{ label: string; url?: string; source: string; ref?: string }>;
  context: string[];
  alsoOnDeck: Array<{ id: string; title: string; priority: string }>;
  summary: string | null;
  generated_at: string | null;
  /** Evidence items and recommendations dropped because their issue or Achilles entry closed after Prioritize wrote them (ISC-659). */
  settled: number;
  /** Who makes the move (ISC-1399). */
  actor?: "principal" | "assistant";
  /** The first TELOS goal the move cites, null when it cites none (Pulse ISA ISC-1381). */
  goal?: string | null;
}

export interface HealthDay {
  date: string;
  sleep_score: number | null;
  readiness: number | null;
  sleep_h: number | null;
  efficiency: number | null;
  hrv: number | null;
  resting_hr: number | null;
  steps: number | null;
  activity: number | null;
}

export interface MoodDim {
  dim: string;
  name: string;
  label: string;
  kind: "rating" | "freshness";
  value: number | null;
  ts: string | null;
  ageHours: number | null;
  tier: "fresh" | "aging" | "stale" | "never";
  note: string | null;
}

// ── Unavailable sources (absent from this install, or not set up yet) ──

export type UnavailableState = "not-installed" | "not-configured";

export interface Unavailable {
  state: UnavailableState;
  /** Short heading for the empty state, e.g. "No calendar connected". */
  title: string;
  /** One sentence for a stranger: what it is and how to set it up. Null = show nothing. */
  message: string | null;
}

/** Thrown by a probe whose source is absent or unconfigured; `settle` files it under `unavailable`, never `errors`. */
export class SourceUnavailable extends Error {
  readonly unavailable: Unavailable;
  constructor(state: UnavailableState, title: string, message: string | null) {
    super(title);
    this.name = "SourceUnavailable";
    this.unavailable = { state, title, message };
  }
}

/**
 * Read a sibling module's own "this subsystem is not here" answer. A module whose
 * implementation is absent answers `{ available: false }`; one that needs setup
 * answers `{ setup_required: true }` or `{ configured: false }`. Anything else is not an unavailability.
 */
export function unavailableFrom(body: unknown): { kind: "absent" | "setup"; reason: string | null } | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { available?: unknown; setup_required?: unknown; configured?: unknown; reason?: unknown };
  const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim() : null;
  if (b.available === false) return { kind: "absent", reason };
  if (b.setup_required === true || b.configured === false) return { kind: "setup", reason };
  return null;
}

// ── Deliveries ──

export type Carrier = "amazon" | "ups" | "fedex" | "usps" | "dhl" | "ontrac";
export interface Delivery {
  merchant: string; order_id: string; status: string; eta_start: string | null; stage: string | null;
  /** True or false only when the tracker said so; null when it is not known. */
  shipped: boolean | null; carrier: Carrier | null; items: Array<{ title: string; qty: number }>;
}
/** A shipment Amazon says arrived, on the principal's calendar day it arrived. */
export interface Delivered { merchant: string; order_id: string; status: string; delivered_on: string; items: Array<{ title: string; qty: number }> }
export interface Deliveries { as_of: string; age_hours: number; stale: boolean; items: Delivery[]; delivered: Delivered[] }

const CARRIERS = new Set(["amazon", "ups", "fedex", "usps", "dhl", "ontrac"]);
/** A snapshot older than this is shown with its time and marked stale; the refresh runs four times a day. */
export const DELIVERIES_STALE_HOURS = 8;
/** How far back the Delivered tab shows (the refresh saves the same window). */
export const DELIVERED_DAYS = 14;

/**
 * What is on its way to the principal, from the deliveries snapshot the Order skill writes
 * (`skills/Order/Tools/Amazon.ts deliveries --write`, run by the deliveries-refresh workflow). Rows whose first promised
 * day has passed are left out, since the snapshot cannot say they are still coming. No snapshot is "not set up", never
 * an error.
 */
export function readDeliveries(path: string, now: Date, timeZone?: string): Deliveries {
  if (!existsSync(path)) {
    throw new SourceUnavailable("not-configured", "No deliveries yet",
      "Incoming orders appear here once the Order skill's deliveries refresh has run.");
  }
  const snap = JSON.parse(readFileSync(path, "utf8")) as { generated_at?: unknown; deliveries?: unknown; delivered?: unknown };
  const asOf = typeof snap.generated_at === "string" && !Number.isNaN(Date.parse(snap.generated_at)) ? snap.generated_at : null;
  if (!asOf || !Array.isArray(snap.deliveries)) throw new Error("the deliveries snapshot is not readable");
  const today = localDateKey(now, timeZone);
  const items: Delivery[] = [];
  for (const d of snap.deliveries as Array<Record<string, unknown>>) {
    const eta = typeof d.eta_start === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.eta_start) ? d.eta_start : null;
    if (eta && eta < today) continue;
    if (typeof d.order_id !== "string" || typeof d.status !== "string") continue;
    items.push({
      merchant: typeof d.merchant === "string" ? d.merchant : "amazon", order_id: d.order_id, status: d.status, eta_start: eta,
      stage: typeof d.stage === "string" ? d.stage : null, shipped: d.shipped === true ? true : d.shipped === false ? false : null,
      carrier: typeof d.carrier === "string" && CARRIERS.has(d.carrier) ? (d.carrier as Carrier) : null,
      items: (Array.isArray(d.items) ? d.items : []).filter((i: any) => typeof i?.title === "string")
        .map((i: any) => ({ title: i.title, qty: Number.isSafeInteger(i.qty) && i.qty > 0 ? i.qty : 1 })),
    });
  }
  items.sort((a, b) => (a.eta_start ?? "9999").localeCompare(b.eta_start ?? "9999"));
  // What already arrived, newest first. A snapshot written before this list existed reads as nothing delivered.
  const since = new Date(Date.parse(today + "T12:00:00Z") - DELIVERED_DAYS * 86_400_000).toISOString().slice(0, 10);
  const delivered: Delivered[] = [];
  for (const d of (Array.isArray(snap.delivered) ? snap.delivered : []) as Array<Record<string, unknown>>) {
    const on = typeof d.delivered_on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.delivered_on) ? d.delivered_on : null;
    if (!on || on < since || typeof d.order_id !== "string" || typeof d.status !== "string") continue;
    delivered.push({
      merchant: typeof d.merchant === "string" ? d.merchant : "amazon", order_id: d.order_id, status: d.status, delivered_on: on,
      items: (Array.isArray(d.items) ? d.items : []).filter((i: any) => typeof i?.title === "string")
        .map((i: any) => ({ title: i.title, qty: Number.isSafeInteger(i.qty) && i.qty > 0 ? i.qty : 1 })),
    });
  }
  delivered.sort((a, b) => b.delivered_on.localeCompare(a.delivered_on));
  const ageHours = Math.max(0, (now.getTime() - Date.parse(asOf)) / 3_600_000);
  return { as_of: asOf, age_hours: Math.round(ageHours * 10) / 10, stale: ageHours > DELIVERIES_STALE_HOURS, items, delivered };
}

// ── This week: the dated steps of his open matters ──

/** A matter as the Matters tool lists it (`Matters.ts list --all --json`); only the fields This week reads. */
export interface MatterLike { id: string; title: string; state: string; dates: Array<{ label: string; when: string }> }

/** One dated step of an open matter, falling from today through seven days ahead (ISC-1356). */
export interface WeekStep {
  /** The matter's key, the one `Matters.ts card <key>` takes. */
  key: string;
  title: string;
  label: string;
  /** `YYYY-MM-DD` or `YYYY-MM-DD HH:mm`, in his zone. */
  when: string;
  /** Whole days from today; 0 is today. */
  days: number;
}

/** How many days ahead This week reaches, counting today as day 0. */
export const WEEK_DAYS = 7;
/** The matter states that are open (CENSUS genera: active, waiting and blocked; done and dropped are closed). */
const OPEN_MATTER_STATES: ReadonlySet<string> = new Set(["active", "waiting", "blocked"]);
const MATTER_WHEN = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?$/;
const CANCELLED_STEP = /\bcancell?ed\b/i;

/**
 * Every dated step of an open matter from today through seven days ahead in the principal's zone, soonest first. A date
 * with no time is the whole day, so it stays until the day ends; a step with a time leaves once that time has passed.
 * Steps labelled cancelled are left out. Pure: the clock and zone are arguments.
 */
export function buildWeek(matters: MatterLike[], now: Date, timeZone?: string): WeekStep[] {
  return matterSteps(matters, now, timeZone, WEEK_DAYS);
}

/** The dated steps of open matters from today through `maxDays` ahead: the one reader This week and the horizons share. */
export function matterSteps(matters: MatterLike[], now: Date, timeZone: string | undefined, maxDays: number): WeekStep[] {
  const today = localDateKey(now, timeZone);
  const clock = hhmm(now, timeZone);
  const steps: WeekStep[] = [];
  for (const m of matters) {
    if (!OPEN_MATTER_STATES.has(m.state)) continue;
    for (const d of m.dates) {
      const parts = MATTER_WHEN.exec(d.when);
      if (!parts || CANCELLED_STEP.test(d.label)) continue;
      const days = dayDiff(today, parts[1]!);
      if (!Number.isFinite(days) || days < 0 || days > maxDays) continue;
      if (days === 0 && parts[2] && parts[2] < clock) continue;
      steps.push({ key: m.id.replace(/^matter:/, ""), title: m.title || "Untitled matter", label: d.label, when: d.when, days });
    }
  }
  return steps.sort((a, b) => a.when.localeCompare(b.when) || a.title.localeCompare(b.title) || a.label.localeCompare(b.label));
}

/** The Matters tool's JSON list, shape-checked. No matter at all is "not set up"; anything unreadable is an error. */
export function parseMatters(stdout: string): MatterLike[] {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { throw new Error("the Matters list is not readable"); }
  if (!Array.isArray(parsed)) throw new Error("the Matters list is not readable");
  const out: MatterLike[] = [];
  for (const m of parsed as Array<Record<string, unknown>>) {
    if (typeof m?.id !== "string" || typeof m.title !== "string" || typeof m.state !== "string" || !Array.isArray(m.dates)) {
      throw new Error("the Matters list is not readable");
    }
    out.push({
      id: m.id, title: m.title, state: m.state,
      dates: (m.dates as Array<Record<string, unknown>>).filter((d) => typeof d?.label === "string" && typeof d.when === "string") as MatterLike["dates"],
    });
  }
  if (out.length === 0) {
    throw new SourceUnavailable("not-configured", "No matters yet",
      "Dated steps of the things you are tracking, a permit or a trip, appear here once the Matters tool has recorded one.");
  }
  return out;
}

/**
 * Fold the Matters store in a child process because the synchronous scan can block the daemon's event loop.
 */
async function loadMatters(): Promise<MatterLike[]> {
  const tool = join(lifeosDir(), "TOOLS", "Matters.ts");
  if (!existsSync(tool)) throw new SourceUnavailable("not-installed", "No matters tracked", null);
  let stdout: string;
  try {
    ({ stdout } = await run(process.execPath, [tool, "list", "--all", "--json"], { timeout: 20_000, maxBuffer: 8_000_000 }));
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
  return parseMatters(stdout);
}

// ── On task: what today, this week and this month ask of him, each tied to the goal it serves (Pulse ISA F70) ──
//
// Today composes this from what other owners already compute and adds no measurement of its own: the goals are TELOS's,
// read through the ideal-state goal reader; the counts are the daily reconcile report's (the Loop's measurement); the goal
// a recommendation or a card serves is the link Prioritize and the board already carry; the dated steps are Matters'.

/** A TELOS goal as the ideal-state goal reader gives it: its place in the list, its own words, its status, its registry id. */
export interface GoalLike { index: number; text: string; status: string; ref: string | null }
/** One rate row of the daily reconcile report, with the goal its ideal-state row is bound to. */
export interface PaceRow {
  key: string; text: string; goalRef: string | null; per: string;
  week: { count: number; target: number } | null; month: { count: number; target: number } | null;
  /** The instant the row's current period ends (the next one starts). */
  period_end: string | null;
}
export interface GoalsInput { goals: GoalLike[]; pace: { generated_at: string; rows: PaceRow[] } | null }

export interface HorizonGoal {
  /** G and the goal's place in TELOS GOALS. */
  id: string; title: string; text: string;
  /** The soonest date the goal's own words name that has not passed, and the days to it. */
  by: string | null; days: number | null;
  /** Something he or the assistant does, a count, or the Move serves it today or this week (ISC-1380). */
  moving: boolean;
}
export interface HorizonItem {
  /** Names the source row: todo:<follow-up name>, rec:<id>, card:<number>, pace:<row>:<period>, matter:<key>:<when>:<label>, goal:<id>:<date> (ISC-1388). */
  key: string;
  kind: "do" | "count" | "date" | "milestone";
  text: string; sub: string | null;
  /** The whole title when `text` is its short label (ISC-1408). */
  full?: string;
  /** The goal it serves, or null for the things life asks that serve none. */
  goal: string | null;
  owner: "you" | "assistant";
  /** YYYY-MM-DD or YYYY-MM-DD HH:mm in his zone. */
  when: string | null; days: number | null;
  count: { have: number; need: number } | null;
  done: boolean; href: string | null;
}
export interface Horizons {
  today: HorizonItem[]; week: HorizonItem[]; month: HorizonItem[];
  goals: HorizonGoal[];
  /** Goals parked to a date still ahead. */
  parked: number;
  pace_as_of: string | null;
  /** The reconcile report is unreadable or too old to count from, so no count is listed (ISC-1378). */
  pace_stale: boolean;
  /** The key of his top-ranked move, drawn as Next in a Today cell (ISC-1400); null when Prioritize ranks none of his. */
  next: string | null;
}

/** How far "this month" reaches, counting today as day 0; "this week" is days 1 to WEEK_DAYS. */
export const MONTH_DAYS = 31;
/** A reconcile report older than this is not counted from; the Loop's own bound (LOOP/Weeks.ts STALE_HOURS). */
export const PACE_STALE_HOURS = 36;

/** A goal's or a row's words without their asides: leading [tags], a "(nosync)" mark and every parenthetical. */
export function stripAsides(text: string): string {
  let p = text, q: string;
  do { q = p; p = p.replace(/\s*\([^()]*\)/g, ""); } while (p !== q);
  return p.replace(/^\s*(?:\[[^\]]*\]\s*)+/, "").replace(/\s+/g, " ").trim();
}

/** A goal's short title, cut from its own words at the first colon, date clause or sentence end. */
export function goalTitle(text: string): string {
  const plain = stripAsides(text);
  // A goal's title stops where its detail starts, ", plus …" included, so the band's goal cell reads in full (ISC-1408).
  const cut = plain.search(/: | by | from |\. | — |, plus /);
  return (cut > 0 ? plain.slice(0, cut) : plain).trim().replace(/[.,;:]$/, "") || plain;
}

/** Every date a goal's own words name ("by 2027-03-31", "by end of 2027", "by 2028"), soonest first. */
export function goalDates(text: string): string[] {
  const plain = stripAsides(text);
  const out = new Set<string>();
  for (const m of plain.matchAll(/\bby\s+(\d{4}-\d{2}-\d{2})\b/gi)) out.add(m[1]!);
  for (const m of plain.matchAll(/\bby\s+(?:the\s+)?(?:end\s+of\s+)?(\d{4})\b(?!-\d)/gi)) out.add(m[1] + "-12-31");
  return [...out].sort();
}

/** The date a goal is parked to, "" when it is parked with no date, null when it is not parked. */
export function parkedTo(text: string): string | null {
  const m = /\[PARKED(?:\s+(?:to|until)\s+(\d{4}-\d{2}-\d{2}))?/i.exec(text);
  return m ? (m[1] ?? "") : null;
}

/** A rate row's words as a label: its asides and the leading "I" gone, cut at the first comma, a capital first. */
export function paceLabel(text: string): string {
  const plain = stripAsides(text).replace(/^I\s+/, "");
  const cut = plain.indexOf(", ");
  // Condensed for a cell (ISC-1408): the column already says week or month, and "at least" adds nothing to a count.
  return (cut > 0 ? plain.slice(0, cut) : plain).trim().replace(/[.;:]$/, "")
    .replace(/\s+(from|by|until|starting)\s+\d{4}-\d{2}-\d{2}\b.*$/i, "")
    .replace(/\bat least\s+/i, "").replace(/\s+(a|per|every|each)\s+(day|week|month|year)$/i, "")
    .replace(/^\p{Ll}/u, (c) => c.toUpperCase());
}

/** The first TELOS goal a recommendation's evidence cites (Prioritize writes it as source "telos", ref "G<n>"). */
export function citedGoal(evidence: Array<{ source: string; ref?: string }> | undefined): string | null {
  for (const e of evidence ?? []) if (e.source === "telos" && /^G\d+$/.test(e.ref ?? "")) return e.ref!;
  return null;
}

/** The rate rows of a reconcile report in the shape the horizons read; anything that is not a rate row is left out. */
export function paceFrom(report: unknown, goalOf: (rowKey: string) => string | null): GoalsInput["pace"] {
  const r = report as { generated_at?: unknown; rows?: unknown } | null;
  if (!r || typeof r.generated_at !== "string" || !Array.isArray(r.rows)) return null;
  const pair = (v: unknown) => {
    const p = v as { count?: unknown; target?: unknown } | undefined;
    return p && typeof p.count === "number" && typeof p.target === "number" ? { count: p.count, target: p.target } : null;
  };
  const rows: PaceRow[] = [];
  for (const row of r.rows as Array<Record<string, unknown>>) {
    const rate = row?.rate as { per?: unknown; period_end?: unknown; horizons?: { week?: unknown; month?: unknown } } | undefined;
    if (!rate || typeof row.key !== "string" || typeof row.text !== "string" || typeof rate.per !== "string") continue;
    rows.push({
      key: row.key, text: row.text, goalRef: goalOf(row.key), per: rate.per,
      week: pair(rate.horizons?.week), month: pair(rate.horizons?.month),
      period_end: typeof rate.period_end === "string" ? rate.period_end : null,
    });
  }
  return { generated_at: r.generated_at, rows };
}

export interface HorizonInputs {
  goals: GoalLike[];
  pace: GoalsInput["pace"];
  recs: NonNullable<PrioritizeLatest["recommendations"]>;
  /** Prioritize's focus, its ranked first ids: the first of his among them is Next (ISC-1400). */
  focus: string[];
  cards: WorkIssue[];
  /** The principal's lane label on the board. */
  lane: string;
  /** null when the Matters store could not be read: its steps are then left out. */
  matters: MatterLike[] | null;
  /** The to-do list as buildTodos ranked it; what is due today goes in the Today column (ISC-1488). Absent or null: none. */
  todos?: TodoItem[] | null;
}

const ITEM_RANK = (i: HorizonItem): number =>
  i.key.startsWith("todo:") ? -1 : i.kind === "do" ? (i.owner === "you" ? 0 : 5) : i.kind === "count" ? (i.done ? 4 : 1) : i.kind === "milestone" ? 2 : 3;

/** The horizons (ISC-1375 to ISC-1381, ISC-1388). Pure: the clock and zone are arguments, and it reads nothing. */
export function buildHorizons(input: HorizonInputs, now: Date, timeZone?: string): Horizons {
  const today = localDateKey(now, timeZone);
  const live = input.goals.filter((g) => g.status === "active");
  const isParked = (g: GoalLike) => { const to = parkedTo(g.text); return to !== null && (to === "" || to > today); };
  const listed = live.filter((g) => !isParked(g));
  const ids = new Set(listed.map((g) => "G" + g.index));
  const byRef = new Map(listed.flatMap((g) => (g.ref ? [[g.ref, "G" + g.index] as const] : [])));
  const out: Record<"today" | "week" | "month", HorizonItem[]> = { today: [], week: [], month: [] };
  const horizonOf = (days: number) => (days <= 0 ? "today" : days <= WEEK_DAYS ? "week" : "month");

  // What he does: every move of his that cites a listed goal (ISC-1376). A move the assistant makes once he okays it is
  // never a band item: the top one is Your call's (ISC-1400). His top-ranked move is Next, always in a Today cell, in its
  // goal's row or, citing none, in the row for what serves no goal.
  const mine = input.recs.filter((r) => !byAssistant(r));
  const byId = new Map(mine.map((r) => [r.id, r]));
  const nextRec = input.focus.map((id) => byId.get(id)).find(Boolean) ?? mine.find((r) => r.priority === "now") ?? mine[0] ?? null;
  const recGoals = new Set<string>();
  for (const r of mine) {
    const cited = citedGoal(r.evidence);
    const goal = cited && ids.has(cited) ? cited : null;
    const isNext = r === nextRec;
    if (!goal && !isNext) continue;
    if (goal) recGoals.add(goal);
    // Next carries its why, one click away on the band (ISC-1402).
    out[isNext || r.priority === "now" ? "today" : "week"].push({
      key: "rec:" + r.id, kind: "do", text: r.label?.trim() || r.title, full: r.title, sub: isNext ? r.why || null : null, goal, owner: "you", when: null, days: null, count: null, done: false, href: "/prioritize",
    });
  }

  // The board's goal-labelled cards, this week (ISC-1377).
  const laneLc = input.lane.toLowerCase();
  for (const c of input.cards) {
    if ((c.state ?? "OPEN").toUpperCase() !== "OPEN" || /^(complete|done)$/i.test(c.column)) continue;
    const goal = c.labels.map((l) => /^goal:(G\d+)$/i.exec(l)?.[1]?.toUpperCase()).find(Boolean);
    if (!goal || !ids.has(goal)) continue;
    const his = (laneLc !== "" && c.labels.some((l) => l.toLowerCase() === laneLc)) || c.labels.some((l) => /^Status:needs-human$/i.test(l));
    // A card for a goal one of his moves already serves is the same work under another id: drawn once, as his move (ISC-1408).
    if (recGoals.has(goal)) continue;
    out.week.push({
      key: "card:" + c.number, kind: "do", text: plainTitle(c.title).replace(/^\s*\[[^\]]*\]\s*/, ""), sub: c.column.replace(/-/g, " "),
      goal, owner: his ? "you" : "assistant", when: null, days: null, count: null, done: false, href: c.url ?? null,
    });
  }

  // The counts the reconcile measured (ISC-1378); never from a report too old to trust.
  const paceAge = input.pace ? (now.getTime() - Date.parse(input.pace.generated_at)) / 3_600_000 : NaN;
  const paceStale = !(paceAge <= PACE_STALE_HOURS);
  if (input.pace && !paceStale) {
    for (const r of input.pace.rows) {
      const goal = (r.goalRef && byRef.get(r.goalRef)) || null;
      const text = paceLabel(r.text);
      const count = (p: { count: number; target: number }) => ({ have: p.count, need: Math.max(1, Math.round(p.target)) });
      if (r.per === "week" && r.week) {
        const end = r.period_end && Number.isFinite(Date.parse(r.period_end)) ? localDateKey(new Date(Date.parse(r.period_end) - 1000), timeZone) : null;
        const c = count(r.week);
        out.week.push({ key: "pace:" + r.key + ":week", kind: "count", text, sub: null, goal, owner: "you", when: end, days: end ? dayDiff(today, end) : null, count: c, done: c.have >= c.need, href: "/telos" });
      }
      // A monthly target always has its month; a weekly one shows its month only when it is bound to a goal, where the longer count says something the week does not.
      if (r.month && (r.per === "month" || (r.per === "week" && goal))) {
        const c = count(r.month);
        // Use the monthly count as the target shown here and omit the weekly number from the label.
        out.month.push({ key: "pace:" + r.key + ":month", kind: "count", text: text.replace(/(^|\s)(\d+(\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten)\s+/i, "$1").replace(/^\p{Ll}/u, (ch) => ch.toUpperCase()), sub: null, goal, owner: "you", when: null, days: null, count: c, done: c.have >= c.need, href: "/telos" });
      }
    }
  }

  // What he asked to be put on his list and is due today, in the Today column ahead of the rest of his moves (ISC-1488).
  // A follow-up names no goal, so these sit in the no-goal row's Today cell, first.
  const todayTodos = dueToday(input.todos ?? []);
  for (const t of todayTodos) {
    out.today.push({ key: "todo:" + t.key, kind: "do", text: t.title, full: t.title, sub: null, goal: null, owner: "you", when: t.when, days: t.days, count: null, done: false, href: null });
  }
  const sameThing = (title: string) => { const m = title.toLowerCase().trim(); return m.length > 0 && todayTodos.some((t) => t.title.toLowerCase().includes(m)); };

  // The dated steps of his matters, in the horizon each falls in (ISC-1379). A step today whose matter is a to-do due
  // today is the same thing under another store's id: drawn once, as the to-do (ISC-1488).
  for (const st of matterSteps(input.matters ?? [], now, timeZone, MONTH_DAYS)) {
    if (st.days <= 0 && sameThing(st.title)) continue;
    out[horizonOf(st.days)].push({
      key: "matter:" + st.key + ":" + st.when + ":" + st.label, kind: "date", text: st.label, sub: st.title, goal: null, owner: "you",
      when: st.when, days: st.days, count: null, done: false, href: null,
    });
  }

  // The goals themselves, and a goal's own date once it is inside the month (ISC-1375, ISC-1379).
  const served = new Set<string>();
  for (const i of [...out.today, ...out.week]) if (i.goal && (i.kind === "do" || i.kind === "count")) served.add(i.goal);
  const goals: HorizonGoal[] = listed.map((g) => {
    const id = "G" + g.index;
    const by = goalDates(g.text).find((d) => d >= today) ?? null;
    const days = by ? dayDiff(today, by) : null;
    const title = goalTitle(g.text);
    if (by && days !== null && days <= MONTH_DAYS) {
      out[horizonOf(days)].push({ key: "goal:" + id + ":" + by, kind: "milestone", text: title, sub: null, goal: id, owner: "you", when: by, days, count: null, done: false, href: "/telos" });
    }
    return { id, title, text: g.text, by, days, moving: served.has(id) };
  });

  const order = (a: HorizonItem, b: HorizonItem) => ITEM_RANK(a) - ITEM_RANK(b) || (a.when ?? "9999").localeCompare(b.when ?? "9999") || a.text.localeCompare(b.text);
  return {
    today: out.today.sort(order), week: out.week.sort(order), month: out.month.sort(order), goals,
    parked: live.length - listed.length, pace_as_of: input.pace?.generated_at ?? null, pace_stale: paceStale,
    next: nextRec ? "rec:" + nextRec.id : null,
  };
}

/**
 * The reader's own goals from TELOS's live goals: the shipped scaffold's "(sample) …" goals are the template, not theirs
 * (lib/scaffold.ts), so they are left out, and a TELOS holding no goal of the reader's own is not set up: it throws
 * SourceUnavailable, which files goals under `unavailable` and lets the dashboard draw the goals sample (Pulse ISA F67,
 * ISC-1327; a fresh install's untouched TELOS.md left the part unfiled and drew its placeholders as goals). Each goal keeps
 * its index and id in the full list, so ids line up with the registry.
 */
export function readerGoals(live: { goals: ReadonlyArray<{ text: string; status: GoalLike["status"] }>; ids: ReadonlyArray<string | undefined> }): GoalLike[] {
  const goals: GoalLike[] = live.goals.flatMap((g, index) => (isSampleEntry(g.text) ? [] : [{ index, text: g.text, status: g.status, ref: live.ids[index] ?? null }]));
  if (goals.length === 0) {
    throw new SourceUnavailable("not-configured", "No goals yet",
      "What today, this week and this month ask of you, tied to your goals, appears here once TELOS holds a goal.");
  }
  return goals;
}

/**
 * The goals and the pace, read from the ideal-state code the Loop already runs (IDEALSTATE/Ids.ts, Rows.ts, Store.ts): small
 * local files, read in process. An install without that code has no goals to show; a TELOS with no goal is not set up yet.
 */
async function loadGoals(): Promise<GoalsInput> {
  let mods: [typeof import("../../IDEALSTATE/Ids.ts"), typeof import("../../IDEALSTATE/Rows.ts"), typeof import("../../IDEALSTATE/Store.ts")];
  try {
    mods = await Promise.all([import("../../IDEALSTATE/Ids.ts"), import("../../IDEALSTATE/Rows.ts"), import("../../IDEALSTATE/Store.ts")]);
  } catch {
    throw new SourceUnavailable("not-installed", "No goals tracked", null);
  }
  const [ids, rows, store] = mods;
  const goals = readerGoals(ids.liveGoals());
  // The goal a measured row serves is on its ideal-state row; the report carries only the row's key.
  const bound = new Map(rows.allRows().flatMap((r) => (r.id && r.goal ? [[r.id, r.goal] as const] : [])));
  const report = store.readJson<unknown>(store.statePath("reconcile.json"), null);
  return { goals, pace: paceFrom(report, (key) => bound.get(key) ?? null) };
}

// ── To do: the reminders and follow-ups the assistant is tracking for him (Pulse ISA F70) ──
//
// Every follow-up is a `followup-<name>` workflow definition (PREFERENCES § Workflows): a one-time reminder at a set time,
// a check that waits on someone's reply by a date, or a watch that tells him when something happens. Today lists them as
// his to-do list and adds no store of its own: the definitions are the list.

/** One follow-up definition, as its YAML states it; only the fields the list reads. */
export interface FollowupLike {
  name: string; description: string;
  /** A plain title the definition carries for its check (the follow-up check step's `with.title`), when it has one. */
  title: string | null;
  /** The one-time trigger's instant, for a reminder. */
  at: string | null;
  /** The day a reply-wait is due, and the thread its checker keeps its state under. */
  checkOn: string | null; thread: string | null;
  /** A step of it reaches the principal. */
  reachesHim: boolean;
}
export interface TodoItem {
  key: string; title: string; detail: string;
  kind: "reminder" | "waiting" | "watching";
  /** YYYY-MM-DD or YYYY-MM-DD HH:mm in his zone. */
  when: string | null; days: number | null;
  state: "upcoming" | "reminded" | "waiting" | "overdue" | "answered" | "watching";
}
export interface Todos {
  items: TodoItem[];
  /** Follow-ups whose date passed long ago and that nobody closed: clutter to clear, never drawn as to-dos. */
  older: number;
  /** Watches that report to the system, not to him. */
  watching: number;
}
/** A reminder that fired stays on the list this many days; an unanswered wait this many days past its date. The rule and its numbers are FollowUpRetire's, which also closes them. */
export const TODO_REMINDED_DAYS = REMINDED_DAYS;
export const TODO_OVERDUE_DAYS = OVERDUE_DAYS;
/** "Due soon": a reminder this many days ahead or fewer, after today. */
export const TODO_SOON_DAYS = 2;
/**
 * Where a to-do ranks (ISC-1390):
 * what is his to do today leads (a reminder due today, fired or not), then a reply that came in, then what is due in the
 * next two days, then reminders that fired on an earlier day (their moment has passed, so they stop crowding the top),
 * then waits gone overdue, reminders further out, waits still in time, and watches. Pure.
 */
export function todoTier(i: Pick<TodoItem, "state" | "days">): number {
  const d = i.days ?? null;
  if ((i.state === "upcoming" || i.state === "reminded") && d === 0) return 0;
  if (i.state === "answered") return 1;
  if (i.state === "upcoming" && d !== null && d <= TODO_SOON_DAYS) return 2;
  if (i.state === "reminded") return 3;
  if (i.state === "overdue") return 4;
  if (i.state === "upcoming") return 5;
  return i.state === "waiting" ? 6 : 7;
}
/** The to-dos that are his to do today: tier 0, in list order. What Line of sight's Today column draws (ISC-1488). */
export function dueToday(items: ReadonlyArray<TodoItem>): TodoItem[] {
  return items.filter((i) => todoTier(i) === 0);
}

/** A follow-up definition's fields from its YAML; null when it is not readable as one. */
export function parseFollowup(name: string, yaml: string): FollowupLike | null {
  let doc: unknown;
  try { doc = (Bun as unknown as { YAML: { parse: (s: string) => unknown } }).YAML.parse(yaml); } catch { return null; }
  const d = doc as { description?: unknown; triggers?: unknown; steps?: unknown } | null;
  if (!d || typeof d !== "object") return null;
  const steps = d.steps && typeof d.steps === "object" ? (Object.values(d.steps as Record<string, unknown>) as Array<Record<string, unknown>>) : [];
  const withs = steps.map((s) => (s?.with && typeof s.with === "object" ? (s.with as Record<string, unknown>) : {}));
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  // When it fires, when its reply is due and its thread are read by the one reader the retirement uses.
  const facts = followupFacts(yaml);
  return {
    name, description: str(d.description) ?? "",
    title: withs.map((w) => str(w.title)).find(Boolean) ?? null,
    at: facts?.at ?? null, checkOn: facts?.checkOn ?? null, thread: facts?.thread ?? null,
    reachesHim: steps.some((s) => s?.recipient === "principal"),
  };
}

/** A follow-up's words for its row: its own title, else the first sentence of its description without the "Follow-up:" label and its asides. */
export function todoTitle(f: FollowupLike): string {
  if (f.title) return f.title;
  const plain = stripAsides(f.description.replace(/^\s*(?:follow-up|reminder)\s*(?:\([^)]*\))?\s*:\s*/i, ""));
  const cut = plain.search(/\.\s/);
  // The row shows the time itself, so a lead-in that only schedules ("Remind <name> at 09:15 on <day> to …") gives way to the task.
  // shortcut: this reads the wording of descriptions; a follow-up that carries its own plain title makes it unnecessary.
  const t = (cut > 0 ? plain.slice(0, cut) : plain).trim().replace(/[.;:]$/, "")
    .replace(/^(?:(?:on|at)\s[^,]{0,60},\s*)?(?:remind|text|tell)\s+\p{Lu}\p{L}*\s+(?:(?:at|on)\s[^,]{0,45}?\s+)?(?:to|that|about)\s+/iu, "");
  const words = f.name.replace(/^followup-/, "").replace(/-/g, " ");
  return (t || words).replace(/^\p{Ll}/u, (c) => c.toUpperCase());
}

/**
 * The to-do list (ISC-1390): upcoming reminders, reminders that fired in the last week, replies being waited on (answered,
 * overdue or still waiting) and the watches that will reach him. `answered` holds, per thread, the newest reply its checker
 * has seen. A follow-up whose job is over (`followupEnded`: a reminder a week after it fired, a wait a week after its reply
 * or thirty days past its date) is never listed: it is counted until the daily retirement removes it. Pure.
 */
export function buildTodos(followups: FollowupLike[], answered: ReadonlyMap<string, string>, now: Date, timeZone?: string): Todos {
  const today = localDateKey(now, timeZone);
  const items: TodoItem[] = [];
  let older = 0, watching = 0;
  for (const f of followups) {
    const replyTs = f.thread ? answered.get(f.thread) ?? null : null;
    if (followupEnded(f, replyTs, now, timeZone)) { older++; continue; }
    const base = { key: f.name, title: todoTitle(f), detail: f.description };
    const atMs = f.at ? Date.parse(f.at) : NaN;
    if (Number.isFinite(atMs)) {
      const at = new Date(atMs);
      const when = localDateKey(at, timeZone) + " " + hhmm(at, timeZone);
      const days = dayDiff(today, when.slice(0, 10));
      items.push({ ...base, kind: "reminder", when, days, state: atMs > now.getTime() ? "upcoming" : "reminded" });
    } else if (f.checkOn) {
      const days = dayDiff(today, f.checkOn);
      if (replyTs) items.push({ ...base, kind: "waiting", when: f.checkOn, days, state: "answered" });
      else if (days >= 0) items.push({ ...base, kind: "waiting", when: f.checkOn, days, state: "waiting" });
      else items.push({ ...base, kind: "waiting", when: f.checkOn, days, state: "overdue" });
    } else if (f.reachesHim) {
      items.push({ ...base, kind: "watching", when: null, days: null, state: "watching" });
    } else watching++;
  }
  // What needs him first (todoTier); within a tier the nearest date leads, the most recent for what is behind him.
  const behind = (t: number) => t === 1 || t === 3 || t === 4;
  items.sort((a, b) => todoTier(a) - todoTier(b)
    || (behind(todoTier(a)) ? (b.when ?? "").localeCompare(a.when ?? "") : (a.when ?? "9999").localeCompare(b.when ?? "9999"))
    || a.title.localeCompare(b.title));
  return { items, older, watching };
}

/** The follow-up definitions and the threads their checkers have seen a reply on: small local files, read in process. */
function loadTodos(): { followups: FollowupLike[]; answered: Map<string, string> } {
  // The same definitions home the Workflows CLI uses, so the list and a close always speak of the same files.
  const dir = definitionsDir();
  if (!existsSync(dir)) throw new SourceUnavailable("not-installed", "No follow-ups tracked", null);
  const followups: FollowupLike[] = [];
  for (const file of readdirSync(dir)) {
    const m = /^(followup-.+)\.workflow\.yaml$/.exec(file);
    if (!m) continue;
    let text: string;
    // Regular files only: a definition that is a link is not read through.
    try { if (!lstatSync(join(dir, file)).isFile()) continue; text = readFileSync(join(dir, file), "utf8"); } catch { continue; }
    const f = parseFollowup(m[1]!, text);
    if (f) followups.push(f);
  }
  if (followups.length === 0) {
    throw new SourceUnavailable("not-configured", "Nothing tracked yet",
      "Reminders and follow-ups you ask for appear here as a to-do list.");
  }
  const answered = new Map<string, string>();
  const stateDir = followupStateDir();
  for (const f of followups) {
    const ts = lastReply(stateDir, f.thread);
    if (f.thread && ts) answered.set(f.thread, ts);
  }
  return { followups, answered };
}

// ── Time helpers (24-hour, principal-local) ──

function localDateFormatter(timeZone?: string): Intl.DateTimeFormat {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
}

export function localDateKey(d: Date, timeZone?: string): string {
  return localDateFormatter(timeZone).format(d);
}

export function hhmm(d: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
}

function dayDiff(a: string, b: string): number {
  // Whole days from date key a to date key b (both YYYY-MM-DD).
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function nextDateKey(key: string): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function civilDayStart(key: string, date: Intl.DateTimeFormat): number {
  // Find the first instant on the date within a day of UTC midnight in either direction.
  const utc = Date.parse(`${key}T00:00:00Z`);
  let lo = utc - 86_400_000, hi = utc + 86_400_000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (date.format(mid) < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ── Agenda ──

function declined(it: CalendarItem): boolean {
  return Boolean(it.attendees?.some((a) => a.self && a.responseStatus === "declined"));
}

export function dayFrames(items: CalendarItem[], today: string): DayFrame[] {
  const frames: DayFrame[] = [];
  for (const it of items) {
    const s = it.start?.date, e = it.end?.date;
    if (!s || !e || it.status === "cancelled") continue;
    const of = dayDiff(s, e); // end date is exclusive
    if (of < 2 || today < s || today >= e) continue;
    frames.push({ title: it.summary || "(untitled)", day: dayDiff(s, today) + 1, of, calendar: it.calendar ?? null });
  }
  return frames.sort((a, b) => b.of - a.of);
}

export function buildAgenda(items: CalendarItem[], now: Date, timeZone?: string): Agenda {
  const date = localDateFormatter(timeZone);
  const today = date.format(now);
  const dayStart = civilDayStart(today, date);
  const dayEnd = civilDayStart(nextDateKey(today), date);
  const tomorrowKey = date.format(dayEnd);
  const tomorrowEnd = civilDayStart(nextDateKey(tomorrowKey), date);
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short" });
  const label = (d: Date, key: string) => {
    const clock = hhmm(d, timeZone);
    return date.format(d) === key ? clock : `${weekday.format(d)} ${clock}`;
  };
  const live = items.filter((it) => it.status !== "cancelled" && !declined(it));
  const timed = (key: string, from: number, to: number) =>
    live
      .flatMap((it) => {
        if (!it.start?.dateTime || !it.end?.dateTime) return [];
        const s = new Date(it.start.dateTime), e = new Date(it.end.dateTime);
        const start = s.getTime(), end = e.getTime();
        if (!(start < to && (end > from || (start >= from && end >= start)))) return [];
        return [{
          id: it.id || `${s.toISOString()}-${it.summary}`,
          title: it.summary || "(untitled)",
          calendar: it.calendar ?? null,
          start: s.toISOString(),
          end: e.toISOString(),
          startLabel: label(s, key),
          endLabel: label(e, key),
          minutes: Math.max(0, Math.round((Math.min(end, to) - Math.max(start, from)) / 60_000)),
          location: it.location ?? null,
          link: it.hangoutLink ?? it.htmlLink ?? null,
          state: "later" as AgendaEvent["state"],
          minutesUntil: null as number | null,
        }];
      })
      .sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title));

  const events = timed(today, dayStart, dayEnd);
  const t = now.getTime();
  let next: AgendaEvent | null = null, current: AgendaEvent | null = null;
  for (const ev of events) {
    const s = Date.parse(ev.start), e = Date.parse(ev.end);
    if (e <= t) ev.state = "past";
    else if (s <= t) { ev.state = "now"; current ??= ev; }
    else {
      ev.minutesUntil = Math.round((s - t) / 60_000);
      if (!next) { ev.state = "next"; next = ev; }
    }
  }
  const remaining = events.filter((ev) => ev.state !== "past");
  const allDay = live
    .filter((it) => it.start?.date && it.end?.date && it.start.date <= today && today < it.end.date && dayDiff(it.start.date, it.end.date) < 2)
    .map((it) => ({ title: it.summary || "(untitled)", calendar: it.calendar ?? null }));

  return {
    date: today,
    events,
    allDay,
    frames: dayFrames(live, today),
    next,
    current,
    tomorrow: timed(tomorrowKey, dayEnd, tomorrowEnd).slice(0, 4),
    bookedMinutes: events.reduce((n, ev) => n + ev.minutes, 0),
    remainingMinutes: remaining.reduce((n, ev) => n + Math.max(0, Math.round((Math.min(dayEnd, Date.parse(ev.end)) - Math.max(dayStart, t, Date.parse(ev.start))) / 60_000)), 0),
  };
}

// ── Work ──

export function priorityOf(labels: string[]): number | null {
  for (const l of labels) {
    const m = /^Priority:P(\d)$/i.exec(l);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Read the principal's lane label (e.g. `Agent:<name>`) from the WORK config; empty when unset. */
export function principalLane(configYaml: string): string {
  return /^\s*AGENT_LABEL:\s*"?([^"\n#]+?)"?\s*(?:#.*)?$/m.exec(configYaml)?.[1]?.trim() ?? "";
}

/**
 * Rank the board for a human: fires (P0 before P1) first, then your own lane and
 * needs-human items, then priority, then In-Progress before Queued. Blocked,
 * closed and complete items leave; agent-owned sweeps leave unless they sit in
 * your lane or are a fire; idle and stale-labelled issues leave (ISC-51).
 */
export function rankWork(items: WorkIssue[], lane: string, limit = 6, now = Date.now()): RankedWork[] {
  const laneLc = lane.toLowerCase();
  const owner = (i: WorkIssue): RankedWork["owner"] => {
    if (laneLc && i.labels.some((l) => l.toLowerCase() === laneLc)) return "you";
    if (i.labels.some((l) => /^Status:needs-human$/i.test(l))) return "needs-you";
    if (i.labels.some((l) => /^agent:/i.test(l))) return "agent";
    return "unassigned";
  };
  const pr = (i: WorkIssue) => priorityOf(i.labels) ?? 9;
  return items
    .filter((i) => (i.state ?? "OPEN").toUpperCase() === "OPEN")
    .filter((i) => !/^(blocked|complete|done|in-review|content)$/i.test(i.column))
    .filter((i) => !i.labels.some((l) => /^(?:Status:)?(?:blocked|done|complete)$/i.test(l)))
    .filter((i) => !isIdle(i, now))
    .map((i) => ({ i, o: owner(i), p: pr(i) }))
    .filter(({ o, p }) => o !== "agent" || p <= 1)
    .sort((a, b) =>
      Number(b.p <= 1) - Number(a.p <= 1) ||
      // Among fires a P0 outranks a P1 whoever owns it; below that, your lane leads.
      (a.p <= 1 && b.p <= 1 ? a.p - b.p : 0) ||
      Number(b.o === "you" || b.o === "needs-you") - Number(a.o === "you" || a.o === "needs-you") ||
      a.p - b.p ||
      Number(b.i.column === "In-Progress") - Number(a.i.column === "In-Progress") ||
      (b.i.updatedAt ?? "").localeCompare(a.i.updatedAt ?? ""))
    .slice(0, limit)
    .map(({ i, o, p }) => ({
      number: i.number,
      title: i.title,
      url: i.url ?? null,
      column: i.column,
      priority: p === 9 ? null : p,
      owner: o,
      fire: p <= 1,
      updatedAt: i.updatedAt ?? null,
    }));
}

// ── Needs you and In motion (F63) ──

export interface WaitingCard { number: number; title: string; url: string | null; updatedAt: string | null }
export interface MotionRow {
  key: string; kind: "session" | "card"; title: string; state: string; detail: string | null; at: string | null;
  href: string | null; launch: string | null; card: number | null;
}
export interface LaunchLike { launch: string; kind: string; id: string; at: string; state: string; shown?: string | null; card?: number; host?: string }

const isOpen = (i: WorkIssue) => (i.state ?? "OPEN").toUpperCase() === "OPEN";
const needsHuman = (i: WorkIssue) => i.labels.some((l) => /^Status:needs-human$/i.test(l));

/** My pick on a decision: what an ask's own words say ("I'd say no"), else yes, since Review files only what it recommends. */
export function pickOf(title: string): "yes" | "no" {
  return /\bI'd say no\b/i.test(title) ? "no" : "yes";
}

/** The open cards waiting on the principal: labelled needs-human, newest first (ISC-1188). */
export function waitingCards(flat: WorkIssue[], limit = 5): WaitingCard[] {
  return flat.filter((i) => isOpen(i) && needsHuman(i))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, limit)
    .map((i) => ({ number: i.number, title: i.title, url: i.url ?? null, updatedAt: i.updatedAt ?? null }));
}

/** A title reduced to its words, without a [Source] tag or a severity prefix, so a card and its finding compare equal. */
/** A board title without its trailing [slug:…] tag, which is for machines, never for him (ISC-1192). */
export const plainTitle = (t: string) => t.replace(/\s*\[slug:[^\]]*\]\s*$/, "").trim();

export function bareTitle(t: string): string {
  return t.toLowerCase().replace(/^\s*\[[^\]]*\]\s*/, "").replace(/^(critical|high|medium|low)\s*[:—-]\s*/, "").replace(/\s+/g, " ").trim();
}

const DAY_MS = 86_400_000;

/**
 * What is moving (ISC-1191): sessions started from Pulse in the last day with their live state, then cards running or
 * done in the last day, newest first. A card waiting on him is under Needs you, and a card whose finding Blockers
 * already lists stays there, so nothing shows twice. An upgrade session shows under its card's title.
 */
export function inMotion(flat: WorkIssue[], launches: LaunchLike[], blockers: Blocker[], now: Date, limit = 6): MotionRow[] {
  const t = now.getTime();
  const recent = (iso?: string | null) => !!iso && t - Date.parse(iso) < DAY_MS;
  const byNumber = new Map(flat.map((i) => [i.number, i]));
  const blocked = blockers.map((b) => bareTitle(b.title)).filter((b) => b.length > 8);
  const dup = (title: string) => { const c = bareTitle(title); return blocked.some((b) => c === b || c.includes(b) || b.includes(c)); };
  const findingTitle = (id: string) => blockers.find((b) => b.id === `achilles-${id}`)?.title ?? null;
  const live = (s: string) => s === "working" || s === "needs you" || s === "starting";
  const sessions: MotionRow[] = launches
    .filter((l) => recent(l.at) || live(l.state))
    .map((l) => {
      const card = l.card ? byNumber.get(l.card) : undefined;
      const title = card ? plainTitle(card.title)
        : l.kind === "achilles" ? (findingTitle(l.id) ?? `Security finding ${l.id}`)
        : l.kind === "ask" ? "Your question from Pulse"
        : "An improvement to LifeOS";
      return { key: `start-${l.launch}`, kind: "session" as const, title, state: l.state, detail: l.shown ?? null, at: l.at, href: card?.url ?? null, launch: l.launch, card: l.card ?? null };
    });
  const taken = new Set(sessions.map((s) => s.card).filter((n): n is number => n !== null));
  const cards: MotionRow[] = flat
    .filter((i) => /^(in-progress|complete)$/i.test(i.column) && recent(i.updatedAt) && !needsHuman(i) && !taken.has(i.number) && !dup(i.title))
    .map((i) => ({ key: `card-${i.number}`, kind: "card" as const, title: plainTitle(i.title), state: /^complete$/i.test(i.column) ? "done" : "running", detail: `#${i.number}`, at: i.updatedAt ?? null, href: i.url ?? null, launch: null, card: i.number }));
  const rank = (r: MotionRow) => (r.state === "needs you" ? 0 : live(r.state) || r.state === "running" ? 1 : 2);
  return [...sessions, ...cards]
    .sort((a, b) => rank(a) - rank(b) || (b.at ?? "").localeCompare(a.at ?? ""))
    .slice(0, limit);
}

// ── Blockers ──

const SEV_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2 };

/** The fields of a Vigil event a blocker reads: `ref` and `dedup_key` are the emitter's own (`event()` in VIGIL/adapters/common.ts). */
export interface VigilEventLike { id: string; ts: string; title: string; summary?: string | null; severity: string; source?: string; kind?: string; ref?: string | null; dedup_key?: string; meta?: { kind?: unknown } | null }

export interface BlockerInputs {
  workColumns?: Record<string, WorkIssue[] | Array<Omit<WorkIssue, "column">>> | null;
  achilles?: Array<{ id: string; title: string; severity?: string; status?: string; first_seen?: string; affected?: string[]; source?: string; fix_class?: string }> | null;
  /** Every Achilles entry with its `fix_class`, so a Vigil event whose `ref` names one can say whose it is (ISC-1366). */
  achillesEntries?: Array<{ id: string; fix_class?: string }> | null;
  vigilEvents?: VigilEventLike[] | null;
  vigilTick?: { stale?: boolean; age_minutes?: number | null; reason?: string | null } | null;
}

/** The states a Vigil emitter files under when a thing it reported has come right again (Socrates "pass", the others "recovered", "clear", "ok"). */
const RECOVERY_STATES: ReadonlySet<string> = new Set(["pass", "recovered", "clear", "cleared", "ok"]);

/**
 * True when a Vigil event reports that something passes or works again (ISC-1365). The emitter files every event under
 * `dedup_key = "<source>:<ref>:<state>[:<occurrence>]"`, so the state is read from that field, never from a title or
 * summary (a Socrates "Fixed:" lead moved from the title to the summary on 2026-12-06 and the key did not move).
 */
export function isRecovery(ev: { source?: string; ref?: string | null; dedup_key?: string }): boolean {
  const key = ev.dedup_key;
  if (typeof key !== "string" || typeof ev.source !== "string" || typeof ev.ref !== "string") return false;
  const prefix = `${ev.source}:${ev.ref}:`;
  if (!key.startsWith(prefix)) return false;
  return RECOVERY_STATES.has(key.slice(prefix.length).split(":")[0]!);
}

/** An Achilles entry the assistant can fix itself carries `fix_class: "agent"`; anything else is his. */
const ownerOfFixClass = (fixClass: string | undefined): BlockerOwner => (fixClass === "agent" ? "assistant" : "you");

export function mergeBlockers(input: BlockerInputs, now: Date, limit = 12): { items: Blocker[]; total: number } {
  const out: Blocker[] = [];
  const fixClassOf = new Map<string, string | undefined>();
  for (const e of input.achillesEntries ?? []) fixClassOf.set(e.id, e.fix_class);
  for (const f of input.achilles ?? []) if (!fixClassOf.has(f.id)) fixClassOf.set(f.id, f.fix_class);
  // A Socrates standing-question failure is already held by Achilles and worked by the assistant; any other Vigil event
  // is the assistant's only when its `ref` names an Achilles entry marked for an agent to fix.
  const vigilOwner = (ev: VigilEventLike): BlockerOwner =>
    ev.source === "socrates" ? "assistant" : ownerOfFixClass(typeof ev.ref === "string" ? fixClassOf.get(ev.ref) : undefined);
  for (const issue of (input.workColumns?.Blocked ?? []) as WorkIssue[]) {
    const p = priorityOf(issue.labels ?? []);
    out.push({
      id: `work-${issue.number}`,
      source: "work",
      severity: p === 0 ? "critical" : p === 1 ? "high" : "medium",
      title: issue.title,
      detail: `#${issue.number} · blocked on the board`,
      href: issue.url ?? "/work",
      ts: issue.updatedAt ?? null,
      count: 1,
      owner: "you",
    });
  }
  for (const f of input.achilles ?? []) {
    // Achilles counts open and in_progress as outstanding (achilles.ts isOpen): remediation under way is still a blocker.
    if (f.status && f.status !== "open" && f.status !== "in_progress") continue;
    if (f.severity !== "critical" && f.severity !== "high") continue;
    // A Socrates finding already rides the board as its own ticket (Top work); listing it here too doubled it (ISC-50).
    if (f.source === "socrates") continue;
    out.push({
      id: `achilles-${f.id}`,
      source: "achilles",
      severity: f.severity,
      title: f.title,
      detail: `${f.id}${f.affected?.length ? ` · ${f.affected.join(", ")}` : ""}`,
      href: "/achilles",
      ts: f.first_seen ?? null,
      count: 1,
      owner: ownerOfFixClass(f.fix_class),
    });
  }
  const since = now.getTime() - 86_400_000;
  // When each thing last came right again, at any severity: a failure older than that is settled (ISC-1365).
  const recoveredAt = new Map<string, number>();
  for (const ev of input.vigilEvents ?? []) {
    const t = Date.parse(ev.ts);
    if (!isRecovery(ev) || !(t <= now.getTime())) continue;
    const at = `${ev.source}|${ev.ref}`;
    if (t > (recoveredAt.get(at) ?? -Infinity)) recoveredAt.set(at, t);
  }
  // A summary event (meta.kind "summary", the security audit's roll-up) states the current state rather than reporting
  // an incident, and its title carries the counts, so each run's roll-up was its own blocker. Only the newest summary
  // per source counts, at any severity; a future-dated row replaces nothing. public PR #3159 (item 8), @photomohsen
  const newestSummary = new Map<string, number>();
  for (const ev of input.vigilEvents ?? []) {
    const t = Date.parse(ev.ts);
    if (ev.meta?.kind !== "summary" || !(t <= now.getTime())) continue;
    const src = ev.source ?? "";
    if (t > (newestSummary.get(src) ?? -Infinity)) newestSummary.set(src, t);
  }
  const vigil = new Map<string, Blocker>();
  for (const ev of input.vigilEvents ?? []) {
    if (ev.severity !== "critical" && ev.severity !== "high") continue;
    if (isRecovery(ev)) continue; // a check passing again is good news, never a blocker (ISC-1365)
    const t = Date.parse(ev.ts);
    if (!(t >= since && t <= now.getTime())) continue; // future-dated test rows never count
    if (typeof ev.ref === "string" && t <= (recoveredAt.get(`${ev.source}|${ev.ref}`) ?? -Infinity)) continue; // it has passed again since
    if (ev.meta?.kind === "summary" && t < (newestSummary.get(ev.source ?? "") ?? -Infinity)) continue; // a newer roll-up replaced it
    const key = `${ev.source ?? ""}|${ev.title}`;
    const prev = vigil.get(key);
    if (prev) {
      prev.count += 1;
      if (ev.ts > (prev.ts ?? "")) prev.ts = ev.ts;
      if (SEV_RANK[ev.severity as Severity] < SEV_RANK[prev.severity]) prev.severity = ev.severity as Severity;
      if (vigilOwner(ev) === "assistant") prev.owner = "assistant";
      continue;
    }
    vigil.set(key, {
      id: `vigil-${ev.id}`,
      source: "vigil",
      severity: ev.severity as Severity,
      title: ev.title,
      detail: ev.summary ?? ev.source ?? null,
      href: "/vigil",
      ts: ev.ts,
      count: 1,
      owner: vigilOwner(ev),
    });
  }
  out.push(...vigil.values());
  // A tick that never ran (no age) is a monitor not set up, not a blocker; only one that ran and stopped counts.
  if (input.vigilTick?.stale && input.vigilTick.age_minutes != null) {
    out.push({
      id: "system-vigil-tick",
      source: "system",
      severity: "high",
      title: "Vigil's monitoring tick is stale",
      detail: input.vigilTick.reason ?? `last tick ${input.vigilTick.age_minutes} min ago`,
      href: "/vigil",
      ts: null,
      count: 1,
      owner: "you",
    });
  }
  out.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || (b.ts ?? "").localeCompare(a.ts ?? ""));
  return { items: out.slice(0, limit), total: out.length };
}

// ── Recommendation ──

export interface PrioritizeLatest {
  generated_at?: string;
  summary?: string;
  focus?: string[];
  recommendations?: Array<{
    id: string; title: string; why: string; next_action: string; priority: string;
    confidence: number; category: string; evidence?: Array<{ label: string; url?: string; source: string; ref?: string }>;
    /** Who makes the move (Prioritize, Pulse ISA ISC-1399); a run older than the field is read as his. */
    actor?: string;
    /** Two to five words for a cell (ISC-1408); a run older than the field has none and the title is used. */
    label?: string;
  }>;
}

/** Whether a recommendation is a move the assistant makes once he starts or okays it (ISC-1399, ISC-1400). */
export const byAssistant = (r: { actor?: string }): boolean => r.actor === "assistant";

export function contextNotes(agenda: Agenda | null, readiness: number | null, now: Date): string[] {
  const notes: string[] = [];
  const frame = agenda?.frames[0];
  if (frame) notes.push(`${frame.title}, day ${frame.day} of ${frame.of}.`);
  if (agenda) {
    if (agenda.current) notes.push(`In ${agenda.current.title} until ${agenda.current.endLabel}.`);
    if (agenda.next && agenda.next.minutesUntil !== null) {
      const m = agenda.next.minutesUntil;
      const until = m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
      notes.push(`Next: ${agenda.next.title} at ${agenda.next.startLabel} (in ${until}).`);
    } else if (!agenda.current) {
      notes.push(agenda.events.length ? "Nothing else on the calendar today." : "Calendar is clear today.");
    }
  }
  if (readiness !== null) {
    notes.push(readiness >= 85 ? `Readiness ${readiness}: a good day for the hardest thing.`
      : readiness >= 70 ? `Readiness ${readiness}: normal capacity.`
      : `Readiness ${readiness}: low, so favor one contained task.`);
  }
  void now;
  return notes;
}

/** What is open right now, read from the board and Achilles on this compose (ISC-659). */
export interface LiveOpen { issues: Set<number>; achilles: Set<string> | null }

type Evidence = NonNullable<NonNullable<PrioritizeLatest["recommendations"]>[number]["evidence"]>[number];

/** The open/closed question an evidence item answers against live state, or null when live state cannot settle it (a risk, a goal, a note). */
export function evidenceOpen(e: Evidence, live: LiveOpen): boolean | null {
  const issue = e.ref?.match(/^W(\d+)$/)?.[1] ?? (e.source === "work" ? e.url?.match(/\/issues\/(\d+)/)?.[1] : undefined);
  if (issue) return live.issues.has(Number(issue));
  const ach = e.ref?.match(/^A-(ACH-\d+)$/)?.[1] ?? e.label.match(/\b(ACH-\d+)\b/)?.[1];
  // An Achilles list that did not load cannot settle anything: the entry counts as open.
  if (ach) return live.achilles ? live.achilles.has(ach) : true;
  return null;
}

/** ISC-659: Prioritize writes its advice on a schedule; work done since then is checked here, on every compose. */
export function settleAdvice(latest: PrioritizeLatest | null, live: LiveOpen | null): { latest: PrioritizeLatest | null; settled: number } {
  let settled = 0;
  const recs = (latest?.recommendations ?? []).flatMap((r) => {
    if (!live) return [r];
    const ev = r.evidence ?? [];
    const verdicts = ev.map((e) => evidenceOpen(e, live));
    const closed = verdicts.filter((v) => v === false).length;
    if (!closed) return [r];
    settled += closed;
    // Every item live state can check has closed: the work this advice was about is done.
    if (!verdicts.some((v) => v === true)) { settled += 1; return []; }
    return [{ ...r, evidence: ev.filter((_, i) => verdicts[i] !== false) }];
  });
  if (!settled || !latest) return { latest, settled: 0 };
  const dropped = (latest.recommendations?.length ?? 0) - recs.length;
  // The summary names every recommendation it was written with; once one is settled it is out of date.
  return { latest: { ...latest, recommendations: recs, ...(dropped ? { summary: undefined } : {}) }, settled };
}

export function pickRecommendation(latestIn: PrioritizeLatest | null, context: string[], live: LiveOpen | null = null): Recommendation | null {
  const { latest, settled } = settleAdvice(latestIn, live);
  const recs = latest?.recommendations ?? [];
  if (!recs.length) return null;
  const byId = new Map(recs.map((r) => [r.id, r]));
  const top = (latest?.focus ?? []).map((id) => byId.get(id)).find(Boolean)
    ?? recs.find((r) => r.priority === "now")
    ?? recs[0]!;
  const ordered = [
    ...(latest?.focus ?? []).map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r)),
    ...recs,
  ];
  const seen = new Set([top.id]);
  const alsoOnDeck: Recommendation["alsoOnDeck"] = [];
  for (const r of ordered) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    alsoOnDeck.push({ id: r.id, title: r.title, priority: r.priority });
    if (alsoOnDeck.length >= 4) break;
  }
  return {
    id: top.id,
    title: top.title,
    why: top.why,
    next_action: top.next_action,
    priority: top.priority,
    confidence: top.confidence,
    category: top.category,
    actor: byAssistant(top) ? "assistant" : "principal",
    evidence: (top.evidence ?? []).slice(0, 4).map((e) => ({ label: e.label, url: e.url, source: e.source, ...(e.ref ? { ref: e.ref } : {}) })),
    context,
    alsoOnDeck,
    summary: latest?.summary ?? null,
    generated_at: latest?.generated_at ?? null,
    settled,
  };
}

// ── Health ──

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function healthDayFrom(date: string, metrics: Record<string, unknown>): HealthDay {
  return {
    date,
    sleep_score: num(metrics.oura_sleep_score),
    readiness: num(metrics.oura_readiness_score),
    sleep_h: num(metrics.sleep_duration_h),
    efficiency: num(metrics.sleep_efficiency),
    hrv: num(metrics.avg_sleep_hrv),
    resting_hr: num(metrics.avg_sleep_hr),
    steps: num(metrics.steps),
    activity: num(metrics.oura_activity_score),
  };
}

function avg(xs: Array<number | null>): number | null {
  const v = xs.filter((x): x is number => x !== null);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
}

/** Daily metrics from every connected source folder under DATA, merged per day (the source with the most days is read first and keeps a metric it reports), newest `days` days. */
export function readHealthSeries(dataDir: string, days: number): HealthDay[] {
  const merged = new Map<string, Record<string, unknown>>();
  if (!existsSync(dataDir)) return [];
  const dayFiles = (dir: string) => readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n));
  const sources = readdirSync(dataDir, { withFileTypes: true }).filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, files: dayFiles(join(dataDir, e.name)) }))
    .sort((a, b) => b.files.length - a.files.length || a.name.localeCompare(b.name));
  for (const { name, files } of sources) {
    const sourceDir = join(dataDir, name);
    for (const f of files) {
      try {
        const d = JSON.parse(readFileSync(join(sourceDir, f), "utf8")) as { metrics?: Record<string, unknown> };
        const day = merged.get(f.slice(0, 10)) ?? {};
        for (const [k, v] of Object.entries(d.metrics ?? {})) if (num(day[k]) === null && num(v) !== null) day[k] = v;
        merged.set(f.slice(0, 10), day);
      } catch { /* one unreadable day never hides the rest */ }
    }
  }
  const series: HealthDay[] = [];
  for (const date of [...merged.keys()].sort().slice(-days)) {
    const day = healthDayFrom(date, merged.get(date)!);
    if (day.sleep_score !== null || day.readiness !== null || day.sleep_h !== null) series.push(day);
  }
  return series;
}

function readHealth(days = 8) {
  const healthDir = join(userDir(), "HEALTH");
  const currentPath = join(healthDir, "current.json");
  if (!existsSync(currentPath)) {
    throw new SourceUnavailable("not-configured", "No health data yet",
      "Sleep and readiness appear here once a health source is connected. Set one up with LIFEOS/TOOLS/InstallHealthSync.ts.");
  }
  const current = JSON.parse(readFileSync(currentPath, "utf8")) as {
    generated_at?: string; day?: string;
    last_night?: Record<string, number | null>;
    sources?: Record<string, { status?: string; lastSuccess?: string | null; lastError?: string | null }>;
  };
  const series = readHealthSeries(join(healthDir, "DATA"), days);
  const last7 = series.slice(-7);
  const sources = Object.entries(current.sources ?? {})
    .filter(([, s]) => s.status && s.status !== "unconfigured" && s.status !== "awaiting-first-export")
    .map(([name, s]) => ({ name, status: s.status!, lastSuccess: s.lastSuccess ?? null, lastError: s.lastError ?? null }));
  return {
    generated_at: current.generated_at ?? null,
    last_night: {
      sleep_h: num(current.last_night?.sleep_duration_h),
      efficiency: num(current.last_night?.sleep_efficiency),
      sleep_score: num(current.last_night?.oura_sleep_score),
      readiness: num(current.last_night?.oura_readiness_score),
    },
    series: last7,
    averages: {
      sleep_h: avg(last7.map((d) => d.sleep_h)),
      sleep_score: avg(last7.map((d) => d.sleep_score)),
      readiness: avg(last7.map((d) => d.readiness)),
      hrv: avg(last7.map((d) => d.hrv)),
      steps: avg(last7.map((d) => d.steps)),
    },
    sources,
  };
}

// ── Mood ──

// The page order for the default letters; any other roster letter follows in roster order instead of being
// dropped from the Today page (public issue #2627, @hjbrandt).
const MOOD_ORDER = ["M", "E", "H", "S", "C", "CF", "R", "F", "W", "K", "A"];

export function buildMood(dims: Record<string, { value: number | null; ts: string; note?: string }>, now: Date): MoodDim[] {
  const order = [...MOOD_ORDER.filter((d) => DIMENSIONS[d]), ...Object.keys(DIMENSIONS).filter((d) => !MOOD_ORDER.includes(d))];
  return order.map((d) => {
    const spec = DIMENSIONS[d];
    const cur = dims[d];
    const ageHours = cur ? Math.max(0, Math.round(((now.getTime() - Date.parse(cur.ts)) / 3_600_000) * 10) / 10) : null;
    return {
      dim: d,
      name: spec.name,
      label: spec.label,
      kind: spec.kind,
      value: cur?.value ?? null,
      ts: cur?.ts ?? null,
      ageHours,
      tier: cur ? freshnessTier(d, cur.ts, now) : "never",
      note: cur?.note ?? null,
    };
  });
}

function readMood(now: Date) {
  const current = deriveCurrent(readLog());
  const dims = buildMood(current.dims, now);
  const needsCheckin = dims.filter((d) => (d.dim === "M" || d.dim === "E") && d.tier !== "fresh").map((d) => d.dim);
  return { dims, needsCheckin };
}

// ── Remote probes (sibling modules over loopback; one cache per source) ──

const cache = new Map<string, { at: number; data: unknown }>();

async function cached<T>(key: string, ttl: number, fresh: boolean, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < ttl) return hit.data as T;
  const data = await load();
  cache.set(key, { at: Date.now(), data });
  return data;
}

/** What each sibling source means to a stranger when it reports itself absent or unconfigured. */
const SOURCE_COPY: Record<string, { absent: Omit<Unavailable, "state">; setup: Omit<Unavailable, "state"> }> = {
  "/api/vigil": {
    // Vigil is an optional monitoring layer; when it is not installed the Blockers card simply leaves it out.
    absent: { title: "Monitoring not installed", message: null },
    setup: { title: "Monitoring not set up", message: null },
  },
  "/api/work": {
    absent: { title: "No work board", message: null },
    setup: { title: "No work board connected", message: "Top work lists your open issues once a private GitHub repo is bound as the work board (LIFEOS/USER/WORK/work_repo.json)." },
  },
  "/api/achilles": {
    absent: { title: "Security findings not installed", message: null },
    setup: { title: "Security findings not set up", message: null },
  },
  "/api/prioritize": {
    absent: { title: "Recommendations not installed", message: null },
    setup: { title: "Recommendations not set up", message: null },
  },
};

/** True only when Pulse's own module map says this source's module is switched off. */
async function moduleSwitchedOff(path: string): Promise<boolean> {
  const key = path.replace(/^\/api\//, "").split(/[/?]/)[0];
  try {
    const res = await fetch(`${pulseOrigin()}/api/config/modules`, { signal: AbortSignal.timeout(5_000), redirect: "error" });
    const body = (await res.json()) as { modules?: Record<string, unknown> } | null;
    return res.ok && body?.modules?.[key] === false;
  } catch {
    return false;
  }
}

export async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${pulseOrigin()}${path}`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  let body: unknown = null;
  try { body = await res.json(); } catch { body = null; }
  const gone = unavailableFrom(body);
  if (gone) {
    const copy = SOURCE_COPY[path]?.[gone.kind];
    throw new SourceUnavailable(
      gone.kind === "absent" ? "not-installed" : "not-configured",
      copy?.title ?? (gone.kind === "absent" ? `${path} is not installed` : `${path} is not set up`),
      copy ? copy.message : gone.reason,
    );
  }
  // A module switched off under PULSE.toml [modules] is never loaded, so its route 404s:
  // that is a source not installed, not a failure (public issue #2817, @BS-WS04).
  if (res.status === 404 && (await moduleSwitchedOff(path))) {
    throw new SourceUnavailable("not-installed", SOURCE_COPY[path]?.absent.title ?? `${path} is not installed`,
      "Switched off under [modules] in PULSE.toml.");
  }
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  if (body === null) throw new Error(`${path} → HTTP ${res.status}, body is not JSON`);
  return body as T;
}

function calendarTool(): string | null {
  const p = join(claudeDir(), "skills", PRIVATE_SKILL_NAMES.calendar, "Tools", "gcal.ts");
  return existsSync(p) ? p : null;
}

async function loadCalendar(now: Date): Promise<CalendarItem[]> {
  const tool = calendarTool();
  if (!tool) {
    throw new SourceUnavailable("not-installed", "No calendar connected",
      "Today's meetings appear on this timeline once a calendar tool is connected. No calendar integration is bundled with this install.");
  }
  // From local midnight today through the end of tomorrow.
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start.getTime() + 2 * 86_400_000);
  let stdout: string;
  try {
    ({ stdout } = await run(process.execPath, [tool, "list", "--from", start.toISOString(), "--to", end.toISOString(), "--max", "100"], {
      timeout: 30_000,
      maxBuffer: 8_000_000,
    }));
  } catch (err) {
    throw calendarRunFailure(err);
  }
  const parsed = JSON.parse(stdout) as { items?: CalendarItem[] };
  return parsed.items ?? [];
}

/** gcal.ts exits 3 when no Google account is connected yet: that is a setup state, not an error. Any other failure stays an error. */
export function calendarRunFailure(err: unknown): Error {
  if ((err as { code?: unknown } | null)?.code === 3) {
    return new SourceUnavailable("not-configured", "No calendar connected",
      "Today's meetings appear on this timeline once a Google account is connected to the calendar tool.");
  }
  return err instanceof Error ? err : new Error(String(err));
}

function readWorkLane(): string {
  const p = join(userDir(), "WORK", "config.yaml");
  return existsSync(p) ? principalLane(readFileSync(p, "utf8")) : "";
}

// ── Compose ──

export interface Probes {
  calendar: () => Promise<CalendarItem[]>;
  work: () => Promise<{ columns: Record<string, Array<Omit<WorkIssue, "column">>>; lastFetch?: string; stale?: boolean }>;
  achilles: () => Promise<{ open_critical?: BlockerInputs["achilles"]; stats?: { open?: number; open_high?: number; open_critical?: number }; exposure_line?: string | null; last_audit?: string | null; entries?: Array<{ id: string; status: string; fix_class?: string }> }>;
  vigil: () => Promise<{ events?: BlockerInputs["vigilEvents"]; tick?: BlockerInputs["vigilTick"] }>;
  prioritize: () => Promise<{ latest: PrioritizeLatest | null }>;
  health: () => ReturnType<typeof readHealth>;
  mood: (now: Date) => ReturnType<typeof readMood>;
  lane: () => string;
  /** Ask Prioritize to rewrite its advice because some of it settled (ISC-660). Optional: fixtures and stock installs leave it out. */
  refreshPrioritize?: () => void;
  /** Review's open decisions, the principal's calls on improving LifeOS (ISC-1135). Optional: an install without Review leaves it out. */
  decisions?: () => Promise<{ open?: Array<{ id: string; kind: string; title: string; change?: string; source_upgrade?: string; settle?: string }> }>;
  /** Sessions started from Pulse, with live state (Work ISA ISC-135). Optional: an install without Work Start leaves it out. */
  starts?: () => Promise<{ launches?: LaunchLike[] }>;
  /** What is on its way (the Order skill's deliveries snapshot). Optional: an install without it leaves it out. */
  deliveries?: (now: Date) => Deliveries;
  /** Every matter the Matters tool lists, closed ones included, so a store with none reads as not set up. Optional: an install without Matters leaves it out. */
  week?: () => Promise<MatterLike[]>;
  /** TELOS goals and the reconcile report's pace (Pulse ISA F70). Optional: an install without the ideal-state code leaves it out. */
  goals?: () => Promise<GoalsInput> | GoalsInput;
  /** The follow-up definitions and the threads that have a reply (Pulse ISA ISC-1390). Optional: an install without Workflows leaves it out. */
  todos?: () => { followups: FollowupLike[]; answered: ReadonlyMap<string, string> };
}

async function settle<T>(
  name: string,
  errors: Record<string, string>,
  unavailable: Record<string, Unavailable>,
  fn: () => Promise<T> | T,
): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SourceUnavailable) unavailable[name] = err.unavailable;
    else errors[name] = err instanceof Error ? err.message : String(err);
    return null;
  }
}

export async function compose(probes: Probes, now = new Date(), timeZone?: string) {
  const errors: Record<string, string> = {};
  const unavailable: Record<string, Unavailable> = {};
  const [cal, work, achilles, vigil, prio, health, mood, matters, goalsIn] = await Promise.all([
    settle("calendar", errors, unavailable, probes.calendar),
    settle("work", errors, unavailable, probes.work),
    settle("achilles", errors, unavailable, probes.achilles),
    settle("vigil", errors, unavailable, probes.vigil),
    settle("prioritize", errors, unavailable, probes.prioritize),
    settle("health", errors, unavailable, probes.health),
    settle("mood", errors, unavailable, () => probes.mood(now)),
    // The Matters read is a child process of about a second, so it runs beside the others, never after them.
    probes.week ? settle("week", errors, unavailable, probes.week) : null,
    probes.goals ? settle("goals", errors, unavailable, probes.goals) : null,
  ]);
  const review = probes.decisions ? await settle("review", errors, unavailable, probes.decisions) : null;
  const starts = probes.starts ? await settle("starts", errors, unavailable, probes.starts) : null;
  const deliveries = probes.deliveries ? await settle("deliveries", errors, unavailable, () => probes.deliveries!(now)) : null;
  const tracked = probes.todos ? await settle("todos", errors, unavailable, probes.todos) : null;

  // Two parts no probe throws for, filed as never set up so the dashboard can lay its shipped sample over them (Pulse ISA
  // F67): a State journal with no check-in at all (its never-logged dims still go out as before), and Blockers while every
  // source it reads (the board, Achilles, Vigil) is unset, so a real blocker from any one of them is never hidden.
  if (mood && mood.dims.length > 0 && mood.dims.every((d) => d.tier === "never")) {
    unavailable.mood = { state: "not-configured", title: "No check-ins yet", message: null };
  }
  if (unavailable.work && unavailable.achilles && unavailable.vigil) {
    unavailable.blockers = { state: "not-configured", title: "No blocker sources set up", message: null };
  }

  const agenda = cal ? buildAgenda(cal, now, timeZone) : null;
  const columns = work?.columns ?? null;
  const flat: WorkIssue[] = columns
    ? Object.entries(columns).flatMap(([column, list]) => list.map((i) => ({ ...i, labels: i.labels ?? [], column })))
    : [];
  const blockers = mergeBlockers(
    { workColumns: columns, achilles: achilles?.open_critical ?? null, achillesEntries: achilles?.entries ?? null, vigilEvents: vigil?.events ?? null, vigilTick: vigil?.tick ?? null },
    now,
  );
  const readiness = health?.last_night.readiness ?? null;
  const live: LiveOpen | null = columns
    ? {
        issues: new Set(flat.filter((i) => (i.state ?? "OPEN").toUpperCase() === "OPEN" && !/^complete$/i.test(i.column)).map((i) => i.number)),
        // Achilles counts open and in_progress as outstanding, as the Blockers do.
        achilles: Array.isArray(achilles?.entries) ? new Set(achilles.entries.filter((e) => e.status === "open" || e.status === "in_progress").map((e) => e.id)) : null,
      }
    : null;
  const advice = settleAdvice(prio?.latest ?? null, live);
  if (advice.settled) probes.refreshPrioritize?.();
  const recommendation = pickRecommendation(advice.latest, contextNotes(agenda, readiness, now));
  if (recommendation) {
    recommendation.settled = advice.settled;
    // From the whole recommendation: the card keeps only its first four evidence lines (ISC-1381).
    recommendation.goal = citedGoal((advice.latest?.recommendations ?? []).find((r) => r.id === recommendation.id)?.evidence);
  }
  // What today, this week and this month ask of him, tied to his goals; null when the goals are unset or unreadable (F70).
  // The to-do list, built once: its own card and the Today column of Line of sight read the same ranking (ISC-1390, ISC-1488).
  const todos = tracked ? buildTodos(tracked.followups, tracked.answered, now, timeZone) : null;
  const horizons = goalsIn
    ? buildHorizons({ goals: goalsIn.goals, pace: goalsIn.pace, recs: advice.latest?.recommendations ?? [], focus: advice.latest?.focus ?? [], cards: flat, lane: probes.lane(), matters, todos: todos?.items ?? null }, now, timeZone)
    : null;
  // Your call's first row: the top-ranked move the assistant makes once he okays it (ISC-1400, ISC-1405).
  const call = advice.latest
    ? pickRecommendation({ ...advice.latest, recommendations: (advice.latest.recommendations ?? []).filter(byAssistant), focus: (advice.latest.focus ?? []) }, [])
    : null;
  if (call) call.goal = citedGoal((advice.latest?.recommendations ?? []).find((r) => r.id === call.id)?.evidence);
  const hour = Number(hhmm(now, timeZone).slice(0, 2));

  return {
    generated_at: now.toISOString(),
    date: localDateKey(now, timeZone),
    greeting: hour < 5 ? "Late night" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening",
    agenda,
    blockers: {
      ...blockers,
      counts: {
        board: (columns?.Blocked ?? []).length,
        achilles_open: achilles?.stats?.open ?? null,
        achilles_high: (achilles?.stats?.open_high ?? 0) + (achilles?.stats?.open_critical ?? 0),
        // The security audit report's opening line, verbatim (security-audit ISA ISC-105).
        exposure_line: achilles?.exposure_line ?? null,
        last_audit: achilles?.last_audit ?? null,
      },
    },
    work: columns
      ? {
          top: rankWork(flat, probes.lane(), 6, now.getTime()),
          counts: Object.fromEntries(Object.entries(columns).map(([c, l]) => [c, l.length])),
          // Open issues Top work left out because nobody has touched them (ISC-51).
          idle: flat.filter((i) => (i.state ?? "OPEN").toUpperCase() === "OPEN" && !/^complete$/i.test(i.column) && isIdle(i, now.getTime())).length,
          stale: Boolean(work?.stale),
        }
      : null,
    recommendation,
    call,
    // At most three, the cap Review keeps; null when Review is absent or unreadable (ISC-1135).
    decisions: review ? (review.open ?? []).slice(0, 3).map((d) => ({
      id: d.id, kind: d.kind, title: d.title, change: d.change ?? "", upgrade_id: d.source_upgrade ?? null,
      // How it settles and my pick (Review ISA F21, ISC-1188): a plan is opened in the terminal, never answered in one click.
      settle: d.settle === "plan" ? ("plan" as const) : ("click" as const), pick: pickOf(d.title),
    })) : null,
    // Cards waiting on him, the other half of Needs you (ISC-1188); null when the board cannot be read.
    waiting: columns ? waitingCards(flat) : null,
    // What is moving: recent sessions and cards, minus anything Blockers or Needs you already shows (ISC-1191).
    motion: columns || starts ? inMotion(flat, starts?.launches ?? [], blockers.items, now) : null,
    deliveries,
    // Dated matter steps today through seven days ahead; null when the Matters store is unset or could not be read (ISC-1356).
    week: matters ? buildWeek(matters, now, timeZone) : null,
    horizons,
    // The reminders and follow-ups being tracked for him, as a to-do list; null when none exist or they cannot be read (ISC-1390).
    todos,
    health,
    mood,
    // Present only when a source that was set up failed; a source never set up is under `unavailable`.
    ...(Object.keys(errors).length > 0 ? { errors } : {}),
    unavailable,
  };
}

const liveProbes = (fresh: boolean): Probes => ({
  calendar: () => cached("calendar", CALENDAR_TTL_MS, fresh, () => loadCalendar(new Date())),
  work: () => cached("work", REMOTE_TTL_MS, fresh, () => getJson("/api/work")),
  achilles: () => cached("achilles", REMOTE_TTL_MS, fresh, () => getJson("/api/achilles")),
  vigil: () => cached("vigil", REMOTE_TTL_MS, fresh, () => getJson("/api/vigil")),
  prioritize: () => cached("prioritize", REMOTE_TTL_MS, fresh, () => getJson("/api/prioritize")),
  decisions: () => cached("review", REMOTE_TTL_MS, fresh, () => getJson("/api/review")),
  starts: () => cached("starts", REMOTE_TTL_MS, fresh, () => getJson("/api/work/starts")),
  deliveries: (now) => readDeliveries(join(getClaudeDir(), "LIFEOS/MEMORY/STATE/deliveries.json"), now, principalTimezone()),
  week: () => cached("week", REMOTE_TTL_MS, fresh, loadMatters),
  goals: () => cached("goals", REMOTE_TTL_MS, fresh, loadGoals),
  todos: loadTodos,
  health: () => readHealth(),
  mood: (now) => readMood(now),
  lane: readWorkLane,
  refreshPrioritize,
});

// ISC-660: one non-forced Prioritize run per five minutes at most. The tool's fingerprint gate
// decides whether the changed inputs need the model, and its own lock drops an overlapping run.
const PRIORITIZE_KICK_MS = 5 * 60_000;
let lastPrioritizeKick = 0;
export function refreshPrioritize(now = Date.now(), start: () => void = () => void startPrioritizeRun(false)): boolean {
  if (now - lastPrioritizeKick < PRIORITIZE_KICK_MS) return false;
  lastPrioritizeKick = now;
  start();
  return true;
}

// ── Check-in (the one write: the principal's own rating via the State journal) ──

export function checkinEntry(body: unknown): { entry: string } | { error: string } {
  const b = (body ?? {}) as { dim?: unknown; value?: unknown; note?: unknown };
  const dim = typeof b.dim === "string" ? b.dim.toUpperCase() : "";
  const spec = DIMENSIONS[dim];
  if (!spec) return { error: `unknown dimension: ${String(b.dim)}` };
  if (spec.kind === "freshness") {
    if (b.value !== undefined && b.value !== null) return { error: `${dim} is a freshness reset and takes no value` };
    return { entry: dim };
  }
  if (typeof b.value !== "number" || !Number.isInteger(b.value) || b.value < 1 || b.value > 5) {
    return { error: `${dim} needs an integer value 1-5` };
  }
  const note = typeof b.note === "string" ? b.note.replace(/[\r\n]+/g, " ").trim().slice(0, 200) : "";
  return { entry: note ? `${dim}${b.value} ${note}` : `${dim}${b.value}` };
}

async function handleCheckin(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "body must be JSON" }, { status: 400 });
  }
  const parsed = checkinEntry(body);
  if ("error" in parsed) return Response.json(parsed, { status: 400 });
  const tool = join(lifeosDir(), "TOOLS", "State.ts");
  try {
    const { stdout } = await run(process.execPath, [tool, "log", parsed.entry, "--source", "manual"], { timeout: 15_000 });
    return Response.json({ ok: true, entry: parsed.entry, out: stdout.trim(), mood: readMood(new Date()) });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

// ── Closing a to-do (Pulse ISA ISC-1394) ──
//
// A to-do is a follow-up workflow, so closing one removes that workflow, through the Workflows CLI and nothing else: the
// CLI refuses a definition another one still depends on and clears its schedule. Done and delete remove the same thing;
// they differ in what the record says happened. The route takes a follow-up's name and nothing wider.

/** A follow-up's name: the `followup-` prefix and a name the Workflows CLI itself accepts (64 characters in all). */
export const TODO_KEY = /^followup-[a-z0-9][a-z0-9-]{0,54}$/;
export type TodoAction = "done" | "delete";

/** The request body as a follow-up name and an action, or why it is refused. */
export function todoAction(body: unknown): { key: string; action: TodoAction } | { error: string } {
  const b = body as { key?: unknown; action?: unknown } | null;
  if (!b || typeof b !== "object" || typeof b.key !== "string" || !TODO_KEY.test(b.key) || !NAME_RE.test(b.key)) return { error: "key must be a follow-up's name" };
  if (b.action !== "done" && b.action !== "delete") return { error: "action must be done or delete" };
  return { key: b.key, action: b.action };
}

export interface TodoDeps {
  /** The definitions home. */
  dir?: string;
  /** Removes the workflow; throws with the reason when it cannot. */
  remove?: (key: string) => Promise<void>;
  /** Records what happened; false when the record refused it. */
  emit?: (key: string, action: TodoAction) => boolean;
  /** Reads the follow-ups for the list that goes back; throws SourceUnavailable when none is left. */
  load?: () => { followups: FollowupLike[]; answered: Map<string, string> };
}

const removeWorkflow = async (key: string): Promise<void> => {
  await run(process.execPath, [join(lifeosDir(), "WORKFLOWS", "workflow.ts"), "remove", key, "--json"], { timeout: 30_000 });
};
const emitTodoClosed = (key: string, action: TodoAction): boolean => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { writeEvent } = require("../../REPLAY/index") as typeof import("../../REPLAY/index");
    // The name only: a follow-up's words can hold money, health or another person's business.
    const id = randomUUID();
    // The dedup key is short and carries no name: a long name in it reads to Replay as a credential and is refused.
    const r = writeEvent({ id, source: "pulse-today", ts: new Date().toISOString(), kind: "life", severity: "info",
      title: action === "done" ? "A to-do was marked done from Pulse" : "A to-do was deleted from Pulse", summary: "The follow-up " + key + " was closed from the Today page (" + action + ").",
      ref: key, url: null, privacy_class: "personal", dedup_key: "pulse-todo-" + id.slice(0, 8), meta: { action } } as never) as { ok?: boolean; refused?: string };
    if (!r?.ok) console.error("pulse-today: Replay refused the to-do event: " + String(r?.refused ?? "no reason given"));
    return !!r?.ok;
  } catch (err) { console.error("pulse-today: Replay event not written: " + (err instanceof Error ? err.message : String(err))); return false; }
};

export async function handleTodo(req: Request, deps: TodoDeps = {}): Promise<Response> {
  let body: unknown;
  try { body = await req.json(); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
  const parsed = todoAction(body);
  if ("error" in parsed) return Response.json(parsed, { status: 400 });
  const dir = deps.dir ?? definitionsDir();
  const file = join(dir, parsed.key + ".workflow.yaml");
  if (!existsSync(file)) return Response.json({ error: "no such follow-up" }, { status: 404 });
  // The file must really live in the definitions home: a link out of it is refused before anything is removed.
  let inside = false;
  try { inside = realpathSync(file).startsWith(realpathSync(dir) + sep); } catch { inside = false; }
  if (!inside) return Response.json({ error: "that follow-up is not in the definitions home" }, { status: 403 });
  try {
    await (deps.remove ?? removeWorkflow)(parsed.key);
  } catch (err) {
    const e = err as { stdout?: string; message?: string };
    let why = e.message ?? String(err);
    try { why = (JSON.parse(e.stdout ?? "") as { error?: string; message?: string }).error ?? why; } catch { /* the CLI's own words stay */ }
    // The CLI can fail after the file is gone (its own log), so the answer says whether the follow-up still stands.
    return Response.json({ error: "could not close it: " + String(why).slice(0, 600), still_there: existsSync(file) }, { status: 409 });
  }
  const recorded = (deps.emit ?? emitTodoClosed)(parsed.key, parsed.action);
  let todos: Todos | null = null;
  try {
    const t = (deps.load ?? (deps.dir ? null : loadTodos))?.();
    todos = t ? buildTodos(t.followups, t.answered, new Date(), principalTimezone()) : null;
  } catch (e) {
    // The last follow-up was just closed: the list is empty, which is an answer, not a failure.
    todos = e instanceof SourceUnavailable ? { items: [], older: 0, watching: 0 } : null;
  }
  return Response.json({ ok: true, key: parsed.key, action: parsed.action, recorded, todos });
}

// ── Caller gate ──

/** Who sent a request, as pulse.ts read it off the socket: the peer address and the port Pulse listens on. */
export interface TodayCaller {
  peerAddress: string | null | undefined;
  port: number;
}

/**
 * Why a request to a Today route is refused, or null when it may proceed. Fails closed: no caller context (a call
 * that did not come through pulse.ts's dispatch with the socket peer) is refused. The checks are the ones pulse.ts
 * applies before routing, re-run here so this module never serves the principal's day on the strength of a gate
 * outside it: a non-loopback peer passes only as one of the principal's tailnet devices with one of our Host names;
 * a loopback peer passes only the tailnet identity gate and the anti-rebinding Host check; a POST must not be a
 * cross-site write.
 */
export function todayCallerRefusal(req: Request, pathname: string, caller: TodayCaller | undefined): string | null {
  if (!caller || !Number.isInteger(caller.port) || caller.port <= 0 || caller.port > 65_535) {
    return "forbidden: no caller context, so Today cannot tell who is asking";
  }
  const peerKnown = typeof caller.peerAddress === "string" && caller.peerAddress.trim() !== "";
  // Under the LAN opt-in (pulse.ts binds 0.0.0.0 on exactly this value) an unknown socket peer could be any LAN host.
  if (!peerKnown && (process.env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1") {
    return "forbidden: LAN access is on and the caller's socket address is unknown";
  }
  const access = loadTailnetAccess(caller.port);
  const refusal = isLoopbackPeer(caller.peerAddress)
    ? callerRefusal(req.headers, caller.port, access)
    : lanCallerRefusal(req.headers, caller.peerAddress, pathname, caller.port, access);
  if (refusal) return refusal;
  if (isForbiddenCrossSiteWrite(req, caller.port, access.hosts)) {
    return "forbidden: cross-site state-changing request";
  }
  return null;
}

// ── Module contract ──

let lastCompose: { at: string; errors: number; unavailable: string[] } | null = null;

// ── Live (Pulse ISA F72) ──

/** The cache entries each live source drops, so the next read of it is fresh (ISC-1412). */
export const LIVE_CACHE_KEYS: Partial<Record<LiveSource, string[]>> = {
  goals: ["goals"], week: ["week"], calendar: ["calendar"], prioritize: ["prioritize"], work: ["work"], review: ["review"],
  starts: ["starts"], achilles: ["achilles"], vigil: ["vigil"], day: ["calendar", "goals", "week"],
};

/** Drops the cache entries a change names; returns the keys dropped. */
export function dropCached(sources: Iterable<LiveSource>): string[] {
  const out: string[] = [];
  for (const s of sources) for (const k of LIVE_CACHE_KEYS[s] ?? []) if (cache.delete(k)) out.push(k);
  return out;
}

let live: { stop(): void } | null = null;
let unsubscribeCache: (() => void) | null = null;

export async function start(): Promise<void> {
  if (live || process.env.PULSE_LIVE === "0") return;
  // Registered before any page subscribes, so a page's refetch always finds the changed source already dropped.
  unsubscribeCache = hub.subscribe((e) => { dropCached(e.sources); });
  const [replay, store] = await Promise.all([import("../../REPLAY/index.ts"), import("../../IDEALSTATE/Store.ts")]);
  const out = process.env.OUTPUT_LOG_FILE || join(userDir(), "CACHE", "output-log.json");
  live = startLive({
    paths: {
      telos: join(userDir(), "TELOS"),
      idealState: join(userDir(), "TELOS", "IDEAL_STATE"),
      reconcileDir: dirname(store.statePath("reconcile.json")),
      followups: definitionsDir(),
      matters: process.env.MATTERS_DIR || join(lifeosDir(), "MEMORY", "STATE", "matters"),
      deliveries: join(lifeosDir(), "MEMORY", "STATE"),
      outputLog: dirname(out),
      prioritize: process.env.LIFEOS_PRIORITIZE_DIR || join(lifeosDir(), "MEMORY", "STATE", "prioritize"),
    },
    replay: { readSince: replay.readSince as never, commit: replay.commit as never },
    replayDir: replay.replayDir(),
    tz: principalTimezone(),
    // The pace reconcile, once per burst of edits to a goal or target (ISC-1413).
    reconcile: () => run("bun", [join(lifeosDir(), "IDEALSTATE", "IdealState.ts"), "reconcile"], { timeout: 120_000 }),
  });
}
export async function stop(): Promise<void> {
  live?.stop(); live = null;
  unsubscribeCache?.(); unsubscribeCache = null;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return { status: "ok", details: { module: MODULE_NAME, lastCompose } };
}

export async function handleRequest(req: Request, pathname: string, caller?: TodayCaller): Promise<Response | null> {
  if (pathname !== "/api/today" && pathname !== "/api/today/checkin" && pathname !== "/api/today/todo" && pathname !== "/api/live") return null;
  const refusal = todayCallerRefusal(req, pathname, caller);
  if (refusal) return new Response(refusal, { status: 403 });
  // One stream for every page: which sources changed, never their data (Pulse ISA F72, ISC-1409).
  if (pathname === "/api/live") {
    if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
    return liveResponse(req);
  }
  if (pathname === "/api/today/checkin") {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    return handleCheckin(req);
  }
  if (pathname === "/api/today/todo") {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    return handleTodo(req);
  }
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  // The day, greeting and agenda clock follow the principal's current zone, not the zone the daemon started in (Pulse ISA ISC-35).
  const payload = await compose(liveProbes(fresh), new Date(), principalTimezone());
  lastCompose = { at: payload.generated_at, errors: Object.keys(payload.errors ?? {}).length, unavailable: Object.keys(payload.unavailable) };
  return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
}
