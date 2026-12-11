# Rewind

Rebuild a past Claude Code turn as a fixture and compare the original and revised prompts on the same model. For code or guard fixes, use the rebuilt conditions in a regression test.

## Ideal State

- The fixture exists and passed `--check` before any replay ran, and the report names its session and turn (or the Errata id it was found from).
- Every condition the turn row did not record and the replay depended on is stated with `--assume key=value`, and the report lists those assumptions.
- The replay verdict says whether the miss flipped and names how it was proven: a prompt or behavior fix by paired turn replay (`Assay.ts replay --turn`, an unfixed control arm against the fixed one on one pinned model, read as pass rates), a code or guard fix by a regression test that fails on the pre-fix commit and passes on the fix. `Review.ts prove` runs either and is the only way an Upgrades record reads verified. The guard-flip replay of recorded tool calls retired with the PreToolUse dispatcher on 2026-10-24.
- When the turn cannot be rebuilt because something was never recorded, the report names the missing field and files it as a criterion on the Replay ISA, or says where it should be filed when the ISA is absent.

## Anti-criteria

- Never presents a rebuilt turn as a recording of the model's answer; it reproduces the conditions, not the sampled output.
- Never claims a prompt or doctrine fix is proven by a guard replay.
- Skip paired replay when the user asks to keep the result out of Replay. Each paired replay writes one `turn-replay` row and reports a write failure on stderr.

## Tool contract

```bash
bun LIFEOS/REPLAY/Rewind.ts input <session> <promptIndex> [--assume key=value ...] [--source why] [--check] [--json]
bun LIFEOS/REPLAY/Rewind.ts input <session> --errata <id> [--assume key=value ...] [--check] [--json]
bun LIFEOS/ASSAY/Assay.ts replay --turn <fixture> (--fix <prompt file> | --fix-append <file>) (--expect|--refute <regex>)... [--k 5] [--json]
bun LIFEOS/REVIEW/Review.ts prove <upgrade id> [--miss <ERR-id|session:turn>] [--kind turn-replay|regression|escape-replay]
```

### Intent-to-Flag Mapping

| User says | Flag | Effect |
|-----------|------|--------|
| "the turn behind that complaint" | `--errata <id>` | finds the turn from the Errata entry |
| "assume the desk was idle" | `--assume <key>=<value>` | states a condition the row lacks, recorded in the fixture |

## Output format

Lead with the verdict and proof tier. Give the fixture path and assumptions. For paired replay, report the pinned model and the control and treatment pass counts, including any failed calls. For a regression test, name the test and give its before-and-after result.
