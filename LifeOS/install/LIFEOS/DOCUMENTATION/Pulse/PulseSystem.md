---
last_updated: 2026-12-04
last_updated_by: da
last_reviewed: 2026-07-02
last_reviewed_by: da
convention: lifeos-freshness-v1
version: 1.0.9.3
---

# Pulse — the Life Dashboard

**Pulse is the Life Dashboard.** It is the visible surface of the LifeOS Life Operating System — the place where you (and your DA) see and interact with everything the OS is doing. LifeOS is the OS; Pulse is how you watch it run.

Every Pulse module is a sub-surface of the Dashboard: real-time observability, voice notifications, the Siri bridge, scheduled work, background worker state, DA heartbeat, and — as the dashboard grows — live views of current state vs ideal state, goal progress, workflows, and day-in-the-life preview. A LifeOS with no dashboard would still be a LifeOS; Pulse is what keeps it visible.

**Canonical thesis:** `LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md` — the source of truth for what LifeOS is, what the DA is, and why Pulse exists.

**Implementation:** The unified daemon of LifeOS — a single always-on process that handles cron jobs, voice notifications, hook validation, observability APIs + dashboard, the Siri bridge, and GitHub work polling. Pulse is THE local runtime for all LifeOS services. At v2.0 it absorbed VoiceServer, TelegramBot, the iMessage bot, and the Observability server into crash-isolated modules running under one process, one port (31337), and one launchd plist (`com.lifeos.pulse`) — the Telegram module has since been removed (2026-07-15) (the iMessage module was removed 2026-09-21; texting is Relay).

**Version:** 2.0 (2026-04-01)
**Location:** `~/.claude/LIFEOS/PULSE/`

---

## Subsystems

Each subsystem runs in its own crash-isolated loop within the single Pulse process. If one module crashes, all other modules continue running uninterrupted.

**Core loops** (not in `modules/`):

| Subsystem | Description | Source |
|--------|-------------|--------|
| **Cron** | Scheduled jobs -- the original heartbeat loop | `pulse.ts` |
| **Voice** | ElevenLabs TTS notifications | `VoiceServer/voice.ts` |
| **Observability** | Data APIs + Observatory dashboard + security management APIs (absorbed from observability-server.ts) | `Observability/observability.ts` |
| **Worker** | GitHub Issues work polling for LifeOS Workers (optional) | `checks/github-work.ts` |

**Modules** (`LIFEOS/PULSE/modules/`; every module listed here ships in the public release):

| Module | Description | Source |
|--------|-------------|--------|
| **Algorithm** | The thinking-chain surface (2026-07-14). Serves `GET /api/algorithm-tab` (version, chain catalog, criteria/teeth counts parsed live from the doctrine, version history, cached AI summary with content-hash staleness), `GET/POST /api/algorithm-tab/file` (whitelisted chain files — view all, in-place edit for the editable set with freshness-frontmatter bump + git commit in the file's real repo, mtime-conflict 409), `POST /api/algorithm-tab/doctrine` (the REAL versioned workflow: new frozen `v{next}.md` with H1 bumped, changelog entry prepended, `LATEST` updated, one commit of only those three files through CommitOwn, plus a Replay event; a text that is not doctrine is refused with 422 and a refused commit rolls all three files back — existing v-files immutable by construction), and `POST /api/algorithm-tab/summary/regenerate` (starts the `algorithm-tab-summary` workflow, which runs every 30 minutes and calls a model only for cards whose content hash moved; it writes `MEMORY/STATE/algorithm-tab-summary.json`, and the GET only reads that file with its age and `stale`, never calling a model; Pulse ISA ISC-56). Rendered by the `/algorithm` page (System nav): AI summary + loop visual + chain map, doctrine editor with version history, rules viewer/editor. File access is a fixed server-side whitelist keyed by id — client paths never accepted; commits only through CommitOwn. | `modules/algorithm-tab.ts` |
| **Assets** | Read-only unified inventory surface over the existing asset stores. Holds zero data — parses the source files on every request. | `modules/assets.ts` |
| **Atlas** | Read-only map of the owned estate, drawn from Census's estate kinds. Powers the `/atlas` tab. | `modules/atlas.ts` |
| **Share** | The file-sharing library: list, upload, copy link, download, delete — every mutation runs the Share project CLI (resolved from `SHARE_CLI` → `~/.bun/bin/share` → PATH); the public worker stays read-only. Powers the `/share` tab. | `modules/share.ts` |
| **Books** | Read-only surface over `USER/BOOKS.md`, plus `library` (every book read, from the `readingList()` of the reading-list provider named by `[books] reading_list_tool` in `USER/CONFIG/PULSE.user.toml`; null when no provider is named, or the provider or its data is absent). Parses the USER file per request. | `modules/books.ts` |
| **Bunker** | Feeds the `/bunker` tab. Reads the snapshot the scheduled Bunker monitor writes to the user tree (`USER/PULSE/Bunker/snapshot.json`) and never runs a scan itself; the Bunker CLI is the source of truth. A snapshot older than two monitor cycles is served as stale, with the reason. Every app whose deploy config names a Cloudflare Worker also gets one built-in critical `CRASH` row in each monitor sweep: it fails when the Worker crashed at least 6 times, in at least 3 different hours, within the last 6 hours (counts come from one `Airlock.ts workers-crashes` read per sweep), and it pages as uptime. If that read fails, the crash rows are skipped and one medium Vigil event per UTC day says so. | `modules/bunker.ts` |
| **Conduit** | Read-only dashboard over Conduit's daily records. Reads only from `USER/CONDUIT` — capture itself is the launchd job. | `modules/conduit.ts` |
| **Content** | Feeds the CONTENT tab (Conveyor board) from the content ledger at `MEMORY/STATE/content-pipeline/events.jsonl`. Cards are typed: the content type (`TOOLS/Conveyor/ContentTypes.ts`) decides the `MAKE` steps and `SHIP` legs a card carries; `POST /api/content/:id/type` re-types an inbox/prep card, `POST /api/content/:id/run` queues the type's named run. | `modules/content.ts` |
| **Doctor** | Read-only System Health surface (2026-07-12, #1461). Serves `GET /api/doctor` → `{ manifest, heartbeat, reconcile }` from the advisory caches written by `LIFEOS/TOOLS/Doctor.ts`; shells `Doctor.ts --reconcile` (30s cache). Holds zero truth of its own. Rendered by `IntegrityRegion` in `SystemViews.tsx` on the **System** page, showing capability states + fix commands, doctor heartbeat age (red past 7 days — a dead checker must be loud), and hook reconciliation. Diagnostic register, no scores. | `modules/doctor.ts` |
| **Evals** | Surfaces standing eval-suite status — reads `MEMORY/STATE/Evals-Results/<suite>/latest.json` (written by EvalRunner / ConfigEvalOnChange) and returns each suite's headline pass^k and mean score. | `modules/evals.ts` |
| **Example** | Copy-and-rename template for writing your own Pulse module. Ships as documentation-by-example, not a live surface. | `modules/example-module.ts` |
| **Hooks** | Skill-guard validation — the Pulse HTTP hook route `/hooks/skill-guard`; `/hooks/agent-guard` remains as a route but is no longer registered (2026-10-01). | `modules/hooks.ts` |
| **Hypotheses** | API for the proactive deriver review queue. Parses the hypothesis files the nightly `LearningPatternSynthesis.ts --hypothesize` run writes. | `modules/hypotheses.ts` |
| **Ledger** | Read-only surface over the change-tracking system (versions, update registry, deploy events). Composes from local files, each probe fail-soft. | `modules/ledger.ts` |
| **LocalIntelligence** | Read-only over the local-intelligence skill's output — civic digest for the LOCAL tab. | `modules/local-intelligence.ts` |
| **Memory** | Exposes the autonomic-memory subsystem state — cadence, queue, and the live loop rendered into the dashboard. `GET /api/memory/vitals` serves the health of relationship memory (cadence, health and learning as counts, dates and states, from `LIFEOS/TOOLS/MemoryVitals.ts`) from a saved copy a worker thread builds; the page is `/memory/health`, reached from the Cortex sidebar. | `modules/memory.ts` |
| **Replay** | `/replay`: whether the record can be trusted right now and what was going on at any moment. `GET /api/replay` serves the trust checks, the writers' 30-day footprint, the rebuild scoreboard and the proofs; `GET /api/replay/moment?at=&minutes=` serves one window (at most 120 minutes) as envelopes. Both are saved copies a worker thread builds from `LIFEOS/REPLAY/lib/health.ts` and `moment.ts`; under obfuscation the moment drops personal titles and every session id on the server. Read-only: problems show their command to copy. | `modules/replay.ts` |
| **MenuBar** | Single aggregated payload behind the rich Pulse menu bar. Serves one route. | `modules/menubar.ts` |
| **NavUse** | The most-used bar on top of the nav, counted on the server so every device draws the same one: `GET /api/nav/top` (pins first, then ranked slots), `POST /api/nav/visit` (`{ href }`), `POST /api/nav/pin` (`{ href, pinned }`), `POST /api/nav/order` (`{ hrefs }`, the order the person arranged the bar in) and `POST /api/nav/hide` (`{ href, hidden }`, a page taken off the bar for good until put back or pinned). Visits append to `state/nav-visits.jsonl`; slots, pins, order and hidden pages sit in `state/nav-bar.json`. Always loaded. | `modules/nav-use.ts` |
| **PersonalPages** | The principal's own pages. `GET /p` lists every page and `GET /p/<slug>` serves `USER/PULSE/pages/<slug>.html` as-is, or, when `<slug>.ts` is there, runs it with bun and serves what it prints (rebuilt on view, cached 15 s; a failed build serves the last good copy or the `.html`). `GET /api/personal-pages` lists them with the nav group each asks for (`// nav: <group>` in a builder, `<meta name="pulse-nav" content="<group>">` in HTML); the nav adds those to their group, and each answers at its own address `/<slug>` (the dashboard's `/mine` shell drawn there, the page inside it, under its own name; a slug a dashboard page holds keeps `/mine?p=<slug>`, and `/mine` alone lists the pages) (Pulse ISA ISC-1342). Empty by default, outside the nav manifest, reachable over loopback and the configured private tailnet. A builder is install-owned code, and its output is visible to callers permitted by the Pulse host guard. | `modules/personal-pages.ts` |
| **Projects** | Read-only surface over the project source files, grouped and served per request. Its only stored data is the saved Apps copy and the App Store Connect record ids kept beside it; the Apple apps group carries just its count. Each project row also carries its ISA's standing against the current ISA template (`isa`: latest or not, what is missing, last checkup), computed from `<path>/ISA.md` at request time and kept until that file's modification time changes. It also answers `GET /api/projects/apps` (one card per Apple app, built from `PROJECTS.md` and each app's repo; a TestFlight app's link, none for tvOS, comes from its App Store Connect record id, looked up by the build through `TOOLS/lib/AppStoreConnect.ts` and kept in `store-ids.json` in the cache folder) and `GET /api/projects/apps/<slug>/icon` (PNG, 404 when there is none), the data behind `/apps`. Both read a saved copy (`cards.json` plus icon PNGs in `~/Library/Caches/LifeOS/pulse-apps`, or `PULSE_APPS_CACHE`) built by a background process, at boot or on request, when it is missing or stale (a watched file changed, or it is over an hour old); only the first load with no copy waits for the build. Helpers: `modules/apple-apps.ts`, `modules/apple-apps-build.ts`. | `modules/projects.ts` |
| **Scheduled** | Unified view of every recurring job LifeOS runs, wherever it runs — reconciles what `Services.ts` knows with what is actually installed. | `modules/scheduled.ts` |
| **Siri** | Siri→DA voice turn endpoint. The iPhone leg is a stock Shortcuts shortcut. | `modules/siri.ts` |
| **Synapse** | Read-only surface over the Synapse input router (capture / grade / route). Composes live numbers from four independent fail-soft probes. | `modules/synapse.ts` |
| **Syslog** | UDP syslog listener for UniFi debug logs, bound to unprivileged port 5514. | `modules/syslog.ts` |
| **Today** | The daily front door, rendered at `/` (the default page) and `/today` (2026-10-03). `GET /api/today` composes one payload from sources Pulse already owns: the calendar tool (agenda in 24-hour time, now/next, multi-day frames such as a trip), the Work board + Achilles + Vigil (blockers, by severity), the Work board ranked for a human (fires first, then the principal lane from `USER/WORK/config.yaml` `AGENT_LABEL`), Prioritize (the one recommended move plus deterministic context), HealthSync Oura files (last night + 7-day series), the State journal (mood with freshness) and the Order skill's deliveries snapshot (what is on its way, and what arrived in the last 14 days). `POST /api/today/checkin` is its one write: the principal's own rating through `State.ts log`. The day, greeting and agenda clock follow the principal's current zone (`principalTimezone()`), not the zone the daemon started in. Every probe is fail-soft into `errors`. TELOS moved from `/` to `/telos`. | `modules/today.ts` |
| **TabFreshness** | Universal per-tab data-source freshness for the dashboard — every tab declares where its data comes from and how stale it is. A tab whose sources move at runtime (Business, which follows the active company directory) registers a resolver function instead of a fixed list. | `modules/tab-freshness.ts` |
| **Telos** | Read-only consumer of the TelosFreshness library — TELOS staleness surfacing. | `modules/telos.ts` |
| **ThreatModel** | Read-only surface over the private risk register (likelihood × impact, owners, review cadence). | `modules/threatmodel.ts` |
| **Upgrades** | API for the unified system-improvement queue — one queue, five sources, one lifecycle. | `modules/upgrades.ts` |
| **Usage** | Read-only surface over Anthropic subscription + token/cost usage and the Codex plan. Per-account polling (`GET /api/usage/accounts`) is an optional extension, `modules/usage-accounts.ts`, which the public release leaves out. Without it nothing polls and the accounts list is empty. | `modules/usage.ts` |
| **UserIndex** | LifeOS `USER/` indexer — walks the tree, parses frontmatter + body of every `.md`, emits typed JSON; `fs.watch` live refresh. Powers `/life`, `/health`, `/finances` and the Daemon publish feed. | `modules/user-index.ts` |
| **Velocity** | The shipping-analytics query engine over `MEMORY/STATE/velocity/` (one record per commit across every configured repo, written by `LIFEOS/TOOLS/ShippingVelocity.ts`, hourly via `com.lifeos.velocity`). `GET /api/velocity/meta` (repos, categories, model timeline, authors), `GET /api/velocity/query?range&bucket&group&project&category&author&model&cls` (series, per-group table with previous-window deltas, rhythm matrix, records, movers, stalls, per-model rates, events), `GET /api/velocity/presets` (compare presets from model switches and feature tags), `GET /api/velocity/deeds?range` (caps, fixes and tends as three separate numbers, weekly trend, per-repo table, every cap by name), `GET /api/velocity/workshop?range` (the direct band, per model the principal typed to: prompts, redirects (mid-turn prompts and ESC aborts, shown apart), questions and corrections per 100 prompts, tool errors per 100 tool calls, p90 minutes of agent work per prompt, tool calls per prompt and tool mix with Bash split by first command, agent-hours; the delegate band, per model that worked from a brief (subagents, workflow agents, headless jobs, codex exec, and Replay `worker-run` rows such as Neon, Sol and Astra, a run recorded in both places counted once): runs by source, agent-hours, p90 minutes per run, tool calls per run, tool errors per 100 and failed share, null where the run's record does not carry it; agent-hours per day direct against delegated, delegated share, agent-minutes per prompt, turnaround p50 and p90 (gaps over 2 hours left out), commits per 100 prompts by month; projects started against projects active 5+ days a month; read from `MEMORY/STATE/velocity/agents/agents.json`, which `LIFEOS/TOOLS/VelocityAgents.ts` builds incrementally from the Claude Code and Codex transcripts, the isolated codex homes and Replay's worker-run stream in the same hourly `velocity` workflow, never from a transcript on GET), `POST /api/velocity/refresh`. Never runs git on GET. Config: `USER/CONFIG/velocity.json`. Powers the `/velocity` tab in four views: Deeds is the default view (`/velocity`), Commits (`/velocity/commits`) keeps the eight tabs (Overview, Projects, Models, Categories, Rhythm, Output, Compare, Events, all driven by one filter bar), PRs (`/velocity/prs`) shows merged pull requests over the same repos and weeks, and Workshop (`/velocity/workshop`, with `/velocity/agents` and `/velocity/leverage` still landing on it) shows how much agent work each prompt buys and where it leaks. | `modules/velocity.ts` |
| **Wiki** | Backend API for the Documentation, Knowledge, Skills, and Hooks browsers. | `modules/wiki.ts` |
| **Work** | Agent-visible Kanban over GitHub Issues, backed by the private repo bound in `USER/WORK/work_repo.json` (read by `hooks/lib/work-config.ts`). | `modules/work.ts` |
| **Workflows** | Backend for the Workflows tab: the inventory of everything LifeOS runs on a clock plus the Workflows v2 definition editor (`/api/workflows`, `/definition`, `/graphs`, `/live`, `/activity`, `/pause`, `/answer`, `/new`, `/remove`, `/link`), built on `LIFEOS/WORKFLOWS/`. Helpers: `modules/workflowsV2.ts`, `modules/workflowApps.ts`. | `modules/workflows.ts` |
| **Vigil** | Read-only local event surface for the monitoring layer: `GET /api/vigil`, `/api/vigil/banner`, `/api/vigil/running` (a 30-second cached scan of everything long-running from `LIFEOS/TOOLS/RunningScan.ts`), and `/api/vigil/health` (one verdict on whether LifeOS is healthy, from `LIFEOS/VIGIL/Health.ts`, cached 10 seconds). The `/watcher` page draws both: the verdict line, six areas (machine, running work, scheduled work, watchers, services, storage) with every check's reading, what the watcher caught in the last day, then the long-running work. `/running` forwards to it. | `modules/vigil.ts` |
| **Socrates** | Read-only board over the redacted standing-question snapshot: `GET /api/socrates`, `/api/socrates/banner`. Doc: `Socrates/SocratesSystem.md`. | `modules/socrates.ts` |
| **Achilles** | Read-only surface over the vulnerability registry: `GET /api/achilles`, `/banner`, `/report`; mutations go through the CLI. | `modules/achilles.ts` |
| **Cassandra** | Read-only surface over the risk register: `GET /api/cassandra`, `/api/cassandra/show/<id>`, `/api/cassandra/relations/<id>`. Every number comes from `Cassandra.ts`; nothing here writes the register. Observer mode (or `?observer=1`) strips health and finance text server-side. Rendered by the `/risk` page. | `modules/cassandra.ts` |
| **Vera** | Read-only surface over the redacted person-profile snapshot: `GET /api/vera`. | `modules/vera.ts` |
| **Relay** | Read-only status card for the texting bridge: `GET /api/relay/status`. | `modules/relay.ts` |
| **Prioritize** | Recommendations service: `GET /api/prioritize` (dismissed ids filtered), `POST /api/prioritize/dismiss`, `/undismiss`, `/run`. | `modules/prioritize.ts` |
| **Review** | Daily, weekly and monthly self-review plus the Upgrades queue (folded in from `/upgrades` on 2026-10-10): `GET /api/review`, `/api/review/detail/:id`, `POST /api/review/decide`, `/label`. A decision that settles by plan shows Open the plan on `/review`, never Yes or No (Review ISA ISC-263). `GET /api/review/complaints[?days=N or ?from=YYYY-MM-DD&to=YYYY-MM-DD]` serves where every complaint the principal made stands (`LIFEOS/REVIEW/Journey.ts`: stage totals, answered and fixed shares, the anger series by day, the rows) with the stage order and labels, and answers a failed read as an empty Journey with an `error` line; `POST /api/review/complaints/verdict` `{ id, fixed }` records the principal's Fixed or Not fixed through Journey's `setVerdict`, behind the module's caller check; `GET /api/review/complaints/story` (same window parameters) serves that window's story of primary problems (`LIFEOS/REVIEW/ComplaintStory.ts`), answering 202 while one is being built. These power `/errata` ("Where every complaint stands", Pulse ISA F64), next to Review in the AI group of the nav. | `modules/review.ts` |
| **HillClimb** | Read-only board over HillClimb (Pulse ISA F35): `GET /api/hillclimb` serves every climb in the ledger (baseline, best, experiment series, kept, budget, stop, win only by HillClimb's own rule, idle after 14 days), the survey's hills with the applied-but-unchecked upgrades folded into one count, and the ideas (proposals no experiment tested yet, plus open Upgrades records HillClimb filed, decided on `/review`). The ledger and records are read in a child (`modules/hillclimb-read.ts`) every 30 s and the survey in another every 10 min, so a request serves the last snapshot. Powers `/hillclimb` (Running, Hills, Ideas, History). Climbs start from the HillClimb skill; the page writes nothing. | `modules/hillclimb.ts` |
| **Fleet** | Read-only view of the machines and their throwaway VMs (skiffs) behind `/fleet`: `GET /api/fleet` serves every enrolled machine with its hardware, load, capabilities and skiff readiness from Fleet's own check state (plus that state's age), the skiffs out now and recent skiff runs from Fleet's skiff list and Replay's skiff-run rows, what each machine is running now with a short trail and a day of ship jobs, and counts. The payload never carries an address or SSH host. Skiffs are listed live at most every 30 s and runs are folded in a child process, so a request serves the last read. Doc: `Fleet/FleetSystem.md`. | `modules/fleet.ts` |
| **Fleet** | Read-only board over Fleet (Pulse ISA F34): `GET /api/fleet` serves every enrolled machine with its hardware, load, capabilities and skiff readiness from Fleet's check state, the live skiffs, what each ship is running right now (`FLEET/lib/activity.ts`) and skiff runs folded from Replay; it never carries an SSH host or an address. Powers `/fleet`. | `modules/fleet.ts` |
| **IdealState** | Read-only recommend-only ideal-state loop: `GET /api/ideal-state/recommendations`, `/gap`, and `/lanes` (the Loop's four lanes for the `/state` page, `LIFEOS/LOOP/Lanes.ts`, 60 s cache). | `modules/ideal-state.ts` |
| **Corpus** | Feeds the CORPUS page from the principal's indexed published work (`GET /api/corpus`, `POST /api/corpus/search`, `GET /api/corpus/status`); answers `configured: false` when the private client is absent. | `modules/corpus.ts` |
| **Talk** | Session plumbing for the live voice window beside a Claude Code session: `POST /talk/handoff` and `GET /talk/inbox` (SSE) carry what the principal settles aloud into the session, and `POST /talk/progress` and `GET /talk/events` (SSE) carry the session's progress back. Loopback only. The voice page and its third-party conversational agent are gone, so `GET /talk` always answers HTTP 410 until Talk is rebuilt on a conversational voice host. Every route answers 410 while Talk is off, which is the default because it fails closed unless its config says `enabled: true`. Doc: `VoiceMode/VoiceMode.md`. | `modules/talk.ts` |
| **GPT-Live** | Outbound booking-call bridge (`POST /api/voicellm/live/calls`, loopback only). Twilio ConversationRelay hears the business (Deepgram nova-3), Haiku writes the replies, and the business hears the DA's ElevenLabs voice, never a Twilio voice: the bridge sends no text frames, only `play` frames, one per sentence, each pointing at `/api/voicellm/live/media/say`, a link signed per call and per line that renders the line through the shared `ElevenTTS.ts` client and answers only while that call is active. A call needs `ELEVENLABS_API_KEY` and `[da.voices.main] voice_id` besides the Twilio, `VOICELLM_API_KEY` and Anthropic settings. Every booking call opens by saying it is an AI assistant and that the call is transcribed, enforced by the server: a call whose `disclosureLine` does not name an AI or does not say the call is transcribed is refused, that line is the first thing played and cannot be talked over, and every call prompt starts with `AI_HONESTY_RULES` (never claim to be human). | `modules/gptlive.ts` |

---

## Architecture

Pulse is a single Bun process managed by launchd on port 31337. On startup, it initializes all enabled subsystem modules (voice, hooks, observability, siri), starts the HTTP server, then enters the cron heartbeat loop. It reads job definitions from `PULSE.toml`, evaluates cron schedules, executes due jobs (either shell scripts or Claude CLI invocations), and routes output through internal dispatch (voice is now an in-process function call, not a separate HTTP request). There is no queue, no AI triage layer, no channel abstraction -- just run jobs and route output.

```
launchd (com.lifeos.pulse)
    |
    v
pulse.ts  (heartbeat loop)
    |
    +-- loadConfig() <-- PULSE.toml
    |
    +-- readState()  <-- state/state.json
    |
    +-- for each enabled job:
    |       |
    |       +-- isDue(schedule, now, lastRun)?
    |       |       |
    |       |       no --> skip
    |       |       |
    |       |       yes
    |       |       v
    |       +-- circuit breaker (3 consecutive failures --> skip; 6h retry cooldown)
    |       |
    |       +-- execute:
    |       |       script --> spawnScript(command)
    |       |       claude --> spawnClaude(prompt, model)
    |       |
    |       +-- isSentinel(output)?
    |       |       yes --> log "nothing to report", no dispatch
    |       |       no  --> dispatch(output, target)
    |       |
    |       +-- writeState() (atomic, after each job)
    |
    +-- smart sleep (next due time, capped at 60s)
    |
    +-- loop
```

---

## How It Works

### The Heartbeat Loop

Pulse runs an infinite loop. Each tick:

1. **Iterate** over every enabled job in `PULSE.toml`.
2. **Evaluate** each job's cron schedule against the current time.
3. **Check** the circuit breaker (skip if 3+ consecutive failures, unless the 6h retry cooldown has elapsed).
4. **Execute** the job (script or claude).
5. **Inspect** the output for sentinel values.
6. **Dispatch** non-sentinel output to the configured channel.
7. **Persist** state to disk after each job (atomic write).
8. **Sleep** until the next job is due, capped at 60 seconds for SIGTERM responsiveness.

### Job Evaluation

A job runs when both of these hold, or when it missed a scheduled run (catch-up, below):

- **Cron match:** The 5-field cron expression matches the current minute, hour, day, month, and weekday.
- **Dedup guard:** The job has not already run in the current minute (prevents double-execution within the same cron window).
- **Catch-up:** A job whose scheduled minute passed while the machine was off or asleep runs once on the next tick. If the most recent scheduled occurrence in the last 7 days falls after the job's last run, the job is due. A job with no recorded run only runs on an exact match, so a fresh install does not start every calendar job at once.

The cron parser supports standard syntax: `*`, ranges (`1-5`), steps (`*/5`), lists (`1,3,5`), and combinations (`0-30/10`).

### Smart Sleep

After processing all jobs, Pulse computes how many milliseconds until the next job is due by scanning the next 60 minutes of cron windows. It sleeps for that duration, capped at 60 seconds (so SIGTERM is handled promptly). Minimum sleep is 1 second to avoid busy-looping.

---

## PULSE.toml Format

All jobs are defined in a single TOML file. Each job is a `[[job]]` table array entry.

### Fields

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | string | yes | -- | Unique job identifier |
| `schedule` | string | yes | -- | 5-field cron expression |
| `type` | `"script"` or `"claude"` | no | `"script"` | Execution method |
| `command` | string | for script | -- | Shell command to run (supports `${ENV_VAR}` expansion) |
| `prompt` | string | for claude | -- | Prompt text sent to Claude CLI |
| `model` | string | no | the medium-effort model (`modelForEffort('medium')`) | Claude model for claude-type jobs |
| `timeout_ms` | number | no | `60000` for script jobs | Per-job execution timeout in ms for script jobs; set it higher for long jobs such as the memory-consolidation harvest |
| `output` | `"voice"` / `"ntfy"` / `"email"` / `"log"` | no | `"log"` | Dispatch target for non-sentinel output |
| `enabled` | boolean | no | `true` | Whether the job runs |

### Module Configuration Sections

In addition to `[[job]]` entries, `PULSE.toml` contains configuration sections for each subsystem module:

| Section | Purpose | Key Fields |
|---------|---------|------------|
| `[voice]` | ElevenLabs TTS | `enabled`, `default_voice_enabled` |
| `[observability]` | Observatory dashboard + data/security APIs | `enabled`, `dashboard_dir` (default `Observability/out`, relative to `LIFEOS/PULSE/`) |
| `[modules]` | The one switch for each Pulse surface (`work`, `content`, `vigil`, `socrates`, ...). Every key has a default in `lib/modules.ts`; the older `[section].enabled` flags still win over it | one boolean per module |
| `[hooks]` | Hook validation | `enabled`, `blocked_skills` (skill names the skill-guard route refuses) |

### Example

```toml
[voice]
enabled = true

[observability]
enabled = true

[hooks]
enabled = true

[[job]]
name = "calendar-reminder"
schedule = "*/10 * * * *"
type = "script"
command = "bun run checks/calendar.ts"
output = "voice"
enabled = true

[[job]]
name = "morning-brief"
schedule = "0 7 * * *"
type = "claude"
prompt = "Prepare a morning brief: today's calendar events..."
model = "sonnet"
output = "voice"
enabled = true
```

Both jobs above stay silent unless Pulse runs with `PULSE_CRON_VOICE=1`: `dispatchSingle` in `LIFEOS/PULSE/lib.ts` suppresses voice output from scheduled jobs by default and writes it to the log instead (`Notifications/NotificationSystem.md`).

---

## Job Types

### Script Jobs (`type = "script"`)

Run a shell command via `bash -c`. The working directory is `~/.claude/LIFEOS/PULSE/`. Environment variables from `~/.claude/.env` are available. The process has a 60-second timeout, enforced by `collectProc()` (public issue #1546): SIGTERM at expiry, SIGKILL 10s later, and a rejecting deadline 10s after that which drains stdout/stderr under `Promise.race` — a grandchild holding the pipe or a SIGTERM-immune child can no longer freeze the sequential cron loop.

Cost: $0. All computation is local or uses free APIs.

Script jobs are the default and should be preferred. Most checks follow a pattern: call an API, parse the response, output a notification string or a sentinel.

### Claude Jobs (`type = "claude"`)

Spawn `claude` headless via the `LIFEOS/TOOLS/Inference.ts` flag pattern (`--print --model X --tools '' --output-format text --safe-mode --system-prompt ''`) with `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` deleted from the subprocess env so OAuth/keychain billing applies. The prompt is piped via stdin. Output format is plain text. The process has a 5-minute timeout with the same `collectProc()` deadline-race semantics as script jobs (public issue #1546). **NEVER use `claude --bare`** — the `--bare` flag forces `ANTHROPIC_API_KEY` auth and bypasses OAuth/keychain (per the constitutional rule in `CONSTITUTION.md` "Operational Rules").

Cost: Token-dependent. Use the configured model's current vendor price; a Sonnet job processing a morning brief costs more than a lightweight direct-model job.

Claude jobs are for tasks that require reasoning: urgency assessment, summarization, pattern detection. Use them sparingly -- most checks should be script jobs with optional AI triage as a second layer.

---

## Output Routing

When a job produces output, it is dispatched to one of four targets:

| Target | Destination | Max Length | Notes |
|--------|-------------|------------|-------|
| `voice` | Internal voice module (`http://localhost:31337/notify`) | 500 chars | Suppressed by default: scheduled jobs do not speak, so the output only reaches the log. Set `PULSE_CRON_VOICE=1` in Pulse's environment to have it spoken aloud via ElevenLabs (same process, internal function call) |
| `ntfy` | ntfy.sh push notification | 4096 chars | Requires `NTFY_TOPIC` in `.env` |
| `email` | Email notification | 50,000 chars | Sent to `GMAIL_USER` through the Google Workspace CLI (`gws`), which LifeOS does not bundle; without `gws` or `GMAIL_USER` the dispatch is skipped with a warning |
| `log` | stdout (already logged by main loop) | unlimited | Default; no external dispatch |

All dispatch calls have a 10-second timeout and fail gracefully -- a dispatch failure does not mark the job as failed.

---

## Sentinel Pattern

Checks often find nothing to report. Rather than dispatching empty or low-value notifications, check scripts output a **sentinel value** to suppress dispatch entirely.

Recognized sentinels:

| Sentinel | Typical Use |
|----------|-------------|
| `NO_ACTION` | GitHub: no new PRs or activity |
| `NO_URGENT` | Email: no urgent messages |
| `NO_EVENTS` | Calendar: no upcoming meetings |
| `HEARTBEAT_OK` | Generic: system is healthy, nothing to report (legacy sentinel, still recognized) |

An empty string also suppresses dispatch.

When the main loop detects a sentinel, it logs "nothing to report" and skips the dispatch call. The job is still recorded as successful in state.

Check scripts should always output a sentinel on their "nothing to report" path rather than exiting silently. This makes the protocol explicit and debuggable.

A sentinel means "checked, nothing to say"; it is never the answer to a crash. When a check throws or its fetch fails, it logs to stderr and exits nonzero (`process.exitCode = 1`), so Pulse counts the failure and the circuit breaker can trip. `airgradient-poll.ts`, `calendar.ts` and `github.ts` follow this; a check that prints a sentinel from its error path hides a broken integration as a quiet one.

---

## Circuit Breaker

If a job fails 3 consecutive times, Pulse stops running it and logs a warning on each tick:

```
Skipping email-triage: 3 consecutive failures
```

A tripped breaker is not permanent (changed 2026-07-15 — it previously latched until manual state surgery): once 6 hours have passed since the job's last run, Pulse allows one retry (`Retrying <job> after failure cooldown`). Success resets the counter to 0; another failure re-latches for the next cooldown window.

To recover immediately instead of waiting for the cooldown:

1. Fix the underlying issue.
2. Either restart Pulse (`manage.sh restart`) or manually edit `state/state.json` to reset `consecutiveFailures` to 0.

The knobs are hardcoded in `pulse.ts`: `MAX_FAILURES = 3`, `FAILURE_RETRY_COOLDOWN_MS = 6h`. The `/healthz` degraded-reason list counts only ENABLED jobs — a disabled job's stale failure counter no longer pins health at degraded. The missing-script preflight resolves `~/` the same way the bash executor does, so `~/`-prefixed job commands are checked correctly.

---

## State Management

### state.json

Located at `~/.claude/LIFEOS/PULSE/state/state.json`. Written atomically (write to `.tmp`, rename) after each job execution.

```json
{
  "version": 1,
  "startedAt": 1743451200000,
  "jobs": {
    "email-triage": {
      "lastRun": 1743451500000,
      "lastResult": "ok",
      "consecutiveFailures": 0
    },
    "healthcheck": {
      "lastRun": 1743451500000,
      "lastResult": "error",
      "consecutiveFailures": 2
    }
  }
}
```

Fields per job:

| Field | Description |
|-------|-------------|
| `lastRun` | Unix timestamp (ms) of last execution |
| `lastResult` | `"ok"` or `"error"` |
| `consecutiveFailures` | Counter; resets on success, increments on failure |

If `state.json` is missing or corrupt, Pulse starts with an empty state. All jobs will be considered overdue and run on the first tick.

### Auxiliary State Files

Individual check scripts may maintain their own state files in `state/`:

| File | Used By | Purpose |
|------|---------|---------|
| `github-seen.json` | `checks/github.ts` | Dedup list of seen PR keys (max 500) |
| `pulse.pid` | `pulse.ts` | Current process ID |

---

## Process Lifecycle

### Service Integration (launchd / systemd)

Pulse ships a supervisor unit for both supported platforms. On macOS it is managed by launchd via `com.lifeos.pulse.plist`; on Linux by systemd via `com.lifeos.pulse.service` (installed as a user unit — `systemctl --user enable --now com.lifeos.pulse`). Both files live in `LIFEOS/PULSE/` and both ship in the public release.

| Property | launchd (`.plist`) | systemd (`.service`) | Effect |
|----------|--------------------|----------------------|--------|
| Start on login | `RunAtLoad = true` | `WantedBy=default.target` | Starts with the user session |
| Restart on crash | `KeepAlive = true` | `Restart=on-failure` | Auto-restarts the daemon |
| Restart throttle | `ThrottleInterval = 30` | `RestartSec=30` | Minimum 30 seconds between restart attempts |
| Working directory | `WorkingDirectory` | `WorkingDirectory=` | `~/.claude/LIFEOS/PULSE` |
| Scheduling class | `ProcessType = Interactive` | none | launchd schedules Pulse like an app instead of applying its light CPU and I/O limits to a background daemon, so the dashboard answers on a loaded Mac |

The systemd unit is templated — `__BUN_PATH__` and `__HOME__` are substituted at install time.

Logs go to `LIFEOS/PULSE/logs/pulse-stdout.log` and `pulse-stderr.log` under both supervisors.

### Startup

1. launchd spawns `bun run pulse.ts`.
2. Pulse writes its PID to `state/pulse.pid`.
3. Loads `PULSE.toml` and `state/state.json`.
4. Initializes all enabled subsystem modules (voice, hooks, observability, siri).
5. Starts the HTTP server on port 31337. No module's start holds the port closed: the wiki index builds in batches that yield to the event loop and the work board's first GitHub read is not awaited (Pulse ISA ISC-716).
6. Leaves the menu bar app (`LifeOS Pulse.app`) to its own launchd agent (`com.lifeos.pulse-menubar`); Pulse never spawns it, because that produced duplicate menu bar icons.
7. Logs enabled job/module count and names.
8. Enters the cron heartbeat loop.

### Shutdown

Pulse registers handlers for `SIGTERM` and `SIGINT`. On signal:

1. Sets `shuttingDown = true`.
2. The current tick completes (no new jobs start).
3. Final state is persisted to disk.
4. Process exits cleanly.

### Crash Recovery

If Pulse crashes, launchd restarts it within 30 seconds (ThrottleInterval). On restart, state is loaded from disk -- jobs that were overdue during the downtime will run on the first tick. No data is lost because state is written after each job, not at shutdown.

---

## Adding and Modifying Jobs

### Adding a New Script Job

1. Create the check script in `checks/`:

```typescript
#!/usr/bin/env bun
// checks/my-check.ts

async function main() {
  // Do your check
  const result = await someCheck()

  if (!result) {
    console.log("NO_ACTION")
    return
  }

  // Output a human-readable notification
  console.log("Something happened that needs attention")
}

main().catch((err) => {
  console.error(`my-check error: ${err}`)
  process.exitCode = 1 // a crash is a failure, never a sentinel
})
```

2. Add the job to `PULSE.toml`:

```toml
[[job]]
name = "my-check"
schedule = "*/15 * * * *"
type = "script"
command = "bun run checks/my-check.ts"
output = "ntfy"
enabled = true
```

3. Restart Pulse: `~/.claude/LIFEOS/PULSE/manage.sh restart`

### Modifying an Existing Job

Edit `PULSE.toml` and restart Pulse. The state for renamed jobs will not carry over -- the old job's state remains in `state.json` as dead weight (harmless) and the new job starts fresh.

### Disabling a Job

Set `enabled = false` in `PULSE.toml` and restart. The job's state is preserved in case it is re-enabled.

---

## Check Scripts

### calendar.ts -- Calendar Reminders

**Schedule:** Every 10 minutes
**Output:** voice
**Cost:** $0

Fetches events from all Google Calendars within a 30-minute lookahead window via the Google Calendar API. Deduplicates by event ID across calendars. Formats up to 3 upcoming events as spoken notifications ("Team standup in 12 minutes. Design review in 25 minutes."). Outputs `NO_EVENTS` when the window is clear; a failed fetch exits nonzero instead, so it counts as a job failure.

### github.ts -- GitHub PR Monitor

**Schedule:** Every 30 minutes
**Output:** ntfy
**Cost:** $0

Monitors open PRs across the repositories you configure. Deduplicates against a seen list (`state/github-seen.json`, max 500 entries). Reports new PRs with repo, number, title, and author. Outputs `NO_ACTION` when there is no new activity; a crash exits nonzero.

### health.ts -- Website Health Check

**Schedule:** Every 5 minutes
**Output:** ntfy
**Cost:** $0

Sends HTTP HEAD requests to the sites you configure with 10-second timeouts. Reports failures with status codes or error messages. Outputs `NO_ACTION` when all sites are healthy.

---

## Relationship to Claude Code /schedule

Claude Code has a built-in `/schedule` command that creates remote agents running on a cron schedule. These are **session-scoped triggers** -- they run as full Claude Code sessions in the cloud, have access to your codebase context, and are managed through Claude Code's interface.

Pulse is different:

| | Pulse | /schedule |
|---|---|---|
| **Runs** | Locally, always-on daemon | Remote, cloud-based |
| **Scope** | Lightweight checks, monitoring | Full Claude Code sessions |
| **Cost** | $0 for script jobs | Full session token cost |
| **Persistence** | Survives reboots (launchd) | Managed by Claude Code |
| **Use case** | Email, calendar, health checks | Complex recurring analysis |

There is no conflict. Pulse handles high-frequency, low-cost local monitoring. /schedule handles heavy, infrequent cloud work. They can coexist and even complement each other (e.g., Pulse detects an issue, /schedule runs deeper analysis).

---

## Relationship to Old Monitor

Pulse replaces LifeOS Monitor entirely. Monitor was a 3,283-line TypeScript system with:

- A channel-based pub/sub architecture
- An AI triage layer for routing decisions
- A queue system with priority scheduling
- Complex lifecycle management
- Multiple abstraction layers

It was built for a future that never arrived and had been dormant for months.

Pulse does the same useful work in ~1,050 lines across 9 files, with no abstractions beyond what the jobs require. The old Monitor directory should be considered archived.

Pulse also replaces the ScheduledTasks system, which used individual shell scripts and multiple launchd plists for each task. Pulse consolidates all scheduled work into a single daemon with a single plist and a single configuration file.

As of v2.0, Pulse also absorbed four previously standalone services into its module system: VoiceServer (ElevenLabs TTS, formerly port 8888), the Observability server (data APIs + Observatory dashboard), TelegramBot (grammY polling), and the iMessage bot (SQLite polling). Each runs as a crash-isolated module under the single Pulse process on port 31337. (The Telegram module has since been removed, 2026-07-15; the iMessage module was removed 2026-09-21; texting is Relay.)

---

## Cost Model

### Script Jobs: $0

Email, calendar, GitHub, and health checks use free APIs (Gmail, Google Calendar, GitHub REST, HTTP HEAD). The only cost is local compute (negligible).

The email check has an optional model-based urgency layer that fires only when new emails arrive. Its cost follows the configured model and current vendor price.

### Claude Jobs: Token Cost

No job in the shipped `PULSE.toml` is a `claude` job today. `memory-consolidation` (03:00) is a script job, because a `claude` job runs with `--tools ''` and cannot execute commands, and the DA jobs are disabled. A `claude` job you add costs tokens at the configured model's current vendor price, so the daily cost of a stock install is $0.

---

## Troubleshooting

### Check Status

```bash
~/.claude/LIFEOS/PULSE/manage.sh status
```

Shows PID, uptime, and per-job last run times with failure counts.

### View Logs

```bash
# Recent stdout (structured JSON)
tail -50 ~/.claude/LIFEOS/PULSE/logs/pulse-stdout.log

# Recent errors
tail -50 ~/.claude/LIFEOS/PULSE/logs/pulse-stderr.log

# Follow live
tail -f ~/.claude/LIFEOS/PULSE/logs/pulse-stdout.log | bun -e "process.stdin.on('data', d => { try { const e = JSON.parse(d); console.log(e.ts, e.level, e.msg) } catch {} })"
```

### Common Issues

| Symptom | Cause | Fix |
|---------|-------|-----|
| "NOT RUNNING (no PID file)" | Pulse not started or crashed without recovery | `manage.sh install` |
| "DEAD (stale PID)" | Process died but launchd did not restart | `manage.sh restart` |
| Job stuck in circuit breaker | 3+ consecutive failures | Fix the check script; retries automatically after the 6h cooldown, or `manage.sh restart` to retry now |
| "ntfy dispatch skipped" | Missing env var | Set `NTFY_TOPIC` in `~/.claude/.env` |
| Voice notifications silent | Voice module not running or Pulse down | `manage.sh restart`; check `[voice] enabled = true` in PULSE.toml |
| Calendar returns NO_EVENTS always | Missing or expired refresh token | Set `GOOGLE_CALENDAR_REFRESH_TOKEN` in `~/.claude/.env` |
| State file corrupt | Interrupted write (unlikely, writes are atomic) | Delete `state/state.json` and restart |

### Manual Job Test

Run a check script directly to verify it works:

```bash
cd ~/.claude/LIFEOS/PULSE
bun run checks/health.ts
bun run checks/calendar.ts
bun run checks/github.ts
```

---

## File Inventory

```
~/.claude/LIFEOS/PULSE/
├── pulse.ts                  # Main daemon -- startup, module init, heartbeat loop
├── PULSE.toml                # Job + module configuration
├── manage.sh                 # Process management -- start/stop/status/install
├── com.lifeos.pulse.plist    # launchd config (macOS) -- auto-start, keep-alive
├── com.lifeos.pulse.service  # systemd user unit (Linux) -- auto-start, restart-on-failure
├── lib.ts                    # TOML config, cron evaluation, output routing, state, process spawning
├── modules/
│   ├── hooks.ts              # Skill-guard + agent-guard validation
│   ├── siri.ts               # Siri bridge chat surface
│   ├── wiki.ts               # Wiki/docs API — indexer, search, backlinks, graph
│   ├── user-index.ts         # LifeOS biography indexer (LIFEOS/USER tree)
│   ├── syslog.ts             # System log aggregation
│   ├── live.ts               # Change push to open pages (SSE, /api/live)
│   ├── campaigns-overview.worker.ts  # Campaign overview built off the main thread (Bun Worker)
├── Assistant/
│   └── module.ts             # Digital Assistant identity, heartbeat, scheduling (private — DA-specific)
├── VoiceServer/
│   └── voice.ts              # ElevenLabs TTS notifications
├── Observability/
│   ├── observability.ts      # Data APIs + Observatory dashboard + security APIs
│   ├── teams-routes.ts       # Team track routes (/api/teams)
│   ├── src/                  # Next.js 15.5 dashboard source
│   └── out/                  # Static export served by Pulse
├── checks/
│   ├── calendar.ts           # Calendar reminders -- Google Calendar API
│   ├── github.ts             # GitHub PR monitor -- REST API + dedup
│   ├── github-work.ts        # GitHub Issues work polling for LifeOS Workers (optional)
│   └── health.ts             # Website health -- HTTP HEAD checks
├── state/
│   ├── state.json            # Daemon state -- per-job lastRun, failures
│   ├── pulse.pid             # Current process ID
│   ├── email-seen.json       # Email dedup list
│   └── github-seen.json      # GitHub PR dedup list
└── logs/
    ├── pulse-stdout.log      # Structured JSON logs
    └── pulse-stderr.log      # Error output
```

---

## Menu Bar App

LifeOS Pulse includes a native macOS menu bar app that shows daemon status at a glance.

**Location:** `~/.claude/LIFEOS/PULSE/MenuBar/`
**Installed to:** `~/Applications/LifeOS Pulse.app`
**Launched by:** launchd (`com.lifeos.pulse-menubar`, KeepAlive — installed by `install.sh`), so it restarts on its own if killed

### What It Shows

- Status icon: green (running), yellow (stale tick >2min), red (jobs failing), gray (stopped)
- Uptime
- Each job: name, schedule (human readable), last run time, status
- Start/Stop/Restart controls (calls `manage.sh`)
- Voice mute row (`🔊 Voice: On` / `🔇 Voice: Muted`, ⇧⌘M) — toggles the `/voice/mute` kill switch; hidden when the voice server is unreachable
- Quick access to logs and PULSE.toml

### How It Determines Status

Polls `GET /api/menubar` every 5 seconds (served by `modules/menubar.ts`), and falls back to reading `state/state.json` directly when the Pulse API is unreachable. The daemon block checks:
- File modification time for freshness
- `pulse.pid` process existence
- `consecutiveFailures` for job health, counting only jobs enabled in `PULSE.toml`

Pulse writes the enabled job names into `state.json` (`enabledJobs`) at boot, because `state.jobs` keeps history for disabled jobs and a disabled job's leftover failure counter would otherwise read as failing forever. A state file without `enabledJobs` (from an older Pulse) counts every job. The offline `state.json` fallback in the Swift app still counts every job.

### Building and Installing

```bash
cd ~/.claude/LIFEOS/PULSE/MenuBar
bash install.sh    # Builds, deploys to ~/Applications, installs plist
```

To rebuild after changes:
```bash
bash build.sh      # Compiles PulseMenuBar.swift → LifeOS Pulse.app
```

---

## Hook Validation Server

Pulse includes an integrated HTTP hook validation server as the `hooks` module (`modules/hooks.ts`). Hook routes are served on the same port 31337 as all other Pulse HTTP endpoints.

### Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/hooks/skill-guard` | POST | Blocks false-positive skill invocations (e.g., `keybindings-help` triggered by position bias) |
| `/hooks/agent-guard` | POST | Not registered as a hook since 2026-10-01 (mods redesign F7). It warned foreground agents and injected a watchdog Monitor reminder for background ones. |
| `/healthz` | GET | Returns unified status: Pulse jobs + module health + dashboard asset check (alias `/api/pulse/health`) |

### Behavior

- **Fail-open:** If Pulse is unreachable, Claude Code treats hooks as non-blocking success. This is acceptable for skill-guard (minor annoyance) and agent-guard (warning only; unregistered since 2026-10-01). These Pulse HTTP routes are the ONLY implementation — the standalone `.hook.ts` files (`SkillGuard.hook.ts`, `AgentExecutionGuard.hook.ts`) were deleted.
- **Security hooks stay as command hooks:** any hook that gates an action runs in-process (no network), because an HTTP hook fails open when the connection fails. The per-call `Safety.hook.ts` that once did this was removed 2026-10-24; the git hooks and the subagent Seatbelt are the command-level controls now (`Security/README.md`).
- **Port:** 31337 (shared with all Pulse modules), bound to 127.0.0.1 only.
- **Remote reach over Tailscale (Pulse ISA F28):** Pulse never binds the tailnet itself. Publish it with `tailscale serve --bg --http=31337 http://127.0.0.1:31337` and open it as `http://<machine>.<tailnet>.ts.net:31337/`. HTTP serve proxies each request and adds who is calling: `Tailscale-User-Login` (cleared first, so a client cannot supply its own) and `X-Forwarded-For` set to the caller's tailnet IP (replaced, never appended). What Pulse enforces, in `callerRefusal` (`lib/host-guard.ts`) ahead of every route:
  - A request carrying `X-Forwarded-For` came through serve, and it reaches no route, read or write, unless all three of HerdrBridge's checks pass (`identityOk`, `deviceOk` and `hostOk`, kept in `lib/tailnet-identity.ts` and re-exported by the bridge): the Host is this machine's MagicDNS name (full or short) on port 31337, the login is the principal's, and the tailnet IP belongs to one of the principal's allowed devices (phones, tablets and Macs, never servers or tagged nodes). Anything else gets 403 before a handler runs. Every method is held, not just the writes, because a GET that starts work would otherwise pass.
  - A request without `X-Forwarded-For` came from a process on this Mac (a CLI, a hook, the menu-bar app, a Rex port forward to `localhost:<port>`) and keeps the old checks only: the anti-rebinding Host check and the cross-site-write guard.
  - Cloudflare tunnel requests (sentinel Host) are confined to the bearer-authenticated `/api/siri/` and `/api/voicellm/` paths before this gate, and skip it.
  - Under `LIFEOS_PULSE_BIND_ALL=1` LAN peers reach Pulse directly, so their headers prove nothing and the Host check is off. A non-loopback peer is admitted by its socket address only: one of the principal's allowed devices in the same access list (or this Mac's own tailnet address), while this Mac holds a tailnet address, with one of Pulse's own Host names. Every other LAN caller gets 403 on every route, pages and static files included, except the bearer-authenticated `POST /api/siri/turn` (`lanCallerRefusal` in `lib/host-guard.ts`). A plain LAN phone with no tailnet is therefore refused; reach Pulse over the tailnet instead. Loopback peers keep the serve identity gate above.

  Never publish Pulse with `--tcp`. TCP serve forwards raw bytes with no headers, so a tailnet caller arrives from loopback exactly like a local process, may send any Host, and gets every route, writes included; no check inside Pulse can tell the two apart. The cost of `--http`: serve answers only to the MagicDNS name, so a bare-IP URL (`http://100.x.y.z:31337/`) returns 404 and bookmarks must move to the name. Turn it off with `tailscale serve --http=31337 off`. A Tailscale ACL that limits port 31337 to your own devices is still worth adding as a second wall. On macOS the CLI is `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.


### Hook Configuration

The hooks are configured in `~/.claude/settings.json` as HTTP hooks pointing to `http://localhost:31337/hooks/*`.

---

## LifeOS Typography System

The shipped Pulse CSS names Butterick font families (practicaltypography.com) for every role below. They are the design system's defaults, and an install that licenses other faces swaps the family names in `globals.css`.

### Font Roles

| Role | Font Family | CSS Name | Usage |
|------|------------|----------|-------|
| **Body sans** | Concourse T3 | `concourse-t3` | All body text, paragraphs, UI labels |
| **Display headings** | Advocate C14 | `advocate-c14` | Nav labels, the header wordmark, h4-h6 headings |
| **Narrow headings** | Advocate N34 | `advocate-n34` | h1 page titles, h2 headings |
| **Tab/branding** | Advocate C41 | `advocate-c41` | Logo text, branding elements |
| **Caps labels** | Heliotrope Caps | `heliotrope-caps` | Uppercase section labels, h3 |
| **Serif text** | Heliotrope T3 | `heliotrope-t3` | Serif body text |
| **Serif accent** | Valkyrie Text | `valkyrie-text` | Identity cards, TELOS and Today prose |
| **Monospace** | Triplicate A Code | `triplicate-a-code` | Code blocks, data values, cron expressions |
| **Serif body** | Equity Text | `equity-text` | Blockquotes, editorial content |
| **Caps sans** | Concourse C3 | `concourse-c3` | Small caps, category labels |

### Heading Hierarchy (CSS)

```css
body     { font-family: 'concourse-t3', sans-serif; }
h1       { font-family: 'advocate-n34', 'concourse-t3', sans-serif; }
h2       { font-family: 'advocate-n34', sans-serif; }
h3       { font-family: 'heliotrope-caps', sans-serif; }
h4-h6    { font-family: 'advocate-c14', sans-serif; }
code     { font-family: 'triplicate-a-code', monospace; }
```

### Font Files

Font files live in `LIFEOS/PULSE/Observability/public/fonts/` and are loaded via `@font-face` in `globals.css`. The font files are not shipped: each install supplies its own licensed Butterick fonts here, and without them the CSS falls back to the generic families in the stacks above.

New Pulse surfaces use the role families above rather than adding their own web fonts or monospace faces, so every page reads as one system.

---
- **Inferred-vs-actual display rule** — anywhere Pulse (or another surface) shows a DA-inferred estimate that could be mistaken for a real user rating/measurement (e.g. book quality bands), it must render visually distinct from verified/actual values — muted styling plus an explicit 'inferred'/'estimated' label, never a bare number that reads as authoritative.

## Observability Module -- Observatory Dashboard & Security APIs

The observability module (`Observability/observability.ts`) serves the Observatory dashboard and exposes data + security management APIs on port 31337.

### Dashboard Serving

Pulse serves the Observatory dashboard from the directory named by `dashboard_dir` under `[observability]` in `PULSE.toml` (default `Observability/out`, relative to `LIFEOS/PULSE/`). `/healthz` reports the dashboard as missing when that directory has no `index.html`.

The `Observability/out` directory is produced by the Next.js static export (`bun run build` in `LIFEOS/PULSE/Observability`). Pulse serves these files as static assets. All static files are served with aggressive no-cache headers:

```
Cache-Control: no-cache, no-store, must-revalidate
```

This ensures the browser always picks up new builds without stale content.

### Deployment Procedure

After building the Observatory dashboard, Pulse must be restarted to pick up new files:

```bash
cd ~/.claude/LIFEOS/PULSE/Observability && bun run build
launchctl stop com.lifeos.pulse && launchctl start com.lifeos.pulse
```

**Do NOT use `kill -9` to restart Pulse.** Because launchd has `KeepAlive = true`, a killed process respawns immediately with potentially stale code. The `launchctl stop/start` sequence ensures a clean shutdown, state persistence, and fresh module initialization.

### Data APIs

The observability module serves all dashboard data. Full API reference with all ~40 endpoints is in `LIFEOS/DOCUMENTATION/Observability/ObservabilitySystem.md` under "API Reference." Key categories:

| Category | Endpoints | Purpose |
|----------|-----------|---------|
| Core Observability | `/api/observability/*`, `/api/events/recent` | Session state, events, voice logs, tool failures |
| Algorithm & Sessions | `/api/algorithm`, `/api/algorithm/stream` (SSE), `/api/agents` | Work sessions, subagents, learning signals. `/api/novelty` handler retained UI-less (surface archived as future work 2026-07-08) |
| Life Dashboard | `/api/life/home`, `/api/life/health`, `/api/life/finances`, `/api/life/finances/recurring` (MRR and ARR by category from `recurring.json`, the Finances Recurring tab), `/api/life/business`, `/api/life/work`, `/api/life/goals` | Narrative + domain data powering the `/life` biography dashboard |
| LifeOS Index | `/api/user-index[?filter=stats\|publish\|stale\|gaps]` | Typed JSON of USER/ tree produced by `modules/user-index.ts` — spec: `LIFEOS/DOCUMENTATION/LifeOs/LifeOsSchema.md` |
| Security | `/api/security`, `/api/security/attack-surface` | Three-layer security model, deny list, deployed-estate scan (the hardcoded hooks list and `/api/security/hooks-detail` were removed 2026-10-29, Pulse ISA ISC-58) (the `/patterns` + `/rules` POST endpoints are retired — HTTP 410) |
| Wiki | `/api/wiki`, `/api/wiki/search`, `/api/wiki/graph` | System docs, full-text search, knowledge graph (wikilink-based; CLI `KnowledgeGraph.ts` provides richer graph with tags + related fields) |
| DA | `/assistant/*` | Identity, tasks, diary, opinions, personality |
| Voice | `/notify`, `/voice` | ElevenLabs TTS notifications |
| Config | `/api/config/modules`, `/api/config/timezone` | The resolved `[modules]` map from PULSE.toml, and the principal's current zone (a fresh location fix, else config) that every dashboard clock reads through `src/lib/principal-tz-sync.tsx`, rechecked every 10 minutes |
| Obfuscation | `GET /api/obfuscate`, `POST /api/obfuscate` (`{ action: "toggle" \| "on" \| "off" \| "auto" }`, default toggle) | The shared stream-safe switch from `LIFEOS/TOOLS/Obfuscate.ts`: on while OBS is running or after `ob`. It turns on Observer mode (next row); tabs learn of a flip from the `observer` event on `/api/live`, their poll of the GET, or coming back into view, and the Observer button posts to it; the statusline reads the same state to name accounts by nickname instead of email |
| Observer mode | Every `/api` GET while the switch is on, or whenever the Host is `observer.localhost` (any port) | Observer mode works on the data, not the pixels (Pulse ISA F73). The daemon projects each JSON `/api` GET answer through its route's policy in the one table `lib/observer-policy.ts` before it leaves (`lib/observer-project.ts`): `open` is served as is, `withhold` withholds the whole answer, `parts` withholds named composite parts (the same part keys `samples/registry.ts` samples by), and `fields` serves only the listed field paths. A route missing from the table is withheld whole, so a new route fails closed. A projected answer carries the header `X-Pulse-Observer: projected` and `observer: { projected: true, withheld }` naming what it withheld; a non-JSON answer on a route that is not open is refused with 423, and so is every write but a short allowlist. The dashboard's `apiFetch` fills each withheld answer, part or field from that route's shipped sample under an "Example data" mark, or draws an opaque placeholder where no sample exists, so every page keeps its real layout and its real system data while no private value reaches the browser. A flip covers the open page and reloads it with an empty cache. |
| Debug profile | `GET /api/debug/profile?seconds=N` | Which functions kept Pulse's main thread busy over N seconds (1 to 120, default 20), from `lib/profile.ts`. Loopback only and never through the tailnet proxy, because it names source files. The first 180 s after boot are profiled once into `logs/pulse-profile.json`, and `lib/block-watch.ts` logs any timer callback over 200 ms and any event-loop stall over 300 ms, naming the line that set the timer and the request that began just before |
| Hook Validation | `/hooks/skill-guard` | PreToolUse HTTP hook for Skill validation (the agent-guard route is kept but unregistered since 2026-10-01) |
| Synapse | `/api/synapse` | Input routing composite: stats from your own amber-ledger worker (the Synapse capture ledger each install deploys on its own Cloudflare account, found by name in your Workflows config), KNOWLEDGE save counts, X-bookmark counts (KV + local), per-path sheet sends — served by `modules/synapse.ts`, 60s cache |
| Ledger | `/api/ledger` | Change-tracking read surface: current versions (umbrella + Algorithm + system prompt), SYSTEMUPDATES registry rollups + latest entries, estate deploy events (`deploys.jsonl`), integrity stamp, version drift — served by `modules/ledger.ts`, 60s cache, all probes fail-soft. Page `/ledger` (systemNav, 2026-07-19). Canonical doc: `LIFEOS/DOCUMENTATION/Ledger/LedgerSystem.md` |
| Gear | `/api/assets` | Inventory surface over `USER/GEAR.md` (structured `gear.sections`: categories → subgroups → items, prose notes, TODO stubs) + named topology-snapshot devices — served by `modules/assets.ts`, parsed per request, zero data in code. Page `/gear` (tier1 GEAR tab, 2026-07-16; `/assets` redirects) |
| Algorithm | `/api/algorithm-tab[/file\|/doctrine\|/summary/regenerate]` | Thinking-chain surface: doctrine (versioned edits), rules files (view/edit + commit), live criteria/teeth counts, AI workflow summary — served by `modules/algorithm-tab.ts`. Distinct from `/api/algorithm` (observability work sessions). |
| Campaigns | `/api/campaigns` | Private: the public package ships neither the module nor this route, so a public install reads `campaigns: false` and `/campaigns` answers its not-in-this-install page. Page `/campaigns` (componentNav, 2026-11-07). |

### Adding a Dashboard Page (Tab) — the convention

Every Pulse page is two halves: a **data module** in the Bun server and a **static page** in the Next.js export. The pattern (2026-07-09, `/synapse` is the reference implementation):

1. **Data module** — `PULSE/modules/<name>.ts` exporting `start()`, `handleRequest(req, pathname): Promise<Response|null>`, `health()`. The module owns ALL data access: file reads, worker fetches, cloud API calls. Secrets (bearer tokens, CF tokens) live only here — never in the page. Fail-soft per probe (independent try/catch, `errors` map in the payload), cache hot responses (~60s). SYSTEM-tree rule: no principal-identifying hostnames/IDs in the module — resolve instance values at runtime from USER-zone configs (`SystemFileGuard` enforces this at write time).
2. **Wire into `pulse.ts`** — module variable + `loadModules()` import/start + a route block `if (xModule && pathname.startsWith("/api/x"))` BEFORE the observability `/api/*` catch-all (mirror the books/synapse blocks).
3. **Page** — `Observability/src/app/<name>/page.tsx`, a `"use client"` component that reads `/api/<name>` through `useApi` from `src/lib/api.ts` (the dashboard's one data-access layer, a TanStack Query hook: pages that read the same path share one request, a revisited tab paints from cache, and polling pauses while the browser tab is hidden; writes use `useApiMutation`, and no page calls raw `fetch`) and holds ZERO data. Clocks come from `src/lib/time.ts`, which formats in the principal's current zone. House style (unified design system, 2026-07-11): build the page from the chrome kit in `src/components/ui/chrome.tsx` — `<PageShell>` + `<PageHeader>` (Advocate title + subtitle), `Panel`/`PanelHeader` for cards, `StatTile` for numbers, `TabBar`/`Pill` for switchers and chips. Colors come ONLY from the global tokens in `globals.css` (`--ground/--surface-1..3/--line-1..3/--ink-1..3/--accent-blue/--ok/--warn/--err` + the six dimension vars; Tailwind utilities `bg-surface-2`, `border-line-2`, `text-ink-2`, `text-dim-health`, …). No page defines its own palette; no slate/zinc/hex chrome. Token opacity modifiers (`bg-surface-2/50`) don't work — use solid classes or rgba().
4. **Nav** — add to `src/lib/palette/nav-manifest.ts` (single source of truth for AppHeader AND the ⌘K palette): put the page in one of the six `navGroups` (life, work, knowledge, security, system, ai) with an icon and a plain-line `description`, and use `pinnedNav` for the always-pinned meta tab (currently AGENTS, pinned in the header's right cluster on every page). Set the entry's `module` to its `PULSE.toml` `[modules]` key so a disabled module's tab leaves the nav and the palette.
5. **Freshness** — register the tab's data sources in `modules/tab-freshness.ts` REGISTRY so the freshness pill resolves.
6. **Deploy** — `bun run build` in Observability, then restart Pulse (Deployment Procedure above) to load the new module.

Note: static catalogs baked into a page or module (e.g. Synapse's 11-input list mirroring `SynapseSystem.md` §Inputs) are manually synced — when the source doc gains an entry, the page needs the matching edit.

### Realtime Phase Tracking (2026-05-24; push trigger 2026-06-10)

`/api/algorithm/stream` is the SSE channel that drives instant updates in the Agents → Work tab (the 2026-07-14 redesign: tracked runs render as Climbs — criteria closed over time from `work-events.jsonl` — with lifecycle derived from run data; the mode tabs Iterate/Optimize/Loop/Native are gone).

- **Mechanism (2026-06-10):** push-first — `fs.watch` on the STATE *directory* (filename-filtered to `work.json` / `work-events.jsonl`; dir-level because rename-replacement orphans file watchers) triggers the broadcast the moment a registry write lands. The original shared 100ms mtime poll is retained as a fallback for FSEvents coalescing/drops. On trigger → broadcast `event: algorithm` + `data: <full /api/algorithm payload>` to every connected `EventSource`. Initial snapshot delivered synchronously on connect. Payload shape unchanged from the 2026-05-24 design.
- **State source (2026-06-10):** `work.json` is now a DERIVED snapshot folded from the append-only event log `MEMORY/STATE/work-events.jsonl` (see `hooks/lib/work-events.ts`); writers append field-level diff events through `isa-utils.writeRegistry` and fold under a lock. Hand-edits to work.json are erased by the next fold.
- **Subscriber model:** independent try/catch per writer; slow consumers don't block the rest. Disconnect removes the subscriber and stops the poller when zero remain.
- **Keepalive:** `: keepalive\n\n` comment every 25s per subscriber so corporate proxies / macOS loopback don't drop idle connections.
- **Disable:** `LIFEOS_NO_SSE=1` env var → 503 on the endpoint, dashboard falls back to legacy 2s polling identically to pre-change behavior.
- **Dashboard contract:** `useAlgorithmState` hook tries SSE on mount; on three consecutive `onerror` events drops the EventSource and reverts polling to 2s. While SSE is connected, polling drops to 30s (safety net).
- **Atomic emitter:** `ISASync.hook.ts` writes the current session's phase into `work.json` when the ISA frontmatter `phase:` field changes. (The `AlgoPhase.ts` phase CLI was retired 2026-07-14 in the agents-dashboard deep strip; until 2026-07-11 a `TheRouter.hook.ts` pre-emit via `markAlgorithmStarting` closed the wrong-phase window at session start — both are gone, so the first `ISASync` write sets the phase.)

---

## DA Module -- Digital Assistant Subsystem

The DA module formalizes how Pulse instantiates, manages, and evolves a Digital Assistant. It replaces manual DA_IDENTITY.md editing with a structured schema, adds proactive heartbeat evaluation, natural-language scheduled tasks, and identity growth over time.

### Architecture

The DA module adds four capabilities to Pulse:

1. **Identity Registry** -- Structured YAML identity per DA with personality traits, voice config, writing style, autonomy rules
2. **Heartbeat** -- Proactive "should I do something?" evaluation every 30 minutes (2-layer: free context + Sonnet evaluation)
3. **Scheduled Tasks** -- JSONL-based task store with natural language creation, persistent across restarts
4. **Growth Engine** -- Daily diary, weekly opinion formation, bounded identity evolution

### Configuration

```toml
[da]
enabled = true
primary = "your-da"
heartbeat_schedule = "*/30 * * * *"
heartbeat_model = "sonnet"
heartbeat_cost_ceiling = 0.01
diary_schedule = "0 23 * * *"
growth_schedule = "0 4 * * 0"
```

### File Structure

```
LIFEOS/USER/DA/
  _registry.yaml                # Which DAs exist, which is primary
  _presets.yaml                 # Personality presets for interview
  your-da/
    DA_IDENTITY.md              # Single identity file: YAML frontmatter (schema) + markdown body (prose)
    growth.jsonl                # Append-only growth events
    opinions.yaml               # Confidence-weighted beliefs
    diary.jsonl                 # Daily interaction summaries
  worker-da/
    DA_IDENTITY.md
    growth.jsonl
    opinions.yaml
    diary.jsonl
```

### Identity Schema

The DA_IDENTITY.md frontmatter schema covers: core identity (name, role, color), voice config, 12 personality traits (0-100), writing style, relationship context, autonomy rules (can_initiate vs must_ask), companion, and growth anchors. The markdown body below the frontmatter holds the human-readable narrative — personality, writing style, relationship dynamics, backstory.

### Heartbeat

Two-layer architecture:
- **Layer 1 ($0):** Deterministic context gathering -- calendar, email, active work, pending tasks, recent ratings
- **Layer 2:** Single Sonnet evaluation -- should I notify, remind, create a task, or stay silent?

Most evaluations return NO_ACTION. Cost: 48 Sonnet calls a day at the vendor’s current price.

### Scheduled Tasks

Tasks are stored in `LIFEOS/PULSE/Assistant/state/scheduled-tasks.jsonl`. Types:
- **once** -- fires at a specific time, then completes
- **recurring** -- fires on cron schedule until cancelled or expired

Actions: notify (voice), prompt (LLM call), script (shell command).

Natural language routing:
- "remind me at 9am" --> Pulse local task (free)
- "every Monday research security news" --> CC trigger (cloud)

### Growth System

Three mechanisms:
1. **Diary** (daily 11PM) -- Summarizes sessions, topics, mood, notable moments
2. **Opinions** (weekly Sunday 4AM) -- Forms confidence-weighted beliefs about the principal
3. **Identity drift** (monthly) -- Personality traits evolve within bounded ranges (max 5 points/month)

### DA Interview

New LifeOS installations create DA identity via guided CLI interview:
```bash
bun LIFEOS/TOOLS/DAInterview.ts                    # Quick (under 2 min)
bun LIFEOS/TOOLS/DAInterview.ts --depth standard   # + personality refinement
bun LIFEOS/TOOLS/DAInterview.ts --depth deep       # + companion, beliefs
```

### Multi-DA Support

Registry tracks primary + worker DAs. Primary owns interactive channels (terminal, voice). Workers run background tasks only. Each DA has independent identity, growth, and opinions.

### HTTP API

| Route | Method | Description |
|-------|--------|-------------|
| `/assistant/health` | GET | Assistant subsystem health |
| `/assistant/identity` | GET | Current identity summary |
| `/assistant/tasks` | GET | Unified task view (DA + Pulse cron + CC triggers) |
| `/assistant/tasks` | POST | Create DA scheduled task |
| `/assistant/tasks/:id` | DELETE | Cancel DA task |
| `/assistant/diary` | GET | Recent diary entries |
| `/assistant/opinions` | GET | Current opinions |
| `/assistant/personality` | GET | Personality traits |
| `/assistant/personality/traits` | PATCH | Adjust personality traits |
| `/assistant/avatar` | GET | The DA avatar image |
| `/assistant/cron` | GET / POST | List or create jobs in `PULSE.user.toml`. Creation is subject to the host and cross-site write guards |
| `/assistant/cron/:name` | PATCH / DELETE | Edit or remove one of those jobs |

### Tools

| Tool | Usage | Purpose |
|------|-------|---------|
| `DAInterview.ts` | `bun LIFEOS/TOOLS/DAInterview.ts` | Create/update DA identity |
| `DASchedule.ts` | `bun LIFEOS/TOOLS/DASchedule.ts list` | Manage scheduled tasks |
| `DAGrowth.ts` | `bun LIFEOS/TOOLS/DAGrowth.ts summary` | View growth data |

### Competitive Context

This subsystem provides all features of OpenClaw's SOUL.md identity system plus: structured schema (vs flat markdown), guided interview (vs manual editing), proactive heartbeat (matched), scheduled tasks (matched), opinion formation (novel), bounded identity growth (novel), and multi-DA support (novel). At 30-50x lower cost than OpenClaw's GPT-4 heartbeat.

---

## Examples

### One tick of the loop

Pulse never sleeps for long. Follow the calendar job through a single tick:

1. **Is it due?** The job's cron is `*/10 * * * *`; if the current minute isn't a multiple of ten, it's skipped and Pulse moves on.
2. **Is the breaker open?** If this job has failed three times running and the 6-hour cooldown hasn't elapsed, it's skipped too.
3. **Run it.** The check queries the calendar for the next 30 minutes.
4. **Sentinel or signal?** An empty window prints `NO_EVENTS` — a sentinel — so Pulse logs "nothing to report" and dispatches nothing. A meeting 12 minutes out prints real text.
5. **Dispatch.** The text routes to `voice`. With `PULSE_CRON_VOICE=1` set, the principal hears "Standup in 12 minutes." Without it, the default, the line goes to the log and nothing speaks.

Most ticks of most jobs end at step 4. The sentinel pattern is what keeps an always-on daemon from becoming an always-talking one.

### A failing job backs off on its own

Say a health check's target starts timing out. First failure, second, third — on the third the circuit breaker trips, and Pulse logs `Skipping health-check: 3 consecutive failures` on each tick instead of hammering a dead endpoint. It isn't stuck forever: six hours later Pulse allows one retry. If the site is back, the counter resets to zero; if not, it re-latches for the next window. Fix-and-restart short-circuits the wait.

### One tick, decided

```mermaid
flowchart TD
    A[Heartbeat tick] --> B{Cron matches now?}
    B -->|no| Z[Skip]
    B -->|yes| C{Breaker tripped?}
    C -->|yes, in cooldown| Z
    C -->|no / cooldown elapsed| D[Execute job]
    D --> E{Output is a sentinel?}
    E -->|yes| F[Log 'nothing to report']
    E -->|no| G[Dispatch to voice / ntfy / email]
    D --> H{Job failed?}
    H -->|yes| I[Increment failure counter]
    H -->|no| J[Reset counter, persist state]
    I --> J
```

The loop's whole job is to decide, cheaply and often, whether there's anything worth saying — and to go quiet when there isn't.

---

## First-Boot Samples

A fresh install has none of the user's data, so every page draws invented sample data instead of an empty state. Each sampled card carries a small Sample mark, and each page has one action that starts the step making the data the reader's own: an import, the interview, or connecting a source (Pulse ISA F67).

- **How it works.** A route that has no data answers `configured: false`, or files the parts it lacks under `unavailable`. The dashboard's `apiFetch` (`Observability/src/lib/api.ts`) then lays in the invented body from `samples/bodies/<source>.ts`. `samples/registry.ts` maps each source to its routes, its parts and its setup step. Pages draw marks with `SampleMark` and `SampleChip`, and use the helpers `own()`, `notSetUp()`, `sampleOf()` and `partSample()` in `Observability/src/lib/samples.ts`.
- **Per source, never all at once.** The moment a source holds the reader's own data, that source's sample goes and the others stay. A sample is never counted as real data by a count, rollup, Vigil event or Today card.
- **Calm.** A container marked `data-sampled` (spread `sampledScope(sample)`) gets calm tones in place of alarm colours, so sample data never looks like a fault.
- **Real install data stays real.** Pages that read this machine or what ships with the install (/watcher's live readings, the /workflows list, /skills, /hooks) show it unmarked. Only the parts with no data until something runs are sampled, such as run history and check results.
- **Every data surface ships a sanitized template.** Whatever reads user data needs a sample body that is invented and carries none of the principal's own content. The release boot's fresh leg reports how many routes are sampled.

## Related Documentation

- **Notification System:** `Notifications/NotificationSystem.md` -- voice, push, Discord channels that Pulse dispatches to
- **Cortex (memory system):** `Memory/MemorySystem.md` -- memory consolidation job runs via Pulse
- **Hook System:** `Hooks/HookSystem.md` -- hooks are event-driven; Pulse is time-driven
