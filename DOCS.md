# Quickstart

Run this in a macOS or Linux terminal with Claude Code available.

```bash
curl -fsSL https://ourlifeos.ai/install.sh | bash
```

1. **Consent.** The installer shows the LifeOS Core consent before anything is fetched and goes ahead only on your yes. LifeOS is free and open source, provided as is, without warranty of any kind. It runs with access to your files, shell and accounts, so securing the machine it runs on is your responsibility. Installing LifeOS Core puts files under `~/.claude` and its data folder `~/.config/LIFEOS/USER`, adds the shell command, font and background services named below, and starts those services on this machine. This is all of it. It also lists, in full: background services Core starts, optional services you can turn on individually, what Conduit records, an earlier install, also installed by default, network endpoints Core contacts and commands Core pre-approves. To leave any service or default out, answer no and re-run with `LIFEOS_DECLINE=<names>` (for example `LIFEOS_DECLINE=pulse-menubar,statusline`), or tell your assistant after the install.
2. **Three questions.** The first run asks nothing after the consent but the Interview's three questions. Every other choice takes its default or waits for first use: extras, auto mode, Helm, optional services, Tex, keys and Doctor's fixes are named once in the closing report and asked when you reach for them. The questions: what to call you, what to call the assistant and what you want done first.
3. **Extras later.** The other shipped skills are already in the release on disk. Run `lifeos add --list` to see what's available and what you've installed. Run `lifeos add Art` to add Art or `lifeos add Art,Broadcast` to add several at once. Each invocation also places the skills those choices need and their slash commands. Use `lifeos add --all` for the full library.

## Guides

- [Install LifeOS](./LifeOS/INSTALL.md)
- [Setup and what Core accesses](./LifeOS/Intents/Setup.md)
- [First-run interview](./LifeOS/Intents/Interview.md)
- [Getting started with skills and optional tools](./LifeOS/GETTING-STARTED.md)
- [Update LifeOS](./LifeOS/Intents/Update.md)
- [Uninstall LifeOS](./LifeOS/Intents/Uninstall.md)
- [Security policy and reporting](./SECURITY.md)

## Documentation

Every document this release ships under `LIFEOS/DOCUMENTATION`, by folder (107 in all).

### Overview

- [LifeOS Architecture Summary](./LifeOS/install/LIFEOS/DOCUMENTATION/ARCHITECTURE_SUMMARY.md)
- [LifeOS Brand Assets](./LifeOS/install/LIFEOS/DOCUMENTATION/BrandAssets.md)
- [LifeOS Core Components](./LifeOS/install/LIFEOS/DOCUMENTATION/CoreComponents.md)
- [What LifeOS is and Why it Exists](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeosSystemArchitecture.md)
- [System / User Boundary](./LifeOS/install/LIFEOS/DOCUMENTATION/SystemUserBoundary.md)

### Achilles

- [Achilles — the vulnerability management system](./LifeOS/install/LIFEOS/DOCUMENTATION/Achilles/AchillesSystem.md)

### Aegis

- [Aegis — incident response](./LifeOS/install/LIFEOS/DOCUMENTATION/Aegis/AegisSystem.md)

### Agents

- [LifeOS Agent System](./LifeOS/install/LIFEOS/DOCUMENTATION/Agents/AgentSystem.md)

### Agents/Harnesses

- [Antigravity CLI (agy)](./LifeOS/install/LIFEOS/DOCUMENTATION/Agents/Harnesses/Antigravity.md)
- [Codex CLI](./LifeOS/install/LIFEOS/DOCUMENTATION/Agents/Harnesses/Codex.md)
- [Gemini CLI (key fallback)](./LifeOS/install/LIFEOS/DOCUMENTATION/Agents/Harnesses/GeminiCli.md)

### Algorithm

- [The Algorithm — the LifeOS Thinking System](./LifeOS/install/LIFEOS/DOCUMENTATION/Algorithm/AlgorithmSystem.md)
- [Ascent States — what a run is doing, everywhere](./LifeOS/install/LIFEOS/DOCUMENTATION/Algorithm/AscentStates.md)

### Assay

- [Assay: the eval system](./LifeOS/install/LIFEOS/DOCUMENTATION/Assay/AssaySystem.md)
- [Records: run lines, output lines, receipts and labels](./LifeOS/install/LIFEOS/DOCUMENTATION/Assay/Records.md)

### Atlas

- [Atlas — the map of the estate](./LifeOS/install/LIFEOS/DOCUMENTATION/Atlas/AtlasSystem.md)

### Cassandra

- [Cassandra — the risk register](./LifeOS/install/LIFEOS/DOCUMENTATION/Cassandra/CassandraSystem.md)

### Census

- [Census: the register of everything LifeOS owns](./LifeOS/install/LIFEOS/DOCUMENTATION/Census/CensusSystem.md)

### Codex

- [Codex Front Door — the same LifeOS, opened from Codex CLI](./LifeOS/install/LIFEOS/DOCUMENTATION/Codex/CodexFrontDoor.md)

### ComputerUse

- [Computer Use](./LifeOS/install/LIFEOS/DOCUMENTATION/ComputerUse/ComputerUseSystem.md)

### Conduit

- [Conduit — LifeOS's Sensory Layer](./LifeOS/install/LIFEOS/DOCUMENTATION/Conduit/ConduitSystem.md)

### Config

- [LifeOS Configuration](./LifeOS/install/LIFEOS/DOCUMENTATION/Config/ConfigSystem.md)

### Delegation

- [Delegation & Parallelization Reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Delegation/DelegationSystem.md)

### Dictation

- [Dictation — push-to-talk for your dictation app](./LifeOS/install/LIFEOS/DOCUMENTATION/Dictation/DictationSystem.md)

### Errata

- [Errata intake — the contract an app implements](./LifeOS/install/LIFEOS/DOCUMENTATION/Errata/ErrataIntake.md)
- [Errata — the complaint ledger](./LifeOS/install/LIFEOS/DOCUMENTATION/Errata/ErrataSystem.md)

### Fabric

- [Fabric Pattern System Reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Fabric/FabricSystem.md)

### Fleet

- [Fleet](./LifeOS/install/LIFEOS/DOCUMENTATION/Fleet/FleetSystem.md)

### Freshness

- [Freshness System](./LifeOS/install/LIFEOS/DOCUMENTATION/Freshness/FreshnessSystem.md)

### Hooks

- [Hook System](./LifeOS/install/LIFEOS/DOCUMENTATION/Hooks/HookSystem.md)

### Hydra

- [Hydra](./LifeOS/install/LIFEOS/DOCUMENTATION/Hydra/HydraSystem.md)

### ISA

- [LifeOS ISA Format Specification v2.30.0 (Algorithm v8.41.0)](./LifeOS/install/LIFEOS/DOCUMENTATION/ISA/ISAFormat.md)
- [ISA Hierarchy & Cross-ISA Integration](./LifeOS/install/LIFEOS/DOCUMENTATION/ISA/ISAHierarchy.md)
- [ISA HTML Mirror](./LifeOS/install/LIFEOS/DOCUMENTATION/ISA/ISAHtmlMirror.md)
- [The ISA — Ideal State Artifact](./LifeOS/install/LIFEOS/DOCUMENTATION/ISA/ISASystem.md)

### Ledger

- [Ledger — the LifeOS Change-Tracking System](./LifeOS/install/LIFEOS/DOCUMENTATION/Ledger/LedgerSystem.md)

### LifeOs

- [Hill Climbing — the one loop LifeOS runs](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/HillClimbing.md)
- [LifeOS Schema](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsSchema.md)
- [LifeOS — The Life Operating System Thesis](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md)
- [RenamePlan — PAI → LifeOS](./LifeOS/install/LIFEOS/DOCUMENTATION/LifeOs/RenamePlan.md)

### Location

- [Location](./LifeOS/install/LIFEOS/DOCUMENTATION/Location/LocationSystem.md)

### Loop

- [The Loop — current state to ideal state, at every scale](./LifeOS/install/LIFEOS/DOCUMENTATION/Loop/LoopSystem.md)

### Maestro

- [Maestro front door](./LifeOS/install/LIFEOS/DOCUMENTATION/Maestro/MaestroFrontDoor.md)

### Memento

- [Memento](./LifeOS/install/LIFEOS/DOCUMENTATION/Memento/MementoSystem.md)

### Memory

- [Cortex Local Contract, Privacy Boundary, and Evidence Gates](./LifeOS/install/LIFEOS/DOCUMENTATION/Memory/CortexContract.md)
- [Curation Coverage — what LifeOS autonomic systems touch](./LifeOS/install/LIFEOS/DOCUMENTATION/Memory/CurationCoverage.md)
- [Cortex — the LifeOS Memory System](./LifeOS/install/LIFEOS/DOCUMENTATION/Memory/MemorySystem.md)

### Notifications

- [The Notification System](./LifeOS/install/LIFEOS/DOCUMENTATION/Notifications/NotificationSystem.md)

### Observability

- [The Observability System](./LifeOS/install/LIFEOS/DOCUMENTATION/Observability/ObservabilitySystem.md)

### Overage

- [Overage — the emergency API lane and its readout](./LifeOS/install/LIFEOS/DOCUMENTATION/Overage/OverageSystem.md)

### People

- [People — the one local people system](./LifeOS/install/LIFEOS/DOCUMENTATION/People/PeopleSystem.md)

### Pulse

- [Pulse Metadata Surface — Badges, Strips, Panels](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/PulseMetadata.md)
- [Pulse Style Guide — A Glass Sheet in a Night Room](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/PulseStyleGuide.md)
- [Pulse — the Life Dashboard](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/PulseSystem.md)
- [Terminal Tab State System](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/TerminalTabs.md)
- [Custom Tooltips](./LifeOS/install/LIFEOS/DOCUMENTATION/Pulse/Tooltips.md)

### Replay

- [Replay — the one record of state](./LifeOS/install/LIFEOS/DOCUMENTATION/Replay/ReplaySystem.md)

### Router

- [The Router — who runs what, on which model, at what effort](./LifeOS/install/LIFEOS/DOCUMENTATION/Router/RouterSystem.md)

### Security

- [LifeOS Data Classification & Inference-Source Routing](./LifeOS/install/LIFEOS/DOCUMENTATION/Security/DataClassification.md)
- [LifeOS Security — Minimal v2](./LifeOS/install/LIFEOS/DOCUMENTATION/Security/README.md)
- [LifeOS Security Model](./LifeOS/install/LIFEOS/DOCUMENTATION/Security/SecurityModel.md)

### SecurityRings

- [Security Rings](./LifeOS/install/LIFEOS/DOCUMENTATION/SecurityRings/SecurityRingsSystem.md)

### Services

- [LifeOS Background Services](./LifeOS/install/LIFEOS/DOCUMENTATION/Services/BackgroundServices.md)

### Sessions

- [Session Restore](./LifeOS/install/LIFEOS/DOCUMENTATION/Sessions/SessionRestore.md)

### Setup

- [Achilles](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Achilles.md)
- [Content and publishing](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Content.md)
- [Core config (settings, rules and small switches)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/CoreConfig.md)
- [Dictation (a foot pedal and hotkey for talking to your DA)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Dictation.md)
- [Finances](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Finances.md)
- [Assay's judgment layer](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Glance.md)
- [Google credentials](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Google.md)
- [Health](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Health.md)
- [Helm setup](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Helm.md)
- [Identity (you and your assistant)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Identity.md)
- [Inference and routing](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Inference.md)
- [Location (where you are, from your phone)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Location.md)
- [Setting up the Loop](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Loop.md)
- [Overage lane](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Overage.md)
- [People (one record per person you know)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/People.md)
- [Relay (texting your DA over iMessage)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Relay.md)
- [Replay (the one record of what happened)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Replay.md)
- [Security guards](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Security.md)
- [TELOS (your goals and where you stand)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Telos.md)
- [Voice](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Voice.md)
- [Work tracking](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Work.md)
- [Digital workers (more assistants beside your DA)](./LifeOS/install/LIFEOS/DOCUMENTATION/Setup/Workers.md)

### Skills

- [Progressive system context](./LifeOS/install/LIFEOS/DOCUMENTATION/Skills/ProgressiveContext.md)
- [Custom Skill System](./LifeOS/install/LIFEOS/DOCUMENTATION/Skills/SkillSystem.md)

### Socrates

- [Socrates — the standing-question ledger](./LifeOS/install/LIFEOS/DOCUMENTATION/Socrates/SocratesSystem.md)

### Spinner

- [Custom Spinner Verbs](./LifeOS/install/LIFEOS/DOCUMENTATION/Spinner/SpinnerSystem.md)

### Synapse

- [Synapse — the LifeOS Input Router](./LifeOS/install/LIFEOS/DOCUMENTATION/Synapse/SynapseSystem.md)

### Telos

- [The TELOS Risk Register (## Risks (RN))](./LifeOS/install/LIFEOS/DOCUMENTATION/Telos/RiskRegister.md)
- [TELOS links](./LifeOS/install/LIFEOS/DOCUMENTATION/Telos/TelosLinks.md)

### Terminal

- [Helm — the LifeOS Terminal (Optional)](./LifeOS/install/LIFEOS/DOCUMENTATION/Terminal/Helm.md)

### Testing

- [LifeOS Testing Doctrine](./LifeOS/install/LIFEOS/DOCUMENTATION/Testing/TestingDoctrine.md)

### Tex

- [Tex — texting your DA](./LifeOS/install/LIFEOS/DOCUMENTATION/Tex/TexSystem.md)

### Tools

- [LifeOS Command-Line Tools](./LifeOS/install/LIFEOS/DOCUMENTATION/Tools/Cli.md)
- [CLI-First Architecture Pattern](./LifeOS/install/LIFEOS/DOCUMENTATION/Tools/CliFirstArchitecture.md)
- [LifeOS Containment Policy](./LifeOS/install/LIFEOS/DOCUMENTATION/Tools/Containment.md)
- [LifeOS Tools - CLI Utilities Reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Tools/Tools.md)

### Upgrades

- [The Upgrades System](./LifeOS/install/LIFEOS/DOCUMENTATION/Upgrades/UpgradesSystem.md)

### Vera

- [Vera — Versioned Ideal-State Profiles of People and Companies](./LifeOS/install/LIFEOS/DOCUMENTATION/Vera/VeraSystem.md)

### Vigil

- [Vigil — the always-on monitoring layer](./LifeOS/install/LIFEOS/DOCUMENTATION/Vigil/VigilSystem.md)

### VoiceMode

- [Voice mode — talk with your DA inside the live session](./LifeOS/install/LIFEOS/DOCUMENTATION/VoiceMode/VoiceMode.md)

### Work

- [Work System](./LifeOS/install/LIFEOS/DOCUMENTATION/Work/WorkSystem.md)

### Workflows

- [Workflows — deterministic work, defined once, run locally or in the cloud](./LifeOS/install/LIFEOS/DOCUMENTATION/Workflows/WorkflowsSystem.md)

### Writing

- [AI Writing Patterns — Detection Reference](./LifeOS/install/LIFEOS/DOCUMENTATION/Writing/AIWritingPatterns.md)
