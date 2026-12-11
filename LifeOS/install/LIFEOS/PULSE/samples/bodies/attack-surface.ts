/**
 * The attack-surface source's sample (Pulse ISA F67): a whole /api/security/attack-surface answer for an install that never
 * set up the infrastructure scanner or its discovery sync. Twenty invented targets under the reserved ".example" domain
 * (RFC 2606), so no name can be anyone's host, an hourly scan with about two hundred checks, and five findings, all medium
 * or low: a well-run surface with a few tidy-ups left, never a live breach (Pulse ISA F67: sample data never wears alarm
 * styling). Nothing here was scanned.
 *
 * Drawn against a fixed anchor, the top of the hour at or before the time passed in, so every poll that hour returns the
 * same answer, and the last scan is always within the hour.
 */

const TARGETS: Array<{ name: string; type: "site" | "worker" | "api"; multiTenant?: boolean }> = [
  { name: "studio.example", type: "site" }, { name: "www.studio.example", type: "site" }, { name: "blog.studio.example", type: "site" },
  { name: "docs.studio.example", type: "site" }, { name: "shop.studio.example", type: "site", multiTenant: true }, { name: "status.studio.example", type: "site" },
  { name: "notes.example", type: "site" }, { name: "photos.notes.example", type: "site" }, { name: "links.notes.example", type: "site" },
  { name: "preview.studio.example", type: "site" }, { name: "old.studio.example", type: "site" }, { name: "newsletter.studio.example", type: "site", multiTenant: true },
  { name: "api.studio.example", type: "api" }, { name: "auth.studio.example", type: "api" }, { name: "hooks.studio.example", type: "api" },
  { name: "share-worker.example", type: "worker" }, { name: "feed-worker.example", type: "worker" }, { name: "image-worker.example", type: "worker" },
  { name: "mail-worker.example", type: "worker" }, { name: "search-worker.example", type: "worker" },
];

const FINDINGS = {
  critical: [],
  high: [],
  medium: [
    { target: "blog.studio.example", category: "headers", check: "csp-report-only", evidence: "The Content-Security-Policy is still in report-only mode on the blog." },
    { target: "shop.studio.example", category: "tls", check: "hsts-short", evidence: "HSTS max-age is thirty days; the check suggests six months." },
  ],
  low: [
    { target: "docs.studio.example", category: "headers", check: "referrer-policy", evidence: "No Referrer-Policy header on the docs home page." },
    { target: "status.studio.example", category: "disclosure", check: "server-banner", evidence: "The Server header names the web server software." },
    { target: "feed-worker.example", category: "cors", check: "stale-origin", evidence: "The allowed origins still list a preview address that no longer exists." },
  ],
};

function surface(now: Date): Record<string, unknown> {
  const hour = Math.floor(now.getTime() / 3_600_000) * 3_600_000;
  return {
    schedule: "0 * * * * — hourly (UTC)",
    discovery: "attack-surface sync workflow — daily at 05:00",
    discoverySchedule: { cron: "0 5 * * *", timezone: "UTC" },
    inventory: {
      lastSync: new Date(hour - 6 * 3_600_000 + 4 * 60_000).toISOString(),
      curated: 6,
      discovered: TARGETS.length,
      dnsHosts: TARGETS.filter((t) => t.type !== "worker").length,
      workerOrigins: TARGETS.filter((t) => t.type === "worker").length,
      targets: TARGETS,
    },
    scan: {
      timestamp: new Date(hour + 2 * 60_000).getTime() <= now.getTime() ? new Date(hour + 2 * 60_000).toISOString() : new Date(hour - 58 * 60_000).toISOString(),
      summary: { pass: 197, fail: 5, error: 0, skip: 2 },
      targetsScanned: TARGETS.length,
      findingCounts: { critical: FINDINGS.critical.length, high: FINDINGS.high.length, medium: FINDINGS.medium.length, low: FINDINGS.low.length },
      findings: FINDINGS,
    },
  };
}

export const routes = {
  "/api/security/attack-surface": surface,
};
