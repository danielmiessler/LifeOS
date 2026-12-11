---
name: DJSet
version: 1.0.0.1
description: "Watches a DJ set video and reports how much real DJ work is happening and at what level: identifies the gear and what it automates, logs the audible mix events and the hand actions on the controls separately, matches them in code, and returns authenticity, work-rate and skill ratings with timestamped evidence and how much of the set could actually be seen. USE WHEN is this DJ faking, is this DJ really mixing, fake DJ check, rate this DJ set, DJ set analysis, how good is this DJ, is this set pre-recorded, is this DJ miming, DJ skill rating, analyze this DJ video, what gear is this DJ using. NOT FOR music taste or playlists (Music), cleaning audio (AudioEditor), or studio audio gear setup."
metadata:
  short-description: "Rates a DJ set video for how much real mixing is happening: authenticity, work rate and skill, with timestamped evidence."
---

# DJSet

Takes a video of a DJ playing (a URL `yt-dlp` can fetch, or a local file) and answers the question a DJ watching it would ask: is the sound coming out of what those hands are doing, how much are they doing, and how hard is it. The read rests on observations taken apart from each other and joined in code. `ffmpeg` measures the audio. A model hears the audio alone and logs mix events. One or two models watch the footage with the sound removed and log which control each hand touched. The mixer's level meters are read straight off the pixels (`Tools/Meters.ts`) and checked against the audio, which is the test that proves the sound passed through this mixer and how many decks were playing. No model is asked for a rating, so the same observations always give the same numbers, and every number traces to timestamped rows.

Shared facts:

- The observing model is the model registry's strongest Google model, and a second Google model reads the silent footage as an independent witness; only actions both saw count as work. Both aliases come from `LIFEOS/TOOLS/models.ts`, never a pinned id.
- A run writes `report.md`, `result.json`, `observations.json` and an `evidence/` folder of frames into its run folder. `score <run-dir>` re-rates saved observations with no model call.
- A one-hour set at the defaults takes about ten minutes and roughly one million input tokens. The downloaded video and clips are deleted when the run ends unless `--keep-media` is passed.
- The ratings come from a fixed scoring table. They are comparable between runs and are not calibrated against a panel of DJs; `References/Method.md` holds the table, the limits and the validation record.

## Ideal State

- The person asking learns whether the visible actions account for the sound, how busy the hands were, and what level of technique was on show, each as a number with the counts behind it and the share of the set in which the controls could be seen.
- Every claim that counts against a performer can be checked by the reader in under a minute: a timestamp that opens the video at that moment, a saved frame, and one line saying what was heard and what the hands were doing.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Rate** | "is this DJ faking", "rate this DJ set", "is this set pre-recorded", "how good is this DJ", "what gear is this DJ using" | `Intents/Rate.md` |

| File | Read when |
|------|-----------|
| `References/Method.md` | explaining or questioning a rating, changing the scoring table, or adding a validation case |
| `Setup.md` | first run on a new install: the tools, the key and the proof command |

## Data & Config

Personal data and config for this skill live in `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/DJSet/` if it exists (or the canonical USER home that already owns them), read at run time. The skill body names env var names, never values. Nothing is required there: the skill runs on `GOOGLE_API_KEY` and the model registry alone. First-time setup is in [Setup.md](Setup.md).

## Gotchas

- **Sample fast enough to distinguish nearby controls.** `--fps` defaults to 4 so a brief reach produces several frames.
- **Check agreement between independent readers.** The tool compares two models reading silent footage because confidence alone does not establish an action.
- **Keep combined audio/video observations separate.** The combined pass is reported separately and excluded from ratings.
- **Require a timing link to sound.** A hand near a control is weak evidence. A live verdict needs meter evidence connecting picture to sound.
- **Check meter readability.** A meter counts against a performer only when its box is at least 48 px tall and its trace pulses with a beat.
- **Allow for missed audio events.** An unlogged sound change does not establish that a visible move had no effect.

## Examples

**Example 1: a set on YouTube**
```
User: "is this guy actually mixing? https://www.youtube.com/watch?v=<id>"
→ Rate intent
→ DjSet.ts rate <url>, the frames under evidence/ looked at, then the verdict, the four ratings with their counts, and the moments for and against with links
```

**Example 2: one stretch of a long set, cheaply**
```
User: "quick read on minutes 30 to 40 of this set"
→ Rate intent
→ DjSet.ts rate <url> --start 1800 --end 2400 --quick
→ ratings from four windows and one witness, said to be a quick read
```

**Example 3: the rating looks wrong**
```
User: "why did it say mixed evidence? he's clearly mixing"
→ Rate intent, with References/Method.md
→ the unexplained events from result.json, their frames, and whether the camera or the scoring table is the reason
```
