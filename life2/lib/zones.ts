import { posix } from "node:path";
import { expandHome } from "./profile.ts";
import type { Machine, Profile } from "./profile.ts";

/**
 * Zone rules and the ZoneGuard decision function.
 *
 * Zone 3 (records) allows path, name, size and hash only. Zone 4 (secrets) is never read.
 * Everything here is a pure function over strings: nothing touches the filesystem, so the
 * checks are lexical. Symlinks and Windows short (8.3) names are not resolved.
 */

export interface ZoneRules {
  home: string;
  records_roots: string[];
  secret_basenames: string[];
  secret_suffixes: string[];
  allow_basenames: string[];
  case_insensitive: boolean;
}

export type Zone = "zone3" | "zone4";

export interface Decision {
  decision: "allow" | "deny";
  zone?: Zone;
  reason?: string;
}

export const PATH_TOOLS = ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Grep", "Bash"];

const ALLOW: Decision = { decision: "allow" };

export function rulesFrom(p: Profile, m: Machine, home: string): ZoneRules {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const r of [...m.records_roots, `${home}/Records`]) {
    const x = expandHome(r, home);
    const key = x.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(x);
  }
  return {
    home,
    records_roots: roots,
    secret_basenames: [...p.zones.secret_basenames],
    secret_suffixes: [...p.zones.secret_suffixes],
    allow_basenames: [...p.zones.allow_basenames],
    case_insensitive: m.os === "darwin" || m.os === "win32",
  };
}

/** Validate the serialized ZoneRules object. Throws on any malformed shape. */
export function parseRules(raw: unknown): ZoneRules {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("zones rules must be an object");
  const o = raw as Record<string, unknown>;
  const issues: string[] = [];
  const absolute = (v: unknown) => typeof v === "string" && /^(\/|[A-Za-z]:[\\/])/.test(v);
  if (typeof o.home !== "string" || o.home === "") issues.push("home must be a non-empty string");
  else if (!absolute(o.home)) issues.push("home must be an absolute path");
  for (const k of ["records_roots", "secret_basenames", "secret_suffixes", "allow_basenames"]) {
    const v = o[k];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === ""))
      issues.push(`${k} must be an array of non-empty strings`);
    else if (k === "records_roots") {
      if (v.length === 0) issues.push("records_roots must not be empty");
      else if (v.some((x) => !absolute(x))) issues.push("records_roots must be absolute paths");
    }
  }
  if (typeof o.case_insensitive !== "boolean") issues.push("case_insensitive must be a boolean");
  if (issues.length) throw new Error(`invalid zone rules: ${issues.join("; ")}`);
  return {
    home: o.home as string,
    records_roots: [...(o.records_roots as string[])],
    secret_basenames: [...(o.secret_basenames as string[])],
    secret_suffixes: [...(o.secret_suffixes as string[])],
    allow_basenames: [...(o.allow_basenames as string[])],
    case_insensitive: o.case_insensitive as boolean,
  };
}

// ---------------------------------------------------------------- path normalization

const HOME_VARS =
  /\$\{HOME\}|\$HOME(?![A-Za-z0-9_])|\$env:USERPROFILE|\$env:HOME|\$USERPROFILE(?![A-Za-z0-9_])|%USERPROFILE%|%HOME%/gi;

const flat = (s: string) => s.replace(/\\/g, "/");

const isDrive = (s: string) => /^[a-z]:/i.test(flat(s));
/** Windows rules also see Git Bash (/c/Users) and WSL (/mnt/c/Users) spellings of drive paths. */
function unixDrive(s: string, rules: ZoneRules): string {
  if (!isDrive(rules.home) && !rules.records_roots.some(isDrive)) return s;
  return s.replace(/^\/(?:mnt\/)?([a-zA-Z])(?=\/|$)/, (_m, l: string) => `${l}:`);
}

export function normalizePath(p: string, rules: ZoneRules, cwd: string): string {
  let s = p.replace(HOME_VARS, () => rules.home);
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = rules.home + s.slice(1);
  s = flat(s).replace(/^\/\/[?.]\//, "");
  s = unixDrive(s, rules);
  const drive = /^[a-z]:(\/|$)/i.test(s);
  const abs = drive || s.startsWith("/") ? s : `${unixDrive(flat(cwd), rules)}/${s}`;
  const m = /^([a-z]:)(\/.*)?$/i.exec(abs);
  let out: string;
  if (m) {
    // Windows trims trailing dots and spaces from path segments, and `..` stops at the drive root.
    const rest = (m[2] ?? "/")
      .split("/")
      .map((seg) => (seg === "." || seg === ".." ? seg : seg.replace(/[. ]+$/, "") || seg))
      .join("/");
    out = m[1] + posix.normalize("/" + rest).replace(/\/+$/, "");
  } else {
    out = posix.normalize(abs).replace(/\/+$/, "");
  }
  return rules.case_insensitive ? out.toLowerCase() : out;
}

const rootCache = new WeakMap<ZoneRules, string[]>();
function roots(rules: ZoneRules): string[] {
  let r = rootCache.get(rules);
  if (!r) {
    r = rules.records_roots.map((x) => normalizePath(x, rules, "/"));
    rootCache.set(rules, r);
  }
  return r;
}

const inside = (n: string, root: string) => n === root || n.startsWith(root + "/");
/** n is the root itself or one of its ancestors ("" is the filesystem root). */
const ancestorOrEqual = (n: string, root: string) => n === "" || root === n || root.startsWith(n + "/");

function insideRecords(n: string, rules: ZoneRules): boolean {
  return roots(rules).some((r) => inside(n, r));
}
function reachesRecords(n: string, rules: ZoneRules): boolean {
  return roots(rules).some((r) => inside(n, r) || ancestorOrEqual(n, r));
}

// ---------------------------------------------------------------- secrets

const fold = (s: string, rules: ZoneRules) => (rules.case_insensitive ? s.toLowerCase() : s);
const baseOf = (n: string) => n.slice(n.lastIndexOf("/") + 1);

function secretBase(base: string, rules: ZoneRules): boolean {
  if (!base) return false;
  if (rules.allow_basenames.some((a) => fold(a, rules) === base)) return false;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (rules.secret_basenames.some((b) => fold(b, rules) === base)) return true;
  return rules.secret_suffixes.some((s) => base.endsWith(fold(s, rules)));
}

export function classifyPath(p: string, rules: ZoneRules, cwd: string): Zone | null {
  const n = normalizePath(p, rules, cwd);
  if (insideRecords(n, rules)) return "zone3";
  if (secretBase(baseOf(n), rules)) return "zone4";
  return null;
}

// ---------------------------------------------------------------- globs

const GLOB_CHARS = /[*?[{]/;

function globRegex(pat: string, ci: boolean): RegExp {
  let re = "";
  let depth = 0;
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") {
      while (pat[i + 1] === "*") i++;
      re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = pat.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        re += "[" + pat.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]";
        i = end;
      }
    } else if (c === "{") {
      depth++;
      re += "(?:";
    } else if (c === "}" && depth > 0) {
      depth--;
      re += ")";
    } else if (c === "," && depth > 0) re += "|";
    else re += c.replace(/[.+^$()|\\\]}]/g, "\\$&");
  }
  re += ")".repeat(depth);
  return new RegExp(`^${re}$`, ci ? "i" : "");
}

function segMatches(pat: string, name: string, ci: boolean): boolean {
  if (!GLOB_CHARS.test(pat)) return ci ? pat.toLowerCase() === name.toLowerCase() : pat === name;
  try {
    return globRegex(pat, ci).test(name);
  } catch {
    return true; // cannot interpret the pattern: fail closed
  }
}

/** Could this glob basename match a secret file? Needs at least two literal characters. */
function globNamesSecret(pat: string, rules: ZoneRules): boolean {
  const literal = pat.replace(/[*?[\]{},!]/g, "");
  if (literal.length < 2) return false;
  const ci = rules.case_insensitive;
  const samples = [".env", ".env.local", ...rules.secret_basenames];
  for (const s of rules.secret_suffixes) samples.push(s, "x" + s);
  return samples.some((s) => {
    const f = fold(s, rules);
    return secretBase(f, rules) && segMatches(pat, s, ci);
  });
}

/** A glob path that can expand to something at or below a records root. */
function globHitsRecords(n: string, rules: ZoneRules): boolean {
  const segs = n.split("/");
  for (const r of roots(rules)) {
    const rs = r.split("/");
    let ok = true;
    for (let i = 0; i < rs.length; i++) {
      if (segs[i] === undefined) {
        ok = false;
        break;
      }
      if (segs[i] === "**") break;
      if (!segMatches(segs[i], rs[i], rules.case_insensitive)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// ---------------------------------------------------------------- decisions

function deny(zone: Zone, n: string): Decision {
  return {
    decision: "deny",
    zone,
    reason: `ZoneGuard: ${zone} path blocked (${n}). Zone 3 allows path, name, size and hash only; Zone 4 secrets are never read.`,
  };
}

/** Deny when the path is inside a records root, or is a secret file. */
function checkFilePath(p: string, rules: ZoneRules, cwd: string): Decision | null {
  const n = normalizePath(p, rules, cwd);
  if (insideRecords(n, rules)) return deny("zone3", n);
  if (secretBase(baseOf(n), rules)) return deny("zone4", n);
  return null;
}

/** Deny when the path is inside or an ancestor of a records root, or is a secret file. */
function checkSearchRoot(p: string, rules: ZoneRules, cwd: string): Decision | null {
  const n = normalizePath(p, rules, cwd);
  if (reachesRecords(n, rules)) return deny("zone3", n);
  if (secretBase(baseOf(n), rules)) return deny("zone4", n);
  return null;
}

function malformed(tool: string, key: string): Decision {
  return { decision: "deny", reason: `ZoneGuard: ${tool} input "${key}" is not a string; blocked to be safe.` };
}

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

export function decide(
  input: { tool_name: string; tool_input: Record<string, unknown>; cwd: string },
  rules: ZoneRules,
): Decision {
  const ti = input.tool_input ?? {};
  const cwd = input.cwd || "/";
  const tool = input.tool_name;

  if (FILE_TOOLS.has(tool)) {
    for (const k of ["file_path", "notebook_path", "path"]) {
      const v = ti[k];
      if (v !== undefined && typeof v !== "string") return malformed(tool, k);
      if (typeof v === "string" && v !== "") {
        const r = checkFilePath(v, rules, cwd);
        if (r) return r;
      }
    }
    return ALLOW;
  }

  if (tool === "Grep") {
    if (ti.path !== undefined && typeof ti.path !== "string") return malformed(tool, "path");
    if (ti.glob !== undefined && typeof ti.glob !== "string") return malformed(tool, "glob");
    const path = typeof ti.path === "string" && ti.path !== "" ? ti.path : cwd;
    const r = checkSearchRoot(path, rules, cwd);
    if (r) return r;
    if (typeof ti.glob === "string") {
      for (const g of ti.glob.split(/[\s,]+(?![^{]*})/)) {
        const last = flat(g).replace(/^!/, "").split("/").pop() ?? "";
        if (last && (globNamesSecret(fold(last, rules), rules) || secretBase(fold(last, rules), rules)))
          return deny("zone4", last);
      }
    }
    return ALLOW;
  }

  if (tool === "Bash") {
    const cmd = ti.command;
    if (typeof cmd !== "string") return malformed(tool, "command");
    return analyzeBash(cmd, rules, cwd, 0) ?? ALLOW;
  }

  if (tool.startsWith("mcp__")) {
    // Connector tools carry paths under various keys: inspect the common ones.
    const vals: string[] = [];
    for (const k of ["path", "file_path", "filePath", "notebook_path", "source", "destination"]) {
      if (typeof ti[k] === "string") vals.push(ti[k] as string);
    }
    if (Array.isArray(ti.paths)) for (const v of ti.paths) if (typeof v === "string") vals.push(v);
    for (const v of vals) {
      if (v === "") continue;
      const r = checkFilePath(v, rules, cwd);
      if (r) return r;
    }
    return ALLOW;
  }

  return ALLOW; // Glob lists names only, which Zone 3 permits; other tools carry no paths.
}

// ---------------------------------------------------------------- bash

interface Shell {
  segs: string[][];
  regions: string[];
}

/** Split a command into segments of tokens. No evaluation: quotes are stripped, nothing is expanded. */
function tokenize(cmd: string): Shell {
  const segs: string[][] = [[]];
  const regions: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let region = "";
  const flush = () => {
    if (cur !== "") segs[segs.length - 1].push(cur);
    cur = "";
  };
  const brk = () => {
    flush();
    if (segs[segs.length - 1].length) segs.push([]);
  };
  const closeRegion = () => {
    if (/[\s;|&<>()`$]/.test(region)) regions.push(region);
    region = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        closeRegion();
      } else {
        cur += ch;
        region += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "\\" && cmd[i + 1] === " ") {
      cur += " ";
      i++;
    } else if (ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") brk();
    else if (/\s/.test(ch) || ch === "<" || ch === ">" || ch === "`") flush();
    else cur += ch;
  }
  if (quote) closeRegion();
  flush();
  return { segs: segs.filter((s) => s.length), regions };
}

const WRAPPERS = new Set(["sudo", "doas", "env", "command", "exec", "time", "nice", "nohup", "builtin", "xargs", "timeout"]);
const CD = new Set(["cd", "pushd", "chdir", "sl", "set-location"]);
const RG_LIKE = new Set(["rg", "ag", "ack", "ack-grep", "findstr", "select-string", "sls"]);
const GREP_LIKE = new Set(["grep", "egrep", "fgrep", "zgrep", "rgrep"]);
const ARCHIVERS = new Set(["tar", "zip", "7z", "7za", "rsync", "scp", "rclone", "robocopy", "xcopy"]);
const VALUE_FLAGS = new Set([
  "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "--context", "-m", "--max-count",
  "-j", "--threads", "-M", "--max-columns", "-E", "--encoding", "--max-depth", "--maxdepth", "-d", "--directories",
  "--ignore-file", "--pre", "--type-add", "--sort", "--sortr", "--include", "--exclude", "--exclude-dir",
  "--color", "--colors", "--path-separator", "-G", "--file-search-regex", "--depth", "--ignore",
]);

const cmdName = (t: string) => flat(t).split("/").pop()!.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");

const hasVar = (t: string) => /\$[A-Za-z_{(]|%[^%\s]+%/.test(t);

function checkToken(tok: string, rules: ZoneRules, cwd: string): Decision | null {
  if (tok === "") return null;
  const cands = new Set<string>([tok]);
  if (/[=:]/.test(tok)) for (const part of tok.split(/[=:]/)) if (part) cands.add(part);
  if (tok.includes("\\")) cands.add(tok.replace(/\\/g, "")); // shell escapes: Rec\ords
  for (const c of cands) {
    const isFlag = c.startsWith("-");
    const n = normalizePath(c, rules, cwd);
    if (GLOB_CHARS.test(c)) {
      if (globHitsRecords(n, rules)) return deny("zone3", n);
      if (!isFlag && globNamesSecret(baseOf(n), rules)) return deny("zone4", n);
    }
    if (insideRecords(n, rules)) return deny("zone3", n);
    if (!isFlag && secretBase(baseOf(n), rules)) return deny("zone4", n);
    if (hasVar(c)) {
      // An unresolved variable could stand for the home directory: look for the records folder name.
      const names = roots(rules).map((r) => baseOf(r));
      const parts = flat(c).toLowerCase().split("/");
      if (names.some((nm) => nm && parts.includes(rules.case_insensitive ? nm : nm.toLowerCase()))) return deny("zone3", n);
    }
  }
  return null;
}

function positional(args: string[]): { pos: string[]; patternFlag: boolean } {
  const pos: string[] = [];
  let patternFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      pos.push(...args.slice(i + 1));
      break;
    }
    if (a.length > 1 && a.startsWith("-")) {
      if (a === "-e" || a === "-f" || a === "--regexp" || a === "--file" || /^-[A-Za-z]*[ef]$/.test(a)) {
        patternFlag = true;
        i++;
      } else if (VALUE_FLAGS.has(a)) i++;
      else if (a.startsWith("--regexp=") || a.startsWith("--file=")) patternFlag = true;
      continue;
    }
    pos.push(a);
  }
  return { pos, patternFlag };
}

function isRecursiveGrep(args: string[]): boolean {
  return args.some(
    (a, i) =>
      /^-[A-Za-z]*[rR][A-Za-z]*$/.test(a) ||
      a === "--recursive" ||
      a === "--dereference-recursive" ||
      a === "--directories=recurse" ||
      (a === "-d" && args[i + 1] === "recurse"),
  );
}

function checkTool(name: string, args: string[], rules: ZoneRules, cwd: string, hasXargs: boolean): Decision | null {
  const ancestors = (paths: string[]) => {
    for (const p of paths) {
      if (GLOB_CHARS.test(p)) continue; // glob arguments are handled token by token
      const r = checkSearchRoot(p, rules, cwd);
      if (r?.zone === "zone3") return r;
    }
    return null;
  };

  if (RG_LIKE.has(name) || (GREP_LIKE.has(name) && (name === "rgrep" || isRecursiveGrep(args)))) {
    const { pos, patternFlag } = positional(args);
    const paths = patternFlag ? pos : pos.slice(1);
    return ancestors(pos) ?? (paths.length === 0 ? ancestors([cwd]) : null);
  }
  if (name === "find" || name === "fd" || name === "fdfind") {
    const execs = args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(a) || a === "-x" || a === "-X" || a === "--exec" || a === "--exec-batch");
    if (!execs && !hasXargs) return null;
    const paths: string[] = [];
    let i = 0;
    while (i < args.length && /^-([HLP]|O\d|D.*)$/.test(args[i])) i++;
    for (; i < args.length; i++) {
      if (args[i].startsWith("-") || args[i] === "!") break;
      paths.push(args[i]);
    }
    if (name !== "find") paths.push(...positional(args).pos);
    return ancestors(paths) ?? (paths.length === 0 ? ancestors([cwd]) : null);
  }
  if (ARCHIVERS.has(name) || (name === "cp" && args.some((a) => /^-[A-Za-z]*[rRa][A-Za-z]*$/.test(a) || a === "--recursive"))) {
    return ancestors(positional(args).pos);
  }
  return null;
}

function analyzeBash(cmd: string, rules: ZoneRules, cwd: string, depth: number): Decision | null {
  if (depth > 4) return null;
  const { segs, regions } = tokenize(cmd);
  const hasXargs = segs.some((s) => s.some((t) => cmdName(t) === "xargs"));
  let cur = cwd;

  for (const seg of segs) {
    for (const t of seg) {
      const r = checkToken(t, rules, cur);
      if (r) return r;
    }
    let start = 0;
    while (start < seg.length && (/^\w+=/.test(seg[start]) || WRAPPERS.has(cmdName(seg[start])))) start++;
    for (let i = 0; i < seg.length; i++) {
      const r = checkTool(cmdName(seg[i]), seg.slice(i + 1), rules, cur, hasXargs);
      if (r) return r;
    }
    if (start < seg.length && CD.has(cmdName(seg[start]))) {
      const arg = seg.slice(start + 1).find((a) => !a.startsWith("-") && a.toLowerCase() !== "/d");
      if (arg === undefined) cur = normalizePath("~", rules, cur);
      else if (arg !== "-" && !hasVar(arg.replace(HOME_VARS, ""))) cur = normalizePath(arg, rules, cur);
    }
  }

  for (const region of regions) {
    const r = analyzeBash(region, rules, cur, depth + 1);
    if (r) return r;
  }
  // Last line of defence: every fragment, with quotes and separators removed, on its own.
  for (const frag of cmd.split(/[\s;|&<>()`'"]+/)) {
    const r = checkToken(frag, rules, cwd) ?? (cur !== cwd ? checkToken(frag, rules, cur) : null);
    if (r) return r;
  }
  return null;
}
