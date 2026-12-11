# ImageOps

Every Nano Banana 3 operation on an existing image, from one command. It cuts out, splits into layers, recomposes, masks, segments, measures depth and surface normals, relights, upscales, edits and batches.

    bun LIFEOS/TOOLS/ImageOps.ts <command> <input...> [flags]

ImageOps has no text-to-image command. A new image is made through an Art intent with `skills/Art/Tools/Generate.ts`. A command given a prompt and no input image (and no `--continue`) exits 2 and says so.

## How a run goes

1. The arguments are parsed. A missing input, a flag that does not apply, or a bad value exits 2.
2. Every file is checked: it must exist and be an image by its bytes (PNG, JPEG, WebP, GIF or HEIC). The name never decides the type.
3. The request is checked against the capability manifest in `ImageModels.ts`. A model that lacks the operation is refused with exit 2, and the refusal names the model that has it.
4. Checks that need pixel sizes run next: the mask-edit limits, the upscale input limits, the same-size rule for recompose, and for `edit --where` that the source has no transparent pixel.
5. Every output name is checked against the files the run loaded, under each extension it may end up with. A clash, or a symlink at an output name, exits 2.
6. Only then is the key loaded (`GOOGLE_API_KEY`, or `GEMINI_API_KEY`). `--dry-run` stops before this step.

After each network call one line gives the seconds, the thought tokens and "about $X" at list price. With `--keep` it also prints `Interaction: <id>`.

## Shared flags

| Flag | Meaning |
|---|---|
| `--model <name>` | `nano-banana` (default, Nano Banana 3), `nano-banana-pro`, `flux`. Only Nano Banana 3 has most of these operations. |
| `--size 1K\|2K\|4K\|8K` | Output tier. Default 2K; upscale defaults to 4K and takes 2K, 4K or 8K. |
| `--thinking minimal\|medium\|high` | The model's thinking level. Layers, segment, depth, normals and a several-subject cutout use high unless set; the rest use the model's default (medium). Upscale takes none. |
| `--out <file or directory>` | Required for every command that writes. Nothing is written anywhere else. A path ending in an image extension is a file; any other path is a directory. A saved file takes the extension its bytes call for. No write lands on a file the run loaded (inputs, `--marked`, `--mask`, `--normals`, `--reference`, batch images), whether it would get there by its name, by the extension the output settles on (`photo.png` in, `--out photo.jpg`), through a symlink or by a case-different name. Nothing is written through a symlink inside `--out`, and no name is written twice in one run. |
| `--seed <int>` | A fixed seed for the request, 0 to 2147483647. |
| `--keep` | Store the interaction on the vendor's side (55 days) and print its id, so `edit --continue` can use it. Off by default: every request is sent with `store: false`. A command that makes several requests stores only the one whose output is delivered: `edit --where` the edit (not the mask), `layers --parallax` the layers (not the depth), a two-step upscale the last step. Every other request is sent with `store: false`, and `--json`'s `interactionId` is the stored one. `cutout --exact` with several subjects makes one request each, so it refuses `--keep`. |
| `--dry-run` | Validate everything and print the plan: model id, size, thinking, the exact prompt, the inputs with their pixel sizes, the output paths. Exits 0 with no credential loaded, no network call and nothing written. |
| `--json` | Print one JSON object on stdout: `{ command, outputs, interactionId?, text?, usage, costUsd, ms }`. Progress lines move to stderr. With `--dry-run`, it prints the plan as JSON. |
| `--help` | Print this file. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. |
| 1 | The API, ImageMagick, rembg or the file system failed, or no key is set. |
| 2 | Usage or validation: a bad flag, a missing file, a file that is not an image, a model that lacks the operation, a mask or base the API would refuse. |
| 3 | The model answered that nothing in the image matches (its words are printed). |

## cutout

Cut one or more subjects out onto a transparent ground.

    cutout <image> --subject "<what to keep>" [--subject ...] [--marked <annotated copy>] [--centered] [--exact [--feather <px>]] [--engine native|rembg] --out <file or dir>

- **native** (default): the model's own object segmentation, `background: transparent`, PNG, in the vendor guide's wording. The object keeps its canvas position, scale, lighting and edge detail. `--centered` centres it on the canvas with even margins instead.
- **several `--subject`**: one call returns one PNG per subject, named after each subject, into the `--out` directory. Thinking is high unless set.
- **`--marked <file>`**: an annotated copy with a red box, circle or arrow on the target. The clean image goes first and the marked copy second, so the red mark cannot bleed into the cut. Takes one subject.
- **`--exact`**: the cut keeps the source's own pixels. The model returns a white-on-black mask of the subject. The mask is resized to the source's exact size and thresholded, and `--feather <px>` softens its edge with a Gaussian of that sigma. The PNG's RGB is the source's and its alpha is the mask, so no pixel is redrawn. The output is always PNG.
- **`--engine rembg`**: the local matting model, no network. No `--subject` is needed. Takes no `--model`, `--size`, `--thinking`, `--seed`, `--keep`, `--marked`, `--centered` or `--exact`.

Outputs: `--out cut.png`, or `<dir>/<input>.cutout.png`; with several subjects, `<dir>/<subject>.png` each.

    bun LIFEOS/TOOLS/ImageOps.ts cutout photo.jpg --subject "the red espresso machine" --exact --feather 1.5 --out cut/espresso.png

## layers

Split an image into full-canvas registered layers. Layer 0 is always the inpainted background, and each `--layer` is one front element on a transparent ground.

    layers <image> --layer "<description>" (2 to 5 times) [--parallax] --out <dir>

The request sends no `background` field, because `transparent` would make layer 0 transparent too. It asks for PNG, sets the aspect ratio to the supported ratio nearest the source's, and uses high thinking unless set, with a 420 s timeout. When the source is more than 2% away from every supported ratio, a warning says so.

Outputs in `--out`: `layer_0.png` ... `layer_N.png` and `layers.json` (`{ source, size, requested, returned, layers: [{ file, description, alphaCoverage }] }`). If the model returns a different number of images than asked, all of them are written, a warning says so, and `returned` records the count. The run still exits 0.

`--parallax` also runs the depth request on the source and writes `depth-map.png` and `parallax.json`. For each layer, `parallax.json` holds the median depth in metres over its pixels with alpha above 16 (layer 0 uses the whole frame) and a z order, 0 farthest, nearest last. An animation tool can then move near layers more than far ones.

    bun LIFEOS/TOOLS/ImageOps.ts layers poster.png --layer "the torii gate" --layer "the cat and lantern" --layer "the title lettering" --parallax --out layers/

## recompose

Alpha-composite layers locally with ImageMagick, bottom first. There is no network call. Every input must have the same pixel size.

    recompose <layer_0> <layer_1> ... --out <file>

Output: `--out` as given, or `<dir>/recomposed.png`.

    bun LIFEOS/TOOLS/ImageOps.ts recompose layers/layer_0_marble.png layers/layer_1.png layers/layer_2.png --out scene.png

## mask

A binary mask (white is the region) of exactly the source's pixel size. It is ready for `edit --mask` and the Art tool's `--mask`.

    mask <image> --where "<description, or a question ending in ?>" [--dilate <px>] --out <file or dir>

A question ending in `?` uses the vendor's reasoning wording: the mask marks the thing that answers it. The run prints the coverage % and the box. If the model answers that nothing matches, or the mask comes back empty, the run exits 3 with the model's words.

Output: `--out` as given, or `<dir>/<input>.mask.png`.

    bun LIFEOS/TOOLS/ImageOps.ts mask bench.jpg --where "Which tool can magnify tiny watch parts?" --dilate 4 --out masks/magnifier.png

## segment

Flat-colour segmentation decoded into one mask per segment.

    segment <image> --mode instance --target "<object>" [--target ...] --out <dir>
    segment <image> --mode semantic --classes "a,b,c" [--full-scene] --out <dir>
    segment <image> --mode points [--box "label:ymin,xmin,ymax,xmax" ...] [--point "label:y,x" ...] --out <dir>

Box and point coordinates run 0 to 1000 across the image. `--full-scene` asks semantic mode to give every pixel a class (no black background). Thinking is high unless set. The model's map is resized to the source size with nearest-neighbour before decoding, because bilinear blending would corrupt the colour ids.

Outputs in `--out`: `map.png` (the model's map), `masks/<label>.png` per segment at the source's pixel size, and `segments.json` (`{ label, color, pixels, box, file }` per segment). An abstention or an empty map exits 3.

    bun LIFEOS/TOOLS/ImageOps.ts segment shelf.png --mode instance --target "bottle" --out seg/

## depth

Monocular metric depth.

    depth <image> [--preset default|strict|concise|natural|far] [--steer none|glass-through|glass-surface|painting-flat|painting-scene] [--clip <metres>] --out <dir>

Outputs in `--out`:

- `depth-map.png`: the model's rainbow map.
- `depth-gray16.png`: 16-bit greyscale at the source's pixel size (nearest-neighbour resize), near = white. It uses inverse depth between the 1st and 99th percentile.
- `depth.json`: `minM`, `medianM`, `maxM`, `meanResidual`, `offCurveFrac`, plus the preset, steering, scale, clip and source size.

A warning fires when `offCurveFrac` is above 0.2, which means the map is not a clean depth encoding. `--clip` caps the decoded metres. The `far` preset decodes at its own scale. Thinking is high unless set.

    bun LIFEOS/TOOLS/ImageOps.ts depth window.png --steer glass-through --out depth/

## normals

Camera-space surface normals (+x right, +y up, +z toward the viewer).

    normals <image> [--preset default|structural|plain|anti-wall-drift|concise] [--steer none|mirror-surface|mirror-reflection|remove-occluder|photo-scene|photo-print] [--occluder "<word>"] --out <dir>

Outputs in `--out`: `normals.png` (the model's map, requested lossless; a warning fires if it came back lossy) and `normals.json` (`validFrac`, `unitNormFrac`, `degenerate`). A warning fires when the map is degenerate. `--occluder` names what `--steer remove-occluder` removes. Thinking is high unless set.

    bun LIFEOS/TOOLS/ImageOps.ts normals portrait.png --steer remove-occluder --occluder "glass" --out normals/

## relight

Relight the source from a direction, using the library's relight (diffuse plus a soft highlight) on its surface normals.

    relight <image> --light "x,y,z" [--ambient 0..1] [--intensity n] [--normals <normals.png>] --out <file or dir>

Without `--normals`, the normals request runs first; `--preset`, `--steer` and `--occluder` shape that request as in `normals`. With `--normals`, no model request runs and no key is loaded. The map is resized to the source size with nearest-neighbour, because blending two directions across an edge makes a third, wrong one. Output: one PNG, `--out` as given, or `<dir>/<input>.relit.png`.

    bun LIFEOS/TOOLS/ImageOps.ts relight portrait.png --light "-0.6,0.4,0.7" --ambient 0.15 --normals normals/normals.png --out portrait-lit.png

## upscale

Upscale 1 to 14 images. The request carries the images alone: the API refuses a prompt or an aspect ratio, and thinking has no effect.

    upscale <image...> [--size 2K|4K|8K] --out <file or dir>

The default is 4K. 8K needs a 2K-tier input (a long side of at least 4096 px, or more than 2048 patches of 32x32 px). A smaller input goes to 2K first and then to 8K, and the run says so. The API's input limits are checked before the key loads: each side 16 to 16,384 px, at most 8192x8192 pixels, and an aspect of at most 8:1. One file is written per input, in input order.

Output: one input with a file `--out` writes that file; otherwise `<dir>/<input>.<size>.png` each.

    bun LIFEOS/TOOLS/ImageOps.ts upscale a.png b.jpg --size 8K --out big/

## edit

Edit an existing image.

    edit <image> --prompt "<what changes and what stays>" [--mask <png> | --where "<region>" [--dilate <px>]] [--background auto|transparent|opaque] [--reference <image> ...] [--continue <id>] --out <file or dir>

- **plain**: the image (plus any `--reference` images, up to 14 in all) and the prompt.
- **`--mask <png>`**: a hard-mask edit. The image is the base and the PNG is the mask: white is editable, black is kept. Three limits are checked before any credential loads: the mask must be a PNG, it must have exactly the base's pixel size, and the base must lie between 512x512 and the 2K tier with an aspect of at most 8:1.
- **`--where "<region>"`**: the mask command's request makes the mask, dilated 6 px unless `--dilate` is set. The hard-mask edit then runs with that mask. Finally the source's own pixels are composited back everywhere outside the mask, so nothing the prompt did not name can drift. The mask is kept beside the output as `<name>.mask.png`. The composite is RGB, so `--where` refuses `--background transparent` and a source with any transparent pixel (exit 2). Edit a transparent image with `--mask <png>` (make the mask with the `mask` command) or a plain edit.
- **`--background transparent`** keeps an RGBA input's alpha through the edit. **`opaque`** places the subject on a new ground. **`auto`** lets the model choose.
- **`--continue <id>`** continues an interaction stored with `--keep`. No image argument is needed. The id has the shape `forget` takes: letters, digits, `_ - . :`, at most 200 characters.

Output: `--out` as given, or `<dir>/<input>.edit.png`.

    bun LIFEOS/TOOLS/ImageOps.ts edit room.png --prompt "make the armchair mustard velvet; keep everything else" --where "the armchair" --out room-mustard.png

## batch

The same requests at the batch price (half list), answered within 24 hours.

    batch submit <requests.jsonl> [--name <display name>]
    batch status <batches/...>
    batch fetch <batches/...> --out <dir>

Each JSONL line is `{ key, prompt?, images: [paths], size?, aspectRatio?, background?, thinking?, task? }`, where `task` is `upscale`. Image paths are read relative to the requests file. Every line needs at least one image, because batch is no back door to text-to-image. A key must be unique and a plain file name (letters, digits, dot, dash, underscore). Each line is checked against the manifest before anything is sent.

- An upscale line follows the `upscale` command's rules: size 2K, 4K or 8K (4K when absent), and no prompt, aspect ratio, background or thinking. A batch line is one request, so an 8K line needs a 2K-tier input (a long side of at least 4096 px, or more than 2048 patches of 32x32); a smaller one is refused, and the `upscale` command runs both passes.
- `svg_layering` is refused in a batch, because `fetch` saves images and an SVG is not one. Run it with `skills/Art/Tools/Generate.ts --svg`.

`submit` prints the batch name and the estimated cost at the batch price (thought tokens bill on top). It also warns that submitting the same file again bills again, because the API is not idempotent. `status` prints the job state. `fetch` writes `<key>.png` per result (or the extension its bytes call for; `<key>_<n>` when a result has several images) and `results.json` into `--out`. A name already used in the fetch, ignoring case, gets `-2`, `-3` and on, so no result overwrites another. The state is read by its ending, so the live API's `BATCH_STATE_SUCCEEDED` and the guide's `JOB_STATE_SUCCEEDED` both count as done. Fetching an unfinished or failed batch exits 1.

    bun LIFEOS/TOOLS/ImageOps.ts batch submit edits.jsonl --name "header recolours"

## forget

Delete a stored interaction from the vendor's side.

    forget <interaction id>

    bun LIFEOS/TOOLS/ImageOps.ts forget v1_ChdhbGlhcw

## Environment

- `MAGICK_BIN`: the ImageMagick binary (default `magick`). It is called with argument arrays only. Raw pixels pass on stdin and stdout, and 16-bit greyscale is written with `-endian MSB`.
- `REMBG_BIN`: the rembg binary for `--engine rembg` (default `~/.local/bin/rembg`). It is stopped after 600 s; its first run downloads its model.
- `GOOGLE_API_KEY` or `GEMINI_API_KEY`: loaded from the secrets file only after validation.
