/**
 * Hours — the Loop's fastest speed: standing conditions checked on every 15-minute tick
 * (Loop ISA ISC-17, 20, 21, 22, 31, 40; LoopSystem.md § Three speeds, § What must never happen).
 *
 * For each condition, each calendar event of its kind that starts inside the condition's own lead
 * window is one gap, keyed per occurrence (condition, event id, start). Each gap gets one move:
 *
 *   let-be "already moved"          a text for this occurrence was made inside its lead window (ISC-22)
 *   let-be "condition holds"        the sensor saw the signal inside the threat window, even if
 *                                   its latest read has since gone stale                       (ISC-21)
 *   text, form "claim"              the sensor is live AND watched the whole threat window
 *                                   (coverage starts at `since`, else at its last sighting)
 *                                   and saw nothing                                            (ISC-20)
 *   text, form "question"           anything less: missing, failed, stale, future-stamped, or
 *                                   too new to cover the window. It asks and claims nothing    (ISC-31)
 *   let-be "unreadable event start" a calendar row whose start does not parse; reported, and the
 *                                   rest of the tick goes on
 *
 * Every move carries its deadline (the event start) as an instant and as wall-clock time with the
 * offset of the principal's current zone; a start with no offset is read in that zone. An invalid
 * zone falls back to the home zone and the move says so. `deliverable()` drops a move once its
 * deadline has passed (ISC-40). Moves are proposals: this module sends nothing, and Vigil decides
 * delivery; the hand-off must pass every move through `deliverable()` at send time.
 *
 * Pure: the caller passes the clock, the situation and the move history in.
 *
 * @version 0.0.2.0
 */
import type { Condition } from "./Conditions";

export type CalendarEvent = { id: string; kind: string; start: string; title?: string };
export type Sensor = {
  /** The last read succeeded. */
  ok: boolean;
  /** When the sensor last read. */
  readAt?: string;
  /** A read older than this many minutes is stale. */
  freshMin: number;
  /** When the sensor started watching continuously; a claim needs this to cover the threat window. */
  since?: string;
  /** When the sensor last saw its signal (a meal, a drink). */
  lastSeen?: string;
};
export type Situation = {
  now: string;
  /** The principal's current zone, from the location service. */
  tz: string;
  /** The zone to fall back to when `tz` is missing or invalid. */
  homeTz?: string;
  events: CalendarEvent[];
  sensors: Record<string, Sensor>;
};
export type PastMove = { dedupKey: string; at: string };
export type HoursMove = {
  speed: "hours";
  kind: "text" | "let-be";
  conditionId: string;
  eventId: string;
  dedupKey: string;
  /** The event start as an instant (ISO, UTC); empty when the start was unreadable. */
  deadline: string;
  /** The same moment as wall-clock time in `tz`, with its offset: `2026-10-29T14:00+01:00`. */
  deadlineLocal: string;
  tz: string;
  tzFallback?: true;
  reason: string;
  form?: "claim" | "question";
  text?: string;
};

const MIN = 60_000;
const ms = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);

export function validZone(tz: string | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parts(t: number, tz: string): Record<string, number> {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t));
  return Object.fromEntries(p.filter((x) => x.type !== "literal").map((x) => [x.type, Number(x.value)]));
}

/** The zone's offset from UTC at instant `t`, in minutes. */
function offsetMin(t: number, tz: string): number {
  const p = parts(t, tz);
  return (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000) / MIN;
}

/** An ISO start; one with no `Z` or offset is wall-clock time in `tz`. NaN when it does not parse. */
export function instant(start: string, tz: string): number {
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(start)) return Date.parse(start);
  const guess = Date.parse(`${start}Z`);
  if (Number.isNaN(guess)) return NaN;
  const first = guess - offsetMin(guess, tz) * MIN;
  return guess - offsetMin(first, tz) * MIN;
}

export function clock(t: number | string, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t));
}

export function local(t: number, tz: string): string {
  const p = parts(t, tz);
  const o = offsetMin(t, tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  const sign = o < 0 ? "-" : "+";
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}${sign}${pad(Math.floor(Math.abs(o) / 60))}:${pad(Math.abs(o) % 60)}`;
}

/** A sensor whose last read succeeded inside its freshness window, and not from the future. */
export function live(s: Sensor | undefined, now: number): s is Sensor & { readAt: string } {
  if (!s || !s.ok) return false;
  const r = ms(s.readAt);
  return r <= now && now - r <= s.freshMin * MIN;
}

const span = (m: number) => (m % 60 === 0 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} minutes`);

// The words per signal. A signal with no entry gets a generic line that still names the time.
const ACTIONS: Record<string, { unseen: string; question: string; action: string }> = {
  meal: { unseen: "I haven't seen you eat", question: "If you haven't eaten recently, grab a protein bar or a Snickers now", action: "Grab a protein bar or a Snickers now" },
};

function words(c: Condition, start: number, tz: string, sensor: Sensor | undefined, form: "claim" | "question"): string {
  const at = `You're on at ${clock(start, tz)}.`;
  const a = ACTIONS[c.threat.signal];
  if (!a) return `${at} Check "${c.label}" before then.`;
  if (form === "question") return `${at} ${a.question} so you're sharp up there.`;
  const when = sensor?.lastSeen ? `since ${clock(sensor.lastSeen, tz)}` : `in the last ${span(c.threat.sinceMin)}`;
  return `${at} ${a.unseen} ${when}. ${a.action} so you're sharp up there.`;
}

export function evaluateHours(conditions: Condition[], s: Situation, history: PastMove[]): HoursMove[] {
  const now = ms(s.now);
  const zoneOk = validZone(s.tz);
  const tz = zoneOk ? s.tz : validZone(s.homeTz) ? s.homeTz : "UTC";
  const fallback = zoneOk ? {} : { tzFallback: true as const };
  const moves: HoursMove[] = [];
  const movedThisTick = new Set<string>();
  for (const c of conditions) {
    for (const e of s.events) {
      if (e.kind !== c.when.kind) continue;
      const start = instant(e.start, tz);
      if (Number.isNaN(start)) {
        moves.push({ speed: "hours", kind: "let-be", conditionId: c.id, eventId: e.id, dedupKey: `${c.id}:${e.id}:?`, deadline: "", deadlineLocal: "", tz, ...fallback, reason: "unreadable event start" });
        continue;
      }
      if (start <= now || start - now > c.leadMin * MIN) continue;
      const deadline = new Date(start).toISOString();
      const base = { speed: "hours" as const, conditionId: c.id, eventId: e.id, dedupKey: `${c.id}:${e.id}:${deadline}`, deadline, deadlineLocal: local(start, tz), tz, ...fallback };
      const windowOpen = start - c.leadMin * MIN;
      if (movedThisTick.has(base.dedupKey)) continue;
      movedThisTick.add(base.dedupKey);
      if (history.some((h) => h.dedupKey === base.dedupKey && ms(h.at) >= windowOpen)) {
        moves.push({ ...base, kind: "let-be", reason: "already moved" });
        continue;
      }
      const sensor = s.sensors[c.threat.signal];
      const threatOpen = now - c.threat.sinceMin * MIN;
      if (sensor?.lastSeen && ms(sensor.lastSeen) >= threatOpen && ms(sensor.lastSeen) <= now) {
        moves.push({ ...base, kind: "let-be", reason: "condition holds" });
        continue;
      }
      const coverage = ms(sensor?.since ?? sensor?.lastSeen);
      if (live(sensor, now) && coverage <= threatOpen) {
        moves.push({ ...base, kind: "text", form: "claim", reason: `no ${c.threat.signal} seen inside ${c.threat.sinceMin}m`, text: words(c, start, tz, sensor, "claim") });
        continue;
      }
      moves.push({ ...base, kind: "text", form: "question", reason: `${c.threat.signal} sensor cannot vouch for the window`, text: words(c, start, tz, sensor, "question") });
    }
  }
  return moves;
}

/** A move may go out only before its deadline; after it, or with no readable deadline, it is dropped. */
export function deliverable(m: Pick<HoursMove, "deadline">, now: string): boolean {
  return ms(now) < ms(m.deadline);
}
