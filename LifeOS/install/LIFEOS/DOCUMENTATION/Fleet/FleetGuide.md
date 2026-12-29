# Your first Fleet build

Run Fleet on a Mac or Linux coordinator. It sends a task to a Linux machine you own, called a box. You choose an agent lane, give it a brief and review the patch and check results on the coordinator.

## Enroll a box

Use a full LifeOS install with Bun, Git and SSH. Start each coordinator shell in Bash or Zsh with this shortcut.

```sh
cd "${LIFEOS_DIR:-$HOME/.claude/LIFEOS}"
fleet() { bun FLEET/Fleet.ts "$@"; }
```

Set up an SSH alias for a non-root login on the box. Key login must work. The server must offer neither password nor keyboard-interactive login. Use a short lowercase Fleet name and pass the SSH alias after `--ssh`. Use `--owned` only for your own hardware.

```sh
fleet enroll box-1 --ssh box-1 --owned
fleet install box-1 --plan
```

Enrollment probes the box, saves it in `USER/CONFIG/fleet.json` and attempts installation. If the install falls short, follow the plan and rerun it. You may need an administrator for system packages. Check for Bun, Git, bubblewrap, a systemd user session with lingering enabled and delegated CPU and memory controllers. Claude sign-in uses `screen` on the box.

```sh
fleet install box-1
fleet signin box-1
```

Open the link. Put the returned code in the shell variable `CODE`. Keep it out of briefs and logs.

```sh
fleet signin box-1 --code "$CODE"
fleet check box-1 --deep
fleet list
```

Look for `Saved and verified`, job slots and a signed-in Claude installation. Read each row even if the check exits zero. `check` refreshes the probes. `--deep` also tests model servers. `list` uses saved readings. Both show the machine reservation and burst limits.

## Register a checkout and its checks

Choose a trusted repo. Registration lets Fleet send the **whole tree and history** to the box. The box runs repo setup before it starts the agent sandbox. Start with a clean checkout at the commit you want to test. Fleet sends HEAD and leaves untracked files behind.

Use your checkout's `remote.origin.url` in place of `forge:acme/web.git` everywhere below. Preserve case. The examples use `~/Projects/web` and its workspace `apps/api`. Merge this example into `USER/CONFIG/fleet-repos.json` on the coordinator. Keep other origins and settings.

```json
{
  "repos": ["forge:acme/web.git"],
  "checks": {
    "forge:acme/web.git": [
      {"kind": "test", "script": "test"},
      {
        "kind": "test", "script": "test:api:cached",
        "scope": "root", "when": ["apps/api"],
        "caches": [{"name": "api-tests", "env": ["API_TEST_CACHE_DIR"]}],
        "timeoutMs": 1800000, "coldTimeoutMs": 3600000
      },
      {"kind": "typecheck", "script": "typecheck", "timeoutMs": 900000}
    ]
  },
  "packageSizes": {"forge:acme/web.git": {"apps/api": {"cores": 4, "ramGb": 7}}},
  "packageCaps": {"forge:acme/web.git": {"apps/api": {"cpuQuota": "800%", "memoryMax": "10G"}}}
}
```

Use scripts the repo defines. For a simple repo with only `test`, keep just the first check and omit the two package maps. A repo without workspaces counts as one package at the root.

- Each check needs a `kind` of `test`, `typecheck`, `lint` or `build` and a plain `package.json` script name in `script`. Put arguments in the script. Fleet reads the script from the base commit.
- The default `scope` is `packages`. Fleet runs the script in each touched workspace. Use `root` to run once at the top. A root check can have a nonempty `when` list of distinct relative package paths. Any match activates it. Fleet considers changes to those packages, their dependencies and files outside workspaces such as the root lockfile.
- The gated root test above **replaces** the package test for `apps/api`. It leaves typechecking and other packages' tests in place. A root change can still leave partial coverage.
- To target individual packages, give every entry except gated root checks a `package` such as `apps/api` or `.` and omit its `scope`. Keep each package and script pair unique. Without targets, list each script once. Never combine `package` with `when`.
- With no configured checks, or for a package without an override in a targeted list, Fleet looks for `test`, `typecheck` and `lint` in the base manifest. It reports partial coverage for this fallback.
- `timeoutMs` defaults to 1,800,000 ms (30 minutes) across a check's packages. Both timeout fields take whole milliseconds from 1 through 7,200,000. Unknown check keys cause an error.

Use the same origin keys for optional settings. `checkWorkers` limits parallel workers within a check. `checkBudget` limits the run's share of the box's check workers. Both take integers from 1 through 65,536. They govern checks inside runs. Size whole runs separately below.

Use `prerequisites` for Debian packages, fonts and Playwright browsers. Repeat the install after changing it. See [Linux prerequisites](../../FLEET/PREREQUISITES.md). The `quality` map enables review by another model family by default (`review: true`). See [optional MCP tools](../../FLEET/ORCHESTRATOR.md#optional-mcp-tools-for-claude-runs) to configure `mcpServers` for Claude.

### Keep tool caches between builds

Use `caches` when a script accepts a cache directory through an environment variable. The example requires the root script to use `API_TEST_CACHE_DIR`. Each entry maps one `name` to an `env` array, an `args` array or both. A check with `"turbo": true` takes one entry with only a `name`. Use unique names and variables within a check. Start names with a letter or digit, then use letters, digits, underscores, dots or hyphens, up to 64 characters total. Use tool-specific variables. Fleet rejects overrides such as `PATH`, `HOME` and `TMPDIR`.

Fleet mounts each directory writable in the offline check sandbox at `~/fleet-cache/<repo>/<name>` on that box. The repo component is a 16-digit hexadecimal key. Worktrees share this store. The agent gets a scratch path in its brief. Linux checks use `TMPDIR=/tmp` on a private tmpfs. The agent keeps its own run directory for temporary files.

Set `coldTimeoutMs` only with caches. Fleet uses it if any directory is empty or its last full pass used different inputs, including the base, script name, scope, targets or cache mapping. Otherwise it uses `timeoutMs`, also the fallback if you omit the cold timeout. A failed or partial check cannot mark a cache warm. Fleet trims idle caches toward a combined 20 GiB per box. Locks protect caches during checks.

## Choose how many runs fit

A **reservation** tells Fleet how much room to count for a new run. A **burst cap** limits the whole Linux run through systemd. Size the reservation for typical use and leave room under the cap for peaks.

For small runs, add this field at the top level of `USER/CONFIG/fleet.json`. Keep the enrolled `machines` array.

```json
{"runSize": {"cores": 1, "ramGb": 2}}
```

For larger runs on one machine, merge these fields into that machine's existing `machines[]` entry. Both size values must be positive finite numbers. RAM uses GiB. A CPU quota of `100%` equals one core. Give memory as a string in bytes or with a `K`, `M`, `G` or `T` suffix.

```json
{"runSize": {"cores": 4, "ramGb": 7}, "runCaps": {"cpuQuota": "600%", "memoryMax": "9G"}}
```

Fleet selects the two limits independently. Each package map uses its longest matching directory prefix under the registered origin.

1. For the reservation, Fleet tries `packageSizes`, machine `runSize`, then fleet `runSize`. With none of these, a matching `packageCaps` reserves its full cap. Otherwise Fleet uses **2 cores and 4 GiB**, reducing either dimension to fit explicit machine caps.
2. For the burst cap, Fleet tries `packageCaps`, then machine `runCaps`. Otherwise it counts how many runs of the reservation fit on the box, never more than its job slots. Each run gets an even share of 90% of total RAM, and can use its own cores plus the cores that many runs leave over. With no configured size, the cores are divided by the job slots too. With 4 cores and 7 GiB, a box with 16 cores and 30 GiB fits 3, so each run can reach 9 GiB, and 8 cores: its own 4 plus the 4 nobody reserved. Explicit reservations must fit both limits. The API example reserves 4 cores and 7 GiB and can reach 8 cores and 10 GiB.

Vitest sizes its workers from the cores it sees, including borrowed ones. Fleet therefore gives a capped builder's own Vitest runs the limit its checks already use: the smaller of whole cores and whole 2 GiB shares of the memory cap, and at least one. With 8 cores and 9 GiB that is 4 workers. The limit can override a script's own worker count, `--no-file-parallelism` included, so a suite whose files share state must keep them apart some other way.

### Estimate room from a reading

Use `fleet check box-1 --json` for `facts.load.load5` and `memPct` on the machine row. The short load display shows the one-minute reading. Admission uses the **five-minute average**. Fleet includes the proposed start and recent reservations until a reading covers five minutes since each start.

By default, projected load must stay at or below cores minus two and projected memory at or below 75%. An explicit size charges its core count against load. Without an explicit size, each start charges one load unit. Package caps still need room for the reserved cores and RAM. Fleet also checks free RAM.

For example, take 16 cores, 32 GiB, `load5` of 0, 4 GiB used and no pending starts. That leaves 14 load units and 20 GiB under the thresholds. For explicit sizes, divide each allowance by the corresponding size, round down and take the smaller count. Assume the caps fit.

| Explicit reservation | By load | By memory | New runs |
| --- | ---: | ---: | ---: |
| 1 core, 2 GiB | 14 | 10 | **10** |
| 2 cores, 4 GiB | 7 | 5 | **5** |
| 4 cores, 7 GiB | 3 | 2 | **2** |

Set `maxLoad`, `maxMemoryPct` or `maxLoadAgeSec` fleet-wide or override each on a machine. Fleet limits `maxLoad` to twice the cores. Memory accepts 0 to under 100%. Load readings expire after 180 seconds by default. Fleet tries to refresh stale load and refuses missing or stale readings. Run `fleet check` again if the box check is over 30 minutes old or shows trouble.

## Sync and prime the box

A read-only worktree audit can sync the base before the first build. Use an absolute coordinator path and a fresh slug for every run. Supply the brief on standard input. Choose `opus` or `sonnet` for worktrees.

```sh
bun TOOLS/Worker.ts opus --host box-1 --mode audit --worktree \
  --cwd "$HOME/Projects/web/apps/api" --slug api-audit \
  <<< 'Review request validation. Identify missing tests and give file paths.'
```

If you configured caches, prime each box after syncing it. Use the owner and repo name that matches exactly one registered origin.

```sh
fleet prime box-1 acme/web
fleet check box-1
```

Prime runs only checks with caches. It uses the box's `refs/fleet/synced` commit. To update that ref, sync the desired checkout again. Prime takes a lease and runs a capped, detached unit for each cached check. It needs bubblewrap and available room but no agent sign-in. Verify the printed commit, outcomes and times. Exit zero means every check passed. On failure, read the tail and the printed box log. If the connection drops, check for a still-running unit before repeating the command.

Read `check cache` sizes and `CI drift` warnings. Fleet compares synced workflows with its checks and prerequisites. Inspect any uncovered steps or partially read workflow. **CI never selects the checks.** Fleet warns about the deprecated `ciSplit` key and ignores it.

## Build and review the result

```sh
bun TOOLS/Worker.ts sonnet --host box-1 --mode build --worktree \
  --cwd "$HOME/Projects/web/apps/api" --slug api-validation \
  <<< 'Reject whitespace-only names. Add a regression test for that case.'
```

The package path selects the size before placement. The agent sees the entire checkout at its root and receives the task folder in its brief. Fleet captures the patch before running checks and applies it locally if it fits cleanly. Review the changes.

Check progress in another coordinator shell. Open `MEMORY/WORK/api-validation/` when the run finishes.

```sh
bun TOOLS/Worker.ts status api-validation
```

- `fleet-run.json` records the run ID, host, working directory and settings. A shared slug can also have `fleet-run-<lane>.json`.
- In `sonnet-result.json`, read `verdict`, `final_message` and any `reason`. Then read `checks_status` separately. A successful agent can leave failing checks.
- In `checks`, read rows with `source` equal to `fleet`. Inspect `command`, `outcome`, `exit` and any `tail`. A gated check can make another row `not-applicable`. Review `changed_scripts` if a root task calls package scripts the patch edits.

| Status | What to do |
| --- | --- |
| `pass` | Review the patch and applicable results. |
| `fail` | Fix a failure or inspect the timed-out script before increasing its budget. |
| `unknown` | Check for missing scripts, unsupported execution or lost results. This and `fail` block live publication. A missing status also blocks it when checks are configured. |
| `partial` | Inspect gaps and any flaky or pre-existing failures. A PR can open. Close the issue manually after verification. |

## Run a branch's checks without an agent

`checks` runs the declared checks on a box for the packages a worktree changed. Uncommitted and new files go along.

```sh
fleet checks --cwd ../tools-fix --base origin/main --host auto
```

| Exit | Meaning |
|---|---|
| 0 | Every check that applies ran and passed |
| 1 | A check failed or ran out of time |
| 2 | The command was wrong |
| 3 | Not judged. The line says why |

Every check starts from empty caches, so a saved result never stands in for a run. Editing a script, lockfile, workspace list or `turbo.json` gives exit 3, and CI has to judge it. So does a change no check covers. A failed check gives exit 1 even when something else was not judged. The box needs the same setup as for a build, a signed-in Claude account included. If the box drops out during a run, `fleet clean` removes what is left once it is back. A worktree holding an uncommitted credential file is refused before anything is sent. The run takes a lease and gives it back at the end, also after Ctrl+C.

## Run the supervisor

Use a standing clone with access to `origin/main`, separate from the checkout you run manual builds in: a manual build applies its patch to that working tree, and the next `--worktree` run refuses a checkout with uncommitted changes. Sign in to `gh`, `claude` and `codex` on the coordinator. Review by another model family is on by default, and Claude-built work is reviewed through `codex`; without it no PR opens. To run without review, set `"quality": {"<origin>": {"review": false}}`. Merge this block into `fleet-repos.json`. Here `repo` uses the GitHub name. Choose a poll interval from 60 to 300 seconds and a local digest time. Use `hold` for labels and `offLimits` for restricted paths.

```json
{
  "orchestrate": {
    "pollIntervalSec": 300,
    "digestAt": "18:00",
    "repos": [{"repo": "acme/web", "clone": "~/Projects/web",
               "hold": ["needs-owner"], "offLimits": ["ops"]}]
  }
}
```

Put the authorizing person's GitHub login in `USER/CONFIG/fleet-principal.json`. Fleet calls this person the principal.

```json
{"githubLogin": "acme-owner"}
```

Set GitHub permissions in `USER/CONFIG/fleet-policy.json`. This policy asks before pushing or opening a PR and disables merges.

```json
{"repos": {"acme/web": {"push": "ask", "open-pr": "ask", "merge": "off"}}}
```

Repo rules override `default` per action. Unset actions default to `off` except `close`, `open-issue` and `request-review`, which ask. `auto` allows an action through policy. Quality and review gates still apply.

Preview the queue. A dry poll fetches the clone and updates the local ledger. It places no workers and makes no GitHub writes.

```sh
fleet orchestrate poll --dry --repo acme/web
```

Read the queue and holds. The next command runs **one live pass**. It can place builds and write to GitHub. Later passes collect results.

```sh
fleet orchestrate run --repo acme/web --once
```

Start one supervisor per repo for repeated passes and model review of errors and escalations. Stop it with SIGTERM to the supervisor process to let the current pass finish.

```sh
fleet orchestrate supervise --repo acme/web
```

Each pass reports a computed **unit ceiling**. Fleet counts active work with a lease or pending launch. It then adds the runs that fit on eligible boxes using the first queued unit's size. Read the per-box load, free RAM, running count and room. Fleet checks each actual start against its own size. Add `--max-units 2` to `run` or `supervise` for an optional lower limit. It cannot create more room.

When all recorded build paths resolve to one configured package directory, Fleet passes that directory as `--cwd`. Mixed or unmatched paths fall back to the checkout root. After a systemd `oom-kill`, the live loop requests an exclusive retry. It keeps the applicable CPU quota and raises the memory limit to 90% of the box's RAM. It waits for conflicting leases to clear. A second OOM escalates the build. Quality jobs and reattached runs that already launched can overlap the retry.

### Handle decisions and escalations

Look under `MEMORY/STATE/fleet/` for `ledger.jsonl`, supervisor health and `digests/`. Read the latest supervisor report and the unit's last attempt. Check for hold labels, restricted paths or failing base CI before retrying.

```sh
fleet orchestrate questions
fleet orchestrate digest --force
```

Without `--force`, `digest` writes nothing before the configured `digestAt` time.

Use the printed ID and the principal's exact words from GitHub or Claude Code for a question. For a policy decision, the principal runs the decision command in their own terminal outside an agent session. Set `DECISION` to `yes` or `no`. Use only the command that fits the request.

```sh
fleet orchestrate answer "$ID" "$WORDS"
fleet policy decide "$ID" "$DECISION"
```

After fixing the cause, set `UNIT` to the ledger key of a parked or escalated unit. Retry preserves the attempts and resets the failure count. It grants no approval.

```sh
fleet orchestrate retry "$UNIT" --reason "Restored the missing test dependency"
```

See [Orchestrator](../../FLEET/ORCHESTRATOR.md) for the full decision rules.
