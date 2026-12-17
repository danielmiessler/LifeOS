/**
 * What Fleet's own checks judge: the agent's change, never the whole repo, and never their own side
 * effects. Before any check starts, the box saves the agent's patch against the run's base in the run folder (out of
 * the sandbox's write reach), and lib/worker.ts hands back that patch instead of the tree the checks left behind. Each
 * check then runs in every workspace (root package.json `workspaces`) holding a changed file, using the pinned CI job
 * or package scripts. A check scoped to "root" runs once at the repo root. Staged beside play.ts on the box, so it
 * imports nothing from LifeOS.
 */
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CheckResult, CheckSpec } from "./claude-play";
import { checkSteps, excludedPackage, executionBudgetMs, needsFullBudget, perPackageChecks, packageChecks, runBudget, singleProcess, workflowChecks, type CheckLimits } from "./check-recipe";

/** The run-folder file lib/repo.ts handbackCommand reads. */
export const AGENT_PATCH = "agent.patch";

/** A package.json read as a regular file under 1 MiB, never through a link the agent could have planted. */
export function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const fd = openSync(join(dir, "package.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 1 << 20) return null;
      const j = JSON.parse(readFileSync(fd, "utf8")) as unknown;
      return j && typeof j === "object" && !Array.isArray(j) ? j as Record<string, unknown> : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** npm's and yarn's forms: `"workspaces": [...]` or `"workspaces": { "packages": [...] }`; null when the repo has none. */
function workspaceGlobs(w: unknown): { glob: InstanceType<typeof Bun.Glob>; not: boolean }[] | null {
  const list: unknown = Array.isArray(w) ? w : (w as { packages?: unknown } | undefined)?.packages;
  if (!Array.isArray(list)) return null;
  return list.filter((g): g is string => typeof g === "string").map((g) => {
    const not = g.startsWith("!");
    return { not, glob: new Bun.Glob((not ? g.slice(1) : g).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "")) };
  });
}

type Workspace = string | { workspaces: unknown; isPackage: (dir: string) => boolean };

/**
 * The folders, relative to the worktree, of the packages the changed files touch: for each file the deepest workspace
 * holding it that still has a package.json. A repo without workspaces is one package at its root. Files in no workspace
 * (root config, lockfile, tools) add none.
 */
export function changedPackages(work: Workspace, changed: string[]): string[] {
  return packageScope(work, changed).dirs;
}

function packageScope(work: Workspace, changed: string[], jobDirs = new Set<string>()) {
  if (!changed.length) return { dirs: [], uncovered: false, rootChanged: false };
  const globs = workspaceGlobs(typeof work === "string" ? readManifest(work)?.workspaces : work.workspaces);
  const isPackage = typeof work === "string"
    ? (dir: string) => lstatSync(join(work, dir, "package.json"), { throwIfNoEntry: false })?.isFile() === true
    : work.isPackage;
  const found = new Set<string>();
  let uncovered = false, rootChanged = false;
  for (const file of changed) {
    if (file.endsWith("/package.json") && !isPackage(dirname(file))) uncovered = true;
    if (!globs && !jobDirs.size) { found.add("."); continue; }
    let covered = false;
    for (let d = dirname(file); d !== "."; d = dirname(d)) {
      if (jobDirs.has(d) || (globs?.some((g) => !g.not && g.glob.match(d)) && !globs.some((g) => g.not && g.glob.match(d)) && isPackage(d))) {
        found.add(d);
        covered = true;
        break;
      }
    }
    if (!covered) {
      if (globs) rootChanged = true;
      else found.add(".");
    }
  }
  return { dirs: [...found].sort(), uncovered, rootChanged };
}

type Git = { key: string; base: string; defaultBranch?: string };
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null"];

function git(what: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; out?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: o.cwd, env: o.env, stdio: ["ignore", o.out ?? "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout?.on("data", (b: Buffer) => { out += b.toString("utf8"); });
    child.stderr!.on("data", (b: Buffer) => { err = (err + b.toString("utf8")).slice(-300); });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(`${what} failed (exit ${code}): ${err.trim()}`)); });
  });
}

/**
 * Saves the agent's whole change as one binary patch against the base at `<run>/agent.patch` and returns the changed
 * paths. Read exactly as lib/repo.ts patchCommand reads it: from the box's own bare repo, through a scratch index and
 * object store, with hooks, fsmonitor and attribute filters off.
 */
export async function saveAgentPatch(run: string, realHome: string, g: Git): Promise<string[]> {
  if (!/^[0-9a-f]{16}$/.test(g.key) || !/^[0-9a-f]{40}$/.test(g.base)) throw new Error("the run's repo key or base commit is malformed");
  const bare = join(realHome, "fleet-repos", `${g.key}.git`), work = join(run, "work");
  const scratch = mkdtempSync(join(run, ".agent-patch-"));
  try {
    mkdirSync(join(scratch, "objects"));
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: join(scratch, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(bare, "objects") };
    delete env.GIT_DIR; delete env.GIT_WORK_TREE;
    const g0 = ["--git-dir=" + bare, "--work-tree=" + work, ...GIT_SAFE], o = { cwd: work, env };
    await git("reading the base", [...g0, "read-tree", g.base], o);
    await git("adding the agent's tree", [...g0, "add", "-A", "--", ".", ":!:.git"], o);
    const tmp = join(scratch, "patch"), fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await git("writing the agent's patch", [...g0, "diff", "--cached", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", g.base], { ...o, out: fd }); }
    finally { closeSync(fd); }
    const names = await git("listing the agent's changes", [...g0, "diff", "--cached", "--name-only", "-z", "--no-renames", g.base], o);
    renameSync(tmp, join(run, AGENT_PATCH));
    return names.split("\0").filter(Boolean);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export type ScopedRun = (dir: string, check: CheckSpec) => Promise<CheckResult>;
const WORST: CheckResult["outcome"][] = ["fail", "timeout", "error", "unsupported", "missing", "partial", "pass"];
const NOT_APPLICABLE = "not run by this package's CI";

function combine(c: CheckSpec, parts: (CheckResult & { dir: string })[]): CheckResult {
  const worst = WORST.map((o) => parts.find((p) => p.outcome === o)).find(Boolean);
  const shown = !worst || worst.outcome === "pass" ? parts : parts.filter((p) => p.outcome !== "pass");
  return { kind: c.kind, script: c.script, outcome: worst?.outcome ?? "missing", exit: worst?.exit ?? null,
    ...(parts.some(p => p.partial || p.outcome === "partial") && { partial: true }),
    ms: parts.reduce((a, p) => a + p.ms, 0), tail: parts.length === 1 && worst?.tail === NOT_APPLICABLE
      ? NOT_APPLICABLE : shown.map((p) => `── ${p.dir}: ${p.outcome}\n${p.tail}`).join("\n").slice(-1500),
    packages: parts.map((p) => ({ dir: p.dir, outcome: p.outcome, exit: p.exit, ms: p.ms })) };
}

/**
 * Runs each check in each of `packages` (or once at "." for a root check), in config order, emitting one combined
 * result per check as it finishes. A check's timeoutMs covers all its packages, which is the budget the coordinator
 * gave it. With no changed files every check is skipped, never run and never failed.
 */
export async function scopedChecks(checks: CheckSpec[], changed: string[], packages: string[], runIn: ScopedRun,
  emit: (r: CheckResult) => void = () => {}, uncovered = false): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const c of checks) {
    const dirs = c.scope === "root" ? ["."] : packages;
    let r: CheckResult;
    if (!changed.length || !dirs.length) r = { kind: c.kind, script: c.script, outcome: "skipped", exit: null, ms: 0, tail: changed.length ? "no workspace package changed" : "no changes" };
    else {
      const parts: (CheckResult & { dir: string })[] = [];
      let left = c.timeoutMs;
      for (const dir of dirs) {
        const part = left > 0 ? await runIn(dir, { ...c, timeoutMs: left })
          : { kind: c.kind, script: c.script, outcome: "timeout" as const, exit: null, ms: 0, tail: "the check's time ran out before this package" };
        parts.push({ ...part, dir });
        left -= part.ms; // Execution only. Waiting for slots has its own run-wide limit.
      }
      r = combine(c, parts);
    }
    if (uncovered) {
      r.partial = true;
      if (r.outcome === "skipped") r.outcome = "partial";
    }
    emit(r);
    results.push(r);
  }
  return results;
}

type Reserve = (slots: number, exclusive: boolean, run: () => Promise<void>) => Promise<void>;

/** Only group adjacent partitions of the same suite, e.g. test:a/b or test:unit:1/2.
 * Arbitrary named suites can write the same files and must retain CI order. */
function shardFamily(c: CheckSpec) {
  return c.kind === "test" ? /^(.+[:.-](?:shard)?)(?:\d+|[a-z])$/i.exec(c.script)?.[1] : undefined;
}

function* waves(checks: CheckSpec[], budget: number, mode: (check: CheckSpec) => "single" | "parallel" | "exclusive") {
  for (let i = 0; i < checks.length;) {
    const first = checks[i++]!, group = [first], kind = mode(first);
    const family = shardFamily(first);
    if (kind === "parallel" && family) {
      while (group.length < budget && i < checks.length && checks[i]!.scope === first.scope &&
          shardFamily(checks[i]!) === family && mode(checks[i]!) === kind)
        group.push(checks[i++]!);
    }
    yield { group, kind };
  }
}

/** Everything after the agent: its patch saved first, then the checks over the packages that patch touches. */
export async function agentChecks(o: { run: string; realHome: string; git?: Git; checks: CheckSpec[]; runIn: ScopedRun;
  limits?: CheckLimits; reserve?: Reserve; emit?: (r: CheckResult) => void }): Promise<CheckResult[]> {
  if (!o.git) throw new Error("the run has no base commit to take the agent's patch against, so no check ran");
  const changed = await saveAgentPatch(o.run, o.realHome, o.git);
  if (!changed.length) return scopedChecks(o.checks, [], [], o.runIn, o.emit);
  const { key, base, defaultBranch } = o.git;
  const bare = join(o.realHome, "fleet-repos", key + ".git");
  const read = (...args: string[]) => git("reading check recipes", ["--no-replace-objects", "--git-dir=" + bare, ...args],
    { cwd: o.run, env: { PATH: process.env.PATH } });
  // Ignore links and submodules. Both workspace membership and every script (including pre/post)
  // come from this run's pin, even when another sync has already moved the shared ref.
  const blobs = new Map<string, string>();
  for (const item of (await read("ls-tree", "-rz", base)).split("\0")) {
    const entry = /^100(?:644|755) blob ([a-f0-9]+)\t((?:.*\/)?package\.json|\.github\/workflows\/[^/]+\.ya?ml)$/.exec(item);
    if (entry) blobs.set(entry[2]!, entry[1]!);
  }
  async function manifest(dir: string) {
    const oid = blobs.get(join(dir, "package.json"));
    const data = oid ? JSON.parse(await read("cat-file", "blob", oid)) : {};
    return { name: data.name, workspaces: data.workspaces, scripts: data.scripts ?? {} };
  }
  const root = await manifest(".");
  const sources: { path: string; source: string }[] = [];
  if (!o.checks.length || o.checks.some(c => c.scope !== "root")) {
    for (const [path, oid] of blobs) if (path.startsWith(".github/workflows/"))
      sources.push({ path, source: await read("cat-file", "blob", oid) });
  }
  const ci = workflowChecks(sources, defaultBranch);
  const isPackage = (dir: string) => blobs.has(join(dir, "package.json"));
  // A pinned job directory and matching exclusion also identify packages
  // without a JavaScript manifest. Never infer membership from edited files.
  const jobDirs = new Set(ci.dedicated.filter(j => !isPackage(j.dir) && excludedPackage(j)).map(j => j.dir));
  const { dirs, uncovered, rootChanged } = packageScope({ workspaces: root.workspaces, isPackage }, changed, jobDirs);
  const packages = new Map([[".", root]]);
  for (const dir of dirs) if (dir !== ".") packages.set(dir, await manifest(dir));
  const recipes = new Map([...packages].map(([dir, pkg]) => [dir, packageChecks(ci, dir, pkg.name, pkg.scripts)]));
  // Configured scripts take precedence. Where there is no script, a matched
  // dedicated job can supply the check or establish that its kind doesn't apply.
  function resolveCheck(dir: string, c: CheckSpec): CheckSpec | undefined {
    const pkg = packages.get(dir)!;
    if (c.scope === "root" || c.ci || typeof pkg.scripts[c.script] === "string") return c;
    const recipe = recipes.get(dir)!.checks;
    if (!recipe.some(check => check.ci)) return c;
    const match = recipe.find(check => check.kind === c.kind && check.script === c.script);
    if (match?.ci) return { ...c, ci: match.ci };
    // The resolved recipe omits CI invocations whose script is missing.
    if (recipe.some(check => check.kind === c.kind) || ci.commands.some(cmd => cmd.kind === c.kind &&
        (cmd.workspace ? cmd.workspace === pkg.name || cmd.workspace === dir : cmd.dir === dir))) return c;
    return undefined;
  }
  const limits = o.limits ?? {};
  const budget = runBudget(limits);
  const results: CheckResult[] = [];
  let remaining = executionBudgetMs(o.checks);
  const report = (result: CheckResult) => {
    results.push(result);
    o.emit?.(result);
  };
  async function execute(checks: CheckSpec[], targets: string[], partial: boolean, dir?: string) {
    const mode = (c: CheckSpec) => {
      if (c.ci || targets.some(d => resolveCheck(d, c)?.ci)) return "exclusive";
      const steps = (c.scope === "root" ? ["."] : targets).flatMap(d => checkSteps(packages.get(d)!.scripts, c.script));
      return needsFullBudget(steps) ? "exclusive" : singleProcess(steps) ? "single" : "parallel";
    };
    for (const { group, kind } of waves(checks, budget, mode)) {
      const share = Math.floor(budget / group.length);
      const workers = kind === "single" ? 1 : Math.min(limits.workers ?? share, share);
      const pinned: ScopedRun = async (d, c) => {
        const check = resolveCheck(d, c);
        if (!check) return { kind: c.kind, script: c.script, outcome: "partial", partial: true,
          exit: null, ms: 0, tail: NOT_APPLICABLE };
        return o.runIn(d, { ...check, workers, scripts: packages.get(d)!.scripts });
      };
      const launch = async () => {
        // Settle every sibling before releasing the reservation, including on a launch error.
        const parts: CheckResult[] = await Promise.all(group.map(async c => {
          const timeoutMs = Math.max(0, Math.min(c.timeoutMs, remaining));
          try {
            return (await scopedChecks([{ ...c, timeoutMs }], changed, targets, pinned, undefined, partial))[0]!;
          } catch (error) {
            return { kind: c.kind, script: c.script, outcome: "error" as const, exit: null, ms: 0, tail: String(error).slice(0, 300) };
          }
        }));
        // Siblings consume the same execution window. Waiting never reduces it.
        remaining -= Math.max(...parts.map(r => r.ms));
        for (const r of parts) {
          if (dir === undefined) { report(r); continue; }
          // The coordinator retains the command label but drops output tails.
          // Only package-scoped results can be labelled without losing a configured check's key.
          const reason = r.outcome === "partial" && r.tail.match(/^check unavailable: .+$/m)?.[0];
          report({ ...r, dir, partial: partial || !!r.partial, script: reason ? `${r.script} (${reason})` : r.script });
        }
      };
      if (o.reserve && remaining > 0 && group.some(c => c.scope === "root" || targets.some(d => resolveCheck(d, c))))
        await o.reserve(workers * group.length, kind === "exclusive", launch);
      else await launch();
    }
  }
  if (!perPackageChecks(o.checks)) {
    const rootCovered = o.checks.some(c => c.scope === "root");
    await execute(o.checks, dirs, uncovered || (rootChanged && !rootCovered));
    return results;
  }

  const targets = dirs.length ? [...dirs] : ["."];
  if (rootChanged && dirs.length) {
    const explicit = o.checks.some(c => c.package === ".");
    if (explicit || ci.commands.some(c => c.workspace ? c.workspace === root.name : c.dir === ".")) targets.push(".");
  }
  const missingCoverage = uncovered || (rootChanged && !targets.includes("."));
  for (const dir of targets) {
    const overrides = o.checks.filter(c => c.package === dir);
    const { checks, partial } = overrides.length ? { checks: overrides, partial: false }
      : recipes.get(dir)!;
    if (!checks.length) report({ kind: "test", script: "verification", dir, outcome: "partial", partial: true, exit: null,
      ms: 0, tail: "No statically resolved checks for " + dir });
    await execute(checks, [dir], partial || missingCoverage, dir);
  }
  return results;
}
