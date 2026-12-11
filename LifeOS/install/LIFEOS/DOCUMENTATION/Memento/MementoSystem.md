---
title: Memento
convention: lifeos-freshness-v1
version: 1.0.0.2
---

# Memento

Memento is the DA's memory of its conversations with the principal. Every conversation, by phone, by text or in the terminal, leaves one short memory (an episode) that points down to its full record, the DA always carries a short list of the most recent ones, and "remember when we talked about X" finds the right one and can bring back the exact words. The DA identity file never grows: it says only where the memories live.

Code: `LIFEOS/MEMENTO/` · store: `LIFEOS/MEMORY/MEMENTO/` (private, in the USER data repo).

## Three layers

```
DA identity file        one line: where my memories live, how I recall them
  recent.md             the last 12 conversations, one line each, always loaded (capped at 1,500 characters)
    episodes/YYYY/MM/   one small file per conversation: title, topics, 3–5 bullets, pointers
      the full record   Replay rows, the call record, the session transcript (never copied)
```

Recall reads top down and stops as soon as it has enough: the recent list answers "what did we talk about this morning", an episode answers "what did we decide about X", and the full record answers "what exactly did I say".

## An episode

```markdown
---
memento: 1
channel: call            # call | text | terminal | note
source: call:CA…         # one id per conversation; a rewrite updates this file in place
started: 2026-01-15T17:02:10Z
ended: 2026-01-15T17:09:44Z
title: "Planning the garden shed"
topics: [shed, garden]
keywords: [cedar, kit, build, backyard, storage, price]   # everyday words for a loose question later
raw:
  - call-record:CALLS/<da>/2026-01-15-0902-abcdef12.md
  - session:aaaaaaaa-…
---

- Bullet one.
- Bullet two.
```

Pointer kinds: `call-record:<path under MEMORY>`, `session:<uuid>` (a Claude Code transcript, found under any project folder), `statvs:<row id>` (a text-thread row in the Replay record, whose ids kept the old STATVS prefix; a text day names its first and last row), and `note:<path under MEMENTO>` (a pre-Memento relationship note under `raw/`). `Memento.ts check` opens every pointer.

## Writers

One sync (`bun LIFEOS/MEMENTO/Memento.ts sync`, run hourly by the `memento-sync` workflow) writes whatever is due:

| Channel | Becomes an episode when | Summary from |
|---|---|---|
| Call | its call record exists | the record's own title and summary (never re-summarized); its keywords come from one model call on the subscription, kept after |
| Text | a day of the principal's 1:1 thread has been quiet 30 minutes | that day's `relay` rows, summarized on the subscription |
| Terminal | an interactive session with at least 3 principal turns has been quiet 30 minutes | the session's principal turns and replies, summarized on the subscription |
| Note | a dated note in `raw/relationship/` (the retired RELATIONSHIP store, 2026-01..07) | the note, summarized on the subscription |

Headless jobs, subagents, workflow agents and the sessions a call opens are not conversations and get no episode. Writing an episode also appends a row to the Replay `memento` stream carrying the whole episode, so the episode files are a view that `Memento.ts rebuild` regenerates from the record. Each closed month rolls up into `months/YYYY-MM.md`.

## Recall

- Cortex recall (`skills/Cortex/Tools/ContextSearch.ts`) searches episodes as its `memento` source, beside sessions and ISAs.
- `bun LIFEOS/MEMENTO/Memento.ts recall "<words>"` returns the best episodes with their pointers, in two stages: keyword search over the question plus a model's guess at the memory's own words keeps 30 candidates, then Assay's judgment layer (caller `memento-recall`, ranking only) orders them by meaning. When the judgment layer does not answer, recall says so and returns the keyword order.
- `bun LIFEOS/MEMENTO/Memento.ts eval` scores "remember when" recall@3 on a question set written from single bullets with the titles' words forbidden; it refuses to score a run in which any recall went unjudged.
- `bun LIFEOS/MEMENTO/Memento.ts open <episode>` prints the full record an episode points to, so a quote comes from the words, never from the summary.
- `bun LIFEOS/MEMENTO/Memento.ts turn "<words>"` finds the exact moment: the principal's own turns in terminal sessions, read from the transcripts at query time and never copied into a store, searched the same two-stage way (keyword candidates, then caller `memento-turn-recall` ranks by meaning). Each hit gives the session, the transcript line, the date and what he said. An episode holds three to five bullets, so a question about one remark in a long session often matches no bullet; this path finds the remark itself.
- `bun LIFEOS/MEMENTO/Memento.ts open <session id> --around <line> [--window N]` prints the conversation around that moment, at most 20 turns each side (6 by default), each turn cut to 1,500 characters, with the moment marked `▶`. A long session runs to tens of megabytes, so this is how the exact words come back without loading it whole.
- `bun LIFEOS/MEMENTO/Memento.ts eval --turns` scores exact-moment recall@3 on a question set written from single real turns with their ten longest words forbidden (`eval --turns --make N` writes a new one).

## Privacy

Episodes are personal class. They never carry a passphrase, a countersign, a secret value, a phone number or an email address, and `check` scans for all of them. This first build covers the principal's own conversations; other people's conversations with the DA stay in the per-person record (People History, the conversation-memory ISA, a child of Memento's), behind its privacy fence, and never reach the always-loaded list. The recent list loads into terminal sessions only, because the text-session loader also serves contacts.

## Relation to the rest of memory

| System | Holds |
|---|---|
| Replay | the permanent record of what happened, including every text's words and every episode |
| People History | each person's exchanges with the DA, merged across channels (a Replay view) |
| Memento | the DA's memories of conversations: episodes, the recent list, month pages |
| DA_MEMORY.md | the DA's capped hot layer of operating facts |
| Cortex | the front door for recall, plus the knowledge archive |
