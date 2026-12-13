/**
 * TreeWalkScan: finds tracked code that walks a tree by spawning find or grep -r (machine-overload ISA ISC-12).
 * A recursive grep or a find over a tree reads every file and directory under it in a separate process; on a loaded
 * Mac that is minutes of CPU. Code walks a tree with rg (contents), fd or rg --files (names), Bun.Glob, or the
 * in-process walk in lib/TreeWalk.ts. IntegrityCheck's tree-walk check runs this over git ls-files.
 *
 * What counts as running one, by form:
 *   argv   ["find", dir, "-name", …] or execFile("find", …), and ["grep", "-r…", …], in any code file;
 *   shell  "find <dir> -<predicate> …" or "grep … -r …" as a command word in a shell script, or inside a
 *          template literal (the way TypeScript hands a command line to a shell, ssh or Bun's $).
 * A find limited to -maxdepth 0 or 1 lists one directory and is not a tree walk. Comment lines are skipped.
 * Strings a test feeds to a command guard are data, not walks, and are not matched by either form; the few that
 * look like an executed walk sit in TREE_WALK_ALLOWLIST with the reason, as do walks that must stay find.
 *
 * TREE_WALK_ALLOWLIST is the shipped list below plus the install's own reviewed exceptions, for files only this install
 * has (its tests, its own skills): a JSON array of { file, contains, reason } at USER/CONFIG/tree-walk-allow.json in the
 * tree this file belongs to. The list describes that tree's tracked files, so it is read from beside this code, never
 * from a relocated profile. Absent means none; a malformed file throws, so /ic never runs on a half-read list.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface TreeWalkHit { file: string; line: number; text: string; kind: "find" | "grep -r" }

export interface AllowEntry { file: string; contains: string; reason: string }

/** Reviewed exceptions that ship: each names the file, a substring of the line, and why find or grep -r must stay. */
const SHIPPED_ALLOWLIST: readonly AllowEntry[] = [
  // Walks that run on another machine, where this Mac's CPU is not spent and fd is not installed.
  { file: "LIFEOS/FLEET/lib/manifest.ts", contains: 'b=$(find "$d" -type f -name ${t.bin}', reason: "runs on a fleet host inside one freshly unpacked tool archive while the kit is being installed; the kit has no fd" },
  { file: "LIFEOS/FLEET/lib/worker.ts", contains: "-type f -o -type l", reason: "runs on the fleet host over its own job work dir; the fleet kit (manifest.ts) installs rg but not fd, and rg --files lists no symlinks" },
  { file: "LIFEOS/FLEET/lib/worker.ts", contains: 'find . -type f -cnewer "$d/stamp" -print0', reason: "runs on the fleet host; -cnewer against the job's stamp file has no fd equivalent (fd --changed-after takes a time, not a file's ctime)" },
  { file: "LIFEOS/FLEET/lib/worker.ts", contains: 'find . -type l -print0', reason: "runs on the fleet host over its own job work dir; the fleet kit (manifest.ts) installs rg but not fd, and rg --files lists no symlinks" },
];

/** Where the install's own reviewed exceptions live, relative to this file's LIFEOS folder. */
export const LOCAL_ALLOWLIST_PATH = join(import.meta.dir, "..", "..", "USER", "CONFIG", "tree-walk-allow.json");

/** The install's own reviewed exceptions from a JSON array of { file, contains, reason }. Absent: none. Malformed: throws. */
export function readLocalAllowlist(path: string): AllowEntry[] {
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw new Error(`${path}: not JSON (${(e as Error).message})`); }
  if (!Array.isArray(parsed)) throw new Error(`${path}: must be a JSON array of { file, contains, reason }`);
  return parsed.map((e: unknown, i) => {
    const o = (e ?? {}) as Record<string, unknown>;
    const ok = (k: string) => typeof o[k] === "string" && (o[k] as string).trim() !== "";
    if (!ok("file") || !ok("contains") || !ok("reason")) throw new Error(`${path}[${i}]: each entry needs a non-empty string file, contains and reason`);
    return { file: o.file as string, contains: o.contains as string, reason: o.reason as string };
  });
}

/** Every reviewed exception: the shipped ones, then the install's own. */
export const TREE_WALK_ALLOWLIST: readonly AllowEntry[] = [...SHIPPED_ALLOWLIST, ...readLocalAllowlist(LOCAL_ALLOWLIST_PATH)];

export const FIX = "walk with rg (contents: rg -l, --hidden --no-ignore where grep -r read everything), fd or rg --files (names), Bun.Glob, or lib/TreeWalk.ts treeWalk (find semantics, in process)";

export const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|bash|zsh)$/;
const SHELL_FILE = /\.(sh|bash|zsh)$/;

const Q = "[\"'\x60]";
const FIND_PREDICATE = "-(?:name|iname|type|path|ipath|wholename|iwholename|regex|iregex|newer|cnewer|anewer|mtime|mmin|ctime|cmin|atime|amin|size|perm|user|group|empty|prune|print0?|printf|exec|execdir|ok|delete|depth|mindepth|maxdepth|follow|xdev|links|inum|samefile|not|fstype|ls)";
const ARGV_FIND = new RegExp(Q + "find" + Q + "\\s*,[^\\n]*" + Q + FIND_PREDICATE + Q);
const CALL_FIND = new RegExp("\\b(?:execFile|execFileSync|spawn|spawnSync|execa)\\(\\s*" + Q + "find" + Q);
const RECURSIVE_FLAG = "(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--dereference-recursive)";
const ARGV_GREP = new RegExp(Q + "grep" + Q + "\\s*,[^\\]\\n]*" + Q + RECURSIVE_FLAG + Q);
// A command word: line start, after a shell separator, a quote, a backtick or "$(".
const CMD = "(?:^|[;&|({\\s\"'\x60]|\\$\\()";
const SHELL_FIND = new RegExp(CMD + "find\\s+(?:-[LHP]\\s+)*(?:\"[^\"]*\"|'[^']*'|\\$\\{[^}]*\\}|\\$\\w+|[~./][^\\s;|&)\"'\x60]*|\\w[\\w./-]*)(?:\\s+(?:\"[^\"]*\"|'[^']*'|\\$\\{[^}]*\\}|\\$\\w+|[~./][^\\s;|&)\"'\x60]*))*\\s*(?:\\\\*\\(|!|" + FIND_PREDICATE + "\\b|$|[|;&)\"'\x60])");
const SHELL_GREP = new RegExp(CMD + "grep\\s+(?:[^|;&\\n\x60]*\\s)?" + RECURSIVE_FLAG + "(?=[\\s\"'\x60]|$)");
const SHALLOW = /-maxdepth\s*["'\x60]?\s*,?\s*["'\x60]?[01]\b/;

function isComment(line: string, shell: boolean): boolean {
  const t = line.trimStart();
  return shell ? t.startsWith("#") : t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

/** The part of a TypeScript line inside a template literal, where a command line handed to a shell lives. */
function templateText(line: string): string | null {
  const i = line.indexOf("\x60");
  return i < 0 ? null : line.slice(i);
}

/** Every line of one file that runs a find tree walk or a recursive grep. */
export function scanTreeWalks(file: string, text: string): TreeWalkHit[] {
  if (!CODE_FILE.test(file)) return [];
  const shell = SHELL_FILE.test(file);
  const hits: TreeWalkHit[] = [];
  text.split("\n").forEach((line, i) => {
    if (isComment(line, shell)) return;
    const shellPart = shell ? line : templateText(line);
    const find = ARGV_FIND.test(line) || CALL_FIND.test(line) || (shellPart !== null && SHELL_FIND.test(shellPart));
    if (find && !SHALLOW.test(line)) hits.push({ file, line: i + 1, text: line.trim(), kind: "find" });
    else if (ARGV_GREP.test(line) || (shellPart !== null && SHELL_GREP.test(shellPart))) hits.push({ file, line: i + 1, text: line.trim(), kind: "grep -r" });
  });
  return hits;
}

/** The allowlist entry that covers a hit, if any. */
export function allowedBy(hit: TreeWalkHit, allow: readonly AllowEntry[] = TREE_WALK_ALLOWLIST): AllowEntry | undefined {
  return allow.find((a) => a.file === hit.file && hit.text.includes(a.contains));
}
