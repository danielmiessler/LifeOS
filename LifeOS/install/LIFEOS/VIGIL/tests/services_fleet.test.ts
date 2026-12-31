import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VigilEvent } from "../../REPLAY/lib/refuse";
import { FLEET_SUPERVISE_PREFIX } from "../../TOOLS/lib/FleetSupervisors";
import { discoverAdapters } from "../adapters/index";
import * as services from "../adapters/services";
import * as exits from "../adapters/services_exit";
import { diff, live, read, silenceLimitMs, type Snapshot, type Supervisor } from "../adapters/services_fleet";
import { DEFAULT_POLICY } from "../Policy";
import { route, type SentStory } from "../Route";

const MIN = 60_000, T0 = Date.UTC(2030, 0, 1);
const iso = (min: number) => new Date(T0 + min * MIN).toISOString();
const sup = (over: Partial<Supervisor> = {}): Supervisor => ({ repo: "acme/shop", health: "ok", pid: 4242, alive: true, startedAt: iso(0), lastPassAt: iso(1), stopped: false, intervalSec: 300, ...over });

/** Five-minute ticks from minute `from` to `to`, each reading what `at` says is on disk then. */
function ticks(from: number, to: number, at: (min: number) => Supervisor, prev?: Snapshot) {
  const events: { min: number; event: VigilEvent }[] = [];
  for (let min = from; min <= to; min += 5) {
    const next: Snapshot = { at: iso(min), supervisors: { "acme-shop": at(min) } };
    for (const event of diff(prev, next)) events.push({ min, event });
    prev = structuredClone(next);
  }
  return { events, prev: prev! };
}
/** A supervisor that finishes a pass every 6 minutes until `until`. */
const passing = (min: number, until = Infinity) => iso(Math.floor(Math.min(min, until) / 6) * 6);

test("a crashed supervisor raises one high event within half an hour, and one info event when it is back", () => {
  const down = ticks(0, 14 * 60, min => sup({ lastPassAt: passing(min, 60), alive: min < 60 }));
  expect(down.events).toHaveLength(1);
  const [{ min, event }] = down.events as [{ min: number; event: VigilEvent }];
  expect(event).toMatchObject({ source: "services", severity: "high" });
  expect(event.title).toContain("acme/shop");
  expect(event.summary).toContain("process 4242 is gone");
  expect(min).toBeGreaterThan(70);
  expect(min).toBeLessThanOrEqual(90);

  const back = ticks(14 * 60 + 5, 15 * 60, min => sup({ pid: 99, startedAt: iso(14 * 60), lastPassAt: passing(min) }), down.prev);
  expect(back.events.map(e => e.event.severity)).toEqual(["info"]);
  expect(back.events[0]!.event.title).toContain("back");
});

test("a pass that runs long stays quiet while its supervisor lives, and a hung one is reported", () => {
  expect(silenceLimitMs(sup())).toBe(50 * MIN);
  expect(silenceLimitMs(sup({ alive: false }))).toBe(15 * MIN);
  expect(ticks(0, 120, min => sup({ lastPassAt: min < 65 ? iso(20) : passing(min) })).events).toEqual([]);
  const hung = ticks(0, 300, () => sup({ lastPassAt: iso(20) })).events;
  expect(hung.map(e => [e.min, e.event.severity])).toEqual([[75, "high"]]);
  expect(hung[0]!.event.summary).toContain("process 4242 is still running");
});

test("a clean stop says nothing, however long it lasts, and clears an outage without a recovery event", () => {
  expect(ticks(0, 600, min => sup({ lastPassAt: passing(min, 30), stopped: min >= 30, alive: min < 30 })).events).toEqual([]);
  const down = ticks(0, 120, () => sup({ alive: false }));
  expect(down.events).toHaveLength(1);
  const stopped = ticks(125, 130, () => sup({ alive: false, stopped: true }), down.prev);
  expect(stopped.events).toEqual([]);
  expect(ticks(135, 140, min => sup({ startedAt: iso(131), lastPassAt: iso(min) }), stopped.prev).events).toEqual([]);
});

test("a supervisor that restarts over and over without finishing a pass is still down", () => {
  const { events } = ticks(0, 300, min => min < 30 ? sup({ lastPassAt: passing(min) }) : sup({ pid: min, startedAt: iso(min), lastPassAt: undefined }));
  expect(events.map(e => e.event.severity)).toEqual(["high"]);
  expect(events[0]!.min).toBeLessThanOrEqual(85);
});

test("after a clean stop the next start gets the whole limit for its first pass", () => {
  const stopped = ticks(0, 200, () => sup({ stopped: true, alive: false }));
  expect(ticks(205, 250, () => sup({ startedAt: iso(204), lastPassAt: undefined }), stopped.prev).events).toEqual([]);
});

test("time Vigil itself was off or the machine slept does not count, so a supervisor that comes back with it is quiet", () => {
  const before = ticks(0, 60, min => sup({ lastPassAt: passing(min) })).prev;
  expect(ticks(14 * 60, 15 * 60, min => sup({ lastPassAt: min < 14 * 60 + 10 ? iso(60) : passing(min) }), before).events).toEqual([]);
  const dead = ticks(14 * 60, 15 * 60, () => sup({ lastPassAt: iso(60), alive: false }), before).events;
  expect(dead.map(e => e.min)).toEqual([14 * 60 + 20]);
  expect(ticks(0, 5, () => sup({ lastPassAt: iso(-900), alive: false })).events).toEqual([]);
});

test("a second outage inside 72 hours is news again, not a repeat of the first", () => {
  const first = ticks(0, 60, () => sup({ alive: false }));
  const back = ticks(65, 70, min => sup({ lastPassAt: iso(min) }), first.prev);
  const second = ticks(75, 120, () => sup({ lastPassAt: iso(70), alive: false }), back.prev);
  const [a, b] = [first.events[0]!.event, second.events[0]!.event];
  expect(a.dedup_key).not.toBe(b.dedup_key);
  const now = new Date(T0 + 120 * MIN);
  const sent: SentStory[] = [{ key: a.dedup_key.replace(/:[^:]*T.*$/, ""), ts: iso(60), severity: "high" }];
  const decide = (event: VigilEvent) => route([event], { policy: DEFAULT_POLICY, recentTexts: [], now, sentStories: sent })[0]!.action;
  expect(decide({ ...b, meta: undefined })).toBe("held");
  expect(decide(b)).toBe("text");
});

test("back needs a living supervisor and a pass finished since the outage", () => {
  const dead = (lastPassAt: string) => sup({ alive: false, lastPassAt });
  const down = ticks(0, 20, () => dead(iso(0)));
  expect(down.events.map(e => [e.min, e.event.severity])).toEqual([[20, "high"]]);
  // A restarted one finished a pass at minute 21 and crashed before the next read.
  const crashed = ticks(25, 60, () => dead(iso(21)), down.prev);
  expect(crashed.events).toEqual([]);
  const started = ticks(65, 70, () => sup({ pid: 99, startedAt: iso(62), lastPassAt: undefined }), crashed.prev);
  expect(started.events).toEqual([]);
  const back = ticks(75, 90, min => sup({ pid: 99, startedAt: iso(62), lastPassAt: passing(min) }), started.prev);
  expect(back.events.map(e => [e.min, e.event.severity])).toEqual([[75, "info"]]);
});

test("a stale pass does not end an outage", () => {
  const down = ticks(0, 20, () => sup({ alive: false, lastPassAt: iso(0) }));
  // It restarted, finished a pass at minute 21 and hung while Vigil itself was off.
  const late = ticks(100, 145, () => sup({ pid: 99, lastPassAt: iso(21) }), down.prev);
  expect(late.events).toEqual([]);
  const back = ticks(150, 155, min => sup({ pid: 99, lastPassAt: iso(min) }), late.prev);
  expect(back.events.map(e => [e.min, e.event.severity])).toEqual([[150, "info"]]);
});

test("a supervisor told to stop may finish its pass for an hour, and is reported when it never does", () => {
  const stopping = (min: number) => sup({ lastPassAt: iso(1), ...(min >= 30 && { stopRequestedAt: iso(30) }) });
  expect(ticks(0, 90, stopping).events).toEqual([]);
  expect(ticks(0, 300, stopping).events.map(e => [e.min, e.event.severity])).toEqual([[95, "high"]]);
  // Stopped and started again between two reads: the new one gets the whole limit for its first pass.
  const again = ticks(95, 140, () => sup({ pid: 99, startedAt: iso(92), lastPassAt: undefined }), ticks(0, 90, stopping).prev);
  expect(again.events).toEqual([]);
  // The new one runs, but has not written its health yet: the file still tells of the old one.
  const unwritten = ticks(80, 88, () => sup({ alive: false, lastPassAt: iso(1), stopRequestedAt: iso(30), stoppedAt: iso(78) }), ticks(0, 75, stopping).prev);
  expect(unwritten.events).toEqual([]);
  expect(ticks(35, 300, stopping).events.map(e => e.min)).toEqual([95]);
  // The machine slept from minute 40 to 85 during the stop.
  expect(ticks(85, 95, stopping, ticks(35, 40, stopping).prev).events).toEqual([]);
});

test("a supervisor whose passes all fail is reported, with the exit code of the last one", () => {
  const { events } = ticks(0, 120, () => sup({ lastPassAt: iso(1), lastRc: 1 }));
  expect(events).toHaveLength(1);
  expect(events[0]!.event.summary).toContain("its last pass exited 1");
});

test("an installed service without a health file is reported down once, after the grace period", () => {
  const none = () => sup({ health: "missing", pid: undefined, alive: false, startedAt: undefined, lastPassAt: undefined });
  const { events } = ticks(0, 300, none);
  expect(events.map(e => [e.min, e.event.severity])).toEqual([[20, "high"]]);
  expect(events[0]!.event.title).toBe("Fleet supervisor for acme/shop is down");
  expect(events[0]!.event.summary).toContain("no health file");
});

test("a start that fails after an earlier clean stop is a new outage, reported after its own grace period", () => {
  const first = ticks(0, 30, () => sup({ alive: false, lastPassAt: iso(0) }));
  const stopped = ticks(35, 600, () => sup({ alive: false, stopped: true, lastPassAt: iso(0), stoppedAt: iso(32) }), first.prev);
  const failing = ticks(605, 900, () => sup({ alive: false, lastPassAt: iso(0), stoppedAt: iso(32) }), stopped.prev);
  expect([first.events.length, stopped.events.length]).toEqual([1, 0]);
  expect(failing.events.map(e => [e.min, e.event.severity])).toEqual([[625, "high"]]);
  expect(failing.events[0]!.event.summary).toContain("has not started since");
  expect(failing.events[0]!.event.dedup_key).not.toBe(first.events[0]!.event.dedup_key);
});

test("a damaged health file is reported as unreadable after the grace period, and a supervisor that repairs it is back", () => {
  const bad = ticks(0, 120, min => min < 30 ? sup({ lastPassAt: passing(min) }) : sup({ health: "unreadable", pid: undefined, alive: false, startedAt: undefined, lastPassAt: undefined }));
  expect(bad.events.map(e => [e.min, e.event.severity])).toEqual([[50, "high"]]);
  expect(bad.events[0]!.event.title).toContain("unreadable");
  expect(ticks(125, 130, min => sup({ lastPassAt: passing(min) }), bad.prev).events.map(e => e.event.severity)).toEqual(["info"]);
});

test("the general service readers leave the per-repo supervisors to this one and keep every other service", () => {
  const labels = [`${FLEET_SUPERVISE_PREFIX}acme-shop`, "com.lifeos.sample"];
  const expected = labels.map(label => ({ label, title: label, purpose: "p", category: "jobs", optIn: true }));
  const missing = services.diff({ at: iso(0), expected, loaded: labels }, { at: iso(5), expected, loaded: [] });
  expect(missing.map(e => e.ref)).toEqual(["com.lifeos.sample"]);
  const jobs = (status: number) => Object.fromEntries(labels.map(label => [label, { pid: false, status }]));
  expect(exits.diff({ at: iso(0), jobs: jobs(0) }, { at: iso(5), jobs: jobs(1) }).map(e => e.ref)).toEqual(["com.lifeos.sample"]);
});

let dir: string;
const env = { state: process.env.VIGIL_STATE_DIR };
beforeEach(() => { dir = mkdtempSync(join(import.meta.dir, ".services-fleet-test-")); process.env.VIGIL_STATE_DIR = join(dir, "vigil"); });
afterEach(() => {
  if (env.state === undefined) delete process.env.VIGIL_STATE_DIR; else process.env.VIGIL_STATE_DIR = env.state;
  rmSync(dir, { recursive: true, force: true });
});
const file = (name: string, body: unknown) => writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));

const healthOf = (slug: string) => join(dir, `supervise-${slug}.health.json`);
const unit = (slug: string, repo: string) => ({ label: FLEET_SUPERVISE_PREFIX + slug, slug, repo, health: healthOf(slug) });
type Job = { pid: boolean; status: number };
const jobs = (bySlug: Record<string, Job>) => async () => ({ at: iso(0), jobs: Object.fromEntries(Object.entries(bySlug).map(([slug, job]) => [FLEET_SUPERVISE_PREFIX + slug, job])) });
const RUNNING: Job = { pid: true, status: 0 }, CLEAN: Job = { pid: false, status: 0 }, FAILED: Job = { pid: false, status: 1 };

test("only installed services are read, and one bad health file does not hide the others", async () => {
  // Blocks on its open stdin, under the command line a supervisor has.
  const alive = Bun.spawn(["/bin/sh", "-c", "read line", "Fleet.ts", "orchestrate", "supervise", "--repo", "acme/shop"], { stdin: "pipe" });
  try {
    file("supervise-acme-shop.health.json", { repo: "acme/shop", pid: alive.pid, startedAt: iso(0), intervalSec: 60, passes: 3, lastPassAt: iso(9), lastReportAt: iso(6), lastRc: 1, stopRequestedAt: iso(8) });
    file("supervise-acme-bad.health.json", "{\"repo\": \"acme/b");
    file("supervise-acme-odd.health.json", { repo: "acme/odd" });
    file("supervise-acme-hand.health.json", { repo: "acme/hand", pid: 1, startedAt: iso(0), intervalSec: 300, passes: 0 });
    const installed = [unit("acme-shop", "acme/shop"), unit("acme-bad", "acme/bad"), unit("acme-odd", "acme/odd"), unit("acme-new", "acme/new")];
    const { supervisors } = await live(installed, jobs({ "acme-shop": RUNNING, "acme-bad": RUNNING, "acme-odd": RUNNING, "acme-new": FAILED }));
    expect(Object.keys(supervisors)).toEqual(["acme-shop", "acme-bad", "acme-odd", "acme-new"]);
    expect(supervisors["acme-shop"]).toMatchObject({ repo: "acme/shop", health: "ok", pid: alive.pid, alive: true, lastPassAt: iso(6), lastRc: 1, stopRequestedAt: iso(8), stopped: false, intervalSec: 60 });
    expect(supervisors["acme-bad"]).toMatchObject({ repo: "acme/bad", health: "unreadable", alive: false, stopped: false });
    expect(supervisors["acme-odd"]).toMatchObject({ repo: "acme/odd", health: "unreadable", alive: false, stopped: false });
    expect(supervisors["acme-new"]).toMatchObject({ repo: "acme/new", health: "missing", alive: false, stopped: false });
  } finally { alive.stdin.end(); await alive.exited; }
});

test("with nothing installed the service manager is not asked, whatever health files are left", async () => {
  file("supervise-acme-hand.health.json", { repo: "acme/hand", pid: 1, startedAt: iso(0), intervalSec: 300, passes: 0 });
  expect((await live([], async () => { throw new Error("asked"); })).supervisors).toEqual({});
});

test("a process that took over a dead supervisor's pid is not the supervisor", async () => {
  file("supervise-acme-shop.health.json", { repo: "acme/shop", pid: process.pid, startedAt: iso(0), intervalSec: 300, passes: 1, lastPassAt: iso(6) });
  expect((await live([unit("acme-shop", "acme/shop")], jobs({ "acme-shop": FAILED }))).supervisors["acme-shop"]!.alive).toBe(false);
});

test("the service manager decides what a clean stop is, and stoppedAt only speaks for a service that is not loaded", async () => {
  const stopped = async (stoppedAt: string | undefined, job: Job | undefined) => {
    file("supervise-acme-shop.health.json", { repo: "acme/shop", pid: 999_999, startedAt: iso(0), intervalSec: 300, passes: 1, lastPassAt: iso(6), stoppedAt });
    return (await live([unit("acme-shop", "acme/shop")], jobs(job ? { "acme-shop": job } : {}))).supervisors["acme-shop"]!.stopped;
  };
  expect(await stopped(iso(9), CLEAN)).toBe(true);
  expect(await stopped(iso(9), undefined)).toBe(true);
  // A start at a later login that failed, or that runs without having written health yet.
  expect(await stopped(iso(9), FAILED)).toBe(false);
  expect(await stopped(iso(9), { pid: true, status: 1 })).toBe(false);
  expect(await stopped(iso(9), RUNNING)).toBe(false);
  // The service was stopped on purpose; a copy run by hand left the file.
  expect(await stopped(undefined, CLEAN)).toBe(true);
  expect(await stopped(undefined, undefined)).toBe(false);
});

test("the tick runs it as part of the services source", async () => {
  expect(discoverAdapters(join(import.meta.dir, "..", "adapters")).files.services).toContain("services_fleet");
  mkdirSync(join(dir, "vigil"), { recursive: true });
  expect(Array.isArray(await read())).toBe(true);
});
