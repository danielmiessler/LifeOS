/**
 * Session receipts: parse a pasted RECEIPT block, preview its effect, apply it to one PROJECT.md.
 *
 * This is the only code that writes a PROJECT.md. The target path is built only from a validated slug that
 * appears in the projects folder listing under the user root (`<vault.prefix>/40_PROJECTS/` in the vault
 * layout, `PROJECTS/` in the native layout). Exactly three things change: one Change
 * History row, one milestone Status (and Date for done or dropped), and the frontmatter `updated:` date.
 * No other byte moves; line endings, a leading BOM and a missing final newline are kept. Port of the
 * reference implementation's receipts module; goldens pin the behaviour.
 *
 * Imports only node built-ins, ./projects.ts and ../lib/profile.ts, so the installed copy under hooks/life2 resolves.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { DEFAULT_PROJECTS_REL, KNOWN_AGENTS, STATUSES, parseProject, projectsBase, projectsLabel } from "./projects.ts";

export interface Receipt {
  project: string;
  milestone: string;
  agent: string;
  date: string;
  did: string;
  /** A value from STATUSES, or "" when the receipt leaves the milestone status alone. */
  status: string;
}

export const DID_MAX = 300;
const DIFF_MAX_LINES = 200;
const KEYS = ["project", "milestone", "agent", "date", "did", "status"];
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const SLUG_RE = /^[A-Za-z0-9_-]+$/;
const DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
/** The RECEIPT header line, optionally inside a code fence. The session source splits messages at it too. */
export const HEADER_RE = /^\s*(?:`{3,}[ \t]*)?RECEIPT[ \t]*(?:`{3,})?\s*$/i;
const KEY_RE = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:(.*)$/s;
const COMMENT_RE = /[ \t]{2,}#.*$/s;
const LINE_RE = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/g;
const UPDATED_RE = /^(updated[ \t]*:[ \t]*)(["']?)([0-9]{4}-[0-9]{2}-[0-9]{2})(\2)(.*)$/s;
/** Line breaks that Python-style splitlines honours. */
const SPLIT_RE = new RegExp("\\r\\n|[\\n\\r\\v\\f\\x1c\\x1d\\x1e\\x85\\u2028\\u2029]");

const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

/** Read the first RECEIPT block. Never throws. */
export function parseFields(text: string): { fields: Record<string, string>; errors: string[] } {
  const src = text ?? "";
  const lines = src.split(SPLIT_RE);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const heads = lines.flatMap((ln, i) => (HEADER_RE.test(ln) ? [i] : []));
  if (!heads.length) return { fields: {}, errors: ["no RECEIPT block found"] };
  const errors: string[] = [];
  if (heads.length > 1) errors.push("more than one RECEIPT block; paste one receipt at a time");
  const fields: Record<string, string> = {};
  for (let i = heads[0]! + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("```")) break;
    const m = KEY_RE.exec(line);
    if (!m) break;
    const key = m[1]!.toLowerCase();
    let value = m[2]!;
    if (key !== "did") value = value.replace(COMMENT_RE, "");
    value = value.trim();
    if (!KEYS.includes(key)) errors.push(`unknown key '${key}'`);
    else if (Object.hasOwn(fields, key)) errors.push(`duplicate key '${key}'`);
    else fields[key] = value;
  }
  return { fields, errors };
}

function todayOf(today: string | Date | undefined): string {
  if (today instanceof Date) return today.toISOString().slice(0, 10);
  if (typeof today === "string" && DATE_RE.test(today) && realDate(today)) return today;
  return new Date().toISOString().slice(0, 10);
}

function realDate(day: string): boolean {
  const t = Date.parse(day + "T00:00:00Z");
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day;
}

interface Located {
  path: string | null;
  target: string | null;
  error: string | null;
}

/** The file for a slug. The slug must be in the projects folder listing; no path is taken from input. */
function locate(userRoot: string, slug: string, projectsRel: string): Located {
  const base = projectsBase(userRoot, projectsRel);
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return { path: null, target: null, error: `${projectsLabel(projectsRel)} folder not found` };
  }
  const unknown = { path: null, target: null, error: `unknown project '${slug.slice(0, 40)}'` };
  if (!names.includes(slug)) return unknown;
  const folder = join(base, slug);
  const candidate = join(folder, "PROJECT.md");
  try {
    if (!statSync(folder).isDirectory() || !statSync(candidate).isFile()) return unknown;
    for (const p of [base, folder, candidate])
      if (lstatSync(p).isSymbolicLink())
        return { path: null, target: null, error: `'${slug}' is reached through a symlink or junction; refused` };
    const baseReal = realpathSync(base);
    const resolved = realpathSync(candidate);
    const expected = join(realpathSync(folder), "PROJECT.md");
    if (!resolved.startsWith(baseReal + sep) || resolved !== expected)
      return { path: null, target: null, error: `target for '${slug}' resolves outside ${projectsLabel(projectsRel)}; refused` };
    return { path: resolved, target: `${projectsRel}/${slug}/PROJECT.md`, error: null };
  } catch {
    return unknown;
  }
}

export interface Checked {
  errors: string[];
  warnings: string[];
  receipt: Receipt | null;
  path: string | null;
  target: string | null;
  raw: Buffer | null;
}

function decode(raw: Buffer): string {
  return (raw.subarray(0, 3).equals(BOM) ? raw.subarray(3) : raw).toString("utf8");
}

function validate(
  userRoot: string | null,
  parsed: { fields: Record<string, string>; errors: string[] },
  todayIn: string | Date | undefined,
  projectsRel: string,
): Checked {
  const errors = [...parsed.errors];
  const warnings: string[] = [];
  const out: Checked = { errors, warnings, receipt: null, path: null, target: null, raw: null };
  const f = parsed.fields;
  if (Object.keys(f).length === 0 && errors.length) return out;
  const today = todayOf(todayIn);

  const slug = f.project ?? "";
  let project: ReturnType<typeof parseProject> | null = null;
  if (!slug) errors.push("project is required");
  else if (!SLUG_RE.test(slug)) errors.push("project must be a slug of letters, digits, dash or underscore");
  else if (userRoot !== null) {
    const loc = locate(userRoot, slug, projectsRel);
    if (loc.error) errors.push(loc.error);
    else {
      out.path = loc.path;
      out.target = loc.target;
      try {
        out.raw = readFileSync(loc.path!);
        project = parseProject(slug, decode(out.raw));
      } catch (e) {
        errors.push(`PROJECT.md could not be read: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
      }
    }
  }

  let milestone = f.milestone ?? "";
  if (!milestone) errors.push("milestone is required (an ID from the project table, or none)");
  else if (milestone.toLowerCase() === "none") milestone = "none";
  else if (project !== null) {
    if (project.ladder_state === "fill-in") errors.push("this project's milestone ladder is [FILL-IN]; use milestone: none");
    else if (project.ladder_state !== "ok") errors.push("this project's milestone ladder is unreadable; use milestone: none");
    else {
      const match = project.milestones.find((m) => m.id.toLowerCase() === milestone.toLowerCase());
      if (!match) errors.push(`milestone ${milestone} is not in the project's Milestones table`);
      else {
        milestone = match.id;
        if (match.status === "dropped") warnings.push(`milestone ${milestone} is dropped; the receipt is still allowed`);
      }
    }
  }

  let agent = f.agent ?? "";
  if (!agent) errors.push("agent is required");
  else {
    const canon = KNOWN_AGENTS.find((a) => a.toLowerCase() === agent.toLowerCase());
    if (!canon) errors.push("agent must be one of: " + KNOWN_AGENTS.join(" | "));
    agent = canon ?? agent;
  }

  let date = f.date ?? "";
  if (!date) date = today;
  else if (!DATE_RE.test(date)) errors.push("date must be YYYY-MM-DD");
  else if (!realDate(date)) errors.push(`date ${date} is not a real calendar date`);
  else if (date > today) errors.push(`date ${date} is in the future (today is ${today} UTC)`);

  let did = f.did ?? "";
  if (!did.trim()) errors.push("did is required");
  else if (/[\n\r]/.test(did)) errors.push("did must be one line");
  else {
    did = did.replaceAll("|", "/").trim();
    const n = [...did].length;
    if (n > DID_MAX) errors.push(`did is ${n} characters; the limit is ${DID_MAX}`);
  }

  let statusValue: string | null = null;
  const status = f.status ?? "";
  if (status) {
    const parts = status.split(/\s+/).filter(Boolean);
    if (parts.length !== 2) errors.push("status must look like '<ID> <value>'");
    else {
      const id = parts[0]!;
      statusValue = parts[1]!.toLowerCase();
      if (milestone === "none") errors.push("status is not allowed when milestone is none");
      else if (milestone && id.toLowerCase() !== milestone.toLowerCase()) errors.push(`status ID ${id} must equal milestone ${milestone}`);
      if (!(STATUSES as readonly string[]).includes(statusValue)) errors.push("status value must be one of: " + [...STATUSES].sort().join(" | "));
    }
  }

  if (!errors.length) out.receipt = { project: slug, milestone, agent, date, did, status: statusValue ?? "" };
  return out;
}

/**
 * Parse and validate pasted text. With a user root the project and ladder rules are checked too and the
 * milestone is canonicalised to the table's ID; with `null` only the text itself is checked.
 */
export function checkReceipt(userRoot: string | null, text: string, today?: string | Date, projectsRel: string = DEFAULT_PROJECTS_REL): Checked {
  return validate(userRoot, parseFields(text), today, projectsRel);
}

export function parseReceipt(text: string, today?: string | Date): { ok: true; receipt: Receipt } | { ok: false; errors: string[] } {
  const c = checkReceipt(null, text, today);
  return c.receipt && !c.errors.length ? { ok: true, receipt: c.receipt } : { ok: false, errors: c.errors };
}

// ---------------------------------------------------------------------------------------------------------

const rowText = (r: Receipt): string => `${r.milestone === "none" ? "" : `[${r.milestone}] `}${r.did} *(receipt)*`;

function section(lines: string[], title: string): { span: [number, number] | null; error: string | null } {
  const hits = lines.flatMap((ln, i) => (ln.startsWith("## ") && ln.slice(3).trim() === title ? [i] : []));
  if (!hits.length) return { span: null, error: `no '## ${title}' section` };
  if (hits.length > 1) return { span: null, error: `more than one '## ${title}' heading` };
  const start = hits[0]!;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++)
    if (lines[i]!.startsWith("## ")) {
      end = i;
      break;
    }
  return { span: [start, end], error: null };
}

const tableIdx = (lines: string[], span: [number, number]): number[] => {
  const out: number[] = [];
  for (let i = span[0] + 1; i < span[1]; i++) if (lines[i]!.trimStart().startsWith("|")) out.push(i);
  return out;
};

function splitRow(line: string): string[] {
  let cells = line.trim().split("|").map((c) => c.trim());
  if (cells.length && cells[0] === "") cells = cells.slice(1);
  if (cells.length && cells[cells.length - 1] === "") cells = cells.slice(0, -1);
  return cells;
}

function dominantEol(text: string): string {
  const crlf = text.split("\r\n").length - 1;
  const lf = text.split("\n").length - 1 - crlf;
  const cr = text.split("\r").length - 1 - crlf;
  if (crlf > lf && crlf > cr) return "\r\n";
  if (cr > lf && cr > crlf) return "\r";
  return "\n";
}

function putCell(cell: string, value: string): string {
  const lead = cell.slice(0, cell.length - cell.trimStart().length) || " ";
  const trail = cell.slice(cell.trimEnd().length) || " ";
  return lead + value + trail;
}

function rewriteMilestoneRow(line: string, status: string, date: string | null): string | null {
  const body = line.replace(/[\r\n]+$/, "");
  const ending = line.slice(body.length);
  const parts = body.split("|");
  if (parts.length !== 8 || parts[0]!.trim() || parts[parts.length - 1]!.trim()) return null;
  parts[5] = putCell(parts[5]!, status);
  if (date !== null) parts[6] = putCell(parts[6]!, date);
  return parts.join("|") + ending;
}

function milestoneStatus(lines: string[], milestone: string): string | null {
  const { span, error } = section(lines, "Milestones");
  if (error || !span) return null;
  for (const i of tableIdx(lines, span).slice(2)) {
    const cells = splitRow(lines[i]!);
    if (cells.length >= 5 && cells[0] === milestone) return (cells[4]!.split(/\s+/).filter(Boolean)[0] ?? "").toLowerCase();
  }
  return null;
}

interface Edit {
  next: Buffer | null;
  already: boolean;
  errors: string[];
  warnings: string[];
}

function edit(raw: Buffer, r: Receipt): Edit {
  const res: Edit = { next: null, already: false, errors: [], warnings: [] };
  const bom = raw.subarray(0, 3).equals(BOM);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bom ? raw.subarray(3) : raw);
  } catch {
    res.errors.push("PROJECT.md is not valid UTF-8; refused");
    return res;
  }
  const lines = text.match(LINE_RE) ?? [];
  const eol = dominantEol(text);

  const hist = section(lines, "Change History");
  if (hist.error || !hist.span) {
    res.errors.push("Change History cannot be edited: " + hist.error);
    return res;
  }
  const idxs = tableIdx(lines, hist.span);
  const header = idxs.length ? splitRow(lines[idxs[0]!]!) : [];
  const sepOk = idxs.length >= 2 && splitRow(lines[idxs[1]!]!).every((c) => /^:?-+:?$/.test(c));
  if (!header.length || header[0]!.toLowerCase() !== "date" || !sepOk) {
    res.errors.push("Change History table cannot be read; refused");
    return res;
  }

  const wanted = [r.date, r.agent, rowText(r)];
  if (idxs.slice(2).some((i) => JSON.stringify(splitRow(lines[i]!)) === JSON.stringify(wanted))) {
    // Recorded already. A no-op only when the requested status is in place too; otherwise refuse, so a
    // status change always gets its own row.
    const current = r.status ? milestoneStatus(lines, r.milestone) : null;
    if (r.status && current !== r.status) {
      res.errors.push(
        `this change is already recorded, but ${r.milestone} is ${current || "unreadable"}, not ${r.status}; send the status change with a new did line`,
      );
      return res;
    }
    res.already = true;
    return res;
  }

  if (r.status) {
    const ms = section(lines, "Milestones");
    if (ms.error || !ms.span) {
      res.errors.push("Milestones cannot be edited: " + ms.error);
      return res;
    }
    let rowI = -1;
    for (const i of tableIdx(lines, ms.span).slice(2)) {
      const cells = splitRow(lines[i]!);
      if (cells.length && cells[0] === r.milestone) {
        rowI = i;
        break;
      }
    }
    if (rowI < 0) {
      res.errors.push(`milestone row ${r.milestone} not found in the table`);
      return res;
    }
    const date = r.status === "done" || r.status === "dropped" ? r.date : null;
    const line = rewriteMilestoneRow(lines[rowI]!, r.status, date);
    if (line === null) {
      res.errors.push(`milestone row ${r.milestone} cannot be read; refused`);
      return res;
    }
    lines[rowI] = line;
  }

  if (lines.length && lines[0]!.trim() === "---") {
    let end = -1;
    for (let i = 1; i < lines.length; i++)
      if (lines[i]!.trim() === "---") {
        end = i;
        break;
      }
    for (let i = 1; i < (end >= 0 ? end : 1); i++) {
      const body = lines[i]!.replace(/[\r\n]+$/, "");
      const m = UPDATED_RE.exec(body);
      if (m) {
        if (r.date > m[3]!) lines[i] = m[1]! + m[2]! + r.date + m[4]! + m[5]! + lines[i]!.slice(body.length);
        break;
      }
      if (/^updated[ \t]*:/.test(body)) {
        res.warnings.push("frontmatter updated: is not a date; left unchanged");
        break;
      }
    }
  }

  const last = idxs[idxs.length - 1]!;
  const row = `| ${r.date} | ${r.agent} | ${rowText(r)} |`;
  if (/[\r\n]$/.test(lines[last]!)) lines.splice(last + 1, 0, row + eol);
  else {
    lines[last] = lines[last]! + eol;
    lines.splice(last + 1, 0, row);
  }
  res.next = Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(lines.join(""), "utf8")]);
  return res;
}

// --- unified diff -----------------------------------------------------------------------------------------

function splitForDiff(b: Buffer): string[] {
  return (decode(b).match(LINE_RE) ?? []).map((l) => l.replace(/[\r\n]+$/, ""));
}

type Op = [" " | "-" | "+", string];

function diffOps(a: string[], b: string[]): Op[] {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let ea = a.length;
  let eb = b.length;
  while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const ops: Op[] = a.slice(0, lo).map((l) => [" ", l]);
  const ma = a.slice(lo, ea);
  const mb = b.slice(lo, eb);
  if (ma.length * mb.length > 4_000_000) {
    ops.push(...ma.map((l): Op => ["-", l]), ...mb.map((l): Op => ["+", l]));
  } else {
    const w = mb.length + 1;
    const t = new Uint32Array((ma.length + 1) * w);
    for (let i = ma.length - 1; i >= 0; i--)
      for (let j = mb.length - 1; j >= 0; j--)
        t[i * w + j] = ma[i] === mb[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < ma.length && j < mb.length) {
      if (ma[i] === mb[j]) ops.push([" ", ma[i++]!]), j++;
      else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) ops.push(["-", ma[i++]!]);
      else ops.push(["+", mb[j++]!]);
    }
    while (i < ma.length) ops.push(["-", ma[i++]!]);
    while (j < mb.length) ops.push(["+", mb[j++]!]);
  }
  ops.push(...a.slice(ea).map((l): Op => [" ", l]));
  return ops;
}

function unifiedDiff(oldB: Buffer, newB: Buffer, target: string, context = 3): string {
  const ops = diffOps(splitForDiff(oldB), splitForDiff(newB));
  const out = [`--- a/${target}`, `+++ b/${target}`];
  const changed = ops.flatMap(([k], i) => (k === " " ? [] : [i]));
  let h = 0;
  while (h < changed.length) {
    let start = Math.max(0, changed[h]! - context);
    let stop = Math.min(ops.length, changed[h]! + context + 1);
    let k = h + 1;
    while (k < changed.length && changed[k]! - context <= stop) {
      stop = Math.min(ops.length, changed[k]! + context + 1);
      k++;
    }
    h = k;
    let aLine = 1;
    let bLine = 1;
    for (let i = 0; i < start; i++) {
      if (ops[i]![0] !== "+") aLine++;
      if (ops[i]![0] !== "-") bLine++;
    }
    const body = ops.slice(start, stop);
    const aN = body.filter(([x]) => x !== "+").length;
    const bN = body.filter(([x]) => x !== "-").length;
    out.push(`@@ -${aN ? aLine : aLine - 1},${aN} +${bN ? bLine : bLine - 1},${bN} @@`);
    for (const [x, l] of body) out.push(x + l);
  }
  const lines = out.length > DIFF_MAX_LINES ? [...out.slice(0, DIFF_MAX_LINES), "... diff truncated"] : out;
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------

interface Prepared {
  errors: string[];
  warnings: string[];
  target: string | null;
  path: string | null;
  sha: string | null;
  next: Buffer | null;
  already: boolean;
  diff: string;
}

/** Validate against the tree and compute the new bytes. Reads, never writes. */
function prepare(userRoot: string, r: Receipt, projectsRel: string): Prepared {
  // The receipt's own date is the reference "today", so an already accepted receipt is never rejected as future.
  const fields: Record<string, string> = {
    project: r.project,
    milestone: r.milestone,
    agent: r.agent,
    date: r.date,
    did: r.did,
    ...(r.status ? { status: `${r.milestone} ${r.status}` } : {}),
  };
  const v = validate(userRoot, { fields, errors: [] }, r.date, projectsRel);
  const res: Prepared = {
    errors: [...v.errors],
    warnings: [...v.warnings],
    target: v.target,
    path: v.path,
    sha: v.raw ? sha(v.raw) : null,
    next: null,
    already: false,
    diff: "",
  };
  if (res.errors.length || !v.receipt || !v.raw) return res;
  const ed = edit(v.raw, v.receipt);
  res.errors.push(...ed.errors);
  res.warnings.push(...ed.warnings);
  res.already = ed.already;
  res.next = ed.next;
  if (ed.next) res.diff = unifiedDiff(v.raw, ed.next, v.target!);
  return res;
}

export function previewReceipt(
  userRoot: string,
  r: Receipt,
  projectsRel: string = DEFAULT_PROJECTS_REL,
): { ok: boolean; errors: string[]; diff: string; sha256_before: string; warnings: string[]; already_applied: boolean; target: string | null } {
  const p = prepare(userRoot, r, projectsRel);
  return {
    ok: p.errors.length === 0,
    errors: p.errors,
    diff: p.errors.length ? "" : p.diff,
    sha256_before: p.sha ?? "",
    warnings: p.warnings,
    already_applied: p.already,
    target: p.target,
  };
}

const sleep = (ms: number) => Bun.sleepSync(ms);

/** Write beside the target, then rename over it. A brief lock (an indexer or editor) is retried. */
function atomicWrite(path: string, data: Buffer): void {
  const tmp = join(dirname(path), `.PROJECT.md.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(tmp, statSync(path).mode & 0o7777);
    } catch {
      // keep the temp file's own mode
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 3 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw e;
        sleep(150);
      }
    }
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean
    }
    throw e;
  }
}

export function applyReceipt(
  userRoot: string,
  r: Receipt,
  expectedSha256: string,
  projectsRel: string = DEFAULT_PROJECTS_REL,
): { ok: boolean; errors: string[]; changed: boolean; kind: "validation" | "conflict" | "io" | null; new_sha256: string | null } {
  const fail = (kind: "validation" | "conflict" | "io", errors: string[]) => ({ ok: false, errors, changed: false, kind, new_sha256: null });
  if (typeof expectedSha256 !== "string" || !SHA_RE.test(expectedSha256.toLowerCase()))
    return fail("validation", ["sha256 is required (take it from the preview)"]);
  const want = expectedSha256.toLowerCase();
  const p = prepare(userRoot, r, projectsRel);
  if (p.sha !== null && p.sha !== want) return fail("conflict", ["changed since preview; preview again"]);
  if (p.errors.length) return fail("validation", p.errors);
  if (p.already) return { ok: true, errors: [], changed: false, kind: null, new_sha256: p.sha };
  try {
    if (sha(readFileSync(p.path!)) !== want) return fail("conflict", ["changed since preview; preview again"]);
    atomicWrite(p.path!, p.next!);
  } catch (e) {
    return fail("io", [`write failed: ${(e as NodeJS.ErrnoException).code ?? "error"}; the file is unchanged`]);
  }
  return { ok: true, errors: [], changed: true, kind: null, new_sha256: sha(p.next!) };
}
