# ScreenTour

A silent film of 10–60 seconds that tours one real page: the camera scrolls, zooms and highlights the parts the film is about, built from a capture of the live page and rendered through the seam.

## Ideal State

- Every frame shows the real page as it was captured that day, in the product's own colours and face. Nothing on screen is mocked, redrawn or generated.
- The film opens on the page, fully visible in its first frame, so that frame works as a poster, a thumbnail or a still.
- The camera goes only where the film's point is: each move ends on a part worth reading, with a zoom of 1.4 or more wherever text has to be read at phone width, and a highlight on the exact thing the film is about.
- It reads with the sound off: it has no audio track to depend on.
- The camera is moving for at least half the film and never holds still for more than 4 seconds.
- The final encode was rendered with `render --eval` on this intent and exited 0; what a judge flagged is reported with the film.

## Anti-criteria

- Never a capture that shows private content, customer data, a signed-in account or a local path.
- Never narration, music or captions added to make up for a film that does not read silently.
- Never a DOM capture (`shot --full`) as the source for a page that uses web fonts, because it redraws the type.
- Never coordinates guessed from the picture: every focus and highlight rectangle was measured on the live page.

## Evals

- compiled: the Assay video eval set (`video-eval`, `skills/Assay/Tools/VideoEval.ts`), run by the seam's `render --eval` on the final encode with the project passed as `--composition`, so `type-rendered` reads the type the film was built with, plus the checks Assay compiles from the Ideal State and Anti-criteria above.
  - type-system: composition — a screen tour is set in the product's own face when the spec names one, declared in the project's `TypeRoles.json` and tied to the embedded bytes; a project that declares none is held to the house roles.
  - disabled: duration, voice-identity, voice-wer, voice-pace, script-length, visual-variety, detail, card-corners — each reads a VideoEssay run's `Script.json`, narration timeline, voice records or capture list, which a HyperFrames project does not keep, so on its encode they cannot measure.
  - disabled: watermark-brand, watermark-badge, watermark-zone — a HyperFrames composition draws no channel mark and no DA badge corner; where a mark goes is the film's own direction.
  - disabled: format-4k, encode — the master renders at the composition's own frame through the seam's default encode; the 4K x264 CRF ≤ 12 bar is the VideoEssay YouTube master's.
  - disabled: voice-loudness, voice-true-peak, voice-dead-air, voice-naturalness, voice-fillers, script-intent — a screen tour is silent by design: it reads with the sound off, so there is no voice to measure and no spoken script to hold to this intent.

## Inputs

The page's live URL, what the film is about (the parts to end on), and the product's colours and face when it has its own.

## Tool contract

Run from `~/.claude`. The project lives under `${LIFEOS_HYPERFRAMES_DIR:-$HOME/HyperFrames}/<slug>/`.

```bash
bun skills/Interceptor/Tools/Viewport.ts shot <url> --out <dir>/<page>.png --width 1440 --pixel [--before 'scrollTo(0, 1800)']
bun skills/Interceptor/Tools/Viewport.ts probe <url> --widths 1440 --expr '[...document.querySelectorAll("<selector>")].map(e => { const r = e.getBoundingClientRect(); return [r.left, r.top + scrollY, r.right, r.bottom + scrollY].map(Math.round) })'
bun skills/HyperFrames/Tools/ScreenTour.ts --spec <tour.json> --dir <project> [--force]
bun LIFEOS/TOOLS/HyperFrames/HyperFrames.ts snapshot --project <project> --at 0,5,9.5 --out-dir <dir>
bun LIFEOS/TOOLS/HyperFrames/HyperFrames.ts render --project <project> --out <project>/out/<name>.mp4 --eval skills/HyperFrames/Intents/ScreenTour.md
```

The spec is in `Tools/ScreenTour.help.md`. The probe's `width` is the spec's `pageWidth`, and the rectangles it returns are the spec's `focus` and `rect` values.

## Gotchas

- `shot --pixel` captures one viewport, as tall as the test window makes it at that width, never the whole page. The tour covers that capture; for a part further down, `--before 'scrollTo(0, N)'` captures from there, and every coordinate is then measured from that capture's top (subtract N) (2026-12-01).
- Set `pageWidth` to the actual viewport width from the probe. Scrollbars and viewport settings can change it from the requested width.
- The film eval's type check fails a label that is all lowercase, such as a bare address, so `ScreenTour.ts` refuses one. Write the product's name before the address (2026-12-01).
- The film judges flag small page text at phone width on a full-width scroll. Ending each move on a zoom of 1.4–1.75 over the part that matters reads (2026-12-01).

## Output format

The MP4's path, its length and size, the eval's exit code with each failed or flagged check named, and the stills looked at before the render.
