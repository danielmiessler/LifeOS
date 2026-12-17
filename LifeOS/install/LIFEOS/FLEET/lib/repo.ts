/**
 * Standing repos on Fleet machines. A worker run can land in a real git checkout instead
 * of a copied folder: the box keeps one bare clone per repo under $HOME/fleet-repos (outside $HOME/fleet, so no clean
 * touches it), filled only from git bundles this coordinator makes from its own checkout. No box ever holds a git
 * credential or talks to the repo's host. A bundle carries the repo's whole tree and history, so only a repo the
 * principal registered in USER/CONFIG/fleet-repos.json may travel this way. Each run gets its own detached worktree at
 * the base commit the coordinator names, and a build run's result comes back as one binary patch against that commit,
 * read with git metadata only the box's bare repo supplies, and applied here only when it applies cleanly.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { lifeosDir, loadRoster, workerCount } from "./roster";
import { toolchainPins } from "./toolchain";
import { checkedCaps, type RunCaps } from "./run-caps";
import { scriptName, type CheckSpec } from "../jobs/check-recipe";
import { AGENT_PATCH } from "../jobs/check-scope";

export type GitSource = { root: string; base: string; sub: string; key: string; url: string; defaultBranch?: string; defaultPins?: { commit: string; pins: string } };

const git = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), raw: r.stdout.toString(), err: r.stderr.toString().trim() };
};

/** The box-side bare repo for a key. Keys are hex, so the quoted path is safe in any shell. */
export const bareDir = (key: string) => { invariant(/^[0-9a-f]{16}$/.test(key), `repo key must be 16 hex, got ${key}`); return `"$HOME/fleet-repos/${key}.git"`; };

// Case is kept: a host may treat case-distinct paths as different repos.
const normUrl = (u: string) => u.trim().replace(/\.git$/, "").replace(/\/+$/, "");
const keyOf = (identity: string) => createHash("sha256").update(identity).digest("hex").slice(0, 16);
/** A stable key for a repo: its origin url, or its root commit when it has no origin. Pure given git. */
export function repoKey(root: string): string {
  const url = normUrl(git(root, "config", "--get", "remote.origin.url").out);
  const first = url ? "" : git(root, "rev-list", "--max-parents=0", "HEAD").out.split("\n")[0] ?? "";
  return keyOf(url || `root:${first}`);
}

/** USER/CONFIG/fleet-repos.json: `{ "repos": ["<origin url>", ...] }`. A repo listed there may go to fleet machines whole. */
export const reposFile = (env: NodeJS.ProcessEnv = process.env) => env.FLEET_REPOS ?? join(lifeosDir(env), "USER", "CONFIG", "fleet-repos.json");
type PackageCap = { prefix: string; caps: RunCaps };

export const BROWSERS = ["chromium", "firefox", "webkit"] as const;
export type Browser = typeof BROWSERS[number];
export interface Prerequisites {
  packages: string[];
  fonts: string[];
  playwright: { browsers: Browser[]; deps: Browser[] };
}

function checkedPrerequisites(value: unknown): Prerequisites {
  const map = (v: unknown, keys: string[]) => {
    invariant(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k)),
      `fleet-repos.json prerequisites expects a map with keys ${keys.join(", ")}`);
    return v as Record<string, unknown>;
  };
  const list = <T extends string>(v: unknown, valid: (name: string) => boolean): T[] => {
    if (v === undefined) return [];
    invariant(Array.isArray(v) && v.every(item => typeof item === "string" && valid(item)),
      "fleet-repos.json prerequisites needs lists of plain Debian package names or supported Playwright browsers");
    return [...new Set<T>(v)];
  };
  const apt = (name: string) => /^[a-z0-9][a-z0-9+.-]{1,127}$/.test(name) && !name.endsWith("-");
  const browser = (name: string) => BROWSERS.some(b => b === name);
  const spec = map(value, ["packages", "fonts", "playwright"]);
  const pw = map(spec.playwright === undefined ? {} : spec.playwright, ["browsers", "deps"]);
  const browsers = list<Browser>(pw.browsers, browser);
  return { packages: list(spec.packages, apt), fonts: list(spec.fonts, apt),
    playwright: { browsers, deps: pw.deps === undefined ? browsers : list<Browser>(pw.deps, browser) } };
}

/** Like checks, packageCaps is keyed by origin URL. Validate all folders before using any of them. */
function repoConfig(file = reposFile(), warnings?: string[]) {
  const j: { repos?: unknown; checkWorkers?: unknown; checkBudget?: unknown; prerequisites?: unknown; packageCaps?: unknown; checks?: Record<string, unknown>; quality?: Record<string, unknown>; mcpServers?: Record<string, unknown> } =
    existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const repos = Array.isArray(j.repos) ? j.repos.filter((r): r is string => typeof r === "string").map(normUrl) : [];
  const packageCaps = new Map<string, PackageCap[]>();
  const entries = (value: unknown, label: string) => {
    invariant(value !== null && typeof value === "object" && !Array.isArray(value), `fleet-repos.json ${label} must be a map`);
    return Object.entries(value);
  };
  function counts(label: "checkWorkers" | "checkBudget") {
    const map = new Map<string, number>();
    if (j[label] !== undefined) for (const [origin, count] of entries(j[label], label)) {
      const url = normUrl(origin);
      invariant(repos.includes(url) && !map.has(url), label + " needs unique registered origins");
      map.set(url, workerCount(count));
    }
    return map;
  }
  const checkWorkers = counts("checkWorkers"), checkBudget = counts("checkBudget");
  // Only a check can request partial readings. Never mistake an invalid declaration for an empty one.
  const prerequisites = new Map<string, Prerequisites | null>();
  if (j.prerequisites !== undefined) for (const [origin, spec] of entries(j.prerequisites, "prerequisites by origin")) {
    const url = normUrl(origin);
    try {
      invariant(url && repos.includes(url), `fleet-repos.json prerequisites names an unregistered origin: ${origin}`);
      invariant(!prerequisites.has(url), `fleet-repos.json prerequisites lists ${url} twice`);
      prerequisites.set(url, checkedPrerequisites(spec));
    } catch (error) {
      if (!warnings) throw error;
      const reason = !repos.includes(url) ? "unregistered origin" : prerequisites.has(url) ? "duplicate origin" : "invalid declaration";
      warnings.push(`fleet-repos.json prerequisites for ${keyOf(url)} skipped (${reason})`);
      prerequisites.set(url, null);
    }
  }
  if (j.packageCaps !== undefined) for (const [origin, folders] of entries(j.packageCaps, "packageCaps by origin")) {
    const url = normUrl(origin);
    invariant(url && repos.includes(url), `fleet-repos.json packageCaps names an unregistered origin: ${origin}`);
    invariant(!packageCaps.has(url), `fleet-repos.json packageCaps lists ${url} twice`);
    const rules = entries(folders, `packageCaps for ${url}`).map(([prefix, value]) => {
      invariant(prefix.trim() === prefix && !/[\\\x00-\x1f]/.test(prefix)
        && prefix.split("/").every(part => part !== "" && part !== "." && part !== ".."),
        `fleet-repos.json packageCaps needs a relative package path, got ${JSON.stringify(prefix)}`);
      try { return { prefix, caps: checkedCaps(value) }; }
      catch (error) { throw new Error(`fleet-repos.json packageCaps for ${url} ${prefix}: ${String(error)}`); }
    });
    packageCaps.set(url, rules.sort((a, b) => b.prefix.length - a.prefix.length));
  }
  return { repos, checkWorkers, checkBudget, prerequisites, packageCaps, checks: j.checks ?? {}, quality: j.quality ?? {}, mcpServers: j.mcpServers };
}

export type McpServer = { name: string; url: string; key?: string; codeGraph?: boolean };

/** Optional servers by registered origin. Reattach uses the original repo key even if the checkout moved on. */
export function repoMcpServers(cwd: string, source?: Pick<GitSource, "key">, file = reposFile()): McpServer[] {
  // Copied-folder runs may have no usable registry at all. Worktree admission still validates it separately.
  let config;
  try { config = repoConfig(file); } catch { return []; }
  const { repos, mcpServers } = config;
  if (!mcpServers || typeof mcpServers !== "object") return [];
  const origin = source ? repos.find(url => keyOf(url) === source.key)
    : normUrl(git(cwd, "config", "--get", "remote.origin.url").out);
  if (!origin || !repos.includes(origin)) return [];
  const list = Object.entries(mcpServers).find(([url]) => normUrl(url) === origin)?.[1];
  if (!Array.isArray(list)) return [];
  const servers = new Map<string, McpServer>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => !["name", "url", "key", "codeGraph"].includes(k))) continue;
    const { name, url, key, codeGraph } = entry;
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name) || servers.has(name)) continue;
    if (typeof url !== "string" || !/^https?:\/\/\S+$/.test(url) || !URL.canParse(url)) continue;
    const endpoint = new URL(url);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || url.includes("${")) continue;
    // Secrets.ts names only. A malformed key must never turn a private server into a direct one.
    if (key !== undefined && (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) continue;
    if (codeGraph !== undefined && typeof codeGraph !== "boolean") continue;
    servers.set(name, { name, url, key, codeGraph });
  }
  return [...servers.values()];
}

/** Include undeclared repos too, so the first CI requirement can drift. Identify origins by opaque keys. */
export function repoPrerequisites(file = reposFile(), warnings?: string[]) {
  const { repos, prerequisites } = repoConfig(file, warnings);
  return [...new Set(repos)].filter(url => prerequisites.get(url) !== null)
    .map(url => ({ key: keyOf(url), ...(prerequisites.get(url) ?? checkedPrerequisites({})) }));
}

export function registeredRepos(file = reposFile()): string[] {
  return repoConfig(file).repos;
}

/** A check Fleet runs itself after the agent: a package.json script, never shell text, run in each workspace the
 *  change touches, or once at the repo root when its scope is "root" (jobs/check-scope.ts). */
export type { CheckSpec };

export function checkLimits(url: string, host: string, file = reposFile(), roster = loadRoster()) {
  const machine = roster.machines.find(m => m.name === host);
  const config = repoConfig(file), origin = normUrl(url);
  const repoBudget = config.checkBudget.get(origin);
  return { workers: config.checkWorkers.get(origin) ?? machine?.checkWorkers, budget: machine?.checkBudget,
    ...(repoBudget !== undefined && { repoBudget }) };
}
/** `"checks": { "<origin url>": [{ "kind": "test", "script": "test", "timeoutMs": 1800000, "scope": "root" }] }` in the same file; scope is "packages" (the default) or "root". Malformed entries are refused, not skipped. */
export function repoChecks(url: string, file = reposFile()): CheckSpec[] {
  const all = repoConfig(file).checks;
  const entry = Object.entries(all).find(([u]) => normUrl(u) === normUrl(url))?.[1];
  if (entry === undefined) return [];
  invariant(Array.isArray(entry), `fleet-repos.json checks for ${url} must be a list`);
  const seen = new Set<string>();
  const targeted = entry.some(c => c?.package !== undefined);
  return entry.map((c: { kind?: unknown; script?: unknown; timeoutMs?: unknown; scope?: unknown; package?: unknown }) => {
    invariant(c && typeof c === "object" && Object.keys(c).every(k => ["kind", "script", "timeoutMs", "scope", "package"].includes(k)),
      "Invalid check entry");
    if (targeted) invariant(typeof c.package === "string" && c.scope === undefined &&
      (c.package === "." || c.package.split("/").every(p => /^[\w@.-]+$/.test(p) && p !== "." && p !== "..")),
      "Targeted checks need a relative package directory on each entry and no scope");
    invariant(c.kind === "test" || c.kind === "typecheck" || c.kind === "lint" || c.kind === "build", `check kind must be test, typecheck, lint or build, got ${String(c.kind)}`);
    invariant(typeof c.script === "string" && scriptName.test(c.script), `check script must be a plain package.json script name, got ${String(c.script)}`);
    const t = c.timeoutMs ?? 1_800_000;
    invariant(typeof t === "number" && Number.isInteger(t) && t > 0 && t <= 7_200_000, `check timeoutMs must be a whole number 1..7200000, got ${String(t)}`);
    invariant(c.scope === undefined || c.scope === "packages" || c.scope === "root", `check scope must be packages or root, got ${String(c.scope)}`);
    const id = JSON.stringify([c.package, c.script]);
    invariant(!seen.has(id), `check script ${c.script} is listed twice`); seen.add(id);
    return { ...(typeof c.package === "string" && { package: c.package }), kind: c.kind, script: c.script, timeoutMs: t, ...(c.scope === "root" ? { scope: "root" as const } : {}) };
  });
}

/** Pre-PR quality gates (lib/quality.ts) for one repo. `"quality": { "<origin url>": { "review": false } }` turns the cross-lineage review off. */
export type QualityConfig = { review: boolean };
export function repoQuality(url: string, file = reposFile()): QualityConfig {
  const entry = Object.entries(repoConfig(file).quality).find(([u]) => normUrl(u) === normUrl(url))?.[1];
  if (entry === undefined) return { review: true };
  invariant(entry !== null && typeof entry === "object" && !Array.isArray(entry), `fleet-repos.json quality for ${url} must be a map`);
  const { review = true, ...unknown } = entry as { review?: unknown };
  invariant(typeof review === "boolean", `quality review for ${url} must be true or false, got ${String(review)}`);
  invariant(!Object.keys(unknown).length, `fleet-repos.json quality for ${url} has unknown keys: ${Object.keys(unknown).join(", ")}`);
  return { review };
}

/** The box may only have the PR history. Read both files at one synced tracking commit here. */
function syncedPins(root: string, ref: string, base: string): GitSource["defaultPins"] {
  const commit = git(root, "rev-parse", "--verify", ref + "^{commit}").out;
  if (commit === base || !/^[a-f0-9]{40}$/.test(commit)) return;
  const node = git(root, "show", commit + ":.nvmrc");
  if (!node.ok) return;
  const manifest = git(root, "show", commit + ":package.json");
  if (!manifest.ok) return;
  try {
    const pins = toolchainPins(node.raw, manifest.raw);
    if (pins) return { commit, pins };
  } catch { /* The default branch has no usable pair. */ }
}

/**
 * The git source for a task folder, or why it cannot run in git mode: the repo must be registered, and the checkout's
 * tracked files must carry no uncommitted change. Quality can instead stage a pinned commit and replay
 * the verified patch, independent of the checkout's current contents.
 */
export function gitSource(cwd: string, repos?: string[], pinnedBase?: string): { ok: true; src: GitSource; packageCap?: PackageCap } | { ok: false; why: string } {
  const config = repos ? { repos, packageCaps: undefined } : repoConfig();
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (!top.ok) return { ok: false, why: "the folder is not in a git checkout" };
  const url = normUrl(git(top.out, "config", "--get", "remote.origin.url").out);
  if (!url || !config.repos.includes(url)) return { ok: false, why: `the repo${url ? ` ${url}` : ""} is not registered for fleet machines (${reposFile()}); its whole tree and history would travel` };
  if (!pinnedBase) {
    const dirty = git(top.out, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no");
    if (!dirty.ok) return { ok: false, why: `git status failed: ${dirty.err.slice(0, 200)}` };
    if (dirty.out) return { ok: false, why: "the checkout has uncommitted changes to tracked files; commit or stash them, or run without --worktree" };
  }
  const base = pinnedBase ?? git(top.out, "rev-parse", "--verify", "HEAD").out;
  invariant(/^[0-9a-f]{40}$/.test(base), "expected a full base commit hash");
  const sub = relative(realpathSync(top.out), realpathSync(cwd)) || ".";
  invariant(!sub.startsWith(".."), "the folder lies outside its own checkout");
  const packageCap = config.packageCaps?.get(url)?.find(({ prefix }) => sub === prefix || sub.startsWith(prefix + "/"));
  const head = git(top.out, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD").out;
  const defaultBranch = head.startsWith("refs/remotes/origin/") ? head.slice("refs/remotes/origin/".length) : undefined;
  const defaultPins = defaultBranch ? syncedPins(top.out, head, base) : undefined;
  return { ok: true, src: { root: top.out, base, sub, key: repoKey(top.out), url, defaultBranch, defaultPins }, packageCap };
}

type Pipe = (command: string, input?: Uint8Array) => Promise<{ code: number; out: Uint8Array; err: string }>;
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const must = (r: { code: number; err: string }, what: string) => { if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${r.err.trim().slice(-300)}`); };

/**
 * Makes sure the box's bare repo holds the base commit. When it does not, sends a bundle of exactly the base
 * (named by a ref that exists only for the bundle) minus the commits the box already has. Each fetched base is kept as
 * refs/fleet/<sha>, so later bundles stay small. Returns how many bytes travelled.
 */
export async function ensureBase(pipe: Pipe, src: GitSource): Promise<number> {
  invariant(/^[0-9a-f]{40}$/.test(src.base), "base must be a full commit hash");
  const b = bareDir(src.key);
  // FETCH_HEAD does not move on a cache hit. Keep the actual sync target for checks and installs.
  const synced = `git -C "$b" update-ref refs/fleet/synced ${src.base}`;
  const probe = await pipe(`set -e; mkdir -p "$HOME/fleet-repos"; b=${b}; [ -d "$b" ] || git init -q --bare "$b"; if git -C "$b" cat-file -e ${src.base}^{commit} 2>/dev/null; then ${synced}; echo HAVE; else echo NEED; git -C "$b" for-each-ref --format='%(objectname)' refs/fleet; fi`);
  must(probe, "reading the box's repo");
  const lines = text(probe.out).split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines[0] === "HAVE") return 0;
  const known = lines.slice(1).filter((s) => /^[0-9a-f]{40}$/.test(s) && git(src.root, "cat-file", "-e", `${s}^{commit}`).ok);
  const tmp = mkdtempSync(join(tmpdir(), "fleet-bundle-"));
  // A bundle needs a ref name; this one pins the base so a HEAD that moved meanwhile never travels.
  const ref = `refs/fleet-bundle/${src.base}`;
  try {
    invariant(git(src.root, "update-ref", ref, src.base).ok, "could not name the base for the bundle");
    const file = join(tmp, "b.bundle");
    const made = git(src.root, "bundle", "create", "-q", file, ref, ...known.map((k) => `^${k}`));
    invariant(made.ok, `git bundle failed: ${made.err.slice(0, 300)}`);
    const bytes = await Bun.file(file).bytes();
    const put = await pipe(`set -e; b=${b}; t=$(mktemp "$HOME/fleet-repos/.in.XXXXXX"); trap 'rm -f "$t"' EXIT; cat > "$t"; git -C "$b" fetch -q "$t" ${ref}:refs/fleet/${src.base}; git -C "$b" cat-file -e ${src.base}^{commit}; ${synced}`, bytes);
    must(put, "sending the repo bundle");
    return bytes.length;
  } finally {
    git(src.root, "update-ref", "-d", ref);
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The shell that puts a detached worktree of the base at the run's work folder. runDir is a shell word such as "$d". */
export function worktreeAddCommand(runDir: string, src: GitSource): string {
  invariant(/^[0-9a-f]{40}$/.test(src.base), "base must be a full commit hash");
  return `[ "$(uname -s)" = Linux ] || [ -n "$FLEET_TEST_ANY_OS" ] || { echo "worktree runs need a Linux box for now (macOS Seatbelt lacks the toolchain cache)" >&2; exit 9; }; b=${bareDir(src.key)}; git -C "$b" worktree prune; git -C "$b" worktree add -q --detach "${runDir}/work" ${src.base}`;
}

/**
 * The run's whole change as one binary patch against its base: every tracked edit, deletion and new file, nothing
 * ignored. The worker could have modified anything in its worktree, its .git pointer included, so git reads the
 * box's own bare repo (never the worktree's metadata), through a scratch index, with hooks, fsmonitor and attribute
 * filters off.
 */
export function patchCommand(runDir: string, src: Pick<GitSource, "key" | "base">): string {
  invariant(/^[0-9a-f]{40}$/.test(src.base), "base must be a full commit hash");
  const g = `git --git-dir="$b" --work-tree="${runDir}/work" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c core.excludesFile=/dev/null`;
  // A scratch object store too: the run's blobs never land in the shared bare repo later runs can read.
  return `set -e; b=${bareDir(src.key)}; GIT_INDEX_FILE="$(mktemp)"; GIT_OBJECT_DIRECTORY="$(mktemp -d)"; GIT_ALTERNATE_OBJECT_DIRECTORIES="$b/objects"; export GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES; trap 'rm -rf "$GIT_INDEX_FILE" "$GIT_OBJECT_DIRECTORY"' EXIT; unset GIT_DIR GIT_WORK_TREE; ${g} read-tree ${src.base}; ${g} add -A -- . ':!:.git'; ${g} diff --cached --binary --no-renames --no-ext-diff --no-textconv ${src.base}`;
}

/** The patch a run hands back: the one the box saved before its checks ran, so nothing a check wrote comes back; the live
 *  tree's only when no check ran. The run folder is out of the agent's write reach, so it cannot plant that file. */
export function handbackCommand(runDir: string, src: Pick<GitSource, "key" | "base">): string {
  return `if [ -f ${runDir}/${AGENT_PATCH} ]; then cat ${runDir}/${AGENT_PATCH}; else ${patchCommand(runDir, src)}; fi`;
}

export type Applied = { ok: true; files: string[] } | { ok: false; why: string; files: string[] };

/**
 * Applies a run's patch to this checkout's working tree, only when it applies cleanly and touches no file with
 * uncommitted edits here. Anything else changes nothing and keeps the patch for a person. An empty patch is a no-op.
 */
export function applyPatch(root: string, patch: Uint8Array): Applied {
  if (!patch.length) return { ok: true, files: [] };
  const tmp = mkdtempSync(join(tmpdir(), "fleet-patch-"));
  const keep = () => { const kept = join(tmpdir(), `fleet-run-${Date.now()}.patch`); writeFileSync(kept, patch); return kept; };
  try {
    const f = join(tmp, "run.patch");
    writeFileSync(f, patch);
    // A rename or copy carries no content to check against, so it could move a file edited here; patchCommand never makes one.
    if (/^(?:rename|copy) from /m.test(new TextDecoder().decode(patch))) return { ok: false, why: `the patch renames or copies files, which this apply refuses; the patch is at ${keep()}`, files: [] };
    // -z: raw names, and both sides of a rename (old\0new), so nothing quoted or renamed slips past the dirty check.
    const ns = git(root, "apply", "--numstat", "-z", f);
    if (!ns.ok) return { ok: false, why: `the patch could not be read: ${ns.err.slice(0, 300)}; the patch is at ${keep()}`, files: [] };
    const files: string[] = [];
    const parts = ns.raw.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i]!;
      if (!rec) continue;
      const name = rec.split("\t").slice(2).join("\t");
      if (name) files.push(name);
      else { files.push(parts[i + 1]!, parts[i + 2]!); i += 2; }
    }
    const st = git(root, "--no-optional-locks", "status", "--porcelain", "-z", "--", ...files.map((p) => `:(literal)${p}`));
    if (!st.ok) return { ok: false, why: `git status failed here: ${st.err.slice(0, 200)}; the patch is at ${keep()}`, files };
    // A crash after git apply but before the collection checkpoint leaves the exact patch in the worktree.
    // A reverse check is read-only. Never apply the reverse or replay a forward hunk over those edits.
    if (st.raw) {
      if (git(root, "apply", "--reverse", "--check", f).ok) return { ok: true, files };
      // The coordinator may also have died partway through a multi-file apply. Keep binary sections byte-exact.
      const bytes = Buffer.from(patch), pending: Buffer[] = [];
      for (let at = 0; at < bytes.length;) {
        const next = bytes.indexOf("\ndiff --git ", at) + 1 || bytes.length;
        const section = bytes.subarray(at, next);
        writeFileSync(f, section);
        if (!git(root, "apply", "--reverse", "--check", f).ok) pending.push(section);
        at = next;
      }
      const rest = Buffer.concat(pending);
      if (rest.length < patch.length) {
        const applied = applyPatch(root, rest);
        return applied.ok ? { ok: true, files } : applied;
      }
    }
    if (st.raw) return { ok: false, why: `files the run changed have uncommitted edits here (${st.raw.split("\0").filter(Boolean).map((l) => l.slice(3)).join(", ")}); nothing was applied, the patch is at ${keep()}`, files };
    const check = git(root, "apply", "--check", f);
    if (!check.ok) return { ok: false, why: `the patch does not apply cleanly here (${check.err.slice(0, 300)}); nothing was applied, the patch is at ${keep()}`, files };
    const r = git(root, "apply", f);
    return r.ok ? { ok: true, files: files.filter((p, i, a) => a.indexOf(p) === i) } : { ok: false, why: `${r.err.slice(0, 400)}; the patch is at ${keep()}`, files };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
