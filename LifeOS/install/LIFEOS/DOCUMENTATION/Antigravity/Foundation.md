# Antigravity front door: project foundation

This opt-in foundation creates project-local Antigravity rules and skill entry points. It does not modify global Antigravity or Claude configuration. Mount once per project; paths must refer to a LifeOS installation accessible to the agent. Antigravity may request permission to read files outside the project. Its own permissions and sandbox remain authoritative.

## Install and remove

From a terminal, run the following with Bun installed. Replace both paths with your own; in PowerShell keep the quotes around paths with spaces:

```powershell
$install = 'C:\path to\lifeos-install'
$project = 'C:\path to\project'
bun "$install\LIFEOS\ANTIGRAVITY\Mount.ts" --workspace "$project" --install "$install"
bun "$install\LIFEOS\ANTIGRAVITY\Mount.ts" --workspace "$project" --install "$install" --check
bun "$install\LIFEOS\ANTIGRAVITY\Mount.ts" --workspace "$project" --install "$install" --unmount
```

The install root contains `LIFEOS/` and `skills/`. The command does not create the project. Default install root is inferred from the location of `Mount.ts`; an explicit `--install` avoids ambiguity. No shell is used to execute these paths.

It generates `.agents/rules/lifeos-foundation.md`, small `.agents/skills/lifeos-*/SKILL.md` entry points and `.agents/lifeos-foundation/manifest.json`. The rule points to the live algorithm and system prompt; entry points instruct Antigravity to read each full skill and resolve dependencies from the original directory. They are pointers, not independent copies of the skill resources. A skill may depend on tools or integrations that do not work in Antigravity. Invocation, source-file access and algorithm/ISA compliance require runtime testing.

Existing files at managed paths are never adopted or overwritten. A repeat mount verifies owned file hashes and restores missing owned files; changed files or a different install cause an error. To update the generated catalog after adding or changing skill descriptions, unmount and mount again. Unmount refuses modified files and removes only matching tracked files; unrelated files are kept. Keep a backup of any edited managed file before resolving a conflict.

The manifest is written before managed content so an interrupted mount can be retried or unmounted. An exclusive `lock` file prevents concurrent operations. An abrupt termination can leave `.agents/lifeos-foundation/lock`; after independently confirming no mount/unmount is running, remove **only that lock file** and retry. If termination occurred before the manifest was written, inspect the state directory and, only if it is empty after lock removal, remove that empty directory before retrying. Never remove an unfamiliar file to recover. Malformed manifests cause a refusal, not replacement. Concurrent hostile filesystem modification and reparse-point races are not a supported security boundary; run only in a workspace controlled by trusted local users. If a parent directory is a symlink or junction the command refuses it.

`--check` verifies the manifest and file hashes only; it does not prove Antigravity discovered or invoked anything. Doctor's `antigravity-cli` capability checks whether `agy` is on PATH only. Its `live` label, if shown, refers **only to executable detection**, not authentication, configuration or functionality. Discovery and runtime verification remain manual.

## Explicit Cortex access and privacy

The rule mentions `bun "<install>/LIFEOS/TOOLS/Cortex.ts" search "<query>"`. This is explicit local access, subject to Antigravity's native permissions. Unless `--memory-root` is supplied, Cortex resolves the normal LifeOS memory root, which may contain cross-project personal data. This integration does not restrict that corpus by project; choose a synthetic or explicitly authorised root. No memory is injected, extracted or written automatically.

## Manual runtime acceptance (isolated profile or VM only)

The following are a test procedure, not a claim that it has been run. In a separate Windows user or VM, install and authenticate Antigravity and Bun independently. Use a disposable LifeOS installation with no personal memory and a disposable project. Set `$install` and `$project` as above, and ensure the Antigravity profile and LifeOS paths do not point to your normal installation.

```powershell
agy --version
New-Item -ItemType Directory -Force "$project" | Out-Null
bun "$install\LIFEOS\ANTIGRAVITY\Mount.ts" --workspace "$project" --install "$install"
bun "$install\LIFEOS\ANTIGRAVITY\Mount.ts" --workspace "$project" --install "$install" --check
Set-Location "$project"
agy
```

In the fresh Antigravity session, inspect its rule and skill customizations (for example `/skills` in the CLI). Check that `lifeos-development` is listed. Invoke `/lifeos-development` on a tiny synthetic task and inspect the tool trace to confirm it read the **original** `skills/Development/SKILL.md`, rather than merely repeating the entry-point name. Ask which LifeOS rule was loaded and inspect the customization view. Record screenshots or runtime trace; a model answer alone is not evidence of discovery. If the CLI does not show the skill or cannot access the source, mark the test failed or blocked, not passed.

For Cortex, make a separate synthetic corpus and verify a local explicit query first:

```powershell
$memory = Join-Path $project 'synthetic-memory'
New-Item -ItemType Directory -Force $memory | Out-Null
@'
---
id: synthetic-foundation-test
title: Synthetic engineering decision
source: manual-test
created: 2026-01-01
---
The synthetic project uses cobalt-otter indexing.
'@ | Set-Content -Encoding utf8 (Join-Path $memory 'decision.md')
bun "$install\LIFEOS\TOOLS\Cortex.ts" search 'cobalt otter' --memory-root "$memory"
```

Then in a **fresh** AGY session explicitly ask it to run that same search with the synthetic root. Check the tool trace and returned ID/provenance. This tests explicit access only; it does not demonstrate automatic retrieval, cross-harness memory, or isolation of the default corpus.

## Scope and previous regression findings

The foundation includes no lifecycle bridge. Original assertions about Claude hook fan-out, native hook response formatting, prompt blocking, permission mirroring, session capture, shadow transcripts and automatic context injection are **not applicable**: those capabilities were removed, not repaired. The original security-setting, preservation, ownership, idempotency, rollback, path, size, diagnostics and discovery concerns are covered by the tracked `Foundation.test.ts` or remain explicitly unverified above. The Windows junction fallback is not used; generated files are regular files, with no copy fallback or junctions.

| Original regression concern | Foundation treatment |
| --- | --- |
| Repeated mount and check | Tracked idempotency and recovery tests; no junction/copy fallback |
| Check claiming live functionality | Check reports file integrity and explicitly marks runtime unverified |
| Security settings overwritten | No settings writes; preservation test |
| Invalid settings replaced | Settings are not parsed or written; malformed-user-settings test |
| Unreported settings reformat | Not applicable: no settings rewriting |
| Foreign skill incorrectly reported as drift | Project-scoped ownership; other skill directories are not enumerated or changed |
| Read-rule mirror and `Path` | Removed from scope; native permissions remain authoritative |
| SessionStart block | Removed from scope; no prompt hook |
| Windows shell hook quoting | Removed from scope; no generated hooks or shell execution |
| `CommandLine` mirror | Removed from scope; native permissions remain authoritative |
| PreToolUse denial shape | Removed from scope; no hook response generation |
| Existing hooks overwritten | No hook writes; preservation test |
| Existing `AGENTS.md` overwritten | Rule is separate; preservation test |
| Unrelated commands moved | No retire/move logic; preservation test |

Unsupported: automatic memory injection/extraction, session capture, permission mirroring, cross-vendor auditing, lifecycle hooks, ACP, RTK and OpenCode Go inference. No provider fallback is implemented.

## Future lifecycle adapter (separate contribution)

Design against the versioned native event schemas, with one event-specific input/output adapter per event and tests replaying real, sanitized payloads. Register only documented hooks. Bind approval to the complete set of executable commands, make modifications require renewed consent, and preserve the platform's permissions. Define privacy, per-project state, concurrency and failure semantics before adding collection or memory; prove blocking and capture with isolated real-runtime tests. Do not execute arbitrary Claude hook registrations implicitly.
