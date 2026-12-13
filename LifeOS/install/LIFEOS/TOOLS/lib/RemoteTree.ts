/**
 * RemoteTree — read a git repo as it is published, not as one checkout happens to sit.
 *
 * A checkout on this Mac is the wrong evidence for what a repo publishes: a deploy from a clean
 * worktree leaves the primary checkout behind its remote, and a peer session may hold uncommitted
 * edits in it (update-site ISC-13, 2026-12-09). publishedTree() fetches and reads the remote's default
 * branch; a repo with no remote is read at its last commit; worktree mode reads the files on disk.
 * Every git failure throws: a read that cannot be made is never reported as an empty file.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type Tree = {
  /** "origin/main", "HEAD", a named ref, or "working tree" */
  from: string;
  commit: string | null;
  /** true when the remote was fetched this call, or none was needed (no remote, worktree, named ref) */
  fresh: boolean;
  note: string;
  has(rel: string): boolean;
  read(rel: string): string;
  /** ISO time of the last commit that touched rel, or null when none did */
  date(rel: string): string | null;
  /** every file path, relative to the repo root */
  files(): string[];
};

export class TreeReadError extends Error {}

function git(repo: string, args: string[], ms = 30000): string {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], { timeout: ms });
  if (r.exitCode !== 0) throw new TreeReadError("git " + args.join(" ") + " failed in " + repo + ": " + (r.stderr.toString().trim() || "exit " + r.exitCode + (r.signalCode ? " (" + r.signalCode + ")" : "")));
  return r.stdout.toString();
}
const tryGit = (repo: string, args: string[], ms = 30000): string | null => { try { return git(repo, args, ms); } catch { return null; } };

function walk(root: string, rel = "", out: string[] = []): string[] {
  for (const name of readdirSync(join(root, rel))) {
    if (name === ".git") continue;
    const r = rel ? rel + "/" + name : name;
    const st = statSync(join(root, r));
    if (st.isDirectory()) { if (name !== "node_modules") walk(root, r, out); } else out.push(r);
  }
  return out;
}

export function worktreeTree(repo: string): Tree {
  const isGit = tryGit(repo, ["rev-parse", "--git-dir"]) !== null;
  return {
    from: "working tree", commit: null, fresh: true, note: "",
    has: (rel) => existsSync(join(repo, rel)) && statSync(join(repo, rel)).isFile(),
    read: (rel) => readFileSync(join(repo, rel), "utf8"),
    date: (rel) => {
      if (isGit) { const s = git(repo, ["log", "-1", "--format=%cI", "--", rel]).trim(); if (s) return new Date(s).toISOString(); }
      return existsSync(join(repo, rel)) ? statSync(join(repo, rel)).mtime.toISOString() : null;
    },
    files: () => walk(repo),
  };
}

export function refTree(repo: string, ref: string, o: { fresh?: boolean; note?: string } = {}): Tree {
  const commit = git(repo, ["rev-parse", "--short", ref + "^{commit}"]).trim();
  const all = git(repo, ["ls-tree", "-r", "--name-only", "-z", ref], 60000).split("\0").filter(Boolean);
  const set = new Set(all);
  return {
    from: ref, commit, fresh: o.fresh ?? true, note: o.note ?? "",
    has: (rel) => set.has(rel),
    read: (rel) => git(repo, ["show", commit + ":" + rel]),
    date: (rel) => { const s = git(repo, ["log", "-1", "--format=%cI", commit, "--", rel]).trim(); return s ? new Date(s).toISOString() : null; },
    files: () => [...all],
  };
}

/**
 * The repo as published. Throws when the repo is not a git repo with a readable default ref.
 * A failed fetch does not throw: the tree comes back with fresh=false and a note, and the caller
 * decides whether a possibly stale remote ref is acceptable.
 */
export function publishedTree(repo: string, o: { ref?: string; fetch?: boolean; worktree?: boolean } = {}): Tree {
  if (o.worktree) return worktreeTree(repo);
  git(repo, ["rev-parse", "--git-dir"]);
  if (o.ref) return refTree(repo, o.ref);
  const remotes = git(repo, ["remote"]).split("\n").map((s) => s.trim());
  if (!remotes.includes("origin")) return refTree(repo, "HEAD", { note: "no remote: the last commit is read" });
  let fresh = true, note = "";
  if (o.fetch === false) { fresh = false; note = "not fetched: the remote as of the last fetch"; }
  else if (tryGit(repo, ["fetch", "-q", "origin"], 45000) === null) { fresh = false; note = "fetch failed: the remote as of the last fetch"; }
  const head = tryGit(repo, ["rev-parse", "--abbrev-ref", "origin/HEAD"])?.trim();
  const ref = [head, "origin/main", "origin/master"].find((r) => r && r !== "origin/HEAD" && tryGit(repo, ["rev-parse", "--verify", "-q", r + "^{commit}"]) !== null);
  if (!ref) throw new TreeReadError("origin has no default branch to read in " + repo + " (tried origin/HEAD, origin/main, origin/master)");
  return refTree(repo, ref, { fresh, note });
}
