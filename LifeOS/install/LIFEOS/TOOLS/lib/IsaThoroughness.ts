/**
 * IsaThoroughness — the deterministic thoroughness score of one ISA, 0–10, over five dimensions.
 *
 * Pure over (text, path) except for the accuracy dimension, which checks that named files exist.
 * Every point deducted is a gap phrased as a question, so Discuss can ask exactly what is missing.
 * The CLI is LIFEOS/TOOLS/IsaThorough.ts; IsaAlign.ts reads `scoreText` to decide a `deepen` round.
 * Doc: LIFEOS/DOCUMENTATION/ISA/ISAFormat.md § Thoroughness.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { checkText, floorWarnings, frontmatterMap, isaH2Sections, parseLadder } from "../IsaLadder";
import { isaBody, parseIsaClaimsText } from "./IsaClaims";
import { parseTestStrategyText } from "./IsaTestStrategy";
import { parseAsks } from "../IsaAsks";
import { getClaudeDir } from "../Paths";

export type Dimension = "coverage" | "precision" | "accuracy" | "coherence" | "unknowns";
export const DIMENSIONS: Dimension[] = ["coverage", "precision", "accuracy", "coherence", "unknowns"];
export type Scale = "system" | "project" | "task";

export interface Gap { dimension: Dimension; text: string; question: string }
export interface Thoroughness {
  score: number;                    // 0–10, one decimal
  bar: number;                      // 7.0 project and system, 5.0 task
  scale: Scale;
  applies: boolean;                 // false for complete or frozen ISAs and task ISAs started before the cutover
  dimensions: Record<Dimension, number>; // 0–1 each
  gaps: Gap[];
  criteria: number;
}

export const BAR: Record<Scale, number> = { system: 7, project: 7, task: 5 };
/** Coverage and precision carry the score; accuracy and unknowns default to whole when there is nothing to check. */
export const WEIGHTS: Record<Dimension, number> = { coverage: 0.3, precision: 0.3, coherence: 0.15, accuracy: 0.15, unknowns: 0.1 };
/** Task ISAs started before this date are never held to the bar (the archive is not failed retroactively). */
export const TASK_CUTOVER = "2026-10-29";

/** Words that make a criterion unfalsifiable as written. Whole-word, case-insensitive. */
export const VAGUE_WORDS = [
  "fast", "quick", "quickly", "robust", "seamless", "seamlessly", "intuitive", "intuitively", "properly",
  "appropriate", "appropriately", "user-friendly", "nice", "efficient", "efficiently", "scalable", "smooth",
  "smoothly", "optimal", "optimally", "elegant", "reasonable", "reasonably", "sufficient", "sufficiently",
  "adequate", "adequately", "easy", "easily", "good", "better", "clean", "cleanly", "polished", "great",
];
const VAGUE_RE = new RegExp(`(?<![\\w-])(${VAGUE_WORDS.map((w) => w.replace("-", "\\-")).join("|")})(?![\\w-])`, "i");

const STOP = new Set(["about", "after", "again", "being", "every", "their", "there", "these", "thing", "things", "those", "where",
  "which", "while", "would", "should", "could", "other", "never", "always", "before", "without", "through", "within"]);

/** The scale an ISA is held to: task under MEMORY/WORK or a skill's Examples, system under the config root, else project. */
export function scaleOf(path: string): Scale {
  const p = resolve(path);
  const root = getClaudeDir();
  let work = join(root, "LIFEOS", "MEMORY", "WORK");
  try { work = realpathSync(work); } catch { /* fresh install */ }
  if (p.includes("/MEMORY/WORK/") || p.startsWith(work + "/") || /\/skills\/[^/]+\/Examples\//.test(p)) return "task";
  let realRoot = root;
  try { realRoot = realpathSync(root); } catch { /* absent */ }
  return p.startsWith(root + "/") || p.startsWith(realRoot + "/") ? "system" : "project";
}

function stem(w: string): string { return w.toLowerCase().replace(/(ing|ed|es|s)$/, ""); }
function contentWords(s: string): string[] {
  return (s.toLowerCase().match(/[a-z][a-z-]{4,}/g) ?? []).filter((w) => !STOP.has(w)).map(stem);
}

/** Body lines of every H2 section whose title matches, in order. */
function sectionText(text: string, title: RegExp): string {
  const body = isaBody(text);
  return isaH2Sections(body).filter((s) => title.test(s.title)).map((s) => body.slice(s.contentStart, s.end)).join("\n");
}

/** Backticked tokens that look like file paths: a slash, and an extension or a trailing slash, with no placeholders. */
export function namedPaths(s: string): string[] {
  const out = new Set<string>();
  for (const m of s.matchAll(/`([^`\n]+)`/g)) {
    const t = m[1]!.trim();
    if (/\s|[<>{}*$|[\]()]|:\/\/|^-/.test(t) || !t.includes("/")) continue;
    if (!/\.[A-Za-z0-9]{1,6}$/.test(t) && !t.endsWith("/")) continue;
    out.add(t);
  }
  return [...out];
}

function gitRoot(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return null;
  }
}

/** Absolute paths outside these roots are read as URL routes (`/docs/cli/`), never as files. */
const FS_ROOTS = /^\/(Users|home|tmp|private|opt|etc|var|usr|Library|Applications|System|Volumes)\//;

/**
 * Whether a named path exists, resolved from the ISA's directory and its parent, its repo root, the config root, LIFEOS and USER.
 * `unresolvable` when no base even holds its first segment: the path is relative to somewhere this check cannot see
 * (a runtime state dir, a build output), so it is neither credited nor counted as a gap.
 */
export function pathState(p: string, isaPath: string): "ok" | "missing" | "unresolvable" {
  if (p.startsWith("~/")) return existsSync(join(homedir(), p.slice(2))) ? "ok" : "missing";
  if (isAbsolute(p)) return !FS_ROOTS.test(p) ? "unresolvable" : existsSync(p) ? "ok" : "missing";
  const dir = dirname(resolve(isaPath));
  const root = getClaudeDir();
  const bases = [dir, dirname(dir), gitRoot(dir), root, join(root, "LIFEOS"), join(root, "LIFEOS", "USER")].filter(Boolean) as string[];
  if (bases.some((b) => existsSync(join(b, p)))) return "ok";
  const first = p.replace(/^\.\//, "").split("/")[0]!;
  return first && bases.some((b) => existsSync(join(b, first))) ? "missing" : "unresolvable";
}

function round1(n: number): number { return Math.round(n * 10) / 10; }

export function scoreText(text: string, path: string): Thoroughness {
  const fm = frontmatterMap(text);
  const scale = scaleOf(path);
  const closed = /^complete\b/i.test(fm.phase ?? "") || /^true$/i.test(fm.frozen ?? "");
  const started = (fm.started ?? "").slice(0, 10);
  const applies = !closed && (scale !== "task" || (!!started && started >= TASK_CUTOVER));
  const gaps: Gap[] = [];
  const add = (dimension: Dimension, text: string, question: string) => gaps.push({ dimension, text, question });

  const ladder = parseLadder(text);
  const body = isaBody(text);
  const bodyLines = body.split(/\r?\n/);
  const claims = parseIsaClaimsText(text, { path }).claims.filter((c) => !/\[DROPPED\b/i.test(bodyLines[c.line - 1] ?? ""));
  const claimLine = (line: number) => (bodyLines[line - 1] ?? "").trim();
  const positive = claims.filter((c) => !c.anti);
  const needsL2 = scale !== "task" || /^##\s+Features\b/m.test(body);
  const needsL1 = scale !== "task";

  // Coverage: the ladder is whole, criteria exist, every L2 promise has a criterion.
  // A pre-ladder ISA's `## Articulation` stands in for L3 and L1, as IsaAlign.ts status treats it.
  const legacy = !ladder.l3 && /^##\s+Articulation\s*$/m.test(body);
  const parts: [boolean, string, string][] = [
    [!!ladder.l3 || legacy, "no L3", "In one sentence, what does done look like at its best?"],
  ];
  if (needsL2) parts.push([ladder.l2Bullets.length > 0, "no L2 bullets", "What are the four things that matter most about this result?"]);
  if (needsL1) parts.push([!!ladder.l1 || legacy, "no L1", "Walk me through the full ideal state: who it is for, what it does, what it refuses to be."]);
  const ladderPart = parts.filter((p) => p[0]).length / parts.length;
  for (const [ok, t, q] of parts) if (!ok) add("coverage", t, q);
  const criteriaPart = positive.length > 0 ? 1 : 0;
  if (!criteriaPart) add("coverage", "no criteria", "What would have to be true, and checkable, for this to be done?");
  const criteriaWords = new Set(positive.flatMap((c) => contentWords(claimLine(c.line))));
  let bulletPart = 1;
  if (ladder.l2Bullets.length) {
    // A bullet with no content word ("- a") cannot be matched, so it is neither credited nor counted.
    const uncovered = ladder.l2Bullets.filter((b) => contentWords(b).length > 0 && !contentWords(b).some((w) => criteriaWords.has(w)));
    bulletPart = 1 - uncovered.length / ladder.l2Bullets.length;
    for (const b of uncovered) add("coverage", `L2 bullet has no criterion: "${b.slice(0, 90)}"`, `What would prove this is true: "${b.slice(0, 90)}"?`);
  }
  const coverage = 0.5 * ladderPart + 0.2 * criteriaPart + 0.3 * bulletPart;

  // Precision: criteria are falsifiable as written, each has an assert, and something must-not-happen is written.
  let probes: ReturnType<typeof parseTestStrategyText>["probes"] = [];
  try { probes = parseTestStrategyText(text, path).probes; } catch { /* unparseable table: no asserts */ }
  const asserted = new Set<string>();
  for (const p of probes) {
    if (p.type === "manual") continue;
    asserted.add(p.isc);
    for (const a of (p.anchors_to ?? "").split(/[,\s]+/)) if (a) asserted.add(a.replace(/^derived:\s*/, ""));
  }
  const vagueWord = (line: string): string | null => {
    // Quoted and backticked text names a word rather than using it; an all-caps token is a status value (CLEAN, GOOD).
    const plain = line.replace(/`[^`]*`|"[^"]*"|\u201c[^\u201d]*\u201d/g, " ");
    for (const m of plain.matchAll(new RegExp(VAGUE_RE.source, "gi"))) if (m[1] !== m[1]!.toUpperCase()) return m[1]!;
    return null;
  };
  const vague = positive.filter((c) => vagueWord(claimLine(c.line)) !== null);
  const unasserted = claims.filter((c) => !asserted.has(c.id));
  for (const c of vague) {
    const w = vagueWord(claimLine(c.line))!;
    add("precision", `${c.id} says "${w}" with no number`, `${c.id}: what number or observable makes "${w}" pass or fail?`);
  }
  for (const c of unasserted) add("precision", `${c.id} has no non-manual Test Strategy row`, `${c.id}: what tool or check would prove it?`);
  const anti = claims.some((c) => c.anti);
  if (!anti) add("precision", "no anti-criterion", "What must this never become or do?");
  const precision = claims.length
    ? 0.4 * (1 - vague.length / Math.max(1, positive.length)) + 0.4 * (1 - unasserted.length / claims.length) + 0.2 * (anti ? 1 : 0)
    : 0;

  // Accuracy: every file the descriptive sections or closed criteria name exists.
  const described = sectionText(text, /^(Ideal State|Problem|Vision|Principles|Constraints|Dependencies|Harness|Out of Scope)\b/i);
  const closedLines = claims.filter((c) => c.checked).map((c) => claimLine(c.line)).join("\n");
  const states = namedPaths(described + "\n" + closedLines).map((p) => [p, pathState(p, path)] as const).filter(([, s]) => s !== "unresolvable");
  const named = states.map(([p]) => p);
  const missing = states.filter(([, s]) => s === "missing").map(([p]) => p);
  for (const p of missing) add("accuracy", `names \`${p}\`, which does not exist`, `\`${p}\` is missing: was it renamed, removed, or is it still planned?`);
  const accuracy = named.length ? 1 - missing.length / named.length : 1;

  // Coherence: the ladder is well formed and written from the summit, and project-grade ISAs record their decisions.
  const shape = checkText(path, text);
  const floors = ladder.present ? floorWarnings(ladder) : [];
  const decisions = sectionText(text, /^Decisions\b/i).split("\n").some((l) => /^\s*[-*|]\s*\S/.test(l) && !/^\s*\|\s*-/.test(l));
  for (const e of shape.errors) add("coherence", `ladder: ${e}`, `The ladder breaks a rule (${e}). How should it read?`);
  for (const w of floors) add("coherence", `ladder reads from the floor: ${w}`, "What does the best version of this look like, beyond what must not break?");
  let coherence = (shape.errors.length ? 0 : 0.6) + (floors.length ? 0 : 0.2);
  if (scale === "task") coherence += 0.2;
  else if (decisions) coherence += 0.2;
  else add("coherence", "no Decisions recorded", "Which choices have been made here, and what was rejected?");

  // Unknowns: fog and open asks are known gaps in the articulation.
  const fog = sectionText(text, /^Not yet specified\b/i).split("\n").filter((l) => /^\s{0,1}[-*]\s+\S/.test(l) && !/^\s*[-*]\s+(~~|resolved\b)/i.test(l));
  const openAsks = parseAsks(text).filter((a) => a.status === "open");
  for (const f of fog) add("unknowns", `fog: ${f.replace(/^\s*[-*]\s+/, "").slice(0, 90)}`, `Can we settle this now: ${f.replace(/^\s*[-*]\s+/, "").slice(0, 90)}?`);
  for (const a of openAsks) add("unknowns", `open ask ${a.id} under ${a.blocks.join(", ") || a.under || "the ISA"}`, a.question || "An open ask is waiting on an answer.");
  const unknowns = Math.max(0, 1 - 0.1 * (fog.length + openAsks.length));

  const dimensions = { coverage, precision, accuracy, coherence, unknowns };
  // Weighted mean, scaled by the weaker of coverage and precision, so an empty dimension cannot be averaged away:
  // a ladder with no testable criteria is thin however tidy the rest is.
  const mean = DIMENSIONS.reduce((s, d) => s + WEIGHTS[d] * dimensions[d], 0);
  const score = round1(10 * mean * (0.5 + 0.5 * Math.min(coverage, precision)));
  for (const d of DIMENSIONS) dimensions[d] = Math.round(dimensions[d] * 100) / 100;
  // Weakest dimension first, so the first gaps name what most needs a conversation.
  gaps.sort((x, y) => dimensions[x.dimension] - dimensions[y.dimension]);
  return { score, bar: BAR[scale], scale, applies, dimensions, gaps, criteria: claims.length };
}
