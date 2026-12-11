/**
 * The work-sessions source's sample (Pulse ISA F67): an /api/algorithm answer for an install where no work session has
 * run yet (no work registry), drawn by the Kanban board and the Dossier band on /agents. Seven invented sessions across
 * the board's lanes: one plain session, two climbing, one scoping, one camped, two finished, each with criteria, agents, a climb and a tool
 * ribbon where it has them. Their slugs and session ids are the dev sample's, so a session picked on the board opens as
 * the same session on the Native tab. Every time is minutes before the anchor it is given, so repeated polls answer
 * identical rows.
 */

const MIN = 60_000;

type Status = "pending" | "in_progress" | "completed" | "failed";

interface Row {
  slug: string;
  uuid: string;
  title: string;
  phase: string;
  tracked: boolean;
  active: boolean;
  startMin: number;
  lastMin: number;
  completeMin: number | null;
  criteria: Array<[string, string, Status]>;
  agents: Array<[string, string, "active" | "idle" | "completed", string, string]>;
  /** [minutes ago, criteria closed] steps of the climb, oldest first. */
  climb: Array<[number, number]>;
  activity: { state: "exploring" | "building" | "verifying" | "delegating" | null; lastTool: string; lastMin: number; mix: [number, number, number, number, number] } | null;
  model: string;
}

const ROWS: Row[] = [
  {
    slug: "sample-offline-notes", uuid: "5a3f1e00-0000-4000-8000-0000000000d1", title: "Add offline mode to the notes app", phase: "climbing", tracked: true, active: true,
    startMin: 52, lastMin: 0, completeMin: null, model: "claude-opus-5-5",
    criteria: [
      ["ISC-1", "Edits made offline are kept on the device", "completed"],
      ["ISC-2", "The app says when it is offline", "completed"],
      ["ISC-3", "Edits replay in the order they were made", "completed"],
      ["ISC-4", "A replay that fails is retried, never dropped", "completed"],
      ["ISC-5", "Two devices editing one note keep both edits", "in_progress"],
      ["ISC-6", "The cache never holds more than 50 MB", "completed"],
      ["ISC-7", "Reconnecting syncs within ten seconds", "pending"],
      ["ISC-8", "Offline mode has a test for each criterion", "pending"],
      ["ISC-9", "The settings page can switch offline mode off", "pending"],
    ],
    agents: [
      ["Map the sync code", "Explore", "completed", "Find every place the app talks to the server.", "claude-haiku-5"],
      ["Build the offline cache", "general-purpose", "active", "Add a local cache that replays edits in order.", "claude-sonnet-5-5"],
      ["Prove offline sync", "general-purpose", "active", "Run the offline tests and report which criteria hold.", "claude-sonnet-5-5"],
    ],
    climb: [[50, 0], [38, 1], [31, 2], [19, 3], [11, 4], [4, 5]],
    activity: { state: "building", lastTool: "Bash", lastMin: 0, mix: [2, 6, 2, 1, 1] },
  },
  {
    slug: "sample-budget-review", uuid: "5a3f1e00-0000-4000-8000-0000000000d5", title: "Review the household budget categories", phase: "climbing", tracked: true, active: true,
    startMin: 34, lastMin: 2, completeMin: null, model: "claude-opus-5-5",
    criteria: [
      ["ISC-1", "Every expense from last month has a category", "completed"],
      ["ISC-2", "No category holds less than three expenses", "completed"],
      ["ISC-3", "Subscriptions are their own category", "in_progress"],
      ["ISC-4", "Each category has a monthly limit", "pending"],
      ["ISC-5", "The summary shows the three largest changes", "pending"],
      ["ISC-6", "Nothing is counted twice", "pending"],
      ["ISC-7", "The review fits on one page", "pending"],
    ],
    agents: [["Group the expenses", "general-purpose", "completed", "Sort last month's expenses into the current categories.", "claude-sonnet-5-5"]],
    climb: [[33, 0], [20, 1], [8, 2]],
    activity: { state: "exploring", lastTool: "Read", lastMin: 2, mix: [5, 1, 1, 0, 1] },
  },
  {
    slug: "sample-garden-plan", uuid: "5a3f1e00-0000-4000-8000-0000000000d6", title: "Plan the spring vegetable garden", phase: "scoping", tracked: true, active: true,
    startMin: 6, lastMin: 1, completeMin: null, model: "claude-sonnet-5-5",
    criteria: [], agents: [], climb: [],
    activity: { state: "exploring", lastTool: "WebSearch", lastMin: 1, mix: [3, 0, 0, 0, 1] },
  },
  {
    slug: "sample-lease-question", uuid: "5a3f1e00-0000-4000-8000-0000000000d8", title: "Read the new lease and list what changed", phase: "native", tracked: false, active: true,
    startMin: 12, lastMin: 1, completeMin: null, model: "claude-opus-5-5",
    criteria: [], agents: [], climb: [],
    activity: { state: "exploring", lastTool: "Read", lastMin: 1, mix: [4, 0, 0, 0, 1] },
  },
  {
    slug: "sample-trip-checklist", uuid: "5a3f1e00-0000-4000-8000-0000000000d7", title: "Build a packing checklist for the coast trip", phase: "climbing", tracked: true, active: false,
    startMin: 300, lastMin: 190, completeMin: null, model: "claude-sonnet-5-5",
    criteria: [
      ["ISC-1", "The list covers four days of weather", "completed"],
      ["ISC-2", "Shared items are listed once", "completed"],
      ["ISC-3", "Each item names who packs it", "pending"],
      ["ISC-4", "The list prints on one page", "pending"],
    ],
    agents: [], climb: [[290, 0], [240, 1], [195, 2]], activity: null,
  },
  {
    slug: "sample-reading-summary", uuid: "5a3f1e00-0000-4000-8000-0000000000d2", title: "Write the weekly reading summary", phase: "complete", tracked: true, active: false,
    startMin: 140, lastMin: 95, completeMin: 95, model: "claude-opus-5-5",
    criteria: [
      ["ISC-1", "Every book read this week is named", "completed"],
      ["ISC-2", "Each book has its best highlight quoted", "completed"],
      ["ISC-3", "The summary fits on one page", "completed"],
      ["ISC-4", "Next week's reading is listed", "completed"],
    ],
    agents: [["Gather this week's highlights", "Explore", "completed", "Collect the highlights saved this week, grouped by book.", "claude-haiku-5"]],
    climb: [[138, 0], [120, 1], [108, 2], [100, 3], [96, 4]], activity: null,
  },
  {
    slug: "sample-photo-archive", uuid: "5a3f1e00-0000-4000-8000-0000000000d3", title: "Clean up the photo archive script", phase: "complete", tracked: true, active: false,
    startMin: 320, lastMin: 236, completeMin: 236, model: "claude-sonnet-5-5",
    criteria: [
      ["ISC-1", "Renaming and dating are separate steps", "completed"],
      ["ISC-2", "No photo is lost or overwritten", "completed"],
      ["ISC-3", "The script explains what it will do before it does it", "completed"],
    ],
    agents: [
      ["Split the archive script", "general-purpose", "completed", "Split the script into a rename step and a date step.", "claude-sonnet-5-5"],
      ["Check the renamed files", "general-purpose", "completed", "Run the rename tests on a copy of the sample folder.", "claude-haiku-5"],
    ],
    climb: [[318, 0], [262, 1], [250, 2], [238, 3]], activity: null,
  },
];

const KEYS = ["e", "b", "v", "d", "o"] as const;

function ribbon(t: number, lastMin: number, mix: [number, number, number, number, number]) {
  return Array.from({ length: 30 }, (_, i) => {
    const age = 29 - i;
    const on = age >= lastMin && (age + i) % 4 !== 3;
    const bucket: Record<string, number> = { t: t - age * MIN };
    KEYS.forEach((k, j) => { bucket[k] = on ? Math.max(0, mix[j]! - ((age + j) % 3 === 0 ? 1 : 0)) : 0; });
    return bucket;
  });
}

function state(r: Row, anchor: Date): Record<string, unknown> {
  const t = anchor.getTime();
  const done = r.criteria.filter((c) => c[2] === "completed").length;
  const climb = r.climb.map(([m, d]) => ({ ts: t - m * MIN, done: d, total: r.criteria.length }));
  const recent = climb.filter((p) => t - p.ts <= 60 * MIN);
  return {
    active: r.active,
    sessionId: r.slug,
    taskDescription: r.title,
    currentPhase: r.phase.toUpperCase(),
    phaseStartedAt: t - r.lastMin * MIN,
    algorithmStartedAt: t - r.startMin * MIN,
    criteria: r.criteria.map(([id, description, status]) => ({ id, description, type: "criterion", status })),
    agents: r.agents.map(([name, agentType, status, task, model]) => ({ name, agentType, status, task, model })),
    capabilities: [],
    progress: { done, total: r.criteria.length },
    rawTask: r.title,
    iteration: 1,
    reworkCount: 0,
    tracked: r.tracked,
    climb,
    ...(r.activity ? { activity: { state: r.activity.state, lastTool: r.activity.lastTool, lastTs: t - r.activity.lastMin * MIN, ribbon: ribbon(t, r.activity.lastMin, r.activity.mix) } } : {}),
    ...(climb.length ? { iscDeltas: { addedTotal: r.criteria.length, closedTotal: done, added1h: recent.length ? r.criteria.length : 0, closed1h: recent.length ? Math.max(0, recent[recent.length - 1]!.done - (climb[climb.indexOf(recent[0]!) - 1]?.done ?? 0)) : 0 } } : {}),
    ratings: [],
    sessionUUID: r.uuid,
    model: r.model,
    ...(r.completeMin !== null ? { completedAt: t - r.completeMin * MIN } : {}),
  };
}

function algorithm(anchor: Date): Record<string, unknown> {
  const t = anchor.getTime();
  const algorithms = ROWS.map((r) => state(r, anchor));
  return {
    algorithms,
    active: algorithms.some((a) => a.active === true),
    pulseStrip: [[300, 8], [236, 9], [95, 7], [40, 8]].map(([m, value]) => ({ value: value!, timestamp: t - m! * MIN })),
  };
}

export const routes = {
  "/api/algorithm": algorithm,
};
