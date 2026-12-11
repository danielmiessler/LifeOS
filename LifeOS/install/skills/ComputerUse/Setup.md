# ComputerUse

Status: test -f ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md && echo ok · required for the vision leg

## What it does

ComputerUse is the front door for driving your Mac. Anything with a handle (a web page, an accessibility element, a command line, an API) goes to the Interceptor skill. Only pixel-only work, such as a canvas or an app with no scripting, goes to the vision leg, Claude acting through Interceptor's bridge. Every vision run is supervised by `Tools/Run.ts` under a deny list, step and time caps, and a verifier command whose exit code alone decides pass or fail. Routing to Interceptor needs none of the setup below; only the vision leg does.

## Fill in

A `Config.md` at `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md` (under `$CLAUDE_CONFIG_DIR`, else `~/.claude`). Copy it from `skills/ComputerUse/Config.example.md`. Without the file the runner refuses to start a vision run (exit 2), so write it before your first run; empty deny lists in a file you wrote are accepted. One `key: value` line each, lists comma-separated, unknown keys ignored. Smallest useful example, with made-up app names:

```
deny_running: ExamplePasswordManager, Keychain Access
deny_visible: Messages, ExampleChat, Mail
deny_domains: bank.example, brokerage.example
step_cap: 60
wall_clock_seconds: 600
```

| Field | Meaning |
|---|---|
| `deny_running` | Apps that must not be running at all during a vision run (credential stores). |
| `deny_visible` | Communications apps (messaging, mail) a run may never target. One open beside the target is fine. |
| `deny_domains` | Browser tab hosts that block the run, matched by hostname suffix. |
| `step_cap`, `wall_clock_seconds`, `poll_ms` | Run limits the runner enforces. Defaults 60, 600 and 1000. A step is a completed computer-use tool call, which can bundle several actions; the wall clock is the hard bound. |
| `focus_on_shortcut`, `focus_off_shortcut` | Names of macOS Shortcuts that turn a Focus mode on and off around a run, so banners stay out of the frames. Optional. |

Install the pieces the vision leg depends on:

- Interceptor, working. The runner refuses to start (exit 4) when its preflight fails.
- The `claude` command, logged in.
- macOS Accessibility permission for Interceptor's bridge (the runner refuses with exit 4 without it) and Screen Recording for its window screenshots. Only you can grant these, in System Settings.

## Accounts and secrets

No keys in `~/.claude/.env`. The vision leg uses your Claude subscription; its child process runs without any `ANTHROPIC_API_KEY` or auth token in its environment.

## Prove it works

```bash
cd ~/.claude && bun skills/ComputerUse/Tools/Run.ts --dry-run --app TextEdit
grep -nE '^(deny_running|deny_visible|deny_domains):' ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md
```

Success: the dry run reads your `Config.md`, checks the deny list and Interceptor, and prints `dry-run: would spawn bun run .../ClaudeLeg.ts --app TextEdit ...` with the target app in it, then exits 0 without starting anything. If it prints `refused: deny list` followed by app names, a credential app is running, the run targets a communications app, or a finance tab is open: quit the credential app, pick a different target, or close the tab, then run it again. `refused: Interceptor preflight failed` means Interceptor is not healthy. The second command prints your deny lines. For a live end-to-end check, run `bun skills/ComputerUse/Tools/Probe.ts --app TextEdit` from `~/.claude` with TextEdit open on a window: it types a line and saves `cu-probe.txt` in Downloads, and it controls your screen while it runs.
