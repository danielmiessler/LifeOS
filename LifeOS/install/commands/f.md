---
name: f
description: Two meanings by position. A message that is only "f", "f on" or "f off" (or "/f") is fast mode for this session, through the built-in /fast. "f" as one of a request's shortcut words ("uc ut p3 f") sends the work to the fleet. "ff" and "fff" stay parallel levels 2 and 3.
argument-hint: "[on|off]"
version: 4.1.2.1
---

# f — Fast mode, or send to the fleet

`/f` turns fast mode on for this session only; `/f off` turns it off. It is no longer a parallel level: `p` is level 1, and `ff` and `fff` stay levels 2 and 3 (see `/p`).

The LifeOSHooks plugin answers `/f` itself: it runs the built-in `/fast on` (or `/fast off`) for this session and prints one line. `settings.json` carries `fastModePerSessionOptIn: true`, so the change stays in this session. A bare `f`, `f on` or `f off` typed at the prompt does the same: the plugin queues `/fast` and adds a `FAST-TOGGLE:` line, and the reply is one line confirming it. When this file reaches the model, the plugin is not loaded, and the fallback is the built-in itself: tell the principal in one line to type `/fast on` (or `/fast off` for `off`), or `/f`, and do nothing else.

Use the session command to enable fast mode. Persisting `fastMode` in settings applies it to later sessions and can incur ongoing usage charges.

## `f` among other words: send to the fleet

When `f` is one of several shortcut or request words (`uc ut p3 f`, `f fix the flaky tests`, `p3 f`), it means send the work to the fleet. The plugin's fast toggle only fires on a message that is `f`, `f on` or `f off` and nothing else, so the two never collide. It composes with the level and depth shortcuts: `p3` still sets how hard the work splits, and `f` says where the split parts run.

**Done looks like:** every part of the work that a Fleet machine or skiff can run ran there, spread across the idle machines, and the answer names which machine ran what. Parts that can't leave this Mac ran here, each with its reason in one line. What leaves is only what Fleet's own payload rules allow: never `.env`, a credential-named file, or a USER or MEMORY path.

**What goes where** (mechanics: `LIFEOS/DOCUMENTATION/Fleet/FleetSystem.md`):

- **Codex and Claude Code worker runs** (astra, opus, sonnet builds and audits; sol only when {{PRINCIPAL_NAME}} names it): `bun LIFEOS/TOOLS/Worker.ts <lane> --host auto --cwd <task folder>`, one task folder per part, so the lease spreads them across machines. The Google lanes (neon, carbon) refuse `--host` because their key never leaves this Mac, so they run here. Gemini 4 Argon is retired.
- **Batch jobs** (many independent units of one command): the Fleet job loop (`bun LIFEOS/FLEET/Fleet.ts`), one unit per item.
- **A heavy command in a project checkout** (a test suite, a build, a scan): `bun LIFEOS/TOOLS/MachineLoad.ts heavy --fleet -- <command>`, which copies the checkout minus everything git ignores and every credential-named file, runs it in the box sandbox and streams the output and exit code back (Fleet ISA F30). Since 2026-12-13 `heavy` does this by default, whatever the load (Fleet ISA ISC-1545); `--fleet` is still accepted.
- **One isolated command**: `fleet skiff run`, a throwaway VM struck afterwards.
- **Page checks in a browser**: `Viewport.ts <verb> --host fleet`, headless on a free machine's own Chrome for Testing, so the test window here stays free.
- **Stays here**: anything that needs the USER tree or the private trees beyond a system-tree `bun test` (which `heavy` may send, Fleet ISA ISC-1506), secrets, this Mac's signed-in sessions, the Interceptor test window's compositor (`--pixel` captures), or a local-only server the fleet can't reach.

When `fleet check` shows no machine that qualifies, the work runs here and the answer says so with the refusal's reason; it never waits on the fleet.

The status line shows it: `f` lights the session row's FLEET chip, and every run the work places on a machine shows there with its machine, what it runs and its age, its machine marked in the Fleet area (Fleet ISA F27).
