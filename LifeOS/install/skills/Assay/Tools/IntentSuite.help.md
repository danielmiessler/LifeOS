# IntentSuite.ts — a saved suite per skill intent

Every intent whose Ideal State compiles has a saved suite, so an edit to the intent is re-measured against outputs that passed under it before (AssaySystem.md § Intents as the criteria source, "Per change"). A suite holds the compiled check set per output kind, the intent revision it came from, and up to five goldens: recent outputs that passed under the intent, referenced by path and sha256 and never copied. Suites live one file per skill in `LIFEOS/USER/ASSAY/intent-suites/<Skill>.json` (override: `LIFEOS_INTENT_SUITES`).

## Commands

```
bun skills/Assay/Tools/IntentSuite.ts save [--json]
bun skills/Assay/Tools/IntentSuite.ts changed [--json]
bun skills/Assay/Tools/IntentSuite.ts rerun [--limit N] [--json]
bun skills/Assay/Tools/IntentSuite.ts status [--json]
```

- `save` writes a suite for every compiling intent that has none, refreshes every suite's goldens (a golden whose bytes changed or vanished drops out), and marks a suite pending the first time its intent's revision differs from its last run. It never replaces a pending suite's check set. Deterministic, no model.
- `changed` lists every intent whose revision moved since its suite last ran, with the checks the edit dropped and how many it added. Deterministic, no model; `/ic`'s `intent-suites` check calls it.
- `rerun` is the judged leg, run by the daily `assay-intent-suites` workflow: each pending intent's goldens go back through `Proof.ts run --intent` with judgment. A golden that passed before and fails now writes a regression event through Replay. A finished intent takes the new revision and check set; one with no goldens is re-baselined with no run; an unavailable verdict leaves it pending for the next run. `--limit N` caps the goldens re-run per call (default 20).
- `status` counts suites, compiling intents with no suite, suites with goldens, pending suites, and overdue ones (pending over 24 hours with goldens).

Exit: 0 ok · 1 overdue or missing suites (`status`) or a regression (`rerun`) · 64 usage.
