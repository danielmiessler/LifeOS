/**
 * Whether a work-board issue is still current work, for every surface that ranks
 * the board for a human (Pulse /today Top work, Prioritize). An issue labelled
 * `stale`, or untouched for IDLE_DAYS, has stopped being worked; ranking it as a
 * fire is how /today kept #1274 at the top for 19 days (Pulse ISA ISC-51).
 * Idle issues are left out of rankings and counted, never closed here.
 */

export const IDLE_DAYS = 14;

export interface BoardIssue {
  labels?: string[];
  updatedAt?: string | null;
}

export function isIdle(issue: BoardIssue, now: number, idleDays = IDLE_DAYS): boolean {
  if ((issue.labels ?? []).some((l) => /^(?:Status:)?stale$/i.test(l))) return true;
  const t = issue.updatedAt ? Date.parse(issue.updatedAt) : NaN;
  return Number.isFinite(t) && now - t > idleDays * 86_400_000;
}
