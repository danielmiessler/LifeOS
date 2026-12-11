# Update Recovery

**Contents:** Bridge troubleshooting · Extension missing or disabled · Uninstall · Background

> Conditional material for `Intents/Update.md`: what to do when a step's check fails, and the uninstall.

## Bridge troubleshooting

Step 5, when `interceptor status` shows the bridge not running, restart-looping, or a VM command returns `setup_required`.

If `interceptor status` shows `bridge: not running` while `launchctl print "gui/$(id -u)/com.interceptor.bridge"` shows the agent loaded, the helper crashed on startup: confirm the agent's program is `/Applications/interceptor-bridge.app/Contents/MacOS/interceptor-bridge`, then `launchctl kickstart -k "gui/$(id -u)/com.interceptor.bridge"`.

| Symptom | Cause | Fix |
|---------|-------|-----|
| `launchctl bootstrap` says "service already loaded" | A user-level agent with the same label from an older install | Boot it out, move `~/Library/LaunchAgents/com.interceptor.bridge.plist` aside, re-run the package |
| Bridge running but `macos` verbs fail with permission errors | TCC grants were for an earlier build's identity | `interceptor macos trust --walkthrough`, grant Accessibility and Screen Recording, kickstart the bridge |
| Toggles read ON in System Settings but `macos trust` still says `denied` after a bridge restart | The ON row belongs to an earlier build's signature (a different team); macOS ties a grant to the signature, so the signed bridge doesn't match it | `tccutil reset Accessibility com.interceptor.bridge && tccutil reset ScreenCapture com.interceptor.bridge`, kickstart the bridge, `interceptor macos trust --walkthrough`, toggle the fresh rows. Screen Recording can list two rows: `interceptor-bridge` (the old build) and `interceptor-bridge.app` (the signed one); only the `.app` row counts, and the old one can be removed |
| "Update Error! An error occurred while launching the installer" from `interceptor update`; the bridge log repeats "another bridge owns the instance lock" every 5 s | A bridge started outside launchd holds the lock; it cannot get the admin prompt Sparkle needs and launchd's copy exits on each respawn | `bash Tools/HealBridge.sh` stops the stray by pid and waits for launchd's copy; then re-run `interceptor update` |
| Bridge restart-loops every few seconds | Crash on launch | `log show --last 5m --predicate 'process == "interceptor-bridge"'`; re-run the package to restore the signed bundle |
| `setup_required: virtualization entitlement missing` on VM commands | A bridge that is not the signed package build | Re-run the Full package |

## Extension missing or disabled

Step 6, when the pinned context does not come back after `interceptor reload`.

1. In the test profile open `chrome://extensions`. If the Interceptor card is off, turn it on; if it shows an error, click its reload arrow.
2. If the card is gone, open https://chromewebstore.google.com/detail/interceptor/gomcpnagjjlhehnkoobkjgnkbleiooed in the test profile and click Add to Chrome.
3. A re-added extension starts with empty settings, so the context returns under a fresh UUID. Rename it: `interceptor contexts rename interceptor-test --context <uuid>`, then confirm with `interceptor contexts --verbose`. There is no auto-rebind; until this is done the preflight exits 6.

A profile that loaded the extension unpacked before 1.0.1 can keep a dead entry under the old ID. `interceptor diagnose extension --prompt` (the package's postinstall runs it) finds it and offers a browser restart to clear it.

## Uninstall

The package ships its own: `sudo "/Library/Application Support/Interceptor/uninstall.sh"`. Remove the extension from each profile in `chrome://extensions`. Optional: revoke the bridge's entries under System Settings → Privacy & Security (Accessibility, Screen Recording, Microphone).

## Background

When moving from a source build to the signed package, remove duplicate launch agents, use the Web Store extension in the test profile, and grant permissions to the newly signed bridge.
