#!/usr/bin/env bun
/**
 * @version 1.0.7.28
 * LearningPatternSynthesis - Aggregate ratings into actionable patterns
 *
 * Analyzes the Errata ledger (replacement since 2026-09-20) to find recurring patterns
 * and generates synthesis reports for continuous improvement.
 *
 * Commands:
 *   --week         Analyze last 7 days (default)
 *   --month        Analyze last 30 days
 *   --all          Analyze all ratings
 *   --dry-run      Show analysis without writing
 *   --hypothesize  Run proactive deriver loop — emit ≤3 hypothesis notes
 *                  to MEMORY/WISDOM/FRAMES/_hypotheses/. See deriver section
 *                  below.
 *   --window <Nd>  Window for --hypothesize, e.g. 7d, 30d, 90d (default 7d)
 *   --no-inference Skip the patch-proposal inference step (deriver v2)
 *
 * Deriver v3 (2026-07-13, true-healing-loop ISA): intake widened beyond
 * Errata ledger to the observability failure streams via RecurrenceLedger
 * (gate blocks, tool failures, healer events). A recurring failure class that
 * crosses HEALING_RECURRENCE_THRESHOLD gets a HEALING FIXTURE drafted — a RED
 * replay fixture (DATA, never code) proving the class isn't caught, landed in
 * test/regression/pending/. The fix is done through the normal Algorithm;
 * the fixture promoter (maintainer-side) moves a now-green fixture into the blocking corpus. The
 * deriver never authors code that touches a hook.
 *
 * Examples:
 *   bun run LearningPatternSynthesis.ts --week
 *   bun run LearningPatternSynthesis.ts --month --dry-run
 *   bun run LearningPatternSynthesis.ts --hypothesize
 *   bun run LearningPatternSynthesis.ts --hypothesize --window 14d --dry-run
 */

import { parseArgs } from "util";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { getPrincipalName } from "../../hooks/lib/identity";
import {
  FRUSTRATION_PATTERNS, SUCCESS_PATTERNS,
  collectObservabilityClusters, readPatchRegistry,
  type ObservabilityCluster,
} from "./RecurrenceLedger";
import { getClaudeDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { budgetRefusal } from "./Upgrades";
import { bumpMemoryGeneration } from "./MemoryRetriever";
import { invariant } from "./Invariant";
import { ErrataStore } from "../ERRATA/Store";
import type { Erratum } from "../ERRATA/Schema";

// ============================================================================
// Configuration
// ============================================================================

const CLAUDE_DIR = getClaudeDir();
const LIFEOS_DIR = path.join(CLAUDE_DIR, "LIFEOS");
const MEMORY_DIR = path.join(LIFEOS_DIR, "MEMORY");
const LEARNING_DIR = path.join(MEMORY_DIR, "LEARNING");
// v2 (2026-07-13): observability streams are now an intake source via
// RecurrenceLedger.collectObservabilityClusters. REFLECTIONS/WORK fusion
// remains future work.
const SYNTHESIS_DIR = path.join(LEARNING_DIR, "SYNTHESIS");
const KNOWLEDGE_PEOPLE_DIR = path.join(MEMORY_DIR, "KNOWLEDGE", "People");
const FRAMES_DIR = path.join(MEMORY_DIR, "WISDOM", "FRAMES");
const HYPOTHESES_DIR = path.join(FRAMES_DIR, "_hypotheses");
const HYPOTHESES_ARCHIVE_DIR = path.join(HYPOTHESES_DIR, "_archive");
const HYPOTHESES_STATE_FILE = path.join(HYPOTHESES_DIR, ".state.json");
const DERIVER_LOG = path.join(MEMORY_DIR, "OBSERVABILITY", "deriver.log");
const PENDING_DIR = path.join(CLAUDE_DIR, "test", "regression", "pending");

// Deriver doctrine — non-negotiable floors
const HYPO_CONFIDENCE_FLOOR = 0.6;
const HYPO_SAMPLE_FLOOR = 5;
const HYPO_MAX_PER_RUN = 3;
const HYPO_EXPIRY_DAYS = 30;
const HYPO_DEDUP_RETENTION_DAYS = 30; // claim-hashes kept post-archival

// Deriver v3 — observability intake + healing-fixture proposals
const OBS_SAMPLE_FLOOR = 3;               // hard failures are rarer than ratings
const HEALING_RECURRENCE_THRESHOLD = 2;   // class recurrence before a fixture is drafted
const HEALING_MAX_PER_RUN = 1;            // one drafted fixture per nightly run

// ============================================================================
// Types
// ============================================================================

interface Rating {
  timestamp: string;
  rating: number;
  session_id: string;
  source: "explicit" | "implicit";
  sentiment_summary: string;
  confidence: number;
  comment?: string;
  /** The enricher's `class` label (snake_case), when the row was enriched: frustrations group on it (#3295). */
  theme?: string;
}

/** Errata ledger lines that did not parse, from the last loadRatings() call (public issue #2511, @drpaulobernardy). */
let lastRatingsSkipped = 0;

/** The kinds Errata counts as a complaint (the same set as NEGATIVE_KINDS in LIFEOS/ERRATA/Errata.ts). */
const NEGATIVE_KINDS: ReadonlySet<string> = new Set(["complaint", "correction", "bug", "incident"]);

/**
 * Errata rows → rating signals. An unrated correction or complaint (SatisfactionCapture writes them with no number,
 * and RecurrenceLedger leaves them to this path) enters as an implicit 1, so it reaches the deriver; a duplicate row
 * never counts twice (public issue #2842, @drpaulobernardy). Unrated praise is an implicit 10, as before.
 * A `detected` row is the evidence projector's inference, never a complaint input (Errata Schema), and an unrated row the
 * enricher read as no complaint at all (how_upset 0) is no frustration either (public issue #3295, @photomohsen).
 */
export function ratingsFromErrata(rows: Pick<Erratum, "ts" | "rating" | "kind" | "status" | "complaint" | "context" | "source" | "enrichment">[]): Rating[] {
  return rows.flatMap((e) => {
    if (e.source === "detected") return [];
    const unratedNegative = e.rating === null && NEGATIVE_KINDS.has(e.kind) && e.status !== "duplicate" && e.enrichment?.how_upset !== 0;
    if (e.rating === null && e.kind !== "praise" && !unratedNegative) return [];
    return [{
      timestamp: e.ts,
      rating: e.rating ?? (unratedNegative ? 1 : 10),
      session_id: e.context.session_id ?? "",
      source: e.rating === null ? "implicit" : "explicit",
      sentiment_summary: e.complaint,
      confidence: 1,
      comment: e.complaint,
      ...(typeof e.enrichment?.class === "string" && e.enrichment.class.trim() !== "" ? { theme: e.enrichment.class.trim() } : {}),
    }];
  });
}

function loadRatings(): Rating[] {
  const store = new ErrataStore();
  lastRatingsSkipped = store.rawLines().skipped;
  return ratingsFromErrata(store.all());
}

/** Mean of the explicitly rated rows, or null when none was rated: a placeholder rating is never printed as a mean (#2842). */
function ratedMean(rows: Rating[]): number | null {
  const rated = rows.filter((r) => r.source === "explicit");
  return rated.length ? rated.reduce((s, r) => s + r.rating, 0) / rated.length : null;
}

interface PatternGroup {
  pattern: string;
  count: number;
  avgRating: number | null; // null when no row in the group carried a rating (#2842)
  avgConfidence: number;
  examples: string[];
}

interface SynthesisResult {
  period: string;
  totalRatings: number;
  avgRating: number;
  frustrations: PatternGroup[];
  successes: PatternGroup[];
  topIssues: string[];
  recommendations: string[];
}

// ============================================================================
// Pattern Detection
// ============================================================================

// Pattern dictionaries live in RecurrenceLedger.ts (single source — the ledger
// classifies failure captures with the same regexes; imported at top).

function detectPatterns(summaries: string[], patterns: Record<string, RegExp>): Map<string, string[]> {
  const results = new Map<string, string[]>();

  for (const summary of summaries) {
    for (const [name, pattern] of Object.entries(patterns)) {
      if (pattern.test(summary)) {
        if (!results.has(name)) {
          results.set(name, []);
        }
        results.get(name)!.push(summary);
      }
    }
  }

  return results;
}

/**
 * Frustration groups: an enriched row files under the enricher's own `class` label, so the report names the failure
 * class the enricher found rather than a generic keyword bucket; only a row with no class falls back to the keyword
 * buckets (public issue #3295, @photomohsen). No hand-written theme list: the enricher's label is the theme.
 */
export function groupFrustrations(ratings: Rating[]): Map<string, string[]> {
  const byClass = new Map<string, string[]>();
  for (const r of ratings) {
    if (!r.theme) continue;
    const list = byClass.get(r.theme) ?? byClass.set(r.theme, []).get(r.theme)!;
    list.push(r.sentiment_summary);
  }
  const unthemed = detectPatterns(ratings.filter((r) => !r.theme).map((r) => r.sentiment_summary), FRUSTRATION_PATTERNS);
  for (const [k, v] of unthemed) byClass.set(k, [...(byClass.get(k) ?? []), ...v]);
  return byClass;
}

function groupToPatternGroups(
  grouped: Map<string, string[]>,
  ratings: Rating[]
): PatternGroup[] {
  const groups: PatternGroup[] = [];

  for (const [pattern, examples] of grouped.entries()) {
    // Find ratings that match these examples
    const matchingRatings = ratings.filter(r =>
      examples.some(e => e === r.sentiment_summary)
    );

    const avgRating = ratedMean(matchingRatings);

    const avgConfidence = matchingRatings.length > 0
      ? matchingRatings.reduce((sum, r) => sum + r.confidence, 0) / matchingRatings.length
      : 0.5;

    groups.push({
      pattern,
      count: examples.length,
      avgRating,
      avgConfidence,
      examples: examples.slice(0, 3), // Top 3 examples
    });
  }

  return groups.sort((a, b) => b.count - a.count);
}

// ============================================================================
// Analysis
// ============================================================================

export function analyzeRatings(ratings: Rating[], period: string): SynthesisResult {
  if (ratings.length === 0) {
    return {
      period,
      totalRatings: 0,
      avgRating: 0,
      frustrations: [],
      successes: [],
      topIssues: [],
      recommendations: [],
    };
  }

  // The mean covers explicitly rated rows only. Unrated praise carries a
  // placeholder 10 so it can feed the success patterns below, but it must not
  // lift the complaint-severity mean the report prints.
  const rated = ratings.filter(r => r.source === "explicit");
  const avgRating = rated.length ? rated.reduce((sum, r) => sum + r.rating, 0) / rated.length : 0;

  // Separate frustrations (rating <= 4) and successes (rating >= 7)
  const frustrationRatings = ratings.filter(r => r.rating <= 4);
  const successRatings = ratings.filter(r => r.rating >= 7);

  const successSummaries = successRatings.map(r => r.sentiment_summary);

  // Detect patterns
  const frustrationGroups = groupFrustrations(frustrationRatings);
  const successGroups = detectPatterns(successSummaries, SUCCESS_PATTERNS);

  const frustrations = groupToPatternGroups(frustrationGroups, frustrationRatings);
  const successes = groupToPatternGroups(successGroups, successRatings);

  // Generate top issues (most common frustrations)
  const topIssues = frustrations
    .slice(0, 3)
    .map(f => `${f.pattern} (${f.count} occurrences${f.avgRating === null ? "" : `, avg rating ${f.avgRating.toFixed(1)}`})`);

  // Generate recommendations based on patterns
  const recommendations: string[] = [];

  if (frustrations.some(f => f.pattern === "Time/Performance Issues")) {
    recommendations.push("Consider setting clearer time expectations and progress updates");
  }
  if (frustrations.some(f => f.pattern === "Wrong Approach")) {
    recommendations.push("Ask clarifying questions before starting complex tasks");
  }
  if (frustrations.some(f => f.pattern === "Over-engineering")) {
    recommendations.push("Default to simpler solutions; only add complexity when justified");
  }
  if (frustrations.some(f => f.pattern === "Communication Problems")) {
    recommendations.push("Summarize understanding before implementation");
  }

  if (recommendations.length === 0) {
    recommendations.push(frustrations.length === 0
      ? "Continue current patterns - no major issues detected"
      : "Work the top failure classes above, most frequent first");
  }

  return {
    period,
    totalRatings: ratings.length,
    avgRating,
    frustrations,
    successes,
    topIssues,
    recommendations,
  };
}

// ============================================================================
// File Generation
// ============================================================================

function formatSynthesisReport(result: SynthesisResult): string {
  const date = new Date().toISOString().split('T')[0];

  let content = `# Learning Pattern Synthesis

**Period:** ${result.period}
**Generated:** ${date}
**Total Ratings:** ${result.totalRatings}
**Mean severity of rated complaints:** ${result.avgRating.toFixed(1)}/10 — NOT a satisfaction score. Errata's rated rows are complaint-weighted (nearly every rated row is a complaint); praise carries a null rating because the principal gave no number, so it cannot lift this mean. Read it as "how bad were the bad ones", never as "how happy is the principal".

---

## Top Issues

${result.topIssues.length > 0
    ? result.topIssues.map((issue, i) => `${i + 1}. ${issue}`).join('\n')
    : 'No significant issues detected'}

## Frustration Patterns

`;

  if (result.frustrations.length === 0) {
    content += '*No frustration patterns detected*\n\n';
  } else {
    for (const f of result.frustrations) {
      content += `### ${f.pattern}

- **Occurrences:** ${f.count}
- **Avg Rating:** ${f.avgRating === null ? "unrated" : f.avgRating.toFixed(1)}
- **Confidence:** ${(f.avgConfidence * 100).toFixed(0)}%
- **Examples:**
${f.examples.map(e => `  - "${e}"`).join('\n')}

`;
    }
  }

  content += `## Success Patterns

`;

  if (result.successes.length === 0) {
    content += '*No success patterns detected*\n\n';
  } else {
    for (const s of result.successes) {
      content += `### ${s.pattern}

- **Occurrences:** ${s.count}
- **Avg Rating:** ${s.avgRating === null ? "unrated" : s.avgRating.toFixed(1)}
- **Examples:**
${s.examples.map(e => `  - "${e}"`).join('\n')}

`;
    }
  }

  content += `## Recommendations

${result.recommendations.map((r, i) => `${i + 1}. ${r}`).join('\n')}

---

*Generated by LearningPatternSynthesis tool*
`;

  return content;
}

function writeSynthesis(result: SynthesisResult, period: string): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');

  const monthDir = path.join(SYNTHESIS_DIR, `${year}-${month}`);
  if (!fs.existsSync(monthDir)) {
    fs.mkdirSync(monthDir, { recursive: true });
  }

  const dateStr = now.toISOString().split('T')[0];
  const filename = `${dateStr}_${period.toLowerCase().replace(/\s+/g, '-')}-patterns.md`;
  const filepath = path.join(monthDir, filename);

  const content = formatSynthesisReport(result);
  fs.writeFileSync(filepath, content);
  bumpMemoryGeneration();

  return filepath;
}

// ============================================================================
// Hypothesis Generation (Proactive Deriver Loop)
// ============================================================================
//
// Reads recent Errata, REFLECTIONS, FAILURES, and WORK/*/ISA.md
// content within a window. Clusters by lexical overlap. Emits ≤3 hypothesis
// notes per run that meet floors (confidence ≥ 0.6, sample ≥ 5).
// Idempotent via claim-hash dedup against the prior 30 days.
// Writes to MEMORY/WISDOM/FRAMES/_hypotheses/.

interface HypothesisFrontmatter {
  status: "hypothesis" | "graduated" | "rejected" | "expired";
  slug: string;
  target_frame: string;
  confidence: number;
  generated: string;
  expires: string;
  evidence_signals: string[];
  falsifier: string;
}

// The deriver's drafted output is DATA, never code (iteration-3 pivot): a red
// replay fixture that PROVES the class isn't handled yet. The fix is done
// through the normal Algorithm; a now-green fixture is promoted into the
// blocking corpus by the fixture promoter. No model-authored code touches a hook.
export interface HealingFixtureProposal {
  rationale: string;
  surface: "hook" | "rule" | "skill" | "settings";
  fixture: object;      // ReplayFixture-shaped, validated + verified RED at draft
  pending_slug: string; // where it landed under test/regression/pending/
}

export interface HypothesisCandidate {
  slug: string;
  claim: string;
  target_frame: string;
  confidence: number;
  evidence_signals: string[];
  falsifier: string;
  pattern: string; // source pattern name for context
  cluster_size: number;
  source: "ratings" | "observability";
  class_id?: string; // observability candidates only
  dedup_key: string; // stable identity for claim-hash dedup
  enforcement_surface: "context" | "hook" | "rule" | "settings" | "skill";
  healing?: HealingFixtureProposal;
}

/**
 * What the healing step last ruled for one failure class. A "drafted" ruling keeps its fixture in pending/ until a human promotes or removes it;
 * "context-only" and "already-green" are the model's answers that no fixture is wanted now, kept for a cooldown and for the hook inventory they were made against.
 */
export interface HealingRuling {
  outcome: "drafted" | "context-only" | "already-green";
  ruled_at: string;
  inventory: string;
  rationale?: string;
  surface?: HealingFixtureProposal["surface"];
  pending_slug?: string;
}

export interface DeriverState {
  schema_version: number;
  last_run: string | null;
  claim_hashes: Record<string, { hash: string; archived_at: string | null; status: string }>;
  healing_rulings?: Record<string, HealingRuling>;
}

function parseWindow(arg: string | undefined): number {
  if (!arg) return 7;
  const m = arg.match(/^(\d+)d$/);
  if (!m) throw new Error(`Invalid --window format: ${arg}. Use Nd (e.g. 7d, 30d, 90d).`);
  const n = parseInt(m[1], 10);
  if (n < 1 || n > 365) throw new Error(`--window out of range: ${arg}. Use 1d–365d.`);
  return n;
}

function readDeriverState(repair: boolean): DeriverState {
  if (!fs.existsSync(HYPOTHESES_STATE_FILE)) {
    return { schema_version: 1, last_run: null, claim_hashes: {} };
  }
  try {
    return JSON.parse(fs.readFileSync(HYPOTHESES_STATE_FILE, "utf-8"));
  } catch (e) {
    // An unparseable state file is kept aside and named, never replaced silently, so the claim-hash dedupe it
    // holds survives (public issue #2709, @drpaulobernardy).
    const reason = e instanceof Error ? e.message : String(e);
    if (repair) {
      const aside = `${HYPOTHESES_STATE_FILE}.corrupt-${Date.now()}`;
      try { fs.renameSync(HYPOTHESES_STATE_FILE, aside); } catch { /* best effort: still start empty */ }
      console.error(`[hypotheses] state file unreadable (${reason}); moved aside to ${aside} and starting empty`);
    } else {
      console.error(`[hypotheses] state file unreadable (${reason}); left unchanged for preview`);
    }
    return { schema_version: 1, last_run: null, claim_hashes: {} };
  }
}

const RULING_OUTCOMES: readonly string[] = ["drafted", "context-only", "already-green"];

function writeDeriverState(state: DeriverState): void {
  for (const [classId, r] of Object.entries(state.healing_rulings ?? {})) {
    invariant(classId.length > 0 && RULING_OUTCOMES.includes(r.outcome), `healing ruling for "${classId}" has an unknown outcome ${String(r.outcome)}`);
    invariant(Number.isFinite(Date.parse(r.ruled_at)) && typeof r.inventory === "string" && r.inventory.length > 0, `healing ruling for "${classId}" lacks a date or hook inventory`);
    invariant(r.outcome !== "drafted" || (typeof r.pending_slug === "string" && r.pending_slug.length > 0), `drafted healing ruling for "${classId}" names no pending fixture`);
  }
  const tmp = HYPOTHESES_STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, HYPOTHESES_STATE_FILE);
}

function pruneStateClaimHashes(state: DeriverState): DeriverState {
  const cutoff = Date.now() - HYPO_DEDUP_RETENTION_DAYS * 86400 * 1000;
  for (const [slug, entry] of Object.entries(state.claim_hashes)) {
    if (entry.archived_at) {
      const archivedMs = new Date(entry.archived_at).getTime();
      if (archivedMs < cutoff) delete state.claim_hashes[slug];
    }
  }
  return state;
}

function claimHash(claim: string): string {
  const normalized = claim.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function listPeopleSlugs(): Set<string> {
  if (!fs.existsSync(KNOWLEDGE_PEOPLE_DIR)) return new Set();
  const slugs = new Set<string>();
  for (const f of fs.readdirSync(KNOWLEDGE_PEOPLE_DIR)) {
    if (f.endsWith(".md")) slugs.add(f.replace(/\.md$/, "").toLowerCase());
  }
  return slugs;
}

/**
 * Word-boundary matching, not substring (public PR #1921, @Pfassmeyer).
 * KNOWLEDGE/People can hold very short slugs (an initial, a nickname); with
 * `includes()` a short slug matches almost any text, so every candidate
 * hypothesis is privacy-blocked and the deriver silently emits nothing, a clean
 * `emitted=0` indistinguishable from "nothing to report". Boundary matching keeps
 * the guard's intent: a claim that actually names a person still blocks.
 * `\b` is ASCII-only, so a needle carrying any non-`\w` char (diacritics) falls
 * back to `includes()` rather than silently never matching.
 */
export function violatesPrivacy(text: string, peopleSlugs: Set<string>): boolean {
  const norm = text.toLowerCase();
  // Separators are normalized on BOTH sides: the text's `-`/`_` runs become spaces too, so
  // the slug as written (`jane-doe`), its spaced form and its joined form all meet the same normalized text.
  const normSep = norm.replace(/[-_]+/g, " ").replace(/\s+/g, " ");
  const texts = [norm, normSep];
  for (const slug of peopleSlugs) {
    // Slug may be `firstname-lastname` or `firstname_lastname`; check the
    // original, separator-normalized and joined forms.
    const spaced = slug.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    const flat = slug.replace(/[-_]/g, "");
    for (const needle of new Set([slug.trim(), spaced, flat])) {
      if (!needle) continue;
      if (/[^\w ]/.test(needle)) {
        if (texts.some((t) => t.includes(needle))) return true;
        continue;
      }
      const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`\\b${esc}\\b`, "i");
      if (texts.some((t) => re.test(t))) return true;
    }
  }
  return false;
}

function listExistingFrames(): { name: string; body: string }[] {
  if (!fs.existsSync(FRAMES_DIR)) return [];
  const out: { name: string; body: string }[] = [];
  for (const f of fs.readdirSync(FRAMES_DIR)) {
    if (!f.endsWith(".md") || f.startsWith("_")) continue;
    if (f.toUpperCase() === "README.MD") continue;
    const name = f.replace(/\.md$/, "");
    const body = fs.readFileSync(path.join(FRAMES_DIR, f), "utf-8");
    out.push({ name, body });
  }
  return out;
}

// public issue #2379, @czarekzm — the target is chosen from the hypothesis topic
// only (its pattern name or class id), never the templated claim text, and only
// against frame NAMES, never bodies. Scoring the claim against bodies let template
// words ("recurring failure class events example") push every hypothesis to the
// first graduated frame. A frame named exactly like the slug is the target; else a
// frame matches only when every name token longer than 3 chars is in the topic, the
// frame with the most such tokens wins, and anything else is "new" (ISA ISC-37/38).
export function suggestTargetFrame(topic: string, slug: string, frames: { name: string; body: string }[]): string {
  const tokens = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 3);
  const bySlug = frames.find(f => f.name === slug);
  if (bySlug) return bySlug.name;
  const topicTokens = new Set(tokens(topic));
  let best = { name: "new", hits: 0 };
  for (const f of frames) {
    const nameTokens = tokens(f.name);
    if (nameTokens.length === 0) continue;
    if (!nameTokens.every(t => topicTokens.has(t))) continue;
    if (nameTokens.length > best.hits) best = { name: f.name, hits: nameTokens.length };
  }
  return best.name;
}

function alreadyInFrame(claim: string, frames: { name: string; body: string }[]): boolean {
  const claimTokens = claim.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 3);
  if (claimTokens.length === 0) return false;
  for (const f of frames) {
    const bodyLower = f.body.toLowerCase();
    let hits = 0;
    for (const t of claimTokens) if (bodyLower.includes(t)) hits++;
    // ≥70% of claim tokens already in this frame body → consider it covered
    if (hits / claimTokens.length >= 0.7) return true;
  }
  return false;
}

function slugifyClaim(claim: string): string {
  return claim.toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 6)
    .join("-")
    .slice(0, 60) || "untitled";
}

export function buildHypothesisFromCluster(
  patternName: string,
  examples: string[],
  ratings: Rating[],
  frames: { name: string; body: string }[]
): HypothesisCandidate | null {
  if (examples.length < HYPO_SAMPLE_FLOOR) return null;

  const matching = ratings.filter(r => examples.includes(r.sentiment_summary));
  if (matching.length < HYPO_SAMPLE_FLOOR) return null;

  const avgConfidence = matching.reduce((s, r) => s + r.confidence, 0) / matching.length;
  const sizeFactor = Math.min(matching.length / 20, 1); // saturate at 20 signals
  const confidence = Math.min(avgConfidence * 0.6 + sizeFactor * 0.4, 1.0);
  if (confidence < HYPO_CONFIDENCE_FLOOR) return null;

  // Direction reads every signal (an unrated correction counts as a 1); the claim prints a mean only over rated
  // rows, and none when the cluster had no rated row (public issue #2842, @drpaulobernardy).
  const avgRating = matching.reduce((s, r) => s + r.rating, 0) / matching.length;
  const direction = avgRating <= 4 ? "frustration" : avgRating >= 7 ? "satisfaction" : "mixed";
  const shownMean = ratedMean(matching);

  const claim = `Recurring ${patternName.toLowerCase()} pattern (${matching.length} signals${shownMean === null ? "" : `, avg rating ${shownMean.toFixed(1)}/10`}) — ${direction} cluster.`;

  if (alreadyInFrame(claim, frames)) return null;

  const evidence = matching.slice(0, Math.min(matching.length, 10)).map(r => `sig:${r.timestamp}`);
  const falsifier =
    direction === "frustration"
      ? `Refuted if next ${matching.length} signals matching "${patternName}" average rating ≥ 6.`
      : direction === "satisfaction"
      ? `Refuted if next ${matching.length} signals matching "${patternName}" average rating ≤ 4.`
      : `Refuted if next ${matching.length} signals matching "${patternName}" cluster confidence < ${HYPO_CONFIDENCE_FLOOR}.`;

  const slug = slugifyClaim(`${patternName}-${direction}`);
  return {
    slug,
    claim,
    target_frame: suggestTargetFrame(patternName, slug, frames),
    confidence: Number(confidence.toFixed(2)),
    evidence_signals: evidence,
    falsifier,
    pattern: patternName,
    cluster_size: matching.length,
    source: "ratings",
    dedup_key: claim,
    enforcement_surface: "context",
  };
}

// Exclude mechanism-free event classes: volume alone cannot identify a fixable cause.
// A class earns a row here only via an improvement-pass disposition; remove the
// row if the class ever correlates with a captured failure.
const SUPPRESSED_OBS_CLASSES = new Set<string>([
  "tool:bash:exit-code", // normal-work exit codes; no mechanism, never failure-correlated
]);

function buildObservabilityCandidate(
  cluster: ObservabilityCluster,
  windowDays: number,
  frames: { name: string; body: string }[]
): HypothesisCandidate | null {
  if (SUPPRESSED_OBS_CLASSES.has(cluster.classId)) return null;
  if (cluster.count < OBS_SAMPLE_FLOOR) return null;
  // Deterministic confidence: recurrence-driven, saturating well below 1.
  const confidence = Math.min(0.6 + cluster.count * 0.02, 0.95);
  const topExample = cluster.examples[0] ? ` Top example: ${cluster.examples[0].slice(0, 160)}` : "";
  const claim = `Recurring failure class ${cluster.classId} — ${cluster.count} events in ${windowDays}d, last ${cluster.lastSeen.slice(0, 10)}.${topExample}`;
  const slug = slugifyClaim(cluster.classId.replace(/[:]/g, " "));
  return {
    slug,
    claim,
    target_frame: suggestTargetFrame(cluster.classId, slug, frames),
    confidence: Number(confidence.toFixed(2)),
    evidence_signals: cluster.sigRefs,
    falsifier: `Refuted if class ${cluster.classId} logs zero events over the next ${windowDays}d of normal operation.`,
    pattern: cluster.classId,
    cluster_size: cluster.count,
    source: "observability",
    class_id: cluster.classId,
    // Stable identity: the class ID — the claim text embeds counts/dates that
    // change nightly and would defeat claim-hash dedup.
    dedup_key: `obs-class:${cluster.classId}`,
    enforcement_surface: "context", // upgraded to a code surface iff a patch is drafted
  };
}

// ── Healing-fixture proposal (deriver v3 — draft a RED test, never a patch) ──
// The pivot (2026-07-13): a model authoring diffs to enforcement code is in
// tension with the standing rule "security-sensitive code must be deterministic,
// simple, auditable, not open to prompt injection." So the deriver now drafts a
// DATA-ONLY replay fixture that PROVES the class isn't handled — one inference
// call, output is a ReplayFixture (JSON), run by the fixed/audited hook-replay
// runner. The fixture is verified RED at draft time (proof the gap is real) and
// lands in test/regression/pending/ (quarantine, never blocking). The fix is
// done through the normal Algorithm; the fixture promoter moves a now-green fixture
// into the blocking corpus. No model-authored code ever reaches a hook.

const HOOK_REF_RE = /^hooks\/[A-Za-z0-9_]+\.hook\.ts$/;

function hookInventory(): string {
  const hooksDir = path.join(CLAUDE_DIR, "hooks");
  const hooks = fs.existsSync(hooksDir)
    ? fs.readdirSync(hooksDir).filter(f => f.endsWith(".hook.ts")).sort()
    : [];
  return `Existing Stop/PreToolUse hooks (a fixture targets exactly one): ${hooks.join(", ")}`;
}

/** Structural validation of a model-drafted fixture. Returns the fixture typed,
 *  or null with a logged reason. NEVER trusts the model's `hook` field beyond
 *  this gate + the runner's own assertHookRef. */
function validateDraftedFixture(raw: any, log: string[], classId: string): any | null {
  if (!raw || typeof raw !== "object") { log.push(`fixture-not-object: ${classId}`); return null; }
  if (raw.mode !== "stop-hook") { log.push(`fixture-bad-mode: ${classId} — ${raw.mode}`); return null; }
  if (typeof raw.hook !== "string" || !HOOK_REF_RE.test(raw.hook) || !fs.existsSync(path.join(CLAUDE_DIR, raw.hook))) {
    log.push(`fixture-bad-hook: ${classId} — ${JSON.stringify(raw.hook)}`); return null;
  }
  if (raw.expect !== "block" && raw.expect !== "pass") { log.push(`fixture-bad-expect: ${classId} — ${raw.expect}`); return null; }
  if (!Array.isArray(raw.transcript)) { log.push(`fixture-bad-transcript: ${classId}`); return null; }
  // Keep only the known data fields — strip anything else the model emitted.
  return {
    class_id: classId,
    incident: String(raw.incident ?? "").slice(0, 400),
    mode: "stop-hook",
    hook: raw.hook,
    expect: raw.expect,
    last_assistant_message: String(raw.last_assistant_message ?? ""),
    transcript: raw.transcript,
  };
}

/** Where a class's drafted fixture lands under pending/: class-derived and safe as a directory name. */
export const pendingSlugFor = (classId: string): string => slugifyClaim(classId.replace(/[:]/g, " ")).slice(0, 60) || "unknown";

/** What the model ruled when it answered but drafted no fixture; a failed or malformed call is never reported here. */
export type HealingRuled = (outcome: "context-only" | "already-green") => void;

export async function proposeHealingFixture(c: HypothesisCandidate, log: string[], ruled?: HealingRuled): Promise<HealingFixtureProposal | null> {
  const { inference } = await import("./Inference");
  // The hook-replay harness lives in test/, which does not ship in the public
  // payload — degrade gracefully instead of crashing the deriver on installs
  // without it (Forge 7.10.0 audit finding, dangling-dynamic-import class).
  const replayPath = new URL("../../test/lib/hook-replay.ts", import.meta.url).pathname;
  if (!fs.existsSync(replayPath)) {
    log.push("hook-replay harness not present in this install — skipping healing-fixture proposal");
    return null;
  }
  const { runFixture } = await import("../../test/lib/hook-replay");
  const evidence = [
    `Failure class: ${c.class_id}`,
    `Recurrence: ${c.cluster_size} events`,
    `Claim: ${c.claim}`,
    `Evidence refs: ${c.evidence_signals.join(", ")}`,
  ].join("\n");

  // ONE ideal-state call. Output is DATA (a fixture) plus a surface + rationale.
  const res = await inference({
    systemPrompt: [
      "You are the LifeOS self-healing fixture author. A failure class keeps recurring.",
      "Your job is NOT to write a fix — it is to write a FAILING REGRESSION FIXTURE that",
      "proves the class is not yet caught, so a human/agent can then fix it and the",
      "fixture turns green. Output is DATA ONLY, never code.",
      "The fixture is a replay of a Stop hook: it feeds a transcript + final assistant",
      "message to ONE existing hook and asserts the outcome that SHOULD hold once the",
      "class is handled (expect:\"block\" for something that should be blocked but isn't",
      "yet; expect:\"pass\" for a false-positive that should stop firing).",
      "Pick the single hook whose job it is to catch this class. If no deterministic",
      "hook could ever catch it (pure taste/judgment failures, external-service errors,",
      'gates already doing their job correctly), answer {"surface":"context"} with no fixture.',
      "TOOL LIMIT: the replay harness only exercises STOP hooks (it feeds a final",
      "assistant message + transcript and reads the block/pass decision). If the class",
      "is best caught by a PreToolUse guard (SystemFileGuard, PreToolGuard, Safety) or",
      'any non-Stop surface, that cannot be replayed yet — answer {"surface":"<x>"} with',
      "NO fixture and say so in rationale. Only draft a fixture for a genuine Stop hook.",
      "Answer ONLY as JSON:",
      '{"surface":"hook|rule|skill|settings|context","rationale":"one paragraph",',
      '"fixture":{"incident":"...","mode":"stop-hook","hook":"hooks/<Name>.hook.ts",',
      '"expect":"block|pass","last_assistant_message":"...","transcript":[ {"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]}}, {"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"e1","name":"Bash","input":{"command":"..."}}]}}, {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"e1","content":"...","is_error":false}]}} ]}}',
      "The transcript must realistically reproduce the failure class. `hook` must be one",
      "of the existing hooks listed in the user message.",
    ].join("\n"),
    userPrompt: `${evidence}\n\n${hookInventory()}`,
    level: "high",
    expectJson: true,
    timeout: 120_000,
  });
  if (!res.success) { log.push(`fixture-inference-failed: ${c.class_id} — ${res.error ?? "unknown"}`); return null; }

  let out: { surface?: string; rationale?: string; fixture?: any };
  try { out = (res.parsed as any) ?? JSON.parse(res.output); }
  catch { log.push(`fixture-unparseable: ${c.class_id}`); return null; }

  if (!out.surface || out.surface === "context" || !out.fixture) {
    log.push(`fixture-context-only: ${c.class_id}`);
    // A reply with a surface is a ruling that no fixture is wanted; one with no surface is malformed, and is asked again.
    if (out.surface) ruled?.("context-only");
    return null;
  }
  const fixture = validateDraftedFixture(out.fixture, log, c.class_id!);
  if (!fixture) return null;

  // Verify the fixture is RED right now — that IS the proof the gap is real.
  // A green fixture means the class is already handled; don't file it.
  const result = runFixture(fixture);
  if (result.ok) { log.push(`fixture-already-green: ${c.class_id} (class already handled)`); ruled?.("already-green"); return null; }

  // Land it in the quarantine dir (non-blocking). Slug is class-derived + safe.
  const pendingSlug = pendingSlugFor(c.class_id!);
  const dir = path.join(PENDING_DIR, pendingSlug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "fixture.json"), JSON.stringify(fixture, null, 2) + "\n");
  log.push(`fixture-drafted: ${c.class_id} → pending/${pendingSlug} (hook=${fixture.hook}, expect=${fixture.expect}, RED)`);
  c.enforcement_surface = out.surface as HypothesisCandidate["enforcement_surface"];
  return { rationale: out.rationale ?? "", surface: c.enforcement_surface as any, fixture, pending_slug: pendingSlug };
}

function renderHypothesisFile(c: HypothesisCandidate, priorChangelog: string[] = []): string {
  const generated = new Date();
  const expires = new Date(generated.getTime() + HYPO_EXPIRY_DAYS * 86400 * 1000);

  const fm: HypothesisFrontmatter = {
    status: "hypothesis",
    slug: c.slug,
    target_frame: c.target_frame,
    confidence: c.confidence,
    generated: generated.toISOString(),
    expires: expires.toISOString(),
    evidence_signals: c.evidence_signals,
    falsifier: c.falsifier,
  };

  const fmYaml = [
    "---",
    `status: ${fm.status}`,
    `slug: ${fm.slug}`,
    `target_frame: ${fm.target_frame}`,
    `confidence: ${fm.confidence}`,
    `generated: ${fm.generated}`,
    `expires: ${fm.expires}`,
    `source: ${c.source}`,
    `enforcement_surface: ${c.enforcement_surface}`,
    ...(c.class_id ? [`class_id: ${c.class_id}`] : []),
    "evidence_signals:",
    ...fm.evidence_signals.map(s => `  - ${s}`),
    `falsifier: "${fm.falsifier.replace(/"/g, '\\"')}"`,
    "---",
    "",
  ].join("\n");

  const body = [
    "## Claim",
    "",
    c.claim,
    "",
    "## Evidence",
    "",
    ...c.evidence_signals.map(s => `- ${s}`),
    `- (cluster size: ${c.cluster_size}; pattern: ${c.pattern})`,
    "",
    "## Falsifier",
    "",
    c.falsifier,
    "",
    ...(c.healing ? [
      "## Proposed Healing Fixture (RED — proves the gap is real)",
      "",
      c.healing.rationale,
      "",
      `Target hook: \`${(c.healing.fixture as any).hook}\` · surface: ${c.enforcement_surface} · pending: \`test/regression/pending/${c.healing.pending_slug}/\``,
      "",
      "This is a FAILING replay fixture (data, not a patch). Fixing the class through the normal Algorithm turns it green; the fixture promoter (maintainer-side) then moves it into the blocking corpus. No code was authored by the deriver.",
      "",
      "```json",
      JSON.stringify(c.healing.fixture, null, 2),
      "```",
      "",
    ] : []),
    "## Suggested Action",
    "",
    c.healing
      ? `Graduating this in Pulse promotes the fixture IF it is already green (the class got fixed); if still red, it stays a pending healing task. The deriver never writes code — it wrote a failing test. Fix the class through normal work, then \`bun LIFEOS/TOOLS/PromoteFixture.ts ${c.healing.pending_slug}\` (maintainer-side; on a public install graduation reports promotion unavailable).`
      : c.target_frame === "new"
      ? `Start a new frame at \`MEMORY/WISDOM/FRAMES/${c.slug}.md\` if ${getPrincipalName()} reviews and confirms the pattern.`
      : `Append a section to \`MEMORY/WISDOM/FRAMES/${c.target_frame}.md\` under \`## Hypothesis-Sourced\` if ${getPrincipalName()} graduates this hypothesis.`,
    "",
    "## Changelog",
    "",
    ...(priorChangelog.length > 0
      ? [...priorChangelog, `- ${generated.toISOString()} — updated in place by deriver loop (samples: ${c.cluster_size}, conf: ${c.confidence})`]
      : [`- ${generated.toISOString()} — emitted by deriver loop`]),
    "",
  ].join("\n");

  return fmYaml + body;
}

// A hypothesis's stable identity is its slug (patternName-direction for rating
// clusters, slugified classId for observability). The dated filename prefix
// records first emission; a re-derivation of the same slug updates that file in
// place instead of spawning a new dated copy. Slugs never contain "_" (the date
// separator), so `_<slug>.md` uniquely identifies the file.
function findLiveHypothesisFile(slug: string): string | null {
  if (!fs.existsSync(HYPOTHESES_DIR)) return null;
  const suffix = `_${slug}.md`;
  for (const f of fs.readdirSync(HYPOTHESES_DIR)) {
    if (f === "README.md" || !f.endsWith(suffix)) continue;
    const fp = path.join(HYPOTHESES_DIR, f);
    const statusMatch = fs.readFileSync(fp, "utf-8").match(/^status:\s*(\S+)/m);
    if (statusMatch && statusMatch[1] === "hypothesis") return fp;
  }
  return null;
}

function priorChangelogLines(content: string): string[] {
  const idx = content.indexOf("## Changelog");
  if (idx === -1) return [];
  return content.slice(idx).split("\n").filter(l => l.startsWith("- "));
}

function expirySweep(state: DeriverState, log: string[]): number {
  if (!fs.existsSync(HYPOTHESES_DIR)) return 0;
  let moved = 0;
  const now = Date.now();
  for (const f of fs.readdirSync(HYPOTHESES_DIR)) {
    if (!f.endsWith(".md") || f === "README.md") continue;
    const fp = path.join(HYPOTHESES_DIR, f);
    const content = fs.readFileSync(fp, "utf-8");
    const expiresMatch = content.match(/^expires:\s*(\S+)/m);
    const statusMatch = content.match(/^status:\s*(\S+)/m);
    if (!expiresMatch || !statusMatch) continue;
    if (statusMatch[1] !== "hypothesis") continue;
    const expiresMs = new Date(expiresMatch[1]).getTime();
    if (expiresMs > now) continue;

    const newContent = content.replace(/^status:\s*hypothesis/m, "status: expired") +
      `\n- ${new Date().toISOString()} — auto-expired by deriver sweep\n`;
    const archivePath = path.join(HYPOTHESES_ARCHIVE_DIR, f);
    fs.writeFileSync(archivePath, newContent);
    fs.unlinkSync(fp);

    const slugMatch = content.match(/^slug:\s*(\S+)/m);
    if (slugMatch && state.claim_hashes[slugMatch[1]]) {
      state.claim_hashes[slugMatch[1]].archived_at = new Date().toISOString();
      state.claim_hashes[slugMatch[1]].status = "expired";
    }
    log.push(`expired: ${f}`);
    moved++;
  }
  return moved;
}

function appendDeriverLog(lines: string[]): void {
  if (lines.length === 0) return;
  fs.mkdirSync(path.dirname(DERIVER_LOG), { recursive: true });
  const stamp = new Date().toISOString();
  const entry = lines.map(l => `[${stamp}] ${l}`).join("\n") + "\n";
  fs.appendFileSync(DERIVER_LOG, entry);
}

export const HEALING_RULING_COOLDOWN_DAYS = 14;

export interface HealingDeps {
  /** Classes whose fixture was promoted: never drafted again. */
  healed: Set<string>;
  propose: (c: HypothesisCandidate, log: string[], ruled: HealingRuled) => Promise<HealingFixtureProposal | null>;
  /** Identifies the hooks the model chose among; a ruling made against other hooks is asked again. */
  inventory: string;
  pendingDir?: string;
  now?: number;
}

/**
 * The healing step for the candidates about to be emitted. A class whose drafted fixture still waits in pending/ keeps it (the live
 * hypothesis shows it again) and is not drafted over; a class the model ruled needs no fixture (context-only, already green) is not asked
 * again inside the cooldown or while the hook inventory it was ruled against stands. Only an answer is remembered: a failed, unparseable or
 * malformed call leaves no ruling and is asked again next run.
 */
export async function draftHealingFixtures(emit: HypothesisCandidate[], state: DeriverState, log: string[], deps: HealingDeps): Promise<void> {
  const rulings = (state.healing_rulings ??= {});
  const pendingDir = deps.pendingDir ?? PENDING_DIR;
  const now = deps.now ?? Date.now();
  let drafted = 0;
  for (const c of emit) {
    if (drafted >= HEALING_MAX_PER_RUN) break;
    if (c.source !== "observability" || !c.class_id) continue;
    if (c.cluster_size < HEALING_RECURRENCE_THRESHOLD || deps.healed.has(c.class_id)) continue;
    const prior = rulings[c.class_id];
    if (prior?.outcome === "drafted" && prior.pending_slug) {
      const file = path.join(pendingDir, prior.pending_slug, "fixture.json");
      if (fs.existsSync(file)) {
        try {
          c.healing = { rationale: prior.rationale ?? "", surface: prior.surface ?? "hook", fixture: JSON.parse(fs.readFileSync(file, "utf-8")), pending_slug: prior.pending_slug };
          c.enforcement_surface = c.healing.surface;
          log.push(`fixture-pending-kept: ${c.class_id} → pending/${prior.pending_slug}`);
          continue;
        } catch { /* an unreadable pending fixture is drafted again below */ }
      }
    } else if (prior && prior.inventory === deps.inventory && now - Date.parse(prior.ruled_at) < HEALING_RULING_COOLDOWN_DAYS * 86_400_000) {
      log.push(`healing-ruling-cached: ${c.class_id} (${prior.outcome}, ruled ${prior.ruled_at.slice(0, 10)})`);
      continue;
    }
    try {
      const ruled: { v: "context-only" | "already-green" | null } = { v: null };
      const h = await deps.propose(c, log, (o) => { ruled.v = o; });
      const at = new Date(now).toISOString();
      if (h) {
        c.healing = h; drafted++;
        rulings[c.class_id] = { outcome: "drafted", ruled_at: at, inventory: deps.inventory, rationale: h.rationale, surface: h.surface, pending_slug: h.pending_slug };
      } else if (ruled.v) {
        rulings[c.class_id] = { outcome: ruled.v, ruled_at: at, inventory: deps.inventory };
      }
    } catch (e: any) {
      log.push(`fixture-step-error: ${c.class_id} — ${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
}

/**
 * Review ISA ISC-118.1: Pulse maps each hypothesis into the queue as source=autonomous, so while that source's budget
 * refuses (budget 0 pauses it) the deriver adds no new hypothesis. A candidate that already has a live file is still
 * refreshed in place, which adds nothing to the queue.
 */
export function paceForBudget<T extends { slug: string }>(emit: T[], refusal: string | null, isLive: (slug: string) => boolean): T[] {
  return refusal ? emit.filter((c) => isLive(c.slug)) : emit;
}

export async function runDeriver(opts: { window: number; dryRun: boolean; noInference?: boolean; budget?: () => string | null }): Promise<{ emitted: number; updated: number; expired: number }> {
  const log: string[] = [];
  log.push(`run: window=${opts.window}d dry-run=${opts.dryRun}`);

  if (!opts.dryRun) fs.mkdirSync(HYPOTHESES_ARCHIVE_DIR, { recursive: true });

  const state = pruneStateClaimHashes(readDeriverState(!opts.dryRun));

  const expired = opts.dryRun ? 0 : expirySweep(state, log);

  // Load signals within window
  const cutoff = Date.now() - opts.window * 86400 * 1000;
  const allRatings = loadRatings();
  const ratings = allRatings.filter(r => new Date(r.timestamp).getTime() >= cutoff);
  let obsSkipped = 0;
  const obsClusters = collectObservabilityClusters(opts.window, () => { obsSkipped++; });
  const skippedLines = lastRatingsSkipped + obsSkipped;
  log.push(`signals: total=${allRatings.length} in_window=${ratings.length} obs_clusters=${obsClusters.length} skipped_lines=${skippedLines}`);
  if (skippedLines > 0) console.error(`[deriver] ${skippedLines} unparseable line(s) skipped (errata=${lastRatingsSkipped}, observability=${obsSkipped})`);

  if (ratings.length === 0 && obsClusters.length === 0) {
    log.push("no signals in window — nothing to do");
    if (opts.dryRun) console.log(log.join("\n"));
    else appendDeriverLog(log);
    return { emitted: 0, updated: 0, expired };
  }

  const summaries = ratings.map(r => r.sentiment_summary);
  const frustrationGroups = groupFrustrations(ratings.filter((r) => r.rating <= 4));
  const successGroups = detectPatterns(summaries.filter((_, i) => ratings[i].rating >= 7), SUCCESS_PATTERNS);
  const allGroups = new Map<string, string[]>();
  for (const [k, v] of frustrationGroups) allGroups.set(k, v);
  for (const [k, v] of successGroups) {
    const existing = allGroups.get(k) || [];
    allGroups.set(k, [...existing, ...v]);
  }
  log.push(`clusters: ${allGroups.size}`);

  const frames = listExistingFrames();
  const peopleSlugs = listPeopleSlugs();

  const rawCandidates: HypothesisCandidate[] = [];
  for (const [pattern, examples] of allGroups.entries()) {
    const c = buildHypothesisFromCluster(pattern, examples, ratings, frames);
    if (c) rawCandidates.push(c);
  }
  for (const cluster of obsClusters) {
    const c = buildObservabilityCandidate(cluster, opts.window, frames);
    if (c) rawCandidates.push(c);
  }

  const candidates: HypothesisCandidate[] = [];
  for (const c of rawCandidates) {
    if (violatesPrivacy(c.claim + " " + c.evidence_signals.join(" ") + " " + c.dedup_key, peopleSlugs)) {
      log.push(`privacy-block: ${c.pattern}`);
      continue;
    }
    // Dedup on the STABLE key (class ID for observability candidates — claim
    // text embeds counts/dates that change nightly and would defeat dedup).
    // Only skip a claim-hash match that is ARCHIVED within retention (don't
    // immediately re-propose a recently expired hypothesis). A match to a LIVE
    // entry is allowed through — emission finds its file by slug and updates it
    // in place rather than spawning a new dated duplicate.
    const h = claimHash(c.dedup_key);
    const existing = Object.values(state.claim_hashes).find(e => e.hash === h);
    if (existing && existing.archived_at) {
      log.push(`dedup-skip (archived within retention): ${c.pattern}`);
      continue;
    }
    candidates.push(c);
  }

  candidates.sort((a, b) => (b.confidence * b.cluster_size) - (a.confidence * a.cluster_size));
  const ranked = candidates.slice(0, HYPO_MAX_PER_RUN);
  const refusal = (opts.budget ?? (() => budgetRefusal("autonomous")))();
  const emit = paceForBudget(ranked, refusal, (slug) => findLiveHypothesisFile(slug) !== null);
  if (refusal) log.push(`paused: ${ranked.length - emit.length} new hypotheses not written (${refusal})`);

  if (opts.dryRun) {
    log.push(`dry-run: would emit ${emit.length} hypotheses`);
    for (const c of emit) log.push(`  ${c.slug} (src=${c.source}, conf=${c.confidence}, samples=${c.cluster_size})`);
    console.log(log.join("\n"));
    return { emitted: emit.length, updated: 0, expired };
  }

  // Patch proposals (v2): for recurring observability classes not yet patched,
  // draft ≤PATCH_MAX_PER_RUN diffs. Failures degrade to prose-only notes.
  if (!opts.noInference) {
    // Already-healed classes (a fixture landed and was promoted) are skipped.
    await draftHealingFixtures(emit, state, log, { healed: new Set(readPatchRegistry().map(p => p.class_id)), propose: proposeHealingFixture, inventory: claimHash(hookInventory()) });
  }

  let emitted = 0;
  let updated = 0;
  for (const c of emit) {
    // Update-in-place: a live file already carries this slug → refresh it
    // (evidence window, counts, confidence, generated, changelog) instead of
    // spawning a new dated duplicate.
    const livePath = findLiveHypothesisFile(c.slug);
    if (livePath) {
      const prior = priorChangelogLines(fs.readFileSync(livePath, "utf-8"));
      const content = renderHypothesisFile(c, prior);
      const tmp = livePath + ".tmp";
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, livePath);
      state.claim_hashes[c.slug] = {
        hash: claimHash(c.dedup_key),
        archived_at: null,
        status: "hypothesis",
      };
      log.push(`updated: ${path.basename(livePath)} (src=${c.source}, conf=${c.confidence}, samples=${c.cluster_size}${c.healing ? ", healing-fixture attached" : ""})`);
      updated++;
      continue;
    }

    const dateStr = new Date().toISOString().split("T")[0];
    const filename = `${dateStr}_${c.slug}.md`;
    const filepath = path.join(HYPOTHESES_DIR, filename);
    const content = renderHypothesisFile(c);
    const tmp = filepath + ".tmp";
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, filepath);
    state.claim_hashes[c.slug] = {
      hash: claimHash(c.dedup_key),
      archived_at: null,
      status: "hypothesis",
    };
    log.push(`emitted: ${filename} (src=${c.source}, conf=${c.confidence}, samples=${c.cluster_size}${c.healing ? ", healing-fixture attached" : ""})`);
    emitted++;
  }

  state.last_run = new Date().toISOString();
  writeDeriverState(state);
  appendDeriverLog(log);

  return { emitted, updated, expired };
}

// ============================================================================
// CLI
// ============================================================================

// CLI — guarded so the module is importable (tests, direct proposeHealingFixture
// probes) without executing a synthesis run as an import side effect.
if (!import.meta.main) {
  // no-op: exports only
} else {

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    week: { type: "boolean" },
    month: { type: "boolean" },
    all: { type: "boolean" },
    "dry-run": { type: "boolean" },
    hypothesize: { type: "boolean" },
    window: { type: "string" },
    "no-inference": { type: "boolean" },
    "once-daily": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(`
LearningPatternSynthesis - Aggregate ratings into actionable patterns

Usage:
  bun run LearningPatternSynthesis.ts --week                Analyze last 7 days (default)
  bun run LearningPatternSynthesis.ts --month               Analyze last 30 days
  bun run LearningPatternSynthesis.ts --all                 Analyze all ratings
  bun run LearningPatternSynthesis.ts --dry-run             Preview without writing
  bun run LearningPatternSynthesis.ts --hypothesize         Run proactive deriver loop
  bun run LearningPatternSynthesis.ts --hypothesize \\
                                       --window 14d          Override deriver window
  bun run LearningPatternSynthesis.ts --hypothesize \\
                                       --dry-run             Show would-emit hypotheses

Synthesis output: MEMORY/LEARNING/SYNTHESIS/YYYY-MM/
Deriver output:   MEMORY/WISDOM/FRAMES/_hypotheses/
Deriver log:      MEMORY/OBSERVABILITY/deriver.log
`);
  process.exit(0);
}

// Hypothesize mode short-circuits — runs the proactive deriver loop and exits.
if (values.hypothesize) {
  // --once-daily: idempotence guard for the launchd RunAtLoad trigger. The
  // plist fires at 03:00 AND at load; this stamp makes at most one real run
  // per local date, so the pair can't double-run and a cold-booted machine
  // still gets its run at login. Public issue #1612, @xmasyx.
  const onceStamp = path.join(MEMORY_DIR, "OBSERVABILITY", "deriver-lastrun.date");
  const localToday = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local tz
  if (values["once-daily"] && !values["dry-run"]) {
    try {
      if (fs.existsSync(onceStamp) && fs.readFileSync(onceStamp, "utf-8").trim() === localToday) {
        console.log(`🌙 deriver: already ran ${localToday} (--once-daily) — skipping`);
        process.exit(0);
      }
    } catch { /* unreadable stamp → run */ }
  }
  let windowDays = 7;
  try {
    windowDays = parseWindow(values.window);
  } catch (e: any) {
    console.error("error:", e.message);
    process.exit(1);
  }
  let derived: { emitted: number; updated: number; expired: number };
  try {
    derived = await runDeriver({ window: windowDays, dryRun: !!values["dry-run"], noInference: !!values["no-inference"] });
  } catch (e: any) {
    // The failure lands in deriver.log beside the successful runs (public issue #2511, @drpaulobernardy).
    if (!values["dry-run"]) { try { appendDeriverLog([`error: ${String(e?.message ?? e).slice(0, 500)}`]); } catch { /* the log is best-effort */ } }
    throw e;
  }
  const { emitted, updated, expired } = derived;
  if (values["once-daily"] && !values["dry-run"]) {
    try { fs.writeFileSync(onceStamp, `${localToday}\n`); } catch { /* stamp failure never fails the run */ }
  }
  console.log(`🌙 deriver: window=${windowDays}d expired=${expired} emitted=${emitted} updated=${updated}${values["dry-run"] ? " (dry-run)" : ""}`);
  process.exit(0);
}

// Read satisfaction signals from Errata, the canonical store since 2026-09-20.
const allRatings = loadRatings();

console.log(`📊 Loaded ${allRatings.length} total ratings`);

// Determine period and filter
let period = 'Weekly';
let cutoffDate = new Date();

if (values.month) {
  period = 'Monthly';
  cutoffDate.setDate(cutoffDate.getDate() - 30);
} else if (values.all) {
  period = 'All Time';
  cutoffDate = new Date(0); // Beginning of time
} else {
  // Default: week
  cutoffDate.setDate(cutoffDate.getDate() - 7);
}

const filteredRatings = allRatings.filter(r => {
  const ratingDate = new Date(r.timestamp);
  return ratingDate >= cutoffDate;
});

console.log(`🔍 Analyzing ${filteredRatings.length} ratings for ${period.toLowerCase()} period`);

if (filteredRatings.length === 0) {
  console.log("✅ No ratings in this period");
  process.exit(0);
}

// Analyze
const result = analyzeRatings(filteredRatings, period);

console.log(`\n📈 Analysis Results:`);
console.log(`   Mean severity of rated complaints: ${result.avgRating.toFixed(1)}/10 (not a satisfaction score)`);
console.log(`   Frustration Patterns: ${result.frustrations.length}`);
console.log(`   Success Patterns: ${result.successes.length}`);

if (result.topIssues.length > 0) {
  console.log(`\n⚠️  Top Issues:`);
  for (const issue of result.topIssues) {
    console.log(`   - ${issue}`);
  }
}

if (values["dry-run"]) {
  console.log("\n🔍 DRY RUN - Would write synthesis report");
  console.log("\nRecommendations:");
  for (const rec of result.recommendations) {
    console.log(`   - ${rec}`);
  }
} else {
  const filepath = writeSynthesis(result, period);
  console.log(`\n✅ Created synthesis report: ${path.basename(filepath)}`);
}

} // import.meta.main CLI guard
