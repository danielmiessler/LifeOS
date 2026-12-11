/**
 * The bunker source's sample (Pulse ISA F67): every read the Bunker page makes, for an install that never set Bunker up.
 * Eight invented bays with their ISA probes, an uptime roster, an hourly cloud scan, code-sweep state and the monitoring
 * bill. Every app, host, check and figure is invented; every link points at the reserved .example domain, and no bay has a
 * screenshot, social image or favicon, so the page asks the daemon for no asset.
 *
 * Times are laid out back from the minute of the anchor the dashboard fixes once per page load, so polls draw the same
 * rows; nothing here reads the clock.
 */

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();
const minuteOf = (now: Date) => Math.floor(now.getTime() / MIN) * MIN;

type Status = "pass" | "fail" | "skip" | "awaiting-attestation" | "gated";
type Severity = "critical" | "normal";
/** [check, status, kind, tier, lane, guards, severity] */
type ProbeRow = [string, Status, string, string, string, string, Severity];

/** [name, type, platform, url or null, hours since its last commit or null, commit subject, components, probes, security] */
type Bay = [string, string, string | null, string | null, number | null, string, Record<string, boolean>, ProbeRow[], "green" | "orange" | "red" | null];

const LIVE = (check: string, status: Status = "pass"): ProbeRow => [check, status, "curl", "code", "liveness", "uptime", "critical"];

const BAYS: Bay[] = [
  ["lantern-notes", "web-service", "cloudflare-workers", "https://lantern-notes.example", 3, "Add search across shared notebooks", { auth: true, data: true, backup: true, tracking: true }, [
    LIVE("Home page answers 200 within two seconds"),
    LIVE("Sign-in page answers 200"),
    ["Unauthenticated note reads answer 401", "pass", "bun-test", "code", "integrity", "security", "critical"],
    ["Search returns notes in under 300 ms for 1,000 notes", "pass", "bun-test", "code", "integrity", "contract", "normal"],
    ["Notebook export round-trips without loss", "pass", "bun-property", "code", "integrity", "contract", "critical"],
    ["Empty states read as designed, not broken", "pass", "glance", "glance", "integrity", "contract", "normal"],
    ["Onboarding copy is clear to a first-time reader", "pass", "eval", "judge", "integrity", "contract", "normal"],
    ["Production build completes with no type errors", "pass", "bash", "code", "build", "contract", "normal"],
    ["Backups restore into a clean database", "awaiting-attestation", "manual", "human", "integrity", "contract", "critical"],
  ], "green"],
  ["harbor-api", "web-service", "cloudflare-workers", "https://api.harbor.example", 26, "Rate-limit the export endpoint", { auth: true, rbac: true, audit: true, data: true, headers: true }, [
    LIVE("Health endpoint answers 200"),
    ["Every write route refuses a missing token with 401", "pass", "bun-test", "code", "integrity", "security", "critical"],
    ["A read-only role cannot delete a record", "fail", "bun-test", "code", "integrity", "security", "critical"],
    ["Export endpoint answers 429 past 60 requests a minute", "pass", "curl", "code", "integrity", "security", "normal"],
    ["Pagination never repeats or drops a row", "pass", "bun-property", "code", "integrity", "contract", "normal"],
    ["Error bodies never carry a stack trace", "pass", "curl", "code", "integrity", "security", "normal"],
    ["Build and migrations apply cleanly", "pass", "bash", "code", "build", "contract", "normal"],
  ], "orange"],
  ["quay-docs", "web-static", "cloudflare-pages", "https://docs.quay.example", 52, "Rewrite the getting-started guide", { tracking: true, headers: true }, [
    LIVE("Docs home answers 200"),
    LIVE("Search index file is served"),
    ["No page links to a missing page", "pass", "bash", "code", "integrity", "contract", "normal"],
    ["Every code sample on the quickstart runs", "pass", "bun-test", "code", "integrity", "contract", "normal"],
    ["Pages read cleanly on a phone", "pass", "screenshot", "glance", "integrity", "contract", "normal"],
    ["Security headers are set on every page", "pass", "curl", "code", "integrity", "security", "normal"],
  ], "green"],
  ["tidepool-worker", "worker", "cloudflare-workers", null, 30, "Retry failed webhook deliveries twice", { data: true }, [
    ["Queue consumer acknowledges within 30 seconds", "pass", "bun-test", "code", "liveness", "uptime", "critical"],
    ["A failed delivery is retried, then parked", "pass", "bun-test", "code", "integrity", "contract", "critical"],
    ["Parked deliveries are listed for review", "fail", "bun-test", "code", "integrity", "contract", "normal"],
    ["Worker bundle stays under the size limit", "pass", "bash", "code", "build", "contract", "normal"],
  ], null],
  ["orchard-shop", "web-enterprise", "cloudflare-workers", "https://orchard-shop.example", 9, "Show delivery dates at checkout", { auth: true, payments: true, customerMetrics: true, data: true, storage: true, headers: true, secrets: true }, [
    LIVE("Store front answers 200"),
    LIVE("Checkout page answers 200"),
    ["A card payment in test mode completes end to end", "pass", "bun-test", "code", "integrity", "contract", "critical"],
    ["Prices on the cart match the catalog", "pass", "bun-property", "code", "integrity", "contract", "critical"],
    ["Order emails name the right items", "pass", "eval", "judge", "integrity", "contract", "normal"],
    ["Admin pages refuse a shopper session", "pass", "bun-test", "code", "integrity", "security", "critical"],
    ["Product images load on a slow connection", "skip", "manual", "human", "integrity", "contract", "normal"],
    ["Checkout reads well against the brand guide", "awaiting-attestation", "screenshot", "human", "integrity", "contract", "normal"],
    ["Release build passes lint and types", "pass", "bash", "code", "build", "contract", "normal"],
  ], "green"],
  ["beacon-cli", "cli", null, null, 24 * 9, "Print a summary table after sync", {}, [
    ["--help lists every command", "pass", "bash", "code", "liveness", "contract", "normal"],
    ["sync is safe to run twice", "pass", "bun-property", "code", "integrity", "contract", "critical"],
    ["Exit codes follow the documented table", "pass", "bun-test", "code", "integrity", "contract", "normal"],
    ["Compiled binary runs on a clean machine", "gated", "manual", "human", "build", "contract", "normal"],
  ], null],
  ["marsh-pipeline", "pipeline", null, null, 24 * 41, "Skip rows with an empty date", { data: true, backup: true }, [
    ["Nightly import finishes within an hour", "fail", "bash", "code", "liveness", "uptime", "critical"],
    ["Every imported row has a source and a date", "pass", "bun-property", "code", "integrity", "contract", "normal"],
    ["Re-running a day changes nothing", "pass", "bun-test", "code", "integrity", "contract", "normal"],
  ], null],
  ["kestrel-mobile", "mobile", null, "https://kestrel.example", null, "", { auth: true }, [], "red"],
];

/** [name, url, state, hours since the state began, pattern of the last day: 2 up, 1 degraded, 0 down] */
const SITES: Array<[string, string, "green" | "degraded" | "red", number]> = [
  ["lantern-notes", "https://lantern-notes.example", "green", 24 * 19],
  ["harbor-api", "https://api.harbor.example", "degraded", 2],
  ["quay-docs", "https://docs.quay.example", "green", 24 * 33],
  ["orchard-shop", "https://orchard-shop.example", "green", 24 * 6],
  ["kestrel-mobile", "https://kestrel.example", "red", 1],
  ["status-page", "https://status.lantern-notes.example", "green", 24 * 61],
];

function probesOf(rows: ProbeRow[]) {
  return rows.map(([check, status, type, tier, lane, pageClass, severity], i) => ({
    isc: "ISC-" + (i + 1),
    check,
    status,
    detail: status === "fail" ? "The last run failed this check; see the bay's readout." : status === "pass" ? "Passed on the last run." : status === "skip" ? "A person checks this by hand." : "Waiting on a person to sign it off.",
    type,
    tier,
    lane,
    pageClass,
    severity,
  }));
}

function snapshot(now: Date): Record<string, unknown> {
  const t = minuteOf(now);
  const scanAt = t - 34 * MIN;
  const apps = BAYS.map(([name, type, platform, url, commitH, subject, components, rows, sec]) => {
    const probes = probesOf(rows);
    const pass = probes.filter((p) => p.status === "pass").length;
    const fail = probes.filter((p) => p.status === "fail").length;
    const skip = probes.filter((p) => p.status === "skip" || p.status === "awaiting-attestation" || p.status === "gated").length;
    const tiers = { code: 0, glance: 0, judge: 0, human: 0 };
    for (const p of probes) tiers[p.tier as keyof typeof tiers]++;
    const failing = sec === "orange" ? [{ target: "api.harbor.example", category: "headers", check: "Strict-Transport-Security is missing", severity: "medium" }]
      : sec === "red" ? [{ target: "kestrel.example", category: "tls", check: "The certificate expires in 3 days", severity: "high" }, { target: "kestrel.example", category: "headers", check: "Content-Security-Policy is missing", severity: "medium" }]
      : [];
    return {
      name, type, dir: "projects/" + name, isaPath: "projects/" + name + "/ISA.md",
      ...(url ? { url } : {}), ...(platform ? { platform } : {}),
      components, pass, fail, skip, og: false, favicon: false, shot: false, probes, tiers,
      lastCommit: commitH === null ? null : { at: iso(t - commitH * H), subject },
      security: sec === null ? null : { status: sec, lastScan: iso(scanAt), targets: [url ? new URL(url).host : name + ".example"], fails: failing.length, errors: 0, failing },
    };
  });
  const probesTotal = apps.reduce((n, a) => n + a.pass + a.fail, 0);
  const probesPass = apps.reduce((n, a) => n + a.pass, 0);
  const manual = apps.reduce((n, a) => n + a.skip, 0);
  const green = apps.filter((a) => a.fail === 0 && a.pass > 0).length;
  return {
    available: true,
    apps,
    summary: { apps: apps.length, green, probesPass, probesTotal, manual },
    generatedAt: iso(t - 21 * MIN),
    completedAt: iso(t - 18 * MIN),
    lastFetch: iso(t - 21 * MIN),
    stale: false,
    security_source: { state: "ok", timestamp: iso(scanAt) },
  };
}

function sitehealth(now: Date): Record<string, unknown> {
  const t = minuteOf(now);
  const apps = SITES.map(([name, url, state, sinceH], i) => ({
    name, url, state,
    lastCheck: iso(t - (2 + i) * MIN),
    since: iso(t - sinceH * H),
    // The last day at one check an hour: steady up, with the dips each state implies.
    spark: Array.from({ length: 24 }, (_, k) => (state === "red" && k >= 23 ? 0 : state === "degraded" && k >= 22 ? 1 : (k * 7 + i * 3) % 29 === 0 ? 1 : 2)),
  }));
  return {
    total: apps.length,
    red: apps.filter((a) => a.state === "red").length,
    degraded: apps.filter((a) => a.state === "degraded").length,
    updatedAt: iso(t - 2 * MIN),
    apps,
  };
}

const FAILING = [
  { target: "kestrel.example", category: "tls", check: "The certificate expires in 3 days", severity: "high" },
  { target: "api.harbor.example", category: "headers", check: "Strict-Transport-Security is missing", severity: "medium" },
  { target: "kestrel.example", category: "headers", check: "Content-Security-Policy is missing", severity: "medium" },
  { target: "status.lantern-notes.example", category: "dns", check: "No CAA record names the certificate issuer", severity: "low" },
  { target: "docs.quay.example", category: "headers", check: "Referrer-Policy is not set", severity: "low" },
];

function securityScan(now: Date): Record<string, unknown> {
  const t = minuteOf(now);
  const bySeverity: Record<string, number> = {};
  for (const f of FAILING) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  return {
    timestamp: iso(t - 34 * MIN),
    summary: { pass: 87, fail: FAILING.length, error: 1, skip: 4 },
    targets: 6,
    bySeverity,
    pentest: null,
    failing: FAILING,
  };
}

function codesweep(now: Date): Record<string, unknown> {
  const t = minuteOf(now);
  const row = (app: string, h: number, mode: "full" | "incremental", head: string, wall: number, raw: number, corroborated: number, registered: string[]) => ({
    app,
    state: { app, version: 3, completed_at: iso(t - h * H), mode, head, wall_ms: wall, findings: { raw, corroborated, dropped: raw - corroborated, registered, existing: [] } },
  });
  return {
    apps: [
      row("harbor-api", 5, "incremental", "7c41e09b2d", 184_000, 4, 1, ["SAMPLE-0007"]),
      row("lantern-notes", 27, "full", "a19f3c5e88", 912_000, 6, 0, []),
      row("orchard-shop", 49, "incremental", "3e8d1b07f4", 241_000, 2, 1, ["SAMPLE-0011"]),
    ],
  };
}

function cost(now: Date): Record<string, unknown> {
  const t = minuteOf(now);
  const workers = [
    { name: "site-health", reqPerDay: 8_640, reqPerMonth: 262_656 },
    { name: "infra-security", reqPerDay: 3_120, reqPerMonth: 94_848 },
    { name: "alert-email", reqPerDay: 41, reqPerMonth: 1_246 },
  ];
  const totalReqPerMonth = workers.reduce((n, w) => n + w.reqPerMonth, 0);
  const includedRequests = 10_000_000;
  return {
    updatedAt: iso(t - 12 * MIN),
    totalReqPerMonth,
    includedRequests,
    pctOfIncluded: (totalReqPerMonth / includedRequests) * 100,
    marginalMonthly: 0,
    standaloneMonthly: (totalReqPerMonth / 1_000_000) * 0.3,
    plan: "Workers Paid ($5/mo flat, 10M requests included)",
    workers,
  };
}

export const routes = {
  "/api/bunker": snapshot,
  "/api/bunker/sitehealth": sitehealth,
  "/api/bunker/security-scan": securityScan,
  "/api/bunker/codesweep": codesweep,
  "/api/bunker/cost": cost,
};
