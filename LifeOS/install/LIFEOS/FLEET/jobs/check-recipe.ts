import { cpus } from "node:os";
import { join, posix } from "node:path";
import type { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";

export type CheckLimits = { workers?: number; budget?: number; repoBudget?: number; capacity?: number };
type JobCheck = { install: string[]; test: string } | { unavailable: string };
export type CheckSpec = { kind: "test" | "typecheck" | "lint" | "build"; script: string; timeoutMs: number; scope?: "root"; package?: string; ci?: JobCheck };
export const perPackageChecks = (checks: CheckSpec[]) => !checks.length || checks.some(c => c.package !== undefined);
export const automaticBudgetMs = 3 * 1_800_000;
export const workerWaitMs = 1_800_000;
export const executionBudgetMs = (checks: CheckSpec[]) =>
  checks.reduce((sum, c) => sum + c.timeoutMs, 0) + (perPackageChecks(checks) ? automaticBudgetMs : 0);
export const scriptName = /^[A-Za-z0-9][\w:.-]{0,63}$/;
type Scripts = Record<string, unknown>;
type Invocation = { partial?: boolean; dir: string; workspace?: string; script: string; kind: CheckSpec["kind"] };
type Defaults = { run?: { "working-directory"?: string } };
type Settings = { env?: unknown; services?: unknown; container?: unknown };
type Conditional = { if?: unknown; "continue-on-error"?: unknown };
type Step = Settings & Conditional & { name?: string; uses?: string; run?: string; "working-directory"?: string; shell?: string };
type Job = Settings & Conditional & { defaults?: Defaults; uses?: string; steps?: Step[] };
type Workflow = Settings & { on?: unknown; defaults?: Defaults; jobs?: Record<string, Job> };

function kindOf(script: string): CheckSpec["kind"] | undefined {
  if (/^build(?:$|[:.-])/.test(script)) return "build";
  if (/^test(?:$|[:.-])/.test(script)) return "test";
  if (/^(?:type-?check|check-types)(?:$|[:.-])/.test(script)) return "typecheck";
  if (/^lint(?:$|[:.-])/.test(script)) return "lint";
}

/** Accept entire simple invocations only. Never return workflow arguments, expressions or shell text. */
function invocation(line: string, cwd: string): Invocation | undefined {
  if (typeof cwd !== "string" || cwd.includes("$")) return;
  const cd = /^cd ([\w@./-]+)\s*&&\s*/.exec(line);
  if (cd) { cwd = posix.join(cwd, cd[1]!); line = line.slice(cd[0].length); }
  const words = line.split(/\s+/);
  const manager = words.shift();
  if (!manager || !["npm", "pnpm", "yarn", "bun"].includes(manager)) return;
  let workspace: string | undefined;
  const spec = /^(--workspace|-w|--prefix|--cwd|--dir|-C|--filter|workspace)(?:=(.+))?$/;
  const selector = () => {
    const m = spec.exec(words[0] ?? "");
    if (!m) return true;
    words.shift();
    const value = m[2] ?? words.shift();
    if (!value || !/^[\w@./-]+$/.test(value)) return false;
    if (["--prefix", "--cwd", "--dir", "-C"].includes(m[1]!)) cwd = posix.join(cwd, value);
    else workspace = value.replace(/^\.\//, "");
    return true;
  };
  if (!selector()) return;
  const explicit = words[0] === "run" || words[0] === "run-script";
  if (explicit) words.shift();
  const script = words.shift() ?? "", kind = kindOf(script);
  if (!kind || !scriptName.test(script) || (!explicit && manager !== "pnpm" && manager !== "yarn" && !(manager === "npm" && script === "test"))) return;
  if (words.length && (workspace || !selector())) return;
  if (words.length || !/^[\w@./-]+$/.test(cwd) || cwd.startsWith("/") || cwd.split("/").includes("..")) return;
  return { dir: posix.normalize(cwd).replace(/\/$/, ""), workspace, script, kind };
}

// Only complete setup commands can be ignored. A shell suffix or an expression might run another check.
const setupAction = /^(?:actions\/(?:checkout|setup-[\w-]+|cache(?:\/(?:restore|save))?|upload-artifact)|oven-sh\/setup-bun|pnpm\/action-setup|codecov\/(?:codecov-action|test-results-action)|coverallsapp\/github-action)@[\w.-]+$/i;
const setupCommand = /^(?:npm ci|(?:npm|pnpm|yarn|bun) install)(?: --(?:frozen-lockfile|immutable|ignore-scripts|no-audit|no-fund))*$/;
const coverageUpload = /^(?:(?:bunx|npx) )?(?:codecov(?: upload-process)?|coveralls)(?: [\w@./:=+-]+)*$/;

function branchMatches(patterns: unknown, branch: string) {
  if (!Array.isArray(patterns)) throw new Error("Expected branch patterns");
  let included = false;
  for (const pattern of patterns) {
    const negative = pattern.startsWith("!");
    if (new Bun.Glob(negative ? pattern.slice(1) : pattern).match(branch)) included = !negative;
  }
  return included;
}

function runsOnDefault(on: unknown, branch?: string) {
  if (typeof on === "string" || Array.isArray(on)) {
    const events = Array.isArray(on) ? on : [on];
    return events.includes("pull_request") || events.includes("push");
  }
  if (!on || typeof on !== "object") return false;
  return ["pull_request", "push"].some(event => {
    if (!Object.hasOwn(on, event)) return false;
    const filters = (on as Record<string, Record<string, unknown> | null>)[event] ?? {};
    if (event === "push" && ("tags" in filters || "tags-ignore" in filters) &&
        !("branches" in filters || "branches-ignore" in filters)) return false;
    if (!branch) return true;
    return (!filters.branches || branchMatches(filters.branches, branch)) &&
      (!filters["branches-ignore"] || !branchMatches(filters["branches-ignore"], branch));
  });
}

const staticValue = (value: unknown, expected: boolean) =>
  value === expected || (typeof value === "string" && value.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "") === String(expected));
const optional = (node: Conditional) => staticValue(node.if, false) || staticValue(node["continue-on-error"], true);
const harmlessEnv = /^(?:CI|FORCE_COLOR|NO_COLOR|NODE_OPTIONS|TERM|TURBO_\w+|DO_NOT_TRACK|NEXT_TELEMETRY_DISABLED)$/;
function dependsOnSettings({ env, services, container }: Settings) {
  if (services !== undefined || container !== undefined) return true;
  if (env === undefined) return false;
  if (!env || typeof env !== "object" || Array.isArray(env)) return true;
  return Object.entries(env).some(([key, value]) => !harmlessEnv.test(key) ||
    !["string", "number", "boolean"].includes(typeof value) || /\$\{\{[\s\S]*\bsecrets\b/i.test(String(value)));
}

function workingDirectory(workflow: Workflow, job: Job, step: Step) {
  return step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ".";
}

// Tie literal negative filters to the test run that owns them. A comment, another
// workflow, or a lint-only exclusion is not evidence for replacing a test script.
function testExclusions(job: Job) {
  const excluded = new Set<string>();
  if (optional(job) || !Array.isArray(job.steps)) return excluded;
  for (const step of job.steps) {
    if (optional(step) || typeof step.run !== "string") continue;
    for (const line of step.run.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
      const command = line.trim().split(/\s+#|[;&|]/)[0]!;
      if (!/^(?:(?:npx|bunx|pnpm|yarn)\s+)?turbo\s+(?:run\s+)?(?:[\w:.-]+\s+)*test(?:\s|$)/.test(command)) continue;
      for (const m of command.matchAll(/\s--filter(?:=|\s+)(['"]?)!([\w@./-]+)\1(?=\s|$)/g))
        excluded.add(m[2]!.replace(/^\.\//, ""));
    }
  }
  return excluded;
}

// Only simple literal commands are replayable. Actions themselves never run on
// the box. Tool setup can use an existing executable in the sandbox.
const localAction = /^(?:actions\/(?:checkout|setup-(?:python|node|go|java|dotnet|ruby)|cache)|oven-sh\/setup-bun)@[\w.-]+$/i;
const literalCommand = /^[\w./-]+(?:[ \t]+(?:[\w@./:=,+%-]+|'[\w@./:=,+%<>!-]+'|"[\w@./:=,+%<>!-]+"))*$/;
const installCommand = /^(?:[\w./-]+\s+(?:-m\s+pip\s+)?install|go mod download|cargo fetch|dotnet restore)(?:\s|$)/;
const testCommand = /^(?:(?:[\w./-]+\s+)?(?:-m\s+)?(?:[\w./-]*tests?|jest|rspec|--test)|make check)(?:\s|$)/i;
type Dedicated = { dir: string; excluded: Set<string>; check: JobCheck };

export function excludedPackage(job: Dedicated, name?: unknown) {
  return job.excluded.has(job.dir) || job.excluded.has(typeof name === "string" ? name : posix.basename(job.dir));
}

function dedicatedChecks(workflow: Workflow, jobs: Job[]): Dedicated[] {
  const filters = jobs.map(testExclusions);
  const checks: Dedicated[] = [];
  if (!filters.some(f => f.size)) return checks;
  for (const [index, job] of jobs.entries()) {
    if (optional(job) || !Array.isArray(job.steps)) continue;
    const excluded = new Set(filters.flatMap((f, i) => i === index ? [] : [...f]));
    if (!excluded.size) continue;
    const install: string[] = [];
    let unavailable = [workflow, job].some(dependsOnSettings) ? "unsupported CI settings" : "";
    let installDir: string | undefined;
    for (const step of job.steps) {
      if (optional(step)) continue;
      if (dependsOnSettings(step) || (step.shell && !/^(?:ba)?sh$/.test(step.shell))) unavailable = "unsupported CI settings";
      if (step.uses !== undefined) {
        if (!localAction.test(step.uses)) unavailable = "unsupported CI setup action";
        continue;
      }
      if (typeof step.run !== "string") continue;
      let dir = workingDirectory(workflow, job, step);
      if (typeof dir !== "string" || !/^[\w@./-]+$/.test(dir) || dir.startsWith("/") || dir.split("/").includes("..")) {
        unavailable = "unsupported CI directory";
        continue;
      }
      dir = posix.normalize(dir).replace(/\/$/, "");
      const lines = step.run.replace(/\\\r?\n/g, " ").split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith("#"));
      // A directory guard before the test is not a setup command. Never copy
      // its shell control flow or diagnostic text into the check.
      if (/^if \[ ! -d [\w./-]+ \]; then$/.test(lines[0] ?? "") && lines[1]?.startsWith("echo ") &&
          lines[2] === "exit 1" && lines[3] === "fi") lines.splice(0, 4);
      for (let line of lines) {
        const cd = /^cd ([\w@./-]+)(?:\s*&&\s*|$)/.exec(line);
        if (cd && !cd[1]!.startsWith("/") && !cd[1]!.split("/").includes("..")) {
          dir = posix.join(dir, cd[1]!).replace(/\/$/, "");
          line = line.slice(cd[0].length);
          if (!line) continue;
        }
        if (/^(?:echo|printf|:)(?:\s|$)/.test(line)) continue;
        if (setupCommand.test(line) || installCommand.test(line)) {
          if (!literalCommand.test(line) || (installDir && installDir !== dir)) unavailable = "unsupported CI install step";
          else { installDir = dir; install.push(line); }
          continue;
        }
        if (invocation(line, dir)) continue; // Script invocations already resolve against the pinned manifest.
        if (!testCommand.test(line) && !/\btests?\b/i.test(step.name ?? "")) {
          unavailable = "unsupported CI setup step";
          continue;
        }
        if (!literalCommand.test(line)) unavailable = "unsupported CI test command";
        if (installDir && installDir !== dir) unavailable = "unsupported CI install directory";
        checks.push({ dir, excluded, check: unavailable ? { unavailable } : { install: [...install], test: line } });
      }
    }
  }
  return checks;
}

export function workflowChecks(sources: (string | { path: string; source: string })[], branch?: string) {
  const commands: Invocation[] = [], disabled: Invocation[] = [];
  const dedicated: Dedicated[] = [];
  let partial = false;
  for (const input of sources) {
    try {
      const workflow = Bun.YAML.parse(typeof input === "string" ? input : input.source) as Workflow;
      if (!runsOnDefault(workflow.on, branch)) continue;
      if (!workflow.jobs || typeof workflow.jobs !== "object" || !Object.keys(workflow.jobs).length) throw new Error("Missing jobs");
      const jobs = Object.values(workflow.jobs);
      dedicated.push(...dedicatedChecks(workflow, jobs));
      for (const job of jobs) {
        if (job.uses !== undefined || !Array.isArray(job.steps) || !job.steps.length) {
          if (!optional(job)) partial = true;
          continue;
        }
        for (const step of job.steps) {
          const skip = optional(job) || optional(step);
          if (step.uses !== undefined || typeof step.run !== "string") {
            if (!skip && (step.run !== undefined || typeof step.uses !== "string" || !setupAction.test(step.uses))) partial = true;
            continue;
          }
          const cwd = workingDirectory(workflow, job, step);
          const lines = step.run.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith("#"));
          const found = lines.filter(line => !setupCommand.test(line) && !coverageUpload.test(line)).map(line => invocation(line, cwd));
          if (skip) {
            for (const c of found) if (c) disabled.push(c);
          } else {
            if (!lines.length || found.includes(undefined)) partial = true;
            const affected = [workflow, job, step].some(dependsOnSettings);
            for (const c of found) if (c) commands.push(affected ? { ...c, partial: true } : c);
          }
        }
      }
    } catch { partial = true; }
  }
  return { commands, partial, disabled, dedicated };
}

export function packageChecks(ci: ReturnType<typeof workflowChecks>, dir: string, name: unknown, scripts: Scripts) {
  const selected = new Map<string, CheckSpec>();
  let partial = ci.partial;
  const applies = (c: Invocation) => c.workspace ? c.workspace === name || c.workspace === dir : c.dir === dir;
  const jobs = ci.dedicated.filter(j => j.dir === dir && excludedPackage(j, name));
  for (const [i, job] of jobs.entries()) {
    const script = jobs.length === 1 ? "test" : "test:ci:" + (i + 1);
    selected.set(script, { script, kind: "test", timeoutMs: 1_800_000, ci: job.check });
  }
  for (const c of ci.commands) {
    if (!applies(c)) continue;
    if (jobs.length && c.script === "test") continue;
    if (c.partial) partial = true;
    if (typeof scripts[c.script] !== "string") { partial = true; continue; }
    selected.set(c.script, { script: c.script, kind: c.kind, timeoutMs: 1_800_000 });
  }
  if (!selected.size) {
    partial = true;
    for (const kind of ["test", "typecheck", "lint"] as const)
      if (typeof scripts[kind] === "string" && !ci.disabled.some(c => c.script === kind && applies(c)))
        selected.set(kind, { kind, script: kind, timeoutMs: 1_800_000 });
  }
  return { checks: [...selected.values()], partial };
}

const runner = /^(?:(?:[\w]+=[^\s;&|]+|cross-env|bunx|npx|exec|env)\s+)*(?:(?:\.\/)?node_modules\/\.bin\/)?(vitest|jest|playwright\s+test|node\s+--test|bun\s+test|turbo\s+run)(?=\s|$)/;

export function checkSteps(scripts: Scripts, script: string) {
  return ["pre" + script, script, "post" + script].map(k => scripts[k])
    .filter((v): v is string => typeof v === "string" && !!v.trim());
}

const singleTool = /^(?:(?:\w+=\S+|cross-env|bunx|npx|exec|env)\s+)*(?:(?:\.\/)?node_modules\/\.bin\/)?(?:eslint|tsc|vue-tsc|stylelint)(?=\s|$)/;
export function singleProcess(steps: string[]) {
  return steps.every(step => singleTool.test(step.trim()) && !/[^\w@./:=+% \t*?{},'"-]|\s--concurrency\b/.test(step));
}

/** Only simple direct runners may share the box. Even a capped task scheduler can start nested pools. */
export function needsFullBudget(steps: string[]) {
  return steps.some(step => {
    if (singleProcess([step])) return false;
    const match = runner.exec(step.trim());
    return !match || match[1]!.startsWith("turbo") || /[^\w@./:=+% \t-]/.test(step);
  });
}

/** Limit direct runner calls in package scripts, including wrappers such as cross-env and bunx. */
export function capRunner(body: string, workers: number) {
  return body.replace(/(^|&&|\|\||;|\n)([ \t]*)([^;&|\n]+)/g, (whole, sep, space, command) => {
    const m = runner.exec(command);
    if (!m || (m[1] === "jest" && /\s(?:--runInBand|-i)(?:\s|$)/.test(command))) return whole;
    const flag = m[1]!.startsWith("playwright") ? "--workers" : m[1]!.startsWith("node") ? "--test-concurrency"
      : m[1]!.startsWith("bun") ? "--max-concurrency" : m[1]!.startsWith("turbo") ? "--concurrency" : "--maxWorkers";
    const args = command.slice(m[0].length).replace(flag === "--concurrency" ? /\s--concurrency(?:=|\s+)\S+/g
      : /\s(?:--maxWorkers|--max-workers|--workers|--test-concurrency|--max-concurrency|-w)(?:=|\s+)\S+/g, "");
    return sep + space + m[0] + " " + flag + "=" + workers + args;
  });
}

export const hostBudget = (cores: number) => Math.max(1, cores - 2);

export const boxBudget = (limits: CheckLimits) => limits.budget ?? hostBudget(cpus().length);
export const runBudget = (limits: CheckLimits) => Math.min(boxBudget(limits), limits.repoBudget ?? Infinity, limits.capacity ?? Infinity);

/** Reserve a wave atomically across supervisors. Keep the admission lock while waiting for
 * existing checks to drain, then pass it on immediately. A crash releases all locks. */
export async function withWorkers<T>(home: string, limits: CheckLimits, lock: typeof tryKernelLock,
  deadline: number, stop: () => boolean, run: (count: number) => Promise<T>, exclusive = false): Promise<T> {
  // Scan the entire shared pool even when this unit can only occupy a few of its slots.
  const budget = boxBudget(limits), share = runBudget(limits);
  const count = Math.min(limits.workers ?? share, share);
  const needed = exclusive ? share : count;
  const directory = join(home, "fleet", "check-slots");
  const take = (name: string) => {
    const slot = lock(join(directory, name));
    if (slot.status === "unavailable") throw new Error("Cannot lock host check budget");
    return slot.status === "held" ? slot.release : undefined;
  };
  let admit: (() => void) | undefined;
  const slots = new Map<number, () => void>();
  try {
    while (!stop() && Date.now() < deadline) {
      admit ??= take("admission");
      if (admit) {
        for (let i = 0; i < budget && slots.size < needed; i++) {
          if (slots.has(i)) continue;
          const free = take(String(i));
          if (free) slots.set(i, free);
        }
        if (slots.size === needed) {
          admit();
          admit = undefined;
          return await run(count);
        }
      }
      await Bun.sleep(50);
    }
    throw new Error(stop() ? "Run ended while waiting for host workers" : "Host worker queue timed out");
  } finally {
    for (const free of slots.values()) free();
    admit?.();
  }
}
