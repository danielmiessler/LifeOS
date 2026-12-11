/**
 * VoiceTags.ts — the ElevenLabs v4 audio tags {{DA_NAME}} writes into its 🗣️ closer.
 *
 * The closer carries square-bracket audio tags only: a free-form direction or sound such as `[annoyed, under breath]`,
 * `[sigh]` or `[short laugh]`, which v4 performs and never reads aloud (doctrine: DA_IDENTITY § closer,
 * REFERENCE/VoiceEmotions.md). v4 has no paired per-word tags. Older closers written for the previous voice may still carry
 * `<emphasis>…</emphasis>`-style angle tags, so stripVoiceTags removes those leftovers too, and old closers render clean.
 *
 * Everything that shows or measures the closer calls stripVoiceTags; only the voice server sends the tagged text on.
 */

/** Angle-bracket tag names older closers used. Display and counting still remove them; nothing writes them any more. */
const LEGACY_PAIRED_TAGS = ["emphasis", "stress", "soft", "whisper", "fast", "slow", "forceful"] as const

const LEGACY_TAG_RE = new RegExp(`</?(?:${LEGACY_PAIRED_TAGS.join("|")})>`, "g")
// A direction or sound: [words, with commas or hyphens]. Never a markdown link (followed by "(")
// or a checkbox/footnote-ish token with digits or symbols.
const BRACKET_RE = /\[\p{L}[\p{L}\p{M} ,'\-]{0,60}\](?!\()/gu

/** The spoken words only: audio tags removed, leftover legacy angle tags removed, spacing tidied. */
export function stripVoiceTags(s: string): string {
  return s
    .replace(LEGACY_TAG_RE, "")
    .replace(BRACKET_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([,.!?;:])/g, "$1")
    .trim()
}

/** True when the text carries any audio tag (or a leftover legacy angle tag). */
export function hasVoiceTags(s: string): boolean {
  return stripVoiceTags(s) !== s.replace(/[ \t]{2,}/g, " ").trim()
}
