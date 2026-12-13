import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { ANTI_HEADING_RE, BRIDGE_HEADING_RE, CRITERIA_HEADING_RE, FEATURES_HEADING_RE } from "./IsaSections";

export interface IsaClaim {
  id: string;
  checked: boolean;
  status: "completed" | "open" | "partial";
  anti: boolean;
  line: number;
  source: "checkbox" | "prose" | "table";
  /** Set only on a `[container]` criterion that has nested child criteria (returned with includeParents only). */
  container?: true;
  /** Set only on a `[DROPPED — see Decisions]` tombstone: still a claim (its id stays bound), never counted as work. */
  dropped?: true;
}
export interface IsaClaimDiagnostic { code: string; line: number; message: string }
export interface IsaClaimsResult {
  claims: IsaClaim[];
  diagnostics: IsaClaimDiagnostic[];
  /** Advisory only: criterion checkboxes under a heading this parser does not read (public discussion #3110). Never
   *  counted as diagnostics, so no gate that fails on a diagnostic starts failing on them. */
  warnings: IsaClaimDiagnostic[];
  era: "legacy" | "current";
  revision: string;
}

// The criteria, bridge, anti and Features heading regexes are generated once from SECTION_ALIASES in ./IsaSections, a
// leaf module, so no hook graph dependency; these names stay exported for TeamRecord, CompileSplit and isa-utils.
// `## Bridge Criteria` (ISAFormat row 12) is a separate H2 after the criteria section, counted like criteria
// (public issue #2186, @Bowlerjim). public issue #2527, PR #2691, @drpaulobernardy
export const CLAIMS_HEADING_RE = CRITERIA_HEADING_RE;
export { ANTI_HEADING_RE, BRIDGE_HEADING_RE, FEATURES_HEADING_RE };

// `## Features` (v2.16): its criteria are the checkboxes in its `### F<n>` blocks, plus any table row keyed by an ISC
// id. A row keyed by an F-id or any other non-ISC word (`| F1 | Dataset | ISC-1, ISC-2 | done |`, `| delete-ui | ISC-7 |`)
// is the feature pointer table v2.16 retired, and naming an ISC in a later cell never makes it a criterion: counting
// those would count pointer rows as criteria and inflate an ISA's total. The header plays no part, so no real criterion can hide
// behind an unusual one (`| ID | Requirement |`, `| ISC | Criteria |`, or a headerless table).
const ISC_KEY = /^ISC-/;

// One asterisk, backtick or whitespace character (exactly the set \s matches), tested one UTF-16 unit at a time.
const CELL_MARK = /[*`\s]/;

/**
 * `cell` without the asterisks, backticks and whitespace at either end; nothing else changes. Linear: the regex replace
 * /^[*`\s]+|[*`\s]+$/g it stands in for backtracked quadratically on a long interior run of those characters (a
 * 40,000-space first cell took about 850 ms to parse). public issue #2969
 */
export function trimCellMarks(cell: string): string {
  let start = 0, end = cell.length;
  while (start < end && CELL_MARK.test(cell[start]!)) start++;
  while (end > start && CELL_MARK.test(cell[end - 1]!)) end--;
  return cell.slice(start, end);
}

/** The criterion a `## Features` table row defines: its first cell, when that cell is an ISC id; null for a pointer row. */
function featureRowClaim(firstCell: string): IsaClaimText | null {
  const parsed = claimText(trimCellMarks(firstCell)); // linear trim, public issue #2969
  return parsed && ISC_KEY.test(parsed.id) ? parsed : null;
}

export function isaBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/, "");
}
export function isaRevision(text: string): string {
  return createHash("sha256").update(isaBody(text)).digest("hex");
}

// Byte-mirrors ISAGate.ts creationEraMs and its assert-era boundary.
const ASSERT_ADOPTION_MS = Date.parse("2026-08-31T00:00:00-07:00");
function creationEraMs(fm: Record<string, string>): number | null {
  const signals = [
    Date.parse(fm.started ?? ""),
    Date.parse(fm.principal_stated_goal_locked ?? ""),
    Date.parse((fm.slug ?? "").match(/^(\d{4})(\d{2})(\d{2})/)?.slice(1).join("-") ?? ""),
  ].filter((t) => !Number.isNaN(t));
  return signals.length ? Math.min(...signals) : null;
}

const ID = /^(ISC-[\w-]+(?:\.[\w-]+)*|[A-Z]{1,6}-[A-Z0-9][\w-]*(?:\.[\w-]+)*|[A-Z]{1,4}\d+[a-z]?(?:\.\d+)*)(?=$|\s|[:.—–])/;
// Bullet marker: `-`/`*`/`+`, or a numbered-list marker (`1.` / `1)`) — a real
// H9-shape ISA declares its criteria as a bare numbered list with no checkbox at
// all, and asterisk-bulleted checkboxes (`* [ ]`) are an equally real shape
// (absence-review finding, 2026-09-10: H9 must be a general invariant over any
// criteria-bearing line, not a fit to the four original fixture shapes).
const BULLET_MARKER = "(?:[-*+]|\\d+[.)])";
const CHECKBOX = new RegExp(`^(\\s*)${BULLET_MARKER}\\s+\\[([ xX~-]|DEFERRED-VERIFY)\\]\\s*`);
const BULLET = new RegExp(`^\\s*${BULLET_MARKER}\\s+(.*)$`);
const CLAIM_LIKE = /\b(?:ISC-\d+|[A-Z]{1,4}\d+)\b/;

// Shared with every consumer that needs the raw criterion TEXT (description/body),
// not just the recognized criterion — strips the bullet/checkbox prefix a
// consumer's own line-stripping regex would otherwise have to reimplement
// (three copies drifted out of sync with BULLET_MARKER above and crashed on
// numbered-list lines until this export existed, 2026-09-10).
export function stripBulletPrefix(line: string): string {
  return line.replace(new RegExp(`^\\s*${BULLET_MARKER}\\s+(?:\\[[^\\]]*\\]\\s*)?`), "");
}

export interface IsaClaimText { id: string; body: string; anti: boolean }
// Shared recognition; descriptions/status decorations remain consumer concerns.
export function claimText(value: string): IsaClaimText | null {
  let text = value.trim();
  const anti = /^(?:\*\*)?(?:Anti-(?:claim|criterion)\s+|Anti:\s*)/i.test(text);
  text = text.replace(/^\*\*/, "").replace(/^(?:Anti-(?:claim|criterion)\s+|Anti:\s*)/i, "").replace(/^`([^`]+)`/, "$1");
  // Bold-wrapped IDs (`**ISC-12.** text`, `**C3:** text`): drop the closing bold after the ID.
  text = text.replace(/^([A-Za-z]+-?\d+[a-z]?(?:\.\d+)*)([.:]?)\*\*(?=\s)/, (_m, id: string, sep: string) => id + sep);
  // Preserve Test Strategy's legacy alphabetic IDs when explicitly separated.
  const match = text.match(ID) ?? text.match(/^([A-Za-z][A-Za-z0-9.-]*)(?=\s*(?:`[^`]*`\s*|\([^)]*\)\s*)?(?::|—))/);
  if (!match) return null;
  const id = match[1]!;
  const rest = text.slice(match[0].length);
  // Bare ID + whitespace prose is intentional; bare bullets are always unchecked.
  if (rest && !/^(?:\s|[:—–]|\.\s)/.test(rest)) return null;
  const body = rest.replace(/^\s*(?:(?:`[^`]*`|(?:\*\*)?\([^)]*\)(?:\*\*))\s*)?(?::|[—–]|\.\s)\s*/, "").trim();
  return { id, body, anti: anti || /^A\d/.test(id) || /^Anti:/i.test(body) || /^\s*\(anti\)\s*:/i.test(rest) };
}

// A drop keeps its id as a tombstone, `ISC-N: [DROPPED — see Decisions]` (ISAFormat § ID-Stability Rule). It stays
// in `claims` so every gate keeps seeing the id; progress (claimsProgress) counts it neither as done nor as open.
export const TOMBSTONE_BODY_RE = /^\[DROPPED\b/i;

// A split keeps its parent as `ISC-2: [container] <text>` with nested children
// ISC-2.1, ISC-2.2 (ISAFormat § The ID-stability rule). The container is
// verified through its children, so it is not a criterion of its own.
export const CONTAINER_RE = /^\[container\]/i;

/**
 * Whether the list item at `lines[at]` has a nested child criterion: a deeper
 * bullet that parses as a criterion before the next line at or above its
 * indent. Indented continuation prose is skipped; a fence ends the search.
 */
export function hasNestedCriterion(lines: readonly string[], at: number): boolean {
  const indent = /^\s*/.exec(lines[at] ?? "")![0].length;
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j]!;
    if (!l.trim()) continue;
    if (/^\s*/.exec(l)![0].length <= indent || /^\s*(`{3,}|~{3,})/.test(l)) return false;
    const box = l.match(CHECKBOX);
    const bullet = l.match(BULLET);
    if (bullet && claimText(box ? l.slice(box[0].length) : bullet[1]!)) return true;
  }
  return false;
}

export function parseIsaClaims(isaPath: string): IsaClaimsResult {
  return parseIsaClaimsText(readFileSync(isaPath, "utf8"), { path: isaPath });
}
export function parseIsaClaimsText(text: string, opts?: { path?: string; includeParents?: boolean }): IsaClaimsResult {
  const fm: Record<string, string> = {};
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  for (const line of (front?.[1] ?? "").split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w]*):\s*(.*)$/);
    if (kv) fm[kv[1]!] = kv[2]!.trim();
  }
  const time = creationEraMs(fm);
  const claims: IsaClaim[] = [];
  const diagnostics: IsaClaimDiagnostic[] = [];
  const warnings: IsaClaimDiagnostic[] = [];
  let heading = "";
  const body = isaBody(text);
  const lines = body.split(/\r?\n/);
  // Claims and diagnostics count lines from the body; a warning is read by a person in the file, so its line counts the
  // frontmatter too (public discussion #3110).
  const frontLines = text.length > body.length ? text.slice(0, text.length - body.length).split(/\r?\n/).length - 1 : 0;
  // Ids a checkbox defines (parents and containers included), and the ISC-keyed Features table rows: a row whose id a
  // checkbox defines is a reference to that criterion.
  const checkboxIds = new Set<string>();
  const featureRows = new Set<IsaClaim>();
  let active = false;
  let antiSection = false;
  let featuresSection = false;
  let fence: { char: string; size: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const fenceMatch = raw.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (fenceMatch && fenceMatch[1]![0] === fence.char && fenceMatch[1]!.length >= fence.size && !fenceMatch[2]!.trim()) fence = null;
      continue;
    }
    if (fenceMatch) { fence = { char: fenceMatch[1]![0]!, size: fenceMatch[1]!.length }; continue; }
    if (/^#{1,6}\s/.test(raw)) heading = raw.trim();
    if (CLAIMS_HEADING_RE.test(raw) || BRIDGE_HEADING_RE.test(raw) || ANTI_HEADING_RE.test(raw)) {
      active = true; antiSection = ANTI_HEADING_RE.test(raw); featuresSection = FEATURES_HEADING_RE.test(raw); continue;
    }
    if (/^#{1,2}\s|^---\s*$/.test(raw)) { active = false; featuresSection = false; continue; }
    if (!active) {
      // An ISC checkbox under a heading this parser skips (`## Feature: export`) would be silently uncounted, and
      // coverage would look complete without it (public discussion #3110).
      const stray = raw.match(CHECKBOX);
      const strayId = stray ? claimText(raw.slice(stray[0].length))?.id : undefined;
      if (strayId && ISC_KEY.test(strayId)) warnings.push({ code: "criterion-outside-read-section", line: frontLines + i + 1, message: `${strayId} at line ${frontLines + i + 1} sits under "${heading || "(no heading)"}", a section the criteria parser does not read, so it is not counted${opts?.path ? ` in ${opts.path}` : ""}. Move it under ## Criteria (or a ### F<n> block under ## Features).` });
      continue;
    }
    const checkbox = raw.match(CHECKBOX);
    const bullet = raw.match(BULLET);
    const table = /^\s*\|/.test(raw);
    if (!bullet && !table) continue;
    // Frontier retains parent nodes because dependency edges can reference them.
    if (checkbox && !opts?.includeParents) {
      let next = i + 1;
      while (next < lines.length && !lines[next]!.trim()) next++;
      const child = lines[next]?.match(CHECKBOX);
      if (child && child[1]!.length > checkbox[1]!.length) {
        const parent = claimText(raw.slice(checkbox[0].length));
        if (parent) checkboxIds.add(parent.id);
        continue;
      }
    }
    const cells = table ? raw.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(c => c.trim()) : [];
    const parsed = table ? (featuresSection ? featureRowClaim(cells[0] ?? "") : cells.map(claimText).find(Boolean)) : claimText(checkbox ? raw.slice(checkbox[0].length) : bullet![1]!);
    if (!parsed) {
      // A Features pointer row names ISC ids by design; it is not a criterion that failed to parse.
      if (table && featuresSection) continue;
      if (CLAIM_LIKE.test(raw)) diagnostics.push({ code: "unparsed-claim-like-line", line: i + 1, message: `Criterion-like line ${i + 1} could not be parsed${opts?.path ? ` in ${opts.path}` : ""}.` });
      continue;
    }
    // A [container] with children is verified through them: never a criterion of its own.
    const container = !table && CONTAINER_RE.test(parsed.body) && hasNestedCriterion(lines, i);
    if (checkbox) checkboxIds.add(parsed.id);
    if (container && !opts?.includeParents) continue;
    // Only an explicit checkbox x or a whole status cell closes a criterion.
    const status = table
      ? (cells.some(c => /^(?:\[x\]|passed|closed|complete|done|✅)$/i.test(c)) ? "completed" : "open")
      : checkbox?.[2] === "~" ? "partial" : checkbox?.[2]?.toLowerCase() === "x" ? "completed" : "open";
    const checked = status === "completed";
    const dropped = TOMBSTONE_BODY_RE.test(parsed.body);
    const claim: IsaClaim = { id: parsed.id, checked, status, anti: antiSection || parsed.anti, line: i + 1, source: table ? "table" : checkbox ? "checkbox" : "prose", ...(container ? { container: true as const } : {}), ...(dropped ? { dropped: true as const } : {}) };
    claims.push(claim);
    if (table && featuresSection) featureRows.add(claim);
  }
  const kept = claims.filter((c) => !(featureRows.has(c) && checkboxIds.has(c.id)));
  const seen = new Map<string, number>();
  for (const c of kept) {
    const previous = seen.get(c.id);
    if (previous !== undefined) diagnostics.push({ code: "duplicate-claim-id", line: c.line, message: `Duplicate criterion id ${c.id} at lines ${previous} and ${c.line}.` });
    else seen.set(c.id, c.line);
  }
  diagnostics.sort((a, b) => a.line - b.line);
  return { claims: kept, diagnostics, warnings, era: time !== null && time >= ASSERT_ADOPTION_MS ? "current" : "legacy", revision: isaRevision(text) };
}

// ── Progress (the one criteria count) ────────────────────────────────────────
/**
 * Done and total over the criteria still in play: every claim except a tombstone. This is the count the registry
 * row, ISASync, WorkReconcile, HookBridge and the Work board show, so a list built from the same claims has the
 * same length as the denominator.
 */
export function claimsProgress(claims: readonly IsaClaim[]): { done: number; total: number } {
  const live = claims.filter((c) => !c.dropped);
  return { done: live.filter((c) => c.checked).length, total: live.length };
}

/** `done/total` from the ISA's checkboxes, or null when no criterion parses (the caller decides the fallback). */
export function claimsProgressText(text: string): string | null {
  const { claims } = parseIsaClaimsText(text);
  if (claims.length === 0) return null;
  const { done, total } = claimsProgress(claims);
  return `${done}/${total}`;
}

// ── Compound criteria (the one atomicity detector) ───────────────────────────
// A criterion that joins two assertions is two criteria wearing one id. This is
// the only implementation: `IsaCheck.ts bar` (compound-criterion, a Development
// gate) and ISAGate's advisory A3 `bundled-claim` both call it. Code spans are
// removed first, because `a && b` inside backticks is an identifier or command,
// not the criterion's grammar; parentheticals are removed too, because an
// enumeration ("(ISC / fog / oos)") is one set. A parenthetical evidence note adds no criterion.
const COMPOUND_JOINERS: { re: RegExp; why: string }[] = [
  { re: /\s(and|as well as|plus)\s/i, why: "joins two things with 'and'" },
  { re: /;\s*\S/, why: "two clauses split by a semicolon" },
  { re: /,\s*(then|also)\s/i, why: "chains a second step" },
];

/**
 * Each "(" through the next ")" becomes "X", the same as `replace(/\([^)]*\)/g, "X")`, in one pass. The regex rescanned
 * to the end from every unmatched "(", which is quadratic on hostile text; once no ")" follows, nothing later can match.
 */
function dropParentheticals(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf("(", i);
    if (open < 0) break;
    const close = s.indexOf(")", open + 1);
    if (close < 0) break;
    out += s.slice(i, open) + "X";
    i = close + 1;
  }
  return out + s.slice(i);
}

/** Why the criterion text reads as two assertions, or null when it reads as one. */
export function compoundReason(text: string): string | null {
  const prose = dropParentheticals(text.replace(/`[^`]*`/g, "X")).replace(/^Anti:\s*/i, "");
  for (const j of COMPOUND_JOINERS) if (j.re.test(prose)) return j.why;
  return null;
}
