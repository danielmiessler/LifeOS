/**
 * What Fleet's own checks judge: the agent's change, never the whole repo, and never their own side
 * effects. Before any check starts, the box saves the agent's patch against the run's base in the run folder (out of
 * the sandbox's write reach), and lib/worker.ts hands back that patch instead of the tree the checks left behind. Each
 * check then runs in every workspace (root package.json `workspaces`) holding a changed file, using pinned package
 * scripts. A check scoped to "root" runs once at the repo root. Staged beside play.ts on the box, so it
 * imports nothing from LifeOS.
 */
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { BaseRerun, CheckResult, CheckSpec, HeadRerun } from "./claude-play";
import { checkSteps, executionBudgetMs, needsFullBudget, perPackageChecks, packageChecks, runBudget, scriptName, singleProcess, turboPrerequisites, type CheckLimits, type TestData } from "./check-recipe";

/** The run-folder file lib/repo.ts handbackCommand reads. */
export const AGENT_PATCH = "agent.patch";

/** What a PR repair writes at the checkout root for Fleet to read. lib/live.ts takes both out of the patch. */
export const ANSWERS_FILE = "thread-answers.json", FOLLOW_UPS_FILE = "follow-ups.json";

/** Only regular files under 1 MiB, never through a link the agent could have planted. */
export function readRecipe(path: string): string | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 1 << 20) return null;
      return readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch { return null; }
}

export function readManifest(dir: string): Record<string, unknown> | null {
  try {
    const j = JSON.parse(readRecipe(join(dir, "package.json")) ?? "null") as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? j as Record<string, unknown> : null;
  } catch { return null; }
}

/** npm's and yarn's forms: `"workspaces": [...]` or `"workspaces": { "packages": [...] }`; null when the repo has none. */
export function workspaceGlobs(w: unknown): { glob: InstanceType<typeof Bun.Glob>; not: boolean }[] | null {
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

/** `outside`: changed files no package holds. `fresh`: folders of changed manifests that are not packages. */
function packageScope(work: Workspace, changed: string[]) {
  if (!changed.length) return { dirs: [], outside: [], fresh: [] };
  const globs = workspaceGlobs(typeof work === "string" ? readManifest(work)?.workspaces : work.workspaces);
  const isPackage = typeof work === "string"
    ? (dir: string) => lstatSync(join(work, dir, "package.json"), { throwIfNoEntry: false })?.isFile() === true
    : work.isPackage;
  const found = new Set<string>();
  const outside: string[] = [], fresh: string[] = [];
  for (const file of changed) {
    if (file.endsWith("/package.json") && !isPackage(dirname(file))) fresh.push(dirname(file));
    if (!globs) { found.add("."); continue; }
    let covered = false;
    for (let d = dirname(file); d !== "."; d = dirname(d)) {
      if (globs.some((g) => !g.not && g.glob.match(d)) && !globs.some((g) => g.not && g.glob.match(d)) && isPackage(d)) {
        found.add(d);
        covered = true;
        break;
      }
    }
    if (!covered) outside.push(file);
  }
  return { dirs: [...found].sort(), outside, fresh };
}

/**
 * `base`: the commit the run's worktree started at, which the agent's patch is taken against. `checkBase`: the clean
 * commit the checks judge the change against when that start is not one, as for a merge-in repair, whose start is a
 * merge that can hold conflict markers: the changed files, the check recipes and every base rerun then come from it.
 */
type Git = { key: string; base: string; checkBase?: string; defaultBranch?: string };
const checkedAgainst = (g: Git) => g.checkBase ?? g.base;
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null"];

function git(what: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; out?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: o.cwd, env: o.env, stdio: ["ignore", o.out ?? "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout?.on("data", (b: Buffer) => { out += b.toString("utf8"); });
    child.stderr!.on("data", (b: Buffer) => { err = (err + b.toString("utf8")).slice(-300); });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); if (code === 0 || (code === 1 && args.includes("grep") && !err)) resolve(out); else reject(new Error(`${what} failed (exit ${code}): ${err.trim()}`)); });
  });
}

/**
 * Saves the agent's whole change as one binary patch against the base at `<run>/agent.patch` and returns the paths the
 * worktree changes against the commit the checks judge it by. Read exactly as lib/repo.ts patchCommand reads it: from
 * the box's own bare repo, through a scratch index and object store, with hooks, fsmonitor and attribute filters off.
 */
export async function saveAgentPatch(run: string, realHome: string, g: Git): Promise<string[]> {
  if (!/^[0-9a-f]{16}$/.test(g.key) || !/^[0-9a-f]{40}$/.test(g.base) || !/^[0-9a-f]{40}$/.test(checkedAgainst(g)))
    throw new Error("the run's repo key or base commit is malformed");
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
    const names = await git("listing the agent's changes", [...g0, "diff", "--cached", "--name-only", "-z", "--no-renames", checkedAgainst(g)], o);
    renameSync(tmp, join(run, AGENT_PATCH));
    return names.split("\0").filter(Boolean);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/**
 * A clean checkout of the commit the checks judge the change against in a fresh folder of the run, written from the
 * box's own bare repo through a scratch index and object store, with hooks, fsmonitor, attribute files and every user or
 * system config (so no filter driver) off.
 */
export function baseCheckout(run: string, realHome: string, g: Git): Promise<string> {
  return cleanCheckout(run, realHome, g, false);
}

/** A clean checkout of the base with the agent's saved patch (saveAgentPatch) applied: the change and nothing
 *  the checks left in the worktree. */
export function headCheckout(run: string, realHome: string, g: Git): Promise<string> {
  return cleanCheckout(run, realHome, g, true);
}

async function cleanCheckout(run: string, realHome: string, g: Git, change: boolean): Promise<string> {
  const commit = change ? g.base : checkedAgainst(g);
  if (!/^[0-9a-f]{16}$/.test(g.key) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("the run's repo key or base commit is malformed");
  const bare = join(realHome, "fleet-repos", `${g.key}.git`), name = change ? "head" : "base";
  const root = mkdtempSync(join(run, `${name}-`)), scratch = mkdtempSync(join(run, `.${name}-index-`));
  try {
    mkdirSync(join(scratch, "objects"));
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(bare, "objects"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const g0 = ["--git-dir=" + bare, "--work-tree=" + root, ...GIT_SAFE], o = { cwd: root, env };
    await git("reading the base", [...g0, "read-tree", commit], o);
    const patch = join(run, AGENT_PATCH);
    if (change && lstatSync(patch).size) await git("applying the agent's patch", [...g0, "apply", "--cached", "--binary", "--whitespace=nowarn", patch], o);
    await git(`checking out the ${name}`, [...g0, "checkout-index", "-a", "-f"], o);
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

const DEPENDENCIES = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|\.npmrc|\.yarnrc\.yml)$/;
const CODE = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const IMPORT = /(?:\bfrom|\bimport|\brequire|\.mock|\.doMock)\s*\(?\s*(['"`])([^'"`\n]+)\1/g;
const stem = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");

/** A repo-relative file of the base checkout, read only as a regular file under 1 MiB. */
function baseFile(root: string, path: string): string | null {
  const st = lstatSync(join(root, path), { throwIfNoEntry: false });
  return st?.isFile() && st.size <= 1 << 20 ? readFileSync(join(root, path), "utf8") : null;
}

// TypeScript's ESM resolution reads an emitted extension as its source when no such file exists.
const SOURCE_OF: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

function codeFile(root: string, path: string): string | undefined {
  const ext = CODE.find(e => path.endsWith(e));
  const tries = ext ? [path, ...(SOURCE_OF[ext] ?? []).map(s => path.slice(0, -ext.length) + s)]
    : [...CODE.map(e => path + e), ...CODE.map(e => path + "/index" + e)];
  return tries.find(p => lstatSync(join(root, p), { throwIfNoEntry: false })?.isFile());
}

function importTarget(at: string, spec: string) {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return;
  return posix.normalize(posix.join(posix.dirname(at), spec));
}

function namedImport(spec: string, names: string[], tail: (path: string) => boolean) {
  return names.some(n => spec === n || spec.startsWith(n + "/")) ||
    (/^(?:[@~]\/|#|\$\w*\/)/.test(spec) && tail(spec.replace(/^(?:[@~]\/|#\/?|\$\w*\/)/, "")));
}

/**
 * Whether a failing test file belongs to the change, so it can never pass as a failure the base has too: the change
 * touches it, or it reaches a touched module through its imports (relative ones followed through the base checkout, a
 * touched workspace package by name, a path alias by its tail). `path` is the file in the repo, `file` as the output
 * named it. A file that cannot be read, or an import graph too large to walk, counts as the change's.
 */
export function changeOwns(root: string, path: string, file: string, changed: string[], names: string[]): boolean {
  const touched = changed.map(stem);
  const tail = (spec: string) => { const s = stem(spec); return touched.some(t => t === s || t.endsWith("/" + s)); };
  if (tail(file) || tail(path)) return true;
  const queue = [path], seen = new Set(queue);
  for (const at of queue) {
    if (seen.size > 200) return true;
    let text: string | null;
    try { text = baseFile(root, at); } catch { return true; }
    if (text === null) return true;
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[2]!;
      const target = importTarget(at, spec);
      if (target) {
        if (target.startsWith("../")) continue;
        if (touched.includes(stem(target))) return true;
        const next = codeFile(root, target);
        if (next && !seen.has(next)) { seen.add(next); queue.push(next); }
      } else if (namedImport(spec, names, tail)) return true;
    }
  }
  return false;
}

// Read import lines from the same pin as the scripts. Walk backwards once for all gated packages.
async function importingPackages(read: (...args: string[]) => Promise<string>, base: string, changed: string[], names: string[],
  workspace: Workspace) {
  const lines = await read("grep", "-IzE", "--no-color", "--no-line-number", "(from|import|require|\\.mock|\\.doMock)[[:space:](]", base, "--", ...CODE.map(ext => "*" + ext));
  const touched = new Set(changed.map(stem)), imports = new Map<string, string[]>(), files = new Set<string>();
  const tails = new Set<string>();
  for (const path of touched) {
    tails.add(path);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) tails.add(path.slice(i + 1));
  }
  const tail = (spec: string) => tails.has(stem(spec));
  for (const row of lines.split("\n")) {
    const split = row.indexOf("\0");
    if (split < 0) continue;
    const at = row.slice(base.length + 1, split);
    for (const m of row.slice(split + 1).matchAll(IMPORT)) {
      const spec = m[2]!, target = importTarget(at, spec);
      if (target) {
        const path = stem(target), users = imports.get(path) ?? [];
        users.push(at);
        imports.set(path, users);
      } else if (namedImport(spec, names, tail)) files.add(at);
    }
  }
  for (const file of files) touched.add(stem(file));
  for (const path of touched) for (const user of imports.get(path) ?? []) {
    files.add(user);
    touched.add(stem(user));
  }
  return packageScope(workspace, [...files]).dirs;
}

/** The longest a base rerun, and then a head rerun, may each take, within what is left of the check's own timeout. */
export const BASE_RERUN_MS = 600_000;
export const HEAD_RERUN_MS = 600_000;

async function withCaches(run: string, home: string, git: Git, c: CheckSpec, execute: (check: CheckSpec) => Promise<CheckResult>) {
  if (!c.caches) return execute(c);
  const { tryKernelLock } = await import(join(run, "KernelLockHandle.ts")) as typeof import("../../TOOLS/lib/KernelLockHandle");
  if (!/^[a-f0-9]{16}$/.test(git.key)) throw Error("Invalid tool cache path");
  const directory = (path: string) => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (realpathSync(path) !== path) throw Error("Expected an unlinked tool cache at " + path);
    return path;
  };
  if (c.fresh) {
    const own = directory(join(realpathSync(run), "fresh-cache-" + crypto.randomUUID()));
    try { return await execute({ ...c, cacheDirs: c.caches.map(({ name, env, args }) => ({ path: directory(join(own, name)), env, args })) }); }
    finally { rmSync(own, { recursive: true, force: true }); }
  }
  const root = directory(join(realpathSync(home), "fleet-cache"));
  const repo = directory(join(root, git.key));
  const inputs = JSON.stringify([git.base, checkedAgainst(git), c.script, c.scope, c.package, c.when, c.caches, c.turbo]);
  const release: (() => void)[] = [], cacheDirs: NonNullable<CheckSpec["cacheDirs"]> = [];
  let cold = false;
  try {
    for (const { name, env, args } of c.caches) {
      if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) throw Error("Invalid tool cache path");
      // Serialize Turbo writers to this folder only. Other tools can share their eviction lock.
      const meta = join(repo, "." + name);
      const mode = c.turbo ? "exclusive" : "shared";
      let lock = tryKernelLock(meta + ".lock", mode);
      // A Turbo writer already owns the cache. Use these slots immediately for the uncached check.
      if (c.turbo && lock.status === "busy") return execute({ ...c, timeoutMs: c.coldTimeoutMs ?? c.timeoutMs });
      while (lock.status === "busy") {
        await Bun.sleep(50);
        lock = tryKernelLock(meta + ".lock", mode);
      }
      if (lock.status !== "held") throw Error("Cannot lock tool cache " + name);
      release.push(lock.release);
      const path = directory(join(repo, name));
      cacheDirs.push({ path, env, args });
      const dir = opendirSync(path);
      try { cold ||= dir.readSync() === null || baseFile(repo, "." + name + ".base") !== inputs; }
      finally { dir.closeSync(); }
    }
    const result = await execute({ ...c, cacheDirs, timeoutMs: cold ? c.coldTimeoutMs ?? c.timeoutMs : c.timeoutMs });
    if (result.outcome !== "pass" || result.partial || result.packages?.some(p => p.runner === "direct")) return result;
    for (const { name } of c.caches) {
      const marker = join(repo, "." + name + ".base"), tmp = marker + "." + crypto.randomUUID();
      writeFileSync(tmp, inputs, { flag: "wx" });
      try { renameSync(tmp, marker); } finally { rmSync(tmp, { force: true }); }
    }
    return result;
  } finally {
    for (const free of release) free();
  }
}

export type ScopedRun = (dir: string, check: CheckSpec) => Promise<CheckResult>;
const WORST: CheckResult["outcome"][] = ["fail", "timeout", "error", "unsupported", "missing", "partial", "pass"];
const TAIL_CHARS = 1500;

function combine(c: CheckSpec, parts: (CheckResult & { dir: string })[]): CheckResult {
  const worst = WORST.map((o) => parts.find((p) => p.outcome === o)).find(Boolean);
  const shown = !worst || worst.outcome === "pass" ? parts : parts.filter((p) => p.outcome !== "pass");
  const timedOut = parts.filter(p => p.outcome === "timeout").map(p => p.dir);
  const summary = timedOut.length && parts.length > 1 ? "\nran out of time: " + timedOut.join(", ") : "";
  const tail = shown.map(p => `── ${p.dir}: ${p.outcome}\n${p.tail}`).join("\n");
  const failing = parts.flatMap(p => p.failing ?? []), preexisting = parts.flatMap(p => p.preexisting ?? []), flaky = parts.flatMap(p => p.flaky ?? []);
  const baseRerun = parts.find(p => p.baseRerun && !("skipped" in p.baseRerun))?.baseRerun ?? parts.find(p => p.baseRerun)?.baseRerun;
  const headRerun = parts.find(p => p.headRerun && !("skipped" in p.headRerun))?.headRerun ?? parts.find(p => p.headRerun)?.headRerun;
  return { kind: c.kind, script: c.script, outcome: worst?.outcome ?? "missing", exit: worst?.exit ?? null,
    ...(failing.length && { failing }), ...(preexisting.length && { preexisting }), ...(flaky.length && { flaky }),
    ...(baseRerun && { baseRerun }), ...(headRerun && { headRerun }),
    ...(parts.some(p => p.partial || p.outcome === "partial") && { partial: true }),
    // Kept only while missing test data is all that went wrong.
    ...(shown.every(p => p.testData) && { testData: shown[0]?.testData }),
    ms: parts.reduce((a, p) => a + p.ms, 0), tail: tail.slice(Math.max(0, tail.length - TAIL_CHARS + summary.length)) + summary,
    packages: parts.map((p) => ({ dir: p.dir, outcome: p.outcome, exit: p.exit, ms: p.ms, ...(p.runner && { runner: p.runner }) })) };
}

function checkTargets(c: CheckSpec, packages: string[], applicable: CheckSpec[]) {
  if (c.scope === "root") return ["."];
  // A root check may leave out part of a package's own tests.
  if (c.fresh) return packages;
  return packages.filter(dir => !applicable.some(root =>
    root.scope === "root" && root.kind === c.kind && root.when?.includes(dir)));
}

/**
 * Runs each check in each of `packages` (or once at "." for a root check), in config order, emitting one combined
 * result per check as it finishes. A check's timeoutMs covers all its packages, which is the budget the coordinator
 * gave it. With no changed files every check is skipped, never run and never failed.
 */
export async function scopedChecks(checks: CheckSpec[], changed: string[], packages: string[], runIn: ScopedRun,
  emit: (r: CheckResult) => void = () => {}, uncovered = false, affected = packages,
  applicable = checks.filter(c => !c.when || c.when.some(dir => affected.includes(dir)))): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const c of checks) {
    const dirs = checkTargets(c, packages, applicable);
    const replaced = packages.length && !dirs.length;
    if (changed.length && (replaced || (c.when && !c.when.some(dir => affected.includes(dir))))) {
      const skipped: CheckResult = { kind: c.kind, script: c.script, outcome: "skipped", applicable: false, exit: null, ms: 0,
        tail: replaced ? "covered by a root check" : "no covered package changed" };
      results.push(skipped);
      emit(skipped);
      continue;
    }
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
 * Arbitrary named suites can write the same files and must retain config order. */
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

/** What a checks-only run judged, for its verdict: the changed files its scope saw, those no check covers, why else
 *  coverage is incomplete, and whether the prepared worktree differs from the commit that was sent. */
export type ScopeFacts = { changed: string[]; uncovered: string[]; partial: string[]; rewritten: boolean };

/**
 * Everything after the agent: its patch saved first, then the checks over the packages that patch touches. A check
 * that fails in test files its output names in full is rerun once, with `onBase`, on just those files in a clean
 * checkout of the base; files that fail there too do not fail the change, unless the change owns them (changeOwns).
 * Files that pass alone on the base are rerun once more, the same way, alone in a clean checkout of the change: those
 * that pass there too failed only under the full run's load and do not fail the change either.
 */
export async function agentChecks(o: { run: string; realHome: string; git?: Git; prime?: boolean; checks: CheckSpec[]; runIn: ScopedRun;
  limits?: CheckLimits; reserve?: Reserve; emit?: (r: CheckResult) => void; testData?: TestData[];
  onBase?: (root: string, dir: string, check: CheckSpec) => Promise<CheckResult>;
  /** Given only by a checks-only run. */
  onFacts?: (facts: ScopeFacts) => void }): Promise<CheckResult[]> {
  if (!o.git) throw new Error("the run has no base commit to take the agent's patch against, so no check ran");
  const patched = o.prime ? [] : await saveAgentPatch(o.run, o.realHome, o.git);
  // Counted as root changes, the replies would run every package's checks and mark each result partial. A repair that
  // only replies still runs its checks. A checks-only run has no replies, so it judges every file.
  const code = patched.filter(f => f !== ANSWERS_FILE && f !== FOLLOW_UPS_FILE), changed = o.onFacts || !code.length ? patched : code;
  const facts: ScopeFacts = { changed, uncovered: [], partial: [], rewritten: lstatSync(join(o.run, AGENT_PATCH), { throwIfNoEntry: false })?.size !== 0 };
  if (!o.prime && !changed.length) {
    o.onFacts?.(facts);
    return scopedChecks(o.checks, [], [], o.runIn, o.emit);
  }
  let base: Promise<string> | undefined, head: Promise<string> | undefined;
  try {
    const results = await changeChecks(o, o.git, changed, () => base ??= baseCheckout(o.run, o.realHome, o.git!),
      () => head ??= headCheckout(o.run, o.realHome, o.git!), o.onFacts && facts);
    // A check can write over a file it is meant to judge, such as generated types.
    if (o.onFacts) {
      await saveAgentPatch(o.run, o.realHome, o.git);
      const patch = readFileSync(join(o.run, AGENT_PATCH), "latin1");
      facts.rewritten ||= changed.some(f => patch.includes(`diff --git a/${Buffer.from(f).toString("latin1")} `)) || patch.includes('diff --git "');
    }
    o.onFacts?.(facts);
    return results;
  } finally {
    for (const checkout of [base, head]) if (checkout) await checkout.then(root => rmSync(root, { recursive: true, force: true }), () => {});
  }
}

function comparable(original: CheckResult, rerun: CheckResult, list: string[]) {
  const failed = rerun.failing ?? [];
  if (rerun.outcome === "pass") {
    if (rerun.exit !== 0 || failed.length) return false;
  } else if (rerun.outcome !== "fail" || !rerun.exit || !rerun.failingComplete || !failed.length) return false;
  if (failed.some(f => !list.includes(f))) return false;
  return list.every(f => {
    const before = original.identities?.[f], after = rerun.identities?.[f];
    if (before?.project !== after?.project) return false;
    if (!failed.includes(f)) return true;
    const sameTests = () => before!.tests.length === after!.tests.length && before!.tests.every(name => after!.tests.includes(name));
    // A failure of the whole file matches only the same file failing with the same error and the same failing tests.
    if (before?.suite !== undefined || after?.suite !== undefined) return !!before?.suite && before.suite === after?.suite && sameTests();
    if (!before?.tests.length || !after?.tests.length) return true;
    return sameTests();
  });
}

const passedIn = (x: CheckResult, list: string[]) => list.filter(f => x.ran?.includes(f) && !x.failing?.includes(f));

async function changeChecks(o: Parameters<typeof agentChecks>[0], g: Git, changed: string[], baseRoot: () => Promise<string>,
  headRoot: () => Promise<string>, facts?: ScopeFacts) {
  const { key } = g, base = checkedAgainst(g);
  const bare = join(o.realHome, "fleet-repos", key + ".git");
  const read = (...args: string[]) => git("reading check recipes", ["--no-replace-objects", "--git-dir=" + bare, ...args],
    { cwd: o.run, env: { PATH: process.env.PATH } });
  // Ignore links and submodules. Both workspace membership and every script (including pre/post)
  // come from this run's pin, even when another sync has already moved the shared ref.
  const blobs = new Map<string, string>();
  for (const item of (await read("ls-tree", "-rz", base)).split("\0")) {
    const entry = /^100(?:644|755) blob ([a-f0-9]+)\t((?:.*\/)?(?:package\.json|turbo\.jsonc?))$/.exec(item);
    if (entry) blobs.set(entry[2]!, entry[1]!);
  }
  const useTurbo = o.checks.some(c => c.turbo);
  async function manifest(dir: string) {
    const oid = blobs.get(join(dir, "package.json"));
    const data = oid ? JSON.parse(await read("cat-file", "blob", oid)) : {};
    const groups = [data.dependencies, data.devDependencies, data.peerDependencies, data.optionalDependencies];
    const dependencies = groups.flatMap(deps => Object.keys(deps ?? {}));
    const workspaceDep = (name: string) => groups.some(deps => String(deps?.[name]).startsWith("workspace:"));
    const config = (file: string) => {
      const oid = blobs.get(join(dir, file));
      return oid && useTurbo ? read("cat-file", "blob", oid) : undefined;
    };
    return { name: data.name, workspaces: data.workspaces, scripts: data.scripts ?? {}, dependencies, workspaceDep,
      config: await config("turbo.json"), jsonc: await config("turbo.jsonc") };
  }
  const root = await manifest(".");
  const { config } = root;
  const isPackage = (dir: string) => blobs.has(join(dir, "package.json"));
  const workspace = { workspaces: root.workspaces, isPackage };
  const allPackages = () => packageScope(workspace, [...blobs.keys()].filter(p => p.endsWith("/package.json"))).dirs;
  if (o.prime) {
    // A prime has no patch. Select all pinned workspaces only for unqualified package checks.
    const targets = o.checks.some(c => !c.package && !c.scope) ? allPackages() : o.checks.flatMap(c => c.package ?? []);
    changed = targets.length ? targets.map(d => join(d, "package.json")) : ["package.json"];
  }
  const { dirs, outside, fresh } = packageScope(workspace, changed);
  const uncovered = fresh.length > 0, rootChanged = outside.length > 0;
  const unheld = new Set(outside);
  const lost = (rootHeld: boolean, unchecked: string[] = []) => {
    if (facts) facts.uncovered = changed.filter(f => [...fresh, ...unchecked].some(d => f.startsWith(d + "/")) || !rootHeld && unheld.has(f));
  };
  const packages = new Map([[".", root]]);
  for (const dir of dirs) if (dir !== ".") packages.set(dir, await manifest(dir));
  const byName = new Map<string, string>();
  if (config) for (const dir of allPackages()) {
    if (!packages.has(dir)) packages.set(dir, await manifest(dir));
    const { name } = packages.get(dir)!;
    if (typeof name === "string") byName.set(name, byName.has(name) ? "" : dir);
  }
  const covered = o.checks.flatMap(c => c.when ?? []);
  // A root check runs every package's tests, so it needs the data when a dependency of a `when` package changes.
  if (o.checks.some(c => c.scope === "root")) covered.push(...(o.testData ?? []).flatMap(d => d.when));
  const affected = new Set(dirs);
  if (covered.length) {
    if (o.prime || rootChanged || dirs.includes(".")) {
      for (const dir of covered) affected.add(dir);
    } else if (covered.some(dir => !affected.has(dir))) {
      // Resolve reverse dependencies from the pin, never from manifests the worker can edit.
      for (const dir of allPackages()) if (!packages.has(dir)) packages.set(dir, await manifest(dir));
      const users = new Map<string, string[]>();
      for (const [dir, pkg] of packages) for (const dep of pkg.dependencies) {
        const list = users.get(dep) ?? [];
        list.push(dir);
        users.set(dep, list);
      }
      const propagate = () => {
        for (const dir of affected) for (const user of users.get(packages.get(dir)?.name) ?? []) affected.add(user);
      };
      propagate();
      if (covered.some(dir => !affected.has(dir))) {
        const names = [...affected].map(d => packages.get(d)?.name).filter(n => typeof n === "string");
        for (const dir of await importingPackages(read, base, changed, names, workspace)) affected.add(dir);
        propagate();
      }
    }
  }
  const applies = (c: CheckSpec) => !c.when || c.when.some(dir => affected.has(dir));
  const scriptChanges = new Map<string, string[]>();
  if (!o.prime) for (const dir of new Set(covered)) {
    const path = join(dir, "package.json");
    if (!changed.includes(path)) continue;
    const before = (packages.get(dir) ?? await manifest(dir)).scripts;
    const work = join(realpathSync(join(o.run, "work")), dir);
    const after = (lstatSync(work, { throwIfNoEntry: false })?.isDirectory() && realpathSync(work) === work
      ? readManifest(work)?.scripts ?? {} : {}) as Record<string, unknown>;
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    scriptChanges.set(dir, [...names].filter(name => before[name] !== after[name]).map(name => path + "#" + name));
  }
  const applicable = o.prime ? [] : o.checks.filter(applies);
  const modeOf = (steps: string[], turbo?: boolean) => needsFullBudget(steps, turbo) ? "exclusive" : singleProcess(steps) ? "single" : "parallel";
  function turboMode(targets: string[], script: string) {
    const steps: string[] = [], seen = new Set<string>(), visiting = new Set<string>();
    function visit(dir: string, task: string): boolean {
      const pkg = packages.get(dir), key = dir + "#" + task;
      if (!pkg || visiting.has(key)) return false;
      if (seen.has(key)) return true;
      visiting.add(key);
      const prerequisite = visiting.size > 1;
      if (prerequisite && !o.prime && ["package.json", "turbo.json", "turbo.jsonc"].some(file => changed.includes(join(dir, file)))) return false;
      for (const step of checkSteps(pkg.scripts, task)) {
        if (prerequisite && /^node[ \t]+[\w./-]+\.[cm]?js$/.test(step.trim())) continue;
        steps.push(step);
      }
      const deps = turboPrerequisites([config, pkg.config, pkg.jsonc], pkg.name, task);
      if (!deps) return false;
      for (const dep of deps) {
        if (dep.startsWith("^")) {
          const name = dep.slice(1);
          if (!scriptName.test(name)) return false;
          for (const dependency of pkg.dependencies) {
            const next = byName.get(dependency);
            if (next === undefined ? pkg.workspaceDep(dependency) : !visit(next, name)) return false;
          }
        } else {
          const hash = dep.indexOf("#"), name = dep.slice(hash + 1);
          const next = hash < 0 ? dir : byName.get(dep.slice(0, hash));
          if (!next || !scriptName.test(name) || !visit(next, name)) return false;
        }
      }
      visiting.delete(key);
      seen.add(key);
      return true;
    }
    // With one task at a time, the largest pool covers the entire graph.
    return targets.every(dir => visit(dir, script)) ? modeOf(steps, true) : "exclusive";
  }
  const names = dirs.flatMap(d => typeof packages.get(d)?.name === "string" ? [packages.get(d)!.name as string] : []);
  const dependencies = changed.some(f => DEPENDENCIES.test(f));
  const reran = new Set<string>();
  async function onBase(once: string, d: string, c: CheckSpec, r: CheckResult): Promise<CheckResult> {
    const files = r.failing ?? [];
    if (!files.length) return r;
    const at = (list: string[]) => list.map(f => posix.join(d, f));
    const settled = (baseRerun: BaseRerun, more: Partial<CheckResult> = {}): CheckResult => ({ ...r, ...more, failing: at(files), baseRerun });
    const skip = (why: string) => settled({ skipped: why });
    if (r.outcome !== "fail" || !o.onBase) return { ...r, failing: at(files) };
    if (reran.has(once)) return skip("this check was already rerun on the base in this build");
    if (!r.failingComplete) return skip("its output does not name every failing test file");
    if (dependencies) return skip("the change touches dependency manifests");
    const left = Math.min(BASE_RERUN_MS, c.timeoutMs - r.ms);
    if (left <= 0) return skip("no time left for a base rerun");
    let root: string;
    try { root = await baseRoot(); } catch (error) { return skip(`no base checkout: ${String(error).slice(0, 200)}`); }
    const own = files.filter(f => changeOwns(root, posix.join(d, f), f, changed, names));
    if (own.length) return skip(`the change touches ${at(own).join(", ")} or a module it imports`);
    // Keep the final check and reservation together after the asynchronous checkout.
    if (reran.has(once)) return skip("this check was already rerun on the base in this build");
    reran.add(once);
    const alone = async (tree: string, only: string[], timeoutMs: number): Promise<CheckResult> => {
      const t0 = Date.now();
      try { return await o.onBase!(tree, d, { ...c, only, timeoutMs }); }
      catch (error) { return { kind: c.kind, script: c.script, outcome: "error", exit: null, ms: Date.now() - t0, tail: String(error).slice(0, 300) }; }
    };
    const evidence = (x: CheckResult, list: string[]) => {
      const notRun = list.filter(f => !x.ran?.includes(f) && !x.failing?.includes(f));
      return { ...(notRun.length && { notRun: at(notRun) }), ...(x.declined && { declined: x.declined }) };
    };
    const found = await alone(root, files, left);
    const rerun: BaseRerun = { commit: base.slice(0, 12), files: at(files), outcome: found.outcome, failing: at(found.failing ?? []), ms: found.ms, ...evidence(found, files) };
    let ms = r.ms + found.ms;
    if (!comparable(r, found, files)) return settled(rerun, { ms });
    const still = files.filter(f => found.failing?.includes(f)), cleared = passedIn(found, files);
    // The steps after the failing runner never ran on the change, so a pass on these grounds is partial.
    if (still.length === files.length) return settled(rerun, { outcome: "pass", partial: true, preexisting: at(files), ms });
    if (!cleared.length || still.length + cleared.length < files.length) return settled(rerun, { ms });
    const headLeft = Math.min(HEAD_RERUN_MS, c.timeoutMs - ms);
    if (headLeft <= 0) return settled(rerun, { ms, headRerun: { skipped: "no time left for a head rerun" } });
    let head: string;
    try { head = await headRoot(); } catch (error) { return settled(rerun, { ms, headRerun: { skipped: `no head checkout: ${String(error).slice(0, 200)}` } }); }
    const again = await alone(head, cleared, headLeft);
    const headRerun: HeadRerun = { files: at(cleared), outcome: again.outcome, failing: at(again.failing ?? []), ms: again.ms,
      ...evidence(again, cleared) };
    ms += again.ms;
    if (!comparable(r, again, cleared) || passedIn(again, cleared).length !== cleared.length) return settled(rerun, { ms, headRerun });
    return settled(rerun, { outcome: "pass", partial: true, ...(still.length && { preexisting: at(still) }), flaky: at(cleared), ms, headRerun });
  }
  const limits = o.limits ?? {};
  const budget = runBudget(limits);
  const results: CheckResult[] = [];
  let remaining = executionBudgetMs(o.checks);
  const report = ({ identities: _identities, ...result }: CheckResult) => {
    results.push(result);
    o.emit?.(result);
  };
  async function execute(checks: CheckSpec[], targets: string[], partial: boolean, dir?: string) {
    const dirsFor = (c: CheckSpec) => checkTargets(c, targets, applicable);
    const mode = (c: CheckSpec) => {
      if (c.turbo && config) return turboMode(dirsFor(c), c.script);
      return modeOf(dirsFor(c).flatMap(d => checkSteps(packages.get(d)!.scripts, c.script)), c.turbo);
    };
    for (const { group, kind } of waves(checks, budget, mode)) {
      const share = Math.floor(budget / group.length);
      const workers = kind === "single" ? 1 : Math.min(limits.workers ?? share, share);
      const pinned: ScopedRun = async (d, c) => {
        const { name, scripts, config: packageConfig, jsonc } = packages.get(d)!;
        const check = { ...c, workers, scripts, ...(c.turbo && config && { turboPin: { config, name, packageConfig, jsonc } }),
          ...(d === "." && o.testData && { touched: [...affected] }) };
        const r = await onBase(`${c.kind}:${c.script}@${dir ?? "*"}`, d, check, await o.runIn(d, check));
        return r.outcome === "timeout" ? { ...r, tail: `${r.tail}\n${c.script} ran out of time after ${Math.round(c.timeoutMs / 1000)}s` } : r;
      };
      const launch = async () => {
        // Settle every sibling before releasing the reservation, including on a launch error.
        const parts: CheckResult[] = await Promise.all(group.map(async c => {
          let result: CheckResult;
          try {
            const run = async (prepared: CheckSpec) => {
              const timeoutMs = Math.max(0, Math.min(prepared.timeoutMs, remaining));
              return (await scopedChecks([{ ...prepared, timeoutMs }], changed, targets, pinned, undefined, partial, [...affected], applicable))[0]!;
            };
            result = applies(c) && dirsFor(c).length ? await withCaches(o.run, o.realHome, g, c, run) : await run(c);
          } catch (error) {
            result = { kind: c.kind, script: c.script, outcome: "error", exit: null, ms: 0, tail: String(error).slice(0, 300) };
          }
          const changedScripts = c.when?.flatMap(dir => scriptChanges.get(dir) ?? []);
          return changedScripts?.length ? { ...result, changedScripts } : result;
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
      const slots = workers * group.filter(c => applies(c) && dirsFor(c).length).length;
      if (o.reserve && remaining > 0 && slots) await o.reserve(slots, kind === "exclusive", launch);
      else await launch();
    }
  }
  if (o.prime) {
    for (const c of o.checks) await execute([c], c.package ? [c.package] : dirs, false, c.package);
    return results;
  }
  if (!perPackageChecks(o.checks)) {
    const rootCovered = o.checks.some(c => c.scope === "root" && !c.when);
    lost(rootCovered, dirs.filter(d => !o.checks.some(c => c.scope !== "root" || !c.when || c.when.includes(d))));
    await execute(o.checks, dirs, uncovered || (rootChanged && !rootCovered));
    return results;
  }

  const roots = o.checks.filter(c => c.scope === "root");
  if (roots.length) await execute(roots, dirs, uncovered);
  const targets = dirs.length ? [...dirs] : ["."];
  if (rootChanged && dirs.length && o.checks.some(c => c.package === ".")) targets.push(".");
  const missingCoverage = uncovered || (rootChanged && !targets.includes("."));
  lost(targets.includes("."));
  for (const dir of targets) {
    const overrides = o.checks.filter(c => c.package === dir);
    const checks = overrides.length ? overrides : packageChecks(packages.get(dir)!.scripts);
    if (!overrides.length) facts?.partial.push((checks.length ? "only automatic checks for " : "no statically resolved checks for ") + dir);
    if (!checks.length) report({ kind: "test", script: "verification", dir, outcome: "partial", partial: true, exit: null,
      ms: 0, tail: "No statically resolved checks for " + dir });
    await execute(checks, [dir], !overrides.length || missingCoverage, dir);
  }
  return results;
}
