import { workflowReader } from "../lib/ci-drift";
import taskRunner from "../jobs/task-runner.json";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { runChecks, type CheckResult, type CheckSpec } from "../jobs/claude-play";
import { scriptName } from "../jobs/check-recipe";
import { agentChecks, changeOwns, changedPackages, scopedChecks } from "../jobs/check-scope";
import { repoChecks } from "../lib/repo";
import { checksStatus, fleetChecks } from "./worker-run";

const workflowChecks = workflowReader(taskRunner, scriptName, posix);

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const PREFIX = ["bwrap", "--ro-bind", "/usr", "/usr", "--chdir", "/w"];
const STARTED = "fleet-check-started-7f3a\n";
const spec = (kind: CheckSpec["kind"], script: string, extra: Partial<CheckSpec> = {}): CheckSpec => ({ kind, script, timeoutMs: 60_000, ...extra });

// The org/project shape: turbo at the root, each app and package with its own scripts.
function monorepo(workspaces: unknown = ["apps/*", "packages/*"]) {
  const root = mkdtempSync(join(tmpdir(), "fleet-scope-"));
  roots.push(root);
  const w = join(root, "work");
  const pkg = (dir: string, manifest: object) => { mkdirSync(join(w, dir), { recursive: true }); writeFileSync(join(w, dir, "package.json"), JSON.stringify(manifest)); };
  pkg(".", { private: true, ...(workspaces === null ? {} : { workspaces }), scripts: { test: "turbo run test", typecheck: "turbo run typecheck" } });
  pkg("apps/app-a", { scripts: { test: "vitest run app-a", typecheck: "tsc -p app-a" } });
  pkg("apps/app-a/test/fixtures/pkg", { scripts: { test: "fixture" } });
  pkg("apps/app-e", { scripts: { test: "vitest run app-e", typecheck: "tsc -p app-e" } });
  pkg("apps/legacy", { scripts: { test: "legacy" } });
  pkg("packages/ui", { scripts: { test: "vitest run ui" } });
  mkdirSync(join(w, "apps", "removed"), { recursive: true });
  mkdirSync(join(w, "tools"), { recursive: true });
  return { w, box: { os: "linux", realHome: "/srv/fleet-test/x", run: root, work: w, audit: false } as Parameters<typeof runChecks>[0] };
}

const CHANGED = ["apps/app-a/src/a.ts", "apps/app-a/test/fixtures/pkg/index.js", "packages/ui/button.tsx", "README.md", "package-lock.json", "tools/x.ts", "apps/removed/gone.ts"];

describe("checks judge the packages the change touches", () => {
  test("a changed file belongs to the workspace holding it; root files, fixtures and removed packages add none", () => {
    const { w } = monorepo();
    expect(changedPackages(w, CHANGED)).toEqual(["apps/app-a", "packages/ui"]);
    expect(changedPackages(w, [])).toEqual([]);
    expect(changedPackages(w, ["README.md"])).toEqual([]);
    expect(changedPackages(monorepo({ packages: ["./apps/*/", "!apps/legacy"] }).w, ["apps/legacy/a.ts", "apps/app-a/a.ts", "packages/ui/a.ts"])).toEqual(["apps/app-a"]);
    // A repo with no workspaces is one package: its root.
    expect(changedPackages(monorepo(null).w, ["apps/app-a/a.ts"])).toEqual(["."]);
  });

  test("each check runs in each touched package with that package's own script, never the root's turbo, and reads its worst result", async () => {
    const { w, box } = monorepo();
    const launches: [string, string][] = [];
    const fake = (cmd: string[]) => {
      launches.push([cmd[cmd.indexOf("--chdir") + 1]!, cmd.at(-1)!]);
      return { status: cmd.at(-1) === "vitest --maxWorkers=1 run app-a" ? 1 : 0, timedOut: false, out: STARTED + cmd.at(-1) };
    };
    const emitted: CheckResult[] = [];
    const r = await scopedChecks([spec("test", "test"), spec("typecheck", "typecheck")], CHANGED, changedPackages(w, CHANGED),
      async (dir, c) => (await runChecks(box, PREFIX, dir, [c], {}, fake))[0]!, (c) => emitted.push(c));
    expect(launches).toEqual([[join(w, "apps/app-a"), "vitest --maxWorkers=1 run app-a"], [join(w, "packages/ui"), "vitest --maxWorkers=1 run ui"], [join(w, "apps/app-a"), "tsc -p app-a"]]);
    expect(r.map((c) => [c.script, c.outcome, c.exit])).toEqual([["test", "fail", 1], ["typecheck", "missing", null]]);
    expect(r[0]!.packages!.map((p) => [p.dir, p.outcome])).toEqual([["apps/app-a", "fail"], ["packages/ui", "pass"]]);
    expect(r[1]!.packages!.map((p) => [p.dir, p.outcome])).toEqual([["apps/app-a", "pass"], ["packages/ui", "missing"]]);
    expect(r[0]!.tail).toContain("apps/app-a");
    expect(emitted).toEqual(r);
    // The coordinator reads one result per configured check, so a package's fail is never hidden by another's pass.
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: r })])!)).toBe("fail");
  });

  test("a configured check missing in one touched workspace makes the aggregate unknown", async () => {
    const { w, box } = monorepo();
    const checks = [spec("test", "test"), spec("typecheck", "typecheck")];
    const lines: string[] = [];
    await scopedChecks(checks, CHANGED, changedPackages(w, CHANGED),
      async (dir, c) => (await runChecks(box, PREFIX, dir, [c], {}, () => ({ status: 0, timedOut: false, out: STARTED })))[0]!,
      check => lines.push(JSON.stringify({ type: "fleet.check", run: "run", check })));
    const result = fleetChecks(lines, "run", checks)!;
    expect(checksStatus(result)).toBe("unknown");
    expect(result.map(c => c.outcome)).toEqual(["pass", "missing"]);
  });

  test("unavailable checks survive aggregation without masking real failures", async () => {
    const results = async (status: number) => {
      const { box } = monorepo();
      return scopedChecks([spec("test", "test")], CHANGED, ["apps/app-a", "packages/ui"], async (dir, c) =>
        (await runChecks(box, PREFIX, dir, [c], {}, () => ({
          started: true, status: dir === "apps/app-a" ? 127 : status, timedOut: false, out: "",
        })))[0]!);
    };
    const partial = await results(0);
    expect(partial[0]).toMatchObject({ outcome: "partial", partial: true, exit: null });
    expect(partial[0]!.tail).toContain("check unavailable: vitest not found");
    const status = (checks: CheckResult[]) => checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks })],
      undefined, [spec("test", "test")]));
    expect(status(partial)).toBe("partial");
    expect(status(await results(1))).toBe("fail");
  });

  test("a run with no changed files reports every check as skipped: no changes, and runs nothing", async () => {
    const never = async (): Promise<CheckResult> => { throw new Error("must not run"); };
    const r = await scopedChecks([spec("test", "test"), spec("typecheck", "typecheck"), spec("lint", "lint", { scope: "root" })], [], [], never);
    expect(r.map((c) => [c.script, c.outcome, c.tail, c.exit])).toEqual([
      ["test", "skipped", "no changes", null], ["typecheck", "skipped", "no changes", null], ["lint", "skipped", "no changes", null]]);
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: r })])!)).not.toBe("fail");
    const rootOnly = await scopedChecks([spec("test", "test")], ["README.md"], [], never);
    expect([rootOnly[0]!.outcome, rootOnly[0]!.tail]).toEqual(["skipped", "no workspace package changed"]);
  });

  test("a check the config names at the root runs once at the repo root", async () => {
    const f = join(monorepo().w, "..", "repos.json");
    writeFileSync(f, JSON.stringify({ checks: { "git@h:o/project": [{ kind: "test", script: "test" }, { kind: "lint", script: "lint:all", scope: "root" }] } }));
    const checks = repoChecks("git@h:o/project", f);
    expect(checks).toEqual([{ kind: "test", script: "test", timeoutMs: 1_800_000 }, { kind: "lint", script: "lint:all", timeoutMs: 1_800_000, scope: "root" }]);
    writeFileSync(f, JSON.stringify({ checks: { "git@h:o/project": [{ kind: "test", script: "test", scope: "everywhere" }] } }));
    expect(() => repoChecks("git@h:o/project", f)).toThrow(/scope/);
    const dirs: string[] = [];
    const ok = async (dir: string, c: CheckSpec): Promise<CheckResult> => { dirs.push(`${c.script}@${dir}`); return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 1, tail: "" }; };
    await scopedChecks(checks, ["apps/app-a/a.ts", "packages/ui/b.ts"], ["apps/app-a", "packages/ui"], ok);
    expect(dirs).toEqual(["test@apps/app-a", "test@packages/ui", "lint:all@."]);
  });

  test("only execution time reduces the next package's timeout", async () => {
    const budgets: number[] = [];
    await scopedChecks([spec("test", "test", { timeoutMs: 50 })], ["a/x", "b/x"], ["a", "b"], async (_dir, c) => {
      budgets.push(c.timeoutMs);
      await Bun.sleep(60);
      return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 12, tail: "" };
    });
    expect(budgets).toEqual([50, 38]);
  });

  test("one check's timeout covers all its packages, so the coordinator's check budget still holds", async () => {
    const budgets: number[] = [];
    const slow = async (_dir: string, c: CheckSpec): Promise<CheckResult> => {
      budgets.push(c.timeoutMs);
      await Bun.sleep(80);
      return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 80, tail: "" };
    };
    const r = await scopedChecks([spec("test", "test", { timeoutMs: 50 })], ["a/x", "b/x"], ["a", "b"], slow);
    expect(budgets).toEqual([50]);
    expect(r[0]!.outcome).toBe("timeout");
    expect(r[0]!.tail).toEndWith("ran out of time: b");
    expect(r[0]!.packages!.map((p) => [p.dir, p.outcome])).toEqual([["a", "pass"], ["b", "timeout"]]);
  });

  test("a test owns a change it reaches through an import written ./index.js that TypeScript resolves to index.ts or index.tsx", () => {
    for (const ext of [".ts", ".tsx"]) {
      const root = mkdtempSync(join(tmpdir(), "fleet-owns-"));
      roots.push(root);
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src/cart.test.ts"), 'import { cart } from "./index.js";\n');
      writeFileSync(join(root, "src/index" + ext), 'export { cart } from "./cart";\n');
      writeFileSync(join(root, "src/cart.ts"), "export const cart = 1;\n");
      expect(changeOwns(root, "src/cart.test.ts", "src/cart.test.ts", ["src/cart.ts"], [])).toBe(true);
      expect(changeOwns(root, "src/cart.test.ts", "src/cart.test.ts", ["src/other.ts"], [])).toBe(false);
      // An emitted .js file that exists is the one the import names.
      writeFileSync(join(root, "src/index.js"), "export const cart = 2;\n");
      expect(changeOwns(root, "src/cart.test.ts", "src/cart.test.ts", ["src/cart.ts"], [])).toBe(false);
    }
  });
});

// A bare repo holding the base tree, and a worktree holding it with the agent's edits.
function pinned(base: Record<string, string>, edits: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "fleet-split-"));
  roots.push(home);
  const key = "0123456789abcdef", bare = join(home, "fleet-repos", key + ".git"), run = join(home, "run");
  const git = (args: string[], input = "") => {
    const r = Bun.spawnSync(["git", "--git-dir=" + bare, ...args], { stdin: Buffer.from(input) });
    if (r.exitCode) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  mkdirSync(bare, { recursive: true });
  git(["init", "-q", "--bare"]);
  const tree = (files: Record<string, string>): string => {
    const dirs = new Map<string, Record<string, string>>(), rows: string[] = [];
    for (const [path, text] of Object.entries(files)) {
      const [head, ...rest] = path.split("/");
      if (rest.length) dirs.set(head!, { ...dirs.get(head!), [rest.join("/")]: text });
      else rows.push(`100644 blob ${git(["hash-object", "-w", "--stdin"], text)}\t${head}`);
    }
    for (const [name, sub] of dirs) rows.push(`040000 tree ${tree(sub)}\t${name}`);
    return git(["mktree"], rows.join("\n") + "\n");
  };
  for (const [path, text] of Object.entries({ ...base, ...edits })) {
    mkdirSync(dirname(join(run, "work", path)), { recursive: true });
    writeFileSync(join(run, "work", path), text);
  }
  return { run, home, git: { key, base: tree(base) } };
}

const SUITES = {
  test: "npm run test:server && npm run test:web",
  "test:server": "npm run test:server:a && npm run test:server:b",
  "test:server:a": "vitest run --dir server/a",
  "test:server:b": "vitest run --dir server/b",
  "test:smoke": "vitest run --dir smoke",
  "test:web": "npm run test:web:area:x && npm run test:web:area:y",
  "test:web:area:x": "vitest run --dir web/x",
  "test:web:area:y": "vitest run --dir web/y",
};
const SPLIT_CI = `on: pull_request
jobs:
  checks:
    strategy:
      matrix:
        include:
          - group: static
            tasks: typecheck,lint
          - group: server
            tasks: test:server:a,test:server:b
          - group: rest
            tasks: build,test:smoke
    steps:
      - uses: actions/checkout@v4
      - run: node scripts/run-tasks.mjs "\${{ matrix.tasks }}" --filter=shop
  web:
    strategy:
      matrix:
        area: [x, y]
    steps:
      - run: |
          node scripts/run-tasks.mjs \\
            test:web:area:\${{ matrix.area }} \\
            --filter=shop
`;

describe("CI evidence is advisory", () => {
  test("changing the pinned workflow leaves automatic and configured checks unchanged", async () => {
    const select = async (ci: string, checks: CheckSpec[]) => {
      const { run, home, git } = pinned({
        "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
        "apps/shop/package.json": JSON.stringify({ name: "shop", scripts: { ...SUITES, lint: "eslint ." } }),
        ".github/workflows/ci.yml": ci,
      }, { "apps/shop/change.ts": "export const ready = true;" });
      const calls: string[] = [];
      const results = await agentChecks({ run, realHome: home, git, checks, limits: { budget: 4 },
        runIn: async (dir, c) => {
          calls.push([dir, c.script, c.scripts?.[c.script], c.workers].join(" "));
          return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 1, tail: "" };
        } });
      return { calls, results };
    };
    const changed = "on: push\njobs: {suite: {steps: [{run: 'pnpm --filter shop run test:smoke'}]}}";
    for (const checks of [[], [spec("test", "test")]]) {
      const before = await select(SPLIT_CI, checks);
      expect(before.results.map(c => c.script)).toEqual(checks.length ? ["test"] : ["test", "lint"]);
      expect(await select(changed, checks)).toEqual(before);
    }
  });

  test("legacy ciSplit loads with a deprecation warning and cannot select scripts", () => {
    const f = join(monorepo().w, "..", "repos.json");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const ciSplit of [true, false]) {
        writeFileSync(f, JSON.stringify({ checks: { "git@h:o/project": [{ kind: "test", script: "test", ciSplit }] } }));
        expect(repoChecks("git@h:o/project", f)).toEqual([{ kind: "test", script: "test", timeoutMs: 1_800_000 }]);
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/ciSplit.*deprecated.*ignored/));
      }
    } finally { warn.mockRestore(); }
  });

  const tasks = (ci: ReturnType<typeof workflowChecks>, dir: string, name: string) =>
    ci.forPackage(dir, name).checks.map(c => c.script);

  test("each command on a CI line runs its scripts for the packages its own filters select", () => {
    const ci = workflowChecks(["on: pull_request\njobs:\n  test:\n    steps:\n" +
      "      - run: pnpm --filter shop run test:api && pnpm --filter admin run test:ui\n" +
      `      - run: bunx ${taskRunner.command} run test:unit --filter=shop --filter=admin --filter=!docs\n`]);
    expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:api", "test:unit"]);
    expect(tasks(ci, "apps/admin", "admin")).toEqual(["test:ui", "test:unit"]);
    expect(tasks(ci, "apps/docs", "docs")).toEqual([]);
  });

  const MATRIX = (matrix: string, run: string, extra = "") => `on: pull_request\njobs:\n  test:\n${extra}    strategy:\n      matrix:\n${matrix}` +
    `    steps:\n      - run: ${run}\n`;

  test("no script name comes from inside an unresolved expression", () => {
    for (const expression of ["${{ matrix.pkg == 'shop' && 'test:ui' || 'test:admin' }}", "${{ case(matrix.pkg == 'shop', 'test:ui', 'test:admin') }}"]) {
      const ci = workflowChecks([MATRIX("        pkg: [shop, admin]\n", `bunx ${taskRunner.command} run ${expression} --filter=\${{ matrix.pkg }}`)]);
      expect(tasks(ci, "apps/shop", "shop")).toEqual([]);
      expect(tasks(ci, "apps/admin", "admin")).toEqual([]);
    }
  });

  test("a quoted task list keeps its spaces and splits on its commas", () => {
    const ci = workflowChecks([MATRIX("        include:\n          - tasks: test:api, test:web\n          - tasks: test:docs\n",
      'node scripts/run-tasks.mjs "${{ matrix.tasks }}" --filter=shop')]);
    expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:api", "test:web", "test:docs"]);
  });

  test("a quoted filter and a quoted script call read like their unquoted forms", () => {
    const ci = workflowChecks([
      MATRIX("        pkg: [shop]\n", `bunx ${taskRunner.command} run test:unit --filter="\${{ matrix.pkg }}" --filter='admin'`),
      MATRIX("        suite: [test:e2e]\n", 'npm run "${{ matrix.suite }}"', "    defaults:\n      run:\n        working-directory: apps/shop\n"),
    ]);
    expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:unit", "test:e2e"]);
    expect(tasks(ci, "apps/admin", "admin")).toEqual(["test:unit"]);
  });

  test("words after a standalone -- are the runner's arguments, not scripts", () => {
    const ci = workflowChecks(["on: pull_request\njobs:\n  test:\n    steps:\n" +
      `      - run: bunx ${taskRunner.command} run test:ui --filter=shop -- --config "test.config.ts"\n`]);
    expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:ui"]);
  });

  test("configured parts retain their timeout names after long output", async () => {
    const names = ["test:server:a", "test:server:b", "test:smoke"];
    const { run, home, git } = pinned({ "package.json": JSON.stringify({ scripts: SUITES }), ".github/workflows/ci.yml": SPLIT_CI },
      { "change.ts": "export const ready = true;" });
    const reserved: number[] = [];
    const results = await agentChecks({ run, realHome: home, git, checks: names.map(s => spec("test", s)), limits: { budget: 4, workers: 1 },
      reserve: async (slots, _, start) => { reserved.push(slots); await start(); },
      runIn: async (_, c) => ({ kind: c.kind, script: c.script, outcome: c.script === "test:smoke" ? "fail" : "timeout",
        exit: null, ms: 1000, tail: "assertion output\n".repeat(100) }) });
    expect(reserved).toEqual([2, 1]);
    expect(results.map(r => r.outcome)).toEqual(["timeout", "timeout", "fail"]);
    for (const r of results.slice(0, 2)) {
      expect(r.tail.length).toBeLessThanOrEqual(1500);
      expect(r.tail).toEndWith(r.script + " ran out of time after 60s");
    }
  });

  const STEPS = (steps: string) => "on: pull_request\njobs:\n  test:\n    steps:\n" + steps;

  test("a script CI runs with its own environment, services or container leaves partial evidence", () => {
    const run = "    steps:\n      - run: pnpm --filter shop run test:db\n";
    for (const settings of ["    env:\n      INTEGRATION: 1\n", "    services:\n      db:\n        image: postgres:16\n", "    container: node:22\n"]) {
      const ci = workflowChecks([`on: pull_request\njobs:\n  test:\n${settings}${run}`]);
      expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:db"]);
      expect(ci.forPackage("apps/shop", "shop").partial).toBe(true);
    }
  });

  test("a script run after a cd on an earlier line leaves the package it moved to partial, not the root", () => {
    const ci = workflowChecks([STEPS("      - run: pnpm --filter shop run test:unit\n      - run: |\n          cd apps/shop\n          npm run test:e2e\n")]);
    expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:unit"]);
    expect(tasks(ci, ".", "project")).toEqual([]);
    expect(ci.forPackage("apps/shop", "shop").partial).toBe(true);
    expect(ci.forPackage("apps/admin", "admin").partial).toBe(false);
  });

  test("a job whose matrix axis holds objects is still read, and what it runs leaves partial evidence", () => {
    const ci = workflowChecks([STEPS("      - run: pnpm --filter shop run test:unit\n"),
      MATRIX("        target:\n          - pkg: shop\n            task: test:e2e\n", "pnpm --filter ${{ matrix.target.pkg }} run ${{ matrix.target.task }}")]);
    expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:unit"]);
    expect(ci.forPackage("apps/shop", "shop").partial).toBe(true);
  });

  test("a selector that may name other packages is never read as one package", () => {
    for (const selector of ["shop...", "...shop", '"./apps/*"']) {
      const ci = workflowChecks([STEPS(`      - run: pnpm --filter shop run test:unit\n      - run: pnpm --filter ${selector} run test:e2e\n`)]);
      expect(ci.commands.map(t => t.workspace)).toEqual(["shop"]);
      expect(ci.forPackage("apps/shop", "shop").partial).toBe(true);
    }
  });

  test("a shell comment is not read as part of the command before it", () => {
    const ci = workflowChecks([STEPS("      - run: |\n          pnpm --filter shop run test:unit\n          pnpm --filter shop run test:e2e # don't run in parallel\n")]);
    expect(tasks(ci, "apps/shop", "shop")).toEqual(["test:unit", "test:e2e"]);
    expect(ci.forPackage("apps/shop", "shop").partial).toBe(false);
  });

});
