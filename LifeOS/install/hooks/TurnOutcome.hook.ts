#!/usr/bin/env bun
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir.
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * @version 1.0.1.3
 * TurnOutcome.hook.ts — appends the turn's K1 record and resolves the previous turn's outcome.
 *
 * 1.0.1.0 (2026-11-10, Replay ISA F22): first, on every Stop, one Replay `turn-end` row, plus one `task-done` row per
 * background completion the transcript gained since the last Stop (LIFEOS/REPLAY/lib/timeline.ts recordTurnEnd), before
 * any of the early returns below, so a turn the harness started for a task notification still records its end. Local
 * appends only, no network; a record fault is logged to stderr and the K1 record still lands.
 * 1.0.1.3 (public discussion #3108): it also remembers this Stop's `effort` for the session, because UserPromptSubmit
 * input carries none, so the next prompt's Replay `turn` row (TurnRecord.hook.ts) records the effort the session ran on.
 *
 * TRIGGER: Stop, registered last in the first Stop group of settings.json. The harness runs a Stop event's hooks in
 * parallel, so it does not run after StopGates and does not see their verdict. When a gate holds the turn and Stop
 * fires again for the same prompt, the first Stop's record stands and the repeat returns early (the dedup below).
 * NEEDS TRANSCRIPT: only the bytes appended since the previous record's transcript_bytes.
 * `route` and `fidelity` are written null. Their source logs have no active writers, and consumers ignore both fields.
 * Fail-soft by contract: it can never block or fail a turn.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getSettingsPath, lifeosPath } from "../LIFEOS/TOOLS/Paths.ts";
import { appendTurn, classifyOutcome, deriveWorkKind, lastUnresolved, nextTurnIndex, resolveOutcome, tailLines, toolsSince, correctionSignal, sweepAbandoned, modelFromTranscript } from "../LIFEOS/TOOLS/TurnOutcomes.ts";
import { readHookInput } from './lib/hook-io';

function transcriptBytes(path: string): number { try { return path ? Bun.file(path).size : 0; } catch { return 0; } }

function lastForSession(path: string, session: string): Record<string, unknown> | null {
  const lines = tailLines(path, 5000);
  // Rows name the session `session_id` (prompt-processing) or `session` (the older streams); accept either.
  for (let i = lines.length - 1; i >= 0; i--) try { const row = JSON.parse(lines[i]); if (row.session_id === session || row.session === session) return row; } catch {}
  return null;
}
function text(path: string): string | null { try { return readFileSync(path, "utf8").trim() || null; } catch { return null; } }
function era(transcriptPath: string) {
  let carrier: string | null = null, system_prompt: string | null = null, router: string | null = null;
  try { const model = JSON.parse(readFileSync(getSettingsPath(), "utf8")).model; carrier = typeof model === "string" ? model : null; } catch {}
  // No pinned model in settings is the normal case, so read what the session actually ran on.
  if (!carrier) carrier = modelFromTranscript(transcriptPath);
  try { system_prompt = readFileSync(lifeosPath("CONSTITUTION.md"), "utf8").match(/^version:\s*["']?([^\n"']+)/m)?.[1]?.trim() ?? null; } catch {}
  try { router = readFileSync(lifeosPath("ROUTER", "Router.ts"), "utf8").match(/@version\s+([^\s*]+)/)?.[1] ?? null; } catch {}
  return { carrier, system_prompt, algorithm: text(lifeosPath("ALGORITHM", "LATEST")), router };
}
async function main() {
  try {
    const input = await readHookInput(); const session = String(input?.session_id ?? ""); if (!session) return;
    try {
      const { recordTurnEnd } = await import("../LIFEOS/REPLAY/lib/timeline.ts");
      recordTurnEnd({ session, transcriptPath: typeof input?.transcript_path === "string" ? input.transcript_path : "" });
    } catch (e) { console.error("[TurnOutcome] turn-end row not written:", e instanceof Error ? e.message : String(e)); }
    try {
      const { rememberTurnConditions } = await import("../LIFEOS/REPLAY/lib/turn.ts");
      rememberTurnConditions(session, { effort: input?.effort });
    } catch (e) { console.error("[TurnOutcome] turn effort not remembered:", e instanceof Error ? e.message : String(e)); }
    const promptRow = lastForSession(lifeosPath("MEMORY", "OBSERVABILITY", "prompt-processing.jsonl"), session);
    const prompt = typeof promptRow?.prompt_excerpt === "string" ? promptRow.prompt_excerpt : null; if (!prompt) return;
    // Abandoned turns are swept from here rather than a launchd job: this hook already fires on
    // every turn, so a once-an-hour guard costs nothing and adds no new infrastructure to keep alive.
    try {
      const stamp = lifeosPath("MEMORY", "STATE", "turn-outcome-sweep");
      const last = existsSync(stamp) ? Number(readFileSync(stamp, "utf8")) : 0;
      if (Date.now() - last > 3600_000) { sweepAbandoned(); mkdirSync(dirname(stamp), { recursive: true }); writeFileSync(stamp, String(Date.now())); }
    } catch {}
    const previous = lastUnresolved(session);
    // Stop can fire more than once for one turn (a gate holds, the turn resumes, Stop fires again).
    // The prompt that started the turn is the same both times, so that is the dedup key: without it
    // every held turn would append a second record and inflate the denominator.
    if (previous && previous.prompt_excerpt === prompt.slice(0, 200)) return;
    if (previous) resolveOutcome(previous.turn, classifyOutcome(prompt, previous.prompt_excerpt), undefined, correctionSignal(prompt));
    // The turn's own boundary: the previous record stored the transcript size at its end, so only
    // the bytes appended since belong to this turn. No previous record means read nothing and
    // record zero rather than attribute another turn's tools to this one.
    const transcriptPath = typeof input?.transcript_path === "string" ? input.transcript_path : "";
    const scan = previous?.transcript_bytes != null ? toolsSince(transcriptPath, previous.transcript_bytes)
      : { tools: [], calls: 0, delegated: false, bytes: transcriptBytes(transcriptPath), truncated: false };
    appendTurn({
      schema: 1, turn: `${session}:${nextTurnIndex(session)}`, session, ts: new Date().toISOString(),
      prompt_excerpt: prompt.slice(0, 200), work_kind_source: "derived", transcript_bytes: scan.bytes,
      ...(scan.truncated
        ? { transcript_scan_truncated: true, tool_calls: null, delegated: null, work_kind: null }
        : { tool_calls: scan.calls, delegated: scan.delegated, work_kind: deriveWorkKind(prompt, scan.tools) }),
      route: null, fidelity: null, outcome: null, outcome_resolved_ts: null, era: era(transcriptPath),
    });
  } catch {}
}
main().then(() => process.exit(0)).catch(() => process.exit(0));
