import "./offline";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitSource, registeredRepos } from "../lib/repo";
import { loadRoster, saveRoster } from "../lib/roster";
import type { Machine, MachineState, Roster } from "../lib/types";

const { chargeLoad, readLeases, reserveHost } = await import("../lib/leases");
const { unitCeiling, describeCeiling } = await import("../lib/unit-ceiling");
const { pickWorkerHost } = await import("../lib/worker");
const sizing = await import("../lib/run-caps");

const nowMs = Date.now(), at = new Date(nowMs).toISOString();
const small = { cores: 1, ramGb: 2 }, large = { cores: 4, ramGb: 7 };
const runCaps = { cpuQuota: "400%", memoryMax: "7G" };
const row: Machine = { name: "oak", ssh: "oak", owned: true, enrolled: at, os: "linux", runCaps };
const machine = { name: row.name, at, reachable: true, capabilities: { jobs: true, slots: 4 },
  facts: { os: "linux", cores: 16, ramGb: 32, tools: { claude: "1" }, logins: { claude: true }, bwrapOk: true,
    load: { load5: 0, memPct: 12.5, memUsedGb: 4 } } } as MachineState;
const opts = { nowMs, runner: "claude" as const, state: { at, machines: [machine] } };
const origin = "https://forge.invalid/team/project";
const original = { FLEET_STATE: process.env.FLEET_STATE, LIFEOS_DIR: process.env.LIFEOS_DIR, FLEET_ROSTER: process.env.FLEET_ROSTER, FLEET_REPOS: process.env.FLEET_REPOS };
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(import.meta.dir, ".sizing-"));
  process.env.LIFEOS_DIR = root;
  process.env.FLEET_STATE = join(root, "check.json");
  process.env.FLEET_ROSTER = join(root, "fleet.json");
  process.env.FLEET_REPOS = join(root, "fleet-repos.json");
});
afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

test("the same reading admits more small runs and charges the selected size on every lease", async () => {
  for (const [runSize, count] of [[small, 10], [large, 2]] as const) {
    saveRoster({ machines: [row], runSize });
    const path = join(root, String(runSize.cores));
    for (let i = 0; i <= count; i++) {
      const request = { ...opts, item: String(i), path };
      const result = i % 2 ? chargeLoad(row.name, request) : await reserveHost("auto", request);
      expect(result.ok).toBe(i < count);
    }
    expect(readLeases(path).map(({ cores, ramGb }) => ({ cores, ramGb }))).toEqual(Array(count).fill(runSize));
  }
});

test("configured CPU reservations independently constrain load admission", async () => {
  saveRoster({ machines: [row], runSize: large, maxLoad: 3 });
  expect((await reserveHost(row.name, { ...opts, item: "first" })).ok).toBe(false);
  expect(chargeLoad(row.name, { ...opts, item: "second" })).toMatchObject({ ok: false, reason: expect.stringContaining("4 reserved") });
});

test("machine overrides rank by room and the ceiling uses the same sizes, including the silent default", () => {
  const elm = { ...row, name: "elm", ssh: "elm" };
  const state = { at, machines: [machine, { ...machine, name: "elm" }] };
  saveRoster({ machines: [row, { ...elm, runSize: small }], runSize: large });
  expect(pickWorkerHost("auto", { ...opts, state })).toMatchObject({ ok: true, host: { name: "elm" } });
  const ceiling = unitCeiling(new Set(), undefined, { state, nowMs });
  expect(ceiling).toMatchObject({ computed: 12, boxes: [{ reservation: large, additional: 2 }, { reservation: small, additional: 10 }] });
  expect(describeCeiling(ceiling)).toContain("reservation 1 core, 2 GiB");
  saveRoster({ machines: [row] });
  expect(unitCeiling(new Set(), undefined, opts)).toMatchObject({ computed: 5, reservation: { cores: 2, ramGb: 4 } });
});

test("package sizes and caps match independently by longest folder and override machine reservations", async () => {
  saveRoster({ machines: [{ ...row, runSize: large }], runSize: { cores: 2, ramGb: 4 } });
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [origin], packageCaps: { [origin]: { apps: runCaps } },
    packageSizes: { [origin + ".git"]: { apps: large, "apps/web": small } } }));
  const cwd = join(root, "apps/web/src");
  mkdirSync(cwd, { recursive: true });
  for (const args of [["init", "-q"], ["remote", "add", "origin", origin]])
    expect(Bun.spawnSync(["git", "-C", root, ...args]).exitCode).toBe(0);
  const source = gitSource(cwd, undefined, "a".repeat(40));
  if (!source.ok) throw Error(source.why);
  expect(source).toMatchObject({ packageSize: small, packageCap: { prefix: "apps", caps: runCaps } });
  const request = { ...opts, size: source.packageSize, packageCaps: source.packageCap?.caps };
  expect(unitCeiling(new Set(), undefined, request)).toMatchObject({ computed: 10, reservation: small });
  expect((await reserveHost("auto", { ...request, item: "web" })).lease).toMatchObject(small);
  expect((await reserveHost("auto", { ...opts, item: "other" })).lease).toMatchObject(large);
});

test("invalid sizes, unknown keys and reservations above either cap are refused on read and write", () => {
  for (const runSize of [null, [], {}, { ...small, ramGB: 3 }, { ...small, cores: "1" }, { ...small, ramGb: 0 },
    { ...small, cores: -1 }, { ...large, cores: 4.1 }, { ...large, ramGb: 7.1 }]) {
    for (const cfg of [{ machines: [row], runSize }, { machines: [{ ...row, runSize }] }]) {
      writeFileSync(process.env.FLEET_ROSTER!, JSON.stringify(cfg));
      expect(() => loadRoster()).toThrow(/runSize/);
      expect(() => saveRoster(cfg as Roster)).toThrow(/runSize/);
    }
  }
  writeFileSync(process.env.FLEET_ROSTER!, JSON.stringify({ machines: [row], runSizes: small }));
  expect(() => loadRoster()).toThrow(/unknown key runSizes/);
  expect(() => saveRoster({ machines: [{ ...row, runCaps: { ...runCaps, extra: 1 } } as Machine] })).toThrow(/runCaps/);
});

test("package validation covers unused paths, nested caps and inherited reservations", () => {
  saveRoster({ machines: [row], runSize: large });
  const config = (packageSizes: unknown, caps = runCaps) =>
    writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [origin], packageSizes, packageCaps: { [origin]: { apps: caps } } }));
  for (const sizes of [[], { other: { apps: small } }, { [origin]: { "../apps": small } }, { [origin]: { apps: { ...small, ram: 2 } } }]) {
    config(sizes);
    expect(() => registeredRepos()).toThrow(/packageSizes/);
  }
  config({ [origin]: { "apps/web": { cores: 2, ramGb: 8 } } });
  expect(() => registeredRepos()).toThrow(/apps\/web.*exceeds/);
  config({}, { ...runCaps, cpuQuota: "350%" });
  expect(() => registeredRepos()).toThrow(/apps.*exceeds/);
});

test("a newly reachable box too small for one run refuses only its own oversized placements", async () => {
  const automatic = { ...row, runCaps: undefined };
  const elm = { ...automatic, name: "elm", ssh: "elm", runCaps: { cpuQuota: "600%", memoryMax: "10G" } };
  const runSize = { ...large, ramGb: 8 };
  saveRoster({ machines: [automatic, elm], runSize });
  const save = (reachable: boolean) => writeFileSync(process.env.FLEET_STATE!, JSON.stringify({ at, machines: [
    { ...machine, reachable, capabilities: { jobs: reachable, slots: reachable ? 1 : 0 }, facts: { ...machine.facts!, ramGb: 8 } }, { ...machine, name: "elm" }] }));
  save(false);
  expect(loadRoster().runSize).toEqual(runSize);
  save(true);
  expect(loadRoster().runSize).toEqual(runSize);
  const request = { runner: "claude" as const, nowMs };
  expect(pickWorkerHost("oak", request)).toMatchObject({ ok: false, reason: expect.stringMatching(/oak.*memory.*8 GiB reserved/) });
  expect((await reserveHost("auto", { ...request, item: "build" })).lease?.host).toBe("elm");
  expect(unitCeiling(new Set(), undefined, request).boxes[0]?.additional).toBe(0);
});

test("package size validation ignores live readings while placement refuses a size the box cannot hold", () => {
  saveRoster({ machines: [{ ...row, runCaps: undefined }] });
  writeFileSync(process.env.FLEET_STATE!, JSON.stringify(opts.state));
  const size = { ...large, cores: 17 };
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [origin], packageSizes: { [origin]: { "apps/web": size } } }));
  expect(registeredRepos()).toContain(origin);
  expect(pickWorkerHost("oak", { ...opts, size })).toMatchObject({ ok: false, reason: expect.stringContaining("17 reserved") });
});

test("legacy caps clamp each default dimension without changing configured sizes", async () => {
  const capped = { ...row, runCaps: { cpuQuota: "75%", memoryMax: "3G" } };
  writeFileSync(process.env.FLEET_ROSTER!, JSON.stringify({ machines: [capped] }));
  const roster = loadRoster();
  saveRoster(roster);
  const expected = { cores: 0.75, ramGb: 3 };
  expect(sizing.machineSizing(roster, capped, machine).runSize).toEqual(expected);
  expect((await reserveHost(row.name, { ...opts, item: "legacy" })).lease).toMatchObject(expected);
  expect(unitCeiling(new Set(), undefined, opts).boxes[0]?.reservation).toEqual(expected);
  expect(() => saveRoster({ ...roster, runSize: small })).toThrow(/exceeds burst cap/);
});

test("worker and batch starts must fit after adding the candidate's memory", async () => {
  saveRoster({ machines: [row], runSize: large });
  const facts = machine.facts!;
  const state = { at, machines: [{ ...machine, facts: { ...facts, load: { ...facts.load!, memPct: 60, memUsedGb: 19.2 } } }] };
  const request = { ...opts, state, item: "last" };
  const denied = { ok: false, reason: expect.stringContaining("60% measured + 7 GiB reserved") };
  expect(await reserveHost(row.name, request)).toMatchObject(denied);
  expect(chargeLoad(row.name, request)).toMatchObject(denied);
  expect(readLeases()).toEqual([]);
});

test("the unit ceiling admits a Morph-only Linux box without Claude or Codex login", () => {
  const morphMachine = {
    name: row.name, at, reachable: true, capabilities: { jobs: true, slots: 4 },
    facts: { os: "linux", cores: 16, ramGb: 32, tools: { codex: "1" }, logins: { claude: false, codex: false },
      codexSandbox: { confines: true }, bwrapOk: true, load: { load5: 0, memPct: 12.5, memUsedGb: 4 } },
  } as MachineState;
  saveRoster({ machines: [row] });
  const state = { at, machines: [morphMachine] };
  expect(unitCeiling(new Set(), undefined, { state, nowMs }).boxes[0]).toMatchObject({ additional: 0, reason: expect.stringContaining("Claude") });
  const morph = unitCeiling(new Set(), undefined, { state, nowMs, runner: "codex", keyed: true });
  expect(morph.computed > 0).toBe(true);
  expect(morph.boxes[0]!.additional).toBeGreaterThan(0);
  expect(morph.boxes[0]!.reason).toBeUndefined();
  expect(morph.project({ runner: "codex", keyed: true })).toEqual(expect.any(Function));
  expect(morph.project({ runner: "codex", keyed: false })).toBeUndefined();
});

test("the unit ceiling never projects a Codex run on a Linux box whose bubblewrap is refused", () => {
  const box = {
    name: row.name, at, reachable: true, capabilities: { jobs: true, slots: 4 },
    facts: { os: "linux", cores: 16, ramGb: 32, tools: { codex: "1", bwrap: "/usr/bin/bwrap" }, logins: { claude: false, codex: true },
      codexSandbox: { confines: true }, bwrapOk: false, load: { load5: 0, memPct: 12.5, memUsedGb: 4 } },
  } as MachineState;
  saveRoster({ machines: [row] });
  const ceiling = unitCeiling(new Set(), undefined, { state: { at, machines: [box] }, nowMs, runner: "codex" });
  expect(ceiling.boxes[0]).toMatchObject({ additional: 0, reason: expect.stringContaining("bubblewrap") });
  expect(ceiling.project({ runner: "codex" })).toBeUndefined();
});

test("a box without burst caps lends its spare cores to every run and divides its memory by the runs that fit", async () => {
  const bare = { ...row, runCaps: undefined };
  const box = { ...machine, capabilities: { ...machine.capabilities, slots: 5 }, facts: { ...machine.facts!, ramGb: 30 } } as MachineState;
  const state = { at, machines: [box] };
  const third = { cpuQuota: "800%", memoryMax: String(Math.floor(9 * 1024 ** 3)) };
  saveRoster({ machines: [bare], runSize: large });
  expect(sizing.machineSizing(loadRoster(), bare, box)).toEqual({ runSize: large, runCaps: third });
  expect(await pickWorkerHost("oak", { ...opts, state })).toMatchObject({ ok: true, host: { linux: { caps: third } } });
  const wide = { cores: 8, ramGb: 12 };
  expect(await pickWorkerHost("oak", { ...opts, state, size: wide })).toMatchObject({ ok: true, host: { linux: { caps: { cpuQuota: "800%", memoryMax: String(Math.floor(13.5 * 1024 ** 3)) } } } });
});

test("a small configured size bursts into the cores its slot count leaves spare", () => {
  const bare = { ...row, runCaps: undefined };
  const { memoryMax } = sizing.runCaps(undefined, machine);
  const cores = 16 - (machine.capabilities.slots - 1) * small.cores;
  expect(sizing.machineSizing({ machines: [bare], runSize: small }, bare, machine).runCaps).toEqual({ memoryMax, cpuQuota: `${cores * 100}%` });
});

test("a size that divides the box exactly is not refused for the bytes rounding took off", () => {
  const bare = { ...row, runCaps: undefined };
  const box = { ...machine, facts: { ...machine.facts!, ramGb: 32 } } as MachineState;
  const size = { cores: 4, ramGb: 7.2 };
  const caps = sizing.machineSizing({ machines: [bare], runSize: size }, bare, box).runCaps!;
  expect(sizing.runsThatFit(size, box)).toBe(4);
  expect(() => sizing.assertFits(size, caps, "oak")).not.toThrow();
  expect(() => sizing.assertFits({ ...size, ramGb: 7.21 }, caps, "oak")).toThrow(/exceeds burst cap/);
  expect(() => sizing.assertFits({ ...size, cores: 4.01 }, caps, "oak")).toThrow(/exceeds burst cap/);
});

test("a decimal size that divides the box exactly counts every run", () => {
  const bare = { ...row, runCaps: undefined };
  const box = { ...machine, capabilities: { ...machine.capabilities, slots: 3 }, facts: { ...machine.facts!, cores: 8, ramGb: 18 } } as MachineState;
  const size = { cores: 2.5, ramGb: 5.4 };
  expect(sizing.runsThatFit(size, box)).toBe(3);
  expect(sizing.machineSizing({ machines: [bare], runSize: size }, bare, box).runCaps!.cpuQuota).toBe("300%");
  expect(sizing.runsThatFit({ ...size, ramGb: 5.41 }, box)).toBe(2);
});

test("placement itself refuses a run its burst cap cannot hold", () => {
  const roomy = { ...row, maxLoad: 32, maxMemoryPct: 99, runCaps: { cpuQuota: "400%", memoryMax: "8G" } };
  saveRoster({ machines: [roomy] });
  expect(pickWorkerHost("oak", { ...opts, size: { cores: 4, ramGb: 8 } })).toMatchObject({ ok: true });
  expect(pickWorkerHost("oak", { ...opts, size: { cores: 5, ramGb: 8 } })).toMatchObject({ ok: false, reason: expect.stringContaining("exceeds burst cap") });
});

test("machine status reports inherited reservations with explicit or calculated burst caps", () => {
  const roster = { machines: [row], runSize: small };
  expect(sizing.machineSizing(roster, row, machine)).toEqual({ runSize: small, runCaps });
  expect(sizing.machineSizing(roster, { ...row, runSize: large, runCaps: undefined }, machine))
    .toEqual({ runSize: large, runCaps: sizing.runCaps(undefined, machine) });
});
