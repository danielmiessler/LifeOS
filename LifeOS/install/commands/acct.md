---
name: acct
description: Recommend Claude and Codex subscription accounts, switch Codex accounts; inspect usage, login commands, and switch recovery status.
argument-hint: '[status|recommend|refresh|login [--codex] [slug]|poll|switch --codex [slug|--best]|--status]'
version: 1.0.2.2
---

# /acct

Bare `/acct` runs Recommend.

Route `switch`, `--best`, `--status`, `--auto`, and commands containing `--codex` to `bun LIFEOS/TOOLS/AccountSwitch.ts` with the supplied arguments. Route `status`, `recommend`, `refresh`, `poll`, and Claude `login` to `bun LIFEOS/TOOLS/AccountPool.ts`; no arguments means `recommend`.

Claude account switching is retired (2026-10-10): SubRouter picks the account per session, and a Claude `switch` or `--best` exits 3 with that message. Report the output and exit code. `refresh` runs through `AccountPool.ts` as routed above (exit 3 means sign-ins are listed). A Codex switch requires an idle harness and affects the next session. After success, restart fresh: the restart re-sends this context uncached. Exit 3 is a refusal; do not bypass it. `--status` inspects the slot and claim and repairs an interrupted switch when idle. For needs-login, give the printed vendor command to run in a plain terminal, with the organization the output names to pick in the browser (a team-bound slug names its team organization).
