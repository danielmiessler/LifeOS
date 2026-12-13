# Codex

Codex is OpenAI's coding CLI. This directory makes a Codex home a second front door onto your LifeOS install: the same constitution, USER data, skills, hooks and memory, opened from Codex instead of Claude Code. Nothing is copied or ported. The Codex home is a set of symlinks into the install plus one generated file, so a change on the Claude Code side shows up in Codex without a second edit.

The full explanation, with the layout of the mirrored home and what Codex does and does not carry over, is [Codex front door](../DOCUMENTATION/Codex/CodexFrontDoor.md).

## Files

| File | What it does |
|---|---|
| `Mount.ts` | Makes a Codex home match the install, or reports how it differs. Links, generated `AGENTS.md`, `config.toml` managed lines, `hooks.json`, state folder permissions. |
| `Bridge.ts` | The hook adapter. Codex calls it once per lifecycle event; it runs the install's own hook registrations from `settings.json` and folds their answers into one Codex decision. |
| `Render.ts` | Builds `AGENTS.md` from the constitution plus a short router that tells a session how to load the rest on demand. A library, no command line. |
| `SkillCatalog.ts` | Projects a skill's short description into the compact form Codex's catalog shows, keeping the full text in the view body. A library. |
| `SessionTitle.ts` | Reads or sets the name of a Codex thread through Codex's own app server. |
| `bunker.config.ts` | Registers the Codex front door as an app of record for the install's health monitoring, as a local command-line app. Active only while a Codex home exists. |

## Run it

```bash
bun LIFEOS/CODEX/Mount.ts                  # converge the Codex home (same as --sync)
bun LIFEOS/CODEX/Mount.ts --check          # report drift, change nothing; exit 1 on drift
bun LIFEOS/CODEX/Mount.ts --only <step>    # one step: retire links skills agents config hooks state
                                           # check-only probes: catalog live retired
bun LIFEOS/CODEX/Mount.ts --quiet          # no output; the exit code still tells
bun LIFEOS/CODEX/Bridge.ts <Event>         # what Codex runs; payload arrives on stdin
bun LIFEOS/CODEX/SessionTitle.ts <thread-id> [name | --uppercase]
```

`Mount.ts` is safe to run again and again. Any other argument is refused with exit 2, so a stray word can never fall through to a sync. After a sync that changes `hooks.json`, open Codex and run `/hooks` to review and trust the new definitions; the mount never writes that trust itself.

`Bridge.ts` accepts these events: SessionStart, SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest, PreCompact, PostCompact, SubagentStart, SubagentStop, Stop. An unknown event is logged and ignored, so a bad registration never blocks Codex. `SessionTitle.ts` prints `{"name": ...}` and exits 1 on failure.

## How it behaves

- The bridge fails open on its own faults (except on PreToolUse and PermissionRequest, where it refuses the call if it cannot read `settings.json` or the payload, or if it crashes) and closed on decisions: a hook that crashes or times out is skipped, an explicit deny or block is passed on, and it never says "allow" by itself.
- Codex's `apply_patch` edits are split into one write or edit per file so the install's file guards see them.
- On every SessionStart the bridge starts a quiet, detached `Mount.ts --sync`, so `AGENTS.md` and the links are at most one session stale.
- Mount never deletes. An older copy-based port is moved aside, never removed.

## What it reads and writes

It reads `CONSTITUTION.md`, `settings.json` and the install's skills and hooks. It writes inside `$CODEX_HOME` (default `~/.codex`): the symlinks, `AGENTS.md`, `hooks.json` and the managed lines of `config.toml`. Bridge keeps metadata-only event records and a Claude-shaped transcript per session in `LIFEOS/USER/CODEX/` (folder mode 0700, files 0600). It never records prompt text in the event log.
