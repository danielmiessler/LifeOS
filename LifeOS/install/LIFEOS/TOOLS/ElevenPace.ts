/**
 * ElevenPace.ts — the voice's default pace as a performed v4 direction (the pure half of ElevenTTS.ts).
 *
 * Import-free so the phone Worker (LIFEOS/RELAY/worker) bundles the same rule every other LifeOS voice uses; ElevenTTS.ts
 * re-exports both names, so there is one copy (Relay ISA ISC-466, the way PronounceCore.ts is shared).
 *
 * v4 ignores voice_settings.speed, so pace rides in the opening tag. Merge pace into the line's first direction
 * if it has one, or prepend it otherwise. The configured default describes speed. The line supplies mood.
 */

/** Words that set a pace in a v4 direction. A direction carrying one already has its speed. */
export const PACE_WORDS = /\b(slow|slowly|slower|quick|quicker|quickly|fast|faster|rapid|rapid-fire|brisk|briskly|hurried|unhurried|pace|taking (his|her|their|my) time)\b/i

/**
 * The configured pace string is `<default>` or `<default> | untagged: <manner>`. A default that names a pace ("talking
 * fast") rides on every line that names no pace of its own. A default that names none is a register ("low voice"): it
 * rides on every line, once, a line with its own pace included, because a voice that climbs has to be held down on the
 * slow and fast rungs too (voice ISA ISC-56). The manner rides only on a line with no opening direction at all, so a
 * tagged line ([serious], [annoyed]) keeps its own feeling and never turns light (ISC-45; the manner is chosen by ear). One
 * string, so every consumer (ElevenTTS, the VoiceServer, the phone Worker's secret) carries it unchanged.
 */
export function parsePace(pace?: string): { speed?: string; untagged?: string } {
  if (!pace?.trim()) return {}
  const parts = pace.split("|").map((s) => s.trim())
  const isManner = (s: string) => /^untagged\s*:/i.test(s)
  const speed = parts.find((s, i) => i === 0 && s && !isManner(s))
  const manner = parts.find(isManner)?.replace(/^untagged\s*:\s*/i, "").trim()
  return { ...(speed ? { speed } : {}), ...(manner ? { untagged: manner } : {}) }
}

/**
 * What every line's first request is told came just before it, so v4 never starts cold (voice ISA ISC-46). Rendered cold
 * after an opening direction, v4 often stumbled on its first word: a burst then the word ("K- {{DA_NAME}} here", 11 of 14 takes
 * of the startup line) or the word twice ("Checked, checked. It holds", 6 of 14). With this one word as the previous
 * text, 0 of 21 and 0 of 14 did, at the same pitch and pace, and it is never spoken (measured on the main DA voice,
 * v4 turbo). A real previous line, when a caller has one, takes its place.
 */
export const OPENING_CONTEXT = "Okay."

export function withPace(text: string, pace?: string): string {
  const { speed, untagged } = parsePace(pace)
  if (!speed && !untagged) return text
  const m = text.match(/^\s*\[([^\]]+)\]/)
  if (!m) return `[${[speed, untagged].filter(Boolean).join(", ")}] ${text}`
  if (!speed) return text
  // A line that sets its own pace keeps it: a default pace is for lines that name none (ISC-28), so the slow and
  // excited rungs of the pace ladder stay apart from the default instead of stacking on it. A default that names no
  // pace is a register, wanted on every line; it is skipped only where the line already says it (ISC-56).
  if (PACE_WORDS.test(speed) ? PACE_WORDS.test(m[1]) : m[1].toLowerCase().includes(speed.toLowerCase())) return text
  return text.replace(m[0], () => `[${m[1]}, ${speed}]`)
}
