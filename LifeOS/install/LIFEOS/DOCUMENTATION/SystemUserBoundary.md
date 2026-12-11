---
last_updated: 2026-11-29
last_updated_by: da
convention: lifeos-freshness-v1
applies_to: LifeOS v6.0.0+ (proposed)
version: 1.0.4.0
---

# System / User Boundary

> This boundary is the thesis's deepest structural commitment (`LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md`): LifeOS the OS is universal and public; the life it runs is singular and private. The zones below are how one repo is meant to be everyone's Life OS without containing anyone's life.

> The contract meant to keep the LifeOS live tree publishable without a scrub. It does not get there on its own: the checks in § Enforcement layers catch what their patterns match, and a release still runs its scrub and scan gates over the payload as the last check.

## Why this document exists

Through LifeOS v4 and v5, the live LifeOS tree and the public release artifact diverged because there was no enforced architectural separation between system code (intended to ship) and user data (must never ship). Defenses were exclusively build-time: a fourteen-gate scrubber (since grown to twenty-six), a deny-list pattern grep, and a containment-zone path inventory. The runtime guard hook was removed in the 2026-05-06 security simplification, leaving no write-time enforcement at all. Drift accumulated between releases; every release required a re-sanitization sweep; the community ran a different artifact than the maintainer.

This document declares the canonical boundary. Every file in `~/.claude/` is meant to fall into exactly one of four zones; the per-path authority for what ships is the release allowlist (§ SYSTEM). A fifth location sits outside `~/.claude/` altogether: runtime state under `~/.local/state/lifeos/` (§ STATE). The boundary is checked at three layers: at commit time by each private tree's `pre-commit` leak scan, at PR time by GitHub Actions on the public repo, at release time by the release build's checks as a backstop. Each layer matches patterns; none of them proves a file is clean of everything personal.

## The four zones

### SYSTEM

Code, documentation, and templates that ship in every LifeOS release. The rule: SYSTEM files carry **no reference to any specific user, project, identity, hostname, credential, or personal artifact**. The `pre-commit` leak scan holds that rule only for the values and patterns in the install's deny list (`LIFEOS/TOOLS/githooks/StagedLeakScan.ts`); a personal reference the deny list does not name is not caught there. SYSTEM files use only generic placeholders (`{PRINCIPAL.NAME}`, `{DA_IDENTITY.NAME}`, `${LIFEOS_USER_DIR}`, `${HOME}`, "the principal", "your DA").

| Path | Status |
|------|--------|
| CLAUDE.md (private install) | Retired 2026-11-06: the map is Constitution § Context map. The `lifeos` launcher, Relay text sessions and scheduled Claude jobs load the startup files through `LIFEOS/TOOLS/StartupContext.ts`, and subagents get its digest through `hooks/SubagentRules.hook.ts`. A plain `claude` launch loads none of them |
| `~/.claude/settings.json` | SYSTEM (after Phase B — split into system defaults + user overlay merged at startup) |
| `~/.claude/skills/LifeOS/install/install.sh` | SYSTEM (installer bootstrap — ships inside the `LifeOS/` skill; there is no root-level `install.sh` in a release) |
| `~/.claude/.gitignore`, `.gitattributes`, `.gitmodules`, `.mcp.json`, `.lsp.json`, `bunfig.toml` | SYSTEM (config) |
| `~/.claude/LIFEOS/CONSTITUTION.md` | SYSTEM (after Phase C — operational rules with user-specific content move out) |
| `~/.claude/LIFEOS/VERSION` | SYSTEM |
| `~/.claude/LIFEOS/LIFEOS_StatusLine.sh` | SYSTEM |
| `~/.claude/LIFEOS/ALGORITHM/**` | SYSTEM |
| `~/.claude/LIFEOS/DOCUMENTATION/**` | SYSTEM (after Phase D — categorical placeholders only) |
| `~/.claude/LIFEOS/PULSE/` (source code only — excludes `Assistant/state/`, `state/`, `logs/`, `Plans/`, `Observability/out/`) | SYSTEM (after Phase F — parameterized via LifeosConfig) |
| `~/.claude/LIFEOS/TOOLS/**` (after the few user-path leaks are scrubbed) | SYSTEM |
| `~/.claude/hooks/**` | SYSTEM |
| `~/.claude/skills/<name>/**` where `<name>` does NOT start with `_` | SYSTEM |
| `~/.claude/commands/**` | SYSTEM |
| `~/.claude/agents/**` (shipped agent definitions) | SYSTEM |

This table names the main trees. Newer `LIFEOS/` subsystem trees (`RULES/`, `ROUTER/`, `ASSAY/`, `VIGIL/`, `LOCATION/` and others) are classified there.

### USER

Private, user-owned data that ships in the user's own private repo and is mounted into the LifeOS tree via symlink or git submodule. USER files may contain anything — they are never inspected by the public release pipeline because they live outside the system tree.

**Physical mount (post-Phase-G, 2026-05-22):** `~/.claude/LIFEOS/USER/` is a symlink to `~/.config/LIFEOS/USER/` (XDG-style data location). The actual git working tree for the user's private USER-data repo lives at `~/.config/LIFEOS/USER/` — the symlink at `~/.claude/LIFEOS/USER/` exists so system code and the startup loader (`LIFEOS/TOOLS/StartupContext.ts`), which resolve paths relative to `~/.claude/`, can reach identity / TELOS / config files at session start. Boundary semantics are unchanged: the "USER zone" still refers to anything under `~/.claude/LIFEOS/USER/**` logically; the only difference is that the bytes live at the XDG path on disk.

| Path | Status |
|------|--------|
| `~/.claude/.env`, `.env.*` | USER (secrets) |
| `~/.claude/LIFEOS/USER/**` (symlink → `~/.config/LIFEOS/USER/**`) | USER (identity, TELOS, projects, integrations, contacts, finances, health, business, customizations) |
| `~/.claude/LIFEOS/MEMORY/**` (symlink → `~/.config/LIFEOS/USER/MEMORY/**`, post-Phase-G.2, 2026-05-23) | USER (work history, knowledge graph, learning signals, observability logs, research, reflections, relationships). Durable subset (KNOWLEDGE, WORK/<slug>/ISA.md, RELATIONSHIP, WISDOM, PLANS, RESEARCH, STATE/work.json, BOOKMARKS, REFERENCE, SKILLS, PROJECT, TEAMS, SYSTEMUPDATES, VERIFICATION) is git-tracked in the user's private USER-data repo; ephemeral subset (OBSERVABILITY JSONLs, LEARNING signals, SECURITY artifacts, VOICE event log, STATE caches, per-skill runtime state and browser profiles under the underscore-prefixed `MEMORY/_*/` convention, PULSE_DATA, SCRATCHPAD, RAW, AUTO, CALLS, INBOX, ARCHIVE, DATA, WORK/<slug>/* intermediates) gitignored from the private repo, local-only. **The split's implementation of record is the `.gitignore` the installer seeds into the repo** — `USER_DATA_GITIGNORE` in `skills/LifeOS/Tools/InstallEngine.ts`; durable subtrees are tracked by having no entry there. |
| `~/.claude/LIFEOS/WORKFLOWS/**` | SYSTEM (the Workflows engine, CLI, inventory and the v1 action runner; ships in the release. Reclassified 2026-09-09 for v1, widened with the v2 engine. A user's own definitions live in `LIFEOS/USER/WORKFLOWS/` and worker code in `LIFEOS/USER/CUSTOMIZATIONS/WORKFLOWS/`, both USER) |
| `~/.claude/LIFEOS/Backups/**` | USER (backup state) |
| `~/.claude/skills/_<name>/**` (underscore-prefixed) | USER (private/proprietary skills) |
| `~/.claude/daemon/`, `daemon.log` | USER (private daemon profile state) |
| `~/.claude/jobs/**` (user-instance scheduled tasks) | USER |
| `~/.claude/downloads/**` | USER (working files) |
| `~/.claude/MEMORY/**` (root-level; migrated to `LIFEOS/MEMORY/` and absent since Phase A — classified here so a harness that recreates it lands on the right side of the boundary) | USER |

### INTERFACE

The boundary itself — the documented contract by which SYSTEM code reads USER data. The schema ships in SYSTEM; the values ship in USER. New SYSTEM features that need new user data must extend the INTERFACE explicitly with an ISA entry.

| Path | Status |
|------|--------|
| `~/.claude/LIFEOS/TOOLS/LifeosConfig.ts` | INTERFACE — typed loader, ships in SYSTEM (after Phase F) |
| `~/.claude/LIFEOS/USER/CONFIG/LIFEOS_CONFIG.{json\|yaml\|toml}` | INTERFACE — user-supplied implementation (after Phase F; format pending ISC-56.1) |
| `~/.claude/LIFEOS/USER/CONFIG/settings.user.json` | INTERFACE — user settings overlay (after Phase B) |
| `~/.claude/LIFEOS/USER/CONFIG/PREFERENCES.md` | INTERFACE — user-specific operational rules (after Phase C); loaded through `LIFEOS/TOOLS/StartupContext.ts` by the `lifeos` launcher, Relay text sessions and scheduled Claude jobs, not by a plain `claude` launch (it was @-imported from CLAUDE.md until 2026-11-06) so the startup set is explicit in one place (CC follows nested @-imports only to a limited depth) |
| `~/.claude/LIFEOS/USER/INTEGRATIONS/*.yaml` | INTERFACE — typed config for integrations (unifi, airgradient, work-system, etc.) |

### RUNTIME-STATE

Harness-owned or LifeOS-runtime-owned ephemeral files. Never shipped, never user-edited. Already excluded from git via `.gitignore` in most cases.

| Path | Status | Gitignored |
|------|--------|------------|
| `~/.claude/sessions/`, `todos/`, `tasks/`, `teams/` | RUNTIME (Claude Code harness) | yes |
| `~/.claude/history.jsonl` | RUNTIME (Claude Code) | yes (under root anchors) |
| `~/.claude/cache/`, `shell-snapshots/`, `session-env/`, `paste-cache/`, `file-history/` | RUNTIME (harness/LifeOS) | yes |
| `~/.claude/.next/` (build runtime; not shipped), `.wrangler/`, `.venv/`, `coverage/`, `test-results/`, `telemetry/` | RUNTIME (build/test) | yes — telemetry/ holds identity-bearing event data and is gitignored |
| `~/.claude/plugins/`, `Plugins/` | RUNTIME (Claude Code plugin install state) | partial |
| `~/.claude/ide/` | RUNTIME (Claude Code IDE state) | implied |
| `~/.claude/.DS_Store` (OS runtime; not shipped), `.last-cleanup`, `.quote-cache` | RUNTIME (OS / harness) | yes |
| `~/.claude/interceptor-screenshot-*.{png,jpg}` (root) | RUNTIME (debug captures) | yes |
| `~/.claude/LIFEOS/PULSE/{state,logs,Assistant/state,.playwright-cli,Observability/out}/**` | RUNTIME (Pulse runtime) | implied |

### STATE (outside `~/.claude/`)

`~/.local/state/lifeos/` is a fifth location, outside both git trees. LifeOS subsystems write durable runtime records there: the Replay record (`LIFEOS/REPLAY/lib/record.ts`), Socrates answers (`LIFEOS/SOCRATES/Store.ts`), Atlas snapshots (`LIFEOS/CENSUS/estate/Store.ts`), Errata attachments (`LIFEOS/ERRATA/Store.ts`), ideal-state measurements (`LIFEOS/IDEALSTATE/Store.ts`), Aegis triage evidence, the message index and the send-gate state (`LIFEOS/TOOLS/lib/SendGate.ts`), among others. On Linux some writers use `$XDG_STATE_HOME/lifeos` instead.

What this means for the boundary:

- It never ships: the release is built from `~/.claude/`, and this directory is not under it.
- It is not in either private repo, so no `pre-commit` scan reads it and no push backs it up. Anything that must survive a lost disk needs its own backup.
- It holds personal data (message indexes, triage evidence, recorded turns), so treat it as USER-class data even though it is not under `LIFEOS/USER/`.
- There is no shared path helper for it: each writer builds the path itself (`join(homedir(), ".local", "state", "lifeos", …)`).

## What counts as one person's content

The operative rule is Constitution § The One Loop, code and content stay apart. A shipped file is generic: it would read the same on an install its author has never seen. These are one person's content wherever they sit in a shipped file, a comment, a sample, a default and a test fixture included:

| Kind | Example of the violation | What ships instead |
|---|---|---|
| A person, customer or sponsor | a parser comment whose sample line names a real paying account and its deal amount | an invented name and amount (Acme, 1,250) |
| A real figure, exact, rounded or recalled | a formatter doc comment that uses the owner's subscriber count | an invented number of the same shape |
| A quote or dated remark | a comment that records what the owner said on a date | a comment that says what the code does and why |
| A personal date | a default start date taken from the owner's history | a value read from USER, or no default |
| A catalog of one person's things | a constant listing the owner's devices, channels, inputs or projects | the list read from USER at run time; an empty list when it is absent |

Public product and vendor names used as such (an API the code calls, a format it parses) are not personal content.

Missing USER data is a normal state, on a blank install and on a partly set-up one. A route whose source was never set up answers 200 with `configured: false` and a plain reason, and its page draws an empty or setup state; an error, a failing count or a loader that never ends is for data that exists and failed.

## The four allowed access patterns

The rule: system code reaches user data through these four mechanisms, and any other pattern is a boundary violation. It is a rule, not a fact about the tree: SYSTEM code still reads USER files by literal path in places (for example `LIFEOS/PULSE/lib/lifeos-context.ts` joins `USER/...` paths onto the LifeOS directory), and nothing checks access patterns automatically.

1. **`LifeosConfig.load()` typed loader.** The primary access channel for identity, voice, integrations, paths. Returns a typed object; the schema is the contract.
2. **Path computed from LifeosConfig values.** When system code reads a USER file at a path, that path must be built from `LifeosConfig.paths.userDir + relative` — never from a literal `LIFEOS/USER/` string.
3. **Startup files declared in `LIFEOS/TOOLS/StartupContext.ts` (system half; CLAUDE.md until 2026-11-06).** The launcher appends the user identity files to the system prompt at session start (a CLAUDE.md the user wrote that `@`-imports them loads them itself; LifeOS ships none since 2026-11-08). They are declared once in `StartupContext.ts` and resolve through the `LIFEOS/USER` symlink; until 2026-11-06 they were `@LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md` lines at the top of CLAUDE.md.
4. **HTTP/IPC via the Pulse server.** When a hook or tool needs runtime state, it queries `http://localhost:31337` — Pulse is the only legal aggregator of cross-zone data.

Anything else — direct `Read('LIFEOS/USER/...')`, hardcoded voice IDs in module source, identity strings in operational rules — is a boundary violation. The `pre-commit` leak scan (`LIFEOS/TOOLS/githooks/StagedLeakScan.ts`) refuses a commit only when a staged SYSTEM file matches the deny list, so it catches an identity string or a hardcoded value the deny list names; it does not see a direct `Read` of a USER path or any other access-pattern violation.

## Two-repo sync (post-Phase-G.1, 2026-05-22)

The USER tree is its own private git repo: `~/.config/LIFEOS/USER/` → the user's `<your-username>/<your-user-data-repo>` (PRIVATE GitHub). A fresh install creates that repo — `setupUserSeparation()` in `skills/LifeOS/Tools/InstallEngine.ts` lays the two symlinks and then `git init`s the data home with the durable/ephemeral `.gitignore` and a seed commit. It no-ops on a directory that is already a repo (and refuses to nest one inside an existing checkout), and degrades to a recorded skip rather than failing the install when git is unavailable. The remote is the user's to add; the installer never pushes. The SYSTEM tree is `~/.claude/` → the user's `<your-username>/.claude` (PRIVATE GitHub). **Pre-flight refuses to proceed if the public LifeOS repo appears in either remote** — this intent is explicit private-only. Public LifeOS release is built from a pinned commit by the release candidate build; the shipped distribution unit is the single `LifeOS/` skill, not the `.claude/` clone.

## Enforcement layers

The boundary is enforced at three independent layers; each catches different drift modes.

1. **Commit-time (the `pre-commit` leak scan, Phase E).** Each private tree's git `pre-commit` hook runs `LIFEOS/TOOLS/githooks/StagedLeakScan.ts` on the staged bytes and refuses a SYSTEM file whose content matches deny-list patterns, whatever tool wrote it, a Bash write included. It fails closed: a deny list that exists but cannot be used refuses the commit instead of letting it through (a missing deny list, as on a public install, is not an error). Primary defense. Until 2026-10-24 the same deny-list core also ran at write time as the `SystemFileGuard` and `BashSystemWriteGuard` hooks behind the PreToolUse dispatcher; those were retired (`Hooks/HookSystem.md` § Native enforcement). Paths are judged as paths, not strings: `isWithin` and `rootRelativeKey` from `hooks/lib/portable-path.ts` place a Windows path (`C:\...`) inside its tree and zone, fold `..` before the test, and treat an empty root as holding nothing (public PR #2573).
2. **PR-time (GitHub Actions, Phase H).** The public repo's security workflow runs gitleaks and `.github/scripts/leak-scan.ts` on every push and pull request, and the release cut runs the same two scanners over its payload before anything is pushed.
3. **Release-time (the release build's scan, references, contract, review and boot checks over the exported payload).** Final backstop. Should consistently return zero findings if layers 1 and 2 are healthy. The scan's terms come from the install's own private sources (identity files, contacts, the deny list, business records and the paying-accounts ledger, where an account name is a finding only beside money or a deal word). The boot check installs the payload into an empty home and probes the load routes of every dashboard page, so a page that errors with no user data fails the release.

<!-- public issue #2146, @mefsnef -->
## Migration phases

This document is the Phase A deliverable. Phases B–H land progressively. Each phase ships standalone-functional state and is rollback-able via the `pre-separation-2026-05-20` git tag or per-phase tags.

| Phase | Lands | Boundary impact |
|------:|---|---|
| A | This doc + classification CSV + violations.md | Boundary becomes legible |
| B | `settings.json` split into system + user overlay | settings.json moves to SYSTEM, leaks → user file |
| C | CLAUDE.md (retired 2026-11-06) + `CONSTITUTION.md` split | Constitutional files move to SYSTEM, leaks → user/PREFERENCES.md |
| D | Sanitize the 9 leak-source files | DOCUMENTATION + skills become SYSTEM-clean |
| E | Deny-list enforcement: the write-time `SystemFileGuard` hook from 2026-05-21, retired 2026-10-24 and replaced by the `pre-commit` leak scan | Enforcement begins; since 2026-10-24 it runs at commit time only, with nothing at write time |
| F | `LifeosConfig.ts` + migrate Pulse/hooks/skills | One-way dependency direction established |
| G | User-dir extracted to private repo, mounted via symlink | Live tree == public release modulo symlink |
| H | `CONTRIBUTING.md` + CI + PR workflow | The principal and community use same flow |

## The boundary's success criterion

The deny-list precheck returns:

```
Real-leak: 0
```

on the live tree, without any scrubbing step having been run. When this passes, and the `pre-commit` leak scan has kept new deny-list matches from landing for a sustained period, the release's scrub and scan gates should find nothing to remove. They still run on every release, because both checks see only the patterns in the deny list.

---

## Examples

### The boundary in miniature

Picture a contributor improving a shipped doc. They want a real-looking example, so they paste a line like `host: workstation-7.home.lan` into a file under `LIFEOS/DOCUMENTATION/`. That file is a SYSTEM file — it ships to everyone. When they commit, the `pre-commit` leak scan sees a staged SYSTEM file carrying a deny-list pattern (a hostname) and refuses the commit before the line enters history.

The contributor gets a clear rejection, not a silent leak that surfaces three releases later. The fix isn't to weaken the guard — it's to use a categorical placeholder like `host: <your-workstation>.lan` in the SYSTEM doc, and let the real hostname live in a USER config file where it belongs.

### Same bytes, different zone

The zone is the whole decision — the content is often identical.

- **Blocked:** a real `voiceId: "a1b2c3..."` hardcoded into a module under `hooks/`, when the install's deny list names that value. That's SYSTEM, so the commit is refused. A value the deny list does not name is not refused here; the release scans are the next chance to catch it.
- **Allowed:** the same `voiceId` written to `LIFEOS/USER/CONFIG/LIFEOS_CONFIG.toml`. That's USER; it never enters the release pipeline. The commit goes through.

The rule the scan encodes is the rule a careful contributor would follow anyway: real values live in USER, schemas and placeholders live in SYSTEM, and SYSTEM code reaches USER values only through the typed loader. The scan backs that rule up for every value its deny list names; for anything else the rule rests on the contributor.

### A commit, decided at the boundary

```mermaid
flowchart TD
    A[Commit that stages a file] --> B{Which zone is the file in?}
    B -->|USER or RUNTIME| C[Allow: never ships]
    B -->|SYSTEM| D{Content matches a deny-list pattern?}
    D -->|no| E[Allow]
    D -->|yes| F[Refuse the commit]
    F --> G[Move the value into a USER file]
    F --> H[Or replace it with a placeholder]
    G --> A
    H --> A
```

Every commit to a private tree passes this gate once the hook is installed (`bun LIFEOS/TOOLS/Secrets.ts install-hook`); `git commit --no-verify` skips it, and no permission rule forbids that. Because the check runs at commit time, deny-list drift is caught the moment it would land, while the fix is still one line, instead of piling up for the release scrub. It does not replace that scrub: the release gates still run, and they are the only check on anything the deny list does not name.

---
