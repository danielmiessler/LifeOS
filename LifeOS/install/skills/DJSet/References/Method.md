# Method

**Contents:** Why the observations are kept apart · What is measured · The meter tests · The scoring table · What each rating cannot show · Tells and what they are worth · Validation record · Example validation cases

How `Tools/DjSet.ts` and `Tools/Score.ts` turn a video into ratings, and how far each rating can be trusted.

## Why the observations are kept apart

A model shown the picture and the sound together and asked whether the DJ is really mixing answers from expectation: it reports hands matching the sound because that is what a DJ video normally shows, or reports a mismatch because the question suggests one. So the tool never asks that question. It takes three logs that cannot contaminate each other and joins them by timestamp in code.

| Log | Made by | Sees | Records |
|---|---|---|---|
| Level changes | `ffmpeg` and arithmetic | audio | where the low, mid or high band steps by 6 dB or more, sustained for 3 s |
| Mix events | a model | audio only | a second track arriving, the bass changing hands, sweeps, effects, loops, cuts, scratches, clashes |
| Hand actions | one or two models | footage with the sound removed | which hand touched which control, when, and the spans in which the controls are in frame |

| Meters | pixel arithmetic; a model only boxes where they are | footage | lit LED pixels per meter, ten times a second |

A combined pass (picture and sound together) is recorded and shown in the report. It feeds no rating.

## What is measured

- **Explained events.** For each mix event, is there a hand action within a few seconds on a control that can physically cause it? The table of which control can cause which change is `CAUSES` in `Score.ts`.
- **Required events.** A second track becoming audible and the bass changing from one track to another cannot happen in a live mix without someone acting. When the controls are in frame and no hand is on a causing control, that event counts against. Sweeps, effects and bass drops also occur inside produced tracks, so an unexplained one counts for nothing.
- **Gear state.** How many decks are visibly running, how many channel meters are moving, whether the displays are lit. Music with nothing running is the strongest single finding, and it counts in full only when both witnesses report it.
- **Witness agreement.** The share of one model's actions that the second model also logged, by control class, within 2 s. Only agreed actions count as work.
- **View.** The share of watched seconds in which the controls were in frame. An event counts for or against only when the controls were in frame for 80% of the seconds around it.

## The meter tests

The two tests a performer cannot pass by moving the right knob at the right moment, because they read what the gear itself shows.

- **Sync.** The master meter's lit-pixel count against the audio's loudness, both at ten samples a second and smoothed over a second, at the best lag within ±2.5 s. The same search against the audio rotated by eight prime numbers of seconds (17 to 131) gives the chance level. In sync needs r of at least 0.12, three standard deviations above chance, and a lag inside the search. Out of sync needs a meter that visibly moves and a reading under one standard deviation above chance. It catches sound laid over footage after the fact, and a set whose sound does not pass through the mixer on camera.
- **Channels.** At each heard track arrival, which channel meters are lit over ±1 s, against a fifth of that channel's own loud level. Club mixers meter channels before the fader, so a playing deck lights its channel with the fader down. Two lit at two or more arrivals is evidence of two decks playing; one lit at three or more arrivals and never two is evidence of one source carrying both tracks. A hand over a meter reads as unlit, so only the pattern counts.

Both need the mixer's meters in frame and readable: a box at least 48 px tall in the source video, on a trace that pulses with a beat (autocorrelation of at least 0.15 at a lag of 0.3 to 1.0 s). A meter that fails either check can still support a live reading but never counts against the performer. The boxes used are drawn on a frame in `evidence/meters.jpg`, and the traces are saved in `meters.json`.

## The scoring table

Authenticity is `pro / (pro + con)` as a percentage, given only when `pro + con` is at least 3. Timing matches between hands and heard events weigh little because they did not separate live from mimed footage in validation; a hand absent from every causing control still weighs a lot, since that is a direct observation.

| Finding | Weight |
|---|---|
| Master meter in sync with the audio | +4 |
| Two channel meters lit at heard arrivals (1.5 each, up to 6) | up to +6 |
| Required event explained, both witnesses | +0.5 |
| Required event explained, one witness | +0.3 |
| Other event explained, both witnesses | +0.25 |
| Other event explained, one witness | +0.15 |
| Required event unexplained, controls in frame | −2 |
| Music with nothing running, both witnesses | −6 |
| Music with nothing running, single witness run | −2 |
| One channel meter lit through three or more arrivals, never two | −8 |
| Master meter moves but not with this audio | −10 |

Verdict: under 35, or under 50 with a gear-state contradiction, reads "Likely pre-recorded or mimed"; 35 to 65 reads "Mixed evidence"; above 65 reads live, with the wording set by work rate, but only when a meter test ties the picture to the sound; otherwise it reads "Hands active, but nothing on screen ties them to the sound" at low confidence. Confidence is high at a total weight of 12, medium at 5, and drops a step when witness agreement is under 40%.

Work rate is `100 × (1 − e^(−a/10))`, where `a` is agreed control actions per minute of visible controls. Ten actions a minute gives 63, twenty gives 86.

Skill is a sum of six parts, credited only for what hands were seen doing, and not given when the verdict is mimed or unrated.

| Part | Max | Earned by |
|---|---|---|
| Beatmatching | 10 | pitch fader and jog nudges per observed track change; capped at 3 when a sync light is lit |
| Technique range | 30 | 6 per technique with an explained event: blends, EQ mixing, filter work, effects, loops and rolls, hot cue play, cuts, scratching, tempo riding |
| Pace | 10 | track changes an hour across the audio, full credit at 25 |
| Hands on | 15 | work rate |
| Turntablism | 20 | 2 per explained scratch or cut |
| Cleanliness | 15 | minus 4 per audible beat or key clash per ten minutes |

Pace and cleanliness are whole-set figures, so a sample under ten minutes earns them in proportion. Tiers: under 20 Playback, under 40 Basic, under 60 Competent, under 80 Advanced, 80 and above Elite.

## What each rating cannot show

- A performer who turns real knobs while a pre-recorded mix plays through one channel of the mixer is caught only by the channel test, which needs the channel meters in frame. Without meters the method catches hands that are elsewhere and gear that is not running, and nothing subtler.
- A long, smooth blend style scores lower on work and skill than a busy one. The ratings measure work done at the controls, never taste or track selection.
- Controls outside the frame are invisible: a laptop, a second mixer, a controller under the table, an engineer at front of house.
- Audio replaced in the edit (a studio mix laid over the footage) reads as mimed. That is correct about the video and says nothing about the night.
- The skill table is one author's weighting, uncalibrated against DJs. Treat a ten-point gap between two sets as noise.

## Tells and what they are worth

From practitioner sources (a DJ TechTools interview describes playing a pre-made composition while pretending to turn controls as the DJ equivalent of lip-syncing) and from what the gear physically does:

| Tell | Worth |
|---|---|
| A second track arrives, the mixer is in frame, no hand is on a fader, EQ, filter or play button | strong against, when repeated |
| Displays dark, no deck running, or no channel meter moving while music plays | strong against |
| Knob turned or fader moved with no change in the sound | weak: the channel may not be in the mix yet |
| No headphones, no cueing | weak: some styles and prepared sets do not need it |
| Sync light lit | none against; it removes credit for manual beatmatching |
| Hands in the air during a track's own drop | none |
| A cable that looks unplugged in one shot | none without the signal path |

## Validation record
## Example validation cases

These are illustrative outcomes for invented clips.

| Case | Evidence | Expected interpretation |
|---|---|---|
| Overhead clip with a clear mixer | Readable meters align with the sound and logged actions | Evidence of live mixing |
| Longer clip with ambiguous correlation | Channel meters light at arrivals, but the correlation test is inconclusive | No correlation verdict. Report the visible arrivals separately. |
| Overhead clip with shifted audio | Visible moves still look plausible, but readable meters disagree with the sound | Evidence toward miming or prerecorded audio |
| Distant camera | Meter steps are too small to read | Insufficient evidence to judge synchronization |
