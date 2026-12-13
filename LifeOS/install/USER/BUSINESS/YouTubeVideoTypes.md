---
provenance: template
version: 2.0.0.0
---

# YouTube Video Types: the closed list

The content pipeline (`LIFEOS/TOOLS/Conveyor/ContentTypes.ts`) gives every recording a type, and each type names one row below by its id (for example `MAIN_LONGFORM_ESSAY`). `LIFEOS/TOOLS/Conveyor/Catalog.ts` parses this file and checks it (run `bun LIFEOS/TOOLS/Conveyor/Catalog.ts`). Rewrite each row for the videos you actually make; delete a row you do not make (its content type then has to leave `USER/CONFIG/conveyor.json` too, or the checker says so). Keep the ids and the shape exactly as written.

Each row has a **Status** (released, review-only or retired), **Includes** (how to tell a video belongs to it), **Route** (the file that makes it, relative to the Claude config root), **Thumbnail** (a pointer to your thumbnail style file or a plain description, never a copy of its colours or sizes), **Must-have** (outcomes, each quoting your dated words or marked "(derived)", each naming the check or human gate that proves it) and **Evidence** (sample counts, examples).

## Scope

This is the closed list of video types released on your YouTube channel. A video that matches no row is UNCLASSIFIED and is not released until a row is added for it. Owed by every released type: the PII check before anything leaves the machine, your review before anything publishes, and a private upload read back before it goes public.

Every must-have ends with what proves it, in tags the checker reads: `[check: <id>]` (a check of the Assay video eval set on the rendered bytes; the type's suite is every id its must-haves bind), `[gate: <test file> — <what it refuses>]`, `[human: <gate>]` or `[unchecked: <why>]`. A render is evaluated as its type (`--type <ID>`, or the one row whose Route is the intent), and the release gates refuse a video whose receipt names no type or misses a check its type binds. `bun LIFEOS/TOOLS/Conveyor/Catalog.ts coverage` prints the table.

## TYPE: SPONSOR_INTERVIEW — Sponsored interview

- Status: released
- Includes: A guest interview made for a sponsor, titled in one fixed pattern such as "A Conversation With {Guest}". A guest episode with no sponsor is GUEST_CONVERSATION.
- Thumbnail: Describe the look in words or point at your thumbnail style file, for example `{your style file}` § {section}; never copy its colours or sizes here.
- Must-have:
  - Name tags with the host's and the guest's names sit under each speaker for the whole content and are absent from any bumper or sponsor intro. (derived) — Proof: rendered frames read at the start, middle and end. [check: name-tags] [unchecked: absence during a bumper or sponsor intro needs the run's segment times]
  - The guest's name and title are verified once against a primary source and spelled the same in the title, thumbnail and description. (derived) — Proof: the verified string read from each output. [unchecked: no code reads the verified name back from each output]
  - The sponsor read is recorded by the host, never synthetic, and plays at normal speed. (derived) — Proof: the recorded audio is received before the run moves on. [human: the host records the read, and the run waits for it] [unchecked: speed is not measured against the source]
  - The thumbnail follows the sponsored look. (derived) — Proof: the host picks the render off a contact sheet. [human: the host picks the render off a contact sheet]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: GUEST_CONVERSATION — Guest conversation

- Status: released
- Includes: A two-person episode with one guest and no sponsor, host and guest on separate tracks. A sponsored episode is SPONSOR_INTERVIEW.
- Thumbnail: Describe the interview look, or point at your thumbnail style file.
- Must-have:
  - The cut removes only mechanics (setup, dropouts, long silences); every content cut is left for the host to decide. (derived) — Proof: the host reviews a rendered slice and the review items before the full render. [human: the host reviews a rendered slice and every content cut]
  - Name cards sit under each speaker for the content only. (derived) — Proof: frames read from the slice. [check: name-tags]
  - The guest's name and title are verified once and reused everywhere. (derived) — Proof: the verified string read from each output. [unchecked: no code reads the verified name back from each output]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: MAIN_LONGFORM_ESSAY — Solo long-form essay

- Status: released
- Includes: A solo talking-head video whose title states a thesis. A how-to with a screen demo is TUTORIAL_DEMO; audio only is AUDIO_ESSAY.
- Thumbnail: Describe the house thumbnail in words or point at your thumbnail style file.
- Must-have:
  - The cut loses no kept word and leaves no filler behind. (derived) — Proof: the cut gate and the filler check of the video eval. [check: voice-fillers]
  - Subscribe prompts and the bumper are present and clear of every face. (derived) — Proof: frames read at each prompt and outside it. [unchecked: no detector for the subscribe prompt or the bumper on the rendered bytes yet]
  - Nothing is published without the host's explicit go. (derived) — Proof: the human gate. [human: the host's go before anything publishes]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: TUTORIAL_DEMO — Tutorial and demo

- Status: released
- Includes: A how-to or named-artifact video with a live screen demo beside the talking head. A thesis with no demo is MAIN_LONGFORM_ESSAY.
- Thumbnail: Describe the tutorial thumbnail in words or point at your thumbnail style file.
- Must-have:
  - The demo on screen is the real thing working and is legible at viewing size. (derived) — Proof: frames read at each demo stretch. [check: visual-judge-sharpness] [unchecked: that the demo is the real thing working is read by eye]
  - Nothing private shows in a terminal or browser capture. (derived) — Proof: the PII gate on the master. [check: pii]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: AUDIO_ESSAY — Audio essay

- Status: released
- Includes: An audio-only recording with a short idea title; the video is a static card with the sound.
- Thumbnail: Describe the audio card in words or point at your thumbnail style file.
- Must-have:
  - The audio is cut with no kept word lost and no filler left. (derived) — Proof: the cut gate. [check: voice-fillers]
  - The feed copy is loudness-locked to the feed's target before it is published. (derived) — Proof: the loudness tool exits 0. [check: voice-loudness] [unchecked: the feed copy is a separate file the video eval does not see]
  - Publishing to the feed is human-gated. (derived) — Proof: the host's go before the feed leg. [human: the host's go before the feed leg]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: SHORTS — Vertical shorts

- Status: released
- Includes: A vertical clip of 90 seconds or less, or one tagged as a short, cut from a long recording.
- Thumbnail: None designed: the platform picks a frame.
- Must-have:
  - Every short is a complete thought with a setup and a payoff. (derived) — Proof: the first and last caption lines read, and the clip verification list. [unchecked: a complete thought is read by the clip verification list, with no calibrated judge yet]
  - Captions in the house style are present in every frame sampled. (derived) — Proof: captions read at three spread timestamps. [check: captions-burned, face-centered]
  - A short posted to YouTube carries a pinned first comment linking the full video. (derived) — Proof: the pin tool posts it and reads it back. [unchecked: the pin tool verifies its own post] [unchecked: no check exists yet that the comment links the full video]
  - The frame is vertical and the clip runs 3 minutes or less. (derived) — Proof: the frame and duration read from the rendered file. [check: vertical-short]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: DEBATE_PODCAST — Debate and long two-person podcast

- Status: released
- Includes: A long two-person recording with peer or adversarial framing, published to the podcast feed as well as YouTube.
- Thumbnail: Describe the podcast thumbnail in words or point at your thumbnail style file.
- Must-have:
  - Minimal editing that still loses no kept word. (derived) — Proof: the cut gate on the master. [unchecked: a lost kept word is heard by the cut gate before the render, with no check on the rendered bytes]
  - The podcast audio is mastered for the feed and publishing it is human-gated. (derived) — Proof: the audio step is done and the host's go precedes the feed leg. [human: the host's go before the feed leg]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: VOICE_POST_VIDEO — Video of a post in the author's own voice

- Status: released
- Includes: A video of one of the author's own posts, the post's exact words read in the author's voice (a recording or a voice clone), with animated visuals.
- Route: `skills/VideoEssay/Intents/Voice.md`
- Thumbnail: Describe the look in words or point at your thumbnail style file.
- Must-have:
  - The narration is the post's words and nothing else, apart from any logged pointer sentence. (derived) — Proof: the script lint and the speech word-error check. [check: voice-wer]
  - A cloned voice is disclosed in the description and through the platform's synthetic-content setting. (derived) — Proof: the upload read-back shows the flag. [human: the host sets the synthetic-content setting] [unchecked: no check exists yet: the upload reads the setting back but does not refuse when it comes back unset]
  - The video goes up private; going public is a separate decision. (derived) — Proof: the human gate. [gate: LIFEOS/TOOLS/YouTubeUpload.test.ts — a public or unlisted upload created anything but private] [human: going public is the host's call]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: DA_EXPLAINER — Assistant-narrated explainer

- Status: released
- Includes: A short explainer of a post, idea or feature narrated by the digital assistant, never by the author.
- Route: `skills/VideoEssay/Intents/Explainer.md`
- Thumbnail: Describe the look in words or point at your thumbnail style file.
- Must-have:
  - The narration says once that an AI is narrating and invents no position the source does not take. (derived) — Proof: the description carries the disclosure and the script lint passes. [gate: skills/VideoEssay/Tools/Describe.test.ts — an explainer description without its disclosure] [check: script-intent]
  - The rendered length is within 15% of the requested length. (derived) — Proof: the render duration against the script target. [check: script-length]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: ARGUED_ESSAY — Argued video essay

- Status: released
- Includes: A video essay narrated by the digital assistant that argues a stance on supplied content.
- Route: `skills/VideoEssay/Intents/Full.md`
- Thumbnail: Describe the look in words or point at your thumbnail style file.
- Must-have:
  - The author reads the essay before any render. (derived) — Proof: the human checkpoint at the essay and its thesis. [human: the author reads the essay and its thesis before any render]
  - Every quote is verbatim and attributed to the right speaker. (derived) — Proof: the essay lint against the source transcript. [gate: skills/VideoEssay/Tools/EssayLint.test.ts — a quote not verbatim in the source, or one without its speaker]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: PRODUCT_FILM — Product film

- Status: released
- Includes: A short code-built film of a real product, narrated or cut to music: launch, release, capability or fast video.
- Route: `skills/HyperFrames/Intents/LaunchVideo.md`, `skills/HyperFrames/Intents/CapabilityVideo.md`, `skills/HyperFrames/Intents/FastVideo.md`
- Thumbnail: None: a film ships a poster frame.
- Must-have:
  - Every product shot is a real capture of the real product, and no shot borrows another feature's screen. (derived) — Proof: the shot list's asset checks and the narration-match check. [gate: skills/Assay/Tools/NarrationMatch.test.ts — a shot whose picture does not match its words]
  - Nothing is claimed beyond the brief's proof. (derived) — Proof: the plan check against the brief's facts. [unchecked: the plan check refuses a claim beyond the brief]
  - Nothing is posted by this route. (derived) — Proof: the human gate. [human: posting is a separate ask]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: TEASER — Teaser of a paid or long video

- Status: released
- Includes: A public teaser: a spoken intro, the opening stretch of the full video cut at a deliberate point, and an end card pointing at the full video.
- Thumbnail: Describe the look in words or point at your thumbnail style file.
- Must-have:
  - Nothing is on screen that the author would not put on public YouTube. (derived) — Proof: the PII gate on the assembled file and frames read from every flagged span. [check: pii] [human: the author rules on borderline findings]
  - The spoken price, title and destination are true. (derived) — Proof: each checked against the live source before rendering. [unchecked: price, title and destination are checked against the live source by hand]
  - It ships only on the author's explicit go, private first and read back before public. (derived) — Proof: the human gate and the upload read-back. [gate: LIFEOS/TOOLS/YouTubeUpload.test.ts — a public or unlisted upload created anything but private] [human: the author's go]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: STORY_FILM — Story film

- Status: review-only
- Includes: A narrated animated film made from a story file. It never publishes.
- Route: `skills/StoryFilm/Intents/Full.md`, `skills/StoryFilm/Intents/Produce.md`
- Thumbnail: None: the film never leaves review.
- Must-have:
  - The same faces and places appear first frame to last. (derived) — Proof: a viewer's review of the review sheets. [human: a viewer's review of the review sheets]
  - The storyboard is reviewed before any painting is made. (derived) — Proof: the storyboard checkpoint. [gate: skills/StoryFilm/Tools/StoryboardLint.test.ts — a storyboard with a missing beat, an unknown ref or an unknown motion] [human: the storyboard checkpoint]
- Evidence:
  - (sample count, duration, cadence and example video ids go here)

## TYPE: OFF_CHANNEL_ANIMATION — One-off animation (off the channel)

- Status: review-only
- Includes: An animation made on HyperFrames for something other than the channel: a slide, an explainer for a page, a system film, a screen tour, a generated-content short. It is handed to the principal and never uploaded; a film of a product meant for the channel is a PRODUCT_FILM.
- Route: `skills/HyperFrames/Intents/ContentToAnimation.md`, `skills/HyperFrames/Intents/GeneratedContentVideo.md`, `skills/HyperFrames/Intents/ScreenTour.md`, `skills/HyperFrames/Intents/SystemFilm.md`
- Thumbnail: none: the animation never leaves review, so it has no thumbnail.
- Must-have:
  - Nothing from these routes is uploaded to the channel. (derived) — Proof: the release gate refuses a review-only type at upload and publish. [gate: LIFEOS/TOOLS/lib/ProofReceipt.test.ts — a review-only type at upload or publish]
  - The picture moves and changes the way the house rules ask of any animation. (derived) — Proof: the video eval set's motion checks, which no HyperFrames intent may switch off. [check: motion-share, visual-cadence]
  - Nothing reaches the principal unchecked. (derived) — Proof: the hand-off goes through `Deliver.ts` after critique and Proof. [gate: skills/ArtDirection/Tools/Deliver.test.ts — a hand-off with no passing Proof receipt]
- Evidence:
  - Listed so every video a route makes has a type: the release gates refuse an untyped receipt.

