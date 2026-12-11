// Streamed drawing for the rich-format mod: turns each batch of finished lines the
// engine hands `classic.MessageDisplay` into the text it shows, with ANSI colour.
// This is the first and only copy of the answer on screen, so nothing repaints and
// nothing prints twice (2026-10-09: a `ui.render` hook on a finished answer did).
// Pure logic: no engine imports. The engine still runs its markdown renderer over
// what this returns; ANSI codes and spacing pass through it (probed 2026-10-09).

import { agentsField, isAgentsLine } from './agents'
import { answerState, declaredState, type AnswerStateName } from './answer-state-core'
import { bannerParts, isCloserLine, type BandState, type BannerPart } from './banner'
import { CHART_KINDS, drawChart, parseChart, type PartRole, type Row } from './charts'
import { verifyMark } from './chips'
import { isUnifiedDiff } from './diff'
import { enrichCloser, enrichLine, visibleWidth, type Section } from './enrich'
import { displayWidth, drawFlowPainted, parseFlowChain } from './flow'
import { glyphify } from './glyph-core'
import { BOLD, DIM, FG } from './palette'
import { drawTable, isDelimiterRow, isTableLine, MAX_TABLE_LINES, parseTable } from './table'
import { calloutFor, styleFor, type Callout, type LabelStyle } from './style'
import { MAX_CARDS_PER_FLUSH, parseWorkflowFence, WORKFLOW_KIND } from './workflow'

const ESC = '\x1b['
const RESET_FG = `${ESC}39m`
const RESET_WEIGHT = `${ESC}22m`

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/
const DRAWN_KINDS = new Set<string>(['flow', 'diff', WORKFLOW_KIND, ...CHART_KINDS])

/** A line drawn to the terminal width: a list item that may wrap, a rule, or a table row. */
const WIDTH_LINE = /^\s*(?:[-*+]\s|\d{1,3}[.)]\s|\||(?:-{3,}|\*{3,}|_{3,})\s*$)/

/** A list item at any indent. */
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\S/

/** A thematic break spelled with spaces (`* * *`, `- - -`): it reads as a list item to LIST_ITEM, but is never one. */
const THEMATIC = /^\s*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/

/** A fence opened 4 or more spaces deep (inside a list item): passed through, never drawn. */
const DEEP_FENCE = /^ {4,}(`{3,}|~{3,})/

const indentOf = (line: string): number => {
  let n = 0
  for (const ch of line) {
    if (ch === ' ') n++
    else if (ch === '\t') n += 4
    else break
  }
  return n
}

/** `line` with up to `n` leading spaces removed. */
const dedented = (line: string, n = 0): string => line.slice(Math.min(n, line.length - line.trimStart().length))

/** A fence longer than this is handed back as written, never drawn. */
export const MAX_FENCE_LINES = 40

/** Cells the engine's reply gutter takes left of the text. */
export const GUTTER = 2

function rgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16)
  return `${ESC}38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`
}

const LABEL_FG: Readonly<Record<LabelStyle['color'], string>> = {
  blue: rgb('#3B82F6'),
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
}
const BAR_FG: Readonly<Record<Callout['bar'], string>> = { cyan: `${ESC}36m`, amber: rgb('#FFB000') }
const MARK_FG = { green: `${ESC}32m`, red: `${ESC}31m` } as const

const PART_SGR: Readonly<Record<PartRole, [string, string]>> = {
  label: [`${ESC}1m`, RESET_WEIGHT],
  bar: [`${ESC}36m`, RESET_FG],
  value: ['', ''],
  mark: [`${ESC}36m`, RESET_FG],
  rail: [`${ESC}2m`, RESET_WEIGHT],
  dim: [`${ESC}2m`, RESET_WEIGHT],
  text: ['', ''],
}

const BANNER_SGR: Readonly<Record<BannerPart['role'], [string, string]>> = {
  rule: [`${ESC}2m`, RESET_WEIGHT],
  name: [`${ESC}1m${rgb('#3B82F6')}`, `${RESET_WEIGHT}${RESET_FG}`],
  state: [`${ESC}36m`, RESET_FG],
}

/** A line holding only this opens a final answer; the LifeOS rule is drawn in its place. */
export const RULE_MARKER = '◆'

const isMarker = (line: string): boolean => line.trim() === RULE_MARKER

/**
 * An empty-looking line after the closer, so the engine's turn timer (`✻ Worked for …`) does not sit
 * flush under it. It holds an SGR code because the engine trims a trailing blank line.
 */
export const CLOSER_SPACER = RESET_FG

/** What the renderer carries from one flush of a message to the next. */
export type StreamState = {
  /** An open fence: drawn kinds are held until it closes, other kinds pass through. */
  fence: { marker: string; kind: string; drawn: boolean; lines: string[]; dedent?: number } | null
  /** True after a `✅ VERIFY:` label, until the next label or the closer. */
  inVerify: boolean
  /**
   * The VERIFY run's lines, held from the label until the run ends, so its marks are coloured only when
   * every bullet is a flat ✓ or ✗ one (any other line hands the whole run back unmarked); null when not holding.
   */
  verifyRun?: string[] | null
  /** The answer section the next plain line sits in, from the last label; `none` before any label and after the closer. */
  section?: Section
  /** Table lines held until the table ends, so it is drawn once and whole. */
  table?: string[] | null
  /** True after a list item, until a non-blank line at column 0 that is not one; blank lines keep it. */
  inList?: boolean
  /** True while the rest of an over-long table streams past: its rows pass through as written. */
  rawTable?: boolean
  /** True once the rule is drawn for this message, so the closer does not draw a second. */
  ruled: boolean
  /**
   * Where the list spacing stands: `item` right after a list item (or its continuation) with no blank line since,
   * `blank` once one blank line followed it, null outside a list. The next top-level item after `item` gets the blank
   * row the mod draws; a second blank line after `blank` is dropped, so list items never sit two rows apart.
   */
  listGap?: 'item' | 'blank' | null
  /** True once a typed `🤖 AGENTS:` line streamed outside a fence: the mod then adds no agents row. */
  typedAgents?: boolean
  /** True once the mod drew the agents row for this message, so a second closer does not draw another. */
  agentsShown?: boolean
  /** The message's source lines so far, so the closer's flush reads the whole answer's state (answer-state-core.ts). */
  src?: string[]
  /** True once the first content line has gone by; it is drawn bold when it declares a state. */
  leadSeen?: boolean
  /** True after a CHANGE, VERIFY or OPEN label until the next non-blank line: blank lines there draw no row. */
  glued?: boolean
  /** True when a blank line was held after a label; it is shown only if what follows is not a list item. */
  gluedBlank?: boolean
  /** Rows the current top-level list item has drawn so far (its wrap, its own paragraphs, its nested items). */
  itemRows?: number
  /** True once the state row is drawn for this message, so a second closer does not draw another. */
  stateShown?: boolean
  /**
   * True when a blank row held after a label or list item is owed to a table or drawn fence still held at the end of the
   * flush: a drawn block brings its own blank row, so it is paid only when the construct comes back as written.
   */
  blankOwed?: boolean
}

export function newStreamState(): StreamState {
  return { fence: null, inVerify: false, ruled: false, section: 'none', table: null }
}

/** What a flush may need from outside: the terminal width, the ISA state for the closer, and the workflow cards. */
export type StreamContext = {
  columns: number
  band: BandState | null
  /** Card lines by run id, fetched before the flush for each workflow fence it closes; a missing run shows as written. */
  cards?: ReadonlyMap<string, readonly string[]>
  /** The turn's agents line from the bridge (hooks/agents.ts), fetched for the flush that holds the closer; absent adds no row. */
  agents?: string | null
  /**
   * Set by the fullscreen redraw (hooks/settled.ts), which tells drawn rows from markdown by their SGR codes:
   * every row a drawn fence or card produced then opens with FENCE_ROW, which also says its text is literal.
   */
  markDrawn?: boolean
}

/** True when this flush holds a rule marker or a closer outside a fence, so the caller fetches the ISA state. */
export function needsBand(state: StreamState, lines: readonly string[]): boolean {
  let fence = state.fence ? state.fence.marker : null
  for (const line of lines) {
    const m = FENCE_OPEN.exec(line)
    if (fence) {
      if (m && closes(fence, line)) fence = null
      continue
    }
    if (m) {
      fence = m[1]!
      continue
    }
    if (isMarker(line) || (isCloserLine(line) && !state.ruled)) return true
  }
  return false
}

/**
 * True when this flush holds a closer outside a fence and the message has no typed `🤖 AGENTS:` line before it, so the
 * caller asks the bridge for the turn's agents line. Reads `state`, never changes it.
 */
export function needsAgents(state: StreamState, lines: readonly string[]): boolean {
  if (state.agentsShown) return false
  let typed = state.typedAgents === true
  let fence = state.fence ? state.fence.marker : null
  for (const line of lines) {
    const m = FENCE_OPEN.exec(line)
    if (fence) {
      if (m && closes(fence, line)) fence = null
      continue
    }
    if (m) {
      fence = m[1]!
      continue
    }
    if (isAgentsLine(line)) typed = true
    else if (isCloserLine(line)) return !typed
  }
  return false
}

/**
 * True when the drawing of this flush may read the width: the caller then reads the terminal size. That is a held drawn
 * fence, VERIFY run or table this flush may release, and any line drawn or measured to the width: a fence, a list item,
 * a rule, a table row, an indented line (an item's paragraph counts its rows), the rule marker and the closer (the LifeOS
 * rule and the state row).
 */
export function needsWidth(state: StreamState, lines: readonly string[]): boolean {
  if (state.fence?.drawn === true || state.verifyRun != null || state.table != null) return true
  return lines.some(
    l => FENCE_OPEN.test(l) || WIDTH_LINE.test(l) || THEMATIC.test(l) || isMarker(l) || isCloserLine(l) || (indentOf(l) >= 2 && l.trim() !== ''),
  )
}

/**
 * The run ids of the workflow fences this flush closes, a fence already open in `state` included, in order
 * and at most MAX_CARDS_PER_FLUSH. Empty for any flush that closes no workflow fence, so the caller runs the
 * bridge only when one closes. Reads `state`, never changes it.
 */
export function workflowRunIds(state: StreamState, lines: readonly string[]): string[] {
  const ids: string[] = []
  // `body` is null for a fence that can never draw a card: any kind but `workflow`, or a body past MAX_FENCE_LINES.
  // Such a fence is walked for its closing line only; its lines are never copied.
  let fence: { marker: string; body: string[] | null } | null = null
  const held = state.fence
  if (held) fence = { marker: held.marker, body: held.kind === WORKFLOW_KIND && held.lines.length - 1 <= MAX_FENCE_LINES ? held.lines.slice(1) : null }
  for (const line of lines) {
    if (fence) {
      if (closes(fence.marker, line)) {
        const parsed = fence.body ? parseWorkflowFence(fence.body) : null
        if (parsed && !ids.includes(parsed.runId) && ids.length < MAX_CARDS_PER_FLUSH) ids.push(parsed.runId)
        fence = null
      } else if (fence.body) {
        if (fence.body.length >= MAX_FENCE_LINES) fence.body = null
        else fence.body.push(line)
      }
      continue
    }
    const m = FENCE_OPEN.exec(line)
    if (m) fence = { marker: m[1]!, body: (m[2] ?? '').toLowerCase() === WORKFLOW_KIND ? [] : null }
  }
  return ids
}

function closes(marker: string, line: string): boolean {
  const t = line.trim()
  return t.length >= marker.length && t[0] === marker[0] && /^(`+|~+)$/.test(t)
}

function paint(row: Row): string {
  return row.map(p => (PART_SGR[p.role][0] + p.text + PART_SGR[p.role][1])).join('')
}

/** A held fence's lines drawn, or null when its body does not parse (then it is handed back as written). */
export function drawFence(
  kind: string,
  body: readonly string[],
  columns: number,
  cards?: ReadonlyMap<string, readonly string[]>,
): string[] | null {
  const width = Math.max(columns - GUTTER, 10)
  if (body.length === 0 || body.length > MAX_FENCE_LINES) return null
  if (kind === 'diff') return drawDiff(body)
  if (kind === WORKFLOW_KIND) {
    // The card the caller fetched for this run; no card (unknown run, bridge failure) shows the fence as written.
    const parsed = parseWorkflowFence(body)
    const card = parsed ? cards?.get(parsed.runId) : undefined
    return card && card.length > 0 ? [...card] : null
  }
  if (kind === 'flow') {
    const lines = body.filter(l => l.trim() !== '')
    if (lines.length === 0 || lines.some(l => parseFlowChain(l) === null)) return null
    const rows = drawFlowPainted(lines, width)
    return rows.length === 0 ? null : rows
  }
  const chart = parseChart(kind, [...body])
  if (!chart) return null
  const rows = drawChart(chart, width)
  return rows.length === 0 ? null : rows.map(paint)
}

/** One unified-diff hunk drawn with old and new line numbers, removals red, additions green. */
export function drawDiff(body: readonly string[]): string[] | null {
  if (!isUnifiedDiff(body.join('\n'))) return null
  const out: string[] = []
  let oldNo = 0
  let newNo = 0
  let width = 1
  for (const l of body) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l)
    if (h) width = Math.max(width, String(Number(h[1]) + Number(h[2] ?? 1)).length, String(Number(h[3]) + Number(h[4] ?? 1)).length)
  }
  const num = (n: number | null): string => (n === null ? '' : String(n)).padStart(width)
  for (const l of body) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l)
    if (h) {
      oldNo = Number(h[1])
      newNo = Number(h[2])
      out.push(`${ESC}36m${l}${RESET_FG}`)
      continue
    }
    const sign = l[0]
    const text = l.slice(1)
    if (sign === '-') out.push(`${ESC}31m${num(oldNo++)} ${num(null)} -${text}${RESET_FG}`)
    else if (sign === '+') out.push(`${ESC}32m${num(null)} ${num(newNo++)} +${text}${RESET_FG}`)
    else if (sign === '\\') out.push(`${ESC}2m${l}${RESET_WEIGHT}`)
    else out.push(`${ESC}2m${num(oldNo++)} ${num(newNo++)}${RESET_WEIGHT}  ${text}`)
  }
  return out
}

/** The LifeOS rule as one ANSI line, `columns` minus the gutter wide. */
export function drawRule(columns: number, band: BandState | null): string {
  return bannerParts(columns - GUTTER, band)
    .map(p => BANNER_SGR[p.role][0] + p.text + BANNER_SGR[p.role][1])
    .join('')
}

const SECTION_OF: Readonly<Record<LabelStyle['color'], Section>> = { blue: 'change', green: 'verify', yellow: 'open' }

/** One line outside any fence, styled; a long list item comes back wrapped onto several lines. */
function styleLine(state: StreamState, line: string, columns: number): string[] {
  const label = styleFor(line)
  if (label) {
    state.inVerify = line.startsWith('✅ VERIFY:')
    state.section = SECTION_OF[label.color]
    state.glued = true
    state.gluedBlank = false
    return [`${ESC}1m${LABEL_FG[label.color]}${line}${RESET_WEIGHT}${RESET_FG}`]
  }
  const callout = calloutFor(line)
  if (callout) return [`${BAR_FG[callout.bar]}▌${RESET_FG} ${line}`]
  if (state.inVerify) {
    const mark = verifyMark(line)
    if (mark) {
      // The bullet dash goes: the coloured mark is the bullet (`✓ Tests pass.`).
      const at = line.indexOf(mark.glyph)
      return [MARK_FG[mark.color] + mark.glyph + RESET_FG + line.slice(at + mark.glyph.length)]
    }
  }
  return enrichLine(line, { width: Math.max(columns - GUTTER, 10), section: state.section ?? 'none' })
}

/** The held table drawn with a blank line each side, or its lines as written when it does not parse or fit. */
function releaseTable(state: StreamState, columns: number): string[] {
  const held = state.table ?? []
  state.table = null
  const table = held.length >= 2 ? parseTable(held) : null
  const drawn = table ? drawTable(table, Math.max(columns - GUTTER, 10)) : null
  return drawn ? block(symbols(drawn)) : held
}

/**
 * The drawn copy's emoji markers as coloured Nerd Font symbols (🎯 💡 ⚠️ 🔧 ✅ ❓ 🤖 🗣️ …), width unchanged
 * (glyph-core.ts, ISA 20261015-statusline-glyphs F5). Only lines this mod draws pass through it: a plain code fence
 * and a table left as raw markdown keep their text, since the engine still reads them. The stored reply never changes.
 */
const symbols = (lines: string[]): string[] => lines.map(glyphify)

/**
 * The held VERIFY run drawn: its ✓ and ✗ marks coloured when `marked`, else every line drawn as if it sat
 * outside VERIFY, so a list is never half chips and half bullets.
 */
function releaseVerify(state: StreamState, marked: boolean, ctx: StreamContext): string[] {
  const held = state.verifyRun ?? []
  state.verifyRun = null
  state.inVerify = marked
  // Until the next label, a ✓ bullet is an ordinary bullet: the `verify` section would leave it undrawn.
  if (!marked) state.section = 'none'
  return walk(state, held, false, ctx, false)
}

/**
 * Opens each row a drawn fence or card produced when the caller asked (StreamContext.markDrawn). The default
 * background code changes nothing on screen and is emitted nowhere else, so it marks the row as literal text.
 */
export const FENCE_ROW = `${ESC}49m`

/** `rows`, each led by FENCE_ROW when the caller asked drawn rows to be marked (StreamContext.markDrawn). */
const marked = (rows: string[], ctx: StreamContext): string[] => (ctx.markDrawn ? rows.map(r => FENCE_ROW + r) : rows)

/**
 * Stand-ins resolved by renderLines (resolveGaps): HELD_BLANK is a blank row held after a label or a list item and shown
 * once the next line says what follows; BLOCK_GAP is the blank row a drawn block opens with. A held blank right before a
 * block's own is dropped, so no block ever sits two blank rows down. Both hold a newline, which no source line can.
 */
const HELD_BLANK = '\n held blank'
const BLOCK_GAP = '\n block gap'

/** Hand back a drawn block with a blank line each side, so markdown never folds it into a list item. */
function block(rows: string[]): string[] {
  return [BLOCK_GAP, ...rows, '']
}

/** `out` with its stand-ins drawn as blank rows: a held blank directly before a block's opening blank is dropped. */
function resolveGaps(out: readonly string[]): string[] {
  const shown: string[] = []
  for (let i = 0; i < out.length; i++) {
    if (out[i] === HELD_BLANK && out[i + 1] === BLOCK_GAP) continue
    shown.push(out[i] === HELD_BLANK || out[i] === BLOCK_GAP ? '' : out[i]!)
  }
  return shown
}

/** The state row's lead phrase colour, by state (rich-format ISA F17). */
const STATE_FG: Readonly<Record<AnswerStateName, string>> = {
  stakes: FG.fail,
  failed: FG.fail,
  blocked: FG.caution,
  question: FG.open,
  running: FG.info,
  done: FG.pass,
}

/**
 * The state row drawn above the closer, or null when the answer read so far has no state (answer-state-core.ts): the
 * label's lead phrase bold in the state's colour, its later parts dim (a part ending in ` not` red), then a dim rule
 * to the content width. `source` ends at the closer line.
 */
export function drawStateRow(source: readonly string[], columns: number): string | null {
  const s = answerState(source.join('\n'))
  if (s.state === null || s.label === '') return null
  const width = Math.max(columns - GUTTER, 10)
  const [lead = '', ...rest] = s.label.split(' · ')
  const shown = (): string => [lead, ...rest].join(' · ')
  // Where the label does not fit with a two-cell rule, parts go lowest signal first (the checked count, then the not
  // count, then whatever is last), so a question count outlasts the check counts; the lead phrase always stays.
  while (rest.length > 0 && displayWidth(shown()) + 3 > width) {
    const checked = rest.findIndex(p => p.endsWith(' checked'))
    const not = rest.findIndex(p => p.endsWith(' not'))
    rest.splice(checked >= 0 ? checked : not >= 0 ? not : rest.length - 1, 1)
  }
  // A done answer with a question for the principal: Done in the done colour, the question part in the question colour.
  const leadFg = s.state === 'question' && s.declared === 'done' ? STATE_FG.done : STATE_FG[s.state]
  let row = BOLD + leadFg + lead + RESET_WEIGHT + RESET_FG
  for (const part of rest) {
    const tone = part.endsWith(' not') ? FG.fail + part + RESET_FG : part.endsWith(' for you') ? STATE_FG.question + part + RESET_FG : DIM + part + RESET_WEIGHT
    row += DIM + ' · ' + RESET_WEIGHT + tone
  }
  const fill = width - displayWidth(shown()) - 1
  if (fill >= 2) row += ' ' + DIM + '─'.repeat(fill) + RESET_WEIGHT
  return glyphify(row)
}

const SGR_CODE = /\x1b\[[0-9;:]*m/g

/**
 * Terminal rows drawn lines take at `columns`, measured as enrich.ts measures them when it wraps (visibleWidth): a row the
 * mod wrapped fits its width and counts once, and a line the engine wraps natively counts every row it wraps to.
 */
function rowsOf(lines: readonly string[], columns: number): number {
  const width = Math.max(columns - GUTTER, 10)
  return lines.reduce((n, l) => n + Math.max(1, Math.ceil(visibleWidth(l.replace(SGR_CODE, '')) / width)), 0)
}

/** A list ends: no gap is pending and the next item counts its rows from zero. */
function endList(state: StreamState): void {
  state.listGap = null
  state.itemRows = 0
}

/** What a lead may hold outside its code spans and still be drawn bold: no marker, bracket, escape or web address. */
const LEAD_UNSAFE = /[*_~`\[\]<>\\@]|:\/\/|www\./i

/**
 * Whether a lead line can be drawn bold whole. The mod writes its colour codes before the engine reads the markdown,
 * so a weight wrapped round emphasis, a link or a bare web address can end early or break the construct it touches.
 * The mod reads no inline markdown to find out: a lead is bold only when it is plain words, with whole single-backtick
 * code spans allowed (a code span keeps the weight, seen live 2026-12-04). Anything else is left exactly as written.
 */
const boldable = (rows: readonly string[]): boolean => {
  const text = rows.join(' ')
  return !text.includes('``') && !LEAD_UNSAFE.test(text.replace(/`[^`]*`/g, ' '))
}

/** A top-level list item (0 or 1 space deep), never a spaced thematic break. */
const isTopItem = (line: string): boolean => LIST_ITEM.test(line) && !THEMATIC.test(line) && indentOf(line) <= 1

/**
 * One flush: the lines the engine shows in place of `lines`. A held fence shows nothing
 * until it closes; on the message's final flush anything still held is handed back as written.
 */
export function renderLines(state: StreamState, lines: readonly string[], final: boolean, ctx: StreamContext): string[] {
  const out = walk(state, lines, final, ctx, true)
  if (state.blankOwed) out.unshift(HELD_BLANK)
  state.blankOwed = false
  // A held blank before a table or drawn fence still held waits for it, so it is shown only if that comes back as written.
  if (out.at(-1) === HELD_BLANK && (state.table != null || state.fence?.drawn === true)) {
    out.pop()
    state.blankOwed = true
  }
  return resolveGaps(out)
}

/** `renderLines`, with `record` false when a held VERIFY run is drawn again: its lines are in `state.src` already. */
function walk(state: StreamState, lines: readonly string[], final: boolean, ctx: StreamContext, record: boolean): string[] {
  const out: string[] = []
  for (const line of lines) {
    if (record) (state.src ??= []).push(line)
    if (state.verifyRun) {
      // The run ends at the next label, the rule marker or the closer; a blank line or a flat marked bullet keeps it.
      const ends = styleFor(line) !== null || isMarker(line) || isCloserLine(line)
      if (!ends && (line.trim() === '' || verifyMark(line))) {
        state.verifyRun.push(line)
        continue
      }
      out.push(...releaseVerify(state, ends, ctx))
    }
    const f = state.fence
    if (f) {
      if (closes(f.marker, line)) {
        state.fence = null
        if (!f.drawn) {
          out.push(dedented(line, f.dedent))
          continue
        }
        const drawn = drawFence(f.kind, f.lines.slice(1), ctx.columns, ctx.cards)
        out.push(...(drawn ? block(marked(symbols(drawn), ctx)) : [...f.lines, line]))
        continue
      }
      if (f.drawn) f.lines.push(line)
      else out.push(dedented(line, f.dedent))
      continue
    }
    // The first content line outside a fence: drawn bold when it declares a state (✅ ❓ ❌ ⏳), as declaredState reads it.
    let lead = false
    if (line.trim() !== '') {
      if (!state.leadSeen && !isMarker(line)) {
        state.leadSeen = true
        // A fence is content: an answer that opens with one has no lead, as declaredState reads it.
        lead = !FENCE_OPEN.test(line) && declaredState(line) !== null
      }
      // A blank line held after a label is shown only when what follows is not a list item.
      if (state.glued) {
        if (state.gluedBlank && !(LIST_ITEM.test(line) && !THEMATIC.test(line) && (indentOf(line) < 4 || state.inList))) out.push(HELD_BLANK)
        state.glued = false
        state.gluedBlank = false
      }
      // A blank line held after a list item is shown before anything but the next top-level item, which decides its own gap.
      if (state.listGap === 'blank' && !isTopItem(line)) {
        out.push(HELD_BLANK)
        state.listGap = 'item'
        state.itemRows = (state.itemRows ?? 0) + 1
      }
    }
    if (state.table) {
      // A lone `|` line becomes a table only when a delimiter row follows it.
      const held = state.table.length === 1 && !isDelimiterRow(line)
      if (!held && isTableLine(line)) {
        state.table.push(line)
        // Past the drawable size it never draws, so stop holding it.
        if (state.table.length > MAX_TABLE_LINES) {
          out.push(...state.table)
          state.table = null
          state.rawTable = true
        }
        continue
      }
      out.push(...releaseTable(state, ctx.columns))
    }
    if (state.rawTable) {
      if (isTableLine(line)) {
        out.push(line)
        continue
      }
      state.rawTable = false
    }
    if (isTableLine(line)) {
      state.table = [line]
      endList(state)
      continue
    }
    const deep = DEEP_FENCE.exec(line)
    if (deep) {
      // The list item above it is drawn text now, so the engine would not see the fence as code
      // at this depth: it is moved to column 0, where the engine draws a real code block.
      const dedent = indentOf(line)
      state.fence = { marker: deep[1]!, kind: '', drawn: false, lines: [line], dedent }
      // The fence belongs to the item above it: the item now takes several rows, so the next top-level item gets its gap.
      if (state.listGap) {
        state.listGap = 'item'
        state.itemRows = (state.itemRows ?? 0) + 2
      }
      out.push(line.slice(dedent))
      continue
    }
    const m = FENCE_OPEN.exec(line)
    if (m) {
      const kind = (m[2] ?? '').toLowerCase()
      const drawn = DRAWN_KINDS.has(kind)
      state.fence = { marker: m[1]!, kind, drawn, lines: [line] }
      endList(state)
      if (!drawn) out.push(line)
      continue
    }
    if (isMarker(line) && !state.ruled) {
      state.ruled = true
      endList(state)
      out.push(drawRule(ctx.columns, ctx.band))
      continue
    }
    if (isCloserLine(line)) {
      state.inVerify = false
      state.section = 'none'
      endList(state)
      // The turn's agents line from the bridge, as its own field, unless the reply typed one.
      const agents = !state.typedAgents && !state.agentsShown && ctx.agents ? glyphify(agentsField(ctx.agents)) : null
      if (agents) state.agentsShown = true
      // Where the answer stands, read from the whole answer up to this closer, on the row directly above it.
      const stateRow = state.stateShown ? null : drawStateRow(state.src ?? [], ctx.columns)
      if (stateRow) state.stateShown = true
      // The fallback when the answer opened without the marker: the rule above the closer, the agents field above it.
      if (!state.ruled) out.push(...block(agents ? [agents, '', drawRule(ctx.columns, ctx.band)] : [drawRule(ctx.columns, ctx.band)]))
      else if (agents) out.push(...block([agents]))
      if (stateRow) out.push(stateRow)
      state.ruled = true
      out.push(glyphify(enrichCloser(line)), CLOSER_SPACER)
      continue
    }
    // Set for a top-level item: whether an item came before it in this list, so the gap between them is decided here.
    let top = false
    let afterItem = false
    let nested = false
    if (line.trim() === '') {
      // Blank lines after a label draw no row; after a list item one is held until the next line shows what it is.
      if (state.glued) {
        state.gluedBlank = true
        continue
      }
      if (state.listGap === 'blank') continue
      if (state.listGap === 'item') {
        state.listGap = 'blank'
        continue
      }
    } else {
      const indent = indentOf(line)
      if (LIST_ITEM.test(line)) {
        if (indent >= 4 && !state.inList) {
          // Four spaces deep with no list above it: an indented code block, left as written.
          endList(state)
          out.push(line)
          continue
        }
        state.inList = true
        if (THEMATIC.test(line)) {
          endList(state)
        } else if (indent <= 1) {
          // Two top-level items (0 or 1 space deep) sit together when each takes one row, and one blank row apart when either wraps.
          top = true
          afterItem = state.listGap === 'item' || state.listGap === 'blank'
          state.listGap = 'item'
        } else {
          // A nested item stays directly under its parent, and its rows count toward the parent's.
          nested = true
          state.listGap = 'item'
        }
      } else if (indent >= 4 && !state.inList) {
        endList(state)
        out.push(line)
        continue
      } else if (indent >= 2 && state.inList) {
        // A list item's own paragraph: the item above is drawn text now, so keep the
        // indent from reading as code by opening the line with an SGR code.
        if (state.listGap) {
          state.listGap = 'item'
          state.itemRows = (state.itemRows ?? 0) + rowsOf([line], ctx.columns)
        }
        out.push(RESET_FG + line)
        continue
      } else {
        if (indent === 0) state.inList = false
        endList(state)
        if (isAgentsLine(line)) state.typedAgents = true
      }
    }
    let rows = styleLine(state, line, ctx.columns)
    // The weight sits inside the row's own leading and trailing spaces, so a hard line break and the margin read as written.
    if (lead && boldable(rows)) rows = rows.map(r => r.replace(/^([ \t]*)(.*?)([ \t]*)$/, (all, pre: string, mid: string, post: string) => (mid === '' ? all : pre + BOLD + mid + RESET_WEIGHT + post)))
    if (top) {
      const n = rowsOf(rows, ctx.columns)
      if (afterItem && ((state.itemRows ?? 0) > 1 || n > 1)) out.push('')
      state.itemRows = n
    } else if (nested) {
      state.itemRows = (state.itemRows ?? 0) + rowsOf(rows, ctx.columns)
    }
    out.push(...symbols(rows))
    if (state.inVerify && line.startsWith('✅ VERIFY:')) state.verifyRun = []
  }
  if (final && state.verifyRun) out.push(...releaseVerify(state, true, ctx))
  if (final && state.table) out.push(...releaseTable(state, ctx.columns))
  if (final && state.fence?.drawn) {
    out.push(...state.fence.lines)
    state.fence = null
  }
  return out
}

/** Split a flush's delta into lines; a delta ending in a newline carries no trailing partial line. */
export function splitDelta(delta: string): string[] {
  if (delta === '') return []
  const lines = delta.split('\n')
  if (delta.endsWith('\n')) lines.pop()
  return lines
}
