---
version: 1.0.1.1
last_updated: 2026-11-29
last_updated_by: da
convention: lifeos-freshness-v1
---

# Computer Use

## What it is

Computer Use is the single front door (`skills/ComputerUse`) for driving desktop apps and browsers on macOS.

Nearly all real computer-use work runs through Interceptor (`skills/Interceptor`). Interceptor drives the real Chrome test profile and native macOS apps through accessibility handles, in the background, without changing focus. Under the Constitution (The Climb), Interceptor is also the only sanctioned verification path.

When a native macOS app exposes no usable handle and can only be operated from pixels, the ComputerUse skill routes that step to a supervised vision leg instead, and that leg acts through Interceptor's bridge too.

Principal-specific data and the deny list live in `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md`.

## Routing table

| Task or step | Route | Escalation |
|---|---|---|
| Task with a handle (DOM, accessibility element, CLI, API) | Interceptor (`skills/Interceptor`) | Two Interceptor failures on one step escalate that step to the vision leg |
| Pixel-only native macOS app with no handle | Vision leg | Nothing escalates back to Interceptor |
| Verification and evidence collection | Interceptor (`skills/Interceptor`) | Never escalates to the vision leg |

Escalation is strictly one-way. Two Interceptor failures on a single step escalate that step to the vision leg, and nothing escalates in the other direction. Verification and evidence checks always stay on Interceptor.

## The supervised run

Vision runs execute through `skills/ComputerUse/Tools/Run.ts supervise`. Supervision enforces the safety gates, bounds, and independent pass/fail decision in code:

- Refuses headless runs.
- Requires an independent verifier before starting.
- Runs a deny scan before launch against `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md`, refusing the run while a credential app is running, when the run targets a communications app, or while a finance-domain tab is open. A communications app open beside the target does not block, because the vision leg captures only the target's window.
- Runs a live watcher during execution that kills the run if a denied app comes forward.
- Caps each run at 60 steps or 600 seconds.
- Decides pass or fail through a read-back by Interceptor or a CLI tool after execution finishes.

The acting model never grades itself.

## The vision leg

When a step has no handle, `Run.ts supervise` drives a pixel-only native macOS app through one vision leg. It never drives a browser.

The leg is a tool-less Claude model that takes a screenshot of the target app's window and returns one JSON action per turn. Each returned action executes through Interceptor's bridge, scoped to the named target app. The model holds no tools of its own, so it can do nothing the bridge call does not do.

## One actuator

Interceptor's bridge is the only thing on the machine that turns a model's decision into a click, a keystroke or a screen read. No second vendor's computer-use service is part of the system, because each one is a separate program holding its own screen and input permissions, and each is one more thing an injected instruction can steer.

Three things hold that:

- The ComputerUse skill has no other path: its one vision leg acts through the bridge.
- The Codex mount (`LIFEOS/CODEX/Mount.ts`) sets OpenAI's bundled `computer-use`, `unified-computer-use` and `browser` plugins to disabled in Codex's config on every mount, since the Codex desktop app writes them enabled.
- The Fleet install carries Interceptor on every machine with a build, and its `one-actuator` piece keeps the same three plugins disabled in each machine's Codex config (`../Fleet/FleetSystem.md`).

On Fleet machines Interceptor is the browser install: the CLI, the daemon, the extension and a headless test browser. The macOS bridge that drives native apps is installed only where a person has granted it Accessibility and Screen Recording at the screen.

## What it writes

Computer Use writes two kinds of records:

- Run records stored under the principal's USER skill directory (`LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/`).
- Replay events appended to the shared Replay record (`../Replay/ReplaySystem.md`).

## How it is measured

Computer Use is measured in three ways:

- `bun` tests covering routing, supervision checks, and runner behavior.
- The Probe, which runs live checks against the skill's execution path.
- Recorded results per app, tracking pass and failure counts across runs.

## Current state

Coverage and supported paths

- A passing editor probe covers that editor scenario. Validate pixel-only interactions against the full task before relying on them.
- The OpenAI computer-use leg is retired.
- The vision leg passes the TextEdit probe live. It fills dialog fields and presses labelled buttons through accessibility, because posted keystrokes do not reach a Save sheet.
- Computer Use cannot run while the Mac is locked, because macOS blocks synthetic input on a locked screen.

Today, Interceptor does nearly all reliable computer-use work, and pixel-only vision runs are not yet dependable.

## Related

- Interceptor skill (`skills/Interceptor`): drives the real Chrome test profile and native macOS apps through accessibility handles, and is the only sanctioned verification path.
- Shortcuts skill (`skills/Shortcuts`): runs macOS Shortcuts when a task does not need direct UI driving.
- Principal config and deny list: `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md`.
