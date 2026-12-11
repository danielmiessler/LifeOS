# Debate

A full council on one decision: a blind round, cross-examination until positions stop moving, and a verdict over the checked transcript.

## Ideal State

- The deliverable opens with the verdict: the recommended path, where the members agree, where they split, the strongest objection still standing against the recommendation, and what evidence or change would flip it, each in the shape under Output format.
- Every statement the verdict makes about agreement or disagreement matches the computed map in the transcript below it: a pair the map shows split is named as split, and consensus is claimed only where the map says yes.
- The recommendation resolves rather than summarizes: it is one path, with the reason it beats the alternative a member argued for.
- The transcript shows every member's blind round-one position and every cross-examination turn in order, each member named by the model that ran.
- In each cross-examination round every member answered every other member with a stance and, where it disagreed, a specific objection to that member's actual point.
- Every member whose position changed states in the transcript what moved it.
- The material the decision turns on was passed as context files, and the transcript lists each file every member read in full.
- Every lab that was asked and did not answer is named on a Missing line with the reason; a council in which every lab answered carries no Missing line.

## Anti-criteria

- No forced consensus: remaining disagreements are stated, because forced consensus is worse than acknowledged tension.
- No persona, role or stance assigned to a member, and no brief that differs from one member to another; a member is identified only by its letter and the model that ran.
- No verdict delivered from a run that `check` refused, and no missing member's position written in by the session.
- No summary of the artifact standing in for the artifact when the file could have been passed as context.
- No question that argues for an answer: the question names no option as the current, new or preferred design.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Inputs

- The decision or question, stated neutrally
- Optional: the options, when the decision is a choice among known ones
- Optional: the files the decision turns on (a plan, a design, a diff, measured facts)
- Optional: depth `deep` when the principal asked for depth or the decision is expensive to get wrong

## Tool contract

```bash
# 1. Run the council. Prints the transcript; writes council.json and transcript.md into --out.
bun ${LIFEOS_SKILL_DIR}/Tools/Council.ts run --question "<the decision>" \
  [--option "<option>"]... [--context <file>]... [--depth full|deep] [--out <dir>]

# 2. Write verdict.md from the run (OutputFormat.md), then check both. On a pass it writes the deliverable:
#    the verdict followed by the transcript, at <dir>/council.md unless --deliverable names another path, and beside
#    it the page a reader is handed, <dir>/council.html (the same content, designed; OutputFormat.md).
bun ${LIFEOS_SKILL_DIR}/Tools/Council.ts check <dir>/council.json --verdict <dir>/verdict.md

# 3. Grade the deliverable against this intent before it is handed over.
bun ~/.claude/skills/Assay/Tools/Proof.ts run --artifact <dir>/council.md --intent ${LIFEOS_SKILL_DIR}/Intents/Debate.md
```

`run` exits 0 when the council holds, 2 when fewer than two labs answered (report it; there is no council to deliver), 64 on a usage error. `check` exits 1 and prints one `✗` line per failure.

### Intent-to-Flag Mapping

| The request | Flag |
|---|---|
| A choice among named options | one `--option` per option (two or more) |
| A plan, design, diff or data the decision turns on | one `--context` per file, whole; over 400,000 bytes in total is refused, so pass the part that matters |
| "go deep", or a decision that is expensive to get wrong | `--depth deep` (one more round allowed; `full` already runs each lab's top level) |
| A lab is down or was not asked for | `--members anthropic,openai` (two labs is the floor) |
| The run belongs to an ISA or a project | `--out <that work directory>/council`; otherwise a temp directory, printed on stderr |
| The question is long or holds quotes | `--question @<file>`, or `--question -` and pipe it in |

## Gotchas

- The stop rule is code, so the round count is not a setting: consensus after the first cross-examination ends the council in two rounds, a real split gets one more round so each member answers the objections against it, and `full` never runs past four (`Tools/Council.help.md` § Stop rule).
- A member cannot look anything up. A fact the decision needs and nobody has measured is a Research run first, passed in as a context file.
- A context file or question carrying a credential shape is refused before any call.
- When a member moves in the last round, the other members' stances toward it answer a position it no longer holds. The map marks those pairs out of date and reads consensus as not measured; the verdict reports the final positions and says the stances predate the move, never "they disagree".

## Output format

The verdict and deliverable follow `OutputFormat.md`. The transcript is the tool's own rendering; it is delivered as written, never retyped.

A full council waits for each round's members before starting the next. Quick check runs one round at `high`. Larger context files can increase the time each call takes.
