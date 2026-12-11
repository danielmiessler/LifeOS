# Cleanup.ts

Finds what a Mac no longer uses and removes it completely and reversibly. Seven subcommands, run in order; each later one refuses work the earlier ones did not produce (apply refuses a plan without the current schema or older than 7 days).

```bash
bun skills/Vitals/Tools/Cleanup.ts audit   [--stale-days N] [--out audit.json] [--json]
bun skills/Vitals/Tools/Cleanup.ts plan    --audit audit.json --out plan.json [--md plan.md]
bun skills/Vitals/Tools/Cleanup.ts pick    --plan plan.json (--file judgments.json | --ids A001,O014 --as keep|ask|remove --why "<reason>") [--md plan.md]
bun skills/Vitals/Tools/Cleanup.ts approve --plan plan.json (--ids A001,O014 | --group <group> | --all) [--except ids] [--md plan.md]
bun skills/Vitals/Tools/Cleanup.ts apply   --plan plan.json [--dry-run]
bun skills/Vitals/Tools/Cleanup.ts restore --run <quarantine run folder>
bun skills/Vitals/Tools/Cleanup.ts purge   --run <quarantine run folder> [--soak-days N]
```

| Subcommand | Changes the machine | What it does |
|---|---|---|
| `audit` | no | Every app with a KEEP, REVIEW or REMOVE verdict and its evidence; leftovers of apps that are gone; live helpers whose app is gone; which sources it could not read |
| `plan` | no | One item per removal, each with its evidence, size, caution and exact actions, all `approved: false` |
| `pick` | plan file only | Records a judgment (keep, ask, remove) and its reason per item; `judgments.json` is `[{id, pick, why, cluster?}]` |
| `approve` | plan file only | Marks items approved. `--all` and `--group` take only items judged remove (or, with no judgments, items that are not review-only); unknown ids are refused |
| `apply` | yes | Re-audits first and rebuilds every action from that fresh audit; the plan file supplies only which items (by key) were approved, and an approved item no longer proposed, moved to another group, or with changed evidence is skipped. Refuses when a probe fails (Spotlight included) or the audit behind the plan is over 7 days old. Each item runs whole or not at all: it moves the app, then its job files and data into `~/Cleanup-Quarantine/<timestamp>/files/`, then names the app's privacy permission rows for removal in System Settings (it never runs `tccutil`), and writes `manifest.jsonl`. It never unloads a job: an item with a job loaded now is skipped until it is not. An item with any path that needs admin rights goes whole into `sudo.sh` as one chain of guarded moves, app first (no `launchctl`, no delete), with `restore-sudo.sh` beside it. Never calls sudo |
| `restore` | yes | Moves a run's user-owned files back (jobs load again at the next login; apply never unloaded them); skips a path where something exists now; admin-owned files come back with `restore-sudo.sh` |
| `purge` | yes | Deletes one run folder, refused before the soak (14 days from the later of apply and the end of `sudo.sh`) or with a soak that is not a number; when files owned by another user remain it writes `purge-sudo.sh` (one `rm` of that run's files folder) and removes nothing |

The move gate: an absolute literal path, no `.` or `..` segment, no trailing slash, no symlinked folder on the way, naming one entry directly inside a known Library category, a `/Users/Shared` folder, or an app bundle; never a category folder itself, never `/System`, never a name macOS uses for itself, and an Apple-owned name only for that Apple app's own removal.

Evidence the audit reads: Spotlight last-opened and date-added, focus-time records (when configured) and how many days of the window they cover, each app's own names and whether it runs in the background (LSUIElement), running processes, launchd jobs in both domains, system extensions, registered app extensions, audio drivers, camera plug-ins, kernel extensions, settings panes, privileged helpers, Dock pins, default handlers, references in shell and config files, and whether anything under each data folder changed in the window.

Verdict groups in a plan: `unused-app`, `review-app`, `leftover-data`, `leftover-permission`, `leftover-background-job`, `system-background-job`, `running-leftover`, `leftover-driver`, `unmatched-folder`. Review-only groups (all but `unused-app`, `leftover-data` without a guarded container, and `leftover-background-job`) are approved only by naming them with `--ids`: `--all` and `--group` skip a held item even when it is judged remove, and list it. `sudo.sh` refuses to run once it is a day old, so it is always checked against the Mac as it is.

Config (optional): `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Vitals/Cleanup.json` with `staleDays`, `keep` (app names, bundle ids, labels or paths, applied to every item), `refRoots`, `refExclude` (wins, except over a `refRoots` folder named inside it), `declaredSoftwareFile`, `usageEventsDir`, `usageDailyDir`. Missing config means defaults.

Environment, for tests: `CLEANUP_HOME`, `CLEANUP_SYSROOT`, `CLEANUP_QUARANTINE`, `CLEANUP_CONFIG`.

Not covered: Homebrew formulae, package receipts, keychain items, fonts. Homebrew casks are quarantined like any app; purge prints the `brew uninstall --cask` line for each. The privacy-permission list needs Full Disk Access for the terminal app; the Login Items list needs `sudo sfltool dumpbtm`. Both are reported as unread when unavailable.
