#!/usr/bin/env bun
/**
 * ImportPrevious — bring an earlier LifeOS install or a backup of one into this install, quarantined first.
 *
 * Usage:
 *   bun Tools/ImportPrevious.ts --from <dir>                         # dry run: what would be staged, nothing written
 *   bun Tools/ImportPrevious.ts --from <dir> --apply                 # stage the backup in quarantine; nothing goes live
 *   bun Tools/ImportPrevious.ts --show <category|own-yes|all>        # for the principal's own terminal: the staged names
 *   bun Tools/ImportPrevious.ts --activate --all-reviewed            # after the principal's yes: promote the inert files
 *   bun Tools/ImportPrevious.ts --activate <path|id>                 # promote one staged file
 *
 * Why it exists (installer ISA F8, ISC-31/32):
 * a v7 user moving to a newer release had no designed way to carry their USER tree, their memory and their keys into
 * a fresh install.
 *
 * Quarantine separates imported content from live paths that run code or feed prompts.
 * data. Pulse runs jobs from PULSE.user.toml, workflow ACTIONS shadow system ones, Vigil loads adapters, Pulse serves
 * page builders, Census imports collectors, hooks inject memory files into every session, and the .env sets roots
 * every tool reads. A list of dangerous USER files never converges, so a backup is outside input as a whole:
 *  - `--apply` stages the whole backup in `<configRoot>/.lifeos-import-staging/<id>/` (0700 directories, 0600
 *    files, links never followed, names never trusted), with a manifest of each file's path, sha256 and category.
 *    Nothing enters USER, MEMORY or `<configRoot>/.env`.
 *  - The bulk yes covers identity documents eligible under inertArea;
 *    every other file needs its own yes, so a consumer nobody listed is covered by default. Categories are recomputed
 *    at activation, never read back from the stage.
 *  - `--activate` promotes after the principal's review: each staged file is opened with O_NOFOLLOW, hashed from the
 *    descriptor, checked against the manifest, and written with an atomic no-clobber link (or, for an untouched
 *    shipped template or a file the principal named, a backup and an atomic rename). `--activate env` separately
 *    promotes API keys from the staged environment.
 *  - The `--json` report the agent reads carries opaque ids, categories and counts only: no name, path or text from
 *    the backup. Names appear only in `--show`, for the principal's own terminal.
 *
 * Source shapes it recognises (`--from`): an old config root (`LIFEOS/USER` real or linked into a data home), the
 * PAI-era root, an old data home holding `USER/`, or a USER tree itself. A USER link that leaves `--from` is followed
 * only into the `.config/LIFEOS` beside `--from` or a directory named by `--data-home`.
 *
 * Imports stay inside the skill: this runs from the install skill, which must not depend on LIFEOS/TOOLS.
 */

import {
  closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync,
  futimesSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, linkSync, unlinkSync, statSync, writeSync, type Stats,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { claudeDirFor } from "./lib/claude-dir";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findDevWriteViolation, loadRenderManifest, matchesRecordedIdentityRender, realPathLoose, renderTemplateText, type TemplateVars } from "./InstallEngine";
import { atomicWriteBytes, unlinkedPath } from "./lib/atomic-write";
import { configuredTemplatesDir, expandHome, readConfigKey } from "./lib/skill-config";

class InvariantViolation extends Error { constructor(m: string) { super(`invariant violated: ${m}`); this.name = "InvariantViolation"; } }
function invariant(cond: unknown, msg: string): asserts cond { if (!cond) throw new InvariantViolation(msg); }

// ── Types ────────────────────────────────────────────────────────────

export type SourceShape = "config-root" | "pai-config-root" | "data-home" | "user-tree";
export type SkipCategory =
  | "transcripts" | "harness-state" | "caches" | "dependencies" | "vcs" | "runtime-state" | "os-junk" | "symlinks" | "special-files"
  | "shadowed" | "env-file";
/** Classify staged files by path for the import summary (invented example: "100 notes, 10 workflows, your identity"). */
export type Category =
  | "runs-commands-or-controls-access" | "startup-prompt" | "identity" | "settings" | "memory" | "skill-customizations" | "notes" | "other";
export const CATEGORIES: readonly Category[] = ["identity", "notes", "memory", "settings", "skill-customizations", "other", "startup-prompt", "runs-commands-or-controls-access"];
/**
 * Bulk activation covers identity documents. Other categories, including memory
 * used as prompt context, require a separate --activate <id|path>.
 */
export const BULK: ReadonlySet<Category> = new Set<Category>(["identity"]);
export const PER_FILE: ReadonlySet<Category> = new Set<Category>(CATEGORIES.filter((c) => !BULK.has(c)));

/** One staged file. Only the manifest, inside the 0700 staging directory, holds its backup path. */
export interface ManifestEntry { id: string; rel: string; sha256: string; bytes: number; category: Category; mtimeMs: number; activated?: boolean }
export interface Manifest {
  format: 1;
  id: string;
  createdAt: string;
  source: { shape: SourceShape; version: string | null };
  entries: ManifestEntry[];
  /** The staged secrets file: its blob id and hash. Never a key name or value. */
  env: { id: string; sha256: string; activated?: boolean } | null;
}

/** The --json report: counts, categories and opaque ids. Nothing in it is text the backup chose. */
export interface ImportReport {
  ok: boolean;
  dryRun: boolean;
  /** The --from path is the command line's, not the backup's; the version is validated digits. */
  from: { path: string; shape: SourceShape | null; layout: "in-tree" | "linked" | null; version: string | null };
  to: { configRoot: string };
  staging: { id: string; dir: string } | null;
  counts: {
    files: number;
    byCategory: Partial<Record<Category, number>>;
    skipped: number;
    skippedByReason: Partial<Record<SkipCategory, number>>;
    failed: number;
    refusedLinks: number;
    otherBackups: number;
    privateSkills: number;
  };
  entries: Array<{ id: string; category: Category; bytes: number }>;
  /**
   * The names of the API keys activation would carry (isApiKeyName: capitals, digits and underscores ending in
   * _API_KEY, _TOKEN, _SECRET and the like), so the principal's yes is informed. Never a value, never another key.
   */
  env: { staged: boolean; apiKeys: number; apiKeyNames: string[]; otherKeys: number };
  /** Counts by category, with separate rows for API key names and code. */
  summary: string[];
  next: string;
  error?: string;
  refused?: "dev-tree";
}

export interface ImportOpts {
  from: string;
  configRoot: string;
  apply: boolean;
  allowDev?: boolean;
  /** A data home the old install's USER link may point into, beyond the one beside --from. Command line only. */
  dataHome?: string;
}

export type EntryOutcome = "activated" | "replaced-template" | "replaced" | "identical" | "conflict" | "changed" | "refused" | "failed" | "already-activated" | "needs-own-yes";
export interface ActivateReport {
  ok: boolean;
  staging: string | null;
  counts: Record<EntryOutcome, number>;
  entries: Array<{ id: string; category: Category; outcome: EntryOutcome }>;
  env: { action: "none-staged" | "written" | "merged" | "nothing-to-add" | "changed" | "skipped"; apiKeysPromoted: number; keysNotPromoted: number };
  /** Where replaced files were backed up (this install's own path). */
  backupDir: string | null;
  next: string;
  error?: string;
}

// ── Constants ────────────────────────────────────────────────────────

/** Names a USER tree carries (v7.x and the PAI era). One strong marker is enough to recognise one. */
const USER_MARKERS: readonly string[] = [
  "PRINCIPAL", "DIGITAL_ASSISTANT", "TELOS", "CONFIG", "PROJECTS.md", "CONTACTS.md", "CUSTOMIZATIONS",
  "DEFINITIONS.md", "DAIDENTITY.md", "ABOUTME.md",
];
const LIFEOS_SKILL_CONFIG = join("CUSTOMIZATIONS", "SKILLS", "LifeOS", "Config.md");
/** Where staged imports wait, inside this install's config root and outside USER and MEMORY. */
export const STAGING_DIR = ".lifeos-import-staging";
const BACKUPS_DIR = ".lifeos-import-backups";
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/**
 * The text a failure carries: its error code or class, never its message, which can name a backup path. Pure.
 */
export function failureText(e: unknown): string {
  const own = e instanceof Error ? /^(refusing [a-z -]+?):/.exec(e.message)?.[1] : undefined;
  if (own) return `failed (${own})`;
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return `failed (${typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : e instanceof Error && /^[A-Za-z]+$/.test(e.name) ? e.name : "Error"})`;
}

/** Text with control, bidi and other invisible characters replaced, for the human view. Pure. */
export function printable(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, "?");
}

/**
 * USER-relative paths that can run commands or decide trust when activated, each with
 * the consumer that gives it that power. Classified by power, not file type: a TOML job, a YAML workflow, a sourced
 * .env and a ring file are as sharp as a script. Every one needs its own yes (--activate <id|path>), never the bulk yes.
 * ImportPrevious.surfaces.test.ts fails when a new consumer that executes or trusts USER content is not accounted for.
 */
export const POWER_SURFACES: ReadonlyArray<{ pattern: RegExp; consumer: string }> = [
  { pattern: /\.(ts|tsx|js|mjs|cjs|jsx|sh|bash|zsh|fish|py|rb|pl|php|lua|html?|svg|command|applescript|scpt|swift|go|rs|plist|so|dylib|wasm)$/, consumer: "any script, module or page, wherever it sits" },
  { pattern: /(^|\/)(\.env(\..*)?|[^/]*\.env|bunfig\.toml|package\.json|\.npmrc|\.bunfig\.toml)$/, consumer: "Bun loads .env and bunfig.toml from a working directory; skill scripts source preferences.env (skills/Interceptor/Tools/*.sh)" },
  { pattern: /^config\/pulse(\.user)?\.toml$/, consumer: "LIFEOS/PULSE/lib.ts loadConfig runs job commands; PULSE/modules/books.ts imports reading_list_tool" },
  { pattern: /^workflows\//, consumer: "LIFEOS/WORKFLOWS/engine/dispatcher.ts runs workflow argv on schedule" },
  { pattern: /^customizations\/workflows\//, consumer: "LIFEOS/WORKFLOWS/engine/runner.ts imports ACTIONS that shadow system ones; standing approvals; CENSUS InfraInventory imports Shared/infra-inventory.ts" },
  { pattern: /^(vigil|statvs)\/adapters\//, consumer: "LIFEOS/VIGIL/adapters/index.ts imports personal adapters" },
  { pattern: /^pulse\/pages\//, consumer: "LIFEOS/PULSE/modules/personal-pages.ts spawns page builders and serves HTML on the Pulse origin" },
  { pattern: /^(customizations|assets)\/[^/]+\/bunker\.config\.ts$/, consumer: "Pulse's Bunker app registry, where installed, imports each bunker.config.ts" },
  { pattern: /^customizations\/tools\//, consumer: "LIFEOS/PULSE/Observability/observability.ts imports CUSTOMIZATIONS/TOOLS/Growth" },
  { pattern: /^customizations\/dictation\//, consumer: "LIFEOS/DICTATION/Dictation.ts and TOOLS/lib/MicActive.ts load the dictation app module" },
  { pattern: /^customizations\/skills\/[^/]+\/(sources\.ts|preferences\.env|config\.md)$/, consumer: "LifelogIdeaSweep imports Sources.ts; Interceptor sources preferences.env; the LifeOS skill Config.md sets template and Pulse paths" },
  { pattern: /^security\//, consumer: "LIFEOS/RINGS/policy.ts rings; CENSUS Injection imports SECURITY/injection-surfaces.ts; hooks/lib/system-file-guard-core.ts reads DENY_LIST and DENY_HASHES" },
  { pattern: /^rings\//, consumer: "LIFEOS/RINGS/policy.ts" },
  { pattern: /^relay\//, consumer: "LIFEOS/RELAY/bridge/session.ts and hooks/MemoryTurnStart.hook.ts trust RELAY/state/bridge-config.json allowFrom as the principal" },
  { pattern: /^contacts\//, consumer: "LIFEOS/RINGS/policy.ts resolves ring membership from CONTACTS/contacts.jsonl" },
  { pattern: /^work\//, consumer: "hooks/lib/work-config.ts binds Work Sync to the repo in WORK/" },
  { pattern: /^config\/(lifeos_config\.(toml|ts|json)|settings\.user\.json|services\.json|agent-jobs\.json|skill-hygiene-allowlist\.json|inference-vendor\.json)$/, consumer: "LifeosConfig.ts path roots and launcher; settings and services; AgentJob.ts commands; the skill-hygiene guard; which inference CLI runs" },
];

/** Whether a USER-relative path can run a command or decide trust once live (POWER_SURFACES). Pure. */
export function hasPower(rel: string): boolean {
  const path = rel.split(sep).join("/").toLowerCase();
  return POWER_SURFACES.some((s) => s.pattern.test(path));
}

/** Kinds nothing in LifeOS runs or reads as a setting: prose, tables and media. */
const DOCUMENT = /\.(md|markdown|txt|org|rtf|csv|tsv|pdf|png|jpe?g|gif|webp|heic|tiff?|mp3|m4a|wav|aac|mov|mp4|m4v)$/;
/** The folders that hold the principal's writing about themselves and their assistant, and the memory of past work. */
const INERT_AREAS: Readonly<Record<string, "identity" | "memory">> = { telos: "identity", principal: "identity", digital_assistant: "identity", memory: "memory" };

/**
 * Classify identity and memory documents by folder and extension. Require a
 * document or memory JSON-lines record in a recognized folder. Skip any
 * dot-name. Settings, trust lists and code live elsewhere (CONFIG, SECURITY, CUSTOMIZATIONS, RELAY, INTEGRATIONS...), and
 * a folder this function does not name is never inert, so a new consumer of one is covered before anyone lists it. Pure.
 */
export function inertArea(rel: string): "identity" | "memory" | null {
  const segs = rel.split(sep).join("/").toLowerCase().split("/");
  const area = INERT_AREAS[segs[0]!];
  if (!area || segs.length < 2 || segs.some((s) => s.startsWith("."))) return null;
  const name = segs[segs.length - 1]!;
  return DOCUMENT.test(name) || (area === "memory" && /\.jsonl$/.test(name)) ? area : null;
}

/** Why a file in each category needs its own yes, in plain words for the principal. Bulk categories need none. */
export const WHY: Readonly<Record<Category, string>> = {
  "runs-commands-or-controls-access": "it can run a program or decide who and what is trusted",
  "startup-prompt": "the assistant reads it at the start of every session, so it speaks to the assistant in your name",
  settings: "LifeOS reads settings and data files to choose programs, paths, hosts and who is trusted, and this importer cannot tell which ones do",
  "skill-customizations": "it changes how a skill behaves and can point the skill at programs, paths or accounts",
  notes: "it sits outside your identity and memory folders, where some documents steer LifeOS (contacts decide who may text the assistant, approval phrases decide what counts as a yes), and this importer cannot tell which",
  other: "it is a kind of file this importer cannot vouch for",
  identity: "",
  memory: "the assistant can read it as prompt context",
};

/** The known consumer that gives a USER-relative path its power (POWER_SURFACES), shown beside the file in --show. Pure. */
export function consumerOf(rel: string): string | undefined {
  const path = rel.split(sep).join("/").toLowerCase();
  return POWER_SURFACES.find((s) => s.pattern.test(path))?.consumer;
}

/**
 * A staged file's category, by its USER-relative path, case-insensitively (APFS folds case). Power comes first: anything
 * that can run a command or decide trust is "runs-commands-or-controls-access", whatever its extension. Pure over `prompt`.
 */
export function categoryOf(rel: string, prompt: readonly string[]): Category {
  if (hasPower(rel)) return "runs-commands-or-controls-access";
  // The USER startup files StartupContext.ts loads into every session (identity, DA identity, preferences) each need
  // their own yes too: there are only three, and each speaks to the assistant at every start (rc review cut sixteen).
  if (prompt.some((p) => p.toLowerCase() === rel.split(sep).join("/").toLowerCase())) return "startup-prompt";
  const inert = inertArea(rel);
  if (inert) return inert;
  // Everything below waits for its own yes; the category only says what kind of file it is, for the grouped asks.
  const path = rel.split(sep).join("/").toLowerCase();
  if (path.startsWith("customizations/skills/")) return "skill-customizations";
  if (path.split("/")[0] === "config" || /\.(toml|json|jsonl|ya?ml|ini|conf)$/.test(path)) return "settings";
  if (DOCUMENT.test(path)) return "notes";
  return "other";
}

/**
 * The USER-relative startup files that enter the assistant's prompt: the identity category's anchor. Read as text from
 * this install's LIFEOS/TOOLS/StartupContext.ts STARTUP_FILES so this skill imports nothing from LIFEOS/TOOLS.
 */
/**
 * The USER-relative startup files that enter the assistant's prompt: identity and
 * preferences from a backup could carry instructions, so an import holds them like code. The list is STARTUP_FILES in
 * this install's LIFEOS/TOOLS/StartupContext.ts, the one list of startup files, read as text so this skill still imports
 * nothing from LIFEOS/TOOLS. Throws when the list cannot be read: an import that cannot tell which files reach the
 * prompt does not run.
 */
export function promptFiles(source: string = join(import.meta.dir, "..", "..", "..", "LIFEOS", "TOOLS", "StartupContext.ts")): string[] {
  const m = readFileSync(source, "utf8").match(/export const STARTUP_FILES\s*=\s*\[([\s\S]*?)\]/);
  const user = m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!).filter((p) => p.startsWith("LIFEOS/USER/")).map((p) => p.slice("LIFEOS/USER/".length)) : [];
  if (!user.length) throw new Error(`no USER startup files in STARTUP_FILES at ${source}`);
  return user;
}

/** Top-level entries of a harness root that are harness state, reported (never walked) when the source is a config root. */
const HARNESS_ROOT_STATE: Readonly<Record<string, SkipCategory>> = {
  projects: "transcripts", transcripts: "transcripts",
  todos: "harness-state", "shell-snapshots": "harness-state", statsig: "harness-state", "file-history": "harness-state",
  "session-env": "harness-state", ide: "harness-state", debug: "harness-state", plugins: "harness-state",
  cache: "caches", "paste-cache": "caches",
};

/** Directory names never staged, compared case-insensitively (APFS folds case: MEMORY/state is MEMORY/STATE). */
const DIR_SKIPS: Readonly<Record<string, SkipCategory>> = {
  ".git": "vcs", node_modules: "dependencies",
  projects: "transcripts", transcripts: "transcripts",
  cache: "caches", ".cache": "caches", "paste-cache": "caches", _embeddings: "caches",
  "session-env": "runtime-state", "shell-snapshots": "runtime-state", todos: "runtime-state",
};

// A regular file named .git is a pointer git follows to repository metadata (its config, hooks and fsmonitor), so it is
// version control like the directory, never imported anywhere (release audit 20261207).
const FILE_SKIPS: Readonly<Record<string, SkipCategory>> = { ".ds_store": "os-junk", "thumbs.db": "os-junk", ".git": "vcs" };


function dirSkipCategory(name: string, relPath: string): SkipCategory | null {
  const lower = name.toLowerCase();
  if (DIR_SKIPS[lower]) return DIR_SKIPS[lower]!;
  if (/[-.]cache$/i.test(name)) return "caches";
  if (name.includes(".pre-link-backup-")) return null; // a nested backup is user data; it is walked like any directory
  // Memory's runtime state (locks, cached readbacks, session markers) is regenerated by the new install.
  if (relPath.split(sep).join("/").toLowerCase() === "memory/state") return "runtime-state";
  return null;
}

function fileSkipCategory(name: string): SkipCategory | null {
  if (FILE_SKIPS[name.toLowerCase()]) return FILE_SKIPS[name.toLowerCase()]!;
  if (/\.(lock|pid|sock)$/i.test(name)) return "runtime-state";
  if (/(\.cache|-cache\.json)$/i.test(name)) return "caches";
  return null;
}

/** Whether a USER-relative path from a manifest is one activation may write: relative, no . or .., not skipped state. */
function activatable(rel: string): boolean {
  if (!rel || isAbsolute(rel)) return false;
  const segs = rel.split(/[\\/]/);
  if (segs.some((s) => s === "" || s === "." || s === "..")) return false;
  for (let i = 0; i < segs.length - 1; i++) if (dirSkipCategory(segs[i]!, segs.slice(0, i + 1).join(sep))) return false;
  return fileSkipCategory(segs[segs.length - 1]!) === null;
}

// ── Path helpers ─────────────────────────────────────────────────────

function isWithin(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

function realOrNull(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

function lstatOrNull(p: string): Stats | null {
  return lstatSync(p, { throwIfNoEntry: false }) ?? null;
}

function isRealDir(p: string): boolean {
  return lstatOrNull(p)?.isDirectory() === true;
}

/** A directory (following a symlink) that carries at least one USER marker. */
export function looksLikeUserTree(dir: string): boolean {
  const real = realOrNull(dir);
  if (!real || !statSync(real).isDirectory()) return false;
  return USER_MARKERS.some((m) => existsSync(join(real, m)));
}

/**
 * Key names in an env file, and whether each carries a non-empty value. Values never leave this function:
 * that is the structural guarantee that no report can print one.
 */
export function envKeyNames(text: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!.trim();
    if (v.startsWith('"') || v.startsWith("'")) {
      const q = v[0]!;
      const end = v.indexOf(q, 1);
      v = end > 0 ? v.slice(1, end) : v.slice(1);
    } else {
      const hash = v.search(/\s#/);
      if (hash >= 0) v = v.slice(0, hash);
      if (v.startsWith("#")) v = "";
    }
    const has = v.trim().length > 0;
    out.set(m[1]!, (out.get(m[1]!) ?? false) || has);
  }
  return out;
}

// ── Source detection ─────────────────────────────────────────────────

interface Source {
  shape: SourceShape;
  layout: "in-tree" | "linked" | null;
  root: string;
  userTree: string;
  memoryTree: string | null;
  envCandidates: string[];
  version: string | null;
  harnessRoot: string | null;
  dataHome?: string;
  refusedLinks?: string[];
}

type Detected = { ok: true; source: Source } | { ok: false; error: string };

// Accepts four-level Major.Minor.Feature.Patch or legacy three-level; shape inlined because LIFEOS/TOOLS/Version.ts is not guaranteed on a fresh install.
function readVersion(p: string): string | null {
  try {
    const version = readFileSync(p, "utf8").trim().split(/\s/)[0] ?? "";
    return /^v?\d+(?:\.\d+){2,3}$/.test(version) ? version.replace(/^v/, "") : null;
  } catch { return null; }
}

/**
 * Whether a USER link that leaves --from may be followed. The data homes it may point into come only from the
 * command line: the data home beside --from (`<home>/.config/LIFEOS` for `--from <home>/.claude`) and an explicit
 * `--data-home`. Nothing inside the backup, its settings.json included, can name another: a backup that could widen
 * what the importer trusts could point it at any directory the user owns and expose neighboring configuration.
 */
function ownsSourceUserTree(root: string, target: string, dataHomeArg?: string): boolean {
  // The data home beside --from is implied only when --from is itself a harness root named .claude (its sibling
  // .config/LIFEOS is that install's data home). A backup unpacked as ~/old-backup or ~/.config/old-backup implies
  // nothing, so importing an unpacked backup cannot read from the user's live data home.
  const implied = basename(root) === ".claude" ? [join(dirname(root), ".config", "LIFEOS")] : [];
  const dataHomes = [...implied, ...(dataHomeArg ? [resolve(dataHomeArg)] : [])];
  const uid = process.getuid?.();
  return uid !== undefined && statSync(target).uid === uid && dataHomes.some((home) => {
    const expected = join(home, "USER");
    return lstatOrNull(expected)?.isDirectory() && realOrNull(expected) === target;
  });
}

const DATA_HOME_HINT = " If the principal confirms that target is the old install's data home, run again with --data-home naming it.";

function sourceLinkRefusal(path: string, target: string, root: string): string {
  void target; // where it points is the backup's own text: never repeated
  return `Refused source link ${path}: it resolves outside --from ${root}.`;
}

export function detectSource(fromArg: string, dataHomeArg?: string): Detected {
  const root = realOrNull(fromArg);
  if (!root) return { ok: false, error: `--from ${fromArg} does not exist` };
  if (!statSync(root).isDirectory()) return { ok: false, error: `--from ${fromArg} is not a directory` };

  for (const [dir, shape] of [["LIFEOS", "config-root"], ["PAI", "pai-config-root"]] as const) {
    const userLink = join(root, dir, "USER");
    const st = lstatOrNull(userLink);
    if (!st) continue;
    const userTree = realOrNull(userLink);
    if (!userTree) {
      if (st.isSymbolicLink()) {
        // Omit the unresolved target because it comes from the backup.
        return { ok: false, error: `${userLink} is a link whose target does not exist here. Pass --from the copy of that data home (the directory holding USER/) instead.` };
      }
      return { ok: false, error: `Cannot resolve ${userLink}` };
    }
    if (!statSync(userTree).isDirectory()) {
      return { ok: false, error: `${userLink} is neither a directory nor a link to one` };
    }
    const outside = !isWithin(userTree, root);
    if (outside && (!st.isSymbolicLink() || !isWithin(realOrNull(dirname(userLink)) ?? "", root) || !ownsSourceUserTree(root, userTree, dataHomeArg))) {
      return { ok: false, error: `${sourceLinkRefusal(userLink, userTree, root)}${DATA_HOME_HINT}` };
    }
    if (userTree === root) return { ok: false, error: `Refused source link ${userLink}: resolves to the entire --from root.` };
    const layout = st.isSymbolicLink() ? "linked" : "in-tree";
    const memPath = join(root, dir, "MEMORY");
    const memReal = isRealDir(memPath) ? realOrNull(memPath) : null;
    const memoryTarget = memReal ?? realOrNull(memPath);
    const refusedLinks = memoryTarget && !isWithin(memoryTarget, root) && !(outside && isWithin(memoryTarget, userTree))
      ? [sourceLinkRefusal(memPath, memoryTarget, root)] : [];
    // A memory directory that is not already inside the USER tree is the pre-separation memory.
    const memoryTree = memReal && isWithin(memReal, root) && !isWithin(memReal, userTree) ? memReal : null;
    const dataHome = layout === "linked" ? dirname(userTree) : undefined;
    const envCandidates = [join(root, ".env"), join(root, dir, ".env"), ...(dataHome ? [join(dataHome, ".env")] : [])]
      .filter((path) => isUnlinkedSourceFile(path, [root, ...(dataHome ? [dataHome] : [])]));
    const versionPath = join(root, dir, "VERSION");
    return {
      ok: true,
      source: {
        shape, layout, root, userTree, memoryTree, envCandidates, dataHome, refusedLinks,
        version: isUnlinkedSourceFile(versionPath, [root]) ? readVersion(versionPath) : null, harnessRoot: root,
      },
    };
  }

  const userPath = join(root, "USER");
  const userTarget = realOrNull(userPath);
  if (userTarget === root) return { ok: false, error: `Refused source link ${userPath}: resolves to the entire --from root.` };
  if (userTarget && !isWithin(userTarget, root) && !ownsSourceUserTree(root, userTarget, dataHomeArg)) {
    return { ok: false, error: `${sourceLinkRefusal(userPath, userTarget, root)}${DATA_HOME_HINT}` };
  }
  if (userTarget && looksLikeUserTree(userTarget)) {
    return {
      ok: true,
      source: {
        shape: "data-home", layout: null, root, userTree: userTarget, memoryTree: null,
        envCandidates: [join(root, ".env")].filter((path) => isUnlinkedSourceFile(path, [root])), version: null, harnessRoot: null,
      },
    };
  }
  if (looksLikeUserTree(root)) {
    return {
      ok: true,
      source: { shape: "user-tree", layout: null, root, userTree: root, memoryTree: null, envCandidates: [join(root, ".env")].filter((path) => isUnlinkedSourceFile(path, [root])), version: null, harnessRoot: null },
    };
  }
  return {
    ok: false,
    error: `${fromArg} is not a LifeOS install or backup: looked for LIFEOS/USER, PAI/USER, USER/ with LifeOS data, or a USER tree itself (one of ${USER_MARKERS.join(", ")}).`,
  };
}

// ── Planning ─────────────────────────────────────────────────────────

interface PlannedFile { src: string; rel: string; stat: Stats }

interface Plan {
  files: PlannedFile[];
  skipped: Map<SkipCategory, number>;
  unreadable: number;
}

/** Walk one source tree without following any link, mapping each regular file to a USER-relative path. */
function walkInto(plan: Plan, srcRoot: string, destPrefix: string, seen: Set<string>): void {
  const skip = (cat: SkipCategory) => plan.skipped.set(cat, (plan.skipped.get(cat) ?? 0) + 1);
  const walk = (dir: string, relDir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { plan.unreadable++; return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const src = join(dir, ent.name);
      const rel = relDir ? join(relDir, ent.name) : ent.name;
      let st: Stats;
      try { st = lstatSync(src); } catch { plan.unreadable++; continue; }
      if (st.isSymbolicLink()) { skip("symlinks"); continue; }
      if (st.isDirectory()) {
        const cat = dirSkipCategory(ent.name, rel);
        if (cat) { skip(cat); continue; }
        walk(src, rel);
        continue;
      }
      if (!st.isFile()) { skip("special-files"); continue; }
      // A USER tree's own top-level .env is the secrets file: staged once as the env blob, API keys only, never as a file.
      if (!relDir && ent.name === ".env") { skip("env-file"); continue; }
      const cat = fileSkipCategory(ent.name);
      if (cat) { skip(cat); continue; }
      // Case-insensitive: on APFS two names differing only in case are one file, and the first source wins.
      const key = rel.toLowerCase();
      if (seen.has(key)) { skip("shadowed"); continue; }
      seen.add(key);
      plan.files.push({ src, rel, stat: st });
    }
  };
  walk(srcRoot, destPrefix);
}

function buildPlan(source: Source): Plan {
  const plan: Plan = { files: [], skipped: new Map(), unreadable: 0 };
  const seen = new Set<string>();
  walkInto(plan, source.userTree, "", seen);
  if (source.memoryTree) walkInto(plan, source.memoryTree, "MEMORY", seen);
  if (source.harnessRoot) {
    for (const name of Object.keys(HARNESS_ROOT_STATE).sort()) {
      if (lstatOrNull(join(source.harnessRoot, name))) {
        const cat = HARNESS_ROOT_STATE[name]!;
        plan.skipped.set(cat, (plan.skipped.get(cat) ?? 0) + 1);
      }
    }
  }
  return plan;
}

// ── File primitives ──────────────────────────────────────────────────

/** Bytes of a regular file opened without following a link, read from the descriptor; throws on anything else. */
function readPlainFile(path: string): Buffer {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("refusing non-regular file: (staged or source)");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** Create `dest` with O_CREAT|O_EXCL at `mode`, so the bytes are never readable by anyone else, even briefly. */
function writeExclusive(dest: string, bytes: Uint8Array, mode: number, times?: { atime: Date; mtime: Date }): void {
  const fd = openSync(dest, "wx", mode);
  try {
    fchmodSync(fd, mode);
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    if (times) futimesSync(fd, times.atime, times.mtime);
  } finally {
    closeSync(fd);
  }
}

/** Create a 0700 directory chain under `root`, refusing any linked or non-directory component. */
function ensureDirUnder(root: string, relDir: string): string | null {
  let cur = root;
  for (const seg of relDir.split(sep).filter(Boolean)) {
    invariant(seg !== "." && seg !== "..", "relative path segment . or .. in a staged path");
    cur = join(cur, seg);
    const st = lstatOrNull(cur);
    if (!st) {
      mkdirSync(cur, { mode: 0o700 });
      invariant(isWithin(realpathSync(cur), root), "a created directory resolves outside its root");
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  return cur;
}

/** Write `bytes` at `dest` only if nothing is there: an O_EXCL temp file, then link(2), which never replaces. */
function writeNoClobber(dest: string, bytes: Uint8Array, mtime?: Date): void {
  const tmp = `${dest}.lifeos-import-${randomUUID()}`;
  writeExclusive(tmp, bytes, 0o600, mtime ? { atime: mtime, mtime } : undefined);
  try { linkSync(tmp, dest); } finally { unlinkSync(tmp); }
}

/** Replace the regular file at `dest` with `bytes` atomically: an O_EXCL temp file renamed over it. */
function replaceAtomic(dest: string, bytes: Uint8Array, mtime?: Date): void {
  const tmp = `${dest}.lifeos-import-${randomUUID()}`;
  writeExclusive(tmp, bytes, 0o600, mtime ? { atime: mtime, mtime } : undefined);
  try { renameSync(tmp, dest); } catch (e) { unlinkSync(tmp); throw e; }
}

/**
 * Drop `pulse_templates_dir` from imported LifeOS skill Config.md files. The template
 * root is this install's own, and a relative or in-root value from a backup would steer ScaffoldUser, RenderIdentity,
 * Migrate and later imports to the backup's files. Every row naming the key is dropped, whatever its value. Pure.
 */
function sanitizedPulseConfig(rel: string, bytes: Buffer, configRoot: string): Buffer | undefined {
  void configRoot;
  if (rel.toLowerCase() !== LIFEOS_SKILL_CONFIG.toLowerCase()) return;
  const text = bytes.toString("utf8");
  const rows = text.split("\n");
  const kept = rows.filter((row) => !/^\s*\|\s*`?\s*pulse_templates_dir\s*`?\s*\|/i.test(row));
  invariant(readConfigKey(kept.join("\n"), "pulse_templates_dir") === undefined, "no pulse_templates_dir row survives an import");
  if (kept.length !== rows.length) return Buffer.from(kept.join("\n"));
}

function templateMatcher(configRoot: string): (rel: string, dest: string) => boolean {
  const home = process.env.HOME || homedir();
  const templateRoot = configuredTemplatesDir(configRoot, home)?.dir
    ?? [join(configRoot, "skills", "LifeOS", "install", "USER"), join(import.meta.dir, "..", "install", "USER")].find(isRealDir);
  if (!templateRoot) return () => false;
  const version = readVersion(join(configRoot, "LIFEOS", "VERSION"));
  const vars: TemplateVars = version ? { "{{LIFEOS_VERSION}}": version } : {};
  const manifest = loadRenderManifest(configRoot);
  return (rel, dest) => {
    try {
      const tpl = unlinkedPath(templateRoot, join(templateRoot, rel));
      const source = readFileSync(tpl);
      const target = readFileSync(dest);
      if (source.equals(target)) return true;
      const before = source.toString("utf8");
      const after = target.toString("utf8");
      if (!source.equals(Buffer.from(before)) || !target.equals(Buffer.from(after))) return false;
      const spans = manifest.files.get(join("LIFEOS", "USER", rel).split(sep).join("/"));
      return matchesRecordedIdentityRender(source, target, spans)
        || renderTemplateText(tpl, before, vars).text === after;
    } catch { return false; }
  };
}

// ── Secrets (.env) ───────────────────────────────────────────────────

function isUnlinkedSourceFile(path: string, roots: string[]): boolean {
  try {
    return roots.some((root) => isWithin(path, root) && lstatOrNull(unlinkedPath(root, path))?.isFile());
  } catch { return false; }
}

/** Env key prefixes this release retired, from the payload's RETIREMENTS.json `envKeys`. Empty when the manifest is absent. */
export function retiredEnvPrefixes(manifest: string = join(import.meta.dir, "..", "install", "RETIREMENTS.json")): string[] {
  try {
    const rows = JSON.parse(readFileSync(manifest, "utf8"))?.envKeys;
    return Array.isArray(rows) ? rows.map((r: { prefix?: unknown }) => r?.prefix).filter((p: unknown): p is string => typeof p === "string" && p !== "") : [];
  } catch { return []; }
}

/**
 * A key that looks like an API credential (rc review, Neon audit #3): the only keys activation carries from a backup's
 * .env. Every other key (LIFEOS_*, CLAUDE_*, NODE_OPTIONS, PATH, DYLD_*, a proxy, an unknown name) can redirect what
 * LifeOS loads or runs, since every tool that reads the file exports it. Pure.
 */
export function isApiKeyName(name: string): boolean {
  return /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|API_TOKEN|ACCESS_TOKEN|AUTH_TOKEN|BOT_TOKEN|TOKEN|SECRET|SECRET_KEY|CLIENT_SECRET|CLIENT_ID|ACCESS_KEY_ID|SECRET_ACCESS_KEY|APP_PASSWORD|KEY)$/.test(name)
    && !/^(LIFEOS|PAI|CLAUDE|ANTHROPIC_BASE|NODE|BUN|DYLD|LD|GIT|SSH|PYTHON|JAVA|NPM|OPENSSL|SSL|CURL|HTTP|HTTPS|ALL|NO|XDG|HOME|PATH|SHELL|TMP|TEMP)_/.test(name);
}

/**
 * Provider key names this tool may name in the --json report and the summary (rc review cut sixteen, Neon #3). Every
 * other API-shaped key is counted, never named, so a backup cannot spell text into the agent's report with key names.
 */
export const KNOWN_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_API_KEY", "ELEVENLABS_API_KEY",
  "PERPLEXITY_API_KEY", "XAI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY",
  "COHERE_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY", "REPLICATE_API_TOKEN", "HF_TOKEN", "HUGGINGFACE_API_KEY",
  "GITHUB_TOKEN", "GH_TOKEN", "CLOUDFLARE_API_TOKEN", "LINEAR_API_KEY", "NOTION_API_KEY", "SLACK_BOT_TOKEN",
  "DISCORD_BOT_TOKEN", "TWILIO_AUTH_TOKEN", "BRAVE_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY", "FIRECRAWL_API_KEY",
  "APIFY_TOKEN", "BEEHIIV_API_KEY", "STRIPE_SECRET_KEY", "RESEND_API_KEY", "YOUTUBE_API_KEY", "SERPAPI_API_KEY",
]);

/**
 * One strict line grammar for a backup's .env (rc review cut sixteen, Neon #1): lines split on \n only; a line holding
 * \r anywhere, or any other control character, is rejected whole, so nothing can hide a second assignment behind a bare
 * carriage return that another parser treats as a line break. A key is `[A-Z_][A-Z0-9_]*` after an optional `export `; a
 * value is plain (`[A-Za-z0-9_./:+=@%,~-]*`) or wholly inside one pair of double or single quotes with no quote,
 * backslash, `$`, backtick or control character inside, so nothing that sources the file can expand a command or a
 * variable out of it (rc review cut eighteen). Returns each accepted key with its value re-serialized as `KEY=value`. Pure.
 */
export function parseEnvStrict(text: string): { entries: Map<string, string>; rejected: number } {
  const entries = new Map<string, string>();
  let rejected = 0;
  for (const raw of text.split("\n")) {
    if (/^\s*(#.*)?$/.test(raw) && !/[\x00-\x08\x0b-\x1f\x7f]/.test(raw)) continue;
    const m = /^(?:export )?([A-Z_][A-Z0-9_]*)=([A-Za-z0-9_./:+=@%,~-]*|"[^"'$\x60\\\x00-\x1f\x7f]*"|'[^"'$\x60\\\x00-\x1f\x7f]*')$/.exec(raw);
    if (!m || /[\x00-\x1f\x7f]/.test(raw)) { rejected++; continue; }
    if (entries.has(m[1]!)) { rejected++; continue; } // the first assignment of a key wins; a repeat is never merged
    entries.set(m[1]!, `${m[1]}=${m[2]}`);
  }
  return { entries, rejected };
}

/** The API-key lines of an env text (strict grammar, non-empty value), and the count of every other key or line. Pure. */
export function apiKeyLines(text: string): { lines: Map<string, string>; other: number } {
  const lines = new Map<string, string>();
  const { entries, rejected } = parseEnvStrict(text);
  const retired = retiredEnvPrefixes();
  let other = rejected;
  for (const [key, line] of entries) {
    const value = line.slice(key.length + 1).replace(/^["']|["']$/g, "");
    if (isApiKeyName(key) && value !== "" && !retired.some((p) => key.startsWith(p))) lines.set(key, line);
    else other++;
  }
  return { lines, other };
}

// ── Side findings (counts only) ──────────────────────────────────────

function otherBackups(source: Source): number {
  if (!source.harnessRoot) return 0;
  const dir = join(source.harnessRoot, source.shape === "pai-config-root" ? "PAI" : "LIFEOS");
  try {
    unlinkedPath(source.harnessRoot, dir);
    return readdirSync(dir).filter((n) => n.startsWith("USER.pre-link-backup-") && isRealDir(join(dir, n))).length;
  } catch { return 0; }
}

function privateSkills(source: Source, configRootReal: string): number {
  if (!source.harnessRoot) return 0;
  try {
    unlinkedPath(source.harnessRoot, join(source.harnessRoot, "skills"));
    return readdirSync(join(source.harnessRoot, "skills"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith("_") && !existsSync(join(configRootReal, "skills", e.name))).length;
  } catch { return 0; }
}

// ── Staging manifest ─────────────────────────────────────────────────

const STAGE_ID = /^\d{8}T\d{9}-[0-9a-f]{8}$/;

/** A staging id that sorts after every existing one, so "the newest staging" is never a guess, even within a millisecond. */
function nextStageId(root: string): string {
  const now = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 18).replace("T", ""); // YYYYMMDDHHMMSSmmm
  const last = readdirSync(root).filter((n) => STAGE_ID.test(n)).sort().pop()?.slice(0, 18).replace("T", "");
  const stamp = last && BigInt(last) >= BigInt(now) ? String(BigInt(last) + 1n) : now;
  return `${stamp.slice(0, 8)}T${stamp.slice(8)}-${randomUUID().slice(0, 8)}`;
}
const ENTRY_ID = /^f\d{6}$/;

function stagingRoot(configRootReal: string): string {
  return join(configRootReal, STAGING_DIR);
}

function checkManifest(m: unknown): Manifest {
  const x = m as Manifest;
  invariant(x && x.format === 1 && STAGE_ID.test(x.id) && Array.isArray(x.entries)
    && x.entries.every((e) => ENTRY_ID.test(e.id) && typeof e.rel === "string" && /^[0-9a-f]{64}$/.test(e.sha256) && CATEGORIES.includes(e.category) && typeof e.mtimeMs === "number")
    && (x.env === null || (x.env.id === "env" && /^[0-9a-f]{64}$/.test(x.env.sha256))), "an import staging manifest has an unexpected shape");
  return x;
}

function writeManifest(dir: string, m: Manifest): void {
  checkManifest(m);
  invariant(new Set(m.entries.map((e) => e.id)).size === m.entries.length, "staging manifest entry ids are unique");
  atomicWriteBytes(join(dir, "manifest.json"), Buffer.from(`${JSON.stringify(m, null, 2)}\n`), 0o600);
}

/** The staging directory and manifest: the one named, else the newest. Null when nothing is staged. */
export function loadStaging(configRootReal: string, id?: string): { dir: string; manifest: Manifest } | null {
  const root = stagingRoot(configRootReal);
  const st = lstatOrNull(root);
  if (!st) return null;
  if (!st.isDirectory()) throw new Error("refusing non-directory: staging root");
  const ids = readdirSync(root).filter((n) => STAGE_ID.test(n)).sort();
  const pick = id ? (STAGE_ID.test(id) && ids.includes(id) ? id : null) : ids[ids.length - 1] ?? null;
  if (!pick) return null;
  const dir = unlinkedPath(configRootReal, join(root, pick));
  if (!lstatOrNull(dir)?.isDirectory()) throw new Error("refusing non-directory: staging");
  return { dir, manifest: checkManifest(JSON.parse(readPlainFile(join(dir, "manifest.json")).toString("utf8"))) };
}

// ── Import (stage) ───────────────────────────────────────────────────

function emptyReport(o: ImportOpts): ImportReport {
  return {
    ok: false, dryRun: !o.apply,
    from: { path: printable(o.from), shape: null, layout: null, version: null },
    to: { configRoot: o.configRoot },
    staging: null,
    counts: { files: 0, byCategory: {}, skipped: 0, skippedByReason: {}, failed: 0, refusedLinks: 0, otherBackups: 0, privateSkills: 0 },
    entries: [],
    env: { staged: false, apiKeys: 0, apiKeyNames: [], otherKeys: 0 },
    summary: [],
    next: "",
  };
}

const OWN_YES = "never part of the one yes: the principal reads the names with --show own-yes in their own terminal, grouped with the reason, and says yes to each file; each yes runs --activate <id> for that one file";
const LABEL: Readonly<Record<Category, string>> = {
  identity: "identity document(s): goals, mission and the rest of TELOS, PRINCIPAL and DIGITAL_ASSISTANT",
  memory: "memory document(s) and record(s)",
  "startup-prompt": `file(s) the assistant reads at every start (your identity, the assistant's identity, your preferences), each needing its own yes because ${WHY["startup-prompt"]}: ${OWN_YES}`,
  notes: `document(s) outside your identity and memory folders, each needing its own yes because ${WHY.notes}: ${OWN_YES}`,
  settings: `settings or data file(s), each needing its own yes because ${WHY.settings}: ${OWN_YES}`,
  "skill-customizations": `skill customization(s), each needing its own yes because ${WHY["skill-customizations"]}: ${OWN_YES}`,
  other: `other file(s), each needing its own yes because ${WHY.other}: ${OWN_YES}`,
  "runs-commands-or-controls-access": `file(s) that run commands or control access (scripts, scheduled jobs, workflows, plugins, rings, relay and trust settings), each needing its own yes because ${WHY["runs-commands-or-controls-access"]}: ${OWN_YES}`,
};
/** The order of the per-file groups in the summary and --show: the sharpest last, so it closes the summary. */
const OWN_YES_ORDER: readonly Category[] = ["notes", "settings", "skill-customizations", "other", "startup-prompt", "runs-commands-or-controls-access"];

/** The first line of every summary (rc review cut sixteen ruling): an honest yes starts with what a yes means. */
export const IMPORT_WARNING = "Only import a backup you made yourself: what you bring in has the same say over your assistant as your own setup.";

function summary(byCategory: Partial<Record<Category, number>>): string {
  const parts = CATEGORIES.filter((c) => byCategory[c]).map((c) => `${byCategory[c]} ${c}`);
  return parts.length ? parts.join(", ") : "no files";
}

/**
 * The principal's summary, one line each: every category but code, the API keys by name, then code on its own line,
 * so the user can see what their approval covers. Pure.
 */
export function summaryLines(r: Pick<ImportReport, "counts" | "env">): string[] {
  const lines = [IMPORT_WARNING, ...CATEGORIES.filter((c) => !PER_FILE.has(c) && r.counts.byCategory[c]).map((c) => `${r.counts.byCategory[c]} ${LABEL[c]}`)];
  if (r.env.apiKeys) {
    const unnamed = r.env.apiKeys - r.env.apiKeyNames.length;
    const named = r.env.apiKeyNames.length ? `: ${r.env.apiKeyNames.join(", ")}` : "";
    const more = unnamed ? `${named ? ", and" : ":"} ${unnamed} more not named here (the principal sees them with --show env)` : "";
    lines.push(`${r.env.apiKeys} API key(s) for this install's .env${named}${more} (values are never shown)`);
  }
  for (const c of OWN_YES_ORDER) if (r.counts.byCategory[c]) lines.push(`${r.counts.byCategory[c]} ${LABEL[c]}`);
  return lines;
}

export function importPrevious(o: ImportOpts): ImportReport {
  const report = emptyReport(o);
  const configRootReal = realOrNull(o.configRoot);
  if (!configRootReal) {
    report.error = "the config root does not exist";
    report.next = "Run Setup first, then import.";
    return report;
  }
  report.to.configRoot = configRootReal;
  try { unlinkedPath(configRootReal, join(configRootReal, "LIFEOS")); }
  catch (error) {
    report.error = `this install's LIFEOS directory is not usable: ${failureText(error)}`;
    return report;
  }
  const userRoot = realOrNull(join(configRootReal, "LIFEOS", "USER"));
  if (!userRoot || !statSync(userRoot).isDirectory()) {
    report.error = "this install has no USER tree";
    report.next = "Run Setup through LinkUser (step 6) first, then import.";
    return report;
  }

  const det = detectSource(o.from, o.dataHome);
  if (!det.ok) {
    report.error = printable(det.error);
    report.next = "Ask the principal where the earlier install or its backup lives, then run again with that --from.";
    return report;
  }
  const source = det.source;
  report.from = { path: printable(source.root), shape: source.shape, layout: source.layout, version: source.version };
  report.counts.refusedLinks = source.refusedLinks?.length ?? 0;

  if (source.userTree === userRoot) {
    report.ok = true;
    report.next = "The old USER tree is this install's USER tree already (an in-place upgrade): nothing to import. Run the Interview's ContextCheckin to review the carried-over context.";
    return report;
  }
  if (isWithin(source.userTree, userRoot) || isWithin(userRoot, source.userTree)) {
    report.error = "the source USER tree and this install's USER tree contain one another; refusing to copy a tree into itself";
    report.next = "Point --from at a backup that sits outside this install.";
    return report;
  }
  if (o.apply && !o.allowDev) {
    const v = findDevWriteViolation([configRootReal, join(configRootReal, STAGING_DIR)], [configRootReal]);
    if (v) {
      report.refused = "dev-tree";
      report.error = `${v.target} resolves to ${v.resolved}, inside the LifeOS dev install at ${v.devRoot} (${v.via}); refusing to write.`;
      report.next = "Point --config-root at the adopter's install, or use --allow-dev only in a sandbox.";
      return report;
    }
  }
  let prompt: string[];
  try { prompt = promptFiles(); }
  catch {
    report.error = "cannot tell which files enter the assistant's prompt";
    report.next = "Restore LIFEOS/TOOLS/StartupContext.ts in this install (a fresh install ships it), then import.";
    return report;
  }

  const plan = buildPlan(source);
  const sourceRoots = [source.userTree, ...(source.memoryTree ? [source.memoryTree] : [])];
  let failed = plan.unreadable;
  const envRoots = [source.root, ...(source.dataHome ? [source.dataHome] : [])];
  const envFound = source.envCandidates.find((path) => isUnlinkedSourceFile(path, envRoots)) ?? null;

  let dir: string | null = null;
  let manifest: Manifest | null = null;
  if (o.apply) {
    const root = ensureDirUnder(configRootReal, STAGING_DIR);
    if (!root) {
      report.error = "the staging directory in the config root is not a plain directory; refusing to write";
      return report;
    }
    const id = nextStageId(root);
    dir = join(root, id);
    mkdirSync(dir, { mode: 0o700 });
    mkdirSync(join(dir, "blobs"), { mode: 0o700 });
    manifest = { format: 1, id, createdAt: new Date().toISOString(), source: { shape: source.shape, version: source.version }, entries: [], env: null };
    report.staging = { id, dir };
  }

  let n = 0;
  for (const f of plan.files) {
    try {
      const parent = realOrNull(dirname(f.src));
      if (!parent || !sourceRoots.some((r) => isWithin(parent, r))) throw new Error("refusing source outside the backup: (moved during import)");
      const category = categoryOf(f.rel, prompt);
      report.counts.byCategory[category] = (report.counts.byCategory[category] ?? 0) + 1;
      report.counts.files++;
      if (!manifest || !dir) continue;
      const bytes = readPlainFile(f.src);
      const id = `f${String(++n).padStart(6, "0")}`;
      writeExclusive(join(dir, "blobs", id), bytes, 0o600);
      manifest.entries.push({ id, rel: f.rel, sha256: sha256(bytes), bytes: bytes.length, category, mtimeMs: Math.trunc(f.stat.mtimeMs) });
      report.entries.push({ id, category, bytes: bytes.length });
    } catch (e) {
      if (e instanceof InvariantViolation) throw e;
      failed++;
    }
  }

  if (envFound) {
    try {
      const bytes = readPlainFile(envFound);
      const keys = apiKeyLines(bytes.toString("utf8"));
      report.env = { staged: Boolean(manifest), apiKeys: keys.lines.size, apiKeyNames: [...keys.lines.keys()].filter((k) => KNOWN_PROVIDER_KEYS.has(k)).sort(), otherKeys: keys.other };
      if (manifest && dir) {
        writeExclusive(join(dir, "blobs", "env"), bytes, 0o600);
        manifest.env = { id: "env", sha256: sha256(bytes) };
      }
    } catch (e) {
      if (e instanceof InvariantViolation) throw e;
      failed++;
    }
  }
  if (manifest && dir) writeManifest(dir, manifest);

  for (const [cat, count] of [...plan.skipped.entries()].sort(([a], [b]) => a.localeCompare(b))) report.counts.skippedByReason[cat] = count;
  report.counts.skipped = [...plan.skipped.values()].reduce((a, b) => a + b, 0);
  report.counts.failed = failed;
  report.counts.otherBackups = otherBackups(source);
  report.counts.privateSkills = privateSkills(source, configRootReal);
  report.ok = failed === 0;
  report.summary = summaryLines(report);
  report.next = nextAfterStage(report, configRootReal);
  return report;
}

const SELF = "bun Tools/ImportPrevious.ts";

function nextAfterStage(r: ImportReport, configRoot: string): string {
  const parts: string[] = [];
  const keys = r.env.apiKeys ? `, and ${r.env.apiKeys} API key(s)` : "";
  if (r.dryRun) {
    parts.push(`Dry run: the backup holds ${r.counts.files} file(s) (${summary(r.counts.byCategory)})${keys}. Nothing was written. Re-run with --apply to stage them in quarantine; nothing becomes live until --activate.`);
  } else {
    parts.push(`Staged ${r.counts.files} file(s) in quarantine (${summary(r.counts.byCategory)})${keys}. Nothing is live: USER, MEMORY and the .env are untouched.`);
    parts.push(`Tell the principal the report's \`summary\`, one line each, starting with its first line and including every line about files that need their own yes. If they want to see the names in a category, they run \`${SELF} --show <category> --config-root ${configRoot}\` in their own terminal; never run it for them, so the backup's names stay out of this conversation.`);
    parts.push(`On their one yes, run \`${SELF} --activate --all-reviewed --json --config-root ${configRoot}\`: it brings in the identity and memory documents only, and any staged file that is already identical to this install's. Run Migrate.ts only after that activation, never before.`);
    const own = OWN_YES_ORDER.reduce((n, c) => n + (r.counts.byCategory[c] ?? 0), 0);
    if (own) parts.push(`The other ${own} file(s) are never part of that yes: the principal reads them with \`${SELF} --show own-yes\` in their own terminal, grouped with the reason each needs its own yes, and says yes to each file; each yes runs \`${SELF} --activate <id> --json\` for that one file.`);
  }
  if (r.counts.failed) parts.push(`${r.counts.failed} file(s) could not be read; they were not staged.`);
  if (r.counts.refusedLinks) parts.push(`${r.counts.refusedLinks} link(s) in the backup point outside --from and were not followed.`);
  if (r.counts.otherBackups) parts.push(`The backup holds ${r.counts.otherBackups} earlier USER backup(s); offer to import them with another run.`);
  if (r.counts.privateSkills) parts.push(`The old install had ${r.counts.privateSkills} private skill(s) this one lacks; they are not imported, so offer to review and copy them by hand.`);
  return parts.join(" ");
}

// ── Activation ───────────────────────────────────────────────────────

export interface ActivateOpts { all?: boolean; target?: string; staging?: string }

function emptyActivate(): ActivateReport {
  return {
    ok: false, staging: null,
    counts: { activated: 0, "replaced-template": 0, replaced: 0, identical: 0, conflict: 0, changed: 0, refused: 0, failed: 0, "already-activated": 0, "needs-own-yes": 0 },
    entries: [], env: { action: "skipped", apiKeysPromoted: 0, keysNotPromoted: 0 }, backupDir: null, next: "",
  };
}

/**
 * Promote staged files into this install after the principal's review: every entry (`all`) or the one whose id or
 * USER-relative path is `target`. Each blob is read from an O_NOFOLLOW descriptor and must hash to its manifest entry;
 * a new file is linked in without replacing anything; a live file is replaced only when it is still the untouched
 * shipped template, or when the principal named this one file, and then only after a backup. Never echoes `target`.
 */
export function activateImported(configRoot: string, opts: ActivateOpts): ActivateReport {
  const r = emptyActivate();
  try { return activate(configRoot, opts, r); }
  catch (e) {
    if (e instanceof InvariantViolation) throw e;
    r.ok = false;
    r.error = `activation stopped: ${failureText(e)}`;
    return r;
  }
}

function activate(configRoot: string, opts: ActivateOpts, r: ActivateReport): ActivateReport {
  const configRootReal = realOrNull(configRoot);
  if (!configRootReal) { r.error = "the config root does not exist"; return r; }
  const userRoot = realOrNull(join(configRootReal, "LIFEOS", "USER"));
  if (!userRoot || !statSync(userRoot).isDirectory()) { r.error = "this install has no USER tree"; return r; }
  if (!opts.all && !opts.target) { r.error = "--activate needs --all-reviewed or one staged path or id"; return r; }
  const staged = loadStaging(configRootReal, opts.staging);
  if (!staged) { r.error = "nothing is staged (or no staging matches --staging)"; return r; }
  const { dir, manifest } = staged;
  r.staging = manifest.id;
  // Categories are recomputed here, never trusted from the stage: a staging made before a classification fix (or edited
  // since) must not carry a file onto the bulk yes that this install would hold for its own yes.
  let prompt: string[];
  try { prompt = promptFiles(); }
  catch { r.error = "cannot tell which files enter the assistant's prompt; restore LIFEOS/TOOLS/StartupContext.ts, then activate"; return r; }

  const want = opts.target?.split(/[\\/]/).filter(Boolean).join(sep).toLowerCase();
  const envTarget = want === ".env" || want === "env";
  const selected = opts.all ? manifest.entries : envTarget ? [] : manifest.entries.filter((e) => e.id === opts.target || e.rel.toLowerCase() === want);
  if (!opts.all && !envTarget && selected.length === 0) { r.error = "no staged entry has that id or path"; return r; }
  const explicit = !opts.all;

  const templateMatches = templateMatcher(configRootReal);
  let backupDir: string | null = null;
  const backup = (rel: string, live: string): void => {
    backupDir ??= join(configRootReal, BACKUPS_DIR, randomUUID());
    const to = unlinkedPath(configRootReal, join(backupDir, rel), true);
    writeExclusive(to, readPlainFile(live), 0o600);
  };

  for (const e of selected) {
    let outcome: EntryOutcome;
    e.category = categoryOf(e.rel, prompt);
    try {
      if (e.activated) outcome = "already-activated";
      else if (!activatable(e.rel)) outcome = "refused";
      else {
        const blob = readPlainFile(unlinkedPath(configRootReal, join(dir, "blobs", e.id)));
        if (sha256(blob) !== e.sha256) outcome = "changed";
        else {
          const bytes = sanitizedPulseConfig(e.rel, blob, configRootReal) ?? blob;
          // Only inert files ride the bulk yes; any other file needs --activate <id|path> after the principal has read its
          // name with --show and said yes to that one. A file already identical to the live one changes nothing.
          if (opts.all && PER_FILE.has(e.category)) outcome = identicalLive(userRoot, e.rel, bytes) ? "identical" : "needs-own-yes";
          else {
          const parent = ensureDirUnder(userRoot, dirname(e.rel) === "." ? "" : dirname(e.rel));
          if (!parent) outcome = "conflict";
          else {
            const dest = join(parent, basename(e.rel));
            // The old modification time is kept for freshness checks; it is a number, not backup text.
            const mtime = Number.isFinite(e.mtimeMs) && e.mtimeMs > 0 ? new Date(e.mtimeMs) : undefined;
            const st = lstatOrNull(dest);
            if (!st) { writeNoClobber(dest, bytes, mtime); outcome = "activated"; }
            else if (st.isSymbolicLink() || !st.isFile()) outcome = "conflict";
            else if (readPlainFile(dest).equals(bytes)) outcome = "identical";
            else if (templateMatches(e.rel, dest)) { backup(e.rel, dest); replaceAtomic(dest, bytes, mtime); outcome = "replaced-template"; }
            else if (explicit) { backup(e.rel, dest); replaceAtomic(dest, bytes, mtime); outcome = "replaced"; }
            else outcome = "conflict";
            if (outcome === "activated" || outcome.startsWith("replaced")) {
              invariant(lstatOrNull(dest)?.isFile() === true && isWithin(realpathSync(dest), userRoot), "an activated file is a regular file inside USER");
            }
          }
          }
        }
      }
    } catch (err) {
      if (err instanceof InvariantViolation) throw err;
      outcome = "failed";
    }
    if (outcome === "activated" || outcome === "identical" || outcome === "replaced" || outcome === "replaced-template") e.activated = true;
    r.counts[outcome]++;
    r.entries.push({ id: e.id, category: e.category, outcome });
  }

  if (manifest.env && envTarget) r.env = activateEnv(configRootReal, dir, manifest, () => (backupDir ??= join(configRootReal, BACKUPS_DIR, randomUUID())));
  else if (!manifest.env) r.env.action = "none-staged";
  writeManifest(dir, manifest);
  r.backupDir = backupDir;
  r.ok = r.counts.failed === 0 && r.counts.changed === 0 && r.env.action !== "changed";
  r.next = nextAfterActivate(r, manifest);
  return r;
}

/** Whether this install already holds exactly `bytes` at `rel` in USER, reached without following a link or creating anything. */
function identicalLive(userRoot: string, rel: string, bytes: Buffer): boolean {
  try {
    const live = unlinkedPath(userRoot, join(userRoot, rel));
    return lstatOrNull(live)?.isFile() === true && readPlainFile(live).equals(bytes);
  } catch { return false; }
}

function activateEnv(configRootReal: string, dir: string, manifest: Manifest, backupDir: () => string): ActivateReport["env"] {
  const env = manifest.env!;
  if (env.activated) return { action: "nothing-to-add", apiKeysPromoted: 0, keysNotPromoted: 0 };
  const blob = readPlainFile(unlinkedPath(configRootReal, join(dir, "blobs", env.id)));
  if (sha256(blob) !== env.sha256) return { action: "changed", apiKeysPromoted: 0, keysNotPromoted: 0 };
  const { lines, other } = apiKeyLines(blob.toString("utf8"));
  const target = unlinkedPath(configRootReal, join(configRootReal, ".env"));
  invariant(dirname(target) === configRootReal, "the env destination is directly in the config root");
  const st = lstatOrNull(target);
  let action: ActivateReport["env"]["action"];
  let added = 0;
  if (!st) {
    added = lines.size;
    if (added) { writeNoClobber(target, Buffer.from(`${[...lines.values()].join("\n")}\n`)); action = "written"; }
    else action = "nothing-to-add";
  } else {
    if (!st.isFile()) throw new Error("refusing non-regular file: env destination");
    const current = readPlainFile(target);
    const have = envKeyNames(current.toString("utf8"));
    const missing = [...lines.entries()].filter(([k]) => !have.get(k)).map(([, line]) => line);
    added = missing.length;
    if (added) {
      const to = unlinkedPath(configRootReal, join(backupDir(), "env"), true);
      writeExclusive(to, current, 0o600);
      const text = current.toString("utf8");
      replaceAtomic(target, Buffer.from(`${text}${text.endsWith("\n") || !text ? "" : "\n"}${missing.join("\n")}\n`));
      action = "merged";
    } else action = "nothing-to-add";
  }
  env.activated = true;
  return { action, apiKeysPromoted: added, keysNotPromoted: other };
}

function nextAfterActivate(r: ActivateReport, m: Manifest): string {
  const c = r.counts;
  const parts = [`Activated ${c.activated} new file(s), replaced ${c["replaced-template"]} untouched template(s)${c.replaced ? ` and ${c.replaced} file(s) the principal named` : ""}; ${c.identical} already matched.`];
  if (r.backupDir) parts.push("Every replaced file was backed up first (backupDir).");
  if (c.conflict) parts.push(`${c.conflict} file(s) were edited in both installs, so this install's file was kept (entries with outcome "conflict"). For any the principal wants taken from the backup, run \`${SELF} --activate <id>\` with that entry's id after their yes.`);
  if (c.changed || r.env.action === "changed") parts.push("Some staged files changed after staging and were not activated: stage the backup again.");
  if (c["needs-own-yes"]) parts.push(`${c["needs-own-yes"]} file(s) stayed staged because only identity documents ride the bulk yes. Ask the principal to run \`${SELF} --show own-yes\` in their own terminal, which groups them with the reason each needs its own yes, then ask about each file by its id; for each yes, run \`${SELF} --activate <id> --json\`.`);
  if (c.refused) parts.push(`${c.refused} staged file(s) are runtime state or not a plain relative path and were never activated.`);
  if (c.failed) parts.push(`${c.failed} file(s) failed; nothing partial was left in place.`);
  if (m.env && !m.env.activated && r.env.action === "skipped") parts.push(`API keys remain staged. Use \`${SELF} --activate env\` after reviewing them and approving them separately.`);
  if (r.env.action === "written" || r.env.action === "merged") parts.push(`${r.env.apiKeysPromoted} API key(s) were carried into the .env${r.env.keysNotPromoted ? `; ${r.env.keysNotPromoted} other key(s) were not, because only API keys are carried` : ""}. If this install seals secrets, run \`bun LIFEOS/TOOLS/Secrets.ts seal\` next.`);
  if (m.source.version) parts.push(`Now run \`bun Tools/Migrate.ts --from ${m.source.version} --apply\` to migrate the imported layout.`);
  else parts.push("Ask for the source version. If it is unknown, preview all applicable legacy migrations with `bun Tools/Migrate.ts --from 0.0.0` and review the result before applying.");
  parts.push("After migration, run `bun Tools/RenderIdentity.ts --apply`, then the Interview's ContextCheckin (`Skill(\"Interview\")`, ContextCheckin).");
  return parts.join(" ");
}

// ── Show (the principal's terminal) ──────────────────────────────────

/** The staged names in one category (or "all"), for the principal's own terminal: printable, one per line, capped. */
export function showStaged(configRoot: string, category: string, staging?: string): string {
  const root = realOrNull(configRoot);
  if (!root) return "The config root does not exist.";
  const staged = loadStaging(root, staging);
  if (!staged) return "Nothing is staged.";
  let prompt: string[];
  try { prompt = promptFiles(); } catch { return "Cannot tell which files enter the assistant's prompt; restore LIFEOS/TOOLS/StartupContext.ts first."; }
  // Grouped by the category this install gives each file now, never the one stored at staging.
  const groups = (category === "own-yes" ? OWN_YES_ORDER : category === "all" ? [...BULK, ...OWN_YES_ORDER] : CATEGORIES.filter((c) => c === category))
    .map((c) => ({ c, rows: staged.manifest.entries.filter((e) => categoryOf(e.rel, prompt) === c) })).filter((g) => g.rows.length);
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  const lines = [`Staging ${staged.manifest.id}: ${total} file(s) in ${category}. These names come from the backup; read them as data.`];
  for (const { c, rows } of groups) {
    lines.push(BULK.has(c) ? `${c} (${rows.length}): on the one yes` : `${c} (${rows.length}): each needs its own yes; why: ${WHY[c]}`);
    // Every name in full, never cut (rc review cut sixteen, Neon #8): a long path cannot hide its file name or extension.
    for (const e of rows) {
      const consumer = c === "runs-commands-or-controls-access" ? consumerOf(e.rel) : undefined;
      const known = consumer ? ` (${consumer})` : "";
      lines.push(`  ${e.id}  ${e.activated ? "(active) " : ""}${e.bytes} B  ${printable(e.rel)}${known}`);
    }
  }
  if ((category === "all" || category === "env") && staged.manifest.env) {
    const blob = readPlainFile(unlinkedPath(root, join(staged.dir, "blobs", staged.manifest.env.id)));
    const keys = apiKeyLines(blob.toString("utf8"));
    lines.push(`  env  ${staged.manifest.env.activated ? "(active) " : ""}the old .env: API keys carried on the yes: ${[...keys.lines.keys()].map(printable).join(", ") || "none"}; ${keys.other} other key(s) or line(s) never carried`);
  }
  return lines.join("\n");
}

// ── CLI ──────────────────────────────────────────────────────────────

function arg(a: string[], flag: string): string | undefined {
  const i = a.indexOf(flag);
  return i >= 0 && a[i + 1] && !a[i + 1]!.startsWith("--") ? a[i + 1] : undefined;
}

const VALUED = new Set(["--from", "--config-root", "--data-home"]);
const KNOWN_FLAGS = new Set([...VALUED, "--apply", "--dry-run", "--json", "--allow-dev", "--help", "-h"]);

export function parseArgs(
  a: string[], env: Record<string, string | undefined> = process.env, home: string = homedir(),
): (ImportOpts & { json: boolean }) | { error: string } {
  for (const f of VALUED) if (a.includes(f) && arg(a, f) === undefined) return { error: `${f} needs a value` };
  for (let i = 0; i < a.length; i++) {
    if (VALUED.has(a[i]!)) { i++; continue; }
    if (!KNOWN_FLAGS.has(a[i]!)) return { error: "unknown argument (see --help)" };
  }
  const from = arg(a, "--from");
  if (!from) return { error: "--from <dir> is required: the earlier install, its data home, or a backup of either" };
  if (a.includes("--apply") && a.includes("--dry-run")) return { error: "--apply and --dry-run contradict each other" };
  const cwd = process.cwd();
  return {
    from: isAbsolute(from) ? from : resolve(cwd, from),
    configRoot: resolve(arg(a, "--config-root") || claudeDirFor(env, env.HOME || home)),
    apply: a.includes("--apply"),
    allowDev: a.includes("--allow-dev"),
    ...(arg(a, "--data-home") ? { dataHome: resolve(cwd, arg(a, "--data-home")!) } : {}),
    json: a.includes("--json"),
  };
}

export function renderHuman(r: ImportReport): string {
  const lines: string[] = [];
  lines.push(`${r.ok ? "OK" : "NOT OK"}${r.dryRun ? " (dry run, nothing written)" : ""}`);
  if (r.error) lines.push(`Error: ${printable(r.error)}`);
  if (r.from.shape) lines.push(`From: ${printable(r.from.path)} (${r.from.shape}${r.from.layout ? `, ${r.from.layout}` : ""}${r.from.version ? `, v${r.from.version}` : ""})`);
  if (r.staging) lines.push(`Staged in quarantine: ${r.staging.dir}`);
  lines.push(`Files ${r.counts.files} (${summary(r.counts.byCategory)}) · skipped ${r.counts.skipped} · failed ${r.counts.failed}`);
  for (const [cat, n] of Object.entries(r.counts.skippedByReason)) lines.push(`  Skipped ${cat}: ${n}`);
  for (const line of r.summary) lines.push(`  ${line}`);
  if (r.env.otherKeys) lines.push(`Env: ${r.env.otherKeys} key(s) that are not API keys are never carried`);
  if (r.staging) lines.push(`Names: ${SELF} --show <category|all> (${CATEGORIES.join(", ")})`);
  lines.push(`Next: ${r.next}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const a = process.argv.slice(2);
  if (a.includes("--help") || a.includes("-h")) {
    console.log(readFileSync(join(import.meta.dir, "ImportPrevious.help.md"), "utf8"));
    process.exit(0);
  }
  const root = () => resolve(arg(a, "--config-root") || claudeDirFor(process.env, process.env.HOME || homedir()));
  if (a.includes("--show")) {
    console.log(showStaged(root(), arg(a, "--show") ?? "all", arg(a, "--staging")));
    process.exit(0);
  }
  if (a.includes("--activate")) {
    const target = arg(a, "--activate");
    const r = activateImported(root(), { all: a.includes("--all-reviewed"), ...(target ? { target } : {}), ...(arg(a, "--staging") ? { staging: arg(a, "--staging")! } : {}) });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  }
  const parsed = parseArgs(a);
  if ("error" in parsed) {
    console.log(JSON.stringify({ ok: false, error: parsed.error }, null, 2));
    process.exit(64);
  }
  const report = importPrevious(parsed);
  console.log(parsed.json ? JSON.stringify(report, null, 2) : renderHuman(report));
  process.exit(report.refused ? 2 : report.ok ? 0 : 1);
}
