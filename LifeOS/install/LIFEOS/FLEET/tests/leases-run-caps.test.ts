import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chargeLoad, handOffLocalLease, readLeases, readLiveLocalLeases, refreshLocalLease, releaseLease, reserveHost, tryAcquireLocal, withLeaseLock } from "../lib/leases";
import { checkCapacity, runCaps } from "../lib/run-caps";
import type { Machine, MachineState } from "../lib/types";

const nowMs = Date.parse("2026-12-16T12:00:00Z");
const at = new Date(nowMs - 1000).toISOString();
const row: Machine = { name: "pine", ssh: "pine", enrolled: at, owned: true, os: "linux" };
const packageCaps = { cpuQuota: "625%", memoryMax: "3584M" };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(import.meta.dir, ".lease-test-")); });
afterEach(() => rmSync(dir, { recursive: true }));

function setup(load5: number, memPct: number) {
  const machine = { name: row.name, at, reachable: true, capabilities: { jobs: true, slots: 4 },
    facts: { os: "linux", cores: 16, ramGb: 32, tools: { codex: "1" }, logins: { codex: true }, codexSandbox: { confines: true },
      load: { load1: 15, load5, cpuPct: 94, memPct, memUsedGb: 32 * memPct / 100 } } } as MachineState;
  // Another host's check advanced the file timestamp without checking pine.
  return { state: { at: new Date(nowMs + 100).toISOString(), machines: [machine] }, nowMs,
    roster: [row], path: join(dir, "leases.json") };
}

test("check capacity uses each unit's fractional CPU and memory limits, with one worker minimum", () => {
  const machine = setup(0, 0).state.machines[0]!;
  expect(checkCapacity(runCaps(undefined, machine))).toBe(3); // 4 cores and 7.2 GiB
  expect(checkCapacity({ cpuQuota: "499.99%", memoryMax: "1T" })).toBe(4);
  expect(checkCapacity({ cpuQuota: "50%", memoryMax: "8G" })).toBe(1);
  expect(checkCapacity({ cpuQuota: "800%", memoryMax: "512M" })).toBe(1);
  expect(checkCapacity({ cpuQuota: "800%", memoryMax: String(6 * 1024 ** 3) })).toBe(3);
  expect(() => checkCapacity({ cpuQuota: "400%", memoryMax: "max" })).toThrow();
});

test("a package reserves its exact RAM, while admission leaves run caps unchanged", async () => {
  const opts = setup(1, 60);
  const machine = opts.state.machines[0]!;
  const original = runCaps(undefined, machine);
  const first = await reserveHost("auto", { ...opts, packageCaps, item: "compile", pid: process.pid });
  expect(first.lease).toMatchObject({ cores: 6.25, ramGb: 3.5 });
  for (const want of [row.name, "auto"]) {
    expect(await reserveHost(want, { ...opts, item: want })).toMatchObject({ ok: false, reason: expect.stringContaining("60% measured + 7.5 GiB reserved") });
  }
  expect(chargeLoad(row.name, { ...opts, item: "batch" })).toMatchObject({ ok: false, reason: expect.stringContaining("memory 83.44% over 75%") });
  expect(readLeases(opts.path)).toEqual([first.lease!]);
  expect(runCaps(undefined, machine)).toEqual(original);
  expect(runCaps(packageCaps, machine)).toEqual(packageCaps);
  machine.at = new Date(nowMs + 1).toISOString();
  expect(chargeLoad(row.name, { ...opts, nowMs: nowMs + 2, item: "batch" }).ok).toBe(false);
  machine.at = new Date(nowMs + 300_000).toISOString();
  expect(chargeLoad(row.name, { ...opts, nowMs: nowMs + 300_000, item: "batch" }).ok).toBe(true);
});

test("the exclusive retry uses the host memory ceiling while keeping the run CPU quota", () => {
  const machine = setup(1, 20).state.machines[0]!;
  expect(runCaps(undefined, machine, true)).toEqual({ memoryMax: String(Math.floor(32 * 0.9 * 1024 ** 3)), cpuQuota: "400%" });
  const host = { memoryMax: "18G", cpuQuota: "280%" };
  expect(runCaps(host, machine, true)).toEqual({ memoryMax: String(Math.floor(32 * 0.9 * 1024 ** 3)), cpuQuota: host.cpuQuota });
  expect(runCaps(host, machine)).toEqual(host);
});

test("an OOM retry takes an idle host exclusively until release, even after a fresh reading", async () => {
  const opts = setup(1, 20);
  const retry = { ...opts, item: "retry", exclusive: true, pid: process.pid };
  const busy = chargeLoad(row.name, { ...opts, item: "other" });
  if (!busy.ok) throw new Error(busy.reason);
  expect((await reserveHost("auto", retry)).ok).toBe(false);
  busy.release();
  expect((await reserveHost("auto", retry)).ok).toBe(true);
  opts.state.machines[0]!.at = new Date(nowMs + 300_000).toISOString();
  const later = { ...opts, item: "later", nowMs: nowMs + 300_000 };
  expect((await reserveHost(row.name, later)).ok).toBe(false);
  expect(chargeLoad(row.name, later).ok).toBe(false);
  expect((await reserveHost(row.name, { ...later, alive: () => false })).ok).toBe(true);
});

test("each lease adds one load unit regardless of CPU quota across a quick recheck", async () => {
  const opts = setup(12, 10);
  const large = chargeLoad(row.name, { ...opts, item: "large", size: { cores: 6.25, ramGb: 3.5 } });
  expect(large.ok).toBe(true);
  expect((await reserveHost("auto", { ...opts, item: "worker" })).ok).toBe(true);
  expect(chargeLoad(row.name, { ...opts, item: "extra" })).toMatchObject({
    ok: false, reason: expect.stringContaining("load 15 over 14 (16 cores − 2) (12 measured + 3 reserved)"),
  });
  expect(readLeases(opts.path)).toHaveLength(2);
  opts.state.machines[0]!.at = new Date(nowMs + 1).toISOString();
  expect((await reserveHost(row.name, { ...opts, item: "extra", nowMs: nowMs + 2 })).ok).toBe(false);
  expect(readLeases(opts.path)).toHaveLength(2);
});

test("a minute-old burst of twelve starts still fills a 16-core host at load5 4.2", async () => {
  const opts = setup(2, 10);
  const machine = opts.state.machines[0]!;
  machine.facts!.ramGb = 256; // Isolate the load ceiling from RAM.
  for (let i = 0; i < 12; i++) {
    const request = { ...opts, pid: process.pid, item: `start-${i}` };
    expect((i % 2 ? chargeLoad(row.name, request) : await reserveHost("auto", request)).ok).toBe(true);
  }
  machine.at = new Date(nowMs + 60_000).toISOString();
  machine.facts!.load!.load5 = 4.2;
  const next = { ...opts, nowMs: nowMs + 60_000, item: "next" };
  const refused = { ok: false, reason: expect.stringContaining("4.2 measured + 12 reserved") };
  expect(await reserveHost(row.name, next)).toMatchObject(refused);
  expect(await reserveHost("auto", next)).toMatchObject(refused);
  expect(chargeLoad(row.name, next)).toMatchObject(refused);
  expect(readLeases(opts.path)).toHaveLength(12);
});

test("explicit packages still need enough physical cores for their quota", async () => {
  const opts = setup(5, 10);
  expect((await reserveHost(row.name, { ...opts, packageCaps, item: "first" })).ok).toBe(true);
  expect(await reserveHost(row.name, { ...opts, packageCaps, item: "second" })).toMatchObject({
    ok: false, reason: expect.stringContaining("no room for a package"),
  });
  expect((await reserveHost(row.name, { ...opts, item: "ordinary" })).ok).toBe(true);
});

test("a reservation on a different host consumes none of this host's headroom", async () => {
  const opts = setup(13, 62.5);
  opts.state.machines.push({ ...opts.state.machines[0]!, name: "cedar" });
  expect(chargeLoad("cedar", { ...opts, item: "other" }).ok).toBe(true);
  expect((await reserveHost(row.name, { ...opts, item: "first" })).ok).toBe(true);
  expect((await reserveHost(row.name, { ...opts, item: "second" })).ok).toBe(false);
});

test("twelve independent batch and worker starts share one reading under the lease lock", async () => {
  const opts = setup(12, 10);
  const starts = Array.from({ length: 12 }, (_, i) => {
    // Use the parent as holder so early finishers' leases stay live for all contenders.
    const options = { ...opts, item: `run-${i}`, pid: process.pid };
    const api = i % 2 ? "reserveHost" : "chargeLoad";
    const script = `import { ${api} } from "./lib/leases";
      const r = await ${api}("pine", ${JSON.stringify(options)});
      console.log(r.ok ? "admitted" : r.reason.includes("load 15 over 14") ? "denied" : r.reason);`;
    return Bun.spawn([process.execPath, "--no-env-file", "--preload", "./tests/offline.ts", "-e", script], {
      cwd: join(import.meta.dir, ".."), env: { ...process.env, FLEET_ROSTER: join(dir, "fleet.json") },
      stdout: "pipe", stderr: "pipe",
    });
  });
  const results = await Promise.all(starts.map(async p => {
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return code === 0 ? out.trim() : err;
  }));
  expect(results.sort()).toEqual(["admitted", "admitted", ...Array(10).fill("denied")]);
  expect(readLeases(opts.path)).toHaveLength(2);
});

test("local heartbeat and handoff survive command and batch writes to the same ledger", async () => {
  const opts = setup(0, 10);
  const { path } = opts;
  const local = tryAcquireLocal("compile", process.pid, opts)!;
  expect(withLeaseLock(path, () => tryAcquireLocal("busy", process.pid, opts))).toBeNull();
  const machine = opts.state.machines[0]!;
  Object.assign(machine.facts!, { tools: { bun: "1" }, bwrapOk: true });
  const command = { ...opts, item: "command", runner: "command" as const };
  expect((await reserveHost("auto", { ...command, os: "macos" })).ok).toBe(false);
  const run = await reserveHost("auto", { ...command, os: "linux" });
  expect(run.lease?.runner).toBe("command");
  const charge = chargeLoad(row.name, { ...opts, item: "batch" });
  if (!charge.ok) throw new Error(charge.reason);
  expect(readLiveLocalLeases(path, nowMs)).toEqual([local]);
  expect(refreshLocalLease(local.id, path, nowMs + 1000)).toBe(true);
  expect(readLeases(path).map(l => l.runner)).toEqual(["command", "batch"]);
  charge.release();
  releaseLease(run.lease!.id, path);
  expect(readLeases(path)).toEqual([]);
  expect(readLiveLocalLeases(path, nowMs + 60_000)).toHaveLength(1);
  releaseLease(local.id, path);

  const fresh = tryAcquireLocal("handoff", process.pid, { path })!;
  handOffLocalLease(fresh, process.ppid, path);
  expect(readLiveLocalLeases(path, Date.now(), () => true)[0]!.pid).toBe(process.ppid);
  expect(refreshLocalLease(fresh.id, path)).toBe(false);
});
