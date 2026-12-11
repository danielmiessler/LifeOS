/**
 * The achilles-banner source's sample (Pulse ISA F67): the /api/achilles/banner answer for an install that has recorded
 * no weakness and never run a security audit. It is read off the achilles sample's own findings exactly as the module
 * reads the reader's registry (open or in progress, critical or high, worst first and then oldest first), so the strip
 * at the top of every page names the same findings a sampled /achilles lists.
 *
 * Drawn against the achilles sample's anchor, the start of the reader's current day, so every poll that day is the same.
 */
import { anchorOf, entries } from "./achilles";

const RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function banner(now: Date): Record<string, unknown> {
  const open = entries(anchorOf(now)).filter((e) => e.status === "open" || e.status === "in_progress");
  const worst = open
    .filter((e) => e.severity === "critical" || e.severity === "high")
    .sort((a, b) => (RANK[a.severity] ?? 9) - (RANK[b.severity] ?? 9) || a.first_seen.localeCompare(b.first_seen));
  return {
    alert: worst.length > 0,
    open_critical: open.filter((e) => e.severity === "critical").length,
    open_high: open.filter((e) => e.severity === "high").length,
    items: worst.map((e) => ({ id: e.id, title: e.title, severity: e.severity, work_issue: null })),
  };
}

export const routes = {
  "/api/achilles/banner": banner,
};
