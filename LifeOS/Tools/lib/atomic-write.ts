// Vendored copy of LIFEOS/PULSE/lib/atomic-write.ts. The install skill's Tools
// run PRE-install from the download directory, where no ../../../LIFEOS exists
// yet — every import must stay inside the skill (ImportCaseGate enforces this).
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, futimesSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/** Resolve the selected root once, then check every descendant without following links. */
export function unlinkedPath(root: string, target: string, createParents = false): string {
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error(`path leaves ${root}: ${target}`);
  let path = realpathSync(root);
  const parts = rel ? rel.split(sep) : [];
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new Error(`refusing symlink: ${path}`);
    if (i === parts.length - 1) continue;
    if (st && !st.isDirectory()) throw new Error(`not a directory: ${path}`);
    if (!st && createParents) mkdirSync(path, { mode: 0o700 });
  }
  return path;
}

export function privateDirectory(root: string, target: string): string {
  const path = unlinkedPath(root, target, true);
  let st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) {
    mkdirSync(path, { mode: 0o700 });
    st = lstatSync(path);
  }
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && (st.uid !== uid || (st.mode & 0o077) !== 0))) {
    throw new Error(`expected an owner-only directory: ${path}`);
  }
  return path;
}

/**
 * Write to a uniquely-named sibling temp file, then rename it over the target.
 *
 * `renameSync` within a filesystem is atomic, so a reader either sees the whole
 * previous file or the whole new one — never a truncated prefix. This matters
 * for any file whose loss breaks the next launch (settings.json et al): a
 * truncate-then-write leaves invalid JSON behind if the process is killed
 * mid-write (SessionStart hook timeouts kill the process group) or the disk
 * fills. Here both of those fail on the temp file and the target is untouched.
 *
 * On failure the temp file is removed, so a failed write leaves nothing behind.
 * A hard kill can still strand a temp file, but the name (`<target>.tmp.<uuid>`)
 * never matches the target's extension, so it can't be read back as real config.
 *
 * public PR #1643, @elhoim
 */
function atomicWrite(filePath: string, content: string | Uint8Array, mode?: number, times?: { atime: Date; mtime: Date }): void {
  // Bun on Windows can throw EEXIST when the parent already exists, including ".".
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const target = unlinkedPath(dir, filePath);
  // GHSA-mqwg-v87w-pggm (@elhoim): preserve existing permissions unless mode is explicit.
  const existing = lstatSync(target, { throwIfNoEntry: false });
  const effective = mode ?? (existing ? existing.mode & 0o7777 : undefined);
  const tmp = `${target}.tmp.${randomUUID()}`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, effective ?? 0o666);
  try {
    try {
      writeFileSync(fd, content);
      if (effective !== undefined) fchmodSync(fd, effective);
      if (times) futimesSync(fd, times.atime, times.mtime);
    } finally {
      closeSync(fd);
    }
    if (unlinkedPath(dir, filePath) !== target) throw new Error(`write directory changed: ${dir}`);
    renameSync(tmp, target);
  } catch (error) {
    // Best-effort cleanup — the original write failure is what the caller needs.
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }
}

export function atomicWriteJSON(filePath: string, data: unknown, mode?: number): void {
  atomicWrite(filePath, JSON.stringify(data, null, 2) + "\n", mode);
}

export function atomicWriteText(filePath: string, content: string, mode?: number): void {
  atomicWrite(filePath, content, mode);
}

export function atomicWriteBytes(filePath: string, content: Uint8Array, mode?: number, times?: { atime: Date; mtime: Date }): void {
  atomicWrite(filePath, content, mode, times);
}
