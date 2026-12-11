---
name: slf
description: Status line, Fleet — toggle the list of Fleet machines in the statusline's usage section between collapsed (the Fleet header row) and open (one row per machine). Bare "slf" means the same thing.
argument-hint: [open | close | status]
version: 1.0.0.1
---

# slf — the Fleet machines, collapsed or open

The principal typing `/slf` or bare `slf` means: flip the Fleet list now. The tool is `LIFEOS/TOOLS/SubrouterView.ts`; run it at once and answer with its one line.

- `/slf` or `slf` → `bun LIFEOS/TOOLS/SubrouterView.ts toggle fleet`.
- `/slf open` / `/slf close` → `bun LIFEOS/TOOLS/SubrouterView.ts open|close fleet`.
- `/slf status` → `bun LIFEOS/TOOLS/SubrouterView.ts status`.

Collapsed, the Fleet header row stands for every machine. Open draws one row per Fleet machine. The Claude accounts, the Team seats and the API credits keep whatever state they had (`slc`, `sla`, `slt`). Every statusline picks it up on its next draw; nothing needs restarting.
