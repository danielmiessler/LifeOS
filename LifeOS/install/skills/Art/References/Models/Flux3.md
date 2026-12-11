# Flux 3 Image

Read 2026-12-08 from the Replicate model page and schema and from Black Forest Labs' prompting guide, and proven the same day through `Tools/Generate.ts`. What the tool accepts is held in code by `LIFEOS/TOOLS/ImageModels.ts`.

## What it is

Black Forest Labs' text-to-image and image-editing model, run on Replicate as `black-forest-labs/flux-3-image`: `--model flux`, registry lane `fluxImage`. It is the alternate look: a different aesthetic register from the Nano Banana models, and often crisper technical linework. Name it when a request asks for stylistic variety or when a diagram keeps coming back bleached.

## Access and billing

- **Key:** `REPLICATE_API_TOKEN`, a prepaid Replicate balance. With no credit every call is refused, so a refusal here is checked against the balance first.
- **Subscription and MCP:** none. Replicate is pay-per-run, and the tool calls its API directly.
- **Price:** billed per output image by resolution on Replicate; the model page lists the current rates.

## Tool contract

```bash
bun Tools/Generate.ts --intent=<Intent> --model flux --prompt "<prompt>" \
  --size 16:9 --output "$ART_DIR"/name.png
```

| Flag | Values | Default |
|---|---|---|
| `--size` | the aspect ratio: `1:1`, `16:9`, `3:2`, `2:3`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `21:9` | `16:9` |
| `--grounding` | the model researches the prompt on the web first | off |
| `--remove-bg`, `--thumbnail` | a local rembg cut after generation | off |

`--aspect-ratio` is refused: this model takes the ratio as `--size`, and a resolution tier such as `2K` fails validation. The tool sends PNG output and turns the model's own default grounding off unless `--grounding` is given.

The model takes more than the tool passes today: a `resolution` (`768sq`, `1k`, `1.5k`, `2k`, `4k`; the tool leaves the default `1k`), up to 10 reference images, and five more ratios (`2:1`, `7:5`, `5:7`, `1:2`, `9:21`).

## Capabilities

- **Text to image** from a sentence or a long caption; a short prompt is expanded by the model before it draws.
- **Legible text** when the words are quoted.
- **Grounding** on web and image search, on by default at the vendor and off by default here so a run is self-contained and fast.
- **Layout by bounding boxes** written at the end of the prompt string, for placing each element.
- **Editing with up to 10 references,** referred to by position ("image 1"); not passed by the tool today.
- **No native transparency, mask edit, upscale or SVG,** and the manifest marks every `LIFEOS/TOOLS/ImageOps.ts` model operation (layers, perception maps, multi-turn edits, batch) unavailable on this model.

## Prompting

- **Write a description of the finished image, in this order:** image type and medium, subject, setting, light, framing and detail. Put first whatever matters most.
- **Structure matters more than length.** Start with a sentence and add only the details you want to control: positions, light, text.
- **Leave out quality tags** ("masterpiece", "professional"). Name what can be pointed to in the frame.
- **There is no negative prompt.** Describe the intended scene: "an empty promenade", never "no crowds".
- **For a photographic look, name the camera, lens or film stock** and what it does to the image (grain, colour cast, flash).
- **Quote the text to render** and say where it sits.
- **Make the prompt agree with the ratio:** in a wide frame, give the model something to put across the width.

## Limits and gotchas

- **The tool's output is the model's `1k` size,** 1360x768 at 16:9, smaller than Nano Banana's 2K default. A page-width image from this model is checked against the destination's width.
- **No seed, guidance or negative-prompt field exists.** The prompt carries everything.
- **A different resolution is a new generation,** so the composition can change between a draft and a larger render.
- **`4k` can take several minutes** at the vendor.
- **A transparent ground is a local cut,** with the failure modes listed under [Nano Banana Pro](NanoBananaPro.md#limits-and-gotchas).
- **The model may return its image inside a list;** the tool unwraps it and refuses to save anything under 1 KB.

## Measured here

Use `--size 16:9` to request a widescreen image. To compare Flux and the Nano Banana models, give them the same prompts and judge their outputs against the same rubric.

## Sources

- Replicate model page and schema: https://replicate.com/black-forest-labs/flux-3-image
- Prompting guide: https://docs.bfl.ai/guides/prompting_summary
- Technical parameters: https://docs.bfl.ml/guides/prompting_unified_technical.md
- Documentation index for agents: https://docs.bfl.ml/llms.txt
