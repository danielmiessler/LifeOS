/** Vigil tick freshness probe. @version 0.0.2.0 */
import { join } from "node:path";
import { readJson } from "./State";

export const HEARTBEAT_STALE_MS = 10 * 60_000;

export function readLastTick(stateDir: string): number | null {
  const tick = readJson<{ ts?: string } | null>(join(stateDir, "last-tick.json"), null);
  const ts = tick?.ts ? Date.parse(tick.ts) : NaN;
  return Number.isFinite(ts) ? ts : null;
}

export function heartbeatStale(now: Date, stateDir: string): boolean {
  const tick = readLastTick(stateDir);
  return tick === null || now.getTime() - tick > HEARTBEAT_STALE_MS;
}
