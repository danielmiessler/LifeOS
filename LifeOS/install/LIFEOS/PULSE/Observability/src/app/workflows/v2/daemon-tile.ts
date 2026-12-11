// The "Running daemons" readout. A dispatcher that was never installed is a setup state, not a fault: it reads in the
// quiet colour with plain words. A daemon that has run, or is loaded, and is no longer up keeps the warning colour.

import type { WorkflowRecord } from "../shared";

export type DaemonTileFacts = Pick<WorkflowRecord, "installed"> & { evidence: Partial<Pick<WorkflowRecord["evidence"], "lastRunAt">> };

/**
 * Plain words when every daemon is absent from the scheduler and none has ever run, else null.
 * "Never installed" is read from the records themselves: no daemon is loaded and none has a recorded run.
 */
export function daemonSetupWords(daemons: readonly DaemonTileFacts[], running: number | null): string | null {
  if (running !== 0 || daemons.length === 0) return null;
  if (daemons.some((d) => d.installed === "loaded" || d.evidence.lastRunAt)) return null;
  return daemons.some((d) => d.installed === "on-disk") ? "installed, not started yet" : "not installed yet";
}

export interface DaemonTile {
  value: string | number;
  unit: string;
  /** "warn" for a daemon that is down; "neutral" (quiet) for a setup state; undefined for the default tint. */
  dim: "warn" | "neutral" | undefined;
  sub: string;
}

export function daemonTile(
  stats: { daemons: number; daemonsRunning: number | null; daemonSetup: string | null },
  liveProblem: string | null,
): DaemonTile {
  const { daemons, daemonsRunning, daemonSetup } = stats;
  // No always-on workflow at all: "0 of 0, all up" reads as broken, so say there is none (Pulse ISA ISC-1340).
  if (daemons === 0) return { value: "none", unit: "", dim: "neutral", sub: "no always-on workflow installed" };
  if (daemonSetup) return { value: daemonsRunning ?? "—", unit: `of ${daemons}`, dim: "neutral", sub: daemonSetup };
  return {
    value: daemonsRunning ?? "—",
    unit: `of ${daemons}`,
    dim: daemonsRunning != null && daemonsRunning < daemons ? "warn" : undefined,
    sub: daemonsRunning == null ? (liveProblem ?? "the scheduler could not be read") : daemonsRunning < daemons ? `${daemons - daemonsRunning} not running` : "all up",
  };
}
