---
name: slt
description: Status line, toggle all — open or collapse the Claude accounts, the Team seats, the API credits and the Fleet machines in the statusline's usage section together. With any of them open it collapses all four; with none open it opens all four. Bare "slt" means the same thing.
argument-hint: [open | close | status]
version: 1.0.0.2
---

# slt — the Claude, Team, API and Fleet areas together

The principal typing `/slt` or bare `slt` means: flip all four lists now. The tool is `LIFEOS/TOOLS/SubrouterView.ts`; run it at once and answer with its one line.

- `/slt` or `slt` → `bun LIFEOS/TOOLS/SubrouterView.ts toggle all`. With any list open, all four collapse; with none open, all four open. Collapsed, the Team seats are one row of their summed spend (`SubrouterView.ts toggle team` flips them alone).
- `/slt open` / `/slt close` → `bun LIFEOS/TOOLS/SubrouterView.ts open|close all`.
- `/slt status` → `bun LIFEOS/TOOLS/SubrouterView.ts status`.

All collapsed draws one row per type and no email address: the SubRouter total, then Claude Code, Antigravity and Codex, the API credits, and the Fleet header. All open draws every account, every credit and every Fleet machine. `slc` and `sla` flip one list at a time. Every statusline picks it up on its next draw; nothing needs restarting.
