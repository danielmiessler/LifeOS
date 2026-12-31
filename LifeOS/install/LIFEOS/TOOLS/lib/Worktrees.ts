/**
 * Worktrees — the one owner of git worktrees (Agents ISA F19).
 *
 * A run that needs its own checkout makes it here and says done here. Each worktree sits under one root outside every
 * repo and project folder, with a lease file beside it naming the repo, the run, the owner process and how long the run
 * may take. `done` removes it; the nightly sweep removes any clean one whose run is over.
 *
 * Nothing here throws work away on its own. A worktree is held, never removed, while it has modified or untracked files
 * (counted with every untracked file shown, whatever the repo's own setting), while its HEAD is a commit no branch or
 * tag reaches, or while git cannot say which. Only a caller's force removes it. Removal goes through git alone, so git's
 * own refusals stand: it will not remove a main checkout or a folder it does not list as a worktree of the lease's repo.
 * Ignored files hold too, except packages and build output (`DISPOSABLE`) and the carried links.
 *
 * A lease is bound to the checkout it made: its id is written into that worktree's own git admin folder, and nothing is
 * removed unless that mark is still there, so a lease never reaches a different worktree that later took its path.
 * Every change to one lease (make, renew, release) runs under that lease's lock.
 *
 *   <root>/<id>/        a worktree made here (root: $LIFEOS_WORKTREE_ROOT, else ~/.cache/lifeos/worktrees)
 *   <root>/<id>.json    its lease, also written for a worktree made elsewhere and leased with `lease` (the race arms)
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { invariant } from "../Invariant";
import { credentialRefusal } from "../../REPLAY/lib/refuse";

export interface Lease { id: string; path: string; repo: string; run: string; pid: number | null; pidStart: string | null; made: string; hours: number; branch: string | null }
export interface Held { path: string; run: string | null; repo: string; changes: string[] }
export interface Unleased { path: string; repo: string; ageDays: number; changes: number }
export interface SweepReport { removed: string[]; forgotten: string[]; kept: string[]; held: Held[]; failed: string[]; unleased: Unleased[]; pruned: number; repos: number; dryRun: boolean }
export interface DoneResult { removed: boolean; path: string; changes: string[]; skipped?: string }

export class WorktreeError extends Error {}

/** Gitignored links a checkout needs in order to run, carried into every worktree of a repo that has them. */
export const CARRIED_LINKS = ["LIFEOS/USER"];
export const DEFAULT_HOURS = 24;
/** Ignored folders of packages or build output, safe to lose with the checkout. A folder name needs git's trailing slash, so a
 * file named `out` or `build` still holds it, as does any other ignored file. */
export const DISPOSABLE = /(^|\/)(node_modules|dist|build|out|target|coverage|\.next|\.nuxt|\.turbo|\.cache|\.wrangler|\.parcel-cache|__pycache__|\.pytest_cache|\.venv|\.vitepress\/cache|\.vitepress\/dist)\/$|\.tsbuildinfo$|(^|\/)\.DS_Store$/;
const MARK = "lifeos-lease";
const STALE_LOCK_MS = 10 * 60_000;

/**
 * The LifeOS trees no run gets a worktree of unless its caller says so: this install and its USER
 * tree. A worktree of either carries the live `LIFEOS/USER` link, so a builder in it writes to the one real data tree.
 */
export function protectedRepos(): string[] {
  const out = new Set<string>();
  const install = realpathSync(resolve(import.meta.dir, "../../.."));
  for (const p of [install, join(install, "LIFEOS", "USER")]) { try { out.add(mainCheckout(p)); } catch { /* not a repo here */ } }
  return [...out];
}

/** Throws when `repo` is a protected LifeOS tree and the caller did not pass `allow`. */
export function refuseProtected(repo: string, allow = false): void {
  if (allow) return;
  const main = mainCheckout(repo);
  if (protectedRepos().includes(main)) throw new WorktreeError(`no worktrees of the LifeOS tree ${main}: a copy shares its live USER data. Pass allowConfigRoot (--allow-config-root) only for a deliberate one-off`);
}

export function worktreeRoot(): string {
  const r = process.env.LIFEOS_WORKTREE_ROOT || join(homedir(), ".cache", "lifeos", "worktrees");
  mkdirSync(r, { recursive: true });
  return realpathSync(r);
}

function git(cwd: string, ...args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** The main checkout of the repo `path` belongs to, whether `path` is that checkout, a worktree of it, or a folder inside either. */
export function mainCheckout(path: string): string {
  const r = git(path, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!r.ok) throw new WorktreeError(`not in a git repo: ${path}`);
  if (basename(r.out) !== ".git") throw new WorktreeError(`not a checkout with a .git folder (bare repo?): ${path}`);
  return realpathSync(dirname(r.out));
}

/** Every worktree git lists for a repo, the main checkout first; null when git cannot list them. */
export function listWorktrees(repo: string): { path: string; prunable: boolean }[] | null {
  const r = git(repo, "worktree", "list", "--porcelain");
  if (!r.ok) return null;
  const out: { path: string; prunable: boolean }[] = [];
  for (const block of r.out.split(/\n\n+/)) {
    const lines = block.split("\n");
    const head = lines.find((l) => l.startsWith("worktree "));
    if (head) out.push({ path: head.slice(9), prunable: lines.some((l) => l.startsWith("prunable")) });
  }
  return out;
}

/**
 * What removing the worktree would lose: modified, staged and untracked files (every untracked file, whatever the repo's
 * status.showUntrackedFiles says), a HEAD commit no branch or tag reaches, or git's failure to answer. Empty means safe.
 */
export function unsaved(path: string): string[] {
  if (!existsSync(path)) return [];
  const st = git(path, "status", "--porcelain", "--untracked-files=all", "--ignored=matching");
  if (!st.ok) return [`!! git status failed: ${st.err.split("\n").pop()}`];
  const out = (st.out ? st.out.split("\n") : []).filter((line) => {
    if (!line.startsWith("!! ")) return true;
    const p = line.slice(3).replace(/^"|"$/g, "");
    return !DISPOSABLE.test(p) && !CARRIED_LINKS.some((c) => (p === c || p === c + "/") && isLink(join(path, c)));
  });
  if (!git(path, "symbolic-ref", "-q", "HEAD").ok) {
    const head = git(path, "rev-parse", "HEAD");
    if (!head.ok) return [...out, "!! HEAD unreadable"];
    const refs = git(path, "for-each-ref", "--contains", head.out, "--count=1", "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes");
    if (!refs.ok) out.push(`!! cannot tell whether ${head.out.slice(0, 12)} is on a branch`);
    else if (!refs.out) out.push(`## commit ${head.out.slice(0, 12)} is on no branch or tag`);
  }
  return out;
}

/** The changed-file lines alone, for callers that only count files. */
export function changes(path: string): string[] { return unsaved(path); }

function leaseFile(id: string): string { return join(worktreeRoot(), `${id}.json`); }

/** The worktree's own git admin folder (`<repo>/.git/worktrees/<name>`); a main checkout's is `.git` itself. */
function adminDir(path: string): string | null {
  const r = git(path, "rev-parse", "--path-format=absolute", "--git-dir");
  return r.ok ? r.out : null;
}

function markOf(path: string): string | null {
  const a = adminDir(path);
  if (!a) return null;
  try { return readFileSync(join(a, MARK), "utf8").trim(); } catch { return null; }
}

function setMark(path: string, id: string): void {
  const a = adminDir(path);
  invariant(a && basename(dirname(a)) === "worktrees", "a lease mark goes in a linked worktree's admin folder, never a main checkout's .git");
  writeFileSync(join(a, MARK), id + "\n");
}

/** Run `fn` holding the lease's lock; false when another holder has it (one left more than ten minutes is cleared). */
function withLock<T>(id: string, fn: () => T, waitMs = 0): { ok: true; value: T } | { ok: false } {
  const lock = join(worktreeRoot(), `${id}.lock`);
  const until = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(lock); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) { rmSync(lock, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() >= until) return { ok: false };
      Bun.sleepSync(50);
    }
  }
  try { return { ok: true, value: fn() }; } finally { rmSync(lock, { recursive: true, force: true }); }
}

function writeLease(l: Lease): void {
  invariant(/^[a-z0-9][a-z0-9._-]*$/.test(l.id), "a lease id is a safe file name");
  invariant(isAbsolute(l.path) && isAbsolute(l.repo) && l.path !== l.repo, "a lease names an absolute worktree that is not the main checkout");
  invariant(l.hours > 0 && Number.isFinite(l.hours), "a lease runs for a positive number of hours");
  const f = leaseFile(l.id), tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(l, null, 2) + "\n");
  renameSync(tmp, f);
}

function readLease(id: string): Lease | null {
  try { return JSON.parse(readFileSync(leaseFile(id), "utf8")) as Lease; } catch { return null; }
}

export function leases(): Lease[] {
  const out: Lease[] = [];
  for (const n of readdirSync(worktreeRoot())) {
    if (!n.endsWith(".json")) continue;
    const l = readLease(n.slice(0, -5));
    if (l) out.push(l);
  }
  return out;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "run";
}

function newId(repo: string, run: string): string { return `${slug(basename(repo))}-${slug(run)}-${randomBytes(3).toString("hex")}`; }

/** When the process started, as `ps` prints it; with the pid it names one process, so a reused pid reads as a new owner. */
export function processStart(pid: number): string | null {
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const s = (r.stdout ?? "").trim();
  return r.status === 0 && s ? s : null;
}

function isLink(p: string): boolean {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function carryLinks(repo: string, wt: string): void {
  for (const rel of CARRIED_LINKS) {
    const src = join(repo, rel), dst = join(wt, rel);
    let isLink = false;
    try { isLink = lstatSync(src).isSymbolicLink(); } catch { continue; }
    if (!isLink || existsSync(dst) || !existsSync(src)) continue;
    mkdirSync(dirname(dst), { recursive: true });
    symlinkSync(realpathSync(src), dst);
  }
}

export interface MakeInput { repo: string; run: string; ref?: string; branch?: string; hours?: number; pid?: number | null; now?: Date; allowConfigRoot?: boolean }

/** Make a worktree for a run, under the root. The lease is written first, so a make that dies halfway leaves nothing unowned. */
export function make(i: MakeInput): Lease {
  if (!i.run?.trim()) throw new WorktreeError("make needs --run <id>: the run the worktree belongs to");
  const repo = mainCheckout(i.repo);
  refuseProtected(repo, i.allowConfigRoot);
  const id = newId(repo, i.run);
  const path = join(worktreeRoot(), id);
  invariant(!path.startsWith(repo + sep) && !repo.startsWith(path + sep), "a worktree sits outside its repo");
  const pid = i.pid ?? null;
  const l: Lease = { id, path, repo, run: i.run, pid, pidStart: pid == null ? null : processStart(pid), made: (i.now ?? new Date()).toISOString(), hours: i.hours ?? DEFAULT_HOURS, branch: i.branch ?? null };
  const ref = i.ref ?? "HEAD";
  const made = withLock(id, () => {
    writeLease(l);
    const r = i.branch ? git(repo, "worktree", "add", "-b", i.branch, path, ref) : git(repo, "worktree", "add", "--detach", path, ref);
    if (!r.ok) { rmSync(leaseFile(id), { force: true }); throw new WorktreeError(`git worktree add failed: ${r.err.split("\n").pop()}`); }
    setMark(path, id);
    carryLinks(repo, path);
    return l;
  });
  invariant(made.ok, "a new lease id is never locked by anyone else");
  return made.value;
}

/** Lease a worktree made elsewhere, so it is released by `done` and swept when its run is over. */
export function lease(i: { path: string; run: string; hours?: number; pid?: number | null; now?: Date }): Lease {
  const path = realpathSync(i.path);
  const repo = mainCheckout(path);
  if (path === repo) throw new WorktreeError(`that is the repo's main checkout, not a worktree: ${path}`);
  const listed = listWorktrees(repo);
  if (!listed?.slice(1).some((w) => w.path === path)) throw new WorktreeError(`not a worktree of ${repo}: ${path}`);
  const pid = i.pid ?? null;
  const existing = leases().find((x) => x.path === path && markOf(path) === x.id);
  const l: Lease = { id: existing?.id ?? newId(repo, i.run), path, repo, run: i.run, pid, pidStart: pid == null ? null : processStart(pid), made: (i.now ?? new Date()).toISOString(), hours: i.hours ?? DEFAULT_HOURS, branch: git(path, "branch", "--show-current").out || null };
  // A renewal rewrites the same lease in place under its lock, so there is no moment when the worktree has no owner.
  const done = withLock(l.id, () => { writeLease(l); setMark(path, l.id); return l; }, 5_000);
  if (!done.ok) throw new WorktreeError(`the lease for ${path} is busy; try again`);
  return done.value;
}

function find(idOrPath: string): Lease | undefined {
  const all = leases();
  const byId = all.find((l) => l.id === idOrPath);
  if (byId) return byId;
  let p = idOrPath;
  try { p = realpathSync(idOrPath); } catch { /* gone: match the recorded path */ }
  return all.find((l) => l.path === p || l.path === idOrPath);
}

/** True while the run that owns the lease may still be using it. */
export function alive(l: Lease, now = new Date()): boolean {
  if (l.pid != null) {
    try { process.kill(l.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPERM") return false; }
    if (l.pidStart == null) return true;
    const started = processStart(l.pid);
    return started == null || started === l.pidStart; // a start time we cannot read now is unknown, so the run counts as live
  }
  return now.getTime() - Date.parse(l.made) < l.hours * 3_600_000;
}

/**
 * Release a lease and remove its worktree through git. A worktree with anything `unsaved` reports it and stays unless
 * `force`. With `expect`, the lease must still be that exact lease, so a sweep never removes one a new run took over.
 */
export function done(idOrPath: string, o: { force?: boolean; expect?: Lease } = {}): DoneResult {
  const found = find(idOrPath);
  if (!found) throw new WorktreeError(`no lease for ${idOrPath}; \`Worktree.ts list\` shows the leased ones`);
  const r = withLock(found.id, (): DoneResult => {
    const l = readLease(found.id);
    if (!l) return { removed: false, path: found.path, changes: [], skipped: "the lease was released meanwhile" };
    if (o.expect && JSON.stringify(l) !== JSON.stringify(o.expect)) return { removed: false, path: l.path, changes: [], skipped: "the lease changed since it was read" };
    if (existsSync(l.path) && markOf(l.path) !== l.id) {
      // The folder holds a checkout this lease did not make (or no checkout at all): the lease's own worktree is gone.
      rmSync(leaseFile(l.id), { force: true });
      return { removed: false, path: l.path, changes: [], skipped: "the folder now holds a worktree this lease did not make; the lease is released and the folder left" };
    }
    const ch = unsaved(l.path);
    if (ch.length && !o.force) return { removed: false, path: l.path, changes: ch };
    if (existsSync(l.path)) {
      const g = git(l.repo, "worktree", "remove", ...(o.force ? ["--force"] : []), l.path);
      if (!g.ok) throw new WorktreeError(`git worktree remove failed, so the folder stays: ${g.err.split("\n").pop()}`);
    }
    rmSync(leaseFile(l.id), { force: true });
    return { removed: true, path: l.path, changes: ch };
  }, 5_000);
  if (!r.ok) return { removed: false, path: found.path, changes: [], skipped: "the lease is busy" };
  return r.value;
}

/** The repos the sweep looks in: each root that is a repo, and each repo one level under a root. */
export function scanRepos(roots: string[]): string[] {
  const seen = new Set<string>();
  const add = (p: string) => { try { if (statSync(join(p, ".git")).isDirectory()) seen.add(realpathSync(p)); } catch { /* not a repo */ } };
  for (const r of roots) {
    if (!existsSync(r)) continue;
    add(r);
    let names: string[] = [];
    try { names = readdirSync(r); } catch { continue; }
    for (const n of names) add(join(r, n));
  }
  return [...seen].sort();
}

function ageDays(path: string, now: Date): number {
  try { return Math.floor((now.getTime() - statSync(path).mtimeMs) / 86_400_000); } catch { return -1; }
}

/**
 * Release every lease whose run is over and list worktrees nobody leased. Dead entries (a folder gone, git still
 * listing it) are counted, never pruned here: git's own gc prunes them after months, and pruning a repo-wide list
 * could erase the metadata of a checkout that is only briefly out of reach.
 */
export function sweep(o: { roots: string[]; dryRun?: boolean; now?: Date }): SweepReport {
  const now = o.now ?? new Date();
  const rep: SweepReport = { removed: [], forgotten: [], kept: [], held: [], failed: [], unleased: [], pruned: 0, repos: 0, dryRun: !!o.dryRun };
  const all = leases();
  for (const l of all) {
    if (alive(l, now)) { rep.kept.push(l.path); continue; }
    if (!existsSync(l.path)) {
      // The run is over and its folder is gone; git's own gc clears its entry later.
      const f = o.dryRun ? { ok: true as const, value: true } : withLock(l.id, () => { const cur = readLease(l.id); if (cur && JSON.stringify(cur) === JSON.stringify(l) && !existsSync(l.path)) rmSync(leaseFile(l.id), { force: true }); return true; });
      (f.ok ? rep.forgotten : rep.kept).push(l.path);
      continue;
    }
    const ch = unsaved(l.path);
    if (ch.length) { rep.held.push({ path: l.path, run: l.run, repo: l.repo, changes: ch }); continue; }
    if (o.dryRun) { rep.removed.push(l.path); continue; }
    try {
      const r = done(l.id, { expect: l });
      if (r.removed) rep.removed.push(l.path);
      else if (r.skipped?.startsWith("the folder now holds")) rep.forgotten.push(l.path);
      else if (r.skipped) rep.kept.push(l.path);
      else rep.held.push({ path: l.path, run: l.run, repo: l.repo, changes: r.changes });
    } catch (e) { rep.failed.push(`${l.path}: ${(e as Error).message}`); }
  }
  const leased = new Set(leases().map((l) => l.path));
  const repos = [...new Set([...scanRepos(o.roots), ...all.map((l) => l.repo).filter((r) => existsSync(r))])];
  rep.repos = repos.length;
  for (const repo of repos) {
    for (const w of (listWorktrees(repo) ?? []).slice(1)) {
      if (w.prunable) { rep.pruned++; continue; }
      if (leased.has(w.path) || rep.removed.includes(w.path)) continue;
      rep.unleased.push({ path: w.path, repo, ageDays: ageDays(w.path, now), changes: unsaved(w.path).length });
    }
  }
  return rep;
}

/** Names, never full paths: a scratch path carries a long numeric session folder the record reads as a credential. */
function names(items: { path: string; repo: string; extra: string }[], budget: number): string {
  const parts: string[] = [];
  let used = 0;
  for (const [i, it] of items.entries()) {
    const s = `${basename(it.repo)}/${basename(it.path)}${it.extra}`;
    if (used + s.length + 2 > budget) { parts.push(`+${items.length - i} more`); break; }
    parts.push(s);
    used += s.length + 2;
  }
  return parts.join(", ");
}

/** The one Replay event a sweep writes: medium when it held work or failed, low when it found unleased worktrees, info otherwise. */
export function sweepEvent(rep: SweepReport, now = new Date()) {
  const severity = rep.held.length || rep.failed.length ? "medium" : rep.unleased.length ? "low" : "info";
  const title = rep.held.length || rep.failed.length
    ? `Worktree sweep held ${rep.held.length + rep.failed.length} it could not safely remove`
    : rep.unleased.length ? `Worktree sweep found ${rep.unleased.length} nobody owns` : `Worktree sweep ${rep.dryRun ? "would remove" : "removed"} ${rep.removed.length}`;
  const counts = `${rep.dryRun ? "Report only: would remove" : "Removed"} ${rep.removed.length}, kept ${rep.kept.length} live, released ${rep.forgotten.length} leases whose folder is gone, saw ${rep.pruned} dead entries git still lists, across ${rep.repos} repos.`;
  const parts = [counts];
  const held = [...rep.held.map((h) => ({ path: h.path, repo: h.repo, extra: ` (${h.changes.length})` })), ...rep.failed.map((f) => ({ path: f.split(": ")[0], repo: dirname(f.split(": ")[0]), extra: " (failed)" }))];
  if (held.length) parts.push(`Held: ${names(held, 380)}.`);
  if (rep.unleased.length) parts.push(`Nobody owns: ${names(rep.unleased.map((u) => ({ path: u.path, repo: u.repo, extra: ` (${u.ageDays}d${u.changes ? `, ${u.changes} unsaved` : ""})` })), 380)}.`);
  const detailed = parts.join(" ");
  // A display name can look credential-shaped (a long worktree basename, a hex run). Keep the event by falling back
  // to the counts-only summary instead of letting validateEvent refuse the whole record.
  const summary = credentialRefusal(detailed) ? counts : detailed;
  const day = now.toISOString().slice(0, 10);
  return { id: crypto.randomUUID(), source: "worktree-sweep", ts: now.toISOString(), kind: "infra" as const, severity: severity as "info" | "low" | "medium", title, summary, ref: `worktree-sweep:${day}`, url: null, privacy_class: "personal" as const, dedup_key: `worktree-sweep:${day}:${severity}` };
}

/** Write the sweep's event; a refused or failed write is an error, so a scheduled run never ends green with no record. */
export function recordSweep(rep: SweepReport, write: (e: ReturnType<typeof sweepEvent>) => { ok: boolean; refused?: string }): void {
  const w = write(sweepEvent(rep));
  if (!w.ok) throw new WorktreeError(`the sweep's Replay event was refused: ${w.refused ?? "unknown"}`);
}
