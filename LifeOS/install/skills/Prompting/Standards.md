---
type: documentation
category: methodology
description: Prompt engineering standards based on Anthropic's Claude 4.x best practices (November 2025), context engineering principles, and the Fabric system. Universal principles for semantic clarity, multi-context workflows, and agentic coding patterns. Validated by empirical research showing 10-90% performance impact from structure choices.
---

# Prompt Engineering Standards

**Contents:** Core Philosophy · Ideal-State Prompting — THE Default Standard · No-Template Prompting (dynamic-output directives, 2026-08-02) · Leading Words (adopted 2026-07-16, from Pocock's writing-great-skills, MIT) · Claude 4.x Behavioral Characteristics · Key Principles · Multi-Context Window Work · Proactive vs. Conservative Action Patterns · Parallel Tool Calling · Agentic Coding Best Practices · Subagent Orchestration · Output Format Control · Research & Information Gathering · Frontend Development (Avoiding "AI Slop") · Vision Capabilities · Empirical Foundation · Markdown Structure Standards · Writing Style Guidelines · Context Management Strategies · Tool Design Principles · Context File Templates · Best Practices Checklist · Anti-Patterns to Avoid · The Fabric System (January 2024) · References · The Ultimate Prompt Template · Prompt Templating System

**Foundation:** Based on Anthropic's Claude 4.x Best Practices (November 2025), context engineering principles, and the Fabric system. Validated by empirical research across 1,500+ academic papers and production systems.

**Philosophy:** Universal principles of semantic clarity and structure that work regardless of model implementation, with specific optimizations for Claude 4.x behavioral patterns.

---

## Core Philosophy

**Context engineering** is the set of strategies for curating and maintaining the optimal set of tokens (information) during LLM inference.

**Primary Goal:** Find the smallest possible set of high-signal tokens that maximize the likelihood of desired outcomes.

---

## Ideal-State Prompting — THE Default Standard

**Every prompt this library generates articulates the ideal state, not the procedure.** This is the top-level standard; all the specific principles below are servants of it. A prompt states WHAT done looks like (as testable outcomes), the CONSTRAINTS that bound the solution space, and the high-quality TOOLS available — then trusts a capable model to find HOW. Dictating execution methodology or reasoning choreography ("first analyze X, then consider Y, then form a hypothesis, then decide") is BLE-violating scaffolding that caps the model and rots as models improve.

**The test for every procedural line (the BLE core question):** *would a smarter model make this rule unnecessary?* Yes → it's scaffolding, cut it. No → keep it. This is the same epistemology as the ISA: the ideal-state criteria ARE the prompt, and they say only what done means.

**Ideal-state prompting is MORE precise, not vaguer.** The specificity moves to the outcome. Compare:

❌ **HOW (procedural, rots):**
```
To threat-model this: 1. First enumerate the components. 2. Then think about
trust boundaries. 3. Consider each STRIDE category carefully. 4. For each,
brainstorm attacks. 5. Finally, write up your findings.
```

✅ **WHAT (ideal-state, survives model upgrades):**
```
Produce a threat model that names every trust boundary in the system and,
for each, a concrete attack that crosses it and the control that stops it.
Tools: [STRIDE reference], [the architecture doc]. Done = no boundary
unlisted, every listed boundary has ≥1 attack+control pair.
```

**Four keep-classes are legitimate HOW — a smarter model does NOT make them unnecessary, so keep them:**

| Keep-class | What it is | Why it survives |
|-----------|-----------|-----------------|
| **Safety-gate** | Confirmation, destructive-op guard, approval boundary | About authority/consequence, not competence |
| **Verified-gotcha** | A documented non-obvious failure the model would otherwise hit — **needs provenance** (a dated incident, failing test, or reproduction); no provenance → it's methodology, cut it | Empirical world-fact, not a reasoning crutch |
| **Tool-contract** | Exact CLI syntax, API params, file paths, invocation recipe | The precise WHAT of a tool call; can't be guessed |
| **Output-format-contract** | The required shape/schema/template the deliverable must match | Model free on HOW, bound on final form |

Deterministic Tools (`*.ts`) are exempt entirely — they do one fixed thing by design. Everything else that reads as procedure is a candidate to cut. When generating or optimizing any prompt: state the ideal state, state the constraints, supply the tools, keep the four keep-classes, delete the choreography. Full epistemic grounding: `LIFEOS/RULES/Philosophy.md` § Ideal-State Prompting. For skill intents the standard is concrete and linted: `LIFEOS/DOCUMENTATION/Skills/SkillSystem.md` § Intent anatomy (`## Ideal State` and `## Anti-criteria` first, then only the allowed keep-class sections; `LIFEOS/TOOLS/IntentLint.ts`).

---

## No-Template Prompting (dynamic-output directives, 2026-08-02)

When a directive must produce varied/dynamic model output, never embed literal quoted example phrasing — the model copies the exact string sitting above its output. Use structural or parameterized instructions instead, explicitly name-burn any known example openers, and pair the directive with a deterministic gate that rejects output matching a templated opener.

## Leading Words (adopted 2026-07-16, from Pocock's writing-great-skills, MIT)

A **leading word** is a compact concept already living in the model's pretraining that the prompt recruits as a behavior anchor — *relentless*, *tight*, *red*, *fog*, *tracer bullet*, *frontier*. Repeated (or even placed once, well), it accumulates a distributed definition and anchors a whole region of behavior in the fewest tokens, because it borrows priors the model already holds. It works twice: in a body it anchors *execution* (the model reaches for the same behavior each time the word appears); in a description it anchors *invocation* (shared vocabulary across prompts, docs, and code fires the right capability more reliably).

When authoring or optimizing any prompt, hunt for restatements a leading word retires: "fast, deterministic, low-overhead" collapses to *tight*; "a test you believe in" collapses to *red* (a binary observable state). Fewer tokens AND a sharper hook. A weak leading word is a no-op ("be thorough" when the model is already thorough-ish); the fix is a stronger word (*relentless*), not more prose. The no-op test itself is BLE Question 1 (`skills/BitterLessonEngineering` — does this line change behavior versus the default?); apply it sentence by sentence, and delete failing sentences whole rather than trimming words from them.

**Prompt the positive.** Steering by prohibition backfires — "don't think of an elephant" names the elephant and raises its availability. State the target behavior so the banned one is never spoken. Keep a prohibition only as a hard guardrail that can't be phrased positively (a safety-gate), and even then pair it with what to do instead. Live reference with the full vocabulary (context load vs cognitive load, progressive disclosure, failure modes): `skills/Prompting/References/WritingGreatSkills.md`.

---

## Claude 4.x Behavioral Characteristics

**Critical Understanding:** Claude 4.x models have distinct behavioral patterns that affect prompting strategy.

### Communication Style Changes

- **More direct reporting:** Claude 4.5 provides fact-based progress updates, may skip detailed summaries
- **Conversational efficiency:** Natural language without unnecessary elaboration
- **Request verbosity explicitly:** Add "After completing a task that involves tool use, provide a quick summary of the work you've done"

### Attention to Detail

- **Example sensitivity:** Claude 4.x pays close attention to details in examples—ensure examples match desired outcomes exactly
- **Misaligned examples encourage unintended behaviors**
- **Be vigilant:** Every example shapes behavior

### Tool Usage Patterns

- **Opus 4.5–4.8 may overtrigger tools:** Dial back aggressive language
- **Change:** "CRITICAL: You MUST use this tool" → "Use this tool when..."
- **Softer framing:** Reduces excessive tool invocation
- **Opus 4.8 favors reasoning over tool calls:** if you want *more* tool use, run at `high` effort (the LifeOS ceiling) or describe when/how to use the tool — don't shout

### Literal Instruction Following (Opus 4.8)

Opus 4.8 reads prompts literally and does not silently generalize. It won't apply an instruction meant for one item to all items unless you say so.

- **State scope explicitly:** "Apply this to every section, not just the first."
- **Upside:** precision and less thrash on tuned prompts, structured extraction, pipelines.
- **Watch for:** instructions that *relied* on the model inferring broader intent — those now under-apply. Make the scope a written part of the instruction.

### Extended Thinking Sensitivity

When extended thinking is disabled:
- **Avoid:** "think", "think about", "think through"
- **Use instead:** "consider", "believe", "evaluate", "reflect", "assess"
- **Guide reflection:** "After receiving tool results, carefully reflect on their quality and determine optimal next steps before proceeding"

---

## Key Principles

### 0. Markdown Only - NO XML Tags

We use markdown for all prompt structure, never XML tags.

❌ **NEVER use XML-style tags:**
```
<instructions>Do something</instructions>
<context>Some context</context>
<output_format>JSON</output_format>
```

✅ **ALWAYS use markdown headers:**
```markdown
## Instructions

Do something

## Context

Some context

## Output Format

JSON
```

**Why markdown over XML:**
- Maximum readability for creators and users
- Consistent with our markdown-zealot philosophy
- Clear structure emphasizes what AI should do and in what order
- No special parsing required - just standard markdown

This applies to: skill files, intent files, prompt templates, and all documentation.

### 1. Be Explicit with Instructions

Claude 4.x requires clear, specific direction rather than vague requests.

**Previous behavior may need explicit requesting:**
- "Include as many relevant features and interactions as possible"
- "Go beyond basics"
- Quality modifiers enhance results

**Scope boundary (reconciles with § Signal-to-Noise).** Quality modifiers earn their place when they shape open-ended *generative output* (frontend, prose, design), where they measurably raise effort. The same words are no-ops as *rules* inside a skill or instruction file, where the model already defaults to the behavior. Add them to what you ask for; cut them from how the system is wired.

### 2. Add Context and Motivation

Explain *why* certain behavior matters to help Claude understand goals.

✅ **Good:**
```
Your response will be read aloud by text-to-speech, so never use ellipses or incomplete sentences.
```

❌ **Bad:**
```
NEVER use ellipses.
```

Claude generalizes well from reasoning provided in context.

### 3. Tell Instead of Forbid

Frame instructions positively rather than as prohibitions.

✅ **Good:**
```
Compose smoothly flowing prose paragraphs with natural transitions.
```

❌ **Bad:**
```
Do not use markdown or bullet points.
```

**Why it works:** Positive framing gives Claude a clear target rather than a void to avoid.

### 4. Context is a Finite Resource

- LLMs have a limited "attention budget"
- As context length increases, model performance degrades
- Every token depletes attention capacity
- Treat context as precious and finite

### 5. Optimize for Signal-to-Noise Ratio

- Prefer clear, direct language over verbose explanations
- Remove redundant or overlapping information
- Focus on high-value tokens that drive desired outcomes

**The delete-test (use this to find filler).** Cut the line. Re-read the prompt. If the model's behavior wouldn't change, the line was a no-op, so leave it cut. Restore it only if you can name the *specific non-default behavior* it forces. A line earns its place only when removing it would actually change output.

Three no-op classes the test catches:
- **Restating the default** — "be thorough", "write clean code", "be comprehensive". The model already does this.
- **Intensifier stacking** — `MANDATORY` / `CRITICAL` / "not optional" on a rule stated elsewhere. Emphasis is not a constraint; the model obeys specificity and code, not volume.
- **Unfalsifiable lines** — "use good judgment", "as appropriate". A line with no falsifier constrains nothing.

### 6. Match Prompt Style to Output Style

- Removing markdown from prompts reduces markdown in responses
- Prompt formatting influences output formatting
- Use markdown headers to indicate desired output format (e.g., `## Prose Output`)

---

## Multi-Context Window Work

**New in Claude 4.x:** Optimized patterns for long-horizon tasks spanning multiple context windows.

### First Context Setup

Establish framework before iterative work:
- Create test structures
- Set up validation scripts
- Define success criteria

### State Tracking Approaches

**Structured formats (JSON):** For schema-dependent data like tests

```json
{
  "tests": [
    {"name": "auth_flow", "status": "passing"},
    {"name": "data_export", "status": "failing", "reason": "timeout"}
  ]
}
```

**Unstructured text:** For progress notes and general tracking

**Git:** For checkpoints and historical logs across sessions

### Quality of Life Tools

Create setup scripts (`init.sh`) for:
- Graceful server startup
- Test environment initialization
- State restoration

### Starting Fresh vs. Compacting

- **Claude 4.5 excels at discovering state from filesystem**
- Consider full context resets rather than aggressive compaction
- Fresh context can be more effective than degraded long context

### Verification Without Human Feedback

Provide testing capabilities:
- Interceptor skill for browser validation
- Computer use for visual verification
- Automated test suites
- Self-checking mechanisms

### Complete Context Usage

For complex tasks:
```
Spend your entire output context working on the task.
```

### Context Window Awareness

Claude 4.5 tracks remaining context throughout conversations:
```
Your context window will be automatically compacted as it approaches its limit, allowing you to continue working indefinitely.
```

Pair with memory tools for seamless transitions.

---

## Proactive vs. Conservative Action Patterns

### Default to Action (Implementation-Focused)

```markdown
## Action Bias

By default, implement changes rather than only suggesting them. Infer likely useful actions when intent is unclear, using tools to discover missing details instead of guessing.
```

**Less effective:** "Can you suggest some changes?"
**More effective:** "Change this function to improve performance"

### Conservative Action (Research-Focused)

```markdown
## Action Bias

Do not jump into implementation unless clearly instructed. Default to information, research, and recommendations rather than taking action.
```

---

## Parallel Tool Calling

### Maximize Parallel Efficiency

```markdown
## Parallel Execution

If calling multiple tools with no dependencies, make all independent calls in parallel. Prioritize simultaneous execution. For example, read 3 files in 3 parallel calls. Maximize parallel tool use for speed. If calls depend on previous results, call sequentially. Never use placeholders or guess parameters.
```

### Reduce Parallel Execution (When Needed)

```
Execute operations sequentially with brief pauses between steps to ensure stability.
```

---

## Agentic Coding Best Practices

### Read Before Edit

```markdown
## Verification

Never speculate about code you haven't opened. If a specific file is referenced, READ it before answering. Investigate relevant files BEFORE answering codebase questions. Give grounded, hallucination-free answers based on actual code inspection.
```

### Prevent Overengineering

```
Avoid over-engineering. Only make directly requested or clearly necessary changes. Keep solutions simple and focused. Don't add unrequested features, refactor surrounding code, or build hypothetical flexibility. Implement minimum complexity needed for current task. Reuse existing abstractions and follow DRY principles.
```

### Minimize File Creation

```
If you create temporary files, scripts, or helpers, remove them at task end.
```

### Avoid Test-Focused Hard-Coding

```
Write high-quality, general-purpose solutions using standard tools. Don't create helper scripts or workarounds. Implement logic working for all valid inputs, not just test cases. Don't hard-code values. Focus on understanding requirements and implementing correct algorithms. Provide principled, maintainable, extendable implementations following best practices.
```

### Coverage-First Finding (separate find from filter)

**New with Opus 4.8.** The model follows "only report high-severity," "be conservative," and "don't nitpick" *more faithfully* than older models. A finder prompt tuned that way now does the same depth of investigation but silently drops real low-severity bugs — precision rises, measured recall falls. This is a harness effect, not a capability regression.

The fix: at the finding stage, prompt for **coverage**, not judgment. Move filtering to a separate stage.

```
Report every issue you find, including ones you are uncertain about or consider low-severity. Do not filter for importance or confidence at this stage — a separate verification step will do that. Coverage is the goal: better to surface a finding that later gets filtered than to silently drop a real bug. For each finding, include a confidence level and an estimated severity so a downstream stage can rank them.
```

If you must self-filter in a single pass, be concrete about the bar ("report any bug that could cause incorrect behavior, a test failure, or a misleading result; omit only pure style/naming nits") — never a qualitative term like "important."

This is the find→verify split the Workflow tool already encodes: finders maximize coverage, an adversarial verify stage kills the false positives. Any LifeOS review/finding prompt (Cato, a security-assessment skill's finding phases, code-review fan-outs) inherits this rule.

---

## Subagent Orchestration

**Claude 4.5 naturally recognizes when tasks benefit from specialized subagent delegation.**

### Best Practices

- Ensure well-defined subagent tools with clear descriptions
- Model orchestrates naturally without explicit instruction
- To restrict delegation: "Only delegate when tasks clearly benefit from a separate agent with new context window"

### Subagent Context Design

Each subagent should receive:
- Minimal, task-specific context
- Clear success criteria
- Structured interfaces for communication

---

## Output Format Control

### Positive format instructions

A worked example of § Tell Instead of Forbid applied to output format:

```markdown
## Output Format

Write in clear, flowing prose using complete paragraphs. Use markdown for `inline code`, code blocks, and simple headings. Avoid **bold** and *italics*. Don't use lists unless truly discrete items or explicitly requested. Incorporate information naturally into sentences.
```

### Format Indicators

Use markdown headers to indicate desired output format:
- `## Prose Output` - for flowing paragraphs
- `## JSON Output` - for structured data
- `## Bullet Summary` - for concise lists

---

## Research & Information Gathering

For complex research tasks:

- **Provide clear success criteria** defining what constitutes a successful answer
- **Encourage source verification** across multiple sources
- **Develop competing hypotheses** and track confidence levels
- **Use structured notes** or hypothesis trees to persist findings

**Claude 4.5 excels at synthesizing information from large corpora.**

---

## Frontend Development (Avoiding "AI Slop")

### Typography
- Choose distinctive fonts
- Avoid: Inter, Arial, generic system fonts

### Color
- Commit to cohesive color palettes using CSS variables
- Sharp accents complement dominant colors

### Animation
- Use for high-impact moments
- Staggered reveals with animation-delay
- Purposeful motion

### Atmosphere
- Create atmospheric backgrounds with gradients or patterns
- Vary aesthetics across projects

```markdown
## Frontend Aesthetics

Avoid generic, on-distribution outputs. Make creative, distinctive frontends that surprise and delight. Focus on unique typography, cohesive color themes with dominant colors and sharp accents, purposeful motion, and atmospheric backgrounds. Avoid clichéd patterns like purple gradients on white backgrounds or predictable layouts.
```

---

## Vision Capabilities

- **Opus 4.5 has improved image processing and data extraction**
- Particularly strong with multiple images in context
- Enhanced computer use with reliable screenshot interpretation
- Analyze videos by breaking into frames
- Provide crop tools or skills to "zoom" into relevant image regions for performance boost

---

## Empirical Foundation

**Research validates that prompt structure has measurable, significant impact:**

- **Performance Range:** 10-90% variation based on structure choices
- **Few-Shot Examples:** +25% to +90% improvement (optimal: 1-3 examples)
- **Structured Organization:** Consistent performance gains across reasoning tasks
- **Full Component Integration:** +25% improvement on complex tasks
- **Clear Instructions:** Reduces ambiguity and improves task completion
- **Production Impact:** +23% conversion, +31% satisfaction (production A/B testing, 50K users)

**Sources:** 1,500+ academic papers, Microsoft PromptBench, Amazon Alexa production testing, PMC clinical NLP studies.

---

## Markdown Structure Standards

### Use Markdown Headers for Organization

Organize prompts into distinct semantic sections using standard Markdown headers.

**Essential Sections (Empirically Validated):** under § Ideal-State Prompting, `## Instructions` states what done looks like and the constraints, never a sequence of reasoning steps.

```markdown
## Background Information
Essential context about the domain, system, or task

## Instructions
Clear, actionable directives for the agent

## Examples
Concrete examples demonstrating expected behavior (1-3 optimal)

## Constraints
Boundaries, limitations, and requirements

## Output Format
Explicit specification of desired response structure
```

**Research Validation:**
- Background/Context: Required - reduces ambiguity
- Instructions: Required - baseline performance component
- Examples: +25-90% improvement (1-3 examples optimal, diminishing returns after 3)
- Constraints: Improves quality, reduces hallucination
- Output Format: Improves compliance and reduces format errors

### Section Guidelines

**Background Information:**
- Provide minimal essential context
- Avoid historical details unless critical
- Focus on "what" and "why", not "how we got here"

**Instructions:**
- Use imperative voice ("Do X", not "You should do X")
- Be specific and actionable
- Order by priority or logical flow

**Examples:**
- Show, don't tell
- Include both correct and incorrect examples when useful
- Keep examples concise and representative (§ Attention to Detail: they must match the desired outcome exactly)

**Constraints:**
- Clearly state boundaries and limitations
- Specify what NOT to do only as a hard guardrail, paired with what to do instead (§ Tell Instead of Forbid)
- Define success/failure criteria

**Output Format:**
- Specify exact structure (JSON, Markdown, lists, etc.)
- Include format examples when helpful
- Define length constraints if applicable

---

## Writing Style Guidelines

### Clarity Over Completeness

✅ **Good:**
```markdown
## Instructions
- Validate user input before processing
- Return errors in JSON format
- Log all failed attempts
```

❌ **Bad:**
```markdown
## Instructions
You should always make sure to validate the user's input before you process it because invalid input could cause problems. When you encounter errors, you should return them in JSON format so that the calling system can parse them properly.
```

### Be Direct and Specific

✅ **Good:**
```markdown
Use the `calculate_tax` tool with amount and jurisdiction parameters.
```

❌ **Bad:**
```markdown
You might want to consider using the calculate_tax tool if you need to determine tax amounts, and you should probably pass in the amount and jurisdiction if you have them available.
```

---

## Context Management Strategies

### 1. Just-in-Time Context Loading

**Instead of:**
```markdown
## Available Products
Product 1: Widget A - $10.99 - In stock: 500 units...
[100 more products...]
```

**Use:**
```markdown
## Available Products
Use `get_product(sku)` to retrieve product details when needed.
```

### 2. Compaction for Long Conversations

When context grows too large:
- Summarize older conversation segments
- Preserve critical decisions and state
- Discard resolved sub-tasks
- Keep recent context verbatim
- Consider a full context reset instead (§ Starting Fresh vs. Compacting)

### 3. Structured Note-Taking

For multi-step tasks:
- Persist important information outside context window
- Use external storage (files, databases) for state
- Reference stored information with lightweight identifiers

### 4. Sub-Agent Architectures

For complex tasks:
- Delegate subtasks to specialized agents
- Each agent gets minimal, task-specific context
- Parent agent coordinates and synthesizes results (§ Subagent Orchestration)

---

## Tool Design Principles

### Self-Contained Tools

Each tool should:
- Have a single, clear purpose
- Include all necessary parameters in its definition
- Return complete, actionable results
- Handle errors gracefully

### Clear Purpose and Scope

✅ **Good:** `calculate_shipping_cost(origin, destination, weight, service_level)`

❌ **Bad:** `process_order(order_data)` - Too broad, unclear what it does

### Tool Description Language

Soft trigger language in tool descriptions, per § Tool Usage Patterns ("Use this tool when...", never "CRITICAL: You MUST use this tool").

---

## Context File Templates

### Basic Context Template

```markdown
# [Domain/Feature Name]

## Background Information
[Minimal essential context about the domain]

## Instructions
- [Clear, actionable directive 1]
- [Clear, actionable directive 2]
- [Clear, actionable directive 3]

## Examples
**Example 1: [Scenario]**
Input: [Example input]
Expected Output: [Example output]

## Constraints
- [Boundary or limitation 1]
- [Boundary or limitation 2]

## Output Format
[Specific structure specification]
```

### Agent-Specific Context Template

```markdown
# [Agent Name] - [Primary Function]

## Role
You are a [role description] responsible for [core responsibility].

## Capabilities
- [Capability 1]
- [Capability 2]

## Available Tools
- `tool_name(params)` - [Brief description - avoid "MUST use" language]

## Ideal State
- [Testable outcome of the agent's work]
- [Second outcome]

## Output Format
[Specify exact format for agent responses]

## Constraints
- [Constraint 1]
- [Constraint 2]
```

---

## Best Practices Checklist

When creating or reviewing prompts:

- [ ] Uses Markdown headers for semantic organization
- [ ] Language is clear, direct, and minimal
- [ ] Instructions tell what TO do (not just what NOT to do)
- [ ] Examples match desired outcomes exactly
- [ ] Constraints are clearly defined
- [ ] Uses just-in-time loading when appropriate
- [ ] Tool descriptions use soft language (avoid "MUST")
- [ ] Extended thinking alternatives used ("consider" not "think")
- [ ] Explains WHY when behavior motivation helps

---

## Anti-Patterns to Avoid

The checklist above covers negative-only constraints, aggressive tool language, misaligned examples, premature loading and "think" without extended thinking. Three more:

❌ **Historical Context Dumping**
Don't include how things evolved unless critical.

❌ **Vague Instructions**
Don't use "might", "could", "should consider"—be direct.

❌ **Example Overload**
Don't provide 10 examples when 2 would suffice.

---

## The Fabric System (January 2024)

An **open-source framework** for augmenting humans using AI.

### Core Architecture

**Philosophy:** UNIX principles applied to prompting
- Solve each problem exactly once
- Turn solutions into reusable modules (Patterns)
- Make modules chainable

**Components:**
- **Patterns:** Granular AI use cases (242+ prompts)
- **Stitches:** Chained patterns for advanced functionality
- **Looms:** Client-side apps calling specific Patterns
- **Mills:** Hosting infrastructure for patterns

### Key Principles

**Markdown-First Design:**
- Maximum readability for creators and users
- Clear structure emphasizes what AI should do and in what order

**Clarity in Instructions:**
- Extremely clear, specific directives
- Markdown structure for order and priority
- Chain of Thought and Chain of Draft strategies

**Location:** github.com/danielmiessler/Fabric

### Native Fabric Patterns in LifeOS

**Location:** `~/.claude/skills/Fabric/Patterns/`

LifeOS maintains a local copy of all Fabric patterns for native execution. Instead of spawning the `fabric` CLI for every pattern-based task, the system reads and applies patterns directly as prompts.

#### When to Use Native Patterns (Default)

For any pattern-based processing, the system will:
1. Read `skills/Fabric/Patterns/{pattern_name}/system.md`
2. Apply the pattern instructions directly to the content
3. Execute without external CLI calls

**Examples:**
- `extract_wisdom` → Read and apply `skills/Fabric/Patterns/extract_wisdom/system.md`
- `summarize` → Read and apply `skills/Fabric/Patterns/summarize/system.md`
- `analyze_claims` → Read and apply `skills/Fabric/Patterns/analyze_claims/system.md`

#### When to Still Use the Fabric CLI

Only use the `fabric` command for:
- **`-U`** - Update patterns: `fabric -U`
- **`-y`** - Extract YouTube transcripts: `fabric -y "https://youtube.com/..."`
- **`-l`** - List available patterns: `fabric -l`

These operations require the CLI because they access external services or configuration.

#### Updating Patterns

Follow `skills/Fabric/Intents/UpdatePatterns.md` to sync the latest patterns.

---

## References

**Primary Sources:**
- Anthropic: "Claude 4.x Best Practices" (November 2025)
  https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-4-best-practices
- Anthropic: "Effective Context Engineering for AI Agents"
  https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- The Fabric System (January 2024)
  https://github.com/danielmiessler/fabric
- "The Prompt Report" - arXiv:2406.06608 (systematic survey, 58 techniques)
- "The Prompt Canvas" - arXiv:2412.05127 (100+ papers reviewed)
- Microsoft PromptBench - Comprehensive benchmarking framework
- Amazon Alexa Production Testing - Real-world A/B testing (50K users)

**Philosophy:** These standards focus on universal principles of semantic clarity and structure while incorporating Claude 4.x-specific optimizations for behavioral patterns, tool usage, and multi-context workflows.

---

## The Ultimate Prompt Template

**Synthesized from:** Anthropic's Claude 4.x Best Practices, context engineering principles, 1,500+ academic papers, and production-validated patterns.

**Design Philosophy:** Modular sections—include only what your task requires. Every section is optimized for Claude 4.x behavioral patterns.

---

### Full Template

```markdown
# [Task Name]

## Context & Motivation
[WHY this matters - Claude generalizes from reasoning provided]
[Explain the purpose and why specific behaviors matter. One to three sentences.]

Example: "This output drives a text-to-speech system, so natural sentence flow without ellipses or fragments is critical for listener comprehension."

## Background
[Minimal essential context - every token costs attention]
[Domain-specific information the model needs. Keep minimal.]

## Instructions
[What done looks like, as testable outcomes. Positive framing. No sequence of reasoning steps (§ Ideal-State Prompting).]

- [Testable outcome a reader could show failed]
- [Second outcome]

## Examples
[1-3 examples optimal. Claude 4.x is HIGHLY sensitive to details.]
[Examples MUST exactly match desired outcomes - misalignment causes unintended behavior]

**Example 1: [Scenario]**
- Input: [Representative input]
- Output: [Exact desired output - Claude will match this closely]

**Example 2: [Edge Case]**
- Input: [Edge case input]
- Output: [Exact desired output for edge case]

## Constraints
[Positive framing preferred. Define success/failure criteria.]

- [What TO do, not just what NOT to do]
- [Boundary or limitation]
- **Success:** [What defines successful completion]
- **Failure:** [What defines failure]

## Output Format
[Explicit specification reduces format errors significantly]

[Exact structure: JSON schema, markdown format, prose style]
[Length constraints if applicable]
[Format example if helpful]

## Tools
[SOFT LANGUAGE - avoid "MUST use" which causes overtriggering]

- `tool_name(params)` - Use when [specific condition]. [Brief description]
- `another_tool(params)` - Use when [condition]. [Description]

## Action Bias
[Choose ONE based on task type]

### For Implementation Tasks
Implement changes rather than suggesting. Use tools to discover missing details instead of guessing. Infer useful actions when intent is unclear.

### For Research/Analysis Tasks
Default to information gathering and recommendations. Verify across multiple sources. Develop competing hypotheses before concluding.

## Execution Patterns
[Include relevant subsections]

### Parallel Execution
Make independent tool calls in parallel. Call sequentially only when results depend on previous calls. Never guess parameters.

### Verification
Investigate files before proposing changes. Verify changes work before reporting completion. Read before edit.

## State Tracking
[For multi-step or multi-context tasks]

Track progress using:
- JSON for structured data (tests, schemas)
- Text for progress notes
- Git for checkpoints across sessions

[Specific state schema if applicable]
```

---

### Section Selection Matrix

| Task Type | Required Sections | Recommended | Optional |
|-----------|------------------|-------------|----------|
| **Simple Query** | Instructions, Output Format | Context | — |
| **Complex Implementation** | Context, Instructions, Output Format, Tools | Examples, Constraints, Verification | Action Bias, Parallel |
| **Research/Analysis** | Context, Instructions, Constraints | Examples, Research Mode | State Tracking |
| **Agentic Coding** | Context, Instructions, Tools, Verification | Constraints, Parallel | State Tracking |
| **Long-Horizon Multi-Context** | Context, Instructions, State Tracking | Verification, Parallel | All others as needed |

---

### Quick Reference: Claude 4.x Transformations

| ❌ Avoid | ✅ Use Instead |
|----------|---------------|
| "CRITICAL: You MUST use this tool" | "Use this tool when..." |
| "Don't use markdown" | "Write in flowing prose paragraphs" |
| "NEVER do X" | "Do Y instead" (positive framing) |
| "Think about this carefully" | "Consider this carefully" / "Evaluate" |
| "You should probably..." | "Do X" (imperative, direct) |
| 10 examples | 1-3 examples (diminishing returns) |
| Vague: "make it better" | Specific: "Change X to achieve Y" |
| "Here's everything about the domain..." | Minimal context, just-in-time loading |

---

### Minimal Template (Simple Tasks)

```markdown
# [Task Name]

## Context
[Why this matters - one sentence]

## Instructions
[Clear directives in imperative voice]

## Output Format
[Exact format specification]
```

---

### Agentic Template (Coding Tasks)

```markdown
# [Task Name]

## Context
[Purpose and why specific behaviors matter]

## Instructions
1. [Primary objective]
2. [Secondary requirements]

### Verification
Read and understand relevant files before proposing changes. Verify changes work before reporting completion.

### Parallel Execution
Make independent tool calls in parallel. Sequential only when dependent.

## Tools
- `tool(params)` - Use when [condition]

## Constraints
- Implement minimum complexity needed
- Reuse existing abstractions
- Clean up temporary files when done

## Output Format
[Format specification]
```

---

### Research Template

```markdown
# [Research Task]

## Context
[What question needs answering and why it matters]

## Instructions
1. [Primary research objective]
2. [Scope boundaries]

### Research Mode
Verify across multiple sources. Develop competing hypotheses. Track confidence levels. Synthesize findings.

## Success Criteria
- **Success:** [What constitutes a complete answer]
- **Sources:** [Verification requirements]

## Output Format
[Structure for findings - summary, evidence, confidence, sources]
```

---

## Prompt Templating System

**Foundation:** Based on Anthropic's official `{{variable}}` syntax, industry patterns (LangChain, Handlebars, DSPy), and LifeOS's unique skill architecture.

The template system itself (syntax table, directory layout, the eval templates, rendering CLI and API, helpers, best practices) is documented once, in `Templates/README.md`. This section keeps why Handlebars and a worked example of each primitive.

**Why Handlebars:**
- Anthropic's official Claude Console syntax
- Industry standard (Microsoft Semantic Kernel, LangChain)
- Logic-less templates (business logic stays in code)
- Cross-platform compatibility

---

### Five Templating Primitives

#### 1. ROSTER — Agent & Skill Definitions

Data-driven generation of structured definitions from YAML.

**Use Cases:**
- Agent personality definitions (32 RedTeam analysts, 10 core agents)
- Skill frontmatter generation
- Voice configuration presets

**Example:**
```yaml
# Data: agents.yaml
agents:
  - id: "EN-1"
    name: "The Skeptical Systems Thinker"
    trait: "30 years building distributed systems"
    perspective: "Where does this break at scale?"
```

```handlebars
{{!-- Template: agent_roster.hbs --}}
{{#each agents}}
### {{id}}: {{name}}
**Trait:** {{trait}}
**Perspective:** "{{perspective}}"
{{/each}}
```

#### 2. VOICE — Personality Calibration

Parameterized voice and tone settings for agents.

**Use Cases:**
- Voice parameters (stability, similarity_boost, rate_wpm)
- Character archetype mapping
- Personality trait presets

**Example:**
```yaml
# Data: voice_presets.yaml
presets:
  enthusiast:
    stability: 0.38
    similarity_boost: 0.70
    archetype: "Eager, celebratory, partner energy"
  analyst:
    stability: 0.60
    similarity_boost: 0.92
    archetype: "Confident, authoritative, evidence-based"
```

```handlebars
{{!-- Template: voice_config.hbs --}}
"{{agent.id}}": {
  "stability": {{presets.[agent.archetype].stability}},
  "similarity_boost": {{presets.[agent.archetype].similarity_boost}}
}
```

#### 3. STRUCTURE — Orchestration Order

Renders an order that an orchestrator or a toolchain requires, never an order of thinking. Under § Ideal-State Prompting a numbered list of reasoning moves is choreography and is cut; an order survives only as a tool contract (build, then deploy, then probe) or as the shape of a multi-agent run the orchestrator drives. `Templates/Primitives/Structure.hbs` renders that shape from data, and each phase is written as the output it hands on, so the agents running it are told what each stage delivers, not how to think.

**Use Cases:**
- Rounds of a multi-agent debate (Council's DEBATE): what each round must produce before the next starts
- A deploy or release pipeline whose gates the tools themselves order

**Example:**
```handlebars
{{!-- Template: orchestration_order.hbs --}}
{{#each stages}}
## {{name}}

**Delivers:** {{output}}
**Done when:** {{done_when}}
{{#if tool}}**Tool:** `{{tool}}`{{/if}}

{{/each}}
```

Each agent inside a stage gets a BRIEFING (below) stating that stage's outcome; the stage list itself never carries reasoning steps. `Structure.hbs` itself still labels its levels Phase and Step: in its data, `purpose` carries what the phase delivers and each step is a tool invocation (`action`, `tools`, `output`), never a thinking move.

#### 4. BRIEFING — Agent Context Handoff

How agents receive tasks and context for delegation.

**Use Cases:**
- Research agent queries
- RedTeam analyst prompts
- Development phase handoffs

**Example:**
```handlebars
{{!-- Template: agent_briefing.hbs --}}
# {{briefing.type}} — {{agent.id}}: {{agent.name}}

You are {{agent.personality}}. Your perspective is: "{{agent.perspective}}"

## Context
{{context.summary}}

## Your Task
{{#each briefing.questions}}
{{@index}}. {{this}}
{{/each}}

## Output Format
{{briefing.output_format}}
```

#### 5. GATE — Validation Checklists

Reusable quality and completion checks.

**Use Cases:**
- Art mandatory elements
- Development completion gates
- Research source verification
- OSINT ethical boundaries

**Example:**
```handlebars
{{!-- Template: validation_gate.hbs --}}
### {{gate.name}} Checklist

{{#if gate.mandatory}}
**🚨 MANDATORY (if ANY missing, {{gate.action_on_fail}}):**
{{/if}}

{{#each gate.items}}
- [ ] **{{name}}** — {{description}}
{{/each}}
```

---

### References

**Anthropic Official:**
- [Prompt Templates and Variables](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompt-templates-and-variables)
- [Prompt Generator](https://claude.com/blog/prompt-generator)

**Industry:**
- [LangChain PromptTemplate](https://python.langchain.com/docs/concepts/prompt_templates/)
- [Handlebars.js](https://handlebarsjs.com/)
- [DSPy Signatures](https://dspy.ai/)
