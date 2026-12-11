---
name: k
description: Knowledge distill on demand — harvest the ideas worth acting on (harness, apps, money, content) from every Knowledge Archive note in a window, Synapse captures included. "/k connect [window]" instead reads the window's notes against each other for convergences, bridges, the unnamed denominator and outliers. An optional window (7d, 2w, 3m, or a number of days) sets how far back; 7 days when none is given. Runs the distill or distill-connect workflow. Slash form only — a bare "k" typed alone is still a stray keystroke.
argument-hint: "[connect] [window: 7d | 2w | 3m | 30]"
version: 1.0.1.1
---

# k — knowledge distill on demand

{{PRINCIPAL_NAME}} typing `/k` means **"Harvest the ideas from my archive now."** It runs the same workflow as the hourly run, `distill`, in window mode.

- `/k` → the last 7 days
- `/k 30d` → the last 30 days
- `/k 2w`, `/k 3m` → weeks or months
- `/k 90` → a bare number is days

A bare `k` with no slash is a stray keystroke (SHORTCUTS.md, 2026-10-30) and gets no work; `K` with other entries is a StateLog walk. Only the slash form runs this.

Pass the window through as written; the tool parses it and exits 2 on anything that is not a window.

```
bun LIFEOS/WORKFLOWS/workflow.ts run distill --input '{"window":"30d"}' --json
```

Run it in the background: it reads every note in chunks of 80, about a minute per 130 notes. A window over 90 days gets its note and call count said first. Done means my answer names the digest path, the counts per lane, and each idea filed (Upgrades id or issue URL), with the digest on share: rendered through `DocRender.ts`, uploaded with `share --expire 7d`, and linked as `<url>/raw` (the bare share URL shows HTML as source). A window run never touches the daily run's seen-state.

## /k connect — what the notes say together

`/k connect` (or `/k connect 30d`) runs `distill-connect`. When scheduled, `distill-connect-daily` compares the last day's notes against the past week and keeps connections involving a new note. The weekly `distill-connect` covers seven days. `distill-connect-monthly` covers 30 days and shows what held across the month and what faded. `/k connect daily` and `/k connect monthly` run the daily and monthly versions. Each note in the window becomes a signal card with its source, claim and concepts. One pass over the cards finds four things, each citing notes and linking to the original sources:

- **Convergences:** an idea three or more notes from at least two different people are arriving at.

- **Bridges:** notes from unrelated topics that explain each other.

- **The unnamed denominator:** what several notes share without anyone saying it.

- **Outliers:** the take that cuts against the rest.

```
bun LIFEOS/WORKFLOWS/workflow.ts run distill-connect --input '{"window":"30d"}' --json
bun LIFEOS/WORKFLOWS/workflow.ts run distill-connect-daily --input '{}' --json
bun LIFEOS/WORKFLOWS/workflow.ts run distill-connect-monthly --input '{}' --json
```

It files nothing and never touches distill's seen-state. Every run renders its digest onto Pulse at `/p/connect-daily`, `/p/connect-weekly` or `/p/connect-monthly`. Weekly and monthly runs also put it on share and email it to {{PRINCIPAL_NAME}} (branded, from their own mailbox to itself), and the weekly run texts them the link through Vigil (source `distill-connect`, at most one text a day); add `"notify":false` to skip the share and the email. The daily run never pings. Each note is carded once and cached in `MEMORY/STATE/connect-cards.jsonl`, so a daily run maps only the day's notes. Done means my answer gives the link (the share link for weekly and monthly) and the count per section. A note's first card costs about one model call per 40 notes, and each run adds one connect call per 600 cards. With the cache warm, a daily run is about 2 calls.
