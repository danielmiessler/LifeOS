// The turn's agents line, drawn by the mod so the model never types it: `🤖 AGENTS: Opus ×2 ✓ · Sonnet ✓`.
// The line comes from `HookBridge.ts agents-line <session id>`, run as an argv array with the band-state timeout,
// only for the flush that holds the `🗣️ Name:` closer. The bridge prints one JSON object, `{"line": "…"}` or
// `{"line": null}`. Pure TypeScript, no engine imports. Fail-open: anything doubtful adds no row.
import { BRIDGE_TIMEOUT_MS, type BridgeCalls } from './core'

/** The field's label, as the format writes it and the drawn row shows it. */
export const AGENTS_LABEL = '🤖 AGENTS:'

/** The bridge's line is cut to this many characters (graphemes), the ellipsis included. */
export const MAX_AGENTS_CHARS = 120

/** A typed agents field: the 🤖 marker, with or without variation selector 16, then `AGENTS:`. */
const TYPED = /^🤖️?[ \t]*AGENTS:/u

/** True when this one line is a typed `🤖 AGENTS:` field. */
export function isAgentsLine(line: string): boolean {
  return typeof line === 'string' && TYPED.test(line)
}

// Escape sequences (CSI, OSC, and a lone ESC with the byte after it) go first, then every control character,
// line or paragraph separator and bidi control. Nothing the bridge prints can move the cursor or recolour the row.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]?/g
const CONTROL = /[\p{Cc}\u{2028}\u{2029}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** The bridge's line as plain text: escapes and controls removed, whitespace collapsed, cut at MAX_AGENTS_CHARS; null when nothing is left. */
export function sanitizeAgentsLine(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const flat = text.replace(ESCAPES, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()
  if (flat === '') return null
  const graphemes = [...segmenter.segment(flat)].map(s => s.segment)
  if (graphemes.length <= MAX_AGENTS_CHARS) return flat
  return graphemes.slice(0, MAX_AGENTS_CHARS - 1).join('').trimEnd() + '…'
}

/** The line from the bridge's last output line, or null unless it is `{"line": <non-empty string>}`. */
export function parseAgentsLine(stdout: string): string | null {
  if (typeof stdout !== 'string') return null
  try {
    const j = JSON.parse(stdout.trim().split('\n').pop() ?? '') as unknown
    if (typeof j !== 'object' || j === null || Array.isArray(j)) return null
    if (!Object.hasOwn(j, 'line')) return null
    const line = (j as Record<string, unknown>).line
    return typeof line === 'string' ? sanitizeAgentsLine(line) : null
  } catch {
    return null
  }
}

/** The bridge command for one session, as an argv array: the mod folder sits at `<root>/skills/<Mod>`. */
export function agentsLineArgv(modRoot: string, sessionId: string): string[] {
  const parts = modRoot.replace(/\/+$/, '').split('/')
  const root = parts.slice(0, -2).join('/')
  return ['bun', `${root}/LIFEOS/TOOLS/HookBridge.ts`, 'agents-line', sessionId]
}

/**
 * The turn's agents line from the bridge, or null on any failure (no session id, the child failing, timing out,
 * printing anything but a non-empty line). One argv array, no shell, killed at `BRIDGE_TIMEOUT_MS`, as band-state is.
 */
export async function fetchAgentsLine(calls: BridgeCalls): Promise<string | null> {
  try {
    const id = await calls.sessionId()
    if (typeof id !== 'string' || id === '') return null
    const run = await calls.run(agentsLineArgv(calls.root, id), { timeoutMs: BRIDGE_TIMEOUT_MS })
    if (run.exitCode !== 0) return null
    return parseAgentsLine(run.stdout)
  } catch {
    return null
  }
}

// Inline markdown the engine would read in the row: escaped, so the line shows as the bridge wrote it.
const INLINE = /[\\`*_~[\]<&]/g

/** The drawn field's source text: the label, then the line with its inline markdown escaped. Undrawn; the caller glyphifies it. */
export function agentsField(line: string): string {
  return `${AGENTS_LABEL} ${line.replace(INLINE, ch => '\\' + ch)}`
}
