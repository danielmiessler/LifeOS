// UpgradeFanout — the Upgrade skill's source sweep, as a script.
//
// Each source gets its own lane with a deadline so slow sources cannot hold the sweep.
// Here the deadline, the fail-open behaviour and the return shape are code.
// Findings come back as data; the report is still written by the DA, because
// the Upgrade output format is a voice contract and a script can't hold it.
//
// The workflow sandbox exposes agent, parallel, pipeline, phase, log, workflow, and timers.
// It has no AbortSignal. Date.now() and Math.random() throw.
//
// Invoked by: skills/Upgrade/Intents/Upgrade.md
// Thinking lane: the caller passes `thinking`, the output of `bun LIFEOS/TOOLS/models.ts thinking` (fable while the Fable
// budget has room, else opus). A script cannot import models.ts. A source's own model or agentType wins over it; with no
// `thinking` the sweep runs on opus, the closed-budget value.

export const meta = {
  name: 'UpgradeFanout',
  description: 'Sweep every Upgrade source in parallel and return structured findings',
  phases: [
    { title: 'Collect', detail: 'one agent per source family, fail-open on a deadline' },
    { title: 'Ground', detail: 'inventory what LifeOS already has, for prior-status tags' },
  ],
}

// ── input ──────────────────────────────────────────────────────────────────
// The runtime can pass args as a JSON string. Parse it before checking the sources.
// Throw on an invalid payload so an empty sweep cannot be mistaken for success.
// If it recurs, keep the briefs small or inline them in a session copy of this script.
const input = (() => {
  let v = args
  for (let i = 0; i < 3 && typeof v === 'string'; i++) {
    try { v = JSON.parse(v) } catch (e) {
      throw new Error(`UpgradeFanout: args arrived as a string that does not parse (${String(e).slice(0, 120)}); length ${v.length}, head ${JSON.stringify(v.slice(0, 120))}`)
    }
  }
  return v || {}
})()

// ── deadline ───────────────────────────────────────────────────────────────
// Fail-open is the whole point: a slow source degrades coverage, it never
// stalls the run.
const DEADLINE_MS = input.deadlineMs || 4 * 60 * 1000

async function withDeadline(promise, label) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __timedOut: true, label }), DEADLINE_MS)
  })
  const result = await Promise.race([promise, timeout])
  clearTimeout(timer)
  return result
}

// ── schemas ────────────────────────────────────────────────────────────────
// Evidence is required by the type rather than requested in the prose. An
// agent cannot return a technique without quoting the thing it came from.
const FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    source: { type: 'string', description: 'the source family this agent swept' },
    items: {
      type: 'array',
      description: 'one entry per extractable technique; empty when there is nothing',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          source_ref: { type: 'string', description: 'version, URL, or creator @ MM:SS' },
          quote: { type: 'string', description: 'verbatim quote or code block, never a summary' },
          technique: { type: 'string', description: 'what it does, at most two sentences' },
          judgment: { type: 'string', description: 'adoptable technique, or bugfix/noise' },
        },
        required: ['title', 'source_ref', 'quote', 'technique', 'judgment'],
      },
    },
    skipped: {
      type: 'array',
      description: 'sources checked with nothing extractable, and why',
      items: {
        type: 'object',
        properties: { what: { type: 'string' }, why: { type: 'string' } },
        required: ['what', 'why'],
      },
    },
    state_updates: {
      type: 'string',
      description: 'ids/versions seen this run, for the seen-state files; empty string if none',
    },
  },
  required: ['source', 'items', 'skipped', 'state_updates'],
}

const GROUNDING_SCHEMA = {
  type: 'object',
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          verdict: { type: 'string', description: 'YES, NO, PARTIAL, or DISCUSSED' },
          evidence: { type: 'string', description: 'file:line citations, never recall' },
        },
        required: ['question', 'verdict', 'evidence'],
      },
    },
    rejected_ideas: { type: 'array', items: { type: 'string' } },
    open_upgrade_claims: { type: 'array', items: { type: 'string' } },
  },
  required: ['answers', 'rejected_ideas', 'open_upgrade_claims'],
}

// ── sources ────────────────────────────────────────────────────────────────
// Caller supplies the briefs so the skill stays the single source of truth for
// what each source is and how it is fetched. Lanes follow PREFERENCES
// § Model selection. A source may carry `agentType` (a roster agent such as a
// web-capable researcher on the OpenAI lane); the schema still binds its
// return. `model` is the Claude-tier fallback for a source with no agentType.
const THINKING = String(input.thinking || 'fable')
const sources = input.sources || []
const groundingBrief = input.groundingBrief

if (!sources.length) {
  log('no sources supplied — pass {sources:[{key,model,prompt}], groundingBrief} as args')
  return { findings: [], coverage: [], grounding: null }
}

// ── collect ────────────────────────────────────────────────────────────────
log(`sweeping ${sources.length} source families, ${Math.round(DEADLINE_MS / 1000)}s deadline`)

const collected = await parallel(
  sources.map((s) => () =>
    withDeadline(
      agent(s.prompt, {
        label: `source:${s.key}`,
        phase: 'Collect',
        schema: FINDINGS_SCHEMA,
        ...(s.agentType ? { agentType: s.agentType } : { model: s.model || THINKING }),
      }),
      s.key,
    ),
  ),
)

const grounding = groundingBrief
  ? await withDeadline(
      agent(groundingBrief, {
        label: 'grounding',
        phase: 'Ground',
        schema: GROUNDING_SCHEMA,
        model: THINKING,
      }),
      'grounding',
    )
  : null

// ── shape the return ───────────────────────────────────────────────────────
// Coverage is reported honestly: a source that timed out or died says so,
// so the report's Sources Processed line cannot silently claim full coverage.
const coverage = []
const findings = []

collected.forEach((result, i) => {
  const key = sources[i].key
  if (!result) {
    coverage.push({ source: key, status: 'failed' })
  } else if (result.__timedOut) {
    coverage.push({ source: key, status: 'timed out' })
  } else {
    coverage.push({
      source: key,
      status: 'ok',
      techniques: result.items.length,
      skipped: result.skipped.length,
    })
    findings.push(result)
  }
})

const degraded = coverage.filter((c) => c.status !== 'ok')
if (degraded.length) {
  log(`degraded coverage: ${degraded.map((c) => `${c.source} (${c.status})`).join(', ')}`)
}

const groundingOut = grounding && grounding.__timedOut ? null : grounding
if (groundingBrief && !groundingOut) {
  log('grounding leg did not deliver — prior-status tags must be gathered inline')
}

return {
  findings,
  coverage,
  grounding: groundingOut,
  totals: {
    sources_ok: coverage.filter((c) => c.status === 'ok').length,
    sources_degraded: degraded.length,
    techniques: findings.reduce((n, f) => n + f.items.length, 0),
    skipped: findings.reduce((n, f) => n + f.skipped.length, 0),
  },
}
