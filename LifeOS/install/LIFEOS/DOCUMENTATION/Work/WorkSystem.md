---
last_updated: 2026-10-20T00:00:00Z
last_updated_by: <da-name>
convention: lifeos-freshness-v1
version: 1.0.4.4
---

# Work System

> The Work System is the hill-climb's ledger (`LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md`). Every captured unit of work is a step taken toward ideal state. The board holds forward work only: an active goal with no open issue is a declared ideal state with no next move, and that gap is shown in the work digest and on Pulse instead of being queued as an issue.

> The Work System turns meaningful Algorithm sessions and NATIVE work that touched files into a labeled GitHub issue in one configured private repo; a finished session arrives as a closed record. The repo is the system of record. The Pulse Work tab, the auto-regenerated TASKLIST.md, and the agent claim flow are all readers.

## Why this exists

Work captures meaningful sessions, labels the issues against the configured repository, and regenerates the work view from those issues. A periodic sweep catches work the event-driven hooks miss.

## Architecture

```mermaid
flowchart LR
  subgraph capture[Capture surfaces]
    C[Periodic sweep<br/>WorkSweep.ts + launchd or systemd, 60min]
  end

  subgraph sor[System of record]
    GH[(GitHub Issues<br/>configured WORK.REPO)]
  end

  subgraph readers[Readers / renderers]
    P[Pulse Work tab<br/>PULSE/modules/work.ts]
    T[TASKLIST.md<br/>auto-regen on every sweep]
    A2[Agent claim flow<br/>gh issue edit + Status:in-progress]
  end

  C --> GH

  GH --> P
  GH --> T
  GH --> A2

  subgraph config[Single config — written by setup, not shipped]
    Y[USER/WORK/labels.yml<br/>USER/WORK/config.yaml<br/>USER/WORK/work_repo.json]
  end

  Y -.feeds.-> C
  Y -.feeds.-> P
  Y -.feeds.-> T
```

Every surface reads `WORK.REPO`, the kanban columns, and the project→property map from a single `USER/WORK/` config tree via `hooks/lib/work-config.ts`. Zero principal-specific identifiers live in SYSTEM code — point a different `work_repo.json` at a different private repo and the entire system pivots.

## Capture surfaces (in priority order)

### 2. Periodic sweep — `LIFEOS/TOOLS/WorkSweep.ts` + launchd or systemd, 60min

Runs every 60 minutes via `~/Library/LaunchAgents/com.lifeos.worksweep.plist` on macOS, or the `com.lifeos.worksweep` systemd `--user` timer on Linux (both installed via `bun ~/.claude/LIFEOS/TOOLS/InstallWorkSweep.ts`). Each run does three jobs, and the `[Goal]`, `[Project-Check]` and `[BLE]` issue generators are retired (ratified 2026-08-15):

| Sub-sweep | Trigger | Output |
|-----------|---------|--------|
| **Session catch-up** | ISA modified in last 24h, no `github_issue:` writeback, no existing repo issue matching slug, meets meaningful-work threshold | `[Sweep]` or `[Native]` issue with `auto-sweep`/`auto-native` source label; a completed session is closed on creation as a record with zero board weight |
| **Stale flagging** | Open issue with `Status:in-progress` not touched in 7d | Adds `stale` label |
| **Work digest** | Every apply run (skipped on `--dry-run`) | Writes `MEMORY/STATE/work-digest.md` and its structured twin `work-attention.json`: top priorities, overdue reminders, P1 issues idle 7d+, and an Attention panel (goals with no open work, the TELOS links focus line once links are written, projects with no commit in 14d, BLE subtraction cadence). The Pulse Work tab and session start read them |
| **Retired generators** | `[Goal]`, `[Project-Check]`, `[BLE]` issues | Gone since 2026-08-15: recurring state renders in the digest and Pulse, never as work items |

Sweep is cheap (no LLM, just `gh` + ripgrep + filesystem reads), finishes in seconds, exits non-zero when a run fails (1 for a failed gh write or a fatal error, 2 for a failed issue lookup) and logs one JSON line to `MEMORY/OBSERVABILITY/worksweep.jsonl`. After the session sweep, the stale pass and the digest it runs the TASKLIST regenerator named by the top-level `tasklist_regenerator` key in `USER/WORK/config.yaml` (a path relative to `~/.claude`, or absolute) with `--commit-push`, so TASKLIST.md stays fresh. With the key absent or the file missing, the step is skipped silently and TASKLIST.md is not regenerated.

Safety:
- `--max-create N` (default 50) caps issue creation per run — avoids a runaway flood on first install
- `--dry-run` shows what would happen without applying
- Empty scaffolds (no progress, no phase advance) skipped via the meaningful-work threshold
- Sessions older than the `--since` window (default 24h) skipped — no retroactive flood unless explicitly widened

### 3. Manual via skill / gh CLI

Direct `gh` invocations. No automation — principal or agent operates directly. Reminders and anything scheduled are Workflow definitions, not issues (Workflows skill, Reminder route).

## Label taxonomy

The canonical label list lives at `USER/WORK/labels.yml` and gets pushed to the configured repo with `gh label create` (Setup step 3). Additive — never deletes existing labels.

| Family | Members | Purpose |
|--------|---------|---------|
| `Type:` | feature, problem, reminder, research, queue, decision, metric-alert, project | What kind of work |
| `Status:` | queued, needs-triage, ready, in-progress, in-review, blocked, needs-human, done | Where it stands |
| `Priority:` | P0, P1, P2, P3 | How urgent |
| `Property:` | Installation-defined, for example docs, operations, or research | Which work area owns it |
| `Agent:` | one per principal-named agent in the user's fleet (the principal edits `labels.yml` to add their own names) | Who owns it |
| Flags | `lifeos-sync` (renamed from `pai-sync` on 2026-10-15; Pulse still reads the old name on older issues), `auto-native`, `auto-sweep`, `<da-name>-can-take` (the DA's name prefixes the live label), `stale` | Orthogonal source / queue markers |

Legacy bare labels (`feature`, `P2-medium`, `internal`, `in-progress`, etc.) coexist — the Pulse module aliases them to the canonical Status values via `LEGACY_STATUS_ALIASES` so old and new issues render in the same columns.

## Issue title prefixes

The prefix is the first signal of where the issue came from.

| Prefix | Source | When |
|--------|--------|------|
| `[LifeOS]` | SessionEnd hook | ALGORITHM session at phase ≥ execute |
| `[Native]` | SessionEnd hook (extension) OR sweep | NATIVE session with file artifacts |
| `[Sweep]` | Periodic sweep | Untracked Algorithm session caught up |
| `[Project-Check]` | Retired 2026-08-15 | Stale projects now render in the work digest |
| `[Goal]` | Retired 2026-08-15 | Goals without open work now render in the work digest |

## Renderers

### Pulse Work tab — `LIFEOS/PULSE/modules/work.ts`

Polls `gh issue list --json ...` every `WORK.POLL_INTERVAL_SECONDS` (default 60), groups issues into the configured `WORK.KANBAN_COLUMNS` lanes via `Status:*` labels (with legacy aliases), serves at:

- `GET /api/work` — full payload (config, columns, items, and the sweep's attention panel from `work-attention.json`)
- `GET /api/work/columns` — just the column grouping
- `GET /api/work/status` — module health
- `POST /api/work/refresh` — force immediate poll

One writer: Pulse changes cards only through the Work tool (`LIFEOS/WORK/Work.ts`), never by calling the GitHub API itself. Each card carries a source badge (`lifeos-sync` / `auto-native` / `auto-sweep` / `reminder` / `bookmark` / `manual`) so the principal can see at a glance how the issue arrived.

### TASKLIST.md — regenerated by the configured `tasklist_regenerator`

A public install has no regenerator until it sets one. The regenerator pulls every issue, groups into the standard sections (Active / Queued / Triaged / Projects / Reminders / Blocked / Recently Completed), writes the file, optionally commits and pushes. Idempotent — empty diff = no commit. WorkSweep calls it with `--commit-push` only when `tasklist_regenerator` is set in `USER/WORK/config.yaml`, so the live repo reflects truth on installs that configure it.

### Agent claim flow

Documented in the repo README. Today entirely manual:

```bash
gh issue edit <num> --repo "$REPO" --add-label "Agent:<agent-name>,Status:in-progress" --remove-label "Status:ready,Status:queued"
# ...work...
gh issue close <num> --repo "$REPO" --comment "Resolved: <evidence>"
```

A `<da-name>-can-take` label serves as the queue marker for "the DA should pick this up next." The dispatcher described in § Dispatch scans for this label and starts a worker session per card; claiming by hand with `gh` still works for anything it does not take.

## Dispatch

The board is also where work is handed out. The system of record stays the same GitHub Issues repo; the dispatcher adds no store of its own.

### Flow

1. A task enters as a card: from a text ("put this on the board: ..."), from the board, or from the Work tool. It lands in `Status:needs-triage`.
2. The decomposer splits a card the Work tool created into 2 to 8 child cards, each linked as a GitHub sub-issue with a one-line done condition. Order between children is a `Depends: #<n>` line in the child body. The parent's body is never changed, and the parent shows "N/M done" from its sub-issues. Decomposition goes one level deep.
3. Children with no open dependency move from `Status:queued` to `Status:ready`.
4. The principal gives cards to the DA by adding the dispatch label. Each tick of the `work-dispatch` Workflow takes `Status:ready` cards that carry it, moves one to `Status:in-progress`, and starts a worker session with a narrow tool contract, in its own worktree or scratch directory.
5. The worker moves its card only through the Work tool: heartbeat while running, comment, ask for review, block with a typed reason, or complete with an evidence link.
6. The principal is texted, through Vigil and Relay, only when a card enters `Status:needs-human` or a parent finishes. The text goes to the thread that created the card, or to the principal's own thread, never to a group.

Cards without the label, business issues and sweep-created issues are never dispatched and never decomposed.

### The dispatch label

The label is `<da-name>-can-take`. The DA name comes from the identity loader, never from a literal in code, so each install gets its own label. Only people on the approved list in `dispatch.json` count as handing a card over.

### The Work tool

`bun LIFEOS/WORK/Work.ts <command>` is the one writer for every agent and person.

| Command | What it does |
|---|---|
| `create --title T [--body B] [--label L]` | Opens a card in Triage and prints its number |
| `move <n> <status>` | Swaps the card's `Status:*` label so it carries exactly one |
| `block <n> --kind K --reason R` | Sets `Status:blocked` (or `Status:needs-human` for kind `needs-human`), adds `Blocked:<kind>`, comments the reason. Kinds: `needs-human`, `dependency`, `capability`, `transient` |
| `comment <n> --body B` | Adds a comment carrying the agent-comment header |
| `link <parent> <child>` | Adds the child as a sub-issue of the parent |
| `complete <n> --summary S [--evidence E]` | Comments the summary, sets `Status:done`, closes the card; refused without an evidence link |
| `label`, `edit` | Label and body changes, subject to the worker refusals below |
| `show <n>`, `list [--all]`, `doctor` | Read a card, read the board, check setup |

Every write appends one row to the `work-board` Replay stream (owner `LIFEOS/WORK`) with the card number, the move, the actor, the session id and the origin (worker or human). A card's run history in the Pulse drawer is computed from those rows; there is no second log.

### `dispatch.json`

`USER/WORK/dispatch.json` holds the install's settings; `LIFEOS/WORK/dispatch.example.json` shows the shape. With the file absent, dispatch is off and the board still renders.

| Field | Meaning |
|---|---|
| `approvedLabelers` | Logins whose label events and body edits count as the principal's |
| `maxWorkers` | Most workers running at once |
| `maxAttempts` | Consecutive failures before a card is blocked with kind `capability` |
| `staleAfterMinutes` | Minutes without a heartbeat before a run counts as stale |
| `maxRunsPerCard`, `maxRunsPerDay` | Run caps per card and per day |
| `deadManMinutes` | Minutes the dispatcher may go without a tick while cards wait in Ready |
| `decompositionDepth` | Decomposition depth, one |

### The `work-dispatch` Workflow

The dispatcher is a scheduled Workflow definition (`LIFEOS/USER/WORKFLOWS/work-dispatch.workflow.yaml`); nothing dispatches outside it. A file lock means two ticks running together start at most one worker per card.

### Safety rules

- **Label actor check.** A card is dispatched only when the actor of the label event is on `approvedLabelers`. A label applied by a worker-origin Work tool row on Replay never counts.
- **Body-edit check.** The card body becomes the agent's instructions, so a card whose body an unapproved actor edited after labeling is not dispatched; it moves to `Status:needs-human` with a comment saying why. An edit stamped in the same second as the label counts as after it.
- **Children are checked on their own.** A child takes its parent's dispatch label only when it is a real sub-issue of that parent and its own text is wholly the work of approved accounts: opened by one, and every edit and rename by one. Otherwise it moves to `Status:needs-human` for a person to label.
- **Worker origin refusals.** Called from a worker session, the Work tool refuses to add the dispatch label and refuses to edit the body of a labelled card.
- **Untrusted text is data.** The worker's context marks comments by unapproved accounts, comments anyone else edited, earlier agent comments, linked pages and forwarded text as data apart from the card's instructions.
- **Narrow tool contract.** A worker writes only inside the repo or directory its card names and has no deploy, push or send to anyone but the principal. Nothing it writes can run: it reaches the Work tool through one fixed command that leaves its folder first, and its few git commands are exact forms with hooks off. A step that would need the principal's yes (deploy, delete, money, publish, outbound to others) moves the card to `Status:needs-human` instead of running.
- **Caps.** `maxWorkers`, `maxAttempts`, `maxRunsPerCard`, `maxRunsPerDay` and decomposition depth hold; reaching one emits one Vigil event. A capability-blocked card is not dispatched again until a person moves it.
- **Stale runs.** A run with no heartbeat for `staleAfterMinutes` whose process is gone returns its card to `Status:ready`; one whose process still lives is blocked with kind `transient`. A card whose previous worker is alive is never dispatched again. Each stale run is a Replay row.
- **Dead-man.** If the dispatcher completes no tick for `deadManMinutes` while cards wait in Ready, one Vigil event alerts the principal.
- **No capture loop.** Sessions the dispatcher starts produce no session-capture issue from the SessionEnd hook or WorkSweep.

## Start from Pulse

A Start button on an item in Pulse opens an interactive LifeOS session on that item, as a new tab in this machine's Rex group, without taking focus (Work ISA F8). It covers open Achilles entries (/achilles), Upgrades records in the Review queue (/review) and complaint rows on /errata. The click is the principal's ask for that one item (PREFERENCES § Trusted channels), and every must-ask step inside the session still asks.

- The click sends only the item's kind and id. The item's text never reaches the prompt or a shell; the session reads the item itself, as data.
- One live session per item: a second Start on an item whose tab is still open returns that session.
- Each start appends one line to `MEMORY/STATE/work-start/launches.jsonl` and writes one Replay event; neither carries item text.
- Pulse shows each started item's state (starting, working, needs you, done, error, closed), read from the session's own Rex status file, with Open in Rex.
- Pulse's `POST /api/work/start` refuses any request that is not a same-origin JSON request from a Pulse page, on top of Pulse's caller check.

| Command | What it does |
|---|---|
| `bun LIFEOS/WORK/Start.ts start <achilles|upgrade|ask|erratum|request> <id> [--dry-run]` | Opens the session (or shows what it would run) |
| `bun LIFEOS/WORK/Start.ts request <id>` | Prints a filed request: its ask, then what the app supplied, fenced as data |
| `bun LIFEOS/WORK/Start.ts list [--json]` | Recent starts with live state |
| `bun LIFEOS/WORK/Start.ts focus <launch-id>` | Brings that tab to the front in Rex |

### Requests from the principal's own apps

A fifth kind, `request`, starts a session on a job the principal sent from one of their own apps (Work ISA F10). The app never reaches this machine: it files the job in its own queue, and local intake code on a schedule pulls the queue, files a request with `fileRequest` and starts it.

- A request is a file under `MEMORY/STATE/work-start/requests/`. Its id follows from its source and the source's own job id, so a job delivered twice is the same request and the same session.
- The ask line is written by the local intake code. Whatever the app supplied sits under `data`, and `Start.ts request <id>` shows it to the session inside a nonce-fenced untrusted-data block, so an app can choose the subject of a job and never its wording.
- The first prompt names the request id alone, like every other kind.
- Each intake sets its own caps and age limit, and pausing its workflow stops every start from that app.

Most starts run on the desk, because their work touches the private install. An Achilles entry an agent can fix (`fix_class: agent`) whose target names a project repo runs on the fleet instead (Work ISA ISC-140): the desk tab runs `Worker.ts sonnet --host auto --mode build` on a fresh git worktree of that repo, under `~/.local/state/lifeos/work-start/` so no private tree travels, and Fleet's placement picks the machine (FleetSystem § How a worker lane runs remotely). The entry reaches the worker only as fenced data in its brief file. Pulse shows the machine while it runs and the branch the changes came back on when it ends; a finished fleet run can be run again. The fix waits on that branch for review, and nothing is committed, pushed or deployed. Today a fleet copy has no installed packages, so the worker cannot run the project's tests (ISC-142).

## Open loops

An open loop is one thing somebody is waiting for. `LIFEOS/WORK/OpenLoops.ts collect` gathers them from every place they sit and writes `MEMORY/STATE/open-loops.json`; the Work digest carries the count and one line per kind, so every session starts with the list in front of the DA.

| Kind | What it is | Closes when |
|---|---|---|
| forward | Mail from the principal in the DA's own mailbox with no DA answer after it | The DA answers in the thread, or it is closed with a reason |
| mail | A thread where the other side spoke last, or mail from someone we have written to that we never answered | We answer, or it is closed with a reason |
| invoice | An invoice we sent, still open past its due date | It is paid |
| followup | A `followup-*` workflow whose date has passed | The workflow is removed or paused |
| card | A top-priority card nobody has touched in a week | It is worked, re-prioritized or closed |
| workflow | A workflow that failed three or more times in a day | It stops failing or is paused |
| paused | A paused workflow with no pause note, one waiting on a condition or on a date that has arrived (never one off "by design"), one with every trigger switched off, or one switched on that still carries a pause note; the digest names each | It is resumed or retired, its triggers or stale note are fixed, or it is closed with a reason |
| queue | An Upgrades source full against its budget (a paused source, budget 0, is never one) | Its open records are decided or expired |

The collector runs no model and sends nothing; its one outward step is a Vigil event a day. A source that cannot be read is listed as a loop of its own. `OpenLoops.ts close <id> --note "<why>"` closes a loop that will never close by itself (a thank-you that needs no reply), appending one line to `USER/WORK/open-loops-closed.jsonl`. Mailboxes and addresses live in `USER/WORK/open-loops.json`; without that file the mail sources are off and the list says so. The worker that moves each loop without being asked is Work ISA ISC-116, not built yet.

## System / data / template separation

| Layer | Lives in | Contains | Ships in release? |
|-------|----------|----------|-------------------|
| **System code (public)** | `~/.claude/LIFEOS/PULSE/`, `~/.claude/LIFEOS/TOOLS/`, generic capture hooks under `~/.claude/hooks/` | Modules, CLIs, generic hooks | YES — scrubbed, public-clean |
| **User config** | `~/.claude/LIFEOS/USER/WORK/` | `labels.yml`, `config.yaml`, `work_repo.json`, `README.md` | NO — **created by work-system setup, not shipped.** These are USER-zone files excluded by containment; a fresh install has no `USER/WORK/` until setup writes it, so a missing file here is the pre-setup state, not a packaging bug. |
| **Live repo** | The configured private GitHub repo | Issues, TASKLIST.md, README, SOPs, CHANGELOG | NO — user's private property |

A new LifeOS user creates `LIFEOS/USER/WORK/work_repo.json` as `{"repo":"<owner/repo>"}`. On first load, `work-config.ts` calls `gh repo view` and enables the work system only after confirming the repo is private; the loader then writes its own cached privacy attestation. Label and project setup remain separate operator actions.

## Failure modes

| Mode | Behavior | Recovery |
|------|----------|----------|
| `gh` offline / unauthenticated | Hook exits 0, Pulse serves cached state with `stale: true` banner. The sweep exits 2 when its open-issue lookup fails (it creates and labels nothing, keeps the last digest and skips TASKLIST regeneration) and 1 when a gh write fails | Re-run `gh auth login`; next poll/sweep recovers |
| Repo flipped public | `work-config.ts` re-verify catches it within half-TTL (12h), disables sync | Flip back private or replace `repo` in `work_repo.json`; a changed/unattested file is verified before use |
| Missing labels in repo | Hook filters labels to existing, logs the missing names; sweep does the same | `gh label create` the missing names (Setup step 3) |
| Slug collision (two ISAs same slug) | Last-write wins on issue title lookup; both update same issue | Rename one ISA's slug |
| Sweep crash | on macOS launchd `ThrottleInterval: 60` rate-limits, and on Linux the timer starts the next run at its next hourly tick; exits 1 and appends a `{ts, fatal, duration_ms}` line to worksweep.jsonl (best effort) | Read log at `MEMORY/STATE/com.lifeos.worksweep.log` |
| TASKLIST regenerator can't push | Local file still updated; logs `push failed (auth/network/conflict)`; next run retries | Resolve git state in the local clone |
| Large-backfill flood on first install | `--max-create 50` default cap; principal triages in batches | Re-run sweep with `--since 720h --max-create 50` until caught up |

## Setup for a new LifeOS user

1. Create a private GitHub repo
2. Create `LIFEOS/USER/WORK/work_repo.json` as `{"repo":"<owner/repo>"}`; the loader verifies privacy with `gh` before first use
3. Seed the label taxonomy: for each label in `LIFEOS/USER/WORK/labels.yml`, run `gh label create "<name>" --repo <owner/repo>` (it fails harmlessly on a label that exists). This step is optional, because sync filters labels to the ones the repo has.
4. Restart Pulse: `bash ~/.claude/LIFEOS/PULSE/manage.sh restart`
5. `bun ~/.claude/LIFEOS/TOOLS/InstallWorkSweep.ts` to register the launchd job (macOS) or the systemd `--user` timer (Linux)
6. Run any Algorithm session; the sweep opens its issues within an hour.

## Tunables

| Setting | Where | Default | Purpose |
|---------|-------|---------|---------|
| `WORK.REPO` | `work_repo.json` | (none — required) | Target repo, must be private |
| `WORK.KANBAN_COLUMNS` | `config.yaml` | Queued, Blocked, In-Progress, In-Review, Complete | Pulse kanban lanes |
| `WORK.POLL_INTERVAL_SECONDS` | `config.yaml` | 60 | Pulse poll cadence |
| `WORK.CAPTURE_NATIVE` | `config.yaml` | true | Enable NATIVE-mode capture in SessionEnd hook |
| `WORK.CAPTURE_SWEEP` | `config.yaml` | true | Enable periodic sweep |
| `WORK.CAPTURE_GOALS` | `config.yaml` | **false** | Reserved. Goal-to-issue export was retired 2026-08-15, so nothing reads this switch today; goals render in the work digest instead. It stays false so goal text, which is never pattern-scrubbed (issue #1825), cannot leave the machine if an exporter returns |
| `WORK.AGENT_LABEL` | `config.yaml` | `Agent:principal` | Label naming the acting agent on issues the SessionEnd hook opens |
| `WORK.PROJECT_PROPERTY` | `config.yaml` | (project→Property map) | Maps ISA `project:` value to `Property:*` label |
| `tasklist_regenerator` | `config.yaml` (top-level key, not under `WORK`) | (none) | Path to the TASKLIST regenerator that WorkSweep runs with `--commit-push` after each sweep, relative to `~/.claude` or absolute; unset means no TASKLIST regeneration |
| Sweep `--max-create N` | CLI flag | 50 | Cap issue creation per sweep run |
| Sweep `--since Nh` | CLI flag | 24 | Scan window for session catch-up |
| Launchd `StartInterval` / systemd `OnUnitActiveSec` | plist / timer unit | 3600 / 60min | Sweep cadence |

Both issue writers pass every title/body through the deterministic PII filter `LIFEOS/TOOLS/lib/WorkRedact.ts` at the create/edit boundary — credentials, emails, phone numbers, SSN/card shapes, street addresses, and home-path usernames are redacted before anything reaches the repo (public issue #1825, @PaulWaldo).

## Files

| File | Role |
|------|------|
| `USER/WORK/labels.yml` | Canonical label source |
| `USER/WORK/config.yaml` | Kanban columns + poll cadence + capture switches + project→property map |
| `USER/WORK/work_repo.json` | Repo identity + privacy attestation |
| `USER/WORK/CLAUDE.md` | RESTRICTED classification for `Customers/` subtree |
| `hooks/lib/work-config.ts` | Single loader for repo, columns, switches, project map |
| `LIFEOS/TOOLS/WorkSweep.ts` | Periodic sweep — session catch-up, stale flagging, work digest + TASKLIST regen |
| `LIFEOS/TOOLS/com.lifeos.worksweep.plist.template` | launchd plist template (macOS) |
| `LIFEOS/TOOLS/com.lifeos.worksweep.service.template`, `com.lifeos.worksweep.timer.template` | systemd `--user` service and timer templates (Linux) |
| `LIFEOS/TOOLS/InstallWorkSweep.ts` | Materializes the templates; bootstraps the launchd job on macOS, enables the systemd timer on Linux |
| `LIFEOS/PULSE/modules/work.ts` | Pulse kanban renderer with source badges |
| work-tracking skill: `BootstrapLabels` tool | Seeds canonical labels into the configured repo |
| work-tracking skill: `RegenerateTasklist` tool | Rebuilds TASKLIST.md from live issues |
| `LIFEOS/USER/WORK/work_repo.json` | Repo identity setup; `work-config.ts` verifies privacy before enabling |
| `MEMORY/OBSERVABILITY/worksweep.jsonl` | One JSON line per sweep run |
| `MEMORY/STATE/work-digest.md` | Top priorities, overdue reminders and the Attention panel, rewritten each sweep |
| `MEMORY/STATE/work-attention.json` | Structured twin of the digest that the Pulse Work tab reads |
| `MEMORY/STATE/com.lifeos.worksweep.log` | stdout/stderr capture (launchd, or the systemd service's `StandardOutput=append:`) |

## Examples

### The sweep catches what events miss

Event hooks only fire when something happens. The gap they leave is *inaction* — the work that should exist but doesn't. That is the periodic sweep's job. Every 60 minutes it catches sessions that never reached a hook, and it reads the TELOS goals: any active goal with zero matching open issues appears under "Goals with no open work" in `work-digest.md` and in the Pulse Work tab's Attention panel. An articulated ideal state with no next move is exactly the thing the OS is supposed to surface, and the sweep is the loop closing on itself, drawn as state instead of queued as an issue.

Capture and rendering are decoupled through one system of record: each writer creates or updates an issue, and every reader — kanban, task list, agent claim flow — is downstream of that single source.

---

## Cross-references

- ISA spec: `LIFEOS/DOCUMENTATION/ISA/ISAFormat.md`
- System/user boundary doctrine: `LIFEOS/DOCUMENTATION/SystemUserBoundary.md`
- Containment policy: `LIFEOS/DOCUMENTATION/Tools/Containment.md`
- Pulse system: `LIFEOS/DOCUMENTATION/Pulse/PulseSystem.md`
- Work-tracking skill (private)
