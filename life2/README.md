# Life2

Life2 is a customization layer for the upstream LifeOS release in `LifeOS/`. It
installs LifeOS **side by side** with any install you already have, in its own
config root, and adds a small set of guards and project tools on top. Your
existing `claude` setup and its `~/.claude` folder stay as they are.

Everything Life2 owns lives under `life2/`. Nothing under `LifeOS/` is changed,
so upstream updates merge cleanly. `bun life2/tools/CheckPristine.ts --base <commit>`
proves it.

## What Life2 adds

- **ApplyProfile.** Installs LifeOS into the config root and data home that a
  profile names, using the real upstream installer. It then layers the Life2
  pieces on top. Every run is a dry run unless you pass `--apply`.
- **ZoneGuard.** A `PreToolUse` hook that refuses tool calls touching records
  folders (Zone 3: path, name, size and hash only) or secret files (Zone 4).
- **Addendum and identity pointers.** A short rules addendum is merged into the
  upstream system prompt. What it names depends on the profile's `layout`:
  - `vault` (the default): a migrated vault folder is the authority. The
    identity and preference files are generated pointers to the vault's files,
    and projects live in `<vault>/40_PROJECTS/<slug>/PROJECT.md`.
  - `native`: Life2's own slots are the authority. `PRINCIPAL/PRINCIPAL_IDENTITY.md`
    and `CONFIG/OPERATIONAL_PREFERENCES.md` are ordinary files you keep, and
    projects live in `USER/PROJECTS/<slug>/PROJECT.md`. No pointer files are
    rendered, and existing ones are left as they are.

  Rule 6 follows `zones.health`: `session-only` (the default) never writes
  health data, and `private-tree` allows it in the private USER tree only.
- **Private skills.** Each `_ALLCAPS` name in the profile's `skills.private` is
  copied from `USER/SKILLS/<name>/` into the config root's `skills/` on every
  apply. The USER tree is the source, so edit the skill there; the installed
  copy is overwritten. Files removed from the source are not removed from the
  installed copy. A listed skill with no source folder fails its step.
- **Retired skills and quiet defaults.** Skills named in the profile move to a
  dated `.retired-life2-<stamp>/` folder; nothing is deleted. The statusline
  weather is off, `env.LIFEOS_CONFIG_DIR` in the new `settings.json` points at
  the profile's data home, and Pulse shows only the tabs the profile lists.
  The data-home and weather settings are also written to
  `USER/CONFIG/settings.user.json`, because upstream rebuilds `settings.json`
  from that overlay at session start after an upgrade.
- **Project progress.** `SessionLedger` reads sessions from agentsview, matches
  them to the profile's projects, and writes a content-free evidence file per
  computer. It then builds the `USER/PROJECTS.md` table that Pulse's Projects
  tab shows, with a progress line for each project. The `SessionReceipt` hook
  runs this at the end of every session.
- **Project rules for agentsview.** `ProjectRules` keeps agentsview's
  path-prefix project rules in step with each project's `work_paths`.
- **Selective vault migration.** `CopyMoveList` copies only the files an
  approved allow-list marks `MOVE`, and checks their hashes. `VerifyMigration`
  then checks the copy against the same list (`--move-list` and `--zones` are
  required; there is no whole-tree mode). `CopyMoveList` refuses a user root
  inside `~/.claude` or `~/.config/LIFEOS`. `VerifyMigration` writes nothing
  itself, but runs the validator commands you give it, and those may write.

## Before you start

You need:

- macOS or Linux. On Windows Life2 has not been run yet (see
  [Limits](#limits)).
- `bash`, `curl`, `tar` and `git`.
- Bun 1.2 or newer. The upstream installer refuses older versions.
- Claude Code, to use the installed launcher.
- agentsview, only for project progress. Without it, progress shows
  `not tracked`, never zero.
- A profile. Copy `life2/profile/example.profile.json` to a private place
  outside this repository and fill it in. Never commit a filled-in profile
  here: this repository is public.

## Install

1. Run a dry run. It changes nothing. It prints JSON listing each step id in
   order (status `planned`), any generated file you edited (`skipped_edited`),
   the PATH line, and notes about what is decided on apply, such as the core
   services and the agentsview version:

   ```sh
   bun life2/tools/ApplyProfile.ts --profile <profile.json> --machine <id>
   ```

1. Read the plan. When it looks right, apply it:

   ```sh
   bun life2/tools/ApplyProfile.ts --profile <profile.json> --machine <id> --apply
   ```

   The apply stops at the first failing step and reports which steps ran. It
   backs up `settings.json` before editing it, and leaves any generated file
   you edited by hand alone (`skip-edited`).

1. Add the launcher to your `PATH` yourself. Life2 never edits shell profiles.
   The apply prints the exact line, for example:

   ```sh
   export PATH="$HOME/.config/life2/bin:$PATH"
   ```

1. Start Life2 with the launcher name from the profile (`life2` by default).
   Plain `claude` still starts your existing setup.

Running `--apply` again is safe. It adds no second hook, retires a skill again
if the upstream installer put it back, and reports unchanged files as
`unchanged`.

### What stays off until cutover

While Life2 runs side by side, it starts **no background services**:

- Upstream's core services (Pulse, the Pulse deriver, the menu-bar app,
  Conduit, the model sync) write under `~/.claude` or reuse your existing
  install's service names. ApplyProfile therefore declines every core service.
  It lists the ones your profile did not decline as `deferred-to-cutover`. If
  InstallAll's report still shows a service set up, the apply fails at
  `install-all`.
- Components that install a background service (`pulse`, `worksweep`,
  `derivedsync`) or schedule one (`statusline`, which on macOS adds the
  Workflows dispatcher LaunchAgent that refreshes its caches every minute and
  reads the Claude Code credential from the Keychain) are refused in a
  side-by-side profile. The plan stops with a `ProfileError` naming them. To
  accept the statusline job anyway, list it in both `install.components` and
  `install.allow_scheduled`.
- A decline label that upstream does not offer on this computer is reported as
  `not-offered` and is not passed on. For example, the contacts sync appears
  only where its private adapter is installed.
- A side-by-side profile may not select a component that installs a background
  service (`pulse`, `worksweep`, `derivedsync`). The plan refuses it.

## Track project progress

1. Point agentsview's project rules at your projects. The dry run shows the
   rules it would create, change or leave alone:

   ```sh
   bun life2/tools/ProjectRules.ts --machine <id> --projects <projects.json>
   ```

   `--apply` changes agentsview's archive. Run it only after you have read the
   dry run and said yes.

1. The `SessionReceipt` hook updates progress at the end of each session. To
   run it by hand, use the installed copy of the tool:

   ```sh
   bun <config_root>/hooks/life2/tools/SessionLedger.ts evidence --machine <id> --apply
   bun <config_root>/hooks/life2/tools/SessionLedger.ts build --apply
   ```

1. `SessionLedger brief <slug>` prints a project brief and a suggested next
   prompt.

## Update

1. Merge the upstream release into `main`.
1. Bump `upstream.base_commit` in your private profile to the merged upstream
   commit.
1. Check that `LifeOS/` is still pristine:
   `bun life2/tools/CheckPristine.ts --base <base_commit>`.
1. Run the dry run, then `--apply` again. Your hand edits, the ZoneGuard hook
   and the retired skills survive the upstream update chain.

## Remove

1. Move the config root and the data home aside. With the example profile's
   defaults that is `mv ~/.config/life2 ~/.config/life2.removed` and
   `mv ~/life2-data ~/life2-data.removed`. Use the paths from your profile's
   `install.config_root` and `install.data_home`.
1. Remove the `PATH` line you added.

Plain `claude` and `~/.claude` are untouched throughout. Life2 never writes
there.

## Limits

**ZoneGuard**

- It covers Life2 sessions only. It is registered in the Life2 config root's
  `settings.json`, so plain `claude` sessions are not guarded.
- Its checks are lexical. Symlinks and Windows short (8.3) names are not
  resolved.
- Bash commands are split into tokens. Nothing is evaluated or expanded. A
  command that might reach a records folder or secret file is denied, so it
  sometimes denies a harmless command (over-denial).
- `/cygdrive/` paths are not mapped to drive letters.
- Windows has not been run yet, and NTFS junctions are not handled.
- Windows UNC and admin-share paths (`\\host\share`, `C:\...` through `\\localhost\C$`)
  and drive-relative paths (`C:Records`) are not resolved.
- `~user` paths and paths a command builds at run time (a variable set earlier
  in the command, command substitution, a glob that expands later) are not
  evaluated.
- `git grep`, `env` and `printenv` are not special-cased. Only their
  command-line tokens are checked, not what they search in a repository or
  print from the environment.
- MCP tools are inspected through a fixed list of argument names. A path in
  another argument (for example `directory` or `uri`) or in a nested object is
  not checked, and a path argument that is not a string is skipped.
- `Glob` is not guarded, because it returns file names and never contents.
- Extensionless secret files are denied only when listed in
  `zones.secret_basenames`. The example profile lists `credentials` (for
  `~/.aws/credentials`); add any others you use.

**Paths and slugs**

- agentsview stores hyphenated project slugs with underscores (`my-project`
  becomes `my_project`). The tools compare slugs in that form.
- Path prefixes in project rules are case-sensitive, even on a
  case-insensitive filesystem such as the macOS default. Write `work_paths`
  with the exact case on disk.

**Pulse**

- Upstream Pulse reads its tab settings (`PULSE.user.toml`) and the USER tree
  only from `~/.claude`. Side by side, the tab limits and the Projects feed
  therefore do not show in your existing Pulse. They apply after cutover, when
  Life2 becomes the primary install.
- No Pulse or deriver service runs until cutover (see
  [What stays off until cutover](#what-stays-off-until-cutover)).
- The Projects tab clamps each description to three lines, so the end of a long
  progress line can be cut off on a narrow card.

**Project data**

- Evidence files hold counts, IDs, dates, agent names and machine IDs only.
  The merged ledger (`USER/STATE/life2-ledger.json`) and `PROJECTS.md` also
  hold the step titles from each `PROJECT.md` milestone table.
- The local sessions log (`USER/STATE/life2-sessions.log`) is not rotated.
- Evidence sync between computers is not set up yet. Until it is, each
  computer's progress shows only its own sessions, and the other computers
  show as not reporting.
