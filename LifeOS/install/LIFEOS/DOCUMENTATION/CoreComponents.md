---
convention: lifeos-freshness-v1
version: 1.0.16.11
---

# LifeOS Core Components

LifeOS is the AI harness that moves you from where you are now to where you want to be — an intent engineering platform. Every task — shipping code, writing an essay, making a decision — is the same move, from **current state to ideal state**, pursued through verifiable iteration, with your ultimate intent conveyed into every run.

That one loop is built from a set of components — the **unique features** that make LifeOS what it is. You won't find this combination anywhere else. Anything a good harness already provides on its own (built-in subagents, for example) isn't listed here; this map is only the parts LifeOS adds.

This doc is the canonical map. Each component links to its full reference.

---

## The Unique Features

The twenty-eight things that make LifeOS LifeOS.

### 1. Current State → Ideal State

The whole philosophy in one line: name where you are, name where you want to be, then close the gap with steps you can check. Ideal state is written down as testable criteria, so "done" can't drift — you either meet the criteria or you don't. Everything else in the system serves this move.

→ `LifeOs/LifeOsThesis.md`

### 2. Intent Engineering

The platform's defining job: capture what you ultimately want — TELOS for your life, ISAs per task — and convey that intent to your AI on every run, then verify the output against it. Direction, not execution, is AI's bottleneck; this component is the fix. And it's still prompting: the WHAT layer of it, productized.

→ `LifeOs/LifeOsThesis.md`

### 3. General Hill Climbing

The loop under everything. Your ideal state is the top of the hill, broken into testable criteria that tell up from down. On every task the system picks the next move that reduces the gap, checks it against those criteria, and keeps what moves uphill. It's general because the same climb works for any goal — code, writing, health, a hard decision — not just one kind of work. No check means no gradient, so verification is what makes the climb real.

→ `LifeOs/LifeOsThesis.md`

### 4. Euphoric Surprise

The metric the whole climb aims at: a response so good you say it out loud, "OMG, this is brilliant," rated a 9 or 10. Naming Euphoric Surprise as the target keeps the bar higher than merely good enough, and it holds across everything you do, code, writing, a decision, a design, because every task climbs toward an ideal state, and this is what reaching it feels like. It is the meta-ideal-state of every ISA: each ISA names the specific ideal state of one piece of work, and above every one sits this same universal goal, so every climb is toward both at once.

→ `LifeOs/LifeOsThesis.md`

### 5. TELOS

Where you write down who you are and what you're trying to do: your mission, goals, problems, strategies, beliefs, and challenges. You don't start from a blank file — LifeOS interviews you to draw it out, asking what you're building, who matters to you, and where you want to go, then writes it down for you. From then on every recommendation is framed against it, so the system works toward your actual life, not a generic answer.

→ `LifeOs/LifeOsThesis.md`

### 6. The Algorithm

The centerpiece. The unified thinking system that takes a vague request, turns it into a hard-to-vary ISA, and climbs toward it with verified iteration, closing each criterion only on real evidence. It scales its own effort to the work — a fast lane for simple asks, full depth for hard ones — discovered from the task rather than a fixed set of phases. This is where current-state-to-ideal-state actually happens.

It also decides who does the work. The session model reads the routing rules in your Preferences (§ Routing) and sends each piece to the model it needs, from a light worker model for near-mechanical work up to the strongest one available for plans, design choices and anything that needs the most intelligence. Every agent is named for the model it runs, lanes live in one registry, and a dispatch line shows which model ran.

→ `Algorithm/AlgorithmSystem.md` · routing engine: `Router/RouterSystem.md`

### 7. Workflows

The execution layer for work that follows known steps. A workflow is a typed graph: each step is done by code, a model, a judgment-layer question, an agent, or a human, and data passes between steps only through JSON Schema contracts that are checked before anything runs. Actions are the small Unix-like units underneath, each doing one thing. The same definition runs on your machine or on Cloudflare Workers, every run leaves one ledger record, and one inventory shows every piece of work LifeOS runs, wherever it runs. Useful work you can trigger, schedule, inspect, and improve, with models held to the bounded judgments they are asked to make.

→ `Workflows/WorkflowsSystem.md`

### 8. ISA System

The Ideal State Artifact — one document that captures what "done" looks like as verifiable criteria. It works like a product spec, but general, for any task from code to art to strategy. It breaks the ideal state into discrete Ideal State Criteria (ISCs) that double as the test harness, so every Algorithm run reads, extends, and checks against one living document.

→ `ISA/ISASystem.md`

### 9. Cortex

The memory system — everything LifeOS knows, as a product of its own. Named for where the brain stores long-term memory: hooks and an autonomic reviewer consolidate what each session taught, and the tiered store keeps it — hot-layer facts, a typed knowledge graph, learnings, and work history — so every session starts smarter than the last.

→ `Memory/MemorySystem.md`

### 10. Synapse

The input router. Anything that crosses your attention — a link, a video, a PDF, a spoken thought — enters through one capture contract, is preserved instantly in the amber ledger (the write-ahead journal), graded against what you're actually trying to do, and routed where it belongs. Nothing interesting gets away, and you can find it years later.

→ `Synapse/SynapseSystem.md`

### 11. Census

The current state of everything you own. Domains, servers, apps, accounts, keys, and devices held as one graph rather than a list, so you can ask what you have, what depends on what, and what a single compromise would reach. Atlas draws it as a map you can fly through in Pulse.

→ `Census/CensusSystem.md` · the map: `Atlas/AtlasSystem.md`

### 12. Replay

The one record of what happened, named for what it makes possible: replaying any past moment. Systems that have moved in append each event once to one append-only record; each writer appends to its own hash-chained segments under its own lock, so writers never wait on one another and privacy classes never share a file. Product data stays in each app's own database, with only operational facts and pointers in the record. The target is that everything lands there and every other piece of state is a view that can be deleted and rebuilt from it, so deleting STATE loses nothing. That is not true yet: `Replay.ts drill` rebuilds every registered view against a copy and counts the history still held only in a deletable file, and that count is how far the target holds today. Today the local engine refuses a row that carries a secret and still accepts a customer class; the cloud core being built beside it masks secrets in place and has no customer class. Vigil is moving onto the record (it dual-writes there, and its tick still routes from its own outbox). A prompt, doctrine or skill-text fix is proven by paired turn replay (`Assay.ts replay --turn`): `Rewind.ts` rebuilds the turn it was made for from the record, and the turn runs with and without the fix for a pass rate; the first slice replays a text reply with no tool calls. It is a record, not a state machine: a state machine structures work and refuses moves that are not allowed, while Replay rules on no move and keeps every move that was made, so a situation the record holds can be rebuilt from it and replayed with a fix to prove the fix works.

→ `Replay/ReplaySystem.md`

### 13. Vigil

The always-on monitoring layer. Every subsystem and scheduled job writes what happened to one event log in one schema, through a local outbox, so an emitter never waits on Vigil or breaks when it is down. A reader checks the log every five minutes and routes each event by severity under an interruption ceiling: a text for critical and high, the next digest for medium, the dashboard for the rest. Silence is the default. Restricted data never enters an event, only the fact that something happened and a pointer to it, and every notification is logged back as an event, so Vigil watches itself. It is not Synapse: Synapse routes what you chose to capture, Vigil watches what happened. As Replay lands, Vigil reads that record instead of collecting its own copy of what happened.

→ `Vigil/VigilSystem.md`

### 14. Ledger

The change-tracking system. Every change gets the right version and leaves a queryable record — system edits classified and bumped (Major.Minor.Feature.Patch across the OS and every component), an append-only update registry, integrity-gated shipping, drift nagging, and a deploy event for everything that ships anywhere. One place answers "what changed, when, at what version, verified how."

→ `Ledger/LedgerSystem.md`

### 15. The Skill System

Self-activating, composable units of domain expertise. A skill is deterministic code wrapped in a natural-language trigger, so the right capability fires the moment you describe the task — no menu, no command to remember. Nearly a hundred ship with LifeOS, you add your own beside them, and they compose.

→ `Skills/SkillSystem.md`

### 16. The Hook System

Deterministic lifecycle interception. Hooks run at fixed points across a session — before a tool call, after output, at session start and stop — and enforce the rules a model can't be trusted to remember every time. This is how the system stays honest: the guardrails are code, not good intentions.

→ `Hooks/HookSystem.md`

### 17. Pulse

The Life Dashboard — the live surface onto the whole system. Pulse shows your current-to-ideal progress, what the system is working on right now, your memory and freshness state, and the health of every subsystem. It's how you *see* LifeOS run.

→ `Pulse/PulseSystem.md`

### 18. Observability

The agents dashboard — a live kanban of every run and every agent working. Each run is a card that moves through the states of a climb (Traverse, Marking, Ascending, Anchoring, Camped, Cairn) carrying its ISA criterion count, and a spotlight follows the active run: altitude over time, activity, and every criterion as it opens and closes on evidence. Progress shows as verified criteria, not log lines.

→ `Observability/ObservabilitySystem.md`

### 19. Voice

Spoken notifications. The system talks to you — work milestones, completions, alerts — in a voice you choose, so you can stay in flow without watching the terminal.

→ `Notifications/NotificationSystem.md`

### 20. Learning

Every run reflects on itself. What worked, what didn't, and what a smarter version would have done gets captured and fed back into how the system behaves next time.

→ `Memory/MemorySystem.md`

### 21. Security

Privacy and safety are enforced, not assumed. Security is one roll-up feature made of the components below. Each owns one job, and they read and feed each other: Census says what exists, Achilles says what is weak in it, Cassandra says which risks that leaves and whether each is covered, the tripwires and Vigil say when something is touched, and Aegis responds.

| Job | Component | What it does | Reference |
|---|---|---|---|
| Asset management | Census | Everything you own as one graph, so a compromise has a known blast radius; Atlas is its map | `Census/CensusSystem.md` |
| Vulnerability management | Achilles | One registry of every known weakness, any finder, with remediation | `Achilles/AchillesSystem.md` |
| Risk register | Cassandra | Life and estate risks as one tree, each shown as prevented, watched and answered only on evidence | `Cassandra/CassandraSystem.md` |
| Incident response | Aegis | Triage of every security alarm, ours or unknown, before you read it (live); playbooks as intents and one incident record per incident (designed, not built) | `Aegis/AegisSystem.md` |
| Detection | Tripwires and Vigil | Decoy credentials, links and data stores that alert on any touch; Vigil routes each security event to a text, a digest or the dashboard | `Vigil/VigilSystem.md` |
| Offensive testing | Pentest | Authorized assessments run from the cloud against our own estate | `Pentest/PentestSystem.md` |
| Access | Security Rings | Who can reach what, by trust ring | `SecurityRings/SecurityRingsSystem.md` |
| Harness defense | Security Protocol, native permission rules, git hooks, subagent sandbox | Outside content is data, unsafe actions are refused before they run, and nothing private reaches a public remote | `Security/README.md` |
| Proof the defenses hold | Injection canary | Plants fake secrets, attacks every door in its `DOORS` list (scheduled jobs, a headless terminal stand-in, Relay's file and history routes, plain `claude`, the Siri door, the Codex front door, workflow agent steps) with injected content each week, and fails on any leak; the doors it leaves out are named in the security model | `Security/SecurityModel.md` |
| Threat modeling | ThreatModel skill | Sensitive-data map, trust boundaries and compromise scenarios for your own estate | `skills/ThreatModel/SKILL.md` |

→ `Security/README.md`

### 22. Tex

Text your DA over iMessage and the real DA answers, with the same memory, identity, and security rules as a terminal session. Relay, the native Claude Code agent behind Tex, replaced the Hermes sidecar on 2026-11-01. One brain, reachable from your phone.

→ `Tex/TexSystem.md`

### 23. Custom Spinner Verbs

The small touch that makes the system feel alive. While LifeOS works, the statusline shows a custom animated working-verb — your own vocabulary, colors, and animation — alongside rotating tips about the system. A distinctive, personal detail most tools never bother with.

→ `Spinner/SpinnerSystem.md`

### 24. Custom Tooltips

Context where you need it. The dashboard's tooltips and freshness indicators explain what each number, chart, and badge means the moment you hover — so the surface teaches itself instead of sending you to a manual.

→ `Pulse/Tooltips.md`

### 25. Integrated Evals

Assay is the one eval system: every eval and every judge in LifeOS runs through it (`LIFEOS/DOCUMENTATION/Assay/AssaySystem.md` § One eval system).

Measurement built into the system. Every skill names how it is verified when it is created or updated: a judged suite, deterministic commands, a manual reviewer with a falsifier, or `pending` while real evidence is prepared (which never counts as coverage) — a judge is never forced onto work that deterministic evidence or a human already settles. Assay is also the eval system for every ISA: each Test Strategy row resolves here at the cheapest honest tier (code assert, then the judgment layer, then a model judge, then the principal), and an `eval` row dispatches to the Assay runner whenever an ISA's rows are executed, so ISC coverage and eval suites are one system. Suites are assertion-first (deterministic checks preferred, judges calibrated against your own labels and treated as debt to pay down), scores ship with real statistics instead of bare averages, and comparisons run paired so you can trust a verdict that one prompt or model beats another. Skill invocations are logged deterministically, failures seed new test cases, and coverage shows up in the system's own integrity check — so what the system can measure keeps growing, and what it measures it can improve.

→ the Assay skill (`skills/Assay/SKILL.md`) · climbing a target against these measurements: the HillClimb skill (`skills/HillClimb/SKILL.md`)

Progressive execution keeps routine checks token-free: fast asserts run first, a deeper pass adds the slower deterministic checks, and the selected judge stages run only after their prerequisites pass. Skill declarations use the same runner. Calibration selects judge capability; tournaments select candidates, with separate acceptance evidence. Historical, stale and unavailable results remain distinct. Full-context skill evaluation requires actual harness receipts; shared tooling alone does not certify a Codex or Claude Code session. The canonical contract is `skills/Assay/References/Progressive.md`.

### 26. Helm

The optional LifeOS terminal. Rex is the Helm terminal (`install.sh --rex`): it keeps every session alive in its own server, Helm adds the chord set and floating panes, and LifeOS hooks put each Claude session's status icon and name on its sidebar row, so you can see every run at a glance. Rex is in beta and installed by you, so the plain install stays on Ghostty with herdr inside it as the workspace for sessions, tabs and panes, where the hooks paint herdr's sidebar; kitty is the second fallback (`install.sh --kitty`), where they also paint kitty's own tabs. It is a configuration layer, not a fork: no terminal is patched, and Helm installs from the LifeOS tree with nothing extra to clone. LifeOS works in any terminal; Helm is the reference setup.

→ `Terminal/Helm.md`

### 27. Computer Use

The single front door (`skills/ComputerUse`) for driving browsers and native macOS apps. Interceptor (`skills/Interceptor`) handles nearly all real work, driving the real Chrome test profile and native apps through accessibility handles in the background without changing focus, and serves as the only sanctioned verification path. Tasks with a handle (DOM, accessibility element, CLI, API) go to Interceptor; pixel-only native apps with no handle route to one supervised vision leg, a tool-less Claude returning one JSON action per screenshot through Interceptor's bridge, and it never drives a browser. That bridge is the only actuator: no second vendor's computer-use service is installed, enabled or granted, on this machine or in the Fleet install. `Tools/Run.ts supervise` refuses headless runs, scans against the principal's deny list and kills the run if a denied app comes forward, caps runs at 60 steps or 600 seconds, and decides pass or fail through an independent Interceptor or CLI read-back so the acting model never grades itself. Pixel-only vision runs are not yet reliable (4 of 31 passed as of 2026-11-29, every one the TextEdit probe) and runs cannot execute while the Mac is locked.

→ `ComputerUse/ComputerUseSystem.md`

---

## How they fit together

Current-state-to-ideal-state is the **why**, intent engineering is the **job**, and Euphoric Surprise is the **bar** it aims for. The Algorithm is the **engine** that runs it, starting by routing each piece to the model and agent that should carry it, and Workflows **carries** bounded pieces of the work beyond the session, on triggers and schedules. Skills and hooks are the **machinery** that make each run capable and safe. Cortex, Synapse, and Atlas are what it **knows** — what you've learned, what you've caught, what you own — Replay is the **ground truth**, one record of everything that happened that every other piece of state is rebuilt from, and Ledger is the **record** of every change it makes. Pulse, spinner verbs, and tooltips are how you **see and feel** it, and voice is how it **speaks** to you. Learning is how every run **feeds** the next, Vigil is the **watch** that decides when something that happened is worth interrupting you, security is the **gate** under all of it, Tex is the **second door** into the same brain, Helm is the **room** you can watch it all from, and Computer Use is the **hands** that drive the browser and desktop apps under supervision. Together they're the whole of what makes LifeOS work.

---

## Examples

### One task, through the components

The map is easier to hold once you watch a single task cross it. Take **turning a rough idea into a published blog post.**

- **TELOS** frames it — the system already knows this person is trying to build an audience, so the post isn't judged in a vacuum.
- **The ISA** writes down what "done" means as checkable criteria: the draft makes its argument, it's in the writer's voice, it has a header image, links resolve.
- **The Algorithm** runs the climb — draft, check against the criteria, keep what moves uphill — spending little on the easy parts and more on the argument.
- **A skill** fires the moment the task is described — a blogging skill, triggered by the words, not chosen from a menu.
- **A hook** enforces what can't be left to memory — the writing passes an AI-tell audit before the writer ever sees it.
- **Pulse** shows the run happening, and **Cortex** keeps what the run learned, so the next post starts smarter.

Six components, one move from current state (a rough idea) to ideal state (a published post that meets its criteria). None of them is optional ceremony; each does a distinct job in the same climb.

### Spend matches the task

The reinforcing point is that the map isn't a checklist every task must complete:

- **"What's 12% of 340?"** touches almost nothing — the Algorithm answers it in one step. No ISA, no skill, no agents. Lighting up the whole map here would be waste.
- **"Migrate the whole site to a new framework"** lights up most of it — an ISA with many criteria, parallel agents, security gates, memory of every decision.

Same components, wildly different depth, because effort is read off the task, not fixed in advance. The map shows what's *available*; the work decides what's *used*.

### The components, working together

```mermaid
flowchart TD
    T[TELOS: who you are, what you want] --> ALG[The Algorithm: the engine]
    ISA[ISA: what done means] --> ALG
    ALG --> SK[Skills: capability on trigger]
    ALG --> HK[Hooks: rules as code]
    SK --> OUT[Current state to ideal state]
    HK --> OUT
    OUT --> P[Pulse: see it run]
    OUT --> M[Cortex + Learning: next run starts smarter]
    FOUND[Voice, security, ledger] -.->|underneath every run| ALG
```

The diagram sorts the components by role: TELOS and the ISA aim the engine, skills and hooks make each run capable and safe, Pulse and Cortex are how you see it and how it compounds, and voice, security, and the ledger sit underneath the whole climb.

### One owner per job

Several components touch the same jobs. Each job has exactly one owner; the others feed it or read from it. The machine-readable list of every component, its jobs and the folders it owns is the Census component register, `LIFEOS/CENSUS/systems.json`, and `/ic unowned-system` blocks when a folder has no owner or a job has two (`Census/CensusSystem.md` § The component register).

| Job | Owner | Everyone else |
|---|---|---|
| The record of what happened | Replay | Hooks, tools, workflows, subsystems and ecosystem apps write rows; every STATE file is a view rebuilt from it; product data stays in each app's own database |
| What exists, and each thing's current state | [Census](Census/CensusSystem.md) | Every noun is one RES of a kind in GENERA, computed from its Replay rows; its estate collectors and graph queries answer what we own and what a compromise reaches, and Atlas draws the map; no subsystem builds its own noun store |
| Deciding what interrupts the principal | Vigil | Systems emit events to Vigil (moving onto reading Replay); Relay is the texting bridge; voice speaks only in live sessions |
| Work that runs on a schedule | Workflows | Agent jobs, older launchd services and Pulse crons are legacy runtimes being moved into Workflows |
| Measuring an output against its ideal state | Assay | Assay's judgment layer answers the fuzzy questions |
| Fuzzy judgments in code | Assay (judgment layer) | Callers ask `LIFEOS/ASSAY/Assay.ts`; none sets its own threshold |
| Which model and lane runs the work | [Router](Router/RouterSystem.md) (PREFERENCES § Routing) | Agents and docs point at the rules, never restate them |
| What may happen without asking | Constitution § Permission Boundaries | Skills and channels may tighten a row, never loosen one |
| Where a learned rule lives | `LIFEOS/RULES/SelfHealing.md` routing table | The memory reviewer only proposes; nothing writes doctrine without the principal's yes |
| Threat intelligence: outside sources, their pulls and the match against the estate | Argus (building) | The collectors stay in Workflows; Achilles owns every finding a match produces, Cassandra the risk it shifts, Vigil who hears it |
| Risk: life and estate risks, their coverage and their joins | Cassandra | TELOS holds the life-risk words and the ThreatModel register holds the estate rows; Achilles, Census, Aegis and Socrates feed it; Pulse `/risk` reads it |
| Incident response: triage of every security alarm, the playbooks and the incident record | Aegis (triage live, the rest designed) | Vigil hands each high or critical security alarm to the `aegis-triage` workflow, except an Achilles event that names no resource. Vigil keeps detection and who hears what; Pulse `/ir` will read it |
| Who a person is | [People](People/PeopleSystem.md) | Contact lists and profiles key on People records |
| Who may reach the DA, and what each person gets | [Security Rings](SecurityRings/SecurityRingsSystem.md) | Ring files list members by People record id; Relay's chat-only allowlist is rebuilt from Ring 1, and channels build their answer rules from each ring's policy; anyone in no ring is Ring 3 |
| Current state | Split by kind: Census (owned assets), Conduit (the principal's activity), Replay (everything that happened) | TELOS holds the ideal state and reads all three |
| Knowledge | Cortex | Ingest tools write into Cortex; nothing keeps a second knowledge store |
| What to work on next | One ranker shown on Pulse | Other recommendation generators feed it under one shared budget (consolidation tracked in the Upgrades queue) |
