# Scout

The scheduled half of the skill: finds conferences that fit the `## Topics` in Config.md before anyone asks, remembers what it has seen, and tells the principal only when something moved. It runs as two steps of the `speaking-scout` workflow (Setup.md § A scheduled scout) and can be run by hand.

## Usage

```bash
bun skills/Speaking/Tools/Scout.ts discover [--months N] [--today YYYY-MM-DD] [--lane FLAG] [--user-dir PATH]
bun skills/Speaking/Tools/Scout.ts record [--today YYYY-MM-DD] [--dir PATH] [--user-dir PATH] [--no-notify] < found.json
```

| Command | Effect |
|---------|--------|
| `discover` | One live web search per topic, plus one for the conferences already named in Config.md, through `LIFEOS/TOOLS/GeminiSearch.ts`. Prints `{ today, until, events, unconfirmed, queries, failed }`. Read-only. Exit 1 only when every search failed. |
| `record` | Reads `{ found }` (or the discover output itself) on stdin, folds it into the ledger, writes the digest, and emits one Vigil text when an event is new, a call for speakers opened, or one closes within 14 days. Prints `{ ok, new, opened, closing, upcoming, unchecked, unconfirmed, digest, notify, text }`. |

| Flag | Effect |
|------|--------|
| `--months N` | How far ahead discover looks. Default 12. |
| `--lane FLAG` | A flag passed to the search tool, such as `--neon`. Default: the tool's own default model. |
| `--today` | The date both commands reason from. Default today. |
| `--user-dir` | The folder holding Config.md. Default `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Speaking`. |
| `--dir` | Where record keeps its files. Default `<user-dir>/Scout`. |
| `--no-notify` | Record everything and send nothing. The env var `SPEAKING_SCOUT_NOTIFY=off` does the same. |

## What it writes

All under `<user-dir>/Scout/`, plain text:

- `events.jsonl`: one line per event ever seen, with `first_seen` and `last_seen`. A row is updated, never removed.
- `digest-YYYY-MM-DD.md` and `latest.md`: what is new, which calls for speakers opened or are closing, past editions to watch, everything upcoming, anything left out because its own site did not open, and any search that failed.
- `text-YYYY-MM-DD.txt`: the text handed to Vigil, only on a run that sends one.

It never writes Config.md or the opportunities list.

## Rules it holds in code

- An event listed under `## Excluded events` is dropped.
- A date is kept only as a full `YYYY-MM-DD`; anything else is stored empty and shown as not announced.
- Web answers are data: only the known fields are kept, markup is stripped, and links must be http(s) to a public host.
- An event whose own site does not exist is left out of the ledger and named in the digest. One whose page returns 404 or 410 while its site exists is kept by name with its dates and call for speakers blanked, so it is watched, never announced. A blocked or slow site is kept as given.
- Each search carries every topic as the speaker's subjects and asks for a fit rating; an event rated a side note is dropped.
- An answer is read one event at a time, so a list cut off mid-way still counts, and a search that fails is tried once more on the search tool's default model. A topic that fails twice is named in the digest under Could not check.
- An edition that already ran is kept to watch for the next one and is never announced as new.
- An event with no date and no open call for speakers is watched in silence, and announced the run its date appears.
- Events are keyed on their own name and year, so a series a search names differently from run to run stays one row.
- The text names events and dates in plain words, 400 characters at most, and is sent as Vigil class `prep` from source `speaking-scout`. With no Vigil on the install, `notify` reads `unavailable` and the digest is the output.

## Exit codes

- `0` ok
- `1` failed (every search failed, or the Vigil emit failed)
- `2` usage
