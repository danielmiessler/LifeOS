/**
 * The content source's sample (Pulse ISA F67): an /api/content board for an install whose content pipeline never ran.
 * Nine invented recordings across every stage, from a fresh drop in the inbox to one out on every channel, with two
 * waiting on your review, so the conveyor, the waiting list, the cards and the recipes all draw. A sample reads as a
 * healthy week: nothing is blocked, failed or sent back. The type catalogue is the shape the pipeline ships; every title
 * and activity line is invented.
 *
 * `published` is the publishing record the page draws in its Published card while no corpus is connected and the board
 * itself is this sample: the corpus sample's own answer, so /content and /corpus show the same channels.
 *
 * Times are laid out back from the minute the answer is drawn for.
 */
import { routes as corpusRoutes } from "./corpus";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const STAGES = ["inbox", "prep", "produce", "review", "publishing", "done"];
const LEGS = ["youtube", "shorts", "social", "omny", "discord"];
const TYPES: Record<string, { label: string; steps: string[]; legs: string[]; run: string }> = {
  essay: { label: "Essay", steps: ["edit", "clips", "thumbnail", "description", "social"], legs: ["youtube", "shorts", "social", "discord"], run: "regular" },
  tutorial: { label: "Tutorial", steps: ["edit", "clips", "thumbnail", "description", "social"], legs: ["youtube", "shorts", "social", "discord"], run: "regular" },
  podcast: { label: "Podcast", steps: ["edit", "audio", "clips", "thumbnail", "description", "social"], legs: ["youtube", "omny", "shorts", "social", "discord"], run: "podcast" },
  conversation: { label: "Conversation", steps: ["edit", "clips", "thumbnail", "description", "social"], legs: ["youtube", "shorts", "social", "discord"], run: "conversation" },
  short: { label: "Short", steps: ["clips", "social"], legs: ["shorts", "social"], run: "regular" },
};

type Status = "done" | "running" | "pending";
const all = (keys: string[], s: Status) => Object.fromEntries(keys.map((k) => [k, s]));
/** The first `n` parts done, the next one `then`, the rest pending. */
const upTo = (keys: string[], n: number, then: Status = "pending") =>
  Object.fromEntries(keys.map((k, i) => [k, i < n ? "done" : i === n ? then : "pending"]));

/** [id, title, type, stage, stage status, steps, legs, activity, minutes since activity, days since created] */
type Row = [string, string, string, string, string | undefined, (t: string[]) => Record<string, string>, (l: string[]) => Record<string, string>, string, number, number];
const ROWS: Row[] = [
  ["smp01", "Why small tools beat big platforms", "essay", "inbox", undefined, (t) => all(t, "pending"), (l) => all(l, "pending"), "Dropped into the inbox", 12, 0],
  ["smp02", "Setting up a home server in an afternoon", "tutorial", "prep", "running", (t) => all(t, "pending"), (l) => all(l, "pending"), "Transcribing: 61% of 38 minutes", 2, 0],
  ["smp03", "A conversation about slow mornings", "conversation", "produce", "running", (t) => upTo(t, 2, "running"), (l) => all(l, "pending"), "Cutting clips: 4 of 7 picked", 6, 1],
  ["smp04", "Five habits I dropped this year", "essay", "produce", "running", (t) => upTo(t, 2, "running"), (l) => all(l, "pending"), "Drawing the thumbnail: 2 of 3 drafts ready", 9, 2],
  ["smp05", "Episode 12: building in public", "podcast", "review", "done", (t) => all(t, "done"), (l) => all(l, "pending"), "Ready for your review", 140, 3],
  ["smp06", "Quick tip: batch your inbox", "short", "review", "done", (t) => all(t, "done"), (l) => all(l, "pending"), "Caption shortened, ready for another look", 300, 3],
  ["smp07", "How I plan a week in twenty minutes", "tutorial", "publishing", "running", (t) => all(t, "done"), (l) => upTo(l, 2, "running"), "Posting to social", 4, 5],
  ["smp08", "Notes from a weekend workshop", "essay", "done", "done", (t) => all(t, "done"), (l) => all(l, "done"), "Out on every channel", 60 * 26, 8],
  ["smp09", "Episode 11: the garden project", "podcast", "done", "done", (t) => all(t, "done"), (l) => all(l, "done"), "Out on every channel", 60 * 74, 12],
];

/** The corpus sample's record, each channel's last scan reported complete, the word a finished scan carries. */
function published(now: Date): Record<string, unknown> {
  const record = corpusRoutes["/api/corpus"]!(now);
  const status = record.status as Record<string, unknown>;
  const scans = (status.source_scans as Array<Record<string, unknown>>).map((s) => ({ ...s, status: "complete" }));
  return { ...record, status: { ...status, source_scans: scans } };
}

function board(now: Date): Record<string, unknown> {
  const anchor = Math.floor(now.getTime() / MIN) * MIN;
  const items = ROWS.map(([id, title, type, stage, stage_status, steps, legs, activity, minsAgo, daysAgo]) => {
    const t = TYPES[type]!;
    return {
      id,
      title,
      type,
      stage,
      ...(stage_status ? { stage_status } : {}),
      steps: steps(t.steps),
      legs: legs(t.legs),
      run: t.run,
      activity,
      activity_at: new Date(anchor - minsAgo * MIN).toISOString(),
      created: new Date(anchor - daysAgo * DAY - minsAgo * MIN - HOUR).toISOString(),
    };
  });
  const counts = Object.fromEntries(STAGES.map((s) => [s, items.filter((it) => it.stage === s).length]));
  return { columns: STAGES, legs: LEGS, types: TYPES, items, counts, generatedAt: new Date(anchor).toISOString(), published: published(now) };
}

export const routes = {
  "/api/content": board,
};
