---
provenance: template
---

# WORKFLOWS

**Purpose:** The home of your workflow definitions. Everything LifeOS does on a schedule or on demand (reminders, follow-ups, recurring jobs, multi-step work) is one definition file here.

**What lives here:** One `<name>.workflow.yaml` per workflow. The name is lowercase words joined by hyphens. Steps can be code, a model call, a judgment-layer question, an agent or a human hand-off, each with a schema-checked contract. Create, check and run them with the `workflow` command:

```bash
bun LIFEOS/WORKFLOWS/workflow.ts help --json
```

**How it gets populated:** By you, or by asking your DA to "make a workflow for X" (the Workflows skill scaffolds, validates and schedules it). Do not create a second scheduler elsewhere; a job that this folder does not show is invisible to Pulse `/workflows`.

**Sample state for fresh installs:** This README, `statusline-refresh.workflow.yaml` (the every-minute refresher for the statusline's shared caches: tide, usage, weather and the rest) and `observability-prune.workflow.yaml` (the nightly archive of log rows past 30 days from `MEMORY/OBSERVABILITY`, so the logs stay bounded). `vigil-tick.workflow.yaml` is Vigil's five-minute tick; it ships paused, and on Linux `bun LIFEOS/VIGIL/InstallVigil.ts` resumes and schedules it (on macOS the tick is the `com.lifeos.vigil` launchd agent instead). `cost-aggregation`, `memory-consolidation` and `proposal-gc` are the three stock Pulse crons as workflows; they ship paused because Pulse still runs them. To move one into Workflows, turn its Pulse job off in `USER/CONFIG/PULSE.user.toml` (a `[[job]]` with the same `name`, its `schedule` and `enabled = false`), then `bun LIFEOS/WORKFLOWS/workflow.ts resume <name>`. `pulse-observer-leak.workflow.yaml` is the observer-mode leak probe Pulse runs by name after each dashboard build; it ships paused, so only its daily schedule waits for `bun LIFEOS/WORKFLOWS/workflow.ts resume pulse-observer-leak`. The statusline setup component installs the schedules; `bun LIFEOS/WORKFLOWS/workflow.ts list` shows it. Run history is written to `MEMORY/STATE/workflows/runs.jsonl` on the first run.
