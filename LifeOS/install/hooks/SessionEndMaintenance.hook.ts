#!/usr/bin/env bun
/**
 * @version 1.0.0.2
 * SessionEndMaintenance.hook.ts — the one SessionEnd maintenance hook
 *
 * PURPOSE:
 * Runs, in one process and in a fixed order, the session-end maintenance that five
 * separate registrations used to run (WorkCompletionLearning, SessionCleanup,
 * UpdateCounts, DocIntegrity, IntegrityCheck). Those five carried no `timeout`, so
 * Claude Code gave each 1.5 s and cut whatever was still running; the IntegrityCheck
 * name also collided with the `/ic` tool it never ran (FUNCTIONHOOKS ISA ISC-240).
 *
 * TRIGGER: SessionEnd — registered once, as
 *   `bun $HOME/.claude/hooks/SessionEndMaintenance.hook.ts` with `timeout` SESSION_END_TIMEOUT_S.
 *
 * STEPS, in order (STEP_NAMES). Each is isolated: a throw, or an async step that runs past
 * its budget, is logged by name and the next step runs.
 *   1 work-completion-learning   WorkCompletionLearning.hook.ts run()
 *   2 session-cleanup            SessionCleanup.hook.ts run() — after 1, which reads the state it clears
 *   3 usage-cache                handlers/UpdateCounts handleUpdateCounts()
 *   4 arch-summary               handlers/RebuildArchSummary          ┐
 *   5 memory-dir                 handlers/MemoryDirIntegrity          │ the former DocIntegrity hook
 *   6 knowledge-schema           handlers/RebuildKnowledgeSchema      │
 *   7 knowledge-conformance      handlers/KnowledgeConformance        ┘
 *   8 system-integrity           handlers/SystemIntegrity — hands significant LifeOS changes to
 *                                IntegrityMaintenance.ts (the SYSTEMUPDATES narrative). Not `/ic`.
 * Steps 4–8 run only when the payload carries a transcript_path, as the two hooks they came
 * from did; a payload without one is noted in hook-io-fallback.jsonl.
 *
 * TIMEOUT: Claude Code (read in 2.1.319) gives a SessionEnd command hook its own `timeout`,
 * or 1.5 s when it has none, and bounds the whole SessionEnd phase at the largest per-hook
 * timeout, capped at 60 s. SESSION_END_TIMEOUT_S covers the stdin wait plus every step's
 * budget plus a margin (asserted in SessionEndMaintenance.test.ts). The budgets
 * leave room for cold file caches and large transcripts while respecting each
 * step's own bounds. For example, usage-cache waits at most 3 s
 * (keychain) + 3 s (usage fetch) + 5 s (cost fetch), and arch-summary kills its generator at 8 s.
 * Each run's per-step wall time goes to MEMORY/OBSERVABILITY/session-end-timing.jsonl (the
 * hook-timing row shape), so the budgets can be re-measured. It is kept out of hook-timing.jsonl,
 * whose /ic hook-latency grade is for work that runs on every turn.
 *
 * OUTPUT: stderr only (Claude Code shows SessionEnd output to no one). Exit 0 always.
 */

import { run as captureWorkLearning } from './WorkCompletionLearning.hook';
import { run as cleanupSession } from './SessionCleanup.hook';
import { handleUpdateCounts } from './handlers/UpdateCounts';
import { handleRebuildArchSummary } from './handlers/RebuildArchSummary';
import { handleMemoryDirIntegrity } from './handlers/MemoryDirIntegrity';
import { handleRebuildKnowledgeSchema } from './handlers/RebuildKnowledgeSchema';
import { handleKnowledgeConformance } from './handlers/KnowledgeConformance';
import { handleSystemIntegrity } from './handlers/SystemIntegrity';
import { parseTranscript } from '../LIFEOS/TOOLS/TranscriptParser';
import { parseHookStdin, isString } from './lib/hook-input';
import { recordMissingTranscript } from './lib/hook-io';
import { HookTimer } from './lib/hook-timing';
import { lifeosPath } from './lib/paths';
import { invariant } from '../LIFEOS/TOOLS/Invariant';

/** The `timeout` the SessionEnd registration carries, in seconds. */
export const SESSION_END_TIMEOUT_S = 45;
/** How long the hook waits for its stdin payload before running without one. */
export const STDIN_WAIT_MS = 3_000;
/** Headroom left under the timeout for process start, imports and the timing write. */
export const MARGIN_MS = 3_000;
/** One row per run: per-step wall time and the steps that failed or overran. */
export const SESSION_END_TIMING_PATH = lifeosPath('MEMORY', 'OBSERVABILITY', 'session-end-timing.jsonl');

/** The SessionEnd payload fields the steps use. */
export interface SessionEndInput {
  sessionId: string | undefined;
  /** Set only when the payload carried a string transcript_path. */
  transcriptPath: string | undefined;
  hookEventName: string;
  /** The parsed payload, or null when stdin was empty, timed out or did not parse. */
  raw: Record<string, unknown> | null;
}

export interface MaintenanceStep {
  name: string;
  /** Longest the step may run before the hook moves on. Only an async step can be cut short. */
  budgetMs: number;
  /** False when the step needs a transcript_path the payload did not carry. */
  runs: (input: SessionEndInput) => boolean;
  run: (input: SessionEndInput) => void | Promise<void>;
}

export type StepStatus = 'ok' | 'failed' | 'over-budget' | 'skipped';

export interface StepOutcome {
  name: string;
  status: StepStatus;
  ms: number;
  error?: string;
}

class StepOverBudget extends Error {
  constructor(name: string, budgetMs: number) {
    super(`${name} ran past its ${budgetMs} ms budget; moving on`);
  }
}

const always = (): boolean => true;
const withTranscript = (input: SessionEndInput): boolean => input.transcriptPath !== undefined;

/** The eight steps, in run order. */
export const STEPS: readonly MaintenanceStep[] = [
  { name: 'work-completion-learning', budgetMs: 2_000, runs: always, run: (i) => captureWorkLearning(i.sessionId) },
  { name: 'session-cleanup', budgetMs: 2_000, runs: always, run: (i) => { const reason = i.raw?.reason; return cleanupSession(i.sessionId, isString(reason) ? reason : undefined); } },
  { name: 'usage-cache', budgetMs: 12_000, runs: always, run: () => handleUpdateCounts() },
  { name: 'arch-summary', budgetMs: 9_000, runs: withTranscript, run: () => handleRebuildArchSummary() },
  { name: 'memory-dir', budgetMs: 2_000, runs: withTranscript, run: () => handleMemoryDirIntegrity() },
  { name: 'knowledge-schema', budgetMs: 2_000, runs: withTranscript, run: () => handleRebuildKnowledgeSchema() },
  { name: 'knowledge-conformance', budgetMs: 7_000, runs: withTranscript, run: () => handleKnowledgeConformance() },
  {
    name: 'system-integrity',
    budgetMs: 3_000,
    runs: withTranscript,
    run: (i) => {
      const transcriptPath = i.transcriptPath;
      invariant(transcriptPath !== undefined, 'system-integrity ran without a transcript_path');
      return handleSystemIntegrity(parseTranscript(transcriptPath), {
        session_id: i.sessionId ?? '',
        transcript_path: transcriptPath,
        hook_event_name: i.hookEventName,
      });
    },
  },
];

export const STEP_NAMES: readonly string[] = STEPS.map((s) => s.name);

/** Read stdin to its end, or give up after `waitMs` and return what arrived. */
export async function readStdinText(waitMs: number = STDIN_WAIT_MS, read: () => Promise<string> = () => Bun.stdin.text()): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(''), waitMs); });
  try {
    return await Promise.race([read().catch(() => ''), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Shape the payload text into the fields the steps use. Never throws. */
export function parseSessionEndInput(text: string): SessionEndInput {
  const empty: SessionEndInput = { sessionId: undefined, transcriptPath: undefined, hookEventName: 'SessionEnd', raw: null };
  if (!text.trim()) return empty;
  const parsed = parseHookStdin(text);
  if (!parsed.ok) {
    console.error(`[SessionEndMaintenance] stdin rejected: ${parsed.reason}`);
    return empty;
  }
  const v = parsed.value;
  return {
    sessionId: isString(v.session_id) && v.session_id ? v.session_id : undefined,
    transcriptPath: isString(v.transcript_path) && v.transcript_path ? v.transcript_path : undefined,
    hookEventName: isString(v.hook_event_name) ? v.hook_event_name : 'SessionEnd',
    raw: v,
  };
}

/** Run `fn`, rejecting with StepOverBudget when it has not settled after `budgetMs`. */
async function withinBudget(name: string, budgetMs: number, fn: () => void | Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StepOverBudget(name, budgetMs)), budgetMs); });
  try {
    await Promise.race([Promise.resolve().then(fn), over]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run every step in order. A step that throws or overruns is recorded and the next one runs;
 * a step whose `runs` says no is recorded as skipped. The timer, when given, gets each step's
 * wall time and the names of the ones that failed.
 */
export async function runSteps(steps: readonly MaintenanceStep[], input: SessionEndInput, timer?: HookTimer): Promise<StepOutcome[]> {
  const outcomes: StepOutcome[] = [];
  for (const step of steps) {
    if (!step.runs(input)) {
      outcomes.push({ name: step.name, status: 'skipped', ms: 0 });
      continue;
    }
    const t0 = performance.now();
    let status: StepStatus = 'ok';
    let error: string | undefined;
    try {
      await withinBudget(step.name, step.budgetMs, () => step.run(input));
    } catch (e) {
      status = e instanceof StepOverBudget ? 'over-budget' : 'failed';
      error = e instanceof Error ? e.message : String(e);
      console.error(`[SessionEndMaintenance] ${step.name} ${status}: ${error}`);
    }
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    if (timer) {
      timer.modules[step.name] = ms;
      if (status !== 'ok') timer.errors.push(step.name);
    }
    outcomes.push({ name: step.name, status, ms, ...(error !== undefined ? { error } : {}) });
  }
  return outcomes;
}

async function main(): Promise<void> {
  const input = parseSessionEndInput(await readStdinText());
  if (input.raw && input.transcriptPath === undefined) recordMissingTranscript(input.raw);
  const timer = new HookTimer('SessionEnd', { session_id: input.sessionId }, { alwaysLogMs: 0, path: SESSION_END_TIMING_PATH });
  const outcomes = await runSteps(STEPS, input, timer);
  timer.flush();
  console.error(`[SessionEndMaintenance] ${outcomes.map((o) => `${o.name}=${o.status}${o.status === 'skipped' ? '' : `(${o.ms}ms)`}`).join(' ')}`);
}

if (import.meta.main) {
  main()
    .catch((err) => console.error('[SessionEndMaintenance] Fatal:', err))
    .finally(() => process.exit(0));
}
