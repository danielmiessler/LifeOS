/**
 * Estate — the one reader of the estate risk register file (Cassandra ISA ISC-5).
 *
 * The ThreatModel skill's RiskRegister.ts writes `risk-register.json`; everything else reads it through
 * here, so the file has one parser and its path is named in one place. This module imports nothing from
 * Cassandra or Achilles, so lower layers (Achilles, TelosRisks) can use it without an import cycle.
 *
 * @version 1.0.0.0
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getClaudeDir } from "../TOOLS/Paths";

/** The estate register's folder: THREATMODEL_DATA_DIR, else the install's USER tree. Resolved per call so tests can set it late. */
export const estateDir = (): string => process.env.THREATMODEL_DATA_DIR ?? join(getClaudeDir(), "LIFEOS/USER/SECURITY/THREATMODEL");

/** The register file inside a folder (default: estateDir()). */
export const estatePath = (dir: string = estateDir()): string => join(dir, "risk-register.json");

export type EstateRead<T> =
  | { state: "ok"; updated: string | null; risks: T[]; mtimeMs: number }
  | { state: "absent" }
  | { state: "error"; error: string };

/**
 * Read the register. A missing file is `absent`; an unreadable or malformed one is `error`, never an empty list,
 * so a broken file can never read as "no risks". The legacy bare-array shape is accepted.
 */
export function readEstate<T = Record<string, unknown>>(path: string = estatePath()): EstateRead<T> {
  if (!existsSync(path)) return { state: "absent" };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const risks = Array.isArray(raw) ? raw : (raw as { risks?: unknown }).risks;
    if (!Array.isArray(risks)) return { state: "error", error: "risk-register.json has no risks array" };
    const updated = !Array.isArray(raw) && typeof (raw as { updated?: unknown }).updated === "string" ? ((raw as { updated: string }).updated) : null;
    return { state: "ok", updated, risks: risks as T[], mtimeMs: statSync(path).mtimeMs };
  } catch (e) {
    return { state: "error", error: e instanceof Error ? e.message : String(e) };
  }
}
