/**
 * Admission by kind of work (ISA F32: ISC-609..612).
 *
 * The dispatcher starts a ready job only when the Mac can take it: at most 2 browser runs, 2 heavy runs and 10 light
 * runs at once across every workflow, and, while the Mac is busy, no scheduled heavy or browser run starts. A job that
 * is not admitted stays queued as "ready" and is looked at again on the next pass; it is never dropped for being held.
 * Name-hash staggering (stagger.ts) spreads start times but cannot see how heavy a run is or what else is running;
 * this can.
 *
 * Over its limit is a different state from busy (ISA F35: ISC-1395..1400): fifteen minutes of load at twice the cores,
 * the kernel's memory pressure at warning or worse, or the memory compressor's segments at half their limit. Then no
 * scheduled run starts, a light one included, unless its workflow says `under_load: run` or the run is a one-shot.
 * Nothing forces a held run to start: a workflow that skips missed runs has its run skipped after MAX_HOLD_MS, and one
 * that catches up keeps its run queued until the Mac recovers.
 *
 * `admit` is the pure decision. `readMachine` is the probe that feeds it.
 */
import { availableParallelism, freemem, loadavg, platform, totalmem } from "node:os";
import { invariant } from "../../TOOLS/Invariant.ts";
import type { Alert, Resource } from "./format.ts";
import type { Job } from "./queue.ts";

/** Runs of one kind allowed at once across the Mac (ISC-609). */
// Keep a second browser slot available so a long-running browser task does not block all other browser work.
export const RESOURCE_LIMITS: Readonly<Record<Resource, number>> = { browser: 2, heavy: 2, light: 10 };
/** The Mac is busy under this much free memory, in percent (ISC-610). */
export const BUSY_FREE_MEMORY_PCT = 15;
/** The Mac is busy over this one-minute load per core (ISC-610). */
export const BUSY_LOAD_PER_CORE = 1.5;
/** A job held this long past its due time starts at the next chance whatever the load (ISC-611). */
export const MAX_HOLD_MS = 15 * 60_000;
/** Over the limit at this fifteen-minute load per core: the machine watch's own line for a sustained overload (ISC-1395). */
export const OVER_LOAD_PER_CORE = 2;
/** Over the limit at this share of the kernel's compressor segment limit, where the machine watch starts warning (ISC-1395). */
export const OVER_SEGMENTS = 0.5;
/** kern.memorystatus_vm_pressure_level at warning; 4 is critical (ISC-1395). */
export const PRESSURE_WARNING = 2;

/* ── The machine probe (ISC-610) ────────────────────────────────────────── */

export interface MachineState {
  /** Memory the system could hand out, 0 to 100. */
  freeMemoryPct: number;
  /** One-minute load average. */
  load1: number;
  cores: number;
  /** Fifteen-minute load average; absent when the probe did not read it. */
  load15?: number;
  /** The kernel's memory pressure level (1 normal, 2 warning, 4 critical); absent off macOS. */
  pressure?: number;
  /** Compressor segments in use as a share of the kernel's limit, 0 to 1; absent when the kernel does not say. */
  segments?: number;
}

/** What the kernel says about memory in one sysctl call. */
export interface KernelMemory { level?: number; pressure?: number; segments?: number }

/** What the probe reads, so a test can stand in for the Mac. */
export interface ProbeSources {
  platform: NodeJS.Platform;
  /** macOS kern.memorystatus_level, or undefined when it cannot be read. */
  memoryLevel: () => number | undefined;
  freemem: () => number;
  totalmem: () => number;
  load1: () => number;
  cores: () => number;
  load15?: () => number;
  /** macOS memory readings in one call; when it gives a level, memoryLevel is not asked. */
  kernel?: () => KernelMemory;
}

const KERNEL_NAMES = ["kern.memorystatus_level", "kern.memorystatus_vm_pressure_level", "vm.compressor.segment.total", "vm.compressor.segment.limit"];

/** The kernel's memory readings from sysctl's `name: value` lines. A name the kernel does not have is left out. */
export function parseKernelMemory(text: string): KernelMemory {
  const num = (name: string): number | undefined => {
    const v = text.split("\n").find(l => l.startsWith(`${name}:`))?.slice(name.length + 1).trim();
    return v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined;
  };
  const level = num(KERNEL_NAMES[0]!), pressure = num(KERNEL_NAMES[1]!), total = num(KERNEL_NAMES[2]!), limit = num(KERNEL_NAMES[3]!);
  return {
    ...(level !== undefined && level <= 100 ? { level } : {}),
    ...(pressure !== undefined ? { pressure } : {}),
    ...(total !== undefined && limit ? { segments: total / limit } : {}),
  };
}

function sysctlMemory(): KernelMemory {
  try {
    // sysctl exits 1 when one name is unknown and still prints the others, so the exit code decides nothing.
    const run = Bun.spawnSync(["/usr/sbin/sysctl", ...KERNEL_NAMES], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2_000 });
    return parseKernelMemory(run.stdout.toString());
  } catch {
    return {};
  }
}

const REAL_SOURCES: ProbeSources = { platform: platform(), memoryLevel: () => undefined, kernel: sysctlMemory, freemem, totalmem, load1: () => loadavg()[0] ?? 0, load15: () => loadavg()[2] ?? 0, cores: availableParallelism };

/**
 * Free memory, load and cores right now. macOS reports free memory as a percentage through sysctl, because os.freemem()
 * there counts only never-used pages and reads near zero on a healthy Mac; elsewhere it is os.freemem over os.totalmem.
 */
export function readMachine(src: ProbeSources = REAL_SOURCES): MachineState {
  const kernel = src.platform === "darwin" ? src.kernel?.() ?? {} : {};
  const level = src.platform === "darwin" ? kernel.level ?? src.memoryLevel() : undefined;
  const total = src.totalmem();
  const freeMemoryPct = level ?? (total > 0 ? (src.freemem() / total) * 100 : 100);
  return {
    freeMemoryPct, load1: src.load1(), cores: Math.max(1, src.cores()),
    ...(src.load15 ? { load15: src.load15() } : {}),
    ...(kernel.pressure !== undefined ? { pressure: kernel.pressure } : {}),
    ...(kernel.segments !== undefined ? { segments: kernel.segments } : {}),
  };
}

/** Why the Mac is over its limit, or null when it is not (ISC-1395). A reading the probe did not take decides nothing. */
export function overLimit(m: MachineState): "memory" | "load" | null {
  if ((m.pressure ?? 0) >= PRESSURE_WARNING || (m.segments ?? 0) >= OVER_SEGMENTS) return "memory";
  if ((m.load15 ?? 0) >= OVER_LOAD_PER_CORE * m.cores) return "load";
  return null;
}

/** Busy: free memory under 15 percent, or the one-minute load over 1.5 per core. */
export function isBusy(m: MachineState): boolean {
  return m.freeMemoryPct < BUSY_FREE_MEMORY_PCT || m.load1 > BUSY_LOAD_PER_CORE * m.cores;
}

/* ── The decision (ISC-609, 610, 611, 612) ──────────────────────────────── */

/** What admission needs to know of a workflow: its kind and its alert. */
export interface AdmissionPolicy {
  resource: Resource;
  alert: Alert;
  /** `run`: the workflow starts while the Mac is over its limit (ISC-1396). Absent means wait. */
  underLoad?: "run" | "wait";
  /** `once`: a held run stays queued for the recovery; otherwise it is skipped after MAX_HOLD_MS (ISC-1398). */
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
  running: readonly string[];
  /** A workflow's kind and alert; undefined (a definition that is gone) counts as light and normal. */
  policy: (workflow: string) => AdmissionPolicy | undefined;
  /** The machine, read only if a job needs it and at most once. */
  machine: () => MachineState;
  now: number;
}

export interface Admission {
  start: Job[];
  held: Held[];
  overdue: Overdue[];
  /** Skip-policy jobs the limit held past MAX_HOLD_MS: they leave the queue as skipped (ISC-1398). */
  dropped: Job[];
  /** Why the Mac is over its limit, when that held or dropped a job on this pass. */
  over: "memory" | "load" | null;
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
 *   or for the light limit. A skip-policy job held past MAX_HOLD_MS (counted from `over_limit_since`) is dropped.
 * - Held jobs are returned untouched, to stay queued as ready.
 */
export function admit(input: AdmissionInput): Admission {
  const { now } = input;
  invariant(Number.isFinite(now), "Admission needs a clock time");
  const counts: Record<Resource, number> = { light: 0, heavy: 0, browser: 0 };
  for (const workflow of input.running) counts[input.policy(workflow)?.resource ?? "light"]++;
  let machine: MachineState | undefined;
  const busy = () => isBusy((machine ??= input.machine()));
  const why = () => overLimit((machine ??= input.machine()));
  let over: Admission["over"] = null;

  const start: Job[] = [];
  const held: Held[] = [];
  const overdue: Overdue[] = [];
  const dropped: Job[] = [];
  // Array.prototype.sort is stable, so jobs due together keep their queue order.
  for (const job of [...input.ready].sort((a, b) => dueMs(a, now) - dueMs(b, now))) {
    const policy = input.policy(job.workflow) ?? { resource: "light" as const, alert: "normal" as const };
    const critical = policy.alert === "critical";
    const waited_ms = Math.max(0, now - dueMs(job, now));
    const pastMax = waited_ms > MAX_HOLD_MS;
    // ISC-1396/1397: essential work never waits for the limit or the light limit.
    const essential = critical || policy.underLoad === "run" || job.occurrence_key.startsWith("once:");
    if (job.trigger === "schedule" && !essential && why()) {
      over = why();
      const since = Date.parse(job.over_limit_since ?? "");
      if (policy.missedRun !== "once" && Number.isFinite(since) && now - since > MAX_HOLD_MS) dropped.push(job);
      else held.push({ job, reason: "over" });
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
  invariant(start.length + held.length + dropped.length === input.ready.length, "Every ready job is started, held or dropped");
  return { start, held, overdue, dropped, over };
}
