# AudioListen.ts — an independent pair of ears

GPT-6.3 Astra hears audio natively. This tool hands it a batch of clips, each with its own question, and returns one verdict per clip from the set you allow. It runs on the codex subscription (`Worker.ts astra --mode ask`, read-only), so a listen has no per-token charge and no OpenAI API key reaches it.

```bash
bun skills/Assay/Tools/AudioListen.ts ask <audio-file> "<question>" --verdicts yes,no [--json]
```

From code: `listen(clips, verdicts, { context })` with `clips = [{ id, file, ask }]`. Exit 0 ok, 2 usage, 3 the listener failed or skipped a clip.

- A reply that skips a clip, answers one twice or invents a verdict is an error, never a partial answer.
- Clips are copied into a fresh folder as `clip-<id>.<ext>`, so the model never sees a source path, and the folder is removed when the run ends.
- Each clip can run up to 20 minutes. Batch short clips into one call: one run took 35 seconds for 20 clips.
- Video is not on the subscription lane yet; Astra's `video_read` needs the API key (ModelProfiles § Astra).
- A stumble sweep (`STUMBLE_CONTEXT`, `stumbleAsk`, `sweepWindows`, `parseStumbles`) has the listener hear whole stretches and name each stumble as `<second>s “<words>”`. The cut step, its measurement and the video check all use it, so they hear the same way.
- Assay ISA F-listen.
