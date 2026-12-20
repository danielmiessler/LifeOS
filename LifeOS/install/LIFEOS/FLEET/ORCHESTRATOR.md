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
   - reconciles every unfinished unit against GitHub. Issue closed → `closed`. PR merged with an open issue → verify the linked merge. A merged PR with a closed issue ends as `merged`. PR closed by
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

## Retry an escalated or parked unit

Once the cause is fixed, run `fleet orchestrate retry owner/name#N --reason "<why>"`.
Use the issue number for an issue unit or the PR number for an adopted dependency update.
Fleet records the reason in the ledger, keeps the previous attempts and resets the failure counts.
The next `fleet orchestrate run --repo owner/name` pass can dispatch the issue again.
An escalation that waits for the owner, such as a walk write violation or a deployment left to manual closure,
stays escalated through hold labels and fresh triage. Only this retry or a verified answer on the unit lifts it.
For an adopted PR or an interrupted PR repair, it checks the existing PR's current CI and reviews
before deciding whether to place a repair.

Retry retires the stopped run's question without recording an answer. Other questions and refusals
still require `fleet orchestrate answer`. Only units in `escalated` or `parked` state can be retried.
Unknown keys, merged or closed units and work already in flight are refused.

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

A matching `hosted-walk` rule always wins, regardless of rule order, owner choice or labels.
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

`fail-before` requires the regression test to pass on main and fail after reversing the fix.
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
`"deployed": {"host": "<that host>", "commit": "<the input merge>"}`, naming the host walked and the merge it saw served.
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
      {"package":"apps/app-a","kind":"test","script":"test:catalog"},
      {"package":"apps/app-a","kind":"test","script":"test:basket"},
      {"package":"apps/app-a","kind":"typecheck","script":"typecheck"}
    ]
  },
  "checkWorkers": {"https://github.com/org/project": 2}
}
```

`fleet check` compares each registered repo's synced workflows with its checks. The machine's
`workflowDrift` warnings identify the repo key, commit, package and unmatched task or command
in either direction. The comparison reads push and pull request workflows, including
branch-filtered workflows when the default branch is unknown. It ignores tag-only pushes,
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

### Test proof on a Linux box

The live loop pins the fetched `origin/main` commit and runs one read-only `Worker.ts --host auto --worktree --mode ask`
checkout per package, in the order each package first appears in the plan. Each run gets that package's
`--cwd` for dependency selection. Each test still runs from the directory selected by its runner configuration.
The unit keeps its slot while the ledger records each passing run and reserves the next one. Polling revisits
older units blocked for spanning packages and applies the current triage checks.

Box setup creates a second detached worktree at the same pin. It reverse-applies the merge's non-test paths
against the first parent and marks success only after a clean application. The worker runs the same exact files
on main and in that worktree, including the local Playwright stack when the configured wrapper exists. Each file
must pass on main and fail an assertion with the fix removed. Test helpers, mocks, setup, fixtures
and runner configuration stay at main. Load errors, runtime exceptions and two passes give no proof.
The comment cites the test location, merge and main commits, sabotage result and possible mock
locations from the tracked test. Check indirect test doubles during review.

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
`pin` is the commit the deployed app must contain: the merge, or the main commit a re-pinned walk proves. The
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

- If main changed the fix's production paths after the proof's pin, Fleet pins the proof to current main and proves it
  again there. A walk unit goes back to waiting for its deployment check, then gets a fresh walk. Only a deployment
  check on that main commit, or on a later first-parent commit, counts. The merge's own deployment no longer does,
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
Forbidden path prefixes apply on all hosts. Check the destination before each action and stop
if uncertain. **Fleet cannot block requests in flight.** It relies on the supervisor to report
all non-GET writes. A forbidden or unverifiable write causes Fleet to refuse the record, remove
the issue from the walk queue and flag it for owner review under Escalated in the digest.

Confirm the behavior and inspect non-GET traffic. For schema and index changes, include the staging
database read in the observations. Submit `fleet orchestrate walk-record owner/name#N "$slot" "$json"`.
Include the HTTPS staging `url`, numeric HTTP `status`, `rendered` observation, `cfRay` or `screenshot`
path, numeric `nonGetWrites` and boolean `passed`. Supply one absolute URL in `writeUrls` per write.
A deployment walk also supplies `deployed` with the production `host` and the merge `commit` (see the deploy holds above).
Only a passing 2xx response with permitted writes qualifies. Keep sensitive data out of the record.
Observations stay in the local ledger. The issue comment and close ask include the tool, HTTP status,
slot ID and write count. A `passed: false` record blocks the issue for review. Recording releases
the slot. To abandon a walk, use `fleet orchestrate walk-release owner/name#N "$slot"`. The unit stays queued.

### A walk that cannot show the fix

Some fixes cannot be shown by a read-only walk. They may be backend-only, or need a write, a race or data the app
lacks. Release the walk with `fleet orchestrate walk-release owner/name#N "$slot" --not-visible "<reason>"`.
Fleet frees the slot and records the reason for the linked PR.

The rule is that a committed test that fails before the fix and passes after counts as proof. The exception is
the classes the repo's hosted rules name. Each plan records why its class was chosen in `classFrom`. The values
are `rule`, `label`, `owner`, `tests`, `ui` or `default`. On the next pass:

- A walk chosen only by UI wording or UI paths (`ui`: the built-in UI vocabulary and paths, `uiPaths` or
  `uiIssue`) falls back if the merged PR commits a test file. It is triaged again under the repo's fail-before
  class. That is `defaultClass` if it is a fail-before class, otherwise the first fail-before class. The
  committed tests run the usual fail-before check. The close ask and proof comment quote the walker's reason.
  Later triages of the same PR keep the fallback.
- Some walks are never downgraded. These are walks a configured hosted rule chose (`paths`, `issue` or
  `signals`), and walks a hosted-class label, the principal's proof choice or the repo default chose. A PR that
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
additional 2-core, 4 GiB reservations that fit. Each projected start must pass the same five-minute load and memory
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
  builds since the latest triage, owner override or retry escalate the unit. The ledger and retry brief limit each failure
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

### From open PR to merge

Fleet reads the PR through `gh`, including unresolved threads, submitted reviews and the current head's check
runs and commit statuses. It waits for pending required checks and reports their names. While review rounds
remain, any new unresolved thread triggers a repair, even when the reviewer supplied no severity tag.
Fleet batches all new unresolved threads and failed required checks into one repair in the PR checkout.
A PR GitHub reports in conflict gets a repair that merges `origin/<base>` into its branch, never a rebase or force-push, with each conflicting file as a finding the worker resolves; only a merge that passes Fleet's checks and quality is pushed on top of the head, a failed one escalates like any repair, and a PR that is only behind its base is left as it is.
Fleet's checks always run on the resolved merge, even when the worker changed nothing, and judge the PR's whole change against the clean base branch commit that was merged in: they read the check recipes from that commit, never from the conflicted merge, and a test failing on the resolved merge and passing on that commit fails the repair.
A resolution that leaves any line of conflict markers (`<<<<<<<`, `|||||||`, a bare `=======` or `>>>>>>>`, of any marker size) in a file it changed is not pushed.
If no builder or slot is free, the PR waits. The brief includes the unit's answers, owner rulings and notes,
the first comment and location of each thread, and up to 40 lines and 4,000 characters from each failed
job. If job logs are unavailable, Fleet uses the check summary or status description when available.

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
A check that fails again on the head its own repair published gets no second repair. Fleet holds the PR with
`required CI <name> failed again after a repair` and escalates once after `stalledPasses` passes.
A repair that needs a fresh checkout of the PR head can fail before launch: the fetch fails, the fetched head is
not the PR head, or the head has no merge base with the target branch. Fleet holds the PR with
`PR checkout failed:` and the reason, counts those holds together on that head, and escalates once after
`stalledPasses` passes. A new head starts the count again.

#### Red checks that are not the PR's fault

Before repairing a failed required check, Fleet asks GitHub whether the PR caused it. The check is not the
PR's fault when its Actions job never got a runner, or when the latest completed run of the same check on
the base branch's tip also failed. Check names come from GitHub. Fleet never pushes a repair for such a check.
Instead it reruns the failed jobs of that workflow run once per head through the Actions API, under the
`rerun` policy action. Like every action, an unconfigured `rerun` is `off`. Set `"rerun": "auto"` or
`"rerun": "ask"` in the repo's Fleet policy to allow it. Fleet records the rerun in the ledger before sending
it, so a lost response cannot rerun the head twice. The rerun covers every failed job in the run, so Fleet
first groups the head's failures by workflow run. It never reruns a run that also holds a check that failed
again after a repair. That check escalates as described above. If the check fails again on that head, or rerun is off,
or the check has no Actions run, Fleet holds the PR with the check name and the evidence, such as
`also fails on main at <sha12> (<run url>)` or `never got a runner (<job url>)`, and escalates once
after `stalledPasses` passes.

Each repo entry in `fleet-repos.json` under `orchestrate.repos` accepts these optional settings.

- `minReviews` is a nonnegative integer, default 2. By default, approvals, change requests and submitted
  comment reviews count once per distinct reviewer other than the PR author, including reviews of earlier
  commits. Fleet's pre-PR quality review does not count.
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
`exactHead` requires a submitted review's full commit ID to match the PR head. The row shows the current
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
  answered. Fleet reuses the issue on later passes.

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

#### Stalled PRs

`stalledPasses` is a positive integer and defaults to 3. Each repair or delta review that finishes
without moving the PR head counts once. Waiting for capacity, a worker, CI, review or a
conflict fix spends no passes. When the budget runs out and the head is still stuck, Fleet
reports one escalation with the reason and includes it in the digest. The PR stays open with
its files reserved. Fleet keeps checking the gate but places no more workers until the head
changes. The counter and escalation survive restarts.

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

With `exactHead` or `deltaReview`, a push can leave all eligible reviews on older commits.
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
the primary lane within the same limit. A verdict, invalid reply, permanent failure or exhausted
list ends the sequence. Only an approval provides coverage.

Each entry has exactly one field. A `lane` runs the same read-only Worker review at the full SHA.
Claude lanes use a Fleet worktree. Other lanes read the detached checkout locally. A `model` names
a run level for `TOOLS/Inference.ts`, as `judgeModel` does. The coordinator makes one inference call with the same
brief and the clone's Git diff from each previously reviewed commit to the current head.

Fleet skips any delta candidate that is a builder lane recorded for the PR. When a Morph lane
built the PR, Fleet also skips every Morph lane and any opaque `{ "model": ... }` gateway route,
because a gateway route's model identity cannot be established from its name. A skipped candidate consumes no
retry. When no independent candidate remains, the pass holds the head with a clear reason. Fleet
recomputes the same selection when it collects the review.

Under `comment` policy Fleet posts `<name> review at <full SHA> (via <route>)` followed by either
`**APPROVE**` or `**BLOCK**`. Without fallbacks the first line omits `(via <route>)`. Each attempt
records its route on the unit. An approval counts once under `name` and covers only the earlier commits
in the run's reservation. A block holds that head. Fleet reads these labels automatically. When
using an additional `verdicts` pattern for the same verdict, give it the same name to count it once.

`queueDepth` is a positive integer. For a queued base, Fleet counts the repository's queued open PRs
across all pages under the merge lock. At the limit, the row says `waiting for queue room` and the next
pass checks again. Omit the setting for unlimited enqueueing. Direct merges bypass the queue count.

`queueReruns` is a nonnegative integer, default 1: how many times Fleet queues one head again after GitHub
removed it for a check that is not the PR's fault. The count covers all of the head's checks.
`queueEntriesPerDay` is a positive integer, default 6: how many times Fleet queues one PR in any 24 hours,
whatever the cause. Fleet records each entry in the ledger before it asks act to queue, so a lost reply
still counts. See [Merge queue holds](#merge-queue-holds).

Fleet asks act to merge only with no unresolved blocking threads, successful required CI on the current head and
enough reviews. Act rechecks the head before requesting permission. With `merge: ask` the loop waits for
`fleet policy decide <id> yes`. With `auto` it merges directly or enqueues the pinned head with
`gh pr merge <n> --match-head-commit <sha>` and verifies the queue entry.

Fleet records the queued head. An unanswered blocking thread, an unanswered blocking finding,
a merge conflict or a different head
triggers removal through the same `merge` policy. With `ask`, the separate subject
`dequeue #<number>@<sha>` needs its own approval. Fleet records the reason in the ledger
before sending the removal and verifies queue membership afterward. A resolved or rebutted
thread releases its hold on the same head, and so does a fixed finding or a published rebuttal. A conflict requires a new commit before re-entry. If only the head moved, that new
commit is eligible on the next pass.
Fleet checks the full gate and queue depth again before enqueueing.

### Post-merge second look

Add `secondLook` to an individual entry in `orchestrate.repos` to enable independent review.
Omitting it switches the feature off.

```json
{
  "secondLook": { "lanes": ["sonnet", "opus"] }
}
```

When Fleet reconciles a merged PR, it queues one review on the unit, including when
the issue stays open for verification. A batch uses its leader. Dry polling can record
the queue entry. Only the live loop launches a worker. Fleet takes the first configured
box worktree lane that is independent of every builder lane recorded for the PR. Supported
lanes are `opus`, `sonnet`, `astra` and `sol`. A lane whose model is served through Morph never
takes a second look. A lane never reviews a PR its own lane built or repaired, and a builder Fleet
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
a retry. A failed run, timeout, changed checkout or invalid reply gets one retry
on a later pass. The unit records `secondLook` with `at`, `lane` and a `verdict` of
`APPROVE`, `defects` or `unavailable` after two failures.

Each defect must identify a `file:line`, trigger and impact. Fleet requests one
follow-up issue per defect linking the merged PR and commit through the repo's
`open-issue` policy. The default is `ask`. The pass reports pending policy decisions.
Approvals and publication retries reuse the recorded findings and issue receipts
without launching the review again.

When a head Fleet queued is out of the queue, the PR is still open, and Fleet didn't remove it,
Fleet reads why before doing anything else. It takes the reason from the PR timeline's latest
`RemovedFromMergeQueueEvent`. It takes the failing checks from the check runs on the queue's
`gh-readonly-queue/<base>/pr-<number>-<sha>` commit. A cancelled or unfinished check counts only
when it never got a runner, because the queue cancels the rest of a group once one check fails. Fleet records the reason and those checks as `removedFor` on the ledger's queue
entry. That head never goes back into the queue on its own:

- A check the PR broke goes through the normal repair path in the PR checkout, with the queue run's
  job log in the brief. Only the repaired head is queued again, once its gate passes.
- A check that is not the PR's fault, by the same test as above, gets a fresh queue run of the same
  head under the `merge` policy, up to `queueReruns`. That run is the rerun. Fleet records the check on
  the queue entry before enqueueing. Once the reruns are spent, any later removal of that head holds it.
  Fleet never repairs it. See [Merge queue holds](#merge-queue-holds).
- A check that fails on the base branch's latest run is not rerun. See [Merge queue holds](#merge-queue-holds).
- A removal with no failing check, such as a person taking the PR out, holds the head until a new
  commit arrives and escalates once after `stalledPasses` passes.

The same check failing again on the head its queue repair published escalates, without a second repair.
If someone puts the held head back in the queue, Fleet leaves it there.

#### Merge queue holds

Fleet keeps a PR out of the merge queue in three cases. Each hold shows on the pass row and in the digest
under `Held out of the merge queue`, with the queue entries behind it.

- The base is broken. A required check that GitHub removed the head for also fails on the base
  branch's latest run. Fleet records `the base is broken: <check>` and doesn't queue the PR until
  the base branch's run of that check is green. Before queueing any other PR in the repo that requires
  that check, Fleet reads the base branch again. While it's still red, that PR is held the same way.
- The head's reruns are spent. The row says `waiting for a new head or the check to pass on <base>`.
  A new head lifts the hold. So does a fresh green run of the check on a later base commit.
- The PR reached `queueEntriesPerDay` entries in 24 hours. The hold lifts once fewer entries fall in
  the last 24 hours.

Each hold asks the principal one question through the normal question path. A broken base asks once
for all the PRs it holds. When a hold lifts, an unanswered question is withdrawn and appears under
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

Both commands read one newline-terminated JSON object from stdin.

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

Only judgment questions reach `advisor`. Print the decision as plain text, such as
`Keep the old format and warn on import.` Fleet quotes it on the issue as **Advisor's call** through
the normal comment policy, records it in the unit's `advice`, and carries it into the next brief as
`Advisor's call: …`, never as `Answer: …`, which is reserved for the principal's ruling and for
answers found in memory. Advice cannot grant approval or resolve a question already waiting for the principal.

Each command must exit successfully within 10 seconds. Fleet limits stdout and stderr to 256 KiB
each. If the advisor is absent, fails, times out, prints no decision, or cannot post under the
comment policy, Fleet records the question locally, attempts the usual **Needs-user** comment,
and parks the unit for the principal. A command that fails (not found, non-zero exit, timeout)
adds one line to that pass's output naming the command, the issue and the reason, with the first
line the command wrote to stderr:

```
  command   advisor command failed for https://github.com/org/project/issues/7: review-question --format text: exit 1: config file unreadable
```

A command that exits 0 with no output is not a failure: it means no match or no decision.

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

`fleet orchestrate questions` lists every unit waiting for the principal: questions a run asked (id: the question's
12-character ref) and actions a permission check, classifier or the principal refused (id: the first 12 characters
of the action's fingerprint). It also lists close asks by decision ID. Report those to the principal as described
above. For other questions and refusals, record the principal's exact words from the issue or a Claude Code
terminal session. For a refused action, the principal's comment on the associated PR also counts.

```
fleet orchestrate answer <id> "<the principal's words>"
```

Fleet checks the last 2,000 lines of each of the 20 newest session files modified in the past 48 hours.
Only the principal's own words count. Agent comments, tool output, reminders and pasted blocks cannot supply
an answer. Fleet quotes a terminal answer on the issue before resuming the unit. Approval of a refused action
must name the action, its repo and its target and say yes. Anything else leaves the unit parked.

### Releasing an off-limits hold for one unit

When triage blocks a take or a verification because its change touches `offLimits` paths, Fleet also parks a
question on that unit. The question lists every held file and the exact reply that releases them:

```
allow off-limits src/auth/session.ts, src/auth/token.ts for owner/name#N
```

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
order. Each poll updates queued takes when labels or priorities change. A conflict with a running
unit, an earlier pick or an open PR that cannot be stacked leaves the slot for the next eligible unit.

`batching` defaults to `false`. When enabled, the first eligible take leads one run for
batchable takes in the same repo that share an expected file. The default judge marks takes with
one or two files as batchable. The group can grow through shared files up to eight distinct paths.
Each additional file must clear the same conflict checks. A blocked addition leaves the leader
free to start. Verifications and unmarked takes stay separate.

The worker gets every issue thread and done check. The leader reserves the full file list and owns
the run and PR. The other rows show `batched` and link to the leader and run ID. The PR lists all
members together, for example `Refs #42, #57`. After a merge, each closed issue becomes `merged`
and each open issue follows its own verification path. Closing the PR without merging blocks
each member with the PR evidence. Turning batching off leaves existing runs and PRs linked.

`dispatchReady` in `lib/orchestrator.ts` takes the units `nextDispatches` picks, at most one per free slot. A
unit waiting for files or a shared resource leaves capacity for the next eligible unit.
For each unit, BuildRoute picks the lane and tier and gives a reason, and the ledger records all three on the
dispatch. Two transport failures on a lane rule it out until the next triage or retry. When no lane is left, the
unit is escalated. The build brief comes from `buildBrief` and includes the issue's full thread, the repo's own
agent rules at origin/main and your per-repo rules file.

Set `buildLanes` on an entry in `orchestrate.repos` to choose the ordered builder lanes for BUILD, PR repair and
merge repair. The first lane not struck out is used; it defaults to `["opus", "sonnet"]`. Any Claude or Codex lane in
`WORKERS` (`TOOLS/lib/WorkerLanes.ts`) can build; Gemini lanes can't. Capacity is projected for the lane's runner, and a
Codex lane whose model is served through Morph needs no Codex login on the box. Verification keeps the Claude lanes
because `--verify-vite` is Claude only.

Before a unit is placed, `lib/dispatch-gates.ts` holds it back when any of these is true, and the result lists it under
`held` with the reason:
- it is parked on a question or a refusal;
- an open PR conflicts with its change and it cannot stack on that PR;
- an open PR already carries its change: the unit is skipped, and the reason names that PR's URL;
- a one-at-a-time slot it needs, such as `chrome`, is held by another unit's run.

Overlap is decided by content when the unit has one. If an earlier attempt of the unit handed back a patch
(`<lane>-run.patch` in that run's folder), and that attempt reserved every file the unit now expects, the patch is
applied to `origin/main` in a scratch index. Then `git merge-tree` checks it against the live head of every open PR
that shares a file. A clean merge is no conflict, even on the same file. A merge equal to the PR's head means that
PR already carries the change. A unit with no such patch keeps the file check: any open PR that edits one of its
expected files conflicts. A unit falls back to that check when `origin/main` has moved so that its patch no longer
applies, or when batching widened it past the files its patch covers.

A unit that conflicts with exactly one open Fleet PR is stacked on that PR's head.

Set `slots` on a repo in `orchestrate.repos` to reserve named resources for every build in that repo. The default is
`[]`. For example, `"slots": ["test-host:mini"]` lets one build at a time use that host across repos. Live dispatch reserves `chrome` for supervised hosted walks.
Playwright and local-app tests use Linux box capacity. Other configured slots release when the run stops building.

## Opening a PR

Run `fleet quality <run-dir> --checkout <dir> --base <branch>` on the checkout that holds the commit. Fleet reads a
scratch clone of HEAD and compares it to the tip of `<base>`. It stages the build base on the builder's Linux box
or another available Fleet box with the normal dependency cache. It applies the test edits, runs the changed
tests, applies the remaining edits, then runs changed and marker tests. Each test runs from its nearest package
directory with the package's runner. If dependencies are unavailable, review is deferred, or the base moves before
publication, the live loop keeps the checkout and retries quality on the next pass without charging a failed build. The
builder is the run in `<run-dir>`: its handed-back patch (`<agent>-run.patch`, written when the run was collected) on
that base must be exactly HEAD, or nothing is recorded. The result is recorded for that repo, base SHA and head SHA.
`fleet policy open-pr ... --unit owner/name#N` refuses (exit 3) unless that record exists, GitHub's `<base>` is still
at the recorded SHA, no other open PR touches the same files (the PR it stacks on aside), the unit is not parked, and
every one of these holds:
- Each high-severity finding has a rebuttal with a note or has been resolved on re-review. Medium and low
  findings appear in the PR body as advisory feedback.
- When tests change, at least one changed case fails before and passes after, and all judged cases pass after
  the change. Cases passing both ways are regression guards. File-level results alone cannot prove a case.
  Fail-before is not applicable to tests without an ancestor `package.json` in the checkout.
- Every timeout increase has an explanation.
- No added line lets the tests pass without running them: a skipped, deferred or focused case (`.skip`, `.skipIf`,
  `.todo`, `.fixme`, `.only`, `xit`, `xtest`, `xdescribe`, pytest `skip` or `xfail`), `--passWithNoTests` or
  `passWithNoTests: true`, or a test command followed by `|| true`. The refusal names each file and line.
- Every marker test ran, and its report shows each case that uses the marker ran and passed.

Markers come from every source file the diff changes, UI or server. A role string the diff renames in server code,
such as `user.role === "reviewer"`, `roles: ["reviewer"]` or `hasRole("reviewer")`, selects every test that quotes it.
Only test code is searched, never a README or notes kept beside the tests. The search covers the packages the diff
touches and the packages that import the changed files, plus browser suites (a companion e2e workspace, shared e2e
workspaces, root Playwright or Cypress specs) that drive the app through its URL. A change in one app never selects
another app's own unit suite.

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
visible with the walker's reason, escalated units, units stalled on one PR hold with the hold and its
age (see [Stalled PRs](#stalled-prs)), and once per area each deployable area no deployment target maps to, as
`deployable area <area> has no production host configured` with its units. Read it and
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
- One supervisor per repo on a machine. It holds a kernel lock on `supervise-<owner>-<name>.lock` beside the ledger, and
  a second one for the same repo exits 1 before its first pass. Each repo has its own lock.
- The health file `supervise-<owner>-<name>.health.json` beside the ledger is rewritten after every pass. It holds `pid`,
  `startedAt`, `intervalSec`, `passes`, `lastPassAt`, `lastRc`, `lastDurationMs`, `lastStalled` and, once stopped, `stoppedAt`. A
  supervisor is alive while `stoppedAt` is absent and `lastPassAt` is no older than the interval plus the longest pass.
- The first SIGINT or SIGTERM lets the running pass finish, skips its judgment, records `stoppedAt`, releases the lock and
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
  each retry with its exit code. The command keeps its own checks, so only escalated or parked units are requeued. A
  unit still in flight is refused and logged, and a repo-level error is never retried. A unit gets two retries whose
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
- A pass that hangs holds up the loop. Watch `lastPassAt` in the health file.

### Running it

The examples assume `bun`, `gh` and `claude` are on `PATH`, signed in as the principal. Replace `<lifeos>` with the
LifeOS directory, and `<bun>` and the `PATH` value with this machine's paths. Nothing here is installed by Fleet.

tmux, on Mac or Linux:

```sh
tmux new-session -d -s fleet-owner-name '<bun> <lifeos>/FLEET/Fleet.ts orchestrate supervise --repo owner/name'
tmux attach -t fleet-owner-name
```

In tmux, Ctrl-C reaches the running pass as well, so that pass ends at once and the supervisor stops after it.

macOS launchd, as a LaunchAgent so it runs in the principal's session with their sign-ins, saved as
`~/Library/LaunchAgents/local.fleet-supervise.owner-name.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.fleet-supervise.owner-name</string>
  <key>ProgramArguments</key>
  <array>
    <string><bun></string><string><lifeos>/FLEET/Fleet.ts</string>
    <string>orchestrate</string><string>supervise</string><string>--repo</string><string>owner/name</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <!-- Restart after a crash or a refused lock, not after a clean stop. -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ExitTimeOut</key><integer>600</integer>
  <key>StandardOutPath</key><string>/tmp/fleet-supervise.owner-name.log</string>
  <key>StandardErrorPath</key><string>/tmp/fleet-supervise.owner-name.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.fleet-supervise.owner-name.plist
launchctl bootout "gui/$(id -u)/local.fleet-supervise.owner-name"   # SIGTERM: stops after the running pass
```

Linux systemd, as a user unit saved as `~/.config/systemd/user/fleet-supervise-owner-name.service`:

```ini
[Unit]
Description=Fleet supervisor for owner/name
After=network-online.target

[Service]
ExecStart=<bun> <lifeos>/FLEET/Fleet.ts orchestrate supervise --repo owner/name
Environment=PATH=%h/.bun/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin
# SIGTERM goes to the supervisor alone, so the running pass can finish; the rest is killed at the stop timeout.
KillMode=mixed
TimeoutStopSec=600
Restart=on-failure
RestartSec=60

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now fleet-supervise-owner-name.service
journalctl --user -u fleet-supervise-owner-name -f
loginctl enable-linger "$USER"   # keep it running while logged out
```
