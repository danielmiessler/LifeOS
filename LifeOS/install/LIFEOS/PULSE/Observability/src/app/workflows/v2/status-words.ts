// The Status column's words. A workflow that has never run says so in plain words in a quiet colour; "unknown" is kept
// for one that has a recorded run whose outcome the scheduler could not give.

import type { Health, WorkflowRecord } from "../shared";

export const SHORT_HEALTH: Record<Health, string> = { fail: "failing", warn: "open finding", unknown: "unknown", ok: "ok", "on-demand": "on demand", off: "disabled" };

export interface StatusWords {
  text: string;
  /** Drawn in the muted colour, not as a state to act on. */
  quiet: boolean;
  /** The sentence for the tooltip when it differs from the health's own label. */
  title?: string;
}

export function statusWords(h: Health, ev: Pick<WorkflowRecord["evidence"], "lastRunAt" | "kind">): StatusWords {
  if (h !== "unknown" || ev.lastRunAt) return { text: SHORT_HEALTH[h], quiet: false };
  if (ev.kind === "none") return { text: "no record yet", quiet: true, title: "Nothing records this workflow's runs yet" };
  return { text: "not run yet", quiet: true, title: "No run of this workflow has been recorded yet" };
}
