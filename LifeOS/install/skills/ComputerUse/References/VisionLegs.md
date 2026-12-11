# Vision leg

How the one vision leg, Claude, is spawned and confined. It runs under the shared `supervise()` in `Tools/Run.ts` described in `SKILL.md` § The supervised run; this file holds only what is specific to the leg.

## Claude leg

- `Tools/ClaudeLeg.ts`, spawned by `Run.ts`. Each step: screenshot the target app's window through the bridge, ask `claude --print` for one JSON action, run it as `interceptor macos <verb> --app <target>`. The accessibility verbs `fill` and `press` first look the element up, then act on it with `interceptor macos act`.
- The model has no shell, no MCP, no settings: `--tools Read --restricted --safe-mode --strict-mcp-config`, Read confined to that step's screenshot directory. Unknown verbs end the run.
- Subscription billing: the child's env drops `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and `CLAUDECODE`, mirroring `LIFEOS/TOOLS/Inference.ts`.
- Its actions are bridge verbs chosen by Claude's vision, not Anthropic's trained computer-use tool format (that lives in the desktop app and the API).
- Screenshot pixels map to global points via the window frame from `Tools/WindowBounds.ts` (CoreGraphics, read-only).
