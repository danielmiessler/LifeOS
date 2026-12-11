/**
 * Scratch folders for the drills (ISC-427).
 *
 * A drill makes a temporary copy of the record. If the process terminates before cleanup, the copy may remain.
 * `scratchDir` checks known temporary roots before creating another copy because scheduled and interactive processes
 * can use different roots. It removes copies whose owner process is gone and uses a staleness limit for older copies
 * without usable owner information.
 *
 * @version 1.2.0.0
 */
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";

export const SCRATCH_KINDS = ["drill", "restore", "offsite"] as const;
export type ScratchKind = (typeof SCRATCH_KINDS)[number];

/** Longer than any drill may run (the offsite restore step's timeout is 30 minutes), so a live drill is never swept. */
export const STALE_MS = 6 * 3_600_000;

/** A folder `mkdtemp` made for a drill: the prefix plus its six random characters, nothing else (test dirs never match). */
const LEFTOVER = new RegExp(`^statvs-(${SCRATCH_KINDS.join("|")})-[A-Za-z0-9]{6}$`);

/** Inside each scratch folder: the pid of the process that made it. */
export const OWNER_FILE = ".statvs-owner";

/** True only when the folder names its owner and that process no longer exists. No file, or an unreadable one, is not
 *  proof of death, so such a folder waits for STALE_MS. A reused pid only keeps a folder until STALE_MS: the safe side. */
export function ownerGone(dir: string): boolean {
  let pid: number;
  try { pid = Number(readFileSync(join(dir, OWNER_FILE), "utf8").trim()); } catch { return false; }
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Removes drill scratch folders from `root` that are older than STALE_MS or whose owner process is gone; returns how many
 *  it removed. Never throws. */
export function sweepScratch(root = tmpdir(), now = Date.now()): number {
  let removed = 0;
  let base: string;
  let names: string[];
  try { base = realpathSync(root); names = readdirSync(base); } catch { return 0; }
  for (const name of names) {
    if (!LEFTOVER.test(name)) continue;
    const p = join(base, name);
    try {
      const st = lstatSync(p);
      // A symlink is never followed: only a real folder sitting directly in the temp root is ours to remove.
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (now - st.mtimeMs < STALE_MS && !ownerGone(p)) continue;
      if (realpathSync(p) !== p) continue;
      rmSync(p, { recursive: true, force: true });
      removed++;
    } catch { /* another drill removed it first, or it is not ours to read: leave it */ }
  }
  return removed;
}

/** Every temp root a drill may have used: this process's, the shared /private/tmp, and the per-user macOS temp folder. */
export function scratchRoots(root = tmpdir()): string[] {
  const user = spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout?.trim();
  const real = new Set<string>();
  for (const r of [root, tmpdir(), "/private/tmp", ...(user ? [user] : [])]) {
    try { real.add(realpathSync(r)); } catch { /* a root that does not exist on this machine */ }
  }
  return [...real];
}

/** Makes a drill's scratch folder, after clearing the ones dead drills left behind in every temp root. With an explicit
 *  root (a test), only that root is swept. */
export function scratchDir(kind: ScratchKind, root?: string): string {
  invariant((SCRATCH_KINDS as readonly string[]).includes(kind), `unknown scratch kind ${kind}`);
  for (const r of root ? [root] : scratchRoots()) sweepScratch(r);
  root ??= tmpdir();
  const dir = mkdtempSync(join(root, `statvs-${kind}-`));
  invariant(LEFTOVER.test(dir.slice(dir.lastIndexOf("/") + 1)), `scratch folder ${dir} would never be swept`);
  writeFileSync(join(dir, OWNER_FILE), String(process.pid));
  return dir;
}
