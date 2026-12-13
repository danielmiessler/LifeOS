/**
 * CheckScope — the one list of trees under the config root that no /ic checker reads as this install's own system.
 * Every checker that walks the tree (IntegrityCheck, ReferenceCheck, SkillHygieneGate, CodeDataBoundary, ProseInCode)
 * imports it, so a tree added here leaves every scan at once instead of one checker at a time (public issue #3298).
 *
 * Each entry is a copy or a payload someone else owns:
 *   skills/LifeOS/install     the installer payload install.sh stages: upstream's copy of the tree for the next install
 *   skills/synced             claude.ai skill sync, vendor-owned and rewritten every sync (public issue #2683)
 *   skills/.trash             where the harness moves a retired synced skill (public issue #3220)
 *   .lifeos-overlay-backups   the updater's backed-up files (OverlaySystem.ts)
 *   .lifeos-skill-backups     install.sh's prior LifeOS skill (public issue #3289)
 *   .retired-<ts>             the updater's retired install paths, at the config root only
 * What ships is still scanned: the release export runs its own deny-list scan over the payload it builds.
 */
import { sep } from "node:path";

/** Root-relative directories, forward slashes, no trailing slash. */
export const OUT_OF_SCOPE_DIRS: readonly string[] = [
  "skills/LifeOS/install",
  "skills/synced",
  "skills/.trash",
  ".lifeos-overlay-backups",
  ".lifeos-skill-backups",
];

/** Config-root directory names matched by prefix (the updater stamps each with a time). */
export const OUT_OF_SCOPE_ROOT_PREFIXES: readonly string[] = [".retired-"];

/** The installer payload directory, root-relative. */
export const INSTALL_PAYLOAD_DIR = "skills/LifeOS/install";

/** A root-relative path in forward-slash form, or null for one outside the root. */
function normalize(rel: string): string | null {
  const p = rel.split(sep).join("/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (p === "" || p === "." || p === ".." || p.startsWith("../") || p.startsWith("/")) return null;
  return p;
}

/** Whether a root-relative path (file or directory) is inside a tree no checker scans. */
export function isOutOfScope(rel: string): boolean {
  const p = normalize(rel);
  if (p === null) return false;
  if (OUT_OF_SCOPE_DIRS.some((d) => p === d || p.startsWith(d + "/"))) return true;
  const top = p.split("/")[0]!;
  return OUT_OF_SCOPE_ROOT_PREFIXES.some((pre) => top.length > pre.length && top.startsWith(pre));
}

/**
 * ripgrep exclusion globs for a search run from `base` (a root-relative directory such as "skills"): every
 * out-of-scope tree below it, anchored to the search root.
 */
export function outOfScopeRgGlobs(base: string): string[] {
  const b = normalize(base);
  if (b === null) return [];
  return OUT_OF_SCOPE_DIRS.filter((d) => d.startsWith(b + "/")).map((d) => `!/${d.slice(b.length + 1)}/**`);
}
