---
last_updated: 2026-12-05
last_updated_by: da
last_reviewed: 2026-11-10
last_reviewed_by: da
convention: lifeos-freshness-v1
version: 3.0.1.5
---

# The Router — who runs what, on which model, at what effort

> **The Router is a registry and a status check.** The session owns routing decisions so per-prompt routing machinery is unnecessary. The session model reads PREFERENCES § Routing and decides who runs each piece itself. What remains answers one question: which model does each agent run, and is the lineup consistent.

The Router owns dispatch resolution: an agent is named for the model it runs, its lane resolves in one registry, the helper spawns the right vendor at the right reasoning effort, and the plugin's dispatch line shows what ran. A lineup change is a one-line registry edit that every surface follows.

- **Canonical CLI:** `bun LIFEOS/ROUTER/Router.ts lanes | resolve <phrase> | status | models [--files]` · modes: `bun LIFEOS/ROUTER/Mode.ts status | on | off | toggle`
- **Registry:** `LIFEOS/TOOLS/models.ts` (data, never policy)
- **Policy:** PREFERENCES § Routing, the only normative statement of routing

---

## Rules

The session applies the installation's routing rules from `LIFEOS/USER/CONFIG/PREFERENCES.md` § Routing. This document describes the code and holds no rule.

## The pieces

| Piece | Where | What it does |
|---|---|---|
| **Registry** | `LIFEOS/TOOLS/models.ts` | The tables code imports when it must name a model: `WORK_LADDER` (level → the agents that carry dispatched work), `EFFORT_MODEL` (Claude tier per level: wrappers and the inference fallback), `CROSS_VENDOR` (every non-Anthropic lane, keyed by agent name with a lower-cased first letter), `INTELLIGENCE_AGENT` (spoken level → agent), pricing, egress classes. Data only. |
| **Roster** | `agents/*.md` | One file per dispatchable agent, named for its model. A codex-backed agent's lane is its name (or an explicit `lane:` key); a Claude-side agent carries a tier alias in `model:` or inherits the session carrier. |
| **Status** | `LIFEOS/ROUTER/Router.ts` | `lanes` prints every agent's runtime, lane, vendor, effort and access; `status` exits 1 when an agent resolves to no lane, a spoken level dangles, the ladder breaks its policy (the low rung is Haiku in-process at effort high; Haiku is never a codex wrapper or an `EFFORT_MODEL` level), or a setting, agent, command or skill sets effort below medium or to max, an agent file sets anything but high, or a settings file sets a standing xhigh. |
| **Dispatch resolution** | `hooks/AgentInvocation.hook.ts`, `LIFEOS/TOOLS/HookBridge.ts codex-lanes`, the `LifeOSHooks` plugin `agent.spawn` | At the moment of an `Agent()` call the lane resolves the same way in all three places: `lane:` frontmatter wins, else the type's lower-cased name, looked up in `CROSS_VENDOR`; otherwise the Claude tier or inheritance. The plugin draws the `⑂ ROUTER` line naming the model (`hooks/lib/route-label.ts`, with a byte-identical copy in the plugin). |
| **Helper** | `LIFEOS/TOOLS/Worker.ts <sol\|astra\|neon\|carbon>`, over `CodexProgress.ts` and `GeminiProgress.ts` | The one way a worker lane runs: resolves the lane to an ID, spawns `codex exec` (Sol, Astra) or agy on the Antigravity plan (Neon and Carbon, with Carbon builds on Orchestrator (Carbon)), with the Gemini CLI on the key as the fallback only where Router R450 allows the key (never for a lost sign-in), at the stated effort and sandbox, and writes the same result files for each, so `wait` and `check-handback` read every lane alike. `--host <fleet machine|auto>` runs a codex lane on a fleet machine while its files and record stay here (`Fleet/FleetSystem.md` § How a worker lane runs remotely). Agent files name lanes, never IDs. |
| **Codex-side router** | none | The Codex ModelRouter was removed 2026-10-16: Codex runs no model router and picks its own agents and effort. |
| **Eval routing** | `LIFEOS/ROUTER/EvalRoute.ts` | Which model an eval uses. The model under test is the carrier on the anthropic vendor with no fallback, and a trial served by another tier is voided; judges ride the helper lanes in `USER/CONFIG/inference-vendor.json`. |
| **Request shape** | `LIFEOS/ROUTER/Shape.ts`, `hooks/lib/prompt-shape.ts` | Reads the tokens in the principal's own prompt that set a request's shape (`dw`, a trailing time such as `10m`, `uc`, the `p` levels), draws one ⏱️ SHAPE line, logs ids and times to `deadlines.jsonl`, and keeps the session-shape file the statusline reads. It never starts a Workflow. |
| **Fable budget** | `LIFEOS/ROUTER/FableBudget.ts` | How much Fable room the principal's subscriptions have (§ Fable budget). The open status gates `FableRoute.ts`. |
| **Fable routing** | `LIFEOS/ROUTER/FableRoute.ts`, `hooks/TimeContext.hook.ts` | One fast Assay judgment per prompt (caller `fable-route`, 1.5 s, fails open): does the work earn Fable? Draws one 🟠 Fable line when the score clears the caller's threshold and the budget is open; skipped in a text-message session and for continuations, agent messages, slash commands and prompts of three words or fewer (a code pre-check, F29). |
| **Router modes** | `LIFEOS/ROUTER/Mode.ts`, `hooks/TimeContext.hook.ts` | A second routing card the principal turns on for a while (§ Router modes): one state file every door reads, a card on every prompt, a hold on the Fable judge and the thinking lane, a statusline chip, and one Replay row per flip. |
| **Minds on the session line** | `LIFEOS/ROUTER/Minds.ts`, `hooks/MindsRecord.hook.ts` | Which thinking skills and second minds this turn used (Router ISA F46). A `Skill` call of a thinking skill, an `Agent` call of Fable, a `Worker.ts` lane run and a `GeminiSearch.ts` Google call each note themselves in `MEMORY/STATE/session-minds/<session>.json`; the SESSION line draws them as a thinking-skills chip and one chip per model in its maker's brand colours (`✦ FirstPrinciples·Council`, `◈ NEON` `FABLE`, a running model followed by `…`, a failed or empty one by `!`), and the next typed prompt clears them. Display only: nothing reads the file to start, block or ask for a skill or a model. `Minds.ts` also holds the one list of thinking skills. |
| **Model retro** | `LIFEOS/ROUTER/ModelRetro.ts` | Which models we liked, looking back over the transcripts and codex rollouts (the Assay skill's ModelRetro intent). |
| **Skill-pick recount** | `LIFEOS/ROUTER/SkillPickRecount.ts` | Counts the thinking skills the main session picked without the principal naming one, per interactive turn, over a window (`bun LIFEOS/ROUTER/SkillPickRecount.ts <days> [endDate]`). Router ISA R304. |
| **Unattended lanes** | `LIFEOS/TOOLS/AgentJob.ts`, `Inference.ts` | Scheduled jobs and helper inference run on subscriptions, never a LifeOS API key: Haiku and Sonnet on the Claude subscription, Astra through codex on the ChatGPT plan. A job's own `vendor`, `lane` and `fallback` override this. |
| **Side lanes** | `LIFEOS/TOOLS/LocalModel.ts` (`agents/Qwen.md`, `agents/Inkling.md`) | Never a rung and never picked automatically. The local lane runs only when the principal says so (`Security/DataClassification.md`). |
| **The fourth lab** | `LIFEOS/TOOLS/GrokQuery.ts`, `agents/Grok.md`, the Council's xAI seat | Grok reads from the brief alone: a seat on every council and a read on deep analysis where PREFERENCES § Routing places it (ISA F49). Never a rung, a build or an audit. It has no subscription path, so it is the one mind billed per call, and its run shows on the SESSION line's minds chip. |

## Asking for it by name

| You say | What runs |
|---|---|
| "Max intelligence on this" | resolves through `INTELLIGENCE_AGENT` → Fable today |
| "Deep analysis" | the session runs more of the thinking skills, and the two strongest other models read beside it, Fable and Neon today; the rule is one sentence in PREFERENCES § Routing, and no code reads the phrase |
| "Fable, second look" | the top model, read-only |
| "Opus, build this" | the Anthropic `opus` alias in-process |
| "Give it to Sonnet", "Give it to Haiku" | a native in-process dispatch, `Agent({ subagent_type: "general-purpose", model: "sonnet" \| "haiku" })` |
| "Give it to Astra", "Astra, audit" | the OpenAI Astra worker through codex; `--mode audit` is read-only. Astra is a thinking mind beside Neon and Fable on judgment work and carries the OpenAI builds, audits and exhaustive sweeps, by the install's routing preferences |
| "Give it to Sol" | the Sol worker through codex; out of routing since 2026-12-13 (F48): it runs on {{PRINCIPAL_NAME}}'s word for Sol or a bench pin, and nothing routes to it |
| "Give it to Neon", "Carbon, audit this" | the Google worker (`Worker.ts neon` / `carbon`: agy on the plan first, the Gemini CLI on the key when the plan cannot serve the model); `--mode audit` is read-only, and a quick question stays a grounded `GeminiSearch.ts` read. Gemini 4 Argon is retired. |
| "Qwen, draft this", "Inkling, read this" | the local side lane, only on these words |

```sh
bun LIFEOS/ROUTER/Router.ts lanes                     # every agent → runtime, lane, vendor, effort, sandbox, access; then the work ladder
bun LIFEOS/ROUTER/Router.ts resolve max intelligence  # "max intelligence" → Fable → fable (anthropic)
bun LIFEOS/ROUTER/Router.ts status                    # exit 1 on an unresolved agent, a dangling alias, a ladder violation, or an effort out of range
bun LIFEOS/ROUTER/Router.ts models [--files]          # every model in use across all vendors: id, upgrade path, and the files that use it
```

## Effort

Effort is never low and never max: settings and the `effort:` key of commands and skills stay at medium, high or xhigh, and a settings file never sets a standing xhigh, because xhigh comes only from the principal asking for depth. `Router.ts status` enforces it on those standing places. Every agent runs its model at high: each `agents/*.md` sets `effort: high`, every `Worker.ts` lane and the `GeminiSearch.ts --neon` pin default to high, and `Router.ts status` fails on an agent file that sets anything else or passes a lower `--effort`.

## Fable budget

**Fable turns (2026-11-13, Router ISA F28).** One fast Assay judgment (`LIFEOS/ROUTER/FableRoute.ts`, run by the TimeContext prompt hook) reads every prompt while the budget is open. At or above the swap cut (0.75) the whole turn runs on Fable: the verdict goes to `MEMORY/STATE/fable-route/<session>.json`, and the LifeOSHooks `turn.step` hook rewrites that turn's main-loop model, so the carrier never has to choose. Between the line threshold and the cut the line still asks for a FableThink leg. The next unjudged turn returns to the saved carrier, and a failed swap falls back to it for the step.

Fable is the top model and its weekly window runs out faster than any other, but room left unspent at the end of the week is lost, so work that earns Fable takes it whenever the budget has room. `LIFEOS/ROUTER/FableBudget.ts` reads the usage poll of the principal's own subscriptions and returns one status; `bun LIFEOS/ROUTER/FableBudget.ts` prints it with each subscription's room and pace.

| Status | When |
|---|---|
| open | some account has at least 10% weekly Fable room and is spending Fable no faster than an even pace through its window, plus 10 points |
| behind | open, and every on-pace account with room has used Fable more than 10 points below an even pace |
| ahead | every account with room is past that pace |
| low | the best weekly Fable room is under 10% |
| unknown | no poll, or one older than 30 minutes |
| out | no polled subscription under 99% on its 5-hour, weekly and Fable windows |

When the budget is not open or behind, the work Fable would have taken goes to Opus at high, and a second look goes to Astra in audit mode.

## Router modes

A router mode is a second routing card the principal turns on for a while, for example when one vendor's subscription is nearly spent and another plan has room (Router ISA F40, 2026-12-01). It is advice plus two switches: it never dispatches work, blocks a tool call, changes the session's model or effort, or edits the routing preferences, and a model the principal names outranks its card.

- **Defined as data.** `LIFEOS/USER/CONFIG/router-modes.json` names each mode: its label, its statusline chip and short form, why it exists, whether it holds Fable, and the lines of its card. An install with no such file has no modes, and every command says so and changes nothing.
- **One state file.** `bun LIFEOS/ROUTER/Mode.ts on [name] --reason "<why now>" | off | toggle | status` writes or clears `MEMORY/STATE/router-mode.json`, which holds the mode as it was turned on. Every reader reads that file: a missing or malformed one is no mode. The `rv` shortcut flips the install's default mode.
- **What reads it.** The prompt hook prints the card on every prompt, so sessions opened before the flip follow it from their next prompt. `FableRoute.ts` judges nothing and `thinkingModel()` answers the Opus side while a mode that holds Fable is on. The statusline draws the mode's chip first among the mode chips, and the state file is a wake input, so a flip shows on the next draw.
- **Recorded.** Each flip is one row on Replay stream `router-mode` (the mode, on or off, the reason, who). `RouteLedger.markers` turns the flips in its window into `mode` markers beside the ones it computes from git, and `RouteLedger.routerMode()` gives the mode in force, so Pulse's `/router` page shows a banner while a mode is on and a dotted line at each flip.
- **Second minds on hard work.** `RouteLedger` stores the Fable judge's score on each `route-turn` row, read from the judge's own rows in the Assay log, and a turn whose score clears the `earns_fable` threshold in the registry is hard (Router ISA R399). A second lab the session brought in while a mode is on is recorded with origin `mode`, and Neon or Carbon beside Fable is `mandated` (R400). Pulse's `/router` page shows the share of hard turns Neon or Carbon read, the share where the session chose one itself, the share of Fable turns with Neon or Carbon beside, and why each model was brought in (R401; Pulse ISA ISC-1161 and ISC-1162). In-session `GeminiSearch --neon` reads are left out on purpose, because batch sessions dominate them (Router ISA Decisions, 2026-12-02).

```sh
bun LIFEOS/ROUTER/Mode.ts status            # the mode in force, or none
bun LIFEOS/ROUTER/Mode.ts on --reason "…"   # the default mode on, with why now
bun LIFEOS/ROUTER/Mode.ts off               # back to the routing preferences
bun LIFEOS/ROUTER/Mode.ts reload            # load an edited card or chip into the mode that is on, with no flip recorded
```

## Changing the lineup

`models.ts` lists every model LifeOS runs, across every vendor: Claude tiers in `CURRENT`, and every other model as a `CROSS_VENDOR` lane. `Router.ts models --files` computes each model's consumers from the tree on every call (`LIFEOS/ROUTER/ModelMap.ts`), so no hand-kept list can drift.

- **A new model of the same family and class:** nothing by hand. `ModelSync --daily` and `UpdateModels.ts --cross-vendor --sync` move the pin.
- **A class change or a new vendor:** the principal's call; edit the registry lane, run `Router.ts status` and `UpdateModels.ts --check`.
- **A new agent:** add `agents/<Model>.md` named for its model; its lane key is its name. `Router.ts status` fails until the registry has the key.
- **Moving a rung of the ladder:** edit `WORK_LADDER`; `Router.ts status` holds it to the policy.
- **Moving a level:** edit `INTELLIGENCE_AGENT`. Never rename an agent to satisfy an alias.

## The judgment lane

Assay's judgment layer (default engine Clef-omni, a caller may name its own `judge_model`; `LIFEOS/DOCUMENTATION/Assay/AssaySystem.md` § Judgment layer) owns the caller registry, thresholds, budgets and ledger. Only `FableRoute.ts` calls it from the router. The data class each caller sends is recorded here because it was first written for the router's callers.

### Data class per caller

Written before a caller's first call (program ISA ISC-2). Anthropic, OpenAI, Google and Cloudflare Workers AI (the engine) routes are restricted-capable under the current vendor policy; each caller still declares the narrowest data class and payload it needs. "Derived features" means a typed schema of counts, enums and scores; free text is never a feature, and no stable session, person or customer id travels beside a sentiment or satisfaction question.

| caller | state sent | class | redaction | status |
|---|---|---|---|---|
| `rc-customer-read` | parts (≤12,000 chars) of the shipped onboarding docs, the notes' first 60 lines and `lifeos --help`, from the exported candidate | PUBLIC (shipped release text) | Assay's one redaction at the door | live, shadow (advisory, Release ISA ISC-688) |
| `probe` | one fixed sentence | PUBLIC | none needed | live |
| `dispatch-advisor` | the prompt text (head and tail, 2000 chars after redaction) and the last 800 chars of the previous reply | own data, permitted on the engine | `redactForEngine`; secret-value shapes are refused before fetch | retired 2026-11-10 with the learned router; no registry row |
| `skill-router` | the same prompt text, no previous reply, with two questions: the skill index, and which of the nine thinking skills fits (or none, since 2026-09-26) | own data, permitted on the engine | `redactForEngine`; the client refuses secret-value shapes | retired 2026-10-10 (Router ISA F4); it was split from `dispatch-advisor` 2026-09-25 and no longer has a registry row or a report |
| `codex-frontdoor` | the prompt text plus the lane rules | own data, permitted on the engine | `redactForEngine`; the client refuses secret-value shapes | retired 2026-10-16 with the Codex model router: the Codex bridge skips the dispatch advisor, so nothing calls it; no registry row |
| `stop-advisor` | the turn's own final assistant text | own data, permitted on the engine | `redactForEngine`; the client refuses secret-value shapes | live, shadow |
| `ideal-pursuit` | the last 800 chars of the turn's reply, only on a turn that changed an ideal-state file | own data, permitted on the engine | `redactForEngine`; the client refuses secret-value shapes | retired 2026-10-17 with IdealPursuitShadow, which was its caller. No registry row |
| `done-check` | the last 2,500 chars of the principal's request and of a reply that claims done, the turn's tool calls as one plain line each (kind and target, never output), and one pinned ask on a per-ask call | own data, permitted on the engine | `redactForEngine` on the request, the reply, each call line and the ask before anything is cut; the client refuses secret-value shapes | Enable its Stop registration in user settings when needed. `asks_accounted` (VerificationGate's veto question) is asked by no live code |
| `plain-lead` | the lead of the assistant's own final answer: its first line, capped at 600 characters | own data, permitted on the engine | Assay's one redaction at the door (secret shapes, emails, phone numbers); the client refuses secret-value shapes | live, shadow, record-only: `hooks/PlainLead.hook.ts` on Stop logs whether the lead is plain words and where it says the work stands; nothing is shown or blocked |
| `eval-judge` | the assert output under test plus the rubric's anchored levels | PUBLIC | `classifyText` via `ask()`; non-PUBLIC outputs fall through to the model judge unchanged and are never sent | live, shadow since 2026-09-30 — it was the first caller allowed to act (enforce from 2026-09-21 on a measured same-run agreement, taken on the retired engine), but both its questions have been shadow since 2026-09-23, so the model judge answers; the registry keeps the 2026-09-21 record as history |
| `eval-judge-pairwise` | the two candidate texts plus the comparison question (tournament case) | PUBLIC | as above | live, shadow — split from `eval-judge` on 2026-09-21; no rows yet |
| `surface-rating` | one app story excerpt, stripped of source, author and current score | PUBLIC | `redactForEngine` in the app scripts | live, shadow — runs from your app's scripts; blind human labels are its ground truth |
| `bunker-glance` | one `glance` Test Strategy row: the criterion text plus the state its question file's producer emits, or a kept case file under the ISA's own `Labels/` directory | own data, subject to the installation's routing policy | the producer runs with vendor keys stripped; `redactForEngine` on its output, and the row is refused when a credential shape is found | new questions arrive through `registerQuestion` at `defaults.provisional_threshold`, uncalibrated |
| `bunker-extract` | one `extract` stage of an ISA `## Evals` block: the state its producer emits and the check's typed field definitions | own data, subject to the installation's routing policy | the producer runs with vendor keys stripped; `redactForEngine` on its output, and the stage is refused when a credential shape is found; the extraction client refuses secret-shaped state and field text | new checks arrive through `registerQuestion` at the default provisional threshold (Assay ISA F-extract-eval, 2026-11-28) |
| `judge-calibration` | nothing; the row only holds the `agreement` and `kappa` floors a model-judge calibration record must clear, read by `Calibration.ts calibrationFloors()` | none sent | none needed | registry-only, budget zero; never calls the engine |
| `lane-train` | nothing; the row held the learned router's `handoff` cut | none sent | none needed | retired 2026-11-10 with the learned router; no registry row |
| `question-design` | synthesized cases for one designed question system (the Assay skill's CreateQuestions intent): each stage's declared state fields, capped per field by the system file | PUBLIC (authored fixtures) | `redactForEngine` in `ask()`; the client refuses secret-value shapes | live, shadow — design-time measurement only, never read by production code |
| `deeds-commit-climb` | real public-repo commits from the deeds commit-classification climb (non-excluded repos only; the private config, user-data, backup, dotfiles and security-advisory repos are refused by the harness): the system file's declared state fields, diff redacted by deeds and capped per field | PUBLIC (public LifeOS repo) to INTERNAL (private code repos) | `redactForEngine` in `ask()`; the client refuses secret-value shapes | live, shadow — design-time measurement only, never read by production code |
| `proof` | structured state derived from one produced artifact (OCR tokens with size, position and prominence, overlay geometry, or the text itself) plus one compiled intent check, asked as one pooled batch per output | own data, subject to the installation's routing policy | output carrying a secret or a private path, or that cannot be scanned for one, is withheld whole and the finding reads unavailable; `redactForEngine` in `ask()` | live, shadow — flags only, code-tier checks decide; principal verdicts on delivered artifacts (`Proof.ts miss` / `label`) are its ground truth |
| `assay-pairwise` | two candidate outputs and the criterion they answer, one `choice` question (candidate / champion / same) asked twice with the order flipped | own data, subject to the installation's routing policy | `redactForEngine` in `ask()`; the client refuses secret-value shapes | live, shadow — first tier of a Tournament side-by-side; the bracket decides while shadow |
| `calibrate-taste` | one stored text output with its judged-assert rubric and the principal's taste note appended | own data, subject to the installation's routing policy | `redactForEngine` in `ask()`; the client refuses secret-value shapes | Haiku decides until `decide()` has enough earned labels for this question. |
| `commitment-detect` | one outbound message's text | own data, subject to the installation's routing policy | `redactForEngine` in `ask()`; the client refuses secret-value shapes | Haiku decides until `decide()` has enough earned labels for this question. |
| `newsletter-section` | one newsletter story line (title and summary) | PUBLIC (published links) | `redactForEngine` in `ask()` | registered **shadow**. Haiku decides until there are enough earned labels for `section`. |
| `story-rating` | one newsletter story: its title and summary, with links and the source name removed | PUBLIC (published links) | `redactForEngine` in `ask()` | registered **shadow** 2026-12-01: eight small questions whose answers code turns into the 1–100 story score on a frozen scale (Newsletter ISA F14); ranking signals only, never an act verdict; provisional until the principal's blind scores back it |
| `thinking-train` | one real prompt and the previous reply, from the router's sampled prompt set | own data, permitted on the engine | `redactForEngine` before the call | retired 2026-11-10 with the learned router; no registry row |
| `vigil-route` | planned: one routed Vigil event, so its route can be logged beside the deterministic severity floor's decision | own data, permitted on the engine | `redactForEngine` in `ask()`; the client refuses secret-value shapes | registered in shadow, no call site yet (Vigil ISA ISC-21); the floor decides every route |
| `mail-label` | typed features of one message: sender class, subject shape, counts — never the body | PUBLIC by schema | schema-enforced | live, shadow; registry row pending |
| `cli`, `image-tags` | ad-hoc `ask` from the shell; image tag candidates | PUBLIC | `redactForEngine` | ad-hoc; registry row pending |
| PostToolUse, SubagentStop | the tool name and exit status | PUBLIC | as above | planned (ISC-12) |
| `guard` | retired 2026-10-24 with PreToolGuard; no call site remains | n/a | n/a | retired |
| skill and intent router, context loader, memory relevance | the prompt text; skill USE WHEN lines; memory entry titles and tags only | PUBLIC | `redactForEngine`; entry bodies never sent | planned (ISC-13..15, 25) |
| compaction | transcript chunks | PUBLIC only after redaction; chunks naming USER paths are dropped, not sent | `redactForEngine` plus classifyText per chunk | planned (ISC-16) |
| ISA splitting test, doc freshness | criterion text from an ISA; doc headings and referenced file names, never `LIFEOS/USER/` docs | PUBLIC | classifyText per criterion | planned (ISC-23, 24) |
| sessions, Errata enrichment | typed features only: kinds, counts, exit codes, hook line names, scores | PUBLIC by schema (ISC-35) | schema-enforced in `ask()`; no prompt bodies | held on the agreement row (ISC-19..22) |
| `errata-audit` | one Errata entry's complaint plus its requested/doing/response context, capped at 3000 chars, with three entry questions (`defect`, `failure_class`, `cost`); the model owns the final defect verdict and fixes are proposed per cluster; no erratum id, session id or reporter travels with it | own data, sent under the restricted-data decision; Cloudflare Workers AI is restricted-capable in `data-classification.ts` | `redactForEngine` (secret shapes, emails, phones); random per-run key, id join kept local | live, shadow |
| `errata-triage` | one typed exchange: the prompt, the end of the reply before it, the prior ask, and the last three tool calls, with ids, session ids and home paths scrubbed, capped at 3000 chars; 11 detect and blame nouls on every exchange, 18 mode and cost nouls on composed failures | own data, same as `errata-audit` | `redactForEngine` plus the id and home-path scrub | live, shadow |
| `errata-coverage` | Errata M7b, three state shapes, each capped at 3000 chars with ids, rule ids, session ids and home paths scrubbed: one failed exchange plus up to four candidate rule texts (a `rule_covers` noul per rule); two failed exchanges' messages and reply ends (`same_root_cause`); one written recommendation with its rule text, related Upgrade claims, the target file's head and example messages (`rec_already_done`, `rec_more_prose`, `rec_addresses`) | own data, same as `errata-audit` | `redactForEngine` plus the id and home-path scrub | live, shadow — own budget so coverage never starves `errata-triage`; cuts provisional (`calibrated: null`) |
| `cortex-recall` | one recall candidate per call: session name, task, slug, and the passages of its ISA or transcript that best match the question, capped at 1500 chars; `--judge`/`--answer` only | own data, subject to the installation's routing policy, same as `errata-audit` | `redactForEngine` in `ask()`; no session id travels | live, shadow |
| `isc-tier-classify` | one manual Test Strategy row at a time as the named fields `criterion`, `check` and `expected`, capped at 8000 chars; two questions in one call — a `choice` of codable / readable / taste, and a `shell-settles` noul asking whether a shell command reading no prose would settle the criterion | own data, subject to the installation's routing policy, same as `errata-audit` | `redactForEngine` before the call; no ISA path, no criterion id travels | live, shadow — `IscTierTriage.ts --estate`, which pools every unresolved row of one ISA into a single call over the same three fields (`IscTier.ts propose`, its other caller, was retired 2026-11-15); the answer is a classification nothing acts on, and a disabled engine falls back to a deterministic keyword pass. The `shell-settles` threshold is the confirmation bar for the codable option, not a per-question threshold: a codable choice the noul does not confirm is recorded as readable. PROVISIONAL (`calibrated: null`) |
| `newsletter-subtitle` | one newsletter subtitle (the edition's published preview text) per call, with eight questions about how compelling it is; no date, edition number or outcome travels | PUBLIC (published text) | `redactForEngine` in `ask()`; the edition-number join stays local | advisory ranking only, fail-open |
| wake gates (heartbeat, mail-monitor) | the tick's finding summary; sender class, subject | PUBLIC by schema | never a mail body | held on the agreement row (ISC-29) |
| app customer sentiment | the app's own tenant and vendor key; per-interaction features, per-call random key | tenant data, not LifeOS PUBLIC; needs the app's data-processing terms to name the engine's vendor | app-side | held (ISC-32, 46) |
| inbox labeling | sender domain, subject, the 9-stage rule output | PUBLIC by schema | never a body | held on the agreement row (ISC-33) |
| `isa-thoroughness` | one ISA's full text, capped at 20,000 characters | own data, permitted on the engine | `redactState` (secret shapes, emails, phones); the client refuses secret-value shapes | live, shadow (ISA 20261029-isa-thoroughness) |
| `route-fit` | one ISA feature's written route and its criteria | own data, permitted on the engine | `redactForEngine` in `ask()` | retired 2026-11-10 with the written-route check; no registry row |
| `book-fit` | the reader's taste profile, book verdict rows, and titles and authors of finished and left-early audiobooks, plus one candidate book's public facts | own data, permitted on the engine | `redactForEngine` in `ask()` | live, shadow; ground truth is the later verdict on the same media row |

Review the engine's data handling and retention terms before changing any held route.
---

## History

- **2026-07-01 → 2026-07-11: the first Router.** A classifier hook picked a mode, an effort tier and a model per prompt; it was retired when modes and tiers were abolished.
- **2026-09-09 → 2026-10-25: the second Router.** Agents were named for their models, lanes moved into one registry, and a per-prompt front door (DispatchAdvisor) picked a lane and effort with a learned model trained on real prompts. Its hook stopped running 2026-10-17 and was deleted 2026-10-25 (Router ISA F13).
- **2026-10-26 → 2026-11-09: the written route.** Each feature's `Lane:` line was drawn, fit-checked and compared with the dispatches; Fable think legs were briefed from packets (Router ISA F16, F21).
- **Registry-only routing.** Giving the session ownership of model choice removed the need for a separate routing pipeline. The learned heads and their trainers, the front door, the route check, the route audit and its Socrates questions, the think-leg packets, the holdout, the checker log, the brief gate, the route trail, the lane rules and the delegation meter were deleted. Routing is PREFERENCES § Routing, applied by the session model; the code keeps the registry view, the status check, eval routing, the request shape, the Fable budget and the model retro. Their manuals are in git history.

---

## Cross-references

- Agents: `LIFEOS/DOCUMENTATION/Agents/AgentSystem.md`
- Codex front door: `LIFEOS/DOCUMENTATION/Codex/CodexFrontDoor.md`
- Width tiers: `LIFEOS/DOCUMENTATION/Workflows/WorkflowsSystem.md` § Width tiers
- Policy: `LIFEOS/USER/CONFIG/PREFERENCES.md` § Routing and § Model selection
