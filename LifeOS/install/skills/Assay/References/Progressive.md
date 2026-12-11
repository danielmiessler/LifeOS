# Progressive verification

## Outcome

Each criterion gets evidence of the right kind at the right time. Ordinary checks are fast and token-free; scheduled integrity and explicit build checks spend only on the judgments the criterion needs. Reuse ISAFormat's lanes, stages and cadence; never add a parallel scheduler.

| Occasion | Evidence | Execution |
|---|---|---|
| Development loop, critical checks, fleet ticks | Small deterministic behavioral asserts, including known-bad fixtures | Liveness only, inference disabled |
| Slower or scaled testing | Integration, property and load asserts | Inference disabled in every child |
| Scheduled semantic integrity | Calibrated rubric on the remaining quality criterion | ISA `integrity@6h` or another justified cadence; existing monitor owns timing |
| Candidate selection | Flipped tournament and independent acceptance checks | Build-lane `pairwise`, later stage |

Assay resolves each criterion's row at the cheapest honest tier (code assert, then the judgment layer, then a model judge, then the principal). Development Test and the deploy probes call it, and it is not the eval system itself.

Stage is dependency order, not intelligence. A higher stage runs only when every lower prerequisite for that criterion passed on the same evidence.

## Escalation inside a judged assert

Escalation is one step, from the judgment layer's engine to the model judge. A judged assert asks the engine first: an `llm-assert` as a noul, an anchored `llm-rubric` as a score. A confident answer from a caller in enforce mode resolves the assert, except for a small holdout (`GLANCE_ENFORCE_HOLDOUT` in `Tools/Judge.ts`) that still runs the model judge so agreement stays measured. The middle band escalates to the model judge as UNKNOWN (recorded as `UNKNOWN` for a noul, `below threshold` for a score). A shadow caller or question, an engine error, or an unanchored rubric escalates too, with its own reason recorded in `jev.escalate_reason` (the stored field keeps the name of the engine retired 2026-10-10).

Nothing climbs beyond the model judge, which runs at the suite's calibrated level (else 'high'). The one exception is a format repair: a cheap judge that returns an unparseable verdict gets one retry at 'high'. There is no retry-until-pass. A quality failure stays a failure, and a stronger judge is chosen only when calibration shows the cheaper level is inadequate. Uncalibrated runs stay provisional.

## Skills

A skill's `evals:` declarations run through the same runner as an ISA's rows. Deterministic commands run from the installation root at stage 1. Named suites run at build stage 2, after commands pass. Manual exceptions remain observations owed. A suite-only skill cannot report a successful fast test with zero executed checks.

Slow commands may declare `lane: integrity` or `lane: build` and a positive `stage`. For workflow-specific prerequisites, cadences or tournaments, use the owning ISA's Test Strategy. Skill-wide evidence covers only the behaviors its cases exercise.

Where the Bunker harness is installed, `--deep --asserts` adds the slow lane.
