#!/usr/bin/env bun
/**
 * @version 1.0.0.1
 * Replaced — what this install replaced or retired, and the list every session loads.
 *
 * WHY: a replacement recorded only in files a session reads on demand, or in memory no longer loaded per prompt,
 * never reaches the model, and the old tool's config left on disk reads as live; so a session describes the
 * principal's setup in terms of a tool already replaced, and the principal corrects the same thing again and again.
 *
 * One register, LIFEOS/USER/CONFIG/replaced.json (USER data, plain JSON), says what was replaced by what, where and
 * since when. Its readers:
 *   - LoadMemory injects rosterText() into every prompt on every door, so the old name is never taken for current.
 *   - check() (run by /ic, section replaced-live) finds leftovers of a replaced thing still on this machine, and
 *     hot-layer memory entries that record a replacement the register lacks, so the next one cannot strand in a
 *     store sessions do not load.
 * The retired projects are read from LIFEOS/USER/PROJECTS_RETIRED.md, their one home, never copied here.
 *
 * A missing register is a blank install: an empty list, never an error. A malformed one loads nothing and is
 * reported by check().
 *
 * CLI:
 *   bun Replaced.ts list [--json]     the rows
 *   bun Replaced.ts roster            the text every session loads
 *   bun Replaced.ts check [--json]    leftovers on this machine and unrecorded replacements; exit 1 on a finding
 *   bun Replaced.ts add --old NAME [--now NAME] [--role R] [--since YYYY-MM-DD] [--where W] [--note N]
 *                       [--token REGEX] [--residue PATH]... [--host NAME]...
 */
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { invariant } from "./Invariant";
import { getClaudeDir } from "./Paths";

export interface ReplacedRow {
  /** The name that is no longer current. */
  old: string;
  /** What replaced it; absent or null when it was retired with no successor. */
  now?: string | null;
  /** The job it did ("keyboard layer"), so a question about the job finds the row. */
  role?: string;
  since?: string;
  /** Where the replacement holds, in words ("the desktop and the laptop"). */
  where?: string;
  note?: string;
  /** Case-insensitive regex that finds the old name in text; the escaped name when absent. */
  token?: string;
  /** Paths that exist only as leftovers once the old thing is gone ("~/..." allowed). */
  residue?: string[];
  /** Host names where the replacement holds; absent means every machine. Leftovers are checked only there. */
  hosts?: string[];
}
export interface Register { rows: ReplacedRow[]; reviewed: string[]; errors: string[] }

export const ROSTER_MAX_ROWS = 24;
export const ROSTER_MAX_CHARS = 2400;
const FIELD_MAX = 200;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A memory entry that states a replacement or a retirement. */
export const STATES_REPLACEMENT = /\b(?:replac(?:ed|es|ing)|retir(?:ed|es)|uninstalled|no longer|supersed(?:ed|es)|killed off|deprecated)\b/i;

export function registerPath(): string {
  return process.env.LIFEOS_REPLACED_FILE || join(getClaudeDir(), "LIFEOS", "USER", "CONFIG", "replaced.json");
}
export function retiredProjectsPath(): string {
  return process.env.LIFEOS_RETIRED_PROJECTS_FILE || join(getClaudeDir(), "LIFEOS", "USER", "PROJECTS_RETIRED.md");
}

/** One field as a single plain line: no angle brackets (it is injected into a context block), no control characters. */
export function plain(v: unknown, max = FIELD_MAX): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\x00-\x1f\x7f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c);

/** The row's finder, or null when its token is not a valid regex. */
export function tokenOf(row: ReplacedRow): RegExp | null {
  try { return new RegExp(row.token && row.token.trim() ? row.token : escapeRe(row.old), "i"); } catch { return null; }
}

/** Read the register. Never throws: a missing file is an empty register, a malformed one is empty with errors. */
export function load(path = registerPath()): Register {
  if (!existsSync(path)) return { rows: [], reviewed: [], errors: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch (e) {
    return { rows: [], reviewed: [], errors: [`${path}: not valid JSON (${(e as Error).message})`] };
  }
  const src = parsed as { rows?: unknown; reviewed?: unknown };
  if (!Array.isArray(src?.rows)) return { rows: [], reviewed: [], errors: [`${path}: no "rows" array`] };
  const errors: string[] = [];
  const rows: ReplacedRow[] = [];
  const seen = new Set<string>();
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);
  src.rows.forEach((raw, i) => {
    const r = (raw ?? {}) as ReplacedRow;
    const old = plain(r.old, 80);
    if (!old) { errors.push(`row ${i + 1}: no "old" name`); return; }
    if (seen.has(old.toLowerCase())) { errors.push(`row ${i + 1}: "${old}" is listed twice`); return; }
    const row: ReplacedRow = { old };
    if (typeof r.now === "string" && plain(r.now, 80)) row.now = plain(r.now, 80);
    for (const k of ["role", "where", "note"] as const) if (plain(r[k])) row[k] = plain(r[k]);
    if (typeof r.since === "string") { if (DAY_RE.test(r.since)) row.since = r.since; else errors.push(`"${old}": since must be YYYY-MM-DD`); }
    if (typeof r.token === "string" && r.token.trim()) row.token = r.token;
    if (!tokenOf(row)) { errors.push(`"${old}": token is not a valid regex`); return; }
    if (strings(r.residue).length) row.residue = strings(r.residue);
    if (strings(r.hosts).length) row.hosts = strings(r.hosts);
    seen.add(old.toLowerCase());
    rows.push(row);
  });
  const reviewed = strings(src.reviewed).filter((x) => x.trim().length >= 8);
  return { rows, reviewed, errors };
}

/** The retired projects' names, from the first bold cell of each table row in PROJECTS_RETIRED.md. Never throws. */
export function retiredProjects(path = retiredProjectsPath()): string[] {
  try {
    if (!existsSync(path)) return [];
    const names = [...readFileSync(path, "utf8").matchAll(/^\|\s*\*\*([^*|]+)\*\*/gm)].map((m) => plain(m[1], 60)).filter(Boolean);
    return [...new Set(names)];
  } catch { return []; }
}

/** One roster line. */
export function rosterLine(r: ReplacedRow): string {
  const parts = [r.now ? `${r.old} → ${r.now}` : `${r.old}: retired, nothing replaced it`];
  if (r.role) parts.push(r.role);
  if (r.where) parts.push(r.where);
  if (r.since) parts.push(`since ${r.since}`);
  if (r.note) parts.push(r.note);
  return `- ${parts.join(" · ")}`;
}

export const ROSTER_HEAD = "Replaced or retired on this install. The old name is never the current one: answer with the new one, and read any file, config or doc default of the old one as leftovers.";

/** The text every session loads, inside both caps; rows that do not fit are counted, never dropped silently. */
export function rosterText(reg: Register = load(), projects: string[] = retiredProjects()): string {
  if (!reg.rows.length && !projects.length) return "";
  const lines: string[] = [];
  const more = (n: number): string => `- +${n} more: bun LIFEOS/TOOLS/Replaced.ts list`;
  const tail = projects.length ? `Retired projects, none live: ${projects.join(", ")} (LIFEOS/USER/PROJECTS_RETIRED.md).`.slice(0, 700) : "";
  for (let i = 0; i < reg.rows.length; i++) {
    const line = rosterLine(reg.rows[i]!);
    const size = [ROSTER_HEAD, ...lines, line, tail].join("\n").length + more(1).length + 1;
    if (lines.length >= ROSTER_MAX_ROWS || size > ROSTER_MAX_CHARS) { lines.push(more(reg.rows.length - i)); break; }
    lines.push(line);
  }
  return [ROSTER_HEAD, ...lines, ...(tail ? [tail] : [])].join("\n");
}

export const thisHost = (): string => hostname().replace(/\.local$/i, "");
const expand = (p: string): string => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);
/** True when something is at the path, a dangling link included. */
function present(p: string): boolean { try { lstatSync(p); return true; } catch { return false; } }

/** The entries of a hot-layer memory file (one per line after the BEGIN ENTRIES marker). Never throws. */
export function memoryEntries(path: string): string[] {
  try {
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, "utf8");
    const at = raw.indexOf("BEGIN ENTRIES");
    return (at < 0 ? raw : raw.slice(at)).split("\n").map((l) => l.trim()).filter((l) => /^[A-Z]+: /.test(l));
  } catch { return []; }
}

export interface CheckResult { rows: number; residueChecked: number; memoryEntries: number; findings: string[] }

/**
 * What is wrong now: a malformed register, a leftover of a replaced thing on this machine, the roster over its cap,
 * or a memory entry that records a replacement no row covers. Reads only.
 */
export function check(opts: { register?: Register; host?: string; memoryFiles?: string[]; projects?: string[] } = {}): CheckResult {
  const reg = opts.register ?? load();
  const host = (opts.host ?? thisHost()).toLowerCase();
  const root = getClaudeDir();
  const files = opts.memoryFiles ?? [
    join(root, "LIFEOS", "USER", "PRINCIPAL", "PRINCIPAL_MEMORY.md"),
    join(root, "LIFEOS", "USER", "DIGITAL_ASSISTANT", "DA_MEMORY.md"),
  ];
  const findings = reg.errors.map((e) => `register: ${e}`);
  let residueChecked = 0;
  for (const r of reg.rows) {
    if (r.hosts && !r.hosts.some((h) => h.toLowerCase() === host)) continue;
    const how = (r.now ? `replaced by ${r.now}` : "retired") + (r.since ? ` ${r.since}` : "");
    for (const p of r.residue ?? []) {
      residueChecked++;
      if (present(expand(p))) findings.push(`leftover of ${r.old} still on this machine: ${p} (${how}); remove it or move it aside`);
    }
  }
  const projects = opts.projects ?? retiredProjects();
  const covers = [...reg.rows.map(tokenOf).filter((t): t is RegExp => t !== null), ...projects.map((p) => new RegExp(escapeRe(p), "i"))];
  const reviewed = reg.reviewed.map((s) => s.toLowerCase());
  let entries = 0;
  for (const f of files) {
    for (const e of memoryEntries(f)) {
      entries++;
      if (!STATES_REPLACEMENT.test(e)) continue;
      if (covers.some((t) => t.test(e))) continue;
      if (reviewed.some((s) => e.toLowerCase().includes(s))) continue;
      findings.push(`memory records a replacement the every-session list lacks: "${e.slice(0, 150)}" (add a row with Replaced.ts add, or list a phrase of it under "reviewed")`);
    }
  }
  if (rosterText(reg, projects).split("\n").some((l) => l.startsWith("- +"))) {
    findings.push(`the roster is over its cap (${ROSTER_MAX_ROWS} rows, ${ROSTER_MAX_CHARS} characters), so some rows reach no session; drop rows nobody could still mistake for current`);
  }
  return { rows: reg.rows.length, residueChecked, memoryEntries: entries, findings };
}

/** Add one row. The register is rewritten whole, atomically; an existing name is refused. */
export function add(row: ReplacedRow, path = registerPath()): { ok: true } | { ok: false; refused: string } {
  const old = plain(row.old, 80);
  if (!old) return { ok: false, refused: "--old is required" };
  if (row.since !== undefined && !DAY_RE.test(row.since)) return { ok: false, refused: "--since must be YYYY-MM-DD" };
  if (!tokenOf({ ...row, old })) return { ok: false, refused: "--token is not a valid regex" };
  const current = load(path);
  if (current.errors.length) return { ok: false, refused: `the register has errors, fix them first: ${current.errors.join("; ")}` };
  if (current.rows.some((r) => r.old.toLowerCase() === old.toLowerCase())) return { ok: false, refused: `"${old}" is already listed` };
  const fresh: ReplacedRow = { old };
  for (const k of ["now", "role", "since", "where", "note", "token"] as const) { const v = row[k]; if (typeof v === "string" && v.trim()) fresh[k] = v.trim(); }
  if (row.residue?.length) fresh.residue = row.residue;
  if (row.hosts?.length) fresh.hosts = row.hosts;
  const next = { version: "1.0.0.0", rows: [...current.rows, fresh], reviewed: current.reviewed };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  invariant(next.rows.length === current.rows.length + 1, "Replaced.add: exactly one row is added");
  invariant(JSON.parse(text).rows.at(-1).old === old, "Replaced.add: the written register must end with the new row");
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
  return { ok: true };
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes("--json");
  const all = (flag: string): string[] => rest.flatMap((a, i) => (a === flag && rest[i + 1] !== undefined ? [rest[i + 1]!] : []));
  const one = (flag: string): string | undefined => all(flag)[0];
  if (cmd === "list") {
    const reg = load();
    console.log(json ? JSON.stringify(reg, null, 2) : reg.rows.map(rosterLine).join("\n") || "(nothing replaced or retired is recorded)");
    if (reg.errors.length) { console.error(reg.errors.join("\n")); process.exit(1); }
  } else if (cmd === "roster") {
    console.log(rosterText());
  } else if (cmd === "check") {
    const r = check();
    const okLine = `ok: ${r.rows} rows, ${r.residueChecked} leftover paths checked on ${thisHost()}, ${r.memoryEntries} memory entries read`;
    console.log(json ? JSON.stringify(r, null, 2) : r.findings.length ? r.findings.join("\n") : okLine);
    process.exit(r.findings.length ? 1 : 0);
  } else if (cmd === "add") {
    const res = add({ old: one("--old") ?? "", now: one("--now"), role: one("--role"), since: one("--since"), where: one("--where"), note: one("--note"), token: one("--token"), residue: all("--residue"), hosts: all("--host") });
    if (!res.ok) { console.error(`refused: ${res.refused}`); process.exit(1); }
    console.log(rosterText());
  } else { console.error("usage: Replaced.ts list|roster|check|add (see the file header)"); process.exit(2); }
}
