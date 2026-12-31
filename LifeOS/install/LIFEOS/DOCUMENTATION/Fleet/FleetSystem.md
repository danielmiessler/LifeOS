---
convention: lifeos-freshness-v1
version: 1.0.6.1
---

# Fleet

Start with the [Fleet guide](FleetGuide.md) to enroll a box, run a worker and read the results.

Fleet is the one system for the principal's own machines. You enroll a machine once, Fleet proves its SSH is key-only, reads what the hardware can do, and from then on that machine serves local inference, batch jobs, or both. The status line shows the whole fleet as one FL section.

Fleet replaced two systems on 2026-11-06: Hydra, which ran batch jobs on SSH heads listed by hand, and the local inference lane's host list. Both knew about the same boxes from two hand-typed files.

**State:** building. Code: `LIFEOS/FLEET/`.

## The pieces

| Piece | What it is |
|---|---|
| Roster | One USER file (`USER/CONFIG/fleet.json`) naming each machine, its SSH alias, its OS and that it is owned, plus the model aliases the local lane resolves. Written only by `fleet enroll`, `fleet remove` and `fleet alias` |
| Check | One SSH command per machine that reads the OS, chip, cores, RAM, GPU, job tools, the harness CLIs (Claude Code, Codex, Antigravity) and their logins, whether the job sandbox confines, whether codex's own sandbox confines, whether skiffs can launch (Lima, plus QEMU and /dev/kvm on Linux), and any private LifeOS install sitting in the machine's home; the coordinator asks each model server over HTTP what it holds. The result is `MEMORY/STATE/fleet/check.json`, rewritten on every check |
| Capabilities | Derived from the check, never typed: **inference** for an Apple Silicon Mac, a DGX Spark or an NVIDIA box whose model server returned a real answer; **jobs** for a machine with the job tools and a non-root login; **sandbox**, a capability of its own, where the job sandbox confines a run, needed only by a job that asks for it; **slots** from cores and RAM |
| Job loop | Hydra's SSH loop, moved here unchanged: a job is an adapter (unit list, payload, bundle, local player, recorder); units play in the job's own sandbox on each machine under that machine's own logins, fall back to local on any fault, and leave nothing behind |
| Local lane | `LIFEOS/TOOLS/LocalModel.ts` reads Fleet's inference machines; it still runs only when the principal says to and never leaves the home network |
| Worker lanes | `Worker.ts astra --host <machine\|auto>` runs a codex worker on a fleet machine while the run's files and record stay on the coordinator (`lib/worker.ts`, `jobs/worker-play.ts`); where the machine has Rex, `jobs/rex-view.ts` shows the run there in its own session, which the view ends itself 10 minutes after the run (or when its tab is closed), and the run never depends on it |
| Rex server | Rex is Fleet's main session layer, and it is optional. Where the coordinator runs [Rex](https://www.superlogical.com/rex), the official install carries a Rex server on every machine Rex builds for (`rex-server`), `fleet check` reads it like any other piece, and `rex -S <machine>` opens, watches and drives sessions there over the same key-only SSH. No job, worker run, skiff or check depends on it (§ Rex, the session layer) |
| Skiffs | Throwaway Linux VMs a ship launches for one job (Lima: Apple's hypervisor on a Mac, QEMU/KVM on Linux). Each machine keeps one stopped `skiff-base` with no host folders mounted; `fleet skiff run` clones it, runs one command inside, hands back the output and exit code, and strikes the clone on every exit path. `--in <file>` becomes the command's standard input and goes nowhere else. Each run writes a labelled launch row and a strike row to Replay; the label is `--label` or the command's program name, never its arguments (`lib/skiff.ts`) |
| Sign-in | `fleet signin <name…>` starts each machine's own Claude sign-in and prints its link; after the principal approves, `fleet signin <name> --code <code>` finishes it on that machine, which writes its own token file (0600) and answers one test job. The token never crosses SSH or reaches the coordinator's output, and the self machine is refused (`lib/signin.ts`) |
| Trouble | Every check also reads memory pressure (macOS's pressure level, Linux's pressure-stall shares), how long work waits for the CPU or disk, and free disk under the job root. A machine where work is stalling, or that is almost out of disk, is **in trouble**: it takes no new job unit, worker run or skiff until a later check reads it clear, while runs already there finish and inference calls still reach it. A machine that is only busy is not in trouble. `fleet check` prints it first, Pulse's fleet page opens with one notice naming each such machine and marks its row, the status line draws its dot red with what it is short of, and Replay gets an info row when it starts and clears (`lib/probe.ts` deriveTrouble) |
| Placement preference | `fleet prefer <name> prefer|normal|less|manual` sets how `--host auto` treats a machine: preferred ones first while they have room, less-often ones only when no other has room, manual-only ones only when named (and never for batch units) |
| Official install | One versioned list of every piece a machine carries by our hand (`lib/manifest.ts`, printed by `fleet manifest`): each piece has a tier, a version policy, a check and an install step. `fleet enroll`, `fleet install <name>` and the nightly `fleet patch` bring a machine to it. Live checks decide what a machine has, never the record the installer leaves there, and `fleet list` names each piece that is missing with the step it needs |
| One actuator | Interceptor is the fleet's one computer-use and browser-driving system. The install carries no vendor computer-use piece, and its `one-actuator` piece keeps OpenAI's bundled computer-use and browser plugins disabled in each machine's Codex config, since the Codex screen app writes them enabled wherever it is installed. Fleet machines carry Interceptor's browser install; its macOS bridge for native apps needs a privacy grant clicked at a Mac's screen, so native-app work stays on the coordinator |
| Test browser | Every machine with a build carries Interceptor and Chrome for Testing in its login's own space, with no root step (`lib/browser.ts`). The browser runs only while a page check runs: `Viewport.ts <verb> --host <machine>` starts it headless on a profile that is never signed in, reaches the coordinator's Pulse through a forward held for that run, and stops it when the run ends. A run that finds a piece missing runs `fleet install` and tries once more. A Mac neither publisher builds for (an Intel Mac) keeps a stopped `browser-base` VM built from the same pinned pieces, and each page check there runs in a skiff cloned from it, struck afterwards `--host fleet`, or `INTERCEPTOR_VIEWPORT_HOST=fleet` in a run's environment, sends a check to whichever machine is free, and a Viewport run a scheduled job started goes there by itself; Bunker's unattended page checks run this way, so nothing unattended uses the coordinator's test window (ISC-266). |

## Rex, the session layer

Fleet has one protocol that work depends on, and it is SSH. Enrollment, the check, the job loop, worker lanes, skiffs, installs and sign-ins all run over a machine's key-only SSH login. Two things sit beside it. The local lane speaks HTTP to each model server, because that is what a model server speaks. And Rex rides on top of SSH as the session layer: how a person opens a terminal on a machine, watches a run there and comes back to it later.

**Rex is the main system for that, and it is never required.** When the coordinator runs [Rex](https://www.superlogical.com/rex), the Rex server is a piece of the official install (`rex-server`), installed with no root step by the one path that fits each machine:

| Machine | How it gets the server |
|---|---|
| Linux that already has `rex` | `rex server install` runs there. It enables the login's `rex.socket` unit and lingering, so the server survives a logout and a restart |
| Linux with no `rex` | The coordinator runs Rex's own installer against the machine's Fleet SSH alias, which puts `rex` in `~/.local/bin` and then does the same |
| Apple Silicon Mac | The coordinator ships its own signed server bundle to `~/.local/opt/rex`, linked as `~/.local/bin/rex`. The server starts on the first SSH connection |
| Intel Mac | Nothing. Rex publishes no build for it, so the piece does not apply there |

**On the tailnet, the way Rex documents it.** Each server also joins the tailnet through Rex's own built-in Tailscale (the `rex-tailnet` piece, ISA ISC-1560). The machine needs no Tailscale install. Its node is named `<fleet name>-rex`, and only the node's owner is let in, which is Rex's default. On Linux, Fleet runs `rex server install -- --tailscale --tailscale-hostname <name>-rex`, so the systemd unit starts the server with Tailscale on. A Mac has no Rex service install, so every `fleet install` and nightly `fleet patch` turns the node back on with `rex server tailscale on --hostname <name>-rex`; the node keeps its enrolled identity, so this needs no new sign-in. A node's first start waits on the principal's Tailscale sign-in: the piece reads blocked and names the link (`rex server status` prints it too). No auth key is made, because a key on a fleet machine would be a secret leaving the coordinator. Once the node runs, Fleet puts its address `https://<name>-rex.<tailnet>.ts.net` first on the machine's host in Rex's own host list (ISC-1561). That is the home's list, which every Rex client of the principal's reads, so the phone and the Mac app reach the machine as the CLI does.

The check reads the piece current only where the server would come back by itself: on Linux the unit must be enabled and lingering on. A server someone started by hand reads missing, `fleet check` and `fleet list` name it, the status line draws that machine amber, and the nightly `fleet patch` puts it right. After an install the coordinator's `rex hosts` names the machine by its fleet name, so `rex -S <name>` reaches it. The Rex app for Mac does not yet show hosts from that list (reported to Rex, deferred), so the fleet machines are also written to the app's own host list (`RexSync.servers`, ISC-237); that one step leaves the official path, for that reason, until Rex fixes it. A worker run on a machine shows under that machine as a row of its group, named like a row on the coordinator (ISC-1558, ISC-1559).

**Using something else.** Fleet reads whether the coordinator has `rex` each time it checks, and there is no setting to keep. If the coordinator has no `rex` executable, the piece applies to no machine, no machine reads behind for it, and every job, worker run and skiff runs exactly as it does with Rex. Pulse's fleet page shows what each machine is doing either way. A session layer of your own on the machines is yours to install; Fleet neither needs it nor removes it.

## Enrollment

```
fleet enroll <name> --ssh <alias> --owned
```

Enrollment refuses, and writes nothing, unless all of this holds:

1. Our key logs in.
2. With public-key auth withheld, the server offers no password or keyboard-interactive login.
3. The alias does not log in as root, because Fleet never runs units as root.
4. The principal marked the machine owned.

Root login by key is fine (2026-11-26): a machine our keys can also open as `root` enrolls through its non-root login.

Then the check runs once with a real model-server answer, and the machine joins the roster. A machine that later loses a capability is shown degraded with the reason and stops getting that work at once; it stays enrolled.

### The desk machine

```
fleet enroll <name> --self --owned
```

The coordinator, the machine the principal works at, can join as the one **self** machine. Fleet reaches it with local commands, so there is no SSH and nothing to enable. It is in the fleet so its load shows beside the others, but it is the principal's own computer, so it takes jobs only while the principal is away from it: its `jobs` capability is on only after keyboard and mouse have been idle 15 minutes. `fleet run` plays on it only through its local slots, never as an SSH head; without `--local`, the local count comes from that capability, and each local slot re-reads the idle time before taking a unit and waits while the principal is back at the desk (a unit already playing finishes). Passing `--local N` is the principal's word and skips the wait. The local lane never sends it a turn, and `fleet patch` leaves it alone. Its status line row reads `in use` while the principal is at it.

## How a job runs

```
fleet check → jobs-capable machines → payload built here → tree copied once per machine → unit plays in the job's sandbox → result line back → checkpoint + Replay
```

The payload rule, the sandbox and the no-credential rule are Hydra's, unchanged: no `.env`, credential-named file or USER or MEMORY path ever leaves the coordinator, and each machine uses its own model logins.

## How a worker lane runs remotely

```
pick a machine → task folder copied (no .git, no credential files) → codex runs there under its own login → events stream back → changes come home → run folder removed
```

`bun LIFEOS/TOOLS/Worker.ts <sol|astra|opus|sonnet> --host <machine|auto> --cwd <dir>` hands the codex child (for opus and sonnet, the Claude Code child) to a fleet machine. A machine qualifies when its last check is fresh, it is reachable, takes jobs, and has codex installed, signed in on that machine (`codex login --device-auth`) and able to sandbox a command (`codex sandbox` runs; on Linux that needs bubblewrap, which Ubuntu 24.04 refuses to a non-root user until an AppArmor profile allows it). For an opus or sonnet run it needs instead Claude Code installed and signed in (`fleet signin`) and an OS sandbox: sandbox-exec on macOS, a bubblewrap that runs on Linux. `auto` (Fleet ISA ISC-246) takes, among the machines that qualify and have room for one more run, the one with the fewest runs already placed on it, then the most room: free cores and memory from the last check, less two cores and 4 GB for each run placed since. The pick is a lease in `MEMORY/STATE/fleet/leases.json`, taken under a lock with the run's own process id and given back when it exits, so runs that start together spread across idle machines instead of all landing on one (ISC-247). A refusal names every machine and why. On the machine the codex child runs on a permissions profile made for that run, built there from the machine's own paths (ISC-1118): a read-only run writes only its own temp folder, a build writes its copy of the task folder, neither reads the machine's credential stores or dotenv files, and the network is off unless the run was started with `--net local`, which gives it loopback and nothing else. The run does not start until one command under that profile shows it is in force (ISC-1119).

Only the named task folder travels, as tar over the same key-only SSH: `.git` at any depth and every credential-named or USER or MEMORY path stay here, by the same rule job payloads use, and a folder that is or holds a private LifeOS tree is refused outright. The brief goes as a file and the box's scratch codex home links the box's own login, so nothing is copied from here. The SSH connection is the run's lifeline: when it closes, codex's whole process group on the box is killed, and a run whose coordinator never comes back removes itself after a minute. After a build run, files written there come home through scratch, each placed by Fleet's code with no link or file anywhere in its path, and files that were sent and are gone there are removed here; links never come back. The run's Replay `worker-run` row names the machine. The Google lanes refuse `--host`, since their API key never leaves the coordinator.

## Heavy commands from a busy Mac

`bun LIFEOS/TOOLS/MachineLoad.ts heavy -- <command>` is the one door for a heavy step (a test suite, a build, a scan). Fleet is the default, not the overflow (ISA ISC-1545): whatever the Mac's load, it offers the command to Fleet first (ISA F30), after one cheap look that a machine can take one: `auto` picks a machine for the `command` runner (jobs-capable, bun, an OS sandbox), the command's git checkout goes there as git's own list of tracked and unignored files minus every path `stayReason` keeps (so `.env`, `node_modules` and credential-named files never travel), and the command runs inside the same deny-by-default sandbox Claude runs use (`jobs/command-play.ts`, with bun's packages installed there first when the checkout has a bun lockfile). Output streams back as it runs, the exit code is the command's own, and the run holds a `command` lease and a `job` use row, so the status line's FLEET chip shows it. `heavy --fleet` sends it the same way on a Mac with room.

When Fleet cannot take it (no machine qualifies, the folder is a private tree or not a git checkout, staging fails, the connection drops before the command starts), it runs here at once at macOS background priority, and one line on stderr says why.

One private tree may leave, for one command (ISA ISC-1506..1509): a `bun test` run inside the LifeOS system tree (`~/.claude`) goes to a macOS machine as a copy of its tracked code minus MEMORY, the USER link and every credential-named file, and the run folder is removed when it ends. Committed files passed the repo's pre-commit gitleaks scan; an uncommitted file holding a secret-shaped value stays here. Because the copy has no USER or MEMORY, a run that fails or skips a test there is run again here in full, and that result is the one returned. Nothing under the USER tree ever leaves.

Three more doors lead the same way (ISA ISC-1540, ISC-1541, ISC-1543). On a Mac with room, `heavy` that finds both local heavy slots taken offers Fleet once before it waits. With memory over and Fleet unable to take it, `heavy` waits for memory to recover and runs then, exiting 4 only at `--max` with a request to run it again. And while the Mac is busy, a codex worker run (`Worker.ts astra|sol`) given a `--cwd` outside the private trees and no `--host` goes to `--host auto` when a machine qualifies right then.

```
heavy → busy? → git list minus stayReason → auto (command runner) → sandboxed run there → output and exit code back
```

## Harness work on machines

The coordinator is the one place that holds the private trees, the secrets and the scheduler. A machine holds harness CLIs and logins it made itself, and work reaches it as a task folder and leaves as a result, the way the codex worker lane already runs. So every machine can be the same, current and free of conflicts without anything to sync: there is one writer.

| Harness | On a machine today |
|---|---|
| Codex | Worker lanes run there under the machine's own login (above) |
| Claude Code | Use `fleet patch` to update installed copies. A run needs the machine's own token, minted there with `claude setup-token` into the file the check reads. The worker lane is not built yet |
| Antigravity | The check reports installation status. There is no Antigravity worker lane yet |

`fleet list` prints each machine's harness CLIs with their versions and, for Claude Code and Codex, whether each is signed in. It also names any private LifeOS install found as a folder at the places the installers put one in a machine's home: only the coordinator should carry one, and a copy on a machine is stale the day after it lands, since nothing updates it (ISA F16).

## What each ship is doing

`lib/activity.ts` reads, in one SSH round trip, what a ship is running right now, whoever started it: `Worker.ts --host`, the job loop, a skiff, the local lane, or plain SSH. It returns each busy or recognised process as a kind (training, labelling, inference, agent, tool, vm, skiff, other), a short label and its share of the machine, plus the ship's mode: idle, on the ship, in skiffs, or both. A label is never built from a process's arguments: it is the recognised program and verb (`yolo train`, `ollama`, `codex`), or an unknown program's basename. VM CPU counts as skiff work only for skiff instances, so a long-lived VM such as a long-running service reads as ship work. GPU use comes from `nvidia-smi` on Linux and the IOAccelerator's own utilisation on a Mac, because training on a Mac runs on its GPU at a few percent CPU. Whose memory a GPU uses is a fact of the check (`facts.gpu.unified`, ISA ISC-96), never worked out by comparing sizes. Each job is marked a GPU job or a CPU job: on Linux exactly the processes `nvidia-smi` lists on the GPU, on a Mac (which cannot list them without root) a training, labelling or inference job while the GPU is 20% or more busy, marked inferred (ISA ISC-94). /fleet draws CPU work teal and GPU work purple. Pulse's /fleet page reads it every 30 s and keeps a two-hour trail and a day of ship jobs (ISA F13).

## Which session is using which machine

The activity read sees processes, not who started them, so every launcher on the coordinator also writes a session-use row (`lib/use.ts`, ISA F27): a worker run with `--host`, a skiff run, a batch job's heads and a browser check on a fleet machine each record the Claude session that started it (`CLAUDE_CODE_SESSION_ID`, which subagents inherit), the machine, the kind and a short safe label, as one file under `MEMORY/STATE/fleet/use/<session>/`, removed when the run ends; a run no session started is recorded as `unattended` (ISA ISC-1550). A reader drops a row whose holder process is gone or that is over six hours old. The rows sit apart from the placement leases, so they never change where a run lands. The status line reads them for its session: a FLEET chip on the SESSION row beside UC, ultrathink and the parallel level (`🖥 FLEET host-a astra 3m · host-b skiff 1m`, short `🖥2`), and in the Fleet area the session's machines have their names on the chip's blue and their header dot drawn `◉`. Typing `f` among a request's shortcut words (`uc ut p3 f`) shows the chip before any run starts (Router ISA R425).

## What is out on the fleet

The use rows are the one answer to "what did this Mac send to the fleet, and is it still out" (ISA F31). Every launcher writes one for the life of its run, whoever started it: a run no Claude session started (a scheduled job, a bare CLI call) is recorded under the session name `unattended`. `allUse()` in `lib/use.ts` returns every live row of every session, read-only and with no lock, and every surface reads it:

| Surface | What it shows |
|---|---|
| Status line, Fleet area | Each machine's RUNNING NOW names the runs placed on it first, in the FLEET blue and bold for this session's: a worker as its lane and slug (`astra fix-tests 2m`), anything else as its kind and label (`job bun 14s`). The header leads with `N runs out`. A machine with a run out never reads `Idle` |
| Status line, SESSION row | The FLEET chip, for this session's own runs (above) |
| Pulse, /fleet | The same rows as `placed` in `/api/fleet`, listed on each machine and counted in Running now |
| Rex sidebar | Each fleet machine that runs Rex is a host in the Rex app, and its worker runs sit under it as they do on the coordinator: one group named for the machine, a tab per run, each labelled with the state light and the run's name, never the model, and wearing the mark of the program it runs, since the pane reports that program (`codex`, `claude-code`) to Rex as its status app (ISA ISC-237, ISC-1558, ISC-1559, ISC-1562; `jobs/rex-view.ts`) |
| The record | A `worker-run` row per worker run, and a Fleet `command-run` event per heavy command that reached a machine, with its machine, label, seconds and exit code |

The process read (§ What each ship is doing) stays for what Fleet did not place: training someone started over SSH, a long-lived VM, a model server. It is laid under the placed runs and never stands in for them, because it is up to a minute old and lists only processes it recognises; a worker's own agent process is the run, so it is named once. Every write and removal of a use row touches `MEMORY/STATE/fleet/use/all.wake`, a wake input of the status line, so a run starting in any session shows in every session's status line on its next draw.

## Daily updates

On macOS it runs `brew update` and `brew upgrade` as the login, then installs each macOS update that needs no restart through `sudo -n softwareupdate`. On Linux it runs `apt-get upgrade` through `sudo -n`. On both it then brings the harness CLIs the machine already has in bun's global store (Claude Code, Codex) to the newest release at least 24 hours old, and installs neither on a machine that lacks it. Where sudo needs a password, the machine is reported blocked with the count waiting, and on Linux with whether unattended-upgrades is on. It never restarts a machine: updates that need one are counted as pending and reported. Each machine's result is one Replay row: medium for a failure, an unreachable machine or an owed restart, low when blocked, info when clean.

## Security

- Owned hardware on the home network only; cloud machines are out of scope.
- Key-only SSH, never a unit run as root (a machine our keys can also open as root enrolls through its non-root login).
- No credential is copied to a machine; a worker lane uses the box's own codex login.
- No machine but the coordinator holds a private LifeOS install or a standing checkout of the private trees; the check reports one on every pass. The one exception is a heavy `bun test` run folder holding the system-tree code (never USER or MEMORY), which exists only while that run does (ISA ISC-1506).
- No host name, address or user name in Fleet's code or this doc; they live in the roster and the principal's SSH config.

## How it connects

| Neighbor | Connection |
|---|---|
| Router | The local side lane (PREFERENCES § Model selection: local only on the principal's word) runs on Fleet's inference machines |
| Gauntlet | Ship runs its cells on Fleet's jobs machines |
| Status line | The FL section reads Fleet's check: a Fleet header, then one row per machine. Each up row shows its load, CPU, live GPU use, memory (GB in use over installed) and GPU memory (what the GPU holds over what it can reach; `N/A` with no GPU), from a light read Fleet runs every minute. The row ends in RUNNING NOW, which says what Pulse's /fleet page says: each native job by its label and age, teal on the CPU and purple with a `gpu` tag on the GPU, skiffs out in the warm colour, a loaded model, or `Idle`. The header opens with Pulse's own line, `N native jobs · M skiffs out`. Both come from the sample Pulse already keeps, so the two never disagree; the status line reads the ships itself only when Pulse does not answer. Model counts and job slots are on the Pulse page, not here (ISA ISC-96..108) |
| Replay | Every enrollment, removal, capability change, unit result and machine-down writes a row through `writeEvent()` |
| Vigil | A machine down, degraded or refused at enrollment is a medium event |
| Workflows | The nightly `fleet-deep-check` definition runs `fleet patch` then the deep check; any other scheduled run is a Workflows definition too, and Fleet adds no scheduler |

## Commands

```sh
fleet enroll <name> --ssh <alias> --owned
fleet enroll <name> --self --owned
fleet remove <name>
fleet list [--json]
fleet check [<name>] [--deep] [--json]
fleet alias [<short> [<tag>]]
fleet patch [<name>] [--json]
fleet clean
fleet run <adapter.ts> [--local N] [args]
fleet report --run <log.jsonl>
fleet skiff base <name>
fleet skiff run <name> [--in <file>] [--label <job>] -- <command...>
fleet skiff list|strike <name> [--all]
fleet signin <name...>
fleet signin <name> --code <code>
```

`fleet` is `bun LIFEOS/FLEET/Fleet.ts`.