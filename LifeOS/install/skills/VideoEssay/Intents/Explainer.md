# Explainer

Any source (a blog post, an idea, a feature, a page) plus a length becomes a short explainer video narrated by the DA. Script and Produce prepare the video, thumbnail and description locally for delivery or an optional private upload.

## Ideal State

- `Script.json` records the requested length as `targetMinutes`. The rendered `Out/essay.mp4` stays within ±15% of that target. Estimate pacing using the configured narration voice and include chapter holds.
- `Essay.md` exists with `kind: explainer`, `title`, `thesis` (one paragraph that could open the YouTube description), `source`, and one section, `## The Argument`, the narration; `bun Tools/EssayLint.ts --run <slug>` exits 0 on it.
- The narration covers the source, not a slice of it: every major claim or section of the source has a beat, in the source's order, so a viewer who never reads it comes away with its whole argument; a post's own examples, metaphors and diagrams carry the explanation where the post has them.
- The narration is first person as the DA explaining the author's work ("{{PRINCIPAL_NAME}} argues…" in the author's terms, never the DA claiming the author's view as its own), says once that an AI is narrating, invents no position the source does not take, and treats anyone the source disagrees with as fairly as the source does.
- Every visual is directed from meaning, as in `Intents/Script.md`: `Meaning.ts` ran and its review passed before `Script.json` was written, a post's own images and page appear as `screenshot` or `scroll` beats where they carry the point, and the beat count fits the length (about one beat per 8–15 s), with ScriptLint passing; `--require-classes` names only the classes the source actually supports, said in the report.
- Production meets the render and delivery checks in `Intents/Produce.md`: the DA's configured ElevenLabs voice with word timings, the presence layer, `Out/verify.json` all green, the review sheets read, and the mp4 delivered through `Deliver.ts` after a passing critique and Proof. Check a contact sheet of `Assets/*.png` before build and replace captures that show error pages, cookie walls or blank tiles.
- When the source hands the reader something to copy (a prompt, a command, code, a config block), the narration says once, where it reaches that item, that the full item is in the video description ("The full prompt is in the video description."), the picture shows its card ("Full Prompt", "In the Description") on that sentence, and `Out/description.md` carries the item in full, verbatim, under its heading (`copyHeading` in `Lib.ts`), as `Intents/Voice.md` states for a voice run; a viewer cannot copy from a video. The sentence goes in `Script.json` `added` with its reason, and ScriptLint refuses an added entry that is not a pointer sentence or is not spoken word for word (`addedSpokenProblems`).
- The description carries `EXPLAINER_DISCLOSURE` and "Explaining: <source>" (`Describe.ts`), never the essay's "Responding to".
- Deliver `essay.mp4`, `thumbnail.jpg` and `description.md` locally. Use `Tools/Thumbnail.ts` for the DA house style, with the source post's header image as `thumbnail.background` in `Script.json` when present. The title must read on the 320 px proof, and the q85 JPEG must be at most 2 MB. Use `Tools/Describe.ts` for the disclosure and actual chapter times. For YouTube, use the channel's configured description format if available, add relevant corpus links and tags, and verify all description URLs before uploading.
- When the user requests YouTube, use their configured publisher to upload privately with the thumbnail, description and tags. Read back the privacy setting and attachments and report the private watch URL. If there is no configured publisher, deliver the local files and report the upload as pending.
- When the user requests an embed (`pv`), use the configured publisher to set the verified video to unlisted. Place the watch URL below the post's header image using the project's supported embed format. Use the project's gated deploy from a clean tree and verify the live embed plays in a browser. Report both URLs. If either publishing integration is unavailable, deliver the files and any watch URL already created, and report the remaining steps as pending.
- The render passed the Assay video eval set (`video-eval`) as `Intents/Produce.md` states it, and the report gives its verdict, its failing or flagged checks and the receipt path.

## Anti-criteria

- No argued essay sections (`Their Claims`, `Where We Agree`, `The Disagreement`) are invented for an explainer, and an explainer never turns into a response or rebuttal; a stance to argue is `Intents/Full.md`.
- Never paraphrases or shortens an item the viewer is told is in the description: the description holds it as the source wrote it.
- Never reads the post verbatim to fill the length; a word-for-word read of the author's post is `Intents/Voice.md`.
- Never exceeds the requested length to fit more in, and never pads to reach it.
- Uploads start private. Set a video to unlisted only for an embed the user requested. Any public release requires a separate user decision.
- No generated thumbnail plate when the source post has a header image, and no SOLO thumbnail with the principal's face on a video the DA narrates.

## Evals

- compiled: the Assay video eval set (`video-eval`, `skills/Assay/Tools/VideoEval.ts`), run by `Run.ts`'s `eval` stage on every render, plus the checks Assay compiles from the Ideal State and Anti-criteria above.

## Inputs

- The source: a post (`.md` path or URL), a URL, a file, or the idea or feature in the user's words (saved verbatim as `Source/notes.md`). "Our latest blog post" resolves to the newest published post in the blog project named in `LIFEOS/USER/PROJECTS.md`, read in full from its source file.
- The length, and whether the ask includes YouTube.

## Tool contract

```bash
bun ~/.claude/skills/VideoEssay/Tools/Intake.ts --run <slug> --file <post.md>    # or --url <url>; an idea: --file Source/notes.md
bun ~/.claude/skills/VideoEssay/Tools/EssayLint.ts --run <slug>                  # kind: explainer; no --source (there are no opposing quotes)
bun ~/.claude/skills/VideoEssay/Tools/Meaning.ts --run <slug>                    # before Script.json
bun ~/.claude/skills/VideoEssay/Tools/ScriptLint.ts --run <slug> --require-classes <the classes the source supports>
bun ~/.claude/skills/VideoEssay/Tools/Run.ts --run <slug>                        # Produce, in the background
bun ~/.claude/skills/VideoEssay/Tools/Thumbnail.ts --run <slug> --bg <post header image>   # or Script.json thumbnail.background; Run.ts's thumbnail stage reads the same field
```

Follow `Intents/Produce.md` § Tool contract for critique, Proof and `Deliver.ts`. Use `bun "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/VideoEssay/Tools/Describe.ts" --run <slug> --verify` to verify `Out/description.md`. Apply the publishing steps above only when requested and configured.

## Output format

Open with the verified watch URL if uploaded, or the Downloads path, and the delivered length against the target. Include the thesis, verification summary (checks green, WER, loudness), eval verdict and flags, critique median, thumbnail and description paths, and any pending checks or publishing steps.

## Examples

```
User: "make a 2-minute explainer of our latest blog post and upload it private to YouTube"
→ newest post read in full; Essay.md (kind: explainer, ~300 words, every section of the post covered)
→ Meaning → Script.json (targetMinutes 2, the post's diagrams as screenshot beats) → Run.ts → verify green, critique passed, delivered
→ thumbnail on the post's header image and description delivered; configured private upload read back and URL reported, or upload marked pending
```
