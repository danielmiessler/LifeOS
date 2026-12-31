#!/usr/bin/env bun
/**
 * The thin dispatcher (ISA F8; F27 ISC-312: the one Mac clock).
 *
 *   dispatcher.ts serve                  the one long-lived launchd job: every minute, fire each due time trigger,
 *                                        start `after:` and `event` workflows, start queued runs, beat
 *   dispatcher.ts fire <name>            evaluate one workflow's time triggers now (by hand; no plist wakes it)
 *   dispatcher.ts tick                   one pass of `after:` and `event` dispatch, drain the queue, beat
 *   dispatcher.ts event <name> [--input JSON] [--id ID]   record a named event for the next tick (idempotent by --id)
 *   dispatcher.ts heartbeat-check        raise a Vigil event when the dispatcher has gone quiet
 *
 * It starts a run only by spawning `bun workflow.ts run ...` as an argv, so it
 * never imports the runner. Every spawn sets LIFEOS_NOTIFICATION_CHANNEL=headless.
 * Nothing detaches: `tick` and `fire` await the children they started; `serve` keeps its children as tracked
 * promises inside its own long-lived process. A single launchd job avoids the scheduling and logging
 * overhead of starting a job for each workflow.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { loadDefinitionFile, type DefinitionV2, type TriggerV2 } from "./format.ts";
import { admit, dueMs, MAX_HOLD_MS, readMachine, type MachineState, type RunningWorkflow } from "./admission.ts";
import { handOffLocalLease, leasesPath, LOCAL_LEASE_ENV, pidAlive, readLiveLocalLeases, releaseLease, tryAcquireLocal, type LocalLease } from "../../FLEET/lib/leases.ts";
import { startSampler } from "../../TOOLS/MachinePressure.ts";
import { ClaimView, readLedger, readLedgerSlice, writeFileAtomic, type LedgerRecord } from "./ledger.ts";
import { isGloballyPaused } from "./pause.ts";
import { artifactsRoot, DEFINITION_SUFFIX, definitionsDir, ledgerPath, pathForName } from "./paths.ts";
import { activeKeysIn, appendDropped, ClaimSnapshotReader, decide, occurrenceId, readQueue, withQueueLock, writeQueue, type ClaimSnapshot, type Job, type JobTrigger } from "./queue.ts";
import {
  graceMinutes, HEADLESS_CHANNEL, isOnceConsumed, markOnceConsumed, occurrencesBetween, ON_TIME_MS, planCatchUp, readScheduleState, scheduleStateDir, setLastEvaluated, type TimeTrigger,
} from "./schedule.ts";
import { readStepValues } from "./store.ts";
import { runDeadlineMs } from "./deadline.ts";
import { latestStartMs, SPREAD_MAX_MS, startOffsetMs } from "./stagger.ts";
import { FALLBACK_AFTER_MS, LEASE_MAX, TICK_STALE_MS, configuredClock, readClockState, syncIfChanged, writeClockState, type ClockClient, type Outcome } from "./cloud-clock.ts";
import { rotateLedgerIfDue } from "./ledger-rotate.ts";
import { checkHeartbeat, clearRefusals, droppedEvent, emitFailureStreaks, emitOnce, emitRunEvent, noteRefusal, overLimitEvent, refusedEvent, waitedEvent, writeHeartbeat } from "./vigil-emit.ts";
import { closeDeadRuns } from "./workflow-ops.ts";
import { dispatcherStateDir, holdScheduledFire } from "./failing-hold.ts";
import { recordEvent } from "./events.ts";

export interface SpawnResult {
  code: number | null;
  stdout: string;
}

export interface DispatchDeps {
  ledger: string;
  defsDir: string;
  stateDir: string;
  now: () => Date;
  /** The workflow CLI the dispatcher spawns. */
  cli: string;
  bun: string;
  /** Extra environment for spawned runs; the channel is forced to headless after it. */
  env: Record<string, string>;
  spawn: (argv: string[], env: Record<string, string>, timeoutMs: number, onSpawn?: (pid: number) => void) => Promise<SpawnResult>;
  localLeasePath?: string;
  /** Jobs this process cleared to start and has not finished; they count as running. */
  inflight: Set<string>;
  /** serve: where the last pass stopped reading the ledger, so each pass parses only what was appended since. */
  ledgerOffset?: number;
  /** The cloud clock (ISC-318); absent, the dispatcher keeps its own clock as in wave 0. Only `serve` sets it. */
  clock?: ClockClient | null;
  /** ISC-322: the most a clock-time cron's start is held (recurring work spreads wider, ISC-340). Absent, nothing is held (fire, tick); `serve` sets SPREAD_MAX_MS. */
  spreadMs?: number;
  /** serve: the definitions the last pass loaded, which the held-start wakes between passes reuse. */
  defs?: Map<string, Loaded>;
  /** serve: when this process last scanned the ledger for failure streaks (ISC-598). */
  streakScannedAt?: number;
  /** ISC-610: reads the Mac's free memory and load, at most once per drain pass; absent, the real probe. */
  machine?: () => MachineState;
  /** ISC-609: how many ready jobs the last drain pass held for admission; a run that finishes drains again while this is above zero. */
  admissionHeld?: number;
  /** ISC-611: the waits already raised to Vigil by this process, so a long wait costs one outbox read, not one a minute. */
  waitNoted?: Set<string>;
}

/** How often a scheduling pass looks for failure streaks; a streak alerts once, so this only bounds how late it can be. */
export const STREAK_SCAN_MS = 5 * 60_000;

/**
 * ISC-326: a scheduled run never competes with interactive work. On macOS it starts under a utility QoS clamp and
 * nice 10, elsewhere under nice 10; both exec the run in place (same pid, so the timeout kill still lands) and every
 * child the run starts inherits them.
 */
export function belowInteractive(argv: string[], platform: NodeJS.Platform = process.platform, has: (p: string) => boolean = existsSync): string[] {
  const nice = has("/usr/bin/nice") ? ["/usr/bin/nice", "-n", "10"] : [];
  if (platform === "darwin" && has("/usr/sbin/taskpolicy")) return ["/usr/sbin/taskpolicy", "-c", "utility", ...nice, ...argv];
  return [...nice, ...argv];
}

/** After a run's time is up: how long its processes get to stop on SIGTERM before SIGKILL, and how long a pipe a survivor holds open is waited on after that. */
export const KILL_GRACE_MS = 5_000;

/** Every process below `root` in a parent-pid table, nearest first. */
export function descendantsOf(rows: ReadonlyArray<{ pid: number; ppid: number }>, root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r.pid]);
  const out: number[] = [];
  for (let i = -1; i < out.length; i++) for (const kid of kids.get(i < 0 ? root : out[i]!) ?? []) if (kid !== root && !out.includes(kid)) out.push(kid);
  return out;
}

function processTable(): Array<{ pid: number; ppid: number }> {
  const r = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore", timeout: 5_000 });
  if (r.exitCode !== 0) return [];
  return r.stdout.toString().split("\n").flatMap(line => {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    return Number.isInteger(pid) && Number.isInteger(ppid) ? [{ pid: pid!, ppid: ppid! }] : [];
  });
}

function signalAll(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}

/**
 * Runs `argv` and, once `timeoutMs` is up, stops the run's whole process tree, not only the CLI: the descendants are
 * noted before the parent is signalled (killing it would hand them to init), everything gets SIGTERM, anything still alive
 * after `graceMs` gets SIGKILL, and a pipe a survivor still holds is given up on after one more `graceMs` (issue 3167).
 */
export async function spawnWithDeadline(argv: string[], env: Record<string, string>, timeoutMs: number, graceMs: number = KILL_GRACE_MS, onSpawn?: (pid: number) => void): Promise<SpawnResult> {
  const proc = Bun.spawn(belowInteractive(argv), { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  try { onSpawn?.(proc.pid); }
  catch (error) {
    proc.kill("SIGKILL");
    await proc.exited;
    throw error;
  }
  let escalate: ReturnType<typeof setTimeout> | undefined;
  let giveUp: ((r: SpawnResult) => void) | undefined;
  const abandoned = new Promise<SpawnResult>(resolve => { giveUp = resolve; });
  const timer = setTimeout(() => {
    const tree = [proc.pid, ...descendantsOf(processTable(), proc.pid)];
    signalAll(tree, "SIGTERM");
    escalate = setTimeout(() => {
      signalAll(tree, "SIGKILL");
      setTimeout(() => giveUp?.({ code: null, stdout: "" }), graceMs);
    }, graceMs);
  }, timeoutMs);
  try {
    const drained = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(async ([stdout]) => ({ code: await proc.exited, stdout }));
    return await Promise.race([drained, abandoned]);
  } finally {
    clearTimeout(timer);
    clearTimeout(escalate);
  }
}

const defaultSpawn: DispatchDeps["spawn"] = (argv, env, timeoutMs, onSpawn) => spawnWithDeadline(argv, env, timeoutMs, KILL_GRACE_MS, onSpawn);

export function defaultDeps(overrides: Partial<DispatchDeps> = {}): DispatchDeps {
  const ledger = overrides.ledger ?? ledgerPath();
  return {
    ledger,
    defsDir: definitionsDir(),
    stateDir: dispatcherStateDir(ledger),
    now: () => new Date(),
    cli: join(import.meta.dir, "..", "workflow.ts"),
    bun: process.execPath,
    env: {},
    spawn: defaultSpawn,
    inflight: new Set<string>(),
    ...overrides,
  };
}

/** The environment every spawned run gets. The channel cannot be overridden (ISC-119). */
export function childEnv(deps: DispatchDeps): Record<string, string> {
  return {
    ...(process.env as Record<string, string>), ...deps.env,
    LIFEOS_WORKFLOWS_DIR: deps.defsDir, LIFEOS_WORKFLOWS_LEDGER: deps.ledger,
    LIFEOS_NOTIFICATION_CHANNEL: HEADLESS_CHANNEL,
  };
}

/** The exact argv a job spawns: the workflow CLI's `run`, never an import. */
export function runArgv(deps: DispatchDeps, job: Job): string[] {
  return [deps.bun, deps.cli, "run", job.workflow, "--json", "--trigger", job.trigger, "--occurrence", job.occurrence_key, ...(job.input !== undefined ? ["--input", JSON.stringify(job.input)] : [])];
}

/* ── Definitions ────────────────────────────────────────────────────────── */

export interface Loaded {
  def: DefinitionV2;
  path: string;
  /** sha256 of the definition file, as the runner writes it into `definition_hash` (ISC-348: an edit re-arms a hold). */
  hash?: string;
}

export function loadDefinitions(defsDir: string): Map<string, Loaded> {
  const out = new Map<string, Loaded>();
  if (!existsSync(defsDir)) return out;
  for (const file of readdirSync(defsDir).filter(f => f.endsWith(DEFINITION_SUFFIX))) {
    const path = join(defsDir, file);
    try {
      const { def, hash } = loadDefinitionFile(path);
      out.set(def.name, { def, path, hash });
    } catch {
      /* an invalid definition never dispatches; `workflow validate` reports it */
    }
  }
  return out;
}

const enabled = (t: { enabled?: boolean }) => t.enabled !== false;

/* ── Staggered starts (ISC-322) ─────────────────────────────────────────── */

// How far each start is held lives in stagger.ts (ISC-340), which `workflow spread` reads too.
export { SPREAD_MAX_MS, startOffsetMs };
/** Held starts that come due together (a pass that ran long, a hold that elapsed before its run was leased) start this far apart. */
export const START_GAP_MS = 1_000;
/** ISC-1399: a job the over-limit hold is holding is looked at again after this long, and counts its wait from then. */
export const OVER_RECHECK_MS = 60_000;

/**
 * When a scheduled run may start, or undefined to start it now. A `once` trigger is never held (a reminder for 09:00
 * means 09:00), and a catch-up is held from now rather than from its old due time.
 */
export function heldUntil(deps: DispatchDeps, name: string, trigger: TimeTrigger | undefined, occurrenceKey: string): string | undefined {
  if (!deps.spreadMs || !trigger || trigger.type === "once") return undefined;
  const due = Date.parse(occurrenceKey.slice(occurrenceKey.indexOf(":") + 1));
  if (!Number.isFinite(due)) return undefined;
  const now = deps.now().getTime();
  const base = now - due > ON_TIME_MS ? now : due;
  // Cap the hold so the job starts before its next occurrence.
  const held = Math.min(base + startOffsetMs(name, trigger, new Date(due), deps.spreadMs), Math.max(now, latestStartMs(trigger, due, now)));
  // Kept even when already past, so a start whose hold elapsed is still paced with the others that came due with it.
  return new Date(held).toISOString();
}

/** The earliest held start still in the future, if any. */
function nextHeldStart(deps: DispatchDeps, now: number): number | undefined {
  let next: number | undefined;
  for (const j of readQueue(deps.stateDir)) {
    const at = j.not_before ? Date.parse(j.not_before) : NaN;
    if (at > now && (next === undefined || at < next)) next = at;
  }
  return next;
}

/* ── Submit, drain ──────────────────────────────────────────────────────── */

const flightKey = (workflow: string, key: string) => `${workflow}\u0000${key}`;

/** Running occurrences of a workflow: live claims, jobs this process started, and jobs cleared to start. */
function activeCount(deps: DispatchDeps, workflow: string, claimed: Set<string>, queue: Job[]): number {
  const keys = new Set(claimed);
  for (const k of deps.inflight) {
    const [wf, key] = k.split("\u0000");
    if (wf === workflow) keys.add(key);
  }
  for (const j of queue) if (j.workflow === workflow && j.state === "ready") keys.add(j.occurrence_key);
  return keys.size;
}

export type SubmitResult = "start" | "queue" | "drop" | "duplicate" | "unknown-workflow" | "held";

/**
 * Decides one arriving occurrence against max_concurrent_runs and queue_size (ISC-26, ISC-124).
 * Claims and the ledger are parsed before the queue lock; under it each is
 * read once more, and only what changed since is opened or parsed.
 * A scheduled fire of a workflow on an alarming failure streak is held instead, unless a probe is due (ISC-348).
 */
export async function submit(deps: DispatchDeps, defs: Map<string, Loaded>, job: Omit<Job, "id" | "enqueued_at" | "state">, opts: { skipWhenFull?: string } = {}): Promise<SubmitResult> {
  const entry = defs.get(job.workflow);
  if (!entry || !enabled(entry.def)) return "unknown-workflow";
  const now = deps.now();
  const scheduled = job.trigger === "schedule";
  const reader = new ClaimSnapshotReader(deps.ledger, scheduled ? job.workflow : undefined);
  reader.read();
  return withQueueLock(deps.stateDir, () => {
    const queue = readQueue(deps.stateDir);
    const snapshot = reader.read();
    const claimed = activeKeysIn(snapshot, job.workflow, now);
    const known = queue.some(j => j.workflow === job.workflow && j.occurrence_key === job.occurrence_key)
      || deps.inflight.has(flightKey(job.workflow, job.occurrence_key))
      || snapshot.finished.has(occurrenceId(job.workflow, job.occurrence_key))
      || claimed.has(job.occurrence_key);
    if (known) return "duplicate";
    if (scheduled && holdScheduledFire({ stateDir: deps.stateDir, scheduleDir: scheduleStateDir(deps.ledger), runs: snapshot.runs, workflow: job.workflow, hash: entry.hash, occurrenceKey: job.occurrence_key, now })) return "held";
    const capacity = (q: Job[]) => decide({
      running: activeCount(deps, job.workflow, claimed, q),
      queued: q.filter(j => j.workflow === job.workflow && j.state === "waiting").length,
      max_concurrent_runs: entry.def.max_concurrent_runs,
      queue_size: entry.def.queue_size,
    });
    const skipRow = (key: string, reason: "coalesced_while_held" | "replaced_by_on_demand" = "coalesced_while_held") => {
      const dir = scheduleStateDir(deps.ledger);
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "skipped.jsonl"), `${JSON.stringify({ schema: 1, workflow: job.workflow, trigger: "schedule", occurrence_key: key, at: now.toISOString(), reason, recorded_at: now.toISOString() })}\n`);
    };
    const heldByLimit = queue.filter(j => j.workflow === job.workflow && j.over_limit_since !== undefined);
    const onDemand = !scheduled || job.occurrence_key.startsWith("once:");
    // ISC-1403, ISC-1398: while one run of this workflow waits for the Mac, a later scheduled occurrence folds into it,
    // whatever the workflow's capacity, so a long hold never stacks duplicates; that one run still runs on recovery.
    if (!onDemand && heldByLimit.length) { skipRow(job.occurrence_key); return "drop"; }
    let decision = capacity(queue);
    // ISC-1405: an on-demand run of a workflow whose scheduled run the limit is holding. A one-shot with no input is that
    // same run, earlier, so it takes the held run's place (running both would repeat its side effects); an event or
    // follow-on run carries input of its own, so it starts beside the held run, which is never evicted for it.
    let queueNow = queue;
    if (onDemand && heldByLimit.length) {
      const without = queue.filter(j => !heldByLimit.includes(j));
      const same = job.occurrence_key.startsWith("once:") && job.input === undefined && heldByLimit.every(j => j.input === undefined);
      if (same) {
        for (const j of heldByLimit) skipRow(j.occurrence_key, "replaced_by_on_demand");
        queueNow = without;
        decision = capacity(without);
      } else if (decision === "drop") decision = capacity(without);
    }
    if (decision === "drop" && opts.skipWhenFull) {
      // A missed_run: skip schedule whose previous run is still going: the per-workflow timers never started an overlapping
      // run either (launchd does not), so this is the recorded skip it always was, not a dropped run with an alert.
      mkdirSync(opts.skipWhenFull, { recursive: true });
      appendFileSync(join(opts.skipWhenFull, "skipped.jsonl"), `${JSON.stringify({ schema: 1, workflow: job.workflow, trigger: "schedule", occurrence_key: job.occurrence_key, at: now.toISOString(), reason: "still_running", recorded_at: now.toISOString() })}\n`);
      return "drop";
    }
    if (decision === "drop") {
      appendDropped(deps.ledger, { workflow: job.workflow, occurrence_key: job.occurrence_key, trigger: job.trigger, data_class: entry.def.data_class, runs_on: entry.def.runs_on, at: now, reason: "max_concurrent_runs full and queue at queue_size" });
      emitOnce(droppedEvent(job.workflow, job.occurrence_key, entry.def.alert, job.trigger, now));
      return "drop";
    }
    writeQueue(deps.stateDir, [...queueNow, { ...job, id: randomUUID(), enqueued_at: now.toISOString(), state: decision === "start" ? "ready" : "waiting" }]);
    return decision;
  });
}

function parseReport(stdout: string): { run_id?: string; refused?: string; error?: string } {
  const text = stdout.trim();
  for (const candidate of [text, text.split("\n").filter(Boolean).pop() ?? ""]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* try the next shape */
    }
  }
  return {};
}

/** Starts one cleared job by spawning the CLI, then emits its single Vigil event once the ledger line exists (ISC-141, 143). */
async function runJob(deps: DispatchDeps, defs: Map<string, Loaded>, job: Job, lease: LocalLease | undefined, leasePath: string): Promise<void> {
  const entry = defs.get(job.workflow)!;
  // The run's own budget, the same one the runner holds its claim to; a fixed 30 min killed longer runs before their ledger line (ISC-321).
  const timeout = runDeadlineMs(entry.def) + 60_000;
  let before: number;
  let result: SpawnResult;
  try {
    before = statSync(deps.ledger, { throwIfNoEntry: false })?.size ?? 0;
    const env = childEnv(deps);
    if (lease) env[LOCAL_LEASE_ENV] = lease.id;
    else delete env[LOCAL_LEASE_ENV];
    result = await deps.spawn(runArgv(deps, job), env, timeout, lease ? pid => handOffLocalLease(lease, pid, leasePath) : undefined);
  } finally {
    deps.inflight.delete(flightKey(job.workflow, job.occurrence_key));
    if (lease) {
      try { releaseLease(lease.id, leasePath); }
      catch (e) { console.error(`dispatcher: release of ${job.workflow}'s local lease failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }
  const report = parseReport(result.stdout);
  const mine = (r: LedgerRecord) => r.workflow === job.workflow && r.occurrence_key === job.occurrence_key && r.status !== ("dropped" as string);
  const record = readLedgerSlice(deps.ledger, before).records.find(mine) ?? readLedger(deps.ledger).records.find(mine);
  const now = deps.now();
  if (record) {
    // Record successful runs in the ledger and store. The outbox only needs events that Vigil routes (ISC-141).
    if (record.status !== "succeeded") emitRunEvent(record, entry.def.alert, job.trigger, now);
    clearRefusals(job.workflow);
  } else if (report.refused !== "duplicate-occurrence") {
    const reason = report.refused ?? `exit ${result.code}, no ledger line`;
    emitOnce(refusedEvent(job.workflow, job.occurrence_key, reason, entry.def.alert, job.trigger, now));
    // Refusals leave no ledger row, so the failure streak never counts them; a workflow that keeps being refused texts once (discussion 3186).
    noteRefusal(job.workflow, reason, now);
  }
}

const workflowLeaseItem = (key: string): string => `workflow:${key}`;

/** The workflow of every run going on the Mac: the ones this process started and every live claim, a hand-started run or one that outlived a dispatcher restart included. */
function runningWorkflows(deps: DispatchDeps, defs: Map<string, Loaded>, now: Date): RunningWorkflow[] {
  const out: RunningWorkflow[] = [];
  for (const k of deps.inflight) out.push({ workflow: k.split("\x00")[0], leaseItem: workflowLeaseItem(k) });
  for (const claim of new ClaimView(deps.ledger).read()) {
    const key = flightKey(claim.workflow, claim.occurrence_key);
    if (deps.inflight.has(key)) continue;
    if (defs.get(claim.workflow)?.def.resource === "heavy" && claim.pid !== undefined && !pidAlive(claim.pid)) continue;
    const deadline = claim.deadline_at ? Date.parse(claim.deadline_at) : Date.parse(claim.at) + 30 * 60_000;
    if (Number.isFinite(deadline) && deadline > now.getTime()) out.push({ workflow: claim.workflow, leaseItem: workflowLeaseItem(key) });
  }
  return out;
}

/** Promotes waiting jobs into free slots, admits ready jobs by kind of work (ISC-609), starts them concurrently, and repeats until nothing more can start. */
export async function drain(deps: DispatchDeps, defs: Map<string, Loaded>, opts: { wait?: boolean } = {}): Promise<number> {
  // ISC-123: while the fleet is paused nothing starts; queued jobs stay queued until `workflow resume --all`.
  if (isGloballyPaused(deps.ledger)) return 0;
  const leasePath = deps.localLeasePath ?? leasesPath();
  let started = 0;
  for (;;) {
    // Parse the claims outside the lock only when a waiting job will need them; a lock-free queue read is a hint, never a decision.
    const reader = new ClaimSnapshotReader(deps.ledger);
    if (readQueue(deps.stateDir).some(j => j.state === "waiting")) reader.read();
    const batch = await withQueueLock(deps.stateDir, () => {
      const queue = readQueue(deps.stateDir);
      const now = deps.now();
      let snapshot: ClaimSnapshot | undefined;
      const claimedBy = new Map<string, Set<string>>();
      for (const job of queue) {
        if (job.state !== "waiting") continue;
        const entry = defs.get(job.workflow);
        // ISC-123 analog (issue 3582): a per-workflow pause is a pause — a job whose definition has enabled: false stays queued, like the global pause leaves it.
        if (!entry || !enabled(entry.def)) continue;
        snapshot ??= reader.read();
        if (!claimedBy.has(job.workflow)) claimedBy.set(job.workflow, activeKeysIn(snapshot, job.workflow, now));
        if (activeCount(deps, job.workflow, claimedBy.get(job.workflow)!, queue) < entry.def.max_concurrent_runs) job.state = "ready";
      }
      const held = (j: Job) => j.not_before !== undefined && Date.parse(j.not_before) > now.getTime();
      let ready = queue.filter(j => j.state === "ready" && defs.has(j.workflow) && !held(j)
        // Issue 3582: a job already ready when its workflow gets paused must not start either.
        && enabled(defs.get(j.workflow)!.def));
      // ISC-609..612: a job the Mac cannot take yet stays in the queue as ready, unchanged, and the next pass asks again.
      let overdue: ReturnType<typeof admit>["overdue"] = [];
      let over: ReturnType<typeof admit>["over"] = null;
      const released: Job[] = [];
      const localLeases = new Map<Job, LocalLease>();
      let runningHeavy: string[] = [];
      if (ready.length) {
        const asked = ready;
        const running = runningWorkflows(deps, defs, now);
        runningHeavy = running.filter(r => defs.get(r.workflow)?.def.resource === "heavy").map(r => r.leaseItem);
        const heavyLeases = ready.some(j => defs.get(j.workflow)?.def.resource === "heavy") ? readLiveLocalLeases(leasePath) : undefined;
        const admission = admit({
          ready, running, heavyLeases, now: now.getTime(),
          policy: workflow => {
            const d = defs.get(workflow)?.def;
            return d ? { resource: d.resource, alert: d.alert, underLoad: d.under_load, missedRun: d.triggers.some(t => enabled(t) && (t.type === "schedule" || t.type === "interval") && t.missed_run === "once") ? "once" : "skip" } : undefined;
          },
          machine: deps.machine ?? readMachine,
        });
        ready = admission.start;
        overdue = admission.overdue;
        over = admission.over;
        deps.admissionHeld = admission.held.length;
        // ISC-1398/1399: a job the limit holds is marked with when that began and looked at again in a minute, so its
        // wait is counted from its release and recovery raises no wait alarm; a job no longer held loses the mark.
        const overHeld = new Set(admission.held.filter(h => h.reason === "over").map(h => h.job));
        for (const j of asked) {
          if (overHeld.has(j)) { j.over_limit_since ??= now.toISOString(); j.not_before = new Date(now.getTime() + OVER_RECHECK_MS).toISOString(); }
          else if (j.over_limit_since !== undefined) { delete j.over_limit_since; released.push(j); }
        }
      } else deps.admissionHeld = 0;
      // ISC-322: of the held starts now due, only the earliest starts; the rest move a gap apart and stay queued on disk.
      const due = ready.filter(j => j.not_before !== undefined).sort((a, b) => Date.parse(a.not_before!) - Date.parse(b.not_before!));
      due.slice(1).forEach((j, i) => { j.not_before = new Date(now.getTime() + (i + 1) * START_GAP_MS).toISOString(); });
      if (due.length > 1) ready = ready.filter(j => j.not_before === undefined || j === due[0]);
      // ISC-1404: released runs a full kind still holds come due after the ones starting, a gap apart, so this loop cannot start them together.
      released.filter(j => !due.includes(j)).forEach((j, i) => { j.not_before = new Date(now.getTime() + (Math.max(1, due.length) + i) * START_GAP_MS).toISOString(); });
      try {
        // Admission uses a snapshot. Fleet or another dispatcher may have taken the slot since that read.
        ready = ready.filter(j => {
          if (defs.get(j.workflow)?.def.resource !== "heavy") return true;
          const lease = tryAcquireLocal(workflowLeaseItem(flightKey(j.workflow, j.occurrence_key)), process.pid, { path: leasePath, running: runningHeavy });
          if (lease) { localLeases.set(j, lease); return true; }
          deps.admissionHeld = (deps.admissionHeld ?? 0) + 1;
          const waited_ms = released.includes(j) ? 0 : Math.max(0, now.getTime() - dueMs(j, now.getTime()));
          overdue = overdue.filter(o => o.job !== j);
          if (waited_ms > MAX_HOLD_MS) overdue.push({ job: j, waited_ms, reason: "limit", starts: false });
          return false;
        });
        invariant(ready.every(j => j.state === "ready" && queue.includes(j)), "Only a ready job from the queue starts, and every job admission held stays queued");
        writeQueue(deps.stateDir, queue.filter(j => !ready.includes(j)));
      } catch (error) {
        for (const lease of localLeases.values()) releaseLease(lease.id, leasePath);
        throw error;
      }
      for (const j of ready) deps.inflight.add(flightKey(j.workflow, j.occurrence_key));
      return { ready, localLeases, overdue, over, waiting: queue.filter(j => j.over_limit_since !== undefined).length };
    });
    // ISC-1400: one Vigil event an hour while the limit holds scheduled runs; a failed notice never stops the pass.
    if (batch.over && batch.waiting) {
      try { emitOnce(overLimitEvent(batch.waiting, batch.over, deps.now())); }
      catch (e) { console.error(`dispatcher: over-limit event: ${e instanceof Error ? e.message : String(e)}`); }
    }
    // ISC-611: one Vigil event for each job that waited past its limit; a failed notice never stops the pass.
    for (const o of batch.overdue) {
      const noted = (deps.waitNoted ??= new Set<string>());
      const id = flightKey(o.job.workflow, o.job.occurrence_key);
      if (noted.has(id)) continue;
      try { emitOnce(waitedEvent(o.job.workflow, o.job.occurrence_key, o.waited_ms, o.reason, defs.get(o.job.workflow)?.def.resource ?? "light", o.job.trigger, deps.now())); noted.add(id); }
      catch (e) { console.error(`dispatcher: wait event for ${o.job.workflow}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    if (!batch.ready.length) return started;
    started += batch.ready.length;
    const runs = batch.ready.map(job => runJob(deps, defs, job, batch.localLeases.get(job), leasePath)
      .catch(e => console.error(`dispatcher: ${job.workflow} ${job.occurrence_key}: ${e instanceof Error ? e.message : String(e)}`))
      // serve: a freed slot is used at once, not at the next minute, while a ready job is being held for admission.
      .then(() => (opts.wait === false && deps.admissionHeld ? drain(deps, deps.defs ?? defs, { wait: false }).then(() => undefined, e => console.error(`dispatcher: drain after a finished run: ${e instanceof Error ? e.message : String(e)}`)) : undefined)));
    // serve: the runs stay tracked by deps.inflight until they finish; the next pass promotes waiting jobs into freed slots.
    if (opts.wait === false) continue;
    await Promise.all(runs);
  }
}

/* ── after: and event: dispatch (ISC-25) ────────────────────────────────── */

interface DispatcherState {
  seen: string[];
}

const statePathOf = (deps: DispatchDeps) => join(deps.stateDir, "cursor.json");
const SEEN_CAP = 5_000;

/** The upstream run's output as the downstream's typed input: the value its single terminal step stored, when the store keeps it. */
export function upstreamInput(deps: DispatchDeps, defs: Map<string, Loaded>, record: LedgerRecord): unknown {
  const upstream = defs.get(record.workflow)?.def;
  if (!upstream) return undefined;
  const needed = new Set(Object.values(upstream.steps).flatMap(s => s.needs));
  const terminal = Object.keys(upstream.steps).filter(id => !needed.has(id));
  if (terminal.length !== 1) return undefined;
  const value = readStepValues(artifactsRoot(deps.ledger), record.run_id, terminal[0])?.output;
  return value === null ? undefined : value;
}

const afterMatches = (t: Extract<TriggerV2, { type: "after" }>, status: string) => (t.status === "completed" ? status === "succeeded" || status === "failed" : t.status === status);

/** What became of one dispatched occurrence: submit's answer, or `refused` when a cloud lease named no local time trigger. */
export type DispatchResult = SubmitResult | "refused";

export interface TickSummary {
  dispatched: Array<{ workflow: string; occurrence_key: string; trigger: JobTrigger; result: DispatchResult }>;
  started: number;
  seeded: boolean;
  /** true when the global pause held this tick back. */
  paused?: boolean;
}

export async function tick(deps: DispatchDeps = defaultDeps(), opts: { schedules?: boolean; wait?: boolean } = {}): Promise<TickSummary> {
  mkdirSync(deps.stateDir, { recursive: true });
  const defs = loadDefinitions(deps.defsDir);
  deps.defs = defs;
  const dispatched: TickSummary["dispatched"] = [];
  const say = (where: string, e: unknown) => console.error(`dispatcher: ${where}: ${e instanceof Error ? e.message : String(e)}`);
  // ISC-123: a paused fleet starts nothing. The after: cursor and the event inbox are left untouched, so both are picked up on resume.
  if (isGloballyPaused(deps.ledger)) {
    // Paused still checks in with the cloud clock, so a pause never reads there as a dead Mac.
    if (opts.schedules && deps.clock) await deps.clock.lease(0).catch(e => say("clock heartbeat", e));
    writeHeartbeat(deps.now());
    return { dispatched, started: 0, seeded: false, paused: true };
  }

  // Running-work watch M5: the ledger's owner closes runs past their deadline whose runner died, so nothing reads them as
  // running and only a truly hung run (runner alive) is left for the watch to report. Once per scheduling pass.
  if (opts.schedules) {
    try { const dead = closeDeadRuns(deps.ledger, deps.now()); if (dead.closed.length) console.error(`dispatcher: closed ${dead.closed.length} dead run(s)`); for (const e of dead.errors) say("dead run", e); }
    catch (e) { say("dead runs", e); }
  }

  // ISC-598: a workflow that keeps failing raises its one streak text from here, so the text never rests on the cloud puller
  // job alone (a puller that is broken or held would silence every streak). Only runs of workflows that still have a
  // definition count, as in the puller; emitOnce and streaks-seen keep it to one event per streak whichever side raises it.
  if (opts.schedules && (deps.streakScannedAt === undefined || deps.now().getTime() - deps.streakScannedAt >= STREAK_SCAN_MS)) {
    deps.streakScannedAt = deps.now().getTime();
    try { emitFailureStreaks(readLedger(deps.ledger).records.filter(r => defs.has(r.workflow)), deps.now()); }
    catch (e) { say("failure streaks", e); }
  }

  // ERR-20261211-043958-e0c4: rows past the ledger's retention move to its archive, at most once a day (ledger-rotate.ts).
  // Every offset into the ledger moves down by the bytes removed, this pass's own read offset included.
  if (opts.schedules) {
    try {
      const rotated = rotateLedgerIfDue(deps.ledger, deps.now());
      if (rotated && rotated.shift > 0) {
        if (deps.ledgerOffset !== undefined) deps.ledgerOffset = deps.ledgerOffset >= rotated.shift ? deps.ledgerOffset - rotated.shift : undefined;
        console.error(`dispatcher: archived ${rotated.archivedRows} ledger row(s) to ${rotated.archive}${rotated.capped ? " (more next pass)" : ""}`);
      }
    } catch (e) { say("ledger rotation", e); }
  }

  // ISC-312: the one Mac clock, first in the pass so nothing earlier can starve it. Every enabled local workflow's time
  // triggers are evaluated with fire's catch-up rules; a cloud workflow is scheduled by its own runner, never here.
  if (opts.schedules) {
    // ISC-318/319: while the cloud clock answers it is the only clock; the Mac fires its own triggers only after
    // FALLBACK_AFTER_MS without an answer, starting from the last answer.
    const clock = deps.clock ? await cloudSchedules(deps, defs, dispatched, say) : { local: true, since: undefined };
    for (const [name, { def }] of clock.local ? defs : []) {
      if (def.runs_on !== "local" || !enabled(def) || !def.triggers.some(t => enabled(t) && (t.type === "schedule" || t.type === "interval" || t.type === "once"))) continue;
      try {
        const fired = await fireDue(name, defs, deps, { since: clock.since });
        for (const [i, key] of fired.ran.entries()) dispatched.push({ workflow: name, occurrence_key: key, trigger: "schedule", result: fired.results[i]! });
      } catch (e) {
        say(`schedule ${name}`, e);
      }
    }
    try {
      reportUnloadable(deps, defs);
    } catch (e) {
      say("definition check", e);
    }
  }

  let first = false;
  try {
    // Read the tail on the first pass and in tick mode. A running dispatcher reads only newly appended lines
    // to keep memory and parsing work bounded.
    const slice = readLedgerSlice(deps.ledger, deps.ledgerOffset);
    if (deps.ledgerOffset !== undefined || opts.schedules) deps.ledgerOffset = slice.end;
    const records = slice.records.filter(r => (r.status as string) !== "dropped");
    const path = statePathOf(deps);
    first = !existsSync(path);
    const seen = new Set<string>(first ? records.map(r => r.run_id) : (JSON.parse(readFileSync(path, "utf8")) as DispatcherState).seen);
    if (!first) {
      for (const record of records) {
        if (seen.has(record.run_id)) continue;
        seen.add(record.run_id);
        // One bad record is reported and passed, so it cannot stop the records after it or retry every minute.
        try {
          for (const { def } of defs.values()) {
            if (!enabled(def)) continue;
            for (const t of def.triggers) {
              if (t.type !== "after" || !enabled(t) || t.workflow !== record.workflow || !afterMatches(t, record.status)) continue;
              const job = { workflow: def.name, occurrence_key: `after:${record.workflow}:${record.run_id}`, trigger: "after" as const, input: upstreamInput(deps, defs, record) };
              dispatched.push({ workflow: def.name, occurrence_key: job.occurrence_key, trigger: "after", result: await submit(deps, defs, job) });
            }
          }
        } catch (e) {
          say(`after: ${record.workflow} ${record.run_id}`, e);
          try { emitOnce(refusedEvent(record.workflow, `after-dispatch:${record.run_id}`, `its after: links could not be dispatched (${e instanceof Error ? e.message : String(e)})`, "normal", "after", deps.now())); } catch { /* the log line above stands */ }
        }
      }
    }
    writeFileAtomic(path, `${JSON.stringify({ seen: [...seen].slice(-SEEN_CAP) } satisfies DispatcherState)}\n`);
  } catch (e) {
    say("after: dispatch", e);
  }

  const inbox = join(deps.stateDir, "events");
  if (existsSync(inbox)) {
    for (const file of readdirSync(inbox).filter(f => f.endsWith(".json")).sort()) {
      try {
        const from = join(inbox, file);
        let event: { id: string; name: string; input?: unknown };
        try {
          event = JSON.parse(readFileSync(from, "utf8"));
        } catch {
          continue;
        }
        for (const { def } of defs.values()) {
          if (!enabled(def)) continue;
          for (const t of def.triggers) {
            if (t.type !== "event" || !enabled(t) || t.name !== event.name) continue;
            const job = { workflow: def.name, occurrence_key: `event:${event.name}:${event.id}`, trigger: "event" as const, input: event.input };
            dispatched.push({ workflow: def.name, occurrence_key: job.occurrence_key, trigger: "event", result: await submit(deps, defs, job) });
          }
        }
        mkdirSync(join(inbox, "done"), { recursive: true });
        renameSync(from, join(inbox, "done", file));
      } catch (e) {
        say(`event ${file}`, e);
      }
    }
  }

  const started = await drain(deps, defs, { wait: opts.wait });
  // The beat comes after the pass, so a dispatcher whose passes keep failing goes stale instead of looking alive.
  writeHeartbeat(deps.now());
  return { dispatched, started, seeded: first };
}

const SUBMIT_OUTCOME: Record<DispatchResult, Outcome> = { start: "submitted", queue: "submitted", duplicate: "duplicate", drop: "skipped", held: "skipped", "unknown-workflow": "refused", refused: "refused" };

/* ── What a cloud lease may start ───────────────────────────────────────── */

/** The oldest occurrence a lease may start when its trigger sets no grace_minutes: the cloud clock's own MAX_WAIT_MS (clock/core.ts). */
export const LEASE_MAX_AGE_MS = 7 * 86_400_000;
const NOT_ENABLED = "not an enabled workflow on this Mac";
const TIME_KINDS: ReadonlySet<string> = new Set(["schedule", "interval", "once"]);

export type LeaseMatch = { ok: true; workflow: string; key: string; due: Date; triggers: TimeTrigger[] } | { ok: false; reason: string };

/**
 * The cloud clock is a clock, never an authority: a run it leases may start only when this Mac's own definition
 * schedules that exact occurrence. The workflow must be enabled and local, and the occurrence key must be one an
 * enabled time trigger of it yields under the same clock math the cloud runs (engine/clock.ts), so the match is exact:
 * `once:<at>` names the trigger's own `at`, and a schedule or interval key is the canonical instant that trigger
 * produces. Returns every trigger that yields it; the caller checks the instant's age with `onTimeTrigger`.
 */
export function leasedRunMatch(defs: Map<string, Loaded>, run: { workflow?: unknown; occurrence_key?: unknown }): LeaseMatch {
  const { workflow, occurrence_key: key } = run;
  if (typeof workflow !== "string" || typeof key !== "string") return { ok: false, reason: "the lease names no workflow or occurrence" };
  const def = defs.get(workflow)?.def;
  if (!def || !enabled(def)) return { ok: false, reason: NOT_ENABLED };
  if (def.runs_on !== "local") return { ok: false, reason: `runs_on is ${def.runs_on}, not local` };
  const colon = key.indexOf(":");
  const kind = colon > 0 ? key.slice(0, colon) : "";
  const at = key.slice(colon + 1);
  const due = Date.parse(at);
  const noMatch = { ok: false as const, reason: `no enabled time trigger of ${workflow} on this Mac produces ${key}` };
  if (!TIME_KINDS.has(kind) || !Number.isFinite(due)) return noMatch;
  const triggers = def.triggers.filter((t): t is TimeTrigger => enabled(t) && t.type === kind).filter(t =>
    t.type === "once" ? t.at === at : occurrencesBetween(t, new Date(due - 1), new Date(due)).some(o => o.key === key));
  return triggers.length ? { ok: true, workflow, key, due: new Date(due), triggers } : noMatch;
}

/**
 * The matched trigger whose window still holds the occurrence, or why none does: never more than ON_TIME_MS ahead of
 * this Mac's clock (the skew the dispatcher already calls on time), and never older than the trigger's grace_minutes,
 * or LEASE_MAX_AGE_MS when it sets none. The cloud's own catch-up rules decided the rest before it queued the run.
 */
export function onTimeTrigger(match: Extract<LeaseMatch, { ok: true }>, now: Date): { ok: true; trigger: TimeTrigger } | { ok: false; reason: string } {
  const age = now.getTime() - match.due.getTime();
  if (age < -ON_TIME_MS) return { ok: false, reason: `${match.key} is not due until ${match.due.toISOString()}` };
  const limit = (t: TimeTrigger) => Math.min(LEASE_MAX_AGE_MS, (graceMinutes(t) ?? Infinity) * 60_000);
  const trigger = match.triggers.find(t => age <= limit(t));
  if (trigger) return { ok: true, trigger };
  const graced = match.triggers.some(t => graceMinutes(t) !== undefined && graceMinutes(t)! * 60_000 < LEASE_MAX_AGE_MS);
  return { ok: false, reason: `${match.key} is ${Math.round(age / 60_000)} minutes old, past ${graced ? "its trigger's grace_minutes" : "the 7-day limit"}` };
}

/**
 * One pass against the cloud clock: sync the schedule set when it changed, lease what the cloud queued, hand each run to
 * the local queue and report the outcome. Returns `local: true` (with the floor to start from) only when the cloud has
 * not answered for FALLBACK_AFTER_MS. A leased run that no enabled local time trigger produced is refused, reported to
 * the cloud and raised to Vigil, and never reaches the queue.
 */
async function cloudSchedules(deps: DispatchDeps, defs: Map<string, Loaded>, dispatched: TickSummary["dispatched"], say: (where: string, e: unknown) => void): Promise<{ local: boolean; since?: Date }> {
  const client = deps.clock!;
  const now = deps.now();
  const state = readClockState(deps.stateDir);
  try {
    const dir = scheduleStateDir(deps.ledger);
    await syncIfChanged(client, [...defs.values()].map(l => l.def), state, now, {
      since: name => readScheduleState(dir, name).last_evaluated,
      keep: unloadableNames(deps, defs),
    });
    const { runs, last_tick } = await client.lease(LEASE_MAX);
    for (const run of runs) {
      if (!run || typeof run !== "object") {
        say("clock lease", new Error("a leased row is not an object; skipped"));
        continue;
      }
      // Checked before anything reads state by the run's name: only a loaded definition's name reaches a path.
      const match = leasedRunMatch(defs, run);
      let result: DispatchResult;
      let refusal: string | undefined;
      try {
        if (!match.ok) {
          result = match.reason === NOT_ENABLED ? "unknown-workflow" : "refused";
          refusal = match.reason;
        } else {
          // The Mac is the authority on which once triggers already ran: the cloud cannot know what this Mac fired before it
          // was connected, and the ledger's duplicate check reads only its recent tail.
          const onceAt = match.key.startsWith("once:") ? match.key.slice("once:".length) : undefined;
          const timely = onceAt !== undefined && isOnceConsumed(dir, match.workflow, onceAt) ? undefined : onTimeTrigger(match, now);
          if (!timely) {
            result = "duplicate";
          } else if (!timely.ok) {
            result = "refused";
            refusal = timely.reason;
          } else {
            const trigger = timely.trigger;
            result = await submit(deps, defs, { workflow: match.workflow, occurrence_key: match.key, trigger: "schedule", not_before: heldUntil(deps, match.workflow, trigger, match.key) }, trigger.missed_run === "once" ? {} : { skipWhenFull: dir });
            if (onceAt !== undefined) {
              invariant(trigger.type === "once" && trigger.at === onceAt, `${match.workflow}: only a once trigger this Mac defines is consumed (${onceAt})`);
              // Consumed once submitted, so a later fallback cannot fire it again.
              markOnceConsumed(dir, match.workflow, onceAt);
            }
          }
        }
      } catch (e) {
        say(`clock run ${run.id}`, e);
        continue; // the lease lapses and the cloud offers it again
      }
      const workflow = String(run.workflow).slice(0, 200), key = String(run.occurrence_key).slice(0, 200);
      if (result === "refused") {
        say(`clock run ${run.id}`, new Error(`refused ${workflow} ${key}: ${refusal}`));
        // A loaded definition's own name and alert when the lease names one; a malformed lease is the dispatcher's to report.
        const known = typeof run.workflow === "string" ? defs.get(run.workflow)?.def : undefined;
        try {
          emitOnce(refusedEvent(known?.name ?? "workflows-dispatcher", `clock:${key}`, `the cloud clock leased ${workflow} ${key}, and ${refusal}`, known?.alert ?? "normal", "schedule", now));
        } catch { /* the log line above stands */ }
      }
      dispatched.push({ workflow, occurrence_key: key, trigger: "schedule", result });
      // One failed report must not strand the runs after it; an unreported lease lapses and comes back as a duplicate.
      try {
        await client.complete(run.id, SUBMIT_OUTCOME[result], refusal ?? result);
      } catch (e) {
        say(`clock complete ${run.id}`, e);
      }
    }
    // A clock that answers but whose cron has stopped is no clock: count it as no answer, so the fallback can take over.
    if (!last_tick || now.getTime() - Date.parse(last_tick) > TICK_STALE_MS) throw new Error(`the cloud clock answers but last ticked ${last_tick ?? "never"}`);
    const recovered = state.fallback_since !== undefined;
    writeClockState(deps.stateDir, { ...state, last_ok: now.toISOString(), fallback_since: undefined });
    if (recovered) console.error("dispatcher: the cloud clock answered again; the Mac clock stands down");
    return { local: false };
  } catch (e) {
    say("cloud clock", e);
    const lastOk = state.last_ok ? new Date(state.last_ok) : undefined;
    if (lastOk && now.getTime() - lastOk.getTime() < FALLBACK_AFTER_MS) return { local: false };
    if (!state.fallback_since) {
      writeClockState(deps.stateDir, { ...state, fallback_since: now.toISOString() });
      try { emitOnce(refusedEvent("workflows-dispatcher", `clock-fallback:${now.toISOString().slice(0, 13)}`, "the cloud clock has not answered for 10 minutes; the Mac is running its own clock until it does", "high", "schedule", now)); } catch { /* the log line stands */ }
    }
    return { local: true, since: lastOk };
  }
}

/** Definition files present but not loadable this pass, by name. */
function unloadableNames(deps: DispatchDeps, defs: Map<string, Loaded>): string[] {
  if (!existsSync(deps.defsDir)) return [];
  const loaded = new Set([...defs.values()].map(l => l.path));
  return readdirSync(deps.defsDir).filter(f => f.endsWith(DEFINITION_SUFFIX) && !loaded.has(join(deps.defsDir, f))).map(f => f.slice(0, -DEFINITION_SUFFIX.length));
}

/** A definition file that does not load is never scheduled; it gets one refused event an hour instead of silence. */
function reportUnloadable(deps: DispatchDeps, defs: Map<string, Loaded>): void {
  if (!existsSync(deps.defsDir)) return;
  const loaded = new Set([...defs.values()].map(l => l.path));
  const now = deps.now();
  for (const file of readdirSync(deps.defsDir).filter(f => f.endsWith(DEFINITION_SUFFIX))) {
    if (loaded.has(join(deps.defsDir, file))) continue;
    const name = file.slice(0, -DEFINITION_SUFFIX.length);
    emitOnce(refusedEvent(name, `load:${now.toISOString().slice(0, 13)}`, "its definition does not load, so nothing schedules it; run workflow validate", "normal", "schedule", now));
  }
}

/** Newest modification time among the engine sources this process imported. */
function engineMtime(): number {
  let newest = 0;
  for (const f of readdirSync(import.meta.dir)) if (f.endsWith(".ts") && !f.endsWith(".test.ts")) newest = Math.max(newest, statSync(join(import.meta.dir, f)).mtimeMs);
  // The machine sampler this job runs lives outside engine/ (Vigil ISA F33); a change to it restarts the job too.
  try { newest = Math.max(newest, statSync(join(import.meta.dir, "..", "..", "TOOLS", "MachinePressure.ts")).mtimeMs); } catch { /* absent in a test copy */ }
  return newest;
}

/**
 * The one long-lived Workflows job on the Mac (ISC-312). Each pass runs just after a minute boundary, so a cron minute
 * fires on time; between passes it wakes for each held start (ISC-322); a pass that throws is logged and the loop goes on. When the engine source changes it returns, and
 * launchd (KeepAlive) starts the new code; runs in flight survive, since the plist sets AbandonProcessGroup.
 */
export async function serve(deps: DispatchDeps = defaultDeps(), opts: { passes?: number; sleep?: (ms: number) => Promise<void>; codeVersion?: () => number } = {}): Promise<number> {
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const version = opts.codeVersion ?? engineMtime;
  const startedWith = version();
  // Vigil ISA F33 (ISC-1439): this long-lived job also writes the one machine reading every consumer reads. Tests pass
  // opts.passes and never start it.
  const stopSampler = opts.passes === undefined ? startSampler() : () => {};
  let passes = 0;
  try {
  for (;;) {
    try {
      await tick(deps, { schedules: true, wait: false });
    } catch (e) {
      console.error(`dispatcher: pass failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
    passes++;
    if (opts.passes !== undefined && passes >= opts.passes) return passes;
    if (version() !== startedWith) {
      console.error("dispatcher: engine source changed; exiting so launchd starts the new code");
      return passes;
    }
    const after = deps.now().getTime();
    const nextPass = after + 60_000 - (after % 60_000) + 1_000;
    for (;;) {
      const now = deps.now().getTime();
      const wake = Math.min(nextPass, nextHeldStart(deps, now) ?? Infinity);
      await sleep(Math.max(0, wake - now));
      if (wake >= nextPass) break;
      try {
        await drain(deps, deps.defs ?? loadDefinitions(deps.defsDir), { wait: false });
      } catch (e) {
        console.error(`dispatcher: held start failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  } finally { stopSampler(); }
}


/**
 * Records a named event for the next tick to dispatch (ISC-71's door).
 *
 * With an `id` the call is idempotent by that id (Replay migration design Lane G): the event is written
 * once, and a second call with the same id, waiting in the inbox or already dispatched into `done/`,
 * writes nothing and returns the id. Vigil hands off with id = the answered row id, so a re-run tick
 * cannot start a second run. Without an id a fresh UUID is used, as before. The legacy call shape
 * `emitEvent(name, input, deps)` still works.
 */
export function emitEvent(name: string, input: unknown, idOrDeps?: string | DispatchDeps, maybeDeps?: DispatchDeps): string {
  const given = typeof idOrDeps === "string" ? idOrDeps : undefined;
  const deps = (typeof idOrDeps === "object" && idOrDeps ? idOrDeps : maybeDeps) ?? defaultDeps();
  return recordEvent(deps.stateDir, name, input, { ...(given !== undefined ? { id: given } : {}), now: deps.now() }).id;
}

/* ── The scheduled entrypoint (ISC-27, 116, 117) ────────────────────────── */

export interface FireSummary {
  workflow: string;
  ran: string[];
  skipped: Array<{ key: string; reason: string }>;
  results: SubmitResult[];
}

export async function fire(name: string, deps: DispatchDeps = defaultDeps()): Promise<FireSummary> {
  const defs = loadDefinitions(deps.defsDir);
  const summary = await fireDue(name, defs, deps);
  await drain(deps, defs);
  return summary;
}

/** Evaluates one workflow's time triggers against now and submits the occurrence due, without starting it (ISC-27, 116, 117). */
export async function fireDue(name: string, defs: Map<string, Loaded>, deps: DispatchDeps, opts: { since?: Date } = {}): Promise<FireSummary> {
  const now = deps.now();
  const summary: FireSummary = { workflow: name, ran: [], skipped: [], results: [] };
  const entry = defs.get(name);
  if (!entry || !enabled(entry.def)) {
    // A plist for a workflow that is gone or paused still gets its one Vigil line.
    emitOnce(refusedEvent(name, `fire:${now.toISOString().slice(0, 13)}`, entry ? "workflow disabled" : "definition not found", entry?.def.alert ?? "normal", "schedule", now));
    return summary;
  }
  // ISC-123: paused means paused. Nothing is submitted, no once trigger is consumed and last_evaluated does not move, so catch-up (bounded by grace_minutes) sees the missed slots on resume.
  if (isGloballyPaused(deps.ledger)) {
    emitOnce(refusedEvent(name, `fire:paused:${now.toISOString().slice(0, 13)}`, "fleet paused", entry.def.alert, "schedule", now));
    summary.skipped.push({ key: `fire:${now.toISOString()}`, reason: "paused" });
    return summary;
  }
  const dir = scheduleStateDir(deps.ledger);
  const state = readScheduleState(dir, name);
  // A fallback after the cloud clock went quiet starts from the cloud's last answer: the cloud ran everything before it.
  const recorded = state.last_evaluated ? new Date(state.last_evaluated) : undefined;
  const floor = opts.since && (!recorded || opts.since > recorded) ? opts.since : recorded;
  const since = floor ?? new Date(now.getTime() - 300_000);
  let moved = false;
  for (const t of entry.def.triggers) {
    if (!enabled(t) || (t.type !== "schedule" && t.type !== "interval" && t.type !== "once")) continue;
    const trigger: TimeTrigger = t;
    if (t.type === "once" && isOnceConsumed(dir, name, t.at)) continue;
    const occurrences = occurrencesBetween(trigger, t.type === "once" ? new Date(0) : since, now);
    if (!occurrences.length) continue;
    moved = true;
    // Only a recorded previous wake proves the cadence; the 5-minute default window is not one (ISC-27, interval cadence).
    const plan = planCatchUp(trigger, occurrences, now, floor);
    for (const s of plan.skipped) {
      summary.skipped.push({ key: s.key, reason: s.reason });
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "skipped.jsonl"), `${JSON.stringify({ schema: 1, workflow: name, trigger: t.type, occurrence_key: s.key, at: s.at, reason: s.reason, recorded_at: now.toISOString() })}\n`);
    }
    // A once trigger is consumed the moment it is decided, before anything runs, so a crash cannot fire it twice.
    if (t.type === "once") markOnceConsumed(dir, name, t.at);
    if (!plan.run) continue;
    summary.ran.push(plan.run.key);
    summary.results.push(await submit(deps, defs, { workflow: name, occurrence_key: plan.run.key, trigger: "schedule", not_before: heldUntil(deps, name, trigger, plan.run.key) }, trigger.missed_run === "once" ? {} : { skipWhenFull: dir }));
    moved = true;
  }
  // Write the cursor after deciding an occurrence or once an hour. With no occurrence in between, the
  // next pass reaches the same result from the older cursor.
  if (moved || !state.last_evaluated || now.getTime() - Date.parse(state.last_evaluated) >= 3_600_000) setLastEvaluated(dir, name, now);
  return summary;
}

/* ── CLI ────────────────────────────────────────────────────────────────── */

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const out = (value: unknown) => console.log(JSON.stringify(value));
  switch (command) {
    case "fire": {
      if (!rest[0]) throw new Error("usage: dispatcher.ts fire <workflow-name>");
      out(await fire(rest[0]));
      return 0;
    }
    case "tick":
      out(await tick());
      return 0;
    case "serve":
      await serve(defaultDeps({ clock: configuredClock(), spreadMs: SPREAD_MAX_MS }));
      return 0;
    case "event": {
      if (!rest[0]) throw new Error("usage: dispatcher.ts event <name> [--input JSON] [--id ID]");
      const at = rest.indexOf("--input"), idAt = rest.indexOf("--id");
      out({ ok: true, id: emitEvent(rest[0], at >= 0 ? JSON.parse(rest[at + 1]) : undefined, idAt >= 0 ? rest[idAt + 1] : undefined) });
      return 0;
    }
    case "heartbeat-check": {
      const event = checkHeartbeat();
      out({ ok: event === null, raised: event?.dedup_key ?? null });
      return event === null ? 0 : 1;
    }
    default:
      console.error("usage: dispatcher.ts serve | fire <name> | tick | event <name> [--input JSON] | heartbeat-check");
      return 2;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
