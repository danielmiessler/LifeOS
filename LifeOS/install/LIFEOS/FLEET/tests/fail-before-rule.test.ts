import "./offline";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Unit } from "../lib/ledger";
import { beforeCommand, proves, verification, verificationReport, verifyCommand, type VerifyPlan } from "../lib/verify";

let root: string;
const file = "apps/web/server/cart.test.mjs";
const second = "apps/web/server/tax.test.mjs";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-fail-before-")));
  writeFileSync(join(mkdir("work"), "../reverse-ok"), `${"a".repeat(40)}:${"b".repeat(40)}\n`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function mkdir(path: string) {
  mkdirSync(join(root, path), { recursive: true });
  return join(root, path);
}

type Runner = "vitest" | "bun" | "node" | "playwright";
type Reply = { output: string; exit: number };
type Side = (path: string, command: string, checkout: "work" | "before") => Reply;

function planFor(runner: Runner, files: string[]): VerifyPlan {
  return { sha: "a".repeat(40), targets: Object.fromEntries(files.map(f => [f, { runner, dir: dirname(dirname(f)), packageDir: dirname(f) }])),
    close: { proofClass: "logic", need: "fail-before", fix: "b".repeat(40), workers: ["shop"], paths: ["apps/web/cart.ts"],
      locations: Object.fromEntries(files.map(f => [f, { line: 1, mocks: [] }])) } };
}

function shell(command: string): Reply {
  const run = Bun.spawnSync(["bash", "-c", command], { cwd: join(root, "work"), env: { PATH: process.env.PATH } });
  return { output: (run.exitCode ? `Exit code ${run.exitCode}\n` : "") + run.stdout.toString() + run.stderr.toString(), exit: run.exitCode };
}

function verify(plan: VerifyPlan, sides: [string, Side, Side][], earlier: Parameters<typeof verification>[4] = []) {
  mkdir("before");
  const runs: [string, Reply][] = [];
  for (const [checkout, index] of [["work", 1], ["before", 2]] as const) for (const side of sides) {
    const path = side[0], command = index === 1 ? verifyCommand(path, plan) : beforeCommand(path, plan);
    mkdir(join(checkout, dirname(path)));
    runs.push([command, side[index](path, command, checkout)]);
  }
  const files = sides.map(s => s[0]);
  return { ...verification(record(runs), files, plan, { verdict: "success" }, earlier), plan, files, runs };
}
function record(runs: [string, Reply][]) {
  const events = join(root, "events.jsonl");
  writeFileSync(events, runs.flatMap(([command, reply], i) => [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", id: `run${i}`, input: { command } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `run${i}`, exit_code: reply.exit, content: reply.output }] } },
  ]).map(e => JSON.stringify(e)).join("\n"));
  return events;
}
const reversedRun = (runner: Runner, green: Side, red: Side) => verify(planFor(runner, [file]), [[file, green, red]]);
type Run = ReturnType<typeof verify>;
const proved = (run: Run) => {
  expect(run.reason).toBeUndefined();
  expect(run.status).toBe("pass");
  expect(proves(run.files, run.checks, run.plan)).toBe(true);
};
const refused = (run: Run) => {
  expect(run.status).toBe("fail");
  expect(proves(run.files, run.checks, run.plan)).toBe(false);
};
// A recorded check does not carry case names, so proves() cannot catch this one.
const uncovered = (run: Run) => expect(run.reason).toContain("did not cover the same cases");

const bun = (body: string): Side => (path, command, checkout) => {
  writeFileSync(join(root, checkout, path), 'import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";\nimport assert from "node:assert/strict";\n' + body);
  return shell(command);
};
const bunAssert = 'test("total", () => { expect(1).toBe(2); });\n';
const bunThrow = 'test("mock", () => { ({}).getQty(); });\n';
const bunSlow = 'test("slow", () => Bun.sleep(200), 10);\n';
const bunLazy = 'test("lazy", async () => { await import("./removed"); });\n';
const bunPass = 'test("total", () => {});\n';
const bunGreen = (...names: string[]) => bun(names.map(n => `test("${n}", () => {});\n`).join(""));

const node = (body: string): Side => (path, command, checkout) => {
  writeFileSync(join(root, checkout, path), 'import test, { after, afterEach, describe } from "node:test";\nimport assert from "node:assert/strict";\n' + body);
  return shell(command);
};
const nodeAssert = 'test("total", () => assert.equal(1, 2, "total should be two"));\n';
const nodeThrow = 'test("mock", () => ({}).getQty());\n';
const nodeSlow = 'test("slow", { timeout: 10 }, () => new Promise(r => setTimeout(r, 200)));\n';
const nodePass = 'test("total", () => assert.equal(1, 1));\n';
const nodeGreen = (...names: string[]) => node(names.map(n => `test("${n}", () => {});\n`).join(""));

// The real JSON reporter leaves uncaught errors and suite hooks out, so this stand-in prints them only for the second reporter.
function vitest(results: (true | string | string[])[], extra: { report?: object; suite?: object; banner?: string; exit?: number } = {}): Side {
  return (path, command, checkout) => {
    const failed = results.filter(r => r !== true).length;
    const app = mkdir(join(checkout, dirname(dirname(path))));
    writeFileSync(join(app, "report.json"), JSON.stringify({ numTotalTestSuites: 1, success: !failed, numTotalTests: results.length,
      numPassedTests: results.length - failed, numFailedTests: failed, numPendingTests: 0, numTodoTests: 0,
      testResults: [{ name: join(root, checkout, path), status: failed ? "failed" : "passed", message: "",
        assertionResults: results.map(r => r === true ? { status: "passed" } : { status: "failed", failureMessages: [r].flat() }), ...extra.suite }],
      ...extra.report }));
    writeFileSync(join(app, "banner.txt"), extra.banner ?? "");
    const bin = mkdir(join(checkout, dirname(path), "node_modules/.bin"));
    writeFileSync(join(bin, "vitest"), '#!/bin/sh\ncase "$*" in *--reporter=dot*) echo " RUN  v2.1.9";; esac\ncat report.json; echo\n' +
      `case "$*" in *--reporter=dot*) cat banner.txt >&2;; esac\nexit ${extra.exit ?? (failed ? 1 : 0)}\n`, { mode: 0o755 });
    return shell(command);
  };
}
const ASSERT = "AssertionError: expected 1 to be 2";
const THROWN = "TypeError: cart.total is not a function";
const TIMEOUT = "TestTimeoutError: Test timed out in 10ms.";

type Attempt = "passed" | "asserted" | "thrown" | "timedOut";
type Outcome = Attempt | string[] | { attempts: Attempt[] };
// Playwright colors its messages even when its output is piped.
const messages = { asserted: "Error: \u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).\u001b[22mtoBe\u001b[2m(\u001b[22m\u001b[32mexpected\u001b[39m\u001b[2m)\u001b[22m",
  thrown: "TypeError: boom", timedOut: "\u001b[31mTest timeout of 10ms exceeded.\u001b[39m" };
function playwright(results: Outcome[], options: { errors?: object[]; titles?: string[] } = {}): Side {
  return (path, _command, checkout) => {
    const spec = path.split("/").at(-1)!, errors = options.errors ?? [];
    const attempt = (r: Attempt | string[]) => r === "passed" ? { status: "passed", errors: [] }
      : { status: r === "timedOut" ? "timedOut" : "failed", errors: (Array.isArray(r) ? r : [messages[r]]).map(message => ({ message })) };
    const tests = (r: Outcome) => {
      const attempts = typeof r === "object" && "attempts" in r ? r.attempts.map(attempt) : [attempt(r)];
      const passes = attempts.filter(a => a.status === "passed").length;
      return { status: passes === attempts.length ? "expected" : passes ? "flaky" : "unexpected", results: attempts };
    };
    const count = (status: string) => results.filter(r => tests(r).status === status).length;
    const unexpected = count("unexpected"), flaky = count("flaky");
    const report = { config: { rootDir: join(root, checkout, dirname(path)) }, errors,
      stats: { expected: count("expected"), unexpected, skipped: 0, flaky },
      suites: results.length ? [{ title: spec, file: spec, specs: results.map((r, i) => ({ title: options.titles?.[i] ?? `case ${i}`, file: spec, tests: [tests(r)] })) }] : [] };
    const failed = unexpected || errors.length ? 1 : 0;
    return { output: `${failed ? "Exit code 1\n" : ""}${join(root, checkout)}\n${JSON.stringify(report)}`, exit: failed };
  };
}

test("vitest: one assertion beside a thrown error and a timeout proves the fix", () => {
  const run = reversedRun("vitest", vitest([true, true, true]), vitest([ASSERT, THROWN, TIMEOUT]));
  proved(run);
  expect(run.checks[0]!.before).toMatchObject({ assertions: 1, output: "0 pass, 3 fail" });
});

test("vitest refused: only timeouts, only thrown errors, a missing module or a load error, no tests", () => {
  const green = vitest([true, true]);
  for (const red of [[TIMEOUT, TIMEOUT], [THROWN, TIMEOUT], ["Cannot find module './cart'", THROWN]]) refused(reversedRun("vitest", green, vitest(red)));
  refused(reversedRun("vitest", green, vitest([], { suite: { status: "failed" }, report: { success: false }, exit: 1 })));
  refused(reversedRun("vitest", green, vitest([])));
});

test("vitest refused beside an assertion: an uncaught error, a suite hook, a file-level failure", () => {
  const green = vitest([true, true]);
  for (const extra of [{ banner: "\u23af\u23af\u23af Unhandled Errors \u23af\u23af\u23af\nError: stray\n" },
    { banner: "\u23af\u23af\u23af Failed Suites 1 \u23af\u23af\u23af\n FAIL  cart.test.mjs > group\n" }, { suite: { message: "teardown" } }]) {
    refused(reversedRun("vitest", green, vitest([ASSERT, true], extra)));
  }
  proved(reversedRun("vitest", green, vitest([ASSERT, true], { banner: "\u23af\u23af\u23af Failed Tests 1 \u23af\u23af\u23af\n" })));
});

test("vitest refused: a failure with the fix in place, and a sabotage run that did not undo the fix", () => {
  refused(reversedRun("vitest", vitest([true, ASSERT]), vitest([ASSERT, ASSERT])));
  const green = vitest([true, true]);
  refused(reversedRun("vitest", green, vitest([true, true])));
  // The reverse patch never applied, so the marker check ended the command before any test.
  refused(reversedRun("vitest", green, () => ({ output: "Exit code 1\n", exit: 1 })));
});

test("node:test: one assertion beside a thrown error and a timeout proves the fix", () => {
  const run = reversedRun("node", nodeGreen("total", "mock", "slow"), node(nodeAssert + nodeThrow + nodeSlow));
  proved(run);
  expect(run.checks[0]!.before).toMatchObject({ assertions: 1, output: "0 pass, 2 fail, 1 cancelled, 0 skipped, 0 todo" });
});

test("node:test: a throwing afterEach is a failure inside a test", () => {
  proved(reversedRun("node", nodeGreen("total", "other"), node(nodeAssert + 'test("other", () => {});\nafterEach(() => { throw new TypeError("teardown"); });\n')));
});

test("node:test refused: only a timeout, only a thrown error, a missing module, or a pass", () => {
  const green = node(nodePass);
  for (const body of [nodeSlow, nodeThrow, nodeThrow + nodeSlow, 'import "./removed.mjs";\n' + nodeAssert, nodePass]) {
    refused(reversedRun("node", green, node(body)));
  }
});

test("node:test refused beside an assertion: a late load error, an uncaught error, a file or suite hook, a suite body", () => {
  const later = 'test("later", () => new Promise(r => setTimeout(r, 60)));\n';
  for (const [green, body] of [
    [nodeGreen("total"), nodeAssert + 'await import("./never-present.mjs");\n'],
    [nodeGreen("total"), nodeAssert + 'throw new Error("boom at load");\n'],
    [nodeGreen("total", "later"), nodeAssert + later + 'setTimeout(() => { throw new Error("stray"); }, 10);\n'],
    [nodeGreen("total", "later"), nodeAssert + later + 'setTimeout(() => { Promise.reject(new Error("floating")); }, 10);\n'],
    [nodeGreen("total"), nodeAssert + 'after(() => { throw new Error("teardown"); });\n'],
    [nodeGreen("total"), 'describe("g", () => { after(() => { throw new Error("teardown"); }); ' + nodeAssert + "});\n"],
    [nodeGreen("total"), 'describe("g", () => { throw new Error("collect"); });\n' + nodeAssert],
  ] as const) refused(reversedRun("node", green, node(body)));
});

test("bun: one assertion beside a thrown error, a timeout and a module missing inside a test proves the fix", () => {
  const run = reversedRun("bun", bunGreen("mock", "total", "slow", "lazy"), bun(bunThrow + bunAssert + bunSlow + bunLazy));
  proved(run);
  expect(run.checks[0]!.before).toMatchObject({ assertions: 1, output: "4 fail" });
});

test("bun refused: only timeouts or thrown errors, a module that never loaded, no tests, a pass, or a failure with the fix in", () => {
  const green = bun(bunPass);
  for (const body of [bunSlow, bunThrow + bunSlow, 'import "./removed";\n' + bunAssert, "const nothing = 1;\n", bunPass,
    'test("total", () => { throw new Error("Expected: 2"); });\n']) {
    refused(reversedRun("bun", green, bun(body)));
  }
  refused(reversedRun("bun", bun(bunThrow), bun(bunAssert)));
});

test("bun refused beside an assertion: a file-level or describe-level hook, a load error", () => {
  for (const body of [bunAssert + 'afterAll(() => { throw new Error("teardown"); });\n',
    'describe("g", () => { afterAll(() => { throw new Error("teardown"); }); ' + bunAssert + "});\n", bunAssert + 'await import("./never-present");\n']) {
    refused(reversedRun("bun", bunGreen("total"), bun(body)));
  }
});

test("bun: an assertion with a custom message counts, and so does one beside a teardown throw", () => {
  for (const assertion of ['expect(1, "total should be two").toBe(2)', 'expect(false, "flag should be set").toBeTruthy()',
    'expect([1], "one line").toHaveLength(2)', 'expect({ a: 1 }, "same cart").toEqual({ a: 2 })', 'expect(() => {}, "must throw").toThrow()',
    'assert.equal(1, 2, "total should be two")', 'expect(1, "changed").not.toBe(1)', 'expect({ a: 1 }, "changed").not.toEqual({ a: 1 })',
    'expect("abc", "has x").toContain("x")', 'expect({}, "has b").toHaveProperty("b")', 'expect(1, "empty").toBeNull()', 'expect({ id: 1 }, "missing user").toBeNull()', 'expect({ a: { b: [1, 2] } }, "empty").toBeUndefined()',
    'expect([{ id: 1 }], "find user").toContainEqual({ id: 2 })', 'expect([{ id: 1 }], "one of").toContain({ id: 2 })',
    'expect(mock(), "saved").toHaveBeenCalled()', 'expect(mock(), "saved two").toHaveBeenCalledWith(2)']) {
    proved(reversedRun("bun", bunGreen("total"), bun(`test("total", () => { ${assertion}; });\n`)));
  }
  proved(reversedRun("bun", bunGreen("total"), bun(bunAssert + 'afterEach(() => { throw new TypeError("teardown"); });\n')));
});

test("bun refused: a thrown error whose own text reads like a matcher's Expected and Received lines", () => {
  for (const message of ["Bad response\\nExpected integer, got null", "Bad response\\nReceived null", "Bad response\\nExpected: integer",
    "Bad response\\n\\nExpected integer, got null"]) {
    refused(reversedRun("bun", bunGreen("total"), bun(`test("total", () => { throw new Error("${message}"); });\n`)));
  }
});

test("playwright: a retried test counts when every attempt fails an assertion, and a flaky one is refused", () => {
  const green = playwright(["passed", "passed"]);
  const always: Outcome = { attempts: ["asserted", "asserted"] };
  proved(reversedRun("playwright", playwright(["passed"]), playwright([always])));
  proved(reversedRun("playwright", green, playwright([always, { attempts: ["asserted", "thrown"] }])));
  for (const red of [{ attempts: ["asserted", "thrown"] }, { attempts: ["timedOut", "asserted"] }, { attempts: ["thrown", "thrown"] }] as Outcome[]) {
    refused(reversedRun("playwright", playwright(["passed"]), playwright([red])));
  }
  refused(reversedRun("playwright", green, playwright([always, { attempts: ["asserted", "passed"] }])));
});

test("playwright: one assertion beside a thrown error and a timeout proves the fix", () => {
  const run = reversedRun("playwright", playwright(["passed", "passed", "passed"]), playwright(["thrown", "asserted", "timedOut"]));
  proved(run);
  expect(run.checks[0]!.before).toMatchObject({ assertions: 1, output: "3 failed" });
});

test("playwright: an assertion beside a teardown throw, or behind a custom message, counts", () => {
  const green = playwright(["passed"]);
  const custom = "Error: total should be two\n\n\u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).\u001b[22mtoBe\u001b[2m(\u001b[22m\u001b[32mexpected\u001b[39m\u001b[2m) // Object.is equality\u001b[22m\n\nExpected: 2\nReceived: 1";
  for (const errors of [[messages.asserted, "TypeError: teardown"], ["TypeError: teardown", messages.asserted], [custom]]) {
    proved(reversedRun("playwright", green, playwright([errors])));
  }
  refused(reversedRun("playwright", green, playwright([["TypeError: boom expect(x).toBe(1)\n\n> 5 | throw new TypeError('expect(x).toBe(1)')"]])));
});

test("playwright refused: only timeouts or thrown errors, a load error, no tests, a pass, or a failure with the fix in", () => {
  const green = playwright(["passed", "passed"]);
  for (const red of [playwright(["timedOut", "timedOut"]), playwright(["thrown", "timedOut"]), playwright([], { errors: [{ message: "Cannot find module" }] }),
    playwright(["asserted", "passed"], { errors: [{ message: "SyntaxError: unexpected token" }] }), playwright([]), green]) {
    refused(reversedRun("playwright", green, red));
  }
  refused(reversedRun("playwright", playwright(["passed", "thrown"]), playwright(["asserted", "asserted"])));
});

test("vitest: an assertion beside a teardown throw in one test counts", () => {
  proved(reversedRun("vitest", vitest([true]), vitest([[ASSERT, "TypeError: teardown"]])));
});

test("the reversed run covers the cases main ran, and the one that fails an assertion passed there", () => {
  uncovered(reversedRun("bun", bun(bunPass), bun(bunThrow + bunAssert + bunSlow + bunLazy)));
  uncovered(reversedRun("vitest", vitest([true, true]), vitest([ASSERT, true, true])));
  uncovered(reversedRun("node", nodeGreen("total"), node(nodeAssert + 'test("new", () => {});\n')));
  uncovered(reversedRun("playwright", playwright(["passed"], { titles: ["total"] }), playwright(["asserted"], { titles: ["another"] })));
});

test("one file's assertion carries files that pass or only throw with the fix out, and each file still runs cleanly", () => {
  const two = (a: [Side, Side], b: [Side, Side]) => verify(planFor("bun", [file, second]), [[file, ...a], [second, ...b]]);
  const asserting: [Side, Side] = [bunGreen("total"), bun(bunAssert)];
  proved(two(asserting, [bun(bunPass), bun(bunPass)]));
  proved(two([bun(bunPass), bun(bunPass)], asserting));
  proved(two(asserting, [bunGreen("mock"), bun(bunThrow)]));
  proved(two(asserting, [bunGreen("slow"), bun(bunSlow)]));
  refused(two([bun(bunPass), bun(bunPass)], [bun(bunPass), bun(bunPass)]));
  refused(two([bunGreen("mock"), bun(bunThrow)], [bun(bunPass), bun(bunPass)]));
  refused(two(asserting, [bunGreen("total"), bun('import "./removed";\n' + bunAssert)]));
  refused(two(asserting, [bun(bunThrow), bun(bunPass)]));
  proved(verify(planFor("node", [file, second]), [[file, nodeGreen("total"), node(nodeAssert)], [second, nodeGreen("slow"), node(nodeSlow)]]));
  proved(verify(planFor("vitest", [file, second]), [[file, vitest([true]), vitest([ASSERT])], [second, vitest([true]), vitest([true])]]));
  proved(verify(planFor("playwright", [file, second]), [[file, playwright(["passed"]), playwright(["asserted"])], [second, playwright(["passed"]), playwright(["passed"])]]));
});

test("over several packages the assertion may come from any of them, and none anywhere is refused at the last", () => {
  const web = "apps/web/server/cart.test.mjs", api = "apps/api/server/tax.test.mjs";
  const plan = planFor("bun", [web, api]);
  const first = verify(plan, [[web, bun(bunPass), bun(bunPass)]]);
  proved(first);
  const last = verify(plan, [[api, bun(bunPass), bun(bunAssert)]], first.checks);
  proved(last);
  expect(proves([web, api], [...first.checks, ...last.checks], plan)).toBe(true);
  const none = verify(plan, [[api, bun(bunPass), bun(bunPass)]], first.checks);
  expect(none.status).toBe("fail");
  expect(proves([web, api], [...first.checks, ...none.checks], plan)).toBe(false);
});

test("the close comment claims only the files that failed an assertion with the fix out", () => {
  const third = "apps/web/server/tip.test.mjs";
  const run = verify(planFor("bun", [file, second, third]), [[file, bunGreen("total"), bun(bunAssert)],
    [second, bun(bunPass), bun(bunPass)], [third, bunGreen("mock"), bun(bunThrow)]]);
  proved(run);
  const close = { ...run.plan.close!, proofVersion: 3, policyId: "f".repeat(64), noDeploy: true };
  const unit = { key: "owner/shop#1", state: "verified", deploy: { fix: close.fix, checks: [], builds: [] },
    triage: { verifyPr: "https://github.com/owner/shop/pull/2", evidence: { verifySource: "explicit-pr", files: run.files, verifyPlan: { ...run.plan, close } } },
    attempts: [{ runId: "verify-1", verification: { sha: run.sha, status: run.status, checks: run.checks } }] } as unknown as Unit;
  const lines = verificationReport(unit).split("\n").filter(l => l.startsWith("- `"));
  expect(lines).toHaveLength(3);
  expect(lines[0]).toEndWith("Sabotage after clean reverse-apply exited 1 with 1 fail.");
  expect(lines[1]).toEndWith("exited 0 with 1 pass, 0 fail. It still passed without the fix, so it is no part of the proof.");
  expect(lines[2]).toEndWith("exited 1 with 1 fail. None of those failures was an assertion, so it is no part of the proof.");
});

test("a recorded reversed run keeps its older command spelling on replay, which no new run may use", () => {
  const plan = planFor("node", [file]);
  const run = verify(plan, [[file, nodeGreen("total"), node(nodeAssert)]]);
  const older = [{ ...run.checks[0]!, before: { ...run.checks[0]!.before!, command: beforeCommand(file, plan, "every") } }];
  expect(older[0]!.before.command).not.toBe(run.checks[0]!.before!.command);
  expect(proves([file], older, plan)).toBe(true);
  const [main, reversed] = run.runs as [[string, Reply], [string, Reply]];
  const replayed = (command: string) => verification(record([main, [command, reversed[1]]]), [file], plan, { verdict: "success" });
  expect(replayed(beforeCommand(file, plan)).status).toBe("pass");
  expect(replayed(older[0]!.before.command)).toMatchObject({ status: "fail", reason: "no test proof: expected pass on main and failure with the fix reversed" });
  // Ledger entries hold these exact bytes. A new hash here breaks replay of recorded proofs.
  for (const [runner, hash] of [["node", "8f9215780be0c15e339609252467f0b993c74a201b075bb6aa6dd99d0e10e13f"],
    ["vitest", "ee85ee5958aa0f871e885544113dd20e1baa71e5ae32d78cb8689d07c4db614f"],
    ["jest", "4cadfe7a804e0e0856bcebebfa31adebf1cbffe37896788a5bde5422c741ae09"]] as const) {
    const command = beforeCommand(file, { ...plan, targets: { [file]: { runner, dir: "apps/web", packageDir: "apps/web/server" } } }, "every");
    expect(createHash("sha256").update(command).digest("hex")).toBe(hash);
  }
});
