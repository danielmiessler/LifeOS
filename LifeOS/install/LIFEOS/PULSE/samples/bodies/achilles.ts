/**
 * The achilles source's sample (Pulse ISA F67): a whole /api/achilles answer for an install that has recorded no weakness
 * and never run a security audit. Two dozen invented findings over the last twelve weeks, from the finders that ship with
 * LifeOS, in every lifecycle state, so the dial, the tiles, the finder, age and touch bands, the week flow and the audit
 * panel all draw. It reads as a well-run example: most findings closed, the few still open medium or low, and none
 * critical (Pulse ISA F67: sample data never wears alarm styling). Every title, system, host and advisory id is invented: no real person, company, product
 * version, host or account. Each risk reference names a standing risk of the threatmodel sample (R-001..R-008), whose
 * life risks are the cassandra sample's, so the links on a sampled /achilles and /risk resolve to each other.
 *
 * Rows are drawn against a fixed anchor, the start of the reader's current day, so every poll that day returns the same rows.
 */

import { ESTATE } from "./threatmodel";

type Sev = "critical" | "high" | "medium" | "low";
type Status = "open" | "in_progress" | "remediated" | "informational" | "accepted";
type Fix = "agent" | "human" | "auto";

/** [days ago first seen, severity, status, category, finder, title, affected, risk ref, fix class, days ago closed]. */
type Row = [number, Sev, Status, string, string, string, string[], string | null, Fix | null, number | null];

const ROWS: Row[] = [
  [1, "low", "open", "technical", "codesweep", "Sample site: the contact form has no rate limit yet", ["sample site"], "R-004", "agent", null],
  [3, "medium", "in_progress", "technical", "dependency-audit", "Demo app: a build tool is two minor versions behind", ["demo app"], "R-004", "auto", null],
  [5, "low", "open", "operational", "manual", "Two calendar apps send the same reminder", ["calendar"], null, "human", null],
  [8, "medium", "remediated", "technical", "codesweep", "Demo app error pages showed a stack trace", ["demo app"], "R-004", "agent", 6],
  [9, "medium", "open", "operational", "threatmodel", "Photo backups have not been test-restored this quarter", ["photo library", "backup drive"], "R-003", "human", null],
  [10, "low", "informational", "technical", "dependency-audit", "An unused date library is still installed", ["demo app"], null, null, null],
  [13, "high", "remediated", "technical", "secret-scan", "A test key was committed to a sample repository", ["sample repository"], "R-001", "agent", 12],
  [16, "low", "remediated", "technical", "codesweep", "A debug flag was left on in the staging build", ["demo app"], null, "agent", 15],
  [20, "medium", "remediated", "financial", "threatmodel", "An expired card was still saved in an old shopping account", ["shopping account"], "R-008", "human", 17],
  [24, "medium", "remediated", "technical", "workflows-scanner", "The docs site certificate renewed by hand", ["docs site"], "R-004", "auto", 21],
  [27, "low", "accepted", "operational", "threatmodel", "One person approves their own expense claims", ["bookkeeping"], "R-005", null, 26],
  [31, "high", "remediated", "technical", "workflows-scanner", "A preview build of the sample site was public", ["preview site"], "R-004", "agent", 29],
  [35, "medium", "informational", "reputational", "manual", "An old forum profile links to a retired project", ["old profile"], null, null, null],
  [38, "low", "remediated", "technical", "codesweep", "Cookies on the test domain lacked the secure flag", ["demo app"], null, "agent", 34],
  [43, "medium", "remediated", "operational", "threatmodel", "Tax records were kept in one copy only", ["tax records"], "R-005", "human", 37],
  [47, "medium", "remediated", "technical", "dependency-audit", "A markdown renderer with a known sanitising gap (CVE-2099-10421)", ["blog"], "R-004", "auto", 44],
  [52, "low", "remediated", "physical", "manual", "The laptop had no lock-screen timeout", ["laptop"], "R-001", "human", 51],
  [56, "medium", "accepted", "financial", "threatmodel", "One bank holds both savings and the operating account", ["bank accounts"], "R-005", null, 50],
  [61, "high", "remediated", "technical", "secret-scan", "A webhook secret was printed in a build log", ["build pipeline"], "R-001", "agent", 58],
  [66, "low", "remediated", "technical", "dependency-audit", "An image library two patch releases behind", ["blog"], null, "auto", 62],
  [72, "low", "informational", "operational", "manual", "Recovery codes are printed but not dated", ["password manager"], "R-003", null, null],
  [77, "medium", "remediated", "technical", "codesweep", "Session cookies on the demo app never expired", ["demo app"], "R-004", "agent", 70],
  [82, "low", "remediated", "technical", "workflows-scanner", "A forgotten test subdomain still answered", ["old subdomain"], "R-002", "human", 75],
  [86, "low", "remediated", "operational", "threatmodel", "No list of which accounts use which email address", ["accounts"], "R-003", "human", 80],
];

const DAY = 86_400_000;
const lifeOf = (ref: string | undefined) => ESTATE.find((r) => r.id === ref)?.telos_ref ?? null;
const OPEN = new Set<Status>(["open", "in_progress"]);

/** The start of the reader's current day: every row is drawn against it. */
export function anchorOf(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** The sample's findings, newest first, drawn against the anchor day. Exported for the cassandra sample's hot risks. */
export function entries(anchor: Date) {
  // Each row lands at its own hour of its day, so rows found the same day still sort apart.
  const at = (daysAgo: number, i: number) => new Date(anchor.getTime() - daysAgo * DAY + ((i * 5) % 14 + 8) * 3_600_000).toISOString();
  return ROWS.map(([ago, severity, status, category, source, title, affected, risk, fix, closed], i) => ({
    id: "ACH-" + String(101 + ROWS.length - i).padStart(3, "0"),
    title, category, severity, source, status,
    cves: (/CVE-\d{4}-\d+/.exec(title) ?? []).map(String),
    affected,
    first_seen: at(ago, i),
    ...(closed === null ? {} : { closed_at: at(closed, i + 3) }),
    ...(risk ? { risk_ref: risk, risk_basis: i % 3 === 0 ? "map" : "finder" } : {}),
    ...(fix ? { fix_class: fix } : {}),
    evidence: [source === "manual" ? "Noted by hand during a weekly review." : "Found by the " + source.replace(/-/g, " ") + " on its scheduled run."],
    links: i % 4 === 0 ? ["https://example.com/advisories/sample-" + (i + 1)] : [],
    affected_match: true,
  }));
}

function achilles(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const nowMs = Math.max(anchor.getTime(), Math.floor(now.getTime() / 3_600_000) * 3_600_000);
  const all = entries(anchor).sort((a, b) => b.first_seen.localeCompare(a.first_seen));
  const open = all.filter((e) => OPEN.has(e.status as Status));
  const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  const count = <T,>(rows: T[], key: (r: T) => string) => rows.reduce<Record<string, number>>((m, r) => ((m[key(r)] = (m[key(r)] ?? 0) + 1), m), {});
  const lastAudit = new Date(anchor.getTime() - DAY + 6 * 3_600_000).toISOString();
  return {
    generated_at: new Date(nowMs).toISOString(),
    stats: {
      total: all.length,
      open: open.length,
      open_critical: open.filter((e) => e.severity === "critical").length,
      open_high: open.filter((e) => e.severity === "high").length,
      informational: all.filter((e) => e.status === "informational").length,
      remediated: all.filter((e) => e.status === "remediated").length,
      by_category: count(all, (e) => e.category),
      by_fix_class: count(open, (e) => e.fix_class ?? "unclassified"),
      over_24h: open.filter((e) => nowMs - Date.parse(e.first_seen) > DAY).length,
    },
    open_critical: open
      .filter((e) => e.severity === "critical" || e.severity === "high")
      .sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || a.first_seen.localeCompare(b.first_seen)),
    last_audit: lastAudit,
    exposure_line: "Exposure: low. Four findings are open, none critical or high, and three of the last four audits closed something.",
    coverage: { pct: 93, ran: 13, total: 14 },
    open_by_life_risk: count(open.filter((e) => lifeOf(e.risk_ref)), (e) => lifeOf(e.risk_ref)!),
    entries: all,
  };
}

export const routes = {
  "/api/achilles": achilles,
};
