import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./render.ts";
import type { WriteAction } from "./render.ts";

/**
 * Vault-to-USER migration planning. Pure functions except verifyWritten, which only reads.
 * The CLI (tools/MigrateVault.ts) does the I/O. Content is never dropped: every input path gets
 * exactly one row, either mapped, archived verbatim, or listed as excluded.
 */

export interface MapRule {
  /** Vault-relative glob (`**` and `*` only) or an exact path. */
  from: string;
  /** USER-relative directory. */
  to: string;
  mode: "verbatim" | "provenance";
}

export interface VaultMap {
  schema: 1;
  source_commit: string;
  /** Prefix used inside `source_paths` so the real vault name never has to appear in public code. */
  source_label: string;
  rules: MapRule[];
  exclude: string[];
  archive_rest_to: string;
}

export interface MoveRow {
  src: string;
  dest: string;
  sha256_src: string;
  sha256_dest_body: string;
  rule: number | "archive" | "excluded";
  action: WriteAction | "excluded";
  /**
   * How the destination is produced. Not a manifest column. A provenance rule only rewrites `.md`
   * files; every other file under a provenance rule is copied verbatim (its body hash is then the
   * whole-file hash, so sha256_src === sha256_dest_body marks it in the manifest).
   */
  mode?: "verbatim" | "provenance";
}

export function sha256Bytes(b: Uint8Array): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(b);
  return h.digest("hex");
}

const hasGlob = (p: string) => p.includes("*");

/** Convert a glob (`**`, `*`) to an anchored RegExp. `**` + `/` may match zero directories. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 3;
    } else if (glob.startsWith("**", i)) {
      re += ".*";
      i += 2;
    } else if (glob[i] === "*") {
      re += "[^/]*";
      i += 1;
    } else {
      re += glob[i].replace(/[.+?^${}()|[\]\\/-]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp("^" + re + "$");
}

interface Matcher {
  test(path: string): boolean;
  /** Part of `path` kept below the pattern's fixed prefix. */
  remainder(path: string): string;
}

function matcher(pattern: string): Matcher {
  if (!hasGlob(pattern)) {
    return {
      test: (p) => p === pattern,
      remainder: (p) => p.slice(p.lastIndexOf("/") + 1),
    };
  }
  const re = globToRegExp(pattern);
  const star = pattern.indexOf("*");
  const prefix = pattern.slice(0, pattern.lastIndexOf("/", star) + 1);
  return { test: (p) => re.test(p), remainder: (p) => p.slice(prefix.length) };
}

function safeDest(dir: string, remainder: string, src: string): string {
  const dest = (dir.replace(/\/+$/, "") + "/" + remainder).replace(/^\/+/, (m) => {
    throw new Error(`destination for ${src} is absolute: ${m}${dir}`);
  });
  if (/^[A-Za-z]:/.test(dest) || dest.includes("\\")) throw new Error(`destination for ${src} is not a plain relative path: ${dest}`);
  if (dest.split("/").some((s) => s === ".." || s === "." || s === "")) {
    throw new Error(`destination for ${src} has a ".", ".." or empty path segment: ${dest}`);
  }
  return dest;
}

/**
 * Plan one row per input file. Exclusions are checked first, then the first matching rule,
 * else the file goes to `archive_rest_to` keeping its full path. `sha256_*` are filled by the CLI;
 * `action` is "create" until the CLI compares with what is on disk.
 */
export function planMigration(files: string[], map: VaultMap): MoveRow[] {
  const excl = map.exclude.map(matcher);
  const rules = map.rules.map((r) => ({ r, m: matcher(r.from) }));
  for (const [what, dir] of [["archive_rest_to", map.archive_rest_to], ...map.rules.map((r, i) => [`rules[${i}].to`, r.to])]) {
    if (dir.replace(/\/+$/, "") === "" || dir === ".") throw new Error(`${what} must be a non-empty USER-relative directory, got "${dir}"`);
  }
  const seen = new Map<string, string>();
  return files.map((src) => {
    if (excl.some((m) => m.test(src))) {
      return { src, dest: "", sha256_src: "", sha256_dest_body: "", rule: "excluded", action: "excluded" } as MoveRow;
    }
    const idx = rules.findIndex(({ m }) => m.test(src));
    const dest =
      idx >= 0
        ? safeDest(rules[idx].r.to, rules[idx].m.remainder(src), src)
        : safeDest(map.archive_rest_to, src, src);
    const key = dest.toLowerCase(); // case-insensitive file systems would merge these
    const prev = seen.get(key);
    if (prev !== undefined) throw new Error(`destination collision: ${prev} and ${src} both map to ${dest} (compared case-insensitively)`);
    seen.set(key, src);
    const mode = idx >= 0 && rules[idx].r.mode === "provenance" && src.endsWith(".md") ? "provenance" : "verbatim";
    return { src, dest, sha256_src: "", sha256_dest_body: "", rule: idx >= 0 ? idx : "archive", action: "create", mode } as MoveRow;
  });
}

// ---- frontmatter ----------------------------------------------------------------------------

const BOM = "﻿";

interface Split {
  bom: string;
  /** Lines of the frontmatter between the fences, each with its terminator. Null when absent. */
  fm: string[] | null;
  openLine: string;
  closeLine: string;
  body: string;
}

const FM_KEY = /^(?:"[^"]*"|'[^']*'|[\p{L}\p{N}_][\p{L}\p{N}_ .-]*):(\s|$)/u;

function lineEnd(text: string, from: number): number {
  const i = text.indexOf("\n", from);
  return i < 0 ? text.length : i + 1;
}

function split(text: string): Split {
  const bom = text.startsWith(BOM) ? BOM : "";
  const t = text.slice(bom.length);
  const none: Split = { bom, fm: null, openLine: "", closeLine: "", body: t };
  const e0 = lineEnd(t, 0);
  const open = t.slice(0, e0);
  if (!/^---[ \t]*\r?\n$/.test(open)) return none;
  const fm: string[] = [];
  let hasKey = false;
  for (let pos = e0; pos < t.length; ) {
    const e = lineEnd(t, pos);
    const line = t.slice(pos, e);
    if (/^(---|\.\.\.)[ \t]*\r?\n?$/.test(line)) {
      if (!hasKey) return none; // no key line at all: a horizontal rule, not frontmatter
      return { bom, fm, openLine: open, closeLine: line, body: t.slice(e) };
    }
    // Anything that is not YAML-shaped means this was a horizontal rule, not frontmatter.
    if (!/^\s*$|^#|^[ \t]|^-([ \t]|\r?\n?$)/.test(line) && !FM_KEY.test(line)) return none;
    if (FM_KEY.test(line)) hasKey = true;
    fm.push(line);
    pos = e;
  }
  return none;
}

/** The text below the frontmatter (the whole text when there is none), without a leading BOM. */
export function bodyOf(text: string): string {
  return split(text).body;
}

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
const KEY_RE = /^("[^"]*"|'[^']*'|[\p{L}\p{N}_][\p{L}\p{N}_ .-]*):(\s|$)/u;
const keyOf = (line: string) => {
  const k = KEY_RE.exec(line)?.[1];
  return k === undefined ? undefined : unquote(k);
};
const fmtValue = (v: string) => (/^[A-Za-z0-9_./ -]+$/.test(v) && v === v.trim() ? v : JSON.stringify(v));

/**
 * Add or merge provenance keys. Existing lines and keys keep their order; a key we add that already
 * exists has its line replaced (source_paths: existing items are kept and ours appended if absent).
 * Everything below the closing fence is byte-for-byte unchanged.
 */
export function withProvenance(body: string, src: string, commit: string, label: string, date: string): string {
  return build(body, src, commit, label, date).text;
}

/**
 * True when the file's existing `source_paths` value is not a shape we can safely extend (flow
 * list with a trailing comment, multi-line flow list, mapping, quoted scalar, ...). The caller
 * should copy such a file verbatim: withProvenance leaves that line untouched and adds nothing for it.
 */
export function hasProvenanceConflict(body: string, src: string, commit: string, label: string, date: string): boolean {
  return build(body, src, commit, label, date).conflict;
}

function build(body: string, src: string, commit: string, label: string, date: string): { text: string; conflict: boolean } {
  let conflict = false;
  const s = split(body);
  const eol = s.fm ? (/\r\n$/.test(s.openLine) ? "\r\n" : "\n") : "\n";
  const ours = fmtValue(`${label}/${src}`);
  const scalars: [string, string][] = [
    ["migrated_from_commit", commit],
    ["migrated", date],
  ];

  let lines = s.fm ? [...s.fm] : [];
  const withEol = (l: string) => (/\n$/.test(l) ? l : l + eol); // fm lines always end in \n; guard anyway

  // source_paths
  const spIdx = lines.findIndex((l) => keyOf(l) === "source_paths");
  if (spIdx < 0) {
    lines.push(`source_paths: [${ours}]${eol}`);
  } else {
    const line = lines[spIdx];
    const m = /^source_paths:[ \t]*(.*?)(\r?\n?)$/.exec(line);
    const inline = m ? m[1] : "?";
    if (/^\[[^\[\]{}#]*\]$/.test(inline)) {
      const items = inline.slice(1, -1).split(",").map(unquote).filter(Boolean);
      if (!items.includes(`${label}/${src}`)) {
        const raw = inline.slice(1, -1).trim();
        lines[spIdx] = `source_paths: [${raw ? raw + ", " : ""}${ours}]${m![2] || eol}`;
      }
    } else if (inline === "") {
      // Block list: every following indented line must be `  - item`. Anything else is a conflict.
      let j = spIdx + 1;
      const items: string[] = [];
      let indent: string | null = null;
      while (j < lines.length && (/^[ \t]/.test(lines[j]) || /^-([ \t]|\r?\n?$)/.test(lines[j]))) {
        const im = /^([ \t]*)-[ \t]+(\S.*?)\r?\n?$/.exec(lines[j]);
        if (!im || /\s#/.test(im[2]) || (indent !== null && im[1] !== indent)) {
          conflict = true;
          break;
        }
        items.push(unquote(im[2]));
        indent = im[1];
        j++;
      }
      if (!conflict && !items.includes(`${label}/${src}`)) lines.splice(j, 0, `${indent ?? "  "}- ${ours}${eol}`);
    } else {
      conflict = true; // scalar, block scalar, anchor, mapping, quoted...: leave the line as it is
    }
  }

  for (const [k, v] of scalars) {
    const i = lines.findIndex((l) => keyOf(l) === k);
    const nl = `${k}: ${fmtValue(v)}${eol}`;
    if (i < 0) lines.push(nl);
    else {
      let j = i + 1; // drop indented continuation lines of the replaced scalar
      while (j < lines.length && /^[ \t]+\S|^-[ \t]/.test(lines[j])) j++;
      lines.splice(i, j - i, nl);
    }
  }
  lines = lines.map(withEol);

  const open = s.fm ? s.openLine : `---${eol}`;
  const close = s.fm ? s.closeLine : `---${eol}`;
  return { text: s.bom + open + lines.join("") + close + s.body, conflict };
}

// ---- manifest -------------------------------------------------------------------------------

export const CSV_HEADER = "src,dest,sha256_src,sha256_dest_body,rule,action";

const csvField = (v: string | number) => {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** RFC 4180: CRLF line endings, fields with comma, quote or newline are quoted. */
export function toCsv(rows: MoveRow[]): string {
  const out = [CSV_HEADER];
  for (const r of rows) {
    out.push([r.src, r.dest, r.sha256_src, r.sha256_dest_body, r.rule, r.action].map(csvField).join(","));
  }
  return out.join("\r\n") + "\r\n";
}

/**
 * Re-read each destination this run created or confirmed unchanged and compare its body hash.
 * Returns the paths that are missing or differ. `skip-edited` and `excluded` rows are not checked.
 */
export function verifyWritten(userDir: string, rows: MoveRow[]): string[] {
  const bad: string[] = [];
  for (const r of rows) {
    if (r.action !== "create" && r.action !== "update" && r.action !== "unchanged") continue;
    try {
      const bytes = readFileSync(join(userDir, r.dest));
      const got = r.mode === "provenance" ? sha256(bodyOf(bytes.toString("utf8"))) : sha256Bytes(bytes);
      if (got !== r.sha256_dest_body) bad.push(r.dest);
    } catch {
      bad.push(r.dest);
    }
  }
  return bad;
}
