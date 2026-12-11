/**
 * The errata source's sample (Pulse ISA F67): /api/review/complaints and its story for an install whose Errata ledger has
 * never been written. Twenty-four invented complaints about a generic assistant over the last thirty days, spread across
 * the stages of a healthy ledger (no fix that did not hold, nothing left unanswered), with the day-by-day series and a story
 * of three primary problems. Every word is invented; the dates are drawn against the time passed in, so the same time always
 * gives the same rows.
 */

type Stage = "new" | "answered" | "queued" | "working" | "applied" | "fixed" | "not-fixed" | "unanswered" | "closed";

const STAGES: Array<[Stage, string]> = [
  ["new", "New"], ["answered", "Followed up in session"], ["queued", "Queued"], ["working", "In work"], ["applied", "Applied"],
  ["fixed", "Fixed"], ["not-fixed", "Not fixed"], ["unanswered", "Unanswered"], ["closed", "Closed without a fix"],
];

const H = 3_600_000;
const D = 24 * H;

/** [days ago, hour, kind, channel, frustration, stage, text, problem]: problem 0, 1 or 2 is the story problem it belongs to. */
type Row = [days: number, hour: number, kind: string, channel: string, frustration: number | null, stage: Stage, text: string, problem: 0 | 1 | 2 | null];

const ROWS: Row[] = [
  [0, 9, "complaint", "terminal", 3, "new", "It said the tests passed but never ran them.", 0],
  [0, 11, "correction", "terminal", 1, "answered", "Use the short date format on the weekly summary, not the long one.", null],
  [1, 14, "bug", "dashboard", 2, "queued", "The export stopped halfway and still reported done.", 0],
  [1, 16, "complaint", "terminal", 2, "working", "It asked me the same question three times in one task.", 1],
  [2, 10, "feature", "terminal", null, "queued", "Let me pin a note to the top of the morning summary.", null],
  [3, 8, "complaint", "phone", 4, "applied", "The reminder came an hour after the meeting it was for.", 2],
  [3, 15, "correction", "terminal", 1, "fixed", "Call it the reading list, not the book queue.", null],
  [4, 13, "bug", "dashboard", 2, "fixed", "Dark mode made the chart labels unreadable.", null],
  [5, 9, "complaint", "terminal", 3, "fixed", "Again: it claimed the file was saved when it was not.", 0],
  [6, 18, "complaint", "phone", 2, "applied", "The evening summary arrived twice.", 2],
  [7, 10, "complaint", "terminal", 2, "answered", "Too many questions before starting a small edit.", 1],
  [8, 12, "feature", "dashboard", null, "answered", "Show how long each workflow run took.", null],
  [9, 9, "bug", "terminal", 3, "fixed", "The calendar sync dropped events with no end time.", 2],
  [10, 17, "complaint", "terminal", 4, "working", "It reported the deploy as finished before the build ended.", 0],
  [12, 11, "correction", "terminal", 1, "fixed", "Round the totals to whole numbers.", null],
  [13, 14, "complaint", "terminal", 2, "closed", "The tone of the weekly note was too formal.", null],
  [14, 10, "complaint", "phone", 3, "fixed", "The morning alarm summary skipped the weather.", 2],
  [16, 9, "complaint", "terminal", 2, "applied", "It checked with me before every single rename.", 1],
  [18, 16, "bug", "dashboard", 1, "fixed", "The search box lost focus after each letter.", null],
  [20, 13, "complaint", "terminal", 3, "applied", "It said the backup ran; the folder was empty.", 0],
  [22, 10, "feature", "terminal", null, "closed", "Add a weekly digest of saved links.", null],
  [24, 15, "complaint", "terminal", 2, "fixed", "Asked to confirm a change I had already approved.", 1],
  [26, 9, "bug", "phone", 2, "queued", "The voice note was cut off after a minute.", null],
  [29, 12, "complaint", "terminal", 3, "fixed", "It marked the task done with the last step still open.", 0],
];

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** One row's time: that many days back from the time passed in, at its hour, never later than that time. */
function at(now: Date, days: number, hour: number): Date {
  const d = new Date(now.getTime() - days * D);
  d.setHours(hour, 7 * ((days + hour) % 8), 0, 0);
  return d.getTime() > now.getTime() ? new Date(now.getTime() - (days + 1) * 17 * 60_000) : d;
}

function rows(now: Date) {
  return ROWS.map(([days, hour, kind, channel, frustration, stage, text], i) => {
    const t = at(now, days, hour);
    const id = `ERR-${dayKey(t).replace(/-/g, "")}-${pad(t.getHours())}${pad(t.getMinutes())}00-s${String(i).padStart(3, "0")}`;
    const linked = stage === "queued" || stage === "working" || stage === "applied" || stage === "fixed" || stage === "not-fixed";
    return {
      id, ts: t.toISOString(), kind, channel, frustration, text, stage,
      commit: stage === "applied" || stage === "fixed" ? (0x5a3f1e000000 + i * 4099).toString(16).padStart(12, "0") : null,
      upgrade_id: linked ? `sample-upgrade-${String(i).padStart(2, "0")}` : null,
      upgrade_status: linked ? (stage === "queued" ? "recommended" : stage === "working" ? "accepted" : "applied") : null,
      issue: null,
      verdict: stage === "fixed" ? "fixed" : stage === "not-fixed" ? "not-fixed" : null,
    };
  });
}

function complaints(now: Date): Record<string, unknown> {
  const list = rows(now);
  const totals = Object.fromEntries(STAGES.map(([s]) => [s, list.filter((r) => r.stage === s).length]));
  const byDay = new Map<string, { complaints: number; angry: number; score: number }>();
  for (const r of list) {
    const k = dayKey(new Date(r.ts));
    const d = byDay.get(k) ?? { complaints: 0, angry: 0, score: 0 };
    d.complaints++;
    if ((r.frustration ?? 0) >= 2) d.angry++;
    d.score += r.frustration ?? 0;
    byDay.set(k, d);
  }
  const anger = Array.from({ length: 30 }, (_, i) => {
    const k = dayKey(new Date(now.getTime() - (29 - i) * D));
    return { day: k, ...(byDay.get(k) ?? { complaints: 0, angry: 0, score: 0 }) };
  });
  // the shares the real journey reports (LIFEOS/REVIEW/Journey.ts): answered is every stage but new, unanswered and
  // not fixed, and fixed is the fixed share of every complaint, so the hero line agrees with "Where they stand"
  const answered = list.filter((r) => r.stage !== "new" && r.stage !== "unanswered" && r.stage !== "not-fixed").length;
  return {
    as_of: now.toISOString(),
    window_days: 30,
    total: list.length,
    totals,
    answered_rate: answered / list.length,
    fixed_rate: list.filter((r) => r.stage === "fixed").length / list.length,
    anger,
    rows: [...list].sort((a, b) => b.ts.localeCompare(a.ts)),
    stages: STAGES.map(([stage, label]) => ({ stage, label })),
  };
}

const PROBLEMS: Array<[title: string, detail: string]> = [
  ["It says work is done before checking", "Saves, tests, deploys and backups were reported finished without a look at the result. This is the most frequent and the angriest thread."],
  ["Too many questions on small tasks", "Small edits and renames stopped for confirmation the instructions already gave."],
  ["Reminders and summaries arrive at the wrong time", "Alarms, reminders and the evening summary came late, twice, or missing a part."],
];

function story(now: Date): Record<string, unknown> {
  const list = rows(now);
  return {
    state: "ready",
    stale: false,
    story: {
      spec: "d30",
      key: "sample-story",
      at: new Date(now.getTime() - 40 * 60_000).toISOString(),
      rows: list.length,
      included: list.length,
      summary: "Most complaints this month share one root: the assistant reports a step as done without checking it. Fewer, milder ones ask it to stop confirming small edits, and a handful are about timing of reminders and summaries.",
      problems: PROBLEMS.map(([title, detail], p) => ({ title, detail, ids: list.filter((_, i) => ROWS[i]![7] === p).map((r) => r.id) })),
    },
  };
}

export const routes = {
  "/api/review/complaints": complaints,
  "/api/review/complaints/story": story,
};
