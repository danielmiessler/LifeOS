---
last_updated: 2026-11-03
last_updated_by: da
last_reviewed: 2026-07-19
last_reviewed_by: principal
convention: lifeos-freshness-v1
version: 2.0.2.7
---

# Ledger — the LifeOS Change-Tracking System

> **Part of the tooling is private.** The record, version, deploy-event and ledger tools ship in the public release (`LIFEOS/TOOLS/CreateUpdate.ts`, `UpdateIndex.ts`, `Version.ts`, `ReleaseRecord.ts`, `LedgerDeployEvent.ts`, `CortexLedger.ts`, `RecurrenceLedger.ts` and `lib/LedgerCore.ts`; install data stays in USER). The classify, bump and search tools (`Bump*Versions.ts`, `Seed*Versions.ts`) and Ledger's intents live in the underscore-prefixed release-management skill (`private-maintenance-tooling-not-included/Tools/`), which is rsync-excluded from public releases, so those commands will not resolve on a fresh public install (public issue #2725, @drpaulobernardy).

> **Ledger is the subsystem that knows what changed, when, at what version, verified how — for everything.** It classifies every change as Major, Feature, or Patch (Minor is the principal's release name), bumps the OS umbrella and every touched component line, records the change in an append-only update registry, gates shipping on integrity, nags on drift, records every estate deploy, and surfaces the whole picture in Pulse. It is the versioning and change-record authority for the entire LifeOS estate.

**History:** named Ledger 2026-07-06 (1.0.0), demoted to an unnamed convention 2026-07-12, revived 2026-07-19 at 2.0.0. The demotion was right for the July-6 scope (a convention plus tools didn't earn a name); the revival is right for this one — versioning, registry, integrity, drift, doc freshness, and estate-wide deploy tracking are one subsystem you route to and reason about. The name is back because the scope grew into it.

The one-line test for what belongs to Ledger: **does it decide, record, or propagate a version — or record and gate a change?** If yes, it's Ledger.

**Design boundary (constitutive, not aspirational):** Ledger is the *record and the read surface*, never an orchestration layer. It adds no daemon and no required gate on unrelated flows. Deterministic per-domain tools do the work; hooks give them teeth; everything writes to one registry; Pulse reads it.

---

## The scheme — always four levels, Major.Minor.Feature.Patch

Every live version identifier in LifeOS is exactly four levels: **`Major.Minor.Feature.Patch`**, for example `8.5.822.0`. This binds the whole version surface — the OS version (`LIFEOS/VERSION`), the Algorithm (`LIFEOS/ALGORITHM/LATEST`), the system prompt, the ISA Format spec, Memory, every skill's `version:`, every hook's and tool's `@version`, every living doc's frontmatter `version:`, and any new component line. **This section is the standing rule's system home**, and Ledger is also what enforces it. It does not live in `PREFERENCES.md`: that is a per-principal USER file, loaded as a startup file per install and shipped as a four-section stub with no Versioning section, so a system-wide rule placed there would not survive into any install. A principal may restate it there for their own tree; the source of truth is here. *(public PR #1672, @anikinsasha — who found the pointer dangling from two docs; a third, this one, turned up in the same sweep.)*

| Level | Meaning | Moves when | Gate |
|-------|---------|------------|------|
| **Major** | Breaking or structural change — a format-schema change, a removed contract, a restructured subsystem | the principal says so | Human conversation required before the bump; resets minor, feature and patch to 0 |
| **Minor** | A release people can name and know they are on ("LifeOS 8.5") | the principal says so | Human-gated like major; keeps the feature count, resets patch to 0 |
| **Feature** | Additive capability — one step per Deeds cap (a new section, intent, workflow, subsystem) | every additive change | One-line confirm at ship time; resets patch to 0 |
| **Patch** | Fix, doc, or no-behavior-change edit | every fix | Auto-applies with a visible notice |

Feature is a running count of capabilities within a major: it never resets on a minor bump, so `8.5.822.0` → minor bump → `8.6.822.0`. Minor is never classified from a diff, because it is a name the principal gives a release, not a property of the change. `minor` is never an alias of `feature`.

**One library.** Every tool that parses, compares, bumps, formats or tags a version uses `LIFEOS/TOOLS/Version.ts`. Tag order comes from its `compareVersions`, never from git's `v:refname` sort, which ranks `v8.822.0` above `v8.5.822.0`.

**Legacy three-level versions.** The earlier scheme was `Major.Feature.Patch`. A three-level value is read as `Major.0.Feature.Patch` (`8.822.0` ≡ `8.0.822.0`), so every old value sorts below every value converted from it and older installs still upgrade. Component lines moved from `M.F.P` to `M.0.F.P`; the OS umbrella moved from `8.822.0` to `8.5.822.0` so operators can identify the release line by major and minor. For project repositories, a project's three-level `M.F.P` becomes `M.0.F.P` on its next release record, and every bump after that is four-level, `package.json` included. Bun reads a four-level `package.json` version without complaint; only a package published to the npm registry needs SemVer.

**Scope:** the rule governs every *live* marker and all *new* bumps. Dated changelog entries recording a past state stay as recorded — back-filling history is revisionism, not versioning.

---

## Umbrella + component model

Two granularities of the same fact:

- **The OS umbrella** — `LIFEOS/VERSION`. The single rolled-up number for the whole system; every substantive change rolls into it.
- **Component lines** — independently versioned subsystems that move at their own pace and roll up: the **Algorithm** (`LATEST` → `v{M.m.F.P}.md` + hand-authored `changelog.md`), the **system prompt** (frontmatter `version:`), the **ISA Format** spec, **Memory**, each **skill** (`version:`), each **hook** (`@version`), and — since 2026-07-12 — **every living doc**.

A single skill edit bumps both the skill's line and the umbrella: component and umbrella are different granularities of one fact.

**Estate extension (2.0.0):** deployed projects (sites, apps, Workflows workers) join the version surface through the per-project convention below — each carries its own `VERSION` (or `package.json` version), recorded at every deploy.

---

## The components (the tools)

> **Note:** The Ledger's concepts and registry format are public; the maintenance tooling described below is private and is not included in an installation.

| Tool | Role |
|------|------|
| Private change classifier (not included) | **Classify.** Diff since last tag → `patch \| feature \| major`; major always human-gated. |
| Private version bumper (not included) | **Bump the umbrella** (`LIFEOS/VERSION`). |
| Private component bumpers (not included) | **Roll the touched component lines.** The Algorithm bumper detects + syncs (never mints doctrine); the system-prompt bumper defaults patch. |
| `LIFEOS/TOOLS/CreateUpdate.ts` | **Record.** Appends the change to the update registry (4–8-word real title enforced). When the change touches a skill, the Development skill, `Review.ts`, the Algorithm or the system prompt, it replays the recorded misses that surface governs (`LIFEOS/TOOLS/EscapeReplay.ts`, Assay suite `Regression/recorded-escapes`) with the change and against the unfixed version, and writes the result into the entry; a replay that cannot run is written as `replay owed (<reason>)`. `LIFEOS_ESCAPE_REPLAY=off` turns it off. |
| `LIFEOS/TOOLS/UpdateIndex.ts` | **Index.** Regenerates `index.json` + `CHANGELOG.md` from the registry files. |
| Private repository updater (not included) | **Sync + tag.** Verified private sync with integrity checks. |
| `LIFEOS/TOOLS/LedgerDeployEvent.ts` | **Estate record.** Appends a deploy event (project, target, domain, git SHA, project version, ok/fail) to `deploys.jsonl` on every gated deploy. |
| `hooks/VersionDrift.hook.ts` | **Drift tooth.** UserPromptSubmit nag (`⏫ VERSION-DRIFT`) at ≥10 changed core files since last `v*` tag, or any drift on a tag older than 48h. |

Private intents orchestrate these tools and are not included in an installation.

---

## The records (what Ledger writes)

All under `LIFEOS/MEMORY/SYSTEMUPDATES/` (private, in the user-data repo via the MEMORY symlink):

- **`YYYY/MM/*.md`** — one file per system change, typed (`significance`, `change_type`, `purpose`, `expected_improvement`, `files_affected`), written by `CreateUpdate.ts`.
- **`CHANGELOG.md` + `index.json` + `INDEX.md`** — regenerated views over the files (`UpdateIndex.ts regenerate`; `validate` checks index↔files coherence).
- **`deploys.jsonl`** — append-only estate deploy events (2.0.0).

Component-local records stay component-local by design: the Algorithm's `changelog.md` (doctrine history + migration/rollback recipes) and each project's own git history are feeds, not duplicates.

---

## The flow

```
system change lands
  → ClassifyChange.ts                 # diff → {patch | feature | major}
  → (major? → human conversation first)
  → the docs-update intent (/ud where installed; not shipped)  # docs current (always)
  → /ic IntegrityCheck                # feature/major — writes the integrity stamp
  → UpdateLifeosVersion.ts            # bump the umbrella
  → Bump*Versions.ts                  # component lines (auto inside --bump)
  → CreateUpdate.ts + UpdateIndex.ts  # record + reindex
  → private repo updater --bump       # sync + tag (REFUSES feature/minor/major without a green release candidate for the version or a fresh integrity stamp; not included)

estate deploy lands (any site/app/worker via the gated deploy path)
  → LedgerDeployEvent.ts record       # project, target, domain, SHA, version, ok
```

You don't have to remember any of it: `VersionDrift.hook.ts` nags when core drift accumulates unbumped, and the maintainer release flow (the private repository updater's `--bump` on installs that have it; not shipped) sequences docs + integrity by tier — the "in concert" wiring is code, not prose.

---

## Per-project versioning (the estate convention, 2.0.0)

Every deployed project (site, app, Workflows worker) SHOULD carry a version: a repo-root `VERSION` file (one line, four-level `Major.Minor.Feature.Patch`; see § The scheme) or a `package.json` `version`. `ReleaseRecord.ts prepare` writes the bump through `Version.ts`: a cap adds a feature step, anything else a patch step, and a legacy three-level value is converted on the way. `LedgerDeployEvent.ts` resolves it in that order at deploy time and records it with the git SHA.

- **Absence never blocks.** The SHA is always recorded; `version: null` is a nudge, not a gate. Seeding is incremental — add `VERSION` the next time each project ships.
- Bump levels follow the same major, feature and patch semantics; the project owner (usually a version-bump judgment at ship time; the private repository updater's `--bump` where that release skill is installed, not shipped) picks the level.
- Project ISAs remain the state-of-record for *what the project is*; Ledger records *what shipped when*.

---

## The read surface

- **Pulse Ledger page** — recent registry entries, estate deploy events, current versions (umbrella + component lines), drift status, last integrity stamp. One place to answer "what changed across everything this week."
- **`CHANGELOG.md`** — the generated flat history.

---

## Operation vocabulary (never conflate these three)

Ledger governs the private-version side. Two later stages are release stages, deliberately separate and increasingly sensitive:

1. **Private repository updater** (not included) — private-repo sync + version-tag to the two private remotes. Everyday sensitivity. Ledger's terminal step.
2. **ReleaseCandidate**  — "cut": one command exports the candidate, runs every check and tags both private repos, no public push. Moderate sensitivity.
3. **CreateRelease** — "publish" to the public repo. Extremely sensitive, explicit go-ahead only.

**"Cut" never means "publish." Private-sync ≠ cut ≠ publish.**

---

## What Ledger is NOT

- **Not the release/publish system.** It stamps, records, and syncs private; publishing is `CreateRelease`, a separate deliberate act.
- **Not an orchestrator or scheduler.** No daemon, no new required gates on unrelated flows; it records the changes that happen and gates only its own ship step.
- **Not a monitoring system.** Workflows Security (hourly scans) and Pulse status cards are *feeds* Ledger's read surface can join against, not parts of Ledger.

---

## Examples

### One change through the Ledger

A developer adds a new intent to an existing skill. Watch the change earn its version.

1. **Classify.** (A doc typo would come back `patch`; a removed contract would come back `major` and stop for a human conversation before any number moves.)
2. **Bump two numbers.** The skill's own `version:` line rolls, and so does the OS umbrella in `LIFEOS/VERSION`. They're not duplicates — they're the same fact at two zoom levels, the subsystem and the whole estate.
3. **Record.** `CreateUpdate.ts` writes one registry file with a real four-to-eight-word title; `UpdateIndex.ts` regenerates the flat changelog from the registry so the history stays derived, never hand-edited.
4. **Sync and tag — but only if clean.** The private sync-and-tag step refuses to tag a feature without a green release candidate for the version or a fresh integrity stamp, so one of the two exists first. Then the private repos sync and the version tag lands.

The point is that no step is optional and none is remembered by hand: classify decides the level, the level decides the gate, and the gate decides what has to be true before a tag exists.

### Levels earn different gates, and drift gets caught

The levels are not cosmetic — each buys a different amount of ceremony:

- **A patch** (a fixed link, a doc edit) auto-applies with a visible notice. No conversation.
- **A feature** (the new intent above) takes a one-line confirm at ship time.
- **A minor** (naming a release, 8.5 → 8.6) happens only when the principal says so.
- **A major** (a changed format schema, a removed contract) stops cold and requires a human conversation *before* the bump.

And if a change never gets bumped at all, it isn't lost: once core files pile up unversioned since the last tag, `VersionDrift.hook.ts` nags on the next prompt — the reminder is wired into the harness, not left to discipline.

```mermaid
flowchart TD
    A[A change lands] --> B{ClassifyChange: what level?}
    B -->|patch| C[Auto-apply + notice]
    B -->|feature| D[One-line confirm]
    B -->|major| E[Human conversation first]
    C --> F[Bump umbrella + component line]
    D --> F
    E --> F
    F --> G[Record + reindex the registry]
    G --> H{Integrity stamp fresh?}
    H -->|no: feature or major| I[Run integrity check]
    I --> J[Sync + tag the private repos]
    H -->|yes| J
```

Classification is the fork the whole system turns on: it routes the change to its gate, and nothing reaches a tag until the record is written and — for anything above a patch — integrity is fresh.

---

## Cross-references

- Standing rule — this doc, § The scheme (a principal's `LIFEOS/USER/CONFIG/PREFERENCES.md` may restate it, but that file ships as a stub and is not the source)
- Master architecture — `LIFEOS/DOCUMENTATION/LifeosSystemArchitecture.md` § Ledger
- Version-bump coordinator — private maintenance workflow (not included)
- Deploy gate — your deploy workflow (records the estate event)
- Registry — `LIFEOS/MEMORY/SYSTEMUPDATES/`
