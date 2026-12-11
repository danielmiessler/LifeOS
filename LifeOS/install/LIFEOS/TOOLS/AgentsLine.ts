/**
 * @version 1.0.0.2
 * AgentsLine.ts — the one-line record of the agents a turn ran (interaction-upgrade ISA ISC-6).
 *
 * The answer format's 🤖 AGENTS field names each model once, with a count and a mark:
 * `Opus ×2 ✓ · Sonnet ✓ · Astra ✗ error`. The model used to type it from memory. This reads it from
 * the harness's own record instead: every agent a session starts leaves `agent-<id>.jsonl` and
 * `agent-<id>.meta.json` under the session's `subagents` folder. An agent belongs to the turn when
 * its record was created after the turn's opening prompt. The render mod asks through
 * `HookBridge.ts agents-line <session id>` on the flush that holds the closer and draws the line.
 *
 * A model that runs through a dispatch wrapper (Sol, Neon and the other lanes the router names) is
 * shown by the agent's name, since the wrapper's own Claude model is not the one that did the work.
 * Runs started through Worker.ts are not agents and are not listed.
 *
 * The turn begins at the ask-pin stamp for the last substantive user prompt. Agent wake-ups, scheduled checks and
 * bare go-aheads do not reset it. Without that stamp the transcript's opening prompt stands in, and a session with
 * neither has finished no turn, so every agent it holds is this turn's.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DISPATCH_AGENTS, familyOfModel } from "../ROUTER/RouteLedger";
import { transcriptPath } from "./SessionTranscript";
import { turnStartMs } from "../../hooks/lib/transcript-evidence";
import { pinDir, readPins } from "../../hooks/lib/ask-pins";

export type AgentRun = { name: string; state: "done" | "running" | "failed" };
export const MAX_LINE = 120;

/** The name a run is listed under: a dispatch wrapper's own name, else the family of the model that answered (the router's reading), else the agent type. */
export function displayName(agentType: string, modelId: string | null): string {
  if (DISPATCH_AGENTS.has(agentType)) return agentType;
  const family = modelId ? familyOfModel(modelId).family : "Other";
  return family !== "Other" ? family : agentType || "Agent";
}

/** Each name once, in first-seen order, with its count and one mark: ✗ when any run failed, ⏳ when any is still running, else ✓. Null when no agent ran. */
export function formatAgentsLine(runs: readonly AgentRun[]): string | null {
  if (runs.length === 0) return null;
  const by = new Map<string, AgentRun["state"][]>();
  for (const r of runs) by.set(r.name, [...(by.get(r.name) ?? []), r.state]);
  const parts = [...by].map(([name, states]) => {
    const mark = states.includes("failed") ? "✗" : states.includes("running") ? "⏳" : "✓";
    return `${name}${states.length > 1 ? ` ×${states.length}` : ""} ${mark}`;
  });
  let line = parts.join(" · ");
  // Too many names to fit: keep whole entries and say how many more there were.
  for (let keep = parts.length - 1; line.length > MAX_LINE && keep >= 1; keep--) line = `${parts.slice(0, keep).join(" · ")} · +${parts.length - keep} more`;
  return line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line;
}

/** The model that answered most of an agent's turns, and whether its record ends on an API error. */
function readAgentRecord(path: string): { model: string | null; endedOnError: boolean } {
  const counts = new Map<string, number>();
  let endedOnError = false;
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return { model: null, endedOnError: false }; }
  for (const line of text.split("\n")) {
    if (!line.includes('"assistant"')) continue;
    try {
      const j = JSON.parse(line) as { type?: string; isApiErrorMessage?: boolean; message?: { model?: string } };
      if (j.type !== "assistant") continue;
      endedOnError = j.isApiErrorMessage === true;
      const m = j.message?.model;
      if (typeof m === "string" && m && !m.startsWith("<")) counts.set(m, (counts.get(m) ?? 0) + 1);
    } catch { /* a torn line */ }
  }
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  return { model: top?.[0] ?? null, endedOnError };
}

/** The agents a session's current turn started, oldest first. `sinceMs` null lists every agent the folder holds. */
export function turnAgents(subagentsDir: string, sinceMs: number | null): AgentRun[] {
  if (!existsSync(subagentsDir)) return [];
  const found: Array<AgentRun & { at: number }> = [];
  const walk = (dir: string, depth: number): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 3) walk(p, depth + 1); continue; }
      if (!entry.name.endsWith(".meta.json")) continue;
      const record = p.slice(0, -".meta.json".length) + ".jsonl";
      let at = 0;
      try { at = statSync(existsSync(record) ? record : p).birthtimeMs; } catch { continue; }
      if (sinceMs !== null && at < sinceMs) continue;
      let meta: { agentType?: unknown; finished?: unknown } = {};
      try { meta = JSON.parse(readFileSync(p, "utf8")); } catch { continue; }
      const read = existsSync(record) ? readAgentRecord(record) : { model: null, endedOnError: false };
      const state: AgentRun["state"] = read.endedOnError ? "failed" : meta.finished === true ? "done" : "running";
      found.push({ name: displayName(typeof meta.agentType === "string" ? meta.agentType : "", read.model), state, at });
    }
  };
  try { walk(subagentsDir, 0); } catch { return []; }
  return found.sort((a, b) => a.at - b.at).map(({ name, state }) => ({ name, state }));
}

/** Where the current turn began: the principal's last real ask, else the transcript's opening prompt; null when the session has neither. */
export function turnBeganAt(sessionId: string, transcript: string, pins: string = pinDir()): number | null {
  const asked = Date.parse(readPins(pins, sessionId)?.pinnedAt ?? "");
  return Number.isFinite(asked) ? asked : turnStartMs(transcript, "prompt"); // prompt: the agents run since the principal asked (Upgrades c62f69)
}

/** The agents line for a session's current turn, or null when it ran none or its record cannot be found. Never throws. */
export function agentsLineFor(sessionId: string): string | null {
  try {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(sessionId)) return null;
    const transcript = transcriptPath(sessionId);
    if (!transcript) return null;
    return formatAgentsLine(turnAgents(transcript.replace(/\.jsonl$/, "") + "/subagents", turnBeganAt(sessionId, transcript)));
  } catch {
    return null;
  }
}
