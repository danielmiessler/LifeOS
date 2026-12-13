/**
 * Bunker module — feeds the Pulse "Bunker" tab.
 *
 * Bunker (~/.claude/LIFEOS/PULSE/Bunker, a maintainer-private runtime location) is the source of truth. Its launchd monitor runs
 * every probe on its own clock and writes a full snapshot to the USER tree; this module
 * READS that file (never runs a scan), caches it, and serves it at /api/bunker. Pulse only
 * displays; Bunker computes. A stale or missing snapshot is served as a fault, not as pending.
 *
 * Routes (all under /api/bunker):
 *   GET  /api/bunker          → { apps[], summary, lastFetch, stale }
 *   GET  /api/bunker/status   → module health
 *   GET  /api/bunker/security-scan → cloud infra-security scan (the Workflows scanner's last report)
 *   GET  /api/bunker/codesweep → local white-box security sweep state
 *   POST /api/bunker/refresh  → re-read the snapshot file now
 */

import "../../TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { join } from "path";
import { existsSync, readFileSync, readdirSync } from "fs";
import { homedir } from "node:os";
import { workflowsConfigPath } from "../../TOOLS/WorkflowsConfig"
import { claudeDirFor, lifeosPath } from "../../TOOLS/Paths"
import { loadLifeosConfig } from "../../TOOLS/LifeosConfig"

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const MODULE = "bunker";
// Bunker CODE folded under Pulse (data/code separation); DATA (shots) lives in
// the USER config tree, so shot images are read from there, never from BUNKER_DIR.
const BUNKER_DIR = process.env.BUNKER_DIR || lifeosPath("PULSE", "Bunker");
const BUNKER_BIN = join(BUNKER_DIR, "bin", "bunker.ts");
const USER_BUNKER_DIR = lifeosPath("USER", "PULSE", "Bunker");
const BUNKER_SHOTS_DIR = join(USER_BUNKER_DIR, "shots");
const CODESWEEP_DIR = join(USER_BUNKER_DIR, "codesweep");

interface State {
  running: boolean;
  startedAt: Date | null;
  cache: any | null;
  lastFetch: Date | null;
  pollHandle: ReturnType<typeof setInterval> | null;
}

const state: State = { running: false, startedAt: null, cache: null, lastFetch: null, pollHandle: null };

// Pulse never runs a scan. The launchd monitor runs every probe on its own
// clock and writes the full snapshot to SNAPSHOT_PATH; this module only reads
// the file. An in-process scan cannot outlive a request timeout, cannot
// self-probe Pulse, and never overlaps the monitor's own cycle.
const BUNKER_SNAPSHOT = join(USER_BUNKER_DIR, "snapshot.json");
// Two missed monitor cycles make a snapshot stale (Bunker ISA ISC-252). Installations can set
// integrations.bunker.monitor_interval_minutes in LIFEOS_CONFIG.toml to match their monitor.
function monitorCadenceMs(): number {
  const fallback = 60 * 60_000;
  try {
    const bunker = loadLifeosConfig().integrations.bunker as { monitor_interval_minutes?: unknown } | undefined;
    const minutes = bunker?.monitor_interval_minutes;
    return typeof minutes === "number" && Number.isFinite(minutes * 120_000) && minutes > 0
      ? minutes * 60_000
      : fallback;
  } catch {
    return fallback;
  }
}
export const MONITOR_CADENCE_MS = monitorCadenceMs();
export const STALE_AFTER_MS = 2 * MONITOR_CADENCE_MS;
// A sweep can outlast a cycle, so age runs from when the
// last sweep finished, and the allowance grows by that sweep's own duration.
let lastCompleted: Date | null = null;
let lastSweepMs = 0;

/** What the page says when the Bunker harness is not on this machine. */
const BUNKER_UNSET = "Bunker is not set up on this machine. Once it is, each app you register shows its health, probes and security here.";

async function refresh(): Promise<{ ok: boolean; reason?: string }> {
  if (!bunkerAvailable()) return { ok: false, reason: BUNKER_UNSET };
  if (!existsSync(BUNKER_SNAPSHOT)) {
    return { ok: false, reason: "no snapshot yet — the Bunker monitor has not completed a sweep" };
  }
  try {
    const snap = JSON.parse(readFileSync(BUNKER_SNAPSHOT, "utf8"));
    if (!Array.isArray(snap?.apps) || !snap?.summary) return { ok: false, reason: "snapshot is not a Bunker snapshot (no apps/summary)" };
    state.cache = snap;
    state.lastFetch = new Date(snap.generatedAt ?? Date.now());
    lastCompleted = snap.completedAt ? new Date(snap.completedAt) : null;
    lastSweepMs = lastCompleted ? Math.max(0, lastCompleted.getTime() - state.lastFetch.getTime()) : 0;
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `snapshot unreadable: ${String(err)}` };
  }
}

/** A snapshot is stale after two monitor cycles plus the duration of the last sweep. */
export function snapshotIsStale(ageMs: number, sweepMs: number): boolean {
  return ageMs > STALE_AFTER_MS + sweepMs;
}

function snapshotAge(): { stale: boolean; reason?: string } {
  if (!state.lastFetch) return { stale: true, reason: "no snapshot yet — first scan pending" };
  const age = Date.now() - (lastCompleted ?? state.lastFetch).getTime();
  if (snapshotIsStale(age, lastSweepMs)) return { stale: true, reason: `snapshot is ${Math.round(age / 60_000)} min old — monitor missed ≥2 cycles` };
  return { stale: false };
}

export async function start(): Promise<void> {
  console.log(`[${MODULE}] Starting...`);
  // Use the same availability check as health() so an install without the CLI does not
  // start a background snapshot poll.
  // public issue #1898, @bnkath2o — same class as #1750.
  if (!bunkerAvailable()) {
    console.log(
      `[${MODULE}] Not installed — ${BUNKER_BIN} is absent, so the module stays idle. ` +
        `The Bunker CLI is not part of the public payload; set BUNKER_DIR if yours lives elsewhere.`,
    );
    state.running = false;
    return;
  }
  state.running = true;
  state.startedAt = new Date();
  const first = await refresh();
  if (!first.ok) console.warn(`[${MODULE}] initial snapshot read failed: ${first.reason}`);
  // Poll the cached snapshot file independently of the monitor's sweep schedule.
  state.pollHandle = setInterval(() => {
    refresh().then((r) => { if (!r.ok) console.warn(`[${MODULE}] snapshot read failed: ${r.reason}`); });
  }, 60_000);
  console.log(`[${MODULE}] Reading ${BUNKER_SNAPSHOT} every 60s`);
}

export async function stop(): Promise<void> {
  console.log(`[${MODULE}] Stopping...`);
  state.running = false;
  if (state.pollHandle) {
    clearInterval(state.pollHandle);
    state.pollHandle = null;
  }
}

/** Is the Bunker implementation actually present on this install?
 *
 * `LIFEOS/PULSE/Bunker/**` is a containment zone: the concept ships via
 * DOCUMENTATION, and the implementation stays private. Pulse uses this check
 * to report an unconfigured integration when the CLI is absent. */
export function bunkerAvailable(): boolean {
  return existsSync(BUNKER_BIN);
}

export function health(): { status: string; details?: Record<string, unknown> } {
  if (!bunkerAvailable()) {
    return {
      status: "unavailable",
      details: {
        reason: "Bunker implementation not present on this install (private component)",
        bunker_dir: BUNKER_DIR,
      },
    };
  }
  return {
    status: state.running ? "healthy" : "stopped",
    details: {
      apps: state.cache?.summary?.apps ?? 0,
      last_fetch: state.lastFetch?.toISOString() ?? null,
      bunker_dir: BUNKER_DIR,
    },
  };
}

// ── Workflows cloud infra-security (infra-security worker) ──
// The hourly cloud scanner is part of the same uptime/security stack Bunker
// fronts. This proxies its last report so the token stays server-side and the
// tab shows cloud health next to the local probe results. Worker URL is derived
// from ~/.config/workflows/config.yaml (subdomain + auth_token) — nothing
// user-specific is hardcoded here (this file ships in releases).

/** `app`, when the scanner sets it, names the Bunker app a check belongs to. */
export interface ScanCheck { target: string; category: string; check: string; status: string; evidence?: string; severity: string; app?: string }
export interface ScanReport { timestamp: string; summary: { pass: number; fail: number; error: number; skip: number }; checks: ScanCheck[] }

let scanCache: { at: number; report: ScanReport } | null = null;
let pentestCache: { at: number; online: boolean } | null = null;

// Every deployed worker NAME is an install-private fact and lives in the
// private config file — never in this source — so shipped code carries no
// private-infrastructure identifiers (G18). Every worker name comes from the
// config file; none has a default shape, so an install sets the keys it uses.
// public PR #2112, @pai-scaffolde: A worker exists only when its key is set.
// ~/.config/workflows/config.yaml is Workflows' general config, so its presence says
// nothing about these two scanners. Defaulting their names turned a missing
// scanner into a confusing "unreachable" signal. Drop the defaults.
function cloudConfig(): { subdomain: string; token: string; pentestWorker?: string; securityWorker?: string; siteHealthWorker?: string; emailWorker?: string } | null {
  try {
    const y = readFileSync(workflowsConfigPath(HOME), "utf8");
    const subdomain = y.match(/^subdomain:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
    const token = y.match(/^auth_token:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
    const pentestWorker = y.match(/^pentest_worker:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
    const securityWorker = y.match(/^security_worker:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
    const siteHealthWorker = y.match(/^site_health_worker:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
    const emailWorker = y.match(/^email_worker:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
    if (!subdomain || !token) return null;
    return { subdomain, token, pentestWorker, securityWorker, siteHealthWorker, emailWorker };
  } catch { return null; }
}

// Three outcomes the panel must tell apart. Collapsing them to a single `null`
// (the old return type) made "no security system installed" and "scanner is
// down" render identically as a BLANK panel — and a blank security panel reads
// as "no findings / all clear", the most dangerous possible misread (a blank
// card is broken, not acceptable — PREFERENCES § Deploy & verify). The
// caller now renders `unreachable` as a red/degraded card face, never empty.
type ScanFetch =
  | { state: "ok"; report: ScanReport }
  | { state: "not-configured" }
  | { state: "unreachable"; reason: string };

async function fetchScan(): Promise<ScanFetch> {
  if (scanCache && Date.now() - scanCache.at < 5 * 60_000) return { state: "ok", report: scanCache.report };
  const cfg = cloudConfig();
  if (!cfg || !cfg.securityWorker) return { state: "not-configured" };
  try {
    const r = await fetch(`https://${cfg.securityWorker}.${cfg.subdomain}.workers.dev/report`, {
      headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!r.ok) return { state: "unreachable", reason: `scanner returned HTTP ${r.status}` };
    const report = (await r.json()) as ScanReport;
    scanCache = { at: Date.now(), report };
    return { state: "ok", report };
  } catch (e) {
    return { state: "unreachable", reason: `scanner fetch failed: ${(e as Error)?.message ?? "network error"}` };
  }
}

async function pentestOnline(): Promise<boolean | null> {
  if (pentestCache && Date.now() - pentestCache.at < 5 * 60_000) return pentestCache.online;
  const cfg = cloudConfig();
  if (!cfg?.pentestWorker) return null;
  try {
    const r = await fetch(`https://${cfg.pentestWorker}.${cfg.subdomain}.workers.dev/health`, { signal: AbortSignal.timeout(4000) });
    pentestCache = { at: Date.now(), online: r.ok };
    return r.ok;
  } catch {
    pentestCache = { at: Date.now(), online: false };
    return false;
  }
}

// Per-app security rollup: match cloud scan targets to an app by normalized
// name substring (an app usually deploys at a domain containing its name),
// aggregate that app's failing checks, and grade: red = critical/high failing,
// orange = medium/low failing, green = matched and clean. Null when no scan
// target matches the app.
export interface AppSecurity {
  status: "green" | "orange" | "red";
  lastScan: string;
  targets: string[];
  fails: number;
  errors: number;
  failing: { target: string; category: string; check: string; severity: string }[];
}

export function securityForApp(appName: string, report: ScanReport): AppSecurity | null {
  const name = appName.toLowerCase().replace(/[^a-z0-9]/g, "");
  // A report whose checks name their app is matched exactly. The substring match below is the fallback for a scanner
  // that names no app, and it over-matches: an app "book" took every target containing "book", and an app named after
  // an apex domain took every subdomain's findings. public PR #3159 (item 10), @photomohsen
  const appAware = report.checks.some((c) => typeof c.app === "string" && c.app !== "");
  // Normalize the target exactly like the name: keeping "." on the target side
  // only meant an app named after its domain ("docs.example" → "docsexample")
  // never matched its own target. public issue #2243, @pai-scaffolde
  const checks = appAware
    ? report.checks.filter((c) => c.app === appName)
    : report.checks.filter((c) => c.target.toLowerCase().replace(/[^a-z0-9]/g, "").includes(name));
  if (checks.length === 0) return null;
  const failing = checks.filter((c) => c.status === "fail");
  const errors = checks.filter((c) => c.status === "error").length;
  const worstRed = failing.some((c) => c.severity === "critical" || c.severity === "high");
  return {
    status: failing.length === 0 ? "green" : worstRed ? "red" : "orange",
    lastScan: report.timestamp,
    targets: [...new Set(checks.map((c) => c.target))],
    fails: failing.length,
    errors,
    failing: failing.map((c) => ({ target: c.target, category: c.category, check: c.check, severity: c.severity })),
  };
}

// ── Cloud site-health (site-health worker) ──
// Pulse reads the authenticated cloud uptime checker server-side to keep the roster and uptime history private.

interface SiteHealthApp { name: string; type: string; url: string; state: string; pass: number; fail: number; updated_at: string | null; since: string | null; history?: { state: string }[] }

let siteHealthCache: { at: number; body: unknown } | null = null;

/** True when the install has a site-health worker to read. */
export function siteHealthConfigured<T extends { siteHealthWorker?: string }>(cfg: T | null): cfg is T & { siteHealthWorker: string } { return Boolean(cfg?.siteHealthWorker); }

async function siteHealthReport(): Promise<Response> {
  if (siteHealthCache && Date.now() - siteHealthCache.at < 60_000) return Response.json(siteHealthCache.body);
  const cfg = cloudConfig();
  // An install without the worker is not faulted: 200 { configured: false } lets the page draw a neutral NOT INSTALLED (public issue #2552, @hjbrandt).
  if (!siteHealthConfigured(cfg)) return Response.json({ configured: false, reason: "No site-health monitor is set up, so there is no uptime history to show." });
  try {
    const r = await fetch(`https://${cfg.siteHealthWorker}.${cfg.subdomain}.workers.dev/status`, {
      headers: { Authorization: `Bearer ${cfg.token}` },
    });
    if (!r.ok) return Response.json({ error: `site-health worker HTTP ${r.status}` }, { status: 502 });
    const data = (await r.json()) as { apps: SiteHealthApp[]; total: number; red: number; degraded: number; updatedAt: string };
    // Compact per-app: state, last check, last-24h spark (state per tick).
    const apps = (data.apps ?? []).map((a) => ({
      name: a.name,
      url: a.url,
      state: a.state,
      lastCheck: a.updated_at,
      since: a.since,
      spark: (a.history ?? []).map((h) => (h.state === "green" ? 2 : h.state === "degraded" ? 1 : 0)),
    }));
    const body = { total: data.total, red: data.red, degraded: data.degraded, updatedAt: data.updatedAt, apps };
    siteHealthCache = { at: Date.now(), body };
    return Response.json(body);
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 502 });
  }
}

// ── Monitoring cost (Cloudflare Workers) ──
// Real request counts from the Cloudflare GraphQL Analytics API for the workers
// that run the uptime + security monitoring, projected to a monthly figure and
// priced against the plan constants below. Token/account read server-side from the
// canonical env; nothing sensitive reaches the browser.

// The optional pentest and alert-email workers (private names, from config)
// join the cost rollup when configured; worker names are [a-z0-9-] so direct
// interpolation into the regex is safe.
export function monitorWorkersRe(): RegExp {
  // Built from the SAME config-sourced names the report fetchers use, so an
  // install whose workers are named differently still gets them costed.
  const cfg = cloudConfig();
  const names = [cfg?.securityWorker, cfg?.siteHealthWorker, cfg?.emailWorker, cfg?.pentestWorker]
    .filter((n): n is string => Boolean(n));
  // An empty alternation would match every worker on the account; none configured costs none.
  return names.length ? new RegExp(names.join("|")) : /(?!)/;
}
// Cloudflare's published Workers Paid list pricing: a flat monthly fee that includes a request quota, then a per-million rate.
const CF_PLAN_FLAT_USD = 5;
const CF_INCLUDED_REQUESTS = 10_000_000;
const CF_OVERAGE_PER_MILLION = 0.30;

let costCache: { at: number; body: unknown } | null = null;

function cfCreds(): { acct: string; token: string } | null {
  let acct = process.env.CLOUDFLARE_ACCOUNT_ID;
  let token = process.env.CLOUDFLARE_API_TOKEN;
  if (!acct || !token) {
    try {
      const env = readFileSync(join(claudeDirFor(process.env, HOME), ".env"), "utf8");
      acct ||= env.match(/^CLOUDFLARE_ACCOUNT_ID=["']?([^"'\n]+)/m)?.[1];
      token ||= env.match(/^CLOUDFLARE_API_TOKEN=["']?([^"'\n]+)/m)?.[1];
    } catch { /* no env file */ }
  }
  return acct && token ? { acct, token } : null;
}

async function costReport(): Promise<Response> {
  if (costCache && Date.now() - costCache.at < 60 * 60_000) return Response.json(costCache.body);
  const creds = cfCreds();
  if (!creds) return Response.json({ configured: false, reason: "No Cloudflare account is connected, so there are no monitoring costs to show." });
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const query = `query($acct:String!,$since:Time!){viewer{accounts(filter:{accountTag:$acct}){workersInvocationsAdaptive(limit:200,filter:{datetime_geq:$since}){sum{requests} dimensions{scriptName}}}}}`;
  try {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { acct: creds.acct, since } }),
    });
    const j = await r.json();
    const rows = j?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
    const workers = rows
      .filter((x: any) => monitorWorkersRe().test(x.dimensions.scriptName))
      .map((x: any) => ({ name: x.dimensions.scriptName, reqPerDay: x.sum.requests, reqPerMonth: Math.round(x.sum.requests * 30.4) }))
      .sort((a: any, b: any) => b.reqPerMonth - a.reqPerMonth);
    const totalMonth = workers.reduce((n: number, w: any) => n + w.reqPerMonth, 0);
    const pctOfIncluded = (totalMonth / CF_INCLUDED_REQUESTS) * 100;
    // Marginal cost: only requests past the flat plan's included quota cost anything; the
    // standalone figure shows what they'd cost if billed purely per-request.
    const standaloneMonthly = (totalMonth / 1_000_000) * CF_OVERAGE_PER_MILLION;
    const marginalMonthly = (Math.max(0, totalMonth - CF_INCLUDED_REQUESTS) / 1_000_000) * CF_OVERAGE_PER_MILLION;
    const body = {
      updatedAt: new Date().toISOString(),
      totalReqPerMonth: totalMonth,
      includedRequests: CF_INCLUDED_REQUESTS,
      pctOfIncluded,
      marginalMonthly,
      standaloneMonthly,
      plan: `Workers Paid ($${CF_PLAN_FLAT_USD}/mo flat, ${CF_INCLUDED_REQUESTS / 1_000_000}M requests included)`,
      workers,
    };
    costCache = { at: Date.now(), body };
    return Response.json(body);
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 502 });
  }
}

async function securityScanReport(): Promise<Response> {
  const res = await fetchScan();
  if (res.state === "not-configured") {
    return Response.json({ configured: false, reason: "No cloud security scanner is set up, so there are no cloud findings to show." });
  }
  if (res.state !== "ok") return Response.json({ error: `security scanner unreachable: ${res.reason}` }, { status: 502 });
  const report = res.report;
  const failing = report.checks.filter((c) => c.status === "fail");
  const bySeverity: Record<string, number> = {};
  for (const c of failing) bySeverity[c.severity] = (bySeverity[c.severity] ?? 0) + 1;
  return Response.json({
    timestamp: report.timestamp,
    summary: report.summary,
    targets: new Set(report.checks.map((c) => c.target)).size,
    bySeverity,
    pentest: await pentestOnline(),
    failing: failing
      .sort((a, b) => ["critical", "high", "medium", "low"].indexOf(a.severity) - ["critical", "high", "medium", "low"].indexOf(b.severity))
      .map((c) => ({ target: c.target, category: c.category, check: c.check, severity: c.severity })),
  });
}

interface CodeSweepState {
  app: string;
  version: number;
  running?: { pid: number; started_at: string; head: string };
  completed_at?: string;
  mode?: "full" | "incremental";
  head?: string;
  wall_ms?: number;
  prompt_bytes?: number;
  files_in_scope?: string[];
  snapshot_at?: string;
  findings?: { raw: number; corroborated: number; dropped: number; registered: string[]; existing: string[] };
  error?: string;
  error_at?: string;
}

/** What the code-sweep panel says when no sweep has ever written its state folder (Pulse ISA F67). */
export const CODESWEEP_UNSET = "No code sweep has run on this machine, so there is no white-box security state to show.";

/**
 * Read-only presentation data. Bunker owns these files and Pulse never invokes a sweep. A missing sweep folder means no
 * sweep ever ran: the answer adds `configured: false` and why beside its empty list. A folder that exists with no app in it
 * is set up and empty, and says nothing more.
 */
export function codeSweepReport(codesweepDir = CODESWEEP_DIR): { apps: { app: string; state: CodeSweepState | null }[]; configured?: false; reason?: string } {
  if (!existsSync(codesweepDir)) return { apps: [], configured: false, reason: CODESWEEP_UNSET };
  let apps: string[];
  try { apps = readdirSync(codesweepDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(); } catch { return { apps: [] }; }
  return { apps: apps.map((app) => {
    const path = join(codesweepDir, app, "state.json");
    let state: CodeSweepState | null = null;
    if (existsSync(path)) {
      try { state = JSON.parse(readFileSync(path, "utf8")) as CodeSweepState; } catch { /* unreadable state is represented as absent */ }
    }
    return { app, state };
  }) };
}

/**
 * The Bunker data API: the principal's own app monitor (scan grades, code-sweep state, site uptime, worker cost). Who may
 * call it is decided before dispatch for every Pulse route by the caller gate in lib/host-guard.ts.
 * It admits local processes and the principal on configured tailnet devices using an accepted hostname.
 * POST /refresh also passes the cross-site write guard. Pinned by bunker.caller-gate.test.ts.
 */
export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (!pathname.startsWith("/api/bunker")) return null;
  const sub = pathname.replace(/^\/api\/bunker/, "") || "/";

  if (sub === "/status") return Response.json(health());
  if (req.method === "GET" && sub === "/security-scan") return securityScanReport();
  if (req.method === "GET" && sub === "/codesweep") return Response.json(codeSweepReport());
  if (req.method === "GET" && sub === "/sitehealth") return siteHealthReport();
  if (req.method === "GET" && sub === "/cost") return costReport();

  if (req.method === "POST" && sub === "/refresh") {
    const r = await refresh();
    return Response.json({ ok: r.ok, reason: r.reason ?? null, lastFetch: state.lastFetch?.toISOString() ?? null });
  }

  // Serve an app's visual: live screenshot (bunker shots), social image, or favicon.
  if (req.method === "GET" && sub.startsWith("/asset")) {
    const u = new URL(req.url);
    const appName = u.searchParams.get("app");
    const kindParam = u.searchParams.get("kind");
    const found = state.cache?.apps?.find((a: any) => a.name === appName);
    if (!found) return Response.json({ error: "unknown app" }, { status: 404 });
    // Screenshots live centrally in the USER data tree (never in an app's deploy payload, never in the code tree).
    // Brand assets are served from the repo-relative path the registry FOUND (stacks
    // disagree on where og/favicon live), re-validated here against a closed shape so
    // a poisoned cache still cannot traverse: no "..", no absolute path, fixed basename.
    const rel = kindParam === "favicon" ? found.faviconPath : found.ogPath;
    const SAFE_ASSET = /^(?:public|static|assets)?\/?(?:img\/|images\/|assets\/)?(?:og|favicon)\.(?:png|jpe?g|webp|svg|ico)$/;
    if (kindParam !== "shot" && (typeof rel !== "string" || !SAFE_ASSET.test(rel))) {
      return Response.json({ error: "no asset" }, { status: 404 });
    }
    const path = kindParam === "shot"
      ? join(BUNKER_SHOTS_DIR, `${found.name}.png`)
      : join(found.dir, rel as string); // dir from trusted registry; rel shape-validated above
    if (!existsSync(path)) return Response.json({ error: "no asset" }, { status: 404 });
    return new Response(Bun.file(path), { headers: { "Cache-Control": "public, max-age=300" } });
  }

  if (req.method === "GET" && (sub === "/" || sub === "")) {
    if (!state.cache) {
      // "Never deployed" and "first sweep still pending" both produce an empty
      // snapshot; only the former never resolves, so name it on the wire.
      // (public issue #2018, @0bsolescence)
      const available = bunkerAvailable();
      const empty = { apps: [], summary: { apps: 0, green: 0, probesPass: 0, probesTotal: 0, manual: 0 }, lastFetch: null };
      // Never set up is a state to invite, not a stale snapshot to alarm on.
      if (!available) return Response.json({ ...empty, stale: false, available, configured: false, reason: BUNKER_UNSET });
      return Response.json({ ...empty, stale: true, available, stale_reason: "no snapshot yet — the Bunker monitor has not completed a sweep" });
    }
    // Fold the cloud security grade into each app so every bay carries
    // "when was the last security check, and is it green/orange/red".
    const scan = await fetchScan();
    const report = scan.state === "ok" ? scan.report : null;
    const apps = (state.cache.apps ?? []).map((a: any) => ({
      ...a,
      security: report ? securityForApp(a.name, report) : null,
    }));
    // Panel-level security-source state so the card face can render a red/degraded
    // "scanner unreachable" indicator instead of a blank panel that reads as
    // all-clear. `not-configured` stays silent (no security system installed).
    const security_source =
      scan.state === "ok" ? { state: "ok" as const, timestamp: scan.report.timestamp }
      : scan.state === "unreachable" ? { state: "unreachable" as const, reason: scan.reason }
      : { state: "not-configured" as const };
    const age = snapshotAge();
    return Response.json({
      ...state.cache,
      apps,
      security_source,
      lastFetch: state.lastFetch?.toISOString() ?? null,
      stale: age.stale,
      ...(age.reason ? { stale_reason: age.reason } : {}),
    });
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}
