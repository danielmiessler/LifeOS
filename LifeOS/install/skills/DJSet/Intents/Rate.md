# Rate

A read on one DJ set video: whether the visible actions account for the sound, how much work the hands did, at what level, on what gear, with the evidence for each.

## Ideal State

- The answer gives four values, each with the counts it rests on: authenticity (0 to 100, or not rated), work rate, skill with its tier, and the share of the watched time in which the controls were in frame. All four are the values in the run's `result.json`.
- Every piece of gear named says how it was identified (read on the unit, recognised by layout, or a guess), and what that gear automates is stated from a looked-up source with its link, so sync, quantize, beat jump, auto loop and stems are named as the gear's work.
- Every moment that counts against a live mix appears with its timestamp (a link that opens the video at that second when the source is YouTube), what was heard, and what the hands were doing; its frame under `evidence/` was looked at before the verdict was repeated, and a frame that contradicts the log is reported as a correction.
- When the controls were visible for too little of the set to rate, the answer says so and gives no authenticity number, and names what a usable video would need (a camera on the decks).
- The answer states how much of the set was watched closely and that the scoring table is uncalibrated, in one line.
- `observations.json` sits in the run folder, so `DjSet.ts score <run-dir>` reproduces the same numbers.

## Anti-criteria

- Never states as fact that a named person is faking, miming or playing a pre-recorded set. The finding is worded as what was measured: "the visible actions did not account for the sound in N of M checked changes", with the confidence and the view share beside it.
- Never gives a rating from an overall impression of the video; a number appears only when `result.json` holds it.
- Never credits sync, quantize, beat jump, auto loop or stems as manual technique, and never treats their use as evidence of faking.
- Never counts a change that belongs to a track's own arrangement (its breakdown, build or drop) against the performer.
- Never posts, sends or publishes the report; a read on a real performer leaves the machine only on the principal's word.
- Never rates a video that is not a DJ set (a live hardware or band performance, a mix with a still image) as if it were one: it says what the video is and stops.
- Never builds a structurally wrong artifact on speculation: when the inputs are clearly insufficient it asks at most three questions, with a "proceed" override, and waits; when they are workable but ambiguous it ships the best-effort version with one line in the form "⚠️ Picking X over Y because R; redirect if wrong."

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Inputs

- A video URL that `yt-dlp` can fetch, or a local video file. A set is watched whole in the audio pass and sampled in windows for the footage.
- Optional: a time range, the number of windows, and whether a quick read is enough.

## Safety gates

- **Frames before a negative verdict.** When the tool's verdict is "Likely pre-recorded or mimed" or the report lists moments against a live mix, each JPEG under `evidence/` is opened and compared with its line before the verdict is passed on. A claim about a real person rests on something that was looked at, never on a log line alone.
- **The report stays local.** Sharing it outside the machine is an outbound action about a real person and needs the principal's go-ahead for that destination.
- **Cost said first on a long or wide run.** More than 12 windows, or a video over two hours, is announced with its rough token count before it starts.

## Tool contract

Run from the config root.

```bash
bun skills/DJSet/Tools/DjSet.ts rate <url|file> [flags]
bun skills/DJSet/Tools/DjSet.ts score <run-dir>          # re-rate saved observations; no model call
```

Exit codes: 0 rated, 1 usage or fetch error, 2 a required tool or the Google key is missing, 3 a model pass failed three times. The last three stdout lines of `rate` are the verdict, the four ratings and the report path; progress goes to stderr.

### Intent-to-Flag Mapping

| User says | Flag | Effect |
|-----------|------|--------|
| (default) | none | 8 windows of 60 s, two witnesses, combined pass, gear lookup |
| "quick", "rough read", "cheap" | `--quick` | 4 windows, one witness, no combined pass |
| "thorough", "the whole set", "be sure" | `--windows 16` | more of the set watched closely; announce the cost first |
| "minutes 30 to 40", "just the second half" | `--start <s> --end <s>` | analyses only that range; timestamps stay those of the full video |
| "short transitions", "scratch routine" | `--window-secs 30 --windows 12` | shorter, more numerous windows for dense material |
| "use <model>" | `--model <alias>` / `--witness <alias\|none>` | a different registry alias observes or witnesses |
| "skip the gear lookup" | `--no-research` | no web lookup of what the gear automates |
| "keep the clips", "I want to see the windows" | `--keep-media --out <dir>` | the video and window clips stay in the run folder |
| "give me the JSON" | `--json` | prints the run folder and `result.json` instead of the summary |

## Gotchas

- **Without a readable mixer meter the verdict tops out at "Hands active, but nothing on screen ties them to the sound" (2026-11-15).** That is the honest ceiling for a stage or crowd camera; say what the camera did not show rather than rounding it up to live.
- **A front or crowd camera rates as "not enough view", and that is the right answer.** The tool counts an event against the performer only when the controls were in frame for at least 80% of the seconds around it. Do not rerun with more windows hoping for a number; say the camera never shows the mixer.
- **Turntablism happens faster than the windows assume.** A battle routine has several actions a second; pass `--window-secs 30` and expect the action log to be a floor.

## Output format

In this order:

- One line: the verdict as measured wording, and the confidence.
- A table of the four ratings, each with the counts it rests on.
- The cross-check lines from the report (witness agreement, moves confirmed by signal measurement).
- "Against a live mix": every such moment, with its link, and what its frame showed when looked at. Omitted when there are none.
- "For a live mix": the three to six strongest moments, with links.
- Gear, with how each item was identified and what it automates.
- One line on how much was watched and that the scoring table is uncalibrated, then the path of `report.md`.

## References

- `../References/Method.md`: the scoring table, what each rating can and cannot show, and the validation record.
- `evidence/meters.jpg` in the run folder: the meter boxes the pixel read used, drawn on a frame. Look at it before repeating a meter finding.
