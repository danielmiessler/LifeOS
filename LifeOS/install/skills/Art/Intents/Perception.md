# Perception

**Contents:** Ideal State · Anti-criteria · Inputs · Tool contract · Gotchas · Examples · References

Reads an existing image into data other tools can use: masks of named things, a depth map in metres, surface normals, a relit copy, and per-layer depth for parallax, through `LIFEOS/TOOLS/ImageOps.ts`.

## Ideal State

- A mask is a binary PNG of exactly the source's pixel size whose white region covers the named thing and nothing else, confirmed by viewing it over the source; its coverage and box are reported.
- A segmentation run leaves one mask file and one `segments.json` row per thing found, each with its pixel count and box, and the count matches what a look at the image shows.
- A depth run leaves the model's map, a 16-bit greyscale depth image at the source's size (near is white), and `depth.json` with the nearest, median and farthest distance in metres and the share of pixels that did not decode cleanly; the ordering of near and far things matches the scene.
- A normals run leaves the lossless map and its diagnostics, and a map the decoder calls degenerate is reported as failed, never used.
- A parallax pack (`layers --parallax`) gives every layer a depth in metres and a z order an animation can read without looking at the image.
- When the model answers that the named thing is not in the image, that answer is the result: the run says so and writes no empty mask.

## Anti-criteria

- Never read a distance off a depth map as a measurement: it is one model's estimate from one picture, good for ordering and motion, never for a dimension anyone will build to.
- Never hand on a map that was saved or resized as JPEG, or resized with smoothing: colour ids, depth and normals are corrupted by both.
- Never use a mask, depth map or normals map that was not viewed against its source this turn.

## Inputs

An existing image, and what to find: a thing by name or description, a question ("which mug is chipped?"), a list of classes, or boxes and points in 0 to 1000 coordinates. For depth and normals, optionally how to treat glass, mirrors, paintings and photographs of photographs.

## Tool contract

Every flag, output file and exit code: `LIFEOS/TOOLS/ImageOps.help.md`. The prompts and decoders are the vendor's own, ported in `LIFEOS/TOOLS/lib/ImagePerception.ts`.

```bash
OPS=~/.claude/LIFEOS/TOOLS/ImageOps.ts
# One mask from a description or a question (exit 3 when nothing matches)
bun $OPS mask photo.jpg --where "the person on the left" --out "$ART_DIR"/left.mask.png
bun $OPS mask shelf.jpg --where "which bottle is nearly empty?" --dilate 4 --out "$ART_DIR"/bottle.mask.png
# Every instance of a thing, each as its own mask
bun $OPS segment crowd.jpg --mode instance --target "person" --out "$ART_DIR"/people/
# Classes painted by a legend
bun $OPS segment street.jpg --mode semantic --classes "road,sidewalk,building,sky,vehicle" --full-scene --out "$ART_DIR"/street/
# The thing at a point or in a box (0-1000 coordinates, y first)
bun $OPS segment desk.jpg --mode points --point "mug:620,410" --box "laptop:300,120,780,640" --out "$ART_DIR"/desk/
# Depth in metres; glass read through, or as a surface
bun $OPS depth room.jpg --steer glass-through --out "$ART_DIR"/depth/
bun $OPS depth valley.jpg --preset far --out "$ART_DIR"/depth-far/
# Surface normals, and a relit copy from a light direction (x right, y up, z toward the viewer)
bun $OPS normals portrait.jpg --out "$ART_DIR"/normals/
bun $OPS relight portrait.jpg --light "-0.6,0.4,0.7" --ambient 0.25 --out "$ART_DIR"/portrait-relit.png
# Layers with a depth per layer, for a 2.5D camera move
bun $OPS layers painting.png --layer "the figure" --layer "the tree" --parallax --out "$ART_DIR"/shot-07/
```

### Intent-to-Flag Mapping

| The request says | Command and flags |
|---|---|
| "mask the X", "select the X", a region for a later edit | `mask --where` |
| "find every X", "count the X", "one mask each" | `segment --mode instance --target` |
| "label the scene", named classes | `segment --mode semantic --classes` |
| "this one here", a click or a box | `segment --mode points --point / --box` |
| "depth map", "how far", "what is in front" | `depth` (`--preset far` outdoors and aerial, `--steer` for glass and paintings) |
| "normal map", "surface direction" | `normals` |
| "light it from the left", "match the light" | `relight --light` |
| "parallax", "2.5D", "camera move on a still" | `layers --parallax` |

## Gotchas

- **There is no perception mode in the API.** These are ordinary image requests with the vendor's exact prompt wording and lossless PNG output; the wording is what makes the map decodable, so the tool builds the prompt and a hand-written one is a regression.
- **Depth is encoded along a colour curve, not by hue.** Only the ported decoder turns it into metres. `depth.json` reports how much of the map sat off the curve; above a fifth, the map is a drawing of a depth map and the run is repeated at `--thinking high` or another preset.
- **The model's map is at its own resolution.** The tool resizes it to the source's pixel size with nearest-neighbour before decoding, so masks line up with the source to the pixel.
- **Crowded scenes want `--thinking high`,** which the perception commands use unless told otherwise; it is slower and costs more thought tokens than the image.
- **A question finds the answer's object, not the answer.** "Which mug is chipped?" returns the mask of that mug.

## Examples

- "Mask the sky so I can replace it" → `mask --where "the sky"`; the mask is viewed over the photo, then passed to `edit --mask`.
- "How many monitors are on this desk?" → `segment --mode instance --target "monitor"`; the answer is the row count in `segments.json`, checked against the image.
- "Give this painted shot a slow push-in" → `layers --parallax`; the animation reads `parallax.json` and moves near layers more than far ones.

## References

- `LIFEOS/TOOLS/ImageOps.help.md`: the tool's contract.
- `LIFEOS/TOOLS/lib/ImagePerception.ts`: prompts and decoders, with their source.
- `References/Models/NanoBanana3.md` § Capabilities: what each map is and what it costs.
- `Intents/EditImage.md`: using a mask in an edit, and splitting layers.
