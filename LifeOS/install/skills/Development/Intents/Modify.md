# Modify — change an app that already has an ISA

Changes, fixes or removes behavior in an app whose ISA already describes it. The ISA changes first, then the code follows.

## Ideal State

- The change is in the ISA before the code: new behavior has new criteria with rows, changed behavior has its criteria edited, and removed behavior has its criteria removed with a Decisions line saying why. Nothing leaves the ISA silently.
- Every component the change reaches is updated in the same change: the neighbors `Census.ts links system:<key>` lists for the component being changed were each checked, and the ISA, doc or code of any one the change touches moved with it (constitution § The One Loop, "One system").
- A bug fix leaves a criterion behind: the fix added or tightened the criterion whose eval would have caught the bug, and that eval was seen failing before the fix made it pass.
- A defect that is one instance of a class is closed for the whole class: the code's own shape makes a new instance impossible (an API that cannot be misused, a boundary between directories), or a static check in the repo (a lint rule, a type, a dependency rule) fails on any new instance with a message that names the root-cause fix, and that check is a row in the ISA. Instances already in the repo are fixed in the same change, because the next builder copies whatever pattern the code shows it. When neither shape nor a check can close the class, or fixing every instance would outgrow the change, a Decisions line names the class, the reason and the instances left; a one-off defect gets a `no class` Decisions line with its reason.
- Every guard the change deletes or replaces (a validation, an error path, a permission check, a test) is re-established in the new code, or named in Decisions as dropped on purpose.
- A change whose safety rests on a fact outside the diff (a library's behavior, a caller's assumption, a production data shape, a wire format) names that one fact in Decisions and proves it with code run against the real thing; a fact not proven that way is recorded as unproven, never as safe.
- A change to a function's signature, return shape, thrown errors or preconditions leaves every call site in the repo working, shown by a typecheck or by tests that exercise each one; callers outside the repo are named in Decisions.
- Nothing this change added duplicates code the repo already has (a helper, a copied block, state that other state already determines), and no dead code it added remains.
- When a request calls for existing behavior, route it through the same code path used by other instances.
- A change that replaces working behavior (a rewrite, a port, a new path for the same job) adds a differential criterion: the same recorded inputs (Replay rows, fixtures, captured requests) go through the old and the new version, and their outputs agree, or each difference is named in the criterion as intended. The old version's results are captured before it is removed. This is how restore-parity (`LIFEOS/RULES/Verification.md` rule 6) reads at the code level; Anthropic's compiler team caught its bugs the same way, against a known-good reference (2026-02), and its Messages API port found that 98% of tests passing meant about a quarter of real inputs matching (2026-11). The row runs `bun LIFEOS/ASSAY/Differential.ts run <spec.json>` with `old.ref` set to the commit before the change (AssaySystem.md § Differential checks).
- Direction is checked only when it moves: if the change alters L3 or L2, the principal confirmed the new ladder (`Skill("ISA", "restate <isa>")`) before code; otherwise no restate runs.
- New and edited criteria are atomic, one row each (`IsaCheck.ts bar` reports no finding on a new or edited criterion), and each carries its eval at the cheapest honest Assay tier (SKILL.md purpose paragraph).
- A change to the moves of a system with a `## Model` (a new stage, actor, retry, lease or approval) changes the model in the same run, and its `model` row passes before the change is called done; a change that never touches the moves leaves the model alone.
- Changed criteria pass and nothing else broke: Test with `--feature F<n>` passes on each affected Feature, then the fast tier passes across the whole ISA.
- The run ended with the independent code review on each deployable repo it touched, its blockers fixed inside the run (SKILL.md § Safety gates).
- A run whose work ships leaves the repo's release record current before the deploy: `ReleaseRecord.ts prepare --isc "<criteria shipped>"` wrote the version bump and a plain-words CHANGELOG entry naming the criteria that changed with the code, and `ReleaseRecord.ts check` passes, because `Airlock.ts deploy` refuses unrecorded code, a release whose ISA did not change with it, and a release whose ISA has a change-record gap (PREFERENCES § Versioning; ISASystem.md § Code sync).
- Anything new the change adds that the principal will see or use has a reference they approved before code (SKILL.md § Acceptance), linked from the ISA; when their intent changed, the reference they approved changed first.
- Acceptance (SKILL.md § Acceptance) passed on what the change touches that the principal will see or use.
- The ISA records the run: criteria ticked with evidence, judgment calls in Decisions.
- The change record is whole before the report, whatever the change's size (ISASystem.md § The change record): the ask is an Errata entry (filed with `bun skills/Errata/Tools/Er.ts` when the capture hook did not file it) and the Decisions row for the change cites its id with the cause and the decision, or says `self-initiated`; the criteria edits are granular, down to an older criterion the change made untrue and the Feature a new one sits under; the changed rows were run; and the ISA is committed and pushed with the code (a project repo: `bun LIFEOS/TOOLS/ProjectPush.ts check <repo>` passes, then the `git push` it prints; Constitution P18). `IsaCheck.ts change <isa> --base <rev before the change>` exits 0.

## Anti-criteria

- No code change to non-trivial behavior before its criteria change in the ISA; only a trivial change (a typo, a value, an obvious one-liner) is made with no ISA edit.
- Never delete or rewrite criteria, Decisions or the ladder that the principal or earlier runs wrote, except as the change requires and with a Decisions line.
- Never silences a check to get past it: no lint or type suppression added without a Decisions line giving its reason, and no test skipped or loosened that its criterion, unchanged in the ISA, still requires.
- The change adds no code its criteria do not need: no feature, option, abstraction, wrapper or config nobody asked for, and no new dependency for what a few lines, the platform or repo code can do. What the repo already has is used as surrounding code uses it. Validation at trust boundaries, error handling that prevents data loss, security and accessibility are never cut to make the change smaller.
- A deliberate shortcut with a known limit never goes unmarked: it carries a one-line code comment in the exact form `shortcut: <the limit>, <when to upgrade>`, so every one is findable with `rg "shortcut:"`.
- Never ships outside the project's gated deploy command (SKILL.md § Safety gates).
- Never clears its own review with `--allow-dirty`, `--waive-blockers` or `--past-round-cap` (SKILL.md § Safety gates).

## Tool contract

```bash
ROOT="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
bun "$ROOT/skills/Development/Tools/IsaCheck.ts" bar <repo>/ISA.md       # edited criteria still atomic, one row each
bun "$ROOT/skills/Development/Tools/IsaCheck.ts" change <repo>/ISA.md --base <rev before the change>   # the change record is whole (the finish gate runs the same reader)
bun "$ROOT/skills/Development/Tools/IsaCheck.ts" acceptance <repo>/ISA.md --since <run start date>   # before the report, for work the principal will see or use
bun "$ROOT/LIFEOS/TOOLS/ReleaseRecord.ts" prepare <repo> --notes "<what shipped, in plain words>"   # before the deploy: version bump + CHANGELOG entry
bun "$ROOT/LIFEOS/TOOLS/ReleaseRecord.ts" check <repo>          # the same check Airlock runs before every deploy
```

Then `Intents/Test.md` with `--feature F<n>` for each affected Feature, then the fast pass.
