import "./offline";
import { afterEach, describe, expect, test } from "bun:test";
import { loadRoster, saveRoster } from "../lib/roster";
import { loadRefusal } from "../lib/placement";
import * as probe from "../lib/probe";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunCaps } from "../lib/run-caps";
import type { PlacedRun } from "../lib/worker";
import type { FleetState, HeadStatus, Machine, MachineState } from "../lib/types";

const { jobHeads, troubleReader } = await import("../jobs/heads");
const { run } = await import("../jobs/run");
const { chargeLoad, readLeases, releaseLease, reserveHost, withLeaseLock } = await import("../lib/leases");
const { pickWorkerHost, roomFor, workerRefusal } = await import("../lib/worker");

const NOW = Date.parse("2026-12-14T03:00:00Z");
const at = new Date(NOW - 60_000).toISOString();

function box(name: string, o: { load1?: number; load5?: number; memPct?: number; cores?: number; ram?: number; memUsed?: number; codex?: boolean; claude?: boolean; trouble?: boolean; reachable?: boolean } = {}): MachineState {
  const load1 = o.load1 ?? o.load5 ?? 1;
  return {
    name, at, reachable: o.reachable ?? true, ...(o.trouble ? { trouble: { detail: "load high" } } : {}),
    capabilities: { jobs: true, why: {} },
    facts: {
      os: "linux", cores: o.cores ?? 16, ramGb: o.ram ?? 64, bwrapOk: true,
      load: { load1, load5: o.load5 ?? 1, cpuPct: Math.round(load1 * 100 / (o.cores ?? 16)), memUsedGb: o.memUsed ?? 8, memPct: o.memPct ?? 12 },
      sandbox: { confines: true },
      tools: { codex: o.codex ?? true, claude: o.claude ?? true, bwrap: true },
      logins: { codex: o.codex ?? true, claude: o.claude ?? true },
      codexSandbox: { confines: true },
    },
  } as unknown as MachineState;
}
const row = (name: string, extra: Partial<Machine> = {}): Machine => ({ name, ssh: name, ...extra }) as Machine;
const state = (...ms: MachineState[]): FleetState => ({ at, machines: ms }) as unknown as FleetState;

describe("roomFor", () => {
  test("counts five-minute load and only unmeasured reservations", () => {
    const m = box("a", { cores: 8, load5: 4, ram: 32, memUsed: 8 });
    expect(roomFor(m, [])).toBe(2);
    const later: PlacedRun = { host: "a", cores: 2, ramGb: 4, at: new Date(NOW).toISOString() };
    expect(roomFor(m, [later])).toBe(1);
  });
  test("a reading an hour later absorbs the previous reservations", () => {
    const m = box("a", { cores: 8, load5: 4, ram: 32, memUsed: 8 });
    expect(roomFor(m, [{ host: "a", cores: 2, ramGb: 4, at: new Date(NOW - 3_600_000).toISOString() }])).toBe(2);
  });
  test("no load reading is -1", () => {
    expect(roomFor({ ...box("a"), facts: { ...box("a").facts!, load: undefined } } as unknown as MachineState, [])).toBe(-1);
  });
});

describe("workerRefusal", () => {
  test("names each reason a machine cannot take a run", () => {
    expect(workerRefusal(undefined, undefined, at, NOW)).toContain("not enrolled");
    expect(workerRefusal(row("a"), box("a", { reachable: false }), at, NOW)).toContain("unreachable");
    expect(workerRefusal(row("a"), box("a", { trouble: true }), at, NOW)).toContain("in trouble");
    expect(workerRefusal(row("a"), box("a", { codex: false }), at, NOW)).toContain("no codex");
    expect(workerRefusal(row("a"), box("a", { claude: false }), at, NOW, "claude")).toContain("no Claude Code");
    expect(workerRefusal(row("a"), box("a"), new Date(NOW - 86_400_000).toISOString(), NOW)).toContain("stale");
    expect(workerRefusal(row("a"), box("a"), at, NOW)).toBeNull();
  });

  test("Codex worktree builds require the Fleet check sandbox even when Codex confines", () => {
    const machine = box("a");
    machine.facts!.bwrapOk = false;
    expect(workerRefusal(row("a"), machine, at, NOW, "codex", [], {}, false, undefined, true)).toContain("bubblewrap");
    expect(workerRefusal(row("a"), machine, at, NOW, "codex", [], {}, false, undefined, false)).toBeNull();
    const roster = [row("a")];
    expect(pickWorkerHost("a", { roster, state: state(machine), nowMs: NOW, runner: "codex", worktree: true }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("bubblewrap") });
    expect(pickWorkerHost("a", { roster, state: state(machine), nowMs: NOW, runner: "codex" })).toMatchObject({ ok: true });
    machine.facts!.bwrapOk = true;
    expect(workerRefusal(row("a"), machine, at, NOW, "codex", [], {}, false, undefined, true)).toBeNull();
    expect(pickWorkerHost("a", { roster, state: state(machine), nowMs: NOW, runner: "codex", worktree: true })).toMatchObject({ ok: true });
    const mac = box("a");
    mac.facts!.os = "macos";
    mac.facts!.bwrapOk = false;
    expect(workerRefusal(row("a"), mac, at, NOW, "codex", [], {}, false, undefined, true)).toBeNull();
    const claude = box("a", { claude: false });
    claude.facts!.bwrapOk = true;
    expect(workerRefusal(row("a"), claude, at, NOW, "claude", [], {}, false, undefined, true)).toContain("no Claude Code");
  });
});

describe("pickWorkerHost", () => {
  test("auto spreads runs across idle machines before any takes a second", () => {
    const roster = [row("a"), row("b")];
    const st = state(box("a"), box("b"));
    const first = pickWorkerHost("auto", { roster, state: st, nowMs: NOW });
    expect(first.ok).toBe(true);
    const placed: PlacedRun[] = [{ host: first.ok ? first.host.name : "", cores: 2, ramGb: 4, at: new Date(NOW).toISOString() }];
    const second = pickWorkerHost("auto", { roster, state: st, nowMs: NOW, placed });
    expect(second.ok && first.ok && second.host.name !== first.host.name).toBe(true);
  });
  test("a manual-only machine is used only when named", () => {
    const roster = [row("a", { prefer: "manual" } as Partial<Machine>)];
    const st = state(box("a"));
    expect(pickWorkerHost("auto", { roster, state: st, nowMs: NOW }).ok).toBe(false);
    expect(pickWorkerHost("a", { roster, state: st, nowMs: NOW }).ok).toBe(true);
  });
  test("a full machine is skipped, and none qualifying says why", () => {
    const roster = [row("a")];
    const r = pickWorkerHost("auto", { roster, state: state(box("a", { cores: 2, load5: 1.98 })), nowMs: NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("no room");
  });
  test("this machine is never picked", () => {
    const r = pickWorkerHost("auto", { roster: [row("me", { self: true } as Partial<Machine>)], state: state(box("me")), nowMs: NOW });
    expect(r.ok).toBe(false);
  });
});

describe("package reservations", () => {
  const dirs: string[] = [];
  function leaseFile() {
    const dir = mkdtempSync(join(import.meta.dir, ".leases-"));
    dirs.push(dir);
    return join(dir, "leases.json");
  }
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });
  const opts = { runner: "claude" as const, linuxOnly: true, roster: [row("a")], nowMs: NOW,
    state: state(box("a", { cores: 4, load5: 0, ram: 16, memUsed: 0.5, memPct: 3.125 })) };
  const large = { memoryMax: "10G", cpuQuota: "250.25%" };
  const small = { memoryMax: "1536M", cpuQuota: "75%" };

  test("a package lease charges fractional cores and GiB, leaving room only for a small run", async () => {
    const path = leaseFile();
    const reserve = (item: string, packageCaps?: RunCaps) => reserveHost("auto", { ...opts, path, item, packageCaps });
    expect((await reserve("large", large)).lease).toMatchObject({ cores: 2.5025, ramGb: 10 });
    expect((await reserve("ordinary")).ok).toBe(false);
    expect((await reserve("small", small)).lease).toMatchObject({ cores: 0.75, ramGb: 1.5 });
    expect((await reserve("another", small)).ok).toBe(false);
    expect(readLeases(path)).toHaveLength(2);
  });

  test("a package that exceeds usable RAM is refused by name and on auto, with no lease", async () => {
    const path = leaseFile(), packageCaps = { ...large, memoryMax: "15G" };
    const idle = state(box("a", { ram: 16, memUsed: 0 }));
    for (const want of ["a", "auto"]) {
      const r = await reserveHost(want, { ...opts, state: idle, path, item: "big", packageCaps });
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/15.*usable.*(RAM|memory)|load ceiling/i) });
    }
    expect(readLeases(path)).toEqual([]);
  });

  test("named package and ordinary requests both need room and use their respective sizes", async () => {
    const path = leaseFile(), roster = [row("a", { runCaps: large })];
    const reserve = (item: string, packageCaps?: RunCaps) => reserveHost("a", { ...opts, roster, path, item, packageCaps });
    expect((await reserve("first", large)).ok).toBe(true);
    expect((await reserve("second", large)).ok).toBe(false);
    expect(await reserve("machine")).toMatchObject({ ok: false, reason: expect.stringContaining("no room") });
    expect((await reserveHost("a", { ...opts, roster, path: leaseFile(), item: "machine" })).lease).toMatchObject({ cores: 2, ramGb: 4 });
  });

  test("auto skips boxes short on package CPU or RAM, including boxes with unknown capacity", async () => {
    const unknown = box("a");
    unknown.facts!.cores = unknown.facts!.ramGb = null;
    const machines = [unknown, box("b", { ram: 12, memUsed: 4 }), box("c", { cores: 2 }), box("d", { cores: 4, ram: 20 })];
    const r = await reserveHost("auto", { ...opts, roster: machines.map(m => row(m.name)), state: state(...machines),
      path: leaseFile(), item: "job", packageCaps: large });
    expect(r.lease?.host).toBe("d");
    expect((await reserveHost("auto", { ...opts, state: state(unknown), path: leaseFile(), item: "ordinary" })).ok).toBe(false);
  });
});

test("check facts rank only the requested clone among boxes with room, including under the lease lock", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".clones-"));
  try {
    const repoKey = "0123456789abcdef", other = "f".repeat(16);
    const machines = ["a", "b", "c"].map((name, index) => {
      const m = box(name, { load5: index === 2 ? 15.84 : index * 4.8 });
      const home = join(dir, name);
      for (const key of [repoKey, other]) {
        const bare = join(home, "fleet-repos", key + ".git");
        mkdirSync(bare, { recursive: true });
        const stamp = join(bare, "FETCH_HEAD");
        writeFileSync(stamp, "");
        const t = NOW / 1000 - 100 + (key === other ? -index : index);
        utimesSync(stamp, t, t);
      }
      expect(probe.CLONE_PROBE).toBeString();
      expect(probe.PROBE).toContain(probe.CLONE_PROBE);
      const r = Bun.spawnSync(["/bin/sh", "-c", probe.CLONE_PROBE], { env: { HOME: home, PATH: "/usr/bin:/bin" } });
      expect(r.exitCode).toBe(0);
      m.facts!.cloneSync = probe.parseProbe(r.stdout.toString()).cloneSync;
      expect(m.facts!.cloneSync?.[repoKey]).toBe(NOW / 1000 - 100 + index);
      return m;
    });
    const opts = { roster: machines.map(m => row(m.name)), state: state(...machines), nowMs: NOW };
    expect(pickWorkerHost("auto", opts)).toMatchObject({ host: { name: "a" } });
    expect((await reserveHost("auto", { ...opts, repoKey, item: "build", path: join(dir, "leases") })).lease?.host).toBe("b");
    expect(pickWorkerHost("auto", { ...opts, repoKey: other })).toMatchObject({ host: { name: "a" } });
  } finally { rmSync(dir, { recursive: true }); }
});

test("fleet.json exclusions survive edits and forbid named, automatic, leased and batch placement", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".excluded-"));
  const prev = process.env.FLEET_ROSTER, path = join(dir, "leases"), name = "box-a";
  try {
    process.env.FLEET_ROSTER = join(dir, "fleet.json");
    const machines = [row(name, { owned: true, os: "linux", enrolled: at })];
    writeFileSync(process.env.FLEET_ROSTER, JSON.stringify({ machines, exclude: [name] }));
    saveRoster(loadRoster());
    const opts = { state: state(box(name)), nowMs: NOW };
    for (const want of [name, "auto"]) {
      expect(pickWorkerHost(want, opts)).toMatchObject({ ok: false, reason: expect.stringMatching(/excluded/) });
      expect((await reserveHost(want, { ...opts, item: want, path })).ok).toBe(false);
    }
    expect(readLeases(path)).toEqual([]);
    expect(jobHeads(loadRoster(), opts.state, NOW).cfg.heads).toEqual([]);
    expect(troubleReader(() => opts.state, () => NOW)(name)).toContain("excluded");
    writeFileSync(process.env.FLEET_ROSTER, JSON.stringify({ machines, exclude: name }));
    expect(() => loadRoster()).toThrow(/exclude/);
  } finally {
    if (prev === undefined) delete process.env.FLEET_ROSTER;
    else process.env.FLEET_ROSTER = prev;
    rmSync(dir, { recursive: true });
  }
});

test("admits the second job at 8.3 and ignores one-minute bursts", () => {
  for (const [load1, load5] of [[8.3, 8.3], [15, 9], [15, 13]] as const) {
    const m = box("busy", { load1, load5, ram: 30, memUsed: 3, memPct: 10 });
    const placed = [{ host: m.name, at: new Date(NOW - 360_000).toISOString(), cores: 6, ramGb: 24 }];
    const opts = { roster: [row(m.name)], state: state(m), nowMs: NOW, placed };
    for (const want of ["auto", m.name]) expect(pickWorkerHost(want, opts).ok).toBe(true);
    expect(jobHeads({ machines: opts.roster }, opts.state, NOW).cfg.heads).toHaveLength(1);
    expect(troubleReader(() => opts.state, () => NOW)(m.name)).toBeNull();
  }
});

test("at either inclusive limit there is no room for a new reservation", () => {
  const m = box("edge", { load5: 14, memPct: 75, ram: 32, memUsed: 24 });
  expect(loadRefusal(m, [], {}, NOW)).toBeNull();
  expect(pickWorkerHost("edge", { roster: [row("edge")], state: state(m), nowMs: NOW }).ok).toBe(false);
  expect(loadRefusal(box("small", { cores: 8, load5: 6.01 }), [], {}, NOW)).toContain("load 6.01 over 6 (8 cores − 2)");
  expect(loadRefusal(box("edge", { memPct: 75.01 }), [], {}, NOW)).toContain("memory 75.01% over 75%");
});

test("load age uses the machine sample, with an inclusive three-minute default", () => {
  const m = box("old");
  const time = Date.parse(m.at);
  expect(loadRefusal(m, [], {}, time + 180_000)).toBeNull();
  expect(loadRefusal(m, [], {}, time + 180_001)).toContain("stale");
  expect(loadRefusal(m, [], { maxLoadAgeSec: 200 }, time + 180_001)).toBeNull();
  for (const at of ["", "invalid", new Date(NOW + 1).toISOString()]) {
    expect(loadRefusal({ ...m, at }, [], {}, NOW)).toContain("stale");
  }
  const freshFile = { at: new Date(NOW).toISOString(), machines: [m] };
  const config = { maxLoadAgeSec: 90, machines: [row("old", { maxLoadAgeSec: 30 })] };
  expect(pickWorkerHost("auto", { roster: config, state: freshFile, nowMs: NOW, transport: () => ({ argv: ["false"] }) }))
    .toMatchObject({ ok: false, reason: expect.stringContaining("maximum age 30s") });
});

test("reports measured figures and limits on worker and batch refusals", () => {
  for (const [load5, memPct, why] of [[14.6, 10, "load 14.6 over 14 (16 cores − 2)"], [1, 78, "memory 78% over 75%"]] as const) {
    const m = box("busy", { load1: 1, load5, memPct });
    const opts = { roster: [row("busy")], state: state(m), nowMs: NOW };
    for (const want of ["auto", "busy"]) expect(pickWorkerHost(want, opts)).toMatchObject({ ok: false, reason: expect.stringContaining(why) });
    expect(jobHeads({ machines: opts.roster }, opts.state, NOW).cfg.heads).toEqual([]);
    expect(troubleReader(() => opts.state, () => NOW)("busy")).toContain(why);
  }
});

test("a named request counts a lease tied with the machine reading", () => {
  const m = box("busy", { load5: 5.5, cores: 8 });
  const placed = [{ host: m.name, at, cores: 2, ramGb: 4 }];
  const opts = { state: state(m), roster: [row(m.name)], nowMs: NOW };
  expect(pickWorkerHost(m.name, { ...opts, placed })).toMatchObject({ ok: false, reason: expect.stringContaining("load 6.5 over 6") });
});

test("an excluded or overloaded self machine cannot take a local unit or fallback", async () => {
  for (const local of [0, 1]) {
    const played: string[] = [];
    const result = await run({
      name: "self", units: async () => [{ id: "build", needs: [] }],
      bundle: async () => ({ files: [], hash: "local", entry: "build", toolchain: { bundleCommit: "local" } }),
      async payload() { throw new Error("no remote head"); },
      async playLocal(unit) { played.push(unit.id); },
      record() {},
    }, { heads: [] }, { local, self: "desk", statuses: [], troubled: () => local ? "load ceiling" : "excluded", charge: () => ({ ok: true, release() {} }), say() {} });
    expect(played).toEqual([]);
    expect(result.unrecorded).toEqual(["build"]);
  }
});

test("unknown load refuses named and automatic runs", () => {
  for (const load5 of [undefined, NaN, -1, Infinity]) {
    const m = box("legacy");
    Object.assign(m.facts!.load!, { load5 });
    expect(loadRefusal(m)).toContain("no load reading");
  }
  const blind = box("blind");
  delete (blind.facts as { load?: unknown }).load;
  const unread = { roster: [row("blind")], state: state(blind), nowMs: NOW, transport: () => ({ argv: ["false"] }) };
  for (const want of ["auto", "blind"]) expect(pickWorkerHost(want, unread)).toMatchObject({ ok: false, reason: expect.stringContaining("no load reading") });
  expect(workerRefusal(row("blind"), blind, at, NOW, "claude")).toContain("no load reading");
  expect(jobHeads({ machines: unread.roster }, unread.state, NOW, unread.transport).cfg.heads).toEqual([]);
  expect(troubleReader(() => unread.state, () => NOW)("blind")).toContain("no load reading");
});

describe("every batch start charges itself against its machine's load ceiling", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });
  function leaseFile() {
    const dir = mkdtempSync(join(import.meta.dir, ".charges-"));
    dirs.push(dir);
    return join(dir, "leases.json");
  }
  // Two starts bring load to exactly 14.
  const st = state(box("h", { load5: 12 }), box("desk", { load5: 12 }));

  test("a named worker cannot bypass the free memory check", () => {
    const machine = box("h", { ram: 64, memUsed: 62 });
    for (const want of ["auto", "h"]) {
      expect(pickWorkerHost(want, { state: state(machine), roster: [row("h")], nowMs: NOW })).toMatchObject({ ok: false, reason: expect.stringContaining("no room") });
    }
  });

  test("only a sample five minutes after start absorbs live worker and batch leases", async () => {
    const path = leaseFile(), roster = [row("h")];
    const first = await reserveHost("h", { item: "staging", roster, state: st, nowMs: NOW, path, pid: process.pid });
    expect(first.ok).toBe(true);
    expect(chargeLoad("h", { item: "batch", state: st, nowMs: NOW, path }).ok).toBe(true);
    const nowMs = NOW + 300_000, at = new Date(nowMs).toISOString();
    const m = { ...st.machines[0]!, at: new Date(nowMs - 1).toISOString() };
    const opts = { path, nowMs, item: "next", roster, state: { at, machines: [m] } };
    expect((await reserveHost("auto", opts)).ok).toBe(false);
    expect(chargeLoad("h", opts).ok).toBe(false);
    m.at = at;
    expect((await reserveHost("auto", opts)).ok).toBe(true);
    expect(chargeLoad("h", opts).ok).toBe(true);
    expect(readLeases(path)).toHaveLength(4);
    releaseLease(first.lease!.id, path);
    expect(chargeLoad("h", opts).ok).toBe(false);
  });

  test("the lease writer holds the kernel lock even on an aged inode and releases it on throw", () => {
    const path = leaseFile(), lock = path + ".lock";
    writeFileSync(lock, "");
    utimesSync(lock, 1, 1);
    const inode = statSync(lock).ino;
    let status: string | undefined;
    expect(() => withLeaseLock(path, () => {
      const peer = tryKernelLock(lock);
      status = peer.status;
      if (peer.status === "held") peer.release();
      throw new Error("interrupted");
    })).toThrow("interrupted");
    expect(status).toBe("busy");
    expect(statSync(lock).ino).toBe(inode);
    expect(withLeaseLock(path, () => "released")).toBe("released");
  });

  test("an unavailable kernel lock refuses the writer", () => {
    const path = leaseFile();
    mkdirSync(path + ".lock");
    expect(() => withLeaseLock(path, () => "entered")).toThrow("lock is unavailable");
  });

  test("unreadable and malformed lease ledgers refuse admission without overwriting evidence", async () => {
    const path = leaseFile(), opts = { item: "new", state: st, nowMs: NOW, path };
    expect(readLeases(path)).toEqual([]);
    for (const data of ["{", "{}", '{"leases":[{}]}']) {
      writeFileSync(path, data);
      expect(() => chargeLoad("h", opts)).toThrow();
      await expect(reserveHost("h", { ...opts, roster: [row("h")] })).rejects.toThrow();
      expect(readFileSync(path, "utf8")).toBe(data);
    }
    const dir = leaseFile();
    mkdirSync(dir);
    expect(() => readLeases(dir)).toThrow();
    if (process.getuid?.() !== 0) {
      writeFileSync(path, '{"leases":[]}');
      chmodSync(path, 0);
      try { expect(() => chargeLoad("h", opts)).toThrow(/EACCES/); }
      finally { chmodSync(path, 0o600); }
      expect(readFileSync(path, "utf8")).toBe('{"leases":[]}');
    }
  });

  test("concurrent charges on one reading: the third is refused until one ends, and worker placement counts them", () => {
    const path = leaseFile(), charge = (m?: string) => chargeLoad(m, { item: "batch t", state: st, nowMs: NOW, path });
    const a = charge("h"), b = charge("h"), c = charge("h");
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect(c).toMatchObject({ ok: false, reason: expect.stringContaining("h has no room under the load ceiling") });
    expect(pickWorkerHost("h", { roster: [row("h")], state: st, nowMs: NOW, placed: readLeases(path) })).toMatchObject({ ok: false, reason: expect.stringContaining("ceiling") });
    if (a.ok) a.release();
    expect(charge("h").ok).toBe(true);
    expect(readLeases(path)).toHaveLength(2);
    expect(charge(undefined)).toMatchObject({ ok: false, reason: expect.stringContaining("not enrolled") });
    expect(charge("unread")).toMatchObject({ ok: false, reason: expect.stringContaining("no load reading") });
  });

  test("a batch never runs more units at once on a head, or here, than the ceiling has room for", async () => {
    const path = leaseFile();
    const peak = { h: 0, local: 0 }, now = { h: 0, local: 0 };
    const hold = async (where: "h" | "local") => { now[where]++; peak[where] = Math.max(peak[where], now[where]); await Bun.sleep(20); now[where]--; };
    const units = Array.from({ length: 8 }, (_, i) => ({ id: `u${i}`, needs: [] }));
    const status = { name: "h", reachable: true, tools: { bun: true }, logins: {} } as unknown as HeadStatus;
    const result = await run({
      name: "ceiling", units: async () => units,
      bundle: async () => ({ files: [], hash: "b", entry: "b", toolchain: { bundleCommit: "b" } }),
      async payload() { await hold("h"); throw Object.assign(new Error("plays here"), { fleetLocalOnly: true }); },
      async playLocal() { await hold("local"); },
      record() {},
    }, { heads: [{ name: "h", ssh: "h", os: "linux", owned: true, slots: 4 }] }, {
      local: 4, localLeasePath: leaseFile(), self: "desk", statuses: [status], say() {},
      transport: () => ({ argv: ["true"], env: {} }),
      charge: (m) => chargeLoad(m, { item: "batch t", state: st, nowMs: NOW, path }),
    });
    expect(peak).toEqual({ h: 2, local: 2 });
    expect(result.recorded).toBe(8);
    expect(readLeases(path)).toEqual([]);
  });

  test("with no load reading for this machine, local slots and fallbacks play nothing", async () => {
    for (const self of [undefined, "unread"]) {
      const played: string[] = [];
      const result = await run({
        name: "blind", units: async () => [{ id: "build", needs: [] }],
        bundle: async () => ({ files: [], hash: "b", entry: "b", toolchain: { bundleCommit: "b" } }),
        async payload() { throw new Error("no remote head"); },
        async playLocal(unit) { played.push(unit.id); },
        record() {},
      }, { heads: [] }, { local: 2, localLeasePath: leaseFile(), self, statuses: [], say() {}, charge: (m) => chargeLoad(m, { item: "batch t", state: st, nowMs: NOW, path: leaseFile() }) });
      expect(played).toEqual([]);
      expect(result.unrecorded).toEqual(["build"]);
    }
  });
});
