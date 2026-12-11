/**
 * The memory source's sample (Pulse ISA F67): what the memory system itself holds, for an install where it never ran.
 * Two answers: /api/memory, the hot memory files, the reviewer's runs and the health report the memory band draws; and
 * /api/memory/vitals, the cadence, health and learning loop the Memory health page draws. Every entry, count and date is
 * invented: the hot-memory entries describe no one, and no path or name appears.
 *
 * Times are laid out back from the hour the answer is drawn for, so polls within the hour draw the same rows.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const anchorOf = (now: Date) => Math.floor(now.getTime() / HOUR) * HOUR;
const iso = (t: number) => new Date(t).toISOString();

const PRINCIPAL_ENTRIES = [
  "PREFERENCE: Short answers first, detail after.", "PREFERENCE: Plain words over jargon.", "PREFERENCE: Mornings are for building; calls after lunch.",
  "ROLE: Runs a small studio and writes on weekends.", "GOAL: Ship the first paid version of the small tool this season.",
  "GOAL: Sleep seven hours on most nights.", "CONTEXT: Training three times a week with a partner.", "CONTEXT: Keeps a paper notebook beside the keyboard.",
  "PREFERENCE: Weekly review on Friday afternoons.", "STYLE: Dislikes exclamation marks in drafts.", "ROLE: Volunteers at a community garden.",
  "GOAL: A six-month cash buffer.", "PREFERENCE: Dark theme everywhere.", "CONTEXT: Reads before bed, mostly fiction.",
];
const ASSISTANT_ENTRIES = [
  "LESSON: Confirm the format before drafting long pieces.", "LESSON: Check the calendar before proposing times.", "STYLE: Lead with the answer, then the reasons.",
  "LESSON: Back up before any migration.", "PREFERENCE: Ask one question at a time.", "LESSON: Test layouts on a phone width.",
  "STYLE: No filler openings.", "LESSON: Name files by date.", "LESSON: Keep secrets out of notes.",
];
const chars = (xs: string[]) => xs.reduce((s, e) => s + e.length, 0);

/** [hours before the anchor, written, failed, proposals filed] for the last runs, newest last */
const RUNS: Array<[number, number, number, number]> = [[146, 2, 0, 0], [122, 0, 0, 1], [97, 3, 0, 0], [73, 0, 0, 0], [50, 1, 0, 2], [26, 1, 0, 0], [5, 2, 0, 1]];
const runId = (t: number) => new Date(t).toISOString().replace(/:/g, "-").replace(".", "-");

function snapshot(now: Date): Record<string, unknown> {
  const a = anchorOf(now);
  const recentRuns = RUNS.map(([h, ok, failed, filed]) => {
    const t = a - h * HOUR;
    return { runId: runId(t), ts: iso(t), itemsTotal: ok + failed, itemsOk: ok, itemsFailed: failed, byType: filed ? { principal: filed } : {}, itemPaths: [] };
  }).reverse();
  const proposalsRecent = [
    { id: "smp-prop-1", ts: iso(a - 50 * HOUR), status: "pending", target_kind: "principal", confidence: 0.82 },
    { id: "smp-prop-2", ts: iso(a - 50 * HOUR + 20 * 60_000), status: "pending", target_kind: "principal", confidence: 0.64 },
    { id: "smp-prop-3", ts: iso(a - 5 * HOUR), status: "sent", target_kind: "assistant", confidence: 0.91 },
  ];
  return {
    ts: iso(a),
    derivedState: "building",
    cadenceConfig: { turn_threshold: 8, min_minutes_between: 30, idle_threshold: 2, confidence_threshold: 0.7, max_hours_since_review: 24 },
    reviewState: { turn_count_since_last_review: 5, last_review_at: iso(a - 5 * HOUR), last_message_at: iso(a - 25 * 60_000), pending_review: false },
    health: {
      ts: iso(a - 2 * HOUR),
      overall: "ok",
      counts: { ok: 12, warn: 0, critical: 0 },
      withheld_at_load: { principal: 0, da: 0, total: 0 },
      actions: [{ text: "The next review runs after three more turns, or by this evening at the latest.", severity: "info" }],
      findings: [],
      evidence: {
        thresholds: { reviewerStaleMs: 7 * DAY, retrievalStaleMs: DAY, proposalBacklog: 10, indexStaleMs: 7 * DAY },
        reviewer: { status: "ok", ts: iso(a - 5 * HOUR), priorSuccesses: 41, streak: 0 },
        retrieval: { status: "ok", ts: iso(a - 3 * HOUR), returnedCount: 6, durationMs: 180 },
        index: { status: "ok" },
      },
    },
    lastFireCount: 46,
    recentFires: [
      { ts: iso(a - 50 * HOUR), trigger: "turn-threshold", spawned: true },
      { ts: iso(a - 26 * HOUR), trigger: "idle", spawned: true },
      { ts: iso(a - 18 * HOUR), trigger: "turn-threshold", spawned: true },
      { ts: iso(a - 9 * HOUR), trigger: "session-end", spawned: true },
      { ts: iso(a - 5 * HOUR), trigger: "turn-threshold", spawned: true },
    ],
    pendingProposals: 3,
    autoAppliedProposals: 12,
    proposalsRecent,
    principalMemory: { entries: PRINCIPAL_ENTRIES, count: PRINCIPAL_ENTRIES.length, charsUsed: chars(PRINCIPAL_ENTRIES) },
    daMemory: { entries: ASSISTANT_ENTRIES, count: ASSISTANT_ENTRIES.length, charsUsed: chars(ASSISTANT_ENTRIES) },
    recentRuns,
  };
}

// ── Memory health ──

type State = "ok" | "watch" | "bad" | "unknown";
const check = (key: string, name: string, state: State, readout: string, detail: string) => ({ key, name, state, readout, detail });

/** Thirty daily counts, oldest first, from a fixed pattern so every draw is the same. */
function strip(pattern: number[], scale: number): number[] {
  return Array.from({ length: 30 }, (_, i) => Math.round(pattern[i % pattern.length]! * scale));
}

function vitals(now: Date): Record<string, unknown> {
  const a = anchorOf(now);
  const memory = (key: string, title: string, holds: string, state: State, hoursAgo: number, days: number[], unit: string, note: string) => ({
    key, title, holds, state, last: iso(a - hoursAgo * HOUR), week: days.slice(-7).reduce((s, n) => s + n, 0), month: days.reduce((s, n) => s + n, 0), days, unit, note,
  });
  const memories = [
    memory("principal", "About you", "What the assistant keeps about you between sessions", "ok", 5, strip([1, 0, 2, 0, 1, 0, 0], 1), "entries written", "Updated after this morning's review"),
    memory("assistant", "About the assistant", "How the assistant works with you", "ok", 29, strip([0, 1, 0, 0, 1, 0, 0], 1), "entries written", "Two lessons kept this week"),
    memory("identity", "Who you are", "Your identity and the assistant's", "ok", 21 * 24, strip([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 1), "changes", "Last changed three weeks ago"),
    memory("people", "People", "The people you mention and what you know about them", "ok", 52, strip([3, 1, 0, 4, 2, 0, 1], 1), "records refreshed", "Eleven people records were refreshed this week"),
    memory("conversations", "Conversations", "Every session and message the assistant had with you", "ok", 1, strip([6, 9, 4, 11, 7, 2, 3], 1), "conversations", "Every conversation from the last week was reviewed"),
  ];
  const answers = [
    { key: "cadence", question: "Is memory being updated?", state: "ok", line: "Four of five memories were updated this week.", checks: [
      check("hot", "Hot memory", "ok", "5 h ago", "The reviewer wrote two entries this morning."),
      check("identity", "Identity", "ok", "21 days ago", "Changed when you updated your goals."),
      check("people", "People", "ok", "2 days ago", "Every person you mentioned this week has a record."),
      check("conversations", "Conversations", "ok", "1 h ago", "The last session was saved within the hour."),
    ] },
    { key: "health", question: "Are the parts that keep it running?", state: "ok", line: "The reviewer, the health check and recall are all running.", checks: [
      check("reviewer", "Reviewer", "ok", "41 of 41 runs", "Every reviewer run on record finished."),
      check("lag", "Review lag", "ok", "2 h", "Conversations are reviewed a couple of hours after they end."),
      check("self-check", "Health check", "ok", "2 h ago", "All twelve checks pass."),
      check("proposals", "Decisions waiting", "ok", "3 open", "Under the line of ten."),
      check("backup", "Saved copies", "ok", "today", "Memory files were saved with today's backup."),
    ] },
    { key: "learning", question: "Is it learning from what you tell it?", state: "ok", line: "What you said this week was kept, and most of it points at a source.", checks: [
      check("heard", "Heard", "ok", "92%", "Twenty-three of twenty-five conversations were reviewed."),
      check("kept", "Kept", "ok", "18 facts", "Eighteen new facts were kept this week."),
      check("grounded", "Grounded", "ok", "83%", "Fifteen of eighteen kept facts point at a source note."),
      check("used", "Used", "ok", "34 recalls", "Memory was recalled in most sessions."),
    ] },
  ];
  const stage = (key: string, title: string, asks: string, state: State, readout: string, detail: string, share: number | null, facts: Array<[string, string]>) =>
    ({ key, title, asks, state, measured: true, readout, detail, share, facts: facts.map(([k, v]) => ({ k, v })) });
  const loop = [
    stage("heard", "Heard", "Was each conversation reviewed?", "ok", "23 of 25", "Two short sessions had nothing to review.", 0.92, [["Reviewed", "23"], ["Skipped", "2"]]),
    stage("kept", "Kept", "Was what mattered written down?", "ok", "18 facts", "Kept as entries, notes and people records.", 0.78, [["Entries", "6"], ["Notes", "9"], ["People", "3"]]),
    stage("grounded", "Grounded", "Does each fact point at its source?", "ok", "15 of 18", "Three facts from this week get their source note at the next review.", 0.83, [["With a source", "15"], ["Waiting for one", "3"]]),
    stage("used", "Used", "Was memory recalled when it helped?", "ok", "34 recalls", "Recalled in most working sessions.", 0.85, [["Sessions", "40"], ["With a recall", "34"]]),
    stage("acted-on", "Acted on", "Did a recall change what happened?", "ok", "9 times", "Nine answers changed because of something remembered.", 0.26, [["Changed", "9"], ["Recalls", "34"]]),
  ];
  const states = [...answers.flatMap((x) => x.checks.map((c) => c.state)), ...memories.map((m) => m.state)];
  const counts = { ok: 0, watch: 0, bad: 0, unknown: 0 } as Record<State, number>;
  for (const s of states) counts[s as State]++;
  return {
    available: true,
    generated_at: iso(a),
    state: "ok",
    line: "Memory is current and healthy: all five memories changed this month, and the learning loop holds.",
    counts,
    answers,
    memories,
    loop,
  };
}

export const routes = {
  "/api/memory": snapshot,
  "/api/memory/vitals": vitals,
};
