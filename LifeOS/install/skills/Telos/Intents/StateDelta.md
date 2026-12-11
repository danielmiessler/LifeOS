# StateDelta

The whole TELOS ideal state set against current state, as a short terminal read plus a private local HTML page.

## Ideal State

- Every ideal the principal wrote is in the delta: each hand-written line of TELOS.md's Ideal State under its domain, plus each IDEAL_STATE row whose current-state file does not already track it with status rows. A row file that is already tracked (Health, Infrastructure) shows its recorded have / partial / missing counts on its domain instead of being judged twice. The machine-collected wants region is not an ideal and stays out.
- Each item carries a verdict (have, partial, missing, unknown) from the Loop's whole-picture comparison (`Loop.ts items`), which judged it through Assay against the whole recorded current state in this run or an earlier run over the same bytes. Each verdict also carries the current-state lines behind it, each one present word for word in the current state, and a short gap line naming what stands between now and the ideal.
- The terminal answer is short and leads with the point: how far the record shows the principal toward the whole ideal, one line per domain, the measured targets with their numbers, and how many items the current state says nothing about.
- A score counts an item with no evidence as not yet shown, so a domain never reads high on the strength of one item. A domain with no evidence at all shows no score.
- Each measured target shows its value now, its live target from IDEAL_STATE (the one set most recently, even when the last reconcile used an older one), its start, its progress and its tier. A target changed since the reconcile is marked as changed.
- Generate the HTML for this run inside the local session scratchpad. Reopen the local file after it renders, and use ShowPrincipal only when the operator explicitly asks to open it.
- Give the local file path, the source of the verdicts, and when current state was last written.

## Anti-criteria

- Never a quote shown as evidence unless it appears word for word in the current state.
- Never a verdict, value, baseline or tier invented to fill a gap: an item the judge did not answer is unjudged, and a missing number is a dash.
- Never a domain score built only from the items that happen to have evidence.
- Open the operator's browser only on request.
- Keep the complete page on this machine because it contains health, financial, and relationship information.
- Nothing in TELOS is written: this intent only reads.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Safety gates

- Use a local file for the full report. When the operator is away from this machine, return a short summary in the authorized session.

## Tool contract

Run from `~/.claude`, with `TZ` set to the principal's current zone so clock times are local.

```bash
TZ=$(bun LIFEOS/LOCATION/Location.ts now --json | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).timezone)') \
  bun skills/Telos/Tools/StateDelta.ts --html <scratchpad>/state-delta.html   # terminal summary; also writes the page
bun skills/Telos/Tools/StateDelta.ts --json                                     # the data, for a question about one item
bun skills/Telos/Tools/StateDelta.ts --fresh                                    # judge every domain again, ignoring the cache
bun LIFEOS/TOOLS/ShowPrincipal.ts --asked <scratchpad>/state-delta.html
```

### Intent-to-Flag Mapping

| Ask | Flags |
|---|---|
| `sd`, "state delta", "how far am I from ideal" | `--html <file>`, then open the local file only if asked |
| "just the numbers", "no page" | no flags |
| a question about one item or domain | `--json` |
| "rejudge", the principal disputes a verdict after the current state changed | `--fresh` |

## Gotchas

- **The Loop owns the comparison.** `LIFEOS/LOOP/Items.ts` judges the items, keeps the cache and writes the Replay row (Loop ISA F9). This intent only renders; a change to how items are judged lands in the Loop.
- **Verdicts are cached by the bytes they judged**, so a rerun is instant until TELOS.md or a CURRENT_STATE file changes. When the principal disputes a verdict and the record has not changed, the fix is the current state, not a rerun.
- **The reconcile runs daily**, so a target changed today carries yesterday's tier until the next run. The tool marks it as changed instead of rerunning the reconcile, which writes loop state and Vigil events.

## Output format

A one-line lead with the whole-TELOS figure, then a `bar` block of the domains by percent, a short table of what stands out (the biggest gaps and the domains the record barely covers), the measured targets, and the local file path.
