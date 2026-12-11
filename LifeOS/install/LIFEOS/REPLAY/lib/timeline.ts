/**
 * The session timeline (Replay ISA F22): the rows that put a session's time back together, and the read that turns them
 * into ask-to-usable and ask-to-done per human ask, from the record alone.
 *
 *   recordToolCall  → stream `tool-call`  (owner hooks/EventLogger.hook.ts)  one row per tool call, main session or
 *                                         subagent: tool, harness duration, outcome, background flag and task id, the
 *                                         programs a Bash call ran, a redacted description. Never the raw arguments.
 *   recordTurnEnd   → stream `turn-end`   (owner hooks/TurnOutcome.hook.ts)  one row per Stop: when the turn ended, how
 *                                         far into the transcript, the 1-minute load average.
 *                   → stream `task-done`  (owner hooks/TurnOutcome.hook.ts)  one row per background completion found in
 *                                         the transcript since the last Stop (the harness's queue `enqueue` of a
 *                                         `<task-notification>`), at the time it was enqueued.
 *   buildTimeline / sessionTimeline ← the asks (`turn` rows), each with its first and last turn end, its tool calls and
 *                                     its background tasks.
 *
 * Definitions. An ask is a `turn` row (hooks/TurnRecord.hook.ts) whose origin is not `system`, at its `asked_at`, else
 * its ts; a system turn (a hand-back, a peer message, a notification) is counted inside the ask it falls in. Every
 * other row belongs to the latest ask at or before it, except a completion, which belongs to the ask whose tool
 * call launched it (joined on tool_use_id, else task id). ask-to-usable is the time to the ask's first turn end.
 * ask-to-done is the time to the later of its last turn end and its last background completion, and stays null while a
 * background task it launched has no completion row, so an unfinished ask never reads as done.
 *
 * Cost: a hook loads this file and the record engine and appends, with no network; the Stop scan reads only the
 * transcript bytes written since the previous Stop and finds notifications with indexOf rather than parsing every line.
 * Failure contract as lib/quality.ts: a bad input is refused with a named reason and logged, the record's refusals and
 * spools come back as append() returns them, and only an InvariantViolation escapes.
 * @version 1.0.0.0
 */
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { invariant, InvariantViolation } from "../../TOOLS/Invariant";
import { append, replayStateDir, scan, utcDate } from "./record";
import { isOwnTranscript } from "./turn";
import type { AppendResult, ReplayInput, ReplayRow } from "./types";

// ── Contract ──

export const TIMELINE_STREAMS = ["tool-call", "turn-end", "task-done"] as const;
export type TimelineStream = (typeof TIMELINE_STREAMS)[number];
export const TIMELINE_WRITERS: Readonly<Record<TimelineStream, string>> = Object.freeze({
  "tool-call": "lib:timeline-tool-call",
  "turn-end": "lib:timeline-turn-end",
  "task-done": "lib:timeline-task-done",
});
/** tool-call carries a description in the principal's words, so it is personal; the other two hold ids and numbers. */
export const TIMELINE_CLASSES: Readonly<Record<TimelineStream, "personal" | "system">> = Object.freeze({ "tool-call": "personal", "turn-end": "system", "task-done": "system" });

export const OUTCOMES = ["ok", "error", "interrupted"] as const;
export const TASK_KINDS = ["bash", "agent", "workflow", "other"] as const;
/** Bash programs kept per call; a longer pipeline is one call, and its first programs say what it was. */
export const MAX_BINS = 5;
export const MAX_DESCRIPTION = 160;
/** The most transcript one Stop reads. More than this since the last Stop starts the scan this far from the end. */
export const SCAN_CAP_BYTES = 16 * 1024 * 1024;
/** Completion keys remembered per session, so a notification seen at enqueue and again at delivery is one row. */
const SEEN_KEEP = 500;

export interface ToolCallRecord {
  session_id: string;
  tool: string;
  /** The harness's duration_ms; null when the payload carries none (the row still counts the call). */
  ms: number | null;
  outcome: (typeof OUTCOMES)[number];
  background: boolean;
  /** When the hook saw the call end. The row's ts. */
  ended_at: string;
  tool_use_id?: string;
  /** The background task's id (Bash backgroundTaskId, an async Agent's agentId), so its completion joins. */
  task_id?: string;
  /** The subagent that made the call, when one did. */
  agent_id?: string;
  agent_type?: string;
  exit_code?: number;
  /** The programs a Bash call ran, in order, distinct, at most MAX_BINS. */
  bins?: string[];
  /** Already redacted by the caller; whitespace folded and cut to MAX_DESCRIPTION here. */
  description?: string;
  /** The model an Agent call resolved to. */
  model?: string;
}

export interface TaskDone {
  task_id: string;
  tool_use_id?: string;
  status: string;
  kind: (typeof TASK_KINDS)[number];
  exit_code?: number;
  /** When the harness enqueued the notification: the completion time. */
  at: string;
}

const ID = /^[^\s\u0000-\u001f]{1,160}$/;
const SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const BIN = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,79}$/;
const STATUS = /^[a-z][a-z_-]{0,31}$/;

class Refusal extends Error {}
const refuseIf = (bad: unknown, reason: string): void => { if (bad) throw new Refusal(reason); };
const isStr = (v: unknown): v is string => typeof v === "string";
const isIso = (v: unknown): v is string => isStr(v) && !Number.isNaN(Date.parse(v));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
function compact<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}
function log(stream: TimelineStream, what: string): void {
  try { process.stderr.write(`replay timeline ${stream}: ${what}\n`); } catch { /* stderr closed: the return value still says it */ }
}

/** Build and append one row. A Refusal from `build` and any refusal or spool from append() come back and are logged. */
function write(stream: TimelineStream, build: () => { data: Record<string, unknown>; session: string; ts: string }): AppendResult {
  let input: ReplayInput;
  try {
    const b = build();
    input = { writer: TIMELINE_WRITERS[stream], stream, class: TIMELINE_CLASSES[stream], kind: stream, session: b.session, ts: b.ts, data: compact(b.data) };
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    const refused = `refused: ${message(e)}`;
    log(stream, refused);
    return { ok: false, refused };
  }
  // Built here alone: a wrong writer, class or a missing session is a bug in this file, never an input.
  invariant(input.writer === TIMELINE_WRITERS[stream] && input.class === TIMELINE_CLASSES[stream], `a ${stream} row goes to its own stream under its own writer and class`);
  invariant(isStr(input.session) && SESSION.test(input.session), `a ${stream} row names its session`);
  try {
    const r = append(input);
    if (!r.ok) log(stream, "spooled" in r ? `spooled: ${r.reason}` : `refused by the record: ${r.refused}`);
    return r;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    const refused = `refused: append failed: ${message(e)}`;
    log(stream, refused);
    return { ok: false, refused };
  }
}

// ── Writers ──

/**
 * One tool call: which tool, how long, how it ended, whether it went to the background. The description is the one
 * free-text field, so a row the record refuses because of it (a long path or digest reads as credential-shaped) is
 * written again without it, marked `description_dropped`, rather than losing the call's timing.
 */
export function recordToolCall(r: ToolCallRecord): AppendResult {
  const first = toolCallRow(r, true);
  if (first.ok || !("refused" in first) || first.refused.startsWith("refused:") || !r?.description) return first;
  return toolCallRow(r, false);
}

function toolCallRow(r: ToolCallRecord, withDescription: boolean): AppendResult {
  return write("tool-call", () => {
    refuseIf(!r || typeof r !== "object", "input must be an object");
    refuseIf(!isStr(r.session_id) || !SESSION.test(r.session_id), "session_id must be a session id");
    refuseIf(!isStr(r.tool) || !ID.test(r.tool), "tool must be a tool name");
    refuseIf(r.ms !== null && (typeof r.ms !== "number" || !Number.isFinite(r.ms) || r.ms < 0), "ms must be a non-negative number or null");
    refuseIf(!(OUTCOMES as readonly string[]).includes(r.outcome), `outcome must be one of ${OUTCOMES.join(", ")}`);
    refuseIf(typeof r.background !== "boolean", "background must be a boolean");
    refuseIf(!isIso(r.ended_at), "ended_at must be a timestamp");
    for (const k of ["tool_use_id", "task_id", "agent_id", "agent_type"] as const) refuseIf(r[k] !== undefined && (!isStr(r[k]) || !ID.test(r[k]!)), `${k} must be an id when given`);
    refuseIf(r.exit_code !== undefined && !Number.isInteger(r.exit_code), "exit_code must be an integer when given");
    refuseIf(r.bins !== undefined && (!Array.isArray(r.bins) || r.bins.length > MAX_BINS || !r.bins.every((b) => isStr(b) && BIN.test(b))), `bins must be at most ${MAX_BINS} program names`);
    refuseIf(r.description !== undefined && !isStr(r.description), "description must be text");
    refuseIf(r.model !== undefined && (!isStr(r.model) || !MODEL.test(r.model)), "model must be a model id when given");
    // Whitespace and control characters fold to one space, so a description is always one short line.
    const description = r.description?.replace(/[\s\u0000-\u001f]+/g, " ").trim().slice(0, MAX_DESCRIPTION) || undefined;
    return {
      session: r.session_id, ts: new Date(Date.parse(r.ended_at)).toISOString(),
      data: {
        tool: r.tool, ms: r.ms === null ? null : Math.round(r.ms), outcome: r.outcome, background: r.background,
        tool_use_id: r.tool_use_id, task_id: r.task_id, agent_id: r.agent_id, agent_type: r.agent_type,
        exit_code: r.exit_code, bins: r.bins?.length ? [...r.bins] : undefined, model: r.model,
        description: withDescription ? description : undefined,
        description_dropped: !withDescription && description ? true : undefined,
      },
    };
  });
}

/** One notification block's fields, or null when it does not carry a task id and a status. */
function parseNote(block: string, at: string): TaskDone | null {
  const task = block.match(/<task-id>([^<\s]{1,160})<\/task-id>/)?.[1];
  const status = block.match(/<status>([^<\s]{1,32})<\/status>/)?.[1];
  if (!task || !status || !STATUS.test(status)) return null;
  const tool = block.match(/<tool-use-id>([^<\s]{1,160})<\/tool-use-id>/)?.[1];
  const summary = block.match(/<summary>([^<]{0,400})/)?.[1] ?? "";
  const kind: TaskDone["kind"] = /^Background command/.test(summary) ? "bash" : /^Agent\b/.test(summary) ? "agent" : /workflow/i.test(summary) ? "workflow" : "other";
  const code = summary.match(/exit code (\d{1,3})\b/i)?.[1];
  return compact({ task_id: task, tool_use_id: tool, status, kind, exit_code: code === undefined ? undefined : Number(code), at }) as TaskDone;
}

/**
 * The background completions in a run of transcript lines: each harness queue `enqueue` whose content is a
 * `<task-notification>`, and each user entry the harness itself started with one (turnOrigin task_notification), at the
 * entry's own time. A human prompt that quotes a notification is neither, so it never counts. In text order.
 */
export function taskNotifications(text: string): TaskDone[] {
  const out: TaskDone[] = [];
  let from = 0;
  for (;;) {
    const hit = text.indexOf("<task-notification>", from);
    if (hit < 0) break;
    const start = text.lastIndexOf("\n", hit) + 1;
    const nl = text.indexOf("\n", hit);
    const end = nl < 0 ? text.length : nl;
    from = end + 1;
    let entry: Record<string, unknown>;
    try { entry = JSON.parse(text.slice(start, end)) as Record<string, unknown>; } catch { continue; }
    const at = entry.timestamp;
    if (!isIso(at)) continue;
    let content: string | null = null;
    if (entry.type === "queue-operation" && entry.operation === "enqueue" && isStr(entry.content)) content = entry.content;
    else if (entry.type === "user" && entry.turnOrigin === "task_notification") {
      const c = (entry.message as { content?: unknown } | undefined)?.content;
      content = isStr(c) ? c : Array.isArray(c) ? c.map((p) => (p && typeof p === "object" && isStr((p as { text?: unknown }).text) ? (p as { text: string }).text : "")).join("\n") : null;
    }
    if (!content || !content.trimStart().startsWith("<task-notification>")) continue;
    for (const block of content.split("<task-notification>").slice(1)) {
      const note = parseNote(block, new Date(Date.parse(at)).toISOString());
      if (note) out.push(note);
    }
  }
  return out;
}

interface CursorState { v: 1; offset: number; seen: string[] }

function cursorPath(session: string): string {
  invariant(SESSION.test(session), "a timeline cursor is keyed by a safe session id");
  return join(replayStateDir(), "timeline", `${session}.json`);
}
function readCursor(p: string): CursorState {
  try {
    const s = JSON.parse(readFileSync(p, "utf8")) as CursorState;
    if (s && s.v === 1 && Number.isInteger(s.offset) && s.offset >= 0 && Array.isArray(s.seen) && s.seen.every(isStr)) return s;
  } catch { /* no cursor yet, or a torn one: start from the top of the transcript */ }
  return { v: 1, offset: 0, seen: [] };
}
function writeCursor(p: string, s: CursorState, size: number): void {
  invariant(Number.isInteger(s.offset) && s.offset >= 0 && s.offset <= size, "a timeline cursor sits inside the transcript");
  invariant(s.seen.length <= SEEN_KEEP, "a timeline cursor keeps a bounded seen list");
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, p);
}

export interface TurnEndResult {
  turnEnd: AppendResult | null;
  tasks: AppendResult[];
  /** Why nothing was written, when nothing was. */
  skipped?: string;
}

/**
 * At Stop: one `task-done` row per background completion written to the transcript since this session's last Stop,
 * then one `turn-end` row. Only the session's own Claude Code transcript is read (the turn row's rule), only from the
 * cursor to its last complete line, and at most SCAN_CAP_BYTES of it.
 */
export function recordTurnEnd(opts: { session: string; transcriptPath: string; now?: number; projectsDir?: string }): TurnEndResult {
  const { session, transcriptPath } = opts;
  if (!isStr(session) || !SESSION.test(session)) return { turnEnd: null, tasks: [], skipped: "no session id" };
  if (!isStr(transcriptPath) || !isOwnTranscript(session, transcriptPath, opts.projectsDir)) return { turnEnd: null, tasks: [], skipped: "not the session's own transcript" };
  const now = opts.now ?? Date.now();
  const cpath = cursorPath(session);
  const cursor = readCursor(cpath);
  // An unreadable transcript leaves the cursor where it was, so the next Stop reads what this one could not.
  let size = 0, scannedTo = cursor.offset, skippedBytes = 0;
  let notes: TaskDone[] = [];
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, "r");
    size = fstatSync(fd).size;
    // A cursor past the end means the file was replaced: read it from the top.
    let start = cursor.offset > size ? 0 : cursor.offset;
    if (size - start > SCAN_CAP_BYTES) { skippedBytes = size - SCAN_CAP_BYTES - start; start = size - SCAN_CAP_BYTES; }
    const buf = Buffer.alloc(size - start);
    if (buf.length) readSync(fd, buf, 0, buf.length, start);
    const lastNl = buf.lastIndexOf(10);
    scannedTo = lastNl < 0 ? start : start + lastNl + 1;
    if (lastNl >= 0 && buf.indexOf("<task-notification>") >= 0) notes = taskNotifications(buf.subarray(0, lastNl).toString("utf8"));
  } catch {
    // No transcript yet (a first prompt can stop before it is written): the turn end still lands, at the old offset.
  } finally { if (fd !== null) closeSync(fd); }

  const seen = new Set(cursor.seen);
  const tasks: AppendResult[] = [];
  for (const n of notes) {
    const key = `${n.task_id}:${n.status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tasks.push(write("task-done", () => ({ session, ts: n.at, data: { ...n } as Record<string, unknown> })));
  }
  const turnEnd = write("turn-end", () => ({
    session, ts: new Date(now).toISOString(),
    data: { transcript_offset: scannedTo, load1: Math.round(loadavg()[0]! * 100) / 100, tasks_done: tasks.filter((t) => t.ok).length, skipped_bytes: skippedBytes || undefined },
  }));
  writeCursor(cpath, { v: 1, offset: scannedTo, seen: [...seen].slice(-SEEN_KEEP) }, Math.max(size, scannedTo));
  return { turnEnd, tasks };
}

// ── The read ──

export interface AskTimeline {
  n: number;
  asked_at: string;
  turn_ends: number;
  first_turn_end: string | null;
  last_turn_end: string | null;
  ask_to_usable_ms: number | null;
  ask_to_done_ms: number | null;
  done_at: string | null;
  tool_calls: number;
  /** Summed harness duration of the ask's calls that carry one (parallel calls overlap, so this can exceed wall time). */
  tool_ms: number;
  background: number;
  tasks_done: number;
  /** Turns the harness started inside the ask (hand-backs, peer messages, notifications), from turn rows of origin system. */
  system_turns: number;
  /** Background tasks the ask launched that have no completion row yet. */
  open_tasks: string[];
  longest: { tool: string; ms: number; bins?: string[]; description?: string } | null;
}

export interface SessionTimeline {
  session: string;
  asks: AskTimeline[];
  /** Timeline rows older than the session's first ask in the rows read (a session resumed from before the window). */
  before_first_ask: number;
  rows: number;
}

const rowTime = (r: ReplayRow): number => {
  const d = r.data as Record<string, unknown> | null;
  const asked = r.stream === "turn" && d && isIso(d.asked_at) ? Date.parse(d.asked_at) : NaN;
  return Number.isNaN(asked) ? Date.parse(r.ts) : asked;
};
const iso = (ms: number) => new Date(ms).toISOString();

/** A session's asks rebuilt from its turn, turn-end, tool-call and task-done rows. Pure: rows in, timeline out. */
export function buildTimeline(session: string, all: ReplayRow[]): SessionTimeline {
  const rows = all.filter((r) => r.session === session && (r.stream === "turn" || (TIMELINE_STREAMS as readonly string[]).includes(r.stream)))
    .map((r) => ({ r, t: rowTime(r) })).filter((x) => Number.isFinite(x.t)).sort((a, b) => a.t - b.t);
  // A turn the harness started (a hand-back, a peer message, a notification) is work inside an ask, never a new ask.
  const isAsk = (r: ReplayRow) => r.stream === "turn" && (r.data as { origin?: unknown } | null)?.origin !== "system";
  const askTimes = rows.filter((x) => isAsk(x.r)).map((x) => x.t);
  const asks: AskTimeline[] = askTimes.map((t, i) => ({
    n: i + 1, asked_at: iso(t), turn_ends: 0, first_turn_end: null, last_turn_end: null, ask_to_usable_ms: null, ask_to_done_ms: null,
    done_at: null, tool_calls: 0, tool_ms: 0, background: 0, tasks_done: 0, system_turns: 0, open_tasks: [], longest: null,
  }));
  /** The index of the latest ask at or before t, or -1. */
  const askAt = (t: number): number => { let k = -1; for (let i = 0; i < askTimes.length && askTimes[i]! <= t; i++) k = i; return k; };
  const launched = new Map<string, number>();
  const open: Array<Set<string>> = asks.map(() => new Set());
  const lastDone: number[] = asks.map(() => -Infinity);
  const taskRows: Array<{ d: Record<string, unknown>; t: number }> = [];
  let before = 0;
  for (const { r, t } of rows) {
    if (isAsk(r)) continue;
    const d = (r.data ?? {}) as Record<string, unknown>;
    if (r.stream === "task-done") { taskRows.push({ d, t }); continue; }
    const k = askAt(t);
    if (k < 0) { before++; continue; }
    const a = asks[k]!;
    if (r.stream === "turn") { a.system_turns++; continue; }
    if (r.stream === "turn-end") {
      a.turn_ends++;
      if (a.first_turn_end === null) a.first_turn_end = iso(t);
      a.last_turn_end = iso(t);
      continue;
    }
    a.tool_calls++;
    const ms = typeof d.ms === "number" ? d.ms : null;
    if (ms !== null) {
      a.tool_ms += ms;
      if (!a.longest || ms > a.longest.ms) a.longest = compact({ tool: String(d.tool), ms, bins: Array.isArray(d.bins) ? (d.bins as string[]) : undefined, description: isStr(d.description) ? d.description : undefined });
    }
    if (d.background === true) {
      a.background++;
      const key = isStr(d.tool_use_id) ? d.tool_use_id : isStr(d.task_id) ? d.task_id : null;
      if (key) { open[k]!.add(key); launched.set(key, k); }
      if (isStr(d.task_id)) launched.set(d.task_id, k);
    }
  }
  // Completions last, so each joins its launch wherever the two fall in time.
  for (const { d, t } of taskRows) {
    const byTool = isStr(d.tool_use_id) ? launched.get(d.tool_use_id) : undefined;
    const byTask = isStr(d.task_id) ? launched.get(d.task_id) : undefined;
    const k = byTool ?? byTask ?? askAt(t);
    if (k < 0) { before++; continue; }
    asks[k]!.tasks_done++;
    lastDone[k] = Math.max(lastDone[k]!, t);
    for (const id of [d.tool_use_id, d.task_id]) if (isStr(id)) open[k]!.delete(id);
  }
  asks.forEach((a, k) => {
    const asked = Date.parse(a.asked_at);
    a.open_tasks = [...open[k]!].sort();
    if (a.first_turn_end !== null) a.ask_to_usable_ms = Date.parse(a.first_turn_end) - asked;
    if (a.last_turn_end !== null && a.open_tasks.length === 0) {
      const done = Math.max(Date.parse(a.last_turn_end), lastDone[k]!);
      a.done_at = iso(done);
      a.ask_to_done_ms = done - asked;
    }
  });
  return { session, asks, before_first_ask: before, rows: rows.length };
}

/** A session's timeline from the local record, reading only segments from `days` back (default 14). */
export function sessionTimeline(session: string, opts: { dir?: string; days?: number; now?: number } = {}): SessionTimeline & { problems: string[] } {
  const days = opts.days ?? 14;
  invariant(Number.isInteger(days) && days > 0, "a timeline read covers a whole number of days");
  const fromDate = utcDate((opts.now ?? Date.now()) - days * 86_400_000);
  const { rows, problems } = scan({ streams: ["turn", ...TIMELINE_STREAMS], fromDate, ...(opts.dir ? { dir: opts.dir } : {}) });
  return { ...buildTimeline(session, rows), problems: problems ?? [] };
}

/** "2h 03m", "4m 12s", "8.4s", "—" for null. */
export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** One line per ask, for the terminal. */
export function formatTimeline(t: SessionTimeline): string[] {
  const out = [`Session ${t.session}: ${t.asks.length} asks, ${t.rows} rows${t.before_first_ask ? `, ${t.before_first_ask} before the first ask` : ""}`];
  for (const a of t.asks) {
    const n = a.open_tasks.length;
    const done = a.ask_to_done_ms !== null ? formatDuration(a.ask_to_done_ms) : n ? `open (${n} task${n === 1 ? "" : "s"} running)` : "—";
    const longest = a.longest ? `; longest ${a.longest.tool}${a.longest.bins?.length ? ` ${a.longest.bins.join(",")}` : ""} ${formatDuration(a.longest.ms)}` : "";
    const system = a.system_turns ? `, ${a.system_turns} system turn${a.system_turns === 1 ? "" : "s"}` : "";
    out.push(`  #${a.n} ${a.asked_at}  usable ${formatDuration(a.ask_to_usable_ms)}  done ${done}  ${a.tool_calls} calls, ${a.background} background, ${a.turn_ends} turn ends${system}${longest}`);
  }
  return out;
}
