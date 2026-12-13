/**
 * TreeWalk: the in-process directory walk LifeOS tools use in place of spawning find (machine-overload ISA ISC-12).
 *
 * It keeps find's default semantics, so a caller that switches from "find <root> … -print" gets the same file set:
 *   - symlinks are never followed (find -P), and a symlink is neither a file nor a directory for "type";
 *   - hidden entries are walked and printed, and no .gitignore is read;
 *   - the root itself is tested like any entry (depth 0), and a pruned entry is neither printed nor entered;
 *   - "names" and "path" are fnmatch globs without FNM_PATHNAME or FNM_PERIOD, so "*" crosses "/" in "path"
 *     and matches a leading dot, exactly as -name and -path do.
 * Entries are visited depth first, each directory's entries in byte order, so the output is deterministic.
 * A directory that cannot be read is a failure the caller must surface (find exits nonzero for it); a directory
 * that vanished between its parent's listing and its own read is gone, not unscanned, and is not a failure.
 */
import { lstatSync, readdirSync, type Dirent, type Stats } from "node:fs";
import { basename } from "node:path";

export type EntryType = "f" | "d";

export interface WalkSpec {
  /** find -type: "f" a regular file, "d" a directory. Unset prints every entry type, symlinks included. */
  type?: EntryType;
  /** find -name globs on the entry's base name; an entry matches when any one does (-name a -o -name b). */
  names?: readonly string[];
  /** find ! -name globs: an entry whose base name matches any of these is not printed (it is still entered). */
  notNames?: readonly string[];
  /** find -path glob on the whole printed path. */
  path?: string;
  /** find -maxdepth: the root is depth 0. */
  maxDepth?: number;
  /** find ( … ) -prune: an entry this returns true for is neither printed nor entered. */
  prune?: (path: string, name: string) => boolean;
  /** Epoch ms. Past it the walk stops before the next directory and reports timedOut. */
  deadline?: number;
}

export interface WalkFailure { path: string; code: string; message: string }

export interface WalkResult {
  paths: string[];
  /** Directories that could not be read, and a root that could not be stat'ed; empty means coverage is complete. */
  failures: WalkFailure[];
  timedOut: boolean;
}

/** The filesystem calls the walk makes; tests inject failures through it. */
export interface WalkIo {
  lstat(path: string): Stats;
  readdir(path: string): Dirent[];
}

const nodeIo: WalkIo = {
  lstat: (p) => lstatSync(p),
  readdir: (p) => readdirSync(p, { withFileTypes: true }),
};

/** An fnmatch(3) glob with no flags as an anchored RegExp: "*" any run ("/" and leading dots included), "?" one character, "[…]" a class. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") re += "[\\s\\S]*";
    else if (c === "?") re += "[\\s\\S]";
    else if (c === "[" && glob.indexOf("]", i + 2) > 0) {
      const end = glob.indexOf("]", i + 2);
      const body = glob.slice(i + 1, end);
      re += "[" + (body.startsWith("!") ? "^" + body.slice(1) : body).replace(/\\/g, "\\\\") + "]";
      i = end;
    } else if (c === "\\" && i + 1 < glob.length) re += escapeRe(glob[++i]!);
    else re += escapeRe(c);
  }
  return new RegExp("^" + re + "$");
}

function escapeRe(c: string): string {
  return /[.*+?^$(){}|[\]\\/]/.test(c) ? "\\" + c : c;
}

function failure(path: string, e: unknown): WalkFailure {
  const err = e as NodeJS.ErrnoException;
  return { path, code: err?.code ?? "UNKNOWN", message: String(err?.message ?? e) };
}

function exists(path: string, io: WalkIo): boolean {
  try { io.lstat(path); return true; } catch { return false; }
}

interface Kind { file: boolean; dir: boolean }

/** The entry's own type (never its symlink target); null when it vanished before an unknown type could be read. */
function kindOf(entry: Dirent, path: string, io: WalkIo): Kind | null {
  if (entry.isFile() || entry.isDirectory() || entry.isSymbolicLink() || entry.isFIFO() || entry.isSocket()
    || entry.isBlockDevice() || entry.isCharacterDevice()) return { file: entry.isFile(), dir: entry.isDirectory() };
  try { const st = io.lstat(path); return { file: st.isFile(), dir: st.isDirectory() }; } catch { return null; }
}

/** Walk root with find's default semantics (see the file header). */
export function treeWalk(root: string, spec: WalkSpec = {}, io: WalkIo = nodeIo): WalkResult {
  const names = spec.names?.map(globToRegExp);
  const notNames = spec.notNames?.map(globToRegExp);
  const pathRe = spec.path === undefined ? undefined : globToRegExp(spec.path);
  const maxDepth = spec.maxDepth ?? Infinity;
  const paths: string[] = [];
  const failures: WalkFailure[] = [];
  let timedOut = false;

  const matches = (path: string, name: string, kind: Kind): boolean => {
    if (spec.type === "f" && !kind.file) return false;
    if (spec.type === "d" && !kind.dir) return false;
    if (names && !names.some((r) => r.test(name))) return false;
    if (notNames && notNames.some((r) => r.test(name))) return false;
    if (pathRe && !pathRe.test(path)) return false;
    return true;
  };

  // dir sits at depth; its entries sit at depth + 1 and a directory among them is entered while depth + 1 < maxDepth.
  const enter = (dir: string, depth: number): void => {
    if (spec.deadline !== undefined && Date.now() > spec.deadline) { timedOut = true; return; }
    let entries: Dirent[];
    try { entries = io.readdir(dir); } catch (e) {
      const f = failure(dir, e);
      // Listed by its parent a moment ago and gone now: deleted mid-walk, nothing is left to scan.
      if (f.code === "ENOENT" && !exists(dir, io)) return;
      failures.push(f);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const prefix = dir.endsWith("/") ? dir : dir + "/";
    for (const entry of entries) {
      if (timedOut) return;
      const path = prefix + entry.name;
      if (spec.prune?.(path, entry.name)) continue;
      const kind = kindOf(entry, path, io);
      if (kind === null) continue;
      if (matches(path, entry.name, kind)) paths.push(path);
      if (kind.dir && depth + 1 < maxDepth) enter(path, depth + 1);
    }
  };

  let rootStat: Stats;
  try { rootStat = io.lstat(root); } catch (e) {
    failures.push(failure(root, e));
    return { paths, failures, timedOut };
  }
  const rootName = basename(root) || root;
  if (spec.prune?.(root, rootName)) return { paths, failures, timedOut };
  const rootKind: Kind = { file: rootStat.isFile(), dir: rootStat.isDirectory() };
  if (matches(root, rootName, rootKind)) paths.push(root);
  if (rootKind.dir && maxDepth > 0) enter(root, 0);
  return { paths, failures, timedOut };
}
