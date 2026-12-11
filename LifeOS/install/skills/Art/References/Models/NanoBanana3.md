# Nano Banana 3

Read 2026-12-08 and again in full on 2026-12-09 from the vendor's model page, image-generation guide, perception cookbook, Batch, Files and plans pages, and proven through `Tools/Generate.ts` and `LIFEOS/TOOLS/ImageOps.ts`. What the tool accepts is held in code by `LIFEOS/TOOLS/ImageModels.ts`; when the two disagree, the manifest is right and this file is stale.

**Contents:** What it is · Access and billing · Tool contract · Capabilities · Prompting · Limits and gotchas · Measured here · Sources

## What it is

Google's current image generation and editing model, `gemini-nano-banana-3`, released December 2026. It continues the high-efficiency line (Nano Banana 2, then 2.1, then 3) and is the default image model here: `--model nano-banana`, registry lane `geminiImage`.

It is the first Nano Banana that returns a real RGBA image, edits inside a hard mask, upscales, writes a layered SVG, splits an image into layers, cuts named objects out, and draws segmentation, depth and surface-normal maps that decode to data. Two tools reach it: `Tools/Generate.ts` makes new images through an intent, and `LIFEOS/TOOLS/ImageOps.ts` runs every operation on an image that already exists (§ Tool contract). Use it for every image unless the work needs what only another model has: three dedicated style-reference slots ([Nano Banana Pro](NanoBananaPro.md)) or a different look ([Flux 3 Image](Flux3.md)).

Replicate also hosts this model, and the tools deliberately do not use that copy: it calls Google behind the scenes, so it fails whenever Google does. [Flux 3 Image](Flux3.md) is the fallback when Google is down (2026-12-08).

## Access and billing

- **Key:** `GOOGLE_API_KEY`, paid tier. The model has no free tier.
- **Subscription credits:** Google AI Pro and Ultra plans include monthly API credits ($10 on Pro, $40 or $100 on Ultra) that are claimed once in AI Studio and then pay for calls made with a paid key, this model's included. Each month's grant lasts 12 months. On a prepaid billing account the credits pause when the paid balance reaches $0 (vendor plans page, read 2026-12-09).
- **Subscription, direct:** no plan serves the model to a headless tool without the key. The Antigravity plan's model list (`agy models`) holds no image model and its CLI agent has no image tool. The agent does name an `image-generator` subagent, and two headless runs that asked it for an image returned before any file was written, so it is not a path a tool can call today. Consumer Gemini plans include the model inside the Gemini app only.
- **MCP:** Google ships no MCP server that generates images. It ships a documentation MCP (search and read the docs), a beta `gemini-api` CLI, and agent skills. The tool here calls the same Interactions API those wrap, so none of them is installed.
- **Price per image, list:** 1K $0.0336, 2K $0.0504, 4K $0.113, 8K $0.3402. The Batch API is half that, input and thinking included, for an answer within 24 hours (`ImageOps.ts batch`).
- **An upscale** bills each input image as 1,120 input tokens and the output at the tier it actually reached, so a 512 px image sent to 4K comes back at 2K and bills as 2K.
- **Thinking is billed on top** at the text rate, $7.50 per million tokens, and it is the larger half of the bill at `high` (§ Measured here).
- **Search grounding:** 5,000 searches a month free across Gemini 3 and newer models, then $14 per 1,000.
- **Input:** $1.50 per million tokens for text, reference images and video.
- **What the vendor keeps:** an interaction is stored on the vendor's side for 55 days by default so a later turn can continue it. The client here sends `store: false` on every request unless `--keep` asks for a chain, and `ImageOps.ts forget <id>` deletes a kept one. An uploaded video is deleted when its request ends (the vendor would delete it after 48 hours).

## Tool contract

```bash
bun Tools/Generate.ts --intent=<Intent> --prompt "<prompt>" \
  --size 2K --aspect-ratio 16:9 --output "$ART_DIR"/name.png
```

| Flag | Values | Default |
|---|---|---|
| `--model` | `nano-banana` | this model |
| `--size` | `1K`, `2K`, `4K`, `8K` | `2K` |
| `--aspect-ratio` | `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`, `1:4`, `4:1`, `1:8`, `8:1` | `16:9` |
| `--thinking` | `minimal`, `medium`, `high` | `medium` |
| `--reference-image` | repeatable, 14 in total: up to 4 characters and 10 objects | none |
| `--remove-bg`, `--thumbnail`, `--transparent` | the model returns its own RGBA image | off |
| `--matting rembg` | forces the local cut instead of native transparency | `native` |
| `--mask <png>` | hard mask edit; the single `--reference-image` is the base image | none |
| `--svg` | layered SVG beside a PNG preview | off |
| `--grounding` | web and image search before drawing | off |
| `--upscale <image> [--size 2K\|4K\|8K]` | finishing mode: enlarge an existing image | `4K` |
| `--video <YouTube URL or file>` | a video as context for the image (a thumbnail or poster from the footage); up to 10; `--video-start` and `--video-end` clip it | none |
| `--keep` and `--continue <id>` | keep this turn with the vendor and print its id; continue a kept turn with a new instruction | off |
| `--image-search` | image search inside grounding, for a real thing the model should look at first | off |
| `--seed <n>` | the same seed and prompt give a closer repeat | none |

A flag another model lacks is refused on that model before any credential loads, and the refusal names the model that has it.

Operations on an image that already exists run through `LIFEOS/TOOLS/ImageOps.ts` (contract: `LIFEOS/TOOLS/ImageOps.help.md`). It has no text-to-image command, so art still goes through an intent.

| Command | What it returns |
|---|---|
| `ImageOps.ts cutout <image> --subject "..."` | the named subject on a transparent ground; several `--subject` give one file each; `--marked` picks one of several look-alikes; `--exact` keeps the source's own pixels; `--engine rembg` cuts locally |
| `ImageOps.ts layers <image> --layer "..."` | `layer_0.png` (the inpainted background) and one registered transparent layer per named element; `--parallax` adds a depth per layer |
| `ImageOps.ts recompose <layers...>` | the layers put back together, locally |
| `ImageOps.ts mask <image> --where "..."` | a binary mask of the described region at the source's exact size |
| `ImageOps.ts segment <image> --mode instance\|semantic\|points` | a flat-colour map, one mask per thing found, and `segments.json` |
| `ImageOps.ts depth <image>` | the depth map, a 16-bit greyscale depth image and `depth.json` in metres |
| `ImageOps.ts normals <image>` | the surface-normal map and its diagnostics |
| `ImageOps.ts relight <image> --light "x,y,z"` | the image relit from a direction, from its normals |
| `ImageOps.ts upscale <images...>` | 1 to 14 images enlarged to 2K, 4K or 8K |
| `ImageOps.ts edit <image> --prompt "..."` | an edit: whole-image, inside `--mask`, inside a region found by `--where`, alpha-preserving, or continuing a kept turn |
| `ImageOps.ts batch submit\|status\|fetch` | many requests at half price |
| `ImageOps.ts forget <id>` | a kept interaction deleted from the vendor's side |

## Capabilities

- **Native transparency.** A transparent request returns a true RGBA PNG with partial alpha on soft edges (light beams, smoke, glass, hair, a ground shadow). Nothing is cut afterwards, so the matting failures cannot occur: no white box, no erased second subject, no stripped thin linework. It is how `--thumbnail` and `--remove-bg` work on this model.
- **Background removal of an existing image.** Pass the image as the single reference with `--remove-bg` and say what to keep. The cut is redrawn, so it is faithful and not pixel-identical; measured on a Pro-made header it kept every element in place.
- **Hard mask edit.** White pixels of a binary PNG mask are editable and black pixels are preserved. This is the answer when a reference keeps reproducing an object the prompt forbids: mask the region and edit only it.
- **Upscale.** Enlarges 1 to 14 images to 2K, 4K or 8K with composition and aspect ratio kept. Draft at 1K and `minimal`, pick the winner, upscale it.
- **Layered SVG.** Returns one self-contained SVG with live `<text>` elements and grouped layers, plus a flattened preview. Every label stays editable text, so a wrong word is a one-line fix in the file and never a re-roll.
- **Thinking level.** `minimal` for drafts, `medium` for most work, `high` for dense layouts, many labels, multi-object cut-outs and layer splits.
- **Search grounding.** Web and image search before drawing, for real places, current facts and named products. It will not use web photos of real people.
- **Reference images.** Up to 14: 4 characters for resemblance and 10 objects at high fidelity. There is no dedicated style-reference slot.
- **Alpha-preserving edits.** An RGBA input keeps its alpha through a recolour, relight or restyle when the request says `--background transparent`, and lands on a new ground with `opaque`.
- **Named object cut-outs.** One subject, or several in one call (one transparent file each), kept at their place on the canvas or centred. In a crowded scene a red box drawn on a copy of the image says which one; the clean image is what gets cut, so no red bleeds into the edge.
- **Layer decomposition.** One request splits an image into 3 to 6 full-canvas layers: layer 0 is the background repainted behind everything, and each further layer is one named element on a transparent ground at its original position and scale. Stack them to rebuild the scene, move them for parallax, or edit one without touching the rest.
- **Dense perception.** The model draws a pixel-aligned map that decodes to data: instance segmentation (every corn kernel its own colour), semantic segmentation by a legend, a mask for a described thing or for the answer to a question, the thing at a point or in a box, depth in metres, and camera-space surface normals. Words steer the hard cases: glass read through or as a surface, a painting as flat or as the scene in it, a mirror as a surface or as what it reflects. The prompts and decoders are the vendor's own, ported in `LIFEOS/TOOLS/lib/ImagePerception.ts`.
- **Multi-turn editing.** A kept turn is continued by id with a new instruction and no re-upload; an upscale can take the previous turn's images the same way. The vendor recommends it as the way to iterate.
- **Video as context.** A public YouTube URL or an uploaded file (up to 10 per request) is read at one frame a second, or inside a clip window, and the image is made from it: a thumbnail, a poster, a summary graphic.
- **Image search grounding.** The model looks at web images of a real thing before drawing it. A public product that uses it must show the search suggestions the API returns; an internal tool has no such surface.
- **Seed.** A fixed seed with the same prompt and inputs gives a closer repeat.
- **Batch.** Any of the above as a job at half price, answered within 24 hours and usually in minutes.
- **Not in this model:** audio input, code execution, function calling, structured output, context caching, maps grounding, flex and priority tiers. Interleaved text-and-image stories are a Nano Banana Pro strength.

## Prompting

- **Describe the scene, do not list keywords.** State the purpose of the image, then the subject, setting, light and framing in sentences. Context changes the result: "a logo for a minimalist skincare brand" beats "a logo".
- **Be specific where it matters.** Name the material, the pose, the lens, the line quality. Use photographic terms for composition (wide-angle, macro, low-angle).
- **Say what is there, never what is absent.** "An empty, deserted street" works; "no cars" often draws cars. The same holds for anything a prompt wants gone.
- **Text:** put the exact words in quotes, describe the typeface in words, and settle the wording before asking for the image. Raise `--thinking` to `high` when there are many labels, or use `--svg`.
- **Transparent requests carry no background words.** With a transparent ground asked for, "white background", "black background", "solid background", "checkerboard" and any "Background:" line leave fringes or painted squares. Describe only the subject, or write "isolated on a transparent background". The tool warns when it sees one. Surfaces inside the subject still need their tone stated, because they are opaque pixels.
- **Partial alpha is described:** "a crystal goblet, semi-transparent in the alpha channel".
- **Mask edits name the region and what stays:** "Inside the masked area, replace the label with \"Ship\" in the same typeface, weight and size."
- **Cut-outs say where the object lands:** "keep the object at its original canvas position and scale" for re-compositing, or a centred standalone cut-out for an icon.
- **Complex scenes go step by step:** background first, then the foreground element, then the detail on it.
- **Iterate by saying what changes and what stays** ("keep everything the same, but make the light warmer") instead of rewriting the prompt.
- **Region edits in words:** "Using the provided image, change only the [element] to [new element]. Keep everything else in the image exactly the same, preserving the original style, lighting, and composition." When "exactly the same" has to be true to the pixel, that is `ImageOps.ts edit --where`.
- **Layer splits name every layer.** "Split into layers" gives soft boundaries; "(1) the clean, fully inpainted background with everything else removed, (2) the torii gate ..., (3) the title lettering ..." gives clean ones. Say "at its exact original position and size" and "do not re-center, enlarge, or crop any layer". The tool writes this wording; `--layer` supplies the names.
- **Combining images:** "Take the [element from image 1] and place it on the [element from image 2]. Ensure the features of [what must not change] remain completely unchanged." Describe a face or logo that must survive in detail.
- **A character from several angles:** ask for one angle at a time and pass the earlier outputs back as references.
- **Vendor templates worth keeping:** photo: "A photorealistic [shot type] of [subject] in [setting]. [Light]. Shot from a [angle] with a [lens]." Product: "A high-resolution, studio-lit product photograph of [product] on [surface]. The lighting is a [setup] to [purpose]. The camera angle is [angle] to showcase [feature]." Negative space: "A minimalist composition featuring a single [subject] positioned in the [corner] of the frame. The background is a vast, empty [colour] canvas." Sketch to finish: "Turn this rough [medium] sketch of a [subject] into a [style] photo. Keep the [features] from the sketch but add [details]."
- **Perception prompts are not hand-written.** The exact colour legend in the vendor's wording is what makes a depth or normal map decodable; the tool builds it.

## Limits and gotchas

- **`high` thinking is slow and costs more than the image** (§ Measured here). Ask for it when the layout is dense, not by habit.
- **4K and 8K at `high`, upscales and SVG can take minutes.** The client waits 420 s.
- **8K upscaling needs an input of at least 2K.** A 1K image goes to 2K first.
- **An upscale takes images alone.** A prompt or an aspect ratio in the same request is refused by the API; the tool sends neither.
- **A mask must be a PNG of exactly the base image's pixel size,** and the base must be between 512 px square and the 2K tier.
- **SVG runs alone:** no grounding, no transparency, no multi-turn in the same request.
- **Output pixel sizes differ from Pro's.** 16:9 is 1344x756 at 1K and 2720x1530 at 2K, against Pro's 1376x768 and 2752x1536. Anything tuned to Pro's pixel grid is re-measured before it is trusted here.
- **An arrow typed as `->` in a label may be drawn as an arrow glyph.** Quote it and say "typed exactly" when the characters matter.
- **Empty areas can hold alpha of 1 to 5.** Treat alpha below 16 as empty when measuring a bounding box, and read the alpha minimum and maximum instead of trusting the PNG's colour mode.
- **Temperature and top-p do nothing to the image.** Thinking level is the quality dial. `max_output_tokens` must not be sent at all: it does not cap the image and can break the request.
- **Without a MIME type the model answers in JPEG** unless transparency is in play. Every map (segmentation, depth, normals) and every layer must be asked for as PNG, because JPEG smears the colours the decoders read. The tools ask for PNG.
- **A layer leaves its shadow behind unless the layer's description asks for it.** "The ceramic mug with its soft contact shadow" keeps the shadow with the mug; "the mug" puts the object back on the table shadowless.
- **A layer split must not ask for a transparent background,** or layer 0 comes back transparent too. The tool leaves the field unset.
- **The model does not always return the number of images asked for** in a layer split or a multi-object cut. The tools write what came back and say so.
- **Depth is an estimate from one picture.** It orders near and far well and gives plausible metres; it is not a measurement.
- **A cut-out or edit of an existing image is a redraw.** It is faithful, not identical, and carries the watermark. `ImageOps.ts cutout --exact` and `edit --where` keep the source's own pixels wherever the request did not ask for change.
- **A mask edit wants the base's pixels as a camera sees them.** A phone JPEG with an orientation tag is rotated first; the tool does that before it measures the mask.
- **Only public YouTube videos** can be passed by URL. A private recording is uploaded as a file.
- **A batch is not idempotent.** Submitting the same file twice bills twice. The API names its states `BATCH_STATE_*` where the guide says `JOB_STATE_*`; the client reads either.
- **Grounding bills per search query,** and one request can run several.
- **Languages the vendor recommends for text in images:** English, Arabic (Egypt), German, Spanish (Mexico), French, Hindi, Indonesian, Italian, Japanese, Korean, Portuguese (Brazil), Russian, Ukrainian, Vietnamese, Chinese.
- **Every output carries a SynthID watermark.**

## Measured here

Measured 2026-12-08 through the real tool and the Art eval round. One editorial header prompt and one 14-label diagram prompt, so these are a first reading and not a benchmark.

| At 2K, 16:9 | Time | Thought tokens | About, per image |
|---|---|---|---|
| `minimal` (at 1K) | 8 s | 630 | $0.04 |
| `medium` | 32 s | 2,200 | $0.07 |
| `high` | 59 s | 7,000 | $0.10 |
| Nano Banana Pro, for comparison | 21 s | 260 | $0.14 |

- Editorial header, same prompt: critique median 8.4 against Pro's 8.1, both at ladder rung 3. Pro's roll sat closer to a loose gestural sketch; this model's was more finished and detailed.
- Diagram: all 14 labels spelled as given on both models.
- Native transparency: alpha from 0 to 1, clean on a light ground and on a dark one, thin linework intact.
- Mask edit: one label changed, the unmasked region unchanged to an RMSE of 0.0016.
- Layered SVG: 17 live text elements, 7.5 KB.
- Upscale: a 1344x756 draft to 5376x3024 in 23 s.

Approximate figures through `ImageOps.ts` and the generation flags, on one synthetic test photo: a first reading, not a benchmark.

| Operation (2K output unless said) | Time | About |
|---|---|---|
| Cut-out of one named subject | 15 s | $0.06 |
| Cut-outs of two subjects, one call | 25 s | $0.11 |
| Cut-out picked by a red box on a copy | 16 s | $0.06 |
| Exact cut (mask from the model, source pixels kept) | 12 s | $0.05 |
| Mask of a described region | 11 s | $0.05 |
| Split into 3 layers, thinking high | 46 s | $0.18 |
| Depth map, thinking high | 56 s | $0.12 |
| Surface normals, thinking high | 78 s | $0.15 |
| Segmentation: instance, points, semantic (4 classes) | 38 s, 40 s, 99 s | $0.09, $0.07, $0.13 |
| Region edit by description (mask, then masked edit) | 30 s | $0.11 |
| Edit kept and continued, at 1K | 10 to 12 s a turn | $0.04 a turn |
| Upscale 1K to 2K | 14 s | $0.05 |
| Thumbnail from a 60 s YouTube clip, at 1K | 15 s | $0.04 |

- Exact cut: none of the fully opaque pixels differed from the source.
- Region edit: no pixel outside the mask changed; the object inside it took the requested colour.
- Depth: a plausible metric range for a tabletop shot, with almost no pixel off the colour curve. Per-layer medians put the nearest object nearest and the room farthest.
- Normals: 99.98% of pixels decoded to a valid direction.
- Layer split: the background came back with the foreground objects painted out, and the object layers came back registered; put together again the picture matched, less the contact shadows (§ Limits and gotchas).
- Batch: two 1K requests, one transparent, both came back at half price.
- Local rembg on the same photo kept both subjects together: it cannot be told which subject to keep.

## Sources

- Model page: https://ai.google.dev/gemini-api/docs/models/gemini-nano-banana-3
- Image generation guide (append `.md` for the plain-text page): https://ai.google.dev/gemini-api/docs/image-generation
- Pricing: https://ai.google.dev/gemini-api/docs/pricing
- Documentation index for agents: https://aistudio.google.com/llms.txt
- Perception cookbook (prompts and decoders, Apache-2.0): https://github.com/google-gemini/cookbook/blob/main/quickstarts/Promptable_visual_perception.ipynb
- Batch API: https://ai.google.dev/gemini-api/docs/batch-api · Files API: https://ai.google.dev/gemini-api/docs/files · Video input: https://ai.google.dev/gemini-api/docs/video-understanding
- Interactions data retention: https://ai.google.dev/gemini-api/docs/interactions-overview
- Plans and monthly API credits: https://ai.google.dev/gemini-api/docs/google-ai-plans
- The vendor's own CLI (`gemini-api`) was read and not adopted: its image command defaults to the previous model, stops at 4K, has no decoders, and silently drops a misspelled nested field.
