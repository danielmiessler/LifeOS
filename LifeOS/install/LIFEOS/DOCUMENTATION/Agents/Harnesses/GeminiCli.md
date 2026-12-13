---
version: 1.0.0.2
---

# Gemini CLI (key fallback)

The API-key path a Google worker lane falls back to when the Antigravity plan cannot serve a run. Every fact names its source and the date it was read. "CLI help" means the installed gemini's own `--help` output. `bun LIFEOS/TOOLS/HarnessContract.ts` fails when a flag, setting, feature or model below stops being offered, so run it before trusting this page after an update.

## 1. Version and access

- Installed: `gemini` 0.61.0 (`gemini --version`, 2026-12-09).
- Auth: `GOOGLE_API_KEY`, paid per token. Each run gets a scratch home whose `settings.json` selects API-key auth with telemetry, update checks and saved sessions off (GeminiProgress `scratchSettings`).

## 2. Models and levels

- Gemini models the key serves can run here. Gemini 4 Argon is retired. The thinking level goes in `settings.json` as a `thinkingConfig` override (GeminiProgress).
- Levels follow Google's documentation for each model, so `xhigh` falls to `high` where it is not documented. The run reports a lowered level (ISC-21).

## 3. Headless call

- `-p` runs non-interactively and is appended to stdin (CLI help, 2026-12-09).
- The flags we pass: `-m`, `--approval-mode` (`plan` for read-only, `yolo` inside the Seatbelt for builds), `--skip-trust`, `-o json` and `--include-directories`.
- The prompt goes on stdin.

## 4. Behaviour settings

- `--approval-mode` takes `default`, `auto_edit`, `yolo` or `plan` (CLI help, 2026-12-09).
- The CLI has no schema flag, so a caller's schema goes in the prompt on this path (ISC-20).

## 5. Answers, progress and usage

- `-o json` prints the response and per-model stats, from which tokens are read (lib/WorkerRun).

## 6. Confinement

- Runs under macOS Seatbelt with the worker profile. The child's environment is an allowlist that carries only the one key (GeminiProgress `childEnv`).

## 7. Limits and failure signals

- This path is pay-per-token and is used only for a model the plan does not serve (Router R456): a plan refusal, a sign-out or a limit retries once on the plan and then stops, never falling to the key. The run records why as `plan_fallback`. A `--plan-model` run has no key fallback and ends `unavailable`.

## 8. Where we use it

- `LIFEOS/TOOLS/GeminiProgress.ts`, the fallback half of the Google worker lanes.
