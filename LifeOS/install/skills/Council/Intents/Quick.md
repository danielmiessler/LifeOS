# Quick

A fast council check: one blind round, so three independent positions on a question with no cross-examination.

## Ideal State

- The deliverable opens with a call of Proceed, Reconsider or Need full debate, and the reason for it in a sentence.
- The verdict carries the same fields as a full council (recommended path, where the members agree, where they split, the strongest objection standing, what would change it), each read from the three blind positions.
- Every member's position came from one single parallel round in which no member saw another's answer, each named by the model that ran.
- When options were given, agreement is stated from the choices the tool tallied; when none were, the verdict says agreement was read from the positions and not measured.
- When the positions differ in substance, or a member's own weakest point is one the others did not answer, the call is Need full debate.
- Every lab that was asked and did not answer is named on a Missing line with the reason; a council in which every lab answered carries no Missing line.

## Anti-criteria

- Quick never turns into a full debate: it stays a single round, and complex decisions escalate to DEBATE instead.
- No persona, role or stance assigned to a member, and no brief that differs from one member to another; a member is identified only by its letter and the model that ran.
- No claim that the members agree when the tool's map says consensus was not measured or is no.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Inputs

- The question to check, stated neutrally
- Optional: the options, which let the tool measure agreement in one round
- Optional: the file being checked (a design, a plan, a diff)

## Tool contract

```bash
bun ${LIFEOS_SKILL_DIR}/Tools/Council.ts run --question "<the question>" --depth quick \
  [--option "<option>"]... [--context <file>]... [--out <dir>]
bun ${LIFEOS_SKILL_DIR}/Tools/Council.ts check <dir>/council.json --verdict <dir>/verdict.md
```

One round, all members in parallel. Exit codes and the other flags are the same as `Intents/Debate.md` § Tool contract. On a pass `check` writes `council.md` and, beside it, `council.html`, the page a reader is handed.

## Output format

`OutputFormat.md`, with the `**Call:**` line directly under the header.

### When to Escalate

When the call is Need full debate, the answer ends with:

```
This topic has enough complexity for a full council debate.
Run: "Council: [topic]" for cross-examination across the three labs.
```
