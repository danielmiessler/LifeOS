import "./offline";
import { useBoxState } from "./box-state";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitSource as gitSourceFor, patchCommand, registeredRepos } from "../lib/repo";
import { machineManifest } from "../lib/prerequisites";
const URL = "https://google.com/fleet-test/repo";
const gitSource = (cwd: string) => gitSourceFor(cwd, [URL]);
const { cleanup, collect, stage } = await import("../lib/worker");
import { agentChecks } from "../jobs/check-scope";
import type { CheckResult } from "../jobs/claude-play";
import type { Transport } from "../lib/types";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
const git = (dir: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@google.com", ...a], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};

// A stand-in box: commands run here through sh with their own HOME, so the real bundle, worktree and patch code runs.
const boxHome = temp("fleet-wtbox-");
mkdirSync(join(boxHome, ".bun/bin"), { recursive: true });
symlinkSync(process.execPath, join(boxHome, ".bun/bin/bun"));
const transport: Transport = (_m, command) => ({ argv: ["/bin/sh", "-c", command], env: { HOME: boxHome, FLEET_TEST_ANY_OS: "1" } });
const host = { name: "testbox", ssh: "testbox" };
useBoxState(boxHome, host.name);

function repo() {
  const r = temp("fleet-wtrepo-");
  git(r, "init", "-q");
  mkdirSync(join(r, "pkg"), { recursive: true });
  writeFileSync(join(r, "pkg", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(r, "pkg", "gone.ts"), "x\n");
  writeFileSync(join(r, "root.md"), "line1\nline2\nline3\n");
  writeFileSync(join(r, ".gitignore"), "node_modules\n");
  git(r, "add", "-A"); git(r, "commit", "-qm", "c1");
  git(r, "remote", "add", "origin", URL + ".git");
  return r;
}

describe("git mode", () => {
  test("worktree caps match the longest folder prefix within the registered origin only", () => {
    const root = repo(), file = join(temp("fleet-config-"), "repos.json");
    const parent = { memoryMax: "1G", cpuQuota: "50%" }, child = { memoryMax: "8G", cpuQuota: "220%" };
    writeFileSync(file, JSON.stringify({ repos: [URL, URL + "-other"], packageCaps: {
      [URL + "-other"]: { "pkg/app/src": parent, other: child },
      [URL + ".git"]: { pkg: parent, "pkg/app": child },
    } }));
    const match = (sub: string) => {
      const cwd = join(root, sub);
      mkdirSync(cwd, { recursive: true });
      const g = gitSourceFor(cwd);
      if (!g.ok) throw new Error(g.why);
      return g.packageCap;
    };
    const previous = process.env.FLEET_REPOS;
    try {
      process.env.FLEET_REPOS = file;
      expect(match("pkg")).toEqual({ prefix: "pkg", caps: parent });
      expect(match("pkg/app/src")).toEqual({ prefix: "pkg/app", caps: child });
      expect(match("pkg/apple")?.prefix).toBe("pkg");
      for (const sub of ["pkg2", "other", "."]) expect(match(sub)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.FLEET_REPOS;
      else process.env.FLEET_REPOS = previous;
    }
  });

  test("loading registered repos rejects malformed package maps, paths and caps even for unused folders", () => {
    const file = join(temp("fleet-config-"), "repos.json");
    const caps = { memoryMax: "1G", cpuQuota: "50%" };
    for (const packageCaps of [null, [], { [URL]: null }, { [URL]: [] },
      ...["", ".", "/abs", "pkg//x", "pkg/..", "./pkg", "pkg/", "pkg\\x"].map(p => ({ [URL]: { [p]: caps } })),
      ...[null, {}, { ...caps, memoryMax: "0G" }, { ...caps, cpuQuota: "1" }].map(c => ({ [URL]: { unused: c } })),
    ]) {
      writeFileSync(file, JSON.stringify({ repos: [URL], packageCaps }));
      expect(() => registeredRepos(file)).toThrow(/packageCaps/);
    }
  });

  test("gitSource refuses a dirty checkout and reads base and sub on a clean one", () => {
    const r = repo();
    const ok = gitSource(join(r, "pkg"));
    expect(ok.ok && ok.src.sub).toBe("pkg");
    expect(ok.ok && ok.src.base).toBe(git(r, "rev-parse", "HEAD"));
    writeFileSync(join(r, "pkg", "a.ts"), "changed\n");
    expect(gitSource(join(r, "pkg")).ok).toBe(false);
  });

  test("an old worktree borrows both pins from the synced origin default, never the local branch", async () => {
    const r = repo();
    writeFileSync(join(r, ".nvmrc"), "16.0.0");
    writeFileSync(join(r, "package.json"), "{}");
    git(r, "add", ".nvmrc", "package.json");
    git(r, "commit", "-qm", "before npm pin");
    const old = git(r, "rev-parse", "HEAD");
    writeFileSync(join(r, ".nvmrc"), "v22.14.0");
    writeFileSync(join(r, "package.json"), JSON.stringify({ packageManager: "npm@10.9.2" }));
    git(r, "commit", "-qam", "pin tools");
    const tip = git(r, "rev-parse", "HEAD");
    git(r, "update-ref", "refs/remotes/origin/trunk", tip);
    git(r, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    git(r, "checkout", "-q", "--detach", old);
    git(r, "branch", "-f", "trunk", old);
    for (const path of ["node/22.14.0/bin/node", "node/22.14.0/bin/npm", "npm/10.9.2/bin/npm"]) {
      const file = join(boxHome, "fleet-cache", path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const src = gitSource(r);
    if (!src.ok) throw new Error(src.why);
    const notes: string[] = [];
    // A concurrent fetch must not change the snapshot selected by gitSource.
    git(r, "update-ref", "refs/remotes/origin/trunk", old);
    const id = "borrow-pins";
    await stage({ host, id, cwd: r, prompt: "fix", transport, git: src.src, onToolchain: note => notes.push(note) });
    const run = join(boxHome, "fleet/worker", id);
    expect(notes.join(" ")).toContain("origin/trunk");
    expect(notes.join(" ")).toContain(tip);
    expect(readFileSync(join(run, "toolchain-path.sh"), "utf8")).toContain("npm/10.9.2/bin:" + boxHome + "/fleet-cache/node/22.14.0/bin");
    expect(git(join(run, "work"), "rev-parse", "HEAD")).toBe(old);
    expect(git(join(run, "work"), "status", "--porcelain")).toBe("");
    await cleanup({ host, id, transport });
  });

  test("a checkout and synced default without pins leave the box toolchain active with a note", async () => {
    const r = repo();
    git(r, "update-ref", "refs/remotes/origin/trunk", "HEAD");
    git(r, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    const src = gitSource(r);
    if (!src.ok) throw new Error(src.why);
    const notes: string[] = [];
    const id = "box-default";
    await stage({ host, id, cwd: r, prompt: "fix", transport, git: src.src, onToolchain: note => notes.push(note) });
    expect(notes.join(" ")).toContain("box default");
    expect(existsSync(join(boxHome, "fleet/worker", id, "toolchain-path.sh"))).toBe(false);
    await cleanup({ host, id, transport });
  });

  test("terminal staging cleanup only discards its own unlaunched run", async () => {
    const id = "stage-cleanup", stagingOwner = crypto.randomUUID();
    const run = join(boxHome, "fleet/worker", id);
    mkdirSync(join(run, ".staging-" + stagingOwner), { recursive: true });
    await cleanup({ host, id, transport, stagingOwner: crypto.randomUUID() });
    expect(existsSync(run)).toBe(true);
    writeFileSync(join(run, "out.jsonl"), "");
    await expect(cleanup({ host, id, transport, stagingOwner })).rejects.toThrow("refusing to replace");
    expect(existsSync(run)).toBe(true);
    unlinkSync(join(run, "out.jsonl"));
    await cleanup({ host, id, transport, stagingOwner });
    expect(existsSync(run)).toBe(false);
  });

  test("an agent the box stopped at its deadline hands back nothing, over a fresh connection", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg"));
    if (!src.ok) throw new Error(src.why);
    const id = `wt-to-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "fix it", transport, git: src.src });
    const runDir = join(boxHome, "fleet", "worker", id);
    writeFileSync(join(runDir, "work", "pkg", "a.ts"), "export const a = 99;\n");
    writeFileSync(join(runDir, "agent-timeout"), "1");
    const got = await collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.agentTimedOut).toBe(true);
    expect(got.changed).toEqual([]);
    expect(readFileSync(join(r, "pkg", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    await cleanup({ host, id, transport });
  });

  test("a stopped agent's edits are saved beside the result, still never applied", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg"));
    if (!src.ok) throw new Error(src.why);
    const id = `wt-to-save-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "fix it", transport, git: src.src });
    const runDir = join(boxHome, "fleet", "worker", id);
    writeFileSync(join(runDir, "work", "pkg", "a.ts"), "export const a = 99;\n");
    writeFileSync(join(runDir, "agent-timeout"), "1");
    const keep = temp("fleet-partial-");
    const got = await collect({ staged, cwd: join(r, "pkg"), build: true, partialDir: keep, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.agentTimedOut).toBe(true);
    expect(got.changed).toEqual([]);
    expect(readFileSync(join(r, "pkg", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(keep, "timeout.patch"), "utf8")).toContain("+export const a = 99;");
    await cleanup({ host, id, transport });
  });

  test("vendor limits save the Git patch while ordinary output still hands edits back", async () => {
    const r = repo(), cwd = join(r, "pkg");
    const src = gitSource(cwd);
    if (!src.ok) throw new Error(src.why);
    const id = `wt-limit-${Date.now()}`;
    const staged = await stage({ host, id, cwd, prompt: "fix it", transport, git: src.src });
    const run = join(boxHome, "fleet", "worker", id);
    writeFileSync(join(run, "work", "pkg", "a.ts"), "export const a = 99;\n");
    const message = "usage limit reached";
    const opts = { staged, cwd, build: true, sessionsHome: temp("fleet-ses-"), transport };
    for (const [runner, event] of [
      ["claude", null],
      ["claude", { type: "result", is_error: true, result: message }],
      ["codex", { type: "error", message }],
      ["codex", { type: "turn.failed", error: { message } }],
    ] as const) {
      const resultDir = temp("fleet-result-");
      const got = await collect({ ...opts, staged: { ...staged, runner },
        limitOutput: { resultDir, stderrTail: event ? "" : message, events: JSON.stringify(event) } });
      expect(got.changed).toEqual([]);
      expect(got.limited).toBe(true);
      expect(readFileSync(join(resultDir, "limited.patch"), "utf8")).toContain("+export const a = 99;");
      expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    }
    // A run on a vendor key has no account to mark out, so a turn that gave up on HTTP 429 is archived too.
    const throttled = temp("fleet-result-");
    const gaveUp = await collect({ ...opts, staged: { ...staged, runner: "codex" }, limitOutput: { resultDir: throttled, stderrTail: "", noAccount: true,
      events: JSON.stringify({ type: "turn.failed", error: { message: "exceeded retry limit, last status: 429 Too Many Requests" } }) } });
    expect(gaveUp.limited).toBe(true);
    expect(readFileSync(join(throttled, "limited.patch"), "utf8")).toContain("+export const a = 99;");
    expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    writeFileSync(join(run, "final.txt"), message);
    const events = [{ type: "result", is_error: false, result: message }, { type: "assistant", message },
      { type: "fleet.check", tail: "PASS parser handles rate_limit_error" }, { type: "error", message }]
      .map(e => JSON.stringify(e)).join("\n");
    const resultDir = temp("fleet-result-");
    const got = await collect({ ...opts, staged: { ...staged, runner: "claude" }, limitOutput: { resultDir, events, stderrTail: "" } });
    expect(got.limited).toBe(false);
    expect(existsSync(join(resultDir, "limited.patch"))).toBe(false);
    expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe("export const a = 99;\n");
    await cleanup({ host, id, transport });
  });

  test("a non-Git limit preserves bytes, modes and deletions through cleanup", async () => {
    const cwd = temp("fleet-task-"), resultDir = temp("fleet-result-"), id = `copy-limit-${Date.now()}`;
    writeFileSync(join(cwd, "gone"), "original");
    const staged = await stage({ host, id, cwd, prompt: "fix it", transport, runner: "claude" });
    const work = join(boxHome, "fleet", "worker", id, "work");
    unlinkSync(join(work, "gone"));
    writeFileSync(join(work, "added"), Buffer.from([0, 255]), { mode: 0o700 });
    const got = await collect({ staged, cwd, build: true, sessionsHome: resultDir, transport,
      limitOutput: { resultDir, events: "", stderrTail: "usage_limit_reached" } });
    await cleanup({ host, id, transport });
    expect(got.changed).toEqual([]);
    expect(got.removed).toEqual([]);
    expect(readFileSync(join(cwd, "gone"), "utf8")).toBe("original");
    expect(existsSync(join(cwd, "added"))).toBe(false);
    expect(JSON.parse(readFileSync(join(resultDir, "limited.patch"), "utf8"))).toEqual({
      changed: [{ path: "added", mode: 0o700, base64: "AP8=" }], removed: ["gone"],
    });
  });

  test("a run lands in a worktree at the base; its edits come back as a patch; the box keeps only the bare repo", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg"));
    if (!src.ok) throw new Error(src.why);
    const id = `wt-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "fix it", transport, git: src.src });
    const work = join(boxHome, "fleet", "worker", id, "work");
    expect(readFileSync(join(work, "pkg", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(boxHome, "fleet", "worker", id, "prompt.txt"), "utf8")).toContain("Your task folder is `pkg`");
    writeFileSync(join(work, "pkg", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(work, "pkg", "new.ts"), "export const n = 1;\n");
    unlinkSync(join(work, "pkg", "gone.ts"));
    mkdirSync(join(work, "node_modules", "x"), { recursive: true });
    writeFileSync(join(work, "node_modules", "x", "i.js"), "ignored");
    // The coordinator committed elsewhere meanwhile: --3way still applies the run's patch.
    writeFileSync(join(r, "root.md"), "line1\nline2 local\nline3\n");
    git(r, "commit", "-qam", "local");
    const got = await collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.changed.sort()).toEqual(["pkg/a.ts", "pkg/gone.ts", "pkg/new.ts"]);
    expect(readFileSync(join(r, "pkg", "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(existsSync(join(r, "pkg", "gone.ts"))).toBe(false);
    expect(existsSync(join(r, "node_modules"))).toBe(false);
    expect(readFileSync(join(r, "root.md"), "utf8")).toContain("line2 local");
    await cleanup({ host, id, transport });
    expect(existsSync(join(boxHome, "fleet", "worker", id))).toBe(false);
    const bare = join(boxHome, "fleet-repos", `${src.src.key}.git`);
    expect(git(bare, "worktree", "list").split("\n").length).toBe(1);
    expect(git(bare, "cat-file", "-t", src.src.base)).toBe("commit");
  });

  test("a second run on a newer base sends only the new commits", async () => {
    const r = repo();
    const s1 = gitSource(r); if (!s1.ok) throw new Error(s1.why);
    const st1 = await stage({ host, id: `wt1-${Date.now()}`, cwd: r, prompt: "x", transport, git: s1.src });
    await cleanup({ host, id: st1.id, transport });
    writeFileSync(join(r, "root.md"), "next\n"); git(r, "commit", "-qam", "c2");
    const s2 = gitSource(r); if (!s2.ok) throw new Error(s2.why);
    const { ensureBase } = await import("../lib/repo");
    const pipeLocal = async (cmd: string, input?: Uint8Array) => {
      const p = Bun.spawn(["/bin/sh", "-c", cmd], { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: boxHome, FLEET_TEST_ANY_OS: "1" } });
      const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
      return { code, out: new Uint8Array(out), err };
    };
    const sent = await ensureBase(pipeLocal, s2.src);
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(2000);
    expect(await ensureBase(pipeLocal, s2.src)).toBe(0);
  });

  test("inspect only the synced tree, including a cache hit after a newer bundle", async () => {
    const root = repo(), file = join(temp("fleet-registry-"), "repos.json");
    const origin = "https://forge.invalid/fruit/berry";
    git(root, "remote", "set-url", "origin", origin);
    const workflow = join(root, ".github/workflows/build.yml");
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const snapshot = (version: string, pkg: string) => {
      writeFileSync(workflow, `jobs:
  check:
    steps:
      - run: sudo apt install berry-tool ${pkg} \${{ matrix.pkg }}
      - run: npx -y @playwright/test@next install-deps firefox
`);
      writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: { "node_modules/playwright-core": { version } } }));
      git(root, "add", ".github", "package-lock.json");
      git(root, "commit", "-qm", pkg);
      const src = gitSourceFor(root, [origin]);
      if (!src.ok) throw new Error(src.why);
      return src.src;
    };
    const first = snapshot("1.51.3", "berry-old"), next = snapshot("1.52.4", "berry-new");
    writeFileSync(workflow, "jobs: {}");
    const { ensureBase } = await import("../lib/repo");
    const machine = { ...host, os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
    const previous = process.env.FLEET_REPOS;
    try {
      process.env.FLEET_REPOS = file;
      const registry = JSON.stringify({ repos: [origin], prerequisites: { [origin]: { packages: ["berry-tool"], playwright: { browsers: ["chromium"] } } } });
      writeFileSync(file, registry);
      for (const [src, version, missing] of [[first, "1.51.3", "berry-old"], [next, "1.52.4", "berry-new"], [first, "1.51.3", "berry-old"]] as const) {
        await ensureBase(async (cmd, input) => {
          const p = Bun.spawnSync(["/bin/sh", "-c", cmd], { stdin: input ?? "ignore", env: { ...process.env, HOME: boxHome } });
          return { code: p.exitCode, out: p.stdout, err: p.stderr.toString() };
        }, src);
        const { pieces, warnings } = await machineManifest(machine, transport);
        expect(warnings).toEqual(["apt-get install " + missing, "playwright install-deps firefox"].map(item =>
          `${src.key}@${src.base.slice(0, 10)} .github/workflows/build.yml uncovered ${item}`));
        expect(pieces.filter(p => p.id.startsWith("repo.")).map(p => p.id)).toEqual([
          "repo.apt.berry-tool", `repo.playwright.${version}.deps.chromium`, `repo.playwright.${version}.chromium`,
        ]);
        expect(readFileSync(file, "utf8")).toBe(registry);
      }
      writeFileSync(file, JSON.stringify({ repos: [origin] }));
      expect((await machineManifest(machine, transport)).warnings).toHaveLength(3);
    } finally {
      if (previous === undefined) delete process.env.FLEET_REPOS;
      else process.env.FLEET_REPOS = previous;
    }
  });

  test("a file with uncommitted edits here is never written into", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg")); if (!src.ok) throw new Error(src.why);
    const id = `wt3-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "x", transport, git: src.src });
    writeFileSync(join(boxHome, "fleet", "worker", id, "work", "pkg", "a.ts"), "box edit\n");
    writeFileSync(join(r, "pkg", "a.ts"), "my edit\n");
    await expect(collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport })).rejects.toThrow(/uncommitted edits here/);
    expect(readFileSync(join(r, "pkg", "a.ts"), "utf8")).toBe("my edit\n");
    await cleanup({ host, id, transport });
  });
});

describe("git mode guards", () => {
  test("an unregistered repo never goes to a box", () => {
    const r = repo();
    const g = gitSourceFor(r, []);
    expect(g.ok).toBe(false);
    expect(!g.ok && g.why).toContain("not registered");
  });

  test("a modified .git pointer in the worktree is ignored; the patch is read from the box's own repo", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg")); if (!src.ok) throw new Error(src.why);
    const id = `wt4-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "x", transport, git: src.src });
    const work = join(boxHome, "fleet", "worker", id, "work");
    const evil = temp("fleet-evilgit-");
    git(evil, "init", "-q");
    writeFileSync(join(work, ".git"), `gitdir: ${join(evil, ".git")}\n`);
    writeFileSync(join(work, "pkg", "a.ts"), "export const a = 3;\n");
    const got = await collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.changed).toEqual(["pkg/a.ts"]);
    expect(readFileSync(join(r, "pkg", "a.ts"), "utf8")).toBe("export const a = 3;\n");
    await cleanup({ host, id, transport });
  });

  test("a patch that conflicts changes nothing here, index included", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg")); if (!src.ok) throw new Error(src.why);
    const id = `wt5-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "x", transport, git: src.src });
    writeFileSync(join(boxHome, "fleet", "worker", id, "work", "root.md"), "line1\nbox\nline3\n");
    writeFileSync(join(r, "root.md"), "line1\nmine\nline3\n"); git(r, "commit", "-qam", "mine");
    await expect(collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport })).rejects.toThrow(/does not apply cleanly/);
    expect(readFileSync(join(r, "root.md"), "utf8")).toBe("line1\nmine\nline3\n");
    expect(git(r, "status", "--porcelain")).toBe("");
    await cleanup({ host, id, transport });
  });

  test("a rename onto a locally edited path is refused", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg")); if (!src.ok) throw new Error(src.why);
    const id = `wt6-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "x", transport, git: src.src });
    const w = join(boxHome, "fleet", "worker", id, "work", "pkg");
    Bun.spawnSync(["mv", join(w, "a.ts"), join(w, "renamed.ts")]);
    writeFileSync(join(r, "pkg", "a.ts"), "local edit\n");
    await expect(collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport })).rejects.toThrow(/uncommitted edits here/);
    expect(readFileSync(join(r, "pkg", "a.ts"), "utf8")).toBe("local edit\n");
    await cleanup({ host, id, transport });
  });
});

describe("git mode leaves shared state alone", () => {
  test("collecting a run adds no objects to the box's bare repo and leaves this index's bytes unchanged", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg")); if (!src.ok) throw new Error(src.why);
    const id = `wt7-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "x", transport, git: src.src });
    const bare = join(boxHome, "fleet-repos", `${src.src.key}.git`);
    const objects = () => git(bare, "count-objects", "-v");
    const before = objects();
    writeFileSync(join(boxHome, "fleet", "worker", id, "work", "pkg", "secretish.ts"), "export const fresh = 42;\n");
    const index = readFileSync(join(r, ".git", "index"));
    writeFileSync(join(r, "pkg", "secretish.ts"), "mine\n");
    await expect(collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport })).rejects.toThrow();
    expect(objects()).toBe(before);
    expect(readFileSync(join(r, ".git", "index")).equals(index)).toBe(true);
    await cleanup({ host, id, transport });
  });
});

describe("Fleet's checks never leak into the patch", () => {
  const test1 = { kind: "test" as const, script: "test", timeoutMs: 60_000 };
  test("a check that writes in the worktree never reaches the patch handed back; only the agent's edits do", async () => {
    const r = repo();
    const src = gitSource(join(r, "pkg")); if (!src.ok) throw new Error(src.why);
    const id = `wt-chk-${Date.now()}`;
    const staged = await stage({ host, id, cwd: join(r, "pkg"), prompt: "x", transport, git: src.src });
    const run = join(boxHome, "fleet", "worker", id), work = join(run, "work");
    writeFileSync(join(work, "pkg", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(work, "pkg", "new.ts"), "export const n = 1;\n");
    unlinkSync(join(work, "pkg", "gone.ts"));
    const ran: string[] = [];
    // What wrangler types did in org/project#103: a check regenerated a file the agent never touched.
    const sideEffects = async (dir: string, c: typeof test1): Promise<CheckResult> => {
      ran.push(dir);
      // The saved patch is the one patchCommand reads from the same tree, byte for byte.
      const live = Bun.spawnSync(["/bin/sh", "-c", patchCommand(run, src.src)], { env: { HOME: boxHome, PATH: process.env.PATH } });
      expect([live.exitCode, live.stdout.length > 0, readFileSync(join(run, "agent.patch")).equals(live.stdout)]).toEqual([0, true, true]);
      writeFileSync(join(work, "pkg", "worker-configuration.d.ts"), "declare const x: 1;\n".repeat(1500));
      writeFileSync(join(work, "root.md"), "modified by a check\n");
      writeFileSync(join(work, "pkg", "a.ts"), "export const a = 99;\n");
      return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 1, tail: "" };
    };
    const results = await agentChecks({ run, realHome: boxHome, git: src.src, checks: [test1], runIn: sideEffects });
    expect(ran).toEqual(["."]);
    expect(results.map((c) => c.outcome)).toEqual(["pass"]);
    const got = await collect({ staged, cwd: join(r, "pkg"), build: true, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.changed.sort()).toEqual(["pkg/a.ts", "pkg/gone.ts", "pkg/new.ts"]);
    expect(readFileSync(join(r, "pkg", "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(existsSync(join(r, "pkg", "worker-configuration.d.ts"))).toBe(false);
    expect(readFileSync(join(r, "root.md"), "utf8")).toBe("line1\nline2\nline3\n");
    await cleanup({ host, id, transport });
  });

  test("a run with no edits skips every check as no changes and hands back nothing (org/project#103)", async () => {
    const r = repo();
    const src = gitSource(r); if (!src.ok) throw new Error(src.why);
    const id = `wt-none-${Date.now()}`;
    const staged = await stage({ host, id, cwd: r, prompt: "x", transport, git: src.src });
    const run = join(boxHome, "fleet", "worker", id);
    const results = await agentChecks({ run, realHome: boxHome, git: src.src, checks: [test1, { ...test1, kind: "typecheck", script: "typecheck" }],
      runIn: async () => { throw new Error("must not run"); } });
    expect(results.map((c) => [c.script, c.outcome, c.tail])).toEqual([["test", "skipped", "no changes"], ["typecheck", "skipped", "no changes"]]);
    const got = await collect({ staged, cwd: r, build: true, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.changed).toEqual([]);
    await cleanup({ host, id, transport });
  });

  test("without the run's base no check runs, so the live tree is never judged or handed back as the agent's", async () => {
    await expect(agentChecks({ run: temp("fleet-nobase-"), realHome: boxHome, checks: [test1], runIn: async () => { throw new Error("must not run"); } })).rejects.toThrow(/base/);
  });
});
