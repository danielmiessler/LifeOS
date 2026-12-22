/** Staged next to the normal check supervisor. Case reports drive the gates. Console output goes to the run notes. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestRunner } from "../lib/test-runner";
import type { CheckLimits } from "./check-recipe";
import type { CheckRunner } from "./claude-play";
import type { Missing } from "./playwright";

export type TestCase = { name: string; line: number };
export type TestFile = { file: string; dir: string; runner: TestRunner; before: boolean; cases: TestCase[]; /** The repo's command that starts the app around a browser test, script path first. */ localApp?: string[] };
export type TestPlan = { files: TestFile[]; tests: string; source: string; sabotage?: true };
export type Sample = { code: number; outcomes: ReturnType<typeof caseOutcome>[]; tail: string; output?: string };
export type Pair = { before?: Sample; after: Sample };
/** The box lacks what a browser test needs. The whole run stops there: it judges nothing about the change. */
export type Prerequisite = { prerequisite: Missing };

const xmlText = (s: string) => s.replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

type PlaywrightSuite = { suites?: PlaywrightSuite[]; specs?: { title?: string; line?: number; tests?: { status?: string }[] }[] };
const playwrightSpecs = (s: PlaywrightSuite): NonNullable<PlaywrightSuite["specs"]> => [...(s.specs ?? []), ...(s.suites ?? []).flatMap(playwrightSpecs)];

/** What the runner's own report says this case did: failed, passed, or null when it did not run it (filtered, skipped, never reached). */
export function caseOutcome(runner: TestRunner, report: string, c: TestCase): "failed" | "flaky" | "passed" | null {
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
    // A flaky case failed before it passed: not a pass, and no proof of a failure either.
    const tests = playwrightSpecs(json).filter((x) => x.title === c.name && x.line === c.line).flatMap((x) => x.tests ?? []);
    return tests.some((t) => t.status === "unexpected") ? "failed" : tests.some((t) => t.status === "flaky") ? "flaky" : tests.length && tests.every((t) => t.status === "expected") ? "passed" : null;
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

/** Run by the repo's start command in place of the runner. The file exists once the runner starts and then holds the runner's own
 *  exit status, because the start command's status also covers starting and stopping the app. */
const RECORD = 'f=$1; shift; : > "$f"; "$@"; c=$?; echo "$c" > "$f"; exit "$c"';

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

/** The source modules the change adds, each as an empty one. Vitest and Jest load no case at all from a file that imports a missing module. */
function emptyModules(source: string) {
  return source.split(/^(?=diff --git )/m).filter(d => /^new file mode 100/m.test(d)).flatMap(d => /^\+\+\+ b\/(\S+\.m?[jt]sx?)$/m.exec(d)?.[1] ?? [])
    .map(p => `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+export {};\n`).join("");
}

/** Start from the build base with only the test edits. Each file runs once per side, even when both gates need it. */
export async function checkFiles(run: string, plan: TestPlan, supervisor: typeof import("./claude-play"), runner?: CheckRunner): Promise<Pair[] | Prerequisite | null> {
  const realHome = realpathSync(homedir()), work = join(run, "work");
  const apply = (patch: string, reverse = false) => {
    if (!patch) return;
    const result = spawnSync("git", ["apply", "--whitespace=nowarn", ...(reverse ? ["--reverse"] : []), "-"], { cwd: work, input: patch });
    if (result.status !== 0) throw Error("Could not apply the quality patch to the staged base");
  };
  apply(plan.tests);
  const { path, ...extra } = supervisor.runExtras(realHome, run);
  // Read per run: the change under test can add the script or a webServer of its own. A checkout without the script gets the plain missing-app answer.
  const starts = (f: TestFile) => f.runner === "playwright" && f.localApp && existsSync(join(work, f.localApp[0]!))
    && !supervisor.packageConfig(join(work, f.dir), undefined, env)?.config.webServer ? f.localApp : undefined;
  const box = { os: "linux" as const, realHome, work, run, audit: false, ...extra };
  supervisor.prepareViteMounts(box);
  const prefix = supervisor.sandboxPrefix(box, true);
  const env = { PATH: [...path, process.env.PATH ?? "/usr/bin:/bin"].join(":"), HOME: join(run, "home"),
    TMPDIR: "/tmp", LANG: "C.UTF-8", CI: "true", BUN_OPTIONS: "--no-env-file" };
  for (const f of plan.files) {
    if (f.runner === "bun") continue;
    let dir = join(work, f.dir);
    while (!existsSync(join(dir, "node_modules", ".bin", f.runner))) {
      if (dir === work || !dir.startsWith(work + "/")) return null;
      dir = dirname(dir);
    }
  }
  for (const f of plan.files) {
    if (f.runner !== "playwright") continue;
    const prerequisite = supervisor.browserGap({ dir: join(work, f.dir), work, file: f.file, env,
      registry: box.browser?.env.PLAYWRIGHT_BROWSERS_PATH, channels: box.channels ?? [], appStarts: !!starts(f) });
    if (prerequisite) return { prerequisite };
  }
  const check = async (f: TestFile, unchanged = false): Promise<Sample | Prerequisite | null> => {
    const report = join(run, "tmp", crypto.randomUUID() + ".report");
    const file = relative(f.dir, f.file);
    const { flags, env: reportEnv } = reportOptions(f.runner, report);
    // runChecks supplies package and ancestor .bin directories. Invoke installed tools directly.
    const words = fileArgs(f.runner, file).map((word, i, args) => i === args.length - 1 ? quote(word) : word);
    const app = starts(f);
    // runChecks adds the worker limit only to a command that opens with the runner itself.
    const exit = report + ".exit";
    const body = [...(app ? [join(work, app[0]!), ...app.slice(1), "/bin/sh", "-c", RECORD, "sh", exit].map(quote) : []), ...words, ...[...flags, ...(app ? ["--workers=1"] : [])].map(quote)].join(" ");
    // The supervisor returns only a short tail. Keep one complete transcript per file and phase.
    const log = report + ".log";
    const test = `${body} > ${quote(log)} 2>&1`;
    const envForFile = { ...env, ...reportEnv };
    const [result] = await supervisor.runChecks(box, prefix, f.dir, [
      { kind: "test", script: "quality", timeoutMs: 600_000, scripts: { quality: test } },
    ], envForFile, runner);
    const started = app && existsSync(exit);
    const own = started && result?.outcome !== "timeout" ? readFileSync(exit, "utf8").trim() : "";
    // A command the box lacks judges nothing, except inside the start command, whose own words say what is missing.
    const code = own ? Number(own) : result?.exit ?? 124, stopped = app && unchanged && !started;
    if (!result || result.outcome === "error" || (!stopped && (code === 127 || code === 126 || (!own && result.outcome === "partial")))) return null;
    const seen = sample(f, report, code, existsSync(log) ? readFileSync(log, "utf8") : result.tail);
    if (f.runner !== "playwright" || seen.code === 0) return seen;
    let written = "";
    try { written = readFileSync(report, "utf8"); } catch { /* The runner never produced a report. */ }
    // With the change applied, an app that does not start can be the change's own fault, and a timeout says nothing about the app.
    if (stopped && result.outcome !== "timeout") return { prerequisite: { what: "the app", where: `${app[0]}, for ${f.file}`, app: true,
      how: "make that script start the app inside the check sandbox, which has no outside network. It said: " + (seen.output ?? seen.tail).replaceAll(work, "").replaceAll(run, "").replaceAll(realHome, "~").replace(/\s+/g, " ").slice(-400) } };
    const config = supervisor.packageConfig(join(work, f.dir), undefined, env);
    const prerequisite = supervisor.environmentFailure(seen.output ?? seen.tail, written,
      { where: f.file + (config ? `, run with ${join(f.dir, config.path)}` : ""), baseURL: app ? undefined : config?.config.baseURL });
    return prerequisite ? { prerequisite } : seen;
  };
  const before = new Map<TestFile, Sample>();
  if (plan.sabotage) apply(plan.source);
  for (const f of plan.files) if (f.before) {
    let seen = await check(f, !plan.sabotage);
    const empty = !plan.sabotage && (f.runner === "vitest" || f.runner === "jest") && emptyModules(plan.source);
    if (empty && seen && !("prerequisite" in seen) && seen.code === 1 && seen.outcomes.length && seen.outcomes.every(o => o === null)) {
      apply(empty);
      seen = await check(f, true);
      apply(empty, true);
    }
    if (!seen) return null;
    if ("prerequisite" in seen) return seen;
    before.set(f, seen);
  }
  apply(plan.source, plan.sabotage);
  const pairs: Pair[] = [];
  for (const f of plan.files) {
    const first = before.get(f);
    const after = await check(f);
    if (!after) return null;
    if ("prerequisite" in after) return after;
    pairs.push({ before: first, after });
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
