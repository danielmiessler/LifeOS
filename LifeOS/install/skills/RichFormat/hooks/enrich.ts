// Line enrichment: pure logic, no engine imports.
// enrichLine(line, ctx) -> display lines for one source line outside a code fence
// enrichCloser(line)    -> the `🗣️ Name: text` closer with Name bold in the accent
//
// The engine runs its markdown renderer over what comes back, so every changed line
// starts with an SGR escape (never `#`, `-`, `>`, a digit-dot or a space) and indented
// lines open with RESET_FG before their spaces. Inline markdown in item text is left
// as written. Fail open: any doubt returns [line].
import { displayWidth } from './flow'
import { GLYPHS } from './glyph-core'
import { BOLD, FG, paintBold, paintFg, RESET_FG, RESET_WEIGHT } from './palette'

export type Section = 'none' | 'change' | 'verify' | 'open'
export type EnrichContext = { width: number; section: Section }

const MARGIN = 2 // cells left free at the right edge, as in charts.ts
const NO_BREAK = '\u0001' // stands in for a space inside a backtick span or a link while wrapping

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** A thematic break, spaced or not: `---`, `* * *`, `- - -`, `___`. */
const RULE = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const HEADING = /^(#{1,6})[ \t]+(\S.*)$/
const MINI_HEADER = /^\*\*(\S(?:[^*]*\S)?)\*\*[ \t]*$/
const QUOTE = /^>[ \t]?(.*)$/
const BULLET = /^( *)[-*+] +(\S.*)$/
const NUMBERED = /^( *)(\d{1,3}[.)]) +(\S.*)$/
const CLOSER = /^(\u{1F5E3}️?[ \t]+)([^:\n*]{1,40}?)(:.*)$/u
const SPAN = /`[^`]*`|\[[^\]]*\]\([^)]*\)/g

/**
 * Cells the text takes once drawn: emphasis markers (`**`, `__`, `~~`, a lone `*` or `_` around a word) and backticks
 * vanish; a link shows its text and url. Shared with stream.ts, which counts the rows an item drew by it.
 */
export function visibleWidth(text: string): number {
  const shown = text
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1 ($2)')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w_])_(?=\S)([^_]*?\S)_(?![\w_])/g, '$1$2')
  return displayWidth(shown)
}

/** Cut one over-long word into pieces no wider than `avail` cells. */
function hardBreak(word: string, avail: number): string[] {
  const pieces: string[] = []
  let cur = ''
  for (const { segment } of segmenter.segment(word)) {
    if (cur !== '' && visibleWidth(cur + segment) > avail) {
      pieces.push(cur)
      cur = segment
    } else {
      cur += segment
    }
  }
  if (cur !== '') pieces.push(cur)
  return pieces
}

/** Greedy word wrap on visible width; code spans and links stay in one piece. */
function wrap(text: string, avail: number): string[] {
  const guarded = text.replace(SPAN, m => m.replace(/ /g, NO_BREAK))
  const words = guarded
    .split(/ +/)
    .filter(w => w !== '')
    .map(w => w.split(NO_BREAK).join(' '))
  const lines: string[] = []
  let cur = ''
  for (const word of words) {
    if (cur !== '' && visibleWidth(`${cur} ${word}`) <= avail) {
      cur += ` ${word}`
      continue
    }
    if (cur !== '') lines.push(cur)
    if (visibleWidth(word) <= avail) {
      cur = word
    } else {
      const pieces = hardBreak(word, avail)
      cur = pieces.pop() ?? ''
      lines.push(...pieces)
    }
  }
  if (cur !== '') lines.push(cur)
  return lines
}

const OPEN_STOP = /^⛔\u{FE0F}?/u
const OPEN_STAKES = /^🚨\u{FE0F}?/u

/** An emphasis delimiter: a pair marker, or a lone `*` or `_`. */
/** What may sit between a question mark and the pick: the markers and punctuation that close the question. */
const CLOSING = /[*_~)"”'’]/
/** A pick the colour may cover: a space, then plain words and everyday punctuation to the end of the item. */
const PLAIN_PICK = /^\s[\p{L}\p{N} .,;:!'’%$+–—-]*$/u

/**
 * Where the pick of an OPEN item starts in its unwrapped text, or -1 for no pick: after its last `?` and the markers and
 * punctuation that close the question, and only when what follows is a space and then plain words to the end. The mod
 * writes its colour codes before the engine reads the markdown and reads no inline markdown itself, so it colours only
 * where nothing could be split: a pick with no marker, backtick, bracket, quote mark, slash or web address cannot close
 * an emphasis pair, a code span or a link opened before it, and cannot be part of a bare web address. Any other item
 * is left untoned, which is always right.
 */
function pickStart(text: string): number {
  const q = text.lastIndexOf('?')
  if (q < 0) return -1
  let at = q + 1
  while (at < text.length && CLOSING.test(text[at]!)) at++
  const pick = text.slice(at)
  return PLAIN_PICK.test(pick) && !/www\./i.test(pick) ? at : -1
}

/**
 * The wrapped rows of an ❓ OPEN item toned: the words after its last `?` (outside code spans and links) in the pick colour,
 * a leading ⛔ as its symbol in amber and a leading 🚨 in red. An item with neither comes back unchanged. The pick is found
 * on the unwrapped `text` (pickStart) and carried over to `rows` by counting its non-space characters, which wrapping
 * never changes.
 */
function toneOpen(text: string, rows: string[]): string[] {
  const out = [...rows]
  const start = pickStart(text)
  let left = 0
  for (let i = 0; i < start; i++) if (text[i] !== ' ') left++
  for (let r = 0; start >= 0 && r < rows.length; r++) {
    const row = rows[r]!
    let i = 0
    for (; i < row.length && left > 0; i++) if (row[i] !== ' ') left--
    if (left > 0) continue
    const rest = row.slice(i)
    const pad = rest.length - rest.trimStart().length
    if (rest.trim() !== '') out[r] = row.slice(0, i + pad) + paintFg('info', rest.slice(pad))
    for (let k = r + 1; k < rows.length; k++) out[k] = paintFg('info', rows[k]!)
    break
  }
  const first = out[0]!
  const stop = OPEN_STOP.exec(first)
  // The ⛔ symbol and a space take the emoji's two cells, as glyph-core draws it, in amber instead of its own colour.
  if (stop) out[0] = FG.caution + GLYPHS.locked.glyph + RESET_FG + ' ' + first.slice(stop[0].length)
  const stakes = OPEN_STAKES.exec(first)
  if (stakes) out[0] = paintFg('fail', stakes[0]) + first.slice(stakes[0].length)
  return out
}

/**
 * One list item: `lead` is the already-painted marker (starts with an SGR escape),
 * `indent` the spaces before it, `markerCells` the marker plus its trailing space.
 * An item under ❓ OPEN is toned (toneOpen).
 */
function item(lead: string, indent: string, markerCells: number, text: string, width: number, open = false): string[] | null {
  const hang = indent.length + markerCells
  const avail = width - MARGIN - hang
  if (avail < 1) return null
  const wrapped = wrap(text, avail)
  if (wrapped.length === 0) return null
  const rows = open ? toneOpen(text, wrapped) : wrapped
  // an indented first line opens with RESET_FG so markdown never sees leading spaces
  const first = `${indent === '' ? '' : RESET_FG + indent}${lead} ${rows[0]}`
  return [first, ...rows.slice(1).map(r => RESET_FG + ' '.repeat(hang) + r)]
}

/** The display lines for one source line outside any code fence; [line] unchanged when nothing applies. */
export function enrichLine(line: string, ctx: EnrichContext): string[] {
  if (typeof line !== 'string' || line === '' || line.includes('\x1b') || line.includes(NO_BREAK)) return [line]
  if (!ctx || !Number.isFinite(ctx.width) || ctx.width - MARGIN < 1) return [line]
  const width = Math.floor(ctx.width)
  if (line.trimStart().startsWith('|')) return [line]
  const src = line.replace(/\s+$/, '')

  if (RULE.test(src)) return [paintFg('frame', '─'.repeat(width - MARGIN))]

  const h = HEADING.exec(src)
  if (h) {
    const text = h[2]!.replace(/\s+#+$/, '')
    if (text === '') return [line]
    return [paintBold(h[1]!.length <= 2 ? 'accent' : 'accentSoft', text)]
  }

  const mini = MINI_HEADER.exec(src)
  if (mini) return [paintBold('accentSoft', mini[1]!)]

  if (src.startsWith('🎯')) return [BOLD + src + RESET_WEIGHT]

  const q = QUOTE.exec(src)
  if (q) return [paintFg('frame', '▎') + (q[1] === '' ? '' : ' ' + q[1])]

  const b = BULLET.exec(src)
  if (b) {
    // One space of indent is still a top-level item in markdown.
    const indent = b[1]!.length === 1 ? '' : b[1]!
    const text = b[2]!
    if (ctx.section === 'verify' && (text.startsWith('✓') || text.startsWith('✗'))) return [line]
    const nested = indent.length >= 2
    const lead = nested ? paintFg('frame', '◦') : paintFg('accent', '•')
    return item(lead, indent, 2, text, width, ctx.section === 'open') ?? [line]
  }

  const n = NUMBERED.exec(src)
  if (n) {
    const indent = n[1]!
    const mark = n[2]!
    const lead = paintFg(ctx.section === 'open' ? 'open' : 'accent', mark)
    return item(lead, indent, mark.length + 1, n[3]!, width, ctx.section === 'open') ?? [line]
  }

  return [line]
}

// The closer carries ElevenLabs v4 audio tags for the voice (`[sigh]`, `[annoyed, under breath]`); an older closer may still
// carry `<emphasis>…</emphasis>`-style angle tags. They are performed, never read, so the drawn line hides them. Kept in step with LIFEOS/TOOLS/VoiceTags.ts;
// the plugin stays self-contained, so the two patterns are duplicated on purpose.
const VOICE_PAIRED = /<\/?(?:emphasis|stress|soft|whisper|fast|slow|forceful)>/g
const VOICE_BRACKET = /\[[A-Za-z][A-Za-z ,'\-]{0,60}\](?!\()/g

/** The spoken words of a closer: voice tags removed and the spacing they leave tidied. */
export function hideVoiceTags(text: string): string {
  return text.replace(VOICE_PAIRED, '').replace(VOICE_BRACKET, '').replace(/[ \t]{2,}/g, ' ').replace(/ +([,.!?;:])/g, '$1').replace(/^: +/, ': ')
}

/** The closer `🗣️ Name: text` with Name bold in the accent and voice tags hidden; any other line unchanged. */
export function enrichCloser(line: string): string {
  if (typeof line !== 'string' || line.includes('\x1b')) return line
  const m = CLOSER.exec(line)
  if (!m) return line
  return m[1]! + paintBold('accent', m[2]!) + hideVoiceTags(m[3]!)
}
