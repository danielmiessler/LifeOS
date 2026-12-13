/**
 * scheduled — unified view of every recurring job LifeOS runs, wherever it runs.
 *
 * Scheduled work had two partial homes and no single one: `Services.ts` knew the
 * launchd registry but only from a CLI, and the cloud workflows' cron triggers lived in
 * worker configs nobody reads. A job that silently stopped looked exactly like
 * a healthy one. This module is the union.
 *
 * Three executors, one ledger:
 *
 *   local   — launchd on this machine. Registry from `LIFEOS/TOOLS/Services.ts`
 *             (imported, never copied) joined against live `launchctl` state, so
 *             the response reports reality rather than intent.
 *   workflows — Cloudflare Workers. Cron expressions parsed from each worker's own
 *             worker config (cloudflare.config.ts), which is the deploy source of truth.
 *
 * Read-only by construction: it reports state and never installs, starts, or
 * stops anything. Mutating a service stays with `Services.ts` (launchd) and the
 * Assistant module's cron CRUD, each behind its own confirmations.
 *
 * These are COLLECTORS, not an HTTP surface. `/assistant` already owns the
 * scheduled-task view and its source model; this feeds `aggregateTasks()` there.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { allServices, cadenceOf, findPlist, loadedLabels } from "../../TOOLS/Services.ts";
import { cloudCronJobsAt } from "../../WORKFLOWS/sources/cloud.ts";
import { claudeDirFor } from "../../TOOLS/Paths";

const HOME = homedir();
const CLOUD_WORKERS = join(claudeDirFor(process.env, HOME), "LIFEOS/USER/CUSTOMIZATIONS/WORKFLOWS/Workers");

export type Executor = "local" | "workflows";
export type JobState = "running" | "installed" | "available" | "unknown";

export interface ScheduledJob {
  id: string;
  title: string;
  executor: Executor;
  cadence: string;
  state: JobState;
  purpose?: string;
  category?: string;
  /** Last observed activity, when the executor exposes one. */
  lastRun?: string;
}

// ── local (launchd) ──────────────────────────────────────────────────────────

function localJobs(): ScheduledJob[] {
  const loaded = loadedLabels();
  return allServices().map((svc) => {
    const plist = findPlist(svc.label);
    // Three genuinely different conditions, and collapsing them is what made a
    // dead job indistinguishable from a healthy one:
    //   running   — loaded in launchd right now
    //   installed — plist on disk but not loaded (it stopped, or never started)
    //   available — known to the registry, never installed (an opt-in)
    const jobState: JobState = loaded.has(svc.label)
      ? "running"
      : plist?.installed
        ? "installed"
        : "available";
    return {
      id: svc.label,
      title: svc.title,
      executor: "local" as const,
      cadence: plist ? cadenceOf(plist.path) : "—",
      state: jobState,
      purpose: svc.purpose,
      category: svc.category,
    };
  });
}

// ── cloud (Cloudflare) ───────────────────────────────────────────────────────

function cloudJobs(): ScheduledJob[] {
  return cloudCronJobsAt(CLOUD_WORKERS);
}

// ── collector exports ────────────────────────────────────────────────────────
//
// This file is a LIBRARY, not a Pulse module. The scheduled-task surface lives
// at /assistant (Tasks tab), which already owns cron CRUD and a source model.
// Standing up a second endpoint here would have re-created the fragmentation
// this work exists to remove, so these collectors feed `aggregateTasks()`.

export { localJobs, cloudJobs };
