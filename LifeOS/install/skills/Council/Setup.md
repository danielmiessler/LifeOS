# Council

Status: test -f ~/.codex/auth.json && echo ok · optional

## What it does

Council puts one decision to one strong model from each of four labs, with the same brief and no personas, so the weak parts of an idea show up before you commit to it. `Debate` runs a blind round and then cross-examination, and ends in a verdict; `Quick` runs the blind round only and ends in a Proceed, Reconsider or Need full debate call. Each member is one direct model call, and the members come from different labs so the council does not share one lineage's blind spots.

The Anthropic member runs on your Claude login, which every LifeOS install has. The OpenAI member runs through `LIFEOS/TOOLS/Inference.ts --vendor openai --no-fallback`, which needs a ChatGPT subscription login. The Google member runs through `--vendor google`, which runs on the Antigravity plan through the signed-in `agy` command, and needs a Gemini API key only for a Google model the plan does not serve. The xAI member runs through `LIFEOS/TOOLS/GrokQuery.ts`, which needs an xAI API key and is billed per token. A lab that is not set up fails and the transcript names it as missing; the council still runs when two labs answer, and stops with exit 2 when only one does.

## Fill in

Install the `codex` command-line tool and sign in once:

```bash
bun install -g @openai/codex
codex login
```

For the third lab, install Google's `agy` command and sign in to your Antigravity plan. A Gemini API key from Google AI Studio, added to `~/.claude/.env` as `GOOGLE_API_KEY`, is needed only for a Google model the plan does not serve.

For the fourth lab, add an xAI API key to `~/.claude/.env` as `XAI_API_KEY`. A council sends its question and every context file to each lab seated, so check that your install's vendor policy (PREFERENCES § Model selection) covers xAI for what you put in front of a council, or leave the seat out with `--members anthropic,openai,google`.

There are no members to define: every member gets the same brief, built from your question. Your own defaults, if you want any, go in a `PREFERENCES.md` under `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Council/`, which overrides the skill's.

## Accounts and secrets

- A ChatGPT subscription, signed in with `codex login`, which stores the login in `~/.codex/auth.json`. No API key is used on this path.
- A logged-in `claude` command for the Anthropic member.
- An Antigravity plan signed in with `agy` for the Google member; `GOOGLE_API_KEY` in `~/.claude/.env`, billed per token by Google, only for a model the plan does not serve.
- `XAI_API_KEY` in `~/.claude/.env` for the xAI member, billed per token by xAI; there is no subscription path.
- `--no-fallback` is deliberate: without it a failed lab would be answered by another and the council would quietly lose a lineage.

## Prove it works

```bash
test -f ~/.codex/auth.json && command -v codex && echo "openai lane ready"
bun ~/.claude/LIFEOS/TOOLS/Inference.ts --help
bun ~/.claude/skills/Council/Tools/Council.ts --help
```

The first prints the path to `codex` and `openai lane ready`; with either piece missing it prints nothing. The second prints the one-line usage (`Usage: bun Inference.ts [--level low|medium|high|max] [--vendor openai|anthropic|anthropic-api|google] ...`) and exits 1 by design, since no prompt was given. The third prints the Council tool's `run`, `check` and `render` usage and exits 0, with no model call, on any install.

To prove a lab end to end, make one small live call: `bun ~/.claude/LIFEOS/TOOLS/Inference.ts --level low --vendor openai --no-fallback "Reply with one word." "Say OK."` should print a short answer, while a missing login exits 1 with `no ChatGPT subscription login`; the same command with `--vendor google` proves the Google key. Then ask your assistant for "quick council check: should a small team pick WebSockets or server-sent events for live updates?" and expect four members, each named by the model that ran, a Proceed, Reconsider or Need full debate call, and any lab that did not answer named as missing.
