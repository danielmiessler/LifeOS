/**
 * portable-path.ts — path tests and keys that hold on Windows as well as POSIX.
 *
 *   isWithin(child, root)          `child` is `root` or below it: a path test, not a string test.
 *   rootRelativeKey(root, abs)     "LIFEOS/USER/x.md", the "/"-separated key ledgers and logs store.
 *   canonicalPath(s)               the one spelling two Windows paths are compared in; null when there is none.
 *   canonicalOnDisk(s)             canonicalPath with 8.3 short names expanded from the disk (Windows).
 *   isGuardedBy(child, root)       the deny-side test: inside, or a spelling that cannot be canonicalized.
 *   hasPosixModes()                whether stat mode bits mean anything on this platform.
 *
 * The idioms these replace (`p.startsWith(root + "/")`, `abs.replace(ROOT + "/", "")`,
 * `abs.split("/").pop()`, `(stat.mode & 0o777) === 0o600`) are silently wrong on Windows, where
 * paths use "\", compare case-insensitively and report no POSIX permission bits. Every helper
 * takes the path implementation as its last argument, so a test on macOS or Linux can pass
 * `path.win32` and exercise the Windows behaviour without a Windows machine.
 *
 * Windows spells one file many ways: `\\?\C:\x`, `\\.\C:\x`, `\??\C:\x`, `\\?\UNC\srv\share\x`,
 * `C:/x`, `c:\X`, `C:\x.` (Win32 drops trailing dots and spaces), `C:\x::$DATA` (the default stream),
 * `C:\PROGRA~1\x` (an 8.3 short name). canonicalPath folds every lexical spelling to one; a spelling
 * whose meaning is not certain (a device or volume path, `..` or a trailing dot under `\\?\`, where
 * Win32 does no normalization, a stream on a directory component) has no canonical form: null.
 * isWithin, the allow-side confinement test, is false for such a path; isGuardedBy, the deny-side
 * test, is true for it: both refuse what they cannot prove (public PR #2575, @JuckZ; issues #2567, #2568).
 * On POSIX canonicalPath is the normalized path and every test is exactly what it was.
 *
 * Never looser than the string test it replaces: an empty child or root is inside nothing, and
 * `..` is folded before the prefix test, so `<root>/x/../../evil` is outside. isWithin is lexical:
 * a guard that decides a write resolves symlinks first (Boundary.confinedPath does).
 *
 * Ported from public PR #2572 (@JuckZ), with the empty-root and `..` refusals of #2573.
 * @version 1.1.0.0
 */

import { existsSync, realpathSync } from "node:fs";
import path, { type PlatformPath } from "node:path";

/** The running platform's path module; tests pass `path.win32` or `path.posix` instead. */
export const nativePath: PlatformPath = path;

const isWin = (p: PlatformPath): boolean => p.sep === "\\";

/** Normalized (native separators, `.`/`..` folded) with trailing separators trimmed; a bare root keeps its own. */
function trimmed(s: string, p: PlatformPath): string {
  let n = p.normalize(s);
  const root = p.parse(n).root;
  while (n.length > root.length && n.endsWith(p.sep)) n = n.slice(0, -1);
  return n;
}

/** `\\?\`, `\??\` (the rest goes to the filesystem as written) and `\\.\` (the rest is normalized). */
const DEVICE_PREFIX = /^(?:\\\\[?.]\\|\\\?\?\\)/;
/** After a device prefix, only a drive (`C:\`) or a share (`\\srv\share`) names a file location. */
const LOCATION_ROOT = /^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\?)$/;

/**
 * The Windows spelling every other spelling of the same location folds to, case kept; null when the
 * meaning of the spelling is not certain. Device prefixes come off (`\\?\UNC\srv\share` becomes
 * `\\srv\share`), "/" becomes "\", `.`/`..` fold, a stream suffix comes off the last component
 * (`x::$DATA` is `x` itself, `x:s` lives in `x`), and the last component loses the trailing dots and
 * spaces Win32 drops. Null for a volume, device or pipe path; for `.`, `..` or an empty component
 * after any device prefix; for a trailing dot or space under `\\?\` or `\??\`, which reach the
 * filesystem as a literal name; for a trailing dot or space or a stream on a directory component;
 * and for a component of only dots and spaces.
 */
function windowsCanonical(s: string, p: PlatformPath): string | null {
  let rest = s.replace(/\//g, "\\");
  let verbatim = false;
  const prefix = DEVICE_PREFIX.exec(rest)?.[0];
  if (prefix) {
    verbatim = prefix !== "\\\\.\\";
    rest = rest.slice(prefix.length);
    if (/^UNC\\/i.test(rest)) rest = "\\" + rest.slice(3);
    const root = p.parse(rest).root;
    if (!LOCATION_ROOT.test(root)) return null;
    // `\\?\` hands `.` and `..` to the filesystem as names, and how far `..` climbs under `\\.\`
    // (past the drive, onto another device?) is not ours to guess: neither has a canonical form.
    const literal = rest.slice(root.length).split("\\");
    const isStep = (c: string, i: number): boolean => c === "." || c === ".." || (c === "" && i < literal.length - 1);
    if (literal.some(isStep)) return null;
  }
  const n = trimmed(rest, p);
  const root = p.parse(n).root;
  const parts = n.slice(root.length).split("\\").filter((c) => c !== "");
  for (let i = 0; i < parts.length; i++) {
    let c = parts[i];
    if (c === "." || c === "..") continue; // only a relative path keeps these after normalize
    const last = i === parts.length - 1;
    const colon = c.indexOf(":");
    if (colon >= 0) {
      if (!last) return null;
      c = c.slice(0, colon);
    }
    const bare = c.replace(/[. ]+$/, "");
    if (bare !== c && (verbatim || !last)) return null;
    if (bare === "") return null;
    parts[i] = bare;
  }
  return root + parts.join("\\");
}

/**
 * The one spelling a path is compared in: on Windows the canonical spelling above (null when there
 * is none), on POSIX the normalized path with trailing separators trimmed, exactly as before.
 */
export function canonicalPath(s: string, p: PlatformPath = nativePath): string | null {
  return isWin(p) ? windowsCanonical(s, p) : trimmed(s, p);
}

/** The form two paths are compared in: canonical, and case-folded on Windows (NTFS is case-insensitive). */
function comparable(s: string, p: PlatformPath): string | null {
  const n = canonicalPath(s, p);
  return n !== null && isWin(p) ? n.toLowerCase() : n;
}

/**
 * True when `child` is `root` itself or a descendant. Separators, trailing separators, device
 * prefixes and (on Windows) case do not matter, and `/a/bc` is not inside `/a/b`. An empty child or
 * root is inside nothing; `..` is folded first, so a path that climbs out of `root` is outside it.
 * A Windows spelling with no canonical form is inside nothing: this is the allow-side test.
 */
export function isWithin(child: string, root: string, p: PlatformPath = nativePath): boolean {
  if (typeof child !== "string" || typeof root !== "string" || child === "" || root === "") return false;
  const c = comparable(child, p);
  const r = comparable(root, p);
  if (c === null || r === null) return false;
  if (c === r) return true;
  return c.startsWith(r.endsWith(p.sep) ? r : r + p.sep);
}

/**
 * `abs` relative to `root` as a "/"-separated key ("LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md"),
 * the same string on every platform; "" for the root itself; null when `abs` is outside `root`.
 * Ledgers key rows by this, so a Windows key must match the one a Mac wrote for the same file.
 */
export function rootRelativeKey(root: string, abs: string, p: PlatformPath = nativePath): string | null {
  if (!isWithin(abs, root, p)) return null;
  const r = canonicalPath(root, p);
  const a = canonicalPath(abs, p);
  if (r === null || a === null) return null; // isWithin already refused both; this narrows the type
  let rest = a.slice(r.length);
  while (rest.startsWith(p.sep)) rest = rest.slice(1);
  return rest.split(p.sep).join("/");
}

/** What canonicalOnDisk asks of the filesystem; tests pass a fake. */
export interface DiskProbe {
  exists: (p: string) => boolean;
  /** The long, final path of an existing location (realpathSync.native: GetFinalPathNameByHandle on Windows). */
  realpathNative: (p: string) => string;
}

export const nativeDisk: DiskProbe = {
  exists: (p) => existsSync(p),
  realpathNative: (p) => realpathSync.native(p),
};

/**
 * canonicalPath with the disk's answer for the part of the path that exists: on Windows the deepest
 * existing ancestor goes through realpathSync.native, which expands 8.3 short names
 * (`C:\PROGRA~1` → `C:\Program Files`) and links, and the missing rest is rejoined below it. A
 * component that does not exist cannot be a short name for anything, so it stays as written. Null
 * when there is no canonical spelling or the existing part cannot be read. Elsewhere, and for a
 * relative path, it is canonicalPath untouched.
 */
export function canonicalOnDisk(s: string, p: PlatformPath = nativePath, disk: DiskProbe = nativeDisk): string | null {
  const c = canonicalPath(s, p);
  if (c === null || !isWin(p) || !p.isAbsolute(c)) return c;
  const tail: string[] = [];
  let cur = c;
  while (!disk.exists(cur)) {
    const parent = p.dirname(cur);
    if (parent === cur) return c; // nothing on this path exists, so nothing on it is a short name
    tail.unshift(p.basename(cur));
    cur = parent;
  }
  let real: string;
  try { real = disk.realpathNative(cur); } catch { return null; }
  return canonicalPath(tail.length > 0 ? p.join(real, ...tail) : real, p);
}

/**
 * The deny-side containment test: may a write to `child` land inside `root`? True when it is inside
 * as written or with short names expanded from the disk, and true when `child` or `root` has no
 * canonical spelling: such a path is guarded, never waved through. An empty child or root is still
 * inside nothing. On POSIX it is isWithin exactly.
 */
export function isGuardedBy(child: string, root: string, p: PlatformPath = nativePath, disk: DiskProbe = nativeDisk): boolean {
  if (!isWin(p)) return isWithin(child, root, p);
  if (typeof child !== "string" || typeof root !== "string" || child === "" || root === "") return false;
  const lc = canonicalPath(child, p);
  const lr = canonicalPath(root, p);
  const dc = canonicalOnDisk(child, p, disk);
  const dr = canonicalOnDisk(root, p, disk);
  if (lc === null || lr === null || dc === null || dr === null) return true;
  return [lc, dc].some((c) => isWithin(c, lr, p) || isWithin(c, dr, p));
}

/**
 * Whether stat mode bits are meaningful here. Windows reports 0o666 for every file and directory
 * whatever chmod asked, and access is governed by the user profile's ACL instead, so an assertion
 * such as `(stat.mode & 0o777) === 0o600` can only fail there. Gate such assertions on this; macOS
 * and Linux keep every one of them.
 */
export function hasPosixModes(platform: string = process.platform): boolean {
  return platform !== "win32";
}
