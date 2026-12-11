# Models, sizes and reference images

The index of the image models this skill uses. Each model has its own reference under `References/Models/`, written to one shape (what it is, access and billing, tool contract, capabilities, prompting, limits and gotchas, measured here, sources); read the model's reference before writing a prompt for it. What a model accepts is held in code by `LIFEOS/TOOLS/ImageModels.ts`, which `Generate.ts` validates every run against.

## Models and sizes

The default model is the one `PREFERENCES.md` pins (SKILL.md § Data & Config); without one it is nano-banana (Nano Banana 3). Each model accepts a different `--size` format, and the wrong one fails validation; the Google models use `--size` for resolution and a separate `--aspect-ratio` flag, so don't pass aspect ratio values to `--size` there:

| Model | Reference | `--size` format | Valid values | Default |
|-------|-----------|----------------|--------------|---------|
| `nano-banana` | [Models/NanoBanana3.md](Models/NanoBanana3.md) | Resolution tier | `1K`, `2K`, `4K`, `8K` (and `--aspect-ratio` separately, default `16:9`) | `2K` |
| `nano-banana-pro` | [Models/NanoBananaPro.md](Models/NanoBananaPro.md) | Resolution tier | `1K`, `2K`, `4K` (and `--aspect-ratio` separately, default `16:9`) | `2K` |
| `flux` | [Models/Flux3.md](Models/Flux3.md) | Aspect ratio | `1:1`, `16:9`, `3:2`, `2:3`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `21:9` | `16:9` |

| Job | Model | Why |
|-----|-------|-----|
| Everything by default: editorial illustration, blog headers, diagrams, stat cards, frameworks, taxonomies, timelines, aphorism cards | `nano-banana` | Scored level with or above Pro on this skill's own prompts, makes its own transparent ground, and costs less. |
| A label-dense image | `nano-banana --thinking high`, or `--svg` | High thinking keeps many labels right; SVG keeps every label editable text. |
| A fast draft | `nano-banana --size 1K --thinking minimal` | Seconds a roll; `--upscale` the winner. |
| Changing one region of an existing image | `ImageOps.ts edit --where "<region>"` (or `--mask`; in a generation run, `nano-banana --mask`) | The mask comes from the description, and the source's pixels are put back outside it. |
| Cutting a subject out of an existing image | `ImageOps.ts cutout --subject` (`--exact` for the source's own pixels) | `Intents/RemoveBackground.md` § Which cut. |
| Splitting an image into parts, or giving a still a camera move | `ImageOps.ts layers` (`--parallax` for a depth per layer) | One request, registered layers. |
| A mask, a depth map, surface normals, a relit copy | `ImageOps.ts mask`, `segment`, `depth`, `normals`, `relight` | `Intents/Perception.md`. |
| A thumbnail or poster from footage | `nano-banana --video <YouTube URL or file>` | The model reads the video as context. |
| Iterating on one image | `--keep`, then `--continue <id>` | The vendor's recommended way to refine; nothing is re-uploaded. |
| Many images, no hurry | `ImageOps.ts batch` | Half price, minutes to a day. |
| A series locked to style references, or a consumer proven on Pro and not yet measured on the default | `nano-banana-pro` | The only model with dedicated style-reference slots. |
| Stylistic variety, or crisper technical linework when a diagram stays bleached | `flux` | Different aesthetic register. |
| Google is down, or its key is | `flux` | The one image model outside Google. |

An intent that pins a model (Essay uses only `nano-banana`) overrides this table.

## Reference images

Repeat `--reference-image` for character or style consistency:

```bash
bun run ${LIFEOS_SKILL_DIR}/Tools/Generate.ts \
  --intent=<IntentName> \
  --model nano-banana \
  --prompt "Person from references at a party..." \
  --reference-image face1.jpg \
  --reference-image face2.jpg \
  --reference-image face3.jpg \
  --size 2K \
  --aspect-ratio 16:9 \
  --output "$ART_DIR"/character-scene.png
```

Limits, 14 reference images in total on either Google model: nano-banana takes up to 4 characters and 10 objects and has no style-reference slot; nano-banana-pro takes up to 5 human reference images, up to 6 object reference images and 3 style references. `flux` takes none through this tool.

- **Edit reference content directly.** A reference can preserve unwanted objects despite negative prompt wording. With nano-banana, use `--reference-image base.png --mask mask.png`. Match the mask dimensions to the base image and set the edited area to white and the rest to black. With nano-banana-pro, use a corrected output as the reference for further variations.

## Essay flags by request

Moved out of `Intents/Essay.md` § Step 6: Generation. How an Essay request's words map to `Generate.ts` flags:

| User Says | Flag | Effect |
|-----------|------|--------|
| "thumbnail", "small" | `--size 1K` | Quick previews |
| (default), "standard" | `--size 2K` | Standard blog headers |
| "high res", "large", "print" | `--size 4K` | Maximum resolution |
| (default), "wide", "landscape", "banner" | `--aspect-ratio 16:9` | Default: fills the full post width |
| "square" | `--aspect-ratio 1:1` | Only on explicit request; fails the page-width gate unless the art is wide after trim |
| "portrait", "vertical" | `--aspect-ratio 9:16` | Vertical content |
| "ultrawide" | `--aspect-ratio 21:9` | Cinematic banners |
| "blog header" (default) | `--thumbnail` | Creates transparent + thumb versions; on nano-banana the transparent one is the model's own RGBA image |
| "transparent only" | `--remove-bg` | A transparent ground: native on nano-banana, a local cut elsewhere |
| "with reference", "style like" | `--reference-image <path>` | Uses reference for style guidance |
| "variations", "options" | `--creative-variations 3` | Generates multiple versions |
