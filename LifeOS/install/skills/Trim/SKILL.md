---
name: Trim
evals:
  manual:
    reason: "a context reduction must be reviewed for preserving every distinct directive while improving the supplied file"
    falsifier: "the reviewer finds a distinct directive, safety requirement, or required reference lost in the trimmed result"
metadata:
  short-description: "Reduce oversized always-on context through approved merges and relocations while preserving directives. Excludes code refactoring and media trimming."
version: 1.0.1.6
description: "Shrinks an always-on LifeOS context file through a human-gated pass: deterministic GC of stale entries, then semantic merges and relocations, never dropping a directive. USE WHEN /trim, trim the context, trim PREFERENCES, this file is too big, reduce a doctrine file, prune an always-loaded file, fold the proposal inbox, shrink CLAUDE.md or DA_IDENTITY. NOT FOR code refactoring, trimming audio or video media (AudioEditor for audio), removing AI patterns from prose."
---

# Trim

Shrink an always-on context file that has gotten too big. `/trim <file>` walks the reduction, safest cuts first, never dropping a rule.

## Ideal State

- The trimmed file is measurably smaller by a re-run `wc -c`, and every distinct directive from the original still compels the same behavior.
- Every removal `LIFEOS/TOOLS/ProposalGC.ts` can make deterministically is made by it rather than by judgment, and every semantic MERGE, TIGHTEN or RELOCATE is one the human picked.
- The trim lands as its own commit in the repo that actually holds the file.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Trim** | `/trim <file>`, "trim PREFERENCES", "this file is too big", "reduce a doctrine file", "fold the proposal inbox" | `Intents/Trim.md` |

## Data & Config

Trim needs no Config.md. Everything it reads and writes is named here, with paths relative to the install root (`CLAUDE_CONFIG_DIR`, default `~/.claude`).

- The always-on set it measures and edits: the system prompt `LIFEOS/CONSTITUTION.md`, every startup file `LIFEOS/TOOLS/StartupContext.ts` lists (the identity files and the Preferences under `LIFEOS/USER/`), and the hook-injected memory files `LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md` and `LIFEOS/USER/DIGITAL_ASSISTANT/DA_MEMORY.md`. The set is read from `StartupContext.ts` each run, never hardcoded.
- The two commit repos: files under `LIFEOS/USER/**` commit to the private USER_DATA repo at `~/.config/LIFEOS/USER` (the target of the `LIFEOS/USER` symlink); every other file commits to the install-root repo `~/.claude` on `main`.

## Gotchas

- USER files commit to the USER_DATA repo, not `~/.claude`. The commit tool in the intent's Tool contract follows the `LIFEOS/USER` symlink and commits there; a `~/.claude` commit captures nothing under `LIFEOS/USER/` and is a false safety net.
- The autonomic memory loop may append proposals while you edit. If the tool reports a concurrent update, read the file again and include any new entries before writing.
- Orchestrate ProposalGC, never reimplement it. Its free, zero-risk removals often clear enough that no judgment-call edit is needed.

## Examples

```
User: "/trim PREFERENCES"
→ Trim intent
→ Fictional example. PREFERENCES 40,000 → 30,000 B (−25%). The operator chose to move
  skill-specific detail into a reference and approved the resulting edit.

User: "/trim"
→ Trim intent
→ No arg, so the largest file in the always-on set by `wc -c` is trimmed the same way.
```
