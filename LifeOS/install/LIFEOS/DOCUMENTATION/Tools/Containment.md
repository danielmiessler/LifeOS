---
last_updated: 2026-09-15
version: 1.0.3.9
---

# LifeOS Containment Policy

> Containment zones draw the Life OS boundary at release time (`LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md`): the OS ships; the life never does.

**Status:** Authoritative. Contributors and future DA sessions read this before adding a new file.
**Enforcement:** the `pre-commit` leak scan (`LIFEOS/TOOLS/githooks/StagedLeakScan.ts`) reads the zone inventory on staged bytes. The leak scan replaced the runtime `SystemFileGuard` PreToolUse Write/Edit gate, which was restored 2026-05-21 in Phase E of the system/user separation rebuild (superseding the 2026-05-06 "release-build only" consolidation that had removed the prospective `ContainmentGuard.hook.ts`) and retired 2026-10-24.
**Zone inventory (authoritative):** `hooks/lib/containment-zones.ts` — the source of truth the release build imports.
**Last updated:** 2026-05-10

---

## The policy in one sentence

**Anything in the LifeOS tree that is not inside one of the currently-configured containment zones must be clean of personal identity, credentials, and infrastructure IDs.**

That is the rule. Everything else on this page is either a definition, a consequence, or a procedure.

---

## Zones are a living inventory, not a fixed set

There is no magic number of zones. LifeOS evolves — new sensitive surfaces appear, old ones get retired or relocated — and the zone list must keep up. The snapshot below reflects what's in `hooks/lib/containment-zones.ts` right now; check that file for the truth of the moment.

Today's zones:

| Name | Pattern(s) | What lives here |
|------|-----------|-----------------|
| `user-data` | `LIFEOS/USER/**` | Principal identity, TELOS, credentials, personal infra, contacts, finances, health, business |
| `config-secrets` | `settings.json`, `settings.local.json`, `.vscode/settings.json`, `.env`, `.env.*`, `LIFEOS/.env`, `LIFEOS/.env.*` | API tokens, allowed command lists, MCP auth |
| `runtime-memory` | `LIFEOS/MEMORY/**` | Work sessions, learnings, observability, research, raw data, bookmarks, relationship notes |
| `private-skills` | `skills/_*/**` (underscore prefix) | Principal-specific and proprietary skills |
| `install-state` | `history.jsonl`, `Plugins/**`, `plugins/**`, `debug/**`, `daemon/**`, `jobs/**`, `remote-settings.json`, `stats-cache.json`, `stats.json`, `ids.txt`, `checkpoint-repos.txt` (and the plugin registry files) | Claude Code runtime install state written by the harness |
| `private-infra` | `LIFEOS/PULSE/Assistant/state/**`, `LIFEOS/PULSE/logs/**`, `LIFEOS/PULSE/state/**`, `LIFEOS/PULSE/Observability/out/**` | Top-level private infrastructure (`LIFEOS/WORKFLOWS/v1/**` left this zone 2026-09-09 and ships as SYSTEM): DA assistant runtime state, planning docs, runtime logs/state, rendered HTML, Bunker app-harness code, watch workflows, scheduled tasks |
| `pre-sanitization-backups` | `LIFEOS/Backups/**` | Snapshots of SYSTEM files from before sanitization; never ship |
| `skill-runtime-data` | `skills/*/profile-data/**`, `skills/*/state/**` and `State/`, `cache/` and `Cache/`, `Logs/`, `.playwright-cli/`, `.cache/`, `node_modules/` variants | Runtime data that accumulates under public-named skills |
| `security-sdk-runtime` | `security/**` | Agent-SDK runtime and bootstrap state for security skills |

The underscore-prefix rule for `private-skills` is the interface contract. If a skill name does NOT start with `_`, that skill directory must be clean enough to ship to strangers.

---

## Mandatory zone review before every release candidate

Zones drift. Before cutting a release candidate:

1. Open `hooks/lib/containment-zones.ts`.
2. Walk `~/.claude/` at depth 1-2 (e.g. `ls -la && ls -la LIFEOS/ && ls -la skills/`) and compare against the zone list.
3. Ask, for every new top-level or first-nested dir since the last release:
    - Does it contain anything principal-specific? → **Add a zone or extend an existing one.**
    - Is it runtime state the harness writes? → **Add it to `install-state`.**
    - Is it clean-by-construction and intended for public? → **Leave it; document via README if its purpose is ambiguous.**
4. Update `CONTAINMENT_ZONES` and/or `PATTERN_ALLOWLIST_FILES` in `hooks/lib/containment-zones.ts` accordingly.
5. Commit the zone change BEFORE the release-candidate commit. The zone file is the contract; the release gates verify against it. Releasing against a stale contract is the failure mode this step exists to prevent.

**Rule of thumb:** if you look at the zone file and you cannot immediately tell that it matches reality, stop and reconcile before building a release.

---

## What "clean" means outside the zones

A file outside every configured zone is a policy violation if it contains any of:

- **Identity** — absolute user paths, personal email, personal domain names, principal-specific hostnames
- **Infrastructure IDs** — Cloudflare account or KV namespace IDs, ElevenLabs voice IDs, launchd bundle IDs, any UUID that identifies a specific account or resource
- **Secrets** — API tokens, private keys (`.pem`, `.key`), session cookies, OAuth refresh tokens
- **Private-tree references** — pointers to something only this machine has: a dated work-session path (`LIFEOS/MEMORY/WORK/<date>-<slug>`) or a dated incident citation (`INC-<date>-<slug>`)

The release build's checks enforce all four categories at release-build time; the `pre-commit` leak scan enforces the zone boundary at commit time between releases.

### Writing rule: shipped prose keeps the lesson, never the citation

The private-tree category is an **authoring** rule, so it is worth stating as one. When a rule, a gate, or a comment exists because something went wrong, the shipped file explains **what to do and why** — it never cites the private artifact that recorded it. A dated incident ID tells a public reader nothing except that something somewhere broke; the sentence "a DNS record was deleted without a restore plan, so destructive infra ops now require one" carries the entire value with none of the disclosure. Private files (anything inside a containment zone, and archived Algorithm snapshots) may cite freely — this rule binds only what ships.

Two harms motivate it, and neither is visible to the identity or secret gates: the reference is **dangling** for every reader who is not the maintainer, and the slug itself **discloses operational history** — which project broke, when, and how. Structural references stay: the naming convention `INC-YYYYMMDD-<slug>.md`, the `MEMORY/LEARNING/INCIDENTS/` directory itself, and generic tree paths (`MEMORY/KNOWLEDGE/`, `MEMORY/STATE/`, undated `LIFEOS/MEMORY/WORK/`) all describe structure every install has. Only the DATE makes a reference session-specific, which is why both gate patterns require one.

Enforced by **G25 private-tree refs**. It was added 2026-08-14 after a publish review found 98 such references across 38 shipped files — content that every other gate and three independent audits had passed, because nothing was looking for pointers *into* the private tree (G8 and G22 look for private *skill* references only).

The concrete patterns live in `LIFEOS/USER/SECURITY/DENY_LIST.txt`, which the release scan loads at run time. When a new principal-specific string enters the threat model, add it there.

---

## How to handle common situations

### I am writing a new file and it needs to reference the principal

Use `${HOME}`, `${LIFEOS_DIR}`, `${LIFEOS_DIR}`, or a configurable placeholder. Never hard-code absolute paths containing the principal's username in a public file.

### I am writing a new file and it needs secrets

1. Load from `process.env.X` at runtime.
2. Document the var name in the file itself, no default value that contains the secret.
3. Fallback path: read from `~/.claude/.env` directly (file is the canonical env source; on the dev machine `LIFEOS/.env` and `~/.config/LIFEOS/.env` are symlinks to it, but the installer does NOT create those symlinks — never compute the path as `$LIFEOS_CONFIG_DIR/.env`, which resolves to a file public installs don't have; public issue #1490). Use Node `fs.readFileSync` + a small parser, not a shared helper — no central env helper exists by design.
4. If the secret lookup misses, emit a single stderr warning and degrade gracefully — never silently continue with an empty string.

### I am adding personal notes, work sessions, or memory

Put them under `LIFEOS/MEMORY/**` (`runtime-memory`) or `LIFEOS/USER/**` (`user-data`) depending on whether they're system-captured or principal-authored.

### I am adding a new skill

- If the skill is general-purpose and intended for public users, put it at `skills/{Name}/` (no underscore). All content must follow the clean-outside-zones rule.
- If the skill is principal-specific (private email, calendar, personal finances, private data sources), put it at `skills/_{NAME}/` with the underscore prefix. The `_` is the interface contract — the release pipeline deletes all `skills/_*/` wholesale.

### I am adding a new top-level dir that should be private

Add its pattern to `CONTAINMENT_ZONES` in `hooks/lib/containment-zones.ts` (create a new zone or extend an existing one), then commit. The release gates pick up the new zone automatically.

### I am writing documentation that references the principal as author

Two patterns, pick one:

- **Genericize:** no principal name in the prose. Describe the role, not the person.
- **Frame as example:** explicitly mark principal-authored artifacts as examples the reader can adapt.

Do not write docs that assume the reader IS the principal. The LifeOS public release has an unknown future user as the reader.

### The file must contain a pattern in order to detect or block it

Example: a release-build scanner or its test fixtures may have to embed principal patterns to scan for them at release time. That is a legitimate exception.

Record such files in `PATTERN_ALLOWLIST_FILES` in `hooks/lib/containment-zones.ts`, with a note in the living appendix below explaining why the exception exists.

---

## Release pipeline — how the policy is verified

The release candidate build produces a release. A zone in `containment-zones.ts` and a line in `classification.txt` must not contradict each other. The steps below describe what the build does.

1. **Zone review** — per the mandatory step above. Happens before anything else.
2. **Source audit** — grep the live tree against the identity plus CF-ID pattern list. Every hit outside the configured zones is a policy violation; fix at source (sanitize, relocate, or allowlist with justification).
3. **Export** — the build copies only the paths classified public (plus unruled files a shipped file imports or loads), from git objects at the pinned commit, so zone contents (USER, MEMORY, private underscore-prefixed skills) are never copied. It overlays the public `settings.json` and `LIFEOS_CONFIG.toml` templates (the release ships no CLAUDE.md since 2026-11-08) and reshapes the result into the shippable `LifeOS/` skill. That skill is the published release, not a clone of the tree.
4. **The checks run against the exported payload, all at once:**
    - **Classify:** every path has a verdict; a newly public path ships, an unruled file ships only when a shipped file imports or loads it and is withheld otherwise, and only a rule error or a shipped file loading a private or missing file fails.
    - **Scan:** identity strings, hard-coded infrastructure identifiers, secret shapes (trufflehog included), home-path literals, customer data, placeholder leaks and foreign data. Identity patterns load at run time from the deny list.
    - **References:** every path, import, skill name, hook and command a shipped file names resolves to something the payload carries, and no shipped file names a private skill (the `_` prefix is the privacy contract).
    - **Contract:** the install contract, the shape of the public settings, version consistency and size.
    - **Boot:** a throwaway HOME on the host installs the payload, with every core service declined, and boots Pulse on a spare port; the prebuilt dashboard under `LIFEOS/PULSE/Observability/out/` is scanned like any shipped file.
    - **Needles, review, experience:** a brute-force sweep for known sensitive literals, a two-vendor read of every shipped text file, and the install-experience tests. Fresh checks of host wiring, components and documentation gate the cut. The daily `/ic` summary remains advisory.
5. **Every check passes → the candidate is green.** Any fail → fix source or refine the classification; never hide with allowlist unless the file legitimately needs the pattern.
6. **Public publish is a separate step.** The shippable release artifact is the self-contained `LIFEOS/LIFEOS_RELEASES/{VERSION}/LifeOS/` skill. It stays under `LIFEOS/LIFEOS_RELEASES/{VERSION}/` until a deliberate publish action ships it to the public repo.

---

## Shrinking-allowlist discipline

`PATTERN_ALLOWLIST_FILES` in `hooks/lib/containment-zones.ts` lists files the enforcers skip. **Every entry is a TODO**, not a feature. The ideal end state is the minimum set of files that must embed patterns in order to detect or document them.

Every other entry should be removed by sanitizing the source file (preferred) or relocating it into a zone. Before adding a new allowlist entry, add a row to the living appendix below explaining why sanitization is not feasible.

---

## Living appendix — currently-allowlisted files and their disposition

Populated by the audit. Updated as files are sanitized or relocated.

| File | Reason listed | Disposition |
|------|---------------|-------------|
| `hooks/lib/containment-zones.ts` | Zone inventory module the release build imports from | **KEEP** — legitimate exception |
| `LIFEOS/DOCUMENTATION/Tools/Containment.md` | Policy doc describes zones and references patterns categorically | **KEEP** — legitimate exception |
| `skills/CreateSkill/Intents/ValidateSkill.md` | Lists example patterns a skill author should NOT hardcode | **KEEP** — legitimate exception |
| `LIFEOS/TOOLS/SessionHarvester.ts` | Comment references derivation, not literal path | **KEEP** — uses `CLAUDE_DIR.replace(...)` dynamically |
| `LIFEOS/TOOLS/gmail.ts` | Uses `homedir()` at runtime, not a literal path | **KEEP** — dynamic resolution |
| `LIFEOS/PULSE/checks/health.ts` | Hardcoded site list for health monitoring | **TODO-REFACTOR** — move site list to `LIFEOS_CONFIG.toml`, read at startup |
| `agents/<agent>.md` | Write-permission path literals in agent definitions | **TODO-REFACTOR** — verify env-expansion support in Claude Code agent spec, then replace with `${HOME}/.claude/...` |
| `README.md`, `LIFEOS/DOCUMENTATION/BrandAssets.md` | Author attribution (blog and social links, contributor credits) is by design and already public; allowlisting also skips the token sanitizer so the links ship intact | **KEEP** — legitimate exception |
| `skills/LifeOS/SKILL.md`, `skills/LifeOS/INSTALL.md`, `skills/LifeOS/install/install.sh` | The shipped install path embeds the public install URL by design; only the install-domain pattern fires | **KEEP** — legitimate exception |
| `skills/Fabric/Patterns/create_quiz/README.md`, `skills/Fabric/Patterns/analyze_answers/README.md` | Standard ML terminology that trips the identity pattern | **KEEP** — legitimate exception |

---

## Updating this policy

Edit this file directly. Commit with a message that starts with `policy:` so it's easy to find in git log. After any policy change, re-run the release candidate build and verify nothing regresses.

---

## Examples

### One string, caught before the world sees it

A contributor adds a troubleshooting doc under `LIFEOS/DOCUMENTATION/` and, to make the fix copy-pasteable, drops in the exact command they ran — which includes an absolute home path and a Cloudflare account ID. The doc sits outside every containment zone, so it must be clean. It isn't.

Nothing is guaranteed to stop the write itself, and the commit-time leak scan refuses only what the deny list already knows. The catch comes at release build: the build exports only the public paths and scans the payload, where the `home-path-literal` class flags the `/Users/<name>/…` path and the `infra-identifier` class flags the account ID. The build stops with both hits named. The fix is at the source, never the allowlist — swap the path for `${HOME}` and load the ID from `process.env` at runtime. Re-run, checks green, ship.

### Where a string lives decides whether it's a problem

The same account ID is harmless or fatal depending only on where it sits:

- **Inside a zone** — a file under `LIFEOS/USER/**` or a `skills/_*/**` dir can hold real IDs, paths, and tokens. The release deletes those zones wholesale, so the bytes never reach the public tree. No violation.
- **Outside every zone** — the identical string in a public-tree doc is a policy violation, because that file ships.

Placement is the whole game: put private content in a zone, or genericize it in prose. The one narrow exception is a file that must embed a pattern *in order to detect it* — the scanner itself, this policy doc. Those are listed in the allowlist, and every entry there is a standing TODO, not a blessing.

```mermaid
flowchart TD
    A[Live tree] --> B[Clone to staging]
    B --> C[Delete zone contents]
    C --> D[Gates scan staging tree]
    D --> E{Identity, CF ID,<br/>or secret found?}
    E -->|outside a zone| F[Build fails — fix at source]
    E -->|none| G[Ready for release]
    F --> A
```

The diagram shows why placement is everything: zone contents are gone before the scan runs, so the gates only ever see what is meant to be public — and any private string that survives into that tree stops the build.

---
