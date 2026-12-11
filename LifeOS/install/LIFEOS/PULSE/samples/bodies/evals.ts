/**
 * The evals source's sample (Pulse ISA F67): a whole /api/evals answer for an install where no eval suite has run. Four
 * invented suites, one regressed, each with its cases, drawn against the anchor the dashboard passes in.
 */

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** [suite, type, passed, score, pass^k, pass@k, summary, minutes ago, cases as [id, mean score, pass^k]]. */
const SUITES: Array<[string, string, boolean, number, number, number, string, number, Array<[string, number, number]>]> = [
  ["writing-quality", "regression", true, 0.88, 0.83, 1, "5 of 6 cases pass every trial; the long-form case passes 2 of 3.", 42, [["short-note", 0.94, 1], ["weekly-summary", 0.9, 1], ["long-form", 0.71, 0.67], ["reply-tone", 0.89, 1], ["plain-words", 0.91, 1], ["headline", 0.86, 1]]],
  ["recipe-import", "regression", false, 0.64, 0.5, 0.83, "Regressed: ingredient lists over twenty lines lose items.", 190, [["short-list", 0.92, 1], ["long-list", 0.38, 0], ["two-column", 0.55, 0.33], ["metric-units", 0.81, 1]]],
  ["calendar-parsing", "capability", true, 0.93, 0.9, 1, "Every case passes; time zones held across all trials.", 26 * 60, [["all-day", 0.97, 1], ["recurring", 0.92, 1], ["time-zones", 0.9, 1]]],
  ["inbox-triage", "regression", true, 0.81, 0.75, 0.95, "Receipts still split between two queues in one trial.", 3 * 24 * 60, [["newsletters", 0.88, 1], ["receipts", 0.69, 0.67], ["people", 0.86, 1], ["alerts", 0.8, 1], ["spam", 0.84, 1]]],
];

function evals(now: Date): Record<string, unknown> {
  const at = now.getTime();
  return {
    suites: SUITES.map(([suite, type, passed, score, pass_to_k, pass_at_k, summary, minutes, cases]) => ({
      suite, type, status: "ok", passed, score, pass_to_k, pass_at_k, summary, ts: iso(at - minutes * MIN),
      cases: cases.map(([id, mean_score, k]) => ({ id, mean_score, pass_to_k: k })),
    })),
    ts: iso(at - 42 * MIN),
  };
}

export const routes = {
  "/api/evals": evals,
};
