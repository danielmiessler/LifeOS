/**
 * Admission by kind of work (ISA F32: ISC-609..612).
 *
 * The dispatcher starts a ready job only when the Mac can take it: at most 2 browser runs, 2 heavy runs and 10 light
 * runs at once across every workflow, and, while the Mac is busy, no scheduled heavy or browser run starts. A job that
 * is not admitted stays queued as "ready" and is looked at again on the next pass; it is never dropped for being held.
 * Name-hash staggering (stagger.ts) spreads start times but cannot see how heavy a run is or what else is running;
 * this can.
 *
 * Over its limit is a different state from busy (ISA F35: ISC-1395..1400), both read from the one shared machine reading
 * (Vigil ISA F33). While over, no scheduled run starts, a light one included, unless its workflow says `under_load: run`
 * or the run is a one-shot. Nothing forces a held run to start, and nothing drops one: a held run waits in the queue
 * until the Mac recovers, whatever its missed-run policy (ISC-1398), so a hold never becomes a lost run.
 *
 * `admit` is the pure decision. `readMachine` reads the shared snapshot that feeds it.
 */
import { invariant } from "../../TOOLS/Invariant.ts";
import type { Alert, Resource } from "./format.ts";
import type { Job } from "./queue.ts";
import { readPressure, type Pressure } from "../../TOOLS/MachinePressure.ts";
import type { LocalLease } from "../../FLEET/lib/leases.ts";

/** Runs of one kind allowed at once across the Mac (ISC-609). */
// Keep a second browser slot available so a long-running browser task does not block all other browser work.
export const RESOURCE_LIMITS: Readonly<Record<Resource, number>> = { browser: 2, heavy: 2, light: 10 };
/** A job held this long past its due time starts at the next chance whatever the load (ISC-611). */
export const MAX_HOLD_MS = 15 * 60_000;

/* ── The machine reading (ISC-610, ISC-1395; Vigil ISA F33) ─────────────── */

/**
 * The Mac as the one shared reading sees it: MachinePressure.ts, written every five seconds by the sampler this
 * dispatcher runs. Admission never reads load or memory itself, so it says what every other consumer says.
 */
export type MachineState = Pick<Pressure, "state" | "why"> & Partial<Pressure>;

/** The shared reading now; unknown when the sampler has not written in the last 20 seconds. */
export function readMachine(): MachineState {
  return readPressure();
}

/** Why the Mac is over its limit, or null when it is not (ISC-1395). An unknown reading is never over. */
export function overLimit(m: MachineState): "memory" | "cpu" | null {
  return m.state === "over" ? (m.why === "memory" ? "memory" : "cpu") : null;
}

/** Busy (ISC-610): busy or over by the shared reading, or no fresh reading at all, which never counts as room. */
export function isBusy(m: MachineState): boolean {
  return m.state !== "room";
}

/* ── The decision (ISC-609, 610, 611, 612) ──────────────────────────────── */

/** What admission needs to know of a workflow: its kind and its alert. */
export interface AdmissionPolicy {
  resource: Resource;
  alert: Alert;
  /** `run`: the workflow starts while the Mac is over its limit (ISC-1396). Absent means wait. */
  underLoad?: "run" | "wait";
  /** Kept for the definition's shape; a run the limit holds stays queued for the recovery either way (ISC-1398). */
  missedRun?: "skip" | "once";
}

export type HoldReason = "limit" | "busy" | "over";

export interface Held {
  job: Job;
  reason: HoldReason;
}

/** A job that waited past MAX_HOLD_MS and was blocked on this pass (it starts now unless its kind is full). */
export interface Overdue {
  job: Job;
  waited_ms: number;
  reason: Exclude<HoldReason, "over">;
  /** true when the job starts on this pass. */
  starts: boolean;
}

export interface AdmissionInput {
  /** Jobs cleared to start, oldest first by queue order; admission starts them oldest-due first. */
  ready: readonly Job[];
  /** The workflow of every run already going on the Mac, one entry per run. */
  running: readonly (string | RunningWorkflow)[];
  /** Live leases already validated by Fleet. A run with its own lease is counted once. */
  heavyLeases?: readonly Pick<LocalLease, "item">[];
  /** A workflow's kind and alert; undefined (a definition that is gone) counts as light and normal. */
  policy: (workflow: string) => AdmissionPolicy | undefined;
  /** The machine, read only if a job needs it and at most once. */
  machine: () => MachineState;
  now: number;
}

export interface RunningWorkflow { workflow: string; leaseItem: string }

export interface Admission {
  start: Job[];
  held: Held[];
  overdue: Overdue[];
  /** Why the Mac is over its limit, when that held a job on this pass. There is no dropped list: a hold never loses a run (ISC-1398). */
  over: "memory" | "cpu" | null;
}

/** When a job is due: its not_before, else when it was queued. A job with no readable time is due now. */
export function dueMs(job: Job, now: number): number {
  const t = Date.parse(job.not_before ?? job.enqueued_at);
  return Number.isFinite(t) ? t : now;
}

/**
 * Which ready jobs start now.
 *
 * - A kind never goes over its limit, counting the runs already going. A critical workflow skips the light limit only.
 * - While the Mac is busy a scheduled heavy or browser job waits; light, event and follow-on jobs and critical
 *   workflows do not.
 * - A job more than MAX_HOLD_MS past its due time skips the busy hold; its kind's limit still holds.
 * - While the Mac is over its limit a scheduled job waits whatever its kind, and no wait forces it to start. A workflow
 *   that says `under_load: run`, a critical one and a one-shot occurrence are essential and never wait for the limit
 *   or for the light limit. A held job stays held however long the limit lasts (ISC-1398).
 * - Held jobs are returned untouched, to stay queued as ready.
 */
export function admit(input: AdmissionInput): Admission {
  const { now } = input;
  invariant(Number.isFinite(now), "Admission needs a clock time");
  const leases = input.heavyLeases ?? [];
  const leased = new Set(leases.map(lease => lease.item));
  const counts: Record<Resource, number> = { light: 0, heavy: leases.length, browser: 0 };
  for (const run of input.running) {
    if (typeof run !== "string" && leased.has(run.leaseItem)) continue;
    const workflow = typeof run === "string" ? run : run.workflow;
    counts[input.policy(workflow)?.resource ?? "light"]++;
  }
  let machine: MachineState | undefined;
  const busy = () => isBusy((machine ??= input.machine()));
  const why = () => overLimit((machine ??= input.machine()));
  let over: Admission["over"] = null;

  const start: Job[] = [];
  const held: Held[] = [];
  const overdue: Overdue[] = [];
  // Array.prototype.sort is stable, so jobs due together keep their queue order.
  for (const job of [...input.ready].sort((a, b) => dueMs(a, now) - dueMs(b, now))) {
    const policy = input.policy(job.workflow) ?? { resource: "light" as const, alert: "normal" as const };
    const critical = policy.alert === "critical";
    // ISC-1399: a job the limit was holding counts its wait from its release, whatever the pass that releases it finds.
    const waited_ms = job.over_limit_since !== undefined ? 0 : Math.max(0, now - dueMs(job, now));
    const pastMax = waited_ms > MAX_HOLD_MS;
    // ISC-1396/1397: essential work never waits for the limit or the light limit.
    const essential = critical || policy.underLoad === "run" || job.occurrence_key.startsWith("once:");
    if (job.trigger === "schedule" && !essential && why()) {
      over = why();
      held.push({ job, reason: "over" });
      continue;
    }
    if (counts[policy.resource] >= RESOURCE_LIMITS[policy.resource] && !(essential && policy.resource === "light")) {
      held.push({ job, reason: "limit" });
      if (pastMax) overdue.push({ job, waited_ms, reason: "limit", starts: false });
      continue;
    }
    const heavyScheduled = policy.resource !== "light" && job.trigger === "schedule" && !essential;
    if (heavyScheduled && busy()) {
      if (!pastMax) {
        held.push({ job, reason: "busy" });
        continue;
      }
      overdue.push({ job, waited_ms, reason: "busy", starts: true });
    }
    counts[policy.resource]++;
    start.push(job);
  }
  invariant(start.length + held.length === input.ready.length, "Every ready job is started or held, never dropped");
  return { start, held, overdue, over };
}
