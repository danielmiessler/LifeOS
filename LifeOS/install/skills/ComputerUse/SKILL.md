---
name: ComputerUse
metadata:
  short-description: "Route Mac control to Interceptor for DOM/AX/CLI/API handles or a bounded Claude vision leg for pixel-only GUI work; verify with Interceptor or CLI."
version: 1.0.2.2
evals:
  manual:
    reason: "a pixel-only mission must be checked in the operated app because task completion depends on the requested visible state"
    falsifier: "the reviewer finds the requested state absent, a forbidden action attempted, or the recorded read-back inconsistent with the app"
description: "Front door for driving this Mac: anything with a DOM, AX, CLI, or API handle routes to Interceptor; pixel-only GUI work goes to one vision leg, a tool-less Claude acting through Interceptor's bridge, under a deny list, step caps, and a read-back that decides pass/fail. USE WHEN computer use, drive the computer, control the mac, operate this app for me, do it in the GUI, pixel-only app, no API for this, canvas UI. NOT FOR DOM/AX handles or web verification (Interceptor), scraping (Research: its fetch ladder and treg rows)."
---

# ComputerUse

**Contents:** Ideal State · Intent Routing · The routing table · The supervised run · Data & Config · Gotchas · Examples

One skill routes every computer-use task by a rule you can read, then supervises the run so the vision leg never grades itself, never sees what it must not, and never runs away.

## Ideal State

- Every task is routed by the readable rule before anything runs: verification and anything with a DOM, AX, CLI or API handle go to Interceptor, and only pixel-only work goes to the Claude vision leg.
- A vision run's verdict comes only from its declared verifier, never from the agent's own report, and no run starts without one.
- The vision leg never sees a running credential app, a communications app it was pointed at, or a denied host, never acts outside its allowlisted app, and stops at its step and wall-clock caps.
- Send, buy, delete, publish or confirm happens only when the principal named that exact action, and every refusal is reported rather than worked around.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Drive** | "do this in the GUI", "drive <app>", "computer use for <task>" | `Intents/Drive.md` |
| **Probe** | "is computer use working", "probe the vision leg" | `Intents/Probe.md` |

| File | Read when |
|------|-----------|
| `Config.example.md` | setting up the deny lists, caps and Focus shortcuts in the USER `Config.md` |
| `Setup.md` | first-time setup: the Config.md fields, the `claude` command, permissions, and a dry-run proof |
| `References/VisionLegs.md` | changing or debugging how the Claude leg is spawned and confined: the step loop, its tool restrictions, env drops, pixel-to-point mapping |

## The routing table

| Intent | Handle? | Backend | Why |
|--------|---------|---------|-----|
| verify / evidence | any | **Interceptor**, always | Constitutional №2: Interceptor is the only sanctioned evidence path. No failure count or backend state changes this row. |
| act | yes (DOM, AX element, CLI, API) | **Interceptor** | Deterministic is cheaper, faster, and auditable. |
| act | no | **Claude** vision leg | Pixel-only authoring, canvas UIs, unscripted cross-app GUI flows. |
| act | yes, but 2 Interceptor failures on this step | **Claude** vision leg for that step | Bounded escalation, logged once. Never the reverse direction. |
| any | Interceptor preflight failed | **refused** | A broken evidence path is "tool broken", never "no handle". |

Code: `Tools/Route.ts` (pure, tested). Runner: `Tools/Run.ts`.

## The supervised run

The Claude leg (`Tools/ClaudeLeg.ts`) runs under `supervise()` in `Tools/Run.ts`.

- Refuses on a headless channel (exit 3), on a failed Interceptor preflight (exit 4), without a declared verifier (exit 5), and when the deny list fires (exit 2, naming the app or host).
- Deny list (your `Config.md`): credential-class apps may not be **running**; communications apps may not be a run's **target** (one open beside the target is fine: the leg captures only the target's window); browser tabs on denied hosts block. Enforced before spawn and by a watcher every poll interval during the run.
- Per-run app allowlist (default: the target app alone); the watcher kills the child when the frontmost app leaves it.
- Step cap and wall clock, enforced by the runner. Defaults 60 steps / 10 minutes; override per run. A step is one executed action.
- A missing `Config.md` is refused (exit 2), never run with empty deny lists.
- Optional Focus (Do Not Disturb) on/off Shortcuts wrap the run so banners cannot enter a frame.
- Every exit path, aborts included, runs the declared verifier. The run record's `verdict` is written only from the verifier's exit code; the leg's own report is stored as text (`legReport`) and never counts.
- Voice line before the first action and at finish. No approval gate for the task you named; send, buy, delete, publish are excluded by the step prompt in `Tools/ClaudeLeg.ts` and stop the run.

## Data & Config

User data lives outside the skill: `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md` (deny lists, caps, Focus shortcut names) and `.../runs/` (run records). Template: `Config.example.md`. The public skill ships no app names, hosts, or paths from any installation. First-time setup (config, a proof it works) is in [Setup.md](Setup.md).

## Gotchas

- **bun:ffi corrupts CoreFoundation tagged pointers returned as `ptr` (2026-10-06).** Small CFNumbers and CFStrings on Apple Silicon are tagged pointers with the high bit set; a `ptr` return is a double and loses bits, and the next CF call segfaults. `WindowBounds.ts` declares every CF value return and argument as `u64`.
- **A locked Mac blocks input and Apple Events but not screenshots or window lists (2026-10-06).** Frontmost reads `loginwindow`; `macos script run` and `macos vision` time out; clicks post without effect. Screenshots and CoreGraphics window frames still work, so a dry check passes while a live run cannot. Check `interceptor macos frontmost` before any live mission.
- **The leg drives apps in the background and never brings them frontmost.** Good: the principal's keystrokes never land in the leg's window. Consequence: an allowlist rule that waits for the target to become frontmost kills every run; the watcher arms on first entry, only once the target has been front, and not arming is never an abort. At spawn the front app is whatever the principal was using, so live runs died at spawn before the fix (`Run.ts` arming comment, observed 2026-09-07).
- **Posted keystrokes do not reach a Save sheet; accessibility does (2026-11-29).** `interceptor macos type --app` lands in the document behind the sheet. The sheet's name field and buttons are in the AX tree, so the Claude leg's `fill` sets the focused field's value and `press` presses the one button with that label, both without changing focus.
- **A window left open with the output file's name fools the leg into reporting done (2026-11-29).** The verifier still fails the run. Close stale probe windows before re-running.
- **The leg stops with "no on-screen window" when the target app has no window, and with "is not running" when it is not running.** Give the target a window before the run (open a file into it); a windowless TextEdit process also had to be quit and relaunched.
- **Verifiers share the UI session and can hang.** `shortcuts run` blocks forever while the Mac is locked (`ioreg -n Root -d1 -a` → `CGSSessionScreenIsLocked`), so the runner caps every verifier at 120s and counts a timeout as fail. `shortcuts view` prints nothing for any shortcut on this OS; prove a shortcut by running it with a nonce input.
- `open <signed .shortcut>` produced no import dialog anywhere Interceptor could see (2026-09-05): Shortcuts' AX tree reads empty and `macos vision` timed out on TCC. Do not assume the "Add Shortcut" click path works on every machine; verify with `shortcuts list` after import. The one "Add Shortcut" click is bridge-routed Interceptor (`interceptor macos find "Add Shortcut" --app Shortcuts`, then `act`), never `osascript`.
- `bun test` from the repo root walks the whole tree and can fail with EMFILE on the preload; run this skill's tests from its own directory: `cd skills/ComputerUse && bun test ./Tests`. The ISA's Test Strategy rows do exactly that.
- `interceptor macos inspect` is the visibility source: `isHidden` per app. `interceptor macos windows` lists AX windows even for hidden apps, so it cannot tell hidden from visible. A window on a second display has a negative `y`; it is still visible.
- `~/Library/DoNotDisturb/` is TCC-protected; you cannot read Focus state from bash. Assert Focus through a `Get Current Focus` Shortcut, never the DB.
- A frame can reach the model in the interval before the watcher's kill lands. The deny list bounds exposure; it does not eliminate it. Credential apps must not be running for exactly this reason.

## Examples

**Example 1: pixel-only task**
```
User: "Build a shortcut in Shortcuts.app that echoes its input, call it CU Probe Echo"
→ Route: act, no handle → the Claude leg. Allowlist: Shortcuts. Verifier: `shortcuts run "CU Probe Echo" --input-path /tmp/in.txt | rg -q ping`.
→ Deny scan passes, Focus on, voice line, the leg acts through Interceptor's bridge, watcher polls, verifier runs, record written, Focus off, voice line.
→ "Done: verifier passed (exit 0). Record: runs/2026-09-05T….json"
```

**Example 2: task with a handle**
```
User: "Click the Publish button on the CMS page"
→ Route: act, has handle (DOM) → Interceptor. The vision leg is never spawned.
```

**Example 3: verification**
```
User: "Verify the deploy looks right"
→ Route: verify → Interceptor, regardless of anything else.
```
