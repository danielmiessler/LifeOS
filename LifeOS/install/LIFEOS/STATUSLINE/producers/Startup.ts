import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { numericAssignments } from "../Cache";
import { number, object, string, type State } from "../State";
import { claudeImports, skillsDescriptionBytes } from "./ContextFiles";

export interface ContextInput {
  /** Context in use as a percentage of the model's whole window (a string: "33", or "8.3" once estimated). */
  pct: string;
  /** The model's whole context window, in tokens. */
  max: number;
  /** Tokens in context now. */
  tokens: number;
  /** Where auto-compaction starts, in tokens; 0 when no window is configured. */
  compactAt: number;
  estimated: boolean;
}

/**
 * The configured auto-compact window in tokens, capped at the model's window, or 0 when none is set. Claude Code reads it
 * from CLAUDE_CODE_AUTO_COMPACT_WINDOW, then the model's own modelSettings entry, then the top-level autoCompactWindow.
 */
export function compactionLine(state: State, max: number): number {
  const id = string(object(state.input.model).id).replace(/\[.*\]$/, "");
  const perModel = object(object(state.settings.modelSettings)[id]).autoCompactWindow;
  const env = Number(state.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  const size = Number.isFinite(env) && env > 0 ? env : number(perModel) || number(state.settings.autoCompactWindow);
  return size >= 100000 ? Math.min(size, max) : 0;
}

const memo = new WeakMap<State, ContextInput>();

const bytesOf = (path: string): number => { try { return statSync(path).isFile() ? statSync(path).size : 0; } catch { return 0; } };
const countMd = (dir: string): number => { try { return readdirSync(dir).filter(f => f.endsWith(".md") && existsSync(join(dir, f))).length; } catch { return 0; } };

/** The git context block's share of a fresh session: about 2,000 characters of status plus branch and commits. */
const GIT_BLOCK_TOKENS = 1100;

/** Tokens a fresh session starts with, before the first API call reports any. Reads file sizes only; never spawns. */
function estimateTokens(state: State): number {
  let est = 5000 + 12000; // harness system prompt + tool definitions
  let bytes = bytesOf(join(state.root, "CONSTITUTION.md"));
  for (const rel of claudeImports(state)) bytes += bytesOf(`${state.claude}/${rel}`);
  // Only this session's project memory loads, so only its file is read (Claude Code names the folder after the cwd).
  const dir = string(object(state.input.workspace).current_dir) || string(state.input.cwd) || ".";
  bytes += bytesOf(join(state.claude, "projects", dir.replace(/[^A-Za-z0-9]/g, "-"), "memory", "MEMORY.md"));
  bytes += skillsDescriptionBytes(state);
  est += Math.trunc(bytes / 4);
  let agents = countMd(join(state.root, "agents"));
  try { for (const plugin of readdirSync(join(state.root, ".plugins"))) agents += countMd(join(state.root, ".plugins", plugin, "agents")); } catch { /* no plugins */ }
  est += agents * 200;
  // The git block (status, branch, recent commits) gets a fixed allowance. Measuring it meant a `git status` on the
  // render path, 120-160 ms a session start and up to a second, for a placeholder the first API call replaces.
  est += GIT_BLOCK_TOKENS;
  return est + 3500 + 3000; // dynamic context hook; first message and startup reminders
}

/**
 * Machine-wide, per model: the last session's first real reading and the heuristic that session started with.
 * Keyed by model because the startup load (tool schemas, MCP, skills) differs between models.
 */
const lastBaseline = (state: State): string =>
  `startup-baseline-last-${(string(object(state.input.model).id) || "default").replace(/[^A-Za-z0-9._-]/g, "_")}.sh`;
const FIRST_TURN_SCAN = 4 * 1024 * 1024;

/** Input tokens the transcript's first main-thread API response carried; null until that response is written. */
export function firstTurnTokens(lines: string[]): number | null {
  for (const line of lines) {
    let entry: Record<string, unknown>;
    try { entry = object(JSON.parse(line)); } catch { continue; }
    const usage = entry.type === "assistant" && !entry.isSidechain ? object(object(entry.message).usage) : null;
    if (!usage) continue;
    const total = number(usage.input_tokens) + number(usage.cache_creation_input_tokens) + number(usage.cache_read_input_tokens);
    if (total > 0) return total;
  }
  return null;
}

/**
 * Once per session, on its first real reading: store the first turn's tokens from the transcript (so a resumed
 * session's history never becomes the baseline) beside the heuristic this session started with.
 */
function recordBaseline(state: State, size: number): void {
  const marker = `startup-baseline-${state.session}.sh`;
  if (state.cache.text(marker) !== null || !state.transcript || !existsSync(state.transcript)) return;
  let first: number | null = null, length = 0;
  try {
    length = statSync(state.transcript).size;
    const fd = openSync(state.transcript, "r"), buffer = Buffer.alloc(Math.min(FIRST_TURN_SCAN, length));
    try { readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
    // The last line of a capped read may be cut mid-record; a cut line fails JSON.parse and is skipped.
    first = firstTurnTokens(buffer.toString("utf8").split("\n"));
  } catch { first = null; }
  if (first === null) {
    if (length > FIRST_TURN_SCAN) state.cache.put(marker, "_skipped=1\n"); // no first turn in reach; stop looking
    return;
  }
  const body = `_first_turn_tokens=${first}\n_heuristic_tokens=${estimateTokens(state)}\n_size=${size}\n`;
  state.cache.put(marker, body);
  state.cache.put(lastBaseline(state), body);
}

/**
 * Before the first reply: the last session's real first turn, moved by however much the heuristic has changed since.
 * The heuristic alone cannot see the harness tool schemas, MCP tools and instructions, or built-in and plugin skills,
 * so it opened well under the first real reading and the bar jumped on the first reply (public issue #3273). With no
 * earlier reading for this model and window (a new install), the heuristic stands alone.
 */
function startupEstimate(state: State, max: number): number {
  const heuristic = estimateTokens(state);
  const { _first_turn_tokens: first, _heuristic_tokens: then, _size: size } = numericAssignments(state.cache.text(lastBaseline(state)) ?? "");
  if (!first || !then || size !== max) return heuristic;
  return Math.max(heuristic, first + heuristic - then);
}

/**
 * The context percentage and window the CONTEXT row and FILES line read. Until the harness reports tokens
 * (0% and zero input) the percentage is estimated once per session and cached (`startup-estimate-<session>.sh`);
 * the session's first real reading then calibrates the next session's estimate (`startup-baseline-last-<model>.sh`).
 */
export function contextInput(state: State): ContextInput {
  const hit = memo.get(state);
  if (hit) return hit;
  const window = object(state.input.context_window);
  const rawPct = window.used_percentage;
  const max = number(window.context_window_size, 200000);
  const compactAt = compactionLine(state, max);
  const result: ContextInput = { pct: rawPct === undefined || rawPct === null || rawPct === false ? "0" : String(rawPct), max, tokens: 0, compactAt, estimated: false };
  if (result.pct === "0" && number(window.total_input_tokens) === 0) {
    const name = `startup-estimate-${state.session}.sh`;
    const cached = /^context_pct=([0-9.]+)$/m.exec(state.cache.text(name) ?? "");
    if (cached) result.pct = cached[1];
    else {
      const estimate = startupEstimate(state, max);
      const x10 = Math.trunc((estimate * 1000) / max);
      result.pct = `${Math.trunc(x10 / 10)}.${x10 % 10}`;
      state.cache.put(name, `_est=${estimate}\ncontext_pct=${result.pct}\nstartup_tokens=${estimate}\n`);
    }
    result.estimated = true;
    result.tokens = Math.round((Number(result.pct) * max) / 100);
  } else {
    // Claude Code reports used_percentage against the auto-compact window when one is set, so 100% there is the
    // compaction line and never the model's limit. The row shows the whole window: the tokens in context when the
    // harness sends them, else the percentage scaled back from the window it was measured against.
    const usage = object(window.current_usage);
    const reported = number(usage.input_tokens) + number(usage.cache_creation_input_tokens) + number(usage.cache_read_input_tokens);
    result.tokens = reported > 0 ? reported : Math.round(((Number(result.pct) || 0) * (compactAt || max)) / 100);
    result.pct = String(Math.round((result.tokens * 1000) / max) / 10);
    recordBaseline(state, max);
  }
  memo.set(state, result);
  return result;
}
