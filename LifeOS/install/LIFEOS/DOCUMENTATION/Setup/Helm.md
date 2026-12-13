---
version: 1.0.1.2
---

# Helm setup

Optional terminal configuration. Full documentation: [Terminal/Helm.md](../Terminal/Helm.md).

## What it does

Helm is the LifeOS config layer on a terminal. Rex is the Helm terminal: if you have Rex (a beta app you install yourself), `bash install.sh --rex` links the Rex layer as `~/.config/rex`, points `Helm.app` at Rex and skips herdr, and your own chords go in `~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/rex.local.lua`. Running the script without a flag selects Ghostty. For kitty use `--kitty`. Both alternatives use herdr for workspaces. LifeOS also runs without Helm.

## Fill in

Nothing under `LIFEOS/USER/` is required. The files you can customize depend on the terminal and keyboard layer you choose.

| File | Created by | What you might change |
|---|---|---|
| `~/.config/herdr/config.toml` | copied from `LIFEOS/DOCUMENTATION/Terminal/herdr/config.toml` when absent | Key chords (change the matching unbind in `ghostty/config.ghostty` too, and the passthrough map in `kitty.conf` if you use kitty), sidebar width, colours |
| `~/.zshrc` | one guarded `source` line for `Terminal/zsh/lifeos.zsh` | Define your own alias or function before that line to override one |
| `~/.hammerspoon/init.lua` | one `pcall(require, "lifeos")` line | `LIFEOS_LAUNCH = "k"` before the require changes what a new session types; `LIFEOS_TERMINAL = "kitty"` (or `"rex"`, `"ghostty"`) sends new sessions there; unset, Helm on Rex uses Rex |
| `~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/ghostty.local` | you, when you want one | Background colour, background image and its opacity, shaders, font size; the Helm Ghostty config reads it last |

To install or repair by hand:

```bash
bash ~/.claude/LIFEOS/DOCUMENTATION/Terminal/install.sh --rex
```

Only for Ghostty or kitty, install herdr yourself from https://herdr.dev (0.9 or newer), then run the script again so it links the herdr plugin. For optional Hammerspoon hotkeys, `brew install --cask hammerspoon`, grant it Accessibility, then run the script again.

## Accounts and secrets

No account and no secret. The shell layer never sources `~/.claude/.env`; keep secrets out of your rc file, because anything sourced there reaches every process the shell starts.

## Prove it works

```bash
helm doctor
```

Every line reads `✓` or `note:`; a `✗` line names the missing piece and the fix. On Rex, check the config link and `rex config check` result, then look for the session name and status icon in the Rex sidebar. On Ghostty, open `Helm.app`, run `herdr`, and press `cmd+t`: a new herdr session opens, and its sidebar row fills in with the session name once LifeOS starts in it.
