import { createHash } from "node:crypto";
import { posix } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Runner } from "./act";
import type { QueueCheck } from "./ledger";
import { declaredTestName } from "./quality";

type RunLink = { detailsUrl?: string; targetUrl?: string; databaseId?: number };
type ChangedFile = { filename: string; status: string; patch?: string };
type TestMatcher = { filename: string; file: RegExp; evidence: RegExp };

const testFile = /^(?:.+\.(?:test|spec)\..+|test_.+\.py|.+_test\.(?:py|go))$/;

export function actionsRun(check: RunLink) {
  return /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(check.detailsUrl ?? check.targetUrl ?? "");
}

function matcher(terms: string[]) {
  const pattern = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`(?<![\\w.-])(?:${pattern})(?![\\w.-])`);
}

function testMatchers(files: ChangedFile[]): TestMatcher[] {
  const counts = new Map<string, number>();
  const tests = files.map(({ filename, patch }) => {
    const aliases = new Set([posix.basename(filename)]);
    for (const line of patch?.split("\n") ?? []) {
      if (!/^[+ ]/.test(line)) continue;
      const name = declaredTestName(line);
      if (name) aliases.add(name);
    }
    for (const alias of aliases) counts.set(alias, (counts.get(alias) ?? 0) + 1);
    return { filename, aliases };
  });
  return tests.map(({ filename, aliases }) => {
    const terms = [filename, ...[...aliases].filter(alias => alias !== filename && counts.get(alias) === 1)];
    const basename = posix.basename(filename);
    const file = matcher(terms.filter(term => term === filename || term === basename));
    return { filename, file, evidence: matcher(terms) };
  });
}

function ranTests(log: string, tests: TestMatcher[], seen: Set<TestMatcher>, skipped: Set<TestMatcher>) {
  for (const raw of log.split("\n")) {
    // gh prefixes each line with the job, step and timestamp, which can repeat the test command.
    const line = plainLog(raw).replace(/^[^\t]*\t[^\t]*\t\d{4}-\S+\s+/, "");
    if (/##\[group\]|:\s*$|^\s*(?:Run |\+ |\$ |(?:bun|deno|node|pytest|vitest|jest)\s)/.test(line)) continue;
    const summary = /\b(\d+)\s+tests?\s*\|\s*(\d+)\s+skipped\b/i.exec(line);
    const allSkipped = summary && Number(summary[1]) === Number(summary[2]);
    const skipLine = !summary && /(?:^|\s|\()(?:skip(?:ped|ping)?|ignored|disabled|todo|not run|filtered out|no tests? found)\b|↓/i.test(line.replace(/\b0 skipped\b/gi, ""));
    for (const test of tests) {
      if (allSkipped || skipLine) {
        const file = test.file.exec(line);
        if (!file) continue;
        // A skipped case can include its suite path, e.g. "↓ file.test.ts > case".
        const suffix = line.slice(file.index + file[0].length).trim();
        if (allSkipped || !suffix || /^(?:\(\d+\s+tests?\b|\(?skip(?:ped)?\b|↓)/i.test(suffix)) skipped.add(test);
      } else if (test.evidence.test(line)) seen.add(test);
    }
  }
}

type Kind = "pytest" | "vitest" | "jest" | "bun" | "go";
type Invocation = { kind: Kind; paths: { path: string; deep: boolean }[] };
type Segment = { commands: string[]; output: string[] };

/** Flags that take the next token as their value, so that value is never read as a path. */
const VALUE_FLAGS: Record<Kind, Set<string>> = {
  pytest: new Set(["-c", "-o", "-p", "-n", "-W", "-r", "--rootdir", "--confcutdir", "--basetemp", "--maxfail", "--junitxml", "--junit-xml", "--cov",
    "--cov-report", "--cov-config", "--durations", "--ignore", "--ignore-glob", "--log-level", "--tb", "--timeout", "--dist", "--import-mode"]),
  vitest: new Set(["-c", "-r", "--config", "--root", "--dir", "--project", "--reporter", "--outputFile", "--shard", "--environment", "--pool",
    "--exclude", "--maxWorkers", "--minWorkers", "--testTimeout", "--retry", "--mode", "--workspace"]),
  jest: new Set(["-c", "-w", "--config", "--shard", "--maxWorkers", "--reporters", "--rootDir", "--roots", "--selectProjects",
    "--testPathIgnorePatterns", "--outputFile", "--testTimeout", "--coverageDirectory"]),
  bun: new Set(["--timeout", "--rerun-each", "--preload", "--coverage-dir", "--coverage-reporter", "--reporter", "--reporter-outfile", "--max-concurrency"]),
  go: new Set(["-count", "-timeout", "-p", "-parallel", "-tags", "-coverprofile", "-coverpkg", "-covermode", "-bench", "-benchtime", "-cpu", "-exec",
    "-o", "-vet", "-shuffle", "-ldflags", "-gcflags", "-mod", "-C"]),
};
/** Flags that run only some of the tests in the files they are given. */
const FILTER_FLAGS: Record<Kind, Set<string>> = {
  pytest: new Set(["-k", "-m", "--deselect", "--lf", "--last-failed", "--sw", "--stepwise"]),
  vitest: new Set(["-t", "--testNamePattern", "--changed", "--related"]),
  jest: new Set(["-t", "--testNamePattern", "-o", "--onlyChanged", "--changedSince", "--lastCommit", "--testPathPattern", "--findRelatedTests"]),
  bun: new Set(["-t", "--test-name-pattern", "--only"]),
  go: new Set(["-run", "-skip"]),
};
const WRAPPERS = new Set(["bunx", "npx", "pnpx", "pnpm", "yarn", "exec", "dlx", "uv", "poetry", "pipenv", "hatch", "pdm", "rye", "run", "time", "env"]);

function invocation(command: string): Invocation | undefined {
  const words = command.trim().split(/\s+/).map(w => w.replace(/^["']|["']$/g, ""));
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) return;
    if (/^[A-Za-z_]\w*=/.test(w) || WRAPPERS.has(w) || (w === "bun" && (words[i + 1] === "x" || words[i + 1] === "run"))) i += w === "bun" ? 2 : 1;
    else if (/^python[\d.]*$/.test(w) && words[i + 1] === "-m") i += 2;
    else break;
  }
  const runner = posix.basename(words[i]!), next = words[i + 1];
  const kind: Kind | undefined = runner === "pytest" || runner === "py.test" ? "pytest" : runner === "vitest" ? "vitest" : runner === "jest" ? "jest"
    : runner === "bun" && next === "test" ? "bun" : runner === "go" && next === "test" ? "go" : undefined;
  if (!kind) return;
  const args = words.slice(i + (kind === "bun" || kind === "go" || (kind === "vitest" && next === "run") ? 2 : 1));
  const paths: Invocation["paths"] = [];
  for (let a = 0; a < args.length; a++) {
    const arg = args[a]!;
    if (arg.startsWith("-")) {
      const flag = arg.split("=")[0]!;
      if (FILTER_FLAGS[kind].has(flag)) return { kind, paths: [] };
      if (!arg.includes("=") && VALUE_FLAGS[kind].has(flag)) a++;
      continue;
    }
    if (/[$*?[{~]|::|(?:^|\/)\.\.(?:\/|$)|^\//.test(arg)) continue;
    if (kind === "go" && !/^\.(?:\/|$)/.test(arg)) continue;
    const deep = kind !== "go" || /(?:^|\/)\.\.\.$/.test(arg);
    const path = arg.replace(/(?:^|\/)\.\.\.$/, "").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "").replace(/^\.$/, "");
    // Only Go names each package it ran, so only Go may run from the working directory without naming a path.
    if (!path && (kind !== "go" || !deep)) continue;
    paths.push({ path, deep });
  }
  return { kind, paths };
}

/** Whether `path`, relative to a working directory somewhere in the repo, is `file` or a directory above it. */
function covers({ path, deep }: Invocation["paths"][number], file: string) {
  if (!path) return true;
  const want = path.split("/"), have = file.split("/");
  const ends = deep ? have.map((_, i) => i + 1) : [have.length - 1];
  return ends.some(end => end >= want.length && want.every((w, j) => have[end - want.length + j] === w));
}

/** Each step of the log: the commands it ran and what they printed. */
function segments(log: string): Segment[] {
  const out: Segment[] = [];
  let current: Segment | undefined, step: string | undefined, part: "script" | "env" | "output" = "output", continued = "";
  for (const raw of log.split("\n")) {
    const plain = plainLog(raw).replaceAll("\uFEFF", "");
    const prefix = /^([^\t]*\t[^\t]*)\t\d{4}-\S+\s?/.exec(plain);
    const line = (prefix ? plain.slice(prefix[0].length) : plain).trim();
    const header = line.startsWith("##[group]Run ");
    if (!current || (prefix?.[1] ?? "") !== step || header) {
      current = { commands: [], output: [] };
      out.push(current);
      step = prefix?.[1] ?? "";
      part = header ? "script" : "output";
      if (header) continue;
    }
    if (part !== "output") {
      if (line.startsWith("##[endgroup]")) part = "output";
      else if (/^shell:\s/.test(line)) part = "env";
      else if (part === "script") {
        continued += line.replace(/\\$/, " ");
        if (!line.endsWith("\\")) { current.commands.push(...continued.split(/&&|\|\||;|\|/)); continued = ""; }
      }
      continue;
    }
    const echoed = /^[+$]\s+(.*)$/.exec(line)?.[1];
    if (echoed === undefined) current.output.push(line);
    else current.commands.push(...echoed.split(/&&|\|\||;|\|/));
  }
  return out;
}

type Outcome = { clean: number; dirty: boolean; packages: string[] };

function outcome(kind: Kind, lines: string[]): Outcome {
  const result: Outcome = { clean: 0, dirty: false, packages: [] };
  const only = (parts: string[], word: string) => parts.length === 1 && new RegExp(`^[1-9]\\d* ${word}$`).test(parts[0]!);
  for (const line of lines) {
    if (line.startsWith("##[error]")) result.dirty = true;
    let m: RegExpExecArray | null;
    if (kind === "pytest" && (m = /^=*\s*((?:\d+ \w+|no tests ran)(?:, \d+ \w+)*) in [\d.]+s\b.*?=*$/.exec(line))) {
      const parts = m[1]!.split(", ").filter(p => !/^\d+ warnings?$/.test(p));
      if (only(parts, "passed")) result.clean++;
      else result.dirty = true;
    } else if (kind === "vitest" && (m = /^Tests\s+(.+?)\s+\((\d+)\)$/.exec(line))) {
      if (only(m[1]!.split(" | "), "passed") && m[1]!.startsWith(`${m[2]} `)) result.clean++;
      else result.dirty = true;
    } else if (kind === "vitest" && /^(?:Test Files\s.*\b(?:failed|skipped)\b|Errors\s+\d+\s+errors?\b)/.test(line)) result.dirty = true;
    else if (kind === "jest" && (m = /^Tests:\s+(.+), (\d+) total$/.exec(line))) {
      if (only(m[1]!.split(", "), "passed") && m[1]!.startsWith(`${m[2]} `)) result.clean++;
      else result.dirty = true;
    } else if (kind === "jest" && /^Test Suites:.*\b(?:failed|skipped)\b/.test(line)) result.dirty = true;
    else if (kind === "bun" && /^[1-9]\d* pass$/.test(line)) result.clean++;
    else if (kind === "bun" && /^[1-9]\d* (?:fail|skip|todo|errors?)$/.test(line)) result.dirty = true;
    else if (kind === "go" && (m = /^ok\s+(\S+)\s/.exec(`${line} `))) result.packages.push(m[1]!);
    else if (kind === "go" && /^(?:FAIL\b|--- (?:FAIL|SKIP)\b|panic:)/.test(line)) result.dirty = true;
  }
  return result;
}

/** Changed test files a quiet runner covered by path in a run that passed with nothing failed or skipped. */
function quietlyPassed(log: string, files: string[]) {
  const passed = new Set<string>();
  for (const { commands, output } of segments(log)) {
    const runs = commands.map(invocation).filter(run => run !== undefined);
    for (const kind of new Set(runs.map(run => run.kind))) {
      const mine = runs.filter(run => run.kind === kind);
      const result = outcome(kind, output);
      if (result.dirty || (kind === "go" ? !result.packages.length : result.clean < mine.length)) continue;
      for (const file of files) {
        const dir = posix.basename(posix.dirname(file));
        if (kind === "go" && !result.packages.some(pkg => posix.basename(pkg) === dir)) continue;
        if (mine.some(run => run.paths.some(path => covers(path, file)))) passed.add(file);
      }
    }
  }
  return passed;
}

// `gh run view --log` prints colour codes as the text `^[[36;1m`, not as escape bytes.
export const plainLog = (raw: string) => stripVTControlCharacters(raw).replace(/\^\[\[[0-9;]*[A-Za-z]/g, "");

// A job can move between workflows. Keep only a digest of a specific diagnostic, never the raw log.
export function failureSignature(tail: string) {
  const diagnostic = plainLog(tail).split("\n")
    .map(line => line.replace(/^.*?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\s+/, "").trim())
    .find(line => /\b(?:assertionerror|typeerror|referenceerror|syntaxerror|error TS\d+|FAIL(?:ED)? [\w./-]+\.(?:test|spec)\.)/i.test(line));
  return diagnostic && createHash("sha256").update(diagnostic).digest("hex");
}

export async function changedTestsSeen(repo: string, prUrl: string, expected: number, checks: RunLink[], runner: Runner) {
  const number = prUrl.split("/").filter(Boolean).at(-1);
  try {
    const pages: ChangedFile[][] = JSON.parse(await runner("gh", ["api", `repos/${repo}/pulls/${number}/files?per_page=100`, "--paginate", "--slurp"]));
    const changed = pages.flat();
    if (changed.length !== expected) return false;
    const files = changed.filter(f => f.status !== "removed" && testFile.test(posix.basename(f.filename)));
    if (!files.length) return true;
    const tests = testMatchers(files);
    // A required check can be a summary job. Read all jobs once per workflow run.
    const runs = new Set<string>();
    // Required checks can come from workflows that run no tests, so look across every run together.
    const seen = new Set<TestMatcher>(), skipped = new Set<TestMatcher>();
    for (const check of checks) {
      const run = actionsRun(check)?.[1];
      if (!run || runs.has(run)) continue;
      const log = await runner("gh", ["run", "view", "--repo", repo, run, "--log"]);
      ranTests(log, tests, seen, skipped);
      const passed = quietlyPassed(log, tests.map(test => test.filename));
      for (const test of tests) if (passed.has(test.filename)) seen.add(test);
      runs.add(run);
    }
    return seen.size === tests.length && !skipped.size;
  } catch {
    return false;
  }
}

const RED = new Set(["failure", "timed_out", "startup_failure"]);

async function runnerFailure(repo: string, link: string | undefined, runner: Runner, checkId?: number) {
  const job = actionsRun({ detailsUrl: link })?.[2];
  if (!job) return;
  if (!(await runner("gh", ["api", `repos/${repo}/actions/jobs/${job}`, "--jq", ".runner_name // empty"])).trim())
    return `never got a runner (${link})`;
  // An assigned runner can disappear before it uploads its log.
  const annotations = await runner("gh", ["api", `repos/${repo}/check-runs/${checkId ?? job}/annotations?per_page=100`, "--paginate",
    "--jq", '.[] | select(.annotation_level == "failure") | .message']);
  if (lostRunner(annotations)) return `lost its runner (${link})`;
}

export const lostRunner = (text: string) => /\brunner (?:has |was )?(?:lost (?:communication|connection)|disconnected|went offline|stopped responding)|\blost (?:communication|connection) (?:with|to) (?:the )?runner\b/i.test(text);

export type BaseRun = { tip: string; state: "red" | "green" | "none"; link?: string };

/** The latest completed run of the check `name` on the tip of `base`: red, green, or none yet. */
export async function baseRun(repo: string, base: string, name: string, runner: Runner): Promise<BaseRun> {
  const tip = (await runner("gh", ["api", `repos/${repo}/git/ref/heads/${base}`, "--jq", ".object.sha"])).trim();
  const out = (await runner("gh", ["api", `repos/${repo}/commits/${tip}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`,
    "--jq", '[.check_runs[] | select(.status == "completed")][0] | select(. != null) | {conclusion, link: .html_url} | @json'])).trim();
  const run: { conclusion?: string | null; link?: string | null } = out ? JSON.parse(out) : {};
  const state = RED.has(run.conclusion ?? "") ? "red" : ["success", "neutral", "skipped"].includes(run.conclusion ?? "") ? "green" : "none";
  return { tip, state, ...(run.link && { link: run.link }) };
}

export async function notPrsFault(repo: string, base: string, check: { name: string; link?: string; context?: string; id?: number }, runner: Runner) {
  const lost = await runnerFailure(repo, check.link, runner, check.id);
  if (lost) return lost;
  const run = await baseRun(repo, base, check.name, runner);
  if (run.state === "red") return `also fails on ${base} at ${run.tip.slice(0, 12)}${run.link ? ` (${run.link})` : ""}`;
  if (check.context) {
    const state = await runner("gh", ["api", `repos/${repo}/commits/${run.tip}/status?per_page=100`, "--paginate",
      "--jq", `.statuses[] | select(.context == ${JSON.stringify(check.context)}) | .state`]);
    if (/^(failure|error)$/m.test(state)) return `also fails on ${base} at ${run.tip.slice(0, 12)}`;
  }
}

const QUEUE_EVENTS = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) { pullRequest(number:$number) {
    timelineItems(last:2, itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
      nodes { __typename ... on AddedToMergeQueueEvent { createdAt } ... on RemovedFromMergeQueueEvent { createdAt reason } }
    }
  } }
}`;
type QueueEvent = { __typename: string; createdAt: string; reason?: string | null };
type QueueRun = { name: string; link: string | null; id: number; status: string; conclusion: string | null };

/** Whether GitHub's removal reason says a check failed or timed out, as opposed to a person, a conflict or a cleared queue. */
export function checkCausedRemoval(reason: string | null | undefined) {
  const words = (reason ?? "").toLowerCase().replace(/[_-]+/g, " ");
  return /\b(?:ci|checks?|status(?:es)?)\b/.test(words) && /\b(?:fail\w*|timed? ?out|timeout)\b/.test(words);
}

/**
 * Why the PR left its merge queue, and the required checks that failed on the queue's `gh-readonly-queue/<base>/pr-<n>-<sha>` run.
 * Only a removal GitHub attributes to failed checks can authorize a CI repair.
 */
export async function queueRemoval(repo: string, number: string, base: string, runner: Runner, required: ReadonlySet<string>) {
  const [owner, name] = repo.split("/");
  const events: QueueEvent[] = JSON.parse(await runner("gh", ["api", "graphql", "-f", `query=${QUEUE_EVENTS}`, "-f", `owner=${owner}`, "-f", `name=${name}`,
    "-F", `number=${number}`, "--jq", ".data.repository.pullRequest.timelineItems.nodes"]) || "[]");
  const removed = events.at(-1)?.__typename === "RemovedFromMergeQueueEvent" ? events.at(-1) : undefined;
  if (!removed?.reason) return;
  const why = `GitHub removed it from the merge queue: ${removed.reason}`;
  if (!checkCausedRemoval(removed.reason)) {
    const conflict = /\bconflicts?\b/i.test(removed.reason.replaceAll("_", " "));
    return { removedFor: conflict ? why : `${why}, not for a failed check; left for the principal`, checks: [] as QueueCheck[], conflict };
  }
  const added = events.findLast(e => e.__typename === "AddedToMergeQueueEvent");
  const since = added ? `&created=${encodeURIComponent(`>=${added.createdAt}`)}` : "";
  // Runs come newest first; the queue ref is named for the base commit the group was built on.
  const sha = (await runner("gh", ["api", `repos/${repo}/actions/runs?event=merge_group&per_page=100${since}`, "--paginate", "--jq",
    `.workflow_runs[] | select(.head_branch | startswith(${JSON.stringify(`gh-readonly-queue/${base}/pr-${number}-`)})) | .head_sha`])).trim().split("\n")[0];
  if (!sha) return;
  const runs: QueueRun[] = (await runner("gh", ["api", `repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100`, "--paginate", "--jq",
    '.check_runs[] | select(.conclusion != "success" and .conclusion != "neutral" and .conclusion != "skipped") | {name, link: .details_url, id, status, conclusion} | @json']))
    .split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  const checks: QueueCheck[] = [];
  for (const run of runs) {
    if (!required.has(run.name)) continue;
    const link = run.link ?? undefined;
    // The queue cancels the rest of a group once one required check fails.
    const failed = run.status === "completed" && RED.has(run.conclusion ?? "");
    const notPr = failed ? await notPrsFault(repo, base, { name: run.name, link, id: run.id }, runner) : await runnerFailure(repo, link, runner, run.id);
    if (!failed && !notPr) continue;
    checks.push({ name: run.name, ...(link && { link }), id: run.id, ...(notPr && { notPr }) });
  }
  return { conflict: false, removedFor: checks.length ? `${why} (${checks.map(c => c.name).join(", ")})` : `${why}, but no required check failed`, checks };
}
