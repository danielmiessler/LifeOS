/**
 * A workflow that keeps failing is held, not run forever (ISA F29: ISC-348, ISC-349).
 *
 * The streak is the one F28 already computes (`failureStreaks`, `streakIsAlarming` in vigil-emit.ts);
 * this file adds no second counter. It only narrows which runs count: runs of the definition as it is
 * now (a changed definition hash re-arms the workflow) and runs after the last `workflow resume <name>`.
 * A success ends the streak, so it re-arms too.
 *
 * While a workflow is held, a scheduled fire starts nothing and leaves a `skipped.jsonl` row with
 * reason `failing-streak`, except one probe per probe gap, so a held job that heals comes back on its
 * own. The first probe goes 5 minutes after the last failure and each failed probe doubles the gap, up to
 * an hour for a watch (a held monitor is a blind one) and six hours for anything else, so a short outage
 * (a frozen keychain, a dropped network) lifts within minutes while a job that is truly broken still runs
 * rarely (ISC-357). The gap comes from the streak itself: every failure past the alarm threshold is a
 * probe that failed, so no second counter is kept. A job that fires less often than its gap is never skipped.
 *
 * State lives beside the queue in the dispatcher's state directory:
 *   holds.json    written by the dispatcher under the queue lock: one entry per held workflow, which is
 *                 also the alert-once flag, so the Vigil event is raised once when the hold begins
 *   resumed.json  written by `workflow resume <name>`: the time from which its runs count again
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { ensureInside, writeFileAtomic, type LedgerRecord } from "./ledger.ts";
import { emitOnce, failureStreaks, isWatchWorkflow, STREAK_MIN_FAILURES, streakIsAlarming, type FailureStreak, type VigilEvent } from "./vigil-emit.ts";

/** The longest a held watch waits between probes. */
export const PROBE_INTERVAL_WATCH_MS = 60 * 60_000;
/** The longest any other held workflow waits between probes. */
export const PROBE_INTERVAL_MS = 6 * 60 * 60_000;
/** The first probe's wait after the last failure; each failed probe doubles it, up to the cap above (ISC-357). */
export const PROBE_FIRST_GAP_MS = 5 * 60_000;
export const SKIP_REASON = "failing-streak";

/** The cap on the probe gap for this workflow. */
export const probeIntervalMs = (workflow: string): number => (isWatchWorkflow(workflow) ? PROBE_INTERVAL_WATCH_MS : PROBE_INTERVAL_MS);
/** The wait before the next probe: 5 minutes, doubled for each failure past the alarm threshold (each one a failed probe), capped. */
export function probeGapMs(workflow: string, failures: number): number {
  invariant(Number.isFinite(failures) && failures >= 0, "A probe gap needs a failure count");
  const failedProbes = Math.min(30, Math.max(0, Math.floor(failures) - STREAK_MIN_FAILURES));
  return Math.min(probeIntervalMs(workflow), PROBE_FIRST_GAP_MS * 2 ** failedProbes);
}
/** "5 min", "40 min", "1h", "6h": how a gap reads in a list line or a text. */
export const gapLabel = (ms: number): string => (ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round((ms / 3_600_000) * 10) / 10}h`);

/** The fields of a ledger row the hold reads. */
export type RunBrief = Pick<LedgerRecord, "workflow" | "run_id" | "status" | "started_at"> & { definition_hash?: string; failure_reason?: string; error?: string };

export interface HoldEntry {
  held_since: string;
  /** The definition the hold was taken against; a different hash is a different definition. */
  definition_hash: string | null;
  failures: number;
  first_failure_at: string;
  last_probe_at?: string;
}

/** The dispatcher's state directory for a ledger, the one `defaultDeps` in dispatcher.ts uses. */
export const dispatcherStateDir = (ledger: string): string => join(dirname(ledger), "dispatcher");
export const holdsPath = (stateDir: string): string => join(stateDir, "holds.json");
export const resumedPath = (stateDir: string): string => join(stateDir, "resumed.json");

function readJsonRecord<T>(path: string): Record<string, T> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, T> : {};
  } catch {
    return {}; // a torn or hand-broken file holds nothing; the next decision rewrites it
  }
}

export const readHolds = (stateDir: string): Record<string, HoldEntry> => readJsonRecord<HoldEntry>(holdsPath(stateDir));
export const readResumed = (stateDir: string): Record<string, string> => readJsonRecord<string>(resumedPath(stateDir));

function writeRecord(stateDir: string, path: string, value: Record<string, unknown>, label: string): void {
  mkdirSync(stateDir, { recursive: true });
  ensureInside(stateDir, path, label);
  writeFileAtomic(path, `${JSON.stringify(value)}\n`);
}

function writeHolds(stateDir: string, holds: Record<string, HoldEntry>): void {
  for (const [name, h] of Object.entries(holds)) {
    invariant(name.length > 0 && Number.isFinite(Date.parse(h.held_since)) && Number.isFinite(Date.parse(h.first_failure_at)), `Hold for "${name}" needs its start times`);
    invariant(Number.isInteger(h.failures) && h.failures > 0, `Hold for "${name}" needs at least one failure`);
    invariant(h.last_probe_at === undefined || Number.isFinite(Date.parse(h.last_probe_at)), `Hold for "${name}" has a malformed probe time`);
  }
  writeRecord(stateDir, holdsPath(stateDir), holds, "Hold state");
}

/** `workflow resume <name>`: runs before now no longer count toward its streak, so a hold lifts at once. */
export function markResumed(stateDir: string, workflow: string, now: Date = new Date()): void {
  invariant(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(workflow), `"${workflow}" is not a workflow name`);
  invariant(Number.isFinite(now.getTime()), "A resume needs a time");
  const resumed = readResumed(stateDir);
  resumed[workflow] = now.toISOString();
  writeRecord(stateDir, resumedPath(stateDir), resumed, "Resume state");
}

/**
 * The alarming streak of one workflow, counting only runs of its current definition (when the hash is
 * known) started after its last resume; null when it is not failing enough to hold.
 */
export function alarmingStreak(runs: readonly RunBrief[], o: { workflow: string; hash?: string; resumedAt?: string; now: Date }): FailureStreak | null {
  const counted = runs.filter(r => r.workflow === o.workflow
    && (o.hash === undefined || !r.definition_hash || r.definition_hash === o.hash)
    && (o.resumedAt === undefined || r.started_at > o.resumedAt));
  const [streak] = failureStreaks(counted);
  return streak && streakIsAlarming(streak, o.now) ? streak : null;
}

/** The newest reason a failed run gave: its F29 failure reason, else its error. */
export function lastFailureReason(runs: readonly RunBrief[], workflow: string): string | null {
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i];
    if (r.workflow !== workflow || r.status === "succeeded" || r.status === "stopped" || (r.status as string) === "dropped") continue;
    return r.failure_reason ?? r.error ?? null;
  }
  return null;
}

/** The one event raised when a hold begins. Identifiers and counts only, never an error string (see vigil-emit.ts). */
export function heldEvent(workflow: string, h: HoldEntry, now: Date): VigilEvent {
  const gap = probeGapMs(workflow, h.failures);
  return {
    id: randomUUID(), source: "workflows", ts: now.toISOString(), kind: "infra", severity: "medium",
    title: `${workflow} held: failing streak`.slice(0, 140),
    summary: `${workflow} has failed ${h.failures} runs in a row since ${h.first_failure_at.slice(0, 16).replace("T", " ")} UTC, so the dispatcher stopped starting it. The next probe run goes through in ${gapLabel(gap)}, and each failed probe doubles the wait up to ${gapLabel(probeIntervalMs(workflow))}; a success, a definition change or \`bun LIFEOS/WORKFLOWS/workflow.ts resume ${workflow}\` lifts the hold. Why it fails: bun LIFEOS/WORKFLOWS/workflow.ts list`.slice(0, 1000),
    ref: null, url: null, privacy_class: "personal", dedup_key: `workflows:held:${workflow}:${h.held_since}`,
    meta: { key: `workflows:held:${workflow}`, workflow, failures: h.failures, held_since: h.held_since, first_failure_at: h.first_failure_at, probe_interval_ms: gap },
  };
}

export type HoldDecision =
  | { action: "run" }
  | { action: "probe"; streak: FailureStreak }
  | { action: "hold"; streak: FailureStreak; newlyHeld: boolean };

/**
 * Decides one scheduled fire. Pure: the caller applies `holds` (the next state) only when it acts.
 * Not alarming: run, and drop any hold (re-armed). Alarming with a probe due: run it as the probe.
 * Otherwise: hold, newly when no entry existed.
 */
export function decideHold(holds: Record<string, HoldEntry>, runs: readonly RunBrief[], o: { workflow: string; hash?: string; resumedAt?: string; now: Date }): { decision: HoldDecision; holds: Record<string, HoldEntry> } {
  const next = { ...holds };
  const streak = alarmingStreak(runs, o);
  // A hold taken against another definition, or before the last resume, is over: a new one starts fresh and alerts again.
  const held = holds[o.workflow];
  const entry = held && (o.hash === undefined || held.definition_hash === null || held.definition_hash === o.hash) && (o.resumedAt === undefined || held.held_since > o.resumedAt) ? held : undefined;
  if (!streak) {
    delete next[o.workflow];
    return { decision: { action: "run" }, holds: next };
  }
  const lastAttempt = Math.max(Date.parse(streak.last_at), entry?.last_probe_at ? Date.parse(entry.last_probe_at) : 0);
  if (o.now.getTime() - lastAttempt >= probeGapMs(o.workflow, streak.failures)) {
    if (entry) next[o.workflow] = { ...entry, failures: streak.failures, last_probe_at: o.now.toISOString() };
    return { decision: { action: "probe", streak }, holds: next };
  }
  next[o.workflow] = entry
    ? { ...entry, failures: streak.failures }
    : { held_since: o.now.toISOString(), definition_hash: o.hash ?? null, failures: streak.failures, first_failure_at: streak.first_at };
  return { decision: { action: "hold", streak, newlyHeld: !entry }, holds: next };
}

/**
 * The dispatcher's submit path for a scheduled fire: decides, records the skip and raises the one event.
 * Returns true when the fire must not start. Call it under the queue lock, which serializes holds.json.
 */
export function holdScheduledFire(o: { stateDir: string; scheduleDir: string; runs: readonly RunBrief[]; workflow: string; hash?: string; occurrenceKey: string; now: Date }): boolean {
  const before = readHolds(o.stateDir);
  const { decision, holds } = decideHold(before, o.runs, { workflow: o.workflow, hash: o.hash, resumedAt: readResumed(o.stateDir)[o.workflow], now: o.now });
  if (JSON.stringify(holds[o.workflow]) !== JSON.stringify(before[o.workflow])) writeHolds(o.stateDir, holds);
  if (decision.action !== "hold") return false;
  mkdirSync(o.scheduleDir, { recursive: true });
  appendFileSync(join(o.scheduleDir, "skipped.jsonl"), `${JSON.stringify({ schema: 1, workflow: o.workflow, trigger: "schedule", occurrence_key: o.occurrenceKey, at: o.now.toISOString(), reason: SKIP_REASON, failures: decision.streak.failures, recorded_at: o.now.toISOString() })}\n`);
  if (decision.newlyHeld) emitOnce(heldEvent(o.workflow, holds[o.workflow], o.now));
  return true;
}

/** What `workflow list` shows for a held workflow, or null: the hold must be on record and still alarming now. */
export function holdView(o: { stateDir: string; runs: readonly RunBrief[]; workflow: string; hash?: string; now: Date }): { since: string; failures: number; reason: string | null; probe_every_ms: number } | null {
  const entry = readHolds(o.stateDir)[o.workflow];
  if (!entry) return null;
  const streak = alarmingStreak(o.runs, { workflow: o.workflow, hash: o.hash, resumedAt: readResumed(o.stateDir)[o.workflow], now: o.now });
  if (!streak) return null;
  return { since: entry.held_since, failures: streak.failures, reason: lastFailureReason(o.runs, o.workflow), probe_every_ms: probeGapMs(o.workflow, streak.failures) };
}
