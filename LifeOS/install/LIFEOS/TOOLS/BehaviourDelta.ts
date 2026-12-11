#!/usr/bin/env bun
/**
 * BehaviourDelta — lists what a change does, read from the diff and never from what its author says it did
 * (ISASystem.md § Behaviour delta).
 *
 *   bun LIFEOS/TOOLS/BehaviourDelta.ts <base> [<head>] [--repo DIR] [--json] [--preserve] [-- <path> ...]
 *
 * With no <head> the working copy is compared. --preserve exits 1 while any delta remains, which is how a change
 * that claims to change nothing is held to it. Comments, whitespace and type annotations are never deltas.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Kind = "value" | "structure" | "text" | "instruction" | "test" | "file";
export const KINDS: readonly Kind[] = ["value", "structure", "text", "instruction", "test", "file"];
export interface Delta { file: string; kind: Kind; where: string; before: string | null; after: string | null }

const CODE = /\.(m|c)?(t|j)sx?$/;
const JSON_FILE = /\.jsonc?$/;
const YAML_FILE = /\.ya?ml$/;
const INSTRUCTION = /(^|\/)(CONSTITUTION|PREFERENCES|DA_IDENTITY|SKILL)\.md$|(^|\/)(Intents|agents|commands)\/[^/]+\.md$/;
const TEST = /\.(test|spec|fixture)\.[a-z]+$|(^|\/)(tests?|__tests__|fixtures?|evidence|proof)\//;
/** Records and content: what a change to them says is read by people, never run. */
const RECORD = /\.(md|markdown|txt|png|jpe?g|gif|webp|svg|ico|mp4|mov|webm|mp3|wav|m4a|pdf|ttf|otf|woff2?)$|(^|\/)(CHANGELOG|LICENSE)[^/]*$|(^|\/)\.git(ignore|attributes)$|(^|\/)ISA\.html$/i;
/** JSON and YAML keys whose values describe rather than configure. */
const DESCRIPTIVE = new Set(["note", "notes", "description", "comment", "_comment", "$comment", "about"]);
/** A string literal this short with no space reads as a value (a mode, a key, a path), not as prose. */
const SHORT = 40;

function git(repo: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

/** A file's text at a revision, or in the working copy when rev is null; null when it does not exist there. */
function readAt(repo: string, rev: string | null, path: string): string | null {
  if (rev === INDEX) { const r = git(repo, ["show", `:${path}`]); return r.ok ? r.out : null; }
  if (rev === null) { const p = join(repo, path); return existsSync(p) ? readFileSync(p, "utf8") : null; }
  const r = git(repo, ["show", `${rev}:${path}`]);
  return r.ok ? r.out : null;
}

interface Change { status: string; path: string; from?: string }

/** Pass as head to compare the base with what is staged in the index. */
export const INDEX = ":index";

function changedFiles(repo: string, base: string, head: string | null, paths: string[]): Change[] {
  const spec = paths.length ? ["--", ...paths] : [];
  const d = git(repo, ["diff", "--name-status", "-z", "-M", ...(head === INDEX ? ["--cached", base] : [base, ...(head ? [head] : [])]), ...spec]);
  if (!d.ok) throw new Error(`git diff ${base} ${head ?? "(working copy)"} failed`);
  const parts = d.out.split("\0").filter(Boolean), out: Change[] = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (status.startsWith("R") || status.startsWith("C")) { const from = parts[i++], path = parts[i++]; out.push({ status: status[0], path, from }); }
    else out.push({ status: status[0], path: parts[i++] });
  }
  if (head === null) {
    const fresh = git(repo, ["ls-files", "--others", "--exclude-standard", "-z", ...spec]);
    for (const p of fresh.out.split("\0").filter(Boolean)) out.push({ status: "A", path: p });
  }
  return out;
}

const clip = (s: string | null, n = 400): string | null => (s === null ? null : s.length > n ? s.slice(0, n) + "…" : s);

// ── code ────────────────────────────────────────────────────────────────────────────────────────────────

const transpilers = new Map<string, InstanceType<typeof Bun.Transpiler>>();
function normalizeCode(path: string, src: string): string[] | null {
  const ext = path.match(CODE)?.[0] ?? ".ts";
  const loader = ext.endsWith("tsx") ? "tsx" : ext.endsWith("jsx") ? "jsx" : ext.includes("t") ? "ts" : "js";
  let t = transpilers.get(loader);
  if (!t) { t = new Bun.Transpiler({ loader, trimUnusedImports: false, deadCodeElimination: false }); transpilers.set(loader, t); }
  try { return t.transformSync(src).split("\n").map((l) => l.trim()).filter(Boolean); } catch { return null; }
}

/** Line diff as hunks of removed and added lines (common prefix and suffix trimmed, LCS in between). */
export function hunks(a: string[], b: string[]): { before: string[]; after: string[] }[] {
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length; while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(s, ea), B = b.slice(s, eb);
  if (!A.length && !B.length) return [];
  if (A.length * B.length > 6_000_000) return [{ before: A, after: B }]; // too large to align: one hunk, still a delta
  const n = A.length, m = B.length, L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: { before: string[]; after: string[] }[] = [];
  let cur: { before: string[]; after: string[] } | null = null, i = 0, j = 0;
  const flush = () => { if (cur && (cur.before.length || cur.after.length)) out.push(cur); cur = null; };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { flush(); i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { (cur ??= { before: [], after: [] }).after.push(B[j++]); }
    else { (cur ??= { before: [], after: [] }).before.push(A[i++]); }
  }
  flush();
  return out;
}

const LITERAL = /(["'`])(?:\\.|(?!\1)[^\\])*\1|\b\d+(?:\.\d+)?\b/g;
/** A hunk whose only differences are literals is a value or a text change; anything else is structure. */
function codeKind(before: string, after: string): "value" | "structure" | "text" {
  if (!before || !after) return "structure";
  if (before.replace(LITERAL, "L") !== after.replace(LITERAL, "L")) return "structure";
  const la = before.match(LITERAL) ?? [], lb = after.match(LITERAL) ?? [];
  const differing = la.flatMap((x, k) => (x === lb[k] ? [] : [x, lb[k]]));
  return differing.some((x) => /^\d/.test(x) || (x.length - 2 <= SHORT && !/\s/.test(x))) ? "value" : "text";
}

function codeDeltas(file: string, before: string, after: string, isTest: boolean): Delta[] {
  const a = normalizeCode(file, before), b = normalizeCode(file, after);
  if (!a || !b) return before === after ? [] : [{ file, kind: isTest ? "test" : "structure", where: "unparsed", before: null, after: null }];
  return hunks(a, b).map((h) => {
    const bt = h.before.join("\n"), at = h.after.join("\n");
    return { file, kind: isTest ? "test" : codeKind(bt, at), where: "", before: bt || null, after: at || null };
  });
}

// ── data ────────────────────────────────────────────────────────────────────────────────────────────────

function parseData(file: string, src: string): unknown {
  if (YAML_FILE.test(file)) return Bun.YAML.parse(src);
  return JSON.parse(src.replace(/^\s*\/\/.*$/gm, ""));
}

function dataKind(key: string, a: unknown, b: unknown): Kind {
  if (DESCRIPTIVE.has(key)) return "text";
  const prose = (v: unknown) => typeof v === "string" && (v.length > SHORT || /\s/.test(v));
  return prose(a) || prose(b) ? "text" : "value";
}

function treeDeltas(file: string, a: unknown, b: unknown, path: string, out: Delta[], isTest: boolean): void {
  const obj = (v: unknown) => v !== null && typeof v === "object";
  if (Array.isArray(a) && Array.isArray(b)) {
    // Lists are aligned by element, so one inserted or removed entry is one delta, not a shifted index for every later one.
    const sa = a.map((x) => JSON.stringify(x)), sb = b.map((x) => JSON.stringify(x));
    for (const h of hunks(sa, sb)) {
      if (h.before.length === h.after.length) { h.before.forEach((x, k) => treeDeltas(file, JSON.parse(x), JSON.parse(h.after[k]), `${path}[]`, out, isTest)); continue; }
      for (let k = 0; k < Math.max(h.before.length, h.after.length); k++) out.push({ file, kind: isTest ? "test" : "value", where: `${path}[]`, before: h.before[k] ?? null, after: h.after[k] ?? null });
    }
    return;
  }
  if (obj(a) && obj(b) && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a as object), kb = Object.keys(b as object);
    for (const k of new Set([...ka, ...kb])) treeDeltas(file, (a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], path ? `${path}.${k}` : k, out, isTest);
    return;
  }
  if (JSON.stringify(a) === JSON.stringify(b)) return;
  const key = path.split(".").pop() ?? "";
  const show = (v: unknown) => (v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));
  out.push({ file, kind: isTest ? "test" : dataKind(key, a, b), where: path, before: show(a), after: show(b) });
}

// ── instructions ────────────────────────────────────────────────────────────────────────────────────────

function sentences(md: string): string[] {
  return md.replace(/<!--[\s\S]*?-->/g, "").split("\n").flatMap((l) => l.trim().split(/(?<=[.!?])\s+/)).map((s) => s.trim()).filter((s) => /[A-Za-z0-9]/.test(s));
}

function instructionDeltas(file: string, before: string, after: string): Delta[] {
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = count(sentences(before)), cb = count(sentences(after));
  const gone: string[] = [], added: string[] = [];
  for (const [s, n] of ca) for (let k = (cb.get(s) ?? 0); k < n; k++) gone.push(s);
  for (const [s, n] of cb) for (let k = (ca.get(s) ?? 0); k < n; k++) added.push(s);
  const out: Delta[] = [];
  for (let k = 0; k < Math.max(gone.length, added.length); k++) out.push({ file, kind: "instruction", where: "", before: gone[k] ?? null, after: added[k] ?? null });
  return out;
}

// ── one file, the whole change ──────────────────────────────────────────────────────────────────────────

export function fileDeltas(file: string, before: string | null, after: string | null): Delta[] {
  const isTest = TEST.test(file);
  if (INSTRUCTION.test(file)) return instructionDeltas(file, before ?? "", after ?? "");
  if (RECORD.test(file)) return [];
  if (before === null || after === null) return [{ file, kind: isTest ? "test" : "file", where: before === null ? "added" : "deleted", before: null, after: null }];
  if (before === after) return [];
  if (CODE.test(file)) return codeDeltas(file, before, after, isTest);
  if (JSON_FILE.test(file) || YAML_FILE.test(file)) {
    let a: unknown, b: unknown;
    try { a = parseData(file, before); b = parseData(file, after); } catch { return [{ file, kind: isTest ? "test" : "value", where: "unparsed", before: null, after: null }]; }
    const out: Delta[] = []; treeDeltas(file, a, b, "", out, isTest); return out;
  }
  return [{ file, kind: isTest ? "test" : "file", where: "modified", before: null, after: null }];
}

export function deltas(repo: string, base: string, head: string | null = null, paths: string[] = []): Delta[] {
  const out: Delta[] = [];
  for (const c of changedFiles(repo, base, head, paths)) {
    const before = c.status === "A" ? null : readAt(repo, base, c.from ?? c.path);
    const after = c.status === "D" ? null : readAt(repo, head, c.path);
    if (c.from && before !== null && before === after) { if (CODE.test(c.path) && !TEST.test(c.path)) out.push({ file: c.path, kind: "file", where: `renamed from ${c.from}`, before: null, after: null }); continue; }
    out.push(...fileDeltas(c.path, before, after));
  }
  return out;
}

export function counts(ds: Delta[]): Record<Kind, number> {
  const c = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<Kind, number>;
  for (const d of ds) c[d.kind]++;
  return c;
}

/** The trailer a commit carries: counts by kind, written from the diff. */
export function trailer(ds: Delta[]): string {
  const c = counts(ds);
  return ds.length ? `Behaviour-Delta: ${KINDS.filter((k) => c[k]).map((k) => `${c[k]} ${k}`).join(", ")}` : "Behaviour-Delta: none";
}

export function render(ds: Delta[], limit = 200): string {
  const line = (s: string | null) => (s === null ? "∅" : clip(s.replace(/\s*\n\s*/g, " ⏎ "), 160));
  const rows = ds.slice(0, limit).map((d) => `${d.kind.padEnd(11)} ${d.file}${d.where ? ` [${d.where}]` : ""}\n            - ${line(d.before)}\n            + ${line(d.after)}`);
  if (ds.length > limit) rows.push(`… ${ds.length - limit} more`);
  return [trailer(ds), ...rows].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2), sep = argv.indexOf("--");
  const head = sep < 0 ? argv : argv.slice(0, sep), paths = sep < 0 ? [] : argv.slice(sep + 1);
  const flag = (f: string) => { const i = head.indexOf(f); if (i < 0) return false; head.splice(i, 1); return true; };
  const opt = (f: string) => { const i = head.indexOf(f); if (i < 0) return null; const v = head[i + 1]; head.splice(i, 2); return v; };
  const json = flag("--json"), preserve = flag("--preserve"), repo = opt("--repo") ?? process.cwd();
  if (!head.length || head.length > 2 || head.some((h) => h.startsWith("--"))) {
    console.error("usage: bun LIFEOS/TOOLS/BehaviourDelta.ts <base> [<head>] [--repo DIR] [--json] [--preserve] [-- <path> ...]");
    process.exit(2);
  }
  const ds = deltas(repo, head[0], head[1] ?? null, paths);
  console.log(json ? JSON.stringify({ counts: counts(ds), deltas: ds }) : render(ds));
  process.exit(preserve && ds.length ? 1 : 0);
}
