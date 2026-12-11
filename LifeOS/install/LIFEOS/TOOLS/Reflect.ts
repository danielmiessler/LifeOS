#!/usr/bin/env bun
/**
 * @version 1.0.1.6
 * Reflect.ts — the reflection writer. Schema 9.
 *
 * Reflect serializes records under a consistent schema (F3/F4), keeping the JSONL readable by the algorithm loop.
 *
 * `within_budget` and `spend.verdict` are null because the SpendAuditor no longer writes audit records (public issue #2673).
 * The fields stay in schema 9 for existing readers. The `spend` object records dispatch telemetry.
 *
 * Schema 9 requires a `reflection` field for self-critique. Operational notes stay in `notes`.
 *
 * Usage:
 *   bun Reflect.ts --session <id> --slug <slug> --reflection "..."
 *                  [--iteration N] [--claims ISC-1,ISC-2] [--evidence bun-test,curl]
 *                  [--deploys v1.2.0] [--work-kind feature-build]
 *                  [--context-sufficient true|false] [--notes "..."]
 *                  [--dry-run]
 *
 * Exit codes: 0 appended (or dry-run valid) · 1 validation failure, nothing
 * written. A malformed record is never appended — that is the corpus gate.
 */

import { existsSync, appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

const LIFEOS = getLifeosDir();
const REFLECTIONS = join(LIFEOS, "MEMORY", "LEARNING", "REFLECTIONS", "algorithm-reflections.jsonl");
const SUBAGENT_EVENTS = join(LIFEOS, "MEMORY", "OBSERVABILITY", "subagent-events.jsonl");

const SCHEMA = 9;

export interface SpendFacts {
  /** Retired with SpendAuditor (#2673): always null. Kept so schema 9 records keep their shape. */
  verdict: "match" | "underspend" | "overspend" | null;
  verdict_confidence: number | null;
  /** Agent dispatches observed for this session. */
  dispatches: number;
  /** model -> count, so rung mix is auditable after the fact. */
  rung_mix: Record<string, number>;
}

export interface Reflection {
  schema: 9;
  ts: string;
  session_id: string;
  slug: string;
  iteration: number;
  work_kind: string | null;
  claims_closed: string[];
  evidence_classes: string[];
  deploys: string[];
  /** Retired (#2673): always null, never caller-supplied. null means unmeasured, not pass. */
  within_budget: boolean | null;
  spend: SpendFacts;
  context_sufficient: boolean | null;
  /** The self-critique channel (Q1–Q3 lineage): what a smarter run would have done. Required. */
  reflection: string;
  notes: string | null;
}

/** Read a JSONL file, skipping unparseable lines rather than throwing. */
function readJsonl(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  const out: Record<string, unknown>[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* tolerate; the writer gates new rows */ }
  }
  return out;
}

/**
 * Dispatch telemetry for a session: the numbers come from what the system observed, not from what the run says
 * about itself. The SpendAuditor verdict join is retired (#2673): its source has had no writer since 2026-09-21.
 */
export function deriveSpend(sessionId: string): SpendFacts {
  const rung_mix: Record<string, number> = {};
  let dispatches = 0;
  for (const e of readJsonl(SUBAGENT_EVENTS)) {
    if (e.session_id !== sessionId) continue;
    if (e.event !== "subagent_start") continue;
    dispatches++;
    const m = (e.subagent_model as string) ?? "inherited";
    rung_mix[m] = (rung_mix[m] ?? 0) + 1;
  }

  return { verdict: null, verdict_confidence: null, dispatches, rung_mix };
}

/**
 * within_budget is retired (public issue #2673, @drpaulobernardy): its only source, SpendAuditor's spend-audit.jsonl,
 * was cut on 2026-09-21, so nothing measures spend per session. Always null: an unmeasured run never reads as a pass or a fail.
 */
export function deriveWithinBudget(_spend: SpendFacts): null {
  return null;
}

/**
 * Read the iteration number from an ISA file's frontmatter (PR #2122).
 * Returns the iteration number or 1 if not found.
 */
export function isaIteration(isaPath: string): number {
  try {
    if (!existsSync(isaPath)) return 1;
    const head = readFileSync(isaPath, "utf-8").substring(0, 600);
    const iterMatch = head.match(/^iteration:\s*(\d+)/m);
    if (iterMatch) return parseInt(iterMatch[1], 10);
    // Legacy: check for revision key
    const revMatch = head.match(/^revision:\s*(\d+)/m);
    if (revMatch) return parseInt(revMatch[1], 10);
  } catch { /* default to 1 */ }
  return 1;
}

/** Schema-8 shape gate. Returns the list of problems; empty means valid. */
export function validate(r: Partial<Reflection>): string[] {
  const errs: string[] = [];
  if (r.schema !== SCHEMA) errs.push(`schema must be ${SCHEMA}`);
  for (const f of ["ts", "session_id", "slug"] as const) {
    if (typeof r[f] !== "string" || !r[f]) errs.push(`${f} must be a non-empty string`);
  }
  // Number.isFinite, not just typeof: `Number("x")` is NaN, which is typeof
  // "number" and fails every comparison, so `NaN < 0` waved it through — and
  // JSON.stringify then wrote it as `null` into the corpus this gate protects.
  // ported from public PR #1737, @elhoim
  if (typeof r.iteration !== "number" || !Number.isFinite(r.iteration) || r.iteration < 0) errs.push("iteration must be a non-negative number");
  for (const f of ["claims_closed", "evidence_classes", "deploys"] as const) {
    if (!Array.isArray(r[f])) errs.push(`${f} must be an array`);
    else if ((r[f] as unknown[]).some((x) => typeof x !== "string")) errs.push(`${f} must contain only strings`);
  }
  if (!(r.within_budget === true || r.within_budget === false || r.within_budget === null)) {
    errs.push("within_budget must be true|false|null");
  }
  if (!r.spend || typeof r.spend !== "object") errs.push("spend facts missing");
  if (!(r.context_sufficient === true || r.context_sufficient === false || r.context_sufficient === null)) {
    errs.push("context_sufficient must be true|false|null");
  }
  if (typeof r.reflection !== "string" || !r.reflection.trim()) {
    errs.push("reflection must be a non-empty string — what would a smarter run have done (--reflection)");
  }
  // The record must survive a round trip, or it poisons the corpus for jq.
  try {
    const s = JSON.stringify(r);
    if (s.includes("\n")) errs.push("record contains a raw newline");
    JSON.parse(s);
  } catch (e) {
    errs.push(`record is not serializable: ${e instanceof Error ? e.message : String(e)}`);
  }
  return errs;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const list = (name: string): string[] =>
  (arg(name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);

function tri(name: string): boolean | null {
  const v = arg(name);
  if (v === "true") return true;
  if (v === "false") return false;
  return null;
}

if (import.meta.main) {
  const session_id = arg("session");
  const slug = arg("slug");
  if (!session_id || !slug) {
    console.error("Reflect.ts: --session and --slug are required");
    process.exit(1);
  }
  if (process.argv.includes("--within-budget")) {
    console.error("Reflect.ts: within_budget is retired (always null since SpendAuditor was cut) and cannot be supplied (F3/C11).");
    process.exit(1);
  }

  const spend = deriveSpend(session_id);
  const record: Reflection = {
    schema: SCHEMA,
    ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    session_id,
    slug,
    iteration: Number(arg("iteration") ?? isaIteration(join(getLifeosDir(), "MEMORY", "WORK", slug, "ISA.md"))), // PR #2122, @pai-scaffolde
    work_kind: arg("work-kind") ?? null,
    claims_closed: list("claims"),
    evidence_classes: list("evidence"),
    deploys: list("deploys"),
    within_budget: deriveWithinBudget(spend),
    spend,
    context_sufficient: tri("context-sufficient"),
    reflection: (arg("reflection") ?? "").trim(),
    notes: arg("notes") ?? null,
  };

  const errs = validate(record);
  if (errs.length) {
    console.error("Reflect.ts: record REJECTED, nothing appended:");
    for (const e of errs) console.error(`  - ${e}`);
    process.exit(1);
  }

  const line = JSON.stringify(record);
  if (process.argv.includes("--dry-run")) {
    console.log(line);
    process.exit(0);
  }
  // ported from public PR #1737, @elhoim — appendFileSync does not create parents,
  // so the very first reflection on a fresh install threw instead of writing.
  mkdirSync(dirname(REFLECTIONS), { recursive: true });
  appendFileSync(REFLECTIONS, line + "\n", "utf8");
  console.log(`✅ reflection appended · within_budget=null (retired) · dispatches=${spend.dispatches}`);
}
