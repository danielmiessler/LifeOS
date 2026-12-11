/**
 * The Dashboard on an install where nothing has run yet (Pulse ISA F67, ISC-1340, Decisions 2026-12-06 14:20). The
 * workflow list is the install's own and stays real; the run history and everything drawn from it (the 24-hour ring,
 * the tiles, health, each row's last run and runs, "Failing now") show the Activity answer's marked sample runs, under
 * the page's one action, until real runs arrive and replace them. These pure helpers give that page its states and words:
 *
 * - `withSampleRuns`, `sampleHealth`: a workflow's last run and run count read from the sample's rows for it, and its
 *   health from that alone (a sample never wears alarm styling; a scheduler error with no recorded run is not a failure).
 * - `upcomingRuns`: every expected run in a window, from a last run plus the period or from the definition's own next
 *   fire time, so the six-hour strip shows the day's rhythm rather than one tick per workflow.
 * - `plainTitle`, `PLAIN_WHERE`, `PLAIN_RUNTIME`, `plainTrigger`: the same facts in words a new reader can read.
 *
 *   cd LIFEOS/PULSE/Observability && bun test ./src/app/workflows/v2/first-runs.test.ts
 */

import { healthOf, type Health, type Runtime, type WorkflowRecord } from "../shared";
import type { ActivityRow } from "./api";

/** The sample runs that belong to one workflow: filed under its full id, or under another runtime's prefix with its name. */
function runsOf(r: WorkflowRecord, rows: readonly ActivityRow[]): ActivityRow[] {
  return rows.filter((a) => a.recordId === r.id || a.recordId.slice(a.recordId.indexOf(":") + 1) === r.name);
}

/**
 * One workflow with its evidence read from the sample's rows: the newest finished run as its last run, every finished run
 * counted. A turned-off workflow, or one the sample never runs, is returned as it came.
 */
export function withSampleRuns(r: WorkflowRecord, rows: readonly ActivityRow[]): WorkflowRecord {
  if (!r.enabled) return r;
  const done = runsOf(r, rows).filter((a) => a.status === "ok" || a.status === "skipped");
  if (done.length === 0) return r;
  const ended = (a: ActivityRow) => Date.parse(a.endedAt ?? a.at);
  const last = done.reduce((a, b) => (ended(b) > ended(a) ? b : a));
  return {
    ...r,
    needsMigration: false,
    evidence: { ...r.evidence, kind: "run-log", lastRunAt: new Date(ended(last)).toISOString(), lastStatus: "ok", runs: done.length },
  };
}

/**
 * A workflow's health on the sampled Dashboard: from its evidence alone, with no finding, and a failure with no recorded
 * run (the scheduler's state on a machine where nothing has run) read as not yet known rather than failing.
 */
export function sampleHealth(r: WorkflowRecord): Health {
  if (!r.enabled) return "off";
  const lastStatus = r.evidence.lastStatus === "error" && !r.evidence.lastRunAt ? "unknown" : r.evidence.lastStatus;
  return healthOf({ ...r, needsMigration: false, evidence: { ...r.evidence, lastStatus } }, []);
}

export interface Upcoming { id: string; title: string; at: number; periodMinutes: number; runtime: Runtime }

/** The strip draws one tick per run at most this often for one workflow, so an every-minute job reads as a steady comb. */
const STRIP_STEP_MIN = 10;

/**
 * Every run expected within `horizonMin` of now, soonest first: from the last run plus the period, rolled past now, or,
 * for a workflow that has not run, from its definition's next fire time (`nextAt`, keyed by record id). A workflow that
 * runs more often than every ten minutes is drawn every ten. Paused and turned-off workflows are left out. Pure.
 */
export function upcomingRuns(rows: readonly WorkflowRecord[], now: number, horizonMin: number, nextAt: ReadonlyMap<string, string> = new Map()): Upcoming[] {
  const out: Upcoming[] = [];
  const end = now + horizonMin * 60_000;
  for (const r of rows) {
    if (r.paused || !r.enabled) continue;
    const p = r.trigger.periodMinutes ?? 0;
    const last = r.evidence.lastRunAt ? Date.parse(r.evidence.lastRunAt) : NaN;
    const fire = nextAt.get(r.id);
    let first: number;
    if (!Number.isNaN(last) && p > 0) {
      const step = p * 60_000;
      first = last + step;
      if (first < now) first = last + Math.ceil((now - last) / step) * step;
    } else if (fire && Number.isFinite(Date.parse(fire))) {
      first = Math.max(now, Date.parse(fire));
    } else continue;
    const step = p > 0 ? Math.max(p, STRIP_STEP_MIN) * 60_000 : Infinity;
    for (let at = first; at <= end; at += step) out.push({ id: r.id, title: r.title, at, periodMinutes: p, runtime: r.runtime });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The first expected run of each workflow, soonest first. */
export function firstOfEach(runs: readonly Upcoming[]): Upcoming[] {
  const seen = new Set<string>();
  return runs.filter((u) => (seen.has(u.id) ? false : (seen.add(u.id), true)));
}

const SLUG = /^[a-z0-9]+(?:[-_. ][a-z0-9]+)*$/;

/**
 * Names that spelling out cannot make readable: a shipped job named for its machinery ("derivedsync") or for the cloud
 * worker that runs it ("lifeos-statvs" is the Replay record's worker). Keyed by the slug as the inventory shows it.
 */
const PLAIN_NAMES: Readonly<Record<string, string>> = {
  derivedsync: "Derived data sync",
  "lifeos-statvs": "Replay cloud upkeep",
  "lifeos-vigil": "Vigil cloud upkeep",
  "statusline-refresh": "Status line refresh",
  "observability-prune": "Pulse log cleanup",
  "proposal gc": "Proposal cleanup",
  "proposal-gc": "Proposal cleanup",
  "vigil-tick": "Vigil tick",
};

/**
 * Drop a trailing copy of the trigger ("sample-cleanup · daily 09:00"), then render bare slugs as words.
 * Use sentence case ("sample-cleanup" reads "Sample cleanup", "lifeos-…" reads "LifeOS …", "proposal
 * gc" reads "Proposal cleanup"). A name with capitals is already written for a reader and is kept as it is.
 */
export function plainTitle(title: string, triggerDisplay?: string | null): string {
  let t = title.trim();
  const tail = triggerDisplay ? " · " + triggerDisplay.trim() : null;
  if (tail && t.endsWith(tail)) t = t.slice(0, -tail.length).trim();
  if (PLAIN_NAMES[t]) return PLAIN_NAMES[t]!;
  if (!SLUG.test(t)) return t;
  const words = t.split(/[-_. ]+/).map((w) => (w === "lifeos" ? "LifeOS" : w === "gc" ? "cleanup" : w));
  const s = words.join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Where a workflow runs, as a reader would say it. */
export const PLAIN_WHERE: Record<Runtime, string> = {
  launchd: "A background job on this Mac",
  systemd: "A background job on this machine",
  "agent-job": "A scheduled assistant job",
  "pulse-cron": "Runs inside Pulse",
  cloud: "Runs in the cloud",
  "project-cron": "Runs on a cloud worker",
  skill: "A skill you call",
  workflow: "A LifeOS workflow",
};

/** Where workflows run, as the source chips and the health card name them on a first boot. */
export const PLAIN_RUNTIME: Record<Runtime, string> = {
  launchd: "Mac background jobs",
  systemd: "Linux background jobs",
  "agent-job": "Assistant jobs",
  "pulse-cron": "Inside Pulse",
  cloud: "Cloud",
  "project-cron": "Cloud workers",
  skill: "Skills",
  workflow: "LifeOS workflows",
};

const CLOCK = /^\d{1,2}:\d{2}$/;
const CADENCE = /^(daily|weekly|monthly|hourly|weekdays|every)\b/i;

/**
 * A trigger as one phrase: the time joined to its cadence (for example, "Weekly Mon 09:00"), the timezone owner's word dropped (the
 * schedule is already in the reader's own time), and "on demand" last ("…, or on demand"). Text with no parts is kept.
 */
export function plainTrigger(display: string | null | undefined): string {
  const raw = (display ?? "").trim();
  if (!raw.includes(" · ")) return raw;
  const parts = raw.split(" · ").map((p) => p.trim()).filter((p) => p && p !== "principal");
  const onDemand = parts.some((p) => p.toLowerCase() === "on demand");
  const rest = parts.filter((p) => p.toLowerCase() !== "on demand");
  const time = rest.find((p) => CLOCK.test(p));
  const cadence = rest.find((p) => CADENCE.test(p) && !CLOCK.test(p));
  const others = rest.filter((p) => p !== time && p !== cadence);
  const head = cadence && time ? cadence + " " + time : cadence ?? time;
  const body = [head, ...others].filter(Boolean).join(" · ");
  if (!body) return onDemand ? "on demand" : raw;
  return onDemand ? body + ", or on demand" : body;
}
