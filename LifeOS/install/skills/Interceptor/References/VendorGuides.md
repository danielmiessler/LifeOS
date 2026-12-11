# Vendor guides: what we override

**Contents:** Safety overrides · Where the vendor guide is out of date · Details the vendor guides lack

The Interceptor package installs its own task guides under `/Library/Application Support/Interceptor/skills/` (`interceptor`, `interceptor-browser`, `interceptor-macos`, `interceptor-ios`, `interceptor-research`). SKILL.md routes the tasks we have no intent for to those guides. Read this file before following any of them: where a vendor guide and this file disagree, this file wins, and every rule in SKILL.md and `CompleteGuide.md` still applies. Checked against CLI 2.1.12 on 2026-11-19; when a flag below disagrees with `interceptor help <verb>` on a newer build, the help text wins.

Never run `interceptor skills adopt`. It links the vendor guides in as separate skills, which would load their rules without these overrides.

## Safety overrides

- **One window.** The vendor `interceptor` and `interceptor-browser` SKILL.md recommend `interceptor window new` for pages that need a real paint. We never open a window (a native deny rule refuses it); use a tab in the test window, `interceptor tab keepalive <id>`, or `Tools/Viewport.ts`.
- **No raw screenshots.** `interceptor-browser/workflows/screenshot-for-vlm.md` uses `interceptor screenshot --save --format webp --target-max-long-edge 1568`. Capture through `Tools/Capture.sh` and size or crop the result with `Tools/Zoom.ts` (`--budget` defaults to 1568; `--x --y --w --h` crop). `Capture.sh` takes only `<url>|--current`, `--full`, `--pixel`, `--scale 1-4`, `--out` and `--allow-unchecked`: any other flag exits 2, and a blank or near-uniform frame exits 12. `--current` finds only a page this session opened, so `open <url>` first.
- **Payment pages and human-verification gates stop the run.** `interceptor-macos/workflows/trusted-input-gate.md` lists banking and payment pages as a reason for OS-level input, and `clear-human-verification-gate.md` clicks through CAPTCHA and Turnstile widgets. We do neither: on a banking, payment or card-entry page, or a human-verification challenge, stop and report, and the principal completes that step. `--trusted` is never used to get past either.
- **`--trusted`, never `--os`.** `--os` is the deprecated alias the vendor guides still use. A `--trusted` call follows whatever app is frontmost, so check `interceptor macos frontmost` immediately before each one.
- **Never raise an app.** Where a background app reads empty, read it a second time, then report that its window needs to be uncovered. No `app activate`, no brief raise and restore. (The vendor guides agree; our older intents did not.)

## Where the vendor guide is out of date

- `macos tree --filter` takes `interactive|all`; there is no `labels` filter (`read-ax-tree.md`, `macos/references/command-catalog.md`).
- `macos monitor` subcommands `tail`, `pause` and `stop` take the session as `--sid <sid>`; only `export <sid>` is positional. Input Monitoring is not required for a native recording; if keystrokes are missing from a trace, `--tap` selects the event-tap fallback.
- `macos vm start` waits with `--wait-for-agent`; there is no `--wait-for-vsock`. VM state lives in `~/Library/Application Support/Interceptor/vms/` (override: `INTERCEPTOR_VM_STATE_DIR`), not under the working directory.
- `scene text` takes no ref (`scene text`, `scene text --with-html`, the second for Docs only). `scene cursor-to <x> <y>` moves the cursor, and `scene hit` names the object at a point. Ids for `scene render <id>` come from `scene list`.
- `macos trust` reports camelCase keys (`accessibility`, `screenRecording`, `microphone`, `speechRecognition`) and no `inputMonitoring` field.
- A request override set with `override` is dropped by a navigation or reload.

## Details the vendor guides lack

- **Clear overrides on every exit.** Before the first `override`, install `trap 'interceptor override clear --context "$INTERCEPTOR_TEST_CONTEXT_ID"' EXIT`, so a crashed run cannot leave a rewritten response behind. A response with `Cache-Control: max-age` can survive a query rewrite; reload with a `?cb=<timestamp>` cache-buster.
- **A delivered keystroke is not a landed one.** After typing into a background app, read `macos value <ref>` before sending again; never repeat input blind. A non-numeric `--window` is an error, and two same-titled background windows are refused as ambiguous.
- **Scoped text includes hidden text.** `read e<ref> --text-only` uses `textContent`, so it returns `display:none` text that a page-level read leaves out.
- **Native screenshots have no region.** `macos screenshot` takes `--window <id>` but no `--region`; crop the saved file with `Tools/Zoom.ts`.
- **`headers add` applies to every request from the whole test profile, every tab and every site, and `headers remove <name>` does not undo it.** `remove` adds a rule that strips the header, so after `headers add User-Agent …` then `headers remove User-Agent` every request went out with no user agent at all; only `headers clear` restored it (checked against an echo page, 2026-12-01). Set a header rule only for the length of one run, under a lock, and end it with `headers clear`.
