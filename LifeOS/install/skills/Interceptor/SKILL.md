---
name: Interceptor
evals:
  manual:
    reason: "real-browser verification requires inspecting the requested page or native app state in its actual session"
    falsifier: "the screenshot or inspected state fails to show the requested behavior, route, visual result, or browser-side evidence"
metadata:
  short-description: "Drive real-browser and macOS UI through DOM/AX handles; verify deploys, debug pages, inspect traffic, and complete logins. Pixel-only work: ComputerUse."
description: Real Chrome plus macOS Computer Use from inside the browser, real sessions; mandatory for visual deploy verification. USE WHEN verify deploy, confirm UI, screenshot verification, debug web, visual check, animation bug, console errors, JS errors, network traffic, HAR export, blank-page debug, what is happening on the page, authenticated page, reproduce bug, drive native app. NOT FOR pixel-only GUI work (ComputerUse), crawling (Research fetch ladder), scraping (Research through treg).
version: 4.0.5.17
---

# Interceptor

**Contents:** Ideal State · Intent Routing · Data & Config · Gotchas · Examples

Drives the real Chrome test profile and native macOS apps through the `interceptor` CLI and guarded wrappers.

## Ideal State

- Every browser action ran in the pinned test context after that run's preflight exited 0; the operator's Default profile, windows and focus are untouched, and a gate failure ends the run instead of falling back.
- Browser work the operator would otherwise do by hand (open, click, fill, log in) was driven by the agent, up to the single step that needs a secret it does not hold or an OAuth or consent screen, where the operator sees the client, scopes and account and approves.
- Every "verified", "works" or "fixed" claim cites evidence from the real page or app: a structured read, console and network state, and a `Tools/Capture.sh` screenshot that was read; motion and lifecycle claims come from `Tools/Viewport.ts` or a ScrubFlow gallery.
- A capture request gets one screenshot per width it names, and with no width named one per screen the principal reads on (`Tools/Viewport.ts shot` with no `--width`: the devices in `INTERCEPTOR_VIEWPORT_DEVICES`, touch ones laid out as touch), each read back and confirmed to be the requested page, and every element the request names is reported present or absent.
- A page called verified or live was judged as a whole at each width: overlapping, clipped or misplaced layout (cards over the header, a cut-off top) fails the claim even when the requested element is present.
- A fine-detail claim (logo, glyph, icon, hands) rests on a `Tools/Zoom.ts` crop of the full-resolution capture, never a downscaled view.
- When Interceptor could not deliver evidence, the report says verification was not captured; it never substitutes `screencapture`, `osascript` or file existence for visual evidence.
- Native-app work leaves the frontmost app unchanged, shown by `frontmost` before and after, and the tabs a run opened in the test profile are closed when it ends.

## Intent Routing

Before an intent runs, load its bundle:
`bun "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/LIFEOS/TOOLS/ContextLoad.ts" Interceptor load BUNDLE`

Follow every requirement it returns; guide paths are relative to the skill root. Reload after compaction or a source change. Any truncation warning means the load failed, even if the `END CONTEXTLOAD` marker survived.

`list` shows sections and bundles; `search "query"` searches them, and a failed search proves nothing. If the loader fails, read `References/CompleteGuide.md` and the intent directly; never proceed on a partial load.

| Task | Bundle |
|---|---|
| Browser reads, interaction, or screenshot verification | `verify` |
| Motion, responsive behavior, or hidden-tab issues | `motion` |
| Native macOS application operations | `native` |
| Installation, platform troubleshooting, delegation, or a task no bundle fits or you are unsure of | `full` |

| Intent | Trigger | File |
|---|---|---|
| **LaunchTestProfile** | "test profile", "launch test profile", "isolated browser", "start interceptor-test" | `Intents/LaunchTestProfile.md` |
| **VerifyDeploy** | "verify deploy", "check deploy", "confirm deploy", "deploy verification" | `Intents/VerifyDeploy.md` |
| **ScrubFlow** | "scrub flow", "motion bug", "animation jank", "flicker" | `Intents/ScrubFlow.md` |
| **Reproduce** | "reproduce", "reproduce bug", "debug page", "check page", "blank screen" | `Intents/Reproduce.md` |
| **TestForm** | "test form", "fill form", "form test", "check form" | `Intents/TestForm.md` |
| **RecordFlow** | "record flow", "record workflow", "capture flow", "monitor start" | `Intents/RecordFlow.md` |
| **ReplayFlow** | "replay flow", "replay", "regression check", "run flow" | `Intents/ReplayFlow.md` |
| **Update** | "update", "check version", "install bridge", "enable computer use" | `Intents/Update.md` |

Other tasks follow the vendor's guide under `/Library/Application Support/Interceptor/skills/`, read after `References/VendorGuides.md`, which wins where they differ.

| Task | Vendor guide |
|---|---|
| Read a page, extract values, SPA state | `interceptor-browser/workflows/read-and-extract.md` |
| Compare facts across several pages | `interceptor-browser/workflows/multi-page-compare.md` |
| Canva, Docs, Slides, canvas-rendered editors | `interceptor-browser/workflows/drive-rich-editor.md` |
| Override or fail a request (XHR, fetch) | `interceptor-browser/workflows/override-xhr.md` |
| Screenshot sized for a vision model | `interceptor-browser/workflows/screenshot-for-vlm.md` |
| Capture or drive a background app | `interceptor-macos/workflows/capture-backgrounded-app.md`, `drive-backgrounded-app.md` |
| Open a URL in a named app, Apple Events | `interceptor-macos/workflows/dispatch-apple-event.md` |
| Read an app's accessibility tree | `interceptor-macos/workflows/read-ax-tree.md` |
| Record and replay a native Mac flow | `interceptor-macos/workflows/record-and-replay-mac-flow.md` |
| Site rejects synthetic input (isTrusted) | `interceptor-macos/workflows/trusted-input-gate.md` |
| Create, clone or snapshot a VM | `interceptor-macos/workflows/vm-lifecycle.md` |

| File | Read when |
|---|---|
| `References/CompleteGuide.md` | the doctrine behind every bundle: gates, isolation, install modes, key rules, gotchas |
| `interceptor help --all` | the per-verb CLI listing (`help <verb>` for one, `manifest` for JSON) |
| `References/VendorGuides.md` | before any vendor guide: our overrides |
| `References/UpdateRecovery.md` | an Update step fails its check |
| `References/LinuxFlatpak.md` | a Linux install whose browser is a Flatpak |
| `Setup.md` | first-time setup (program, test profile, extension, preferences.env) |
| `Flows/` | saved browser flows (RecordFlow, ReplayFlow) |

## Data & Config

User customizations live at `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/` ($CLAUDE_CONFIG_DIR or ~/.claude); anything there overrides the defaults, and its `preferences.env` (template `preferences.env.example`) sets `INTERCEPTOR_TEST_CONTEXT_ID`, the pinned test context. Secrets stay outside this skill.

First-time setup: [Setup.md](Setup.md).

## Gotchas

Every browser intent starts with this preflight (exit codes: `References/CompleteGuide.md` § Preflight Isolation Gate):

```bash
source "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env"
bash "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/Interceptor/Tools/EnsureTestProfile.sh"
```

A non-zero exit ends the run; surface its message verbatim. Never fall back to raw screenshots or focus-changing OS commands. Every browser verb passes `--context` with the pinned id (literal, or `$INTERCEPTOR_TEST_CONTEXT_ID` in a command that sources `preferences.env` first). No hook checks this; the rule is yours to follow (CompleteGuide § Isolation Doctrine).

One browser, one window. Work in tabs of the test profile's one window (`open`, `tab new`, `--group`); never `interceptor window new`, which a native deny rule refuses. The base window keeps the size and spot in `INTERCEPTOR_TEST_WINDOW_BOUNDS`; nothing raises or focuses it, and the only resize is a `Viewport.ts` run on a Fleet machine making its headless test window taller for a phone width, then putting it back. Probes and shots at any width go through `Tools/Viewport.ts`, which zooms a tab in that window (never a window of its own; an unreachable width exits 13) and puts back the showing tab and zoom on exit. A run sent to a Fleet machine (`--host`, `INTERCEPTOR_VIEWPORT_HOST`, or by default an unattended run on an install with a Fleet roster) uses that machine's test browser instead; `INTERCEPTOR_VIEWPORT_HOST=local` keeps it here.

A `Viewport.ts shot` without `--pixel` (and every `--full` shot) is a DOM re-render (html-to-image), not the painted page. It writes each box's measured size inline and lays the text out again, so text that fits on the live page can come back cut short ("Ab…", "Gam…") or wrapped onto its neighbour. A review of what the page looks like reads `--pixel` frames, scrolled with `--before 'window.scrollTo(0,N)'` for content below the viewport. DOM shots are for content checks only.

## Examples

```
User: "Verify http://localhost:31337/review renders at 1440 and 390 widths"
→ VerifyDeploy, after `ContextLoad.ts Interceptor load verify` and the preflight
→ One read-back screenshot per width plus page state; every verb carried `--context <id>`
```
