/**
 * Staggered starts (ISA ISC-322, ISC-340): where in its period each scheduled run starts.
 *
 * Every recurring start is held after its due time by a fixed offset taken from the workflow's name, so workflows that
 * share a due time start apart. How far a start may move depends on whether its time means anything:
 * - Recurring work (an `interval`, or a cron that fires at least hourly) has no clock time worth keeping, so it spreads
 *   across its whole period, up to an hour. The hold ends before the next occurrence is due.
 * - A cron that fires less often than hourly was given a clock time by its author (a 07:00 brief), so it moves at most
 *   `SPREAD_MAX_MS`, and at most half its period.
 * - A `once` trigger never moves: a reminder for 09:00 means 09:00.
 *
 * Pure: the dispatcher holds starts with it and `workflow spread` reads real start minutes from it.
 */
import type { TimeTrigger } from "./clock.ts";
import { occurrencesBetween } from "./schedule.ts";

/** The most a clock-time cron's start is held after its due time. */
export const SPREAD_MAX_MS = 300_000;
/** Recurring work spreads across its period, up to this long. */
export const WIDE_SPREAD_MS = 3_600_000;
/** A recurring hold ends this far into the period at most, so a held run starts before its next occurrence is due. */
export const PERIOD_FRACTION = 0.9;

/**
 * A fixed fraction in [0, 1) from the workflow's name, so each workflow keeps its own place in the spread. FNV-1a, then
 * murmur3's final mix: plain FNV-1a puts names that differ only in their last letter (followup-a, followup-b) within
 * 0.4% of each other, a few seconds apart in an hour.
 */
export function nameFraction(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 2 ** 32;
}

/** The gap from the occurrence due at `at` to the next one; Infinity when none falls within an hour and a minute. */
export function periodAfter(trigger: TimeTrigger, at: Date): number {
  if (trigger.type === "interval") return trigger.minutes * 60_000;
  if (trigger.type === "once") return Infinity;
  // No cap: a capped read keeps the last occurrences in the window, not the first.
  const next = occurrencesBetween(trigger, at, new Date(at.getTime() + WIDE_SPREAD_MS + 60_000))[0];
  return next ? next.at.getTime() - at.getTime() : Infinity;
}

/** True when the trigger's starts carry no clock time worth keeping: an interval, or a cron firing at least hourly. */
export function spreadsWide(trigger: TimeTrigger, periodMs: number): boolean {
  return trigger.type === "interval" || (trigger.type === "schedule" && periodMs <= WIDE_SPREAD_MS);
}

/** The window an occurrence's start is spread across: a recurring trigger's period up to an hour, else a few minutes. */
export function spreadWindowMs(trigger: TimeTrigger, periodMs: number, spreadMs: number = SPREAD_MAX_MS): number {
  if (trigger.type === "once") return 0;
  if (spreadsWide(trigger, periodMs)) return Math.min(periodMs * PERIOD_FRACTION, WIDE_SPREAD_MS);
  return Math.min(spreadMs, periodMs / 2);
}

/**
 * The latest instant a held start of the occurrence due at `due` may begin, judged at `now`: the next occurrence due
 * after both, less the same headroom a normal hold keeps (the period's last tenth). A run handed over late (a cloud
 * lease re-offered after a dropped connection, a stalled pass) and held a full offset from now could otherwise still be
 * waiting when its next occurrence arrives, and a workflow with no queue drops that occurrence. Returns
 * Infinity when no next occurrence falls within an hour and a minute, beyond the range of a short hold.
 */
export function latestStartMs(trigger: TimeTrigger, due: number, now: number): number {
  if (trigger.type === "once") return Infinity;
  const period = periodAfter(trigger, new Date(due));
  if (!Number.isFinite(period)) return Infinity;
  // Whole minute, start excluded (as periodAfter reads it): the occurrence walk keeps any sub-minute remainder of `from`.
  const from = Math.floor(Math.max(due, now) / 60_000) * 60_000;
  const next = occurrencesBetween(trigger, new Date(from), new Date(from + WIDE_SPREAD_MS + 60_000))[0];
  if (!next) return Infinity;
  // period - floor(period * 0.9), not floor(period * (1 - 0.9)): 1 - 0.9 is 0.0999… in floating point.
  return next.at.getTime() - (period - Math.floor(period * PERIOD_FRACTION));
}

/** How long after the occurrence due at `at` the workflow's run starts. */
export function startOffsetMs(name: string, trigger: TimeTrigger, at: Date, spreadMs: number = SPREAD_MAX_MS): number {
  return Math.floor(nameFraction(name) * spreadWindowMs(trigger, periodAfter(trigger, at), spreadMs));
}
