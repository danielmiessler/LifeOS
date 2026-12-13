/**
 * Vigil events for triggered runs (ISA F14: ISC-141, 142, 143) and the
 * dispatcher heartbeat (ISC-122).
 *
 * The dispatcher or the scheduled entrypoint calls this AFTER the run's ledger
 * line exists, so the event describes a finished run. One event per run
 * (idempotent on the run id), severity from the definition's `alert` when the
 * run failed, and only identifiers and short digests in the payload: never a
 * step input or output value, and never a raw error string, which can quote one.
 * The one exception is the row's `failure_reason` (ISC-360): one line, already
 * redacted and already withheld for classes the ledger may not quote, so a text,
 * the digest and a session can say why a run failed and not only that it did.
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

/** The most of a failure reason an event's summary quotes; the whole line rides in meta. */
const REASON_IN_SUMMARY = 160;
/**
 * A failed row's reason as an event may carry it (ISC-360): Vigil's schema refuses 40+ hex characters, so a long hex
 * run (a digest, a commit) travels as its first 12. Null when the row has none.
 */
export function eventReason(reason: string | undefined): string | null {
  if (!reason) return null;
  return reason.replace(/[0-9a-f]{17,}/gi, (h) => `${h.slice(0, 12)}…`);
}
/** The exit code a failed command step ended with, read from the row's own error text; null for any other failure. */
export function exitCodeOf(record: Pick<LedgerRecord, "error">): number | null {
  const m = (record.error ?? "").match(/Exited with code (-?\d+)/);
  return m ? Number(m[1]) : null;
}
const whySentence = (reason: string | null): string => (reason ? ` It said: ${reason.length > REASON_IN_SUMMARY ? `${reason.slice(0, REASON_IN_SUMMARY - 1)}…` : reason}` : "");

/** The event for one finished run. Values come only from the ledger record's identifiers, digests and its one-line failure reason. */
export function runEvent(record: LedgerRecord, alert: Alert, trigger: string, now: Date = new Date(), opts: { withholdReason?: boolean } = {}): VigilEvent {
  const failed = record.status !== "succeeded";
  const reason = failed && !opts.withholdReason ? eventReason(record.failure_reason) : null;
  return base({
    title: `${plainName(record.workflow)} ${statusWords(record.status)}`,
    summary: failed ? `Its ${triggerWords(trigger)} run ${statusWords(record.status)}. Nothing was retried yet.${whySentence(reason)}` : `Its ${triggerWords(trigger)} run finished.`,
    severity: severityFor(record.status, alert),
    ref: record.run_id,
    dedup: `workflows:run:${record.run_id}`,
    privacy: privacyOf(record.data_class),
    now,
    meta: {
      run_id: record.run_id, workflow: record.workflow, status: record.status, trigger,
      occurrence_key: record.occurrence_key, definition_hash: shortDigest(record.definition_hash), output_digest: shortDigest(record.output_digest),
      alert, look: showCommand(record.workflow),
      ...(failed ? { reason: reason ?? (opts.withholdReason && record.failure_reason ? "withheld: the event guard refused the reason's text; read it in the run ledger" : null), exit_code: exitCodeOf(record) } : {}),
    },
  });
}

/**
 * Emits a finished run's event once (ISC-360). A reason the event schema refuses (it reads as credential-shaped
 * after redaction) must never cost the event itself, so the event is then emitted with the reason withheld.
 */
export function emitRunEvent(record: LedgerRecord, alert: Alert, trigger: string, now: Date = new Date()): VigilEvent | null {
  try {
    return emitOnce(runEvent(record, alert, trigger, now));
  } catch {
    return emitOnce(runEvent(record, alert, trigger, now, { withholdReason: true }));
  }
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
export function overLimitEvent(waiting: number, why: "memory" | "cpu", now: Date = new Date()): VigilEvent {
  invariant(Number.isInteger(waiting) && waiting >= 0, "The held count is a whole number");
  const cause = why === "memory" ? "the Mac is short on memory" : "the Mac's CPU is saturated";
  return base({
    title: "Scheduled work is waiting for the Mac to recover",
    summary: `${waiting} scheduled ${waiting === 1 ? "job is" : "jobs are"} waiting because ${cause}; each runs once the Mac recovers. Essential jobs and anything started by hand still run.`,
    severity: "medium", ref: null, dedup: `workflows:over-limit:${now.toISOString().slice(0, 13)}`, privacy: "personal", now,
    meta: { status: "over_limit", waiting, reason: why },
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
export interface FailureStreak { workflow: string; failures: number; first_run_id: string; first_at: string; last_at: string; start_seen?: boolean; /** The newest failed run's one-line reason (ISC-360). */ last_reason?: string }

/** The current failure streak of every workflow whose most recent attempted runs all failed. */
export function failureStreaks(records: Array<Pick<LedgerRecord, "workflow" | "run_id" | "status" | "started_at"> & { failure_reason?: string }>): FailureStreak[] {
  const byWorkflow = new Map<string, typeof records>();
  for (const r of records) byWorkflow.set(r.workflow, [...(byWorkflow.get(r.workflow) ?? []), r]);
  const out: FailureStreak[] = [];
  for (const [workflow, runs] of byWorkflow) {
    const sorted = runs.filter(r => !NEUTRAL.has(r.status)).sort((a, b) => a.started_at.localeCompare(b.started_at));
    let i = sorted.length;
    while (i > 0 && FAILING.has(sorted[i - 1].status)) i--;
    const streak = sorted.slice(i);
    if (streak.length === 0) continue;
    const lastReason = streak[streak.length - 1].failure_reason;
    out.push({ workflow, failures: streak.length, first_run_id: streak[0].run_id, first_at: streak[0].started_at, last_at: streak[streak.length - 1].started_at, start_seen: i > 0, ...(lastReason ? { last_reason: lastReason } : {}) });
  }
  return out;
}

export function streakIsAlarming(s: FailureStreak, now: Date): boolean {
  return s.failures >= STREAK_MIN_FAILURES || now.getTime() - Date.parse(s.first_at) >= STREAK_MIN_AGE_MS;
}

/** A watch is a polling job: its failure streak is worth the digest and a dead-watch heartbeat, never a text that spends the shared budget (watch ISA F27, ISC-123). */
export const isWatchWorkflow = (workflow: string): boolean => workflow.startsWith("watch-");

/** One high event per streak (a watch-* workflow's is medium, the digest): the dedup key is the streak's first failed run, so a recovery and a new streak alert again. */
export function streakEvent(s: FailureStreak, now: Date = new Date(), opts: { withholdReason?: boolean } = {}): VigilEvent {
  invariant(s.failures > 0, "A failure streak has at least one failure");
  const since = localClock(s.first_at);
  const reason = opts.withholdReason ? null : eventReason(s.last_reason);
  return base({
    title: `${plainName(s.workflow)} keeps failing`,
    summary: (s.failures === 1 ? `Its last run failed and it has not succeeded since ${since}.` : `It has failed ${s.failures} runs in a row since ${since}, with no success in between.`) + whySentence(reason),
    severity: isWatchWorkflow(s.workflow) ? "medium" : "high", ref: s.first_run_id, dedup: `workflows:streak:${s.workflow}:${s.first_run_id}`, privacy: "personal", now,
    // The story is the workflow, so Vigil's 72-hour repeat hold sees every alert for it as one story (Route.ts storyKeyOf).
    meta: { key: `workflows:streak:${s.workflow}`, workflow: s.workflow, failures: s.failures, first_run_id: s.first_run_id, first_at: s.first_at, last_at: s.last_at, look: showCommand(s.workflow), reason },
  });
}

/* ── Refusal streaks ────────────────────────────────────────────────────── */
// A start the dispatcher cannot get past the runner (the CLI crashed, the definition is refused) leaves no ledger row, so
// failureStreaks never sees it: a workflow that never starts looked like one flaky run, and every refusal stayed a medium
// digest line for weeks (discussion 3186). Refusals are counted here, per workflow, by the same rule as a failure streak.

/** Consecutive refused starts of one workflow with no run in between. `alerted` is set once its text has gone out. */
export interface RefusalStreak { refusals: number; first_at: string; last_at: string; alerted: boolean; last_reason?: string }

const refusalsPath = (): string | null => vigil?.statePath("refusal-streaks.json") ?? null;

export function refusalIsAlarming(s: Pick<RefusalStreak, "refusals" | "first_at">, now: Date): boolean {
  return s.refusals >= STREAK_MIN_FAILURES || now.getTime() - Date.parse(s.first_at) >= STREAK_MIN_AGE_MS;
}

/** One high event per refusal streak (a watch-* workflow's is medium, the digest), keyed by the streak's first refusal so a recovery and a new streak alert again. */
export function stalledEvent(workflow: string, s: Pick<RefusalStreak, "refusals" | "first_at" | "last_at" | "last_reason">, now: Date = new Date()): VigilEvent {
  invariant(s.refusals > 0, "A refusal streak has at least one refusal");
  const reason = eventReason(s.last_reason);
  return base({
    title: `${plainName(workflow)} keeps not starting`,
    summary: `Its last ${s.refusals} ${s.refusals === 1 ? "start was" : "starts were"} refused since ${localClock(s.first_at)}, so nothing has run.`,
    severity: isWatchWorkflow(workflow) ? "medium" : "high", ref: null, dedup: `workflows:stalled:${workflow}:${s.first_at}`, privacy: "personal", now,
    meta: { key: `workflows:streak:${workflow}`, workflow, status: "refused", refusals: s.refusals, first_at: s.first_at, last_at: s.last_at, look: showCommand(workflow), reason },
  });
}

/** Counts one refused start of `workflow`; the start that makes the streak alarming raises its one text. Returns that event, or null. */
export function noteRefusal(workflow: string, reason: string, now: Date = new Date()): VigilEvent | null {
  const path = refusalsPath();
  if (!vigil || !path) return null;
  const all = vigil.readJson<Record<string, RefusalStreak>>(path, {});
  const prior = all[workflow];
  const at = now.toISOString();
  const s: RefusalStreak = prior
    ? { ...prior, refusals: prior.refusals + 1, last_at: at, last_reason: reason }
    : { refusals: 1, first_at: at, last_at: at, alerted: false, last_reason: reason };
  invariant(s.refusals >= 1 && s.first_at <= s.last_at, "A refusal streak counts forward from its first refusal");
  let event: VigilEvent | null = null;
  if (!s.alerted && refusalIsAlarming(s, now)) {
    try { event = emitOnce(stalledEvent(workflow, s, now)); } catch { event = emitOnce(stalledEvent(workflow, { ...s, last_reason: undefined }, now)); }
    s.alerted = true;
  }
  vigil.writeJson(path, { ...all, [workflow]: s });
  return event;
}

/** A run of `workflow` reached the ledger, so its refusal streak is over. */
export function clearRefusals(workflow: string): void {
  const path = refusalsPath();
  if (!vigil || !path) return;
  const all = vigil.readJson<Record<string, RefusalStreak>>(path, {});
  if (!(workflow in all)) return;
  const { [workflow]: _ended, ...rest } = all;
  vigil.writeJson(path, rest);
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

/** Emits one event for each alarming streak not already reported, then the rate alarms (`emitFailureRates`); returns what was emitted. */
export function emitFailureStreaks(records: Parameters<typeof failureStreaks>[0], now: Date = new Date()): VigilEvent[] {
  const path = streakSeenPath();
  const seen: Record<string, string> = vigil && path ? vigil.readJson<Record<string, string>>(path, {}) : {};
  const out: VigilEvent[] = [];
  for (const s of failureStreaks(records)) {
    if (!streakIsAlarming(s, now)) continue;
    const alert = lastStreakAlertAt(s.workflow);
    const known = [seen[s.workflow], alert].filter((t): t is string => !!t).sort().pop() ?? null;
    if (!continuesReportedStreak(s, known)) {
      // ISC-360: a reason the event schema refuses never costs the alert; it goes out with the reason withheld.
      let e: VigilEvent | null;
      try { e = emitOnce(streakEvent(s, now)); } catch { e = emitOnce(streakEvent(s, now, { withholdReason: true })); }
      if (e) out.push(e);
    }
    if (alert || out.some(e => e.meta?.workflow === s.workflow)) seen[s.workflow] = s.last_at;
  }
  if (vigil && path) vigil.writeJson(path, seen);
  // The rate rule reads the same rows, so both callers (the dispatcher's scan and the cloud puller) raise it too.
  return [...out, ...emitFailureRates(records, now)];
}

/* ── Failure rate ───────────────────────────────────────────────────────── */
// A workflow that fails often but never three times in a row has no streak: check-site-health failed 27 of 57 runs on
// 2026-12-10, strictly alternating, and raised nothing (ERR-20261211-043958-e0c4). The rate rule sits beside the streak
// and reads the same rows: enough failures, and a large enough share of the runs, in the last day.

/** The window the rate rule reads, back from now, by each run's start. */
export const RATE_WINDOW_MS = 24 * 60 * 60_000;
/** A rate alarm needs at least this many failures in the window, */
export const RATE_MIN_FAILURES = 3;
/** and failures at least this share of the attempted runs there (a stopped or dropped run never tried the work). */
export const RATE_MIN_SHARE = 0.25;

export interface FailureRate { workflow: string; failures: number; runs: number; first_at: string; last_at: string; /** The newest failed run's one-line reason (ISC-360). */ last_reason?: string }

/** Every workflow's failures and attempted runs started in the last RATE_WINDOW_MS; workflows with no failure there are left out. */
export function failureRates(records: Parameters<typeof failureStreaks>[0], now: Date): FailureRate[] {
  const from = now.getTime() - RATE_WINDOW_MS;
  const by = new Map<string, FailureRate>();
  const sorted = records.filter(r => !NEUTRAL.has(r.status)).sort((a, b) => a.started_at.localeCompare(b.started_at));
  for (const r of sorted) {
    const t = Date.parse(r.started_at);
    if (!Number.isFinite(t) || t < from || t > now.getTime()) continue;
    const e = by.get(r.workflow) ?? { workflow: r.workflow, failures: 0, runs: 0, first_at: r.started_at, last_at: r.started_at };
    e.runs++;
    if (FAILING.has(r.status)) {
      if (e.failures === 0) e.first_at = r.started_at;
      e.failures++;
      e.last_at = r.started_at;
      if (r.failure_reason) e.last_reason = r.failure_reason;
    }
    by.set(r.workflow, e);
  }
  return [...by.values()].filter(e => e.failures > 0);
}

export function rateIsAlarming(r: FailureRate): boolean {
  return r.failures >= RATE_MIN_FAILURES && r.runs > 0 && r.failures / r.runs >= RATE_MIN_SHARE;
}

/** The principal's calendar day an instant falls on, YYYY-MM-DD. */
export function localDay(now: Date, tz: string = principalTimezone()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * One event per workflow per day, keyed by workflow and the principal's day, so it never repeats inside the day. High
 * like a streak (a watch-* workflow's is medium, the digest); its story key is the streak's, so Vigil's repeat hold
 * treats a rate alarm and a streak alarm for one workflow as one story.
 */
export function rateEvent(r: FailureRate, now: Date = new Date(), opts: { withholdReason?: boolean } = {}): VigilEvent {
  invariant(r.failures > 0 && r.runs >= r.failures, "A failure rate has at least one failure and no more failures than runs");
  const reason = opts.withholdReason ? null : eventReason(r.last_reason);
  const day = localDay(now);
  return base({
    title: `${plainName(r.workflow)} fails often`,
    summary: `It failed ${r.failures} of its ${r.runs} runs in the last 24 hours, the latest at ${localClock(r.last_at)}.` + whySentence(reason),
    severity: isWatchWorkflow(r.workflow) ? "medium" : "high", ref: null, dedup: `workflows:rate:${r.workflow}:${day}`, privacy: "personal", now,
    meta: { key: `workflows:streak:${r.workflow}`, workflow: r.workflow, failures: r.failures, runs: r.runs, day, first_at: r.first_at, last_at: r.last_at, look: showCommand(r.workflow), reason },
  });
}

/**
 * Emits one rate event for each workflow failing often today, except one whose current streak is alarming: the streak's
 * own event already says it keeps failing. Returns what was emitted.
 */
export function emitFailureRates(records: Parameters<typeof failureStreaks>[0], now: Date = new Date()): VigilEvent[] {
  const streaking = new Set(failureStreaks(records).filter(s => streakIsAlarming(s, now)).map(s => s.workflow));
  const out: VigilEvent[] = [];
  for (const r of failureRates(records, now)) {
    if (!rateIsAlarming(r) || streaking.has(r.workflow)) continue;
    let e: VigilEvent | null;
    try { e = emitOnce(rateEvent(r, now)); } catch { e = emitOnce(rateEvent(r, now, { withholdReason: true })); }
    if (e) out.push(e);
  }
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
