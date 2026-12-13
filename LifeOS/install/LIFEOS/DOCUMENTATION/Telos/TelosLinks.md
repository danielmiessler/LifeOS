---
convention: lifeos-freshness-v1
last_updated: 2026-12-11
version: 1.0.0.1
---

# TELOS links

> The items in a TELOS file are connected: a goal solves a problem, a project delivers a goal, a challenge drags on a goal. TELOS links write those connections down so a program can follow them, while the file stays prose a person reads and edits.

- **Owns:** the annotation line format, the four link words, and the reader that answers what serves nothing, what nothing serves, and why a thing exists.
- **Code:** `LIFEOS/TOOLS/TelosLinks.ts` (the reader and its CLI), `skills/Telos/Tools/UpdateTelos.ts` (the only writer), `LIFEOS/TOOLS/GenerateTelosSummary.ts` (reads the written ids).
- **Applies to:** Mission, Problems, Goals, Challenges, Strategies and Projects, plus Risks as link ends. Narratives, Frames, Traumas, Wrong, Wisdom and Predictions carry no links.

## The annotation line

An item may carry one annotation: an HTML comment on its own line, directly under the item with no blank line between. It holds the item's id and, after an arrow, its links.

```markdown
## Goals

Open the second oven by spring
<!-- G0 -> delivers: M0; solves: P0 -->

Take two days off every week
<!-- G1 -> none -->

Sell at the Saturday market
<!-- G2 -->
```

- `<!-- G2 -->` writes the id alone.
- `<!-- G0 -> delivers: M0; solves: P0 -->` adds links: a word, a colon, one or more ids separated by commas, and a semicolon between words.
- `<!-- G1 -> none -->` says the item has no links, on purpose.

It is a comment because every reader of TELOS.md already drops comments, so an annotation never shows as part of an item on any page or in the summary. An annotation separated from its item by a blank line, or sitting above it, belongs to nothing, and the check reports it. The typed arrow `→` reads the same as `->`, and Windows line endings are fine. A comment that looks meant as an annotation but cannot be read (`<!-- G0: solves P7 -->`, `<!-- g0 -> none -->`, `<!-- G01 -->`) is reported by the check, never silently dropped, and freeze leaves its item alone until it is fixed.

## Permanent ids

Without annotations, ids come from position: the third goal is G2 because it is third, and adding a goal above it renumbers everything after. Once an item's id is written, it is permanent.

- **Freeze** writes each item's current positional id under it, so every existing reference keeps pointing at the same item.
- **A new item** in a section that has written ids takes the section's next-id number. Each section keeps one line, `<!-- next id: G12 -->`, under its heading, so a number once used is never issued again, even after an item is deleted by hand.
- **Reordering** a section changes no id. Move an item together with its annotation line.
- **Prefixes:** M mission, P problem, G goal, C challenge, S strategy, PJ project, R risk.

A file with no annotations behaves exactly as it always has: positional ids, no checks, no warnings. A link needs a written id at both ends.

Some pages still count items by position. The check lists every item whose written id no longer equals its place in the section, so a disagreement is never silent.

## The four link words

Mission, goals, strategies and projects are things the principal wants. Problems, challenges and risks are things in the way.

| Word | Meaning | From | To |
|---|---|---|---|
| `delivers` | this is how that gets done | project → goal or strategy; strategy → goal; goal → mission | |
| `solves` | this reduces a thing in the way | goal, strategy, project | problem, challenge, risk |
| `helps` | makes it easier, without being how it gets done | project, strategy, goal | mission, goal, strategy, project |
| `hurts` | drags on it or competes with it | challenge, risk, goal, strategy, project | mission, goal, strategy, project |

The table lives in code (`VOCABULARY` in `TelosLinks.ts`) and a link outside it is an error. A word is added only when a check or a view reads it. Left out on purpose: sub-steps and containment (those belong in work items), untyped "related to", and weights.

A risk keeps its own heading form and its `- links:` line (`RiskRegister.md`). A TELOS id there may carry a link word in front, as in `hurts:G0`.

## What the reader answers

```bash
bun LIFEOS/TOOLS/TelosLinks.ts check        # well formed? exit 1 on a dangling id, an illegal word, a duplicate id
bun LIFEOS/TOOLS/TelosLinks.ts focus        # what serves nothing, and what nothing serves, on one screen
bun LIFEOS/TOOLS/TelosLinks.ts why PJ0      # the chain from an item up to a goal and the mission
bun LIFEOS/TOOLS/TelosLinks.ts show G0      # one item's links, out and in
bun LIFEOS/TOOLS/TelosLinks.ts list         # every link
bun LIFEOS/TOOLS/TelosLinks.ts words        # the table above
```

**Focus** lists active projects that deliver no active goal or strategy, active goals nothing delivers, active challenges and problems nothing solves, wanted things pulling against each other, and links that lean on a parked, dropped or achieved item. Risks are left to the risk register, which already judges their cover.

**Check** also asks, once, when an id's words were replaced wholesale since the last check: the same item reworded, or a new one that needs a new id? It keeps a small snapshot of the last check's words for that (`LIFEOS/MEMORY/STATE/telos-links/ids.json`, only for the live file) and never changes TELOS.md.

## Writing ids and links

Only the Telos skill's Update tool writes them, under the TELOS lock, with a backup and a changelog line, and it changes nothing but annotation lines.

```bash
bun skills/Telos/Tools/UpdateTelos.ts TELOS.md --freeze-ids
bun skills/Telos/Tools/UpdateTelos.ts TELOS.md --links PJ0 "delivers: G0; helps: G1"
bun skills/Telos/Tools/UpdateTelos.ts TELOS.md --links PJ0 "none"
bun skills/Telos/Tools/UpdateTelos.ts TELOS.md --links-file links.json     # {"G0": "solves: P0", "M0": "none"}
```

A link that breaks the table or names an id that does not exist is refused and nothing is written. A link is the principal's statement about their life: the assistant proposes links and the principal confirms them, and a scheduled or self-started job can report on links but is refused when it tries to write one.

## Limits

- Items are paragraphs, one per blank-line-separated block; a plain bullet counts as an item. A section whose items carry ids in their text (`- **G0**: …`, `### G0: …`) is read by the summary that way and is not linked.
- Status (parked, dropped, achieved) is read from explicit markers only, by the same rules the summary uses.
- Hand edits are fine. Keep each annotation directly under its item, and run `check` after.
