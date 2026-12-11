# ViewResults Intent

Inspect eval results, trends, saturation, and shrinkage.

## Ideal State

- Every score trend is read per judge: a trend spanning a judge, rubric or anchor change is flagged as two series (`latest.json` carries `judge_level` and `ts`), never averaged across.
- Capability suites at pass^k 100% for 3+ runs are named as saturated and ready to graduate (Anthropic lifecycle), with a harder suite as the next step.
- An intent edited since its suite last ran is named with the checks the edit dropped, and an intent pending re-measurement over a day is called out as the re-run not happening.
- Every intent with receipts is reported with its runs and pass rate, an intent that passed all of 30 or more runs is named saturated, and the share of receipts that name no ideal state is reported with the callers behind it.
- Judged residue per suite is reported and expected to fall over time; a flat high residue is called out as disagreement mining not happening (Calibrate intent).
- Every conclusion cites the transcripts it rests on, and no conclusion rests on the number alone: the transcript is the finding.

## Anti-criteria

- Averaging scores across a judge change.
- Reporting a trend without having read the transcripts behind it.
- Graduating a capability suite that has not held saturation.

## Tool contract

```bash
bun ${LIFEOS_SKILL_DIR}/Tools/SuiteManager.ts list [--json]     # every suite + last result + residue
bun ${LIFEOS_SKILL_DIR}/Tools/SuiteManager.ts saturation        # capability suites ready to graduate
bun ${LIFEOS_SKILL_DIR}/Tools/SuiteManager.ts graduate <suite>  # capability → regression (USER suites)
bun ${LIFEOS_SKILL_DIR}/Tools/Calibrate.ts --residue            # judged-residue shrinkage report
bun ${LIFEOS_SKILL_DIR}/Tools/Proof.ts report [--days N] [--json]  # receipts by ideal-state source, per-intent pass rate, saturation
bun ${LIFEOS_SKILL_DIR}/Tools/IntentSuite.ts changed [--json]       # intents edited since their suite last ran, with dropped checks
bun ${LIFEOS_SKILL_DIR}/Tools/IntentSuite.ts status [--json]        # suites, missing, pending, overdue re-runs
```

### Intent-to-Flag Mapping

| Ask | Command |
|---|---|
| which intents are saturated, how each intent is doing | `Proof.ts report` (30 days) |
| how many receipts measured nothing, and why | `Proof.ts report --days 7` |
| which intents changed and what checks they lost | `IntentSuite.ts changed` |
| is the daily re-run keeping up | `IntentSuite.ts status` |
| the same, for a script | add `--json` |

Raw records: `MEMORY/STATE/Evals-Results/<suite>/latest.json` (headline + stats + judge metadata), `<run_id>/run.json` (full per-trial transcripts and assert results), `compare_*.json` (paired comparisons).
