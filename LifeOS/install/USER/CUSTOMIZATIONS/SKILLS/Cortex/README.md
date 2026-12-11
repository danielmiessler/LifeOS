---
provenance: template
version: 1.0.0.0
---

# Cortex — USER config files

The Cortex skill (the memory system) is public code. The one file it reads from this directory configures the Distill lane: `LIFEOS/TOOLS/KnowledgeDistill.ts` harvests Knowledge Archive notes (daily, or on demand over a window) into a digest and routes each item to the system that owns it.

| File | Read by | Parsed how |
|------|---------|------------|
| `DistillConfig.json` | `LIFEOS/TOOLS/KnowledgeDistill.ts:73` (path), `:200-218` (`loadConfig`) | `JSON.parse`, spread over the defaults. A missing file uses the defaults silently; a malformed file logs `bad config ... using defaults` and continues. |

## `DistillConfig.json` keys

| Key | Type | Default (`KnowledgeDistill.ts:194`) | Used at | Meaning |
|-----|------|------------------------------------|---------|---------|
| `contentRepo` | `string` | unset | `:596`, `:614` | GitHub repo (`owner/name`) that receives content-, app- and money-lane items as issues via `gh issue create`; it must verify private or the issue lanes are refused. Leave `""` and the content lane reports `not filed — no contentRepo configured` instead of filing. Set it only when `gh` is authenticated for that repo. |
| `contentLabel` | `string` | `content-idea` | `:207` | Legacy key: the content lane's label. See `labels`. |
| `labels` | `{content, app, money}` | `content-idea`, `app-idea`, `money-idea` | n/a | Label applied to issues filed by each issue lane. |
| `caps` | `{daily: {file, digest}, window: {file, digest}}` | set in code | n/a | Per-mode caps on items filed and items in the digest (system-lane items go to the Upgrades store, no config needed). |
| `windowDays` | `number` | `7` | `:197`, `:1086` | Default window for `gather` (`--days` on the CLI overrides). `run` uses daily or `--window` mode. |

The template ships every key at its default so the file is safe to leave as is. Nothing else under `skills/Cortex/` reads this directory.
