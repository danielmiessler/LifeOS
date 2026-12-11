# Nano Banana Pro

Read 2026-12-08 from the vendor's model page, image-generation guide and pricing page. The tool's accepted options are defined by `LIFEOS/TOOLS/ImageModels.ts`.

## What it is

Google's premium image model, `gemini-3-pro-image` (November 2025): `--model nano-banana-pro`, registry lane `geminiImagePro`.

Google positions it for professional asset production: complex instructions, brand consistency and high-fidelity text. It is the model to name when a series is locked to style references, because it is the only one with dedicated style-reference slots, and for any consumer proven on it that has not yet been measured on the default model.

## Access and billing

- **Key:** `GOOGLE_API_KEY`, paid tier. No free tier.
- **Subscription and MCP:** as for [Nano Banana 3](NanoBanana3.md): no subscription serves it to a headless tool, and no first-party MCP generates images.
- **Price per image, list:** 1K and 2K $0.134, 4K $0.24.
- **Thinking** is always on, has no dial, and bills at $12 per million tokens; it is a few hundred tokens a request.
- **Search grounding:** the shared 5,000 free searches a month, then $14 per 1,000.
- **Input:** $2.00 per million tokens; a reference image is about $0.0011.

## Tool contract

```bash
bun Tools/Generate.ts --intent=<Intent> --model nano-banana-pro --prompt "<prompt>" \
  --size 2K --aspect-ratio 16:9 --output "$ART_DIR"/name.png
```

| Flag | Values | Default |
|---|---|---|
| `--size` | `1K`, `2K`, `4K` | `2K` |
| `--aspect-ratio` | `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9` | `16:9` |
| `--reference-image` | repeatable, 14 in total: up to 5 characters, 6 objects and 3 style references | none |
| `--grounding` | web search before drawing | off |
| `--remove-bg`, `--thumbnail` | a local rembg cut after generation | off |
| `--keep` and `--continue <id>` | keep this turn with the vendor and print its id; continue a kept turn with a new instruction | off |
| `--seed <n>` | the same seed and prompt give a closer repeat | none |

Many requests at half price go through `ImageOps.ts batch` with `--model nano-banana-pro`.

Refused on this model, each naming the model that has it: `--thinking`, `--size 8K`, `--mask`, `--svg`, `--upscale`, `--matting native`, `--video`, `--image-search`, and the ImageOps layer and perception commands.

## Capabilities

- **Style references.** Three slots for images that set the look, beside 5 characters and 6 objects. A series that must hold one style across many images is this model's job.
- **Dense, accurate text.** Strong on infographics, menus and diagrams.
- **Search grounding** on the web, for factual visuals.
- **Interleaved text and images** in one response, in the API; the tool saves the first image.
- **No native transparency, mask edit, upscale or SVG.** A transparent ground is a local cut, with that path's failure modes (§ Limits and gotchas); or generate here and cut on Nano Banana 3 by passing the result as its single reference with `--remove-bg`.

## Prompting

The vendor's guide is shared with Nano Banana 3, so [its prompting section](NanoBanana3.md#prompting) applies: describe the scene in sentences, state the purpose, say what is there instead of what is absent, quote exact text. Specific to this model:

- **Give each reference a job in the prompt:** which image is the character, which the object, which sets the style.
- **Editing a reference: change the reference, do not describe the change.** When the model keeps reproducing an object that is in the reference photo, negative text loses. Roll until one output has the corrected composition, then use that output as the reference for the rest.
- **It drifts toward thin, pastel linework on diagrams.** Ask for heavy, saturated, crisp ink and keep "light", "faint", "pastel", "thin", "sketchy" and "rough" out of the description of the wanted look.

## Limits and gotchas

- **It returns an opaque image, often JPEG.** Flattening it onto a page colour does nothing, so its baked near-white ground shows as a white box on a tinted page. Cut true alpha first.
- **The local cut can erase a second subject or thin linework,** and it zeroes the pixels it removes, so keep the raw file until the cut has been read.
- **Large flat interior surfaces come out white unless their tone is stated** in the prompt.
- **16:9 is 1376x768 at 1K and 2752x1536 at 2K.**
- **Input is capped at 65,536 tokens,** half of Nano Banana 3's.
- **Every output carries a SynthID watermark.**

## Measured here

Use the same prompts and aspect ratio across models. For an editorial header, compare composition and how closely the output follows the intended style. For a diagram, check the spelling and placement of every label and arrow. Record latency and usage at the intended resolution.

## Sources

- Model page: https://ai.google.dev/gemini-api/docs/models/gemini-3-pro-image
- Image generation guide: https://ai.google.dev/gemini-api/docs/image-generation
- Pricing: https://ai.google.dev/gemini-api/docs/pricing
