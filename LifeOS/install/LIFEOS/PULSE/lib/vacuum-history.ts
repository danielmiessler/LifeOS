/**
 * Vacuum history for the house poller (Pulse ISA ISC-844).
 *
 * A robot reports only what it is doing now. The poller keeps two facts the robot
 * cannot: when it entered its current phase (some models report 0 mission minutes
 * the whole run), and, while it is out of reach, when it was last heard and what
 * it was doing then. Pure: previous robots + this poll's robots in, robots out.
 */

export interface LastKnown { phase: string | null; label: string | null; battery: number | null }

export interface RobotRecord {
  slug: string;
  reachable: boolean;
  phase?: string | null;
  label?: string | null;
  battery?: number | null;
  phaseSince?: string;
  lastSeen?: string;
  last?: LastKnown;
  /** A held reading: the robot missed this poll, so these are its last values, from lastSeen. */
  stale?: boolean;
  [key: string]: unknown;
}

/** How long a missed robot keeps its last reading before it reads out of reach (a busy robot misses one poll). */
export const HOLD_MS = 5 * 60_000;

export function withVacuumHistory(previous: RobotRecord[], current: RobotRecord[], at: string, previousAt?: string): RobotRecord[] {
  const bySlug = new Map(previous.map((r) => [r.slug, r]));
  return current.map((robot) => {
    const before = bySlug.get(robot.slug);
    if (robot.reachable) {
      const samePhase = before?.reachable === true && before.phase === robot.phase && typeof before.phaseSince === "string";
      return { ...robot, phaseSince: samePhase ? before!.phaseSince! : at, lastSeen: at, stale: false };
    }
    // Missed one poll but answered within HOLD_MS: hold its last reading, marked stale.
    const heardAt = before?.reachable && before.lastSeen ? Date.parse(before.lastSeen) : NaN;
    if (before?.reachable && Number.isFinite(heardAt) && Date.parse(at) - heardAt < HOLD_MS) {
      return { ...before, stale: true, missed: typeof robot.error === "string" ? robot.error : "no answer" };
    }
    // Out of reach: carry the last time it answered and what it was doing, never a current reading.
    const lastSeen = before?.reachable ? before.lastSeen ?? previousAt : before?.lastSeen;
    const last: LastKnown | undefined = before?.reachable
      ? { phase: before.phase ?? null, label: before.label ?? null, battery: before.battery ?? null }
      : before?.last;
    return { ...robot, ...(lastSeen ? { lastSeen } : {}), ...(last ? { last } : {}) };
  });
}
