/**
 * ElevenTTS.ts — the one ElevenLabs text-to-speech client every LifeOS speaker uses (ElevenLabs voice ISA F1).
 * The shared client keeps voice settings consistent across callers.
 *
 * Voices resolve by role: "main" → [da.voices.main] in LIFEOS_CONFIG.toml (voice_id and voice settings), the DA's one
 * voice; "principal" → ELEVENLABS_PRINCIPAL_VOICE_ID in the environment with the [principal.voice] settings, because
 * the principal's voice id never lives in config; [principal.voice] also carries the pace applied to each paragraph. The key is ELEVENLABS_API_KEY. Text may carry v4 audio tags in
 * square brackets ("[excited]", "[sighs]"); v4 performs them. It has no paired per-word tags, so angle-bracket
 * markup is removed before sending.
 *
 * The audio comes back exactly as ElevenLabs rendered it: no gain, limiter, re-encode or tempo stretch here or in any
 * playback path (ISC-15). The one place a render is processed is a published podcast episode file, normalized to
 * podcast loudness and encoded once by AudioGenerator's masterEpisode (ISC-67). v4 ignores voice_settings.speed, so no speed is sent.
 *
 *   elevenSpeak(text, { voice })                → audio bytes (mp3 44.1 kHz 192 kbps by default; 128 kbps on a plan below
 *                                                 Creator, which refuses 192 — public issue #3288)
 *   elevenSpeakWithTimestamps(text, { voice })  → { audio, words: [{ text, start, end }], durationSec }
 */
import "./LoadSecrets.ts"; // keys from .env, not the shell (injection-defense ISC-7)
import { CROSS_VENDOR } from "./models"
import { loadLifeosConfig } from "./LifeosConfig"
import { principalPronunciations, pronounce } from "./Pronounce"
import { invariant } from "./Invariant"
import { redact } from "./lib/Boundary"
import { OPENING_CONTEXT, withPace } from "./ElevenPace"
import { stripVoiceTags } from "./VoiceTags"

export type ElevenRole = "main" | "principal"
export interface ElevenVoiceSettings { stability?: number; similarity_boost?: number; style?: number; use_speaker_boost?: boolean }
export type ElevenVoice = ElevenRole | { voiceId: string; settings?: ElevenVoiceSettings; modelId?: string; pace?: string }

export interface ElevenOptions {
  voice: ElevenVoice
  /** Model id; unset uses the role's model, else CROSS_VENDOR.elevenVoice. Closers pass CROSS_VENDOR.elevenFast. */
  model?: string
  /** ElevenLabs output_format, e.g. pcm_44100. Unset asks for mp3_44100_192 and falls back to mp3_44100_128 when the
   *  key's plan refuses it; a format the caller names is never swapped. */
  outputFormat?: string
  /** Merged over the role's voice settings. */
  settings?: ElevenVoiceSettings
  seed?: number
  /** Text spoken just before and just after this call's text, when a caller renders one read as several calls: v4 carries
   *  the voice across the join. Used for the first and last request only; requests inside one call stitch to each other. */
  previousText?: string
  nextText?: string
  timeoutMs?: number
  apiKey?: string
  fetch?: typeof fetch
  /** Run the one pronunciation pass (Pronounce.ts) before synthesis (default true). False only for a caller that ran
   *  pronounce() itself because it keeps the spoken text (narration word alignment). */
  pronunciations?: boolean
  pronunciationMap?: Record<string, string>
  /** False sends the first request with no previous text, cold. Only the stutter probe's falsifier does this (ISC-46). */
  openingContext?: false
}

export interface TimedWord { text: string; start: number; end: number }

const BASE = "https://api.elevenlabs.io/v1/text-to-speech"
/** v4 refuses a request over 10,000 characters (text_too_long); longer text is split at sentence ends under this. */
export const ELEVEN_REQUEST_CHARS = 9_500

/** The voice id, model and settings for a voice. Throws when the role has no voice configured. */
export function resolveElevenVoice(voice: ElevenVoice, env: NodeJS.ProcessEnv = process.env): { voiceId: string; modelId?: string; settings: ElevenVoiceSettings; pace?: string; paceEachParagraph?: boolean; seed?: number } {
  if (typeof voice === "object") {
    // The principal's clone has one profile however a caller names it: by role or by its id.
    if (env.ELEVENLABS_PRINCIPAL_VOICE_ID && voice.voiceId === env.ELEVENLABS_PRINCIPAL_VOICE_ID) return resolveElevenVoice("principal", env)
    return { voiceId: voice.voiceId, modelId: voice.modelId, settings: voice.settings ?? {}, ...(voice.pace ? { pace: voice.pace } : {}) }
  }
  if (voice === "principal") {
    const id = env.ELEVENLABS_PRINCIPAL_VOICE_ID
    if (!id) throw new Error("ElevenTTS: ELEVENLABS_PRINCIPAL_VOICE_ID is not set")
    const p = loadLifeosConfig().principal.voice
    return {
      voiceId: id,
      modelId: p?.modelId,
      settings: p ? { stability: p.stability, similarity_boost: p.similarityBoost, style: p.style, use_speaker_boost: p.useSpeakerBoost } : {},
      // Apply the configured pace to each paragraph to keep delivery consistent in long reads.
      ...(p?.pace ? { pace: p.pace, paceEachParagraph: true } : {}),
      // The profile's seed rides on every request unless the caller sends its own (VideoEssay's candidate takes do).
      ...(p ? { seed: p.seed } : {}),
    }
  }
  const v = loadLifeosConfig().da.voices[voice]
  if (!v?.voiceId) throw new Error(`ElevenTTS: no voice_id for [da.voices.${voice}] in LIFEOS_CONFIG.toml`)
  return { voiceId: v.voiceId, settings: dropUndefined({ stability: v.stability, similarity_boost: v.similarityBoost, style: v.style, use_speaker_boost: v.useSpeakerBoost }), ...(v.pace ? { pace: v.pace } : {}) }
}

function dropUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, x]) => x !== undefined)) as T
}

/** The text ElevenLabs should receive: paired angle-bracket markup removed (v4 would read it), bracket audio tags kept. */
export function speechText(text: string): string {
  return text.replace(/<\/?[a-z]+>/gi, "").replace(/[ \t]{2,}/g, " ").trim()
}

// The voice's pace as a performed direction lives in ElevenPace.ts (import-free, so the phone Worker shares it); these
// names stay for importers.
export { PACE_WORDS, withPace } from "./ElevenPace"

// Pronunciation is one module (Pronounce.ts over PronounceCore.ts); these names stay for importers.
export { applyPronunciations, principalPronunciations } from "./Pronounce"

/**
 * The line a long read in the principal's cloned voice opens with ([principal.voice].disclosure), or undefined when none
 * is configured. Every tool that reads the principal's writing aloud in the clone opens with it (2026-12-02).
 */
export function principalVoiceDisclosure(): string | undefined {
  return loadLifeosConfig().principal.voice?.disclosure
}

/** Text that carries the disclosure in its opening lines exactly once: added at the top unless it is already there (after a title, say). */
export function withDisclosure(text: string, disclosure = principalVoiceDisclosure()): string {
  if (!disclosure || text.slice(0, 600).includes(disclosure)) return text
  return `${disclosure}\n\n${text.trimStart()}`
}

/** The text with the voice's pace: on its opening line, or on every paragraph for a voice that reads long text. */
export function paced(text: string, r: { pace?: string; paceEachParagraph?: boolean }): string {
  if (!r.paceEachParagraph) return withPace(text, r.pace)
  return text.split(/\r?\n\s*\r?\n/).map((para) => (para.trim() ? withPace(para.trim(), r.pace) : para)).join("\n\n")
}

export function elevenRequestBody(text: string, o: Omit<ElevenOptions, "voice">, resolved: { modelId?: string; settings: ElevenVoiceSettings; pace?: string; paceEachParagraph?: boolean; seed?: number }, stitch: { previous?: string; next?: string } = {}): Record<string, unknown> {
  // No secret value reaches the voice vendor: every text this body carries is redacted first (One {{DA_NAME}} ISC-23).
  text = redact(text)
  stitch = { previous: stitch.previous && redact(stitch.previous), next: stitch.next && redact(stitch.next) }
  const model = o.model ?? resolved.modelId
  const legacy = model !== undefined && /^eleven_(?:monolingual_v1|multilingual_v[12]|turbo_v2(?:_5)?|flash_v2(?:_5)?)$/.test(model)
  // Every caller speaks through the one pronunciation pass unless it already ran it itself.
  let t = legacy ? stripVoiceTags(speechText(text)) : paced(speechText(text), resolved)
  if (o.pronunciations !== false) t = pronounce(t, o.pronunciationMap ?? principalPronunciations())
  const settings = { ...resolved.settings, ...(o.settings ?? {}) }
  return {
    text: t,
    model_id: model ?? CROSS_VENDOR.elevenVoice,
    ...(Object.keys(settings).length ? { voice_settings: settings } : {}),
    ...((o.seed ?? resolved.seed) !== undefined ? { seed: o.seed ?? resolved.seed } : {}),
    ...(stitch.previous ? { previous_text: legacy ? stripVoiceTags(speechText(stitch.previous)) : stitch.previous } : o.openingContext === false ? {} : { previous_text: OPENING_CONTEXT }),
    ...(stitch.next ? { next_text: legacy ? stripVoiceTags(speechText(stitch.next)) : stitch.next } : {}),
  }
}

/** Split text at sentence ends into pieces no longer than `limit`; a single sentence over the limit splits at spaces. */
export function splitForRequests(text: string, limit = ELEVEN_REQUEST_CHARS): string[] {
  if (text.length <= limit) return [text]
  const sentences = text.match(/[^.!?\n]+(?:[.!?]+|\n+|$)\s*/g) ?? [text]
  const out: string[] = []
  let cur = ""
  const push = (s: string) => { if (s.trim()) out.push(s.trim()) }
  for (const s of sentences) {
    if (s.length > limit) {
      push(cur); cur = ""
      for (const w of s.split(/(\s+)/)) { if ((cur + w).length > limit) { push(cur); cur = "" } cur += w }
      continue
    }
    if ((cur + s).length > limit) { push(cur); cur = "" }
    cur += s
  }
  push(cur)
  return out
}

function apiKey(explicit?: string): string {
  const k = explicit ?? process.env.ELEVENLABS_API_KEY
  if (!k) throw new Error("ElevenTTS: ELEVENLABS_API_KEY is not set")
  return k
}

/** The default render: 192 kbps, which ElevenLabs serves only on the Creator tier and above. */
export const ELEVEN_DEFAULT_FORMAT = "mp3_44100_192"
/** The format every ElevenLabs plan serves. A key whose plan refuses the default gets this (public issue #3288, @bvcyberguardian). */
export const ELEVEN_PLAN_SAFE_FORMAT = "mp3_44100_128"
/** Keys this process has seen refuse the default format, so their later calls skip the refused request. */
const planSafeKeys = new Set<string>()

async function post(path: string, body: Record<string, unknown>, o: ElevenOptions, defaultTimeout: number): Promise<Response> {
  const key = apiKey(o.apiKey)
  const send = (format: string) => (o.fetch ?? fetch)(`${path}?output_format=${format}&enable_logging=false`, {
    method: "POST",
    headers: { "xi-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(o.timeoutMs ?? defaultTimeout),
  })
  const format = o.outputFormat ?? (planSafeKeys.has(key) ? ELEVEN_PLAN_SAFE_FORMAT : ELEVEN_DEFAULT_FORMAT)
  const res = await send(format)
  if (res.ok) return res
  const detail = (await res.text().catch(() => "")).slice(0, 200)
  // A plan below Creator refuses 192 kbps with 403 output_format_not_allowed. Only the default is swapped, once.
  if (o.outputFormat === undefined && format === ELEVEN_DEFAULT_FORMAT && res.status === 403 && detail.includes("output_format_not_allowed")) {
    planSafeKeys.add(key)
    console.error(`ElevenTTS: this ElevenLabs plan refuses ${ELEVEN_DEFAULT_FORMAT}; using ${ELEVEN_PLAN_SAFE_FORMAT}`)
    const retry = await send(ELEVEN_PLAN_SAFE_FORMAT)
    if (retry.ok) return retry
    throw new Error(`ElevenLabs API error: ${retry.status} - ${(await retry.text().catch(() => "")).slice(0, 200)}`)
  }
  throw new Error(`ElevenLabs API error: ${res.status} - ${detail}`)
}

function join(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.byteLength }
  return out
}

/** Speak text in an ElevenLabs voice. Returns the audio bytes, unprocessed. */
export async function elevenSpeak(text: string, o: ElevenOptions): Promise<Uint8Array> {
  invariant(text.trim().length > 0, "elevenSpeak needs non-empty text")
  const r = resolveElevenVoice(o.voice)
  const pieces = splitForRequests(text)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < pieces.length; i++) {
    const res = await post(`${BASE}/${r.voiceId}`, elevenRequestBody(pieces[i], o, r, { previous: pieces[i - 1] ?? o.previousText, next: pieces[i + 1] ?? o.nextText }), o, 120_000)
    chunks.push(new Uint8Array(await res.arrayBuffer()))
  }
  const audio = join(chunks)
  if (audio.byteLength === 0) throw new Error("ElevenLabs API returned no audio")
  return audio
}

export interface ElevenAlignment { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] }

/** Character alignment → spoken words with times. Bracket audio tags are performed, not spoken, so they are dropped. */
export function alignmentToWords(a: ElevenAlignment | undefined, offset = 0): TimedWord[] {
  if (!a?.characters?.length) return []
  const words: TimedWord[] = []
  let text = "", start = 0, end = 0, depth = 0
  const flush = () => { if (text) words.push({ text, start: start + offset, end: end + offset }); text = "" }
  a.characters.forEach((ch, i) => {
    if (ch === "[") { flush(); depth++; return }
    if (ch === "]") { depth = Math.max(0, depth - 1); return }
    if (depth > 0) return
    if (/\s/.test(ch)) { flush(); return }
    if (!text) start = a.character_start_times_seconds[i]
    text += ch
    end = a.character_end_times_seconds[i]
  })
  flush()
  return words
}

/** Speak text and return the audio with word-level timings (for narration that cuts to words). */
export async function elevenSpeakWithTimestamps(text: string, o: ElevenOptions): Promise<{ audio: Uint8Array; words: TimedWord[]; durationSec: number }> {
  invariant(text.trim().length > 0, "elevenSpeakWithTimestamps needs non-empty text")
  const r = resolveElevenVoice(o.voice)
  const pieces = splitForRequests(text)
  const chunks: Uint8Array[] = []
  const words: TimedWord[] = []
  let offset = 0
  for (let i = 0; i < pieces.length; i++) {
    const res = await post(`${BASE}/${r.voiceId}/with-timestamps`, elevenRequestBody(pieces[i], o, r, { previous: pieces[i - 1] ?? o.previousText, next: pieces[i + 1] ?? o.nextText }), o, 300_000)
    const j = await res.json() as { audio_base64?: string; alignment?: ElevenAlignment }
    if (j.audio_base64) chunks.push(Uint8Array.from(Buffer.from(j.audio_base64, "base64")))
    words.push(...alignmentToWords(j.alignment, offset))
    const ends = j.alignment?.character_end_times_seconds ?? []
    offset += ends.length ? ends[ends.length - 1] : 0
  }
  const audio = join(chunks)
  if (audio.byteLength === 0) throw new Error("ElevenLabs API returned no audio")
  return { audio, words, durationSec: offset }
}
