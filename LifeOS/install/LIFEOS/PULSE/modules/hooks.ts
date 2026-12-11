/**
 * Pulse Module: Hook Validation Server
 *
 * Extracted from pulse.ts inline code.
 * Validates skill and agent tool calls via HTTP hooks.
 */

// ── Types ──

export interface HooksConfig {
  enabled: boolean
  blocked_skills?: string[]
}

interface HookStats {
  requests: number
  skillGuard: { total: number; blocked: number; passed: number }
  agentGuard: { total: number; warned: number; passed: number }
}

// ── State ──

const stats: HookStats = {
  requests: 0,
  skillGuard: { total: 0, blocked: 0, passed: 0 },
  agentGuard: { total: 0, warned: 0, passed: 0 },
}

let blockedSkills = ["keybindings-help"]
const FAST_AGENT_TYPES = ["Explore"]
const FAST_MODELS = ["sonnet"]

// ── Init ──

export function startHooks(config: HooksConfig): void {
  if (config.blocked_skills) {
    blockedSkills = config.blocked_skills
  }
}

// ── Route Handler ──

export async function handleHooksRequestAsync(req: Request, pathname: string): Promise<Response | null> {
  if (req.method !== "POST") return null

  try {
    const body = await req.json()

    if (pathname === "/hooks/skill-guard") {
      return handleSkillGuard(body)
    }

    if (pathname === "/hooks/agent-guard") {
      return handleAgentGuard(body)
    }

    return null
  } catch {
    stats.requests++
    return new Response("", { status: 200 }) // Fail open
  }
}

// ── Skill Guard ──

function handleSkillGuard(body: { tool_input?: { skill?: string } }): Response {
  stats.requests++
  stats.skillGuard.total++
  const skillName = (body.tool_input?.skill || "").toLowerCase().trim()

  if (blockedSkills.includes(skillName)) {
    stats.skillGuard.blocked++
    return Response.json({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `BLOCKED: "${skillName}" is a known false-positive skill triggered by position bias. The user did NOT ask about keybindings. Continue with the ACTUAL task the user requested.`,
      },
    })
  }

  stats.skillGuard.passed++
  return new Response("", { status: 200 })
}

// ── Agent Guard ──

function handleAgentGuard(body: {
  tool_input?: { run_in_background?: boolean; subagent_type?: string; model?: string; prompt?: string; description?: string; name?: string }
}): Response {
  stats.requests++
  stats.agentGuard.total++
  const ti = body.tool_input || {}

  if (FAST_AGENT_TYPES.includes(ti.subagent_type || "") || FAST_MODELS.includes(ti.model || "")) {
    stats.agentGuard.passed++
    return new Response("", { status: 200 })
  }

  if (ti.run_in_background === true) {
    stats.agentGuard.passed++
    const name = ti.description || ti.name || ti.subagent_type || "unknown"
    return Response.json({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        additionalContext: `WATCHDOG: Background agent "${name}" launching. If not already running, start an agent watchdog Monitor:\nMonitor({ description: "Agent watchdog", timeout_ms: 1800000, command: "bun $HOME/.claude/LIFEOS/TOOLS/AgentWatchdog.ts" })\nMonitor watches end at 30 minutes; when the deadline notice arrives, re-arm the same call.`,
        // Monitor watches end at their deadline, so the notice asks for a re-arm.
        // public issue #2226, @cristbc
      },
    })
  }

  if (/##\s*Scope[\s\S]*?Timing:\s*FAST/i.test(ti.prompt || "")) {
    stats.agentGuard.passed++
    return new Response("", { status: 200 })
  }

  stats.agentGuard.warned++
  return Response.json({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "Foreground agent warning",
      additionalContext: `WARNING: Foreground agent "${ti.description || ti.subagent_type || "unknown"}" — consider run_in_background: true`,
    },
  })
}

// ── Health ──

export function hooksHealth(): { status: string; stats: HookStats } {
  // Spreading `stats` at the top level put requests/skillGuard/agentGuard
  // alongside `status` instead of under `stats`, so the returned object never
  // matched the declared type and the health payload carried no `stats` key at
  // all. The inner spread is deliberate: it hands back a snapshot rather than a
  // live reference to the mutable counters.
  // public issue #1765, @xmasyx
  return { status: "ok", stats: { ...stats } }
}
