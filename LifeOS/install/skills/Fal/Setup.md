# Fal setup

## What it needs

A fal.ai account with credits and an API key in `FAL_KEY`. A key with the `API` preset runs models, prices and saved workflows; `balance` and `usage` need a key with the `BILLING` or `READONLY` preset (fal dashboard, Keys).

## Install

1. Create the key at fal.ai, dashboard, Keys, and store it as `FAL_KEY` in your secret store (never in a file the skill ships).
2. Optional: copy the ceilings into `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Fal/Config.md`:

```
per_call_usd: 1
per_run_usd: 5
```

3. Mirror the docs: `bun skills/Fal/Tools/Fal.ts docs sync`.

## Proof

`bun skills/Fal/Tools/Fal.ts price fal-ai/flux/schnell` prints a unit price, and `docs status` names a sync date.

## Optional extras

- The fal MCP server for Claude Code (browser OAuth, its own account link): `claude mcp add --transport http --scope user fal https://mcp.fal.ai/mcp-relay`, then `/mcp` and Authenticate. It overlaps this skill's `models` and `run`; add it only for fal's model-discovery tools inside chat.
