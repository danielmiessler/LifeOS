/**
 * @version 1.0.0.0
 * answer-state-core.ts — where a final answer says the work stands, read from the answer itself.
 *
 * One reading, shared: FormatGate flags a first line that contradicts the answer's own sections, and the
 * rich-format mod draws the state on the row above the closer (rich-format ISA F17). The mod cannot import
 * outside its folder, so it carries a byte-identical copy of this file in its own folder
 * (held by tests/state.spec.ts). Pure: no imports, no I/O.
 *
 * The first line may declare a state with one mark: ✅ done, ❓ needs the principal, ❌ failed or stopped,
 * ⏳ still running. The sections can only make the reading more cautious: a 🚨 or ⛔ item under ❓ OPEN
 * outranks any declared mark. A ✗ under ✅ VERIFY is a check that failed or did not run; it is counted and
 * shown, and never by itself turns the state to failed.
 *
 * It reads the answer the way the mod draws it (the mod's stream module): a section label sits alone on its line at column 0 and ends
 * in a colon, a section's items are its top-level list items (0 or 1 space deep) and it ends at the next line that is
 * neither blank, indented nor a list item (a spaced rule and a fenced block at the margin end it too), and a line opening with three backticks is a fence only when no
 * backtick follows on that line. Text that merely mentions a label, a nested bullet or a quoted sample changes nothing.
 */

export type DeclaredState = 'done' | 'question' | 'failed' | 'running';
export type AnswerStateName = 'stakes' | 'blocked' | 'failed' | 'running' | 'question' | 'done';
export type AnswerState = {
  /** The state to show, or null when the answer only informs (no mark, no open item). */
  state: AnswerStateName | null;
  declared: DeclaredState | null;
  /** Items under the last ❓ OPEN label; how many carry 🚨 and how many ⛔. */
  open: number; stakes: number; blocking: number;
  /** VERIFY bullets marked ✓, and marked ✗. */
  passed: number; notPassed: number;
  /** Why the first line and the sections disagree, or null. */
  mismatch: string | null;
  /** The row's words, with its leading mark; '' when state is null. */
  label: string;
};

const MARKS: ReadonlyArray<readonly [string, DeclaredState]> = [['✅', 'done'], ['❓', 'question'], ['❌', 'failed'], ['⏳', 'running']];
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const CLOSER = /^🗣\u{FE0F}?[ \t]*[^\s:][^:]*:/u;
const ITEM = /^ ?(?:\d+[.)]|[-*+•])[ \t]+(.*)$/u;
const OPEN_LABEL = /^❓\u{FE0F}?[ \t]+OPEN:[ \t]*$/u;
const VERIFY_LABEL = /^✅\u{FE0F}?[ \t]+VERIFY:[ \t]*$/u;
const VS16 = /^\u{FE0F}/u;

/** The answer's lines that sit outside code fences. */
export function linesOutsideFences(text: string): string[] {
  const out: string[] = [];
  let fence: { ch: string; len: number } | null = null;
  for (const line of (typeof text === 'string' ? text : '').split(/\r\n|\r|\n/)) {
    const m = FENCE.exec(line);
    if (fence) {
      if (m && (m[1] as string)[0] === fence.ch && (m[1] as string).length >= fence.len && line.trim() === m[1]) fence = null;
      continue;
    }
    if (m) { fence = { ch: (m[1] as string)[0] as string, len: (m[1] as string).length }; continue; }
    out.push(line);
  }
  return out;
}

/** What stands in for a fenced block in the outline: one line at the fence's own indent that is neither blank, a list item nor a label. */
const FENCED = '\x01';
const THEMATIC = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/** The answer's lines with each fenced block folded to one FENCED line, so a fence ends the section above it unless it is
 * indented under one of that section's items, and never joins the lists on either side of it. */
function outline(text: string): string[] {
  const out: string[] = [];
  let fence: { ch: string; len: number } | null = null;
  for (const line of (typeof text === 'string' ? text : '').split(/\r\n|\r|\n/)) {
    const m = FENCE.exec(line);
    if (fence) {
      if (m && (m[1] as string)[0] === fence.ch && (m[1] as string).length >= fence.len && line.trim() === m[1]) fence = null;
      continue;
    }
    if (m) { fence = { ch: (m[1] as string)[0] as string, len: (m[1] as string).length }; out.push(line.slice(0, line.length - line.trimStart().length) + FENCED); continue; }
    out.push(line);
  }
  return out;
}

/** The mark a line opens with and the text after it, when the line is not a section label. */
function leadingMark(line: string): { state: DeclaredState; rest: string } | null {
  const t = (typeof line === 'string' ? line : '').trim();
  for (const [mark, state] of MARKS) {
    if (!t.startsWith(mark)) continue;
    const rest = t.slice(mark.length).replace(VS16, '');
    if (!/^\s+\S/u.test(rest) || OPEN_LABEL.test(t) || VERIFY_LABEL.test(t)) return null;
    return { state, rest: rest.trimStart() };
  }
  return null;
}

/** The state the first content line declares: its leading mark, when the line is not a section label. A fence is
 * content, so an answer that opens with one declares nothing, and neither does a line indented as code. */
export function declaredState(text: string): DeclaredState | null {
  for (const line of (typeof text === 'string' ? text : '').split(/\r\n|\r|\n/)) {
    if (line.trim() === '' || line.trim() === '◆') continue;
    if (FENCE.test(line) || /^(?: {4}|\t)/.test(line)) return null;
    return leadingMark(line)?.state ?? null;
  }
  return null;
}

/** A line with its state mark removed; the line as written (trimmed) when it carries none. */
export function withoutStateMark(line: string): string {
  return leadingMark(line)?.rest ?? (typeof line === 'string' ? line : '').trim();
}

/** The top-level items of the last ❓ OPEN section. Indented lines under an item are that item's own and are not read. */
function openItems(lines: readonly string[]): string[] {
  let at = -1;
  for (let i = 0; i < lines.length; i++) if (OPEN_LABEL.test(lines[i] as string)) at = i;
  const items: string[] = [];
  if (at < 0) return items;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.trim() === '') continue;
    const under = items.length > 0 && /^(?: {2,}|\t)/.test(line);
    if (under) continue;
    if (THEMATIC.test(line)) break;
    const m = ITEM.exec(line);
    if (!m) break;
    items.push(m[1] as string);
  }
  return items;
}

/** What ends a VERIFY run the terminal draws as marks: the next label, the rule marker or the closer. */
/** The labels the terminal draws, exactly as the mod's style module matches them (a line that starts with one). */
const DRAWN_LABEL = /^(?:🔧 CHANGE:|✅ VERIFY:|❓ OPEN:)/u;
/** Where the terminal ends a held VERIFY run as marks (the mod's stream module): a drawn label, the rule marker, or the closer. */
const runEnds = (line: string): boolean => DRAWN_LABEL.test(line) || line.trim() === '◆' || CLOSER.test(line.trim());

/** The items of the last ✅ VERIFY run when the terminal draws it as marks (the mod's stream module holds a run of blank lines
 * and flat ✓/✗ bullets and draws marks only when a label, the rule marker or the closer ends it); otherwise none, since
 * the run is drawn as plain bullets and a count beside them would not match what is on screen. */
function verifyItems(lines: readonly string[]): string[] {
  let at = -1;
  // The run starts where the terminal starts it: a line that starts with the VERIFY label exactly.
  for (let i = 0; i < lines.length; i++) if ((lines[i] as string).startsWith('✅ VERIFY:')) at = i;
  const items: string[] = [];
  if (at < 0) return items;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.trim() === '') continue;
    const m = THEMATIC.test(line) ? null : ITEM.exec(line);
    if (m && /^[✓✗]/u.test(m[1] as string)) { items.push(m[1] as string); continue; }
    return runEnds(line) ? items : [];
  }
  return items;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Where a final answer says the work stands. An answer with no 🗣️ closer as its last line reads as no state. */
export function answerState(text: string): AnswerState {
  const none: AnswerState = { state: null, declared: null, open: 0, stakes: 0, blocking: 0, passed: 0, notPassed: 0, mismatch: null, label: '' };
  const lines = outline(text);
  let last = lines.length - 1;
  while (last >= 0 && (lines[last] as string).trim() === '') last--;
  if (last < 0 || !CLOSER.test((lines[last] as string).trim())) return none;

  const declared = declaredState(text);
  const opens = openItems(lines);
  const checks_ = verifyItems(lines);
  const open = opens.length;
  const stakes = opens.filter((t) => t.startsWith('🚨')).length;
  const blocking = opens.filter((t) => t.startsWith('⛔')).length;
  const passed = checks_.filter((t) => t.startsWith('✓')).length;
  const notPassed = checks_.filter((t) => t.startsWith('✗')).length;

  let state: AnswerStateName | null = null;
  if (stakes > 0) state = 'stakes';
  else if (blocking > 0) state = 'blocked';
  else if (declared === 'failed') state = 'failed';
  else if (declared === 'running') state = 'running';
  else if (open > 0 || declared === 'question') state = 'question';
  else if (declared === 'done') state = 'done';

  let mismatch: string | null = null;
  // Any open item waits on the principal, marked or not, so a first line that says done contradicts it
  //.
  if (declared === 'done' && open > 0) mismatch = stakes > 0 || blocking > 0 ? 'the first line says done, but an ❓ OPEN item blocks the work' : 'the first line says done, but an ❓ OPEN item waits on the principal';
  else if (declared === 'question' && open === 0) mismatch = 'the first line says it needs the principal, but no ❓ OPEN item says for what';

  const checks = (passed > 0 ? ` · ${passed} checked` : '') + (notPassed > 0 ? ` · ${notPassed} not` : '');
  let label = '';
  if (state === 'stakes') label = `🚨 Decision with stakes · ${open} open`;
  else if (state === 'blocked') label = `⛔ Waiting on you · ${open} open`;
  else if (state === 'failed') label = `❌ Failed${checks}`;
  else if (state === 'running') label = `⏳ Still running${checks}`;
  else if (state === 'question') label = declared === 'done' ? `✅ Done${checks} · ${plural(open, 'question')} for you` : open > 0 ? `❓ ${plural(open, 'question')} for you` : '❓ Needs you';
  else if (state === 'done') label = `✅ Done${checks}`;

  return { state, declared, open, stakes, blocking, passed, notPassed, mismatch, label };
}
