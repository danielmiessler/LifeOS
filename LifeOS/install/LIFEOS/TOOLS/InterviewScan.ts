#!/usr/bin/env bun
/**
 * @version 1.0.4.29
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


/**
 * InterviewScan — comprehensive completeness scanner across unified TELOS
 * sections + setup/identity files. Produces a prioritized gap report so
 * `/interview` can dynamically build the conversation around what's actually missing.
 *
 * Scans every relevant target, computes completeness, weights by leverage
 * (targets that unlock other context score higher), and outputs either a
 * human-readable gap report or a JSON plan the Interview skill consumes.
 *
 * Usage:
 *   bun InterviewScan.ts                 Human-readable gap report (default)
 *   bun InterviewScan.ts --json          JSON for programmatic consumption
 *   bun InterviewScan.ts --next          Show single next priority target + prompts
 *   bun InterviewScan.ts --file <path>   Deep-scan single file
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, renameSync } from "fs";
import { readTextLf, toLf } from "./lib/Eol"; // public issue #3246, @chris-wickes
import { join, dirname } from "path";
import { readTelosFreshness, readStateFreshness, sectionSlug, legacyTelosFilePath, daysBetween, type SectionFreshness } from "./TelosFreshness";
import { homedir } from "node:os";
import { getDAName } from "../../hooks/lib/identity";
import { REPO_JSON_PATH } from "../../hooks/lib/work-config"; // the loader owns the work_repo.json path; this scan only checks the file is filled in
import { getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { resolveModules } from "../PULSE/lib/modules";

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = getLifeosDir();
const USER_DIR = join(LIFEOS_DIR, "USER");
const TELOS_DIR = join(USER_DIR, "TELOS");
const TELOS_PATH = join(TELOS_DIR, "TELOS.md");
const DA_NAME = getDAName();
const TELOS_CONTENT = existsSync(TELOS_PATH) ? readTextLf(TELOS_PATH) : "";
const futureDay = TELOS_CONTENT.match(/^##[ \t]+((?:\d{4}[ \t]+[—-][ \t]+)?A Day in the Life with a Digital Assistant)[ \t]*$/im)?.[1];

// ─── Deferred setup (installer ISA ISC-90) ───
// The first run asks three questions and defers every other setup target. A deferred target reads as settled (phase 9)
// so a later session never re-opens Phase 0; it comes back when the user asks (`--undefer <name>` or `--undefer all`)
// or first uses what needs it.
export const ONBOARDING_PATH = join(USER_DIR, "CONFIG", "onboarding.json");
type Onboarding = { deferred: string[]; deferred_at?: string };

function readOnboarding(path: string): Onboarding {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { deferred?: unknown; deferred_at?: unknown };
    // A name the registry no longer has (a renamed or retired target) is dropped on read, so it can never block a write.
    const known = new Set(REGISTRY.map((t) => t.name));
    const deferred = Array.isArray(j.deferred) ? j.deferred.filter((x): x is string => typeof x === "string" && known.has(x)) : [];
    return { deferred, ...(typeof j.deferred_at === "string" ? { deferred_at: j.deferred_at } : {}) };
  } catch { return { deferred: [] }; }
}

function writeOnboarding(path: string, next: Onboarding): void {
  const known = new Set(REGISTRY.map((t) => t.name));
  if (!next.deferred.every((n) => known.has(n))) throw new Error(`invariant: onboarding.json may defer only registry targets, got ${next.deferred.filter((n) => !known.has(n)).join(", ")}`);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  renameSync(tmp, path);
}

export function deferredTargets(path: string = ONBOARDING_PATH): Set<string> { return new Set(readOnboarding(path).deferred); }

export function applyDeferred<T extends { name: string; phase: number }>(targets: T[], deferred: Set<string>): T[] {
  return targets.map((t) => (deferred.has(t.name) ? { ...t, phase: 9 as const } : t));
}

/** Defer named targets; "phase0" names every Phase 0 target. Unknown names are refused, nothing written. */
export function deferTargets(names: string[], path: string = ONBOARDING_PATH, now: Date = new Date()): { deferred: string[]; refused: string[] } {
  const phase0 = REGISTRY.filter((t) => t.phase === 0).map((t) => t.name);
  const want = names.flatMap((n) => (n === "phase0" ? phase0 : [n]));
  const known = new Set(REGISTRY.map((t) => t.name));
  const refused = want.filter((n) => !known.has(n));
  const cur = readOnboarding(path);
  if (refused.length || !want.length) return { deferred: cur.deferred, refused: want.length ? refused : ["(no target named)"] };
  const deferred = [...new Set([...cur.deferred, ...want])];
  writeOnboarding(path, { deferred, deferred_at: cur.deferred_at ?? now.toISOString() });
  return { deferred, refused: [] };
}

/** Bring deferred targets back; "all" clears the list. */
export function undeferTargets(names: string[], path: string = ONBOARDING_PATH): { deferred: string[]; refused: string[] } {
  const cur = readOnboarding(path);
  const known = new Set(REGISTRY.map((t) => t.name));
  const refused = names.includes("all") ? [] : names.filter((n) => !known.has(n));
  if (refused.length || !names.length) return { deferred: cur.deferred, refused: names.length ? refused : ["(no target named)"] };
  const drop = names.includes("all") ? new Set(cur.deferred) : new Set(names);
  const deferred = cur.deferred.filter((n) => !drop.has(n));
  writeOnboarding(path, { ...cur, deferred });
  return { deferred, refused: [] };
}

type Category = "setup" | "foundational" | "ideal_state" | "current_state" | "preference" | "identity";

// Phases drive interview ordering. Phase 0 = first-run setup (DA/Principal
// identity, voice, credentials, projects, work repo) — this is what makes
// Pulse work end-to-end on a fresh install. Phase 1 = foundational TELOS
// context (the core of the recurring interview). Phase 9 = deferred.
type Phase = 0 | 1 | 2 | 3 | 4 | 9;

type Target = {
  path: string;
  name: string;
  category: Category;
  phase: Phase;
  leverage: number; // 1-10 — higher = more valuable within its phase
  content_length: number;
  tbd_count: number;
  seed_markers: number;
  empty_sections: number;
  required_fields_missing: string[];
  completeness_score: number; // 0-100
  priority: number; // computed — includes phase boost so phase 1 always beats phase 2+
  review_mode: boolean; // true if ≥80% complete — interview walks through as a review, not a fill
  age_days: number | null;
  threshold_days: number;
  stale: boolean;
  why_incomplete: string[];
  prompts: string[];
  /** Evidence grounding (state-file targets only). */
  domain?: string | null;
  evidence_days_since_review?: number | null;
  never_reviewed?: boolean;
  evidence_live?: boolean;
  /** JSON targets: each key must hold a string matching its pattern, or the file is incomplete. */
  json_required?: Record<string, RegExp>;
};

// Mirrors REPO_REGEX in hooks/lib/work-config.ts, the loader that reads work_repo.json.
const WORK_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// Whether the Pulse work module is on, resolved as Pulse resolves it (defaults, then PULSE.toml,
// then PULSE.user.toml). With work off, WORK/work_repo is not a setup gap (public issue #2844, @cr8or1).
const readToml = (path: string): Record<string, unknown> => {
  try { return existsSync(path) ? (Bun.TOML.parse(readFileSync(path, "utf-8")) as Record<string, unknown>) : {}; } catch { return {}; }
};
function workModuleEnabled(): boolean {
  return resolveModules(readToml(join(LIFEOS_DIR, "PULSE", "PULSE.toml")), readToml(join(USER_DIR, "CONFIG", "PULSE.user.toml"))).work !== false;
}

// ─── Registry: what files are interview-targets, and their prompts ───
//
// PHASE ORDERING:
//   Phase 0 = First-run setup (DA/Principal identity, voice, credentials, projects, work repo)
//             — auto-skipped when every Phase 0 target is already populated
//   Phase 1 = Foundational TELOS context (the core of the recurring interview)
//   Phase 2 = Ideal State
//   Phase 3 = Preference sections (bands, movies, restaurants, etc.)
//   Phase 4 = Current State + identity
//   Phase 9 = Deferred

type RegistryTarget = Omit<Target, "content_length" | "tbd_count" | "seed_markers" | "empty_sections" | "required_fields_missing" | "completeness_score" | "priority" | "review_mode" | "age_days" | "threshold_days" | "stale" | "why_incomplete">;

export const REGISTRY: RegistryTarget[] = [
  // ─── Phase 0: First-run setup (the bootstrap that makes Pulse work) ───
  { phase: 0, path: join(USER_DIR, "DIGITAL_ASSISTANT", "DA_IDENTITY.md"), name: "DA_IDENTITY", category: "setup", leverage: 10,
    prompts: ["What's your DA's name? (default: LifeOS)",
              "Full name and a one-line origin story?",
              "Display color in hex (e.g. #3B82F6)?",
              "One-paragraph personality summary — direct, peer, opinionated, etc.?"] },
  { phase: 0, path: join(USER_DIR, "PRINCIPAL", "PRINCIPAL_IDENTITY.md"), name: "PRINCIPAL_IDENTITY/setup", category: "setup", leverage: 10,
    prompts: ["Your name (with pronunciation if uncommon)?",
              "Location and timezone (city/region plus IANA zone, e.g. Lisbon, Europe/Lisbon)?",
              "One-line role / what you do?",
              "One-line focus — what you're working on right now?"] },
  { phase: 0, path: join(USER_DIR, "CONFIG", "LIFEOS_CONFIG.toml"), name: "LIFEOS_CONFIG.toml/voice", category: "setup", leverage: 9,
    prompts: ["Main DA voice — an ElevenLabs voice id (voice_id), or no voice for now?",
              "Want voice notifications on by default? (default: yes)"] },
  // Keep the target name used in existing onboarding deferrals. Read only vendor metadata.
  { phase: 0, path: join(USER_DIR, "CONFIG", "inference-vendor.json"), name: ".env/credentials", category: "setup", leverage: 10,
    json_required: { default: /^(?:openai|anthropic|anthropic-api|google)$/ },
    prompts: ["Inference — run `bun skills/LifeOS/Tools/DetectInference.ts --apply`; it uses the Claude or Codex login already on this machine, so no API key is needed.",
              "ELEVENLABS_API_KEY — only for voice; store it with `bun LIFEOS/TOOLS/Secrets.ts set <KEY>`. Skip to keep voice off.",
              "GH_TOKEN — optional, only if you want the work pipeline. Skip if not using GitHub issues.",
              "Any other API keys you want stored (Stripe, OpenAI, etc.)?"] },
  { phase: 0, path: join(USER_DIR, "PROJECTS.md"), name: "PROJECTS/setup", category: "setup", leverage: 8,
    prompts: ["At least one project so routing works — name, local path, public URL (or blank), deploy command, stack?",
              "What aliases would you use to refer to it conversationally? (e.g. \"my blog\", \"the site\")"] },
  // The repo binding lives in work_repo.json (hooks/lib/work-config.ts reads it);
  // WORK/config.yaml holds only kanban columns and the poll interval.
  { phase: 0, path: REPO_JSON_PATH, name: "WORK/work_repo", category: "setup", leverage: 7,
    json_required: { repo: WORK_REPO_RE },
    prompts: ["Work repo — GitHub repo (owner/name) for issue-based work tracking? Written to WORK/work_repo.json as {\"repo\":\"owner/name\"}; the work system turns on only after gh confirms the repo is private. Skip + disable if you don't want GitHub-issue sync.",
              // [modules] in the user tier is the switch resolveModules lets win (public issue #2844, @cr8or1).
              "If skipping: confirm we should set [modules] work = false in LIFEOS/USER/CONFIG/PULSE.user.toml?"] },

  // ─── Phase 1: Foundational TELOS context ───
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Mission")}`, name: "Mission", category: "foundational", leverage: 10,
    prompts: ["What's your north-star mission — the single sentence that captures why you're building all of this?",
              "Any secondary missions that serve the north star but deserve their own articulation?",
              "What's the longest-horizon mission (decade+ timescale)?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Goals")}`, name: "Goals", category: "foundational", leverage: 10,
    prompts: ["Active goals for this year — G0 through G-whatever, each with a one-line outcome?",
              "Deferred or ongoing goals — things you're still tracking but not pushing on?",
              "Any goals in your head that aren't yet written down?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Problems")}`, name: "Problems", category: "foundational", leverage: 9,
    prompts: ["The big problems you're solving with your work — worldscale, not personal?",
              "Any problems you've identified but haven't committed a strategy to yet?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Strategies")}`, name: "Strategies", category: "foundational", leverage: 8,
    prompts: ["Active strategies — how are you attacking each problem?",
              "Strategies you've decided to NOT use (reverse strategies) worth documenting?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Challenges")}`, name: "Challenges", category: "foundational", leverage: 7,
    prompts: ["Personal challenges that get in the way — procrastination patterns, energy traps, known weaknesses?",
              "Challenges you're actively working to overcome vs. just tracking?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Narratives")}`, name: "Narratives", category: "foundational", leverage: 6,
    prompts: ["How do you describe your work to different audiences — one-liners per audience?",
              "The conference one-liner that captures your current pitch?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Beliefs")}`, name: "Beliefs", category: "foundational", leverage: 5,
    prompts: ["Core beliefs that shape how you work and decide?",
              "Any beliefs that have changed recently worth capturing?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Models")}`, name: "Models", category: "foundational", leverage: 4,
    prompts: ["Mental models you actively use — frameworks that shape how you see the world?",
              "Models you've retired or updated recently?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Frames")}`, name: "Frames", category: "foundational", leverage: 4,
    prompts: ["Useful ways of seeing the world — true-ish frames worth holding?",
              "Frames that conflict with each other but you hold both?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Traumas")}`, name: "Traumas", category: "foundational", leverage: 5,
    prompts: ["Which formative hard things still shape your defaults, reactions, or sense of what's possible?",
              `Any patterns that came from those experiences that ${DA_NAME} should handle carefully?`,
              "What has become strength, wisdom, or protection that is worth naming directly?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Wrong (Things I've been wrong about)")}`, name: "Wrong (Things I've been wrong about)", category: "foundational", leverage: 5,
    prompts: ["What have you been materially wrong about that changed how you make decisions?",
              "Any beliefs you still half-hold but suspect are obsolete?",
              `What would you want ${DA_NAME} to challenge you on because history says you're biased there?`] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Wisdom")}`, name: "Wisdom", category: "foundational", leverage: 4,
    prompts: [`Hard-won insights from experience — things you want ${DA_NAME} to remember permanently?`,
              "Any recent lessons that haven't landed in WISDOM yet?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Predictions")}`, name: "Predictions", category: "foundational", leverage: 5,
    prompts: ["What current predictions deserve explicit dates, confidence levels, and falsification criteria?",
              "Any older predictions that should be reviewed against what actually happened?",
              "Where are you unusually confident compared with the consensus?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Ideas")}`, name: "Ideas", category: "foundational", leverage: 5,
    prompts: ["What ideas are recurring enough that they deserve permanent capture here?",
              "Which ideas are still raw but worth preserving before they disappear?",
              "Any idea that should be promoted into a goal, strategy, or essay?"] },
  { phase: 1, path: `${TELOS_PATH}#${sectionSlug("Sparks")}`, name: "Sparks", category: "foundational", leverage: 6,
    prompts: ["The creative sparks — music, fiction, languages, design — that you want to keep alive?",
              "Any sparks you'd forgotten about worth reviving?"] },

  // ─── Phase 2: Ideal State (single unified TELOS H2) ───
  { phase: 2, path: `${TELOS_PATH}#${sectionSlug("Ideal State")}`, name: "Ideal State", category: "ideal_state", leverage: 8,
    prompts: ["Weight and body-composition target?",
              "Sleep hours + efficiency target?",
              "Fitness targets — lifts, cardio, mobility?",
              "Monthly burn, runway, freedom, relationship, and creative-life targets that need refinement?"] },

  // ─── Phase 3: Preference sections ───
  ...(futureDay ? [{
    phase: 3 as const, path: `${TELOS_PATH}#${sectionSlug(futureDay)}`, name: futureDay, category: "preference" as const, leverage: 5,
    prompts: ["Which parts of this future day still feel right as the target experience?",
              `What has changed in your vision of ${DA_NAME}'s role by then?`,
              "Any missing moments that would make the future day more concrete?"],
  }] : []),
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Books")}`, name: "Books", category: "preference", leverage: 5,
    prompts: ["The long list — which books actually shaped how you think?",
              "Biographies, science, history, classics, business — categories to fill?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Authors")}`, name: "Authors", category: "preference", leverage: 5,
    prompts: ["Which authors do you follow by name, whatever they publish?",
              "Writers in your field whose new work you'd buy immediately?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Bands")}`, name: "Bands", category: "preference", leverage: 4,
    prompts: ["Which artists have actually shaped you — not just ones you enjoy?",
              "Artists you'd travel 100 miles for — tour-alert priority ones?",
              "Producers, DJs, or genre-specific names you track?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Movies")}`, name: "Movies", category: "preference", leverage: 3,
    prompts: ["Films that shaped how you see the world?",
              "Genres you return to — crime, sci-fi, thrillers, something else?",
              "Directors whose catalog you track?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Restaurants")}`, name: "Restaurants", category: "preference", leverage: 4,
    prompts: ["Favorites near home — your go-to list?",
              "Favorites in nearby metro — worth-the-drive places?",
              "Any restaurants on the blocklist (never recommend)?",
              "Special-occasion places?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Food")}`, name: "Food", category: "preference", leverage: 4,
    prompts: ["Top 3-5 cuisines you eat weekly happily?",
              "Cuisines avoided?",
              "Spice tolerance, dietary posture?",
              "Dishes you love to make? Dishes someone else makes that you love?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Meetups")}`, name: "Meetups", category: "preference", leverage: 3,
    prompts: ["Which meetup topics should be flagged for you — and any beyond the ones you already follow?",
              "Preferred event size and price ceiling?",
              "Any specific groups you already like locally?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Civic")}`, name: "Civic", category: "preference", leverage: 2,
    prompts: ["Permit radius — 0.5 mile OK or wider?",
              "City council topics to always flag?",
              "State-level legislation topic areas?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Learning Interests")}`, name: "Learning Interests", category: "preference", leverage: 4,
    prompts: ["What are you actively learning or practicing right now — and for each, lessons, a course, or self-taught?",
              "Beyond those — what else do you want to actively learn?",
              "Dormant-but-interested topics worth reviving?"] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Team")}`, name: "Team", category: "preference", leverage: 5,
    prompts: ["Who belongs in the human and agent team map now?",
              "Any responsibilities, trust boundaries, or operating roles that have changed?",
              `Which collaborators or agents should ${DA_NAME} remember as first-class context?`] },
  { phase: 3, path: `${TELOS_PATH}#${sectionSlug("Context Filter")}`, name: "Context Filter", category: "preference", leverage: 5,
    prompts: [`What should ${DA_NAME} bias toward when deciding what context matters?`,
              "Any themes that should be deprioritized or ignored unless you ask directly?",
              "What framing should guide recommendations when priorities conflict?"] },

  // ─── Phase 4: Current-state snapshot + identity ───
  { phase: 4, path: join(USER_DIR, "PRINCIPAL", "PRINCIPAL_IDENTITY.md"), name: "PRINCIPAL_IDENTITY", category: "identity", leverage: 8,
    prompts: ["Anything in the identity file that's out-of-date or needs refinement?",
              "Aspects of how you want to be represented that aren't captured yet?"] },
  // public issue #1997, @Trei-D — TelosFreshness registers these two system files
  // (constitution, lifeos_system_architecture) but the interview never
  // asked about them, so their reviewed stamps could only go stale. The derived
  // pair (PRINCIPAL_TELOS, ARCHITECTURE_SUMMARY) stays out: reviews route to
  // their sources, per ContextCheckin.md.
  { phase: 4, path: join(LIFEOS_DIR, "CONSTITUTION.md"), name: "CONSTITUTION", category: "identity", leverage: 6,
    prompts: ["System prompt: is anything constitutional pending — an operational rule to add, retire, or reword? Default to surfacing, not editing; this is the most load-bearing file in the system.",
              "Has any verification rule or hard prohibition drifted from how we actually work?"] },
  { phase: 4, path: join(LIFEOS_DIR, "DOCUMENTATION", "LifeosSystemArchitecture.md"), name: "LifeosSystemArchitecture", category: "identity", leverage: 4,
    prompts: ["Architecture doc: has any subsystem changed shape since this was last reviewed? ARCHITECTURE_SUMMARY regenerates from this file, so edits land here.",
              "Any component retired, renamed, or missing from the section map?"] },
  { phase: 4, path: `${TELOS_PATH}#${sectionSlug("Current State")}`, name: "Current State", category: "current_state", leverage: 5,
    prompts: ["Right now: focus, energy, mood, last meal, sleep?",
              "This week's top intent, stalled items, wins?"] },
  { phase: 4, path: `${TELOS_PATH}#${sectionSlug("Status — Current Work & Recent Accomplishments")}`, name: "Status — Current Work & Recent Accomplishments", category: "current_state", leverage: 5,
    prompts: [`What recent accomplishments should ${DA_NAME} treat as current context?`,
              "Which project statuses are outdated or missing?",
              "Any strategic insight from the last few weeks that belongs in the status section?"] },

  // Phase 9 is empty post-consolidation; RHYTHMS was archived into the unified TELOS history.
];

// ─── Scoring ───

const PLACEHOLDER_PATTERNS = [
  /\bTBD\b/g,
  /\bseed(ed)?\s+(during|through)\s+interview\b/gi,
  /\bseeded during interview\b/gi,
  /^\s*_\(.*(seeded|pending|empty|awaiting).*\)_\s*$/gim,
  /^\s*-\s*TBD\s*$/gim,
  /\(interview\s+—[^)]*\)/g, // shipped template dialect — public issue #2157, @tzioup
];

function substantiveMarkdown(content: string): string {
  return content
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/^\s*#{1,6}[ \t]+.*$/gm, "")
    .replace(/_\([^\n]*?\)_/g, "")
    .replace(/\(interview\s+—[^)]*\)/gi, "")
    .replace(/\bseed(?:ed)?\s+(?:during|through)\s+interview\b|\bTBD\b/gi, "")
    .trim();
}

function markdownCompleteness(content: string, penalty: number): number {
  const substantive = substantiveMarkdown(content);
  if (!/[\p{L}\p{N}]/u.test(substantive)) return 0;
  return Math.max(0, Math.min(100, 100 - penalty / 10 + Math.min(substantive.length / 10, 500) / 50));
}

// Heading-delimited section bodies. The final section runs to end of input:
// (?![\s\S]) is that anchor under /m, where `$` means end of line and the
// Python-style backslash-Z would be a literal capital Z in JS.
// public issue #2157, @tzioup
export const SECTION_BODY_RE = /^#{2,4}\s+.+\n([\s\S]*?)(?=^#{2,4}|(?![\s\S]))/gm;
// Shipped bootstrap templates mark themselves in frontmatter; see scoreFile.
export function hasTemplateProvenance(content: string): boolean {
  content = toLf(content);
  if (!content.startsWith("---\n")) return false;
  const end = content.indexOf("\n---", 4);
  return end > 0 && /^provenance:\s*template\b/m.test(content.slice(4, end));
}
const TEMPLATE_SCORE_CEILING = 50;
export const SUBSECTION_BODY_RE = /^#{3,4}\s+.+\n([\s\S]*?)(?=^#{3,4}|(?![\s\S]))/gm;

// Phase boost ensures setup-then-foundational ordering. Phase 0 (setup) at 100%
// drops to 0 boost so it disappears from the priority queue once configured;
// while incomplete it dominates. Phase 1 (TELOS) is the recurring core.
const PHASE_BOOST: Record<Phase, number> = { 0: 2000, 1: 1000, 2: 200, 3: 50, 4: 300, 9: 0 };

const TELOS_SECTION_PREFIX = `${TELOS_PATH}#`;
const TELOS_SECTIONS = parseTelosSections(TELOS_CONTENT);
const freshness = readTelosFreshness();
const freshnessBySlug = new Map<string, SectionFreshness>(freshness.sections.map((sf) => [sf.slug, sf]));

function parseTelosSections(content: string): Map<string, string> {
  const sections = new Map<string, string>();
  const matches = [...content.matchAll(/^##\s+(.+?)\s*$/gm)];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const heading = match[1].trim();
    const headingEnd = (match.index ?? 0) + match[0].length;
    const bodyStart = content.indexOf("\n", headingEnd);
    const nextStart = i + 1 < matches.length ? matches[i + 1].index ?? content.length : content.length;
    const body = content.slice(bodyStart === -1 ? headingEnd : bodyStart + 1, nextStart);
    sections.set(sectionSlug(heading), body);
  }
  return sections;
}

/**
 * Body of a TELOS section, tolerating a split-file install.
 *
 * The H2 scan over TELOS.md is the primary source. On a split-file TELOS,
 * though, TELOS.md is a thin index and the real content lives in an ALLCAPS
 * sibling — so every section scored 0% "does not exist" while the content was
 * sitting right there. A POPULATED sibling wins; an empty or missing one falls
 * back to the H2 body, so a half-made file can never hide real content.
 * Consolidating into TELOS.md is still the correct direction — this only stops
 * the scan from misreporting an install that hasn't.
 * public PR #1587, @asdf8675309
 */
function extractSectionBody(target: RegistryTarget, sections: Map<string, string>): string | null {
  if (!target.path.startsWith(TELOS_SECTION_PREFIX)) return null;
  const slug = sectionSlug(target.name);
  const h2Body = sections.get(slug) ?? null;

  const legacyPath = legacyTelosFilePath(slug, TELOS_PATH);
  if (legacyPath) {
    try {
      const raw = readTextLf(legacyPath);
      // Strip frontmatter so a file carrying only `---\nlast_updated: ...\n---`
      // reads as empty rather than as content.
      const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
      if (body.replace(/^#.*$/gm, "").trim().length > 0) return body;
    } catch {
      // Unreadable sibling — fall through to the H2 body.
    }
  }

  return h2Body;
}

function freshnessForSection(target: RegistryTarget): SectionFreshness | null {
  if (!target.path.startsWith(TELOS_SECTION_PREFIX)) return null;
  return freshnessBySlug.get(sectionSlug(target.name)) ?? null;
}

export function scoreFile(target: RegistryTarget): Target {
  const { json_required: _schema, ...shown } = target; // a RegExp prints as {} in JSON output
  const result: Target = {
    ...shown,
    content_length: 0,
    tbd_count: 0,
    seed_markers: 0,
    empty_sections: 0,
    required_fields_missing: [],
    completeness_score: 0,
    priority: 0,
    review_mode: false,
    age_days: null,
    threshold_days: 0,
    stale: false,
    why_incomplete: [],
  };

  if (!existsSync(target.path)) {
    result.why_incomplete.push("file does not exist");
    result.completeness_score = 0;
    result.priority = PHASE_BOOST[target.phase] + target.leverage * 2 + 100;
    return result;
  }

  const content = readTextLf(target.path);
  result.content_length = content.length;

  // A JSON config is complete when it parses to an object and every required key
  // holds a valid value; Markdown placeholder and section heuristics mean nothing there.
  if (target.path.endsWith(".json")) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(content); } catch { /* reported below */ }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      result.why_incomplete.push("not a JSON object");
      result.completeness_score = 0;
    } else {
      const required = Object.entries(target.json_required ?? {});
      for (const [key, re] of required) {
        const v = (parsed as Record<string, unknown>)[key];
        if (typeof v !== "string" || !re.test(v)) result.required_fields_missing.push(key);
      }
      result.completeness_score = required.length === 0 ? 100 : Math.round(100 * (required.length - result.required_fields_missing.length) / required.length);
      if (result.required_fields_missing.length > 0) result.why_incomplete.push(`missing or invalid: ${result.required_fields_missing.join(", ")}`);
    }
    result.priority = Math.round(PHASE_BOOST[target.phase] + target.leverage * 2 + (100 - result.completeness_score));
    result.review_mode = result.completeness_score >= 80 && result.required_fields_missing.length === 0;
    if (result.review_mode && result.why_incomplete.length === 0) result.why_incomplete.push("already substantive — review for updates/refinements");
    return result;
  }

  for (const pattern of PLACEHOLDER_PATTERNS) {
    const matches = content.match(pattern);
    if (!matches) continue;
    if (pattern.source.includes("TBD")) result.tbd_count += matches.length;
    else result.seed_markers += matches.length;
  }

  // Empty sections: a heading followed by whitespace or placeholder
  const sectionMatches = content.matchAll(SECTION_BODY_RE);
  for (const m of sectionMatches) {
    if (substantiveMarkdown(m[1]).length < 20) result.empty_sections += 1;
  }

  // Completeness heuristic: weight content length vs. placeholders
  const placeholderPenalty = result.tbd_count * 40 + result.seed_markers * 20 + result.empty_sections * 30;
  const contentBonus = Math.min(content.length / 10, 500);
  result.completeness_score = /\.md$/i.test(target.path)
    ? markdownCompleteness(content, placeholderPenalty)
    : Math.max(0, Math.min(100, 100 - placeholderPenalty / 10 + contentBonus / 50));
  if (result.completeness_score === 0 && !/[\p{L}\p{N}]/u.test(substantiveMarkdown(content))) result.why_incomplete.push("no substantive content");

  // A file still carrying the shipped template's frontmatter is not the
  // principal's content, however much example text it holds: it is filled,
  // never reviewed. public issues #2155 and #2157, @tzioup
  if (hasTemplateProvenance(content)) {
    result.completeness_score = Math.min(result.completeness_score, TEMPLATE_SCORE_CEILING);
    result.why_incomplete.push("still the shipped template (provenance: template)");
  }

  // Priority: phase (dominant) + leverage + incompleteness. Phase 1 always beats Phase 2.
  const incompleteness = 100 - result.completeness_score;
  result.priority = Math.round(PHASE_BOOST[target.phase] + target.leverage * 2 + incompleteness);

  // Review mode vs. fill mode: ≥80% complete means we're reviewing, not filling.
  // Review prompts should be "here's what's there, anything to update/refine/add?"
  // Fill prompts should be "this is empty, let's populate it."
  result.review_mode = result.completeness_score >= 80;

  if (result.tbd_count > 0) result.why_incomplete.push(`${result.tbd_count} TBD markers`);
  if (result.seed_markers > 0) result.why_incomplete.push(`${result.seed_markers} "seed during interview" markers`);
  if (result.empty_sections > 0) result.why_incomplete.push(`${result.empty_sections} empty/sparse sections`);
  if (content.length < 500 && target.category !== "foundational") result.why_incomplete.push("sparse content");
  if (result.review_mode && result.why_incomplete.length === 0) result.why_incomplete.push("already substantive — review for updates/refinements");

  return result;
}

function scoreSection(target: RegistryTarget, sectionBody: string, sectionFreshness: SectionFreshness | null): Target {
  const result: Target = {
    ...target,
    content_length: sectionBody.length,
    tbd_count: 0,
    seed_markers: 0,
    empty_sections: 0,
    required_fields_missing: [],
    completeness_score: 0,
    priority: 0,
    review_mode: false,
    age_days: sectionFreshness?.ageDays ?? null,
    threshold_days: sectionFreshness?.thresholdDays ?? 0,
    stale: sectionFreshness?.stale ?? false,
    why_incomplete: [],
  };

  for (const pattern of PLACEHOLDER_PATTERNS) {
    const matches = sectionBody.match(pattern);
    if (!matches) continue;
    if (pattern.source.includes("TBD")) result.tbd_count += matches.length;
    else result.seed_markers += matches.length;
  }

  // Empty sections: a heading followed by whitespace or placeholder
  const sectionMatches = sectionBody.matchAll(SUBSECTION_BODY_RE);
  for (const m of sectionMatches) {
    if (substantiveMarkdown(m[1]).length < 20) result.empty_sections += 1;
  }

  const substantiveSection = substantiveMarkdown(sectionBody);
  if (substantiveSection.length < 20) result.empty_sections += 1;

  // Completeness heuristic: weight content length vs. placeholders
  const placeholderPenalty = result.tbd_count * 40 + result.seed_markers * 20 + result.empty_sections * 30;
  result.completeness_score = markdownCompleteness(substantiveSection, placeholderPenalty);

  // Priority: phase (dominant) + leverage + incompleteness. Phase 1 always beats Phase 2.
  const incompleteness = 100 - result.completeness_score;
  // Stale sections get a large bump so overdue reviews naturally rise to the top.
  result.priority = Math.round(PHASE_BOOST[target.phase] + target.leverage * 2 + incompleteness + (result.stale ? 200 : 0));

  // Review mode vs. fill mode: ≥80% complete means we're reviewing, not filling.
  // Review prompts should be "here's what's there, anything to update/refine/add?"
  // Fill prompts should be "this is empty, let's populate it."
  result.review_mode = result.completeness_score >= 80;

  if (result.tbd_count > 0) result.why_incomplete.push(`${result.tbd_count} TBD markers`);
  if (result.seed_markers > 0) result.why_incomplete.push(`${result.seed_markers} "seed during interview" markers`);
  if (result.empty_sections > 0) result.why_incomplete.push(`${result.empty_sections} empty/sparse sections`);
  if (sectionBody.length < 500 && target.category !== "foundational") result.why_incomplete.push("sparse content");
  if (result.review_mode && result.why_incomplete.length === 0) result.why_incomplete.push("already substantive — review for updates/refinements");

  return result;
}

function scoreTarget(target: RegistryTarget): Target {
  const sectionBody = extractSectionBody(target, TELOS_SECTIONS);
  if (target.path.startsWith(TELOS_SECTION_PREFIX)) {
    if (sectionBody === null) {
      const sectionFreshness = freshnessForSection(target);
      const result: Target = {
        ...target,
        content_length: 0,
        tbd_count: 0,
        seed_markers: 0,
        empty_sections: 0,
        required_fields_missing: [],
        completeness_score: 0,
        priority: 0,
        review_mode: false,
        age_days: sectionFreshness?.ageDays ?? null,
        threshold_days: sectionFreshness?.thresholdDays ?? 0,
        stale: sectionFreshness?.stale ?? false,
        why_incomplete: ["section does not exist"],
      };
      const incompleteness = 100 - result.completeness_score;
      // Stale sections get a large bump so overdue reviews naturally rise to the top.
      result.priority = Math.round(PHASE_BOOST[target.phase] + target.leverage * 2 + incompleteness + (result.stale ? 200 : 0));
      return result;
    }
    return scoreSection(target, sectionBody, freshnessForSection(target));
  }
  return scoreFile(target);
}

// ─── State-file targets (CURRENT_STATE / IDEAL_STATE dimension files) ─────
//
// The dimension files join the interview via the state freshness registry
// (TelosFreshness.readStateFreshness) and get grounded in observed data from
// the StateEvidence cache. The core rule (skills/Interview/SKILL.md):
// a stale claim file whose domain has FRESH evidence is the most important
// thing in its phase — the interview should open by confronting the claim
// with the data, not by asking cold questions.

const STATE_DOMAIN: Record<string, string> = {
  current_state_health: "health",
  current_state_activity: "activity",
  current_state_consumption: "activity",
  current_state_financial: "money",
  current_state_money: "money", // shipped template name (public issue #2202, @bak3r)
  current_state_snapshot: "health",
  ideal_state_health: "health",
  ideal_state_money: "money",
};

const EVIDENCE_CACHE_PATH = join(USER_DIR, "CACHE", "state-evidence.json");
const EVIDENCE_STALE_BOOST = 400; // beats every same-phase, non-evidence target

type EvidenceCache = {
  generated_at?: string;
  domains?: Record<string, { sources?: Array<{ id?: string; status?: string; last_observation?: string }> }>;
};

function readEvidenceCache(): EvidenceCache | null {
  try {
    return JSON.parse(readFileSync(EVIDENCE_CACHE_PATH, "utf-8")) as EvidenceCache;
  } catch {
    return null;
  }
}

/** Newest live/stale observation date for a domain, or null. */
function newestObservation(cache: EvidenceCache | null, domain: string): { date: Date | null; live: boolean } {
  const sources = cache?.domains?.[domain]?.sources ?? [];
  let newest: Date | null = null;
  let live = false;
  for (const s of sources) {
    if (s.status === "dead" || !s.last_observation) continue;
    const d = new Date(s.last_observation);
    if (isNaN(d.getTime())) continue;
    if (!newest || d > newest) newest = d;
    if (s.status === "live") live = true;
  }
  return { date: newest, live };
}

/**
 * Oldest observation in the 30d window, from the domain's own metrics — the
 * SAME number InterviewDue uses for never-reviewed skew, so the scan and the
 * verdict use a consistent review age.
 */
function oldestObservation30(cache: EvidenceCache | null, domain: string): Date | null {
  const m = (cache?.domains?.[domain] as { metrics?: Record<string, unknown> } | undefined)?.metrics;
  const raw = m?.oldest_observation_30d;
  if (typeof raw !== "string") return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00` : raw);
  return isNaN(d.getTime()) ? null : d;
}

function stateTargets(): Target[] {
  const evidence = readEvidenceCache();
  const now = new Date();
  const state = readStateFreshness();

  return state.files.map((f) => {
    const isCurrent = f.slug.startsWith("current_state_");
    const dimension = f.slug.replace(/^(current|ideal)_state_/, "");
    const registryTarget: RegistryTarget = {
      path: f.path,
      name: f.slug,
      category: isCurrent ? "current_state" : "ideal_state",
      phase: isCurrent ? 4 : 2,
      leverage: STATE_DOMAIN[f.slug] ? 6 : 4,
      prompts: isCurrent
        ? [`What's actually true in ${dimension} right now?`,
           `Anything in this file that observed data would contradict?`]
        : [`Are the ${dimension} targets still the right targets?`,
           `Given the measured gap, re-affirm or re-baseline?`],
    };

    const result = scoreFile(registryTarget);
    result.age_days = f.effective_reviewed_age_days;
    result.threshold_days = f.effective_threshold_days;
    result.stale = f.stale;
    result.domain = STATE_DOMAIN[f.slug] ?? null;
    result.never_reviewed = f.effective_reviewed === null;
    result.evidence_days_since_review = null;
    result.evidence_live = false;

    if (result.domain) {
      const obs = newestObservation(evidence, result.domain);
      result.evidence_live = obs.live;
      if (obs.date) {
        const oldest30 = oldestObservation30(evidence, result.domain);
        result.evidence_days_since_review = f.effective_reviewed
          ? Math.max(0, daysBetween(f.effective_reviewed, obs.date))
          : oldest30
            ? Math.max(0, daysBetween(oldest30, now))
            : null;
      }
    }

    // Rebuild priority with the freshness + evidence signal.
    const incompleteness = 100 - result.completeness_score;
    const staleBump = result.stale ? 200 : 0;
    const evidenceBump = result.stale && result.evidence_live ? EVIDENCE_STALE_BOOST : 0;
    result.priority = Math.round(PHASE_BOOST[registryTarget.phase] + registryTarget.leverage * 2 + incompleteness + staleBump + evidenceBump);

    if (result.stale) {
      result.why_incomplete.push(
        result.never_reviewed ? "never principal-reviewed" : `review overdue (${result.age_days}d/${result.threshold_days}d)`
      );
    }
    if (result.evidence_live && result.evidence_days_since_review !== null && result.evidence_days_since_review > 0) {
      result.why_incomplete.push(`${result.evidence_days_since_review}d of unexamined ${result.domain} evidence`);
    }
    return result;
  });
}

const PHASE_LABELS: Record<Phase, string> = {
  0: "PHASE 0 — Setup (DA / Principal / voice / credentials / projects / work repo)",
  1: "PHASE 1 — Foundational TELOS (the core — review first)",
  2: "PHASE 2 — Ideal State",
  3: "PHASE 3 — Preference sections",
  4: "PHASE 4 — Current state + identity",
  9: "PHASE 9 — Deferred",
};

// ─── Output formatters ───

function formatHuman(targets: Target[]): string {
  const overall = Math.round(targets.reduce((s, t) => s + t.completeness_score, 0) / targets.length);

  const lines: string[] = [];
  lines.push(`═══ LifeOS Interview Gap Report ═══`);
  lines.push(``);
  lines.push(`Overall: ${overall}% complete across ${targets.length} interview targets`);

  // Per-phase averages
  const phases: Phase[] = [0, 1, 2, 3, 4, 9]; // public issue #2155, @tzioup
  const phaseStats = phases.map((p) => {
    const t = targets.filter((x) => x.phase === p);
    const avg = t.length ? Math.round(t.reduce((s, x) => s + x.completeness_score, 0) / t.length) : 0;
    return { phase: p, count: t.length, avg };
  });
  lines.push(
    `Phases: ` +
      phaseStats
        .filter((p) => p.count > 0)
        .map((p) => `P${p.phase}=${p.avg}%`)
        .join("  ·  ")
  );
  lines.push(``);

  // Render each phase as its own block
  for (const phase of phases) {
    const items = targets.filter((t) => t.phase === phase);
    if (items.length === 0) continue;
    lines.push(`── ${PHASE_LABELS[phase]} ──`);
    for (const t of items) {
      const mode = t.review_mode ? "review" : "fill  ";
      const marker = t.stale ? "⚠" : t.completeness_score === 100 ? "✓" : t.completeness_score >= 80 ? "·" : "○";
      const base = `  ${marker} ${mode}  ${t.name.padEnd(48)}  ${t.completeness_score.toFixed(0).padStart(3)}%  (lev ${String(t.leverage).padStart(2)})`;
      if (t.threshold_days > 0) {
        const age = t.age_days === null ? "—" : `${t.age_days}d`;
        const stale = t.stale ? "STALE " : "";
        lines.push(`${base}  ${stale}${`${age}/${t.threshold_days}d`.padEnd(13)}  — ${t.why_incomplete.join(", ") || "—"}`);
      } else {
        lines.push(`${base}  — ${t.why_incomplete.join(", ") || "—"}`);
      }
    }
    lines.push(``);
  }

  // Suggested next — skip Phase 9 (deferred)
  const next = targets.find((t) => t.phase !== 9);
  if (next) {
    const modeLabel = next.review_mode ? "REVIEW" : "FILL";
    lines.push(`── Suggested next (${modeLabel}): ${next.name} ──`);
    next.prompts.slice(0, 3).forEach((p, i) => lines.push(`  ${i + 1}. ${p}`));
    lines.push(``);
    lines.push(`Run /interview to start the conversational pass.`);
  } else {
    lines.push(`✅ Everything in scope is either done or deferred.`);
  }

  return lines.join("\n");
}

function formatJson(targets: Target[]): string {
  const overall = Math.round(targets.reduce((s, t) => s + t.completeness_score, 0) / targets.length);
  return JSON.stringify({ overall_complete: overall, count: targets.length, targets }, null, 2);
}

function formatNext(targets: Target[]): string {
  // Pick the highest-priority non-deferred target
  const t = targets.find((x) => x.phase !== 9);
  if (!t) return "✅ Nothing in scope. Check --phase 9 for deferred items.";
  const lines: string[] = [];
  const modeLabel = t.review_mode ? "REVIEW mode — read file, ask what to update/refine/add" : "FILL mode — walk through prompts to populate";
  lines.push(`📋 ${t.name}  —  ${t.completeness_score.toFixed(0)}% complete  ·  ${PHASE_LABELS[t.phase]}`);
  lines.push(`File: ${t.path}`);
  lines.push(`Leverage: ${t.leverage}/10  ·  Priority: ${t.priority}  ·  ${modeLabel}`);
  lines.push(`Why incomplete: ${t.why_incomplete.join(", ") || "—"}`);
  lines.push(``);
  if (t.review_mode) {
    lines.push(`Review approach (${DA_NAME} reads file first, then asks):`);
    lines.push(`  - "Here's what you've got in ${t.name}. Anything outdated? Sharpen / refine?"`);
    lines.push(`  - "Any recent thinking that should be captured here?"`);
    lines.push(`  - "Anything missing from a category that should exist?"`);
  } else {
    lines.push(`Questions for ${DA_NAME} to ask:`);
    t.prompts.forEach((p, i) => lines.push(`  ${i + 1}. ${p}`));
  }
  return lines.join("\n");
}

// ─── Main ───

function main(): void {
  const args = process.argv.slice(2);
  const includeDeferred = args.includes("--include-deferred");
  const phaseIdx = args.indexOf("--phase");
  const phaseFilter = phaseIdx !== -1 ? Number(args[phaseIdx + 1]) : null;

  if (args.includes("--file")) {
    const idx = args.indexOf("--file");
    const match = REGISTRY.find((t) => t.path === args[idx + 1] || t.name === args[idx + 1]);
    if (!match) {
      console.error(`Not found: ${args[idx + 1]}`);
      process.exit(1);
    }
    const scored = scoreTarget(match);
    console.log(JSON.stringify(scored, null, 2));
    return;
  }

  if (args.includes("--defer") || args.includes("--undefer")) {
    const verb = args.includes("--defer") ? "--defer" : "--undefer";
    const names = args.slice(args.indexOf(verb) + 1).filter((a) => !a.startsWith("--"));
    const result = verb === "--defer" ? deferTargets(names) : undeferTargets(names);
    console.log(JSON.stringify(result));
    if (result.refused.length) process.exitCode = 1;
    return;
  }

  let scored = applyDeferred([...REGISTRY.map(scoreTarget), ...stateTargets()], deferredTargets());
  // A disabled work system is out of scope: not in the Phase 0 percentage, never "Suggested next" (public issue #2844, @cr8or1).
  if (!workModuleEnabled()) scored = scored.filter((t) => t.name !== "WORK/work_repo");

  // Filter: by default skip phase 9 (deferred). --include-deferred to include.
  // --phase N filters to a single phase.
  if (phaseFilter !== null) {
    scored = scored.filter((t) => t.phase === phaseFilter);
  } else if (!includeDeferred) {
    scored = scored.filter((t) => t.phase !== 9);
  }

  // Sort: phase ascending (1 before 2), then priority descending within phase.
  scored.sort((a, b) => {
    if (a.phase !== b.phase) return a.phase - b.phase;
    return b.priority - a.priority;
  });

  if (args.includes("--json")) {
    console.log(formatJson(scored));
  } else if (args.includes("--next")) {
    console.log(formatNext(scored));
  } else {
    console.log(formatHuman(scored));
  }
}

if (import.meta.main) main();
