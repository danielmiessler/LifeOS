/**
 * Work board config loader (Work ISA F0, ISC-1, ISC-2, ISC-3, ISC-61).
 *
 * Generic code, personal data: the repo comes only from USER/WORK/work_repo.json (through the existing
 * hooks/lib/work-config.ts loader, which also proves the repo private), the dispatch label is built from the DA name
 * in the identity file, and approved labelers and limits come from USER/WORK/dispatch.json. Nothing here names a
 * person, a repo or a DA.
 *
 * @version 1.0.0.0
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLifeosDir } from "../../../hooks/lib/paths";
import { getDAName } from "../../../hooks/lib/identity";
import { loadWorkConfig, REPO_JSON_PATH } from "../../../hooks/lib/work-config";

export { REPO_JSON_PATH };

export const DISPATCH_JSON_PATH = join(getLifeosDir(), "USER", "WORK", "dispatch.json");

/** The label that marks a card as the DA's: `<da-name>-can-take`, the DA name lowercased with runs of other characters as `-`. */
export function dispatchLabel(daName: string = getDAName()): string {
  const slug = daName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) throw new Error("DA name is empty; cannot build the dispatch label");
  return `${slug}-can-take`;
}

export interface RepoBinding {
  enabled: boolean;
  repo: string | null;
  reason?: string;
}

/** The bound repo, read through the work-config loader (work_repo.json + live private check). Never throws. */
export function loadRepoBinding(loader: typeof loadWorkConfig = loadWorkConfig): RepoBinding {
  try {
    const c = loader();
    if (!c.enabled || !c.repo) return { enabled: false, repo: null, reason: c.reason ?? "work config disabled" };
    return { enabled: true, repo: c.repo };
  } catch (e) {
    return { enabled: false, repo: null, reason: `work config failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export interface DispatchLimits {
  approvedLabelers: string[];
  maxWorkers: number;
  maxAttempts: number;
  staleAfterMinutes: number;
  maxRunsPerCard: number;
  maxRunsPerDay: number;
  deadManMinutes: number;
  decompositionDepth: number;
}

export type DispatchConfig = ({ enabled: true } & DispatchLimits) | { enabled: false; reason: string };

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NUMERIC_KEYS = [
  "maxWorkers", "maxAttempts", "staleAfterMinutes", "maxRunsPerCard", "maxRunsPerDay", "deadManMinutes", "decompositionDepth",
] as const;

/**
 * Load dispatch.json. A missing file means dispatch is off (ISC-61); a malformed one also means off, with the reason,
 * because a half-read safety config must never switch dispatch on. The board still renders either way (ISC-62).
 */
export function loadDispatchConfig(path: string = DISPATCH_JSON_PATH): DispatchConfig {
  if (!existsSync(path)) return { enabled: false, reason: "dispatch.json missing" };
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    return { enabled: false, reason: `dispatch.json unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!raw || typeof raw !== "object") return { enabled: false, reason: "dispatch.json is not an object" };
  const labelers = raw.approvedLabelers;
  if (!Array.isArray(labelers) || labelers.length === 0 || !labelers.every((l: unknown) => typeof l === "string" && LOGIN.test(l))) {
    return { enabled: false, reason: "dispatch.json approvedLabelers must be a non-empty list of GitHub logins" };
  }
  const out: Record<string, number> = {};
  for (const k of NUMERIC_KEYS) {
    const v = raw[k];
    if (!Number.isInteger(v) || v < 1) return { enabled: false, reason: `dispatch.json ${k} must be a positive integer` };
    out[k] = v;
  }
  return { enabled: true, approvedLabelers: [...labelers], ...(out as Omit<DispatchLimits, "approvedLabelers">) };
}
