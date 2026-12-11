#!/usr/bin/env bun
/**
 * Narrate.ts — per-beat narration in the story's voice, with word timings.
 *
 *   bun Narrate.ts --run <slug|dir> [--force] [--verify] [--voice <id|role>]
 *
 * Every beat is synthesized through ElevenLabs (eleven_v4) with timestamps (ElevenTTS.ts), cached by content hash,
 * decoded to wav, laid out with a fixed gap between beats and a longer one at scene breaks, concatenated, and written as
 * Narration/narration.wav plus Narration/timeline.json with offsets measured from the real chunk durations. The audio
 * is never processed: no loudness pass, gain, limiter or tempo stretch (ElevenLabs voice ISA ISC-15). Narration reads
 * only Beats.json and run.json, so it can start right after Intake; `Narration/.narrate.lock` makes a second narrator
 * on the same run wait for the first.
 *
 * Voice: `--voice`, else the story's `audio_voice` frontmatter (run.json), else the DA's main voice. The value is
 * an ElevenLabs role name (main, presenter, principal), `eleven:<voice id>`, or a voice id that elevenVoiceFor() maps
 * (the voice_id of any [da.voices.*] profile in LIFEOS_CONFIG.toml, the principal's ELEVENLABS_PRINCIPAL_VOICE_ID, or any
 * other 20-character ElevenLabs voice id). Key: ELEVENLABS_API_KEY. Square-bracket audio tags in a beat ([sighs]) are
 * performed by v4 and are left out of the returned words; paired angle tags (<emphasis>) are dropped before sending.
 * Pace: v4 ignores a speed setting, so none is sent and nothing stretches the audio; a voice's configured pace
 * direction ([da.voices.*] and [principal.voice] `pace`) is performed by v4 through ElevenTTS.
 * Length: ElevenTTS splits a request over its limit at sentence ends, and the word times continue across the pieces.
 * Timings: ElevenLabs returns character alignment; ElevenTTS groups it into the beat's own whitespace tokens
 * (punctuation kept), and the cached `.align.json` spreads each word's span across its characters.
 */
import "../../../LIFEOS/TOOLS/LoadSecrets.ts"; // keys from .env, not the shell (injection-defense ISC-7; StoryFilm ISC-32)
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadLifeosConfig, type LifeosVoiceSettings } from "../../../LIFEOS/TOOLS/LifeosConfig.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { elevenSpeakWithTimestamps, speechText, type ElevenVoice } from "../../../LIFEOS/TOOLS/ElevenTTS.ts";
import { pronounce, pronunciationMap } from "../../../LIFEOS/TOOLS/Pronounce.ts";
import { BEAT_GAP_SECONDS, END_SECONDS, FPS, SCENE_GAP_SECONDS, TITLE_SECONDS, argValue, ensureDir, hasFlag, loadBeats, loadRun, probeDuration, readJson, resolveRunDir, runPaths, sh, sha256, withFileLock, writeJson, type Beats, type Timeline, type TimelineBeat, type Word } from "./Lib.ts";
import { envValue } from "./Paint.ts";
import { CROSS_VENDOR } from "../../../LIFEOS/TOOLS/models";

export const TTS_MODEL = CROSS_VENDOR.elevenVoice;
export interface Alignment { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] }
/** `voice_id` selects the ElevenLabs voice (elevenVoiceFor). */
export interface Voice { voice_id: string }
export type Synthesizer = (req: { text: string; previous_text?: string; next_text?: string; voice: Voice }) => Promise<{ audio: Buffer; alignment: Alignment }>;

/** The voice a read is made with. No speed is sent and nothing stretches the audio; a configured pace direction is performed by v4 through ElevenTTS. */
export function storyVoice(voiceId: string): Voice {
  return { voice_id: voiceId };
}

export function resolveVoiceId(runVoice: string | undefined, flag: string | undefined): string {
  if (flag) return flag;
  if (runVoice) return runVoice;
  const v = loadLifeosConfig().da.voices.main;
  invariant(v?.voiceId, "no voice: the story has no audio_voice and no DA main voice is configured");
  return v.voiceId;
}

function optionalEnv(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  try { return envValue(key); } catch { return undefined; }
}

/**
 * The ElevenLabs voice for a story's voice value: a role name, `eleven:<voice id>`, the principal's clone when it is
 * ELEVENLABS_PRINCIPAL_VOICE_ID, [da.voices.main] (returned as the "main" role), any other [da.voices.*] profile that
 * carries that id (with its voice settings), or any other 20-character ElevenLabs voice id used directly. A legacy
 * "presenter" value is the DA's voice too. Anything else throws, naming where to configure it.
 */
export function elevenVoiceFor(voiceId: string, voices: Record<string, LifeosVoiceSettings | undefined> = loadLifeosConfig().da.voices, principalId: string | undefined = optionalEnv("ELEVENLABS_PRINCIPAL_VOICE_ID")): ElevenVoice {
  if (voiceId === "main" || voiceId === "presenter") return "main";
  if (voiceId === "principal") return voiceId;
  if (voiceId.startsWith("eleven:") && voiceId.length > 7) return { voiceId: voiceId.slice(7) };
  if (principalId && voiceId === principalId) return "principal";
  if (voices.main?.voiceId === voiceId) return "main";
  for (const [name, v] of Object.entries(voices)) {
    if (name !== "main" && v?.voiceId === voiceId) {
      const settings = Object.fromEntries(Object.entries({ stability: v.stability, similarity_boost: v.similarityBoost, style: v.style, use_speaker_boost: v.useSpeakerBoost }).filter(([, x]) => x !== undefined));
      return Object.keys(settings).length ? { voiceId, settings } : { voiceId };
    }
  }
  if (/^[A-Za-z0-9]{20}$/.test(voiceId)) return { voiceId };
  throw new Error(`Narrate: voice "${voiceId}" is not an ElevenLabs voice. Use main, principal or eleven:<voice id>, or add its voice_id to a [da.voices.*] profile in LIFEOS_CONFIG.toml.`);
}

// ---------- ElevenLabs: words matched to the script ----------

/** The beat's spoken tokens: whitespace tokens with [audio tags] and paired angle tags removed, punctuation kept on the token it touches. */
export function scriptTokens(text: string): string[] {
  return speechText(text).replace(/\[[^\]]*\]/g, " ").split(/\s+/).filter(Boolean);
}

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

export interface ScriptOptions { voice: ElevenVoice; model?: string; apiKey?: string; fetch?: typeof fetch }

/**
 * Speak text through ElevenLabs and return the audio with one timed word per script token. ElevenTTS splits text over
 * its request limit and offsets each piece's word times by the audio already produced, so the words sit on the
 * returned audio's timeline. Throws when the returned words do not spell the script, naming the token.
 */
export async function elevenSpeakScript(text: string, o: ScriptOptions): Promise<{ audio: Buffer; words: Word[]; durationSec: number }> {
  const tokens = scriptTokens(text);
  invariant(tokens.length > 0, "elevenSpeakScript needs text to speak");
  const r = await elevenSpeakWithTimestamps(text, { voice: o.voice, model: o.model, apiKey: o.apiKey, fetch: o.fetch, timeoutMs: 120_000 + 50 * text.length, pronunciations: false });
  const words: Word[] = r.words.map((w) => ({ w: w.text, s: w.start, e: w.end }));
  for (let i = 0; i < tokens.length; i++) {
    if (!words[i]) throw new Error(`ElevenLabs returned no timing for "${tokens[i]}" and the words after it`);
    if (words[i].w !== tokens[i]) throw new Error(`ElevenLabs word "${words[i].w}" does not match the token "${tokens[i]}"`);
  }
  if (words.length > tokens.length) throw new Error(`ElevenLabs returned an extra word "${words[tokens.length].w}" after the script`);
  return { audio: Buffer.from(r.audio), words, durationSec: r.durationSec };
}

// The one LifeOS pronunciation pass (LIFEOS/TOOLS/Pronounce.ts). Narration runs it itself, before hashing, because the
// spoken text is the alignment and cache key; elevenSpeakScript then tells ElevenTTS not to run it again.
/** The principal's rules with this run's pronunciations file on top. */
export function loadPronunciations(dir: string): Record<string, string> {
  return pronunciationMap(runPaths(dir).pronunciations);
}
/** What the narrator says for this text: homographs, then the overrides. */
export const applyPronunciations = pronounce;

export function alignmentToWords(a: Alignment): Word[] {
  const words: Word[] = [];
  let cur = "", start = 0, end = 0;
  for (let i = 0; i < a.characters.length; i++) {
    const ch = a.characters[i];
    if (/\s/.test(ch)) { if (cur) words.push({ w: cur, s: start, e: end }); cur = ""; continue; }
    if (!cur) start = a.character_start_times_seconds[i];
    cur += ch;
    end = a.character_end_times_seconds[i];
  }
  if (cur) words.push({ w: cur, s: start, e: end });
  const last = words[words.length - 1];
  if (last && last.e - last.s > 1.2) last.e = last.s + 0.6; // the last character absorbs trailing silence
  return words;
}

/** The engine is in the hash: a chunk made by another engine is never reused. */
export function chunkHash(spoken: string, voice: Voice): string { return sha256(JSON.stringify({ spoken, voice, engine: `elevenlabs:${TTS_MODEL}` })).slice(0, 12); }

export interface Laid { id: string; scene: number; wav: string; words: Word[]; duration: number }
/** Beats laid out in time: title lead, gap between beats, a longer gap where the scene changes, an end tail. */
export function buildTimeline(laid: Laid[], opts: { gap?: number; sceneGap?: number; lead?: number; tail?: number } = {}): Timeline {
  const gap = opts.gap ?? BEAT_GAP_SECONDS, sceneGap = opts.sceneGap ?? SCENE_GAP_SECONDS, lead = opts.lead ?? TITLE_SECONDS, tail = opts.tail ?? END_SECONDS;
  let t = lead;
  const beats: TimelineBeat[] = [];
  laid.forEach((p, i) => {
    if (i > 0) t += laid[i - 1].scene !== p.scene ? sceneGap : gap;
    beats.push({ id: p.id, scene: p.scene, start: t, end: t + p.duration, chunk: p.wav, words: p.words.map((w) => ({ w: w.w, s: w.s + t, e: w.e + t })) });
    t += p.duration;
  });
  return { fps: FPS, gap, sceneGap, lead, tail, total: t + tail, narration: "narration.wav", beats };
}

/** ElevenLabs as a Synthesizer. Neighbour text is ignored: the beats are separate takes. */
export const elevenSynthesizer: Synthesizer = async (req) => {
  const voice = elevenVoiceFor(req.voice.voice_id);
  if (voice === "principal") process.env.ELEVENLABS_PRINCIPAL_VOICE_ID ??= envValue("ELEVENLABS_PRINCIPAL_VOICE_ID");
  const { audio, words } = await elevenSpeakScript(req.text, { voice, apiKey: process.env.ELEVENLABS_API_KEY ?? envValue("ELEVENLABS_API_KEY") });
  return { audio, alignment: wordsToAlignment(words) };
};

async function silence(path: string, seconds: number): Promise<void> {
  if (!existsSync(path)) await sh(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", String(seconds), "-c:a", "pcm_s16le", path]);
}

/** Concatenate chunks with the timeline's silences into one wav. Nothing else touches the audio: no loudness pass, gain or limiter. */
async function assemble(tl: Timeline, narrationDir: string, outWav: string): Promise<void> {
  const sil = async (s: number) => { const p = join(narrationDir, `silence.${s}.wav`); await silence(p, s); return p; };
  const lines: string[] = [`file '${await sil(tl.lead)}'`];
  for (let i = 0; i < tl.beats.length; i++) {
    if (i > 0) lines.push(`file '${await sil(tl.beats[i - 1].scene !== tl.beats[i].scene ? tl.sceneGap : tl.gap)}'`);
    lines.push(`file '${tl.beats[i].chunk}'`);
  }
  lines.push(`file '${await sil(tl.tail)}'`);
  const list = join(narrationDir, "concat.txt");
  writeFileSync(list, lines.join("\n") + "\n");
  await sh(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c:a", "pcm_s16le", outWav]);
}

export type NarrateOptions = { force?: boolean; voice?: string; synthesizer?: Synthesizer; log?: (s: string) => void };

/** The lock every reader and writer of a run's Narration/ holds. */
function narrationLock(dir: string): string { return join(runPaths(dir).narration, ".narrate.lock"); }

/**
 * Narrates the run under `Narration/.narrate.lock`. Full starts narration right after Intake, while the storyboard is
 * still being written, and Run.ts's narrate leg can start before that early pass finishes; the second narrator waits
 * for the first, so no file is written by both. Without `--force` the second then finds the first's chunks cached and
 * synthesizes only beats that are missing (none, when the first finished); with `--force` it re-takes every beat.
 */
export async function narrate(dir: string, opts: NarrateOptions = {}): Promise<Timeline> {
  ensureDir(runPaths(dir).narration);
  return withFileLock(narrationLock(dir), () => narrateHoldingLock(dir, opts), { log: opts.log });
}

/**
 * Run.ts's narrate leg: narrates, then verifies the result, in one hold of the lock, so no second narrator can rewrite
 * a chunk or narration.wav while it is being checked. Fails loud when verification fails.
 */
export async function narrateAndVerify(dir: string, opts: NarrateOptions = {}): Promise<Timeline> {
  const log = opts.log ?? ((s) => console.log(s));
  ensureDir(runPaths(dir).narration);
  return withFileLock(narrationLock(dir), async () => {
    const tl = await narrateHoldingLock(dir, opts);
    const r = await verifyHoldingLock(dir);
    invariant(r.ok, `narration failed: ${r.problems.join("; ")}`);
    log("✓ narration verified");
    return tl;
  }, { log: opts.log });
}

async function narrateHoldingLock(dir: string, opts: NarrateOptions): Promise<Timeline> {
  const log = opts.log ?? ((s) => console.log(s));
  const synth = opts.synthesizer ?? elevenSynthesizer;
  const paths = runPaths(dir);
  const beats: Beats = loadBeats(dir);
  const voice = storyVoice(resolveVoiceId(loadRun(dir).voice, opts.voice));
  const pron = loadPronunciations(dir);
  ensureDir(paths.narration);
  const spoken = beats.beats.map((b) => applyPronunciations(b.text, pron));
  let synthesized = 0;
  const laid: Laid[] = [];
  for (let i = 0; i < beats.beats.length; i++) {
    const b = beats.beats[i];
    const hash = chunkHash(spoken[i], voice);
    const base = join(paths.narration, `${b.id}.${hash}`);
    const wav = `${base}.wav`;
    const fresh = Boolean(opts.force) || !existsSync(`${base}.mp3`) || !existsSync(`${base}.align.json`);
    if (fresh) {
      for (const f of readdirSync(paths.narration)) if (f.startsWith(`${b.id}.`) && !f.startsWith(`${b.id}.${hash}`)) rmSync(join(paths.narration, f));
      log(`🎙 ${b.id} (${spoken[i].split(/\s+/).length} words)`);
      const { audio, alignment } = await synth({ text: spoken[i], previous_text: spoken[i - 1], next_text: spoken[i + 1], voice });
      writeFileSync(`${base}.mp3`, audio);
      writeJson(`${base}.align.json`, alignment);
      synthesized++;
    }
    // A fresh take (forced or new) re-decodes the WAV: the hash keys only text and voice, so a forced re-take with the
    // same text would otherwise keep the old audio beside the new word timings.
    if (fresh || !existsSync(wav)) await sh(["ffmpeg", "-y", "-v", "error", "-i", `${base}.mp3`, "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", wav]);
    const duration = await probeDuration(wav);
    const words = alignmentToWords(readJson<Alignment>(`${base}.align.json`));
    invariant(!words.length || words[words.length - 1].e <= duration + 0.25, `${b.id}: last word ends past the chunk`);
    laid.push({ id: b.id, scene: b.scene, wav, words, duration });
  }
  const tl = buildTimeline(laid);
  await assemble(tl, paths.narration, paths.narrationWav);
  const total = await probeDuration(paths.narrationWav);
  invariant(Math.abs(total - tl.total) < 0.08, `narration.wav ${total.toFixed(2)}s ≠ timeline ${tl.total.toFixed(2)}s`);
  writeJson(paths.timeline, tl);
  log(`✓ ${laid.length} beats (${synthesized} synthesized, ${laid.length - synthesized} cached) · ${tl.total.toFixed(1)}s · voice ${voice.voice_id} · ${TTS_MODEL}`);
  return tl;
}

/** Verifies the run's narration under the lock, waiting first for any narrator still writing it. */
export async function verifyNarration(dir: string, opts: { pollMs?: number; log?: (s: string) => void } = {}): Promise<{ ok: boolean; problems: string[] }> {
  if (!existsSync(runPaths(dir).narration)) return { ok: false, problems: ["timeline.json missing"] };
  return withFileLock(narrationLock(dir), () => verifyHoldingLock(dir), opts);
}

async function verifyHoldingLock(dir: string): Promise<{ ok: boolean; problems: string[] }> {
  const paths = runPaths(dir);
  const problems: string[] = [];
  if (!existsSync(paths.timeline)) return { ok: false, problems: ["timeline.json missing"] };
  const tl = readJson<Timeline>(paths.timeline);
  let t = tl.lead;
  for (let i = 0; i < tl.beats.length; i++) {
    const b = tl.beats[i];
    if (i > 0) t += tl.beats[i - 1].scene !== b.scene ? tl.sceneGap : tl.gap;
    if (!existsSync(b.chunk)) { problems.push(`${b.id}: chunk missing`); continue; }
    const d = await probeDuration(b.chunk);
    if (Math.abs(b.start - t) > 0.02) problems.push(`${b.id}: start ${b.start.toFixed(3)} ≠ ${t.toFixed(3)}`);
    if (Math.abs(b.end - b.start - d) > 0.02) problems.push(`${b.id}: length ${(b.end - b.start).toFixed(3)} ≠ chunk ${d.toFixed(3)}`);
    if (!b.words.length) problems.push(`${b.id}: no word timings`);
    t += d;
  }
  const total = await probeDuration(paths.narrationWav);
  if (Math.abs(total - tl.total) > 0.08) problems.push(`narration.wav ${total.toFixed(2)}s ≠ timeline ${tl.total.toFixed(2)}s`);
  return { ok: !problems.length, problems };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const run = argValue(argv, "--run");
  if (!run) { console.error("usage: Narrate.ts --run <slug|dir> [--force] [--verify] [--voice <id|role>]"); process.exit(2); }
  if (argv.includes("--model")) { console.error("--model is not a flag: narration runs on CROSS_VENDOR.elevenVoice and takes no model flag"); process.exit(2); }
  const dir = resolveRunDir(run);
  if (hasFlag(argv, "--verify")) { const r = await verifyNarration(dir); for (const p of r.problems) console.log(`✗ ${p}`); console.log(r.ok ? "✓ narration verified" : "✗ narration failed"); process.exit(r.ok ? 0 : 1); }
  await narrate(dir, { force: hasFlag(argv, "--force"), voice: argValue(argv, "--voice") });
}
