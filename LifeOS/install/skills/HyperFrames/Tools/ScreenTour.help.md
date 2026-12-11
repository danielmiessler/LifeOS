# ScreenTour.ts

Builds a silent screen-tour film from one real capture of a page: a framed window holds the capture, and one paused GSAP timeline moves the camera through your moves (scroll, zoom to a part) while highlight boxes fade in on the parts the film is about. The result is a HyperFrames project the seam renders.

```bash
bun skills/HyperFrames/Tools/ScreenTour.ts --spec <tour.json> --dir <project> [--force]
bun LIFEOS/TOOLS/HyperFrames/HyperFrames.ts snapshot --project <project> --at 0,5,9.5 --out-dir <dir>
bun LIFEOS/TOOLS/HyperFrames/HyperFrames.ts render --project <project> --out <project>/out/<name>.mp4 --eval skills/HyperFrames/Intents/ScreenTour.md
```

Writes `<project>/index.html`, `assets/shot.png`, `vendor/gsap.min.js`, `intent.json` (the ScreenTour intent, whose eval set has the narration checks off), and, when the spec names a font, `fonts/` and `TypeRoles.json`. Exit 0 written, 1 a refused spec or an existing `index.html` without `--force`, 2 usage.

## Spec

```json
{
  "label": "Example App · example.com/pricing",
  "shot": "shots/pricing.png",
  "pageWidth": 1440,
  "duration": 10,
  "size": { "width": 1440, "height": 1080, "fps": 30 },
  "colors": { "ground": "#101820", "deep": "#0a0f14", "accent": "#7cc4ff", "border": "#243040", "text": "#f2f4f7" },
  "font": { "family": "Example Mono", "file": "fonts/example-mono.woff2", "weight": 400 },
  "moves": [
    { "at": 1.2, "for": 2, "scroll": 340 },
    { "at": 3.6, "for": 2, "scroll": 1100 },
    { "at": 6, "for": 1.8, "focus": [96, 1250, 893, 1560], "zoom": 1.6 },
    { "at": 7.9, "for": 2.1, "focus": [96, 1250, 893, 1560], "zoom": 1.75 }
  ],
  "highlights": [{ "from": 7.6, "to": 10, "rect": [822, 1259, 887, 1294] }]
}
```

| Field | Meaning |
|---|---|
| `label` | The line above the window: the product's name, then the page address. It needs a capital letter. |
| `shot` | The capture, a path beside the spec: a pixel capture of the live page (one viewport, as tall as the test window). |
| `pageWidth` | Required. The CSS width the page rendered at when captured: the `width` the Viewport probe reports, which can differ from the width asked for. |
| `duration` | 10–60 seconds. Default 10. |
| `size` | Default 1440×1080 at 30 fps. Even numbers. |
| `colors` | Hex colours taken from the product. Any left out fall back to the theme in `Theme.ts`. |
| `font` | The product's own face (a `.woff2` beside the spec, a whole-number weight). Left out, the label is set in the seam's code face, at that face's weight and case. |
| `moves` | Camera moves in time order, none overlapping. Each has `at` and `for` in seconds and exactly one of `scroll` (a page offset from the top) or `focus` (`[x1, y1, x2, y2]`, the part to centre), with an optional `zoom` of 1–3. A zoomed scroll stays centred across the page. The moves together last at least half the film, and no gap between them is over 4 seconds. |
| `highlights` | Boxes that fade in around a part from `from` to `to`, dimming the rest. Each is on screen at least 0.9 s; one that runs to within half a second of the end stays up. |

Every coordinate is in page pixels at `pageWidth`, the numbers a browser's inspector shows for the captured page.

## What the tool guarantees

- The camera never shows past an edge of the capture, whatever a move asks for.
- The film opens with the page fully visible in its first frame, so the frame works as a poster or a still.
- A spec that would render wrong or fail the film eval is refused with the reason: overlapping moves, a move past the end, a camera still for over 4 seconds or moving for under half the film, a part outside the page, a colour that is not hex, a font name or weight that is not plain, an all-lowercase label.
- A rebuild with `--force` leaves nothing of the last build's font behind.
- The same spec gives the same composition bytes.
