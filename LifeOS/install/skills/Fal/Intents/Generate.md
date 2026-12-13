# Generate

One fal model run, priced before it starts, with every output saved beside the request that made it.

## Ideal State

- The endpoint is the one the job needs: found with `models` (by query and category) or named by the principal, and its input matches the endpoint's own schema (`model <id> --schema`), never a guessed field.
- The cost was read before the run (`estimate`, else `price` worked out against the request's units) and the run stayed inside the call ceiling and the run ceiling; the answer states the estimate or the unit price used.
- The output folder is new for this result and holds `result.json` (endpoint, request id, input, estimate) and every media file the result names, and the answer gives the folder and the files. A file that fails to download fails the run (exit 3) and names the file.
- A LoRA training run states its dataset, its trainer endpoint and its cost before it starts, and its saved result names the weights URL it produced.

## Anti-criteria

- Never runs with a cost that is unknown and not stated by `--max-usd`.
- Never sends a secret value, private records or another person's data in a prompt or an uploaded file.
- Never hands over a fal CDN URL as the deliverable instead of the downloaded file.
- Never repeats a run to get a different result without saying what the first one cost.

## Safety gates

- **Spend.** `Fal.ts run` refuses (exit 4) when the estimate is over the call ceiling (`per_call_usd`, or `--max-usd`), when no estimate exists and no `--max-usd` was given, and when the run's cost (the estimate, else the `--max-usd` accepted) is over the run ceiling (`per_run_usd`, or `--run-usd`). `--max-usd` and `--run-usd` must be finite positive numbers (exit 1 otherwise). Pass `--run-usd` above `per_run_usd` only with the principal's yes for that task.
- **Batches.** A loop of runs states the expected total first and gives every run the same `--batch <name>`. The tool adds each run's cost (estimate, else `--max-usd`) to that batch's total before submitting and refuses (exit 4) the run that would take the total past the run ceiling. A run counts once submitted, even if fal later fails it and does not bill it, so the total can overstate real spend.

## Tool contract

```bash
bun skills/Fal/Tools/Fal.ts models <query> [--category text-to-video] [--limit 20] [--recent]
bun skills/Fal/Tools/Fal.ts model <endpoint> --schema
bun skills/Fal/Tools/Fal.ts price <endpoint[,endpoint]>
bun skills/Fal/Tools/Fal.ts estimate <endpoint> --input '<json>'
bun skills/Fal/Tools/Fal.ts upload <file>                      # local file to a fal CDN URL for an input
bun skills/Fal/Tools/Fal.ts run <endpoint> --input '<json>|@file' [--max-usd N] [--run-usd N] [--batch name] [--out dir] [--tag k=v] [--timeout 30] [--no-wait]
bun skills/Fal/Tools/Fal.ts status|result|cancel <endpoint> <request_id>
bun skills/Fal/Tools/Fal.ts balance | usage [--since YYYY-MM-DD]   # need a billing-scoped key
```

Exit codes: 0 ok, 1 error (including a `--max-usd` or `--run-usd` that is not a finite positive number), 2 no key, 3 fal refused or failed, or a media file failed to download, 4 over a ceiling or unpriced, 5 timed out (the request keeps running on fal; fetch it with `result`).

### Intent-to-Flag Mapping

| The principal says | Flag | Effect |
|---|---|---|
| "newest models" | `--recent` | sorts the catalog by publication date |
| "spend up to $3 on this" | `--max-usd 3` | the ceiling for this call |
| "this batch can spend up to $10" | `--batch <name> --run-usd 10` | one running total for the loop, capped at $10 |
| "put it in my project folder" | `--out <dir>` | output folder instead of `~/Downloads/fal` |
| "start it and check back" | `--no-wait` | prints the request id; `result` fetches later |
| "track this project's spend" | `--tag project=x` | `X-Fal-Tags` header for usage breakdowns |

## Output format

The endpoint, the cost basis (estimate or unit price), the output folder and its files, and the request id.

## References

- `References/Capabilities.md` — which fal product and call method fits.
- Docs mirror: `model-apis/inference/queue.md`, `model-apis/pricing.md`, `model-apis/fal-cdn.md`.
