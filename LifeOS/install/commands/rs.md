---
name: rs
description: Restore sessions — find the Claude sessions an outage cut off mid-work and reopen each in its own Rex tab, at its own directory, already carrying on. Also every session that was open, or one by id or name. Bare "rs" means the cut-off ones.
argument-hint: "[all | list | <id or name> | since <span>]"
version: 1.1.0.1
---

# rs — Restore sessions

The principal typing `/rs` (or a bare `rs`) means: the terminal or the machine went down, so find the sessions it cut off in the middle of their work, reopen each one, and have them carry on. The tool is `LIFEOS/TOOLS/Sessions.ts`; the doc is `LIFEOS/DOCUMENTATION/Sessions/SessionRestore.md`.

- `/rs` → `bun LIFEOS/TOOLS/Sessions.ts restore`. Every dead interactive session from the last 24 hours whose last turn never closed comes back in a new Rex tab (kitty when only kitty is there), at its recorded directory, on Claude's own resume, with one first prompt telling it that it was cut off and to carry on. Sessions that are still running, were already restored, or are scheduled runs are skipped, and a cut-off session whose work a running session has already taken over is left closed and named (`/rs <id>` reopens it anyway).
- `/rs all` → `restore --all`. Adds the sessions that were open but idle when they died. Those reopen with nothing sent.
- `/rs list` → `list`. Shows both groups without opening anything.
- `/rs <id or name>` → `restore <query>`. One session, by id prefix or a unique part of its name, from the last week (a full id reaches further back).
- `/rs since 3d` (or `7d`, `90m`) → adds `--since <span>` to look further back than 24 hours.

After a Rex server restart, Rex itself brings back the sessions that were started through the launcher (doc § When the terminal brings sessions back itself); those are running again, so `/rs` skips them and reopens only what Rex did not.

Typing `/rs` is the principal's ask to reopen those sessions, so run it without asking first. The command waits up to 30 seconds for each reopened session to come up. Then report in the standard format: which sessions came back and why each counted as cut off, how many idle ones were left closed, any held because a running session has their work, and any it names as not running. Outside Rex and kitty the tool prints the commands instead of opening tabs; relay them verbatim in a code block.
