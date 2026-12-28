# LifeOS Hook System

> **Lifecycle event handlers that extend Claude Code with voice, memory, classifier routing, and integrity checks.**

This document is the authoritative reference for LifeOS's hook system. When modifying any hook, update both the hook's inline documentation AND this README.

*The public command registry and configuration example reflect the generated release manifest.*

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Hook Lifecycle Events](#hook-lifecycle-events)
3. [Hook Registry](#hook-registry)
4. [Inter-Hook Dependencies](#inter-hook-dependencies)
5. [Data Flow Diagrams](#data-flow-diagrams)
6. [Shared Libraries](#shared-libraries)
7. [Configuration](#configuration)
8. [Documentation Standards](#documentation-standards)
9. [Maintenance Checklist](#maintenance-checklist)
10. [Migration Notes](#migration-notes)

---

## Architecture Overview

Hooks are TypeScript scripts that execute at specific lifecycle events in Claude Code. They enable:

- **Event nudges**: `AlgorithmNudge` fires bounded, deterministic questions at answerable moments (skill USE WHEN matches, depth directives, run state) — the mode/tier classifier (`TheRouter`) and the MINIMAL/NATIVE/ALGORITHM modes were retired 2026-07-11
- **Voice feedback**: a finished turn's line, spoken only when it matters (a blocker, a failure, a run over a minute, a turn that finished in a tab not in front)
- **Memory capture**: session summaries, work tracking, learnings, relationship notes
- **Security**: native `permissions.deny` and `ask` rules in `settings.json` (including the `.env` read rules), git's own `pre-commit` leak scan and `pre-push` visibility check, and the Security Protocol in the system prompt. No command hook guards a tool call except `TextingGuard`, which the Relay bridge arms for text sessions
- **Context injection**: identity, dynamic context, post-compaction restoration

### Function hooks (LifeOSHooks) — the in-process half

Since 2026-09-05 the hook system has two halves. The command hooks below are the out-of-process half. The in-process half is one Claude Code plugin, `skills/LifeOSHooks`, loaded once per interactive session by the function-hook runtime (`CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` in the settings `env` block). It draws nothing in the answer block (the banner is the model's own first line; the ⚙️ ledger is logged and 🧠/🩺 are statusline chips), draws only the ISA chip in the band above the prompt (agents, workflows and shells are Claude Code's own since 2026-10-11), pins the ascent strip, injects the Security Protocol and a data-class ceiling into every subagent brief, and redacts pasted secrets (below). The per-result data tag and the taint mark were retired 2026-10-24 with `TaintGuard`: Claude Code has no native taint tracking, so the Security Protocol governs outside content.

**Two things the plugin does that no command hook could (since 2026-09-05, from Ray Amjad's function-hooks video).** A WebFetch of an X status or YouTube URL is answered by the plugin in the tool's own shape (the `social-platform skill` reader, `fabric -y`) and the WebFetch tool never runs, which turns PREFERENCES § X reads into a route. A pasted secret, or one a tool READS (Bash stdout, a Read, a WebFetch body; ISC-49, 2026-09-07), is replaced by a `[REDACTED-SECRET-…]` tag before the model sees it and swapped back for Bash, WebFetch, Write and Edit; the one on-disk row the hook cannot reach is the engine's `queue-operation` enqueue row, written before any hook runs.

**Model calls without a subprocess (unit B, 2026-09-05).** PromptProcessing (session naming) used to spawn a whole `claude` process through Inference.ts for one small completion. It is now split into `plan()` and `finish()` in its own file: in an armed session `HookBridge prompt-after` (`prompt-context` for a module older than F16) / `turn-complete` run the plan, the plugin runs the completion in-process on the session's client, and `HookBridge model-result` runs the finish. The native path is plan → Inference → finish in one process, unchanged. SatisfactionCapture runs in the same prompt-after child (prompt-context before F16) and LastResponseCache inside turn-complete; all four native registrations stay and fast-exit on their own composer cap (`composerCovers(sid, "<Composer>")`, public issue #2822) or on `hookCovers(sid, "turn-complete")` (LastResponseCache gained theirs a few hours after the unit: it had none).

**The band and the statusline split (unit E, 2026-09-05).** The plugin draws a band above the prompt: the session's ascent chip and ISA progress, the live agent roster with elapsed time, and the nudges as numbered hotkey buttons whose press submits the matching prompt. `LIFEOS_StatusLine.sh` reads the same stamp the command hooks read (`_FH_ARMED`) and drops its agents roster and 🧠/🎤 chip line for an armed session (the ascent chip left the statusline entirely on 2026-09-21; the band is its only home); everything with no engine source (weather, state scores, effort, versions, context, usage, email, quote) stays in bash. Voice speaks from `turn.complete` through `HookBridge turn-complete` → `VoiceCompletion.speakAnswer()`.

**Standing rules as hooks (unit F7, 2026-09-05).** Rules a hook can check leave the prompt: the plugin refuses `npm`/`npx`, naming the `bun`/`bunx` form to run instead, and refuses a sweeping `git add -A`/`commit -a` in the private trees. The sweep continues rule by rule (next: `String.replace` inside a `bun -e` edit, `--no-verify`, `claude --bare`).

**Split by capability, not preference.** A function hook owns what needs to draw, ask, remember within a session, call the model cheaply, see MCP calls, or run in a guaranteed order. A command hook owns events the plugin cannot see (SessionEnd, TaskCreated, ConfigChange, StopFailure), the Bash rewrites (`BashRewrite`: the rm guard, rtk, the background-priority yield and the heavy-command route to Fleet, since auto mode refuses a command a function hook changed) and the one remaining security boundary that is a hook, `TextingGuard` (Relay's text interface, registered by the Relay bridge per text session). `PublicPushGate` and the `Safety` PermissionRequest leg were deleted 2026-10-24; git's `pre-push` hook and native permission rules replaced them.

**The stamp.** At `session.start` the plugin writes `MEMORY/STATE/function-hooks/<session>.json` through `LIFEOS/TOOLS/HookBridge.ts`. `hooks/lib/function-hooks.ts#hookDrawn(sessionId)` reads it (7-day TTL, `STAMP_TTL_MS`). A stamp the bridge does not acknowledge is re-sent on each prompt until it is (public issue #2798, @glitchking1337). Five command hooks check it and go quiet on the thing the plugin now does — `MemoryTurnStart` (hands the 🧠/🩺 lines to the plugin through a per-session file instead of the model), `PostToolObserver` (skips the ⚙️ echo block), `ISASync` (skips the ascent-strip echo block), `FormatGate` (stops requiring the banner and the 🧠/⚙️ lines), `DriftReminder` (its contract line says the banner and lines are harness-drawn), `AgentInvocation` (the plugin logs start with the resolved model and stop from an agent poll). No stamp — the switch off, an older build, a module that failed to load — and every one of them behaves exactly as before. Liveness comes from the plugin itself, per session, never from the env switch: a module can fail to load with the switch set. **Capabilities (2026-09-05):** the hooks whose WORK moved into the plugin (the prompt composers, PromptProcessing, SatisfactionCapture, VoiceCompletion) read `hookCovers(sid, cap)` instead of the bare stamp. The bridge's `prompt-context` verb writes `caps` into the stamp the first time it runs, and only a module that calls it can (the `stamp` verb also writes `notices` when the module names it); a session still on an older module (the skills-dir plugin is not hot-reloaded) keeps its native path. The bare `hookDrawn` stays for the drawing hand-overs above, which every module version has done since 1.0.

**Host I/O is one shape.** The module runs with no Node and a `$.fs` confined to the session cwd, so everything under `~/.claude` is reached through `HookBridge.ts <verb>` (stamp, memory-line, isa-state, security-protocol, subagent-event, events, version, and the rest of the verbs `HookBridge.ts` lists), JSON in and out.

### Design Principles

1. **Non-blocking by default**: Hooks should not delay the user experience.
2. **Fail gracefully**: Errors in one hook must not crash the session.
3. **Single responsibility**: Each hook does one thing well.
4. **Shared utilities over duplication**: Use `hooks/lib/hook-io.ts` for stdin reading.
5. **The model is the security boundary**: the Security Protocol in `CONSTITUTION.md` plus native `permissions.deny` and `ask` rules in `settings.json`. Hooks do not guard tool calls; the one exception is `TextingGuard` for text sessions.

### Execution Model

```
┌─────────────────────────────────────────────────────────────────────┐
│                        Claude Code Session                          │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│ SessionStart ──┬──► KittyEnvPersist (terminal env + tab reset)      │
│                ├──► LoadContext (dynamic context injection)         │
│                ├──► FreshnessCache (statusline cache)               │
│                └──► SettingsBackport + MergeSettings (config merge) │
│                                                                     │
│ UserPromptSubmit ──┬──► SessionTitle (Claude Code session title)    │
│                    ├──► PromptProcessing (tab title + naming)       │
│                    ├──► SatisfactionCapture (rating + signals)      │
│                    ├──► VersionDrift (core-surface drift → bump)    │
│                    ├──► DriftReminder (doctrine drift surfacing)    │
│                    ├──► MemoryTurnStart (hot-layer + deltas)        │
│                    ├──► AlgorithmNudge (deterministic event nudges) │
│                    ├──► TimeContext (live wall-clock line)          │
│                    ├──► VoiceMode (voice mode, per-prompt half)     │
│                    ├──► ModelDriftGuard (serving≠configured warn)   │
│                    └──► TurnRecord (one Replay turn row)            │
│                                                                     │
│ PreToolUse ──┬──► AgentInvocation (Agent → subagent_start)          │
│              └──► TabState (AskUserQuestion → question tab)         │
│              (no blocking hook: native permission rules do that)    │
│                                                                     │
│ PostToolUse ──┬──► AgentInvocation (Agent → subagent_stop)          │
│               ├──► TabState (AskUserQuestion → reset tab)           │
│               ├──► PostToolObserver (catch-all sync dispatcher)     │
│               └──► EventLogger (catch-all observability)            │
│                                                                     │
│ PostToolUseFailure ──┬──► EventLogger (error logging)               │
│                      └──► AlgorithmNudge (failure-state nudge)      │
│                                                                     │
│ Stop ──┬──► LastResponseCache (cache for SatisfactionCapture)       │
│        ├──► TabState (Kitty tab reset)                              │
│        ├──► VoiceCompletion (TTS voice line)                        │
│        ├──► ISARenderOnStop (re-render edited ISAs)                 │
│        ├──► StopGates (code-sync/verification/format/ISA/deploy)    │
│        ├──► MemoryReviewFire (memory-review cadence)                │
│        ├──► TurnOutcome (K1 turn record)                            │
│        ├──► MemoryHealthGate (autonomic memory health check)        │
│        ├──► VigilTaskSummary (one Vigil event per finished task)    │
│        ├──► MemoryIndexRefresh (retriever index freshness)          │
│        ├──► MicroIntegrity (per-turn doc sync, doc chip)            │
│        └──► BlockerText (text when held on a prompt)                │
│                                                                     │
│ StopFailure ──► EventLogger (API error logging) + TabState          │
│ PermissionRequest ──► TabState (approval stamp)                     │
│ Notification ──► BlockerText (text when held on a prompt)           │
│ TaskCreated ──► no hook                                             │
│ ConfigChange ──► EventLogger (settings.json diff log)               │
│                                                                     │
│ SessionEnd ────► SessionEndMaintenance, in order, steps isolated:   │
│                  learning → cleanup → usage cache → arch summary →  │
│                  memory-dir → knowledge schema + conformance →      │
│                  system-integrity (IntegrityMaintenance, not /ic)   │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘
```

---

## Hook Lifecycle Events

| Event | When It Fires | Typical Use Cases |
|-------|---------------|-------------------|
| `SessionStart` | Session begins | Context loading, terminal env, freshness cache, settings merge |
| `UserPromptSubmit` | User sends a message | Tab title, session naming, satisfaction capture, version + doctrine drift teeth, memory injection, event nudges, wall clock, model drift check |
| `PreToolUse` | Before a tool executes | Subagent start logging and UI state. Blocking is native permission rules, not hooks |
| `PostToolUse` | After a tool executes | ISA sync, checkpoint commit, Atlas capture, observability, system-change surfacing |
| `PostToolUseFailure` | Tool execution fails | Error tracking, failure-state nudges, repeat-failure detection |
| `Stop` | Claude responds | Voice feedback, tab updates, ISA render, stop gates, memory cadence, turn records |
| `StopFailure` | Turn ends due to API error | Error logging |
| `PermissionRequest` | Native permission engine asks | Approval stamp on the terminal tab (`TabState`) |
| `TaskCreated` | Subagent creates a task | No hook registered |
| `ConfigChange` | settings.json modified | Security audit trail |
| `Notification` | Claude Code emits a notification | Track permission prompts for blocker alerts |
| `SubagentStart` | A subagent starts | Apply the subagent rules |
| `SessionEnd` | Session terminates | Learning extraction, cleanup, counts, memory health, doc integrity, GitHub sync |

### Event Payload Structure

All hooks receive JSON via stdin with event-specific fields:

```typescript
interface BasePayload {
  session_id: string;
  transcript_path: string;
  hook_event_name: string;
}

interface UserPromptPayload extends BasePayload {
  prompt: string;
}

interface PreToolUsePayload extends BasePayload {
  tool_name: string;
  tool_input: Record<string, any>;
}

interface StopPayload extends BasePayload {
  stop_hook_active: boolean;
}
```

---

## Hook Registry

The public install reads the manifest shipped as `LifeOS/install/hooks/hooks.json` and merges its registrations into the adopter’s `settings.json`. The release builder generates that manifest from the source settings and the set of files selected for the public payload.

**35 distinct commands** call **33 distinct hook scripts**. The payload ships **53 hook scripts**. Some scripts run through the dispatchers below or through the Relay bridge or LifeOSHooks plugin. Repeated registrations have separate rows. Default means the manifest leaves the timeout to the harness.

<!-- public-hook-registry:start -->
| Event | Matcher | Script | Timeout (s) | Async |
|-------|---------|--------|-------------|-------|
| `PreToolUse` | `Agent` | `AgentInvocation.hook.ts` | Default | No |
| `PreToolUse` | `AskUserQuestion` | `TabState.hook.ts` | Default | No |
| `PreToolUse` | `Bash` | `BashRewrite.hook.ts` | Default | No |
| `PostToolUse` | `Agent` | `AgentInvocation.hook.ts` | Default | No |
| `PostToolUse` | `AskUserQuestion` | `TabState.hook.ts` | 5 | No |
| `PostToolUse` | All | `PostToolObserver.hook.ts` | 35 | No |
| `PostToolUse` | All | `EventLogger.hook.ts` | 5 | Yes |
| `SessionEnd` | All | `SessionEndMaintenance.hook.ts` | 45 | No |
| `UserPromptSubmit` | All | `SessionTitle.hook.ts` | 5 | No |
| `UserPromptSubmit` | All | `PromptProcessing.hook.ts` | 30 | Yes |
| `UserPromptSubmit` | All | `SatisfactionCapture.hook.ts` | 20 | Yes |
| `UserPromptSubmit` | All | `VersionDrift.hook.ts` | 10 | No |
| `UserPromptSubmit` | All | `DriftReminder.hook.ts` | 10 | No |
| `UserPromptSubmit` | All | `MemoryTurnStart.hook.ts` | 20 | No |
| `UserPromptSubmit` | All | `AlgorithmNudge.hook.ts` | 10 | No |
| `UserPromptSubmit` | All | `TimeContext.hook.ts` | 10 | No |
| `UserPromptSubmit` | All | `VoiceMode.hook.ts` | 5 | No |
| `UserPromptSubmit` | All | `ModelDriftGuard.hook.ts` | 10 | No |
| `UserPromptSubmit` | All | `TurnRecord.hook.ts` | 15 | Yes |
| `PostToolUseFailure` | All | `EventLogger.hook.ts` | Default | No |
| `PostToolUseFailure` | All | `AlgorithmNudge.hook.ts` | 5 | No |
| `ConfigChange` | All | `EventLogger.hook.ts` | Default | No |
| `SessionStart` | All | `KittyEnvPersist.hook.ts` | Default | No |
| `SessionStart` | All | `LoadContext.hook.ts` | Default | No |
| `SessionStart` | All | `LIFEOS/TOOLS/FreshnessCache.ts` | 5 | Yes |
| `SessionStart` | All | `LIFEOS/TOOLS/SettingsBackport.ts` + `LIFEOS/TOOLS/MergeSettings.ts` | 15 | Yes |
| `SessionStart` | All | `AccountSwitchNotice.hook.ts` | 5 | No |
| `Stop` | All | `LastResponseCache.hook.ts` | Default | No |
| `Stop` | All | `TabState.hook.ts` | Default | No |
| `Stop` | All | `VoiceCompletion.hook.ts` | Default | Yes |
| `Stop` | All | `PromptProcessing.hook.ts` | 30 | Yes |
| `Stop` | All | `ISARenderOnStop.hook.ts` | Default | No |
| `Stop` | All | `StopGates.hook.ts` | Default | No |
| `Stop` | All | `MemoryReviewFire.hook.ts` | Default | No |
| `Stop` | All | `TurnOutcome.hook.ts` | Default | No |
| `Stop` | All | `MemoryHealthGate.hook.ts` | 15 | Yes |
| `Stop` | All | `VigilTaskSummary.hook.ts` | 15 | Yes |
| `Stop` | All | `MemoryIndexRefresh.hook.ts` | 60 | Yes |
| `Stop` | All | `MicroIntegrity.hook.ts` | 180 | Yes |
| `Stop` | All | `BlockerText.hook.ts` | Default | Yes |
| `Stop` | All | `PlainLead.hook.ts` | 20 | Yes |
| `StopFailure` | All | `EventLogger.hook.ts` | Default | No |
| `StopFailure` | All | `TabState.hook.ts` | Default | No |
| `PermissionRequest` | `.*` | `TabState.hook.ts` | 5 | No |
| `Notification` | All | `BlockerText.hook.ts` | Default | Yes |
| `SubagentStart` | All | `SubagentRules.hook.ts` | 10 | No |
<!-- public-hook-registry:end -->

Command registrations run TypeScript through `bun`, so the hook scripts can run without executable mode bits.

### Maintainer overlay registrations

These registrations come from the maintainer's `settings.user.json` overlay. The public manifest covers the default install.

### Dispatched-Only Modules

The public scripts below run through a dispatcher, Relay, or the LifeOSHooks plugin. Several also provide a standalone entry point for debugging.

| Module | Loaded by | Event | Purpose |
|--------|-----------|-------|---------|
| `LoadMemory.hook.ts` | `MemoryTurnStart.hook.ts` | UserPromptSubmit | Inject the standing-facts card as additional context (the hot-layer memory files in text sessions only), plus Memento's recent-conversations list in terminal and text sessions, and the open-matters roster (`<lifeos-matters>`) in terminal sessions |
| `MemoryDeltaSurface.hook.ts` | `MemoryTurnStart.hook.ts` | UserPromptSubmit | Make the autonomic memory loop visible: the 🧠 memory line and the memory-delta block |
| `SystemChangeSurface.hook.ts` | `PostToolObserver.hook.ts` | PostToolUse | Surface this turn's changes to system files in the response |
| `ISASync.hook.ts` | `PostToolObserver.hook.ts` | PostToolUse | Sync ISA frontmatter (`phase:`, `progress:`) to `work.json` and the KV push |
| `CheckpointPerISC.hook.ts` | `PostToolObserver.hook.ts` | PostToolUse | Auto-commit a per-ISC durability checkpoint, staging only paths dirty at or after the ISA's `started`, and in the system repo leaving uncommitted any path the leak scan refuses |
| `AtlasEventCapture.hook.ts` | `PostToolObserver.hook.ts` | PostToolUse | Mutation hints for the Atlas asset graph (deploys, DNS changes, tracked-asset edits) |
| `KnowledgeWriteGuard.hook.ts` | `PostToolObserver.hook.ts` | PostToolUse | Advisory schema feedback the moment a `MEMORY/KNOWLEDGE/<Type>/<slug>.md` note is written; never blocks. Ported from public PR #1687, credit @elhoim |
| `MindsRecord.hook.ts` | `PostToolObserver.hook.ts` | PostToolUse | Notes a `Skill` call of a thinking skill or an `Agent` call of Fable in the session's minds file, which the statusline draws as chips; returns nothing to the session |
| `IsaCodeSyncGate.hook.ts` | `StopGates.hook.ts` | Stop | Block a turn that, judged by this session's own commits and named files checked against git, not by which tool did the work (peers' changes never count), changed ISA-governed code without updating that ISA, updated it without the change record (a Decisions row citing the Errata entry or `self-initiated`, a Test Strategy row for each new criterion), left a criterion it added unticked and unexplained, or left a commit unpushed unless an open release candidate holds that repo's push (ISASystem.md § Code sync) |
| `DocSyncGate.hook.ts` | `StopGates.hook.ts` | Stop | Require a documentation update for substantive system changes |
| `VerificationGate.hook.ts` | `StopGates.hook.ts` | Stop | Task-aware verification: hold a done-claiming reply that lacks evidence |
| `VoiceDraftGate.hook.ts` | `StopGates.hook.ts` | Stop | Check first-person prose drafted in the user's voice |
| `FormatGate.hook.ts` | `StopGates.hook.ts` | Stop | Flag-only structural checks on the output format |
| `ISAFoldGate.hook.ts` | `StopGates.hook.ts` | Stop | Advisory: production changed this turn, a run is active, and the ISA is untouched |
| `ISAGate.hook.ts` | `StopGates.hook.ts` | Stop | Advisory: structural violations in an ISA closed this turn |
| `DeployRegistrationGate.hook.ts` | `StopGates.hook.ts` | Stop | Advisory: a custom-domain or workers.dev deploy this turn is registered everywhere it must be |
| `IsaDeployMarkerGate.hook.ts` | `StopGates.hook.ts` | Stop | Advisory: the ISA's deploy-version pointer matches what the deploy printed |
| `WorkCompletionLearning.hook.ts` | `SessionEndMaintenance.hook.ts` | SessionEnd | Capture learning from completed work |
| `SessionCleanup.hook.ts` | `SessionEndMaintenance.hook.ts` | SessionEnd | Clean up the ended session's state |
| `TextingGuard.hook.ts` | Relay bridge, through `--settings` on each text session | PreToolUse | Security boundary for the text interface: inert unless the bridge sets its session variables, then fail-closed |
| `SubagentGitSandbox.hook.ts` | LifeOSHooks plugin (`tool.call`, through `HookBridge.ts subagent-sandbox`) | PreToolUse (subagent Bash) | Wrap a subagent's Bash in a macOS Seatbelt profile that refuses writes under each private tree's `.git`; its classic-hook entry point stays unregistered |

### Retired Hooks

Removed from disk in the 2026-05-06 security simplification, the 2026-07-10/2026-07-11 consolidation passes, and the 2026-10-24 and 2026-10-25 native-enforcement passes (per-row dates below where they differ). They appear in older docs and in the public repo's cut; none of them exist now.

| Retired hook | Where its behaviour went |
|--------------|--------------------------|
| `PreToolGuard`, `SystemFileGuard`, `CommunicationSkillGuard`, `EgressClassGuard`, `TaintGuard`, `BashSystemWriteGuard`, `PublicPushGate`, `SubagentShipGuard` (2026-10-24) | Native `permissions.deny` and `ask` rules (the `.env` read rules among them), git's `pre-commit` leak scan and `pre-push` check, and the subagent Seatbelt wrap. Every model vendor is trusted for data, so there is no egress-class check. HookSystem.md § Native enforcement has the full table |
| `AgentBudget.hook.ts` (2026-10-24) | Workflows own agent deadlines. `LIFEOS/TOOLS/AgentBudget.ts` remains as a status and extend CLI, and `Deadline.ts` as an optional wrapper; no hook requires either |
| `Safety.hook.ts`, `ContextReduction`, `ISAStaleWriteGuard` (2026-10-24) | Dropped: the Security Protocol governs outside content, the LifeOSHooks plugin does the rtk rewrite, and Claude Code refuses a write to a file changed since it was read |
| `DispatchAdvisor`, `LoopDetector`, `McpSendGate`, `SystemDocRoute` (2026-10-25) | Retired: no per-prompt front door, `ask` rules on MCP send tools, and Constitution § Context map routes each system to its doc |
| `TheRouter.hook.ts` | Deleted outright — mode/tier classification abolished 2026-07-11. Model rungs live in `LIFEOS/TOOLS/models.ts` + `AgentInvocation.hook.ts` |
| `ToolActivityTracker`, `ToolFailureTracker`, `StopFailureHandler`, `ConfigAudit`, `InstructionsLoadedHandler` | Folded into `EventLogger.hook.ts` |
| `SetQuestionTab`, `QuestionAnswered`, `ResponseTabReset` | Folded into `TabState.hook.ts` |
| `RelationshipMemory` | Folded into the memory-review cadence (`MemoryReviewFire.hook.ts`) |
| `ArtWorkflowGuard` | Replaced by `Art/Tools/Generate.ts`'s own argument gate (refuses without `--intent=`/`--freeform-confirmed`) — never a hook |
| `TelosSummarySync` | Replaced by `DerivedSync.ts` + launchd `com.lifeos.derivedsync` (WatchPaths, not a hook) |
| `PreCompact`, `RestoreContext` | Removed 2026-05-06 — compaction handover is handled by the harness's own summarization; no LifeOS hook registers on `PreCompact`/`PostCompact` |

---

## Inter-Hook Dependencies

### Event-Nudge Flow

```
User Message
    │
    ▼
AlgorithmNudge ─── deterministic, zero-inference matching against prebuilt indexes:
    │                 • skill USE-WHEN index (prompt matches a capability → "invoke it, don't handroll")
    │                 • depth-directive detection ("go heavy" / "quick pass" → likely a run)
    │                 • run-state rows (fire only inside a live Algorithm run)
    │
    └── Emit: bounded nudge lines → additionalContext via hookSpecificOutput.
        A row may only ask about an outcome already stated in the Constitution's Algorithm sections;
        rows that map phrases to mandated procedure are banned by construction.

PromptProcessing ── Tab title (Haiku) + session naming (Haiku) ──► tab state + session-names.json
SatisfactionCapture ── Rating + signals (reads last-response.txt) ──► Errata ledger + learning capture
```

**No classifier.** The MINIMAL/NATIVE/ALGORITHM modes, the E1–E5 effort tiers, and the `TheRouter` classifier that predicted them were all retired 2026-07-11 — spend is discovered from the work, not predicted per prompt. SatisfactionCapture reads `last-response.txt` written by `LastResponseCache.hook.ts` at the previous Stop.

### Stop → UserPromptSubmit Bridge

```
Stop:
  LastResponseCache  →  writes MEMORY/STATE/last-response.txt
  TabState           →  Kitty tab → completion state
  VoiceCompletion    →  🗣️ line → TTS
  ISARenderOnStop    →  re-render ISAs edited this turn
  StopGates          →  Verification / format flags / ISA / deploy gates
  MemoryReviewFire   →  memory-review cadence
  MemoryHealthGate   →  memory health check

[Next user prompt arrives]

UserPromptSubmit:
  PromptProcessing     (independent of last-response)
  SatisfactionCapture  ◄─ reads last-response.txt for sentiment scoring
  VersionDrift         (independent of last-response)
  DriftReminder        ◄─ reads last-response.txt for voice/format drift
  MemoryTurnStart      (independent of last-response)
  AlgorithmNudge       (independent of last-response)
  TimeContext          (independent of last-response)
  ModelDriftGuard       (independent of last-response)
```

### Work Tracking Flow

```
SessionStart
    │
    ▼
Algorithm (AI) ─► Creates WORK/<slug>/ISA.md directly
    │                                          │
    │                                          ▼ ISASync.hook.ts (PostToolUse)
    │                               MEMORY/STATE/work.json
    │                              (canonical session registry,
    │                               keyed by slug, includes sessionUUID)
    ▼
SessionEnd ─┬─► SessionEndMaintenance ─┬─► WorkCompletionLearning step ─► reads work.json by sessionUUID
            │                         └─► SessionCleanup step (after it) ─► Marks phase=complete in work.json
```

**Coordination:** `MEMORY/STATE/work.json` is the shared registry. `ISASync` writes it on every ISA edit; `PromptProcessing` upserts native rows; SessionEnd hooks resolve "what was this session working on" by matching `sessionUUID`. The legacy `current-work.json` / `current-work-{sessionId}.json` contract was a phantom (read by 7+ files, written by zero) and is gone — `work.json` is the single source of truth.

### Voice + Tab State Flow

```
UserPromptSubmit
    ├─► AlgorithmNudge   (no tab interaction)
    ├─► PromptProcessing
    │       ├─► Sets tab to PURPLE (#5B21B6) ─► "🧠 Processing..."
    │       ├─► Single Haiku inference (title + name)
    │       └─► Sets tab to ORANGE (#B35A00) ─► "⚙️ Fixing auth..."
    └─► SatisfactionCapture  (no tab interaction)

PreToolUse (AskUserQuestion)
    └─► TabState ─► Sets tab to AMBER (#604800) ─► Shows question summary

PostToolUse (AskUserQuestion)
    └─► TabState ─► Restores tab to working state

Stop
    ├─► TabState → DEFAULT (brand blue) + past-tense title
    └─► VoiceCompletion → 🗣️ spoken when it matters
```

---

## Data Flow Diagrams

### Memory System Integration

```
┌──────────────────────────────────────────────────────────────────┐
│                         MEMORY/                                  │
├────────────────┬─────────────────┬───────────────────────────────┤
│    WORK/       │   LEARNING/     │   STATE/  +  OBSERVABILITY/   │
│ ┌────────────┐ │ ┌─────────────┐ │ ┌───────────────────────────┐ │
│ │ Session    │ │ │ SIGNALS/    │ │ │ work.json (sessions)      │ │
│ │ ISA.md     │ │ │ Errata ledger │ │ │ last-response.txt         │ │
│ │ ephemeral/ │ │ │ FAILURES/   │ │ │ session-names.json        │ │
│ └─────▲──────┘ │ └──────▲──────┘ │ │ tool-activity.jsonl       │ │
└───────┼────────┴────────┼────────┴─┴───────▲───────────────────┴─┘
        │                 │                  │
┌───────┴─────────────────┴──────────────────┴─────────────────────┐
│                            HOOKS                                 │
│  ISASync ─────────────────────────────────────► work.json        │
│  PromptProcessing ────────────────────────────► session-names.json│
│  SatisfactionCapture ─────────────────────────► Errata ledger     │
│  LastResponseCache ───────────────────────────► last-response.txt│
│  EventLogger ─────────────────────────────────► tool-activity    │
│                                                 tool-failures    │
│                                                 config-changes   │
│  AgentInvocation ─────────────────────────────► subagent-events  │
│  WorkCompletionLearning ──────────────────────► LEARNING/        │
│  MemoryReviewFire ────────────────────────────► hot-layer + KNOWLEDGE│
│  MemoryHealthGate ────────────────────────────► memory-health    │
│  SessionCleanup ──────────────────────────────► WORK/ + state    │
└──────────────────────────────────────────────────────────────────┘
```

---

## Shared Libraries

Located in `hooks/lib/`:

| Library | Purpose | Used By |
|---------|---------|---------|
| `identity.ts` | Get DA name, principal from settings | Most hooks |
| `time.ts` | PST timestamps, ISO formatting | Rating hooks, work hooks |
| `paths.ts` | Canonical path construction | All hooks |
| `notifications.ts` | ntfy push notifications | SessionEnd hooks |
| `output-validators.ts` | Tab title + voice output validation | PromptProcessing, TabState, VoiceNotification |
| `isa-utils.ts` | ISA / work.json manipulation | PromptProcessing, ISASync |
| `hook-io.ts` | Shared stdin reader + transcript parser | All Stop hooks |
| `transcript-cache.ts` | One read and one parse of a transcript, shared by the readers of a hook process | `hook-io.ts`, `transcript-evidence.ts`, VoiceDraftGate |
| `answer-state-core.ts` | Reads where a final answer says the work stands (first-line state mark and the VERIFY and OPEN sections); the RichFormat mod carries a byte-identical copy | FormatGate, PlainLead, `lead-facts.ts` |
| `hook-notice.ts` | The `HookNotice` shape for display-only hook notes; StopGates hands them to the LifeOSHooks module to draw in the band | StopGates, `HookBridge.ts` |
| `learning-utils.ts` | Learning categorization | Rating hooks, WorkCompletion |
| `post-tool-relevance.ts` | Which PostToolObserver members handle a tool call, tested before the member is imported; also holds the Atlas matcher | PostToolObserver, `AtlasEventCapture.hook.ts` |
| `change-detection.ts` | Detect file/code changes via transcript parse | SessionEndMaintenance (SystemIntegrity handler) |
| `tab-constants.ts` | Tab title colors and states | tab-setter.ts |
| `tab-setter.ts` | Kitty tab title manipulation | All tab-related hooks |
| `containment-zones.ts` | Release-pipeline zone inventory | the release build (used at release time, not by runtime hooks) |
| `learning-readback.ts` | Reads the Wisdom Frame principles (`MEMORY/WISDOM/FRAMES`) back into context at session start (`loadWisdomFrames`) | LoadContext.hook.ts (public issue #2725, @drpaulobernardy) |
| `owned-hosts.ts` | Owned-host check (local/LAN hosts, owned domains) used to label past tool calls; classifies only | SecurityHarvest.ts |
| `heavy-route-core.ts` | Decides whether a plain test or scan command goes to Fleet whatever the load, and builds the `MachineLoad.ts heavy` command that sends it | BashRewrite.hook.ts |

> Note: there is no log-rotation lib — observability JSONLs are NOT auto-rotated today. Rotation is queued with the sensor-loop iteration. (The former log-rotation lib here was dead code with zero importers and was removed 2026-06-12.)

---

## Configuration

The installer merges the public manifest into the harness’s `settings.json` under the `hooks` key. This excerpt contains the first two `SessionStart` entries from that manifest.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "command": "bun $HOME/.claude/hooks/KittyEnvPersist.hook.ts",
            "type": "command"
          },
          {
            "command": "bun $HOME/.claude/hooks/LoadContext.hook.ts",
            "type": "command"
          }
        ]
      }
    ]
  }
}
```

### Matcher Patterns

For `PreToolUse` and `PostToolUse` hooks, matchers filter by tool name:
- `"Bash"`, `"Edit"`, `"Write"`, `"MultiEdit"`, `"Read"`, `"Skill"`, `"Agent"`, `"AskUserQuestion"`, `"WebFetch"`, `"WebSearch"`
- Empty matcher (or absent) = catch-all on the event.

---

## Block messages

A hook that returns `decision: "block"` (or a deny permission decision) hands Claude Code a `reason` string, and that string is rendered in the red-outlined box. It is the only thing the model and the principal see when a gate fires.

**Every block message states the problem AND the recommended fix** (2026-07-31). Two parts, both required:

- **Problem** — what was claimed or attempted, and what the gate actually observed. Name the gap, not just the rule: "You claimed X; the transcript shows the deploy was never probed" beats "verification required".
- **Fix** — the concrete next action. Where an honest downgrade is a legitimate exit, give the wording that passes, so the way out is never "reword until the gate stops firing".

A block that states only the problem stops the work without moving it, and the cheapest response to it is to soften the claim — which is the exact failure the gate exists to prevent.

`VerificationGate`'s messages are the reference shape: claim, observation, then `Do ONE, then restate: (a) verify … or (b) downgrade honestly …`.

Enforced by `bun LIFEOS/TOOLS/BlockMessageGate.ts`, also wired into `/ic` as `block-messages`.

## Documentation Standards

### Hook File Structure

Every hook MUST follow this documentation structure:

```typescript
#!/usr/bin/env bun
/**
 * HookName.hook.ts - [Brief Description] ([Event Type])
 *
 * PURPOSE:
 * [2-3 sentences explaining what this hook does and why it exists]
 *
 * TRIGGER: [Event type, e.g., UserPromptSubmit]
 *
 * INPUT:
 * - [Field]: [Description]
 *
 * OUTPUT:
 * - stdout: [What gets injected into context, if any]
 * - exit(0): [Normal completion]
 * - exit(2): [Hard block, when applicable]
 *
 * SIDE EFFECTS:
 * - [File writes]
 * - [External calls]
 * - [State changes]
 *
 * INTER-HOOK RELATIONSHIPS:
 * - DEPENDS ON: [Other hooks this requires]
 * - COORDINATES WITH: [Hooks that share data/state]
 * - MUST RUN BEFORE: [Ordering constraints]
 * - MUST RUN AFTER: [Ordering constraints]
 *
 * ERROR HANDLING:
 * - [How errors are handled]
 *
 * PERFORMANCE:
 * - [Blocking vs async]
 * - [Typical execution time]
 */

// Implementation follows...
```

### Update Protocol

When modifying ANY hook:

1. Update the hook's header documentation
2. Update this README's Hook Registry section
3. Update Inter-Hook Dependencies if relationships change
4. Update Data Flow Diagrams if data paths change
5. Test the hook in isolation AND with related hooks

---

## Maintenance Checklist

### Adding a New Hook

- [ ] Create hook file with full documentation header
- [ ] Add to `settings.json` under appropriate event
- [ ] Add to Hook Registry table in this README
- [ ] Document inter-hook dependencies
- [ ] Update Data Flow Diagrams if needed
- [ ] Add to shared library imports if using `lib/`
- [ ] Test hook in isolation
- [ ] Test hook with related hooks
- [ ] Verify no performance regressions

### Modifying an Existing Hook

- [ ] Update inline documentation
- [ ] Update hook header if behavior changes
- [ ] Update this README if interface changes
- [ ] Update inter-hook docs if dependencies change
- [ ] Test modified hook
- [ ] Test hooks that depend on this hook

### Removing a Hook

- [ ] Remove from `settings.json`
- [ ] Remove from Hook Registry in this README
- [ ] Update inter-hook dependencies
- [ ] Update Data Flow Diagrams
- [ ] Check for orphaned shared state files
- [ ] Tag pre-state for restoration: `git tag pre-<change>-YYYY-MM-DD`
- [ ] Per-hook commit with rationale + restore command in body
- [ ] Delete hook file
- [ ] Test related hooks still function

---

## Troubleshooting

### Hook Not Executing

1. Verify hook is in `settings.json` under correct event
2. Check shebang: `#!/usr/bin/env bun`
4. For a dispatched-only module: confirm its dispatcher (`StopGates`, `PostToolObserver`, `MemoryTurnStart`) is registered, since the module has no entry of its own

### Hook Blocking Session

1. Check if hook writes to stdout (only LoadContext / AlgorithmNudge / MemoryTurnStart / TimeContext / VersionDrift / DriftReminder / ModelDriftGuard / PostToolObserver should)
2. Verify timeouts are set for external calls
3. Check for infinite loops or blocking I/O

### Event Nudge Not Firing

1. Confirm `AlgorithmNudge.hook.ts` is registered in the `UserPromptSubmit` block of `settings.json`
2. Tail `MEMORY/OBSERVABILITY/algo-nudge-routing.jsonl` to see which rows matched
3. Test with synthetic prompt: `echo '{"session_id":"t","prompt":"test"}' | bun hooks/AlgorithmNudge.hook.ts`

### A Tool Call Was Blocked or Asked About

No hook decides this since 2026-10-24. Read the `permissions.deny` and `ask` rules in `settings.json` (generated from `settings.system.json` and the USER overlay), and the `pre-commit` and `pre-push` output for git operations. The `.env` read rules are the ones that keep secret values out of reach. For a text session, `TextingGuard` is the only hook that can refuse a call.

---

## Migration Notes

### 2026-10-24 and 2026-10-25: native enforcement

Deleted 2026-10-24 (ISA 20261024-native-security): `PreToolGuard.hook.ts` and every member it ran (`SystemFileGuard`, `CommunicationSkillGuard`, `EgressClassGuard`, `TaintGuard`, `BashSystemWriteGuard`, `PublicPushGate`, and the rest), `AgentBudget.hook.ts`, `SubagentShipGuard`, `McpSendGate`, `Safety.hook.ts`, `ContextReduction`, `ISAStaleWriteGuard`. Native `permissions.deny` and `ask` rules (the `.env` read rules among them), git's `pre-commit` and `pre-push` hooks and the subagent Seatbelt wrap replaced the blocking ones; Workflows own agent deadlines. Retired 2026-10-25: `DispatchAdvisor`, `LoopDetector`, `McpSendGate`, `SystemDocRoute`. `LIFEOS/TOOLS/AgentBudget.ts` survives as a status and extend CLI plus the clock arithmetic. HookSystem.md § Native enforcement has the full table.

### 2026-05-06 — bpe-cuts (this commit)

Removed:
- `RepeatDetection.hook.ts` (UserPromptSubmit) — pre-classifier-era safety net, redundant with the model reading conversation context directly.
- `TeammateIdle.hook.ts` (TeammateIdle) — pure logging hook with zero readers.
- `ElicitationHandler.hook.ts` (Elicitation) — pure logging hook with zero readers.
- `FileChanged.hook.ts` (FileChanged) — duplicate of `ToolActivityTracker` capture.

Trimmed:
- `TaskGovernance.hook.ts` — audit log writes were removed in this pass; the hook was later retired on 2026-09-21.
- `PromptProcessing.hook.ts` — docstring rewritten to accurately reflect single responsibility (tab + naming, no longer claims classification).

Pre-state tag: `pre-bpe-cuts-2026-05-06`.

### 2026-05-06 — security simplification (yesterday's commit)

Removed (`a4e3522ca`):
- `SecurityPipeline.hook.ts`, `ContentScanner.hook.ts`, `PromptGuard.hook.ts`, `SmartApprover.hook.ts`, `ContainmentGuard.hook.ts`
- `LIFEOS/USER/SECURITY/{PATTERNS.yaml, ...}` plus 8 of 9 `LIFEOS/DOCUMENTATION/Security/*.md`

Replacement: native `permissions.deny` in `settings.json` (42 entries) + a single small hook on WebFetch/WebSearch — first `PromptInjection.hook.ts`, folded into `Safety.hook.ts` on 2026-05-14 (since deleted, see the 2026-10-24 note above). The model is the security boundary.

### 2026-04-19 — naming-context isolation

`PromptProcessing.hook.ts` (then `SessionAnalysis.hook.ts`) `getRecentContext()` strips Assistant turns when `isFirstPrompt` is true. Algorithm scaffolding in assistant output (phase headers, agent names, SUMMARY lines) must never reach the first-prompt naming request. A name is rechecked later, at most every four minutes, at a turn's end (HookSystem.md, PromptProcessing § Name recheck).

### Earlier — classifier split, then retirement

`PromptProcessing.hook.ts` (formerly `SessionAnalysis.hook.ts`) once briefly held a `Mode + Tier` classifier role, later extracted to a dedicated `TheRouter.hook.ts`. The whole mode/tier classification apparatus was **retired 2026-07-11** — no modes, no effort tiers, no per-prompt classifier; the live layer is `AlgorithmNudge.hook.ts`, which asks bounded questions on events rather than predicting a class up front. PromptProcessing does only tab + naming via Haiku.
