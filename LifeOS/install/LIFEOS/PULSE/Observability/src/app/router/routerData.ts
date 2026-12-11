/**
 * The /router page's data (Pulse ISA F55): the payload GET /api/router serves, mirrored as types, and the pure rules
 * the views draw by. Nothing here fetches.
 */

import { fmtDateTime, fmtDayKeyParts } from "@/lib/time";
import { own, type SampleTag } from "@/lib/samples";

export type Origin = "chosen" | "named" | "mandated" | "judge" | "mode";
export type Lab = "anthropic" | "openai" | "google" | "xai" | "local" | "unknown";
export type BucketUnit = "hour" | "day" | "week";
/** One bucket of turns: an hour ("2026-11-30T14"), a day, or a Monday week, with who worked in it. */
export interface ShareBucket { slot: string; turns: number; worked: WorkedModel[] }
/** One model on one day: the turns it worked in (one per turn) and the turns it carried as the main model. */
/** One model's touched turns in the window by why it was brought in (ISC-1161). */
export interface ModelOriginRow { model: string; chosen: number; named: number; mandated: number; judge: number; mode: number }
export interface WorkedModel { model: string; lab: Lab; turns: number; main: number }
export interface RouteDay {
  day: string; turns: number; substantive: number;
  soloSubstantive: number; chosenSecondLab: number; forcedSecondLab: number; chosenAny: number;
  models: Record<string, { chosen: number; forced: number }>;
  /** Hard turns, second minds and Fable pairings (Router R401, ISC-1161): judged and hard turns, hard turns a Google reasoning lane read and those the session chose, Fable turns and those with Neon or Carbon beside. */
  judged: number; hard: number; hardGoogle: number; hardGoogleChosen: number; fable: number; fableGoogle: number;
  labeled: number; corrected: number; frustrated: number; praised: number;
  cards: string[];
  worked: WorkedModel[];
}
export interface RouteMarker { ts: string; day: string; kind: "card" | "registry" | "judge" | "mode"; label: string; commits: number }
/** The router mode in force (ISC-1139): its name, display label, ISO start time, optional reason, and plain-English explanation. */
export interface RouterMode { name: string; label: string; since: string; reason: string; why: string }
export type ErrataKind = "complaint" | "correction" | "bug" | "praise";
export type ErrataDay = { day: string } & Record<ErrataKind, number>;
export type ClaudeFamily = "Fable" | "Opus" | "Sonnet" | "Haiku" | "Other";
export interface ClaudeWeek { week: string; messages: number; families: Record<ClaudeFamily, number> }
export interface Interval { rate: number; lo: number; hi: number }
export interface Side {
  from: string; to: string; shortened: boolean;
  days: number; turns: number; substantive: number;
  chosenSecondLab: number; soloSubstantive: number; forcedSecondLab: number;
  labeled: number; friction: number;
  frictionInterval: Interval | null;
  /** Hard turns, second minds and Fable pairings (Router R401, ISC-1161): judged and hard turns, hard turns a Google reasoning lane read and those the session chose, Fable turns and those with Neon or Carbon beside. */
  judged: number; hard: number; hardGoogle: number; hardGoogleChosen: number; fable: number; fableGoogle: number;
}
export interface FrictionPoint { day: string; n: number; events: number; rate: number | null; lo: number | null; hi: number | null }
interface PoolAccount { name: string; access: string }
interface PlanPool extends PoolAccount {
  weeklyLeft: number | null; weeklyResetAt: number | null;
  shortLeft: number | null; shortResetAt: number | null;
}
interface TeamPool extends PoolAccount { spentCents: number | null; capCents: number | null }
interface CreditPool extends PoolAccount { usdLeft: number | null; expiresAt: number | null }
export type UsagePoolGroup =
  | { type: "claude" | "antigravity" | "chatgpt"; rows: PlanPool[] }
  | { type: "team"; rows: TeamPool[] }
  | { type: "credits"; rows: CreditPool[] };
export interface UsagePools { state: "ready" | "setup"; groups: UsagePoolGroup[] }
export interface RouterPayload {
  generatedAt: string;
  state: "ready" | "setup";
  setup: { reason: string } | null;
  window: { kind: "days" | "card" | "all"; days: number; from: string; to: string; recordedFrom: string | null; recordedTo: string | null };
  axis: string[];
  days: RouteDay[];
  /** The recorded days of the 14 ending on the last recorded day, whatever the window: what "now" and its change are read from. */
  recent: RouteDay[];
  /** The span "now" covers: `days` days ending on `end`, the last recorded day; the same for every window. */
  now: { end: string; days: number };
  /** Routing changes dated after the last recorded day: listed, and drawn on the share chart once their day is recorded. */
  pending: RouteMarker[];
  markers: RouteMarker[];
  churn: Record<string, number>;
  errata: ErrataDay[];
  headline: Side;
  /** Each model's touched turns over the window by origin, in family order (ISC-1161). */
  origins: ModelOriginRow[];
  friction: FrictionPoint[];
  comparison: { marker: RouteMarker; before: Side; after: Side } | null;
  context: { routingMarkers: number; otherDoctrineCommits: number };
  claudeShare: { label: string; axis: string[]; weeks: ClaudeWeek[]; markers: RouteMarker[] };
  /** The share chart's buckets: by hour, day or Monday week, with the routing changes placed on them. */
  share: { unit: BucketUnit; axis: string[]; rows: ShareBucket[]; markers: (RouteMarker & { slot: string })[]; thinBelow: number };
  /** The routing card (ISC-1133): every version of PREFERENCES § Routing the window's turns could have run under, newest first. Absent from an older module. */
  card?: { versions: CardView[] };
  /** The router mode in force, or null with none on (ISC-1139). Absent from an older module. */
  mode?: RouterMode | null;
  pools?: UsagePools;
  /** Only while the route ledger was never set up (Pulse ISA F67): the module's reason, and the shipped sample's tag once the dashboard lays one over. */
  configured?: false;
  reason?: string;
  sample?: SampleTag;
}
/** One run of words in an edited line. */
export interface CardDiffWord { kind: "same" | "add" | "del"; run: string }
/** One line of what a card version changed (modules/router.ts cardDiff). */
export type CardDiffOp =
  | { kind: "same"; line: string }
  | { kind: "fold"; lines: number }
  | { kind: "add" | "del"; line: string }
  | { kind: "edit"; words: CardDiffWord[] };
/** A version of § Routing: its text, the window's turns that ran under it, and its diff against the version before. */
export interface CardView {
  hash: string; ts: string; day: string; label: string; section: string; commits: number; current: boolean;
  turns: number; substantive: number; chosenSecondLab: number;
  diff: CardDiffOp[] | null;
}
/** The address fragment that opens a version, from its time: a ◆ on the chart links to the version its commit made. */
export const cardAnchor = (ts: string): string => "card-" + ts.replace(/\D/g, "").slice(0, 14);
/** What a version changed, counted: lines added, taken out and edited. */
export function diffCounts(diff: CardDiffOp[] | null): { add: number; del: number; edit: number } {
  const c = { add: 0, del: 0, edit: 0 };
  for (const o of diff ?? []) if (o.kind === "add" || o.kind === "del" || o.kind === "edit") c[o.kind]++;
  return c;
}
/** What the route answers while a window's first copy is being built. */
export interface RouterBuilding { state: "building"; generatedAt: string }
export type RouterResponse = RouterPayload | RouterBuilding;

/** The page's ranges (ISC-1127): the share chart goes by hour over a day, by day over a week or a month, by week beyond. */
export type WindowId = "24h" | "7d" | "30d" | "90d" | "all" | "card";
export const WINDOWS: { id: WindowId; label: string }[] = [
  { id: "24h", label: "24 hours" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "90d", label: "90 days" },
  { id: "all", label: "All" },
  { id: "card", label: "Since the newest card" },
];
export const routerPath = (w: WindowId, observer = false): string => "/api/router?range=" + w + (observer ? "&observer=1" : "");

/** The subtitle's freshness: when the reader's own record was built. A building window and a shipped sample say nothing. */
export function updatedNote(data: RouterResponse | undefined): string {
  const mine = own(data);
  return mine && mine.state !== "building" ? " Updated " + fmtDateTime(mine.generatedAt) + "." : "";
}

/** A bucket's name: "14:00" for an hour, "30 Nov" for a day, "Week of 24 Nov" for a week; `short` drops "Week of". */
export function slotName(slot: string, unit: BucketUnit, short = false): string {
  const day = fmtDayKeyParts(slot.slice(0, 10), { day: "numeric", month: "short" });
  if (unit === "hour") return short ? slot.slice(11, 13) + ":00" : day + ", " + slot.slice(11, 13) + ":00";
  if (unit === "week") return short ? day : "Week of " + day;
  return day;
}
/** What one bucket is called in a sentence. */
export const UNIT_WORD: Record<BucketUnit, string> = { hour: "hour", day: "day", week: "week" };

/** Both sides of a before-and-after need this many substantive turns before the shares are shown, and this many labelled turns before friction is. */
export const COMPARISON_MIN = 100;

export function comparisonState(c: RouterPayload["comparison"]): { ready: true; frictionReady: boolean; labeled: number } | { ready: false; n: number } {
  if (!c) return { ready: false, n: 0 };
  const n = Math.min(c.before.substantive, c.after.substantive);
  if (n < COMPARISON_MIN) return { ready: false, n };
  const labeled = Math.min(c.before.labeled, c.after.labeled);
  return { ready: true, frictionReady: labeled >= COMPARISON_MIN, labeled };
}

/** A day with fewer turns than this is drawn muted and sets no lane's scale. */
export const MIN_TURNS = 25;
/** The values that set a lane's scale: those of days with at least MIN_TURNS turns, or every value when no day has that many. */
export function scaleValues<T>(rows: T[], turns: (r: T) => number, value: (r: T) => number): number[] {
  const full = rows.filter((r) => turns(r) >= MIN_TURNS);
  return (full.length > 0 ? full : rows).map(value);
}

/** The routing changes that fall on one slot of the axis (a day, or a week): one dotted line, however many there are. */
export interface MarkerSlot { slot: number; at: number; markers: RouteMarker[] }
/** Groups the markers by axis slot, in time order; a marker off the axis is left out. `at` is the slot's centre, 0 to 1. */
export function markerSlots(markers: RouteMarker[], axis: string[], slotOf: (m: RouteMarker) => string): MarkerSlot[] {
  const n = Math.max(1, axis.length);
  const out: MarkerSlot[] = [];
  for (const m of [...markers].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const slot = axis.indexOf(slotOf(m));
    if (slot < 0) continue;
    const last = out[out.length - 1];
    if (last && last.slot === slot) last.markers.push(m);
    else out.push({ slot, at: (slot + 0.5) / n, markers: [m] });
  }
  return out;
}

/** How many of the newest markers a list shows before its "Show all" control. */
export const MARKER_LIST_SHOWN = 8;

export const pct = (k: number, n: number): string => (n > 0 ? Math.round((k / n) * 100) + "%" : "Not recorded");
export const per100 = (v: number): string => (v >= 100 ? v.toFixed(0) : v.toFixed(1));

/** Runs of consecutive axis days the predicate rejects: the stretches a lane says are not recorded. */
export function gaps(axis: string[], has: (day: string) => boolean): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let s = -1;
  axis.forEach((d, i) => {
    if (!has(d)) { if (s < 0) s = i; }
    else if (s >= 0) { out.push({ start: s, end: i - 1 }); s = -1; }
  });
  if (s >= 0) out.push({ start: s, end: axis.length - 1 });
  return out;
}

/** The four mutually exclusive routes of a day's substantive turns, bottom to top. */
export interface RouteStack { solo: number; chosen: number; forced: number; other: number }
export function routeStack(d: RouteDay): RouteStack {
  const solo = d.soloSubstantive, chosen = d.chosenSecondLab, forced = d.forcedSecondLab;
  return { solo, chosen, forced, other: Math.max(0, d.substantive - solo - chosen - forced) };
}

/** A day's Errata count across the four kinds. */
export const errataTotal = (e: ErrataDay): number => e.complaint + e.correction + e.bug + e.praise;

/** The Monday of the week a day falls in (the long-history lane's buckets). */
export function weekOf(day: string): string {
  const t = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
  const dow = new Date(t).getUTCDay();
  return new Date(t - ((dow + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
}

/** One plain sentence on what else changed in the window. No verdict. */
export function contextSentence(c: RouterPayload["context"]): string {
  const r = c.routingMarkers, o = c.otherDoctrineCommits;
  const routing = r === 0 ? "no routing change" : r === 1 ? "1 routing change" : r + " routing changes";
  const other = o === 0 ? "no other doctrine commit" : o === 1 ? "1 other doctrine commit" : o + " other doctrine commits";
  return "In this window: " + routing + " and " + other + ".";
}

export const MARKER_KIND_LABEL: Record<RouteMarker["kind"], string> = { card: "Routing card", registry: "Model lineup", judge: "Fable judge", mode: "Router mode" };

// ── Share of work (ISC-1121 to ISC-1125) ──

export type ShareBy = "vendor" | "model";
/** all: every turn a model worked in. handed: only the turns it worked in without carrying them as the main model. */
export type ShareWork = "all" | "handed";
/** Vendors in a fixed drawing order, bottom of the stack first. */
export const LAB_ORDER: readonly Lab[] = ["anthropic", "google", "openai", "xai", "local", "unknown"];
export const LAB_LABEL: Record<Lab, string> = { anthropic: "Anthropic", google: "Google", openai: "OpenAI", xai: "xAI", local: "Local", unknown: "Other" };
export interface ShareKey { key: string; label: string; lab: Lab }

const labRank = (l: Lab): number => LAB_ORDER.indexOf(l);
/** Models in stacking order, bottom first: the two that carry sessions sit on the floor of the chart, so the bands above them move least. */
export const STACK_ORDER: readonly string[] = ["Opus", "Fable", "Sonnet", "Haiku", "Neon", "Carbon", "Argon", "Sol", "Astra", "Grok"];
const familyRank = (m: string): number => { const i = STACK_ORDER.indexOf(m); return i < 0 ? STACK_ORDER.length : i; };
const shareKeyOf = (w: WorkedModel, by: ShareBy): ShareKey => {
  if (by === "vendor") return { key: w.lab, label: LAB_LABEL[w.lab], lab: w.lab };
  if (w.model !== "Other") return { key: w.model, label: w.model, lab: w.lab };
  return { key: "Other:" + w.lab, label: w.lab === "unknown" ? "Other" : "Other " + LAB_LABEL[w.lab], lab: w.lab };
};
const keyOrder = (a: ShareKey, b: ShareKey): number => labRank(a.lab) - labRank(b.lab) || familyRank(a.key) - familyRank(b.key) || a.key.localeCompare(b.key);
export const workCount = (w: WorkedModel, work: ShareWork): number => (work === "all" ? w.turns : Math.max(0, w.turns - w.main));

/** Counts per key over a set of days. */
function tally(days: { worked: WorkedModel[] }[], by: ShareBy, work: ShareWork): { keys: Map<string, ShareKey>; counts: Map<string, number>; total: number } {
  const keys = new Map<string, ShareKey>();
  const counts = new Map<string, number>();
  let total = 0;
  for (const d of days) for (const w of d.worked) {
    const n = workCount(w, work);
    if (!(n > 0)) continue;
    const k = shareKeyOf(w, by);
    keys.set(k.key, k);
    counts.set(k.key, (counts.get(k.key) ?? 0) + n);
    total += n;
  }
  return { keys, counts, total };
}

/** One slot of a share chart: counts per key, their total, the slot's own size, and whether it is too thin to trust. */
export interface SharePoint { slot: string; total: number; size: number; thin: boolean; counts: Record<string, number> }
export interface ShareSeries { keys: ShareKey[]; points: SharePoint[] }
/** Recorded days as share buckets. */
export const asBuckets = (days: RouteDay[]): ShareBucket[] => days.map((d) => ({ slot: d.day, turns: d.turns, worked: d.worked }));

/** The share chart's series: one point per bucket, keys in the fixed vendor-then-model order. A bucket under `thinBelow` turns is thin. */
export function shareSeries(rows: ShareBucket[], by: ShareBy, work: ShareWork, thinBelow: number = MIN_TURNS): ShareSeries {
  const all = tally(rows, by, work);
  const points = [...rows].sort((a, b) => a.slot.localeCompare(b.slot)).map((d) => {
    const t = tally([d], by, work);
    return { slot: d.slot, total: t.total, size: d.turns, thin: d.turns < thinBelow, counts: Object.fromEntries(t.counts) };
  });
  return { keys: [...all.keys.values()].sort(keyOrder), points };
}

/** A point's bands, bottom to top, as fractions of the full height. The last one ends at 1 whenever the point holds any work. */
export function stackShares(p: SharePoint, keys: ShareKey[]): { key: string; y0: number; y1: number }[] {
  let acc = 0;
  return keys.map((k) => {
    const y0 = p.total > 0 ? acc / p.total : 0;
    acc += p.counts[k.key] ?? 0;
    return { key: k.key, y0, y1: p.total > 0 ? acc / p.total : 0 };
  });
}

/** How many days "now" covers once the record is two weeks old (the module works the span out), and the count both periods need before a change is shown. */
export const SHARE_NOW_DAYS = 7;
export const SHARE_MIN = 100;
const shiftDay = (day: string, n: number): string => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) + n * 86_400_000).toISOString().slice(0, 10);

export interface ShareRow { key: string; label: string; lab: Lab; n: number; share: number; delta: number | null }
export interface ShareNow { from: string; to: string; days: number; total: number; prevTotal: number; compared: boolean; rows: ShareRow[] }
/**
 * Where the work goes now: each key's share over the `span.days` days ending on `span.end`, largest first, with its
 * change in points against the same number of days before. The change is null unless both periods hold SHARE_MIN counts.
 */
export function shareNow(days: RouteDay[], span: { end: string; days: number }, by: ShareBy, work: ShareWork): ShareNow {
  const today = span.end;
  const from = shiftDay(today, -(span.days - 1));
  const prevFrom = shiftDay(from, -span.days);
  const now = tally(days.filter((d) => d.day >= from && d.day <= today), by, work);
  const prev = tally(days.filter((d) => d.day >= prevFrom && d.day < from), by, work);
  const compared = now.total >= SHARE_MIN && prev.total >= SHARE_MIN;
  const keys = new Map([...(compared ? prev.keys : []), ...now.keys]);
  const rows = [...keys.values()].map((k): ShareRow => {
    const n = now.counts.get(k.key) ?? 0;
    const share = now.total > 0 ? n / now.total : 0;
    return { ...k, n, share, delta: compared ? (share - (prev.counts.get(k.key) ?? 0) / prev.total) * 100 : null };
  });
  rows.sort((a, b) => b.n - a.n || keyOrder(a, b));
  return { from, to: today, days: span.days, total: now.total, prevTotal: prev.total, compared, rows };
}

/** A share as text: whole percents, with "<1%" for a sliver that is not zero. */
export const sharePct = (s: number): string => (s <= 0 ? "0%" : s < 0.005 ? "<1%" : Math.round(s * 100) + "%");
/** A change in points as text: "+3", "−2", or "0" when it rounds to nothing. */
export const deltaText = (d: number): string => { const r = Math.round(d); return r > 0 ? "+" + r : r < 0 ? "−" + Math.abs(r) : "0"; };

/** Consecutive runs of slots that hold enough work to read: an area is drawn per run, so a gap or a thin slot breaks it. */
export function shareRuns(axis: string[], points: SharePoint[]): { start: number; end: number }[] {
  const has = new Set(points.filter((p) => p.total > 0 && !p.thin).map((p) => p.slot));
  const out: { start: number; end: number }[] = [];
  let s = -1;
  axis.forEach((d, i) => {
    if (has.has(d)) { if (s < 0) s = i; }
    else if (s >= 0) { out.push({ start: s, end: i - 1 }); s = -1; }
  });
  if (s >= 0) out.push({ start: s, end: axis.length - 1 });
  return out;
}
