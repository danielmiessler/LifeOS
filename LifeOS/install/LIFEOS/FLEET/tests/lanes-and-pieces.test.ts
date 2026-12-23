import taskRunner from "../jobs/task-runner.json";
import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as progress from "../../TOOLS/CodexProgress";
import { pickWorkerHost, writeSpec } from "../lib/worker";
import type { Machine, MachineState } from "../lib/types";

mock.module("../../TOOLS/LoadSecrets", () => ({}));
const { parseWorkerArgs, helperArgs } = await import("../../TOOLS/Worker");
import { baseCommit, workerRunRow } from "../../TOOLS/lib/WorkerRun";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };

// The ULVim pieces apply only while the coordinator's own ~/.config/nvim holds ULVim's installer, read at call time.
function ulvimListed(home: string): string {
  const script = `import { piecesFor } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "manifest"))}; console.log(piecesFor({ os: "linux", uid: 1000, arch: "x86_64" } as any).map((p) => p.id).filter((i) => i === "ulvim" || i === "neovim").join(","))`;
  const f = join(home, "probe.ts");
  writeFileSync(f, script);
  const r = Bun.spawnSync(["bun", f], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString().trim();
}

describe("ULVim is optional", () => {
  test("no ULVim clone on the coordinator: neither ULVim nor its Neovim is a piece", () => {
    expect(ulvimListed(temp("fleet-noulvim-"))).toBe("");
  });
  test("with a ULVim clone: both are pieces (the probe can see it)", () => {
    const home = temp("fleet-ulvim-");
    mkdirSync(join(home, ".config", "nvim", "scripts"), { recursive: true });
    writeFileSync(join(home, ".config", "nvim", "scripts", "install.ts"), "");
    expect(ulvimListed(home)).toBe("ulvim,neovim");
  });
});

describe("API-key lanes on a fleet machine", () => {
  const args = (lane: string) => [lane, "--slug", "t", "--cwd", tmpdir(), "--host", "auto"];
  for (const model of ["morph-app-a", "morph-app-b", "subq-savant-a"]) test(`${model} needs a sandbox, but no Codex login on Linux or macOS`, () => {
    const launch = progress.parseArgs(["--model", model, "--slug", "t", "--cwd", tmpdir(), "--host", "auto", "--prompt", "review"]);
    expect(launch.host).toBe("auto");
    expect(launch.model).toBe(model);
    const at = new Date().toISOString();
    for (const os of ["macos", "linux"] as const) {
      const roster = [{ name: "box", ssh: "box", os, owned: true, enrolled: at }];
      const pick = (confines: boolean, model = launch.model) => {
        const machines = [{ name: "box", at, reachable: true, capabilities: { jobs: true }, facts: {
          os, tools: { codex: "1" }, logins: { codex: false }, codexSandbox: { confines }, cores: 8, ramGb: 16, load: { load1: 0.8, load5: 0.8, cpuPct: 10, memPct: 20, memUsedGb: 3.2 },
        } } as MachineState];
        return pickWorkerHost("auto", { ...progress.placementOptions({ ...launch, model }), roster, state: { at, machines } });
      };
      expect(pick(true).ok).toBe(true);
      expect(pick(false).ok).toBe(false);
      expect(pick(true, "gpt").ok).toBe(false);
    }
  });
  test("retired workers point to their replacement", () => {
    for (const lane of ["luna", "terra"]) expect(() => parseWorkerArgs(args(lane))).toThrow("Haiku");
  });
  test("sol and sonnet still take --host", () => {
    expect(parseWorkerArgs(args("sol")).host).toBe("auto");
    expect(parseWorkerArgs(args("sonnet")).host).toBe("auto");
  });
});

describe("worker-run row", () => {
  test("names host, workspace, base commit and verdict", () => {
    const repo = temp("fleet-git-");
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, ...a], { stdout: "pipe", stderr: "pipe" });
    git("init", "-q"); writeFileSync(join(repo, "f"), "x"); git("add", "f");
    git("-c", "user.name=t", "-c", "user.email=t@google.com", "commit", "-qm", "init");
    const sha = baseCommit(repo);
    expect(sha).toMatch(/^[0-9a-f]{12}$/);
    const row = workerRunRow({ agent: "Sol", runner: "codex", model: "m", slug: "s", cwd: repo, verdict: "success", duration_ms: 1, tokens: null, host: "box1", base_commit: sha }, {});
    expect(row.data).toMatchObject({ host: "box1", cwd: repo, base_commit: sha, verdict: "success" });
  });
  test("a folder outside git has a null base commit", () => {
    expect(baseCommit(temp("fleet-nogit-"))).toBeNull();
    expect(baseCommit(null)).toBeNull();
  });
});

describe("run report carries its checks", () => {
  test("claude Bash calls and codex commands become the last test, typecheck and lint with exit codes", async () => {
    const { checkRuns } = await import("../../TOOLS/lib/WorkerRun");
    const use = (id: string, command: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
    const res = (id: string, is_error: boolean, content: string) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] } });
    const lines = [
      use("a", "npx vitest run"), res("a", true, "Exit code 1\nFAIL"),
      use("b", "npx vitest run src/x.test.ts"), res("b", false, "ok"),
      use("c", "ls"), res("c", false, ""),
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "/bin/sh -lc 'npx tsc -b'", exit_code: 2 } }),
      "not json",
    ];
    expect(checkRuns(lines)).toEqual([
      { kind: "test", command: "npx vitest run src/x.test.ts", exit: 0 },
      { kind: "typecheck", command: "npx tsc -b", exit: 2 },
    ]);
  });

  test("compound commands count for each kind; text mentions don't; no exit code without evidence", async () => {
    const { checkRuns } = await import("../../TOOLS/lib/WorkerRun");
    const use = (id: string, command: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
    const res = (id: string, is_error: boolean, content: string) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] } });
    const out = checkRuns([
      use("a", "cd pkg && npm test && npm run lint"), res("a", true, "Exit code 1"),
      use("b", "printf vitest; echo jest"), res("b", false, ""),
      use("c", "npx tsc -b"), res("c", true, "tool failed"),
      use("d", "GH_TOKEN=ghp_" + "A".repeat(36) + " npx eslint ."), res("d", false, ""),
    ]);
    expect(out).toEqual([
      { kind: "test", command: "cd pkg && npm test && npm run lint", exit: null },
      { kind: "typecheck", command: "npx tsc -b", exit: null },
      { kind: "lint", command: "[withheld: credential-shaped]", exit: 0 },
    ]);
  });

  test("every check in a compound command is unknown; || true hides the exit; quoted names are text", async () => {
    const { checkRuns } = await import("../../TOOLS/lib/WorkerRun");
    const use = (id: string, command: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
    const res = (id: string, is_error: boolean, content: string) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] } });
    expect(checkRuns([use("a", "npm test && npm run lint"), res("a", true, "Exit code 1")]).map((c) => [c.kind, c.exit])).toEqual([["test", null], ["lint", null]]);
    expect(checkRuns([use("e", "cd pkg && npm test"), res("e", true, "Exit code 3")])).toEqual([{ kind: "test", command: "cd pkg && npm test", exit: null }]);
    expect(checkRuns([use("g", "cd pkg && npm test"), res("g", false, "ok")])).toEqual([{ kind: "test", command: "cd pkg && npm test", exit: 0 }]);
    expect(checkRuns([use("k", "true || npm test"), res("k", false, "ok")])).toEqual([{ kind: "test", command: "true || npm test", exit: null }]);
    expect(checkRuns([use("l", "npm test || npm run lint"), res("l", false, "ok")]).map((c) => c.exit)).toEqual([null, null]);
    expect(checkRuns([use("m", "npm test & wait"), res("m", false, "ok")])).toEqual([{ kind: "test", command: "npm test & wait", exit: null }]);
    // the target repo's documented gate (AGENTS.md): a later failed turbo typecheck replaces an earlier pass.
    const turbo = checkRuns([use("r", "npm run typecheck"), res("r", false, "ok"), use("s", "npx turbo run typecheck --filter=@org/untrusted-file"), res("s", true, "Exit code 2")]);
    expect(turbo).toEqual([{ kind: "typecheck", command: "npx turbo run typecheck --filter=@org/untrusted-file", exit: 2 }]);
    expect(checkRuns([use("t", "npx turbo run lint --filter=x"), res("t", false, "ok"), use("u", "turbo test"), res("u", false, "ok")]).map((c) => c.kind).sort()).toEqual(["lint", "test"]);
    // Fail closed: a dry run never reads as a pass.
    const dry = checkRuns([use("v", "npm run typecheck"), res("v", true, "Exit code 2"), use("w", `npx ${taskRunner.command} run typecheck --filter=x --dry=json`), res("w", false, "ok")]);
    expect(dry.map((c) => c.exit)).toEqual([null]);
    // the target repo's full gate: a failure covers every task it named; a pass proves all of them.
    const gate = "npx turbo run typecheck test lint bundle --filter=app-b";
    const failed = checkRuns([use("x", "npm test"), res("x", false, "ok"), use("y", "npm run lint"), res("y", false, "ok"), use("z", gate), res("z", true, "Exit code 1")]);
    expect(failed.map((c) => [c.kind, c.command, c.exit]).sort()).toEqual([["lint", gate, null], ["test", gate, null], ["typecheck", gate, null]]);
    // Not a check run: a search that mentions turbo, args forwarded after --, help and graph screens.
    const before = [use("b1", "npm test"), res("b1", true, "Exit code 3"), use("b2", "npm run lint"), res("b2", true, "Exit code 1"), use("b3", "npm run typecheck"), res("b3", true, "Exit code 2")];
    const after = checkRuns([...before, use("c1", "rg -c turbo test/"), res("c1", false, "3"), use("c2", "npx turbo run test -- lint"), res("c2", true, "Exit code 3"), use("c3", "turbo run bundle typecheck -h"), res("c3", false, "help"), use("c4", "turbo run bundle typecheck --filter=app-b --graph"), res("c4", false, "graph")]);
    expect(after.map((c) => c.exit === 0)).not.toContain(true);
    // Task order, forwarded --help, adjacent redirection.
    const d3 = checkRuns([use("e1", "npm test"), res("e1", false, "ok"), use("e2", "npm run lint"), res("e2", false, "ok"), use("e3", "npm run typecheck"), res("e3", false, "ok"),
      use("e4", "npx turbo run bundle typecheck test lint --filter=app-b"), res("e4", true, "Exit code 1")]);
    expect(d3.map((c) => [c.kind, c.exit]).sort()).toEqual([["lint", null], ["test", null], ["typecheck", null]]);
    expect(checkRuns([use("e5", "npm test"), res("e5", true, "Exit code 3"), use("e6", "npm test -- --help"), res("e6", false, "usage")]).map((c) => c.exit)).toEqual([null]);
    const red = checkRuns([use("e7", "npm run lint"), res("e7", true, "Exit code 1"), use("e8", `npx ${taskRunner.command} run typecheck test lint>/tmp/t.log`), res("e8", false, "ok")]);
    expect(red.map((c) => c.exit === 0)).not.toContain(true);
    expect(red.map((c) => c.kind).sort()).toEqual(["lint", "test", "typecheck"]);
    const passed = checkRuns([use("z2", gate), res("z2", false, "ok")]);
    expect(passed.map((c) => [c.kind, c.exit]).sort()).toEqual([["lint", 0], ["test", 0], ["typecheck", 0]]);
    expect(checkRuns([use("n", "cd . && npm test & wait"), res("n", false, "ok")])).toEqual([{ kind: "test", command: "cd . && npm test & wait", exit: null }]);
    expect(checkRuns([use("o", "npm test 2>&1"), res("o", false, "ok")])).toEqual([{ kind: "test", command: "npm test 2>&1", exit: 0 }]);
    // An earlier lint pass never survives a later failed chain that names lint.
    const stale = checkRuns([use("p", "npm run lint"), res("p", false, "ok"), use("q", "npm test && npm run lint"), res("q", true, "Exit code 3")]);
    expect(stale.find((c) => c.kind === "lint")).toEqual({ kind: "lint", command: "npm test && npm run lint", exit: null });
    expect(checkRuns([use("i", "npm test; npm run lint"), res("i", false, "ok")]).map((c) => c.exit)).toEqual([null, null]);
    expect(checkRuns([use("j", "npm test"), res("j", false, "ok")])).toEqual([{ kind: "test", command: "npm test", exit: 0 }]);
    expect(checkRuns([use("h", "npm test | cat"), res("h", false, "ok")])).toEqual([{ kind: "test", command: "npm test | cat", exit: null }]);
    expect(checkRuns([use("f", "npm ci && npm test"), res("f", true, "Exit code 1")])).toEqual([{ kind: "test", command: "npm ci && npm test", exit: null }]);
    expect(checkRuns([use("b", "npm test || true"), res("b", false, "")])).toEqual([{ kind: "test", command: "npm test || true", exit: null }]);
    expect(checkRuns([use("c", "echo 'npm test then tsc'; git commit -m \"run eslint later\""), res("c", false, "")])).toEqual([]);
  });
});

test("parked argv round trips parsed options without either prompt form or a previous claim", () => {
  for (const prompt of [["--prompt=one=two"], ["--prompt", "one=two"]]) {
    const args = progress.parseArgs(["--slug=x", "--host", "auto", "--runner=claude", "--broker=gemini,openai",
      "--lane=sol", "--cwd=--folder", "--worktree", "--timeout-ms", "1200", "--park-id", "unit", ...prompt]);
    const { prompt: brief, parkId, ...wanted } = args;
    expect(brief).toBe("one=two");
    expect(parkId).toBe("unit");
    const argv = progress.parkedArgv(args);
    expect(argv.join(" ")).not.toMatch(/one=two|--prompt|--park-id/);
    expect(progress.parseArgs(argv)).toEqual(wanted);
  }
});

test("broker placement excludes macOS by name and on auto while plain Claude still runs there", () => {
  const at = new Date().toISOString();
  const machine = (name: string, os: Machine["os"]): Machine => ({ name, ssh: name, os, owned: true, enrolled: at });
  const mac = machine("a", "macos"), linux = machine("b", "linux");
  const pick = (want: string, broker: boolean, roster = [mac]) => {
    const args = progress.parseArgs(["--slug=x", "--runner=claude", "--host", want, ...(broker ? ["--broker=gemini"] : [])]);
    const machines = roster.map(({ name, os }) => ({
      name, at, reachable: true, capabilities: { jobs: true }, facts: {
        os, bwrapOk: true, tools: { claude: "1", sandboxExec: true }, logins: { claude: true }, cores: 8, ramGb: 16, load: { load1: 0.8, load5: 0.8, cpuPct: 10, memPct: 20, memUsedGb: 3.2 },
      },
    } as MachineState));
    return pickWorkerHost(want, { ...progress.placementOptions(args), roster, state: { at, machines } });
  };
  expect(pick("a", false).ok).toBe(true);
  for (const want of ["a", "auto"]) expect(pick(want, true)).toMatchObject({ ok: false, reason: expect.stringContaining("--broker") });
  expect(pick("auto", true, [mac, linux])).toMatchObject({ ok: true, host: { name: "b" } });
});

test("a Codex worktree run is refused on a Linux box without working bubblewrap; a copied run is not", () => {
  const at = new Date().toISOString();
  const roster = [{ name: "b", ssh: "b", os: "linux", owned: true, enrolled: at } as Machine];
  const machines = [{
    name: "b", at, reachable: true, capabilities: { jobs: true }, facts: {
      os: "linux", bwrapOk: false, tools: { codex: "1", bwrap: "/usr/bin/bwrap" }, logins: { codex: true },
      codexSandbox: { confines: true }, cores: 8, ramGb: 16, load: { load1: 0.8, load5: 0.8, cpuPct: 10, memPct: 20, memUsedGb: 3.2 },
    },
  } as MachineState];
  const pick = (worktree: boolean) => pickWorkerHost("b", {
    ...progress.placementOptions(progress.parseArgs(["--slug=x", "--host", "b", ...(worktree ? ["--worktree"] : [])])),
    roster, state: { at, machines } });
  expect(pick(false).ok).toBe(true);
  expect(pick(true)).toMatchObject({ ok: false, reason: expect.stringContaining("bubblewrap") });
});

test("the box receives host defaults and origin overrides in its private spec", async () => {
  const home = temp("fleet-check-spec-"), id = "run", host = { name: "box", ssh: "box" };
  const folder = join(home, "fleet/worker", id);
  mkdirSync(folder, { recursive: true });
  const old = { FLEET_REPOS: process.env.FLEET_REPOS, FLEET_ROSTER: process.env.FLEET_ROSTER };
  try {
    const repo = "https://forge.invalid/team/project", other = repo + "-other";
    process.env.FLEET_REPOS = join(home, "repos.json");
    process.env.FLEET_ROSTER = join(home, "roster.json");
    writeFileSync(process.env.FLEET_ROSTER, JSON.stringify({ machines: [
      { ...host, owned: true, os: "linux", enrolled: new Date().toISOString(), checkWorkers: 3, checkBudget: 8 },
    ] }));
    writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ repos: [repo, other], checkWorkers: { [repo]: 2 },
      checkBudget: { [repo]: 6 }, checks: { [repo]: [{ kind: "lint", script: "lint" }] } }));
    const receive = async (url: string, sandbox = "workspace-write") => {
      const git = { url, root: home, sub: ".", key: "a".repeat(16), base: "b".repeat(40), defaultBranch: "trunk" };
      const spec = await progress.remoteBuildSpec({ host, id, git }, { model: "model", effort: "high", sandbox }, 9000);
      const caps = url === other ? undefined : { memoryMax: "2G", cpuQuota: "400%" };
      await writeSpec(host, id, spec, caps, (_, cmd) => ({ argv: ["/bin/sh", "-c", cmd], env: { HOME: home } }));
      return JSON.parse(readFileSync(join(folder, "spec.json"), "utf8"));
    };
    expect(await receive(repo + ".git")).toMatchObject({ unit: true, group: host.name, runId: id, agentMs: 9000, git: { defaultBranch: "trunk" },
      checks: [{ script: "lint" }], limits: { workers: 2, budget: 8, repoBudget: 6 } });
    expect(await receive(other)).toMatchObject({ unit: false, group: host.name, checks: [], limits: { workers: 3, budget: 8 } });
    expect((await receive(repo, "read-only")).limits).toBeUndefined();
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a read-only Codex worktree carries Git metadata without build checks", async () => {
  const host = { name: "box", ssh: "box" };
  const git = { url: "https://forge.invalid/team/project", root: "/tmp/repo", sub: ".", key: "a".repeat(16), base: "b".repeat(40), checkBase: "c".repeat(40), defaultBranch: "trunk" };
  const spec = await progress.remoteBuildSpec({ host, id: "run", git }, { model: "model", effort: "high", sandbox: "read-only" }, 9000);
  expect(spec).toMatchObject({ git: { key: git.key, base: git.base, defaultBranch: git.defaultBranch } });
  expect(spec.git?.checkBase).toBeUndefined();
  expect(spec.checks).toBeUndefined();
  expect(spec.limits).toBeUndefined();
  expect(spec.runId).toBeUndefined();
  expect(spec.agentMs).toBeUndefined();
});

test("worktree build brief tells the worker to use the prepared toolchain and dependencies", () => {
  const args = (worktree: boolean, mode = "build") => parseWorkerArgs(["sol", "--slug", "s", "--cwd", tmpdir(), "--host", "auto", "--mode", mode, ...(worktree ? ["--worktree"] : [])]);
  const prompt = (worktree: boolean, mode = "build") => {
    const argv = helperArgs(args(worktree, mode), "task");
    return argv[argv.indexOf("--prompt") + 1]!;
  };
  const worktree = prompt(true);
  expect(worktree).toContain("Fleet prepared the repository toolchain and installed dependencies.");
  expect(worktree).toContain("Use the existing dependencies and repository check commands.");
  expect(worktree).toContain("Do not reinstall packages or modify dependency trees.");
  expect(worktree).toContain("Use the temporary directory for writable tool caches.");
  expect(worktree).toContain("Report any missing prerequisite.");
  expect(worktree).toContain("Use the repository's own package manager and scripts.");
  expect(worktree).not.toContain("never npm/npx");
  expect(prompt(false)).toContain("never npm/npx");
  expect(prompt(false)).not.toContain("Fleet prepared the repository toolchain and installed dependencies.");
  expect(prompt(true, "ask")).toBe("task\n");
  expect(prompt(true, "audit")).not.toContain("Fleet prepared the repository toolchain and installed dependencies.");
});

test("the outer deadline allows extra setup time for many checks and discovery", () => {
  const checks = Array.from({ length: 40 }, (_, i) => ({ kind: "test" as const, script: "test:" + i, timeoutMs: 1000 }));
  expect(progress.checkBudgetMs(checks)).toBeGreaterThan(40_000 + 1_800_000 + 60_000);
  expect(progress.checkBudgetMs([])).toBeGreaterThan(5_400_000 + 1_800_000 + 60_000);
  expect(progress.checkBudgetMs()).toBe(0);
});
