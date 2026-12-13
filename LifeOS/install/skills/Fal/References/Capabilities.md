# What fal can do

Read from fal's docs on 2026-12-12 (mirror `INDEX.md` has the live date). Each row names the mirror page to read before relying on it.

## Products

| Product | What it is | Do we use it | Page |
|---|---|---|---|
| Model APIs | 1,000+ hosted endpoints across text-to-image, image-to-image, text/image-to-video, video-to-video, speech both ways, music and sound, upscaling, vision, 3D and training | Yes, through `Fal.ts` | `documentation/model-apis/overview.md` |
| Workflow endpoints | Several models chained in one call, with streamed per-step events and one fallback per step | Yes (Workflow intent) | `documentation/model-apis/workflows.md` |
| Trainers | LoRA training as ordinary endpoints (Flux portrait, Flux 3 Klein, LTX 2.3 IC-LoRA for video and audio) | Available through Generate | `documentation/agent/tools/training.md`, `models --category training` |
| Real-time | WebSocket inference under 100 ms for models with a realtime endpoint, no queue | Not yet | `documentation/model-apis/inference/real-time.md` |
| fal CDN | Upload a local file to get an input URL; outputs come back as CDN URLs under the account's retention | Yes (`upload`) | `documentation/model-apis/fal-cdn.md` |
| fal Assets | A searchable library of past generations and uploads, with collections, tags and character references | Not yet | `documentation/assets/index.md` |
| fal Agent | fal's browser chat agent that plans and runs multi-model media work | No: a browser product, and our own agents do this through Workflow | `documentation/agent/index.md` |
| fal MCP | fal's tools inside Claude Code over OAuth | Optional (`Setup.md`) | `documentation/setting-up/mcp/claude-code.md` |
| Serverless | Deploy our own Python model apps on fal GPUs, billed per second; needs approval per account | Not yet | `documentation/serverless/index.md` |
| Compute | Dedicated GPU instances for training | Not yet | `documentation/compute/index.md` |
| Platform API | Model search, pricing, estimates, usage, billing events, workflows, assets, keys | Yes (search, pricing, estimates) | `api-reference/platform-apis/index.md` |

## Call methods

| Method | When | Page |
|---|---|---|
| Queue (`queue.fal.run`) | The default: survives long runs, retries, webhooks | `documentation/model-apis/inference/queue.md` |
| Sync (`fal.run`) | Short calls; fal does not retry them | `api-reference/inference-api/sync/run.md` |
| Stream (SSE) | Workflows and models that emit partial results | `documentation/model-apis/inference/streaming.md` |
| Realtime (WebSocket) | Interactive, sub-100 ms image models | as above |
| Webhooks | Results pushed to a URL we host | `documentation/model-apis/inference/webhooks.md` |

## Workflows

Format: `{name, version, nodes, output, schema}`. A node is `{id, type: "run", app, depends, input}`, inputs reference `$input.field` or `$node.path.0.field`, and `config.fallbacks` holds one `{endpoint, input, on}` entry (`on`: `server_error`, `policy`). Events: `submit`, `completion`, `output`, `error`, `recovery`, `warning`. Saved workflows run on the queue as `workflows/<user>/<name>`.

## Billing

Prepaid credits, billed per output (per image or megapixel, per video second, per character), never for failures or queue time. Spending controls can cap keys, teams and members (`documentation/organizations/spending-controls.md`).
