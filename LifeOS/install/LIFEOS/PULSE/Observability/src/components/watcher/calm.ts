/**
 * The watcher's first view on a fresh install (Pulse ISA F67, wave 8). /watcher reads the reader's own machine, so it is
 * never a sample; but while most of its checks still wait for a first reading, the watchers have not run yet and the few
 * readings in hand are a machine being met, not a system that has gone wrong. Until then the page draws calmly: a check
 * past its line reads "to review" in a calm accent instead of a red "wrong", and the rest say they have not been read
 * yet. Once most checks have a reading the page draws every state in its alarm colours as before (ISC-1331).
 */
import { SERIES } from "@/lib/halo-series";

export type CheckState = "ok" | "watch" | "bad" | "unknown";

/** True while more checks wait for a first reading than have one: the watchers have not run on this install yet. Pure. */
export function isFirstRun(counts: Readonly<Record<CheckState, number>>): boolean {
  const known = (counts.ok ?? 0) + (counts.watch ?? 0) + (counts.bad ?? 0);
  return (counts.unknown ?? 0) > known;
}

/** The calm accents a first view draws "to review" and "worth a glance" in: series colours, never the alarm roles. */
export const CALM_BAD = SERIES[4];
export const CALM_WATCH = SERIES[1];

/** A state's colour: the alarm roles once the watchers report, the calm accents in a first view. Pure. */
export function stateColors(calm: boolean): Record<CheckState, string> {
  return calm
    ? { ok: SERIES[2], watch: CALM_WATCH, bad: CALM_BAD, unknown: "var(--pewter)" }
    : { ok: SERIES[2], watch: "var(--warn)", bad: "var(--flare)", unknown: "var(--pewter)" };
}

/** A state's word: "Wrong" once the watchers report, "To review" in a first view (Pulse ISA F67, wave 9). Pure. */
export function stateLabels(calm: boolean): Record<CheckState, string> {
  return calm
    ? { ok: "Healthy", watch: "Worth a glance", bad: "To review", unknown: "Not read yet" }
    : { ok: "Healthy", watch: "Watch", bad: "Wrong", unknown: "Waiting" };
}

/** An alarm colour drawn in a first view's calm accent instead; every other colour unchanged. Pure. */
export function calmTone(color: string, calm: boolean): string {
  if (!calm) return color;
  if (color === "var(--flare)") return CALM_BAD;
  if (color === "var(--warn)") return CALM_WATCH;
  return color;
}
