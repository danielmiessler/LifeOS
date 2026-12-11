---
last_updated: 2026-10-13
version: 1.0.4.20
---

# LifeOS Configuration

> The system/user split is the LifeOS boundary made physical (`LifeOs/LifeOsThesis.md`): the OS (system tree) is the same for everyone and ships publicly; the *life* (USER tree — identity, TELOS, current state) is yours alone. The merge machinery below is what lets one framework run any life without leaking any of them.

LifeOS configuration follows the **system/user separation** contract (`LIFEOS/DOCUMENTATION/SystemUserBoundary.md`). System config ships in the public LifeOS repo; user config lives in the user's own private USER-data repo and mounts into the live tree via symlink. The two halves are merged at runtime — never at release time, never by hand.

## The split, end-to-end

```
~/.claude/                                       # SYSTEM tree (public LifeOS)
├── settings.json                                # Generated at SessionStart by MergeSettings.ts
├── settings.system.json                         # SYSTEM defaults (public-safe, ships in LifeOS)
├── LIFEOS/CONSTITUTION.md                     # SYSTEM constitutional rules (public-safe)
├── LIFEOS/TOOLS/LifeosConfig.ts                       # SYSTEM typed loader (INTERFACE)
├── LIFEOS/TOOLS/MergeSettings.ts                   # SYSTEM merge driver (INTERFACE)
└── LIFEOS/USER → ~/.config/LIFEOS/USER                # Symlink to USER tree

~/.config/LIFEOS/USER/                              # USER tree (private USER-data repo, symlinked)
├── CONFIG/
│   ├── settings.user.json                       # USER settings overlay
│   ├── PREFERENCES.md                     # USER operational rules (startup file)
│   └── LIFEOS_CONFIG.toml                          # USER typed-config implementation
├── PRINCIPAL/PRINCIPAL_IDENTITY.md              # USER identity (startup file)
├── DIGITAL_ASSISTANT/DA_IDENTITY.md             # USER DA identity (startup file)
├── TELOS/                                       # USER goals + auto-generated PRINCIPAL_TELOS.md
├── PROJECTS.md                                  # USER project registry (read on demand via the Context map, not a startup file)
└── INTEGRATIONS/*.yaml                          # USER per-integration configs (unifi, airgradient, etc.)
```

## Core files

| File | Tree | Purpose |
|------|------|---------|
| `settings.json` | SYSTEM (generated once split is established) | Merged at SessionStart by `MergeSettings.ts` from `settings.system.json` + `settings.user.json`. Read-only at runtime — manual edits get overwritten next session. During transition from single-file to split config, this file may be hand-edited; once split files are in place and operational, this file becomes fully generated and manual edits are discarded on next session. |
<!-- public issue #2086, @Steffen025 -->
| `settings.system.json` | SYSTEM | Defaults: permissions, env, notifications, tips (identity lives in `LIFEOS_CONFIG.toml`, not here). (Hooks live here in the live/dev tree, but the SHIPPED `install/settings.system.json` omits the `hooks` block — hooks ride separately in `install/hooks/hooks.json`, applied by InstallHooks at setup. The release export strips it.) Ships in public LifeOS. |
| `LIFEOS/USER/CONFIG/settings.user.json` | USER | Per-principal overlay: identity values, voice IDs, principal name + timezone, custom `spinnerVerbs` + `spinnerTipsOverride`, env overrides. Deep-merged into system defaults; USER always wins. |
| `CLAUDE.md` | USER, optional | LifeOS ships without one (Release ISA ISC-48). The Constitution § Context map is the routing table and `StartupContext.ts` loads the startup files. An upgrade backs up and removes a CLAUDE.md an earlier release wrote from its template and leaves one the user wrote. A user-written one never suppresses a startup file it does not itself `@`-import (`StartupContext.claudeMdImports`). |
| `LIFEOS/CONSTITUTION.md` | SYSTEM | Constitutional rules (system prompt layer, loaded via `--append-system-prompt-file`). |
| `LIFEOS/USER/CONFIG/PREFERENCES.md` | USER | Per-principal operational rules: repo conventions, env paths, vendor-specific doctrine (Cloudflare token, deploy semantics). Loaded as a startup file by `StartupContext.ts`, on every install. |
| `LIFEOS/USER/CONFIG/LIFEOS_CONFIG.toml` | USER | Typed user config (identity name/pronunciation/timezone, integration credentials, paths). Read via `loadLifeosConfig()` from `LifeosConfig.ts`. |
| `LIFEOS/TOOLS/LifeosConfig.ts` | SYSTEM (INTERFACE) | Typed loader. Returns a strongly-typed object; the schema is the SYSTEM↔USER contract. |
| `LIFEOS/TOOLS/MergeSettings.ts` | SYSTEM | Deep-merge driver that produces `settings.json` from `settings.system.json` + `settings.user.json` at SessionStart. |
| `LIFEOS/USER/INTEGRATIONS/{unifi,airgradient}.yaml` | USER | Per-integration credentials/endpoints for private `_*` skills. |
| `LIFEOS/USER/WORK/work_repo.json` | USER (optional) | The Work System's repo binding, `{"repo":"owner/repo"}`. Read by `hooks/lib/work-config.ts`, which enables the Work System only after `gh` confirms the repo is private. |
| `LIFEOS/USER/WORK/config.yaml` | USER (optional) | Work System UX defaults: kanban columns, poll interval, and the principal's lane label (`AGENT_LABEL`). |

## How it works at runtime

1. **SessionStart** — `MergeSettings.ts` reads `settings.system.json` + `LIFEOS/USER/CONFIG/settings.user.json`, deep-merges (USER wins on conflict), writes `settings.json`. A merge whose result is already on disk leaves the file untouched (2026-11-21), so a session start with unchanged sources does not make open sessions reload their settings. This file is what Claude Code reads for hooks, permissions, env, identity.

   **Merge semantics for arrays (public issue #1575, @dactylmedia):** a plain array in the user overlay REPLACES the system array wholesale — it does not extend it. Additive intent requires the annotation form: `{"__merge": "append", "values": [...]}`. A user hand-porting deny rules or hooks with a plain array clobbers the system's list; a user expecting append gets replace. The annotation is consumed at merge time and never appears in the output.

   **Overlay location is load-bearing:** the user overlay is read ONLY from `LIFEOS/USER/CONFIG/settings.user.json`. A `settings.user.json` placed at the config root is never read — MergeSettings warns loudly when it sees one there.

   **Permission-rule shape — file rules are `Edit(path)`, never `Write(path)`.** The harness resolves file permissions against `Edit(...)` alone, and `Edit` covers every file-editing tool. `Write(/etc/**)` next to `Edit(/etc/**)` guards nothing and the CLI complains about it at startup. Verified by live probe, not by counting: with only `Edit(~/.claude/projects/**/memory/**)` present and no Write twin, the Write tool was DENIED there; with no Write allow rule present, Write to `~/.claude/` was ALLOWED (commit `b68b1a5c4`). Test file permissions through the tool. Counting matching `Edit` and `Write` entries can misclassify a guarded path. Two teeth now hold the line: `MergeSettings.prunePermissionRules` strips `Write(...)`/`MultiEdit(...)` path rules out of the generated `settings.json` from whichever source layer they land in, and `/ic` check 15 `permission-rule-shape` BLOCKS on any that remain in a source layer. Bare `Write` with no specifier is a tool-level rule and is honored — it is untouched.

   **Local layers are checked too.** The harness also reads a project's `.claude/settings.json` and `.claude/settings.local.json` (for a session started in the config root, that is `<configRoot>/.claude/settings.local.json`), which MergeSettings never sees. `/ic` check `local-allow-rows` blocks on any allow row there that the merged `settings.json` does not already allow; a row stays only once it is listed with a reason in `LIFEOS/USER/CONFIG/local-allow-accepted.json` and that file is committed. `SecretCanary.ts bypass` reads the same layers.
2. **Identity** — `LIFEOS_CONFIG.toml` is canonical for every identity field it carries. The `daidentity` and `principal` keys in `settings.json` (provenance: USER overlay) are a runtime mirror and the fallback for installs with no config, and the `DA_IDENTITY.md` / `PRINCIPAL_IDENTITY.md` frontmatter is the last fallback. Hooks read the result via `hooks/lib/identity.ts` (`getIdentity()`, `getPrincipal()`, `getDAName()`, `getVoiceId()`).
3. **Skills** — private `_*` skills that need credentials/integration data read `LIFEOS_CONFIG.toml` via `loadLifeosConfig()` (for example, a scheduling skill reads the configuration for its calendar provider).
4. **Startup files** — at session start `StartupContext.ts` appends the Constitution, PRINCIPAL_IDENTITY, DA_IDENTITY and PREFERENCES as one system prompt. Every install loads them this way; a startup file that a user-written `CLAUDE.md` actively `@`-imports is left to that import (`StartupContext.claudeMdImports`), so it loads once; every other startup file still comes from StartupContext. Architecture, TELOS, projects and memory are not loaded at start: the Context map (Constitution § Context map, the principal's routes in Preferences § Context map) routes to each live source on demand. `StartupContext.STARTUP_FILES` is the one list of the startup set.

## Editing

- **Identity / voice / principal name / per-machine integrations** → edit `LIFEOS/USER/CONFIG/settings.user.json` (USER overlay) or `LIFEOS_CONFIG.toml`. Takes effect next SessionStart.
- **Hooks / permissions / system defaults** → edit `settings.system.json`. Takes effect next SessionStart.
- **Routing / subsystem pointers** → edit the Context map (Constitution § Context map; the principal's routes in Preferences § Context map). Takes effect next session.
- **Constitutional rules** → edit `LIFEOS/CONSTITUTION.md`. Takes effect next session.
- **Workspace roots** → the env variables `LIFEOS_TRUSTED_ROOTS` and `LIFEOS_PROJECT_ROOTS` in the `env` block of `settings.user.json` used to feed the Safety hook's auto-approve list and PreToolGuard's refusal of a new `.py` file. Both hooks were retired 2026-10-24, so nothing reads those variables now. Inline legacy scripting is held by native deny rules and new `.py` files in the tree by an `ask` rule (`Hooks/HookSystem.md` § Native enforcement). Security doc: `Security/README.md`.
- **Don't edit `settings.json` directly** — it's generated. `SettingsBackport.ts` copies a direct edit back into the USER overlay before the next merge, but the source files are where changes belong.

## Write-time enforcement

Each private tree's git `pre-commit` hook runs the leak scan (`LIFEOS/TOOLS/githooks/StagedLeakScan.ts`) on the staged bytes and refuses USER content in SYSTEM files. It fails closed: a deny-list that exists but cannot be read or compiled refuses the commit until it is fixed. Only an absent deny-list (a fresh install) scans nothing. Primary defense against drift; it catches violations at commit, whatever tool wrote the file, not at release time. The per-write `SystemFileGuard` hook that did this at write time was retired 2026-10-24.

## Two-repo sync

The two trees are physically separate git repos:
- `~/.claude/` → `<your-username>/.claude` (PRIVATE GitHub)
- `~/.config/LIFEOS/USER/` → `<your-username>/<your-user-data-repo>` (PRIVATE GitHub)

The two repos (`~/.claude` and the `~/.config/LIFEOS/USER` data repo) are committed, pushed, and version-tagged together by the private release skill's repo-sync intent — there is **no** pre-push auto-sync git hook (a stale claim corrected 2026-07-04). A "push both repos" invocation wraps the two-repo push with four boundary gates:
1. USER-zone leak check on pending `~/.claude` changes
3. Both remotes confirmed private via `gh api`
4. Post-push HEAD verification on both repos

**Pre-flight refuses to proceed if the public LifeOS repo appears in either remote** — the intent is explicitly for the two PRIVATE repos only. Public LifeOS release goes through the separate release candidate build described under Public releases.

## Public releases

Containment is by construction: only paths classified public are copied, so USER, MEMORY and private underscore-prefixed skills never enter the payload. The result is recorded in `rc.json` under `~/.claude/LIFEOS/LIFEOS_RELEASES/{VERSION}/`. Public publish is a separate explicit step.

The release skill's intents:
- **ReviewContainmentZones** — reconcile zone module against live tree (mandatory before any release build).
- **ReleaseCandidate**  — builds and checks the candidate in one pass, then tags both private repos on the green commit. It publishes nothing.
- **CreateRelease** — public publish, only after the release build's publishable check passes on that candidate.

## Migration history

- **Phase B (2026-05-21)** — `settings.json` split into `settings.system.json` (public) + `settings.user.json` (USER). `MergeSettings.ts` merges at SessionStart.
- **Phase C (2026-05-22)** — `CLAUDE.md` becomes thin router with direct `@`-imports of USER identity files. `PREFERENCES.md` created in `LIFEOS/USER/CONFIG/`. `CLAUDE.user.md` sidecar created and then deleted 2026-05-23 (merged back into `CLAUDE.md`) to keep every startup import explicit in one place (Claude Code follows nested `@`-imports only to a limited depth; public issue #2233, @jacobo-ortiz).
- **Phase E (2026-05-22)** — `SystemFileGuard` runtime write-time enforcement begins (retired 2026-10-24; the `pre-commit` leak scan took over).
- **Phase F (2026-05-22)** — `LifeosConfig.ts` typed loader + `LIFEOS_CONFIG.toml` populated. Private skills migrated from hardcoded credentials to `LifeosConfig.load()`.
- **Phase G (2026-05-22→23)** — separate private GitHub repo created for USER data. `~/.claude/LIFEOS/USER` becomes symlink to `~/.config/LIFEOS/USER`. Two-repo sync is handled by the private repo-sync intent (no pre-push git hook — stale claim corrected 2026-07-04). A two-repo-push intent ("push both repos") ships in the private release skill with four boundary gates.
- **Phase H (deferred)** — PR-time `DenyListCheck` via GitHub Actions; community v5→v6 migration tool.

## Pre-v6.0 history

The pre-Phase-A model used `LIFEOS_CONFIG.yaml` as a credentials store and a single `settings.json` directly edited by hand. There was no system/user boundary enforced at write time; defenses were release-time only. That model is retired — the contemporary architecture is the split + symlink + `LifeosConfig.ts` described above. The release tooling preserves a `settings.public.json` template for the public release path but the live system reads only from the split files.

## Examples

### One framework, two different machines

The whole split at its smallest: **two people install the same public LifeOS, and their running config comes out different.**

The system half is identical for both — same `settings.system.json`, same defaults, shipped in the public repo. What differs is the USER overlay each person keeps in their own private repo. At SessionStart, `MergeSettings.ts` deep-merges the two, and USER wins on any conflict:

- The shipped default sets a neutral notification voice.
- One person's `settings.user.json` names their own voice ID.
- After the merge, their `settings.json` carries *their* voice; the other person's carries the default.

Neither edited the system file. The framework stayed the same for everyone; the life on top of it stayed private to each.

### Which file do I edit?

The reinforcing rule is knowing where a change belongs — because `settings.json` is generated and editing it is wasted work:

- **Change your voice or principal name?** → the USER overlay (`settings.user.json`). It survives, and it wins the merge.
- **Change a system default or a hook?** → `settings.system.json`. It ships to everyone.
- **Change `settings.json` directly?** → don't. It's regenerated next SessionStart and your edit is gone.

The test is simple: is this *the framework* or *your life*? Framework goes in the system tree; your life goes in the USER overlay. The merge keeps them apart forever.

### The merge, at SessionStart

```mermaid
flowchart TD
    A[settings.system.json<br/>public defaults] --> C[MergeSettings.ts<br/>deep-merge, USER wins]
    B[settings.user.json<br/>private overlay] --> C
    C --> D[settings.json<br/>generated, read-only]
    D --> E[Claude Code reads:<br/>hooks, permissions, env, identity]
    F[Manual edit to settings.json] -.->|overwritten next SessionStart| D
```

The diagram is the boundary made mechanical: two inputs, one deterministic merge, one generated output the runtime actually reads. The dashed edge is why hand-editing the output never sticks — the next session rebuilds it from the two sources.

---

## Cross-references

- System/user boundary contract: `LIFEOS/DOCUMENTATION/SystemUserBoundary.md`
- Master architecture: `LIFEOS/DOCUMENTATION/LifeosSystemArchitecture.md`
- Release skill intents (private): the repo-sync intent, ReleaseCandidate, CreateRelease
- Hook system: `LIFEOS/DOCUMENTATION/Hooks/HookSystem.md` (Native enforcement, MergeSettings invocation)
