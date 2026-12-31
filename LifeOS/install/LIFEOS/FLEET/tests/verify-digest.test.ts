import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { proves, verification, verifyCommand, type VerifyPlan } from "../lib/verify";
import { compactCommand } from "../lib/verify-digest";

let root: string;
const file = "apps/web/server/cart.test.mjs";
beforeEach(() => {
  root = mkdtempSync(join(import.meta.dir, ".digest-"));
  mkdirSync(join(root, "apps/web/server/node_modules/.bin"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function fixture(runner: "vitest" | "jest" | "node") {
  const plan: VerifyPlan = { sha: "a".repeat(40), targets: { [file]: { runner, dir: "apps/web", packageDir: "apps/web/server" } } };
  const command = verifyCommand(file, plan);
  const events = join(root, "events.jsonl");
  function collect(output: string, exit: number) {
    const call = { type: "tool_use", name: "Bash", id: "run", input: { command } };
    const reply = { type: "tool_result", tool_use_id: "run", exit_code: exit, content: output };
    writeFileSync(events, [call, reply].map((block, i) => JSON.stringify({
      type: i ? "user" : "assistant", message: { content: [block] },
    })).join("\n"));
    return verification(events, [file], plan, { verdict: "success" });
  }
  function run(expectedExit = 0) {
    const result = Bun.spawnSync(["bash", "-c", command], { cwd: root,
      // Keep Node's TAP reporter in process even on hosts that deny child IPC.
      env: { PATH: process.env.PATH, RESULT: String(expectedExit),
        ...(runner === "node" && { NODE_OPTIONS: "--experimental-test-isolation=none" }) } });
    expect(result.exitCode).toBe(expectedExit);
    expect(result.stdout.length + result.stderr.length).toBeLessThan(1024);
    expect(result.stderr.length).toBe(0);
    return result.stdout.toString();
  }
  return { plan, run, collect };
}

for (const runner of ["vitest", "jest"] as const) {
  test(`${runner} reduces a 68 KiB+ report before Bash records it and preserves the exit`, () => {
    const { plan, run, collect } = fixture(runner);
    const suite = { name: join(root, file), status: "passed",
      assertionResults: [{ status: "passed", title: "cart ".repeat(14000) }, { status: "passed" }] };
    const report = { success: true, numTotalTests: 2, numPassedTests: 2, numFailedTests: 0,
      numPendingTests: 0, numTodoTests: 0, testResults: [suite] };
    const json = JSON.stringify(report);
    expect(Buffer.byteLength(json)).toBeGreaterThan(68 * 1024);
    const path = join(root, "apps/web/report.json");
    writeFileSync(path, json);
    writeFileSync(join(root, "apps/web/server/node_modules/.bin", runner),
      '#!/bin/sh\ncat report.json >&2\ncat report.json\nexit "$RESULT"\n', { mode: 0o755 });

    const output = run();
    const digest = JSON.parse(output);
    expect(digest).toMatchObject({ file, success: true, total: 2, passed: 2, failed: 0, skipped: 0, todo: 0 });
    const proof = collect(output, 0);
    expect(proof.status).toBe("pass");
    expect(proof.checks[0]).toMatchObject({ output: "2 passed", reportedFile: file });
    expect(proves([file], proof.checks, plan)).toBe(true);
    expect(collect(run(7), 7).status).toBe("fail");
    for (const change of [{ file: "other.test.mjs" }, { success: false }, { total: 1 }, { passed: 0, total: 0 },
      { failed: 1 }, { skipped: 1 }, { todo: 1 }, { todo: undefined }, { passed: "2" }]) {
      expect(collect(JSON.stringify({ ...digest, ...change }), 0).status).toBe("fail");
    }
    for (const bad of [output + output, output.trim().slice(0, -1), "<persisted-output>" + output, json]) {
      expect(collect(bad, 0).status).toBe("fail");
    }
    for (const change of [
      { success: false }, { numFailedTests: 1 }, { numPendingTests: 1 }, { numTodoTests: 1 }, { numTotalTests: 3 },
      { testResults: [suite, suite] }, { testResults: [] }, { testResults: [{ ...suite, name: join(root, "other", file) }] },
      { testResults: [{ ...suite, status: "failed" }] }, { testResults: [{ ...suite, assertionResults: [] }] },
      { testResults: [{ ...suite, assertionResults: [{ status: "passed" }, { status: "pending" }] }] },
    ]) {
      writeFileSync(path, JSON.stringify({ ...report, ...change }));
      expect(collect(run(), 0).status).toBe("fail");
    }
    for (const malformed of [json.slice(0, -1), json + json, output]) {
      writeFileSync(path, malformed);
      expect(collect(run(), 0).status).toBe("fail");
    }
  });
}

test("the exact Node command reduces large TAP, rejects skips and retains failures", () => {
  const { run, collect } = fixture("node");
  const source = 'import test from "node:test";\ntest("cart", () => console.log("x".repeat(70000)));\n';
  writeFileSync(join(root, file), source);
  const output = run();
  expect(collect(output, 0)).toMatchObject({ status: "pass", checks: [{ output: "1 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo" }] });
  writeFileSync(join(root, file), source + 'test.skip("tax", () => {});');
  expect(collect(run(), 0).status).toBe("fail");
  writeFileSync(join(root, file), source + 'test("tax", () => { throw Error("failed") });');
  expect(collect(run(1), 1).status).toBe("fail");
});

test("incomplete, duplicate and contradictory TAP counts cannot prove a pass", () => {
  const { collect } = fixture("node");
  const summary = "# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0";
  function status(tap: string) {
    writeFileSync(join(root, "report.tap"), tap);
    const result = Bun.spawnSync(["bash", "-c", compactCommand("cat report.tap", file)], { cwd: root });
    expect(result.exitCode).toBe(0);
    return collect(result.stdout.toString(), 0).status;
  }
  expect(status(summary)).toBe("pass");
  for (const bad of [summary.slice(0, -1), summary + "\n# fail 1", summary + "\n" + summary,
    summary.replace("# tests 2", "# tests 3"), summary.replace("# pass 2", "# pass 0") + "\n# 2 passed"]) {
    expect(status(bad)).toBe("fail");
  }
});

test("reverse JSON needs real failed assertions and internally consistent counts", async () => {
  const { digestSummary } = await import("../lib/verify-digest");
  const cmd = 'root=$(pwd -P); ' + compactCommand("cat report.json", undefined, true);
  const suite = { name: join(root, file), status: "failed", assertionResults: [{ status: "failed", failureMessages: ["AssertionError: total mismatch"] }] };
  const report = { success: false, numTotalTests: 1, numPassedTests: 0, numFailedTests: 1,
    numPendingTests: 0, numTodoTests: 0, testResults: [suite] };
  function collect(value: unknown) {
    writeFileSync(join(root, "report.json"), JSON.stringify(value));
    const result = Bun.spawnSync(["bash", "-c", cmd], { cwd: root });
    return digestSummary(result.stdout.toString(), file, false, true);
  }
  expect(collect(report)).toEqual({ reportedFile: file, output: "0 pass, 1 fail", assertions: 1 });
  for (const failure of ["TypeError: getQty is not a function", "Cannot find module cart", "SyntaxError: unexpected token"]) {
    expect(collect({ ...report, testResults: [{ ...suite, assertionResults: [{ status: "failed", failureMessages: [failure] }] }] })).toMatchObject({ assertions: 0 });
  }
  for (const change of [{ success: true }, { numTotalTests: 2 }, { numPendingTests: 1 }, { testResults: [] },
    { testResults: [{ ...suite, assertionResults: [] }] }, { testResults: [{ ...suite, status: "passed" }] },
    { testResults: [{ ...suite, assertionResults: [...suite.assertionResults, { status: "skipped" }] }] },
    { testResults: [{ ...suite, name: join(root, "other.test.ts") }] }]) {
    expect(collect({ ...report, ...change }).reportedFile).toBeUndefined();
  }
});

test("node:test rejects a file load and counts only a real assertion, never a runtime exception", async () => {
  const { digestSummary } = await import("../lib/verify-digest");
  const command = compactCommand("node --test --test-reporter=tap ./" + file, file, true);
  const collect = (source: string) => {
    writeFileSync(join(root, file), source);
    const result = Bun.spawnSync(["bash", "-c", command], { cwd: root,
      env: { PATH: process.env.PATH, NODE_OPTIONS: "--experimental-test-isolation=none" } });
    expect(result.exitCode).toBe(1);
    return digestSummary(result.stdout.toString(), file, true, true);
  };
  const imports = 'import test from "node:test"; import assert from "node:assert/strict";';
  const assertion = 'test("total", () => assert.equal(1, 2));';
  const runtime = 'test("mock", () => ({}).getQty());';
  expect(collect(imports + assertion)).toMatchObject({ reportedFile: file, assertions: 1 });
  expect(collect(imports + assertion + runtime)).toMatchObject({ reportedFile: file, assertions: 1 });
  expect(collect(imports + runtime)).toMatchObject({ reportedFile: file, assertions: 0 });
  expect(collect(imports + 'import "./removed.mjs";').reportedFile).toBeUndefined();
  const counts = { file, success: false, total: 1, passed: 0, failed: 1, skipped: 0, todo: 0, cancelled: 0 };
  expect(digestSummary(JSON.stringify(counts), file, true, true).reportedFile).toBeUndefined();
  // With process isolation, a module-load error appears as a failed file with a complete TAP summary.
  writeFileSync(join(root, "load.tap"), [
    "TAP version 13", "not ok 1 - " + file, "  ---", "  failureType: 'testCodeFailure'",
    "  error: 'test failed'", "  code: 'ERR_TEST_FAILURE'", "  ...", "1..1",
    "# tests 1", "# pass 0", "# fail 1", "# cancelled 0", "# skipped 0", "# todo 0",
  ].join("\n"));
  const load = Bun.spawnSync(["bash", "-c", compactCommand("cat load.tap", file, true)], { cwd: root });
  expect(digestSummary(load.stdout.toString(), file, true, true).reportedFile).toBeUndefined();
});
