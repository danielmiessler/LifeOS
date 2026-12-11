#!/usr/bin/env bun
/**
 * IsaMerge — a git merge driver that merges an ISA by criterion, not by line.
 *
 * Several developers pushing to one shared ISA (ISASystem.md § Shared ISAs) hit two git
 * failures: harmless edits conflict (`progress:`, appended Log and Decisions rows, criteria
 * appended at the same spot), and real collisions merge silently (two developers each
 * adding ISC-48). This driver runs git's own three-way merge, then settles each conflict
 * hunk by what the ISA means:
 *
 *   frontmatter       key by key; `progress:` is recomputed; timestamps take the later value
 *   criterion lines   keyed by ID; a change on one side wins over an untouched line;
 *                     the same ID changed differently on both sides stays a conflict
 *   list sections     (Decisions, Log, Changelog, Verification, Articulation Log, Test
 *                     Strategy, criteria sections) both sides' additions are kept
 *   anything else     left as git conflict markers, exit 1 — never dropped
 *
 * After the merge it recomputes `progress:` and refuses (exit 1) when the merge newly gives one
 * ID to two different criterion lines. An ID already carried by two different lines in base, ours
 * or theirs passes, so an ISA that holds older duplicates keeps merging; only a new one stops.
 *
 * Imports only Node built-ins and inlines its invariant class, so a project repo can vendor
 * this one file for developers who do not run LifeOS.
 *
 * Usage:
 *   bun IsaMerge.ts merge <base> <ours> <theirs>   git driver form (%O %A %B); writes <ours>
 *   bun IsaMerge.ts check <ISA.md>                 duplicate-ID and progress check, exit 1 on a finding
 *   bun IsaMerge.ts staged                         the pre-commit form: each staged ISA.md against HEAD
 *                                                  (and MERGE_HEAD), exit 1 naming file and ID for an ID
 *                                                  the commit newly duplicates, exit 2 when it cannot decide
 *   bun IsaMerge.ts install <repo>                 route ISA.md merges in <repo> through this driver
 *
 * @version 1.1.0.1
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

class InvariantViolation extends Error {
  constructor(message: string) {
    super(`INVARIANT VIOLATION: ${message}`);
    this.name = "InvariantViolation";
  }
}
function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvariantViolation(message);
}

const OURS = "<<<<<<< ours";
const BASE = "||||||| base";
const SEP = "=======";
const THEIRS = ">>>>>>> theirs";

// Criterion ID grammar, kept equal to LIFEOS/TOOLS/lib/IsaClaims.ts `ID`.
const ID_SRC = String.raw`(ISC-[\w-]+(?:\.[\w-]+)*|[A-Z]{1,6}-[A-Z0-9][\w-]*(?:\.[\w-]+)*|[A-Z]{1,4}\d+[a-z]?(?:\.\d+)*)(?=$|\s|[:.—–])`;
const CRITERION_RE = new RegExp(String.raw`^\s*- \[[ xX~]\] ` + ID_SRC);

const APPEND_SECTIONS = /^(decisions|log|changelog|verification|articulation log)\b/i;
const LIST_SECTIONS = /^(isc\s+)?(criteria|claims|features|anti-criteria|anti-claims|bridge criteria|test strategy|ideal state criteria)\b/i;
const TIME_KEYS = new Set(["updated", "last_updated", "checkup", "resumed_at", "last_reviewed"]);

export interface MergeResult {
  text: string;
  conflicts: number;          // hunks left as conflict markers
  duplicates: string[];       // IDs the merge newly carries on two different criterion lines
  inherited: string[];        // IDs already duplicated in base, ours or theirs; they never stop a merge
}

function criterionId(line: string): string | null {
  const m = line.match(CRITERION_RE);
  return m ? m[1] : null;
}

// ---------- hunk resolvers (each returns null when it cannot settle the hunk) ----------

function parseKeys(lines: string[]): Map<string, string> | null {
  const map = new Map<string, string>();
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = l.match(/^([A-Za-z_][\w-]*):(.*)$/);
    if (!m) return null; // a multi-line value or comment: not ours to settle
    map.set(m[1], l);
  }
  return map;
}

function resolveFrontmatter(o: string[], b: string[], t: string[]): string[] | null {
  const [mo, mb, mt] = [parseKeys(o), parseKeys(b), parseKeys(t)];
  if (!mo || !mb || !mt) return null;
  const keys = [...mo.keys(), ...[...mt.keys()].filter((k) => !mo.has(k))];
  const out: string[] = [];
  for (const k of keys) {
    const [vo, vb, vt] = [mo.get(k), mb.get(k), mt.get(k)];
    let v: string | undefined;
    if (vo === vt) v = vo;
    else if (vo === vb) v = vt;
    else if (vt === vb) v = vo;
    else if (k === "progress") v = vo; // recomputed after the merge
    else if (TIME_KEYS.has(k) && vo && vt) v = vo > vt ? vo : vt;
    else return null;
    if (v !== undefined) out.push(v);
  }
  return out;
}

/** undefined: not a criterion hunk. null: a criterion hunk that needs a person. */
function resolveCriteria(o: string[], b: string[], t: string[]): string[] | null | undefined {
  const all = [...o, ...b, ...t].filter((l) => l.trim());
  if (all.length === 0 || !all.every((l) => criterionId(l))) return undefined;
  const byId = (ls: string[]) => {
    const m = new Map<string, string>();
    for (const l of ls) {
      const id = criterionId(l);
      if (!id) continue;
      if (m.has(id)) return null; // the same ID twice inside one side's hunk: leave it to a person
      m.set(id, l);
    }
    return m;
  };
  const [mo, mb, mt] = [byId(o), byId(b), byId(t)];
  if (!mo || !mb || !mt) return null;
  const settle = (id: string): string | undefined | null => {
    const [vo, vb, vt] = [mo.get(id), mb.get(id), mt.get(id)];
    if (vo === vt) return vo;
    if (vo === vb) return vt;
    if (vt === vb) return vo;
    return null; // both sides changed it, or both added it with different text
  };
  const out: string[] = [];
  let lastCriterion = -1;
  for (const l of o) {
    const id = criterionId(l);
    if (!id) { out.push(l); continue; }
    const v = settle(id);
    if (v === null) return null;
    if (v !== undefined) { out.push(v); lastCriterion = out.length - 1; }
  }
  const added: string[] = [];
  for (const [id] of mt) {
    if (mo.has(id)) continue;
    const v = settle(id);
    if (v === null) return null;
    if (v !== undefined) added.push(v);
  }
  out.splice(lastCriterion + 1, 0, ...added);
  return out;
}

function containsAll(haystack: string[], needles: string[]): boolean {
  const pool = new Map<string, number>();
  for (const l of haystack) pool.set(l, (pool.get(l) ?? 0) + 1);
  for (const l of needles) {
    if (!l.trim()) continue;
    const n = pool.get(l) ?? 0;
    if (n === 0) return false;
    pool.set(l, n - 1);
  }
  return true;
}

function resolveList(o: string[], b: string[], t: string[], section: string): string[] | null {
  const listy = APPEND_SECTIONS.test(section) || LIST_SECTIONS.test(section);
  if (!listy) return null;
  // Only insertions are safe to union: both sides must still carry every base line.
  if (!containsAll(o, b) || !containsAll(t, b)) return null;
  const seen = new Set(o.filter((l) => l.trim()));
  const extra: string[] = [];
  for (const l of t) {
    if (l.trim()) {
      if (seen.has(l)) continue;
      seen.add(l);
      extra.push(l);
    } else if (extra.length > 0 && extra[extra.length - 1].trim()) {
      extra.push(l);
    }
  }
  while (extra.length && !extra[extra.length - 1].trim()) extra.pop();
  if (extra.length === 0) return o;
  const out = [...o];
  const tUsesBlankSeparators = t.some((l) => !l.trim());
  if (out.length && out[out.length - 1].trim() && tUsesBlankSeparators) out.push("");
  return [...out, ...extra];
}

// ---------- whole-document passes ----------

const CRITERIA_HEADING_RE =
  /^(?:##\s+(?:ISC\s+)?Criteria\b[^\n]*|##\s+Claims\b[^\n]*|##\s+IDEAL\s+STATE\s+CRITERIA\b[^\n]*|###\s+Criteria\b[^\n]*|##\s+Features\b[^\n]*)$/im;
const BRIDGE_HEADING_RE = /^##\s+Bridge\s+Criteria\b[^\n]*$/gim;
const SECTION_END_RE = /\n##\s+(?!#)|\n---\s*\n/;

/** Same count as hooks/lib/isa-utils.ts countCriteria: leaf checkboxes in the criteria and bridge sections. */
export function countCriteria(text: string): { checked: number; total: number } {
  const starts: number[] = [];
  const primary = CRITERIA_HEADING_RE.exec(text);
  if (primary) starts.push(primary.index + primary[0].length);
  for (const m of text.matchAll(BRIDGE_HEADING_RE)) starts.push(m.index! + m[0].length);
  if (starts.length === 0) return { checked: 0, total: 0 };
  const body = starts
    .map((s) => {
      const end = text.slice(s).match(SECTION_END_RE);
      return text.slice(s, end ? s + end.index! : text.length);
    })
    .join("\n");
  const lines = body.split("\n");
  let checked = 0;
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)- \[[ x~]\]/);
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    const next = j < lines.length ? lines[j].match(/^(\s*)- \[[ x~]\]/) : null;
    if (next && next[1].length > m[1].length) continue;
    total++;
    if (lines[i].trimStart().startsWith("- [x]")) checked++;
  }
  return { checked, total };
}

function withProgress(text: string): string {
  if (!text.startsWith("---\n")) return text;
  const close = text.indexOf("\n---", 4);
  if (close < 0) return text;
  const fm = text.slice(0, close);
  if (!/^progress:/m.test(fm) || fm.includes(OURS)) return text;
  const { checked, total } = countCriteria(text);
  return fm.replace(/^progress:.*$/m, `progress: ${checked}/${total}`) + text.slice(close);
}

/** IDs carried by two or more criterion lines with different text. */
export function duplicateIds(text: string): string[] {
  const seen = new Map<string, Set<string>>();
  let inConflict = false;
  for (const raw of text.split("\n")) {
    if (raw.startsWith(OURS)) inConflict = true;
    if (inConflict) { if (raw.startsWith(THEIRS)) inConflict = false; continue; }
    const id = criterionId(raw);
    if (!id) continue;
    const body = raw.trim().replace(/^- \[[ xX~]\] /, "");
    if (!seen.has(id)) seen.set(id, new Set());
    seen.get(id)!.add(body);
  }
  return [...seen].filter(([, bodies]) => bodies.size > 1).map(([id]) => id);
}

/** IDs duplicated in `text` that no earlier version in `priors` already duplicated. */
export function newDuplicateIds(text: string, priors: string[]): string[] {
  const old = new Set(priors.flatMap(duplicateIds));
  return duplicateIds(text).filter((id) => !old.has(id));
}

// ---------- the merge ----------

function gitMergeFile(ours: string, base: string, theirs: string): string {
  const dir = mkdtempSync(join(tmpdir(), "isamerge-"));
  try {
    const [po, pb, pt] = ["ours", "base", "theirs"].map((n) => join(dir, n));
    writeFileSync(po, ours);
    writeFileSync(pb, base);
    writeFileSync(pt, theirs);
    const r = spawnSync("git", ["merge-file", "-p", "--diff3", "-L", "ours", "-L", "base", "-L", "theirs", po, pb, pt], {
      encoding: "utf8",
    });
    if (r.status === null || r.status < 0 || r.error) throw new Error(`git merge-file failed: ${r.error ?? r.stderr}`);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function mergeIsa(base: string, ours: string, theirs: string): MergeResult {
  const merged = gitMergeFile(ours, base, theirs);
  const lines = merged.split("\n");
  const out: string[] = [];
  let conflicts = 0;
  let section = "";
  let fmState: "none" | "open" | "closed" = lines[0] === "---" ? "open" : "none";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line !== OURS) {
      if (i > 0 && fmState === "open" && line === "---") fmState = "closed";
      const h = line.match(/^##\s+(?!#)(.*)$/);
      if (h) section = h[1].trim();
      out.push(line);
      continue;
    }
    // Collect one diff3 hunk.
    const o: string[] = [], b: string[] = [], t: string[] = [];
    let part: "o" | "b" | "t" = "o";
    let j = i + 1;
    for (; j < lines.length && lines[j] !== THEIRS; j++) {
      if (lines[j] === BASE) { part = "b"; continue; }
      if (lines[j] === SEP) { part = "t"; continue; }
      (part === "o" ? o : part === "b" ? b : t).push(lines[j]);
    }
    invariant(j < lines.length, "git merge-file printed a conflict hunk with no closing marker");
    const hunk = lines.slice(i, j + 1);
    i = j;

    const crossesStructure = [...o, ...b, ...t].some((l) => l === "---" || /^##\s+(?!#)/.test(l));
    let resolved: string[] | null = null;
    if (!crossesStructure) {
      if (fmState === "open") resolved = resolveFrontmatter(o, b, t);
      else {
        const c = resolveCriteria(o, b, t);
        resolved = c === undefined ? resolveList(o, b, t, section) : c;
      }
    }
    if (resolved) out.push(...resolved);
    else { out.push(...hunk); conflicts++; }
  }

  const text = withProgress(out.join("\n"));
  // No line either side wrote may vanish unless the other side removed or changed it.
  const setOf = (s: string) => new Set(s.split("\n"));
  const [sText, sBase, sOurs, sTheirs] = [setOf(text), setOf(base), setOf(ours), setOf(theirs)];
  const settledKey = (l: string) => /^(progress|[\w-]+):/.test(l) && TIME_KEYS.has(l.split(":")[0]) || l.startsWith("progress:");
  for (const [side, other] of [[sOurs, sTheirs], [sTheirs, sOurs]] as const) {
    for (const l of side) {
      if (!l.trim() || sText.has(l) || settledKey(l)) continue;
      invariant(sBase.has(l) && !other.has(l), `merge dropped a line neither side removed: ${l.slice(0, 80)}`);
    }
  }
  const all = duplicateIds(text);
  // The baseline is base and ours only: a duplicate that arrives with theirs is new to this tree, even when their
  // side committed it (a clone without the hook, or --no-verify), so it stops the merge (review, 2026-12-07).
  const fresh = newDuplicateIds(text, [base, ours]);
  return { text, conflicts, duplicates: fresh, inherited: all.filter((id) => !fresh.includes(id)) };
}

// ---------- the pre-commit check ----------

export interface StagedFinding {
  path: string;
  ids: { id: string; lines: number[] }[];
}

const GIT_TIMEOUT_MS = 30_000;

/**
 * Every staged ISA.md (in the index git hands this process, GIT_INDEX_FILE included, so `git commit --only`
 * is judged on what it commits) with the IDs it newly duplicates. The baseline is the file at HEAD only, under
 * its pre-rename path too, so a duplicate this tree already carried never refuses a commit; one that arrives
 * with a merged branch is new here and does. Throws when git cannot answer: the caller turns that into "cannot decide", never a pass.
 */
export function stagedNewDuplicates(cwd: string): StagedFinding[] {
  const run = (dir: string, args: string[], what: string) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
    if (r.error || r.status === null) throw new Error(`${what} (git ${args[0]}): ${r.error?.message ?? "killed"}`);
    return r;
  };
  const topRun = run(cwd, ["rev-parse", "--show-toplevel"], "not inside a git work tree");
  if (topRun.status !== 0) throw new Error(`not inside a git work tree: ${topRun.stderr.trim()}`);
  const top = topRun.stdout.trim();
  const g = (args: string[], what: string) => run(top, args, what);
  const blob = (spec: string, what: string): string | null => {
    const id = g(["rev-parse", "-q", "--verify", spec], what);
    if (id.status !== 0) return null;
    const body = g(["cat-file", "blob", id.stdout.trim()], what);
    if (body.status !== 0) throw new Error(`${what}: git cat-file failed: ${body.stderr.trim()}`);
    return body.stdout;
  };

  const revs: string[] = [];
  const head = g(["rev-parse", "-q", "--verify", "HEAD^{commit}"], "could not read HEAD");
  if (head.status === 0) revs.push(head.stdout.trim());

  const listing = g(
    ["diff", "--cached", "--name-status", "-z", "-M", "--diff-filter=ACMR", "--", ":(top,glob)**/ISA.md"],
    "could not list the staged ISA files",
  );
  if (listing.status !== 0) throw new Error(`could not list the staged ISA files: ${listing.stderr.trim()}`);
  const tokens = listing.stdout.split("\0");
  if (tokens[tokens.length - 1] === "") tokens.pop();

  const findings: StagedFinding[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    const paths = /^[RC]/.test(status) ? [tokens[i++], tokens[i++]] : [tokens[i++]];
    if (!paths.every((p) => typeof p === "string" && p.length > 0)) throw new Error(`git diff --name-status -z ended mid-entry after ${status}`);
    const path = paths[paths.length - 1];
    const staged = blob(`:${path}`, `could not read the staged ${path}`);
    if (staged === null) throw new Error(`${path} is listed as staged but the index has no stage-0 entry for it`);
    const priors: string[] = [];
    for (const rev of revs) for (const p of new Set(paths)) {
      const old = blob(`${rev}:${p}`, `could not read ${p} at ${rev}`);
      if (old !== null) priors.push(old);
    }
    const ids = newDuplicateIds(staged, priors);
    if (ids.length === 0) continue;
    const lines = staged.split("\n");
    findings.push({
      path,
      ids: ids.map((id) => ({ id, lines: lines.flatMap((l, n) => (criterionId(l) === id ? [n + 1] : [])) })),
    });
  }
  return findings;
}

// ---------- CLI ----------

function install(repoArg: string): void {
  const repo = resolve(repoArg);
  const top = spawnSync("git", ["-C", repo, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (top.status !== 0) { console.error(`not a git repository: ${repo}`); process.exit(2); }
  const root = top.stdout.trim();
  const self = realpathSync(fileURLToPath(import.meta.url));
  const driver = `bun '${self.replace(/'/g, "'\\''")}' merge %O %A %B`;
  for (const [key, value] of [["merge.isa.name", "ISA criterion-aware merge (IsaMerge.ts)"], ["merge.isa.driver", driver]]) {
    const result = spawnSync("git", ["-C", root, "config", "--local", key, value], { encoding: "utf8" });
    if (result.status !== 0) {
      console.error(`could not set ${key}: ${result.error?.message ?? result.stderr.trim()}`);
      process.exit(2);
    }
  }
  const attrs = join(root, ".gitattributes");
  const line = "ISA.md merge=isa";
  const current = existsSync(attrs) ? readFileSync(attrs, "utf8") : "";
  if (!current.split("\n").some((l) => l.trim() === line)) {
    appendFileSync(attrs, (current && !current.endsWith("\n") ? "\n" : "") + line + "\n");
  }
  console.log(`installed in ${root}: .gitattributes routes ISA.md to merge=isa; driver = bun ${self}`);
  console.log("git config is per clone: each developer runs install once in their own checkout.");
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "merge" && args.length === 3) {
    const [pBase, pOurs, pTheirs] = args;
    const r = mergeIsa(readFileSync(pBase, "utf8"), readFileSync(pOurs, "utf8"), readFileSync(pTheirs, "utf8"));
    writeFileSync(pOurs, r.text);
    if (r.conflicts) console.error(`IsaMerge: ${r.conflicts} hunk(s) need a person (same criterion changed on both sides, or prose).`);
    if (r.duplicates.length) console.error(`IsaMerge: this merge gives one ID to two different criteria: ${r.duplicates.join(", ")}. Renumber yours to the next free ID.`);
    process.exit(r.conflicts || r.duplicates.length ? 1 : 0);
  } else if (cmd === "check" && args.length === 1) {
    const text = readFileSync(args[0], "utf8");
    const dups = duplicateIds(text);
    const { checked, total } = countCriteria(text);
    const fm = text.match(/^progress:\s*(.*)$/m)?.[1]?.trim();
    const stale = fm !== undefined && fm !== `${checked}/${total}`;
    if (dups.length) console.error(`duplicate IDs: ${dups.join(", ")}`);
    if (stale) console.error(`progress: says ${fm}, criteria say ${checked}/${total}`);
    if (!dups.length && !stale) console.log(`ok: ${checked}/${total}, no duplicate IDs`);
    process.exit(dups.length || stale ? 1 : 0);
  } else if (cmd === "staged" && args.length === 0) {
    let findings: StagedFinding[];
    try {
      findings = stagedNewDuplicates(process.cwd());
    } catch (e) {
      console.error(`IsaMerge staged: cannot decide: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(2);
    }
    for (const f of findings) {
      for (const { id, lines } of f.ids) {
        console.error(`  ${f.path}: ${id} is now carried by two different criteria (lines ${lines.join(", ")})`);
      }
    }
    process.exit(findings.length ? 1 : 0);
  } else if (cmd === "install" && args.length === 1) {
    install(args[0]);
  } else {
    console.error("usage: IsaMerge.ts merge <base> <ours> <theirs> | check <ISA.md> | staged | install <repo>");
    process.exit(2);
  }
}
