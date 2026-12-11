# Voiceover cleaning

**Where it applies:** a LaunchVideo built on a script the principal recorded (`Intents/LaunchVideo.md` Ideal State, "A voiceover is clean before anything is built on it"). A film cut to music has no voiceover and skips this file.

## Tool contract

Voiceover cleaning, in this order:

1. Transcribe the recording and classify edits with AudioEditor. Listen to the proposed cuts and confirm they preserve the intended words before applying them.

   ```bash
   AUDIO=~/.claude/skills/AudioEditor/Tools
   bun "$AUDIO/Transcribe.ts" voiceover.wav --output voiceover.transcript.json
   bun "$AUDIO/Analyze.ts" voiceover.transcript.json --output voiceover.edits.json
   # Review voiceover.edits.json against the recording before applying it.
   bun "$AUDIO/Edit.ts" voiceover.wav voiceover.edits.json --output voiceover.cut.wav
   ```

2. Sweep the whole cut in overlapping 3 s windows transcribed one at a time (`whisper-cli -ng`), and run a Gemini listen pass that asks for every throat-clear, cough, click and false start with timestamps.
3. Cut whatever either pass finds with `AudioEditor/Tools/Edit.ts`, then run `AudioEditor/Tools/BreathTame.ts` and `LoudnessLock.ts --target -14`.
4. Run `AudioEditor/Tools/GateScan.ts` on the result, and on the final encode. Splices leave sample steps that sound like a stutter, so any STEP gets `GateRepair.ts`.
5. Re-derive word times on the clean file and snap each word to its audio onset.

## Gotchas

- **Listen for noise between words.** Transcription and automatic noise detection can both miss throat-clears, especially when the timing ledger absorbs the sound into a neighboring span. Listen to short suspect slices.
- **Transcribe short slices at boundaries.** Transcribe the first and last 5 seconds and 1.5 seconds around every seam separately (`whisper-cli -ng`). Check for edit cues, coughs and false starts.
- **Inspect samples when a splice sounds wrong.** A transcript can miss a sample discontinuity. Use GateScan to find steps and GateRepair to smooth them without changing track length.
