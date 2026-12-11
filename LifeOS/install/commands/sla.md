---
name: sla
description: Status line, API — toggle the list of Anthropic API credits in the statusline's usage section between collapsed (one total row) and open (one row per credit). Bare "sla" means the same thing.
argument-hint: [open | close | status]
version: 1.0.0.1
---

# sla — the API credits, collapsed or open

The principal typing `/sla` or bare `sla` means: flip the API credits list now. The tool is `LIFEOS/TOOLS/SubrouterView.ts`; run it at once and answer with its one line.

- `/sla` or `sla` → `bun LIFEOS/TOOLS/SubrouterView.ts toggle api`.
- `/sla open` / `/sla close` → `bun LIFEOS/TOOLS/SubrouterView.ts open|close api`.
- `/sla status` → `bun LIFEOS/TOOLS/SubrouterView.ts status`.

Collapsed, one row carries the credits' summed dollars left and soonest expiry. Open draws one row per credit. The Claude accounts, the Team seats and the Fleet keep whatever state they had (`slc`, `slt`). Every statusline picks it up on its next draw; nothing needs restarting.
