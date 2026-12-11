#!/usr/bin/env bun
/**
 * VelocityAgents.ts — the collector behind the Velocity "Workshop" view (route /api/velocity/workshop): how much agent
 * work each unit of the principal's attention buys and where it leaks, per model, read from the agent transcripts
 * themselves and from Replay's worker-run stream.
 *
 *   bun LIFEOS/TOOLS/VelocityAgents.ts            # incremental: reparse only transcripts whose size or mtime moved
 *   bun LIFEOS/TOOLS/VelocityAgents.ts --full     # drop the per-file cache and reparse everything
 *   bun LIFEOS/TOOLS/VelocityAgents.ts --print    # one-line summary of the current cache
 *
 * Sources: Claude Code transcripts (<claude>/projects/<dir>/<session>.jsonl, subagents/ and subagents/workflows/
 * under each session), Codex sessions (<codex>/sessions/YYYY/MM/DD/*.jsonl, plus the isolated codex homes the Sol,
 * Astra and researcher workers run in, <codex-homes>/<agent>/sessions/**), and the vendor delegate runs in Replay's
 * worker-run stream (one row per Worker.ts run). A worker run that also left a codex session is one run: the row
 * gives it its verdict, the session its tool calls and agent time. Corrections come from the FAILURES captures with
 * capture_source: correction, joined to their session by session_id and time.
 *
 * Two bands: DIRECT is the work the principal prompted by typing (interactive Claude Code and Codex sessions);
 * DELEGATED is every model that worked from a brief (subagents, workflow agents, headless jobs, codex exec, worker runs).
 *
 * Writes MEMORY/STATE/velocity/agents/{files.json, agents.json}. files.json holds one summary per transcript,
 * keyed by a hash of its path and stamped with its size and mtime; a transcript that disappears (Claude Code
 * prunes old ones) keeps its summary, so history outlives the transcripts. agents.json is the view cache the
 * Pulse route reads. Neither file holds prompt text, file contents, paths, slugs or secrets: only times, model labels,
 * counts, tool names, Bash first tokens and Replay row ids (asserted before every write).
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { invariant } from "./Invariant";
import { getClaudeDir, getMemoryDir, lifeosPath } from "./Paths";
import { prettyModel, type ModelAlias } from "./VelocityLanes";
import { principalTimezone } from "./lib/Timezone";
import { codexHomesRoot } from "./lib/CacheDir";

export const CACHE_VERSION = 7;
/** A gap longer than this between two events of one thread is idle time, never agent time. */
export const IDLE_GAP_SEC = 300;
/** A model with fewer prompts than this in the asked range is dropped from the per-model rows. */
export const MIN_MODEL_PROMPTS = 20;
/** A correction capture joins its session when it falls within this long of the session's first or last event: captures are written by a later hook pass and resumed sessions lose their earliest lines. */
export const CORRECTION_SLACK_SEC = 6 * 3600;
/** A wait longer than this between the agent's last action and the principal's next prompt is the principal away, not turnaround. */
export const TURNAROUND_MAX_SEC = 2 * 3600;
/** A worker run and a codex exec session are the same run when the session starts within this long before the run's start, or anywhere inside the run. */
export const WORKER_MATCH_SLACK_SEC = 120;

// ---------- types ----------

/** main: an interactive Claude Code session; codex: an interactive Codex session. Only these two hold prompts: the direct band. */
export type ThreadKind = "main" | "subagent" | "workflow" | "headless" | "codex" | "codex-sub" | "codex-exec";
/** How a delegate run was started: the sources a delegate row splits its runs by. A Codex subagent is a subagent. */
export type DelegateKind = "subagent" | "workflow" | "headless" | "codex-exec" | "worker";
/**
 * [epoch seconds, dedupe id, tool calls until the next prompt, seconds from the prompt to the agent's last action before the
 * next prompt, 1 when typed while the agent was still working else 0, seconds from the agent's last action to this prompt or -1]
 */
export type PromptTuple = [number, string, number, number, number, number];

export interface FileSummary {
  v: number; size: number; mtime: number; src: "cc" | "codex"; kind: ThreadKind;
  /** session id: Claude Code sessionId, Codex session id */
  sid: string;
  first: number; last: number;
  /** model label → API calls (Claude Code: distinct message ids; Codex: tool calls and replies) */
  calls: Record<string, number>;
  /** local day → tool key → calls */
  tools: Record<string, Record<string, number>>;
  /** local day → tool results flagged as errors */
  errs: Record<string, number>;
  /** local day → operations a Code Mode script made (the harness's <synthetic> tool_use lines inside a REPL call), kept apart from the model's own tool calls */
  scriptOps: Record<string, number>;
  /** local day → those script operations whose result was flagged as an error (a probe that found nothing counts here, never as a model tool error) */
  scriptErrs: Record<string, number>;
  prompts: PromptTuple[];
  aborts: number[];
  /** each time the agent stopped to ask the principal a question (AskUserQuestion; Codex request_user_input); interactive threads only */
  asks: number[];
  /** local day → active agent seconds */
  active: Record<string, number>;
}

/** One vendor delegate run from Replay's worker-run stream: never its slug, folder or prompt. */
export interface WorkerRunSummary {
  /** the Replay row id */
  id: string;
  /** epoch seconds the run started and ended */
  start: number; end: number;
  /** model label, normalised like every other label */
  model: string;
  runner: string;
  /** 1 when the verdict is not success, or a success that produced no output tokens */
  failed: 0 | 1;
  sec: number;
}

export interface FilesCache { v: number; tz: string; files: Record<string, FileSummary>; workers: Record<string, WorkerRunSummary> }

/** One prompt session in the view cache: [epoch s, local day, tool calls, span seconds, mid-turn 0|1, turnaround seconds or -1] per prompt. */
export interface SessionView {
  sid: string; src: "cc" | "codex"; model: string | null;
  prompts: [number, string, number, number, number, number][];
  aborts: string[];
  /** local day of each question the agent asked */
  asks: string[];
  tools: Record<string, Record<string, number>>;
  errs: Record<string, number>;
  scriptOps: Record<string, number>;
  scriptErrs: Record<string, number>;
  /** local day → active agent seconds */
  active: Record<string, number>;
}
/** Delegate runs grouped by the local day they started, their model and how they were started. */
export interface DelegateGroup {
  day: string; model: string; kind: DelegateKind;
  runs: number; agentSec: number;
  /** agent minutes of each run, to a tenth */
  mins: number[];
  /** runs whose record carries tool calls, and their calls and errors */
  toolRuns: number; toolCalls: number; toolErrors: number;
  /** runs whose record carries an outcome, and how many of them failed or came back empty */
  failRuns: number; failed: number;
  tools: Record<string, number>;
}
export interface AgentsCache {
  v: number; generated: string; timezone: string; since: string | null;
  sessions: SessionView[];
  /** [local day, model label or null when the capture's session is not a known prompt session] */
  corrections: [string, string | null][];
  /** agentSec is every thread and worker run; agentSecDirect is the interactive threads' share of it */
  daily: Record<string, { prompts: number; agentSec: number; agentSecDirect: number }>;
  delegates: DelegateGroup[];
  /** first local day with a worker-run row, or null */
  workerRunsFrom: string | null;
  firstSeen: Record<string, number>;
  collect: { files: number; cached: number; parsed: number; bytesParsed: number; ms: number; threads: Record<string, number>; correctionsMatched: number; correctionsUnmatched: number; workerRuns: number; workerMatched: number };
}

// ---------- small helpers ----------

const dayFormatters = new Map<string, Intl.DateTimeFormat>();
/** Local calendar day of an epoch-seconds instant, memoised per quarter hour (every real zone offset is a multiple of 15 minutes). */
export function dayFn(tz: string): (tSec: number) => string {
  let f = dayFormatters.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }); dayFormatters.set(tz, f); }
  const fmt = f; const memo = new Map<number, string>();
  return (t: number) => { const k = Math.floor(t / 900); let d = memo.get(k); if (!d) { d = fmt.format(new Date(k * 900_000)); memo.set(k, d); } return d; };
}

/** The Velocity label for a transcript's model id: a versioned id is labelled from the id itself, so "claude-opus-5-5" reads "Opus 5.5" exactly as a commit trailer does; a bare alias goes through velocity.json's model_aliases. */
export function modelLabel(raw: string, atMs: number, aliases: ModelAlias[] = []): string {
  return /\d/.test(raw) ? prettyModel(raw, atMs) : prettyModel(raw, atMs, aliases);
}

const BASH_BUCKETS: Record<string, string> = { cat: "cat", sed: "sed", git: "git", python: "python", python3: "python", node: "node", bun: "bun", bunx: "bun", rg: "rg" };
/** The bucket of a shell command's first real command: env assignments, sudo/time/command and a leading "cd x &&" are skipped. */
export function bashHead(cmd: string): string {
  let s = cmd.trim();
  for (let i = 0; i < 6; i++) {
    const before = s;
    s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s;&|]*)\s+)+/, "");
    s = s.replace(/^(?:sudo|time|command|exec|nohup)\s+/, "").replace(/^env\s+(?:(?:-u\s+\S+|-i|-)\s+)*/, "");
    const cd = s.match(/^(?:cd|pushd)\s+(?:'[^']*'|"[^"]*"|[^\s;&|]+)\s*(?:&&|;)\s*/);
    if (cd) s = s.slice(cd[0].length);
    if (s === before) break;
  }
  const tok = (s.match(/^(?:'[^']*'|"[^"]*"|[^\s;&|()<>]+)/)?.[0] ?? "").replace(/^['"]|['"]$/g, "").replace(/^.*\//, "").replace(/^python3(?:\.\d+)?$/, "python3");
  return "bash:" + (BASH_BUCKETS[tok] ?? "other");
}

/** Tool key for a Claude Code tool_use block. */
export function ccToolKey(name: string, input: unknown): string {
  if (name === "Bash") { const c = (input as { command?: unknown } | null)?.command; return bashHead(typeof c === "string" ? c : ""); }
  if (name === "Edit" || name === "MultiEdit" || name === "NotebookEdit") return "edit";
  if (name === "Write") return "write";
  if (name === "Read") return "read";
  if (name === "Grep" || name === "Glob") return "grep";
  if (name === "Agent" || name === "Task") return "agent";
  if (name === "REPL") return "codemode";
  if (name.startsWith("mcp__")) return "mcp";
  return "other";
}

/** Tool key for a Codex function or custom tool call. Codex's "exec" custom tool runs a script that calls tools: code mode. */
export function codexToolKey(name: string, args: unknown): string {
  if (name === "exec" || name === "js") return "codemode";
  if (name === "exec_command" || name === "shell" || name === "local_shell") {
    let a: unknown = args;
    if (typeof a === "string") { try { a = JSON.parse(a); } catch { a = {}; } }
    const c = (a as { cmd?: unknown; command?: unknown } | null) ?? {};
    const cmd = typeof c.cmd === "string" ? c.cmd : Array.isArray(c.command) ? c.command.filter((x) => typeof x === "string").join(" ").replace(/^(?:bash|zsh|sh) -l?c /, "") : typeof c.command === "string" ? c.command : "";
    return bashHead(cmd);
  }
  if (name === "apply_patch") return "edit";
  if (/^(spawn_agent|followup_task|send_message|wait_agent|list_agents|interrupt_agent)$/.test(name)) return "agent";
  if (name.startsWith("mcp__")) return "mcp";
  return "other";
}

/** One thread event. mid marks a prompt typed while the agent was still working. */
export interface Ev { t: number; agent: boolean; prompt: number; tools: number; mid?: boolean }

/**
 * Folds a thread's events into per-day active seconds, per-prompt [tool calls, span seconds] and per-prompt turnaround.
 * Active time (agent-hours) is a gap of at most IDLE_GAP_SEC that ends in an agent event: time spent waiting on the
 * principal is never agent time. A prompt's span is the time from the prompt to the agent's last action before the
 * next prompt, so a long tool call counts in full and the principal's idle time after that action does not.
 * A prompt's turnaround is the time from the agent's last action to that prompt, when the agent acted after the previous
 * prompt; a prompt typed while the agent was still working (mid) has none, and neither does a thread's first prompt (-1).
 */
export function foldEvents(evs: Ev[], promptCount: number, day: (t: number) => string): { active: Record<string, number>; perPrompt: [number, number][]; turnaround: number[] } {
  evs.sort((a, b) => a.t - b.t);
  const active: Record<string, number> = {};
  const perPrompt: [number, number][] = Array.from({ length: promptCount }, () => [0, 0]);
  const turnaround: number[] = Array(promptCount).fill(-1);
  const promptAt: number[] = Array(promptCount).fill(0);
  let cur = -1, lastAgent = -1, lastPromptAt = -1;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (e.prompt >= 0) {
      if (!e.mid && lastAgent >= 0 && lastAgent >= lastPromptAt) turnaround[e.prompt] = Math.round(e.t - lastAgent);
      cur = e.prompt; promptAt[cur] = e.t; lastPromptAt = e.t;
    }
    if (e.agent) lastAgent = e.t;
    if (cur >= 0 && e.tools) perPrompt[cur][0] += e.tools;
    if (!e.agent) continue;
    if (cur >= 0 && e.t > promptAt[cur]) perPrompt[cur][1] = e.t - promptAt[cur];
    if (i === 0) continue;
    const gap = e.t - evs[i - 1].t;
    if (gap <= 0 || gap > IDLE_GAP_SEC) continue;
    const d = day(e.t);
    active[d] = (active[d] ?? 0) + gap;
  }
  for (const k of Object.keys(active)) active[k] = Math.round(active[k]);
  for (const p of perPrompt) p[1] = Math.round(p[1]);
  return { active, perPrompt, turnaround };
}

const bump = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };

// ---------- Claude Code ----------

export type Place = "top" | "subagent" | "workflow";

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let s = "";
  for (const b of content) if (b && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string") s += (b as { text: string }).text;
  return s;
}

/**
 * One Claude Code transcript. A prompt is a message the principal typed into an interactive session: a user line the
 * harness marks origin.kind "human" (typed, queued, an accepted suggestion, or a slash command sent to the model), or a
 * queued_command attachment with a human origin (a prompt typed while the agent worked, delivered into the running
 * turn instead of as a user line). Tool
 * results, sidechain lines, isMeta and compact-summary lines, hook and peer injections, task notifications, bash-mode
 * and local slash-command output carry no human origin, and headless (sdk-*) sessions, subagents and workflow agents
 * hold no prompts at all. An abort is the harness's "[Request interrupted by user" marker.
 * A prompt is mid-turn when it was typed while the agent was still working: a queued_command attachment, or a user line
 * whose promptSource is "queued" (typed during the turn, delivered when it ended). A question is an AskUserQuestion
 * tool call. A tool error is a tool_result block with is_error true.
 */
export function parseClaudeTranscript(text: string, place: Place, tz: string, aliases: ModelAlias[] = []): Omit<FileSummary, "v" | "size" | "mtime"> {
  const day = dayFn(tz);
  let entry = "", sid = "", first = 0, last = 0;
  const evs: Ev[] = [];
  const promptTimes: [number, string, boolean][] = [];
  const aborts: number[] = [], asks: number[] = [];
  const calls: Record<string, number> = {};
  const toolsByDay: Record<string, Record<string, number>> = {};
  const errs: Record<string, number> = {};
  const scriptOps: Record<string, number> = {}, scriptErrs: Record<string, number> = {};
  const scriptIds = new Set<string>();
  const seenMsg = new Set<string>(), seenTool = new Set<string>(), seenResult = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('"queued_command"')) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const queued = o?.type === "attachment" && o.attachment?.type === "queued_command" && o.attachment.origin?.kind === "human" && (o.attachment.commandMode ?? "prompt") === "prompt";
    if (o?.type !== "user" && o?.type !== "assistant" && !queued) continue;
    const t = Date.parse(o.timestamp) / 1000;
    if (!Number.isFinite(t)) continue;
    if (!entry && typeof o.entrypoint === "string") entry = o.entrypoint;
    if (!sid && typeof o.sessionId === "string") sid = o.sessionId;
    if (place === "top" && o.isSidechain === true) continue; // a legacy in-file sidechain is another thread's work
    if (!first || t < first) first = t;
    if (t > last) last = t;
    if (queued) {
      evs.push({ t, agent: false, prompt: promptTimes.length, tools: 0, mid: true });
      const id = o.attachment.source_uuid ?? o.uuid;
      promptTimes.push([t, typeof id === "string" ? id.slice(0, 18) : "q" + t, true]);
      continue;
    }
    const content = o.message?.content;
    if (o.type === "assistant") {
      const model = o.message?.model, mid = o.message?.id;
      const ev: Ev = { t, agent: model !== "<synthetic>", prompt: -1, tools: 0 }; // a <synthetic> line is the harness talking, not the agent working
      if (typeof model === "string" && model !== "<synthetic>" && typeof mid === "string" && !seenMsg.has(mid)) { seenMsg.add(mid); bump(calls, modelLabel(model, t * 1000, aliases)); }
      if (Array.isArray(content)) for (const b of content) {
        if (b?.type !== "tool_use" || typeof b.name !== "string") continue;
        const id = typeof b.id === "string" ? b.id : "";
        if (id && seenTool.has(id)) continue;
        if (id) seenTool.add(id);
        if (b.name === "AskUserQuestion") asks.push(t);
        if (model === "<synthetic>" || id.startsWith("repl_")) { if (id) scriptIds.add(id); bump(scriptOps, day(t)); continue; } // an operation a Code Mode script made, not a model tool call
        ev.tools++;
        const d = day(t); (toolsByDay[d] ??= {}); bump(toolsByDay[d], ccToolKey(b.name, b.input));
      }
      evs.push(ev);
      continue;
    }
    if (Array.isArray(content) && content.some((b: any) => b?.type === "tool_result")) {
      for (const b of content) {
        if (b?.type !== "tool_result" || b.is_error !== true) continue;
        const id = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
        if (id && seenResult.has(id)) continue;
        if (id) seenResult.add(id);
        bump(scriptIds.has(id) || id.startsWith("repl_") ? scriptErrs : errs, day(t));
      }
      evs.push({ t, agent: true, prompt: -1, tools: 0 });
      continue;
    }
    if (o.isMeta === true || o.isCompactSummary === true) continue;
    if (textOf(content).startsWith("[Request interrupted by user")) { aborts.push(t); evs.push({ t, agent: false, prompt: -1, tools: 0 }); continue; }
    if (o.origin?.kind === "human") {
      const mid = o.promptSource === "queued";
      evs.push({ t, agent: false, prompt: promptTimes.length, tools: 0, mid });
      promptTimes.push([t, typeof o.uuid === "string" ? o.uuid.slice(0, 18) : "t" + t, mid]);
      continue;
    }
    evs.push({ t, agent: false, prompt: -1, tools: 0 });
  }
  const kind: ThreadKind = place === "subagent" ? "subagent" : place === "workflow" ? "workflow" : entry && !entry.startsWith("sdk") ? "main" : "headless";
  const interactive = kind === "main";
  if (!interactive) for (const e of evs) e.prompt = -1;
  const { active, perPrompt, turnaround } = foldEvents(evs, interactive ? promptTimes.length : 0, day);
  return {
    src: "cc", kind, sid, first: Math.floor(first), last: Math.ceil(last), calls,
    tools: toolsByDay, errs, scriptOps, scriptErrs,
    prompts: interactive ? promptTimes.map(([t, id, mid], i) => [Math.floor(t), id, perPrompt[i][0], perPrompt[i][1], mid ? 1 : 0, turnaround[i]] as PromptTuple) : [],
    aborts: interactive ? aborts.map(Math.floor) : [],
    asks: interactive ? asks.map(Math.floor) : [],
    active,
  };
}

// ---------- Codex ----------

/**
 * One Codex session file. Interactive = a codex-tui or desktop session started by the principal (source cli or vscode);
 * exec runs are headless; thread_spawn and guardian sessions are subagents. A prompt is a user message the principal
 * typed: the event_msg user_message stream when the file has one, else the user response items, minus the harness's
 * own injections (AGENTS.md instructions, environment context, hook prompts and other tagged blocks, including those
 * behind a leading machine marker such as "[name:...]" with no spaces; a pasted image still counts). An abort is
 * turn_aborted with reason interrupted. A file's own session_meta is its first one: a fork replays its parent's
 * session_meta and history after it, and those replayed prompts are the parent's, already counted in the parent's file.
 * A prompt is mid-turn when it is a second user_message inside one running turn (task_started, before task_complete or
 * turn_aborted). A question is a request_user_input call (Codex's ask-the-user tool, sync or async). A tool error is a
 * tool output that reports failure (codexOutputFailed).
 */
/** Leading machine markers a harness stamps on an injected item: bracketed, colon-separated, no whitespace ("[lifeos-archive:v1:s:abc:3]"). A typed prompt never starts this way. */
const MACHINE_MARKERS = /^(?:\s*\[[A-Za-z][\w.-]*:[^\]\s]*\])+/;

/**
 * Whether a Codex tool output reports failure: a code-mode script that failed ("Script failed"), a tool the harness
 * refused or could not run ("Tool call blocked by", "Internal Error"), a shell command that exited non-zero ("Process
 * exited with code N", or the older JSON output's metadata.exit_code). Only the head of the output is read.
 */
export function codexOutputFailed(output: unknown): boolean {
  const text = typeof output === "string" ? output
    : Array.isArray(output) && output[0] && typeof (output[0] as { text?: unknown }).text === "string" ? (output[0] as { text: string }).text
    : "";
  const head = text.slice(0, 400);
  if (/^(?:Script failed|Tool call blocked by|Internal Error\b)/.test(head)) return true;
  if (/\bProcess exited with code [1-9]\d*\b/.test(head)) return true;
  if (head.startsWith("{") && head.includes('"exit_code"')) {
    try { const c = (JSON.parse(text) as { metadata?: { exit_code?: unknown } })?.metadata?.exit_code; return typeof c === "number" && c !== 0; } catch { return false; }
  }
  return false;
}

export function parseCodexSession(text: string, tz: string, aliases: ModelAlias[] = []): Omit<FileSummary, "v" | "size" | "mtime"> {
  const day = dayFn(tz);
  let kind: ThreadKind = "codex-exec", sid = "", model = "", first = 0, last = 0;
  // A fork's own session_meta comes first; any later session_meta is its parent's, replayed with the parent's history.
  // In a fork, the history replayed from the parent runs until the fork's own first turn starts (its second task_started).
  let metaSeen = false, forked = false, turns = 0;
  const replayed = () => forked && turns < 2;
  const evs: Ev[] = [];
  const fromEvents: Ev[] = [], fromItems: Ev[] = [];
  const aborts: number[] = [], asks: number[] = [];
  const calls: Record<string, number> = {};
  const toolsByDay: Record<string, Record<string, number>> = {};
  const errs: Record<string, number> = {};
  let inTurn = false, turnMessages = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const p = o?.payload ?? {};
    if (o?.type === "session_meta") {
      if (metaSeen) continue;
      metaSeen = true;
      forked = typeof p.forked_from_id === "string" && p.forked_from_id !== "";
      sid = String(p.id ?? p.session_id ?? sid);
      const src = p.source;
      kind = src && typeof src === "object" ? "codex-sub" : src === "exec" || p.originator === "codex_exec" ? "codex-exec" : "codex";
      continue;
    }
    if (o?.type === "turn_context") { if (typeof p.model === "string") model = p.model; continue; }
    const t = Date.parse(o?.timestamp) / 1000;
    if (!Number.isFinite(t)) continue;
    const label = model ? modelLabel(model, t * 1000, aliases) : "";
    if (o.type === "event_msg") {
      if (p.type === "task_started") { turns++; inTurn = true; turnMessages = 0; continue; }
      if (p.type === "task_complete") { inTurn = false; continue; }
      if (p.type === "user_message") {
        const mid = inTurn && turnMessages > 0;
        if (inTurn) turnMessages++;
        if (!replayed()) fromEvents.push({ t, agent: false, prompt: 0, tools: 0, mid });
      }
      else if (p.type === "turn_aborted") { inTurn = false; if (p.reason !== "interrupted") continue; aborts.push(t); evs.push({ t, agent: false, prompt: -1, tools: 0 }); }
      else continue;
    } else if (o.type === "response_item") {
      if (p.type === "message" && p.role === "user") {
        const raw = Array.isArray(p.content) ? p.content.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("") : "";
        const txt = raw.replace(MACHINE_MARKERS, "").trim();
        if (!replayed() && txt && (!/^[<#]/.test(txt) || /^<image\b/.test(txt))) fromItems.push({ t, agent: false, prompt: 0, tools: 0 });
        continue;
      }
      if (p.type === "message" && p.role !== "assistant") continue;
      const ev: Ev = { t, agent: true, prompt: -1, tools: 0 };
      if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
        ev.tools = 1;
        const d = day(t); (toolsByDay[d] ??= {}); bump(toolsByDay[d], codexToolKey(String(p.name ?? p.type), p.arguments ?? p.input ?? p.action));
        if (label) bump(calls, label);
        if (/^request_user_input/.test(String(p.name ?? ""))) asks.push(t);
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output" || p.type === "local_shell_call_output") {
        if (codexOutputFailed(p.output)) bump(errs, day(t));
      } else if (p.type === "message" && label) bump(calls, label);
      evs.push(ev);
    } else continue;
    if (!first || t < first) first = t;
    if (t > last) last = t;
  }
  const interactive = kind === "codex";
  const promptEvs = fromEvents.length ? fromEvents : fromItems;
  const promptTimes: [number, string, boolean][] = [];
  if (interactive) for (const e of promptEvs.sort((a, b) => a.t - b.t)) { e.prompt = promptTimes.length; promptTimes.push([e.t, "c" + Math.floor(e.t * 1000), e.mid === true]); evs.push(e); }
  for (const e of promptEvs) { if (!first || e.t < first) first = e.t; if (e.t > last) last = e.t; }
  if (!interactive) for (const e of evs) e.prompt = -1;
  const { active, perPrompt, turnaround } = foldEvents(evs, interactive ? promptTimes.length : 0, day);
  return {
    src: "codex", kind, sid, first: Math.floor(first), last: Math.ceil(last), calls,
    tools: toolsByDay, errs, scriptOps: {}, scriptErrs: {},
    prompts: interactive ? promptTimes.map(([t, id, mid], i) => [Math.floor(t), id, perPrompt[i][0], perPrompt[i][1], mid ? 1 : 0, turnaround[i]] as PromptTuple) : [],
    aborts: interactive ? aborts.map(Math.floor) : [],
    asks: interactive ? asks.map(Math.floor) : [],
    active,
  };
}

// ---------- discovery ----------

/** rel is the transcript's path under its root ("cc/<dir>/<file>", "codex/<y>/<m>/<d>/<file>", "codexhome/<agent>/sessions/..."): the cache key, the same whichever account slot or symlink reached the root. */
export interface Found { path: string; rel: string; src: "cc" | "codex"; place: Place }

const realOr = (d: string) => { try { return realpathSync(d); } catch { return d; } };

/**
 * Every transcript under the Claude Code projects root, the Codex sessions root and each isolated codex home's sessions
 * (<codexHomes>/<agent>/sessions, where the Sol, Astra and researcher workers run; symlinks resolved first). A missing root yields nothing.
 */
export function discover(projectsRoot: string, codexRoot: string, codexHomesRoot?: string): Found[] {
  const out: Found[] = [];
  const projectsDir = realOr(projectsRoot), codexDir = realOr(codexRoot);
  const ls = (d: string) => { try { return readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  const add = (path: string, src: "cc" | "codex", place: Place, root = src === "cc" ? projectsDir : codexDir, prefix: string = src) => out.push({ path, src, place, rel: prefix + "/" + relative(root, path) });
  for (const proj of ls(projectsDir)) {
    if (!proj.isDirectory()) continue;
    const pd = join(projectsDir, proj.name);
    for (const e of ls(pd)) {
      if (e.isFile() && e.name.endsWith(".jsonl")) { add(join(pd, e.name), "cc", "top"); continue; }
      if (!e.isDirectory()) continue;
      const sub = join(pd, e.name, "subagents");
      for (const s of ls(sub)) {
        if (s.isFile() && s.name.endsWith(".jsonl")) add(join(sub, s.name), "cc", "subagent");
        else if (s.isDirectory() && s.name === "workflows") {
          for (const w of ls(join(sub, "workflows"))) {
            if (!w.isDirectory()) continue;
            for (const a of ls(join(sub, "workflows", w.name))) if (a.isFile() && a.name.endsWith(".jsonl")) add(join(sub, "workflows", w.name, a.name), "cc", "workflow");
          }
        }
      }
    }
  }
  const walk = (d: string, root: string, prefix: string) => { for (const e of ls(d)) { const p = join(d, e.name); if (e.isDirectory()) walk(p, root, prefix); else if (e.isFile() && e.name.endsWith(".jsonl")) add(p, "codex", "top", root, prefix); } };
  walk(codexDir, codexDir, "codex");
  if (codexHomesRoot) {
    const homes = realOr(codexHomesRoot);
    for (const h of ls(homes)) {
      if (!h.isDirectory()) continue;
      const sessions = realOr(join(homes, h.name, "sessions"));
      if (sessions !== codexDir) walk(sessions, homes, "codexhome"); // CODEX_HOME may itself point at one of the homes
    }
  }
  return out;
}

export const fileKey = (rel: string) => createHash("sha1").update(rel).digest("hex").slice(0, 20);

// ---------- corrections ----------

/** A wall-clock time ("2031-03-04T10:01:00") in an IANA zone, as epoch ms; the zone's offset is read at that instant, so DST is right. */
export function zonedEpochMs(local: string, tz: string): number {
  const guess = Date.parse(local + "Z");
  if (!Number.isFinite(guess)) return NaN;
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return guess - (asUtc - guess);
}

/** FAILURES captures with capture_source: correction, as epoch seconds, session id and the capture's own local day. Frontmatter only (the first 1 KB). */
export function readCorrections(failuresDir: string): { t: number; sid: string; day: string }[] {
  const out: { t: number; sid: string; day: string }[] = [];
  const ls = (d: string) => { try { return readdirSync(d); } catch { return []; } };
  for (const month of ls(failuresDir)) {
    if (!/^\d{4}-\d\d$/.test(month)) continue;
    for (const dir of ls(join(failuresDir, month))) {
      let head = "";
      try { head = readFileSync(join(failuresDir, month, dir, "CONTEXT.md"), "utf8").slice(0, 1024); } catch { continue; }
      const fm = (k: string) => head.match(new RegExp("^" + k + ":\\s*(.+)$", "m"))?.[1].trim() ?? "";
      if (fm("capture_source") !== "correction") continue;
      const sid = fm("session_id");
      const ts = fm("timestamp").match(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(?::\d\d)?)\s*([A-Z]{2,4}|[+-]\d\d:?\d\d|Z)?/);
      if (!sid || !ts) continue;
      const zone = ts[3] ?? "";
      const local = ts[1] + "T" + (ts[2].length === 5 ? ts[2] + ":00" : ts[2]);
      // A zone abbreviation is the one the capture was stamped with, the principal's own zone, so its wall time is read there.
      const t = (zone === "UTC" || zone === "GMT" || zone === "Z" ? Date.parse(local + "Z") : /^[+-]/.test(zone) ? Date.parse(local + zone) : zone ? zonedEpochMs(local, principalTimezone()) : Date.parse(local)) / 1000;
      if (!Number.isFinite(t)) continue;
      out.push({ t: Math.floor(t), sid, day: ts[1] });
    }
  }
  return out;
}

// ---------- worker runs (Replay's worker-run stream) ----------

/**
 * One worker-run row as a run summary, or null when the row is not a well-formed worker run. Reads only the row id, its
 * time and data.{model, runner, verdict, duration_ms, tokens}: the slug, folder, session and title never leave this function.
 */
export function workerRunFromRow(row: unknown, aliases: ModelAlias[] = []): WorkerRunSummary | null {
  const r = row as { id?: unknown; ts?: unknown; stream?: unknown; data?: Record<string, unknown> } | null;
  if (!r || r.stream !== "worker-run" || typeof r.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(r.id) || !r.data || typeof r.data !== "object") return null;
  const d = r.data;
  const endMs = typeof r.ts === "string" ? Date.parse(r.ts) : NaN;
  const dur = d.duration_ms;
  if (!Number.isFinite(endMs) || typeof dur !== "number" || !Number.isFinite(dur) || dur < 0) return null;
  if (typeof d.model !== "string" || !d.model || typeof d.verdict !== "string") return null;
  const runner = d.runner === "codex" || d.runner === "gemini" || d.runner === "agy" ? d.runner : "other";
  const tokens = d.tokens as { output?: unknown } | null | undefined;
  const empty = d.verdict === "success" && !!tokens && typeof tokens.output === "number" && tokens.output === 0;
  const startMs = endMs - dur;
  return {
    id: r.id, start: Math.floor(startMs / 1000), end: Math.ceil(endMs / 1000),
    model: modelLabel(d.model, startMs, aliases), runner,
    failed: d.verdict !== "success" || empty ? 1 : 0, sec: Math.round(dur / 1000),
  };
}

/** Worker-run rows from Replay segments dated fromDate (UTC) or later, through Replay's own reader. Loaded lazily so the Pulse route, which never collects, never loads the record. */
export function readReplayWorkerRows(fromDate?: string): unknown[] {
  const { scan } = require("../REPLAY/index") as typeof import("../REPLAY/index");
  return scan({ streams: ["worker-run"], classes: ["personal"], fromDate }).rows;
}

const utcDay = (tSec: number) => new Date(tSec * 1000).toISOString().slice(0, 10);

// ---------- the view cache ----------

/** The delegate kind of a thread that worked from a brief, or null for an interactive (direct) thread. */
export function delegateKind(kind: ThreadKind): DelegateKind | null {
  return kind === "main" || kind === "codex" ? null : kind === "codex-sub" ? "subagent" : kind;
}

/** The model that made most of a thread's calls, or null when it made none. */
const topModel = (calls: Record<string, number>): string | null => {
  let best: string | null = null, n = -1;
  for (const [m, c] of Object.entries(calls)) if (c > n || (c === n && best !== null && m.localeCompare(best) < 0)) { best = m; n = c; }
  return best;
};
const sumValues = (o: Record<string, number>) => { let s = 0; for (const v of Object.values(o)) s += v; return s; };

/**
 * Pairs each codex worker run with the codex exec session it left, when there is one: same model label, the session
 * starting inside the run or up to WORKER_MATCH_SLACK_SEC before it, nearest start first. Each session pairs once.
 * Returns run id → index into files. Pure.
 */
export function matchWorkerSessions(files: FileSummary[], workers: WorkerRunSummary[]): Map<string, number> {
  const byLabel = new Map<string, number[]>();
  files.forEach((f, i) => { if (f.src !== "codex" || f.kind !== "codex-exec") return; const m = topModel(f.calls); if (m) (byLabel.get(m) ?? byLabel.set(m, []).get(m)!).push(i); });
  const used = new Set<number>();
  const out = new Map<string, number>();
  for (const w of [...workers].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))) {
    if (w.runner !== "codex") continue;
    let best = -1, gap = Infinity;
    for (const i of byLabel.get(w.model) ?? []) {
      if (used.has(i)) continue;
      const f = files[i];
      if (f.first < w.start - WORKER_MATCH_SLACK_SEC || f.first > w.end) continue;
      const g = Math.abs(f.first - w.start);
      if (g < gap) { gap = g; best = i; }
    }
    if (best >= 0) { used.add(best); out.set(w.id, best); }
  }
  return out;
}

/** Joins every file summary and worker run into prompt sessions, delegate groups, daily totals and corrections. Pure. */
export function buildAgents(files: FileSummary[], corrections: { t: number; sid: string; day: string }[], tz: string, generated: string, collect: Omit<AgentsCache["collect"], "correctionsMatched" | "correctionsUnmatched" | "threads" | "workerRuns" | "workerMatched">, workers: WorkerRunSummary[] = []): AgentsCache {
  const day = dayFn(tz);
  const daily: AgentsCache["daily"] = {};
  const dayRow = (d: string) => (daily[d] ??= { prompts: 0, agentSec: 0, agentSecDirect: 0 });
  const threads: Record<string, number> = {};
  for (const f of files) {
    bump(threads, f.kind);
    const direct = delegateKind(f.kind) === null;
    for (const [d, s] of Object.entries(f.active)) { const row = dayRow(d); row.agentSec += s; if (direct) row.agentSecDirect += s; }
  }
  // delegate runs: every thread that worked from a brief, and every worker run; a worker run that left a codex session is that one run
  const matched = matchWorkerSessions(files, workers);
  const workerOf = new Map<number, WorkerRunSummary>();
  for (const w of workers) { const i = matched.get(w.id); if (i !== undefined) workerOf.set(i, w); }
  const groups = new Map<string, DelegateGroup>();
  const group = (d: string, model: string, kind: DelegateKind) => {
    const k = d + "\x00" + model + "\x00" + kind;
    let g = groups.get(k);
    if (!g) { g = { day: d, model, kind, runs: 0, agentSec: 0, mins: [], toolRuns: 0, toolCalls: 0, toolErrors: 0, failRuns: 0, failed: 0, tools: {} }; groups.set(k, g); }
    return g;
  };
  files.forEach((f, i) => {
    const dk = delegateKind(f.kind);
    const model = dk ? topModel(f.calls) : null;
    if (!dk || !model || !f.first) return;
    const w = workerOf.get(i);
    const g = group(day(f.first), model, w ? "worker" : dk);
    const sec = sumValues(f.active);
    g.runs++; g.agentSec += sec; g.mins.push(Math.round(sec / 6) / 10);
    g.toolRuns++;
    for (const ts of Object.values(f.tools)) for (const [k, n] of Object.entries(ts)) { g.toolCalls += n; bump(g.tools, k, n); }
    g.toolErrors += sumValues(f.errs);
    if (w) { g.failRuns++; g.failed += w.failed; }
  });
  for (const w of workers) {
    if (matched.has(w.id)) continue;
    const d = day(w.start);
    const g = group(d, w.model, "worker");
    g.runs++; g.agentSec += w.sec; g.mins.push(Math.round(w.sec / 6) / 10);
    g.failRuns++; g.failed += w.failed;
    dayRow(d).agentSec += w.sec; // a run with no session of its own: its wall time is agent time, all of it delegated
  }
  // prompt sessions: interactive threads grouped by session id (a resumed or compacted session is one session)
  const sessionsByKey = new Map<string, FileSummary[]>();
  for (const f of files) {
    if (delegateKind(f.kind) !== null) continue;
    const k = f.src + ":" + (f.sid || "?" + f.first);
    (sessionsByKey.get(k) ?? sessionsByKey.set(k, []).get(k)!).push(f);
  }
  const seenPrompt = new Set<string>();
  const sessions: SessionView[] = [];
  const span = new Map<string, { first: number; last: number; model: string | null }>();
  for (const [k, fs] of sessionsByKey) {
    const calls: Record<string, number> = {};
    const tools: SessionView["tools"] = {};
    const errs: SessionView["errs"] = {};
    const scriptOps: SessionView["scriptOps"] = {}, scriptErrs: SessionView["scriptErrs"] = {};
    const active: SessionView["active"] = {};
    const prompts: SessionView["prompts"] = [];
    const aborts: string[] = [], asks: string[] = [];
    let first = Infinity, last = 0;
    for (const f of fs.sort((a, b) => a.first - b.first)) {
      for (const [m, n] of Object.entries(f.calls)) bump(calls, m, n);
      for (const [d, ts] of Object.entries(f.tools)) { const row = (tools[d] ??= {}); for (const [tk, n] of Object.entries(ts)) bump(row, tk, n); }
      for (const [d, n] of Object.entries(f.errs)) bump(errs, d, n);
      for (const [d, n] of Object.entries(f.scriptOps ?? {})) bump(scriptOps, d, n);
      for (const [d, n] of Object.entries(f.scriptErrs ?? {})) bump(scriptErrs, d, n);
      for (const [d, n] of Object.entries(f.active)) bump(active, d, n);
      for (const [t, id, c, w, mid, ta] of f.prompts) {
        if (seenPrompt.has(id)) continue; // a forked transcript repeats the prompts it was forked from
        seenPrompt.add(id);
        prompts.push([t, day(t), c, w, mid, ta]);
      }
      for (const t of f.aborts) aborts.push(day(t));
      for (const t of f.asks) asks.push(day(t));
      if (f.first && f.first < first) first = f.first;
      if (f.last > last) last = f.last;
    }
    const model = topModel(calls);
    span.set(k, { first, last, model });
    if (!prompts.length && !aborts.length) continue;
    prompts.sort((a, b) => a[0] - b[0]);
    sessions.push({ sid: k.slice(k.indexOf(":") + 1), src: fs[0].src, model, prompts, aborts, asks, tools, errs, scriptOps, scriptErrs, active });
  }
  const firstSeen: Record<string, number> = {};
  for (const s of sessions) {
    for (const p of s.prompts) dayRow(p[1]).prompts++;
    if (s.model && s.prompts.length && (firstSeen[s.model] === undefined || s.prompts[0][0] < firstSeen[s.model])) firstSeen[s.model] = s.prompts[0][0];
  }
  // a correction belongs to a prompt session when the ids match and the capture falls inside the session, give or take CORRECTION_SLACK_SEC
  const bySid = new Map<string, { first: number; last: number; model: string | null }>();
  for (const [k, s] of span) { const sid = k.slice(k.indexOf(":") + 1); if (!bySid.has(sid) || k.startsWith("cc:")) bySid.set(sid, s); }
  let cMatched = 0, cUnmatched = 0;
  const corr: AgentsCache["corrections"] = [];
  for (const c of corrections) {
    const s = bySid.get(c.sid);
    if (s && c.t >= s.first - CORRECTION_SLACK_SEC && c.t <= s.last + CORRECTION_SLACK_SEC) { cMatched++; corr.push([c.day, s.model]); }
    else { cUnmatched++; corr.push([c.day, null]); }
  }
  for (const d of Object.keys(daily)) { daily[d].agentSec = Math.round(daily[d].agentSec); daily[d].agentSecDirect = Math.round(daily[d].agentSecDirect); }
  const days = Object.keys(daily).sort();
  const workerDays = workers.map((w) => day(w.start)).sort();
  return {
    v: CACHE_VERSION, generated, timezone: tz, since: days[0] ?? null,
    sessions: sessions.sort((a, b) => (a.prompts[0]?.[0] ?? 0) - (b.prompts[0]?.[0] ?? 0)),
    corrections: corr, daily,
    delegates: [...groups.values()].sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model) || a.kind.localeCompare(b.kind)),
    workerRunsFrom: workerDays[0] ?? null,
    firstSeen,
    collect: { ...collect, threads, correctionsMatched: cMatched, correctionsUnmatched: cUnmatched, workerRuns: workers.length, workerMatched: matched.size },
  };
}

// ---------- the API view (pure; the Pulse route calls it) ----------

export interface ProjectRow { project: string; day: string }

const addDays = (day: string, n: number) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const monthsBetween = (a: string, b: string) => { const out: string[] = []; let y = +a.slice(0, 4), m = +a.slice(5, 7); const ey = +b.slice(0, 4), em = +b.slice(5, 7); while (y < ey || (y === ey && m <= em)) { out.push(y + "-" + String(m).padStart(2, "0")); m++; if (m > 12) { m = 1; y++; } } return out; };

/** Projects started (cumulative, by first commit month) against projects with commits on 5 or more distinct days in the month, for every month in [from, to]. */
export function projectMonths(rows: ProjectRow[], from: string, to: string): { month: string; startedCumulative: number; active5d: number }[] {
  if (!rows.length) return [];
  const firstMonth = new Map<string, string>();
  const daysIn = new Map<string, Set<string>>();
  for (const r of rows) {
    const m = r.day.slice(0, 7);
    const f = firstMonth.get(r.project); if (!f || m < f) firstMonth.set(r.project, m);
    const k = m + "\x00" + r.project; (daysIn.get(k) ?? daysIn.set(k, new Set()).get(k)!).add(r.day);
  }
  const starts = [...firstMonth.values()].sort();
  const start = from.slice(0, 7) < starts[0] ? starts[0] : from.slice(0, 7);
  const active = new Map<string, number>();
  for (const [k, set] of daysIn) if (set.size >= 5) { const m = k.slice(0, 7); active.set(m, (active.get(m) ?? 0) + 1); }
  return monthsBetween(start + "-01", to).map((month) => {
    let startedCumulative = 0; for (const s of starts) if (s <= month) startedCumulative++; else break;
    return { month, startedCumulative, active5d: active.get(month) ?? 0 };
  });
}

/** Nearest-rank percentile (q in 0..1) of a list; 0 for an empty list. */
const pct = (xs: number[], q: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]; };
const p90 = (xs: number[]) => pct(xs, 0.9);
/** a / b, or null when b is 0: a rate the record cannot give is null, never 0. */
const per = (a: number, b: number, k = 1) => (b ? (k * a) / b : null);
const mixOf = (tools: Record<string, number>) => {
  const total = sumValues(tools);
  return Object.entries(tools).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([tool, n]) => ({ tool, n, share: total ? n / total : 0 }));
};

/**
 * The /api/velocity/workshop payload for [from, to] from the view cache alone (plus the commit counts per local day the
 * route passes in). Never reads a transcript or the record.
 * models[] is the direct band (typed prompts); delegates[] is every model that worked from a brief.
 */
export function agentsView(cache: AgentsCache | null, range: { from: string; to: string }, today: string, projects: ReturnType<typeof projectMonths>, commitsByDay: Record<string, number> = {}) {
  const notes = { coverageFrom: null as string | null, droppedModels: 0, droppedPrompts: 0, correctionsSource: "FAILURES captures", attribution: "session -> model that made most calls", minPrompts: MIN_MODEL_PROMPTS, idleGapMinutes: IDLE_GAP_SEC / 60, turnaroundMaxMinutes: TURNAROUND_MAX_SEC / 60, workerRunsFrom: null as string | null };
  const emptyTotals = { prompts: 0, sessions: 0, aborts: 0, corrections: 0, agentHours: 0, midTurn: 0, redirects: 0, questions: 0, toolCalls: 0, toolErrors: 0, toolErrorsPer100: null as number | null, scriptOps: 0, scriptErrors: 0, scriptErrorsPer100: null as number | null,
    agentHoursDirect: 0, agentHoursDelegated: 0, delegatedShare: null as number | null, agentMinutesPerPrompt: null as number | null, agentMinutesPerPromptDirect: null as number | null, turnaroundP50Min: null as number | null, turnaroundP90Min: null as number | null };
  if (!cache) return { generated: null, range, totals: emptyTotals, models: [], delegates: [], daily: [], monthly: [], projects, notes };
  notes.workerRunsFrom = cache.workerRunsFrom ?? null;
  // Coverage starts on the first full day with interactive Claude Code prompts: before it the transcripts were pruned, and
  // the subagent and Codex threads that survived would read as a cliff. Pruning cuts the earliest day partway through, so
  // coverage begins the day after the earliest prompt's day. Every prompt, model and hour figure starts there; projects keep full history.
  let earliest: string | null = null;
  for (const s of cache.sessions) if (s.src === "cc" && s.prompts.length && (earliest === null || s.prompts[0][1] < earliest)) earliest = s.prompts[0][1];
  const coverageFrom = earliest ? addDays(earliest, 1) : null;
  notes.coverageFrom = coverageFrom;
  const from = coverageFrom && coverageFrom > range.from ? coverageFrom : range.from;
  const to = range.to;
  const inR = (d: string) => d >= from && d <= to;
  const all = { prompts: 0, sessions: 0, aborts: 0, corrections: 0, midTurn: 0, questions: 0, toolCalls: 0, toolErrors: 0, scriptOps: 0, scriptErrors: 0 };
  const turnMins: number[] = [];
  interface Acc { model: string; sessions: number; prompts: number; aborts: number; midTurn: number; questions: number; corrections: number; work: number[]; calls: number; tools: Record<string, number>; toolErrors: number; scriptOps: number; scriptErrors: number; agentSec: number }
  const acc = new Map<string, Acc>();
  let unattributed = 0;
  for (const s of cache.sessions) {
    const ps = s.prompts.filter((p) => inR(p[1]));
    const ab = s.aborts.filter(inR).length;
    if (!ps.length && !ab) continue;
    const mid = ps.reduce((n, p) => n + (p[4] === 1 ? 1 : 0), 0);
    const qs = s.asks.filter(inR).length;
    let tc = 0; const tools: Record<string, number> = {};
    for (const [d, ts] of Object.entries(s.tools)) if (inR(d)) for (const [k, n] of Object.entries(ts)) { bump(tools, k, n); tc += n; }
    let te = 0; for (const [d, n] of Object.entries(s.errs)) if (inR(d)) te += n;
    let so = 0, se = 0;
    for (const [d, n] of Object.entries(s.scriptOps ?? {})) if (inR(d)) so += n;
    for (const [d, n] of Object.entries(s.scriptErrs ?? {})) if (inR(d)) se += n;
    let sec = 0; for (const [d, n] of Object.entries(s.active)) if (inR(d)) sec += n;
    for (const p of ps) if (p[5] >= 0 && p[5] <= TURNAROUND_MAX_SEC) turnMins.push(p[5] / 60);
    all.sessions++; all.prompts += ps.length; all.aborts += ab; all.midTurn += mid; all.questions += qs; all.toolCalls += tc; all.toolErrors += te; all.scriptOps += so; all.scriptErrors += se;
    if (!s.model) { unattributed += ps.length; continue; }
    const a = acc.get(s.model) ?? { model: s.model, sessions: 0, prompts: 0, aborts: 0, midTurn: 0, questions: 0, corrections: 0, work: [], calls: 0, tools: {}, toolErrors: 0, scriptOps: 0, scriptErrors: 0, agentSec: 0 };
    a.sessions++; a.prompts += ps.length; a.aborts += ab; a.midTurn += mid; a.questions += qs; a.toolErrors += te; a.scriptOps += so; a.scriptErrors += se; a.agentSec += sec;
    for (const p of ps) { a.work.push(p[3] / 60); a.calls += p[2]; }
    for (const [k, n] of Object.entries(tools)) bump(a.tools, k, n);
    acc.set(s.model, a);
  }
  for (const [d, m] of cache.corrections) if (m && inR(d)) { all.corrections++; const a = acc.get(m); if (a) a.corrections++; }
  const kept = [...acc.values()].filter((a) => a.prompts >= MIN_MODEL_PROMPTS);
  const dropped = [...acc.values()].filter((a) => a.prompts < MIN_MODEL_PROMPTS);
  notes.droppedModels = dropped.length;
  notes.droppedPrompts = dropped.reduce((s, a) => s + a.prompts, 0) + unattributed;
  kept.sort((a, b) => (cache.firstSeen[a.model] ?? 0) - (cache.firstSeen[b.model] ?? 0) || a.model.localeCompare(b.model));
  const models = kept.map((a) => {
    const toolCalls = sumValues(a.tools);
    const redirects = a.midTurn + a.aborts;
    return { model: a.model, sessions: a.sessions, prompts: a.prompts, aborts: a.aborts, abortsPer100: a.prompts ? (100 * a.aborts) / a.prompts : 0,
      midTurn: a.midTurn, redirects, redirectsPer100: a.prompts ? (100 * redirects) / a.prompts : 0,
      questions: a.questions, questionsPer100: a.prompts ? (100 * a.questions) / a.prompts : 0,
      corrections: a.corrections, correctionsPer100: a.prompts ? (100 * a.corrections) / a.prompts : 0,
      p90MinutesPerPrompt: p90(a.work), toolCallsPerPrompt: a.prompts ? a.calls / a.prompts : 0,
      toolCalls, toolErrors: a.toolErrors, toolErrorsPer100: per(a.toolErrors, toolCalls, 100),
      scriptOps: a.scriptOps, scriptErrors: a.scriptErrors, scriptErrorsPer100: per(a.scriptErrors, a.scriptOps, 100), agentHours: a.agentSec / 3600,
      toolMix: mixOf(a.tools) };
  });
  // the delegate band: one row per model that worked from a brief, every run in range, no floor
  interface DAcc { model: string; sources: Record<string, number>; runs: number; agentSec: number; mins: number[]; toolRuns: number; toolCalls: number; toolErrors: number; failRuns: number; failed: number; tools: Record<string, number> }
  const dacc = new Map<string, DAcc>();
  for (const g of cache.delegates ?? []) {
    if (!inR(g.day)) continue;
    const a = dacc.get(g.model) ?? { model: g.model, sources: {}, runs: 0, agentSec: 0, mins: [], toolRuns: 0, toolCalls: 0, toolErrors: 0, failRuns: 0, failed: 0, tools: {} };
    bump(a.sources, g.kind, g.runs); a.runs += g.runs; a.agentSec += g.agentSec; for (const m of g.mins) a.mins.push(m);
    a.toolRuns += g.toolRuns; a.toolCalls += g.toolCalls; a.toolErrors += g.toolErrors; a.failRuns += g.failRuns; a.failed += g.failed;
    for (const [k, n] of Object.entries(g.tools)) bump(a.tools, k, n);
    dacc.set(g.model, a);
  }
  const delegates = [...dacc.values()].sort((a, b) => b.agentSec - a.agentSec || a.model.localeCompare(b.model)).map((a) => ({
    model: a.model,
    sources: Object.entries(a.sources).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([kind, runs]) => ({ kind: kind as DelegateKind, runs })),
    runs: a.runs, agentHours: a.agentSec / 3600, p90MinutesPerRun: p90(a.mins),
    toolCallsPerRun: a.toolRuns ? a.toolCalls / a.toolRuns : null,
    toolErrorsPer100: a.toolRuns ? per(a.toolErrors, a.toolCalls, 100) : null,
    failedShare: a.failRuns ? a.failed / a.failRuns : null,
    toolMix: mixOf(a.tools),
  }));
  const start = cache.since && cache.since > from ? cache.since : from;
  const end = to < today ? to : today;
  const daily: { day: string; prompts: number; agentHours: number; agentHoursDirect: number; agentHoursDelegated: number }[] = [];
  if (cache.since) for (let d = start; d <= end; d = addDays(d, 1)) {
    const r = cache.daily[d];
    const sec = r?.agentSec ?? 0, direct = r?.agentSecDirect ?? 0;
    daily.push({ day: d, prompts: r?.prompts ?? 0, agentHours: sec / 3600, agentHoursDirect: direct / 3600, agentHoursDelegated: (sec - direct) / 3600 });
  }
  const byMonth = new Map<string, { days: number; prompts: number; hours: number; commits: number }>();
  for (const r of daily) { const m = r.day.slice(0, 7); const b = byMonth.get(m) ?? { days: 0, prompts: 0, hours: 0, commits: 0 }; b.days++; b.prompts += r.prompts; b.hours += r.agentHours; b.commits += commitsByDay[r.day] ?? 0; byMonth.set(m, b); }
  const monthly = [...byMonth.entries()].map(([month, b]) => ({ month, promptsPerDay: b.prompts / b.days, agentHoursPerDay: b.hours / b.days,
    commits: b.commits, commitsPer100Prompts: per(b.commits, b.prompts, 100), agentMinutesPerPrompt: per(b.hours * 60, b.prompts) }));
  // totals cover every typed prompt in range, kept and dropped models alike: sum(models[].prompts) + notes.droppedPrompts = totals.prompts = sum(daily[].prompts)
  const agentHours = daily.reduce((s, r) => s + r.agentHours, 0);
  const agentHoursDirect = daily.reduce((s, r) => s + r.agentHoursDirect, 0);
  const agentHoursDelegated = daily.reduce((s, r) => s + r.agentHoursDelegated, 0);
  const totals = { ...all, agentHours, redirects: all.midTurn + all.aborts, toolErrorsPer100: per(all.toolErrors, all.toolCalls, 100), scriptErrorsPer100: per(all.scriptErrors, all.scriptOps, 100),
    agentHoursDirect, agentHoursDelegated, delegatedShare: per(agentHoursDelegated, agentHours),
    agentMinutesPerPrompt: per(agentHours * 60, all.prompts), agentMinutesPerPromptDirect: per(agentHoursDirect * 60, all.prompts),
    turnaroundP50Min: turnMins.length ? pct(turnMins, 0.5) : null, turnaroundP90Min: turnMins.length ? pct(turnMins, 0.9) : null };
  return { generated: cache.generated, range, totals, models, delegates, daily, monthly, projects, notes };
}

// ---------- privacy ----------

const SAFE_STRING = /^[A-Za-z0-9 .:_+\-\/()?<>]{0,64}$/;
/** Every string anywhere in a cache is short and plain: a day, a time, a model label, a tool key, an id. Prompt text, file contents and secrets cannot pass. */
export function assertPlainStrings(value: unknown, path = "$"): void {
  if (typeof value === "string") { invariant(SAFE_STRING.test(value), "agents cache holds only short plain strings; " + path + " is not one (length " + value.length + ")"); return; }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) assertPlainStrings(value[i], path + "[" + i + "]"); return; }
  if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { invariant(SAFE_STRING.test(k), "agents cache key at " + path + " is not a plain short string"); assertPlainStrings(v, path + "." + k); }
}

// ---------- collector ----------

export interface CollectOptions {
  projectsDir: string; codexDir: string; failuresDir: string; stateDir: string; tz: string; aliases?: ModelAlias[]; full?: boolean; now?: Date;
  /** the isolated codex homes root (<root>/<agent>/sessions); absent reads none */
  codexHomesDir?: string;
  /** worker-run rows from Replay segments dated on or after the given UTC day; absent reads none */
  workerRows?: (fromDate?: string) => unknown[];
}

function writeAtomic(path: string, data: string) { const tmp = path + ".tmp"; writeFileSync(tmp, data); renameSync(tmp, path); }

/** Incremental collection: reparses only transcripts whose size or mtime moved, keeps summaries of transcripts that are gone, rereads the last day or two of worker runs, then rebuilds agents.json. */
export function collect(opts: CollectOptions): { cache: AgentsCache; parsed: number; cached: number; bytes: number; ms: number } {
  const t0 = Date.now();
  mkdirSync(opts.stateDir, { recursive: true });
  const filesPath = join(opts.stateDir, "files.json");
  let fc: FilesCache = { v: CACHE_VERSION, tz: opts.tz, files: {}, workers: {} };
  if (!opts.full && existsSync(filesPath)) {
    try { const c = JSON.parse(readFileSync(filesPath, "utf8")) as FilesCache; if (c.v === CACHE_VERSION && c.tz === opts.tz) fc = { ...c, workers: c.workers ?? {} }; } catch { /* unreadable cache: rebuild from the transcripts */ }
  }
  let parsed = 0, cached = 0, bytes = 0;
  // worker runs: Replay is the record, so each run rereads from the day before the newest run already held
  let workersChanged = false;
  if (opts.workerRows) {
    const held = Object.values(fc.workers);
    const newest = held.reduce((m, w) => Math.max(m, w.end), 0);
    const fromDate = newest ? utcDay(newest - 86400) : undefined;
    for (const row of opts.workerRows(fromDate)) {
      const w = workerRunFromRow(row, opts.aliases);
      if (!w) continue;
      const key = fileKey("worker/" + w.id);
      const prev = fc.workers[key];
      if (prev && prev.end === w.end && prev.failed === w.failed && prev.model === w.model) continue;
      fc.workers[key] = w; workersChanged = true;
    }
  }
  for (const f of discover(opts.projectsDir, opts.codexDir, opts.codexHomesDir)) {
    let st; try { st = statSync(f.path); } catch { continue; }
    const key = fileKey(f.rel);
    const prev = fc.files[key];
    if (prev && prev.size === st.size && prev.mtime === Math.floor(st.mtimeMs)) { cached++; continue; }
    let text: string;
    try { text = readFileSync(f.path, "utf8"); } catch { continue; }
    const s = f.src === "cc" ? parseClaudeTranscript(text, f.place, opts.tz, opts.aliases) : parseCodexSession(text, opts.tz, opts.aliases);
    fc.files[key] = { v: CACHE_VERSION, size: st.size, mtime: Math.floor(st.mtimeMs), ...s };
    parsed++; bytes += st.size;
  }
  const corrections = readCorrections(opts.failuresDir);
  const all = Object.values(fc.files);
  const workers = Object.values(fc.workers);
  const cache = buildAgents(all, corrections, opts.tz, (opts.now ?? new Date()).toISOString(), { files: all.length, cached, parsed, bytesParsed: bytes, ms: 0 }, workers);

  // persistent writes: a wrong value here is served as fact on the Velocity page until the next run
  invariant(fc.v === CACHE_VERSION && Object.keys(fc.files).every((k) => /^[0-9a-f]{20}$/.test(k)) && Object.keys(fc.workers).every((k) => /^[0-9a-f]{20}$/.test(k)), "files.json is keyed only by path and row-id hashes");
  if (parsed > 0 || workersChanged || !existsSync(filesPath)) {
    for (const s of all) invariant(s.v === CACHE_VERSION && s.size >= 0 && s.prompts.every((p) => p.length === 6 && p[2] >= 0 && p[3] >= 0 && (p[4] === 0 || p[4] === 1) && p[5] >= -1), "every file summary is current and its prompt tuples are well formed");
    for (const w of workers) invariant(w.sec >= 0 && w.end >= w.start && (w.failed === 0 || w.failed === 1), "every worker run has a non-negative duration and a 0/1 outcome");
    assertPlainStrings(fc);
    writeAtomic(filesPath, JSON.stringify(fc));
  }
  const promptSum = cache.sessions.reduce((s, x) => s + x.prompts.length, 0);
  const dailySum = Object.values(cache.daily).reduce((s, d) => s + d.prompts, 0);
  invariant(promptSum === dailySum, "agents.json daily prompts (" + dailySum + ") equal the prompts held by its sessions (" + promptSum + ")");
  for (const [d, r] of Object.entries(cache.daily)) invariant(r.agentSecDirect >= 0 && r.agentSecDirect <= r.agentSec, "agents.json " + d + ": direct agent seconds (" + r.agentSecDirect + ") lie within the day's total (" + r.agentSec + "), so direct + delegated = total");
  const delegatedRuns = cache.delegates.reduce((s, g) => s + g.runs, 0);
  invariant(cache.delegates.every((g) => g.mins.length === g.runs && g.toolRuns <= g.runs && g.failRuns <= g.runs && g.failed <= g.failRuns), "every delegate group holds one minute figure per run and no more tool or outcome records than runs");
  invariant(delegatedRuns >= cache.collect.workerRuns, "every worker run is in the delegate band (" + delegatedRuns + " runs, " + cache.collect.workerRuns + " worker runs)");
  invariant(!Number.isNaN(Date.parse(cache.generated)), "agents.json carries a parseable generated time");
  assertPlainStrings(cache);
  cache.collect.ms = Date.now() - t0;
  writeAtomic(join(opts.stateDir, "agents.json"), JSON.stringify(cache));
  return { cache, parsed, cached, bytes, ms: cache.collect.ms };
}

function readConfig(): { timezone?: unknown; model_aliases?: unknown } {
  try { return JSON.parse(readFileSync(lifeosPath("USER", "CONFIG", "velocity.json"), "utf8")); } catch { return {}; }
}

export const defaultStateDir = () => join(getMemoryDir(), "STATE", "velocity", "agents");

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  const stateDir = defaultStateDir();
  if (args.has("--print")) {
    const p = join(stateDir, "agents.json");
    if (!existsSync(p)) { console.log("[VelocityAgents] no cache yet"); process.exit(0); }
    const c = JSON.parse(readFileSync(p, "utf8")) as AgentsCache;
    const prompts = c.sessions.reduce((s, x) => s + x.prompts.length, 0);
    console.log("[VelocityAgents] generated " + c.generated + " · " + c.collect.files + " threads · " + c.sessions.length + " prompt sessions · " + prompts + " prompts since " + c.since);
    process.exit(0);
  }
  const cfg = readConfig();
  const r = collect({
    projectsDir: join(getClaudeDir(), "projects"),
    codexDir: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions"),
    codexHomesDir: codexHomesRoot(),
    workerRows: readReplayWorkerRows,
    failuresDir: join(getMemoryDir(), "LEARNING", "FAILURES"),
    stateDir,
    tz: typeof cfg.timezone === "string" && cfg.timezone ? cfg.timezone : principalTimezone(),
    aliases: Array.isArray(cfg.model_aliases) ? (cfg.model_aliases as ModelAlias[]) : [],
    full: args.has("--full"),
  });
  const prompts = r.cache.sessions.reduce((s, x) => s + x.prompts.length, 0);
  console.log("[VelocityAgents] " + r.parsed + " parsed (" + (r.bytes / 1e9).toFixed(2) + " GB), " + r.cached + " unchanged, " + r.cache.collect.files + " threads, " + r.cache.sessions.length + " prompt sessions, " + prompts + " prompts, " + r.cache.collect.correctionsMatched + " corrections matched, " + r.cache.collect.correctionsUnmatched + " unmatched, " + r.cache.collect.workerRuns + " worker runs (" + r.cache.collect.workerMatched + " paired with a codex session), " + (r.ms / 1000).toFixed(1) + " s");
}
