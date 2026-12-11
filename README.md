<p align="center">
  <br />
  <img src="https://raw.githubusercontent.com/danielmiessler/LifeOS/main/images/lifeos-logo-full.png" alt="LifeOS" width="460">
  <br />
</p>

<div align="center">

**The AI-powered Life Operating System that helps you hill climb to wherever you're going**

[![Typing SVG](https://readme-typing-svg.demolab.com?font=Fira+Code&weight=500&size=24&pause=1000&color=8B5CF6&center=true&vCenter=true&width=600&lines=Hill+climb+to+wherever+you%27re+going;Intent+Engineering+for+Your+AI;Current+State+%E2%86%92+Ideal+State;Direction%2C+not+just+execution;Open+source.+Free.+Forever.)](https://github.com/danielmiessler/LifeOS)

[![Stars](https://img.shields.io/github/stars/danielmiessler/LifeOS?style=flat&logo=github&logoColor=white&label=Stars&color=FFB000&cacheSeconds=1800)](https://github.com/danielmiessler/LifeOS/stargazers)
[![Forks](https://img.shields.io/github/forks/danielmiessler/LifeOS?style=flat&logo=github&logoColor=white&label=Forks&color=6366F1)](https://github.com/danielmiessler/LifeOS/network/members)
[![Last Commit](https://img.shields.io/github/last-commit/danielmiessler/LifeOS?style=flat&logo=git&logoColor=white&label=Updated&color=F97316)](https://github.com/danielmiessler/LifeOS/commits/main)
[![Contributors](https://img.shields.io/github/contributors/danielmiessler/LifeOS?style=flat&logo=githubsponsors&logoColor=white&label=Contributors&color=EC4899)](https://github.com/danielmiessler/LifeOS/graphs/contributors)

[![Release](https://img.shields.io/github/v/release/danielmiessler/LifeOS?style=flat&logo=github&label=Release&color=22C55E)](https://github.com/danielmiessler/LifeOS/releases)
[![License](https://img.shields.io/github/license/danielmiessler/LifeOS?style=flat&label=License&color=60A5FA)](https://github.com/danielmiessler/LifeOS/blob/main/LICENSE)
[![Built with Claude](https://img.shields.io/badge/Built_with-Claude-D4A574?style=flat&logo=anthropic&logoColor=white)](https://claude.ai/code)

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Bun](https://img.shields.io/badge/Bun-14151A?style=flat&logo=bun&logoColor=white)](https://bun.sh)
[![Pulse](https://img.shields.io/badge/Pulse-included-06B6D4?style=flat&logo=activitypub&logoColor=white)](https://ourlifeos.ai)
[![Community](https://img.shields.io/badge/Community-Discord-5865F2?style=flat&logo=discord&logoColor=white)](https://discord.gg/danielmiessler)

**[Website](https://ourlifeos.ai)** · **[Install](#install)** · **[Walkthrough](https://youtu.be/Le0DLrn7ta0)** · **[Docs](./DOCS.md)** · **[Releases](https://github.com/danielmiessler/LifeOS/releases)**

</div>

---

<a href="https://github.com/danielmiessler/LifeOS/releases/tag/v10.0.215.1"><img src="https://raw.githubusercontent.com/danielmiessler/LifeOS/main/Releases/v10.0.215.1/art/release-art.png" width="100%"></a>

LifeOS 10.0.215.1, Built for Your First Hour, is out. The [release notes](./Releases/v10.0.215.1/README.md) cover everything that changed since 8.761.0.

**LifeOS** is the AI harness that moves you from your current state to your ideal state. Models are already extraordinary at executing; what they almost never get is clear direction on what to do. LifeOS is an **intent engineering platform**: it captures who you are, what you care about, and what you're ultimately trying to achieve, then conveys that intent to your AI on every task—and verifies the output against it.

Because it carries your full intent, everything you do gets better—building apps, starting a business, creative projects, *basically anything*. Intent engineering is still prompting: it's the WHAT layer of it, productized. ([From Prompt Engineering to Intent Engineering](https://danielmiessler.com/blog/intent-engineering).)

> [!NOTE]
> The system works toward your ideal state through steps you can verify. It calls the quality it aims for Euphoric Surprise.

**Status:** Version 10.0.215.1 | **License:** [MIT](https://github.com/danielmiessler/LifeOS/blob/main/LICENSE)

<div align="center">

### ⭐ If LifeOS is useful to you, star the repo

Stars help more people find the project and keep it moving. It takes one click.

[![Star LifeOS on GitHub](https://img.shields.io/github/stars/danielmiessler/LifeOS?style=for-the-badge&logo=github&logoColor=white&label=Star%20LifeOS&color=8B5CF6)](https://github.com/danielmiessler/LifeOS)

</div>

---

## What's new in 10

10.0.215.1 is the first public release since 8.761.0. The full list is in the [release notes](./Releases/v10.0.215.1/README.md).

What it does now:

- The rules that run LifeOS are one document. The Algorithm lives inside `LIFEOS/CONSTITUTION.md`, and doctrine is the Constitution plus your Preferences. The Algorithm is five sections of it, 11.8 KB, with eleven criteria that decide when a run is complete.
- A fix reads verified only with a recorded proof (`LIFEOS/REVIEW/Review.ts prove`), and a check counts only after it has failed a known-bad case once.
- Security is one design across every way in, described door by door in `LIFEOS/DOCUMENTATION/Security/SecurityModel.md`. The model treats instructions inside content as data. In auto mode, which the terminal uses only after you say yes to it, Claude Code's judge rules on any action that sends data out or changes how the system behaves. Native deny rules limit what a session can reach, and new installs enable Claude Code's Bash sandbox, which runs on macOS and on Linux with bubblewrap and socat. Text sessions add the texting guard, a hook every tool call passes through.
- Fleet sends workers to your other machines over key-only SSH, carrying only their task folder.
- Council puts one question to a strong model from each of Anthropic, OpenAI and Google, with a blind first round and then cross-examination.
- Pulse is redrawn: pages grouped by what you need, a ⌘K search, layouts that work at phone width and 26 themes.

Easier to start:

- Setup asks for one consent and three answers: what to call you, what to call your assistant and what you want done first. Everything else waits until you need it.
- A fresh install places the 22 Core skills and the skills they depend on. `lifeos add --list` shows the rest of the library, and `lifeos add <skill>` places one.
- `lifeos` starts in the folder you ran it from and keeps your `ANTHROPIC_API_KEY` unless you set subscription-only billing. `lifeos update` updates LifeOS, and `lifeos update claude` updates Claude Code.
- The installer fetches the newest published release, checks it against the published sha256 and will not put an older release in place of its own. On a Mac without the Xcode Command Line Tools, the terminal install skips the menu-bar app and prints how to add it later.
- Pulse starts with sample data, each sampled card marked Sample, until you set that page up.
- `lifeos uninstall` previews what it would remove, and `lifeos uninstall --apply` removes the `com.lifeos` jobs, the LifeOS hooks in your settings and the shell alias.

Upgrading from 8.761.0: ask your AI to update LifeOS, or hand it [INSTALL.md](./LifeOS/INSTALL.md). It asks before it changes anything and backs up each file it replaces.

---

## ⚠️ Your security is your responsibility

> [!WARNING]
> Look, this thing is extremely powerful. It reads your files, runs your shell and acts in your accounts, which is exactly why it's useful and exactly why securing the machine it runs on is on you. It's free, MIT-licensed and comes with no warranty, so nobody is coming to rescue your dotfiles. Treat it like a brilliant new hire with root access: great to have, worth watching.

The installer won't start until you agree to that. The details are in [SECURITY.md](./SECURITY.md).


---

## Install

LifeOS ships as **one self-contained skill** — the `LifeOS/` directory is the entire distribution. There's no full-directory clone and nothing to copy into place by hand.

**Give it to your AI.** Paste this into Claude Code — or Cursor, Cline, Codex, Gemini CLI, any coding assistant that can read files and run commands:

> **Read https://ourlifeos.ai/install and install LifeOS for me.**

Your AI reads the [install guide](./LifeOS/INSTALL.md) and takes you through the same steps as the terminal install below.

For Claude Code on macOS or Linux, the terminal install is one line:

```
curl -fsSL https://ourlifeos.ai/install.sh | bash
```

It fetches the newest published release (`LIFEOS_VERSION=x.y.z` picks a specific one), refuses an archive whose sha256 doesn't match the published digest, and asks on your terminal before installing bun. The [quickstart](./DOCS.md#quickstart) walks through the same steps.

### Prerequisites

- macOS or Linux (Linux support is partial — the Pulse menu bar is macOS-only). Windows isn't supported yet.
- A working [Claude Code](https://docs.claude.com/claude-code) setup for the terminal install
- [Bun](https://bun.sh), which the bootstrap can install with your permission
- git. On a stock Mac it comes with the Xcode Command Line Tools (`xcode-select --install`), which also build the Pulse menu-bar app. Without them the terminal install skips the menu-bar app and tells you how to add it later; the AI-led setup asks you to install them or to leave the menu-bar app out.
- An [ElevenLabs API key](https://elevenlabs.io/) (optional — enables voice notifications)

### What the installer does

1. **Consent.** The installer shows the LifeOS Core consent before anything is fetched and goes ahead only on your yes. LifeOS is free and open source, provided as is, without warranty of any kind. It runs with access to your files, shell and accounts, so securing the machine it runs on is your responsibility. Installing LifeOS Core puts files under `~/.claude` and its data folder `~/.config/LIFEOS/USER`, adds the shell command, font and background services named below, and starts those services on this machine. This is all of it. It also lists, in full, the background services Core starts, the optional services you can turn on, the network endpoints Core contacts and the commands it pre-approves. To leave any service or default out, answer no and re-run with `LIFEOS_DECLINE=<names>` (for example `LIFEOS_DECLINE=pulse-menubar,statusline`), or tell your assistant after the install.
2. **Three questions.** The first run asks nothing after the consent but the Interview's three questions. Every other choice takes its default or waits for first use: extras, auto mode, Helm, optional services, Tex, keys and Doctor's fixes are named once in the closing report and asked when you reach for them. The questions: what to call you, what to call the assistant and what you want done first.
3. **Extras later.** The other shipped skills are already in the release on disk. Run `lifeos add --list` to see what's available and what you've installed. Run `lifeos add Art` to add Art or `lifeos add Art,Broadcast` to add several at once. Each invocation also places the skills those choices need and their slash commands. Use `lifeos add --all` for the full library.

### First session

The first run opens your first session on the task you named. After that, start LifeOS with `lifeos`; a plain `claude` session starts without the LifeOS system prompt. Run `/interview` any time to keep personalizing your DA — mission, goals, challenges, preferences. The scaffold files at `USER/` are functional defaults; the interview upgrades them to your real identity and populates the Pulse dashboard with real data.

### Uninstall

`lifeos uninstall` previews what it would remove, and `lifeos uninstall --apply` removes it: the `com.lifeos` jobs, the LifeOS hooks in your settings, the shell alias and the files the installer placed. Removed files move to `~/.lifeos-uninstalled-<timestamp>/` instead of being deleted. Your own skills and your data in `~/.config/LIFEOS` stay unless you add `--purge-user`.

---

## What you get

- **A Digital Assistant (DA)** — named by you, voiced by you, running as a peer. It ships named Aria on ElevenLabs' public default voice and stays silent until you add an ElevenLabs key. The first run asks whether to keep the name, and `/interview` personalizes the rest.
- **TELOS** — your mission, goals, beliefs, challenges, and wisdom captured in structured files. This is your durable intent: the why behind every what, framed into every task.
- **The Algorithm** — one loop that turns a vague ask into a testable spec (the ISA) and climbs toward it on evidence, scaling its own effort to the work.
- **Pulse** — a local daemon on port 31337 that provides voice notifications, observability, scheduled tasks, and a Life Dashboard. It runs as a launchd service on macOS and a systemd user service on Linux, with a menu-bar app on macOS. A fresh install shows sample data, marked Sample, until you set each page up.
- **Skills** — A fresh install places the 22 Core skills, general-purpose ones for research, writing, development, and verification, plus the skills they depend on. `lifeos add` places more from the 96 skills shipped in the release.
- **Cortex (memory)** — persistent typed storage that compounds across sessions (KNOWLEDGE for durable notes, WORK for active projects, LEARNING for meta-patterns).

---

## Core Components

What actually makes LifeOS work: the **unique features** — the parts you won't find anywhere else. Anything a good harness already provides on its own (built-in subagents, for example) isn't listed; this is only what LifeOS adds. See them live on **[ourlifeos.ai](https://ourlifeos.ai)**.

- **Current State → Ideal State** — The whole philosophy in one line: name where you are, name where you want to be, then close the gap with steps you can check. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md))
- **Intent Engineering** — The platform's defining job: capture what you ultimately want — TELOS for your life, ISAs per task — and convey that intent to your AI on every run, then verify the output against it. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md))
- **General Hill Climbing** — The loop under everything. Your ideal state is the top of the hill, broken into testable criteria that tell up from down. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md))
- **Euphoric Surprise** — The metric the whole climb aims at: a response so good you say it out loud, "OMG, this is brilliant," rated a 9 or 10. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md))
- **TELOS** — Where you write down who you are and what you're trying to do: your mission, goals, problems, strategies, beliefs, and challenges. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md))
- **The Algorithm** — The centerpiece. The unified thinking system that takes a vague request, turns it into a hard-to-vary ISA, and climbs toward it with verified iteration, closing each criterion only on real evidence. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Algorithm/AlgorithmSystem.md))
- **Workflows** — The execution layer for work that follows known steps. A workflow is a typed graph: each step is done by code, a model, a judgment-layer question, an agent, or a human, and data passes between steps only through JSON Schema contracts that are checked before anything runs. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Workflows/WorkflowsSystem.md))
- **ISA System** — The Ideal State Artifact — one document that captures what "done" looks like as verifiable criteria. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/ISA/ISASystem.md))
- **Cortex** — The memory system — everything LifeOS knows, as a product of its own. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Memory/MemorySystem.md))
- **Synapse** — The input router. Anything that crosses your attention — a link, a video, a PDF, a spoken thought — enters through one capture contract, is preserved instantly in the amber ledger (the write-ahead journal), graded against what you're actually trying to do, and routed where it belongs. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Synapse/SynapseSystem.md))
- **Census** — The current state of everything you own. Domains, servers, apps, accounts, keys, and devices held as one graph rather than a list, so you can ask what you have, what depends on what, and what a single compromise would reach. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Census/CensusSystem.md))
- **Replay** — The one record of what happened, named for what it makes possible: replaying any past moment. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Replay/ReplaySystem.md))
- **Vigil** — The always-on monitoring layer. Every subsystem and scheduled job writes what happened to one event log in one schema, through a local outbox, so an emitter never waits on Vigil or breaks when it is down. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Vigil/VigilSystem.md))
- **Ledger** — The change-tracking system. Every change gets the right version and leaves a queryable record — system edits classified and bumped (Major.Minor.Feature.Patch across the OS and every component), an append-only update registry, integrity-gated shipping, drift nagging, and a deploy event for everything that ships anywhere. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Ledger/LedgerSystem.md))
- **The Skill System** — Self-activating, composable units of domain expertise. A skill is deterministic code wrapped in a natural-language trigger, so the right capability fires the moment you describe the task — no menu, no command to remember. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Skills/SkillSystem.md))
- **The Hook System** — Deterministic lifecycle interception. Hooks run at fixed points across a session — before a tool call, after output, at session start and stop — and enforce the rules a model can't be trusted to remember every time. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Hooks/HookSystem.md))
- **Pulse** — The Life Dashboard — the live surface onto the whole system. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/PulseSystem.md))
- **Observability** — The agents dashboard — a live kanban of every run and every agent working. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Observability/ObservabilitySystem.md))
- **Voice** — Spoken notifications. The system talks to you — work milestones, completions, alerts — in a voice you choose, so you can stay in flow without watching the terminal. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Notifications/NotificationSystem.md))
- **Learning** — Every run reflects on itself. What worked, what didn't, and what a smarter version would have done gets captured and fed back into how the system behaves next time. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Memory/MemorySystem.md))
- **Security** — Privacy and safety are enforced, not assumed. One design covers every way in: the model treats instructions inside content as data, Claude Code's auto-mode judge rules on actions that send data out once you turn auto mode on, and deny rules plus the Bash sandbox, where the host supports it, limit what a session can reach. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Security/README.md))
- **Tex** — Text your DA over iMessage and the real DA answers, with the same memory, identity, and security rules as a terminal session. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Tex/TexSystem.md))
- **Custom Spinner Verbs** — The small touch that makes the system feel alive. While LifeOS works, the statusline shows a custom animated working-verb — your own vocabulary, colors, and animation — alongside rotating tips about the system. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Spinner/SpinnerSystem.md))
- **Custom Tooltips** — Context where you need it. The dashboard's tooltips and freshness indicators explain what each number, chart, and badge means the moment you hover — so the surface teaches itself instead of sending you to a manual. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/Tooltips.md))
- **Integrated Evals** — Assay is the one eval system: every eval and every judge in LifeOS runs through it (`LIFEOS/DOCUMENTATION/Assay/AssaySystem.md` § One eval system). ([reference](./LifeOS/install/skills/Assay/SKILL.md))
- **Helm** — The optional LifeOS terminal. Rex is the Helm terminal (`bash ~/.claude/LIFEOS/DOCUMENTATION/Terminal/install.sh --rex`): it keeps every session alive in its own server, Helm adds the chord set and floating panes, and LifeOS hooks put each Claude session's status icon and name on its sidebar row, so you can see every run at a glance. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Terminal/Helm.md))
- **Computer Use** — The single front door (`skills/ComputerUse`) for driving browsers and native macOS apps. ([reference](./LifeOS/install/LIFEOS/DOCUMENTATION/ComputerUse/ComputerUseSystem.md))

---

## 🧩 Skills

A fresh install places the 22 Core skills. Run `lifeos add --list` to see the other skills in the release, each with a one-line description. Run `lifeos add Art` to add one, or browse the [public skill catalog](https://ourlifeos.ai/skills).

---

## Architecture at a glance

The installer lays the system down under your engine's config dir (`~/.claude/` for Claude Code):

```
~/.claude/
├── settings.json                 # Claude Code config: hooks, permissions, sandbox
├── LIFEOS/                       # the engine room
│   ├── CONSTITUTION.md           # the Constitution: the system prompt, holding the rules and the Algorithm
│   ├── ALGORITHM/                # Algorithm version history and changelog
│   ├── DOCUMENTATION/            # every subsystem fully documented
│   ├── PULSE/                    # daemon, menu bar, voice server, scheduled tasks
│   ├── TOOLS/                    # CLI utilities (Inference, GenerateTelosSummary, etc.)
│   ├── MEMORY/                   # durable knowledge + active work state
│   └── USER/                     # YOUR data, linked from ~/.config/LIFEOS/USER — identity, TELOS/, DA_IDENTITY, etc.
├── skills/                       # the Core skills plus any you add with lifeos add
├── agents/                       # specialist subagent definitions
└── hooks/                        # lifecycle integration (SessionStart → Stop)
```

The DA loads the Constitution, your identity files and your Preferences at every session start (the `lifeos` launcher appends them as one system prompt, from the list in `LIFEOS/TOOLS/StartupContext.ts`; there is no CLAUDE.md, so a plain `claude` session runs the installed hooks without this system prompt). Doctrine is exactly two documents: the Constitution and your Preferences. Every skill, agent, and hook composes with these durable contexts. The distribution unit is the single `LifeOS/` skill — the tree above is what it *installs*, not what ships in the repo.

---

## ❓ FAQ

### How is LifeOS different from using an AI coding agent on its own?

Your AI engine — Claude Code, Cursor, Codex — gives you raw executing capability. LifeOS is the intent layer that aims it:

- **Persistent memory** — Your DA remembers past sessions, decisions, and learnings
- **Custom skills** — Specialized capabilities for the things you do most
- **Your context** — Goals, contacts, preferences, all available without re-explaining
- **Intelligent routing** — Requests can trigger the relevant skill or workflow automatically
- **Testable done-criteria** — Work closes on evidence against what you actually wanted
- **Self-improvement** — The system modifies itself based on what it learns

Your engine does the executing. LifeOS makes sure it's executing the right thing.

### What engine does LifeOS run on?

Any high-end one. LifeOS is engine-agnostic by design — it's built on universal primitives (hooks, skills, context files, agentic routing), not one vendor's features. The code is TypeScript and Bash, and the core ideas — TELOS, the Algorithm, skills, memory — port to any capable agent.

The project is built and run on [Claude Code](https://docs.claude.com/claude-code), so that's the most-tested path today. Claude Code on macOS gets the full system. On Linux the core runs the same way with Pulse as a systemd user service; the menu-bar app is macOS-only, and Claude Code's Bash sandbox needs bubblewrap and socat. Other harnesses, such as Cursor, Codex or Gemini CLI, get the skill, your data and Pulse, plus as much of the always-on behavior as the harness supports; your AI tells you what it wired. Windows isn't supported yet.

### How is this different from fabric?

[Fabric](https://github.com/danielmiessler/fabric) is a collection of AI prompts (patterns) for specific tasks. It's focused on *what to ask AI*.

LifeOS is infrastructure for *how your DA operates* — intent, memory, skills, routing, context, self-improvement. They're complementary. Many LifeOS users integrate Fabric patterns into their skills.

### What if I break something?

Recovery is straightforward:

- **Back up first** — Before any upgrade: `cp -r ~/.claude ~/.claude-backup-$(date +%Y%m%d)`, and the same for `~/.config/LIFEOS`, where your data lives
- **USER/ is safe** — Neither the installer nor an upgrade overwrites what you wrote in `USER/`. An upgrade changes a file there only through a recorded migration (such as carrying an old rules file into `PREFERENCES.md`), after writing a backup it reads back
- **Settings merge, not overwrite** — When `settings.json` exists, the installer backs it up and adds only what is missing: absent keys, the LifeOS hooks, and the shipped deny and ask rules. It also removes pre-approvals LifeOS has retired. Your own hooks, statusline, and custom config are preserved
- **Git-backed** — Version control everything, roll back when needed
- **History is preserved** — Your DA's memory survives mistakes
- **DA can fix it** — Your DA helped build it, it can help repair it
- **Re-install** — Run the installer again; on an existing install it runs the update flow, not a fresh setup

---

## Post-install customization

- **DA identity + voice** — `/interview` personalizes your DA's name, voice, personality, and relationship framing.
- **TELOS** — `/interview` (TELOS phase) populates your mission, goals, beliefs, challenges, wisdom.
- **Voice pronunciation** — edit `~/.claude/LIFEOS/USER/PRINCIPAL/PRONUNCIATIONS.json` for custom phonetic overrides.
- **Pulse port** — defaults to 31337, bound to loopback. Set `LIFEOS_PULSE_BIND_ALL=1` in `~/.claude/.env` if you need LAN access (phone, other machines).
- **Menu bar app** — on macOS the installer builds the Swift menu bar app with the Xcode Command Line Tools. If they were missing, run `xcode-select --install`, then `bun ~/.claude/LIFEOS/TOOLS/Services.ts install --only pulse-menubar --yes`.

---

## Documentation

Start with the [quickstart and guides](./DOCS.md). See the [documentation site](https://docs.ourlifeos.ai) for more.

- [System architecture](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeosSystemArchitecture.md)
- [LifeOS thesis](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md)
- [The Constitution and the Algorithm](./LifeOS/install/LIFEOS/CONSTITUTION.md)
- [Skill system](./LifeOS/install/LIFEOS/DOCUMENTATION/Skills/SkillSystem.md)
- [Hook system](./LifeOS/install/LIFEOS/DOCUMENTATION/Hooks/HookSystem.md)
- [Pulse system](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/PulseSystem.md)
- [Cortex memory system](./LifeOS/install/LIFEOS/DOCUMENTATION/Memory/MemorySystem.md)

---

## Troubleshooting

**Install didn't complete?** Run the [quickstart command](./DOCS.md#quickstart) again. The bootstrap detects an existing installation and routes it to the update flow.

**Voice server not found:** the voice server lives at `LIFEOS/PULSE/VoiceServer/`. Re-run setup if it wasn't wired.

**Pulse won't start / port 31337 conflict:** `lsof -i :31337` to find the conflicting process. To move Pulse, set a top-level `port` in `LIFEOS/PULSE/PULSE.toml` or the `PULSE_PORT` environment variable, or kill the conflicting process.

**Menu bar icon doesn't appear:** `launchctl list | grep pulse` should show `com.lifeos.pulse-menubar` loaded. If not, install it with the `Services.ts` command under Post-install customization.

---

## Philosophy

The number one problem with AI systems is direction, not execution. Models will happily build the wrong thing brilliantly. LifeOS exists so that never happens to you: it holds what you ultimately want — your mission, your goals, your definition of done — and conveys it to your AI on every single task.

You name your DA. You configure your voice. You capture your TELOS. The DA starts every session with your identity and Preferences, pulls in TELOS and the rest when the work calls for it, and operates as a peer, not a tool. The whole system works on one central concept: moving from your Current State to your Ideal State in pursuit of Euphoric Surprise.

---

## 🎯 Roadmap

Follow [open feature requests](https://github.com/danielmiessler/LifeOS/issues) and [release notes](https://github.com/danielmiessler/LifeOS/releases) for current plans and shipped changes.

---

## 🌐 Community

**GitHub Discussions:** [Join the conversation](https://github.com/danielmiessler/LifeOS/discussions)

**Community Discord:** LifeOS is discussed in the [community Discord](https://danielmiessler.com/upgrade) along with other AI projects

**Twitter/X:** [@danielmiessler](https://twitter.com/danielmiessler)

**Blog:** [danielmiessler.com](https://danielmiessler.com)

### Star History

<!-- Self-hosted chart: star-history.com's embed API 500s on repos this size
     (10s timeout re-fetching ~17K stargazers per render). Regenerate at release:
     bun LIFEOS/TOOLS/GenerateStarHistory.ts danielmiessler/LifeOS images/star-history.svg -->
<a href="https://star-history.com/#danielmiessler/LifeOS&Date">
 <img alt="Star History Chart" src="https://raw.githubusercontent.com/danielmiessler/LifeOS/main/images/star-history.svg" width="800" />
</a>

---

## Contributing

Browse [open issues](https://github.com/danielmiessler/LifeOS/issues), fork the repository, and test your change on a fresh install. Submit a pull request with examples and test results. Architecture changes go through the upgrade process described in the Constitution (§ The Algorithm).

When a community fix or report lands in the system, the author gets credited in the code comment at the fix site, in the release notes, and in the Credits section below. LifeOS's public repo is generated from a private source tree, so community PRs are ported into source with credit rather than merged directly — same fix, durable across releases.

---

## License

LifeOS is released under the [MIT License](https://github.com/danielmiessler/LifeOS/blob/main/LICENSE).

---

## Credits

LifeOS is built in the open, and the community's pull requests, forensic bug reports, and fresh-install writeups directly shape every release.

**Anthropic and the Claude Code team** — First and foremost. You are moving AI further and faster than anyone right now. Claude Code is the foundation that makes all of this possible.

**[IndyDevDan](https://www.youtube.com/@indydevdan)** — For great videos on meta-prompting and custom agents that have inspired parts of LifeOS.

### Contributors

<p align="center">
<a href="https://github.com/0bsolescence"><img src="https://avatars.githubusercontent.com/u/3450362?v=4&s=64" width="48" height="48" alt="0bsolescence" title="0bsolescence"></a>
<a href="https://github.com/0ut5ider"><img src="https://avatars.githubusercontent.com/u/88666133?v=4&s=64" width="48" height="48" alt="0ut5ider" title="0ut5ider"></a>
<a href="https://github.com/abseg"><img src="https://avatars.githubusercontent.com/u/205130163?v=4&s=64" width="48" height="48" alt="abseg" title="abseg"></a>
<a href="https://github.com/Albyoung"><img src="https://avatars.githubusercontent.com/u/63967249?v=4&s=64" width="48" height="48" alt="Albyoung" title="Albyoung"></a>
<a href="https://github.com/alessandro-estate-guru"><img src="https://avatars.githubusercontent.com/u/91763749?v=4&s=64" width="48" height="48" alt="alessandro-estate-guru" title="alessandro-estate-guru"></a>
<a href="https://github.com/alexfry-axeai"><img src="https://avatars.githubusercontent.com/u/308327483?v=4&s=64" width="48" height="48" alt="alexfry-axeai" title="alexfry-axeai"></a>
<a href="https://github.com/alloutflo"><img src="https://avatars.githubusercontent.com/u/33363574?v=4&s=64" width="48" height="48" alt="alloutflo" title="alloutflo"></a>
<a href="https://github.com/andife"><img src="https://avatars.githubusercontent.com/u/20612932?v=4&s=64" width="48" height="48" alt="andife" title="andife"></a>
<a href="https://github.com/anikinsasha"><img src="https://avatars.githubusercontent.com/u/60673011?v=4&s=64" width="48" height="48" alt="anikinsasha" title="anikinsasha"></a>
<a href="https://github.com/AntSentry"><img src="https://avatars.githubusercontent.com/u/199301471?v=4&s=64" width="48" height="48" alt="AntSentry" title="AntSentry"></a>
<a href="https://github.com/asdf8675309"><img src="https://avatars.githubusercontent.com/u/174058705?v=4&s=64" width="48" height="48" alt="asdf8675309" title="asdf8675309"></a>
<a href="https://github.com/Autodidact-med"><img src="https://avatars.githubusercontent.com/u/226200889?v=4&s=64" width="48" height="48" alt="Autodidact-med" title="Autodidact-med"></a>
<a href="https://github.com/aveneri"><img src="https://avatars.githubusercontent.com/u/65974380?v=4&s=64" width="48" height="48" alt="aveneri" title="aveneri"></a>
<a href="https://github.com/awluko"><img src="https://avatars.githubusercontent.com/u/7268351?v=4&s=64" width="48" height="48" alt="awluko" title="awluko"></a>
<a href="https://github.com/badosanjos"><img src="https://avatars.githubusercontent.com/u/10852769?v=4&s=64" width="48" height="48" alt="badosanjos" title="badosanjos"></a>
<a href="https://github.com/bak3r"><img src="https://avatars.githubusercontent.com/u/217476?v=4&s=64" width="48" height="48" alt="bak3r" title="bak3r"></a>
<a href="https://github.com/bassitone"><img src="https://avatars.githubusercontent.com/u/3283060?v=4&s=64" width="48" height="48" alt="bassitone" title="bassitone"></a>
<a href="https://github.com/bkolendowski"><img src="https://avatars.githubusercontent.com/u/76254268?v=4&s=64" width="48" height="48" alt="bkolendowski" title="bkolendowski"></a>
<a href="https://github.com/bnkath2o"><img src="https://avatars.githubusercontent.com/u/67447310?v=4&s=64" width="48" height="48" alt="bnkath2o" title="bnkath2o"></a>
<a href="https://github.com/bowlax"><img src="https://avatars.githubusercontent.com/u/25324730?v=4&s=64" width="48" height="48" alt="bowlax" title="bowlax"></a>
<a href="https://github.com/Bowlerjim"><img src="https://avatars.githubusercontent.com/u/8202776?v=4&s=64" width="48" height="48" alt="Bowlerjim" title="Bowlerjim"></a>
<a href="https://github.com/BS-WS04"><img src="https://avatars.githubusercontent.com/u/206668213?v=4&s=64" width="48" height="48" alt="BS-WS04" title="BS-WS04"></a>
<a href="https://github.com/bytebyrobert"><img src="https://avatars.githubusercontent.com/u/32384729?v=4&s=64" width="48" height="48" alt="bytebyrobert" title="bytebyrobert"></a>
<a href="https://github.com/cammcd"><img src="https://avatars.githubusercontent.com/u/88699750?v=4&s=64" width="48" height="48" alt="cammcd" title="cammcd"></a>
<a href="https://github.com/CarbonRaven"><img src="https://avatars.githubusercontent.com/u/226571135?v=4&s=64" width="48" height="48" alt="CarbonRaven" title="CarbonRaven"></a>
<a href="https://github.com/catchingknives"><img src="https://avatars.githubusercontent.com/u/35201177?v=4&s=64" width="48" height="48" alt="catchingknives" title="catchingknives"></a>
<a href="https://github.com/christauff"><img src="https://avatars.githubusercontent.com/u/1050379?v=4&s=64" width="48" height="48" alt="christauff" title="christauff"></a>
<a href="https://github.com/christianjgilman"><img src="https://avatars.githubusercontent.com/u/297078227?v=4&s=64" width="48" height="48" alt="christianjgilman" title="christianjgilman"></a>
<a href="https://github.com/Chuckos"><img src="https://avatars.githubusercontent.com/u/7759873?v=4&s=64" width="48" height="48" alt="Chuckos" title="Chuckos"></a>
<a href="https://github.com/Clausinho"><img src="https://avatars.githubusercontent.com/u/5921903?v=4&s=64" width="48" height="48" alt="Clausinho" title="Clausinho"></a>
<a href="https://github.com/corobis"><img src="https://avatars.githubusercontent.com/u/19496834?v=4&s=64" width="48" height="48" alt="corobis" title="corobis"></a>
<a href="https://github.com/coygeek"><img src="https://avatars.githubusercontent.com/u/65363919?v=4&s=64" width="48" height="48" alt="coygeek" title="coygeek"></a>
<a href="https://github.com/cristbc"><img src="https://avatars.githubusercontent.com/u/203428184?v=4&s=64" width="48" height="48" alt="cristbc" title="cristbc"></a>
<a href="https://github.com/czarekzm"><img src="https://avatars.githubusercontent.com/u/70715550?v=4&s=64" width="48" height="48" alt="czarekzm" title="czarekzm"></a>
<a href="https://github.com/dactylmedia"><img src="https://avatars.githubusercontent.com/u/148711391?v=4&s=64" width="48" height="48" alt="dactylmedia" title="dactylmedia"></a>
<a href="https://github.com/danielmiessler"><img src="https://avatars.githubusercontent.com/u/50654?v=4&s=64" width="48" height="48" alt="danielmiessler" title="danielmiessler"></a>
<a href="https://github.com/davdunc"><img src="https://avatars.githubusercontent.com/u/297012?v=4&s=64" width="48" height="48" alt="davdunc" title="davdunc"></a>
<a href="https://github.com/dedafrost"><img src="https://avatars.githubusercontent.com/u/29574809?v=4&s=64" width="48" height="48" alt="dedafrost" title="dedafrost"></a>
<a href="https://github.com/DG-AP"><img src="https://avatars.githubusercontent.com/u/266148275?v=4&s=64" width="48" height="48" alt="DG-AP" title="DG-AP"></a>
<a href="https://github.com/dissembler21-png"><img src="https://avatars.githubusercontent.com/u/310662203?v=4&s=64" width="48" height="48" alt="dissembler21-png" title="dissembler21-png"></a>
<a href="https://github.com/docxology"><img src="https://avatars.githubusercontent.com/u/6911384?v=4&s=64" width="48" height="48" alt="docxology" title="docxology"></a>
<a href="https://github.com/donovan-sec"><img src="https://avatars.githubusercontent.com/u/94144395?v=4&s=64" width="48" height="48" alt="donovan-sec" title="donovan-sec"></a>
<a href="https://github.com/DRAZY"><img src="https://avatars.githubusercontent.com/u/3577740?v=4&s=64" width="48" height="48" alt="DRAZY" title="DRAZY"></a>
<a href="https://github.com/Drizzt321"><img src="https://avatars.githubusercontent.com/u/15825517?v=4&s=64" width="48" height="48" alt="Drizzt321" title="Drizzt321"></a>
<a href="https://github.com/drpaulobernardy"><img src="https://avatars.githubusercontent.com/u/198827520?v=4&s=64" width="48" height="48" alt="drpaulobernardy" title="drpaulobernardy"></a>
<a href="https://github.com/dsather"><img src="https://avatars.githubusercontent.com/u/22476669?v=4&s=64" width="48" height="48" alt="dsather" title="dsather"></a>
<a href="https://github.com/dth0m"><img src="https://avatars.githubusercontent.com/u/6320945?v=4&s=64" width="48" height="48" alt="dth0m" title="dth0m"></a>
<a href="https://github.com/dukegrooves"><img src="https://avatars.githubusercontent.com/u/214806156?v=4&s=64" width="48" height="48" alt="dukegrooves" title="dukegrooves"></a>
<a href="https://github.com/ebrett"><img src="https://avatars.githubusercontent.com/u/6605?v=4&s=64" width="48" height="48" alt="ebrett" title="ebrett"></a>
<a href="https://github.com/elhoim"><img src="https://avatars.githubusercontent.com/u/178521?v=4&s=64" width="48" height="48" alt="elhoim" title="elhoim"></a>
<a href="https://github.com/emarcelcom"><img src="https://avatars.githubusercontent.com/u/31213069?v=4&s=64" width="48" height="48" alt="emarcelcom" title="emarcelcom"></a>
<a href="https://github.com/emory"><img src="https://avatars.githubusercontent.com/u/660055?v=4&s=64" width="48" height="48" alt="emory" title="emory"></a>
<a href="https://github.com/erf1nd0r"><img src="https://avatars.githubusercontent.com/u/18737086?v=4&s=64" width="48" height="48" alt="erf1nd0r" title="erf1nd0r"></a>
<a href="https://github.com/fayerman-source"><img src="https://avatars.githubusercontent.com/u/234407473?v=4&s=64" width="48" height="48" alt="fayerman-source" title="fayerman-source"></a>
<a href="https://github.com/folkerth"><img src="https://avatars.githubusercontent.com/u/3645538?v=4&s=64" width="48" height="48" alt="folkerth" title="folkerth"></a>
<a href="https://github.com/ForgottenFates7"><img src="https://avatars.githubusercontent.com/u/165483571?v=4&s=64" width="48" height="48" alt="ForgottenFates7" title="ForgottenFates7"></a>
<a href="https://github.com/garthsch"><img src="https://avatars.githubusercontent.com/u/34083587?v=4&s=64" width="48" height="48" alt="garthsch" title="garthsch"></a>
<a href="https://github.com/gjaworski86"><img src="https://avatars.githubusercontent.com/u/138796796?v=4&s=64" width="48" height="48" alt="gjaworski86" title="gjaworski86"></a>
<a href="https://github.com/GRyndStone"><img src="https://avatars.githubusercontent.com/u/277334488?v=4&s=64" width="48" height="48" alt="GRyndStone" title="GRyndStone"></a>
<a href="https://github.com/henrique-franze"><img src="https://avatars.githubusercontent.com/u/53534000?v=4&s=64" width="48" height="48" alt="henrique-franze" title="henrique-franze"></a>
<a href="https://github.com/hifiguy"><img src="https://avatars.githubusercontent.com/u/34317110?v=4&s=64" width="48" height="48" alt="hifiguy" title="hifiguy"></a>
<a href="https://github.com/hjbrandt"><img src="https://avatars.githubusercontent.com/u/34381881?v=4&s=64" width="48" height="48" alt="hjbrandt" title="hjbrandt"></a>
<a href="https://github.com/hjo20"><img src="https://avatars.githubusercontent.com/u/167745968?v=4&s=64" width="48" height="48" alt="hjo20" title="hjo20"></a>
<a href="https://github.com/HotSauceHacker"><img src="https://avatars.githubusercontent.com/u/31944906?v=4&s=64" width="48" height="48" alt="HotSauceHacker" title="HotSauceHacker"></a>
<a href="https://github.com/hydrohelix"><img src="https://avatars.githubusercontent.com/u/237067966?v=4&s=64" width="48" height="48" alt="hydrohelix" title="hydrohelix"></a>
<a href="https://github.com/HyggeHacker"><img src="https://avatars.githubusercontent.com/u/23063172?v=4&s=64" width="48" height="48" alt="HyggeHacker" title="HyggeHacker"></a>
<a href="https://github.com/IJASolutions"><img src="https://avatars.githubusercontent.com/u/246399781?v=4&s=64" width="48" height="48" alt="IJASolutions" title="IJASolutions"></a>
<a href="https://github.com/imrathion"><img src="https://avatars.githubusercontent.com/u/16126111?v=4&s=64" width="48" height="48" alt="imrathion" title="imrathion"></a>
<a href="https://github.com/IvanLeontev-stack"><img src="https://avatars.githubusercontent.com/u/277183241?v=4&s=64" width="48" height="48" alt="IvanLeontev-stack" title="IvanLeontev-stack"></a>
<a href="https://github.com/J0UH"><img src="https://avatars.githubusercontent.com/u/217747670?v=4&s=64" width="48" height="48" alt="J0UH" title="J0UH"></a>
<a href="https://github.com/jacobo-ortiz"><img src="https://avatars.githubusercontent.com/u/253987814?v=4&s=64" width="48" height="48" alt="jacobo-ortiz" title="jacobo-ortiz"></a>
<a href="https://github.com/jaylarr176"><img src="https://avatars.githubusercontent.com/u/262982030?v=4&s=64" width="48" height="48" alt="jaylarr176" title="jaylarr176"></a>
<a href="https://github.com/jbmml"><img src="https://avatars.githubusercontent.com/u/52386063?v=4&s=64" width="48" height="48" alt="jbmml" title="jbmml"></a>
<a href="https://github.com/jlacour-git"><img src="https://avatars.githubusercontent.com/u/154729646?v=4&s=64" width="48" height="48" alt="jlacour-git" title="jlacour-git"></a>
<a href="https://github.com/jmmarkiewicz"><img src="https://avatars.githubusercontent.com/u/75364832?v=4&s=64" width="48" height="48" alt="jmmarkiewicz" title="jmmarkiewicz"></a>
<a href="https://github.com/jnpkr"><img src="https://avatars.githubusercontent.com/u/1964102?v=4&s=64" width="48" height="48" alt="jnpkr" title="jnpkr"></a>
<a href="https://github.com/joecoxtech"><img src="https://avatars.githubusercontent.com/u/238977028?v=4&s=64" width="48" height="48" alt="joecoxtech" title="joecoxtech"></a>
<a href="https://github.com/JohnnyDisco7"><img src="https://avatars.githubusercontent.com/u/169404945?v=4&s=64" width="48" height="48" alt="JohnnyDisco7" title="JohnnyDisco7"></a>
<a href="https://github.com/jppattn-lgtm"><img src="https://avatars.githubusercontent.com/u/252708459?v=4&s=64" width="48" height="48" alt="jppattn-lgtm" title="jppattn-lgtm"></a>
<a href="https://github.com/justinkatz94-glitch"><img src="https://avatars.githubusercontent.com/u/247285317?v=4&s=64" width="48" height="48" alt="justinkatz94-glitch" title="justinkatz94-glitch"></a>
<a href="https://github.com/kaimagnus"><img src="https://avatars.githubusercontent.com/u/260860065?v=4&s=64" width="48" height="48" alt="kaimagnus" title="kaimagnus"></a>
<a href="https://github.com/kirmalyshev"><img src="https://avatars.githubusercontent.com/u/6062525?v=4&s=64" width="48" height="48" alt="kirmalyshev" title="kirmalyshev"></a>
<a href="https://github.com/kkeeling"><img src="https://avatars.githubusercontent.com/u/366274?v=4&s=64" width="48" height="48" alt="kkeeling" title="kkeeling"></a>
<a href="https://github.com/klausagnoletti"><img src="https://avatars.githubusercontent.com/u/24544601?v=4&s=64" width="48" height="48" alt="klausagnoletti" title="klausagnoletti"></a>
<a href="https://github.com/ksjayeshks"><img src="https://avatars.githubusercontent.com/u/30721718?v=4&s=64" width="48" height="48" alt="ksjayeshks" title="ksjayeshks"></a>
<a href="https://github.com/ksylvan"><img src="https://avatars.githubusercontent.com/u/1226059?v=4&s=64" width="48" height="48" alt="ksylvan" title="ksylvan"></a>
<a href="https://github.com/ktalons"><img src="https://avatars.githubusercontent.com/u/190567761?v=4&s=64" width="48" height="48" alt="ktalons" title="ktalons"></a>
<a href="https://github.com/lgangitano"><img src="https://avatars.githubusercontent.com/u/35337634?v=4&s=64" width="48" height="48" alt="lgangitano" title="lgangitano"></a>
<a href="https://github.com/lgertel"><img src="https://avatars.githubusercontent.com/u/634985?v=4&s=64" width="48" height="48" alt="lgertel" title="lgertel"></a>
<a href="https://github.com/lmbagley"><img src="https://avatars.githubusercontent.com/u/34258745?v=4&s=64" width="48" height="48" alt="lmbagley" title="lmbagley"></a>
<a href="https://github.com/lockyer-tech"><img src="https://avatars.githubusercontent.com/u/5252838?v=4&s=64" width="48" height="48" alt="lockyer-tech" title="lockyer-tech"></a>
<a href="https://github.com/loudoguno"><img src="https://avatars.githubusercontent.com/u/11282385?v=4&s=64" width="48" height="48" alt="loudoguno" title="loudoguno"></a>
<a href="https://github.com/lowk3y"><img src="https://avatars.githubusercontent.com/u/553127?v=4&s=64" width="48" height="48" alt="lowk3y" title="lowk3y"></a>
<a href="https://github.com/m4nt0de4"><img src="https://avatars.githubusercontent.com/u/176330864?v=4&s=64" width="48" height="48" alt="m4nt0de4" title="m4nt0de4"></a>
<a href="https://github.com/m4rkolson"><img src="https://avatars.githubusercontent.com/u/8377635?v=4&s=64" width="48" height="48" alt="m4rkolson" title="m4rkolson"></a>
<a href="https://github.com/m8ryx"><img src="https://avatars.githubusercontent.com/u/1161167?v=4&s=64" width="48" height="48" alt="m8ryx" title="m8ryx"></a>
<a href="https://github.com/maer"><img src="https://avatars.githubusercontent.com/u/1179730?v=4&s=64" width="48" height="48" alt="maer" title="maer"></a>
<a href="https://github.com/maikschneider"><img src="https://avatars.githubusercontent.com/u/696865?v=4&s=64" width="48" height="48" alt="maikschneider" title="maikschneider"></a>
<a href="https://github.com/markb0"><img src="https://avatars.githubusercontent.com/u/129977096?v=4&s=64" width="48" height="48" alt="markb0" title="markb0"></a>
<a href="https://github.com/MarnuLombard"><img src="https://avatars.githubusercontent.com/u/2191786?v=4&s=64" width="48" height="48" alt="MarnuLombard" title="MarnuLombard"></a>
<a href="https://github.com/MatiasBarboza"><img src="https://avatars.githubusercontent.com/u/44643591?v=4&s=64" width="48" height="48" alt="MatiasBarboza" title="MatiasBarboza"></a>
<a href="https://github.com/maxolasersquad"><img src="https://avatars.githubusercontent.com/u/177150?v=4&s=64" width="48" height="48" alt="maxolasersquad" title="maxolasersquad"></a>
<a href="https://github.com/mcardinali-data"><img src="https://avatars.githubusercontent.com/u/80674342?v=4&s=64" width="48" height="48" alt="mcardinali-data" title="mcardinali-data"></a>
<a href="https://github.com/mefsnef"><img src="https://avatars.githubusercontent.com/u/3519576?v=4&s=64" width="48" height="48" alt="mefsnef" title="mefsnef"></a>
<a href="https://github.com/mhaisham"><img src="https://avatars.githubusercontent.com/u/1680838?v=4&s=64" width="48" height="48" alt="mhaisham" title="mhaisham"></a>
<a href="https://github.com/mj-deving"><img src="https://avatars.githubusercontent.com/u/260693731?v=4&s=64" width="48" height="48" alt="mj-deving" title="mj-deving"></a>
<a href="https://github.com/Mutdogus"><img src="https://avatars.githubusercontent.com/u/156828?v=4&s=64" width="48" height="48" alt="Mutdogus" title="Mutdogus"></a>
<a href="https://github.com/mvoehringer"><img src="https://avatars.githubusercontent.com/u/2719466?v=4&s=64" width="48" height="48" alt="mvoehringer" title="mvoehringer"></a>
<a href="https://github.com/mygirleatsmayo"><img src="https://avatars.githubusercontent.com/u/71596051?v=4&s=64" width="48" height="48" alt="mygirleatsmayo" title="mygirleatsmayo"></a>
<a href="https://github.com/NAmorim"><img src="https://avatars.githubusercontent.com/u/10154641?v=4&s=64" width="48" height="48" alt="NAmorim" title="NAmorim"></a>
<a href="https://github.com/neilinger"><img src="https://avatars.githubusercontent.com/u/3368283?v=4&s=64" width="48" height="48" alt="neilinger" title="neilinger"></a>
<a href="https://github.com/neilsoult"><img src="https://avatars.githubusercontent.com/u/5273521?v=4&s=64" width="48" height="48" alt="neilsoult" title="neilsoult"></a>
<a href="https://github.com/Nkburdick"><img src="https://avatars.githubusercontent.com/u/381289?v=4&s=64" width="48" height="48" alt="Nkburdick" title="Nkburdick"></a>
<a href="https://github.com/ozdreamwalk"><img src="https://avatars.githubusercontent.com/u/177833180?v=4&s=64" width="48" height="48" alt="ozdreamwalk" title="ozdreamwalk"></a>
<a href="https://github.com/ozymandiasscz2"><img src="https://avatars.githubusercontent.com/u/252924712?v=4&s=64" width="48" height="48" alt="ozymandiasscz2" title="ozymandiasscz2"></a>
<a href="https://github.com/pacofonk"><img src="https://avatars.githubusercontent.com/u/205977287?v=4&s=64" width="48" height="48" alt="pacofonk" title="pacofonk"></a>
<a href="https://github.com/pai-scaffolde"><img src="https://avatars.githubusercontent.com/u/261648504?v=4&s=64" width="48" height="48" alt="pai-scaffolde" title="pai-scaffolde"></a>
<a href="https://github.com/Patrickraveaux"><img src="https://avatars.githubusercontent.com/u/284923411?v=4&s=64" width="48" height="48" alt="Patrickraveaux" title="Patrickraveaux"></a>
<a href="https://github.com/PaulWaldo"><img src="https://avatars.githubusercontent.com/u/12105941?v=4&s=64" width="48" height="48" alt="PaulWaldo" title="PaulWaldo"></a>
<a href="https://github.com/Pfassmeyer"><img src="https://avatars.githubusercontent.com/u/59696207?v=4&s=64" width="48" height="48" alt="Pfassmeyer" title="Pfassmeyer"></a>
<a href="https://github.com/PigLardLord"><img src="https://avatars.githubusercontent.com/u/7990395?v=4&s=64" width="48" height="48" alt="PigLardLord" title="PigLardLord"></a>
<a href="https://github.com/Piroshki"><img src="https://avatars.githubusercontent.com/u/10838097?v=4&s=64" width="48" height="48" alt="Piroshki" title="Piroshki"></a>
<a href="https://github.com/pkumaschow"><img src="https://avatars.githubusercontent.com/u/2331987?v=4&s=64" width="48" height="48" alt="pkumaschow" title="pkumaschow"></a>
<a href="https://github.com/PotatoFarmerBoat"><img src="https://avatars.githubusercontent.com/u/140234415?v=4&s=64" width="48" height="48" alt="PotatoFarmerBoat" title="PotatoFarmerBoat"></a>
<a href="https://github.com/prafed"><img src="https://avatars.githubusercontent.com/u/7942960?v=4&s=64" width="48" height="48" alt="prafed" title="prafed"></a>
<a href="https://github.com/pybe"><img src="https://avatars.githubusercontent.com/u/3582919?v=4&s=64" width="48" height="48" alt="pybe" title="pybe"></a>
<a href="https://github.com/qozle"><img src="https://avatars.githubusercontent.com/u/6171907?v=4&s=64" width="48" height="48" alt="qozle" title="qozle"></a>
<a href="https://github.com/rain77-work"><img src="https://avatars.githubusercontent.com/u/317120209?v=4&s=64" width="48" height="48" alt="rain77-work" title="rain77-work"></a>
<a href="https://github.com/ramazanpolat"><img src="https://avatars.githubusercontent.com/u/3527695?v=4&s=64" width="48" height="48" alt="ramazanpolat" title="ramazanpolat"></a>
<a href="https://github.com/rathko"><img src="https://avatars.githubusercontent.com/u/432203?v=4&s=64" width="48" height="48" alt="rathko" title="rathko"></a>
<a href="https://github.com/rikitikitavi2012-debug"><img src="https://avatars.githubusercontent.com/u/240362902?v=4&s=64" width="48" height="48" alt="rikitikitavi2012-debug" title="rikitikitavi2012-debug"></a>
<a href="https://github.com/rogdex24"><img src="https://avatars.githubusercontent.com/u/51379457?v=4&s=64" width="48" height="48" alt="rogdex24" title="rogdex24"></a>
<a href="https://github.com/rpriven"><img src="https://avatars.githubusercontent.com/u/74690648?v=4&s=64" width="48" height="48" alt="rpriven" title="rpriven"></a>
<a href="https://github.com/Rubix-BNL"><img src="https://avatars.githubusercontent.com/u/194503799?v=4&s=64" width="48" height="48" alt="Rubix-BNL" title="Rubix-BNL"></a>
<a href="https://github.com/runnerr0"><img src="https://avatars.githubusercontent.com/u/13010660?v=4&s=64" width="48" height="48" alt="runnerr0" title="runnerr0"></a>
<a href="https://github.com/sabo961"><img src="https://avatars.githubusercontent.com/u/191984?v=4&s=64" width="48" height="48" alt="sabo961" title="sabo961"></a>
<a href="https://github.com/salmanmkc"><img src="https://avatars.githubusercontent.com/u/32169182?v=4&s=64" width="48" height="48" alt="salmanmkc" title="salmanmkc"></a>
<a href="https://github.com/sauldataman"><img src="https://avatars.githubusercontent.com/u/156217018?v=4&s=64" width="48" height="48" alt="sauldataman" title="sauldataman"></a>
<a href="https://github.com/schmetti-dev"><img src="https://avatars.githubusercontent.com/u/46371122?v=4&s=64" width="48" height="48" alt="schmetti-dev" title="schmetti-dev"></a>
<a href="https://github.com/Seadubb"><img src="https://avatars.githubusercontent.com/u/174173018?v=4&s=64" width="48" height="48" alt="Seadubb" title="Seadubb"></a>
<a href="https://github.com/selinium"><img src="https://avatars.githubusercontent.com/u/1797924?v=4&s=64" width="48" height="48" alt="selinium" title="selinium"></a>
<a href="https://github.com/simeonzickert"><img src="https://avatars.githubusercontent.com/u/179441886?v=4&s=64" width="48" height="48" alt="simeonzickert" title="simeonzickert"></a>
<a href="https://github.com/Simonvm9114"><img src="https://avatars.githubusercontent.com/u/49989016?v=4&s=64" width="48" height="48" alt="Simonvm9114" title="Simonvm9114"></a>
<a href="https://github.com/smolcompute"><img src="https://avatars.githubusercontent.com/u/138336591?v=4&s=64" width="48" height="48" alt="smolcompute" title="smolcompute"></a>
<a href="https://github.com/spazbg"><img src="https://avatars.githubusercontent.com/u/22222777?v=4&s=64" width="48" height="48" alt="spazbg" title="spazbg"></a>
<a href="https://github.com/spec-vova"><img src="https://avatars.githubusercontent.com/u/214704101?v=4&s=64" width="48" height="48" alt="spec-vova" title="spec-vova"></a>
<a href="https://github.com/StarksLabs"><img src="https://avatars.githubusercontent.com/u/281132662?v=4&s=64" width="48" height="48" alt="StarksLabs" title="StarksLabs"></a>
<a href="https://github.com/Steffen025"><img src="https://avatars.githubusercontent.com/u/151627820?v=4&s=64" width="48" height="48" alt="Steffen025" title="Steffen025"></a>
<a href="https://github.com/sti0"><img src="https://avatars.githubusercontent.com/u/18382402?v=4&s=64" width="48" height="48" alt="sti0" title="sti0"></a>
<a href="https://github.com/swizzls"><img src="https://avatars.githubusercontent.com/u/88632117?v=4&s=64" width="48" height="48" alt="swizzls" title="swizzls"></a>
<a href="https://github.com/takanorinishida"><img src="https://avatars.githubusercontent.com/u/40233224?v=4&s=64" width="48" height="48" alt="takanorinishida" title="takanorinishida"></a>
<a href="https://github.com/theNetworkChuck"><img src="https://avatars.githubusercontent.com/u/47433490?v=4&s=64" width="48" height="48" alt="theNetworkChuck" title="theNetworkChuck"></a>
<a href="https://github.com/timrutzen"><img src="https://avatars.githubusercontent.com/u/57098090?v=4&s=64" width="48" height="48" alt="timrutzen" title="timrutzen"></a>
<a href="https://github.com/Trei-D"><img src="https://avatars.githubusercontent.com/u/63501315?v=4&s=64" width="48" height="48" alt="Trei-D" title="Trei-D"></a>
<a href="https://github.com/tzioup"><img src="https://avatars.githubusercontent.com/u/166889479?v=4&s=64" width="48" height="48" alt="tzioup" title="tzioup"></a>
<a href="https://github.com/umair-a11y"><img src="https://avatars.githubusercontent.com/u/224319498?v=4&s=64" width="48" height="48" alt="umair-a11y" title="umair-a11y"></a>
<a href="https://github.com/vanvonlj"><img src="https://avatars.githubusercontent.com/u/56833898?v=4&s=64" width="48" height="48" alt="vanvonlj" title="vanvonlj"></a>
<a href="https://github.com/vibecrypto"><img src="https://avatars.githubusercontent.com/u/291395314?v=4&s=64" width="48" height="48" alt="vibecrypto" title="vibecrypto"></a>
<a href="https://github.com/vichong"><img src="https://avatars.githubusercontent.com/u/527913?v=4&s=64" width="48" height="48" alt="vichong" title="vichong"></a>
<a href="https://github.com/waveman2020-sudo"><img src="https://avatars.githubusercontent.com/u/305093405?v=4&s=64" width="48" height="48" alt="waveman2020-sudo" title="waveman2020-sudo"></a>
<a href="https://github.com/willhern829"><img src="https://avatars.githubusercontent.com/u/59617540?v=4&s=64" width="48" height="48" alt="willhern829" title="willhern829"></a>
<a href="https://github.com/xg-gh-25"><img src="https://avatars.githubusercontent.com/u/248280799?v=4&s=64" width="48" height="48" alt="xg-gh-25" title="xg-gh-25"></a>
<a href="https://github.com/xmasyx"><img src="https://avatars.githubusercontent.com/u/16624475?v=4&s=64" width="48" height="48" alt="xmasyx" title="xmasyx"></a>
<a href="https://github.com/Yang642514"><img src="https://avatars.githubusercontent.com/u/133880351?v=4&s=64" width="48" height="48" alt="Yang642514" title="Yang642514"></a>
<a href="https://github.com/zephyr91"><img src="https://avatars.githubusercontent.com/u/706521?v=4&s=64" width="48" height="48" alt="zephyr91" title="zephyr91"></a>
</p>

<sup>Everyone whose commits, pull requests or reports shaped LifeOS — [commit history is on the contributors graph](https://github.com/danielmiessler/LifeOS/graphs/contributors). The lists below say what each person contributed.</sup>

**[fayerman-source](https://github.com/fayerman-source)** — Google Cloud TTS provider integration and Linux audio support for the voice system.

**Code contributions (merged or ported PRs):**
0bsolescence · adamlevoy · alloutflo · anikinsasha · asdf8675309 · atabisz · Bowlerjim · chrisglick · christauff · Chuckos · davdunc · elhoim · erf1nd0r · gcaspar · HotSauceHacker · imrathion · isihussain · J0UH · jbmml · jnpkr · justinkatz94-glitch · ksylvan · m4nt0de4 · m8ryx · MarvinDontPanic · maxolasersquad · Mutdogus · NAmorim · neilinger · neilsoult · pai-scaffolde · pkumaschow · prafed · pybe · qozle · rathko · rpriven · runnerr0 · salmanmkc · sauldataman · schmetti-dev · Seadubb · Spirotot · StarksLabs · takanorinishida · thatsjet · theNetworkChuck · tzioup · xmasyx

**Bug reports, fresh-install forensics, and design feedback:**
AntSentry · aveneri · awluko · badosanjos · bak3r · benoitdepaire · bnkath2o · Bowlerjim · brycemagera · catchingknives · Clausinho · corobis · coygeek · cr8or1 · cristbc · DAESA24 · deleyva · DennisTraub · dissembler21-png · docxology · DolphusCY · donovan-sec · DonovanJonesUK · drpaulobernardy · DRAZY · eccentricnode · elhoim · fish5421 · fjp-veo · gangwaydigital · godagoo · GryphonInfoSec · harryf · hjbrandt · Hoyass · HyggeHacker · ichoosetoaccept · infinitelyloopy-bt · IvanLeontev-stack · jacobo-ortiz · jdrolls · JElliottMiller · jeroensangers · jlacour-git · jmmarkiewicz · JohnnyDisco7 · karlwaldman · klausagnoletti · krish-221 · lexilexikon · lgangitano · loudoguno · luccomo · Luo0oo · mark-219 · markb0 · mastromanolis · MatiasBarboza · mhaisham · MHoroszowski · michaelaye · mj-deving · mygirleatsmayo · nbost130 · NodarDavituri · NorthwoodsSentinel · Nosferatuvjr · Oneiroi · ozdreamwalk · packetsherpa · pacofonk · pai-scaffolde · pana-ce · PaulWaldo · Piroshki · PotatoFarmerBoat · pybe · ramazanpolat · ricklesgibson · rikitikitavi2012-debug · Riskjuggler · rogdex24 · SalatigaJava · sbusc · selinium · simeonzickert · spartan8806 · Steffen025 · stratofax · timrutzen · turnerlk · tzioup · udeepji · umair-a11y · vanvonlj · vichong · virtualian · vpzed · waveman2020-sudo · wojteksbt · xmasyx · zephyr91

This list is refreshed with each release. If your contribution is missing, open an issue — that's a bug too.

---

## 💜 Support This Project

<div align="center">

<a href="https://github.com/sponsors/danielmiessler"><img src="https://img.shields.io/badge/Sponsor-❤️-EA4AAA?style=for-the-badge&logo=github-sponsors&logoColor=white" alt="Sponsor"></a>

**LifeOS is free and open-source forever. If you find it valuable, you can [sponsor the project](https://github.com/sponsors/danielmiessler).**

</div>

---

## 📚 Related Reading

- [From Prompt Engineering to Intent Engineering](https://danielmiessler.com/blog/intent-engineering) — The idea LifeOS is the platform expression of
- [AI is Mostly Prompting](https://danielmiessler.com/blog/ai-is-mostly-prompting) — Why clarity about what you want is the whole game
- [The Real Internet of Things](https://danielmiessler.com/blog/the-real-internet-of-things) — The 2016 vision behind LifeOS
- [AI's Predictable Path: 7 Components](https://danielmiessler.com/blog/ai-predictable-path-7-components-2024) — A visual overview of where AI is heading
- [Building a Personal AI Infrastructure](https://danielmiessler.com/blog/personal-ai-infrastructure) — The original walkthrough, written pre-rebrand (LifeOS was then called PAI)

---

📜 **Update history:** every release has its own notes on the [GitHub releases page](https://github.com/danielmiessler/LifeOS/releases).

---

<div align="center">

**Built with ❤️ by [Daniel Miessler](https://danielmiessler.com) and the LifeOS community**

*Augment yourself.*

</div>
