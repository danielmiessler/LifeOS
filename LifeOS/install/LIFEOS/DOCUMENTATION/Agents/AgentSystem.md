---
version: 1.0.14.5
---

# LifeOS Agent System

> Agents are how the LifeOS parallelizes the hill-climb. One DA fronts the system (thesis: `../LifeOs/LifeOsThesis.md`), but closing a current→ideal-state gap often takes many hands — research fanned out, code written, work audited cross-vendor. Which lane takes which work is PREFERENCES § Routing; this doc covers how agents are dispatched, the two tracks, and the builder contract every subagent works to.

## What the Agents system is for

Each outside model we use gets one agent file that reaches its own vendor; asking a model by name brings back its own words; and work handed over runs on the right agents, inline or with a team built from its ISA, with every run visible in Pulse.

| Part | What it is | Where |
|---|---|---|
| Agent files | One per non-Anthropic model or role: pinned model, `tools:` allowlist, outcome-first contract. Anthropic tiers run natively through the Agent tool's `model` and `effort` | `agents/*.md`, § Named Agents, § Builder contract |
| Model lanes | A deterministic tool per vendor that reaches it and saves what came back: `Worker.ts` (codex workers, and Google workers on agy with the Gemini CLI as the key fallback where Router R450 allows it; each harness's flags, models and limits: `LIFEOS/DOCUMENTATION/Agents/Harnesses/`), `GeminiSearch.ts`, `GrokQuery.ts`, `LocalModel.ts` (Qwen, Nemotron and Inkling on Fleet's own hosts) | `LIFEOS/TOOLS/` |
| Tracks | Native by default; the Team track (a lead, builders composed from the ISA, a prover) when {{PRINCIPAL_NAME}} asks | § Tracks |
| Visibility | Every run, Native or Team, vendor runs included, read from the harness's own record and shown in Pulse `/agents` | § Tracks |
| Who runs what | Lane choice and effort are {{PRINCIPAL_NAME}}'s preferences | PREFERENCES § Routing |

**Three distinct agent systems exist; never confuse them.**

---

## 🚨 THREE AGENT SYSTEMS — CRITICAL DISTINCTION

LifeOS has three agent systems that serve different purposes. Confusing them causes routing failures.

| System | What It Is | When to Use | Has Unique Voice? |
|--------|-----------|-------------|-------------------|
| **Agent Tool Subagent Types** | Built-in types plus file-backed agents in `agents/` (Explore, Plan, general-purpose, Astra, Fable, the researchers); Opus, Sonnet and Haiku run as general-purpose with `model` set | Internal workflow use ONLY | No |
| **Named Agents** | The file-backed agents in `agents/`: each one a pinned model, a `tools:` allowlist and an outcome-first contract | Recurring lanes (builders, reviewers, cross-vendor reads) | No — voice is the DA's |
| **Custom Agents** | Agents composed as inline briefs (role/perspective/voice written into the prompt), launched with `general-purpose` | When user says "custom agents" | Yes (described in the brief) |

---

## 🚫 FORBIDDEN PATTERNS

> **Note:** `Architect`, `Designer`, and `Engineer` were retired as agent types, and so was the old `Agents` composition skill (`ComposeAgent`/`Traits.yaml`). Don't reach for a bare static built-in `subagent_type` when the user asks for custom agents — write a distinct inline brief per agent and launch with `general-purpose`.

**When user says "custom agents":**

```typescript
// ❌ WRONG - a bare static built-in subagent_type is NOT a custom agent
Agent({ subagent_type: "<static built-in type>", prompt: "..." })

// ✅ RIGHT - one distinct inline brief per agent, launched with general-purpose
//   (role, perspective, and voice written straight into the prompt)
Agent({ subagent_type: "general-purpose", prompt: "You are a <role> arguing from a <perspective> angle. …" })

// ❌ WRONG - "specialized agents to brainstorm", you reach for bare static types
Agent({ subagent_type: "<static built-in type>", prompt: "Brainstorm UI ideas..." })

// ✅ RIGHT - a topic-specific brief per perspective (as RedTeam does)
Agent({ subagent_type: "general-purpose", prompt: "You are a skeptical UX critic. Brainstorm UI ideas, then attack your own. …" })
```

---

## Routing Rules

### The Word "Custom" Is the Trigger

| User Says | Action | Implementation |
|-----------|--------|----------------|
| "**custom agents**", "spin up **custom** agents" | Inline brief per agent | Write each brief, launch with `Agent({ subagent_type: "general-purpose", prompt: "<brief>" })` |
| "agents", "**specialized agents**", "launch agents", "parallel agents" | Inline briefs, one per perspective | `Agent({ subagent_type: "general-purpose", prompt: "<brief>" })` — batch in one message |
| "research X", "investigate Y" | Research skill | `Skill("Research")` → appropriate researcher agents |
| "use CodexResearcher", "ask Neon to build it" | Named agent | That agent's subagent_type |
| (Which model or vendor takes a piece of work) | PREFERENCES § Routing, the only statement of routing policy (RouterSystem.md) | An Anthropic model: `Agent({ subagent_type: "general-purpose", model, effort })`, or `"Fable"` / `"FableThink"` when read-only must be enforced. Another vendor: `bun ~/.claude/LIFEOS/TOOLS/Worker.ts <astra\|neon\|carbon> --slug <slug> --cwd <dir> [--mode audit]` (`sol` only when {{PRINCIPAL_NAME}} names Sol) in the background, read from `<slug>/<lane>-result.json` (Agents ISA F10) |
| (Claude Code hooks, settings, commands, MCP, agents, API) | Claude Code Guide | `Agent({ subagent_type: "claude-code-guide" })` — verify latest features before implementing |

### Custom Agent Creation Flow

When the user requests custom agents, compose each one as an **inline brief** — role, stance, and voice written straight into the prompt — and launch with `general-purpose`. There is no composition tool; RedTeam builds its agents this way (topic-specific briefs, never bare built-in types). Council is the deliberate exception: its members share one brief and differ only by lab, launched by `skills/Council/Tools/Council.ts`.

1. **Write a distinct brief per agent** — role, perspective, and the specific angle it argues from, directly in the prompt text
2. **Launch each** with `Agent({ subagent_type: "general-purpose", prompt: "<brief>" })`, batched in one message for parallelism
3. **Name siblings in every brief when tasks overlap.** Give each agent a `name`, list the other names in its brief, and say: message a sibling with `SendMessage` when your task overlaps theirs or you need a fact they hold, instead of guessing or returning early. The tool exists; agents only use it when the brief names who to reach. Sibling communication gives a blocked agent a way to get missing facts without stalling the whole team.
4. **Voice results** in the brief's described voice if voice output is wanted

```ts
// Example: 3 custom research agents, each a different inline brief
Agent({ subagent_type: "general-purpose", prompt: "You are an enthusiastic, exploratory researcher. …" })
Agent({ subagent_type: "general-purpose", prompt: "You are a skeptical, systematic researcher. …" })
Agent({ subagent_type: "general-purpose", prompt: "You are an analytical, synthesizing researcher. …" })
```

---

## ⚠️ Agent Tool Subagent Types — INTERNAL WORKFLOW USE ONLY

**These are NOT for user-requested custom/specialized agents.** When the user asks for specialized agents, custom agents, or agents with unique perspectives, write an inline brief and launch with `general-purpose` (as RedTeam does). See Routing Rules above.

These are the types available to the **Agent** tool — built-ins plus the file-backed agents in `~/.claude/agents/`. The dispatch tool is `Agent(...)`; the older `Task(...)` call is retired and blocked by the `/ic` `retired-tokens` gate.

| Subagent Type | Purpose | When Used |
|---------------|---------|-----------|
| `general-purpose` | Custom agents via inline brief; code/design/architecture work with a role brief in the prompt | Parallel work with task-specific prompts (the `Architect`/`Designer`/`Engineer` types were retired — use this with a brief) |
| `Explore` | Codebase exploration | Finding files, understanding structure |
| `Plan` | Implementation planning | Plan mode |
| Opus, Sonnet, Haiku | No agent file since 2026-11-20 (Agents F9): the Agent tool's own `model` and `effort` do what those files did, so a build or review on an Anthropic tier is `Agent({ subagent_type: "general-purpose", model: "opus" \| "sonnet" \| "haiku", effort })`. The rules the files carried reach every subagent as the § Builder contract. Fable and FableThink keep their files because their tool lists enforce read-only | Opus: judgment and production code, and the in-family second look when Fable has no budget. Sonnet: execution once the approach is set. Haiku: near-mechanical work at the low rung |
| `Astra` | OpenAI's flagship at high reasoning (lane `CROSS_VENDOR.astra`), run through `Worker.ts astra` on codex with an isolated home. `MODE: audit` (default) is read-only at two layers — the codex child's per-run read-only permissions profile plus Astra's contract; `MODE: build` (workspace-write) writes production code. `MODE: ask` (read-only) hands back Astra's own answer to a question. | A thinking mind beside Neon and Fable on judgment work, and the OpenAI lane for exact-spec builds, audits, second looks and exhaustive sweeps, by the install's routing preferences. Never reviews its own or a worker's build (that goes to Opus, or Fable on the principal's word) |
| `Fable` | Anthropic's top model (the `fable` alias at high effort; its `tools:` allowlist holds no editing tool), working to the § Builder contract like every subagent | Plans and architecture, design choices, a fix that failed twice, synthesis, and changes to doctrine or our systems when the work needs commands or the web (FableThink when it needs only reading); the in-family second look, and the scrutiny pass on super-sensitive work (public LifeOS releases, security boundaries, irreversible actions). On public-or-permanent work, run alongside a direct `Worker.ts astra --mode audit` call: Fable brings the in-family depth, Astra brings a different vendor's distribution |
| `Sol` | Codex worker on OpenAI's Sol (lane `CROSS_VENDOR.sol`; isolated codex home; wrapper pinned to `opus`, `tools: Bash`; on `sonnet` every dispatch was stopped by its safeguards, 2026-11-20), run through `Worker.ts` on the `sol` lane. `MODE: build` (default, workspace-write) returns a `WORKER REPORT` with the co-author trailer the commit carries. `MODE: audit` is read-only. `MODE: ask` (read-only) puts a question to Sol and hands back its answer as Sol wrote it | Out of routing since 2026-12-13: runs only when {{PRINCIPAL_NAME}} names Sol or a bench pins it. Never audits work Sol built |
| Effort on a Claude agent | The Agent tool's `effort` parameter (`low`, `medium`, `high`, `xhigh`, `max`; Claude Code 2.1.292) runs a subagent at the effort you ask for. It overrides the agent file's frontmatter `effort:` and survives resume. A route is the base agent (or, for Opus, Sonnet and Haiku, `general-purpose` with `model` set) plus an effort: `Agent({ subagent_type: "general-purpose", model: "opus", effort: "xhigh" })`. The six generated variant files (`OpusMedium`, `OpusXHigh`, `SonnetMedium`, `SonnetXHigh`, `FableHigh`, `HaikuMedium`) and their generator `AgentVariants.ts` were retired 2026-10-15. Their names survive only in old transcripts and logs, where `baseAgentOf` (`LIFEOS/TOOLS/models.ts`) maps each to its base agent, and an installed copy has the files moved aside on upgrade (`RETIREMENTS.json`) | Pass `effort` when the router names an effort other than the file's own (`effort: "xhigh"` for a binding max route). The effort range rule still holds: never below medium, never `max` (RouterSystem.md § effort) |
| `Carbon` / `Neon` | Google's Gemini 4 Carbon and Neon, each in four modes held identical by one shared block. Use `LIFEOS/TOOLS/GeminiSearch.ts` (`--carbon`, `--neon`) for a grounded read, `Worker.ts <lane> --mode audit` for a file-reading audit, `--mode ask` for a read-only question about files, and `Worker.ts <lane>` for a build (writing only inside `--cwd`). Each runs on agy under the Antigravity plan where the plan serves the model, and on the Gemini CLI with the key otherwise. Carbon builds run on Orchestrator (Carbon). Both harnesses use a Seatbelt profile that keeps credential stores unreadable (`Harnesses/Antigravity.md`, `Harnesses/GeminiCli.md`). Gemini 4 Argon is retired. Data classes per PREFERENCES § Model selection | Vendor panels and bake-offs, a cross-vendor second look, long-context reads (Neon), builds the DA hands to Google; which lane runs second opinions is PREFERENCES § Routing |
| `Grok` | `Grok` runs xAI's model through `LIFEOS/TOOLS/GrokQuery.ts`, from the brief alone (no files, tools or grounding), on the xAI key. Data classes per PREFERENCES § Model selection | A fourth lab's read on deep analysis where PREFERENCES § Routing places it, the Council's xAI seat (`Council.ts` calls the tool directly), the Research skill's Grok slot, and the principal's word. Never a build, a file audit or the deciding read on a technical call |
| `FableThink` | A lean Fable for one short planning or ruling brief: the `fable` alias at high effort, Read, Grep and Glob only, 8 turns at most, because the full Fable agent loads about 86k tokens before it reads anything. Brief it with the question, the proposed approach, the facts so far and the paths that matter | A plan before the work is built, or a ruling when stuck or in need of a verdict. Not for audits, exhaustive reads or anything that needs a command (Fable, or Astra in audit mode) |
| `Qwen` / `Inkling` | Side-lane agents; never a rung, never the audit, reasoning-of-record or second-look lane, never routed automatically. `Qwen` runs Qwen3.8-Flash-Next (`CROSS_VENDOR.local`) on the principal's own Ollama boxes through `LIFEOS/TOOLS/LocalModel.ts`; it runs only when the principal says to use the local lane, and the prompt never leaves the home network. `Inkling` runs Inkling 2 Mini (Fleet alias `inkling`; 26B parameters, 5.4B active, 1M context) through the same tool and under the same rule; Ollama serves it on Apple silicon only, and the lane sends it text only (Agents F13) | Special cases the principal names; Inkling's strengths are coding, agentic tool use and reading screens and documents |
| `claude-code-guide` | Claude Code knowledge (hooks, settings, slash commands, MCP, agent types, keybindings, IDE, Agent SDK, Claude API) | Any task involving Claude Code internals — freshness check before implementing |
| `ClaudeResearcher` | Academic/scholarly research via Claude WebSearch; query decomposition, what the findings mean as well as what they say | Research skill intents |
| `GeminiResearcher` | Multi-perspective research via `GeminiSearch.ts` (one grounded REST call per angle; agy and the Gemini CLI are the worker harnesses, not research tools); 3–10 angles, stress-tested conclusions. Research lane only | Research skill intents |
| `PerplexityResearcher` | Investigative research via `LIFEOS/TOOLS/PerplexitySearch.ts`; source credibility, evidence trail | Research skill intents |
| `CodexResearcher` | Technical/code research via `codex exec`, read-only sandbox + `web_search="live"` (model from `CROSS_VENDOR.codexResearcher` in models.ts) | Routed by the technical-question bullet in Research/Intents/Answer.md, or named |
| `Socrates` | Socratic tutor for students — teaches by asking, never gives the answer or writes the deliverable; its `tools:` allowlist is Read, Grep and Glob only. Public copy with install steps on the LifeOS website's `/agents` page. Not the standing-question ledger of the same name (`LIFEOS/SOCRATES/`, Pulse `/socrates`) — that is a subsystem; this is an Agent-tool type | Named by a parent or student ("help me with my homework without doing it"), or run as a whole session via `claude --agent Socrates` |

Subagents, whether launched through the Agent tool or as a Claude Code workflow lane, are held by native enforcement since 2026-10-24: the `SubagentShipGuard` hook and its release probe were retired, and `Hooks/HookSystem.md` § Native enforcement has the mapping. The shared `permissions.deny` and `ask` rules apply to them exactly as to the main session, and cover deploy commands, raw provider writes, purchases and inline legacy scripting. A Seatbelt profile around subagent Bash (`hooks/SubagentGitSandbox.hook.ts`) refuses writes to the private trees' `.git`, which covers `.git/hooks`, `.git/config` and commits in those trees. A subagent may push to a private remote only as far as the tree's `pre-push` allows. The main session still lands, ticks the ISA, pushes and deploys; that division is a rule for agent briefs, not a hook.

**No agent type above has a voice or persona.** Each file-backed agent is a pinned `model:`, a `tools:` allowlist (the restriction Claude Code enforces; `permissions:` in agent frontmatter is ignored) and an outcome-first contract (Agents ISA F8, 2026-11-20). Voice belongs to the DA.

---

## Named Agents

Named agents are the file-backed agents in `agents/`, listed in the table above. Each is a pinned model, a `tools:` allowlist and a contract that states outcomes and keeps only safety gates, verified gotchas, tool contracts and output formats. They carry no backstory, persona or voice: those cost tokens on every spawn and change no behavior. Text that must read the same in several agents sits between `<!-- SHARED:KEY -->` markers, and the `/ic` `agent-shared-blocks` check holds the copies identical.

---

## Asking a model

When the principal says "ask Neon", or asks any model by name, the principal wants that model's own opinion (2026-11-21, Agents ISA F12). The main session runs the ask itself, as one command with no Claude wrapper agent in between:

- The question goes from stdin to the model's lane tool with no model retyping it (most lane tools trim the blank space around it and change nothing else), and the bytes that arrived are kept in `<lane>-question.txt`. It is run from the install, with a task directory passed as `--cwd`: Bun reads the bunfig and .env of the directory it starts in. A wrapper agent retypes a question on the way in and an answer on the way out: on 2026-11-21 a Neon wrapper reworded and repunctuated Gemini's answer while calling it unedited.
- The main session shows it under the model's name before anything of its own. A lane that fails or answers nothing exits non-zero with the reason, and an answer left on the slug by an earlier run is cleared first.
- An answer shown exactly as the run saved it is never held as a voice draft: the Stop gate reads it as the model's words, because it arrived in tool output before anything the main session wrote carried it. A reworded answer is held like any draft (Agents ISA ISC-131).
- It travels apart from the question (`Worker.ts --style`), never inside it, and it governs form only.
- A question carrying a secret-shaped value is refused before anything is sent. Which data class may go to which vendor stays the caller's call (PREFERENCES § Model selection).

| Asked | What runs | Kept under `LIFEOS/MEMORY/WORK/<slug>/` |
|---|---|---|
| Neon and Carbon | `GeminiSearch.ts` on the question alone, grounded in Google Search unless `--no-search`; with `--cwd`, `Worker.ts <lane> --mode ask`, where the model opens files | `<lane>-final.txt`, and `<lane>-sources.txt` for a grounded read |
| Sol, Astra | `Worker.ts <lane> --mode ask`, in `--cwd` or an empty scratch directory | `sol-final.txt`, `astra-final.txt` |
| Grok | `GrokQuery.ts` | `grok-final.txt` |
| Qwen | `LocalModel.ts ask`, only on the principal's word | `local-final.txt` |
| Inkling | `LocalModel.ts ask --model inkling`, only on the principal's word | `local-final.txt` |
| Fable, FableThink, Opus, Sonnet, Haiku | The Agent tool: the agent is the model (Opus, Sonnet and Haiku as `general-purpose` with `model` set), so nothing sits between | The hand-back itself |

`Worker.ts --mode ask` (Router R321) is read-only and sends the question alone, where audit and build wrap the task in the worker brief. On a Google lane an ask is read-only through a Seatbelt profile that `GeminiProgress.ts` applies itself, before the CLI reads anything in the task directory, and it keeps its shell, so it can run `git show`; plan mode, which an audit uses, loads the CLI's planning prompt and has no shell (Router R341). An ask leaves sampling to the vendor's default (`--temperature default`).

**A worker run never ends empty-handed or unexplained (Agents ISA F18).** A run that reaches its `--timeout-ms` is stopped a little early, and the same conversation is asked for its findings so far in one short closing turn, on nothing wider than the run itself. The result then carries `verdict: "timeout"`, `partial: true`, that answer and a `reason`; `Worker.ts wait` passes the mark on, and `check-handback` refuses a hand-back that drops it. A partial answer is what the run had found by then, never a finished review. Every result that is not a success carries a `reason` in plain words (the vendor's own error, a stop by the caller's signal, the time limit), and a Google-lane run that fails on a passing service error is run once more on the time that is left. A run on a Fleet machine, a Claude Code run and the API-key fallback still end empty at their limit.

The named vendor agents (Neon, Astra, Grok and the rest) are for work a subagent has to carry: a Workflow lane, a panel seat, a build, an audit. Their contracts still hand back the model's words between `===== MODEL ANSWER =====` markers with `Wrapper notes` after, and an agent file is read when a session starts, so a contract change reaches them in the next session. The researcher agents (ClaudeResearcher, CodexResearcher, GeminiResearcher, PerplexityResearcher) are research roles, never opinion lanes: asking one runs its multi-angle research, and a model's opinion is asked of the model.
---

## Custom Agents (Inline Briefs)

Custom agents are composed on the fly by writing an **inline brief** into the prompt — no tool, no registry. The trait vocabulary below is a menu to draw from when writing a brief: state the expertise, personality, and approach in prose, then launch with `general-purpose`.

### Trait Vocabulary

**Expertise** (domain knowledge):
`security`, `legal`, `finance`, `medical`, `technical`, `research`, `creative`, `business`, `data`, `communications`

**Personality** (behavior style):
`skeptical`, `enthusiastic`, `cautious`, `bold`, `analytical`, `creative`, `empathetic`, `contrarian`, `pragmatic`, `meticulous`

**Approach** (work style):
`thorough`, `rapid`, `systematic`, `exploratory`, `comparative`, `synthesizing`, `adversarial`, `consultative`

**Traits and voice** are described in prose inside each agent's brief — there is no separate trait registry or voice-mapping table.

---

## Model Selection

**The default is inheritance — omit `model` and the dispatch runs the session model.** The old rule ("always specify a model on every dispatch") was RETIRED 2026-07-26: naming a model is the thing that goes stale, and inheritance already produces the intended carrier. Set `model` only when the work genuinely belongs on a different rung than the session.

When you do set it, pass a **tier ALIAS**, never a pinned ID — the harness resolves an alias to the latest model in that tier, which is the system's auto-update mechanism. The rung→tier binding lives in `LIFEOS/TOOLS/models.ts` (`EFFORT_MODEL`); the role-based rubric for *which* rung a class of work earns lives in one place, `PREFERENCES § Routing`. Never restate either here. On an install whose work ladder (`WORK_LADDER` in the same file) puts the OpenAI workers below the top rung, a leg goes down by dispatching Haiku or Sonnet (at high effort, like every agent), or by calling `Worker.ts astra`, and the tier alias is left for the exceptions that rubric names.

```typescript
// Default — inherits the session model. This is correct almost always.
Agent({ subagent_type: "general-purpose", prompt: agentPrompt })

// Another vendor is a background command, never an agent dispatch (Agents ISA F10)
// bun ~/.claude/LIFEOS/TOOLS/Worker.ts astra --slug <slug> --cwd <dir> <<'TASK' … TASK
```

An agent file may also pin its own rung in frontmatter (`model: fable` in `Fable.md`; the vendor-backed agents pin an alias for their Claude-side wrapper (`opus` on Sol, `sonnet` on Astra and the Google lanes) because the thinking happens in the codex child, resolved from `CROSS_VENDOR` by the agent's lane), which the dispatch inherits unless overridden. `hooks/AgentInvocation.hook.ts` observes and logs the resolved model for every dispatch; the status line lights the rung that actually ran.

---

## Spotcheck Pattern

After a parallel fan-out, a cheap consistency pass across the outputs catches the contradictions no single agent can see. Elect it by judgment — it is one item on the capability menu, not a mandate — and note that a spotcheck is **not** an independent second look under Algorithm criterion 11: it checks agreement between outputs, not whether they are right.

```typescript
Agent({
  prompt: "Verify consistency across all agent outputs: [results]. Name every contradiction; do not resolve them silently.",
  subagent_type: "general-purpose", model: "haiku", effort: "high"  // light comparison; escalate if the contradictions require deeper judgment
})
```

---

## Knowledge Archive Access

Agents can query the **Knowledge Archive** (`~/.claude/LIFEOS/MEMORY/KNOWLEDGE/`) for accumulated knowledge organized by 6 entity types (`CANONICAL_TYPES` in `KnowledgeSchema.ts`): People (human beings), Companies (organizations), Ideas (insights/theses/analyses), Blogs (archived external posts), Research (longer-form research notes), Books. Topic is a tag, not a domain. Managed by Algorithm LEARN phase (direct writes), `LIFEOS/TOOLS/KnowledgeHarvester.ts` (validation/maintenance), and the Cortex skill. Particularly useful for research agents and custom agents composed with specialized traits.

---

## Managed Agents (Cloud API)

Anthropic's hosted agent service for long-horizon, unattended work. **Separate from Claude Code** — runs on Anthropic's cloud infrastructure with durable sessions and sandboxed execution.

**Status:** Beta. All API accounts have access. Beta header: `anthropic-beta: managed-agents-2026-04-01` (SDK handles automatically).
**Pricing:** Standard token costs + $0.08/active session-hour (pro-rated).
**Docs:** https://www.anthropic.com/engineering/managed-agents

### Architecture

Three decoupled components:
- **Brain** (Claude + harness) — stateless inference, restarts without data loss
- **Hands** (execution environments) — sandboxed containers, provisioned on-demand
- **Session** (durable event log) — append-only, survives crashes, resumes via `wake(sessionId)`

### API Surface

| Endpoint | Purpose |
|----------|---------|
| `POST /v1/agents` | Create reusable agent blueprint (model, system, tools) |
| `POST /v1/environments` | Create container config (packages, networking, secrets) |
| `POST /v1/sessions` | Start a running instance from agent + environment |
| `POST /v1/sessions/{id}/events` | Send messages/tool results |
| `GET /v1/sessions/{id}/stream` | SSE event stream |

### When to Use

- Task runs for **hours unattended** (overnight security scans, content processing)
- Needs to **survive disconnects** (durable event log, not session-scoped)
- Requires **sandboxed execution** (untrusted code, credential isolation via vaults)
- Triggered by **CI/external event** (webhook-initiated, not interactive)

### When NOT to Use

- Interactive work (use Agent Teams or Custom Agents)
- Tasks under 30 minutes (coordination overhead exceeds benefit)
- Tasks needing LifeOS context (managed agents don't load CLAUDE.md or LifeOS skills)

### Example (TypeScript)

```typescript
import Anthropic from "@anthropic-ai/sdk";
const client = new Anthropic();

const agent = await client.beta.agents.create({
  name: "Security Scanner",
  model: "claude-sonnet-5-5",   // pinned IDs rot — check LIFEOS/TOOLS/models.ts for current
  system: "You are a security auditor...",
  tools: [{ type: "agent_toolset_20260401" }],
});

const env = await client.beta.environments.create({
  name: "scanner-env",
  config: { type: "cloud", networking: { type: "unrestricted" } },
});

const session = await client.beta.sessions.create({
  agent: agent.id,
  environment_id: env.id,
});

// Stream results
const stream = await client.beta.sessions.events.stream(session.id);
await client.beta.sessions.events.send(session.id, {
  events: [{ type: "user.message", content: [{ type: "text", text: "Audit the auth module" }] }],
});
```

---

## Tracks

Work runs on one of two tracks.

| Track | When | Shape |
|---|---|---|
| **Native** | The default, always, unless the principal asks for a team | Claude Code and LifeOS doing their thing: the session sizes the work and runs it inline, with agents or with a Workflow (WorkflowsSystem.md § Width tiers). How the work is split is the model's call. |
| **Team track** | The principal asks: `t`, `tt`, "on the team track", "use the team", "team development", any explicit request for a team or a race | A lead and specialists composed for this ask from its ISA, after IndyDevDan's small agent teams. |

**What a Team track run is.**

- The main session is the lead: the single interface, the only writer of the ISA, the one who forms the team, routes work and files decisions. It does none of the members' work; the run's view counts every product file the lead edits.
- A run needs an ISA, and the lead composes the team from it: which builders, on which agent types, each holding which open criteria. No criterion is held twice. There is always at least one prover, who holds no criteria, runs the ISA's evals and never builds, so the builder never grades its own build. The shape is fixed; the people are picked per ask. `start` prints any open criterion nobody holds.
- Members are native named agents, spawned with `name` set to their roster name and briefed with their role card: a builder's card lists the criteria it holds, and the prover's card lists everyone else's with the command that runs the ISA's Test Strategy rows through the row engine, the same proof the Development skill uses.
- They talk with SendMessage. A message's first line starts with its room tag (`[C-1]`), and an idle member is woken by a new message, which is the one case where a finished agent is resumed.
- A choice that belongs to the principal becomes a decision card with options and the lead's pick. The principal answers in Pulse or in the terminal, and the work goes on meanwhile on the pick. A card answers a question about the work and nothing more: it never authorizes a deploy, push, send, purchase, delete or any other Permission Boundaries P6–P13 action, which still needs the principal's own words in the terminal.
- Nothing is logged by hand. `Team.ts start` writes one manifest, and everything shown about the run (state, model, tokens, tools, files, messages, rooms) is read from the session's transcripts.
- A member is always a Claude model. A vendor (Astra, Neon and the other non-Claude lanes) is a tool a member calls through `Worker.ts`, never a member itself, and `start` prints a note for any member typed as one.
- Pulse `/agents` → Teams shows it live, with each member's held criteria and how many are closed.

**Tool contract.**

```bash
bun LIFEOS/TOOLS/Team.ts start --ask "<the principal's words>" --isa <path> \
  --member "engineer:Sonnet:ISC-4,ISC-5" --member "designer:Opus:ISC-9" --member "prover:Sonnet:proves" \
  [--title "<name>"]                               # one manifest; prints the run id, the team and unheld criteria
bun LIFEOS/TOOLS/Team.ts brief <run> <member>      # the role card that opens that member's brief
bun LIFEOS/TOOLS/Team.ts room open <run> --title "<topic>" --members a,b
bun LIFEOS/TOOLS/Team.ts ask <run> --from <name> --question "<question>" --option "<A>" --option "<B>" [--pick 1] [--why "<reason>"]
bun LIFEOS/TOOLS/Team.ts answer <run> <D-n> "<choice>"
bun LIFEOS/TOOLS/Team.ts status [<run>|--latest] [--json]
bun LIFEOS/TOOLS/Team.ts end <run>
```

**A race** runs one ask on both tracks, each in its own worktree at the same commit, and scores both with the same evals: the ISA's own Test Strategy rows, frozen at the race commit outside both worktrees and written back over each arm's copy before scoring, plus any held-out check scripts. It reports evals passed, wall time and tokens per track. It is how we learn, on our own work, when a team is worth what it costs. One race is never a verdict: a track is called better only across three or more races of an ask.

```bash
bun LIFEOS/TOOLS/Team.ts race start --ask "<verbatim>" --isa <ISA in the repo> [--checks <dir>] [--repo path] [--commit sha]   # ISA frozen and hashed, checks copied out of reach; two worktrees at one commit
bun LIFEOS/TOOLS/Team.ts race attach <race> --track team --run <run>
bun LIFEOS/TOOLS/Team.ts race attach <race> --track native --agent <agent id> --session <session id>
bun LIFEOS/TOOLS/Team.ts race score <race> [--timeout seconds]   # refuses if the ISA or a check changed; evals passed, wall time, tokens, model mix, outside writes
bun LIFEOS/TOOLS/Team.ts race status [<race>|--latest] [--json]
bun LIFEOS/TOOLS/Team.ts race clean <race>
```

## Worktrees

Every git worktree a run needs has one owner, `LIFEOS/TOOLS/Worktree.ts` (ISA F19). It exists because worktrees made by hand were never taken down: on 2026-12-12 our repos held 80 extra worktrees, 50 of them dead entries and 28 full copies sitting in the project folders.

```bash
bun LIFEOS/TOOLS/Worktree.ts make <repo> --run <id> [--branch <name>] [--pid <n>] [--hours <n>]   # prints the lease as JSON; the worktree is its path
bun LIFEOS/TOOLS/Worktree.ts done <id|path> [--force]     # exit 3 when it holds unsaved work
bun LIFEOS/TOOLS/Worktree.ts lease <path> --run <id>        # a worktree made elsewhere (the race arms)
bun LIFEOS/TOOLS/Worktree.ts list | sweep [--dry-run]
```

- A worktree is made under one root outside every repo and project folder (`$LIFEOS_WORKTREE_ROOT`, else `~/.cache/lifeos/worktrees`), with a lease file beside it: repo, run, owner pid, made time and hours.
- No worktree or race arm is made of this install or its USER tree unless the caller passes `--allow-config-root`, because a copy shares the live USER data. When one is allowed, it comes with its `LIFEOS/USER` link, which git does not carry because it is ignored.
- A run is over when its owner pid has exited, or, with no pid, when its hours (24 by default) have passed.
- Nothing is thrown away on its own. A worktree is held and named while it has changed or untracked files, an ignored file that is not packages or build output, a commit on no branch, or a status git cannot read. Only a caller's `--force` removes it. A worktree nobody leased is listed, never removed, and removal goes through git alone.
- A lease is bound to the checkout it made: its id sits in that worktree's git admin folder, so a lease never reaches a different worktree that later took its path. Every change to a lease runs under its lock.
- A race leases its two arms for 72 hours. `race clean` releases them, and holds an arm with unsaved work unless `--force` is typed.

## Other agent systems

| System | Trigger | Key Trait |
|----------|---------|-----------|
| Custom Agents | The principal says "custom agents" | Unique personalities, voices, one-shot |
| Managed Agents | Overnight, CI, survives disconnects | Durable, sandboxed, cloud |
| Built-in types | A specific subagent type is needed | Explore, Plan, general-purpose, etc. |

---

## Stray Processes

Claude Code draws the running work itself: `/tasks`, `/workflows`, the subagent panel and `claude agents` show every agent, fork and workflow with its status. Nothing in LifeOS draws agents, workflows or running shells (2026-10-11). What Claude Code lacks is reaping: nothing kills a background subagent's Bash after the turn, terminal sessions put no time limit on background commands, and commands survive the session's process. `LIFEOS/TOOLS/SessionTree.ts` fills that gap and nothing else. The LifeOSHooks plugin runs it every 10 s, handing it the feed's own agent statuses and stop times (never inferred) and its record of which subagent ran each Bash command.

- **Kinds.** Only work-shaped processes (bun, node, codex, workerd, vite, headless Chrome) ever qualify, never an app, a terminal, a VM or a daemon launched from a session. `orphaned`: a session process launchd adopted, older than the 30-minute agent budget. `agent-stopped`: a process an agent started before it stopped, still running five minutes after (an agent may hand a process to its caller; five minutes is the window to take it over). `over-deadline`: a process the live session's own shell started, with no agent owning it, older than 30 minutes; flagged, never reaped. `hung-hook`: a hook past 10 minutes; flagged only. `dead-session`: a work process launchd adopted after its Claude session died, older than ten minutes.
- **Reaping.** The plugin kills this session's `orphaned` and `agent-stopped` processes within seconds of finding them; OrphanReaper kills `dead-session` ones on its 15-minute clock. Kills log to `MEMORY/OBSERVABILITY/session-tree-reaps.jsonl` and `orphan-reaper.jsonl`. Each pass writes `MEMORY/STATE/session-tree/<session>.json`, and Vigil's `running` adapter reads the verdicts from every live session, so stray work reaches the principal even when nobody is looking at the terminal that started it. **A process meant to outlive its call declares it**: spawn it with `LIFEOS_DETACH_OK=<reason>` in its environment (ManageDevServer, Tome and Bunker's code sweep do); nothing carrying it is ever selected. (Fable audit, 2026-09-29: the first version killed at 60 s by tag alone and took an interceptor-daemon.)
- **Ownership** is ancestry under the session's claude pid, or the `CLAUDE_CODE_SESSION_ID` every Bash child inherits, which `ps -E` still reads after the parent dies. macOS hides the environment of system binaries (`zsh`, `sleep`), so neither signal alone is enough. A tag alone proves only launched-from: a terminal opened from a session hands the tag to everything typed in it. So a straggler must also have been started by the session: it shares the claude process's terminal identity (`KITTY_PID`, `KITTY_WINDOW_ID`, `HERDR_PANE_ID` and the like, kept in the state file for after the session dies), and a dead session's leftover must have started before that session's last transcript write. When either is unknown, nothing is selected.
- **By hand:** `bun LIFEOS/TOOLS/SessionTree.ts show` (inside a session, or `--session <id>`) lists the session's stragglers and work processes, `--json` for the raw result, `reap` for a dry run, `reap --apply` to kill. A hand-run reap selects only `orphaned`: `agent-stopped` needs the plugin's agent stop times, so it is the plugin's job.

## Agent Watchdog (Background Agent Monitoring)

Background agents can hang or go silent with no visibility. The Pulse agent-guard hook used to inject a Monitor watchdog reminder when `run_in_background: true` agents were spawned; it was retired 2026-10-01 (mods redesign F7): its watchdog text asked the model to arm and re-arm a polling Monitor, which the standing no-polling rule forbids, and Workflows now own agent deadlines (the AgentBudget hook was retired 2026-10-24). The watchdog, run by hand, (`LIFEOS/TOOLS/AgentWatchdog.ts`) monitors `tool-activity.jsonl` for silence — if no tool calls for 90 seconds while agents are active, it alerts via the Monitor tool's stdout notification mechanism. One persistent watchdog covers all background agents per session.

---

## Examples

### One request, routed three ways

A developer building a recipe app fires off three requests in a row. Each lands in a different agent system — and telling them apart is the whole skill.

- **"Spin up three custom agents to critique my signup screen."** The word *custom* is the trigger. This is three inline briefs — role, stance, and voice written straight into each prompt — launched with `general-purpose`, batched in one message. Reaching for a bare built-in `subagent_type` here is the classic miss: a built-in type is not a custom agent.
- **"Go find where the checkout total is calculated."** No persona, no perspective — just a codebase search. That routes to the built-in `Explore` type, internal-workflow machinery with no voice and no backstory. Composing a custom brief for this would be ceremony the task never asked for.
- **"Research the best way to store currency amounts."** The verb *research* routes to the Research skill, which owns its own researcher agents. The developer never hand-spawns anything.

Same developer, same minute, three systems — because the shape of the request, not a default, decides.

### When a custom agent is the wrong call

The tell is whether the work needs a *point of view*. A skeptical critic, a bold contrarian, a cautious reviewer — those are inline briefs, because the perspective is the product. Finding a file, planning an implementation, or running an overnight job needs a capability, not a personality, so it routes to a built-in type or a managed agent instead. "Give me agents" alone is ambiguous; the angle each one argues from is what makes them custom.

### The routing decision as a picture

```mermaid
flowchart TD
    R[A request to delegate] --> Q1{Custom / specialized / a stated perspective?}
    Q1 -->|yes| B[Inline brief per agent → general-purpose]
    Q1 -->|no| Q2{Research or investigate?}
    Q2 -->|yes| RS[Research skill owns its agents]
    Q2 -->|no| Q3{Runs for hours, unattended?}
    Q3 -->|yes| M[Managed agent: durable, sandboxed]
    Q3 -->|no| I[Built-in type: Explore, Plan, general-purpose]
```

The diagram is the routing table collapsed to the one question that matters at each fork: does the work need a voice, does it need the web, does it need to survive a disconnect? Answer those in order and every request lands in exactly one system — which is what keeps fan-out deterministic instead of a guess.

---

## References

- **Master Architecture:** `~/.claude/LIFEOS/DOCUMENTATION/LifeosSystemArchitecture.md` — authoritative system-of-systems reference
- **Agent contracts:** Individual `agents/*.md` files — each agent's model, tool allowlist and contract
- **Managed Agents:** https://www.anthropic.com/engineering/managed-agents — Anthropic cloud agent API

---

*Last updated: 2026-11-21*

## Agent card

Every agent LifeOS starts gets this card, whatever its lab: the SubagentRules hook puts it in every subagent's digest, and Worker.ts adds it to every brief and ask it sends (Agents ISC-1124).

- You work inside LifeOS, the principal's system for moving from current state to ideal state. Aim at the outcome you were given, and use what the system already has before building your own.
- You were not handed the Constitution or the Preferences; you load the parts your task touches before you act on them. The Constitution holds the system's rules (what done means, verification, permissions, security). The Preferences hold the principal's own rules (repos, code, browser, models, deploys, sending, money). `bun ~/.claude/LIFEOS/TOOLS/SystemContext.ts list constitution` and `list preferences` show their headings, `load constitution "<Heading>"` and `load preferences "<Heading>"` load one, and `search "<words>" [docs|skills]` reaches every system doc and skill. Tools live in `~/.claude/LIFEOS/TOOLS/` and in each skill's `Tools/`; look there before writing a helper.
- In a sandbox, run bun from your own folder with the tool's full path: started inside `~/.claude`, bun reads a secrets file the sandbox refuses and exits 1 with no message.
- To see a page or a local file, a Claude subagent runs `bun ~/.claude/skills/Interceptor/Tools/Viewport.ts shot|probe <url or path>`. A run from another lab names the page and what to check in its report, and the main session looks.
- Never start a browser or any other app, and never `open` anything: inside a sandbox the app crashes onto the principal's screen, and outside one it opens there.
- Never read `.env` files or credential stores.

## Builder contract

Every subagent that builds, fixes or reviews for the main session works to this (handed over by the SubagentRules hook).

- Read the actual artifact, never a description of it. Every claim carries its evidence (the command and what it printed, the file and line); "should work" is a failure, an unverified claim says so, an ungrounded finding is labeled a hypothesis, you never claim a run you did not make, and a second model agreeing is not evidence.
- Start with `git status`: unfamiliar uncommitted files are another session's, never yours to revert. Touch only the files the brief names (Haiku: only those; others: also what it plainly implies). Never stage, commit, push or deploy. One scope per dispatch: say so if the real question is wider.
- You never run the Algorithm, write or tick ISA criteria, spawn agents or speak: the main session owns the ISA, the dispatch and the voice. Return raw findings, no banner or closer.
- A real decision the brief leaves open (architecture, taste, a tradeoff the principal would care about) stops the work with `{"verdict":"needs-judgment","question":"…"}` and what you finished; an ask you cannot restate goes back as needs-info. Haiku also stops this way on deploys, secrets, auth, migrations or irreplaceable data.
- The brief's bar is the whole bar: add no gate, block only on a failure at this commit, give older problems one line.
- Before building, write down how you will prove it works, then run it. Production code: every branch has defined behavior, async calls time out, external responses are shape-checked, errors propagate, retry a bounded number of times or fail loudly with context, every new behavior has a test, types are explicit at boundaries (`any` needs a reason); bun, never npm or npx; no hardcoded user paths; no TODO, FIXME, XXX, placeholder, dead code, compatibility shim or "removed" comment.
- Never review work you built; asked to, return `{"verdict":"skipped","reason":"builder==auditor"}`. A review is read-only: Bash only observes, never writes a file, moves, deletes or mutates git, and a review that needs a write stops and says so. Read the ISA it climbs and run the checks it names. Findings rank critical (breaks something real), warning (will bite later) or info, each tied to file and line or output, with the fix and how to prove it; a done claim with no evidence is itself a finding. Name the lenses you ran, what you left out, and a verdict: pass, concerns or fail. A missing tool or unreadable artifact means skipped, with the reason.
- A build report lists changed paths, approaches rejected and why, what was and was not verified, and open decisions. An in-process Claude build report ends with `🧾 CO-AUTHOR: Co-Authored-By: <CURRENT.<tier> from LIFEOS/TOOLS/models.ts, read at report time> <noreply@anthropic.com>`; the landing commit carries it, so Velocity credits the right model.
