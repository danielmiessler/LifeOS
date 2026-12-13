# Statusline

The LifeOS status line, rendered by one Bun process. It replaced the 4,118-line bash script (`d4b212f2f:LIFEOS/LIFEOS_StatusLine.sh`), which is now a thin shim that execs `Render.ts`, so settings, the installer and the tests keep their entry point.

## Shape

- `Render.ts`: reads Claude Code's statusline JSON on stdin, builds one typed `State` (`State.ts`), admits the render (`Admission.ts`), draws every registered section into a `Frame`, clips it to the pane and promotes the finished frame (`Frame.ts`), then exits.
- `Registry.ts` with `registry/Middle.ts` and `registry/Bottom.ts`: the one table of rows. Each row declares the cache files it reads and its TTL.
- `sections/`: one module per row or chip. `producers/`: typed views over the caches, plus the refresh jobs.
- Width: every row fits the pane on its own line. Informational rows list their forms fullest first and draw the first that fits (`fit()` in `Width.ts`), so a wide pane shows everything and a narrow one drops detail instead of wrapping; content caps at 100 columns (`LIFEOS_STATUSLINE_MAX_WIDTH`, 0 for the full pane) and is centered in a wider pane (`LIFEOS_STATUSLINE_ALIGN=left` turns that off). Width picks the shape: the header wraps onto two lines, then three, before it drops the place, weather or tide, and a pane under 80 columns gets the phone set (header, session, current state, context, models, cosmos, quote; no subscription, money, WORK, INPUTS, version or load-fix rows, and no divider rules) (`LIFEOS_STATUSLINE_COMPACT=1` or `0` forces either). Height picks how much: the row budget is the pane's lines less max(8, 35%) of them, 70% on a phone (no blank spacer row there either), and a taller frame drops whole rows by their registry `priority`, lowest first, except that a row with a `fallback` form (the usage block with the open SubRouter collapsed) draws that shorter form before it is dropped (`fitRows()` in `Width.ts`), so a short pane of any width keeps its layout instead of falling to two lines.
- `fast/`: `statusline-fast`, a small Rust binary the shim runs first. Most runs change nothing (the transcript and every wake input are older than a frame under 30 seconds old, the pane is the same size; a LifeOS root relocated by `CLAUDE_CONFIG_DIR` or `CLAUDE_PLUGIN_ROOT` always goes to Bun), and `Admission.enter()` replays the cached frame; the binary makes that same decision from the same files in ~3 ms instead of Bun's ~50 ms of boot, and hands every other run, with its stdin, to `Render.ts` by exec. It draws nothing itself, so every row still has one implementation. The shim runs the binary only while `statusline-fast.proven` is newer than the binary and every file in `fast/sources` (the Rust source and the TypeScript it mirrors). Until then, and in any install without the test or the binary, Bun renders every run. A file the binary comes to mirror goes in `fast/sources`.
- CONTEXT row (`sections/Context.ts`, `producers/Startup.ts`): tokens in context over the model's whole window (`594K/1M 59.4%`), with the bar filled on that same scale. Claude Code reports `used_percentage` against the configured auto-compact window, so the row takes the tokens from `current_usage` (or scales the percentage back) and never shows that figure as it arrives. The orange marker is a third of the window, where the danger zone starts; the red marker is where auto-compaction starts (`autoCompactWindow`, the model's `modelSettings` entry, or `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), two thirds when none is set.
- Speech chip (`sections/Ultracode.ts`, the mode chips' VOICE place): `🎤 VOICE` in voice mode, `🔇 MUTED` or `📞 SILENT ON CALL` while the voice is silenced, and nothing for a session that answers in text. The rule (`speechStanding`) and the mute reader live in `TOOLS/VoiceMode.ts`, where the voice hook's policy and the voice server read them too. Its wake inputs are the voice-mode folder (turning voice mode off deletes the session's file, which only the folder's time shows), the mute file and the phone-call flag; the end of a call deletes the flag, so that one can show up to 30 seconds late.
- `Cache.ts`: the one cache API (parsed reads, atomic writes, TTLs from one clock). `Ansi.ts`, `Width.ts`, `Time.ts`, `UsageMeter.ts`, `ContextBar.ts`: shared helpers.

## Colour

Theme colours are the terminal's own palette slots (`T` in `Ansi.ts`: SGR 30–37 and 90–97, dim where a quieter shade is needed), never fixed RGB, so the statusline draws in whatever theme the terminal runs with no separate theme configuration. Signal colours keep fixed RGB because the colour is the meaning: the context bar, usage meters and their levels, ratings, alerts, the load-size bands, the model ladder's effort and lane colours, and the row tint bands. The SubRouter and Fleet block (`TOOLS/StatusLinePool.ts`) follows the same rule (SubRouter ISA ISC-222).

## Refresh

A render only reads caches; with every cache fresh it starts no process and makes no fetch. Shared data is refreshed by the `statusline-refresh` Workflow every minute (`Refresh.ts`). The herdr sidebar report runs from the same refresher: the render records each pane's values and herdr socket in a want file only when they change, and `Refresh.ts` reports changed panes, renews every pane every 300 seconds so herdr's 10-minute tokens never lapse, and prunes panes idle for 15 minutes. Why: Claude Code shows the line only when the command exits and cancels a run still going at the next update, and nothing here may detach.

## One statusline, two halves

The line is one system drawn by TypeScript and admitted by Rust, and every change keeps the two in step:

- A change to what a row draws is TypeScript only; the binary never draws.
- An input that changes between turns while the transcript stays still (a background hook's result, like the docs chip's MicroIntegrity file or the doctrine mark's `MEMORY/STATE/doctrine-mark/<session>.json`) is declared `wake:<root-relative path>` in its section's `inputs` and listed in `fast/wake`. Both `Admission.enter()` and `statusline-fast` read that one file, so a new wake input needs no Rust change.
- Every file the binary mirrors is in `fast/sources`, so until the proof job passes again, Bun renders every run and a disagreeing binary is never served.

## Checks

- Run the renderer by hand only with an isolated `XDG_CACHE_HOME`.
