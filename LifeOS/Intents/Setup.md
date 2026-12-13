# Setup — system integration (phase 1)

**Contents:** Ideal State · Anti-criteria · Tool contract · Gotchas

Wires LifeOS into the user's machine: the logistics half of setup, run before the Interview seeds anything.

**Which door runs this.** A person who installs from a terminal never needs this intent for a fresh install: `install.sh` takes the one consent, places the skill and hands the terminal to `Tools/FirstRun.ts`, which asks the Interview's three questions, runs the same chain as steps 4 to 9 below (InstallAll, DetectInference, an import when one is named, the identity render, the deferred targets, the `lifeos` command, Doctor and Pulse health) and opens the first session (installer ISC-93). This intent is the agent-led door: an AI installing LifeOS for its user from `INSTALL.md`, an install with no terminal to hand over, and an agentic setup that stopped part-way and is resumed. An existing install updates through `Intents/Update.md`.

## Ideal State

- Before any change, the user has answered yes to "Do you understand that LifeOS comes with no warranty and that securing your system is your responsibility?", after hearing these terms. LifeOS is free and open source, provided as is, without warranty of any kind. It runs with access to your files, shell and accounts, so securing the machine it runs on is your responsibility. A non-empty `LIFEOS_RESPONSIBILITY_ACK` in the environment means the bootstrap already took that yes on the terminal, and it is not asked again; anything but yes ends Setup with nothing installed. When `bun Tools/ConsentSync.ts ack` exits 0, that yes was given to the whole Core consent text below (the bootstrap printed it), so it also covers Core, every default it lists, bun and the `lifeos` shell line, and Setup asks no consent of its own. Otherwise show the consent text and ask once (installer ISC-88).
- LifeOS Core lands as one bundle after a single consent. The default enhancements the user accepts and the extras they explicitly select are deployed, each idempotent and reversible.
- Every applied component is verified with the evidence its check names, and the closing report says which of the four evidence classes (the config tree resolves, hooks fire, the launch command is wired, no identity placeholder survives) were checked, which were skipped and why, and whether auto mode ended up on or off.
- Without hooks, the report says plainly that Core runs un-bannered and un-augmented; without the launch command, that Core launches un-constituted.
- The `lifeos` launch command is wired, or the user holds the one-line command to launch by hand.
- Pulse is checked: the closing report carries `Tools/PulseHealth.ts audit`'s status block with real counts, NOT RUN checks named as such.
- When DetectEnv finds an earlier install, or the principal says they have one or a backup of one, its USER data, memory and API keys come across through `Tools/ImportPrevious.ts`: staged in quarantine first, summarised by category, made live on the principal's one yes, with every edited file kept, no secret value shown, and the Interview's ContextCheckin reviewing what came over.
- The first run asks nothing after the consent but the Interview's three questions (installer ISC-86, ISC-89). Every other choice takes its default or waits for first use: extras, auto mode, Helm, optional services, Tex, keys and Doctor's fixes are named once in the closing report and asked when the user reaches for them.
- Doctor ran once Core was placed and its table is in the closing report; a broken capability is fixed when the user first needs it (the runtime names it then), and only a broken inference login stops the install. A "never" the user gives later is recorded with `Doctor.ts decline <name>`, a permanent, silent off that is a legitimate way to run LifeOS.
- Setup ends by rolling into `Intents/Interview.md`.

## Anti-criteria

- Never changes anything before the responsibility yes, never answers that question for the user, and never takes "install this" or a standing approval as the yes.
- Never mutates the author's source repo: `isDevTree` stops the run.
- Never clobbers a populated harness file, and nothing is installed system-wide (bun, a font, a package) without the user's yes; a missing prerequisite is a plain-language fix.
- Auto mode is never deployed on anything but a clear yes.
- Never copies an earlier install's files by hand. An import writes only files this install lacks or still holds as the untouched template, and never a file the principal edited; which side wins a real conflict is the principal's choice.
- Never claims a hooks-fire pass when hooks were not installed.

## Tool contract

Deployment is **two tiers**, and the install presents them that way:

- **LifeOS Core** (steps 4–6, 8) — the launcher and system prompt, base settings, identity scaffold, and the tools and skills for the interview, goals, memory, and everyday research, writing, development, and verification. `DeployCore` also installs any skills Core, the shipped hooks, or the runtime tools need, using the dependencies in the release on disk. Core installs as one bundle after a single consent ("install LifeOS Core?"). Declining ends setup.
- **Enhancements** (step 7) — the default list includes hooks, statusline, tool tips, spinner verbs, agents, commands, workflows, and the work sweep and derived-file sync jobs. The user may decline any by name. Helm, Pulse Desktop dependencies, the optional services below, and auto mode require an explicit choice. Each enhancement is independently deployable, idempotent, and reversible. Optional skills stay in the local release payload until the user asks for them. Show `lifeos add --list` and `lifeos add Art` once the launcher is wired.

The skill ships everything for both tiers in its payload; nothing activates without the matching consent.

**Core consent text.** This is the one consent (installer ISC-88). `install.sh` prints it verbatim before anything is fetched, from a copy `Tools/ConsentSync.ts --write` generates from this block (`--check` fails on drift), and takes one yes. Show it here, in these words or your own with every service, endpoint and pre-approval kept, and ask "install LifeOS on these terms?" only when `ConsentSync.ts ack` does not exit 0. The yes is only informed once the user has seen it.

> **No warranty.** LifeOS is free and open source, provided as is, without warranty of any kind. It runs with access to your files, shell and accounts, so securing the machine it runs on is your responsibility.
>
> Installing LifeOS Core puts files under `~/.claude` and its data folder `~/.config/LIFEOS/USER`, adds the shell command, font and background services named below, and starts those services on this machine. This is all of it.
>
> **Background services Core starts** (macOS launchd; on Linux the ones with a systemd unit):
> - Pulse dashboard server (`com.lifeos.pulse`): serves the dashboard on `127.0.0.1:31337`, reachable only from this machine, and stays running. Its usage page reads your Claude login, and your Codex login if you have one, to show plan usage from api.anthropic.com and chatgpt.com.
> - Pulse menu-bar app (`com.lifeos.pulse-menubar`), macOS only. The icon shows status and opens the dashboard. It builds with `swiftc` from Xcode Command Line Tools (`xcode-select --install`).
> - Model sync (`com.lifeos.modelsync`): daily at 05:10, downloads Anthropic's public model list and price table, which needs no key. About once a month it also runs one short Claude Code session on your own login to confirm which model a subagent really runs on.
>
> **Optional services you can turn on individually.** All three are off by default.
> - Pulse deriver (`com.lifeos.deriver`): once a day around 03:00 and at login, summarizes your local learning records with one inference call on your own model login.
> - Conduit (`com.lifeos.conduit`): every 120 seconds, records what you are working on. What it records is listed next.
> - Conduit insight builder (`com.lifeos.conduit.insight`): hourly, sends a short summary of what Conduit recorded to your model login and stores a one-paragraph read. It skips the call when nothing is new.
>
> **What Conduit records.** It stores everything on this machine under `LIFEOS/USER/CONDUIT/`, and keeps raw event logs for 30 days.
> - App focus: the name of the frontmost app at each poll. No window titles, no screen contents, no keystrokes.
> - Git commits: the subject line and time of new commits in the git repos you list. No repos are listed by default.
> - LifeOS sessions: the project name of each LifeOS work session, read from the local work log.
> - GitHub activity: your commits and pull request titles, read through your `gh` login. Off by default.
>
> The hourly read sends only app names with minutes, session names, commit subjects and pull request titles. It never sends file contents. The hourly Conduit read and daily deriver call go to Anthropic (Claude login) or OpenAI (Codex login), whichever CLI you signed in with. Conduit contacts `api.github.com` through `gh` only if you turn on its GitHub source. Turn off any source, or all of Conduit, in `LIFEOS/USER/CONDUIT/config.json` (`enabled: false`).
>
> **An earlier install.** If the installer finds an earlier LifeOS install, or a backup of one you point it at, it copies that install's own files (your profile, goals, notes and memory) into this one on this machine. Its key file comes across only when this install has none yet; otherwise the installer names each key the old install had and this one lacks, for you to enter. It fills in what is missing and replaces only files this install has never changed; a file edited in both is left as it is and named for you to settle.
>
> **Also installed by default.** Each can be left out by name.
> - Hooks: scripts Claude Code runs on this machine at session start and around prompts and tool calls (memory, nudges, voice when you add a voice key). A few send text to the model login you already use: session naming sends the start of your prompts, and session-end hooks send a short account of what the session changed, with excerpts of the changed code and of the docs that name it. One session-end hook reads your Claude login to fetch your plan usage from `api.anthropic.com`, and voice hooks send notifications to Pulse on `127.0.0.1:31337`. Hooks contact nothing else unless you turn on a check that names its host (live deploy checks look up your own domains through `cloudflare-dns.com`).
> - Statusline, tips, spinner verbs, agents, commands and workflows: files and `settings.json` keys.
> - Statusline refresher (`statusline-refresh`, on the Workflows dispatcher): every minute, refreshes what the statusline shows. It reads your Claude login, and your Codex login if you have one, to show plan usage from `api.anthropic.com` and `chatgpt.com`, and fetches tides from `api.tidesandcurrents.noaa.gov`. `/statusline off` stops it.
> - Statusline weather: sends your IP address to `ipinfo.io` and the resulting location to `open-meteo.com`. Setting `location` turns off the `ipinfo.io` call; `preferences.statusline.weather: false` turns off both.
> - A `lifeos` command in your shell startup file (`~/.zshrc`, `~/.bashrc` or fish config), backed up first. It launches Claude Code with LifeOS loaded; plain `claude` stays as it was.
> - Hack Nerd Font, from Homebrew or `github.com/ryanoasis/nerd-fonts`, so the statusline icons draw.
> - Derived-file sync (`com.lifeos.derivedsync`; on macOS a Workflow on the Workflows dispatcher, `com.lifeos.workflows-dispatcher`): rebuilds summary files from your own files, every five minutes on macOS and when one of them changes on Linux. Local only.
> - Work sweep (`com.lifeos.worksweep`): hourly, files and closes issues in your private GitHub work repository through your `gh` login. It does nothing until you set a work repository up.
>
> **Network endpoints Core contacts.**
> - `github.com`, `api.github.com`: fetching the release at install and at update.
> - `registry.npmjs.org`: the open-source packages a few tools need, installed by `bun install` at install and at update.
> - `ourlifeos.ai`: the release's published sha256, which the download must match before anything in it is unpacked.
> - `bun.sh`: only if bun is missing. A yes to this text on the terminal installs it; nothing asks again.
> - `platform.claude.com`: the daily model sync.
> - `localhost:31337`: Pulse, nothing beyond this machine.
>
> Core contacts nothing else on its own. A service that needs a key (voice, mail, calendar, Cloudflare) is named when you pick it.
>
> **Commands Core pre-approves.** Shell commands run inside Claude Code's sandbox. There they can write only in the folder you are working in, your temp folder and your LifeOS data, never in LifeOS code, settings, your configuration, skill customizations or git metadata; they cannot read credential files, and cannot reach an internet host you have not allowed. Inside the sandbox, commands run without a prompt. Outside it, Core pre-approves only routine read and file commands and local git commands, listed under `permissions.allow` in `settings.json`; `bunx`, `bun run`, `bun` on a script (LifeOS tools included), `git rm`, `git fetch`, `git pull`, `git push`, `ssh`, `scp`, `rsync`, `curl`, `launchctl start` and `launchctl stop`, and any command that names a credential file, ask before they run outside it, and anything that needs the network, such as a push, has to leave it. On Linux the sandbox needs `bubblewrap` and `socat` (the installer says so if they are missing); without them, commands follow the permission rules alone. Claude's own web fetch and web search run without asking. Edits through Claude's edit tool are pre-approved only in your own data (`LIFEOS/USER` and `LIFEOS/MEMORY`), except your identity and preference files, your configuration folder, skill customizations and workflow definitions, which ask; an edit to LifeOS code, hooks, skills or settings asks first, and credential files such as `~/.netrc` and `~/.ssh` keys are never read.
>
> To leave any service or default out, answer no and re-run with `LIFEOS_DECLINE=<names>` (for example `LIFEOS_DECLINE=pulse-menubar,statusline`), or tell your assistant after the install. Declining Pulse means no dashboard and no voice notifications. No hook asks Pulse for permission decisions, so declining it turns off no permission check.

**The mechanical part is one command.** Once the consent is given, read the user's declines from `printenv LIFEOS_DECLINE` (a comma list; empty means none) plus anything they named in reply, then run `bun Tools/InstallAll.ts --yes --json --components <the list minus their declines>` (`--decline-services <csv>` for core services they refused, `--no-hooks` if they declined hooks, `automode` in `--components` only after its own yes). Without `--yes` it prints the plan, which is the dry run to show the user. It runs steps 4–7, the first `Tools/RenderIdentity.ts --apply` pass of 9(d) and the USER-tree migrations, then installs the core background services and exits non-zero unless every one is loaded and Pulse answers `/healthz`; it is the command the release boot test runs. Read its `steps`, `services` and `error` fields for the step-9 report. What stays with you: step 3's Preflight, the identity questions, step 8's alias, 9.6, 9.7, 10, and the strict 9(d) pass at the Interview hand-off.

1. **DetectEnv** — `bun Tools/DetectEnv.ts`. **If `isDevTree`, stop:** print the refusal and exit. **If `harness.confidence` is `"assumed"`, take the harness you are running in** (you know it; ask nothing) — a leftover `~/.claude` must not send a non-Claude-Code install down the Claude Code path (hooks + `lifeos` alias both require the `claude` CLI).
2. **ScanConflicts** (read-only) — `bun Tools/ScanConflicts.ts`: existing hooks, skill-name collisions, a populated config tree. LifeOS places no `CLAUDE.md`; one the user already has is kept, and the `lifeos` launcher leaves to it only the startup files it actively `@`-imports (see Gotchas).

3. **Preflight** (read-only) — `bun Tools/Preflight.ts` with the component and service decline lists the install will use (`--components` naming any extra the user asked for, `--decline-services` naming declined core services). On macOS it checks `swiftc` for the Core menu-bar app unless `--decline-services` includes `pulse-menubar`, and `make` and the C and C++ compilers only when `pulse-desktop` is selected. Exit 0 is ready; exit 1 names a missing tool, which is installed with the user's yes before Preflight runs again; exit 3 names a tool installed outside `PATH`.

### — LifeOS Core (steps 4–6, 8; one consent) —

4–6. **Core placement** — InstallAll runs InstallSettings, DeployCore, ScaffoldUser and LinkUser; read each child report in its JSON. Facts you need when one fails:
   - DeployCore reports the Core names, their dependency closure, the skills placed, and every skill available from the local payload. Use the default selection for setup. If the user asks for specific extra skills now, pass `--skills Art,Broadcast` to InstallAll with their chosen names. Use `--skills all` if they ask for everything.
   - `settings.json` comes only from `bun Tools/InstallSettings.ts`, never a hand copy: it expands `$HOME`/`~` in `env` values, and the harness injects env values verbatim (#1404/#1451), so a hand copy creates a real `$HOME/` junk directory at runtime.
   - LinkUser gives the USER tree and the config root local git history and never creates a remote (public issues #1897, #2036); report its `repo` and `configRepo`.
5b. **DetectInference** — `bun Tools/DetectInference.ts` (dry run), then `--apply` → writes `USER/CONFIG/inference-vendor.json` from the Claude and Codex CLI logins already on the machine. It never reads out a credential and keeps a hand-edited file. Optional keys go in with `bun LIFEOS/TOOLS/Secrets.ts set <KEY>` (no echo, 0600), never pasted into chat.
6b. **Import an earlier install (only when one exists)** — when DetectEnv reports `existingInstall`, stage it without asking: the consent the user gave names this import, and staging makes nothing live. On a fresh machine do nothing (a backup the principal mentions later is imported then). Run `bun Tools/ImportPrevious.ts --from <dir> --apply --json`. It copies the whole backup into quarantine outside USER, and its report carries only counts by category, never a name from the backup. Give the user the report's `summary`, one line each, starting with its first line ("Only import a backup you made yourself: what you bring in has the same say over your assistant as your own setup."), then the counts ("312 notes", "3 API keys for this install's .env: OPENAI_API_KEY, ..."; only known provider names are named, the rest counted) and, on their own lines, each group of files that needs its own yes, with the reason the summary gives (settings, documents outside the identity and memory folders, skill customizations, the files the assistant reads at every start, and the files that run commands or control access). Only identity and memory documents are part of the one yes. If they want to look at a category, tell them to run `bun ~/.claude/skills/LifeOS/Tools/ImportPrevious.ts --show <category>` in their own terminal window; never run it yourself or through `!`, so the backup's names stay out of this conversation. On their one yes, run `bun Tools/ImportPrevious.ts --activate --all-reviewed --json`, which brings in the identity and memory documents: new files come in, untouched templates are replaced after a backup (installer ISC-92), files the user edited in both installs stay as they are (outcome `conflict`; name the count in the closing report and, for any they want from the backup, run `--activate <id>` after their yes on that one), and only API keys reach the `.env`. Every other file stays staged (outcome `needs-own-yes`) unless it already matches the live one: ask the user to run `--show own-yes` in their own terminal, which groups the files with the reason each needs its own yes, then ask about each file by its id, one at a time, and for each yes run `bun Tools/ImportPrevious.ts --activate <id> --json` for that one file. Only then run `bun Tools/Migrate.ts --from <the old install's VERSION> --apply` so imported v7 files reach the current layout, and `bun Tools/RenderIdentity.ts --apply` again so imported names render. The activation's `next` ends at the Interview's ContextCheckin, which reviews the imported context.

### — Enhancements (step 7) —

7. **Enhancements** — install the default components below minus any the user named in `LIFEOS_DECLINE` or in reply to the consent; the consent text listed them, so there is no list to confirm. Helm, Pulse Desktop dependencies, the three optional services and auto mode are not offered on the first run: the closing report names them in one line, and each installs when the user asks for it by name. The statusline weather segment sends the user's IP address to `ipinfo.io` and the resulting location to `open-meteo.com` (off with `preferences.statusline.weather: false` or by setting `location`), and the nerd font comes from Homebrew or `github.com/ryanoasis/nerd-fonts`. Add each chosen extra to `--components` using its component name; step 3's Preflight ran with the same lists. Both deployers refuse dev trees, make backups before writes, and support reruns.

   | Component | What it deploys | Default |
   |-----------|-----------------|---------|
   | `hooks` | Algorithm nudges, memory, voice — most features need these | **default** |
   | `statusline` | `LIFEOS_StatusLine.sh` + `settings.json` `statusLine`; set `preferences.temperatureUnit` to the user's locale (payload default `celsius`); the weather segment calls ipinfo.io and open-meteo.com unless `location` is set, and `preferences.statusline.weather: false` turns both off (public issue #2151, @corobis) | **default** |
   | `tooltips` | `settings.json` `spinnerTipsOverride` — LifeOS Claude-Code tips, shipped public-clean in `install/settings.enhancements.json` | **default** |
   | `spinnerverbs` | `settings.json` `spinnerVerbs` — custom spinner verbs: a neutral list shipped in `install/settings.enhancements.json`, replaced by the user's own `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/LifeOS/spinnerVerbs.json` when that file exists | **default** |
   | `agents` | the shipped `agents/` tree (copyMissing, never overwrites) | **default** |
   | `commands` | the public slash commands (shipped in `install/commands/`, copyMissing, never overwrites) | **default** |
   | `workflows` | the public Workflow-tool scripts in `install/workflows/` (`UpgradeFanout.js`, which the Upgrade skill invokes by name; copyMissing, never overwrites — public issue #1953) | **default** |
   | `helm` | optional terminal configuration through `LIFEOS/DOCUMENTATION/Terminal/install.sh`: Ghostty + Helm config by default (Rex with `--rex` when the user already has Rex, which is in beta and never installed by script; kitty with `--kitty`, used on a Linux machine that has kitty and no Ghostty), the herdr config template (Ghostty or kitty only, copied when absent), the shell layer sourced from `~/.zshrc`, Hammerspoon hotkeys when Hammerspoon is installed. Skipped, not failed, on Windows and on Linux without Ghostty or kitty | **off unless explicitly asked for** |
   | `pulse-desktop` | macOS Pulse Desktop dependencies, including the native terminal module. To install the app, run `bun run install-app` from `<configRoot>/LIFEOS/PULSE/Desktop` | **off unless explicitly asked for** |
   | `conduit` / `conduit.insight` / `deriver` | the optional capture and inference services described above, each selectable by name | **off unless explicitly asked for** |
   | `nerd font` | Hack Nerd Font installed, and the user's terminal set to draw with it — the statusline, the response format's section icons and the optional herdr sidebar are Nerd Font symbols, and without the font every one of them is a broken box | core |
   | `pulse` | the Pulse dashboard as a background service (`:31337`): `launchd` on macOS, `systemd --user` on Linux. A core service: `InstallAll.ts` installs it with the other core services unless declined | core |
   | `worksweep` / `derivedsync` | background jobs: `launchd` on macOS, `systemd --user` on Linux. On macOS `derivedsync` is the shipped `derivedsync` Workflow (a 5-minute poll on the Workflows dispatcher), and an older `com.lifeos.derivedsync` launchd file watch is booted out once the workflow is scheduled (public issue #2322, @cristbc) | **default** |
   | `automode` | `settings.json` `permissions.defaultMode: "auto"` + `skipAutoPermissionPrompt` + `skipDangerousModePermissionPrompt` — the assistant stops asking before file edits and command runs | **off unless explicitly asked for** |

   - **automode → never on the first run; ask only when the user raises it** (they ask for fewer prompts, or name it). Enable it by including `automode` in the explicit component list, or by running `bun Tools/DeployComponents.ts --apply --components automode`. When they raise it, ask once, in these words or your own, and do not sell it. This is the one source of the consent wording; `INSTALL.md`'s Rules point here:

     > There's one more thing you can turn on: **auto mode**. Right now I ask you before I edit a file or run a command. With auto mode on I stop asking — I can edit files and run commands under the roots you've configured (`~/.claude` and `~/Projects` by default) without a prompt each time.
     >
     > That's a good trade if you're one person on your own machine, running your own system. It's the wrong choice on a shared or work machine, or if you want to see each action before it happens.
     >
     > It adds no permission rule for anything that reaches off this machine, and `ssh`, `scp`, `rsync`, `curl` and `git push` stay off the allow list. It does not make them ask, though: in auto mode a classifier decides every command that is not on a list, and the shipped auto-mode settings treat `bunx`, `git`, `curl` and `wrangler` as routine in your workspace, so those can run without a prompt. What stays blocked in either mode is the deny list: force-pushes, `curl | sh`, `rm -rf` on your home or `~/.claude`, and reading `.env`. Other commands that can reach the network, such as `gh` or a script that makes a request, are not named anywhere.
     >
     > It's reversible whenever you want. `bun Tools/DeployComponents.ts --apply --components automode --revoke` puts the prompts back exactly as they are right now.
     >
     > Do you want it on? Leaving it off is the normal answer.

     **Anything other than a clear yes is a no.** Silence, "not sure", "maybe later", or a question you answered but they never came back to → leave it off and move on. The conservative settings are already in place; declining costs nothing and needs no action. On the first run it stays off; the step-9 report says so, so they know what they ended up with.

   - **nerd font → done means the user sees icons, not boxes, in the terminal they actually use.** The statusline, the response format's section marks and optional herdr tab icons are Nerd Font symbols in the Private Use Area; a terminal not drawing with a Nerd Font shows each one as an empty box, and the user's first session looks broken. Installing the font is half of it: their terminal has to use it. How to get there on their OS and terminal is yours to work out, without a question: where only the user can act (a GUI font picker), the first reply's closing line names the one setting to change, and nothing waits on it. Facts you need:
     - The font is **Hack Nerd Font**, the one the shipped Helm `config.ghostty` (and `kitty.conf`) names, so Helm needs no further change. Use the Mono variant (`Hack Nerd Font Mono`) for other terminals; it keeps every symbol one cell wide.
     - Homebrew cask: `brew install --cask font-hack-nerd-font`. Without Homebrew, the pinned release is `https://github.com/ryanoasis/nerd-fonts/releases/download/v3.4.0/Hack.zip`.
     - A terminal loads fonts at launch, so an already-open window keeps showing boxes until it is restarted. If they want to keep their own font, a terminal's non-ASCII or fallback font setting pointed at the Nerd Font is enough.
     - Back up any terminal config file before you change it, and tell them what changed.
   - **hooks → `bun Tools/InstallHooks.ts --apply`** (Claude Code only; other harnesses per `INSTALL.md` § Harness integration). It backs up `settings.json`, reports `pruned` retired registrations and `missing` hook files, and never duplicates.
   - **everything else → `bun Tools/DeployComponents.ts`** (dry run, then `--apply --all`, or `--components <csv>` naming what is left after a decline). Services use `launchd` on macOS and `systemd --user` on Linux and are skipped on Windows.
   - Core services the user explicitly declined (`--decline-services`) are recorded in `USER/CONFIG/services.json` so the workflow integrity check does not flag them as missing and later runs skip them. A service the user was never asked about is installed, never recorded as declined.
   - **Verify (two evidence classes)** per applied component: Pulse → `curl 127.0.0.1:31337/healthz` = 200; statusline/tooltips/spinnerverbs → re-read `settings.json` shows the key set; agents/commands/workflows → files present under `agents/` / `commands/` / `workflows/`; helm → `helm doctor` prints no `✗` line; nerd font → the font files are installed AND the user's terminal draws icons, not boxes: your terminal-font change is read back from the config you edited; print a line of Nerd Font symbols (`printf '\uf140 \uf0eb \uf071 \uf058\n'`) and tell them in one line that boxes mean the window needs a restart (a statement, not a question); background jobs → `launchctl print gui/<uid>/<label>` (macOS) or `systemctl --user list-units --all` (Linux) shows the label loaded, the same check `DeployComponents.ts` `serviceLoaded()` runs; automode → re-read `settings.json` shows `permissions.defaultMode: "auto"` with both skip flags `true` if they said yes, and the mode absent with both flags `false` if they didn't.
8. **Wire the launch command (Core)** — this is the step that makes LifeOS *load*. The constitutional layer — the response format, verification doctrine, security protocol, the whole operating contract — lives in `install/LIFEOS/CONSTITUTION.md` and is **not** loaded by a plain `claude` session. It loads only when the harness is launched with that file appended to its system prompt. So installed LifeOS needs its own launch command: LifeOS ships no `CLAUDE.md`, so a plain `claude` session gets no LifeOS context at all, neither the constitution nor the identity files nor the Preferences.

   The payload ships the launcher — `install/LIFEOS/TOOLS/lifeos.ts` — which spawns Claude with one `--append-system-prompt-file` holding the constitution followed by the startup files `LIFEOS/TOOLS/StartupContext.ts` names: the principal and DA identity files and the Preferences (plus the banner and MCP-profile handling). Wire a `lifeos` command that calls it into your human's shell. **Back up the rc file first and show the exact line you added.** The consent text lists this line, so a matching consent ack covers it; without one, it waits for the consent's yes like every other change. Use the real `<configRoot>` from `DetectEnv` (e.g. `~/.claude`) — never hardcode a home path.

   - **Claude Code (zsh / bash)** — append to `~/.zshrc` (or `~/.bashrc`):
     ```
     alias lifeos='bun "<configRoot>/LIFEOS/TOOLS/lifeos.ts" -s "<configRoot>/LIFEOS/CONSTITUTION.md"'
     ```
     fish: `alias lifeos "bun <configRoot>/LIFEOS/TOOLS/lifeos.ts -s <configRoot>/LIFEOS/CONSTITUTION.md"; funcsave lifeos`. After this, **`lifeos` launches Claude with the constitution, the identity files and the Preferences**; plain `claude` stays vanilla (which is fine — the user opts in by launching `lifeos`).

     **Upgrade path — migrate stale pre-7.x aliases.** Pre-7.x installs wired a `pai` launch alias (`cd ~/.claude && claude`, or `bun ~/.claude/PAI/ACTIONS/pai.ts`). The `PAI/` tree no longer exists and the bare-`claude` form launches without the constitution, so check the rc for these, and (with permission, rc backed up) comment them out and repoint the same alias name at the launcher above — the human's muscle-memory `pai` keeps working. `install.sh` does this automatically at bootstrap; do it here when the human ran setup without the bootstrap script. Never touch an alias containing `CONSTITUTION` (current) or `WORKFLOWS/Actions/lifeos.ts`.

   - **Any other harness** — load the same file the way that harness takes a system prompt. If it has no way, load it as context and tell your human plainly that the constitution is loading as context, not as a system prompt.

   If your human declines the shell edit, give them the one-line launch command to run by hand so the constitution still loads:
   ```
   bun <configRoot>/LIFEOS/TOOLS/lifeos.ts -s <configRoot>/LIFEOS/CONSTITUTION.md
   ```
8b. **Pulse health** — `bun Tools/PulseHealth.ts audit` (read-only; `--json`). Its status block goes in the step-9 report, with any `–` NOT RUN check reported as not run. A user who rewrites a template copy marks it with `LIFEOS/PULSE/Tools/MarkCustomized.ts`.
9. **Verify (four evidence classes)** — (a) the startup files resolve: `bun <configRoot>/LIFEOS/TOOLS/StartupContext.ts write` exits 0 (it throws when the constitution or the Preferences is missing) and the file it prints, the prompt `lifeos` appends, carries the identity files, always checked because it is Core; (b) if the user opted into `hooks`, a probe session shows the mode banner / context injection fire. If hooks were declined, skip (b) and say why it matters: the mode banner and the memory/voice loop are hook-enforced, so recommend hooks unless there is a reason to decline; (c) the **launch command is wired**: grep the shell rc for the `lifeos` alias, or confirm the user was handed the manual one-line launch.

   (d) **No identity placeholder survives.** `Tools/RenderIdentity.ts` is the one tool; never call `substituteTree` by hand (a bare `HOME` key once rewrote every `HOME` substring across 146 `.ts` files, public issue #1484, @docxology).

   - **Two passes, by design.** InstallAll's `--apply` pass fills what `LIFEOS_CONFIG.toml` already knows and leaves the scaffold names (`Aria`, `Your Name`) `pending`, because a rendered token is gone. The Interview hand-off's `--apply --strict` run is the gate, over the same seven surfaces Doctor's `identity-placeholders` probe checks.
   - On exit 1, read `error`, `next` and `survivors`, fix the config value named, and re-run; if survivors persist, say so rather than closing the install.
9.6. **Doctor** — `bun <configRoot>/LIFEOS/TOOLS/Doctor.ts` (before or after the Interview). Put its table in the closing report and ask nothing: each ❌ waits for first use, when the runtime names it and the user can fix it then, leave it, or turn it off for good (`Doctor.ts decline <name>`). Only a broken inference login stops here, since the first reply needs it. Declining `codex` turns off the cross-vendor (second-lab) audits; reviews still run on one vendor and say so. `GETTING-STARTED.md` walks each tool for the human.
9.7. **Tex (when asked)** — never offered on the first run; the closing report names it in one line, and `GETTING-STARTED.md` describes it. When the user asks, say this, in these words or your own: "Do you want to text your DA from your iPhone? It is the same DA, with the same memory and tools, over iMessage. It is free on Linq's Hobby plan, which gives your DA a shared iMessage number for up to 20 contacts, and it needs this Mac to stay on and a Cloudflare account." Yes → walk `LIFEOS/DOCUMENTATION/Setup/Relay.md` with them in order: the human runs `linq signup` themselves (it creates their Linq account), every key goes in with `bun LIFEOS/TOOLS/Secrets.ts set <KEY>`, then `deploy.ts first`, `tex-worker.json`, `LinqSetup.ts` and the bridge service. Done when their first text to the Linq number gets a 👀 and a reply; until then report Tex as set up but not proven. No or later → leave it: `SetupInventory.ts status` keeps listing Tex as optional and off, and nothing else in LifeOS needs it. Never sign them up for Linq or deploy the Worker without that yes.
10. **Transition** — print: "Setup complete. Now let's get you into LifeOS —" and roll into `Intents/Interview.md`.

### Intent-to-Flag Mapping

| Situation | `Tools/RenderIdentity.ts` flags |
|---|---|
| ImportPrevious brought names in (6b) | `--apply` |
| Install lives somewhere other than `$CLAUDE_CONFIG_DIR` / `~/.claude` | `--config-root <dir>` |

| Situation | `Tools/ImportPrevious.ts` flags |
|---|---|
| Preview what an earlier install or backup would bring over, write nothing | `--from <dir>` |
| Stage an earlier install or backup in quarantine (nothing goes live) | `--from <dir> --apply --json` |
| After the principal's one yes on the category summary, make the identity and memory documents live | `--activate --all-reviewed --json` |
| Bring in any other staged file, after the principal read it with `--show own-yes` and said yes to that file | `--activate <id> --json` |
| Take one staged file over this install's edited one, after the principal's yes on that file | `--activate <id> --json` |
| The principal wants to see the staged names in a category (they run it, in their own terminal) | `--show <category>` |
| Read the report as data (counts, conflicts, missing key names, `next`) | add `--json` |
| The report refuses the old `LIFEOS/USER` link as outside `--from`, and the principal confirms its target is the old install's data home | add `--data-home <that data home>` (only the command line can widen this; the backup's settings never do) |
| Install lives somewhere other than `$CLAUDE_CONFIG_DIR` / `~/.claude` | `--config-root <dir>` |

| Situation | `Tools/Migrate.ts` flags |
|---|---|
| USER data was brought over from an earlier install (ImportPrevious), so its older shape needs migrating | `--from <that install's VERSION> --apply` |
| Preview those migrations first, write nothing | `--from <that install's VERSION>` |

| Situation | `Tools/DetectInference.ts` flags |
|---|---|
| Show which logins were found and the file it would write | (none) |
| Write `inference-vendor.json` from the logins found | `--apply` |
| Replace a hand-edited `inference-vendor.json` | `--apply --force` |

## Gotchas

- **Restoring a deleted page source is ScaffoldUser's job.** `Tools/ScaffoldUser.ts --apply` copies every missing file from the USER template tree and never overwrites one that exists, which covers what the retired standalone Pulse-setup Scaffold did (2026-10-13). The tree is `--skill-root <release>/LifeOS` when passed, else `pulse_templates_dir` in the skill's USER `Config.md`, else the shipped `install/USER/`; `PulseHealth.ts audit` compares against the same configured tree when it lists templates with no `USER/` copy.
- **A `CLAUDE.md` the user wrote is left alone and changes nothing about startup.** Setup places none (the template and its ActivateImports step were retired 2026-11-08), and an upgrade backs up and removes one LifeOS wrote. The `lifeos` launcher still loads every startup file; it leaves a file to CLAUDE.md only when CLAUDE.md actively `@`-imports that exact path (`StartupContext.claudeMdImports`), so nothing loads twice and nothing goes missing. Say in the step-9 report that one is present.
