/**
 * What a run's own checks (the run record's `checks`, TOOLS/lib/WorkerRun.ts fleetChecks) tell the people reading a
 * failure, an escalation, the digest or a PR: which test files failed, the output each failed check ended with, which
 * failing files failed on the base commit too, and which passed alone both on the base and on the change. Pure.
 */
import { safeDataName } from "../jobs/check-recipe";
import type { Evidence, HeadRerun } from "./ledger";

type Reported = { source?: unknown; command?: unknown; outcome?: unknown; tail?: unknown; failing?: unknown; preexisting?: unknown; flaky?: unknown;
  changed_scripts?: unknown; base_rerun?: unknown; head_rerun?: unknown; test_data?: unknown };

const MAX_NAMED = 10;
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
const failed = (c: Reported) => c.outcome === "fail" || c.outcome === "timeout";
const listed = (files: string[]) =>
  files.length > MAX_NAMED ? `${files.slice(0, MAX_NAMED).join(", ")} and ${files.length - MAX_NAMED} more` : files.join(", ");

/** The checks Fleet ran itself, from a run result's `checks`. */
export const fleetRan = (checks: unknown): Reported[] =>
  (Array.isArray(checks) ? checks : []).filter((c): c is Reported => !!c && typeof c === "object" && (c as Reported).source === "fleet");

/** The test files the failed checks named, as a clause for a failure reason, or "" when they named none. */
export function failingNamed(checks: Reported[]): string {
  const files = [...new Set(checks.filter(failed).flatMap(c => strings(c.failing)))];
  return files.length ? `; failing test files: ${listed(files)}` : "";
}

/** The data set the checks lacked, when that is all that kept them from passing. */
export function lackedTestData(checks: Reported[]): string | undefined {
  const unclean = checks.filter(c => c.outcome !== "pass" && c.outcome !== "partial" && c.outcome !== "not-applicable");
  return unclean.length && unclean.every(c => safeDataName(c.test_data)) ? unclean[0]!.test_data as string : undefined;
}

/** Each failed check's output tail, as the ledger keeps it with the failed attempt. */
export function failedOutput(checks: Reported[]): Evidence[] {
  return checks.filter(c => failed(c) && typeof c.tail === "string" && c.tail.length > 0).slice(0, MAX_NAMED)
    .map(c => ({ command: `${String(c.command)} ${String(c.outcome)}`, output: c.tail as string }));
}

const baseCommit = (checks: Reported[]) => checks.map(c => (c.base_rerun as { commit?: unknown } | undefined)?.commit).find(s => typeof s === "string");
const rows = (checks: Reported[], files: (c: Reported) => unknown) =>
  checks.flatMap(c => strings(files(c)).map(file => `- \`${file}\` in \`${String(c.command)}\``));

export function changedPackageScripts(checks: Reported[]): string {
  const changes = rows(checks, c => strings(c.changed_scripts).map(s => s.replace(/[`\r\n]/g, " ")));
  return changes.length ? ["## Changed package scripts", "", ...changes].join("\n") : "";
}

/** The PR body section listing each failing test file that failed on the base commit as well, or "" when there is none. */
export function failingOnBase(checks: Reported[], baseBranch: string): string {
  const listed = rows(checks, c => c.preexisting), commit = baseCommit(checks);
  if (!listed.length) return "";
  return ["## Failing on main as well", "",
    `These test files failed in Fleet's checks of this change and failed again on a clean checkout of ${baseBranch}${commit ? ` at ${commit}` : ""} without it, so they did not fail the change:`,
    "", ...listed].join("\n");
}

/** The PR body section listing each failing test file that passed when run alone on the base and on the change, or "". */
export function flakyUnderLoad(checks: Reported[], baseBranch: string): string {
  const listed = rows(checks, c => c.flaky), commit = baseCommit(checks);
  if (!listed.length) return "";
  return ["## Flaky under load (passed alone on both)", "",
    `These test files failed in Fleet's full run of this change, then passed when run alone both on a clean checkout of ${baseBranch}${commit ? ` at ${commit}` : ""} and on this change, so they did not fail the change:`,
    "", ...listed].join("\n");
}

/** Each check's head rerun, as the ledger keeps it with the build. */
export function headReruns(checks: Reported[]): HeadRerun[] {
  return checks.flatMap((c): HeadRerun[] => {
    const r = c.head_rerun as Record<string, unknown> | undefined, command = String(c.command);
    if (!r || typeof r !== "object") return [];
    if (typeof r.skipped === "string") return [{ command, skipped: r.skipped }];
    const files = strings(r.files);
    return files.length && typeof r.outcome === "string" && typeof r.ms === "number"
      ? [{ command, files, outcome: r.outcome, failing: strings(r.failing), ms: r.ms }] : [];
  }).slice(0, MAX_NAMED);
}
