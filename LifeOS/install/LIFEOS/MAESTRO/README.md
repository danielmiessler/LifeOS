# Maestro

Maestro is an optional desktop app that runs a fleet of coding agents side by side. This directory holds the one piece LifeOS adds so a Claude agent started inside Maestro behaves like one started from the LifeOS launcher.

Maestro starts the `claude` binary directly, so the launcher is skipped and an agent would come up without the LifeOS constitution and with permission checks switched off. The wrapper here stands in for `claude` and fixes both before it hands over to the real binary.

The full setup page is [Maestro front door](../DOCUMENTATION/Maestro/MaestroFrontDoor.md).

## Files

| File | What it does |
|---|---|
| `claude.ts` | The wrapper. Rewrites the argument list and the environment, then runs the real `claude`. |

## Set it up

In Maestro, open Settings, then Providers, then Claude Code, and set the custom path to this file (`LIFEOS/MAESTRO/claude.ts`, an executable Bun script). Maestro then calls it in place of `claude` on every spawn.

## What it does on each spawn

- Attaches `LIFEOS/CONSTITUTION.md` and the agent card, composed into one temporary file, with `--append-system-prompt-file`. Maestro's own inline system prompt is folded into the same file after them, so `claude` sees one system-prompt flag only.
- Drops `--dangerously-skip-permissions` and `--allow-dangerously-skip-permissions`. Permissions then come from your `settings.json`.
- Removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the child environment, so work bills to your subscription.
- Turns background tasks back on and sets `CLAUDE_CODE_WORKFLOWS=1`.

Subcommands, `--version` and `--help` pass straight through, with only the two permission-skipping flags removed. If the constitution file is missing, the wrapper still runs and passes Maestro's own prompt along.

## Settings

| Variable | Effect |
|---|---|
| `MAESTRO_REAL_CLAUDE` | Path of the real `claude` binary. Default: `~/.local/bin/claude`. |
| `CLAUDE_CONFIG_DIR` | Where the install lives. Default: `~/.claude`. |
| `MAESTRO_WRAPPER_DRYRUN=1` | Prints the final command and arguments as JSON and exits without starting anything. |

Check a setup without launching an agent:

```bash
MAESTRO_WRAPPER_DRYRUN=1 bun LIFEOS/MAESTRO/claude.ts -p hello --dangerously-skip-permissions
```

The output should show `--append-system-prompt-file` and no skip flag.

## What it reads and writes

It reads `CONSTITUTION.md` and the agent card. When it attaches them it writes the composed copy to a private temporary directory (mode 0600) and removes it when the agent exits. It writes nothing else.
