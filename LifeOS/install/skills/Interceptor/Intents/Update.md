# Update

**Contents:** Ideal State · Anti-criteria · Inputs · Safety gates · Tool contract · Gotchas

Brings the installed interceptor (CLI, daemon, macOS bridge) to the latest upstream release from its Developer-ID-signed `.pkg`, keeps the browser extension on the Chrome Web Store copy, and proves the whole pipeline works. The full install (browser plus macOS Computer Use) is the default; `Interceptor-Browser-<v>.pkg` skips the bridge.

## Ideal State

- `interceptor --version` reports the newest release from `gh release list -R Hacker-Valley-Media/Interceptor`, and `which -a interceptor` lists exactly one binary, `/usr/local/bin/interceptor`.
- The installed package was the release's own `.pkg`: its SHA-256 matched the release's `SHA256SUMS` and `pkgutil --check-signature` showed `Developer ID Installer: HACKER VALLEY MEDIA, LLC (TPWBZD35WW)`, notarized, before it was installed.
- The extension in the test profile is the Web Store copy: `interceptor contexts --verbose` shows the pinned context with source `store` and ID `gomcpnagjjlhehnkoobkjgnkbleiooed`, and no profile loads an unpacked copy of it.
- The native messaging host manifest Chrome reads (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.interceptor.host.json`) resolves to `/Library/Application Support/Interceptor/com.interceptor.host.json`, and `interceptor diagnose --no-skills-hint` reports no binary split-brain.
- In full mode the bridge runs from `/Applications/interceptor-bridge.app` under `/Library/LaunchAgents/com.interceptor.bridge.plist`, exactly one copy runs and it is launchd's (`Tools/HealBridge.sh` exits 0), `interceptor status` shows it running, and `interceptor macos trust` reads `granted` for Accessibility and Screen Recording.
- The end-to-end check below passes, and the report gives the installed version, the extension version and the `mode:` line.

## Anti-criteria

- No unpacked or locally pinned copy of the extension is loaded beside the store copy; both use the same extension ID, so Chrome keeps one and drops the other.
- No second CLI or daemon earlier on `PATH` (a leftover `/opt/homebrew/bin/interceptor` from an old source build shadows the signed one).
- Never quit or relaunch the operator's Chrome for an update.
- Never `pkill -f interceptor-daemon`, which also kills Chrome's relay daemon; restart the singleton by pid.
- A package whose checksum or signature does not match is never installed.

## Inputs

- Install modes and channels: `References/CompleteGuide.md` § Install Modes. Mode is recorded in `~/.config/interceptor/config.toml`; `interceptor status` echoes the `mode:` line.
- Extension listing: https://chromewebstore.google.com/detail/interceptor/gomcpnagjjlhehnkoobkjgnkbleiooed

## Safety gates

- The bridge security model (local UNIX socket, no socket authentication, TCC grants inherited by every socket client) is in `References/CompleteGuide.md` § Computer Use — macOS Native Helper; read it before a first full install. Multi-user Macs need the socket locked to the user (chmod 700 from a post-start hook).
- `sudo installer` needs the operator's admin password, the one step only they can do. Drive everything else, then hand over that exact command as `! sudo installer -pkg "<path>" -target /` so its output lands in the session.
- Re-granting Accessibility and Screen Recording is the operator's click in System Settings. Open the exact pane first (`interceptor macos trust --walkthrough`).

## Tool contract

### 1. Compare versions

```bash
interceptor --version
gh release list -R Hacker-Valley-Media/Interceptor -L 3
gh release view v<X> -R Hacker-Valley-Media/Interceptor     # read "Behavior changes to know about" before installing
```

### 2. Download and check the package

Download into its own new, empty scratch directory:

```bash
D="<scratch>/interceptor-<X>" && mkdir -p "$D" && cd "$D"
gh release download v<X> -R Hacker-Valley-Media/Interceptor -p "Interceptor-Full-<X>.pkg" -p SHA256SUMS-ALL
rg "Interceptor-Full-<X>.pkg" SHA256SUMS-ALL; shasum -a 256 "Interceptor-Full-<X>.pkg"   # the two hashes must match
pkgutil --check-signature "Interceptor-Full-<X>.pkg" | head -6                          # Developer ID Installer: HACKER VALLEY MEDIA, LLC (TPWBZD35WW), notarized
```

`SHA256SUMS` lists only the Linux tarballs and the Full pkg; `SHA256SUMS-ALL` covers every asset.

### 3. Install

On an install that is already signed 2.x, `interceptor update` is the shortest path: it checks the feed and opens the update window, and the bridge's Sparkle updater installs the signed package. Run `bash Tools/HealBridge.sh` first and go on only on exit 0: a bridge started outside launchd cannot raise the admin prompt Sparkle needs, and the update fails with "An error occurred while launching the installer" (2026-11-04). Otherwise install the package from step 2 (the operator's password step):

```bash
sudo installer -pkg "$D/Interceptor-Full-<X>.pkg" -target /
```

What it lays down: the CLI at `/usr/local/bin/interceptor`; the daemon, the rendered NMH manifest and `uninstall.sh` under `/Library/Application Support/Interceptor/`; the bridge at `/Applications/interceptor-bridge.app` with its LaunchAgent in `/Library/LaunchAgents/`. Its postinstall stops every running daemon so the next call cold-starts the new one, links the NMH manifest into Chrome's and Brave's per-user folders, bootstraps the bridge agent, and runs `interceptor diagnose extension --prompt`, which finds profiles still holding a pre-1.0.1 unpacked entry and offers a browser restart to clear it.

### 4. Remove leftovers from an older install

A machine that once built from source can still hold pieces that shadow or fight the package. Check each and move it aside (into a dated backup directory, not `rm`):

```bash
which -a interceptor interceptor-daemon        # only /usr/local/bin/interceptor should remain
ls ~/Library/LaunchAgents | rg -i interceptor  # a user-level com.interceptor.bridge or .daemon plist collides with the package's label
ls ~/.local/share/interceptor                  # an old interceptor-bridge.app here is unused once the package owns /Applications
```

Boot out a user-level agent before moving its plist (`launchctl bootout "gui/$(id -u)/com.interceptor.<name>"`). Leave `~/.local/share/interceptor/viewport-locks` and `profile-backups`; the skill's own tools write there.

### 5. Grant the bridge (full mode)

The signed bridge is a different code identity from any earlier build, so macOS asks again:

```bash
interceptor macos trust                 # accessibility, screenRecording, microphone, speechRecognition
interceptor macos trust --walkthrough   # opens the right System Settings panes
```

Accessibility and Screen Recording must read `granted`. Restart the bridge after a grant: `launchctl kickstart -k "gui/$(id -u)/com.interceptor.bridge"`.

### 6. Bring the extension up to date

The Web Store copy updates itself within hours of a release. To pull it now, open `chrome://extensions` in the test profile, turn on Developer mode and click Update, then:

```bash
interceptor reload --context "$INTERCEPTOR_TEST_CONTEXT_ID"
interceptor contexts --verbose     # pinned context: extension <version>  store  gomcpnagjjlhehnkoobkjgnkbleiooed
```

A first install in a fresh profile: open the listing above in the test profile, click Add to Chrome, then set Context ID to `interceptor-test` in the extension's popup. If the context ever comes back under a raw UUID (the extension was removed and re-added), restore the name with `interceptor contexts rename interceptor-test --context <uuid>`.

### End-to-end check

```bash
interceptor --version
interceptor status
interceptor contexts --verbose
interceptor diagnose --no-skills-hint
source "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env"
bash "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/Interceptor/Tools/PreflightIsolation.sh"   # exit 0, no version WARN once CLI and extension match
interceptor open "https://example.com" --context "$INTERCEPTOR_TEST_CONTEXT_ID"            # tree plus extracted text
bash "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/Interceptor/Tools/Capture.sh" "https://example.com" --out "<scratch>/e2e.png"   # then read the PNG
```

Close the tabs the check opened. `status` shows `daemon` and `bridge` lines (bridge `not running` is expected only on a browser-only install). `diagnose` names the daemon's real exec path and flags a split-brain (Chrome spawning one daemon binary while the CLI talks to another); the fix is the leftover sweep in step 4, then restarting the singleton by pid (`kill "$(interceptor status | awk '/^daemon:/{d=1;next} d && /^pid:/{print $2; exit}')"`).

Recovery for a step whose check fails: `References/UpdateRecovery.md`.

## Gotchas

- **Unknown flags are rejected on browser commands** (exit 1; `INTERCEPTOR_LAX_FLAGS=1` downgrades the rejection to a warning while a caller is fixed). *(public PR #2015, @mj-deving.)*
- **The CLI and the store extension move separately.** The package updates the CLI at once; the store copy follows within hours. The preflight warns while they differ and proceeds; an extension and CLI can remain compatible while their versions differ, so a gap is a lead when something fails, not proof.
- **Building from source** is upstream's development path (the repo's own README and `scripts/install.sh`). It loads the extension unpacked under the same ID as the store copy, so it replaces the store copy in that profile; use a separate Chrome profile for it.
