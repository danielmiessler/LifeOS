/** Only test paths travel from issue/PR prose into the read-only worker's instructions. */
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { PRINCIPAL_MACHINE, PROOF_VERSION, acceptedDeploy, confirmsDeploy, matchesDeploy, pinLabel, testAsset, validWalk, walkDeploy, localCommandFor, type ProofConfig, type ClosePlan } from "./close-proof";
import { assertionError, assertionMessage, compactCommand, digestSummary, type Reversed } from "./verify-digest";
import { redactSecretValues } from "../../../hooks/lib/egress-shapes";
import { failureSummary, type Evidence, type Unit } from "./ledger";
import { packageRunner, type TestRunner } from "./test-runner";
import { safeDataName, testDataFor, type TestData } from "../jobs/check-recipe";

export function testPath(path: string): boolean {
  return /^[\w@.-]+(?:\/[\w@.-]+)*\.[cm]?[jt]sx?$/i.test(path)
    && !path.split("/").some(part => part === "." || part === "..")
    && /[._-](?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|tests?|e2e)\//i.test(path);
}

/** The tests a merged PR committed: the ones it names, else its test files. A helper beside them proves nothing alone. */
export function committedTests(paths: string[], named: string[] = []): string[] {
  const tests = paths.filter(testPath);
  const chosen = tests.filter(path => named.some(name => path === name || path.endsWith(`/${name}`)));
  if (chosen.length) return chosen;
  const files = tests.filter(path => /[._-](?:test|spec)\.[cm]?[jt]sx?$/i.test(path));
  return files.length ? files : tests;
}

export function namedTests(text: string): string[] {
  const paths = text.match(/(?<![\w./-])(?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[cm]?[jt]sx?\b/gi) ?? [];
  return [...new Set(paths.map(p => p.replace(/^\.\//, "")).filter(testPath))];
}

/** Resolve only whole segments. A PR diff cannot disambiguate the tree at the recorded commit. */
export function resolveTests(names: string[], tree: Set<string>): { files: string[]; reason?: string } {
  const files = new Set<string>();
  const paths = [...tree];
  for (const name of names) {
    const matches = tree.has(name) ? [name] : paths.filter(path => path.endsWith(`/${name}`));
    if (!matches.length) return { files: [], reason: `No tracked test on origin/main matches ${name}` };
    if (matches.length > 1) return { files: [], reason: `Ambiguous test path ${name} matches ${matches.length} tracked files on origin/main` };
    const file = matches[0]!;
    if (!testPath(file)) return { files: [], reason: `Unsafe tracked test path for ${name}` };
    files.add(file);
  }
  return { files: [...files] };
}

// Node is selected by a test's imports, never by package discovery or quality's runner selection.
type VerifyRunner = TestRunner | "node";
const verifyRunners: Record<VerifyRunner, string> = {
  bun: "bun test",
  node: "node --test",
  jest: "--runTestsByPath",
  vitest: "run --reporter=json",
  playwright: "test --reporter=json",
};
type Target = { dir: string; runner: VerifyRunner; packageDir?: string; localApp?: string[]; testData?: string[] };
export type VerifyPlan = { sha: string; close?: ClosePlan; targets: Record<string, Target> };

/** One package per worktree, in first-file order. Config directories can span package boundaries. */
export function verifyLayout(plan: VerifyPlan, files = Object.keys(plan.targets), index = 0) {
  const packages = new Map<string, string[]>();
  for (const file of files) {
    const target = plan.targets[file]!;
    const pkg = target.packageDir ?? target.dir;
    if (!packages.has(pkg)) packages.set(pkg, []);
    packages.get(pkg)!.push(file);
  }
  const entry = [...packages][index];
  if (!entry) return { reason: "Verification has no targets" };
  const [packageDir, selected] = entry;
  const targets = selected.map(file => plan.targets[file]!);
  const viteDirs = [...new Set(targets.filter(t => t.runner === "vitest").map(t => t.dir))];
  return { packageDir, files: selected, viteDirs, multiPackage: packages.size > 1, hasNext: index + 1 < packages.size };
}

export function importedRunner(file: string, source: string): VerifyRunner | undefined {
  const parser = new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" });
  try {
    const imports = parser.scanImports(source);
    if (imports.some(entry => entry.path === "node:test" || entry.path === "test")) return "node";
    for (const entry of imports) {
      switch (entry.path) {
        case "vitest": return "vitest";
        case "bun:test": return "bun";
        case "@jest/globals": case "jest": return "jest";
        case "@playwright/test": case "playwright/test": return "playwright";
      }
    }
  } catch { /* A file the scanner cannot parse still gets the package's runner. */ }
}

const configNames = (base: string) => ["ts", "mts", "js", "mjs", "cts", "cjs"].map(ext => `${base}.${ext}`);
const defaultConfigs: Partial<Record<VerifyRunner, string[]>> = {
  vitest: [
    ...configNames("vitest.config"), ...configNames("vite.config"),
    ...configNames("vitest.workspace"), ...configNames("vitest.projects"),
    "vitest.workspace.json", "vitest.projects.json",
  ],
  playwright: configNames("playwright.config"),
  jest: ["ts", "js", "mjs", "cjs"].map(ext => `jest.config.${ext}`),
};

function nearestDir(file: string, tree: Set<string>, names: string[]): string | undefined {
  for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
    if (names.some(name => tree.has(posix.join(dir, name)))) return dir;
    if (dir === ".") return;
  }
}

/** Read only tracked blobs from the same commit as the tree. Never walk above the checkout. */
export async function planTests(sha: string, files: string[], tree: Set<string>, read: (path: string) => Promise<string>, app?: ProofConfig["localApp"], testData?: TestData[]): Promise<VerifyPlan> {
  const targets: VerifyPlan["targets"] = {};
  const packages = new Map<string, VerifyRunner>();
  for (const file of files) {
    const packageDir = nearestDir(file, tree, ["package.json"]);
    let runner = importedRunner(file, await read(file));
    if (!runner && packageDir) {
      runner = packages.get(packageDir) ?? packageRunner(await read(posix.join(packageDir, "package.json")));
      packages.set(packageDir, runner);
    }
    runner ??= "bun";
    const configs = defaultConfigs[runner];
    const configDir = configs && nearestDir(file, tree, configs);
    const pkg = packageDir ?? ".";
    const dir = configDir ?? pkg;
    targets[file] = dir === pkg ? { dir, runner } : { dir, runner, packageDir: pkg };
    const start = runner === "playwright" && localCommandFor(file, app);
    if (start && tree.has(start[0]!)) targets[file]!.localApp = start;
    const data = testDataFor(testData, [pkg, file]);
    if (data.length) targets[file]!.testData = data.map(d => d.name);
  }
  return { sha, targets };
}

const missingRunner = (runner: VerifyRunner) => `No executable ${runner} in package or root node_modules/.bin`;

/** Dependencies exist on the worker, not in the tracked tree. Check both the executable
 * and its symlink destination there. Only a missing binary permits trying the root. */
function localCommand({ dir, runner, packageDir = dir }: Target, args: string, digest: boolean, requireAssertions: boolean, red: Reversed): string {
  const modules = packageDir === "." ? ["node_modules"] : [`${packageDir}/node_modules`, "node_modules"];
  const bins = modules.map(path => `"$root"/${path}/.bin/${runner}`).join(" ");
  const allowed = modules.map(path => `"$root"/${path}/*`).join("|");
  const cd = dir === "." ? "" : `cd ./${dir} && `;
  const header = runner === "jest" ? "" : `printf '%s\\n' "$root" && `;
  const launch = digest ? compactCommand(`"$bin" ${args}`, undefined, requireAssertions, red) + "; exit $?"
    : `${header}exec "$bin" ${args}; exit 1`;
  return `(root=$(pwd -P) && ${cd}for bin in ${bins}; do [ -f "$bin" ] && [ -x "$bin" ] || continue; ` +
    `case "$(realpath "$bin")" in ${allowed}) ${launch};; esac; done; ` +
    `echo '${missingRunner(runner)}'; exit 127)`;
}

const dataMissing = /^Test data \S+ (?:is missing|could not be copied) on \S+$/m;

/** The command reaches briefs, records and public comments, so it names each data set and leaves the copying to the
 *  script the box's supervisor wrote for it (jobs/claude-play.ts). Each invocation gets its own copy, so the main run
 *  and the reversed run never share one. A missing set stops it before the test, with exit 127, which proves nothing. */
function withTestData(data: Target["testData"], command: string): string {
  if (!data?.length) return command;
  const steps = data.map(name => {
    if (!safeDataName(name)) throw new Error("Invalid test data in the verification plan");
    const use = `"$FLEET_TEST_DATA/${name}/use"`;
    return `[ -f ${use} ] || { echo "Test data ${name} is missing on $(uname -n)"; exit 127; }; . ${use};`;
  });
  return `(${steps.join(" ")} ${command})`;
}

/** "legacy" (before digests) and "every" (a reversed run judged on all its failures) are spellings only replay reads. */
export type CommandFormat = "digest" | "legacy" | "red" | "every";
export function verifyCommand(file: string, plan: VerifyPlan, format: CommandFormat = "digest"): string {
  return withTestData(plan.targets[file]?.testData, testCommand(file, plan, format));
}

function testCommand(file: string, plan: VerifyPlan, format: CommandFormat): string {
  const target = plan.targets[file];
  if (!testPath(file) || !target || !Object.hasOwn(verifyRunners, target.runner) ||
      [target.dir, target.packageDir ?? "."].some(dir => dir !== "." && !file.startsWith(`${dir}/`))) {
    throw new Error(`Invalid verification target for ${file}`);
  }
  const { dir, runner } = target;
  const relative = dir === "." ? file : file.slice(dir.length + 1);
  const digest = format !== "legacy" && runner !== "playwright" && runner !== "bun";
  const red: Reversed = format === "red" ? (runner === "vitest" ? "vitest" : true) : format === "every" && "every";
  const run = `${digest && runner === "jest" ? "--json " : ""}${verifyRunners[runner]}${red === "vitest" ? " --reporter=dot" : ""} ./${relative}`;
  if (runner !== "bun" && runner !== "node") {
    const command = localCommand(target, run, digest, !!plan.close, red);
    if (target.localApp?.some(arg => !/^[\w@./=-]+$/.test(arg))) throw new Error("Invalid local app command");
    const wrapper = target.localApp?.join(" ");
    return wrapper ? `(${target.localApp![0]!.includes("/") ? "" : "./"}${wrapper} bash -c '${command.replaceAll("'", "'\\''")}')` : command;
  }
  // Keep cd and pipefail local to this invocation. The worker reuses its shell.
  const cd = dir === "." ? "" : `cd ${dir.startsWith("-") ? "./" : ""}${dir} && `;
  if (runner === "node" && digest) return `(${cd}${compactCommand(`node --test --test-reporter=tap ./${relative}`, file, !!red, red)})`;
  return cd ? `(${cd}${run})` : run;
}

// What git prints when a patch no longer fits the files. Any other failure says nothing about the fix.
const applyConflict = "^error: (patch failed: .*:[0-9]+|.*: (patch does not apply|No such file or directory|already exists in working directory)|" +
  "the patch applies to .*, which does not match the current contents\\.|removal patch leaves file contents)$";

/** Run during box setup. Both checkouts and the success marker are read-only to the agent.
 * Use the first parent for merge commits and literal pathspecs even for renamed paths.
 * With `fallback`, a fix that conflicts on main leaves `before` at the merge itself, with main's version of every path
 * staging listed in ../main-tests, and the marker pending: the box's supervisor (controlRun) proves the tests pass there,
 * then takes the fix out. */
export function reverseSetup(sha: string, fix: string, changed: string[], fallback = false): string {
  const paths = changed.filter(p => !testAsset(p));
  if (![sha, fix].every(s => /^[a-f0-9]{40}$/.test(s)) || !paths.length ||
      paths.some(p => !/^[\w@./ +()[\]-]+$/.test(p) || p.split("/").some(s => !s || [".", "..", ".git", "node_modules"].includes(s)))) {
    throw new Error("No safe non-test change to reverse");
  }
  const atMerge = !fallback ? "false" : [
    `test $code = 1`,
    "grep -q '^error: ' ../apply-error",
    `! grep '^error: ' ../apply-error | grep -qvE '${applyConflict}'`,
    `git -C ../before checkout -q --detach ${fix}`,
    // Unlike checkout, restore also deletes what main no longer has.
    "test -f ../main-tests",
    `{ test ! -s ../main-tests || git -C ../before --literal-pathspecs restore -q --source=${sha} --staged --worktree --pathspec-from-file=../main-tests --pathspec-file-nul; }`,
    "pending=control:",
  ].join(" && ");
  return [
    `test "$(git rev-parse HEAD)" = ${sha}`,
    `git merge-base --is-ancestor ${fix} ${sha}`,
    `git worktree add -q --detach ../before ${sha}`,
    `git --literal-pathspecs show --first-parent --no-renames --binary --format= ${fix} -- ${paths.map(p => "'" + p + "'").join(" ")} > ../fix.patch`,
    "pending=",
    `{ LC_ALL=C git -C ../before apply -R < ../fix.patch 2> ../apply-error || { code=$?; cat ../apply-error >&2; ${atMerge}; }; }`,
    'test -n "$pending$(git -C ../before status --porcelain)"',
    // Same package-local bins and workspace links as the green run, including nested packages.
    'find . -name node_modules -type d -prune -exec cp -al --parents -t ../before -- {} +',
    `printf '%s\\n' "$pending"${sha}:${fix} > ../reverse-ok`,
  ].join(" && ");
}

export function beforeCommand(file: string, plan: VerifyPlan, format: "red" | "every" | "digest" = "red") {
  const fix = plan.close!.fix;
  if (![plan.sha, fix].every(s => /^[a-f0-9]{40}$/.test(s))) throw new Error("Invalid reverse pin");
  return `(test "$(cat ../reverse-ok)" = ${plan.sha}:${fix} && cd ../before && ${verifyCommand(file, plan, format)})`;
}

/** Staging's note to the run's log, on this machine and ahead of anything the box sends, so the agent can neither write
 * nor remove it. verification() looks for this exact text. */
export const mergeComparison = (fix: string) => `The fix no longer comes out of main cleanly. Comparing at merge ${fix}.`;

/** The main run's own command, at the fix's merge commit before the fix comes out. */
export function controlCommand(file: string, plan: VerifyPlan) {
  return `(cd ../before && ${verifyCommand(file, plan)})`;
}

/** The controls a brief's reversed runs need, read back from verifyBrief: staging gets the brief, never the plan.
 * A command it cannot read leaves none, so a conflicting fix stays blocked. */
export function controlRuns(brief: string, sha: string, fix: string): { file: string; command: string }[] {
  const lines = brief.split("\n"), red = `(test "$(cat ../reverse-ok)" = ${sha}:${fix} && `;
  const first = lines.findIndex(line => line.startsWith(red)), count = lines.filter(line => line.startsWith(red)).length;
  if (first < 0) return [];
  // The main runs come first in the same order, then one line of prose.
  const runs = lines.slice(Math.max(0, first - 1 - count), first - 1).map(command => {
    const [, dir = ".", path] = /(?:\bcd (?:\.\/)?([\w@./-]+) && .*?)?(?:bun test|--test-reporter=tap|--runTestsByPath|--reporter=json) \.\/([\w@./-]+)/.exec(command) ?? [];
    return { file: posix.join(dir, path ?? ""), command: `(cd ../before && ${command})` };
  });
  return runs.length === count && runs.every(run => testPath(run.file)) ? runs : [];
}

export function verifyBrief(unit: Unit, index = 0): string {
  const { files, verifyPlan } = unit.triage.evidence!;
  if (!verifyPlan) throw new Error("Verification needs a plan for origin/main");
  const layout = verifyLayout(verifyPlan, files, index);
  if (layout.reason !== undefined) throw new Error(layout.reason);
  return [
    `Verify ${unit.key} after ${unit.triage.verifyPr} on this read-only checkout of origin/main ${verifyPlan.sha}.`,
    "Do not edit, install, commit, push, open a PR or contact GitHub.",
    "Start each Bash invocation at the checkout root. Run each command exactly once in its own invocation.",
    "Use the working directory specified by each command. Do not add flags, pipes or shell commands.",
    ...layout.files.map(file => verifyCommand(file, verifyPlan)),
    ...(verifyPlan.close ? [
      "Now run the same files against the separate worktree with the non-test fix reverse-applied. A failing test is expected. Run every command even after a failure.",
      ...layout.files.map(file => beforeCommand(file, verifyPlan)),
    ] : []),
    "Report the command, result and test counts for every file. Missing or skipped tests cannot prove a fix.",
  ].join("\n");
}

/** `control`: the same test at the fix's merge commit with the fix in, when `before` could not be made from main. */
type Check = Evidence & { exit: number | null; reportedFile?: string; assertions?: number; before?: Check; control?: Check };
export type Verification = { sha: string; status: "pass" | "fail"; checks: Check[]; reason?: string };

export function readyToClose(unit: Unit): boolean {
  const plan = unit.triage.evidence?.verifyPlan;
  const byWalk = !!plan?.close && walkDeploy(plan.close, unit.deploy);
  if (unit.triage.evidence?.verifySource !== "explicit-pr" || unit.state !== "verified" || !plan?.close?.policyId || plan.close.proofVersion !== PROOF_VERSION ||
      plan.close.hold || plan.close.hostedLane !== undefined || unit.partialChecks || !(byWalk || matchesDeploy(plan.close, unit.deploy) || acceptedDeploy(plan.close, unit.deploy))) return false;
  const walked = !!unit.walk && validWalk(unit.walk.record, plan.close.walkWrites);
  if (byWalk && !(walked && confirmsDeploy(plan.close, unit.walk!.record))) return false;
  if (plan.close.need === "hosted-walk") return !!plan.close.proofHost && walked;
  const proof = unit.attempts.at(-1)?.verification;
  const locations = plan.close.locations;
  return unit.triage.evidence.files.every(file => (locations[file]?.line ?? 0) > 0 && Array.isArray(locations[file]?.mocks)) &&
    proof?.status === "pass" && proof.sha === plan.sha &&
    proves(unit.triage.evidence!.files, proof.checks, plan);
}

/** Use the replayed runs for both the issue comment and the principal's close decision. */
export function verificationReport(unit: Unit): string {
  if (!readyToClose(unit)) throw new Error("Missing deployment or class-specific proof");
  const plan = unit.triage.evidence!.verifyPlan!, close = plan.close!;
  const deploy = unit.deploy!;
  const hosted = close.need === "hosted-walk";
  const builds = deploy.checks.map((name, i) => `${name} at ${deploy.builds![i]}`).join(", ");
  const deployed = deploy.byWalk
    ? `No deployment check confirmed ${pinLabel(close)}. The ${deploy.byWalk} walk ${unit.walk!.slotId} on ${PRINCIPAL_MACHINE} confirmed the deployed app serves it with HTTP ${unit.walk!.record.status}.`
    : deploy.accepted ? `No deployment check or walk confirmed ${pinLabel(close)}. The principal accepted that it deployed on merge; Fleet did not confirm it.`
    : builds ? `Merge ${close.fix} deployed (${builds} succeeded).` : `Merge ${close.fix} changes no deployed app, so there was no deployment to confirm.`;
  const header = [
    `Close ${unit.key} as fixed by ${unit.triage.verifyPr}?`,
    `${deployed} ${hosted ? "Triaged at" : "Pinned origin/main"} ${plan.sha}.`,
    ...close.notVisible ? [`A read-only walk could not show this fix (${close.notVisible}), so the committed test that fails before it is the proof.`] : [],
    // The principal's words stay in the local ledger; a public comment states the ruling only.
    ...close.acceptedBy ? ["The principal accepted that test as the proof."] : [],
  ];
  if (hosted) {
    const { status, nonGetWrites } = unit.walk.record;
    return [...header, `${nonGetWrites ? "Write-enabled" : "Read-only"} ${close.tool} walk ${unit.walk.slotId} on ${close.proofHost} passed with HTTP ${status}.`,
      `Non-GET write check found ${nonGetWrites} ${nonGetWrites === 1 ? "write" : "writes"}. Observations are in the local walk record.`].join("\n");
  }
  const attempt = unit.attempts.at(-1)!;
  const unproved = (b: Check) => b.exit === 0 ? " It still passed without the fix, so it is no part of the proof."
    : b.assertions === 0 ? " None of those failures was an assertion, so it is no part of the proof." : "";
  const runs = attempt.packageRuns ?? [{ ...attempt.verification!, runId: attempt.runId, packageDir: undefined }];
  return [
    ...header,
    ...Object.entries(close.locations).map(([file, loc]) => `- ${file}:${loc.line}. Mock review — ${loc.mocks.length ? "possible test doubles at lines " + loc.mocks.join(", ") : "no inline mock detected"}.`),
    ...runs.flatMap(run => [
      `Fleet verified origin/main at ${run.sha} in run ${run.runId}${run.packageDir ? ` (\`${run.packageDir}\`)` : ""}.`,
      ...run.checks.map(c => `- \`${c.command}\` exited ${c.exit} with ${c.output}. ` + (c.before!.control
        ? `The fix no longer comes out of main cleanly, so Fleet compared at merge ${close.fix}, with main's test files. It exited ${c.before!.control.exit} with ${c.before!.control.output} there with the fix in, and exited ${c.before!.exit} with ${c.before!.output} with the fix taken out.` + unproved(c.before!)
        : `Sabotage after clean reverse-apply exited ${c.before!.exit} with ${c.before!.output}.` + unproved(c.before!))),
    ]),
  ].join("\n");
}

const passed = (output: string) => /\b[1-9]\d* pass(?:ed)?\b/i.test(output) && !/\b[1-9]\d* (?:fail(?:ed)?|skip(?:ped)?|todo|cancelled|pending|errors?)\b/i.test(output);

type PlaywrightSuite = {
  file: string;
  suites?: PlaywrightSuite[];
  specs: { file: string; tests: { status: string; results: { status: string; errors?: { message?: string }[] }[] }[] }[];
};

/** Playwright reports locations relative to config.rootDir at both suite and spec level. `failed` counts the tests a
 *  reversed run failed or timed out, of which `assertions` had a plain assertion among their errors. */
function playwrightCounts(text: string, file: string, red: boolean): { passed: number; failed: number; assertions: number } | undefined {
  const newline = text.indexOf("\n");
  const checkout = text.slice(0, newline).trimEnd();
  if (newline < 0 || !posix.isAbsolute(checkout)) return;
  const expected = posix.join(checkout, file);
  try {
    const report = JSON.parse(text.slice(newline + 1));
    const { rootDir } = report.config;
    const { expected: count, unexpected, skipped, flaky } = report.stats;
    if (!posix.isAbsolute(rootDir) || report.errors.length || (!red && unexpected !== 0) || skipped !== 0 || flaky !== 0) return;
    const matches = (path: string) => posix.resolve(rootDir, path) === expected;
    let passed = 0, failed = 0, assertions = 0;
    function clean(suite: PlaywrightSuite): boolean {
      if (!matches(suite.file)) return false;
      for (const spec of suite.specs) {
        if (!matches(spec.file) || !spec.tests.length) return false;
        for (const test of spec.tests) {
          // One result per attempt: a retried test asserts only when every attempt did.
          if (red && test.status === "unexpected" && test.results.length && test.results.every(r => ["failed", "timedOut"].includes(r.status))) {
            // Playwright colors its messages even when piped.
            if (test.results.every(r => r.status === "failed" && r.errors?.some(e => assertionMessage.test(stripVTControlCharacters(e.message ?? ""))))) assertions++;
            failed++;
            continue;
          }
          if (test.status !== "expected" || test.results.length !== 1 || test.results[0]!.status !== "passed") return false;
          passed++;
        }
      }
      return (suite.suites ?? []).every(clean);
    }
    return report.suites.every(clean) && passed === count && failed === unexpected && passed + failed > 0 ? { passed, failed, assertions } : undefined;
  } catch { return; } // Missing fields, truncation and multiple reports are not proof.
}

/** A value as Bun prints it: one line, or an object or array whose further lines are indented or close a bracket. */
const bunValue = String.raw`[^\n]*\n(?:[ \]}][^\n]*\n)*`;
/** A matcher's own layout, for a custom message that took the `expect(` header's place: a blank line, then its paired,
 *  negated or diff lines. A thrown error can say "Expected" too, so nothing looser counts. */
const bunMatcher = new RegExp(String.raw`\n\n(?:` + [
  String.raw`Expected[^\n:]*: ${bunValue}\n?(?:Received\b|But it was|Unable to find property)`,
  String.raw`Expected[^\n:]*: not `,
  String.raw`Received(?: [a-z]+)?: ${bunValue}\n {6}at `,
  String.raw`- Expected +- \d+\n\+ Received +\+ \d+`,
  String.raw`Received function did not throw\n`,
].join("|") + ")");

const bunAsserted = (block: string) =>
  (block.match(/^(?:error|AssertionError): .*$/gm) ?? []).some(line => assertionError.test(line)) ||
  bunMatcher.test(block.slice(block.search(/^error: /m) >>> 0)) || /^\s*code: "ERR_ASSERTION"/m.test(block);

function summarize(text: string, file: string, target: Target, red: boolean): Pick<Check, "output" | "reportedFile" | "assertions"> {
  const { runner } = target;
  if (runner === "node" || runner === "vitest" || runner === "jest") return digestSummary(text, file, runner === "node", red);
  if (runner === "playwright") {
    const counts = playwrightCounts(text, file, red);
    if (!counts) return { output: "no clean single-file test report" };
    const { passed, failed, assertions } = counts;
    return { reportedFile: file, ...(red && { assertions }), output: failed ? `${failed} failed` : `${passed} passed` };
  }
  if (red) {
    const failures = [...text.matchAll(/^\s*(\d+) fail\s*$/gm)];
    // One block of output per failed test; a count that disagrees with the summary means output is missing.
    const diagnostics = text.split(/^\(fail\) .+$/gm).slice(0, -1);
    // "(unnamed)" is a beforeAll or afterAll hook failing, outside any test.
    if (failures.length !== 1 || diagnostics.length !== Number(failures[0]![1]) ||
        /^# Unhandled error|^\(fail\) (?:.* > )?\(unnamed\)|^\s*[1-9]\d* (?:skip|todo|errors?)\s*$/m.test(text)) {
      return { output: "no clean assertion failure" };
    }
    const passes = /^\s*(\d+) pass\s*$/m.exec(text)?.[1] ?? "0";
    return { assertions: diagnostics.filter(bunAsserted).length, output: diagnostics.length ? diagnostics.length + " fail" : `${passes} pass, 0 fail` };
  }
  const counts = (text.match(/\b\d+ (?:pass(?:ed)?|fail(?:ed)?|skip(?:ped)?|todo|pending|errors?)\b/gi) ?? []).join(", ");
  return { output: counts.length > 4096 ? "ambiguous test summary" : counts || "no test counts reported" };
}

/** Successful Bash results can omit a numeric status. An error without a code is never success. */
function testExit(text: string, failed: boolean, ...statuses: unknown[]): number | null {
  for (const status of statuses) {
    if (status === undefined || status === 0) continue;
    return typeof status === "number" && Number.isInteger(status) ? status : null;
  }
  const error = /\bExit code ([1-9]\d*)\b/.exec(text);
  return error ? Number(error[1]) : failed ? null : 0;
}

type Cases = { passed: string[]; failed: string[]; total?: number };

/** How many tests a run counts, and the cases it names: the digests name none, and Bun can leave out the passing ones. */
function testCases(text: string, { runner }: Target): Cases {
  const passed: string[] = [], failed: string[] = [];
  let total: number | undefined;
  try {
    if (runner === "playwright") {
      type Suite = { title?: string; suites?: Suite[]; specs?: { title?: string; tests?: { projectName?: string; status?: string }[] }[] };
      const walk = (suite: Suite, path: unknown[]) => {
        const at = [...path, suite.title];
        for (const spec of suite.specs ?? []) for (const test of spec.tests ?? []) {
          (test.status === "expected" ? passed : failed).push(JSON.stringify([...at, spec.title, test.projectName]));
        }
        for (const inner of suite.suites ?? []) walk(inner, at);
      };
      for (const suite of JSON.parse(text.slice(text.indexOf("\n") + 1)).suites) walk(suite, []);
      total = passed.length + failed.length;
    } else if (runner === "bun") {
      for (const [, how, name] of text.matchAll(/^\((pass|fail)\) (.+?)(?: \[[\d.]+m?s\])?$/gm)) (how === "pass" ? passed : failed).push(name!);
      total = [...text.matchAll(/^\s*(\d+) (?:pass|fail)\s*$/gm)].reduce((sum, m) => sum + Number(m[1]), 0);
    } else total = JSON.parse(text).total;
  } catch { /* summarize() already refuses a report it cannot read */ }
  return { passed: passed.sort(), failed, total };
}

/** The control and main passed the same cases, and the reversed run ran as many and failed only cases that passed in both. */
function sameCases(control: Cases, main?: Cases, reversed?: Cases): boolean {
  const named = [control.passed, main?.passed ?? []].filter(names => names.length);
  return named.every(names => names.join("\n") === named[0]!.join("\n")) &&
    (!reversed || (reversed.total === main?.total && reversed.failed.every(name => named.every(names => names.includes(name)))));
}

const controlled = (file: string, control: Check, green: Check, plan: VerifyPlan, needsFile: boolean) =>
  control.command === controlCommand(file, plan) && control.exit === 0 && passed(control.output) && control.output === green.output &&
  (!needsFile || control.reportedFile === file);

const asserted = (checks: Check[]) => checks.some(c => (c.before?.assertions ?? 0) > 0);

/** Also checked on ledger replay. No subset, unknown exit, or empty suite is a pass. A package's own run, short of the
 *  plan's files, is not asked for the assertion: another package can carry it. */
export function proves(files: string[], checks: Check[], plan?: VerifyPlan, allowLegacy = false, legacyRed = false): boolean {
  const each = files.length > 0 && checks.length === files.length && files.every((file, i) => {
    const c = checks[i]!;
    // Legacy checkout-root commands can only prove a literal test path.
    const legacy = allowLegacy && plan && !plan.close && c.command === verifyCommand(file, plan, "legacy");
    const matches = plan ? legacy || c.command === verifyCommand(file, plan)
      : testPath(file) && [verifyRunners.bun, verifyRunners.node].some(argv => c.command === `${argv} ./${file}`);
    const runner = plan?.targets[file]?.runner;
    const needsFile = runner === "vitest" || runner === "playwright" || (!legacy && (runner === "jest" || runner === "node"));
    if (needsFile && c.reportedFile !== file) return false;
    if (plan?.close) {
      const b = c.before;
      const testProof = plan.close.need === "fail-before" ||
        (plan.close.need === "local-app" && Object.values(plan.targets).some(t => t.localApp));
      if (!testProof || plan.close.hold || (!legacyRed && !plan.close.paths.some(p => !testAsset(p))) || !b) return false;
      const spellings = legacyRed ? [beforeCommand(file, plan, "digest")] : [beforeCommand(file, plan), beforeCommand(file, plan, "every")];
      const failures = Number(/\b(\d+) fail(?:ed)?\b/i.exec(b.output)?.[1] ?? 0);
      const failed = b.exit === 1 && /\b[1-9]\d* (?:fail(?:ed)?|cancelled)\b/i.test(b.output) &&
        !/\b[1-9]\d* (?:skip(?:ped)?|todo|pending|errors?)\b/i.test(b.output);
      const stillPassed = !legacyRed && b.exit === 0 && b.assertions === 0 && passed(b.output);
      if (!spellings.includes(b.command) || !(failed || stillPassed) || (!legacyRed && !(b.assertions! >= 0 && b.assertions! <= failures)) ||
          (needsFile && b.reportedFile !== file) || (b.control && !controlled(file, b.control, c, plan, needsFile))) return false;
    }
    return matches && c.exit === 0 && passed(c.output);
  });
  return each && (!plan?.close || legacyRed || files.length < Object.keys(plan.targets).length || asserted(checks));
}

/** Match Claude's Bash calls to their tool results. A final message, even a successful one, is never proof.
 * Keep only counts from the runner, never arbitrary test output in a public comment. `earlier` holds the checks of
 * the packages already verified. */
export function verification(events: string, files: string[], plan: VerifyPlan, result: Record<string, unknown>, earlier: Check[] = []): Verification {
  const { sha } = plan;
  const commands = new Map<string, { file: string; red: boolean }>();
  for (const file of files) {
    commands.set(verifyCommand(file, plan), { file, red: false });
    if (plan.close) commands.set(beforeCommand(file, plan), { file, red: true });
  }
  const selected = new Set(files);
  const other = new Set(Object.keys(plan.targets).filter(file => !selected.has(file)).flatMap(file => [verifyCommand(file, plan), ...(plan.close ? [beforeCommand(file, plan)] : [])]));
  const pending = new Map<string, { file: string; command: string; red: boolean }>();
  const reversed = new Map<string, Check>();
  const controls: { file?: string; check: Check; cases?: Cases }[] = [];
  const seen = new Map<string, Check>();
  const seenCases = new Map<string, Cases>(), reversedCases = new Map<string, Cases>();
  let missing: string | undefined, atMerge = false, started = false;
  for (const line of existsSync(events) ? readFileSync(events, "utf8").split("\n") : []) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    // The box forwards the agent's stdout unchanged, so its lines can claim any type. Fleet's own count only before its first.
    started ||= !/^(?:fleet|forge)\./.test(event?.type);
    if (!started && event.type === "fleet.worker.toolchain" && plan.close && event.note === mergeComparison(plan.close.fix)) {
      atMerge = true;
      controls.length = 0; // staged again, so its controls run again
    }
    if (!started && event.type === "fleet.control") {
      const file = files.find(f => controlCommand(f, plan) === event.command);
      const text = String(event.output).replace(/\x1b\[[0-9;]*m/g, "");
      controls.push({ file, check: { command: event.command, exit: event.exit, ...(file ? summarize(text, file, plan.targets[file]!, false) : { output: "" }) },
        cases: file ? testCases(text, plan.targets[file]!) : undefined });
    }
    const blocks = event?.message?.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (event.type === "assistant" && block?.type === "tool_use" && block.name === "Bash" && typeof block.id === "string") {
        const command = block.input?.command;
        if (other.has(command)) return { sha, checks: [], status: "fail", reason: "ran a planned test from another package" };
        const match = commands.get(command);
        if (match && !block.input.run_in_background) {
          if (match.red && seen.size !== files.length) return { sha, checks: [], status: "fail", reason: "reverse run before main results" };
          pending.set(block.id, { ...match, command });
        }
      }
      if (event.type !== "user" || block?.type !== "tool_result") continue;
      const call = pending.get(block.tool_use_id);
      if (!call) continue;
      pending.delete(block.tool_use_id);
      const raw = Array.isArray(block.content) ? block.content.map((c: { text?: string }) => c?.text).join("\n") : block.content;
      if (typeof raw !== "string") continue;
      const text = raw.replace(/\x1b\[[0-9;]*m/g, "");
      const tool = blocks.length === 1 ? event.toolUseResult : undefined;
      const exit = testExit(text, block.is_error || tool?.interrupted, block.exit_code, block.exitCode, tool?.exit_code, tool?.exitCode);
      const target = plan.targets[call.file]!;
      const message = missingRunner(target.runner);
      if (text.split("\n").includes(message)) missing = `${call.file}: ${message}`;
      const absent = target.testData && dataMissing.exec(text)?.[0];
      if (absent) missing = `${call.file}: ${absent}`;
      const report = call.red ? text.replace(/^Exit code 1\r?\n/, "") : text;
      const summary = summarize(report, call.file, target, call.red);
      if (call.red) {
        if (reversed.has(call.file) || tool?.interrupted) return { sha, checks: [], status: "fail", reason: "ambiguous reverse run" };
        reversed.set(call.file, { command: call.command, exit, ...summary });
        reversedCases.set(call.file, testCases(report, target));
        continue;
      }
      // A later retry cannot erase a failure or skipped suite from the same run.
      const prior = seen.get(call.file);
      if (!prior || (prior.exit === 0 && passed(prior.output))) {
        seen.set(call.file, { command: call.command, exit, ...summary });
        seenCases.set(call.file, testCases(report, target));
      }
    }
  }
  const checks = files.flatMap(file => seen.get(file) ?? []);
  for (const [file, before] of reversed) {
    const green = seen.get(file);
    const control = atMerge && controls.find(c => c.file === file);
    if (control) before.control = control.check;
    if (green) green.before = before;
  }
  const uncontrolled = !atMerge ? (controls.length ? "a run at the fix's merge commit that staging did not ask for" : undefined)
    : controls.length !== files.length || !files.every(file => controls.some(c => c.file === file)) ? "not exactly one run of each test at the fix's merge commit before the worker started"
    : controls.some(c => c.check.exit !== 0 || !passed(c.check.output)) ? "the test did not pass at the fix's merge commit with the fix in"
    : controls.some(({ file, check, cases }) => seen.get(file!)?.output !== check.output || !sameCases(cases!, seenCases.get(file!), reversedCases.get(file!)))
      ? "the runs at the fix's merge commit and on main did not cover the same cases" : undefined;
  const noProof = "no test proof: expected pass on main and failure with the fix reversed";
  const uncovered = () => !!plan.close && files.some(file => !sameCases(seenCases.get(file)!, seenCases.get(file), reversedCases.get(file)));
  const lastUnasserted = !!plan.close && earlier.length > 0 &&
    earlier.length + files.length === Object.keys(plan.targets).length && !asserted([...earlier, ...checks]);
  const reason = missing ?? (result.verdict !== "success" || result.partial || (result.exit_code !== undefined && result.exit_code !== 0) ||
    (result.checks_status !== undefined && result.checks_status !== "pass")
    ? `worker did not finish cleanly (${result.verdict})${typeof result.reason === "string" ? `: ${failureSummary(redactSecretValues(result.reason), 500)}` : ""}`
    : checks.length !== files.length ? `missing test evidence for ${files.filter(f => !seen.has(f)).join(", ")}`
    : uncontrolled ? `no test proof: ${uncontrolled}`
    : !proves(files, checks, plan) ? (plan.close ? noProof : "regression tests did not all pass")
    : uncovered() ? "no test proof: the run with the fix reversed did not cover the same cases as the run on main"
    : lastUnasserted ? noProof : undefined);
  return reason ? { sha, checks, status: "fail", reason } : { sha, checks, status: "pass" };
}
