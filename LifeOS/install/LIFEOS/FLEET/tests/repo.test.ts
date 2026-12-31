import { workflowReader } from "../lib/ci-drift";
import taskRunner from "../jobs/task-runner.json";
import "./offline";
import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { BROWSERS, checkLimits, repoChecks, registeredRepos, repoPrerequisites } from "../lib/repo";
import { checkMachine } from "../lib/probe";
import { machineLine } from "../lib/line";
import { workflowDrift } from "../lib/prerequisites";

import { loadRoster, saveRoster } from "../lib/roster";
import { agentChecks } from "../jobs/check-scope";
import { capRunner, checkSteps, hostBudget, needsFullBudget, withWorkers, scriptName, turboStep } from "../jobs/check-recipe";
import { postRunChecks, runChecks, type CheckResult } from "../jobs/claude-play";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { checksStatus, fleetChecks } from "./worker-run";

const workflowChecks = workflowReader(taskRunner, scriptName, posix);

const origin = "https://forge.invalid/orchard/atlas";
const other = origin + "-other";

const drift = (cmd: string) => workflowDrift(`jobs:\n  build:\n    steps:\n      - run: |\n          ${cmd}\n`,
  { packages: [], fonts: [], playwright: { browsers: [], deps: [] } }, BROWSERS);

test("apt and apt-get with or without sudo report literal packages", () => {
  for (const tool of ["apt", "sudo apt", "sudo apt-get", "/usr/bin/apt-get"]) {
    expect(drift(tool + " install -y libbar")).toEqual(["apt-get install libbar"]);
  }
});

test("Playwright CLI package names accept tags, ranges and prereleases", () => {
  for (const tool of ["npx -y playwright@latest", "npx playwright@1.51.0-beta.3", "npx -y playwright@^1.50",
    "npx @playwright/test", "@playwright/test@next"]) {
    expect(drift(tool + " install --with-deps firefox")).toEqual(["playwright install firefox", "playwright install-deps firefox"]);
    expect(drift(tool + " install webkit")).toEqual(["playwright install webkit"]);
  }
});

test("Actions expressions cannot supply names, commands or implicit default browsers", () => {
  expect(drift("apt install ${{ matrix.pkg }} 'lib${{ matrix.suffix }}' libok")).toEqual(["apt-get install libok"]);
  expect(drift('npx playwright install --with-deps "${{ matrix.browser }}"')).toEqual([]);
  expect(drift("playwright install ${{ matrix.browser }} firefox")).toEqual(["playwright install firefox"]);
  expect(drift("${{ inputs.extra && 'apt install hidden' || 'playwright install webkit' }}")).toEqual([]);
});

test("prerequisites are scoped to normalized registered origins and default deps to the named browsers", () => {
  const dir = mkdtempSync(join(import.meta.dir, ".registry-"));
  const file = join(dir, "repos.json");
  try {
    const save = (prerequisites: unknown) => writeFileSync(file, JSON.stringify({ repos: [origin, other], prerequisites }));
    save({ [origin + ".git"]: { packages: ["atlas-cli", "atlas-cli"], fonts: ["fonts-atlas"], playwright: { browsers: ["webkit"] } } });
    const [first, second] = repoPrerequisites(file);
    expect(first).toMatchObject({ packages: ["atlas-cli"], fonts: ["fonts-atlas"], playwright: { browsers: ["webkit"], deps: ["webkit"] } });
    expect(second).toMatchObject({ packages: [], fonts: [], playwright: { browsers: [], deps: [] } });
    expect(first!.key).not.toBe(second!.key);
    save({ [origin]: { playwright: { deps: ["firefox"] } } });
    expect(repoPrerequisites(file)[0]!.playwright).toEqual({ browsers: [], deps: ["firefox"] });
    for (const bad of [null, [], { unknown: {} }, { [origin]: {}, [origin + ".git"]: {} },
      ...[[], null, { package: [] }, { fonts: "font" }, { playwright: { deps: true } }, { playwright: { browsers: ["any"] } },
        ...["-y", "kite-", "kite;exit", "kite\n", "kite args", "a/b", "a$(id)"].map(item => ({ packages: [item] })),
        { fonts: ["--remove"] }].map(item => ({ [origin]: item }))]) {
      save(bad);
      expect(() => registeredRepos(file)).toThrow(/prerequisites/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CI drift compares literal run steps, apt flags and continuations, default browsers and deps independently", () => {
  const spec = { packages: ["atlas-cli"], fonts: ["fonts-atlas"], playwright: { browsers: ["chromium" as const], deps: ["webkit" as const] } };
  const source = `jobs:
  verify:
    steps:
      - name: apt-get install name-only
        run: |
          # apt-get install comment-only
          echo "playwright install webkit"
          playwright install-deps --dry-run webkit
          apt-get install atlas-cli >/dev/null
          if ! command -v atlas-cli; then sudo apt-get -qq install -y atlas-cli \\
            fonts-atlas 'lunar-lib=3' --no-install-recommends; fi
          bunx playwright install --with-deps chromium
          playwright install-deps webkit
      - run: playwright install
      - run: sudo apt-get update && sudo apt-get install other-lib # skipped
  audit:
    steps:
      - run: playwright install-deps
`;
  expect(workflowDrift(source, spec, BROWSERS).sort()).toEqual([
    "apt-get install lunar-lib", "apt-get install other-lib", "playwright install firefox", "playwright install webkit",
    "playwright install-deps chromium", "playwright install-deps firefox",
  ]);
  expect(workflowDrift("jobs: {build: {steps: [{run: 'playwright install chromium'}]}}", spec, BROWSERS)).toEqual([]);
  expect(workflowDrift("jobs: {build: {steps: [{run: 'bunx playwright install --with-deps chromium'}]}}", spec, BROWSERS))
    .toEqual(["playwright install-deps chromium"]);
});

function pinnedRepo(home: string, key = "0123456789abcdef") {
  const bare = join(home, "fleet-repos", key + ".git");
  const run = join(home, "run"), work = join(run, "work");
  const git = (args: string[], input = "") => {
    const r = Bun.spawnSync(["git", "--git-dir=" + bare, ...args], { stdin: Buffer.from(input) });
    if (r.exitCode) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  mkdirSync(bare, { recursive: true });
  git(["init", "-q", "--bare"]);
  // Build a fixture from bare tree objects, with no branch, index or checkout.
  const tree = (entries: Record<string, string | { tree: string }>): { tree: string } => ({
    tree: git(["mktree"], Object.entries(entries).map(([name, value]) => (typeof value === "string"
      ? "100644 blob " + git(["hash-object", "-w", "--stdin"], value) : "040000 tree " + value.tree) + "\t" + name + "\n").join("")),
  });
  mkdirSync(work, { recursive: true });
  return { key, run, work, tree, git };
}

test("the immutable base picks packages, scripts, hooks and commands even after manifest and workflow edits", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const pkg = JSON.stringify({ scripts: { test: "vitest run all", "test:left": "vitest run left", "test:right": "vitest run right",
      "pretest:left": "echo setup", lint: "eslint .", typecheck: "tsc", custom: "jest" } });
    const manifest = JSON.stringify({ workspaces: ["modules/*"] });
    const workflow = `on: pull_request
jobs:
  unit:
    defaults: {run: {working-directory: modules/a}}
    steps:
      - run: bun run test
      - run: bun run test:left
      - run: bun run test:right
      - run: bun run lint
`;
    const base = tree({
      "package.json": manifest,
      modules: tree({ a: tree({ "package.json": pkg }), b: tree({ "package.json": pkg }) }),
      ".github": tree({ workflows: tree({ "build.yml": workflow }) }),
    }).tree;
    for (const dir of ["modules/a", "modules/b", ".github/workflows"]) mkdirSync(join(work, dir), { recursive: true });
    for (const dir of [".", "modules/a", "modules/b"])
      writeFileSync(join(work, dir, "package.json"), JSON.stringify({ scripts: { test: "exit 0", custom: "exit 0" } }));
    writeFileSync(join(work, ".github/workflows/build.yml"), "jobs: {}");
    const launches: string[] = [];
    let active = 0;
    const execute = (checks: ReturnType<typeof repoChecks>) => agentChecks({ run, realHome: home, git: { key, base }, checks, limits: { workers: 1 },
      runIn: async (dir, c) => {
        expect(++active).toBe(1);
        const results = await runChecks({ run, work, realHome: home, os: "linux", audit: false },
          ["bwrap", "--chdir", work], dir, [c], {}, async argv => {
            await Bun.sleep(1);
            launches.push(dir + " " + argv.slice(argv.indexOf("sh") + 2).join(","));
            return { status: 0, timedOut: false, out: "", started: true };
          });
        active--;
        return results[0]!;
      } });
    const automatic = await execute([]);
    expect(launches).toEqual(["modules/a vitest --maxWorkers=1 run all", "modules/a tsc",
      "modules/a eslint .", "modules/b vitest --maxWorkers=1 run all", "modules/b tsc", "modules/b eslint ."]);
    const event = (checks: unknown[]) => JSON.stringify({ type: "fleet.checks", checks });
    const reported = fleetChecks([event(automatic)])!;
    expect(reported).toHaveLength(6);
    expect(checksStatus(reported)).toBe("partial");
    expect(checksStatus(fleetChecks([event(automatic.slice(0, 4))])!)).toBe("partial");
    expect(checksStatus(fleetChecks([event([{ ...automatic[2], outcome: "fail" }, ...automatic.slice(3)])])!)).toBe("fail");
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.check", check: automatic[0] })], undefined, [], true)!)).toBe("unknown");
    launches.length = 0;
    const registry = join(home, "repos.json");
    writeFileSync(registry, JSON.stringify({ checks: { [origin]: [{ script: "custom", kind: "test" }] } }));
    const override = await execute(repoChecks(origin, registry));
    expect(launches).toEqual(["modules/a jest --maxWorkers=1", "modules/b jest --maxWorkers=1"]);
    expect(checksStatus(fleetChecks([event(override)])!)).toBe("partial");
    // With only workspace files changed, a fully resolved recipe can pass.
    writeFileSync(join(work, "package.json"), manifest);
    writeFileSync(join(work, ".github/workflows/build.yml"), workflow);
    expect(checksStatus(fleetChecks([event(await execute(repoChecks(origin, registry)))])!)).toBe("pass");
    launches.length = 0;
    writeFileSync(registry, JSON.stringify({ checks: { [origin]: [{ package: "modules/b", script: "custom", kind: "test" }] } }));
    const mixed = repoChecks(origin, registry);
    const targeted = await execute(mixed);
    expect(launches).toEqual(["modules/a vitest --maxWorkers=1 run all", "modules/a tsc",
      "modules/a eslint .", "modules/b jest --maxWorkers=1"]);
    expect(checksStatus(fleetChecks([event(targeted)], undefined, mixed, true)!)).toBe("partial");
    writeFileSync(registry, JSON.stringify({ checks: { [origin]: [{ package: "../elsewhere", script: "custom", kind: "test" }] } }));
    expect(() => repoChecks(origin, registry)).toThrow("relative package");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const dedicatedWorkflow = `on: pull_request
jobs:
  workspace:
    steps:
      - run: |
          npx ${taskRunner.command} run typecheck test lint \\
            $AFFECTED_FLAG \\
            --filter='!//' --filter='!@acme/data'
  verify:
    if: needs.changes.outputs.data == 'true'
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with: {python-version: '3.12'}
      - working-directory: apps/data
        run: python -m pip install -r requirements.txt pytest
      - working-directory: ./apps/data/
        run: |
          if [ ! -d suite/tests ]; then
            echo "::error::Test directory not found"
            exit 1
          fi
          python -m pytest suite/tests/ -q
`;

test("a dedicated job leaves package hooks and the package test command intact", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const manifest = JSON.stringify({ workspaces: ["apps/*"] });
    const pkg = JSON.stringify({ name: "@acme/data", scripts: { pretest: "exit 9", test: "py -m pytest suite/tests/ -v" } });
    const base = tree({ "package.json": manifest, apps: tree({ data: tree({ "package.json": pkg }) }),
      ".github": tree({ workflows: tree({ "ci.yml": dedicatedWorkflow }) }) }).tree;
    mkdirSync(join(work, "apps/data"), { recursive: true });
    writeFileSync(join(work, "package.json"), manifest);
    writeFileSync(join(work, "apps/data/package.json"), pkg);
    writeFileSync(join(work, "apps/data/change.py"), "value = 2");
    const launches: string[] = [];
    const results = await agentChecks({ run, realHome: home, git: { key, base }, checks: [],
      runIn: async (dir, c) => (await runChecks({ run, work, realHome: home, os: "linux", audit: false },
        ["bwrap", "--chdir", work], dir, [c], {}, argv => {
          launches.push(...argv.slice(argv.indexOf("sh") + 2));
          return { status: 9, started: true, timedOut: false, out: "" };
        }))[0]! });
    expect(launches).toEqual(["exit 9", "py -m pytest suite/tests/ -v"]);
    expect(results).toMatchObject([{ dir: "apps/data", script: "test", outcome: "fail", exit: 9 }]);
    expect(workflowChecks([dedicatedWorkflow]).forPackage("apps/data", "@acme/data").checks)
      .toMatchObject([{ script: "python -m pytest suite/tests/ -q" }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a dedicated job cannot hide missing configured scripts", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const manifest = JSON.stringify({ workspaces: ["apps/*"] });
    const data = JSON.stringify({ name: "@acme/data", scripts: { test: "py -m pytest" } });
    const web = JSON.stringify({ scripts: { test: "vitest", lint: "eslint ." } });
    const workflow = dedicatedWorkflow + "      - run: bun --cwd apps/data run build\n";
    const base = tree({ "package.json": manifest, apps: tree({
      data: tree({ "package.json": data }), web: tree({ "package.json": web }),
    }), ".github": tree({ workflows: tree({ "ci.yml": workflow }) }) }).tree;
    await Bun.write(join(work, "package.json"), manifest);
    await Bun.write(join(work, "apps/data/package.json"), data);
    await Bun.write(join(work, "apps/web/package.json"), web);
    await Bun.write(join(work, ".github/workflows/ci.yml"), workflow);
    writeFileSync(join(work, "apps/data/change.py"), "value = 2");
    const configured = (["test", "typecheck", "lint"] as const).map(kind => ({ kind, script: kind, timeoutMs: 5000 }));
    const execute = (checks: ReturnType<typeof repoChecks>) => agentChecks({ run, realHome: home, git: { key, base }, checks,
      runIn: async (dir, c) => (await runChecks({ run, work, realHome: home, os: "linux", audit: false },
        ["bwrap", "--chdir", work], dir, [c], {}, () => ({
          status: dir === "apps/data" ? 127 : 0, started: true, timedOut: false, out: "",
        })))[0]! });
    const status = (checks: CheckResult[], targeted = false) =>
      checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks })], undefined, configured, targeted)!);
    for (const targeted of [false, true]) {
      const results = await execute(targeted ? configured.map(c => ({ ...c, package: "apps/data" })) : configured);
      expect(status(results, targeted)).toBe("unknown");
      expect(results[0]!.tail).toContain("check unavailable:");
      expect(results.slice(1)).toMatchObject(["typecheck", "lint"].map(kind => ({
        kind, outcome: "missing", exit: null, ms: 0,
      })));
    }
    // CI explicitly calls build, so its missing script is still a coverage error.
    expect(await execute([{ kind: "build", script: "build", timeoutMs: 5000 }])).toMatchObject([{ outcome: "missing" }]);
    writeFileSync(join(work, "apps/web/change.ts"), "export const value = 2");
    const mixed = await execute(configured);
    expect(mixed[1]!.packages).toMatchObject([{ dir: "apps/data", outcome: "missing" }, { dir: "apps/web", outcome: "missing" }]);
    expect(status(mixed)).toBe("unknown");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a dedicated job cannot create a package or run without a manifest", async () => {
  const source = JSON.stringify({ on: "push", jobs: {
    all: { steps: [{ run: `${taskRunner.command} run test --filter="!lib"` }] },
    verify: { defaults: { run: { "working-directory": "modules/lib" } }, steps: [
      { uses: "actions/setup-go@v5" }, { run: "go mod download" }, { run: "go test ./..." },
    ] },
  } });
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const base = tree({ ".github": tree({ workflows: tree({ "ci.yml": source }) }),
      modules: tree({ lib: tree({ "lib.go": "package lib" }) }) }).tree;
    mkdirSync(join(work, ".github/workflows"), { recursive: true });
    writeFileSync(join(work, ".github/workflows/ci.yml"), source);
    mkdirSync(join(work, "modules/lib"), { recursive: true });
    writeFileSync(join(work, "modules/lib/lib.go"), "package lib\nconst Answer = 42");
    const launches: string[] = [];
    const execute = (checks: ReturnType<typeof repoChecks>) => agentChecks({ run, realHome: home, git: { key, base }, checks,
      runIn: async (dir, c) => (await runChecks({ run, work, realHome: home, os: "linux", audit: false },
        ["bwrap", "--chdir", work], dir, [c], {}, argv => {
          launches.push(argv.at(-1)!);
          return { status: 0, started: true, timedOut: false, out: "" };
        }))[0]! });
    expect(await execute([])).toMatchObject([{ dir: ".", outcome: "partial" }]);
    const configured = (["test", "build"] as const).map(kind => ({ kind, script: kind, timeoutMs: 5000 }));
    const checks = await execute(configured);
    expect(checks.map(c => c.outcome)).toEqual(["missing", "missing"]);
    expect(launches).toEqual([]);
    expect(workflowChecks([source]).forPackage("modules/lib", "lib").checks).toMatchObject([{ script: "go test ./..." }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("only literal setup steps can accompany lint without making it partial", () => {
  const recipe = (step: object) => workflowChecks([JSON.stringify({
    on: "push", jobs: { verify: { steps: [{ run: "bun run lint" }, step] } },
  })]).forPackage(".", "app");
  for (const uses of ["actions/checkout@v4", "actions/setup-node@v4", "actions/cache@v4", "oven-sh/setup-bun@v2"])
    expect(recipe({ uses }).partial).toBe(false);
  for (const run of ["npm ci", "bun install --frozen-lockfile"])
    expect(recipe({ run }).partial).toBe(false);
  for (const uses of ["cypress-io/github-action@v6", "./.github/actions/test", "unknown/setup-test@v1"])
    expect(recipe({ uses })).toMatchObject({ partial: true, checks: [{ script: "lint" }] });
  for (const run of ["./scripts/run-tests.sh", "npm t", "npm ci && npm t"])
    expect(recipe({ run })).toMatchObject({ partial: true, checks: [{ script: "lint" }] });
});

test("drift keeps explicit test and shards, shards alone never add test", () => {
  const recipe = (...commands: string[]) => workflowChecks([JSON.stringify({
    on: "pull_request", jobs: { unit: { steps: commands.map(run => ({ run })) } },
  })]).forPackage(".", "app");
  expect(recipe("npm test", "npm run test:e2e", "npm test")).toMatchObject({
    partial: false, checks: [{ script: "test" }, { script: "test:e2e" }],
  });
  expect(recipe("npm run test:e2e").checks.map(c => c.script)).toEqual(["test:e2e"]);
});

test("new workspaces cannot inherit a full root pass, and scriptless packages report partial", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const manifest = JSON.stringify({ workspaces: ["modules/*"], scripts: { lint: "eslint ." } });
    const workflow = "on: push\njobs: {verify: {steps: [{run: 'bun run lint'}]}}";
    const base = tree({ "package.json": manifest, ".github": tree({ workflows: tree({ "check.yml": workflow }) }),
      modules: tree({ lib: tree({ "package.json": "{}" }) }) }).tree;
    for (const dir of ["modules/lib", ".github/workflows"]) mkdirSync(join(work, dir), { recursive: true });
    writeFileSync(join(work, "package.json"), manifest);
    writeFileSync(join(work, ".github/workflows/check.yml"), workflow);
    writeFileSync(join(work, "modules/lib/package.json"), "{}");
    const execute = () => agentChecks({ run, realHome: home, git: { key, base }, checks: [],
      runIn: async (dir, c) => {
        expect([dir, c.script, c.scripts?.lint]).toEqual([".", "lint", "eslint ."]);
        return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 1, tail: "" };
      } });
    writeFileSync(join(work, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    expect(await execute()).toMatchObject([{ dir: ".", outcome: "pass", partial: true }]);
    const rootCheck = () => agentChecks({ run, realHome: home, git: { key, base },
      checks: [{ kind: "lint", script: "lint", scope: "root", timeoutMs: 100 }],
      runIn: async (dir, c) => ({ kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 1, tail: dir }) });
    const status = async () => checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: await rootCheck() })])!);
    expect(await status()).toBe("pass");
    mkdirSync(join(work, "modules/new"));
    writeFileSync(join(work, "modules/new/package.json"), JSON.stringify({ scripts: { test: "exit 0" } }));
    expect(await status()).toBe("partial");
    expect(await execute()).toMatchObject([{ dir: ".", script: "lint", outcome: "pass", partial: true }]);
    writeFileSync(join(work, "modules/lib/change.ts"), "export const value = 1;");
    const checks = await execute();
    expect(checks).toMatchObject([{ dir: "modules/lib", outcome: "partial", partial: true }]);
    const result = fleetChecks([JSON.stringify({ type: "fleet.checks", run: "mine", checks })], "mine", [], true)!;
    expect(result[0]).toMatchObject({ partial: true, source: "fleet", exit: null });
    expect(checksStatus(result)).toBe("partial");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the automatic budget is shared across packages and never queues a zero timeout", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const pkg = tree({ "package.json": JSON.stringify({ scripts: { test: "jest", lint: "eslint ." } }) });
    const manifest = JSON.stringify({ workspaces: ["modules/*"] });
    const base = tree({ "package.json": manifest, modules: tree({ a: pkg, b: pkg }) }).tree;
    writeFileSync(join(work, "package.json"), manifest);
    for (const dir of ["a", "b"]) await Bun.write(join(work, "modules", dir, "package.json"), "{}");
    const results = await agentChecks({ run, realHome: home, git: { key, base }, checks: [], limits: { budget: 1 }, runIn: async (_dir, c) => {
      expect(c.timeoutMs).toBe(1_800_000);
      return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: c.timeoutMs, tail: "" };
    } });
    expect(results.map(c => c.outcome)).toEqual(["pass", "pass", "pass", "timeout"]);
    expect(results.at(-1)?.tail).toContain("time ran out");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("nested scripts and hooks reserve the whole budget, direct runners can share", () => {
  for (const test of ["turbo run test", "npm run test:unit && npm run test:int", "run-p test:*",
    'concurrently "vitest" "jest"', "pnpm -r test", "mocha --parallel", "jest && make check", "vitest | other"])
    expect(needsFullBudget(checkSteps({ test }, "test"))).toBe(true);
  for (const hook of ["pretest", "posttest"])
    expect(needsFullBudget(checkSteps({ test: "jest", [hook]: "run-p test:*" }, "test"))).toBe(true);
  expect(needsFullBudget(["tsc --noEmit", "eslint .", 'eslint "src/**/*.ts"', "bunx tsc -p ."])).toBe(false);
  expect(needsFullBudget(["eslint . --concurrency auto"])).toBe(true);
  expect(needsFullBudget(["cross-env CI=true jest", "vitest run", "bun test"])).toBe(false);
  expect(capRunner(`${taskRunner.command} run test --concurrency 12`, 2)).toBe(`${taskRunner.command} run --concurrency=2 test`);
});

test("queue time leaves the execution timeout intact and an interrupted queue retains prior checks", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const base = tree({ "package.json": JSON.stringify({ scripts: { test: `${taskRunner.command} run test`, lint: "eslint ." } }) }).tree;
    writeFileSync(join(work, "package.json"), "{}");
    copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
    const second = () => tryKernelLock(join(home, "fleet/check-slots/1"));
    const slot = second();
    if (slot.status !== "held") throw new Error("cannot reserve second slot");
    let released = false, stop = false;
    const timer = setTimeout(() => { slot.release(); released = true; }, 140);
    const events: { type?: string; checks?: CheckResult[] }[] = [];
    const launches: unknown[] = [];
    try {
      await postRunChecks({ run, work, realHome: home, os: "linux", audit: false }, ["bwrap", "--chdir", work],
        { git: { key, base }, limits: { budget: 2 }, checks: [
          { kind: "test", script: "test", timeoutMs: 25 }, { kind: "lint", script: "lint", timeoutMs: 25 },
        ] }, () => stop, e => events.push(e), (cmd, o) => {
          const probe = second();
          launches.push([cmd.at(-1), o.timeout, released, probe.status]);
          if (probe.status === "held") probe.release();
          stop = true;
          return { status: 0, timedOut: false, started: true, out: "" };
        });
    } finally { clearTimeout(timer); slot.release(); }
    expect(launches).toEqual([[`${taskRunner.command} run --concurrency=2 test`, 25, true, "busy"]]);
    expect(events.at(-1)).toMatchObject({ type: "fleet.checks", checks: [
      { outcome: "pass", script: "test" }, { outcome: "error", tail: expect.stringContaining("Run ended") },
    ] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("literal workspace selectors only, unresolved CI cannot certify an umbrella pass", () => {
  const workflow = (command: string) => workflowChecks([JSON.stringify({ on: "push", jobs: { verify: { steps: [{ run: command }] } } })]);
  for (const command of ["pnpm --filter @acme/api run test:unit", "npm run test:unit --workspace=packages/api",
    "cd packages/api && bun run test:unit", "yarn workspace @acme/api test:unit"]) {
    const ci = workflow(command);
    expect(ci.forPackage("packages/api", "@acme/api")).toMatchObject({ partial: false, checks: [{ script: "test:unit" }] });
    expect(ci.forPackage("packages/lib", "@acme/lib").checks).toEqual([]);
  }
  for (const command of ["bun run test:${{ matrix.slice }}", "echo bun run test:unit", "bun run test:unit && false",
    "bun run test:unit -- --watch", "bun run $(echo test:unit)", "bun run test:unit; exit 0"]) {
    const ci = workflow(command);
    expect(ci.commands).toEqual([]);
    expect(ci.forPackage(".", "app").partial).toBe(true);
  }
  expect(workflowChecks(["on: push\njobs: {test: {steps: [{run: 'bun run lint'}, {run: '${{ matrix.command }}'}]}}"]).partial).toBe(true);
  expect(workflowChecks(["jobs: ["]).partial).toBe(true);
  expect(workflowChecks([]).active).toBe(false);
  expect(capRunner("vitest run --maxWorkers=16", 2)).toBe("vitest --maxWorkers=2 run");
  expect(capRunner("playwright test --workers 8", 1)).toBe("playwright test --workers=1");
  expect(capRunner("node --test", 3)).toBe("node --test --test-concurrency=3");
  expect(capRunner("echo vitest", 2)).toBe("echo vitest");
});

test("validated host and repo caps, shared slots, release after failure", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pool-"));
  try {
    expect([1, 2, 16].map(hostBudget)).toEqual([1, 1, 14]);
    const roster = join(home, "fleet.json"), file = join(home, "repos.json");
    saveRoster({ machines: [{ name: "orchard", ssh: "orchard", owned: true, os: "linux", enrolled: new Date().toISOString(),
      checkWorkers: 4, checkBudget: 2 }] }, roster);
    const machines = loadRoster(roster);
    const save = (count: unknown) => writeFileSync(file, JSON.stringify({ repos: [origin], checkWorkers: { [origin]: count } }));
    save(3);
    expect(checkLimits(origin + ".git", "orchard", file, machines)).toEqual({ workers: 3, budget: 2 });
    expect(checkLimits(other, "orchard", file, machines).workers).toBe(4);
    expect(checkLimits(other, "elsewhere", file, machines).workers).toBeUndefined();
    save(0);
    expect(() => checkLimits(origin, "orchard", file, machines)).toThrow();
    const reserve = (workers: number, task: (n: number) => Promise<void>) =>
      withWorkers(home, { workers, budget: 2 }, tryKernelLock, Date.now() + 2000, () => false, task);
    const order: number[] = [];
    const first = reserve(5, async n => { order.push(n); await Bun.sleep(30); order.push(0); throw new Error("failed check"); });
    const second = reserve(1, async n => { order.push(n); });
    await expect(first).rejects.toThrow("failed check");
    await second;
    expect(order).toEqual([2, 0, 1]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("drift recognizes build and test commands independently", () => {
  for (const run of ["npm run build", "bun run build", "pnpm build", "yarn build"]) {
    const ci = workflowChecks([JSON.stringify({ on: "push", jobs: { ci: { steps: [
      { run: "npm ci" }, { run }, { run: "npm test" },
    ] } } })]);
    const { checks, partial } = ci.forPackage(".", "lib");
    expect(partial).toBe(false);
    expect(checks.map(c => c.kind)).toEqual(["build", "test"]);
  }
});

test("harmless workflow, job and step env keeps complete coverage", () => {
  const env = { FORCE_COLOR: 1, NODE_OPTIONS: "--max-old-space-size=4096", CI: true, TURBO_TEAM: "ci", TURBO_TELEMETRY_DISABLED: 1, NO_COLOR: "1" };
  const source = JSON.stringify({ on: "push", env, jobs: { ci: { env, steps: [{ env, run: "npm test" }] } } });
  expect(workflowChecks([source]).forPackage(".", "app")).toMatchObject({
    partial: false, checks: [{ script: "test" }],
  });
});

test("workflow, job and step settings only taint selected checks", () => {
  for (const settings of [{ env: { INTEGRATION: 1 } }, { env: { TURBO_TOKEN: "${{ secrets.TOKEN }}" } },
    { env: { CI: "prefix-${{ SECRETS['FLAG'] }}" } }, { services: { db: { image: "postgres" } } }, { container: "node" }]) {
    for (const level of ["workflow", "job", "step"]) {
      const source = JSON.stringify({ on: "pull_request", ...(level === "workflow" && settings), jobs: {
        unit: { ...(level === "job" && settings), steps: [{ run: "npm test", ...(level === "step" && settings) }] },
        lint: { steps: [{ run: "cd lib && npm run lint" }] },
      } });
      const ci = workflowChecks([source]);
      expect(ci.forPackage(".", "app")).toMatchObject({ partial: true, checks: [{ script: "test" }] });
      expect(ci.forPackage("lib", "lib").partial).toBe(level === "workflow");
    }
  }
});

test("delivery names never hide checks behind a passing lint job", () => {
  const lint = JSON.stringify({ on: "push", jobs: { lint: { steps: [{ run: "npm run lint" }] } } });
  for (const [path, name, job] of [["deploy.yml", "CI", "unit"], ["ci.yml", "Test and Release", "unit"],
    ["ci.yml", "CI", "test-and-publish"]] as const) {
    const steps = [{ run: "npm test" }, { run: "npm run typecheck" }, { run: "npm run build" }];
    const source = JSON.stringify({ name, on: ["push", "pull_request"], jobs: { [job]: { steps } } });
    const result = workflowChecks([lint, { path, source }]).forPackage(".", "app");
    expect(result.checks.map(c => c.script)).toEqual(["lint", "test", "typecheck", "build"]);
    expect(result.partial).toBe(false);
  }
  const mixed = JSON.stringify({ on: "pull_request", jobs: { deploy: { steps: [{ run: "npm test\nmake ship" }] } } });
  expect(workflowChecks([lint, mixed]).forPackage(".", "app")).toMatchObject({
    checks: [{ script: "lint" }, { script: "test" }], partial: true,
  });
});

test("unknown default branch retains both kinds of branch filters alongside lint", () => {
  const source = (on: unknown, run: string) => JSON.stringify({ on, jobs: { ci: { steps: [{ run }] } } });
  const sources = [source("push", "npm run lint"), source({ push: { branches: ["master"] } }, "npm test"),
    source({ pull_request: { "branches-ignore": ["main"] } }, "npm run build"),
    source({ push: { tags: ["v*"] } }, "npm run typecheck")];
  expect(workflowChecks(sources).commands.map(c => c.script)).toEqual(["lint", "test", "build"]);
  expect(workflowChecks(sources, "main").commands.map(c => c.script)).toEqual(["lint"]);
});

test("event and default branch filters exclude tag-only pushes and reporting but retain unknown CI", () => {
  const source = (on: unknown, run = "npm publish") => JSON.stringify({ on, jobs: { ci: { steps: [{ run }] } } });
  const ignored = ["release", "workflow_dispatch", "schedule", "pull_request_target", ["release", "schedule"],
    { push: { tags: ["v*"] } }, { push: { branches: ["main"] } }, { pull_request: { "branches-ignore": ["tr*"] } },
    { push: { branches: ["**", "!trunk"] } }, undefined].map(on => source(on));
  const steps = [{ run: "npm test" }, { uses: "actions/upload-artifact@v4" }, { uses: "codecov/codecov-action@v5" },
    { uses: "coverallsapp/github-action@v2" }, { run: "npx codecov" }, { run: "codecov upload-process" }];
  const verify = JSON.stringify({ on: { push: { branches: ["tr*"] } }, jobs: { unit: { steps } } });
  const ci = workflowChecks([...ignored, verify, { path: ".github/workflows/release.yml", source: source({ push: { tags: ["v*"] } }) }], "trunk");
  expect(ci).toMatchObject({ partial: false, commands: [{ script: "test" }] });
  expect(workflowChecks([verify, { path: "release.yml", source: source("push") }], "trunk").partial).toBe(true);
  for (const on of ["pull_request", ["push", "release"], { pull_request: null },
      { push: { branches: ["main"] }, pull_request: { branches: ["trunk"] } }])
    expect(workflowChecks([source(on, "make check")], "trunk").partial).toBe(true);
  expect(workflowChecks([source("push", "npx codecov && make check")]).partial).toBe(true);
});

test("statically disabled and allowed-to-fail steps are not required", () => {
  const disabled = workflowChecks(["on: push\njobs: {unit: {steps: [{run: 'npm test', if: false}]}}"]);
  expect(disabled.forPackage(".", "lib").checks).toEqual([]);
  const ci = workflowChecks([JSON.stringify({ on: "pull_request", jobs: {
    ci: { steps: [{ run: "npm test" }, { run: "npm run lint", if: false },
      { run: "unsupported", if: "${{ false }}" }, { run: "npm run build", "continue-on-error": true }] },
    disabled: { if: false, steps: [{ run: "make check" }] },
  } })]);
  expect(ci).toMatchObject({ partial: false, commands: [{ script: "test" }] });
});

test("a queued whole-box check drains the pool before later small checks", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pool-"));
  try {
    const order: string[] = [];
    const reserve = (label: string, full: boolean, ms: number) =>
      withWorkers(home, { workers: 1, budget: 2 }, tryKernelLock, Date.now() + 2000, () => false, async () => {
        order.push(label);
        await Bun.sleep(ms);
      }, full);
    await Promise.all([reserve("first", false, 70), reserve("large", true, 20), reserve("later", false, 5)]);
    expect(order).toEqual(["first", "large", "later"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("adjacent numbered shards share workers only within the same suite", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const names = ["test:unit:1", "test:unit:2", "test:e2e:1", "test:e2e:2", "test:e2e:3"];
    const scripts = Object.fromEntries(names.map(name => [name, "vitest run"]));
    const base = tree({ "package.json": JSON.stringify({ scripts }) }).tree;
    writeFileSync(join(work, "package.json"), "{}");
    const waves: string[][] = [];
    await agentChecks({ run, realHome: home, git: { key, base }, limits: { budget: 6 },
      checks: names.map(script => ({ kind: "test", script, timeoutMs: 5000 })),
      reserve: async (_, __, launch) => { waves.push([]); await launch(); },
      runIn: async (_, c) => {
        waves.at(-1)!.push(c.script + "=" + c.workers);
        return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 1, tail: "" };
      } });
    expect(waves).toEqual([["test:unit:1=3", "test:unit:2=3"], ["test:e2e:1=2", "test:e2e:2=2", "test:e2e:3=2"]]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("unit quotas bound workers and reservations without shrinking the shared pool", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const scripts = { "test:unit": "vitest run unit", "test:e2e": "playwright test", test: "vitest run && eslint ." };
    const base = tree({ "package.json": JSON.stringify({ scripts }) }).tree;
    writeFileSync(join(work, "package.json"), "{}");
    copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
    copyFileSync(join(import.meta.dir, "../lib/run-caps.ts"), join(run, "run-caps.ts"));
    const slot = (i: number) => tryKernelLock(join(home, "fleet/check-slots", String(i)));
    const other = slot(0);
    if (other.status !== "held") throw new Error("cannot simulate another run");
    try {
      const execute = async (cpuQuota: string, memoryMax: string, workers?: number) => {
        const launches: [string, number][] = [];
        const checks = Object.keys(scripts).map(script => ({ kind: "test" as const, script, timeoutMs: 5000 }));
        const deadline = Date.now() + 2000;
        await postRunChecks({ run, work, realHome: home, os: "linux", audit: false }, ["bwrap", "--chdir", work],
          { git: { key, base }, unit: true, caps: { cpuQuota, memoryMax }, limits: { budget: 14, workers }, checks },
          () => Date.now() >= deadline, () => {}, cmd => {
            let held = 0;
            for (let i = 1; i < 14; i++) {
              const probe = slot(i);
              if (probe.status === "held") probe.release();
              else if (probe.status === "busy") held++;
            }
            launches.push([cmd.at(-1)!, held]);
            return { status: 0, timedOut: false, started: true, out: "" };
          });
        return launches;
      };
      expect(await execute("400%", "16G")).toEqual([
        ["vitest --maxWorkers=4 run unit", 4], ["playwright test --workers=4", 4], ["vitest --maxWorkers=4 run && eslint .", 4],
      ]);
      expect(await execute("625%", "4608M", 12)).toEqual([
        ["vitest --maxWorkers=2 run unit", 2], ["playwright test --workers=2", 2], ["vitest --maxWorkers=2 run && eslint .", 2],
      ]);
      expect((await execute("400%", "16G", 1)).at(-1)).toEqual(["vitest --maxWorkers=1 run && eslint .", 4]);
    } finally { other.release(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the box splits the budget between simultaneous shards and uses one slot for eslint and tsc", async () => {
  const home = mkdtempSync(join(import.meta.dir, ".pin-"));
  try {
    const { key, run, work, tree } = pinnedRepo(home);
    const scripts = { lint: "eslint .", build: "tsc --noEmit", "test:a": "jest a", "test:b": "vitest run b", "test:c": "playwright test c" };
    const workflow = JSON.stringify({ on: { push: { branches: ["trunk"] } }, jobs: {
      ci: { steps: Object.keys(scripts).map(script => ({ run: "npm run " + script })) },
    } });
    const base = tree({ "package.json": JSON.stringify({ scripts }),
      ".github": tree({ workflows: tree({ "ci.yml": workflow }) }) }).tree;
    writeFileSync(join(work, "package.json"), "{}");
    copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
    copyFileSync(join(import.meta.dir, "../lib/run-caps.ts"), join(run, "run-caps.ts"));
    const execute = async (budget: number, workers?: number, repoBudget?: number, cpuQuota?: string) => {
      let active = 0, peak = 0;
      const launches: [string, number][] = [], events: string[] = [];
      await postRunChecks({ run, work, realHome: home, os: "linux", audit: false }, ["bwrap", "--chdir", work],
        { git: { key, base, defaultBranch: "trunk" }, limits: { budget, workers, repoBudget },
          checks: Object.keys(scripts).map(script => ({ kind: script === "lint" || script === "build" ? script : "test", script, timeoutMs: 5000 })),
          ...(cpuQuota && { unit: true, caps: { cpuQuota, memoryMax: "16G" } }) },
        () => false, e => events.push(JSON.stringify(e)), async cmd => {
          let held = 0;
          for (let i = 0; i < budget; i++) {
            const slot = tryKernelLock(join(home, "fleet/check-slots", String(i)));
            if (slot.status === "held") slot.release();
            else if (slot.status === "busy") held++;
          }
          launches.push([cmd.at(-1)!, held]);
          peak = Math.max(peak, ++active);
          await Bun.sleep(10);
          active--;
          return { status: cmd.at(-1)!.endsWith(" b") ? 7 : 0, timedOut: false, started: true, out: "" };
        });
      const results = fleetChecks(events.slice(-1), undefined, [], true)!;
      expect(results.map(c => c.outcome)).toEqual(["pass", "pass", "pass", "fail", "pass"]);
      expect(checksStatus(results)).toBe("fail");
      return { launches, peak };
    };
    expect(await execute(8)).toEqual({ peak: 3, launches: [
      ["eslint .", 1], ["tsc --noEmit", 1], ["jest --maxWorkers=2 a", 6],
      ["vitest --maxWorkers=2 run b", 6], ["playwright test --workers=2 c", 6],
    ] });
    expect((await execute(8, 1)).launches.slice(2)).toEqual([
      ["jest --maxWorkers=1 a", 3], ["vitest --maxWorkers=1 run b", 3], ["playwright test --workers=1 c", 3],
    ]);
    expect(await execute(8, undefined, 2)).toEqual({ peak: 2, launches: [
      ["eslint .", 1], ["tsc --noEmit", 1], ["jest --maxWorkers=1 a", 2],
      ["vitest --maxWorkers=1 run b", 2], ["playwright test --workers=2 c", 2],
    ] });
    expect(await execute(14, 10, 8, "275%")).toEqual({ peak: 2, launches: [
      ["eslint .", 1], ["tsc --noEmit", 1], ["jest --maxWorkers=1 a", 2],
      ["vitest --maxWorkers=1 run b", 2], ["playwright test --workers=2 c", 2],
    ] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

async function syncedWarnings(workflow?: string, checks: object[] = [
  { kind: "test", script: "test:unit", package: "apps/shop" },
  { kind: "lint", script: "lint", package: "apps/shop" },
], apps: Record<string, { name: string; scripts: Record<string, string> }> = {
  shop: { name: "@fruit/shop", scripts: {
    test: "bun run test:unit && bun run test:api", "test:unit": "jest unit", "test:api": "jest api", lint: "eslint .",
  } },
}) {
  const home = mkdtempSync(join(import.meta.dir, ".drift-"));
  const previous = process.env.FLEET_REPOS;
  try {
    const file = process.env.FLEET_REPOS = join(home, "repos.json");
    writeFileSync(file, JSON.stringify({ repos: [origin], checks: { [origin]: checks } }));
    const { key } = repoPrerequisites(file)[0]!;
    const { tree, git } = pinnedRepo(home, key);
    const base = tree({
      "package.json": JSON.stringify({ workspaces: ["apps/*"], scripts: { verify: "bun run scripts/verify.ts" } }),
      apps: tree(Object.fromEntries(Object.entries(apps).map(([dir, pkg]) => [dir, tree({ "package.json": JSON.stringify(pkg) })]))),
      ...(workflow && { ".github": tree({ workflows: tree({ "ci.yml": workflow }) }) }),
    }).tree;
    const identity = "Fixture <fixture@example.invalid> 1000000000 +0000";
    const pin = git(["hash-object", "-t", "commit", "-w", "--stdin"], `tree ${base}\nauthor ${identity}\ncommitter ${identity}\n\nfixture\n`);
    git(["update-ref", "refs/fleet/synced", pin]);
    const machine = { name: "box", ssh: "box", os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
    const state = await checkMachine(machine, { deep: false, host: () => null, transport: (_, command) =>
      command.includes("bun --no-env-file -e") ? { argv: ["/bin/sh", "-c", command], env: { HOME: home, PATH: process.env.PATH! } }
        : { argv: ["/usr/bin/printf", "os=Linux\npiece.sqlite3=3.45.1\n"] } });
    expect(state.reachable).toBe(true);
    const warnings = state.workflowDrift ?? [];
    for (const warning of warnings) expect(machineLine(state)).toContain("CI drift: " + warning);
    return { label: key + "@" + pin.slice(0, 10), warnings };
  } finally {
    if (previous === undefined) delete process.env.FLEET_REPOS;
    else process.env.FLEET_REPOS = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

test("fleet check lists an uncovered CI matrix task at the synced commit", async () => {
  const { warnings, label } = await syncedWarnings(`on: pull_request
jobs:
  suite:
    strategy:
      matrix: {suite: [test:unit, test:api]}
    steps:
      - run: node scripts/run-tasks.mjs \${{ matrix.suite }} --filter=@fruit/shop
      - run: bun --cwd apps/shop run lint
`);
  expect(warnings).toEqual([label + " apps/shop CI runs test:api, uncovered by Fleet"]);
});

test("fleet check lists a configured check absent from CI", async () => {
  const { warnings, label } = await syncedWarnings("on: push\njobs: {verify: {steps: [{run: 'pnpm --filter @fruit/shop run test:unit'}]}}");
  expect(warnings).toEqual([label + " apps/shop Fleet runs lint, absent from CI"]);
});

test("fleet check skips task drift for a synced repo without CI", async () => {
  expect((await syncedWarnings()).warnings).toEqual([]);
});

test("a root runner with only exclusions credits tasks in the remaining workspaces", async () => {
  const scripts = { test: "jest", typecheck: "tsc --noEmit", lint: "eslint ." };
  const workflow = `on: pull_request
jobs:
  verify:
    steps:
      - run: npx ${taskRunner.command} run typecheck test lint bundle --filter='!//' --filter='!@fruit/api' --filter='!./apps/docs'
      - run: bun --cwd apps/api run test
      - run: bun --cwd apps/docs run bundle
`;
  const bundle = { kind: "build", script: "bundle", package: "apps/docs", timeoutMs: 60_000 } as const;
  const { warnings } = await syncedWarnings(workflow, [
    ...Object.keys(scripts).map(script => ({ kind: script, script, package: "apps/shop" })),
    { kind: "test", script: "test", package: "apps/api" },
    bundle,
  ], {
    shop: { name: "@fruit/shop", scripts },
    api: { name: "@fruit/api", scripts },
    docs: { name: "@fruit/docs", scripts: { ...scripts, bundle: "bun build index.ts" } },
  });
  expect(warnings).toEqual([]);
  const ci = workflowReader(taskRunner, scriptName, posix, [bundle])([workflow]);
  expect(ci.partial).toBe(false);
  expect(ci.forPackage(".", "root").checks).toEqual([]);
  expect(ci.forPackage("apps/shop", "@fruit/shop", scripts).checks.map(c => c.script)).toEqual(["typecheck", "test", "lint"]);
  expect(ci.forPackage("apps/api", "@fruit/api").checks.map(c => c.script)).toEqual(["test"]);
  expect(ci.forPackage("apps/docs", "@fruit/docs").checks.map(c => c.script)).toEqual(["bundle"]);
});

test("a partially read workflow warns once and still reports known uncovered CI tasks", async () => {
  const workflow = `on: push
jobs:
  verify:
    steps:
      - run: ./scripts/verify.sh
      - run: bun --cwd apps/shop run test:api
`;
  const { warnings, label } = await syncedWarnings(workflow);
  expect(warnings).toEqual([label + " workflow partially read", label + " apps/shop CI runs test:api, uncovered by Fleet"]);
  const covered = await syncedWarnings(workflow, [{ kind: "test", script: "test:api", package: "apps/shop" }]);
  expect(covered.warnings).toEqual([covered.label + " workflow partially read"]);
});

test("fleet check follows env-prefixed script calls in Fleet and CI", async () => {
  const { warnings } = await syncedWarnings(`on: push
jobs:
  verify:
    steps:
      - run: bun --cwd apps/api run test:server
      - run: bun --cwd apps/api run test:server:d1
`, [{ kind: "test", script: "test:server", package: "apps/api" },
    { kind: "test", script: "test:server:d2", package: "apps/api" }], {
    api: { name: "@fruit/api", scripts: {
      "test:server": "SOME_FLAG=1 npm run test:server:d1 && MODE='test local' DEBUG=1 npm run test:server:d2",
      "test:server:d1": "jest d1", "test:server:d2": "jest d2",
    } },
  });
  expect(warnings).toEqual([]);
});

test("fleet check compares gated roots and direct commands without listing the replaced package check", async () => {
  const { label, warnings } = await syncedWarnings(`on: push
jobs:
  verify:
    steps:
      - run: bun run verify
      - working-directory: apps/shop
        run: |
          jest unit
          python -m pytest suite/tests/ -q
`, [
    { kind: "lint", script: "verify", scope: "root", when: ["apps/shop"], caches: [{ name: "build", env: ["BUILD_STORE"] }] },
    { kind: "lint", script: "lint" },
    { kind: "test", script: "test:unit" },
  ]);
  expect(warnings).toEqual([label + " apps/shop CI runs python -m pytest suite/tests/ -q, uncovered by Fleet"]);
});

test("fleet check credits scripts already run by the configured package command", async () => {
  const { warnings, label } = await syncedWarnings(`on: pull_request
jobs:
  shop:
    defaults: {run: {working-directory: apps/shop}}
    steps:
      - run: bun run test
      - run: bun run test:api
      - run: bun run lint
`, [{ kind: "test", script: "test" }]);
  expect(warnings).toEqual([label + " apps/shop CI runs lint, uncovered by Fleet"]);
});

test("CI drift credits a filtered Turbo check to its package and still notices missing tasks", async () => {
  const command = turboStep("test:unit", "@fruit/shop", ".turbo", 2);
  const { warnings, label } = await syncedWarnings(`on: push\njobs: {verify: {steps: [{run: "${command}"}]}}`,
    [{ package: "apps/shop", script: "test:unit", kind: "test", turbo: true, caches: [{ name: "tasks" }] },
      { package: "apps/shop", script: "lint", kind: "lint" }]);
  expect(warnings).toEqual([label + " apps/shop Fleet runs lint, absent from CI"]);
});
