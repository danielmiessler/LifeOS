---
convention: lifeos-freshness-v1
version: 1.0.2.4
---

# The Upgrades System

> **One queue for every system-improvement candidate, from every source, with one lifecycle — the pending half of the change pipeline. The Ledger is the applied half.**

> **Review's queue (2026-10-10).** Review (`LIFEOS/REVIEW/`, Pulse `/review`) is the one place for improving LifeOS. This store is Review's queue underneath, with no page of its own: `/upgrades` redirects to `/review`. The Upgrade skill, which finds outside ideas on the internet, is one input to it like every other source.

**In the quality loop** (concept: `../LifeOs/HillClimbing.md`):

- **Owns:** the one queue of system-improvement candidates and its lifecycle.
- **Never does:** applies a change on its own. Acceptance is human, and the Ledger records what was applied.
- **Reads:** producers: directives, upgrade scans, Errata clusters and false passes, and Assay misses.
- **Writes:** upgrade records, and the before and after complaint rate for an applied change that targets one skill.

## Why it exists

The middle of the pipeline — proposed → decided → applied — had no home, and standing directives ("from now on X") had no deterministic capture at all.

## The store

`LIFEOS/MEMORY/UPGRADES/` (private, in the USER data repo via the MEMORY symlink):

- `records/<id>.md` — one record per candidate: frontmatter (`id`, `status`, `source`, `created`, `expires`, `confidence`, `target_surface`, `session_id`, `ledger_id`, `evidence`) + body (`## Claim`, `## Current State`, `## Recommendation`, `## Notes` history).
- `.state.json` — claim-hash dedup sidecar (same normalized-claim hashing pattern as the hypotheses deriver).

Tool: `LIFEOS/TOOLS/Upgrades.ts` — `add | list | fix-eval | show | accept | reject | apply | link | ledger-check | verify | note | answers | answers-backfill | grandfather | expire | stale | stats | budget | res-status` (`apply` needs `--ledger <entry-id>` naming a real Ledger entry and is refused without it, and also needs what the record's proof needs: a regression plan (`--miss <answer> --proof-test <file> --proof-name "<case carrying the miss>" --pre-fix <commit> --fixed <commit>`) or `--no-proof "<why no proof applies>"`; `link <id> --ledger <entry-id>` ties an applied or verified record to its entry without moving its status; `ledger-check` lists applied and verified records with no Ledger link or one naming no entry; `stale` lists recommended records older than 14 days; `budget` shows each source's open records against its share; `verify <id> --evidence <ev-id>` is the proof gate under Lifecycle; `note` appends a reading that is not a proof; `answers` lists or adds the recorded misses a record answers; `grandfather <id> --note <reason>` records why a legacy record verified before the proof gate is exempt from the proof requirement). On the CLI, `add` also asks Assay's judgment layer (caller `upgrade-fix-judge`, advisory) whether the proposed fix removes the cause or only adds a rule or exemption; the verdict is written on the record as `fix_verdict` and `fix_reason` and never blocks the add. The OPEN-item judge and its Stop gate were retired because the judge could not reliably distinguish the outcomes. Exported functions (`addUpgrade`, `listUpgrades`, `setStatus`, …) are imported directly by the hook and the Pulse module.

## Budgets

Every generator shares one budget of the principal's attention (`../LifeOs/HillClimbing.md` § Attention is the scarce resource). It is split by source in `LIFEOS/USER/CONFIG/upgrades-budgets.json`: the most open (`recommended`) records each source may hold. At its share, `addUpgrade` (and so `Upgrades.ts add`, and every producer that imports it) refuses a new record from that source with a reason naming the source and its count, for example, with invented counts, `over_budget: source analysis has 100 open (recommended) records and its budget is 30`. A decided or expired record frees its slot; a duplicate is still answered as a duplicate.

- **Never budgeted:** `directive`, `correction` and `review`. They are the principal's own words or their yes, and the exemption is fixed in code, so no config edit can put them behind a cap. A budgets file that names one of them is invalid.
- **A budget of 0 pauses a source.**
- **A generator with no share is refused,** and a broken budgets file refuses every generator until it is fixed, so a typo never reopens the door silently.
- **No budgets file means no budgets.** A fresh install files as before. A redirected store (`LIFEOS_UPGRADES_DIR`, a test or scratch copy) reads budgets only from `LIFEOS_UPGRADES_BUDGETS`.
- The count is read without a lock, so two filers of one source racing can overshoot by one each. The budget bounds the queue's growth, not an exact ceiling.

## Lifecycle

`recommended → accepted → applied → verified`, or `rejected` / `expired` (30-day TTL, swept by Review's daily run and on each `/review` read). Illegal transitions are refused by the tool.

**`verified` takes a recorded proof (Review ISA F18, 2026-11-12).** A record lists the recorded misses it answers in `answers` (Errata ids or `session:turn`, set at `add --answers` or backfilled from Errata's `links.upgrade_id` by `answers-backfill`). It reaches `verified` only through `Upgrades.ts verify <id> --evidence <ev-id>`, and the gate accepts only a file `bun LIFEOS/REVIEW/Review.ts prove <id>` wrote after running the unfixed control and the fix on one of those misses, with its counts re-derived from the arms' raw output; hand-written counts have no door. A watch verdict or an impact reading is a note (`Upgrades.ts note`), never the status. `Review.ts proofs` shows each applied change's proof state.

**Applied and verified write back to the errata a record answers (Review ISA ISC-256, 2026-12-04).** When a record that lists Errata ids in `answers` moves to `applied`, each of those errata with no `links.upgrade_id` gains the record's id; when it moves to `verified`, each one is patched to `fixed`. `session:turn` answers name no erratum and are skipped. A fault writing Errata is logged and never fails the move, and a test or scratch store (`LIFEOS_UPGRADES_DIR`) writes back only to a ledger `ERRATA_DIR` names. `bun LIFEOS/REVIEW/Review.ts complaints [--json] [--days N]` shows where every complaint the principal made stands, the Upgrades record it points to included.

## Sources (producers)

> **Note:** Private maintenance intents are absent from the public release; those paths and tools do not exist on an installation.

| Source | Producer | When |
|---|---|---|
| `directive` | Review's daily run (`REVIEW/Journey.ts promoteDirectives`), from the Errata rows `SatisfactionCapture.hook.ts` tags `directive` | A standing directive ("from now on / in the future / always X / never X / new rule / <DA name> should always…" — deterministic phrase match, the DA name read from the DA identity at run time, no LLM) still unanswered after 48 hours: no commit link, Upgrades record, fix or tap. Looks back 14 days |
| `correction` | No longer written as of 2026-08-06 (was: same hook, correction leg) | The dual-write is gone because it filled the store with raw complaint text that nothing read. Historical `correction` records stay on disk, expired in place, and still parse. The memory reviewer still files one when a proposed edit to an always-loaded file is not global in scope and belongs in a skill or project file |
| `upgrade-skill` | `skills/Upgrade` Intents (persist step) | Every 🔴/🟠/🟡 recommendation of a scan run |
| `autonomous` | Nightly deriver (`LearningPatternSynthesis.ts --hypothesize`) | Unchanged — still writes `WISDOM/FRAMES/_hypotheses/`; the Pulse layer maps pending hypotheses into the queue as `source=autonomous`, and accept/reject proxy to graduate/reject. Store filing is paused (budget 0) since 2026-11-10 until its yield is reviewed; the deriver's hypotheses do not pass through the store and are not held by the budget |
| `assay-miss` | Errata triage, from the miss loop | A false pass (a receipt passed, the principal caught a defect) or a cluster of complaints about one skill, proposed as one concrete standing check for that skill. Once applied, the skill's complaint rate before and after is reported. Filed by `Errata.ts misses --file-upgrades` (a manual review; since 2026-12-09 the daily run is `misses --land`, which files nothing and lands a proven draft as a shadow check itself, moving any open or accepted record for that output to applied) and `FalsePassDraft.ts`, one record per false pass, deduped by output id |
| `hillclimb` | `skills/HillClimb/Tools/HillClimb.ts close` | One record per closed climb, naming the climb id, the baseline and best values, and the kept changes. A dream night files none (2026-11-13); a climb that wins also tells the morning digest, and `HillClimb.ts wins` lists every win. The same tool's `verify` records Errata's before-and-after complaint rate for the target skill as a note on the record (an impact reading, not a proof); the record reaches `verified` only through the proof gate (§ Lifecycle) |
| `coach` | `CoachReview.ts` | Daily: a recommendation that the DA change a behavior, mined from the principal's corrections, carrying the correction verbatim and a category. Paused (budget 0) since 2026-11-10 until its yield is reviewed |
| `errata` | Errata triage and recommend (`ERRATA/Triage.ts`, `Recommend.ts`, the weekly pass files) | A cluster of complaints filed as one record, linked back to the Errata entries; a record from `Recommend.ts` lists as `answers` the errata its exemplars captured |
| `evidence` | `EVIDENCE/Recommend.ts` | A routed-versus-held-out comparison whose 95% interval excludes zero |
| `review` | Review (`REVIEW/Review.ts decide`) | The principal's yes on a Review recommendation |
| `loop` | The Loop's arc speed (`LIFEOS/LOOP/Arc.ts`, `../Loop/LoopSystem.md`) | Weekly: the most direct upgrade moves (a missing sensor, a stalled pursuit, a row nothing pursues), each quoting the row in its own words and carrying `serves: IS-NNNN`. At most 3 are in flight at once (waiting for a yes, or accepted and waiting on work), a row never has two at once, and ignored ones expire on the 30-day clock |
| `distill` | The hourly knowledge distill (`LIFEOS/TOOLS/KnowledgeDistill.ts`) | The harness-lane ideas from new Knowledge Archive notes, filed into Review each hour. Its own source since 2026-11-10 so pausing `autonomous` never pauses it; its share is in the budgets file |
| `manual` | `Upgrades.ts add` | Ad-hoc |

## Who works the queue

The `upgrades-resolve` workflow runs on the install's configured schedule (Review ISA F20). It checks open records against the live system. Changes already in place expire with evidence. Changes the workflow rejects include a reason. Changes it builds and verifies get a Ledger entry. Decisions that need the principal go to Review as `ask` items. Today's Decide card and the daily brief surface at most three decisions at a time. A Yes on Today starts the work through Work Start. Prioritize no longer reads this store.

## Ledger integration

The Ledger (`MEMORY/SYSTEMUPDATES/`) stays constitutively applied-only. The link: `LIFEOS/TOOLS/CreateUpdate.ts --upgrade-id <id>` (or `upgrade_id` in stdin JSON) stamps `upgrade_id` into the ledger entry's frontmatter AND marks the upgrade record `applied` with `ledger_id` pointing back (a record already `applied` or `verified` is linked without a status move; a record it moves to `applied` also needs a regression plan, `--miss`, `--proof-test`, `--proof-name`, `--pre-fix` and `--fixed` or stdin `proof_plan`, or else `--no-proof` or stdin `no_proof`, and without one nothing is written). Pulse `/review` shows the join in its applied list.

## Pulse surface

{{PRINCIPAL_NAME}}'s calls show on Today's Decide card (Pulse ISA F57). The full page is `/review`: `/upgrades` folded into it on 2026-10-10 and now redirects there, as `/hypotheses` did earlier. `/review` lists the queue (pending and accepted, source-badged) and every applied change with its ledger id. The API is unchanged: module `LIFEOS/PULSE/modules/upgrades.ts`, routes `GET /api/upgrades`, `GET/POST /api/upgrades/:id[/accept|/reject]`. Hypothesis-backed items carry `hyp:<slug>` ids.

## Boundaries

- **Synapse** captures content ideas, not system changes (its `tech_upgrade` route may forward here later — not yet wired).
- **Memory Tier-C proposals** about identity/contacts/style stay in the Memory lane; facts about the principal are memory, changes to how the system works are Upgrades.
- The store never auto-applies anything; acceptance is human (Pulse buttons) or the principal's explicit instruction in-session.

## Related

- **Concept:** `../LifeOs/HillClimbing.md` § 7 (Upgrades is the action queue).
- **Feeds me:** the HillClimb skill (closed climbs, and the before/after verify); `../Errata/ErrataSystem.md` (clusters and false passes); `../Assay/AssaySystem.md` (the `assay-miss` source, a miss turned into a standing check).
- **I feed:** `../Assay/AssaySystem.md` (new standing checks); `../ISA/ISASystem.md` (sharper criteria); `../Ledger/LedgerSystem.md` (applied changes).
- **ISA:** the queue's own criteria live with its code.
