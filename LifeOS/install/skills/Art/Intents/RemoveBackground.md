# RemoveBackground

**Contents:** Ideal State · Anti-criteria · Inputs · Safety gates · Tool contract · Gotchas · Examples · References

Cuts the subject of an existing image onto a transparent ground. Three cuts, picked by what the image is: the image model's own cut-out (best edges, pixels redrawn), an exact cut that keeps the source's own pixels inside a model-made mask, and local rembg (offline, nothing leaves the machine).

## Ideal State

- The output is real PNG with an alpha channel: `file` reports "PNG image data, ... RGBA" and `magick identify -format "%[channels]"` reports a channel string that contains "a" (such as "srgba"), and its alpha runs from 0 to 255 (`magick identify -format "%[fx:minima.a] %[fx:maxima.a]"` prints `0 1`): an RGBA file whose alpha is 255 everywhere has no transparency. A `.jpg` input ends as a `.png`.
- The cut fits the image: a subject with hair, fur, glass, smoke or a soft shadow went through the model's cut-out; a screenshot, logo, diagram or photo whose pixels must stay its own went through the exact cut; an image that must not leave the machine went through rembg.
- Every subject in the image survives the cut with a clean edge, confirmed by looking at the cut PNG: in a multi-subject composition no secondary subject, person, thin prop or signature is faded or erased.
- The original survives: either the cut went to an explicit output path, or the source was copied before an in-place run. Removed alpha zeroes the RGB beneath it, so a cut cannot be flattened back into its source.
- The cut stays in a staging location for review, never written straight into a project's `public/images/`; it replaces the original or is copied to its project destination only after its transparency and every subject were verified.
- The image went to no vendor but the install's own image model (`ImageOps.ts cutout`, nothing stored on the vendor's side), or to none at all (`--engine rembg`, the `RemoveBg.ts` wrapper or `rembg i` directly).

## Anti-criteria

- Never treat an output whose channels read "srgb" without "a" as done: that means NO alpha, and the transparency failed.
- Never send the image to a background-removal service: the cut is the image model's or local rembg's, and no third vendor is added for it (the intent left poof.bg for local rembg on 2026-04-27, and gained the model's own cut on 2026-12-09).
- Never use the model's redrawn cut-out where the source's pixels must stay exact (a screenshot with text, a logo, a product photo for a listing): that is `--exact`.
- Never run an in-place cut on a one-of-a-kind image without a copy of the original.
- A multi-subject image cut with the default `u2net` model and shipped without checking that every subject survived.

## Inputs

An existing image file (PNG, JPG or WebP), or several for a batch, what to keep in words (the model's cuts take a subject by name, and several subjects come back as one file each), and an output path. Typical uses: a person or product lifted off a photo, diagrams that sit on a page with its own ground colour, icons, cleaned-up screenshots.

## Safety gates

- The single-file and batch in-place modes of `RemoveBg.ts` overwrite each input immediately and unrecoverably. Copy the original first, or pass an explicit output path.
- Two arguments always mean input and output, and re-running one replaces the output from the untouched input. Batch in place needs the explicit `--batch` flag; three or more paths without it are refused (`LIFEOS/TOOLS/RemoveBg.ts` 1.6.0, 2026-10-13, which retired the old form that batch-cut both files whenever the second path already existed).

## Tool contract

### Which cut

| The image | Cut | Why |
|---|---|---|
| A person, animal, plant, glass, smoke, anything with soft or fine edges | `ImageOps.ts cutout --subject` | The model redraws the subject on a true alpha ground, so hair and soft shadows keep partial transparency. Faithful, not pixel-identical. |
| Several things out of one photo | `cutout --subject A --subject B` | One call, one transparent file per subject, each at its place on the canvas. |
| One of several look-alikes | `cutout --subject ... --marked marked-copy.png` | A red box on a copy tells the model which one; the clean image is what gets cut. |
| A screenshot, logo, diagram, or a photo whose pixels must stay its own | `cutout --subject ... --exact` | The model only draws the mask; the output's colour pixels are the source's, with a hard edge (`--feather` softens it). |
| An image that must not leave the machine, or a large batch | `cutout --engine rembg`, or `RemoveBg.ts` | Local, free, no upload. Every rembg gotcha below applies. |

```bash
OPS=~/.claude/LIFEOS/TOOLS/ImageOps.ts
bun $OPS cutout photo.jpg --subject "the woman in the red coat" --out "$ART_DIR"/woman.png
bun $OPS cutout room.jpg --subject "the armchair" --subject "the floor lamp" --subject "the monstera" --out "$ART_DIR"/objects/
bun $OPS cutout shelf.png --subject "the bottle in the red box" --marked shelf-marked.png --out "$ART_DIR"/bottle.png
bun $OPS cutout product.png --subject "the espresso machine" --centered --out "$ART_DIR"/icon.png      # centred, for a catalogue or icon
bun $OPS cutout screenshot.png --subject "the dialog window" --exact --feather 1 --out "$ART_DIR"/dialog.png
bun $OPS cutout private.jpg --engine rembg --out "$ART_DIR"/private-cut.png
```

Every flag and exit code: `LIFEOS/TOOLS/ImageOps.help.md`. A new image that should be born transparent is not a cut at all: generate it with `Generate.ts --transparent` (SKILL.md § Gotchas, transparency).

### Local tooling (rembg)

Local `rembg` (Python, ONNX-based, runs offline).

**Default binary path:** `~/.local/bin/rembg` (override with `REMBG_BIN` env var).

**Install if missing:**
```bash
pipx install rembg          # preferred
# or
uv tool install rembg       # if you use uv
```

### Remove the background locally

The LifeOS `RemoveBg.ts` wrapper calls local `rembg` with its default model and handles the `.jpg → .png` rename automatically (rembg always emits PNG):

```bash
# Single file (overwrites; renames .jpg→.png)
bun ~/.claude/LIFEOS/TOOLS/RemoveBg.ts input-image.png

# Single file with explicit output path
bun ~/.claude/LIFEOS/TOOLS/RemoveBg.ts input-image.jpg output-image.png

# Batch (overwrites each in place; needs --batch)
bun ~/.claude/LIFEOS/TOOLS/RemoveBg.ts --batch img1.png img2.png img3.png
```

`RemoveBg.ts` takes no model flag. To choose a model, call `rembg` directly; use `birefnet-general` for any image with more than one subject:

```bash
~/.local/bin/rembg i input-image.png output-image.png
~/.local/bin/rembg i -m birefnet-general input.png output.png    # higher quality, slower; keeps every subject
```

### Verify transparency

```bash
# MUST report "PNG image data, ... RGBA"
file output-image.png

# Sanity-check alpha via ImageMagick
magick identify -format "%[channels]" output-image.png
# → "srgba" (or contains "a") = alpha present
# → "srgb" without "a" = NO alpha — transparency failed
```

Then Read the PNG and check every subject is still there.

### Replace or copy to destination

```bash
# Replace original (after verification)
mv output-image.png input-image.png

# Or copy to specific destination
cp output-image.png /destination/path/transparent-image.png
```

## Gotchas

**Problem:** The model's cut-out changed a detail of the subject (a logo's letter, a face, small text)
**Solution:** That cut is a redraw. Run it again with `--exact`, which keeps the source's pixels and takes only the mask from the model.

**Problem:** A light or dark fringe around a model cut-out
**Solution:** The prompt named a background. The tool's own wording names none; when adding words, describe only the subject (`References/Models/NanoBanana3.md` § Prompting).

**Problem:** The exact cut has a hard, stair-stepped edge
**Solution:** `--feather 1` or `2`. A subject that needs real partial transparency (hair, glass) is the model's cut-out, not the exact one.

**Problem:** rembg kept two things when only one was wanted
**Solution:** rembg cuts whatever it reads as foreground and cannot be told which subject to keep. Name the subject to the model: `cutout --subject`, with `--exact` when the source's pixels must stay.

**Problem:** `rembg not found at ~/.local/bin/rembg`
**Solution:** `pipx install rembg` (or set `REMBG_BIN` env var to your installed path).

**Problem:** First run is slow (downloads ONNX model)
**Solution:** Expected. The default `u2net` model (~176MB) is fetched once into `~/.u2net/`, then cached forever. Subsequent runs are fast.

**Problem:** Output file looks identical to input
**Solution:** rembg failed to detect a clear subject. Try a model better suited to the content:
```bash
~/.local/bin/rembg i -m u2netp input.png output.png       # smaller/faster
~/.local/bin/rembg i -m isnet-general-use input.png output.png   # general-purpose, often better edges
~/.local/bin/rembg i -m birefnet-general input.png output.png    # higher quality, slower
```

**Problem:** Edges are jagged or hair/fine detail is lost
**Solution:** Use `birefnet-general` (or `birefnet-portrait` for people) — both produce noticeably better edges than the default `u2net`.

For a multi-subject image, keep a copy of the raw image and try `-m birefnet-general` so you can recover any subject the default model drops. Thin black strokes can disappear during a cut. Keep the source opaque when its background already matches the destination. See SKILL.md § Gotchas.

## Examples

All three work in a staging directory outside Downloads (SKILL.md § Output staging) with an explicit output path, so every original survives; a cut reaches Downloads only through `Deliver.ts`.

### Example 1: Remove background from a diagram, keeping the original

```bash
ART_DIR=scratchpad/art/example-diagram
bun ~/.claude/LIFEOS/TOOLS/RemoveBg.ts "$ART_DIR"/ExampleDiagram.png "$ART_DIR"/ExampleDiagram-cut.png
file "$ART_DIR"/ExampleDiagram-cut.png    # expect RGBA, then Read it
bun ~/.claude/skills/ArtDirection/Tools/Deliver.ts --artifact "$ART_DIR"/ExampleDiagram-cut.png --to ~/Downloads
```

### Example 2: Remove background and save with new name

```bash
bun ~/.claude/LIFEOS/TOOLS/RemoveBg.ts \
  "$ART_DIR"/logo-with-bg.png \
  "$ART_DIR"/logo-transparent.png
```

### Example 3: Process multiple images

```bash
mkdir -p "$ART_DIR"/cut
for f in "$ART_DIR"/diagram-*.png; do
  out="$ART_DIR/cut/$(basename "$f")"
  [ -e "$out" ] || bun ~/.claude/LIFEOS/TOOLS/RemoveBg.ts "$f" "$out"
done
```

## References

- `LIFEOS/TOOLS/ImageOps.help.md`: the cut-out command's contract.
- `References/Models/NanoBanana3.md`: what the model's cut can do, how to word it, what it costs.
- `Intents/SalesVisual.md`: uses the `--remove-bg` flag in Generate.ts (native on the default model, local rembg elsewhere).
- `Intents/Essay.md`: the `--thumbnail` flag in Generate.ts makes its transparent ground the same way.
- `Intents/Perception.md`: a mask alone, without the cut.
