/**
 * TeamTypes — the data contract of the Team track.
 *
 * One manifest per run is the only thing written while a team works
 * (LIFEOS/MEMORY/STATE/teams/<run>/run.json, plus decisions.jsonl beside it).
 * Everything else in a TeamView is computed from the session's transcripts:
 *   main session   ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl
 *   each member    ~/.claude/projects/<cwd-slug>/<sessionId>/subagents/agent-<id>.jsonl (+ .meta.json)
 * A member is an Agent spawn whose `name` equals a roster member's name.
 * The roster is composed per run by the lead from the run's ISA: builders each hold named criteria, at least one
 * prover holds none and runs the ISA's evals. The lead composes the roster for each run (Agents ISA ISC-14).
 * A message is a SendMessage tool call, read from the sender's transcript.
 * The Native track (a regular session, no manifest) is drawn in the same TeamView through LIFEOS/TOOLS/lib/DevRecord.ts:
 * the main session is the lead, every subagent it spawned a member, briefs and hand-backs are messages (Agents ISA F7).
 *
 * ISA: LIFEOS/AGENTS/ISA.md (Team track; history in a private work record) (maintainer-side; not in the public release)
 */

/** `stalled`: not finished, mid-turn, and its transcript has not been written for ten minutes. */
export type MemberState = "not-started" | "working" | "idle" | "stalled" | "done";

export interface RosterMember {
  /** The address: the Agent spawn `name`, and the SendMessage `to`. The lead is always "lead". */
  name: string;
  role: "lead" | "member";
  /** What this member owns, in plain words. */
  lane: string;
  /** Agent type to spawn (`subagent_type`); "main" for the lead. */
  agent: string;
  /** Accent color, hex. Used on every surface that shows this member. */
  color: string;
  /** Criterion ids this member builds and closes. Empty for the lead and for a prover. Absent on runs before 2026-11-17. */
  holds?: string[];
  /** True for a prover: runs the ISA's evals and never builds. Absent on runs before 2026-11-17 (read as name === "prover"). */
  proves?: boolean;
  /** Native track only: the workflow run id (wf_...) of a workflow lane agent. Absent for every other member. */
  workflow?: string;
}

export interface Room {
  /** "C-0" is the whole-team room and always exists. */
  id: string;
  title: string;
  members: string[];
  opened: string;
}

export interface TeamManifest {
  /** tr_<yyyymmdd-hhmm>-<slug> */
  id: string;
  title: string;
  /** The principal's words, verbatim. */
  ask: string;
  /** "team" for a Team track run (a manifest on disk); "native" for a regular session viewed through DevRecord (no manifest). */
  track: "team" | "native";
  /** Current manifests use "composed"; legacy manifests can carry a named roster. */
  team: string;
  /** Absolute path of the governing ISA. Required since 2026-11-17; null only on older runs. */
  isa: string | null;
  sessionId: string;
  /** Absolute path of the main session transcript. */
  transcript: string;
  started: string;
  ended: string | null;
  roster: RosterMember[];
  rooms: Room[];
  /** Fresh-token budget for the run; past it the view raises a token-ceiling alert. 0 means no ceiling (the Native track). */
  tokenCeiling: number;
  /** Native track only: the work-registry row whose ISA and title the view uses, or null. Absent on a team run. */
  row?: string | null;
}

/** One line of decisions.jsonl. The latest line per id is the decision's state. */
export interface Decision {
  /** D-n */
  id: string;
  room: string | null;
  /** Who needs the answer: a roster name. */
  from: string;
  question: string;
  options: string[];
  /** Index into options of the lead's recommendation, or null. */
  pick: number | null;
  why: string | null;
  asked: string;
  answer: string | null;
  answered: string | null;
  /** How the answer arrived: `Team.ts answer` (cli), a Pulse click (pulse), or AskUserQuestion in the terminal (terminal, Native track only); null until answered. */
  via: "cli" | "pulse" | "terminal" | null;
}

export interface TeamMessage {
  /** M-n, in time order across the run. */
  id: string;
  at: string;
  /** Roster name; "main" and "team-lead" are normalized to "lead". */
  from: string;
  to: string;
  /** Room id: from a leading "[C-n]" tag, else the sender's most recent room, else "C-0". */
  room: string;
  summary: string | null;
  /** Full text, with the room tag removed. */
  text: string;
  refs: { criteria: string[]; files: string[] };
  /** Native track only: an agent's brief (its Agent call prompt) or its hand-back (its final report). Absent on an ordinary message. */
  kind?: "brief" | "handback";
}

export interface MemberView extends RosterMember {
  spawned: boolean;
  agentId: string | null;
  state: MemberState;
  model: string | null;
  /** `total` is input + output + cacheWrite: the tokens billed fresh. cacheRead is reported, never summed into total. */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  /** Tool calls made. */
  tools: number;
  lastTool: { name: string; summary: string; at: string } | null;
  /** Its five newest tool calls, newest first, summarised and masked as `lastTool` is (Pulse ISA ISC-622). */
  recentTools: Array<{ name: string; summary: string; at: string }>;
  /** Files this member edited or wrote, absolute paths, first-touch order. */
  files: string[];
  started: string | null;
  lastActive: string | null;
  /** The criteria this member holds, and how many of them are closed (ticked with evidence). */
  criteria: { held: string[]; closed: number };
  /**
   * The non-Anthropic runs this member launched or waited on through `Worker.ts <lane> --slug S`, first call first, one
   * per lane and slug (Agents ISA ISC-101). Absent when there are none, so a member that ran no vendor lane projects as
   * it did before.
   */
  vendorRuns?: VendorRun[];
}

/** One run of a vendor lane, as its result file (`MEMORY/WORK/<slug>/<lane>-result.json`) has it when the view is read. */
export interface VendorRun {
  /** The Worker.ts lane: sol, astra, neon, carbon or argon. */
  lane: string;
  slug: string;
  /** When the member's call that names this run was made; for a run found only by the session and agent id its result file carries (ISC-108), the result's write time minus its duration. */
  at: string;
  /**
   * What the helper wrote when the run ended: its verdict, the model that served (`observed_model`, else `model`) and
   * its duration. The file holds no token count. null when there is no readable result file for the slug: the run is
   * still going, never started, or a later run on the slug cleared it. Never filled in from anything else.
   */
  result: { verdict: string; model: string | null; durationMs: number | null } | null;
}

export interface TeamView {
  run: TeamManifest;
  members: MemberView[];
  messages: TeamMessage[];
  rooms: Array<Room & { messages: number; last: string | null }>;
  decisions: Decision[];
  /**
   * From the run's ISA, counted by IsaClaims (the parser the Work board uses); null when the run has none.
   * `ticked` and `total` equal the board's count; `checked` is the stricter closed count: ticked with evidence (ISC-44).
   */
  criteria: {
    checked: number;
    ticked: number;
    total: number;
    /** Every criterion of the ISA in file order; `feature` is the nearest `### F<n>` heading above it. */
    items?: Array<{ id: string; text: string; checked: boolean; feature: string | null; ticked?: boolean }>;
  } | null;
  /** Raised from the record: a run over its token ceiling, or two members trading 4+ messages with no tool call between. */
  alerts: Array<{ kind: "token-ceiling" | "ping-pong"; detail: string }>;
  /** "unrecognized" when a transcript lacks the fields the projection reads; `files` names each such transcript. */
  recordHealth: { status: "ok" | "unrecognized"; files: string[] };
  /** Product files the lead edited after the run started (the ISA and the run's own state excluded). */
  leadEdits: string[];
  totals: { tokens: number; tools: number; messages: number; elapsedMs: number };
}

export interface RaceArm {
  track: "native" | "team";
  worktree: string;
  /** Team arm: the team run id. Native arm: null. */
  run: string | null;
  /** Native arm: the agent that did the work. */
  agentId: string | null;
  started: string | null;
  finished: string | null;
  /** Held check scripts and the frozen ISA's criteria, scored together. A result named ISC-n came from the ISA. */
  checks: { passed: number; total: number; results: Array<{ name: string; ok: boolean; source?: "isa" | "held" }> } | null;
  wallMs: number | null;
  tokens: number | null;
}

/** LIFEOS/MEMORY/STATE/teams/races/<id>/race.json */
export interface Race {
  /** rc_<yyyymmdd-hhmm>-<slug> */
  id: string;
  ask: string;
  repo: string;
  commit: string;
  /** Held outside both worktrees until scoring. Empty when the race has no held checks. */
  checksDir: string;
  /** The ISA the race is scored by, frozen at start outside both worktrees; null when only held checks score it. */
  isa?: { rel: string; frozen: string; hash: string } | null;
  created: string;
  arms: [RaceArm, RaceArm];
}

/** The lead is fixed; every other member is composed per run. */
export const LEAD: RosterMember = { name: "lead", role: "lead", lane: "The single interface. Composes the team from the ISA, routes work, files decisions, writes the ISA. Never does a member's work.", agent: "main", color: "#FB7185", holds: [], proves: false };

/** Member colors, assigned in roster order. */
export const MEMBER_PALETTE = ["#22D3EE", "#A78BFA", "#FBBF24", "#34D399", "#F472B6", "#60A5FA", "#FB923C"];

export const TEAMS_DIR = "LIFEOS/MEMORY/STATE/teams";
