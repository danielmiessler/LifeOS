/**
 * @version 1.0.4.24
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * work-config.ts — Single-source loader for the Work System repo binding.
 *
 * Repo identity comes from `LIFEOS/USER/WORK/work_repo.json`. Every enabled
 * result requires a successful live GH privacy check.
 * Kanban columns + poll interval come from `LIFEOS/USER/WORK/config.yaml`
 * (UX defaults, not privacy-sensitive).
 *
 * Privacy contract:
 *   - work_repo.json missing                          → disabled, reason="missing"
 *   - live private result  → record the attestation and enable work routing
 *   - live non-private result → record the revocation and disable work routing
 *   - failed live check → disabled, reason="stale_unverified"
 *
 * Persisted verification is diagnostic history. It cannot authorize routing.
 *
 * Consumers:
 *   - an installer-provided SessionEnd hook for session capture
 *   - hooks/ReminderRouter.hook.ts — retired 2026-09-21; formerly handled UserPromptSubmit reminder/research routing
 *   - LIFEOS/PULSE/modules/work.ts    — kanban renderer
 *
 * Zero deps, zero throws — config breakage degrades to disabled state.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteText } from "../../LIFEOS/PULSE/lib/atomic-write";
import { homedir } from "node:os";
import { getLifeosDir } from "./paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { foldAccents } from "../../LIFEOS/TOOLS/lib/FoldText";

// One key fold for PROJECT_PROPERTY, used at lookup and at store, so an accented map key
// matches its project (public issue #2874, @drpaulobernardy; follow-up to #2261).
export function projectKey(s: string): string {
  return foldAccents(s).replace(/\s+/g, "");
}

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


declare const Bun: { spawnSync: (cmd: string[], opts?: any) => any };

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = getLifeosDir();
export const REPO_JSON_PATH = join(LIFEOS_DIR, "USER", "WORK", "work_repo.json");
const VERIFICATION_STATE_PATH = join(LIFEOS_DIR, "MEMORY", "STATE", "work-repo-verification.json");
const COLUMNS_YAML_PATH = join(LIFEOS_DIR, "USER", "WORK", "config.yaml");

// Default lanes represent the stages and holds of a work item.
const DEFAULT_COLUMNS = ["Queued", "Blocked", "In-Progress", "In-Review", "Complete"];
const DEFAULT_POLL_SECONDS = 60;
const REPO_REGEX = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export type DisabledReason =
  | "missing"
  | "not_private"
  | "stale_unverified"
  | "malformed"
  | "read_failed";

export interface WorkConfig {
  enabled: boolean;
  repo: string | null;
  agentLabel: string;
  kanbanColumns: string[];
  pollIntervalSeconds: number;
  captureNative: boolean;
  captureSweep: boolean;
  /** TELOS goal → issue export. Opt-in: goal text is deliberately never
   *  pattern-scrubbed, so it only leaves the machine on an explicit yes
   *  (public issue #1825, @PaulWaldo). */
  captureGoals: boolean;
  projectProperty: (project: string | undefined) => string;
  reason?: string;
  reasonCode?: DisabledReason;
  privacy?: {
    verified_private: boolean;
    verified_at: string;
    visibility: string;
    ageHours: number;
    revalidatedThisLoad: boolean;
  };
}

interface RepoJson {
  $schema_version?: number;
  repo: string;
  privacy?: {
    verified_private: boolean;
    verified_at: string;
    visibility: string;
    ttl_hours?: number;
    verification_command?: string;
  };
}

interface VerificationState {
  repo: string;
  verified_at: string;
  visibility?: string;
}

export function loadWorkConfig(): WorkConfig {
  const columns = loadKanbanColumns();
  const pollSeconds = loadPollSeconds();
  const captureNative = loadBool("CAPTURE_NATIVE", true);
  const captureSweep = loadBool("CAPTURE_SWEEP", true);
  const captureGoals = loadBool("CAPTURE_GOALS", false);
  const projectMap = loadProjectPropertyMap();
  const projectProperty = (project: string | undefined): string => {
    if (!project) return "Property:internal";
    // Fold accents so "Educação" finds an ASCII map key (public issue #2261, @drpaulobernardy).
    return projectMap[projectKey(project)] ?? "Property:internal";
  };
  const agentLabel = loadAgentLabel();

  const disabled = (code: DisabledReason, reason: string): WorkConfig => ({
    enabled: false,
    repo: null,
    agentLabel,
    kanbanColumns: columns,
    pollIntervalSeconds: pollSeconds,
    captureNative,
    captureSweep,
    captureGoals,
    projectProperty,
    reason,
    reasonCode: code,
  });

  if (!existsSync(REPO_JSON_PATH)) {
    return disabled(
      "missing",
      'LIFEOS/USER/WORK/work_repo.json missing — create it as {"repo":"<owner/repo>"}; this loader runs `gh repo view` and enables the work system only after confirming the repo is private',
    );
  }

  let parsed: RepoJson;
  try {
    parsed = JSON.parse(readFileSync(REPO_JSON_PATH, "utf-8")) as RepoJson;
  } catch (err) {
    return disabled("read_failed", `parse failed: ${String(err)}`);
  }

  if (!parsed?.repo || !REPO_REGEX.test(parsed.repo)) {
    return disabled("malformed", "work_repo.json `repo` missing or not owner/repo");
  }
  const verificationState = readVerificationState();
  const loaderVerified = verificationState?.repo === parsed.repo;
  const hadPrivateAttestation = loaderVerified && (verificationState?.visibility === undefined || verificationState.visibility === "PRIVATE");
  if (loaderVerified && (parsed.privacy?.verified_private === false || (hadPrivateAttestation && parsed.privacy?.verified_private !== true))) {
    return disabled(
      "not_private",
      `verified_private=false (last visibility: ${parsed.privacy?.visibility ?? "unknown"})`,
    );
  }

  const ttlHours = Number.isFinite(parsed.privacy?.ttl_hours) ? parsed.privacy!.ttl_hours! : 24;
  const verifiedAt = Date.parse(verificationState?.verified_at || "");
  const ageMs = hadPrivateAttestation && Number.isFinite(verifiedAt) ? Date.now() - verifiedAt : Infinity;
  const ageHours = Math.round((ageMs / 3600000) * 10) / 10;

  const result = revalidatePrivate(parsed.repo);
  if (result.ok === false) {
    return disabled("stale_unverified", `gh could not confirm that the repository is private (${result.reason})`);
  }
  const record = { repo: parsed.repo, verified_at: new Date().toISOString(), visibility: result.visibility };
  if (!result.isPrivate) {
    try {
      atomicWriteText(VERIFICATION_STATE_PATH, JSON.stringify(record, null, 2) + "\n", 0o600);
    } catch { /* Live verification remains mandatory if history cannot be updated. */ }
    return disabled("not_private", `gh reports visibility=${result.visibility} — the repository is not private`);
  }

  parsed.privacy = {
    ...parsed.privacy,
    verified_private: true,
    verified_at: record.verified_at,
    visibility: "PRIVATE",
    ttl_hours: ttlHours,
    verification_command: parsed.privacy?.verification_command ?? `gh repo view ${parsed.repo} --json visibility,isPrivate`,
  };
  try {
    atomicWriteText(REPO_JSON_PATH, JSON.stringify(parsed, null, 2) + "\n", 0o600);
    atomicWriteText(VERIFICATION_STATE_PATH, JSON.stringify(record, null, 2) + "\n", 0o600);
  } catch { /* The successful live result still applies to this load. */ }

  return {
    enabled: true,
    repo: parsed.repo,
    agentLabel,
    kanbanColumns: columns,
    pollIntervalSeconds: pollSeconds,
    captureNative,
    captureSweep,
    captureGoals,
    projectProperty,
    privacy: {
      verified_private: true,
      verified_at: record.verified_at,
      visibility: "PRIVATE",
      ageHours,
      revalidatedThisLoad: true,
    },
  };
}

// ── gh re-verification ──────────────────────────────────────────────────────

type RevalidateResult =
  | { ok: true; isPrivate: boolean; visibility: "PRIVATE" | "PUBLIC" | "INTERNAL" | "NOT_PRIVATE" }
  | { ok: false; reason: string };

function readVerificationState(): VerificationState | null {
  try {
    const state = JSON.parse(readFileSync(VERIFICATION_STATE_PATH, "utf8")) as VerificationState;
    if (!state?.repo || typeof state.verified_at !== "string") return null;
    return state;
  } catch {
    return null;
  }
}

function ghRepoJson(repo: string, fields: string): { ok: true; data: any } | { ok: false; reason: string } {
  // Bun's spawnSync — fast, no async required from the loader.
  const proc = Bun.spawnSync(
    ["gh", "repo", "view", repo, "--json", fields],
    { stdout: "pipe", stderr: "pipe", timeout: 8000 },
  );
  const text = (v: unknown): string => v instanceof Uint8Array ? new TextDecoder().decode(v) : String(v ?? "");
  if (!proc || proc.exitCode !== 0) {
    const stderr = text(proc?.stderr).trim().replace(/\s+/g, " ").slice(0, 200);
    return { ok: false, reason: `gh exit ${proc?.exitCode ?? "unknown"}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true, data: JSON.parse(text(proc.stdout)) };
}

function revalidatePrivate(repo: string): RevalidateResult {
  try {
    const full = ghRepoJson(repo, "visibility,isPrivate");
    if (full.ok === false) {
      // gh before the "visibility" JSON field (2.23.0, Debian bookworm's package) exits 1 on the pair; isPrivate
      // alone still answers the one question this check asks (public issue #3270). It cannot tell PUBLIC from
      // INTERNAL, so a non-private answer is recorded as NOT_PRIVATE.
      const only = ghRepoJson(repo, "isPrivate");
      if (only.ok === false) return { ok: false, reason: full.reason };
      if (only.data?.isPrivate === true) return { ok: true, isPrivate: true, visibility: "PRIVATE" };
      if (only.data?.isPrivate === false) return { ok: true, isPrivate: false, visibility: "NOT_PRIVATE" };
      return { ok: false, reason: `missing isPrivate after ${full.reason}` };
    }
    const data = full.data;
    if (data?.visibility === "PUBLIC" || data?.visibility === "INTERNAL") {
      return { ok: true, isPrivate: false, visibility: data.visibility };
    }
    if (data?.visibility === "PRIVATE" && data.isPrivate === true) {
      return { ok: true, isPrivate: true, visibility: "PRIVATE" };
    }
    return { ok: false, reason: "missing or inconsistent visibility" };
  } catch (err) {
    return { ok: false, reason: `gh spawn failed: ${String(err)}` };
  }
}

// ── Kanban yaml accessors ───────────────────────────────────────────────────

function loadKanbanColumns(): string[] {
  if (!existsSync(COLUMNS_YAML_PATH)) return DEFAULT_COLUMNS;
  try {
    const yaml = readFileSync(COLUMNS_YAML_PATH, "utf-8");
    const list = extractList(yaml, ["WORK", "KANBAN_COLUMNS"]);
    return list && list.length > 0 ? list : DEFAULT_COLUMNS;
  } catch {
    return DEFAULT_COLUMNS;
  }
}

function loadPollSeconds(): number {
  if (!existsSync(COLUMNS_YAML_PATH)) return DEFAULT_POLL_SECONDS;
  try {
    const yaml = readFileSync(COLUMNS_YAML_PATH, "utf-8");
    const raw = extractScalar(yaml, ["WORK", "POLL_INTERVAL_SECONDS"]);
    const n = raw ? parseInt(raw, 10) : DEFAULT_POLL_SECONDS;
    return Number.isFinite(n) && n >= 10 ? n : DEFAULT_POLL_SECONDS;
  } catch {
    return DEFAULT_POLL_SECONDS;
  }
}

// Issue label naming the acting agent (e.g. "Agent:<name>"). Configured per
// install via WORK.AGENT_LABEL in USER/WORK/config.yaml — never hardcoded, so
// no principal name ships in code. Default is the generic "Agent:principal".
function loadAgentLabel(): string {
  const def = "Agent:principal";
  if (!existsSync(COLUMNS_YAML_PATH)) return def;
  try {
    const yaml = readFileSync(COLUMNS_YAML_PATH, "utf-8");
    const raw = extractScalar(yaml, ["WORK", "AGENT_LABEL"]);
    const v = raw ? raw.trim().replace(/^["']|["']$/g, "") : "";
    return v.length > 0 ? v : def;
  } catch {
    return def;
  }
}

function loadBool(key: string, def: boolean): boolean {
  if (!existsSync(COLUMNS_YAML_PATH)) return def;
  try {
    const yaml = readFileSync(COLUMNS_YAML_PATH, "utf-8");
    const raw = extractScalar(yaml, ["WORK", key]);
    if (!raw) return def;
    const v = raw.toLowerCase().trim();
    if (v === "true" || v === "yes" || v === "1") return true;
    if (v === "false" || v === "no" || v === "0") return false;
    return def;
  } catch {
    return def;
  }
}

// Parses a nested map block:
//   WORK:
//     PROJECT_PROPERTY:
//       website: Property:website
//       newsletter: Property:newsletter
function loadProjectPropertyMap(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(COLUMNS_YAML_PATH)) return out;
  try {
    const yaml = readFileSync(COLUMNS_YAML_PATH, "utf-8");
    const workBlock = sliceBlock(yaml, "WORK");
    if (!workBlock) return out;
    const lines = workBlock.split("\n");
    let inMap = false;
    let baseIndent = 0;
    for (const line of lines) {
      if (/^\s+PROJECT_PROPERTY:\s*$/.test(line)) {
        inMap = true;
        baseIndent = line.match(/^(\s+)/)?.[1].length ?? 0;
        continue;
      }
      if (inMap) {
        if (/^\s*$/.test(line)) continue;
        if (/^\s*#/.test(line)) continue;
        const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
        if (indent <= baseIndent) { inMap = false; continue; }
        // Unicode key, folded like the lookup (public issue #2874, @drpaulobernardy).
        const m = line.match(/^\s+([\p{L}\p{M}\p{N}_\-]+):\s*(.+?)\s*$/u);
        if (m) out[projectKey(m[1])] = unquote(m[2]);
      }
    }
  } catch {
    // ignore — empty map is a valid state
  }
  return out;
}

function extractScalar(yaml: string, path: string[]): string | null {
  const block = sliceBlock(yaml, path[0]);
  if (block === null) return null;
  if (path.length === 1) {
    const m = yaml.match(new RegExp(`^${path[0]}:\\s*(.+?)\\s*$`, "m"));
    return m ? unquote(m[1]) : null;
  }
  const re = new RegExp(`^\\s+${path[1]}:\\s*(.+?)\\s*$`, "m");
  const m = block.match(re);
  return m ? unquote(m[1]) : null;
}

function extractList(yaml: string, path: string[]): string[] | null {
  const block = sliceBlock(yaml, path[0]);
  if (block === null) return null;
  const lines = block.split("\n");
  let inList = false;
  const items: string[] = [];
  for (const line of lines) {
    if (new RegExp(`^\\s+${path[1]}:\\s*$`).test(line)) {
      inList = true;
      continue;
    }
    if (inList) {
      const m = line.match(/^\s+-\s+(.+?)\s*$/);
      if (m) {
        items.push(unquote(m[1]));
      } else if (/^\S/.test(line) || /^\s+\w+:/.test(line)) {
        break;
      }
    }
  }
  return inList ? items : null;
}

function sliceBlock(yaml: string, topKey: string): string | null {
  const startRe = new RegExp(`^${topKey}:\\s*$`, "m");
  const start = yaml.search(startRe);
  if (start < 0) return null;
  const after = yaml.slice(start);
  const nextTop = after.search(/\n[A-Z][A-Z_]+:/);
  return nextTop > 0 ? after.slice(0, nextTop) : after;
}

function unquote(v: string): string {
  return v.replace(/^["']|["']$/g, "").trim();
}

// ── CLI smoke ────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const cfg = loadWorkConfig();
  console.log(JSON.stringify(cfg, null, 2));
  process.exit(0);
}
