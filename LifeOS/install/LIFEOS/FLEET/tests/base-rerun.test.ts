import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BASE_RERUN_MS, HEAD_RERUN_MS, agentChecks, baseCheckout, headCheckout, saveAgentPatch } from "../jobs/check-scope";
import { checkSteps, failureScan, fullSteps, narrowSteps, scanFailures, scanRan } from "../jobs/check-recipe";
import { basePrefix, postRunChecks, runChecks, spawnCheck, type CheckResult, type CheckSpec } from "../jobs/claude-play";
import { failedOutput, failingNamed, failingOnBase, flakyUnderLoad, fleetRan, headReruns } from "../lib/check-report";
import { checksStatus, fleetChecks } from "./worker-run";

const homes: string[] = [];
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const STARTED = "fleet-check-started-7f3a\n";
// Vitest's line for each file that passed, and the failure section of a Vitest run, as the box's `test` check printed it.
const passing = (files: string[]) => files.map(f => ` ✓ ${f} (4 tests) 812ms\n`).join("");
const vitest = (files: string[], also = 0, passed: string[] = []) => passing(passed) + [
  ...files.map(f => ` ❯ ${f} (3 tests | 1 failed) 5012ms`),
  ...files.map(f => ` FAIL  ${f} > upgrade > does not touch a sibling copy in the same directory\nError: Test timed out in 5000ms.`),
  ` Test Files  ${files.length + also} failed | 72 passed | 5 skipped (85)`,
  `      Tests  ${files.length + also} failed | 1392 passed | 88 skipped (1494)`,
].join("\n") + "\n";

// A bare repo holding one base tree, and a worktree holding that tree with the agent's edits. `tree` writes another.
function repo(base: Record<string, string>, edits: Record<string, string>) {
  const home = mkdtempSync(join(import.meta.dir, ".base-rerun-"));
  homes.push(home);
  const key = "0123456789abcdef", bare = join(home, "fleet-repos", key + ".git");
  const run = join(home, "run"), work = join(run, "work");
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
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  return { home, run, work, git: { key, base: tree(base) }, tree };
}

const TESTS = {
  "src/button.ts": "export const top = 0;\n",
  "src/button.test.ts": 'import { top } from "./button";\n',
  "src/panel.test.ts": 'import { panel } from "./panel";\n',
  "src/panel.ts": 'export { top as panel } from "./button.js";\n',
  "scripts/upgrade.test.ts": 'import { upgrade } from "./upgrade-lib";\nvi.mock("../src/unrelated");\n',
  "scripts/upgrade-lib.ts": "export const upgrade = 1;\n",
  "scripts/sync.test.ts": "",
};
const SCRIPTS = { test: "vitest run --config vitest.scripts.config.ts && npm run test:python", "test:python": "python3 -m pytest" };
const CSS_FIX = { "src/button.ts": "export const top = 4;\n" };
const spec = (extra: Partial<CheckSpec> = {}): CheckSpec => ({ kind: "test", script: "test", timeoutMs: 1_800_000, ...extra });
const failed = (failing: string[], complete = true): CheckResult =>
  ({ kind: "test", script: "test", outcome: "fail", exit: 1, ms: 1000, tail: vitest(failing), failing, ...(complete && { failingComplete: true }) });

describe("a failed check names its failing test files from the whole output", () => {
  test("Vitest and Jest FAIL lines are counted against the runner's failed-file summary", () => {
    expect(scanFailures(vitest(["scripts/upgrade.test.ts", "scripts/sync.test.ts"]))).toMatchObject({ files: ["scripts/upgrade.test.ts", "scripts/sync.test.ts"], complete: true });
    expect(scanFailures("FAIL src/cart.test.js (5.2 s)\nTest Suites: 1 failed, 4 passed, 5 total\n")).toEqual({ files: ["src/cart.test.js"], complete: true });
    expect(scanFailures(" FAIL  |server| src/a.test.ts > a\n Test Files  1 failed | 2 passed (3)\n")).toEqual({
      files: ["src/a.test.ts"], complete: true, identities: { "src/a.test.ts": { project: "server", tests: ["a"] } },
    });
  });

  test("a failure of the whole Vitest file names the file, in either project form", () => {
    const summary = " Test Files  1 failed | 3 passed (4)\n";
    expect(scanFailures(" ❯ src/a.test.ts (0 test)\n FAIL  src/a.test.ts [ src/a.test.ts ]\n" + summary)).toEqual({
      files: ["src/a.test.ts"], complete: true, identities: { "src/a.test.ts": { tests: ["src/a.test.ts"], suite: "" } },
    });
    expect(scanFailures(" FAIL  |node| src/a.test.ts [ src/a.test.ts ]\n" + summary)).toEqual({
      files: ["src/a.test.ts"], complete: true, identities: { "src/a.test.ts": { project: "node", tests: ["src/a.test.ts"], suite: "" } },
    });
    expect(scanFailures(" FAIL  src/a.test.ts [ src/b.test.ts ]\n" + summary).complete).toBe(false);
  });

  test("a Jest project's display name is kept as the project, not read into the path", () => {
    const summary = "Test Suites: 1 failed, 1 passed, 2 total\n";
    for (const header of ["FAIL node src/a.test.ts", " FAIL   node  src/a.test.ts (5.2 s)"])
      expect(scanFailures(header + "\n" + summary)).toEqual({
        files: ["src/a.test.ts"], complete: true, identities: { "src/a.test.ts": { project: "node", tests: [] } },
      });
    expect(scanRan("PASS node src/b.test.ts\nFAIL node src/a.test.ts\n" + summary)).toEqual(["src/b.test.ts", "src/a.test.ts"]);
  });

  test("a failure no named file accounts for leaves the list incomplete", () => {
    // The box's captured tail: eight files failed, one is named.
    expect(scanFailures(vitest(["scripts/upgrade.test.ts"], 7)).complete).toBe(false);
    expect(scanFailures(vitest(["a.test.ts"]) + "⎯⎯⎯ Unhandled Errors ⎯⎯⎯\n").complete).toBe(false);
    expect(scanFailures(vitest(["a.test.ts"]) + "===== 2 failed, 3 passed in 0.12s =====\n").complete).toBe(false);
    expect(scanFailures(" FAIL  /abs/a.test.ts > x\n Test Files  1 failed (1)\n").complete).toBe(false);
    expect(scanFailures("npm error code 1\n")).toEqual({ files: [], complete: false });
  });

  test("lines and characters split across chunks still read whole", () => {
    const text = Buffer.from("\x1b[31m ❯ a.test.ts (2 tests | 1 failed)\x1b[39m\n" + vitest(["a.test.ts"]));
    const scan = failureScan(), decoder = new TextDecoder();
    for (let i = 0; i < text.length; i += 3) scan.push(decoder.decode(text.subarray(i, i + 3), { stream: true }));
    expect(scan.result()).toMatchObject({ files: ["a.test.ts"], complete: true });
  });

  test("the output names each test file that ran, passed or failed, and a run that found no file names none", () => {
    expect(scanRan(passing(["src/a.test.ts"]) + " ✓ |server| src/b.test.ts (1 test) 3ms\n" + vitest(["src/c.test.ts"])))
      .toEqual(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"]);
    expect(scanRan("PASS src/cart.test.js (5.2 s)\nFAIL src/order.test.js\nTest Suites: 1 failed, 1 passed, 2 total\n")).toEqual(["src/cart.test.js", "src/order.test.js"]);
    expect(scanRan(" No test files found, exiting with code 0\n Test Files  1 passed (1)\n")).toEqual([]);
  });

  test("spawnCheck names files the bounded head and tail have already dropped", async () => {
    const noise = "x".repeat(200);
    const script = `for i in 1 2 3 4 5; do echo ${noise}; done; printf '%s\\n' ' FAIL  scripts/early.test.ts > a'; i=0; while [ $i -lt 100 ]; do echo ${noise}; i=$((i+1)); done; printf '%s\\n' ' Test Files  1 failed | 3 passed (4)'; exit 1`;
    const r = await spawnCheck(["/bin/sh", "-c", script], { cwd: import.meta.dir, timeout: 10_000 });
    expect(r.out).not.toContain("early.test.ts");
    expect(r.failing).toMatchObject({ files: ["scripts/early.test.ts"], complete: true, identities: { "scripts/early.test.ts": { tests: ["a"] } } });
    expect(r.ran).toEqual(["scripts/early.test.ts"]);
  });
});

describe("a base rerun runs only the failing test files", () => {
  test("a second invocation in a compound command cannot be dropped or mistaken for the first", () => {
    for (const branch of ["if [ -d web ]; then vitest run --project browser; fi", "if false; then :; else vitest run; fi",
      "for d in web; do vitest run; done", "(vitest run)", "{ vitest run; }", "case x in x) vitest run;; esac"]) {
      expect(narrowSteps({}, ["vitest run --project node && " + branch], ["a.test.ts"], 1)).toBeNull();
      const [step] = narrowSteps({}, [branch + " && node report.js"], ["a.test.ts"], 1)!;
      expect(step).toContain("run a.test.ts");
      expect(step).not.toContain("report.js");
      expect(Bun.spawnSync(["/bin/sh", "-n", "-c", step!]).exitCode).toBe(0);
    }
  });

  test("filters after options are replaced without losing option values", () => {
    const file = "src/checkout/a.test.ts";
    const [step] = narrowSteps({}, ["vitest run --config ui.ts src/checkout/ --project browser other/"], [file], 1)!;
    expect(step!.split(" ")).not.toContain("src/checkout/");
    expect(step).not.toContain("other/");
    expect(step).toContain("--config ui.ts --project browser");
    expect(step).toContain(file);
    const [jest] = narrowSteps({}, ["jest --ci --config 'ui config.js' src/checkout/"], [file], 1)!;
    expect(jest).toContain("--config 'ui config.js'");
    expect(jest!.split(" ")).not.toContain("src/checkout/");
    expect(jest).toContain("--runTestsByPath " + file);
    expect(narrowSteps({}, ["vitest run --unknown ui.ts src/checkout/"], [file], 1)).toBeNull();
  });

  test("common CI switches narrow, and an unknown flag that may take a value declines", () => {
    for (const [runner, flags] of [["jest", "--ci --forceExit"], ["jest", "--ci --detectOpenHandles"], ["jest", "--watchAll=false"],
      ["vitest run", "--bail=1"], ["vitest run", "--retry=2"], ["vitest", "--watch=false"], ["vitest run", "--unknown"]]) {
      const [step] = narrowSteps({}, [`${runner} src/ ${flags}`], ["a.test.ts"], 1)!;
      expect(step).toEndWith(" " + flags);
      expect(step!.split(" ")).not.toContain("src/");
    }
    for (const body of ["vitest run --unknown ui.ts", "vitest run --unknown=ui.ts", "vitest --watch", "jest --watchAll", "vitest run --bail"])
      expect(narrowSteps({}, [body], ["a.test.ts"], 1)).toBeNull();
  });

  test("a narrowed rerun turns coverage off, so a threshold cannot fail a run of one file", () => {
    for (const [body, off] of [["vitest run --coverage", "--coverage.enabled=false"], ["vitest run", "--coverage.enabled=false"],
      ["vitest run --coverage.enabled=true --coverage.thresholds.lines=90", "--coverage.enabled=false"],
      ["jest --coverage", "--coverage=false"], ["jest --collectCoverage=true", "--coverage=false"], ["jest", "--coverage=false"]] as const) {
      const [step] = narrowSteps({}, [body], ["a.test.ts"], 1)!;
      expect(step).toContain(" " + off);
      expect(step!.split(" ").filter(word => /coverage/i.test(word))).toEqual([off]);
    }
    expect(narrowSteps({}, ["jest --coverageThreshold '{}'"], ["a.test.ts"], 1)).toBeNull();
  });

  test("a quiet reporter is replaced with one that names successful files", () => {
    for (const [body, flag] of [["vitest run --reporter dot", "--reporter=default"], ["vitest run --reporter=dot", "--reporter=default"],
      ["jest --reporters=summary", "--reporters=default"]] as const) {
      const [step] = narrowSteps({}, [body], ["a.test.ts"], 1)!;
      expect(step).toContain(flag);
      expect(step).not.toMatch(/dot|summary/);
    }
    expect(scanRan("Test Files 1 passed (1)\nTests 2 passed (2)")).toEqual([]);
  });

  test("reported paths reach the runner as literal arguments", () => {
    const files = ["src/a test.tsx", "app/[id]/page.test.tsx", "app/(auth)/login/page.test.tsx", "src/é.test.ts", "src/a+b.test.ts"];
    expect(scanFailures(vitest(files)).files).toEqual(files);
    expect(scanFailures(" FAIL  app/(auth)/login/page.test.tsx > renders\n Test Files  1 failed (1)\n"))
      .toMatchObject({ files: ["app/(auth)/login/page.test.tsx"], complete: true });
    expect(narrowSteps({}, ["vitest run"], ["app/(auth)/login/page.test.tsx"], 1)![0]).toContain("'app/(auth)/login/page.test.tsx'");
    expect(scanRan(passing(files))).toEqual(files);
    for (const runner of ["vitest", "jest"]) {
      const [step] = narrowSteps({}, [runner], files, 1)!;
      const result = Bun.spawnSync(["/bin/sh", "-c", `${runner}() { printf '%s\\n' "$@"; }; ${step}`]);
      expect(result.stdout.toString().split("\n").filter(arg => files.includes(arg))).toEqual(files);
    }
    for (const file of ["/a.ts", "../a.ts", "-x.ts", "a;exit.ts", "x$(id).ts"])
      expect(narrowSteps({}, ["vitest run"], [file], 1)).toBeNull();
  });

  test("the comment in a nested setup step ends before the generated closing parenthesis", () => {
    const [step] = narrowSteps({ build: "node gen.js # setup" }, ["bun run build && vitest run"], ["a.test.ts"], 1)!;
    expect(Bun.spawnSync(["/bin/sh", "-n", "-c", step!]).exitCode).toBe(0);
  });

  test("package scripts are inlined only for an unambiguous Vitest or Jest call", () => {
    const scripts = { ...SCRIPTS, "test:all": "npm run test:web && npm test", "test:web": "vitest run src/", "pretest": "node gen.js" };
    expect(narrowSteps(scripts, [scripts["test:all"]], ["a.test.ts"], 1)).toBeNull();
    expect(narrowSteps(scripts, ["test -f x || npm test"], ["a.test.ts"], 1)).toEqual([
      "test -f x || ((node gen.js) && (vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false --config vitest.scripts.config.ts))"]);
    expect(narrowSteps({}, ["cross-env CI=1 jest --ci"], ["a.test.js"], 1)).toEqual(["cross-env CI=1 jest --maxWorkers=1 --runTestsByPath a.test.js --passWithNoTests --reporters=default --coverage=false --ci"]);
    expect(narrowSteps({}, ["vitest run src/", "python3 -m pytest", "vitest related a.ts"], ["a.test.ts"], 1)).toBeNull();
    expect(narrowSteps({}, ["vitest run"], ["a test.ts"], 1)![0]).toContain("'a test.ts'");
  });

  test("a narrowed rerun runs nothing after the test runner the full run failed in", () => {
    expect(narrowSteps(SCRIPTS, [SCRIPTS.test], ["scripts/upgrade.test.ts"], 2)).toEqual([
      "vitest --maxWorkers=2 run scripts/upgrade.test.ts --passWithNoTests --reporter=default --coverage.enabled=false --config vitest.scripts.config.ts"]);
    expect(narrowSteps({}, ["vitest run | tee out.log; jest --ci\nnode report.js"], ["a.test.ts"], 1)).toBeNull();
    expect(narrowSteps({}, ["vitest run | tee out.log && node check-results.js"], ["a.test.ts"], 1)).toEqual([
      "vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false | tee out.log"]);
  });

  test("a narrowed rerun still runs the build or setup before the test runner", () => {
    const scripts = { pretest: "node gen.js", test: "tsc -b && bun run build && vitest run && npm run test:python", build: "vite build", posttest: "node report.js",
      "test:python": "python3 -m unittest" };
    expect(narrowSteps(scripts, checkSteps(scripts, "test"), ["a.test.ts"], 1)).toEqual([
      "node gen.js", "tsc -b && ((vite build)) && vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false"]);
  });

  test("full checks keep nested hooks and trailing steps and run a missing or recursive nested script as written", () => {
    const scripts = { test: "npm run unit && bun test", preunit: "node setup.js", unit: "pnpm run suite", suite: "vitest run", postunit: "node report.js" };
    expect(fullSteps(scripts, "test", 2)).toEqual([
      "((node setup.js) && (((vitest --maxWorkers=2 run))) && (node report.js)) && bun test --max-concurrency=2",
    ]);
    expect(fullSteps({ ...scripts, suite: "npm run missing" }, "test", 2)).toEqual([
      "((node setup.js) && (((npm run missing))) && (node report.js)) && bun test --max-concurrency=2",
    ]);
    expect(fullSteps({ ...scripts, suite: "npm test" }, "test", 2)[0]).toContain("(pnpm run suite)");
  });

  test("full checks run script forms they cannot expand as written", () => {
    const scripts = { "test:unit": "vitest run", build: "tsc", lint: "eslint ." };
    const cases: [string, string][] = [
      ["npm run test:unit -- $ARGS", "npm run test:unit -- $ARGS"],
      ["npm run -s test:unit", "npm run -s test:unit"],
      ["cd web && npm test", "cd web && npm test"],
      ["npm run test --workspaces", "npm run test --workspaces"],
      ["pnpm lint && pnpm test:unit", "pnpm lint && pnpm test:unit"],
      ["yarn test:unit", "yarn test:unit"],
      ["npm run build && pnpm test:unit --run", "((tsc)) && pnpm test:unit --run"],
      ["cat <<EOF > out.txt\nnpm run build\nEOF\nvitest run", "cat <<EOF > out.txt\nnpm run build\nEOF\nvitest --maxWorkers=2 run"],
    ];
    for (const [test, full] of cases) expect(fullSteps({ ...scripts, test }, "test", 2)).toEqual([full]);
    expect(fullSteps({ ...scripts, test: "npm run build && cd web && npm run build" }, "test", 2)).toEqual(["((tsc)) && cd web && npm run build"]);
  });

  test("a nested npm call's forwarded arguments go to the pinned script itself, never to its hooks", () => {
    const scripts = { "test:unit": "vitest run", "pretest:unit": "tsc", build: "tsc" };
    expect(fullSteps({ ...scripts, test: "npm run test:unit -- --coverage" }, "test", 2)).toEqual(["((tsc) && (vitest --maxWorkers=2 run --coverage))"]);
    expect(fullSteps({ ...scripts, test: "npm run build && npm run test:unit -- --run" }, "test", 2))
      .toEqual(["((tsc)) && ((tsc) && (vitest --maxWorkers=2 run --run))"]);
  });

  test("a narrowed rerun does not expand a nested call made from another directory", () => {
    const scripts = { test: "cd web && npm test" };
    expect(narrowSteps(scripts, checkSteps(scripts, "test"), ["a.test.ts"], 1)).toBeNull();
  });

  test("a nested script is cut after its last narrowed runner, and so is every script that called it", () => {
    const scripts = { test: "npm run test:all && npm run test:e2e", "test:all": "npm run build && npm run test:unit && npm run test:python",
      "test:unit": "bun run test:web\nnode coverage.js", "test:web": "jest && node summary.js", "posttest:web": "node upload.js",
      build: "tsc", "test:e2e": "playwright test", "test:python": "python3 -m unittest" };
    expect(narrowSteps(scripts, checkSteps(scripts, "test"), ["a.test.ts"], 1)).toEqual([
      "((((tsc)) && ((((jest --maxWorkers=1 --runTestsByPath a.test.ts --passWithNoTests --reporters=default --coverage=false))))))"]);
  });

  test("an earlier nested runner also makes the failing invocation ambiguous", () => {
    const scripts = { test: "npm run unit && jest --ci", unit: "vitest run && node gen.js", postunit: "node seed.js" };
    expect(narrowSteps(scripts, checkSteps(scripts, "test"), ["a.test.ts"], 1)).toBeNull();
    scripts.unit = "node gen.js";
    expect(narrowSteps(scripts, checkSteps(scripts, "test"), ["a.test.ts"], 1)).toEqual([
      "((node gen.js) && (node seed.js)) && jest --maxWorkers=1 --runTestsByPath a.test.ts --passWithNoTests --reporters=default --coverage=false --ci"]);
  });

  test("a cut never splits an if, loop, case, group, substitution or quote, so the narrowed command still parses", () => {
    const cases: [string, string][] = [
      ["if [ -d src ]; then echo testing; vitest run; fi && npm run lint",
        "if [ -d src ]; then echo testing; vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false; fi"],
      ["for d in a b; do echo $d; vitest run; done && npm run lint",
        "for d in a b; do echo $d; vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false; done"],
      ["while true; do\n  echo x\n  jest --ci\n  break\ndone\nnode report.js",
        "while true; do\n  echo x\n  jest --maxWorkers=1 --runTestsByPath a.test.ts --passWithNoTests --reporters=default --coverage=false --ci\n  break\ndone"],
      ['case "$CI" in true) echo ci; vitest run;; esac; node report.js',
        'case "$CI" in true) echo ci; vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false;; esac'],
      ["(cd web && vitest run; node x.js) && node report.js", "(cd web && vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false; node x.js)"],
      ["x=$(echo; vitest run; echo done) && node report.js", "x=$(echo; vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false; echo done)"],
    ];
    expect(narrowSteps({}, ['echo "a; vitest run; b" && node report.js'], ["a.test.ts"], 1)).toBeNull();
    for (const [body, narrowed] of cases) {
      expect(narrowSteps({ lint: "eslint ." }, [body], ["a.test.ts"], 1)).toEqual([narrowed]);
      expect(Bun.spawnSync(["/bin/sh", "-n", "-c", narrowed]).exitCode).toBe(0);
    }
  });

  test("runChecks never runs a narrowed command that does not parse, and says why", async () => {
    const { work } = repo({ "package.json": "{}" }, {});
    const box = { os: "linux", realHome: "/srv/fleet-test/x", run: dirname(work), work, audit: false } as Parameters<typeof runChecks>[0];
    const ran: string[] = [];
    const fake = (cmd: string[]) => { ran.push(cmd.at(-1)!); return { status: 0, timedOut: false, started: true, out: passing(["a.test.ts"]) }; };
    const [r] = await runChecks(box, ["bwrap", "--chdir", work], ".", [spec({ scripts: { test: "if true; then echo x; vitest run" }, only: ["a.test.ts"] })], {}, fake);
    expect(ran).toEqual([]);
    expect(r).toMatchObject({ outcome: "error", declined: expect.stringMatching(/^the narrowed command is not valid shell: .+/) });
    expect(r!.ran).toBeUndefined();
  });

  test("runChecks runs the narrowed steps, or none when nothing could be narrowed", async () => {
    const { work } = repo({ "package.json": "{}" }, {});
    const box = { os: "linux", realHome: "/srv/fleet-test/x", run: dirname(work), work, audit: false } as Parameters<typeof runChecks>[0];
    const ran: string[] = [];
    const fake = (cmd: string[]) => { ran.push(cmd.at(-1)!); return { status: 1, timedOut: false, started: true, out: vitest(["a.test.ts"]) }; };
    const [r] = await runChecks(box, ["bwrap", "--chdir", work], ".", [spec({ scripts: SCRIPTS, only: ["a.test.ts"] })], {}, fake);
    expect(ran).toEqual(["vitest --maxWorkers=1 run a.test.ts --passWithNoTests --reporter=default --coverage.enabled=false --config vitest.scripts.config.ts"]);
    expect(r).toMatchObject({ outcome: "fail", failing: ["a.test.ts"], failingComplete: true, ran: ["a.test.ts"] });
    const [none] = await runChecks(box, ["bwrap", "--chdir", work], ".", [spec({ scripts: { test: "python3 -m pytest" }, only: ["a.test.ts"] })], {}, fake);
    expect(none).toMatchObject({ outcome: "error", declined: "no vitest or jest call could be narrowed to the failing files" });
    expect(ran).toHaveLength(1);
    const [full] = await runChecks(box, ["bwrap", "--chdir", work], ".", [spec({ scripts: SCRIPTS })], {}, fake);
    expect(ran.at(-1)).toBe("vitest --maxWorkers=1 run --config vitest.scripts.config.ts && ((python3 -m pytest))");
    expect(full!.ran).toBeUndefined();
  });

  test("the sandbox binds a clean checkout of the base in the worktree's place", () => {
    expect(basePrefix(["bwrap", "--ro-bind", "/usr", "/usr", "--bind", "/r/work", "/r/work", "--ro-bind", "/r/work/node_modules", "/r/work/node_modules", "--chdir", "/r/work"], "/r/work", "/r/base-1"))
      .toEqual(["bwrap", "--ro-bind", "/usr", "/usr", "--bind", "/r/base-1", "/r/work", "--ro-bind", "/r/work/node_modules", "/r/work/node_modules", "--chdir", "/r/work"]);
    expect(() => basePrefix(["bwrap", "--chdir", "/r/work"], "/r/work", "/r/base-1")).toThrow(/bind/);
  });

  test("the base checkout holds the base tree, not the agent's edits", async () => {
    const { run, home, git } = repo({ ...TESTS, "package.json": "{}" }, CSS_FIX);
    const root = await baseCheckout(run, home, git);
    expect(readFileSync(join(root, "src/button.ts"), "utf8")).toBe(TESTS["src/button.ts"]);
    expect(readFileSync(join(root, "scripts/upgrade.test.ts"), "utf8")).toBe(TESTS["scripts/upgrade.test.ts"]);
  });

  test("the head checkout holds the base tree with the agent's saved patch, and nothing the checks left in the worktree", async () => {
    const { run, home, work, git } = repo({ ...TESTS, "package.json": "{}" }, { ...CSS_FIX, "src/sticky.css": ".bar { position: sticky; }\n" });
    await saveAgentPatch(run, home, git);
    writeFileSync(join(work, "scripts/upgrade-lib.ts"), "export const upgrade = 2;\n");
    const root = await headCheckout(run, home, git);
    expect(readFileSync(join(root, "src/button.ts"), "utf8")).toBe(CSS_FIX["src/button.ts"]);
    expect(readFileSync(join(root, "src/sticky.css"), "utf8")).toBe(".bar { position: sticky; }\n");
    expect(readFileSync(join(root, "scripts/upgrade-lib.ts"), "utf8")).toBe(TESTS["scripts/upgrade-lib.ts"]);
    expect(root).toMatch(/\/head-[^/]+$/);
  });
});

describe("a PR repair's reply files are not part of its change", () => {
  const base = { "package.json": JSON.stringify({ workspaces: ["apps/*"] }), "README.md": "a\n",
    "apps/a/package.json": JSON.stringify({ name: "a", scripts: { test: "vitest run" } }), "apps/a/x.ts": "export const x = 1;\n",
    "apps/b/package.json": JSON.stringify({ name: "b", scripts: { test: "vitest run" } }) };
  const replies = { "thread-answers.json": "[]\n", "follow-ups.json": "[]\n" };
  const run = async (edits: Record<string, string>) => {
    const r = repo(base, edits), ran: string[] = [];
    const results = await agentChecks({ run: r.run, realHome: r.home, git: r.git, limits: { budget: 1 },
      checks: [spec(), spec({ script: "test:b", scope: "root", when: ["apps/b"] })],
      runIn: async dir => { ran.push(dir); return { kind: "test", script: "test", outcome: "pass", exit: 0, ms: 1, tail: "" }; } });
    return { ran, partial: results.some(c => c.partial) };
  };

  test("a code fix with replies runs the same checks as the code fix alone, and none is partial", async () => {
    const code = { "apps/a/x.ts": "export const x = 2;\n" };
    expect(await run(code)).toEqual({ ran: ["apps/a"], partial: false });
    expect(await run({ ...code, ...replies })).toEqual({ ran: ["apps/a"], partial: false });
  });

  test("a root file still counts, and a repair that only replies still runs its checks", async () => {
    const root = await run({ "apps/a/x.ts": "export const x = 2;\n", "README.md": "b\n", ...replies });
    expect(root).toEqual({ ran: ["apps/a", "."], partial: true });
    const only = await run(replies);
    expect(only.ran).toContain(".");
  });
});

describe("a failure the base has too does not fail the change", () => {
  // `base` fail alone on the base; `head` fail alone on the change, by default every file the full run failed.
  const checks = (o: { base?: string[]; head?: string[]; change?: CheckResult; files?: Record<string, string>; edits?: Record<string, string>; spec?: CheckSpec }) => {
    const { run, home, git } = repo({ ...TESTS, "package.json": JSON.stringify({ scripts: SCRIPTS }), ...o.files }, o.edits ?? CSS_FIX);
    const reruns: { root: string; dir: string; check: CheckSpec; upgrade: string }[] = [];
    const result = agentChecks({ run, realHome: home, git, checks: [o.spec ?? spec()], limits: { budget: 1 },
      runIn: async () => o.change ?? failed(["scripts/upgrade.test.ts"]),
      onBase: async (root, dir, check) => {
        reruns.push({ root, dir, check, upgrade: readFileSync(join(root, "scripts/upgrade.test.ts"), "utf8") });
        const head = readFileSync(join(root, "src/button.ts"), "utf8") !== TESTS["src/button.ts"];
        const failing = check.only!.filter(f => (head ? o.head ?? check.only : o.base)?.includes(f));
        return { ...failing.length ? { ...failed(failing), ms: 40 } : { kind: "test", script: "test", outcome: "pass", exit: 0, ms: 40, tail: "" }, ran: check.only };
      } });
    return { result, reruns, git };
  };

  test("files failing on the base as well pass the check, partially, and the rerun is recorded", async () => {
    const { result, reruns, git } = checks({ base: ["scripts/upgrade.test.ts"] });
    const [r] = await result;
    expect(r).toMatchObject({ outcome: "pass", partial: true, failing: ["scripts/upgrade.test.ts"], preexisting: ["scripts/upgrade.test.ts"],
      baseRerun: { commit: git.base.slice(0, 12), files: ["scripts/upgrade.test.ts"], outcome: "fail", failing: ["scripts/upgrade.test.ts"], ms: 40 }, ms: 1040 });
    expect(reruns.map(x => [x.dir, x.check.only, x.check.timeoutMs, x.upgrade])).toEqual([[".", ["scripts/upgrade.test.ts"], BASE_RERUN_MS, TESTS["scripts/upgrade.test.ts"]]]);
    expect(existsSync(reruns[0]!.root)).toBe(false);
  });

  test("files that pass alone on the base and fail alone on the change were broken by it, and the check still fails", async () => {
    const [r] = await checks({ base: [] }).result;
    expect(r).toMatchObject({ outcome: "fail", baseRerun: { outcome: "pass", failing: [] },
      headRerun: { files: ["scripts/upgrade.test.ts"], outcome: "fail", failing: ["scripts/upgrade.test.ts"], ms: 40 }, ms: 1080 });
    expect(r!.preexisting).toBeUndefined();
    expect(r!.flaky).toBeUndefined();
    const [some] = await checks({ base: ["scripts/upgrade.test.ts"], change: failed(["scripts/upgrade.test.ts", "scripts/sync.test.ts"]) }).result;
    expect(some).toMatchObject({ outcome: "fail", baseRerun: { failing: ["scripts/upgrade.test.ts"] } });
  });

  test("a test file the change touches, or one importing a touched module, is never waved through", async () => {
    for (const file of ["src/button.test.ts", "src/panel.test.ts"]) {
      const { result, reruns } = checks({ base: [file], change: failed([file]) });
      const [r] = await result;
      expect(r).toMatchObject({ outcome: "fail", baseRerun: { skipped: `the change touches ${file} or a module it imports` } });
      expect(reruns).toEqual([]);
    }
    const edited = checks({ base: ["scripts/upgrade.test.ts"], edits: { ...CSS_FIX, "scripts/upgrade.test.ts": "// skip\n" } });
    expect((await edited.result)[0]).toMatchObject({ outcome: "fail", baseRerun: { skipped: expect.stringContaining("scripts/upgrade.test.ts") } });
    const alias = checks({ base: ["scripts/upgrade.test.ts"], files: { "scripts/upgrade.test.ts": 'import "@/button";\n' } });
    expect((await alias.result)[0]).toMatchObject({ outcome: "fail", baseRerun: { skipped: expect.stringContaining("the change touches") } });
  });

  test("no rerun when the output does not name every failing file or the change touches dependencies", async () => {
    const partial = checks({ base: ["scripts/upgrade.test.ts"], change: failed(["scripts/upgrade.test.ts"], false) });
    expect((await partial.result)[0]).toMatchObject({ outcome: "fail", baseRerun: { skipped: "its output does not name every failing test file" } });
    const deps = checks({ base: ["scripts/upgrade.test.ts"], edits: { ...CSS_FIX, "package-lock.json": "{}" } });
    expect((await deps.result)[0]).toMatchObject({ outcome: "fail", baseRerun: { skipped: "the change touches dependency manifests" } });
    expect([...partial.reruns, ...deps.reruns]).toEqual([]);
  });

  test("concurrent failures of the same shard reserve only one rerun after checkout", async () => {
    const shard = spec({ script: "test:1" });
    const { run, home, git } = repo({ ...TESTS, "package.json": JSON.stringify({ scripts: { "test:1": "vitest run --shard=1/2" } }) }, CSS_FIX);
    const failure = { ...failed(["scripts/upgrade.test.ts"]), script: shard.script };
    let reruns = 0;
    const results = await agentChecks({ run, realHome: home, git, checks: [shard, shard], limits: { budget: 2 },
      runIn: async () => failure,
      onBase: async () => { reruns++; return failure; } });
    expect(reruns).toBe(1);
    expect(results.map(r => r.outcome).sort()).toEqual(["fail", "pass"]);
    expect(results.find(r => r.outcome === "fail")?.baseRerun).toEqual({ skipped: expect.stringContaining("already rerun") });
  });

  test("one rerun per check per build, within the check's own time", async () => {
    const two = { "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
      "apps/a/package.json": JSON.stringify({ name: "a", scripts: SCRIPTS }), "apps/b/package.json": JSON.stringify({ name: "b", scripts: SCRIPTS }),
      "apps/a/scripts/upgrade.test.ts": "", "apps/b/scripts/upgrade.test.ts": "" };
    const { run, home, git } = repo({ ...TESTS, ...two }, { "apps/a/x.ts": "1", "apps/b/x.ts": "1" });
    const reruns: string[] = [];
    const [r] = await agentChecks({ run, realHome: home, git, checks: [spec({ timeoutMs: 5000 })], limits: { budget: 1 },
      runIn: async () => failed(["scripts/upgrade.test.ts"]),
      onBase: async (_root, dir, check) => { reruns.push(`${dir} ${check.timeoutMs}`); return { ...failed(check.only!), ms: 40 }; } });
    expect(reruns).toEqual(["apps/a 4000"]);
    expect(r).toMatchObject({ outcome: "fail", preexisting: ["apps/a/scripts/upgrade.test.ts"],
      failing: ["apps/a/scripts/upgrade.test.ts", "apps/b/scripts/upgrade.test.ts"], baseRerun: { files: ["apps/a/scripts/upgrade.test.ts"] } });
    expect(r!.packages!.map(p => [p.dir, p.outcome])).toEqual([["apps/a", "pass"], ["apps/b", "fail"]]);
  });

  test("on the box: the base rerun runs in the same sandbox over the base checkout, and the record keeps it", async () => {
    const { run, home, work, git } = repo({ ...TESTS, "package.json": JSON.stringify({ scripts: SCRIPTS }) }, CSS_FIX);
    copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
    const execute = async (onBase: string) => {
      const launches: string[][] = [], events: { type?: string; checks?: CheckResult[] }[] = [];
      await postRunChecks({ run, work, realHome: home, os: "linux", audit: false }, ["bwrap", "--bind", work, work, "--chdir", work],
        { git, limits: { budget: 1 }, checks: [spec()] }, () => false, e => events.push(e), cmd => {
          launches.push(cmd);
          const base = cmd[1] === "--bind" && cmd[2] !== work;
          if (base) expect(readFileSync(join(cmd[2]!, "src/button.ts"), "utf8")).toBe(TESTS["src/button.ts"]);
          return { status: 1, timedOut: false, started: true, out: STARTED + (base ? onBase : vitest(["scripts/upgrade.test.ts"])) };
        });
      return { launches, final: events.at(-1)! };
    };
    const { launches, final } = await execute(vitest(["scripts/upgrade.test.ts"]));
    expect(launches.map(c => [c.slice(1, 4).map(a => a.replace(run, "<run>")), c.at(-1)])).toEqual([
      [["--bind", "<run>/work", "<run>/work"], "vitest --maxWorkers=1 run --config vitest.scripts.config.ts && ((python3 -m pytest))"],
      [[ "--bind", expect.stringMatching(/^<run>\/base-/), "<run>/work"], "vitest --maxWorkers=1 run scripts/upgrade.test.ts --passWithNoTests --reporter=default --coverage.enabled=false --config vitest.scripts.config.ts"],
    ]);
    expect(existsSync(launches[1]![2]!)).toBe(false);
    expect(final.checks).toMatchObject([{ outcome: "pass", partial: true, preexisting: ["scripts/upgrade.test.ts"], baseRerun: { outcome: "fail" } }]);
    const record = fleetChecks([JSON.stringify(final)])!;
    expect(checksStatus(record)).toBe("partial");
    expect(record[0]).toMatchObject({ preexisting: ["scripts/upgrade.test.ts"], failing: ["scripts/upgrade.test.ts"],
      base_rerun: { commit: git.base.slice(0, 12), outcome: "fail", failing: ["scripts/upgrade.test.ts"] }, tail: expect.stringContaining("FAIL  scripts/upgrade.test.ts") });
    const broke = await execute("ok\n");
    expect(checksStatus(fleetChecks([JSON.stringify(broke.final)])!)).toBe("fail");
  });
});

describe("a merge-in repair is checked against the clean base branch commit it merged in", () => {
  // The base branch tip; the PR changed the rates its total test reads at run time, and the base branch its README.
  const TIP = {
    "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    "README.md": "# Shop\nThe base branch's intro.\n",
    "src/rates.txt": "1\n",
    "src/total.test.ts": 'import { readFileSync } from "node:fs";\nexpect(readFileSync("src/rates.txt", "utf8")).toBe("1\\n");\n',
  };
  const PR = { "src/rates.txt": "2\n" };
  const README = "# Shop\n<<<<<<< HEAD\nThe PR's intro.\n=======\nThe base branch's intro.\n>>>>>>> main\n";
  const total = (root: string) => readFileSync(join(root, "src/rates.txt"), "utf8") === "1\n" ? pass() : { ...failed(["src/total.test.ts"]), ms: 40 };
  /** The merge as Fleet committed it, the worker's resolution in the worktree, and the base branch tip as the checks' base. */
  const merged = (merge: Record<string, string>, resolution: Record<string, string>) => {
    const made = repo(merge, resolution);
    return { ...made, git: { ...made.git, checkBase: made.tree(TIP) } };
  };

  test("a test failing on the resolved merge and passing on the base branch tip fails the repair, whatever the worker resolved", async () => {
    const { run, home, work, git } = merged({ ...TIP, ...PR, "README.md": README }, { "README.md": "# Shop\nThe base branch's intro.\nThe PR's intro.\n" });
    const roots: string[] = [];
    const [r] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 1 },
      runIn: async () => total(work),
      onBase: async (root, _dir, check) => { roots.push(readFileSync(join(root, "src/rates.txt"), "utf8")); return { ...total(root), ran: check.only }; } });
    expect(roots).toEqual(["1\n", "2\n"]);
    expect(r).toMatchObject({ outcome: "fail", failing: ["src/total.test.ts"],
      baseRerun: { commit: git.checkBase.slice(0, 12), outcome: "pass", failing: [] }, headRerun: { outcome: "fail", failing: ["src/total.test.ts"] } });
    expect(r!.preexisting).toBeUndefined();
    expect(readFileSync(join(run, "agent.patch"), "utf8")).toContain("+The PR's intro.");
    expect(readFileSync(join(run, "agent.patch"), "utf8")).not.toContain("rates.txt");
  });

  test("with the worker's patch empty, the checks still run over the PR's whole change against the base branch tip", async () => {
    const { run, home, work, git } = merged({ ...TIP, ...PR }, {});
    const ran: string[] = [];
    const [r] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 1 },
      runIn: async dir => { ran.push(dir); return total(work); }, onBase: async (root, _, check) => ({ ...total(root), ran: check.only }) });
    expect(ran).toEqual(["."]);
    expect(readFileSync(join(run, "agent.patch"), "utf8")).toBe("");
    expect(r).toMatchObject({ outcome: "fail", baseRerun: { commit: git.checkBase.slice(0, 12), outcome: "pass" },
      headRerun: { outcome: "fail", failing: ["src/total.test.ts"] } });
  });

  test("the full run expands the clean tip's nested script even if the resolution excludes an integration test", async () => {
    const scripts = { test: "npm run test:unit", "test:unit": "vitest run" };
    const { run, home, work, git, tree } = merged({ ...TIP, "package.json": "<<<<<<< HEAD\n" },
      { "package.json": JSON.stringify({ scripts: { ...scripts, "test:unit": "vitest run --exclude integration/cart.test.ts" } }) });
    git.checkBase = tree({ ...TIP, "package.json": JSON.stringify({ scripts }) });
    const launches: string[] = [];
    const [result] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 1 },
      runIn: async (dir, check) => (await runChecks({ os: "linux", realHome: home, run, work, audit: false },
        ["bwrap", "--chdir", work], dir, [check], {}, cmd => {
          launches.push(cmd.at(-1)!);
          return { status: 1, timedOut: false, started: true, out: vitest(["integration/cart.test.ts"]) };
        }))[0]! });
    expect(launches).toEqual(["((vitest --maxWorkers=1 run))"]);
    expect(result).toMatchObject({ outcome: "fail", failing: ["integration/cart.test.ts"] });
  });

  test("the full run expands the clean tip's nested script with its forwarded arguments even if the resolution excludes an integration test", async () => {
    const scripts = { test: "npm run test:unit -- --run", "test:unit": "vitest run" };
    const { run, home, work, git, tree } = merged({ ...TIP, "package.json": "<<<<<<< HEAD\n" },
      { "package.json": JSON.stringify({ scripts: { ...scripts, "test:unit": "vitest run --exclude integration/cart.test.ts" } }) });
    git.checkBase = tree({ ...TIP, "package.json": JSON.stringify({ scripts }) });
    const launches: string[] = [];
    const [result] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 1 },
      runIn: async (dir, check) => (await runChecks({ os: "linux", realHome: home, run, work, audit: false },
        ["bwrap", "--chdir", work], dir, [check], {}, cmd => {
          launches.push(cmd.at(-1)!);
          return { status: 1, timedOut: false, started: true, out: vitest(["integration/cart.test.ts"]) };
        }))[0]! });
    expect(launches).toEqual(["((vitest --maxWorkers=1 run --run))"]);
    expect(result).toMatchObject({ outcome: "fail", failing: ["integration/cart.test.ts"] });
  });

  test("a nested call it cannot expand never runs a resolution's changed script: the check fails and names it", async () => {
    const fullRun = async (scripts: Record<string, string>, resolved: Record<string, string>) => {
      const { run, home, work, git, tree } = merged({ ...TIP, ...PR, "package.json": "<<<<<<< HEAD\n" }, { "package.json": JSON.stringify({ scripts: resolved }) });
      git.checkBase = tree({ ...TIP, "package.json": JSON.stringify({ scripts }) });
      const launches: string[] = [];
      const [result] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 1 },
        runIn: async (dir, check) => (await runChecks({ os: "linux", realHome: home, run, work, audit: false },
          ["bwrap", "--chdir", work], dir, [check], {}, cmd => {
            launches.push(cmd.at(-1)!);
            return { status: 1, timedOut: false, started: true, out: vitest(["integration/cart.test.ts"]) };
          }))[0]! });
      return { launches, result: result! };
    };
    const exclude = "vitest run --exclude integration/cart.test.ts";
    for (const test of ['npm run test:unit -- --project "web"', "pnpm run test:unit --run", "npm run -s test:unit"]) {
      const scripts = { test, "test:unit": "vitest run" };
      const changed = await fullRun(scripts, { ...scripts, "test:unit": exclude });
      expect(changed.launches).toEqual([]);
      expect(changed.result).toMatchObject({ outcome: "fail", exit: null });
      expect(changed.result.partial).toBeUndefined();
      expect(changed.result.tail).toContain("the change edits pinned test script test:unit");
      const pinned = await fullRun(scripts, scripts);
      expect(pinned.launches).toEqual([test]);
      expect(pinned.result).toMatchObject({ outcome: "fail", failing: ["integration/cart.test.ts"] });
    }
    // The pinned body runs from the checkout too, so a script it calls must also be the pinned one.
    const chain = { test: "pnpm run test:unit --run", "test:unit": "npm run vitest:all", "vitest:all": "vitest run", "pretest:unit": "tsc" };
    for (const [key, body] of [["vitest:all", exclude], ["pretest:unit", "true"]]) {
      const hooked = await fullRun(chain, { ...chain, [key!]: body! });
      expect(hooked.launches).toEqual([]);
      expect(hooked.result).toMatchObject({ outcome: "fail", tail: expect.stringContaining(`the change edits pinned test script ${key}`) });
    }
  });

  test("a package.json the merge conflicted in never feeds the check recipes: they come from the base branch tip", async () => {
    const conflicted = `<<<<<<< HEAD\n${JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } })}\n=======\n${TIP["package.json"]}\n>>>>>>> main\n`;
    const { run, home, work, git } = merged({ ...TIP, "package.json": conflicted }, { "package.json": JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } }) });
    const scripts: unknown[] = [];
    const [r] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 1 },
      runIn: async (_dir, check) => { scripts.push(check.scripts); return total(work); } });
    expect(scripts).toEqual([{ test: "vitest run" }]);
    expect(r).toMatchObject({ outcome: "pass" });
  });
});

describe("a rerun credits only the test files its output shows running", () => {
  const UNIT = { test: "vitest run --config unit.config.ts" };
  const CART = "integration/cart.test.ts", UPGRADE = "scripts/upgrade.test.ts", NONE = " No test files found, exiting with code 0\n";
  const onBox = async (full: string[] | string, base: { out: string; status: number }, head = { out: NONE, status: 0 }, scripts: Record<string, string> = UNIT) => {
    const { run, home, work, git } = repo({ ...TESTS, [CART]: "", "package.json": JSON.stringify({ scripts }) }, CSS_FIX);
    copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
    const launches: string[] = [], events: { type?: string; checks?: CheckResult[] }[] = [];
    await postRunChecks({ run, work, realHome: home, os: "linux", audit: false }, ["bwrap", "--bind", work, work, "--chdir", work],
      { git, limits: { budget: 1 }, checks: [spec()] }, () => false, e => events.push(e), cmd => {
        const on = cmd[2] === work ? "work" : readFileSync(join(cmd[2]!, "src/button.ts"), "utf8") === CSS_FIX["src/button.ts"] ? "head" : "base";
        launches.push(`${on}: ${cmd.at(-1)}`);
        const r = on === "work" ? { out: typeof full === "string" ? full : vitest(full), status: 1 } : on === "base" ? base : head;
        return { status: r.status, timedOut: false, started: true, out: STARTED + r.out };
      });
    const check = events.at(-1)!.checks![0]!;
    return { launches, check, status: checksStatus(fleetChecks([JSON.stringify(events.at(-1))])!) };
  };

  test("an explicit failure through tee vetoes a zero exit", async () => {
    const scripts = { test: "vitest run | tee out.log && node check-results.js" };
    const pass = { out: passing([CART]), status: 0 };
    const fail = { out: `FAIL ${CART}\n`, status: 0 };
    const { check } = await onBox([CART], pass, fail, scripts);
    expect(check).toMatchObject({ outcome: "fail", headRerun: { failing: [CART] } });
    expect(check.flaky).toBeUndefined();
    expect((await onBox([CART], fail, pass, scripts)).check.outcome).toBe("fail");
    const masked = { out: vitest([CART]), status: 0 };
    expect((await onBox([CART], masked, pass, scripts)).check.outcome).toBe("fail");
    const unnamed = { out: pass.out + "FAIL\n", status: 0 };
    expect((await onBox([CART], pass, unnamed, scripts)).check.outcome).toBe("fail");
  });

  test("an unexpected failing file on either rerun is recorded and vetoes credit", async () => {
    const scripts = { test: "vitest run --config ui.ts src/checkout/" };
    const pass = { out: passing([CART]), status: 0 };
    const extra = { out: vitest(["src/checkout/b.test.ts"], 0, [CART]), status: 1 };
    expect((await onBox([CART], pass, extra, scripts)).check)
      .toMatchObject({ outcome: "fail", headRerun: { failing: ["src/checkout/b.test.ts"] } });
    expect((await onBox([CART], extra, pass, scripts)).check)
      .toMatchObject({ outcome: "fail", baseRerun: { failing: ["src/checkout/b.test.ts"] } });
    const both = { out: vitest([CART, "src/checkout/b.test.ts"]), status: 1 };
    expect((await onBox([CART], both, pass, scripts)).check.outcome).toBe("fail");
  });

  test("preexisting failures require a complete report with matching project and test names", async () => {
    const scripts = { test: "vitest run" };
    const report = (project: string, ...names: string[]) =>
      names.map(name => `FAIL ${project} ${CART} > ${name}\n`).join("") + "Test Files 1 failed (1)\n";
    const full = report("|browser|", "validates checkout");
    for (const out of [report("|node|", "initializes cache"), report("|node|", "validates checkout"), report("", "validates checkout"),
      report("|browser|", "initializes cache"), report("|browser|", "validates checkout", "initializes cache"),
      full + "Unhandled Errors\n", full.split("\n")[0]!, "Unhandled Errors\nTest Files 1 failed (1)"]) {
      const { check } = await onBox(full, { out, status: 1 }, undefined, scripts);
      expect(check.outcome).toBe("fail");
      expect(check.preexisting).toBeUndefined();
    }
    const same = await onBox(full, { out: full, status: 1 }, undefined, scripts);
    expect(same.check.preexisting).toEqual([CART]);
    const reordered = await onBox(report("|browser|", "a", "b"), { out: report("|browser|", "b", "a"), status: 1 }, undefined, scripts);
    expect(reordered.check.preexisting).toEqual([CART]);
    const node = { out: passing(["|node| " + CART]), status: 0 };
    expect((await onBox(full, node, node, scripts)).check.outcome).toBe("fail");
  });

  test("different Jest failures in the same file do not match", async () => {
    const report = (name: string) => "FAIL " + CART + "\n  ● checkout › " + name + "\nTest Suites: 1 failed, 1 total\n";
    const { check } = await onBox(report("validates checkout"), { out: report("initializes cache"), status: 1 }, undefined, { test: "jest" });
    expect(check.outcome).toBe("fail");
    expect(check.preexisting).toBeUndefined();
  });

  test("a whole-file failure is preexisting only when the base shows the same file failing with the same error", async () => {
    const vitestSuite = (error: string) => ` ❯ ${CART} (0 test)\n FAIL  ${CART} [ ${CART} ]\n${error}\n Test Files  1 failed (1)\n`;
    const jestSuite = (error: string) => `FAIL ${CART}\n  ● Test suite failed to run\n\n    ${error}\n\nTest Suites: 1 failed, 1 total\n`;
    const cases: [Record<string, string>, (error: string) => string, string, string][] = [
      [{ test: "vitest run" }, vitestSuite, `Error: Failed to resolve import "./totals" from "${CART}". Does the file exist?`, "Error: Hook timed out in 10000ms."],
      [{ test: "jest" }, jestSuite, `Cannot find module './totals' from '${CART}'`, "Your test suite must contain at least one test."],
    ];
    for (const [scripts, suite, change, base] of cases) {
      for (const out of [suite(base), suite("")]) {
        const { check } = await onBox(suite(change), { out, status: 1 }, undefined, scripts);
        expect(check.outcome).toBe("fail");
        expect(check.preexisting).toBeUndefined();
      }
      const same = await onBox(suite(change), { out: suite(change), status: 1 }, undefined, scripts);
      expect(same.check).toMatchObject({ outcome: "pass", partial: true, preexisting: [CART] });
    }
  });

  test("a whole-file failure the base shares does not hide a test the change breaks in the same file", async () => {
    const cleanup = ` FAIL  ${CART} [ ${CART} ]\nError: afterAll cleanup failed: connection closed\n`;
    const totals = ` FAIL  ${CART} > checkout > totals\nAssertionError: expected 3 to be 0\n`;
    const summary = " Test Files  1 failed (1)\n";
    const jestCleanup = "  ● Test suite failed to run\n\n    afterAll cleanup failed: connection closed\n\n";
    const jestTotals = "  ● checkout › totals\n\n    expect(received).toBe(expected)\n\n";
    const jestSummary = "Test Suites: 1 failed, 1 total\n";
    const cases: [Record<string, string>, string, string][] = [
      [{ test: "vitest run" }, cleanup + summary, totals + cleanup + summary],
      [{ test: "jest" }, `FAIL ${CART}\n` + jestCleanup + jestSummary, `FAIL ${CART}\n` + jestTotals + jestCleanup + jestSummary],
    ];
    for (const [scripts, base, change] of cases) {
      const { check } = await onBox(change, { out: base, status: 1 }, undefined, scripts);
      expect(check.outcome).toBe("fail");
      expect(check.preexisting).toBeUndefined();
      expect((await onBox(change, { out: change, status: 1 }, undefined, scripts)).check).toMatchObject({ outcome: "pass", preexisting: [CART] });
    }
  });

  test("Jest's generic unexpected-token heading is not the error: the offending module must match the base too", async () => {
    const syntax = (module: string) => `FAIL ${CART}\n  ● Test suite failed to run\n\n    Jest encountered an unexpected token\n\n` +
      "    Jest failed to parse a file. This happens e.g. when your code or its dependencies use non-standard JavaScript syntax.\n\n" +
      `    Details:\n\n    ${module}:1\n    export default function () {}\n    ^^^^^^\n\n    SyntaxError: Unexpected token 'export'\n\n` +
      "      at Runtime.createScriptFromCode (node_modules/jest-runtime/build/index.js:1505:14)\n\nTest Suites: 1 failed, 1 total\n";
    const change = syntax("/repo/node_modules/lodash-es/debounce.js"), base = syntax("/repo/node_modules/nanoid/index.js");
    const { check } = await onBox(change, { out: base, status: 1 }, undefined, { test: "jest" });
    expect(check.outcome).toBe("fail");
    expect(check.preexisting).toBeUndefined();
    expect((await onBox(change, { out: change, status: 1 }, undefined, { test: "jest" })).check).toMatchObject({ outcome: "pass", preexisting: [CART] });
  });

  test("a missed coverage threshold in the full run is not dismissed by reruns that turn coverage off", async () => {
    const jest = `FAIL ${CART}\n  ● checkout › totals\nTest Suites: 1 failed, 4 passed, 5 total\n` +
      `Jest: "global" coverage threshold for lines (90%) not met: 78%\n`;
    const jestPass = { out: `PASS ${CART}\n`, status: 0 };
    const vitestRun = vitest([CART]) + "ERROR: Coverage for lines (78%) does not meet global threshold (90%)\n";
    const vitestPass = { out: passing([CART]), status: 0 };
    for (const [full, pass, scripts] of [[jest, jestPass, { test: "jest --coverage" }], [vitestRun, vitestPass, { test: "vitest run --coverage" }]] as const) {
      const { check } = await onBox(full, pass, pass, scripts);
      expect(check.outcome).toBe("fail");
      expect(check.flaky).toBeUndefined();
    }
  });

  test("a file a passing rerun did not show running is not run, so it is not excused as flaky", async () => {
    const { launches, check, status } = await onBox([CART], { out: NONE, status: 0 });
    expect(launches).toEqual(["work: vitest --maxWorkers=1 run --config unit.config.ts",
      `base: vitest --maxWorkers=1 run ${CART} --passWithNoTests --reporter=default --coverage.enabled=false --config unit.config.ts`]);
    expect(check).toMatchObject({ outcome: "fail", failing: [CART], baseRerun: { outcome: "pass", failing: [], notRun: [CART] } });
    expect(check.flaky).toBeUndefined();
    expect(check.headRerun).toBeUndefined();
    expect(status).toBe("fail");
  });

  test("a file the base rerun did not show running is not excused beside one that failed there", async () => {
    const { check, status } = await onBox([UPGRADE, CART], { out: vitest([UPGRADE]), status: 1 });
    expect(check).toMatchObject({ outcome: "fail", baseRerun: { outcome: "fail", failing: [UPGRADE], notRun: [CART] } });
    expect(check.preexisting).toBeUndefined();
    expect(check.flaky).toBeUndefined();
    expect(status).toBe("fail");
  });

  test("a file that passed on the base but that the head rerun did not show running is not flaky", async () => {
    const { launches, check, status } = await onBox([CART], { out: passing([CART]), status: 0 });
    expect(launches.map(l => l.split(":")[0])).toEqual(["work", "base", "head"]);
    expect(check).toMatchObject({ outcome: "fail", baseRerun: { outcome: "pass", failing: [] }, headRerun: { files: [CART], outcome: "pass", failing: [], notRun: [CART] } });
    expect((check.baseRerun as { notRun?: string[] }).notRun).toBeUndefined();
    expect(check.flaky).toBeUndefined();
    expect(status).toBe("fail");
    const shown = await onBox([CART], { out: passing([CART]), status: 0 }, { out: passing([CART]), status: 0 });
    expect(shown.check).toMatchObject({ outcome: "pass", partial: true, flaky: [CART], headRerun: { outcome: "pass" } });
  });

  test("a narrowed command that does not parse never runs, and the base rerun records why", async () => {
    const { launches, check } = await onBox([CART], { out: passing([CART]), status: 0 }, undefined, { test: "if true; then echo x; vitest run" });
    expect(launches).toEqual(["work: if true; then echo x; vitest --maxWorkers=1 run"]);
    expect(check).toMatchObject({ outcome: "fail", baseRerun: { outcome: "error", notRun: [CART],
      declined: expect.stringMatching(/^the narrowed command is not valid shell: .+/) } });
  });
});

// The live result: eight script test files failed in a loaded full run of a CSS position fix; alone on the base, five failed.
const EVIDENCE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/load-flake-base-rerun.json"), "utf8")).base_rerun as { files: string[]; failing: string[] };
const SHOP = "apps/shop/";
const inShop = (files: string[]) => files.map(f => f.slice(SHOP.length));
const PASSED_ON_BASE = EVIDENCE.files.filter(f => !EVIDENCE.failing.includes(f));
const HEADER = { base: 'export const position = "relative";\n', fix: 'export const position = "sticky";\n' };
const SHOP_REPO = {
  "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
  "apps/shop/package.json": JSON.stringify({ name: "shop", scripts: SCRIPTS }),
  "apps/shop/src/sticky-header.ts": HEADER.base,
  "apps/shop/src/sticky-header.test.ts": 'import { position } from "./sticky-header";\n',
  "apps/shop/scripts/header-snapshot.test.ts": 'import { position } from "../src/sticky-header";\n',
  ...Object.fromEntries(EVIDENCE.files.map(f => [f, 'import { readFileSync } from "node:fs";\n'])),
};
const POSITION_FIX = { "apps/shop/src/sticky-header.ts": HEADER.fix, "apps/shop/src/sticky-header.test.ts": 'import { position } from "./sticky-header";\nexpect(position).toBe("sticky");\n' };
const pass = (ms = 40): CheckResult => ({ kind: "test", script: "test", outcome: "pass", exit: 0, ms, tail: "" });

describe("a failure only under the full run's load does not fail the change", () => {
  const shop = (o: { full?: string[]; head?: string[]; headResult?: () => CheckResult; spec?: CheckSpec } = {}) => {
    const { run, home, git } = repo(SHOP_REPO, POSITION_FIX);
    const reruns: { on: "base" | "head"; root: string; dir: string; only: string[]; timeoutMs: number }[] = [];
    const result = agentChecks({ run, realHome: home, git, checks: [o.spec ?? spec()], limits: { budget: 1 },
      runIn: async () => failed(o.full ?? inShop(EVIDENCE.files)),
      onBase: async (root, dir, check) => {
        const on = readFileSync(join(root, "apps/shop/src/sticky-header.ts"), "utf8") === HEADER.fix ? "head" : "base";
        reruns.push({ on, root, dir, only: check.only!, timeoutMs: check.timeoutMs });
        if (on === "head" && o.headResult) return o.headResult();
        const failing = check.only!.filter(f => (on === "head" ? o.head ?? [] : inShop(EVIDENCE.failing)).includes(f));
        return { ...failing.length ? { ...failed(failing), ms: 40 } : pass(), ran: check.only };
      } });
    return { result, reruns, git };
  };

  test("files that passed alone on the base and pass alone on the change pass the check, named flaky, with the head rerun recorded", async () => {
    const { result, reruns, git } = shop();
    const [r] = await result;
    expect(reruns.map(x => [x.on, x.dir, x.only, x.timeoutMs])).toEqual([
      ["base", "apps/shop", inShop(EVIDENCE.files), BASE_RERUN_MS], ["head", "apps/shop", inShop(PASSED_ON_BASE), HEAD_RERUN_MS]]);
    for (const x of reruns) expect(existsSync(x.root)).toBe(false);
    expect(r).toMatchObject({ outcome: "pass", partial: true, failing: EVIDENCE.files, preexisting: EVIDENCE.failing, flaky: PASSED_ON_BASE,
      baseRerun: { commit: git.base.slice(0, 12), files: EVIDENCE.files, outcome: "fail", failing: EVIDENCE.failing, ms: 40 },
      headRerun: { files: PASSED_ON_BASE, outcome: "pass", failing: [], ms: 40 }, ms: 1080 });

    const record = fleetChecks([JSON.stringify({ type: "fleet.checks", checks: [r] })])!;
    expect(checksStatus(record)).toBe("partial");
    expect(record[0]).toMatchObject({ flaky: PASSED_ON_BASE, preexisting: EVIDENCE.failing, head_rerun: { files: PASSED_ON_BASE, outcome: "pass", failing: [], ms: 40 } });
    expect(flakyUnderLoad(fleetRan(record), "main")).toBe([
      "## Flaky under load (passed alone on both)", "",
      `These test files failed in Fleet's full run of this change, then passed when run alone both on a clean checkout of main at ${git.base.slice(0, 12)} and on this change, so they did not fail the change:`,
      "", ...PASSED_ON_BASE.map(f => `- \`${f}\` in \`fleet-check test\``)].join("\n"));
    expect(failingOnBase(fleetRan(record), "main").split("\n").filter(l => l.startsWith("- "))).toHaveLength(EVIDENCE.failing.length);
    expect(headReruns(fleetRan(record))).toEqual([{ command: "fleet-check test", files: PASSED_ON_BASE, outcome: "pass", failing: [], ms: 40 }]);
  });

  test("a file that fails alone on the change as well was broken by it, and the check fails", async () => {
    const broken = "scripts/schema-check.test.ts";
    const [r] = await shop({ head: [broken] }).result;
    expect(r).toMatchObject({ outcome: "fail", failing: EVIDENCE.files,
      headRerun: { files: PASSED_ON_BASE, outcome: "fail", failing: [SHOP + broken] } });
    expect(r!.flaky).toBeUndefined();
    expect(r!.preexisting).toBeUndefined();
    const record = fleetChecks([JSON.stringify({ type: "fleet.checks", checks: [r] })])!;
    expect(checksStatus(record)).toBe("fail");
    expect(headReruns(fleetRan(record))).toEqual([{ command: "fleet-check test", files: PASSED_ON_BASE, outcome: "fail", failing: [SHOP + broken], ms: 40 }]);
  });

  test("a head rerun that times out, errors or names no failing file excuses nothing", async () => {
    const outcomes: [() => CheckResult, string][] = [
      [() => ({ ...pass(900), outcome: "timeout", exit: null }), "timeout"],
      [() => { throw new Error("sandbox gone"); }, "error"],
      [() => ({ ...failed([]), failing: undefined, failingComplete: undefined }), "fail"]];
    for (const [headResult, outcome] of outcomes) {
      const [r] = await shop({ headResult }).result;
      expect(r).toMatchObject({ outcome: "fail", headRerun: { files: PASSED_ON_BASE, outcome } });
      expect(r!.flaky).toBeUndefined();
    }
  });

  test("the head rerun runs within what is left of the check's time, and is skipped when none is", async () => {
    const tight = shop({ spec: spec({ timeoutMs: 5000 }) });
    const [r] = await tight.result;
    expect(tight.reruns.map(x => [x.on, x.timeoutMs])).toEqual([["base", 4000], ["head", 3960]]);
    expect(r).toMatchObject({ outcome: "pass", flaky: PASSED_ON_BASE });
    const none = shop({ spec: spec({ timeoutMs: 1040 }) });
    const [late] = await none.result;
    expect(none.reruns.map(x => x.on)).toEqual(["base"]);
    expect(late).toMatchObject({ outcome: "fail", headRerun: { skipped: "no time left for a head rerun" } });
    expect(late!.flaky).toBeUndefined();
  });

  test("a test file the change touches, or one importing a touched module, is never excused, even when it passes alone on both", async () => {
    for (const own of ["src/sticky-header.test.ts", "scripts/header-snapshot.test.ts"]) {
      const { result, reruns } = shop({ full: [...inShop(PASSED_ON_BASE), own] });
      const [r] = await result;
      expect(r).toMatchObject({ outcome: "fail", baseRerun: { skipped: `the change touches ${SHOP + own} or a module it imports` } });
      expect(r!.flaky).toBeUndefined();
      expect(r!.headRerun).toBeUndefined();
      expect(reruns).toEqual([]);
    }
  });

  test("one head rerun per check per build", async () => {
    const admin = { "apps/admin/package.json": JSON.stringify({ name: "admin", scripts: SCRIPTS }),
      ...Object.fromEntries(PASSED_ON_BASE.map(f => [f.replace(SHOP, "apps/admin/"), ""])) };
    const { run, home, git } = repo({ ...SHOP_REPO, ...admin }, { ...POSITION_FIX, "apps/admin/x.ts": "1" });
    const reruns: string[] = [];
    const [r] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 1 },
      runIn: async () => failed(inShop(PASSED_ON_BASE)),
      onBase: async (root, dir, check) => {
        reruns.push(`${existsSync(join(root, "apps/admin/x.ts")) ? "head" : "base"} ${dir}`);
        return { ...pass(), ran: check.only };
      } });
    expect(reruns).toEqual(["base apps/admin", "head apps/admin"]);
    expect(r).toMatchObject({ outcome: "fail", flaky: PASSED_ON_BASE.map(f => f.replace(SHOP, "apps/admin/")),
      headRerun: { files: PASSED_ON_BASE.map(f => f.replace(SHOP, "apps/admin/")) } });
    expect(r!.packages!.map(p => [p.dir, p.outcome])).toEqual([["apps/admin", "pass"], ["apps/shop", "fail"]]);
  });

  test("a workflow cannot split the rerun of a package suite", async () => {
    const scripts = { test: "npm run test:a && npm run test:b", "test:a": "vitest run a", "test:b": "vitest run b" };
    const ci = "on: pull_request\njobs:\n  test:\n    steps:\n      - run: |\n          pnpm --filter shop run test:a\n          pnpm --filter shop run test:b\n";
    const { run, home, git } = repo({ "package.json": JSON.stringify({ workspaces: ["apps/*"] }), ".github/workflows/ci.yml": ci,
      "apps/shop/package.json": JSON.stringify({ name: "shop", scripts }), "apps/shop/a.test.ts": "", "apps/shop/b.test.ts": "" },
    { "apps/shop/x.ts": "1" });
    const reruns: string[] = [];
    const [r] = await agentChecks({ run, realHome: home, git, checks: [], limits: { budget: 2 },
      runIn: async (_dir, check) => failed(check.script === "test" ? ["a.test.ts", "b.test.ts"] : [check.script.slice(-1) + ".test.ts"]),
      onBase: async (root, dir, check) => {
        reruns.push(`${existsSync(join(root, "apps/shop/x.ts")) ? "head" : "base"} ${dir} ${check.only}`);
        return { ...pass(), ran: check.only };
      } });
    expect(reruns).toEqual(["base apps/shop a.test.ts,b.test.ts", "head apps/shop a.test.ts,b.test.ts"]);
    const files = ["apps/shop/a.test.ts", "apps/shop/b.test.ts"];
    expect(r).toMatchObject({ outcome: "pass", flaky: files,
      baseRerun: { files, outcome: "pass" }, headRerun: { files, outcome: "pass" } });
  });

  test("a package failure the change owns leaves the rerun available for another package", async () => {
    const pkg = JSON.stringify({ scripts: { test: "vitest run" } });
    const { run, home, git } = repo({ "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
      "apps/admin/package.json": pkg, "apps/shop/package.json": pkg, "apps/admin/a.test.ts": "", "apps/shop/b.test.ts": "" },
    { "apps/shop/x.ts": "1", "apps/admin/a.test.ts": "expect(1).toBe(1);\n" });
    const reruns: string[] = [];
    const [r] = await agentChecks({ run, realHome: home, git, checks: [spec()], limits: { budget: 2 },
      runIn: async dir => failed([dir === "apps/admin" ? "a.test.ts" : "b.test.ts"]),
      onBase: async (root, dir, check) => {
        reruns.push(`${existsSync(join(root, "apps/shop/x.ts")) ? "head" : "base"} ${dir} ${check.only}`);
        return { ...pass(), ran: check.only };
      } });
    expect(reruns).toEqual(["base apps/shop b.test.ts", "head apps/shop b.test.ts"]);
    expect(r).toMatchObject({ outcome: "fail", flaky: ["apps/shop/b.test.ts"], baseRerun: { files: ["apps/shop/b.test.ts"], outcome: "pass" } });
  });

  test("on the box: the head rerun runs the base rerun's narrowed command in the same sandbox over a clean checkout of the change", async () => {
    const { run, home, work, git } = repo(SHOP_REPO, POSITION_FIX);
    copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
    const execute = async (onHead: string, headStatus: number) => {
      const launches: string[][] = [], events: { type?: string; checks?: CheckResult[] }[] = [];
      await postRunChecks({ run, work, realHome: home, os: "linux", audit: false }, ["bwrap", "--bind", work, work, "--chdir", work],
        { git, limits: { budget: 1 }, checks: [spec()] }, () => false, e => events.push(e), cmd => {
          launches.push(cmd);
          const on = cmd[2] === work ? "work" : readFileSync(join(cmd[2]!, "apps/shop/src/sticky-header.ts"), "utf8") === HEADER.fix ? "head" : "base";
          if (on === "work") writeFileSync(join(work, "apps/shop/scripts/leftover.txt"), "from the loaded run");
          if (on === "head") expect(existsSync(join(cmd[2]!, "apps/shop/scripts/leftover.txt"))).toBe(false);
          const out = on === "work" ? vitest(inShop(EVIDENCE.files)) : on === "base" ? vitest(inShop(EVIDENCE.failing), 0, inShop(PASSED_ON_BASE)) : onHead;
          return { status: on === "head" ? headStatus : 1, timedOut: false, started: true, out: STARTED + out };
        });
      return { launches, final: events.at(-1)! };
    };
    const { launches, final } = await execute(passing(inShop(PASSED_ON_BASE)) + " Test Files  3 passed (3)\n", 0);
    const narrowed = (files: string[]) => `vitest --maxWorkers=1 run ${inShop(files).join(" ")} --passWithNoTests --reporter=default --coverage.enabled=false --config vitest.scripts.config.ts`;
    expect(launches.map(c => [c.slice(1, 4).map(a => a.replace(run, "<run>")), c.at(-1)])).toEqual([
      [["--bind", "<run>/work", "<run>/work"], "vitest --maxWorkers=1 run --config vitest.scripts.config.ts && ((python3 -m pytest))"],
      [["--bind", expect.stringMatching(/^<run>\/base-/), "<run>/work"], narrowed(EVIDENCE.files)],
      [["--bind", expect.stringMatching(/^<run>\/head-/), "<run>/work"], narrowed(PASSED_ON_BASE)],
    ]);
    const shape = (c: string[]) => [c[0], ...c.slice(4, -1)];
    expect(shape(launches[2]!)).toEqual(shape(launches[1]!));
    expect(existsSync(launches[2]![2]!)).toBe(false);
    expect(final.checks).toMatchObject([{ outcome: "pass", partial: true, preexisting: EVIDENCE.failing, flaky: PASSED_ON_BASE,
      headRerun: { files: PASSED_ON_BASE, outcome: "pass", failing: [] } }]);
    expect(fleetChecks([JSON.stringify(final)])![0]).toMatchObject({ flaky: PASSED_ON_BASE, head_rerun: { outcome: "pass" } });
    rmSync(join(work, "apps/shop/scripts/leftover.txt"));
    const broke = await execute(vitest(inShop(PASSED_ON_BASE.slice(0, 1)), 0, inShop(PASSED_ON_BASE.slice(1))), 1);
    expect(broke.final.checks).toMatchObject([{ outcome: "fail", headRerun: { outcome: "fail", failing: PASSED_ON_BASE.slice(0, 1) } }]);
    expect(checksStatus(fleetChecks([JSON.stringify(broke.final)])!)).toBe("fail");
  });
});

describe("the run record and the reports keep each failed check's output", () => {
  const line = (checks: object[]) => JSON.stringify({ type: "fleet.checks", checks });
  test("the record keeps a failed check's tail, failing files and base rerun, with credential shapes and long hex runs cut", () => {
    const sha = "a".repeat(40), key = "sk-ant-" + "k".repeat(30);
    const [fail, pass] = fleetChecks([line([
      { kind: "test", script: "test", outcome: "fail", exit: 1, tail: `${key}\nat ${sha}\n FAIL  scripts/upgrade.test.ts > x`, failing: ["scripts/upgrade.test.ts"],
        baseRerun: { skipped: "its output does not name every failing test file" } },
      { kind: "lint", script: "lint", outcome: "pass", exit: 0, tail: "clean" }])])!;
    expect(fail).toMatchObject({ outcome: "fail", exit: 1, failing: ["scripts/upgrade.test.ts"], base_rerun: { skipped: "its output does not name every failing test file" } });
    expect(fail!.tail).toContain("FAIL  scripts/upgrade.test.ts");
    expect(fail!.tail).not.toContain(key);
    expect(fail!.tail).not.toContain(sha);
    expect(fail!.tail).toContain(sha.slice(0, 12));
    expect(pass!.tail).toBeUndefined();
  });

  test("failure reasons name the failing test files, the ledger gets each tail, and the PR body lists the base's failures", () => {
    const record = fleetChecks([line([
      { kind: "test", script: "test", dir: "apps/app-b", outcome: "fail", exit: 1, tail: "Test Files  1 failed", failing: ["apps/app-b/scripts/upgrade.test.ts"] },
      { kind: "typecheck", script: "typecheck", outcome: "pass", exit: 0 }])])!;
    const ran = fleetRan([...record, { kind: "test", command: "vitest", exit: 1, source: "reported", failing: ["x.test.ts"] }]);
    expect(failingNamed(ran)).toBe("; failing test files: apps/app-b/scripts/upgrade.test.ts");
    expect(failingNamed(fleetRan(record.slice(1)))).toBe("");
    expect(failingNamed([{ outcome: "fail", failing: Array.from({ length: 12 }, (_, i) => `t${i}.test.ts`) }])).toMatch(/t9\.test\.ts and 2 more$/);
    expect(failedOutput(ran)).toEqual([{ command: "fleet-check test @ apps/app-b fail", output: "Test Files  1 failed" }]);
    const waved = fleetChecks([line([{ kind: "test", script: "test", outcome: "pass", partial: true, exit: 1, tail: "t", preexisting: ["scripts/upgrade.test.ts"],
      baseRerun: { commit: "0123456789ab", files: ["scripts/upgrade.test.ts"], outcome: "fail", failing: ["scripts/upgrade.test.ts"], ms: 5 } }])])!;
    expect(failingOnBase(fleetRan(waved), "main")).toBe([
      "## Failing on main as well", "",
      "These test files failed in Fleet's checks of this change and failed again on a clean checkout of main at 0123456789ab without it, so they did not fail the change:",
      "", "- `scripts/upgrade.test.ts` in `fleet-check test`"].join("\n"));
    expect(failingOnBase(ran, "main")).toBe("");
  });
});
