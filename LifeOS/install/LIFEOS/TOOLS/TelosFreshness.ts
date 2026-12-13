#!/usr/bin/env bun
/**
 * @version 1.0.5.6
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * TelosFreshness — canonical reader/writer for TELOS staleness signal.
 *
 * Single source for two operations:
 *   readTelosFreshness()  → file + per-section ages, list of stale sections
 *   bumpTelosTimestamp()  → updates the per-section marker (and file frontmatter)
 *
 * Same data, two consumers:
 *   - skills/Interview intent → opens `/interview` with the most-stale sections
 *   - LIFEOS/PULSE/modules/telos.ts → /api/telos/freshness, DA-panel surface
 *
 * Convention:
 *   1. TELOS.md begins with YAML frontmatter holding `last_updated` + `last_updated_by`.
 *   2. Each H2 section is followed (within the next 3 lines) by an HTML comment:
 *      `<!-- updated: YYYY-MM-DD by:agent -->`
 *   3. Markers are markdown-invisible (HTML comments) but trivially greppable.
 *
 * CLI:
 *   bun ~/.claude/LIFEOS/TOOLS/TelosFreshness.ts                 → human report
 *   bun ~/.claude/LIFEOS/TOOLS/TelosFreshness.ts --json          → machine-readable
 *   bun ~/.claude/LIFEOS/TOOLS/TelosFreshness.ts --bump <slug>   → mark a section fresh
 */

import { writeFileSync, existsSync, statSync, readdirSync } from "fs";
import { readTextLf, toLf } from "./lib/Eol"; // public issue #3246, @chris-wickes
import { getDAName } from "../../hooks/lib/identity"

import { basename, join, relative } from "path";
import { homedir } from "node:os";
import { getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { linesOutsideRegions } from "./TelosRegions";
import { invariant, InvariantViolation } from "./Invariant";
import { withTelosLock, type TelosLockHandle } from "./TelosLock";

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = getLifeosDir();
const TELOS_PATH = join(LIFEOS_DIR, "USER", "TELOS", "TELOS.md");
const DA_IDENTITY_PATH = join(LIFEOS_DIR, "USER", "DIGITAL_ASSISTANT", "DA_IDENTITY.md");
const PRINCIPAL_IDENTITY_PATH = join(LIFEOS_DIR, "USER", "PRINCIPAL", "PRINCIPAL_IDENTITY.md");
const PROJECTS_PATH = join(LIFEOS_DIR, "USER", "PROJECTS.md");
const CONSTITUTION_PATH = join(LIFEOS_DIR, "CONSTITUTION.md");
const PRINCIPAL_TELOS_PATH = join(LIFEOS_DIR, "USER", "TELOS", "PRINCIPAL_TELOS.md");
const ARCHITECTURE_SUMMARY_PATH = join(LIFEOS_DIR, "DOCUMENTATION", "ARCHITECTURE_SUMMARY.md");
const LIFEOS_ARCHITECTURE_PATH = join(LIFEOS_DIR, "DOCUMENTATION", "LifeosSystemArchitecture.md");
const LIFEOS_SYSTEM_ARCHITECTURE_PATH = LIFEOS_ARCHITECTURE_PATH; // alias for clarity

// ─── Threshold defaults ───────────────────────────────────────────────────
//
// Days after which a section is considered "stale" and surfaces as one of
// the most important things to review. Override per-installation by editing
// this map. The slug is the section name normalized: lowercased, words joined
// with `_`, parenthetical/em-dash suffixes dropped.

export const STALENESS_THRESHOLDS: Record<string, number> = {
  // Operational, fast-moving — short threshold
  current_state: 7,
  status: 14,

  // Active TELOS — monthly review cadence
  goals: 30,
  strategies: 30,
  ideas: 45,
  problems: 60,
  challenges: 60,
  narratives: 60,
  predictions: 60,
  risks: 30,          // the `## Risks (RN)` register — prevent/detect/respond states move monthly

  // Slow-moving foundational — quarterly review cadence
  mission: 90,
  beliefs: 90,
  models: 90,
  frames: 90,
  wisdom: 90,
  ideal_state: 90,

  // Personal preference / static — half-year review
  sparks: 180,
  team: 180,
  books: 180,
  authors: 180,
  bands: 180,
  movies: 180,
  restaurants: 180,
  food: 180,
  meetups: 180,
  civic: 180,
  learning_interests: 180,
  context_filter: 180,
  "2036": 365,

  // Effectively permanent — yearly review
  traumas: 365,
  wrong: 365,

  // Constitutional context files
  da_identity: 180,
  principal_identity: 90,
  projects: 30,
  constitution: 90,
  principal_telos: 30,
  architecture_summary: 30,

  // Source / authored docs that derivatives inherit from
  lifeos_system_architecture: 90,
};

const DEFAULT_THRESHOLD_DAYS = 180;

// ─── Types ────────────────────────────────────────────────────────────────

export interface SectionFreshness {
  /** Display name as it appears in the H2 heading. */
  name: string;
  /** Normalized slug used as the threshold-map key. */
  slug: string;
  /** Date the section was last updated. null when no marker present. */
  updated: Date | null;
  /** Days since last update; null when no marker present. */
  ageDays: number | null;
  /** Threshold in days for this section. */
  thresholdDays: number;
  /** True when ageDays > thresholdDays, OR when no marker present. */
  stale: boolean;
  /** First ~80 chars of the section body, for surface display. */
  preview: string;
  /** Approximate line of the H2 heading (1-indexed). */
  line: number;
}

export interface TelosFreshness {
  /** Path scanned. */
  path: string;
  /** Last-update timestamp from the file frontmatter, or null when absent. */
  fileUpdated: Date | null;
  /** Days since file-level update; null when absent. */
  fileAgeDays: number | null;
  /** Per-section freshness in file order. */
  sections: SectionFreshness[];
  /** Sections sorted most-stale-first; only entries where stale=true. */
  staleSections: SectionFreshness[];
  /** True when ANY section is stale OR file frontmatter missing. */
  hasStale: boolean;
  /** Count of sections present in the file. */
  totalSections: number;
}

export interface ContextFile {
  slug: string;
  path: string;
  threshold_days: number;
  derived_from?: string;
  is_auto_generated: boolean;
  /** The file carries per-H2 `<!-- updated -->` markers, so its file-level grade is
   *  its most-overdue section's, not the frontmatter alone (public issue #2177, @jacobo-ortiz). */
  sectioned?: boolean;
}

export const CONTEXT_FRESHNESS_REGISTRY: ContextFile[] = [
  { slug: "telos", path: TELOS_PATH, threshold_days: 30, is_auto_generated: false, sectioned: true },
  { slug: "da_identity", path: DA_IDENTITY_PATH, threshold_days: 180, is_auto_generated: false },
  { slug: "principal_identity", path: PRINCIPAL_IDENTITY_PATH, threshold_days: 90, is_auto_generated: false },
  { slug: "projects", path: PROJECTS_PATH, threshold_days: 30, is_auto_generated: false },
  { slug: "constitution", path: CONSTITUTION_PATH, threshold_days: 90, is_auto_generated: false },
  { slug: "principal_telos", path: PRINCIPAL_TELOS_PATH, threshold_days: 30, derived_from: TELOS_PATH, is_auto_generated: true },
  { slug: "architecture_summary", path: ARCHITECTURE_SUMMARY_PATH, threshold_days: 30, derived_from: LIFEOS_ARCHITECTURE_PATH, is_auto_generated: true },
  { slug: "lifeos_system_architecture", path: LIFEOS_SYSTEM_ARCHITECTURE_PATH, threshold_days: 90, is_auto_generated: false },
];

// ─── State-file registry (CURRENT_STATE / IDEAL_STATE dimension files) ────
//
// Built dynamically so new dimension files join the freshness surface without
// a code change. Per-file `review_cadence:` frontmatter (e.g. "30d") overrides
// the directory default. README/INDEX docs are excluded — they are structure,
// not claims.

const CURRENT_STATE_DIR = join(LIFEOS_DIR, "USER", "TELOS", "CURRENT_STATE");
const IDEAL_STATE_DIR = join(LIFEOS_DIR, "USER", "TELOS", "IDEAL_STATE");
const CURRENT_STATE_DEFAULT_THRESHOLD_DAYS = 30;
const IDEAL_STATE_DEFAULT_THRESHOLD_DAYS = 90;
const STATE_DOC_FILES = new Set(["README.md", "INDEX.md"]);

function reviewCadenceDays(path: string): number | null {
  const { fm } = fileFrontmatter(path);
  const raw = fm?.review_cadence;
  if (!raw) return null;
  const m = raw.match(/^(\d+)\s*d?$/i);
  return m ? parseInt(m[1], 10) : null;
}

/** Dimension files under CURRENT_STATE/ and IDEAL_STATE/ as freshness entries. */
export function stateFreshnessRegistry(): ContextFile[] {
  const entries: ContextFile[] = [];
  const dirs: Array<[string, string, number]> = [
    [CURRENT_STATE_DIR, "current_state", CURRENT_STATE_DEFAULT_THRESHOLD_DAYS],
    [IDEAL_STATE_DIR, "ideal_state", IDEAL_STATE_DEFAULT_THRESHOLD_DAYS],
  ];
  for (const [dir, prefix, defaultThreshold] of dirs) {
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".md") && !STATE_DOC_FILES.has(f))
      .sort();
    for (const f of files) {
      const path = join(dir, f);
      entries.push({
        slug: `${prefix}_${f.replace(/\.md$/, "").toLowerCase()}`,
        path,
        threshold_days: reviewCadenceDays(path) ?? defaultThreshold,
        is_auto_generated: false,
      });
    }
  }
  return entries;
}

/**
 * A file's own review interval in days, for a reader that knows the file by its path under the LIFEOS dir (any install
 * root): a CONTEXT_FRESHNESS_REGISTRY entry's threshold, else a CURRENT_STATE/IDEAL_STATE dimension file's
 * `review_cadence` or its directory default. Null for a file with no interval of its own (public issue #3223).
 */
export function reviewIntervalDays(lifeosRelPath: string, absPath: string): number | null {
  const entry = CONTEXT_FRESHNESS_REGISTRY.find((e) => relative(LIFEOS_DIR, e.path) === lifeosRelPath);
  if (entry) return entry.threshold_days;
  const dims: Array<[string, number]> = [
    [relative(LIFEOS_DIR, CURRENT_STATE_DIR), CURRENT_STATE_DEFAULT_THRESHOLD_DAYS],
    [relative(LIFEOS_DIR, IDEAL_STATE_DIR), IDEAL_STATE_DEFAULT_THRESHOLD_DAYS],
  ];
  for (const [dir, fallback] of dims) {
    if (relative(dir, lifeosRelPath) !== basename(lifeosRelPath)) continue;
    if (!lifeosRelPath.endsWith(".md") || STATE_DOC_FILES.has(basename(lifeosRelPath))) return null;
    return reviewCadenceDays(absPath) ?? fallback;
  }
  return null;
}

/** A-F letter grade. F covers both "overdue" and "never reviewed". */
export type FreshnessGrade = "A" | "B" | "C" | "D" | "F";

export interface FileFreshness {
  slug: string;
  path: string;
  name: string;
  /** Last write to file (any author, including auto-bumps from migrations/generators). */
  updated: Date | null;
  age_days: number | null;
  threshold_days: number;
  /** Last *principal review* of the content. Only Interview-skill review bumps this —
   *  migrations, auto-generators, and incidental writes do NOT. null when absent. */
  reviewed: Date | null;
  reviewed_age_days: number | null;
  /** Who recorded the last review. */
  reviewed_by: string | null;
  derived_from?: string;
  effective_updated: Date | null;
  effective_age_days: number | null;
  effective_threshold_days: number;
  /** Source `last_reviewed` for derived files (inherits source's review marker). */
  effective_reviewed: Date | null;
  effective_reviewed_age_days: number | null;
  stale: boolean;
  why?: string;
  is_auto_generated: boolean;
  /** Freshness score 0..100 derived from review age, NOT write age.
   *  null reviewed_age → 0 (never reviewed → grade F). */
  pct: number;
  /** Letter grade A/B/C/D/F derived from review-age:threshold ratio.
   *  A ≤25%, B ≤50%, C ≤75%, D ≤100%, F >100% OR no review marker. */
  grade: FreshnessGrade;
}

export interface ContextFreshness {
  files: FileFreshness[];
  /** Every file read, generated ones included. */
  total: number;
  /** Files a human reviews: `total` minus auto-generated derivatives. Every count
   *  and score below is over THIS population (public issue #2203, @bak3r). */
  graded_total: number;
  fresh_count: number;
  stale_count: number;
  most_stale: FileFreshness | null;
  generated_at: Date;
  /** Mean of all per-file `pct`, rounded. */
  overall_pct: number;
  /** GPA-style mean of all per-file letter grades (A=4..F=0), mapped back to a letter.
   *  ≥3.5=A, ≥2.5=B, ≥1.5=C, ≥0.5=D, else F. */
  overall_grade: FreshnessGrade;
}

/** Compute a 0..100 freshness score from review age. null age → 0 (never reviewed). */
export function freshnessPct(reviewedAgeDays: number | null, thresholdDays: number): number {
  if (reviewedAgeDays === null || thresholdDays <= 0) return 0;
  const raw = Math.round((100 * (thresholdDays - reviewedAgeDays)) / thresholdDays);
  return Math.max(0, Math.min(100, raw));
}

/** Map review-age:threshold ratio to A/B/C/D/F. null age (never reviewed) → F. */
export function freshnessGrade(reviewedAgeDays: number | null, thresholdDays: number): FreshnessGrade {
  if (reviewedAgeDays === null || thresholdDays <= 0) return "F";
  const ratio = reviewedAgeDays / thresholdDays;
  if (ratio <= 0.25) return "A";
  if (ratio <= 0.50) return "B";
  if (ratio <= 0.75) return "C";
  if (ratio <= 1.00) return "D";
  return "F";
}

const GRADE_TO_GPA: Record<FreshnessGrade, number> = { A: 4, B: 3, C: 2, D: 1, F: 0 };

/** Aggregate per-file letters via GPA mean, mapped back to a letter. */
export function aggregateGrade(grades: FreshnessGrade[]): FreshnessGrade {
  if (!grades.length) return "F";
  const mean = grades.reduce((s, g) => s + GRADE_TO_GPA[g], 0) / grades.length;
  if (mean >= 3.5) return "A";
  if (mean >= 2.5) return "B";
  if (mean >= 1.5) return "C";
  if (mean >= 0.5) return "D";
  return "F";
}

// ─── Helpers ──────────────────────────────────────────────────────────────

// Slug → legacy per-topic filename. Inverse of GenerateTelosSummary.ts's
// LEGACY_FILE_TO_SECTION: the summary reads the legacy file FIRST when it
// exists, so freshness must honor the same effective source or the two tools
// disagree — the summary shows real content while every section reports
// stale/never (public issue #1477). Keep the two maps in sync.
const LEGACY_SECTION_FILES: Record<string, string> = {
  mission:     "MISSION.md",
  goals:       "GOALS.md",
  problems:    "PROBLEMS.md",
  strategies:  "STRATEGIES.md",
  challenges:  "CHALLENGES.md",
  narratives:  "NARRATIVES.md",
  traumas:     "TRAUMAS.md",
  wrong:       "WRONG.md",
  models:      "MODELS.md",
  beliefs:     "BELIEFS.md",
  frames:      "FRAMES.md",
  wisdom:      "WISDOM.md",
  predictions: "PREDICTIONS.md",
  risks:       "RISKS.md",

  // Read-tolerance only (public PR #1587, @asdf8675309). On a split-file TELOS
  // these sections live in their own sibling files, and freshness scored every
  // one of them "never" because it only knew the thirteen above. Consolidating
  // into TELOS.md remains the correct direction — this is not an endorsement of
  // the split layout, just a refusal to misreport an install that has one.
  //
  // Deliberately NOT mirrored into GenerateTelosSummary's LEGACY_FILE_TO_SECTION:
  // that map governs what the summary RENDERS, and widening it would grow the
  // generated artifact. These twelve are read for freshness only.
  ideas:              "IDEAS.md",
  sparks:             "SPARKS.md",
  books:              "BOOKS.md",
  authors:            "AUTHORS.md",
  bands:              "BANDS.md",
  movies:             "MOVIES.md",
  restaurants:        "RESTAURANTS.md",
  food:               "FOOD_PREFERENCES.md",
  meetups:            "MEETUPS.md",
  civic:              "CIVIC.md",
  learning_interests: "LEARNING.md",
  team:               "TEAM.md",
};

/**
 * Freshness date of a section's legacy per-topic file, when that file exists
 * (frontmatter `last_updated` first, file mtime as fallback). null when the
 * install has no legacy file for the slug — the unified-TELOS.md marker is
 * then the only source, exactly as before.
 */
export function legacyTelosFilePath(slug: string, telosPath: string = TELOS_PATH): string | null {
  const filename = LEGACY_SECTION_FILES[slug];
  if (!filename) return null;
  const path = join(telosPath, "..", filename);
  return existsSync(path) ? path : null;
}

export function legacyTelosFileDate(slug: string, telosPath: string = TELOS_PATH): Date | null {
  const path = legacyTelosFilePath(slug, telosPath);
  if (!path) return null;
  const { fm } = fileFrontmatter(path);
  const fromFm = fm ? parseDate(fm.last_updated) : null;
  if (fromFm) return fromFm;
  try {
    return statSync(path).mtime;
  } catch {
    return null;
  }
}

/**
 * Normalize a heading to a stable slug for the threshold map.
 * "Current State" → "current_state"
 * "Wrong (Things I've been wrong about)" → "wrong"
 * "Status — Current Work & Recent Accomplishments" → "status"
 * "2036 — A Day in the Life..." → "2036"
 */
export function sectionSlug(heading: string): string {
  // Drop ALL parenthetical groups BEFORE the dash rule: a dash inside a
  // parenthetical (e.g. "Current State (The CURRENT -> IDEAL State)") used to
  // truncate mid-group, leaving an unclosed paren the trailing-paren regex
  // could not match — which made the Current/Ideal State sections invisible
  // to their threshold keys.
  let h = heading;
  // Innermost-out so nested groups ("Wisdom (My ... Aphorisms (from others) ...)")
  // strip completely; bounded to keep pathological input from spinning.
  for (let i = 0; i < 8 && /\([^()]*\)/.test(h); i++) {
    h = h.replace(/\s*\([^()]*\)/g, "");
  }
  return h
    .replace(/\s*[—–-].*$/, "")
    .trim()
    .toLowerCase()
    .replace(/[^\w\d]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function daysBetween(a: Date, b: Date): number {
  return Math.floor((b.getTime() - a.getTime()) / 86_400_000);
}

interface FrontmatterParseResult {
  fm: Record<string, string>;
  rest: string;
  hasFrontmatter: boolean;
}

function parseFrontmatterCore(content: string): FrontmatterParseResult {
  content = toLf(content);
  if (!content.startsWith("---\n")) return { fm: {}, rest: content, hasFrontmatter: false };
  const end = content.indexOf("\n---\n", 4);
  if (end === -1) return { fm: {}, rest: content, hasFrontmatter: false };
  const block = content.slice(4, end);
  const rest = content.slice(end + 5);
  const fm: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (m) fm[m[1]] = m[2].trim();
  }
  return { fm, rest, hasFrontmatter: true };
}

export function parseFrontmatter(content: string): { fm: Record<string, string>; rest: string } {
  const parsed = parseFrontmatterCore(content);
  return { fm: parsed.fm, rest: parsed.rest };
}

export function readFileFrontmatter(path: string): Record<string, string> | null {
  if (!existsSync(path)) {
    throw new Error(`Cannot read frontmatter; file missing: ${path}`);
  }

  const raw = readTextLf(path);
  const parsed = parseFrontmatterCore(raw);
  return parsed.hasFrontmatter ? parsed.fm : null;
}

export function parseDate(s: string | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

export const MARKER_RE = /<!--\s*updated:\s*(\d{4}-\d{2}-\d{2})(?:\s+by:\s*([^\r\n>]+?))?\s*-->/;

function freshnessAge(updated: Date | null, now: Date): number | null {
  return updated ? daysBetween(updated, now) : null;
}

function sourceThresholdDays(sourcePath: string, fallback: number): number {
  const source = CONTEXT_FRESHNESS_REGISTRY.find((entry) => entry.path === sourcePath);
  return source ? source.threshold_days : fallback;
}

function fileFrontmatter(path: string): { fm: Record<string, string> | null; missing: boolean } {
  if (!existsSync(path)) return { fm: null, missing: true };
  const raw = readTextLf(path);
  const parsed = parseFrontmatterCore(raw);
  return { fm: parsed.hasFrontmatter ? parsed.fm : null, missing: false };
}

function upsertFrontmatterLine(block: string, key: string, value: string): string {
  const line = `${key}: ${value}`;
  const re = new RegExp(`^${key}:.*$`, "m");
  // public issue #2743, @Luo0oo: function replacer, so $-patterns in a value stay literal.
  if (re.test(block)) return block.replace(re, () => line);
  return block.length ? `${block}\n${line}` : line;
}

function bumpFileFrontmatter(content: string, isoNow: string, by: string): string {
  content = toLf(content);
  if (content.startsWith("---\n")) {
    const end = content.indexOf("\n---\n", 4);
    if (end === -1) {
      throw new Error("Malformed frontmatter: opening delimiter has no closing delimiter");
    }

    let fmBlock = content.slice(4, end);
    fmBlock = upsertFrontmatterLine(fmBlock, "last_updated", isoNow);
    fmBlock = upsertFrontmatterLine(fmBlock, "last_updated_by", by);
    return "---\n" + fmBlock + "\n---\n" + content.slice(end + 5);
  }

  const separator = content.startsWith("<!-- CONTEXT-BUDGET") ? "" : "\n";
  return (
    `---\n` +
    `last_updated: ${isoNow}\n` +
    `last_updated_by: ${by}\n` +
    `---\n` +
    separator +
    content
  );
}

// ─── Reader ───────────────────────────────────────────────────────────────

export function readTelosFreshness(path: string = TELOS_PATH): TelosFreshness {
  if (!existsSync(path)) {
    return {
      path,
      fileUpdated: null,
      fileAgeDays: null,
      sections: [],
      staleSections: [],
      hasStale: true,
      totalSections: 0,
    };
  }

  const raw = readTextLf(path);
  const { fm } = parseFrontmatter(raw);
  let fileUpdated = parseDate(fm.last_updated);
  // Template TELOS.md with no frontmatter but real legacy per-topic files:
  // the newest legacy file dates the corpus (issue #1477). Installs whose
  // TELOS.md carries frontmatter are untouched by this fallback.
  if (!fileUpdated) {
    const legacyDates = Object.keys(LEGACY_SECTION_FILES)
      .map((slug) => legacyTelosFileDate(slug, path))
      .filter((d): d is Date => d !== null);
    if (legacyDates.length) {
      fileUpdated = new Date(Math.max(...legacyDates.map((d) => d.getTime())));
    }
  }
  const now = new Date();
  const fileAgeDays = fileUpdated ? daysBetween(fileUpdated, now) : null;

  // Only hand-written lines count: the machine-owned AUTOMATED regions
  // (TelosRegions.ts) are skipped, so a region render never moves a section's
  // date, staleness or preview. `kept` holds each kept line's real
  // 1-based number so `line` still points into the file on disk.
  const kept = linesOutsideRegions(raw);
  const lines = kept.map((l) => l.text);
  const sections: SectionFreshness[] = [];

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^##\s+(.+?)\s*$/);
    if (!m) continue;

    const name = m[1].trim();
    const slug = sectionSlug(name);
    const thresholdDays = STALENESS_THRESHOLDS[slug] ?? DEFAULT_THRESHOLD_DAYS;

    // Look for the marker in the next 3 lines.
    let updated: Date | null = null;
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
      const mk = lines[j].match(MARKER_RE);
      if (mk) {
        updated = parseDate(mk[1]);
        break;
      }
    }

    // No marker → effective-source fallback: if this install still authors the
    // section in a legacy per-topic file (the file GenerateTelosSummary reads
    // FIRST), that file's freshness IS the section's freshness (issue #1477).
    if (!updated) updated = legacyTelosFileDate(slug, path);

    // First substantive line of the section body, for preview.
    let preview = "";
    for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
      const t = lines[j].trim();
      if (!t || t.startsWith("<!--") || t.startsWith(">") || t.startsWith("---")) continue;
      preview = t.replace(/^[#>*\-\s]+/, "").slice(0, 80);
      break;
    }

    const ageDays = updated ? daysBetween(updated, now) : null;
    const stale = ageDays === null || ageDays > thresholdDays;

    sections.push({ name, slug, updated, ageDays, thresholdDays, stale, preview, line: kept[i].line });
  }

  const staleSections = sections
    .filter((s) => s.stale)
    .sort((a, b) => {
      const aOver = (a.ageDays ?? 9999) - a.thresholdDays;
      const bOver = (b.ageDays ?? 9999) - b.thresholdDays;
      return bOver - aOver;
    });

  return {
    path,
    fileUpdated,
    fileAgeDays,
    sections,
    staleSections,
    hasStale: staleSections.length > 0 || fileUpdated === null,
    totalSections: sections.length,
  };
}

/**
 * Pick the single file to surface as "most stale".
 *
 * Ordering is most-overdue first. On a tie, a hand-authored file beats an
 * auto-generated one, and a derived winner is redirected to the source it
 * inherits its freshness from — reviewing the derivative is a no-op, since
 * the generator overwrites it from the source anyway.
 *
 * A derived file and its source tie by construction (the derivative inherits
 * both the source's review marker and its threshold), so registry order alone
 * decided the winner and pointed the principal at a file they cannot fix.
 * public issue #1780, @jacobo-ortiz
 */
export function pickMostStale(
  all: FileFreshness[],
  stale: FileFreshness[],
): FileFreshness | null {
  const winner =
    stale
      .slice()
      .sort((a, b) => {
        const aOver = (a.effective_reviewed_age_days ?? 9999) - a.effective_threshold_days;
        const bOver = (b.effective_reviewed_age_days ?? 9999) - b.effective_threshold_days;
        if (bOver !== aOver) return bOver - aOver;
        return Number(a.is_auto_generated) - Number(b.is_auto_generated);
      })[0] ?? null;

  if (!winner?.derived_from) return winner;
  return all.find((file) => file.path === winner.derived_from) ?? winner;
}

/**
 * The review clock of a sectioned file: the section furthest past its own
 * threshold (an unmarked section counts as never reviewed). null when the file
 * has no sections, so the caller falls back to frontmatter `last_reviewed`.
 * public issue #2177, @jacobo-ortiz
 */
function sectionedReview(
  path: string,
  now: Date,
): { reviewed: Date | null; ageDays: number | null; thresholdDays: number; slug: string } | null {
  const { sections } = readTelosFreshness(path);
  if (sections.length === 0) return null;
  const over = (s: SectionFreshness) => (freshnessAge(s.updated, now) ?? 9999) - s.thresholdDays;
  let worst = sections[0];
  for (const s of sections) if (over(s) > over(worst)) worst = s;
  return {
    reviewed: worst.updated,
    ageDays: freshnessAge(worst.updated, now),
    thresholdDays: worst.thresholdDays,
    slug: worst.slug,
  };
}

export function fileFreshnessFor(entry: ContextFile, now: Date): FileFreshness {
    const own = fileFrontmatter(entry.path);
    const updated = own.fm ? parseDate(own.fm.last_updated) : null;
    const age_days = freshnessAge(updated, now);
    const reviewed = own.fm ? parseDate(own.fm.last_reviewed) : null;
    const reviewed_age_days = freshnessAge(reviewed, now);
    const reviewed_by = own.fm?.last_reviewed_by ?? null;

    let effective_updated = updated;
    let effective_age_days = age_days;
    let effective_threshold_days = entry.threshold_days;
    let effective_reviewed = reviewed;
    let effective_reviewed_age_days = reviewed_age_days;
    let why: string | undefined;

    if (entry.derived_from) {
      effective_threshold_days = sourceThresholdDays(entry.derived_from, entry.threshold_days);
      const source = fileFrontmatter(entry.derived_from);
      if (source.missing || !source.fm) {
        effective_updated = null;
        effective_age_days = null;
        effective_reviewed = null;
        effective_reviewed_age_days = null;
        why = "source missing";
      } else {
        effective_updated = parseDate(source.fm.last_updated);
        effective_age_days = freshnessAge(effective_updated, now);
        effective_reviewed = parseDate(source.fm.last_reviewed);
        effective_reviewed_age_days = freshnessAge(effective_reviewed, now);
      }
    } else if (own.missing || !own.fm) {
      why = "no frontmatter";
    }

    // A sectioned file (TELOS.md) is graded from its sections, and its derivative
    // inherits that grade, so the file grade can never contradict the section walk.
    const sectionedPath = entry.sectioned
      ? entry.path
      : entry.derived_from && CONTEXT_FRESHNESS_REGISTRY.find((e) => e.path === entry.derived_from)?.sectioned
        ? entry.derived_from
        : null;
    const sectionGrade = sectionedPath ? sectionedReview(sectionedPath, now) : null;
    let sectionOverdue: string | undefined;
    if (sectionGrade) {
      effective_reviewed = sectionGrade.reviewed;
      effective_reviewed_age_days = sectionGrade.ageDays;
      effective_threshold_days = sectionGrade.thresholdDays;
      sectionOverdue = sectionGrade.slug;
      why = undefined;
    }

    // Stale and grade are driven by REVIEW age, not write age.
    // No review marker → stale (and grade F).
    const stale =
      effective_reviewed_age_days === null ||
      effective_reviewed_age_days > effective_threshold_days;
    if (stale && why === undefined) {
      why = sectionOverdue
        ? `section overdue: ${sectionOverdue}`
        : effective_reviewed === null ? "never reviewed" : "review overdue";
    }

    return {
      slug: entry.slug,
      path: entry.path,
      name: basename(entry.path),
      updated,
      age_days,
      threshold_days: entry.threshold_days,
      reviewed,
      reviewed_age_days,
      reviewed_by,
      derived_from: entry.derived_from,
      effective_updated,
      effective_age_days,
      effective_threshold_days,
      effective_reviewed,
      effective_reviewed_age_days,
      stale,
      why,
      is_auto_generated: entry.is_auto_generated,
      pct: freshnessPct(effective_reviewed_age_days, effective_threshold_days),
      grade: freshnessGrade(effective_reviewed_age_days, effective_threshold_days),
    };
}

/** Derivatives (PRINCIPAL_TELOS, ARCHITECTURE_SUMMARY) are reviewed through their
 *  source; they stay listed in `files` but are never scored or counted
 *  (public issue #2203, @bak3r). */
export function gradedFiles(files: FileFreshness[]): FileFreshness[] {
  return files.filter((file) => !file.is_auto_generated);
}

function assembleContextFreshness(files: FileFreshness[], now: Date): ContextFreshness {
  const graded = gradedFiles(files);
  const staleFiles = graded.filter((file) => file.stale);
  const most_stale = pickMostStale(files, staleFiles);

  const overall_pct = graded.length
    ? Math.round(graded.reduce((sum, f) => sum + f.pct, 0) / graded.length)
    : 0;
  const overall_grade = aggregateGrade(graded.map((f) => f.grade));

  return {
    files,
    total: files.length,
    graded_total: graded.length,
    fresh_count: graded.length - staleFiles.length,
    stale_count: staleFiles.length,
    most_stale,
    generated_at: now,
    overall_pct,
    overall_grade,
  };
}

export function readContextFreshness(): ContextFreshness {
  const now = new Date();
  const files = CONTEXT_FRESHNESS_REGISTRY.map((entry) => fileFreshnessFor(entry, now));
  return assembleContextFreshness(files, now);
}

/**
 * Freshness across the CURRENT_STATE/ and IDEAL_STATE/ dimension files —
 * the same ContextFreshness shape as readContextFreshness(), over the
 * dynamic state registry. Never reviewed → stale + grade F, honestly.
 */
export function readStateFreshness(): ContextFreshness {
  const now = new Date();
  const files = stateFreshnessRegistry().map((entry) => fileFreshnessFor(entry, now));
  return assembleContextFreshness(files, now);
}

// ─── Writer ───────────────────────────────────────────────────────────────

/**
 * Refresh the statusline cache file after a successful frontmatter mutation.
 * Failures are swallowed — cache desync is recoverable; bump callers must not
 * fail because the render-path cache could not be written.
 */
function refreshFreshnessCache(): void {
  try {
    // Lazy-load to avoid a circular import at module init.
    const mod = require("./FreshnessCache") as typeof import("./FreshnessCache");
    mod.writeFreshnessCache();
  } catch {
    // ignore — see doc above.
  }
}

/**
 * Update the per-section marker (and bump the file frontmatter) to today.
 * When `slug` is omitted, only the file-level marker is bumped.
 *
 * Idempotent: safe to call repeatedly; each call writes today's date.
 */
export function bumpTelosTimestamp(
  slug?: string,
  by: string = getDAName(),
  path: string = TELOS_PATH,
): { changed: boolean; sectionFound: boolean } {
  if (!existsSync(path)) return { changed: false, sectionFound: false };
  // The read and the write run under the shared TELOS lock, so a concurrent
  // editor save or region write cannot land in between and be overwritten.
  // A busy lock throws TelosLockTimeout and nothing is written.
  const result = withTelosLock(path, (lock) => bumpTelosTimestampLocked(slug, by, path, lock));
  if (result.changed) refreshFreshnessCache();
  return result;
}

function bumpTelosTimestampLocked(
  slug: string | undefined,
  by: string,
  path: string,
  lock: TelosLockHandle,
): { changed: boolean; sectionFound: boolean } {
  const today = new Date().toISOString().slice(0, 10);
  const isoNow = new Date().toISOString();
  const updatedBy = by.replace(/[\r\n\u2028\u2029]+/g, " ");
  let raw = readTextLf(path);

  // ─── Bump frontmatter (always) ───
  if (raw.startsWith("---\n")) {
    const end = raw.indexOf("\n---\n", 4);
    if (end !== -1) {
      let fmBlock = raw.slice(4, end);
      fmBlock = upsertFrontmatterLine(fmBlock, "last_updated", isoNow);
      fmBlock = upsertFrontmatterLine(fmBlock, "last_updated_by", updatedBy);
      raw = "---\n" + fmBlock + "\n---\n" + raw.slice(end + 5);
    }
  }

  let sectionFound = !slug;

  // ─── Bump per-section marker ───
  if (slug) {
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^##\s+(.+?)\s*$/);
      if (!m) continue;
      if (sectionSlug(m[1].trim()) !== slug) continue;
      sectionFound = true;

      // Look for an existing marker in the next 3 lines.
      let markerLine = -1;
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        if (MARKER_RE.test(lines[j])) {
          markerLine = j;
          break;
        }
      }

      const markerAuthor = updatedBy.replace(/>+/g, " ").trim();
      const newMarker = `<!-- updated: ${today}${markerAuthor ? ` by:${markerAuthor}` : ""} -->`;
      if (markerLine !== -1) {
        lines[markerLine] = lines[markerLine].replace(MARKER_RE, () => newMarker);
      } else {
        // Insert immediately after the heading.
        lines.splice(i + 1, 0, newMarker);
      }
      break;
    }
    raw = lines.join("\n");
  }

  invariant(lock.held(), `TELOS lock on ${path} was lost before the timestamp write`);
  writeFileSync(path, raw);
  return { changed: true, sectionFound };
}

export function bumpContextTimestamp(filePath: string, by: string = getDAName()): { changed: boolean } {
  if (!existsSync(filePath)) return { changed: false };

  const changed = withTelosLock(filePath, (lock) => {
    const raw = readTextLf(filePath);
    const next = bumpFileFrontmatter(raw, new Date().toISOString(), by);
    if (next === raw) return false;
    invariant(lock.held(), `lock on ${filePath} was lost before the timestamp write`);
    writeFileSync(filePath, next);
    return true;
  });
  if (changed) refreshFreshnessCache();
  return { changed };
}

/**
 * Bump the `last_reviewed:` marker (and `last_reviewed_by:`) on a context file.
 * Distinct from `bumpContextTimestamp`: this signals an explicit *principal review*
 * of the content, NOT a file write. Migrations and auto-generators must not call this.
 * Only the Interview skill (or equivalent principal-driven review flow) should bump
 * `last_reviewed`. Freshness grades A-F are computed against this field.
 */
export function bumpReviewedTimestamp(filePath: string, by: string = "user"): { changed: boolean } {
  if (!existsSync(filePath)) return { changed: false };
  const changed = withTelosLock(filePath, (lock) => bumpReviewedTimestampLocked(filePath, by, lock));
  if (changed) refreshFreshnessCache();
  return { changed };
}

function bumpReviewedTimestampLocked(filePath: string, by: string, lock: TelosLockHandle): boolean {
  const raw = readTextLf(filePath);
  const isoNow = new Date().toISOString();

  let next = raw;
  if (next.startsWith("---\n")) {
    const end = next.indexOf("\n---\n", 4);
    if (end !== -1) {
      let fmBlock = next.slice(4, end);
      fmBlock = upsertFrontmatterLine(fmBlock, "last_reviewed", isoNow);
      fmBlock = upsertFrontmatterLine(fmBlock, "last_reviewed_by", by);
      next = "---\n" + fmBlock + "\n---\n" + next.slice(end + 5);
    } else {
      throw new Error("Malformed frontmatter: opening delimiter has no closing delimiter");
    }
  } else {
    // No frontmatter at all — create one with just the review fields.
    const separator = next.startsWith("<!--") ? "" : "\n";
    next =
      `---\n` +
      `last_reviewed: ${isoNow}\n` +
      `last_reviewed_by: ${by}\n` +
      `---\n` +
      separator +
      next;
  }

  if (next === raw) return false;
  invariant(lock.held(), `lock on ${filePath} was lost before the review-timestamp write`);
  writeFileSync(filePath, next);
  return true;
}

/**
 * Stamp a context file after a PROGRAMMATIC write — the memory reviewer applying a
 * proposal, ProposalGC removing one, any automated appender to an always-loaded file.
 *
 * Does two things in one read-modify-write:
 *   1. `last_updated` / `last_updated_by` → now / `by` (the freshness write clock).
 *   2. `provenance: template` → `customized`, and ONLY that transition.
 *
 * Why (2) matters: `PULSE/Tools/ReleaseAudit.ts` treats `provenance: template` as the
 * ship permit for anything under `LIFEOS/USER/` — "only template may ship". A file the
 * memory loop has written principal content into is no longer a template, and saying so
 * in the header is what keeps the release audit honest. The key is never invented: a file
 * carrying no `provenance` keeps none, because the audit's missing-key case is already a
 * violation and inventing one would paper over it. `customized` (not `mixed`) matches
 * every existing writer of this transition — MarkCustomized.ts.
 *
 * `last_reviewed` is deliberately untouched — only a principal review bumps that
 * (see `bumpReviewedTimestamp`), and a machine write is not a review.
 *
 * Best-effort by contract: returns `{ changed: false }` rather than throwing, so a
 * stamping failure can never cost the caller the write it just made.
 *
 * Ported from public PR #1667, @elhoim.
 */
export function stampContextWrite(
  filePath: string,
  by: string,
): { changed: boolean; provenanceFlipped: boolean; error?: string } {
  try {
    if (!existsSync(filePath)) return { changed: false, provenanceFlipped: false };
    const result = withTelosLock(filePath, (lock) => stampContextWriteLocked(filePath, by, lock));
    if (result.changed) refreshFreshnessCache();
    return result;
  } catch (err) {
    // Never fail a caller's write because the header could not be stamped, but a
    // stamp skipped for a busy lock or a bad file is said out loud, never swallowed.
    if (err instanceof InvariantViolation) throw err;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[TelosFreshness] stamp skipped for ${filePath}: ${message}`);
    // `error` tells a skipped stamp apart from "already stamped" (public issue #2501, @drpaulobernardy).
    return { changed: false, provenanceFlipped: false, error: message };
  }
}

function stampContextWriteLocked(
  filePath: string,
  by: string,
  lock: TelosLockHandle,
): { changed: boolean; provenanceFlipped: boolean } {
  const raw = readTextLf(filePath);
  let next = bumpFileFrontmatter(raw, new Date().toISOString(), by);

  let provenanceFlipped = false;
  const end = next.indexOf("\n---\n", 4);
  if (next.startsWith("---\n") && end !== -1) {
    const fmBlock = next.slice(4, end);
    if (/^provenance:[ \t]*template[ \t]*$/m.test(fmBlock)) {
      next =
        "---\n" +
        fmBlock.replace(/^provenance:[ \t]*template[ \t]*$/m, "provenance: customized") +
        "\n---\n" +
        next.slice(end + 5);
      provenanceFlipped = true;
    }
  }

  if (next === raw) return { changed: false, provenanceFlipped: false };
  invariant(lock.held(), `lock on ${filePath} was lost before the stamp write`);
  writeFileSync(filePath, next);
  return { changed: true, provenanceFlipped };
}

// ─── CLI ──────────────────────────────────────────────────────────────────

function formatHuman(f: TelosFreshness): string {
  const lines: string[] = [];
  lines.push(`═══ TELOS Freshness — ${f.path.replace(HOME, "~")} ═══`);
  lines.push("");
  if (f.fileUpdated) {
    lines.push(`File-level: last_updated ${f.fileUpdated.toISOString().slice(0, 10)} (${f.fileAgeDays}d ago)`);
  } else {
    lines.push(`File-level: NO frontmatter — run migration`);
  }
  lines.push(`Sections:   ${f.totalSections} total · ${f.staleSections.length} stale`);
  lines.push("");

  if (f.staleSections.length) {
    lines.push("── Most-stale (sorted by days-over-threshold) ──");
    for (const s of f.staleSections) {
      const age = s.ageDays === null ? "no marker" : `${s.ageDays}d`;
      lines.push(`  ⚠ ${s.name.padEnd(28)} ${age.padStart(10)} (threshold ${s.thresholdDays}d) — ${s.preview}`);
    }
    lines.push("");
  }

  lines.push("── All sections ──");
  for (const s of f.sections) {
    const age = s.ageDays === null ? "—" : `${s.ageDays}d`;
    const flag = s.stale ? "⚠" : "✓";
    lines.push(`  ${flag} ${s.name.padEnd(28)} ${age.padStart(6)} / ${s.thresholdDays}d`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const bumpIdx = args.indexOf("--bump");
  if (bumpIdx !== -1) {
    const slug = args[bumpIdx + 1];
    const result = bumpTelosTimestamp(slug);
    if (slug && !result.sectionFound) {
      console.error(`Section "${slug}" not found in TELOS.md`);
      process.exit(2);
    }
    console.log(`✅ Bumped ${slug ?? "file-level"} timestamp`);
    process.exit(0);
  }

  const f = readTelosFreshness();
  if (args.includes("--context")) {
    console.log(JSON.stringify(readContextFreshness(), null, 2));
  } else if (args.includes("--state")) {
    console.log(JSON.stringify(readStateFreshness(), null, 2));
  } else if (args.includes("--json")) {
    console.log(JSON.stringify(f, null, 2));
  } else {
    console.log(formatHuman(f));
  }
}
