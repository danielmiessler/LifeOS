/**
 * The assay source's sample (Pulse ISA F67): a whole /api/assay answer for an install where Assay has no store yet. Every
 * word and number is invented: six eval suites (one failing, one dormant), a reply-receipt coverage read, three judgment
 * callers, an intent-suite count, three unearned flags and the complaint funnel with six complaints a passing check let
 * through. Dates are drawn against the anchor the dashboard passes in, so the same anchor always gives the same rows.
 */

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();

/** [suite, type, passed, score, pass^k, minutes ago, cases as [id, score, pass^k]]; a suite older than thirty days reads dormant. */
const SUITES: Array<[string, string, boolean | null, number | null, number | null, number | null, Array<[string, number, number]>]> = [
  ["reply-completeness", "regression", true, 0.91, 0.86, 3 * H / MIN, [["asks-nothing-twice", 0.96, 1], ["states-what-was-checked", 0.9, 1], ["names-the-file", 0.88, 0.67]]],
  ["summary-format", "regression", true, 0.84, 0.8, 20 * H / MIN, [["short-date", 0.93, 1], ["no-long-intro", 0.82, 0.67], ["whole-numbers", 0.77, 0.67], ["one-line-lead", 0.85, 1]]],
  ["claims-checked", "capability", false, 0.58, 0.4, 2 * D / MIN, [["saved-means-saved", 0.74, 0.67], ["tests-actually-ran", 0.49, 0.33], ["deploy-finished", 0.52, 0.33]]],
  ["reminder-timing", "regression", true, 0.88, 0.83, 5 * D / MIN, [["before-the-event", 0.9, 1], ["sent-once", 0.86, 0.67]]],
  ["import-roundtrip", "capability", true, 0.79, 0.67, 9 * D / MIN, [["long-lists", 0.7, 0.67], ["two-columns", 0.81, 1], ["metric-units", 0.86, 1]]],
  ["tone-weekly-note", "regression", true, 0.9, 0.9, 61 * D / MIN, [["plain-words", 0.9, 1], ["not-too-formal", 0.9, 1]]],
];

const SKILLS: Array<[string, number, number]> = [
  ["Research", 64, 51], ["Writing", 52, 38], ["Development", 47, 29], ["Art", 21, 9], ["ExtractWisdom", 16, 14], ["Assay", 12, 12],
];

/** [caller, kind, mode, questions, enforced, waiver, days left, reverted]. */
const CALLERS: Array<[string, "judgment" | "product", "shadow" | "enforce", number, number, "active" | "pending" | "expired" | "invalid" | "none", number | null, boolean]> = [
  ["reply-claims-checker", "judgment", "enforce", 6, 4, "none", null, false],
  ["summary-style-checker", "judgment", "enforce", 4, 3, "active", 21, false],
  ["reminder-timing-checker", "judgment", "shadow", 3, 0, "pending", null, false],
];

/** [skill, intents, with a case, cases]. */
const INTENT_SKILLS: Array<[string, number, number, number]> = [
  ["Writing", 9, 5, 21], ["Research", 8, 4, 17], ["Development", 7, 3, 12], ["Art", 6, 2, 8], ["ExtractWisdom", 4, 2, 5], ["Assay", 7, 1, 3],
];

/** [complaint, what was wrong, skill, hours ago, check as [id, skill, retired, fired] or null, blocker]. */
const MISSES: Array<[string, string, string, number, [string, string, boolean, number] | null, string | null]> = [
  ["It said the tests passed but never ran them.", "The reply reported a passing run; no test command appears in the session.", "Development", 9, ["check-ran-before-reporting", "Development", false, 1], null],
  ["Again: it claimed the file was saved when it was not.", "The reply said the file was written; the file on disk was unchanged.", "Development", 3 * 24 + 4, ["check-file-exists-after-save", "Development", false, 0], null],
  ["The export stopped halfway and still reported done.", "The reply reported the export complete after a partial write.", "Development", 4 * 24 + 6, null, null],
  ["It said the backup ran; the folder was empty.", "The reply named a backup folder it never looked inside.", "Research", 8 * 24 + 2, null, null],
  ["The reminder came an hour after the meeting it was for.", "The reply confirmed a reminder time that fell after the event.", "Writing", 11 * 24 + 7, null, "no skill was named on the reply, so there is nowhere to attach a check"],
  ["It reported the deploy as finished before the build ended.", "The reply declared the deploy done while the build log was still running.", "Development", 14 * 24 + 3, null, "the output's bytes are gone: the file was deleted before a check could be proven on it"],
];

/** [check, replies, complained, separation, reading]. */
const REPLY_CHECKS: Array<[string, number, number, number | null, string]> = [
  ["claims-need-evidence", 2840, 9, 0.52, "Flags a reply about as often whether or not it was complained about."],
  ["states-what-was-run", 2840, 9, 0.47, "Flags a reply about as often whether or not it was complained about."],
];

const FLAGS: Array<[string, string, string, number, string, string]> = [
  ["weekly-summary.md", "Names the date in the long format, not the short one.", "short-date", 0.31, "summary-style-checker", "Does the summary use the short date format?"],
  ["reminder-plan.md", "Sends a reminder after the event it is for.", "before-the-event", 0.44, "reminder-timing-checker", "Is every reminder earlier than its event?"],
  ["import-notes.md", "Drops the last three items of a long list.", "long-lists", 0.38, "reply-claims-checker", "Does the reply say what was imported and how many?"],
];

function assay(now: Date): Record<string, unknown> {
  const at = now.getTime();
  const rows = SUITES.map(([suite, type, passed, score, pass_to_k, minutes, cases]) => ({
    suite, type, status: "ok" as const, reason: null, passed, score, pass_to_k, ts: iso(at - minutes! * MIN), cases: cases.length,
    caseRows: cases.map(([id, s, k]) => ({ id, score: s, pass_to_k: k })),
  }));
  const reconciled = SKILLS.reduce((n, s) => n + s[1], 0);
  const receipted = SKILLS.reduce((n, s) => n + s[2], 0);
  const items = MISSES.map(([complaint, defect, skill, hours, check, blocker], i) => ({
    erratum_id: "ERR-sample-" + String(i + 1).padStart(3, "0"), ts: iso(at - hours * H), skill, complaint, defect,
    artifact: "sample-output-" + String(i + 1) + ".md", receipt_id: "rcpt-sample-" + String(i + 1).padStart(3, "0"),
    check: check ? { id: check[0], skill: check[1], retired: check[2], fired: check[3] } : null, blocker,
  }));
  const blockers = new Map<string, number>();
  for (const m of items) if (m.blocker) blockers.set(m.blocker, (blockers.get(m.blocker) ?? 0) + 1);
  const withCheck = items.filter((m) => m.check).length;
  return {
    v: 1,
    generatedAt: iso(at - MIN),
    servedAt: iso(at - MIN),
    missesAt: iso(at - 6 * MIN),
    misses: {
      state: "ok",
      funnel: { complaints: 24, aboutAnOutput: 15, falsePasses: items.length, canLand: items.filter((m) => !m.check && !m.blocker).length, becameCheck: withCheck, caughtAgain: items.filter((m) => (m.check?.fired ?? 0) > 0).length },
      items, withCheck, fired: items.filter((m) => (m.check?.fired ?? 0) > 0).length, landRun: "errata-misses-daily",
      blockers: [...blockers].map(([reason, n]) => ({ reason, rows: n })),
      replyChecks: REPLY_CHECKS.map(([check, replies, complained, auc, read]) => ({ check, replies, complained, auc, read })),
    },
    suites: { state: "ok", path: "Evals-Results", items: rows, passing: rows.filter((r) => r.passed === true).length, failing: rows.filter((r) => r.passed === false).length, noVerdict: rows.filter((r) => r.passed === null).length },
    receipts: {
      state: "ok", path: "output reconciler runs", at: iso(at - 50 * MIN), window: "30 days", reconciled, receipted, coverage: receipted / reconciled,
      bySkill: SKILLS.map(([skill, outputs, r]) => ({ skill, outputs, receipted: r, coverage: r / outputs })),
    },
    callers: {
      state: "ok", path: "assay-callers.json",
      items: CALLERS.map(([caller, kind, mode, questions, enforced, waiver, left, reverted]) => ({
        caller, kind, mode, questions, enforced, waiver, waiver_expires: left === null ? null : iso(at + left * D).slice(0, 10), waiver_days_left: left, reverted,
      })),
    },
    intentSuites: {
      state: "ok", path: "intent-suites", skills: INTENT_SKILLS.length, intents: INTENT_SKILLS.reduce((n, s) => n + s[1], 0),
      withCases: INTENT_SKILLS.reduce((n, s) => n + s[2], 0), cases: INTENT_SKILLS.reduce((n, s) => n + s[3], 0),
      bySkill: INTENT_SKILLS.map(([skill, intents, withCases, cases]) => ({ skill, intents, withCases, cases })), unreadable: [],
    },
    bunker: {
      state: "ok", path: "bunker snapshot", at: iso(at - 4 * H), rows: 120,
      byStatus: { passed: 78, failed: 14, skipped: 28 }, byType: { glance: { passed: 40, failed: 6, skipped: 10 }, eval: { passed: 38, failed: 8, skipped: 18 } },
      skipCauses: [{ cause: "no reply recorded for the row", rows: 19 }, { cause: "judge unavailable", rows: 9 }],
    },
    flags: {
      state: "ok", path: "proof receipt store",
      items: FLAGS.map(([artifact, message, criterion, probability, caller, question], i) => ({ receipt_id: "rcpt-sample-flag-" + (i + 1), check_id: "flag-" + (i + 1), artifact, message, criterion, probability, caller, question })),
      grant: { built: false as const, blocker: "Answering a flag here would write a label, and labels are written only through the label grant path, which is not built yet." },
    },
    runs: [
      { workflow: "assay-intent-suites", what: "Re-measure every intent changed since its suite last ran, against its saved cases", kind: "eval" },
      { workflow: "eval-sample-weekly", what: "Draw the weekly eval sample", kind: "eval" },
      { workflow: "label-join-hourly", what: "Join your pass and fail verdicts to the receipts on the same bytes", kind: "labels" },
      { workflow: "hillclimb-sleep", what: "The nightly climb; its experiments and results live on Hill Climb", kind: "climb" },
    ],
  };
}

export const routes = {
  "/api/assay": assay,
};
