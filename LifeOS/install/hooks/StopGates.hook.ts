#!/usr/bin/env bun
/**
 * @version 1.0.7.2
 * StopGates.hook.ts — the ONE Stop-event gate hook: runs every per-turn gate in one process and returns one decision.
 *
 * EVENT: Stop (a settings.json command hook; the Codex bridge re-runs it on Codex's Stop). Matching Stop hooks run
 * in parallel, so this hook has no place in a sequence; the only fixed order is the gate order inside it.
 *
 * Consolidation (2026-07-11, hooks BLE pass): one process reads stdin ONCE and imports each gate's exported run().
 * Each gate file stays the owner of its logic and runnable standalone. The gates run in GATES order:
 *
 *   1. IsaCodeSyncGate.run()         can block
 *   2. DocSyncGate.run()             can block
 *   3. VerificationGate.run()        can block
 *   3b. VoiceDraftGate.run()         can block
 *   4. FormatGate.run()              flags only; never blocks
 *   5. ISAFoldGate.run()             advisory (ADVISORY_GATES)
 *   6. ISAGate.run()                 advisory
 *   7. DeployRegistrationGate.run()  advisory
 *   8. IsaDeployMarkerGate.run()     advisory
 *
 * Decision semantics: every gate runs on every Stop; a block never skips the later gates, and each gate is passed
 * the results so far. The blocks of the gates outside ADVISORY_GATES are combined into ONE `decision:"block"` whose
 * reason lists each of them. A block from an ADVISORY_GATES member, any gate's systemMessage and any `deferred`
 * result become display notes: handed to the LifeOSHooks plugin as band notices when it covers the session, else
 * printed as one systemMessage (a Stop hook may only answer approve or block). With no block and no note it prints
 * nothing.
 *
 * Failure mode (1.3.0, ISA 20261015-security-p1-batch1 C8): each gate, the unreadable-input path
 * (hook-io gateInputFailureDecision) and the dispatcher itself run under runGate("advise"): a crash lets the turn
 * end, records one Vigil `hook-error` event naming the gate, and prints one stderr line. One gate's crash never
 * silences the others, and the hook always exits 0. A gate module that fails at static import is outside this
 * wrapper: the process exits non-zero and the harness shows that hook error itself.
 */

import { readHookInputResult, transcriptSettled, gateInputFailureDecision, type HookInput } from "./lib/hook-io";
import { runGate, type GateDeps } from "./lib/gate-run";
import { run as formatGate } from "./FormatGate.hook";
import { run as verificationGate } from "./VerificationGate.hook";
import { run as isaFoldGate } from "./ISAFoldGate.hook";
import { run as isaStructureGate } from "./ISAGate.hook";
import { run as deployRegistrationGate } from "./DeployRegistrationGate.hook";
import { run as isaDeployMarkerGate } from "./IsaDeployMarkerGate.hook";
import { run as isaCodeSyncGate } from "./IsaCodeSyncGate.hook";
import { run as docSyncGate } from "./DocSyncGate.hook";
import { run as voiceDraftGate } from "./VoiceDraftGate.hook";
import { recordGateRun } from "../LIFEOS/TOOLS/GateReach";
import { hookCovers } from "./lib/function-hooks";
import { noticesOf, writeNotices, type HookNotice } from "./lib/hook-notice";

export type GateResult = { name: string; decision?: string; reason?: string; message?: string };
export type GateFn = (input: HookInput, results: readonly GateResult[]) => Promise<object | null>;
/** gate-run's emitter and logger, plus the gate-reach recorder; tests stub all three. */
export type StopGateDeps = GateDeps & {
  record?: (gate: string, meta: { result: string }) => void;
  /** F13: whether the loaded module draws notices, and where they go; tests stub both. */
  covers?: (sessionId: string) => boolean;
  writeNotices?: (sessionId: string, notices: readonly HookNotice[]) => void;
};

// OutputFormatGate (mode-banner telemetry) removed 2026-07-11; FormatGate is
// its unified-format successor: deterministic structural checks on the one
// LifeOS format — 🗣️ closer last, 🧠 line when a delta arrived, ≤2 prose
// em-dashes. Voice/vocabulary drift stays DriftReminder's job; this gate is
// structure only. It is flag-only since 2026-09-21 (FormatGate.hook.ts returns
// null on every path and never blocks) and runs after the gates that can block
// (IsaCodeSyncGate, DocSyncGate, VerificationGate, VoiceDraftGate) (public issue #2725, @drpaulobernardy).
const GATES: Array<[string, GateFn]> = [
  // IsaCodeSyncGate (ISASystem.md § Code sync) blocks a turn that changed governed code without updating its ISA.
  // This file-level obligation still applies when native handling makes other gates advisory (ISC-12).
  // Its block combines with VerificationGate's.
  ["IsaCodeSyncGate", isaCodeSyncGate],
  // DocSyncGate: a system doc under LIFEOS/DOCUMENTATION/
  // changed this turn while a surface restating a changed section was neither changed nor looked at → block.
  ["DocSyncGate", docSyncGate],
  ["VerificationGate", verificationGate],
  // VoiceDraftGate: first-person prose
  // handed over in a blockquote or prose fence, with no passing Writing voice check for that exact text → block.
  ["VoiceDraftGate", voiceDraftGate],
  // FixJudgeGate is retired because it could block valid approval requests and still miss unsuitable ones.
  ["FormatGate", formatGate],
  // ISAFoldGate (D-50 enforcement): prod mutated this turn + active run +
  // ISA untouched + reply silent on ISA state → block. Phrase-independent — the gap
  ["ISAFoldGate", isaFoldGate],
  // ISAGate (granularity/testability upgrade F3): blocks a close
  // (phase: complete written this turn) on un-gameable STRUCTURAL violations —
  // non-M/N progress, fog-at-complete, missing anchors_to. Scoped to ISAs
  // touched this turn (legacy files never retroactively gated). Complements
  // This has a different, structural tooth.
  ["ISAGate", isaStructureGate],
  // DeployRegistrationGate (PREFERENCES § Bunker registration): a custom-domain
  // wrangler/cf deploy this session must be registered in PROJECTS.md + the Workflows fleet
  // curated inventory before the turn ends. A workers.dev-only deploy also needs Bunker
  // adoption, or a reasoned exemption (2026-10-06). Fires once per host per session.
  ["DeployRegistrationGate", deployRegistrationGate],
  // IsaDeployMarkerGate (2026-08-17): an ISA's `Latest deploy:` pointer must match
  // the session's last deploy — closes the "edited early, deployed after" staleness
  ["IsaDeployMarkerGate", isaDeployMarkerGate],
  // ArtQualityGate retired 2026-10-16.
];

/**
 * Gates that advise and never refuse a stop (2026-10-15 native-unblock ISC-12): ISA and deploy bookkeeping is shown
 * to the principal as a note, so a turn never waits on a document pointer. Their checks still run and log as before.
 */
export const ADVISORY_GATES = new Set(["ISAFoldGate", "ISAGate", "DeployRegistrationGate", "IsaDeployMarkerGate"]);

export async function runGates(input: HookInput, gates: Array<[string, GateFn]> = GATES, deps: StopGateDeps = {}): Promise<object | null> {
  const record = deps.record ?? recordGateRun;
  record("hook:StopGates.hook", { result: "executed" });
  const results: GateResult[] = [];
  for (const [name, gate] of gates) {
    record(`hook:${name}.hook`, { result: "executed" });
    // Advise: a gate that throws contributes no decision, and runGate records one Vigil hook-error for it.
    const run = await runGate("advise", name, () => gate(input, results), deps);
    if (run.status === "ok" && run.value) results.push({ name, ...run.value });
  }

  // Separate blocks, deferred statuses and notes. An advisory gate's block and any gate's systemMessage are notes.
  const blocks = results.filter((r) => r.decision === "block" && !ADVISORY_GATES.has(r.name));
  const deferred = results.filter((r) => r.decision === "deferred");
  const noteOf = (r: GateResult): string | null => {
    const sm = (r as { systemMessage?: unknown }).systemMessage;
    if (typeof sm === "string" && sm.trim()) return sm.trim();
    if (r.decision === "block" && ADVISORY_GATES.has(r.name)) return `[${r.name}, advisory] ${r.reason || r.message || "flagged"}`;
    return null;
  };
  const notes = results.flatMap((r) => { const n = noteOf(r); return n ? [n] : []; });

  // Emit combined block if any gate blocked
  if (blocks.length > 0) {
    const reasons = blocks.map((b) => b.reason || b.message || `[${b.name}] unspecified`).join("\n\n");
    const gateNames = blocks.map((b) => b.name).join(", ");
    return {
        decision: "block",
        reason: `The turn tried to end, but ${gateNames} still hold obligations that were not met. Resolve each item below, then restate the outcome before stopping.\n\n${reasons}`,
      };
  }
  // F13: every display-only note becomes one HookNotice the module draws in the band, when it said it can.
  // Blocks above are the model's to act on and stay as the engine prints them.
  const sid = typeof input.session_id === "string" ? input.session_id : "";
  const covers = deps.covers ?? ((id: string) => hookCovers(id, "notices"));
  if (sid && (deferred.length > 0 || notes.length > 0) && covers(sid)) {
    const notices = [
      ...deferred.flatMap((d) => noticesOf(d.name, "deferred", d as Record<string, unknown>, `[${d.name}, deferred] ${d.message || "retries exhausted"}`)),
      ...results.flatMap((r) => { const n = noteOf(r); return n ? noticesOf(r.name, "advisory", r as Record<string, unknown>, n) : []; }),
    ];
    if (notices.length > 0) {
      try { (deps.writeNotices ?? writeNotices)(sid, notices); return null; }
      catch { /* the handoff failed: fall through to the printed note, never lose it */ }
    }
  }
  if (deferred.length > 0) {
    // No blocks but some deferred: show the note to the principal and let the turn end. The harness accepts only
    // decision approve|block on a Stop hook; a "deferred" decision fails its schema and prints a hook error every turn
    // (2026-10-16), so the note travels as systemMessage, which displays without blocking or continuing the turn.
    const deferredGates = deferred.map((d) => d.name).join(", ");
    const messages = deferred.map((d) => d.message || `[${d.name}] deferred`).join("\n\n");
    return { systemMessage: [`Gates exhausted retries: ${deferredGates}\n\n${messages}`, ...notes].join("\n\n") };
  }
  return notes.length ? { systemMessage: notes.join("\n\n") } : null;
}

if (import.meta.main) {
  // The dispatcher is an advise gate too: anything residual ends the turn and records one Vigil hook-error.
  const run = await runGate("advise", "StopGates", async () => {
    // A malformed or unreadable payload is reported and recorded, never silently passed.
    const read = await readHookInputResult();
    if (!read.ok) return gateInputFailureDecision(read, "StopGates");
    // Before the first gate: the first gates read the transcript directly and must not read a half-written turn.
    await transcriptSettled(read.input);
    return runGates(read.input);
  });
  if (run.status === "ok" && run.value) console.log(JSON.stringify(run.value));
  process.exit(0);
}
