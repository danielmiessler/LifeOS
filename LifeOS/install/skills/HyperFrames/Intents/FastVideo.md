# FastVideo

A narrated explainer or launch video of a real, working product, from the ask to a playable link in minutes: real captures on screen, every cut placed by the narration's own word timings, one composition, one render.

## Ideal State

- **A playable link within about ten minutes of the ask** for a film of up to about 90 seconds, with that ETA said in the first reply. A recut of an existing fast film (longer, shorter, a new section) comes back in about the same time, because it is a new render of the same project folder.
- **Every product shot is the real thing.** Each screen is a pixel capture of the live product taken this session, or a real screenshot the principal supplied. A capture that contradicts the narration (a different number, an old name) is left out.
- **The voice sets every cut.** The narration is recorded once, in the DA's voice, with word timestamps, and each scene starts on the start time of the word that names it, read from that data. The script runs at about 170 words a minute, and each sentence maps to one scene.
- **The script is the principal's own points, in the principal's order.** Every number spoken or shown has its source on screen or in the project, and nothing is claimed that the live product does not show.
- **One composition, one look.** The film is one `index.html` with one paused timeline. Its palette and typefaces are the ones the product or its companion pages already use, embedded, so the film needed no direction pick and no animatic.
- **Each scene is one idea held long enough to read:** a headline of at most eight words above one framed capture, one statistic, or one diagram whose parts appear as the narration names them.
- **Checked before it is called done.** One still per scene was viewed before the render; the final file's length, frame size and audio were measured; and the share page was opened and the film seen playing before its link was given.
- **The narration is at broadcast level and the film ends with it.** The final file's narration measures −16 LUFS ± 2, no silence inside or after it runs past 1.5 s, and no picture holds still for more than 4 s, the end card included.
- **The picture moves at least half the time.** A capture scrolls, builds or changes while it is talked about; a slow drift over a held picture does not count as moving.
- **Measured once, at the end.** Run the Assay video eval set, `NarrationMatch`, `TextFit` and one `skills/ArtDirection/Tools/Critique.ts` pass side by side on the final encode. The author fixes failed code checks and reports judge findings. A judge's score alone does not trigger rework.
- **The end card says the narration is a synthetic voice,** and says so when the product's data is fictional.

## Anti-criteria

- No mocked, generated or redrawn screen is presented as the product.
- No scene boundary is typed by hand: each one is a word time from the narration data.
- No link is handed over that was not opened and seen playing, and no cut is described as checked or passed when its eval set or critique did not run.
- No capture goes in before it was looked at for private names, paths or data the audience should not see; one that carries them is cropped or left out, and the principal is told.
- No work that cannot finish inside the time budget: a direction council, animatics, generated imagery or a scored music bed means the ask is a LaunchVideo or a CapabilityVideo, and it is routed there.
- No second composition and no parallel builders: one author, one file.
- Nothing is posted or published, and nothing opens in the principal's browser unless the principal asks.

## Evals

- compiled: the Assay video eval set (`video-eval`, `skills/Assay/Tools/VideoEval.ts`), run by the seam's `render --eval` on the final encode with the project passed as `--composition`, so `type-rendered` reads the type the film was built with, plus the checks Assay compiles from the Ideal State and Anti-criteria above.
  - disabled: duration, voice-identity, voice-wer, voice-pace, script-length, visual-variety, detail, card-corners — each reads a VideoEssay run's `Script.json`, narration timeline, voice records or capture list, which a HyperFrames project does not keep, so on its encode they cannot measure.
  - disabled: watermark-brand, watermark-badge, watermark-zone — a HyperFrames composition draws no channel mark and no DA badge corner; where a mark goes is the film's own direction.
  - disabled: format-4k, encode — the film renders at the composition's own frame (16:9, 9:16, 4:5 or square) through the seam's default encode; the 4K x264 CRF ≤ 12 bar is the VideoEssay YouTube master's.
  - type-system: composition — a fast film is set in the product's own embedded faces, declared in the project's `TypeRoles.json` and tied to the embedded bytes; a project that declares none is held to the house roles.

## Inputs

- The live product's address, reachable in the Interceptor test profile, and any screenshots the principal supplied of surfaces that profile cannot reach.
- The principal's points: a pasted list, the write-ups the film goes with, or the conversation.
- The length, and a deadline when one is given.
- The install's `PREFERENCES.md` § Fast films, when present: the exemplar project to copy the scene patterns from.

## Tool contract

Run from the install root.

```bash
# narration with word timings: a .ts file that imports elevenSpeakWithTimestamps from LIFEOS/TOOLS/ElevenTTS.ts
#   elevenSpeakWithTimestamps(text, { voice: "main" }) -> { audio, words: [{ text, start, end }], durationSec }
bun skills/Interceptor/Tools/Viewport.ts shot <url> --out <project>/assets/<name>.png --width 1600 --pixel
bun skills/HyperFrames/Tools/Scaffold.ts --dir <project> --title "<title>" --duration <seconds>
bun skills/HyperFrames/Tools/ScreenTour.ts --spec <tour.json> --dir <project>                       # a silent tour of one capture: scroll, zoom and highlight moves
bun LIFEOS/TOOLS/HyperFrames/HyperFrames.ts check    --project <project>
bun LIFEOS/TOOLS/HyperFrames/HyperFrames.ts snapshot --project <project> --at <t1,t2,...> --out-dir <stills>
ffmpeg -y -loglevel error -i <narration.mp3> -af loudnorm=I=-16:TP=-1.5:LRA=11 -ar 44100 -b:a 192k <project>/assets/narration.mp3
#   the narration rides in the composition: <audio id="narration" class="clip" src="assets/narration.mp3" data-start="0" data-duration="<s>" data-track-index="<n>" data-volume="1">
bun LIFEOS/TOOLS/HyperFrames/HyperFrames.ts render   --project <project> --out <film.mp4> --audio --eval skills/HyperFrames/Intents/FastVideo.md
#   under a deadline only: --no-eval "<reason>" in place of --eval, and the answer says the eval did not run
bun skills/Assay/Tools/NarrationMatch.ts --video <film.mp4> --words <words.json> [--shots <shots.json>] --json
bun skills/HyperFrames/Tools/TextFit.ts --project <project> --every 0.5 --json
bun skills/ArtDirection/Tools/Critique.ts --video <film.mp4> --brief <project>/Brief.json
```

The composition's `data-duration` is the narration's length plus about one second. `loudnorm` can be applied after aligning the word times.

## Gotchas

- **Use an `.mp4` extension.** A share service may otherwise serve the video as a generic download.
- **Link to the share page.** The page gives the intended viewing experience and controls.
- **Use embedded typefaces.** A CSS family with no `@font-face` fails preflight `font-not-embedded`. Reuse the embedded faces from the product pages.
- **Soften cropped capture edges.** A capture cut hard at its window edge can make text appear clipped.
- **Provide a preview for sandboxed embeds.** Set the `<video>`'s `poster` and `preload="none"`, and link to the share page below it.
- **Check the narration level and ending.** Use `loudnorm` and end the composition about a second after the last word to avoid a long silence or still.
- **Declare the product's typefaces.** Put `TypeRoles.json` beside `index.html`, with each font's `file` pointing to an embedded copy so `type-rendered` can verify it.
- **Animate the walkthrough.** Give each capture a scroll or build and measure it against the motion bar.

## Output format

The answer opens with the share page link and the film's length, then a table of time ranges against what is on screen, then what was checked and what was not, each marked, then the line disclosing the synthetic narration.

## Examples

```
Principal: "make a one-minute video of the app: the problem, each page, asking from chat, the architecture. Fast."
-> 170-word script from the principal's points, narrated once with word timings
-> pixel captures of every live page, plus the principal's own chat screenshots
-> one composition, one still per scene viewed, one render, narration muxed
-> share page opened and seen playing; link, scene table and the checks that ran in the answer
```
