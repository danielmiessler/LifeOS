#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * SessionTranscript — what a session's own transcript says about how it stopped.
 *
 * A harness that dies mid-turn leaves a transcript whose last turn never closed: a prompt with
 * no answer, a tool call with no result, a tool result nothing read. A session that was only
 * sitting open leaves a closed turn. `Sessions.ts restore` reads that difference, so it can
 * bring back the sessions that were cut off while working and tell them to carry on, and leave
 * the ones that were merely open (ISA 20260912-session-restore ISC-7..9).
 *
 * Reads only. Claude Code's transcript is `<config>/projects/<encoded cwd>/<session id>.jsonl`.
 */

import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getClaudeDir } from './Paths';

export type TurnState = 'interrupted' | 'idle' | 'unknown';

export interface TailRead {
  /** interrupted: the last turn never closed. idle: it closed. unknown: the tail holds no turn. */
  state: TurnState;
  /** One plain line saying what the transcript ends on. */
  why: string;
  /** Timestamp of the last record that carries one. */
  lastActivity: string | null;
  /** The directory the session was started in. From `classifyTail` alone it is the first one the records name; `readTranscript` settles it against the folder the transcript is filed under, since a session that changed directory still resumes only from where it began. */
  cwd: string | null;
  /** Every directory the records name, in order. */
  cwds: string[];
  /** True when a person ran it in a terminal; scheduled and SDK runs are never restored. */
  interactive: boolean;
}

type Rec = Record<string, any>;

export function projectsDir(): string { return join(getClaudeDir(), 'projects'); }

/** Claude Code's directory name for a working directory: every character outside [A-Za-z0-9] becomes a dash. */
export function encodeCwd(cwd: string): string { return cwd.replace(/[^A-Za-z0-9]/g, '-'); }

const SESSION_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;

/** The transcript for a session: under its recorded directory first, then (unless `scan` is off) any project directory. */
export function transcriptPath(sessionId: string, cwd?: string | null, dir: string = projectsDir(), scan = true): string | null {
  if (cwd) {
    const direct = join(dir, encodeCwd(cwd), `${sessionId}.jsonl`);
    if (existsSync(direct)) return direct;
  }
  if (!scan) return null;
  let projects: string[] = [];
  try { projects = readdirSync(dir); } catch { return null; }
  for (const p of projects) {
    const candidate = join(dir, p, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Every main-session transcript written to since `sinceMs`. Subagent transcripts live in subdirectories and are not listed. */
export function recentTranscripts(sinceMs: number, dir: string = projectsDir()): { sessionId: string; path: string; mtimeMs: number }[] {
  const out: { sessionId: string; path: string; mtimeMs: number }[] = [];
  let projects: string[] = [];
  try { projects = readdirSync(dir); } catch { return out; }
  for (const p of projects) {
    let files: string[] = [];
    try { files = readdirSync(join(dir, p)); } catch { continue; }
    for (const f of files) {
      if (!SESSION_FILE.test(f)) continue;
      const path = join(dir, p, f);
      try {
        const mtimeMs = statSync(path).mtimeMs;
        if (mtimeMs >= sinceMs) out.push({ sessionId: f.slice(0, 36), path, mtimeMs });
      } catch { /* gone between the listing and the stat */ }
    }
  }
  return out;
}

/** The parsed records in the last `bytes` of a transcript. A first line cut by the window is dropped. */
export function readTail(path: string, bytes: number = 2 * 1024 * 1024): Rec[] {
  const size = statSync(path).size;
  const len = Math.min(bytes, size);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
  const lines = buf.toString('utf-8').split('\n');
  if (len < size) lines.shift();
  const out: Rec[] = [];
  for (const l of lines) {
    if (!l) continue;
    try { out.push(JSON.parse(l)); } catch { /* a line the crash tore */ }
  }
  return out;
}

/** One file a session wrote with a file tool, and when (epoch ms). */
export interface Written { at: number; file: string }

const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);

/**
 * Every file a session wrote with its file tools, in order. This is what the session's work was, as far as its own
 * record says: a write made through a shell names no file, so it is not here.
 */
export function writtenFiles(path: string): Written[] {
  const out: Written[] = [];
  let text = '';
  try { text = readFileSync(path, 'utf-8'); } catch { return out; }
  for (const line of text.split('\n')) {
    // Most of a transcript is tool output; only a record that calls a file tool can matter.
    if (!line.includes('"tool_use"') || !(line.includes('"file_path"') || line.includes('"notebook_path"'))) continue;
    let rec: Rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const at = Date.parse(rec?.timestamp ?? '');
    const blocks = rec?.type === 'assistant' && !rec?.isSidechain ? rec?.message?.content : null;
    if (!Number.isFinite(at) || !Array.isArray(blocks)) continue;
    for (const b of blocks) {
      const file = b?.input?.file_path ?? b?.input?.notebook_path;
      if (b?.type === 'tool_use' && WRITE_TOOLS.has(b.name) && typeof file === 'string' && file) out.push({ at, file });
    }
  }
  return out;
}

function textOf(rec: Rec): string {
  const c = rec?.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((b: Rec) => (typeof b?.text === 'string' ? b.text : '')).join(' ');
}

function blockTypes(rec: Rec): string[] {
  const c = rec?.message?.content;
  return Array.isArray(c) ? c.map((b: Rec) => String(b?.type ?? '')) : [];
}

/** A slash command the harness ran itself (/exit, /model, a `!` shell line): no model turn follows it. */
const LOCAL_COMMAND = /^\s*<(command-name|command-message|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr)>/;

function clip(s: string, n = 70): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > n ? flat.slice(0, n - 1) + '…' : flat;
}

/**
 * How the session's last turn stands. Pure: the records in, the reading out.
 *
 * The turn is closed when the harness wrote its end-of-turn record after the last message, when
 * the last message is the model's finished answer, or when the person stopped it themselves.
 * Anything else that ends on a message is a turn the process never got to finish.
 */
export function classifyTail(records: Rec[]): TailRead {
  let last: Rec | null = null, lastIdx = -1, endIdx = -1;
  let lastActivity: string | null = null, interactive = false;
  const cwds: string[] = [];
  records.forEach((r, i) => {
    if (!r || typeof r !== 'object') return;
    if (typeof r.timestamp === 'string') lastActivity = r.timestamp;
    if (typeof r.cwd === 'string' && r.cwd.startsWith('/') && !cwds.includes(r.cwd)) cwds.push(r.cwd);
    if (r.entrypoint === 'cli') interactive = true;
    if (r.isSidechain) return;
    if (r.type === 'system' && (r.subtype === 'turn_duration' || r.subtype === 'stop_hook_summary')) endIdx = i;
    if (r.type !== 'user' && r.type !== 'assistant') return;
    // A compaction summary is the harness talking to the model, and idle compaction writes one into a
    // session nobody is using; the turn before it decides.
    if (r.isMeta || r.isCompactSummary) return;
    if (r.type === 'user' && typeof r.message?.content === 'string' && LOCAL_COMMAND.test(r.message.content)) return;
    last = r; lastIdx = i;
  });
  const base = { lastActivity, cwd: cwds[0] ?? null, cwds, interactive };
  if (!last) return { state: 'unknown', why: 'no turn in the end of the transcript', ...base };
  const rec: Rec = last;
  if (endIdx > lastIdx) return { state: 'idle', why: 'its last turn finished', ...base };

  if (rec.type === 'assistant') {
    const types = blockTypes(rec);
    if (rec.isApiErrorMessage || rec.message?.model === '<synthetic>') return { state: 'interrupted', why: `its last request failed: ${clip(textOf(rec), 50)}`, ...base };
    if (types.includes('tool_use')) return { state: 'interrupted', why: 'it stopped in the middle of a tool call', ...base };
    const stop = rec.message?.stop_reason;
    if (stop === 'end_turn' || stop === 'stop_sequence') return { state: 'idle', why: 'its last turn finished', ...base };
    return { state: 'interrupted', why: 'it stopped while the model was still answering', ...base };
  }

  const text = textOf(rec);
  if (/^\s*\[Request interrupted by user/.test(text)) return { state: 'idle', why: 'the person stopped its last turn', ...base };
  if (blockTypes(rec).includes('tool_result')) return { state: 'interrupted', why: 'a tool had answered and the model never read it', ...base };
  if (/^\s*<task-notification>/.test(text)) return { state: 'interrupted', why: 'background work ended and the result was never read', ...base };
  return { state: 'interrupted', why: `a prompt was never answered: ${clip(text, 50)}`, ...base };
}

/** The first directory named in the opening of a transcript that files under `folder`. */
function headCwd(path: string, folder: string): string | null {
  const len = Math.min(256 * 1024, statSync(path).size);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, len, 0); } finally { closeSync(fd); }
  for (const l of buf.toString('utf-8').split('\n')) {
    try { const c = JSON.parse(l)?.cwd; if (typeof c === 'string' && encodeCwd(c) === folder) return c; } catch { /* a cut or torn line */ }
  }
  return null;
}

/**
 * The reading for one transcript file; unknown when it cannot be read. `cwd` is the directory the transcript is
 * filed under, or null when no record names it: the last directory a session moved to is not where it resumes.
 */
export function readTranscript(path: string): TailRead {
  try {
    const read = classifyTail(readTail(path));
    const folder = basename(dirname(path));
    return { ...read, cwd: read.cwds.find((c) => encodeCwd(c) === folder) ?? headCwd(path, folder) };
  } catch { return { state: 'unknown', why: 'the transcript could not be read', lastActivity: null, cwd: null, cwds: [], interactive: false }; }
}
