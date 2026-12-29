# Fleet test map

This suite covers Fleet from account pooling and machine placement through build, quality gates, PR actions, merge-queue babysitting and ledger replay. It has 60 test files and 2,532 tests, counted as `bun test` runs them on Linux. On macOS a few less run, because they need Linux. Run one file with `cd LIFEOS/FLEET && bun test tests/<file>`. Run files one at a time. Many of them start git repos, detached units and local servers, and they are not tuned to share a machine in parallel. Nothing here needs the network or a real GitHub account: `offline.ts` and the other helpers below replace those edges.

Runtime classes are estimates read from the code, not timings, except `live.test.ts`. `slow` is about 3 to 5 minutes. `medium` means the file starts real git repos or subprocesses in many tests. `fast` is everything else.

## Test files

| File | Tests | What it guards | Runtime |
|---|---|---|---|
| `accounts.test.ts` | 35 | Account pool picking, exhaustion marks, reset-time parking, parked-run resume | fast |
| `act.test.ts` | 71 | Policy-gated PR actions: push, open-PR, comment, reply, review request, merge, close, read-back of pushed refs | medium |
| `advisor-inference.test.ts` | 14 | Advisor command that asks a model to pick among listed choices, with timeouts and partial-output handling | fast |
| `base-rerun.test.ts` | 67 | Rerunning only failing test files on the base branch to tell pre-existing failures from new ones | medium |
| `box-guards.test.ts` | 14 | Remote box disk limits, run eviction, protection of uncollected runs | medium |
| `broker.test.ts` | 64 | Credential-free provider broker: grants, deadlines, size limits, usage records | fast |
| `browser-prerequisites.test.ts` | 23 | Detecting browser and Playwright prerequisites a repo's tests need | fast |
| `carry.test.ts` | 15 | Carrying a failed build's patch, reason and check output into the next build | fast |
| `catch-up.test.ts` | 13 | Installing missing pinned pieces on boxes before a run is placed | fast |
| `check-scope.test.ts` | 22 | Mapping changed files to workspaces and CI scripts, partial evidence rules | fast |
| `checks-cli.test.ts` | 50 | `fleet checks`: running a branch's checks without an agent, what counts as judged, exit codes, giving back the lease and folder | medium |
| `checks.test.ts` | 60 | Running repo checks in the sandbox: exit codes, hooks, output limits, cancellation | medium |
| `ci-evidence.test.ts` | 9 | Deciding whether a CI log proves a changed file was tested | fast |
| `cleanup.test.ts` | 9 | `fleet clean`: what is removed, what live runs keep, link safety | fast |
| `codex-refresh.test.ts` | 27 | Codex login rotation: one refresh per token, crash recovery, no repeat after a possible send | fast |
| `codex-share.test.ts` | 9 | Sharing one Codex login across runs, quarantine of a mid-rotation login | fast |
| `codex-vendor.test.ts` | 16 | Keyed Codex vendors: model to vendor, key variables, placement, one random session id per run | fast |
| `credentials.test.ts` | 38 | Key store, sign-in import, accounts held on the coordinator, no token in logs or argv | fast |
| `dispatch-gates.test.ts` | 11 | Holding or stacking a build when an open PR touches the same files | medium |
| `fail-before-rule.test.ts` | 23 | Which failures with the fix taken out prove it, per test runner and across files | medium |
| `feedback-phrases.test.ts` | 60 | Locating the right files for a feedback-style issue from the tester's wording | medium |
| `gates.test.ts` | 61 | Chrome slot lock, PR overlap checks with merge-tree, principal rulings, refusals, question posting | medium |
| `github-errors.test.ts` | 4 | Telling transient GitHub failures and rate limits from real refusals | fast |
| `handback.test.ts` | 6 | Bringing a box run's file changes back safely | fast |
| `inference-endpoint.test.ts` | 18 | Local inference relay for a sandboxed agent: grant, size, timeout, concurrency | fast |
| `install-names.test.ts` | 2 | Source guard that close-proof code and docs name no one install's browser tool | fast |
| `lanes-and-pieces.test.ts` | 19 | Worker lane rules, pinned pieces, sandbox requirements per lane, check evidence from commands | fast |
| `leases-run-caps.test.ts` | 10 | CPU and memory leases, run caps, out-of-memory retry on an idle host | fast |
| `ledger.test.ts` | 71 | Append-only ledger: events, replay, retries, reservations, torn tails, parallel appends | fast |
| `live-worker.test.ts` | 9 | Worker launch locks, read-only verification checkouts, detached units | fast |
| `live.test.ts` | 748 | The full orchestration pass: triage, build, quality, PR, babysitting, repair, merge queue, escalation, deploy questions, walks | slow |
| `mac.test.ts` | 33 | Work for the principal's machine: listing, leases, claim, wait, finish, config, CLI and digest | fast |
| `manifest-check.test.ts` | 6 | `fleet check` of boxes, manifest installs, shared installer locks | fast |
| `mcp.test.ts` | 11 | MCP server entries from a repo reaching a worker through the broker | fast |
| `morph.test.ts` | 7 | Lanes that reach a hosted model through the broker, with a shared daily budget | fast |
| `orchestrator.test.ts` | 196 | Polling issues and PRs, locating files, judging, adoption, batching, verification planning, deploy classification | fast |
| `placement.test.ts` | 30 | Choosing a machine: load readings, spreading, manual-only boxes, lease lock | fast |
| `policy.test.ts` | 44 | Per-action off, ask and auto modes, repo overrides, one-shot approvals | fast |
| `probe.test.ts` | 4 | Load probe output for Linux and macOS | fast |
| `quality.test.ts` | 171 | Pre-PR quality gate: second-look review, findings, test-weakening checks, fail-before proof, simplify pass | medium |
| `question-commands.test.ts` | 28 | Configured memory and advisor commands that answer a worker's question before it is escalated | fast |
| `reattach.test.ts` | 7 | CLI recovery of a killed or finished build without relaunching it | medium |
| `recovery.test.ts` | 48 | Reattach after a lost connection, resumable handback, crash-safe cleanup | medium |
| `repo.test.ts` | 37 | Reading a repo's Fleet config, CI drift, package budgets, uncovered CI tasks | fast |
| `roster.test.ts` | 14 | Machine roster limits and load-probe freshness before placement | fast |
| `run-size.test.ts` | 18 | Per-package run sizes, reservations and caps | fast |
| `sandbox-extras.test.ts` | 16 | Sandbox mounts for toolchain, git metadata and Vite caches | medium |
| `signin-url.test.ts` | 6 | Reading a sign-in link from a CLI log and typing the code back | fast |
| `staging.test.ts` | 12 | Choosing which files travel to a box and keeping secrets home | fast |
| `supervise-service.test.ts` | 12 | Installing the supervisor as a login service on macOS and Linux, status and uninstall (one case runs only on macOS) | medium |
| `supervise.test.ts` | 38 | The repeating supervisor: pass logging, single-instance lock, escalation after repeated failures | fast |
| `test-data.test.ts` | 24 | Private copies of configured test data for builds, checks and gates | medium |
| `tool-cache.test.ts` | 59 | Dependency and tool caches, gated root checks, prime runs | medium |
| `toolchain.test.ts` | 25 | Pinned Node and npm versions, shared dependency masters, cache garbage collection | medium |
| `triage.test.ts` | 17 | Judge-model triage: drafts, refusals, vetoes, UI text from the issue | fast |
| `unit.test.ts` | 12 | Detached remote units: argv, shell wrapper, byte-offset polling | fast |
| `verify-control.test.ts` | 14 | Proving a fix at its own merge commit when it no longer comes out of main cleanly | medium |
| `verify-digest.test.ts` | 6 | Shrinking large test reports so a pass can still be proved | fast |
| `worker-status.test.ts` | 18 | Run locks, live and dead worker status, stuck staging runs | fast |
| `worktree.test.ts` | 22 | Worktree runs: package caps, source checks, handback patches, bare-repo hygiene | medium |

## Core paths

These guard actions that change something outside Fleet, so they are the last to cut.

- `act.test.ts` guards every write to GitHub: pushes, PR creation, comments, replies, review requests and merges, each bound to the exact head that was checked.
- `gates.test.ts` and `dispatch-gates.test.ts` guard the checks before work starts or an action runs: overlapping PRs, principal rulings and parked refusals.
- `policy.test.ts` guards the off, ask and auto switch for every outward action.
- `quality.test.ts` guards the evidence required before a PR can open.
- `live.test.ts` and `orchestrator.test.ts` guard the end-to-end passes: merge-queue babysitting, repairs, escalation, merge and close decisions.
- `ledger.test.ts` guards the append-only record and replay that decide what has already been done, so no action repeats after a restart.
- `supervise.test.ts` guards the repeating pass and its single-instance lock.
- `accounts.test.ts`, `placement.test.ts`, `leases-run-caps.test.ts` and `catch-up.test.ts` guard which account and which machine a build lands on.
- `recovery.test.ts`, `reattach.test.ts` and `handback.test.ts` guard getting a box run's changes back without loss or double application.
- `credentials.test.ts`, `codex-refresh.test.ts`, `broker.test.ts` and `staging.test.ts` guard secrets: no token in logs, argv or box files, and one refresh per login.

## Candidates to trim

- `install-names.test.ts`: a source-text guard for one naming rule, not a behavior test. It could live in a lint step instead.
- `probe.test.ts`: two tests on load probe output that `placement.test.ts` and `roster.test.ts` already exercise through their readings.
- `signin-url.test.ts`: parses one CLI's sign-in log format. Small and only useful where that sign-in flow is used.
- `verify-digest.test.ts`: tied to one optional feature, shrinking large test reports.
- `browser-prerequisites.test.ts`: tied to repos that use Playwright with a system browser. Optional.
- `morph.test.ts` and `mcp.test.ts`: tied to optional lanes and optional MCP routing. Both overlap `broker.test.ts` for the broker rules.
- `advisor-inference.test.ts` and `question-commands.test.ts`: tied to the optional advisor and memory commands.
- `feedback-phrases.test.ts`: 37 tests for one kind of issue, feedback-style reports. Narrow, and its cases are close variants of each other.
- `base-rerun.test.ts`: 65 tests for one feature, the base-branch rerun. Many cases are near-duplicates that differ by one parsing detail. A subset would keep the intent.
- `sandbox-extras.test.ts`: overlaps `tool-cache.test.ts` and `toolchain.test.ts` on mounts and caches.
- `codex-share.test.ts`: overlaps `codex-refresh.test.ts` and `credentials.test.ts` on login sharing and quarantine.
- `run-size.test.ts` and `roster.test.ts`: overlap `leases-run-caps.test.ts` and `placement.test.ts` on limits and reservations.
- `dispatch-gates.test.ts`: overlaps the PR overlap cases in `gates.test.ts`.
- `live.test.ts`: the largest and slowest file, and many of its cases repeat scenarios that `orchestrator.test.ts` and `act.test.ts` cover at a lower level. Trimming it saves the most time, but it is also the only file that runs whole passes, so cut by scenario family and not by count.

## Helpers and fixtures

Helpers (not tests):

- `roster-isolation.ts`: preload from `bunfig.toml`, points `FLEET_ROSTER` at a temp file so no test reads a real roster.
- `offline.ts`: replaces missing install edges and the network with local stand-ins.
- `box-state.ts`: writes an idle machine reading for tests that need one.
- `broker-coordinator.ts`: runs a coordinator in its own process for broker tests, so exit handlers and mocks stay isolated.
- `command-stdin.ts`: works around sandboxes that reject writes to a subprocess stdin.
- `morph-box.ts`: preload for the staged supervisor that swaps sockets for files.
- `policy-tty.ts`: fakes a terminal for approval prompts.
- `remote-run-fixture.ts`: runs a real placement with the remote machine mocked.
- `worker-run.ts`: loads the worker-run module with secret-shape fallbacks.

Fixtures in `fixtures/`:

- `app-b/`: a sample Playwright config, shared module, issue text and before and after logs.
- `deploy-question-trails.jsonl`, `untargeted-deploy-questions.jsonl` and `parked-deploy-withdrawal.jsonl`: recorded question trails for deploy-question handling.
- `rate-limited-unit.jsonl`: a unit that stopped on a rate limit.
- `load-flake-base-rerun.json`: a base rerun report for a load-related flaky failure.
