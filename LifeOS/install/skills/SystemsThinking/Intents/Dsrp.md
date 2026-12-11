# Dsrp

A DSRP read of a system, plan, design or idea (Distinctions, Systems, Relationships, Perspectives): what it separates from what, how it is grouped, what its relationships carry, and whose point of view it was built from, reported as the gaps that would change a decision.

## Ideal State

- Every boundary the conclusion rests on names both sides: what the thing is and what was left on the other side. Anything sitting in an unexamined other side (an unmeasured surface, an out-of-scope bucket, a default category) is opened and sorted before it is read as empty.
- The subject is grouped at least two ways: the grouping it arrived in (owners, folders, an org chart) and one cut by what actually flows end to end (a request, a goal, one person's path through it). Anything healthy in one grouping and failing in the other is reported.
- Each relationship the conclusion depends on is described as a thing with parts: what crosses it and in which direction, what each side assumes about the other, who or what owns it, and how it fails.
- Each proposed change is traced to what reacts to it: the cost it places on a neighbor, and any other goal it feeds or starves.
- The analysis names the point of view the subject was built from, then looks from at least two others that actually touch it (a first-time user, an adversary, a downstream caller, whoever maintains it later, someone it affects who never asked for it) and reports what exists only from there.
- Findings lead the output, ranked by the decision each would change, and each is tied to evidence read at its source; an inferred finding is marked as inferred.

## Anti-criteria

- Never a four-heading form filled for completeness: a pattern that surfaced nothing decision-changing gets one line, never padding.
- No point of view is invented that does not touch the system; the viewers are whoever or whatever actually meets it.
- An alternative grouping is a diagnostic view only; it never restates or blurs who owns what.
- A missing relationship is flagged for review, never fabricated.
- Feedback dynamics are not worked out here; loops, delays and polarity belong in CausalLoop.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Inputs

- A system, plan, design, ISA, document or idea, with the paths and measured facts the request supplies.

## Output format

```
🔷 DSRP READ: [subject]

BUILT FROM: [the point of view the subject assumes]

FINDINGS (ranked by the decision each changes):
1. [D|S|R|P] [finding] | evidence: [path or fact] | changes: [decision]
2. ...

DISTINCTIONS:
- [boundary] | other side: [what sits there] | [sorted / still unexamined]

SYSTEMS:
- Given grouping: [...]
- Flow grouping: [...]
- Mismatch: [healthy in one, failing in the other]

RELATIONSHIPS:
- [A to B] | carries: [...] | assumes: [...] | owner: [...] | fails by: [...]

PERSPECTIVES:
- From [point]: [what exists only from here]

NOTHING NEW: [patterns that surfaced nothing, one line]
```

## References

- DSRP is Derek and Laura Cabrera's framework: Distinctions (identity and other), Systems (part and whole), Relationships (action and reaction), Perspectives (point and view).
- Hand-off: relationships found here give CausalLoop its candidate variables and arrows (`Intents/CausalLoop.md`), and its groupings seed a ConceptMap (`Intents/ConceptMap.md`).
- Consult `../Foundation.md` when a boundary is contested.
