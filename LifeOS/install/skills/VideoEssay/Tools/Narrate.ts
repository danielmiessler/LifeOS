#!/usr/bin/env bun
/**
 * Narrate.ts — per-beat narration in the DA's configured voice, with word timings.
 *
 *   bun Narrate.ts --run <slug|dir> [--force] [--verify] [--json]
 *
 * For every beat in Script.json: apply pronunciation overrides to the spoken text
 * (display narration untouched), synthesize through ElevenLabs (eleven_v4) with timestamps
 * (ElevenTTS.ts), cache the chunk by content hash, then concatenate chunks with a fixed gap and write
 * Narration/timeline.json with beat offsets measured from the real chunk durations (never from the alignment's
 * last word). The audio is never processed: no loudness pass, gain, limiter or tempo stretch (ElevenLabs voice ISA ISC-15).
 *
 * Voice: LIFEOS_CONFIG.toml [da.voices.main], the DA's one voice. The profile's voice_id is the DA's voice;
 * elevenVoiceFor() maps it to the ElevenTTS role main or the principal's clone and fails loud for any other id.
 * Key: ELEVENLABS_API_KEY from the env file. Square-bracket audio tags in the text ([sighs]) are performed by v4 and
 * are left out of the returned words; paired angle tags (<emphasis>) are dropped before sending.
 * Pace: eleven_v4 ignores a speed setting, so none is sent and no chunk is stretched; a voice's configured pace
 * direction ([da.voices.*] and [principal.voice] `pace`) is performed by v4 through ElevenTTS.
 * Length: ElevenTTS splits a request over its limit at sentence ends and offsets each piece's word times by the audio
 * already produced.
 * Timings: ElevenLabs returns character alignment; ElevenTTS groups it into the script's own whitespace tokens
 * (punctuation kept), and wordsToAlignment spreads each word's span across its characters where a consumer reads
 * character timings (the cached `.align.json`, Ingest.ts).
 * Pure pieces (pronunciations, word matching, cache planning, timeline) are exported for tests.
 */
import "../../../LIFEOS/TOOLS/LoadSecrets.ts"; // keys from .env, not the shell (injection-defense ISC-7)
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getEnvPath } from "../../../LIFEOS/TOOLS/Paths.ts";
import { loadLifeosConfig, type LifeosVoiceSettings } from "../../../LIFEOS/TOOLS/LifeosConfig.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { elevenSpeakWithTimestamps, speechText, type ElevenVoice, type ElevenVoiceSettings } from "../../../LIFEOS/TOOLS/ElevenTTS.ts";
import { pronounce, pronunciationMap } from "../../../LIFEOS/TOOLS/Pronounce.ts";
import { BEAT_GAP_SECONDS, FPS, TARGET_LUFS, VOICE_TRUE_PEAK, argValue, ensureDir, hasFlag, loadScript, readJson, resolveRunDir, runPaths, sha256, writeJson, type Script, type Timeline, type TimelineBeat, type Word } from "./Lib.ts";
import { CROSS_VENDOR } from "../../../LIFEOS/TOOLS/models";

/** The speaking model; it is part of every chunk hash and the model name a voice reports when its profile names none. */
export const TTS_MODEL = CROSS_VENDOR.elevenVoice;

export interface Alignment { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] }
/** The voice profile shape. `voice_id` selects the ElevenLabs voice (elevenVoiceFor); `seed` rides here so the chunk hash covers it. There is no speed: v4 ignores it. */
export interface VoiceSettings { voice_id: string; model_id?: string; stability?: number; similarity_boost?: number; style?: number; use_speaker_boost?: boolean; seed?: number }
export interface SynthRequest { text: string; voice: VoiceSettings }
/** `alignment` is character-level, spread from ElevenLabs' word spans. */
export type Synthesizer = (req: SynthRequest) => Promise<{ audio: Buffer; alignment: Alignment }>;

// ---------- pronunciations ----------

// The one LifeOS pronunciation pass (LIFEOS/TOOLS/Pronounce.ts). Narration runs it itself, before
// hashing, because the spoken text is the alignment and cache key; elevenSpeakScript then tells ElevenTTS not to run it again.
/** The principal's rules with this run's pronunciations.json on top. */
export function loadPronunciations(runDir: string): Record<string, string> {
  return pronunciationMap(runPaths(runDir).pronunciations);
}

/** What the narrator says for this text: homographs, then the overrides. */
export const applyPronunciations = pronounce;

// ---------- alignment → words ----------

export function alignmentToWords(a: Alignment): Word[] {
  const words: Word[] = [];
  let cur = "";
  let start = 0;
  let end = 0;
  for (let i = 0; i < a.characters.length; i++) {
    const ch = a.characters[i];
    if (/\s/.test(ch)) {
      if (cur) words.push({ w: cur, s: start, e: end });
      cur = "";
      continue;
    }
    if (!cur) start = a.character_start_times_seconds[i];
    cur += ch;
    end = a.character_end_times_seconds[i];
  }
  if (cur) words.push({ w: cur, s: start, e: end });
  // The final character's end time absorbs the chunk's trailing silence; clamp the last word to a spoken length.
  const last = words[words.length - 1];
  if (last && last.e - last.s > 1.2) last.e = last.s + 0.6;
  return words;
}

// ---------- ElevenLabs: words matched to the script ----------

/** Character-level alignment from word spans: each word's span is spread evenly across its characters, a space spans the gap to the next word. */
export function wordsToAlignment(words: Word[]): Alignment {
  const a: Alignment = { characters: [], character_start_times_seconds: [], character_end_times_seconds: [] };
  words.forEach((w, i) => {
    if (i > 0) {
      a.characters.push(" ");
      a.character_start_times_seconds.push(words[i - 1].e);
      a.character_end_times_seconds.push(Math.max(words[i - 1].e, w.s));
    }
    const chars = Array.from(w.w);
    chars.forEach((c, k) => {
      a.characters.push(c);
      a.character_start_times_seconds.push(w.s + ((w.e - w.s) * k) / chars.length);
      a.character_end_times_seconds.push(w.s + ((w.e - w.s) * (k + 1)) / chars.length);
    });
  });
  return a;
}

/** The script's spoken tokens: whitespace tokens with [audio tags] and paired angle tags removed, punctuation kept on the token it touches. */
export function scriptTokens(text: string): string[] {
  return speechText(text).replace(/\[[^\]]*\]/g, " ").split(/\s+/).filter(Boolean);
}

export interface ScriptOptions {
  voice: ElevenVoice;
  model?: string;
  settings?: ElevenVoiceSettings;
  seed?: number;
  apiKey?: string;
  fetch?: typeof fetch;
}

/**
 * Speak text through ElevenLabs and return the audio with one timed word per script token. ElevenTTS splits text over
 * its request limit and offsets each piece's word times by the audio already produced, so the words sit on the
 * returned audio's timeline. Throws when the returned words do not spell the script, naming the token.
 */
export async function elevenSpeakScript(text: string, o: ScriptOptions): Promise<{ audio: Buffer; words: Word[]; durationSec: number }> {
  const tokens = scriptTokens(text);
  invariant(tokens.length > 0, "elevenSpeakScript needs text to speak");
  const r = await elevenSpeakWithTimestamps(text, { voice: o.voice, model: o.model, settings: o.settings, seed: o.seed, apiKey: o.apiKey, fetch: o.fetch, timeoutMs: 120_000 + 50 * text.length, pronunciations: false });
  const words: Word[] = r.words.map((w) => ({ w: w.text, s: w.start, e: w.end }));
  for (let i = 0; i < tokens.length; i++) {
    if (!words[i]) throw new Error(`ElevenLabs returned no timing for "${tokens[i]}" and the words after it`);
    if (words[i].w !== tokens[i]) throw new Error(`ElevenLabs word "${words[i].w}" does not match the script token "${tokens[i]}"`);
  }
  if (words.length > tokens.length) throw new Error(`ElevenLabs returned an extra word "${words[tokens.length].w}" after the script`);
  return { audio: Buffer.from(r.audio), words, durationSec: r.durationSec };
}

function optionalEnv(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  try { return envValue(key); } catch { return undefined; }
}

/**
 * The ElevenTTS voice for a profile's voice_id: the principal's clone when it is ELEVENLABS_PRINCIPAL_VOICE_ID, else
 * [da.voices.main] when it carries that id. A role name ("main", "principal") passes through. Any other id throws,
 * naming where to configure it.
 */
export function elevenVoiceFor(voiceId: string, voices: Record<string, LifeosVoiceSettings | undefined> = loadLifeosConfig().da.voices, principalId: string | undefined = optionalEnv("ELEVENLABS_PRINCIPAL_VOICE_ID")): ElevenVoice {
  if (voiceId === "main" || voiceId === "principal") return voiceId;
  if (principalId && voiceId === principalId) return "principal";
  if (voices.main?.voiceId === voiceId) return "main";
  throw new Error(`Narrate: voice "${voiceId}" is not an ElevenLabs voice narration knows. It is not the principal's voice or the [da.voices.main] voice_id in LIFEOS_CONFIG.toml; add it there.`);
}

/** The voice settings a profile carries, only the ones it sets. */
function settingsOf(v: VoiceSettings): ElevenVoiceSettings {
  return Object.fromEntries(Object.entries({ stability: v.stability, similarity_boost: v.similarity_boost, style: v.style, use_speaker_boost: v.use_speaker_boost }).filter(([, x]) => x !== undefined)) as ElevenVoiceSettings;
}

/** ElevenLabs as a Synthesizer: the profile's model, settings and seed go to the request as sent, and the hash covers them. */
export const elevenSynthesizer: Synthesizer = async (req) => {
  const voice = elevenVoiceFor(req.voice.voice_id);
  if (voice === "principal") process.env.ELEVENLABS_PRINCIPAL_VOICE_ID ??= envValue("ELEVENLABS_PRINCIPAL_VOICE_ID");
  const { audio, words } = await elevenSpeakScript(req.text, { voice, model: req.voice.model_id, settings: settingsOf(req.voice), seed: req.voice.seed, apiKey: process.env.ELEVENLABS_API_KEY ?? envValue("ELEVENLABS_API_KEY") });
  return { audio, alignment: wordsToAlignment(words) };
};

// ---------- cache planning ----------

export function voiceModel(voice: VoiceSettings): string { return voice.model_id ?? TTS_MODEL; }

/** The engine is in the hash: a chunk made by another engine is never reused. */
export function chunkHash(spoken: string, voice: VoiceSettings, model = voiceModel(voice)): string {
  return sha256(JSON.stringify({ spoken, voice, model, engine: `elevenlabs:${model}` })).slice(0, 12);
}

export interface ChunkPlan { id: string; spoken: string; hash: string; base: string; cached: boolean }

export function planChunks(script: Script, pron: Record<string, string>, voice: VoiceSettings, narrationDir: string, force = false): ChunkPlan[] {
  return script.beats.map((b) => {
    const spoken = applyPronunciations(b.tts ?? b.narration, pron);
    const hash = chunkHash(spoken, voice);
    const base = join(narrationDir, `${b.id}.${hash}`);
    const cached = !force && existsSync(`${base}.mp3`) && existsSync(`${base}.align.json`);
    return { id: b.id, spoken, hash, base, cached };
  });
}

/** Given measured chunk durations (seconds), lay beats out with the gap between them. */
export function buildTimeline(plans: { id: string; base: string; words: Word[]; duration: number }[], gap = BEAT_GAP_SECONDS): Timeline {
  let t = 0;
  const beats: TimelineBeat[] = [];
  for (const p of plans) {
    const start = t;
    const end = t + p.duration;
    beats.push({ id: p.id, start, end, chunk: `${p.base}.wav`, words: p.words.map((w) => ({ w: w.w, s: w.s + start, e: w.e + start })) });
    t = end + gap;
  }
  const total = beats.length ? beats[beats.length - 1].end + gap : 0;
  return { fps: FPS, gap, total, narration: "narration.wav", beats };
}

// ---------- live pieces ----------

export function envValue(key: string): string {
  const text = readFileSync(getEnvPath(), "utf8");
  const m = text.match(new RegExp(`^${key}=(.*)$`, "m"));
  const v = m?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
  invariant(v, `missing ${key} in the env file`);
  return v;
}

/**
 * Essay narration uses [da.voices.main] and its configured ElevenLabs settings.
 */
export function daVoice(voices: { main: LifeosVoiceSettings } & Record<string, LifeosVoiceSettings | undefined> = loadLifeosConfig().da.voices): VoiceSettings {
  const v = voices.main;
  invariant(v?.voiceId, "no DA voice configured ([da.voices.main] voice_id)");
  const set = Object.entries({ stability: v.stability, similarity_boost: v.similarityBoost, style: v.style, use_speaker_boost: v.useSpeakerBoost }).filter(([, x]) => x !== undefined);
  return { voice_id: v.voiceId, model_id: TTS_MODEL, ...Object.fromEntries(set) };
}

/**
 * What a chunk was spoken with, written beside it (`<chunk>.voice.json`) at the moment it is synthesized, so a later
 * check reads the voice as a recorded fact (Assay's video eval set, `voice-identity`), never re-derives it from
 * today's config. A chunk with no record predates the record and reads as unknown, never as a match.
 */
export interface VoiceRecord { engine: "elevenlabs"; model: string; voiceId: string; at: string }
export const VOICE_RECORD_SUFFIX = ".voice.json";

/** The record for a chunk spoken in `voice`: the ElevenLabs voice id and model sent. Null when the voice is not [da.voices.main]. */
export function voiceRecordFor(voice: VoiceSettings, voices: Record<string, LifeosVoiceSettings | undefined> = loadLifeosConfig().da.voices, at = new Date().toISOString()): VoiceRecord | null {
  const main = voices.main;
  if (!main?.voiceId || main.voiceId !== voice.voice_id) return null;
  return { engine: "elevenlabs", model: voiceModel(voice), voiceId: voice.voice_id, at };
}

/** The author's clone: [principal.voice] from LIFEOS_CONFIG.toml plus the voice id from env. One profile, every tool. */
export function principalVoice(profile = loadLifeosConfig().principal.voice, voiceId = envValue("ELEVENLABS_PRINCIPAL_VOICE_ID")): VoiceSettings {
  invariant(profile, "no principal voice profile: add [principal.voice] to LIFEOS_CONFIG.toml");
  invariant(voiceId, "no principal voice id (ELEVENLABS_PRINCIPAL_VOICE_ID)");
  return { voice_id: voiceId, model_id: profile.modelId, stability: profile.stability, similarity_boost: profile.similarityBoost, style: profile.style, use_speaker_boost: profile.useSpeakerBoost, seed: profile.seed };
}

/** Characters Ingest.ts packs into one take. ElevenTTS splits any take over its own request limit itself, so this only sizes Ingest's takes. */
export const REQUEST_CHAR_LIMIT = 5_000;

async function sh(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} failed (${code}): ${err.slice(-400)}`);
  return out;
}

export async function probeDuration(path: string): Promise<number> {
  const out = await sh(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]);
  const d = Number(out.trim());
  invariant(Number.isFinite(d) && d > 0, `ffprobe duration unreadable for ${path}`);
  return d;
}

/** Decode a chunk to 44.1 kHz stereo wav. */
export async function toWav(mp3: string, wav: string): Promise<void> {
  await sh(["ffmpeg", "-y", "-v", "error", "-i", mp3, "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", wav]);
}

export async function concatWithGaps(chunks: string[], gap: number, outWav: string, narrationDir: string): Promise<void> {
  const gapWav = join(narrationDir, `gap.${gap}.wav`);
  if (!existsSync(gapWav)) await sh(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", `anullsrc=r=44100:cl=stereo`, "-t", String(gap), "-c:a", "pcm_s16le", gapWav]);
  const list = join(narrationDir, "concat.txt");
  const lines: string[] = [];
  chunks.forEach((c, i) => { lines.push(`file '${c}'`); if (i < chunks.length - 1 || true) lines.push(`file '${gapWav}'`); });
  writeFileSync(list, lines.join("\n") + "\n");
  // Straight to the output: the chunks are decoded wavs and the gaps are silence. No loudness pass, gain or limiter.
  await sh(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c:a", "pcm_s16le", outWav]);
}

export async function narrate(runDir: string, opts: { force?: boolean; synthesizer?: Synthesizer; log?: (s: string) => void } = {}): Promise<Timeline> {
  const log = opts.log ?? ((s) => console.log(s));
  const synth = opts.synthesizer ?? elevenSynthesizer;
  const paths = runPaths(runDir);
  const script = loadScript(runDir);
  const voice = daVoice();
  const pron = loadPronunciations(runDir);
  ensureDir(paths.narration);
  const plans = planChunks(script, pron, voice, paths.narration, opts.force);
  let synthesized = 0;
  const retaken = new Set<string>();
  for (const p of plans) {
    if (p.cached) continue;
    // Drop stale chunks for this beat (older hashes).
    for (const f of readdirSync(paths.narration)) if (f.startsWith(`${p.id}.`) && !f.startsWith(`${p.id}.${p.hash}`)) rmSync(join(paths.narration, f));
    log(`🎙 ${p.id} (${p.spoken.split(/\s+/).length} words)`);
    const { audio, alignment } = await synth({ text: p.spoken, voice });
    writeFileSync(`${p.base}.mp3`, audio);
    writeJson(`${p.base}.align.json`, alignment);
    const record = voiceRecordFor(voice);
    invariant(record, `${p.id}: the narration voice ${voice.voice_id} is not [da.voices.main]; no voice record can be written`);
    invariant(record.voiceId.length > 0 && record.model.length > 0, `${p.id}: malformed voice record`);
    writeJson(`${p.base}${VOICE_RECORD_SUFFIX}`, record);
    retaken.add(p.id);
    synthesized++;
  }
  const laid: { id: string; base: string; wav: string; words: Word[]; duration: number }[] = [];
  for (const p of plans) {
    const wav = `${p.base}.wav`;
    // A fresh take re-decodes the wav: the hash keys text and voice only, so a forced re-take of the same text would
    // otherwise leave the old audio beside the new word timings.
    if (retaken.has(p.id) || !existsSync(wav)) await toWav(`${p.base}.mp3`, wav);
    const duration = await probeDuration(wav);
    const words = alignmentToWords(readJson<Alignment>(`${p.base}.align.json`));
    invariant(!words.length || words[words.length - 1].e <= duration + 0.25, `${p.id}: last word ends ${words[words.length - 1].e.toFixed(2)}s past the ${duration.toFixed(2)}s chunk`);
    laid.push({ id: p.id, base: p.base, wav, words, duration });
  }
  const timeline = buildTimeline(laid.map((l) => ({ id: l.id, base: l.wav.replace(/\.wav$/, ""), words: l.words, duration: l.duration })));
  const raw = join(paths.narration, "narration.raw.wav");
  await concatWithGaps(laid.map((l) => l.wav), timeline.gap, raw, paths.narration);
  await lockNarrationLoudness(raw, paths.narrationWav);
  const total = await probeDuration(paths.narrationWav);
  invariant(Math.abs(total - timeline.total) < 0.05, `concatenated narration ${total}s does not match timeline ${timeline.total}s`);
  writeJson(paths.timeline, timeline);
  log(`✓ ${plans.length} beats (${synthesized} synthesized, ${plans.length - synthesized} cached) · ${timeline.total.toFixed(1)}s`);
  return timeline;
}

/**
 * Essay narration ships at the essay delivery level (Lib TARGET_LUFS, −16 LUFS, −1 dBTP ceiling): AudioEditor LoudnessLock's
 * two-pass lock. It measures again and exits successfully only within tolerance.
 * Voice mode applies the same normalization in Clean.
 */
export async function lockNarrationLoudness(input: string, output: string): Promise<void> {
  invariant(existsSync(input) && input !== output && output.endsWith(".wav"), "the loudness lock needs an existing input and a distinct .wav output");
  const tool = join(import.meta.dir, "../../AudioEditor/Tools/LoudnessLock.ts");
  const proc = Bun.spawn(["bun", tool, input, "--out", output, "--target", String(TARGET_LUFS), "--tp", String(VOICE_TRUE_PEAK)], { stdout: "inherit", stderr: "inherit" });
  invariant(await proc.exited === 0, `narration loudness lock to ${TARGET_LUFS} LUFS failed`);
}

export async function verifyNarration(runDir: string): Promise<{ ok: boolean; problems: string[] }> {
  const paths = runPaths(runDir);
  const problems: string[] = [];
  if (!existsSync(paths.timeline)) return { ok: false, problems: ["timeline.json missing"] };
  const tl = readJson<Timeline>(paths.timeline);
  let t = 0;
  for (const b of tl.beats) {
    if (!existsSync(b.chunk)) { problems.push(`${b.id}: chunk missing`); continue; }
    const d = await probeDuration(b.chunk);
    if (Math.abs(b.start - t) > 0.02) problems.push(`${b.id}: start ${b.start} ≠ measured ${t.toFixed(3)}`);
    if (Math.abs(b.end - b.start - d) > 0.02) problems.push(`${b.id}: length ${(b.end - b.start).toFixed(3)} ≠ chunk ${d.toFixed(3)}`);
    if (!b.words.length) problems.push(`${b.id}: no word timings`);
    t = b.start + d + tl.gap;
  }
  const total = await probeDuration(paths.narrationWav);
  if (Math.abs(total - tl.total) > 0.05) problems.push(`narration.wav ${total.toFixed(2)}s ≠ timeline ${tl.total.toFixed(2)}s`);
  return { ok: problems.length === 0, problems };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const run = argValue(argv, "--run");
  if (!run) { console.error("usage: Narrate.ts --run <slug|dir> [--force] [--verify]"); process.exit(2); }
  const dir = resolveRunDir(run);
  if (hasFlag(argv, "--verify")) {
    const r = await verifyNarration(dir);
    for (const p of r.problems) console.log(`✗ ${p}`);
    console.log(r.ok ? "✓ narration verified" : "✗ narration failed");
    process.exit(r.ok ? 0 : 1);
  }
  await narrate(dir, { force: hasFlag(argv, "--force") });
}
