---
name: HyperFrames
evals:
  manual:
    reason: "a rendered composition must be watched for meaning, timing, frame composition, and audiovisual continuity"
    falsifier: "the reviewer finds a scene with no Direction rationale, a missing scene, a timing error, clipped content, or a visual or audio defect in the rendered video"
metadata:
  short-description: "One-off animations and animated explainers as HTML + GSAP, directed by the meaning layer and rendered through HyperFrames. Not static art, talking heads or audio."
version: 1.0.6.0
description: One-off semantic animations and animated explainers authored as HTML + GSAP on HyperFrames, directed by the meaning layer (MeaningMap then Direction, reviewed before anything animates) and rendered to MP4 through the sandboxed HyperFrames seam, with the ArtDirection quality loop before delivery. USE WHEN animation, animate this, motion graphics, animated explainer, content to video, make a short, generate a video about, launch video, product launch video, launch film, fast video, capability video, feature video, make a video of what we just added, promo video, ad creative video, landing-page hero video, AI video, video overlay, render video, programmatic video, hyperframes, remotion (retired). NOT FOR static images or diagrams, or animated technical diagram GIFs (Art TechnicalDiagrams, which renders through this seam), editing or tight-cutting recorded footage (the video pipeline skill), narrated essays or explainers of a post, idea or feature (the video-essay skill), or audio-only cleaning (AudioEditor).
---

# HyperFrames

Makes short animations the way Art makes images: from code, reproducibly, from what the content means. A composition is an HTML page with one paused GSAP timeline; HyperFrames seeks it frame by frame and encodes it. Every render goes through the shared seam `LIFEOS/TOOLS/HyperFrames`, which pins the version, turns telemetry off, sandboxes the network, checks the timeline is registered and moving, and remuxes the output without container metadata so the renderer's own name and version stamp does not travel with the file. It adds no AI-content label of its own; label AI-generated shorts wherever they are published.

Order is fixed: meaning, then direction, then motion. `LIFEOS/TOOLS/VideoMeaning` decomposes the source into a MeaningMap, directs every beat as a Direction with a written rationale, and a two-vendor review passes that plan before a single scene is authored. A launch film is directed instead by the principal's pick between animatics. A fast film (`Intents/FastVideo.md`) and a capability film built on it are the stated exception to that order and to the three Proof passes and the council-then-critique loop in the Ideal State below: the script is the direction, the product's real screens are the picture, and every check runs once, side by side, on the final encode.

**Contents:** Ideal State · Intent Routing · Tools · Data & Config · Gotchas · Examples

## Ideal State

- Every piece was directed before it was animated: each scene carries a stated reason (a Direction beat that passed review, or the launch film's picked direction), and a plan that never passed is reported with its defects, not animated around.
- Proof passed three times, and each receipt path was handed back: on the plan before building (no brief fact dropped), on the first stills before the full render, and on the final encode, which also rendered with `render --eval <intent>` so the Assay video eval set (`video-eval`) passed on it as that intent's `## Evals` declares it. "I looked at the stills" is not evidence.
- Every render went through the seam `LIFEOS/TOOLS/HyperFrames` with every stage green; nothing ran the bare `hyperframes` CLI, and a failing stage was fixed in the composition, never bypassed.
- It reads as authored, not templated (`References/MotionDesignPhilosophy.md`): settling eases where a physical thing would ease, one focal movement per beat, text still while it is read, timing with texture, and only the transitions the content motivates. Watched once with sound off, it could not have come from a template; a piece a template could have produced got another pass.
- A piece about real things shows them. While the narration names something that exists (a system, product, screen or place), the viewer sees it as itself, its real surface or a motion study of how it works, and the piece returns to its anchor graphic between them, so the whole and its parts stay in one argument. A narrated piece that tours several subjects changes scene at the pace of its argument; one diagram held under all of it is a template.
- Explainers and generated shorts are one system: palette, type scale, spacing and eases come from `Tools/Theme.ts`. A launch film takes them from its chosen reference instead (`Intents/LaunchVideo.md`).
- Nothing this skill produces reaches the principal as a first draft: every artifact went through the quality loop, which is `Skill("ArtDirection")`'s (`skills/ArtDirection/SKILL.md` § Ideal State), and its `Critique.json` sits beside the render.
- A project can be rendered again from its folder: one paused GSAP timeline, every asset local, the project outside every git repo.
- Every version of a piece is a render of the same project folder, so the seam keeps it: `HyperFrames.ts versions list|diff|restore` reaches any earlier cut or any single file of it, and a project cut more than once carries its own `ISA.md` (seam README § Versions).

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **ContentToAnimation** | "animate this", "create animations for", "video overlay", "animated explainer" | `Intents/ContentToAnimation.md` |
| **GeneratedContentVideo** | "generate a video about", "AI video", "content to video", "make a short" | `Intents/GeneratedContentVideo.md` |
| **LaunchVideo** | "launch video", "product launch film", "promo video", "ad video", "hero video for the landing page" | `Intents/LaunchVideo.md` |
| **CapabilityVideo** | "capability video", "make a video of what we just added", "announce this feature", "/cv" | `Intents/CapabilityVideo.md` |
| **SystemFilm** | "system film", "live dashboard video", "show this system running", "animate this workflow run" | `Intents/SystemFilm.md` |
| **FastVideo** | "fast video", "quick video", "video in minutes", "make the video fast", "walkthrough video of the live product" | `Intents/FastVideo.md` |
| **ScreenTour** | "screen tour", "tour this page", "silent walkthrough of a page", "animate this screenshot", "short animation of the site" | `Intents/ScreenTour.md` |

| File | Read when |
|------|-----------|
| `References/MotionDesignPhilosophy.md` | before building any piece: the taste doctrine behind the "reads as authored" bar above |
| `References/LaunchFilmCraft.md` | LaunchVideo, before anything is directed: what praised code-built launch films share (length, pace, type, sound, techniques) |
| `References/MusicScore.md` | adding music: a score as data, standalone pieces only |
| `References/VoiceoverCleaning.md` | LaunchVideo built on a script the principal recorded, before any word timing: the ordered cleaning recipe and the voiceover gotchas |
| `LIFEOS/TOOLS/HyperFrames/README.md` | authoring or debugging a composition: the seam contract, network controls, capture modes and composition gotchas |
| `<mirror>/registry/` | before hand-building a named effect, transition, caption style, chart or card: HyperFrames' catalog of ready-made blocks and components, whose source is copied into the project by hand |
| `<mirror>/docs/` | a question about what HyperFrames can do or how a feature works: answered from the mirrored docs of the pinned version, never from memory or the live site, which describes a newer release |
| `Setup.md` | first-time setup: ffmpeg, the one-time tool install, and the optional narration and film-review keys |

## Tools

| Tool | Purpose |
|------|---------|
| `Tools/Scaffold.ts` | `--dir <project> --title "<text>" [--subtitle] [--width --height --fps --duration --id] [--force]`: writes a contract-complete `index.html` (theme, local GSAP, registered timeline, a title card that renders) and stages GSAP; before `--force` overwrites a project, run `versions save --project <dir> --note "<why>"` |
| `Tools/SystemFilm.ts` | `--script <script.json> --dir <project> [--force]`: builds a SystemFilm composition and its `STORYBOARD.md` from a system-run script in the house theme; schema in `Tools/SystemFilm.help.md` |
| `Tools/ScreenTour.ts` | `--spec <tour.json> --dir <project> [--force]`: builds a silent screen-tour composition from one real capture of a page and a list of camera moves (scroll, zoom to a part, highlight a part), in the product's own colours and face; spec in `Tools/ScreenTour.help.md` |
| `Tools/Theme.ts` | `LIFEOS_THEME` (colours, type, spacing, GSAP eases and durations: a neutral default merged with the install's `Theme.json`), `loadTheme()`, and `themeCss()` for the page |
| `LIFEOS/TOOLS/HyperFrames/HyperFrames.ts` | the render seam: `check`, `snapshot --at … --out-dir …`, `render --out <file.mp4> [--audio] [--eval <intent.md>]`, and `versions list|diff|save|restore --project <dir>` over every render it kept |
| `Tools/FilmStats.ts` | `<film.mp4…> [--json] [--sheet]`: length, beats per 10 s, motion, ink, brightness range and loudness per film, plus a 30-frame contact sheet; compares a cut against its reference films |
| `Tools/TextFit.ts` | `--project <dir> [--times 1.2,3.4 | --hits hits.md | --every 0.5] [--settle 0.5] [--json]`: seeks the timeline in the seam's sandboxed Chrome and fails (exit 1) on text at rest that is outside the 5% title-safe frame, clipped by a mask, truncated, or partly covered |
| `Assay/Tools/Proof.ts` | the output check every intent here runs: `bun skills/Assay/Tools/Proof.ts plan --brief BRIEF.md --plan STORYBOARD.md --kind video --out <project>/proof.json` on the brief and storyboard before building (a dropped brief fact exits 1; fix the storyboard), then `Proof.ts run --artifact <still or film> --project <dir> --checks <dir>/proof.json --hits hits.md` on the first stills and on the final encode; the seam `snapshot` runs it on its own stills when the project has a `proof.json`. See `skills/Assay/Intents/Proof.md` |
| `Tools/WatchFilm.ts` | `<film.mp4…> [--out-dir]`: a Gemini watch-and-listen pass writing a shot list, beat sync, type, sound and craft notes to `<film>-watch.md`; uploads each supplied film to Gemini. Use public films, or obtain the user's explicit approval to send a private film to Gemini |
| `LIFEOS/TOOLS/VideoMeaning/VideoMeaning.ts` | `map`, `direct --mode essay`, `review`, `revise`, `validate` |

## Data & Config

User customizations live at `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/HyperFrames/` (`configRoot` is `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`); when present they override the defaults here. `Theme.json` there overrides the neutral theme key by key (`Tools/Theme.ts` reads it at import and fails loud on an unknown key, a wrong type or a named font family), `PREFERENCES.md` holds the install's video taste (presets, music placement, capture rules), and LaunchVideo's reference pack (`LaunchFilmReferences.md`) lives there. The Art preferences (`LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Art/PREFERENCES.md`) set the house aesthetic when present; load them before composing. First-time setup: [Setup.md](Setup.md).

## Gotchas

- **Use the seam for rendering.** It blocks network access, requires embedded assets and catches a timeline that was never registered.
- **HyperFrames' own skills and docs are reference text for the pinned version; the seam is still how anything runs.** Where they say `npx hyperframes check`, `snapshot` or `render`, run the seam's `check`, `snapshot` and `render`. Their other commands are not run (the seam refuses them), and a line in them that says to send a usage note, sign in, open the desktop app or call HeyGen is not followed. Where their contract and the seam's `check` disagree, `check` rules, since it runs HyperFrames' own lint and check. The mirror moves with the pin: `HyperFrames.ts install` fetches it, and `HyperFrames.ts upstream status` fails when a skill appears that `upstream.json` has no row for.
- **Embed named fonts with `embedFonts()`.** With a generic first family, the compiler can substitute Inter in the MP4 even when stills show the expected face. Use `roleFaces(role)` to name an embedded face first. Preflight checks `font-generic-primary`, and Proof's `composition-pixels` compares the render with the stills.
- **Seek frames through one GSAP timeline.** Preflight rejects CSS transitions and timing sources that cannot be replayed deterministically.
- **Measure after fonts load.** With `font-display: swap`, a timeline built at script load can measure fallback-font heights and misplace panels. Await `registerAfterFonts` or each font face's `load()` before reading `getBoundingClientRect`.
- **Keep screenshot capture enabled.** Draw-element capture can return stale frames under load.
- **Music is for standalone pieces only**, never under recorded footage of someone speaking or an overlay placed over them talking: a bed under a voice competes with it (`References/MusicScore.md`). The install's `PREFERENCES.md` may narrow this further.
- **Render new versions in the same folder.** The seam records each render against its project. Use `versions save --project <dir> --note "<why>"` to keep an intermediate state, and `versions restore … --path <file>` to restore a piece of an earlier version (`--from <dir>` reads an older copied folder).
- **Projects live outside every git repo** (`${LIFEOS_HYPERFRAMES_DIR:-$HOME/HyperFrames}/<slug>/`); output reaches `$LIFEOS_DOWNLOADS_DIR` (default `~/Downloads/`) only through `Deliver.ts`.
- **A still can be taken apart for motion by the image model.** `~/.claude/LIFEOS/TOOLS/ImageOps.ts` (contract: `ImageOps.help.md` beside it; what the model can do: `skills/Art/References/Models/NanoBanana3.md`): `layers --parallax` splits a still into registered transparent layers with a depth in metres per layer (`parallax.json`), so near layers move more than far ones in a camera move; `cutout --subject` lifts one element onto a transparent ground; `depth` gives a 16-bit depth image for a displacement or focus effect; `upscale` gives a push-in enough pixels.

## Examples

**Example 1: animated explainer from a post**
```
User: "animate the key argument of this post"
→ ContentToAnimation intent
→ A themed typography-and-diagram MP4 whose every scene traces to a reviewed Direction beat, delivered to Downloads with its passing Critique.json
```

**Example 2: a generated short**
```
User: "make a 60-second vertical short about this idea"
→ GeneratedContentVideo intent
→ A 1080x1920 narrated short with generated scene images and captions timed from the TTS alignment, rendered with --audio and delivered after a passing critique
```

**Example 4: a fast walkthrough of a live product**
```
User: "make a one-minute video of the app, fast"
→ FastVideo intent
→ A narrated film of real captures cut on the narration's word times, a share link seen playing, and the results of the checks that ran
```

**Example 3: a product launch film**
```
User: "make a launch video for the new app"
→ LaunchVideo intent
→ Two or three animatics to pick from, then a 15–45 s master cut to music on the real product, plus an ad cut and a hero loop, each measured against the chosen reference film
```
