/**
 * The work source's sample (Pulse ISA F67): /api/work and /api/work/board for an install with no work repo bound yet.
 * Twenty-two invented issues across the Kanban columns with their labels and ages, the attention panel, and a dispatch
 * board of the same cards, so State of work, the week ring, the Backlog and Dispatch all draw as a working week would.
 * The dispatch board shows three cards at most in a column, so its columns stand at an even height; the rest are in the
 * Backlog, as the board's "shown of total" line says.
 * Every title, label and repo is invented; the dates are drawn against the time passed in.
 */

const H = 3_600_000;
const COLUMNS = ["Inbox", "Queued", "In-Progress", "Blocked", "In-Review", "Complete"];

/** [number, title, column, status label, priority, type, property, hours since created, hours since updated, agent, children]. */
type Issue = [n: number, title: string, column: string, status: string, p: number | null, type: string, property: string, created: number, updated: number, agent: string | null, children: string | null];

const ISSUES: Issue[] = [
  [41, "Onboarding: welcome step", "In-Progress", "in-progress", 0, "feature", "garden-planner", 70, 1, "builder", "2/3"],
  [44, "Beta invite email", "Queued", "queued", 1, "feature", "garden-planner", 50, 6, null, null],
  [38, "Set up payments", "Blocked", "blocked", 0, "feature", "garden-planner", 160, 30, null, null],
  [39, "Receipt emails", "Queued", "queued", 2, "feature", "garden-planner", 150, 40, null, null],
  [40, "Decide the price", "In-Review", "in-review", 1, "research", "garden-planner", 120, 4, "researcher", null],
  [45, "Draft the launch note", "In-Progress", "in-progress", 2, "feature", "garden-planner", 30, 2, "writer", null],
  [47, "Export to CSV", "Inbox", "needs-triage", null, "feature", "recipe-shelf", 8, 8, null, null],
  [48, "Scale recipes by servings", "Queued", "ready", 2, "feature", "recipe-shelf", 90, 12, null, null],
  [49, "Photo import of recipe cards", "Complete", "done", 1, "feature", "recipe-shelf", 300, 26, "builder", null],
  [50, "Keep the screen awake while cooking", "Complete", "done", 2, "feature", "recipe-shelf", 280, 50, "builder", null],
  [51, "Yearly map of walks", "In-Progress", "in-progress", 1, "feature", "trail-journal", 100, 3, "builder", "1/2"],
  [52, "Route smoothing", "Complete", "done", 2, "feature", "trail-journal", 200, 70, "builder", null],
  [53, "Battery use in background recording", "In-Review", "in-review", 1, "research", "trail-journal", 140, 9, "researcher", null],
  [54, "Quieter bell sound", "Complete", "done", 3, "feature", "focus-bell", 240, 100, null, null],
  [55, "Weekly focus tally", "Queued", "queued", 2, "feature", "focus-bell", 60, 20, null, null],
  [56, "Ambient mode for the TV", "Inbox", "needs-triage", 3, "research", "weather-window", 20, 20, null, null],
  [57, "Nightly backup of the notes folder", "Queued", "ready", 0, "queue", "internal", 40, 5, null, null],
  [58, "Retire the old reading-notes script", "Inbox", "needs-triage", 3, "queue", "internal", 12, 12, null, null],
  [59, "Read back saved files before reporting done", "In-Progress", "in-progress", 1, "queue", "internal", 26, 1, "builder", null],
  [60, "Morning summary under eight lines", "Complete", "done", 2, "queue", "internal", 90, 30, null, null],
  [61, "Compare watering timers", "Blocked", "blocked", 3, "research", "internal", 200, 120, null, null],
  [62, "Book next month's dinner with friends", "Inbox", "needs-triage", null, "queue", "internal", 4, 4, null, null],
];

const BOARD_COLUMN: Record<string, [key: string, label: string]> = {
  "needs-triage": ["triage", "Triage"], queued: ["queued", "Queued"], ready: ["ready", "Ready"], "in-progress": ["running", "Running"],
  "in-review": ["review", "Review"], blocked: ["blocked", "Blocked"], done: ["done", "Done"],
};
const BOARD_ORDER = ["triage", "queued", "ready", "running", "review", "blocked", "done"];
const BLOCK_REASON: Record<number, string> = { 38: "waiting on a payments test account", 61: "waiting on the trip dates" };
/** The cards the dispatch board leaves to the Backlog, so no column runs past three: an older triage card, a long-running one and two older done. */
const OFF_BOARD = new Set([54, 58, 59, 60]);

const ageWords = (h: number) => (h < 1 ? "now" : h < 24 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`);

function issues(now: Date) {
  const t = now.getTime();
  const iso = (h: number) => new Date(t - h * H).toISOString();
  return ISSUES.map(([number, title, column, status, p, type, property, created, updated]) => ({
    number, title, url: `https://work.example.com/issues/${number}`, state: status === "done" ? "CLOSED" : "OPEN",
    labels: [`Type:${type}`, `Status:${status}`, ...(p === null ? [] : [`Priority:P${p}`]), `Property:${property}`, ...(updated > 100 && status !== "done" ? ["stale"] : [])],
    assignees: [], ageHours: created, column, updatedAt: iso(updated), createdAt: iso(created), source: "sample",
  }));
}

function work(now: Date): Record<string, unknown> {
  const items = issues(now);
  const columns = Object.fromEntries(COLUMNS.map((c) => [c, items.filter((i) => i.column === c).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))]));
  return {
    config: { repo: "example/work", columns: COLUMNS, poll_interval_seconds: 60 },
    columns,
    items,
    attention: {
      goals_without_work: ["One long, unhurried evening with friends each week"],
      stale_projects: ["weather-window", "photo-sorter"],
      overdue: [{ number: 38, title: "Set up payments" }],
    },
    lastFetch: new Date(now.getTime() - 4 * 60_000).toISOString(),
    stale: false,
  };
}

function board(_now: Date): Record<string, unknown> {
  const cards = ISSUES.filter(([number]) => !OFF_BOARD.has(number)).map(([number, title, , status, p, type, property, created, , agent, children]) => {
    const [column] = BOARD_COLUMN[status]!;
    return {
      number, title, url: `https://work.example.com/issues/${number}`, status, column, agent, children, childrenDone: false,
      blockReason: BLOCK_REASON[number] ?? null, age: ageWords(created), dispatchable: status === "ready" || status === "queued",
      session: null, parent: null, labels: [`Type:${type}`, ...(p === null ? [] : [`Priority:P${p}`]), `Property:${property}`],
    };
  });
  return {
    repo: "example/work",
    columns: BOARD_ORDER.map((key) => ({ key, label: Object.values(BOARD_COLUMN).find(([k]) => k === key)![1], cards: cards.filter((c) => c.column === key) })),
    total: ISSUES.length,
    shown: cards.length,
    showAll: false,
  };
}

export const routes = {
  "/api/work": work,
  "/api/work/board": board,
};
