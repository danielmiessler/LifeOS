/** Staged next to the normal check supervisor. Case reports drive the gates. Console output goes to the run notes. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { TestRunner } from "../lib/test-runner";
import type { CheckLimits } from "./check-recipe";
import type { CheckRunner } from "./claude-play";
import type { Missing } from "./playwright";

/** `shared`: the file declares this name more than once, and `suite` holds the describe titles around this one.
 *  `generated`: not one case but every case titled with none of the file's literal names, as a table or loop makes them.
 *  `pattern`: of those, only the ones whose whole title fits it. */
export type TestCase = { name: string; line: number; suite?: string[]; shared?: true; generated?: string[]; pattern?: string };
/** `untouched`: a marker test file the change leaves alone, so a test its run reports switched off is checked against the base. */
export type TestFile = { file: string; dir: string; runner: TestRunner; before: boolean; untouched?: true; cases: TestCase[]; /** The repo's command that starts the app around a browser test, script path first. */ localApp?: string[] };
export type TestPlan = { files: TestFile[]; tests: string; source: string; sabotage?: true; testData?: import("./check-recipe").TestData[] };
/** `unreachable`: every failure of this first run was the app refusing to be reached. */
export type Sample = { code: number; outcomes: ReturnType<typeof caseOutcome>[]; off?: (string[] | null)[]; tail: string; output?: string; unreachable?: true };
/** `base`: the file run with neither patch, only where `after` reports a test switched off. */
export type Pair = { before?: Sample; after: Sample; base?: Sample };
/** The box lacks what a browser test needs. The whole run stops there: it judges nothing about the change. */
export type Prerequisite = { prerequisite: Missing };

const xmlText = (s: string) => s.replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

type Attempt = { status?: string; error?: { message?: string }; errors?: { message?: string }[] };
type PlaywrightTest = { status?: string; projectName?: string; annotations?: { type?: string }[]; results?: Attempt[] };
type PlaywrightSuite = { title?: string; suites?: PlaywrightSuite[]; specs?: { title?: string; line?: number; tests?: PlaywrightTest[] }[] };
type PlaywrightSpec = NonNullable<PlaywrightSuite["specs"]>[number] & { within: string[] };
const playwrightSpecs = (s: PlaywrightSuite, within: string[] = []): PlaywrightSpec[] => {
  const at = [...within, s.title ?? ""];
  return [...(s.specs ?? []).map(x => ({ ...x, within: at })), ...(s.suites ?? []).flatMap(inner => playwrightSpecs(inner, at))];
};

type Status = "failed" | "flaky" | "passed" | null;
/** `id`: all the report says that tells this test from another, its name first. */
type Reported = { id: unknown[]; how: "passed" | "off" | "other" };
/** `down`: it failed only because the app refused the connection. */
type Result = { title: string; line?: number; suite?: string[]; status: Status; down?: boolean; tests: Reported[] };

/** A test the run never reached is also "skipped", but carries neither annotation. */
const switchedOff = (t: PlaywrightTest) => t.status === "skipped" && !!t.annotations?.some(a => a.type === "skip" || a.type === "fixme");

function playwrightResult(x: PlaywrightSpec): Result {
  const tests = x.tests ?? [];
  // The two outermost titles are the report's root and the file.
  const suite = x.within.slice(2), name = [...suite, x.title ?? ""].join(" > ");
  return { title: x.title ?? "", line: x.line, down: allRefused(thrown(tests.flatMap(t => t.results ?? []))),
    status: combined(tests.map(t => t.status === "unexpected" ? "failed" : t.status === "flaky" ? "flaky" : t.status === "expected" ? "passed" : null)),
    tests: tests.map(t => ({ id: [name, suite, x.line, t.projectName], how: switchedOff(t) ? "off" : t.status === "expected" ? "passed" : "other" })) };
}

/** A refused connection or unstarted webServer thrown as the error itself, not an assertion that quotes one. */
const REFUSED = /^(?:[\w.]*(?:Error)?:\s*)*(?:net::ERR_CONNECTION_REFUSED|NS_ERROR_CONNECTION_REFUSED|connect ECONNREFUSED|Could not connect to (?:the )?(?:server|localhost|127\.0\.0\.1)|Timed out waiting \d+ms from config\.webServer|Process from config\.webServer)/;
const refused = (message = "") => REFUSED.test(stripVTControlCharacters(message).trim());
const thrown = (attempts: Attempt[]) => attempts.filter(a => a.status && a.status !== "passed" && a.status !== "skipped").map(a => a.error?.message ?? a.errors?.[0]?.message);
const allRefused = (messages: (string | undefined)[]) => messages.length > 0 && messages.every(refused);

/** A run whose every failure was the app being out of reach, including one before any case. */
function unreached(report: string, output: string): boolean {
  let json: PlaywrightSuite & { errors?: { message?: string }[] };
  try { json = JSON.parse(report); } catch { return output.split("\n").some(line => refused(line)); }
  return allRefused([...(json.errors ?? []).map(e => e.message),
    ...playwrightSpecs(json).flatMap(x => thrown((x.tests ?? []).flatMap(t => t.results ?? [])))]);
}

// A flaky case failed before it passed: not a pass, and no proof of a failure either.
const combined = (all: Status[]): Status => all.includes("failed") ? "failed" : all.includes("flaky") ? "flaky" : all.length && all.every(s => s === "passed") ? "passed" : null;

function results(runner: TestRunner, report: string): Result[] {
  if (runner === "bun") {
    return [...report.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)].map(m => {
      const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[1]!)?.[1];
      const body = m[3] ?? "";
      const status: Status = /<(?:failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? null : "passed";
      const title = xmlText(attr("name") ?? ""), line = Number(attr("line"));
      return { title, line, status, tests: [{ id: [title, line, attr("classname")], how: /<skipped\b/.test(body) ? "off" : status === "passed" ? "passed" : "other" }] };
    });
  }
  let json: { testResults?: { assertionResults?: { title?: string; status?: string; ancestorTitles?: string[] }[] }[] } & PlaywrightSuite;
  try { json = JSON.parse(report); } catch { return []; }
  if (runner === "playwright") return playwrightSpecs(json).map(playwrightResult);
  return (json.testResults ?? []).flatMap(r => r.assertionResults ?? []).map(a => {
    const title = a.title ?? "", suite = a.ancestorTitles?.filter(Boolean);
    const off = ["skipped", "pending", "todo", "disabled"].includes(a.status ?? "");
    return { title, suite, status: a.status === "failed" ? "failed" : a.status === "passed" ? "passed" : null,
      tests: [{ id: [[...suite ?? [], title].join(" > "), suite], how: off ? "off" : a.status === "passed" ? "passed" : "other" }] };
  });
}

function matching(runner: TestRunner, report: string, c: TestCase): Result[] {
  const byLine = runner === "bun" || runner === "playwright";
  const fits = c.pattern === undefined ? undefined : new RegExp(`^(?:${c.pattern})$`, "s");
  const mine = results(runner, report).filter(r => c.generated ? !c.generated.includes(r.title) && (!fits || fits.test(r.title)) : r.title === c.name && (!byLine || r.line === c.line));
  const inSuite = mine.filter(r => c.suite && r.suite && r.suite.length === c.suite.length && r.suite.every((title, i) => title === c.suite![i]));
  return inSuite.length ? inSuite : mine;
}

/** Every test behind a case, each marked on or off, to compare with the base. Null unless one is switched off and the rest
 *  passed, and where a switched-off test is identical to one that ran, since the report can't tell them apart. */
export function caseOff(runner: TestRunner, report: string, c: TestCase): string[] | null {
  const all = matching(runner, report, c).flatMap(r => r.tests);
  const off = new Set(all.flatMap(t => t.how === "off" ? [JSON.stringify(t.id)] : []));
  if (!off.size || all.some(t => t.how === "other" || (t.how === "passed" && off.has(JSON.stringify(t.id))))) return null;
  return all.map(t => JSON.stringify([...t.id, t.how])).sort();
}

/** What the runner's own report says this case did: failed, passed, or null when it did not run it (filtered, skipped, never reached).
 *  `mixed`: tests that can't be told apart disagree. `unreachable`: in the `first` run, only a refused connection failed it. */
export function caseOutcome(runner: TestRunner, report: string, c: TestCase, first = false): Status | "mixed" | "unreachable" {
  const byLine = runner === "bun" || runner === "playwright";
  const mine = matching(runner, report, c);
  // Vitest and Jest report no line, so a failure among same-named tests may be another declaration's.
  if (c.shared && !byLine && mine.some(r => r.status === "failed") && !mine.every(r => r.status === "failed")) return "mixed";
  if (first && mine.some(r => r.down) && mine.every(r => r.down || r.status === "passed")) return "unreachable";
  return combined(mine.map(r => r.status));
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

export function sample(file: TestFile, report: string, code: number, output: string, first = false): Sample {
  let written = "";
  try { written = readFileSync(report, "utf8"); } catch { /* The runner never produced a report. */ }
  const off = file.untouched ? file.cases.map(c => caseOff(file.runner, written, c)) : [];
  return { code, output, tail: output.trim().slice(-600), outcomes: file.cases.map(c => caseOutcome(file.runner, written, c, first)), ...(off.some(Boolean) && { off }),
    ...(first && code !== 0 && file.runner === "playwright" && unreached(written, output) && { unreachable: true as const }) };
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
  const absent = plan.testData && supervisor.testDataFor(plan.testData, plan.files.flatMap(f => [f.dir, f.file]))
    .find(d => !supervisor.testDataDir(d.source, realHome));
  if (absent) return { prerequisite: supervisor.missingData(absent.name, `testData ${absent.name} for ${absent.when.join(", ")}`) };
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
  const box = { os: "linux" as const, realHome, work, run, audit: false, ...extra, testData: plan.testData };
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
  const check = async (f: TestFile, unchanged = false, first = false): Promise<Sample | Prerequisite | null> => {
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
      { kind: "test", script: "quality", timeoutMs: 600_000, scripts: { quality: test }, touched: [f.file] },
    ], envForFile, runner);
    const started = app && existsSync(exit);
    const own = started && result?.outcome !== "timeout" ? readFileSync(exit, "utf8").trim() : "";
    // A command the box lacks judges nothing, except inside the start command, whose own words say what is missing.
    const code = own ? Number(own) : result?.exit ?? 124, stopped = app && unchanged && !started;
    if (!result || result.outcome === "error" || (!stopped && (code === 127 || code === 126 || (!own && result.outcome === "partial")))) return null;
    const seen = sample(f, report, code, existsSync(log) ? readFileSync(log, "utf8") : result.tail, first);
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
    let seen = await check(f, !plan.sabotage, true);
    const empty = !plan.sabotage && (f.runner === "vitest" || f.runner === "jest") && emptyModules(plan.source);
    if (empty && seen && !("prerequisite" in seen) && seen.code === 1 && seen.outcomes.length && seen.outcomes.every(o => o === null)) {
      apply(empty);
      seen = await check(f, true, true);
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
  const recheck = plan.files.flatMap((f, i) => f.untouched && pairs[i]!.after.code === 0 && pairs[i]!.after.off ? [i] : []);
  if (recheck.length) {
    // Both patches come off: a test helper in the change can switch a test off as well as its source can.
    apply(plan.tests, true);
    if (!plan.sabotage) apply(plan.source, true);
    for (const i of recheck) {
      const base = await check(plan.files[i]!, true);
      if (!base) return null;
      if ("prerequisite" in base) return base;
      pairs[i]!.base = base;
    }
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
