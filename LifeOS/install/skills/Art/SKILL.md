---
name: Art
metadata:
  short-description: "Creates static images, diagrams, infographics, comics, and icons with image models, plus technical diagrams that animate as looping GIFs."
evals:
  suites: [art-diagrams, art-essay-images, art-meaning-recovery]
version: 1.0.10.0
description: Static visual content in 20+ formats (diagrams, infographics, comics, icons, wallpaper) via Nano Banana by default, Nano Banana Pro, and Flux, technical diagrams and essay illustrations that draw themselves as looping GIFs, and every operation on an existing image (cut-outs, region edits, upscales, layer splits, masks, depth and normal maps). USE WHEN art, illustration, diagram, flowchart, animated diagram, diagram GIF, animated essay image, animated header, infographic, header image, blog social thumbnail, generate image, mermaid, comic, icon, blog art, framework diagram, D3 chart, wallpaper, remove background, cut out, transparent PNG, edit this image, change only this part, upscale, split into layers, mask, depth map, normal map, relight, nano banana. NOT FOR any request that says visualize (Visualize owns every "visualize X" and may embed Art output), YouTube/video thumbnails (the video skill), other video or animation (HyperFrames), web UI design (Webdesign).
---

# Art Skill

**Contents:** Ideal State · Intent Routing · Safety gates · Tool contract · Data & Config · Gotchas · Examples

Generates static visual content across 20+ formats — blog headers, technical and architecture diagrams, frameworks, taxonomies, timelines, comparisons, stat cards, comics, icons, wallpapers, D3 charts, Mermaid diagrams — using Nano Banana (the default), Nano Banana Pro and Flux. <!-- public PR #2009, @jbmml --> Every request routes through a named intent that encodes the technique and palette, then calls `Generate.ts` with `--intent=<name>` plus model/size/output flags, and `Generate.ts` itself enforces that the intent was followed. Output defaults to $LIFEOS_DOWNLOADS_DIR (default ~/Downloads/ when unset) unless `--output` names another path, so every intent passes `--output` into a working directory outside Downloads (§ Output staging). Blog headers run with `--thumbnail` to ship both a transparent inline PNG and an opaque listing thumbnail on the page ground (`ArtConfig.json` thumbnailGround); the site builds its social card separately ([References/BlogHeaders.md](References/BlogHeaders.md)).

## Ideal State

- Every image comes from the intent that matches the request, and its composition is reasoned from the specific argument or content it illustrates: scene concepts weighed against each other, every element in the frame carrying a narrative role, never a subject list dropped into a prompt.
- Every image holds its intent's technique and palette, or the style `PREFERENCES.md` sets, unless the principal names another style, and every person in it follows the figure treatment described in Gotchas.
- Every label, number, value and arrow in a diagram, stat card or annotated image is factually correct and spelled exactly as the source has it; one misspelled word, garbled digit or wrong hex value fails the image however good the art is. When the request asks for an image rendered from authored SVG, the delivered file comes from that SVG, never from an image model.
- An edit of an existing photo or reference image changes only what the request names: the subject's identity, and every element the request did not mention, read the same in the output as in the source.
- Work on an image that already exists (a cut-out, a region edit, an upscale, a layer split, a mask, a depth or normal map) uses the image model's own capability for it through `LIFEOS/TOOLS/ImageOps.ts`, never a weaker workaround or a second service.
- A set of images made for one deck or page reads as one set: the same medium, palette, ground and figure style as the style references the request names.
- Every image is rendered in a working directory outside Downloads (or the staging directory its intent names), passes the ArtDirection quality loop there, and reaches Downloads only through ArtDirection's `Deliver.ts`; nothing is copied into a project before that hand-off, except where an intent wires its own winner in without handing back.
- A finished file is verified, not assumed: it was looked at with the Read tool in this turn, `file` reports real RGBA where transparency was the point, its native dimensions fit the destination, and a blog header ships both the transparent inline image and the opaque `-thumb.png` and carries the signature stamp the Essay intent applies.
- A one-of-a-kind generation survives any background cut: its raw stays on disk until the cut PNG has been read and every subject in it confirmed present.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Essay** | Blog header or editorial essay illustration | `Intents/Essay.md` |
| **AnimatedEssay** | Animate a finished Essay still as a looping GIF (rare: at most 3 per deck; `Tools/AnimatedEssay.ts`, no Generate.ts) | `Intents/AnimatedEssay.md` |
| **RemoveBackground** | Cut a subject out of an existing image onto a transparent ground: the model's cut-out, an exact cut that keeps the source's pixels, or local rembg (`LIFEOS/TOOLS/ImageOps.ts cutout`, no Generate.ts) | `Intents/RemoveBackground.md` |
| **LogoWallpaper** | brand-logo wallpaper with logo integration | `Intents/LogoWallpaper.md` |
| **EmbossedLogoWallpaper** | Embossed logo wallpaper | `Intents/EmbossedLogoWallpaper.md` |
| **D3Dashboards** | D3.js interactive chart or dashboard | `Intents/D3Dashboards.md` |
| **Visualize** | Generic visualization (none of the other intents fit) | `Intents/Visualize.md` |
| **Mermaid** | Mermaid flowchart or sequence diagram | `Intents/Mermaid.md` |
| **TechnicalDiagrams** | Technical or architecture diagram, static or animated GIF (animated: § Animated Option, `Tools/AnimatedDiagram.ts`, no Generate.ts) | `Intents/TechnicalDiagrams.md` |
| **LifeOSHero** | LifeOS philosophy card hero (One Block series: one cube changed by one move, transparent cut-out, card accent) | `Intents/LifeOSHero.md` |
| **Taxonomies** | Taxonomy, hierarchy or classification grid | `Intents/Taxonomies.md` |
| **Timelines** | Timeline or chronological progression | `Intents/Timelines.md` |
| **Frameworks** | Framework, 2x2 or matrix | `Intents/Frameworks.md` |
| **Comparisons** | Comparison or X vs Y | `Intents/Comparisons.md` |
| **AnnotatedScreenshots** | Annotated screenshot | `Intents/AnnotatedScreenshots.md` |
| **RecipeCards** | Recipe card or step-by-step | `Intents/RecipeCards.md` |
| **Aphorisms** | Aphorism or quote card | `Intents/Aphorisms.md` |
| **Maps** | Map, conceptual map or territory | `Intents/Maps.md` |
| **Stats** | Stat card or big number visual | `Intents/Stats.md` |
| **Comics** | Comic or sequential panels | `Intents/Comics.md` |
| **SalesVisual** | Square charcoal sales or value-proposition sketch (Presentation Pitch calls it) | `Intents/SalesVisual.md` |
| **EditImage** | Edit, enlarge or take apart an existing image: change one region, mask edit, continue an edit, upscale, split into layers (`LIFEOS/TOOLS/ImageOps.ts`, no Generate.ts) | `Intents/EditImage.md` |
| **Perception** | Read an existing image into data: a mask of a named thing, segmentation, a depth map in metres, surface normals, a relit copy, per-layer depth for parallax (`LIFEOS/TOOLS/ImageOps.ts`, no Generate.ts) | `Intents/Perception.md` |

YouTube, channel and video thumbnails are not this skill: the video skill owns thumbnails end-to-end with its own vendored art intents and compositors (moved out of Art 2026-08-28).

| File | Read when |
|------|-----------|
| `EvalState.md` | checking the latest scores of the Art eval suites (machine-written by `skills/Assay/Tools/EvalState.ts`) |
| `References/Models.md` | changing model or `--size`, passing `--reference-image` (includes the reference-edit gotcha), or mapping an Essay request's words to flags |
| `References/BlogHeaders.md` | making, cutting or wiring a blog header (Essay, any `--thumbnail` run): the command, transparency rules, verification, post wiring, and the white-box and interior-white gotchas |
| `References/Models/` | writing a prompt for a model, or deciding what a model can do: one reference per image model (`References/Models/NanoBanana3.md`, `References/Models/NanoBananaPro.md`, `References/Models/Flux3.md`), each with the same sections: what it is, access and billing, tool contract, capabilities, prompting, limits and gotchas, measured here, sources |
| `References/EssayComposition.md` | an Essay run designing `composition.md`: problem types, emotional registers and warm:cool ratios, and worked Opposite-Concept iconography tables |
| `References/EssayRounds.md` | reading an Essay `EvalRound.ts` table, or rewriting the next round's prompt after a candidate fails a Validation Checklist row |
| `~/.claude/LIFEOS/TOOLS/ImageOps.help.md` | running any operation on an existing image (cutout, layers, mask, segment, depth, normals, relight, upscale, edit, batch): every command, flag, output file and exit code |
| `Tools/` | running a tool directly: each `<Tool>.help.md` (`AnimatedDiagram`, `AnimatedEssay`, `CutHero`, `EvalRound`) is that tool's contract |
| `Setup.md` | first-time setup: the image-model keys, rembg and ImageMagick, the dependencies to install, and a dry-run proof |

## Safety gates

### Generate.ts intent gate

Run `Generate.ts` with `--intent=<name>` after reading the matching intent and following its prompt template. The intent supplies technique, palette, composition and validation rules. An explicit `--freeform-confirmed` opts out. With neither flag, the command exits nonzero and prints the intent lookup table.

The one exception: the user explicitly says "freeform" / "skip the intent" / "just run Generate.ts directly with this prompt: ...". Then pass `--freeform-confirmed`, which logs the explicit opt-out to stderr for audit. Without that instruction from the user, pick the matching intent and pass `--intent=<name>`.

If no intent matches the request, stop and surface it to the user before generating, proposing (a) the closest existing intent, (b) `Visualize.md` as the generic catch-all, or (c) a new intent created first through the `CreateSkill` skill.

### Output staging

Every generated image, in every intent, is rendered first into a working directory outside Downloads (for example `scratchpad/art/<slug>/`, written `$ART_DIR` in the commands below) or the staging directory its intent names, never directly into Downloads or a project's `public/images/` directory: images pushed straight to repos can fail. Once the image has passed the quality loop below and the verification under Tool contract, it is handed off with `bun ~/.claude/skills/ArtDirection/Tools/Deliver.ts --artifact <file> --to ~/Downloads`. A file is copied into a project (e.g., `cms/public/images/`) only after that hand-off, and the WebP and thumbnail versions are made from the staged file. Whether the principal approves before that move is the intent's rule: the Essay intent wires its picked winner into the site without handing back, and an intent that says nothing waits for the principal's review.

### Quality loop

Nothing this skill produces reaches the principal as a first draft. The artifact goes through `Skill("ArtDirection")`: a direction council before new or large work, then the cross-vendor critique panel (`skills/ArtDirection/Tools/Critique.ts`) scores it against the rubric and names defects, then this skill iterates on those defects until the bar or reports the shortfall. For still images, one round is one command: `Tools/EvalRound.ts` runs the asserts, blind describer and meaning ladder, cross-vendor critique, and flipped tournament in parallel, picks the winner in code, and takes 2 minutes or less (contract: `Tools/EvalRound.help.md`). Hand-over is `skills/ArtDirection/Tools/Deliver.ts`, which refuses without a passing critique. Record the principal's verdict with `skills/ArtDirection/Tools/Calibrate.ts`.

### Vendors

`Generate.ts` ships only the models listed under Tool contract. Removed model names (`gpt-image-1`, `gpt-image-2`, the dual-provider `compare` mode) exit with an error pointing at `nano-banana`. Which image vendors this install allows is the principal's call, recorded in `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Art/PREFERENCES.md` § Vendors; read it before changing a model path. Do not add a vendor as a substitute when a round fails: adding a new vendor to any lane requires the principal's explicit approval.

## Tool contract

```bash
bun ~/.claude/skills/Art/Tools/Generate.ts \
  --intent=<IntentName> \
  --model nano-banana \
  --prompt "..." \
  --size 2K \
  --aspect-ratio 16:9 \
  --output "$ART_DIR"/<filename>.png
```

`<IntentName>` matches a file under `Intents/` without `.md`. API keys are in `<configRoot>/.env` (`~/.claude/.env` by default; `Generate.ts` also checks `${LIFEOS_DIR}/.env` first); [Setup.md](Setup.md) lists them.

Generation is one of two tools. `Generate.ts` makes a new image and needs an intent; `~/.claude/LIFEOS/TOOLS/ImageOps.ts <command>` works on an image that already exists (RemoveBackground, EditImage and Perception call it) and has no text-to-image command.

The default model is nano-banana (Nano Banana 3 today) unless `PREFERENCES.md` pins another; `flux` takes an aspect ratio in `--size`. Which model for which job, the flags each one takes and reference-image use are in `References/Models.md`, and each model has its own reference under `References/Models/` covering what it can do, how to prompt it, its limits and what was measured here. Read the model's reference before writing a prompt for it. What a model accepts is held in code by `LIFEOS/TOOLS/ImageModels.ts`, so a flag the model lacks is refused before any credential loads. A blog header adds `--thumbnail`; its command, transparency rules, verification and post wiring are in `References/BlogHeaders.md`.

## Data & Config

User customizations live at `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Art/` (configRoot is `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`). When the directory exists, its files override the defaults here; when it does not, the skill defaults stand. First-time setup (accounts, keys, config, a proof it works) is in [Setup.md](Setup.md).

- `PREFERENCES.md` - Aesthetic preferences (visual style and influences, line treatment and rendering approach, color palette and wash technique, character design, scene composition), default model, output location, and reference image locations with style examples by use case. Load the relevant user-provided references before generating.
- `PREFERENCES.md` § Typography - maps each type role the intents name (wedge-serif title and subtitle, geometric-sans labels, condensed-italic insights, hand-lettered display) to the install's own faces; when the section exists, prompts name those faces for those roles. § Color Palette, § Character Design, § Signature and § Vendors likewise replace the skill defaults.
- `DiagramFonts.json` - font files per type role, read by `Tools/AnimatedDiagram.ts`
- `CharacterSpecs.md` - Character design specifications
- `SceneConstruction.md` - Scene composition guidelines
- `History.md` - the specific work behind the dated gotchas

Without customization, the default aesthetic is production-quality concept art suited to editorial and technical content.

## Gotchas

- **Verify image dimensions match the target use before claiming done.** Social cards (1200x630, usually built by the site from the post's largest image), blog headers, and listing thumbnails (512 wide) have different size requirements. A header that works on the blog may be too small to build a sharp OG/social card.
- **When asked to use a specific image URL or file, use exactly that asset.** Compare the output with the requested asset before delivery.
- **Transparency has two paths, and the gotchas below belong to the second.** On nano-banana, `--remove-bg` and `--thumbnail` return the model's own RGBA image, with nothing cut afterwards. On a model with no native transparency (nano-banana-pro, flux), or under `--matting rembg`, the image is cut locally by rembg, and every rembg gotcha below applies.
- **An image that already exists is cut with `ImageOps.ts cutout`, not regenerated.** Which of its three cuts fits is in `Intents/RemoveBackground.md` § Which cut.
- **`--remove-bg` may produce black backgrounds instead of transparency.** Verify transparent PNG output visually before deploying.
- **Keep the source before using `RemoveBg.ts`.** It replaces a JPEG with a cut PNG and zeroes RGB under removed alpha. The kept source lets you recover details erased by matting.
- **`--thumbnail` and `--remove-bg` can erase secondary subjects.** Save the raw output first, then try `rembg -m birefnet-general` for multi-subject scenes. Inspect the cut PNG to confirm every subject survived.
- **Thin linework can disappear during a cut.** Use thick, saturated strokes if you need transparency. If the source ground already matches the destination, keep the diagram opaque.
- **Check logo topology in perspective scenes.** Name every required stroke and terminal alongside `--reference-image`, then check the output for closed gaps or missing elements. Install-specific rules live in `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Art/PREFERENCES.md` § Wallpaper.
- **nano-banana-pro "4K 16:9" is actually 5504×3072 (43:24, ~0.8% wider than 16:9), saved as .jpg even when `--output` says .png.** Disclose the native ratio when the spec says 16:9, and probe the real filename before Read/delivery.
- **Specify the figure treatment in the prompt.** Use the install's Character design preferences when set. Otherwise name a varied range of skin tones, ages and builds. See Essay.md HUMAN FIGURES and the Step 8 checklist.
- **Use the matching intent's technique and any install art preferences.** Adjust tone using the same medium by changing the ground, washes, accents or scene. `Generate.ts` enforces the Essay contract's medium constraints.
- **Sign essay and blog headers programmatically.** `Generate.ts` stamps the assistant name in small, integrated cursive before deriving other formats. See Essay.md Step 7.1 and the install's Signature preferences.
- Kept inline: the frontmatter eval contract, the four safety gates (intent gate, output staging, quality loop, vendors), the default Generate.ts command, and the cross-intent gotchas that RemoveBackground, TechnicalDiagrams, Comics, Visualize, Mermaid, Comparisons and the wallpaper intents point at as "SKILL.md Gotchas"; every run needs them.
- **Use Google Nano Banana or Flux for image generation.** Nano Banana is the default and Flux on Replicate is the fallback. Unsupported image providers return an error and direct the user to Nano Banana.

## Examples

**Example 1: Blog header image**
```
User: "create a header for my AI agents post"
→ Essay intent
→ A charcoal-sketch header picked by EvalRound.ts, as a transparent PNG plus a page-ground -thumb.png staged outside Downloads, then optimized and wired into the post
```

**Example 2: Technical diagram with exact values**
```
User: "technical diagram: TCP flags byte (tcp[13]) bit layout with hex values and three worked sums"
→ TechnicalDiagrams intent
→ A diagram on the palette ground whose every bit label, hex value and sum is correct and legible, checked against the source before hand-over
```

**Example 3: Comparison image**
```
User: "make a comparison image of humans vs AI decision-making"
→ Comparisons intent
→ A hand-drawn split comparison with a clear dividing line, labeled sides and contrasting metaphors
```
