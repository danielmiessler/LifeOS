import { afterAll, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FLEET_TEST_OFFLINE = "1";
await import("./offline");
const records = await import("../lib/run-record");
const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-status-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const install = join(root, "LIFEOS"), task = join(root, "task");
mkdirSync(task, { recursive: true });
const bin = join(root, ".bun/bin");
mkdirSync(bin, { recursive: true });
// StartupContext refuses to build an agent card without this doc.
mkdirSync(join(root, ".claude/LIFEOS/DOCUMENTATION/Agents"), { recursive: true });
writeFileSync(join(root, ".claude/LIFEOS/DOCUMENTATION/Agents/AgentSystem.md"), "# Agents\n\n## Agent card\n\nA test worker.\n");
const env = { NODE_ENV: "test", HOME: root, LIFEOS_DIR: install, FLEET_TEST_OFFLINE: "1", PATH: bin + ":/usr/bin:/bin",
  FLEET_ROSTER: join(root, "roster.json") };
const host = { name: "box1", ssh: "box1" };
writeFileSync(env.FLEET_ROSTER, JSON.stringify({ machines: [{ ...host, owned: true, os: "linux", enrolled: new Date().toISOString() }] }));
writeFileSync(join(bin, "ssh"), `#!/bin/sh
for command do :; done
systemctl() {
  case "$*" in
    *fleet-run-detached-run.service*) echo ActiveState=active ;;
    *fleet-run-unreachable-run.service*) return 1 ;;
    *) echo LoadState=not-found; echo ActiveState=inactive ;;
  esac
}
eval "$command"`, { mode: 0o700 });
const settings = { agent: "Sol", model: "m", effort: "high", net: "off" as const, timeoutMs: 60000 };
const startMs = Date.parse("2026-12-18T09:30:00.000Z");

const cli = [process.execPath, "--no-install", "--no-env-file", "--preload", join(import.meta.dir, "offline.ts"), join(import.meta.dir, "../../TOOLS/Worker.ts")];
function worker(args: string[], stdin: string | number = "") {
  const r = Bun.spawnSync([...cli, ...args], { cwd: task, env, stdin: typeof stdin === "number" ? stdin : Buffer.from(stdin), timeout: 20000 });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function status(slug: string) {
  const r = worker(["status", slug]);
  expect(r.code, r.err).toBe(0);
  return JSON.parse(r.out);
}

/** A slug whose Sol run took the run lock and saved its record; the lock stays held by this process until released. */
function started(slug: string, extra: Partial<import("../lib/run-record").RunRecord> = {}) {
  const dir = join(install, "MEMORY", "WORK", slug);
  mkdirSync(dir, { recursive: true });
  const lock = records.lockRun(dir, "Sol");
  const record = records.runRecordFor({ host, id: `${slug}-run`, bytes: 0, shipped: [], stayed: [], runner: "codex" }, settings,
    { cwd: task, build: true, binding: null, startMs, startCommit: null, eventsStart: 0, localBytes: 0, promptBytes: 4 });
  records.saveRun(lock.path, { ...record, ...extra });
  writeFileSync(join(dir, "sol-events.jsonl"), '{"type":"thread.started"}\n');
  return { dir, lock, events: join(dir, "sol-events.jsonl") };
}

function snapshot(dir: string) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name), s = statSync(path);
    return { name, mtimeMs: s.mtimeMs, body: readFileSync(path, "utf8") };
  });
}

test("a second launch on a slug whose run is live is refused with its pid, host and start, and writes nothing", () => {
  const run = started("live");
  try {
    const before = snapshot(run.dir);
    const r = worker(["sol", "--slug", "live", "--cwd", task, "--host", "box1"], "do the task");
    expect(r.code).toBe(3);
    expect(r.out).toBe("");
    const lines = r.err.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("already running");
    expect(lines[0]).toContain(`pid ${process.pid}`);
    expect(lines[0]).toContain("host box1");
    expect(lines[0]).toContain("started 2026-12-18T09:30:00.000Z");
    expect(snapshot(run.dir)).toEqual(before);
    expect(existsSync(join(run.dir, "sol-result.json"))).toBe(false);
  } finally { run.lock.release(); }
});

test("status reports a live run as running, with the lock holder's pid and the record's host and start", () => {
  const run = started("going");
  try {
    expect(status("going")).toEqual({ state: "running", pid: process.pid, host: "box1", startedAt: "2026-12-18T09:30:00.000Z",
      lastEventAt: statSync(run.events).mtime.toISOString() });
  } finally { run.lock.release(); }
});

test("status reports a run with a final verdict as finished, from its record or, once that is cleaned, its result file", () => {
  const published = started("published", { collected: { limited: false, timedOut: false, sessionsDir: null, fault: null }, streamEnded: true,
    published: { verdict: "success", digest: "a".repeat(64) } });
  published.lock.release();
  expect(status("published")).toMatchObject({ state: "finished", pid: null, host: "box1", startedAt: "2026-12-18T09:30:00.000Z", verdict: "success" });

  const cleaned = started("cleaned");
  cleaned.lock.release();
  rmSync(join(cleaned.dir, "fleet-run.json"));
  writeFileSync(join(cleaned.dir, "sol-result.json"), JSON.stringify({ verdict: "error", final_message: "" }));
  expect(status("cleaned")).toMatchObject({ state: "finished", pid: null, verdict: "error" });
});

test("status reports a missing box unit as dead and a slug never run as none", () => {
  const run = started("crashed");
  run.lock.release();
  const dead = status("crashed");
  expect(dead).toEqual({ state: "dead", pid: null, host: "box1", startedAt: "2026-12-18T09:30:00.000Z", lastEventAt: statSync(run.events).mtime.toISOString() });

  expect(status("never")).toEqual({ state: "none", pid: null, host: null, startedAt: null, lastEventAt: null });
  expect(existsSync(join(install, "MEMORY", "WORK", "never"))).toBe(false);
});

function refusedBeforeStdin(slug: string, dir: string, flags: string[]) {
  const before = snapshot(dir), file = join(root, "brief");
  writeFileSync(file, "second task");
  const fd = openSync(file, "r");
  try {
    const r = worker(["sol", "--slug", slug, "--cwd", task, ...flags], fd);
    expect(r.code, r.err).toBe(3);
    expect(r.err).toContain("already running");
    expect(readFileSync(fd, "utf8")).toBe("second task");
    expect(snapshot(dir)).toEqual(before);
  } finally { closeSync(fd); }
}

test("a detached box unit keeps the slug live without writing a new pid or consuming stdin", () => {
  const run = started("detached");
  run.lock.release();
  const before = snapshot(run.dir);
  expect(status("detached")).toMatchObject({ state: "running", pid: null, host: "box1" });
  expect(snapshot(run.dir)).toEqual(before);
  refusedBeforeStdin("detached", run.dir, ["--host", host.name]);
  refusedBeforeStdin("detached", run.dir, []);
  rmSync(join(run.dir, "fleet-run-sol.json.lock"));
  expect(status("detached")).toMatchObject({ state: "running", pid: null, host: "box1" });
  expect(existsSync(join(run.dir, "fleet-run-sol.json.lock"))).toBe(false);
});

test("an inconclusive probe does not declare the run dead or replace its pid", () => {
  const run = started("unreachable");
  run.lock.release();
  const before = snapshot(run.dir);
  for (const args of [["status", "unreachable"], ["sol", "--slug", "unreachable", "--cwd", task]]) {
    const result = worker(args);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("cannot determine Fleet run");
    expect(result.out).toBe("");
  }
  expect(snapshot(run.dir)).toEqual(before);
});

test("a local worker owns the shared paths until it publishes its result", async () => {
  writeFileSync(join(bin, "codex"), `#!/bin/sh
set -eu
if [ "$1" = sandbox ]; then
  while [ "$#" -gt 2 ]; do shift; done
  echo "LIFEOS_PROBE_RAN r=\${1:+1} w=\${2:+1}"
  exit
fi
while [ "$1" != -o ]; do shift; done
cat >/dev/null
echo '{"type":"thread.started"}'
touch ready
while [ ! -f release ]; do sleep 0.05; done
echo done > "$2"
echo '{"type":"turn.completed"}'`, { mode: 0o700 });
  const child = Bun.spawn([...cli, "sol", "--slug", "local", "--cwd", task], {
    cwd: task, env, stdin: Buffer.from("first task"), stdout: "pipe", stderr: "pipe", timeout: 10000 });
  const dir = join(install, "MEMORY", "WORK", "local");
  try {
    for (let i = 0; i < 150 && child.exitCode === null && !existsSync(join(task, "ready")); i++) await Bun.sleep(20);
    expect(existsSync(join(task, "ready")), child.exitCode === null ? "" : await new Response(child.stderr).text()).toBe(true);
    expect(status("local")).toMatchObject({ state: "running", pid: child.pid });
    refusedBeforeStdin("local", dir, []);
    refusedBeforeStdin("local", dir, ["--host", host.name]);
  } finally {
    writeFileSync(join(task, "release"), "");
    await child.exited;
  }
  expect(status("local")).toMatchObject({ state: "finished", pid: null, verdict: "success" });
}, 15000);

test("a local Gemini result is visible even when the helper exits before starting a model", () => {
  const r = worker(["neon", "--slug", "early", "--cwd", join(task, "missing")], "first task");
  expect(r.code, r.err).toBe(2);
  expect(status("early")).toMatchObject({ state: "finished", pid: null, verdict: process.platform === "darwin" ? "refused" : "unavailable" });
});

test("a launch after the run ended is not refused by the check", async () => {
  const run = started("ended");
  run.lock.release();
  expect(worker(["sol", "--slug", "ended", "--cwd", task]).err).toContain("it was empty");
  writeFileSync(join(run.dir, "sol-result.json"), JSON.stringify({ verdict: "success" }));
  const { launchRefusal } = await import("../../TOOLS/Worker");
  expect(await launchRefusal(run.dir, "Sol", "ended")).toBeNull();
});

/** The run's folder on the box, as staging or a finished unit leaves it. */
function onTheBox(slug: string, files: string[] = []) {
  const remote = join(root, "fleet", "worker", `${slug}-run`);
  mkdirSync(remote, { recursive: true });
  for (const name of files) writeFileSync(join(remote, name), "0");
}

test("a staging run left with no coordinator and no activity past the staging limit is dead, and a launch proceeds", () => {
  const old = new Date(Date.now() - 3 * 3_600_000);
  const run = started("abandoned", { startMs: old.getTime() });
  run.lock.release();
  utimesSync(run.events, old, old);
  onTheBox("abandoned");
  expect(status("abandoned")).toEqual({ state: "dead", pid: null, host: "box1", startedAt: old.toISOString(), lastEventAt: old.toISOString() });
  expect(worker(["sol", "--slug", "abandoned", "--cwd", task]).err).toContain("it was empty");
});

test("a launch with a real brief after status calls the run dead keeps the dead record aside and runs", () => {
  const old = new Date(Date.now() - 3 * 3_600_000);
  const run = started("abandoned-launch", { startMs: old.getTime() });
  run.lock.release();
  utimesSync(run.events, old, old);
  onTheBox("abandoned-launch");
  expect(status("abandoned-launch")).toMatchObject({ state: "dead", host: "box1" });
  writeFileSync(join(bin, "codex"), `#!/bin/sh
set -eu
if [ "$1" = sandbox ]; then
  while [ "$#" -gt 2 ]; do shift; done
  echo "LIFEOS_PROBE_RAN r=\${1:+1} w=\${2:+1}"
  exit
fi
while [ "$1" != -o ]; do shift; done
cat >/dev/null
echo '{"type":"thread.started"}'
echo done > "$2"
echo '{"type":"turn.completed"}'`, { mode: 0o700 });
  const r = worker(["sol", "--slug", "abandoned-launch", "--cwd", task], "second task");
  expect(r.err).not.toContain("reattach the previous");
  expect(r.code, r.err).toBe(0);
  expect(status("abandoned-launch")).toMatchObject({ state: "finished", verdict: "success" });
  const aside = readdirSync(run.dir).filter(name => /^fleet-run\.json\.stale-\d+$/.test(name));
  expect(aside).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(run.dir, aside[0]!), "utf8")).runId).toBe("abandoned-launch-run");
});

test("a record that still blocks a launch names the reattach command for its run", () => {
  const dir = join(install, "MEMORY", "WORK", "unreaped");
  const run = started("unreaped");
  run.lock.release();
  expect(() => records.lockRun(dir, "Sol")).toThrow("reattach the previous Fleet run for Sol before starting another (fleet reattach unreaped-run)");
  expect(() => records.lockRun(dir, "Sol", undefined, "another-run")).toThrow("fleet reattach unreaped-run");
  expect(existsSync(join(dir, "fleet-run.json"))).toBe(true);
});

test("a staging run with recent activity stays running while its staging could still finish", () => {
  const run = started("staging", { startMs: Date.now() - 60_000 });
  run.lock.release();
  onTheBox("staging");
  expect(status("staging")).toMatchObject({ state: "running", pid: null, host: "box1" });
  refusedBeforeStdin("staging", run.dir, []);
});

test("a unit that finished on the box but was never collected reports finished and the reattach it needs", () => {
  const run = started("uncollected");
  run.lock.release();
  onTheBox("uncollected", ["out.jsonl", "exit"]);
  expect(status("uncollected")).toEqual({ state: "finished", pid: null, host: "box1", startedAt: "2026-12-18T09:30:00.000Z",
    lastEventAt: statSync(run.events).mtime.toISOString(), needs: "fleet reattach uncollected-run" });
});
