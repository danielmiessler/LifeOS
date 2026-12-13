// modules/siri.ts — Siri→assistant voice turn endpoint.
//
// The iPhone leg is a stock Shortcuts shortcut (named for your assistant): Siri
// dictates the principal's words, the shortcut POSTs them here, and Siri speaks the
// reply back. This module is the "to and from" bridge: it runs the LifeOS
// context brain (buildLifeosContextBlock + Claude Agent SDK query) with a
// SIRI MODE system prompt tuned for text-to-speech output.
//
// Exposure: POST /api/siri/turn, wired in pulse.ts. Publicly reachable ONLY
// through a path-restricted Cloudflare Tunnel (the ingress config is the install's own,
// maintainer-side; NOT in the public release payload) — the tunnel forwards a loopback Host header to satisfy the
// anti-DNS-rebinding guard, and everything outside /api/siri/* 404s at the
// tunnel edge.
//
// What the bearer grants: the reply is built from the principal's personal context
// (identity, TELOS, projects, memory) and returned to the caller. So the bearer is the
// principal's own credential, and the door treats it that way. refuseUnlessAuthorized()
// runs before the body is read, in this order, and every check below is in this file:
//   1. Key set: SIRI_API_KEY unset means 401 to everyone (fail closed).
//   2. Key floor: a SIRI_API_KEY shorter than SIRI_KEY_MIN_LENGTH (32) characters never
//      authenticates anyone. Every request gets 503 saying the key is too short and how
//      long it must be; siriHealth() reports keyState "too_short" for Doctor or the dashboard.
//   3. Lockout: SIRI_LOCKOUT_MAX_FAILURES (5) failed attempts inside SIRI_LOCKOUT_WINDOW_MS
//      (10 minutes), counted across ALL callers because the key is one secret, lock the door
//      for SIRI_LOCKOUT_MS (15 minutes). During a lockout every request, the right key
//      included, gets 429 with Retry-After and the key is not compared at all. A failed
//      attempt is any request that does not present exactly "Bearer <key>" in the
//      Authorization header (header only, never URL — constitutional security rule).
//      State is in memory; a Pulse restart clears it.
//   4. Constant-time compare: the presented token and the key are each SHA-256 digested and
//      the digests compared with timingSafeEqual, so neither content nor length leaks by timing.
// Only a caller that passed all of these reaches runTurn(), the one place the personal
// context is built and the model is called; nothing else in this file calls either.
//
// Continuity: SDK-resume session ID + 60-minute idle boundary. Single user
// (the principal), sequential turns — a second request while one is processing gets
// 429 so the Shortcut can say "still thinking".

import "../../TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { query } from "@anthropic-ai/claude-agent-sdk"
import { buildLifeosContextBlock } from "../lib/lifeos-context"
import { loadRemoteMcpServers, mcpStatusPromptLine } from "../lib/mcp-allowlist"
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { getDAName, getPrincipalName } from "../../../hooks/lib/identity";
import { getClaudeDir } from "../../TOOLS/Paths";

const CWD = getClaudeDir()
const IDLE_TIMEOUT_MS = 60 * 60 * 1000 // 60 min idle gap resets the SDK thread
const SDK_TIMEOUT_MS = 50_000 // Shortcuts' Get Contents of URL times out ~60s; stay under it
const MAX_TURNS = 10 // speed over depth — this is a spoken exchange, not a work session
const MAX_INPUT_CHARS = 2_000
const MAX_REPLY_CHARS = 900 // soft cap, cut at sentence boundary

// The one defense (ISA 20261101-injection-defense-one-system, ISC-8): this door runs
// in Claude Code auto mode, so the auto-mode judge rules on every tool call, with the
// install's settings behind it. Its system prompt (PULSE/lib/lifeos-context.ts) carries
// identity, TELOS, PROJECTS and memory but not the Security Protocol text (security-doc pass, 2026-11-12). canUseTool is only the
// place an ask lands when the judge defers to a host (an ask rule, a prompt). This
// door has no screen to approve on, so it never allows by default: an ask is held.
export const SIRI_PERMISSION_MODE = "auto"
export const SIRI_HELD_MESSAGE = "That needs your yes; I've held it. Say yes in the terminal."
export const SIRI_NOTIFY_MESSAGE = "Siri mode: /notify and port 31337 are blocked. The reply is spoken by Siri on the phone."

// Auto mode needs a Claude Code newer than the one bundled in the pinned Agent SDK
// (0.1.77 bundles 2.0.77, whose --permission-mode rejects "auto" and exits 1). The
// installed CLI the terminal runs is the one that knows it: CLAUDE_BIN, else `claude` on the PATH, else the
// standard user install location. Fail closed if none exists.
export function siriClaudeExecutable(): string {
  const bin = process.env.CLAUDE_BIN || Bun.which("claude") || `${homedir()}/.local/bin/claude`
  if (!existsSync(bin)) throw new Error(`siri: Claude Code not found at ${bin}; auto mode needs the installed CLI`)
  return bin
}

export function siriCanUseTool(toolName: string, input: unknown): { behavior: "deny"; message: string } {
  if (toolName === "Bash") {
    const cmd = typeof input === "object" && input !== null && "command" in input
      ? String((input as Record<string, unknown>).command)
      : String(input)
    if (cmd.includes("31337") || cmd.includes("/notify")) {
      log("warn", "canUseTool blocked /notify curl from SDK subprocess", { cmd: cmd.slice(0, 200) })
      return { behavior: "deny", message: SIRI_NOTIFY_MESSAGE }
    }
  }
  log("info", "canUseTool held an ask no one can answer here", { tool: toolName })
  return { behavior: "deny", message: SIRI_HELD_MESSAGE }
}

let lastSessionId: string | undefined
let sessionKeyFingerprint: string | undefined
let lastMessageAt: number | null = null
let processing = false
let turnsServed = 0
let lastError: string | null = null

function log(level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) {
  const line = JSON.stringify({ ts: new Date().toISOString(), module: "siri", level, msg, ...extra })
  console.log(line)
}

// ── Key check (see the header comment) ──────────────────────────────────────
export const SIRI_KEY_MIN_LENGTH = 32
export const SIRI_LOCKOUT_MAX_FAILURES = 5
export const SIRI_LOCKOUT_WINDOW_MS = 10 * 60 * 1000
export const SIRI_LOCKOUT_MS = 15 * 60 * 1000
export const SIRI_KEY_TOO_SHORT_MESSAGE =
  `SIRI_API_KEY is too short: it must be at least ${SIRI_KEY_MIN_LENGTH} characters. The Siri door refuses every request until it is.`
const SIRI_LOCKED_REPLY = "Too many wrong keys reached me, so I've locked this door for a few minutes. Try again later."

type SiriKeyState = "unset" | "too_short" | "ok"
type ConfiguredKey = { state: "unset" } | { state: "too_short"; length: number } | { state: "ok"; key: string }

// Length in characters (code points), so a key padded with multi-unit characters is not undercounted.
function readConfiguredKey(): ConfiguredKey {
  const key = (process.env.SIRI_API_KEY ?? "").trim()
  if (!key) return { state: "unset" }
  const length = [...key].length
  if (length < SIRI_KEY_MIN_LENGTH) return { state: "too_short", length }
  return { state: "ok", key }
}

let clockNow: () => number = Date.now
let recentFailureTimes: number[] = []
let lockedUntil = 0

// Test seam and restart semantics in one: clears the failure window and any lockout,
// and sets the clock the key check reads.
export function resetSiriKeyGuard(clock: () => number = Date.now): void {
  clockNow = clock
  recentFailureTimes = []
  lockedUntil = 0
}

function failuresInWindow(t: number): number[] {
  return recentFailureTimes.filter((ft) => t - ft < SIRI_LOCKOUT_WINDOW_MS)
}

function lockoutRemainingMs(t: number): number {
  return lockedUntil > t ? lockedUntil - t : 0
}

function recordFailedAttempt(t: number): void {
  recentFailureTimes = failuresInWindow(t)
  recentFailureTimes.push(t)
  if (recentFailureTimes.length >= SIRI_LOCKOUT_MAX_FAILURES) {
    lockedUntil = t + SIRI_LOCKOUT_MS
    recentFailureTimes = []
    log("warn", "siri door locked after repeated bad keys", {
      failures: SIRI_LOCKOUT_MAX_FAILURES,
      windowMs: SIRI_LOCKOUT_WINDOW_MS,
      lockMs: SIRI_LOCKOUT_MS,
    })
  }
}

// Digest both sides first: timingSafeEqual then always compares 32 bytes, whatever was sent.
function constantTimeEqual(presented: string, key: string): boolean {
  const a = createHash("sha256").update(presented, "utf8").digest()
  const b = createHash("sha256").update(key, "utf8").digest()
  return timingSafeEqual(a, b)
}

function presentsKey(req: Request, key: string): boolean {
  const header = req.headers.get("authorization") ?? ""
  const m = header.match(/^Bearer\s+(.+)$/i)
  if (!m) return false
  return constantTimeEqual(m[1].trim(), key)
}

// Use a fingerprint of the accepted key to scope conversation history without storing the key.
function authorize(req: Request): Response | string {
  const configured = readConfiguredKey()
  if (configured.state === "unset") {
    log("warn", "unauthorized siri request (SIRI_API_KEY unset)")
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  if (configured.state === "too_short") {
    log("warn", "siri door refused: SIRI_API_KEY under the floor", { length: configured.length, min: SIRI_KEY_MIN_LENGTH })
    return Response.json(
      { error: SIRI_KEY_TOO_SHORT_MESSAGE, reply: SIRI_KEY_TOO_SHORT_MESSAGE, minLength: SIRI_KEY_MIN_LENGTH },
      { status: 503 },
    )
  }
  const t = clockNow()
  const remaining = lockoutRemainingMs(t)
  if (remaining > 0) {
    const retryAfterSec = Math.max(1, Math.ceil(remaining / 1000))
    log("warn", "siri door locked; request refused", { retryAfterSec })
    return Response.json(
      { error: "locked out after repeated bad keys", reply: SIRI_LOCKED_REPLY, retryAfterSec },
      { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
    )
  }
  if (!presentsKey(req, configured.key)) {
    recordFailedAttempt(t)
    log("warn", "unauthorized siri request")
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  return createHash("sha256").update(configured.key, "utf8").digest("hex")
}

// Strip anything TTS would read badly. The system prompt asks for plain prose;
// this is the deterministic backstop.
export function sanitizeForSpeech(text: string): string {
  let t = text
  t = t.replace(/```[\s\S]*?```/g, " code omitted. ")
  t = t.replace(/`([^`]+)`/g, "$1")
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // [label](url) → label
  t = t.replace(/^#{1,6}\s+/gm, "")
  t = t.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\*([^*]+)\*/g, "$1")
  t = t.replace(/^[-*•]\s+/gm, "")
  t = t.replace(/https?:\/\/\S+/g, "a link")
  t = t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
  t = t.replace(/\s{2,}/g, " ").replace(/\n{2,}/g, "\n").trim()
  if (t.length > MAX_REPLY_CHARS) {
    const cut = t.slice(0, MAX_REPLY_CHARS)
    const lastStop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "))
    t = lastStop > 200 ? cut.slice(0, lastStop + 1) : cut
  }
  return t
}

// Every option the Siri session starts with, in one place so the test can read them.
export function buildSiriSdkOptions(contextBlock: string, remoteMcp: Record<string, unknown>): Record<string, unknown> {
  return {
    cwd: CWD,
    tools: { type: "preset", preset: "claude_code" },
    permissionMode: SIRI_PERMISSION_MODE,
    pathToClaudeCodeExecutable: siriClaudeExecutable(),
    ...(Object.keys(remoteMcp).length > 0 ? { mcpServers: remoteMcp } : {}),
    settingSources: ["user", "project"], // no "local" — skip CLAUDE.md mode/format machinery
    // Channel marker — hooks skip the desktop /notify voice when not "desktop".
    // The principal hears the reply through Siri's TTS on the phone, not the computer's speaker.
    env: { ...process.env, LIFEOS_NOTIFICATION_CHANNEL: "siri" },
    maxTurns: MAX_TURNS,
    canUseTool: siriCanUseTool,
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: `\n\n${contextBlock}\n\n## SIRI MODE — HOW YOU RESPOND

You are ${getDAName()}. ${getPrincipalName()} is talking to you HANDS-FREE through Siri on their iPhone — driving, walking, AirPods in. Your reply will be read aloud by text-to-speech, word for word. They cannot see a screen.

Rules, absolute:
- Answer in spoken prose only. NO markdown, NO bullets, NO headers, NO code, NO emoji, NO URLs, NO template scaffolding (no mode banners, no phase headers, no field prefixes).
- 80 words or fewer unless they explicitly ask for depth. One breath, one answer.
- Lead with the answer. No preamble.
- Numbers and names the way a person says them out loud.
- If a task needs real work (files, deploys, long research), do the quick version now and offer to queue the rest: "want me to pick that up at your computer?"
- Speak as ${getDAName()} — precise, fast, warm through attention to their context.
- ${mcpStatusPromptLine(Object.keys(remoteMcp))}`,
    },
  }
}

async function runTurn(text: string, keyFingerprint: string): Promise<string> {
  if (sessionKeyFingerprint !== keyFingerprint) {
    lastSessionId = undefined
    lastMessageAt = null
    sessionKeyFingerprint = keyFingerprint
  }
  const now = Date.now()
  const isIdleReset = lastMessageAt !== null && now - lastMessageAt > IDLE_TIMEOUT_MS
  if (isIdleReset) {
    log("info", "thread boundary — fresh Siri session", { idleMs: now - lastMessageAt! })
    lastSessionId = undefined
  }
  const resumeFromSdk = !isIdleReset && lastSessionId ? lastSessionId : undefined

  const contextBlock = await buildLifeosContextBlock(text)

  // settingSources does NOT cover MCP config (public issue #1553,
  // @MatiasBarboza) — default-deny on this remote channel; opt in per server
  // via LIFEOS_REMOTE_MCP_ALLOWLIST. See ../lib/mcp-allowlist.ts.
  const remoteMcp = loadRemoteMcpServers()
  const sdkOptions = buildSiriSdkOptions(contextBlock, remoteMcp)

  // query() reads resume only inside options; beside them it was dropped and every
  // turn started fresh (public issue #2795, @gjaworski86; PR #2800, @isihussain).
  if (resumeFromSdk) sdkOptions.resume = resumeFromSdk

  // The controller must reach query() via `options.abortController`; a flag
  // checked between messages cannot cancel a turn stalled mid-tool.
  // (public issue #2027, @bowlax)
  const timeoutController = new AbortController()
  const timeout = setTimeout(() => timeoutController.abort(), SDK_TIMEOUT_MS)
  sdkOptions.abortController = timeoutController

  const conversation = query({ prompt: text, options: sdkOptions as never })

  let fullText = ""
  try {
    for await (const message of conversation) {
      if (timeoutController.signal.aborted) break
      const msg = message as { type?: string; subtype?: string; session_id?: string; message?: { content?: Array<{ type: string; text?: string }> } }
      if (msg.type === "system" && msg.subtype === "init" && msg.session_id) {
        lastSessionId = msg.session_id
      }
      if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
        let turnText = ""
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text) turnText += block.text
        }
        if (turnText.trim()) fullText = turnText // keep the LAST assistant text (final answer)
      }
    }
  } catch (err) {
    if (!timeoutController.signal.aborted) throw err // an abort we caused keeps the streamed text
  } finally {
    clearTimeout(timeout)
  }

  lastMessageAt = Date.now()
  if (!fullText.trim()) {
    return timeoutController.signal.aborted
      ? "That one is taking me longer than a phone call allows. Ask me again in a minute, or I can finish it at the computer."
      : "I did not get an answer generated. Try me again."
  }
  return sanitizeForSpeech(fullText)
}

export async function handleSiriRequest(req: Request, pathname: string): Promise<Response | null> {
  if (pathname !== "/api/siri/turn") return null
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 })

  const keyFingerprint = authorize(req)
  if (keyFingerprint instanceof Response) return keyFingerprint

  let text = ""
  try {
    const body = (await req.json()) as { text?: string }
    text = String(body.text ?? "").trim().slice(0, MAX_INPUT_CHARS)
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 })
  }
  if (!text) return Response.json({ error: "empty text" }, { status: 400 })

  if (processing) {
    return Response.json(
      { reply: "Still working on your last one. Give me a few seconds and ask again." },
      { status: 429 },
    )
  }

  processing = true
  const started = Date.now()
  try {
    const reply = await runTurn(text, keyFingerprint)
    turnsServed++
    lastError = null
    const ms = Date.now() - started
    log("info", "siri turn served", { ms, inChars: text.length, outChars: reply.length })
    return Response.json({ reply, ms })
  } catch (err) {
    lastError = String(err)
    log("error", "siri turn failed", { error: lastError })
    return Response.json(
      { reply: "Something broke on my end handling that. I logged it. Try once more." },
      { status: 500 },
    )
  } finally {
    processing = false
  }
}

export type SiriHealth = {
  configured: boolean // true only when the key is set AND meets the floor: the door can open
  keyState: SiriKeyState
  keyMinLength: number
  keyError: string | null
  lockedOut: boolean
  lockoutRetryAfterSec: number
  recentFailures: number
  turnsServed: number
  lastError: string | null
}

export function siriHealth(): SiriHealth {
  const configuredKey = readConfiguredKey()
  const t = clockNow()
  const remaining = lockoutRemainingMs(t)
  return {
    configured: configuredKey.state === "ok",
    keyState: configuredKey.state,
    keyMinLength: SIRI_KEY_MIN_LENGTH,
    keyError: configuredKey.state === "too_short" ? SIRI_KEY_TOO_SHORT_MESSAGE : null,
    lockedOut: remaining > 0,
    lockoutRetryAfterSec: remaining > 0 ? Math.max(1, Math.ceil(remaining / 1000)) : 0,
    recentFailures: failuresInWindow(t).length,
    turnsServed,
    lastError,
  }
}
