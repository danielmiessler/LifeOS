/**
 * The note a paused workflow carries: when it was paused and what ends the pause (Workflows ISA ISC-1391).
 *
 * A pause note records what needs to happen before an operator resumes the workflow. The note is
 * written by `workflow pause --until` and removed by `resume`; OpenLoops names every paused workflow that
 * is waiting on something in each session's digest until someone resumes or retires it (Work ISA ISC-1331).
 *
 * `until` reads four ways: a leading ISO time with its offset is an instant the pause runs to; a leading
 * YYYY-MM-DD followed by nothing, a space or punctuation (colon included) is a day the pause runs to, in the principal's
 * zone; a leading "by design" is a workflow that is off as shipped (never listed); anything else is a
 * condition, listed from the moment of the pause.
 */
import { dayKey } from "../../TOOLS/lib/Timezone.ts";

export interface PauseNote {
  /** ISO time the pause began, with its offset. */
  since: string;
  /** What ends the pause, in plain words: a ruling, a fix, a date or time, or "by design: ...". */
  until: string;
}

export type PauseEnd = { kind: "instant"; at: number } | { kind: "day"; day: string } | { kind: "by-design" } | { kind: "condition" };

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})/;
const BY_DESIGN = /^by design\b/i;

/** A real calendar day, not one Date.parse rolls over (2026-02-31 is March 3 to it). */
function realDay(y: string, m: string, d: string): boolean {
  const t = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return t.getUTCFullYear() === Number(y) && t.getUTCMonth() === Number(m) - 1 && t.getUTCDate() === Number(d);
}

/** Reads what ends a pause. A date-looking start that is not a real date or time is null, so it can be refused. */
export function pauseEnd(until: string): PauseEnd | null {
  const u = until.trim();
  if (BY_DESIGN.test(u)) return { kind: "by-design" };
  const iso = u.match(ISO_TIME);
  if (iso) {
    const rest = u.slice(iso[0].length);
    if (rest && !/^[\s,;:.)]/.test(rest)) return null;
    if (!realDay(iso[1]!, iso[2]!, iso[3]!)) return null;
    const at = Date.parse(iso[0]);
    return Number.isNaN(at) ? null : { kind: "instant", at };
  }
  const day = u.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (day) {
    const rest = u.slice(day[0].length);
    if (rest && !/^[\s,;:.)]/.test(rest)) return /^\d/.test(rest) || rest.startsWith("T") ? null : { kind: "condition" };
    return realDay(day[1]!, day[2]!, day[3]!) ? { kind: "day", day: day[0] } : null;
  }
  return { kind: "condition" };
}

/** Reads the `paused` block; returns the note, or the sentence that says what is wrong with it. */
export function readPauseNote(value: unknown, enabled: boolean | undefined): PauseNote | string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "Workflow paused must be an object with since and until.";
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) if (key !== "since" && key !== "until") return `Workflow paused has unknown key "${key}".`;
  if (typeof v.since !== "string") return "Workflow paused.since must be an ISO date and time with its offset.";
  const s = v.since.match(ISO_TIME);
  if (!s || s[0].length !== v.since.length || !realDay(s[1]!, s[2]!, s[3]!) || Number.isNaN(Date.parse(v.since))) return "Workflow paused.since must be an ISO date and time with its offset.";
  if (typeof v.until !== "string" || !v.until.trim()) return "Workflow paused.until must say what ends the pause.";
  if (pauseEnd(v.until) === null) return `Workflow paused.until starts like a date or time but is not a real one: "${v.until.trim().slice(0, 40)}".`;
  if (enabled !== false) return "Workflow paused is set only while enabled is false.";
  return { since: v.since, until: v.until.trim() };
}

/** Whether a pause should be named in the digest now: a condition always, a date or time once it arrives, "by design" never. */
export function pauseListed(note: PauseNote, now: number, zone?: string): boolean {
  const end = pauseEnd(note.until);
  if (!end || end.kind === "condition") return true;
  if (end.kind === "by-design") return false;
  if (end.kind === "instant") return now >= end.at;
  return (dayKey(now, zone) ?? "") >= end.day;
}

/** One line saying how `until` was read, so a typo in a date is seen at the moment of the pause. */
export function describeUntil(until: string): string {
  const end = pauseEnd(until);
  if (!end) return "not a real date or time";
  if (end.kind === "by-design") return "off by design: never listed as waiting";
  if (end.kind === "instant") return `quiet until ${new Date(end.at).toISOString()}, then named in every session's open loops until resumed`;
  if (end.kind === "day") return `quiet until ${end.day} in the principal's zone, then named in every session's open loops until resumed`;
  return "named in every session's open loops until resumed";
}
