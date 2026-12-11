# Review

LifeOS reviewing itself on a daily, weekly and monthly cadence. It is recommend-only: it writes its own state under `LIFEOS/USER/REVIEW/`, emits Vigil events when Vigil is installed, files one Upgrades record when the principal says yes to a recommendation, files one for each standing directive still unanswered after 48 hours (and links it on that Errata row), and writes a measured watch's verdict onto the applied Upgrades record it names as a note. An applied change reaches `verified` only through `prove`: its miss is run unfixed and fixed, the run is written as evidence, and the Upgrades proof gate reads that evidence itself. Nothing else in the system changes because of it.

| Command | What it does |
|---|---|
| `bun LIFEOS/REVIEW/Review.ts daily [--json]` | Instrument health, control chart, new clusters, due watches, rollbacks re-measured at hand-back age, proof states, and the time-budget section (files one time-budget decision when a slot is free, only for an intent timed on at least 3 asks), then the daily proof step (`prove-due`) |
| `bun LIFEOS/REVIEW/Review.ts weekly [--json] [--dry-run]` | Pools every generator, ranks them, files at most three decisions: one idea from the Knowledge Archive when none is open, the rest from one model call; an unanswered decision 5+ days old gives its slot back, a rollback never does (it is re-measured instead) |
| `bun LIFEOS/REVIEW/Review.ts rank [--json] [--dry-run] [--force]` | Hourly: ranks the recommended queue and keeps the top 30 by impact, each with a one-line reason, in one model call; an unchanged set reuses the stored rank until it is a day old |
| `bun LIFEOS/REVIEW/Review.ts monthly [--json]` | Scores predictions, writes the scorecard and a label batch |
| `bun LIFEOS/REVIEW/Review.ts list [--json]` | Open recommendations, a rollback still worse at its re-measure first |
| `bun LIFEOS/REVIEW/Review.ts decide <id> y\|n [--note "…"]` | The principal's yes or no |
| `bun LIFEOS/REVIEW/Review.ts ask <upgrade-id> --question Q --why W [--plan]` | Files the principal's call on one Upgrades record as a decision when a slot is free; a yes or no settles the record; `--plan` marks an answer that needs a must-ask or plan-hold step, settled as a plan in the terminal instead of one click |
| `bun LIFEOS/REVIEW/Review.ts status --json` | Everything the Pulse `/review` page shows, with each applied change's proof state |
| `bun LIFEOS/REVIEW/Review.ts proofs [--all] [--json]` | Read-only: each applied change proved, provable, or `owed` with its reason |
| `bun LIFEOS/REVIEW/Review.ts prove <id> [flags]` | Proves one applied change on a miss in its `answers` through turn-replay, regression (sandboxed arms on the pre-fix and fixed commits) or escape-replay, and writes the run as evidence; see the header of `Review.ts` for the flags |
| `bun LIFEOS/REVIEW/Review.ts prove-due [--json]` | The daily proof step alone: proves recorded regression plans and triages plan-less turn-replay records through Rewind, within the budget in `LIFEOS/USER/REVIEW/proof-budget.json` (records, minutes, Rewind reads), with no model call |
| `bun LIFEOS/REVIEW/Review.ts budgets [--json]` | Read-only: every intent's 7-day median ask-to-done against its budget (intent file `budget:`, then SKILL.md `budget:`, then the class default in `time-budgets.json`), in three lists: over, within, unbudgeted |

The Pulse module `LIFEOS/PULSE/modules/review.ts` serves the same data at `GET /api/review` and accepts decisions and labels over `POST /api/review/decide` and `POST /api/review/label`.

## Proof, and its limits

`prove` is the only path to `verified`. It runs the arms itself and writes each run as evidence in `LIFEOS/USER/REVIEW/proofs/<ev-id>.json`: the record, the miss, what ran (fixture, test name, commits, case, k) and each arm's raw output, hashed over the whole content. `Upgrades.ts verify <id> --evidence <ev-id>` (what `prove` calls) reads that file, checks the hash, and re-derives the counts from the raw output; a caller cannot hand it counts. Each run must be bound to the miss: the replay fixture is rebuilt from it, a regression case's name carries its id, an escape case's source names it. Replay and escape splits must read better by Assay's `proportionVerdict`; an escape arm runs at least 4 trials.

Stated limits:
- The content hash shows the evidence was not edited after it was written. It does not show who wrote it: anyone who can write Review's store can write a file there.
- A regression arm runs on a `git archive` of its commit in a temp dir, with HOME, `CLAUDE_CONFIG_DIR`, `LIFEOS_DIR` and `LIFEOS_SKILLS_DIR` pointed into it and `LIFEOS/USER` replaced by an empty dir. A case file that names an absolute home path is refused. A module the case imports that reads an absolute path is not detected.
- The fixed arm runs the committed tree, so a fix still uncommitted cannot be proved; commit it first.
