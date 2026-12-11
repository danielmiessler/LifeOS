/**
 * Rate — measures a rate target ("at least N per week|month|year") from a list of
 * ISO publish times, in the principal's home zone, with no model (Loop ISA F11).
 *
 * The measurement is the count of entries inside the current period. The pace line
 * is N times the share of the period already gone; a row is on pace while its count
 * is at most one item behind that line (less as the period ends: never more than the
 * items still due at a perfect pace), or once N is met. Off pace before the
 * period's midpoint is drift; at or after it, close-now.
 *
 * @version 1.0.0.0
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import { loadLifeosConfig } from "../TOOLS/LifeosConfig.ts";
import { isValidTimezone } from "../TOOLS/lib/Timezone.ts";
import type { RateMeasure, RatePeriod } from "./Rows";

/** The principal's home zone from LIFEOS_CONFIG, else this machine's zone. */
function configuredHomeZone(): string {
  try {
    const z = loadLifeosConfig().principal.timezone;
    if (z && isValidTimezone(z)) return z;
  } catch { /* no config: fall through */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
/** Weeks, months and years start at local midnight here; weeks start on Monday. */
export const HOME_ZONE = process.env.IDEALSTATE_HOME_ZONE || configuredHomeZone();
/** How far behind the pace line a row may be and still read on pace, early in a period. */
export const RATE_SLACK_ITEMS = 1;
/** The slack shrinks to the items still due at a perfect pace, so a period never ends "on pace" short of N. */
export const slackAt = (target: number, elapsed: number): number => Math.min(RATE_SLACK_ITEMS, target * (1 - elapsed));
const DAY = 86_400_000;
const WEEKS_PER_YEAR = 365.25 / 7;

type Parts = { y: number; m: number; d: number; dow: number };

/** The calendar date and weekday (0 = Monday) of an instant in a zone. */
function partsIn(t: Date, zone: string): Parts {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", weekday: "short" });
  const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, x.value]));
  const dow = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(String(p.weekday));
  invariant(dow >= 0, `weekday parsed for ${t.toISOString()} in ${zone}`);
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), dow };
}

/** The zone's offset from UTC at an instant, in ms (local = utc + offset). */
function offsetAt(t: number, zone: string): number {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The instant of local midnight on a calendar date in a zone (Date.UTC normalizes day overflow). */
export function localMidnight(y: number, m: number, d: number, zone: string): number {
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - offsetAt(guess, zone);
  return guess - offsetAt(first, zone);
}

export type PeriodBounds = { start: number; end: number };

/** The period containing `now`: [start, end) in the zone. `back` steps whole periods earlier. */
export function periodBounds(per: RatePeriod, now: Date, zone = HOME_ZONE, back = 0): PeriodBounds {
  const p = partsIn(now, zone);
  if (per === "week") {
    const start = localMidnight(p.y, p.m, p.d - p.dow - 7 * back, zone);
    const s = partsIn(new Date(start + 12 * 3_600_000), zone);
    return { start, end: localMidnight(s.y, s.m, s.d + 7, zone) };
  }
  if (per === "month") return { start: localMidnight(p.y, p.m - back, 1, zone), end: localMidnight(p.y, p.m - back + 1, 1, zone) };
  return { start: localMidnight(p.y - back, 1, 1, zone), end: localMidnight(p.y - back + 1, 1, 1, zone) };
}

/** A list whose source has not read for this long is unreadable, never a count of what it last saw. */
export const RATE_STALE_HOURS = 36;

/**
 * Reads the list of publish times a rate row names; a missing file or a non-list throws. When the file carries a
 * `sources.<key>` status beside the list (OutputSnapshot does), a source that has not read within RATE_STALE_HOURS
 * throws too, whether it failed or the snapshot stopped running, so a dead feed reads unreadable, never "nothing published".
 */
export function readTimes(m: RateMeasure, root: string, now: Date = new Date()): number[] {
  const file = join(root, m.file);
  if (!existsSync(file)) throw new Error(`source missing: ${m.file}`);
  const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const v = m.path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), doc);
  const status = (doc.sources as Record<string, { ok?: boolean; last_read?: string | null; error?: string }> | undefined)?.[m.path.split(".").at(-1)!];
  if (status && !(status.last_read && now.getTime() - Date.parse(status.last_read) <= RATE_STALE_HOURS * 3_600_000)) {
    throw new Error(`${m.path} source not read since ${status.last_read ?? "ever"}${status.error ? `: ${status.error}` : ""}`);
  }
  if (!Array.isArray(v)) throw new Error(`no list at ${m.file}#${m.path}`);
  return v.map((x) => Date.parse(typeof x === "string" ? x : String((x as { at?: unknown })?.at ?? ""))).filter((t) => Number.isFinite(t));
}

/** Items inside the period that have already happened: a scheduled or future-dated item counts once its time comes. */
export const countIn = (times: number[], b: PeriodBounds, now = Infinity): number => times.filter((t) => t >= b.start && t < b.end && t <= now).length;

/** How many a week-rate implies over another horizon. */
function implied(m: RateMeasure, per: RatePeriod, b: PeriodBounds): number {
  const perWeek = m.per === "week" ? m.target : m.per === "month" ? (m.target * 12) / WEEKS_PER_YEAR : m.target / WEEKS_PER_YEAR;
  const weeks = per === "week" ? 1 : (b.end - b.start) / (7 * DAY);
  return per === m.per ? m.target : Math.round(perWeek * weeks * 10) / 10;
}

export type Horizon = { count: number; target: number };
export type RateReport = {
  per: RatePeriod;
  count: number;
  /** Where the pace line says the count should be by now. */
  expected: number;
  /** Share of the current period already gone, 0 to 1, unrounded so the midpoint test is exact. */
  elapsed: number;
  /** Share of the period gone at the end of today, local time. */
  elapsed_tonight: number;
  period_start: string;
  period_end: string;
  /** Whole days left in the period, today included. */
  days_left: number;
  last_period: number;
  horizons: Record<RatePeriod, Horizon>;
};

/** Local calendar days left in the period, today included (DST-safe: counted by date, never by 24-hour blocks). */
function daysLeft(b: PeriodBounds, now: Date, zone: string): number {
  const a = partsIn(now, zone), z = partsIn(new Date(b.end - 1), zone);
  return Math.max(1, Math.round((Date.UTC(z.y, z.m - 1, z.d) - Date.UTC(a.y, a.m - 1, a.d)) / DAY) + 1);
}

/** The share of the period gone at local midnight tonight. */
function tonightShare(b: PeriodBounds, now: Date, zone: string): number {
  const p = partsIn(now, zone);
  const end = Math.min(b.end, localMidnight(p.y, p.m, p.d + 1, zone));
  return Math.max(0, Math.min(1, (end - b.start) / (b.end - b.start)));
}

export type RatePace = { state: "on-track" | "off-track"; rate: RateReport };

/** The count, the pace line and every horizon for one rate row at `now`. */
export function measureRate(m: RateMeasure, times: number[], now: Date, zone = HOME_ZONE): RatePace {
  invariant(m.target > 0, "a rate target asks for at least one item");
  const b = periodBounds(m.per, now, zone);
  const elapsed = Math.max(0, Math.min(1, (now.getTime() - b.start) / (b.end - b.start)));
  const t = now.getTime();
  const count = countIn(times, b, t);
  const expected = Math.round(m.target * elapsed * 100) / 100;
  const horizons = Object.fromEntries((["week", "month", "year"] as const).map((per) => {
    const hb = periodBounds(per, now, zone);
    return [per, { count: countIn(times, hb, t), target: implied(m, per, hb) }];
  })) as Record<RatePeriod, Horizon>;
  const onPace = count >= m.target || m.target * elapsed - count <= slackAt(m.target, elapsed) + 1e-9;
  return {
    state: onPace ? "on-track" : "off-track",
    rate: {
      per: m.per, count, expected, elapsed, elapsed_tonight: tonightShare(b, now, zone),
      period_start: new Date(b.start).toISOString(), period_end: new Date(b.end).toISOString(),
      days_left: daysLeft(b, now, zone),
      last_period: countIn(times, periodBounds(m.per, now, zone, 1), t),
      horizons,
    },
  };
}

export type RateTier = "on-track" | "drift" | "close-now";

/** On pace is on-track; off pace before the midpoint is drift, at or after it close-now. */
export function rateTier(p: RatePace): { tier: RateTier; why: string } {
  const r = p.rate;
  if (p.state === "on-track") return { tier: "on-track", why: r.count >= (r.horizons[r.per].target) ? `met: ${r.count} this ${r.per}` : `on pace: ${r.count} this ${r.per}, about ${r.expected} due by now` };
  const why = `${r.count} of ${r.horizons[r.per].target} this ${r.per} with ${r.days_left} day(s) left`;
  return r.elapsed >= 0.5 ? { tier: "close-now", why } : { tier: "drift", why };
}

/** The label a person reads: the row text up to its first parenthesis or colon, clipped. */
export function rowLabel(text: string): string {
  const t = text.replace(/\*\*/g, "").split(/\s+[(:]/)[0]!.trim();
  return t.length > 90 ? `${t.slice(0, 87)}...` : t;
}

/** The one plain text a row entering close-now sends: where it stands, and one first move asked with "y". */
export function closeNowText(text: string, r: RateReport, move?: string): string {
  const need = Math.max(0, Math.ceil(r.horizons[r.per].target - r.count));
  const left = r.days_left <= 1 ? `the ${r.per} ends today` : `${r.days_left} days left`;
  const head = `Behind on "${rowLabel(text)}": ${r.count} of ${r.horizons[r.per].target} this ${r.per}, ${left}, ${need} to go.`;
  const ask = move ? ` First move: ${move.replace(/[.?!\s]+$/, "")}? Reply y.` : " Want me to set up the first one? Reply y.";
  const out = head + ask;
  return out.length <= 400 ? out : `${out.slice(0, 396)}...`;
}

/** What today needs to keep the period on pace: the items owed by tonight's line, never negative. */
export function todayNeed(r: RateReport): number {
  const target = r.horizons[r.per].target;
  if (r.count >= target) return 0;
  const tonight = r.elapsed_tonight;
  return Math.max(0, Math.ceil(target * tonight - slackAt(target, tonight) - r.count - 1e-9));
}
