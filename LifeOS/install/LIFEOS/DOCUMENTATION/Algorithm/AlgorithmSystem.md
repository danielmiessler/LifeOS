---
convention: lifeos-freshness-v1
version: 2.0.3.12
---

# The Algorithm — the LifeOS Thinking System

> **The Algorithm is how LifeOS thinks.** It is the unified loop that takes anything — a question, a bug, a product, a life goal — from its current state toward its ideal state, by writing done down as testable criteria and refining until every criterion survives every test it can be subjected to. The criteria live in the **ISA** (`ISA/ISASystem.md`); the Algorithm is the system that creates, sharpens, pursues, and verifies them. The ISA is the noun; the Algorithm is the verb.

**In the quality loop** (concept: `../LifeOs/HillClimbing.md`):

- **Owns:** the climb at the scale of one run against the ISA.
- **Never does:** owns the whole-system loop, or measures an output itself. Assay measures, gates read, Errata and Upgrades tighten the next hill.
- **Reads:** TELOS, the ISA, and Assay receipts for the exact bytes about to be delivered.
- **Writes:** the ISA (criteria, Decisions, Verification) and the work itself.

**The Algorithm names two things: the system and the file.** The system is the whole thinking apparatus — the system prompt, the dynamic context routed by the Constitution's Context map, the Algorithm sections of the Constitution, the ISA, the enforcement hooks, and the Pulse instruments working as one. The file is the completion-criteria doctrine, now the Algorithm sections of `LIFEOS/CONSTITUTION.md` (§ The Algorithm, § A run is complete when, § Run contracts); `LIFEOS/ALGORITHM/` keeps version history only. When context makes it ambiguous, say "the Algorithm system" vs "the Algorithm sections"; unqualified, "the Algorithm" means the whole.

---

# Part I — Philosophy

## Why a thinking system at all

A frontier model is already an extraordinary executor. What it lacks, out of the box, is everything *around* a single response: durable knowledge of what you ultimately want, a written definition of done, mechanical consequences for claiming completion without proof, and a place where what the work taught survives the session. Left alone, even a superb model produces confident motion in whatever direction the prompt happened to gesture.

The Algorithm is the harness that supplies those missing pieces — and deliberately nothing more. It is the operational half of intent engineering (`LifeOs/LifeOsThesis.md`): TELOS holds what the principal ultimately wants; the ISA holds what done means for this task; the Algorithm is the loop that connects them to actual execution and then verifies the output against the stated intent. Intent is not fully conveyed until the result is checked against it.

## The one loop

This section is the loop at the scale of one run. The whole-system loop, including how outputs are checked and how misses become new checks, is `../LifeOs/HillClimbing.md`.

Everything is one loop: move a thing from its current state to its ideal state **by climbing a hill we define as we climb it**. Runs are conjecture and refutation against the ISA.

The ISA is the hill and the instrument at once. It articulates the ideal state as criteria; each criterion names the tool probe that would falsify it and carries it as an executable assert (a Test Strategy row that Assay resolves at the cheapest honest tier: code assert, then the judgment layer, then a model judge, then the principal; `manual` is the rare named exception), so the ISA is its own test suite — literally, as evals — and **evidence is altitude** — without tool evidence there is no up or down, only motion. A probe passing is height gained. A probe failing forces the productive question: *is the code wrong, or is the criterion wrong?* Either answer improves something — the build, or the articulation.

Altitude only counts on the right hill. Nothing in an ISA matters more than making sure we are working on the right thing, in the right direction, toward what the ideal state actually looks like, and a perfectly verified build of the wrong thing is the most expensive failure the loop can produce, because every green probe makes it look like success. So the ISA opens with the `## Ideal State` ladder (one sentence, a summary, the full articulation), the principal confirms it before the climb starts (the ISA skill's Restate intent), and a drift check (`bun LIFEOS/TOOLS/IsaLadder.ts drift <isa>`) tests whether the criteria still describe it.

The loop is fractal. A one-line answer and a week-long build are the same loop at different depths; TELOS is the same loop at life scale. There are no modes, no tiers, no separate "simple path" — depth is a property of the work, not a switch on the system.

Enhancement never stops. Every capability in the system — context gathering, thinking skills, research, agents, audits, the nudge layer, the principal's corrections — exists to enhance the ISA: sharpen its criteria, surface its unknowns, fold in what the work teaches, until it is the hard-to-vary shape of what done actually means. During the build (nudges), at the close (gates), and after completion — a reopened ISA continues the same climb in a later run.

## The target: euphoric surprise

The whole point of a run is **euphoric surprise**: the principal got exactly the desired output, in the right amount of time, for the right amount of spend. Not "technically what was asked." Not "impressive but three days late." The target has three axes — right output, right time, right cost — and missing any one misses it.

This matters because it makes quality a *bounded* objective. A system aimed only at output quality gold-plates; a system aimed only at speed ships slop. Euphoric surprise forces the trade-off to be made consciously on every run, and the completion contract checks it explicitly: the spend matched the task, and breaks in either direction were surfaced, never silent.

Euphoric surprise is also the **meta-ideal-state of every ISA**. Each ISA articulates the specific ideal state of one piece of work; above every one sits this same universal goal — euphoric surprise in the human using the system. An ISA's `## Vision` section is where the general target takes specific shape: what that surprise looks like for this particular work. This is why a run can close every criterion and still fail — hitting the specific ideal state while leaving the user flat misses the summit the whole system exists to reach. It is also why every ISA's ladder is written from the summit, the euphoric version of done for everyone the work touches, and never from the floor of what must not break (`ISA/ISAFormat.md` § The Ideal State ladder).

## Dynamic range: spend is discovered, never predicted

Nothing classifies a prompt into a lane at entry: the per-prompt Route step and its learned heads were deleted on 2026-11-10 (`Router/RouterSystem.md`), and the session model applies `LIFEOS/USER/CONFIG/PREFERENCES.md` § Routing itself. The principal's depth words make the turn a run that native thinking and effort carry; spend remains discretionary and difficulty is *discovered* from the criteria and their evidence gates as the climb proceeds. Trivial work finishes in seconds on almost nothing; frontier work pulls in parallel agents, cross-vendor audits, stronger models, hours or days.

The mechanism is elegant: **the criteria keep spend honest on their own.** You cannot close what you did not verify, so hard work — work with many criteria, deep verification modalities, wide blast radius — pulls the right resources in automatically. Easy work, with two criteria and an instant probe, cannot justify ceremony and gets none.

Two things outrank the model's judgment: the principal's explicit steering in plain language ("go heavy", "quick pass", a stated budget), and blast-radius safety rules, which never relax regardless of how small the task feels.

This was not the original design. Earlier versions predicted effort (E1–E5 tiers), routed models by rubric, and mandated per-tier procedure. All of it was retired in mid-2026 — see Lineage below — because prediction-before-work systematically failed in both directions, and because every rubric was scaffolding a more capable model didn't need.

## The governing principle: around the loop, never inside it

The Algorithm adds four kinds of thing to native model execution. It never scripts cognition — no thinking floors, no selection rituals, no mandated reasoning steps, no self-assigned scores, and since 2026-10-16 no binding route on depth words either. The admission test for any new piece of the system: **is it context, an artifact, a tooth, or an instrument?** If it's a step, a floor, a ritual, or a self-score, it doesn't ship.

| Layer | What it adds | Components |
|---|---|---|
| **Context** | What the model can't know | The startup files StartupContext.ts loads (Constitution, identity files, Preferences), learning injection, memory hot-layer, event nudges |
| **Artifacts** | What the model won't externalize | The ISA (`ISA/ISASystem.md` + `ISA/ISAFormat.md`), Decisions/Learning trails, KNOWLEDGE, reflection records |
| **Teeth** | What the model won't hold itself to | The completion criteria (Constitution § A run is complete when), the IsaCodeSync/doc-sync/verification/format/ISA-fold/ISA-structure/deploy-registration/deploy-marker gates (`hooks/StopGates.hook.ts`; the art-quality gate was retired 2026-10-16), cross-vendor audit, keep-class doctrine (`RULES/Philosophy.md` § Ideal-State Prompting) |
| **Instruments** | What makes the work observable | Pulse (phase telemetry, work registry, live events), voice announcements, observability JSONL streams |

The reasoning behind the ban on scripted cognition is the same Bitter Lesson logic that governs all LifeOS prompting: **procedure encoded for a capable model caps it below its ability and rots as models improve.** State WHAT done looks like as testable outcomes, name the constraints, hand over good tools — then trust the model to find HOW. The Algorithm sections of the Constitution are therefore an *outcome contract*, not a procedure: they state what must be true when a run is complete, and explicitly leaves how to get there, and how much to spend getting there, to the model's judgment. Four keep-classes of procedural content survive this test and are never cut: safety gates, verified gotchas, exact tool contracts, and output-format contracts.

## Teeth: declarative rules decay, enforcement doesn't

Declarative rules without mechanical enforcement can decay. Verify compliance through observed outcomes because a self-scored audit can miss violations.

The response is structural, and every criterion in the Constitution's Algorithm sections is annotated with its enforcement class:

- **HOOK** — a deterministic gate blocks mechanically. A done-claim without tool evidence in the transcript is refused at the Stop boundary, not frowned at.
- **CHECK** — a gate the run itself executes and records (completeness scoring, class-sweep enumeration, ask-fidelity logging).
- **SELF** — honest self-attestation, explicitly labeled as such and watched for decay by the recurring audit.

Corollaries: a gate that never fires — or always passes — is presumed theater until data says otherwise. Duplicated inventories are forbidden, because a second copy of any list provably rots. And the system is **audited, not trusted**: a recurring EvaluateEfficacy run measures token cost of always-loaded surfaces, gate fire/catch rates, dead-letter detection, and doctrine↔implementation drift against the recorded runs available to the installation.

## Verification doctrine: the modality must match the criterion

The deepest single idea in the Algorithm's verification stance: **evidence has a modality, and the probe must exercise the same path the user does.** A file criterion closes on a read; a deploy criterion on a live probe; a web/UI criterion only on a real browser hitting the actual URL; an appearance criterion only on viewed, non-degenerate pixels; a motion criterion on a frame scrub. "curl returned 200" does not verify a page a human loads in a browser — it can literally fetch a different page.

Verification covers both the scope of the criterion and the time at which it can fail.

- **Evidence must cover what the criterion spans.** When a criterion quantifies over a container — a site, a corpus, a fleet — the container passing is not evidence for its members. The probe set touches every member *type* the user actually consumes, and a deterministic gate sweeps the rest.
- **Evidence must arrive when the failure can exist.** For cache-mediated surfaces — DNS, certs, CDNs — a probe at T+0 rides warm caches and proves nothing about steady state. Such criteria close only on authoritative-source evidence plus a delayed re-probe, or hold an explicit deferred-verify state with a named watcher.

And the summary prohibition that carries the whole stance: **"should work" is forbidden vocabulary.** A criterion is closed on evidence or it is open.

## Failure is data: the learning half of the loop

A run that only produced its output wasted half of what it generated. The Algorithm treats every run as an experiment on three subjects at once — the thing being built, the articulation of what was wanted, and the system itself:

- **The ISA at close is not the ISA at open.** Discoveries fold in as they arrive: criteria added, split, tightened, killed. A run whose transcript shows discoveries but whose ISA shows zero deltas after scaffold has failed this criterion.
- **Learnings route to where they structurally live.** A reusable fact lands in KNOWLEDGE; a preference in the operational rules; a non-obvious failure in the skill that owns the domain; a deterministic behavior in a hook. Fixing the system, not writing a memo — the self-healing doctrine.
- **The trail is queryable.** Reflections append to a structured corpus (operational fields only — no self-scores, per the decay law), and that corpus is what the recurring audit and the improvement passes mine. The system's own history is its test data.

---

# Part II — The System

## Component map

| Component | Role in the Algorithm system | Canonical doc |
|---|---|---|
| System prompt | Constitution: output contract, security, verification doctrine | `LIFEOS/CONSTITUTION.md` |
| Dynamic context | Constitution § Context map, startup files, hook-injected session context | `DOCUMENTATION/Config/ConfigSystem.md` |
| The Algorithm sections | The completion criteria and everyday execution contracts; conditional background and nudge details are explicitly routed | `LIFEOS/CONSTITUTION.md` |
| ISA | The artifact: done as falsifiable criteria | `DOCUMENTATION/ISA/ISASystem.md` + `ISAFormat.md` |
| Hooks | Mechanical enforcement — the teeth that don't decay | `DOCUMENTATION/Hooks/HookSystem.md` |
| Pulse | The instruments | `DOCUMENTATION/Pulse/PulseSystem.md` |
| Memory/Learning | The loop's persistence: reflections, signals, curation | `DOCUMENTATION/Memory/MemorySystem.md` |

## What a completed run must satisfy

The Constitution's Algorithm sections state the full contract — eleven criteria (stable ids 2, 3, 6, 7, 9, 10, 11, 14, 17, 18 and 19; cut numbers are never reused), each annotated with its enforcement tooth. In compressed form, a run is complete when:

1. **Done was extracted, never transcribed (2).** On new-product work the ISA articulates the ideal state from everything knowable, every candidate is dispositioned in the extraction manifest, and `phase: complete` means the ideal state itself, never the milestone.
2. **What must not happen is written down (3).** At least one anti-criterion, and on a new project or an ISA with several Features a fresh-mind absence review whose findings become `absence` rows.
3. **A Discuss round came before the uncertain part was built (6)** whenever `IsaAlign.ts status` says DISCUSS, a restate answer was more than a clean yes, or a correction changed the destination.
4. **The same failure surviving two fixes got a fresh diagnosis, not a third patch (7).**
5. **A class defect closed only after one search enumerated every sibling (9)** across both trees, and a changed file other things read had its consumers found and tested.
6. **Every explicit ask was met, skipped with a stated reason, or surfaced (10)**, checked by AskFidelity as the last gate before close; no criterion passed because its wording softened.
7. **The builder never graded its own build (11).** An independent, non-forked look was elected by blast radius, and every finding was adopted, rebutted or deferred in the Log.
8. **The ISA at close is not the ISA at open (14).** Corrections, failed probes and discovered constraints were folded in as they arrived.
9. **Reach priced the spend (17).** An answer that would change doctrine, a standing rule, a persistent ISA or future runs earned the scrutiny that change deserves, however short.
10. **The main session was the ISA's only writer (18).** Delegates handed results back, and no criterion closed on a report that never arrived.
11. **The run stopped only when every open criterion was closed or blocked on something only the principal can give (19)**, each blocker named.

The evidence rules these criteria lean on (modality, coverage of what a criterion spans, arrival when the failure can exist, restore parity) are stated under Verification doctrine above and in `LIFEOS/RULES/Verification.md`.

That compression is for orientation; the Constitution is the contract. Read it: `LIFEOS/CONSTITUTION.md` § A run is complete when.

## The event layer: nudges, not procedure

Standing prose about what to do "whenever X" decays like all declarative rules, so the live layer asks its questions **at the moment they're answerable** instead. One deterministic runner (`hooks/AlgorithmNudge.hook.ts`) fires bounded nudges on events — zero inference, matched against prebuilt indexes:

The current rows and their bound live in one place, the header of `hooks/AlgorithmNudge.hook.ts`, and the hook prints each ask when it fires; no doctrine file keeps a copy (since Algorithm 10.1.0.0).

Rows are bounded by construction: a nudge may only ask a question about an outcome already stated in the Constitution's Algorithm sections. A row that maps phrases to mandated procedure, or whose pass condition is "a tool was invoked," is banned — that would be scripting cognition through the back door.

## Spend

Spend scales to the task — intelligence, verification depth, parallelism, time, and money follow the difficulty and blast radius the work reveals. Every capability is on one menu, elected by judgment against the task: skills, agents, thinking tools, stronger models, native harness features, second-look eval suites. A depth directive is reported, never prescribed: the model decides what fits (since 2026-10-16; the Route step itself was deleted 2026-11-10). One thing is not on that menu: the per-ISC assert. Every criterion carries at least one Test Strategy row (an `eval` row for the multi-sample class, a direct-probe row for everything else), and the default that closes almost every criterion is the instant direct probe; only an eval row's depth (tier, k) is a spend call.

A small set of spend facts are tool-contracts rather than judgment calls: inline-reachable answers spend zero agents; mechanical execution classes dispatch to delegate models while the frontier model keeps judgment work; work units are sized to the model's smart zone (~100k tokens), with the ISA as the durable state that lets execution slices each earn a clean context, and non-trivial building, testing and modifying go through the Development skill against the ISA, while the execution shape (inline, agents, skills, a Workflow written for the task, ultracode) is the model's call (Constitution § The Algorithm; the `IsaCodeSyncGate` Stop hook blocks a turn that changed ISA-governed code without writing that ISA, and the LifeOSHooks start check refuses an edit before its governing ISA is read); and model-carrier facts live in exactly one probed registry (`LIFEOS/TOOLS/models.ts`), never restated as prose that can rot. Current details: `LIFEOS/CONSTITUTION.md` § The One Loop (dynamic range), § Run contracts (work units); routing doctrine is in `LIFEOS/USER/CONFIG/PREFERENCES.md` § Routing.

## Telemetry, records, resume

- **Observability is the ISA itself.** `phase:` is a minimal lifecycle value — set at start, at complete, and in between only when it genuinely changes; the ISASync hook mirrors every ISA write to the work registry that feeds Pulse. That write IS the telemetry; there is no separate ceremony.
- **Reflection** — any run that did real work appends a structured record (operational fields only, no self-scores) to the reflections corpus, joinable against the principal's ratings.
- **Resume** — an ISA body edit on a completed task rewinds it to learning and increments the iteration; appending to `## Verification` / `## Log` does not count as a body edit. After context compaction: read the ISA, continue, never redo passed gates. Registry: `MEMORY/STATE/work.json`.
- **Close** — a run ends in the single LifeOS output format (constitution § Output Format): the answer leads, carries which criteria closed on what evidence and what's open.

## Health doctrine

The Algorithm system is audited, not trusted. The recurring **EvaluateEfficacy** run measures: token cost of always-loaded surfaces, gate fire/catch rates, dead-letter detection, capability reach, budget adherence, and doctrine↔implementation drift. Its baselines are the reflection corpus, the execution log, and the observability streams. Run it when efficiency is in question and after any core-surface change.

## Lineage

The Algorithm earned its current shape by repeatedly cutting its own scaffolding:

- **v1–v6** accreted procedure per incident — phases, tiers, selection rituals, self-scored audits — the natural drift of any rule system that patches each failure with a new rule.
- **The 2026-07-10 audit** split kernel from shell with usage data: the verification spine and format contracts earned their place; choreography and self-scores did not (measured compliance for prose-only rules ran 11–22%; self-scores ran near-constant).
- **v7.0.0** restructured the file as an outcome contract. **v8.0.0** (2026-07-11) completed the move: a one-page criteria set plus the live event layer. The same day, the modes (MINIMAL/NATIVE/ALGORITHM), the effort tiers (E1–E5), and the model-routing rubric were all retired — spend became discovered, not predicted.
- **v8.x** has since hardened the evidence doctrine with incident-derived criteria (container coverage, temporal fidelity, restore-parity baselines) — each new tooth traceable to a real failure, each stated as an outcome, never as procedure.
- **v8.1.0.0** (2026-11-06) cut the file to the eleven completion rules no other document states, and the same day those rules moved into the Constitution.
- **v9.0** (landed 2026-11-06) is the Algorithm inside the Constitution: its contract is six sections there, and a version file under `LIFEOS/ALGORITHM/` is a snapshot of the completion criteria, never the live text.
- **v9.1** (landed 2026-11-10) made routing the principal's preference. § Routing left for PREFERENCES, the per-prompt route and its judge are gone, and the Algorithm is what done means and how a run records it.
- **v9.1.5.0** closed the 9.x line. The 9.x numbers were assigned on 2026-11-13, one per set of changes since 8.1.0.0: a major, a minor, three features (Fable think legs, the model-switch line, criterion 9 reaching the docs) and three patches. 9.1.4.0 (2026-11-19) is a fourth feature: criterion 11 ties an adopted class finding to its CLASS-SWEEP line and makes a review verdict cover only the commit it read. 9.1.5.0 (2026-12-04) is a fifth: every change to a project with an ISA leaves its change record there (ISASystem.md § The change record), and `IsaCodeSyncGate` blocks a turn whose ISA edit lacks the parts code can read.
- **v10.0.0.0** (2026-12-05) is the live version. The principal set the major to match LifeOS 10, so the system and its Algorithm share one. The six sections and the eleven completion criteria are the text 9.1.5.0 named: the number moved and no rule did.

The system was briefly named **Ascent** (2026-07-10) and renamed **the Algorithm** on 2026-07-11 — one name for the whole thinking apparatus and its doctrine file.

## Deferred Refactors

A registry of known-good refactors **intentionally deferred** because they're premature today but become correct at a named trigger — documented so the deferral is discoverable, not folklore.

### `Clarify` generic primitive — extract when N=2

**Status:** Deferred. Re-open trigger: a second concrete artifact-owner needs interview-shaped clarification.

**Current state (N=1):** the ISA Interview intent walks an ISA's thin sections, asks one question at a time, writes answers back. Telos has a parallel-shape intent performing single-section TELOS edits.

**Why not extract today:** at N=1.5, DRY-ing into a shared `Clarify(artifact, schema, thin_section_detector, question_generator)` primitive would force a speculative API shape — the mechanic differs in cadence, audience, and detector logic.

**Re-open trigger:** the day `Telos.Update` gains an auto-trigger on stale-section detection, OR a third artifact-owner (threat model, content brief, design spec) needs the same shape. "It would be cleaner" alone does not qualify.

## Examples

### One bug, one trip around the loop

A reader reports: **"the newsletter signup button does nothing on mobile."** Watch the Algorithm run its loop on it — the point is that every step is the same conjecture-and-refutation motion, and nothing closes without evidence.

1. **Reproduce before reading code.** Open the page at a phone viewport in a real browser and tap the button. It genuinely does nothing. (Skipping this step — jumping straight to the code — is how you "fix" a bug that was really a caching issue and ship nothing.)

2. **Write done as a criterion.** *Tapping "Sign up" on a phone viewport submits the email and shows the confirmation state.* The falsifier is built in: tap, and either confirmation appears or the criterion is false.

3. **Probe, and read the failure.** The tap does nothing — the criterion is false. Now the loop's defining question: *is the criterion wrong, or the code?* Here the criterion is right (that's what the button should do), so the code is wrong. A DOM read shows an invisible cookie-banner overlay sitting on top of the button, eating the tap.

4. **Fix, then close on evidence of the right modality.** Give the overlay the correct stacking so the button is reachable. The criterion closes only on a real phone-viewport tap that produces the confirmation — not on "the CSS looks right."

5. **Sweep the class.** One overlay ate one button; did it eat others? A single check of every control beneath that overlay — the criterion isn't done until its siblings are enumerated and each is clear.

6. **Fold in what it taught.** The overlay-stacking trap becomes a check (an Assay row or a gate), so the next run recognizes the pattern instead of rediscovering it.

Six steps, one motion: state done as a falsifiable criterion, attack it, let the failure tell you whether the map or the territory was wrong, and never mark it closed without the right evidence.

### The loop as a picture

```mermaid
flowchart TD
    A[Current state: something is broken or missing] --> B[Write done as criteria — each names its falsifier: the ISA]
    B --> C[Build toward the criteria]
    C --> D{Probe the criterion with tool evidence}
    D -->|passes| E[Altitude gained: criterion closed on evidence]
    D -->|fails| F{Criterion wrong or code wrong?}
    F -->|code| C
    F -->|criterion| B
    E --> G{All criteria closed?}
    G -->|no| C
    G -->|yes| H[Ideal state: done is every criterion verified]
    H -.->|a new feature is a criterion that does not hold yet| B
```

The diagram is the whole system in one frame: the ISA defines the hill, evidence is the only way up it, a failed probe routes to *either* the build or the articulation, and "done" is a mechanical property — every criterion closed on its own assert, resolved by Assay at the cheapest honest tier — not an opinion. The dashed edge is why the loop never really ends for anything with a lasting identity.

### Spend, discovered not predicted

The same loop runs at wildly different depths, and nothing decides the depth in advance:

- **A one-line answer** ("what's the capital of France?") is the loop collapsed to a single instant probe — no ISA ceremony, no agents. The criterion is trivial and closes on recall.
- **A typo fix** is a trivial change and gets no ISA: make the edit, re-read it, done in seconds.
- **A payment-flow migration** pulls in parallel agents, a cross-vendor audit, and a captured before/after baseline — because the criteria (money still moves, at the old rate, with no dropped transactions) *demand* that evidence, and you cannot close what you did not verify.

Difficulty is read off the criteria and their evidence gates, not guessed from a label. The migration earns its spend by having criteria that can only be closed expensively; the typo cannot justify ceremony and gets none.

---

## Cross-References

- **The Algorithm (the contract):** `LIFEOS/CONSTITUTION.md` § A run is complete when and § Run contracts
- **The ISA (the artifact):** `LIFEOS/DOCUMENTATION/ISA/ISASystem.md` · format: `ISA/ISAFormat.md` · hierarchy: `ISA/ISAHierarchy.md`
- **ISA skill:** `~/.claude/skills/ISA/SKILL.md`
- **LifeOS thesis (the loop at OS scale):** `LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md`
- **Ideal-state prompting doctrine:** `LIFEOS/RULES/Philosophy.md` § Ideal-State Prompting
- **Hooks (the teeth):** `LIFEOS/DOCUMENTATION/Hooks/HookSystem.md`
- **Pulse (the instruments):** `LIFEOS/DOCUMENTATION/Pulse/PulseSystem.md`
- **Master architecture:** `LIFEOS/DOCUMENTATION/LifeosSystemArchitecture.md`
- **Dispatch resolution:** `LIFEOS/DOCUMENTATION/Router/RouterSystem.md` (since 2026-11-10 a registry and status check only; routing policy is `LIFEOS/USER/CONFIG/PREFERENCES.md` § Routing)
- **Historical:** modes (`LIFEOS/ALGORITHM/archive/modes/README.md`, retired)

## Related

- **Concept:** `../LifeOs/HillClimbing.md` (the whole-system loop; this doc is the loop at the scale of one run).
- **Feeds me:** `../ISA/ISASystem.md` (the hill); `../Assay/AssaySystem.md` (the receipt for the exact bytes about to be delivered).
- **I feed:** `../ISA/ISASystem.md` and `../ISA/ISAFormat.md` (criteria and Decisions); `../Assay/AssaySystem.md` (the ask and the ISA a check compiles from).
