---
version: 1.0.16.4
---

# Helm — the LifeOS Terminal (Optional)

## Overview

**This entire page is optional.** LifeOS runs in any terminal. But if you want the reference setup — the exact terminal LifeOS is run in — it has a name: **Helm**, a configuration layer, never a fork, on one of three terminals:

| Terminal | Install | Sessions, tabs and panes | Status of each Claude session |
|---|---|---|---|
| [Rex](https://www.superlogical.com/rex) (beta) | `install.sh --rex` (Rex itself is installed by you) | Rex keeps them in its own server | An icon and the session's name on each sidebar row (§ Rex session status) |
| [Ghostty](https://ghostty.org) 1.4+ | `install.sh` (the default) | [herdr](https://herdr.dev), running inside Ghostty | herdr's sidebar |
| kitty | `install.sh --kitty` | herdr, running inside kitty | herdr's sidebar, and kitty's own tabs outside herdr |

**Rex is the Helm terminal.** It keeps every session alive in a background server whether a window shows it or not, so it needs no workspace layer, and its sidebar carries each Claude session's status directly. Helm on Rex is three Lua files (`rex/`): the Helm chord set, two floating panes, and an `init.lua` that keeps the launcher's startup prompt flag in Rex's resume rule (so a session started with `k` comes back after a Rex server restart, [Session Restore](../Sessions/SessionRestore.md)) and reads your own `rex.local.lua` last. The status icons come from LifeOS hooks and appear in any Rex, with or without the Helm config.

**Rex is the main system, and you are free to use something else.** Rex is the terminal LifeOS is run in day to day, and Fleet uses it as the session layer on the principal's other machines (`Fleet/FleetSystem.md` § Rex, the session layer). None of it is required. T3 Code, Ghostty or kitty with herdr (both ship here as Helm layers), tmux or a terminal of your own all run LifeOS; what changes is only what that terminal can draw, such as the status row for each session.

Rex is a beta app with no Homebrew cask, so the installer never fetches it, and the plain install stays on Ghostty: Ghostty supplies the window, the Tokyo Night Storm theme, the fonts and the keyboard protocol that carries `cmd` chords to herdr, and herdr owns sessions, tabs, panes and agent state. Kitty is the second fallback, and its remote-control socket also lets LifeOS hooks paint state onto kitty's own tabs outside herdr. All three can sit side by side; § Ghostty and kitty lists what only kitty does.

Since 1.6.0 Helm carries no mux of its own: Helm Deck, kitty session files, the left-sidebar tab bar and pane title bars were removed, because herdr (and now Rex) does each of those jobs.

Helm ships inside LifeOS. There is nothing to clone and nothing else to track: the whole thing lives next to this page.

```
LIFEOS/DOCUMENTATION/Terminal/
├── install.sh                      # one-command install (Ghostty, Rex with --rex, or kitty with --kitty; config link, Helm.app, helm on PATH, herdr config, shell layer, Hammerspoon)
├── bin/helm                        # the `helm` command — doctor, update
├── assets/helm.icns                # Helm.app icon, built from helm.svg (16 and 32px are hand-placed: helm-16.svg, helm-32.svg)
├── herdr/config.toml               # herdr config template — key mirror, sidebar rows, state colours (copied once, then yours)
├── herdr/select-above/             # herdr plugin — closing a session focuses the one above (bun)
├── zsh/lifeos.zsh                  # shell layer — LifeOS aliases, the herdr wrapper, ha, the splash (sourced from ~/.zshrc)
├── zsh/splash.zsh                  # launch card trigger, every new interactive shell (card: LIFEOS/TOOLS/HelmSplash.ts)
├── hammerspoon/lifeos.lua          # optional macOS hotkeys — new session, voice mute, voice mode
├── hammerspoon/helm_keys.lua       # Ghostty: runs kitty's tab, window and split actions for a Helm chord when the focused program is not herdr
├── hammerspoon/ghostty_links.lua   # Ghostty: Cmd+click and plain-click link opening under herdr's mouse grab
├── rex/
│   ├── init.lua                    # the Helm layer for Rex: loads the two files below, then your rex.local.lua
│   ├── keys.lua                    # the Helm chord set on Rex (`rex keymap` prints the merged result)
│   └── floats.lua                  # scratch and lazygit floating panes in the focused directory
├── ghostty/
│   ├── config.ghostty              # the Helm terminal layer — theme, fonts, herdr key handoff
│   ├── KeyProbe.ts                 # proves every Helm chord reaches a program inside Ghostty (bun, Hammerspoon)
│   └── LinkProbe.ts                # proves plain click and Cmd+click open links under herdr (bun, Hammerspoon; needs an unlocked screen)
└── kitty/                          # the alternative layer (install.sh --kitty)
    ├── kitty.conf                  # main config — theme, fonts, herdr passthrough maps, socket
    ├── TabBar.ts                   # hides the kitty tab bar while herdr runs, shows it after (bun)
    ├── tab_bar.py                  # top tab bar for non-herdr windows — tabs share the width evenly
    ├── tokyo-night-storm.conf      # standalone theme file
    ├── cairn_clear_watcher.py      # clears the green "done" tab stamp on view
    └── splash.zsh                  # shim to zsh/splash.zsh, for an older ~/.zshrc line
```

## Install

**Preferred** — one command. Installs Ghostty 1.4+ and a Nerd Font if they're missing, moves any Ghostty config that would override Helm's aside to a dated `.pre-helm` name (it deletes nothing), links the terminal config in as `~/.config/ghostty/config.ghostty`, builds a `Helm.app` wrapper that opens Ghostty from Spotlight and the Dock, and puts `helm` on your PATH:

```bash
bash ~/.claude/LIFEOS/DOCUMENTATION/Terminal/install.sh
```

Because the installer *links* rather than copies, updating LifeOS updates Helm — no separate update step. Run `helm doctor` any time to check the install. The installer is macOS-first: on Linux it expects you to have installed Ghostty 1.4+ yourself, then does everything else.

**On kitty instead:** `bash install.sh --kitty` installs kitty, moves an existing `~/.config/kitty` *directory* aside with a timestamped backup (if it's already a symlink, only the link is repointed and it tells you where it used to point), links the kitty layer in, and points `Helm.app` at kitty. The rest of the install is the same. `--ghostty` is accepted as the same as no flag, for older instructions.

**On Rex:** install [Rex](https://www.superlogical.com/rex) first (it is in beta and not on Homebrew), then `bash install.sh --rex`. It links `rex/` in as `~/.config/rex` (an existing link is repointed and named; a real directory moves aside to a dated `.pre-helm` name), points `Helm.app` at Rex, and skips herdr, its config and its plugin, because Rex keeps sessions itself. Your own chords and actions go in `~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/rex.local.lua`, which `init.lua` reads last, so it can rebind or `rex.unbind` anything. Rex does not watch its config: after an edit run `rex config check`, then reload with `cmd+shift+r`. Run without a flag and the installer prints a note when Rex is already installed.

The LifeOS installer runs this script for you as its `helm` component, part of the default install; run it by hand only to repair or re-link.

Beyond the terminal layer, the script sets up the rest of the reference experience:

| Piece | What the script does | Yours to edit? |
|---|---|---|
| herdr config | Copies `herdr/config.toml` to `~/.config/herdr/config.toml` only when you have none. An existing config is never touched. | Yes, it is a copy |
| Shell layer | Adds one guarded `source` line for `zsh/lifeos.zsh` to `~/.zshrc`: the `lifeos`/`k`/`kr` launchers, `kd`/`km`/`ku` jumps, the `herdr` wrapper, `h`, `ha`, and the splash. It never overrides an alias or function you defined before that line. | Define your own first to keep it |
| Hammerspoon | When Hammerspoon is installed, links `hammerspoon/lifeos.lua` into `~/.hammerspoon/` and adds `pcall(require, "lifeos")` to `init.lua`. Without Hammerspoon it prints the one-line install. | Put your own hotkeys in `init.lua` |

The installer does not install herdr. Get it from [herdr.dev](https://herdr.dev) (0.9 or newer; the key passthrough needs 0.8, the select-above plugin 0.9.0) and run it as an unmodified binary. When herdr is already installed, the installer links the select-above plugin; if you install herdr afterwards, run the installer again. `helm doctor` reports herdr, the plugin, the herdr config, the shell layer and the Hammerspoon link.

**Manual**, if you'd rather not run a script:

```bash
# 1. Ghostty 1.4+ and a Nerd Font.  macOS:
brew install --cask ghostty font-hack-nerd-font
#    Linux: install Ghostty from https://ghostty.org and any Nerd Font
#    (https://www.nerdfonts.com) for the icons.

# 2. Link the config (move any existing ~/.config/ghostty/config aside first: it loads after
#    config.ghostty and would override it)
mkdir -p ~/.config/ghostty
ln -s ~/.claude/LIFEOS/DOCUMENTATION/Terminal/ghostty/config.ghostty ~/.config/ghostty/config.ghostty

# 3. macOS: move Ghostty's Hide menu off cmd+h so cmd+h reaches herdr
defaults write com.mitchellh.ghostty NSUserKeyEquivalents -dict-add "Hide Ghostty" "@~^h"

# 4. Launch Ghostty (or reload with shift+cmd+r inside it)
```

The manual path gives you the same terminal, minus the `Helm.app` wrapper and the `helm` command. By hand on kitty, copy `Terminal/kitty/` to `~/.config/kitty/` instead; its helper scripts reference `~/.config/kitty` by absolute path, so install there rather than at a custom `XDG_CONFIG_HOME`.

## Helm on Rex

Rex names things differently from herdr: a herdr workspace is a Rex session, a herdr tab is a Rex tab, a herdr pane is a Rex pane, and `keys.lua` maps the Helm chords onto them with the same meaning. Each Claude session is a tab, one sidebar row with its status icon on it, inside one Rex session per machine, so Rex draws a single header per machine. `cmd+t` opens a tab in that group and `cmd+n` starts another group; `ctrl+h` and `ctrl+l` walk the rows; `cmd+w` closes a tab without the confirmation card and `cmd+shift+w` closes it after asking; `cmd+k` opens the command palette; `cmd+s` and `ctrl+cmd+g` open scratch and lazygit floats in the focused directory. Keys `keys.lua` does not bind keep Rex's defaults.

`keys.lua` is the chord list, and its comments say why each chord is there. `rex keymap` prints what the running server actually merged, with the file and line each binding came from, so it shows your `rex.local.lua` overrides too.

What stays with Ghostty and kitty: the herdr sidebar rows below, the Hammerspoon `helm_keys.lua` and `ghostty_links.lua` modules, and the kitty tab painting. On Rex, the status hooks write to Rex's own sidebar instead (§ Rex session status).

## Herdr inside Helm

This section applies on Ghostty and kitty; Rex keeps sessions itself (§ Helm on Rex).

[Herdr](https://herdr.dev) is a terminal workspace manager for coding agents: its own sidebar of sessions, agent-state detection, a persistent server. It is where sessions run: every Ghostty window opens straight into herdr (in kitty, run `herdr`), and you work from there. Bare `herdr` launches the TUI or attaches to the server that is already running.

**Herdr is the window onto everything running (2026-10-04).** Its job in LifeOS is to show, without being asked, the live state of whatever work is in flight: a session, a workflow run, an ISA climb, a skill fanning out agents, a delegate. It is a view, never a capability. Thinking stays in the skills and agents that already do it (Council, RedTeam, the second-opinion lanes); herdr only makes their progress visible, and the panes are where the principal can step in. So the rule for any new long-running work is that it reports its state into the sidebar through the shared token path (`report-metadata`, one writer per token, below), and the sidebar shows it without knowing what kind of work it is. Visibility comes with the work, never as a per-skill feature added afterwards. Driving herdr by hand (scripting panes, chaining toasts, babysitting output) is the anti-pattern this rule exists to prevent; the agent that needs those mechanics uses them itself.

The terminal and herdr would both claim the same keys, so the terminal hands them over. On Ghostty the config unbinds every herdr chord outright (§ Ghostty and kitty). On kitty, two pieces make it work:

- **Passthrough maps.** Every chord herdr uses is declared in `kitty.conf` with `--when-focus-on "not var:in_herdr=1"`. While the focused kitty window carries the user var `in_herdr=1`, kitty skips its own mapping and the key reaches herdr, whose `~/.config/herdr/config.toml` binds it. Outside a herdr window the same chord runs the plain kitty action. Each passthrough chord is also declared once with an empty action (`map cmd+n`) *above* its conditional map. kitty keeps its built-in default for a key alongside a conditional map, and that default always matches, so without the empty map `cmd+n` inside herdr opens a kitty OS window (and `cmd+t`, `cmd+w`, `cmd+k`, `cmd+h` run their kitty defaults) instead of reaching herdr. The empty map is the last match inside herdr and passes the key through.

- **The `herdr` shell wrapper** (a zsh function in the shell layer, `zsh/lifeos.zsh`). When it launches a herdr client inside kitty it sets the user var on that window, hides the kitty tab bar (`TabBar.ts hide-on`), runs the real binary, then clears the var and calls `hide-off` on exit. Both calls pass the shell's pid, so with two herdr clients in one kitty instance the bar comes back only when the last one exits, and a bar you hid yourself with `ctrl+cmd+b` stays hidden. Herdr's sidebar is the session list while it runs. Subcommands like `herdr status` are not wrapped.

```zsh
herdr() {
  local ui=0
  case "$1" in
    "") ui=1 ;;
    --session|--remote|--no-session|--handoff) ui=1 ;;
    session) [[ "$2" == attach ]] && ui=1 ;;
  esac
  if (( ui )) && [[ -n "$KITTY_WINDOW_ID" ]] && command -v kitten >/dev/null; then
    local hid=0
    kitten @ set-user-vars --match "id:$KITTY_WINDOW_ID" in_herdr=1 2>/dev/null
    bun ~/.config/kitty/TabBar.ts hide-on $$ >/dev/null 2>&1 && hid=1
    command herdr "$@"; local rc=$?
    kitten @ set-user-vars --match "id:$KITTY_WINDOW_ID" in_herdr= 2>/dev/null
    (( hid )) && bun ~/.config/kitty/TabBar.ts hide-off $$ >/dev/null 2>&1
    return $rc
  fi
  command herdr "$@"
}
```

The herdr side is `herdr/config.toml`, which the installer copies into place: a `[keys]` table matching the chords below (`prefix` stays `ctrl+b`; `prefix+b` toggles herdr's sidebar), `[ui] prompt_new_tab_name = false` so `cmd+n` opens a tab immediately, and the sidebar rows and colours for the tokens LifeOS hooks report. Change a chord there and change its passthrough map in `kitty.conf` too. Needs a herdr that speaks the kitty keyboard protocol (0.8+); `cmd` chords only reach a terminal program through it.

**Sidebar names.** Herdr labels a workspace after the directory it opened in, so sessions launched from home all read `~`. The tab painter has a herdr backend (`hooks/lib/herdr-tabs.ts`): while `HERDR_ENV=1`, every title LifeOS would have put on a kitty tab goes to herdr instead, through `herdr tab rename` and `herdr workspace rename`. Herdr's agents list renders `{workspace} · {tab}`, so the title is split at the pipe: the workspace (the spaces row) takes `{glyph} {SESSION LABEL}` and the herdr tab takes the description. The spaces row is the one surface that shows more than the shared three-word label: up to five words of the session name over up to two lines (2026-09-18). A herdr row never wraps, so `spaceLabelLines` puts the first line on the workspace name and the second on a line-two workspace token, breaking where the two lines come out most even. Line two rides one token, `$name2`, in the colour `config.toml` gives it. `lineTwoTokens` still clears the per-glyph variants older rows were painted with (`$name2_climb`, `$name2_cairn`, and so on), but the painter now passes it no glyph, so only plain `$name2` is ever set and `config.toml` carries no per-glyph line-two rules. Spaces rows keep one blank row between them (`row_gap = 1`); herdr only offers whole rows, and zero read too cramped under two-line titles. The kitty tab, the status line and Pulse keep three words. Only a pane in the workspace's first tab names the workspace; a second session in the same workspace keeps the whole title on its own tab and never renames the row. The hidden kitty tab is left alone. Details: `../Pulse/TerminalTabs.md` § Terminal Compatibility.

**What each row says.** The two panes answer different questions, and neither may carry a fact that reads the same on every row. Spaces rows are the WORK: a state band in the state's colour straight above the name (red a block or an error, orange a question or something for the principal to do, blue running, green done; exactly one `$band_*` token is set), the session name over its two lines, the work state (`● Working: 05:04 (12m)`, `✓ Done`, `⏳ needs you 6m`, one `$st_*` or `$wait*` token), the ISA's criterion progress, and `$project`, the codebase the session is in, cleared for a session sitting in LifeOS or at home so the row gives the space back. The sidebar uses session-specific information so each row describes the work associated with it. Agents rows are the WORKER: herdr's display agent names the carrier family (`Opus`) while the session works alone, and the running delegates (read back from the plugin's `$agents` token) while any are running; `$model` beside it carries the effort alone so the two never print the same word, and `$workers` names the codex legs sent down with Worker.ts, each with the lane it runs on (`→ Astra · Sol ×2`). Claude Code's own agent panel shows subagents, so the agents rows carry no `$agents` line since 2026-10-11. That lane spelling comes from `agentLaneTag` in `hooks/lib/route-label.ts`, the same function the band's roster uses, so a delegate reads identically in both places and an OpenAI worker is visible wherever it is named. The statusline writes the display agent, `$model` and `$ctx`; `PromptProcessing.hook.ts` and `TabState.hook.ts` write the state band, the work-state tokens (`$band_*`, `$st_*`, `$wait*`) and `$open` at turn start and end (through `reportHerdrTurnStart` and `reportHerdrTurnEnd` in `hooks/lib/herdr-tabs.ts`), `reportHerdrDoing` in the same file is the writer for `$doing` (no hook calls it since `PreToolGuard.hook.ts` was deleted 2026-10-24, so that row stays empty until one does), and `CodexProgress.ts` writes `$workers`; the tab painter writes the spaces tokens. One writer per token, always.

**Sidebar width.** Herdr has no key or mouse gesture that resizes the sidebar (checked against the 0.9.0 config reference); `prefix+b` only collapses and expands it. The width is `[ui] sidebar_width` and `sidebar_max_width` in `config.toml`, applied with `herdr server reload-config`, which restarts no panes. The sidebar starts at `sidebar_width` and grows to fit workspace names up to `sidebar_max_width`. Herdr's defaults are 26 and 36; a wider pair such as 33 and 48 gives two-line session titles room, and the arithmetic below uses 33. Agent rows clip at the sidebar edge, so they use a wider sidebar on their own. Spaces rows do not: `spaceLabelLines` breaks each title line at `SPACE_LINE_MAX` in `hooks/lib/herdr-tabs.ts`, which `hooks/lib/fit-name.ts` (`herdrSidebarCols`) reads from `sidebar_width` in `config.toml` minus the six columns the state icon and padding take (27 for a width of 33). Changing `sidebar_width` moves the break with it; `sidebar_max_width` does not.

**Closing a session selects the one above.** Herdr focuses the session below when the focused one closes, and has no setting to change that (0.9.0 config reference). The local plugin `herdr/select-above/` hooks `workspace.closed` and focuses the session that sat directly above; closing the top session, or one that was not focused, leaves herdr's choice alone. It covers `cmd+shift+w`, the sidebar and the CLI alike (confirmed on a real close, 2026-10-01). The close event carries the session's position and focus as they stood before the close, which is all the hook needs. `install.sh` links the plugin; by hand it is `herdr plugin link <path to herdr/select-above>`. The hook runs `bun` from the herdr server's PATH.

**Clicking links (kitty).** Herdr holds the mouse grab in every pane, and kitty's default plain-click link opener only fires when nothing has grabbed the mouse, so inside herdr a plain click on a URL did nothing (herdr's own opener is ctrl+click only). `kitty.conf` carries `mouse_map left click grabbed mouse_handle_click link`, which opens the link on a plain click while grabbed. The click still reaches herdr, so pane focus and the sidebar keep working. Cmd, shift and ctrl+shift click open links grabbed or not. If your `~/.config/kitty` is a copy rather than the installer's link, add that line and reload with shift+cmd+r.

## Keyboard shortcuts (Ghostty and kitty, inside herdr)

On Rex the same chords come from `rex/keys.lua` (§ Helm on Rex).

One set of chords. Inside herdr they act on herdr. Every Ghostty window runs herdr, so in Ghostty they always do; in a kitty window without herdr they run the kitty action in the last column.

### Sessions (herdr workspaces)

| Keys | Inside herdr | Outside herdr (kitty) |
|------|--------------|---------------|
| `cmd+t` | New workspace | New kitty tab |
| `cmd+shift+w` | Close workspace | Close kitty OS window |
| `ctrl+h` / `ctrl+l` | Previous / next workspace | Previous / next kitty tab |
| `prefix+shift+w` | Rename workspace | — |
| `cmd+k` or `prefix+g` | Goto picker: jump to any workspace, tab or agent | `cmd+k` focuses the pane above |

### Tabs

| Keys | Inside herdr | Outside herdr (kitty) |
|------|--------------|---------------|
| `cmd+n` | New herdr tab | New kitty OS window |
| `cmd+w` | Close herdr tab | Close kitty tab |
| `cmd+shift+[` / `cmd+shift+]` | Previous / next herdr tab (`ctrl+k` is also previous) | Previous / next kitty tab |
| `ctrl+shift+h` / `ctrl+shift+l` | Move tab left / right | Move kitty tab left / right |

`ctrl+j` stays unbound in herdr because dictation tools commonly claim it system-wide.

### Panes

| Keys | Inside herdr | Outside herdr (kitty) |
|------|--------------|---------------|
| `cmd+shift+l` / `cmd+shift+j` | Split right / down | Kitty split right / down |
| `cmd+h` / `cmd+j` / `cmd+l` | Focus left / down / right | Focus the neighboring kitty pane |
| `prefix+k` | Focus up (`cmd+k` is the goto picker) | — |
| `ctrl+cmd+h/j/k/l` | Resize the focused pane | Resize the focused kitty pane |

### Terminal-level

These never pass through to herdr.

| Keys | Action |
|------|--------|
| `shift+cmd+r` | Reload the terminal config (Ghostty or kitty) |
| `shift+enter` | Literal newline (multi-line prompts) |
| `ctrl+enter` | Accept zsh autosuggestion |
| `ctrl+cmd+b` | Kitty only: hide / show the kitty tab bar |
| `cmd+shift+n` | Kitty only: new kitty tab running your DA launch alias (`k` by default — edit to match yours) |
| `ctrl+t` | Kitty only: next kitty tab |

## The kitty tab bar (kitty only)

A kitty window where herdr is not running shows a top tab strip (`tab_bar_edge top`, `tab_bar_style custom`). `tab_bar.py` makes the tabs share the full window width evenly: few tabs get long titles, many tabs shrink, recomputed on every redraw. With LifeOS tab-title hooks active (see [Terminal Tab State](../Pulse/TerminalTabs.md)) those tabs carry live session state.

`TabBar.ts` hides and shows the bar over kitty's remote-control socket, with no config edit and no reload. It has four commands: `hide` (the `ctrl+cmd+b` toggle), `hide-on <pid>` and `hide-off <pid>` (the pair the herdr wrapper calls, which track the running herdr clients by shell pid and drop any whose shell has died), and `reset`. State persists per kitty instance in `~/.cache/kitty-tabbar-state-<KITTY_PID>.json`. It needs [bun](https://bun.sh).

Two kitty 0.48.2 quirks shape it. A bare `load-config` kills the bar, so every apply carries an explicit `tab_bar_edge` override. Setting `tab_title_max_length` in the conf breaks bar rendering on reload, so leave it out.

## Splash — the launch card

Every new shell in Ghostty or kitty prints Helm's launch card, centred to the pane. Its main piece is a block HELM banner sized to the screen: up to 62% of the pane's columns and a third of its rows, so it is seven rows on a laptop pane and grows to fifteen or more on a large display. It is built on the LifeOS logo's grid: the logo's ascent climbs in from the left in muted royal, navy and pale blues, its tallest column is the H's left stem, and E, L and M follow as solid letters half a block apart, in a quiet steel-blue to lavender with a dim scanline through each row, ending on an underscore cursor in the Helm cursor colour, the one bright mark on the card. Under it, a blank row apart, sit the tagline and a short panel: the agents herdr is running (working, done, idle), the workspace, tab and pane counts, and up to two workspaces agents are working in with their ISA progress. Last are the terminal, herdr and Helm versions and the 24-hour time.

The card is about the terminal and what is working in it. The LifeOS banner that opens a session (`k`, `LIFEOS/TOOLS/Banner.ts`) is about the life: it carries the DA and the LifeOS versions and counts. Neither repeats the other.

Everything is read at run time from the install, and anything missing drops off the card, so a machine without herdr running shows the banner, the versions and the date. It renders in about 70 ms, reading herdr through its CLI, with a short reveal on a pane tall enough to redraw in place: the blocks rise into place in climb order, up the ascent and on through H E L M, each flashing pale and settling to its colour, with the scanlines and the cursor landing last, as the panel writes in. The panel stays a fixed seven rows at most whatever the banner's size; panes narrower than about 50 columns drop the banner and keep the panel with H E L M as text.

`zsh/splash.zsh` decides when it prints and `LIFEOS/TOOLS/HelmSplash.ts` draws it. It prints in every new interactive shell, so each new herdr pane, tab or workspace shows it. A new Ghostty window that reattaches to a running herdr session starts no shell, so it shows the session as it was. It never prints in a non-interactive shell or a `zsh -c` wrapper, which is what Ghostty's own `command` line runs.

The shell layer sources it. `kitty/splash.zsh` is a shim so an older `source ~/.config/kitty/splash.zsh` line still works; a shell that sources both prints one card. `HELM_SPLASH=0` turns it off, and `HELM_SPLASH_BG=#rrggbb` sets the ground colour the hairlines and scanlines fade into for a theme other than Tokyo Night Storm. Preview any width with `bun LIFEOS/TOOLS/HelmSplash.ts --width 120 --static`.

## Shell layer

`zsh/lifeos.zsh` is the LifeOS part of a shell rc file, kept in one sourced file so a LifeOS update reaches it. It sets `LIFEOS_DIR`, the launch aliases (`lifeos`, short `k`, `kr` to resume), jumps into the tree (`kd`, `km` for MEMORY, `ku` for USER), the `herdr` wrapper and `h`, `ha` to attach a herdr session safely from any window, and the splash. Every alias and function is guarded, so one you defined before the source line wins.

It deliberately does not load secrets. Sourcing `~/.claude/.env` from an rc file exports every key to every process the shell starts, including each agent and its subprocesses; LifeOS tools load the keys they need themselves (`LIFEOS/TOOLS/Secrets.ts`).

## Hammerspoon

[Hammerspoon](https://www.hammerspoon.org) is recommended on macOS: it gives LifeOS system-wide hotkeys no terminal can. Install it with `brew install --cask hammerspoon`, grant it Accessibility (System Settings → Privacy & Security), then run the Helm installer, which links `hammerspoon/lifeos.lua` and adds `pcall(require, "lifeos")` to your `init.lua`.

| Hotkey | What it does |
|---|---|
| `cmd+shift+k` | New LifeOS session: brings Helm forward, `cmd+t` (a herdr session when herdr has focus), types the launch command |
| `cmd+ctrl+k` | The same, then starts dictation when the [Dictation](../Dictation/DictationSystem.md) module is loaded |
| `f18` | The same as `cmd+ctrl+k`, for a foot pedal or macro key that sends F18 |
| `cmd+shift+m` | Mute or unmute the DA's voice through Pulse (`/voice/mute`), for calls and recordings |
| `cmd+shift+v` | Toggle [voice mode](../VoiceMode/VoiceMode.md) in the focused session (only while Ghostty or kitty is frontmost) |

Set `LIFEOS_LAUNCH = "k"` (or any command) in `init.lua` before the require to change what a new session types. The new-session hotkeys always open the session in `LIFEOS_TERMINAL` (`"ghostty"` by default, or `"kitty"`), whichever terminal is in front; the voice-mode hotkey is live in either. The Dictation setup adds its own module (Right Ctrl+J) the same way; see [Setup/Dictation.md](../Setup/Dictation.md).

## Rex session status

In Rex, with or without the Helm config, each Claude session's row in the sidebar opens with an icon. The icon says how far along the work is and what it needs from you. Each icon has its own shape as well as colour, so none is told apart by colour alone.

Anything in colour needs you and its shape says what kind; a question's colour is how serious the wait is. Nothing that waits on you is ever green: a finished turn that leaves you a question or asks for a go-ahead is orange (2026-12-09; the green question of 2026-12-01 is retired).

| Icon | Means | Your move |
|---|---|---|
| 🔴? | A decision with stakes: an open item marked 🚨 (security, money, private data, a deploy, delete or send) | Read carefully |
| ❌ | Stopped: the turn failed and nothing moves until it is restarted | Restart |
| ✋ | Approval: a tool call waits on approve or deny | Two-second answer |
| 🟠? | Waiting on you: a question asked mid-task, any open item (marked ⛔ or not), or a closer that asks for your answer or go-ahead, on finished work or not | Answer |
| ⚙️ | Working, in the session or in its background agents; once the answer declares the asked work done, a background task still listed (a dev server, say) no longer holds this, but an agent or teammate still working always does, however the answer is worded (2026-12-02) | Nothing |
| ✅ | Done: nothing open, or only a next step offered | Nothing |

After the icon (and a 🔊 on the row whose session spoke the latest voice note) comes the session's full name in its own case, cut at a whole word to fit the sidebar. The icon and name sit on the row itself, as the Rex tab label, beside Rex's own agent icon. Claude sessions on one machine are tabs of one Rex session, so one header names the machine and no header sits between rows; `cmd+t` and the new-session chords open a tab there, and `ctrl+h` / `ctrl+l` walk the rows. The status hooks write all of it (`hooks/lib/rex-status.ts`), and the icon set and its meanings are defined in one table there. Rex draws a tab label as plain text, so coloured custom symbols and names that wrap onto a second line wait on Rex itself.

## LifeOS integration

On Ghostty, LifeOS reaches the session through herdr alone: every title, colour and state token goes to the herdr sidebar. On kitty, two lines in `kitty.conf` also wire kitty's own tabs into LifeOS:

- Kitty remote control is off in the shipped config. For tab painting, opt in with `socket-only` and place the socket in an owner-only directory as described in [Terminal tabs](../Pulse/TerminalTabs.md).
- `watcher ~/.config/kitty/cairn_clear_watcher.py` — when a run completes, hooks paint the tab green; the watcher clears that "unread" stamp the first time you focus the tab.

Both degrade gracefully: without LifeOS running, they do nothing. Inside herdr the same state goes to herdr's sidebar instead (see Sidebar names above).

## Theme

Tokyo Night Storm with a purple selection and cursor. The palette is inline in `config.ghostty`; personal touches (a different `background` colour, a background image and how strongly it shows, shaders, a font size) go in `~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/ghostty.local`, which the Helm config reads last. Ghostty draws the image over the `background` colour at `background-image-opacity`, so a darker colour needs a higher image opacity to show the same amount of picture. An image is steadier than window transparency (`background-opacity` below 1), which shows whatever wallpaper or window sits behind the terminal. On kitty the same palette is inline in `kitty.conf` with a custom blue active-tab (`#1244B3`); `tokyo-night-storm.conf` is the standalone copy, and a background image goes in `CUSTOMIZATIONS/HELM/kitty.local.conf`.

## Ghostty and kitty

Ghostty 1.4 is the default install, the terminal Helm uses when Rex is not installed. Kitty is the alternative (`install.sh --kitty`); both can be installed side by side, and the Hammerspoon hotkeys open new sessions in Ghostty unless `LIFEOS_TERMINAL` says kitty.

The script installs Ghostty through Homebrew when it is missing and refuses anything older than 1.4. It links `ghostty/config.ghostty` to `~/.config/ghostty/config.ghostty`. Ghostty reads several config files and a later one overrides an earlier one, so the script moves the legacy `~/.config/ghostty/config` and both macOS Application Support files aside to a dated `.pre-helm` name. It deletes nothing. Your own settings (background image, shaders, font) go in `~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/ghostty.local`, which the Helm config reads last.

**The key handoff works differently.** Ghostty has no per-window conditional keybinds, so there is no `in_herdr` switch. The config unbinds every chord herdr uses, and Ghostty passes them to herdr through the kitty keyboard protocol. macOS binds `cmd+h` to Hide at the menu level, before any keybind sees it, so the script moves Ghostty's Hide to `ctrl+opt+cmd+h` (`NSUserKeyEquivalents`). The other half of kitty's switch is `hammerspoon/helm_keys.lua`: while Ghostty is in front, it asks Ghostty (AppleScript) for the focused terminal's foreground process, and when that is not herdr it takes the chord and runs the same action kitty runs outside herdr (`cmd+w` closes the tab, so the last one closes the window; `cmd+n` a new window, `cmd+t` a new tab, `cmd+shift+l`/`cmd+shift+j` splits, and the rest of the table). kitty's `ctrl+shift` window keys (`ctrl+shift+n` new window, `ctrl+shift+t` new tab, `ctrl+shift+w` close) run everywhere, as in kitty, and the plain kitty_mod keys (copy, paste, font size, scrolling) are Ghostty keybinds. Tabs, windows and splits these keys open run a plain zsh, as kitty's do. A window Ghostty opens itself (launch, its menu) still goes straight into herdr through the config's `command` (dropping any inherited `HERDR_*`, which would make herdr refuse as nested); closing herdr closes the window, and a Mac with no herdr gets a plain zsh. The Hammerspoon new-session hotkeys press Cmd+T before typing the launch, even on a cold start, so they open a new herdr session instead of typing into the one herdr had focused. Change a chord in `herdr/config.toml` and add its unbind here too. Ghostty spells some defaults with the printed key (`super+shift+[`), and an unbind only clears the spelling it names.

`bun ghostty/KeyProbe.ts` proves the handoff. It opens Ghostty with the Helm config alone, runs a key logger that turns on the kitty keyboard protocol the way herdr does, posts every chord from `herdr/config.toml` to that Ghostty process through Hammerspoon, and checks that each one arrived and that Ghostty did nothing itself. It needs the `hs` CLI. Keys go to the Ghostty pid, never the frontmost app, so it is safe to run while you work.

**What Ghostty does and what only kitty does:**

| Feature | On Ghostty |
|---|---|
| Herdr sidebar: session names, two-line titles, ISA progress, wait timers, agent tokens | ✅ Unchanged; all of it goes through the `herdr` CLI |
| Helm chords inside herdr, `shift+enter`, `ctrl+enter` | ✅ Through the unbinds above; KeyProbe checks all of them |
| Theme, font, padding, clipboard reads ask first | ✅ Same values as `kitty.conf` |
| Hammerspoon new-session, pedal and voice-mode hotkeys | ✅ New sessions open in Ghostty by default; voice mode works in either |
| Tab title and colour painting outside herdr | ❌ No remote-control socket; Ghostty shows the plain terminal title |
| The green "done" tab mark and its watcher | ❌ No watcher API |
| Tab-bar hide while herdr runs | Not needed; the titlebar and tab strip are hidden outright |
| Clicking a link while herdr holds the mouse | ✅ Plain click for web links in a herdr window, Cmd+click for any link, through the Hammerspoon module (see below) |
| `rs` session restore and the kitty-window session identity | ❌ They read `KITTY_*`; inside herdr the server keeps sessions alive anyway |
| The Helm splash card | ✅ In every new shell |
| `cmd+shift+n`, `ctrl+t`, `ctrl+cmd+b` | Kitty-only; inside herdr they have no job |

**Clicking links (Ghostty).** Herdr holds the mouse in every pane. Ghostty 1.4 has no mouse bindings, so it cannot open a link on a plain click while a program holds the mouse, and its own opener then wants Cmd+Shift. The Hammerspoon module `hammerspoon/ghostty_links.lua` fixes that, only while Ghostty is in front. `install.sh` links it beside `lifeos.lua`, which requires it; a hand-written `init.lua` can `require("ghostty_links")`, and it loads once however many files ask.

- Cmd+click and Cmd+hover get Shift added. Ghostty then underlines and opens any link, file links included. `config.ghostty` sets `mouse-shift-capture = never` so no pane app can take Shift away.
- A plain single click becomes Ctrl+click when the focused Ghostty terminal runs herdr in the foreground (Ghostty's AppleScript `pid of focused terminal`, cached per window). Herdr's own opener then opens an http or https link; with no link under the pointer herdr replays the click, so focus, drag selection and the sidebar behave as before. Ghostty shows its context menu on Ctrl+click only when no program holds the mouse (`menu(for:)` checks `mouseCaptured`), and herdr always holds it, so the change is safe exactly where it applies. Every other window, double and triple clicks, and a herdr config with `mouse_capture = false` keep plain clicks. The 2026-10-28 version keyed on herdr running anywhere, so plain windows popped Ghostty's menu (Paste, Split Right, Close Split).
- The cost: herdr counts a double click only after a plain first click, so double-click word selection in a herdr pane no longer fires. Drag to select still works.

`bun ghostty/LinkProbe.ts` checks the clicks on an unlocked screen: a plain window (plain click unchanged, Cmd and Cmd+Shift open the link, no menu) and an isolated herdr session (plain click on a web link opens it through a stub `open`, plain click off a link opens nothing, no menu). Hammerspoon launches its windows, because a Ghostty started from a sandboxed agent shell cannot run its program. It needs real clicks, so it stops when the screen is locked.

Herdr asks before closing a workspace (`ui.confirm_close`, on by default). Inside Ghostty, Return answers that dialog with its default No. Escape did not cancel it in the 2026-10-27 test, although Ghostty sends a correct `ESC[27u`; whether kitty behaves the same is unchecked.

`helm doctor` reports the Ghostty version, the config link, any config file that overrides it, and the Hide remap. It checks the kitty layer only when kitty is set up, and otherwise prints a note.

## Upgrading from a Helm with Deck

If your `~/.config/kitty` is a copy rather than the installer's link, it still has the old pieces. Delete `deck.conf`, `deck/`, `sessions/` and `tab_refit_watcher.py`, and replace `kitty.conf`, `TabBar.ts` and `tab_bar.py` with the current files. Projects you kept as kitty session files become herdr workspaces.
