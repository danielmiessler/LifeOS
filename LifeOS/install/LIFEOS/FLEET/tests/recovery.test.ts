import { idleLoad, useBoxState } from "./box-state";
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transport } from "../lib/types";
import "./offline";

const records = await import("../lib/run-record");
const { loadRoster, saveRoster } = await import("../lib/roster");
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
  // StartupContext refuses to build an agent card without this doc.
  const agents = join(home, ".claude", "LIFEOS", "DOCUMENTATION", "Agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "AgentSystem.md"), "# Agents\n\n## Agent card\n\nA test worker.\n");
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

function transcriptFixture() {
  const f = fixture();
  const transcriptDir = join(f.env.HOME, ".claude", "projects", "fleet");
  saveRoster({ ...loadRoster(f.env.FLEET_ROSTER), transcriptDir }, f.env.FLEET_ROSTER);
  const project = join(f.remote, "home", ".claude", "projects", "-work");
  mkdirSync(project, { recursive: true });
  return { ...f, project, transcriptDir, target: join(transcriptDir, `box-${f.id}.jsonl`) };
}

const transcript = '{"type":"user","message":{"content":"café"}}\n{"type":"assistant","message":{"content":"done"}}\n';

test("reattach copies only the reported Claude session and a publication retry leaves it intact", () => {
  const f = transcriptFixture();
  writeFileSync(join(f.remote, "out.jsonl"), '{"type":"system","subtype":"init","session_id":"main"}\n{"type":"result"}\n');
  writeFileSync(join(f.project, "main.jsonl"), transcript);
  writeFileSync(join(f.project, "other.jsonl"), "{}\n");
  mkdirSync(f.result);
  expect(f.resume().exitCode).toBe(1);
  expect(text(f.target)).toBe(transcript);
  const stat = statSync(f.target);
  expect(stat.mode & 0o777).toBe(0o600);
  rmSync(f.result, { recursive: true });
  expect(f.resume().exitCode).toBe(0);
  expect(statSync(f.target).ino).toBe(stat.ino);
  expect(text(f.target)).toBe(transcript);
});

function codexTranscriptFixture() {
  const f = transcriptFixture();
  const record = records.findRun(f.work, f.id).record;
  record.staged.runner = "codex";
  records.saveRun(f.path, record);
  return { ...f, target: join(f.transcriptDir, `box-${f.id}.codex.jsonl`) };
}

test("reattach uses the Codex thread's rollout from this run", () => {
  const f = codexTranscriptFixture();
  const sessions = join(f.remote, "codexhome", "sessions", "2026", "12", "17");
  mkdirSync(sessions, { recursive: true });
  const rollout = '{"type":"session_meta","payload":{"id":"thread"}}\n';
  writeFileSync(join(f.remote, "out.jsonl"), '{"type":"thread.started","thread_id":"thread"}\n');
  writeFileSync(join(sessions, "rollout-2026-12-17T12-00-00-thread.jsonl"), rollout);
  writeFileSync(join(sessions, "rollout-2026-12-17T12-01-00-other.jsonl"), "{}\n");
  const result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(text(f.target)).toBe(rollout);
  expect(statSync(f.target).mode & 0o777).toBe(0o600);
  expect(existsSync(join(f.transcriptDir, `box-${f.id}.jsonl`))).toBe(false);
});

test("a linked Codex home cannot supply the rollout or prevent handback", () => {
  const f = codexTranscriptFixture();
  const outside = join(f.env.HOME, "outside");
  mkdirSync(join(outside, "sessions"), { recursive: true });
  writeFileSync(join(outside, "sessions", "rollout-other.jsonl"), "{}\n");
  symlinkSync(outside, join(f.remote, "codexhome"));
  const result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(text(f.events)).toMatch(/fleet\.worker\.collected.*transcript/i);
  expect(existsSync(f.target)).toBe(false);
  expect(text(join(f.box, "ack"))).toBe("published\n");
});

test("unconfigured collection never requests Claude projects and retries skip an existing copy", async () => {
  const f = transcriptFixture();
  const previous = process.env.FLEET_ROSTER;
  const staged = { ...records.findRun(f.work, f.id).record.staged, host, id: f.id };
  let reads = 0;
  const transport: Transport = (machine, command) => {
    if (command.includes("projects")) reads++;
    return f.transport(machine, command);
  };
  const collect = () => worker.collect({ staged, cwd: f.cwd, build: false, sessionsHome: f.slug, transport });
  const source = join(f.project, "only.jsonl");
  writeFileSync(source, transcript);
  try {
    process.env.FLEET_ROSTER = join(f.cwd, "empty.json");
    expect((await collect()).skipped).toEqual([]);
    expect(reads).toBe(0);
    process.env.FLEET_ROSTER = f.env.FLEET_ROSTER;
    await collect();
    expect(text(f.target)).toBe(transcript);
    const inode = statSync(f.target).ino;
    unlinkSync(source);
    expect((await collect()).skipped).toEqual([]);
    expect(reads).toBe(1);
    expect(statSync(f.target).ino).toBe(inode);
  } finally {
    if (previous === undefined) delete process.env.FLEET_ROSTER;
    else process.env.FLEET_ROSTER = previous;
  }
});

for (const failure of ["transfer", "source link", "project link", "target link", "parent link", "ambiguous session"]) {
  test(`transcript ${failure} is logged without affecting handback`, () => {
    const f = transcriptFixture();
    const outside = join(f.env.HOME, "outside.jsonl");
    writeFileSync(outside, "{}\n");
    const source = join(f.project, "main.jsonl");
    if (failure === "source link") symlinkSync(outside, source);
    else if (failure === "project link") {
      rmSync(f.project, { recursive: true });
      symlinkSync(f.env.HOME, f.project);
    } else writeFileSync(source, transcript);
    if (failure === "target link") {
      mkdirSync(f.transcriptDir, { recursive: true });
      symlinkSync(outside, f.target);
    }
    if (failure === "parent link") {
      f.script("find", `if [ "$1" = projects ]; then
        mv "$BOX/../.claude" "$BOX/../redirect"
        ln -s redirect "$BOX/../.claude"
      fi
      exec /usr/bin/find "$@"`);
    }
    if (failure === "ambiguous session") writeFileSync(join(f.project, "other.jsonl"), "{}\n");
    const result = f.resume(failure === "transfer" ? "projects" : "");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(text(f.events)).toMatch(/fleet\.worker\.collected.*transcript/i);
    expect(text(outside)).toBe("{}\n");
    expect(existsSync(f.target)).toBe(failure === "target link");
    expect(text(join(f.cwd, "change"))).toBe("worker");
    expect(text(join(f.box, "ack"))).toBe("published\n");
  });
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

test("staging installs from the clean tip and leaves the conflicting manifests and lockfile for the agent", async () => {
  const f = fixture();
  rmSync(f.remote, { recursive: true });
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@localhost", ...args], { cwd: f.cwd });
    if (r.exitCode) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  git("init", "-q");
  const files = { ".nvmrc": "22.14.0", "package.json": '{"packageManager":"npm@10.9.2"}', "package-lock.json": '{"lockfileVersion":3}' };
  const revision = (conflict: boolean) => {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(f.cwd, name), conflict ? `<<<<<<< HEAD\nother\n=======\n${body}\n>>>>>>> main\n` : body);
    git("add", ".");
    git("commit", "-qm", conflict ? "Conflict" : "Clean");
    return git("rev-parse", "HEAD");
  };
  const checkBase = revision(false), base = revision(true);
  const node = join(f.box, "fleet-cache/node/22.14.0/bin"), npm = join(f.box, "fleet-cache/npm/10.9.2/bin");
  for (const bin of [node, npm]) mkdirSync(bin, { recursive: true });
  writeFileSync(join(node, "node"), "#!/bin/sh\necho v22.14.0\n", { mode: 0o700 });
  writeFileSync(join(npm, "npm"), `#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 10.9.2; exit; fi
test "$1" = ci
test "$(cat package.json)" = '${files["package.json"]}'
mkdir node_modules
cp package-lock.json node_modules/installed
`, { mode: 0o700 });
  symlinkSync(join(npm, "npm"), join(node, "npm"));
  const transport: Transport = (_, command) => ({ argv: ["/bin/sh", "-c", command], env: { HOME: f.box, FLEET_TEST_ANY_OS: "1" } });
  try {
    await worker.stage({ host, id: f.id, cwd: f.cwd, prompt: "Resolve conflicts", transport, runner: "claude",
      git: { root: f.cwd, key: "a".repeat(16), sub: ".", url: "https://forge.invalid/team/shop", base, checkBase } });
  } finally {
    Bun.spawnSync(["chmod", "-R", "u+w", join(f.box, "fleet-cache")]);
  }
  const work = join(f.remote, "work");
  expect(text(join(work, "node_modules/installed"))).toBe(files["package-lock.json"]);
  expect(git("-C", work, "rev-parse", "HEAD")).toBe(base);
  for (const name of Object.keys(files)) expect(text(join(work, name))).toBe(text(join(f.cwd, name)));
});

// A PR head and a main tip from one base, merged as a repair finds them: conflicted files committed with their markers.
function mergeRepair(f: ReturnType<typeof fixture>, base: Record<string, string>, pr: Record<string, string>, main: Record<string, string>) {
  rmSync(f.remote, { recursive: true });
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@localhost", ...args], { cwd: f.cwd });
    if (r.exitCode && args[0] !== "merge") throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const commit = (files: Record<string, string>, message: string) => {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(f.cwd, name, ".."), { recursive: true });
      writeFileSync(join(f.cwd, name), body);
    }
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  commit({ ".nvmrc": "22.14.0", ...base }, "Base");
  git("checkout", "-qb", "pr");
  const head = commit(pr, "PR");
  git("checkout", "-q", "main");
  const tip = commit(main, "Main");
  git("checkout", "-q", head);
  git("merge", "--quiet", "--no-ff", "--no-commit", tip);
  git("add", "-A");
  const merge = git("commit-tree", git("write-tree"), "-p", head, "-p", tip, "-m", "Merge main into pr");
  git("reset", "-q", "--hard", merge);
  const node = join(f.box, "fleet-cache/node/22.14.0/bin"), npm = join(f.box, "fleet-cache/npm/10.9.2/bin");
  for (const bin of [node, npm]) mkdirSync(bin, { recursive: true });
  writeFileSync(join(node, "node"), "#!/bin/sh\necho v22.14.0\n", { mode: 0o700 });
  writeFileSync(join(npm, "npm"), `#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 10.9.2; exit; fi
test "$1" = ci
mkdir node_modules
cp package-lock.json node_modules/installed
`, { mode: 0o700 });
  symlinkSync(join(npm, "npm"), join(node, "npm"));
  const transport: Transport = (_, command) => ({ argv: ["/bin/sh", "-c", command], env: { HOME: f.box, FLEET_TEST_ANY_OS: "1" } });
  const stage = async () => {
    try {
      await worker.stage({ host, id: f.id, cwd: f.cwd, prompt: "Resolve conflicts", transport, runner: "claude",
        git: { root: f.cwd, key: "a".repeat(16), sub: ".", url: "https://forge.invalid/team/shop", base: merge, checkBase: tip } });
    } finally {
      Bun.spawnSync(["chmod", "-R", "u+w", join(f.box, "fleet-cache")]);
    }
  };
  return { merge, tip, stage, work: join(f.remote, "work") };
}

const manifest = (deps: Record<string, string>) => JSON.stringify({ packageManager: "npm@10.9.2", dependencies: deps }, null, 2) + "\n";
const lockfile = (deps: Record<string, string>) => JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(
  Object.entries(deps).map(([name, version]) => ["node_modules/" + name, { version }])) }, null, 2) + "\n";

test("a merge-in repair whose conflicts miss the manifests installs the PR's added dependency", async () => {
  const f = fixture();
  const repair = mergeRepair(f, { "package.json": manifest({}), "package-lock.json": lockfile({}), "src/cart.ts": "export const total = 1;\n" },
    { "package.json": manifest({ zod: "3.23.8" }), "package-lock.json": lockfile({ zod: "3.23.8" }), "src/cart.ts": "import { z } from \"zod\";\nexport const total = z.number().parse(2);\n" },
    { "src/cart.ts": "export const total = 3;\n" });
  expect(worker.installableMerge(f.cwd, repair.merge)).toBe(true);
  await repair.stage();
  expect(text(join(repair.work, "node_modules/installed"))).toBe(lockfile({ zod: "3.23.8" }));
  expect(Bun.spawnSync(["git", "-C", repair.work, "rev-parse", "HEAD"]).stdout.toString().trim()).toBe(repair.merge);
  expect(text(join(repair.work, "src/cart.ts"))).toContain("<<<<<<<");
  expect(existsSync(join(f.remote, "reinstall-deps.sh"))).toBe(false);
});

test("an earlier build's one-parent change installs its own dependencies unless it changed what selects them", () => {
  const f = fixture();
  const run = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", f.cwd, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args]); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
  const commit = (file: string, body: string) => { writeFileSync(join(f.cwd, file), body); run("add", "--", file); run("commit", "-qm", file); return run("rev-parse", "HEAD"); };
  run("init", "-q");
  commit("base.ts", "0");
  expect(worker.installableMerge(f.cwd, commit("cart.ts", "1"))).toBe(true);
  expect(worker.installableMerge(f.cwd, commit("package-lock.json", lockfile({ zod: "3.23.8" })))).toBe(false);
});

test("a merge-in repair with a conflicted lockfile installs the tip, then the agent's resolution before the checks", async () => {
  const f = fixture();
  const repair = mergeRepair(f, { "package.json": manifest({}), "package-lock.json": lockfile({}) },
    { "package.json": manifest({ zod: "3.23.8" }), "package-lock.json": lockfile({ zod: "3.23.8" }) },
    { "package.json": manifest({ kysely: "0.27.4" }), "package-lock.json": lockfile({ kysely: "0.27.4" }) });
  expect(worker.installableMerge(f.cwd, repair.merge)).toBe(false);
  await repair.stage();
  expect(text(join(repair.work, "node_modules/installed"))).toBe(lockfile({ kysely: "0.27.4" }));
  expect(text(join(repair.work, "package-lock.json"))).toContain("<<<<<<<");
  const resolved = { kysely: "0.27.4", zod: "3.23.8" };
  writeFileSync(join(repair.work, "package.json"), manifest(resolved));
  writeFileSync(join(repair.work, "package-lock.json"), lockfile(resolved));
  const { reinstallDeps } = await import("../jobs/claude-play");
  const box = { os: "linux" as const, realHome: f.box, run: f.remote, work: repair.work, audit: false };
  const home = process.env.HOME;
  process.env.HOME = f.box;
  try {
    await reinstallDeps(box);
  } finally {
    process.env.HOME = home;
    Bun.spawnSync(["chmod", "-R", "u+w", join(f.box, "fleet-cache")]);
  }
  expect(text(join(repair.work, "node_modules/installed"))).toBe(lockfile(resolved));
  symlinkSync(join(f.box, "secret.json"), join(repair.work, ".npmrc"));
  await expect(reinstallDeps(box)).rejects.toThrow("not a regular file");
});

test("a reinstall of the agent's resolved dependencies leaves every cache mount point the check sandbox binds", async () => {
  const f = fixture();
  const repair = mergeRepair(f, { "package.json": manifest({}), "package-lock.json": lockfile({}) },
    { "package.json": manifest({ zod: "3.23.8" }), "package-lock.json": lockfile({ zod: "3.23.8" }) },
    { "package.json": manifest({ kysely: "0.27.4" }), "package-lock.json": lockfile({ kysely: "0.27.4" }) });
  await repair.stage();
  const { CACHE_DIRS, prepareViteMounts, reinstallDeps, runExtras, sandboxPrefix } = await import("../jobs/claude-play");
  const box = { os: "linux" as const, realHome: f.box, run: f.remote, work: repair.work, audit: false, ...runExtras(f.box, f.remote) };
  prepareViteMounts(box);
  const resolved = { kysely: "0.27.4", zod: "3.23.8" };
  writeFileSync(join(repair.work, "package.json"), manifest(resolved));
  writeFileSync(join(repair.work, "package-lock.json"), lockfile(resolved));
  const home = process.env.HOME;
  process.env.HOME = f.box;
  try {
    await reinstallDeps(box);
  } finally {
    process.env.HOME = home;
    Bun.spawnSync(["chmod", "-R", "u+w", join(f.box, "fleet-cache")]);
  }
  expect(text(join(repair.work, "node_modules/installed"))).toBe(lockfile(resolved));
  const prefix = sandboxPrefix(box, true), modules = join(repair.work, "node_modules");
  const targets = prefix.flatMap((arg, i) => arg === "--bind" && prefix[i + 2]!.startsWith(modules + "/") ? [prefix[i + 2]!] : []);
  expect(targets.sort()).toEqual(CACHE_DIRS.map(name => join(modules, name)).sort());
  for (const target of targets) expect(statSync(target).isDirectory()).toBe(true);
});

test("a merge that conflicts in the setup script or .npmrc installs from the clean tip", () => {
  for (const name of [".fleet/setup.sh", ".npmrc"]) {
    const f = fixture();
    const repair = mergeRepair(f, { "package.json": manifest({}), "package-lock.json": lockfile({}), [name]: "base=1\n" },
      { [name]: "pr=1\n" }, { [name]: "main=1\n" });
    expect(text(join(f.cwd, name))).toContain("<<<<<<<");
    expect(worker.installableMerge(f.cwd, repair.merge)).toBe(false);
  }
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
  expect(JSON.parse(text(f.result)).final_message).toStartWith("private brief");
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

test("a builder's own tests start no more workers than its memory cap holds, however many cores it may burst into", () => {
  const f = fixture();
  f.script("codex", 'if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r= w=1"; exit 0; fi; env | grep ^VITEST_ | sort > ../limits; exit 0');
  writeFileSync(join(f.remote, "prompt.txt"), "brief");
  writeFileSync(join(f.remote, "run-caps.ts"), readFileSync(join(import.meta.dir, "../lib/run-caps.ts")));
  const start = (extra: object) => {
    writeFileSync(join(f.remote, "spec.json"), JSON.stringify({ ...spec, unit: true, deny: { home: ["absent"] }, ...extra }));
    const r = Bun.spawnSync([process.execPath, "--no-env-file", worker.PLAY_FILE, f.remote],
      { cwd: f.remote, env: { PATH: f.env.PATH, HOME: f.box }, timeout: 4500 });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return text(join(f.remote, "limits"));
  };
  expect(start({ caps: { memoryMax: "9G", cpuQuota: "800%" } })).toBe(
    "VITEST_MAX_FORKS=4\nVITEST_MAX_THREADS=4\nVITEST_MAX_WORKERS=4\nVITEST_MIN_FORKS=1\nVITEST_MIN_THREADS=1\n");
  expect(start({})).toBe("");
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

test("reattach preserves an explicit empty patch from a merge repair", () => {
  const f = fixture();
  const record = records.findRun(f.work, f.id).record;
  record.staged.git = { root: f.cwd, key: "a".repeat(16), base: "b".repeat(40) };
  record.settings.checkBase = "c".repeat(40);
  records.saveRun(f.path, record);
  writeFileSync(join(f.remote, "agent.patch"), "");
  const r = f.resume();
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  expect(text(join(f.slug, "astra-run.patch"))).toBe("");
});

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
  expect(denied.stderr.toString()).toContain("memory 103.75% over 75% (10% measured + 15 GiB reserved)");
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
