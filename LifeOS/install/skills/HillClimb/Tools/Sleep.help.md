# Sleep.ts - Help Documentation

HillClimb's sleep mode. Queue a climb, and each night the `hillclimb-sleep` workflow dreams one generation for it from a sourced roster (Population.ts), every slot asked on its own vendor through `LIFEOS/TOOLS/Inference.ts`. The morning gets a report in the climb ledger and one Replay event; a dream night files no Review record, since only a measured win (`HillClimb.ts close`) reaches the principal. Nothing lands without the principal's yes.

## Commands

### `on <climb>`
Queues an open climb (the "sleep on it" verb). Flags: `--n` slots (6), `--preset` (dream), `--sources a,b` (all by default), `--validate "<cmd>"` (the target's build check, run per proposal as in `Population.ts generation --validate`), `--measure "<cmd>"` (a train-only scorer: gets the proposal in `$HILLCLIMB_PROPOSAL_FILE`, prints a number last on stdout), `--grammar "<text>"` or `--grammar @file` (the edit grammar proposals are written in). Re-queuing updates the settings and keeps the last run time. An unknown or closed climb is refused. `--validate-timeout <seconds>` (10 to 3600) gives the build step the time its builder needs; without it each build is cut at 120 s.

A failed build carries its reason (the first line of its error) into the morning report, and a night where half or more of the proposals fail to build raises a medium event naming the commonest reason. A climb with neither `--measure` nor `--measure-test` is dreamed on for at most 7 nights, then skipped with a medium event asking for a measure or its removal (Assay ISA ISC-1124, ISC-1125).

With `--measure-test "<cmd>"` (and `--measure-top <n>`, 2 by default) the climb becomes a night climb: the command gets each proposal in `$HILLCLIMB_PROPOSAL_FILE` and prints the path of a run file scored on every case (holdout cases are never read), and the night measures its top proposals by train score through `HillClimb.ts exp --from-run --keep`.

### `off <climb>` · `list`
Removes a climb from the queue; prints the queue.

### `run [--max 3] [--dry-run]`
Dreams the `--max` (3 by default) least recently dreamed climbs. `--dry-run` still asks the proposers and writes the generation, draw and report inside the climb ledger; it skips only what leaves it (the Replay event) and the queue's last-run update. For each: draws a roster with sources and material (recorded in `ideate/draws.jsonl` with `by: "sleep"`), asks every slot, maps each reply's JSON array into proposals (origin always the slot's; only hypothesis, kind, kind_as_proposed and p are kept), persists them through `recordGeneration` (with `--off-roster` naming the failed slots when a band or vendor went missing), runs `--measure` on built proposals, and writes `ideate/sleep-<date>-g<NNN>.md` and `.json`. Then it writes one Replay event for the run (`--source hillclimb-sleep --kind ai`) naming each report path. It files no Upgrades record (ideation ISA ISC-43, 2026-11-13). An empty queue writes the event with the survey's top three hills and dreams nothing.

Never written by a run: a holdout read, a close, or anything outside the climb ledger. Without `--measure-test` a run writes no experiment row either, and train scores live in the night report only. With it (a night climb, ideation ISA F10), the top proposals go through `exp --from-run --keep`, so the code keep rule decides; a refused keep is recorded as a revert with the refusal in the report, and a keep that already clears `winOf` raises one medium candidate-win event (the holdout still reads at close).

## Environment

`$HILLCLIMB_SLEEP_PROPOSER` replaces the Inference.ts call with a shell command (slot JSON on stdin, prompts in `$HILLCLIMB_SLEEP_SYSTEM` and `$HILLCLIMB_SLEEP_USER`). `$HILLCLIMB_DIR` and `$HILLCLIMB_MEMORY_DIR` as in Population.ts.

## Exit codes

0 ok · 1 a queued climb dreamed nothing · 2 usage or runtime error.

## Storage

Queue: `<HillClimb ledger>/sleep.json`. Reports: `<climb>/ideate/sleep-*.{md,json}`.
