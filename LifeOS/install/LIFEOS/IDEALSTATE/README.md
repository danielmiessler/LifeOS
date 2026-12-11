# Ideal state

The ideal-state loop measures the distance between where you are and where you want to be, and recommends moves. It reads your goals and your ideal-state files, binds each target to a number it can measure, checks progress against a straight line to the target date, and files recommendations for you to accept or dismiss. It recommends only: it never edits your TELOS goals, and a row reaches an ideal-state file only when you say yes.

How the pieces fit with the rest of the system: [Loop](../DOCUMENTATION/Loop/LoopSystem.md), [TELOS setup](../DOCUMENTATION/Setup/Telos.md) and [Hill climbing](../DOCUMENTATION/LifeOs/HillClimbing.md).

## What a row is

A row is a bullet in a dimension file under `LIFEOS/USER/TELOS/IDEAL_STATE/` that ends in `— type: target` (or `north_star`). Optional suffixes follow, each introduced by ` — `: `id: IS-0007` (a stable id), `pursuit:` (what moves it, or `none:<reason>`) and `measure:` (a JSON file, a path into it, a target value and a date, or a standing-question id, or "at least N per week|month|year"). Goals come from the GOALS section of your TELOS file.

## Files

| File | What it does |
|---|---|
| `IdealState.ts` | The command line over everything below. |
| `Rows.ts` | Parses the dimension files into target rows and the TELOS goals into goal rows. |
| `Ids.ts` | Issues stable `IS-NNNN` ids, never reissued. |
| `Store.ts` | Paths, locked reads and writes, and the one state folder the loop writes to. |
| `Reconcile.ts` | The daily, code-only pass: reads each bound row's value, records it, and marks it on-track or off-track. |
| `Rate.ts` | Measures "at least N per week, month or year" rows from a list of publish times. |
| `Tiers.ts` | Gives every bound gap one tier: on-track, drift, close-now or needs-input. |
| `Pursuit.ts` | Says what is moving each row and whether that mechanism is alive. |
| `Verify.ts` | Checks, 14 days after an applied change, whether its row moved closer. |
| `Scoreboard.ts` | Two numbers: targets bound and closures verified. |
| `Recommend.ts` | The weekly pass that proposes rows and watchers, and handles your yes or no. |
| `Bind.ts` | Matches obvious rows to a measurement and binds a whole batch on one yes. |
| `Wants.ts` | Catches what you say you want, from your prompts, your lifelog (when a lifelog reader is installed), your published writing and filed praise. |

## Run it

```bash
bun LIFEOS/IDEALSTATE/IdealState.ts rows [--json]       # every target and goal row, with id and binding
bun LIFEOS/IDEALSTATE/IdealState.ts reconcile           # the daily measurement pass (writes the state folder)
bun LIFEOS/IDEALSTATE/IdealState.ts gap [--json]        # the latest reconcile, each row's tier and next move
bun LIFEOS/IDEALSTATE/IdealState.ts pursuit [<id>]      # what moves each row
bun LIFEOS/IDEALSTATE/IdealState.ts output              # rate targets measured now (read-only)
bun LIFEOS/IDEALSTATE/IdealState.ts scoreboard          # targets bound, closures verified (read-only)
bun LIFEOS/IDEALSTATE/IdealState.ts recommend           # the weekly recommendations pass
bun LIFEOS/IDEALSTATE/IdealState.ts list [--all]        # open recommendations
bun LIFEOS/IDEALSTATE/IdealState.ts accept <id>         # your yes: adds the row to its file
bun LIFEOS/IDEALSTATE/IdealState.ts dismiss <id>        # your no
bun LIFEOS/IDEALSTATE/IdealState.ts ids [--write]       # rows lacking an id; --write assigns them
bun LIFEOS/IDEALSTATE/IdealState.ts bind --propose-all  # every obvious match as one table; writes nothing
bun LIFEOS/IDEALSTATE/IdealState.ts bind --accept <batch-id> | --accept-all   # your one yes (--by YYYY-MM-DD sets a date)
bun LIFEOS/IDEALSTATE/IdealState.ts wants scan|list|keep|drop|labels|eval|redomain
```

Scheduled workflows run `reconcile` daily and `recommend` weekly (`ideal-reconcile`, `ideal-recommend`). Add `--json` to most commands for machine output. With no command, or an unknown one, the usage line is printed and the exit code is 2. `gap` exits 1 until a reconcile has run once.

## What it reads and writes

It reads your ideal-state files, TELOS goals, the data files rows are bound to, the Upgrades records and the workflow inventory. Its own writes go to `~/.local/state/lifeos/ideal-state/` (measurements, the latest report, recommendations, ids, wants) and to the Vigil outbox. Only `accept`, `ids --write` and `bind --accept` edit an ideal-state file, each on your yes and each under a file lock; `bind` backs a file up first. Nothing here writes your TELOS file. Two variables move the folders: `IDEALSTATE_STATE_DIR` and `IDEALSTATE_USER_DIR`.

`recommend` and `wants scan` call a small model; the rest is deterministic code.
