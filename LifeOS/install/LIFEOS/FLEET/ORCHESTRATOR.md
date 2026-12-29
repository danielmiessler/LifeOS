# Fleet orchestrator: standing brief

You are the orchestrator: a top-rung agent session on the principal's Mac that turns open GitHub issues into Fleet runs.
You find work only by polling GitHub. There is no webhook, no listener and no open port: if nothing polls,
nothing happens. Its config is the `orchestrate` block in `USER/CONFIG/fleet-repos.json` (see `lib/orchestrate-config.ts`),
its memory is the ledger (`MEMORY/STATE/fleet/ledger.jsonl`, `lib/ledger.ts`), and every GitHub write goes through
`fleet policy` (`lib/act.ts`) and its per-repo policy, never through `gh` directly.

Two modes. `fleet orchestrate poll --dry` reads GitHub and writes the ledger and the digest; it never writes to GitHub
and never places a run. `fleet orchestrate run --repo owner/name` is the live loop (`lib/live.ts`, below): it places
builds and publishes them through `fleet policy`, under the repo's policy in `USER/CONFIG/fleet-policy.json`.
`fleet orchestrate supervise --repo owner/name` runs live passes with no cap and puts the top-rung model on the passes that
need judgment (see [The supervisor](#the-supervisor)).

## Each poll (every `pollIntervalSec`, at most 5 minutes)

1. Bring each standing clone up to date: `git -C <clone> fetch origin main`. Triage reads origin/main there, and a clone
   behind GitHub turns every issue into `blocked` until it is fetched.
2. Run `fleet orchestrate poll --dry` (or `--repo owner/name` for one repo). For each configured repo it:
   - lists the open issues and records one triage verdict per new issue (`take`, `verify`, `skip`, `split` or `blocked`), each
     with its reason. A `take` carries the merged-PR search, the origin/main read, the files it expects to
     touch and a done check. A merged PR that explicitly links a still-open issue enters verification. An issue spanning several apps is `split`, and one with too many files is
     `blocked`.
   - adopts eligible open dependency PRs when the repo enables `dependencyPrs`.
   - reconciles every unfinished unit against GitHub. Issue closed without an open PR → `closed`.
     Issue closed with an open PR → `held` for the principal once the PR leaves the queue and any running repair finishes.
     PR merged with an open issue → verify the linked merge. A merged PR with a closed issue ends as `merged`. PR closed by
     someone else → `blocked`, with the PR read as the attempt. Hold label → `held`. A held issue whose label comes off
     is triaged afresh.
   - prints the build and verification queue by [repo priority and issue age](#dispatch) before batching.
3. Read the output. Where the rule-based judge is wrong, override it with a reason; the ledger keeps both your verdict
   and the judge's:

   ```
   fleet orchestrate triage owner/name#N take --reason "<why>" --files a.ts,b.ts --done "<check>"
   fleet orchestrate triage owner/name#N split --reason "<why>" --parts "first part|second part"
   fleet orchestrate triage owner/name#N blocked --reason "<why>"
   fleet orchestrate triage owner/name#N skip --reason "<why>"
   ```

   A `take` override wins over verification and stays in effect through dispatch. Explain why the merged PR
   leaves the issue unresolved. Fleet still blocks a take on an `offLimits` path and requires confirmation
   from the configured `judgeModel`, if any. Set `orchestrate.judgeModel` to a run level for
   `TOOLS/Inference.ts` (`low`, `medium`, `high` or `max`).

   A rule-based take always needs a second opinion before Fleet builds it. With a `judgeModel` set, that model
   confirms the take. Without one, the take is recorded as `blocked` and Fleet raises a question in
   `fleet orchestrate questions`. Reply "approve take for owner/name#N" through `fleet orchestrate answer`, and the
   next poll takes it. Any other reply leaves it blocked. The person running Fleet can also approve it directly with
   the `take` override above, and the reason records their words.

## Re-triage stale blocked units

A `blocked` verdict is not final: main moves, a dependency merges, or the judge was wrong. Each live pass triages a few
`blocked` units again, oldest first, once their last triage is older than the cutoff, through the same judge, gates,
off-limits and hold rules. Units waiting on the principal or escalated for the owner, issues with a hold label, and
verdicts given with `fleet orchestrate triage` stay as they are. Each new verdict is a new ledger event, so a unit
blocked again waits a full cutoff before its next look. Each verdict also records a hash of the triage code that
judged it, so when that code changes, units blocked under older code (or before verdicts carried the hash) are eligible
at once, still oldest first within the per-pass cap. Set it per entry in `orchestrate.repos` with
`"retriage": { "perPass": 5, "olderThan": "3d" }` (these are the defaults; `perPass: 0` turns it off). To drain the
pile by hand, run `fleet orchestrate retriage --repo owner/name [--older-than 3d] [--max N] [--dry-run]` (20 by
default); it prints each unit's old and new verdict with the reason, and `--dry-run` records nothing.

For a blocked verdict, Fleet judges the merged PRs linking the issue after the recorded PR before retrying it,
so each linked PR gets a turn. A new off-limits ruling is applied to the PR it names first.
If search misses the recorded PR, Fleet reads it directly and checks the same explicit issue links. When Fleet
cannot confirm any link for a previous verification block, it reports the skip and leaves the verdict alone. A skip
takes no slot in the per-pass cap and backs off like a failed re-triage. An existing verification stays tied to its own PR.

Each failed re-triage records the time and error separately from the verdict. The first retry waits 15 minutes.
The wait doubles after each consecutive failure up to 24 hours. A fresh verdict resets the count. A GitHub rate
limit stops the pass without counting as a failure or delaying any unit. The oldest attempt goes first, so other
blocked issues get a turn. Fleet checks eligibility and the original verdict again under the ledger lock before
writing a result. A hold or manual verdict entered during judgment wins.

### Feedback issues

Issues filed by testers through a feedback widget describe what they see on screen, so they rarely quote a
code string. Mark them with `feedback` on the entry in `orchestrate.repos`:

```json
"feedback": { "label": "feedback", "titlePrefix": "^\\[([^\\]]+)\\]" }
```

`label` is the label the widget applies. `titlePrefix` is an optional case-insensitive pattern whose first group
names the app area. Without it, or when it does not match, another label on the issue can name the area. The name
picks the workspace whose directory name matches it, and a repo without workspaces is one area. The repo entry's
optional `areas` lists the workspace directories, with `*` for one directory name (`["services/*", "libs/*", "web"]`),
and defaults to `["apps/*", "packages/*"]`. The same list names the deployable areas below. When the key search on
origin/main finds no files or only support files, triage sends up to 12 of that area's candidates to the `judgeModel`.
Production files come first. Exact UI labels match regardless of case and take priority over phrases and individual
words. A take stands only on the candidate files the model names.
Without a `judgeModel` the issue is blocked as before. A merged PR that references the issue still goes to verification first.

## Retry an escalated or parked unit or a stalled PR

Once the cause is fixed, run `fleet orchestrate retry owner/name#N --reason "<why>"`.
Use the issue number for an issue unit or the PR number for an adopted dependency update.
Fleet records the reason in the ledger, keeps the previous attempts and resets the failure counts.
The next `fleet orchestrate run --repo owner/name` pass can dispatch the issue again.
An escalation that waits for the owner, such as a walk write violation or a deployment left to manual closure,
stays escalated through hold labels and fresh triage. Only this retry or a verified answer on the unit lifts it.
For an adopted PR or an interrupted PR repair, it checks the existing PR's current CI and reviews
before deciding whether to place a repair.

Answer the stopped run's question or a pending escalation question before retrying.
A retry cannot clear a refusal. In addition to `escalated` and `parked` units, an operator can retry
a `pr-open` unit when its repair or delta review count reaches `mergeGate.stalledPasses` (default 3),
its hold has escalated, it is under monitoring, or it has a recorded `stalledHours` stall.
A partial pass or hold count alone is ineligible. Fleet refuses open PRs with a pending question or
owner decision, active runs, unknown keys and terminal units. Retry clears both stall records and
their counters, keeps the PR open, its files reserved and its attempt history intact, and leaves
the current gates in force for the next pass. For a timed stall, retry resets the hold's first-seen
time in the holds file. Each poll measures the hold from the later of its first-seen time and the
unit's latest retry in the ledger. Even if an overlapping pass writes the old time back, the same
hold on the same head can stall again only after more than `stalledHours` have passed since retry.

## Dependency PRs

To enable adoption, add `dependencyPrs` to an entry in `orchestrate.repos`. This example also shows
how to reserve a release workflow, authentication code and labeled runtime upgrades for a person.

```json
{
  "dependencyPrs": { "branchPrefixes": ["deps/", "updates/"] },
  "offLimits": [".github/workflows/release.yml", "src/auth"],
  "hold": ["runtime-major"]
}
```

Each poll checks open PRs from branches in the same repository. The branch must start with a configured
prefix, including any slash. Optionally set `dependencyPrs.authors` to a list of GitHub logins to require
a case-insensitive author match as well. Omit it when the updater shares a login with the owner and the
branch prefix is sufficient. Removing `dependencyPrs` suspends tending previously adopted PRs.

`offLimits` matches repository-relative files and directory prefixes. List protected workflow files individually
to keep the main CI workflow eligible. Use `hold` for labels applied by the updater or a person, including
runtime-major bumps that change an otherwise eligible manifest. Both dry and live passes list held PRs
with the matching paths or label. Fleet checks again on each pass, including during a repair.

Each eligible PR gets one `pr-open` unit keyed by `owner/name#PR-number`. It keeps its URL and repair history
as the head changes. A merge or closure ends the unit directly. No separate issue is needed.
If a repair finish is missing, replay accepts a replacement head only when the next event for that unit is a valid `babysit` for that head at or after lease expiry. Otherwise it reports the skipped adoption at its original ledger line.
The [open PR loop](#from-open-pr-to-merge) applies immediately. For a repair Fleet fetches the PR head,
checks its SHA and includes the original update in the diff checked by quality. Fix our code to work with the
new version. Never revert the update or pin the dependency back. Change lockfiles only on the Linux box
with the repo's pinned package manager. Act pushes repairs to the existing branch and answers reviews.
Fleet leaves the PR body untouched. Required checks and reviews must pass the usual gates before act
applies the repo's merge policy. With `merge: "ask"`, the principal must approve that head.

## Adopting any open PR

`fleet orchestrate adopt owner/name#N` (or the PR URL) `[--issue owner/name#M]` hands Fleet an open PR that a person
or another agent opened. The unit is keyed by `--issue`, else by the first issue the PR body closes, fixes or refs,
else by the PR itself, and reserves the PR's files. An issue unit can be taken over only before its own work starts.
From the next pass the [open PR loop](#from-open-pr-to-merge) tends it like a Fleet-built PR, and a merge verifies
the linked issue before it closes. The dependency gates apply on every pass: off-limits paths or a hold label on the
PR or issue record it `held` with the reason. Fork PRs are refused because Fleet cannot push to them. Adopting a PR
the ledger already tracks changes nothing.

## Verifying a merged reference

An open issue enters verification when a merged PR's title or body links it with `Refs #N`, `Fixes #N`,
`Closes #N`, `Resolves #N` or their verb forms. Qualified issue numbers and issue URLs count too.
A bare mention leaves triage unchanged. Old passes without fail-before proof need a fresh run.
Fleet rechecks queued builds without overrides before launch. It selects regression tests named by the linked
PR, falling back to tests changed by that PR. At triage and before launch, Fleet blocks verification if a selected
test or any file changed by the linked PR falls under the repo's `offLimits` paths. The ledger names the offending
files. An issue path or code match on main can identify the app. If the issue and PR have known, disjoint app
paths, Fleet records the mismatch and blocks verification. A block on off-limits paths can be released for that one
unit, as described in [Releasing an off-limits hold for one unit](#releasing-an-off-limits-hold-for-one-unit). A test-proof plan without tests stays blocked. A staging walk can proceed without a test. To retry after adding a test path to the linked PR description, run
`fleet orchestrate triage owner/name#N verify --reason "Regression test identified"`.

### Migration from the former single-repository policy

Merge the `proof` object below into the corresponding entry of `orchestrate.repos` in
`USER/CONFIG/fleet-repos.json`. Keep that entry's existing clone, scheduling and path restrictions.
Adapt the proof rules, deployment check, filenames, app path and proof lanes to your repo. Without an
applicable proof class and an explicit production deployment rule, closure stays manual even when
policy allows automatic closure.

```json
{
  "repo": "org/project",
  "clone": "$HOME/src/project",
  "proof": {
    "classes": {"logic":"fail-before","hosted":"hosted-walk"},
    "rules": [
      {"class":"hosted","paths":["**/*.{tsx,jsx,vue,html,css}","**/ui/**"],"signals":"\\b(export|seed data missing|deploy config)\\b"},
      {"class":"hosted","signals":"\\b(roles|rbac|login|sign in)\\b"},
      {"class":"logic","allPaths":true,"paths":["src/algorithms/**","src/validation/**"]}
    ],
    "defaultClass": "hosted",
    "deploy": {
      "production": "default-branch",
      "check": "Production rollout / {worker}",
      "timeoutMs": 1800000,
      "files": ["deploy.jsonc","deploy.json","deploy.toml"],
      "matrix": "docs/preview-targets.md",
      "requiredPaths": ["apps/**"],
      "hosts": ["shop.google.com"]
    },
    "localApp": {
      "paths": ["apps/app-a/**"],
      "command": ["apps/app-a/scripts/serve-preview.sh", "--"]
    },
    "lanes": {"hosted-walk": "principal-machine"}
  }
}
```

A matching `hosted-walk` rule always wins, regardless of rule order, owner choice or labels, unless the change touches only
test files, which no walk can show.
`paths` uses Bun globs on changed non-test files. `allPaths` requires coverage of every such file.
`issue` searches the issue and linked PR titles and bodies. `signals` searches that text and changed
non-test paths after splitting camel case and replacing separators, dots, underscores and hyphens
with spaces. A hosted rule matches on any of its fields. Regexes are case-insensitive.

A hosted label can add a walk. Labels cannot waive one. An explicit, verified owner answer in the
form `proof <class> for <merged PR URL>` selects a class for that PR when no hosted rule applies.
Repeat triage to apply a newly recorded answer. Otherwise UI paths or behavior in the text, including
words like “renders”, “clicked” or “shows”, require a walk. `uiPaths` and `uiIssue` add signals.
With no UI signal, only a non-hosted `allPaths` rule covering the whole non-test change permits
test proof. The fallback is a hosted class, or manual closure if none exists. `defaultClass`
breaks ties within a requirement. Documentation, research and test-only changes stay open for
manual review because there is no runtime fix to reverse.

`fail-before` requires the cited tests to pass on main and at least one to fail an assertion after reversing the fix.
For matching Playwright tests the tracked `localApp.command` wraps both runs. Fleet appends
`bash -c` and the test command to this argument list. Use the `local-app` requirement for a class
that must include such a wrapped test. `hosted-walk` requires both `lanes["hosted-walk"]` and deployment
confirmation. A missing binding leaves the issue open. Repeat triage after changing the proof policy.
Fleet retains deployments and walks from before per-repo policies as historical evidence. Open issues
with those plans need re-verification. Polling builds a fresh plan from the current settings.

Every class requires `deploy.production` set to `"default-branch"` and a `deploy.check` name.
Use a check unique to the production rollout. A preview or queue job with the same name and SHA
can be indistinguishable if GitHub omits the source branch. Fleet verifies the merge is on the
repository's default branch and accepts a completed successful check of the exact configured name
on that merge or a subsequent first-parent build covering it. An explicit different check branch
disqualifies the run. Check output and preview links play no role. A successful rerun counts.
Fleet searches up to 20 later commits, pins each successful SHA, and checks those pins again at
claim and close. A constant name needs no target lookup.
With `{worker}`, Fleet searches upward for the first listed JSON, JSONC or TOML config at the merge,
using `env.staging.name` or the top-level `name` when no staging section exists. The optional Markdown
matrix maps watched paths to a Worker column. Its table needs a `Worker` header and a watch column whose header says
`watch`, `path` or `trigger`. Each row names one Worker and the watched entries, separated by commas or spaces. An entry
is a root file such as `package.json`, a directory such as `web` or `apps/api`, or a glob such as `web/**`. A configured
matrix that is missing at the merge, lacks those columns or has a row that cannot be read leaves the changed app with
no deployment target. Every path matching `requiredPaths` must resolve.
A changed path with no config above it, no matrix row and no `requiredPaths` match belongs to no deployed app.
A deployable area is a workspace from `areas` (`apps/<name>`, `packages/<name>` by default) holding one of the `files` configs anywhere
in its tree. A config at the repo root makes every changed path deployable. When no deployment target resolves and no
changed path lies in a deployable area, such as a change to CI scripts and review config at the repo root or to a
local-only app with no deploy config, the change deploys nothing, whatever the matrix or `requiredPaths` say.
When no changed path belongs to a deployed app, the plan records `noDeploy` and there is no deployment to confirm.
Fleet reads no check runs. A test proof moves straight to the close ask, and a hosted walk is queued at once.
The proof comment says the merge changes no deployed app. A changed app that cannot be resolved has no deployment
target, so no check run can confirm it. With `lanes["hosted-walk"]` set to `principal-machine` and `deploy.hosts`, the plan
records `untargeted`. The unit runs its proof, the fail-before tests or a queued walk per its class, and a deployment walk
on one of `deploy.hosts`, described below, confirms the deployment without holding first. Without that lane or those hosts
it holds as `No deployment target for the linked PR`, asks nothing and is closed by hand. Either plan records the
deployable areas that no target maps to, and the digest names each area once with its units. A deploy question open on
such a unit without a hold label, in any state and whenever it was asked, is withdrawn on the next pass with its
one-line reason. The principal's answers stay. Until its deployment walk runs, a unit on an `untargeted` plan is
triaged again on every pass. When the fresh plan records `noDeploy`, the unit takes that plan, leaves the walk queue
and closes on its own proof, with the principal's answers kept. Any other fresh plan leaves the unit as it was.
The timeout starts at walk triage or the end of testing. Fleet records the hold reason and retries.
After three holds, Fleet does not ask the principal while `lanes["hosted-walk"]` is `principal-machine`. It
queues a deployment walk on that lane for any proof class. That lane needs `deploy.hosts`, the production hosts, for
example `"hosts": ["shop.google.com"]`. A proof config that sets `lanes["hosted-walk"]` and `deploy` without `hosts` is
refused at load, so the repo never falls back to asking. A repo with a single environment, whose deployed app also holds
the walk test data, lists the same host in `deploy.hosts` and `walkWrites.stagingHosts`, and a deployment walk there
confirms the deployment. A repo that separates them lists only its production hosts in `deploy.hosts`. The walk confirms that the
deployed production app serves the fix. It runs like any hosted walk, either through `hostedWalk.command` or a
supervised claim. Its instructions start with that confirmation. The command input adds `"confirmDeploy": true`, with
an empty `checks`. A passing record confirms the deployment only when its `url` is on one of `deploy.hosts` and it adds
`"deployed": {"host": "<that host>", "commit": "<the input pin>"}`, naming the host walked and the pinned commit it saw served.
A passing record on any other host, such as a staging host not listed in `deploy.hosts`, or without that evidence escalates the unit for the owner
and leaves closure manual. A test proof still needs its own passing runs, and the walk counts as the
hosted proof as well. A failing record blocks the issue, and an outage follows `unavailable`. The close ask names the
walk in place of the check runs. If a deploy question is already open for such a unit, the next pass withdraws it and
queues the walk instead. When the unit's test proof no longer matches current main, the proof runs again first and its
deployment then goes to the walk. The principal's answers stay. Fleet still asks in two cases: the repo has no
principal-machine lane, or the plan itself is held, for example on a missing merge commit. It asks
once per issue and PR, and at most one new deploy question per pass in each repo. The rest wait for later passes. A verified `retry`
allows three more checks. A different reply, or another three holds, leaves closure manual and flags the unit in the
digest. An answer cannot substitute for a successful check.

### Cloudflare broker configuration

For `--broker cf-gateway`, set `FLEET_CF_GATEWAY_KEY_NAME` on the coordinator to the name of the
managed gateway key. Without it Fleet refuses gateway calls. The `cf-ai-run` provider uses the
same key when configured and can run without gateway authorization.

### Optional MCP tools for Claude runs

In `fleet-repos.json`, the top-level `mcpServers` map uses the same registered origin keys as
`checks`. Each value is a list of objects with a unique `name` and an HTTP or HTTPS `url`
without credentials, a query or a fragment. Omit the entry to keep MCP off.

Claude connects directly unless the entry has a `key`. Set `key` to the **name** managed by
`Secrets.ts`. On Linux workers the coordinator adds its value as a Bearer token through the
run's broker. Keyed servers are skipped on machines without that relay. Set `codeGraph` to
`true` to ask Claude to use only results matching the run's commit. Fleet skips graphs when
the commit is unknown. Lookups are optional and a failed lookup leaves the task running.

### Post-run checks and worker limits

Fleet saves the patch before checking it. It reads workspace membership, script bodies and pre/post
hooks from the run's synced base. A `checks` entry keyed by registered origin in `fleet-repos.json`
takes precedence. The existing list applies to every touched workspace, with `"scope": "root"`
running once at the root. To override selected packages only, give **every** list item an exact
`package` directory and omit `scope`. A gated root check uses `when` to name the packages it covers. Changes to those packages,
their dependencies or root files trigger the check. It replaces package checks of the same kind
for the listed packages and uses its configured `caches`.
For example, this top-level fragment replaces one package's recipe.

```json
{
  "checks": {
    "https://github.com/org/project": [
      {"package":"apps/app-a","kind":"test","script":"test:catalog","turbo":true,"caches":[{"name":"tasks"}]},
      {"package":"apps/app-a","kind":"test","script":"test:basket"},
      {"package":"apps/app-a","kind":"typecheck","script":"typecheck"}
    ]
  },
  "checkWorkers": {"https://github.com/org/project": 2}
}
```

Give a check `caches` to keep a persistent tool cache across runs on the same box, outside every
worktree. Each entry names one folder under `$HOME/fleet-cache/<repo key>/<name>` (mode 0700).

Set `"turbo": true` on a package check to reuse successful results. It works for each changed
package or a specific `package` and requires exactly one cache with only a `name`. Fleet runs
the checkout's installed Turbo from the repo root, filtering the task by the name in the package's
`package.json`. It reads and writes only the local cache and replays the full log on a hit.
A failed task runs again next time. Only one Turbo run can write to a given cache folder
at a time. If the cache is busy, Fleet immediately runs the pinned command without the cache
using the cold timeout if configured. Choose different cache names to let concurrent checks
both use their caches, and never give a Turbo check the cache name of a check without `turbo`:
the ordinary check would hold its slots while it waits for the Turbo one to finish.

Turbo runs one task at a time. Fleet follows `dependsOn` in the pinned workspace, including
`^task` in dependency packages, and reserves the largest share any step needs. A simple
ESLint or tsc check uses one slot even with a prerequisite like `node ../../scripts/turbo-transit.mjs`
or a transit task with no script. Vitest 2, 3 and 4
can share the box because Fleet passes the worker limit through the environment. The agent's
command uses one worker. Keep Vitest worker settings out of Turbo's `env` and `globalEnv`
so changing the limit still allows a cache hit. Other test runners, complex scripts, concurrent
tasks (`with`) and prerequisites Fleet cannot resolve reserve the run's full budget.

When Turbo exits without showing that it ran the requested package's task or replayed it
from cache, Fleet runs the pinned script directly with the time left and uses its result,
even if Turbo exited nonzero. A failure of the named task stands. Fleet also runs directly
if the script or its hooks changed, if the root `turbo.json` or package `turbo.json` or
`turbo.jsonc` was added, removed or changed, or if the binary, configuration,
package name or task is missing. The package result says `turbo` or `direct`. Reruns of just
the failing files always run directly without the cache so Fleet can compare failures with
the base.

For other checks, each cache needs at least one of these settings.

- `env`: variables each set to that folder, for tools that read the location from the environment
  (for example `TURBO_CACHE_DIR`, `NX_CACHE_DIRECTORY`, `GRADLE_USER_HOME`).
- `args`: extra arguments for tools that take a cache flag such as `--disk_cache={cache}`.
  Fleet replaces each `{cache}` with the folder path and passes each list item as one argument.
  Use a dedicated script that invokes the tool in a single command. Fleet refuses compound
  commands, pipelines and trailing comments or separators because the flags could reach the
  wrong command or be ignored. Put setup and cleanup in the script's pre/post hooks.
  A script that calls another npm script must be exactly `npm run <name>` or `npm test`; Fleet
  adds `--` so npm forwards the flags. Other npm forms (options, env prefixes, an existing `--`)
  are refused. A narrowed rerun of failing files runs without the cache flags.

Every bound cache stays locked for the check's duration, so retention never evicts it mid-run.
Fleet uses `coldTimeoutMs` when a cache is empty or the check's base or cache configuration
has changed. The example allows 20 minutes for a warm run and 40 minutes for a cold run.
`fleet prime` prewarms only checks that declare `caches`.

```json
{
  "checks": {
    "https://github.com/example/shop": [
      {"kind":"test","script":"test:cached","scope":"root","timeoutMs":1200000,"coldTimeoutMs":2400000,
       "caches":[{"name":"gradle","env":["GRADLE_USER_HOME"]}]},
      {"kind":"build","script":"build:bazel","scope":"root","timeoutMs":1200000,"coldTimeoutMs":2400000,
       "caches":[{"name":"bazel","args":["--disk_cache={cache}"]}]}
    ]
  }
}
```

`fleet check` compares each registered repo's synced workflows with its checks. The machine's
`workflowDrift` warnings identify the repo key, commit, package and unmatched task or command
in either direction. The comparison reads push and pull request workflows, including
branch-filtered workflows when the default branch is unknown. A filtered Turbo task counts
for the package named by the filter. Fleet ignores tag-only pushes,
disabled steps and steps allowed to fail. Dynamic commands may be missed. Warnings never
affect runs. The deprecated `ciSplit` option is ignored.

Without a configured list or a matching package override, Fleet tries the package's
available `test`, `typecheck` and `lint` scripts and reports
partial coverage. A root check covers root files such as lockfiles. A new package absent from the
pin still makes verification partial. Failures block publication. A partial result survives PR handoff
and prevents automatic closure.

The shared machine budget defaults to `max(1, cores - 2)`. Each machine in `USER/CONFIG/fleet.json`
can set `checkBudget` and a per-shard `checkWorkers` cap. In `fleet-repos.json`, per-origin
`checkWorkers` overrides that cap and per-origin `checkBudget` can lower the run's share of the
machine budget. The coordinator sends both limits to the box. Within a Linux unit the run
also fits the verified CPU quota and memory limit. Fleet allows one worker per whole core
and per 2 GiB of memory (the placement ratio), taking the smaller count with a minimum of one.
The machine's shared slot pool stays available to other runs.

Consecutive test scripts with direct runners and a common prefix followed by a number or single
letter (such as `test:unit:1` and `test:unit:2`) run in parallel up to the run budget. Each gets
the budget divided by the number of simultaneous shards, rounded down to at least one worker
and limited by any configured cap. Plain `test` and distinct suites such as `test:unit` and
`test:e2e` run separately. Single-process tools such as ESLint and tsc use one slot. Nested
or unrecognized scripts and hooks reserve the run's full budget. A waiting reservation blocks
new arrivals until it fits. Each run has a separate
30-minute allowance for waiting on slots across all checks.

### Test data folders

A repo whose tests need files that are not in git declares them per origin URL, next to `checks`:

```json
{
  "testData": {
    "https://github.com/example/shop": [
      {"name":"catalog","source":"~/fleet-data/shop-catalog","env":"SHOP_DATA_DIR","when":["apps/store"]}
    ]
  }
}
```

- `name`: unique per repo; letters, digits, `.`, `_` and `-`.
- `source`: a folder already on each box, absolute or `~/`, with no hidden segment, space or
  quote. Fleet only reads it and never creates or syncs it.
- `env`: the variable set to the run's copy. Not `PATH`, `HOME`, `TMPDIR` and the like, or `FLEET_*`.
- `when`: package folders, or folders above them, whose tests need the data.

A run whose package is under `when` gets its own writable copy, made just before it and removed
after it: each full check, each of the gate's changed-test runs (before and after are separate),
`fleet prime`, and each test-proof command at verification (the reversed run too). A root check
gets the data when a `when` package or one of its dependencies changed. A run that matches no
entry is the same as without `testData`.

No sandbox mounts or reads the source, only a copy. A verification worker runs the tests itself,
so the box's supervisor copies each data set into the run folder before the worker starts. The
worker's sandbox holds that copy read-only, and each proof command makes its own writable copy
from it. A builder's own agent sandbox gets neither; its post-run checks get the data.

Briefs, recorded commands, errors, questions and issue comments name a data set by `name`, never
by `source`. A missing source is an environment problem, never a test result: a full check
reports `error` and the gate reports a missing prerequisite, both as `test data <name>`, and a
test proof fails with `Test data <name> is missing on <host>`. `fleet check` lists a missing
folder as a manual piece, which does not block the box.

A box known to lack a data set, from `fleet check` or from a run since, is passed over for that
repo's runs while another box that could take them is not known to. A build whose checks or gate
met the gap takes no strike, keeps its code and runs again elsewhere. When no box may hold the
data, the issue is asked of a person once, naming the data set; copy the folder to a box and run
`fleet check` before answering.

The copy counts against the run's disk and time, so keep the folder small. A killed run can leave
its copy in the run folder or the sandbox's temporary folder.

### Test proof on a Linux box

The live loop pins the fetched `origin/main` commit and runs one read-only `Worker.ts --host auto --worktree --mode ask`
checkout per package, in the order each package first appears in the plan. Each run gets that package's
`--cwd` for dependency selection. Each test still runs from the directory selected by its runner configuration.
The unit keeps its slot while the ledger records each passing run and reserves the next one. Polling revisits
older units blocked for spanning packages and applies the current triage checks.

Box setup creates a second detached worktree at the same pin. It reverse-applies the merge's non-test paths
against the first parent and marks success only after a clean application. The worker runs the same exact files
on main and in that worktree, including the local Playwright stack when the configured wrapper exists. The rule is
over the whole proof: every cited file must pass on main, and with the fix removed at least one test across those
files must fail on a plain assertion. Test helpers, mocks, setup, fixtures and runner configuration stay at main.

A custom assertion message still counts, and so does a test that fails an assertion and then throws in its teardown.
A retried Playwright test counts when every attempt fails an assertion. A flaky one is refused. A thrown error or a
timeout beside an assertion does not void the run. A cited file that still passes with the fix removed, or only throws
or times out, does not void it either when another file fails an assertion. Each file still has to run cleanly with
the fix removed: it covers as many tests as on main, any case it names as failed passed there, and it has no skipped
test, module load error, file-level failure, hook failure outside a test or uncaught error outside a test. A run with
no assertion failure anywhere, no tests run or any failure on main gives no proof.
Vitest's JSON report omits uncaught errors and suite hooks, so the reversed command adds `--reporter=dot` and reads
its banners. Jest reports a failing `beforeAll`, and Playwright a failing `afterAll`, as errors of a test, so Fleet
cannot tell either from that test's own error.

Known limits:

- A missing module imported inside `beforeAll`, beside another group's assertion, can pass as proof.
- A Bun test that throws an error laid out exactly like a matcher (a blank line, then `Received: ` and a value, then a
  newline) counts as an assertion, because Bun prints both the same way.
- Node, Jest and Vitest digests carry counts, not names. A file that builds its test list from the code under test can
  swap one case for another at the same count, and the swapped case's failure counts as proof.

The comment cites the test location, merge and main commits, sabotage result and possible mock
locations from the tracked test, and says which files passed or failed without an assertion with the fix removed.
Check indirect test doubles during review.

When the fix no longer comes out of main cleanly, the second worktree is the fix's merge commit with main's test
assets over it: every test, helper, mock, fixture and runner configuration file that differs is added, replaced or
deleted to match main. The installed dependencies are main's too. Source files, and data files whose paths don't mark
them as test files, stay as they were at the merge. The box runs the same tests there first, in the worker's sandbox
with a home, temp folder and Vite caches of their own, and with the fix still in. They must pass, or the run stops before the worker starts and the unit stays blocked with that
reason. Then the fix comes out and the reversed run is judged as above.

Staging reads the marker back and notes the merge comparison in the run's log on the coordinator before the worker
starts. The collector then needs exactly one passing first run per file, from before the worker started, with the same
counts as on main and the same case names when both runs print them (Bun and Playwright). The reversed run must count
as many tests, and any case it names as failed must be one that passed in both. Without that note, any such
run blocks the unit. The comment says the comparison was made at the merge commit and gives both results. Any other git
failure still fails setup. A test that needs behaviour added after the merge fails that first run, so its issue needs a
check by hand.

These runs never stack, repair a patch, push or open a PR. The collector matches each selected file to a Bash
invocation and result in its package's event log. A missing or mismatched run, failed, missing, empty or skipped
check, non-empty patch, changed HEAD or dirty worktree stops verification and blocks the unit. The close ask
includes each package's run ID, commit, commands, exits and test counts.

### Proof lanes and the walk command

`proof.lanes` says where each requirement's proof runs. `proof.hostedWalk` runs hosted walks without a
supervising session, and `proof.unavailable` says what happens when a walk cannot run:

```json
"lanes": {"fail-before": "auto", "local-app": "mini", "hosted-walk": "principal-machine"},
"hostedWalk": {"command": ["/abs/path/walk", "--profile", "test"], "tool": "browser", "signIn": "principal-session", "timeoutMs": 600000, "minIdleSec": 900},
"unavailable": "park"
```

- `fail-before` and `local-app` take `auto` or a roster machine name, which Worker receives as `--host`. Unset, they use `auto`.
- `hosted-walk` takes only `principal-machine`, the machine running `fleet orchestrate`. Unset, hosted walks hold for manual close.
- `hostedWalk.command` is an argv array with an absolute program path. Fleet runs it with no shell. Unset, the
  supervised claim below applies.
- `tool` is the label used in rows, the queue and the proof comment. The default is `browser`.
- `signIn` is `none` (the default) or `principal-session`. `principal-session` requires `lanes["hosted-walk"]`
  set to `principal-machine`. Fleet never handles credentials and never launches a browser itself.
- `timeoutMs` defaults to 600000 and cannot exceed the 30-minute slot. Fleet stops the command after at most 25 minutes,
  five minutes inside the slot. With `minIdleSec`, no walk starts until
  keyboard and mouse input on this machine has been idle that long. Where idle time cannot be read, the walk holds.
- `unavailable` is `manual` (the default), which leaves closure to the principal, or `park`, which asks the
  principal once on the issue. Each pass reads the reply to an open walk question, whether or not a walk runs. A reply
  retries the walk once, and a further outage leaves closure manual. It covers runtime outages only. The ledger marks
  the question as a walk question, so renaming `tool` while it is open does not strand it.

At the end of each live pass, after dispatch, Fleet runs at most one deployed walk this way. It claims the shared
`chrome` slot and writes one JSON line to the command's stdin:
`{version: 1, key, issueUrl, prUrl, merge, pin, checks, doneCheck, readOnly, walkWrites, signIn, instructions}`.
`pin` is the commit the deployed app must contain: the merge, or the last main commit that changed the fix's paths. The
supervised queue and claim show the same `pin`.
A deployment walk adds `confirmDeploy: true` (see the deploy holds above).
The command answers with an exit code:

- `0`: print one JSON line on stdout, the walk record described below. Fleet judges it as it judges `walk-record`.
- `75`: the tool is busy. Fleet frees the slot and the walk stays queued. Nothing is counted.
- `3`: sign-in needed. `4`: the tool is unavailable. Fleet frees the slot and follows `unavailable`.
- Any other exit, a timeout or unreadable stdout counts as a failure, even when the slot lapsed while the command ran.
  The third failure for a deployment follows `unavailable`.

A claim never leaves a walk stuck in the queue. Before it takes the slot, the claim checks the walk against GitHub's
main and the recorded deployment:

- If main changed the fix's production paths after the proof's pin, Fleet pins the proof to the last commit on main
  that changed them and proves it again. A later commit that touches none of them never holds the proof, since it may build
  nothing for the app. A walk unit goes back to waiting for its deployment check, then gets a fresh walk. Only a deployment
  check on that commit, or on a later first-parent commit, counts. The merge's own deployment no longer does,
  and the close checks this again. A test-proof unit is triaged again, and its fail-before check runs at current main.
- If the merge is no longer an ancestor of main, or main restored the fix's production paths to the commit before the
  merge, the unit is blocked with that reason. Triage and re-triage check the same at the main commit they pin, so a
  fix reverted before triage is blocked too. When the clone cannot compare the commits, Fleet compares them on GitHub
  and holds the unit if GitHub cannot tell either. It never pins on an error.
- Any other claim failure holds the unit with `Walk held:` and the reason. The next poll triages it again.

A unit that leaves the queue this way does not count as the pass's walk. The pass moves on to the next queued walk
until one command starts. Only machine-wide waits stop the scan: a held slot or too little idle time.

Migration: replace `"hostedLane": "<name>"` with `"lanes": {"hosted-walk": "principal-machine"}`. Fleet refuses a
config that still sets `hostedLane`. Stored plans that carry it replay with all their events, including a pending close
ask. Such a unit is held and cannot close. The next poll triages it again, unless it was escalated for the owner.
That unit waits for the owner's `retry`.

### Supervised hosted walk

Use `fleet orchestrate walks` to list deployed jobs. When the browser is available, the principal machine
runs `fleet orchestrate walk-claim owner/name#N`. Keep the returned slot ID. A claim that fails moves the unit as
described above, and its error says where the unit went. The shared `chrome` slot lasts
30 minutes. Use the listed `tool` in the test profile with approved test data. Read the claim's
`instructions` before acting. Walks are read-only unless the repo explicitly sets `proof.walkWrites`.
For example, `{"stagingHosts":["stage.google.com"],"forbidden":["billing.google.com","/sync"]}`
allows HTTPS writes only to the listed staging host. Forbidden hosts include their subdomains.
Forbidden path prefixes apply on all hosts. An optional `appWrites` list names exact HTTPS addresses, without a query string,
that the app posts to by itself, such as `https://login.example.org/api/session` for a session renewal. An address ending in a slash,
such as `https://www.google.com/cdn-cgi/` for a CDN's own scripts, covers every address under it. Nothing else on that
host is allowed, and a forbidden entry still wins. Check the destination before each action and stop
if uncertain. **Fleet cannot block requests in flight.** It relies on the supervisor to report
all non-GET writes. A forbidden or unverifiable write causes Fleet to refuse the record, remove
the issue from the walk queue and flag it for owner review under Escalated in the digest.

Confirm the behavior and inspect non-GET traffic. For schema and index changes, include the staging
database read in the observations. Submit `fleet orchestrate walk-record owner/name#N "$slot" "$json"`.
Include the HTTPS staging `url`, numeric HTTP `status`, `rendered` observation, `cfRay` or `screenshot`
path, numeric `nonGetWrites` and boolean `passed`. Supply one absolute URL in `writeUrls` per write.
A deployment walk also supplies `deployed` with the production `host` and the pinned `commit` (see the deploy holds above).
Only a passing 2xx response with permitted writes qualifies. Keep sensitive data out of the record.
Observations stay in the local ledger. The issue comment and close ask include the tool, HTTP status,
slot ID and write count. A `passed: false` record blocks the issue for review. Recording releases
the slot. To abandon a walk, use `fleet orchestrate walk-release owner/name#N "$slot"`. The unit stays queued.

### A walk that cannot show the fix

Some fixes cannot be shown by a read-only walk. They may be backend-only, or need a write, a race or data the app
lacks. Release the walk with `fleet orchestrate walk-release owner/name#N "$slot" --not-visible "<reason>"`.
Fleet frees the slot and records the reason for the linked PR.

The rule is that a committed test that fails before the fix and passes after counts as proof. A class
the repo's hosted rules name is an exception unless `proof.notVisible` says otherwise, as below. Each plan records why its class was chosen in `classFrom`. The values
are `rule`, `label`, `owner`, `tests`, `ui` or `default`. On the next pass:

- A walk chosen only by UI wording or UI paths (`ui`: the built-in UI vocabulary and paths, `uiPaths` or
  `uiIssue`) falls back if the merged PR commits a test file. It is triaged again under the repo's fail-before
  class. That is `defaultClass` if it is a fail-before class, otherwise the first fail-before class. The
  committed tests run the usual fail-before check. The close ask and proof comment quote the walker's reason.
  Later triages of the same PR keep the fallback.
- A walk a configured hosted rule (`paths`, `issue` or `signals`) or the repo default chose is not downgraded unless
  the repo sets `proof.notVisible` to `"test"`. It then falls back the same way, on a test the merged PR committed. The default, `"walk"`, keeps it
  waiting. Mark a rule `"walkOnly": true` where a test cannot stand in, such as sign-in or firewall settings. A match
  on any such rule keeps the walk. What counts as proof is the principal's choice for each repo, so set both in
  `fleet-repos.json`, never in Fleet's code. After a proof setting changes, a finished unit is planned again under the
  new settings before it can close.
- Some walks are never downgraded, even where a hosted rule also matches. These are walks a hosted-class label or the principal's proof choice asked for. A PR that
  commits no test, a repo with no fail-before class and a deployment-confirmation walk cannot fall back either.
  Such a unit stays queued, and the walk command does not run it again. The digest lists it once under "Needs a
  walk with write access or seeded data" with the walker's latest reason. A supervised walk with write access or
  seeded data can still record it with `walk-record`.

The principal can rule that such a walk closes on its merged PR's test instead, with
`fleet orchestrate accept-test owner/name#N --by "<the principal's words>"` (or `all-not-visible`). It accepts only a
`walk-queued` unit with a not-visible release for its linked PR and refuses any other with the reason. The words must
appear verbatim in the principal's own comment or prompt, and are kept with the unit. The digest stops listing it,
and the next pass runs the usual fail-before proof, whatever chose the walk. A pass closes it the normal way, quoting
the ruling. A PR with no test, or a failing proof, blocks it with that reason. The ruling alone never closes it.
A walk that confirms a deployment is refused unless `--deploy-accepted` is given, which takes the deployment on the same
words: it closes only on a passing proof with the merge still on main and its production paths not reverted, and the
close comment says the deployment was accepted, not confirmed.

A plan recorded before `classFrom` existed is triaged again to learn it. It falls back only if it qualifies.

### Closing policy

A passing unit becomes `verified`. The proof comment follows `comment`. Closing follows `close`, which defaults
to `ask` even if no policy file exists. Find the proof and decision ID with `fleet orchestrate questions`.
Report the close ask, proof and ID to the principal. Never decide it yourself. The principal runs
`fleet policy decide <id> yes` or `fleet policy decide <id> no` in their own terminal outside the agent session.
A comment cannot approve the close. With `close` set to `off`, the issue stays open. With `auto` or an explicit
approval, Fleet checks the recorded pass against GitHub's main commit before closing. Test proof expires when main moves.
A walk survives unrelated commits if the merge remains an ancestor and the production paths
remain untouched since the proof's pin, including changes later reverted. A walk whose paths changed is pinned again
and walked again at current main, as for a claim. A unit that is blocked, held or triaged again loses its pending
close ask, so a later proof needs a new one. Tests, documentation, dependency manifests,
lockfiles and shared tooling config are excluded when production paths exist. If the supervisor's
clone lacks the commits, Fleet checks GitHub history and holds on incomplete evidence.

## The live loop

`fleet orchestrate run --repo owner/name [--once] [--max-units N]` runs one pass every `pollIntervalSec` (`--once`: one
pass, then exit; exit 1 when a unit's step failed). It will not start until `USER/CONFIG/fleet-principal.json` names the
principal's `githubLogin`. Each pass recomputes how many builds and second looks can run together.
For each eligible automatic worktree host, Fleet adds the repo's running units on that host to the number of
additional reservations of the configured size that fit. Each projected start must pass the same five-minute load and memory
checks as placement. Pending leases count at their reserved sizes, including package-specific sizes. Machine
burst caps do not set the reservation. The pass reports each host's readings, free memory after pending leases,
room and any refusal. `--max-units N` can lower the computed ceiling. A lower ceiling leaves running work alone.

Each pass polls as above, then moves every unit of
the repo one step and prints what it did, and writes the day's digest once `digestAt` has passed:

- `triaged`: placed (Dispatch, below). Its checkout is a detached worktree of its base beside the standing clone
  (`<clone>.fleet-units/<run>`), and the build is `Worker.ts <lane> --host auto --worktree` with the brief on stdin.
- `dispatched`: the run's own files (`MEMORY/WORK/<run>`) say how it is. A live run's lease is renewed, and so is that
  of a run still staging: one with neither a result nor a pid file is not taken for gone until `STAGING_DEADLINE_MS`
  after its launch, which is recorded before the spawn. A run that is gone, or whose lease ran out, is abandoned: the
  unit is triaged again and placed afresh from the issue. A build with failed or unknown checks stays unpublished.
  A failed check whose output names every failing Vitest or Jest file is first rerun on the box on just those files, in a
  clean checkout of the build's base (once per check per build, at most ten minutes). Files that fail there too pass the
  check as partial and are listed in the PR body under "Failing on main as well", unless the change touches them, a
  module they import, or a dependency manifest. The run record and the ledger keep each failed check's output tail,
  and the failure, its escalation and the digest name the failing test files.
  Passing fallback checks are marked partial and require manual closure. Its patch is committed on its base in
  its checkout; a commit touching an `offLimits` path parks the unit on a refused push until the principal's yes. A
  commit more than one merge behind the repo's default branch is rebuilt on its tip first (see [A fresh base](#a-fresh-base)).
  Then the quality gates run on it (`fleet quality --checkout`), and `fleet policy` pushes it and opens the PR, unless GitHub
  already holds a PR for that branch and head, which is recorded instead. Every push is read back from GitHub
  (see [Verified pushes](#verified-pushes)). Open high-severity findings keep the
  checkout for repair. The next run builds on the reviewed commit and gets the findings in its brief. Two failed
  builds since the latest triage, owner override or retry trigger [an escalation](#fleet-escalations). The ledger and retry brief limit each failure
  reason to 4,096 UTF-8 bytes. Full test output stays beside the run report in `<agent>-quality.log`. A
  push or PR waiting on a policy ask, a park or an open PR keeps the built commit and is tried again each pass.
- a run whose final message is `{"verdict":"needs-judgment","question":…}` checks for an answer before asking
  the principal (see [Questions and refusals](#questions-and-refusals)). Once answered, the unit is triaged
  again and its next brief carries the question and the answer.
- `pr-open` follows the review and CI loop below.

Each run's folder on a box (`~/fleet/worker/<run>`) is removed when its run ends, whether it succeeded, failed or timed
out, once the coordinator has collected it. When the coordinator dies, a run held by its SSH connection is removed by
the box's supervisor once that connection drops, and a Linux unit keeps its folder for `fleet reattach`. Every new run staged
on a box first removes each folder there with no live supervisor, no active unit, and nothing at its top level touched
for longer than the longest a run may take (six hours). A folder whose unit state cannot be read is kept. Reattach an
interrupted Linux run within that time, or its folder and any work in it are gone.

Relaunching the same worker on a live slug refuses before it reads the brief or touches the run's files. Refusal is per
agent on a slug: two different agents can run on the same slug in parallel because each owns its own lock, artifacts and
events file. The run lock records the holder's pid, host and start time, so `Worker.ts status <slug>` reports `running`,
`finished`, `dead` or `none` from the lock, run record and result without consulting `ps`. A second launch on the same
live agent and slug exits 3 and names the running pid, host and start time where known; the run's files under
`MEMORY/WORK/<slug>` stay unchanged. After a remote worker is placed, the lock's host is updated to the placed machine,
keeping its pid and start time, so status and refusal name the machine running the worker even before any checkpoint
exists. Metadata can be missing or approximate: a detached worker, such as a Linux unit that outlives its coordinator,
is reported running from its record or box unit state with `pid: null`, because it has no local coordinator PID; a
held lock with missing fields reports those fields as `null` and the refusal says unknown; and a worker with no lock,
no checkpoint and no result has no known pid, host or start time. A legacy bare-PID local lock reports the local host
and an approximate start from the lock file's last-write time, marked `approximate: true` and labelled approximate in
the refusal, unless a checkpoint supplies exact values. A shell redirect on the launch command (`> result.txt`) is
opened before `Worker.ts` starts, so it can still truncate that command's own output file before the refusal.

### From open PR to merge

Fleet reads the PR through `gh`, including unresolved threads, submitted reviews and the current head's check
runs and commit statuses. When a workflow ran more than once on the head for the same event, only its latest run
counts, as on GitHub. Fleet waits for pending required checks and reports their names. While review rounds
remain, any new unresolved thread triggers a repair, even when the reviewer supplied no severity tag.
Fleet batches all new unresolved threads and failed required checks into one repair in the PR checkout.
A PR GitHub reports as `DIRTY` or `CONFLICTING` gets a repair that merges `origin/<base>` into its branch, never a rebase or force-push, with each conflicting file as a finding the worker resolves; only a merge that passes Fleet's checks and quality is pushed on top of the head, a failed one escalates like any repair, and a PR that is only `BEHIND` gets no branch update.
Fleet's checks always run on the resolved merge, even when the worker changed nothing, and judge the PR's whole change against the clean base branch commit that was merged in: they read the check recipes from that commit, never from the conflicted merge, and a test failing on the resolved merge and passing on that commit fails the repair.
A resolution that leaves any line of conflict markers (`<<<<<<<`, `|||||||`, a bare `=======` or `>>>>>>>`, of any marker size) in a file it changed is not pushed.
If no builder or slot is free, the PR waits. The brief includes the owner's rulings, the supervising session's notes under their own label,
the first comment and location of each thread, and up to 40 lines and 4,000 characters from each failed
job. If job logs are unavailable, Fleet uses the check summary or status description when available. A required check can
be a summary job that only says another job failed, so the brief adds the logs of up to three other failed jobs in the same run.

In every round the worker applies the principal's rulings and judges each finding, including untagged ones.
Fix HIGH and CRITICAL findings (Codex P0/P1) and never defer them. Fix a MEDIUM if the change is small and safe,
otherwise file a follow-up issue. For each LOW, fix it or explain why it is a nit. Add a regression test for each fix
and rebut incorrect findings with evidence. Use `rebutted` for nits and `deferred` for deferrals. Even if two reviewers
found the same bug, each thread needs its own reply. The worker writes `thread-answers.json` in the checkout
root as an array of objects with `threadId`, `action` (`fixed`, `rebutted` or `deferred`), `reply`, and optionally `react`
(`up` or `down`). Fleet keeps this file with the run, outside the commit and the code patch judged by quality.

After Fleet checks and quality pass, act requests a policy-gated `push` to the existing PR branch, and reads the branch
back as it does after every push (see [Verified pushes](#verified-pushes)). The commit must extend the head reserved for
this repair. A rebuttal-only run can keep the published commit. Act then requests `answer-review` for each valid
reply, posts it and resolves the thread. Only a matching Codex reviewer gets a requested reaction. A missing or invalid reply stays open and appears on the next pass. To answer it
manually, use `fleet policy answer-review <pr-url> <thread-id> "<reply>" [--react up|down] --unit owner/name#N`.

The ledger reserves thread IDs and failed check names by PR and head before launch. Repair failures leave the PR
open and consume no build or transport strikes. A repeated pass cannot place the same repair again. An unanswered
thread also stays listed on the commit that repair published. It holds the PR, and the hold escalates after
`stalledPasses` passes on that head. New findings can start another repair.
A required check that fails again on the head its repair published escalates immediately, once per head.
Fleet recognizes the check by name even when Actions assigns a different job ID. It also compares
a digest of the first recognizable assertion, compiler error or failed test in the log tail across
jobs. This catches a repeated diagnostic under a different job name. A repeat blocks another
repair even when a different check also failed.
A repair that needs a fresh checkout of the PR head can fail before launch: the fetch fails, the fetched head is
not the PR head, or the head has no merge base with the target branch. Fleet holds the PR with
`PR checkout failed:` and the reason, counts those holds together on that head, and escalates once after
`stalledPasses` passes. A new head starts the count again.

#### Red checks that are not the PR's fault

Before repairing a failed required check, Fleet asks GitHub whether the PR caused it. The check is not the
PR's fault when its Actions job never got a runner, GitHub reports a runner disconnect, or the same
check or commit status also failed on the base branch's tip. Fleet checks again before committing
and pushing the repair. If the PR check is no longer failing or Fleet finds a base failure
or runner outage, Fleet stops the repair.

For base failures and runner outages, Fleet reruns failed jobs once per head through the Actions API, under the
`rerun` policy action. Like every action, an unconfigured `rerun` is `off`. Set `"rerun": "auto"` or
`"rerun": "ask"` in the repo's Fleet policy to allow it. Fleet records the rerun in the ledger before sending
it, so a lost response cannot rerun the head twice. The rerun covers every failed job in the run, so Fleet
first groups the head's failures by workflow run. It never reruns a run that also holds a check that failed
again after a repair. A second failure after a rerun escalates immediately, even under a new run ID for the same check.
If reruns are off or the check has no Actions run, Fleet holds the PR with the check name and the evidence, such as
`also fails on main at <sha12> (<run url>)` or `never got a runner (<job url>)`, and escalates once
after `stalledPasses` passes.

**Known limit with reruns enabled.** When an infrastructure or base failure shares a workflow run
with a failure caused by the PR, rerunning failed jobs restarts both checks. Fleet can start a
repair in the same pass. If the PR's check is pending when Fleet checks again, Fleet stops the
repair. A later failure in that run can then escalate as a repeat before any repair reaches the PR.
This limit applies only when the `rerun` policy permits a rerun.

Each repo entry in `fleet-repos.json` under `orchestrate.repos` accepts these optional settings.

- `minReviews` is a nonnegative integer, default 2. By default, approvals, change requests and submitted
  comment reviews on the current head count once per distinct reviewer other than the PR author.
  Before Fleet queues a changed head again, at least one eligible review must cover the new head.
  Earlier reviews from other identities still count toward the minimum. Fleet's pre-PR quality review does not count.
- `codexLoginPattern` is a case-insensitive regular expression for the first comment author's GitHub login.
  It defaults to the Codex connector login with or without the bot suffix. Anchor custom patterns with
  `^` and `$` to match the whole login.
- `mergeGate` selects eligible reviews, comment verdicts and blocking threads for this repo. Each field
  is optional. This example requires two reviewers, allows two review rounds and limits the merge queue
  to eight entries.

```json
{
  "minReviews": 2,
  "mergeGate": {
    "reviewers": ["chatgpt-codex-connector", "copilot-pull-request-reviewer[bot]", "quality-bot"],
    "exactHead": true,
    "verdicts": [{ "pattern": "^Quality review: PASS\\b", "name": "quality-bot" }],
    "commentReviews": [{ "author": "github-actions[bot]", "head": "^<!-- app-review -->\\s*### Review of `([0-9a-f]{7,40})`",
      "pass": "^\\W*(?:(?:verdict|review)\\W+)?(?:i\\s+)?approved?\\b|^The review ran out of turns" }],
    "blockingSeverity": ["P[01]", "HIGH", "CRITICAL"],
    "stickyBots": ["quality-bot", "scanner[bot]"],
    "ignoreBots": ["dependabot[bot]"],
    "verifyChangedTests": true,
    "stalledPasses": 3,
    "maxRounds": 2,
    "requestReview": {
      "comment": "@codex review",
      "reviewers": ["copilot-pull-request-reviewer[bot]"]
    },
    "deltaReview": {
      "lane": "sol",
      "name": "Release",
      "fallbacks": [{ "lane": "sonnet" }, { "model": "high" }]
    },
    "queueDepth": 8,
    "queueReruns": 1,
    "queueEntriesPerDay": 6
  }
}
```

`reviewers` limits submitted reviews to the listed GitHub logins. An empty list allows only verdicts.
`exactHead` defaults to `true`. On initial entry a submitted review needs a full commit ID matching
the PR head. Set `"exactHead": false` to count reviews on earlier commits too. Configuring
`deltaReview` still requires current coverage.
On queue reentry one fresh review is required and earlier reviews can cover the rest. The row shows the current
head, the count against `minReviews`, each counted name and reviewed commit, and any shortfall with the
configured names that haven't counted. The threshold determines how many of those names are needed.

`verdicts` matches case-insensitive regular expressions against top-level PR issue comments. Anyone,
including the PR author, can post a verdict. Choose patterns specific to the verdict format. Each matching
comment must name the current SHA as a complete token, either in full or as a prefix of at least 12 hex
digits, even when `exactHead` is off. A comment containing the word `BLOCK` or the phrase `REQUEST CHANGES`
doesn't count. The configured `name` counts independently of the login list. Names and logins share one
case-insensitive identity, so the example's quality bot can contribute at most one review.

While rounds remain, every unresolved thread holds merge, including a thread waiting for reply approval.
Only after the last round does `blockingSeverity` decide which threads may stay open at merge.
Without it, every unresolved thread still blocks merge. When set, a thread blocks merge if its first
comment matches a listed case-insensitive regular expression. The same list decides which findings
in review bodies and bot comments block, as described below. An empty list allows all threads to stay
open after the limit. Required CI checks and review counts still apply.

#### Changed tests and green CI

`verifyChangedTests` defaults to `true`. When required CI is green, Fleet lists the PR's changed
files across pages and ignores deletions. It checks filenames matching `*.test.*`, `*.spec.*`,
`test_*.py`, `*_test.py` or `*_test.go`. Fleet combines job logs from all required Actions runs
and ignores checks with no Actions run when gathering evidence. Each changed test file needs
a path, unique filename or literal test name from the diff in those logs. A whole-file skip in
any required run blocks merge. A partial skip still shows that the file ran.
Missing evidence or unreadable logs leave the PR at
`CI green but changed tests not seen in logs`. Fleet retries on the next pass.

Set `verifyChangedTests` to `false` for a repo whose CI doesn't expose this evidence to `gh`.
PRs with no changed tests skip log reads. Required checks must still succeed.

#### Findings in review bodies and bot comments

On every pass Fleet reads findings from the body of each submitted review and from each
top-level PR comment by a bot account, meaning a GitHub account of type Bot. Inline threads
are handled above. `stickyBots` adds logins to read that are not Bot accounts, such as a
review service posting as a user. `ignoreBots` lists logins whose reviews and comments Fleet
never reads for findings. Login matching ignores case and the optional `[bot]` suffix. Text
that carries Fleet's attribution header is never read. No bot name is built in.

A finding is a line with a severity label at its start, for example `- **HIGH**: missing fallback`,
`[LOW] simplify this expression`, `**P1** — lost writes` or `P2: verbose output`, a Markdown table row
with severity in the first column, or an item under a severity heading such as `### High (2)`. Items of
one list may be separated by blank lines. Lines that continue an item, including its indented lines, belong
to that finding. Labels are CRITICAL, BLOCKER, HIGH, MEDIUM, LOW, INFO and P0 to P3. Fenced code, summary
count rows such as `| High | 0 |`, sections counted as zero and lines such as `HIGH: No findings` are not
findings. Fleet reads the body of every submitted review on the PR, however many there are.

Fleet names a finding by its PR and its full text, continuation lines and code spans included. An edited
comment is read again, so an edit can drop a finding or add a new one. The same text in another comment,
review or head is the same finding.

Each finding gets exactly one answer, recorded on the unit with the head it was given on:

- `fixed`: a repair within review rounds fixed it. Unanswered findings join ordinary review
  repairs and the worker answers each finding ID in `thread-answers.json`, as for threads.
- `rebutted`: the worker rebutted it. Fleet posts a PR comment through the `comment` policy
  with the attribution header, quoting the finding, giving the reason and ending with the
  marker `<!-- fleet-finding:<id> -->`.
- `filed`: Fleet opened a follow-up issue through `open-issue` that links the PR and head.
  This happens when the worker deferred the finding, or after `maxRounds` for a finding nobody
  answered. Fleet reuses the issue on later passes. While that PR is still open its code is not on main, so the
  follow-up issue is not triaged until the PR merges or closes.

A rebuttal or filing is first recorded as pending under the policy lock, just before the post.
Only a successful post confirms it, or, after a lost acknowledgement, finding the PR comment that
carries the marker or the issue's receipt. A rejected post leaves it pending and the next pass
posts again. Only confirmed answers count for merge and for the merge queue.

Fleet records each answer a repair gave before it places another repair, and it keeps a finding's
answer across later heads, so a CI repair cannot lose it. One pass files at most 5 follow-up issues
for a PR. A larger batch is held unposted and escalated at once, so it appears in the digest.

A confirmed finding is never answered again, except a filed finding that the current settings make
blocking: it holds merge again until it is fixed or rebutted. `blockingSeverity` decides which findings
block, matched against the severity label. Without it, CRITICAL, BLOCKER, HIGH, P0 and P1 block.
A blocking finding holds merge until it is fixed or rebutted. Fleet never files it: a deferral
or the round limit leaves the PR held, and the hold escalates after `stalledPasses` passes
unless the reviewer edits the finding away. While rounds remain, every unanswered finding holds
merge. Fleet never sends a review-thread reply to a review body or an issue comment.

#### Reviews posted as comments

`commentReviews` covers a review that arrives as a PR comment with a verdict in its text, such as a
workflow that posts a model's review and edits the same comment on each push. Each rule needs:

- `author`: the GitHub login that posts it. The same text from any other account is not read by the rule.
- `head`: a case-insensitive regular expression that identifies the comment. Its first group captures
  the reviewed commit, at least 7 hex digits.
- `pass`: a case-insensitive regular expression matched against the text after the `head` match, trimmed.
  Anything that does not match blocks, so list every wording that must not hold the PR, such as an
  approval or a notice that the review did not finish.

A review of the current head that misses `pass` is one finding with severity `OBJECTION`. It blocks
whatever `blockingSeverity` lists, goes into a repair brief like other findings, is never filed as a
follow-up and follows `maxRounds`. Its identity includes the reviewed commit, so a review of a new head
is a new finding, and a rebutted one stays answered while its text is unchanged. A review of an older
head neither blocks nor counts, and is not read for severity labels. A review that passes is still read
for them like any other bot comment, so an approval that lists a blocking severity holds the PR unless
`ignoreBots` names its author. `ignoreBots` never switches off a review that does not pass. Passing reviews do not count toward `minReviews`.

Fleet does not wait for a review that has not been posted yet. If the PR must not merge before it
arrives, make the job that posts it a required check. A workflow with a `paths` filter cannot be
required as is, because PRs it skips would wait for it forever.

#### Stalled PRs

`stalledPasses` is a positive integer and defaults to 3. Each repair or delta review that finishes
without moving the PR head counts once. Waiting for capacity, a worker, CI, review or a
conflict fix leaves that count unchanged. For some holds, including a `BLOCK` on queue reentry,
Fleet counts polls separately against the same limit. When either count reaches the limit and the head is still stuck, Fleet
reports one escalation with the reason and includes it in the digest. The PR stays open with
its files reserved. The counter and escalation survive restarts. Fleet keeps checking the
underlying hold and records its reason even while monitoring. As long as the hold stands,
Fleet places no more workers. A new head clears the stall. The same head can also resume
when the hold lifts, for example when required checks pass or the missing reviews arrive.
Fleet then evaluates any remaining work and the normal merge gates in the same pass.
If the advisor defers or fails, Fleet asks the principal about monitoring and keeps checking the
PR. When the stall clears, Fleet withdraws that question if it is still open. Other unanswered
questions continue to block the PR.
When another repair is needed, checkout or cross-repository push failures, conflicts with an already merged base, missing changed-test logs, blocking findings, unanswered threads, unpublished replies, oversized follow-up batches, queue removals and failed merge queue checks can still require a new head, a merge or an operator retry.

A PR can also wait on one hold for hours without spending passes: CI green but changed tests not seen
in logs, waiting for reviews, a delta review already placed. Each pass ends on a hold, the last row it
shows for the unit. Fleet keeps each open PR's current hold, head and first-seen time in
`pr-holds-<owner>-<name>.json` beside the ledger. Times, commit IDs and counters inside the hold do not make it a
new hold, so `1/3` reviews becoming `2/3` keeps the clock running. When the same hold has stood on the same head
for longer than `stalledHours` (set on the repo's entry in `orchestrate.repos`, a positive number, default 2), the
ledger records the unit stalled. The digest lists it under "Stalled" with the hold and its age, and Fleet writes one
medium `pr-stalled` Fleet event through Replay for that unit, hold and head, so Vigil picks it up. Being stalled
changes nothing else: every pass tends the PR as before. The unit leaves "Stalled" the moment its hold or head
changes or the PR merges or closes. The same hold coming back on the same head can stall again, but it is not posted
again.

#### Fresh reviews and round limits

By default a push can leave all eligible reviews on older commits.
If the PR still needs reviews, is not in the merge queue and has rounds left, `requestReview`
asks for a fresh round on that head, including after an updater rebase or a Fleet repair, whether
the head has no reviews yet or some. Reviewers that reviewed or gave a counted verdict at the head
are left out of the GitHub request, whether or not their review counts toward `mergeGate.reviewers`;
a review on an earlier head does not leave a reviewer out. Fleet asks once the head has gone
`requestReview.waitMinutes` (a nonnegative integer, default 30) without a new review or counted
verdict, counted from the latest of when Fleet first saw the head, the last review at it and the
last counted verdict comment at it. Omit `requestReview` to disable fresh requests.

Set either or both fields. Fleet posts `requestReview.comment` under the `comment` policy and
sends `requestReview.reviewers` to GitHub's `requested_reviewers` endpoint under the separate
`request-review` policy. That action defaults to `ask`. Set it to `auto` for unattended requests
or `off` to disable it. The outer `mergeGate.reviewers` list controls which reviews count.

Fleet reports `requested review round N at <head12>`. It records each action once per PR and
full head SHA, after approval and just before sending. Both actions share one round. A pending
approval can resume on a later pass without repeating the other action. A failed or unconfirmed
send keeps its reservation so a lost response cannot cause a duplicate request.

On queue reentry, Fleet gives reviewers another `requestReview.waitMinutes` to respond after
sending the request. If the two actions go out on different passes, the wait starts with the
later action. Only polls after that wait count toward `stalledPasses`, even on the last round.
A qualifying review can let the PR reenter the queue as soon as it arrives.

Omit `maxRounds` for unlimited review rounds. With a nonnegative
limit, fresh requests and repairs with review threads share one budget across pushes and restarts.
Failed attempts count. A CI-only repair consumes no review round.

For a deferral, the worker answers `deferred` and writes `follow-ups.json` alongside `thread-answers.json`.
Both files stay with the run and out of the commit. Each entry must refer to a thread assigned to the repair.
A `deferred` answer without its entry, a `fixed` answer with one, or a `rebutted` reply that announces a
deferral without one is not an answer, so the thread stays open.

```json
[
  {
    "threadId": "PRRT_cartTotals",
    "title": "Explain coupon rounding in checkout help",
    "body": "Add a worked example showing how checkout rounds a fractional coupon discount."
  }
]
```

After the last round, Fleet retries any worker response for the same PR head. For threads without
a response, Fleet requests a follow-up issue and explains in the thread reply that the review repair
rounds are exhausted, including the round count and issue link. Zero sends all findings straight to
follow-up. Required CI failures still get repairs.
The `open-issue` action defaults to `ask` independently of `comment`. The principal can set
`"open-issue": "auto"` or `"open-issue": "off"` in the repo's Fleet policy. Fleet attributes the issue,
saves its URL by repository and thread ID beside the policy asks, and links it through `answer-review`.
Fleet resolves the thread only after both permissions are granted. Once rounds are exhausted,
pending or disabled actions on a non-blocking thread leave it open without holding merge.

#### Delta coverage and queue room

`deltaReview` enables a read-only check when eligible reviewers met the threshold but their commits
have fallen behind the head. Fleet needs current coverage even when `exactHead` is omitted.
Once the review budget is exhausted, Fleet checks the delta even if the last push came from
outside Fleet. Without a configured fresh request, a Fleet repair that directly extended the
reviewed commit can also trigger this check early.
Fleet starts with `lane` on each new PR head. After a rate limit or timeout, the next pass that
places a review takes the next entry in `fallbacks`, in order. The ledger permits three attempts
per head, so the list can contain up to two entries. With an omitted or empty list, Fleet retries
the primary lane within the same limit. A reply that is not a complete verdict is retried the same
way. A verdict, permanent failure or exhausted list ends the sequence, and a sequence that ends
without a verdict escalates with its reason. Only an approval provides coverage.

An approval is the whole reply, one JSON object with nothing beside it that names every comparison
the brief listed as complete:
`{"verdict":"APPROVE","comparisons":[{"from":"<reviewed SHA>","to":"<head SHA>","complete":true}]}`.
A reply whose first line starts with `BLOCK` blocks, whatever follows it.

Each entry has exactly one field. A `lane` runs the same read-only Worker review at the full SHA.
Claude lanes use a Fleet worktree. Other lanes read the detached checkout locally. A `model` names
a run level for `TOOLS/Inference.ts`, as `judgeModel` does. The coordinator makes one inference call with the same
brief and the clone's Git diff from each previously reviewed commit to the current head.

Fleet skips any delta candidate that is a builder lane recorded for the PR. When a lane
reached by API key (Morph or SubQ) built the PR, Fleet also skips every lane of that vendor and any opaque `{ "model": ... }` gateway route,
because a gateway route's model identity cannot be established from its name. A skipped candidate consumes no
retry. When no independent candidate remains, the pass holds the head with a clear reason. Fleet
recomputes the same selection when it collects the review.

Under `comment` policy Fleet posts `<name> review at <full SHA> (via <route>)` followed by either
`**APPROVE**` or `**BLOCK**`. Without fallbacks the first line omits `(via <route>)`. Each attempt
records its route on the unit. An approval counts once under `name` and covers only the earlier commits
in the run's reservation. A block on the current head gets one repair briefed with its findings, counted as a review
round. A repair that stops without a result is tried once more. Past `maxRounds`, a PR gets one
block repair in all, and never more than three. If the block gives no reasons, the repair changes
nothing, or a later review blocks again past the limit, the block holds that head and escalates once after `stalledPasses` polls, straight to the
principal without asking the advisor. For a `lane`
review it names the run whose final answer holds the reasons. The ledger keeps a block as soon as the
review is collected, posted or not. A PR or merge repair gets its findings in the brief, and until a
later delta review approves, each new head needs a fresh delta review of its own, whatever other reviewers comment there. A draft PR
is held as a draft, because its skipped CI jobs prove nothing. The principal can still
merge the PR himself. Fleet reads these labels automatically. When
using an additional `verdicts` pattern for the same verdict, give it the same name to count it once.

`queueDepth` is a positive integer and defaults to 8. For a queued base, Fleet counts the repository's queued open PRs
across all pages under the merge lock. At the limit, the row says `waiting for queue room` and the next
pass checks again. Direct merges bypass the queue count.

`queueReruns` is a nonnegative integer, default 1: how many times Fleet queues one head again after GitHub
removed it for a check that is not the PR's fault. The count covers all of the head's checks.
An individual check gets at most one rerun even when the head has a larger allowance.
`queueEntriesPerDay` is a positive integer, default 6: how many times Fleet queues one PR in any 24 hours,
whatever the cause. Fleet records each entry in the ledger before it asks act to queue, so a lost reply
still counts. See [Merge queue holds](#merge-queue-holds).

Fleet asks act to merge only with no unresolved blocking threads, successful required CI on the current head and
enough reviews. Act rechecks the head before requesting permission. With `merge: ask` the loop waits for
`fleet policy decide <id> yes`. Before every merge, an approved one included, Fleet reads the
repository's active rulesets. An acting account that can bypass one (`current_user_can_bypass` other than
`"never"`), or rulesets it cannot read, only log a warning: a bypass-capable account is not a reason to stop.
Fleet never uses the bypass itself. It merges only when GitHub reports the PR `clean`, `unstable` or
`has_hooks`. GitHub reports `blocked` even to a bypass actor while the ruleset's own requirements are unmet,
so a `blocked` PR holds, and any other state waits. Fleet never passes `--admin` or `--auto`.
If the hold persists on the same head for `stalledPasses` polls, Fleet escalates it once. When the check passes, Fleet merges directly
or enqueues the pinned head with
`gh pr merge <n> --match-head-commit <sha>` and verifies the queue entry.

Fleet records the queued head. GitHub removes a PR from the queue on a push. If the PR is
already queued at a newer commit, Fleet records that commit and keeps the PR queued.
An unsettled blocking thread or finding, a merge conflict or a failed required check on
the current head triggers removal through the same `merge` policy. With `ask`, the separate subject
`dequeue #<number>@<sha>` needs its own approval. Fleet records the reason in the ledger
before sending the removal and verifies queue membership afterward. A resolved or rebutted
thread releases its hold on the same head, and so does a fixed finding or a published rebuttal. A conflict requires a new commit before re-entry.
Before Fleet queues a changed head again, it requires one fresh review at the new head even if the
usual minimum is zero. Earlier eligible reviews from distinct other reviewers count toward the
remaining minimum. A fresh review by a returning reviewer counts that identity once.
Fleet uses the configured `requestReview` or `deltaReview` path. When both are absent and a
fresh review is missing, Fleet places its own read-only delta review under the name `Fleet`.
It compares the new head with the previously queued head and earlier reviewed commits. It tries
`sol`, `sonnet` and `opus` under the same independence, retry and comment rules as a configured
delta review. Only an approval counts.

Before starting a reentry delta review, Fleet checks the repo's `comment` policy. If it is
`off`, Fleet skips the worker and escalates immediately. A `BLOCK` keeps that head out of the
queue and escalates once after `stalledPasses` polls. The same threshold applies when no
independent route is available, the review fails or publication is disabled during the run.
Fleet checks CI, threads, reviews and queue depth again before enqueueing. It requests removal
even if GitHub already marks the entry unmergeable.
Fleet keeps checking for new blockers while a queued PR has an advisory repair in progress.

An accepted merge request or a queue entry leaves the PR open in the ledger. If someone closes
the linked issue while the PR is open, Fleet holds the PR for the principal. It continues tending
a PR still in GitHub's queue and lets a running repair finish. Once both exceptions end, the hold
applies on the next poll. An earlier enqueue request alone grants no exception.
If the PR itself merges or closes, the next live pass stops its running repair on the original
box, frees the slot and reconciles the PR normally. This costs no failed attempt and asks no
question. A repair that already finished follows the usual collection path.
When GitHub reports `MERGED`, Fleet checks that the fetched base branch named by `baseRefName`
contains the merge commit. For a non-default base, such as a stacked PR's parent branch,
GitHub's `mergedAt` also confirms the merge even if the parent branch is gone. On the default
branch, missing or unreachable commits hold reconciliation until a later poll confirms them.

### Post-merge second look

Second looks are on by default.
To disable them for a repo, set `"secondLook": false` or `"secondLook": { "lanes": [] }`.
Both settings prevent new reservations and launches, including launches of previously queued jobs.
Fleet still collects a running worker. With the default settings Fleet tries `opus`, `sonnet`, `astra` and
`sol` in that order. Set `secondLook` on a repo in `orchestrate.repos` to restrict or reorder the lanes.

```json
{
  "secondLook": { "lanes": ["sonnet", "opus"] }
}
```

When Fleet reconciles a merged PR, it queues one review on the unit, including when
the issue stays open for verification. A batch uses its leader. Dry polling can record
the queue entry. Only the live loop launches a worker. Fleet takes the first configured
box worktree lane that is independent of every builder lane recorded for the PR. Supported
lanes are `opus`, `sonnet`, `astra` and `sol`. A lane reached by API key (Morph or SubQ)
never takes a second look. A lane never reviews a PR its own lane built or repaired, and a builder Fleet
cannot identify blocks every lane. A PR with no recorded builder, such as an adopted dependency
PR, takes the first configured lane. If none is independent, the pass reports a hold. A Codex reviewer is projected with its own runner; otherwise the default projection
is used.

Regular units get first use of capacity. A second look uses `--host auto --worktree --mode ask`
and a detached checkout at the PR's merge SHA. Fleet fetches the repository's default
branch and checks that it contains that commit. The reviewer checks the first-parent
diff. Where fail-before proof exists, it repeats the tests in a scratch checkout,
reverses only the non-test change, confirms the expected failure, restores the change
and checks that the tests pass again.

The unit keeps its reconciled state. Its `secondLookJob` tracks the PR, pinned SHA,
run and retry count across restarts. Busy boxes defer placement without spending
a retry. A failed run, timeout, changed checkout or invalid reply gets up to two retries
on later passes. The unit records `secondLook` with `at`, `lane` and a `verdict` of
`APPROVE`, `defects` or `unavailable` after three failures.

Each defect must identify a `file:line`, trigger and impact. Fleet requests one
follow-up issue per defect linking the merged PR and commit through the repo's
`open-issue` policy. The default is `ask`. The pass reports pending policy decisions.
Approvals and publication retries reuse the recorded findings and issue receipts
without launching the review again. With `open-issue` set to `off`, Fleet reports each unfiled
defect once, saves it in `secondLookJob.unfiled` and stops retrying publication across restarts.

### Merge queue removals

When a head Fleet queued is out of the queue, the PR is still open, and Fleet didn't remove it,
Fleet reads why before doing anything else. It takes the reason from the PR timeline's latest
`RemovedFromMergeQueueEvent`. If the event or its merge group has yet to appear, Fleet checks again
on the next poll and keeps that head out of the queue. If the reason remains unreadable or a
failed-checks removal has no Actions merge group run for `stalledPasses` polls on that head,
Fleet records the removal, leaves the head for the principal and escalates once.
It reads failing checks on the queue's
`gh-readonly-queue/<base>/pr-<number>-<sha>` commit. A cancelled or unfinished check counts only
when the job lacked or lost a runner, because the queue cancels the rest of a group once one check fails. Fleet records the reason and those checks as `removedFor` on the ledger's queue
entry. An ejected head's check failures never authorize a repair of a replacement head.

- A check the PR broke goes through the normal repair path in the PR checkout, with the queue run's
  job log in the brief. Only the repaired head is queued again, once its gate passes.
- A check that is not the PR's fault, by the same test as above, gets a fresh queue run of the same
  head under the `merge` policy, up to `queueReruns`. That run is the rerun. Fleet records the check on
  the queue entry before enqueueing. Once the reruns are spent, any later removal of that head holds it.
  Fleet never repairs it. See [Merge queue holds](#merge-queue-holds).
- A check red on the base gets the same queue rerun. If it fails again while the base is red,
  Fleet holds the queue and asks the principal about the broken base.
- A conflict removal starts the merge repair on the same pass, even while mergeability is unknown.
- A manual removal holds the head until a new commit arrives and escalates once after `stalledPasses` passes.

The same check failing again on the head its queue repair published escalates, without a second repair.
If someone puts the held head back in the queue, Fleet leaves it there.

#### Merge queue holds

Fleet keeps a PR out of the merge queue in three cases. Each hold shows on the pass row and in the digest
under `Held out of the merge queue`, with the queue entries behind it.

- The base is broken. A required check that GitHub removed the head for also fails on the base
  branch's latest run, and the check has no retry left. Fleet records `the base is broken: <check>` and doesn't queue the PR until
  the base branch's run of that check is green. Before queueing any other PR in the repo that requires
  that check, Fleet reads the base branch again. While it's still red, that PR is held the same way.
- The head's reruns are spent. The row says `waiting for a new head or the check to pass on <base>`.
  A new head lifts the hold. So does a fresh green run of the check on a later base commit.
- The PR reached `queueEntriesPerDay` entries in 24 hours. The hold lifts once fewer entries fall in
  the last 24 hours.

Each hold goes through the question path. A configured advisor can choose to wait for the hold to lift.
The principal gets one question if the advisor defers or fails, or if none is configured. A broken base
asks once for all the PRs it holds. When a hold lifts, an unanswered question is withdrawn and appears under
`Questions closed by Fleet`. When the base branch passes the check again, the head's reruns start over.

## Questions and refusals

### Optional commands for questions

Set either or both commands on an entry in `orchestrate.repos` in `USER/CONFIG/fleet-repos.json`.
Fleet runs each executable on the coordinator with the remaining array elements as literal arguments.
Shell expansion is disabled.

```json
{
  "repo": "org/project",
  "clone": "$HOME/src/project",
  "memorySearch": ["search-decisions", "--limit", "5"],
  "advisor": ["review-question", "--format", "text"]
}
```

Both commands read one newline-terminated JSON object from stdin. This is the memory search input.

```json
{"question":"Keep the old import format?","repo":"org/project","issueUrl":"https://github.com/org/project/issues/7"}
```

Fleet checks recorded principal answers and issue replies first. For a new question, `memorySearch`
replaces the local retriever. Write one match per line to stdout, in preference order.

```jsonl
{"quote":"Support old imports through the next release.","source":"release notes"}
{"quote":"Warn on legacy imports.","source":"issue 3"}
```

Fleet skips malformed lines and uses the first quote that `verifyRuling` finds in the principal's
own words. The returned `source` is descriptive only. If the command fails or no quote verifies,
Fleet continues without a memory answer. Omit `memorySearch` to keep the local retriever.

`advisor` is optional. Set `advisorTimeoutMs` on the same repo entry to give **each** advisor a
positive whole number of milliseconds (1 to 2147483647, default 40000). Memory search keeps its
own 10-second limit. Fleet includes the effective limit as `timeoutMs` only on advisor stdin.

```json
{"question":"Keep the old import format?","repo":"org/project","issueUrl":"https://github.com/org/project/issues/7","timeoutMs":40000}
```

Any command that reads the question JSON and prints a plain-text decision
can serve as an advisor. Only judgment questions reach it. For example, a command might print
`Keep the old format and warn on import.` Fleet quotes it on the issue as **Advisor's call** through
the normal comment policy, records it in the unit's `advice`, and carries it into the next brief as
`Advisor's call: …`, never as `Answer: …`, which is reserved for the principal's ruling and for
answers found in memory. Advice cannot grant approval or resolve a question already waiting for the principal.
Requests to merge a PR, push to a branch, deploy to production, publish a package, make a repository
public or grant permission stay with the principal. Questions about a merge conflict or wording for
a permission error can still go to the advisor.

#### Advisor failover

For failover, give `advisor` a list of commands in the order to try. This example uses your own
decision command first and Claude second. Replace `<LIFEOS>` with the absolute path to your LifeOS directory.
Fleet passes arguments literally, so `$HOME` and `~` will not expand in a command.

```json
{
  "advisorTimeoutMs": 120000,
  "advisor": [
    ["review-question", "--format", "text"],
    ["bun", "<LIFEOS>/FLEET/jobs/advisor-inference.ts", "--level", "high"]
  ]
}
```

Fleet sends the same JSON to each advisor in turn. A launch error, non-zero exit, timeout or
blank stdout advances to the next command. The first successful nonblank decision ends the chain.
Worker judgment questions without listed choices accept free-text advice. When Fleet lists
choices, the advisor must select one of them. An off-list answer goes to the principal.
In either case, `ask the principal` or `defer` on the first line counts as a deferral, ignoring
case and punctuation. Fleet asks the principal without recording an answer or consulting later
advisors. Third-party advisors should exit non-zero or print nothing if they cannot choose.
Each command runs at most once with a fresh timeout. Two advisors can take up to 80 seconds
by default or four minutes with the setting above. Fleet stops the command's process group at
the deadline and limits stdout and stderr to 256 KiB each.

If no advisor is configured, all advisors fall through, or Fleet cannot post the decision under the
comment policy, Fleet records the question locally, attempts the usual **Needs-user** comment,
and parks the unit for the principal. A command that fails (not found, non-zero exit, timeout)
adds one line to that pass's output naming the command, the issue and the reason, with the first
line the command wrote to stderr:

```
  command   advisor command failed for https://github.com/org/project/issues/7: review-question --format text: exit 1: config file unreadable
```

A command that exits 0 with blank output reports no match or no decision. Fleet logs no failure for it.

#### Fleet escalations

With `advisor` configured, Fleet checks prior rulings and verified memory before asking for a choice
on a failed build, exhausted builder lanes, a lost or repeatedly invalidated quality run, or a stalled
PR. Without the command, build and PR stalls retain their usual escalation reports.
If a GitHub read fails before a build escalation gets a decision or question, Fleet retries that
unit on the next poll. Other units continue in the same pass. Policy and owner decisions stay
outside this retry path.

For example, a removal-only test change without a waiver can exhaust its proof retries.

```text
2 builds failed; the last: The test-only build has no fail-before proof after 2 retries. Retry the test-only build with a valid "sabotage_patch" in the final JSON line. Supply a minimal git diff that applies to existing source and breaks the behavior under test. How should Fleet proceed?
a) retry the build with a sabotage proof
b) skip the issue
c) ask the principal for a fail-before waiver
```

An advisor can return the option letter or the exact option text on the first line. Fleet ignores
later lines when matching the choice. A retry resets the build budget and carries the decision
into the next brief. An advisor can choose one retry per unit until the principal answers.
Even if the next failure looks different, Fleet omits the retry option and sends an unlisted
retry request to the principal.
Skipping stops work on the unit and leaves the issue open. Fleet can monitor an open PR and resume
when its hold clears or its head changes. The digest lists these PRs under "PRs under monitoring".
The `stalledHours` clock, stall notice, queue holds and all required checks still apply.

Issue comments summarize the escalation by category and show the question reference and choices.
The full reason stays in the local ledger and, for questions sent to the principal, in
`questions.jsonl`. A quoted reply to the public summary works with the same reference.

Choosing to ask the principal, returning `defer`, or returning an unlisted choice sends the question
to the principal. Only the principal's verified words can grant a waiver through
`fleet orchestrate waive example/shop#7 fail-before "<the principal's words>"`.
For a waiver, record the principal's answer to the parked question, run the waiver command with
those words, then retry the unit. The waiver applies only to removal-only test changes.
Merge approvals, repository visibility, secrets, refused actions and owner-only closure decisions
stay with the principal.

#### Claude as the advisor

The adapter defaults to `--level medium`. Fleet's default `advisorTimeoutMs` of `40000` gives
Claude 32 seconds for a decision. To use Claude alone at the `high` level,
configure a single command as shown below. No other decision service is required.

```json
{
  "advisorTimeoutMs": 120000,
  "advisor": ["bun", "<LIFEOS>/FLEET/jobs/advisor-inference.ts", "--level", "high"]
}
```

The command calls LifeOS's `TOOLS/Inference.ts` with the Anthropic vendor. These suggested
budgets are based on Inference's default timeouts at each level.

| `--level` | Repo `advisorTimeoutMs` | Inference time per attempt |
| --- | ---: | ---: |
| `low` | 20000 | 16 s |
| `medium` (default) | 40000 | 32 s |
| `high` | 120000 | 96 s |
| `max` | 300000 | 120 s each for two attempts |

The adapter reserves 20% of the command budget (at least two seconds) for process startup,
model-slot waits and shutdown. At `max` it splits the rest evenly with a possible retry at a
lower level. The minimum is 2001 ms, or 2002 ms for `max`. A busy host can spend the entire
budget waiting for a slot.

The adapter strips joiners from inline choices. For example, `(a) Keep both, or (b) Remove both?`
offers `Keep both` and `Remove both`. Claude must return one listed option verbatim
on the first line and may add one line of explanation. The command returns a listed
`ask the principal` choice only if Claude selects it. With no options, an unlisted answer,
an inference error or a timeout, it prints nothing and exits non-zero so failover can continue.

#### Overruling an advisor's call

An advisor's call is not a ruling: it never fills the unit's `answers`. The principal overrules
it in their own words:

- Before the PR opens, comment on the issue. Every later brief carries the whole issue thread,
  and a brief with an `Advisor's call:` line tells the worker that a comment by the principal's
  GitHub login that disagrees with the call wins.
- Once the PR is open, leave a review comment on the PR. While review rounds remain, Fleet batches
  unresolved review threads into a repair round, where the worker applies the principal's words.

To stop the advisor from deciding a repo's questions, remove `advisor` from its entry.

### Answering a parked question

Fleet writes one line per unit and question in `questions.jsonl` and posts one **Needs-user**
comment under the repo's comment policy. Questions share one lock file per unit so other units
can continue while the advisor runs. Reply on the issue by quoting the
question or starting with `answer <ref>:`. The live loop checks for replies on later passes.
For a listed escalation, put the option letter alone on the first line of your answer or follow it
with punctuation, as in `a.`, `b, skip it` or `A) retry the build, thanks`. You can explain on later lines.
Fleet also accepts the full option text, ignoring case and trailing punctuation or whitespace.
If a reply matches no option, Fleet asks once for that reply and keeps the question open.
Send a new reply with the letter to answer it. A reply already on the issue serves as the verbatim record.

`fleet orchestrate questions` lists every unit waiting for the principal: questions a run asked (id: the question's
12-character ref) and actions a permission check, classifier or the principal refused (id: the first 12 characters
of the action's fingerprint). It also lists close asks by decision ID. Report those to the principal as described
above. For other questions and refusals, record the principal's exact words from the issue or a Claude Code
terminal session. For a refused action, the principal's comment on the associated PR also counts.

```
fleet orchestrate answer <id> "<the principal's words>"
```

When Fleet's own question lists options ("How should Fleet proceed? a) ...") and the principal answers in plain words, name the option those words mean:

```
fleet orchestrate answer <id> --option a "<the principal's words>"
```

The words are still checked as the principal's own, and must be whole sentences of theirs. Fleet posts them on the issue with the option they were taken as.
Use it only when the meaning is clear; otherwise ask again. When several units wait on the same question, give the id as
`owner/name#N:<id>`. It never applies to refused actions or off-limits releases.

Fleet checks the last 25,000 lines of each of the 20 newest session files modified in the past 48 hours.
Only the principal's own words count. Agent comments, tool output, reminders and pasted blocks cannot supply
an answer. Fleet quotes a terminal answer on the issue before resuming the unit. Approval of a refused action
must name the action, its repo and its target and say yes. Anything else leaves the unit parked.
A refused push blocks every checkout and worker targeting that branch in that repo, including a push
inside `open-pr`. Omitting the off-limits file list cannot bypass the refusal. A permit for restricted
changes still covers only the files and diff the principal approved.

### Releasing an off-limits hold for one unit

For a take, triage keeps unnamed `offLimits` matches in workflows, docs, notes and ignore files as context.
Protected code and dependency files still need a release. If no fix location remains, triage reports that and asks no release question. A code match
still counts even when another file calls the same function.

An issue that names a tracked `offLimits` file needs a release even if it also names an app file.
For example, a report about `.github/workflows/ci.yml` and `apps/shop/cart.ts` in `example/shop` asks about
the protected workflow without splitting the issue across apps. The workflow alone also needs a release.
Once released, every approved target joins the take's other files.

When triage blocks a take or a verification because its change touches `offLimits` paths, Fleet also parks a
question on that unit. The question lists every held file and the exact reply that releases them:

```
allow off-limits src/auth/session.ts, src/auth/token.ts for owner/name#N
```

When a newer triage records a different change, needs no release or no longer holds any of the listed files,
Fleet withdraws the question and records why in the ledger. The question stays open while the same change
is still blocked on at least one listed file. Withdrawal grants no permission and leaves earlier answers intact.

Record the principal's reply with `fleet orchestrate answer <id> "<their words>"`. The reply is verified like any
other answer, and more strictly: it must name this exact unit (`#2` is not `#20`), the principal's whole message must
not say no anywhere ("do not", "don't", "hold" and the like), and a release asked about inside a question does not
count. The question names the change it is about: the merged PR at its merge commit, or the files triage located for
a take. A release covers only the files that question listed, on that change. Another PR, another merge commit or a
different set of located files needs a new question and a new release. The next poll triages the unit again. It then
releases the exact files the newest such ruling names, for that unit only. A take is confirmed and dispatched, and the release also covers the push check for that unit's
commit. A verification proceeds to its proof. The ruling names files, not directories, so a file it does not name
stays held. Another unit touching the same files keeps its own hold and question. The `offLimits` list in
`fleet-repos.json` is never edited. Any other reply leaves the unit blocked. Fleet does not ask the same question
again. A unit carrying a release never joins a batch.

A push permit for a committed change on off-limits paths is bound the same way: to those files and the hash of their
diff. A later repair that changes those files or touches more of them parks again for a new permit.

## Work for the principal's machine

Some work can only be done on the principal's own machine: a deployed walk, or a change to a file that only that
machine can build or sign. A session there finds it in the ledger, takes a lease on it, and ends the lease with a PR or
a reason. Fleet's own handling of the unit waits while the lease is live.

Name the work per entry in `orchestrate.repos`:

```json
"offLimits": ["apps/desktop"],
"macOnly": ["apps/desktop/sign.ts"],
"macLabels": ["needs-mac"]
```

Each `macOnly` entry is one exact repo-relative file that an `offLimits` entry covers. A folder, a pattern or an
uncovered file is refused when the config loads. A `macLabels` label holds an issue the way a `hold` label does.
With neither setting, Fleet behaves as before.

`fleet orchestrate mac-work [--repo owner/name] [--json]` lists what is waiting and unclaimed:

| Kind | What waits |
|---|---|
| `walk` | A deployed walk in the walk queue. Claim it with `walk-claim`, not `mac-claim`. |
| `triage` | Triage blocked a take, and every off-limits file it asked about is in `macOnly`. |
| `push` | A finished build's push was refused, and every off-limits file in its diff is in `macOnly`. The row names the run folder, head commit and base. |
| `label` | An open unit held by a `macLabels` label. |

A change that touches one `macOnly` file and any other off-limits file is never listed, including a file the
principal released for Fleet. It keeps waiting for the principal. A push refused before `macOnly` was set is listed
after the next live pass records its build.

`mac-work --wait [--timeout-sec N]` blocks while nothing unclaimed is listed, reading the ledger every 10 seconds, then
prints the items and exits 0. Work already waiting returns at once. After `N` seconds with none it exits 3. Without
`--timeout-sec` it waits with no limit.

`fleet orchestrate mac-claim owner/name#N` takes a 4 hour lease and prints one JSON brief: the lease, its end, the
files, the issue and clone, and the two `mac-finish` commands. A second claim is refused while the lease is live.

- For a `push` item the claim ends the build attempt, so it no longer counts as a run in flight. The brief adds the
  committed `head`, its `base`, Fleet's branch and `patch`, a binary diff from base to head written in the run folder.
  The refusal stays in force: Fleet and `fleet policy` still do not push that change or to that branch. Open the PR
  from a branch of your own, or Fleet cannot push repairs to it. The claim takes the refusal off
  `fleet orchestrate questions` until the claim ends without a PR. A batch stays with its build.
- For a `triage` item the claim withdraws the release question and records why. It answers nothing and releases nothing.
- A claimed unit is not dispatched, retried, re-triaged, adopted or reconciled. It reserves only its own files, so
  other issues go on.

End the lease with one of:

```
fleet orchestrate mac-finish owner/name#N <lease> --pr <url>
fleet orchestrate mac-finish owner/name#N <lease> --release "<reason>"
```

With `--pr` (an open or merged PR in the same repo, not from a fork), Fleet follows it like an adopted PR: reviews,
repairs, and the merged or closed result. Its `macOnly` files and `macLabels` labels do not hold it. Nor do the labels hold the verification of that PR after it merges. Any other
off-limits file or hold label does. Fleet never merges or queues a handed-back PR while it touches an off-limits file.
Merge it yourself. A batch's other issues start over on their own.

A release, or a lease that runs out, returns the item to the list and puts back the question the claim withdrew.
`fleet orchestrate questions` and the digest show it again with the reason. Answering it does what it would have done
without the claim:

- A `push` item becomes a running build again, holding the same commit. A yes makes the next live pass push it.
- A `triage` item gets the same release question, for the same files.

A lease that runs out is put back by the next poll, with `the lease ran out` as the reason. Until then the item is in
`mac-work` and the digest, and its question is not in `questions`. A finish or release with an expired or replaced
lease is refused. The ledger keeps who claimed each item and how the claim ended.

## Dispatch

Set `priority` and `batching` on an individual entry in `orchestrate.repos` in `fleet-repos.json`.
For example, these fields put urgent issues first and allow small fixes to share a run.

```json
{
  "priority": ["label:urgent", "src/parser/**/*.ts", "label:regression", "docs"],
  "batching": true
}
```

`priority` is an ordered list. The first entry matching any expected file or issue label wins.
Paths are repository-relative Bun globs. A plain directory name still covers everything beneath it.
Use `label:` for an exact, case-insensitive label name. Unmatched takes come last. Within each
group the oldest issue goes first. Omitting the list or setting it to `[]` keeps the usual oldest-first
order. Each poll requests up to 10,000 open issues in one `gh issue list` call and refreshes queued
takes when labels or priorities change. A conflict with a running unit, an earlier pick or an open
PR that cannot be stacked leaves the slot for the next eligible unit. So does an escalation when
the unit has exhausted its builder lanes.

`batching` defaults to `false`. When enabled, the first eligible take leads one run for
batchable takes in the same repo that share an expected file. The default judge marks takes with
one or two files as batchable. The group can grow through shared files up to eight distinct paths.
Each additional file must clear the same conflict checks. A later member cannot reserve a new
file ahead of an earlier independent take. If the wider batch cannot fit, Fleet tries the leader
alone before moving down the queue. Verifications and unmarked takes stay separate.

The worker gets every issue thread and done check. The leader reserves the full file list and owns
the run and PR. The other rows show `batched` and link to the leader and run ID. The PR lists all
members together, for example `Refs #42, #57`. After a merge, each closed issue becomes `merged`
and each open issue follows its own verification path. Closing the PR without merging blocks
each member with the PR evidence. Turning batching off leaves existing runs and PRs linked.
With batching enabled, a batchable take waits while another batchable take has an open PR
on the same file. Fleet checks the actual changed files again before opening the PR. With batching
disabled, both checks use the usual overlap and stacking rules.

`dispatchReady` in `lib/orchestrator.ts` takes the units `nextDispatches` picks, at most one per free slot. A
unit waiting for files or a shared resource leaves capacity for the next eligible unit.
For each unit, Fleet takes the first lane in the repo's `buildLanes` that the unit has not struck out on. A retry that
starts from an earlier build's code stays with the lane that built it until that lane fails twice in a row, and a PR
repair passes over a lane that would leave the PR without a configured reviewer while another is open. The ledger
records the lane, its tier and the reason on the dispatch. Two transport failures on a lane rule it out until the next triage or retry. When no lane is left, the
unit is escalated. The build brief comes from `buildBrief` and includes the issue's full thread, the repo's own
agent rules at origin/main and your per-repo rules file.

Set `buildLanes` on an entry in `orchestrate.repos` to choose the ordered builder lanes for BUILD, PR repair and
merge repair. The first lane not struck out is used, apart from the retry and repair rules above; it defaults to `["opus", "sonnet"]`. Any Claude or Codex lane in
`WORKERS` (`TOOLS/lib/WorkerLanes.ts`) can build; Gemini lanes can't. Capacity is projected for the lane's runner, and a
Codex lane whose model is reached by API key (Morph or SubQ) needs no Codex login on the box. Verification keeps the Claude lanes
because `--verify-vite` is Claude only. A PR or merge repair never takes a lane that would leave the PR
without an independent reviewer; when every remaining lane would, the PR is held and says so.

A failed build's code is not thrown away. When Fleet's checks, the quality gates or the time limit stop a build, the next
one starts from its code, applied to the current base, with the reason and the failed checks' output in its brief. The
lane that built it tries once more. After two failed builds in a row on one lane, another lane takes the code over, by
preference one that leaves a reviewer from a lab that built none of it. The new run's checks and review cover the whole
change. Fleet starts from an empty checkout, and says why, when the code no longer applies, touches off-limits paths or
would have no independent reviewer. Builders run only the tests that cover their change. Fleet runs the full suites
after they hand back, on the checks' own time limits.

Before a unit is placed, `lib/dispatch-gates.ts` holds it back when any of these is true, and the result lists it under
`held` with the reason:
- it is parked on a question or a refusal;
- an open PR conflicts with its change and it cannot stack on that PR, for example because main has newer changes to
  the same files that the PR's branch lacks;
- an open PR already carries its change: the unit is skipped, and the reason names that PR's URL;
- a one-at-a-time slot it needs, such as `chrome`, is held by another unit's run.

Each dispatch pass reads the open PRs once per repo and reuses that list for every candidate and
batch. Fleet checks up to eight PRs at a time. For renames and truncated file lists, it requests
100 files per page, includes both paths of renames and verifies the head again. If a list is
incomplete or the head changes, Fleet logs the PR and treats it as overlapping every file in
that repo until a fresh read succeeds. Verifications and other repos can still use the slot.
Fleet reads the PRs again before publication and holds the push if it cannot verify the files.

Without a patch, Fleet checks the expected files. A shared path counts as a conflict unless
it is a lockfile that Fleet can regenerate during merge repair. This exception covers
`package-lock.json`, `npm-shrinkwrap.json`, `bun.lock`, `bun.lockb`, `yarn.lock` and
`pnpm-lock.yaml` in any directory. When only lockfiles overlap, the check also clears the
open PR's file reservation for this build. With a patch, lockfiles count like any other file.

For a retry, Fleet applies the earlier worker patch (`<lane>-run.patch`) to `origin/main` in a scratch
index and uses `git merge-tree` against every open PR head. Only conflicts on paths in the patch
or the expected files count. A stale PR's conflict with main on an unrelated path leaves the
retry free to build. Fleet fetches a missing head by pull ref
and holds the unit if it cannot verify the listed SHA. A clean merge can clear a shared file when
the patch covers it. A merge equal to the PR head skips a fully covered change. Expected files
missing from the patch still get the file check. Fleet also uses the file check when the earlier
attempt did not reserve every expected file, the patch no longer applies or a batch adds an issue.
Only standalone builds from the current triage supply patches. Stacked builds and PR repairs
depend on a different base, and a previous batch patch can include other issues.

A single conflicting Fleet PR whose branch holds main's newest changes to the unit's files can serve as the base of a
stack unless batching is enabled and both takes are batchable.
Other conflicts wait for the PRs to merge.

Set `slots` on a repo in `orchestrate.repos` to reserve named resources for every build in that repo. The default is
`[]`. For example, `"slots": ["test-host:mini"]` lets one build at a time use that host across repos. Live dispatch reserves `chrome` for supervised hosted walks.
Playwright and local-app tests use Linux box capacity. Other configured slots release when the run stops building.

## Opening a PR

Run `fleet quality <run-dir> --checkout <dir> --base <branch>` on the checkout that holds the commit. Fleet reads a
scratch clone of HEAD and compares it to the tip of `<base>`. It stages the build base on the builder's Linux box
or another available Fleet box with the normal dependency cache. It applies the test edits, runs the changed
tests, applies the remaining edits, then runs changed and marker tests. Each test runs with its package's
runner, from the nearest package directory or the ancestor package whose Vitest config covers it. A review that finds
every box full waits a minute and asks again, up to 20 times, before it counts as failed. If dependencies are unavailable, review is deferred, or the base moves before
publication, the live loop keeps the checkout and retries quality on the next pass without charging a failed build. The
builder is the run in `<run-dir>`: its handed-back patch (`<agent>-run.patch`, written when the run was collected) on
that base, on top of the patches of any earlier builds it started from, must be exactly HEAD, or nothing is recorded. The result is recorded for that repo, base SHA and head SHA.
`fleet policy open-pr ... --unit owner/name#N` refuses (exit 3) unless that record exists, GitHub's `<base>` is still
at the recorded SHA, the actual change clears the open PR overlap check against current heads,
the unit is not parked, and
every one of these holds:
- Each high-severity finding has a rebuttal with a note or has been resolved on re-review. Medium and low
  findings appear in the PR body as advisory feedback.
  When a review fails a build, the repair brief lists its medium findings apart from the blocking ones.
- When tests change, at least one changed case fails before and passes after, and all judged cases pass after
  the change. Cases passing both ways are regression guards. File-level results alone cannot prove a case.
  Beside named cases, only a case from a table or loop can stand in. Where Vitest or Jest report several
  cases under a name the file declares twice, the `describe` titles pick the changed one, and otherwise
  all of them must have failed. A first run the app refused to be reached on proves nothing.
  Fail-before is not applicable to tests without an ancestor `package.json` in the checkout.
  Neither is it to a setup, fixture or Playwright helper module in a test folder that declares no test, nor to a
  Markdown, JSON, CSV, TSV, SQL or XML file there. A settings file such as `tsconfig.json` still owes proof.
- Split or speed up a timing-out test. Fleet allows a timeout increase only for a test that starts a process
  or runtime. Fleet counts a browser as a runtime for the whole file when the path contains `playwright`
  (case-insensitive), the file imports `@playwright/test` or `puppeteer`, or a test takes a `page` or
  `browser` fixture. Browser setup may run in a shared hook. Add a one-line `// why: ...` explanation next
  to the raise and include a Markdown table in the build report naming the test or file with measured
  before and after times and units. JSON cannot carry that comment, so a timeout increase in
  `package.json`, including Jest's `testTimeout`, always fails this gate.
- No added line lets the tests pass without running them: a skipped, deferred or focused case (`.skip`, `.skipIf`,
  `.todo`, `.fixme`, `.only`, `xit`, `xtest`, `xdescribe`, pytest `skip` or `xfail`), `--passWithNoTests` or
  `passWithNoTests: true`, or a test command followed by `|| true`. The refusal names each file and line.
- Every marker test ran, and its report shows each case that uses the marker ran and passed. The exception is a test
  the repo lists in `macTests`, described below. A case that was already off on main also passes, and the report
  names it as `already off on main`. That needs all of: the change does not touch the test file, the file's run
  exits 0 and reports the case as skipped, todo or fixme, and a run with neither the change's tests nor its source
  reports the very same tests for that case: the same suite-qualified names, counts, lines and projects, with the same
  ones off. Where a test that is off cannot be told apart from one that ran, the case is not excused. A case the report
  only lacks, or one Playwright never reached, is still not run. A conditional declaration (`skipIf`, `runIf`, `if`)
  is a case of its own, including one wrapped over several lines.
  Known limit: two mutually exclusive skip declarations with the same name can be excused where Fleet compares no line
  (Jest, Vitest).
  Known limit: a `skipIf(…).each(…)` split over lines is not selected as a marker case.

When the entire PR changes only tests, the build brief asks for a `sabotage_patch` string in the report's
final JSON line. Capture a minimal Git diff against the base that breaks the behavior being checked. Include
the final newline in the string and restore the source before handing back the tests. Keep the diff out of
the checkout and the PR. The diff can edit any existing non-test text file, including CSS, SQL, templates
and configuration. Test assets such as fixtures and mocks are excluded. If a repair omits the patch,
Fleet searches the reports that built the change, newest first. If a merge repair has only a generated
diff, Fleet can recover the patch from the quality evidence for that PR's previous head. It checks that
the selected patch still applies before paying for a new review. A missing or invalid patch skips that
review, so the retry carries no new review findings. On a new build the first two missing
or invalid patches since triage trigger fresh builds with instructions and any blocking review findings.
Each further rejection counts as a failed build with the reason recorded. An open PR keeps its normal
repair limits.

Fleet applies the sabotage only on the disposable box after the test edits, runs the changed tests,
reverses the sabotage and runs them again. At least one named changed case must fail with sabotage
and pass with the source restored. The quality JSON records the diff in `sabotage_patch` for inspection.
Fleet does not run the base version of the case against the sabotage. An older assertion in a modified
case could therefore account for the failure.

Markers come from every source file the diff changes, UI or server. A role string the diff renames in server code,
such as `user.role === "reviewer"`, `roles: ["reviewer"]` or `hasRole("reviewer")`, selects every test that quotes it.
Only test code is searched, never a README or notes kept beside the tests. The search covers the packages the diff
touches and the packages that import the changed files, plus browser suites (a companion e2e workspace, shared e2e
workspaces, root Playwright or Cypress specs) that drive the app through its URL. A change in one app never selects
another app's own unit suite. A lowercase code word in a render file, such as a field name, selects only tests that quote it.

A test named by a table, a loop or a joined string is judged by the cases whose names fit its title. A marker in a
helper is judged by the test files that import it. A helper no test imports is listed as not run.

Some tests can run only on the Mac, such as a browser walk against a deployed site with a person's sign-in. List them
as repo-relative patterns in the repo's entry in `orchestrate.repos`:

```json
"macTests": ["apps/web/e2e/*-walk-*.spec.ts"]
```

The quality gate does not select a matching marker test to run on a box, and does not fail because it did not run. The
repo's own package checks are separate: if a check's script includes the file, it still runs on the box and can fail the
build. The quality result and the PR body name the test as `left-for-mac`, not run here, with the command to run on the
Mac. Fleet does not run it there. Every other marker test still has to pass. A listed test that the change itself adds or edits is judged as if it were not listed. The build and
repair briefs tell the builder not to run listed tests, and verifying a merged PR does not pick one from the PR body
unless that PR changed it. `macTests` differs from `macOnly`, which names files only the Mac may change and whose changes
wait there as work. Neither setting affects the other.

The reviewer reports only problems a user would realistically encounter using the changed feature. The next
build receives each open high-severity finding. Its final JSON line supplies `review_responses`, an array with `id`, `status`
(`fixed` or `rebutted`), and a nonempty `note` for each finding. A repair can answer every finding with reasons
and keep the reviewed commit unchanged. Code changes get a fresh review.

Manual answers go in `<run-dir>/review-responses.json`, one `{review_id, patch_sha256, id, status, note}` per finding, with
the ids the review result printed: an answer to an earlier review never answers a later one. The PR body is the
caller's text followed by the recorded quality block. With `--unit`, a policy ask the principal denies parks the unit
and refuses the action for everyone until their verified yes.

### A fresh base

A PR never opens on a stale base. Before a new PR opens, Fleet reads the repo's default branch from GitHub
(`gh api repos/<owner/name> --jq .default_branch`) and fetches it into the standing clone. It then counts the commits on
that branch's first-parent line, one per merge, between the build's base (its merge base with the tip) and the tip.
- One merge or none: the commit stays as built. Quality judges it against the tip, as it always does.
- More than one: Fleet adds a fresh checkout of the tip beside the unit's checkout (`<clone>.fleet-units/<run>-fresh-base`).
  It applies the run's handed-back patches there with `git apply`, oldest first, the same replay quality uses to prove
  the builder. It commits the result with the original message, moves the unit's checkout to that commit and records
  the tip as the run's base and start. The fresh checkout is always removed. The new head has no quality result, so the
  gates run again on it before `fleet policy open-pr` accepts it. The PR body names the new base.
- A patch that no longer applies is a conflict. Fleet checks each changed file on its own to name the files the
  default branch moved under the change. The build fails with `rebase onto <branch> at <sha> ... conflicts in
  <files>`, which counts as a build strike. The unit goes back to a repair build in a fresh checkout of the tip, and its
  brief lists each conflicting file as a `rebase-conflict-N` finding. Nothing is pushed.
- A patch that applies but changes nothing is already on the default branch. The build fails with that reason.

Fleet does not rebase a PR repair, which extends the published head, or a unit stacked on another PR, whose base is
not the default branch. A build whose PR GitHub already holds is recorded as it is.

### Verified pushes

Every push Fleet makes is read back. This covers the push before a PR opens, the push inside `open-pr` and each repair
push. After `git push`, act runs `git ls-remote -- https://github.com/<owner/name>.git refs/heads/<branch>` and compares
the result with the head it pushed. On a mismatch, or when the branch is missing, act returns `unverified` (exit 3 from
`fleet policy`). It opens no PR and does nothing further on that push.

The live loop then holds the unit and writes `push-hold.json` beside the run. On the next pass, before anything else
moves, it reads the branch once more:
- If the branch now shows the pushed head, the pass goes on and pushes, opens or answers as usual.
- If it shows anything else, the unit escalates once with both commits named. A repair also keeps the PR's URL.

A later unverified push in the same run also escalates. A unit moves to `pr-open` only with the head it pushed and
verified, recorded as the attempt's `prHead`. Review requests, replies, queueing and merges then act on that head. Each
passes the head it read to act as `expectedHead`, and act refuses the write if the PR's head has moved since.

Fleet never edits a PR's title or body; act has no such action. A correction goes in a comment (act's
`comment` action). Act refuses any other action by name.

## Once a day

Run `fleet orchestrate digest` each poll. It writes nothing until the configured `digestAt` time, then writes that
day's digest under `MEMORY/STATE/fleet/digests/`, from the ledger alone. The digest lists units merged in the last
day, parked units with their question, blocked units with what was tried, queued walks the walker released as not
visible with the walker's reason, escalated units, PRs under monitoring, units stalled on one PR hold with the hold and its
age (see [Stalled PRs](#stalled-prs)), and once per area each deployable area no deployment target maps to, as
`deployable area <area> has no production host configured` with its units. For repos that set `macOnly` or
`macLabels` it also shows how many items wait unclaimed for [the principal's machine](#work-for-the-principals-machine),
and lists them. Read it and
answer the parked questions. `--force` writes it now.

## The supervisor

`fleet orchestrate supervise --repo owner/name [--interval S] [--max-units N]` (`lib/supervise.ts`) replaces a shell loop around
`fleet orchestrate run --once`. It runs one pass after another, with no pass cap, until it gets a signal. Like the loop
itself it only polls: nothing calls it.

- Each pass is `fleet orchestrate run --repo owner/name --once` in a child process, and its output is shown as it
  arrives. The supervisor then logs `<time> supervise owner/name: pass N rc R in Ds, K stalled`, where K counts the
  repo's units the ledger holds stalled (`unknown` when the ledger cannot be read). The log includes the pass's
  unit ceiling and per-host readings. The supervisor forwards `--max-units` only when supplied. A pass that fails, crashes or cannot
  start is logged, and the next pass runs on time. Passes are `pollIntervalSec` apart, or `--interval` seconds (60 to
  300, like `pollIntervalSec`).
- At startup the supervisor fingerprints `Fleet.ts` and the TypeScript files under `lib/` and `jobs/`. It checks again
  when the next pass is due, after the child exits, judgment finishes and the usual interval elapses. If the code
  changed, it logs the reason and uses Bun's `process.execve` to restart with the same arguments, environment, PID
  and output streams. The fresh supervisor reads the saved state and runs the due pass immediately. If the restart
  fails, the current supervisor logs the error, runs that pass and tries again at the next interval.
- One supervisor per repo on a machine. It holds a kernel lock on `supervise-<owner>-<name>.lock` beside the ledger, and
  a second one for the same repo exits 1 before its first pass. Each repo has its own lock.
- The health file `supervise-<owner>-<name>.health.json` beside the ledger is rewritten after every pass. It holds `pid`,
  `startedAt`, `intervalSec`, `passes`, `lastPassAt`, `lastRc`, `lastDurationMs`, `lastStalled`, `lastReportAt` (the last pass that printed
  its report, so not one that failed to start or broke off), `stopRequestedAt` once told to stop and `stoppedAt` once stopped. A
  supervisor works while `stoppedAt` is absent and `lastReportAt` is no older than the interval plus the longest pass.
- The first SIGINT or SIGTERM lets the running pass finish, skips its judgment, records `stopRequestedAt` at once and `stoppedAt` at the end, releases the lock and
  exits 0. A second signal sends SIGTERM to the running pass.
- `supervise-<owner>-<name>.state.json` beside the ledger keeps what the next pass compares against: the
  escalations already judged, each unit's run of failing passes, the retries held back by the hourly limit, and the
  supervisor's own retry counts and escalation times.

### The judgment loop

After a pass, the supervisor makes one call to the model when the pass shows any of the following:

- error rows: an `error` line, a `pass failed` line, or a non-zero exit with no error line, which is charged to the repo.
- new escalations: an `escalated` line, a unit row starting `escalated`, or a unit the ledger newly holds escalated.
  Each escalation is told apart by its ledger row, so a unit that escalates again after a retry is judged again.
- the same unit failing on 3 passes in a row: an error row, or a `failed:`, `verification failed:` or `… stopped:` row.
  The run of failures is judged again 3 passes after its last judgment.
- a retry the hourly limit held back, once that hour is over.

A trigger counts as judged only when the reply carries a valid verdict for that unit. A failed call or a unit the
reply leaves out is put in front of the model again on the next pass.

The call goes through LifeOS Inference (`TOOLS/Inference.ts`) on the anthropic lane: the claude CLI on the
subscription, with no tools (`--tools ""`) and no fallback to another vendor. The level is `max` when `thinkingModel()`
names the `max` tier in `models.ts`, else `high`. The model reads each affected unit with what triggered it, the unit's
ledger row (up to 6,000 characters each) and the last 24,000 characters of the pass output. It answers one verdict per
unit:

- `retry` (transient: network, capacity, a race the next pass clears) runs `fleet orchestrate retry <key> --reason
  "supervisor judged transient: <reason>"` through the same code path, at most once per unit per hour, even across a
  restart. A retry verdict inside that hour is kept with the time it may run and judged again then. The supervisor logs
  each retry with its exit code. The supervisor leaves stalled open PRs to the PR loop and manual retry.
  A live run is refused and logged, and a repo-level error is never retried. A unit gets two retries whose
  command succeeded; the next retry verdict goes to the digest once instead. The count resets only on progress: a new
  PR head, or a state such as `verified` or `merged`. The `pr-open` a retry itself restores on the same head is not
  progress. A unit whose row waits for the owner or the principal is never retried.
- `escalate` (needs the principal) must carry a one-line reason. It appends `- HH:MM <key> <reason>` to the day's
  `supervisor-YYYY-MM-DD.md` in the digest directory and writes a medium Fleet event through Replay, so Vigil picks it
  up. Each unit is escalated at most once a day. The entry lives beside `digest-YYYY-MM-DD.md` instead of inside it:
  that digest is written once a day from the ledger, and a file already at its path counts as written.
- `wait` does nothing.

A failed call, a reply without valid JSON, a unit the reply leaves out, and an `escalate` without a reason all mean
`wait`. The verdicts and every action are logged.

### Limits

- The model gets no shell and no tools. All it can do is pick one of three verdicts and supply a one-line reason, which
  becomes the retry reason or the escalation line. It never causes a GitHub write, a policy permit, an answer to a
  parked question or a triage override. Those stay with the principal and the orchestrating session.
- A retry verdict cannot help a unit that the retry command refuses. The loop's own rules (re-placement, strikes,
  stalled PRs) still handle units in flight.
- The lock covers one machine. Run one supervisor per repo across the fleet.
- A pass that hangs holds up the loop. Nothing kills it; Vigil reports it when the supervisor is installed as a service (below).
- On Linux a supervisor that crashes leaves its running pass alive, and the restarted one can start a second pass beside it.
- The lock is per ledger, so two LifeOS folders on one machine can each run a supervisor for the same repo.
- An install cut off halfway (a crash or power loss) can leave the service disabled or its unit damaged, and Vigil may then say
  nothing. Run the install again and check it with `--status`.
- A pass that works for more than 45 minutes is reported down, then back when it finishes. A Mac awake only in stretches
  too short for the limit never reports a dead supervisor, because each sleep starts the wait again.
- Vigil keeps its place before it posts, so a crash of Vigil between the two loses that one event.

### Running it

As a login service, on macOS (launchd) or Linux (systemd user unit). It is off until you install it, one repo at a time:

```sh
bun <lifeos>/FLEET/InstallSupervise.ts --repo owner/name              # install, or replace the installed one
bun <lifeos>/FLEET/InstallSupervise.ts --repo owner/name --status
bun <lifeos>/FLEET/InstallSupervise.ts --repo owner/name --uninstall  # stops after the running pass
```

- The repo must be in the orchestrate config, `USER/CONFIG/fleet-principal.json` must name the principal's
  `githubLogin`, and `bun`, `gh` and `claude` must be on the `PATH` of the shell that installs it, signed in as the
  principal. The installer writes the folders it found them in, this install's LifeOS directory (`LIFEOS_DIR`) and the
  log path into the service. Run it again after a tool moves.
- On macOS it starts at each login. On Linux the installer turns lingering on, for all of the user's services, so the
  service manager starts at boot and keeps running across logout, and the supervisor starts at boot.
- It restarts 60 seconds after a crash. After a clean stop (a first SIGINT or SIGTERM) it stays stopped until the next
  login on macOS, or the next reboot on Linux, unless you start or install it by hand.
- Stopping, reinstalling and uninstalling wait for the running pass, up to one hour, and the installer says so. A
  supervisor still in its pass after that is killed.
- Two repos whose names make the same slug (`team-a/app` and `team/a-app`) would share one service and one set of state
  files, so the installer refuses the second and never removes the first in its place.
- Stop a supervisor started by hand before you install; the installer refuses while one holds the lock. If one is started
  by hand later, the lock refuses the second copy.
- The log is `supervise-<owner>-<name>.log` beside the ledger, in `<lifeos>/MEMORY/STATE/fleet/`. Nothing rotates it.
- The service gets none of the installing shell's variables. Fleet account tokens come from LifeOS's key file.
- The installer adds the service to `USER/CONFIG/services.json`, so `TOOLS/Services.ts status` lists it.

By hand in tmux, which does not survive a crash or a restart of the machine:

```sh
tmux new-session -d -s fleet-owner-name 'bun <lifeos>/FLEET/Fleet.ts orchestrate supervise --repo owner/name'
tmux attach -t fleet-owner-name
```

In tmux, Ctrl-C reaches the running pass as well, so that pass ends at once and the supervisor stops after it.

### When it stops

Vigil watches the supervisors installed as login services on its five-minute tick (`VIGIL/adapters/services_fleet.ts`)
and only reports. It finds them by their plist or unit file, so a supervisor run by hand, or one that was uninstalled,
never raises an alert, whatever health file it left. It posts one high event under the `services` source when an installed
supervisor has finished no pass for the interval plus 10 minutes with its process gone, or the interval plus 45 minutes
with its process alive. A service that has written no health file, or one Vigil cannot read, is reported on the first
tick more than 15 minutes after Vigil first sees it so. It posts one info event once the supervisor runs and has finished a pass again. A clean stop posts
nothing, but a later start that fails does. Vigil's general service readers leave these services out. Time the machine
slept or was off does not count. Whether a high event reaches the phone is Vigil's policy (`routes.high`); it is always in Vigil's log and
dashboard. Vigil runs on the same machine, so a machine that stays off reports nothing.
