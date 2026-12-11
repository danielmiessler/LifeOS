# ComputerUse — Config (example)

Copy to `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/ComputerUse/Config.md` and edit. Lists are comma-separated. The real file never ships in a release.

```
# Apps that must not be running at all during a vision run (credential stores).
deny_running: PasswordManager, Keychain Access

# Communications apps a run may never target. One open beside the target is fine: the leg captures only the target window.
deny_visible: Messages, Mail, ChatApp, TeamChat, Terminal

# Browser tab hosts that block the run (suffix match on the hostname).
deny_domains: bank.example, brokerage.example

# Allow the Claude model to receive screenshots of the target window.
allow_full_frames: false

# Caps, enforced by the runner, not by the model.
step_cap: 60
wall_clock_seconds: 600
poll_ms: 1000

# Optional: Shortcut names that turn a Focus on before the run and off after.
focus_on_shortcut: CU Focus On
focus_off_shortcut: CU Focus Off
```
