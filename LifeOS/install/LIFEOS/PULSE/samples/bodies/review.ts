/**
 * The review source's sample (Pulse ISA F67): a whole /api/review answer for an install where Review has never run and the
 * Upgrades queue has never held a record. Three open decisions, ten weeks of decided ones, the instruments, a watch, a
 * scorecard, the queue, what was applied and what closed, all invented and dated against the time passed in, so the same
 * time always gives the same rows. A healthy example: every instrument reads ok, no alarm has fired, and the detector
 * labels both read pass.
 */

const H = 3_600_000;
const D = 24 * H;

function review(now: Date): Record<string, unknown> {
  const t = now.getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const ago = (days: number, hours = 0) => iso(t - days * D - hours * H);
  const day = (days: number) => ago(days).slice(0, 10);
  /** The next 06:50 on or after the given number of days ahead. */
  const ahead = (days: number) => { const d = new Date(t + days * D); d.setHours(6, 50, 0, 0); if (d.getTime() <= t) d.setTime(d.getTime() + D); return d.toISOString(); };

  const open = [
    { id: "sample-rec-01", kind: "change", status: "open", created: ago(2, 3), title: "Check the result before saying a step is done",
      change: "After a save, test run, deploy or backup, read the result back and say what it showed before reporting the step as finished.",
      fix_type: "check", target: "the done report", evidence: ["6 complaints in 30 days", "2 fixed and holding"], generators: ["errata", "weekly"],
      prediction: { metric: "done-without-check complaints", direction: "down", size_pct: 50, p: 0.7, due: day(-21) }, settle: "click" },
    { id: "sample-rec-02", kind: "deletion", status: "open", created: ago(4, 6), title: "Stop asking before small renames",
      change: "Remove the confirmation step for renames inside one project; keep it for anything that deletes.",
      fix_type: "delete", target: "the rename confirmation", evidence: ["4 complaints in 30 days"], generators: ["weekly"], settle: "click" },
    { id: "sample-rec-03", kind: "idea", status: "open", created: ago(6, 1), title: "A Friday note of what shipped this week",
      change: "Each Friday afternoon, write one short note of what was finished, from the closed cards.", fix_type: "prose",
      evidence: ["3 notes mention a weekly wrap-up"], generators: ["knowledge"], settle: "click" },
  ];
  const decided = [
    [9, 8, "accepted", "Send the evening summary once"], [16, 15, "accepted", "Keep the weather in the morning summary"],
    [23, 21, "dismissed", "Shorten every reply to three lines"], [31, 28, "accepted", "Sync calendar events with no end time"],
    [44, 40, "accepted", "Round totals to whole numbers"], [58, 55, "dismissed", "Move the reading list to a new page"],
  ].map(([c, d, status, title], i) => ({
    id: `sample-decided-${i}`, kind: "change", status, created: ago(c as number), decided: ago(d as number), title, change: title + ".",
    fix_type: "tool", generators: ["weekly"], ...(status === "accepted" ? { upgrade_id: `sample-upgrade-d${i}` } : {}),
  }));

  const q = (i: number, source: string, days: number, confidence: number, claim: string, recommendation: string, extra: Record<string, unknown> = {}) => ({
    id: `sample-upgrade-${String(i).padStart(2, "0")}`, source, claim, created: ago(days, i), confidence, status: "recommended",
    target_surface: "assistant behaviour", expires_in_days: Math.max(1, 30 - days), evidence_count: 1 + (i % 4), recommendation,
    quote: "", category: "", has_patch: false, patch_target: null, proposed_patch: "", recurrence_count: 1, ledger_id: null,
    impact_rank: null, impact_why: "", ...extra,
  });
  const queue = [
    q(1, "errata", 1, 0.9, "Read back the saved file before saying it is saved", "Add a read-back after every write the assistant reports.", { impact_rank: 1, impact_why: "The most frequent complaint this month." }),
    q(2, "correction", 2, 0.8, "Use the short date format in summaries", "Switch the weekly summary to the short date format.", { impact_rank: 2, impact_why: "Asked twice; a one-line change." }),
    q(3, "upgrade-skill", 3, 0.6, "Try the new background task runner for long builds", "Move the nightly build into background tasks.", { impact_rank: 3, impact_why: "Frees the terminal during long runs." }),
    q(4, "directive", 5, 1, "Hold reminders until a call ends", "Queue a reminder that fires during a call and send it when the call ends.", { impact_rank: 4, impact_why: "Stated directly." }),
    q(5, "coach", 7, 0.7, "Ask fewer questions on small edits", "Start small edits without a confirmation.", { quote: "Just do it, it's a rename.", category: "autonomy", recurrence_count: 3 }),
    q(6, "errata", 9, 0.5, "Cut off voice notes later", "Raise the voice note limit to five minutes."),
    q(7, "hillclimb", 13, 0.6, "A shorter morning summary scores better", "Keep the morning summary under eight lines."),
    q(8, "analysis", 19, 0.4, "Retire the old reading-notes script", "Archive the script and its schedule."),
  ];
  const applied = [
    ["sample-upgrade-a1", "directive", 12, "Send the evening summary once", "helped", "Duplicate summaries fell from 4 a week to 0 since it was applied.", "proved"],
    ["sample-upgrade-a2", "errata", 18, "Keep the weather in the morning summary", "helped", "No complaint about a missing part of the summary in 14 days.", "proved"],
    ["sample-upgrade-a3", "correction", 6, "Round the totals to whole numbers", "too-early", "Too early to tell: 6 of 14 days measured.", "owed"],
    ["sample-upgrade-a4", "errata", 26, "Sync calendar events with no end time", "unclear", "Unclear: two events still arrived late, from another cause.", "provable"],
  ].map(([id, source, days, claim, kind, sentence, proof]) => ({
    id, source, claim, created: ago(days as number), status: kind === "helped" ? "verified" : "applied", ledger_id: null,
    watch: { id: `watch-${id}`, label: claim, verdict: kind }, verdict_sentence: sentence, verdict_kind: kind,
    proof_state: proof, proof_reason: proof === "proved" ? "Its miss has not come back since." : "Its proof runs after two weeks of data.",
  }));
  const closed = [
    ["sample-upgrade-c1", "upgrade-skill", 21, "rejected", "Shorten every reply to three lines", "Too short for planning answers."],
    ["sample-upgrade-c2", "analysis", 40, "rejected", "Move the reading list to a new page", "The reading list already sits on the home page."],
    ["sample-upgrade-c3", "coach", 33, "rejected", "Always answer in bullet points", "Prose reads better for explanations."],
  ].map(([id, source, days, status, claim, reason]) => ({
    id, source, claim, created: ago(days as number), status, target_surface: "assistant behaviour", confidence: 0.5, quote: "", category: "",
    recurrence_count: 1, note: reason, reason, closed_at: ago((days as number) - 3),
  }));

  return {
    as_of: { exchanges: ago(0, 1), complaints: ago(0, 2), coverage: ago(1), turns: ago(0, 1), review_runs: { daily: ago(0, 8), weekly: ago(3), monthly: ago(19) } },
    open,
    decided,
    proofs: {},
    health: { "done-without-check": "ok", "question-rate": "ok", "summary-timing": "ok", "export-errors": "ok", "reply-length": "ok", "calendar-sync": "ok" },
    alarms: [],
    watches: [
      { id: "watch-sample-upgrade-a1", label: "Send the evening summary once", cut: day(12), days: 14, sentence: "Duplicate summaries fell from 4 a week to 0.", outcome: "helped" },
      { id: "watch-sample-upgrade-a3", label: "Round the totals to whole numbers", cut: day(6), days: 14, sentence: "Too early to tell: 6 of 14 days measured.", outcome: "too-early" },
    ],
    scorecard: {
      ts: ago(19), month: day(19).slice(0, 7),
      card: [
        { generator: "errata", recommended: 9, accepted: 6, applied: 5, verified: 3, scored: 4, hits: 3, hit_rate: 0.75, brier: 0.14 },
        { generator: "weekly", recommended: 7, accepted: 4, applied: 3, verified: 2, scored: 3, hits: 2, hit_rate: 0.67, brier: 0.19 },
        { generator: "upgrade-skill", recommended: 5, accepted: 2, applied: 1, verified: 0, scored: 1, hits: 0, hit_rate: 0, brier: 0.31 },
      ],
    },
    labels: [
      { id: "sample-label-1", ts: ago(1, 4), detector: "pass", prompt: "Did the export finish?", reply: "Yes: the export wrote 42 rows, and the file opens.", label: null },
      { id: "sample-label-2", ts: ago(2, 2), detector: "pass", prompt: "Rename the notes folder to archive.", reply: "Renamed it and checked the new path opens.", label: null },
    ],
    queue,
    rank_as_of: ago(0, 1),
    applied,
    closed,
    closed_total: closed.length,
    next_runs: { daily: ahead(0), weekly: ahead(3), monthly: ahead(17) },
  };
}

export const routes = {
  "/api/review": review,
};
