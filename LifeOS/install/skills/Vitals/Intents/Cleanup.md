# Cleanup

**Contents:** Ideal State · Anti-criteria · Evals · Inputs · Safety gates · Tool contract · Gotchas · Output format · Examples

A Mac with nothing left on it that its owner no longer uses: every unused app and every leftover of an app already removed is found with evidence, shown as a plan, and removed only after the owner approves it, in a way that can be undone.

## Ideal State

- Every installed app carries a verdict of keep, review or remove, and each verdict cites evidence of three independent kinds: use (last opened, focus time, running now), dependence (background jobs, system extensions, drivers and helpers by maker, references in config and scripts, default handlers) and the age of its data.
- An app is proposed for removal only when it was installed for the whole window and a use record covering that window (Spotlight's last-opened date, or focus time on most of its days for an app that takes focus) shows no use; anything less is marked review and says which proof is missing.
- Leftovers of apps that are already gone are found wherever macOS shows them: the background jobs and helpers behind Login Items, privacy permissions, containers, preferences, caches, saved state, drivers and large data folders. A leftover is proposed only when no installed app, registered extension, active system extension, or loaded or running job comes from its maker, and nothing under it changed in the window; a live piece whose app is gone is reported for review, never proposed.
- The plan existed and was shown to the owner, grouped and sized, before anything on the machine changed, and it names each source the audit could not read with what that leaves unchecked. When a probe the verdicts lean on fails (running processes, loaded jobs, system extensions, registered extensions), the audit says so and proposes no leftover and no background job.
- Apply acts only on what was approved and is still true: it re-audits and runs an approved item only if the fresh audit still places it in the same group, and then only the actions present both in the fresh audit and in what the owner approved; anything new since the plan, or no longer proposed, is skipped and named.
- Removing an app removes all of it: the app, its data in every Library location under its own id, its background jobs, and its privacy permission rows, which the item names for removal in System Settings. Data made to be shared (group containers, /Users/Shared, audio plug-ins, privileged helpers) is never an app's residue.
- Every removed file sits in a dated quarantine folder with a manifest, so one command puts the files and user background jobs back (and `restore-sudo.sh` what moved with admin rights), until the owner approves the purge. Apply resets no permission, so restore brings back everything apply moved.
- A fresh audit confirms the removed items are gone and each kept app's background jobs are still loaded. It checks the relevant System Settings lists wherever they can be read.

## Anti-criteria

- Nothing is removed, unloaded or reset before the owner has seen the plan and approved that item; a yes covers only the items shown.
- No item whose maker runs a driver, daemon or system extension is proposed without that fact on the item.
- No app is called unused because one source is silent: Spotlight has no last-opened date for an app it has not indexed, focus time never sees a background-only app, and Spotlight never sees a background app started at login. An app that hosts extensions or login items, or whose data could not be dated, is held for review.
- Nothing is deleted by apply; it moves files to quarantine, and purge runs only on the owner's separate yes after the soak.
- Apply never resets a privacy permission: `tccutil` cannot be undone, so permission rows are named for the owner to remove in System Settings.
- Apply never unloads a background job: an item with a job loaded now waits until it is not.
- Nothing under /System, no Apple-protected app, no folder macOS names for itself, and no shared folder at any depth (a Library category folder, /Applications, a plug-in folder) is ever a target; a move names one entry directly inside a known category, a /Users/Shared folder or an app bundle, by a literal path with no `..` and no symlinked folder on the way.
- The audit never reads inside another app's container, which macOS guards with a prompt on the owner's screen.
- A privacy or Login Items list that was not read is never reported as clean.
- `approve --all` never approves an item judged keep or ask, nor a review-only item without a judgment.
- Apply never deletes through another tool (no `brew uninstall`) and never calls sudo. An item runs whole or not at all, app first, so an app never loses its data while it stays installed; `sudo.sh` holds only guarded moves with absolute binaries and a fixed PATH, never `launchctl` or a delete.
- A blanket approval (`--all`, `--group`) never takes an item the audit held: each held item is approved only by naming it, so a judgment pass cannot clear holds in bulk.
- Data an installed command-line tool owns is never called a leftover: a folder holding an installed command's real file, or an id naming an installed command, belongs to that tool (`poetry` lives inside its Application Support folder).


## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Inputs

- The window in days that counts as unused: 90 unless the owner names one ("years" is 365).
- Optional config at `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Vitals/Cleanup.json`: a keep list, extra places to search for references, a file of declared software, and focus-time sources. Without it the audit runs on what macOS itself records.

## Safety gates

- **Plan before change.** Removal is a delete of data the owner may not be able to regenerate, so it asks: the plan is shown, the owner approves items, and `approve` records it in the plan file. `apply` runs approved items and nothing else.
- **Admin-owned items.** An item with any path the owner cannot move goes whole into `sudo.sh` in the run folder as one chain of guarded moves, app first, each move only if the one before worked; the owner runs that one file. An item that needs admin rights and has a loaded job is skipped and named.
- **Purge is its own yes.** Quarantine is deleted only after the soak (14 days by default) and only when the owner says so.
- **Full Disk Access and sudo are the owner's to give.** The privacy-permission list needs Full Disk Access for the terminal app, and the Login Items list needs `sudo sfltool dumpbtm`. Without them those legs read as unread.
- **Judgment before the plan is shown.** The tool's verdicts are evidence, never the recommendation: before showing the plan, every item gets a recorded pick (`pick`) read against what this owner's machine is for, and anything tied to hardware or work in use is kept with the reason.
- **A second lab reads the removal code before its first real run on a machine, and again after any change to it**.

## Tool contract

```bash
bun ~/.claude/skills/Vitals/Tools/Cleanup.ts audit --out <audit.json> [--stale-days N]   # read-only, about 25 s
bun ~/.claude/skills/Vitals/Tools/Cleanup.ts plan --audit <audit.json> --out <plan.json> --md <plan.md>
bun ~/.claude/skills/Vitals/Tools/Cleanup.ts pick --plan <plan.json> (--file <judgments.json> | --ids A001 --as keep|ask|remove --why "<reason>")
bun ~/.claude/skills/Vitals/Tools/Cleanup.ts approve --plan <plan.json> (--ids A001,O014 | --group <group> | --all) [--except ids]
bun ~/.claude/skills/Vitals/Tools/Cleanup.ts apply --plan <plan.json> --dry-run             # then without --dry-run
bun ~/.claude/skills/Vitals/Tools/Cleanup.ts restore --run <quarantine run folder>
bun ~/.claude/skills/Vitals/Tools/Cleanup.ts purge --run <quarantine run folder>
```

### Intent-to-Flag Mapping

| Owner says | Flag | Effect |
|---|---|---|
| "not used in months" (default) | `--stale-days 90` | Unused means no sign of use in 90 days |
| "not used in a year", "years" | `--stale-days 365` | A stricter window |
| "yes to all the leftovers" | `approve --group leftover-data` | Approves one group |
| "everything you'd remove" | `approve --all` | Approves every item judged remove |
| "everything except X" | `approve --all --except <ids>` | The same, minus named items |
| "put it back" | `restore --run <folder>` | Undoes one run |
| "it's been fine, delete it for good" | `purge --run <folder>` | Empties one run's quarantine |

Plan groups: `unused-app`, `review-app`, `leftover-data`, `leftover-permission`, `leftover-background-job`, `system-background-job`, `running-leftover`, `leftover-driver`, `unmatched-folder`. Full flag reference: `Tools/Cleanup.help.md`.

## Gotchas

- **Spotlight may have no record for an installed app.** A missing last-opened date means usage is unknown. Record `spotlight_record` and use `plutil` for the ID.
- **Without Full Disk Access the privacy database looks absent.** The user `TCC.db` folder returns "No such file or directory" and the system one "authorization denied"; neither is an empty list.
- **Some apps update while unopened.** Count a fresh bundle as use only when the app updates itself by running.
- **One maker can use several bundle ID prefixes.** Compare the maker token so a live driver stays associated with its app.
- **Bundle IDs can contain spaces.** Read the maker without first requiring strict reverse-DNS syntax.
- **`tccutil reset All <id>` fails for an app that is gone** (exit 64, OSStatus -10814, "No such bundle identifier"); a synthetic bundle registered with lsregister in the scratchpad also returned 64, so whether a reset works right after the move is unverified. Apply therefore resets nothing and names the rows for removal in System Settings.
- **Launchd and sandbox wrap ids**: `application.<id>.<n>.<n>` in `launchctl list`, `<TEAMID>.<id>` for team-scoped helpers and macOS app groups. Maker comparison unwraps them; a Team-ID-wrapped folder is shared data, never residue.
- **A framework keeps its plist at `Resources/Info.plist`**, not `Contents/`.
- **LaunchServices knows the apps Spotlight misses.** `lsregister -dump` lists nearly every app Spotlight has no record for; its dump also holds App Store placeholder stubs under `Daemon Containers`, which are not installs. Other copies and live makers are read from LaunchServices first, and an app no registry knows is held for review.
- **Use LaunchServices to find apps missing from Spotlight.** Ignore App Store placeholder stubs under `Daemon Containers`. Hold apps absent from both registries for review.
- **Scan `/Library/Application Support` for app bundles.** An installed app there can own the files around it even if Spotlight has no record.
- **Treat bundle ctime as install evidence.** Migration can update ctime without running the app.
- **Check whether privileged helpers are loaded or running.** A dormant helper alone does not establish that the maker is live.
- **Check both launchd domains.** Use `launchctl print system/<label>` and `gui/<uid>/<label>` regardless of the plist's location.
- **Distinguish unreadable job files from empty ones.** Call a job empty only after reading its file and checking that its maker has nothing installed.
- **Consider migration when reviewing install age.** Migration can reset a bundle's date added, leaving the full install window unproven.
- **Follow a login job's app argument.** For `open <App path>`, check the app path because the `open` binary can remain after the app is gone.

- **Command-line tools can own data under bundle-style IDs.** Follow existing symlinks from user command directories into `Application Support` and skip macOS system command directories. Broken links claim no data.
- **A root script written while the owner is away goes stale.** `sudo.sh` refuses to run once it is a day old, so it is always checked against the Mac as it is.

## Output format

The plan summary the owner sees, in this order: one line with the totals (apps kept, apps proposed, leftovers, space returned); the sources that could not be read; then one table per group with id, what, size, the evidence and any caution, largest first; then the items moved to keep by judgment with the reason; then the one line asking which items to approve. The full plan is a link, never a wall in the terminal.

## Examples

**Example 1: First cleanup**
```
Owner: "Find the apps I haven't used in months and clean them out."
→ audit, plan, judgment pass
→ A plan of unused apps and leftovers with evidence and sizes; nothing changed; the owner approves by id or group
```

**Example 2: After approval**
```
Owner: "Yes to the leftovers and A003, A007."
→ approve, apply --dry-run, apply
→ Files in quarantine with a manifest, a fresh audit showing them gone, and the restore command
```
