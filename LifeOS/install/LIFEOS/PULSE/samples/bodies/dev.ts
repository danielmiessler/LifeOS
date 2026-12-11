/**
 * The dev source's sample (Pulse ISA F67): a /api/dev answer for an install where no work session has run yet, drawn on
 * the Native and Unified tabs of /agents. Four invented regular sessions, one of them live with three agents at work, and
 * each session's whole view (`views`), because a session view (/api/dev/<id>) is a detail the sample answers itself: the
 * tabs read a sampled session's view from here and never ask the daemon for it. Every time is minutes before the anchor
 * it is given, so repeated polls answer identical rows. Every title, path and brief is invented.
 */

type Tool = { name: string; summary: string; at: string };

const ids = {
  offline: "5a3f1e00-0000-4000-8000-0000000000d1",
  reading: "5a3f1e00-0000-4000-8000-0000000000d2",
  photos: "5a3f1e00-0000-4000-8000-0000000000d3",
  question: "5a3f1e00-0000-4000-8000-0000000000d4",
};

/** The Work board rows of each session: the same slugs the work-sessions sample lists, so a pick on one tab names the same session on the other. */
export const DEV_ROWS = {
  offline: "sample-offline-notes",
  reading: "sample-reading-summary",
  photos: "sample-photo-archive",
  question: "sample-quick-question",
} as const;

const color = (i: number) => `var(--series-${i})`;
const tokens = (total: number) => ({ input: Math.round(total * 0.55), output: Math.round(total * 0.2), cacheRead: Math.round(total * 2.4), cacheWrite: Math.round(total * 0.25), total });

interface Agent {
  name: string;
  lane: string;
  agent: string;
  color: string;
  model: string;
  state: "working" | "idle" | "done";
  startMin: number;
  lastMin: number;
  tokens: number;
  calls: Array<[number, string, string]>;
  files: string[];
  held: string[];
  closed: number;
}

interface Session {
  id: string;
  row: string;
  title: string;
  isa: string | null;
  startMin: number;
  endMin: number | null;
  model: string;
  leadCalls: Array<[number, string, string]>;
  leadFiles: string[];
  agents: Agent[];
  /** [minutes ago, agent, the brief, the hand-back or null while it works, minutes ago of the hand-back]. */
  briefs: Array<[number, string, string, string | null, number]>;
  criteria: Array<[string, string, boolean]> | null;
  decision: { question: string; options: string[]; pick: number; answer: string; askedMin: number; answeredMin: number } | null;
}

const SESSIONS: Session[] = [
  {
    id: ids.offline,
    row: DEV_ROWS.offline,
    title: "Add offline mode to the notes app",
    isa: "notes-app/criteria.md",
    startMin: 52,
    endMin: null,
    model: "claude-opus-5-5",
    leadCalls: [[1, "Read", "notes-app/criteria.md"], [3, "Agent", "Prove offline sync"], [9, "Edit", "notes-app/criteria.md"], [14, "Agent", "Build the offline cache"], [21, "Agent", "Map the sync code"]],
    leadFiles: ["notes-app/criteria.md"],
    agents: [
      { name: "map-the-sync-code", lane: "Map the sync code", agent: "Explore", color: color(2), model: "claude-haiku-5", state: "done", startMin: 21, lastMin: 16, tokens: 84_000, calls: [[16, "Read", "src/sync/queue.ts"], [17, "Grep", "export function sync"], [18, "Read", "src/sync/client.ts"], [19, "Glob", "src/sync/**/*.ts"], [20, "Read", "src/app.ts"]], files: [], held: [], closed: 0 },
      { name: "build-the-offline-cache", lane: "Build the offline cache", agent: "general-purpose", color: color(3), model: "claude-sonnet-5-5", state: "working", startMin: 14, lastMin: 0, tokens: 412_000, calls: [[0, "Bash", "bun test ./tests/cache.test.ts"], [2, "Edit", "src/sync/cache.ts"], [4, "Edit", "src/sync/queue.ts"], [6, "Write", "src/sync/cache.ts"], [8, "Read", "src/sync/queue.ts"]], files: ["notes-app/src/sync/cache.ts", "notes-app/src/sync/queue.ts"], held: ["ISC-3", "ISC-4", "ISC-5"], closed: 2 },
      { name: "prove-offline-sync", lane: "Prove offline sync", agent: "general-purpose", color: color(4), model: "claude-sonnet-5-5", state: "working", startMin: 3, lastMin: 1, tokens: 96_000, calls: [[1, "Bash", "bun test ./tests/offline.test.ts"], [2, "Read", "tests/offline.test.ts"]], files: [], held: [], closed: 0 },
    ],
    briefs: [
      [21, "map-the-sync-code", "Find every place the app talks to the server and list what each one sends.", "Sync runs through one queue in src/sync/queue.ts; three callers write to it, none of them retries.", 16],
      [14, "build-the-offline-cache", "Add a local cache that holds edits while the device is offline and replays them in order when it reconnects. The replay, retry and two-device criteria are yours.", null, 0],
      [3, "prove-offline-sync", "Run the offline tests against the new cache and report which criteria hold.", null, 0],
    ],
    criteria: [
      ["ISC-1", "Edits made offline are kept on the device", true],
      ["ISC-2", "The app says when it is offline", true],
      ["ISC-3", "Edits replay in the order they were made", true],
      ["ISC-4", "A replay that fails is retried, never dropped", true],
      ["ISC-5", "Two devices editing one note keep both edits", false],
      ["ISC-6", "The cache never holds more than 50 MB", true],
      ["ISC-7", "Reconnecting syncs within ten seconds", false],
      ["ISC-8", "Offline mode has a test for each criterion", false],
      ["ISC-9", "The settings page can switch offline mode off", false],
    ],
    decision: { question: "Keep edits for a deleted note?", options: ["Keep them for 30 days", "Drop them"], pick: 0, answer: "Keep them for 30 days", askedMin: 30, answeredMin: 28 },
  },
  {
    id: ids.reading,
    row: DEV_ROWS.reading,
    title: "Write the weekly reading summary",
    isa: "reading/criteria.md",
    startMin: 140,
    endMin: 95,
    model: "claude-opus-5-5",
    leadCalls: [[96, "Write", "reading/summary.md"], [100, "Read", "reading/notes.md"], [118, "Agent", "Gather this week's highlights"]],
    leadFiles: ["reading/summary.md"],
    agents: [
      { name: "gather-this-weeks-highlights", lane: "Gather this week's highlights", agent: "Explore", color: color(2), model: "claude-haiku-5", state: "done", startMin: 118, lastMin: 104, tokens: 61_000, calls: [[104, "Read", "reading/highlights.md"], [108, "Grep", "highlight"], [112, "Read", "reading/notes.md"]], files: [], held: [], closed: 0 },
    ],
    briefs: [[118, "gather-this-weeks-highlights", "Collect the highlights saved this week, grouped by book.", "Eleven highlights from three books; the longest thread is about habits.", 104]],
    criteria: [
      ["ISC-1", "Every book read this week is named", true],
      ["ISC-2", "Each book has its best highlight quoted", true],
      ["ISC-3", "The summary fits on one page", true],
      ["ISC-4", "Next week's reading is listed", true],
    ],
    decision: null,
  },
  {
    id: ids.photos,
    row: DEV_ROWS.photos,
    title: "Clean up the photo archive script",
    isa: "photo-tools/criteria.md",
    startMin: 320,
    endMin: 236,
    model: "claude-sonnet-5-5",
    leadCalls: [[238, "Bash", "bun run lint"], [250, "Agent", "Check the renamed files"], [275, "Agent", "Split the archive script"]],
    leadFiles: [],
    agents: [
      { name: "split-the-archive-script", lane: "Split the archive script", agent: "general-purpose", color: color(2), model: "claude-sonnet-5-5", state: "done", startMin: 275, lastMin: 255, tokens: 230_000, calls: [[255, "Bash", "bun test"], [260, "Edit", "photo-tools/src/rename.ts"], [266, "Write", "photo-tools/src/dates.ts"]], files: ["photo-tools/src/rename.ts", "photo-tools/src/dates.ts"], held: ["ISC-1", "ISC-2"], closed: 2 },
      { name: "check-the-renamed-files", lane: "Check the renamed files", agent: "general-purpose", color: color(3), model: "claude-haiku-5", state: "done", startMin: 250, lastMin: 240, tokens: 48_000, calls: [[240, "Bash", "bun test ./tests/rename.test.ts"], [245, "Read", "photo-tools/src/rename.ts"]], files: [], held: [], closed: 0 },
    ],
    briefs: [
      [275, "split-the-archive-script", "Split the one long script into a rename step and a date step, keeping behaviour.", "Two modules now; every old test still passes.", 255],
      [250, "check-the-renamed-files", "Run the rename tests on a copy of the sample folder.", "All 42 files renamed by date, none lost.", 240],
    ],
    criteria: [
      ["ISC-1", "Renaming and dating are separate steps", true],
      ["ISC-2", "No photo is lost or overwritten", true],
      ["ISC-3", "The script explains what it will do before it does it", true],
    ],
    decision: null,
  },
  {
    id: ids.question,
    row: DEV_ROWS.question,
    title: "Compare two note-taking formats",
    isa: null,
    startMin: 410,
    endMin: 396,
    model: "claude-opus-5-5",
    leadCalls: [[397, "WebSearch", "plain text versus outliner notes"], [402, "Read", "notes/formats.md"]],
    leadFiles: [],
    agents: [],
    briefs: [],
    criteria: null,
    decision: null,
  },
];

const iso = (anchor: Date, min: number) => new Date(anchor.getTime() - min * 60_000).toISOString();
const toolsAt = (anchor: Date, calls: Array<[number, string, string]>): Tool[] => [...calls].sort((a, b) => a[0] - b[0]).map(([m, name, summary]) => ({ name, summary, at: iso(anchor, m) }));

function counts(s: Session) {
  const items = s.criteria ?? [];
  const done = items.filter((c) => c[2]).length;
  return s.criteria ? { checked: done, ticked: done, total: items.length } : null;
}

function view(s: Session, anchor: Date) {
  const lead = { name: "lead", role: "lead" as const, lane: "The main session", agent: "main", color: color(1) };
  const roster = [lead, ...s.agents.map((a) => ({ name: a.name, role: "member" as const, lane: a.lane, agent: a.agent, color: a.color, holds: a.held }))];
  const leadTools = toolsAt(anchor, s.leadCalls);
  const leadLast = leadTools[0]?.at ?? iso(anchor, s.startMin);
  const live = s.endMin === null;
  const members = [
    {
      ...lead, spawned: true, agentId: null, state: live ? "working" : "done", model: s.model, tokens: tokens(180_000 + s.agents.length * 40_000), tools: 24 + s.agents.length * 9,
      lastTool: leadTools[0] ?? null, recentTools: leadTools.slice(0, 5), files: s.leadFiles, started: iso(anchor, s.startMin), lastActive: leadLast, criteria: { held: [], closed: 0 },
    },
    ...s.agents.map((a) => {
      const recent = toolsAt(anchor, a.calls);
      return {
        name: a.name, role: "member" as const, lane: a.lane, agent: a.agent, color: a.color, holds: a.held, spawned: true, agentId: `sample-${a.name}`, state: a.state, model: a.model,
        tokens: tokens(a.tokens), tools: a.calls.length * 6, lastTool: recent[0] ?? null, recentTools: recent.slice(0, 5), files: a.files, started: iso(anchor, a.startMin), lastActive: iso(anchor, a.lastMin),
        criteria: { held: a.held, closed: a.closed },
      };
    }),
  ];
  let n = 0;
  const messages = s.briefs.flatMap(([m, to, brief, back, backMin]) => {
    const out: Array<Record<string, unknown>> = [{ id: `M-${++n}`, at: iso(anchor, m), from: "lead", to, room: "C-0", summary: null, text: brief, refs: { criteria: brief.match(/ISC-\d+/g) ?? [], files: [] }, kind: "brief" }];
    if (back) out.push({ id: `M-${++n}`, at: iso(anchor, backMin), from: to, to: "lead", room: "C-0", summary: null, text: back, refs: { criteria: [], files: [] }, kind: "handback" });
    return out;
  }).sort((a, b) => Date.parse(a.at as string) - Date.parse(b.at as string)).map((x, i): Record<string, unknown> => ({ ...x, id: `M-${i + 1}` }));
  const opened = iso(anchor, s.startMin);
  const c = counts(s);
  const tokenSum = members.reduce((k, m) => k + m.tokens.total, 0);
  return {
    run: {
      id: s.id, title: s.title, ask: "", track: "native", team: "native", isa: s.isa, sessionId: s.id, transcript: "", started: opened, ended: live ? null : iso(anchor, s.endMin!),
      roster, rooms: [{ id: "C-0", title: "Session", members: roster.map((r) => r.name), opened }], tokenCeiling: 0, row: s.row,
    },
    members,
    messages,
    rooms: [{ id: "C-0", title: "Session", members: roster.map((r) => r.name), opened, messages: messages.length, last: (messages[messages.length - 1]?.at as string | undefined) ?? null }],
    decisions: s.decision
      ? [{ id: "D-1", room: null, from: "lead", question: s.decision.question, options: s.decision.options, pick: s.decision.pick, why: null, asked: iso(anchor, s.decision.askedMin), answer: s.decision.answer, answered: iso(anchor, s.decision.answeredMin), via: "terminal" }]
      : [],
    criteria: c && { ...c, items: s.criteria!.map(([id, text, done]) => ({ id, text, checked: done, ticked: done, feature: null })) },
    alerts: [],
    recordHealth: { status: "ok", files: [] },
    leadEdits: s.leadFiles,
    totals: { tokens: tokenSum, tools: members.reduce((k, m) => k + m.tools, 0), messages: messages.length, elapsedMs: ((s.endMin === null ? 0 : -s.endMin) + s.startMin) * 60_000 },
  };
}

function summary(s: Session, anchor: Date) {
  const live = s.endMin === null;
  const last = Math.min(...[s.endMin ?? 0, ...s.agents.map((a) => a.lastMin), ...s.leadCalls.map((c) => c[0])]);
  return {
    id: s.id, title: s.title, ask: "", team: "native", started: iso(anchor, s.startMin), ended: live ? null : iso(anchor, s.endMin!), live,
    lastActive: iso(anchor, live ? last : Math.max(last, s.endMin!)),
    criteria: counts(s), totals: null, messages: null, leadEdits: null, alerts: null, health: "ok",
    members: [{ name: "lead", color: color(1), role: "lead", state: live ? "working" : "done" }, ...s.agents.map((a) => ({ name: a.name, color: a.color, role: "member", state: a.state }))],
    agents: s.agents.length,
    rows: [s.row],
    isas: [{ row: s.row, title: s.title, isa: s.isa }],
  };
}

function list(anchor: Date): Record<string, unknown> {
  return {
    runs: SESSIONS.map((s) => summary(s, anchor)),
    views: Object.fromEntries(SESSIONS.map((s) => [s.id, view(s, anchor)])),
  };
}

export const routes = {
  "/api/dev": list,
};
