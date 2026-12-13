# Workflow

Several fal models chained into one call, with a fallback where a step can fail, run and saved like a single model.

## Ideal State

- The definition uses fal's `{name, version, nodes, output, schema}` format, each node's `app` is a real endpoint and each `$node.field` reference matches that endpoint's output schema.
- Every step that can fail on policy or a server error and has a usable substitute carries one `config.fallbacks` entry whose output has the same fields the next step reads, and `--test-fallbacks` proved the fallback path before it is relied on.
- Before anything is submitted, `workflow run` sums one billing unit of every step (the dearer of a step's endpoint and its fallbacks; a saved workflow is priced from its stored definition) and refuses (exit 4) when the sum is over `--max-usd` or a step has no unit price and `--accept-unpriced` was not given. A step billed per second or per megapixel costs its unit price times its units, so `--max-usd` is sized for those units. `--max-usd` also counts against the run ceiling (`per_run_usd`, or `--run-usd`) and any `--batch` total.
- The saved `result.json` carries the ceiling, the unit-price sum and every step event, so each step's model, request id and output can be traced.

## Anti-criteria

- Never uses the old tutorial format (top-level `input` and `display` nodes); fal returns a 500 for it.
- Never runs a workflow without `--max-usd`.
- Never saves a workflow to the fal account (`POST /v1/workflows`) without the principal asking for a saved one.

## Tool contract

```bash
bun skills/Fal/Tools/Fal.ts workflow run --def <file.json> --input '<json>' --max-usd N [--accept-unpriced] [--run-usd N] [--batch name] [--out dir] [--test-fallbacks]
bun skills/Fal/Tools/Fal.ts workflow run <user/name> --input '<json>' --max-usd N [--accept-unpriced] [--run-usd N] [--batch name] [--steps]
bun skills/Fal/Tools/Fal.ts workflow list [--search q] | workflow get <user/name>
```

### Intent-to-Flag Mapping

| The principal says | Flag | Effect |
|---|---|---|
| "check the fallback works" | `--test-fallbacks` | fal runs each step's fallback instead of its endpoint |
| "show me each step's request id" | `--steps` | saved workflows return per-node ids (`X-Fal-Workflow-Envelope`) |
| "run it even though a step has no listed price" | `--accept-unpriced` | the unpriced step's cost is bounded only by `--max-usd` |

## Examples

```json
{ "name": "mug-cutout", "version": "1.0.0",
  "nodes": {
    "gen": { "id": "gen", "type": "run", "app": "fal-ai/flux/schnell", "depends": [], "input": { "prompt": "$input.prompt" } },
    "cut": { "id": "cut", "type": "run", "app": "fal-ai/bria/background/remove", "depends": ["gen"], "input": { "image_url": "$gen.images.0.url" } } },
  "output": { "image": "$cut.image.url" },
  "schema": { "input": { "prompt": { "type": "string" } }, "output": { "image": { "type": "string" } } } }
```

This path has been run end to end on a small test workflow.

## References

- Docs mirror: `documentation/model-apis/workflows.md` (events, fallbacks, step ids), `platform-apis/v1/workflows/create.md`.
