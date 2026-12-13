---
version: 1.0.0.0
---

# Codex CLI

The OpenAI harness behind the Sol and Astra lanes, the Workflows agent step, the codex inference path and CodexResearcher. Every fact names its source and the date it was read. "CLI help" means the installed codex's own `--help` output. `bun LIFEOS/TOOLS/HarnessContract.ts` fails when a flag, setting or feature below, or the Astra model at an effort we run, stops being offered, so run it before trusting this page after an update.

## 1. Version and access

- Installed: `codex-cli 0.174.0` (`codex --version`, 2026-12-09).
- Sign-in: the ChatGPT subscription through `auth.json` in the codex home. Each run gets an isolated home holding only a link to that file (CodexProgress `buildIsolatedCodexHome`, CodexResearch). No API key reaches a worker (CodexChildEnv drops the key variables when a sign-in exists).

## 2. Models and levels

- The model list and each model's levels come from `codex debug models` (2026-12-09). `gpt-6.2-sol` lists `low`, `medium`, `high`, `xhigh`, `max` and `ultra`, defaults to `low`, and offers the `fast` and `ultrafast` speed tiers.
- We run agents at `high` and never `max` or `ultra` (PREFERENCES § Routing). A run's closing turn runs at `low`.
- Model ids live only in `LIFEOS/TOOLS/models.ts`.

## 3. Headless call

- `codex exec` reads the prompt from stdin with `-` (CLI help, 2026-12-09).
- The flags we pass: `--model`, `-c key=value`, `--strict-config`, `--skip-git-repo-check`, `--cd`, `--json` (events on stdout), `-o` (the final message to a file), and `--output-schema` when the caller gives a schema.
- A closing turn runs `codex exec resume <thread>` with the same profile. `resume` takes no `--cd` (CLI help, 2026-12-09).
- `codex exec review --commit|--base|--uncommitted` exists (CLI help, 2026-12-09). On our own commits it found 14 of 33 later-fixed defects against the open audit's 19, so second looks stay on the audit (Harness model usage ISA, ISC-19).

## 4. Behaviour settings

- `approval_policy="never"` is set on every launch and closing turn. It is the documented non-interactive value and ends the per-run "configured to ask a human" warning (Codex docs, Non-interactive mode, 2026-12-09). Confinement stays with the permission profile.
- `web_search` takes `disabled`, `cached` or `live` (Codex docs, Web search, 2026-12-09). Worker runs set `cached`, research sets `live`, and the text-only inference path sets `disabled`. An invalid value fails `codex -c` (probe, 2026-12-09).
- Feature switches are `-c features.<name>=false` or `--disable <name>`. Worker runs turn off apps, plugins, remote_plugin, the three browsers, computer_use, image_generation and both multi_agent features. `view_image` stays on, and so does `code_mode_host`, which web search runs through. Names come from `codex features list` (2026-12-09). An unknown feature name is accepted silently (probe, 2026-12-09), which is why the contract check reads the list.
- `codex debug prompt-input` shows the model-visible prompt. Those switches took a worker's prompt from 70,407 to 65,956 characters (2026-12-09).

## 5. Answers, progress and usage

- `--json` prints NDJSON events. `thread.started` carries the thread id, and each `turn.completed` carries `usage` (`input_tokens`, `cached_input_tokens`, `output_tokens`, `reasoning_output_tokens`), observed 2026-12-09.
- A run counts only its own lines, read from the byte offset where it started, because a slug's events file collects every run on it (CodexProgress, ISC-15).
- `--output-schema <file>` holds the final message to a JSON Schema (CLI help, 2026-12-09).

## 6. Confinement

- No `--sandbox` on worker runs: a per-run permission profile passed as `-c` settings is the whole reach. It is checked in force with `codex sandbox` before the run, and the run starts on exactly the checked arguments (CodexProgress `permissionArgs`, `profileRefusal`).
- The child's environment is an allowlist (CodexChildEnv), never a copy of the parent's.
- Research runs `--sandbox read-only` with the shell tools off (`shell_tool`, `unified_exec`, `shell_snapshot`), so the model reaches no file.

## 7. Limits and failure signals

- Unknown `-c` keys are accepted silently (probe, 2026-12-09). Only enum values such as `approval_policy` and `web_search` are checked.
- `--strict-config` refuses unrecognised fields in `config.toml` (CLI help, 2026-12-09). Isolated homes carry no `config.toml`.

## 8. Where we use it

- `LIFEOS/TOOLS/CodexProgress.ts`: Sol and Astra through `Worker.ts`.
- `LIFEOS/TOOLS/Inference.ts`: `codexInferenceArgv`, the text-only subscription path.
- `LIFEOS/TOOLS/CodexResearch.ts`: CodexResearcher and the Research skill.
- `LIFEOS/WORKFLOWS/engine/steps/agent.ts`: Workflows agent steps, on the CodexProgress profile.
