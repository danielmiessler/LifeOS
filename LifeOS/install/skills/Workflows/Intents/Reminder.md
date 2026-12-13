# Reminder

Turn "remind me to X on <date>", "put X on my to-do list", "add X to my list", "follow up on", "check back on" into a one-shot workflow that texts the principal at that time.

The follow-up workflow is the to-do list: Pulse Today's To do card and the Today column of Line of sight read only `followup-*` definitions, so a to-do kept anywhere else (a Matter, a work issue, a note) never reaches the list he looks at. A to-do with a day also goes on his calendar (the Calendar skill), in addition to the workflow, never instead of it.

## Ideal State

- A definition `followup-<slug>` in the definitions home with a `manual` trigger and a `once` trigger at the requested time: an ISO `at` with the offset, for that date, of the zone the principal named or else `principalTimezone()` (the current-location zone, home only as the fallback; `Schedule.md` § Tool contract, step 1 reads it), so daylight saving and travel both change it; 09:00 local when only a day was given, `missed_run: once`.
- One `command` step that delivers the reminder text with `recipient: principal` and `side_effects: [ write, outbound ]`. Where Vigil (the optional monitoring layer) is installed, the step hands the text to Vigil with `--class prep`, `--now` and a dedup `--key followup:<slug>:due` (why `prep` and `--now`: SKILL.md § Gotchas), and Vigil texts it only when its `decider_mode` is `enforce`; without Vigil, the step calls whatever notifier the install has (a text or email command).
- The reminder text lives in a file under the principal's CUSTOMIZATIONS tree, written for a text message: what to do and the first concrete step, under 400 characters.
- Where Vigil is installed and `LIFEOS/USER/VIGIL/policy.json` leaves `decider_mode` at the shipped default `shadow` (no file, or no `decider_mode` key, means shadow), the principal hears before it is scheduled that Vigil will not text this reminder until `decider_mode` is `enforce`, or the step uses another notifier.
- `workflow validate` exits 0, `workflow next` shows the intended local time, `launchctl list | grep com.lifeos.workflows-dispatcher` shows the dispatcher loaded, and where Vigil is installed its `workflows-dispatcher` heartbeat row is not stale.
- After it fires, the text is confirmed sent, not assumed. With Vigil, `bun LIFEOS/VIGIL/Vigil.ts list --source vigil --json` shows a `Vigil notification sent` row whose `meta.key` is `followup:<slug>:due`.
- The principal hears the date and time it fires and the workflow name, in one line.

## Anti-criteria

- A reminder, a follow-up or any scheduled or recurring work is never only a work-repo issue or task-list row: either may link to the workflow but never replaces it.
- A to-do is never only a Matter or only a calendar event: Pulse's to-do list reads neither.
- Never a live `workflow run` of a reminder: it texts now; the run is `--dry-run` only.
- A reminder never uses `--class ops`: an ops text can be held (and a held text is never sent later) or reworded.
- The principal is never reported reminded on assumption: a `Vigil notification held` or `failed` row for its key, or a step outcome of `not-sent-shadow`, means the principal was not reminded, and that is said.

## Tool contract

```bash
bun LIFEOS/WORKFLOWS/workflow.ts new followup-<slug>          # then replace the template body
bun LIFEOS/WORKFLOWS/workflow.ts validate followup-<slug>
bun LIFEOS/WORKFLOWS/workflow.ts next followup-<slug>
bun LIFEOS/WORKFLOWS/workflow.ts run followup-<slug> --dry-run # never a live run: it texts now
bun LIFEOS/WORKFLOWS/engine/schedule-install.ts install followup-<slug>   # checks the schedule compiles and the dispatcher is loaded
launchctl list | grep com.lifeos.workflows-dispatcher
```

Step shape for a Vigil install (without Vigil, replace `argv` with the install's own notifier command):

```yaml
  remind:
    kind: command
    side_effects: [ write, outbound ]
    recipient: principal
    env: [ VIGIL_STATE_DIR, LIFEOS_NOTIFICATION_CHANNEL ]
    timeout_ms: 60000
    argv: [ bun, "<configRoot>/LIFEOS/VIGIL/Vigil.ts", emit, --text-file, "<reminder text file>", --source, followups, --key, "followup:<slug>:due", --class, prep, --now ]
    output: { type: object, required: [ outcome ], properties: { outcome: { type: string, enum: [ sent, claimed ] } } }
```

A command step must print one JSON value on stdout; `Vigil.ts emit --text-file` prints its outcome as JSON, which `output` describes. `--now` makes Vigil send a `prep` text at once and answer `sent` (or `claimed` when a tick already holds it, which then sends it); a failed send exits non-zero. Under `decider_mode: "shadow"` the answer is `not-sent-shadow`, which the `enum` refuses, so the run fails instead of succeeding with nothing texted. A notifier that prints plain text needs a wrapper that prints one JSON object.

A reminder written earlier with `--severity high --class ops` should move to `--class prep` before it fires.

Without it, use a `schedule` trigger that calls the install's own mail-check command. Remove the workflow (`workflow remove`) when the thing it watches closes.
