/**
 * One Replay row per delegate run (Worker.ts lanes and the helpers the agent wrappers call): which model ran,
 * where, for how long, how it ended and how many tokens it spent. This is the record the fleet and the
 * analytics read, so a run on any machine lands in the one record (Router ISA R320).
 *
 * Stream `worker-run`, owned by this file. Observability never breaks the run it observes: every failure is
 * returned as a string, never thrown, except an InvariantViolation.
 *
 * @version 1.0.0.1
 */
import { hostname } from "node:os";
import { readFileSync } from "node:fs";
import { invariant, InvariantViolation } from "../Invariant";

export type Tokens = { input: number; cached_input: number; output: number; reasoning_output?: number };

/** Why a run left the plan or was not served by it: the closed list a worker-run row may carry (Router R449). */
export const REASON_CODES = ["signed-out", "tool-denied", "plan-limit", "model-not-on-plan", "file-too-large", "sandbox", "timeout", "schema-mismatch", "no-answer", "not-installed", "switched-off", "setup-failed", "agy-error", "key-only", "other"] as const;
export type ReasonCode = (typeof REASON_CODES)[number];
export type PlanFailure = { code: ReasonCode; reason: string };

export function keyAllowed(code: ReasonCode): boolean {
  return code === "model-not-on-plan" || code === "file-too-large" || code === "key-only" || code === "switched-off";
}

export function keyBlockedReason({ code, reason }: PlanFailure): string | null {
  return keyAllowed(code) ? null : `[${code}] ${reason}; the key is not used for a model the plan serves`;
}

export type WorkerRun = {
  agent: string;            // Sol, Neon, Astra …
  lane?: string;            // the CROSS_VENDOR key, when the launch named one
  /** agy is the Gemini models on the Antigravity plan (GeminiProgress.ts runAgy, 2026-11-22); gemini is the API-key fallback. */
  runner: "codex" | "gemini" | "agy" | "claude";
  model: string;            // what the run was given
  observed_model?: string | null;
  effort?: string;
  sandbox?: string;         // workspace-write | read-only
  slug: string;
  cwd?: string | null;
  verdict: string;
  exit_code?: number | null;
  duration_ms: number;
  tokens: Tokens | null;    // null when the CLI reported none
  parent_run?: string | null;
  /** The Fleet machine the model ran on when it was not this one (Fleet ISA F11); absent means here. */
  host?: string;
  /** Why a run left the plan for the API key, or why the plan did not serve it (Router R449). */
  reason?: string;
};

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** Token totals across every codex `turn.completed` event in an events file; null when there are none. Pure over the file. */
export function codexTokens(eventsFile: string, fromByte = 0): Tokens | null {
  let text = "";
  // From `fromByte` on: a slug's events file collects every run on it, and a run counts only its own turns (Harness ISA ISC-15).
  try { text = readFileSync(eventsFile).subarray(Math.max(0, fromByte)).toString("utf8"); } catch { return null; }
  let seen = false; const t: Tokens = { input: 0, cached_input: 0, output: 0, reasoning_output: 0 };
  for (const line of text.split("\n")) {
    if (!line.includes("turn.completed")) continue;
    try {
      const e = JSON.parse(line) as { type?: string; usage?: Record<string, unknown> };
      if (e.type !== "turn.completed" || !e.usage) continue;
      seen = true;
      t.input += count(e.usage.input_tokens); t.cached_input += count(e.usage.cached_input_tokens);
      t.output += count(e.usage.output_tokens); t.reasoning_output! += count(e.usage.reasoning_output_tokens);
    } catch { /* a torn line */ }
  }
  return seen ? t : null;
}

/** Token totals from the Gemini CLI's `-o json` stats for one model; null when it printed none. Pure. */
export function geminiTokens(stats: unknown, model: string): Tokens | null {
  const t = (stats as { models?: Record<string, { tokens?: Record<string, unknown> }> } | undefined)?.models?.[model]?.tokens;
  if (!t) return null;
  return { input: count(t.prompt), cached_input: count(t.cached), output: count(t.candidates) + count(t.thoughts), reasoning_output: count(t.thoughts) };
}

/** The usage from one generateContent response. Output includes the thinking share. */
export function geminiApiTokens(usage: unknown): Tokens | null {
  if (!usage || typeof usage !== "object") return null;
  const t = usage as Record<string, unknown>;
  return { input: count(t.promptTokenCount), cached_input: count(t.cachedContentTokenCount), output: count(t.candidatesTokenCount) + count(t.thoughtsTokenCount), reasoning_output: count(t.thoughtsTokenCount) };
}

/** Sum the usage reported by two turns or continuation hops. */
export function addTokens(a: Tokens | null, b: Tokens | null): Tokens | null {
  if (!a || !b) return a ?? b;
  return { input: a.input + b.input, cached_input: a.cached_input + b.cached_input, output: a.output + b.output, reasoning_output: (a.reasoning_output ?? 0) + (b.reasoning_output ?? 0) };
}

/** The short machine name this run executed on ("desktop", "studio"). Pure over the OS. */
export const machine = (): string => hostname().split(".")[0]!.toLowerCase();

/** The Replay input for one run. Pure. */
export function workerRunRow(run: WorkerRun, env: Record<string, string | undefined> = process.env, host = run.host ?? machine()) {
  invariant(typeof run.agent === "string" && run.agent.length > 0 && run.agent.length <= 64, "a worker run names its agent");
  invariant(typeof run.slug === "string" && run.slug.length > 0 && run.slug.length <= 200, "a worker run names its slug");
  invariant(Number.isFinite(run.duration_ms) && run.duration_ms >= 0, "duration is a non-negative number");
  invariant(run.reason === undefined || (REASON_CODES as readonly string[]).includes(run.reason), "a worker run's reason is one of REASON_CODES, never free text");
  const session = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || undefined;
  return {
    writer: `tool:${run.runner === "codex" || run.runner === "claude" ? "CodexProgress" : "GeminiProgress"}`,
    stream: "worker-run", kind: run.verdict, session, ref: run.slug,
    title: `${run.agent} ${run.verdict} on ${host} in ${Math.round(run.duration_ms / 1000)}s`,
    data: { ...run, host, parent_run: run.parent_run ?? env.LIFEOS_PARENT_RUN_ID ?? null },
  };
}

/** Append one run to the record. Returns "recorded", "spooled: …", "refused: …" or "unavailable: …"; never throws for an operational failure. */
export function recordWorkerRun(run: WorkerRun, env: Record<string, string | undefined> = process.env): string {
  if (env === process.env && env.NODE_ENV === "test" && !env.STATVS_DIR) return "skipped: test without an isolated record";
  try {
    const row = workerRunRow(run, env);
    // Lazy, as CommitOwn does: a broken record never stops a worker from starting.
    const { append } = require("../../REPLAY/index") as typeof import("../../REPLAY/index");
    const r = append(row);
    if (r.ok) return "recorded";
    return "spooled" in r ? `spooled: ${(r as { reason?: string }).reason ?? ""}` : `refused: ${(r as { refused: string }).refused}`;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    return `unavailable: ${e instanceof Error ? e.message : String(e)}`;
  }
}
