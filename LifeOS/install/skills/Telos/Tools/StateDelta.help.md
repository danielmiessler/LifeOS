# StateDelta.ts

The whole TELOS ideal state against current state: every hand-written item in TELOS.md's Ideal State, grouped by domain and judged against the current state, plus the measured targets with their numbers.

```
bun skills/Telos/Tools/StateDelta.ts                     terminal summary
bun skills/Telos/Tools/StateDelta.ts --json              the data behind it
bun skills/Telos/Tools/StateDelta.ts --html <out.html>   also writes a self-contained visual page
bun skills/Telos/Tools/StateDelta.ts --fresh             ignore cached verdicts and judge every item again
```

| Flag | Effect |
|---|---|
| `--json` | Print the `Delta` object (domains, targets, totals, source times) instead of the summary |
| `--html <path>` | Also write the page to `<path>`; the directory must exist |
| `--fresh` | Ignore cached verdicts and judge every item again |

Reads `TELOS/TELOS.md` (the Ideal State and Current State sections), the `CURRENT_STATE/` files, the `IDEAL_STATE/` rows (through `LIFEOS/IDEALSTATE/Rows.ts`), and `IdealState.ts gap --json`. Each item is judged have / partial / missing / unknown by an Assay text judge, one call per domain; verdicts are cached by the bytes they judged in `MEMORY/STATE/state-delta/verdicts.json`, so an unchanged rerun makes no judge call. An item the judge could not answer is `unjudged`. Writes the `--html` file and the verdict cache. Clock times use `TZ`.

Each domain's `pct` is (have + ½ partial) over all its items, so an item with no evidence counts as not yet shown; it is `null` when no item has any evidence. `tracked` holds the status-row counts a domain's CURRENT_STATE file already records, when it has them.

Exit: 0 ok · 2 usage · 3 a source is missing or unreadable.
