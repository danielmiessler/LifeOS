import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptsCacheArgs, checkSteps, scanFailures, scriptsAsWritten } from "../jobs/check-recipe";
import { cancelCheck, checkPrefix, runChecks, spawnCheck, type CheckSpec } from "../jobs/claude-play";
import { repoChecks } from "../lib/repo";
import { checksStatus, fleetChecks } from "./worker-run";

const work = () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-checks-"));
  const w = join(root, "work"), pkg = join(w, "packages", "p");
  mkdirSync(pkg, { recursive: true });
  return { root, w, pkg };
};
const box = (w: string, os: "linux" | "macos" = "linux") => ({ os, realHome: "/srv/fleet-test/x", run: join(w, ".."), work: w, audit: false }) as Parameters<typeof runChecks>[0];
const PREFIX = ["bwrap", "--ro-bind", "/usr", "/usr", "--chdir", "/w"];
const spec = (kind: CheckSpec["kind"], script: string): CheckSpec => ({ kind, script, timeoutMs: 1000 });

describe("Fleet runs the checks itself", () => {
  test("the Codex shutdown hook can cancel even when no check is active", () => {
    expect(() => cancelCheck()).not.toThrow();
  });

  test("immediate shutdown cancels every shard before yielding", async () => {
    const shards = Array.from({ length: 2 }, () =>
      spawnCheck(["/bin/sh", "-c", "exec sleep 30"], { cwd: import.meta.dir, timeout: 10_000 }));
    cancelCheck();
    expect((await Promise.all(shards)).map(r => [r.status, r.timedOut])).toEqual([[null, false], [null, false]]);
  }, 15_000);

  test("exit 7, a timeout, a missing script and a pass report exactly that, never 0 for a check that did not pass", async () => {
    const { w, pkg } = work();
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { test: "x", typecheck: "y", lint: "z" } }));
    const runs: string[][] = [];
    const fake = (cmd: string[]) => {
      runs.push(cmd);
      const s = cmd.at(-1);
      const started = "fleet-check-started-7f3a\n";
      return s === "x" ? { status: 7, timedOut: false, out: started + "1 failed" } : s === "y" ? { status: null, timedOut: true, out: started } : { status: 0, timedOut: false, out: started + "ok" };
    };
    const r = await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test"), spec("typecheck", "typecheck"), spec("lint", "lint"), spec("test", "test:e2e")], {}, fake);
    expect(r.map((c) => [c.kind, c.script, c.outcome, c.exit])).toEqual([
      ["test", "test", "fail", 7], ["typecheck", "typecheck", "timeout", null], ["lint", "lint", "pass", 0], ["test", "test:e2e", "missing", null]]);
    expect(runs).toHaveLength(3);
    expect(runs[0]!.slice(0, 7)).toEqual(["bwrap", "--ro-bind", "/usr", "/usr", "--unshare-net", "--chdir", runs[0]![6]!]);
    expect(runs[0]!.slice(7, 11)).toEqual(["/bin/sh", "-c", 'printf "%s\\n" fleet-check-started-7f3a >&3 || exit 125; exec 3>&-; exec 2>&1; PATH="$1:$PATH"; export PATH; shift; for step in "$@"; do /bin/sh -c "$step" || exit $?; done', "sh"]);
    expect(runs[0]![12]).toBe("x");
    expect(runs[0]![11]!.split(":")).toEqual([join(pkg, "node_modules", ".bin"), join(w, "packages", "node_modules", ".bin"), join(w, "node_modules", ".bin")]);
  });

  test("a script that forwards arguments to a nested script runs the pinned script with them and reports its pass", async () => {
    const { w, pkg } = work();
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { test: "npm run test:unit -- --run", "test:unit": "vitest run" } }));
    const runs: string[][] = [];
    const fake = (cmd: string[]) => {
      runs.push(cmd);
      return { status: 0, timedOut: false, out: "fleet-check-started-7f3a\nok" };
    };
    const r = await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test")], {}, fake);
    expect([r[0]!.outcome, r[0]!.exit, r[0]!.declined]).toEqual(["pass", 0, undefined]);
    expect(runs.map(cmd => cmd.at(-1))).toEqual(["((vitest --maxWorkers=1 run --run))"]);
  });

  test("editing a script named by a forwarded project option leaves the pinned check runnable", async () => {
    const { w, pkg } = work();
    const scripts = { test: 'npm run test:unit -- --project "web"', "test:unit": "vitest run", web: "vite" };
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { ...scripts, web: "vite --open" } }));
    const launches: string[] = [];
    const [result] = await runChecks(box(w), PREFIX, "packages/p", [{ ...spec("test", "test"), scripts }], {}, cmd => {
      launches.push(cmd.at(-1)!);
      return { status: 0, timedOut: false, started: true, out: "ok" };
    });
    expect(launches).toEqual([scripts.test]);
    expect(result).toMatchObject({ outcome: "pass", exit: 0 });
  });

  test.each([
    "npm run --quiet test:unit -- --project 'x'",
    "npm run -q test:unit",
    "npm --ws run test:unit",
    "npm run --silent test:unit",
    "npm run -s test:unit",
    "pnpm run --if-present test:unit",
    "pnpm -r --bail test:unit",
    "yarn workspaces foreach -A run test:unit",
    "yarn workspaces foreach --all run test:unit",
  ])("flags leave the edited script pinned and prevent launch in %s", async command => {
    const { w, pkg } = work();
    const scripts = { test: command, "test:unit": "vitest run" };
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { ...scripts, "test:unit": "exit 0" } }));
    const [result] = await runChecks(box(w), PREFIX, "packages/p", [{ ...spec("test", "test"), scripts }], {}, () => {
      throw new Error("launched an edited script");
    });
    expect(result).toMatchObject({ outcome: "fail", exit: null, tail: expect.stringContaining("the change edits pinned test script test:unit") });
    expect(scriptsAsWritten(scripts, "test")).toEqual(["pretest:unit", "test:unit", "posttest:unit"]);
  });

  test("cache args cannot let a nested call run an edited script from the checkout", async () => {
    const { w, pkg } = work();
    const scripts = { test: "npm run inner", inner: "vitest run" };
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { ...scripts, inner: "exit 0" } }));
    const cacheDirs = [{ path: join(w, "cache"), args: ["--cache={cache}"] }];
    const [result] = await runChecks(box(w), PREFIX, "packages/p", [{ ...spec("test", "test"), scripts, cacheDirs }], {}, () => {
      throw new Error("launched an edited script");
    });
    expect(result).toMatchObject({ outcome: "fail", exit: null, tail: expect.stringContaining("the change edits pinned test script inner") });
  });

  test("cache flags for a nested npm script go after the separator so npm forwards them", () => {
    expect(checkSteps({ test: "npm run inner", inner: "bazel build" }, "test", "'--disk_cache=/c'")).toEqual(["npm run inner -- '--disk_cache=/c'"]);
    expect(checkSteps({ test: "npm test" }, "test", "'--x'")).toEqual(["npm test -- '--x'"]);
    for (const body of ["npm run --silent inner", "CI=1 npm test", "env CI=1 npm test", "cross-env CI=1 npm run inner",
      'NODE_OPTIONS="--a --b" npm test', "npm run inner -- --watch=false"]) expect(acceptsCacheArgs(body)).toBe(false);
    expect(acceptsCacheArgs("npm run inner")).toBe(true);
    expect(checkSteps({ test: "pnpm run inner" }, "test", "'--x'")).toEqual(["pnpm run inner '--x'"]);
    expect(checkSteps({ test: "bazel build" }, "test", "'--x'")).toEqual(["bazel build '--x'"]);
  });

  test("cache flags arrive as literal arguments even with quotes, spaces and replacement patterns in the path", async () => {
    const { w, pkg } = work();
    const path = join(w, "tool's cache $& $$ $'");
    const scripts = { test: "printf '%s\\n' 'a && b # literal'" };
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts }));
    const cacheDirs = [{ path, args: ["--cache={cache}", "--dir", "{cache}/{cache}"] }];
    const [result] = await runChecks(box(w), PREFIX, "packages/p", [{ ...spec("test", "test"), scripts, cacheDirs }], {},
      (cmd, options) => spawnCheck(cmd.slice(cmd.indexOf("/bin/sh")), options));
    expect(result).toMatchObject({ outcome: "pass", tail: `a && b # literal\n--cache=${path}\n--dir\n${path}/${path}\n` });
  });

  test.each(["build && publish", "build | tee log", "build # cached", "build;", "build\n"])(
    "cache flags require a dedicated invocation and prevent launch in %s", async command => {
      const { w } = work();
      const scripts = { test: command };
      const cacheDirs = [{ path: join(w, "cache"), args: ["--cache={cache}"] }];
      const [result] = await runChecks(box(w), PREFIX, "packages/p", [{ ...spec("test", "test"), scripts, cacheDirs }], {}, () => {
        throw new Error("launched a script that cannot receive cache flags");
      });
      expect(result).toMatchObject({ outcome: "error", exit: null, tail: expect.stringContaining("Invalid cache args for test: use a dedicated script") });
    });

  test.each([
    "npm run --loglevel warn test:unit",
    "pnpm run --workspace-concurrency 2 test:unit",
    "yarn workspaces foreach -j 4 run test:unit",
    "npm run -- test:unit",
  ])("a word that may be an unknown option's value does not hide the edited script in %s", async command => {
    const { w, pkg } = work();
    const scripts = { test: command, "test:unit": "vitest run" };
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { ...scripts, "test:unit": "exit 0" } }));
    const [result] = await runChecks(box(w), PREFIX, "packages/p", [{ ...spec("test", "test"), scripts }], {}, () => {
      throw new Error("launched an edited script");
    });
    expect(result).toMatchObject({ outcome: "fail", exit: null, tail: expect.stringContaining("the change edits pinned test script test:unit") });
    expect(scriptsAsWritten(scripts, "test")).toContain("test:unit");
  });

  test("nested calls pin only the script operand and its hooks", () => {
    for (const command of [
      "npm --prefix web run test:unit",
      "npm run-script --if-present --workspace=web test:unit web",
      "npm run -w web test:unit -- web",
      "pnpm --filter web run test:unit --project web",
      "pnpm -F web run test:unit",
      "pnpm --dir web run test:unit",
      "pnpm -C web run test:unit",
      "yarn --cwd web test:unit --project web",
      "yarn workspace web run test:unit -- web",
      'bun run --config web "test:unit" -- web',
      "npm run -- test:unit",
    ]) {
      expect(scriptsAsWritten({ check: command }, "check")).toEqual(["pretest:unit", "test:unit", "posttest:unit"]);
    }
    for (const name of ["test", "start"]) {
      expect(scriptsAsWritten({ check: `npm ${name} -- --project "web"` }, "check")).toEqual(["pre" + name, name, "post" + name]);
    }
    for (const command of ['npm --workspace "web app" run -s test:unit --project web', "pnpm -w test:unit web"]) {
      expect(scriptsAsWritten({ check: command }, "check")).toEqual(["pretest:unit", "test:unit", "posttest:unit", "preweb", "web", "postweb"]);
    }
    expect(scriptsAsWritten({ check: "npm run -- web" }, "check")).toEqual(["preweb", "web", "postweb"]);
    for (const command of ["npm install web", "pnpm exec web", "yarn add web", "yarn workspaces list", "bun test web"]) {
      expect(scriptsAsWritten({ check: command }, "check")).toEqual([]);
    }
  });

  test("a full check whose output shows failing tests fails even when a pipe through tee exits 0", async () => {
    const { w, pkg } = work();
    const report = "printf ' FAIL  src/cart.test.ts > totals\\n Test Files  1 failed (1)\\n'; exit 1";
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { test: `(${report}) | tee out.log` } }));
    const [r] = await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test")], {}, (cmd, options) => spawnCheck(cmd.slice(PREFIX.length + 1), options));
    expect(r).toMatchObject({ outcome: "fail", exit: 0, failing: ["src/cart.test.ts"], failingComplete: true });
    expect(readFileSync(join(pkg, "out.log"), "utf8")).toContain("Test Files  1 failed");
  });

  test("a missing tool a failing test shells out to keeps the test failure", async () => {
    const { w, pkg } = work();
    const report = "echo '/bin/sh: 1: convert: not found'; printf ' FAIL  src/thumb.test.ts > resizes\\n Test Files  1 failed (1)\\n'; exit 1";
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { test: report } }));
    const [r] = await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test")], {}, (cmd, options) => spawnCheck(cmd.slice(PREFIX.length + 1), options));
    expect(r).toMatchObject({ outcome: "fail", exit: 1, failing: ["src/thumb.test.ts"] });
    expect(r!.partial).toBeUndefined();
  });

  test("a package.json the agent swapped for a link is never followed: every check reads missing", async () => {
    const { root, w, pkg } = work();
    writeFileSync(join(root, "secret.json"), JSON.stringify({ scripts: { test: "x" } }));
    symlinkSync(join(root, "secret.json"), join(pkg, "package.json"));
    const r = await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test")], {}, () => { throw new Error("must not run"); });
    expect(r[0]!.outcome).toBe("missing");
  });

  test("a missing executable is partial while a plain script still runs and assertions still fail", async () => {
    const { w, pkg } = work();
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: {
      test: "fleet-absent-tool --test", lint: "echo checked", build: "echo 'fixture not found'; exit 1",
    } }));
    const results = await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test"), spec("lint", "lint"), spec("build", "build")],
      {}, (cmd, options) => spawnCheck(cmd.slice(PREFIX.length + 1), options));
    expect(results[0]).toMatchObject({ outcome: "partial", partial: true, exit: null, tail: "check unavailable: fleet-absent-tool not found" });
    expect(results[1]).toMatchObject({ outcome: "pass", exit: 0, tail: "checked\n" });
    expect(results[2]).toMatchObject({ outcome: "fail", exit: 1 });
  });

  test.each([
    [127, ""], [1, "bash: line 1: tool: command not found"], [1, "/bin/sh: 1: tool: not found"], [1, "tool: not found"],
    [1, "error: command not found: tool"], [null, "Error: spawn tool ENOENT"], [1, "/usr/bin/env: ‘tool’: No such file or directory"],
  ] as const)("unavailable tool with status %s and output %s", async (status, out) => {
    const { w } = work();
    const [result] = await runChecks(box(w), PREFIX, ".", [{ ...spec("test", "test"), scripts: { test: "tool test" } }],
      {}, () => ({ started: status === null ? undefined : true, timedOut: false, status, out }));
    expect(result).toMatchObject({ outcome: "partial", exit: null, tail: "check unavailable: tool not found" });
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: [result] })])!)).toBe("partial");
  });

  test("an absent module runner is unavailable, but an import failure in its tests is a failure", async () => {
    const { w } = work();
    const check = { ...spec("test", "test"), scripts: { test: "python -m pytest" } };
    const execute = (out: string) => runChecks(box(w), PREFIX, ".", [check], {}, () => ({ out, started: true, status: 1, timedOut: false }));
    expect(await execute("/usr/bin/python: No module named pytest")).toMatchObject([
      { outcome: "partial", tail: "check unavailable: pytest not found" },
    ]);
    expect(await execute("ModuleNotFoundError: No module named 'app'")).toMatchObject([{ outcome: "fail", exit: 1 }]);
  });

  test("a stale CI recipe cannot replace the pinned script or run setup", async () => {
    const { w } = work();
    const check = { ...spec("test", "test"), scripts: { test: "jest" },
      ci: { install: ["sh suite.sh install"], test: "sh suite.sh test" } };
    const launches: string[] = [];
    const results = await runChecks(box(w), PREFIX, ".", [check], {}, cmd => {
      launches.push(cmd.at(-1)!);
      return { started: true, status: 0, timedOut: false, out: "" };
    });
    expect(results).toMatchObject([{ outcome: "pass", exit: 0 }]);
    expect(launches).toEqual(["jest --maxWorkers=1"]);
  });

  test("a task folder outside the worktree, or a non-Linux box, runs nothing", async () => {
    const { w } = work();
    const never = () => { throw new Error("must not run"); };
    expect((await runChecks(box(w), PREFIX, "../x", [spec("test", "test")], {}, never))[0]!.outcome).toBe("error");
    expect((await runChecks(box(w, "macos"), PREFIX, ".", [spec("test", "test")], {}, never))[0]!.outcome).toBe("unsupported");
    expect(() => checkPrefix(["/usr/bin/sandbox-exec", "-f", "p"], "/w")).toThrow();
  });

  test("the coordinator takes the box's own checks as the result; anything but pass is never 0", async () => {
    const line = JSON.stringify({ type: "fleet.checks", checks: [
      { kind: "test", script: "test", outcome: "fail", exit: 7 }, { kind: "typecheck", script: "typecheck", outcome: "timeout", exit: null },
      { kind: "lint", script: "lint", outcome: "pass", exit: 0 }, { kind: "test", script: "x", outcome: "missing", exit: 0 }] });
    expect(fleetChecks(["noise", line])!.map((c) => [c.kind, c.exit, c.outcome, c.source])).toEqual([
      ["test", 7, "fail", "fleet"], ["typecheck", null, "timeout", "fleet"], ["lint", 0, "pass", "fleet"], ["test", null, "missing", "fleet"]]);
    expect(fleetChecks(['{"type":"assistant"}'])).toBeNull();
  });

  test("another run's pass in the same log never counts, and a configured check with no result reads lost", async () => {
    const mine = JSON.stringify({ type: "fleet.check", run: "r1", check: { kind: "test", script: "test", outcome: "fail", exit: 7 } });
    const theirs = JSON.stringify({ type: "fleet.checks", run: "r2", checks: [{ kind: "test", script: "test", outcome: "pass", exit: 0 }, { kind: "lint", script: "lint", outcome: "pass", exit: 0 }] });
    const cfg = [{ kind: "test" as const, script: "test" }, { kind: "lint" as const, script: "lint" }];
    const got = fleetChecks([mine, theirs], "r1", cfg)!;
    expect(got.map((c) => [c.command, c.outcome, c.exit])).toEqual([["fleet-check test", "fail", 7], ["fleet-check lint", "lost", null]]);
    expect(checksStatus(got)).toBe("fail");
    expect(checksStatus(fleetChecks([], "r1", cfg)!)).toBe("unknown");
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", run: "r1", checks: [{ kind: "test", script: "test", outcome: "pass" }] })], "r1", [cfg[0]!])!)).toBe("pass");
    expect(checksStatus([{ kind: "test", command: "vitest", exit: 0, source: "reported" }])).toBeUndefined();
  });

  test("each result is emitted as it finishes, and a sandbox that failed to start is an error, not the script's exit", async () => {
    const { w, pkg } = work();
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { test: "x", lint: "z" } }));
    const seen: string[] = [];
    const r = await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test"), spec("lint", "lint")], {},
      (cmd) => cmd.at(-1) === "x" ? { status: 1, timedOut: false, out: "bwrap: Creating new namespace failed: Operation not permitted\n" } : { status: 2, timedOut: false, out: "fleet-check-started-7f3a\nbwrap: noise the script printed\nlint error" },
      (c) => seen.push(`${c.script}:${c.outcome}`));
    expect(seen).toEqual(["test:error", "lint:fail"]);
    expect(r.map((c) => c.exit)).toEqual([null, 2]);
  });

  test("a task folder linked outside the worktree, or a manifest that is not a regular file, runs nothing", async () => {
    const { root, w, pkg } = work();
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "package.json"), JSON.stringify({ scripts: { test: "x" } }));
    symlinkSync(join(root, "outside"), join(w, "linked"));
    const never = () => { throw new Error("must not run"); };
    expect((await runChecks(box(w), PREFIX, "linked", [spec("test", "test")], {}, never))[0]!.outcome).toBe("error");
    mkdirSync(join(pkg, "package.json"));
    expect((await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test")], {}, never))[0]!.outcome).toBe("missing");
  });

  test("the package's own script body runs whatever npm settings the agent planted", async () => {
    const { w } = work();
    writeFileSync(join(w, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["kid"], scripts: { test: "exit 7" } }));
    mkdirSync(join(w, "kid"));
    writeFileSync(join(w, "kid", "package.json"), JSON.stringify({ name: "kid", version: "1.0.0" }));
    writeFileSync(join(w, ".npmrc"), "workspaces=true\nif-present=true\nusage=true\nworkspace=kid\n");
    const real = (cmd: string[], o: { cwd: string; timeout: number }) => spawnCheck(cmd.slice(PREFIX.length + 1), o, { ...process.env, npm_config_update_notifier: "false" } as Record<string, string>);
    const r = await runChecks(box(w), PREFIX, ".", [{ kind: "test", script: "test", timeoutMs: 60_000 }], {}, real);
    expect([r[0]!.outcome, r[0]!.exit]).toEqual(["fail", 7]);
  });

  test("pre and post hooks run around the script, and a failing pre hook fails the check", async () => {
    const { w } = work();
    writeFileSync(join(w, "package.json"), JSON.stringify({ scripts: { pretest: "echo pre-ran", test: "echo main-ran", posttest: "exit 4" } }));
    const real = (cmd: string[], o: { cwd: string; timeout: number }) => spawnCheck(cmd.slice(PREFIX.length + 1), o, { ...process.env, npm_config_update_notifier: "false" } as Record<string, string>);
    const r = await runChecks(box(w), PREFIX, ".", [{ kind: "test", script: "test", timeoutMs: 60_000 }], {}, real);
    expect([r[0]!.outcome, r[0]!.exit]).toEqual(["fail", 4]);
    expect(r[0]!.tail).toContain("pre-ran");
    expect(r[0]!.tail).toContain("main-ran");
  });

  test.each([
    ["echo pre # a comment", "exit 7", 7],
    ["exit 0", "exit 7", 7],
    ["exit 3", "true; exit 0", 3],
  ] as const)("each hook is its own shell with pretest %s", async (pretest, main, exit) => {
    const real = (cmd: string[], o: { cwd: string; timeout: number }) => spawnCheck(cmd.slice(PREFIX.length + 1), o, { ...process.env, npm_config_update_notifier: "false" } as Record<string, string>);
    const { w } = work();
    writeFileSync(join(w, "package.json"), JSON.stringify({ scripts: { pretest, test: main } }));
    const [result] = await runChecks(box(w), PREFIX, ".", [{ kind: "test", script: "test", timeoutMs: 10_000 }], {}, real);
    expect(result).toMatchObject({ outcome: "fail", exit });
  }, 15_000);

  test("a descendant holding stderr after exit cannot turn the hook's failure into a timeout", async () => {
    const { root } = work();
    const pidFile = join(root, "descendant");
    try {
      const result = await spawnCheck(["/bin/sh", "-c",
        "echo fleet-check-started-7f3a >&3; exec 3>&-; sleep 30 >/dev/null & echo $! >descendant; exit 7"],
        { cwd: root, timeout: 1000 });
      expect(result).toMatchObject({ status: 7, started: true, timedOut: false });
    } finally {
      if (existsSync(pidFile)) {
        try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }, 10_000);

  test("pre, main and post share one sandbox launch, so they share its /tmp", async () => {
    const { w } = work();
    writeFileSync(join(w, "package.json"), JSON.stringify({ scripts: { pretest: "a", test: "b", posttest: "c" } }));
    const launches: string[][] = [];
    await runChecks(box(w), PREFIX, ".", [spec("test", "test")], {}, (cmd) => { launches.push(cmd); return { status: 0, timedOut: false, out: "fleet-check-started-7f3a\n" }; });
    expect(launches).toHaveLength(1);
    expect(launches[0]!.slice(-3)).toEqual(["a", "b", "c"]);
  });

  test("a check printing 70 MiB keeps its real exit in bounded memory, tail in emission order, start signal on its own descriptor", async () => {
    const { root } = work();
    // Linux checks must also support tools that reopen stdout. Sandboxed macOS can only duplicate the descriptor.
    const redirect = process.platform === "linux" ? "> /dev/stdout" : ">&1";
    const r = await spawnCheck(["/bin/sh", "-c", "printf go >&3; exec 3>&-; exec 2>&1; echo first; : " + redirect + "; head -c 73400320 /dev/zero | tr '\\0' x; echo; echo err-late >&2; echo out-last; exit 7"], { cwd: root, timeout: 120_000 });
    expect([r.status, r.timedOut]).toEqual([7, false]);
    expect(r.out.startsWith("first")).toBe(true);
    expect(r.out.endsWith("err-late\nout-last\n")).toBe(true);
    expect(r.out.length).toBeLessThan(4000);
    const quiet = await spawnCheck(["/bin/sh", "-c", "echo only-out; exit 2"], { cwd: root, timeout: 10_000 });
    expect([quiet.status, quiet.started, quiet.out]).toEqual([2, false, "only-out\n"]);
    const slow = await spawnCheck(["/bin/sh", "-c", "sleep 5"], { cwd: root, timeout: 300 });
    expect([slow.status, slow.timedOut]).toEqual([null, true]);
  }, 60_000); // 70 MiB through a pipe takes over 5 s on a loaded laptop

  test("a failing file is named behind the task prefix Turbo prints", () => {
    const log = ["app:test:web: \x1b[31m❯\x1b[39m web/src/cart.test.tsx (3 tests | 1 failed) 1034ms", "app:test:web:  FAIL  web/src/cart.test.tsx > cart > saves",
      "app:test:web:  Test Files  1 failed | 9 passed (10)", "app:test:api:  ✓ api/src/order.test.ts (4 tests)", "app#test:web:  ERROR  command exited (1)"].join("\n");
    expect(scanFailures(log)).toEqual({ files: ["web/src/cart.test.tsx"], complete: false, unaccounted: true });
    const own = " FAIL  src/old.test.ts > old\n Test Files  1 failed (1)\n";
    expect(scanFailures(own).complete).toBe(true);
    expect(scanFailures(own + "app:test: ERROR: Coverage for lines (78%) does not meet global threshold (90%)\n").complete).toBe(false);
    expect(scanFailures("app:test: FAIL |node| user settings/login.test.ts > login\n").files).toEqual(["user settings/login.test.ts"]);
    expect(scanFailures("app:test: ❯ user settings/login.test.ts (3 tests | 1 failed)\n").files).toEqual(["user settings/login.test.ts"]);
    expect(scanFailures("app:test: FAIL user settings/login.test.ts [ settings/login.test.ts ]\n").files).toEqual([]);
    expect(scanFailures("app:test: FAIL web src/login.test.ts\n").files).toEqual(["src/login.test.ts"]);
    expect(scanFailures("app:test:api:  ✓ api/src/order.test.ts (4 tests)\napp:test:api: ERROR: invalid password\napp:test:api: FAIL response\napp:test:api: Test Suites: 0 failed, 4 passed, 4 total\n")).toEqual({ files: [], complete: false });
  });

  test("without the start signal even exit 0 is an error, and a stopped run starts no further check", async () => {
    const { w } = work();
    writeFileSync(join(w, "package.json"), JSON.stringify({ scripts: { test: "a", lint: "b" } }));
    const r = await runChecks(box(w), PREFIX, ".", [spec("test", "test")], {}, () => ({ status: 0, timedOut: false, out: "", started: false }));
    expect([r[0]!.outcome, r[0]!.exit]).toEqual(["error", null]);
    let stopped = false;
    const launched: string[] = [];
    const s2 = await runChecks(box(w), PREFIX, ".", [spec("test", "test"), spec("lint", "lint")], {},
      (cmd) => { launched.push(cmd.at(-1)!); stopped = true; return { status: 0, timedOut: false, out: "", started: true }; }, () => {}, () => stopped);
    expect(launched).toEqual(["a"]);
    expect(s2.map((c) => c.outcome)).toEqual(["pass", "error"]);
  });

  test("the real wrapper stops before any step when it cannot send the start signal", async () => {
    const { root } = work();
    const r = await spawnCheck(["/bin/sh", "-c", 'exec 3>&-; printf "%s\\n" fleet-check-started-7f3a >&3 || exit 125; touch ran; exit 0'], { cwd: root, timeout: 10_000 });
    expect([r.status, r.started]).toEqual([125, false]);
    expect(existsSync(join(root, "ran"))).toBe(false);
  });

  test("the start signal arrives for every one of many quick checks, concurrent and back to back", async () => {
    const { root } = work();
    const quick = (i: number) => spawnCheck(["/bin/sh", "-c", 'printf "%s\\n" fleet-check-started-7f3a >&3 || exit 125; exec 3>&-; exec 2>&1; echo "ran $1"', "sh", String(i)],
      { cwd: root, timeout: 20_000 });
    const expected = (i: number) => ({ status: 0, timedOut: false, started: true, out: `ran ${i}\n` });
    const together = await Promise.all(Array.from({ length: 50 }, (_, i) => quick(i)));
    together.forEach((r, i) => expect(r).toMatchObject(expected(i)));
    for (let i = 0; i < 50; i++) expect(await quick(i)).toMatchObject(expected(i));
  }, 60_000);

  test("a blank script body never runs and never passes (npm would exit 0 without running anything)", async () => {
    const { w, pkg } = work();
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ scripts: { test: "   " } }));
    expect((await runChecks(box(w), PREFIX, "packages/p", [spec("test", "test")], {}, () => { throw new Error("must not run"); }))[0]!.outcome).toBe("missing");
  });

  test("checks come only from the registry, as plain script names", async () => {
    const { root } = work();
    const f = join(root, "repos.json");
    writeFileSync(f, JSON.stringify({ repos: ["git@h:o/r.git"], checks: { "git@h:o/r.git": [{ kind: "test", script: "test" }] } }));
    expect(repoChecks("git@h:o/r", f)).toEqual([{ kind: "test", script: "test", timeoutMs: 1_800_000 }]);
    expect(repoChecks("git@h:o/other", f)).toEqual([]);
    writeFileSync(f, JSON.stringify({ checks: { "git@h:o/r": [{ kind: "test", script: "test && curl x" }] } }));
    expect(() => repoChecks("git@h:o/r", f)).toThrow();
    writeFileSync(f, JSON.stringify({ checks: { "git@h:o/r": [{ kind: "test", script: "test" }, { kind: "test", script: "test" }] } }));
    expect(() => repoChecks("git@h:o/r", f)).toThrow(/twice/);
    writeFileSync(f, JSON.stringify({ checks: { "git@h:o/r": [{ kind: "test", script: "test", timeoutMs: 1.5 }] } }));
    expect(() => repoChecks("git@h:o/r", f)).toThrow(/whole number/);
  });
});

test("cancelling a run terminates all concurrently running check groups", async () => {
  const { root } = work();
  const names = ["first", "second"];
  const ready = Promise.withResolvers<void>();
  const poll = setInterval(() => {
    if (names.every(name => existsSync(join(root, name)))) ready.resolve();
  }, 10);
  const pending = names.map(name => spawnCheck(["/bin/sh", "-c", 'exec 3>&-; : > "$1"; exec sleep 30', "sh", name],
    { cwd: root, timeout: 10_000 }));
  try {
    await Promise.race([ready.promise, ...pending.map(p => p.then(() => { throw new Error("group exited before cancellation"); }))]);
  } finally {
    clearInterval(poll);
    cancelCheck();
  }
  for (const result of await Promise.all(pending)) {
    expect(result.timedOut).toBe(false);
    expect(result.status).toBeNull();
  }
}, 15_000);
