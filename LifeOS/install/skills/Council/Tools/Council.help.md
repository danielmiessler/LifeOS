# Council.ts

**Contents:** Commands · Run flags · Depth · Stop rule · What a member returns · The run file · Check · Exit codes

Runs a council: one question, the same brief to one strong model from each lab, a blind round, cross-examination, and an agreement map computed from the transcript. It also checks a run and the verdict written from it.

## Commands

```bash
bun Council.ts run --question <text | @file | -> [--option <text>]... [--context <file>]... [--depth quick|full|deep] [--members anthropic,openai,google,xai] [--out <dir>] [--json]
bun Council.ts check <council.json> [--verdict <verdict.md>] [--deliverable <council.md>]
bun Council.ts render <council.json>
```

## Run flags

| Flag | Meaning |
|---|---|
| `--question` | The decision. `@file` reads a file, `-` reads stdin. Required. |
| `--option` | One per option, two or more. Members then also return the number of the option they pick, so agreement is measurable even in one round. |
| `--context` | One per file. Each is read whole and sent to every member with its byte count and its path relative to where the council was run (the bare file name for a file outside it, so no home path reaches a lab). More than 400,000 bytes in total, a missing file, or a credential shape in any of it stops the run before a model is called. |
| `--depth` | `quick`, `full` (default) or `deep`. |
| `--members` | Labs to seat, comma-separated, from `anthropic`, `openai`, `google`, `xai`. Default all four; two is the floor. Seats are lettered in this order. |
| `--out` | Directory for `council.json` and `transcript.md`. Default: a new directory under the system temp directory, printed on stderr as `run: <path>`. |
| `--json` | Print the run file instead of the transcript. |

## Depth

| Depth | Level of each lab's model | Most rounds | Deadline per call |
|---|---|---|---|
| `quick` | `high` | 1 | 4 minutes |
| `full` | `max` | 4 | 10 minutes |
| `deep` | `max` | 5 | 10 minutes |

A full Debate runs every lab at its top level (Fable for Anthropic); `deep` adds one round to the cap. Quick stays at `high` for speed.

Google runs its strongest model at its highest thinking setting at both `high` and `max`. A Claude member whose answer came from a lower tier than its level asks for (Inference.ts retries a failed `max` call one tier down) is recorded with `downgraded: true` and shown in the transcript as having run below the level.

Levels resolve to models in `LIFEOS/TOOLS/models.ts` through `Inference.ts`. Every call runs with vendor fallback off. The xAI seat runs the registry's Grok model at every depth through `GrokQuery.ts` on `XAI_API_KEY`, with room for a 16,000-token answer and the depth's deadline; it has no other vendor behind it, so a failed call is a missing seat.

A seat runs another model when the skill's user config names one: `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Council/config.json` with `{ "seat_models": { "<lab>": "<models.ts registry key>" } }`, for `anthropic` or `google`. `run` reads it on every council; a key that is not in the registry, a model from another lab, or an `openai` or `xai` entry is a usage error (64) before any call. A named seat whose lab answers with a different model is named missing.

## Stop rule

Code decides when the rounds end, and the run file records why:

| Reason | When |
|---|---|
| `single-round` | Depth `quick`. |
| `consensus` | After the first cross-examination: nobody changed position, every stance is `agree`, nobody raised an objection, and with options everyone picked the same one. |
| `stable` | From the third round on: nobody changed position in the round. A member that switched options counts as having moved whatever it says, and the tool records what it moved from. Every member has by then had a turn to answer the objections against it, so the positions are settled, agreed or not. |
| `cap` | The depth's last round ended with a position still moving. |
| `collapsed` | Fewer than two labs are left. Not a council. |

## What a member returns

Round one: `position`, `reasoning`, `weakest_point`, `would_change_my_mind`, `confidence` (0 to 1), and `choice` when options were given.

Each later round: `responses` (one per other member: `to`, `stance` of `agree`, `partial` or `disagree`, `objection` or null, `concede` or null), then `position`, `reasoning` as it now stands, `changed`, `what_changed`, `cruxes`, `would_change_my_mind`, `confidence`, and `choice` with options. A `disagree` with no objection, or a missing response to any other member, does not fit the shape.

A failed call, an answer that does not fit the shape, or an answer with no executed model is retried once with the same prompt, then the member is named missing. An answer from another lab is never retried and never kept.

## The run file

`council.json` holds `question`, `options`, `depth`, `level`, `requested` labs, `seat_models` (the model id each named seat asked for, present only when a seat was named), `context` (path, bytes, sha256), `brief` (the system prompt, the round-one prompt and their sha256), `members` (letter, lab, executed model), `missing` (letter, lab, round, reason), `rounds` (each turn's answer, prompt hash, executed model, latency and attempts), `stop` and `map`.

`map` is computed in code from the last round: `consensus` (true only when every pair agrees, no objection stands and, with options, everyone picked the same one; false otherwise when measured; null when one round had no options, or when a position moved in the last round), `pairs` (each pair's two stances, the worse of them as its status, and `stale` when either member moved in the last round, so the other's stance answers a position no longer held), `choices`, and per member its position, confidence, the rounds it changed in, what it conceded, its standing objections and its cruxes.

## Check

`check` recomputes what it can and prints one `✗` line per failure:

- at least two members from two different labs, each with an executed model
- every round-one turn carries the hash of the recorded brief, and the brief matches its own hash
- every requested lab is a member or is named missing
- every cross-examination turn answers every other member at the table
- the stop reason is what the stop rule gives for these rounds, and the rounds did not run past it
- the agreement map equals the one rebuilt from the transcript
- every member's model belongs to its lab, by the model estate's rule (`LIFEOS/TOOLS/ModelEstate.ts` `vendorOfId`), and is the same model in every round
- a seat that named its model ran that model
- a member that switched options is recorded as having moved
- rounds are numbered 1 to n, no member has two turns in a round, nobody speaks after leaving the table, every member has a round-one turn, and no seat is both a member and missing

With `--verdict` it also requires the five fields of `OutputFormat.md` (`**Recommended path:**`, `**Where they agree:**`, `**Where they split:**`, `**Strongest objection standing:**`, `**What would change it:**`), each at the start of a line and saying at least 12 letters or digits. It refuses a "Where they split" that claims no split unless the map says consensus; when the map did not measure agreement, "Where they agree" or "Where they split" must say so. It requires a `**Missing:**` line naming every lab that dropped out and refuses one when every lab answered, and on a quick run it requires a `**Call:**` of Proceed, Reconsider or Need full debate. On a pass it writes the deliverable: the verdict followed by the rendered transcript. Beside it, it writes the page a reader is handed: `<deliverable>.page.md` (the verdict and the run laid out for scanning) rendered by `LIFEOS/TOOLS/DocRender.ts` to `<deliverable>.html`. A page that cannot be rendered is a `✗ page:` line and exit 1, since a council with no page is not ready to hand over.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | The run or the check holds. |
| 1 | A check failed, or an unexpected error. |
| 2 | `run`: fewer than two labs answered. The run file is still written. |
| 64 | Usage: a missing or unknown flag, a missing file, context over the cap, or a credential shape. |
