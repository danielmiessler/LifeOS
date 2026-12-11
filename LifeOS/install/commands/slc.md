---
name: slc
description: Status line, Claude subscriptions — toggle the list of Claude subscription accounts in the statusline's usage section between collapsed (one total row) and open (one row per account). Bare "slc" means the same thing.
argument-hint: [open | close | status]
version: 1.0.0.2
---

# slc — the Claude subscription accounts, collapsed or open

The principal typing `/slc` or bare `slc` means: flip the Claude accounts list now. The tool is `LIFEOS/TOOLS/SubrouterView.ts`; run it at once and answer with its one line.

- `/slc` or `slc` → `bun LIFEOS/TOOLS/SubrouterView.ts toggle claude`.
- `/slc open` / `/slc close` → `bun LIFEOS/TOOLS/SubrouterView.ts open|close claude`.
- `/slc status` → `bun LIFEOS/TOOLS/SubrouterView.ts status`.

Collapsed, the Claude accounts are one `CC` row named `Claude Code` under the SubRouter total, above the Antigravity and Codex rows, and no row shows an email address: each names its subscription alone (SubRouter ISA ISC-227, ISC-228). Open draws one row per account, the arrow on the active one. The Team seats, the API credits and the Fleet keep whatever state they had (`sla`, `slt`). Every statusline picks it up on its next draw; nothing needs restarting.
