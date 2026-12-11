---
name: Vitals
evals:
  manual:
    reason: "a live performance diagnosis must be checked against the actual Mac state and the reported symptom"
    falsifier: "the reviewer finds a reported bottleneck absent from collected evidence or a diagnosis that does not address the supplied symptom"
metadata:
  short-description: "Diagnose macOS CPU, GPU, memory, thermal, disk and startup pressure read-only, and clean out unused apps and leftovers behind an approved plan."
version: 1.0.2.1
description: "macOS performance diagnostics via a read-only CLI (CPU/GPU/memory hogs, throttling, swap, disk) and an approval-gated cleanup of unused apps and their leftovers. USE WHEN mac slow, system slow, what's slowing down my mac, computer is slow, what's eating CPU, CPU usage, GPU usage, what's using the GPU, memory pressure, RAM usage, swap, runaway process, fans loud, mac running hot, thermal throttling, system health, check my mac, how's my system running, top processes, energy hogs, activity monitor, startup items, launch agents load, system taxed, mac cleanup, clean up my mac, unused apps, apps I never use, uninstall leftovers, remove an app completely, junk in privacy permissions, stale login items. NOT FOR network/wifi, deployed-app health, or security scanning."
---

# Vitals

macOS health in two parts. Performance inspection is read-only: a deterministic CLI gathers the numbers and `Interpretation.md` turns them into a diagnosis instead of a data dump. Cleanup finds what the Mac no longer uses and removes it behind a plan the operator approves.

`Tools/Vitals.ts` is read-only by contract: it never kills, renices, unloads, or writes system state, and the diagnosis intents only recommend. `Tools/Cleanup.ts` is the one path that changes the machine, and only for plan items the operator approved, moved to quarantine where one command restores them.

The CLI is `bun ~/.claude/skills/Vitals/Tools/Vitals.ts <subcommand>`, with subcommands `check` (fast snapshot, under 1s), `hogs` (live per-process CPU/energy, ~3s), `gpu`, `memory`, `disk`, `thermal`, `startup` and `full` (everything, ~4s), plus the flags `--json` and `--top N`. Each intent's Tool contract names the calls it uses. Cleanup's CLI is `bun ~/.claude/skills/Vitals/Tools/Cleanup.ts <audit|plan|pick|approve|apply|restore|purge>` (`Tools/Cleanup.help.md`).

## Ideal State

- Every report is a diagnosis judged against `Interpretation.md`, verdict or culprit first, never a raw dump of numbers.
- When the operator names a symptom (a stuttering mouse cursor, loud fans, a lagging app), the report says which finding explains it, or says plainly that none of the collected evidence does.
- Normal macOS behavior that looks alarming (cache-filled memory, `kernel_task` cooling, Spotlight indexing) is named as normal, so the operator never chases a ghost.
- Nothing on the machine changes without the operator approving that item: a diagnosis offers each remediation as a specific command or setting, and Cleanup removes only approved plan items, into quarantine.
- The default path needs no sudo; the sudo leg runs only with the operator's consent.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **HealthCheck** | "how's my system", "check my mac", "system health" | `Intents/HealthCheck.md` |
| **FindCulprit** | "mac is slow", "what's eating CPU/GPU/memory", "fans loud" | `Intents/FindCulprit.md` |
| **DeepDiagnosis** | "full diagnosis", "deep check", chronic/recurring slowness | `Intents/DeepDiagnosis.md` |
| **Cleanup** | "mac cleanup", "clean up this mac", "apps I never use", "uninstall leftovers", "junk in privacy permissions" | `Intents/Cleanup.md` |

| File | Read when |
|------|-----------|
| `Interpretation.md` | a diagnosis intent: thresholds, known-process table, diagnosis shape |
| `Tools/Cleanup.help.md` | Cleanup: every subcommand and flag, the plan groups, what the audit does not cover |

## Data & Config

User customizations at `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Vitals/` (`configRoot` is `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`) override the defaults when that directory exists. Cleanup reads its optional `Cleanup.json` there: a keep list, extra places to search for references to an app, a file of declared software, and focus-time sources.

## Gotchas

- **`top`'s first sample is garbage**: its CPU% is cumulative since boot. The tool runs `-l 2` and parses the second sample, so keep that even though it costs ~3s.
- **`ps -m` does not reliably sort by memory** on modern macOS. A live probe listed a larger process below a smaller one, so the tool sorts in code; keep it that way.
- **`top -l` truncates command names** (~16 chars) regardless of COLUMNS in logging mode. Use the PID to identify the full process (`ps -p <pid> -o comm=`).
- **GPU via `ioreg -c IOAccelerator` works without sudo on Apple Silicon** (`Device Utilization %` in PerformanceStatistics) but is not guaranteed on every GPU. The tool degrades to an explicit unavailable-message, never a silent blank.
- **The past is in PegWatch's log, and this tool only sees now.** "Why was it slow an hour ago" is answered from `LIFEOS/MEMORY/OBSERVABILITY/pegwatch.jsonl` (one line every five minutes: CPU, GPU, load per core, launch rate, and on a peg the cause by process family) and `bun LIFEOS/VIGIL/Vigil.ts list --source pegwatch`. A load average far above the core count with the CPU under 90% is still an overload.
- **`pmset -g therm` may not report `CPU_Speed_Limit` on desktops**. `thermalInfo()` in `Tools/Vitals.ts` treats a missing key as not-throttled rather than erroring; no desktop reproduction is recorded.

## Examples

**Example 1: Something feels slow**
```
User: "My Mac is dragging, what's going on?"
→ FindCulprit intent
→ A named culprit with two evidence classes and a recommended action awaiting approval
```

**Example 2: Routine check**
```
User: "How's my system doing?"
→ HealthCheck intent
→ A one-screen 🟢/🟡/🔴 verdict with per-subsystem lines, abnormalities flagged against thresholds
```

**Example 4: Years of unused apps**
```
User: "Find the apps I never use and clean them out of the system."
→ Cleanup intent
→ An evidence-backed plan of unused apps and leftovers, nothing changed until items are approved, every removal restorable from quarantine
```

**Example 3: Fans blasting**
```
User: "Why are my fans so loud?"
→ FindCulprit intent
→ When `kernel_task` tops the list, the report names the thermal cause behind the cooling response, not the process
```
