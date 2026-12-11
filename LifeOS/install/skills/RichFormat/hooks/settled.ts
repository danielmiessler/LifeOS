// The fullscreen drawing for the rich-format mod. Pure logic: no engine imports.
//
// In the fullscreen layout the engine draws the transcript from a component tree and asks
// `ui.render` again for every message whenever the pane's width changes. Text the mod handed
// `classic.MessageDisplay` has its width baked in (wrapped list items, tables, diagrams and
// rules sized to the width at the time), so it cannot follow a resize. This module redraws a
// message from its markdown source at the width the engine reports, as a list of blocks the
// hook turns into elements:
// - `markdown`: lines the mod left as written, drawn by the engine's own Markdown element
//   (so plain paragraphs wrap natively, as the engine draws them);
// - `line`: one drawn row, its ANSI colour turned into styled spans, with the inline
//   markdown the engine would have drawn inside it (bold, italic, code, links) applied;
// - `blank`: one empty row.
// A tree's text may hold no control character, which is why the ANSI is turned into spans.

import type { Elements, RenderElement } from 'claude-code'

import type { BandState } from './banner'
import { REPLY_BULLET, REPLY_BULLET_COLOR } from './core'
import { FENCE_ROW, GUTTER, newStreamState, renderLines, splitDelta, type StreamContext } from './stream'

/** One styled run of a drawn row. `fg` is a colour name or `#rrggbb`; `code` and `link` take the engine's colours. */
export type Span = {
  text: string
  fg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  strike?: boolean
  code?: boolean
  link?: boolean
}

export type Block = { kind: 'markdown'; text: string } | { kind: 'line'; spans: Span[] } | { kind: 'blank' }

type Style = Omit<Span, 'text'>

const SGR = /\x1b\[([0-9;:]*)m/g
/** Any other escape sequence (cursor moves, OSC): dropped, never drawn. */
const OTHER_ESCAPE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g
/** Control characters a tree's text refuses, tab aside (drawn as spaces). */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g

const BASIC: readonly string[] = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
const BRIGHT: readonly string[] = ['blackBright', 'redBright', 'greenBright', 'yellowBright', 'blueBright', 'magentaBright', 'cyanBright', 'whiteBright']

const hex2 = (n: number): string => Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, '0')

/** The 256-colour palette's entry as a colour a Text takes. */
function color256(n: number): string | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
  if (n < 8) return BASIC[n]
  if (n < 16) return BRIGHT[n - 8]
  if (n < 232) {
    const c = n - 16
    const level = (v: number): number => (v === 0 ? 0 : 55 + v * 40)
    return `#${hex2(level(Math.floor(c / 36)))}${hex2(level(Math.floor(c / 6) % 6))}${hex2(level(c % 6))}`
  }
  const g = 8 + (n - 232) * 10
  return `#${hex2(g)}${hex2(g)}${hex2(g)}`
}

/** `style` after one SGR parameter list, as a terminal would apply it. */
export function applySgr(style: Style, params: string): Style {
  const codes = params === '' ? [0] : params.split(/[;:]/).map(p => (p === '' ? 0 : Number(p)))
  let s: Style = { ...style }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!
    if (c === 0) s = {}
    else if (c === 1) s.bold = true
    else if (c === 2) s.dim = true
    else if (c === 3) s.italic = true
    else if (c === 9) s.strike = true
    else if (c === 22) {
      delete s.bold
      delete s.dim
    } else if (c === 23) delete s.italic
    else if (c === 29) delete s.strike
    else if (c >= 30 && c <= 37) s.fg = BASIC[c - 30]
    else if (c >= 90 && c <= 97) s.fg = BRIGHT[c - 90]
    else if (c === 39) delete s.fg
    else if (c === 38) {
      if (codes[i + 1] === 2 && i + 4 < codes.length) {
        s.fg = `#${hex2(codes[i + 2]!)}${hex2(codes[i + 3]!)}${hex2(codes[i + 4]!)}`
        i += 4
      } else if (codes[i + 1] === 5 && i + 2 < codes.length) {
        const fg = color256(codes[i + 2]!)
        if (fg) s.fg = fg
        i += 2
      } else break
    } else if (c === 48) {
      // Backgrounds are not drawn; skip their arguments.
      i += codes[i + 1] === 2 ? 4 : codes[i + 1] === 5 ? 2 : 0
    }
  }
  return s
}

/** One drawn line as its plain text and the style of each UTF-16 unit, read from its SGR codes. */
export function readAnsi(line: string): { text: string; styles: Style[] } {
  const styles: Style[] = []
  let text = ''
  let style: Style = {}
  let at = 0
  const push = (chunk: string): void => {
    const clean = chunk.replace(OTHER_ESCAPE, '').replace(/\t/g, '  ').replace(CONTROL, '')
    for (let k = 0; k < clean.length; k++) styles.push(style)
    text += clean
  }
  for (const m of line.matchAll(SGR)) {
    push(line.slice(at, m.index))
    style = applySgr(style, m[1]!)
    at = m.index! + m[0].length
  }
  push(line.slice(at))
  return { text, styles }
}

const ASCII_PUNCT = /[!-/:-@[-`{-~]/
const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const isWord = (ch: string | undefined): boolean => ch !== undefined && /[\p{L}\p{N}]/u.test(ch)
const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch)

type Mark = { at: number; text: string; add: Style }

/**
 * The inline markdown of one drawn row as the engine would draw it: what each source unit
 * becomes (`text`, '' when it is syntax) and the style it gains. Unclosed syntax stays literal.
 */
function inlineMarks(s: string): Mark[] {
  const marks: Mark[] = []
  const emit = (at: number, text: string, add: Style = {}): void => {
    marks.push({ at, text, add })
  }
  // Emphasis delimiters found so far, matched when a closer of the same kind shows up.
  const open: { ch: string; len: number; mark: number }[] = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]!
    if (ch === '\\' && i + 1 < s.length && ASCII_PUNCT.test(s[i + 1]!)) {
      emit(i, '')
      emit(i + 1, s[i + 1]!)
      i += 2
      continue
    }
    if (ch === '`') {
      let run = 1
      while (s[i + run] === '`') run++
      const close = s.indexOf('`'.repeat(run), i + run)
      if (close > 0 && s[close + run] !== '`') {
        for (let k = i; k < i + run; k++) emit(k, '')
        const body = s.slice(i + run, close)
        // One space each side of a code span is padding, as CommonMark strips it.
        const pad = body.length > 2 && body.startsWith(' ') && body.endsWith(' ') && body.trim() !== ''
        for (let k = i + run; k < close; k++) {
          const edge = pad && (k === i + run || k === close - 1)
          emit(k, edge ? '' : s[k]!, { code: true })
        }
        for (let k = close; k < close + run; k++) emit(k, '')
        i = close + run
        continue
      }
      for (let k = 0; k < run; k++) emit(i + k, '`')
      i += run
      continue
    }
    if (ch === '[') {
      const m = /^\[([^\]\n]*)\]\(([^()\s]+)\)/.exec(s.slice(i))
      if (m) {
        const label = m[1]!
        const url = m[2]!
        emit(i, '')
        for (let k = 0; k < label.length; k++) emit(i + 1 + k, label[k]!, { link: true })
        const tail = i + 1 + label.length
        // `](url)` shows as ` (url)`, dim, as the mod's width model counts it.
        emit(tail, label === url ? '' : ` (${url})`, { dim: true })
        for (let k = tail + 1; k < i + m[0].length; k++) emit(k, '')
        i += m[0].length
        continue
      }
    }
    if (ch === '&') {
      const m = /^&(#\d{1,6}|#x[0-9a-f]{1,6}|[a-z]{2,6});/i.exec(s.slice(i))
      if (m) {
        const name = m[1]!
        const cp = name.startsWith('#x') || name.startsWith('#X') ? Number.parseInt(name.slice(2), 16) : name.startsWith('#') ? Number(name.slice(1)) : NaN
        const decoded = Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ENTITIES[name.toLowerCase()]
        if (decoded !== undefined) {
          emit(i, decoded)
          for (let k = 1; k < m[0].length; k++) emit(i + k, '')
          i += m[0].length
          continue
        }
      }
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      let run = 1
      while (s[i + run] === ch) run++
      const before = s[i - 1]
      const after = s[i + run]
      const leftFlank = !isSpace(after)
      const rightFlank = !isSpace(before)
      // `_` never opens or closes inside a word (snake_case stays as written); `~` only as `~~`.
      const intraword = ch === '_' && isWord(before) && isWord(after)
      const usable = ch === '~' ? run === 2 : run <= 3
      const top = open.length > 0 ? open[open.length - 1]! : null
      if (usable && !intraword && rightFlank && top && top.ch === ch && top.len === run) {
        open.pop()
        const add: Style = ch === '~' ? { strike: true } : run === 1 ? { italic: true } : run === 2 ? { bold: true } : { bold: true, italic: true }
        for (let m = top.mark + run; m < marks.length; m++) marks[m]!.add = { ...marks[m]!.add, ...add }
        for (let k = 0; k < run; k++) {
          marks[top.mark + k]!.text = ''
          emit(i + k, '')
        }
        i += run
        continue
      }
      if (usable && !intraword && leftFlank && !(ch === '_' && isWord(before))) {
        open.push({ ch, len: run, mark: marks.length })
        for (let k = 0; k < run; k++) emit(i + k, ch)
        i += run
        continue
      }
      for (let k = 0; k < run; k++) emit(i + k, ch)
      i += run
      continue
    }
    emit(i, ch)
    i++
  }
  return marks
}

/** Each unit of `s` as itself: the marks of a row drawn literally. */
function literalMarks(s: string): Mark[] {
  const marks: Mark[] = []
  for (let at = 0; at < s.length; at++) marks.push({ at, text: s[at]!, add: {} })
  return marks
}

const sameStyle = (a: Style, b: Style): boolean =>
  a.fg === b.fg && !!a.bold === !!b.bold && !!a.dim === !!b.dim && !!a.italic === !!b.italic && !!a.strike === !!b.strike && !!a.code === !!b.code && !!a.link === !!b.link

/**
 * One drawn row as styled spans: its SGR colours, then the inline markdown inside its text. A row a
 * fence drew (a diff, flow or chart row, a workflow card) is literal: `inline: false` keeps its
 * asterisks, backticks, brackets and entities as written, so a box border stays where it was drawn.
 */
export function lineSpans(line: string, opts: { inline?: boolean } = {}): Span[] {
  const { text, styles } = readAnsi(line)
  const spans: Span[] = []
  const marks = opts.inline === false ? literalMarks(text) : inlineMarks(text)
  for (const mark of marks) {
    if (mark.text === '') continue
    const style: Style = { ...(styles[mark.at] ?? {}), ...mark.add }
    const last = spans[spans.length - 1]
    if (last && sameStyle(last, style)) last.text += mark.text
    else spans.push({ ...style, text: mark.text })
  }
  return spans
}

/** True for a row the mod drew (it carries an SGR code); every other row is markdown the engine draws. */
const isDrawn = (line: string): boolean => line.includes('\x1b')

/**
 * The display lines as blocks. A run of rows left as written is one markdown block, its
 * leading and trailing blank rows moved out as blank blocks; runs of blank rows between
 * blocks fold to one, as the engine's markdown folds them; none lead or trail the message.
 */
export function toBlocks(lines: readonly string[]): Block[] {
  const blocks: Block[] = []
  const blank = (): void => {
    if (blocks.length > 0 && blocks[blocks.length - 1]!.kind !== 'blank') blocks.push({ kind: 'blank' })
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (isDrawn(line)) {
      const literal = line.startsWith(FENCE_ROW)
      blocks.push({ kind: 'line', spans: lineSpans(literal ? line.slice(FENCE_ROW.length) : line, { inline: !literal }) })
      i++
      continue
    }
    if (line.trim() === '') {
      blank()
      i++
      continue
    }
    let j = i
    while (j < lines.length && !isDrawn(lines[j]!)) j++
    let end = j
    while (end > i && lines[end - 1]!.trim() === '') end--
    // A tree refuses any control character but tab and newline, even inside a code fence.
    blocks.push({ kind: 'markdown', text: lines.slice(i, end).join('\n').replace(CONTROL, '') })
    if (end < j) blank()
    i = j
  }
  while (blocks.length > 0 && blocks[blocks.length - 1]!.kind === 'blank') blocks.pop()
  return blocks
}

/** What a redraw needs besides the source: whether the message has ended, its ISA state, its workflow cards, its agents line. */
export type SettledSource = {
  raw: string
  final: boolean
  band: BandState | null
  cards?: ReadonlyMap<string, readonly string[]>
  /** The agents line the closer's flush got from the bridge, kept so a redraw never asks again. */
  agents?: string | null
}

/** A message's whole markdown source drawn at `columns` (the transcript's width, the gutter included), as blocks. */
export function drawSettled(src: SettledSource, columns: number): Block[] {
  const ctx: StreamContext = { columns, band: src.band, cards: src.cards, agents: src.agents ?? null, markDrawn: true }
  const lines = renderLines(newStreamState(), splitDelta(src.raw), src.final, ctx)
  return toBlocks(lines)
}

/** What the mod keeps of one streamed message so the fullscreen layout can redraw it. */
export type MessageRecord = {
  /** The source and what the mod showed, by flush index: hooks for one message can finish out of order. */
  parts: Map<number, { raw: string; shown: string }>
  raw: string
  display: string
  final: boolean
  band: BandState | null
  cards: Map<string, readonly string[]>
  agents: string | null
}

/** The key a message's display text is found by: trailing blanks and the closer's spacer do not count. */
export function displayKey(text: string): string {
  return text.replace(/\s+$/, '').replace(/(?:\n?\x1b\[39m)+$/, '').replace(/\s+$/, '')
}

/**
 * Records past this many characters of source are not kept: the message keeps the drawing it streamed with.
 * A drawing holds at most 100000 characters of text (the engine cuts the rest), and a drawn answer runs
 * longer than its source (frames, padding, wrapped rows), so the cap leaves room under that limit.
 */
export const MAX_RECORD_CHARS = 50_000

/** The engine draws at most this many characters of text per drawing; a tree past it is left to the engine. */
export const MAX_TREE_CHARS = 100_000

/** The key a message's markdown source is found by, when the engine hands `ui.render` the source itself. */
const rawKey = (text: string): string => text.replace(/\s+$/, '')

/**
 * The streamed messages, oldest first, at most `limit` of them, found by message id, by the display
 * text the engine hands `ui.render`, or by their markdown source (a view that shows the source).
 *
 * Each flush is placed by its index, never by when its hook finished: the engine runs the
 * hooks for one message side by side, and a flush that waits on the bridge (the rule marker
 * fetching the ISA state) can finish after later flushes. Store each flush by its index so the assembled
 * text matches the engine's display and can be found on redraw.
 */
export class MessageStore {
  private readonly byId = new Map<string, MessageRecord>()
  private readonly byDisplay = new Map<string, string>()
  private readonly byRaw = new Map<string, string>()
  /** Messages dropped for length, so their later flushes do not start a partial record. */
  private readonly oversized = new Set<string>()

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`MessageStore limit must be a positive integer, got ${limit}`)
  }

  get size(): number {
    return this.byId.size
  }

  /** Flush `index` of message `id`: its source delta, what the mod showed for it, and what it fetched (ISA state, cards, agents line). */
  flush(
    id: string,
    index: number,
    delta: string,
    shown: string,
    final: boolean,
    band: BandState | null,
    cards?: ReadonlyMap<string, readonly string[]>,
    agents?: string | null,
  ): void {
    if (this.oversized.has(id)) return
    let rec = this.byId.get(id)
    if (!rec) {
      rec = { parts: new Map(), raw: '', display: '', final: false, band: null, cards: new Map(), agents: null }
      this.byId.set(id, rec)
      while (this.byId.size > this.limit) this.drop(this.byId.keys().next().value!)
    } else {
      this.unindex(id, rec)
    }
    rec.parts.set(index, { raw: delta, shown })
    const order = [...rec.parts.keys()].sort((a, b) => a - b)
    rec.raw = order.map(i => rec.parts.get(i)!.raw).join('')
    rec.display = order.map(i => rec.parts.get(i)!.shown).join('')
    rec.final = rec.final || final
    if (band) rec.band = band
    if (cards) for (const [k, v] of cards) rec.cards.set(k, v)
    if (agents) rec.agents = agents
    if (rec.raw.length > MAX_RECORD_CHARS) {
      this.drop(id)
      this.oversized.add(id)
      while (this.oversized.size > this.limit) this.oversized.delete(this.oversized.values().next().value!)
      return
    }
    this.byDisplay.set(displayKey(rec.display), id)
    this.byRaw.set(rawKey(rec.raw), id)
  }

  /** The record for a `ui.render` of this message: by its id first, else by the text it shows or by its source. */
  find(id: string, text: string): MessageRecord | undefined {
    const direct = this.byId.get(id)
    if (direct) return direct
    const via = this.byDisplay.get(displayKey(text)) ?? this.byRaw.get(rawKey(text))
    return via === undefined ? undefined : this.byId.get(via)
  }

  private unindex(id: string, rec: MessageRecord): void {
    if (this.byDisplay.get(displayKey(rec.display)) === id) this.byDisplay.delete(displayKey(rec.display))
    if (this.byRaw.get(rawKey(rec.raw)) === id) this.byRaw.delete(rawKey(rec.raw))
  }

  private drop(id: string): void {
    const rec = this.byId.get(id)
    if (!rec) return
    this.byId.delete(id)
    this.unindex(id, rec)
  }
}

/** The colours the engine draws inline code and link text in (read from a fullscreen pane's ANSI, engine 2.1.317). */
export const CODE_COLOR = 'permission'
export const LINK_COLOR = 'blueBright'

type TreeElements = Pick<Elements['terminal'], 'Box' | 'Text' | 'Markdown'>

/** The characters of text a tree of these blocks draws, counted as the engine counts them against MAX_TREE_CHARS. */
export function blocksTextLength(blocks: readonly Block[]): number {
  let n = 0
  for (const b of blocks) n += b.kind === 'markdown' ? b.text.length : b.kind === 'line' ? b.spans.reduce((m, sp) => m + sp.text.length, 0) : 1
  return n
}

function spanText(el: TreeElements, s: Span): RenderElement {
  const fg = s.code ? CODE_COLOR : s.link ? LINK_COLOR : s.fg
  return el.Text({
    ...(fg ? { color: fg } : {}),
    ...(s.bold ? { bold: true } : {}),
    ...(s.dim ? { dimColor: true } : {}),
    ...(s.italic ? { italic: true } : {}),
    ...(s.strike ? { strikethrough: true } : {}),
    children: s.text,
  })
}

/**
 * The tree for one message's blocks inside the reply gutter the engine draws around its own:
 * a blank row above, the white `⏺` on the reply's first block and two blank cells on the rest.
 */
export function drawSettledTree(blocks: readonly Block[], el: TreeElements, bullet: boolean): RenderElement {
  const { Box, Text, Markdown } = el
  const rows = blocks.map(b =>
    b.kind === 'markdown'
      ? Markdown({ text: b.text })
      : b.kind === 'blank' || b.spans.length === 0
        ? Text({ children: ' ' })
        : Text({ children: b.spans.map(s => spanText(el, s)) }),
  )
  return Box({
    flexDirection: 'row',
    marginTop: 1,
    children: [
      Box({ width: GUTTER, flexShrink: 0, children: bullet ? [Text({ color: REPLY_BULLET_COLOR, children: REPLY_BULLET })] : [] }),
      Box({ flexDirection: 'column', flexGrow: 1, flexShrink: 1, children: rows }),
    ],
  })
}
