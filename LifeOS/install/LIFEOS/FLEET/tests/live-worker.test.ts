import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { saveRoster } from "../lib/roster";
import type { Transport } from "../lib/types";

process.env.FLEET_TEST_OFFLINE = "1";
await import("./offline");
const { launchFile, launchWorker, workerBuilds } = await import("../lib/live-worker");
const { lockRun, runRecordFor, saveRun } = await import("../lib/run-record");

const saved = { LIFEOS_DIR: process.env.LIFEOS_DIR, FLEET_ROSTER: process.env.FLEET_ROSTER };
const host = { name: "test", ssh: "box" };
let root: string, dir: string, box: string;
let status: string;
const calls: string[][] = [];
const stops: string[] = [];
const transport: Transport = (machine, command) => {
  expect(machine.name).toBe(host.name);
  expect(command).toContain("fleet-run-id1.service");
  if (command.startsWith("systemctl --user stop ")) stops.push(command);
  return { argv: ["/bin/sh", "-c", 'systemctl() { printf "%s\\n" "$STATUS"; }\n' + command], env: { HOME: root, STATUS: status } };
};
const builds = workerBuilds(transport, async (_, args) => { calls.push(args.slice(1)); });
const look = () => builds.look("slug", "opus");

beforeEach(() => {
  root = mkdtempSync(join(import.meta.dir, ".live-worker-"));
  process.env.LIFEOS_DIR = root;
  process.env.FLEET_ROSTER = join(root, "roster.json");
  saveRoster({ machines: [{ ...host, os: "linux", owned: true, enrolled: new Date().toISOString() }] });
  dir = builds.dir("slug");
  box = join(root, "fleet", "worker", "id1");
  mkdirSync(dir, { recursive: true });
  status = "LoadState=not-found\nActiveState=inactive";
  calls.length = 0;
  stops.length = 0;
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

test("a local change review on Sol reads the pinned local checkout without the Claude-only box flag", async () => {
  const { parseWorkerArgs, helperArgs } = await import("../../TOOLS/Worker");
  await builds.start({ slug: "slug", lane: "sol", cwd: dir, brief: "Review delta", host: "local", readOnly: true, localReview: true }, 3);
  const options = parseWorkerArgs(calls[0]!);
  expect(options).toMatchObject({ host: null, mode: "ask", cwd: dir });
  const helper = helperArgs(options, "Review delta");
  expect(helper).not.toContain("--worktree");
  expect(helper[helper.indexOf("--sandbox") + 1]).toBe("read-only");
});

test("a verification starts Worker on the proof host it was given", async () => {
  await builds.start({ slug: "slug", lane: "opus", cwd: dir, brief: "Verify", host: "boxa", readOnly: true, verifyReverse: "c".repeat(40) }, 3);
  const args = calls[0]!;
  expect(args.slice(args.indexOf("--host"), args.indexOf("--host") + 2)).toEqual(["--host", "boxa"]);
  expect(args).toContain("--worktree");
  expect(args).not.toContain("auto");
});

test("an OOM retry reaches the helper and survives parking", async () => {
  const { parseWorkerArgs, helperArgs } = await import("../../TOOLS/Worker");
  const { parseArgs, parkedArgv } = await import("../../TOOLS/CodexProgress");
  await builds.start({ slug: "slug", lane: "opus", cwd: dir, brief: "Repair", host: "auto", oomRetry: true }, 3);
  const args = parseArgs(helperArgs(parseWorkerArgs(calls[0]!), "Repair"));
  expect(args.oomRetry).toBe(true);
  expect(parseArgs(parkedArgv(args)).oomRetry).toBe(true);
});

test("a merge-in repair's clean base commit reaches the box's check spec and survives parking and reattach", async () => {
  const { parseWorkerArgs, helperArgs } = await import("../../TOOLS/Worker");
  const { parseArgs, parkedArgv, remoteBuildSpec } = await import("../../TOOLS/CodexProgress");
  const tip = "c".repeat(40);
  await builds.start({ slug: "slug", lane: "opus", cwd: dir, brief: "Repair", host: "auto", checkBase: tip }, 3);
  const options = parseWorkerArgs(calls[0]!);
  expect(options).toMatchObject({ worktree: true, mode: "build", checkBase: tip });
  const args = parseArgs(helperArgs(options, "Repair"));
  expect(args).toMatchObject({ worktree: true, sandbox: "workspace-write", checkBase: tip });
  expect(parseArgs(parkedArgv(args)).checkBase).toBe(tip);
  const record = runRecordFor({ host, id: "id1", runner: "claude", shipped: [], stayed: [], bytes: 0 }, args,
    { cwd: dir, build: true, binding: null, startMs: 1, startCommit: null, eventsStart: 0, localBytes: 0, promptBytes: 6, staging: true });
  expect(record.settings.checkBase).toBe(tip);
  const git = { url: "https://forge.invalid/team/project", root: dir, sub: ".", key: "a".repeat(16), base: "b".repeat(40), checkBase: tip };
  const spec = await remoteBuildSpec({ host: { ...host, linux: true }, id: "id1", git }, { model: "model", effort: "high", sandbox: "workspace-write" }, 9000);
  expect(spec.git).toEqual({ key: git.key, base: git.base, checkBase: tip, defaultBranch: undefined });
  expect(() => parseWorkerArgs([...calls[0]!.filter(a => a !== "--worktree"), "--mode", "ask"])).toThrow("--check-base needs a commit SHA and a worktree build");
  expect(() => parseArgs(helperArgs({ ...options, checkBase: "main" }, "Repair"))).toThrow("--check-base needs a commit SHA and a Fleet worktree build");
});

test("the real Worker arguments give a verification a read-only box worktree", async () => {
  const { parseWorkerArgs, helperArgs } = await import("../../TOOLS/Worker");
  const cwd = join(dir, "apps/app-b/server");
  await builds.start({ slug: "slug", lane: "opus", cwd, brief: "Verify", host: "auto", readOnly: true, verifyReverse: "c".repeat(40), verifyVite: ["apps/app-b"] }, 3);
  const options = parseWorkerArgs(calls[0]!);
  expect(options).toMatchObject({ host: "auto", worktree: true, mode: "ask", cwd });
  const helper = helperArgs(options, "Verify");
  expect(helper[helper.indexOf("--sandbox") + 1]).toBe("read-only");
  expect(helper[helper.indexOf("--prompt") + 1]).toBe("Verify\n");
  const { parseArgs, parkedArgv } = await import("../../TOOLS/CodexProgress");
  const args = parseArgs(helper);
  expect(args).toMatchObject({ cwd, worktree: true, sandbox: "read-only", verifyVite: ["apps/app-b"] });
  expect(parseArgs(parkedArgv(args)).verifyVite).toEqual(args.verifyVite);
  const record = runRecordFor({ host, id: "id1", runner: "claude", shipped: [], stayed: [], bytes: 0 }, args,
    { cwd, build: false, binding: null, startMs: 1, startCommit: null, eventsStart: 0, localBytes: 0, promptBytes: 7, staging: true });
  expect(args.verifyReverse).toBe("c".repeat(40));
  expect(parseArgs(parkedArgv(args)).verifyReverse).toBe(args.verifyReverse);
  expect(record.settings.verifyReverse).toBe(args.verifyReverse);
  expect(record.settings.verifyVite).toEqual(args.verifyVite);
});

test("a detached child holds the launch lock after its parent closes the descriptor", async () => {
  const lock = tryKernelLock(launchFile(dir));
  if (lock.status !== "held") throw new Error("lock unavailable");
  const ready = join(dir, "ready"), stop = join(dir, "stop");
  const child = `
    import { existsSync, writeFileSync } from "node:fs";
    const brief = await Bun.stdin.text();
    writeFileSync(${JSON.stringify(ready)}, brief);
    for (let i = 0; i < 300 && !existsSync(${JSON.stringify(stop)}); i++) await Bun.sleep(10);
  `;
  try {
    await launchWorker(dir, ["--no-env-file", "-e", child], lock.fd, "repair the cart");
    lock.release();
    for (let i = 0; i < 100 && !existsSync(ready); i++) await Bun.sleep(10);
    expect(await Bun.file(ready).text()).toBe("repair the cart");
    expect(await look()).toEqual({ kind: "staging" });
  } finally {
    lock.release();
    writeFileSync(stop, "");
  }
  for (let i = 0; i < 100 && (await look()).kind !== "gone"; i++) await Bun.sleep(10);
  expect((await look()).kind).toBe("gone");
});

test("only a launch protected by the inherited lock can be declared gone before the first box checkpoint", async () => {
  await expect(look()).rejects.toThrow("no verifiable Fleet launch");
  const lock = tryKernelLock(launchFile(dir));
  if (lock.status !== "held") throw new Error("lock unavailable");
  try {
    expect(await look()).toEqual({ kind: "staging" });
  } finally { lock.release(); }
  expect((await look()).kind).toBe("gone");
});

test("the production probe reads the recorded box and follows a detached unit without a PID or local result", async () => {
  writeFileSync(launchFile(dir), "");
  const lock = lockRun(dir, "Opus");
  const record = runRecordFor({ host, id: "id1", runner: "claude", shipped: [], stayed: [], bytes: 0 },
    { agent: "Opus", model: "opus", effort: "high", timeoutMs: 60000, net: "off" },
    { cwd: root, build: true, binding: null, startMs: 1, startCommit: null, eventsStart: 0, localBytes: 0, promptBytes: 20, staging: true });
  try {
    saveRun(lock.path, record);
    expect(await look()).toEqual({ kind: "staging" });
    mkdirSync(box, { recursive: true });
    expect(await look()).toEqual({ kind: "staging" });
    expect(calls).toEqual([]);
    saveRun(lock.path, { ...record, staging: false });
  } finally { lock.release(); }
  status = "LoadState=loaded\nActiveState=active";
  const running = await look();
  if (running.kind !== "running") throw Error("expected a running worker");
  await expect(running.stop(dir)).rejects.toThrow("checkout");
  expect(stops).toEqual([]);
  await running.stop(root);
  expect(stops).toEqual(["systemctl --user stop fleet-run-id1.service"]);
  expect(calls).toEqual([["reattach", "id1"]]);
  status = "";
  await expect(look()).rejects.toThrow("cannot determine Fleet run");
  status = "LoadState=not-found\nActiveState=inactive";
  writeFileSync(join(box, "unit.result"), "Result=success");
  expect(await look()).toEqual({ kind: "finished" });
  expect(calls).toEqual([["reattach", "id1"], ["reattach", "id1"]]);
  rmSync(box, { recursive: true });
  expect((await look()).kind).toBe("gone");
  expect(calls).toHaveLength(2);
  writeFileSync(join(dir, "opus-result.json"), JSON.stringify({ verdict: "success" }));
  expect(await look()).toEqual({ kind: "result", result: { verdict: "success" } });
});

test("both read-only checkouts get separate Vitest scratch on the box", async () => {
  const { prepareViteMounts, sandboxPrefix } = await import("../jobs/claude-play");
  const work = join(box, "work"), before = join(box, "before");
  for (const checkout of [work, before]) mkdirSync(join(checkout, "apps/web"), { recursive: true });
  writeFileSync(join(box, "reverse-ok"), "ready");
  const spec = { os: "linux" as const, audit: true, work, run: box, realHome: root, verifyVite: ["apps/web"] };
  prepareViteMounts(spec);
  const args = sandboxPrefix(spec);
  for (const [checkout, cache] of [[work, "vite"], [before, "before-vite"]] as const) {
    const dest = join(checkout, "apps/web/node_modules/.vite");
    expect(args[args.indexOf(dest) - 1]).toBe(join(box, cache, "apps/web/node_modules/.vite"));
    expect(existsSync(dest)).toBe(true);
    expect(args.some((arg, index) => arg === "--bind" && args[index+2] === checkout)).toBe(false);
  }
});
