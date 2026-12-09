# TokenXray

TypeScript port of [`claude-code-token-xray`](https://github.com/Coral-Bricks-AI/coral-ai/tree/main/claude-code-token-xray)
(Apache 2.0, Coral Bricks AI). Reads only `~/.claude/projects/*/*.jsonl` —
nothing leaves the machine.

## Quickstart

```bash
bun install                    # one-time (installs js-tiktoken)
bun TokenXray.ts cost          # billed totals at per-model API list rates (exact)
bun TokenXray.ts breakdown     # headline: tokens × wall-clock per activity
bun TokenXray.ts split         # main thread vs sidecar subagents
bun TokenXray.ts reread        # cumulative re-read per activity
bun TokenXray.ts actual        # subscription counterfactual vs real API spend
```

Add `--json` to any subcommand for structured output.

## What each subcommand answers

| Subcommand | Question |
|---|---|
| `cost` | What would this usage cost at each model's official API list rate, and what's the no-caching counterfactual? |
| `breakdown` | Where do my tokens AND wall-clock go (reasoning, bash, tool calls, subagents, summaries, reads, edits, system, attachments, prompts, reminders)? |
| `split` | Main thread vs subagents — billed tokens, per-model mix, cache-hit rate, cost. |
| `reread` | Per-activity *cumulative* input — what each kind of context costs once re-read every turn. |
| `actual` | What did I *really* pay? Splits subscription-billed (counterfactual) from API-keyed (real $ from LifeOS's `anthropic-cost.jsonl` snapshot). |

### `actual` — subscription vs API

`cost` and `split` price every message at its own model's API list rate (see Pricing below). That's what your bill *would* be on the API. If you're on Claude Max, most of `~/.claude/projects/` is OAuth-billed (subscription), so the marginal cost is zero — the Max fee is fixed. Real API spend comes from LifeOS's separate channels (Inference.ts, bridge bots, admin tools), tracked in `LIFEOS/MEMORY/OBSERVABILITY/anthropic-cost.jsonl`. `actual` shows both side-by-side.

## Pricing

Rates come from `pricingFor()` in `LIFEOS/TOOLS/models.ts`, which reads `model-pricing.json`. ModelSync generates that file from https://platform.claude.com/docs/en/about-claude/pricing, so TokenXray has no rate table of its own to keep current. Each assistant message is priced at its own model's rates, with 5m and 1h cache writes priced separately. A `anthropic/` prefix, a `[1m]` suffix and a `-YYYYMMDD` suffix on the model id are ignored.

- `claude-haiku-5-5` is tiered per request: a prompt (input + cache reads + cache writes) over 100k tokens uses higher rates. The pricing file holds only the base tier, so TokenXray carries the long-prompt rates itself.
- A model id is looked up in your own `USER/CONFIG/custom-pricing.json` first (override: `LIFEOS_CUSTOM_PRICING`), then `pricingFor()`, then `vendor-pricing.json`. A provider prefix (`openai/`) and dots in a Claude version (`claude-sonnet-5.5`) are tried both ways. The file survives upgrades. Add a row for any model routed through a gateway:

  ```json
  { "models": { "my-model": { "input": 0.30, "cacheRead": 0.006, "output": 1.20 } } }
  ```

  `cacheWrite` defaults to `input`, and `cacheRead` to `input`. Rates are USD per million tokens.
- A model no table can place is priced at the current Opus rates (`CURRENT.opus`, as the other cost tools do) and listed in an "unpriced models" note with its message count, so you know which rows to add.
- Cache writes with no per-TTL split in the log are counted as 5m (the API default).
- Subagent and workflow-agent transcripts (`<session>/subagents/**`) are read along with the main sessions. A call is counted once, keyed by `requestId`, or by `message.id` when Claude Code leaves `requestId` off the record.
- `bun test` runs `TokenXray.test.ts`.

## Caveats

- `tiktoken` is OpenAI's tokenizer, not Claude's. Token proportions are ±15%, not Claude-exact. Billed counts (`cost`) come from API `usage` blocks and are exact.
- Generation-time gaps include the model reading its context before writing.
- The `system+tools` row is estimated from each session's first cache write.

## License

Apache 2.0. Faithful port of the original Python by Coral Bricks AI.
