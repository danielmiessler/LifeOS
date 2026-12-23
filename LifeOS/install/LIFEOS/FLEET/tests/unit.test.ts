import "./offline";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCaps } from "../lib/run-caps";
import { loadRoster, saveRoster } from "../lib/roster";
const { eventLog, findRun, lockRun, runRecordFor, saveRun } = await import("../lib/run-record");
import { followBytes, followCommand, followUnit, unitArgv, unitExit } from "../lib/unit";
const { pickWorkerHost, playCommand } = await import("../lib/worker");
import type { Machine, MachineState, Transport } from "../lib/types";

const root = mkdtempSync(join(tmpdir(), "fleet-unit-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const host = { name: "test", ssh: "box" };
const at = new Date().toISOString();
const row: Machine = { ...host, os: "linux", owned: true, enrolled: at };
const machine = { name: row.name, at, reachable: true, capabilities: { jobs: true, slots: 3 },
  facts: { os: "linux", cores: 8, ramGb: 32, load: { load1: 0.8, load5: 0.8, cpuPct: 10, memPct: 6, memUsedGb: 2 }, tools: { claude: "1" }, logins: { claude: true }, bwrapOk: true } } as MachineState;
const caps = { memoryMax: "5G", cpuQuota: "300%" };
const spec = { agentMs: 120_001, model: "m", effort: "low", sandbox: "workspace-write" };

describe("Linux Fleet service", () => {
  test("defaults use the check's RAM, cores and derived slots, and missing facts fail closed", () => {
    expect(runCaps(undefined, machine)).toEqual({ memoryMax: String(Math.floor(9.6 * 1024 ** 3)), cpuQuota: "266.67%" });
    expect(() => runCaps(undefined, { ...machine, facts: null })).toThrow(/facts/);
    expect(() => runCaps(undefined, { ...machine, capabilities: { ...machine.capabilities, slots: 0 } })).toThrow();
    expect(runCaps(caps, { ...machine, facts: null })).toEqual(caps);
  });

  test("roster round trip, named and auto placement, macOS keeps foreground play", () => {
    const path = join(root, "roster.json");
    saveRoster({ machines: [{ ...row, runCaps: caps }] }, path);
    const roster = loadRoster(path).machines;
    expect(roster[0]?.runCaps).toEqual(caps);
    const opts = { roster, runner: "claude" as const, state: { at, machines: [machine] } };
    const picked = pickWorkerHost("test", opts);
    expect(picked.ok && picked.host.linux?.caps).toEqual(caps);
    const auto = pickWorkerHost("auto", opts);
    expect(auto.ok && auto.host.linux?.machine.capabilities.slots).toBe(3);
    const mac = { ...machine, facts: { ...machine.facts!, os: "macos" as const, tools: { ...machine.facts!.tools, sandboxExec: true } } };
    const chosen = pickWorkerHost("test", { ...opts, roster: [{ ...row, os: "macos" }], state: { at, machines: [mac] } });
    expect(chosen.ok && chosen.host).toEqual(host);
    expect(playCommand("run.1")).not.toContain("systemd-run");
    writeFileSync(path, JSON.stringify({ machines: [{ ...row, runCaps: { ...caps, cpuQuota: "300%; id" } }] }));
    expect(() => loadRoster(path)).toThrow(/runCaps/);
  });

  test("argv includes the check budget, hard stop, group OOM, caps and a pre-collection result snapshot", () => {
    const argv = unitArgv("run.1", spec, 180_000, caps);
    expect(argv.slice(0, 3)).toEqual(["systemd-run", "--user", "--collect"]);
    for (const word of ["--unit=fleet-run-run.1.service", "--property=RuntimeMaxSec=601", "--property=MemoryMax=5G",
      "--property=MemorySwapMax=0", "--property=CPUQuota=300%", "--property=OOMPolicy=kill", "--property=KillSignal=SIGKILL"]) expect(argv).toContain(word);
    expect(argv.find(a => a.includes("ExecStopPost"))).toContain("systemctl --user show fleet-run-run.1.service -p Result -p ExecMainStatus -p ExecMainCode");
    expect(unitArgv("r", { ...spec, agentMs: 60_000 }, 0, caps)).toContain("--property=RuntimeMaxSec=360");
  });

  test("unit shell writes stdout, stderr and the actual exit, and passes a hostile title as data", () => {
    const title = "'$HOME $(exit 2) %h";
    const shell = unitArgv("r", { ...spec, title }, 0, caps).slice(-3);
    writeFileSync(join(root, "spec.json"), JSON.stringify({ ...spec, title }), { mode: 0o600 });
    writeFileSync(join(root, "run-caps.ts"), 'process.exit(0);');
    writeFileSync(join(root, "play.ts"), 'console.log(JSON.stringify((await Bun.file("spec.json").json()).title)); console.error("diagnostic"); process.exit(17);');
    expect(shell.join(" ")).not.toContain("base64");
    const result = Bun.spawnSync(shell, { cwd: root });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(root, "out.jsonl"), "utf8")).toBe(JSON.stringify(title) + "\n");
    expect(readFileSync(join(root, "err.log"), "utf8")).toBe("diagnostic\n");
    expect(readFileSync(join(root, "exit"), "utf8")).toBe("17\n");
  });

  test("unsafe identifiers, offsets, budgets and property values never reach a shell", () => {
    for (const id of [".", "..", "a/b", "x\ny", "$(uname)", "xx;echo", "x".repeat(121)]) {
      expect(() => unitArgv(id, spec, 0, caps)).toThrow();
      expect(() => followCommand(id, 0)).toThrow();
    }
    for (const memoryMax of ["0", "infinity", "1G\n", "5G;ls", "1 G"]) expect(() => unitArgv("r", spec, 0, { ...caps, memoryMax })).toThrow();
    for (const cpuQuota of ["0%", "-1%", "1", "1% $HOME"]) expect(() => unitArgv("r", spec, 0, { ...caps, cpuQuota })).toThrow();
    expect(() => unitArgv("r", spec, Infinity, caps)).toThrow();
    expect(() => followCommand("r", -1)).toThrow();
  });

  test("systemd failure wins, missing exit always fails and retains systemd diagnostics", () => {
    for (const reason of ["signal", "oom-kill", "timeout"]) {
      expect(unitExit("0\n", "Result=" + reason).fault).toContain(reason);
      expect(unitExit("0", "Result=" + reason + "\nsuccess\n").code).toBe(1);
    }
    expect(unitExit("17", "")).toEqual({ code: 17 });
    for (const reason of ["oom-kill", "timeout", "signal"]) {
      const outcome = unitExit("", `ExecMainCode=2\nResult=${reason}\nExecMainStatus=9\n`);
      expect(outcome.code).toBe(1);
      expect(outcome.fault).toContain(reason);
      expect(outcome.fault).toContain("ExecMainStatus=9, ExecMainCode=2");
    }
    expect(unitExit("", "oom-kill\n").fault).toContain("oom-kill");
    // A supervisor-recorded fault beats systemd's plain exit-code result, never a kill or timeout.
    expect(unitExit("1", "Result=exit-code\nFleetFault=login-expired\n")).toEqual({ code: 1, fault: "login-expired" });
    expect(unitExit("", "Result=oom-kill\nFleetFault=login-expired\n").fault).toContain("oom-kill");
    expect(unitExit("", "").code).toBe(1);
    expect(unitExit("bad", "Result=success").code).toBe(1);
  });
});

describe("reconnect and recovery", () => {
  test("one drop in a code point, another on a newline, then the last unterminated line", async () => {
    const first = '{"a":"é"}\n', second = '{"b":"🐟"}\n', all = Buffer.from(first + second + '{"end":1}');
    const offsets: number[] = [], output: Buffer[] = [], waits: number[] = [];
    await followBytes(0, async (offset, data) => {
      offsets.push(offset);
      if (offsets.length === 1) { data(all.subarray(0, all.indexOf("🐟") + 2)); return null; }
      if (offsets.length === 2) return null;
      if (offsets.length === 3) {
        data(all.subarray(offset, offset + 2));
        data(all.subarray(offset + 2, Buffer.byteLength(first + second)));
        return null;
      }
      data(all.subarray(offset));
      return { code: 0, stderrTail: "" };
    }, chunk => output.push(chunk), async ms => { waits.push(ms); });
    expect(waits).toEqual([1000, 2000, 1000]);
    expect(offsets).toEqual([0, Buffer.byteLength(first), Buffer.byteLength(first), Buffer.byteLength(first + second)]);
    expect(Buffer.concat(output).toString()).toBe(all.toString() + "\n");
  });

  test("a failed SSH subprocess resumes the tail without repeating systemd-run", async () => {
    const attempts: string[] = [], received: Buffer[] = [];
    const transport: Transport = (_, command) => {
      attempts.push(command);
      const script = attempts.length === 1
        ? 'import { writeSync } from "node:fs"; writeSync(1, "one\\ntw"); process.exit(255)'
        : 'import { writeSync } from "node:fs"; writeSync(1, "two\\n"); writeSync(2, "\\nFLEET_END 8 0\\n")';
      return { argv: [process.execPath, "--no-env-file", "-e", script] };
    };
    const outcome = await followUnit(host, "run-1", 0, chunk => received.push(chunk), unitArgv("run-1", spec, 0, caps), transport);
    expect(outcome.code).toBe(0);
    expect(Buffer.concat(received).toString()).toBe("one\ntwo\n");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toContain("systemd-run");
    expect(attempts[1]).not.toContain("systemd-run");
    expect(attempts[1]).toContain("pos=4\n");
  });

  test("a continuous outage stops after ten minutes", async () => {
    let now = 0;
    await expect(followBytes(0, async () => null, () => {}, async ms => { now += ms; }, () => now)).rejects.toThrow(/ten minutes/);
    expect(now).toBe(600_000);
  });

  test("unit polling resumes by byte offset with padded byte counts and no GNU stat", () => {
    const dir = join(root, "fleet", "worker", "portable");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "out.jsonl"), "é\ntwo\n");
    const shell = 'systemctl() { echo ActiveState=inactive; }; stat() { return 1; }; wc() { printf "    "; command wc "$@"; }; ';
    const result = Bun.spawnSync(["/bin/sh", "-c", shell + followCommand("portable", 3)], { env: { ...process.env, HOME: root } });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("two\n");
    expect(result.stderr.toString()).toContain("FLEET_END 7 ");
  });

  test("real shell drains the final bytes after --collect and preserves the saved OOM reason", async () => {
    const dir = join(root, "fleet", "worker", "run-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "out.jsonl"), "one\ntwo\n");
    writeFileSync(join(dir, "err.log"), "diagnostic");
    writeFileSync(join(dir, "unit.result"), "Result=oom-kill\nExecMainStatus=9\nExecMainCode=2\n");
    const transport: Transport = (_, command) => ({ argv: ["/bin/sh", "-c",
      'systemctl() { echo LoadState=not-found; echo ActiveState=inactive; return 4; }; ' + command], env: { HOME: root } });
    const lines: string[] = [];
    const end = await followUnit(host, "run-1", 4, bytes => lines.push(bytes.toString()), undefined, transport);
    expect(end.fault).toContain("oom-kill");
    expect(end.stderrTail).toBe("diagnostic");
    expect(lines).toEqual(["two\n"]);
  });

  test("round trip omits launch secrets, serializes coordinators and resumes after a broker row", () => {
    const slug = join(root, "slug");
    mkdirSync(slug);
    const lock = lockRun(slug, "Astra");
    const git = { root, key: "a".repeat(16), base: "a".repeat(40), sub: ".", url: "sensitive-origin" };
    const settings = { agent: "Astra", model: "m", effort: "low", net: "off" as const, timeoutMs: 60000,
      prompt: "private-brief", pulseUrl: "sensitive-url", broker: ["gemini"], grant: "private-grant" };
    const record = runRecordFor({ host, id: "a1", git, shipped: [], stayed: [], bytes: 0 }, settings, {
      cwd: root, build: true, binding: null, startMs: 123, startCommit: null, eventsStart: 0, localBytes: 2, promptBytes: 13 });
    saveRun(lock.path, record);
    expect(lock.path).toBe(join(slug, "fleet-run.json"));
    const raw = readFileSync(lock.path, "utf8");
    expect(raw).not.toMatch(/private-|sensitive-/);
    const file = join(slug, "astra-events.jsonl");
    writeFileSync(file, "x\n");
    const log = eventLog(file, lock.path, record);
    log.remote(Buffer.from("é\n"));
    log.local('{"type":"fleet.broker.call"}\n');
    log.remote(Buffer.from("end\n"));
    log.close();
    const found = findRun(root, "a1");
    expect(found.record).toEqual(JSON.parse(JSON.stringify(record)));
    expect(() => lockRun(slug, "Astra", found)).toThrow();
    lock.release();
    const next = lockRun(slug, "Astra", found);
    const resumed = eventLog(file, next.path, found.record);
    expect(resumed.start).toBe(Buffer.byteLength("é\nend\n"));
    resumed.close();
    next.release();
  });
});
