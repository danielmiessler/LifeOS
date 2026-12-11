# EditImage

**Contents:** Ideal State · Anti-criteria · Inputs · Safety gates · Tool contract · Gotchas · Examples · References

Changes, enlarges or takes apart an image that already exists, through `LIFEOS/TOOLS/ImageOps.ts`, leaving everything the request did not name as it was.

## Ideal State

- The output differs from the source only where the request said it should: with `--where` or `--mask` the pixels outside the region equal the source's, and with a plain edit every element the request did not mention reads the same in a side-by-side look at both files.
- The edit used the narrowest tool that does the job: a region edit ran as a mask edit (`--where` or `--mask`), never as a whole-image redraw, and a second change to the same image continued the first (`--continue`) instead of re-uploading a redrawn copy.
- A transparent input comes back transparent unless the request asked for a new ground: its alpha minimum is 0 and maximum 255 (`magick identify -format "%[fx:minima.a] %[fx:maxima.a]"`).
- An upscale keeps the composition and aspect ratio of its input and lands on the requested tier: `identify` shows the new pixel size, and the two files viewed together show the same picture.
- A layer split returns the inpainted background as `layer_0.png` and one registered transparent layer per named element, and `ImageOps.ts recompose` of those layers reads as the source.
- The source file is untouched, and every output sits under the `--out` path in a working directory outside Downloads until it was looked at.

## Anti-criteria

- Never a new image from a prompt alone: that is generation, which goes through the matching Art intent and `Generate.ts`.
- Never report an edit done on the tool's exit code alone: the output was read this turn and compared with the source.
- Never overwrite the source, and never deliver a layer set whose recomposition was not looked at.
- Never keep an interaction on the vendor's side (`--keep`) for an image of a person or a private document unless the next step needs `--continue`; `ImageOps.ts forget <id>` removes it when the chain is finished.

## Inputs

An existing image (PNG, JPEG, WebP, GIF or HEIC, decided from its bytes) and the change in words: what changes, and what stays. For a region edit, the region in words or a mask PNG. For a layer split, the two to five front elements by name. For an upscale, one to fourteen images and a tier.

## Safety gates

- Outputs go to `--out`, which the tool requires; it never writes into Downloads or over its input.
- A hard-mask edit needs a base between 512 px square and the 2K tier, at most 8:1, and a PNG mask of exactly the base's pixel size. The tool checks all three before any key loads and says which one failed.
- An image handed over by the principal as their own photo or document is edited without `--keep`, so nothing stays with the vendor.

## Tool contract

Every flag, output file and exit code: `LIFEOS/TOOLS/ImageOps.help.md`. What the model can do and how to word a prompt for it: `References/Models/NanoBanana3.md`.

```bash
OPS=~/.claude/LIFEOS/TOOLS/ImageOps.ts
# Change one thing, in words (the whole image is redrawn around it)
bun $OPS edit photo.png --prompt "Using the provided image, change only the blue sofa to a brown leather chesterfield. Keep everything else exactly the same." --out "$ART_DIR"/sofa.png
# Change one region and guarantee nothing else moves (mask made from the description, source pixels put back outside it)
bun $OPS edit header.png --where "the label on the left box" --prompt "Inside the masked area, replace the label with \"Ship\" in the same typeface, weight and size." --out "$ART_DIR"/header-fixed.png
# The same with a mask already in hand
bun $OPS edit base.png --mask mask.png --prompt "Inside the masked area, ..." --out "$ART_DIR"/edited.png
# A chain of edits without re-uploading: keep the first turn, continue it, then forget it
bun $OPS edit draft.png --prompt "Make the light warmer." --keep --out "$ART_DIR"/v2.png      # prints Interaction: <id>
bun $OPS edit --continue <id> --prompt "Now make the jacket red. Keep everything else." --out "$ART_DIR"/v3.png
bun $OPS forget <id>
# Recolour or restyle a transparent asset and keep its alpha; or put it on a new ground
bun $OPS edit icon.png --prompt "Turn the brass into weathered verdigris copper. Keep the silhouette." --background transparent --out "$ART_DIR"/icon-copper.png
# Enlarge (1 to 14 images; an 8K request for a small input steps through 2K by itself)
bun $OPS upscale draft-a.png draft-b.png --size 4K --out "$ART_DIR"/up/
# Split into layers, change the background alone, put it back together
bun $OPS layers poster.png --layer "the torii gate" --layer "the cat and the stone lantern" --layer "the title lettering" --out "$ART_DIR"/layers/
bun $OPS edit "$ART_DIR"/layers/layer_0.png --prompt "Replace the sky with a clear dawn gradient. Keep the horizon line." --background opaque --out "$ART_DIR"/layers/layer_0.png.new.png
bun $OPS recompose "$ART_DIR"/layers/layer_0.png.new.png "$ART_DIR"/layers/layer_1.png "$ART_DIR"/layers/layer_2.png "$ART_DIR"/layers/layer_3.png --out "$ART_DIR"/poster-dawn.png
```

### Intent-to-Flag Mapping

| The request says | Command and flags |
|---|---|
| "change only X", "fix this label", "remove the Y" in one spot | `edit --where "<the spot>" --prompt "Inside the masked area, ..."` |
| "make it warmer", "restyle it", a change to the whole picture | `edit --prompt` |
| "keep going", a second change to an image just edited | `edit --continue <id>` (the first turn ran with `--keep`) |
| "transparent", an RGBA asset to recolour | `edit --background transparent` |
| "bigger", "print size", "4K", "8K" | `upscale --size` |
| "separate the parts", "layers", "so I can move the title" | `layers --layer ...`, then `recompose` |
| many images, no hurry | `batch submit` (half price, minutes to a day) |

## Gotchas

- **A plain edit redraws the whole image.** Faces, small text and fine texture outside the change can shift. When that matters, the edit is `--where` or `--mask`.
- **Say what stays.** "Keep everything else exactly the same, preserving the original style, lighting and composition" is the vendor's own wording, and leaving it out invites drift.
- **Describe what is there, never what is absent.** "An empty street" works; "no cars" often draws cars.
- **Layer 0 is repainted across the whole frame,** so untouched background pixels can shift a little. For a byte-exact background, keep the source and use the layers only for the front elements.
- **A layer leaves its contact shadow behind** unless its description asks for it ("the mug with its soft contact shadow"); without it the recomposed object floats.
- **A layer split can return more or fewer layers than asked.** The tool writes what came back and says so; name each element plainly and raise `--thinking` before asking again.
- **An upscale takes images alone.** A prompt or an aspect ratio in the same request is refused by the API, so the tool sends neither.
- **Every output carries the vendor's invisible watermark,** an edit of a real photo included. `cutout --exact` (RemoveBackground) is the path that leaves a source's pixels its own.

## Examples

- "Fix the typo in the third label of this diagram" → `edit --where "the third label from the top" --prompt "Inside the masked area, replace the text with \"Latency\" in the same typeface, weight and size."`; both files read side by side, the other labels unchanged.
- "Give me this header at print size" → `upscale header.png --size 8K`; the tool reports the 2K step it took and the final pixel size.
- "Separate the speaker from the stage so the title can sit between them" → `layers --layer "the speaker" --layer "the lectern"`; the recomposition is looked at before the layers are handed on.

## References

- `LIFEOS/TOOLS/ImageOps.help.md`: the tool's contract.
- `References/Models/NanoBanana3.md`: capabilities, prompting, limits, prices.
- `Intents/RemoveBackground.md`: cut-outs. `Intents/Perception.md`: masks, depth, normals, relighting.
