/**
 * The exact commits PR evidence is about. `fleet quality --checkout` judges the checkout's
 * HEAD against the tip of its base as SHAs, in a scratch clone of exactly that HEAD, so nothing uncommitted in the live
 * worktree reaches a gate; and it takes the builder's lineage only from a run whose patch, on that base, is that HEAD.
 */
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Exec } from "./quality";

export type Published = { head: string; baseSha: string; from: string; patch: Buffer; files: string[] };

function gitIn(dir: string, exec: Exec, env?: Record<string, string>) {
  return async (...args: string[]) => {
    const r = await exec(["git", "-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, ...(env && { env }) });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed in ${dir} (exit ${r.code}): ${r.err.trim().slice(-200)}`);
    return r.out;
  };
}

/**
 * The checkout's HEAD, the tip of `base` it is judged against (the clone's origin/<base> when it has one, else <base>),
 * where HEAD left that tip, and the diff and files between them. A stale origin/<base> is caught when the PR opens:
 * act compares the recorded tip with GitHub's.
 */
export async function publishedCommits(dir: string, base: string, exec: Exec): Promise<Published> {
  const git = gitIn(dir, exec);
  const head = (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
  let baseSha: string | null = null;
  for (const ref of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
    const r = await exec(["git", "-C", dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: dir });
    if (r.code === 0) { baseSha = r.out.trim(); break; }
  }
  if (!baseSha) throw new Error(`${base} is not a branch in ${dir}`);
  const from = (await git("merge-base", baseSha, head)).trim();
  const patch = Buffer.from(await git("diff", "--binary", "--no-renames", from, head));
  const files = (await git("diff", "--name-only", "--no-renames", "-z", from, head)).split("\0").filter(Boolean);
  return { head, baseSha, from, patch, files };
}

/**
 * A scratch clone of the checkout's repository with `head` checked out, detached: the gates read and run that commit
 * and nothing else. Installed dependencies are not in any commit, so the checkout's node_modules is linked in.
 */
export async function isolatedCheckout(dir: string, head: string, exec: Exec): Promise<{ work: string; remove: () => void }> {
  const common = resolve(dir, (await gitIn(dir, exec)("rev-parse", "--git-common-dir")).trim());
  const scratch = mkdtempSync(join(tmpdir(), "fleet-quality-checkout-"));
  const work = join(scratch, "work");
  try {
    await gitIn(scratch, exec)("clone", "--quiet", "--no-checkout", "--shared", "--", common, work);
    await gitIn(work, exec)("-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", head);
    if (existsSync(join(dir, "node_modules"))) symlinkSync(resolve(dir, "node_modules"), join(work, "node_modules"));
  } catch (error) { rmSync(scratch, { recursive: true, force: true }); throw error; }
  return { work, remove: () => rmSync(scratch, { recursive: true, force: true }) };
}

/**
 * Why the runs whose handed-back patches are `runPatches` did not build `head`, or null when they did: the patches applied
 * in order to `from` in a scratch index must give exactly `head`'s tree. More than one patch is a repair chain: each run
 * built on the commit of the one before it. `work` is a clone holding both commits; its index and working tree are not touched.
 */
export async function notBuiltBy(work: string, from: string, head: string, runPatches: Uint8Array[], exec: Exec): Promise<string | null> {
  const scratch = mkdtempSync(join(tmpdir(), "fleet-lineage-"));
  try {
    const patchFile = join(scratch, "run.patch");
    const git = gitIn(work, exec, { GIT_INDEX_FILE: join(scratch, "index") });
    await git("read-tree", from);
    for (const [i, runPatch] of runPatches.entries()) {
      if (!runPatch.length) continue;
      writeFileSync(patchFile, runPatch);
      try { await git("apply", "--cached", "--whitespace=nowarn", "--", patchFile); } catch { return `${runPatches.length > 1 ? `patch ${i + 1} of its ${runPatches.length}` : "its patch"} does not apply to ${from.slice(0, 12)}`; }
    }
    const built = (await git("write-tree")).trim(), wanted = (await git("rev-parse", `${head}^{tree}`)).trim();
    return built === wanted ? null : `its patch on ${from.slice(0, 12)} gives tree ${built.slice(0, 12)}, and ${head.slice(0, 12)} has tree ${wanted.slice(0, 12)}`;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/** The patch a run handed back, kept beside its report as `<agent>-run.patch` when it was collected. */
export const runPatchFor = (reportFile: string): string => reportFile.replace(/-result\.json$/, "-run.patch");
