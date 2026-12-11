/**
 * Route — the deterministic routing table for the ComputerUse skill.
 *
 * One rule, readable and auditable:
 *   - Any intent tagged `verify` or `evidence` routes to `interceptor`. Always.
 *     No handle state, failure count, or backend availability changes this.
 *   - An `act` intent with a handle (DOM node, AX element, CLI, API) routes to
 *     `interceptor`.
 *   - An `act` intent with no handle routes to `claude`, the one vision leg.
 *   - After two Interceptor failures on the same step, that step escalates to
 *     `claude` — but only when the Interceptor health preflight passed. A failed
 *     preflight means "tool broken", not "no handle", and the run is refused.
 *
 * Pure logic. No machine access. Tests: ../Tests/Route.test.ts
 *
 * @version 1.0.0.0
 */

export type Backend = "interceptor" | "claude";
export type Intent = "act" | "verify" | "evidence";

export interface RouteInput {
  intent: Intent;
  /** A DOM node, AX element, CLI command, or API the deterministic path can address. */
  hasHandle: boolean;
  /** Interceptor failures already recorded on THIS step. */
  interceptorFailures?: number;
  /** Result of the Interceptor health preflight for this run. */
  interceptorHealthy?: boolean;
}

export type RouteDecision =
  | { backend: Backend; reason: RouteReason; escalated: boolean }
  | { backend: null; refused: RefusalReason };

export type RouteReason =
  | "evidence-path"
  | "has-handle"
  | "no-handle"
  | "escalated-after-2-failures";

export type RefusalReason = "interceptor-preflight-failed";

/** How many Interceptor failures on one step hand that step to the vision leg. */
export const ESCALATION_THRESHOLD = 2;

export function route(input: RouteInput): RouteDecision {
  const failures = input.interceptorFailures ?? 0;
  const healthy = input.interceptorHealthy ?? true;

  // Constitutional №2: evidence never leaves Interceptor. Checked first so no
  // later branch can override it.
  if (input.intent === "verify" || input.intent === "evidence") {
    return { backend: "interceptor", reason: "evidence-path", escalated: false };
  }

  if (!healthy) {
    // A broken Interceptor is not a missing handle. Refuse rather than route the
    // whole run to the vision leg.
    return { backend: null, refused: "interceptor-preflight-failed" };
  }

  if (input.hasHandle) {
    if (failures >= ESCALATION_THRESHOLD) {
      return { backend: "claude", reason: "escalated-after-2-failures", escalated: true };
    }
    return { backend: "interceptor", reason: "has-handle", escalated: false };
  }

  return { backend: "claude", reason: "no-handle", escalated: false };
}
