---
version: 1.0.0.5
---

# Setting up the Loop

## What it does

The Loop compares where you are with where you want to be and gives each gap one move (`../Loop/LoopSystem.md`). Its fastest speed watches standing conditions, like "sharp and fed whenever I'm on stage", against your calendar every 15 minutes. It starts in `shadow`: it records each nudge it would send in Replay and texts nothing.

## Fill in

- **`USER/LOOP/config.json`** ships as a template and runs as is.
- **A standing condition** goes in `USER/TELOS/IDEAL_STATE/`, in your own words, for example:

  ```
  - **On stage:** Sharp and fed whenever I'm on stage — type: condition — id: IS-NNNN — when: calendar:talk — lead: 90m — threat: meal.since > 4h
  ```

- **A rate target** is a target row whose measure counts dated items, for example `- I publish at least 3 videos a week — type: target — id: IS-NNNN — measure: CACHE/output-log.json#videos at least 3 per week — move: a script pack from your recent ideas`. `LIFEOS/TOOLS/OutputSnapshot.ts` fills `CACHE/output-log.json` from the feeds named in `USER/CONFIG/output-sources.json` (`posts_feed`, `podcast_feed`, a `discord` channel and username; videos come from `YouTubeApi.ts`), and a source left out is reported failed, never counted as zero.
- **A goal tag** links a measured target to the TELOS goal it measures: add `— goal: IS-NNNN` (the goal's id from `IdealState.ts pursuit`) to the target row. When that target's measure reads, the goal counts as sensed, so a goal with no measure of its own can still be tracked. The tag names a goal row id; a malformed one is reported on the row, never guessed.
- **A calendar command** is optional. Set `calendar` to an argv that prints `{ "items": [...] }` in Google Calendar event shape for the window. `{from}` and `{to}` become the window's ISO times, and `{claude}` becomes your config root. With no command, the Loop still runs and reports `calendar: none`.
- **Sensors** are optional. `sensors` lists the signals something measures, for example `["meal"]`. A condition whose signal is not listed asks instead of claiming, and the weekly arc run names the missing sensor.
- **Turning texts on** comes after shadow rows look right. Set `"mode": "enforce"` and add `loop` to `text_trusted_sources` in `USER/VIGIL/policy.json`, with a daily cap for it in `source_text_cap_per_24h`. Vigil still decides delivery, and it drops any nudge whose moment has passed. The same switch turns on the morning text of what moved.
- **The lanes** are optional. `USER/LOOP/lanes.json` names the workflows in each of the four lanes (`current`, `ideal`, `closing`, `phone`), and Pulse's `/state` page draws them with their last runs. With no file the page says the lanes are not set up.

## Accounts and secrets

None of its own. A calendar command uses whatever account that command already signs in with.

## Prove it works

```
bun LIFEOS/LOOP/Loop.ts hours
```

It prints the mode, the calendar state (`none`, `ok`, `degraded` when some calendars could not be read, or `error`) and the gaps it found. It exits 0 whenever the tick finished, problems or not, so a scheduled run never fails on a problem: the proof it works is an empty `problems:` line, never the exit code. Every run writes a "Loop hours tick" heartbeat row to Replay.
