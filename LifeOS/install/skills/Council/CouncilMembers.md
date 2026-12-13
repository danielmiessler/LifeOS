# Council Members

A council member is one strong model from one lab, given the same brief as every other member. There are no personas to write: the tool builds the brief from the question, the options and the context files, and sends the same bytes to every seat (§ Launch).

## Why one brief

A model handed a persona performs it. Told it "believes push-first and will attack SSE", it argues that whether or not the evidence does, so the disagreement on the page was written before anyone had thought about the question. Several strong models from different labs, each asked honestly for its own conclusion, disagree only where the question is actually hard, and agree only where the evidence points one way. Both of those are worth knowing, and neither can be read off a transcript in which the parts were assigned.

The difference between members is their lineage: different training data, different habits, different blind spots. That is the only difference a council is built on, so it is the one the tool protects.

- **Same bytes.** One system prompt and one round-one prompt for every member; the run file records their hash and `check` refuses a run where a member's differs. The hash covers what Council sends; each lab's transport then adds its own fixed wrapping (the Google lane, for one, appends a JSON-only line), the same for every question.
- **Blind first.** Round one is one prompt sent to every seat at once, so no member sees another's answer before it commits.
- **Letters, not names.** In cross-examination members see each other as A, B, C and D. No prompt the tool writes names a lab or a model, so an argument is weighed for what it says and not for who said it. The transcript the reader gets names each member by the model that ran.

## The labs

| Seat | Lab | Runs through |
|---|---|---|
| A | Anthropic | the `claude` login, on subscription |
| B | OpenAI | the `codex` login, on subscription |
| C | Google | the Antigravity plan login first; the Gemini API on `GOOGLE_API_KEY`, paid per token, when the plan cannot serve the call |
| D | xAI | `LIFEOS/TOOLS/GrokQuery.ts` on `XAI_API_KEY`, paid per token; xAI has no subscription path |

Each seat runs its lab's strongest model at the depth's level unless the skill's user config names another model for it: `seat_models` in `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Council/config.json` maps a lab to a registry key in `LIFEOS/TOOLS/models.ts` (`{ "seat_models": { "google": "<key>" } }`). It stays one seat per lab: a second model from a lab already seated would answer with that lab's habits twice, and the map would count the echo as agreement. A named seat is held to its model, so an answer from another model of the same lab is dropped and the lab named missing. The Anthropic and Google seats can be named; the OpenAI lane picks its model from the level alone, and the xAI seat runs the registry's one Grok model at every depth.

Four labs is the default and two is the floor. `--members anthropic,openai` leaves a lab out on purpose; a lab that fails during a run is named missing and the council goes on with the rest, as long as two labs remain.

## Launch

The tool is the launch. Each member is one direct call through `LIFEOS/TOOLS/Inference.ts` on its own lab's vendor (the xAI member through `LIFEOS/TOOLS/GrokQuery.ts`, the one tool that reaches xAI, so its key loading and its refusal of credential-shaped text apply), all members of a round in parallel:

```bash
bun ${LIFEOS_SKILL_DIR}/Tools/Council.ts run --question "<the decision>" [--option "<option>"]... [--context <file>]... [--depth quick|full|deep]
```

- **No fallback:** every call runs with vendor fallback off (the tool's equivalent of `--no-fallback`). Without it a lab that fails is answered by another and the council quietly loses a lineage. A member whose answer came from another lab is dropped and named, never retried and never kept.
- **Depth:** `quick` runs each lab at level `high`; `full` and `deep` run each at `max`, its top model, and `deep` allows one more round (Google has one top model for both levels, so the level changes nothing there; a Claude member that ran below the tier asked for is marked in the transcript as having run below the level), for when the principal asked for depth or the decision is expensive to get wrong. Levels resolve to models in `LIFEOS/TOOLS/models.ts`; never name a model here.
- **Lookups:** a member has no tools. Whatever it needs to know goes in a context file, read whole; a fact nobody has measured is a Research run before the council, never a guess inside it.
- **The model that ran:** each member is recorded with the model its lab reported, and a member with no executed model is retried once and then named missing.

Council members use direct calls to deliver the requested brief without injecting the coordinating agent's full context.

## What a member is asked

Round one asks for a position, the reasoning that carries it, the strongest objection to its own position, what would change its mind, and a confidence. Each later round shows every member's current position and reasoning and the objections raised against this member last round, and asks for a stance toward every other member (agree, partial or disagree, with the strongest specific objection and anything conceded), then its position as it stands and whether it changed. The exact shapes are in `Tools/Council.help.md`.
