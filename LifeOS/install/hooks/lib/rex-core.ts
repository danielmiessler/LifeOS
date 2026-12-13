/**
 * rex-core.ts - the light half of the Rex status surfaces (ISA 20261108-rex-sidebar-status).
 *
 * Everything the statusline render needs to move the minutes on a session status line,
 * with no import of the herdr library: the OSC 7501 encoding, the per-block mark, the tty
 * write and the root line. The hook entry points live in rex-status.ts.
 *
 * Status records are bytes written to the pane's terminal. Hooks have no controlling
 * terminal, so the bytes go to the tty device of the nearest ancestor that has one (the
 * Claude Code process in this pane), opened with O_NOCTTY: a hook that is a session leader
 * would otherwise take the pane as its controlling terminal, and its exit would hang up
 * Claude Code.
 */

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'child_process';
import { closeSync, constants, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from 'fs';
import { homedir, hostname } from 'os';
import { join } from 'path';
import { invariant, InvariantViolation } from '../../LIFEOS/TOOLS/Invariant';
import { stripVoiceTags } from '../../LIFEOS/TOOLS/VoiceTags';
import { getLifeosDir } from './paths';
import { getNotificationChannel } from './notification-channel';
import { harnessFromEnv } from '../../LIFEOS/TOOLS/LiveSessions';

export type RexState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
export type RexKind = 'permission' | 'question' | 'auth';
export type RexReport = { state: RexState; kind?: RexKind; msg?: string; id?: string; title?: string; progress?: number };

const STATES: readonly RexState[] = ['idle', 'working', 'done', 'blocked', 'error', 'clear'];
/** The program key Rex draws the row's icon from: the harness these hooks run under. The Codex
 * door runs the same hooks (LIFEOS_HARNESS=codex), so a fixed 'claude-code' put Claude's icon on
 * Codex rows (ISC-160). Pure. */
export function rexApp(env: NodeJS.ProcessEnv = process.env): string {
  return harnessFromEnv(env) === 'codex' ? 'codex' : 'claude-code';
}
/** Rex's sidebar row is narrow and Rex MAY shorten; past this the text is noise. */
export const MSG_MAX = 140;
const BLOCK_RE = /^block:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TTY_RE = /^ttys?\d+$/;
const ID_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const MINUTE = 60_000;

/** Control characters out, whitespace collapsed, cut at a word with an ellipsis. Pure. */
export function cleanMsg(text: string, max = MSG_MAX): string {
  const flat = stripVoiceTags(String(text ?? ''))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  return `${(cut.replace(/\s+\S*$/, '') || cut).replace(/[\s,.;:—–-]+$/, '')}…`;
}

const b64 = (text: string): string => Buffer.from(text, 'utf-8').toString('base64');

/** The OSC 7501 bytes for one report. Pure; throws on a state Rex would ignore. */
export function rexStatusSequence(report: RexReport): string {
  invariant(STATES.includes(report.state), `unknown Rex program state: ${report.state}`);
  invariant(report.id === undefined || ID_RE.test(report.id), `Rex record id is malformed: ${report.id}`);
  const pairs = [`state=${report.state}`];
  if (report.id) pairs.push(`id=${report.id}`);
  if (report.state === 'blocked' && report.kind) pairs.push(`kind=${report.kind}`);
  if (report.state !== 'clear') {
    if (!report.id) pairs.push(`app=${rexApp()}`);
    if (!report.id && report.progress !== undefined) {
      invariant(Number.isInteger(report.progress) && report.progress >= 0 && report.progress <= 100, `Rex progress out of range: ${report.progress}`);
      pairs.push(`progress=${report.progress}`);
    }
    const title = cleanMsg(report.title ?? '', 60);
    if (title) pairs.push(`title=${b64(title)}`);
    const msg = cleanMsg(report.msg ?? '');
    if (msg) pairs.push(`msg=${b64(msg)}`);
  }
  const seq = `\x1b]7501;${pairs.join(':')}\x1b\\`;
  invariant(seq.length < 4096, 'Rex status report over the 4096-byte cap');
  return seq;
}

/** This pane's Rex block id, or null outside Rex or on a headless channel. */
export function rexBlockId(env: NodeJS.ProcessEnv = process.env): string | null {
  // A headless process inherits REX_BLOCK from whoever spawned it; that pane is not its own.
  if (getNotificationChannel() === 'headless') return null;
  const block = env.REX_BLOCK || '';
  return BLOCK_RE.test(block) ? block : null;
}

/** A pane's terminal and the process it was read from: that process's pid and when it started. */
export type Pane = { tty: string; pid: number; born: string };

/** A Rex terminal that carries no usable block id: nothing in this file can run there, and that
 * must be said, never quiet (ISC-34). A headless process is not a pane. Pure. */
export function rexWithoutBlock(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.TERM_PROGRAM !== 'rex' || getNotificationChannel() === 'headless') return false;
  return !BLOCK_RE.test(env.REX_BLOCK || '');
}

/**
 * The nearest ancestor of `pid` that has a tty, from `ps -A -o pid=,ppid=,tty=,lstart=` output:
 * its tty, its pid and its start time. Only a strict ancestor counts, so a report can never land
 * in another pane. Pure.
 */
export function ancestorPane(psOutput: string, pid: number): Pane | null {
  const rows = new Map<number, { ppid: number; tty: string; born: string }>();
  for (const line of psOutput.split('\n')) {
    const [p, pp, tty, ...born] = line.trim().split(/\s+/);
    if (p && pp) rows.set(Number(p), { ppid: Number(pp), tty: tty ?? '', born: born.join(' ') });
  }
  let cur = rows.get(pid)?.ppid;
  for (let hops = 0; cur && cur > 1 && hops < 32; hops++) {
    const row = rows.get(cur);
    if (!row) return null;
    if (TTY_RE.test(row.tty)) return { tty: `/dev/${row.tty}`, pid: cur, born: row.born };
    cur = row.ppid;
  }
  return null;
}

/** The tty alone. Pure. */
export function ancestorTty(psOutput: string, pid: number): string | null {
  return ancestorPane(psOutput, pid)?.tty ?? null;
}

/** Whether one `ps -o tty=,lstart= -p <pid>` line says that process still holds `tty` and is the
 * process that started at `born`. A pid alone is not an identity: pids come round again. Pure. */
export function sameHolder(psLine: string, tty: string, born: string): boolean {
  const [name, ...rest] = psLine.trim().split(/\s+/);
  return !!born && !!name && `/dev/${name}` === tty && rest.join(' ') === born;
}

// ── Per-block state ─────────────────────────────────────────────────────────

export type RootState = 'working' | 'blocked' | 'done' | 'error';
export type RexMark = {
  tty?: string;
  /** The process the cached tty was read from, and when it started. A tty path is not an identity:
   * after a reboot or a Rex server restart the same block gets a new pty and the old path names
   * another pane (ISC-32).
   * The cache holds only while this exact process still holds this tty. */
  ttyPid?: number;
  ttyBorn?: string;
  /** The Rex session that holds this block, as the server last said (rex-status `sessionOf`, ISC-33). */
  session?: string;
  /** The day a paint failure was last reported, so a broken contract with Rex is said once a day (ISC-34). */
  faultDay?: string;
  /** The root record's state, and when it began (epoch ms). */
  state?: RootState;
  kind?: RexKind;
  since?: number;
  /** What the state is about: the approval, the open question, the closer, the failure. */
  detail?: string;
  /** The task the tab title names; the working line shows it. */
  task?: string;
  /** The root msg last written, so a render only writes when the minutes moved. */
  shown?: string;
  /** Extra lines last written, by record id, so an unchanged line is not re-sent. */
  extras?: Record<string, string>;
  /** The tab label last set, so Rex is only called on a change. */
  windowLabel?: string;
  windowId?: string;
  /** The tab title last painted by the namer, before the state colour goes on. */
  windowTitle?: string;
  /** The session's full name in its original case, which the Rex
   * row shows fitted to the sidebar in place of the caps label (Helm ISA ISC-19). */
  fullName?: string;
  /** Working only on background tasks after the turn ended. */
  background?: boolean;
  /** Done, and the closer offers a next step without asking anything (blue). */
  followUp?: boolean;
  /** Written before 2026-12-09 for a finished turn that left a question. No longer written: such a turn is
   * `blocked` now, and a record that still carries this paints orange (Helm ISA ISC-15). */
  question?: boolean;
  /** The turn left a hard-limit decision, a 🚨 open item: its row wears the red question (Helm ISA F6). */
  stakes?: boolean;
  /** ISA progress as a whole percent; sent as the protocol progress value while working, which
   * Rex draws as a pie on the tab (ISC-22). */
  progress?: number;
  /** When to re-send the root record and repaint the labels once after a turn ends (epoch ms).
   * Claude Code (2.1.32x) reports OSC 7501 itself in Rex and replaces the root record with its own
   * `done` right after the turn, so a turn left waiting on {{PRINCIPAL_NAME}} showed 🟠 while Rex sorted it
   * under Done. Claude Code writes
   * only when its own state changes, so one re-send after it settles holds until the next turn. */
  reassertAt?: number;
  /** When this pane's session spoke the latest voice note (epoch ms). Only one pane holds it: the
   * next note anywhere takes it away, so the 🔊 on a row always names the session the last spoken
   * line was about (rex-sidebar ISC-158). */
  voice?: number;
};
export const STATE_DIR = join(getLifeosDir(), 'MEMORY', 'STATE', 'rex-status');

function markFile(block: string, dir: string): string {
  return join(dir, `${block.slice('block:'.length)}.json`);
}

export function readMark(block: string, dir = STATE_DIR): RexMark {
  try { return JSON.parse(readFileSync(markFile(block, dir), 'utf-8')) as RexMark; } catch { return {}; }
}

export function writeMark(block: string, mark: RexMark, dir = STATE_DIR): void {
  invariant(BLOCK_RE.test(block), `Rex block id is malformed: ${block}`);
  invariant(mark.tty === undefined || /^\/dev\/ttys?\d+$/.test(mark.tty), `Rex tty path is malformed: ${mark.tty}`);
  invariant(mark.since === undefined || Number.isFinite(mark.since), 'Rex state start must be finite');
  mkdirSync(dir, { recursive: true });
  writeFileSync(markFile(block, dir), JSON.stringify(mark));
}

function isTty(path: string | undefined): path is string {
  if (!path) return false;
  try { return statSync(path).isCharacterDevice(); } catch { return false; }
}

const PS_OPTS: ExecFileSyncOptionsWithStringEncoding = { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };

/** Whether the process the cached tty was read from is still alive and still holds it. One small ps. */
function holdsTty(mark: RexMark): boolean {
  if (!isTty(mark.tty) || !mark.ttyPid || !mark.ttyBorn) return false;
  try { return sameHolder(execFileSync('/bin/ps', ['-o', 'tty=,lstart=', '-p', String(mark.ttyPid)], PS_OPTS), mark.tty, mark.ttyBorn); } catch { return false; }
}

/** The pane's tty: the cached one while the process it was read from still holds it, else a fresh
 * ancestor walk, whose owner goes onto the mark. Mutates `mark.ttyPid` and `mark.ttyBorn`. */
function paneTty(mark: RexMark): string | null {
  if (holdsTty(mark)) return mark.tty!;
  try {
    const pane = ancestorPane(execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,tty=,lstart='], PS_OPTS), process.pid);
    if (!pane || !isTty(pane.tty)) return null;
    mark.ttyPid = pane.pid;
    mark.ttyBorn = pane.born;
    return pane.tty;
  } catch { return null; }
}

/** Open flags for the pane's tty. O_NOCTTY is the safety: see the header. Exported for the test. */
export const TTY_FLAGS = constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK;

/** Write the bytes to a tty without ever blocking or taking it as a controlling terminal. */
export function writeTty(path: string, bytes: string): boolean {
  invariant((TTY_FLAGS & constants.O_NOCTTY) !== 0, 'Rex tty must open with O_NOCTTY');
  let fd: number | null = null;
  try {
    fd = openSync(path, TTY_FLAGS);
    writeSync(fd, bytes);
    return true;
  } catch { return false; } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* closed */ }
  }
}

function rexBin(): string {
  const dir = process.env.REX_BIN_DIR;
  return dir ? join(dir, 'rex') : 'rex';
}

/** One server call through the rex CLI; null when Rex does not answer. */
function rexCall(method: string, args: Record<string, unknown>): any {
  try {
    const out = execFileSync(rexBin(), ['api', 'call', method, JSON.stringify(args)], { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim() ? JSON.parse(out) : {};
  } catch { return null; }
}

/** Where reports and labels go. Tests swap these so a run never touches the real pane. */
export const rexIO = {
  tty: paneTty,
  isTty,
  write: writeTty,
  call: rexCall,
  /** The process that started this one. The statusline render is Claude Code's own child, so its
   * parent is the process a pane's tty was read from; that is its check, with nothing spawned. */
  parent: (): number => process.ppid,
  /** Say that the surfaces could not be painted (rex-status `fault`). Replaced by rex-status. */
  fault: (_why: string): void => { /* set in rex-status.ts */ },
  /** The Rex sessions the launcher keeps as each machine's group, by server key (`this-mac` or a
   * server address) (ISC-159). Read, never written here: the launcher owns the file. */
  groups: (): Record<string, string> => {
    try { return JSON.parse(readFileSync(join(homedir(), 'Library/Application Support/Chord/rex-groups.json'), 'utf-8')); } catch { return {}; }
  },
  /** This Mac's short name, lowercase: what the launcher names this machine's group. */
  host: (): string => hostname().split('.')[0].toLowerCase(),
};

// ── The root line (pure) ───────────────────────────────────────────────────

/** How long, in days, hours and minutes: `12m`, `1h 5m`, `2d 3h`. Pure. */
export function elapsedLabel(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / MINUTE);
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

export function clock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** `now`, `6m`, `1h 5m`. Pure. */
export function ageLabel(ms: number): string {
  return ms < MINUTE ? 'now' : elapsedLabel(ms);
}

/**
 * The root record's line, which Rex draws under the tab's caps topic (ISC-21). It leads with what
 * the session needs or is doing, because the row is narrow and Rex cuts the tail: the ask
 * (`Approve: Deploy the site`, `2 open: Your call on the ship`), the closer (`Fixed and tested`),
 * the failure (`Stopped · overloaded`), or the step with its minutes last (`Wire the hooks · 12m`).
 * Waiting and done lines carry no state word and no age: Rex's own badge names the state, and its
 * age column counts from the last write, so a line that never changes shows the real wait. Pure.
 */
export function rootLine(mark: RexMark, now: number): string {
  const since = mark.since ?? now;
  switch (mark.state) {
    case 'blocked': return cleanMsg(mark.detail || 'Needs you');
    case 'done': return cleanMsg(mark.detail || (mark.question ? 'Done, question for you' : mark.followUp ? 'Done, follow-up offered' : 'Done'));
    case 'error': return cleanMsg(mark.detail ? `Stopped · ${mark.detail}` : 'Stopped');
    default: {
      // A background detail already says so ("2 in background: closer"); never say it twice.
      if (mark.background) return cleanMsg(mark.detail || `In background · ${mark.task || 'work still running'}`);
      const step = (mark.detail || mark.task || '').replace(/[.\s]+$/, '');
      return cleanMsg(step ? `${step} · ${ageLabel(now - since)}` : `Working ${ageLabel(now - since)}`);
    }
  }
}

/** The root report a mark stands for. Pure. */
export function rootReport(mark: RexMark, now: number): RexReport {
  const working = (mark.state ?? 'working') === 'working';
  return {
    state: mark.state ?? 'working', kind: mark.state === 'blocked' ? mark.kind : undefined, msg: rootLine(mark, now),
    progress: working && mark.progress !== undefined ? mark.progress : undefined,
  };
}

// ── Statusline refresher ───────────────────────────────────────────────────

/**
 * The statusline render's half, once a second in every pane: when the root line's minutes
 * moved, re-send it. Reads one small file; writes only when the text changed (once a minute
 * at most while working or waiting). Never spawns: a pane with no cached tty is skipped.
 */
export function rexRefresh(now = Date.now(), dir = STATE_DIR): boolean | 'reassert' {
  const block = rexBlockId();
  if (!block) return false;
  try {
    const mark = readMark(block, dir);
    if (!mark.state || !mark.tty || !rexIO.isTty(mark.tty)) return false;
    // The cached tty is this pane's only while the process it was read from is the one that started
    // this render; a mark left by an earlier process in this block names another pane (ISC-32).
    if (mark.ttyPid !== rexIO.parent()) return false;
    // Another session spoke since: this pane's own "said" line goes, so only the row holding the
    // latest note shows one (ISC-158). Each pane clears its own line; none writes another's (ISC-11).
    if (mark.voice === undefined && mark.extras?.voice) {
      const extras = { ...mark.extras };
      delete extras.voice;
      const ok = rexIO.write(mark.tty, rexStatusSequence({ state: 'clear', id: 'voice' }));
      if (ok) writeMark(block, { ...mark, extras }, dir);
      return ok;
    }
    // A turn ended long enough ago for Claude Code's own report to have landed: the caller
    // re-sends ours and repaints the labels (rex-status `rexReassert`).
    if (mark.reassertAt !== undefined && now >= mark.reassertAt) return 'reassert';
    const report = rootReport(mark, now);
    if (report.msg === mark.shown) return false;
    const ok = rexIO.write(mark.tty, rexStatusSequence(report));
    if (ok) writeMark(block, { ...mark, shown: report.msg }, dir);
    return ok;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    return false;
  }
}
