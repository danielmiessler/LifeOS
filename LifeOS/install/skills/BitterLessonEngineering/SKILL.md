---
name: BitterLessonEngineering
evals:
  manual:
    reason: "whether an instruction is indispensable versus unnecessary scaffolding depends on its actual task and constraints"
    falsifier: "the reviewer finds a CUT or MERGE recommendation removes a required safety, tool, or output contract"
metadata:
  short-description: "Audit AI instructions for over-prompting, redundancy, contradictions, and unnecessary scaffolding. Use RedTeam for logical attacks on ideas."
version: 1.0.4.1
description: Audits any AI instruction set for over-prompting by asking whether a smarter model would make each rule unnecessary, then classifies every rule from CUT to KEEP. USE WHEN BLE, bitter lesson, audit setup, over-prompting, trim instructions, dead weight, simplify setup, clean up CLAUDE.md. NOT FOR attacking logical flaws in ideas (RedTeam).
---

# BitterLessonEngineering

Audits any AI instruction set for over-prompting: every rule goes through the Six Questions below and gets one classification from CUT to KEEP, with an estimate of the tokens saved. Two intents: Audit (full system) and QuickCheck (a single file or rule set). The core test for every rule: *"Would a smarter model make this unnecessary?"* If yes, it is scaffolding, not architecture, and a candidate to cut. Unnecessary rules compete for attention with the ones that matter, so a bloated setup produces worse output than a lean one.

## Ideal State

- Every audited rule is first sorted by kind under The First Sort below, and the report counts each kind. A preference is never cut, by judgment, score or ablation; a prescriptive step that is not a keep-class leaves as CUT or as REWRITE to the outcome it protects.
- Every audited rule carries one classification from the table below with a one-line reason, and no keep-class rule (safety gate, verified gotcha, tool contract, output-format contract) is ever marked CUT.
- A rule a deterministic check already holds (a hook, lint, type or test that refuses every form of the mistake, and whose refusal tells the model the fix) is marked ENFORCED and leaves the always-loaded text; a check keyed on a proxy that misses some forms of the mistake does not count.
- No declarative content a model cannot derive (environment facts, domain invariants, API shapes, worked examples) is ever marked CUT; question 6 cuts imperative reasoning steps only.
- No rule is cut as default behavior unless it is still default on the current model and the failure it was added for is truly gone.
- Every report states its scope, the rule count and the verdict counts; a full audit also states estimated savings in lines and tokens.
- The audited files change only after the user approves the trimmed versions.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Audit** | "audit setup", "full audit", "check all rules" | `Intents/Audit.md` |
| **QuickCheck** | "quick check", "check this file", "check these rules" | `Intents/QuickCheck.md` |

## The First Sort

Whether a rule is BLE is decided by its kind, never by the length of the file it sits in. Sort every rule into one kind before asking the Six Questions:

| Kind | What it says | Verdict |
|------|--------------|---------|
| **Preference** | What the principal wants: an outcome, a taste, a word's meaning, who is trusted, which tool is ours | **KEEP.** A smarter model still cannot know it. Questions 2, 3 and 5 may still MERGE, RESOLVE or SHARPEN it. |
| **Move guard** | What must exist before a move is allowed: evidence before a fix or a close, an approval before a deploy, an independent mind before a verdict, a re-check before building on uncertain direction, who rules a contradiction | **KEEP, rigid.** Its purpose is authority, accountability, independence, an external commitment or irreversibility, and a smarter model leaves each of those standing (author bias does not shrink with capability). Constitution § Rigid moves, free work. |
| **Prescriptive step** | How to do something: an order of actions, a method, reasoning choreography | **CUT**, or **REWRITE** as the outcome it protects, unless it is a move guard or safety gate |
| **Verified gotcha** | A non-obvious failure of a tool or the install | **KEEP** where it fires before the mistake; **MOVE to tool** once the tool can make the mistake impossible |
| **Tool contract** | An exact command, path, flag or API shape | **KEEP**, beside the outcome it serves |
| **Safety gate / output-format contract** | An approval or destructive-op guard; a required deliverable shape | **KEEP** |

A with/without ablation measures steps, never preferences: most tasks never exercise a given preference, so an ablation scores it useless and would delete what only the principal could say.

## The Six Questions

Ask each question of every rule, instruction, or preference found; a yes gives the verdict and action in its row.

| # | Question | Verdict | Action |
|---|----------|---------|--------|
| 1 | **Default behavior?** Does Claude already do this without being told? | **CUT** | The model already does this. |
| 2 | **Contradiction?** Does it conflict with another rule in the same or a different file? | **RESOLVE** | Pick one, cut the other. |
| 3 | **Redundancy?** Is it already covered by a different rule or file? | **MERGE** | One location, one statement. |
| 4 | **One-off fix?** Was it added to fix one specific bad output rather than improve outputs generally? | **EVALUATE** | Still relevant, or already learned? |
| 5 | **Vague?** Would Claude interpret it differently every time (e.g., "be more natural", numeric personality scales)? | **SHARPEN** | Add specific DO/DON'T examples, or cut. |
| 6 | **HOW instead of WHAT?** Is it **procedural over-prompting**: does it dictate execution methodology or reasoning choreography ("first analyze X, then consider Y, then decide Z") instead of articulating the ideal state (WHAT done looks like) plus the tools? | **CUT** | Scaffolding, unless it is a keep-class or declarative content. |

Three verdicts sit outside the questions. Content that is loaded but rarely actionable gets **MOVE to on-demand**: load it via the context map (Constitution § Context map) when needed. A rule a deterministic check already holds gets **ENFORCED**: when a hook, lint, type or test refuses every form of the mistake and its refusal tells the model the fix, the prose leaves the always-loaded text, because the model meets the rule at the moment it matters. A preference held this way keeps its words in the check's message, and keeps one line in the text only where it shapes a choice made before any check fires. A rule that is specific, actionable and non-default gets **KEEP**, which is what good instructions look like.

Declarative content is **KEEP**, never scaffolding: environment facts, domain invariants, API shapes and worked examples a model cannot derive. They state what is true, not how to reason, so question 6 does not reach them. Four keep-classes are legitimate HOW, never cut them: **safety-gate** (confirmation/destructive-op guard/approval), **verified-gotcha** (a documented non-obvious failure), **tool-contract** (exact CLI/API/path recipe), **output-format-contract** (required deliverable shape). Deterministic tools (`*.ts`) are exempt. A rule that survives "would a smarter model make this unnecessary?" is either a keep-class or genuine architecture. Infrastructure that makes output checkable (verification harnesses, ISC, data pipelines, routing rules) is architecture; machinery wrapped around the model's reasoning (CoT orchestrators, format parsers, retry cascades, process descriptions that aren't followed) is scaffolding. Full doctrine: `LIFEOS/RULES/Philosophy.md` § Ideal-State Prompting.

## Gotchas

- A check earns ENFORCED only when it covers the outcome, never a proxy for it. The code-sync gate that watched Edit calls never saw changes made through scripts, so the rule it was meant to hold still needed its prose (Constitution § ISS). Make the mistake another way and watch the check refuse it before cutting the text it holds.
- Process doctrine (the Algorithm, a release flow, an SOP) is mostly move guards, and they read like steps. On 2026-10-25 a first pass over the Algorithm marked "reproduce before fixing", "a fresh mind after two failed fixes" and "two re-calls, then the principal rules" as prescriptive steps to cut; all three are guards. Ask what the step protects before calling it method.
- Classify rule lines by what they do. Count prescriptive steps separately from preferences, gotchas and tool contracts so the audit measures the behavior it proposes changing.
- Cutting domain content as choreography costs quality: in the 2026-10-10 skill-quality A/B, FirstPrinciples lost −0.122 after its domain content was cut as methodology and won +0.089 once it was restored.
- Startup context includes the files `LIFEOS/TOOLS/StartupContext.ts` lists (the Constitution, the identity files and the Preferences; a CLAUDE.md the user wrote adds its own `@`-imports) and the `dynamicContext` settings key (the full list of force-loaded sources is `Intents/Audit.md` § Inputs) — `loadAtStartup` was retired at v5.0's move to `@`-imports, and `postCompactRestore` no longer ships in any settings file. A reference to either in an instruction file is dead weight to flag, not a sync obligation. <!-- public PR #2008, @jbmml -->
- Deterministic drift detection exists: `bun ~/.claude/LIFEOS/TOOLS/SkillDriftLint.ts --dir skills/ [--strict] [--top N]` (ported from @rpriven, public issue #1523). It is an advisory-only V1/V2 pattern scan: use it to find candidates mechanically, then judge each against the four keep-classes with this skill's questions. Drift grows back after every cut; the linter is the continuous check, this skill is the judgment.

## Examples

**Example 1: Full system audit**
```
User: "Run BLE on my setup"
→ Audit intent
→ A categorized report over every force-loaded file with estimated token savings, trimmed versions offered for approval
```

**Example 2: Check a single file**
```
User: "Quick check this CLAUDE.md"
→ QuickCheck intent
→ A concise keep/cut/sharpen verdict for every rule in the file
```

**Example 3: Post-cleanup validation**
```
User: "I trimmed my rules, check if anything's still redundant"
→ Audit intent
→ Any surviving dead weight flagged against current Claude defaults
```
