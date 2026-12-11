---
provenance: template
version: 1.0.0.0
---

# Writing — Preferences

> Example only: no skill reads this file. To use it, copy it to `PREFERENCES.md` in this folder and replace the example values with your own.

Optional. Writing tastes that `LIFEOS/DOCUMENTATION/Writing/AIWritingPatterns.md` and the Writing skill read at audit time. Delete this file to keep the generic pattern severities. Voice itself lives in `LIFEOS/USER/PRINCIPAL/WRITINGSTYLE.md`.

`## Register rubric` (last section) replaces the voice judge's neutral register rubric, which grades a draft against your exemplars; its whole body is the rubric, so keep commentary out of it. A body of exactly `none` drops the register dimension. Delete the section to keep the neutral default. Posts have no register rubric: a blind AI-writing audit decides them (`VoiceJudge.ts --short`).

## Severity overrides

- **Negations of any shape are a hard P0 ban** in Alex Example's voice. Full rule: `WRITINGSTYLE.md` § No Negations.

## House vocabulary (never flagged)

Words the writer uses on purpose, which an AI-pattern audit must not flag even where the generic pattern list would.

- `flywheel` — Alex Example's own strategy vocabulary.

## Register rubric

Is the register calm and exact rather than breathless?

5 — Claims are stated at the strength the evidence supports. Concrete examples carry the stakes.
3 — Even, but vague.
1 — Breathless or portentous. Ends on an abstraction.
