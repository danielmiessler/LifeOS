---
version: 1.0.0.2
---

# Antigravity CLI (agy)

Google's harness for the Neon and Carbon lanes on the Antigravity plan, used by the Google worker lanes and by single plan calls (AgyCall). Every fact names its source and the date it was read. "CLI help" means the installed agy's own `--help` output. `bun LIFEOS/TOOLS/HarnessContract.ts` fails when a flag, setting, feature or model below stops being offered, so run it before trusting this page after an update.

## 1. Version and access

- Installed: `agy` 1.5.27 (`agy --version`, 2026-12-09). It updates itself: 1.5.26 became 1.5.27 during a run on 2026-12-09, which is why the contract check exists.
- Sign-in: a Google AI subscription in the workers' agy home. Each run uses a throwaway copy of that home, and agy reads the sign-in once from a pipe on fd 3 (lib/AgyHome `signedInLaunch`).

## 2. Models and levels

- `agy models` lists what the plan serves as `<id>\t<label>` lines. On 2026-12-09 that was Neon (low, medium, high, xhigh), Carbon (low, medium, high), Hydrogen (low, medium, high, xhigh), three Orchestrator ids, and Claude Opus and Sonnet 5.5.
- The level is part of the model id (`gemini-4-neon-high`). `--effort` also exists (CLI help, 2026-12-09).
- Gemini 4 Argon and the Gemini 3.x Flash models are Enterprise-only (antigravity.google/docs/models, 2026-12-09). The plan refuses them with "invalid model selection" (probe, 2026-12-09).
- `lib/AgyCatalog.ts` reads the list once a day, and an unserved model goes straight to its fallback without starting agy (ISC-1, ISC-2).

## 3. Headless call

- `-p` (print) runs one prompt non-interactively (CLI help, 2026-12-09).
- The flags we pass: `--model`, `--output-format json`, `--print-timeout 0`, `--settings <json>`, `--disable-slash-commands`, `--json-schema` with a schema, `--conversation <id>` for a closing turn, and `--input-format stream-json` for a prompt too long for the command line.
- `--input-format stream-json` requires `--output-format stream-json` (CLI help, 2026-12-09).

## 4. Behaviour settings

- `--settings` takes session-only settings.json keys that are never saved (CLI help, 2026-12-09).
- `useG1Credits: false` keeps purchased AI credits from being spent once the plan's quota is gone. It is off by default (antigravity.google/docs/settings, 2026-12-09) and pinned off on every launch.
- `--disable-slash-commands` turns off slash-command and skill expansion in print mode (CLI help, 2026-12-09). A brief starting with `/usage` reached the model as text (probe, 2026-12-09).
- Plan calls pre-allow no tool (`permissions.allow: []`) and deny a shell command and a file write by rule (`permissions.deny: ["command(*)", "write_file(*)"]`, Router R448); a call handed no file denies `read_file(*)` too. A tool that headless agy auto-denies because it cannot prompt ends the run `SUCCESS` with an empty `response` and the stderr notice "no output produced"; a tool denied by rule comes back to the model as a tool error and the run still answers (probe, 2026-12-12).

## 5. Answers, progress and usage

- `--output-format json` prints one object with `status`, `response`, `usage` and `conversation_id`. `stream-json` prints NDJSON events for progress, tools and token usage (antigravity.google/docs/cli/headless, 2026-12-09).
- With `--json-schema`, the parsed answer is in `structured_output` and `response` holds it as a string (same page). We take `structured_output` first and fall back to JSON found in the prose only when that field is absent (ISC-7).

## 6. Confinement

- agy always runs under macOS Seatbelt (`sandbox-exec`) with our profile (lib/AgySandbox), in an empty folder or the task folder. It never runs unconfined.
- Modules that only launch agy load no secrets (Router R366; lib/AgyOutput, lib/AgyCatalog).

## 7. Limits and failure signals

- A finished run's status and error are agy's word. "invalid model selection", quota or rate-limit text, and a signed-out home each send the run to the key fallback (lib/AgyOutput `agyUnavailable`).
- Not yet observed: the exact message agy prints when the quota runs out with `useG1Credits` off (Harness model usage ISA, ISC-5 note).

## 8. Where we use it

- `LIFEOS/TOOLS/GeminiProgress.ts`: the Neon and Carbon worker lanes through `Worker.ts`. Carbon builds run on Orchestrator (Carbon) (`gemini-pro-orchestrator`). Gemini 4 Argon is retired. Neon builds and every read stay on the single model. `--plan-model <id>` names one exact plan model instead and has no key fallback.
- Why (head-to-head, 2026-12-09, four build tasks scored by hidden tests, one run each): every finished run passed every test. Orchestrator (Carbon) took 82–160 s on all four. Carbon at high took 271–275 s and hit the 8-minute limit on two. Orchestrator (Argon) passed all four on the plan, which serves Argon no other way. Orchestrator (Neon) was about 25% faster than Neon at high and used about 24% fewer output tokens, but Neon was never wrong or late, so it keeps its effort setting. The tasks were too easy to separate quality, so this settles speed and reliability only.
- `LIFEOS/TOOLS/lib/AgyCall.ts`: single plan calls (judges, WatchFilm, TightCut).
- `LIFEOS/TOOLS/lib/AgyCatalog.ts`: the plan's model list.
