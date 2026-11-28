import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sha256 } from "./render.ts";
import { classifyPath, type ZoneRules } from "./zones.ts";

/**
 * Migration verification. The move itself is a git operation; these helpers only compare the two
 * trees and read them. Nothing here writes.
 */

export interface FileCheck {
  path: string;
  sha256_src: string;
  sha256_dest: string | null;
  status: "ok" | "missing" | "changed" | "extra";
}

export interface ValidatorResult {
  cmd: string;
  exit: number;
  new_failures: string[];
}

export interface MigrationReport {
  source_commit: string;
  dest_prefix: string;
  files: number;
  ok: number;
  missing: string[];
  changed: string[];
  extra: string[];
  authority_copies: Record<string, string[]>;
  secret_findings: string[];
  zone3_findings: string[];
  validators: ValidatorResult[];
  /** null in move-list mode: no history is imported. */
  history_preserved: boolean | null;
  /** Move-list mode: files under the prefix that are not MOVE entries. */
  unexpected: string[];
  /** Move-list mode: destination matches the list but the source file has since changed. */
  source_changed: string[];
  pass: boolean;
  /** Why `pass` is false (empty when it passes). */
  reasons: string[];
}

export interface ValidatorSpec {
  cmd: string[];
  cwd_rel?: string;
}

/** Compare two path-to-sha256 maps. `dest` paths are relative to the prefix. */
export function compareTrees(src: Map<string, string>, dest: Map<string, string>): FileCheck[] {
  const rows: FileCheck[] = [];
  for (const [path, s] of [...src].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const d = dest.get(path) ?? null;
    rows.push({ path, sha256_src: s, sha256_dest: d, status: d === null ? "missing" : d === s ? "ok" : "changed" });
  }
  for (const [path, d] of [...dest].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    if (!src.has(path)) rows.push({ path, sha256_src: "", sha256_dest: d, status: "extra" });
  return rows;
}

export const AUTHORITY_NAMES = ["SOUL.md", "AGENTS.md", "PICK_UP_HERE.md"] as const;
/** Where each authority file lives inside the vault prefix. */
export const AUTHORITY_LOCATIONS: Record<string, string> = {
  "SOUL.md": "SOUL.md",
  "AGENTS.md": "AGENTS.md",
  "PICK_UP_HERE.md": "00_HOME/PICK_UP_HERE.md",
};

/**
 * Every live copy of an authority file, per name, for each name that has more than one. Copies
 * under `90_ARCHIVE/` do not count. An empty result means at most one live copy of each.
 */
export function findAuthorityCopies(paths: string[]): Record<string, string[]> {
  const live: Record<string, string[]> = {};
  for (const raw of paths) {
    const p = raw.replace(/\\/g, "/");
    const name = basename(p);
    if (!(AUTHORITY_NAMES as readonly string[]).includes(name)) continue;
    if (p.split("/").includes("90_ARCHIVE")) continue;
    (live[name] ??= []).push(p);
  }
  const out: Record<string, string[]> = {};
  for (const [name, list] of Object.entries(live)) if (list.length > 1) out[name] = list.sort();
  return out;
}

const FAILURE_LINE = /\b(?:fail|failed|failure|error)\b/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function maskRoots(line: string, roots: string[]): string {
  let out = line.replace(/\\/g, "/");
  for (const r of roots) {
    const flatRoot = r.replace(/\\/g, "/").replace(/\/+$/, "");
    if (flatRoot) out = out.replace(new RegExp(escapeRe(flatRoot), "g"), "<ROOT>");
  }
  return out;
}

/**
 * Failure lines present after and not before. Pass the two tree roots to ignore them in
 * paths (a failure that only moved with the tree is not new). Returns the original `after` lines.
 */
export function diffValidatorOutput(
  before: string,
  after: string,
  beforeRoot?: string,
  afterRoot?: string,
): string[] {
  const lines = (t: string) => t.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => FAILURE_LINE.test(l));
  const known = new Set(lines(before).map((l) => maskRoots(l, beforeRoot ? [beforeRoot] : [])));
  return lines(after).filter((l) => !known.has(maskRoots(l, afterRoot ? [afterRoot] : [])));
}

// The six secret rules below are copied from .github/scripts/leak-scan.ts (aws-key, gh-token,
// openai-key, slack-token, private-key-block, env-assignment). That file does not export them.
export interface SecretRule {
  id: string;
  re: RegExp;
  keep?: (line: string, match: string) => boolean;
}

export const SECRET_RULES: SecretRule[] = [
  { id: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "gh-token", re: /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { id: "openai-key", re: /(?<![A-Za-z0-9-])sk-(?:proj-)?[A-Za-z0-9]{20,}(?![A-Za-z0-9-])/g },
  { id: "slack-token", re: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: "private-key-block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  {
    id: "env-assignment",
    re: /\b[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*[:=]\s*['"`]([^\s'"`$]{8,})['"`]/g,
    keep: (line, m) => {
      const val = m.match(/['"`]([^\s'"`$]{8,})['"`]/)?.[1] ?? "";
      if (/\$\{\{\s*secrets\./.test(line)) return false;
      if (/process\.env|import\.meta\.env|os\.environ|Deno\.env|getenv|\.slice\(|\.length|new RegExp|=\s*\/\^/.test(line))
        return false;
      if (/^[A-Z][A-Z0-9_]+$/.test(val)) return false;
      if (/example|placeholder|your[-_]|generate|xxx|dummy|redacted|<[^>]+>/i.test(val)) return false;
      return true;
    },
  },
];

/** Rule ids that match anywhere in `text`. Never returns matched values. */
export function scanSecrets(text: string): string[] {
  const hit = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (const rule of SECRET_RULES) {
    for (const line of lines) {
      for (const m of line.matchAll(new RegExp(rule.re.source, rule.re.flags))) {
        if (!rule.keep || rule.keep(line, m[0])) hit.add(rule.id);
      }
    }
  }
  return [...hit];
}

// ---------------------------------------------------------------- git and process helpers

function run(cmd: string[], cwd?: string): { code: number; out: string } {
  try {
    const r = Bun.spawnSync(cmd, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", GIT_OPTIONAL_LOCKS: "0" },
    });
    return { code: r.exitCode ?? -1, out: `${r.stdout.toString()}${r.stderr.toString()}` };
  } catch (e) {
    return { code: 127, out: String(e) };
  }
}

const git = (repo: string, args: string[]) => run(["git", "-C", repo, "-c", "core.quotepath=off", ...args]);

export function trackedFiles(repo: string): string[] {
  const r = git(repo, ["ls-files", "-z"]);
  if (r.code !== 0) throw new Error(`git ls-files failed in ${repo}`);
  return r.out.split("\0").filter(Boolean);
}

function hashFile(root: string, rel: string): string {
  try {
    const h = new Bun.CryptoHasher("sha256");
    h.update(readFileSync(join(root, rel)));
    return h.digest("hex");
  } catch {
    return "unreadable";
  }
}

export function hashTree(root: string, files: string[]): Map<string, string> {
  return new Map(files.map((f) => [f, hashFile(root, f)]));
}

/**
 * The source's SOUL.md history must be in the destination. `git log --follow` does not cross the
 * merge that `git subtree add` creates (it returns nothing for the prefixed path), so a path-follow
 * hit is accepted first and otherwise every source commit that touched SOUL.md must be an ancestor
 * of the destination HEAD. Subtree keeps the original commit hashes; a plain copy has none of them.
 */
export function historyPreserved(src: string, dest: string, prefix: string): boolean {
  const s = git(src, ["log", "--follow", "--format=%H", "--", "SOUL.md"]);
  if (s.code !== 0) return false;
  const commits = s.out.split(/\r?\n/).filter(Boolean);
  const root = commits[commits.length - 1];
  if (!root) return false;
  const d = git(dest, ["log", "--follow", "--format=%H", "--", `${prefix}/SOUL.md`]);
  if (d.code === 0 && d.out.split(/\r?\n/).includes(root)) return true;
  return commits.every((c) => git(dest, ["merge-base", "--is-ancestor", c, "HEAD"]).code === 0);
}

function looksBinary(b: Uint8Array): boolean {
  return b.subarray(0, 8192).includes(0);
}

export interface VerifyOptions {
  src: string;
  dest: string;
  prefix: string;
  zones?: ZoneRules;
  validators?: ValidatorSpec[];
  /** When given, verify only the MOVE entries of this list. `dest` is then the USER root (a plain directory). */
  moveList?: MoveList;
}

export function verifyMigration(o: VerifyOptions): MigrationReport {
  if (o.moveList) return verifyMoveList(o, o.moveList);
  const prefix = o.prefix.replace(/\\/g, "/").replace(/\/+$/, "");
  const reasons: string[] = [];
  const head = git(o.src, ["rev-parse", "HEAD"]);
  const srcPaths = trackedFiles(o.src);
  const destAll = trackedFiles(o.dest);
  const destPaths = destAll.filter((p) => p.startsWith(`${prefix}/`));
  const strip = (p: string) => p.slice(prefix.length + 1);

  const rows = compareTrees(hashTree(o.src, srcPaths), new Map([...hashTree(o.dest, destPaths)].map(([p, h]) => [strip(p), h])));
  const missing = rows.filter((r) => r.status === "missing").map((r) => r.path);
  const changed = rows.filter((r) => r.status === "changed").map((r) => r.path);
  const extra = rows.filter((r) => r.status === "extra").map((r) => r.path);
  if (missing.length) reasons.push(`${missing.length} file(s) missing`);
  if (changed.length) reasons.push(`${changed.length} file(s) changed`);

  const authority_copies = findAuthorityCopies(destAll);
  for (const name of Object.keys(authority_copies)) reasons.push(`more than one live ${name}`);
  for (const [name, loc] of Object.entries(AUTHORITY_LOCATIONS))
    if (!destAll.includes(`${prefix}/${loc}`)) reasons.push(`${name} missing at ${prefix}/${loc}`);

  const secret_findings: string[] = [];
  for (const p of destAll) {
    let b: Uint8Array;
    try {
      b = readFileSync(join(o.dest, p));
    } catch {
      continue;
    }
    if (looksBinary(b)) continue;
    const ids = scanSecrets(Buffer.from(b).toString("utf8"));
    if (ids.length) secret_findings.push(`${p} [${ids.join(",")}]`);
  }
  if (secret_findings.length) reasons.push(`${secret_findings.length} file(s) with secret-pattern findings`);

  const zone3_findings: string[] = [];
  if (!o.zones) reasons.push("zones not provided");
  else for (const p of destAll) if (classifyPath(join(o.dest, p), o.zones, o.dest) === "zone3") zone3_findings.push(p);
  if (zone3_findings.length) reasons.push(`${zone3_findings.length} tracked path(s) in Zone 3`);

  const history_preserved = historyPreserved(o.src, o.dest, prefix);
  if (!history_preserved) reasons.push("history not preserved");

  const validators: ValidatorResult[] = [];
  if (!o.validators) reasons.push("validators not provided");
  else {
    const srcRoot = o.src;
    const destRoot = join(o.dest, prefix);
    for (const v of o.validators) {
      const at = (root: string) => (v.cwd_rel ? join(root, v.cwd_rel) : root);
      const b = run(v.cmd, at(srcRoot));
      const a = run(v.cmd, at(destRoot));
      const new_failures = diffValidatorOutput(b.out, a.out, srcRoot, destRoot);
      const cmd = v.cmd.join(" ");
      validators.push({ cmd, exit: a.code, new_failures });
      if (new_failures.length) reasons.push(`validator "${cmd}" has new failures`);
      else if (a.code !== 0 && b.code === 0) reasons.push(`validator "${cmd}" exits ${a.code} in dest but 0 in source`);
    }
  }

  return {
    source_commit: head.code === 0 ? head.out.trim() : "",
    dest_prefix: prefix,
    files: rows.filter((r) => r.status !== "extra").length,
    ok: rows.filter((r) => r.status === "ok").length,
    missing,
    changed,
    extra,
    authority_copies,
    secret_findings,
    zone3_findings,
    validators,
    history_preserved,
    unexpected: [],
    source_changed: [],
    pass: reasons.length === 0,
    reasons,
  };
}

export function loadJson(path: string): unknown {
  if (!existsSync(path)) throw new Error(`file not found: ${path}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

export function parseValidators(raw: unknown): ValidatorSpec[] {
  if (!Array.isArray(raw)) throw new Error("validators must be an array");
  return raw.map((v, i) => {
    const o = v as Record<string, unknown>;
    if (typeof o !== "object" || o === null || !Array.isArray(o.cmd) || o.cmd.length === 0 || o.cmd.some((x) => typeof x !== "string"))
      throw new Error(`validators[${i}].cmd must be a non-empty string array`);
    if (o.cwd_rel !== undefined && typeof o.cwd_rel !== "string") throw new Error(`validators[${i}].cwd_rel must be a string`);
    return { cmd: o.cmd as string[], ...(o.cwd_rel !== undefined ? { cwd_rel: o.cwd_rel as string } : {}) };
  });
}

// ---------------------------------------------------------------- move list (selective migration)

export type MoveLabel = "MOVE" | "LINK" | "LEAVE";
export interface MoveEntry {
  source: string;
  label: MoveLabel;
  sha256: string;
}
export interface MoveList {
  schema: 1;
  vault_commit: string;
  entries: MoveEntry[];
}

/** Default allow-list filename. A private profile passes its own name with --list. */
export const DEFAULT_MOVE_LIST_NAME = "vault-move-list.json";
/** Where the allow-list lives under the USER root by default. */
export const MOVE_LIST_DIR = "CUSTOMIZATIONS/LIFE2";
export const PROVENANCE_FILE = ".provenance.json";

export const emptyMoveList = (): MoveList => ({ schema: 1, vault_commit: "", entries: [] });

/** Validate a move list (object or JSON text). Throws naming the offending entry. */
export function parseMoveList(json: unknown): MoveList {
  const raw = typeof json === "string" ? JSON.parse(json) : json;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("move list must be an object");
  const o = raw as Record<string, unknown>;
  if (o.schema !== 1) throw new Error("move list schema must be 1");
  if (!Array.isArray(o.entries)) throw new Error("move list entries must be an array");
  // An empty commit is allowed only for a list that moves nothing.
  const hasMove = o.entries.some((e) => (e as Record<string, unknown> | null)?.label === "MOVE");
  if (!(typeof o.vault_commit === "string" && (/^[0-9a-f]{40}$/i.test(o.vault_commit) || (o.vault_commit === "" && !hasMove))))
    throw new Error("move list vault_commit must be 40 hex characters");
  const seen = new Set<string>();
  const entries = o.entries.map((e, i): MoveEntry => {
    const x = (typeof e === "object" && e !== null ? e : {}) as Record<string, unknown>;
    const name = typeof x.source === "string" ? x.source : "?";
    const fail = (why: string): never => {
      throw new Error(`entries[${i}] (${name}): ${why}`);
    };
    if (typeof x.source !== "string" || x.source === "") fail("source must be a non-empty string");
    const src = x.source as string;
    if (src.startsWith("/") || /^[A-Za-z]:/.test(src) || src.startsWith("\\") || src.startsWith("~")) fail("source must be relative, not absolute");
    if (src.includes("\\")) fail("source must use POSIX separators");
    if (src.split("/").some((seg) => seg === "..")) fail("source must not contain a .. segment");
    if (src.split("/").some((seg) => seg === "" || seg === ".")) fail("source must be normalised (no empty or . segment)");
    if (seen.has(src)) fail("duplicate source");
    seen.add(src);
    if (x.label !== "MOVE" && x.label !== "LINK" && x.label !== "LEAVE") fail(`label must be MOVE, LINK or LEAVE, got ${JSON.stringify(x.label)}`);
    if (typeof x.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(x.sha256)) fail("sha256 must be 64 lowercase hex characters");
    return { source: src, label: x.label as MoveLabel, sha256: x.sha256 as string };
  });
  return { schema: 1, vault_commit: o.vault_commit as string, entries };
}

/** Sources that stay on the source machine and are exported as external work paths. */
export function linkPaths(list: MoveList): string[] {
  return list.entries.filter((e) => e.label === "LINK").map((e) => e.source).sort();
}

const moveEntries = (list: MoveList) => list.entries.filter((e) => e.label === "MOVE");

function checkPrefix(prefix: string): string {
  if (!prefix || prefix === "." || prefix === ".." || /[\\/]/.test(prefix)) throw new Error(`invalid prefix: ${JSON.stringify(prefix)}`);
  return prefix;
}

/** Every non-directory under root as POSIX paths relative to root (symlinks are listed, not followed). */
function walkFiles(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const go = (rel: string) => {
    let names: Dirent[];
    try {
      names = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) go(r);
      else out.set(r, "");
    }
  };
  go("");
  return out;
}

/** Is any component of rel (under root) a symlink? Missing components are fine. */
function viaSymlink(root: string, rel: string): boolean {
  let cur = root;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function verifyMoveList(o: VerifyOptions, list: MoveList): MigrationReport {
  // Fail closed: without zone rules nothing may be read.
  const zones = o.zones;
  if (!zones) throw new Error("zones are required in move-list mode: nothing is read without them");
  const prefix = checkPrefix(o.prefix.replace(/\\/g, "/").replace(/\/+$/, ""));
  const reasons: string[] = [];
  const mv = moveEntries(list);
  const destRoot = join(o.dest, prefix);
  const listMap = new Map(mv.map((e) => [e.source, e.sha256]));

  const destFiles = walkFiles(destRoot);
  destFiles.delete(PROVENANCE_FILE);
  const destMap = new Map<string, string>();
  const zone3_findings: string[] = [];
  const skipRead = new Set<string>();
  for (const rel of destFiles.keys()) {
    const abs = join(destRoot, rel);
    const zone = classifyPath(abs, zones, o.dest);
    if (zone === "zone3") zone3_findings.push(`${prefix}/${rel}`);
    if (zone) skipRead.add(rel);
    let sym = false;
    try {
      sym = lstatSync(abs).isSymbolicLink();
    } catch {}
    // A Zone 3 or Zone 4 path is never hashed or read; a symlink is never followed.
    destMap.set(rel, sym ? "symlink" : zone ? "withheld" : hashFile(destRoot, rel));
  }

  const rows = compareTrees(listMap, destMap);
  const missing = rows.filter((r) => r.status === "missing").map((r) => r.path);
  const changed = rows.filter((r) => r.status === "changed").map((r) => r.path);
  const unexpected = rows.filter((r) => r.status === "extra").map((r) => r.path);
  if (missing.length) reasons.push(`${missing.length} MOVE file(s) missing`);
  if (changed.length) reasons.push(`${changed.length} MOVE file(s) differ from the list`);
  if (unexpected.length) reasons.push(`${unexpected.length} file(s) under the prefix are not MOVE entries`);

  // Destination versus the source's current bytes. A source path in Zone 3 or 4 is reported and never hashed.
  const source_changed: string[] = [];
  for (const e of mv) {
    const abs = join(o.src, e.source);
    const zone = classifyPath(abs, zones, o.src);
    if (zone) {
      zone3_findings.push(`source:${e.source}`);
      continue;
    }
    if (viaSymlink(o.src, e.source)) {
      source_changed.push(e.source);
      continue;
    }
    const d = destMap.get(e.source);
    if (d !== undefined && d !== "withheld" && hashFile(o.src, e.source) !== d) source_changed.push(e.source);
  }
  if (source_changed.length) reasons.push(`${source_changed.length} MOVE file(s) differ from the source`);
  if (zone3_findings.length) reasons.push(`${zone3_findings.length} path(s) in Zone 3 or Zone 4`);

  const destAll = [...destFiles.keys()].map((r) => `${prefix}/${r}`);
  const authority_copies = findAuthorityCopies(destAll);
  for (const name of Object.keys(authority_copies)) reasons.push(`more than one live ${name}`);

  const secret_findings: string[] = [];
  for (const rel of destFiles.keys()) {
    if (skipRead.has(rel) || destMap.get(rel) === "symlink") continue;
    let b: Uint8Array;
    try {
      b = readFileSync(join(destRoot, rel));
    } catch {
      continue;
    }
    if (looksBinary(b)) continue;
    const ids = scanSecrets(Buffer.from(b).toString("utf8"));
    if (ids.length) secret_findings.push(`${prefix}/${rel} [${ids.join(",")}]`);
  }
  if (secret_findings.length) reasons.push(`${secret_findings.length} file(s) with secret-pattern findings`);

  const validators: ValidatorResult[] = [];
  if (!o.validators) reasons.push("validators not provided");
  else
    for (const v of o.validators) {
      const at = (root: string) => (v.cwd_rel ? join(root, v.cwd_rel) : root);
      const b = run(v.cmd, at(o.src));
      const a = run(v.cmd, at(destRoot));
      const new_failures = diffValidatorOutput(b.out, a.out, o.src, destRoot);
      const cmd = v.cmd.join(" ");
      validators.push({ cmd, exit: a.code, new_failures });
      if (new_failures.length) reasons.push(`validator "${cmd}" has new failures`);
      else if (a.code !== 0 && b.code === 0) reasons.push(`validator "${cmd}" exits ${a.code} in dest but 0 in source`);
    }

  return {
    source_commit: list.vault_commit,
    dest_prefix: prefix,
    files: mv.length,
    ok: rows.filter((r) => r.status === "ok").length,
    missing,
    changed,
    extra: [],
    authority_copies,
    secret_findings,
    zone3_findings,
    validators,
    history_preserved: null,
    unexpected,
    source_changed,
    pass: reasons.length === 0,
    reasons,
  };
}

export interface CopyOptions {
  src: string;
  user: string;
  prefix: string;
  list: MoveList;
  zones?: ZoneRules;
  now?: Date;
  /** Test seam: replaces the file copy. */
  copy?: (from: string, to: string) => void;
}

export interface CopyEntryPlan {
  source: string;
  dest: string;
  sha256_list: string;
  /** null when the path was refused before hashing. */
  sha256_actual: string | null;
  action: "create" | "unchanged" | "conflict" | "refused";
}

export interface CopyPlan {
  ok: boolean;
  applied: boolean;
  vault_commit: string;
  prefix: string;
  entries: CopyEntryPlan[];
  link_paths: string[];
  refusals: string[];
  warnings: string[];
  /** State of <prefix>/.provenance.json: none (no MOVE entries), create, unchanged or conflict. */
  provenance: "none" | "create" | "unchanged" | "conflict";
  /** Files whose bytes did not re-hash to the list after copying. They are left in place. */
  copy_failures: string[];
}

/** Dry-run plan. Reads source files only after the path passes the Zone and symlink checks. Writes nothing. */
export function planMoveCopy(o: CopyOptions): CopyPlan {
  const prefix = checkPrefix(o.prefix);
  // Fail closed: without zone rules nothing may be read.
  const zones = o.zones;
  if (!zones) throw new Error("zones are required: nothing is read without them");
  const refusals: string[] = [];
  const warnings: string[] = [];
  const entries: CopyEntryPlan[] = [];
  for (const e of moveEntries(o.list)) {
    const dest = `${prefix}/${e.source}`;
    const row: CopyEntryPlan = { source: e.source, dest, sha256_list: e.sha256, sha256_actual: null, action: "refused" };
    entries.push(row);
    const abs = join(o.src, e.source);
    const zone = classifyPath(abs, zones, o.src);
    if (zone) {
      refusals.push(`${e.source}: source is in ${zone === "zone3" ? "Zone 3" : "Zone 4"}, refused without reading`);
      continue;
    }
    if (viaSymlink(o.src, e.source)) {
      refusals.push(`${e.source}: source is or passes through a symlink`);
      continue;
    }
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      refusals.push(`${e.source}: source file not found`);
      continue;
    }
    if (!st.isFile()) {
      refusals.push(`${e.source}: source is not a regular file`);
      continue;
    }
    row.sha256_actual = hashFile(o.src, e.source);
    if (row.sha256_actual !== e.sha256) {
      refusals.push(`${e.source}: source sha256 differs from the list`);
      continue;
    }
    const target = join(o.user, dest);
    if (viaSymlink(o.user, dest)) {
      refusals.push(`${e.source}: destination passes through a symlink`);
      continue;
    }
    if (!existsSync(target)) row.action = "create";
    else if (lstatSync(target).isFile() && hashFile(o.user, dest) === e.sha256) row.action = "unchanged";
    else {
      row.action = "conflict";
      refusals.push(`${e.source}: destination exists with different content, never overwritten`);
    }
  }
  let provenance: CopyPlan["provenance"] = "none";
  if (entries.length > 0) {
    const rel = `${prefix}/${PROVENANCE_FILE}`;
    if (viaSymlink(o.user, rel)) {
      provenance = "conflict";
      refusals.push(`${rel}: provenance path is or passes through a symlink`);
    } else if (!existsSync(join(o.user, rel))) provenance = "create";
    else {
      let same = false;
      try {
        const cur = JSON.parse(readFileSync(join(o.user, rel), "utf8"));
        same = cur.vault_commit === o.list.vault_commit && cur.entries === entries.length;
      } catch {}
      provenance = same ? "unchanged" : "conflict";
      if (!same) refusals.push(`${rel}: existing provenance differs, never overwritten`);
    }
  }
  return {
    ok: refusals.length === 0,
    applied: false,
    vault_commit: o.list.vault_commit,
    prefix,
    entries,
    link_paths: linkPaths(o.list),
    refusals,
    warnings,
    provenance,
    copy_failures: [],
  };
}

/**
 * Copy create-only entries, then write provenance. Throws without writing when the plan has any
 * refusal. Known limit: symlinks are detected with lstat per path component; Windows junctions are
 * not specially handled.
 */
export function applyMoveCopy(o: CopyOptions): CopyPlan {
  if (!o.zones) throw new Error("zones are required: nothing is read without them");
  const plan = planMoveCopy(o);
  if (!plan.ok) throw new Error(`refusing to copy: ${plan.refusals.join("; ")}`);
  const doCopy = o.copy ?? ((from: string, to: string) => copyFileSync(from, to, 1 /* COPYFILE_EXCL: never overwrite */));
  const copy_failures: string[] = [];
  for (const e of plan.entries) {
    if (e.action !== "create") continue;
    const target = join(o.user, e.dest);
    mkdirSync(dirname(target), { recursive: true });
    doCopy(join(o.src, e.source), target);
    // Re-hash what was written; a mismatch is reported and the file is left in place, never deleted.
    if (hashFile(o.user, e.dest) !== e.sha256_list) copy_failures.push(`${e.source}: copied bytes do not match the list`);
  }
  if (copy_failures.length) return { ...plan, ok: false, applied: true, copy_failures };
  if (plan.provenance === "create") {
    const pf = join(o.user, plan.prefix, PROVENANCE_FILE);
    const prov = { schema: 1, vault_commit: o.list.vault_commit, copied_at: (o.now ?? new Date()).toISOString(), entries: plan.entries.length };
    const tmp = `${pf}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(prov, null, 2) + "\n", { flag: "wx" });
    renameSync(tmp, pf);
  }
  return { ...plan, applied: true };
}
