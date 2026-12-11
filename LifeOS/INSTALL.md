# Install LifeOS

**Contents:** Your security is your responsibility · For you (the human) — 10 seconds · For the AI assistant · What you get on each setup (be honest about this) · Uninstall · Rules you must follow

**The primary way to install LifeOS is to give this document to your AI and say "install this."**

LifeOS is AI-native, so the install is too. You hand this file (or its link) to whatever AI assistant you already use, and it does the whole install for you — on your OS, on your harness, with your permission at every step. You can also read it yourself and follow along; it's the same document either way.

---

## Your security is your responsibility

LifeOS is free and open source, provided as is, without warranty of any kind. It runs with access to your files, shell and accounts, so securing the machine it runs on is your responsibility.

Before anything is installed, you will be asked: *"Do you understand that LifeOS comes with no warranty and that securing your system is your responsibility?"* The install goes ahead only if you answer yes.

---

## For you (the human) — 10 seconds

Paste this to your AI — Claude Code, Cursor, Cline, Codex, Gemini CLI, or any coding assistant that can read files and run commands:

> **Read https://ourlifeos.ai/install and install LifeOS for me.**

Prefer a terminal? There's a shell shortcut for Claude Code on macOS/Linux:

```
curl -fsSL https://ourlifeos.ai/install.sh | bash
```

The bootstrap shows the one consent and asks the responsibility question before it contacts GitHub to resolve or fetch the release. After a yes, it places the skill and starts the first run on your terminal (it reads `/dev/tty`, so the pipe from curl does not matter): three questions (what to call you, what to call your assistant, what you want done first), then it installs LifeOS Core and opens your first session on that first task. If Claude Code is not signed in yet, the first run opens its sign-in before the questions. Voice, keys, projects and TELOS wait until you ask (`/interview setup`). With no terminal to hand over, or when it runs inside an agent, it starts nothing and prints the next command, `/LifeOS setup`, for the agent to run. On an existing install the next command is the update chain, not a fresh setup.

If bun is missing or too old, the bootstrap asks on your terminal before installing it. A scripted install, in CI or anywhere without a terminal, installs bun only with `LIFEOS_AUTO_INSTALL_BUN=1`; `LIFEOS_AUTO_INSTALL_BUN=0` never installs it.

Setup installs LifeOS Core. It includes the launcher, the first-run interview, goals and memory, and general-purpose skills for research, writing, development, and verification. LifeOS also installs the skills Core and its runtime tools need.

The other shipped skills are already in the release on disk. Run `lifeos add --list` to see what's available and what you've installed. Run `lifeos add Art` to add Art or `lifeos add Art,Broadcast` to add several at once. Each invocation also places the skills those choices need and their slash commands. Use `lifeos add --all` for the full library. During setup, `InstallAll.ts --skills all` requests the full library and `--skills Art,Broadcast` adds those names to Core.

Everything below is written for the AI doing the install.

---

## For the AI assistant

You are installing LifeOS for your human. The install is **additive**: you touch only LifeOS's own files until they say yes to an integration step. Done looks like this:

- The newest LifeOS release is on disk, and `bun Tools/DetectEnv.ts` (run from the LifeOS skill directory) has reported the OS, the harness enum (`claude-code` / `opencode` / `hermes` / `cursor` / `openclaw` / `unknown`), the config root, and whether LifeOS is already present. **Every path you use comes from that output — don't assume `~/.claude` or any single harness.**
- The fetched skill's `Intents/Setup.md` ran to its end and rolled into `Intents/Interview.md`. Setup is the agent-led install sequence: the one consent (not asked again when the bootstrap already took it), Core and its defaults minus anything your human declined, the `lifeos` launch command, verification and the Doctor check all live there, and the Interview asks the same three questions the terminal first run asks. Do not run its tools from this page first: running `DeployCore`, `ScaffoldUser`, `LinkUser` or `InstallHooks` here and again in Setup asks your human twice for the same change.
- Your human has heard, plainly, which row of the table below they got.

### Responsibility gate — ask this first, before anything else

Before you check, fetch or write anything, show your human the "Your security is your responsibility" section above and ask, in these words:

> "Do you understand that LifeOS comes with no warranty and that securing your system is your responsibility?"

Proceed only on a clear yes. On anything else, stop, install nothing, and tell them LifeOS installs only after they accept that responsibility. Never answer it for them, and never treat silence, "install this" or a standing approval as the yes. The bootstrap refuses to run without a terminal unless it carries their yes as `LIFEOS_ACCEPT_RESPONSIBILITY=yes`, so set that variable only after they said yes.

### Capability gate — stop here if you fail it

You need to be able to (1) read and write files on this machine, and (2) run shell commands. If you cannot do both, **stop now**, begin nothing, and tell your human:

> "I can't install LifeOS from here — I don't have file and command access on your machine. Run this from a coding harness like Claude Code, Cursor, Cline, Codex, or Gemini CLI, or use the terminal shortcut on the install page."

### Prerequisites and the release

- **bun** runs the install tools (they're TypeScript). If `bun --version` fails, install it with your human's yes and re-check:
  - macOS / Linux: `curl -fsSL https://bun.sh/install | bash`
  - Windows: `powershell -c "irm https://bun.sh/install.ps1 | iex"`
- **git** and a network connection, to fetch the release. (Or use a local release directory if your human already has one.)
- **Xcode Command Line Tools on a stock Mac** (`xcode-select --install`) supply git and the Swift compiler for the Core Pulse menu-bar app. Preflight accepts Homebrew git and checks `swiftc` separately when the menu-bar app is selected. `make` and the C and C++ compilers are required only for the optional Pulse Desktop component on macOS.

The public repo is `github.com/danielmiessler/LifeOS` (the same `owner/name` the release stamps as the `LIFEOS_REPO` default in `install/install.sh`). The release to fetch is its newest GitHub Release, tag `vX.Y.Z`: `https://github.com/danielmiessler/LifeOS/releases/latest` redirects to `.../releases/tag/vX.Y.Z`, and the tarball is `https://github.com/danielmiessler/LifeOS/archive/refs/tags/vX.Y.Z.tar.gz` (HTTPS, no auth). The skill is the `LifeOS/` directory inside it. The simplest correct fetch is the bootstrap, which resolves that tag, reads the digest record the release publishes at `https://ourlifeos.ai/releases/<tag>.sha256`, downloads the archive at the commit that record names, refuses to unpack it unless its sha256 matches (a missing record or a mismatch stops the install), and backs up any prior skill to `<configRoot>/.lifeos-skill-backups/` (never inside `skills/`, where the harness would load it as a second LifeOS skill):

```
curl -fsSL https://ourlifeos.ai/install.sh | LIFEOS_NO_LAUNCH=1 LIFEOS_ACCEPT_RESPONSIBILITY=yes bash
```

`LIFEOS_VERSION=x.y.z` forces one tag, and `LIFEOS_SRC=<dir>` installs from a local release directory. Run the setup or update command the bootstrap prints. In Setup (step 3), run `bun Tools/Preflight.ts` from the LifeOS skill directory with the components and services the install will use. Include `--components pulse-desktop` if selected and `--decline-services pulse-menubar` if declined. Preflight reports missing tools, why they are needed, and how to install them. Exit 0 means ready. Exit 1 means a required tool is missing. Install it with your human's yes and run Preflight again. Exit 3 means a tool is installed outside `PATH`. Add its directory to `PATH`, reload the shell, and restart the installer. If bun is in `~/.bun/bin`, run `~/.bun/bin/bun Tools/Preflight.ts` to see the report.

### Harness integration

- **Claude Code** — `InstallHooks.ts --apply` (Setup step 7) merges the hook set into `settings.json`, backing it up first. LifeOS places no `CLAUDE.md`: the `lifeos` command (Setup step 8) loads the constitution, the identity files and the Preferences as one system prompt. The hooks light up the always-on behavior: the response format, the memory loop, per-turn context injection.
- **Any other harness** — you know your own harness better than this page does, so install LifeOS into it the way it loads context, a system prompt and lifecycle hooks. What you are wiring: the system prompt `<configRoot>/LIFEOS/CONSTITUTION.md` followed by the startup files `LIFEOS/TOOLS/StartupContext.ts` names (the identity files and the Preferences; the constitution's § Context map is the routing table), and the hook set in `install/hooks/hooks.json` (`LIFEOS/CODEX/` holds a front door already built for Codex). Write only config your harness actually reads, and tell your human plainly what you wired and what it couldn't take.

---

## What you get on each setup (be honest about this)

| Harness / OS | Skill + USER data + Pulse | Always-on behavior (response format, memory loop, context injection) |
|---|---|---|
| **Claude Code — macOS / Linux** | ✅ | ✅ full (native hooks) |
| **Claude Code — Windows** | ❌ not supported yet: hook commands and memory writes fail there, and Windows is in the backlog for a future release | ❌ |
| **Cursor / Cline / Codex / Gemini / other** | ✅ | ⚠️ as much as that harness supports; your AI tells you what it wired and what it couldn't |
| **Chat-only assistants (no files / no commands)** | ❌ | ❌ — install stops at the capability gate |

Full-doctrine features additionally depend on the external tools in the capability check (codex, browser, Cloudflare, ElevenLabs). Without one, the dependent feature runs degraded **and says so** — it never silently pretends. The Doctor table is the live source of truth for what's on.

## Uninstall

`lifeos uninstall` (or `bun <configRoot>/skills/LifeOS/Tools/Uninstall.ts`) previews the removal. Confirm the plan before adding `--apply`, as described in `Intents/Uninstall.md`. Everything the install wrote outside your data goes, the bootstrap's setup state and skill backups included. The plan lists service units for the selected config root and reports units belonging to other roots under `leftInPlace`. It restores a backed-up terminal config only when removing that config's Helm symlink. Removed files go into `~/.lifeos-uninstalled-<timestamp>/`. Your own skills and the config root's `.env` stay. Use `--purge-user` only if you also want to move your personal data into the trash.

## Rules you must follow

- **Additive, never clobbering.** Only add what's missing; never overwrite or delete a populated dir or a file you didn't create.
- **Permission before every mutation.** Show the exact change; back up `settings.json` before editing it; wait for a yes. One documented exception: the `install.sh` bootstrap, by invocation, migrates stale pre-7.x launch aliases (rc backed up first; skip with `LIFEOS_SKIP_ALIAS=1`) and appends capture rules to the config-root `.gitignore` — running the bootstrap is the consent for those two bounded setup mutations. After the bootstrap, AI-led setup changes nothing the one consent did not name without asking first. This rule governs the install itself and holds whatever they leave out with `LIFEOS_DECLINE`; **auto mode** (off by default, turned on only when they ask for it by name) changes how the assistant asks *after* the install, never how you install it.
- **Never write a harness's config that it won't read.** Honest degrade beats an inert install.
- **The launch command loads the constitution — don't skip it.** A plain `claude` session gets no LifeOS context at all: LifeOS ships no `CLAUDE.md`, so it loads neither `CONSTITUTION.md` nor the identity files nor the Preferences. The `lifeos` command (`Intents/Setup.md` step 8), or the harness's system-prompt flag, is what turns the operating contract on. Wire it, or the install is missing its whole constitutional layer.
- **Refuse to run inside the LifeOS source repo** (detected via source-repo markers). Never mutate a maintainer's live system.
- **One install = one principal.** LifeOS is a personal system: its identity, TELOS and memory describe exactly one person. A second person (or a second account for the same person) gets a separate install — its own config root (`CLAUDE_CONFIG_DIR`) and its own personal tree (`LIFEOS_CONFIG_DIR`, default `~/.config/LIFEOS`) — never a shared one. <!-- public issue #2035, @ozymandiasscz2 -->
