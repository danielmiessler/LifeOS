/** Staged next to the normal check supervisor. Case reports drive the gates. Console output goes to the run notes. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestRunner } from "../lib/test-runner";
import type { CheckLimits, CheckSpec } from "./check-recipe";
import type { CheckRunner } from "./claude-play";

export type TestCase = { name: string; line: number };
export type TestFile = { file: string; dir: string; runner: TestRunner; before: boolean; cases: TestCase[]; ci?: CheckSpec["ci"] };
export type TestPlan = { files: TestFile[]; tests: string; source: string };
export type Sample = { code: number; outcomes: ReturnType<typeof caseOutcome>[]; tail: string; output?: string };
type SetupFailure = { setupFailure: string };
export type Pair = { before?: Sample } & ({ after: Sample; setupFailure?: never } | (SetupFailure & { after?: never }));

const xmlText = (s: string) => s.replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

type PlaywrightSuite = { suites?: PlaywrightSuite[]; specs?: { title?: string; line?: number; tests?: { status?: string }[] }[] };
const playwrightSpecs = (s: PlaywrightSuite): NonNullable<PlaywrightSuite["specs"]> => [...(s.specs ?? []), ...(s.suites ?? []).flatMap(playwrightSpecs)];

/** What the runner's own report says this case did: failed, passed, or null when it did not run it (filtered, skipped, never reached). */
export function caseOutcome(runner: TestRunner, report: string, c: TestCase): "failed" | "passed" | null {
  if (runner === "bun") {
    for (const m of report.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[1]!)?.[1];
      if (Number(attr("line")) !== c.line || xmlText(attr("name") ?? "") !== c.name) continue;
      const body = m[3] ?? "";
      return /<(?:failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? null : "passed";
    }
    return null;
  }
  let json: { testResults?: { assertionResults?: { title?: string; status?: string }[] }[] } & PlaywrightSuite;
  try { json = JSON.parse(report); } catch { return null; }
  if (runner === "playwright") {
    // A flaky case failed before it passed; that is not a pass.
    const tests = playwrightSpecs(json).filter((x) => x.title === c.name && x.line === c.line).flatMap((x) => x.tests ?? []);
    return tests.some((t) => t.status === "unexpected" || t.status === "flaky") ? "failed" : tests.length && tests.every((t) => t.status === "expected") ? "passed" : null;
  }
  const runs = (json.testResults ?? []).flatMap((r) => r.assertionResults ?? []).filter((a) => a.title === c.name);
  return runs.some((a) => a.status === "failed") ? "failed" : runs.length && runs.every((a) => a.status === "passed") ? "passed" : null;
}

function reportOptions(runner: TestRunner | undefined, report: string): { flags: string[]; env: Record<string, string> } {
  if (runner === "playwright") return { flags: ["--reporter=json"], env: { PLAYWRIGHT_JSON_OUTPUT_NAME: report } };
  if (runner === "vitest") return { flags: ["--reporter=json", `--outputFile=${report}`], env: {} };
  if (runner === "jest") return { flags: ["--json", `--outputFile=${report}`], env: {} };
  if (runner === "bun") return { flags: ["--reporter=junit", `--reporter-outfile=${report}`], env: {} };
  return { flags: [], env: {} };
}

function fileArgs(runner: TestRunner, file: string) {
  if (runner === "playwright") return ["playwright", "test", file];
  if (runner === "vitest") return ["vitest", "run", file];
  if (runner === "jest") return ["jest", file];
  return ["bun", "test", "./" + file];
}

/** The file run once with the runner's per-case report written to `report`. */
export function reportCommand(runner: TestRunner, file: string, report: string) {
  const { flags, env } = reportOptions(runner, report);
  const argv = [...fileArgs(runner, file), ...flags];
  if (runner !== "bun") argv.unshift("bunx");
  return { argv, env };
}

export function sample(file: TestFile, report: string, code: number, output: string): Sample {
  let written = "";
  try { written = readFileSync(report, "utf8"); } catch { /* The runner never produced a report. */ }
  return { code, output, tail: output.trim().slice(-600), outcomes: file.cases.map(c => caseOutcome(file.runner, written, c)) };
}

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

// The recipe accepts only literal words. Replace a suite directory in place so
// the job keeps its wrapper and options, without also running the whole suite.
export function ciFileCommand(test: string, file: string) {
  const words = test.split(/\s+/);
  const tool = /(?:^|[\s/])(bun\s+test|vitest|jest|playwright\s+test)(?=\s|$)/.exec(test);
  const runner = tool?.[1]?.split(/\s+/)[0] as TestRunner | undefined;
  const index = words.findLastIndex((word, i) => {
    if (!i || word.startsWith("-") || (word === "test" && /(?:^|\/)(bun|playwright|go|cargo|dotnet)$/.test(words[i - 1]!))) return false;
    const path = word.replace(/^['"]|['"]$/g, "").replace(/^\.\//, "").replace(/\/$/, "");
    return path === "." || word === "./" || file === path || file.startsWith(path + "/");
  });
  const target = quote(runner === "bun" || file.startsWith("-") ? "./" + file : file);
  if (index < 0) words.push(target);
  else words[index] = target;
  return { words, runner, matched: index >= 0 };
}

/** Start from the build base with only the test edits. Each file runs once per side, even when both gates need it. */
export async function checkFiles(run: string, plan: TestPlan, supervisor: typeof import("./claude-play"), runner?: CheckRunner): Promise<Pair[] | null> {
  const realHome = realpathSync(homedir()), work = join(run, "work");
  const apply = (patch: string) => {
    if (!patch) return;
    const result = spawnSync("git", ["apply", "--whitespace=nowarn", "-"], { cwd: work, input: patch });
    if (result.status !== 0) throw Error("Could not apply the quality patch to the staged base");
  };
  apply(plan.tests);
  const { path, ...extra } = supervisor.runExtras(realHome, run);
  const box = { os: "linux" as const, realHome, work, run, audit: false, ...extra };
  supervisor.prepareViteMounts(box);
  const prefix = supervisor.sandboxPrefix(box, true);
  const env = { PATH: [...path, process.env.PATH ?? "/usr/bin:/bin"].join(":"), HOME: join(run, "home"),
    TMPDIR: join(run, "tmp"), LANG: "C.UTF-8", CI: "true", BUN_OPTIONS: "--no-env-file" };
  for (const f of plan.files) {
    if (f.ci || f.runner === "bun") continue;
    let dir = join(work, f.dir);
    while (!existsSync(join(dir, "node_modules", ".bin", f.runner))) {
      if (dir === work || !dir.startsWith(work + "/")) return null;
      dir = dirname(dir);
    }
  }
  const check = async (f: TestFile): Promise<Sample | SetupFailure | null> => {
    if (f.ci && "unavailable" in f.ci) return null;
    const report = join(run, "tmp", crypto.randomUUID() + ".report");
    const file = relative(f.dir, f.file);
    const ci = f.ci && ciFileCommand(f.ci.test, file);
    const { flags, env: reportEnv } = reportOptions(ci ? ci.runner : f.runner, report);
    // runChecks supplies package and ancestor .bin directories. Invoke installed tools directly.
    const words = ci?.words ?? fileArgs(f.runner, file).map((word, i, args) => i === args.length - 1 ? quote(word) : word);
    const body = [...words, ...flags.map(quote)].join(" ");
    // The supervisor returns only a short tail. Keep one complete transcript per file and phase.
    const log = report + ".log";
    const test = `${body} > ${quote(log)} 2>&1`;
    const envForFile = { ...env, ...reportEnv };
    // runChecks reduces a failed install to "partial". Keep the diagnostic
    // from that launch without treating its exit as the test's exit.
    const install = f.ci?.install ?? [];
    let launches = 0, tail = "";
    const observe: CheckRunner = async (argv, options) => {
      const step = await (runner ? runner(argv, options) : supervisor.spawnCheck(argv, options, envForFile));
      if (++launches <= install.length && (step.status !== 0 || step.timedOut)) tail = step.out.trim().slice(-600);
      return step;
    };
    const [result] = await supervisor.runChecks(box, prefix, f.dir, [
      { kind: "test", script: "quality", timeoutMs: 600_000, ...(f.ci ? { ci: { install, test } } : { scripts: { quality: test } }) },
    ], envForFile, install.length ? observe : runner);
    if (result?.outcome === "partial" && install.length && launches <= install.length)
      return { setupFailure: tail || result.tail };
    if (!result || result.outcome === "error" || result.outcome === "partial" || result.exit === 127 || result.exit === 126) return null;
    return sample(f, report, result.exit ?? 124, existsSync(log) ? readFileSync(log, "utf8") : result.tail);
  };
  const before = new Map<TestFile, Sample | SetupFailure>();
  for (const f of plan.files) if (f.before) {
    const seen = await check(f);
    if (!seen) return null;
    before.set(f, seen);
  }
  apply(plan.source);
  const pairs: Pair[] = [];
  for (const f of plan.files) {
    const first = before.get(f);
    if (first && "setupFailure" in first) { pairs.push(first); continue; }
    const after = await check(f);
    if (!after) return null;
    pairs.push({ before: first, ...("setupFailure" in after ? after : { after }) });
  }
  return pairs;
}

if (import.meta.main) {
  const run = realpathSync(process.argv[2]!);
  const { plan, limits }: { plan: TestPlan; limits: CheckLimits } = await Bun.stdin.json();
  const supervisor = await import(join(run, "play.ts"));
  const { withWorkers, workerWaitMs } = await import(join(run, "check-recipe.ts")) as typeof import("./check-recipe");
  const { tryKernelLock } = await import(join(run, "KernelLockHandle.ts"));
  const result = await withWorkers(homedir(), { ...limits, workers: 1 }, tryKernelLock,
    Date.now() + workerWaitMs, () => false, () => checkFiles(run, plan, supervisor));
  console.log(JSON.stringify(result));
}
