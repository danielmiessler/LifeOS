---
version: 1.1.2.2
---

# Session Restore

When a terminal or the whole machine goes down with Claude sessions open, one command finds the sessions that were cut off in the middle of their work, reopens each in its own tab, and tells it to carry on. The harness's resume still does the resuming; LifeOS works out which sessions were cut off, where each one ran, and what to say to it. Codex sessions are not registered today (see below).

## How a cut-off session is recognised

A session is **dead** when its harness process is gone. Its own transcript then says how it died (`LIFEOS/TOOLS/SessionTranscript.ts`):

| The transcript ends on | Reading |
|---|---|
| A prompt nobody answered, a tool call, a tool result the model never read, an answer still being written, a request that failed (not signed in, a limit) | **Cut off mid-work** |
| The harness's end-of-turn record, a finished answer, a turn the person stopped | **Open but idle** |

A compaction summary, a command the harness ran itself (`/exit`, `/model`, a `!` line) and subagent records are not turns, so the turn before them decides. A session whose turn had closed but whose Rex pane still showed work running (it was waiting on something it had started) also counts as cut off. Scheduled and SDK runs are never restored; only sessions a person ran in a terminal.

The registry alone cannot answer this. A hard kill leaves a session's registry entry behind whether it was working or idle, and a clean shutdown removes the entry even when the session was mid-turn. So restore reads every interactive transcript written inside its window, with or without an entry.

A session the person closed on purpose while it was mid-turn looks the same in the record as one an outage took. Restore treats both as cut off; the 24-hour window keeps that small, and each reopened session is named in the output.

## A session whose work is already being done

A dead session can be cut off and still not need reopening: the person may have started a new session and told it to continue the same work. Telling the old one to carry on would put two sessions on it. So before a bare `restore` opens a cut-off session, it reads what that session wrote with its file tools in the three hours before its last write, and what each running session has written since it died. When a running session has written at least two of those files and at least a third of them, the dead session is left closed and named with the session that has its work. `restore <id>` still reopens it, with a note saying who has its files.

Shared ledgers do not trip this: two sessions on one system both write its ISA and its doc, which is why one or two files out of many is never enough. A session whose turn had closed is not asked, since it reopens with nothing sent. Work done through a shell names no file in the record, so this check cannot see it; the first prompt still tells every reopened session to look for another session on its work and stop when it finds one.

## When the terminal brings sessions back itself

A terminal that keeps its sessions in a background server can restart that server and start each pane's program again without restore. Rex does this: after a server restart every pane comes back, and a pane that was running Claude Code runs `claude --resume <id>` again, in the same conversation. It does so only for a program its shell started, with flags its resume rule lists. Two things in LifeOS make a launcher session qualify:

- The launcher becomes Claude Code instead of running it as a child (`becomeClaude` in `LIFEOS/TOOLS/lifeos.ts`), so the shell is Claude's parent. Where the process cannot be replaced, the launcher starts Claude as a child as before, and that session comes back as an empty shell.
- The Helm Rex layer (`LIFEOS/DOCUMENTATION/Terminal/rex/init.lua`) tells Rex's claude rule to keep `--append-system-prompt-file`, so the session comes back with its startup prompt. A launch with a flag the rule does not list is not resumed.

`rex block call -b "$REX_BLOCK" program_resume_records` shows what a pane would resume: `"trusted":true` with the command, or an `untrusted_reason` (`wrapped` for a session started by an older launcher, `flag_not_listed` for a flag the rule lacks).

A session Rex brought back is running, so restore leaves it alone. Rex sends it nothing, so one that was cut off mid-turn waits at its prompt until it is told to continue. The resumed session starts in a new terminal's environment, not the launcher's; the rule keeps the launcher's non-secret settings (`SUBROUTER_OFF`, `SUBROUTER_SLOT`, `CLAUDE_CODE_WORKFLOWS`) and sets them again. Sessions started before the launcher changed stay as they were until each is closed and reopened.

## The registry

`MEMORY/STATE/live-sessions/<session-id>.json`, one file per interactive session:

```json
{ "sessionId": "example-session", "harness": "claude", "cwd": "/work/example/demo", "pid": 1000,
  "startedAt": "2031-04-10T12:00:00.000Z", "kitty": null,
  "rex": "block:00000000-0000-4000-8000-000000000001" }
```

- Written at SessionStart by `hooks/KittyEnvPersist.hook.ts`. Claude runs that hook natively. The Codex bridge skips it by name (`SKIP_LIST` in `LIFEOS/CODEX/Bridge.ts`), so a Codex session writes no entry and restore cannot bring it back. `cwd` comes from the hook input, `pid` from walking up to the harness process, and `rex` is the Rex pane the session runs in, whose status mark outlives it.
- At SessionEnd, `hooks/SessionCleanup.hook.ts` removes the entry only for a deliberate end: `/exit` (or Ctrl-D), `/logout` or `/clear`. Any other end, such as a closed tab or a reboot, keeps it with `endedAt` and `endReason` stamped, so `restore --all` can reopen it (public issue #3237). A killed terminal never reaches SessionEnd, so its file survives too; that is how restore knows a session was still open. Dead entries older than 7 days are pruned (`pruneSessions`, `RESTORE_KEEP_DAYS`).
- Liveness is decided at restore time, never stored, from one reading of the process list: the recorded pid must still run the harness, or Claude Code's own per-process registry must name the session. When the process list cannot be read, restore stops rather than call anything dead.
- A restored session is stamped `restoredAt` before its tab opens, so a second restore, even one running beside the first, leaves it alone. A launch the terminal refuses takes the stamp back. The reopened session's own SessionStart rewrites the entry and drops the stamp.

Code: `LIFEOS/TOOLS/LiveSessions.ts` (registry, liveness, resume argv, terminal launch argv). No daemon, no heartbeat.

## The command

```
bun LIFEOS/TOOLS/Sessions.ts list [--since 24h] [--all] [--json]
bun LIFEOS/TOOLS/Sessions.ts restore [<id|name>] [--all] [--since 24h] [--no-continue] [--no-wait] [--dry-run] [--print]
bun LIFEOS/TOOLS/Sessions.ts forget <id> | prune
```

Slash form: `/rs`, `/rs all`, `/rs list`, `/rs <id or name>`, `/rs since 3d`.

- `restore` with no target reopens every cut-off session active in the last 24 hours (`--since 90m|24h|7d` changes the window). `--all` adds the ones that were open but idle. A name or id prefix restores that one session whether or not it was restored before: from the window first, then the last week, and a full id from any age.
- Each session opens in a new tab at the directory it was started in, on its harness's own resume: Claude through `bun LIFEOS/TOOLS/lifeos.ts -r <id>`, with the launcher's local flag when the session ran outside the config root. A session with no registry entry takes the directory its transcript is filed under, never the last one it moved to. Tabs open one at a time, a moment apart, without taking focus.
- A tab that opened is not yet a session that came back. Restore waits up to 30 seconds for each one to show up as running and names any that did not, with a failing exit (`--no-wait` skips the wait).
- A cut-off session gets one first prompt: it was cut off, whatever it was running is gone, check what landed and whether another session has taken the work, then carry on. The prompt approves nothing the work had stopped to ask about. `--no-continue` reopens without it; idle sessions never get it.
- Where tabs open: the caller's Rex session when run inside Rex, the kitty it runs in, the one Rex session when run outside a terminal, then a kitty socket an earlier session saved. Otherwise, or with `--print`, the `cd … && …` lines are printed with their prompt files written. `--dry-run` is a preview that writes nothing.
- An option the command does not know is an error, so a mistyped `--dry-run` never runs a real restore. In Rex, Claude sessions are tabs of one Rex session, so a restore is a new tab there.
- `list` shows both groups for the window without opening anything, plus any cut-off session left closed because a running session has its work.
