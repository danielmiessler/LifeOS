/**
 * Redact — deterministic scrub for anything that leaves a LifeOS install.
 *
 * Reports written by a DA arrive carrying the home path, the principal's and
 * DA's names, and sometimes the user's own data (public discussion #1847,
 * @xmasyx). This module is the boundary: pattern code, never a model. It
 * strips what the install's own config says is identity, plus the generic
 * shapes (home dirs, emails, tokens, LAN addresses), and `leaks()` names what
 * survived so the caller can refuse to ship.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir, hostname, userInfo } from "node:os";
import { SYSTEM_TREE_PATHS } from "./SystemTrees";

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();

export interface IdentityContext {
  home: string;
  username: string;
  hostname: string;     // `Example-MacBook-Pro.local` carries the name past the word-bounded name matcher
  names: string[];      // principal + DA names, any form
  voiceIds: string[];
}

/** Flatten parsed TOML string settings to their dotted keys. */
export function tomlStrings(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (value: unknown, path: string) => {
    if (typeof value === "string") out.set(path, value);
    else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visit(child, path ? `${path}.${key}` : key);
    }
  };
  visit(Bun.TOML.parse(src), "");
  return out;
}

export function configTomlPath(configRoot: string): string {
  return process.env.LIFEOS_CONFIG_PATH || join(configRoot, "LIFEOS", "USER", "CONFIG", "LIFEOS_CONFIG.toml");
}

export function identityContext(configRoot: string): IdentityContext {
  const ctx: IdentityContext = { home: HOME, username: safeUsername(), hostname: safeHostname(), names: [], voiceIds: [] };
  const configPath = configTomlPath(configRoot);
  if (!existsSync(configPath)) return ctx;
  const t = tomlStrings(readFileSync(configPath, "utf8"));
  for (const k of ["principal.name", "principal.full_name", "principal.fullName", "da.name", "da.full_name", "da.fullName", "da.display_name"]) {
    const v = t.get(k);
    if (v?.trim()) ctx.names.push(v.trim());
  }
  for (const [k, v] of t) if (/(?:^|\.)(?:voice_id|voiceId)$/.test(k) && v.trim()) ctx.voiceIds.push(v.trim());
  return ctx;
}

function safeUsername(): string {
  try { return userInfo().username; } catch { return basename(HOME); }
}
function safeHostname(): string {
  try { return hostname(); } catch { return ""; }
}

export interface RedactResult { text: string; counts: Record<string, number> }

const PEM_PRIVATE_KEY = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|(?![\s\S]))/g;
const SECRET_SHAPES: Array<[string, RegExp]> = [
  ["token", /\b(?:sk|rk|pk)-(?:ant-|live-|test-|proj-)?[A-Za-z0-9_-]{16,}\b/g],
  ["token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g],
  ["token", /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ["token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["token", /\bAKIA[0-9A-Z]{16}\b/g],
  ["token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ["token", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g],
  ["token", /\bAGE-SECRET-KEY-1[0-9A-Z]{16,}\b/gi],
  ["token", PEM_PRIVATE_KEY],
  ["token", /\bAIza[A-Za-z0-9_-]{35}(?![\w-])/g],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  // "LifeOS 10.0.215.1" is the installed four-part version, not a 10.x address (public issue #3275).
  ["lan-ip", /\b(?:(?<!LifeOS )10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g],
];

// Use one assignment parser for mixed diagnostics, JSON and added diff lines. The
// quoted alternatives consume escaped quotes and spaces before trying a bare value.
const ASSIGNMENT = /(?=(?<prefix>(?<!\w)(?<key>"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[A-Za-z0-9_][\w-]*)\s*(?<separator>[=:])\s*)(?<value>"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"']+))/g;
const SECRET_KEY = /(?:key|token|secret|password|passwd|credential|auth)s?$/i;
const VOICE_KEY = /^(?:ELEVENLABS|FISH)_[A-Z0-9_]*$/;
const HEX_VALUE = /^[0-9a-f]{32,}$/i;
const STRUCTURED_DELIMITERS = /[,;}\]]/;
const PLACEHOLDER_VALUE = /^(?:<.*>|\$.*|\{.*\}|%.*|\.\.\.|x{3,}|\*+|changeme|your[-_ ].*|example.*|placeholder.*|process\.env.*|env\..*|null|undefined|true|false)$/i;

function unquote(value: string): string {
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  return value.startsWith("'") ? value.slice(1, -1) : value;
}

function isHexCredential(value: string): boolean {
  return HEX_VALUE.test(value.split(STRUCTURED_DELIMITERS, 1)[0]!);
}

function credential(key: string, value: string): boolean {
  return SECRET_KEY.test(key) || VOICE_KEY.test(key) || isHexCredential(value);
}

function assignmentValue(text: string, index: number, groups: Record<string, string>) {
  const { prefix, key, separator, value } = groups;
  const start = index + prefix.length;
  if (separator === ":") {
    const end = jsonContainerEnd(text, start);
    if (end !== undefined) return { raw: text.slice(start, end), end, container: true };
  }
  if (/^["']/.test(value)) return { raw: value, end: start + value.length, container: false };
  const next = text[start + value.length];
  if (next === "'" || next === '"' || value.endsWith("\\")) {
    const newline = text.indexOf("\n", start);
    const lineEnd = newline < 0 ? text.length : newline - Number(text[newline - 1] === "\r");
    const end = Math.max(lineEnd, shellWordEnd(text, start) ?? lineEnd);
    return { raw: text.slice(start, end), end, container: false };
  }
  const linePrefix = text.slice(text.lastIndexOf("\n", index - 1) + 1, index);
  const structured = separator === ":" || /^["']/.test(key) || /\b(?:const|let|var)\s+$/.test(linePrefix);
  const raw = structured ? value.split(STRUCTURED_DELIMITERS, 1)[0]! : value;
  return { raw, end: start + raw.length, container: false };
}

/** Locate the end of a shell word whose quotes or escapes can span a physical line. */
function shellWordEnd(text: string, start: number): number | undefined {
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && quote !== "'") {
      i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 2 : 1;
    } else if (quote) {
      if (quote === c) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/[\s;|&()<>]/.test(c)) {
      return i;
    }
  }
  return quote ? undefined : text.length;
}

function assignmentLeaks(text: string, patch = false): string[] {
  const found = new Set<string>();
  for (const { index, groups } of text.matchAll(ASSIGNMENT)) {
    const key = unquote(groups!.key);
    const { raw, container } = assignmentValue(text, index, groups!);
    const value = unquote(raw);
    const partial = value.startsWith("<redacted>") && value !== "<redacted>";
    if (!value || (!container && !partial && PLACEHOLDER_VALUE.test(value)) || !credential(key, value)) continue;
    const quoted = groups!.key !== key || raw !== value;
    // Bare lower-case identifiers in source code are often types or expressions.
    if (!patch || partial || quoted || container || isHexCredential(value) || (/^[A-Z][A-Z0-9_-]*$/.test(key) && value.length >= 4 && !/[()[\]]/.test(value))) {
      found.add("secret assigned to " + (key.match(/^[\w-]+$/)?.[0] ?? "a credential field"));
    }
  }
  return [...found];
}

// A structured credential value can itself contain arrays and objects. Scan
// through the matching delimiter so replacing it preserves the surrounding JSON.
function jsonContainerEnd(text: string, start: number): number | undefined {
  const first = text[start];
  if (first !== "{" && first !== "[") return;
  const closing = [first === "{" ? "}" : "]"];
  let quote = "";
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") closing.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (closing.pop() !== ch) return;
      if (!closing.length) return i + 1;
    }
  }
}

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function wordRe(s: string, flags: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(s)}(?![A-Za-z0-9])`, flags);
}

export function redact(input: string, ctx: IdentityContext): RedactResult {
  const counts: Record<string, number> = {};
  const bump = (k: string, n: number) => { if (n) counts[k] = (counts[k] ?? 0) + n; };
  let text = input;
  const swap = (kind: string, re: RegExp, to: string) => {
    const n = (text.match(re) ?? []).length; text = text.replace(re, to); bump(kind, n);
  };

  // Scrub a PEM block before an assignment can consume its opening delimiter.
  swap("token", PEM_PRIVATE_KEY, "<token>");
  const assignmentInput = text;
  const assignments: string[] = [];
  let end = 0;
  for (const { index, groups } of assignmentInput.matchAll(ASSIGNMENT)) {
    if (index < end) continue;
    const { prefix, key: rawKey } = groups!;
    const assignment = assignmentValue(assignmentInput, index, groups!);
    const key = unquote(rawKey), value = unquote(assignment.raw);
    if (!value || !credential(key, value) || value === "<redacted>") continue;
    const quote = assignment.raw === value ? (rawKey.startsWith('"') ? '"' : "") : assignment.raw[0];
    assignments.push(assignmentInput.slice(end, index), prefix, quote + "<redacted>" + quote);
    end = assignment.end;
    bump("secret", 1);
  }
  if (end) text = assignments.join("") + assignmentInput.slice(end);

  // Home directory, in every spelling: the literal, then the generic shapes.
  const home = ctx.home.replace(/\/+$/, "");
  if (home.length > 1) swap("home", new RegExp(escapeRe(home), "g"), "~");
  for (const re of [/\/Users\/[^/\s"'`]+/g, /\/home\/[^/\s"'`]+/g, /C:\\Users\\[^\\\s"'`]+/g]) swap("home", re, "~");

  for (const [kind, re] of SECRET_SHAPES) swap(kind, re, `<${kind}>`);
  for (const id of ctx.voiceIds) swap("voice-id", voiceRe(id, "g"), "<voice-id>");

  // Names last, longest first, word-bounded, case-insensitive.
  const names = [...new Set(ctx.names)].sort((a, b) => b.length - a.length);
  for (const name of names) swap("name", wordRe(name, "gi"), "<name>");
  if (ctx.username.length >= 4) swap("username", wordRe(ctx.username, "g"), "<user>");
  for (const h of hostForms(ctx.hostname)) swap("hostname", new RegExp(escapeRe(h), "gi"), "<host>");
  return { text, counts };
}

/** `Example-MacBook-Pro.local` → both the FQDN and the short form, longest first. Short generic names are skipped. */
function hostForms(h: string): string[] {
  const full = h.trim();
  if (full.length < 6) return [];
  const short = full.split(".")[0];
  return short.length >= 6 && short !== full ? [full, short] : [full];
}

/** What must never survive redaction. Anything listed here fails the build. */
function identityLeaks(text: string, ctx: IdentityContext): string[] {
  const out: string[] = [];
  const home = ctx.home.replace(/\/+$/, "");
  if (home.length > 1 && text.includes(home)) out.push(`home path ${home}`);
  for (const name of ctx.names) if (wordRe(name, "i").test(text)) out.push(`name "${name}"`);
  for (const id of ctx.voiceIds) if (voiceRe(id, "").test(text)) out.push("voice id");
  for (const h of hostForms(ctx.hostname)) if (new RegExp(escapeRe(h), "i").test(text)) { out.push(`hostname "${h}"`); break; }
  for (const [kind, re] of SECRET_SHAPES) {
    if (kind === "token" && new RegExp(re.source, re.flags.replace("g", "")).test(text)) { out.push("token-shaped string"); break; }
  }
  return out;
}

function voiceRe(id: string, flags: string): RegExp {
  return id.length < 8 ? wordRe(id, flags) : new RegExp(escapeRe(id), flags);
}

export function leaks(text: string, ctx: IdentityContext): string[] {
  return [...identityLeaks(text, ctx), ...assignmentLeaks(text)];
}

const EMAIL_ANY = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const NON_PERSONAL_EMAIL_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|users\.noreply\.github\.com|anthropic\.com|localhost|invalid|test)$/i;

/**
 * What a contributed diff must not carry. A diff cannot be redacted (it has to apply byte for byte), so the same
 * scrub redact() applies to a report becomes a refusal here: everything leaks() names, plus, on added lines only,
 * a secret assigned a literal value (`SERVICE_PASSWORD=hunter2`, `password: "x1y2z3"`) and an email address that is
 * not a placeholder or a no-reply form. Code that merely names a variable (`token: string`, `key = process.env.X`) passes.
 */
export function patchLeaks(patch: string, ctx: IdentityContext): string[] {
  const out = identityLeaks(patch, ctx);
  const added = patch.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++ ")).map((l) => l.slice(1));
  out.push(...assignmentLeaks(added.join("\n"), true));
  for (const line of added) {
    for (const m of line.matchAll(EMAIL_ANY)) {
      if (!NON_PERSONAL_EMAIL_DOMAIN.test(m[1])) { out.push("email address"); break; }
    }
  }
  return [...new Set(out)];
}

/**
 * The system-owned trees shared with OverlaySystem. Attestation compares
 * exactly these, and a contributed diff may touch ONLY these plus the named
 * system files: an allowlist, so a workflow file under `.github/`, a root
 * script, or anything under the user's own data is refused outright. A PR is
 * code against the system, never a copy of someone's install and never a CI
 * change riding in on a bug fix.
 */
export const SYSTEM_TREES = SYSTEM_TREE_PATHS;
export const SYSTEM_FILES = ["LIFEOS/CONSTITUTION.md", "settings.system.json"];
// A skill dir whose name starts with an underscore is the user's own private skill (the underscore decides where a skill ships, and no release
// ships one), and a nested USER/ or MEMORY/ directory is the user's data wherever it sits under a system tree.
const DIFF_DENY_INSIDE = [/^skills\/LifeOS\/install(?:\/|$)/i, /^skills\/_[^/]+(?:\/|$)/, /(^|\/)(?:USER|MEMORY)(?:\/|$)/i, /(^|\/)(?:node_modules|\.git)(?:\/|$)/i, /(^|\/)\.env/i];

/**
 * Every path a patch names. `git apply` acts on more than the `---`/`+++` headers: a pure rename, a copy, an empty
 * new file and a binary patch carry no such lines, only `diff --git a/X b/Y` and `rename|copy from|to`. All of
 * those count, so the gate and the dry-run plan see every path git will touch.
 */
export function diffPaths(patch: string): string[] {
  const paths = new Set<string>();
  const add = (raw: string, prefixed: boolean) => {
    if (!raw || raw === "/dev/null") return;
    let path = raw;
    if (raw.startsWith('"')) {
      if (!/^"(?:\\(?:[abfnrtv"\\]|[0-3][0-7]{2})|[^"\\])*"$/.test(raw)) {
        paths.add(raw);
        return;
      }
      // Git quotes non-ASCII UTF-8 bytes in octal and uses C escapes for special characters.
      const escaped: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92 };
      const bytes = [...raw.slice(1, -1).matchAll(/\\([0-3][0-7]{2}|.)|([^\\]+)/g)]
        .map(([, escape, literal]) => escape ? Buffer.from([escaped[escape] ?? parseInt(escape, 8)]) : Buffer.from(literal));
      path = Buffer.concat(bytes).toString("utf8");
    }
    paths.add(prefixed ? path.replace(/^[ab]\//, "") : path);
  };
  for (const m of patch.matchAll(/^(?:\+\+\+|---) ([^\t\r\n]+)(?:\t[^\r\n]*)?\r?$/gm)) add(m[1], true);
  for (const m of patch.matchAll(/^diff --git ("(?:\\.|[^"\\])*"|a\/.+?) ("(?:\\.|[^"\\])*"|b\/.+?)\r?$/gm)) {
    add(m[1], true);
    add(m[2], true);
  }
  for (const m of patch.matchAll(/^(?:rename|copy) (?:from|to) (.+?)\r?$/gm)) add(m[1], false);
  return [...paths];
}

/** A binary patch hides its content from the leak scan, so a contribution never carries one. */
export function diffHasBinary(patch: string): boolean {
  return /^(?:GIT binary patch|Binary files )/m.test(patch);
}

/** The paths git actually staged after the patch was applied (NUL-separated `--name-only --no-renames` output) that a contribution may not carry. */
export function stagedDenied(nameOnlyZ: string, prefix = ""): string[] {
  // Public issue report-pr-system-diff: the public repo nests the payload under a prefix (`LifeOS/install`), and the
  // patch is applied with `git apply --directory=<prefix>`. With a prefix, any staged path outside it is denied
  // outright, and a path inside it is judged by the same allowlist as an install-relative path.
  const root = prefix.replace(/^\/+|\/+$/g, "");
  return nameOnlyZ.split("\0").filter(Boolean).filter((p) => {
    if (!root) return !diffAllowed(p);
    return !p.startsWith(root + "/") || !diffAllowed(p.slice(root.length + 1));
  });
}

export function diffAllowed(path: string): boolean {
  if (/[\\\x00-\x1f\uFFFD]/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) return false;
  if (SYSTEM_FILES.includes(path)) return true;
  if (DIFF_DENY_INSIDE.some((re) => re.test(path))) return false;
  return SYSTEM_TREES.some((t) => path.startsWith(t + "/"));
}

export function diffDenied(patch: string): string[] {
  return diffPaths(patch).filter((p) => !diffAllowed(p));
}
