/** Fleet supervisors installed as login services that stopped passing; posts as source "services", so it reads under that adapter. Reports only, never restarts one. @version 0.0.1.0 @vigil-adapter part-of services */
import { readFileSync } from "node:fs";
import type { VigilEvent } from "../../REPLAY/lib/refuse";
import { installedSupervisors } from "../../TOOLS/lib/FleetSupervisors";
import { clock, event, need, withCursor } from "./common";
import { live as launchJobs } from "./services_exit";

/** What the health file says; `missing` and `unreadable` carry nothing but the default interval. `lastPassAt` is the last pass that printed its report. */
type Health = { health: "ok" | "missing" | "unreadable"; pid?: number; startedAt?: string; lastPassAt?: string; lastRc?: number; stopRequestedAt?: string; stoppedAt?: string; intervalSec: number };
/** `pass`, `watchedSince` and `down` are what diff carries from one read to the next. */
export type Supervisor = Health & { repo: string; alive: boolean; stopped: boolean; pass?: string; watchedSince?: string; down?: string };
export type Snapshot = { at: string; supervisors: Record<string, Supervisor> };

const MIN = 60_000;
/** Nothing in supervise.ts bounds a pass, so a live one gets longer than Fleet's longest single step (linking a repo's dependencies, 40 minutes). */
const LONG_PASS_MS = 45 * MIN;
/** A dead process cannot finish a pass; this only covers the login service bringing it back. */
const RESTART_MS = 10 * MIN;
/** How long the service manager lets a stopping supervisor finish its pass (FLEET/InstallSupervise.ts). */
const STOPPING_MS = 60 * MIN;
/** Reads further apart than this mean the machine slept or was off, and no supervisor could pass then either. */
const READ_GAP_MS = 15 * MIN;
/** The longest interval supervise.ts takes, for a service whose health file does not say. */
const MAX_INTERVAL_SEC = 300;

export const silenceLimitMs = (s: Supervisor): number => s.intervalSec * 1000 + (s.alive ? LONG_PASS_MS : RESTART_MS);

// A later outage is news even inside the hold on repeats, so each event supersedes the earlier story.
const post = (slug: string, state: string, severity: VigilEvent["severity"], title: string, summary: string, occurrence: string): VigilEvent =>
  ({ ...event("services", `fleet-supervise.${slug}`, state, severity, title, summary, "infra", null, occurrence), meta: { supersedes: true } });

function cause(s: Supervisor): string {
  if (s.health === "missing") return "the service is installed but has written no health file, so it most likely fails at start";
  if (s.health === "unreadable") return "its health file cannot be read, so Vigil cannot tell whether it runs";
  if (s.alive) return `process ${s.pid} is still running, so ${s.lastRc ? `its passes fail (its last pass exited ${s.lastRc}) or one hangs` : "the pass may hang"}`;
  if (s.stoppedAt) return `it was stopped on purpose at ${clock(s.stoppedAt)} and has not started since, though its service tried`;
  return `process ${s.pid} is gone, and it was not stopped on purpose`;
}

/** Carries each supervisor's last pass across restarts, so one that restarts forever without finishing a pass still counts as down. */
export function diff(prev: Snapshot | undefined, next: Snapshot): VigilEvent[] {
  const now = Date.parse(next.at), asleep = !prev || now - Date.parse(prev.at) > READ_GAP_MS;
  return Object.entries(next.supervisors).flatMap(([slug, s]) => {
    const was = prev?.supervisors[slug];
    s.pass = s.lastPassAt ?? was?.pass ?? s.startedAt ?? next.at;
    if (s.stopped) return [];
    if (s.alive && s.stopRequestedAt && now - Date.parse(s.stopRequestedAt) <= STOPPING_MS) { s.down = was?.down; s.watchedSince = asleep ? next.at : was?.watchedSince ?? next.at; return []; }
    const healthLost = s.health !== "ok" && was?.health === "ok";
    const stopEnded = !!was?.stopRequestedAt && (!s.stopRequestedAt || (!!s.stoppedAt && !was.stoppedAt));
    s.watchedSince = asleep || healthLost || stopEnded ? next.at : was?.watchedSince ?? next.at;
    if (was?.down) {
      if (s.alive && s.lastPassAt && Date.parse(s.lastPassAt) > Date.parse(was.down) && now - Date.parse(s.lastPassAt) <= silenceLimitMs(s))
        return [post(slug, "back", "info", `Fleet supervisor for ${s.repo} is back`, `It finished a pass at ${clock(s.lastPassAt)}. Vigil reported it down at ${clock(was.down)}.`, s.lastPassAt)];
      s.down = was.down;
      return [];
    }
    const quietSince = Date.parse(s.pass) > Date.parse(s.watchedSince) ? s.pass : s.watchedSince;
    if (now - Date.parse(quietSince) <= silenceLimitMs(s)) return [];
    s.down = next.at;
    const title = s.health === "unreadable" ? `Fleet supervisor for ${s.repo} has an unreadable health file` : `Fleet supervisor for ${s.repo} is down`;
    // quietSince, not the last pass: an outage after a clean stop can share its last pass with the one before, and would be dropped as a repeat.
    return [post(slug, "down", "high", title,
      `No finished pass seen since ${clock(s.pass)}: ${cause(s)}. Fleet starts and merges nothing for ${s.repo} while it is down. Look: LIFEOS/MEMORY/STATE/fleet/supervise-${slug}.health.json and the log beside it.`, quietSince)];
  });
}

/** True while `pid` is a supervisor. After a reboot the pid of a dead one often belongs to another program. */
function supervising(pid: number): boolean {
  const r = Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
  if (r.exitCode === null) throw new Error("ps gave no answer");
  return r.stdout.toString().includes(" orchestrate supervise ");
}

const time = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

function readHealth(path: string | undefined): Health {
  try {
    const h = path === undefined ? undefined : JSON.parse(readFileSync(path, "utf8"));
    need(Number.isInteger(h?.pid) && h.pid > 0 && time(h.startedAt) && h.intervalSec > 0 && [h.lastReportAt, h.stopRequestedAt, h.stoppedAt].every(t => t === undefined || time(t)), "supervisor health");
    return { health: "ok", pid: h.pid, startedAt: h.startedAt, lastPassAt: h.lastReportAt, lastRc: h.lastRc, stopRequestedAt: h.stopRequestedAt, stoppedAt: h.stoppedAt, intervalSec: h.intervalSec };
  } catch (error) {
    return { health: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", intervalSec: MAX_INTERVAL_SEC };
  }
}

export async function live(installed = installedSupervisors(), jobsNow: () => Promise<Pick<Awaited<ReturnType<typeof launchJobs>>, "jobs">> = launchJobs): Promise<Snapshot> {
  const jobs = installed.length ? (await jobsNow()).jobs : {};
  const supervisors = Object.fromEntries(installed.map(({ label, slug, repo, health }): [string, Supervisor] => {
    const h = readHealth(health), job = jobs[label];
    // A supervisor exits 0 only when it was told to stop. A health file cannot say that a later start failed.
    const stopped = job ? !job.pid && job.status === 0 : h.stoppedAt !== undefined;
    return [slug, { ...h, repo: repo ?? slug, alive: h.pid !== undefined && supervising(h.pid), stopped }];
  }));
  return { at: new Date().toISOString(), supervisors };
}

export const read = () => withCursor("services_fleet", () => live(), diff);
