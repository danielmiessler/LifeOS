/**
 * DossierStore — where a person's dossier lives and how the card reads its Brief (People ISA F13, ISC-99, ISC-100).
 * Kept apart from Dossier.ts so the prompt hook loads only this, never the build.
 *
 * On this Mac only, 0600, outside every repo: ~/.local/state/lifeos/people/dossiers/<id>.md (PEOPLE_DOSSIER_DIR
 * overrides). Never in git, sealed or not.
 * <id> is the first 16 hex characters of sha256(People id), so no name, number or address names a file.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const plainDir = (): string => process.env.PEOPLE_DOSSIER_DIR || join(homedir(), ".local", "state", "lifeos", "people", "dossiers");
export const dossierId = (personId: string): string => createHash("sha256").update(personId).digest("hex").slice(0, 16);
export const plainPath = (personId: string): string => join(plainDir(), `${dossierId(personId)}.md`);
/** A file beside the dossier: the base build an update starts from (.base.md), the copy the last store replaced
 *  (.prev.md), the principal's own words (.principal.md), dates and counts (.state.json). People ISA F14. */
export const sibling = (personId: string, ext: ".base.md" | ".prev.md" | ".principal.md" | ".state.json" | ".claims.json"): string => plainPath(personId).replace(/\.md$/, ext);

/** A dossier's front matter as key and value. */
export function frontOf(md: string): Record<string, string> {
  return Object.fromEntries((md.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "").split("\n").filter((l) => l.includes(":")).map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]));
}

/** The principal's own words about this person, or "" when he has recorded none. Never throws. */
export function principalWords(personId: string): string {
  try {
    const p = sibling(personId, ".principal.md");
    if (!existsSync(p)) return "";
    const s = lstatSync(p);
    return s.isFile() && s.size <= 64_000 ? readFileSync(p, "utf8").trim() : "";
  } catch { return ""; }
}

/** One section's body, headings matched case-insensitively. */
export function sectionOf(md: string, heading: string): string | null {
  const lines = md.split("\n");
  const at = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^\s*## /.test(l)); // the same reading of a heading as the line above, so no heading leaks into a body
  return lines.slice(at + 1, end < 0 ? undefined : end).join("\n").trim();
}

/** Window citations like [W3] or [W3, W12], removed for display. */
export const stripCites = (s: string): string => s.replace(/\s*\[W\d+(?:\s*,\s*W\d+)*\]/g, "");

/** The dossier's Brief as one line, or null when the person has none. Never throws. */
export function dossierBrief(personId: string): string | null {
  try {
    const p = plainPath(personId);
    if (!existsSync(p)) return null;
    const st = lstatSync(p);
    if (!st.isFile() || st.size > 256_000) return null;
    const b = sectionOf(readFileSync(p, "utf8"), "Brief");
    return b ? stripCites(b).replace(/\s+/g, " ").replace(/[<>]/g, "").trim() || null : null;
  } catch { return null; }
}

/** How many dossiers are stored and how fresh they are, as counts and dates only (People ISA ISC-121). */
export interface DossierSummary {
  total: number;
  /** When the newest one was built or updated. */
  newest: string | null;
  /** Dossiers untouched for longer than `quietDays`. Not a fault: one is due only when new texts arrived. */
  quiet: number;
  /** Dossiers whose update was refused three times running. */
  stuck: number;
}

/**
 * The stored dossiers as numbers. A dossier's dates come from its state file, or from the file's own modified time
 * when it has none, so no dossier is opened to count it and no name, id or line of one is returned.
 */
export function dossierSummary(now: number = Date.now(), quietDays = 30, dir: string = plainDir()): DossierSummary {
  let names: string[];
  try { names = readdirSync(dir); } catch { return { total: 0, newest: null, quiet: 0, stuck: 0 }; }
  let total = 0, newest = 0, quiet = 0, stuck = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{16}\.md$/.test(name)) continue;
    let last = NaN, failures = 0;
    try {
      const s = JSON.parse(readFileSync(join(dir, name.replace(/\.md$/, ".state.json")), "utf8")) as { v?: number; base?: { built?: string }; updated?: string; failures?: number };
      if (s?.v === 1 && s.base?.built) {
        last = Math.max(Date.parse(s.base.built), s.updated ? Date.parse(s.updated) : -Infinity);
        failures = typeof s.failures === "number" ? s.failures : 0;
      }
    } catch { /* no state file: the dossier's own modified time stands in */ }
    if (!Number.isFinite(last)) { try { last = statSync(join(dir, name)).mtimeMs; } catch { continue; } }
    total++;
    if (last > newest) newest = last;
    if (now - last > quietDays * 86_400_000) quiet++;
    if (failures >= 3) stuck++;
  }
  return { total, newest: total ? new Date(newest).toISOString() : null, quiet, stuck };
}
