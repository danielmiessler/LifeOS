#!/usr/bin/env bun
/**
 * GrokQuery.ts - xAI Grok chat-completions client
 *
 * Invocation path for the Grok agent (agents/Grok.md). OpenAI-compatible
 * chat completions against api.x.ai; model defaults from CROSS_VENDOR.grok
 * in models.ts so the pin has one home.
 *
 * This client sends prompts to xAI. Check the installation's data-sharing policy
 * before submitting a prompt, and keep credential values out of the prompt.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/GrokQuery.ts "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/GrokQuery.ts --model <grok id> "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/GrokQuery.ts --json "<query>"
 *
 * Options:
 *   --model <id>       Grok model id (default: CROSS_VENDOR.grok)
 *   --system <prompt>  Prepend a system instruction
 *   --max-tokens <n>   Cap output tokens (default: 2048)
 *   --timeout-s <n>    Request deadline in seconds (default: 240)
 *   --json             Emit raw API JSON
 *   -h, --help         Usage — costs nothing, sends no request
 *
 * Environment:
 *   XAI_API_KEY         xAI API key — direct api.x.ai. The only route: a broker
 *                       adds a party between us and xAI, so there is no fallback.
 *
 * The client checks user and system prompt text for known credential value shapes before making a request.
 *
 * Exit codes: 0 ok, 1 error (missing key, API failure, empty response)
 *
 * @author LifeOS System
 * @version 2.0.1.2
 */

import "./LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { readFileSync } from 'fs'
import { join } from 'path'
import { CROSS_VENDOR } from './models'
import { recordModelUse } from "./lib/ModelUse";
import { clearAnswer, EXIT_NOT_SAVED, keepAnswer, slugError } from "./lib/AnswerFile";
import { endMind, laneMind, recordMind, runState } from "../ROUTER/Minds";
import { getClaudeDir } from './Paths'; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { labeledCredential, SECRET_VALUE_SHAPES } from "../../hooks/lib/egress-shapes";

const colors = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', cyan: '\x1b[36m',
}

const XAI_URL = 'https://api.x.ai/v1/chat/completions'

const USAGE = `Usage: bun ~/.claude/LIFEOS/TOOLS/GrokQuery.ts [options] "<query>"

Never put a secret value (key, token, password) in a prompt (see file header).

Options:
  --model <id>       Grok model id (default: ${CROSS_VENDOR.grok})
  --system <prompt>  Prepend a system instruction
  --max-tokens <n>   Cap output tokens (default: 2048)
  --timeout-s <n>    Request deadline in seconds (default: 240)
  --json             Emit raw API JSON
  --slug <slug>      Save the answer, exactly as returned, to MEMORY/WORK/<slug>/grok-final.txt (path on stderr);
                     exit 3 when the answer printed but did not save
  --temperature <n|default>  Sampling temperature (default 0.2); "default" leaves it to the API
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


export interface Opts {
  model: string
  system?: string
  maxTokens: number
  timeoutS: number
  json: boolean
  slug?: string
  temperature?: number | 'default'
}

function parseArgs(argv: string[]): { opts: Opts; query: string } {
  const opts: Opts = { model: CROSS_VENDOR.grok, maxTokens: 2048, timeoutS: 240, json: false }
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--model': opts.model = argv[++i] ?? opts.model; break
      case '--system': opts.system = argv[++i]; break
      case '--max-tokens': { const n = Number(argv[++i]); if (!Number.isInteger(n) || n <= 0) throw new Error('--max-tokens takes a positive whole number'); opts.maxTokens = n; break }
      case '--timeout-s': { const n = Number(argv[++i]); if (!Number.isFinite(n) || n <= 0 || n > 86_400) throw new Error('--timeout-s takes a positive number of seconds, a day at most'); opts.timeoutS = n; break }
      case '--json': opts.json = true; break
      case '--slug': opts.slug = argv[++i] ?? ''; break
      case '--temperature': { const v = argv[++i] ?? ''; if (v === 'default') { opts.temperature = 'default'; break } const n = Number(v); if (v === '' || !Number.isFinite(n) || n < 0 || n > 2) throw new Error(`--temperature takes a number from 0 to 2, or "default" for the API's own (got "${v}")`); opts.temperature = n; break }
      default: rest.push(argv[i])
    }
  }
  return { opts, query: rest.join(' ').trim() }
}

export interface Parsed { text: string; model: string; raw: unknown }

/**
 * The minds-chip note for one Grok call (Router ISA F49, R505): running while the call is out, ok or failed after. No
 * session records nothing. A caller that is one seat of a larger run sets LIFEOS_MIND_CHIP=off (a council shows as its
 * own chip), and the call still counts as model use. Display only, so it never throws.
 */
export function mindNoter(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid, dir?: string): (state: 'running' | 'ok' | 'failed') => void {
  const session = env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID
  const mind = session && env.LIFEOS_MIND_CHIP !== 'off' ? laneMind('grok') : null
  return (state) => {
    if (session && mind) try { state === 'running' ? recordMind(session, mind, state, dir, pid) : endMind(session, mind, state, dir, pid) } catch { /* the chip is display only */ }
  }
}

/** One call with its chip note around it: running before the request leaves, then ok for an answer that says something and failed for an empty one or an error. */
export async function noted(note: (state: 'running' | 'ok' | 'failed') => void, call: () => Promise<Parsed>): Promise<Parsed> {
  note('running')
  let result: Parsed
  try { result = await call() } catch (e) { note('failed'); throw e }
  note(runState('success', result.text))
  return result
}

/** One request to xAI. `deps` exists for tests: the fetch to call and the model-use recorder. */
export async function grok(query: string, opts: Opts, key: string, deps: { fetchImpl?: typeof fetch; record?: typeof recordModelUse } = {}): Promise<Parsed> {
  const messages: Array<{ role: string; content: string }> = []
  if (opts.system) messages.push({ role: 'system', content: opts.system })
  messages.push({ role: 'user', content: query })

  const model = opts.model

  const res = await (deps.fetchImpl ?? fetch)(XAI_URL, {
    method: 'POST',
    // Auth rides the header, never the URL (URLs leak to logs and history).
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`,
    },
    // The caller's deadline (default 4 minutes; the Gauntlet passes its own). Bun's fetch otherwise drops a request that
    // receives no bytes for about five minutes, and a non-streaming call is silent until the model finishes (Router R206).
    signal: AbortSignal.timeout(opts.timeoutS * 1000),
    timeout: false,
    body: JSON.stringify({
      model,
      messages,
      max_completion_tokens: opts.maxTokens,
      ...(opts.temperature === 'default' ? {} : { temperature: opts.temperature ?? 0.2 }),
    }),
  })

  // public issue #2776, @christauff: read the body as text first so a non-JSON 502/429 keeps its status; the error carries status and a body slice only, never the URL or headers.
  const rawBody = await res.text()
  let data: any
  try { data = JSON.parse(rawBody) } catch {
    throw new Error(`HTTP ${res.status}: non-JSON response: ${rawBody.slice(0, 200).replace(/\s+/g, ' ').trim()}`)
  }
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || data.error || `HTTP ${res.status}`)
  }

  ;(deps.record ?? recordModelUse)(data.model ?? opts.model, Number(data.usage?.completion_tokens ?? 0))
  const text = (data.choices?.[0]?.message?.content ?? '').trim()
  // Report the model the API says actually ran, not the one we asked for —
  // a silent server-side substitution should be visible to the caller.
  return { text, model: data.model ?? opts.model, raw: data }
}

async function main() {
  const argv = process.argv.slice(2)

  // --help must NEVER reach the API (same rule as GeminiSearch.ts and
  // PerplexitySearch.ts, where an unguarded --help was billed as a live call).
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    process.exit(argv.length === 0 ? 1 : 0)
  }

  const parsed = parseArgs(argv)
  const opts = parsed.opts
  // A query of "-" is read from stdin, so a caller can pass a question byte for byte with no shell quoting in the way.
  const query = parsed.query === '-' ? (await Bun.stdin.text()).trim() : parsed.query

  // Usage errors come before anything that can reach the network: a bad slug or an empty query costs no call.
  const badSlug = slugError(opts.slug)
  if (badSlug) {
    console.error(`${colors.red}Error: ${badSlug}${colors.reset}`)
    process.exit(1)
  }
  if (opts.slug) {
    try { await clearAnswer(opts.slug, 'grok') } catch (e: any) {
      console.error(`${colors.red}Error: ${e.message}${colors.reset}`)
      process.exit(1)
    }
  }
  if (!query) {
    console.error(`${colors.red}Error: no query provided${colors.reset}`)
    console.error(USAGE)
    process.exit(1)
  }

  if ([query, opts.system ?? ""].some((text) => labeledCredential(text) || SECRET_VALUE_SHAPES.some((shape) => shape.test(text)))) {
    console.error("Error: credential-shaped text in Grok prompt. No request sent.")
    process.exit(1)
  }
  const key = loadEnv().XAI_API_KEY || process.env.XAI_API_KEY || ''
  if (!key) {
    console.error(`${colors.red}Error: XAI_API_KEY not set in ~/.claude/.env${colors.reset}`)
    process.exit(1)
  }
  try { const z = await import('./XaiZdr'); if (z.needsRefresh()) await z.check(key) } catch {}

  let result: Parsed
  try {
    result = await noted(mindNoter(), () => grok(query, opts, key))
  } catch (e: any) {
    console.error(`${colors.red}Grok API error: ${e.message}${colors.reset}`)
    process.exit(1)
  }
  if (opts.slug && result.text && !(await keepAnswer(opts.slug, 'grok', result.text))) process.exitCode = EXIT_NOT_SAVED

  if (opts.json) {
    console.log(JSON.stringify(result.raw, null, 2))
    return
  }

  if (!result.text) {
    console.error(`${colors.red}Grok returned an empty response${colors.reset}`)
    process.exit(1)
  }

  console.log(result.text)
  console.log(`${colors.dim}model: ${result.model} · route: xai direct${colors.reset}`)
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`${colors.red}${e?.message ?? e}${colors.reset}`)
    process.exit(1)
  })
}
