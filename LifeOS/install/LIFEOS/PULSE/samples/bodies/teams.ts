/**
 * The teams source's sample (Pulse ISA F67): /api/teams and /api/teams/races answers for an install where no Team run
 * has ever started, drawn on the Team and Unified tabs of /agents. Two invented runs, one live with a lead and three
 * members, one finished yesterday, and one scored race between the tracks. Each run's whole view rides in `views`,
 * because a run view (/api/teams/<run>) is a detail the sample answers itself: the tabs read a sampled run's view from
 * here and never ask the daemon for it. Every decision is already answered, so a sample offers nothing to answer.
 * Every time is minutes before the anchor it is given, so repeated polls answer identical rows. Every name is invented.
 */

const PALETTE = ["#22D3EE", "#A78BFA", "#FBBF24", "#34D399"];
const LEAD_COLOR = "#FB7185";

const iso = (anchor: Date, min: number) => new Date(anchor.getTime() - min * 60_000).toISOString();
const tokens = (total: number) => ({ input: Math.round(total * 0.5), output: Math.round(total * 0.25), cacheRead: Math.round(total * 2), cacheWrite: Math.round(total * 0.25), total });
const pad = (n: number) => String(n).padStart(2, "0");

/** A run id the Team tab accepts (`tr_<yyyymmdd-hhmm>-<slug>`), stamped from the anchor so it moves with the sample day. */
function runId(anchor: Date, min: number, slug: string): string {
  const d = new Date(anchor.getTime() - min * 60_000);
  return `tr_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}-${slug}`;
}

interface Member {
  name: string;
  lane: string;
  agent: string;
  model: string;
  state: "working" | "idle" | "done";
  startMin: number;
  lastMin: number;
  tokens: number;
  calls: Array<[number, string, string]>;
  files: string[];
  holds: string[];
  closed: number;
  proves?: boolean;
}

interface Run {
  slug: string;
  title: string;
  ask: string;
  startMin: number;
  endMin: number | null;
  members: Member[];
  rooms: Array<[string, string]>;
  /** [minutes ago, from, to, room, summary, text]. */
  messages: Array<[number, string, string, string, string | null, string]>;
  decisions: Array<{ from: string; room: string | null; question: string; options: string[]; pick: number; why: string | null; askedMin: number; answeredMin: number; answer: string }>;
  criteria: Array<[string, string, boolean]>;
}

const RUNS: Run[] = [
  {
    slug: "onboarding-flow",
    title: "Redesign the onboarding flow",
    ask: "Make the first five minutes of the app feel welcoming: fewer screens, a clear first task, and nothing that asks for data before it is needed.",
    startMin: 48,
    endMin: null,
    rooms: [["C-0", "Team"], ["C-1", "First task screen"]],
    members: [
      { name: "builder", lane: "Screens and their state", agent: "general-purpose", model: "claude-sonnet-5-5", state: "working", startMin: 40, lastMin: 0, tokens: 690_000, calls: [[0, "Edit", "src/onboarding/FirstTask.tsx"], [2, "Bash", "bun test ./tests/onboarding.test.ts"], [5, "Edit", "src/onboarding/Welcome.tsx"], [8, "Read", "src/onboarding/steps.ts"], [11, "Write", "src/onboarding/FirstTask.tsx"]], files: ["src/onboarding/Welcome.tsx", "src/onboarding/FirstTask.tsx", "src/onboarding/steps.ts"], holds: ["ISC-1", "ISC-2", "ISC-4"], closed: 2 },
      { name: "writer", lane: "Words on every screen", agent: "general-purpose", model: "claude-opus-5-5", state: "idle", startMin: 38, lastMin: 9, tokens: 240_000, calls: [[9, "SendMessage", "to builder"], [13, "Edit", "src/onboarding/copy.ts"], [17, "Read", "src/onboarding/Welcome.tsx"]], files: ["src/onboarding/copy.ts"], holds: ["ISC-3"], closed: 1 },
      { name: "prover", lane: "Runs the checks", agent: "general-purpose", model: "claude-sonnet-5-5", state: "working", startMin: 20, lastMin: 1, tokens: 180_000, calls: [[1, "Bash", "bun test ./tests/onboarding.test.ts"], [4, "Read", "tests/onboarding.test.ts"], [7, "Bash", "bun run e2e onboarding"]], files: [], holds: [], closed: 0, proves: true },
    ],
    messages: [
      [36, "lead", "builder", "C-0", "Your criteria", "Yours: three screens at most, a first task on the second screen, and no sign-up before it."],
      [35, "lead", "writer", "C-0", null, "Yours: every screen says what happens next in one line."],
      [27, "writer", "builder", "C-1", "Copy for the first task", "Draft lines are in `src/onboarding/copy.ts`. The first task reads: Write one note about today."],
      [22, "builder", "writer", "C-1", null, "Wired in. The button reads Start writing; tell me if that clashes with your line."],
      [19, "lead", "prover", "C-0", "Start proving", "Run the onboarding checks after each change and post which criteria hold."],
      [9, "writer", "builder", "C-1", null, "Start writing works. The next-step line holds on all three screens."],
      [3, "prover", "lead", "C-0", "Checks", "Three checks hold. One still fails: the second screen asks for an email."],
    ],
    decisions: [
      { from: "builder", room: "C-1", question: "Ask for an email before or after the first task?", options: ["After the first task", "Before, as today"], pick: 0, why: "Nothing should ask for data before it is needed.", askedMin: 25, answeredMin: 24, answer: "After the first task" },
    ],
    criteria: [
      ["ISC-1", "Onboarding is three screens or fewer", true],
      ["ISC-2", "The first task is on the second screen", true],
      ["ISC-3", "Every screen says what happens next in one line", true],
      ["ISC-4", "Nothing asks for an email before the first task", false],
      ["ISC-5", "A returning reader skips onboarding", false],
      ["ISC-6", "Each criterion has a passing test", false],
    ],
  },
  {
    slug: "invoice-export",
    title: "Move the invoice export to the new API",
    ask: "Move the invoice export off the old endpoint before it is switched off, keeping every column the accountant uses.",
    startMin: 26 * 60,
    endMin: 23 * 60 + 10,
    rooms: [["C-0", "Team"]],
    members: [
      { name: "builder", lane: "The export code", agent: "general-purpose", model: "claude-sonnet-5-5", state: "done", startMin: 26 * 60 - 10, lastMin: 23 * 60 + 30, tokens: 1_120_000, calls: [[23 * 60 + 30, "Bash", "bun test"], [23 * 60 + 50, "Edit", "src/export/invoices.ts"], [24 * 60 + 20, "Write", "src/export/client.ts"]], files: ["src/export/invoices.ts", "src/export/client.ts"], holds: ["ISC-1", "ISC-2"], closed: 2 },
      { name: "prover", lane: "Runs the checks", agent: "general-purpose", model: "claude-haiku-5", state: "done", startMin: 24 * 60, lastMin: 23 * 60 + 15, tokens: 150_000, calls: [[23 * 60 + 15, "Bash", "bun test ./tests/export.test.ts"], [23 * 60 + 40, "Read", "tests/export.test.ts"]], files: [], holds: [], closed: 0, proves: true },
    ],
    messages: [
      [26 * 60 - 12, "lead", "builder", "C-0", null, "Yours: the new endpoint, and every column kept."],
      [24 * 60 + 5, "builder", "lead", "C-0", "Export moved", "The export calls the new endpoint; the column list is unchanged."],
      [23 * 60 + 14, "prover", "lead", "C-0", "All checks pass", "All three checks hold. The sample month exports the same 214 rows as before."],
    ],
    decisions: [],
    criteria: [
      ["ISC-1", "The export calls only the new endpoint", true],
      ["ISC-2", "Every column the old export had is kept", true],
      ["ISC-3", "A month exported twice gives the same file", true],
    ],
  },
];

function build(r: Run, anchor: Date) {
  const id = runId(anchor, r.startMin, r.slug);
  const live = r.endMin === null;
  const roster = [
    { name: "lead", role: "lead" as const, lane: "Composes the team from the ISA, routes work and files decisions.", agent: "main", color: LEAD_COLOR, holds: [], proves: false },
    ...r.members.map((m, i) => ({ name: m.name, role: "member" as const, lane: m.lane, agent: m.agent, color: PALETTE[i % PALETTE.length]!, holds: m.holds, proves: !!m.proves })),
  ];
  const started = iso(anchor, r.startMin);
  const rooms = r.rooms.map(([rid, title]) => ({ id: rid, title, members: roster.map((x) => x.name), opened: started }));
  const messages = r.messages.map(([m, from, to, room, summary, text], i) => ({
    id: `M-${i + 1}`, at: iso(anchor, m), from, to, room, summary, text, refs: { criteria: text.match(/ISC-\d+/g) ?? [], files: (text.match(/src\/[\w/.-]+/g) ?? []) },
  }));
  const leadCalls = r.messages.filter((m) => m[1] === "lead").map(([m, , to]) => ({ name: "SendMessage", summary: `to ${to}`, at: iso(anchor, m) }));
  const lastLead = leadCalls[leadCalls.length - 1];
  const members = [
    {
      ...roster[0]!, spawned: true, agentId: null, state: live ? "working" : "done", model: "claude-opus-5-5", tokens: tokens(320_000), tools: leadCalls.length * 4 + 6,
      lastTool: lastLead ?? null, recentTools: [...leadCalls].reverse().slice(0, 5), files: [], started, lastActive: lastLead?.at ?? started, criteria: { held: [], closed: 0 },
    },
    ...r.members.map((m, i) => {
      const recent = [...m.calls].sort((a, b) => a[0] - b[0]).map(([min, name, summary]) => ({ name, summary, at: iso(anchor, min) }));
      return {
        ...roster[i + 1]!, spawned: true, agentId: `sample-${r.slug}-${m.name}`, state: m.state, model: m.model, tokens: tokens(m.tokens), tools: m.calls.length * 7,
        lastTool: recent[0] ?? null, recentTools: recent.slice(0, 5), files: m.files, started: iso(anchor, m.startMin), lastActive: iso(anchor, m.lastMin),
        criteria: { held: m.holds, closed: m.closed },
      };
    }),
  ];
  const done = r.criteria.filter((c) => c[2]).length;
  const criteria = { checked: done, ticked: done, total: r.criteria.length, items: r.criteria.map(([cid, text, ok]) => ({ id: cid, text, checked: ok, ticked: ok, feature: null })) };
  const decisions = r.decisions.map((d, i) => ({ id: `D-${i + 1}`, room: d.room, from: d.from, question: d.question, options: d.options, pick: d.pick, why: d.why, asked: iso(anchor, d.askedMin), answer: d.answer, answered: iso(anchor, d.answeredMin), via: "pulse" }));
  const totals = { tokens: members.reduce((k, m) => k + m.tokens.total, 0), tools: members.reduce((k, m) => k + m.tools, 0), messages: messages.length, elapsedMs: (r.startMin - (r.endMin ?? 0)) * 60_000 };
  const view = {
    run: { id, title: r.title, ask: r.ask, track: "team", team: "composed", isa: `${r.slug}/criteria.md`, sessionId: `5a3f1e00-0000-4000-8000-00000000${(r.startMin % 10000).toString().padStart(4, "0")}`, transcript: "", started, ended: live ? null : iso(anchor, r.endMin!), roster, rooms, tokenCeiling: 3_000_000 },
    members,
    messages,
    rooms: rooms.map((room) => {
      const mine = messages.filter((m) => m.room === room.id);
      return { ...room, messages: mine.length, last: mine[mine.length - 1]?.at ?? null };
    }),
    decisions,
    criteria,
    alerts: [],
    recordHealth: { status: "ok", files: [] },
    leadEdits: [],
    totals,
  };
  const summary = {
    id, title: r.title, ask: r.ask, team: "composed", started, ended: view.run.ended, live,
    criteria: { checked: done, ticked: done, total: r.criteria.length }, totals, messages: messages.length, leadEdits: 0, alerts: 0, health: "ok",
    members: members.map((m) => ({ name: m.name, color: m.color, role: m.role, state: m.state })),
  };
  return { id, view, summary };
}

function list(anchor: Date): Record<string, unknown> {
  const built = RUNS.map((r) => build(r, anchor));
  return { runs: built.map((b) => b.summary), views: Object.fromEntries(built.map((b) => [b.id, b.view])) };
}

function races(anchor: Date): Record<string, unknown> {
  const finished = RUNS[1]!;
  const teamRun = runId(anchor, finished.startMin, finished.slug);
  const results = (ok: boolean[]) => ok.map((pass, i) => ({ name: i < 3 ? `ISC-${i + 1}` : `held-check-${i - 2}`, ok: pass, source: i < 3 ? "isa" : "held" }));
  return {
    races: [
      {
        id: `rc_${teamRun.slice(3, 16)}-invoice-export`,
        ask: finished.ask,
        repo: "invoice-tools",
        commit: "3f9c2a1",
        checksDir: "",
        isa: null,
        created: iso(anchor, finished.startMin + 5),
        scored: iso(anchor, finished.endMin! - 20),
        simultaneous: true,
        askRaces: 1,
        arms: [
          { track: "native", worktree: "", run: null, agentId: "sample-race-native", started: iso(anchor, finished.startMin), finished: iso(anchor, finished.endMin! + 35), checks: { passed: 4, total: 5, results: results([true, true, false, true, true]) }, wallMs: 145 * 60_000, tokens: 980_000, modelMix: { "claude-sonnet-5-5": 980_000 }, uncounted: [], leadTokens: null, outsideWrites: [], contaminated: false },
          { track: "team", worktree: "", run: teamRun, agentId: null, started: iso(anchor, finished.startMin), finished: iso(anchor, finished.endMin!), checks: { passed: 5, total: 5, results: results([true, true, true, true, true]) }, wallMs: 170 * 60_000, tokens: 1_590_000, modelMix: { "claude-opus-5-5": 320_000, "claude-sonnet-5-5": 1_120_000, "claude-haiku-5": 150_000 }, uncounted: [], leadTokens: 320_000, outsideWrites: [], contaminated: false },
        ],
      },
    ],
  };
}

export const routes = {
  "/api/teams": list,
  "/api/teams/races": races,
};
