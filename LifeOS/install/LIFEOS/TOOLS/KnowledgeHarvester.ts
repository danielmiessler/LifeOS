#!/usr/bin/env bun
/**
 * @version 1.0.3.33
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * KnowledgeHarvester — Harvest knowledge from LifeOS memory into KNOWLEDGE/
 *
 * Harvest STAGES candidates into KNOWLEDGE/_harvest-queue/<Domain>/ for review;
 * notes only enter KNOWLEDGE/<Domain>/ via an explicit `promote` (#1171/#1351).
 * Harness auto-memory (~/.claude/projects/<project>/memory) is disabled by design and is
 * not an input; sources are WORK/ ISAs, reflections and RESEARCH/.
 *
 * Commands:
 *   harvest              Stage candidates from all sources (WORK/, reflections, RESEARCH/)
 *   harvest --source X   Harvest from specific source (work|reflections|research)
 *   harvest --dry-run    Preview without writing
 *   review               List staged notes pending review (read-only)
 *   promote <slug>       Promote staged note into KNOWLEDGE/ (--all for everything)
 *   reject <slug>        Delete staged note without promoting (--all for everything)
 *   status               Archive health dashboard
 *   index                Regenerate all MOC dashboards
 *   contradictions       Find note pairs with high tag overlap (candidates for semantic review)
 *   repair-links         Repoint broken [[wikilinks]] to the page they meant (--dry-run default, --apply writes)
 *
 * Examples:
 *   bun KnowledgeHarvester.ts harvest
 *   bun KnowledgeHarvester.ts harvest --source work --dry-run
 *   bun KnowledgeHarvester.ts review
 *   bun KnowledgeHarvester.ts promote Ideas/my-note
 *   bun KnowledgeHarvester.ts status
 */

import { parseArgs } from "util";
import * as fs from "fs";
import * as path from "path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { getClaudeDir, getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { bumpMemoryGeneration } from "./MemoryRetriever";
import { ALL_DIRS, DIR_TO_TYPE, normalize, parseNote, serializeNote, type CanonicalType, type ParsedNote } from "./KnowledgeSchema.ts"; // public PR #2149, @Bowlerjim; PR #2143, @joecoxtech
import { assertAnswerArtifact } from "./AnswerArtifact";
import { invariant } from "./Invariant";
import { confinedPath } from "./lib/Boundary";
import { foldAccents } from "./lib/FoldText"; // public issue #2505, @drpaulobernardy
import { scriptSuffix, wordTokens } from "./lib/UnicodeKey"; // public discussion #3107

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


// ============================================================================
// Configuration
// ============================================================================

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = getLifeosDir();
const MEMORY_DIR = path.join(LIFEOS_DIR, "MEMORY");
const KNOWLEDGE_DIR = path.join(MEMORY_DIR, "KNOWLEDGE");
const WORK_DIR = path.join(MEMORY_DIR, "WORK");
const LEARNING_DIR = path.join(MEMORY_DIR, "LEARNING");
const RESEARCH_DIR = path.join(MEMORY_DIR, "RESEARCH");
const HARVEST_QUEUE_DIR = path.join(KNOWLEDGE_DIR, "_harvest-queue");
const ARCHIVE_DIR = path.join(KNOWLEDGE_DIR, "_archive");


/**
 * Single-pass backlink index over KNOWLEDGE/ (public PR #1574, @asdf8675309).
 * Reads every note once and tallies [[target]] wikilinks into a
 * slug -> distinct-source-note-count Map. Replaces the per-note `rg -c` scan,
 * which made MOC regeneration and seedling expiry quadratic and over-counted three ways: prefix match ([[foo]]
 * counted toward [[foo-bar]]), summed matching LINES instead of distinct
 * source notes, and included generated _*.md MOCs (whose link lists inflate
 * every count) plus self-links. New counts are therefore <= the old ones —
 * the safe direction for both consumers (MOC "Most Referenced" is a cosmetic
 * ranking; seedling expiry branches only on > 0, now keyed to REAL inbound
 * note-links rather than MOC self-listing).
 */
function computeBacklinks(): Map<string, number> {
  const sources = new Map<string, Set<string>>();
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith("_")) continue; // generated MOCs/schema + _archive
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const sourceSlug = entry.name.replace(/\.md$/, "").toLowerCase();
      let content = "";
      try { content = fs.readFileSync(full, "utf-8"); } catch { continue; }
      for (const m of content.matchAll(/\[\[([^\]]+?)\]\]/g)) {
        // [[target]], [[target|alias]], [[domain/target#anchor]] -> bare slug
        const target = m[1].split("|")[0].split("#")[0].trim().toLowerCase().split("/").pop() || "";
        if (!target || target === sourceSlug) continue; // self-links never count
        if (!sources.has(target)) sources.set(target, new Set());
        sources.get(target)!.add(full);
      }
    }
  };
  walk(KNOWLEDGE_DIR);
  const counts = new Map<string, number>();
  for (const [target, srcs] of sources) counts.set(target, srcs.size);
  return counts;
}

/**
 * WORK roots — the central MEMORY/WORK. Per-project trees under the disabled
 * auto-memory path are no longer scanned.
 */
function getWorkRoots(): Array<{ dir: string; project: string | null }> {
  return [{ dir: WORK_DIR, project: null }];
}

const HARVEST_STATE_FILE = path.join(KNOWLEDGE_DIR, ".harvest-state.json");
const REFLECTIONS_FILE = path.join(LEARNING_DIR, "REFLECTIONS", "algorithm-reflections.jsonl");

const MAX_NOTES_PER_HARVEST_DEFAULT = 5;
const MAX_NOTES_BACKFILL = 50;
const SEEDLING_EXPIRY_DAYS = 90;

// All six note types (kb-v3 CANONICAL_TYPES). Using KnowledgeSchema.ALL_DIRS as the single
// source prevents drift where Books or Blogs notes would be invisible to the harvester (public PR #2149, @Bowlerjim).
const DOMAINS = ALL_DIRS;

/**
 * Queue JSON is untrusted input: a domain is only ever a member of DOMAINS
 * (case-insensitive match returns the canonical spelling), never a path.
 * Anything else, including "../Ideas", falls back to "Ideas".
 */
export function queueDomain(raw: unknown): string {
  if (typeof raw !== "string") return "Ideas";
  return DOMAINS.find((d) => d.toLowerCase() === raw.trim().toLowerCase()) ?? "Ideas";
}

// Object type classification keywords
const TYPE_KEYWORDS: Record<string, string[]> = {
  People: ["osint", "person", "contact", "linkedin", "career", "background", "dossier", "profile", "biography"],
  Companies: ["company", "corporation", "startup", "organization", "acquired", "revenue", "employees", "founded"],
  Ideas: ["insight", "pattern", "thesis", "analysis", "framework", "discovery", "finding", "principle", "technique"],
  Research: ["research", "investigation", "multi-source", "extensive", "deep-dive", "methodology", "findings", "verified", "agents"],
};

// ============================================================================
// Types
// ============================================================================

interface HarvestState {
  lastHarvest: string;          // ISO timestamp
  harvestedPaths: string[];     // Source paths already harvested
  totalHarvested: number;
}

export interface HarvestCandidate {
  sourcePath: string;
  title: string;
  content: string;
  domain: string;
  type: "person" | "company" | "idea" | "research";
  tags: string[];
  /** Project instance the candidate came from (multi-instance scan, #1170) */
  sourceProject?: string;
  /** Queue JSON file to remove AFTER the candidate is successfully staged (#1351) */
  queueFile?: string;
}

interface ArchiveStats {
  totalNotes: number;
  byDomain: Record<string, number>;
  byStatus: Record<string, number>;
  byType: Record<string, number>;
  orphanLinks: string[];
  staleSeedlings: string[];
  lastHarvest: string | null;
}

/** The single persistence boundary for harvested markdown artifacts. */
/**
 * The physical path a harvest write or read may touch: its parent directory must
 * dereference inside `root`, and the leaf itself must not be a symlink (dangling or
 * not), because existsSync reads a dangling link as absent and a plain write would
 * follow it out of the tree. Returns the leaf under the real parent; throws otherwise.
 */
export function confineHarvestPath(root: string, p: string): string {
  const realParent = confinedPath(root, path.dirname(p));
  invariant(realParent !== null, `confineHarvestPath: ${p} resolves outside ${root}`);
  let leaf: fs.Stats | null = null;
  try { leaf = fs.lstatSync(p); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  invariant(!leaf || !leaf.isSymbolicLink(), `confineHarvestPath: ${p} is a symlink`);
  return path.join(realParent, path.basename(p));
}

/**
 * Write a harvested note. When `root` is given the target is confined to it first.
 * The bytes go to an exclusively created (O_EXCL | O_NOFOLLOW, mode 0600) temp file
 * in the target's own directory and are renamed over the target; rename replaces a
 * link at the target rather than following it, so no write ever leaves the tree.
 */
export function writeHarvestedArtifact(targetPath: string, content: string, root?: string, replace = true): void {
  assertAnswerArtifact(content);
  const target = root ? confineHarvestPath(root, targetPath) : targetPath;
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
    if (replace) fs.renameSync(tmp, target);
    else fs.linkSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function harvestDirectory(root: string, directory: string, create: true): string;
function harvestDirectory(root: string, directory: string, create?: false): string | null;
function harvestDirectory(root: string, directory: string, create = false): string | null {
  const target = confineHarvestPath(root, directory);
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!st && create) fs.mkdirSync(target, { recursive: true });
  else if (!st) return null;
  invariant(fs.lstatSync(target).isDirectory(), `expected a harvest directory: ${directory}`);
  return target;
}

// ============================================================================
// Harvest State Management
// ============================================================================

function loadHarvestState(): HarvestState {
  if (fs.existsSync(HARVEST_STATE_FILE)) {
    return JSON.parse(fs.readFileSync(HARVEST_STATE_FILE, "utf-8"));
  }
  return { lastHarvest: "1970-01-01T00:00:00Z", harvestedPaths: [], totalHarvested: 0 };
}

function saveHarvestState(state: HarvestState): void {
  fs.writeFileSync(HARVEST_STATE_FILE, JSON.stringify(state, null, 2));
}

// ============================================================================
// Source Scanners
// ============================================================================

function scanWorkISAs(state: HarvestState, backfillMode: boolean = false): HarvestCandidate[] {
  const candidates: HarvestCandidate[] = [];

  for (const root of getWorkRoots()) {
    candidates.push(...scanWorkRoot(root.dir, root.project, state, backfillMode));
  }
  return candidates;
}

function scanWorkRoot(workRoot: string, project: string | null, state: HarvestState, backfillMode: boolean): HarvestCandidate[] {
  const candidates: HarvestCandidate[] = [];
  if (!fs.existsSync(workRoot)) return candidates;

  // Get work directories sorted by name (timestamp-prefixed)
  const allWorkDirs = fs.readdirSync(workRoot)
    .filter(d => {
      try { return fs.statSync(path.join(workRoot, d)).isDirectory(); }
      catch { return false; }
    })
    .sort()
    .reverse();
  // In normal mode scan last 100, in backfill scan all
  const workDirs = backfillMode ? allWorkDirs : allWorkDirs.slice(0, 100);

  for (const dir of workDirs) {
    const isaPath = path.join(workRoot, dir, "ISA.md");
    if (!fs.existsSync(isaPath)) continue;
    if (state.harvestedPaths.includes(isaPath)) continue;

    const content = fs.readFileSync(isaPath, "utf-8");
    const frontmatter = parseFrontmatter(content);

    // Quality filter: only harvest completed work
    if (frontmatter.phase !== "complete" && frontmatter.phase !== "learn") continue;

    // Harvest only an explicit `## Knowledge` section written by the Algorithm LEARN phase (legacy v3.16.0 ISAs;
    // v3.17.0+ writes directly to KNOWLEDGE/). An ISA without one is skipped: Decisions and Verification are session
    // bookkeeping, and harvesting them filed junk seedlings (public PR #3242, @asdf8675309).
    const knowledgeSection = extractSection(content, "Knowledge");
    if (knowledgeSection && !knowledgeSection.includes("SKIP")) {
      // Parse explicit flags: "- NEW technology/slug — description" or "- UPDATED domain/slug — description"
      const flagLines = knowledgeSection.split("\n").filter(l => /^- (NEW|UPDATED)\s/.test(l.trim()));
      for (const line of flagLines) {
        const match = line.match(/^- (?:NEW|UPDATED)\s+(\w+)\/(\S+)\s*[—-]\s*(.+)$/);
        if (match) {
          const [, flagDomain, slug, description] = match;
          const domainName = DOMAINS.find(d => d.toLowerCase() === flagDomain.toLowerCase()) || "Ideas";
          const flagKey = `${isaPath}:knowledge:${slug}`;
          if (state.harvestedPaths.includes(flagKey)) continue;
          candidates.push({
            sourcePath: flagKey,
            title: description.trim(),
            content: `Flagged by Algorithm LEARN phase.\n\n**Source ISA:** ${dir}\n**Task:** ${frontmatter.task || dir}\n\n${description}`,
            domain: domainName,
            type: "idea",
            tags: extractTags(content),
            sourceProject: project ?? undefined,
          });
        }
      }
    }
  }
  return candidates;
}

function scanReflections(_state: HarvestState): HarvestCandidate[] {
  // DISABLED: Algorithm reflections are task metrics, not knowledge.
  // They belong in LEARNING/REFLECTIONS/, not KNOWLEDGE/.
  // See _schema.md "What Does NOT Belong in KNOWLEDGE/" section.
  return [];
}

function scanResearch(state: HarvestState): HarvestCandidate[] {
  const candidates: HarvestCandidate[] = [];
  if (!fs.existsSync(RESEARCH_DIR)) return candidates;

  // Walk RESEARCH/ recursively
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(fullPath); continue; }
      if (!entry.name.endsWith(".md")) continue;
      // Skip scaffolding: README, indexes, dashboards, underscore-prefixed files (#1351)
      if (/^(readme|index|_index|dashboard)\.md$/i.test(entry.name) || entry.name.startsWith("_")) continue;
      if (state.harvestedPaths.includes(fullPath)) continue;

      const content = fs.readFileSync(fullPath, "utf-8");
      if (content.length < 200) continue; // Skip stubs

      const fm = parseFrontmatter(content);
      if (fm.type === "moc" || fm.type === "dashboard" || fm.type === "index") continue; // Scaffolding, not knowledge

      const domain = classifyDomain(content, {});
      const type = domain === "People" ? "person" as const :
                   domain === "Companies" ? "company" as const : "idea" as const;
      candidates.push({
        sourcePath: fullPath,
        title: entry.name.replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-\d{6}_/, "").replace(/_/g, " "),
        content: content.substring(0, 5000), // Cap content length
        domain,
        type,
        tags: extractTags(content),
      });
    }
  }
  walk(RESEARCH_DIR);
  return candidates;
}

/**
 * Dedupe key for a queue JSON candidate. A mined file (`mine_..._L<n>.json`) written before
 * public issue #2713 (@drpaulobernardy) carries only its session id, which every candidate of
 * that session shared, so the ones past the per-run cap were deduped forever. Those get the
 * line appended, matching what SessionHarvester now writes.
 */
export function queueSourceKey(file: string, sourcePath: unknown): string {
  if (typeof sourcePath !== "string" || !sourcePath) return `queue:${file}`;
  const line = file.match(/^mine_.*_L(\d+)\.json$/)?.[1];
  return line && !sourcePath.endsWith(`:L${line}`) ? `${sourcePath}:L${line}` : sourcePath;
}

function scanHarvestQueue(_state: HarvestState): HarvestCandidate[] {
  // Read-only scan (#1351): queue JSON candidates are no longer destroyed on
  // read. The file is unlinked only after its candidate is successfully staged
  // (see cmdHarvest), so a crash, dry-run, or per-run cap never loses input.
  const candidates: HarvestCandidate[] = [];
  if (!fs.existsSync(HARVEST_QUEUE_DIR)) return candidates;

  for (const file of fs.readdirSync(HARVEST_QUEUE_DIR)) {
    if (!file.endsWith(".json")) continue;
    const queueFile = path.join(HARVEST_QUEUE_DIR, file);
    try {
      if (!fs.statSync(queueFile).isFile()) continue;
      const data = JSON.parse(fs.readFileSync(queueFile, "utf-8"));
      candidates.push({
        sourcePath: queueSourceKey(file, data.sourcePath),
        title: data.title || file.replace(/\.json$/, ""),
        content: data.content || "",
        domain: queueDomain(data.domain),
        type: data.type || "reference",
        tags: data.tags || [],
        queueFile,
      });
    } catch { /* skip malformed */ }
  }
  return candidates;
}

// ============================================================================
// Classification & Extraction Helpers
// ============================================================================

export function parseFrontmatter(content: string): Record<string, any> {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  const result: Record<string, any> = {};
  for (const line of match[1].split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const key = line.substring(0, colonIdx).trim();
      let value = line.substring(colonIdx + 1).trim();
      // Handle simple arrays
      if (value.startsWith("[") && value.endsWith("]")) {
        value = value.slice(1, -1).split(",").map((s: string) => s.trim().replace(/['"]/g, "")) as any;
      } else if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        // Unquote a double-quoted YAML scalar and undo \\ and \" (public issue #2722, @drpaulobernardy);
        // titles from parseFrontmatter are display-only, no caller keys on them.
        value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
      } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
        value = value.slice(1, -1).replace(/''/g, "'");
      }
      result[key] = value;
    }
  }
  return result;
}

/**
 * Word-boundary keyword match. Escapes regex metachars; hyphenated tokens like
 * "multi-source" / "deep-dive" keep their internal hyphen and are bounded by \b
 * on the outer alphanumerics. Replaces the substring `includes()` form that let
 * short tokens match inside unrelated words.
 */
function wordMatch(haystack: string, needle: string): boolean {
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${esc}\\b`, "i").test(haystack);
}

function classifyDomain(content: string, frontmatter: Record<string, any>): string {
  const text = (content + " " + JSON.stringify(frontmatter)).toLowerCase();

  // Check frontmatter hints first
  if (frontmatter.domain) {
    const d = DOMAINS.find(d => d.toLowerCase() === String(frontmatter.domain).toLowerCase());
    if (d) return d;
  }
  // Explicit type field from frontmatter
  if (frontmatter.type === "person") return "People";
  if (frontmatter.type === "company") return "Companies";
  if (frontmatter.type === "idea") return "Ideas";
  // OSINT signals → People
  if (frontmatter.type === "reference" && frontmatter.name?.toLowerCase().includes("osint")) return "People";

  // Keyword scoring — word-boundary matches so a keyword like "career" doesn't
  // fire on "careerless" and short domain tokens don't match inside unrelated
  // words (the substring `text.includes(kw)` form over-matched the People domain).
  const scores: Record<string, number> = {};
  for (const [domain, keywords] of Object.entries(TYPE_KEYWORDS)) {
    scores[domain] = keywords.reduce((acc, kw) => acc + (wordMatch(text, kw) ? 1 : 0), 0);
  }
  // People over-matches on incidental tokens — one stray "profile"/"contact"
  // mention pulls unrelated notes into People. Require ≥2 People signals before
  // the domain can win.
  if (scores.People < 2) scores.People = 0;

  let bestDomain = "Ideas"; // Default — broadest type
  let bestScore = 0;
  for (const [domain, score] of Object.entries(scores)) {
    if (score > bestScore) { bestScore = score; bestDomain = domain; }
  }
  return bestDomain;
}

function extractTags(content: string): string[] {
  const tags = new Set<string>();
  // Extract from frontmatter tags field
  const match = content.match(/^tags:\s*\[([^\]]*)\]/m);
  if (match) {
    for (const tag of match[1].split(",")) {
      const t = tag.trim().replace(/['"]/g, "").toLowerCase();
      if (t) tags.add(t);
    }
  }
  // Extract from content keywords — word-boundary matches (same over-match fix
  // as classifyDomain: a substring hit on a short token mis-tagged notes).
  const text = content.toLowerCase();
  for (const [, keywords] of Object.entries(TYPE_KEYWORDS)) {
    for (const kw of keywords) {
      if (kw.length > 3 && wordMatch(text, kw)) tags.add(kw);
    }
  }
  return [...tags].slice(0, 8); // Max 8 tags
}

function extractSection(content: string, heading: string): string | null {
  const regex = new RegExp(`## ${heading}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`, "i");
  const match = content.match(regex);
  return match ? match[1].trim() : null;
}

function toKebabCase(str: string): string {
  // "ação" → "acao", not "ao" (public issues #2131, #2505, @drpaulobernardy); a non-Latin title keeps a hash suffix (public discussion #3107)
  const suffix = scriptSuffix(str);
  const stem = foldAccents(str).replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").substring(0, 60 - suffix.length);
  return suffix ? `${stem.replace(/-+$/, "") || "u"}${suffix}` : stem;
}

function isDuplicate(candidate: HarvestCandidate, state: HarvestState): boolean {
  // Check source path dedup
  if (state.harvestedPaths.includes(candidate.sourcePath)) return true;

  // Check if a note with very similar title already exists — committed or staged
  const slug = toKebabCase(candidate.title);
  const committedPath = path.join(KNOWLEDGE_DIR, candidate.domain, `${slug}.md`);
  const stagedPath = stagedDestination(candidate);
  return fs.existsSync(committedPath) || fs.existsSync(stagedPath);
}

// ============================================================================
// Note Staging (curation gate — #1171/#1351)
// ============================================================================

/**
 * Stage a harvested note into _harvest-queue/<Domain>/ for review.
 * Nothing lands in KNOWLEDGE/<Domain>/ until an explicit `promote`.
 */
function stagedDestination(candidate: HarvestCandidate): string {
  return path.join(HARVEST_QUEUE_DIR, candidate.domain, `${toKebabCase(candidate.title)}.md`);
}

function stageNote(candidate: HarvestCandidate): string | null {
  const slug = toKebabCase(candidate.title);
  invariant(DOMAINS.includes(candidate.domain), `stageNote: domain is not a known domain: ${candidate.domain}`);
  const targetDir = path.join(HARVEST_QUEUE_DIR, candidate.domain);
  const targetPath = stagedDestination(candidate);

  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  // Staging must stay inside _harvest-queue even through symlinked components.
  const realQueue = fs.realpathSync(HARVEST_QUEUE_DIR);
  const realTarget = fs.realpathSync(targetDir);
  invariant(
    realTarget === realQueue || realTarget.startsWith(realQueue + path.sep),
    `stageNote: staging dir escapes _harvest-queue: ${realTarget}`,
  );

  const note = renderStagedNote(candidate, new Date().toISOString().split("T")[0], slug);
  try {
    writeHarvestedArtifact(targetPath, note, HARVEST_QUEUE_DIR, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  return targetPath;
}

/** Status of a note waiting in _harvest-queue/, and the status `promote` gives it in KNOWLEDGE/. */
export const STAGED_STATUS = "inbox";
export const PROMOTED_STATUS = "seedling";
const HARVESTED_RESEARCH_CONFIDENCE = "0.7";

function setHarvestType(parsed: ParsedNote, dirType: CanonicalType): void {
  const type = parsed.fields.find(field => field.key === "type");
  if (type && type.scalar !== dirType) {
    type.scalar = dirType;
    type.raw = type.raw.replace(/^type:[^\n]*/, `type: ${dirType}`);
  }
}

function addHarvestedResearchConfidence(parsed: ParsedNote): void {
  if (!parsed.fields.some(field => field.key === "confidence")) {
    parsed.fields.push({ key: "confidence", scalar: HARVESTED_RESEARCH_CONFIDENCE, raw: `confidence: ${HARVESTED_RESEARCH_CONFIDENCE}` });
  }
}

/**
 * The staged note's text. Both status words come from KnowledgeSchema's STATUS_VALUES: a staged
 * note is `inbox` (not yet reviewed), and `promote` makes it a `seedling`, the status the Cortex
 * `develop` intent and KnowledgeDistill's seedling count look for (public issue #2504, @drpaulobernardy).
 */
export function renderStagedNote(candidate: HarvestCandidate, today: string, slug = toKebabCase(candidate.title)): string {
  const tagsStr = candidate.tags.map(t => `${t}`).join(", ");
  const projectLine = candidate.sourceProject ? `\nsource_project: ${candidate.sourceProject}` : "";
  const dirType = DIR_TO_TYPE[candidate.domain];
  const answerProvenance = candidate.type === "research"
    ? `\nsource_kind: internal\nconfidence: ${HARVESTED_RESEARCH_CONFIDENCE}` : "";

  const note = `---
title: "${candidate.title.replace(/"/g, '\\"')}"
type: ${candidate.type}
domain: ${candidate.domain.toLowerCase()}
tags: [${tagsStr}]
created: ${today}
updated: ${today}
quality: 5
status: ${STAGED_STATUS}
harvested_from: ${candidate.sourcePath}${projectLine}${answerProvenance}
---

# ${candidate.title}

${candidate.content}
`;
  // Check the original classification before mapping it to the destination type.
  assertAnswerArtifact(note);
  const parsed = parseNote(note);
  setHarvestType(parsed, dirType);
  if (dirType === "research") addHarvestedResearchConfidence(parsed);
  return serializeNote(normalize(parsed, slug, dirType).fields, parsed.body);
}

/**
 * A promoted note's text: the staged marker (`inbox`, or the older `pending-review` still sitting in
 * queues staged before #2504) becomes `seedling`, a note with no status gains one, and any other
 * status a reviewer set by hand is kept.
 */
export function promotedNoteText(staged: string): string {
  const fm = /^---\r?\n[\s\S]*?\r?\n---/.exec(staged);
  if (!fm) return staged;
  const block = fm[0];
  const marker = /^status:[ \t]*["']?(?:inbox|pending-review)["']?[ \t]*$/m;
  let next = block;
  if (marker.test(block)) next = block.replace(marker, `status: ${PROMOTED_STATUS}`);
  else if (!/^status:/m.test(block)) next = block.replace(/(\r?\n)---$/, `$1status: ${PROMOTED_STATUS}$1---`);
  return next + staged.slice(block.length);
}

interface StagedNote {
  domain: string;
  slug: string;
  path: string;
  title: string;
  harvestedFrom: string;
  created: string;
}

/**
 * Every staged note in the queue, by its physical path. A domain directory that resolves
 * outside the queue (a link out of it) is skipped with a warning, and only regular files are
 * listed, so nothing a later promote or reject touches can sit outside the queue.
 */
export function listStagedNotes(queueDir: string = HARVEST_QUEUE_DIR): StagedNote[] {
  const staged: StagedNote[] = [];
  if (!fs.existsSync(queueDir)) return staged;

  for (const domain of DOMAINS) {
    if (!fs.existsSync(path.join(queueDir, domain))) continue;
    const domainDir = confinedPath(queueDir, domain);
    if (domainDir === null) {
      console.error(`  ⚠️  skipping _harvest-queue/${domain}: it resolves outside the queue`);
      continue;
    }
    for (const entry of fs.readdirSync(domainDir, { withFileTypes: true })) {
      const file = entry.name;
      if (!entry.isFile() || !file.endsWith(".md")) continue;
      const filePath = path.join(domainDir, file);
      let fm: Record<string, any> = {};
      try { fm = parseFrontmatter(fs.readFileSync(filePath, "utf-8")); } catch { /* unreadable — still list it */ }
      staged.push({
        domain,
        slug: file.replace(/\.md$/, ""),
        path: filePath,
        title: fm.title || file.replace(/\.md$/, ""),
        harvestedFrom: fm.harvested_from || "unknown",
        created: fm.created || "unknown",
      });
    }
  }
  return staged;
}

/** Match staged notes by `slug` or `Domain/slug`; null target matches nothing. */
function matchStaged(staged: StagedNote[], target: string): StagedNote[] {
  const norm = target.replace(/\.md$/, "");
  if (norm.includes("/")) {
    const [domainPart, slugPart] = [norm.substring(0, norm.indexOf("/")), norm.substring(norm.indexOf("/") + 1)];
    return staged.filter(s => s.domain.toLowerCase() === domainPart.toLowerCase() && s.slug === slugPart);
  }
  return staged.filter(s => s.slug === norm);
}

// ============================================================================
// MOC Dashboard Generation
// ============================================================================

function regenerateMOC(domain: string, backlinks: Map<string, number>): void {
  const domainDir = harvestDirectory(KNOWLEDGE_DIR, path.join(KNOWLEDGE_DIR, domain));
  if (!domainDir) return;

  const notes: Array<{ slug: string; title: string; quality: number; tags: string[]; updated: string; backlinkCount: number }> = [];

  for (const file of fs.readdirSync(domainDir)) {
    if (file === "_index.md" || !file.endsWith(".md")) continue;
    const content = fs.readFileSync(confineHarvestPath(domainDir, path.join(domainDir, file)), "utf-8");
    const fm = parseFrontmatter(content);
    const slug = file.replace(/\.md$/, "");

    // O(1) lookup in the single-pass index (public PR #1574, @asdf8675309)
    const backlinkCount = backlinks.get(slug.toLowerCase()) ?? 0;

    notes.push({
      slug,
      title: fm.title || slug,
      quality: typeof fm.quality === "number" ? fm.quality : (fm.quality ? parseInt(fm.quality) : 5),
      tags: Array.isArray(fm.tags) ? fm.tags : (typeof fm.tags === "string" ? fm.tags.split(",").map((t: string) => t.trim()) : []),
      updated: fm.updated || fm.created || "unknown",
      backlinkCount,
    });
  }

  const today = new Date().toISOString().split("T")[0];

  // Build structured dashboard
  const sections: string[] = [];

  // Recently Updated
  const recent = [...notes].sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 10);
  if (recent.length > 0) {
    sections.push("## Recently Updated");
    for (const n of recent) {
      sections.push(`- [[${n.slug}]] — ${n.title} (${n.updated})`);
    }
  }

  // Most Referenced
  const referenced = [...notes].filter(n => n.backlinkCount > 0).sort((a, b) => b.backlinkCount - a.backlinkCount).slice(0, 10);
  if (referenced.length > 0) {
    sections.push("\n## Most Referenced");
    for (const n of referenced) {
      sections.push(`- [[${n.slug}]] — Referenced by ${n.backlinkCount} note${n.backlinkCount !== 1 ? "s" : ""}`);
    }
  }

  // By Tag
  const tagMap = new Map<string, typeof notes>();
  for (const n of notes) {
    for (const tag of n.tags) {
      if (!tagMap.has(tag)) tagMap.set(tag, []);
      tagMap.get(tag)!.push(n);
    }
  }
  if (tagMap.size > 0) {
    sections.push("\n## By Tag");
    for (const [tag, tagNotes] of [...tagMap.entries()].sort()) {
      sections.push(`### ${tag}`);
      for (const n of tagNotes) {
        sections.push(`- [[${n.slug}]] — ${n.title}`);
      }
    }
  }

  // Low Quality (need development)
  const lowQuality = notes.filter(n => n.quality <= 3).sort((a, b) => a.quality - b.quality);
  sections.push("\n## Low Quality (need development)");
  if (lowQuality.length > 0) {
    for (const n of lowQuality) {
      sections.push(`- [[${n.slug}]] — ${n.title} (quality: ${n.quality}, ${n.updated})`);
    }
  } else {
    sections.push("- (none)");
  }

  const moc = `---
title: "${domain}"
type: moc
domain: ${domain.toLowerCase()}
updated: ${today}
---

# ${domain}

${sections.join("\n")}

---
*Auto-generated by KnowledgeHarvester. ${notes.length} note${notes.length !== 1 ? "s" : ""} in domain.*
`;

  writeHarvestedArtifact(path.join(domainDir, "_index.md"), moc, domainDir);
}

function regenerateMasterMOC(): void {
  const root = confineHarvestPath(MEMORY_DIR, KNOWLEDGE_DIR);
  const today = new Date().toISOString().split("T")[0];
  const domainStats: Array<{ name: string; count: number }> = [];
  const recentNotes: Array<{ slug: string; domain: string; title: string; updated: string }> = [];

  for (const domain of DOMAINS) {
    const domainDir = harvestDirectory(root, path.join(root, domain));
    if (!domainDir) { domainStats.push({ name: domain, count: 0 }); continue; }

    let count = 0;
    for (const file of fs.readdirSync(domainDir)) {
      if (file === "_index.md" || !file.endsWith(".md")) continue;
      count++;
      const content = fs.readFileSync(confineHarvestPath(domainDir, path.join(domainDir, file)), "utf-8");
      const fm = parseFrontmatter(content);
      recentNotes.push({
        slug: `${domain.toLowerCase()}/${file.replace(/\.md$/, "")}`,
        domain: domain.toLowerCase(),
        title: fm.title || file.replace(/\.md$/, ""),
        updated: fm.updated || fm.created || "unknown",
      });
    }
    domainStats.push({ name: domain, count });
  }

  const totalNotes = domainStats.reduce((acc, d) => acc + d.count, 0);
  const recent = recentNotes.sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 10);

  const state = loadHarvestState();

  const domainTable = domainStats.map(d =>
    `| [[${d.name.toLowerCase()}/_index\\|${d.name}]] | ${d.count} |`
  ).join("\n");

  const recentList = recent.map(n =>
    `- [[${n.slug}]] — ${n.title} (${n.updated})`
  ).join("\n");

  const moc = `---
title: "Knowledge Archive"
type: moc
domain: root
updated: ${today}
---

# Knowledge Archive

LifeOS's organized knowledge base. Harvested from work sessions, research, OSINT, and manual captures.

## Domains

| Domain | Notes |
|---|---|
${domainTable}

## Recently Updated
${recentList || "- (none yet)"}

## Archive Health
- **Total notes:** ${totalNotes}
- **Last harvest:** ${state.lastHarvest !== "1970-01-01T00:00:00Z" ? state.lastHarvest.split("T")[0] : "never"}
- **Total harvested:** ${state.totalHarvested}

---
*Schema: [[_schema]]*
`;

  writeHarvestedArtifact(path.join(root, "_index.md"), moc, root);
}

// ============================================================================
// Wikilink targets: orphan definition and repair (repair-links)
// ============================================================================
//
// One definition of "orphan" serves both `status` and `repair-links`, so the count
// repair-links prints before and after is the count status shows. A link target is the
// page part only: a trailing `\` (an escaped pipe inside a markdown table), a `#heading`
// or `^block` anchor and a `|alias` are not part of the page name. A target resolves when
// a note with that slug exists, or `domain/slug`, compared case-insensitively.

export interface LinkNote { domain: string; slug: string; title: string }

export interface LinkParts { base: string; anchor: string; bs: string; alias: string }

/** Split the text between `[[` and `]]` into page, anchor, escaped-pipe backslash and alias. */
export function splitLinkInner(inner: string): LinkParts {
  const pipe = inner.indexOf("|");
  const left = pipe === -1 ? inner : inner.slice(0, pipe);
  const alias = pipe === -1 ? "" : inner.slice(pipe);
  const bs = left.endsWith("\\") ? "\\" : "";
  const noBs = bs ? left.slice(0, -1) : left;
  const h = noBs.search(/[#^]/);
  return { base: h === -1 ? noBs : noBs.slice(0, h), anchor: h === -1 ? "" : noBs.slice(h), bs, alias };
}

const WIKILINK_RE = /\[\[([^\]\n]+)\]\]/g;

function linkBasesIn(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(WIKILINK_RE)) out.push(splitLinkInner(m[1]).base.trim());
  return out;
}

/** True when `base` names no existing note. Same-page anchors (empty base) and the schema pseudo-links never count. */
export function isOrphanBase(base: string, resolvable: Set<string>): boolean {
  if (base === "") return false;
  if (resolvable.has(base.toLowerCase())) return false;
  return !(base.includes("_index") || base.includes("_schema") || base.includes("kebab-case"));
}

function resolvableSet(notes: LinkNote[]): Set<string> {
  const s = new Set<string>();
  for (const n of notes) {
    s.add(n.slug.toLowerCase());
    s.add(`${n.domain.toLowerCase()}/${n.slug.toLowerCase()}`);
  }
  return s;
}

const NOTE_TITLE_RE = /^title:\s*["']?(.*?)["']?\s*$/m;

function listNoteFiles(knowledgeDir: string, domains: readonly string[]): Array<{ domain: string; file: string }> {
  const out: Array<{ domain: string; file: string }> = [];
  for (const domain of domains) {
    const dir = path.join(knowledgeDir, domain);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (file === "_index.md" || !file.endsWith(".md")) continue;
      out.push({ domain, file });
    }
  }
  return out;
}

/** Every note under the domain dirs with its slug and frontmatter title (slug when untitled). */
export function loadLinkNotes(knowledgeDir: string, domains: readonly string[] = DOMAINS): LinkNote[] {
  return listNoteFiles(knowledgeDir, domains).map(({ domain, file }) => {
    const slug = file.replace(/\.md$/, "");
    const head = fs.readFileSync(path.join(knowledgeDir, domain, file), "utf-8").match(/^---\n([\s\S]*?)\n---/);
    const title = head?.[1].match(NOTE_TITLE_RE)?.[1]?.trim();
    return { domain, slug, title: title || slug };
  });
}

/** Distinct orphan targets over the archive, by the shared definition above. */
export function countOrphans(knowledgeDir: string, domains: readonly string[] = DOMAINS): number {
  const notes = loadLinkNotes(knowledgeDir, domains);
  const resolvable = resolvableSet(notes);
  const orphans = new Set<string>();
  for (const { domain, file } of listNoteFiles(knowledgeDir, domains)) {
    for (const b of linkBasesIn(fs.readFileSync(path.join(knowledgeDir, domain, file), "utf-8"))) {
      if (isOrphanBase(b, resolvable)) orphans.add(b);
    }
  }
  return orphans.size;
}

// ── Matching an orphan target to the page it meant ──

const MATCH_STOPWORDS = new Set(["a", "an", "and", "the", "of", "for", "to", "in", "on", "with", "at", "by", "or", "is", "it", "as"]);
/** Fuzzy tier bar: at least this many shared tokens, and this much token-set overlap (Jaccard). */
export const FUZZY_MIN_SHARED_TOKENS = 3;
export const FUZZY_MIN_JACCARD = 0.7;

function normKey(s: string): string {
  return wordTokens(s).join(" ");
}

/**
 * The key the exact and title tiers compare: case, accents, runs of spaces, hyphens and
 * underscores fold together and nothing else does. A `+`, `#`, `&`, `.` or digit stays in the
 * key, so `C++` never equals `c`. (normKey, which drops every symbol, is for fuzzy tokens only.)
 */
function strictKey(s: string): string {
  return foldAccents(s).toLowerCase().replace(/[\s_-]+/g, " ").trim();
}

/** A strict key shorter than this is too thin to name a page (`AI`, `Go`, `R`); it never matches. */
export const MIN_EXACT_KEY_LENGTH = 3;

function tokensOf(key: string): Set<string> {
  return new Set(key.split(" ").filter((t) => t !== "" && !MATCH_STOPWORDS.has(t)));
}

/** Link-shaped text only: JSON fragments, escaped quotes and markup pasted into a note are not page names. */
function looksLikeLinkTarget(t: string): boolean {
  return t.trim() !== "" && !/["{}\[\]<>\\$*=;:|]/.test(t);
}

interface MatchIndex {
  bySlug: Map<string, Array<{ note: LinkNote; via: "slug" | "alias" }>>;
  byTitle: Map<string, LinkNote[]>;
  tokenEntries: Array<{ note: LinkNote; tokens: Set<string> }>;
  byToken: Map<string, number[]>;
}

const indexCache = new WeakMap<LinkNote[], { prefix: string; index: MatchIndex }>();

function buildMatchIndex(notes: LinkNote[], prefix: string): MatchIndex {
  const cached = indexCache.get(notes);
  if (cached?.prefix === prefix) return cached.index;
  const idx: MatchIndex = { bySlug: new Map(), byTitle: new Map(), tokenEntries: [], byToken: new Map() };
  const push = <T,>(m: Map<string, T[]>, k: string, v: T) => { if (k) (m.get(k) ?? m.set(k, []).get(k)!).push(v); };
  const addTokens = (note: LinkNote, key: string) => {
    const tokens = tokensOf(key);
    if (tokens.size === 0) return;
    const i = idx.tokenEntries.push({ note, tokens }) - 1;
    for (const t of tokens) push(idx.byToken, t, i);
  };
  for (const note of notes) {
    push(idx.bySlug, strictKey(note.slug), { note, via: "slug" as const });
    addTokens(note, normKey(note.slug));
    if (prefix && note.slug.toLowerCase().startsWith(prefix.toLowerCase())) {
      const alias = note.slug.slice(prefix.length);
      push(idx.bySlug, strictKey(alias), { note, via: "alias" as const });
      addTokens(note, normKey(alias));
    }
    push(idx.byTitle, strictKey(note.title), note);
    addTokens(note, normKey(note.title));
  }
  indexCache.set(notes, { prefix, index: idx });
  return idx;
}

function distinct(notes: LinkNote[]): LinkNote[] {
  return [...new Set(notes)];
}

/** `Ideas/foo` -> the `Ideas` domain and `foo`; a prefix that is not a domain is not stripped. */
export function splitDomainPrefix(target: string, domains: readonly string[]): { prefix: string | null; rest: string } {
  const m = target.match(/^([^/]+)\/(.+)$/);
  if (m && domains.some((d) => d.toLowerCase() === m[1].trim().toLowerCase())) return { prefix: m[1].trim(), rest: m[2] };
  return { prefix: null, rest: target };
}

export type OrphanMatch = { match: LinkNote | null; how: string };

/**
 * Find the existing note a broken link meant. Confident tiers only:
 *  - exact: the slug or title equals the target after folding case, accents, spaces, hyphens
 *    and underscores and nothing else (a `+`, `#`, `&`, `.` or digit that would be dropped
 *    disqualifies it), including aliases created by a configured slug prefix; a key under 3 characters never matches;
 *  - domain-prefix: `Domain/foo` where foo is a slug elsewhere (slug equality only);
 *  - fuzzy: three or more shared tokens and a token-set overlap of at least 0.7.
 * One shared token, or two, is never enough. A tie between two different notes is
 * `ambiguous` and gives no match: a wrong repair is worse than a broken link.
 */
export function matchOrphanTarget(target: string, notes: LinkNote[], domains: readonly string[] = DOMAINS, aliasPrefix = ""): OrphanMatch {
  const none = (how: string): OrphanMatch => ({ match: null, how });
  if (!looksLikeLinkTarget(target)) return none("no match");
  const { prefix, rest } = splitDomainPrefix(target.trim(), domains);
  const key = strictKey(rest);
  if (key.length < MIN_EXACT_KEY_LENGTH) return none("no match");
  const idx = buildMatchIndex(notes, aliasPrefix);

  const slugHits = idx.bySlug.get(key) ?? [];
  if (prefix) {
    const hit = distinct(slugHits.map((h) => h.note));
    if (hit.length === 1) return { match: hit[0], how: "domain-prefix" };
    return hit.length > 1 ? none("ambiguous") : none("no match");
  }
  const exact = distinct([...slugHits.map((h) => h.note), ...(idx.byTitle.get(key) ?? [])]);
  if (exact.length === 1) {
    const viaAliasOnly = slugHits.length > 0 && slugHits.every((h) => h.via === "alias") && !(idx.byTitle.get(key)?.length);
    return { match: exact[0], how: viaAliasOnly ? "slug-alias" : "exact" };
  }
  if (exact.length > 1) return none("ambiguous");

  // The fuzzy tokens drop every symbol, so a target that carries one (`C++ memory`, `foo.bar.baz`) could
  // land on a page with a different meaning; such a target is matched exactly or not at all.
  if (/[^\p{L}\p{N} ]/u.test(key)) return none("no match");
  const T = tokensOf(normKey(rest));
  if (T.size < FUZZY_MIN_SHARED_TOKENS) return none("no match");
  const shared = new Map<number, number>();
  for (const t of T) for (const i of idx.byToken.get(t) ?? []) shared.set(i, (shared.get(i) ?? 0) + 1);
  let best = 0;
  let bestNotes: LinkNote[] = [];
  for (const [i, s] of shared) {
    if (s < FUZZY_MIN_SHARED_TOKENS) continue;
    const e = idx.tokenEntries[i];
    const j = s / (T.size + e.tokens.size - s);
    if (j < FUZZY_MIN_JACCARD) continue;
    if (j > best + 1e-9) { best = j; bestNotes = [e.note]; }
    else if (Math.abs(j - best) <= 1e-9) bestNotes.push(e.note);
  }
  const top = distinct(bestNotes);
  if (top.length === 1) return { match: top[0], how: "fuzzy" };
  return top.length > 1 ? none("ambiguous") : none("no match");
}

// ── Rewriting link text, and only link text ──

/** Leading blockquote markers (`>`, nested `> >`) of a line: how deep it is quoted, and what is left. */
function splitQuote(bare: string): { q: number; rest: string } {
  const m = bare.match(/^(?: {0,3}>[ ]?)*/)![0];
  return { q: (m.match(/>/g) ?? []).length, rest: bare.slice(m.length) };
}

/** Leading whitespace width, a tab advancing to the next multiple of four. */
function indentOf(rest: string): number {
  let w = 0;
  for (const ch of rest) {
    if (ch === " ") w++;
    else if (ch === "\t") w += 4 - (w % 4);
    else break;
  }
  return w;
}

const LIST_MARKER = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;

/** An opening code fence at any indentation, or after list markers; null for text that merely starts with backticks. */
function fenceOpener(rest: string): { ch: string; len: number; hadMarker: boolean } | null {
  let r = rest;
  let hadMarker = false;
  for (let m = r.match(LIST_MARKER); m; m = r.match(LIST_MARKER)) {
    r = r.slice(m[0].length);
    hadMarker = true;
  }
  const f = r.replace(/^[ \t]+/, "").match(/^(`{3,}|~{3,})(.*)$/);
  if (!f) return null;
  if (f[1][0] === "`" && f[2].includes("`")) return null; // ```x``` is an inline code span
  return { ch: f[1][0], len: f[1].length, hadMarker };
}

/**
 * Where on this line a link must be left alone: inline code spans and HTML comments. A comment
 * that opens here and does not close sets `state.inComment`; a comment still open from an earlier
 * line is masked up to its `-->`. A line that starts with `<!--` is one HTML block, masked whole.
 */
function protectedRanges(line: string, startsComment: boolean, state: { inComment: boolean }): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let pos = 0;
  if (state.inComment) {
    const e = line.indexOf("-->");
    if (e === -1) return [[0, line.length]];
    ranges.push([0, e + 3]);
    state.inComment = false;
    pos = e + 3;
  }
  const re = /(`+[^`]*`+)|<!--/g;
  re.lastIndex = pos;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (m[1] !== undefined) {
      ranges.push([m.index, m.index + m[0].length]);
      continue;
    }
    const e = line.indexOf("-->", m.index + 4);
    if (e === -1) {
      ranges.push([m.index, line.length]);
      state.inComment = true;
      break;
    }
    ranges.push([m.index, e + 3]);
    re.lastIndex = e + 3;
  }
  if (startsComment) return [[0, line.length]];
  return ranges;
}

/**
 * Rewrite wikilink targets that `resolve` maps to a new page name. The `#anchor`, `^block`,
 * escaped-pipe backslash and `|alias` stay exactly as written, every other byte is kept, and
 * links are left alone in frontmatter, fenced code (``` or ~~~, at any indentation, inside a
 * list item or a blockquote), indented code blocks (4+ spaces or a tab, outside a list and not
 * continuing a paragraph), inline code, and HTML comments (single- or multi-line).
 */
export function repairLinkText(
  text: string,
  resolve: (base: string) => string | null,
): { text: string; rewrites: Array<{ from: string; to: string }> } {
  const rewrites: Array<{ from: string; to: string }> = [];
  const lines = text.split(/(?<=\n)/);
  let i = 0;
  const out: string[] = [];

  if (lines.length > 0 && /^---\s*$/.test(lines[0].replace(/\r?\n$/, ""))) {
    const close = lines.findIndex((l, n) => n > 0 && /^(---|\.\.\.)\s*$/.test(l.replace(/\r?\n$/, "")));
    if (close !== -1) {
      out.push(...lines.slice(0, close + 1));
      i = close + 1;
    }
  }

  let fence: { ch: string; len: number; q: number; nested: boolean } | null = null;
  const comment = { inComment: false };
  let inList = false; // inside a list item: indented lines continue it and are not code
  let prevPara = false; // the previous line was paragraph text: a 4-space line continues it, it is not code
  for (; i < lines.length; i++) {
    const line = lines[i];
    const bare = line.replace(/\r?\n$/, "");
    const { q, rest } = splitQuote(bare);
    const blank = rest.trim() === "";

    if (fence) {
      if (q >= fence.q) {
        const close = rest.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
        if (close && close[1][0] === fence.ch && close[1].length >= fence.len) {
          fence = null;
          out.push(line);
          prevPara = false;
          continue;
        }
      }
      // a quote that ended, or a list item that ended, takes its fence with it
      if (q < fence.q || (fence.nested && !blank && indentOf(rest) === 0)) fence = null;
      else {
        out.push(line);
        continue;
      }
    }

    let startsComment = false;
    if (!comment.inComment) {
      if (blank) {
        out.push(line);
        prevPara = false;
        continue;
      }
      const indent = indentOf(rest);
      if (!inList && indent >= 4 && !prevPara) {
        out.push(line); // indented code block
        continue;
      }
      if (indent < 4 || inList) {
        const f = fenceOpener(rest);
        if (f) {
          fence = { ch: f.ch, len: f.len, q, nested: inList || f.hadMarker };
          if (f.hadMarker) inList = true;
          out.push(line);
          prevPara = false;
          continue;
        }
      }
      if (LIST_MARKER.test(rest) && (indent < 4 || inList)) inList = true;
      else if (indent === 0) inList = false;
      prevPara = !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(rest);
      startsComment = /^ {0,3}<!--/.test(rest);
    }

    const spans = protectedRanges(line, startsComment, comment);
    out.push(
      line.replace(WIKILINK_RE, (whole, inner: string, offset: number) => {
        if (spans.some(([a, b]) => offset >= a && offset < b)) return whole;
        const parts = splitLinkInner(inner);
        const replacement = resolve(parts.base.trim());
        if (replacement === null) return whole;
        rewrites.push({ from: parts.base.trim(), to: replacement });
        return `[[${replacement}${parts.anchor}${parts.bs}${parts.alias}]]`;
      }),
    );
  }
  return { text: out.join(""), rewrites };
}

// ── The repair run ──

export interface RepairOrphan {
  target: string;
  match: LinkNote | null;
  how: string;
  /** Links that --apply would rewrite (outside code and frontmatter). */
  occurrences: number;
}

export interface RepairReport {
  applied: boolean;
  /** Files with uncommitted changes that stopped an --apply, relative to the knowledge dir. */
  refused: string[];
  before: number;
  after: number;
  orphans: RepairOrphan[];
  filesChanged: string[];
  linksRewritten: number;
}

/** Files among `rels` that git reports as modified or untracked; [] when the dir is not in a repo. */
function uncommittedFiles(knowledgeDir: string, rels: string[]): string[] {
  let top: string;
  try {
    top = execFileSync("git", ["-C", knowledgeDir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return [];
  }
  const realTop = fs.realpathSync(top);
  const realRoot = fs.realpathSync(knowledgeDir);
  const dirty = new Set<string>();
  for (let n = 0; n < rels.length; n += 400) {
    const abs = rels.slice(n, n + 400).map((r) => path.join(realRoot, r));
    const out = execFileSync("git", ["-C", realTop, "status", "--porcelain", "-z", "--", ...abs], { encoding: "utf8" });
    for (const entry of out.split("\0")) {
      if (entry.length > 3) dirty.add(path.relative(realRoot, path.join(realTop, entry.slice(3))));
    }
  }
  return rels.filter((r) => dirty.has(r));
}

/** Everything except link text must survive a rewrite: blank every wikilink and compare. */
function onlyLinkTextDiffers(before: string, after: string): boolean {
  const blank = (s: string) => s.replace(WIKILINK_RE, "[[]]");
  return blank(before) === blank(after);
}

function writeRewritten(knowledgeDir: string, abs: string, original: string, rewritten: string): void {
  invariant(onlyLinkTextDiffers(original, rewritten), `repair-links: rewrite of ${abs} changed more than link text`);
  const target = confineHarvestPath(knowledgeDir, abs);
  const mode = fs.statSync(target).mode & 0o777;
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmp, rewritten, { mode, flag: "wx" });
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function repairLinks(opts: {
  knowledgeDir: string;
  apply: boolean;
  domains?: readonly string[];
  /** Refuse to rewrite files git shows as uncommitted (default on), so every rewrite is one `git checkout` from undone. */
  guardGit?: boolean;
  aliasPrefix?: string;
}): RepairReport {
  const domains = opts.domains ?? DOMAINS;
  const files = listNoteFiles(opts.knowledgeDir, domains);
  const notes = loadLinkNotes(opts.knowledgeDir, domains);
  const resolvable = resolvableSet(notes);

  // Pass 1: which orphan targets exist, and in which files.
  const orphanFiles = new Map<string, Set<string>>(); // target -> files
  for (const { domain, file } of files) {
    const rel = `${domain}/${file}`;
    for (const b of linkBasesIn(fs.readFileSync(path.join(opts.knowledgeDir, rel), "utf-8"))) {
      if (!isOrphanBase(b, resolvable)) continue;
      (orphanFiles.get(b) ?? orphanFiles.set(b, new Set()).get(b)!).add(rel);
    }
  }

  const orphans: RepairOrphan[] = [];
  const replacement = new Map<string, string>();
  for (const target of [...orphanFiles.keys()].sort()) {
    const { match, how } = matchOrphanTarget(target, notes, domains, opts.aliasPrefix);
    orphans.push({ target, match, how, occurrences: 0 });
    if (match) {
      const { prefix } = splitDomainPrefix(target, domains);
      replacement.set(target, prefix ? `${match.domain}/${match.slug}` : match.slug);
    }
  }

  // Pass 2: only files holding a matched target are read again and rewritten in memory.
  const pending: Array<{ rel: string; original: string; rewritten: string }> = [];
  const byTarget = new Map(orphans.map((o) => [o.target, o]));
  let linksRewritten = 0;
  const matchedFiles = new Set<string>();
  for (const [target, fs_] of orphanFiles) if (replacement.has(target)) for (const f of fs_) matchedFiles.add(f);
  for (const rel of [...matchedFiles].sort()) {
    const original = fs.readFileSync(path.join(opts.knowledgeDir, rel), "utf-8");
    const { text, rewrites } = repairLinkText(original, (base) => replacement.get(base) ?? null);
    for (const r of rewrites) byTarget.get(r.from)!.occurrences++;
    if (rewrites.length > 0 && text !== original) {
      pending.push({ rel, original, rewritten: text });
      linksRewritten += rewrites.length;
    }
  }

  const before = orphanFiles.size;
  const base: RepairReport = { applied: false, refused: [], before, after: before, orphans, filesChanged: [], linksRewritten: 0 };
  if (!opts.apply || pending.length === 0) return opts.apply ? { ...base, applied: true } : base;

  if (opts.guardGit !== false) {
    const refused = uncommittedFiles(opts.knowledgeDir, pending.map((p) => p.rel));
    if (refused.length > 0) return { ...base, refused };
  }

  for (const p of pending) writeRewritten(opts.knowledgeDir, path.join(opts.knowledgeDir, p.rel), p.original, p.rewritten);
  const after = countOrphans(opts.knowledgeDir, domains);
  invariant(after <= before, `repair-links: orphan count rose from ${before} to ${after}`);
  return { applied: true, refused: [], before, after, orphans, filesChanged: pending.map((p) => p.rel), linksRewritten };
}

// ============================================================================
// Archive Health / Seedling Expiry
// ============================================================================

function getArchiveStats(): ArchiveStats {
  const stats: ArchiveStats = {
    totalNotes: 0,
    byDomain: {},
    byStatus: {},
    byType: {},
    orphanLinks: [],
    staleSeedlings: [],
    lastHarvest: null,
  };

  const state = loadHarvestState();
  stats.lastHarvest = state.lastHarvest !== "1970-01-01T00:00:00Z" ? state.lastHarvest : null;

  const allSlugs = new Set<string>();
  const allLinks = new Set<string>();

  for (const domain of DOMAINS) {
    const domainDir = path.join(KNOWLEDGE_DIR, domain);
    if (!fs.existsSync(domainDir)) continue;
    stats.byDomain[domain] = 0;

    for (const file of fs.readdirSync(domainDir)) {
      if (file === "_index.md" || !file.endsWith(".md")) continue;
      stats.totalNotes++;
      stats.byDomain[domain]++;

      const slug = file.replace(/\.md$/, "");
      allSlugs.add(slug.toLowerCase());
      allSlugs.add(`${domain.toLowerCase()}/${slug.toLowerCase()}`);

      const content = fs.readFileSync(path.join(domainDir, file), "utf-8");
      const fm = parseFrontmatter(content);

      const quality = typeof fm.quality === "number" ? fm.quality : (fm.quality ? parseInt(fm.quality) : 5);
      const qualityBucket = quality <= 3 ? "low (0-3)" : quality <= 6 ? "medium (4-6)" : "high (7-10)";
      stats.byStatus[qualityBucket] = (stats.byStatus[qualityBucket] || 0) + 1;

      const type = fm.type || "reference";
      stats.byType[type] = (stats.byType[type] || 0) + 1;

      // Collect wikilinks
      for (const base of linkBasesIn(content)) allLinks.add(base);

      // Check stale low-quality notes
      if (quality <= 2 && fm.created) {
        const created = new Date(fm.created);
        const daysSince = (Date.now() - created.getTime()) / (1000 * 60 * 60 * 24);
        if (daysSince > SEEDLING_EXPIRY_DAYS) {
          stats.staleSeedlings.push(`${domain}/${slug}`);
        }
      }
    }
  }

  // Find orphan links
  for (const link of allLinks) {
    if (isOrphanBase(link, allSlugs)) stats.orphanLinks.push(link);
  }

  return stats;
}

function expireStaleSeedlings(backlinks: Map<string, number>): string[] {
  const expired: string[] = [];
  const root = confineHarvestPath(MEMORY_DIR, KNOWLEDGE_DIR);
  for (const domain of DOMAINS) {
    const domainDir = harvestDirectory(root, path.join(root, domain));
    if (!domainDir) continue;

    for (const entry of fs.readdirSync(domainDir, { withFileTypes: true })) {
      const file = entry.name;
      if (!entry.isFile() || file === "_index.md" || !file.endsWith(".md")) continue;
      const filePath = path.join(domainDir, file);
      const content = fs.readFileSync(filePath, "utf-8");
      const fm = parseFrontmatter(content);

      const quality = typeof fm.quality === "number" ? fm.quality : (fm.quality ? parseInt(fm.quality) : 5);
      if (quality > 2 || !fm.created) continue;
      const daysSince = (Date.now() - new Date(fm.created).getTime()) / (1000 * 60 * 60 * 24);
      if (daysSince <= SEEDLING_EXPIRY_DAYS) continue;

      // Check for inbound references — distinct real-note links only; a
      // generated MOC listing no longer keeps a seedling alive (public PR
      // #1574, @asdf8675309)
      const slug = file.replace(/\.md$/, "").toLowerCase();
      if ((backlinks.get(slug) ?? 0) > 0) continue; // Has references, don't expire

      const archive = harvestDirectory(root, ARCHIVE_DIR, true);
      const dest = harvestDirectory(archive, path.join(archive, domain), true);
      const source = confineHarvestPath(domainDir, filePath);
      const sourceStat = fs.lstatSync(source);
      const slugName = path.parse(file).name;
      for (let version = 1; ; version++) {
        const name = version === 1 ? file : `${slugName}-${version}.md`;
        const target = confineHarvestPath(dest, path.join(dest, name));
        try {
          fs.linkSync(source, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const existing = fs.lstatSync(target);
          // A prior attempt may have linked the note before it could unlink the source.
          if (existing.dev !== sourceStat.dev || existing.ino !== sourceStat.ino) continue;
        }
        fs.unlinkSync(source);
        break;
      }
      expired.push(`${domain}/${file}`);
    }
  }
  return expired;
}

// ============================================================================
// Commands
// ============================================================================

/**
 * Appends one warn row per title collision to the memory health log, the file
 * the 🩺 line in the memory surface reads, so an unattended harvest leaves a
 * durable trace of what it skipped and why (#3443). Best-effort: a failed
 * append must not break the harvest.
 */
function recordHarvestCollisions(
  collisions: Array<{ title: string; sourcePath: string; dest: string }>,
): void {
  try {
    const obsDir = path.join(MEMORY_DIR, "OBSERVABILITY");
    fs.mkdirSync(obsDir, { recursive: true });
    const logPath = path.join(obsDir, "memory-health.jsonl");
    for (const collision of collisions) {
      fs.appendFileSync(logPath, JSON.stringify({
        ts: new Date().toISOString(),
        overall: "warn",
        counts: { critical: 0, warn: 1, ok: 0 },
        findings: [{
          id: "harvest-title-collision",
          severity: "warn",
          message: `harvest skipped "${collision.title}" (${collision.sourcePath}): another candidate of the run claimed ${collision.dest}`,
        }],
      }) + "\n");
    }
  } catch { /* observability is best-effort */ }
}

function cmdHarvest(sourceFilter: string | null, dryRun: boolean, maxNotes: number = MAX_NOTES_PER_HARVEST_DEFAULT): void {
  const state = loadHarvestState();
  let allCandidates: HarvestCandidate[] = [];

  console.log("🌾 Knowledge Harvester");
  console.log("─".repeat(40));

  // Collect candidates from each source
  if (!sourceFilter || sourceFilter === "work") {
    const isBackfill = maxNotes > MAX_NOTES_PER_HARVEST_DEFAULT;
    const workCandidates = scanWorkISAs(state, isBackfill);
    console.log(`  WORK/ ISAs: ${workCandidates.length} candidates`);
    allCandidates.push(...workCandidates);
  }

  if (!sourceFilter || sourceFilter === "reflections") {
    const refCandidates = scanReflections(state);
    console.log(`  Reflections: ${refCandidates.length} candidates`);
    allCandidates.push(...refCandidates);
  }

  if (!sourceFilter || sourceFilter === "research") {
    const resCandidates = scanResearch(state);
    console.log(`  RESEARCH/: ${resCandidates.length} candidates`);
    allCandidates.push(...resCandidates);
  }

  // Always check harvest queue
  const queueCandidates = scanHarvestQueue(state);
  if (queueCandidates.length > 0) {
    console.log(`  Queue: ${queueCandidates.length} candidates`);
    allCandidates.push(...queueCandidates);
  }

  // Deduplicate. A real duplicate (already in the archive) vanishes quietly;
  // a title collision with another candidate of this run must not: its queue
  // item stays behind and would be silently dropped again on every later
  // run (#3443), so the collision is reported on stdout and in the memory
  // health log the 🩺 surface reads.
  const reserved = new Set<string>();
  const collisions: Array<{ candidate: HarvestCandidate; dest: string }> = [];
  allCandidates = allCandidates.filter(candidate => {
    const dest = stagedDestination(candidate);
    if (reserved.has(dest)) {
      collisions.push({ candidate, dest });
      return false;
    }
    if (isDuplicate(candidate, state)) return false;
    reserved.add(dest);
    return true;
  });
  if (collisions.length > 0) {
    console.log(`\n  ⚠️  ${collisions.length} candidate(s) skipped — another candidate of this run already claimed their staged file name:`);
    for (const { candidate, dest } of collisions) {
      console.log(`     ${candidate.title} → ${path.relative(KNOWLEDGE_DIR, dest)}`);
    }
    console.log(`     They stay in _harvest-queue/ and are retried once the occupying note is removed.`);
    recordHarvestCollisions(collisions.map(({ candidate, dest }) => ({
      title: candidate.title,
      sourcePath: candidate.sourcePath,
      dest,
    })));
  }
  console.log(`\n  After dedup: ${allCandidates.length} candidates`);

  // Cap at max per harvest
  const toHarvest = allCandidates.slice(0, maxNotes);
  console.log(`  Harvesting: ${toHarvest.length} (max ${maxNotes}/run)\n`);

  if (toHarvest.length === 0) {
    console.log("  Nothing to harvest.");
    return;
  }

  let stagedCount = 0;
  for (const candidate of toHarvest) {
    if (dryRun) {
      console.log(`  [DRY RUN] Would stage: _harvest-queue/${candidate.domain}/${toKebabCase(candidate.title)}.md`);
      console.log(`            Title: ${candidate.title}`);
      console.log(`            Type: ${candidate.type} | Tags: ${candidate.tags.join(", ")}`);
      console.log();
    } else {
      const stagedPath = stageNote(candidate);
      if (!stagedPath) {
        console.log(`  ⚠️  skipped ${candidate.title} — a staged note already occupies its destination`);
        continue;
      }
      stagedCount++;
      state.harvestedPaths.push(candidate.sourcePath);
      // Queue JSON is only removed once its content is safely staged (#1351)
      if (candidate.queueFile) {
        try { fs.unlinkSync(candidate.queueFile); } catch { /* already gone */ }
      }
      console.log(`  📥 staged: ${path.relative(KNOWLEDGE_DIR, stagedPath)}`);
    }
  }

  if (!dryRun) {
    // Expire stale seedlings in the committed archive
    const expired = expireStaleSeedlings(computeBacklinks());
    if (expired.length > 0) {
      console.log(`\n  📦 Archived ${expired.length} stale low-quality note(s):`);
      for (const e of expired) console.log(`     ${e}`);
      regenerateMasterMOC();
    }

    // Save state
    state.lastHarvest = new Date().toISOString();
    saveHarvestState(state);
    console.log(`\n  ✅ Harvest complete. ${stagedCount} note(s) staged to _harvest-queue/.`);
    console.log("  Review with `review`, then `promote <slug>` (or `promote --all`) / `reject <slug>`.");
  }
}

function cmdReview(): void {
  const staged = listStagedNotes();
  console.log("🗂  Harvest Queue — pending review");
  console.log("─".repeat(40));
  if (staged.length === 0) {
    console.log("  Queue is empty. Nothing pending review.");
    return;
  }
  for (const s of staged) {
    console.log(`  ${s.domain}/${s.slug}`);
    console.log(`    Title: ${s.title}`);
    console.log(`    From:  ${s.harvestedFrom} (${s.created})`);
  }
  console.log(`\n  ${staged.length} note(s) pending. Promote with \`promote <slug>\` or \`promote --all\`; reject with \`reject <slug>\`.`);
}

/**
 * Move one staged note into KNOWLEDGE/<Domain>/. The source must physically live in
 * the queue (no link out to some other file to read and publish), the destination
 * directory must physically live in KNOWLEDGE, and the destination leaf must not be
 * a link. A real existing note is left alone and reported as "exists".
 */
export function promoteStagedNote(
  s: Pick<StagedNote, "domain" | "slug" | "path">, knowledgeDir: string, queueDir: string,
): "promoted" | "exists" {
  invariant(DOMAINS.includes(s.domain), `promoteStagedNote: domain is not a known domain: ${s.domain}`);
  const source = confineHarvestPath(queueDir, s.path);
  invariant(fs.lstatSync(source).isFile(), `promoteStagedNote: staged source is not a regular file: ${s.path}`);
  const targetDir = path.join(knowledgeDir, s.domain);
  if (!fs.existsSync(targetDir)) {
    let dangling = false;
    try { dangling = fs.lstatSync(targetDir).isSymbolicLink(); } catch { /* absent */ }
    invariant(!dangling, `promoteStagedNote: domain dir is a dangling link: ${targetDir}`);
    fs.mkdirSync(targetDir, { recursive: true });
  }
  const targetPath = confineHarvestPath(knowledgeDir, path.join(targetDir, `${s.slug}.md`));
  if (fs.existsSync(targetPath)) return "exists";
  // Both the provenance guard and the schema expect LF delimiters. Leave all body bytes intact.
  const frontmatter = /^---\r?\n(?:[^\n]*\n)*?---(?:\r?\n|$)/;
  const staged = fs.readFileSync(source, "utf-8").replace(frontmatter, header => header.replace(/\r\n/g, "\n"));
  // The staged marker becomes `seedling` (public issue #2504); harvested_from provenance stays
  const content = promotedNoteText(staged);
  // Quoted classifications still declare an answer artifact. Unquote them for the guard only.
  assertAnswerArtifact(content.replace(frontmatter, header =>
    header.replace(/^(type|authored_by):[ \t]*(["'])(.*?)\2[ \t]*$/gm, "$1: $3"),
  ));
  const parsed = parseNote(content);
  let promoted = content;
  if (parsed.hadFrontmatter && !parsed.malformed) {
    const dirType = DIR_TO_TYPE[s.domain];
    // The guard already required confidence for declared answers. Older harvests could use a different type.
    const legacyResearch = dirType === "research"
      && parsed.fields.some(field => field.key === "harvested_from" && field.scalar?.trim());
    if (legacyResearch) addHarvestedResearchConfidence(parsed);
    setHarvestType(parsed, dirType);
    promoted = serializeNote(normalize(parsed, s.slug, dirType).fields, parsed.body);
  }
  try {
    writeHarvestedArtifact(targetPath, promoted, knowledgeDir, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
    throw error;
  }
  fs.unlinkSync(source);
  return "promoted";
}

/**
 * Delete one staged note. Its directory must physically live in the queue and the leaf must be
 * a regular file, so a linked domain directory or a crafted path can never delete outside it.
 */
export function rejectStagedNote(s: Pick<StagedNote, "domain" | "slug" | "path">, queueDir: string): void {
  invariant(DOMAINS.includes(s.domain), `rejectStagedNote: domain is not a known domain: ${s.domain}`);
  const target = confineHarvestPath(queueDir, s.path);
  invariant(fs.lstatSync(target).isFile(), `rejectStagedNote: staged note is not a regular file: ${s.path}`);
  fs.unlinkSync(target);
}

function cmdPromote(target: string | null, all: boolean): void {
  const staged = listStagedNotes();
  const toPromote = all ? staged : target ? matchStaged(staged, target) : [];

  if (!all && !target) {
    console.error("Usage: promote <slug|Domain/slug> or promote --all");
    process.exit(1);
  }
  if (toPromote.length === 0) {
    console.error(all ? "Queue is empty — nothing to promote." : `No staged note matches "${target}". Run \`review\` to list the queue.`);
    process.exit(1);
  }
  if (!all && toPromote.length > 1) {
    console.error(`"${target}" is ambiguous — matches: ${toPromote.map(s => `${s.domain}/${s.slug}`).join(", ")}. Use Domain/slug.`);
    process.exit(1);
  }

  const state = loadHarvestState();
  const affectedDomains = new Set<string>();

  for (const s of toPromote) {
    if (promoteStagedNote(s, KNOWLEDGE_DIR, HARVEST_QUEUE_DIR) === "exists") {
      console.log(`  ⚠️  skipped ${s.domain}/${s.slug} — already exists in KNOWLEDGE/ (reject or rename the staged copy)`);
      continue;
    }
    bumpMemoryGeneration();
    state.totalHarvested++;
    affectedDomains.add(s.domain);
    console.log(`  ✅ promoted: ${s.domain}/${s.slug}.md`);
  }

  if (affectedDomains.size > 0) {
    confineHarvestPath(MEMORY_DIR, KNOWLEDGE_DIR);
    console.log("\n  📑 Regenerating MOCs...");
    const backlinks = computeBacklinks(); // once per run, not per domain
    for (const domain of affectedDomains) {
      regenerateMOC(domain, backlinks);
      console.log(`     ${domain}/_index.md`);
    }
    regenerateMasterMOC();
    console.log("     _index.md (master)");
    saveHarvestState(state);
  }
}

function cmdReject(target: string | null, all: boolean): void {
  const staged = listStagedNotes();
  const toReject = all ? staged : target ? matchStaged(staged, target) : [];

  if (!all && !target) {
    console.error("Usage: reject <slug|Domain/slug> or reject --all");
    process.exit(1);
  }
  if (toReject.length === 0) {
    console.error(all ? "Queue is empty — nothing to reject." : `No staged note matches "${target}". Run \`review\` to list the queue.`);
    process.exit(1);
  }
  if (!all && toReject.length > 1) {
    console.error(`"${target}" is ambiguous — matches: ${toReject.map(s => `${s.domain}/${s.slug}`).join(", ")}. Use Domain/slug.`);
    process.exit(1);
  }

  for (const s of toReject) {
    rejectStagedNote(s, HARVEST_QUEUE_DIR);
    console.log(`  🗑  rejected: ${s.domain}/${s.slug}.md`);
  }
  // Note: harvestedPaths keeps the source entry, so rejected content is not re-staged next run.
}

function cmdStatus(): void {
  const stats = getArchiveStats();

  console.log("📊 Knowledge Archive Status");
  console.log("─".repeat(40));
  console.log(`  Total notes: ${stats.totalNotes}`);
  console.log(`  Last harvest: ${stats.lastHarvest || "never"}`);
  console.log();

  console.log("  By Domain:");
  for (const [domain, count] of Object.entries(stats.byDomain)) {
    if (count > 0) console.log(`    ${domain}: ${count}`);
  }
  console.log();

  console.log("  By Quality:");
  for (const [bucket, count] of Object.entries(stats.byStatus)) {
    console.log(`    ${bucket}: ${count}`);
  }
  console.log();

  console.log("  By Type:");
  for (const [type, count] of Object.entries(stats.byType)) {
    console.log(`    ${type}: ${count}`);
  }

  if (stats.orphanLinks.length > 0) {
    console.log(`\n  ⚠️  Orphan links (${stats.orphanLinks.length}):`);
    for (const link of stats.orphanLinks.slice(0, 10)) {
      console.log(`    [[${link}]]`);
    }
    if (stats.orphanLinks.length > 10) console.log(`    ... and ${stats.orphanLinks.length - 10} more`);
  }

  if (stats.staleSeedlings.length > 0) {
    console.log(`\n  🥀 Stale low-quality notes (>${SEEDLING_EXPIRY_DAYS} days, quality ≤2):`);
    for (const s of stats.staleSeedlings) {
      console.log(`    ${s}`);
    }
  }
}

// Check if two temporal validity windows overlap
function temporalWindowsOverlap(fmA: Record<string, any>, fmB: Record<string, any>): boolean {
  const aFrom = fmA.valid_from ? new Date(fmA.valid_from).getTime() : 0;
  const aUntil = fmA.valid_until ? new Date(fmA.valid_until).getTime() : Infinity;
  const bFrom = fmB.valid_from ? new Date(fmB.valid_from).getTime() : 0;
  const bUntil = fmB.valid_until ? new Date(fmB.valid_until).getTime() : Infinity;

  // No overlap if one ends before the other starts
  return aFrom <= bUntil && bFrom <= aUntil;
}

function cmdContradictions(): void {
  console.log("🔍 Contradiction Candidates");
  console.log("─".repeat(40));
  console.log("  Finding note pairs with high tag overlap...\n");

  // Collect all notes with their tags and temporal fields
  const notes: Array<{ slug: string; domain: string; title: string; tags: string[]; path: string; fm: Record<string, any> }> = [];

  for (const domain of DOMAINS) {
    const domainDir = path.join(KNOWLEDGE_DIR, domain);
    if (!fs.existsSync(domainDir)) continue;

    for (const file of fs.readdirSync(domainDir)) {
      if (file === "_index.md" || !file.endsWith(".md")) continue;
      const filePath = path.join(domainDir, file);
      const content = fs.readFileSync(filePath, "utf-8");
      const fm = parseFrontmatter(content);
      const tags = Array.isArray(fm.tags)
        ? fm.tags.map((t: string) => t.trim().toLowerCase())
        : typeof fm.tags === "string"
          ? fm.tags.split(",").map((t: string) => t.trim().replace(/['"]/g, "").toLowerCase())
          : [];

      if (tags.length === 0) continue;

      notes.push({
        slug: file.replace(/\.md$/, ""),
        domain,
        title: fm.title || file.replace(/\.md$/, ""),
        tags,
        path: filePath,
        fm,
      });
    }
  }

  // Find pairs with 2+ shared tags
  const pairs: Array<{ noteA: typeof notes[0]; noteB: typeof notes[0]; shared: string[]; temporalSkip: boolean }> = [];
  let temporalSkipped = 0;

  for (let i = 0; i < notes.length; i++) {
    for (let j = i + 1; j < notes.length; j++) {
      // `untagged` is the migrator's placeholder, not a topic: two notes that share
      // only "we have no tags" are not related. (public issue #1985, @hjbrandt)
      const shared = notes[i].tags.filter(t => t !== "untagged" && notes[j].tags.includes(t));
      if (shared.length >= 2) {
        // Check temporal validity — skip pairs with non-overlapping windows
        const hasTemporalData = notes[i].fm.valid_from || notes[i].fm.valid_until ||
                                notes[j].fm.valid_from || notes[j].fm.valid_until;
        const temporalSkip = hasTemporalData && !temporalWindowsOverlap(notes[i].fm, notes[j].fm);

        if (temporalSkip) {
          temporalSkipped++;
        } else {
          pairs.push({ noteA: notes[i], noteB: notes[j], shared, temporalSkip: false });
        }
      }
    }
  }

  // Sort by overlap count (most shared tags first)
  pairs.sort((a, b) => b.shared.length - a.shared.length);

  if (pairs.length === 0) {
    console.log("  No note pairs with 2+ shared tags found.");
    if (temporalSkipped > 0) {
      console.log(`  (${temporalSkipped} pair(s) skipped — non-overlapping temporal validity windows)`);
    }
    console.log("  Archive is clean or notes need more tags.");
    return;
  }

  console.log(`  Found ${pairs.length} pair(s) with 2+ shared tags:\n`);
  if (temporalSkipped > 0) {
    console.log(`  ⏰ ${temporalSkipped} pair(s) skipped (non-overlapping temporal windows)\n`);
  }

  for (const pair of pairs.slice(0, 20)) {
    console.log(`  📋 ${pair.shared.length} shared tags: [${pair.shared.join(", ")}]`);
    console.log(`     A: ${pair.noteA.domain}/${pair.noteA.slug} — "${pair.noteA.title}"`);
    if (pair.noteA.fm.valid_from || pair.noteA.fm.valid_until) {
      console.log(`        ⏰ valid: ${pair.noteA.fm.valid_from || "?"} → ${pair.noteA.fm.valid_until || "present"}`);
    }
    console.log(`     B: ${pair.noteB.domain}/${pair.noteB.slug} — "${pair.noteB.title}"`);
    if (pair.noteB.fm.valid_from || pair.noteB.fm.valid_until) {
      console.log(`        ⏰ valid: ${pair.noteB.fm.valid_from || "?"} → ${pair.noteB.fm.valid_until || "present"}`);
    }
    console.log();
  }

  if (pairs.length > 20) {
    console.log(`  ... and ${pairs.length - 20} more pairs.`);
  }

  console.log("  Run `/knowledge contradictions` in Claude Code for semantic review.");
}

function formatRepairReport(r: RepairReport, apply: boolean): string[] {
  const lines: string[] = [];
  const matched = r.orphans.filter((o) => o.match);
  lines.push(`🔗 repair-links (${apply ? "apply" : "dry-run"}) — ${r.orphans.length} orphan targets`);
  for (const o of r.orphans) {
    if (o.match) {
      const note = `${o.match.domain}/${o.match.slug}`;
      const skipped = o.occurrences === 0 ? " — only inside code/frontmatter, left alone" : "";
      lines.push(`  [[${o.target}]] -> [[${note}]] (${o.how}, ${o.occurrences} link${o.occurrences === 1 ? "" : "s"})${skipped}`);
    } else {
      lines.push(`  [[${o.target}]] -> no match${o.how === "ambiguous" ? " (ambiguous: two notes fit equally)" : ""}`);
    }
  }
  lines.push("");
  lines.push(`  matched: ${matched.length}   no match: ${r.orphans.length - matched.length}`);
  if (apply) {
    if (r.refused.length > 0) {
      lines.push(`  REFUSED: ${r.refused.length} file(s) to rewrite have uncommitted changes. Snapshot and commit them first, then rerun:`);
      for (const f of r.refused.slice(0, 20)) lines.push(`    ${f}`);
      if (r.refused.length > 20) lines.push(`    ... and ${r.refused.length - 20} more`);
    } else {
      lines.push(`  orphans before: ${r.before}   after: ${r.after}`);
      lines.push(`  files changed: ${r.filesChanged.length}   links rewritten: ${r.linksRewritten}`);
      if (r.filesChanged.length > 0) lines.push("  review with git diff, undo with git checkout -- <file>, in the repo that holds KNOWLEDGE/.");
    }
  } else {
    lines.push(`  orphans: ${r.before}. Dry-run wrote nothing; rerun with --apply to rewrite matched links.`);
  }
  return lines;
}

function cmdRepairLinks(apply: boolean): void {
  let aliasPrefix = "";
  try {
    const config = path.join(getLifeosDir(), "USER", "CONFIG", "knowledge.json");
    const value: unknown = JSON.parse(fs.readFileSync(config, "utf8"))?.slugAliasPrefix;
    if (typeof value === "string") aliasPrefix = value.trim();
  } catch { /* No configured alias prefix. */ }
  const report = repairLinks({ knowledgeDir: KNOWLEDGE_DIR, apply, aliasPrefix });
  for (const line of formatRepairReport(report, apply)) console.log(line);
  if (apply && report.refused.length > 0) process.exit(1);
}

function cmdIndex(): void {
  confineHarvestPath(MEMORY_DIR, KNOWLEDGE_DIR);
  console.log("📑 Regenerating all MOC dashboards...");
  const backlinks = computeBacklinks(); // once per run, not per domain
  for (const domain of DOMAINS) {
    regenerateMOC(domain, backlinks);
    console.log(`  ${domain}/_index.md`);
  }
  regenerateMasterMOC();
  console.log("  _index.md (master)");
  console.log("\n  ✅ Done.");
}

// ============================================================================
// CLI Entry Point
// ============================================================================

if (import.meta.main) {
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    source: { type: "string", short: "s" },
    "dry-run": { type: "boolean" },
    backfill: { type: "boolean" },
    limit: { type: "string", short: "n" },
    all: { type: "boolean" },
    apply: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
  strict: false,
});

const command = positionals[0] || "status";

if (values.help) {
  console.log(`
KnowledgeHarvester — Harvest knowledge from LifeOS memory into KNOWLEDGE/

Harvest stages candidates to KNOWLEDGE/_harvest-queue/<Domain>/ for curation;
nothing enters KNOWLEDGE/<Domain>/ until an explicit promote.

Commands:
  harvest              Stage candidates from all sources into _harvest-queue/
  harvest --source X   Harvest from: work, reflections, research
  harvest --dry-run    Preview without writing
  review               List staged notes pending review (read-only)
  promote <slug>       Promote a staged note into KNOWLEDGE/ (--all for everything)
  reject <slug>        Delete a staged note without promoting (--all for everything)
  status               Archive health dashboard
  index                Regenerate all MOC dashboards
  contradictions       Find note pairs with high tag overlap for semantic review
  repair-links         Repoint broken [[wikilinks]] to the existing page they meant.
                       --dry-run (default) lists each orphan with its match or "no match";
                       --apply rewrites only the matched link text (keeping |alias and #anchor),
                       refuses files with uncommitted git changes, and prints orphan counts
                       before and after.

Examples:
  bun KnowledgeHarvester.ts harvest
  bun KnowledgeHarvester.ts harvest --source work --dry-run
  bun KnowledgeHarvester.ts review
  bun KnowledgeHarvester.ts promote Ideas/my-note
  bun KnowledgeHarvester.ts reject my-note
  bun KnowledgeHarvester.ts status
`);
  process.exit(0);
}

switch (command) {
  case "harvest": {
    const limit = values.backfill ? MAX_NOTES_BACKFILL :
                  values.limit ? parseInt(values.limit as string) :
                  MAX_NOTES_PER_HARVEST_DEFAULT;
    cmdHarvest(values.source as string | null ?? null, !!values["dry-run"], limit);
    break;
  }
  case "review":
    cmdReview();
    break;
  case "promote":
    cmdPromote(positionals[1] ?? null, !!values.all);
    break;
  case "reject":
    cmdReject(positionals[1] ?? null, !!values.all);
    break;
  case "status":
    cmdStatus();
    break;
  case "index":
    cmdIndex();
    break;
  case "contradictions":
    cmdContradictions();
    break;
  case "repair-links":
    if (values.apply && values["dry-run"]) {
      console.error("repair-links: choose --dry-run or --apply, not both.");
      process.exit(1);
    }
    cmdRepairLinks(!!values.apply);
    break;
  default:
    console.error(`Unknown command: ${command}. Use --help for usage.`);
    process.exit(1);
}
}
