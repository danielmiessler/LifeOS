# Docs

A current, local copy of fal's documentation, and answers about fal drawn from it.

## Ideal State

- The mirror under `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Fal/Docs/` holds every page fal's three docs indexes list plus the three OpenAPI specs, with `INDEX.md` naming the sync date, and `docs sync` reports zero or a named handful of failures.
- An answer about what fal can do or how a feature works cites the mirror page (or the live search result) it came from, and says when the mirror is older than 30 days.
- When a sync shows fal added or changed something we use (an API we call, a gotcha above, a product in `References/Capabilities.md`), that file is updated in the same turn.

## Anti-criteria

- Never answers a fal capability question from memory when the mirror or live search can answer it.
- Never writes outside the mirror directory (the tool asserts it).
- Never overwrites the mirror from an index that listed fewer than 100 pages.

## Tool contract

```bash
bun skills/Fal/Tools/Fal.ts docs sync              # about 530 files, under a minute
bun skills/Fal/Tools/Fal.ts docs status
bun skills/Fal/Tools/Fal.ts docs search <words>     # file list from the mirror
bun skills/Fal/Tools/Fal.ts docs search <words> --live   # fal's hosted docs search, markdown excerpts
```

## References

- `References/Capabilities.md` — the map this intent keeps current.
