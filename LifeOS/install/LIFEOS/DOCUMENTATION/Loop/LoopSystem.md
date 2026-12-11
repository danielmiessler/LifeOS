---
version: 0.0.2.4
convention: lifeos-freshness-v1
status: hours-shadow
---

# The Loop — current state to ideal state, at every scale

> The Loop always knows two things: where the principal is right now and where they want to be. It compares them on the clock each gap deserves and gives every gap one move: act, text, propose, or let it be. It reaches the principal only when reaching them helps.

The Loop is the top level of the climb in `../LifeOs/HillClimbing.md` § 13, made into one named system. Before it, the parts existed separately: a daily reconcile, a wants scan, tier rules and a weekly pace text. They ran on a daily clock at the fastest, so a gap that would matter within the next hour had no way to reach the principal. This doc explains the design.

> **Release note:** this document is the concept. The engine (`LIFEOS/LOOP/`, CLI `Loop.ts`) ships in the public release. Each install keeps its own ideal state, current state and move history in the user tree (`LIFEOS/USER/TELOS/`, Replay, `LIFEOS/USER/LOOP/`).

**In the life climb:**

- **Owns:** the comparison of current state to ideal state, and the choice of one move per gap.
- **Never does:** owns the ideal state, sends a text, or changes the system on its own. TELOS holds the ideal state, Vigil sends texts, and the principal's yes starts any change.
- **Reads:** TELOS Ideal State and Current State, Replay, Census, and the evidence stores that measure a life (location, calendar, body, money, work).
- **Writes:** the fenced AUTOMATED regions of TELOS Current State and Ideal State, events through Replay `writeEvent()`, and proposals into Upgrades.

## The place in the stack

| Layer | System | Job |
|---|---|---|
| Target | TELOS | holds what the principal wants: goals, ideal-state rows, standing conditions |
| Record | Replay, Census | holds what happened and what exists |
| **Compare** | **the Loop** | **measures each gap and picks its move** |
| Deliver | Vigil, Relay | decide whether and when a text reaches the phone, and send it |
| Queue | Upgrades | hold proposed moves until the principal says yes |
| Hands | Workflows | do the recurring work and run the Loop's own lanes |
| Bar | Assay | measure how sure a move is, and whether past moves worked |

TELOS is the source of truth for the ideal state, and the Loop only reads it. The one exception is the fenced AUTOMATED region: the Loop writes its curated additions there, marked as generated, and anything outside that region changes only through a proposal the principal accepts.

## Three lanes

Each lane is a Workflow under `LIFEOS/USER/WORKFLOWS/`, and every run writes an event through Replay, including quiet runs and failed ones.

```
 Replay · Census · evidence stores          the principal's own words and actions
              │                                          │
     current-state lane                          ideal-state lane
     (one projection, each                       (adds at high confidence,
      reading with its age)                       prunes by proposal)
              │                                          │
              └──────────────▶  the Loop lane  ◀─────────┘
                           (gaps at three speeds)
                                    │
             ┌──────────────┬───────┴───────┬───────────────┐
            act            text          upgrade          let be
       (rare, reversible) (via Vigil)  (waits for yes)  (recorded)
                                    │
                every move recorded, then checked against its gap
```

**The current-state lane** folds the record into one projection of where the principal is. The principal is a `person` RES in Census, so `Census.ts situation <principal> --at now` is the spine: it gathers everything linked to them and every row about it from the last day. The lane adds the readers that are not yet in the record: `here()` for location, the calendar, body and recovery, money, and work. Each signal has its own clock: location and calendar refresh every 15 minutes, body and work daily, money daily, and slow goals weekly. Every reading carries its age. A reading older than its clock allows is shown as stale and never used as current, and a dark sensor says when it last read.

**The ideal-state lane** keeps the ideal state true. It reads what the principal said or did: session prompts, dictation, the lifelog where they are the speaker, their writing, and their ratings. It adds a line to the AUTOMATED region only when Assay's curation suite clears it, and the line carries the principal's words verbatim, the date and the source. It never paraphrases a want into something stronger than what was said. It prunes by proposal: a want they later contradicted, a target already reached, or a line nobody has confirmed past its review window becomes an Upgrades record proposing its removal. Declared TELOS text the principal wrote by hand is never touched.

**The Loop lane** compares the two and picks a move for each gap. It is the only reconciler. It replaces the earlier daily reconcile and recommend steps rather than sitting above them.

## Two kinds of ideal

| Kind | Example | What the Loop watches |
|---|---|---|
| **Target** | a body weight by a date; monthly revenue at a number by a date | pace: is the measured value on its line toward the date |
| **Condition** | "I'm sharp and fed whenever I'm on stage" | the situation approaching, and whatever threatens the condition before it arrives |
| **Rate target** | at least 3 videos a week; at least 2 posts a week | the count inside the current week, month or year against its pace line |

A target is a row with `type: target` and a `measure:` binding, as today. A rate target is a target whose binding reads `measure: <file>#<path> at least N per week|month|year`, where the path names a list of publish times; it may carry `move:`, the first move a behind-pace text offers (`LIFEOS/IDEALSTATE/Rate.ts`, ISA F11). Its period runs in the principal's home zone, weeks Monday to Sunday. It is on pace while it is at most one item behind N times the share of the period gone, a slack that shrinks to nothing as the period ends; off pace before the midpoint is drift, at or after it close-now, which sends one plain-words text once per period (never on a row's first sighting). One row reads at every horizon: the report carries this week, this month and this year beside the N each implies, and `bun LIFEOS/IDEALSTATE/IdealState.ts output` prints that line now, which the morning brief carries when a target is behind. `LIFEOS/TOOLS/OutputSnapshot.ts` writes the lists (`USER/CACHE/output-log.json`) in the daily chain's evidence step from the sources in `USER/CONFIG/output-sources.json`. A target may also carry `goal: IS-NNNN`, naming the TELOS goal it measures: a goal has no measure of its own, so it reads sensed when a target that names it was measured (`LIFEOS/IDEALSTATE/Pursuit.ts`, ISA ISC-63.1). A condition is a row with `type: condition` and three more fields:

```
- **On stage:** Sharp and fed whenever I'm presenting — type: condition — id: IS-NNNN — when: calendar:talk — lead: 90m — threat: meal.since > 4h
```

- `when:` names the situation, as a signal the current-state lane can see (a calendar event type, a place, a time of day).
- `lead:` is how early the Loop must notice for a move to still help.
- `threat:` is the reading that would break the condition. When nothing measures it, the Loop says so, and naming the missing sensor becomes the move.

## Three speeds

| Speed | Clock | Watches | Typical move |
|---|---|---|---|
| **Hours** | every 15 minutes | conditions whose situation falls inside its `lead:` window | a text, now |
| **Weeks** | daily | targets off pace; pursuits that stopped running | a text on a change of state, or a proposed move |
| **Arc** | weekly | direction: unpursued rows, stale lines, targets with no sensor | proposals in Upgrades |

The hours speed is new. The rule that a gap becomes a text only inside 30 days of a deadline belongs to the weeks speed, and it never applies to a condition. Vigil's weekly goal pace text is the weeks speed's text, and it moves into the Loop.

## The whole-picture comparison

The speeds watch gaps that have a number, a date or a situation. Most of an ideal state has none of those: it is prose (invented examples: "Keep the shared handbook readable" and "Make meeting notes easy to find"). The item comparison covers all of it. It reads every hand-written item in TELOS's Ideal State, plus every ideal-state row whose current-state file does not already track it with a status, and judges each against everything the current state records: have, partial, missing, or unknown when the current state says nothing about it.

- The judgment runs through Assay's text judge, one call per domain. Every line of evidence it quotes is kept only when it appears word for word in the current state, so a verdict always points at the record.
- A domain's score is (have + ½ partial) over all its items, so an item with no evidence counts as not yet shown and one judged item never makes a domain look finished.
- Verdicts are cached by the bytes they judged. A rerun with nothing changed makes no judge call.
- Each run writes one Replay row with the counts per domain and the overall score, never the item text or the evidence, so the record shows the picture moving over time.

`bun LIFEOS/LOOP/Loop.ts items` runs it. The Telos skill's state delta (`sd`) is its view: the terminal read and the shared page, rendered from this comparison.

## Four moves

Every gap gets exactly one move, and the move is recorded before it is carried out.

| Move | When | Bar |
|---|---|---|
| **Act** | the Loop is near-certain, the action is reversible, and its Permission Boundaries row is ACT | Assay confidence above the act bar; on day one no action qualifies until the suite has 30 labelled cases |
| **Text** | the principal must act soon, and acting is their job | Vigil decides delivery and owns the budget; one to three sentences, under 400 characters |
| **Upgrade** | the gap needs the principal's judgment, a build, or a new sensor | an Upgrades record with the move spelled out and `serves: IS-NNNN` |
| **Let be** | the gap is known, nothing helpful can be done now, or the budget is spent | recorded with its reason, so silence is a decision rather than an absence |

A text to the principal is always allowed (P11, to the principal), but Vigil decides whether it goes out. A change to the system is never a Loop action: the Loop proposes it, and the principal's yes starts it. Health, money and want text stays out of a Vigil event body beyond what the text itself has to say.

## Learning which moves work

Each move names the gap it serves and a verification window. When the window ends, the Loop measures the gap again and writes the result to Replay: closed, moved, unchanged, or unknown. A text the principal acted on and a text they ignored both become Assay labels, so the act bar and the text wording are tuned on real outcomes. `Loop.ts status` shows, per speed over 30 days, the moves made, the moves acted on and the gaps that closed.

A closed gap alone does not prove a move worked, because the principal might have closed it anyway. Weeks and arc moves keep a small random holdout, and a class of move counts as working only when it beats its holdout. Hours-speed condition texts are never held back, since the moment matters; they are judged on the principal's labels and on Errata. Ignored texts and complaints count against a class. The act bar comes from an Assay calibration on labelled outcomes, never from a model rating its own confidence.

## What must never happen

An absence review, run by a reviewer who never saw the criteria, named these failures. Each one is a criterion in the ISA.

- **Missing data stated as fact.** A move that rests on "I haven't seen X" needs X's sensor to have read successfully inside the window. When the sensor is dark, missing or stale, the text asks a question and claims nothing it did not see ("You're on at 14:00. If you haven't eaten, grab a bar now."), or there is no text.
- **Words that are not wants.** The curator never takes a line from an instruction to the DA, venting, a hypothetical, a quote of someone else, or a lifelog span whose speaker is uncertain. A newly curated line drives no text or action until the principal has ratified it.
- **Feeding on its own output.** Rows the Loop wrote, and the principal's replies to its texts, are tagged. They never count as progress on a gap or as fresh evidence for an ideal line.
- **Lobbying.** A gap gets one move until new evidence arrives, so a gap the principal chose to leave open is not raised again every cycle. No move targets sleep, hours or workload unless the ideal line records that the principal asked to be nudged on it.
- **Private on screen.** While the principal is presenting, streaming, or in obfuscation mode, a health, money or want text goes out in a generic form. The merged current-state projection never appears in a share link, a release, or an obfuscated Pulse view.
- **Silence that looks like success.** The Loop writes a heartbeat to Replay each cycle, Vigil alerts when it stops, and Pulse shows when the last comparison ran.
- **A nudge after its moment.** Every hours-speed move carries a deadline in the zone the location service reports. Once the deadline passes, the move is dropped, never sent late.

## Boundaries with nearby systems

- **Vigil's advocate** starts from an event and asks whether it serves a goal. The Loop starts from a gap and asks what move closes it. They share the gap read, but each decides different things.
- **HillClimb** climbs measured targets inside the system (a skill, an eval, a metric). The Loop climbs the principal's life and hands a system-shaped gap to HillClimb as an Upgrades proposal.
- **Interview** refreshes TELOS with the principal in the loop. The ideal-state lane runs between interviews and only proposes changes to declared text.

## What is built today

- **The hours speed, in shadow.** `Conditions.ts` reads `type: condition` rows, `Hours.ts` picks one move per gap, and `Tick.ts` writes each gap and a heartbeat to Replay. The `loop-hours` workflow runs it every 15 minutes. `bun LIFEOS/LOOP/Loop.ts hours` runs one tick.
- **The calendar is a configured command** (`calendar` in `USER/LOOP/config.json`, argv with `{from}`, `{to}` and `{claude}` filled in). With none configured, the tick reports `calendar: none` and still runs.
- **Late and shadow nudges never reach the phone.** Every text carries `valid_until` = its deadline, and Vigil never texts an event past it. Vigil's editor excludes source `loop`, so a shadow row is never promoted. Setup: `../Setup/Loop.md`.
- **The weeks speed, recording.** `Weeks.ts` runs in the daily chain right after the reconcile. It turns each bound target's tier into one move (on-track or drift is let be, close-now is a text, needs-input is an upgrade) and records it at info severity. A target is recorded again only when its tier changes. Until cutover the reconcile still sends its own close-now texts, so two deciders never text the same gap. `bun LIFEOS/LOOP/Loop.ts weeks` runs it by hand.
- **The arc speed, recording.** `Arc.ts` runs weekly (`loop-arc`, Sunday). It reads the pursuit graph the reconcile computed, with the open proposals, and gives every ideal-state row one direction move. Pursued and declined rows are let be. A stalled pursuit, a row nothing pursues, or a target with no sensor is an upgrade. A standing condition whose threat signal nothing measures gets an upgrade naming the missing sensor. `sensors` in `USER/LOOP/config.json` lists the signals something measures. Rows are recorded once and again only when their move changes. The most direct upgrade moves are also filed as proposals in the Upgrades queue (source `loop`, `serves: IS-NNNN`, the row quoted in its own words). A condition's missing sensor comes first, then target sensors, stalled pursuits and rows nothing pursues. At most 3 wait for a yes at once. `bun LIFEOS/LOOP/Loop.ts arc` runs it by hand.
- **The whole-picture comparison, on demand.** `Items.ts` judges every ideal item against the current state and writes one counts row to Replay per run (§ The whole-picture comparison). `bun LIFEOS/LOOP/Loop.ts items` runs it; the Telos state delta renders it.
- The pieces this design replaces still run on their own clocks: `LIFEOS/IDEALSTATE/` (Reconcile, Recommend, Wants, Tiers, Pursuit) and the `delta-daily`, `wants-refresh`, `ideal-reconcile` and `ideal-recommend` workflows. They move into `LIFEOS/LOOP/` with the weeks and arc speeds, and the old path becomes a re-export shim until its callers move.
- **Rate targets.** `Rate.ts` measures "at least N per week, month or year" rows from `OutputSnapshot.ts`'s dated lists, in the daily reconcile; a behind row past mid-period texts once through Vigil, and `IdealState.ts output` gives today's line to the morning brief.
- Stable `IS-NNNN` ids, `measure:` bindings, `pursuit:` links and the fenced AUTOMATED regions, all unchanged.

- **The lanes you can see.** Pulse's `/state` page draws the three lanes plus Vigil's delivery as four, each with its job, one number and every workflow in it with its last run (`Lanes.ts`; which workflows sit in which lane is install data, `USER/LOOP/lanes.json`). `bun LIFEOS/LOOP/Loop.ts lanes` prints the same report.
- **One text a day of what moved.** `Morning.ts`, run by the `loop-morning` workflow at 08:14, words which goals moved since yesterday, how many moves did not, and whether every lane ran, and writes one row for Vigil (`Loop.ts morning`). It follows the Loop's mode: info in shadow, high in enforce.

## What is not built yet

- The cutovers: the reconcile stops emitting so the weeks speed carries its moves, and `ideal-recommend`'s pursuit proposals fold into the arc's filing. Then the reconcile machinery moves into `LIFEOS/LOOP/`.
- The enforce switch's prerequisites on an install: `loop` on Vigil's text-trusted list, chosen by the principal.
- The current-state lane's read of Census and the record.
- The curation suite in Assay and the pruning proposals.
- Move verification and `Loop.ts status`.
- A condition needs a signal before the Loop can measure its `threat:`. The Loop asks for clarification when a signal is missing.

## Related

- **Concept:** `../LifeOs/HillClimbing.md` § 13 (one hill at every level), `../LifeOs/LifeOsThesis.md`.
- **Reads:** `../Replay/ReplaySystem.md`, `../Census/CensusSystem.md`, `../Location/LocationSystem.md`, TELOS.
- **Delivers through:** `../Vigil/VigilSystem.md`, `../Tex/TexSystem.md`.
- **Proposes into:** `../Upgrades/UpgradesSystem.md`.
- **Measured by:** `../Assay/AssaySystem.md`.
- **Runs on:** `../Workflows/WorkflowsSystem.md`.
