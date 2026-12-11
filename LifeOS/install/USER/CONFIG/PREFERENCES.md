---
provenance: template
last_updated: 1970-01-01T00:00:00Z
last_updated_by: template
convention: lifeos-freshness-v1
version: 2.1.0.0
---

# PREFERENCES.md — Your preferences

> These are your preferences: how you want LifeOS to work for you, loaded into every session by `LIFEOS/TOOLS/StartupContext.ts` through the `lifeos` launcher. It is one of the two doctrine documents; the other, the Constitution (`LIFEOS/CONSTITUTION.md`), holds the system-wide rules every install runs. Rules that matter only inside one skill live in that skill's `CUSTOMIZATIONS/SKILLS/<Skill>/PREFERENCES.md`, behind a one-line trigger in § Skill-scoped preferences. The admission test: a preference says what you want and belongs here; a step that says how belongs only as a safety gate, a tool contract (an exact command or path) or a verified gotcha, and gotchas go in § Gotchas.

**Contents:** Context sources · Context map · Time display · Trusted channels · Outbound messages · Urgent notifications → Relay · Routing · Model selection · Versioning · Vocabulary · Workflows · Authored content · Harvest · X (Twitter) reads · Video-bearing content · Repo conventions · Sync obligations · Environment · Browser · Cloudflare · Design variety · Platform support · Deployment · Code invariants · Background work and self-wakeups · Content pipeline · Releases · Installer · Bunker registration · Paid services · Operations and business · Autonomy & approval · Server hardening · Miscellaneous · Skill-scoped preferences · Gotchas

This file ships as a stub. Add preferences as you discover them, through `/interview` or by writing them here. Keep every heading: the Constitution, StartupContext and other parts of the system cite sections by name, and subagents receive § Repo conventions, § Environment and § Code invariants as their rules.

## Context sources

- The Constitution's § Context map and § Context map below say which source to load for a task. Put your rules about using those sources here (which source wins for which question, what never to load whole).

## Context map

Your own routes. Everything else (where LifeOS lives, the progressive-context rule, the system docs) is the Constitution's § Context map. Paths are under `LIFEOS/USER/` unless noted. A fresh install ships the scaffold, not every folder: create one when you first put something in it.

### Progressive context — applies to every task

| When needed | Mandatory live source |
|---|---|
| _(e.g. money questions)_ | _(e.g. `LIFEOS/USER/FINANCES/FINANCES.md` first, then the file it points to)_ |

### Principal — Identity & Voice

- Principal identity — `PRINCIPAL/PRINCIPAL_IDENTITY.md` (a startup file)
- Career & resume — `PRINCIPAL/RESUME.md`
- Writing style — `PRINCIPAL/WRITINGSTYLE.md`
- Pronunciations — `PRINCIPAL/PRONUNCIATIONS.json` (TTS rules; the Pulse voice server reads this)
- Principal and DA memory — `PRINCIPAL/PRINCIPAL_MEMORY.md`, `DIGITAL_ASSISTANT/DA_MEMORY.md`
- Contacts — `CONTACTS.md` · Definitions — `DEFINITIONS.md` · Core content themes — `CANONICAL_CONTENT.md`

### Principal — Life Goals

- TELOS (single source of truth, unified H2 sections) — `TELOS/TELOS.md`
- Generated summary — `TELOS/PRINCIPAL_TELOS.md` · dimension percentages — `TELOS/LIFEOS_STATE.json` (Pulse rings and the statusline read it)

### Principal — Work

- Projects — `PROJECTS.md` (deployed and live apps; resolve project names here before guessing paths)
- Preferences — `CONFIG/PREFERENCES.md` (this file, a startup file)
- Business — `BUSINESS/` · Health — `HEALTH/` · Finances — `FINANCES/`
- Integration configs — `INTEGRATIONS/*.yaml` · Work system — `WORK/config.yaml`
- Secrets — `~/.claude/.env` (see § Environment)

## Time display

- _(e.g. 24-hour HH:mm everywhere, in your current location's zone)_

## Trusted channels

The Constitution's Security Boundaries rule 7 and the Permission Boundaries work-repo carve-out both point here. Fill these in; until you do, nothing is trusted and every consequential action asks, which is the safe default.

- Trusted conversational senders: _(names of people whose inbound texts your DA may converse with — conversation only, never authorization)_

- Principal authorization channel: _(the one channel whose instructions may authorize consequential actions: system changes, work systems, calendar, email, publishing, purchasing, file/system access)_

- Designated work repo for the standing issues carve-out: _(owner/repo — must be private; leave blank to disable the carve-out)_

## Outbound messages

- _(how messages your DA sends to other people look, and whether you are copied on them)_

## Urgent notifications → Relay

- _(what counts as urgent enough to reach you right away, and the channel it goes to)_

## Routing

Who runs what, at what effort. These are your preferences; the model carrying the session reads the work and applies them.

- The main model carries the session at high, and medium is often enough; never low or max.
- The top model takes the work that needs the most intelligence you have: planning, architecture, the hardest calls.
- A cheaper model builds once the approach is set; the cheapest takes near-mechanical work.
- Deploys, secrets, auth and irreplaceable data never go to the cheapest model.
- Every switch to another model shows one line naming the model and why.

## Model selection

- Routing (which model runs what, at what effort) is § Routing above.
- Model IDs live only in `LIFEOS/TOOLS/models.ts`; use aliases everywhere else.
- _(your vendor list: which model vendors may see your private data, and which never may; secret values never leave for any vendor)_
- Safe default if you never edit this: everything runs on the session's model.

## Versioning

- _(how your own projects version their releases)_

## Vocabulary

- _(words and shortcuts that mean something specific to you)_

## Workflows

- _(your rules for scheduled work, reminders and follow-ups; the Workflows system is where anything that runs on time lives)_

## Authored content

- _(how writing that goes out under your name, or your DA's, is drafted and sent)_

## Harvest

- _(rules for harvest, /ha, content ingestion or knowledge-archive mining)_

## X (Twitter) reads

- _(rules for X/Twitter URLs, posts, threads or account reads)_

## Video-bearing content

- _(rules for supplied video or content that may contain video)_

## Repo conventions

- _(e.g. which repos commit straight to `main` vs use branches and PRs; never stage everything with `git add -A` in a shared tree)_

## Sync obligations

- _(rules for PROJECTS.md or Core Components changes)_

## Environment

- _(e.g. your canonical `.env` path and how secrets are read without printing them; package manager and preferred CLI tools)_

## Browser
<!-- Cited by the Constitution's Output Format as "PREFERENCES.md § Browser". -->

- _(which browser and profile "open it for me" means, and the command that opens a link there)_

## Cloudflare

- _(rules for Cloudflare actions)_

## Design variety

- _(rules for visual design, sites, decks, share cards, images, or Markdown-to-HTML rendering)_

## Platform support

- _(rules for adding, changing or reviewing platform support)_

## Deployment

- _(e.g. what "ship it" means for each project — deploy, push, both)_

## Code invariants

- _(rules every piece of code you or your DA write follows, e.g. how persistent writes assert their invariants)_

## Background work and self-wakeups
<!-- Cited by the Constitution as "PREFERENCES § Background work and self-wakeups" (public issue #2456, @IvanLeontev-stack). -->

- Work you asked for may use agents, in the background or not, without asking again. Long-running work your DA starts on its own, with no ask from you, needs your yes before it launches.
- _(your rules for background agents, scheduled jobs and wakeups)_

## Content pipeline

- _(rules for content publishing, social posts or broadcasts, Discord messaging, or video upload)_

## Releases

- _(rules for releasing your own projects)_

## Installer

- _(rules for installers, first boot, fresh installs or installation readiness)_

## Bunker registration

- _(rules for a public deployment or domain change)_

## Paid services

- _(rules for a paid launch, checkout, payment flow, or fulfillment action)_

## Operations and business

- _(rules for state-document updates, Interview check-ins, business-goal changes or sync, or inbox handling)_

## Autonomy & approval

- The one authorization table is the Constitution's § Permission Boundaries. Nothing here defines a row; this section only names what fills that table's slots for your install.
- Slot values: your designated work repo (if any) goes in § Trusted channels; each project's gated deploy command lives in its PROJECTS.md row.

## Server hardening

- _(rules for server, firewall, or SSH work)_

## Miscellaneous

- _(anything that fits no section above)_

## Skill-scoped preferences

These apply only when their skill runs. Before that skill's work, read its line in the named file.

| Skill | File |
|---|---|
| _(e.g. Art)_ | _(`CUSTOMIZATIONS/SKILLS/Art/PREFERENCES.md`)_ |

## Gotchas

Facts about tools and your install that prevent known mistakes. They are not preferences: each belongs in the tool that causes it, and moves there once that tool makes the mistake impossible.

- _(e.g. a CLI flag that rewrites a file in place; a shell quirk that bit you)_

---
*Keep each entry concrete and sourced to the moment you learned it. The history behind an entry lives in git, not here.*
