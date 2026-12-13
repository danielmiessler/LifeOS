---
metadata:
  short-description: "Create DA-narrated video essays from content and a stance, with argument, visuals, narration, rendering, and review. Not for recorded camera footage."
name: VideoEssay
version: 1.0.4.0
evals:
  deterministic:
    - command: "bun skills/VideoEssay/Tools/DesignAudit.ts --check style-doc"
      falsifier: "a number or colour exported from Tools/Theme.ts is missing from References/Style.md, so the design system and its documentation have drifted"
    - command: "bun skills/VideoEssay/Tools/DesignAudit.ts --run smoke --if-present --check fonts,layout,legibility,sync"
      falsifier: "on a machine that keeps a run named `smoke` in its runs root, a composed frame carries a fallback font, an off-centre or undersized insert, text outside title-safe or behind the badge, colliding labels, an empty frame, sub-floor type, or a build that runs ahead of its word; with no such run it prints `skipped:` and exits 0"
  manual:
    reason: "argument quality and rendered essay coherence require a reviewer to assess the completed artifact"
    falsifier: "the reviewed essay misstates its source or stance, has unsupported claims, or the rendered video lacks its approved narration or visual beats"
description: Turns content plus a stance into a video essay narrated by the DA, any post, idea or feature plus a length into a short DA-narrated explainer video, or the author's own audio reading of their blog post (a recording or their voice clone) into a finished video of that post, with scripted visuals rendered on HyperFrames, presence layer, rendered and read back. USE WHEN video essay, explainer video, short video about this post, N-minute video of my blog post, make a video about this, respond to this video, argue against this in a video, debate this, video response, DA video, narrated video, turn this essay into a video, react to this interview, make a video from my audio, I recorded myself reading the post, turn this post into a video, video from my voice clone, audio to video. NOT FOR the user's camera footage or clips, audio-only cleanup (AudioEditor), one-off animation (HyperFrames).
---

# VideoEssay

**Contents:** Ideal State · Intent Routing · Tools · Data & Config · Quality loop · Gotchas · Examples

The DA's own video format, in two modes, each a fully automated production that proves itself before the user sees it. Essay mode argues first, then renders. Voice mode (`run.json` `mode: "voice"`) turns the author's post, read by their recording, their voice clone or the DA reading their exact words (`run.json` `narrator` `recorded` | `clone` | `da`), into a video of concepts by default (`run.json` `picture: "concept"`): a storyboard drawn from what the post argues (MeaningMap, then `Meaning/Storyboard.json` with a two-vendor review), then one bespoke animated scene per beat, authored all at once, linted and previewed, each acting out its idea on the spoken words, with the disclaimer as a lower-third and the reader's configured portrait in the corner badge. `--picture page` is the opt-in for the older form: the real post page scrolling with the spoken sentence highlighted and inserts directed from a Direction (`LIFEOS/TOOLS/VideoMeaning`).

## Ideal State

- An essay run argues before it renders: a linted, steelmanned `Essay.md` with verbatim, correctly attributed quotes reaches the user at the checkpoint (unless the ask skips it), and only then becomes `Script.json` and a render.
- A voice run narrates only the author's own words, its page reads like the live post, and every page highlight and insert is timed to the paragraph being spoken.
- Every render reads itself back before anyone sees it: `Out/verify.json` all green, and the frames and the `Out/review/` studio pass read.
- The mp4 and thumbnail reach `~/Downloads/<slug>/` only through `Deliver.ts`, after a passing ArtDirection critique and Proof receipt on those exact bytes.
- Every run stops in review state; nothing uploads from this skill. Publishing is the user's separate call, outside this skill.

## Intent Routing

| Intent | Trigger | File |
|----------|---------|------|
| **Argue** | "write the argument", "essay first", "what's our take on this", the first step of every new run | `Intents/Argue.md` |
| **Script** | "script it", "turn the essay into beats", "plan the visuals" | `Intents/Script.md` |
| **Produce** | "produce it", "render the essay", "make the video from the script", re-renders after an edit | `Intents/Produce.md` |
| **Full** | "respond to this video", "video essay on this", "argue X in a video", raw content plus a stance to argue | `Intents/Full.md` |
| **Voice** | "make a video from my audio", "I recorded the post", "use my clone to read the post", a post plus a recording | `Intents/Voice.md` |
| **Explainer** | "make an explainer video", "a short video about this post / idea / feature", "a 2-minute video of my latest post", any source plus a length with no stance to argue | `Intents/Explainer.md` |

`Full` is `Argue` → review checkpoint → `Script` → `Produce`. The checkpoint after the essay is the default: text is cheap to change and a render is not. The user skips it by saying so in the ask ("straight through", "no review, just make it"). `Voice` has no essay and no DA-written narration; its narration rule, stages and inserts are in `Intents/Voice.md`. `Explainer` writes an `Essay.md` with `kind: explainer` (narration only, no opposing quotes) at the length asked for, then runs `Script` and `Produce` straight through; its optional YouTube leg (thumbnail on the post's header image, full description, private upload) runs through a video-publishing skill where one is installed, never this skill.

| File | Read when |
|------|-----------|
| `References/ScriptSchema.md` | writing or linting `Script.json` |
| `References/Style.md` | composing frames, the thumbnail, or running DesignAudit (the house design system) |
| `References/Tools.md` | running or debugging one stage tool directly, choosing a flag, or finding a run's files |
| `Setup.md` | first run on a machine, any tool stops naming Setup.md, or a Config.json field's meaning or default |

## Tools

`Tools/Run.ts` drives every run; the other stage tools, the run layout and the composition files are in `References/Tools.md`.

| Tool | Contract |
|------|----------|
| `Tools/Run.ts --run <slug> [--picture page\|concept] [--from stage] [--to stage] [--force] [--music ambient\|pulse] [--accept-review-shortfall] [--polish]` | essay: lint, then narrate → score beside capture, then build, then verify beside thumbnail, then describe once verify passes (other stages wait only for what they read); after any failure no stage starts; voice, concept picture (default): clean → align with map beside them → storyboard → scenes → lint → build → verify → eval → describe; voice, page picture: clean → align → plan → meaning → lint → capture → build → verify → eval → describe; every stage's seconds go to `Out/timings.json` |
| `Tools/Storyboard.ts` (library; run by `Meaning.ts --step storyboard`) | the concept storyboard: draft prompt, `validateStoryboard` (covers tile the narration, cues spoken in order in their beat, carries in the map, no post sentence on screen), the two-judge review (median ≥ 4 of 5, no critical), hand-written detection and provenance, `Meaning/Direction.rendered.json` for the critique |
| `Tools/AuthorScenes.ts --run <slug> [--beats a,b] [--force] [--concurrency 8]` | the `scenes` stage: one model call per scene beat, all at once, each candidate linted and retried with its lint output (at most twice), previewed, then kept as `Scenes/<id>.scene.ts` and recorded in `Scenes/manifest.json`; exit 0 all pass, 1 names each failed beat with its last lint report, 2 usage |
| `Tools/SceneCheck.ts lint\|preview --run <slug> --beat <id> [--file <path>] [--at 0.5,2] [--guides]` | a scene's static and runtime lint (`Scenes/lint/<id>.json`), and preview frames exactly as the render shows them (`Scenes/preview/<id>/`) |
| `Tools/Transcribe.ts <file.wav> --out <dir> [--words] [--quality fast\|accurate]` | the one speech-to-text path (Align on recordings, Clean, Verify): mlx_whisper on the GPU first, CPU whisper only as the fallback, cached by the wav's sha |
| `Tools/Timings.ts --run <slug> [--json]` | where a run's minutes went: `Out/timings.json`, each stage's seconds and the wall time against the 600 s budget |

## Data & Config

Everything personal lives in the user zone. First-time setup is [Setup.md](Setup.md), and `bun skills/VideoEssay/Tools/Setup.ts --check` reports what is still missing. With no config file every tool stops and names Setup.md.

- `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/VideoEssay/Config.json`: `fonts` (a missing face is an error, never a fallback), `fontFamilies`, `avatar`, `runsRoot`, `blogBaseUrl`, `possessive`, `presenter`, `narrators.da`, `colors`, `badge`, `disclaimer` (the disclaimer lower-third's text per narrator; required for clone runs), `skipParagraphs` and `styleFile`; each field's meaning and default is in the Setup.md field table, the face roles and colour keys in Setup.md § Faces and colours. Relative paths resolve against the config dir. Never change `narrators.da.label` for one run; pass `--label` at ingest instead.
- `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/VideoEssay/public/`: created by `Setup.ts` and linked from `Tools/public`. It holds the avatar cut-out and staged runs, never the skill tree.
- Voices: narration is synthesized on ElevenLabs (`LIFEOS/TOOLS/ElevenTTS.ts`, eleven_v4). The DA reads with its one voice, `LIFEOS_CONFIG.toml` `[da.voices.main]`: its `voice_id` names the ElevenLabs voice (no separate presenter voice). The author's clone uses `[principal.voice]` plus one env id, `ELEVENLABS_PRINCIPAL_VOICE_ID`, the clone's voice id. Key: `ELEVENLABS_API_KEY`. v4 ignores speed, so none is sent and no chunk is stretched afterward; a voice's configured pace direction (`[da.voices.*]` and `[principal.voice]` `pace`) is performed by v4 through ElevenTTS. Setup.md § `LIFEOS_CONFIG.toml` and § Accounts and secrets have the details.
- Names: the badge label defaults to the first word of `principal.name` and the reader to the DA display name, both from `LIFEOS_CONFIG.toml`. A DA-read badge shows `READ BY <READER> · <POSSESSIVE> AI` (`THEIR AI` unless Config.json `possessive` says otherwise); a post the DA wrote itself (`--label <DA NAME>` at ingest) reads `WRITTEN AND READ BY <READER>`. Neither ever carries a voice-vendor logo or a clone credit.
- Pronunciations (optional): `LIFEOS/USER/PRINCIPAL/PRONUNCIATIONS.json` when present, plus a per-run `pronunciations.json`, applied to spoken text only.
- Capture (required for voice runs and capture inserts) drives the Interceptor test profile whose context id is `INTERCEPTOR_TEST_CONTEXT_ID` in `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env`; `Capture.ts` stops naming that file when it is missing.
- `Run.ts` refuses a run dir under the config root or the user-data repo.

## Quality loop

Before the critique, every render passes the Assay video eval set (`video-eval`, `skills/Assay/Tools/VideoEval.ts`) in `Run.ts`'s `eval` stage, as each intent's `## Evals` section declares it; a blocking result fails the run.

Nothing this skill produces reaches the user as a first draft: it goes through the quality loop, which is `Skill("ArtDirection")`'s, and this skill iterates on the defects it names. For a run with a `Meaning/Direction.rendered.json`, pass `--direction <run>/Meaning/Direction.rendered.json` to `Critique.ts` so each beat is also judged against its own rationale.

Hand-over is `skills/ArtDirection/Tools/Deliver.ts`. It refuses without a passing critique of those exact bytes and a passing Proof receipt (`skills/Assay/Tools/Proof.ts run --artifact <file>`), and it writes the delivery receipt the gate reads. Critique `Out/essay.mp4` with `--out <run>` so `Critique.json` sits one level above it, then run `Deliver.ts --artifact <run>/Out/essay.mp4 --critique <run>/Critique.json --to ~/Downloads/<slug>/`. The thumbnail ships as the ≤ 2 MB q85 JPEG (`Intents/Produce.md`), critiqued and delivered the same way.


## Gotchas

These change what a run does. Failures the tools already handle are documented at their fix sites in `Tools/` (the `Capture.ts` header, `Ingest.ts`, `Clean.ts`, `Narrate.ts`, `Build.ts`, `Page.ts`, `Verify.ts`); read those when debugging that tool.

- **Hand-written storyboards and scenes win.** A `Meaning/Storyboard.json` with no `storyboard.provenance.json` (or edited since) is never drafted over or reviewed, and a `Scenes/<id>.scene.ts` with no manifest entry (or edited since) is never overwritten; both are still validated or linted every run, and a failing one stops the run. To let the pipeline draft or author again, delete the file.
- **`Tools/public` must be the symlink into the USER store, never a real directory.** A stray empty `public/` dir (left behind by moving the store, for one) makes every Build and Setup fail on the `publicDir` invariant; delete it and let `Setup.ts` recreate the link.
- **HyperFrames `check` fails on text layered under a chapter card (`content_overlap`) unless both card text blocks carry `data-layout-allow-overlap`; the attribute is not inherited.**
- **Narration's word timings come from ElevenLabs' timestamped speech (`ElevenTTS.ts`) on the model `TTS_MODEL` names (`CROSS_VENDOR.elevenVoice`).** Do not switch `TTS_MODEL` without re-probing that the new model still returns word timings; captions and beat timing depend on them.
- **Interceptor's default screenshot is a DOM render that draws every web font in Times.** `Capture.ts` embeds the page's loaded faces and replaces `post.png` only once a marker pass proves the web fonts drew. DOM renders still miss `::before`/`::after` content and mask-image icons (a nav's arrow glyphs, say). `--pixel` shows all of it, but through `Capture.sh` it is JPEG quality 50, which breaks the exact-colour marker pass. Capture's tests cover the fallback-face judgment.
- **HyperFrames' own pre-render `check` measures text contrast (WCAG AA 4.5:1) and text overlap at sampled times, and refuses the render (white text on a mid-tone coloured header can fall under 4.5:1; a result wider than the space past its stop can overlap a lane label mid-build).** Text colours come through `readableOn()` against the run's own ground, and DesignAudit measures at settle only, so run the seam check on the staged project when a render is refused; its raw JSON (`hyperframes check <dir> --json`) names the element, colours and time.
- **The rendered mp4 comes out quieter than the staged narration.wav, inside the HyperFrames render seam.** `Build.ts` replaces the mp4's audio with exactly what the composition plays; voice renders fail Verify's −14 ± 1 LUFS if that replacement is skipped (Build's "delivered loudness" test holds it).
- **Embedded frames (tweets, videos, widgets) never draw in the DOM-render capture, and never lay out in a hidden tab (they read "LOADING TWEET…" for the whole video).** `Capture.ts` shoots each embed in a headless copy of the pinned browser and pastes the pixels in; loading markers must clear within 30 s or the capture fails, and it never writes a loading state. A link card taller than the reading band is never whole at reading zoom; show it with a `screenshot` insert of the post itself, selected by the card's own link.

## Examples

**Example 1: respond to an interview**
```
User: "Make a video essay answering this interview — I disagree with most of it: <youtube url>"
→ Full: Intake pulls the transcript; Argue writes Essay.md (quotes lint-verified, steelman, disagreement, argument), adversarial read, plus the optional writing audits when installed
→ checkpoint: the essay is shown; on "go", Script.json is written and linted
→ Produce: verify.json green, frames read; mp4 and thumbnail delivered through Deliver.ts and the description copied, all in ~/Downloads/<slug>/
```

**Example 2: the DA reads a new post**
```
User: "DA-read video of my new post on composting"
→ Voice: Ingest --narrator da; the post's own words narrated, its page scrolling with the spoken sentence highlighted, embeds and link cards as on the live page
→ meaning-directed inserts on the paragraphs they illustrate; verify.json green; critiqued and delivered to ~/Downloads/<slug>/
```

**Example 3: edit one paragraph after review**
```
User: "Change the ending — softer on the delete-everything advice"
→ Edit Essay.md and the affected beats in Script.json
→ Run.ts --from narrate: only the changed beats re-synthesize; captures stay cached; re-render, re-verify
```
