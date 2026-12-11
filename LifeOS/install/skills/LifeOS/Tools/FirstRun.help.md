# FirstRun

The first LifeOS setup on a terminal. `install.sh` starts it for a fresh install once you have said yes to the consent, so you normally never type it. FirstRun checks the bootstrap consent, the target install, the requested declines and your Claude Code login; when Claude Code is signed out and there is a terminal, it opens Claude Code's own sign-in first. It asks what to call you, what to call your assistant and what to do first. Then it installs LifeOS Core and opens the launcher with your first task. Upgrades and an agentic setup that stopped part-way go through the LifeOS skill's `/LifeOS update` and `/LifeOS setup` instead.

```sh
bun --no-env-file Tools/FirstRun.ts --config-root "$HOME/.claude"
bun --no-env-file Tools/FirstRun.ts --config-root "$HOME/.claude" --yes --no-launch --json
```

| Flag | Meaning |
|---|---|
| `--config-root <dir>` | Claude Code configuration root to install into. Required. |
| `--yes` | Use the account's full name, the shipped assistant name and no opening task for any answer still missing. Never opens a sign-in: a signed-out Claude Code stops the run. |
| `--answers <file>` | Supply any of `principalName`, `daName` and `firstTask` as strings in a JSON object. Each supplied answer skips its question. An empty value takes that question's default. |
| `--import-from <dir>` | Import a previous install. Takes precedence over `LIFEOS_IMPORT_FROM`. Without it, nothing is imported; ask your assistant later and the Setup intent runs `Tools/ImportPrevious.ts`. |
| `--no-launch` | Finish setup and print the launch command. Run that command to carry the opening task into LifeOS. |
| `--json` | Print the result as one JSON object. Prompts and progress go to stderr. |

The bootstrap supplies `LIFEOS_CONSENT_ACK`. Set `LIFEOS_DECLINE` to a comma-separated list of core service names or labels, optional component names, `hooks` or `lifeos`. A target with `LIFEOS/USER/CONFIG/onboarding.json` already has setup recorded. FirstRun prints the launch command and exits 0.

FirstRun keeps the answers in a mode-0600 file at `LIFEOS/MEMORY/STATE/first-run-answers.json` while setup is in progress. Re-run the command shown after a failure to reuse those answers. Successful setup removes the file. The opening task, when supplied, goes into a separate private file for the launcher. One startup note names the setup deferred to `/interview setup`.

The JSON and Markdown reports are `LIFEOS/MEMORY/STATE/first-run-report.json` and `first-run-report.md` inside the target. Doctor and PulseHealth update the reports after the launch decision. Their status may still be pending when the launcher opens.

Exit 2 means a read-only check or argument validation stopped the run. Exit 1 means setup failed. After a successful hand-off, the launcher supplies the exit status.
