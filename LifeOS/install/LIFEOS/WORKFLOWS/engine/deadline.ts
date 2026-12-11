/**
 * How long a run may take, from its definition alone. Shared by the runner
 * (which presumes a claim dead past it) and the dispatcher (which kills the
 * run's CLI past it). A separate fallback deadline could interrupt steps with a longer
 * combined budget before the runner writes its ledger entry (Workflows ISA ISC-321).
 * This module has no runner imports so the dispatcher stays light.
 */
import type { DefinitionV2 } from "./format.ts";
import { retryDelayMs } from "./steps/policy.ts";

/** How long a human step may wait before its run counts as abandoned, when the step declares no timeout: seven days. */
export const DEFAULT_HUMAN_WAIT_MS = 7 * 86_400_000;
/** A command step with no timeout of its own (or in `defaults`) gets this one: ten minutes. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
/** Slack added to the summed step budgets before a claim's run counts as dead. */
export const DEADLINE_SLACK_MS = 60_000;

/**
 * When a run that has not written its ledger line is presumed dead: the
 * workflow's own `deadline_ms` when it has one, otherwise the most every step
 * could take one after another (each timeout times its attempts, plus retry
 * delays), plus a minute of slack.
 */
export function runDeadlineMs(def: DefinitionV2): number {
  if (def.deadline_ms !== undefined) return def.deadline_ms + DEADLINE_SLACK_MS;
  let total = 0;
  for (const step of Object.values(def.steps)) {
    const timeout = step.timeout_ms ?? (step.kind === "human" ? DEFAULT_HUMAN_WAIT_MS : def.defaults?.timeout_ms ?? DEFAULT_COMMAND_TIMEOUT_MS);
    const retries = step.retries ?? def.defaults?.retries ?? 0;
    const delay = step.retry_delay_ms ?? def.defaults?.retry_delay_ms ?? 0;
    total += timeout * (retries + 1);
    for (let attempt = 2; attempt <= retries + 1; attempt++) total += retryDelayMs(attempt, delay, step.retry_backoff, step.retry_delay_max_ms);
  }
  return total + DEADLINE_SLACK_MS;
}
