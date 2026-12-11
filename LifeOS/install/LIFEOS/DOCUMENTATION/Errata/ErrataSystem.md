---
version: 1.0.3.11
---

# Errata — the complaint ledger

> Every moment a human was unhappy with a system we built, or a system caught
> itself failing a human, becomes one JSON line: who said it, about which
> system, what they had asked for, what the system was doing, what it
> answered, how upset they were, and what part they were upset about. The
> line is preserved verbatim first and enriched later through the low OpenAI
> lane, so a future analysis can re-read this year's
> errata and find what today's analysis missed. A daily process enriches, labels and
> triages them into a report, and the v4 pass files recommendations to Upgrades. Errata is the evidence; its recommendations live in Review, which decides with the principal what to change (`LIFEOS/REVIEW/`, Pulse `/review`).

**In the quality loop** (concept: `../LifeOs/HillClimbing.md`):

- **Owns:** the complaint ledger: one verbatim line per moment a human was unhappy, then its enrichment and triage.
- **Never does:** stores anything but complaints, calls a model while the principal types, or acts on its own findings. Upgrades is the action queue.
- **Reads:** everything, by joining: the output ledger, Assay receipts and the run lines. A complaint carries `context.output_ids` (the outputs delivered since the previous typed prompt; with no prompt time and no turn on the session's output lines, the session's outputs from the last 30 minutes, at most 20), so it resolves to output, receipt, run and skill.
- **Writes:** the erratum line and its enrichment. It reports per-skill complaint rates over outputs delivered, false passes (a receipt passed and the principal still caught a defect, counted only when the complaint cites a single output) and misses, and files clusters and false passes to Upgrades.

**Criteria live in the subsystem ISA beside the code.** This doc explains.

Its taxonomies and audit questions are designed backward from the LifeOS changes their answers will drive (2026-09-19).

## What it is not

Not a log of everything that happens: Errata stores complaints only, and sees
everything by joining them to the output ledger and receipts (EventLogger and the
reflections corpus keep the general record). Not a second Upgrades store. Not a per-turn sentiment classifier in the
hook path: nothing in Errata calls a model while you are typing. Not a
dashboard before the data exists.

## The unit

One erratum. Schema: `LIFEOS/ERRATA/Schema.ts`. The load-bearing fields:

| field | meaning |
|---|---|
| `system` | `lifeos` · `other`, plus any names in `LIFEOS/USER/CONFIG/errata-systems.json` |
| `instance` | which install or tenant it came from (a hostname hash for LifeOS, a tenant id for an app) |
| `target` | `instance` (this install) or `lifeos-product` (feedback for the LifeOS project itself) |
| `source` / `channel` | who reported (principal, team, customer, user, hook, agent, job, backfill, detected) and through what door; `detected` is a miss inferred from how the next prompt reacted (`LIFEOS/EVIDENCE/Trigger.ts`), machine-written and never a complaint-rate input |
| `kind` | complaint · bug · feature-request · correction · praise · question · incident |
| `rating` | a number the human actually gave; never inferred, null otherwise |
| `frustration` | 0–3 from countable signals at capture (profanity, caps, repeat markers); null when not computed |
| `complaint` | the verbatim words, secrets redacted |
| `context` | `requested` (the ask in flight), `doing` (last tool calls), `response_preview` + `response_hash`, `session_id`, `isa`, `component`, `cwd`, `version`, `model` |
| `reporter` | stable id + role; customers are never an email in the clear |
| `enrichment` | null until a model fills it: `how_upset`, `which_part`, `what_upset`, `reporter_right` (+ reason), `root_cause_hypothesis`, `class`, `proposed_fix`, `confidence`, plus `model` and `enrichment_version` |
| `status` / `links` | new → enriched → triaged / upgrade-filed → fixed / wontfix / duplicate; links to the upgrade, incident, issue, commit, FAILURES dir |

Entry enrichment lives inside `enrichment`; audit judgments and fix proposals are stored separately in `labels-v3.jsonl` and `proposals-v3.jsonl`. The validator refuses a machine
source carrying a rating and an enrichment no model wrote. That is the lesson
from the FAILURES corpus, where a fabricated `rating: 3` on every correction
poisoned the analysis built on it.

## The store

Plain JSONL, no database. `LIFEOS/USER/ERRATA/errata-YYYY-MM.jsonl` inside the
USER repo (a few lines a day, versioned with everything else about you).
Rotation is the month boundary plus `errata rotate --before YYYY-MM`, which
gzips older months into `archive/` after verifying the round-trip; archived
months are still read. Large attachments go to `~/.local/state/lifeos/errata/<id>/`
outside git. Nothing is rewritten in place: an update is a `patch` line that
folds onto the erratum by id at read time, so the log stays the truth and a
torn trailing line is skipped, never fatal.

Every erratum the store appends, and every patch that sets a status or an enrichment, also writes one row on the Replay `errata` stream (`LIFEOS/REPLAY/lib/quality.ts`): the id, kind, system, the status after the change, and the session and output ids. The row never carries the complaint, the context text or the enrichment prose. The ledger keeps writing as before and stays the store every Errata reader uses. Only the real ledger mirrors to the live record; a fixture or scratch ledger mirrors only into a scratch record, and a record fault is logged, never thrown. This is step 1 of the five-step Replay migration.

## The doors

- **The hook.** `hooks/SatisfactionCapture.hook.ts` writes every explicit
  numeric rating, praise signal, explicit correction, and standing directive
  to this ledger via `LIFEOS/ERRATA/Capture.ts`. Numeric ratings become one row
  with `kind: praise` at ≥7 and `kind: complaint` below; praise has
  `rating: null`. A rating ≤3 or explicit correction may add a deep-context
  `FAILURES/` attachment linked as `links.failure_dir`, and a standing directive
  is tagged `directive` (on the correction's own row when one prompt is both). Review's
  daily run files its Upgrades record, linked as `links.upgrade_id`, only if it is
  still unanswered after 48 hours. Implicit
  sentiment inference remains removed.
- **`/er <text>`.** Deliberate feedback from the terminal. A leading tag picks
  the kind (`bug:`, `feature:`, `praise:`; default complaint); `--product`
  marks it as feedback about the LifeOS project rather than this install.
  `/er review` lists recent entries; `/er triage` runs triage now. Skill: `skills/Errata`.
- **Backfill.** `errata backfill` imports the older signal stores
  (`ratings.jsonl`, retired 2026-09-20 and replaced by Errata, low rows; every
  FAILURES `sentiment.json`; every correction-sourced Upgrades record) idempotently.
- **Mining.** `errata mine` sweeps session transcripts under `~/.claude/projects/` with the same deterministic frustration and correction classifier as the hook, no model, resumable; the daily run does it first.
- **Apps.** Production apps can implement the intake contract in `ErrataIntake.md`. The pull command (`errata sync`) is not built: `Errata.ts` has no `sync` command at this head, and no app is wired in (M2-M4).

## Reading it back

Fresh installs can run the shipped `errata-daily` workflow manually with `bun LIFEOS/WORKFLOWS/workflow.ts run errata-daily`. For automatic daily runs, a configured `delta-daily` calls `errata-daily` as its Errata step. The shipped `errata-weekly` workflow can run manually and is scheduled for Sunday at 07:15 in the principal's timezone (`15 7 * * 0`), with one catch-up run after a missed schedule.

`errata daily` runs unattended on the OpenAI low lane, never the Anthropic subscription. Its fault-isolated stages run in order starting with mine, enrich, label (audit labels into `audit/labels-v3.jsonl`), triage and report, followed by the v4 pass. Both shipped workflows call Errata with `--json` and receive one `{ok, failed, stages}` value on stdout. The two that shape the ledger:

1. **Enrich** a bounded daily batch of eligible entries whose `enrichment` is null, newest first. The run stops at 150 entries or ten minutes, excludes unauthorized tenant sources, and validates each model reply against the schema; a malformed reply leaves the entry null.
2. **Triage** groups enriched entries by system and class and writes
   `LIFEOS/USER/ERRATA/reports/triage-YYYY-MM-DD.md`, which opens with `references: historical` frontmatter (it quotes paths as they stood that day, so the reference check skips it by that marker; `bun LIFEOS/ERRATA/Triage.ts --mark-reports` adds the marker to older reports). The daily run passes
   `file: false`, so it closes every entry as `triaged` and files nothing. The
   weekly v4 pass does file (see v4 below). A manual `errata triage`
   (`/er triage`) still files one Upgrades record (`source: errata`) per cluster
   with two or more entries or any entry at `how_upset` 3, sets
   `links.upgrade_id` and `status: upgrade-filed`, and Upgrades dedupes by claim
   hash, so a re-run files nothing twice. `errata misses --land` (the
   `errata-misses-daily` workflow) drafts a check for each Assay false pass and lands it as a shadow standing check for the output's skill when the check fires on that output's own bytes; it files nothing, and a draft it cannot prove is named in its report with the reason. A shadow check only ever flags. `errata misses --file-upgrades` still files one approval item per false pass for a manual review. A false pass is a complaint attributed to the one output it is about, whose receipt passed (the line's own receipt, or the newest one for the same bytes); a complaint about none or several outputs (everything the turn delivered) does not say which one, so it names none.
3. **Report** (`Report.ts`, `errata report [--json --dry-run]`, the daily run's report stage) is Errata's own state, told once a day. It counts the last seven days of entries by system and kind (inferred `detected` rows never count) and the entries still in `new` or `enriched` after 48 hours that the daily run should have moved (backfill, detected and tenant rows are not part of that pipeline, and neither are incident mirrors, the rows the incident loop files for its own record, which `incidentMirrorOf` names). It emits one roll-up event to Vigil, medium while any entry is stuck and low otherwise, and one high event the first day an applied or verified assay-miss fix is seen to have raised its skill's complaint rate. The same counts go to `state.json` in the state directory, the file the Current State region reads. Only counts and ids leave the module, never entry text. `--dry-run` computes the state and the events and writes and emits nothing.

## Where a complaint's record goes after capture

A complaint's own record now carries what happened to it (Review ISA F22, Errata ISA F13). Four writers patch it, and none of them but a proof or the principal sets `fixed`:

- **An Upgrades record that answers it.** Errata's weekly pass files records whose `answers` list the errata they came from. When such a record moves to `applied`, each answered erratum with no `links.upgrade_id` gains the record's id; when it moves to `verified` (a recorded proof), each one is patched to `fixed` (`Upgrades.ts` setStatus). A fault writing Errata is logged and never fails the move.
- **A commit from its own session.** Review's daily run links each principal complaint of the last 14 days that has a session id and no commit to the first later `commit` row of the same session on the Replay record, as `links.commit` (12 characters). It is a candidate answer and never changes the status (`REVIEW/Journey.ts linkSessionCommits`).
- **The principal's tap.** Fixed patches the erratum to `fixed` and tags it `verdict:fixed`; Not fixed tags it `verdict:not-fixed` and reopens a fixed row to `triaged` (`Journey.ts setVerdict`).
- **The incident loop**, which closes an incident's mirror row as before.

A `links` patch adds to the links already on the row, key by key (`Store.ts all()`), so two writers that each add one link never drop the other's. A proof never overrides the principal's own Not fixed, and a complaint closed without a fix stays closed. The weekly pass does not file a cluster again while a record for its bucket or rule is open, or was filed under any status in the last 60 days (`Recommend.ts REFILE_DAYS`), and files one record per bucket in a run.

`bun LIFEOS/REVIEW/Review.ts complaints [--json] [--days N]` reads the result: every complaint, correction, bug and requested change the principal made in the window (30 days by default), each at one stage computed from its status, links and Upgrades record (new, answered in session, queued, in work, applied, fixed, not fixed, unanswered, closed without a fix), with the answered and fixed shares and a per-day anger series. Machine-written rows (job incidents, `detected`, backfill) never count. Review's loop-flow instrument reads the answered share.

`/er review`, `/er list`, `/er show ERR-…` and `/er triage` run their action and file nothing (`Er.ts`, ISC-244).

## v4: every exchange, many small questions (shadow)

v3 asks the judgment layer one 14-way `failure_class` choice per erratum, so it only sees what the regex capture already caught. v4 reads every prompt the principal typed and asks small yes/no questions that code composes, the way the router was rebuilt (ISA F6).

1. `errata exchanges` streams the session transcripts and keeps each typed prompt (the `typedText` filter in `Exchanges.ts`) with the end of the reply before it, the ask before that, and the last three tool calls. Each row records whether the ledger already holds an erratum for that turn (`captured`: same session, same text or within 30 s and before the next prompt). A rerun appends nothing.
2. `LIFEOS/ERRATA/Questions.ts` holds only nouls in four groups: detect (is the principal reacting to something that went wrong), blame (the assistant, the outside world, a change of mind, LifeOS machinery), mode (fifteen failure kinds, several may be true) and cost (lost time, a risky action, blocked). Pure composers turn the answers and the registry cuts into is_failure, defect, a primary class in v3's 14 values, secondary classes, and severity 0–3, or null when an answer is missing.
3. `errata v4 detect` asks detect and blame of every exchange as `judgeMany` pools under the judgment caller `errata-triage` (shadow; `errata-triage` is only the caller name now, since the scheduled job it once shared a name with became the `errata-daily` workflow). `errata v4 diagnose` asks mode and cost only of composed failures. `errata v4 report` splits failures into reported (already in the ledger) and unreported. Answers are stored raw, so a recalibrated cut re-composes without a re-ask.
4. `errata eval sample` draws the gold set (300 exchanges, session-capped, 180 composed failures); `fixtures/LabelBrief.md` is the blind labelers' brief, generated from the bank; `errata eval agreement` reports kappa per question and the 2-of-3 majority; `errata eval score --check` compares v4 with v3's single choice and with the regex, reweighted to the corpus and with session-block intervals.

5. `Combiner.ts` reads the engine's probabilities directly instead of one fixed cut per question: a learned detect head decides who gets diagnosed, and a class head names the class. `ClassTier.ts` puts class on a model judge instead (OpenAI lane through `Inference.ts`, flex tier, answers cached in `v4/classtier.jsonl`), because a noul composition named the labelers' class for too few of the detected failures on gold. Its second look reads the same answer for an exchange the detector passed and flags it when the model names a failure. `ClassTier.ts eval --write` records which level ships and whether the second look is on; Triage4 uses the tier only while the recorded prompt hash matches, else the engine's class stands in.

All v4 data lives under `LIFEOS/USER/ERRATA/v4/`. A v4 run never writes the ledger or `audit/labels-v3.jsonl`, and the state sent to the judgment layer carries no erratum id, session id or home path. ISC-44 held on a session-disjoint holdout (v4 beats v3 on detection and class), and detection recall on the holdout is high (ISC-56). Class given detection is still under its 80% bar (ISC-53), and both v4 judgment callers stay in shadow.

## v4: from failures to recommendations (M7b, shadow)

The first question about a failure is whether a rule already covers it. The answer decides the fix: a covered failure needs the rule enforced, an uncovered one needs a rule written.

1. **Rule index** (`Rules.ts`). Every rule in the system prompt, PREFERENCES (its domain sections are part of that one file since 2026-10-25), the current Algorithm, the DA's Writing Style section and, where an install has one, CLAUDE.md's rule sections becomes one unit: a top-level bullet or numbered item, a table row, a paragraph or a fenced chunk. Sources resolve through `SystemContext.ts`. The id is `<source>.<nearest heading slug>.<6-hex content hash>`, so an edit elsewhere never moves it; an edited rule keeps its id when its words overlap a vanished unit of the same source by 60% or more. The index lives at `v4/rules.json`.
2. **Coverage** (`Coverage.ts`). For each diagnosed defect a BM25 retriever picks four candidate rules, weighing the complaint and its failure class over the reply's topic. The judgment layer asks one `rule_covers` noul per pair; one exchange's pairs share a call and every exchange goes in `judgeMany` pools. A covered failure is `enforce_rule`, otherwise `add_rule`; no model text decides it. A failure dated on or before its covering rule's own date broke no rule and is counted apart.
3. **Leaderboard.** The v4 report gains "Most-broken rules": the rule's id and text, count, distinct sessions, severity mix and two exemplar messages, sorted by sessions then count.
4. **Clusters** (`Cluster.ts`). A covered failure's bucket is its rule id and stays whole, since the rule is the cause and enforcing it is the fix. An uncovered one's bucket is class × component, where the component is the hook, skill, tool, subsystem or file named in the complaint, reply or tools. Inside those buckets the judgment layer asks `same_root_cause` of each member's three nearest neighbours and code merges connected pairs.
5. **Recommendations** (`Recommend.ts`). Clusters rank by distinct sessions × (1 + mean severity), and the two fix types rank apart (`--top N` is per fix type), so one large rule bucket cannot crowd out every missing-rule gap. For each top cluster with five or more failures and no open Upgrade already carrying its bucket or rule token, the OpenAI lane (`max`, `flex`) reads five to eight exemplars, the rule text, related Upgrades and the hook catalog, and writes a target, a change and a falsifier. For a covered rule the writer follows `LIFEOS/RULES/SelfHealing.md`: a hook or check only for a checkable artifact property or an irreversible act, otherwise the doctrine change that fixes why the rule loses, otherwise no target. The judgment layer then asks whether it is already done, whether it is more prose for a covered rule, and whether it addresses the exemplars. A doctrine check retrieves the rules nearest the change (the same retriever as coverage) and asks, of them together and of each rule read whole, whether the change re-creates what a rule retired, requires what one forbids, or makes mandatory what one leaves optional. Code drops a recommendation on any failed check; the same questions over SelfHealing's placement rules, and whether the change puts a model call inside a hook, are flags, never drops. Survivors go to `v4/recommendations-<date>.jsonl`, drops with reasons to `recommendations-dropped-<date>.jsonl`. Only `--file` writes to Upgrades (`source: errata`, at least five exchange ids, and as `answers` the ledger id of each exemplar's captured erratum, found by the same session and words or capture window the exchange extract used; an exemplar with no captured erratum is left out, and an exchange carries no prompt index, so none becomes a `session:turn`), and records the filing in `v4/filed.jsonl` so the report can show each filed cluster's rate before and after its Upgrade was applied. A `source: errata` Upgrade filed by hand that cites exchange ids gets the same row, in the bucket most of its cited failures fall in (`withHandFiled`); one whose cited ids match no bucketed failure gets none.

All M7b questions run under the shadow judgment caller `errata-coverage` (its own budget, so coverage can never starve daily detection). Its two cuts (`rule_covers`, `same_root_cause`) were calibrated on blind labels from three labelers (`Act.ts calib draw|brief|agreement|calibrate`, ISC-54) before anything could file; `Act.ts recheck` re-runs every current check on a stored list. `errata daily` now ends with a v4 pass (new exchanges, detect, diagnose) and `errata weekly` with the M7b pass (index, coverage, clusters, recommendations filed with `--file` inside the `errata` source's Upgrades budget, report). Both are fault-isolated: a v4 failure is logged and never changes the job's exit code, except in the daily run, where a v4 detect or diagnose stage whose engine calls errored on at least half of its candidates (an engine outage) fails the run.

## CLI

```
bun LIFEOS/ERRATA/Errata.ts add --system lifeos --source principal --channel terminal --kind bug --complaint "…" --reporter-id principal --reporter-role principal
bun LIFEOS/ERRATA/Errata.ts list [--system --kind --status --since --limit --unenriched] [--json]
bun LIFEOS/ERRATA/Errata.ts show <id> · stats · validate
bun LIFEOS/ERRATA/Errata.ts enrich · triage [--include-backfill] · daily [--limit N --mine-limit N --skip-mine --json] · weekly [--json] · report [--json --dry-run] · backfill · mine [--root DIR --limit-files N --dry-run]
bun LIFEOS/ERRATA/Errata.ts by-model [--since DATE] · skills [--since DATE] · links [--since DATE] [--json] · misses [--attribute] [--file-upgrades] [--no-attribute] [--apply <upgrade id>] · impact --skill <Name> --since DATE [--days N] | impact --landed
bun LIFEOS/ERRATA/Errata.ts audit label|human|propose|report|calibrate-labels|calibrate|status
bun LIFEOS/ERRATA/Errata.ts rotate --before YYYY-MM
bun LIFEOS/ERRATA/Errata.ts exchanges [--full] · v4 detect|diagnose [--limit N] [--dry-run] · v4 report
bun LIFEOS/ERRATA/Errata.ts v4 rules build|show <id>|search <text> · v4 cover [--limit N] [--dry-run] · v4 cluster [--dry-run]
bun LIFEOS/ERRATA/Errata.ts v4 recommend [--top N] [--file] [--dry-run] · v4 act [--top N] [--file]
bun LIFEOS/ERRATA/Errata.ts eval sample|brief|agreement|score [--check]
```

Paths are overridable with `ERRATA_DIR`, `ERRATA_STATE_DIR` and `ERRATA_V4_DIR`; tests always use a temp dir. Only the default ledger keeps its run state (`state.json`, the transcript sweep's cursor) in `ERRATA_STATE_DIR`; any other ledger keeps it in a `.state` directory inside its own directory (`stateDirFor` in `Store.ts`), so a run over a scratch ledger never rewrites the real run state.

## Milestones

M1 LifeOS (this doc) · M2–M4 production app integrations · M5 historical
transcript mining.

## Related

- **Concept:** `../LifeOs/HillClimbing.md` § 6 (Errata is the pain signal) and § 8 (the miss loop).
- **Feeds me:** `../Assay/Records.md` (output lines and receipts, joined through `output_ids`); the principal's reactions as labels.
- **I feed:** the HillClimb skill (`skills/HillClimb/`): its Survey ranks hills from `skills`, `misses` and the v4 most-broken rules, and its Verify reads `impact` to decide whether a climb made complaints fall; `../Upgrades/UpgradesSystem.md` (clusters, false passes and misses); `../Assay/AssaySystem.md` (labels on receipts); `../Vigil/VigilSystem.md` (skills with outputs and no receipts).
