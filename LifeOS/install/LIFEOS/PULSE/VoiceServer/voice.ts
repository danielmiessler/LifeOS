/**
 * LifeOS Pulse — Voice Module
 *
 * ElevenLabs TTS, macOS notifications, pronunciation preprocessing.
 * Absorbed from VoiceServer/server.ts into a Pulse-embeddable module.
 *
 * Config resolution (2-tier):
 *   1. Caller sends voice_id → look up in the loaded voice table
 *   2. Neither → the `main` voice as default
 *
 * The voice table is LIFEOS_CONFIG.toml [da.voices.main] (canonical, the file
 * hooks/lib/identity.ts reads) overlaid on the legacy settings.json
 * daidentity.voices block — see loadVoiceConfig() (public issue #2052).
 *
 * Backend: ElevenLabs v4 Turbo, the only engine. A voice speaks through its ElevenLabs voice_id and voice settings with the square-bracket audio tags
 * the assistant wrote in the closer (LIFEOS/TOOLS/ElevenTTS.ts). The audio plays exactly as rendered: no mastering, tempo
 * stretch or gain, and playback volume is capped at 1.0 because ElevenLabs audio already peaks near full scale
 * (ElevenLabs voice ISA ISC-15). If ElevenLabs fails, or the voice is not configured, the line stays silent and the
 * error is reported; no other voice ever plays.
 *
 * Does NOT create its own HTTP server. Exports handleVoiceRequest() for the
 * parent pulse.ts to call on matching routes.
 */

import "../../TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { spawn } from "child_process"
import { dirname, join } from "path"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs"
import { log } from "../lib"
import { parseTerminal, showTerminalBanner, type TerminalTarget } from "./terminal-banner.ts"
import { callerRefusedResponse, moduleCallerRefusal, pulsePort } from "../lib/module-caller.ts"
import { loadTailnetAccess } from "../lib/tailnet-identity.ts"
import { principalPronunciations } from "../../TOOLS/Pronounce"
import { homedir } from "node:os";
import { invariant } from "../../TOOLS/Invariant"
import { claudeDirFor, lifeosDirFor } from "../../TOOLS/Paths"
import { loadLifeosConfig } from "../../TOOLS/LifeosConfig"
import { record as recordInterruption } from "../../TOOLS/Interruptions"
import { stripVoiceTags } from "../../TOOLS/VoiceTags"
import { isMuted as voiceMuted } from "../../TOOLS/VoiceMode"
import { phoneCallActive, phoneCallFlagPath } from "../../RELAY/bridge/call-active"
import { elevenSpeak, type ElevenVoiceSettings } from "../../TOOLS/ElevenTTS"
import { CROSS_VENDOR } from "../../TOOLS/models"

// $HOME first, like hooks/lib/identity.ts and Doctor.ts: Bun's os.homedir()
// reads the passwd entry and ignores $HOME, which made the module untestable
// against a scratch home (voice.test.ts, 2026-09-03). Same value on every real
// install, where launchd and the shell both set HOME.
const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()

// ── Public Config Interface ──

export interface VoiceConfig {
  enabled: boolean
  elevenlabs_api_key?: string
  default_voice_id?: string
  pronunciations_path?: string
}

// ── Internal Types ──

interface VoiceEntry {
  voiceId: string
  voiceName?: string
  volume: number
  /** ElevenLabs voice_settings for this voice; unset fields take the API defaults. */
  settings?: ElevenVoiceSettings
  /** A pace direction ElevenTTS merges into every line's opening tag (v4 ignores a speed setting). */
  pace?: string
}

interface LoadedVoiceConfig {
  defaultVoiceId: string
  voices: Record<string, VoiceEntry>
  voicesByVoiceId: Record<string, VoiceEntry>
  desktopNotifications: boolean
}


// ── Module State ──

let moduleConfig: VoiceConfig = { enabled: false }
let voiceConfig: LoadedVoiceConfig = { defaultVoiceId: "", voices: {}, voicesByVoiceId: {}, desktopNotifications: true }
let defaultVoiceId = ""
let initialized = false

// ── Constants ──

const FALLBACK_VOLUME = 1.0

// Hard ceiling on a single playback; a player past this is hung, not slow.
const PLAYBACK_TIMEOUT_MS = 90_000

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "http://localhost",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
}

// ── Mute State ──
//
// Voice mute for recordings and calls on THIS machine: audio is skipped on its speakers, desktop
// notifications still show. It does not silence a remote VoiceReceiver sink: when the principal is
// attached from another machine that runs a receiver, the voice follows them there (remote playback,
// pinned by voicemode.test.ts). File-backed so a Pulse restart mid-recording
// can't un-mute; live-read per call so toggles apply instantly. Toggled by
// the menu row, or any hotkey tool that calls /voice/mute.

const MUTE_STATE_PATH = join(lifeosDirFor(process.env, HOME), "MEMORY", "STATE", "voice-mute.json")

/** Read through VoiceMode.ts, the reader the statusline's speech chip uses. */
const isMuted = (): boolean => voiceMuted(MUTE_STATE_PATH)

function setMuted(muted: boolean, source: string): void {
  // A non-boolean here would fail open — voice keeps playing during a recording.
  invariant(typeof muted === "boolean", `voice mute state must be boolean, got ${typeof muted}`)
  mkdirSync(dirname(MUTE_STATE_PATH), { recursive: true })
  writeFileSync(MUTE_STATE_PATH, JSON.stringify({ muted, since: new Date().toISOString(), source }, null, 2))
  log("info", `Voice: ${muted ? "MUTED" : "unmuted"}`, { source })
}

// ── Phone-Call Hold ──
//
// While the assistant is on a live phone call, this machine speaks nothing: not a closer, not the mute toggle's confirmation,
// not through an attached receiver. A desktop closer reaches the phone mic and is transcribed as the principal, and after the
// passphrase that carries their authority (Relay F44). The
// bridge writes the flag from the Worker's call facts; a flag 45 minutes old is ignored, so a missed end never mutes
// for good. The banner is silent (ISC-6.1), so it cannot reach the mic and keeps following only the user mute.

const PHONE_CALL_FLAG_PATH = phoneCallFlagPath(HOME)

/** The live call's id when the voice must hold, else null. */
function phoneCallHold(): string | null {
  return phoneCallActive(PHONE_CALL_FLAG_PATH)?.call ?? null
}

// ── Rate Limiting ──

const requestCounts = new Map<string, { count: number; resetTime: number }>()
const RATE_LIMIT = 10
const RATE_WINDOW = 60_000

function checkRateLimit(ip: string): boolean {
  const now = Date.now()
  const record = requestCounts.get(ip)

  if (!record || now > record.resetTime) {
    requestCounts.set(ip, { count: 1, resetTime: now + RATE_WINDOW })
    return true
  }

  if (record.count >= RATE_LIMIT) return false

  record.count++
  return true
}

// ── Pronunciation ──
// One pass for every LifeOS voice (LIFEOS/TOOLS/Pronounce.ts over PronounceCore.ts): homographs, then
// PRONUNCIATIONS.json, re-read when the file changes. elevenSpeak runs it on the request; this module only names the
// file (a PULSE.toml `pronunciations_path` override, else the principal's).
let pronPath = ""
const pronunciations = (): Record<string, string> => principalPronunciations(pronPath || undefined)

// ── Voice Config from settings.json ──

function loadVoiceConfigFromSettings(): LoadedVoiceConfig {
  const settingsPath = join(claudeDirFor(process.env, HOME), "settings.json")

  try {
    if (!existsSync(settingsPath)) {
      log("warn", "Voice: settings.json not found — using fallback voice defaults")
      return { defaultVoiceId: "", voices: {}, voicesByVoiceId: {}, desktopNotifications: true }
    }

    const content = readFileSync(settingsPath, "utf-8")
    const settings = JSON.parse(content)
    const daidentity = settings.daidentity || {}
    const voicesSection = daidentity.voices || {}
    const desktopNotifications = settings.notifications?.desktop?.enabled !== false

    const voices: Record<string, VoiceEntry> = {}
    const voicesByVoiceId: Record<string, VoiceEntry> = {}

    for (const [name, config] of Object.entries(voicesSection)) {
      const entry = config as Record<string, unknown>
      const vid = (entry.voiceId || entry.VOICE_ID || entry.voice_id) as string | undefined
      if (vid) {
        const voiceEntry: VoiceEntry = {
          voiceId: vid,
          voiceName: (entry.voiceName || entry.VOICE_NAME || entry.voice_name) as string | undefined,
          volume: (entry.volume ?? entry.VOLUME ?? 1.0) as number,
          settings: elevenSettings({
            stability: entry.stability as number | undefined,
            similarityBoost: (entry.similarityBoost ?? entry.similarity_boost) as number | undefined,
            style: entry.style as number | undefined,
            useSpeakerBoost: (entry.useSpeakerBoost ?? entry.use_speaker_boost) as boolean | undefined,
          }),
          pace: (entry.pace as string | undefined) || undefined,
        }
        voices[name.toLowerCase()] = voiceEntry
        voicesByVoiceId[vid] = voiceEntry
      }
    }

    const resolvedDefaultVoiceId = voices.main?.voiceId || (daidentity.mainDAVoiceID as string) || ""

    log("info", `Voice: loaded ${Object.keys(voices).length} voice config(s) from settings.json`, {
      voices: Object.keys(voices),
    })

    return { defaultVoiceId: resolvedDefaultVoiceId, voices, voicesByVoiceId, desktopNotifications }
  } catch (error) {
    log("error", "Voice: failed to load settings.json voice config", { error: String(error) })
    return { defaultVoiceId: "", voices: {}, voicesByVoiceId: {}, desktopNotifications: true }
  }
}

// ── Voice Config: LIFEOS_CONFIG.toml is canonical, settings.json is legacy ──
//
// The public installer never writes daidentity.voices into settings.json; the
// voice a fresh install picked lives in LIFEOS_CONFIG.toml [da.voices.main],
// the same file hooks/lib/identity.ts reads. This module read only settings.json,
// so hook lines spoke the TOML voice while every /notify curl spoke the
// hard-coded premade fallback — two voices on one install. The typed loader
// exposes `main` only; other named entries still come from settings.json.
// public issue #2052, @lgertel

/** A voice's ElevenLabs voice_settings, snake_case as the API takes them, with unset fields left out. */
function elevenSettings(v: { stability?: number; similarityBoost?: number; style?: number; useSpeakerBoost?: boolean }): ElevenVoiceSettings | undefined {
  const out: ElevenVoiceSettings = {}
  if (v.stability !== undefined) out.stability = v.stability
  if (v.similarityBoost !== undefined) out.similarity_boost = v.similarityBoost
  if (v.style !== undefined) out.style = v.style
  if (v.useSpeakerBoost !== undefined) out.use_speaker_boost = v.useSpeakerBoost
  return Object.keys(out).length ? out : undefined
}

function tomlVoiceEntry(v: { voiceId: string; voiceName?: string; volume?: number; stability?: number; similarityBoost?: number; style?: number; useSpeakerBoost?: boolean; pace?: string }): VoiceEntry {
  return { voiceId: v.voiceId, voiceName: v.voiceName, volume: v.volume ?? FALLBACK_VOLUME, settings: elevenSettings(v), pace: v.pace || undefined }
}

function tomlMainVoice(): VoiceEntry | null {
  try {
    const v = loadLifeosConfig().da.voices.main
    return v?.voiceId ? tomlVoiceEntry(v) : null
  } catch {
    return null // no TOML yet, or it fails validation — the legacy settings.json table stands
  }
}

function loadVoiceConfig(): LoadedVoiceConfig {
  const cfg = loadVoiceConfigFromSettings()
  const main = tomlMainVoice()
  if (!main) return cfg
  cfg.voices.main = main
  cfg.voicesByVoiceId[main.voiceId] = main
  cfg.defaultVoiceId = main.voiceId
  log("info", "Voice: main voice from LIFEOS_CONFIG.toml", { voiceName: main.voiceName ?? null })
  // Every other TOML voice speaks on ElevenLabs too, keyed by its voice_id so callers that pass that id keep working.
  try {
    for (const [role, v] of Object.entries(loadLifeosConfig().da.voices)) {
      if (role === "main" || !v?.voiceId || v.voiceId === main.voiceId) continue
      cfg.voicesByVoiceId[v.voiceId] = tomlVoiceEntry(v)
    }
  } catch { /* TOML unreadable — main above already loaded or the legacy table stands */ }
  return cfg
}

// ── Input Sanitization ──

// v4 audio tags are square-bracket tags and survive sanitizing. v4 has no paired per-word tags, so no angle bracket
// survives: a whole <word> or </word> tag (a leftover <emphasis> from an older closer) is removed first, then any
// stray < or >.
function sanitizeForSpeech(input: string): string {
  return input
    .replace(/<\/?[a-z]+>/gi, "")
    .replace(/<script/gi, "")
    .replace(/\.\.\//g, "")
    .replace(/[;&|><`$\\]/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/#{1,6}\s+/g, "")
    .trim()
    .substring(0, 500)
}

function validateInput(input: unknown): { valid: boolean; error?: string; sanitized?: string } {
  if (!input || typeof input !== "string") {
    return { valid: false, error: "Invalid input type" }
  }

  if (input.length > 500) {
    return { valid: false, error: "Message too long (max 500 characters)" }
  }

  const sanitized = sanitizeForSpeech(input)

  if (!sanitized || sanitized.length === 0) {
    return { valid: false, error: "Message contains no valid content after sanitization" }
  }

  return { valid: true, sanitized }
}

// ── AppleScript Escaping ──

function escapeForAppleScript(input: string): string {
  return input.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

// ── ElevenLabs (v4 Turbo) ──

// An ElevenLabs request that has not answered in this long is abandoned and reported.
// Probed 2026-10-29: about 1.3 s per closer on v4 Turbo, so 10 s is a hang, not a slow render.
export const ELEVEN_TIMEOUT_MS = 10_000

/** Playback volume, capped at 1.0: ElevenLabs audio already peaks near full scale, so any gain above unity clips. */
export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return FALLBACK_VOLUME
  return Math.min(1, Math.max(0, volume))
}

/** The voice entry to speak for this voice id, or undefined when ElevenLabs is not configured for it. */
function elevenVoiceFor(voiceId: string): VoiceEntry | undefined {
  if (!moduleConfig.elevenlabs_api_key) return undefined
  return voiceConfig.voicesByVoiceId[voiceId] ?? (voiceId === defaultVoiceId ? voiceConfig.voices.main : undefined)
}

/** Render the line through the one ElevenLabs client. The bytes come back as rendered and are played as they are. */
async function generateElevenSpeech(text: string, entry: VoiceEntry): Promise<Uint8Array> {
  invariant(!!moduleConfig.elevenlabs_api_key && !!entry.voiceId, "generateElevenSpeech needs an ElevenLabs key and a voice id")
  return elevenSpeak(text, {
    voice: { voiceId: entry.voiceId, settings: entry.settings, pace: entry.pace },
    model: CROSS_VENDOR.elevenFast,
    timeoutMs: ELEVEN_TIMEOUT_MS,
    pronunciationMap: pronunciations(),
    apiKey: moduleConfig.elevenlabs_api_key,
  })
}

// ── Audio Playback ──

// Platform-aware audio player resolution. macOS ships afplay; Linux has no
// single standard, so try the common CLI players in order. ffplay/mpg123 handle
// the MP3 that ElevenLabs returns; paplay/aplay are last-resort fallbacks.
// Resolved once and cached. #1412 — hardcoding afplay ENOENT'd on Linux.
interface AudioPlayer {
  path: string
  buildArgs: (file: string, volume: number) => string[]
}

// (public PR #1548, @m8ryx) `volume` is a multiplier where 1.0 is normal,
// matching afplay's -v. Each Linux player expresses volume on its own integer
// scale, so map onto that range and clamp. A non-finite or negative value falls
// back to the player's normal level rather than silencing playback.
function scaleVolume(volume: number, max: number): number {
  if (!Number.isFinite(volume) || volume < 0) return max
  return Math.min(max, Math.round(volume * max))
}

let resolvedPlayer: AudioPlayer | null | undefined = undefined

function resolveAudioPlayer(): AudioPlayer | null {
  if (resolvedPlayer !== undefined) return resolvedPlayer

  const candidates: Array<{ cmd: string; buildArgs: (file: string, volume: number) => string[] }> =
    process.platform === "darwin"
      ? [{ cmd: "afplay", buildArgs: (file, volume) => ["-v", volume.toString(), file] }]
      : [
          {
            cmd: "ffplay",
            // ffplay -h: "-volume volume  set startup volume 0=min 100=max"
            buildArgs: (file, volume) => [
              "-nodisp",
              "-autoexit",
              "-loglevel",
              "quiet",
              "-volume",
              String(scaleVolume(volume, 100)),
              file,
            ],
          },
          // mpg123 scales with -f, but its range was not verified here; left as-is
          // rather than guessing a factor.
          { cmd: "mpg123", buildArgs: (file) => ["-q", file] },
          {
            cmd: "paplay",
            // paplay --help: "--volume=VOLUME  Specify the initial (linear) volume
            // in range 0...65536"
            buildArgs: (file, volume) => [`--volume=${scaleVolume(volume, 65536)}`, file],
          },
          // aplay has no volume-set option (only --disable-softvol), so volume
          // cannot be honoured on this fallback.
          { cmd: "aplay", buildArgs: (file) => ["-q", file] },
        ]

  for (const c of candidates) {
    const path = Bun.which(c.cmd)
    if (path) {
      resolvedPlayer = { path, buildArgs: c.buildArgs }
      return resolvedPlayer
    }
  }

  resolvedPlayer = null
  return resolvedPlayer
}

// Serialize playback so concurrent /notify calls don't overlap on the speaker.
// TTS generation still runs in parallel; only the playback step is queued via a
// single promise chain. A failed task can't poison the queue. #1361.
let playbackQueue: Promise<void> = Promise.resolve()

// ── Voice mode: stop and barge-in (LIFEOS/DOCUMENTATION/VoiceMode/VoiceMode.md) ──
// playGen counts stops. A notification captures it before TTS generation starts,
// and its playback is skipped if a stop came in since, so a stop silences the
// playing clip, everything queued behind it, and any clip still generating.
let playGen = 0
let currentPlayer: ReturnType<typeof spawn> | null = null
let stoppedPlayer: ReturnType<typeof spawn> | null = null
// Talk-mic probe for interruptible clips: true while the principal has started
// dictating. Resolved per clip from LIFEOS/TOOLS/lib/MicActive.ts; tests inject one.
let talkMicProbeOverride: (() => boolean) | null = null
const TALK_MIC_POLL_MS = 40
// How long a clip waits for an open talk mic to close before it is dropped (Pulse ISA ISC-6.6).
let micHoldMs = 30_000

async function resolveTalkMicProbe(): Promise<(() => boolean) | null> {
  if (talkMicProbeOverride) return talkMicProbeOverride
  try {
    const mic = await import("../../TOOLS/lib/MicActive.ts")
    const paths = await mic.talkMicPaths()
    return paths.length ? () => mic.anyRecording(paths) : null
  } catch (error: unknown) {
    log("warn", "Voice: talk-mic probe unavailable, barge-in off for this clip", { error: String(error) })
    return null
  }
}

/** Stop the playing clip and drop everything queued or generating before now. */
// ── Remote voice (playback follows the principal to a VoiceReceiver machine) ──
//
// When the principal is attached to this desktop from another machine on the tailnet (a remote
// terminal session comes in over SSH), clips play on that machine through its VoiceReceiver.ts instead of the
// desktop speakers. The receiver holds no keys or config; it only plays what is POSTed to it.
export const RECEIVER_PORT = 7790
const SINK_CACHE_MS = 10_000
let sinkCache: { at: number; url: string | null } = { at: 0, url: null }
let sinkProbe: (() => Promise<string | null>) | null = null

/** Tailnet (100.64.0.0/10) peers with an established SSH connection into this machine. */
export function sshTailnetPeers(lsofOut: string): string[] {
  const peers = new Set<string>()
  for (const m of lsofOut.matchAll(/->(100\.(\d{1,3})\.\d{1,3}\.\d{1,3}):\d+/g)) {
    const second = Number(m[2])
    if (second >= 64 && second <= 127) peers.add(m[1]!)
  }
  return [...peers]
}

/** The SSH peers that may receive a clip: tailnet peers that are also on the principal's device list. Pure. */
export function receiverPeers(lsofOut: string, ownDevices: ReadonlySet<string>): string[] {
  return sshTailnetPeers(lsofOut).filter((p) => ownDevices.has(p.toLowerCase()))
}

// The unscoped lsof walked every process's open files and took minutes, and it
// ran through spawnSync, so each voice clip froze all of Pulse for minutes (Pulse ISA ISC-22d).
// Scoped to sshd processes (-a -c sshd) with -b (never block on a kernel call) it answers in
// ~30 ms; it also runs async under a hard cap. netstat lists no TCP sockets on Darwin 27.
const SSH_PEER_PROBE_MS = 2000
export const SSH_PEER_ARGV = ["/usr/sbin/lsof", "-b", "-w", "-nP", "-a", "-c", "sshd", "-iTCP:22", "-sTCP:ESTABLISHED"]
async function sshPeerTable(): Promise<string> {
  const proc = Bun.spawn(SSH_PEER_ARGV, { stdout: "pipe", stderr: "ignore" })
  const timer = setTimeout(() => proc.kill("SIGKILL"), SSH_PEER_PROBE_MS)
  try {
    return await new Response(proc.stdout).text()
  } finally {
    clearTimeout(timer)
  }
}

async function findSink(): Promise<string | null> {
  if (sinkProbe) return sinkProbe()
  if (process.platform !== "darwin") return null
  const table = await sshPeerTable().catch(() => "")
  // Only the principal's own devices (the F28 tailnet access list) ever receive a clip: an SSH session from any other
  // tailnet node, however it got in, is never sent the audio. No access list, no remote sink.
  const own = loadTailnetAccess(pulsePort()).deviceIps
  for (const peer of receiverPeers(table, own)) {
    const url = `http://${peer}:${RECEIVER_PORT}`
    const ok = await fetch(`${url}/health`, { redirect: "error", signal: AbortSignal.timeout(500) }).then((r) => r.ok).catch(() => false)
    if (ok) return url
  }
  return null
}

/** The receiver to play on right now, or null for the desktop speakers. Cached briefly. */
async function remoteSink(): Promise<string | null> {
  if (Date.now() - sinkCache.at < SINK_CACHE_MS) return sinkCache.url
  const url = await findSink().catch(() => null)
  if (url !== sinkCache.url) log("info", url ? `Voice: playing on the remote receiver at ${url}` : "Voice: playing on this machine")
  sinkCache = { at: Date.now(), url }
  return url
}

export function stopPlayback(reason: string): { stopped: boolean } {
  if (sinkCache.url) fetch(`${sinkCache.url}/stop`, { method: "POST", signal: AbortSignal.timeout(1000) }).catch(() => {})
  playGen++
  const proc = currentPlayer
  if (proc) {
    stoppedPlayer = proc
    proc.kill("SIGTERM")
  }
  log("info", `Voice: playback stopped (${reason})`, { hadPlayer: !!proc })
  return { stopped: !!proc }
}

function enqueuePlayback(task: () => Promise<void>, gen: number = playGen): Promise<void> {
  const run = () => (gen !== playGen ? Promise.resolve() : task())
  const next = playbackQueue.then(run, run)
  playbackQueue = next.catch(() => {})
  return next
}

/** Test seams only: a fake player and a fake talk-mic probe. */
export const __remoteVoiceTest = {
  // Test files share one module (and one rate window) when bun runs them together.
  resetRateLimit: () => requestCounts.clear(),
  setSinkProbe: (p: (() => Promise<string | null>) | null) => { sinkProbe = p; sinkCache = { at: 0, url: null } },
  // The flag path is fixed at first import, so test files sharing this module write where it reads.
  phoneCallFlagPath: () => PHONE_CALL_FLAG_PATH,
}

export const __voiceModeTest = {
  setPlayer(p: { path: string; buildArgs: (file: string, volume: number) => string[] } | null) { resolvedPlayer = p ?? undefined },
  setTalkMicProbe(p: (() => boolean) | null) { talkMicProbeOverride = p },
  setMicHoldMs(ms: number) { micHoldMs = ms },
  enqueue: (task: () => Promise<void>, gen?: number) => enqueuePlayback(task, gen),
  playAudio: (buf: Uint8Array, opts?: { interruptible?: boolean; bypassMute?: boolean }) => playAudio(buf, 0, "wav", opts),
  gen: () => playGen,
}

// `ext` names the container the buffer holds: ElevenLabs returns MP3; the
// voice-mode test seam plays WAV. Same player, queue and watchdog either way.
async function playAudio(audioBuffer: ArrayBuffer | Uint8Array, volume: number = FALLBACK_VOLUME, ext: "mp3" | "wav" = "mp3", opts: { interruptible?: boolean; bypassMute?: boolean } = {}): Promise<void> {
  // A call that started after this clip was rendered still holds it: queued clips never play into a live call.
  const onCall = phoneCallHold()
  if (onCall) {
    log("info", "Voice: phone call live — dropping clip", { call: onCall })
    return
  }
  // Unity gain at most, whoever asked: a configured 1.2 or a caller-sent 1.2 plays at 1.0 (ISC-5).
  volume = clampVolume(volume)
  // The principal attached from another tailnet machine with a receiver: play there. Any failure plays here instead.
  const sink = await remoteSink()
  if (sink) {
    try {
      const res = await fetch(`${sink}/play`, { method: "POST", redirect: "error", headers: { "Content-Type": ext === "wav" ? "audio/wav" : "audio/mpeg", "X-Voice-Volume": String(volume), "X-Voice-Ext": ext }, body: audioBuffer, signal: AbortSignal.timeout(5000) })
      if (res.ok) return
      throw new Error(`receiver answered ${res.status}`)
    } catch (error) {
      sinkCache = { at: 0, url: null }
      log("warn", "Voice: remote receiver failed, playing on this machine", { sink, error: String(error) })
    }
  }
  // Mute silences this machine's speakers. A receiver can carry the voice past mute, but when it fails (or was never there)
  // the clip must not fall through to the desktop speakers of a muted machine; only the mute toggle's own confirmations pass.
  if (!opts.bypassMute && isMuted()) {
    log("info", "Voice: muted — dropping clip instead of playing on this machine")
    return
  }
  const player = resolveAudioPlayer()
  if (!player) {
    const tried = process.platform === "darwin" ? "afplay" : "ffplay/mpg123/paplay/aplay"
    log("warn", `Voice: no audio player found (tried ${tried}) on ${process.platform} — skipping playback`)
    return
  }

  // The generation this clip was dequeued under; a stop during the awaits below
  // (file write, probe resolution) must still keep it from starting.
  const gen = playGen
  const tempFile = `/tmp/voice-${Date.now()}.${ext}`
  await Bun.write(tempFile, audioBuffer)
  // All clips watch the Talk microphone (Pulse ISA ISC-6.6). Drop stale voice clips when it is already open.
  // Other clips wait up to micHoldMs for it to close. Stop playback as soon as the microphone opens.
  const probe = await resolveTalkMicProbe()
  const micOpen = (): boolean => { try { return !!probe?.() } catch { return false } }
  let micOpenAlready = micOpen()
  if (micOpenAlready && !opts.interruptible) {
    const until = Date.now() + micHoldMs
    while (micOpenAlready && gen === playGen && Date.now() < until) {
      await Bun.sleep(TALK_MIC_POLL_MS)
      micOpenAlready = micOpen()
    }
    if (micOpenAlready) log("info", "Voice: talk mic stayed open — dropping clip")
  }
  if (gen !== playGen || micOpenAlready) {
    try { rmSync(tempFile, { force: true }) } catch {}
    return
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(player.path, player.buildArgs(tempFile, volume))
    currentPlayer = proc
    // Barge-in: an interruptible clip stops the moment a talk mic opens. One stop
    // per clip: the watch clears itself so a slow-dying player can't bump playGen
    // again and drop clips queued after the barge-in.
    const micWatch: ReturnType<typeof setInterval> | null = probe
      ? setInterval(() => {
          try {
            if (probe()) {
              clearInterval(micWatch!)
              stopPlayback("talk mic opened")
            }
          } catch {}
        }, TALK_MIC_POLL_MS)
      : null

    // Watchdog: a hung player must not wedge the serialized playback queue.
    let timedOut = false
    const watchdog = setTimeout(() => {
      timedOut = true
      log("error", `Voice: playback exceeded ${PLAYBACK_TIMEOUT_MS}ms — killing hung player`, { player: player.path })
      proc.kill("SIGKILL")
    }, PLAYBACK_TIMEOUT_MS)

    proc.on("error", (error) => {
      clearTimeout(watchdog)
      if (micWatch) clearInterval(micWatch)
      if (currentPlayer === proc) currentPlayer = null
      log("error", "Voice: error playing audio", { error: String(error) })
      try { rmSync(tempFile, { force: true }) } catch {}
      reject(error)
    })

    proc.on("exit", (code) => {
      clearTimeout(watchdog)
      if (micWatch) clearInterval(micWatch)
      if (currentPlayer === proc) currentPlayer = null
      try { rmSync(tempFile, { force: true }) } catch {}
      if (stoppedPlayer === proc) {
        stoppedPlayer = null
        resolve()
      } else if (timedOut) {
        reject(new Error(`audio player killed after ${PLAYBACK_TIMEOUT_MS}ms hang`))
      } else if (code === 0) {
        resolve()
      } else {
        reject(new Error(`audio player exited with code ${code}`))
      }
    })
  })
}

// ── macOS Desktop Notification ──

// Warn about a missing notify-send ONCE per process: /notify fires hundreds of
// times a day and a per-call warning is journal spam (public issue #2024).
let warnedNoNotifySend = false
// A notify-send that is present but fails (no notification service on a headless host) is logged once per process too,
// not on every /notify (public PR #3158, @photomohsen).
let warnedNotifySendFailed = false

async function showDesktopNotification(title: string, message: string): Promise<void> {
  if (!voiceConfig.desktopNotifications) return
  if (process.platform === "linux") {
    // freedesktop notify-send, argv spawn (no shell string, so the message is
    // never interpreted). Absent binary → silent after one warning; the darwin
    // path below is untouched. public issue #2024, @MatiasBarboza
    const bin = Bun.which("notify-send")
    if (!bin) {
      if (!warnedNoNotifySend) {
        warnedNoNotifySend = true
        log("warn", "Voice: notify-send not on PATH — desktop notifications are off on this Linux host (install libnotify-bin / libnotify)")
      }
      return
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn(bin, ["--app-name=LifeOS", "--", title, message])
        proc.on("error", reject)
        proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`notify-send exited ${code}`))))
      })
    } catch (error) {
      if (!warnedNotifySendFailed) {
        warnedNotifySendFailed = true
        log("error", "Voice: notification display error (further notify-send failures in this process are not logged)", { error: String(error) })
      }
    }
    return
  }
  // osascript is macOS-only; on WSL2 and anything else the spawn ENOENT's and floods journal
  if (process.platform !== "darwin") return

  try {
    const escapedTitle = escapeForAppleScript(title)
    const escapedMessage = escapeForAppleScript(message)
    // No sound clause: even an empty one makes Notification Center play the alert sound
    // (Pulse ISA ISC-6.1). The banner stays silent; the voice is the sound.
    const script = `display notification "${escapedMessage}" with title "${escapedTitle}"`

    await new Promise<void>((resolve, reject) => {
      const proc = spawn("/usr/bin/osascript", ["-e", script])
      proc.on("error", reject)
      proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`osascript exited ${code}`))))
    })
  } catch (error) {
    log("error", "Voice: notification display error", { error: String(error) })
  }
}

// ── Core: Send Notification ──

async function sendNotification(
  title: string,
  message: string,
  voiceEnabled = true,
  voiceId: string | null = null,
  callerVolume?: number | null,
  // Only the mute toggle's own confirmations set this — muting must audibly
  // say its last word, and unmuting must audibly confirm voice is back
  // Never expose it to HTTP callers.
  bypassMute = false,
  // Voice mode: barge-in watch on, and the caller is answered once playback is queued.
  interruptible = false,
  // The caller's own terminal: the banner is raised there so it carries the terminal's icon and a
  // click brings back the tab that spoke (terminal-banner.ts). Null keeps the osascript banner.
  terminal: TerminalTarget | null = null,
): Promise<{ voicePlayed: boolean; voiceError?: string }> {
  const gen = playGen
  const titleValidation = validateInput(title)
  const messageValidation = validateInput(message)

  if (!titleValidation.valid) throw new Error(`Invalid title: ${titleValidation.error}`)
  if (!messageValidation.valid) throw new Error(`Invalid message: ${messageValidation.error}`)

  const safeTitle = titleValidation.sanitized!
  const safeMessage = messageValidation.sanitized!

  let voicePlayed = false
  let voiceError: string | undefined

  // A live phone call holds all speech, before any render (Relay F44). Logged here once; the clip never reaches playAudio.
  const onCall = voiceEnabled ? phoneCallHold() : null
  if (onCall) log("info", "Voice: phone call live — holding speech", { call: onCall, title: safeTitle })

  // Mute silences this machine's speakers. When the principal is attached from another machine with a receiver,
  // the voice follows them there regardless (remote playback, pinned by voicemode.test.ts).
  const muted = !bypassMute && isMuted() && !(await remoteSink())
  if (voiceEnabled && muted) {
    log("info", "Voice: muted — skipping TTS", { title: safeTitle })
  }

  // ElevenLabs is the only engine. A failed render stays silent and reports; a voice that is not
  // configured, or an install with no ElevenLabs key, is silent too: voice off, not a fault.
  const voiceEntry = voiceEnabled && !muted && !onCall ? elevenVoiceFor(voiceId || defaultVoiceId) : undefined
  if (voiceEnabled && !muted && !onCall && !voiceEntry && moduleConfig.elevenlabs_api_key) {
    log("warn", "Voice: no configured ElevenLabs voice for this voice id, staying silent", { voiceId: voiceId || defaultVoiceId })
  }
  if (voiceEntry) {
    let audio: Uint8Array | undefined
    try {
      audio = await generateElevenSpeech(safeMessage, voiceEntry)
    } catch (error: unknown) {
      voiceError = error instanceof Error ? error.message : String(error)
      log("error", "Voice: ElevenLabs failed; staying silent", { error: voiceError })
    }
    if (audio) {
      const clip = audio
      try {
        const played = enqueuePlayback(() => playAudio(clip, callerVolume ?? voiceEntry.volume ?? FALLBACK_VOLUME, "mp3", { interruptible, bypassMute }), gen)
        if (interruptible) played.catch((e) => log("error", "Voice: interruptible playback failed", { error: String(e) }))
        else await played
        voicePlayed = true
      } catch (error: unknown) {
        voiceError = error instanceof Error ? error.message : String(error)
        log("error", "Voice: failed to play ElevenLabs speech", { error: voiceError })
      }
    }
  }

  // Desktop banner. Pausing the voice pauses the banner too (Pulse ISA ISC-6.2). The caller's own
  // terminal raises it when it can; otherwise the osascript banner, credited to Script Editor.
  if (!muted) {
    const bannerText = stripVoiceTags(safeMessage)
    const onTerminal = voiceConfig.desktopNotifications && showTerminalBanner(terminal, safeTitle, bannerText)
    if (!onTerminal) await showDesktopNotification(safeTitle, bannerText)
  }

  return { voicePlayed, voiceError }
}

// ── JSON Error Response Helper ──

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    status,
  })
}

function errorStatus(message: string): number {
  return message.includes("Invalid") ? 400 : 500
}

// ── Public API ──

/**
 * Initialize the voice module. Call once at startup before handling requests.
 */
export function startVoice(config: VoiceConfig): void {
  // Resolve API key: config → env
  if (!config.elevenlabs_api_key && process.env.ELEVENLABS_API_KEY) {
    config.elevenlabs_api_key = process.env.ELEVENLABS_API_KEY
  }
  moduleConfig = config

  if (!config.enabled) {
    log("info", "Voice module: disabled")
    return
  }

  // No voice key at all is a supported install (voice off), not a fault: said once at startup, never per line.
  if (!config.elevenlabs_api_key) {
    log("info", "Voice module: no ELEVENLABS_API_KEY — voice is off, notifications stay silent")
  }

  // Pronunciation rules: the principal's file unless PULSE.toml names another
  pronPath = config.pronunciations_path ?? ""

  // Load the voice table: LIFEOS_CONFIG.toml main over legacy settings.json (public issue #2052, @lgertel)
  voiceConfig = loadVoiceConfig()

  // Resolve default voice ID: config override → LIFEOS_CONFIG.toml / settings.json. There is no stock fallback
  // voice: an unconfigured install is silent.
  defaultVoiceId = config.default_voice_id || voiceConfig.defaultVoiceId || ""

  initialized = true
  log("info", "Voice module: initialized", {
    defaultVoiceId,
    pronunciationRules: Object.keys(pronunciations()).length,
    configuredVoices: Object.keys(voiceConfig.voices),
    elevenlabsConfigured: !!config.elevenlabs_api_key && !!voiceConfig.voices.main?.voiceId,
  })
}

/** Which engine speaks: ElevenLabs when a key and the main voice id exist, otherwise off. */
export function voiceSystem(cfg: { elevenlabs_api_key?: string }, main: { voiceId?: string } | undefined): string {
  return cfg.elevenlabs_api_key && main?.voiceId ? "ElevenLabs" : "off"
}

/**
 * Health check for the voice subsystem.
 */
export function voiceHealth(): Record<string, unknown> {
  return {
    initialized,
    enabled: moduleConfig.enabled,
    muted: isMuted(),
    phone_call_hold: phoneCallHold() !== null,
    voice_system: voiceSystem(moduleConfig, voiceConfig.voices.main),
    default_voice_id: defaultVoiceId,
    elevenlabs_configured: !!moduleConfig.elevenlabs_api_key && !!voiceConfig.voices.main?.voiceId,
    pronunciation_rules: Object.keys(pronunciations()).length,
    configured_voices: Object.keys(voiceConfig.voices),
    desktop_notifications: voiceConfig.desktopNotifications,
  }
}

/**
 * Handle an incoming HTTP request for voice routes.
 *
 * Routes:
 *   POST /notify              — main notification endpoint
 *   POST /notify/personality   — compatibility shim (Qwen3-TTS era)
 *   GET  /voice/health        — voice subsystem health
 *   GET  /voice/mute          — mute state {muted: bool}; mutes this machine's speakers only, not a remote receiver
 *   POST /voice/mute          — {} toggles, {"muted": bool} sets; returns new state
 *   POST /voice/stop          — voice mode's barge-in: stop the playing clip and drop the queue
 *
 * `peerAddress` is the socket's remote address (Bun's server.requestIP). /voice/health names live call status, the mute
 * state and the voice identifiers, so it runs the module caller gate (lib/module-caller.ts) at this door; the other routes
 * are reached by local hooks and the menu-bar app and keep pulse.ts's gates.
 *
 * Returns a Response for matched routes, or null if the route is not ours.
 */
export async function handleVoiceRequest(req: Request, peerAddress?: string | null): Promise<Response | null> {
  const url = new URL(req.url)
  const pathname = url.pathname

  // CORS preflight for any of our routes
  if (req.method === "OPTIONS" && ["/notify", "/notify/personality", "/voice/health", "/voice/mute", "/voice/stop"].includes(pathname)) {
    return new Response(null, { headers: CORS_HEADERS, status: 204 })
  }

  // Rate limit check
  const clientIp = req.headers.get("x-forwarded-for") || "localhost"

  // GET /voice/health
  if (pathname === "/voice/health" && req.method === "GET") {
    const refusal = moduleCallerRefusal(req, peerAddress)
    if (refusal) return callerRefusedResponse(refusal)
    return jsonResponse(voiceHealth(), 200)
  }

  // /voice/mute — the recording/call mute for this machine's speakers (the menu app or any hotkey tool); a remote receiver still plays.
  // Deliberately ABOVE the rate limiter: a notification burst is exactly when
  // the mute switch gets reached for, and it must never 429.
  if (pathname === "/voice/mute") {
    if (req.method === "GET") {
      return jsonResponse({ muted: isMuted() }, 200)
    }
    if (req.method === "POST") {
      try {
        const body = await req.text()
        const data = body ? JSON.parse(body) : {}
        if ("muted" in data && typeof data.muted !== "boolean") {
          return jsonResponse({ status: "error", message: "Invalid muted value: must be boolean" }, 400)
        }
        const prev = isMuted()
        const next = typeof data.muted === "boolean" ? data.muted : !prev
        setMuted(next, typeof data.source === "string" ? data.source.slice(0, 64) : "http")
        // Audible confirmation on every state CHANGE: muting says its last word, unmuting confirms voice is
        // back. bypassMute lets the muted-side confirmation through; fired
        // without await so the toggle responds instantly.
        if (next !== prev) {
          void sendNotification("LifeOS Voice", next ? "Voice muted." : "Voice back on.", true, null, null, true)
            .catch((e) => log("warn", "Voice: mute-change announcement failed", { error: String(e) }))
        }
        return jsonResponse({ status: "success", muted: next }, 200)
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        log("error", "Voice: mute toggle error", { error: msg })
        return jsonResponse({ status: "error", message: "Mute toggle failed" }, 400)
      }
    }
    return null
  }

  // POST /voice/stop — voice mode's barge-in: stop speaking now and drop the queue.
  // Above the rate limiter for the same reason as the mute switch.
  if (pathname === "/voice/stop" && req.method === "POST") {
    return jsonResponse({ status: "success", ...stopPlayback("POST /voice/stop") }, 200)
  }

  // All remaining routes are POST
  if (req.method !== "POST") return null

  // Rate limit on POST routes
  if (!checkRateLimit(clientIp)) {
    return jsonResponse({ status: "error", message: "Rate limit exceeded" }, 429)
  }

  // POST /notify
  if (pathname === "/notify") {
    try {
      const data = await req.json()
      const title = data.title || "LifeOS Notification"
      const message = data.message || "Task completed"
      const voiceEnabled = data.voice_enabled !== false
      const voiceId = data.voice_id || data.voice_name || null
      const volume = data.volume ?? null

      if (voiceId && typeof voiceId !== "string") throw new Error("Invalid voice_id")

      log("info", `Voice: notification "${title}" - "${message}"`, {
        voiceEnabled,
        voiceId: voiceId || defaultVoiceId,
      })

      const result = await sendNotification(title, message, voiceEnabled, voiceId, volume, false, data.interruptible === true, parseTerminal(data.terminal))

      if (result.voicePlayed) {
        try { recordInterruption({ kind: "voice", source: "pulse/voice", summary: message }) } catch {}
      }

      if (voiceEnabled && !result.voicePlayed && result.voiceError) {
        return jsonResponse({ status: "error", message: `TTS failed: ${result.voiceError}`, notification_sent: true }, 502)
      }

      // voice_played says whether the line was heard: false while muted, on a call, or with voice off,
      // so a caller never marks a line as spoken that nobody heard (Pulse ISA ISC-6.7).
      return jsonResponse({ status: "success", message: "Notification sent", voice_played: result.voicePlayed }, 200)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      log("error", "Voice: notification error", { error: msg })
      return jsonResponse({ status: "error", message: "Notification failed" }, errorStatus(msg))
    }
  }

  // POST /notify/personality — compatibility shim for Qwen3-TTS callers
  if (pathname === "/notify/personality") {
    try {
      const data = await req.json()
      const message = data.message || "Notification"

      // Live-read voice ID from settings.json each call. Without this, pulse
      // uses the defaultVoiceId cached at server startup — which is stale
      // after the install wizard writes a new daidentity.voices.main.voiceId
      // (the wizard runs AFTER pulse starts, so the cache holds the public
      // template default instead of the user-picked voice). Live-read keeps
      // /notify/personality honest with whatever the user last selected.
      let voiceId: string | null = null
      // LIFEOS_CONFIG.toml first — mtime-cached, so this is a live read of the
      // canonical voice (public issue #2052, @lgertel); settings.json is legacy.
      try {
        voiceId = loadLifeosConfig().da.voices.main.voiceId || null
      } catch {
        // no TOML on this install — legacy settings.json below
      }
      if (!voiceId) {
        try {
          const settingsFile = join(claudeDirFor(process.env, HOME), "settings.json")
          const settings = JSON.parse(readFileSync(settingsFile, "utf-8"))
          const main = settings?.daidentity?.voices?.main
          const vid = (main?.voiceId || main?.VOICE_ID || main?.voice_id) as string | undefined
          if (vid) voiceId = vid
        } catch {
          // Fall through — sendNotification will use the cached defaultVoiceId
        }
      }

      log("info", `Voice: personality notification "${message}"`, { voiceId })
      await sendNotification("LifeOS Notification", message, true, voiceId)

      return jsonResponse({ status: "success", message: "Personality notification sent" }, 200)
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      log("error", "Voice: personality notification error", { error: msg })
      return jsonResponse({ status: "error", message: "Notification failed" }, errorStatus(msg))
    }
  }

  // Not our route
  return null
}
