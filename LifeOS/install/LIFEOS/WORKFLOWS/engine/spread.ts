/**
 * Schedule spread (ISA ISC-323..325): scheduled times must not run on top of each other. Every local workflow runs on this Mac, so a new time trigger is checked against the
 * start times of every other enabled local workflow over the coming week. ISC-322's dispatcher offset spreads starts
 * within a few minutes at run time; this keeps authors from piling work into the same few minutes in the first place.
 *
 * Pure apart from `zoneOf`, which reads where the principal is for a `timezone: principal` trigger.
 */
import type { DefinitionV2 } from "./format.ts";
import { isTimeTrigger, type TimeTrigger } from "./clock.ts";
import { occurrencesBetween, wallOf, zoneOf } from "./schedule.ts";
import { periodAfter, spreadsWide, startOffsetMs } from "./stagger.ts";

/** A start this close to another local workflow's start crowds it. */
export const CROWD_WINDOW_MIN = 5;
/** How far ahead starts are compared: a week covers weekly and weekday crons. */
export const SPREAD_DAYS = 7;
/**
 * A workflow starting more than this many times a day is background (a 5-minute poll, say): it would crowd every
 * minute, so it is neither checked nor counted as a neighbor. ISC-322's per-name offset keeps those apart.
 */
export const BACKGROUND_STARTS_PER_DAY = 24;

export interface Start { name: string; at: number }
export interface Collision { at: string; neighbors: { name: string; at: string }[] }
export interface Quiet { minute: number; hhmm: string; nearby: number }

export type SpreadDef = Pick<DefinitionV2, "name" | "runs_on" | "triggers"> & { enabled?: boolean };

export function timeTriggersOf(def: Pick<DefinitionV2, "triggers">): TimeTrigger[] {
  return def.triggers.filter(isTimeTrigger) as TimeTrigger[];
}

/**
 * Every start of the given time triggers in (from, from + days]. Recurring work is counted where the dispatcher really
 * starts it, its name's offset into the period (ISC-340); a clock-time cron stays at its author's minute, since its
 * hold of a few minutes is what this check measures crowding in.
 */
export function startsOf(name: string, triggers: TimeTrigger[], from: Date, days = SPREAD_DAYS): Start[] {
  const to = new Date(from.getTime() + days * 86_400_000);
  return triggers.flatMap((t) => occurrencesBetween(t, from, to).map((o) => {
    const at = o.at.getTime();
    if (t.type === "once") return { name, at };
    const period = periodAfter(t, o.at);
    return { name, at: spreadsWide(t, period) ? at + startOffsetMs(name, t, o.at) : at };
  }));
}

const isBackground = (starts: Start[], days: number) => starts.length > BACKGROUND_STARTS_PER_DAY * days;

/**
 * True when the triggers start more than BACKGROUND_STARTS_PER_DAY times in the next day. Read from one day, capped, so a
 * one-minute poll never has its week of 10,080 starts walked (validate read every definition in 7 s before this).
 */
function isBackgroundTriggers(triggers: TimeTrigger[], from: Date): boolean {
  const to = new Date(from.getTime() + 86_400_000);
  let n = 0;
  for (const t of triggers) {
    n += occurrencesBetween(t, from, to, BACKGROUND_STARTS_PER_DAY + 1).length;
    if (n > BACKGROUND_STARTS_PER_DAY) return true;
  }
  return false;
}

/** Starts of every other enabled local workflow, background polls left out, oldest first. */
export function neighborStarts(defs: SpreadDef[], exclude: string, from: Date, days = SPREAD_DAYS): Start[] {
  return defs
    .filter((d) => d.name !== exclude && d.runs_on === "local" && d.enabled !== false)
    .map((d) => ({ name: d.name, triggers: timeTriggersOf(d) }))
    .filter((d) => d.triggers.length > 0 && !isBackgroundTriggers(d.triggers, from))
    .map((d) => startsOf(d.name, d.triggers, from, days))
    .filter((starts) => starts.length > 0 && !isBackground(starts, days))
    .flat()
    .sort((a, b) => a.at - b.at);
}

/** Each start of `triggers` that has another local workflow starting within `windowMin` minutes of it. */
export function crowding(name: string, triggers: TimeTrigger[], defs: SpreadDef[], from = new Date(), windowMin = CROWD_WINDOW_MIN, days = SPREAD_DAYS): Collision[] {
  if (!triggers.length || isBackgroundTriggers(triggers, from)) return [];
  const own = startsOf(name, triggers, from, days);
  if (!own.length || isBackground(own, days)) return [];
  // Prune before walking a week of anyone else's cron: a workflow whose next day of starts has none near any of our
  // times of day cannot crowd us. One with no start in that day (a weekly cron) is walked in full; that is cheap.
  const others = neighborStarts(nearbyDefs(defs, name, own, from, windowMin), name, from, days);
  const w = windowMin * 60_000;
  const out: Collision[] = [];
  for (const s of own) {
    const near = others.filter((o) => Math.abs(o.at - s.at) <= w);
    if (near.length) out.push({ at: new Date(s.at).toISOString(), neighbors: near.map((o) => ({ name: o.name, at: new Date(o.at).toISOString() })) });
  }
  return out;
}

const utcMinute = (at: number) => Math.floor(at / 60_000) % 1440;

/**
 * The definitions that could start within `windowMin` of any of `own`'s times of day, judged from one day of their starts,
 * so nobody else's week of cron times is walked unless it might matter. A workflow with no start in that day (a weekly
 * cron) is kept; walking it is cheap. Background polls are left out, as in neighborStarts.
 */
export function nearbyDefs(defs: SpreadDef[], name: string, own: Start[], from: Date, windowMin: number): SpreadDef[] {
  const ownMinutes = new Set(own.map((s) => utcMinute(s.at)));
  const near = (m: number) => { for (let d = -windowMin; d <= windowMin; d++) if (ownMinutes.has((m + d + 1440) % 1440)) return true; return false; };
  const dayTo = new Date(from.getTime() + 86_400_000);
  return defs.filter((d) => {
    if (d.name === name || d.runs_on !== "local" || d.enabled === false) return false;
    const triggers = timeTriggersOf(d);
    if (!triggers.length) return false;
    const minutes: number[] = [];
    let perDay = 0;
    let spreads = false;
    for (const t of triggers) {
      // Recurring work starts at its name's offset, not its cron minute (ISC-340), so its times of day prove nothing: walk it.
      if (t.type === "interval") spreads = true;
      const read = timesOfDayUtc(t, from);
      if (t.type === "schedule" && (read?.perDay ?? 2) >= 2) spreads = true;
      if (read) { minutes.push(...read.minutes); perDay += read.perDay; }
      else {
        // A cron this reader cannot expand is sampled over a day instead, which is exact but slower.
        const day = occurrencesBetween(t, from, dayTo, BACKGROUND_STARTS_PER_DAY + 1).map((o) => utcMinute(o.at.getTime()));
        minutes.push(...day); perDay += day.length;
      }
      if (perDay > BACKGROUND_STARTS_PER_DAY) return false;
    }
    return spreads || minutes.length === 0 || minutes.some(near);
  });
}

/** Expand one cron field over [lo, hi]: `*`, `n`, `a-b`, `*\/n`, `a-b/n` and lists; null for anything else. */
export function cronField(field: string, lo: number, hi: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    let [a, b] = m[1] === "*" ? [lo, hi] : m[1].split("-").map(Number) as [number, number?];
    if (b === undefined) b = m[2] ? hi : a;
    if (step < 1 || a < lo || b > hi || a > b) return null;
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return [...out];
}

/**
 * The UTC minutes of day a time trigger starts at, read from the trigger itself without walking the calendar: a cron's
 * minute and hour fields (its day fields only choose days), an interval's multiples, a once trigger's instant, with how
 * many starts a day that is. Null when a cron uses syntax this reader does not expand.
 */
export function timesOfDayUtc(t: TimeTrigger, from: Date): { minutes: number[]; perDay: number } | null {
  if (t.type === "once") return { minutes: [utcMinute(Date.parse(t.at))], perDay: 1 };
  if (t.type === "interval") {
    if (t.minutes <= 0 || 1440 % t.minutes !== 0) return null;
    return { minutes: Array.from({ length: 1440 / t.minutes }, (_, k) => (k * t.minutes) % 1440), perDay: 1440 / t.minutes };
  }
  const [mf, hf] = t.cron.trim().split(/\s+/);
  const mins = cronField(mf ?? "", 0, 59), hours = cronField(hf ?? "", 0, 23);
  if (!mins || !hours) return null;
  // The zone's offset at both ends of the week, so a daylight-saving change inside it keeps both readings.
  const zone = zoneOf(t);
  const offsets = new Set([from.getTime(), from.getTime() + SPREAD_DAYS * 86_400_000].map((at) => Math.round((wallOf(at, zone) - at) / 900_000) * 15)); // offsets are whole quarter hours; the instant's seconds must not tip a minute
  return { minutes: [...offsets].flatMap((offset) => hours.flatMap((h) => mins.map((m) => (((h * 60 + m - offset) % 1440) + 1440) % 1440))), perDay: hours.length * mins.length };
}

/** Minute of day (0..1439) of an instant on the wall clock of `zone`. */
export function minuteOfDay(at: number, zone: string): number {
  const wall = new Date(wallOf(at, zone));
  return wall.getUTCHours() * 60 + wall.getUTCMinutes();
}

export const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** For each minute of day in `zone`, the starts within `windowMin` of it over the week (wrapping at midnight). */
export function loadByMinute(others: Start[], zone: string, windowMin = CROWD_WINDOW_MIN): number[] {
  const per = new Array<number>(1440).fill(0);
  for (const o of others) per[minuteOfDay(o.at, zone)]++;
  return per.map((_, m) => {
    let sum = 0;
    for (let d = -windowMin; d <= windowMin; d++) sum += per[(m + d + 1440) % 1440];
    return sum;
  });
}

/** The quietest minutes within 3 hours of `wanted` (minute of day), nearest first among equals. */
export function quietMinutes(others: Start[], zone: string, wanted: number, count = 3, windowMin = CROWD_WINDOW_MIN): Quiet[] {
  const load = loadByMinute(others, zone, windowMin);
  const dist = (m: number) => Math.min(Math.abs(m - wanted), 1440 - Math.abs(m - wanted));
  return load
    .map((nearby, minute) => ({ minute, nearby, hhmm: hhmm(minute) }))
    .filter((x) => dist(x.minute) <= 180)
    .sort((a, b) => a.nearby - b.nearby || dist(a.minute) - dist(b.minute))
    .slice(0, count);
}

/** The zone a workflow's minutes are read in: its first schedule trigger's, else UTC. */
export function zoneFor(triggers: TimeTrigger[]): string {
  const s = triggers.find((t) => t.type === "schedule") as Extract<TimeTrigger, { type: "schedule" }> | undefined;
  return s ? zoneOf(s) : "UTC";
}

/** One readable crowding report: the collisions (first few), the neighbors' names, and quiet minutes near the first start. */
export function crowdingReport(name: string, triggers: TimeTrigger[], defs: SpreadDef[], from = new Date()) {
  const collisions = crowding(name, triggers, defs, from);
  const zone = zoneFor(triggers);
  const own = startsOf(name, triggers, from);
  const wanted = own.length ? minuteOfDay(own[0].at, zone) : 0;
  // Quiet minutes are searched within 3 hours of the first start, from one day of the starts that could land there:
  // daily and hourly work repeats each day, and walking every hourly job's week cost a second per validate.
  const quiet = collisions.length ? quietMinutes(neighborStarts(nearbyDefs(defs, name, own.slice(0, 1), from, 180 + CROWD_WINDOW_MIN), name, from, 1), zone, wanted) : [];
  const names = [...new Set(collisions.flatMap((c) => c.neighbors.map((n) => n.name)))].sort();
  return { crowded: collisions.length > 0, zone, collisions, neighbors: names, quiet };
}
