#!/usr/bin/env bun
/**
 * PerplexitySearch.ts - Perplexity Agent API web research client
 *
 * Real-time, grounded web research with inline citations via Perplexity's Agent API
 * (POST https://api.perplexity.ai/v1/agent; Sonar Chat Completions was retired).
 * Returns a synthesized answer plus a numbered citation list. Used by the Research
 * skill / PerplexityResearcher agent as the primary web-research tool. Other tools
 * import perplexityAgent() from here instead of calling the API themselves.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts --model perplexityPro "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts --model perplexityReasoning "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts --recency week "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts --system "You are a ..." "<query>"
 *   bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts --json "<query>"
 *
 * Models (lanes in models.ts CROSS_VENDOR; ids move there, never here):
 *   perplexity           Fast, grounded, real-time web (default)
 *   perplexityPro        Higher quality, deeper synthesis
 *   perplexityReasoning  Chain-of-thought reasoning + citations
 *
 * Options:
 *   --model <lane|id>  a models.ts lane (perplexity, perplexityPro, perplexityReasoning), a Sonar id
 *                      (mapped to an Agent API effort level), an effort word (fast|low|medium|high|xhigh),
 *                      or a provider/model id (sent with web_search on) (default: perplexity)
 *   --recency <span>   Freshness filter: hour | day | week | month | year
 *   --system <prompt>  Override the system prompt
 *   --max-tokens <n>   Cap output tokens (default: 2048)
 *   --json             Emit raw API JSON
 *
 * Environment:
 *   PERPLEXITY_API_KEY   Perplexity API key (required)
 *
 * Exit codes: 0 ok, 1 error (missing key, API failure, empty response)
 *
 * @author LifeOS System
 * @version 1.0.0.7
 */

import "./LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { readFileSync } from 'fs'
import { join } from 'path'
import { CROSS_VENDOR } from './models';
import { getClaudeDir } from './Paths'; // public issue #1974 @sabo961, PR #1918 @PigLardLord

const colors = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
}

// Load environment — mirrors the cross-vendor search-tool env convention
function loadEnv(): Record<string, string> {
  // Canonical .env is ~/.claude/.env — never $LIFEOS_CONFIG_DIR/.env, which
  // resolves to the dead ~/.claude/LIFEOS/.env path (public issue #1490).
  const envPath = join(getClaudeDir(), '.env')
  const env: Record<string, string> = {}
  try {
    const content = readFileSync(envPath, 'utf-8')
    for (const line of content.split('\n')) {
      const match = line.match(/^([^#=]+)=(.*)$/)
      if (match) env[match[1].trim()] = match[2].trim().replace(/^["']|["']$/g, '')
    }
  } catch {
    // ignore — fall back to process.env
  }
  return env
}

const DEFAULT_MODEL = CROSS_VENDOR.perplexity

// Perplexity ended Sonar Chat Completions (2026-09-27): /chat/completions now answers
// "Sonar is now the Agent API". Requests go to the Agent API (public issue #2610 and
// PR #2611, @pareidox). The URL is a constant on purpose: the bearer key may only ever
// be sent to Perplexity's own host, so there is no env or flag override for it.
export const PERPLEXITY_AGENT_URL = 'https://api.perplexity.ai/v1/agent'

// Sonar ids (still the models.ts lane values) map to an Agent API `effort` level, per
// docs.perplexity.ai/docs/agent-api/migrate-from-sonar/how-to. Effort levels search the
// web and cite inline by default. Any other id is a provider/model id, sent as `model`
// with the web_search tool switched on, since a direct model does not search by itself.
const SONAR_TO_EFFORT: Record<string, string> = {
  'sonar': 'fast', 'sonar-pro': 'fast',
  'sonar-reasoning': 'low', 'sonar-reasoning-pro': 'low',
  'sonar-deep-research': 'high',
}
const EFFORT_LEVELS = ['fast', 'low', 'medium', 'high', 'xhigh']

export function effortFor(model: string): string {
  return SONAR_TO_EFFORT[model] ?? (EFFORT_LEVELS.includes(model) ? model : '')
}

export interface AgentRequest { query: string; system?: string; model: string; maxTokens?: number; recency?: string }

export function agentRequestBody(r: AgentRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { input: r.query }
  if (r.system) body.instructions = r.system
  if (r.maxTokens) body.max_output_tokens = r.maxTokens
  const search: Record<string, unknown> = { type: 'web_search' }
  if (r.recency) search.filters = { search_recency_filter: r.recency }
  const effort = effortFor(r.model)
  if (effort) {
    body.effort = effort
    if (r.recency) body.tools = [search]
  } else {
    body.model = r.model
    body.tools = [search]
  }
  return body
}

export interface Parsed { content: string; citations: string[]; usage: any }

const citeId = (r: any) => Number(String(r?.id ?? '').match(/\d+$/)?.[0] ?? Number.MAX_SAFE_INTEGER)

export function parseAgentResponse(data: any): Parsed {
  const out: any[] = Array.isArray(data?.output) ? data.output : []
  const fromItems = out.filter(o => o?.type === 'message').flatMap(o => o.content ?? [])
    .filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text).join('')
  // Some Agent models leak internal citation tokens ("citeturn0search0", wrapped in
  // private-use characters); the [n] and link citations stay.
  const content = String(data?.output_text || fromItems || '')
    .replace(/ ?[-]*cite(?:[-]*turn\d+[a-z]+\d+)+[-]*/g, '')
    .replace(/ +\./g, '.').replace(/ +$/gm, '')
  const results: any[] = out.filter(o => o?.type === 'search_results').flatMap(o => o.results ?? [])
  results.sort((a, b) => citeId(a) - citeId(b))
  const citations = [...new Set(results.map(r => r?.url).filter((u): u is string => typeof u === 'string' && u.length > 0))]
  return { content: content.trim(), citations, usage: data?.usage ?? {} }
}

export async function perplexityAgent(apiKey: string, r: AgentRequest, timeoutMs = 120_000): Promise<Parsed> {
  const res = await fetch(PERPLEXITY_AGENT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Pplx-Integration': 'lifeos',
    },
    body: JSON.stringify(agentRequestBody(r)),
    signal: AbortSignal.timeout(timeoutMs),
  })
  // public issue #2776, @christauff: read the body as text first so a non-JSON 502/429 keeps its status; the error carries status and a body slice only, never the URL or headers.
  const rawBody = await res.text()
  let data: any
  try { data = JSON.parse(rawBody) } catch {
    throw new Error(`HTTP ${res.status}: non-JSON response: ${rawBody.slice(0, 200).replace(/\s+/g, ' ').trim()}`)
  }
  if (!res.ok || data.error) {
    throw new Error(typeof data.error === 'string' ? data.error : (data.error?.message || `HTTP ${res.status}`))
  }
  return parseAgentResponse(data)
}

function parseArgs(argv: string[]) {
  const opts = {
    model: DEFAULT_MODEL,
    recency: '',
    system: 'Be precise and concise. Include inline citations.',
    maxTokens: 2048,
    json: false,
  }
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--model') { const v = argv[++i]; opts.model = CROSS_VENDOR[v] ?? v }
    else if (a === '--recency') opts.recency = argv[++i]
    else if (a === '--system') opts.system = argv[++i]
    else if (a === '--max-tokens') opts.maxTokens = parseInt(argv[++i], 10) || opts.maxTokens
    else rest.push(a)
  }
  return { opts, query: rest.join(' ').trim() }
}

const USAGE = `Usage: bun ~/.claude/LIFEOS/TOOLS/PerplexitySearch.ts [options] "<query>"

Options:
  --model <name>     perplexity | perplexityPro | perplexityReasoning (models.ts lanes; default: perplexity)
  --recency <span>   hour | day | week | month | year      (bias toward fresh sources)
  --json             machine-readable output
  -h, --help         this message — costs nothing, sends no request`

async function main() {
  const argv = process.argv.slice(2)

  // Handle usage locally so help and health checks never make a billed API call.
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    process.exit(argv.length === 0 ? 1 : 0)
  }

  const { opts, query } = parseArgs(argv)
  const API_KEY = process.env.PERPLEXITY_API_KEY || loadEnv().PERPLEXITY_API_KEY

  if (!API_KEY) {
    console.error(`${colors.red}Error: PERPLEXITY_API_KEY not set in ~/.claude/.env${colors.reset}`)
    process.exit(1)
  }
  if (!query) {
    console.error(`${colors.red}Error: no query provided${colors.reset}`)
    console.error(USAGE)
    process.exit(1)
  }

  let result: Parsed
  try {
    result = await perplexityAgent(API_KEY, { query, system: opts.system, model: opts.model, maxTokens: opts.maxTokens, recency: opts.recency })
  } catch (e: any) {
    console.error(`${colors.red}Perplexity API error: ${e.message}${colors.reset}`)
    process.exit(1)
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (!result.content) {
    console.error(`${colors.red}Error: empty response from Perplexity${colors.reset}`)
    process.exit(1)
  }

  console.log(result.content)
  if (result.citations.length) {
    console.log(`\n${colors.dim}Sources:${colors.reset}`)
    result.citations.forEach((u, i) => console.log(`${colors.dim}[${i + 1}]${colors.reset} ${u}`))
  }
}

if (import.meta.main) main()
