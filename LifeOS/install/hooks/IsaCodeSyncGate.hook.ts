#!/usr/bin/env bun
/**
 * @version 2.3.3.2
 * IsaCodeSyncGate.hook.ts — the finish half of code sync (ISASystem.md § Code sync).
 *
 * Ideal state (ISS, constitution § Self-Healing Infrastructure): when this session's work on a project with an ISA
 * ends, the ISA reflects this session's changes, including writes from shell commands and agents. Scope
 * attribution to this session so concurrent work in the same repository gets its own check.
 *
 * This turn's work, by evidence this session left in its own transcript:
 *   - commits: a commit hash printed in this turn's tool output (git commit, CommitOwn, ship scripts) that exists in a
 *     repo and was committed since the turn began, or, when no hash was printed (git commit -q), a commit git holds
 *     that was made while one of this turn's commit calls ran and touches a file this turn named; its files are its work;
 *   - files: a path this turn's calls named (an Edit or Write path, or a path in a command or in written content,
 *     resolved against the repo and the call's cwd) that changed on disk since the turn began, or was deleted.
 * A file the turn only named (no Edit or Write on it) that is clean in the tree and index changed by someone else's
 * commit, so it is not this turn's work; a turn that ran a commit whose hash it never printed keeps every name.
 * A dirty one is a peer's uncommitted edit, and dropped, only when both signs say so: it changed outside the run of
 * every call that named it, and none of its added lines appears in anything this turn's calls said.
 * A repo is in scope when a call ran in it (recorded cwd), wrote in it, or named it by absolute path. Read, Grep and
 * Glob paths and the hook's own cwd never put a repo in scope, and a peer's change this turn never named is not work.
 *
 * BLOCK iff this is not a stop-hook recovery pass and, for an ISA governing this turn's work:
 *   1. governed code is this turn's work and the ISA is not; or
 *   2. a criterion that did not exist before the turn is still unticked, and no added line other than a criterion
 *      line names it (a Decisions or Status line saying why it is open); or
 *   3. governed code and the ISA are both this turn's work, and the ISA's change does not carry the change record
 *      (ISASystem.md § The change record, 2026-12-04; LIFEOS/TOOLS/lib/IsaChangeRecord.ts reads it): it
 *      changed no criterion and added no Decisions row; a criterion it added, reopened or dropped has no Decisions
 *      row added with it; that row names neither an Errata id nor "self-initiated"; a cited Errata id is not in
 *      the ledger; or a criterion it added or reopened has no Test Strategy row; or
 *   4. Errata recorded a complaint or ask from a person in this session since this turn's prompt, governed code is
 *      this turn's work, and no ISA governing that code cites the entry's id.
 * Rules 3 and 4 hold only for an ISA that existed before the turn; a failure to read git or the ledger fails open.
 * An unpublished commit is reported as status unless an open release candidate holds that repo's push.
 * Git calls are read-only (GIT_OPTIONAL_LOCKS=0) with a time limit; a failure fails open. No closing wording clears it.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, resolve } from "path";
import { CRITERION_ID, governingIsa } from "../LIFEOS/TOOLS/IsaGoverning";
import { changeRecord, errataHolds, recordGaps, sessionComplaints, UNKNOWN_ID_GAP } from "../LIFEOS/TOOLS/lib/IsaChangeRecord";
import { getClaudeDir } from "../LIFEOS/TOOLS/Paths";
import { readSync, syncDir, syncPath, writeSync, type SyncRepo } from "../LIFEOS/TOOLS/lib/IsaSync";
import { lifeosPath } from "./lib/paths";
import { gitFilterDriversOff, hardenGitArgv } from "../LIFEOS/TOOLS/lib/GitHarden";
import { currentPrompt, transcriptToolCalls, type ToolCall } from "./lib/transcript-evidence";
import type { HookInput } from "./lib/hook-io";

const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

function real(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function repoRootOf(path: string): string | null {
  let d = real(path);
  try { if (!statSync(d).isDirectory()) d = dirname(d); } catch { d = dirname(d); }
  for (;;) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** Each repo's filter drivers, switched off; null when they cannot be (its config unreadable, or a name -c cannot carry). */
const filtersOff = new Map<string, string[] | null>();

/**
 * git in `repo` with every program the repo's config could name switched off: the gate reads repos the turn touched,
 * any of them a clone it never vetted, at the end of a turn and on its own. Null when that cannot be done: no git runs.
 */
function gitArgv(repo: string, args: string[]): string[] | null {
  let off = filtersOff.get(repo);
  if (off === undefined) {
    try { off = gitFilterDriversOff(repo); } catch { off = null; }
    filtersOff.set(repo, off);
  }
  if (off === null) return null;
  return ["git", "-C", repo, ...hardenGitArgv(["git", ...args], ["core.quotePath=false", ...off]).slice(1)];
}

function gitRun(repo: string, args: string[], stdin?: string): { code: number | null; out: string } {
  const argv = gitArgv(repo, args);
  if (!argv) return { code: null, out: "" };
  const p = Bun.spawnSync(argv, { stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe", env: GIT_ENV, timeout: 5000 });
  return { code: p.exitCode, out: p.stdout.toString() };
}

function git(repo: string, args: string[]): { ok: boolean; out: string } {
  const r = gitRun(repo, args);
  return { ok: r.code === 0, out: r.out };
}

const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
/** Path-like tokens in a command or in written content. */
const PATH_TOKEN = /(?:~\/|\/|\.{0,2}\/?)[\w@.+-]+(?:\/[\w@.+-]+)*/g;

function textsOf(c: ToolCall): string[] {
  const i = c.input ?? {};
  return [i.command, i.content, i.new_string, ...(Array.isArray(i.edits) ? i.edits.map((e: any) => e?.new_string) : [])]
    .filter((t): t is string => typeof t === "string" && t.length > 0);
}

/** When a call could have written: from its start to its result. Null when the transcript does not say. */
type Window = [number, number] | null;
type Turn = { sinceMs: number; repos: Set<string>; named: Set<string>; removable: Set<string>; hashes: Set<string>; written: Set<string>; ranCommit: boolean; commitWindows: Window[]; windows: Map<string, Window[]>; said: string };

/** A command that makes a commit: git commit (with any global options before it) or our CommitOwn. */
const COMMIT_CMD = /\bgit\s+(?:-\S+(?:\s+\S+)?\s+)*commit\b|CommitOwn\.ts/;

/** What this turn's own calls touched: repos in scope, absolute paths they named, and commit hashes they printed. */
export function turnEvidence(calls: ToolCall[]): Turn | null {
  const starts = calls.map((c) => c.ts).filter((t): t is number => typeof t === "number");
  if (starts.length === 0) return null;
  const repos = new Set<string>();
  const named = new Set<string>();
  const hashes = new Set<string>();
  const removable = new Set<string>(); // names from commands that delete or move: only these can be deletions
  const written = new Set<string>(); // paths a write tool wrote: always this turn's work
  let ranCommit = false;
  const commitWindows: Window[] = []; // the runs of this turn's calls that made a commit
  const windows = new Map<string, Window[]>();
  const said: string[] = [];
  // A call a REPL script made is written to the transcript when the script's result arrives, stamped with that time,
  // so its run began no later than the REPL call that started the script.
  let replStart: number | null = null;
  const addRepo = (p: string) => { const r = repoRootOf(p); if (r) repos.add(r); return r; };
  for (const c of calls) {
    if (c.name === "REPL" && typeof c.ts === "number") replStart = c.ts;
    if (typeof c.input?.code === "string") said.push(c.input.code);
    said.push(...textsOf(c));
    if (!c.answered) continue;
    const start = c.id.startsWith("repl_") ? replStart : c.ts;
    const win: Window = typeof start === "number" && typeof c.resultTs === "number" && c.resultTs >= start ? [start, c.resultTs] : null;
    const name = (k: string) => { named.add(k); const w = windows.get(k); if (w) w.push(win); else windows.set(k, [win]); };
    const cwd = typeof c.cwd === "string" && c.cwd ? c.cwd : null;
    if (c.name === "Bash" && cwd) addRepo(cwd);
    if (WRITE_TOOLS.has(c.name) && c.ok) {
      const p = c.input?.file_path ?? c.input?.notebook_path;
      if (typeof p === "string" && isAbsolute(p)) { name(real(p)); written.add(real(p)); addRepo(p); }
    }
    if (typeof c.input?.command === "string" && COMMIT_CMD.test(c.input.command)) { ranCommit = true; commitWindows.push(win); }
    for (const t of textsOf(c)) {
      const deletes = t === c.input?.command && /(^|[\s;&|(])(rm|mv|unlink|git\s+rm|git\s+mv)\s/.test(t);
      for (const tok of t.match(PATH_TOKEN) ?? []) {
        const p = expandHome(tok);
        if (isAbsolute(p)) {
          if (existsSync(p) || existsSync(dirname(p))) { const r = addRepo(p); if (r) { name(real(p)); if (deletes) removable.add(real(p)); } }
        } else if (/[\w-]\.[\w]+$|\//.test(p)) {
          if (cwd) { name(resolve(cwd, p)); if (deletes) removable.add(resolve(cwd, p)); } // repo-relative names are resolved below against each repo root too
          name("rel:" + p.replace(/^\.\//, ""));
        }
      }
    }
    // Only commits this call made: git commit's "[branch abc1234] subject" and CommitOwn's "commit":"abc1234".
    // A git log or grep that prints other sessions' hashes is not this turn's work.
    for (const m of c.resultText.matchAll(/\[[\w./-]+(?: \(root-commit\))? ([0-9a-f]{7,40})\]|"commit"\s*:\s*"([0-9a-f]{7,40})"/g)) hashes.add((m[1] ?? m[2])!);
  }
  return { sinceMs: Math.min(...starts), repos, named, removable, hashes, written, ranCommit, commitWindows, windows, said: said.join("\n") };
}

type RepoWork = { files: Set<string>; commits: string[] };

/** True when `abs` sits inside a git repo nested below `repo` (a directory between them holds its own .git): that file is the nested repo's, never this one's. */
export function inNestedRepo(repo: string, abs: string): boolean {
  for (let d = dirname(abs); d.length > repo.length && d.startsWith(repo + "/"); d = dirname(d)) if (existsSync(join(d, ".git"))) return true;
  return false;
}

/** This turn's work in one repo: its own commits since the turn began, and the named files that changed since. */
/**
 * The names git does not ignore. A git-ignored file (a dashboard's state file a hook rewrites, a build output) is
 * never the project's code, so touching it owes the ISA nothing. Tracked files are never reported as ignored.
 * When git cannot answer, every name is kept, so the check fails closed.
 */
export function notIgnored(repo: string, rels: string[]): string[] {
  if (!rels.length) return rels;
  // git refuses the whole batch (exit 128, "beyond a symbolic link") when one name runs through a symlinked
  // directory. Keep paths Git cannot answer for and send the remaining paths to Git for ignore checks.
  const throughLink = new Set<string>();
  const linkDir = new Map<string, boolean>();
  const isLinkDir = (relDir: string): boolean => {
    let v = linkDir.get(relDir);
    if (v === undefined) { try { v = lstatSync(join(repo, relDir)).isSymbolicLink(); } catch { v = false; } linkDir.set(relDir, v); }
    return v;
  };
  for (const r of rels) {
    const parts = r.split("/");
    for (let i = 1; i < parts.length; i++) if (isLinkDir(parts.slice(0, i).join("/"))) { throughLink.add(r); break; }
  }
  const ask = rels.filter((r) => !throughLink.has(r));
  if (!ask.length) return rels;
  const p = gitRun(repo, ["check-ignore", "-z", "--stdin"], ask.join("\0") + "\0");
  if (p.code !== 0 && p.code !== 1) return rels;
  const ignored = new Set(p.out.split("\0").filter(Boolean));
  return rels.filter((r) => !ignored.has(r));
}

/**
 * Drop clean names this turn mentioned but did not write when their changes belong to someone else's commit.
 * Keep explicitly written names, untracked names, and names whose status cannot be read. Keep dirty names
 * unless peerMade establishes someone else changed them.
 */
export function byThisTurn(repo: string, t: Pick<Turn, "written" | "ranCommit"> & Partial<Pick<Turn, "windows" | "said">>, rels: string[], ownCommits: number): string[] {
  if (!rels.length || (t.ranCommit && ownCommits === 0)) return rels;
  const onlyNamed = rels.filter((r) => !t.written.has(join(repo, r)));
  if (!onlyNamed.length) return rels;
  const st = git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...onlyNamed.map((r) => `:(literal)${r}`)]);
  if (!st.ok) return rels;
  const dirty = new Set<string>();
  for (const e of st.out.split("\0")) if (e.length > 3) dirty.add(e.slice(3));
  return rels.filter((r) => t.written.has(join(repo, r)) || (dirty.has(r) && !peerMade(repo, r, t)));
}

/** Clock and file-time slack around a call's run. */
const WINDOW_SLACK_MS = 2000;

/**
 * True only when a dirty file this turn merely named was plainly changed by someone else: its last change falls
 * outside the run of every call that named it, and none of the lines its diff adds (12 characters or more) appears
 * in anything this turn's calls said, so no edit, write, command or script of this turn carried them. Any unknown
 * (a call with no times, an unreadable file or diff, no added line long enough to match) answers false.
 */
export function peerMade(repo: string, rel: string, t: Partial<Pick<Turn, "windows" | "said">>): boolean {
  const wins = [...(t.windows?.get(join(repo, rel)) ?? []), ...(t.windows?.get("rel:" + rel) ?? [])];
  if (!wins.length || wins.some((w) => w === null)) return false;
  let m: number;
  try { m = statSync(join(repo, rel)).mtimeMs; } catch { return false; }
  if (wins.some((w) => m >= w![0] - WINDOW_SLACK_MS && m <= w![1] + WINDOW_SLACK_MS)) return false;
  const d = git(repo, ["diff", "HEAD", "--", `:(literal)${rel}`]);
  if (!d.ok) return false;
  const added = d.out.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1).trim()).filter((l) => l.length >= 12);
  if (!added.length) return false;
  const said = t.said ?? "";
  return !added.some((l) => said.includes(l));
}

/**
 * One Stop's turn evidence and repo work, shared by IsaCodeSyncGate and DocSyncGate: StopGates hands both gates the same
 * input object, and the memo lives only as long as it does, so it can never serve another Stop, another transcript or
 * a repo state from before this Stop. Reuse the attribution result so both gates share the transcript scan.
 */
const STOP_MEMO = new WeakMap<object, { turn: Turn | null; work: Map<string, RepoWork> }>();
export function turnMemo(holder: object | undefined, calls: ToolCall[]): { turn: Turn | null; work: (repo: string) => RepoWork } {
  let m = holder ? STOP_MEMO.get(holder) : undefined;
  if (!m) {
    m = { turn: turnEvidence(calls), work: new Map() };
    if (holder) STOP_MEMO.set(holder, m);
  }
  const entry = m;
  return {
    turn: entry.turn,
    work: (repo) => { let w = entry.work.get(repo); if (!w) { w = repoWork(repo, entry.turn!); entry.work.set(repo, w); } return w; },
  };
}

export function repoWork(repo: string, t: Turn): RepoWork {
  const files = new Set<string>();
  const commits: string[] = [];
  const sinceSec = Math.floor(t.sinceMs / 1000) - 1;
  // One batch lookup for every printed hash; only those that are commits in this repo get a second look.
  const known: string[] = [];
  if (t.hashes.size) {
    const p = gitRun(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], [...t.hashes].join("\n") + "\n");
    for (const line of p.out.split("\n")) { const [oid, type] = line.split(" "); if (type === "commit" && oid) known.push(oid); }
  }
  for (const h of known) {
    const r = git(repo, ["show", "-s", "--format=%H %ct", h]);
    if (!r.ok) continue;
    const [full, ct] = r.out.trim().split(" ");
    if (!full || Number(ct) < sinceSec || commits.includes(full)) continue;
    commits.push(full);
    const names = git(repo, ["show", "--name-only", "-z", "--format=", full]);
    if (names.ok) for (const f of names.out.split("\0")) if (f.trim()) files.add(f.trim());
  }
  // If a commit produced no visible hash, retain it only when Git shows it was made
  // while one of this turn's commit calls ran and touches a file this turn named. A peer's commit in that window
  // touches files this turn never named, so it stays out.
  if (t.commitWindows.some((w) => w !== null)) {
    const log = git(repo, ["log", "--format=%H %ct", `--since=@${sinceSec}`, "HEAD"]);
    if (log.ok) for (const line of log.out.split("\n")) {
      const [full, ct] = line.trim().split(" ");
      if (!full || commits.includes(full)) continue;
      const ms = Number(ct) * 1000;
      if (!t.commitWindows.some((w) => w !== null && ms >= w[0] - 2000 && ms <= w[1] + 2000)) continue;
      const names = git(repo, ["show", "--name-only", "-z", "--format=", full]);
      if (!names.ok) continue;
      const changed = names.out.split("\0").map((f) => f.trim()).filter(Boolean);
      if (!changed.some((f) => t.named.has(join(repo, f)) || t.named.has("rel:" + f))) continue;
      commits.push(full);
      for (const f of changed) files.add(f);
    }
  }
  const prefix = repo + "/";
  const candidates = new Set<string>();
  for (const n of t.named) {
    if (n.startsWith("rel:")) candidates.add(join(repo, n.slice(4)));
    else if (n.startsWith(prefix)) candidates.add(n);
  }
  const missing: string[] = [];
  const fresh: string[] = [];
  for (const abs of candidates) {
    const rel = abs.slice(prefix.length);
    if (!rel || rel.includes("..") || rel.startsWith(".git/")) continue;
    // A name that resolves into a nested repo (the USER tree's CUSTOMIZATIONS/WORKFLOWS) is that repo's work.
    if (inNestedRepo(repo, abs)) continue;
    let s: ReturnType<typeof statSync> | undefined;
    try { s = statSync(abs); } catch { s = undefined; }
    if (s) { if (s.isFile() && s.mtimeMs >= t.sinceMs) fresh.push(rel); continue; }
    if (t.removable.has(abs) && existsSync(dirname(abs))) missing.push(rel);
  }
  for (const f of byThisTurn(repo, t, notIgnored(repo, fresh), commits.length)) files.add(f);
  // A tracked file this turn named is gone: a deletion. One ls-files for all of them, in chunks.
  for (let i = 0; i < missing.length; i += 200) {
    const r = git(repo, ["ls-files", "-z", "--", ...missing.slice(i, i + 200).map((m) => `:(literal)${m}`)]);
    if (r.ok) for (const f of r.out.split("\0")) if (f) files.add(f);
  }
  return { files, commits };
}

const CRITERION_LINE = /^[+-]?\s*- \[[ xX]\] \**([A-Z][\w.-]*\w)\**:/;
const OPEN_LINE = /^\s*- \[ \] \**([A-Z][\w.-]*\w)\**:/;

/** This turn's commits that touch the ISA, in the order the turn printed them. */
function commitsTouching(repo: string, isaRel: string, w: RepoWork): string[] {
  return w.commits.filter((c) => git(repo, ["show", "--name-only", "-z", "--format=", c]).out.split("\0").includes(isaRel));
}

/** The commit every other one descends from, read from git and never from print order; the first printed when history does not say. */
function oldestOf(repo: string, commits: string[]): string | null {
  if (commits.length === 0) return null;
  return commits.find((c) => commits.every((o) => o === c || git(repo, ["merge-base", "--is-ancestor", c, o]).ok)) ?? commits[0]!;
}

/**
 * The ISA as this turn left it. A commit made in another worktree of the repo never reaches this checkout, so its copy
 * can be older than the turn's own work: read the newest commit of this turn that touched the ISA whenever HEAD does
 * not contain it (2026-12-09: a worktree commit judged against a primary checkout six commits behind read criteria
 * added upstream as dropped). Otherwise the file on disk, which carries uncommitted edits.
 */
export function isaAfter(repo: string, isaRel: string, w: RepoWork, abs: string): string {
  const touching = commitsTouching(repo, isaRel, w);
  const newest = touching.find((c) => touching.every((o) => o === c || git(repo, ["merge-base", "--is-ancestor", o, c]).ok)) ?? null;
  if (newest && !git(repo, ["merge-base", "--is-ancestor", newest, "HEAD"]).ok) {
    const at = git(repo, ["show", `${newest}:${isaRel}`]);
    if (at.ok) return at.out;
  }
  try { return readFileSync(abs, "utf8"); } catch { return ""; }
}

/** The ISA as it stood before this turn: before its oldest commit here, else HEAD. Null when git has no such version (a new ISA). */
export function isaBefore(repo: string, isaRel: string, w: RepoWork): string | null {
  const oldest = oldestOf(repo, commitsTouching(repo, isaRel, w));
  const before = git(repo, ["show", `${oldest ? oldest + "^" : "HEAD"}:${isaRel}`]);
  return before.ok ? before.out : null;
}

/** Criteria new this turn that are still unticked and that no non-criterion line added this turn names. */
export function unexplainedOpenCriteria(repo: string, isaRel: string, w: RepoWork, isaText: string): string[] {
  const touching = commitsTouching(repo, isaRel, w);
  const added: string[] = [];
  for (const c of touching) for (const l of git(repo, ["show", "--format=", c, "--", isaRel]).out.split("\n")) if (l.startsWith("+") && !l.startsWith("+++")) added.push(l.slice(1));
  for (const l of git(repo, ["diff", "HEAD", "--", isaRel]).out.split("\n")) if (l.startsWith("+") && !l.startsWith("+++")) added.push(l.slice(1));
  // The ISA as it stood before this turn: before its oldest commit here, else HEAD.
  const oldest = oldestOf(repo, touching);
  const before = git(repo, ["show", `${oldest ? oldest + "^" : "HEAD"}:${isaRel}`]);
  const existed = new Set<string>();
  if (before.ok) for (const l of before.out.split("\n")) { const m = l.match(CRITERION_LINE); if (m) existed.add(m[1]!); }
  const owed: string[] = [];
  for (const l of isaText.split("\n")) {
    const m = l.match(OPEN_LINE);
    if (!m) continue;
    const id = m[1]!;
    if (!CRITERION_ID.test(id) || existed.has(id)) continue;
    const named = new RegExp(`(^|[^\\w.-])${id.replace(/[.]/g, "\\.")}(?![\\w.-]*\\w)`);
    if (added.some((a) => !CRITERION_LINE.test(a) && named.test(a))) continue;
    owed.push(id);
  }
  return owed;
}

/** Commits among `commits` that are not on the repo's upstream; empty when it has none. */
export function unpushed(repo: string, commits: string[]): string[] {
  if (commits.length === 0 || !git(repo, ["rev-parse", "--abbrev-ref", "@{u}"]).ok) return [];
  const ahead = new Set(git(repo, ["rev-list", "@{u}..HEAD"]).out.split("\n").filter(Boolean));
  return commits.filter((c) => ahead.has(c));
}

/** How long after its last run a release candidate still holds its trees' pushes. */
const RC_HOLD_MS = 24 * 3600_000;
export type OpenRc = { version: string; rcId: string };

/**
 * The open release candidate that owns this repo's push, or null. A release candidate pushes nothing until every
 * check is green, then pushes and tags its trees once, so while one is open an unpushed commit in a tree it ships is
 * held by it, not missing; pushing mid-run is what the candidate forbids. Open is read from the candidate's own
 * record, never declared: an rc.json under <config root>/LIFEOS/LIFEOS_RELEASES/<V>/, written within RC_HOLD_MS,
 * whose version has no v<V> tag yet. It covers the config root's repo and its USER data repo and nothing else, and
 * an install that cuts no release candidates has no such record. The hold ends by itself when the candidate is
 * tagged or goes a day without a run; the next turn that commits there owes the push again. A lookup that fails
 * holds nothing.
 */
export function openReleaseCandidate(repo: string, opts: { configRoot?: string; now?: number } = {}): OpenRc | null {
  const root = real(opts.configRoot ?? getClaudeDir());
  const home = repoRootOf(root);
  if (!home) return null;
  const r = real(repo);
  if (r !== home && r !== repoRootOf(join(root, "LIFEOS", "USER"))) return null;
  const dir = join(root, "LIFEOS", "LIFEOS_RELEASES");
  let versions: string[];
  try { versions = readdirSync(dir); } catch { return null; }
  const now = opts.now ?? Date.now();
  for (const v of versions) {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(v)) continue;
    try {
      const file = join(dir, v, "rc.json");
      if (now - statSync(file).mtimeMs > RC_HOLD_MS) continue;
      const j = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; rcId?: unknown };
      if (j.version !== v || typeof j.rcId !== "string") continue;
      const tag = git(home, ["tag", "-l", `v${v}`]);
      if (!tag.ok || tag.out.trim()) continue;
      return { version: v, rcId: j.rcId };
    } catch { continue; }
  }
  return null;
}

export type Owed = { repo: string; isa: string; problems: string[]; unpublished?: string; note?: string };

export type OwedOpts = {
  pushHeld?: (repo: string) => boolean;
  /** This session's id and when this turn's prompt arrived: with both, Errata's entries for the turn are checked. */
  session?: string;
  openedMs?: number | null;
  /** The Errata ledger's folder; the live one when absent. */
  errataDir?: string;
  /** The Stop's input object: shares this run's evidence and repo work with DocSyncGate (turnMemo). */
  memo?: object;
  /**
   * True when an ISA this prompt wrote, in an earlier run, already cites the Errata id: the complaint was answered
   * there, even when a later run of the same prompt works in another repository.
   */
  citedSincePrompt?: (id: string) => boolean;
  /** Filled with every ISA this run checked, owed or not: the statusline's sync marks read the verdict from it. */
  checked?: { repo: string; isa: string }[];
};

export function findOwed(calls: ToolCall[], opts: OwedOpts = {}): Owed[] {
  const pushHeld = opts.pushHeld ?? ((r: string) => openReleaseCandidate(r) !== null);
  const m = turnMemo(opts.memo, calls);
  const t = m.turn;
  if (!t) return [];
  const owed: Owed[] = [];
  // Every ISA governing code this turn changed, with its text now: what an Errata entry of this turn must be cited in.
  const codeIsas: { repo: string; isa: string; text: string; selfInitiated?: boolean }[] = [];
  for (const repo of t.repos) {
    const work = m.work(repo);
    if (work.files.size === 0) continue;
    const code = new Map<string, string[]>();
    const isas = new Set<string>();
    for (const rel of work.files) {
      const abs = join(repo, rel);
      if (/(^|\/)ISA\.md$/.test(rel) && existsSync(abs)) isas.add(real(abs));
      const isa = governingIsa(abs);
      if (!isa) continue;
      isas.add(isa);
      code.set(isa, [...(code.get(isa) ?? []), rel]);
    }
    for (const isa of isas) {
      const isaRel = isa.startsWith(repo + "/") ? isa.slice(repo.length + 1) : null;
      if (!isaRel) continue;
      opts.checked?.push({ repo, isa });
      const problems: string[] = [];
      const unknownIds: string[] = [];
      const changed = code.get(isa) ?? [];
      if (changed.length && !work.files.has(isaRel)) {
        const shown = changed.slice(0, 4).join(", ") + (changed.length > 4 ? `, …and ${changed.length - 4} more` : "");
        problems.push(`Code changed this turn but the ISA did not: ${shown}. Update the ISA with the relevant criteria and evidence.`);
      }
      const text = isaAfter(repo, isaRel, work, isa);
      if (changed.length) codeIsas.push({ repo, isa, text });
      if (work.files.has(isaRel)) {
        const open = unexplainedOpenCriteria(repo, isaRel, work, text);
        if (open.length) problems.push(`Criteria new this turn are still unticked with no reason given: ${open.join(", ")}. Tick each completed criterion with evidence or record why it remains open in Decisions.`);
        // The change record: only for code work, and only against a version of the ISA that existed before the turn.
        const before = changed.length && text ? isaBefore(repo, isaRel, work) : null;
        if (before !== null) {
          const rec = changeRecord(before, text);
          const entry = codeIsas.find((i) => i.isa === isa);
          if (entry) entry.selfInitiated = rec.selfInitiated;
          for (const gap of recordGaps(rec, { errataHolds: (id) => errataHolds(id, opts.errataDir) })) {
            // An id this machine's ledger lacks may be a teammate's on a shared ISA: named, never a block.
            if (gap.startsWith(UNKNOWN_ID_GAP)) unknownIds.push(`${gap} If it is a teammate's, nothing is owed; if it was mistyped, fix it.`);
            else problems.push(`${gap} (ISASystem.md § The change record)`);
          }
        }
      }
      const dir = dirname(isaRel) === "." ? "" : dirname(isaRel) + "/";
      const mine = work.commits.filter((c) => git(repo, ["show", "--name-only", "-z", "--format=", c]).out.split("\0").some((f) => f && f.startsWith(dir)));
      const left = unpushed(repo, mine);
      const unpublished = left.length && !pushHeld(repo)
        ? `${left.length} commit(s) this turn made are not pushed: ${left.slice(0, 3).map((c) => c.slice(0, 9)).join(", ")}`
        : undefined;
      const note = unknownIds.length ? unknownIds.join(" ") : undefined;
      if (problems.length || unpublished || note) owed.push({ repo, isa, problems, unpublished, note });
    }
  }
  // A complaint or ask Errata recorded for this turn belongs in the record of the change it led to.
  if (codeIsas.length && opts.session && typeof opts.openedMs === "number") {
    let uncited: { id: string; words: string }[] = [];
    try { uncited = sessionComplaints(opts.session, opts.openedMs, opts.errataDir).filter((c) => !codeIsas.some((i) => i.text.includes(c.id)) && !opts.citedSincePrompt?.(c.id)); } catch { /* an unreadable ledger owes nothing */ }
    if (uncited.length) {
      const shown = uncited.slice(0, 3).map((c) => `${c.id} ("${c.words}")`).join("; ") + (uncited.length > 3 ? `; …and ${uncited.length - 3} more` : "");
      const problem = `Errata recorded this turn's complaint or ask, and no ISA whose code changed cites it: ${shown}. Cite the id in the Decisions row of the change it led to, or in a row saying why it led to none here. (ISASystem.md § The change record)`;
      for (const i of codeIsas) {
        const o = owed.find((x) => x.isa === i.isa);
        if (o) o.problems.push(problem); else owed.push({ repo: i.repo, isa: i.isa, problems: [problem] });
      }
    }
    // A complaint from an earlier turn of this session, fixed now after a proposal and a "go", is the usual case and
    // is never charged as a block, since unrelated complaints sit in the same session. A row this turn that calls the
    // change self-initiated while such an entry stands uncited is named, so the reader can tell.
    const claimed = codeIsas.filter((i) => i.selfInitiated);
    if (claimed.length) {
      let earlier: { id: string; words: string }[] = [];
      try {
        const thisTurn = new Set(sessionComplaints(opts.session, opts.openedMs, opts.errataDir).map((c) => c.id));
        earlier = sessionComplaints(opts.session, 0, opts.errataDir).filter((c) => !thisTurn.has(c.id) && !codeIsas.some((i) => i.text.includes(c.id)));
      } catch { /* an unreadable ledger owes nothing */ }
      if (earlier.length) {
        const note = `a row this turn says self-initiated, and this session's Errata has uncited earlier asks: ${earlier.slice(-3).map((c) => `${c.id} ("${c.words}")`).join("; ")}. If one led to this change, cite it.`;
        for (const i of claimed) {
          const o = owed.find((x) => x.isa === i.isa);
          if (o) o.note = o.note ? `${o.note} ${note}` : note; else owed.push({ repo: i.repo, isa: i.isa, problems: [], note });
        }
      }
    }
  }
  return owed;
}

/**
 * The statusline's sync marks (LIFEOS/TOOLS/lib/IsaSync.ts), written from the verdict this Stop's gate run just reached,
 * never a second computation: each ISA the gate checked is "owed" when it was charged a problem, else "synced", and an
 * ISA not checked this run keeps its last verdict. Per repo this session worked in, the session's commits still
 * unpushed and files still uncommitted are counted; a count git cannot give is null, so the mark is never a false
 * green. Fails open: the gate's own verdict never depends on it.
 */
export type SyncSweep = { calls: ToolCall[]; owed: Owed[]; checked: { repo: string; isa: string }[] };

/** This session's commits not on the upstream and files not committed, or null for a count git could not give. */
function syncCounts(repo: string, commits: string[], files: string[]): Pick<SyncRepo, "ahead" | "dirty" | "commits" | "files"> {
  let ahead: number | null = null, kept = commits;
  if (git(repo, ["rev-parse", "--abbrev-ref", "@{u}"]).ok) {
    const list = git(repo, ["rev-list", "@{u}..HEAD"]);
    if (list.ok) { const on = new Set(list.out.split("\n").filter(Boolean)); kept = commits.filter((c) => on.has(c)); ahead = kept.length; }
  }
  let dirty: number | null = files.length ? null : 0, left = files;
  if (files.length) {
    const st = git(repo, ["status", "--porcelain", "-z", "--untracked-files=all", "--", ...files.map((f) => `:(literal)${f}`)]);
    if (st.ok) {
      const listed = new Set<string>();
      const parts = st.out.split("\0");
      for (let i = 0; i < parts.length; i++) {
        const e = parts[i]!;
        if (e.length < 4) continue;
        listed.add(e.slice(3));
        if (e[0] === "R" || e[0] === "C") i++; // a rename's source path follows it
      }
      left = files.filter((f) => listed.has(f));
      dirty = left.length;
    }
  }
  return { ahead, dirty, commits: kept, files: left };
}

export function recordSync(input: HookInput, sweep: SyncSweep, dir: string = syncDir(lifeosPath(""))): void {
  const path = syncPath(dir, typeof input.session_id === "string" ? input.session_id : "");
  if (!path) return;
  const prev = readSync(path);
  const byRepo = new Map<string, SyncRepo>((prev?.repos ?? []).map((r) => [r.repo, r]));
  // The same memo findOwed filled for this Stop: no second transcript scan and no second repo walk.
  const m = turnMemo(input, sweep.calls);
  let touched = false;
  if (m.turn) {
    for (const repo of m.turn.repos) {
      const work = m.work(repo);
      if (work.files.size === 0 && work.commits.length === 0) continue;
      touched = true;
      const old = byRepo.get(repo);
      const isas = new Map((old?.isas ?? []).map((v) => [v.isa, v.state]));
      for (const c of sweep.checked) {
        if (c.repo === repo) isas.set(c.isa, sweep.owed.some((o) => o.isa === c.isa && o.problems.length > 0) ? "owed" : "synced");
      }
      byRepo.set(repo, {
        repo, isas: [...isas].map(([isa, state]) => ({ isa, state })), ahead: null, dirty: null,
        commits: [...new Set([...(old?.commits ?? []), ...work.commits])],
        files: [...new Set([...(old?.files ?? []), ...work.files])],
      });
    }
  }
  if (byRepo.size === 0) return;
  const repos = [...byRepo.values()].map((r) => ({ repo: r.repo, isas: r.isas, ...syncCounts(r.repo, r.commits, r.files) }));
  // An unchanged record is not rewritten, so the line wakes only when something moved.
  if (!touched && prev && JSON.stringify(prev.repos) === JSON.stringify(repos)) return;
  writeSync(path, { at: new Date().toISOString(), repos });
}

export async function run(input: HookInput): Promise<object | null> {
  // A recovery pass is the same run (Stop feedback opens none), so its verdict feeds the sync marks; it never blocks.
  const recovering = (input as { stop_hook_active?: boolean }).stop_hook_active === true;
  // Credit an ISA write only within the run it answers. Reminders and nudges stay in the same run.
  // The Errata window is the prompt's: a complaint recorded at the prompt is owed by the run that changes code for it.
  const turn = transcriptToolCalls(input.transcript_path, "run");
  if (!turn.ok) return null;
  const path = input.transcript_path as string;
  let prompt: string[] | null = null;
  const citedSincePrompt = (id: string): boolean => {
    if (prompt === null) {
      const p = transcriptToolCalls(path, "prompt");
      const isas = new Set<string>();
      if (p.ok) for (const c of p.calls) if (c.ok && !c.sidechain && /(?:^|\/)ISA\.md$/.test(String(c.input.file_path ?? ""))) isas.add(String(c.input.file_path));
      prompt = [...isas].map((f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } });
    }
    return prompt.some((text) => text.includes(id));
  };
  const checked: SyncSweep["checked"] = [];
  const owed = findOwed(turn.calls, {
    session: typeof input.session_id === "string" ? input.session_id : undefined,
    openedMs: currentPrompt(path)?.ms ?? turn.openedMs, memo: input, citedSincePrompt, checked,
  });
  try { recordSync(input, { calls: turn.calls, owed, checked }); } catch { /* the statusline note fails open */ }
  if (recovering) return null;
  return gateOutcome(owed);
}

/** The Stop-hook result for what is owed: null when there is nothing to say, a notice when only unpublished
 * work or notes remain, a block when an ISA does not yet tell the truth. An owed entry with no problems, no
 * unpublished work and no note says nothing, so no empty "Unpublished work and notes" heading prints. */
export function gateOutcome(owed: Owed[]): object | null {
  if (owed.length === 0) return null;
  const status = owed.flatMap((o) => [...(o.unpublished ? [`  ${o.isa}: ${o.unpublished}`] : []), ...(o.note ? [`  ${o.isa}: ${o.note}`] : [])]).join("\n");
  const lines = owed.filter((o) => o.problems.length > 0)
    .map((o) => `  ${o.isa}\n${o.problems.map((p) => `    ${p}`).join("\n")}`);
  if (lines.length === 0) {
    if (!status) return null;
    const notice = `ISA CODE SYNC [IsaCodeSyncGate]. Unpublished work and notes\n${status}`;
    return { systemMessage: notice, reason: notice };
  }
  return {
    decision: "block",
    reason:
      `ISA CODE SYNC [IsaCodeSyncGate]. This turn did work in a project, but its ISA does not yet tell the truth about that work:\n${lines.join("\n")}\n` +
      `Update the ISA, then restate the outcome (ISASystem.md § Code sync; ISS).` +
      (status ? `\n\nUnpublished work and notes\n${status}` : ""),
  };
}

if (import.meta.main) {
  const { readHookInput } = await import("./lib/hook-io");
  const input = await readHookInput();
  const out = input ? await run(input) : null;
  if (out) console.log(JSON.stringify(out));
  process.exit(0);
}
