#!/usr/bin/env bun
/**
 * Timings.ts — where a run's minutes go: one record per attempt at <run>/Out/timings.json.
 *
 *   bun Timings.ts --run <slug|dir> [--json]     print the record (stage seconds, wall time, budget verdict)
 *
 * Ingest starts an attempt (beginAttempt); each stage after it adds its row (recordStage). Run.ts records the stages
 * it runs from its own process, so there is one writer at a time; a write is read, merge, temp file, rename. A
 * pipeline started part-way (Run.ts --from) begins its own attempt with `resumed: true`, and a row recorded with no
 * attempt on disk starts one the same way, so a resumed run's wall time is never read as the whole pipeline's.
 *
 * Shape: { version: 1, slug, startedAt, stages: { [stage]: { startedAt, endedAt, seconds, code, detail? } },
 *          wallSeconds, budgetSeconds: 600, complete, withinBudget, resumed }
 * wallSeconds runs from the attempt's start to the latest stage end; the budget is ingest start to a verified mp4 on the
 * reference Mac (Voice.md § Speed). The verdict is only given for a complete attempt: it holds an ingest row and a
 * verify row and every stage in it exited 0. Anything else is `complete: false`, and withinBudget is false with it.
 * Run.ts continues the attempt Ingest began only when it holds nothing but the ingest row and that row ended within
 * INGEST_FRESH_MS (continuesIngest); every other run begins its own resumed attempt.
 */
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { argValue, hasFlag, resolveRunDir, runPaths } from "./Lib.ts";

export const BUDGET_SECONDS = 600;
/** Every stage a run can time, across the essay, page and concept pipelines. */
export const TIMED_STAGES = ["ingest", "clean", "align", "map", "storyboard", "scenes", "plan", "direct", "meaning", "narrate", "score", "lint", "capture", "build", "verify", "eval", "thumbnail", "describe"] as const;
export type TimedStage = (typeof TIMED_STAGES)[number];
/** A stage may start this long before the attempt's recorded start (clock rounding between processes). */
const CLOCK_SLACK_MS = 1000;

export interface StageTiming { startedAt: string; endedAt: string; seconds: number; code: number; detail?: string }
export interface Timings {
  version: 1;
  slug: string;
  startedAt: string;
  stages: Partial<Record<TimedStage, StageTiming>>;
  wallSeconds: number;
  budgetSeconds: number;
  /** Ingest and verify are recorded and every stage exited 0: only then does withinBudget carry a verdict. */
  complete: boolean;
  withinBudget: boolean;
  resumed: boolean;
}

/** How long after ingest ends a whole Run.ts still continues its attempt. */
export const INGEST_FRESH_MS = 5 * 60_000;

/** Whether a Run.ts starting at `now` continues the current attempt: a whole run, right after an ingest that is the attempt's only row. */
export function continuesIngest(t: Timings | null, now: number, partial: boolean): boolean {
  if (partial || !t || t.resumed) return false;
  const rows = Object.keys(t.stages);
  return rows.length === 1 && rows[0] === "ingest" && now - Date.parse(t.stages.ingest!.endedAt) <= INGEST_FRESH_MS;
}

/** Whether an attempt can carry a budget verdict: ingest and verify recorded, every stage exited 0. */
const completeAttempt = (t: Pick<Timings, "stages">): boolean => !!t.stages.ingest && !!t.stages.verify && Object.values(t.stages).every((s) => s!.code === 0);

export const timingsPath = (runDir: string): string => join(runPaths(runDir).out, "timings.json");
const isStage = (s: string): s is TimedStage => (TIMED_STAGES as readonly string[]).includes(s);
const round1 = (s: number) => Math.round(s * 10) / 10;

function runSlug(runDir: string): string {
  const meta = runPaths(runDir).meta;
  invariant(existsSync(meta), `${meta} missing: a run is timed only once it has a run.json`);
  const slug = (JSON.parse(readFileSync(meta, "utf8")) as { slug?: unknown }).slug;
  invariant(typeof slug === "string" && slug.length > 0, `${meta} has no slug`);
  return slug;
}

function save(runDir: string, t: Timings): void {
  invariant(t.version === 1 && t.slug === runSlug(runDir), `timings slug ${t.slug} is not this run's (${runSlug(runDir)})`);
  invariant(Object.keys(t.stages).every(isStage), "timings hold only known stages");
  invariant(t.complete === completeAttempt(t), "timings say complete exactly when ingest and verify are recorded and every stage exited 0");
  invariant(Number.isFinite(t.wallSeconds) && t.wallSeconds >= 0 && t.withinBudget === (t.complete && t.wallSeconds <= t.budgetSeconds), "timings wall time and budget verdict agree");
  const path = timingsPath(runDir);
  mkdirSync(runPaths(runDir).out, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(t, null, 2) + "\n");
  renameSync(tmp, path);
}

export function readTimings(runDir: string): Timings | null {
  const path = timingsPath(runDir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Timings) : null;
}

/** Start a fresh attempt's record, replacing any earlier one. Ingest calls it; Run.ts --from calls it with resumed. */
export function beginAttempt(runDir: string, o: { now?: number; resumed?: boolean } = {}): Timings {
  const t: Timings = { version: 1, slug: runSlug(runDir), startedAt: new Date(o.now ?? Date.now()).toISOString(), stages: {}, wallSeconds: 0, budgetSeconds: BUDGET_SECONDS, complete: false, withinBudget: false, resumed: o.resumed ?? false };
  save(runDir, t);
  return t;
}

/** Add (or replace) one stage's row in the current attempt and recompute the wall time and budget verdict. */
export function recordStage(runDir: string, stage: string, r: { startedAt: number; endedAt: number; code: number; detail?: string }): Timings {
  invariant(isStage(stage), `unknown stage "${stage}" (known: ${TIMED_STAGES.join(", ")})`);
  invariant(Number.isFinite(r.startedAt) && Number.isFinite(r.endedAt) && r.endedAt >= r.startedAt, `${stage}: endedAt must not precede startedAt`);
  invariant(Number.isInteger(r.code), `${stage}: exit code must be an integer`);
  const slug = runSlug(runDir);
  const current = readTimings(runDir);
  invariant(!current || current.slug === slug, `${timingsPath(runDir)} belongs to run ${current?.slug}, not ${slug}`);
  const t: Timings = current ?? { version: 1, slug, startedAt: new Date(r.startedAt).toISOString(), stages: {}, wallSeconds: 0, budgetSeconds: BUDGET_SECONDS, complete: false, withinBudget: false, resumed: true };
  const attemptStart = Date.parse(t.startedAt);
  invariant(r.startedAt >= attemptStart - CLOCK_SLACK_MS, `${stage} started before this attempt (${t.startedAt}): begin a new attempt first`);
  t.stages[stage] = { startedAt: new Date(r.startedAt).toISOString(), endedAt: new Date(r.endedAt).toISOString(), seconds: round1((r.endedAt - r.startedAt) / 1000), code: r.code, ...(r.detail ? { detail: r.detail } : {}) };
  const lastEnd = Math.max(...Object.values(t.stages).map((s) => Date.parse(s!.endedAt)));
  t.wallSeconds = round1(Math.max(0, lastEnd - attemptStart) / 1000);
  t.complete = completeAttempt(t);
  t.withinBudget = t.complete && t.wallSeconds <= t.budgetSeconds;
  save(runDir, t);
  return t;
}

/** The record as lines: each stage in start order, then wall time against the budget. */
export function timingsSummary(runDir: string): string {
  const t = readTimings(runDir);
  if (!t) return `no timings at ${timingsPath(runDir)}`;
  const rows = Object.entries(t.stages).sort((a, b) => Date.parse(a[1]!.startedAt) - Date.parse(b[1]!.startedAt))
    .map(([s, v]) => `  ${s.padEnd(11)} ${v!.seconds.toFixed(1).padStart(7)} s  +${((Date.parse(v!.startedAt) - Date.parse(t.startedAt)) / 1000).toFixed(1)} s${v!.code ? `  exit ${v!.code}` : ""}${v!.detail ? `  ${v!.detail}` : ""}`);
  const failed = Object.entries(t.stages).filter(([, v]) => v!.code !== 0).map(([s]) => s);
  const why = !t.stages.ingest ? "no ingest in this attempt" : failed.length ? `${failed.join(", ")} failed` : !t.stages.verify ? "not verified yet" : "";
  const verdict = (t.complete ?? completeAttempt(t)) ? `${t.withinBudget ? "within" : "OVER"} the ${t.budgetSeconds} s budget` : `no budget verdict (${why})`;
  return [`${t.slug} · attempt ${t.startedAt}${t.resumed ? " (resumed)" : ""}`, ...rows, `  wall        ${t.wallSeconds.toFixed(1).padStart(7)} s  ${verdict}`].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2), run = argValue(argv, "--run");
  if (!run) { console.error("usage: Timings.ts --run <slug|dir> [--json]"); process.exit(2); }
  const dir = resolveRunDir(run);
  console.log(hasFlag(argv, "--json") ? JSON.stringify(readTimings(dir), null, 2) : timingsSummary(dir));
}
