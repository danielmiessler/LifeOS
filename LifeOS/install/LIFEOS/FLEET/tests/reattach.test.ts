import { idleLoad } from "./box-state";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRecordFor, saveRun } from "../lib/run-record";

const preload = join(import.meta.dir, "offline.ts");

for (const killed of [false, true]) test(`Fleet CLI recovers ${killed ? "a killed" : "a finished"} build without relaunching`, () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-cli-")));
  try {
    const install = join(root, "install", "LIFEOS"), slug = join(install, "MEMORY", "WORK", "example"), cwd = join(root, "task");
    const remote = join(root, "box", "fleet", "worker", "worker-1"), bin = join(root, "bin");
    for (const dir of [slug, cwd, bin, join(remote, "work")]) mkdirSync(dir, { recursive: true });
    const host = { name: "testbox", ssh: "testbox" };
    const roster = join(root, "fleet.json");
    writeFileSync(roster, JSON.stringify({ machines: [{ ...host, os: "linux", owned: true, enrolled: new Date().toISOString() }] }));
    writeFileSync(join(bin, "ssh"), `#!/bin/sh
for cmd do :; done
case "$cmd" in *systemd-run*) exit 42;; esac
export HOME="$BOX"
exec /bin/sh -c "$cmd"
`, { mode: 0o700 });
    writeFileSync(join(bin, "systemctl"), '#!/bin/sh\necho LoadState=not-found; echo ActiveState=inactive; exit 4\n', { mode: 0o700 });
    writeFileSync(join(bin, "stat"), '#!/bin/sh\nwc -c < "$3" | tr -d " "\n', { mode: 0o700 });
    const start = '{"type":"fleet.worker.placed"}\n', first = '{"type":"assistant","text":"é"}\n';
    const last = '{"type":"result","result":"finished"}\n';
    const file = join(slug, "astra-events.jsonl"), path = join(slug, "fleet-run.json");
    writeFileSync(file, start + first);
    writeFileSync(join(remote, "out.jsonl"), first + last);
    writeFileSync(join(remote, "stamp"), "");
    writeFileSync(join(remote, "work", "new.txt"), "change");
    if (killed) writeFileSync(join(remote, "unit.result"), "Result=signal\nExecMainCode=2\nExecMainStatus=9\n");
    else {
      writeFileSync(join(remote, "exit"), "0\n");
      writeFileSync(join(remote, "final.txt"), "finished");
    }
    const record = runRecordFor({ host, id: "worker-1", bytes: 0, shipped: [], stayed: [], runner: "claude" },
      { agent: "Astra", model: "m", effort: "low", net: "off", timeoutMs: 60_000 },
      { cwd, build: true, binding: { session_id: "session", agent_id: "agent" }, startMs: Date.now(), startCommit: null,
        eventsStart: 0, localBytes: Buffer.byteLength(start), promptBytes: 5, account: "primary" });
    // Older coordinators left the count out entirely.
    saveRun(path, { ...record, brokerRowsLost: killed ? undefined : 3 });
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", preload, join(import.meta.dir, "..", "Fleet.ts"), "reattach", "worker-1"], {
      cwd: root, timeout: 4000, env: { NODE_ENV: "test", FLEET_TEST_OFFLINE: "1", HOME: root, LIFEOS_DIR: install, FLEET_ROSTER: roster,
        BOX: join(root, "box"), PATH: bin + ":/usr/bin:/bin" },
    });
    expect(run.exitCode, run.stderr.toString()).toBe(killed ? 1 : 0);
    const result = JSON.parse(readFileSync(join(slug, "astra-result.json"), "utf8"));
    expect(result).toEqual(JSON.parse(run.stdout.toString()));
    expect(result).toMatchObject({ verdict: killed ? "error" : "success", session_id: "session", agent_id: "agent", account: "primary" });
    expect(result.broker_rows_lost).toBe(killed ? 0 : 3);
    if (killed) {
      expect(result.reason).toContain("signal");
      expect(existsSync(join(cwd, "new.txt"))).toBe(false);
    } else {
      expect(result.final_message).toBe("finished");
      expect(readFileSync(join(cwd, "new.txt"), "utf8")).toBe("change");
    }
    expect(readFileSync(file, "utf8").split("\n").slice(0, 3).join("\n") + "\n").toBe(start + first + last);
    expect(existsSync(remote)).toBe(false);
    expect(existsSync(path)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const [phase, title] of [
  ["", "a new coordinator resumes the exact cursor after the coordinator dies"],
  ["launch", "reattach rotates the broker while the old forward is still occupied"],
  ["unsubmitted", "late reattach gives an unsubmitted unit a broker through its real agent deadline"],
  ["legacy", "an expired pre-upgrade record can launch its never-submitted brokered unit"],
  ["interrupted", "SIGKILL during dispatch counts only the unresolved attempt on reattach"],
] as const) test(title, async () => {
  const broker = !!phase, late = phase === "unsubmitted" || phase === "legacy";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-restart-")));
  const install = join(root, "install", "LIFEOS"), cwd = join(root, "task"), box = join(root, "box");
  const bin = join(box, ".bun", "bin"), slug = join(install, "MEMORY", "WORK", "test");
  const env = { HOME: root, NODE_ENV: "test", FLEET_TEST_OFFLINE: "1", LIFEOS_DIR: install, FLEET_ROSTER: join(root, "roster.json"),
    TEST_BROKER: late ? "unsubmitted" : phase, FLEET_STATE: join(root, "state.json"), FLEET_ACCOUNTS: join(root, "accounts.json"), BOX: box, PATH: bin + ":/usr/bin:/bin" };
  const first = '{"type":"assistant","text":"α"}', last = '{"type":"result","result":"ok"}';
  const script = (name: string, command: string) => writeFileSync(join(bin, name), "#!/bin/sh\n" + command, { mode: 0o700 });
  const bun = [process.execPath, "--no-env-file", "--preload", preload];
  let coordinator: ReturnType<typeof Bun.spawn> | undefined;
  try {
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, "bun"));
    const agents = join(root, ".claude/LIFEOS/DOCUMENTATION/Agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "AgentSystem.md"), "# Agents\n\n## Agent card\n\nA test worker.\n");
    mkdirSync(cwd);
    const at = new Date().toISOString();
    writeFileSync(env.FLEET_ROSTER, JSON.stringify({ machines: [{ name: "box", ssh: "box", os: "linux", owned: true, enrolled: at }] }));
    writeFileSync(env.FLEET_STATE, JSON.stringify({ at, machines: [{ name: "box", at, reachable: true, capabilities: { jobs: true, slots: 2 },
      facts: { os: "linux", load: idleLoad, ramGb: 16, cores: 8, tools: { claude: "1" }, logins: { claude: true }, bwrapOk: true } }] }));
    writeFileSync(env.FLEET_ACCOUNTS, JSON.stringify({ accounts: [{ host: "box", lane: "claude", slug: "primary", readAt: at,
      fiveHour: { pct: 0, resetsAt: new Date(Date.now() + 3600_000).toISOString() } }] }));
    script("ssh", `for cmd do :; done
export HOME="$BOX"
case "$cmd" in *FLEET_END*)
  if printf '%s' "$*" | grep -Eq '[a-f0-9]{64}'; then exit 42; fi
  if [ "$TEST_BROKER" = unsubmitted ]; then touch "$BOX/before-submit"; cat >/dev/null; exit 255; fi
  if [ -f "$BOX/occupied" ] && printf '%s\\n' "$@" | grep -qF "$(cat "$BOX/occupied")"; then echo "old forward occupied" >&2; exit 42; fi
  if [ -f "$BOX/occupied" ] || { [ -f "$BOX/before-submit" ] && printf '%s' "$cmd" | grep -q systemd-run; }; then
    if [ ! -f "$BOX/collision" ]; then
      printf '%s\\n' "$@" | grep '^127[.]0[.]0[.]1:' > "$BOX/collision"
      echo "Error: remote port forwarding failed for listen port $(cut -d: -f2 "$BOX/collision")" >&2
      exit 255
    fi
  fi
  printf '%s\\n' "$@" | grep '^127[.]0[.]0[.]1:' >> "$BOX/forwards"
  # The coordinator may already be gone when the follower writes its final diagnostic.
  trap '' PIPE
  trap 'echo closed >> "$BOX/closed"' EXIT
  /bin/sh -c "$cmd"; exit $?;;
esac
exec /bin/sh -c "$cmd"`);
    script("loginctl", 'echo Linger=yes');
    script("stat", 'wc -c < "$3" | tr -d " "');
    script("systemctl", `if [ ! -f out.jsonl ]; then echo LoadState=not-found; exit 4; fi
if [ -n "$TEST_BROKER" ] && [ -f play.ts ]; then
  touch "$BOX/ready-$TEST_BROKER"
  while [ ! -f "$BOX/called-$TEST_BROKER" ] && [ -d "$BOX" ]; do sleep 0.05; done
fi
if [ -f exit ] || [ ! -f play.ts ]; then echo ActiveState=inactive; else echo ActiveState=active; fi`);
    script("systemd-run", `echo launched >> "$BOX/starts"
case "$*" in *RuntimeMaxSec=360*MemoryMax=7730941132*CPUQuota=400%*) ;; *) exit 42;; esac
if [ -n "$TEST_BROKER" ]; then
  test -s broker/grant || { echo "unit submitted without broker" >&2; exit 42; }
  echo "$(( $(date +%s) + 59 ))000" >broker/deadline
fi
echo '${first}' > out.jsonl
if [ "$TEST_BROKER" = resume ]; then echo '${last}' >>out.jsonl; echo 0 >exit; fi`);
    const proc = Bun.spawn([...bun, join(import.meta.dir, "../../TOOLS/CodexProgress.ts"), "--slug=test", "--host=box",
      "--runner=claude", ...(broker ? ["--broker=gemini"] : []), "--cwd", cwd, "--timeout-ms=60000", "--prompt=launch-brief"], { cwd, env, stdout: "pipe", stderr: "pipe" });
    coordinator = proc;
    const events = join(slug, "astra-events.jsonl");
    for (let i = 0; i < 200 && proc.exitCode === null; i++) {
      if (late ? existsSync(join(box, "before-submit")) : existsSync(events) && readFileSync(events, "utf8").includes(first)) break;
      await Bun.sleep(25);
    }
    if (proc.exitCode !== null) throw new Error(await new Response(proc.stderr).text() + await new Response(proc.stdout).text());
    if (late) expect(existsSync(join(box, "before-submit"))).toBe(true);
    else expect(readFileSync(events, "utf8")).toContain(first);
    proc.kill("SIGKILL");
    await proc.exited;
    const raw = readFileSync(join(slug, "fleet-run.json"), "utf8");
    expect(raw).not.toContain("launch-brief");
    const { runId, brokerPort } = JSON.parse(raw);
    const remote = join(box, "fleet", "worker", runId);
    let oldGrant = "";
    if (late) {
      const record = JSON.parse(raw);
      record.startMs = Date.now() - 120_000;
      if (phase === "legacy") {
        delete record.brokerVersion;
        record.brokerExpiresAt = Date.now() - 60_000;
        rmSync(join(remote, "play.ts"));
        rmSync(join(remote, "inference-endpoint.ts"));
      }
      if (record.brokerExpiresAt) record.brokerExpiresAt = Date.now() - 60_000;
      saveRun(join(slug, "fleet-run.json"), record);
    } else if (broker) {
      expect(Number.isInteger(brokerPort)).toBe(true);
      const file = join(remote, "broker", "grant");
      oldGrant = readFileSync(file, "utf8").split("\n")[0]!;
      expect(/^[a-f0-9]{64}$/.test(oldGrant)).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect((raw + readFileSync(join(remote, "spec.json"), "utf8")).includes(oldGrant)).toBe(false);
      for (let i = 0; i < 100 && !existsSync(join(box, "closed")); i++) await Bun.sleep(25);
      expect(existsSync(join(box, "closed"))).toBe(true);
      if (phase === "launch") writeFileSync(join(box, "occupied"), `127.0.0.1:${brokerPort}:`);
      if (phase === "interrupted") {
        expect(readFileSync(join(box, "called-interrupted"), "utf8")).toBe("dispatched");
        expect(JSON.parse(raw).brokerRowsLost).toBe(1);
      }
    }
    if (broker) env.TEST_BROKER = "resume";
    if (!late) writeFileSync(join(remote, "out.jsonl"), first + "\n" + last + "\n");
    writeFileSync(join(remote, "final.txt"), "ok");
    if (!late) writeFileSync(join(remote, "exit"), "0\n");
    const resumed = Bun.spawnSync([...bun, join(import.meta.dir, "../Fleet.ts"), "reattach", runId], { cwd, env, timeout: 4000 });
    expect(resumed.exitCode, resumed.stderr.toString()).toBe(0);
    expect(JSON.parse(readFileSync(join(slug, "astra-result.json"), "utf8"))).toMatchObject({ verdict: "success", final_message: "ok" });
    if (broker) {
      const forwards = readFileSync(join(box, "forwards"), "utf8").trim().split("\n");
      expect(forwards).toHaveLength(phase === "legacy" ? 1 : 2);
      if (!late) expect(forwards[0]).toBe(`127.0.0.1:${brokerPort}:127.0.0.1:32111`);
      const current = forwards.at(-1)!;
      expect(current).toMatch(/^127\.0\.0\.1:\d+:127\.0\.0\.1:32112$/);
      expect(Number(current.split(":")[1])).not.toBe(brokerPort);
      if (phase === "launch" || late) expect(current).not.toBe(readFileSync(join(box, "collision"), "utf8").trim());
      const lines = readFileSync(events, "utf8");
      expect(readFileSync(join(box, "called-resume"), "utf8")).not.toBe(Bun.SHA256.hash(oldGrant, "hex"));
      if (oldGrant) expect(lines.includes(oldGrant)).toBe(false);
      expect(/[a-f0-9]{64}/.test(lines + resumed.stdout + resumed.stderr)).toBe(false);
      const calls = lines.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "fleet.broker.call");
      expect(calls.map(({ run, status, refused }) => [run, status, refused])).toEqual([
        ...(!late ? [[runId, 200, undefined]] : []), [runId, 200, undefined], [runId, 403, "provider"], [runId, 403, "inactive grant"],
      ]);
      expect(JSON.parse(resumed.stdout.toString()).broker_rows_lost).toBe(late ? 3 : 4);
    }
    expect(readFileSync(join(box, "starts"), "utf8")).toBe("launched\n");
    expect(readFileSync(events, "utf8").split("\n").filter(line => line === first || line === last)).toEqual([first, last]);
    expect(existsSync(remote)).toBe(false);
  } finally {
    if (coordinator && coordinator.exitCode === null && !coordinator.killed) coordinator.kill();
    rmSync(root, { recursive: true, force: true });
  }
}, 12_000);
