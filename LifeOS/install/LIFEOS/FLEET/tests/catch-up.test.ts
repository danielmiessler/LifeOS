import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readyJobHeads } from "../jobs/heads";
import { checkAll } from "../lib/check";
import { chargeLoad, readLeases, reserveHost, withLeaseLock } from "../lib/leases";
import { FLEET_INSTALL_VERSION, piecesFor } from "../lib/manifest";
import { LOAD_PROBE } from "../lib/probe";
import { loadRoster, loadState, saveRoster, saveState } from "../lib/roster";
import type { Machine, Transport } from "../lib/types";
import { stage } from "../lib/worker";

const events: { summary: string; meta: { what: string; machine: string; complete: boolean } }[] = [];
mock.module("../../REPLAY/lib/event", () => ({
  writeEvent(event: typeof events[number]) {
    if (event.meta.machine === "offline") return { ok: false, refused: "offline" };
    events.push(event);
    return { ok: true };
  },
}));

const original = { FLEET_ROSTER: process.env.FLEET_ROSTER, FLEET_STATE: process.env.FLEET_STATE, FLEET_REPOS: process.env.FLEET_REPOS };
const current = FLEET_INSTALL_VERSION;
const old = "1.0.0.0";
let dir: string, path: string;
beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".catch-up-"));
  path = join(dir, "leases.json");
  process.env.FLEET_ROSTER = join(dir, "fleet.json");
  process.env.FLEET_STATE = join(dir, "check.json");
  process.env.FLEET_REPOS = join(dir, "repos.json");
  events.length = 0;
});
afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true });
});

async function boxes(versions: Record<string, string | null>, failure?: "blocked" | "failed" | "record", os: Machine["os"] = "linux") {
  const at = new Date().toISOString();
  const machines: Machine[] = Object.keys(versions).map(name => ({ name, ssh: name, os, owned: true, enrolled: at }));
  saveRoster({ machines });
  const calls: string[] = [];
  const installed = new Set<string>();
  const transport: Transport = ({ name }, command) => {
    const file = join(dir, name + ".json");
    if (command.includes("piece.sqlite3=")) {
      calls.push(name + " probe");
      const record = existsSync(file) ? readFileSync(file, "utf8") : versions[name] && JSON.stringify({ version: versions[name], at });
      const facts = [os === "linux" ? "os=Linux" : "os=Darwin", "sbx=yes", "cores=16", "membytes=68719476736", "memused=8589934592", "load=1", "load5=1",
        "bwrapworker=yes", "codexsbx=yes", "codexLogin=yes", "claudeLogin=yes", "uid=1000"];
      if (record) facts.push("installrecord=" + record.trim());
      for (const piece of piecesFor({ os, uid: 1000 })) {
        if (piece.id === (os === "linux" ? "python3-venv" : "tree-sitter") && !installed.has(name)) continue;
        const key = "fact" in piece.check ? piece.check.fact : "piece." + piece.id;
        facts.push(key + "=" + ("exact" in piece.pin ? piece.pin.exact : "installed"));
      }
      return { argv: ["/usr/bin/printf", "%s", facts.join("\n")] };
    }
    if (command.includes(os === "linux" ? "apt_get python3-venv" : "tree-sitter.fleet-tmp")) {
      calls.push(name + " install");
      if (name === "a" && (failure === "blocked" || failure === "failed"))
        return { argv: ["/bin/sh", "-c", failure === "blocked" ? "echo 'blocked: sudo required'; exit 3" : "echo 'package unavailable'; exit 1"] };
      installed.add(name);
      return { argv: ["/bin/true"] };
    }
    if (command.includes("install.json.fleet-tmp")) {
      calls.push(name + " record");
      if (name === "a" && failure === "record") return { argv: ["/bin/false"] };
      return { argv: ["/bin/sh", "-c", 'cat > "$1"', "record", file] };
    }
    calls.push(name + " unexpected");
    throw new Error("unexpected transport command");
  };
  const state = await checkAll({ deep: false, transport, host: () => null, macHeld: { claude: false, codex: false } });
  for (const m of state.machines) m.install!.current = old;
  saveState(state);
  calls.length = 0;
  return { transport, calls, state };
}

test("a manifest bump installs and records before the first lease, then uses only cached state", async () => {
  const { transport, calls, state } = await boxes({ a: old, b: old });
  expect(state.machines[0]!.install).toMatchObject({ behind: false, blocked: true });
  const during: string[][] = [];
  const observe: Transport = (m, command) => {
    during.push(withLeaseLock(path, () => readLeases(path).map(l => l.host)));
    return transport(m, command);
  };
  expect((await reserveHost("auto", { path, item: "build", transport: observe })).lease?.host).toBe("a");
  expect(calls).toEqual(["a probe", "a install", "a probe", "a record", "a probe"]);
  expect(during.flat()).toEqual([]);
  expect(loadState()?.machines[0]?.install?.recorded?.version).toBe(current);
  expect(events).toContainEqual(expect.objectContaining({ summary: expect.stringContaining("installed python3-venv") }));
  calls.length = 0;
  expect((await reserveHost("a", { path, item: "next", transport })).ok).toBe(true);
  expect((await reserveHost("a", { path, item: "stale snapshot", transport, state })).ok).toBe(true);
  expect(calls).toEqual([]);
});

test("a Mac installs a missing pinned auto piece before a named run", async () => {
  const { state, transport } = await boxes({ a: old }, undefined, "macos");
  expect(state.machines[0]?.install?.behind).toBe(true);
  expect((await reserveHost("a", { path, item: "build", transport })).lease?.host).toBe("a");
  expect(loadState()?.machines[0]?.install).toMatchObject({ behind: false, recorded: { version: current } });
  expect(events.some(e => e.summary.includes("installed tree-sitter"))).toBe(true);
});

test("a lease taken during install changes the final placement", async () => {
  const { transport } = await boxes({ a: old, b: current });
  const compete: Transport = (m, command) => {
    if (command.includes("apt_get python3-venv")) chargeLoad(m.name, { item: "batch", path });
    return transport(m, command);
  };
  const result = await reserveHost("auto", { path, item: "build", transport: compete });
  expect(result.lease?.host).toBe("b");
  expect(readLeases(path).map(l => l.host)).toEqual(["a", "b"]);
});

for (const [failure, why] of [["blocked", "sudo required"], ["failed", "package unavailable"], ["record", "record could not be written"]] as const) {
  test(failure + " skips the box once, records the reason, and leases the next choice", async () => {
    const { transport, calls } = await boxes({ a: old, b: current }, failure);
    expect((await reserveHost("auto", { path, item: "build", transport })).lease?.host).toBe("b");
    expect(readLeases(path).map(l => l.host)).toEqual(["b"]);
    expect(calls.filter(c => c.endsWith("install"))).toEqual(["a install"]);
    expect(loadState()?.machines[0]?.install?.recorded?.version).toBe(old);
    expect(events.find(e => e.meta.what === "install")).toMatchObject({
      summary: expect.stringContaining(why), meta: { machine: "a", complete: false },
    });
    const before = calls.filter(c => c.startsWith("a ")).length;
    expect((await reserveHost("auto", { path, item: "second", transport })).lease?.host).toBe("b");
    expect(calls.filter(c => c.startsWith("a ")).length).toBe(before);
    expect(events.filter(e => e.meta.what === "install")).toHaveLength(1);
  });
}

test("a named host stays pinned and an automatic pass reports every refusal", async () => {
  const { transport } = await boxes({ a: null }, "blocked");
  for (const want of ["a", "auto"]) {
    expect(await reserveHost(want, { path, item: want, transport })).toMatchObject({ ok: false, reason: expect.stringContaining("sudo required") });
  }
  expect(readLeases(path)).toEqual([]);
});

test("fallback reuses the current peer's light load probe", async () => {
  const { state, transport } = await boxes({ a: old, b: current }, "blocked");
  state.machines[1]!.at = new Date(Date.now() - 240_000).toISOString();
  saveState(state);
  const probes: string[] = [];
  const probe: Transport = (m, command) => {
    if (command !== LOAD_PROBE) return transport(m, command);
    probes.push(m.name);
    return { argv: ["echo", "cores=16\nmembytes=68719476736\nmemused=8589934592\nload=1\nload5=1"] };
  };
  expect((await reserveHost("auto", { path, item: "build", transport: probe })).lease?.host).toBe("b");
  expect(probes).toEqual(["b"]);
});

test("two placements can install different boxes concurrently but cannot both install the same box", async () => {
  const { transport, calls } = await boxes({ a: old, b: old });
  const results = await Promise.all(["one", "two"].map(item => reserveHost("auto", { item, path, transport })));
  expect(results.map(r => r.lease?.host).sort()).toEqual(["a", "b"]);
  expect(calls.filter(c => c.endsWith("install")).sort()).toEqual(["a install", "b install"]);
  expect(events.some(e => e.summary.includes("lock busy"))).toBe(true);
});

test("current and numerically newer boxes, and an opted-out fleet, need no remote call", async () => {
  const { transport, calls } = await boxes({ a: current, b: "1.0.100.0", c: old });
  for (const want of ["a", "b"]) expect((await reserveHost(want, { path, item: want, transport })).ok).toBe(true);
  saveRoster({ ...loadRoster(), autoCatchUp: false });
  expect(loadRoster().autoCatchUp).toBe(false);
  expect((await reserveHost("c", { path, item: "opted-out", transport })).ok).toBe(true);
  expect(calls).toEqual([]);
  writeFileSync(process.env.FLEET_ROSTER!, JSON.stringify({ machines: [], autoCatchUp: "false" }));
  expect(() => loadRoster()).toThrow(/autoCatchUp/);
});

test("batch placement drops blocked boxes and refreshes successful ones before dispatch", async () => {
  const { state, transport } = await boxes({ a: old, b: old }, "blocked");
  const { cfg, statuses } = await readyJobHeads(loadRoster(), state, transport);
  expect(cfg.heads.map(h => h.name)).toEqual(["b"]);
  expect(statuses.map(h => h.name)).toEqual(["b"]);
  expect(loadState()?.machines[1]?.install?.recorded?.version).toBe(current);
});

test("direct staging stops before shipping to a blocked box", async () => {
  const { transport, calls } = await boxes({ a: old }, "blocked");
  await expect(stage({ host: { name: "a", ssh: "a" }, id: "quality", cwd: dir, prompt: "Run checks", transport })).rejects.toThrow(/sudo required/);
  expect(calls).toEqual(["a probe", "a install", "a probe", "a probe"]);
});

test("a refused event leaves a local record of the outcome", async () => {
  const { transport } = await boxes({ offline: old });
  expect((await reserveHost("auto", { path, item: "build", transport })).ok).toBe(true);
  const entry = JSON.parse(readFileSync(process.env.FLEET_STATE + ".installs.jsonl", "utf8"));
  expect(entry).toMatchObject({ complete: true, version: current, machine: "offline" });
});
