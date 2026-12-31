import "./offline";
import { expect, test } from "bun:test";
import type { Runner } from "../lib/act";
const { changedTestsSeen } = await import("../lib/ci-evidence");

const REPO = "owner/name";
const PR = `https://github.com/${REPO}/pull/1`;
const CHECK = { detailsUrl: `https://github.com/${REPO}/actions/runs/1/job/2` };

/** Lines as `gh run view --log` prints them: job, step, timestamp, text. */
function step(job: string, name: string, lines: string[]) {
  return lines.map((line, i) => `${job}\t${name}\t2026-12-17T04:1${i % 10}:0${i % 10}.4412087Z ${line}`).join("\n");
}

function runStep(job: string, name: string, script: string[], output: string[]) {
  return step(job, name, [`##[group]Run ${script[0]}`, ...script, "shell: /usr/bin/bash -e {0}", "env:",
    "  RUNNER_TEMP_CACHE: off", "##[endgroup]", ...output]);
}

async function seen(changed: string[], log: string) {
  const files = changed.map(filename => ({ filename, status: "modified", patch: "" }));
  const runner: Runner = async (_file, args) => {
    if (args[0] === "api") return JSON.stringify([files]);
    if (args[0] === "run" && args.includes("--log")) return log;
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return changedTestsSeen(REPO, PR, files.length, [CHECK], runner);
}

const ROLLUP = "apps/app-a/reports/tests/test_weekly_rollup.py";
const pytestDots = ["........................................................................ [ 84%]",
  ".............                                                            [100%]"];
const pytest = (command: string, summary: string, after: string[] = []) => [
  step("python", "Set up job", ["Current runner version: '2.321.0'"]),
  runStep("python", "Report tests", ["cd apps/app-a", command], [...pytestDots, summary, ...after]),
  step("python", "Post Run actions/checkout@v4", ["Post job cleanup."]),
].join("\n");

test("a quiet pytest run from a subfolder covers the changed file by its directory", async () => {
  expect(await seen([ROLLUP], pytest("pytest -q reports/tests/", "85 passed in 2.31s"))).toBe(true);
  expect(await seen([ROLLUP], pytest("python -m pytest -q reports/tests/test_weekly_rollup.py", "85 passed, 2 warnings in 2.31s"))).toBe(true);
});

test("pytest without a covering path argument is not evidence", async () => {
  expect(await seen([ROLLUP], pytest("pytest -q", "85 passed in 2.31s"))).toBe(false);
  expect(await seen([ROLLUP], pytest("pytest -q reports/unit/", "85 passed in 2.31s"))).toBe(false);
  expect(await seen([ROLLUP], pytest("pytest -q .", "85 passed in 2.31s"))).toBe(false);
  expect(await seen([ROLLUP], pytest("pytest -q reports/tests/ -k rollup", "12 passed, 73 deselected in 0.88s"))).toBe(false);
  expect(await seen([ROLLUP, "apps/other/tests/test_ledger.py"], pytest("pytest -q reports/tests/", "85 passed in 2.31s"))).toBe(false);
});

test("a pytest run that failed, errored or skipped is not evidence", async () => {
  const failed = ["=================================== FAILURES ===================================",
    "FAILED reports/tests/test_rollup_totals.py::test_carries_cents - AssertionError: assert 1999 == 2000"];
  expect(await seen([ROLLUP], pytest("pytest -q reports/tests/", "1 failed, 84 passed in 2.40s", ["##[error]Process completed with exit code 1."])))
    .toBe(false);
  expect(await seen([ROLLUP], [pytest("pytest -q reports/tests/", "1 failed, 84 passed in 2.40s"), step("python", "Report tests", failed)].join("\n")))
    .toBe(false);
  expect(await seen([ROLLUP], pytest("pytest -q reports/tests/", "84 passed, 1 error in 2.35s"))).toBe(false);
  expect(await seen([ROLLUP], pytest("pytest -q reports/tests/", "84 passed, 1 skipped in 2.29s"))).toBe(false);
  expect(await seen([ROLLUP], pytest("pytest -q reports/tests/", "no tests ran in 0.12s"))).toBe(false);
  expect(await seen([ROLLUP], pytest("pytest -q reports/tests/", ""))).toBe(false);
});

const COUPON = "apps/web/src/checkout/coupon.test.ts";
const vitest = (command: string, tests: string, files = "Test Files  6 passed (6)") => runStep("web", "Unit tests", [command], [
  "", " RUN  v2.1.8", "", "·························", "", ` ${files}`, `      ${tests}`, "   Start at  04:12:44",
  "   Duration  1.84s (transform 412ms, setup 0ms, collect 1.20s, tests 210ms, environment 1ms, prepare 702ms)", "",
]);

test("a vitest dot-reporter run covers the changed file by its directory", async () => {
  expect(await seen([COUPON], vitest("cd apps/web && bunx vitest run --reporter=dot src/checkout/", "Tests  25 passed (25)"))).toBe(true);
  expect(await seen([COUPON], vitest("bunx vitest run --reporter dot apps/web/src/checkout", "Tests  25 passed (25)"))).toBe(true);
});

test("vitest without a covering path, or with failures, skips or a name filter, is not evidence", async () => {
  expect(await seen([COUPON], vitest("cd apps/web && bunx vitest run --reporter=dot", "Tests  25 passed (25)"))).toBe(false);
  expect(await seen([COUPON], vitest("cd apps/web && bunx vitest run --reporter=dot src/cart/", "Tests  25 passed (25)"))).toBe(false);
  expect(await seen([COUPON], vitest("cd apps/web && bunx vitest run --reporter=dot src/checkout/", "Tests  1 failed | 24 passed (25)",
    "Test Files  1 failed | 5 passed (6)"))).toBe(false);
  expect(await seen([COUPON], vitest("cd apps/web && bunx vitest run --reporter=dot src/checkout/", "Tests  24 passed | 1 skipped (25)"))).toBe(false);
  expect(await seen([COUPON], vitest("cd apps/web && bunx vitest run --reporter=dot src/checkout/ -t coupon", "Tests  4 passed | 21 skipped (25)")))
    .toBe(false);
});

const POSTING = "services/ledger/internal/posting/posting_test.go";
const go = (command: string, output: string[]) => runStep("go", "Test", [command], output);
const okLines = ["ok  \tgithub.com/owner/name/services/ledger/internal/posting\t0.412s",
  "ok  \tgithub.com/owner/name/services/ledger/internal/rollup\t0.188s",
  "?   \tgithub.com/owner/name/services/ledger/internal/testutil\t[no test files]"];

test("go test names each package it passed under the covering path", async () => {
  expect(await seen([POSTING], go("go test -race -count=1 ./internal/...", okLines))).toBe(true);
  expect(await seen([POSTING], go("go test -race -count=1 ./...", okLines))).toBe(true);
  expect(await seen([POSTING], go("go test ./internal/posting", okLines.slice(0, 1)))).toBe(true);
});

test("go test without a path, a passing line for the package, or a clean run is not evidence", async () => {
  expect(await seen([POSTING], go("go test -race -count=1", ["ok  \tgithub.com/owner/name/services/ledger\t0.020s"]))).toBe(false);
  expect(await seen([POSTING], go("go test -race -count=1 ./cmd/...", okLines))).toBe(false);
  expect(await seen([POSTING], go("go test ./internal", okLines))).toBe(false);
  expect(await seen([POSTING], go("go test -race -count=1 ./...", okLines.slice(1)))).toBe(false);
  expect(await seen([POSTING], go("go test -run TestPostEntry ./...", okLines))).toBe(false);
  expect(await seen([POSTING], go("go test -race -count=1 ./...", [okLines[0]!, "--- FAIL: TestRollupCarriesCents (0.00s)",
    "    rollup_test.go:41: got 1999, want 2000", "FAIL", "FAIL\tgithub.com/owner/name/services/ledger/internal/rollup\t0.188s", "FAIL",
    "##[error]Process completed with exit code 1."]))).toBe(false);
});

test("jest and bun test summaries count only for the paths they were given", async () => {
  const invoice = "packages/billing/src/invoice.test.ts";
  const jest = (command: string, tests: string) => runStep("node", "Jest", [command],
    ["Test Suites: 4 passed, 4 total", `Tests:       ${tests}`, "Snapshots:   0 total", "Time:        3.112 s"]);
  expect(await seen([invoice], jest("npx jest --ci --reporters=summary src/", "31 passed, 31 total"))).toBe(true);
  expect(await seen([invoice], jest("npx jest --ci --reporters=summary", "31 passed, 31 total"))).toBe(false);
  expect(await seen([invoice], jest("npx jest --ci --reporters=summary src/", "1 skipped, 30 passed, 31 total"))).toBe(false);
  const bun = (command: string, counts: string[]) => runStep("bun", "Bun tests", [command], ["bun test v1.2.19 (aad3abea)", "", ...counts,
    "Ran 31 tests across 4 files. [212.00ms]"]);
  expect(await seen([invoice], bun("bun test ./packages/billing", [" 31 pass", " 0 fail", " 77 expect() calls"]))).toBe(true);
  expect(await seen([invoice], bun("bun test", [" 31 pass", " 0 fail", " 77 expect() calls"]))).toBe(false);
  expect(await seen([invoice], bun("bun test ./packages/billing", [" 30 pass", " 1 fail", " 77 expect() calls"]))).toBe(false);
});

test("a pytest command echoed with gh's caret colour codes is still read", async () => {
  const log = runStep("Verify app-a (Python)", "Run tests",
    ["^[[36;1mif [ ! -d reports/tests ]; then^[[0m", "^[[36;1m  exit 1^[[0m", "^[[36;1mfi^[[0m", "^[[36;1mpython -m pytest reports/tests/ -q^[[0m"],
    ["........................................................................ [ 98%]", "1391 passed, 84 warnings in 41.21s"]);
  expect(await seen([ROLLUP], log)).toBe(true);
});
