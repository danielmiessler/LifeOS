---
name: Council
metadata:
  short-description: "Put one decision to a strong model from each lab with the same brief, and get a verdict plus the disagreement that remains."
version: 1.0.2.6
description: "Puts one decision or question to one strong model from each lab (Anthropic, OpenAI, Google, xAI) with the same brief and no personas: a blind first round, cross-examination, an agreement map computed in code, and a verdict naming the recommended path and the disagreement that remains, run as a multi-round DEBATE or a one-round QUICK check. USE WHEN council, debate, multiple perspectives, weigh options, deliberate, get different views, what would experts say, what do the other models think, second opinions from other labs, pros and cons. NOT FOR pure adversarial attack (use RedTeam), or several critics reviewing a finished artifact (the CriticPanel workflow)."
---

# Council

Council puts one decision to one strong model from each lab and reports what they conclude, where they still split, and what would settle it. Every member gets the same brief: the same question, the same material, the same instructions, with no persona, role or stance. The members differ only in which lab trained them, so a disagreement between them is one the question produced, never one a script assigned.

`Tools/Council.ts` owns the moves. It sends the brief, keeps round one blind, shows members to each other only as letters during cross-examination, stops the rounds when positions stop moving, names any lab that did not answer, and computes the agreement map from the transcript. The session writes the verdict from that run, and `check` refuses a verdict that does not match it. DEBATE runs up to four rounds (five at depth `deep`); QUICK runs the blind round only.

## Ideal State

- Every member of a council received the same system prompt, question and material, byte for byte, with no persona, role or stance; members differ only by the lab whose model answered.
- A council has members from at least two labs, four by default, each named by the model that actually ran; a lab that failed, or whose call was answered by another lab, is named as missing with the reason, never substituted and never silently dropped.
- Members argue from the material itself: the files the decision turns on reached every member whole, and the transcript lists them.
- Every statement the verdict makes about agreement or disagreement matches the agreement map the tool computed from the transcript.
- The output ends in a usable verdict (a recommended path for DEBATE; Proceed, Reconsider or Need full debate for QUICK) that names the strongest objection still standing and states remaining disagreement instead of forcing consensus.
- The answer delivered is the finished council: `Council.ts check` passed on the run and its verdict, and no member's turn is still running.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Debate** | "council", "debate", a decision worth cross-examination (blind round, then cross-examination until positions settle, transcript + verdict) | `Intents/Debate.md` |
| **Quick** | "quick council check", fast independent positions (one blind round) | `Intents/Quick.md` |

| File | Read when |
|------|-----------|
| `CouncilMembers.md` | why members share one brief, which labs sit on a council, depth and level, and what a member sees in each round |
| `OutputFormat.md` | the verdict and deliverable format, in both intents |
| `Tools/Council.help.md` | every flag, the run file's fields, the stop rule and exit codes |
| `Setup.md` | first-time setup: the OpenAI login, the Google sign-in and the xAI key the other three labs need, and a read-only check |

Council weighs a decision. Pure adversarial attack is not a Council intent (the RedTeam skill), and neither is a panel of critics reviewing a finished artifact (the CriticPanel workflow).

## Data & Config

User customizations live at `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Council/` (`configRoot` is `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`). When that directory exists, its PREFERENCES.md, configurations and resources override the defaults here; when it is absent, the defaults stand. `config.json` there may name the model a lab's seat runs (`seat_models`, lab to a `models.ts` registry key; `CouncilMembers.md` § The labs); with no file every seat runs its lab's strongest model.

First-time setup for the four labs is in [Setup.md](Setup.md).

## Integration

**Works well with:**
- **Research** - Gather the facts first and pass them as a context file; a member cannot look anything up
- **RedTeam** - Pure adversarial attack on the path the council recommends

## Gotchas

- Members are direct model calls, never subagents. In the 2026-09-18 paired probe each subagent member cost about 100k tokens of injected context and one wrapped its answer in a report about itself, while the direct call held its shape on all four (`CouncilMembers.md` § Launch).
- Personas were removed on 2026-11-15. A member given a stance ("believes push-first, will attack SSE") performs it, so the friction was scripted before anyone had thought. Do not bring them back as an option; when the wish is coverage of angles rather than independent judgment, that is IterativeDepth.
- The question is the brief, and every member reads the same one. A leading question tilts every member the same way, and every lab agreeing with a tilted brief looks exactly like consensus. State the decision neutrally and put the facts in context files; on the first proof run (2026-11-15) the question called one option "the new design", and Assay's grade of the deliverable flagged it. When an angle must be covered (security, cost), write it into the question for every member; a concern handed to one member is read by one lab and can no longer be told apart from that lab's own view.
- The Google member runs on the Antigravity plan login first and is paid per token on `GOOGLE_API_KEY` only when the plan cannot serve the call; the Anthropic and OpenAI members run on subscription logins. The xAI member has no subscription path: it runs through `LIFEOS/TOOLS/GrokQuery.ts` on `XAI_API_KEY`, paid per token on every call.
- With four seats a council can end two against two, and one seat can stand alone against three. The map counts seats and never weighs them, and the verdict is written from the evidence: a lone dissent is a lead to check against the material, and a tie is reported as a split with what would settle it, never broken by counting seats or by which lab spoke. On the first four-lab run (2026-12-13) all four seats, asked exactly this, answered the same way.

## Examples

```
User: "Council: Should we use WebSockets or SSE?"
→ Debate intent: the question with both options, the service's requirements doc as context, four labs
→ A verdict with the recommended path, where the members split, the strongest objection standing and what would flip it, over the checked transcript

User: "Quick council check: Is this API design reasonable?"
→ Quick intent: the design file as context, one blind round
→ Four independent positions and a Proceed / Reconsider / Need full debate call

User: "Council: Is AI overhyped?"
→ Debate intent: the question as asked, no options
→ A transcript where a position that moved says what moved it, and the split that survives cross-examination is stated, not smoothed over
```
