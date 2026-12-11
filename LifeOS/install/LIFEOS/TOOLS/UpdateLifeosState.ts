#!/usr/bin/env bun
/**
 * @version 1.0.6.2
 *
 * 1.0.6.0: a dimension with no measured or coverage source writes `pct: null`; the TBD score
 *          lives only in `articulation_pct` (Loop ISA ISC-60).
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * UpdateLifeosState — Writes LIFEOS_STATE.json with per-dimension pct scores read by
 * the Pulse TELOS dimension bars (Observability buildDimensionsFromIdealState), the
 * Vigil telos adapter and Advocate, and Prioritize. (The statusline STATE strip reads
 * USER/STATE/current.json, not this file.)
 *
 * Pct semantics:
 *   - If the ideal-state loop has measured bound target rows for the dimension
 *     (`IdealState.ts reconcile`), pct = mean progress of those rows × 100.
 *   - If `CURRENT_STATE/<DIM>.md` exists with `status: have|partial|missing`
 *     rows, pct = (have + 0.5 × partial) / total × 100 — real coverage.
 *   - Else pct is null: nothing measures the dimension, and every reader draws a
 *     dash, never a number.
 *
 * Every dimension also carries `articulation_pct`, IDEAL_STATE articulation
 * completeness, `100 - (TBD markers × 10)` clamped 0..100: whether the principal
 * has said what "good" looks like. It is never a pct, because a fully written
 * ideal with nothing measuring it used to read as 100% done.
 *
 * Reads:  LIFEOS/USER/TELOS/IDEAL_STATE/<DIM>.md (target articulation)
 *         LIFEOS/USER/TELOS/CURRENT_STATE/<DIM>.md (actual coverage, when present)
 * Writes: LIFEOS/USER/TELOS/LIFEOS_STATE.json
 *
 * Template-style: works on any user's LifeOS install — no hardcoded paths,
 * no principal-specific names. Fresh installs land every dimension at null until the
 * principal binds a measurement or fills CURRENT_STATE coverage.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/UpdateLifeosState.ts
 *   bun ~/.claude/LIFEOS/TOOLS/UpdateLifeosState.ts --json
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { homedir } from "node:os";
import { invariant } from "./Invariant";
import { getLifeosDir } from "./Paths";
import { readJson, statePath } from "../IDEALSTATE/Store";
import type { ReconcileReport } from "../IDEALSTATE/Reconcile"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = getLifeosDir();
const IDEAL_DIR = join(LIFEOS_DIR, "USER", "TELOS", "IDEAL_STATE");
const CURRENT_DIR = join(LIFEOS_DIR, "USER", "TELOS", "CURRENT_STATE");
const STATE_FILE = join(LIFEOS_DIR, "USER", "TELOS", "LIFEOS_STATE.json");

// `file` is the IDEAL_STATE name. CURRENT_STATE names can differ for two dimensions: the
// shipped template carries MONEY.md and RELATIONSHIPS.md, and an install may name them
// FINANCIAL.md and SOCIAL.md, so `current` lists both and the first one that exists is read.
const DIMENSIONS = [
  { id: "health",         file: "HEALTH.md",         current: ["HEALTH.md"] },
  { id: "money",          file: "MONEY.md",          current: ["FINANCIAL.md", "MONEY.md"] },
  { id: "freedom",        file: "FREEDOM.md",        current: ["FREEDOM.md"] },
  { id: "creative",       file: "CREATIVE.md",       current: ["CREATIVE.md"] },
  { id: "relationships",  file: "RELATIONSHIPS.md",  current: ["SOCIAL.md", "RELATIONSHIPS.md"] },
  { id: "rhythms",        file: "RHYTHMS.md",        current: ["RHYTHMS.md"] },
  { id: "infrastructure", file: "INFRASTRUCTURE.md", current: ["INFRASTRUCTURE.md"] },
] as const;

type DimensionId = (typeof DIMENSIONS)[number]["id"];

interface DimensionState {
  pct: number | null;
  articulation_pct?: number | null;
  tbd_count: number;
  last_updated: string | null;
  source_file: string;
}

interface LifeosState {
  generated_at: string;
  dimensions: Record<DimensionId, DimensionState>;
}

function readFrontmatterField(content: string, key: string): string | null {
  if (!content.startsWith("---")) return null;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return null;
  const fm = content.slice(3, end);
  const m = fm.match(new RegExp(`^${key}:[ \\t]*([^\\r\\n]+)`, "m"));
  return m ? m[1].trim().replace(/^["']|["']$/g, "") : null;
}

function readFrontmatterDate(content: string): string | null {
  return readFrontmatterField(content, "last_updated");
}

// The shipped scaffold carries `provenance: template`; it is not captured
// state and must never score as a number (a template CURRENT file computed
// 0%, a template IDEAL file 70%, both rendered as real coverage on a fresh
// install). (public issues #2049, #2050, @lgertel; #1960, @hjbrandt)
function isTemplate(content: string, kind: "current" | "ideal"): boolean {
  if (readFrontmatterField(content, "provenance") !== "template") return false;
  const by = readFrontmatterField(content, "last_updated_by");
  if (by && by !== "bootstrap-template") return false;
  const reviewer = readFrontmatterField(content, "last_reviewed_by");
  if (!reviewer || reviewer === "bootstrap-template") return true;

  // Older interviews stamped the review without changing the bootstrap write marker.
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  const banner = /^\s*>\s*(?:🎯\s*)?SAMPLE TEMPLATE\b/m.test(body);
  if (kind === "current") return banner && !/\bstatus:\s*(?:have|partial)\b/.test(body);
  return banner || /\(sample\)/i.test(body);
}

function computeFromCurrent(files: readonly string[]): DimensionState | null {
  const file = files.find((f) => existsSync(join(CURRENT_DIR, f)));
  if (!file) return null;
  const path = join(CURRENT_DIR, file);
  const content = readFileSync(path, "utf-8");
  if (isTemplate(content, "current")) return null; // not captured: fall through to unmeasured
  const have    = (content.match(/\bstatus:\s*have\b/g)    || []).length;
  const partial = (content.match(/\bstatus:\s*partial\b/g) || []).length;
  const missing = (content.match(/\bstatus:\s*missing\b/g) || []).length;
  // Fail loud on unrecognized status keywords (public issue #1509): a synonym
  // like `status: populated` used to silently count as nothing, so a fully
  // populated file computed as 0% coverage with no signal anything was wrong.
  const RECOGNIZED = new Set(["have", "partial", "missing"]);
  const unrecognized = [...content.matchAll(/\bstatus:\s*([A-Za-z][\w-]*)/g)]
    .map((m) => m[1]!.toLowerCase())
    .filter((kw) => !RECOGNIZED.has(kw));
  if (unrecognized.length > 0) {
    const uniq = [...new Set(unrecognized)].join(", ");
    process.stderr.write(
      `[UpdateLifeosState] WARNING: ${file} has ${unrecognized.length} unrecognized status keyword(s) (${uniq}) — ` +
      `only have/partial/missing count toward coverage, so the reported percentage is wrong until fixed.\n`,
    );
  }
  const total = have + partial + missing;
  if (total === 0) return null;
  const pct = Math.round(((have + 0.5 * partial) / total) * 100);
  return {
    pct,
    tbd_count: missing,
    last_updated: readFrontmatterDate(content),
    source_file: `CURRENT_STATE/${file}`,
  };
}

interface Articulation {
  articulation_pct: number | null;
  tbd_count: number;
  last_updated: string | null;
  source_file: string;
}

/** How fully IDEAL_STATE/<file> says what "good" is. Never a measurement of reality. */
function articulationOf(file: string): Articulation {
  const path = join(IDEAL_DIR, file);
  if (!existsSync(path)) {
    return { articulation_pct: null, tbd_count: 0, last_updated: null, source_file: file };
  }
  const content = readFileSync(path, "utf-8");
  const tbd_count = (content.match(/\bTBD\b/g) || []).length;
  // Template articulation is "not captured": null, never 100 - TBDs.
  const articulation_pct = isTemplate(content, "ideal") ? null : Math.max(0, Math.min(100, 100 - tbd_count * 10));
  return { articulation_pct, tbd_count, last_updated: readFrontmatterDate(content), source_file: `IDEAL_STATE/${file}` };
}

/** Measured progress from the ideal-state loop's latest reconcile, when it bound rows in this dimension. */
function computeFromReconcile(file: string, report: ReconcileReport | null, art: Articulation): DimensionState | null {
  const rows = (report?.rows ?? []).filter((r) => r.file === file && typeof r.progress === "number");
  if (rows.length === 0) return null;
  const pct = Math.round((rows.reduce((s, r) => s + (r.progress as number), 0) / rows.length) * 100);
  return { pct, tbd_count: art.tbd_count, last_updated: art.last_updated, source_file: `reconcile:IDEAL_STATE/${file}` };
}

/** Measured progress, else real coverage, else unmeasured (pct null). Articulation rides along on its own field. */
function computeState(file: string, current: readonly string[], report: ReconcileReport | null): DimensionState {
  const art = articulationOf(file);
  const measured = computeFromReconcile(file, report, art) ?? computeFromCurrent(current);
  if (measured) return { ...measured, articulation_pct: art.articulation_pct };
  return { pct: null, articulation_pct: art.articulation_pct, tbd_count: art.tbd_count, last_updated: art.last_updated, source_file: art.source_file };
}

/** A pct is only ever a measurement: one sourced from IDEAL_STATE alone is an impossible state. */
const isMeasuredSource = (source: string): boolean => source.startsWith("reconcile:") || source.startsWith("CURRENT_STATE/");

function build(): LifeosState {
  const dimensions = {} as Record<DimensionId, DimensionState>;
  const report = readJson<ReconcileReport | null>(statePath("reconcile.json"), null);
  for (const d of DIMENSIONS) {
    dimensions[d.id] = computeState(d.file, d.current, report);
  }
  return {
    generated_at: new Date().toISOString(),
    dimensions,
  };
}

function main(): void {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log("usage: bun UpdateLifeosState.ts [--json]   rewrites LIFEOS_STATE.json");
    return;
  }
  const state = build();
  for (const d of DIMENSIONS) {
    const s = state.dimensions[d.id];
    const inRange = (v: number | null | undefined) => v === null || v === undefined || (Number.isInteger(v) && v >= 0 && v <= 100);
    invariant(inRange(s.pct), `${d.id} pct must be null or 0..100, got ${s.pct}`);
    invariant(inRange(s.articulation_pct), `${d.id} articulation_pct must be null or 0..100, got ${s.articulation_pct}`);
    invariant(s.pct === null || isMeasuredSource(s.source_file), `${d.id} carries pct ${s.pct} from ${s.source_file}, which measures nothing`);
  }
  const dir = dirname(STATE_FILE);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(state, null, 2));
  } else {
    console.log(`LIFEOS_STATE.json updated: ${STATE_FILE}`);
    for (const d of DIMENSIONS) {
      const s = state.dimensions[d.id];
      const pctStr = s.pct === null ? "—" : `${s.pct}%`;
      console.log(`  ${d.id.padEnd(14)} ${pctStr.padStart(5)}  (${s.tbd_count} TBDs, updated ${s.last_updated ?? "unknown"})`);
    }
  }
}

main();
