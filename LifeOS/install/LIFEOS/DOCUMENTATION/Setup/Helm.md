---
version: 1.0.1.1
---

# Helm setup

The reference terminal LifeOS was built in. Full documentation: [Terminal/Helm.md](../Terminal/Helm.md).

## What it does

Helm is the LifeOS config layer on a terminal. Rex is the Helm terminal: if you have Rex (a beta app you install yourself), `bash install.sh --rex` links the Rex layer as `~/.config/rex`, points `Helm.app` at Rex and skips herdr, and your own chords go in `~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/rex.local.lua`. Without Rex, Helm is Ghostty with herdr inside it as the workspace layer. The installer's `helm` component sets that up by default: the Ghostty config link, a `Helm.app` wrapper that opens Ghostty, the `helm` command, a herdr config template, the shell layer in `~/.zshrc` (launch aliases, the herdr wrapper, the splash) and, when Hammerspoon is installed, system-wide LifeOS hotkeys. LifeOS runs in any terminal, so T3 Code or anything else you prefer works in place of Rex; Helm is how it looks and works in the reference install, with live session state in the herdr sidebar. Kitty is the alternative terminal: `bash install.sh --kitty` sets up the same layer on kitty.

## Fill in

Nothing under `LIFEOS/USER/` is required. Three files outside LifeOS are yours after the installer creates them:

| File | Created by | What you might change |
|---|---|---|
| `~/.config/herdr/config.toml` | copied from `LIFEOS/DOCUMENTATION/Terminal/herdr/config.toml` when absent | Key chords (change the matching unbind in `ghostty/config.ghostty` too, and the passthrough map in `kitty.conf` if you use kitty), sidebar width, colours |
| `~/.zshrc` | one guarded `source` line for `Terminal/zsh/lifeos.zsh` | Define your own alias or function before that line to override one |
| `~/.hammerspoon/init.lua` | one `pcall(require, "lifeos")` line | `LIFEOS_LAUNCH = "k"` before the require changes what a new session types; `LIFEOS_TERMINAL = "kitty"` sends new sessions to kitty |
| `~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/ghostty.local` | you, when you want one | Background colour, background image and its opacity, shaders, font size; the Helm Ghostty config reads it last |

To install or repair by hand:

```bash
bash ~/.claude/LIFEOS/DOCUMENTATION/Terminal/install.sh
```

Install herdr yourself from https://herdr.dev (0.9 or newer), then run the script again so it links the herdr plugin. For the hotkeys, `brew install --cask hammerspoon`, grant it Accessibility, then run the script again.

## Accounts and secrets

No account and no secret. The shell layer never sources `~/.claude/.env`; keep secrets out of your rc file, because anything sourced there reaches every process the shell starts.

## Prove it works

```bash
helm doctor
```

Every line reads `✓` or `note:`; a `✗` line names the missing piece and the fix. Then open `Helm.app` (Ghostty), run `herdr`, and press `cmd+t`: a new herdr session opens, and its sidebar row fills in with the session name once LifeOS starts in it.
