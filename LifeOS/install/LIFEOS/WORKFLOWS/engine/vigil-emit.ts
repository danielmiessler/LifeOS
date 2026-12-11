/**
 * Vigil events for triggered runs (ISA F14: ISC-141, 142, 143) and the
 * dispatcher heartbeat (ISC-122).
 *
 * The dispatcher or the scheduled entrypoint calls this AFTER the run's ledger
 * line exists, so the event describes a finished run. One event per run
 * (idempotent on the run id), severity from the definition's `alert` when the
 * run failed, and only identifiers and short digests in the payload: never a
 * step input or output value, and never an error string, which can quote one.
 *
 * Titles and summaries are what reaches the principal's phone, so they are plain
 * words (PREFERENCES § Urgent notifications → Relay): the workflow said as words,
 * what happened, and when in his own clock. Run ids, alert levels and the command
 * that shows the workflow travel in meta, for the dashboard and the terminal.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { plainName } from "../../TOOLS/TextFormat.ts";
import { principalTimezone } from "../../TOOLS/lib/Timezone.ts";
import type { Alert } from "./format.ts";
import type { LedgerRecord } from "./ledger.ts";

/**
 * Vigil is a private subsystem that does not ship in the public release, so it is
 * loaded here only when present. Without it, events are built but never emitted
 * and the heartbeat is neither written nor checked. The event type mirrors
 * LIFEOS/VIGIL/Schema.ts VigilEvent so this file needs no Vigil types.
 */
export type VigilEvent = {
  id: string; source: string; ts: string;
  kind: "health" | "security" | "money" | "customer" | "news" | "life" | "ai" | "infra" | "notification" | "other";
  severity: "info" | "low" | "medium" | "high" | "critical";
  title: string; summary: string; ref: string | null; url: string | null;
  privacy_class: "public" | "personal" | "customer"; dedup_key: string;
  meta?: Record<string, string | number | boolean | null | Record<string, { read: boolean; age_minutes: number | null }>>;
};
type VigilApi = {
  emit: (event: VigilEvent) => VigilEvent;
  statePath: (...parts: string[]) => string;
  readJson: <T>(path: string, fallback: T) => T;
  writeJson: (path: string, value: unknown) => void;
};
const vigilEmitFile = join(import.meta.dir, "..", "..", "VIGIL", "Emit.ts");
const vigilStateFile = join(import.meta.dir, "..", "..", "VIGIL", "State.ts");
const vigil: VigilApi | undefined = existsSync(vigilEmitFile) && existsSync(vigilStateFile)
  ? { ...(await import(vigilEmitFile)), ...(await import(vigilStateFile)) } as VigilApi
  : undefined;

/** Emits one event to Vigil when it is installed; a no-op on an install without it. */
export function emitToVigil(event: VigilEvent): void {
  vigil?.emit(event);
}

export const SOURCE = "workflows";
export const HEARTBEAT_SOURCE = "workflows-dispatcher";
/** A dispatcher that has not ticked for this long is quiet. It ticks every minute. */
export const HEARTBEAT_STALE_MS = 5 * 60_000;

/** Vigil's schema refuses 40+ hex characters, so a digest travels as its first 16. */
export function shortDigest(digest: string | null | undefined): string | null {
  if (!digest) return null;
  const m = digest.match(/^(sha256:)?([0-9a-f]{16})/);
  return m ? `sha256:${m[2]}…` : null;
}

/**
 * Quiet and succeeded runs are informational. One failed run is digest news (medium) unless the definition says
 * `alert: critical`: the next scheduled run is the retry, and a job that keeps failing texts once through
 * `streakEvent` (ISC-142).
 */
export function severityFor(status: string, alert: Alert): VigilEvent["severity"] {
  if (status === "succeeded") return "info";
  return alert === "critical" ? "critical" : "medium";
}

/**
 * A refused or dropped occurrence carries the definition's `alert` as written. It leaves no run in the ledger, so no
 * failure streak ever counts it, and capping it at the digest would leave a job that never starts silent for good.
 */
export function occurrenceSeverity(alert: Alert): VigilEvent["severity"] {
  return alert === "critical" ? "critical" : alert === "high" ? "high" : "medium";
}

type Meta = NonNullable<VigilEvent["meta"]>;

function base(o: { title: string; summary: string; severity: VigilEvent["severity"]; ref: string | null; dedup: string; privacy: VigilEvent["privacy_class"]; meta: Meta; now: Date }): VigilEvent {
  invariant(o.dedup.length > 0, "A Vigil event needs a dedup key");
  return {
    id: randomUUID(), source: SOURCE, ts: o.now.toISOString(), kind: "infra", severity: o.severity,
    title: o.title.slice(0, 140), summary: o.summary.slice(0, 1000), ref: o.ref, url: null,
    privacy_class: o.privacy, dedup_key: o.dedup, meta: o.meta,
  };
}

const privacyOf = (dataClass: string): VigilEvent["privacy_class"] => (dataClass === "public" ? "public" : "personal");

/** A run's status as the principal would say it. */
const STATUS_WORDS: Readonly<Record<string, string>> = { succeeded: "ran", failed: "failed", abandoned: "stopped partway", timed_out: "ran out of time", stopped: "was stopped", dropped: "was skipped" };
const statusWords = (status: string): string => STATUS_WORDS[status] ?? "did not finish";
/** How a run was started, in words: the schedule, another workflow, an event, or by hand. */
const TRIGGER_WORDS: Readonly<Record<string, string>> = { schedule: "scheduled", after: "follow-on", event: "event", manual: "hand-started", webhook: "outside" };
const triggerWords = (trigger: string): string => TRIGGER_WORDS[trigger] ?? "latest";
/** The local clock time an ISO instant names, in the principal's zone (24-hour). */
export function localClock(iso: string, tz: string = principalTimezone()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "earlier today";
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t));
}
/** The terminal command that shows one workflow; it rides in meta, never in the text. */
export const showCommand = (workflow: string): string => `bun LIFEOS/WORKFLOWS/Workflows.ts show workflow:${workflow}`;

/** The event for one finished run. Values come only from the ledger record's identifiers and digests. */
export function runEvent(record: LedgerRecord, alert: Alert, trigger: string, now: Date = new Date()): VigilEvent {
  const failed = record.status !== "succeeded";
  return base({
    title: `${plainName(record.workflow)} ${statusWords(record.status)}`,
    summary: failed ? `Its ${triggerWords(trigger)} run ${statusWords(record.status)}. Nothing was retried yet.` : `Its ${triggerWords(trigger)} run finished.`,
    severity: severityFor(record.status, alert),
    ref: record.run_id,
    dedup: `workflows:run:${record.run_id}`,
    privacy: privacyOf(record.data_class),
    now,
    meta: {
      run_id: record.run_id, workflow: record.workflow, status: record.status, trigger,
      occurrence_key: record.occurrence_key, definition_hash: shortDigest(record.definition_hash), output_digest: shortDigest(record.output_digest),
      alert, look: showCommand(record.workflow),
    },
  });
}

/** A trigger fired but no run happened (invalid, not runnable, bad input): still exactly one event, so it is not silent. */
export function refusedEvent(workflow: string, occurrenceKey: string, reason: string, alert: Alert, trigger: string, now: Date = new Date()): VigilEvent {
  return base({
    title: `${plainName(workflow)} did not start`, summary: `Its ${triggerWords(trigger)} run was refused before it began, so nothing ran.`,
    severity: occurrenceSeverity(alert), ref: null, dedup: `workflows:refused:${workflow}:${occurrenceKey}`, privacy: "personal", now,
    meta: { workflow, status: "refused", trigger, occurrence_key: occurrenceKey, reason, alert, look: showCommand(workflow) },
  });
}

/** An occurrence found the workflow full and its queue at size (ISC-124). */
export function droppedEvent(workflow: string, occurrenceKey: string, alert: Alert, trigger: string, now: Date = new Date()): VigilEvent {
  return base({
    title: `${plainName(workflow)} skipped a run`, summary: `Its earlier runs were still going and its waiting line was full, so this ${triggerWords(trigger)} run was skipped.`,
    severity: occurrenceSeverity(alert), ref: null, dedup: `workflows:dropped:${workflow}:${occurrenceKey}`, privacy: "personal", now,
    meta: { workflow, status: "dropped", trigger, occurrence_key: occurrenceKey, alert, look: showCommand(workflow) },
  });
}

/**
 * A run waiting beyond its due time needs a free slot or a quiet Mac (ISC-611). Emit one high-priority event
 * per occurrence so the operator can act without receiving repeats.
 */
export function waitedEvent(workflow: string, occurrenceKey: string, waitedMs: number, reason: "limit" | "busy", resource: string, trigger: string, now: Date = new Date()): VigilEvent {
  invariant(Number.isFinite(waitedMs) && waitedMs >= 0, "A wait is a non-negative number of milliseconds");
  const minutes = Math.round(waitedMs / 60_000);
  return base({
    title: `${plainName(workflow)} waited ${minutes} minutes`,
    summary: reason === "limit"
      ? `Its ${triggerWords(trigger)} run waited ${minutes} minutes because the Mac was already running as many ${resource} jobs as it takes at once.`
      : `Its ${triggerWords(trigger)} run waited ${minutes} minutes because the Mac was busy, and started anyway.`,
    severity: "high", ref: null, dedup: `workflows:waited:${workflow}:${occurrenceKey}`, privacy: "personal", now,
    meta: { workflow, status: "waited", trigger, occurrence_key: occurrenceKey, waited_minutes: minutes, resource, reason, look: showCommand(workflow) },
  });
}

/** Scheduled runs are waiting because the Mac is over its limit (ISC-1400): one event an hour, for the dashboard and the digest. */
export function overLimitEvent(waiting: number, skipped: number, why: "memory" | "load", now: Date = new Date()): VigilEvent {
  invariant(Number.isInteger(waiting) && waiting >= 0 && Number.isInteger(skipped) && skipped >= 0, "Held and skipped counts are whole numbers");
  const cause = why === "memory" ? "the Mac is short on memory" : "the Mac has had more work than it can run for 15 minutes";
  return base({
    title: "Scheduled work is waiting for the Mac to recover",
    summary: `${waiting} scheduled ${waiting === 1 ? "job is" : "jobs are"} waiting${skipped ? ` and ${skipped} ${skipped === 1 ? "was" : "were"} skipped` : ""} because ${cause}. Essential jobs and anything started by hand still run.`,
    severity: "medium", ref: null, dedup: `workflows:over-limit:${now.toISOString().slice(0, 13)}`, privacy: "personal", now,
    meta: { status: "over_limit", waiting, skipped, reason: why },
  });
}

/** Maximum bytes of the outbox read at a time to bound the memory used during a check (ISC-608). */
export const OUTBOX_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Calls `visit` with each outbox line that contains `needle`, newest line first, holding at most one chunk of the file
 * at a time; stops as soon as `visit` returns true. Returns whether it stopped early.
 */
export function outboxLinesWith(path: string, needle: string, visit: (line: string) => boolean | void, chunk: number = OUTBOX_CHUNK_BYTES): boolean {
  if (!existsSync(path)) return false;
  const want = Buffer.from(needle);
  const fd = openSync(path, "r");
  try {
    let end = statSync(path).size;
    let carry = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - chunk);
      const buf = Buffer.allocUnsafe(end - start);
      let got = 0;
      while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, start + got); if (n <= 0) break; got += n; }
      const all = Buffer.concat([buf.subarray(0, got), carry]);
      // Lines are never split: the head of this chunk up to its first newline belongs to the line the next read finishes.
      const first = start === 0 ? 0 : all.indexOf(10) + 1;
      carry = Buffer.from(all.subarray(0, first));
      const body = all.subarray(first);
      const hits: string[] = [];
      for (let at = body.indexOf(want); at >= 0;) {
        const s = body.lastIndexOf(10, at) + 1;
        const e = body.indexOf(10, at);
        hits.push(body.subarray(s, e < 0 ? body.length : e).toString("utf8"));
        if (e < 0) break;
        at = body.indexOf(want, e + 1);
      }
      for (let i = hits.length - 1; i >= 0; i--) if (visit(hits[i]!) === true) return true;
      end = start;
    }
  } finally {
    closeSync(fd);
  }
  return false;
}

export function outboxHas(dedupKey: string): boolean {
  if (!vigil) return false;
  return outboxLinesWith(vigil.statePath("outbox.jsonl"), `"dedup_key":${JSON.stringify(dedupKey)}`, () => true);
}

/** Emits once per dedup key. Returns the event, or null when this key was already emitted. */
export function emitOnce(event: VigilEvent): VigilEvent | null {
  if (!vigil || outboxHas(event.dedup_key)) return null;
  return vigil.emit(event);
}

/* ── Failure streaks ────────────────────────────────────────────────────── */
// An isolated failure goes to the digest. A continuing failure streak texts once so an operator can
// investigate workflows that never recover on their own.

const FAILING: ReadonlySet<string> = new Set(["failed", "abandoned", "timed_out"]);
/** Neither a failure nor a recovery: the run never tried the work. */
const NEUTRAL: ReadonlySet<string> = new Set(["stopped", "dropped"]);
/** A streak alerts at this many consecutive failures, */
export const STREAK_MIN_FAILURES = 3;
/** or sooner once it has gone this long without a success (a daily job fails once a day). */
export const STREAK_MIN_AGE_MS = 2 * 60 * 60_000;

/** `start_seen` is false when every attempted run the ledger window still holds failed: the streak began before the window, so `first_run_id` is only the oldest run left in it and moves as the window slides. */
export interface FailureStreak { workflow: string; failures: number; first_run_id: string; first_at: string; last_at: string; start_seen?: boolean }

/** The current failure streak of every workflow whose most recent attempted runs all failed. */
export function failureStreaks(records: Array<Pick<LedgerRecord, "workflow" | "run_id" | "status" | "started_at">>): FailureStreak[] {
  const byWorkflow = new Map<string, typeof records>();
  for (const r of records) byWorkflow.set(r.workflow, [...(byWorkflow.get(r.workflow) ?? []), r]);
  const out: FailureStreak[] = [];
  for (const [workflow, runs] of byWorkflow) {
    const sorted = runs.filter(r => !NEUTRAL.has(r.status)).sort((a, b) => a.started_at.localeCompare(b.started_at));
    let i = sorted.length;
    while (i > 0 && FAILING.has(sorted[i - 1].status)) i--;
    const streak = sorted.slice(i);
    if (streak.length === 0) continue;
    out.push({ workflow, failures: streak.length, first_run_id: streak[0].run_id, first_at: streak[0].started_at, last_at: streak[streak.length - 1].started_at, start_seen: i > 0 });
  }
  return out;
}

export function streakIsAlarming(s: FailureStreak, now: Date): boolean {
  return s.failures >= STREAK_MIN_FAILURES || now.getTime() - Date.parse(s.first_at) >= STREAK_MIN_AGE_MS;
}

/** A watch is a polling job: its failure streak is worth the digest and a dead-watch heartbeat, never a text that spends the shared budget (watch ISA F27, ISC-123). */
export const isWatchWorkflow = (workflow: string): boolean => workflow.startsWith("watch-");

/** One high event per streak (a watch-* workflow's is medium, the digest): the dedup key is the streak's first failed run, so a recovery and a new streak alert again. */
export function streakEvent(s: FailureStreak, now: Date = new Date()): VigilEvent {
  invariant(s.failures > 0, "A failure streak has at least one failure");
  const since = localClock(s.first_at);
  return base({
    title: `${plainName(s.workflow)} keeps failing`,
    summary: s.failures === 1 ? `Its last run failed and it has not succeeded since ${since}.` : `It has failed ${s.failures} runs in a row since ${since}, with no success in between.`,
    severity: isWatchWorkflow(s.workflow) ? "medium" : "high", ref: s.first_run_id, dedup: `workflows:streak:${s.workflow}:${s.first_run_id}`, privacy: "personal", now,
    // The story is the workflow, so Vigil's 72-hour repeat hold sees every alert for it as one story (Route.ts storyKeyOf).
    meta: { key: `workflows:streak:${s.workflow}`, workflow: s.workflow, failures: s.failures, first_run_id: s.first_run_id, first_at: s.first_at, last_at: s.last_at, look: showCommand(s.workflow) },
  });
}

/** The newest `last_at` of any streak event already emitted for this workflow, or null. */
export function lastStreakAlertAt(workflow: string): string | null {
  if (!vigil) return null;
  const prefix = `"dedup_key":${JSON.stringify(`workflows:streak:${workflow}:`).slice(0, -1)}`;
  let newest: string | null = null;
  outboxLinesWith(vigil.statePath("outbox.jsonl"), prefix, (line) => {
    try { const at = (JSON.parse(line) as VigilEvent).meta?.last_at; if (typeof at === "string" && (!newest || at > newest)) newest = at; } catch { /* torn line */ }
  });
  return newest;
}

/**
 * A streak whose start fell out of the ledger window is the streak already reported when an
 * earlier alert's last failure is still inside the window: every run since then failed, so
 * nothing recovered in between. As the window moves, a different oldest failure would otherwise cause another alert.
 */
export function continuesReportedStreak(s: FailureStreak, lastAlertAt: string | null): boolean {
  return s.start_seen === false && lastAlertAt !== null && lastAlertAt >= s.first_at;
}

/** Each reported workflow's newest failure seen in a pass, so a streak stays recognized after its own alert slides out of the window too. */
const streakSeenPath = (): string | null => vigil?.statePath("streaks-seen.json") ?? null;

/** Emits one event for each alarming streak not already reported; returns what was emitted. */
export function emitFailureStreaks(records: Parameters<typeof failureStreaks>[0], now: Date = new Date()): VigilEvent[] {
  const path = streakSeenPath();
  const seen: Record<string, string> = vigil && path ? vigil.readJson<Record<string, string>>(path, {}) : {};
  const out: VigilEvent[] = [];
  for (const s of failureStreaks(records)) {
    if (!streakIsAlarming(s, now)) continue;
    const alert = lastStreakAlertAt(s.workflow);
    const known = [seen[s.workflow], alert].filter((t): t is string => !!t).sort().pop() ?? null;
    if (!continuesReportedStreak(s, known)) { const e = emitOnce(streakEvent(s, now)); if (e) out.push(e); }
    if (alert || out.some(e => e.meta?.workflow === s.workflow)) seen[s.workflow] = s.last_at;
  }
  if (vigil && path) vigil.writeJson(path, seen);
  return out;
}

/* ── Dispatcher heartbeat (ISC-122) ─────────────────────────────────────── */

export interface HeartbeatFile {
  source: typeof HEARTBEAT_SOURCE;
  ts: string;
  interval_seconds: number;
}

export const heartbeatPath = (): string | null => vigil?.statePath("heartbeats", `${HEARTBEAT_SOURCE}.json`) ?? null;

export function writeHeartbeat(now: Date = new Date(), intervalSeconds = 60): void {
  const path = heartbeatPath();
  if (!vigil || !path) return;
  vigil.writeJson(path, { source: HEARTBEAT_SOURCE, ts: now.toISOString(), interval_seconds: intervalSeconds } satisfies HeartbeatFile);
}

export function heartbeatState(now: Date = new Date()): { source: string; fresh: boolean; age_seconds: number | null } {
  const path = heartbeatPath();
  const file = vigil && path ? vigil.readJson<HeartbeatFile | null>(path, null) : null;
  const at = file?.ts ? Date.parse(file.ts) : Number.NaN;
  if (!Number.isFinite(at)) return { source: HEARTBEAT_SOURCE, fresh: false, age_seconds: null };
  const age = now.getTime() - at;
  return { source: HEARTBEAT_SOURCE, fresh: age <= HEARTBEAT_STALE_MS, age_seconds: Math.round(age / 1000) };
}

/** Raises one Vigil event per stale hour when the dispatcher has gone quiet; null when it is fresh or already reported. */
export function checkHeartbeat(now: Date = new Date()): VigilEvent | null {
  if (!vigil) return null;
  const state = heartbeatState(now);
  if (state.fresh) return null;
  const hour = now.toISOString().slice(0, 13);
  return emitOnce(base({
    title: "The workflow scheduler has gone quiet",
    summary: state.age_seconds === null ? "It has never checked in, so scheduled workflows may not be running." : `It last checked in ${Math.max(1, Math.round(state.age_seconds / 60))} minutes ago, so scheduled workflows may not be running.`,
    severity: "high", ref: null, dedup: `${HEARTBEAT_SOURCE}:stale:${hour}`, privacy: "personal", now,
    meta: { source: HEARTBEAT_SOURCE, age_seconds: state.age_seconds },
  }));
}
