#!/usr/bin/env bun
/**
 * GeminiSearch.ts - Google Gemini grounded-search client
 *
 * Multi-perspective web research via the Gemini API with Google Search grounding.
 * Used by the Research skill / GeminiResearcher agent as its invocation path.
 *
 * Direct REST calls use the API key without changing interactive CLI authentication. The CLI can reuse cached
 * OAuth credentials and require a cloud project for non-interactive requests.
 *
 * THE PLAN FIRST (Router ISA F36): every call runs on the Antigravity plan through lib/AgyCall.ts (agy's
 * search_web stands in for Google Search grounding, and the answer ends with the URLs it used), and goes to the API key
 * only when the plan cannot serve it, saying why. --json keeps the key, because it promises the API's own raw response.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/GeminiSearch.ts "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/GeminiSearch.ts --model <model-id> "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/GeminiSearch.ts --no-search "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/GeminiSearch.ts --json "<query>"
 *
 * Options:
 *   --model <id>       Gemini model id (default: CROSS_VENDOR.geminiResearcher)
 *   --carbon           Use Gemini 4 Carbon (CROSS_VENDOR.carbon) — the Carbon agent's lane
 *   --neon             Use Gemini 4 Neon (CROSS_VENDOR.neon) — the Neon agent's lane; high thinking unless --thinking-level says otherwise
 *   --no-search        Disable Google Search grounding (pure model answer)
 *   --system <prompt>  Prepend a system instruction
 *   --max-tokens <n>   Cap thinking plus answer tokens (default: none, so the model's own ceiling applies)
 *   --thinking-level <low|medium|high|xhigh>  Set how hard the model thinks (thinkingConfig.thinkingLevel); omitted, the API default.
 *                      xhigh is Neon and Hydrogen only; the API refuses a level a model does not take
 *   --json             Emit raw API JSON
 *   -h, --help         Usage — costs nothing, sends no request
 *
 * Environment:
 *   GOOGLE_API_KEY     Gemini API key from ~/.claude/.env (required)
 *
 * Exit codes: 0 ok, 1 error (missing key, API failure, or an empty response, named with the finishReason the API gave)
 *
 * @author LifeOS System
 * @version 1.0.3.3
 */

import "./LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { readFileSync } from 'fs'
import { join } from 'path'
import { CROSS_VENDOR, isRetiredArgonModel } from './models'
import { recordModelUse } from "./lib/ModelUse";
import { endMind, laneMind, recordMind, runState } from "../ROUTER/Minds";
import { clearAnswer, EXIT_NOT_SAVED, keepAnswer, slugError } from "./lib/AnswerFile";
import { getClaudeDir } from './Paths'; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { agyAllowed, agyCall, noteKeyCall, planLevel } from './lib/AgyCall'
import { addTokens, geminiApiTokens, keyBlockedReason, type PlanFailure, type Tokens } from './lib/WorkerRun'

const colors = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', cyan: '\x1b[36m',
}

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'

const USAGE = `Usage: bun ~/.claude/LIFEOS/TOOLS/GeminiSearch.ts [options] "<query>"

Options:
  --model <id>       Gemini model id (default: ${CROSS_VENDOR.geminiResearcher})
  --carbon           Use the Carbon agent pin (${CROSS_VENDOR.carbon})
  --neon             Use the Neon agent pin (${CROSS_VENDOR.neon}), at high thinking unless --thinking-level is given
  --no-search        Disable Google Search grounding
  --system <prompt>  Prepend a system instruction
  --max-tokens <n>   Cap thinking plus answer tokens (default: the model's own ceiling)
  --thinking-level <low|medium|high|xhigh>  Set thinking (API default when omitted; xhigh is Neon and Hydrogen only)
  --json             Emit raw API JSON
  --slug <slug>      Save the answer, exactly as returned, to MEMORY/WORK/<slug>/<lane>-final.txt (path on stderr),
                     and its grounding sources to <lane>-sources.txt; exit 3 when the answer printed but did not save
  --temperature <n|default>  Sampling temperature; omitted or "default", the API's own (Gemini 4 ignores it)
  A query of "-" is read from stdin.
  -h, --help         this message — costs nothing, sends no request`

/** Canonical .env is ~/.claude/.env — never $LIFEOS_CONFIG_DIR/.env. */
function loadEnv(): Record<string, string> {
  const envPath = join(getClaudeDir(), '.env')
  const env: Record<string, string> = {}
  try {
    for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
      const m = line.match(/^([^#=]+)=(.*)$/)
      if (m) env[m[1].trim()] = m[2].trim().replace(/^["']|["']$/g, '')
    }
  } catch {
    // fall through to process.env
  }
  return env
}

const ENV = loadEnv()
const apiKey = () => ENV.GOOGLE_API_KEY || process.env.GOOGLE_API_KEY || ''

interface Opts {
  model: string
  search: boolean
  system?: string
  maxTokens?: number
  thinkingLevel?: string
  json: boolean
  slug?: string
  temperature?: number | 'default'
}

/** Accepted Gemini 4 thinking levels. Carbon rejects MINIMAL, and only Neon and Hydrogen accept xhigh. */
const THINKING_LEVELS = new Set(['low', 'medium', 'high', 'xhigh'])
/** The reasoning level `--neon` uses when the caller leaves it unset. */
export const NEON_PIN_LEVEL = 'high'

export function parseArgs(argv: string[]): { opts: Opts; query: string } {
  // No default output cap. Gemini counts thinking against maxOutputTokens, so the old 2,048 default was spent on thought before a
  // word was written: `--neon` on a 32k-token audit returned 2,045 thought tokens and an empty answer (2026-11-19, Gauntlet ISC-505).
  const opts: Opts = { model: CROSS_VENDOR.geminiResearcher, search: true, json: false }
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--model': opts.model = argv[++i] ?? opts.model; break
      case '--carbon': opts.model = CROSS_VENDOR.carbon; break  // Carbon agent pin
      // Neon agent pin. Google's default level for Neon is high, where a long problem can spend the whole 65,536-token budget on
      // thinking and answer nothing, and the pin still names high, so the level is stated and never an API default; --thinking-level, before or after, still decides.
      case '--neon': opts.model = CROSS_VENDOR.neon; opts.thinkingLevel ??= NEON_PIN_LEVEL; break
      case '--no-search': opts.search = false; break
      case '--system': opts.system = argv[++i]; break
      case '--max-tokens': opts.maxTokens = Number(argv[++i]) || opts.maxTokens; break
      case '--thinking-level': { const v = argv[++i] ?? ''; if (!THINKING_LEVELS.has(v)) throw new Error(`--thinking-level takes low, medium, high or xhigh (got "${v}")`); opts.thinkingLevel = v; break }
      case '--json': opts.json = true; break
      case '--slug': opts.slug = argv[++i] ?? ''; break
      case '--temperature': { const v = argv[++i] ?? ''; if (v === 'default') { opts.temperature = 'default'; break } const n = Number(v); if (v === '' || !Number.isFinite(n) || n < 0 || n > 2) throw new Error(`--temperature takes a number from 0 to 2, or "default" for the API's own (got "${v}")`); opts.temperature = n; break }
      default:
        if (/^--?[^-\s]\S*$/.test(argv[i])) throw new Error('unknown flag ' + argv[i])
        rest.push(argv[i])
    }
  }
  if (isRetiredArgonModel(opts.model)) throw new Error(opts.model + ' is retired')
  return { opts, query: rest.join(' ').trim() }
}

/** The name an answer is kept under: the agent pin the model belongs to, else `gemini`. Pure. */
export function answerLane(model: string): string {
  return model === CROSS_VENDOR.neon ? 'neon' : model === CROSS_VENDOR.carbon ? 'carbon' : 'gemini'
}

interface Parsed { text: string; citations: string[]; raw: unknown; modelVersion?: string; outputTokens: number; thoughtTokens: number; finishReason?: string }
/** Per-call transport overrides: a deadline, a cancel signal, and a fetch a test can replace. */
interface CallDeps { timeoutMs?: number; signal?: AbortSignal; fetch?: typeof fetch }

/** The generationConfig for one call. maxOutputTokens is sent only when the caller set a cap. Pure. */
export function generationConfig(opts: Pick<Opts, 'maxTokens' | 'thinkingLevel' | 'temperature'>): Record<string, unknown> {
  return { ...(opts.maxTokens ? { maxOutputTokens: opts.maxTokens } : {}), ...(typeof opts.temperature === 'number' ? { temperature: opts.temperature } : {}), ...(opts.thinkingLevel ? { thinkingConfig: { thinkingLevel: opts.thinkingLevel } } : {}) }
}

/** The one-line stderr warning for an answer the model did not finish (any finishReason but STOP), else null. Pure. */
export function unfinishedWarning(finishReason?: string): string | null {
  return finishReason && finishReason !== 'STOP' ? `Warning: the answer may be incomplete: finishReason ${finishReason}` : null
}

/** Why a reply came back with no text, in the API's own words. Pure. */
export function emptyReplyReason(finishReason?: string, thoughtTokens = 0): string {
  if (finishReason === 'MAX_TOKENS') return `Gemini returned an empty response: finishReason MAX_TOKENS after ${thoughtTokens} thinking tokens, so thinking used the whole output budget. Lower --thinking-level or raise --max-tokens.`
  return `Gemini returned an empty response${finishReason ? `: finishReason ${finishReason}` : ''}`
}

/** The most hops one call may take: 1,048,576 tokens, the whole window, at Carbon's 32,768 a hop. */
export const MAX_HOPS = 32
/** The output budget a hard problem gets: Google's starting value for science, math and evaluation tools (long-decode guide). */
export const LONG_DECODE_MAX_TOKENS = 262_144

/**
 * One response from the hops of a continued reply, the way Google's SDK merges them: every part in order, every usage count
 * summed (each hop is billed), the first hop's prompt size kept as initialPromptTokenCount, the last hop's finishReason, and
 * no continuation token. Pure.
 */
export function mergeHops(hops: any[]): any {
  const last = hops[hops.length - 1]
  const usage: Record<string, unknown> = {}
  for (const h of hops) for (const [k, v] of Object.entries(h.usageMetadata ?? {})) {
    if (typeof v === 'number') usage[k] = (Number(usage[k]) || 0) + v
    else usage[k] ??= v
  }
  if (hops.length > 1) usage.initialPromptTokenCount = hops[0].usageMetadata?.promptTokenCount
  if (!last?.candidates?.length) return { ...last, ...(hops.length > 1 ? { usageMetadata: usage, hops: hops.length } : {}) }
  const { continuationToken: _token, ...cand } = last.candidates[0]
  const parts = hops.flatMap((h) => h.candidates?.[0]?.content?.parts ?? [])
  return { ...last, candidates: [{ ...cand, ...(parts.length ? { content: { ...cand.content, parts } } : {}) }, ...last.candidates.slice(1)], ...(Object.keys(usage).length ? { usageMetadata: usage } : {}), ...(hops.length > 1 ? { hops: hops.length } : {}) }
}

/** A thinking read can run ten minutes (65,536 tokens at about 110 a second), so the default deadline is fifteen. */
export const DEFAULT_TIMEOUT_MS = 900_000

/** The URLs a plan answer names, in order, once each. Pure. */
export function planCitations(text: string): string[] {
  return [...new Set((text.match(/https?:\/\/[^\s)\]>"']+/g) ?? []).map((u) => u.replace(/[.,;:]+$/, '')))]
}

async function gemini(query: string, opts: Opts, deps: CallDeps = {}, caller = 'GeminiSearch'): Promise<Parsed> {
  if (isRetiredArgonModel(opts.model)) throw new Error(opts.model + ' is retired')
  // The plan first (Router ISA F36). A test's injected fetch and
  // --json (the API's own raw response) stay on the key.
  let fallback: PlanFailure | undefined
  if (!deps.fetch && !opts.json) {
    const plan = await agyCall({ caller, model: opts.model, level: planLevel(opts.thinkingLevel), prompt: query, system: opts.system, search: opts.search, timeoutMs: deps.timeoutMs ?? Number(process.env.GEMINI_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS), signal: deps.signal })
    if (plan.served) return { text: opts.search ? plan.text.replace(/\n+\**Sources:?\**\s*\n[\s\S]*$/i, '').trim() : plan.text, citations: opts.search ? planCitations(plan.text) : [], raw: { runner: 'agy', model: plan.model, usage: plan.tokens }, modelVersion: plan.model, outputTokens: plan.tokens?.output ?? 0, thoughtTokens: plan.tokens?.reasoning_output ?? 0, finishReason: 'STOP' }
    fallback = plan
  } else if (!deps.fetch) fallback = { code: 'key-only', reason: "--json promises the API's own raw response" }
  const key = apiKey()
  if (fallback) {
    const blocked = keyBlockedReason(fallback)
    if (blocked) throw new Error(blocked)
    if (!key) throw new Error(`the Antigravity plan could not serve this (${fallback.reason}) and GOOGLE_API_KEY is not set`)
  }
  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: query }] }],
    generationConfig: generationConfig(opts),
  }
  // Google Search grounding is the entire reason this agent exists — a Gemini
  // answer without it is just another ungrounded model, not a third research
  // substrate. Opt-out is explicit.
  if (opts.search) body.tools = [{ google_search: {} }]
  if (opts.system) body.systemInstruction = { parts: [{ text: opts.system }] }

  // Key rides the x-goog-api-key header, never the URL (URLs leak to logs,
  // history, and referrers — PREFERENCES; fixed 2026-08-12).
  // One deadline for the whole call, however many hops it takes.
  const deadline = AbortSignal.timeout(deps.timeoutMs ?? Number(process.env.GEMINI_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS))
  let tokens: Tokens | null = null
  const post = async (continuationToken?: string): Promise<any> => {
    const res = await (deps.fetch ?? fetch)(`${API_BASE}/${opts.model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(continuationToken ? { ...body, continuationToken } : body),
      signal: deps.signal ? AbortSignal.any([deadline, deps.signal]) : deadline,
      // Disable Bun's fetch timeout so the configured deadline is the only timeout.
      timeout: false,
    } as RequestInit)
    // public issue #2776, @christauff: read the body as text first so a non-JSON 502/429 keeps its status; the error carries status and a body slice only, never the URL or headers.
    const rawBody = await res.text()
    let hop: any
    try { hop = JSON.parse(rawBody) } catch {
      throw new Error(`HTTP ${res.status}: non-JSON response: ${rawBody.slice(0, 200).replace(/\s+/g, ' ').trim()}`)
    }
    tokens = addTokens(tokens, geminiApiTokens(hop.usageMetadata))
    if (!res.ok || hop.error) throw new Error(hop.error?.message || `HTTP ${res.status}`)
    return hop
  }

  // Long decode. A Gemini 4 request returns at most 65,536 tokens of thinking plus answer (32,768 on Carbon), and a
  // reply that needs more ends `CONTINUATION` with a token: the same request sent again with that token carries on, up to
  // maxOutputTokens in all. This lets a model finish a reply that spans several hops (Gauntlet ISC-537).
  // Reuse the request, send only the newest token, and stop on any other finishReason.
  const started = Date.now()
  const hops: any[] = []
  try {
    hops.push(await post())
    for (let c = hops[0].candidates?.[0]; c?.finishReason === 'CONTINUATION' && c.continuationToken; c = hops[hops.length - 1].candidates?.[0]) {
      if (hops.length >= MAX_HOPS) throw new Error(`Gemini asked for more than ${MAX_HOPS} continuation hops`)
      hops.push(await post(c.continuationToken))
    }
  } finally {
    if (fallback) noteKeyCall(caller, opts.model, fallback.code, fallback.reason, Date.now() - started, tokens)
  }
  const data = mergeHops(hops)

  recordModelUse(data.modelVersion ?? opts.model, Number(data.usageMetadata?.candidatesTokenCount ?? 0), process.env, opts.thinkingLevel)
  const cand = data.candidates?.[0]
  const text = (cand?.content?.parts ?? [])
    .map((p: any) => p.text ?? '')
    .join('')
    .trim()

  // Grounding metadata carries the sources the answer actually used. Unverified
  // URLs are the #1 research failure mode, so surface them rather than letting
  // the model paraphrase sources it never cited.
  const chunks = cand?.groundingMetadata?.groundingChunks ?? []
  const citations: string[] = chunks
    .map((c: any) => c.web?.uri || c.retrievedContext?.uri)
    .filter((u: unknown): u is string => typeof u === 'string')

  return { text, citations: [...new Set(citations)], raw: data, modelVersion: typeof data.modelVersion === "string" ? data.modelVersion : undefined, outputTokens: Number(data.usageMetadata?.candidatesTokenCount ?? 0), thoughtTokens: Number(data.usageMetadata?.thoughtsTokenCount ?? 0), finishReason: cand?.finishReason }
}

/**
 * One plain text call for other tools (Inference.ts's google lane): search grounding off unless asked, no output cap
 * unless the caller sets one (thinking counts against it; the 32,000 default cut hard Council prompts, Gauntlet ISC-505),
 * and the model version Google reported handed back so the caller reports what ran. Throws on a missing key, a transport error or an API error.
 */
export async function geminiText(o: { caller?: string; model: string; system?: string; user: string; maxTokens?: number; search?: boolean; thinkingLevel?: string } & CallDeps): Promise<{ text: string; modelVersion?: string; outputTokens: number; finishReason?: string }> {
  const r = await gemini(o.user, { model: o.model, search: o.search ?? false, system: o.system, maxTokens: o.maxTokens, thinkingLevel: o.thinkingLevel, json: false }, { timeoutMs: o.timeoutMs, signal: o.signal, fetch: o.fetch }, o.caller)
  return { text: r.text, modelVersion: r.modelVersion, outputTokens: r.outputTokens, finishReason: r.finishReason }
}

async function main() {
  const argv = process.argv.slice(2)

  // Handle --help locally so it cannot become a billable API query.
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    process.exit(argv.length === 0 ? 1 : 0)
  }

  let parsed: ReturnType<typeof parseArgs>
  try { parsed = parseArgs(argv) } catch (error) {
    console.error('Error: ' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
  const opts = parsed.opts
  // A query of "-" is read from stdin, so a caller can pass a question byte for byte with no shell quoting in the way.
  const query = parsed.query === '-' ? (await Bun.stdin.text()).trim() : parsed.query

  // The slug is settled first: once it is valid, what an earlier run kept under it is cleared before any other way
  // this call can fail, so a missing key or an empty query never leaves an older answer to be read as this one.
  const badSlug = slugError(opts.slug)
  if (badSlug) {
    console.error(`${colors.red}Error: ${badSlug}${colors.reset}`)
    process.exit(1)
  }

  if (opts.slug) {
    try { await clearAnswer(opts.slug, answerLane(opts.model)) } catch (e: any) {
      console.error(`${colors.red}Error: ${e.message}${colors.reset}`)
      process.exit(1)
    }
  }

  // Without a key only the plan can serve, so the key is required only where the plan cannot run at all.
  if (!apiKey() && (opts.json || agyAllowed())) {
    console.error(`${colors.red}Error: GOOGLE_API_KEY not set in ~/.claude/.env${colors.reset}`)
    process.exit(1)
  }
  if (!query) {
    console.error(`${colors.red}Error: no query provided${colors.reset}`)
    console.error(USAGE)
    process.exit(1)
  }

  // Router ISA F46 (R433): a Neon or Carbon call shows on the SESSION line's minds chip, running while it is out and ok or
  // failed after, as Worker.ts records its lanes. Any other model, or no session, records nothing. Display only.
  const session = process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID
  const mind = session ? laneMind(answerLane(opts.model)) : null
  const note = (state: 'running' | 'ok' | 'failed'): void => {
    if (session && mind) try { state === 'running' ? recordMind(session, mind, state, undefined, process.pid) : endMind(session, mind, state, undefined, process.pid) } catch { /* the chip is display only */ }
  }
  note('running')
  let result: Parsed
  try {
    result = await gemini(query, opts)
  } catch (e: any) {
    note('failed')
    console.error(`${colors.red}Gemini API error: ${e.message}${colors.reset}`)
    process.exit(1)
  }
  note(runState('success', result.text))
  if (opts.slug && result.text) {
    // The file holds the model's words alone; the sources the API reported go beside it.
    const saved = await keepAnswer(opts.slug, answerLane(opts.model), result.text)
    const sourcesSaved = !(saved && result.citations.length) || (await keepAnswer(opts.slug, answerLane(opts.model), result.citations.join('\n') + '\n', 'sources'))
    if (!saved || !sourcesSaved) process.exitCode = EXIT_NOT_SAVED
  }

  if (opts.json) {
    console.log(JSON.stringify(result.raw, null, 2))
    return
  }

  if (!result.text) {
    console.error(`${colors.red}${emptyReplyReason(result.finishReason, result.thoughtTokens)}${colors.reset}`)
    process.exit(1)
  }

  const unfinished = unfinishedWarning(result.finishReason) // public PR #2932 / #2930, @mefsnef
  if (unfinished) console.error(unfinished)
  console.log(result.text)
  if (result.citations.length) {
    console.log(`\n${colors.bold}Sources${colors.reset}`)
    result.citations.forEach((u, i) => console.log(`${colors.dim}[${i + 1}]${colors.reset} ${colors.cyan}${u}${colors.reset}`))
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`${colors.red}${e?.message ?? e}${colors.reset}`)
    process.exit(1)
  })
}
