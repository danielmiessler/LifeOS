/**
 * A built change is never opened on a stale base. Before a PR opens, the commit's base is compared with the remote
 * default branch. When the default branch has moved on by more than one merge, the same handed-back patches are applied
 * to its current tip in a fresh checkout, exactly as the quality gates replay them to prove the builder, and the unit's
 * checkout moves to that commit so the gates judge it again. A patch that no longer applies names the files it conflicts in.
 * An open PR is never rebased: its base branch is merged into it instead.
 */
import { existsSync, statSync } from "node:fs";
import type { Runner } from "./act";

export type Lag = { branch: string; tip: string; base: string; head: string; behind: number };
export type Rebase = { kind: "rebased"; head: string } | { kind: "conflict"; files: string[] } | { kind: "landed" };

/** Commits on the default branch's first-parent line, one per merge, that a base may trail before it is rebuilt. */
export const STALE_AFTER = 1;
/** Quality runs in a row whose verdict a moving default branch may discard before the unit escalates. */
export const BASE_MOVES = 3;

const glob = (path: string) => path.replace(/[\\*?[\]]/g, "\\$&");

/**
 * How far the commit at HEAD of `worktree` trails `origin`'s default branch, fetched now. Null when `baseBranch` is not
 * the default branch, as for a change stacked on another PR.
 */
export async function baseLag(runner: Runner, o: { repo: string; clone: string; worktree: string; baseBranch: string }): Promise<Lag | null> {
  const git = (dir: string, ...args: string[]) => runner("git", ["-C", dir, ...args]);
  const branch = (await runner("gh", ["api", `repos/${o.repo}`, "--jq", ".default_branch"])).trim();
  if (!branch || branch !== o.baseBranch) return null;
  await git(o.clone, "fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  const tip = (await git(o.clone, "rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`)).trim();
  const head = (await git(o.worktree, "rev-parse", "--verify", "HEAD^{commit}")).trim();
  const base = (await git(o.worktree, "merge-base", tip, head)).trim();
  const behind = Number((await git(o.worktree, "rev-list", "--count", "--first-parent", `${base}..${tip}`)).trim());
  return { branch, tip, base, head, behind };
}

/**
 * The change at `lag.head` rebuilt on `lag.tip` in a fresh checkout at `scratch`, which is removed before this returns.
 * `patches`: the handed-back patches that built it, oldest first. Once rebuilt, `worktree` is moved to the new commit.
 */
export async function rebaseOnto(runner: Runner, lag: Lag, o: { clone: string; worktree: string; patches: string[]; scratch: string }): Promise<Rebase> {
  const { clone, worktree, scratch } = o;
  const git = (dir: string, ...args: string[]) => runner("git", ["-C", dir, ...args]);
  const patches = o.patches.filter(p => existsSync(p) && statSync(p).size > 0);
  const apply = (patch: string, ...only: string[]) => git(scratch, "apply", "--cached", "--whitespace=nowarn", ...only, "--", patch);
  if (existsSync(scratch)) await git(clone, "worktree", "remove", "--force", scratch);
  await git(clone, "worktree", "add", "--quiet", "--detach", scratch, lag.tip);
  try {
    try {
      for (const patch of patches) await apply(patch);
    } catch {
      // Each changed file on its own, so the conflict names exactly the files the default branch moved under the change.
      const changed = (await git(worktree, "diff", "--name-only", "--no-renames", "-z", lag.base, lag.head)).split("\0").filter(Boolean);
      const files: string[] = [];
      for (const file of changed) {
        await git(scratch, "read-tree", lag.tip);
        try { for (const patch of patches) await apply(patch, `--include=${glob(file)}`); } catch { files.push(file); }
      }
      return { kind: "conflict", files: files.length ? files : changed };
    }
    try { await git(scratch, "diff", "--cached", "--quiet", lag.tip); } catch {
      const message = (await git(worktree, "log", "-1", "--format=%B", lag.head)).trim();
      await git(scratch, "-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "--quiet", "-m", message);
      const head = (await git(scratch, "rev-parse", "HEAD")).trim();
      await git(worktree, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", "--detach", head);
      return { kind: "rebased", head };
    }
    return { kind: "landed" };
  } finally {
    await git(clone, "worktree", "remove", "--force", scratch);
  }
}

/**
 * `patches` applied in order to `tip` as one commit, made in a fresh checkout at `scratch` that is removed before this
 * returns: the commit, or why the code cannot be carried onto `tip`.
 */
export async function carryOnto(runner: Runner, o: { clone: string; tip: string; patches: string[]; scratch: string; message: string }): Promise<{ commit: string; files: string[] } | { why: string }> {
  const { clone, tip, scratch } = o;
  const git = (dir: string, ...args: string[]) => runner("git", ["-C", dir, ...args]);
  if (existsSync(scratch)) await git(clone, "worktree", "remove", "--force", scratch);
  await git(clone, "worktree", "add", "--quiet", "--detach", scratch, tip);
  try {
    try {
      for (const patch of o.patches) await git(scratch, "apply", "--cached", "--whitespace=nowarn", "--", patch);
    } catch { return { why: `it no longer applies to ${tip.slice(0, 12)}` }; }
    const files = (await git(scratch, "diff", "--cached", "--name-only", "--no-renames", "-z", tip)).split("\0").filter(Boolean);
    if (!files.length) return { why: `${tip.slice(0, 12)} already has it` };
    await git(scratch, "-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "--quiet", "-m", o.message);
    return { commit: (await git(scratch, "rev-parse", "HEAD")).trim(), files };
  } finally {
    await git(clone, "worktree", "remove", "--force", scratch);
  }
}

/**
 * `tip` merged into `head` in a fresh checkout at `scratch`, which is removed before this returns: a merge commit whose
 * first parent is `head`. A file the merge conflicts in is committed with its conflict markers for a repair to resolve,
 * and named in `files`. Null when `head` already holds `tip`.
 */
export async function mergeInto(runner: Runner, o: { clone: string; head: string; tip: string; scratch: string; message: string }): Promise<{ commit: string; files: string[] } | null> {
  const { clone, head, tip, scratch } = o;
  const git = (dir: string, ...args: string[]) => runner("git", ["-C", dir, ...args]);
  if ((await git(clone, "merge-base", tip, head)).trim() === tip) return null;
  if (existsSync(scratch)) await git(clone, "worktree", "remove", "--force", scratch);
  await git(clone, "worktree", "add", "--quiet", "--detach", scratch, head);
  try {
    let files: string[] = [];
    try {
      await git(scratch, "-c", "core.hooksPath=/dev/null", "merge", "--quiet", "--no-ff", "--no-commit", tip);
    } catch (error) {
      files = [...new Set((await git(scratch, "diff", "--name-only", "--diff-filter=U", "-z")).split("\0").filter(Boolean))];
      if (!files.length) throw error;
    }
    await git(scratch, "add", "-A");
    const tree = (await git(scratch, "write-tree")).trim();
    const commit = (await git(scratch, "commit-tree", tree, "-p", head, "-p", tip, "-m", o.message)).trim();
    return { commit, files };
  } finally {
    await git(clone, "worktree", "remove", "--force", scratch);
  }
}
