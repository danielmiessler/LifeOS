/**
 * rex-status.ts - Rex backend for the session status surfaces (ISA 20261108-rex-sidebar-status).
 *
 * Herdr gave every session a sidebar row: a colour band, the name, a timed state line
 * ("Working 12m", "Needs you 6m", "Done 00:05"), the next step, the deadline and the ISA's
 * progress bar. Rex offers four places to write, and this file fills all of them:
 *
 *   1. The tab (Rex window) label carries the state's light and the session's name (ISC-39): Rex
 *      draws it as the sidebar row, so the row itself says where the session stands.
 *   2. The session label is ours only to hold (ISC-40, ISC-159). A Rex session's label is the header
 *      Rex draws above its tabs; Claude sessions on one machine are tabs of one Rex session (ISC-41),
 *      so a label of ours there would be a second line that reads as a session. The one write puts
 *      the launcher group's own name (`desktop`) back when something renamed it: Rex's agent hook
 *      tells every agent to rename the session whenever a Rex update turns its naming back on.
 *   3. The root Program Status record (OSC 7501) carries the timed state line plus the task,
 *      approval or closer, so Rex's activity list, picker and tab spinners know the state.
 *   4. Child records (`id=isa`, `id=next`, `id=due`) carry the extra lines.
 *
 * Status records are bytes written to the pane's terminal. Hooks have no controlling
 * terminal, so the bytes go to the tty device of the nearest ancestor that has one (the
 * Claude Code process in this pane), opened with O_NOCTTY: a hook that is a session leader
 * would otherwise take the pane as its controlling terminal, and its exit would hang up
 * Claude Code. The tab label goes through the Rex server, only when it changes.
 *
 * The encoding, the per-block mark, the tty write and the root line live in rex-core.ts, so
 * the statusline render (once a second) can move the minutes without loading this file.
 */

import { spawnSync } from 'child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { invariant, InvariantViolation } from '../../LIFEOS/TOOLS/Invariant';
import { ASCENT } from '../../LIFEOS/TOOLS/ascent';
import { answerState } from './answer-state-core';
import { fitName } from './fit-name';
import { countOpenItems, declaresDone, doingLabel, isaProgressLabel, nextLines, splitTitle, turnState, workInFlight } from './herdr-tabs';

export { declaresDone };
import {
  cleanMsg, clock, readMark, rexBlockId, rexIO, rexStatusSequence, rexWithoutBlock, rootReport, STATE_DIR, writeMark,
  type RexKind, type RexMark, type RexReport, type RootState,
} from './rex-core';

export * from './rex-core';

const SESSION_RE = /^session:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WINDOW_RE = /^window:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The icon each state puts in front of the session's name on its row (Helm ISA F6). Anything in
 * colour needs the principal and its shape says what kind; work that needs nothing is grey or a
 * plain check. A question's colour is how serious it is: 🔴? a hard-limit decision (a 🚨 item),
 * 🟠? anything else that waits on the principal: a question, an open item marked or not, a go-ahead.
 * ✋ is an approval prompt, ❌ a crashed turn, ⚙️ working, ✅ done (an offered next step included).
 * Nothing that waits on the principal is ever green. */
export const STATE_GLYPH = { error: '❌', stakes: '🔴?', blocked: '🟠?', approval: '✋', working: '⚙️', done: '✅' } as const;

/** The light a mark stands for. Pure. */
export function glyphFor(mark: Pick<RexMark, 'state' | 'question' | 'kind' | 'stakes'>): string {
  if (!mark.state) return '';
  if (mark.stakes && (mark.state === 'blocked' || mark.state === 'done')) return STATE_GLYPH.stakes;
  if (mark.state === 'blocked') return mark.kind === 'permission' ? STATE_GLYPH.approval : STATE_GLYPH.blocked;
  // An older record may still say done-with-a-question: it waits on the principal, so it is orange.
  if (mark.state === 'done' && mark.question) return STATE_GLYPH.blocked;
  return STATE_GLYPH[mark.state];
}

/** Glyphs stripped wherever a name or topic is read: today's set and every earlier one, so a title
 * painted before a change still reads clean. */
const ANY_GLYPH_RE = /^(?:(?:🔴|🟠|🟢)\?|❌|✋|⚙|🚧|⏳|💬|💡|✅|🟡|🔵|🟣|🟠|🟢|🔴|⚪)\u{FE0F}?\s*/u;

/** Run-state words (the ascent labels) that say nothing about the task. */
const STATE_WORDS = new Set(Object.values(ASCENT).map((a: any) => String(a.label ?? '').toLowerCase()).filter(Boolean));

// ── Where this pane is ──────────────────────────────────────────────────────

/** The session id in a `target.resolve` answer for one block, or ''. Pure. */
export function resolvedSession(answer: any): string {
  const hit = answer?.results?.[0];
  const id = hit?.status === 'resolved' ? hit?.target?.session_id : '';
  return typeof id === 'string' && SESSION_RE.test(id) ? id : '';
}

/**
 * Resolve the Rex session by block ID (ISC-33) so discovery works when REX_SESSION is absent. The result is
 * kept on the mark; `fresh` asks again, for a block that moved or a server that came back with
 * other ids. REX_SESSION is read only when the server cannot say (an older server). Mutates
 * `mark.session`.
 */
function sessionOf(mark: RexMark, block: string, fresh = false): string | null {
  if (!fresh && mark.session && SESSION_RE.test(mark.session)) return mark.session;
  const found = resolvedSession(rexIO.call('target.resolve', { kinds: ['session'], queries: [block] }));
  const session = found || (SESSION_RE.test(process.env.REX_SESSION || '') ? process.env.REX_SESSION! : '');
  if (!session) { mark.session = undefined; return null; }
  mark.session = session;
  return session;
}

/** Report a Rex paint failure once a day per pane (ISC-34). Without a warning,
 * a surface that cannot draw is indistinguishable from one with no changes.
 * Mutates `mark.faultDay`. */
function fault(mark: RexMark, why: string): void {
  const day = new Date().toISOString().slice(0, 10);
  if (mark.faultDay === day) return;
  mark.faultDay = day;
  try { rexIO.fault(why); } catch (err) { if (err instanceof InvariantViolation) throw err; }
}

rexIO.fault = (why: string): void => {
  const day = new Date().toISOString().slice(0, 10);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require('./handoff-state') as typeof import('./handoff-state')).writeReplayEvent({
    source: 'rex-status', ts: new Date().toISOString(), kind: 'infra', severity: 'medium',
    title: 'Rex sidebar status is not painting',
    summary: `A Claude session in Rex could not paint its sidebar row: ${why}. Rows may show a stale state.`,
    privacy_class: 'personal', dedup_key: `rex-status-paint-${day}`,
  });
};

// ── What each surface shows (pure) ──────────────────────────────────────────

/** Heads that name a state or a placeholder, never what the session is about: the completion
 * stamp (`🪨 Done`), a working stub, the start-of-session `{{DA_NAME}} ready…`. A row titled with one of
 * these said "DONE" for a whole unnamed session (ISC-36). */
const NO_TOPIC_RE = /^(?:done|complete|completed|finished|working|thinking|stopped|idle|ready|needs (?:you|approval)|\S+ ready(?:…|\.\.\.)?)$/i;

/** The caps topic a tab title names: its head, without the namer's glyph. '' when there is none,
 * or when the head is only a state or placeholder word (ISC-36). Pure. */
export function topicOf(windowTitle: string | undefined): string {
  const { head } = splitTitle(cleanMsg(windowTitle ?? '', 120));
  const topic = head.replace(ANY_GLYPH_RE, '').replace(/^[^A-Za-z0-9]+\s*/u, '').trim();
  if (NO_TOPIC_RE.test(topic) || STATE_WORDS.has(topic.toLowerCase())) return '';
  return topic.toUpperCase();
}

/** The task a tab title names: its description after the pipe, else the label without its glyph. Pure. */
export function taskFromTitle(title: string): string {
  const { head, tail } = splitTitle((title || '').trim());
  const text = tail || head.replace(/^[^A-Za-z0-9]+\s*/u, '');
  return cleanMsg(text);
}

/** The spoken words of the answer's closer, voice tags removed. Pure. */
export function closerText(lastMessage: string): string {
  const lines = [...(lastMessage || '').matchAll(/^🗣️?\s*[^:\n]{1,20}:\s*(.+)$/gmu)];
  return cleanMsg(lines.at(-1)?.[1] ?? '');
}

/** Whether any ❓ OPEN item blocks: one marked ⛔ (the unfinished work waits on it) or 🚨 (a
 * hard-limit, security, money or data decision). Unmarked items ask about finished work
 * (Constitution § Output Format, Helm ISA F6). Pure. */
export function openBlocks(message: string): boolean {
  const at = (message || '').lastIndexOf('❓ OPEN');
  if (at < 0) return false;
  for (const line of message.slice(at).split('\n').slice(1)) {
    if (/^\s*(🗣️|🔧|✅|⚙️|🧠|🩺|🔀|🤖)/u.test(line)) break;
    if (/^\s*(?:\d+[.)]|[-*•])\s+(?:🚨|⛔)/u.test(line)) return true;
  }
  return false;
}

/** A closer that says the work cannot go on without the principal. Pure data. */
const BLOCKED_RE = /\b(?:blocked|stuck|waiting (?:on|for) (?:you|your)|need (?:your|you to)|before I can|until you|(?:can't|cannot) (?:go on|continue|proceed|finish))\b/i;
/** Whether any ❓ OPEN item is a hard-limit decision, marked 🚨: security, money, private data, a
 * deploy, delete, send or publish. Its row wears the red question (Helm ISA F6). Pure. */
export function openStakes(message: string): boolean {
  const at = (message || '').lastIndexOf('❓ OPEN');
  if (at < 0) return false;
  for (const line of message.slice(at).split('\n').slice(1)) {
    if (/^\s*(🗣️|🔧|✅|⚙️|🧠|🩺|🔀|🤖)/u.test(line)) break;
    if (/^\s*(?:\d+[.)]|[-*•])\s+🚨/u.test(line)) return true;
  }
  return false;
}

/** Whether the answer says the work cannot go on without the principal: a ⛔ or 🚨 open item, or
 * a closer that says so in its own words. The one reading the tab's orange light and the voice
 * policy share (interaction-upgrade ISA ISC-9). Pure. */
export function blockedOnPrincipal(message: string): boolean {
  if (openBlocks(message || '')) return true;
  // The answer's own first line says done and nothing is open: that declaration decides. The closer's words are
  // read only when the answer declares nothing, so a finished answer that talks about waiting ("anything waiting
  // on you shows orange") is not itself read as waiting. A real ask in the closer, a question or a go-ahead, is still caught in turnEndState.
  if (declaresDoneNothingOpen(message || '')) return false;
  return BLOCKED_RE.test(closerText(message || ''));
}

/** Whether the answer opens with ✅ and leaves no ❓ OPEN item. Pure. */
export function declaresDoneNothingOpen(message: string): boolean {
  const s = answerState(message || '');
  return s.declared === 'done' && s.open === 0;
}

/** A closer that asks for a go-ahead without a question mark ("Say y and I'll ship build 53"): something waits on
 * the principal's word. Read only for the row's light, never for the voice. */
const GOAHEAD_RE = /\b(?:say (?:y|yes|go|the word|so)\b|(?:on|with|at) your (?:y|yes|go|go-ahead|word|say-so)\b|your (?:call|go-ahead)\b|once you (?:say|approve|confirm|answer)|(?:give|need) (?:me )?(?:a|the|your) (?:y|yes|go-ahead)\b)/i;

/** A closer question that offers optional further work rather than asking for something the work needs. */
const OFFER_RE = /\b(?:want me to|shall I|should I|do you want me to|I can|I could|happy to)\b/i;

/** How a finished turn left the root record: state, kind and what it is about (Helm ISA F6). Pure. */
export function turnEndState(lastMessage: string, failed = false, inFlight?: number, reason = '', agentsWorking = 0): Pick<RexMark, 'state' | 'kind' | 'detail' | 'background' | 'followUp' | 'question' | 'stakes'> {
  const open = countOpenItems(lastMessage || '');
  const live = workInFlight(lastMessage || '', inFlight, agentsWorking);
  const base = turnState(lastMessage || '', open, failed, inFlight, agentsWorking);
  const said = closerText(lastMessage);
  if (base === 'failed') return { state: 'error', detail: reason || 'API error' };
  const running = live !== undefined && live > 0;
  const background = (): Pick<RexMark, 'state' | 'background' | 'detail'> => {
    const n = running ? `${live} in background` : 'Background work';
    return { state: 'working', background: true, detail: said ? `${n}: ${said}` : n };
  };
  const blocked = (): Pick<RexMark, 'state' | 'kind' | 'detail' | 'stakes'> => {
    const why = open > 0 ? `${open} open` : '';
    const stakes = openStakes(lastMessage || '') || undefined;
    return { state: 'blocked', kind: 'question', detail: [why, said].filter(Boolean).join(': ') || 'Your call', stakes };
  };
  // Orange: the work cannot go on without the principal, by the closer's own words or a ⛔ or 🚨 item.
  if (blockedOnPrincipal(lastMessage || '')) return blocked();
  // A question anywhere in the closer asks something, not only at its end; so does a go-ahead ask.
  const goAhead = GOAHEAD_RE.test(said);
  const state = base === 'done' && (/\?/.test(said) || goAhead) ? 'needs' : base;
  if (state === 'needs') {
    const done = declaresDone(said);
    // Done, a next step offered and nothing asked, or finished work offering optional more.
    if (open === 0 && said && !goAhead && (!/\?/.test(said) || (done && OFFER_RE.test(said)))) return { state: 'done', followUp: true, detail: said };
    // Everything else waits on the principal, finished work or not: an open item marked or unmarked, a closer
    // question, a go-ahead ask. Orange, never green. Agents still running keep it working.
    if ((open > 0 || done) && running) return background();
    return blocked();
  }
  if (state === 'background') return background();
  return { state: 'done', detail: said || undefined };
}

/** The next-step line herdr's `$next` showed, or '' when the turn is plainly done. Pure. */
export function nextLine(lastMessage: string): string {
  const { next, next2 } = nextLines(lastMessage || '', 200);
  if (!next || next.startsWith('✓')) return '';
  return cleanMsg(`${next} ${next2}`.trim());
}

export function blockedDetail(toolName: string, toolInput: Record<string, unknown> | undefined): Pick<RexMark, 'kind' | 'detail'> {
  if (toolName === 'AskUserQuestion') return { kind: 'question', detail: 'Question for you' };
  return { kind: 'permission', detail: `Approve: ${doingLabel(toolName || 'tool', toolInput)}` };
}

// ── Writing ─────────────────────────────────────────────────────────────────

/**
 * Move this pane's root record to a new state and paint every surface that changed:
 * the record and the tab label. Outside Rex it does
 * nothing, and it never throws for Rex being absent (ISC-12).
 */
function setRoot(change: Partial<RexMark>, dir: string, now = Date.now()): boolean {
  const block = rexBlockId();
  if (!block) return false;
  try {
    const prev = readMark(block, dir);
    const tty = rexIO.tty(prev);
    if (!tty) return false;
    const moved = change.state !== undefined && change.state !== prev.state;
    const mark: RexMark = { ...prev, ...change, tty, since: moved || prev.since === undefined ? now : prev.since };
    const report = rootReport(mark, now);
    const ok = rexIO.write(tty, rexStatusSequence(report));
    mark.shown = report.msg;
    paintTab(mark, block);
    writeMark(block, mark, dir);
    return ok;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    console.error('[rex-status] report failed:', err);
    return false;
  }
}

/** Write one extra line (`isa`, `next`, `due`) as a child record; an empty text clears it.
 * Unchanged lines are not re-sent. */
function setExtra(id: string, title: string, text: string, dir: string): boolean {
  const block = rexBlockId();
  if (!block) return false;
  try {
    const mark = readMark(block, dir);
    const msg = cleanMsg(text);
    const extras = { ...(mark.extras ?? {}) };
    if ((extras[id] ?? '') === msg) return false;
    const tty = rexIO.tty(mark);
    if (!tty) return false;
    const report: RexReport = msg ? { state: 'idle', id, title, msg } : { state: 'clear', id };
    const ok = rexIO.write(tty, rexStatusSequence(report));
    if (msg) extras[id] = msg; else delete extras[id];
    writeMark(block, { ...mark, tty, extras }, dir);
    return ok;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    console.error('[rex-status] extra report failed:', err);
    return false;
  }
}

/** The Rex window that holds this block, from the session view. */
function windowOf(session: string, block: string): string | null {
  const view = rexIO.call('session.view', { session_id: session });
  for (const w of view?.windows ?? []) {
    for (const layer of w.layers ?? []) for (const b of layer.blocks ?? []) if (b.block_id === block) return WINDOW_RE.test(w.window_id) ? w.window_id : null;
  }
  return null;
}

// ── Hook entry points ───────────────────────────────────────────────────────

const DEFAULT_DIR = STATE_DIR;

// ── Whether the principal is looking at this tab ────────────────────────────

/** The Rex app's bundle id on macOS. */
const REX_BUNDLE = 'com.superlogical.rex';

/** The bundle id of the app in front on this Mac; null when it cannot be told (not macOS, no answer). */
function frontBundle(): string | null {
  if (process.platform !== 'darwin') return null;
  const run = (args: string[]): string => {
    const r = spawnSync('/usr/bin/lsappinfo', args, { encoding: 'utf-8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 ? String(r.stdout || '') : '';
  };
  const asn = run(['front']).trim();
  if (!asn) return null;
  return run(['info', '-only', 'bundleid', asn]).match(/bundleID="([^"]+)"/i)?.[1] ?? null;
}

/** Which app is in front. Tests swap it, as they swap rexIO. */
export const focusIO = { front: frontBundle };

/**
 * Whether this pane's tab is the one in front of the principal: its window is the Rex session's
 * active window and Rex is the app in front. null when it cannot be told (no block id, no answer
 * from the server, the block is in no window, or a host that cannot say which app is in front: a
 * locked Mac, another OS), so a caller never reads silence as "watching" or as "not watching"
 * (interaction-upgrade ISA ISC-9). It answers for the tab, not the pane inside it, and for one Rex
 * session: every Claude session on a machine is a tab of the one group (rex-sidebar ISC-41).
 * Reads only: no mark, label or record is written.
 */
export function rexTabWatched(dir = DEFAULT_DIR): boolean | null {
  try {
    const block = rexBlockId();
    if (!block) return null;
    const look = (session: string): { mine: string | null; active: string | null } => {
      const view = rexIO.call('session.view', { session_id: session });
      const active = typeof view?.active_window_id === 'string' && WINDOW_RE.test(view.active_window_id) ? view.active_window_id as string : null;
      for (const w of view?.windows ?? []) {
        for (const layer of w.layers ?? []) for (const b of layer.blocks ?? []) if (b.block_id === block) return { mine: WINDOW_RE.test(w.window_id) ? w.window_id : null, active };
      }
      return { mine: null, active };
    };
    const kept = readMark(block, dir).session;
    let at = kept && SESSION_RE.test(kept) ? look(kept) : null;
    // The kept session no longer holds this block (it moved, or the server came back with other ids): ask once.
    if (!at?.mine) {
      const fresh = resolvedSession(rexIO.call('target.resolve', { kinds: ['session'], queries: [block] }));
      at = fresh && fresh !== kept ? look(fresh) : at;
    }
    if (!at?.mine || !at.active) return null;
    if (at.mine !== at.active) return false;
    const front = focusIO.front();
    return front === null ? null : front === REX_BUNDLE;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    return null;
  }
}

/** A Rex terminal with no block id is reported once a day: every surface is dark there (ISC-34). */
function noteMissingBlock(dir: string): void {
  if (!rexWithoutBlock()) return;
  try {
    const day = new Date().toISOString().slice(0, 10);
    const file = join(dir, 'no-block.day');
    let last = '';
    try { last = readFileSync(file, 'utf-8').trim(); } catch { /* first time */ }
    if (last === day) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, day);
    rexIO.fault('this Rex terminal carries no block id (REX_BLOCK)');
  } catch (err) { if (err instanceof InvariantViolation) throw err; }
}

/** A new prompt: working on the last known task; the last answer's next step no longer stands. */
export function rexTurnStart(dir = DEFAULT_DIR): boolean {
  noteMissingBlock(dir);
  const ok = setRoot({ state: 'working', background: undefined, followUp: undefined, question: undefined, stakes: undefined, kind: undefined, detail: undefined, reassertAt: undefined }, dir);
  setExtra('next', 'Next', '', dir);
  return ok;
}

/**
 * A tab title was painted. It goes onto the Rex tab behind the state colour, and its task onto
 * the working line. Approval and failure stamps are reported by their own hooks, so callers
 * pass only task titles. A completion title (the namer's `cairn` stamp, `… | Done`) changes
 * the tab only: it is not a task, and it never decides the state, which the turn end does.
 */
export function rexTask(title: string, ascent?: string, dir = DEFAULT_DIR, name?: string): boolean {
  const block = rexBlockId();
  if (!block) return false;
  const task = taskFromTitle(title);
  if (!task) return false;
  const mark = readMark(block, dir);
  const fullName = cleanMsg(name ?? '', 120) || mark.fullName;
  const completion = ascent === 'cairn';
  // A completion stamp with no topic of its own (`🪨 Done`) keeps the title the row already had (ISC-36).
  const windowTitle = completion && !topicOf(title) && mark.windowTitle ? mark.windowTitle : cleanMsg(title, 120);
  if ((completion || mark.task === task) && mark.windowTitle === windowTitle && mark.fullName === fullName) return false;
  if (completion || (mark.state && mark.state !== 'working')) {
    const next = completion ? { ...mark, windowTitle, fullName } : { ...mark, task, windowTitle, fullName };
    try { paintTab(next, block); writeMark(block, next, dir); } catch (err) { if (err instanceof InvariantViolation) throw err; }
    return false;
  }
  return setRoot({ state: 'working', task, windowTitle, fullName }, dir);
}

/** What the tab says after the pipe: the state's own words when it waits or failed, so a tab
 * never reads "Done" while it waits on the principal; otherwise the namer's description. Pure. */
export function tabTail(mark: Pick<RexMark, 'state' | 'kind' | 'detail' | 'background' | 'followUp' | 'question'>, tail: string): string {
  if (mark.state === 'blocked') {
    if (mark.kind === 'permission') return 'Needs approval';
    const open = /^(\d+) open\b/.exec(mark.detail ?? '')?.[1];
    return open ? `${open} open for you` : 'Needs you';
  }
  if (mark.state === 'error') return 'Stopped';
  if (mark.state === 'working' && mark.background) return 'In background';
  if (mark.state === 'done' && mark.question) {
    const n = /^(\d+) questions?\b/.exec(mark.detail ?? '')?.[1];
    return n ? `${n} for you` : 'Question for you';
  }
  if (mark.state === 'done' && mark.followUp) return 'Follow-up offered';
  if (mark.state === 'working' && /^(done|complete|finished)\b/i.test(tail)) return 'Working';
  return tail;
}

/** Default mixed-case character budget before the Rex sidebar row fades, with
 * room reserved for the status light. */
export const ROW_COLS = 32;

/** Approximate character width in points for sidebar fitting. ROW_COLS reserves room for the light. */
const PT_PER_COL = 312 / 34;
/** Clamp the stored sidebar width to the maximum Rex draws. */
const MAX_DRAWN_WIDTH = 343;
/** The most characters a sidebar row shows whole: one row at the widest width Rex draws. The
 *  session namer writes names within it (identity ISA ISC-102). */
export const MAX_ROW_COLS = 35;
/** Reference text size in points for scaling PT_PER_COL. Rex derives row height
 * from text size, caps that size at 15 points, and has no separate spacing control. */
const MEASURED_TEXT = 14;

let widthMemo: number | null | undefined;
/** The Rex app's own sidebar width in points (`Workspace.sidebarWidth`, which a drag of the
 * sidebar edge changes), read once per process; `LIFEOS_REX_SIDEBAR_WIDTH` overrides it, and
 * null means no Rex app here (ISC-43). */
export function sidebarWidth(): number | null {
  const env = Number.parseFloat(process.env.LIFEOS_REX_SIDEBAR_WIDTH ?? '');
  if (Number.isFinite(env) && env > 0) return env;
  if (widthMemo !== undefined) return widthMemo;
  try {
    const r = spawnSync('defaults', ['read', 'com.superlogical.rex', 'Workspace.sidebarWidth'], { encoding: 'utf8', timeout: 1500 });
    const n = Number.parseFloat(r.stdout ?? '');
    widthMemo = r.status === 0 && Number.isFinite(n) && n > 0 ? n : null;
  } catch { widthMemo = null; }
  return widthMemo;
}

let textMemo: number | null | undefined;
/** The Rex app's sidebar text size in points (`Workspace.sidebarTextPointSize`), read once per
 * process; `LIFEOS_REX_SIDEBAR_TEXT` overrides it, and null means unknown (ISC-44). */
export function sidebarTextSize(): number | null {
  const env = Number.parseFloat(process.env.LIFEOS_REX_SIDEBAR_TEXT ?? '');
  if (Number.isFinite(env) && env > 0) return env;
  if (textMemo !== undefined) return textMemo;
  try {
    const r = spawnSync('defaults', ['read', 'com.superlogical.rex', 'Workspace.sidebarTextPointSize'], { encoding: 'utf8', timeout: 1500 });
    const n = Number.parseFloat(r.stdout ?? '');
    textMemo = r.status === 0 && Number.isFinite(n) && n > 0 ? n : null;
  } catch { textMemo = null; }
  return textMemo;
}

/** Columns a row's name gets at a sidebar width and text size: the characters that fit across the
 * drawn width (capped at the widest Rex draws), less the two the light takes, never under 16 nor
 * over MAX_ROW_COLS; a larger text size fits fewer. Unknown width gives ROW_COLS, unknown size the
 * measured 14 (ISC-43, ISC-44). Pure. */
export function rowColsFor(width: number | null | undefined, textSize?: number | null): number {
  if (!width || !Number.isFinite(width)) return ROW_COLS;
  const size = textSize && Number.isFinite(textSize) && textSize > 0 ? textSize : MEASURED_TEXT;
  const ptPerCol = PT_PER_COL * (size / MEASURED_TEXT);
  return Math.min(MAX_ROW_COLS, Math.max(16, Math.floor(Math.min(width, MAX_DRAWN_WIDTH) / ptPerCol) - (34 - ROW_COLS)));
}

/** The row's label (ISC-39): the state's light, then the session's name fitted to the sidebar, or
 * the caps topic of its title until it has a name. '' when there is neither. Pure. */
export function tabLabelFor(mark: Pick<RexMark, 'windowTitle' | 'state' | 'followUp' | 'question' | 'kind' | 'stakes' | 'fullName' | 'voice'>, cols = rowColsFor(sidebarWidth(), sidebarTextSize())): string {
  // The speaker takes two columns and a space from the name, and a coloured question's `?` one
  // more, so the row still fits (ISC-158, Helm ISA F6).
  const spoke = mark.voice !== undefined;
  const light = glyphFor(mark);
  const room = cols - (spoke ? 3 : 0) - (light.endsWith('?') ? 1 : 0);
  const topic = (mark.fullName && fitName(mark.fullName, Math.max(8, room))) || topicOf(mark.windowTitle) || '';
  if (!topic) return '';
  const lights = [light, spoke ? VOICE_GLYPH : ''].filter(Boolean).join(' ');
  return (lights ? `${lights} ${topic}` : topic).slice(0, 128);
}

/** The mark on the row of the session that spoke the latest voice note (ISC-158). */
export const VOICE_GLYPH = '🔊';

/** Take the speaker off another pane's row: its label is repainted through the Rex server, never
 * its terminal (ISC-11); its own "said" line goes at its next statusline tick (rexRefresh). A
 * label Rex will not take is left for that pane's next paint, with no fault, since an old pane
 * may be gone. Mutates the other pane's mark file. */
function dropVoice(block: string, dir: string): void {
  const prev = readMark(block, dir);
  if (prev.voice === undefined) return;
  const mark: RexMark = { ...prev, voice: undefined };
  const label = tabLabelFor(mark);
  const painted = !!mark.session && !!mark.windowId && mark.windowLabel !== undefined
    && rexIO.call('session.set_window_label', { session_id: mark.session, window_id: mark.windowId, label }) !== null;
  mark.windowLabel = painted ? label : undefined;
  writeMark(block, mark, dir);
}

/**
 * This session just spoke a voice note (VoiceCompletion, after the voice server took it). Its row
 * gets the 🔊 and a `🔊 12:25 · <line>` line under it, and every other row gives them up, so a
 * glance at the sidebar says which session the last note was about and what it said (ISC-158).
 */
export function rexSpoke(line: string, now = Date.now(), dir = DEFAULT_DIR): boolean {
  const block = rexBlockId();
  if (!block) return false;
  try {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { /* no marks yet */ }
    for (const name of names) {
      const other = `block:${name.replace(/\.json$/, '')}`;
      if (!name.endsWith('.json') || other === block || !/^block:[0-9a-f-]{36}$/.test(other)) continue;
      try { dropVoice(other, dir); } catch (err) { if (err instanceof InvariantViolation) throw err; }
    }
    const mark: RexMark = { ...readMark(block, dir), voice: now };
    paintTab(mark, block);
    writeMark(block, mark, dir);
    setExtra('voice', 'Voice', `${VOICE_GLYPH} ${clock(now)} · ${line}`, dir);
    return true;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    console.error('[rex-status] voice mark failed:', err);
    return false;
  }
}

/** Put the light and the session's name on this block's Rex tab (ISC-39), written only when it
 * differs. An empty label gives the tab back Rex's default, the program's own title. The cache is
 * dropped once after each turn end (rexReassert), so a label another writer set is repainted then
 * (ISC-26). Mutates the mark. */
function paintTab(mark: RexMark, block: string): void {
  const label = tabLabelFor(mark);
  if (mark.windowLabel === label) return;
  let session = sessionOf(mark, block);
  if (!session) { fault(mark, 'Rex names no session for this pane'); return; }
  let windowId = mark.windowId && WINDOW_RE.test(mark.windowId) ? mark.windowId : windowOf(session, block);
  let ok = !!windowId && rexIO.call('session.set_window_label', { session_id: session, window_id: windowId, label }) !== null;
  // The block may have moved to another tab, or another session, since the ids were kept.
  if (!ok) {
    session = sessionOf(mark, block, true);
    windowId = session ? windowOf(session, block) : null;
    ok = !!session && !!windowId && rexIO.call('session.set_window_label', { session_id: session, window_id: windowId, label }) !== null;
  }
  if (ok && windowId) { mark.windowId = windowId; mark.windowLabel = label; } else fault(mark, 'Rex refused the tab label');
}

/** The name the launcher gives a machine's group: this Mac's short name for `this-mac`, else the
 * server address's first label without `-rex` (Chord `groupLabel`). '' when there is none. Pure. */
export function groupLabelFor(key: string, host: string): string {
  if (key === 'this-mac') return host;
  const name = key.replace(/^[a-z]+:\/\//i, '').split(/[/:]/)[0] ?? '';
  return (name.split('.')[0] ?? '').replace(/-rex$/i, '').toLowerCase();
}

/** Put the group's header back to its launcher name when the session this pane is in is one of
 * the launcher's groups and carries another label (ISC-159). Any agent's `rex session rename`
 * renames the header every tab shares, and Rex's agent hook asks for one whenever an update turns
 * its naming back on (ISC-26). One session view; a write only when the label is wrong. Runs at a
 * session start and once after each turn end, never during tool calls (ISC-26) and never in the
 * background (ISC-30). Mutates the mark (its kept session id). */
function holdGroupLabel(mark: RexMark, block: string): void {
  const session = sessionOf(mark, block);
  if (!session) return;
  const key = Object.entries(rexIO.groups()).find(([, sid]) => sid === session)?.[0];
  if (!key) return;
  const want = groupLabelFor(key, rexIO.host());
  if (!want) return;
  const view = rexIO.call('session.view', { session_id: session });
  if (!view || typeof view.label !== 'string' || view.label === want) return;
  if (rexIO.call('session.set_label', { session_id: session, label: want }) === null) fault(mark, 'Rex refused the group label');
}

/** A tool is waiting on approval, or asking a question. */
export function rexBlocked(toolName: string, toolInput: Record<string, unknown> | undefined, dir = DEFAULT_DIR): boolean {
  return setRoot({ state: 'blocked', background: undefined, followUp: undefined, question: undefined, stakes: undefined, ...blockedDetail(toolName, toolInput) }, dir);
}

/** A tool ran in the main session: an approval or question was answered, or a resumed turn is
 * working again. One small file read and nothing else when the turn is already working. */
export function rexAfterTool(dir = DEFAULT_DIR): boolean {
  const block = rexBlockId();
  if (!block) return false;
  const mark = readMark(block, dir);
  // Still working: nothing to do, and no call to Rex. This runs after every tool call.
  if (mark.state === 'working' && !mark.background) return false;
  return setRoot({ state: 'working', background: undefined, followUp: undefined, question: undefined, stakes: undefined, kind: undefined, detail: undefined }, dir);
}

/** The turn ended (Stop) or died (StopFailure): the state, and the next step it left. */
export function rexTurnEnd(lastMessage: string, failed = false, inFlight?: number, reason = '', dir = DEFAULT_DIR, agentsWorking = 0): boolean {
  const end = turnEndState(lastMessage, failed, inFlight, reason, agentsWorking);
  const ok = setRoot({ kind: undefined, background: undefined, followUp: undefined, question: undefined, stakes: undefined, ...end, reassertAt: Date.now() + REASSERT_MS }, dir);
  setExtra('next', 'Next', (end.state === 'done' && !end.followUp && !end.question) || end.state === 'error' ? '' : nextLine(lastMessage), dir);
  return ok;
}

/** The ISA's progress line, from ISASync: `▰▰▰▰▰▰▱▱ 9/12 · Rex Sidebar Status`. */
export function rexIsaProgress(done: number, total: number, name = '', dir = DEFAULT_DIR): boolean {
  const bar = isaProgressLabel(done, total);
  const sent = setExtra('isa', 'ISA', bar ? [bar, name].filter(Boolean).join(' · ') : '', dir);
  // The same fraction as the protocol's progress value: Rex draws it as a pie on the tab while
  // the session works (ISC-22). Re-sent with the root record only when the percent moved.
  const block = rexBlockId();
  if (!block) return sent;
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((100 * done) / total))) : undefined;
  const mark = readMark(block, dir);
  if (mark.progress === pct) return sent;
  if (mark.state === 'working') return setRoot({ progress: pct }, dir) || sent;
  try { writeMark(block, { ...mark, progress: pct }, dir); } catch (err) { if (err instanceof InvariantViolation) throw err; }
  return sent;
}

/** The deadline a request carried (`Due 15:30`); a request without one clears it. */
export function rexDue(dueMs: number | null, dir = DEFAULT_DIR): boolean {
  return setExtra('due', 'Due', dueMs === null ? '' : `Due ${clock(dueMs)}`, dir);
}

/** How long after a turn end the statusline re-sends the root record (see RexMark.reassertAt). */
export const REASSERT_MS = 1500;

/**
 * Once after a turn ends, from the statusline tick: re-send this pane's root record over the one
 * Claude Code wrote, and repaint the tab label from the mark with the label cache ignored, so the
 * record Rex sorts by and the label say the same thing as the mark.
 */
export function rexReassert(now = Date.now(), dir = DEFAULT_DIR): boolean {
  const block = rexBlockId();
  if (!block) return false;
  try {
    const prev = readMark(block, dir);
    if (prev.reassertAt === undefined || now < prev.reassertAt || !prev.state || !prev.tty) return false;
    const mark: RexMark = { ...prev, reassertAt: undefined, windowLabel: undefined };
    writeMark(block, mark, dir); // cleared first: a failure below never repeats every second
    const report = rootReport(mark, now);
    // The same owner check as the refresh: a tty read from another process is another pane's (ISC-32).
    const ok = mark.ttyPid === rexIO.parent() && rexIO.isTty(mark.tty!) && rexIO.write(mark.tty!, rexStatusSequence(report));
    if (ok) mark.shown = report.msg;
    paintTab(mark, block);
    holdGroupLabel(mark, block);
    writeMark(block, mark, dir);
    return ok;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    return false;
  }
}

/**
 * A session started in this pane (SessionStart: a resume, a /rs restore, a compaction). The row
 * shows the session's stored name from that moment, before any prompt paints it (ISC-36). `fresh`
 * (any start but a compaction) drops the turn state a previous session in this pane left, so a new
 * session never wears the old one's light. Mutates the mark file.
 */
export function rexSessionStart(name: string, fresh = true, dir = DEFAULT_DIR): boolean {
  const block = rexBlockId();
  if (!block) { noteMissingBlock(dir); return false; }
  const fullName = cleanMsg(name, 120);
  if (!fullName) return false;
  try {
    const prev = readMark(block, dir);
    const turn = fresh ? { state: undefined, task: undefined, detail: undefined, kind: undefined, background: undefined, followUp: undefined, question: undefined, stakes: undefined, windowTitle: undefined, reassertAt: undefined, voice: undefined } : {};
    const mark: RexMark = { ...prev, ...turn, fullName, windowLabel: undefined };
    paintTab(mark, block);
    holdGroupLabel(mark, block);
    writeMark(block, mark, dir);
    return true;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    return false;
  }
}

/** Repaint this pane's tab label from its mark without changing its state, for when the label
 * scheme changes under sessions already open. */
export function rexRepaint(dir = DEFAULT_DIR): boolean {
  const block = rexBlockId();
  if (!block) return false;
  try {
    const mark = { ...readMark(block, dir), windowLabel: undefined };
    if (!mark.state) return false;
    paintTab(mark, block);
    writeMark(block, mark, dir);
    return true;
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    return false;
  }
}
