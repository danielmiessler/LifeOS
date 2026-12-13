#!/usr/bin/env bun
/**
 * @version 1.0.3.4
 * Replay ISA F22: every tool call, success or
 *   failure, main session or subagent, also writes one `tool-call` row through LIFEOS/REPLAY/lib/timeline.ts: the tool,
 *   the harness's duration_ms, ok/error/interrupted, whether it went to the background and its task id (Bash
 *   backgroundTaskId, an async Agent's agentId) so its completion joins, the programs a Bash call ran, a redacted
 *   description, the agent id and the resolved model. Never the command or other arguments. The record engine now
 *   loads on every call; the hook is async on PostToolUse, so the tool never waits on it.
 * 1.2.0 (2026-10-25, Replay ISA F16 step 1, dual-write): the record gets one `skill-run` row per Skill call (skill,
 *   intent when the args name one of the skill's intent files, session, the run line's run_id, an args digest) and one
 *   `tool-run` row per Bash call that runs a LifeOS tool with bun (a .ts under skills/<S>/Tools/ or LIFEOS/TOOLS/), with
 *   the exit code and the harness's duration_ms, on success (PostToolUse) and failure (PostToolUseFailure). Both go
 *   through LIFEOS/REPLAY/lib/quality.ts, imported only when a call qualifies, so every other tool call pays one string
 *   test; execution.jsonl and tool-activity.jsonl keep writing exactly as before, and a record fault is logged and never
 *   fails the hook.
 * 1.1.1 (2026-10-14): the skill run line is appended through
 *   appendPrivateRecord (0600 file, owner-only directory, existing ones tightened), and its arguments
 *   are redacted and cut to SKILL_ARGS_KEEP characters.
 * EventLogger.hook.ts - Unified observability event logger
 *
 * Consolidation (2026-07-10, the principal's hook consolidation): merges FIVE
 * behavior-preserving append-JSONL loggers into one dispatcher keyed on
 * `hook_event_name`. None of these emit model-context output — they only
 * append structured events and (for PostToolUse) bump the ISA heartbeat.
 *
 * 2026-09-30: the Skill branch writes THE run line —
 * session_id, turn, run_id, parent_run_id beside the original fields.
 * SkillInvocationLog (second writer, invocations.jsonl) is retired.
 *
 * Merged sources (each logic block preserved byte-for-behavior):
 *   1. ToolActivityTracker.hook.ts  → PostToolUse (all tools). Ground-truth
 *      audit → MEMORY/OBSERVABILITY/tool-activity.jsonl + ISA heartbeat bump.
 *   2. SkillExecutionLog.hook.ts    → PostToolUse (Skill only). Additional
 *      write → MEMORY/SKILLS/execution.jsonl. Runs IN ADDITION to (1) — both
 *      files are written on a Skill PostToolUse; downstream reads execution.jsonl.
 *   3. ToolFailureTracker.hook.ts   → PostToolUseFailure →
 *      MEMORY/OBSERVABILITY/tool-failures.jsonl.
 *   4. StopFailureHandler.hook.ts   → StopFailure →
 *      MEMORY/SECURITY/<YYYY>/<MM>/stop-failures-<YYYY-MM-DD>.jsonl (log-only).
 *   5. ConfigAudit.hook.ts          → ConfigChange →
 *      MEMORY/OBSERVABILITY/config-changes.jsonl.
 *
 * 2026-12-01 (interaction-upgrade ISA ISC-9): the intent voice ("Running the <Intent> intent in
 * the <Skill> skill") is gone. No skill or intent is announced aloud.
 *
 * DISPATCH:
 *   PostToolUse        → tool-activity ALWAYS, + skill-execution for Skill and Codex skill loads
 *   PostToolUseFailure → tool-failure
 *   StopFailure        → stop-failure
 *   ConfigChange       → config-audit
 *
 * ONE IMPROVEMENT over the pre-merge behavior: ConfigAudit's settings snapshot
 * moved from volatile /tmp/pai-settings-snapshot.json to
 * MEMORY/STATE/pai-settings-snapshot.json so the diff baseline survives reboots
 * (previously it lost its baseline on every restart, forcing an "initial
 * snapshot" no-diff on the first ConfigChange after boot).
 *
 * SECRETS (GHSA-8qfr-7fpx-68x9, @godagoo): every captured string is redacted
 * before it is truncated, the settings snapshot stores env values as sha256
 * hashes, and every file written here is 0600 — see lib/event-capture.ts.
 *
 * Every event path is registered to this ONE file (matcher * for PostToolUse
 * subsumes the former Skill-matcher entry). Fail-open throughout: any error is
 * logged to stderr and the process exits 0 so a logging fault never blocks a turn.
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'fs';
import { randomUUID } from 'crypto';
import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { join } from 'path';
import { spawn } from 'child_process';
import { lifeosPath, getSettingsPath, getSkillsDir } from './lib/paths';
import { redactCaptured } from './lib/event-capture';
import { appendPrivateLine, appendPrivateRecord, capture, captureGroundTruth, diffSettings, previewJson } from './lib/event-capture';
import { resolveBun } from './lib/resolve-bin';
import { getISOTimestamp, getPSTDate, getYearMonth } from './lib/time';
import { invariant } from '../LIFEOS/TOOLS/Invariant';
import { bumpLastToolActivity, bumpLastToolActivityByUUID } from './lib/isa-utils';
import {
  buildExecutionLine,
  extractSkillArgs,
  extractSkillName,
  isoZTimestamp,
} from './lib/skill-notify-core';

// ── Shared stdin reader (identical 2s-timeout pattern used by all five) ──────
// 10MB cap: a fast/continuous stream could buffer multi-GB inside the 2s window
// (public issue #1533, @christauff). Over the cap → settle with what we have;
// that one oversized event is truncated, consistent with fail-open behavior.
const STDIN_CAP_BYTES = 10_000_000;
async function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch { /* already closed */ }
      resolve(data);
    };
    const timer = setTimeout(finish, 2000);
    process.stdin.on('data', (chunk) => {
      data += chunk.toString();
      if (data.length > STDIN_CAP_BYTES) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

// ═════════════════════════════════════════════════════════════════════════
// 1 + 2. PostToolUse: ToolActivityTracker (always) + SkillExecutionLog (Skill)
// ═════════════════════════════════════════════════════════════════════════

interface ToolUseInput {
  session_id: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  codex_skill_load?: string;
  /** Tool execution time in milliseconds (harness field; excludes permission-prompt and hook time). */
  duration_ms?: number;
  // Present ONLY when the call originates from a subagent; absent in the main
  // session. The only signal distinguishing delegated work from the operator's
  // own session (session_id/transcript_path/cwd are byte-identical between the
  // two), so dropping them destroys attribution (public issue #1806, @xmasyx).
  agent_id?: string;
  agent_type?: string;
}

const OBS_DIR = lifeosPath('MEMORY', 'OBSERVABILITY');
const ACTIVITY_FILE = join(OBS_DIR, 'tool-activity.jsonl');

// ── One logical read, one row ────────────────────────────────────────────────
// The REPL reads a file through the Read tool one page at a time: a file(path).text() of a 3 MB file is about 50 Read
// calls in the same second, and a spill file read back is read again and again (2026-12-10: 86k Read rows in 24 h, 72k of
// them the same session, agent and path as the row before; tool-activity grew 45 MiB against its 10 MiB budget). Each page
// fires PostToolUse, so each became a full row. A Read of the same path by the same session and agent within
// REPEAT_READ_MS of that pair's last Read is the same read and is not appended again; every repeat slides the window, so
// a long paged read stays one row. The heartbeat and reconcile below still run for every call.
export const REPEAT_READ_MS = 5_000;
const READ_WINDOW_FILE = lifeosPath('MEMORY', 'STATE', 'tool-activity-read-window.json');
type ReadWindow = Record<string, { path: string; at: number }>;

/** Pure: is this Read a page of the read already logged for the same session and agent? */
export function isRepeatRead(prev: { path: string; at: number } | undefined, path: string, at: number): boolean {
  return prev !== undefined && prev.path === path && at >= prev.at && at - prev.at <= REPEAT_READ_MS;
}

/** Records this Read in the window file and says whether it repeats the last one. Concurrent writers can lose an entry;
 *  a lost entry only costs one extra row, never a dropped first read. */
function repeatRead(data: ToolUseInput, path: string, at: number): boolean {
  const who = `${typeof data.session_id === 'string' ? data.session_id : ''}|${typeof data.agent_id === 'string' ? data.agent_id : ''}`;
  let window: ReadWindow = {};
  try {
    const raw = JSON.parse(readFileSync(READ_WINDOW_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) window = raw as ReadWindow;
  } catch { /* no window yet, or a torn write: start empty */ }
  const prev = window[who];
  const repeat = isRepeatRead(prev && typeof prev.path === 'string' && Number.isFinite(prev.at) ? prev : undefined, path, at);
  const next: ReadWindow = {};
  for (const [k, v] of Object.entries(window)) {
    if (v && typeof v.path === 'string' && Number.isFinite(v.at) && at - v.at <= REPEAT_READ_MS) next[k] = v;
  }
  next[who] = { path, at };
  invariant(who.length > 1 && path.length > 0 && Number.isFinite(at), 'a read-window entry names its caller, path and time');
  try {
    mkdirSync(lifeosPath('MEMORY', 'STATE'), { recursive: true });
    const tmp = `${READ_WINDOW_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    renameSync(tmp, READ_WINDOW_FILE);
  } catch { /* the window is best effort; the row decision above stands */ }
  return repeat;
}

const SKILLS_DIR = lifeosPath('MEMORY', 'SKILLS');
const EXECUTION_FILE = join(SKILLS_DIR, 'execution.jsonl');

// Capture rules (redact before truncate, 0600 files) live in lib/event-capture.ts
// (GHSA-8qfr-7fpx-68x9, @godagoo).

/** The skill run line goes through the private append: 0600 file, owner-only directory, an existing
 * file or directory tightened (2026-10-14). */
function appendSkillJsonLine(filePath: string, line: unknown): void {
  appendPrivateRecord(filePath, line);
}

/** Skill arguments can be personal (names, drafts, topics): kept redacted and bounded, never whole. */
export const SKILL_ARGS_KEEP = 200;

// ── The run line ─────────────────────────────────────────────────────────────
// execution.jsonl is the ONE skill-run record. Besides the original fields it
// carries session_id, turn, a generated run_id, parent_run_id and
// prior_run_id_same_turn. Unknown values stay null; nothing here guesses.
//   turn          — always null since 2026-11-10: it was the router turn id from
//                   the per-turn router pick, which nothing has written since
//                   the front door left; the pick reader was cut with the router.
//   parent_run_id — ONLY an explicit carrier: LIFEOS_PARENT_RUN_ID in the
//                   environment, set by whatever spawned this session for a
//                   run it owns. Sequence is not parentage, so absent carrier
//                   means null (F-W7 / A4).
//   prior_run_id_same_turn — null for the same reason: it linked runs that shared a
//                   known turn, and no turn is known. Run state is one small file
//                   per session, read by hooks/lib/run-attribution.ts.
//   NESTING THROUGH AGENTS (ISC-25, checked 2026-09-30): a Skill called from inside a
//                   subagent arrives with session_id identical to the parent's plus agent_id and
//                   agent_type, and NOTHING that names the parent run or the Agent call that spawned
//                   it (the payload shape is the ToolUseInput above; AgentInvocation.hook.ts documents
//                   that SubagentStart/Stop add no link either). So the parent run id cannot be
//                   propagated from the payload, and it is not guessed: the line records agent_id and
//                   agent_type so the agent's runs group together, and parent_run_id stays null. The
//                   only explicit carrier is LIFEOS_PARENT_RUN_ID, which a spawner that owns a run
//                   (a headless child process) must set; no spawner in this tree sets it today.
const SAFE_SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const RUN_ID = /^run_[0-9a-f-]{36}$/;
const RUN_STATE_DIR = (): string => process.env.LIFEOS_RUN_STATE_DIR || lifeosPath('MEMORY', 'STATE', 'run-state');

interface RunState { run_id: string; skill: string; ts: string }

/** The explicit parent carrier, or null. A malformed value is ignored rather than recorded as a parent. */
function explicitParent(): string | null {
  const v = process.env.LIFEOS_PARENT_RUN_ID;
  return typeof v === 'string' && RUN_ID.test(v) ? v : null;
}

function writeRunState(session: string | null, state: RunState): void {
  if (!session || !SAFE_SESSION.test(session)) return;
  const dir = RUN_STATE_DIR();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, session + '.json');
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, path);
}

function buildRunLine(data: ToolUseInput, skill: string, args: string, ts: string): Record<string, unknown> {
  const session = typeof data.session_id === 'string' && data.session_id ? data.session_id : null;
  const run_id = 'run_' + randomUUID();
  const parent_run_id = explicitParent();
  invariant(skill.length > 0 && RUN_ID.test(run_id), 'a run line names a skill and carries a run id');
  invariant(parent_run_id !== run_id, 'a run is never its own parent');
  try { writeRunState(session, { run_id, skill, ts }); } catch { /* state is best effort; the line still lands */ }
  return {
    ...buildExecutionLine(skill, args, ts),
    session_id: session,
    turn: null,
    run_id,
    parent_run_id,
    prior_run_id_same_turn: null,
    ...(typeof data.agent_id === 'string' ? { agent_id: data.agent_id } : {}),
    ...(typeof data.agent_type === 'string' ? { agent_type: data.agent_type } : {}),
  };
}

function activityDetails(toolName: string, data: ToolUseInput): {
  tool_input_preview: string;
  ground_truth?: Record<string, unknown>;
} {
  const input = data.tool_input ?? {};
  const response = data.tool_response && typeof data.tool_response === 'object'
    ? data.tool_response as Record<string, unknown>
    : {};
  const metadata: Record<string, unknown> = {};
  let groundTruth: Record<string, unknown> | undefined;
  const filePath = input.file_path ?? input.notebook_path;
  const fileTool = ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName);
  if (fileTool && typeof filePath === 'string') {
    const path = capture(filePath, 500);
    const pathKey = toolName === 'NotebookEdit' ? 'notebook_path' : 'file_path';
    metadata[pathKey] = path;
    // Supply only metadata to the shared helper so it can still add its repository snapshot.
    groundTruth = captureGroundTruth(toolName, { file_path: path }, undefined) ?? { [pathKey]: path };
    if (typeof input.content === 'string') groundTruth.content_bytes = Buffer.byteLength(input.content);
    if (typeof input.old_string === 'string') groundTruth.removed_bytes = Buffer.byteLength(input.old_string);
    if (typeof input.new_string === 'string') groundTruth.added_bytes = Buffer.byteLength(input.new_string);
    if (Array.isArray(input.edits)) groundTruth.edit_count = input.edits.length;
  } else if (toolName === 'Bash') {
    if (typeof input.command === 'string') metadata.command = '[REDACTED]';
    groundTruth = { exit_code: exitCodeOf(data, 'success') };
    if (typeof response.stdout === 'string') groundTruth.stdout_bytes = Buffer.byteLength(response.stdout);
    if (typeof response.stderr === 'string') groundTruth.stderr_bytes = Buffer.byteLength(response.stderr);
  } else if (toolName === 'Skill' && typeof input.skill === 'string') {
    metadata.skill = input.skill;
  }
  const includePreview = process.env.LIFEOS_TOOL_CONTENT_PREVIEWS === '1' && toolName !== 'Bash' && !fileTool;
  return {
    tool_input_preview: previewJson(includePreview ? input : metadata, 300),
    ...(groundTruth ? { ground_truth: groundTruth } : {}),
  };
}

function handlePostToolUse(raw: string, endedAt: string): ReplayWork | null {
  // ── ToolActivityTracker logic (ALWAYS) ────────────────────────────────
  let data: ToolUseInput;
  try {
    data = JSON.parse(raw) as ToolUseInput;
  } catch (e) {
    console.error('[ToolActivityTracker]', e instanceof Error ? e.message : String(e));
    return null;
  }
  const work: ReplayWork = { skillRun: null, toolRuns: toolRunsFor(data, 'success'), toolCall: safeToolCall(data, 'success', endedAt) };

  try {
    const toolName = data.tool_name || 'unknown';

    const event = {
      timestamp: getISOTimestamp(),
      event: 'tool_use',
      source: 'tool-activity',
      type: 'tool_use',
      session_id: data.session_id,
      tool_name: toolName,
      outcome: 'ok',
      ...(typeof data.duration_ms === 'number' && Number.isFinite(data.duration_ms) && data.duration_ms >= 0 ? { duration_ms: data.duration_ms } : {}),
      ...activityDetails(toolName, data),
      // Subagent attribution when present (public issue #1806, @xmasyx).
      ...(typeof data.agent_id === 'string' ? { agent_id: data.agent_id } : {}),
      ...(typeof data.agent_type === 'string' ? { agent_type: data.agent_type } : {}),
    };

    const readPath = toolName === 'Read' && typeof data.tool_input?.file_path === 'string' && data.tool_input.file_path.length > 0 ? data.tool_input.file_path : null;
    if (!(readPath && repeatRead(data, readPath, Date.now()))) appendPrivateLine(ACTIVITY_FILE, event);

    // Heartbeat (2026-07-15 reversal of the narrow-bump design): EVERY tool
    // call bumps the session's row (30s debounce inside). The old rule bumped
    // only on files under MEMORY/WORK/<slug>/, which made runs doing real work
    // between ISA edits read as dead within 10 minutes, so live work showed as
    // dead to the principal. Phantom-dead proved worse than the
    // phantom-active the old rule guarded against. The path-based bump stays
    // for cross-session ISA touches (a different UUID working an ISA's files).
    if (typeof data.session_id === 'string') bumpLastToolActivityByUUID(data.session_id);
    const toolFilePath = typeof data.tool_input?.file_path === 'string'
      ? data.tool_input.file_path
      : null;
    if (toolFilePath) bumpLastToolActivity(toolFilePath);

    // Drift healer (2026-07-20): ISA edits that bypass ISASync's Write/Edit
    // trigger (Bash sed, git, other machines) leave work.json rows stale in
    // wrong kanban lanes. WorkReconcile re-syncs rows whose ISA mtime moved.
    // Spawn gate: state-file mtime check keeps this to one detached spawn per
    // minute; the tool itself debounces again internally.
    try {
      const reconcileState = lifeosPath('MEMORY', 'STATE', 'work-reconcile.json');
      let due = true;
      try {
        due = Date.now() - statSync(reconcileState).mtimeMs > 60_000;
      } catch { /* no state file yet — run it */ }
      if (due) {
        // Absolute bun path: a detached child inherits a minimal PATH, so the
        // bare name ENOENTs. That failure arrives on the 'error' EVENT, past
        // this sync try/catch — so it was swallowed, WorkReconcile never wrote
        // its state file, and `due` stayed true on every single tool call.
        // (ported from public PR #1738, @elhoim)
        const proc = spawn(resolveBun(), [lifeosPath('TOOLS', 'WorkReconcile.ts')], {
          detached: true,
          stdio: 'ignore',
        });
        proc.on('error', (err) => console.error('[WorkReconcile spawn]', err instanceof Error ? err.message : String(err)));
        proc.unref();
      }
    } catch { /* healing is best-effort; never break the logger */ }
  } catch (e) {
    console.error('[ToolActivityTracker]', e instanceof Error ? e.message : String(e));
  }

  // ── SkillExecutionLog logic ──
  // Runs regardless of any failure above — the two writes are independent, and
  // downstream reads execution.jsonl separately from tool-activity.jsonl.
  const isSkillTool = data.tool_name === 'Skill';
  const codexSkill = data.tool_name === 'Bash' && typeof data.codex_skill_load === 'string' ? data.codex_skill_load : null;
  if (isSkillTool || codexSkill) {
    try {
      const skill = isSkillTool ? extractSkillName(data.tool_input) : codexSkill;
      if (skill) {
        const args = isSkillTool ? extractSkillArgs(data.tool_input) : '';
        const ts = isoZTimestamp(getISOTimestamp());
        const line = buildRunLine(data, skill, capture(args, SKILL_ARGS_KEEP), ts);
        appendSkillJsonLine(EXECUTION_FILE, line);
        work.skillRun = skillRunRow(data, skill, args, typeof line.run_id === 'string' ? line.run_id : null);
      }
    } catch (error) {
      console.error('[SkillExecutionLog]', error instanceof Error ? error.message : String(error));
    }
  }
  return work;
}

// ═════════════════════════════════════════════════════════════════════════
// Replay dual-write: skill-run and tool-run rows (Replay ISA F16, step 1)
// ═════════════════════════════════════════════════════════════════════════
// The record module (LIFEOS/REPLAY/lib/quality.ts, which loads the record engine) is imported only when a call owes a
// row: a Skill call, or a Bash call that runs a LifeOS tool with bun. Every other call pays toolRunsFor's string test.

export interface SkillRunRow { skill: string; intent?: string; session_id?: string; run_id?: string; args_hash?: string }
export interface ToolRunRow { tool: string; exit_code: number; ms: number; session_id?: string; skill?: string }
/** The timeline row for one call; the shape lib/timeline.ts recordToolCall takes (ToolCallRecord). */
export interface ToolCallRow {
  session_id: string; tool: string; ms: number | null; outcome: 'ok' | 'error' | 'interrupted'; background: boolean; ended_at: string;
  tool_use_id?: string; task_id?: string; agent_id?: string; agent_type?: string; exit_code?: number; bins?: string[]; description?: string; model?: string;
}
interface ReplayWork { skillRun: SkillRunRow | null; toolRuns: ToolRunRow[]; toolCall: ToolCallRow | null }

const ID_SHAPE = /^[^\s\u0000-\u001f]{1,160}$/;
const INTENT_WORD = /^[A-Z][A-Za-z0-9]{1,63}$/;
/** At most this many tool rows per Bash call; a longer chain is one command, not a batch job. */
export const MAX_TOOL_ROWS = 5;

/** The intent a Skill call names: the first word of its args when skills/<skill>/Intents/<Word>.md exists, else undefined. */
export function intentFor(skill: string, args: string, skillsDir: string = process.env.LIFEOS_SKILLS_DIR || getSkillsDir()): string | undefined {
  const word = args.trim().split(/\s+/, 1)[0] ?? '';
  if (!INTENT_WORD.test(word) || !/^[A-Za-z0-9_.-]+$/.test(skill)) return undefined;
  try { return existsSync(join(skillsDir, skill, 'Intents', word + '.md')) ? word : undefined; } catch { return undefined; }
}

function skillRunRow(data: ToolUseInput, skill: string, args: string, runId: string | null): SkillRunRow {
  const row: SkillRunRow = { skill };
  const intent = intentFor(skill, args);
  if (intent) row.intent = intent;
  if (typeof data.session_id === 'string' && ID_SHAPE.test(data.session_id)) row.session_id = data.session_id;
  if (runId && ID_SHAPE.test(runId)) row.run_id = runId;
  if (args) row.args_hash = createHash('sha256').update(args).digest('hex').slice(0, 16);
  return row;
}

/**
 * The LifeOS tools a shell command runs with bun, as repo-relative paths with their skill: a simple command whose program
 * is bun, `bun [run] [flags] <path>.ts`, where the path ends in skills/<Skill>/Tools/<...>.ts or LIFEOS/TOOLS/<...>.ts.
 * The command line is walked with the shared shell parser (hooks/lib/shell-commands.ts: quotes, heredocs, `sh -c`,
 * wrappers), so a tool path inside a heredoc, a quoted string or another program's arguments is not a run. `bun test`,
 * `bun -e` and test files are not tool runs. Distinct paths, in order, at most MAX_TOOL_ROWS. The parser loads only when
 * the cheap text test passes, so other calls never pay for it.
 */
export function bunToolRuns(command: string): Array<{ tool: string; skill?: string }> {
  if (!command.includes('bun') || !(command.includes('/Tools/') || command.includes('LIFEOS/TOOLS/'))) return [];
  let commands: Array<{ argv: string[] }>;
  try {
    const sh = require('./lib/shell-commands') as typeof import('./lib/shell-commands');
    commands = sh.simpleCommands(command).commands.filter((c) => sh.programName(c.argv[0]) === 'bun');
  } catch (e) {
    console.error('[EventLogger] tool-run parse failed:', e instanceof Error ? e.message : String(e));
    return [];
  }
  const out: Array<{ tool: string; skill?: string }> = [];
  const seen = new Set<string>();
  for (const { argv } of commands) {
    let i = 1;
    if (argv[i] === 'run') i++;
    while (i < argv.length && argv[i]!.startsWith('-')) i++;
    const path = argv[i] ?? '';
    if (!path.endsWith('.ts') || /\.test\.ts$/.test(path)) continue;
    const sk = path.match(/(?:^|\/)(skills\/([A-Za-z0-9_.-]+)\/Tools\/[A-Za-z0-9_.\/-]+\.ts)$/);
    const lt = sk ? null : path.match(/(?:^|\/)(LIFEOS\/TOOLS\/[A-Za-z0-9_.\/-]+\.ts)$/);
    const tool = sk?.[1] ?? lt?.[1];
    if (!tool || tool.includes('/../') || seen.has(tool)) continue;
    seen.add(tool);
    out.push(sk ? { tool, skill: sk[2]! } : { tool });
    if (out.length >= MAX_TOOL_ROWS) break;
  }
  return out;
}

/** The exit code of a Bash call: the response's own code on success (else 0); on failure "Exit code N" from the error, 130 for an interrupt, else 1. */
export function exitCodeOf(data: { tool_response?: unknown; error?: unknown; is_interrupt?: unknown }, outcome: 'success' | 'failure'): number {
  if (outcome === 'success') {
    const r = data.tool_response;
    if (r && typeof r === 'object') {
      const c = (r as Record<string, unknown>).exit_code ?? (r as Record<string, unknown>).exitCode;
      if (typeof c === 'number' && Number.isInteger(c)) return c;
    }
    return 0;
  }
  if (data.is_interrupt === true) return 130;
  const m = typeof data.error === 'string' ? data.error.match(/exit code (\d{1,3})/i) : null;
  return m ? Number(m[1]) : 1;
}

/** The tool rows one Bash call owes; [] for any other tool, a command with no LifeOS tool, or a payload with no duration. */
export function toolRunsFor(data: { session_id?: unknown; tool_name?: unknown; tool_input?: Record<string, unknown>; tool_response?: unknown; duration_ms?: unknown; error?: unknown; is_interrupt?: unknown }, outcome: 'success' | 'failure'): ToolRunRow[] {
  if (data.tool_name !== 'Bash' || typeof data.tool_input?.command !== 'string') return [];
  const runs = bunToolRuns(data.tool_input.command);
  if (!runs.length) return [];
  // The harness's own timing is the only honest duration; a payload without it gets no row rather than a made-up 0.
  if (typeof data.duration_ms !== 'number' || !Number.isFinite(data.duration_ms) || data.duration_ms < 0) {
    console.error('[EventLogger] tool-run skipped: the payload carries no duration_ms');
    return [];
  }
  const exit_code = exitCodeOf(data, outcome);
  const session = typeof data.session_id === 'string' && ID_SHAPE.test(data.session_id) ? data.session_id : undefined;
  return runs.map((r) => ({ tool: r.tool, exit_code, ms: Math.round(data.duration_ms as number), ...(session ? { session_id: session } : {}), ...(r.skill ? { skill: r.skill } : {}) }));
}

/** sandbox-exec options that take a value: the profile, a profile file, a named profile, a parameter. */
const SANDBOX_VALUE_FLAGS = new Set(['-p', '-f', '-n', '-D']);

/**
 * Programs a Bash command runs, distinct and in order, at most MAX_BINS, through the shared shell parser. A sandboxed
 * call (the harness wraps a subagent's command as `sandbox-exec -p <profile> <shell> -c <command>`) is unwrapped, so it
 * names the programs the command ran rather than the sandbox.
 */
export function bashBins(command: string, depth = 0): string[] {
  const sh = require('./lib/shell-commands') as typeof import('./lib/shell-commands');
  const out: string[] = [];
  const add = (name: string): void => {
    if (out.length < MAX_BINS && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/.test(name) && !out.includes(name)) out.push(name);
  };
  for (const c of sh.simpleCommands(command).commands) {
    const name = sh.programName(c.argv[0]);
    if (name === 'sandbox-exec' && depth < 2) {
      let i = 1;
      while (i < c.argv.length && c.argv[i]!.startsWith('-') && c.argv[i] !== '--') i += SANDBOX_VALUE_FLAGS.has(c.argv[i]!) ? 2 : 1;
      if (c.argv[i] === '--') i++;
      const inner = c.argv.slice(i);
      const script = inner.length >= 3 && inner[1] === '-c' && /^(?:ba|z|da|k)?sh$/.test(sh.programName(inner[0])) ? inner[2]! : null;
      if (script !== null) for (const b of bashBins(script, depth + 1)) add(b);
      else if (inner[0]) add(sh.programName(inner[0]));
      continue;
    }
    add(name);
  }
  return out;
}
export const MAX_BINS = 5;
const DESCRIPTION_KEEP = 160;

/**
 * The tool-call row one call owes (Replay ISA F22), or null without a usable session id. Everything here is read from
 * the payload: the harness's own duration (null when absent, never a made-up 0), the background flag from the input's
 * run_in_background or the response's background task id or async launch, and only names and a redacted description,
 * never the command or other arguments.
 */
export function toolCallFor(data: ToolUseInput & { tool_use_id?: unknown; error?: unknown; is_interrupt?: unknown }, outcome: 'success' | 'failure', endedAt: string): ToolCallRow | null {
  const session = typeof data.session_id === 'string' && SAFE_SESSION.test(data.session_id) ? data.session_id : null;
  const tool = typeof data.tool_name === 'string' && ID_SHAPE.test(data.tool_name) ? data.tool_name : null;
  if (!session || !tool) return null;
  const input = (data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {}) as Record<string, unknown>;
  const response = (data.tool_response && typeof data.tool_response === 'object' ? data.tool_response : {}) as Record<string, unknown>;
  const ms = typeof data.duration_ms === 'number' && Number.isFinite(data.duration_ms) && data.duration_ms >= 0 ? data.duration_ms : null;
  const asyncAgent = response.isAsync === true || response.status === 'async_launched';
  const taskId = [response.backgroundTaskId, asyncAgent ? response.agentId : undefined, response.taskId, response.task_id]
    .find((v): v is string => typeof v === 'string' && ID_SHAPE.test(v));
  const background = input.run_in_background === true || typeof response.backgroundTaskId === 'string' || asyncAgent;
  const row: ToolCallRow = {
    session_id: session, tool, ms, background, ended_at: endedAt,
    outcome: outcome === 'success' ? 'ok' : data.is_interrupt === true ? 'interrupted' : 'error',
  };
  if (typeof data.tool_use_id === 'string' && ID_SHAPE.test(data.tool_use_id)) row.tool_use_id = data.tool_use_id;
  if (background && taskId) row.task_id = taskId;
  if (typeof data.agent_id === 'string' && ID_SHAPE.test(data.agent_id)) row.agent_id = data.agent_id;
  if (typeof data.agent_type === 'string' && ID_SHAPE.test(data.agent_type)) row.agent_type = data.agent_type;
  if (tool === 'Bash') {
    row.exit_code = exitCodeOf(data, outcome);
    if (typeof input.command === 'string') {
      try { const bins = bashBins(input.command); if (bins.length) row.bins = bins; }
      catch (e) { console.error('[EventLogger] tool-call bins not parsed:', e instanceof Error ? e.message : String(e)); }
    }
  }
  if (typeof input.description === 'string' && input.description.trim()) row.description = capture(input.description, DESCRIPTION_KEEP);
  if (typeof response.resolvedModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,79}$/.test(response.resolvedModel)) row.model = response.resolvedModel;
  return row;
}

/** toolCallFor that never throws: a fault costs the row, logged, never the hook. */
function safeToolCall(data: Parameters<typeof toolCallFor>[0], outcome: 'success' | 'failure', endedAt: string): ToolCallRow | null {
  try { return toolCallFor(data, outcome, endedAt); }
  catch (e) { console.error('[EventLogger] tool-call row not built:', e instanceof Error ? e.message : String(e)); return null; }
}

/** Append the rows a call owes. Never throws: the record's own refusals are logged by quality.ts and timeline.ts, anything else here. */
async function writeReplay(work: ReplayWork | null): Promise<void> {
  if (!work) return;
  if (work.toolCall) {
    try {
      const t = await import('../LIFEOS/REPLAY/lib/timeline.ts');
      t.recordToolCall(work.toolCall);
    } catch (e) {
      console.error('[EventLogger] tool-call row not written:', e instanceof Error ? e.message : String(e));
    }
  }
  if (!work.skillRun && work.toolRuns.length === 0) return;
  try {
    const q = await import('../LIFEOS/REPLAY/lib/quality.ts');
    if (work.skillRun) q.recordSkillRun(work.skillRun);
    for (const t of work.toolRuns) q.recordToolRun(t);
  } catch (e) {
    console.error('[EventLogger] Replay row not written:', e instanceof Error ? e.message : String(e));
  }
}

// ═════════════════════════════════════════════════════════════════════════
// 3. PostToolUseFailure: ToolFailureTracker
// ═════════════════════════════════════════════════════════════════════════

interface ToolFailureInput {
  session_id: string;
  transcript_path: string;
  hook_event_name: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  error?: string;
  is_interrupt?: boolean;
  duration_ms?: number;
  agent_id?: string;
  agent_type?: string;
}

interface ToolFailureEvent {
  timestamp: string;
  event: 'tool_failure';
  session_id: string;
  tool_name: string;
  error: string;
  tool_input_preview: string;
  /** Present when a subagent made the call, so Pulse can credit the failure to it (the tool-activity rows carry the same two). */
  agent_id?: string;
  agent_type?: string;
}

const FAILURES_FILE = join(OBS_DIR, 'tool-failures.jsonl');

function handlePostToolUseFailure(raw: string, endedAt: string): ReplayWork | null {
  let work: ReplayWork | null = null;
  try {
    const data: ToolFailureInput = JSON.parse(raw);
    const toolCall = safeToolCall(data, 'failure', endedAt);
    try { work = { skillRun: null, toolRuns: toolRunsFor(data, 'failure'), toolCall }; } catch { work = { skillRun: null, toolRuns: [], toolCall }; }
    const toolName = data.tool_name || 'unknown';
    const error = data.error || 'unknown error';

    // Redact, then truncate, tool input for storage
    const inputPreview = data.tool_input ? previewJson(data.tool_input, 500) : '';
    const cleanError = redactCaptured(error.slice(0, 1000 + 4096));

    const event: ToolFailureEvent = {
      timestamp: getISOTimestamp(),
      event: 'tool_failure',
      session_id: data.session_id,
      tool_name: toolName,
      error: cleanError.slice(0, 1000),
      tool_input_preview: inputPreview,
    };
    if (typeof data.agent_id === 'string' && ID_SHAPE.test(data.agent_id)) event.agent_id = data.agent_id;
    if (typeof data.agent_type === 'string' && ID_SHAPE.test(data.agent_type)) event.agent_type = data.agent_type;

    appendPrivateLine(FAILURES_FILE, event);
    console.error(`[ToolFailureTracker] Logged failure: ${toolName} — ${cleanError.slice(0, 80)}`);
  } catch (err) {
    console.error(`[ToolFailureTracker] Error: ${err}`);
  }
  return work;
}

// ═════════════════════════════════════════════════════════════════════════
// 4. StopFailure: StopFailureHandler (log-only)
// ═════════════════════════════════════════════════════════════════════════

interface StopFailureInput {
  session_id?: string;
  hook_event_name?: string;
  error?: string;
}

function handleStopFailure(raw: string): void {
  let input: StopFailureInput;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }

  const timestamp = getISOTimestamp();
  const [year, month] = getYearMonth().split('-');
  const logDir = lifeosPath('MEMORY', 'SECURITY', year, month);

  const logEntry = {
    timestamp,
    session_id: input.session_id || 'unknown',
    event_type: 'stop_failure',
    hook_event: input.hook_event_name || 'StopFailure',
    error_details: typeof input.error === 'string' && input.error ? capture(input.error, 4000) : 'unknown API error',
  };

  try {
    appendPrivateLine(join(logDir, `stop-failures-${getPSTDate()}.jsonl`), logEntry);
  } catch {
    // Silent — don't block on logging failure
  }

  // Log-only. Nothing here speaks, and re-adding voice is a regression, not a feature:
  // Claude Code already prints the error on screen, so a spoken StopFailure carries zero
  // new information. Suppression lists do not fix this — any kind the list fails to name
  // (e.g. "unknown") speaks anyway. The JSONL above is the record.
}

// ═════════════════════════════════════════════════════════════════════════
// 5. ConfigChange: ConfigAudit
// ═════════════════════════════════════════════════════════════════════════

interface ConfigChangeInput {
  session_id: string;
  transcript_path: string;
  hook_event_name: string;
  config_path?: string;
  config_key?: string;
  old_value?: unknown;
  new_value?: unknown;
}

interface ConfigChangeEvent {
  timestamp: string;
  event: 'config_change';
  session_id: string;
  config_path: string;
  config_key: string;
  change_summary: string;
}

const AUDIT_FILE = join(OBS_DIR, 'config-changes.jsonl');
// IMPROVEMENT (2026-07-10): moved from volatile /tmp so the diff baseline
// survives reboots. STATE dir is created on demand before writing the snapshot.
const SNAPSHOT_PATH = lifeosPath('MEMORY', 'STATE', 'pai-settings-snapshot.json');

// Sensitive keys that warrant extra logging
const SENSITIVE_KEYS = new Set([
  'permissions', 'hooks', 'env', 'mcpServers',
  'permissions.allow', 'permissions.deny', 'permissions.ask',
]);

function handleConfigChange(raw: string): void {
  try {
    const data: ConfigChangeInput = JSON.parse(raw);

    // Use file-diff to determine what actually changed
    const { changedKeys, summary } = diffSettings(getSettingsPath(), SNAPSHOT_PATH);
    const configKey = changedKeys.join(',');
    const isSensitive = changedKeys.some(k => SENSITIVE_KEYS.has(k));

    const event: ConfigChangeEvent = {
      timestamp: getISOTimestamp(),
      event: 'config_change',
      session_id: data.session_id,
      config_path: data.config_path || 'settings.json',
      config_key: configKey,
      change_summary: summary,
    };

    appendPrivateLine(AUDIT_FILE, event);

    const sensitivity = isSensitive ? ' [SENSITIVE]' : '';
    console.error(`[ConfigAudit] Logged: ${configKey}${sensitivity} — ${summary}`);
  } catch (err) {
    console.error(`[ConfigAudit] Error: ${err}`);
  }
}

// ═════════════════════════════════════════════════════════════════════════
// Dispatcher
// ═════════════════════════════════════════════════════════════════════════

async function main(): Promise<void> {
  // When the hook saw the call end: the tool-call row's time, taken before stdin is read.
  const endedAt = new Date().toISOString();
  try {
    const raw = await readStdin();
    if (!raw.trim()) { process.exit(0); }

    // Parse just enough to route. A malformed payload for a PostToolUse still
    // gets handed to the PostToolUse handler (which re-parses and logs its own
    // error) to preserve the pre-merge fail-open behavior.
    let eventName = '';
    try {
      eventName = (JSON.parse(raw) as { hook_event_name?: string }).hook_event_name || '';
    } catch {
      // hook_event_name unreadable — fall through; nothing to dispatch safely.
    }

    switch (eventName) {
      case 'PostToolUse': {
        const work = handlePostToolUse(raw, endedAt);
        await writeReplay(work);
        break;
      }
      case 'PostToolUseFailure':
        await writeReplay(handlePostToolUseFailure(raw, endedAt));
        break;
      case 'StopFailure':
        handleStopFailure(raw);
        break;
      case 'ConfigChange':
        handleConfigChange(raw);
        break;
      default:
        // Unknown / missing event name — no-op, fail open.
        break;
    }
  } catch (e) {
    console.error('[EventLogger]', e instanceof Error ? e.message : String(e));
  }
  process.exit(0);
}

// Run as the hook; imported by a test, only the pure helpers above are used.
if (import.meta.main) main();
