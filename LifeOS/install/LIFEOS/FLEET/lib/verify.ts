/** Only test paths travel from issue/PR prose into the read-only worker's instructions. */
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { PRINCIPAL_MACHINE, PROOF_VERSION, acceptedDeploy, confirmsDeploy, matchesDeploy, pinLabel, testAsset, validWalk, walkDeploy, localCommandFor, type ProofConfig, type ClosePlan } from "./close-proof";
import { assertionError, compactCommand, digestSummary } from "./verify-digest";
import type { Evidence, Unit } from "./ledger";
import { packageRunner, type TestRunner } from "./test-runner";
import { safeDataName, testDataFor, type TestData } from "../jobs/check-recipe";

export function testPath(path: string): boolean {
  return /^[\w@.-]+(?:\/[\w@.-]+)*\.[cm]?[jt]sx?$/i.test(path)
    && !path.split("/").some(part => part === "." || part === "..")
    && /[._-](?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|tests?|e2e)\//i.test(path);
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
function localCommand({ dir, runner, packageDir = dir }: Target, args: string, digest: boolean, requireAssertions: boolean, red: boolean): string {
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

/** Only replay of pre-digest ledger entries needs the old command spelling. */
export function verifyCommand(file: string, plan: VerifyPlan, format: "digest" | "legacy" | "red" = "digest"): string {
  return withTestData(plan.targets[file]?.testData, testCommand(file, plan, format));
}

function testCommand(file: string, plan: VerifyPlan, format: "digest" | "legacy" | "red"): string {
  const target = plan.targets[file];
  if (!testPath(file) || !target || !Object.hasOwn(verifyRunners, target.runner) ||
      [target.dir, target.packageDir ?? "."].some(dir => dir !== "." && !file.startsWith(`${dir}/`))) {
    throw new Error(`Invalid verification target for ${file}`);
  }
  const { dir, runner } = target;
  const relative = dir === "." ? file : file.slice(dir.length + 1);
  const digest = format !== "legacy" && runner !== "playwright" && runner !== "bun";
  const run = `${digest && runner === "jest" ? "--json " : ""}${verifyRunners[runner]} ./${relative}`;
  if (runner !== "bun" && runner !== "node") {
    const command = localCommand(target, run, digest, !!plan.close, format === "red");
    if (target.localApp?.some(arg => !/^[\w@./=-]+$/.test(arg))) throw new Error("Invalid local app command");
    const wrapper = target.localApp?.join(" ");
    return wrapper ? `(${target.localApp![0]!.includes("/") ? "" : "./"}${wrapper} bash -c '${command.replaceAll("'", "'\\''")}')` : command;
  }
  // Keep cd and pipefail local to this invocation. The worker reuses its shell.
  const cd = dir === "." ? "" : `cd ${dir.startsWith("-") ? "./" : ""}${dir} && `;
  if (runner === "node" && digest) return `(${cd}${compactCommand(`node --test --test-reporter=tap ./${relative}`, file, format === "red")})`;
  return cd ? `(${cd}${run})` : run;
}

/** Run during box setup. Both checkouts and the success marker are read-only to the agent.
 * Use the first parent for merge commits and literal pathspecs even for renamed paths. */
export function reverseSetup(sha: string, fix: string, changed: string[]): string {
  const paths = changed.filter(p => !testAsset(p));
  if (![sha, fix].every(s => /^[a-f0-9]{40}$/.test(s)) || !paths.length ||
      paths.some(p => !/^[\w@./ +()[\]-]+$/.test(p) || p.split("/").some(s => !s || [".", "..", ".git", "node_modules"].includes(s)))) {
    throw new Error("No safe non-test change to reverse");
  }
  return [
    `test "$(git rev-parse HEAD)" = ${sha}`,
    `git merge-base --is-ancestor ${fix} ${sha}`,
    `git worktree add -q --detach ../before ${sha}`,
    `git --literal-pathspecs show --first-parent --no-renames --binary --format= ${fix} -- ${paths.map(p => "'" + p + "'").join(" ")} > ../fix.patch`,
    "git -C ../before apply -R < ../fix.patch",
    'test -n "$(git -C ../before status --porcelain)"',
    // Same package-local bins and workspace links as the green run, including nested packages.
    'find . -name node_modules -type d -prune -exec cp -al --parents -t ../before -- {} +',
    `printf '%s\\n' ${sha}:${fix} > ../reverse-ok`,
  ].join(" && ");
}

export function beforeCommand(file: string, plan: VerifyPlan, legacy = false) {
  const fix = plan.close!.fix;
  if (![plan.sha, fix].every(s => /^[a-f0-9]{40}$/.test(s))) throw new Error("Invalid reverse pin");
  return `(test "$(cat ../reverse-ok)" = ${plan.sha}:${fix} && cd ../before && ${verifyCommand(file, plan, legacy ? "digest" : "red")})`;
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

type Check = Evidence & { exit: number | null; reportedFile?: string; assertions?: number; before?: Check };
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
  const runs = attempt.packageRuns ?? [{ ...attempt.verification!, runId: attempt.runId, packageDir: undefined }];
  return [
    ...header,
    ...Object.entries(close.locations).map(([file, loc]) => `- ${file}:${loc.line}. Mock review — ${loc.mocks.length ? "possible test doubles at lines " + loc.mocks.join(", ") : "no inline mock detected"}.`),
    ...runs.flatMap(run => [
      `Fleet verified origin/main at ${run.sha} in run ${run.runId}${run.packageDir ? ` (\`${run.packageDir}\`)` : ""}.`,
      ...run.checks.map(c => `- \`${c.command}\` exited ${c.exit} with ${c.output}. Sabotage after clean reverse-apply exited ${c.before!.exit} with ${c.before!.output}.`),
    ]),
  ].join("\n");
}

const passed = (output: string) => /\b[1-9]\d* pass(?:ed)?\b/i.test(output) && !/\b[1-9]\d* (?:fail(?:ed)?|skip(?:ped)?|todo|cancelled|pending|errors?)\b/i.test(output);

type PlaywrightSuite = {
  file: string;
  suites?: PlaywrightSuite[];
  specs: { file: string; tests: { status: string; results: { status: string; errors?: { message?: string }[] }[] }[] }[];
};

/** Playwright reports locations relative to config.rootDir at both suite and spec level. */
function playwrightPasses(text: string, file: string, red: boolean): number {
  const newline = text.indexOf("\n");
  const checkout = text.slice(0, newline).trimEnd();
  if (newline < 0 || !posix.isAbsolute(checkout)) return 0;
  const expected = posix.join(checkout, file);
  try {
    const report = JSON.parse(text.slice(newline + 1));
    const { rootDir } = report.config;
    const { expected: count, unexpected, skipped, flaky } = report.stats;
    if (!posix.isAbsolute(rootDir) || report.errors.length || (!red && unexpected !== 0) || skipped !== 0 || flaky !== 0) return 0;
    const matches = (path: string) => posix.resolve(rootDir, path) === expected;
    let passed = 0, failed = 0;
    function clean(suite: PlaywrightSuite): boolean {
      if (!matches(suite.file)) return false;
      for (const spec of suite.specs) {
        if (!matches(spec.file) || !spec.tests.length) return false;
        for (const test of spec.tests) {
          if (red && test.status === "unexpected" && test.results.length === 1 && test.results[0]!.status === "failed") {
            const errors = test.results[0]!.errors;
            if (!errors?.length || !errors.every(e => assertionError.test(e.message ?? ""))) return false;
            failed++;
            continue;
          }
          if (test.status !== "expected" || test.results.length !== 1 || test.results[0]!.status !== "passed") return false;
          passed++;
        }
      }
      return (suite.suites ?? []).every(clean);
    }
    return report.suites.every(clean) && passed === count && failed === unexpected ? (red ? failed : passed) : 0;
  } catch { return 0; } // Missing fields, truncation and multiple reports are not proof.
}

function summarize(text: string, file: string, target: Target, red: boolean): Pick<Check, "output" | "reportedFile" | "assertions"> {
  const { runner } = target;
  if (runner === "node" || runner === "vitest" || runner === "jest") return digestSummary(text, file, runner === "node", red);
  if (runner === "playwright") {
    const count = playwrightPasses(text, file, red);
    return count ? { reportedFile: file, ...(red && { assertions: count }), output: `${count} ${red ? "failed" : "passed"}` } : { output: "no clean single-file test report" };
  }
  if (red) {
    const failures = [...text.matchAll(/^\s*(\d+) fail\s*$/gm)];
    const diagnostics = text.split(/^\(fail\) .+$/gm).slice(0, -1);
    if (failures.length !== 1 || !diagnostics.length || diagnostics.length !== Number(failures[0]![1]) ||
        !diagnostics.every(block => assertionError.test(block.match(/^(?:error|AssertionError): .*$/m)?.[0] ?? "")) ||
        /Unhandled error|Cannot find module|SyntaxError|TypeError|ReferenceError|\b[1-9]\d* (?:skip|todo|error)/i.test(text)) {
      return { output: "no clean assertion failure" };
    }
    return { assertions: diagnostics.length, output: diagnostics.length + " fail" };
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

/** Also checked on ledger replay. No subset, unknown exit, or empty suite is a pass. */
export function proves(files: string[], checks: Check[], plan?: VerifyPlan, allowLegacy = false, legacyRed = false): boolean {
  return files.length > 0 && checks.length === files.length && files.every((file, i) => {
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
      if (!testProof || plan.close.hold || (!legacyRed && !plan.close.paths.some(p => !testAsset(p))) ||
          !b || b.command !== beforeCommand(file, plan, legacyRed) ||
          (!legacyRed && b.assertions !== Number(/\b([1-9]\d*) fail(?:ed)?\b/i.exec(b.output)?.[1])) ||
          b.exit !== 1 || (needsFile && b.reportedFile !== file) || !/\b[1-9]\d* fail(?:ed)?\b/i.test(b.output) ||
          /\b[1-9]\d* (?:skip(?:ped)?|todo|cancelled|pending|errors?)\b/i.test(b.output)) return false;
    }
    return matches && c.exit === 0 && passed(c.output);
  });
}

/** Match Claude's Bash calls to their tool results. A final message, even a successful one, is never proof.
 * Keep only counts from the runner, never arbitrary test output in a public comment. */
export function verification(events: string, files: string[], plan: VerifyPlan, result: Record<string, unknown>): Verification {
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
  const seen = new Map<string, Check>();
  let missing: string | undefined;
  for (const line of existsSync(events) ? readFileSync(events, "utf8").split("\n") : []) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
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
      const summary = summarize(call.red ? text.replace(/^Exit code 1\r?\n/, "") : text, call.file, target, call.red);
      if (call.red) {
        if (reversed.has(call.file) || tool?.interrupted) return { sha, checks: [], status: "fail", reason: "ambiguous reverse run" };
        reversed.set(call.file, { command: call.command, exit, ...summary });
        continue;
      }
      // A later retry cannot erase a failure or skipped suite from the same run.
      const prior = seen.get(call.file);
      if (!prior || (prior.exit === 0 && passed(prior.output))) seen.set(call.file, { command: call.command, exit, ...summary });
    }
  }
  const checks = files.flatMap(file => seen.get(file) ?? []);
  for (const [file, before] of reversed) {
    const green = seen.get(file);
    if (green) green.before = before;
  }
  const reason = missing ?? (result.verdict !== "success" || result.partial || (result.exit_code !== undefined && result.exit_code !== 0) ||
    (result.checks_status !== undefined && result.checks_status !== "pass")
    ? `worker did not finish cleanly (${result.verdict})`
    : checks.length !== files.length ? `missing test evidence for ${files.filter(f => !seen.has(f)).join(", ")}`
    : !proves(files, checks, plan) ? (plan.close ? "no test proof: expected pass on main and failure with the fix reversed" : "regression tests did not all pass") : undefined);
  return reason ? { sha, checks, status: "fail", reason } : { sha, checks, status: "pass" };
}
