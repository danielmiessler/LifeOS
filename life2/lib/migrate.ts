import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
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
  history_preserved: boolean;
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
}

export function verifyMigration(o: VerifyOptions): MigrationReport {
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
