# CourseCorrect

A ranked verdict on the principal's direction from the most intelligent, best-informed read we can produce: what to start that they aren't doing, what to stop that they are, and what to double down on. Each item rests on their TELOS, where their time actually went, and where the world is actually heading, and TELOS, every live project and LifeOS itself are judged along the way.

## Ideal State

- The run opens by scoring the previous run: each of its predictions that has come due is marked right or wrong, and each of its items is marked acted on or not, using the current activity ledger. A first run says there is no previous run.
- An activity ledger existed and was checked before any verdict was written. It covers where the principal's effort went over the window (30 days by default), by project and kind of work, from their recent conversations (Memento), commits across their live repos (deeds), the work board, their calendar and their published output (the published-content corpus, when one is installed). It states its unit, names what it cannot see (calls, offline work, any source that was unavailable this run), and labels any share it could not measure as an estimate. Beside each share it shows what that share produced in the window: revenue, audience, a goal metric moved, or nothing measurable.
- A future model existed before any verdict was written. It covers the handful of forces most likely to decide whether their goals land over 1, 3 and 10 years: AI capability and cost, which work and jobs it displaces, how distribution, attention and brands get won, what trust and identity look like, and whatever else the evidence says matters more. Each force carries a confidence, its sources, one dated falsifiable prediction, and one tag against their TELOS: **agrees** (their Beliefs, Frames or Predictions already say this), **diverges** (they say otherwise), **blind spot** (TELOS is silent) or **unacted** (TELOS says this and the ledger shows under 5% of effort behind it).
- Each force's present-state claim cites a source dated within the last 90 days, and its 3- and 10-year claims also cite a base rate or historical analogue. A world model older than 30 days is cited only as a dated prior, with what has changed since.
- Every judgment in the run (the derived direction, the goal, prediction and project verdicts, and the three lists) is written by the thinking lane (`thinkingModel()`, which picks the strongest model with budget room), whatever model carries the session; gathering the ledger and the research may run on any lane.
- A derived direction existed before any verdict was written. It was written without access to their Strategies, Projects, the activity ledger or `prioritize/latest.json`, from the Mission, Problems, Goals, the future model, the principal's assets and standing (audience, reputation, skills, capital, relationships) and the constraints they set. It names the one move that matters most, the advantages only this principal holds and how each is used, and each constraint it honored with where the principal set it.
- Every Goal and Prediction in TELOS carries a verdict against the future model: still right, aimed wrong, too small, or overtaken by a named force and date, each with its reason. A goal judged wrong is stated before any item that serves it.
- Every live project in `PROJECTS.md` and every ledger share above 5% carries a one-line verdict (stop, shrink, hold, double down) on the full page, LifeOS itself included, judged by its share, what that share bought toward a named goal in the window, and whether the future model has vendors making it redundant. The largest share is judged explicitly whichever way it goes.
- The verdict has three ranked lists of at most five items each: **Start** (should be doing, isn't), **Stop** (doing, shouldn't be), **Double down** (doing, and the future rewards it more than they are investing). Every item traces to a named difference between the derived direction and the ledger, and names the specific thing, the evidence (a ledger share and its return, a TELOS line quoted word for word, a dated source), the future force behind it, what about this principal makes it right for them, what it costs them if the call is wrong, a confidence, and the first concrete move.
- The time every Start and Double-down item needs is named and paid for by named Stop or shrink verdicts.
- Each item says who must do it: the principal, the system, or both. The part the system can carry is offered as a proposal they can take with one "y".
- The top recommendations survived a second vendor that did not write them. It attacked each one and named the most important item missing from the lists, and every objection was adopted, rebutted with a reason, or shown beside the item as an open disagreement.
- The answer leads with the single biggest redirect in one or two sentences, then says in one line each where the future model agrees with their TELOS, where it contradicts it, and what they believe but are not acting on.
- The run leaves a dated record of its predictions and items under `LIFEOS/MEMORY/STATE/course-correct/`, and an event through Replay, so the next run can score it.

## Anti-criteria

- Never advice that would be equally good for someone else with the same goals: an item that cannot say what about this principal makes it right for them is cut.
- Never a recap of what other people think is coming: the future model is our own synthesis with dated predictions, and outside views appear only as sources behind it.
- Never a stop item that rests on a project's name or reputation rather than its measured share, its return, and its tie, or lack of one, to a goal.
- Never spares LifeOS: its share is judged by the same test as any other project.
- Never flattery: an item is never softened, dropped or reframed to agree with what TELOS already says, and a list with nothing to say is left short rather than padded.
- Never a Double-down item earned by agreement with TELOS alone: it appears in the derived direction and states how far current investment falls short.
- Never a Start or Double-down item with nothing given up to pay for its time.
- Never an item dropped or ranked lower because the system cannot pursue it: a conversation, a hire or quitting something ranks on its merit.
- Never contrarian for show: every disagreement with their stated beliefs cites the evidence that forces it.
- Never writes TELOS, ideal state, workflows, the world models or any other system state, except its own dated run record: proposed changes go to them and land only through the Telos Update intent or the owning skill after their yes.
- Never a personal detail (TELOS content, goals, finances, health, names) in a query to an outside search or research service: outside research asks only about the world.
- Never a verdict built on a ledger source that silently failed: a missing source is named in the ledger's coverage line, and when the ledger cannot see most of their effort the run says so before any Stop item.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Inputs

- **Window.** 30 days of activity by default; "this quarter", "this year" or a number of days sets it. The future model always looks 1, 3 and 10 years out.
- **Focus.** Optional: one domain ("just business", "content and distribution", "LifeOS itself") narrows the lists, never the evidence read or the project verdicts.
- **TELOS.** `LIFEOS/USER/TELOS/TELOS.md` in full, read this run: Mission, Problems, Goals, Challenges, Risks, Strategies, Projects, Frames, Wrong, Predictions, Ideal State and Current State.
- **Where things stand.** `bun skills/Telos/Tools/StateDelta.ts --json` for current against ideal, and `LIFEOS/MEMORY/STATE/prioritize/latest.json` for what the system already ranks as next.
- **Where effort went.** `bun LIFEOS/MEMENTO/Memento.ts recent` and `recall` for conversations; `deeds analyze-many` over the live repos in `LIFEOS/USER/PROJECTS.md`; the work board (`gh` on the designated work repo, open and recently closed); the calendar, when a calendar skill is installed; the published-content corpus, when one is installed, for what they published in the window.
- **The world.** Fresh research (the Research skill), with `LIFEOS/MEMORY/RESEARCH/WorldModels/` (RedTeam's 11 horizons, `INDEX.md` gives each one's date) as a dated prior. A stale model is reported with its age and a refresh is offered through RedTeam UpdateModels, never run by this intent.
- **The previous run.** The newest record in `LIFEOS/MEMORY/STATE/course-correct/`.

## Safety gates

- **Which vendors see TELOS-derived material.** The derived direction, the lists and the second vendor's attack run only on Anthropic, OpenAI or Google lanes (PREFERENCES § Model selection); no side lane sees them.
- **Personal data on a share link.** The page carries TELOS, money and time-use detail: it goes on share only with `--expire 7d`, and the link goes nowhere but the answer and the principal's own browser.

## Gotchas

- **Check the age and coverage of the world models.** Verify that their sources still describe the current environment and cover the decision's relevant domains.
- **Read evidence before the current plan.** Existing strategies and projects can anchor an independent assessment.
- **Account for gaps in the activity ledger.** Commits and assistant sessions capture some work well. Consider what the sources miss before inferring how the operator spent their time.
- **The PRINCIPAL_TELOS summary truncates goal text with "..." (Prioritize gotcha).** Read TELOS.md itself, not the generated summary.

## Output format

The terminal answer opens with the 🎯 redirect, then the one-line agrees / contradicts / believed-but-unacted read, then a `bar` block of the ledger's top shares, then the Start, Stop and Double-down lists as numbered items (each one line of claim plus one line of evidence and first move), the scores of the previous run, and the share link to the full page. The full page carries the ledger with its coverage line, the future model with its tags, predictions and sources, the derived direction, the verdicts on every goal, prediction and project, every item at full detail, and the second vendor's objections and missing item.

## References

- `skills/Superior/SKILL.md` — the superior-mind lens and its anchoring failure.
- `skills/RedTeam/Intents/TestIdea.md`, `skills/RedTeam/Intents/UpdateModels.md` — the world models and how to refresh them.
- `Intents/StateDelta.md` — current against ideal state.
- `Intents/Update.md` — the only path for a TELOS change they approve.
