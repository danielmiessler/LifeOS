---
name: Fal
version: 1.0.0.1
description: "Runs fal.ai's hosted media models directly on your own fal key (1,000+ image, video, audio, 3D, speech and trainer endpoints): finds the right model, prices the request before it runs, runs it through the queue and saves the outputs, chains several models in one call with fal workflow endpoints and per-step fallbacks, reads spend and balance, and keeps a dated local mirror of fal's full docs. USE WHEN fal, fal.ai, fal key, run this on fal, fal model, fal workflow, chain models, workflow endpoint, model fallback, LoRA training on fal, train a LoRA, fal pricing, what does this fal model cost, fal balance, fal usage, fal docs, update fal docs, what can fal do, fal MCP, fal Agent, fal Assets, fal Serverless, fal CDN upload. NOT FOR models fal does not host or the treg catalog, our own header images and diagrams (Art), DA voice (ReadIt), songs with lyrics, evals or judges (Assay)."
metadata:
  short-description: "Runs fal.ai image, video, audio and 3D models on your fal key with a price check first, chains models in workflow endpoints, and mirrors fal's docs."
evals:
  command: "bun skills/Fal/Tools/Fal.ts price fal-ai/flux/schnell"
  falsifier: "exits nonzero or prints no unit price, meaning the key is missing or revoked or fal's pricing API moved"
---

# Fal

fal.ai hosts over a thousand media models behind one API key: text and image to image, image and text to video, video to video, speech, music and sound, upscaling, 3D, vision and LoRA trainers, plus its own serverless GPUs. With your own direct key (`FAL_KEY`), a fal model costs list price with no gateway margin. Every request goes through `Tools/Fal.ts`: find the endpoint, read its price, run it on the queue, save the outputs. fal bills per output from prepaid credits and never bills a failed request or queue time. What fal can do, and which parts we use, is `References/Capabilities.md`; fal's own docs are mirrored locally and refreshed by the Docs intent.

## Ideal State

- Every fal call is priced before it runs, by fal's request estimate when the endpoint offers one and by its unit price otherwise; nothing runs above the call ceiling in `Config.md` without a stated `--max-usd` for that call, and no run or `--batch` of runs passes the run ceiling without a stated `--run-usd`.
- Every output lands on disk with the request id, the input, the estimate and every media file, so a result can be found, reused and traced to what it cost.
- A question about what fal can do is answered from the docs mirror or the live docs search, never from memory, and the answer names the page it came from.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Generate** | "run X on fal", "make a video with Kling/Veo/Seedance on fal", "train a LoRA", "upscale this", "what does this fal model cost", "fal balance", "fal usage" | `Intents/Generate.md` |
| **Workflow** | "chain these models", "fal workflow", "one call that does A then B", "add a fallback model", "run my saved workflow" | `Intents/Workflow.md` |
| **Docs** | "update the fal docs", "what can fal do", "how does fal do X", "fal MCP", "fal Agent", "fal Serverless" | `Intents/Docs.md` |

| File | Read when |
|------|-----------|
| `References/Capabilities.md` | deciding whether fal fits a job, and which of its products or call methods to use |
| `Setup.md` | the key is missing, a call returns 401 or 403, or the docs mirror does not exist yet |

### Which tool wins

| Job | Use | Why |
|-----|-----|-----|
| A model fal hosts (Flux, Kling, Veo, Seedance, Wan, MiniMax, Stable Audio, trainers) | Fal | Direct key, list price, no margin. |
| Header images, diagrams, essay art | Art | Art owns the house style and its quality loop; it may call fal as a backend. |
| DA narration or the principal's voice | ElevenLabs through ReadIt | The voices live there. |
| Judging which output is better | Assay | One eval system; fal's Sandbox comparison is never the judge. |

## Data & Config

Ceilings and preferences live in `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Fal/Config.md` (`per_call_usd`, `per_run_usd`), read at run time; without it the tool uses $1 a call and $5 a run. `per_call_usd` caps one request's estimate (`--max-usd` overrides it); `per_run_usd` caps one `run` or `workflow run`, and the running total of every run sharing a `--batch <name>` (`--run-usd` overrides it). Batch totals live in `LIFEOS/MEMORY/STATE/Fal/batches/<name>.json`. The docs mirror lives in `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Fal/Docs/`, kept out of git and rebuilt by `docs sync` (fal's sample keys in its docs trip the secrets scan, 2026-12-12). The key is `FAL_KEY`, loaded from the environment or the install's secret loader and never printed. Setup: `Setup.md`.

## Gotchas

- **Most endpoints have no request estimate yet** (2026-12-12: `fal-ai/flux/schnell` returns `not_supported`). `run` then prints the unit price and refuses (exit 4) until `--max-usd` is given, so work the cost out from the unit (per megapixel, per second, per generation) before passing it.
- **The workflows tutorial format is broken.** A `workflows/execute` body with top-level `input`/`display` nodes returns HTTP 500; the `{name, version, nodes, output, schema}` format works (probed 2026-12-12). `Fal.ts` refuses the old format.
- **Inline workflows run on `fal.run`, not the queue.** `queue.fal.run/workflows/execute` is a 404; only saved workflows (`workflows/<user>/<name>`) go through the queue.
- **An API-scoped key cannot read billing.** `balance` and `usage` return 403 on it; they need a key with the `BILLING` or `READONLY` preset (`Setup.md`).
- **Output URLs on fal's CDN expire under the account's retention settings.** `Fal.ts` downloads every `fal.media` URL in a result at once; never hand a raw CDN URL on as the deliverable.
- **Status and result paths use the app id, the first two segments of the endpoint** (`fal-ai/flux`, not `fal-ai/flux/dev`), per the queue docs.

## Examples

**Example 1: one clip on a named model**
```
User: "Make a 5 second Kling clip of a fox in snow on fal"
→ Generate: models kling --category text-to-video, price, estimate
→ run with --max-usd from the unit price; result.json and the mp4 saved under ~/Downloads/fal/
```

**Example 2: chained models with a fallback**
```
User: "One call that makes the image, cuts out the background, and falls back to Seedance if MiniMax fails"
→ Workflow: definition in the nodes/output/schema format, fallback in the node's config
→ workflow run --def, each step's submit and completion logged, final output saved
```

**Example 3: what can fal do**
```
User: "Can fal do real-time image generation?"
→ Docs: docs search realtime in the mirror, then the page itself
→ Yes, over WebSockets for models with a realtime endpoint, citing the page
```
