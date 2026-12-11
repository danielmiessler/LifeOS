/**
 * The prioritize source's sample (Pulse ISA F67): a whole /api/prioritize answer for an install where Prioritize has never
 * run. Twelve invented recommendations across the five categories, with their evidence, focus and the inputs a run reads,
 * all dated against the time passed in, so the same time always gives the same rows. Every title, id and source is
 * invented and belongs to no one.
 */

const H = 3_600_000;
const D = 24 * H;

type Rec = [id: string, category: string, priority: "now" | "soon" | "later", confidence: 1 | 2 | 3 | 4 | 5, daysSeen: number, seen: number, title: string, why: string, next: string, evidence: Array<[ref: string, source: string, label: string]>];

const RECS: Rec[] = [
  ["sample-rec-onboarding", "work", "now", 5, 3, 9, "Finish the onboarding flow before the beta invite goes out",
    "Three of the five open beta cards wait on it, and the invite date is this week.", "Close the welcome-step card, then hand the email copy to a subagent.",
    [["#41", "work", "Onboarding: welcome step"], ["#44", "work", "Beta invite email"], ["G0", "telos", "Ship the first version of a small tool"]]],
  ["sample-rec-payments", "work", "now", 4, 6, 14, "Unblock the payments card",
    "It has sat in Blocked for six days waiting on a test account, and two cards depend on it.", "Create the test account and move the card back to Ready.",
    [["#38", "work", "Set up payments"], ["#39", "work", "Receipt emails"]]],
  ["sample-rec-backups", "lifeos", "now", 4, 2, 5, "Turn on nightly backups for the notes folder",
    "The notes folder has grown every day this month and has no copy anywhere else.", "Ask your assistant to set up the nightly backup workflow.",
    [["A-12", "achilles", "Unbacked-up data folder"]]],
  ["sample-rec-buffer", "telos", "soon", 4, 9, 20, "Set the automatic buffer transfer",
    "The cash buffer goal is the one goal still waiting on a first step; a scheduled transfer gets it moving.", "Schedule the monthly transfer, then mark the strategy active.",
    [["G2", "telos", "Build a six-month cash buffer"], ["S2", "telos", "Pay the buffer first, every month"]]],
  ["sample-rec-sleep", "telos", "soon", 3, 12, 18, "Protect the wind-down alarm on weeknights",
    "Average sleep rose on the nights the alarm held and fell on the nights it was snoozed.", "Move the phone charger out of the bedroom tonight.",
    [["G1", "telos", "Sleep seven hours on most nights"]]],
  ["sample-rec-tests", "lifeos", "soon", 3, 4, 7, "Add a test for the export step that failed twice",
    "The same export failed on two runs this week with the same error.", "Write one test that reproduces the failure, then fix it.",
    [["ERR-3", "errata", "Export stopped halfway"], ["#47", "work", "Export to CSV"]]],
  ["sample-rec-launch-note", "content", "soon", 3, 5, 6, "Draft the launch note while the beta is fresh",
    "Five beta testers left feedback worth quoting, and the note is due with the release.", "Collect the three best quotes into the draft.",
    [["#45", "work", "Draft the launch note"], ["N1", "knowledge", "Beta feedback notes"]]],
  ["sample-rec-pricing", "research", "soon", 2, 7, 4, "Compare three pricing models for the first tool",
    "Payments go live next week and the price is still a placeholder.", "Ask for a one-page comparison of flat, tiered and pay-what-you-want pricing.",
    [["#40", "work", "Decide the price"], ["K3", "knowledge", "Notes on small-app pricing"]]],
  ["sample-rec-cleanup", "lifeos", "later", 3, 15, 11, "Retire the old reading-notes script",
    "It has not run in a month and the new notes workflow replaced it.", "Archive the script and remove its schedule.",
    [["W-7", "workflows", "The old reading-notes script, paused"]]],
  ["sample-rec-talk", "content", "later", 2, 10, 3, "Turn the habit notes into a short talk",
    "The same idea came up in four notes this month.", "Outline five slides from the notes tagged habits.",
    [["N4", "knowledge", "Habit notes"], ["N9", "knowledge", "Small steps"]]],
  ["sample-rec-garden", "research", "later", 2, 20, 6, "Look into a watering timer for the balcony garden",
    "Two plants were lost during the last trip away.", "Save three options to read this weekend.",
    [["C3", "captures", "Balcony garden photos"]]],
  ["sample-rec-friends", "telos", "later", 3, 8, 9, "Book next month's dinner with friends",
    "The weekly evening goal has no strategy behind it yet.", "Pick a date and send the invite.",
    [["G4", "telos", "One long, unhurried evening with friends each week"]]],
];

function prioritize(now: Date): Record<string, unknown> {
  const t = now.getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const generated = t - 2 * H;
  const recommendations = RECS.map(([id, category, priority, confidence, daysSeen, seen, title, why, next_action, evidence]) => ({
    id, category, title, why, next_action, priority, confidence,
    evidence: evidence.map(([ref, source, label]) => ({ ref, source, label })),
    first_seen: iso(t - daysSeen * D), seen_count: seen,
  }));
  return {
    latest: {
      version: 3,
      generated_at: iso(generated),
      model: "sample-model",
      vendor: "sample",
      lane: "hourly",
      input_fingerprint: "sample-0000000000000000",
      inputs: { work: 24, achilles: 3, telos: 9, captures: 14, knowledge: 11, upgrades: 6 },
      errors: {},
      summary: "Finish onboarding and unblock payments before the beta invite goes out; everything else can wait a week. The cash buffer is the one life goal still waiting on a first step, and a single scheduled transfer starts it.",
      focus: ["sample-rec-onboarding", "sample-rec-payments", "sample-rec-buffer"],
      dropped: 4,
      recommendations,
    },
    status: {
      last_check_at: iso(t - 20 * 60_000),
      last_generated_at: iso(generated),
      last_skip_reason: "nothing changed since the last run",
      last_error: null,
      runs: 46,
      skips: 112,
    },
    dismissed_count: 2,
  };
}

export const routes = {
  "/api/prioritize": prioritize,
};
