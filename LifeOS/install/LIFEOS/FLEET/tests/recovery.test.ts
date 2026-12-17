import { idleLoad, useBoxState } from "./box-state";
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transport } from "../lib/types";
import "./offline";

const records = await import("../lib/run-record");
const worker = await import("../lib/worker");
const unit = await import("../lib/unit");
const root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-recovery-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const host = { name: "box", ssh: "box" };
useBoxState(root, host.name);
const caps = { memoryMax: "5G", cpuQuota: "266.67%" };
const spec = { model: "m", effort: "low", sandbox: "workspace-write", agentMs: 60000 };
const settings = { agent: "Astra", model: "m", effort: "low", net: "off" as const, timeoutMs: 60000 };
const text = (path: string) => readFileSync(path, "utf8");
const offline = join(import.meta.dir, "offline.ts");

function fixture() {
  const home = mkdtempSync(join(root, "install-")), box = join(home, "box"), cwd = join(home, "task");
  const install = join(home, "install", "LIFEOS"), work = join(install, "MEMORY", "WORK"), slug = join(work, "example");
  const id = "test-run", remote = join(box, "fleet", "worker", id), bin = join(box, ".bun", "bin");
  for (const dir of [slug, cwd, bin, join(remote, "work")]) mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(bin, "bun"));
  const path = join(slug, "fleet-run.json"), result = join(slug, "astra-result.json"), events = join(slug, "astra-events.jsonl");
  const env = { NODE_ENV: "test", HOME: home, LIFEOS_DIR: install, FLEET_ROSTER: join(home, "roster.json"),
    FLEET_STATE: join(home, "check.json"), FLEET_TEST_OFFLINE: "1", BOX: box, RESULT: result, PATH: bin + ":/usr/bin:/bin" };
  writeFileSync(env.FLEET_ROSTER, JSON.stringify({ machines: [{ ...host, os: "linux", owned: true, enrolled: new Date().toISOString() }] }));
  const at = new Date().toISOString();
  writeFileSync(env.FLEET_STATE, JSON.stringify({ at, machines: [{ name: host.name, at, reachable: true, capabilities: { jobs: true, slots: 2 },
    facts: { os: "linux", cores: 8, ramGb: 16, load: idleLoad, tools: { claude: "1" }, logins: { claude: true }, bwrapOk: true } }] }));
  const script = (name: string, command: string) => writeFileSync(join(bin, name), "#!/bin/sh\n" + command, { mode: 0o700 });
  script("ssh", `for cmd do :; done
export HOME="$BOX"
case "$cmd" in
  *': > "$d/handed-back"'*)
    if [ -s "$RESULT" ] && grep -q '"published":' "\${RESULT%/*}/fleet-run.json"; then echo published > "$BOX/ack"; fi;;
  *'rm -rf "$d"'*'worktree prune'*)
    if [ -f "$RESULT" ]; then echo published > "$BOX/order"; fi
    /bin/sh -c "$cmd" || exit 1
    if [ "$BREAK" = cleanup ]; then exit 255; fi
    exit 0;;
esac
if [ -n "$BREAK" ] && [ "$BREAK" != cleanup ]; then case "$cmd" in *"$BREAK"*) exit 255;; esac; fi
exec /bin/sh -c "$cmd"`);
  script("systemctl", "echo LoadState=not-found; echo ActiveState=inactive; exit 4");
  script("stat", 'wc -c < "$3" | tr -d " "');
  script("loginctl", "echo Linger=yes");
  script("systemd-run", 'echo started >> "$BOX/starts"; exit 42');
  writeFileSync(events, "");
  writeFileSync(join(remote, "out.jsonl"), '{"type":"result"}');
  writeFileSync(join(remote, "exit"), "0");
  writeFileSync(join(remote, "final.txt"), "answer");
  writeFileSync(join(remote, "stamp"), "");
  writeFileSync(join(remote, "work", "change"), "worker");
  const meta = { cwd, build: true, binding: null, startMs: Date.now(), startCommit: null, eventsStart: 0, localBytes: 0, promptBytes: 5 };
  const record = records.runRecordFor({ host, id, bytes: 0, shipped: [], stayed: [], runner: "claude" }, settings, meta);
  records.saveRun(path, { ...record, caps });
  const bun = [process.execPath, "--no-env-file", "--preload", offline];
  const resume = (failure = "") => Bun.spawnSync([...bun, join(import.meta.dir, "../Fleet.ts"), "reattach", id],
    { cwd, timeout: 5000, env: { ...env, BREAK: failure } });
  const transport: Transport = (_, command) => ({ argv: ["/bin/sh", "-c", command], env: { HOME: box } });
  return { cwd, box, work, slug, remote, path, result, events, id, meta, env, bun, script, resume, transport };
}

for (const failure of ["final.txt", "$d/agent-timeout", "tar --null"]) {
  test(`loss of ${failure} during collection retains both copies for reattach`, () => {
    const f = fixture();
    const failed = f.resume(failure);
    expect(failed.exitCode, failed.stderr.toString()).toBe(1);
    expect([existsSync(f.path), existsSync(f.remote), existsSync(f.result)]).toEqual([true, true, false]);
    const resumed = f.resume();
    expect(resumed.exitCode, resumed.stderr.toString()).toBe(0);
    expect(JSON.parse(text(f.result)).final_message).toBe("answer");
    expect(text(join(f.cwd, "change"))).toBe("worker");
    expect(text(join(f.box, "order"))).toBe("published\n");
    expect([existsSync(f.path), existsSync(f.remote)]).toEqual([false, false]);
  });
}

test("failed result rename leaves changes checkpointed and a retry preserves subsequent Mac edits", () => {
  const f = fixture();
  mkdirSync(f.result);
  const first = f.resume();
  expect(first.exitCode, first.stderr.toString()).toBe(1);
  expect(existsSync(f.path) && existsSync(f.remote)).toBe(true);
  expect(text(join(f.cwd, "change"))).toBe("worker");
  expect(existsSync(join(f.remote, "handed-back"))).toBe(false);
  writeFileSync(join(f.cwd, "change"), "mine");
  rmSync(f.result, { recursive: true });
  const second = f.resume();
  expect(second.exitCode, second.stderr.toString()).toBe(0);
  expect(text(join(f.cwd, "change"))).toBe("mine");
  expect(text(join(f.box, "ack"))).toBe("published\n");
  expect(JSON.parse(text(f.result)).verdict).toBe("success");
});

test("lost cleanup acknowledgement resumes only cleanup and keeps the published answer", () => {
  const f = fixture();
  f.resume("cleanup");
  expect([existsSync(f.path), existsSync(f.remote), existsSync(join(f.box, "order"))]).toEqual([true, false, true]);
  const before = text(f.result);
  const again = f.resume();
  expect(again.exitCode, again.stderr.toString()).toBe(0);
  expect(text(f.result)).toBe(before);
  expect(existsSync(f.path)).toBe(false);
});

test("SIGKILL after the synthetic separator resumes at the exact remote byte", async () => {
  const f = fixture(), data = Buffer.from('{"end":"é"}');
  const log = records.eventLog(f.events, f.path, records.findRun(f.work, f.id).record);
  await unit.followBytes(0, async (_, emit) => { emit(data); return { code: 0, stderrTail: "" }; }, log.remote);
  log.close(); // process lost before end()
  const resumed = records.eventLog(f.events, f.path, records.findRun(f.work, f.id).record);
  expect(resumed.start).toBe(data.length);
  resumed.end(data.length);
  resumed.close();
  expect(text(f.events)).toBe(data.toString() + "\n");
});

test("a never launched unit gets one explicit retry and no false completion", () => {
  const f = fixture();
  for (const file of ["exit", "out.jsonl"]) unlinkSync(join(f.remote, file));
  const first = f.resume(), second = f.resume();
  expect(first.stderr.toString()).toContain("never launched");
  expect(second.stderr.toString()).toContain("relaunch exhausted");
  expect(text(join(f.box, "starts"))).toBe("started\n");
  expect(existsSync(f.path) && !existsSync(f.result)).toBe(true);
});

test("a unit killed before its first event reports the saved systemd failure, not a missing launch", () => {
  const f = fixture();
  for (const file of ["exit", "out.jsonl"]) unlinkSync(join(f.remote, file));
  writeFileSync(join(f.remote, "unit.result"), "Result=oom-kill\nExecMainStatus=9\nExecMainCode=2\noom-kill\n");
  const r = f.resume();
  expect(r.stderr.toString()).not.toContain("never launched");
  expect(r.stderr.toString() + text(f.result)).toContain("oom-kill");
  expect(existsSync(join(f.box, "starts"))).toBe(false);
});

test("the losing launch cannot clear or publish another owner's result before any record exists", () => {
  const f = fixture();
  unlinkSync(f.path);
  const lock = records.lockRun(f.slug, "Astra");
  try {
    writeFileSync(f.result, "winner");
    const r = Bun.spawnSync([...f.bun, join(import.meta.dir, "../../TOOLS/CodexProgress.ts"), "--slug=example", "--host=box",
      "--runner=claude", "--cwd", f.cwd, "--prompt=task"], { cwd: f.cwd, env: f.env, timeout: 4000 });
    expect(text(f.result)).toBe("winner");
    expect(r.stderr.toString()).toContain("coordinator lock");
    expect(text(f.events)).toBe("");
  } finally { lock.release(); }
});

test("runner signal with a numeric exit never imports partial edits", () => {
  const f = fixture();
  writeFileSync(join(f.remote, "agent-signal"), "SIGTERM");
  const r = f.resume();
  expect(r.exitCode, r.stderr.toString()).toBe(1);
  expect(JSON.parse(text(f.result)).reason).toContain("SIGTERM");
  expect(existsSync(join(f.cwd, "change"))).toBe(false);
});

test("copied builds detect changed writes, deletes and additions after record round trip", async () => {
  const f = fixture();
  for (const p of ["write", "delete"]) writeFileSync(join(f.cwd, p), "base");
  rmSync(f.remote, { recursive: true });
  const staged = await worker.stage({ host, id: f.id, cwd: f.cwd, prompt: "brief", transport: f.transport, runner: "claude" });
  records.saveRun(f.path, records.runRecordFor(staged, settings, f.meta));
  const restored = records.findRun(f.work, f.id).record.staged;
  const work = join(f.remote, "work");
  unlinkSync(join(work, "delete"));
  for (const p of ["write", "add"]) writeFileSync(join(work, p), "worker");
  for (const p of ["write", "delete", "add"]) writeFileSync(join(f.cwd, p), "mine");
  const collect = () => worker.collect({ staged: { ...restored, id: f.id, host }, cwd: f.cwd, build: true, sessionsHome: f.slug, transport: f.transport });
  await expect(collect()).rejects.toThrow(/conflict.*delete.*add.*write/);
  for (const p of ["write", "delete", "add"]) expect(text(join(f.cwd, p))).toBe("mine");
  for (const p of ["write", "delete"]) writeFileSync(join(f.cwd, p), "base");
  unlinkSync(join(f.cwd, "add"));
  await collect();
  await collect();
  expect(text(join(f.cwd, "write"))).toBe("worker");
  expect(existsSync(join(f.cwd, "delete"))).toBe(false);
});

test("unit spec and argv contain only the broker port, even before the first follow", async () => {
  const f = fixture(), grant = "a".repeat(64);
  const privateSpec = { ...spec, broker: { grant, port: 22222 } };
  const argv = unit.unitArgv(f.id, privateSpec, 0, caps);
  expect(argv.join(" ")).not.toMatch(/base64|aaaaaaa/);
  await worker.writeSpec(host, f.id, privateSpec, caps, (h, cmd) => {
    expect(cmd).not.toContain(grant);
    return f.transport(h, cmd);
  });
  const path = join(f.remote, "spec.json");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(text(path).includes(grant)).toBe(false);
  expect(JSON.parse(text(path))).toMatchObject({ broker: { port: 22222 }, unit: true, caps });
});

test("cap mismatch stops the unit before play and reports the controller", () => {
  const f = fixture();
  writeFileSync(join(f.remote, "run-caps.ts"), 'console.error("cpu.max unavailable"); process.exit(1);');
  writeFileSync(join(f.remote, "play.ts"), 'await Bun.write("ran","yes")');
  const shell = unit.unitArgv(f.id, spec, 0, caps).slice(-3);
  const result = Bun.spawnSync(shell, { cwd: f.remote });
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(f.remote, "ran"))).toBe(false);
  expect(text(join(f.remote, "unit-fault"))).toContain("cpu.max");
});

test("verify this cgroup's memory pages and quota ratio, rejecting absent or unlimited controllers", async () => {
  const { verifyCaps } = await import("../lib/run-caps");
  const group = join(root, "user.slice", "unit");
  mkdirSync(group, { recursive: true });
  const verify = (memoryMax = "5G") => verifyCaps({ ...caps, memoryMax }, "0::/user.slice/unit\n", root, 4096);
  expect(() => verify()).toThrow(/memory.max/);
  writeFileSync(join(group, "memory.max"), "5368709120");
  expect(() => verify()).toThrow(/cpu.max/);
  writeFileSync(join(group, "cpu.max"), "max 100000");
  expect(() => verify()).toThrow(/cpu.max/);
  writeFileSync(join(group, "cpu.max"), "266660 100000");
  expect(() => verify()).toThrow(/cpu.max/);
  writeFileSync(join(group, "cpu.max"), "53334 20000");
  verify();
  verify("5368709121");
  expect(() => verify("6G")).toThrow(/memory.max/);
});

test("staging interruption leaves a private brief and resumes through the real CLI", () => {
  const f = fixture();
  unlinkSync(f.path);
  const at = new Date().toISOString();
  const env = { ...f.env, FLEET_ACCOUNTS: join(f.box, "pool.json"), BREAK: "prompt.txt" };
  writeFileSync(env.FLEET_ACCOUNTS, JSON.stringify({ accounts: [{ host: "box", lane: "claude", slug: "primary", readAt: at,
    fiveHour: { pct: 0, resetsAt: new Date(Date.now() + 3600_000).toISOString() } }] }));
  const launch = Bun.spawnSync([...f.bun, join(import.meta.dir, "../../TOOLS/CodexProgress.ts"), "--slug=example", "--host=box",
    "--runner=claude", "--cwd", f.cwd, "--prompt=private brief"], { cwd: f.cwd, env, timeout: 5000 });
  expect(existsSync(f.path), launch.stderr.toString()).toBe(true);
  const record = JSON.parse(text(f.path));
  expect(record.staging).toBe(true);
  expect(text(f.path)).not.toContain("private brief");
  expect(statSync(f.path + ".brief").mode & 0o777).toBe(0o600);
  f.script("systemd-run", `test -s run-caps.ts && test -s spec.json || exit 42
cat prompt.txt > final.txt; : >out.jsonl; echo 0 >exit`);
  const resumed = Bun.spawnSync([...f.bun, join(import.meta.dir, "../Fleet.ts"), "reattach", record.runId],
    { cwd: f.cwd, env: f.env, timeout: 5000 });
  expect(resumed.exitCode, resumed.stderr.toString()).toBe(0);
  expect(JSON.parse(text(f.result)).final_message).toBe("private brief");
  expect(existsSync(f.path + ".brief")).toBe(false);
}, 12000);

test("fleet clean preserves a collectable unit beyond its lease", async () => {
  const f = fixture();
  const { CLEAN_COMMAND } = await import("../jobs/run");
  for (const name of ["spec.json", "run-caps.ts"]) writeFileSync(join(f.remote, name), "");
  const r = Bun.spawnSync(["/bin/sh", "-c", CLEAN_COMMAND], { env: { HOME: f.box, PATH: "/usr/bin:/bin" } });
  expect(r.exitCode).toBe(0);
  expect(existsSync(join(f.remote, "final.txt"))).toBe(true);
});

test("the Codex supervisor persists the name of a signaled runner", () => {
  const f = fixture();
  f.script("codex", 'if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r= w=1"; exit 0; fi; kill -TERM $$');
  writeFileSync(join(f.remote, "prompt.txt"), "brief");
  writeFileSync(join(f.remote, "spec.json"), JSON.stringify({ ...spec, unit: true, deny: { home: ["absent"] } }));
  const r = Bun.spawnSync([process.execPath, "--no-env-file", worker.PLAY_FILE, f.remote],
    { cwd: f.remote, env: { PATH: f.env.PATH, HOME: f.box }, timeout: 4500 });
  expect(existsSync(join(f.remote, "agent-signal")), r.stderr.toString()).toBe(true);
  expect(text(join(f.remote, "agent-signal"))).toBe("SIGTERM");
});

// Bun before 1.4 captures timers scheduled before jest.useFakeTimers, so the real ticks below never fire there.
// Fleet boxes run 1.4.x, where both tests pass; on older Bun they show as skipped, not passed.
const fakeTimersKeepRealTicks = Bun.semver.satisfies(Bun.version, ">=1.4.0");

// Run the real supervisor without a follower. Only its clock and the broker response are simulated.
function detachedCodex(reconnect: boolean, expiresInSeconds = 600) {
  const f = fixture();
  const ticks = 60, tickMs = 30_000;
  // Keep the independent agent timeout beyond the fake clock so a renewed run can cross the old expiry.
  const agentMs = (ticks + 1) * tickMs;
  const record = records.findRun(f.work, f.id).record;
  record.staged.runner = "codex";
  records.saveRun(f.path, record);
  const auth = (exp: number) => JSON.stringify({ tokens: {
    access_token: `fake.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.test`, refresh_token: "", account_id: "acct-1",
  } });
  mkdirSync(join(f.remote, "codexhome"));
  mkdirSync(join(f.remote, "broker"));
  writeFileSync(join(f.remote, "broker", "grant"), "a".repeat(64));
  writeFileSync(join(f.remote, "prompt.txt"), "brief");
  writeFileSync(join(f.remote, "spec.json"), JSON.stringify({ ...spec, unit: true, agentMs, broker: { port: 20000 },
    account: "c1", accountHeld: "mac", credential: { lane: "codex", slug: "c1", auth: auth(expiresInSeconds) }, deny: { home: ["absent"] } }));
  f.script("codex", `if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r=1 w=1"; exit 0; fi
trap 'echo stopped > ../stopped; exit 0' TERM
echo partial > change
touch ../ready
i=0
while [ ! -f ../past-expiry ]; do i=$((i+1)); [ "$i" -lt 400 ] || exit 1; sleep 0.01; done
echo finished > change`);
  const clock = join(f.box, "clock.ts");
  writeFileSync(clock, `
    import { jest } from "bun:test";
    import { existsSync, writeFileSync } from "node:fs";
    // Schedule real ticks before installing the supervisor's fake clock.
    for (let i = 1; i <= ${ticks}; i++) setTimeout(() => {
      if (!existsSync("ready")) return;
      jest.advanceTimersByTime(${tickMs});
      if (existsSync("unit-fault")) writeFileSync("fault-time", String(Date.now()), { flag: "wx" });
      if (Date.now() > ${expiresInSeconds * 1000}) writeFileSync("past-expiry", "");
    }, 50 * i);
    jest.useFakeTimers({ now: 0 });
    let attempts = 0;
    globalThis.fetch = async () => {
      writeFileSync("attempts", String(++attempts));
      if (attempts === 1) throw Error("forward lost");
      return ${reconnect ? `Response.json({ auth: ${JSON.stringify(auth(7200))} })` : "new Promise(() => {})"};
    };
  `);
  const run = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", clock, worker.PLAY_FILE, f.remote],
    { cwd: f.remote, env: { PATH: f.env.PATH, HOME: f.box }, timeout: 4000 });
  writeFileSync(join(f.remote, "exit"), String(run.exitCode));
  return { ...f, run };
}

test("a unit delayed until the last seconds of its login refuses to start Codex", () => {
  const f = detachedCodex(false, 5);
  expect(f.run.exitCode).toBe(1);
  expect(text(join(f.remote, "unit-fault"))).toBe("login-expired");
  expect(existsSync(join(f.remote, "ready"))).toBe(false);
});

test.skipIf(!fakeTimersKeepRealTicks)("detached Codex stops before login expiry even during a pending retry, and reattach saves partial work", () => {
  const f = detachedCodex(false);
  expect(f.run.exitCode).not.toBe(0);
  expect(text(join(f.remote, "attempts")), f.run.stderr.toString()).toBe("2");
  expect(text(join(f.remote, "unit-fault")).trim()).toBe("login-expired");
  expect(Number(text(join(f.remote, "fault-time")))).toBeLessThan(600_000);
  expect(text(join(f.remote, "stopped"))).toBe("stopped\n");
  expect(text(join(f.remote, "work", "change"))).toBe("partial\n");
  f.resume("tar --null");
  expect(existsSync(f.remote) && existsSync(f.path) && !existsSync(f.result)).toBe(true);
  const resumed = f.resume();
  expect(resumed.exitCode, resumed.stderr.toString()).toBe(1);
  expect(JSON.parse(text(f.result))).toMatchObject({ verdict: "error", reason: "login-expired" });
  expect(existsSync(join(f.cwd, "change"))).toBe(false);
  expect(JSON.parse(text(join(f.slug, "login-expired.patch"))).changed).toMatchObject([
    { path: "change", base64: Buffer.from("partial\n").toString("base64") },
  ]);
  expect(text(join(f.box, "ack"))).toBe("published\n");
  expect(existsSync(f.remote)).toBe(false);
});

test.skipIf(!fakeTimersKeepRealTicks)("detached Codex clears its warning after renewal and runs beyond the old expiry", () => {
  const f = detachedCodex(true);
  expect(f.run.exitCode, f.run.stderr.toString()).toBe(0);
  expect(text(join(f.remote, "attempts"))).toBe("2");
  expect(f.run.stderr.toString()).toContain("renewal recovered");
  expect(existsSync(join(f.remote, "unit-fault"))).toBe(false);
  expect(text(join(f.remote, "work", "change"))).toBe("finished\n");
});

const change = (name: string) => `diff --git a/${name} b/${name}
new file mode 100644
--- /dev/null
+++ b/${name}
@@ -0,0 +1 @@
+worker
`;

test("reattach archives an expired unit's Git patch without applying it or reporting a quota limit", () => {
  const f = fixture();
  const record = records.findRun(f.work, f.id).record;
  record.staged.runner = "codex";
  record.staged.git = { root: f.cwd, key: "a".repeat(16), base: "b".repeat(40) };
  records.saveRun(f.path, record);
  writeFileSync(join(f.remote, "unit-fault"), "login-expired");
  writeFileSync(join(f.remote, "agent.patch"), change("new"));
  f.resume("cleanup");
  expect(records.findRun(f.work, f.id).record.collected).toMatchObject({ fault: "login-expired", limited: false, timedOut: false });
  expect(text(join(f.slug, "login-expired.patch"))).toBe(change("new"));
  expect(existsSync(join(f.cwd, "new"))).toBe(false);
});

test("an interrupted multi-file git handback resumes without replaying applied files", async () => {
  const f = fixture();
  const { applyPatch } = await import("../lib/repo");
  expect(Bun.spawnSync(["git", "init", "-q", f.cwd]).exitCode).toBe(0);
  const patch = Buffer.from(change("one") + change("two"));
  writeFileSync(join(f.cwd, "one"), "worker\n");
  expect(applyPatch(f.cwd, patch).ok).toBe(true);
  expect(applyPatch(f.cwd, patch).ok).toBe(true);
  expect(text(join(f.cwd, "two"))).toBe("worker\n");
});

for (const reason of ["oom-kill", "signal", "timeout"]) {
  test(`systemd ${reason} overrides exit 0 through the CLI and suppresses handback`, () => {
    const f = fixture();
    writeFileSync(join(f.remote, "unit.result"), `Result=${reason}\nExecMainCode=2\nExecMainStatus=9\n`);
    const r = f.resume();
    expect(r.exitCode, r.stderr.toString()).toBe(1);
    expect(JSON.parse(text(f.result)).reason).toContain(reason);
    expect(existsSync(join(f.cwd, "change"))).toBe(false);
  });
}

test("a lost session transfer after applying edits keeps the run retryable", () => {
  const f = fixture();
  const record = records.findRun(f.work, f.id).record;
  record.staged.runner = "codex";
  records.saveRun(f.path, record);
  const r = f.resume("codexhome/sessions");
  expect(r.exitCode, r.stderr.toString()).toBe(1);
  expect(text(join(f.cwd, "change"))).toBe("worker");
  expect(existsSync(f.path) && existsSync(f.remote)).toBe(true);
  const retry = f.resume();
  expect(retry.exitCode, retry.stderr.toString()).toBe(0);
  expect(JSON.parse(text(f.result)).verdict).toBe("success");
});

test("resubmitting an absent unit counts RAM reserved since the last check", () => {
  const f = fixture();
  for (const file of ["exit", "out.jsonl"]) unlinkSync(join(f.remote, file));
  const dir = join(f.env.LIFEOS_DIR, "MEMORY", "STATE", "fleet");
  mkdirSync(dir, { recursive: true });
  const pending = { id: "other", item: "staging", host: host.name, runner: "claude", pid: process.pid,
    at: new Date().toISOString(), cores: 5, ramGb: 11 };
  writeFileSync(join(dir, "leases.json"), JSON.stringify({ leases: [pending] }));
  const denied = f.resume();
  expect(denied.stderr.toString()).toContain("memory 78.75% over 75%");
  expect(existsSync(join(f.box, "starts"))).toBe(false);
  expect(records.findRun(f.work, f.id).record.relaunched).toBeUndefined();
});

test("an absent unit can be relaunched to completion with the saved caps", () => {
  const f = fixture();
  for (const file of ["exit", "out.jsonl"]) unlinkSync(join(f.remote, file));
  f.script("systemd-run", `case "$*" in *MemoryMax=5G*CPUQuota=266.67%*) ;; *) exit 42;; esac
echo started >> "$BOX/starts"; : >out.jsonl; echo 0 >exit`);
  const r = f.resume();
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  expect(text(join(f.box, "starts"))).toBe("started\n");
  expect(JSON.parse(text(f.result)).final_message).toBe("answer");
});

test("reattach may collect from an excluded box but cannot submit a missing unit there", () => {
  const f = fixture();
  const roster = JSON.parse(text(f.env.FLEET_ROSTER));
  writeFileSync(f.env.FLEET_ROSTER, JSON.stringify({ ...roster, exclude: [host.name] }));
  for (const file of ["exit", "out.jsonl"]) unlinkSync(join(f.remote, file));
  f.script("systemd-run", 'echo started > "$BOX/starts"; : >out.jsonl; echo 0 >exit');
  const denied = f.resume();
  expect(existsSync(join(f.box, "starts"))).toBe(false);
  expect(denied.stderr.toString()).toContain("excluded");
  writeFileSync(join(f.remote, "exit"), "0");
  writeFileSync(join(f.remote, "out.jsonl"), '{"type":"result"}');
  expect(f.resume().exitCode).toBe(0);
});

test("staging rechecks exclusion and load before writing to the box", async () => {
  const f = fixture();
  const roster = JSON.parse(text(f.env.FLEET_ROSTER));
  const previous = { roster: process.env.FLEET_ROSTER, state: process.env.FLEET_STATE };
  let calls = 0;
  const stage = () => worker.stage({
    host, id: f.id, cwd: f.cwd, prompt: "build", unit: true,
    transport: () => { calls++; throw new Error("unexpected transport"); },
  });
  try {
    process.env.FLEET_ROSTER = f.env.FLEET_ROSTER;
    process.env.FLEET_STATE = join(f.box, "check.json");
    writeFileSync(f.env.FLEET_ROSTER, JSON.stringify({ ...roster, exclude: [host.name] }));
    await expect(stage()).rejects.toThrow("excluded");
    writeFileSync(f.env.FLEET_ROSTER, JSON.stringify(roster));
    const at = new Date().toISOString();
    await expect(stage()).rejects.toThrow("no load reading");
    const facts = { cores: 8, load: { ...idleLoad, memPct: 90 } };
    writeFileSync(process.env.FLEET_STATE, JSON.stringify({ at, machines: [{ name: host.name, at, facts }] }));
    await expect(stage()).rejects.toThrow("ceiling");
    expect(calls).toBe(0);
  } finally {
    if (previous.roster === undefined) delete process.env.FLEET_ROSTER;
    else process.env.FLEET_ROSTER = previous.roster;
    if (previous.state === undefined) delete process.env.FLEET_STATE;
    else process.env.FLEET_STATE = previous.state;
  }
});
