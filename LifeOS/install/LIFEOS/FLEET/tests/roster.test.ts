import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "./offline";
const { jobHeads, troubleReader } = await import("../jobs/heads");
const { enroll } = await import("../lib/enroll");
const { chargeLoad, readLeases, reserveHost } = await import("../lib/leases");
import { assertPlacementAllowed, limitsFor } from "../lib/placement";
import { loadRoster, loadState, saveRoster, saveState, setPreference } from "../lib/roster";
import type { Machine, MachineState, Roster } from "../lib/types";
const { pickWorkerHost } = await import("../lib/worker");

const at = new Date().toISOString();
const row: Machine = { name: "maple", ssh: "maple", os: "linux", owned: true, enrolled: at };
const original = { FLEET_ROSTER: process.env.FLEET_ROSTER, FLEET_STATE: process.env.FLEET_STATE, PATH: process.env.PATH };
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".roster-test-"));
  process.env.FLEET_ROSTER = join(dir, "fleet.json");
  process.env.FLEET_STATE = join(dir, "check.json");
});
afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true });
});

test("fleet and per-machine limits survive preference edits and re-enrollment without baking in defaults", async () => {
  const roster: Roster = { maxLoad: 12.5, maxMemoryPct: 70, maxLoadAgeSec: 150, machines: [{ ...row, maxLoad: 8, maxLoadAgeSec: 60 }, { ...row, name: "elm", ssh: "elm", maxMemoryPct: 80 }] };
  saveRoster(roster);
  const loaded = loadRoster();
  expect(loaded).toEqual(roster);
  expect(limitsFor(loaded, "maple")).toEqual({ maxLoad: 8, maxMemoryPct: 70, maxLoadAgeSec: 60 });
  expect(limitsFor(loaded, "elm")).toEqual({ maxLoad: 12.5, maxMemoryPct: 80, maxLoadAgeSec: 150 });
  const edit = setPreference(loaded, "elm", "less");
  if (!edit.ok) throw new Error(edit.why);
  saveRoster(edit.roster);
  const result = await enroll(row, {
    floor: { keyLogin: async () => ({ ok: true }), offeredMethods: async () => ["publickey"] },
    transport: () => ({ argv: ["echo", "os=Linux"] }), host: () => null,
  });
  expect(result.ok).toBe(true);
  expect(loadRoster()).toMatchObject({ maxLoad: 12.5, maxMemoryPct: 70, maxLoadAgeSec: 150,
    machines: [{ name: "elm", prefer: "less", maxMemoryPct: 80 }, { name: "maple", maxLoad: 8, maxLoadAgeSec: 60 }] });
});

test("limits reject invalid values on both read and write, at either level", () => {
  for (const bad of [{ maxLoad: -1 }, { maxLoad: "14" }, { maxMemoryPct: null }, { maxMemoryPct: 100 }, { maxMemoryPct: 101 }, { maxMemoryPct: -1 },
    { maxLoadAgeSec: 0 }, { maxLoadAgeSec: -1 }, { maxLoadAgeSec: "180" }, { maxLoadAgeSec: 1.5 }]) {
    for (const config of [{ machines: [row], ...bad }, { machines: [{ ...row, ...bad }] }]) {
      writeFileSync(process.env.FLEET_ROSTER!, JSON.stringify(config));
      expect(() => loadRoster()).toThrow(/maxLoad|maxMemoryPct/);
      expect(() => saveRoster(config as Roster)).toThrow(/maxLoad|maxMemoryPct/);
    }
  }
});

const machine = { name: row.name, at, reachable: true, capabilities: { jobs: true, slots: 3 },
  facts: { os: "linux", cores: 16, ramGb: 64, sandbox: { confines: true }, codexSandbox: { confines: true },
    tools: { codex: "1" }, logins: { codex: true },
    load: { load1: 15, load5: 9, cpuPct: 94, memUsedGb: 38.4, memPct: 60 } } } as MachineState;
const state = { at, machines: [machine] };

test("a percentage entered as maxLoad is capped against each host's cores", async () => {
  const path = join(dir, "leases.json");
  const facts = machine.facts!;
  for (const cores of [8, 16]) {
    const load5 = 2 * cores + 0.1;
    const roster = { maxLoad: 85, machines: [row] };
    saveRoster(roster);
    saveState({ at, machines: [{ ...machine, facts: { ...facts, cores, load: { ...facts.load!, load5 } } }] });
    const denied = { ok: false, reason: expect.stringContaining(`load ${load5} over ${2 * cores}`) };
    expect(await reserveHost(row.name, { item: "worker", roster, path })).toMatchObject(denied);
    expect(chargeLoad(row.name, { item: "batch", path })).toMatchObject(denied);
  }
  expect(readLeases(path)).toEqual([]);
});

function fakeProbe(output: string, code = 0) {
  process.env.PATH = dir + ":" + original.PATH;
  writeFileSync(join(dir, "ssh"), `#!/bin/sh
for cmd do :; done
case "$cmd" in *load5=*memused=*) ;; *) exit 2;; esac
echo probe >> "$FLEET_STATE.calls"
printf '%s\\n' 'cores=16' 'membytes=68719476736' 'memused=8589934592' 'load=1' '${output}'
exit ${code}
`, { mode: 0o700 });
}

for (const kind of ["legacy", "stale"]) test(`${kind} load triggers a light probe before every placement gate`, async () => {
  const m = structuredClone(machine);
  if (kind === "legacy") Reflect.deleteProperty(m.facts!.load!, "load5");
  else m.at = new Date(Date.now() - 181_000).toISOString();
  saveRoster({ machines: [row] });
  saveState({ at, machines: [m] });
  fakeProbe("load5=3");
  const path = join(dir, "leases.json");
  expect(jobHeads(loadRoster(), loadState()).cfg.heads).toHaveLength(1);
  expect(troubleReader(() => loadState())(row.name)).toBeNull();
  expect(() => assertPlacementAllowed(row.name)).not.toThrow();
  expect(await reserveHost("auto", { path, item: "worker" })).toMatchObject({ ok: true,
    host: { linux: { machine: { at: m.at, facts: { load: { load5: 3, memPct: 12.5 } } } } } });
  expect(chargeLoad(row.name, { path, item: "batch" }).ok).toBe(true);
  expect(loadState()?.machines[0]).toEqual(m);
  fakeProbe("load5=14");
  const denied = { ok: false, reason: expect.stringContaining("14 measured + 2 reserved") };
  expect(await reserveHost(row.name, { path, item: "third" })).toMatchObject(denied);
  expect(chargeLoad(row.name, { path, item: "third" })).toMatchObject(denied);
  expect(readLeases(path)).toHaveLength(2);
  expect(readFileSync(process.env.FLEET_STATE + ".calls", "utf8").trim().split("\n")).toHaveLength(7);
});

test("failed or incomplete light probes leave stale readings refused despite a fresh state file", async () => {
  const path = join(dir, "leases.json");
  saveRoster({ maxLoadAgeSec: 30, machines: [row] });
  saveState({ at, machines: [{ ...machine, at: new Date(Date.now() - 60_000).toISOString() }] });
  for (const code of [0, 255]) {
    fakeProbe(code ? "load5=0" : "load5=", code);
    const denied = { ok: false, reason: expect.stringContaining("stale") };
    expect(chargeLoad(row.name, { path, item: "batch" })).toMatchObject(denied);
    expect(await reserveHost("auto", { path, item: "worker" })).toMatchObject(denied);
    expect(() => assertPlacementAllowed(row.name)).toThrow(/stale/);
    expect(jobHeads(loadRoster(), loadState()).cfg.heads).toHaveLength(0);
    expect(troubleReader(() => loadState())(row.name)).toContain("stale");
  }
  expect(readLeases(path)).toEqual([]);
});

test("a worker sees a batch lease acquired while its stale load is being probed", async () => {
  const path = join(dir, "leases.json");
  saveRoster({ machines: [row] });
  const stale = { ...machine, at: new Date(Date.now() - 240_000).toISOString() };
  let charged = false;
  const pick = await reserveHost(row.name, { item: "worker", path, state: { at, machines: [stale] },
    transport: () => {
      charged = chargeLoad(row.name, { path, item: "batch", state }).ok;
      return { argv: ["echo", "cores=16\nmembytes=68719476736\nmemused=0\nload=1\nload5=14"] };
    },
  });
  expect(charged).toBe(true);
  expect(pick).toMatchObject({ ok: false, reason: expect.stringContaining("14 measured + 1 reserved") });
  expect(readLeases(path).map(l => l.item)).toEqual(["batch"]);
});

test("a full roster passed to reserveHost applies inherited and overridden limits", async () => {
  const path = join(dir, "leases.json");
  const roster = { maxLoad: 8, maxMemoryPct: 66.25, machines: [row] };
  const opts = { path, state, item: "worker", roster };
  expect(await reserveHost(row.name, opts)).toMatchObject({ ok: false, reason: expect.stringContaining("load 9 over 8") });
  roster.machines = [{ ...row, maxLoad: 10, maxMemoryPct: 59 }];
  expect(await reserveHost("auto", opts)).toMatchObject({ ok: false, reason: expect.stringContaining("memory 60% over 59%") });
  roster.machines = [{ ...row, maxLoad: 10 }];
  expect((await reserveHost("auto", opts)).ok).toBe(true);
});

for (const [config, reason] of [
  [{ maxLoad: 8, machines: [{ ...row, maxMemoryPct: 80 }] }, "load 9 over 8"],
  [{ maxLoad: 11, machines: [{ ...row, maxLoad: 7 }] }, "load 9 over 7"],
  [{ maxMemoryPct: 55, machines: [{ ...row, maxLoad: 12 }] }, "memory 60% over 55%"],
  [{ maxMemoryPct: 80, machines: [{ ...row, maxMemoryPct: 58 }] }, "memory 60% over 58%"],
] as [Roster, string][]) test(`all admission paths apply ${reason}`, async () => {
  saveRoster(config);
  saveState(state);
  const path = join(dir, "leases.json");
  const rejected = { ok: false, reason: expect.stringContaining(reason) };
  for (const want of ["auto", row.name]) {
    expect(pickWorkerHost(want)).toMatchObject(rejected);
    expect(await reserveHost(want, { item: "worker", path })).toMatchObject(rejected);
  }
  expect(() => assertPlacementAllowed(row.name)).toThrow(reason);
  expect(jobHeads(loadRoster(), state).cfg.heads).toEqual([]);
  expect(troubleReader(() => state)(row.name)).toContain(reason);
  expect(chargeLoad(row.name, { item: "batch", path })).toMatchObject(rejected);
  expect(readLeases(path)).toEqual([]);
});

test("explicit host limits can also raise both fleet and built-in limits", () => {
  saveRoster({ maxLoad: 8, maxMemoryPct: 55, machines: [{ ...row, maxLoad: 15, maxMemoryPct: 80 }] });
  const facts = machine.facts!;
  saveState({ at, machines: [{ ...machine, facts: { ...facts, load: { ...facts.load!, load5: 14, memPct: 73.75, memUsedGb: 47.2 } } }] });
  expect(pickWorkerHost("auto").ok).toBe(true);
  expect(() => assertPlacementAllowed(row.name)).not.toThrow();
  expect(chargeLoad(row.name, { item: "batch", path: join(dir, "leases.json") }).ok).toBe(true);
});

test("saving preferences keeps notes and unrelated keys with their original machine", () => {
  const file = process.env.FLEET_ROSTER!;
  const elm = { ...row, name: "elm", ssh: "elm" };
  const config = { machines: [{ ...row, _whyRunSize: "fits the cache" }, elm], _why_runSizeExamples: ["small"] };
  writeFileSync(file, JSON.stringify(config));
  const edit = setPreference(loadRoster(), "maple", "less");
  if (!edit.ok) throw new Error(edit.why);
  writeFileSync(file, JSON.stringify({ ...config, inventory: 4, machines: [{ ...config.machines[0], rack: 2 }, elm] }));
  saveRoster({ ...edit.roster, machines: edit.roster.machines.reverse() });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ _why_runSizeExamples: ["small"], inventory: 4,
    machines: [elm, { ...row, prefer: "less", _whyRunSize: "fits the cache", rack: 2 }] });
});
