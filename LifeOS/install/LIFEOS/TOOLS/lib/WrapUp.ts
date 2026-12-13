/**
 * @version 1.0.0.0
 * WrapUp.ts — what every worker lane does when a run reaches its time limit, and which failures earn a second try
 * (Agents ISA F18). Both runners can resume a conversation (`agy --conversation` or `codex exec resume`), so the helper stops
 * the turn a little before the limit and spends what it kept on one closing turn that asks for the findings so far.
 * Pure: no I/O, no secrets.
 */
import type { PlanFailure } from "./WorkerRun";

/** The closing turn's whole prompt. It asks for no new work, so it fits a read-only run and a build alike, and for a short
 *  answer that fits the remaining time. */
export const WRAP_UP_PROMPT = "Time is up. Stop here: run no more commands and read nothing more. Give what you have so far as your final answer, most important first, in at most about 800 words: your findings, or the work done, each with the file and line it rests on. End with one line naming what you did not get to.";

/** A limit shorter than this leaves no room for a closing turn; such a run ends as it always did. */
export const WRAP_UP_MIN_MS = 120_000;

/** How far past the caller's limit a closing turn may run. */
export const WRAP_UP_GRACE_MS = 120_000;

export type WrapUpPlan = { /** when the main turn is stopped */ mainMs: number; /** the closing turn's own hard limit */ wrapMs: number };

/**
 * How a time limit is split. The closing turn's time comes out of the caller's limit (a tenth, between 40 and 180
 * seconds), so the caller's deadline still means an answer by about then; the closing turn may run two minutes past
 * it before it is stopped too. Null when the limit is too short to split.
 */
export function wrapUpPlan(timeoutMs: number): WrapUpPlan | null {
  if (!Number.isFinite(timeoutMs) || timeoutMs < WRAP_UP_MIN_MS) return null;
  const reserve = Math.min(180_000, Math.max(40_000, Math.round(timeoutMs / 10)));
  return { mainMs: timeoutMs - reserve, wrapMs: reserve + WRAP_UP_GRACE_MS };
}

/** The closing turn's limit against one absolute deadline: the caller's limit plus the grace, counted from the run's start, so time spent stopping the main turn is not given twice. Never under 20 seconds. */
export function closingLimitMs(startMs: number, timeoutMs: number, nowMs: number = Date.now()): number {
  return Math.max(20_000, startMs + timeoutMs + WRAP_UP_GRACE_MS - nowMs);
}

/** Whether an answer is marked partial: the closing turn gave it, or a run that reached its limit left any answer at all. An answer at the limit is never handed back unmarked. */
export function answerIsPartial(verdict: string, finalMessage: string, closingAnswered: boolean): boolean {
  return verdict === "timeout" && (closingAnswered || finalMessage.trim().length > 0);
}

/** The reason a run that reached its limit reports, in plain words. */
export function limitReason(timeoutMs: number, partial: boolean): string {
  const s = Math.round(timeoutMs / 1000), span = s >= 60 && s % 60 === 0 ? `${s / 60}-minute` : `${s}-second`;
  return partial ? `reached its ${span} limit; the answer is what it had found by then` : `reached its ${span} limit before it gave an answer`;
}

/** The reason a helper stopped by a signal reports. */
export function stoppedReason(signal: string, durationMs: number): string {
  return `stopped by ${signal} from its caller after ${Math.round(durationMs / 1000)}s, before it finished`;
}

/**
 * A service error that passes: the same request a moment later usually works. Read only from a runner's own error
 * field, never from a model's answer.
 */
const TRANSIENT = /\b(?:NOT_FOUND|UNAVAILABLE|INTERNAL) \(code \d+\)|\(code (?:404|500|502|503|504)\)|Requested entity was not found|stream reading error|unexpected EOF|ECONNRESET|socket hang up|connection reset/i;
export function isTransient(reason: string | null | undefined): boolean {
  return typeof reason === "string" && TRANSIENT.test(reason);
}

/** Whether enough of the limit is left to run again: two minutes, and two fifths of the limit. */
export function worthRetry(timeoutMs: number, leftMs: number): boolean {
  return leftMs >= WRAP_UP_MIN_MS && leftMs >= timeoutMs * 0.4;
}

/** A recoverable plan failure earns one more attempt within the time left (Router R450). */
export async function planWithRetry<T extends { served: true } | ({ served: false } & PlanFailure)>(
  run: (budgetMs?: number) => Promise<T>, timeoutMs: number, elapsedMs: () => number,
  options: { hasSignIn: () => boolean; reportSignedOut: (reason: string) => void; note?: (failure: PlanFailure, leftMs: number) => void },
): Promise<T> {
  const first = await run();
  if (first.served) return first;
  const left = timeoutMs - elapsedMs();
  const signedInRefused = first.code === "signed-out" && options.hasSignIn();
  const retry = first.code === "no-answer" || (first.code === "agy-error" && isTransient(first.reason)) || signedInRefused;
  if (!retry || !worthRetry(timeoutMs, left)) {
    // A signed-in home the plan refused is reported even when there is no time to try again (Router R424).
    if (signedInRefused) options.reportSignedOut(first.reason);
    return first;
  }
  options.note?.(first, left);
  const second = await run(left);
  if (!second.served && second.code === "signed-out" && options.hasSignIn()) options.reportSignedOut(second.reason);
  return second;
}
