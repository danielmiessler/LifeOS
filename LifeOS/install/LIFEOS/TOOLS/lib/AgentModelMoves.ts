/**
 * @version 1.0.0.0
 * AgentModelMoves.ts — which model an agent's registry slot held on a given day, so history reads as it happened.
 *
 * The registry (models.ts) names only the model an agent runs today. When a slot moves, every record from before the
 * move still has to read as the old model, and every record after it as the new one. A record that names the model
 * that ran (a rollout, a subagent's meta file) is read as it says; this table answers only for a record that does not.
 *
 * One row per move: `model` is what the agent's slot held before `until` (a UTC instant, or a UTC day when the hour is not known). The next move is one more row,
 * never a rewrite of the readers. Rows may sit in any order.
 *
 * The one import is the registry's release pins (models.ts, which imports only node:fs and node:path), where every model id
 * lives; the statusline already reaches it through RouteLedger, so it gains nothing heavy.
 */
import { OPENAI_RELEASES } from "../models";

export interface AgentModelMove {
  /** The agent's subagent type, as the roster names it. */
  agent: string;
  /** The instant the slot moved on, in UTC: records from before it ran `model`, records from it on ran what the next row or the registry says. */
  until: string;
  /** The model id the slot held before `until`. */
  model: string;
}

export const AGENT_MODEL_MOVES: readonly AgentModelMove[] = [
  // CodexResearcher's slot back to 2026-09-05, one row per change of `codexResearcher` in models.ts since then. Each earlier
  // instant is the commit that changed the registry, so it is good to the minute the change was committed. The table stops
  // there: before 2026-09-05 the slot held two ids the registry no longer pins (GPT-5.5, then GPT-5.6 Sol), and a model id
  // written outside models.ts fails the registry's drift check, so a record older than that reads the oldest row.
  { agent: "CodexResearcher", until: "2026-10-13T07:24:59Z", model: OPENAI_RELEASES.astra6 },
  { agent: "CodexResearcher", until: "2026-11-18T23:47:03Z", model: OPENAI_RELEASES.sol61 },
  // Router F48 (2026-12-13): CodexResearcher moved from Sol to Astra.
  // The instant is when models.ts changed on this machine (04:14:05 PT, read from the session transcript), not midnight
  // and not the 05:24 commit: runs earlier that day were Sol's. Good to the second of the edit.
  { agent: "CodexResearcher", until: "2026-12-13T12:14:05Z", model: OPENAI_RELEASES.sol62 },
];

const untilMs = (m: AgentModelMove): number => Date.parse(m.until);

/** The moves of one agent, oldest first. */
function movesOf(agent: string, moves: readonly AgentModelMove[]): AgentModelMove[] {
  return moves.filter((m) => m.agent === agent).sort((a, b) => untilMs(a) - untilMs(b));
}

/** Whether any move names the agent. */
export const hasMoved = (agent: string, moves: readonly AgentModelMove[] = AGENT_MODEL_MOVES): boolean => moves.some((m) => m.agent === agent);

/** Every model the agent's slot held before today, oldest first. */
export const formerModels = (agent: string, moves: readonly AgentModelMove[] = AGENT_MODEL_MOVES): string[] => movesOf(agent, moves).map((m) => m.model);

/**
 * The model the agent's slot held at an instant: the row of the first move after it, else `current`, the registry's model today.
 * An instant that is not a time (a record with no timestamp) cannot be dated, so it reads `current`.
 */
export function modelOn(agent: string, current: string | null, atMs: number, moves: readonly AgentModelMove[] = AGENT_MODEL_MOVES): string | null {
  if (!Number.isFinite(atMs)) return current;
  return movesOf(agent, moves).find((m) => atMs < untilMs(m))?.model ?? current;
}
