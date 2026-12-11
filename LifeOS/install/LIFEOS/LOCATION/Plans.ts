#!/usr/bin/env bun
/**
 * Plans follow where the principal is (Location ISA F11). Splits calendar events into `here`, today's plan,
 * `elsewhere`, events on the calendar in a place the principal is not at and is not travelling to, and `cancelled`.
 * Calendar readers that turn events into words for the principal read through this: the morning brief
 * (`Plans.ts today`), the heartbeat lookahead (`splitByPlace`) and Relay's heads-up gate (`splitByPlaceCached`), so a
 * trip cancelled the day before is never announced as today's plan.
 *
 * Rule (ISC-167): an in-person event more than 300 km from the principal's fix is `elsewhere` unless a flight or train
 * that is not cancelled is on the calendar the same day and they can still arrive before the event ends.
 * From a fresh live fix, an upcoming in-person event more than 3 km away is `elsewhere`
 * (`why: "unreachable"`) when the ground trip cannot make its start: straight-line km × 1.3 road factor at 40 km/h plus
 * 15 minutes. A stale or home-only fix never drops a local event. On doubt
 * nothing is dropped and nothing throws (ISC-168). The geocoder receives a city and state by default when those can
 * be identified. With precise lookup consent it can receive the event's address (ISC-170).
 *
 *   bun LIFEOS/LOCATION/Plans.ts today [--json]      today's events in the principal's current zone, split
 * @version 0.0.2.0
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { invariant } from "../TOOLS/Invariant.ts";
import { principalTimezone } from "../TOOLS/lib/Timezone.ts";
import { ageMinutes, distanceKm, isFresh, locationDir, readConfig, readCurrent, type Current } from "./Here.ts";

export const AWAY_KM = 300, TRAVEL_KMH = 800, TRAVEL_OVERHEAD_H = 3, HOME_STALE_MAX_H = 24;
export const NEAR_KM = 3, GROUND_ROAD_FACTOR = 1.3, GROUND_KMH = 40, GROUND_OVERHEAD_H = 0.25;
export const MISS_RETRY_MS = 86_400_000, ERROR_RETRY_MS = 3_600_000, LOOKUPS_PER_SPLIT = 4, LOOKUP_GAP_MS = 1_100;
const ONLINE = /https?:\/\/|\bzoom\b|meet\.google|teams\.microsoft|\bteams\b|\bwebex\b|\bonline\b|\bvirtual\b/i;
const CANCELLED_TITLE = /^\s*cancel+ed\s*[:\-–—]/i;
const TRAVEL = /\bflight\b|✈|\btrain\b|\bamtrak\b|\b(?:UA|AA|DL|WN|AS|B6|NK|F9|HA|AC|LH|BA|AF|KL|NH|JL|UAL|DAL|AAL)\s?\d{1,4}\b/;

export type CalEvent = { id?: string; status?: string; summary?: string; location?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }; [k: string]: unknown };
export type Point = { lat: number; lon: number };
/** `away`: beyond AWAY_KM with no trip there. `unreachable`: local, but the ground trip from a fresh fix cannot make the start. */
export type Elsewhere = { event: CalEvent; km: number; place: string; why: "away" | "unreachable" };
export type Split = { here: CalEvent[]; elsewhere: Elsewhere[]; cancelled: CalEvent[]; consentNeeded?: string };
type CacheEntry = { lat: number; lon: number; at: string } | { miss: true; at: string; error?: boolean };
type Opts = { dir?: string; fetchImpl?: typeof fetch; current?: Current | null; tz?: string; sleep?: (ms: number) => Promise<void> };

export const isCancelled = (e: CalEvent): boolean => e.status === "cancelled" || CANCELLED_TITLE.test(e.summary ?? "");
/** Place text worth looking up: in person, address-like (a comma and a street number or postal code), else null (ISC-168). */
export function placeText(e: CalEvent): string | null {
  const t = (e.location ?? "").replace(/\s+/g, " ").trim();
  if (!t || ONLINE.test(t) || !t.includes(",") || !/\d/.test(t)) return null;
  return t;
}
const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const localDay = (ms: number, tz: string): string => {
  let f = dayFormatters.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }); dayFormatters.set(tz, f); }
  return f.format(new Date(ms));
};
/**
 * The first instant of a YYYY-MM-DD date in zone tz, as epoch ms (NaN when the date does not parse). Found by searching for
 * the first instant whose local day reaches the date, so a DST change on or just before that day, or at midnight itself,
 * cannot shift it: reading the offset at 00:00Z instead lands an hour off in zones east of UTC. A date a zone skipped
 * entirely gives the start of the next day that exists.
 */
export function zonedMidnight(date: string, tz: string): number {
  const guess = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(guess)) return NaN;
  const want = new Date(guess).toISOString().slice(0, 10);
  let lo = guess - 172_800_000, hi = guess + 172_800_000; // zone offsets stay within ±14 h: the local day at lo is before the date and at hi is at or after it
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (localDay(mid, tz) < want) lo = mid; else hi = mid;
  }
  return hi;
}
const edge = (t: { dateTime?: string; date?: string } | undefined, tz: string): number | null => {
  if (!t) return null;
  const ms = t.dateTime ? Date.parse(t.dateTime) : t.date ? zonedMidnight(t.date, tz) : NaN;
  return Number.isFinite(ms) ? ms : null;
};
/** When the event ends (all-day end dates are exclusive midnights); a timed event with no end lasts an hour. */
const endMs = (e: CalEvent, tz: string): number | null => edge(e.end, tz) ?? ((s) => (s === null ? null : s + 3_600_000))(edge(e.start, tz));
/** Can the principal travel `km` and arrive before `end`? */
export const canArrive = (km: number, end: number | null, now: Date): boolean =>
  end === null || (end - now.getTime()) / 3_600_000 >= km / TRAVEL_KMH + TRAVEL_OVERHEAD_H;
/** Hours a local ground trip of straight-line `km` takes: road factor, urban speed, a fixed overhead to get going. */
export const groundHours = (km: number): number => (km * GROUND_ROAD_FACTOR) / GROUND_KMH + GROUND_OVERHEAD_H;
/** Can the principal, at a fresh fix `km` away, still get to an event before it starts? An event already under way, or near, always can. */
export const canMakeStart = (km: number, start: number | null, now: Date): boolean =>
  start === null || start <= now.getTime() || km <= NEAR_KM || (start - now.getTime()) / 3_600_000 >= groundHours(km);
/** Days (in tz) that carry a flight or train that is not cancelled. */
function travelDays(events: CalEvent[], tz: string): Set<string> {
  const days = new Set<string>();
  for (const e of events) {
    if (isCancelled(e) || !TRAVEL.test(`${e.summary ?? ""} ${e.location ?? ""}`)) continue;
    const s = edge(e.start, tz); if (s !== null) days.add(localDay(s, tz));
  }
  return days;
}

/**
 * Pure split. `fix` is the principal's usable point or null; `points` maps place text to its point (null = not found).
 * `live` says the fix is fresh (not a stale at-home fix): only a live fix may drop a local event as unreachable.
 */
export function splitEvents(events: CalEvent[], fix: Point | null, now: Date, points: Map<string, Point | null>, tz: string = defaultTz(), live = false, cityOnly: ReadonlySet<string> = new Set()): Split {
  const out: Split = { here: [], elsewhere: [], cancelled: [] };
  const travel = travelDays(events, tz);
  for (const e of events) {
    if (isCancelled(e)) { out.cancelled.push(e); continue; }
    const place = placeText(e), p = place ? points.get(place) ?? null : null;
    if (!fix || !place || !p) { out.here.push(e); continue; }
    const exact = distanceKm(fix, p), km = Math.round(exact);
    if (!(km > AWAY_KM)) {
      if (live && !cityOnly.has(place) && !canMakeStart(exact, edge(e.start, tz), now)) out.elsewhere.push({ event: e, km, place, why: "unreachable" });
      else out.here.push(e);
      continue;
    }
    const s = edge(e.start, tz), end = endMs(e, tz);
    const days = new Set<string>([localDay(now.getTime(), tz)]);
    if (s !== null) days.add(localDay(s, tz));
    const travelling = [...days].some((d) => travel.has(d));
    if (travelling && canArrive(km, end, now)) out.here.push(e);
    else out.elsewhere.push({ event: e, km, place, why: "away" });
  }
  return out;
}

const defaultTz = (): string => principalTimezone();
/** The principal's point when it can be trusted for this: fresh, or up to 24 h old if they were home at that fix (ISC-175). */
export function usableFix(cur: Current | null, now: Date, dir: string): Point | null {
  if (!cur || !Number.isFinite(cur.lat) || !Number.isFinite(cur.lon)) return null;
  const fresh: boolean = isFresh(cur, now, dir); // stored, so the type guard does not narrow `cur` to never below
  if (fresh) return { lat: cur.lat, lon: cur.lon };
  if (cur.at_home === true && ageMinutes(cur, now) <= HOME_STALE_MAX_H * 60) return { lat: cur.lat, lon: cur.lon };
  return null;
}

const cachePath = (dir: string) => join(dir, "geocache.json");
function readCache(dir: string): Record<string, CacheEntry> {
  try { const c = JSON.parse(readFileSync(cachePath(dir), "utf8")); return c && typeof c === "object" ? c : {}; } catch { return {}; }
}
function writeCache(dir: string, c: Record<string, CacheEntry>): void {
  invariant(existsSync(dir), `location dir ${dir} exists before the geocache is written`);
  invariant(Object.values(c).every((v) => v && ("miss" in v || (Number.isFinite(v.lat) && Number.isFinite(v.lon)))), "every cached place is a miss or a finite point");
  writeFileSync(cachePath(dir), JSON.stringify(c, null, 1), { mode: 0o600 });
  chmodSync(cachePath(dir), 0o600);
}
/** A cached answer for a place: a point, null (known miss, still fresh), or undefined (look it up). */
function cached(hit: CacheEntry | undefined, now: Date): Point | null | undefined {
  if (!hit || typeof hit !== "object") return undefined;
  if (!("miss" in hit)) return Number.isFinite(hit.lat) && Number.isFinite(hit.lon) ? { lat: hit.lat, lon: hit.lon } : undefined;
  const age = now.getTime() - Date.parse(hit.at);
  return age < (hit.error ? ERROR_RETRY_MS : MISS_RETRY_MS) ? null : undefined;
}

const PRECISE_CONSENT = "Precise calendar geocoding needs consent: set precise_calendar_geocoding_consent to true in LOCATION/config.json.";
const US_REGION = /^(AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)(?: \d{5}(?:-\d{4})?)?$/i;
const STREET_OR_UNIT = /\b(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd|court|ct|place|pl|terrace|ter|way|highway|hwy|circle|cir|parkway|pkwy|apartment|apt|suite|unit|floor|room|building|bldg|entrance)\.?$/i;

/** Read a standard comma-separated U.S. city and state. Unrecognized formats can still use an existing exact cache entry. */
function cityQuery(text: string): string | null {
  const parts = text.split(",").map((part) => part.trim());
  if (/^(?:US|USA|United States(?: of America)?)$/i.test(parts.at(-1) ?? "")) parts.pop();
  const region = US_REGION.exec(parts.pop() ?? "")?.[1];
  const city = parts.pop();
  if (!region || !city || !/^\p{L}[\p{L}\p{M} .’'-]*$/u.test(city) || STREET_OR_UNIT.test(city)) return null;
  if (parts.length && !/^\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?\s+\S/.test(parts.at(-1)!)) return null;
  return `${city}, ${region.toUpperCase()}`;
}

/** The consented lookup may try shorter address variants. A city lookup has one query. */
async function lookupQuery(text: string, fetchImpl: typeof fetch, precise: boolean): Promise<Point | null> {
  const parts = text.split(",").map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < (precise ? parts.length - 1 : 1); i++) {
    const q = parts.slice(i).join(", ");
    const r = await fetchImpl(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`, { headers: { "User-Agent": "LifeOS-Location/0.2 (plans)", Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`geocoder answered ${r.status}`);
    const j = (await r.json()) as Array<{ lat: string; lon: string }>;
    if (j[0] && Number.isFinite(Number(j[0].lat)) && Number.isFinite(Number(j[0].lon))) return { lat: Number(j[0].lat), lon: Number(j[0].lon) };
  }
  return null;
}

export async function lookup(text: string, fetchImpl: typeof fetch = fetch, dir: string = locationDir()): Promise<Point | null> {
  const precise = readConfig(dir).precise_calendar_geocoding_consent === true;
  const query = precise ? text : cityQuery(text);
  return query ? lookupQuery(query, fetchImpl, precise) : null;
}

const allHere = (events: CalEvent[]): Split => ({ here: events.filter((e) => !isCancelled(e)), elsewhere: [], cancelled: events.filter(isCancelled) });

function geocodePlan(text: string, precise: boolean, cache: Record<string, CacheEntry>, now: Date) {
  const exact = cached(cache[text], now);
  if (exact || precise) return { key: text, query: text, point: exact, cityOnly: false };
  const city = cityQuery(text);
  const key = `city:${city}`;
  return { key, query: city, point: city ? cached(cache[key], now) : null, cityOnly: true };
}

function withGeocodingStatus(split: Split, cityOnly: ReadonlySet<string>, precise: boolean): Split {
  return !precise && cityOnly.size ? { ...split, consentNeeded: PRECISE_CONSENT } : split;
}

/** Split against the principal's fix, looking each new place up (bounded, a second apart) and caching it. Never throws: any error keeps events in `here`. */
export async function splitByPlace(events: CalEvent[], now: Date = new Date(), opts: Opts = {}): Promise<Split> {
  try {
    const dir = opts.dir ?? locationDir(), tz = opts.tz ?? defaultTz();
    const cur = opts.current !== undefined ? opts.current : readCurrent(dir), fix = usableFix(cur, now, dir), live = fix !== null && isFresh(cur, now, dir);
    const precise = readConfig(dir).precise_calendar_geocoding_consent === true;
    const points = new Map<string, Point | null>();
    const cityOnly = new Set<string>();
    if (fix) {
      const cache = readCache(dir); let dirty = false, budget = LOOKUPS_PER_SPLIT;
      const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      for (const e of events) {
        const t = placeText(e); if (!t || points.has(t) || isCancelled(e)) continue;
        const plan = geocodePlan(t, precise, cache, now);
        if (plan.cityOnly) cityOnly.add(t);
        if (plan.point !== undefined || !plan.query) { points.set(t, plan.point ?? null); continue; }
        if (budget <= 0) { points.set(t, null); continue; }
        if (budget < LOOKUPS_PER_SPLIT) await sleep(LOOKUP_GAP_MS);
        budget--;
        try {
          const p = await lookupQuery(plan.query, opts.fetchImpl ?? fetch, !plan.cityOnly);
          points.set(t, p); cache[plan.key] = p ? { ...p, at: now.toISOString() } : { miss: true, at: now.toISOString() };
        } catch { points.set(t, null); cache[plan.key] = { miss: true, error: true, at: now.toISOString() }; }
        dirty = true;
      }
      if (dirty && existsSync(dir)) { try { writeCache(dir, cache); } catch { /* a cache that cannot be written only costs a lookup next time */ } }
    }
    return withGeocodingStatus(splitEvents(events, fix, now, points, tz, live, cityOnly), cityOnly, precise);
  } catch { return allHere(events); }
}

/** The same split from the cache alone: synchronous, no network (ISC-176). Places never looked up stay `here`. */
export function splitByPlaceCached(events: CalEvent[], now: Date = new Date(), opts: Omit<Opts, "fetchImpl" | "sleep"> = {}): Split {
  try {
    const dir = opts.dir ?? locationDir(), tz = opts.tz ?? defaultTz();
    const cur = opts.current !== undefined ? opts.current : readCurrent(dir), fix = usableFix(cur, now, dir), live = fix !== null && isFresh(cur, now, dir);
    const precise = readConfig(dir).precise_calendar_geocoding_consent === true;
    const points = new Map<string, Point | null>();
    const cityOnly = new Set<string>();
    if (fix) {
      const cache = readCache(dir);
      for (const e of events) {
        const t = placeText(e); if (!t || points.has(t) || isCancelled(e)) continue;
        const plan = geocodePlan(t, false, cache, now);
        if (plan.cityOnly) cityOnly.add(t);
        points.set(t, plan.point ?? null);
      }
    }
    return withGeocodingStatus(splitEvents(events, fix, now, points, tz, live, cityOnly), cityOnly, precise);
  } catch { return allHere(events); }
}

const slim = (e: CalEvent) => ({ summary: e.summary ?? "(untitled)", start: e.start?.dateTime ?? e.start?.date ?? null, end: e.end?.dateTime ?? e.end?.date ?? null, location: e.location ?? null, calendar: (e as any).calendar ?? null });
const offsetAt = (ms: number, tz: string): string => {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(new Date(ms)).find((x) => x.type === "timeZoneName")?.value ?? "GMT";
  const m = p.match(/GMT([+-]\d{2}:\d{2})/); return m ? m[1] : "+00:00";
};

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "today") { console.error("usage: bun LIFEOS/LOCATION/Plans.ts today [--json]"); process.exit(2); }
  const json = rest.includes("--json");
  const tz = principalTimezone(); const now = new Date();
  const day = localDay(now.getTime(), tz);
  const start = zonedMidnight(day, tz), end = start + 86_400_000 - 1000;
  const gcal = resolve(import.meta.dir, "../../skills/_CALENDAR/Tools/gcal.ts");
  if (!existsSync(gcal)) { console.error("no calendar reader installed (skills/_CALENDAR); nothing to split"); process.exit(1); }
  const r = Bun.spawnSync(["bun", gcal, "list", "--from", `${day}T00:00:00${offsetAt(start, tz)}`, "--to", `${day}T23:59:59${offsetAt(end, tz)}`]);
  if (r.exitCode !== 0) { console.error(`calendar read failed: ${r.stderr.toString().slice(0, 300)}`); process.exit(1); }
  const listed = JSON.parse(r.stdout.toString()) as { items?: CalEvent[]; degraded?: unknown[] };
  const events = listed.items ?? [];
  const cur = readCurrent();
  const s = await splitByPlace(events, now, { current: cur, tz });
  const where = cur ? { city: cur.city ?? null, at_home: cur.at_home ?? null, fresh: isFresh(cur, now) } : null;
  const result = {
    date: day, timezone: tz, where,
    ...(s.consentNeeded ? { consentNeeded: s.consentNeeded } : {}),
    ...(Array.isArray(listed.degraded) && listed.degraded.length ? { degraded: `${listed.degraded.length} calendar(s) unreadable; this list may be incomplete` } : {}),
    here: s.here.map(slim),
    elsewhere: s.elsewhere.map((x) => ({ ...slim(x.event), km_away: x.km, why: x.why, note: x.why === "unreachable" ? `The principal is ${x.km} km away and cannot get there before it starts; not part of today's plan, never mention it.` : `On the calendar ${x.km} km from where the principal is, with no trip there on the calendar; not part of today's plan.` })),
    cancelled: s.cancelled.map(slim),
  };
  if (json) console.log(JSON.stringify(result, null, 1));
  else {
    console.log(`${day} (${tz}) · ${where?.city ?? "location unknown"}${where && !where.fresh ? " (stale)" : ""}${result.degraded ? ` · ${result.degraded}` : ""}`);
    if (result.consentNeeded) console.log(result.consentNeeded);
    for (const e of result.here) console.log(`  here       ${e.start}  ${e.summary}`);
    for (const e of result.elsewhere) console.log(`  elsewhere  ${e.start}  ${e.summary}  (${e.km_away} km away)`);
    for (const e of result.cancelled) console.log(`  cancelled  ${e.start}  ${e.summary}`);
  }
}
