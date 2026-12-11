#!/usr/bin/env bun
/**
 * CloudPager.ts — turn the cloud site-health worker's red rows into a text on the principal's line.
 *
 * The cloud dead-man switch (the site-health worker) pages by email. A local watcher can go quiet
 * at night while the machine's scheduler is frozen, and an email alone can sit unread for hours.
 * The always-on Pulse
 * process polls the worker's /status every 5 minutes and texts once per transition:
 * an app that just went red, an app that just recovered. Same-state polls stay silent.
 *
 * Named limit: this runs on the Mac. A sleeping or dead Mac still gets only the email leg.
 *
 *   bun LIFEOS/TOOLS/CloudPager.ts once [--dry-run]
 *
 * State: MEMORY/STATE/cloud-pager.json — { red: { <app name>: <since ISO> }, pending?: { <app name>: <since ISO> } }.
 * An app pages only once it has stayed red for CONFIRM_MS (pending until then), and only a paged app pages its recovery,
 * so a red that clears within minutes (a heartbeat at its limit) never reaches the phone. One run at a time (a lock file).
 * Pages say names and outcomes in plain words, never the worker's check labels or service ids.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lifeosPath } from "./Paths.ts";
import { join } from "node:path";
import { configuredHeartbeatWorker, heartbeatConfig, parseHeartbeatConfig } from "./Heartbeat.ts";
import { workflowsConfigPath } from "./WorkflowsConfig.ts";
import { invariant } from "./Invariant.ts";
import { sendOwnText } from "./SchedulerWatch.ts";
import { inQuietHours } from "./QuietHours.ts";
import { machineryIn, plainName, textCard } from "./TextFormat.ts";
import { closeSync, openSync, statSync } from "node:fs";

const STATE_PATH = lifeosPath("MEMORY", "STATE", "cloud-pager.json");
const LOCK_PATH = lifeosPath("MEMORY", "STATE", "cloud-pager.lock");
/** A red must hold this long before it pages: a heartbeat that misses its limit by minutes and recovers stays quiet. */
export const CONFIRM_MS = 15 * 60_000;
/** A lock older than this belongs to a run that died. */
export const LOCK_STALE_MS = 10 * 60_000;

export interface StatusApp { name: string; state: string; url?: string; checks?: Array<{ label: string; ok: boolean }> }
/** red: apps paged as down, with when they went red. pending: apps red but not yet held for CONFIRM_MS. */
export interface PagerState { red: Record<string, string>; pending?: Record<string, string> }
export interface Transitions { wentRed: StatusApp[]; recovered: string[]; next: PagerState }

// ── Pure (tested) ────────────────────────────────────────────────────────────

export function transitions(prev: PagerState, apps: StatusApp[], nowIso: string, confirmMs: number = CONFIRM_MS): Transitions {
  const next: PagerState = { red: {}, pending: {} };
  const wentRed: StatusApp[] = [];
  const now = Date.parse(nowIso);
  for (const a of apps) {
    if (a.state !== "red") continue;
    if (prev.red[a.name]) { next.red[a.name] = prev.red[a.name]!; continue; }
    const since = prev.pending?.[a.name] ?? nowIso;
    if (now - Date.parse(since) >= confirmMs) { next.red[a.name] = since; wentRed.push(a); }
    else next.pending![a.name] = since;
  }
  // A paged app that is now green recovered. An app removed from the checker leaves the ledger silently.
  // A pending app that cleared was never paged.
  const present = new Set(apps.map((a) => a.name));
  const recovered = Object.keys(prev.red).filter((n) => !next.red[n] && present.has(n));
  return { wentRed, recovered, next };
}

/** How a page names an app: a heartbeat job by its job, anything else by its name, always in words. */
export function appWords(name: string): string { return plainName(name); }

/** Why an app is down, in plain words: the worker's failing check when it reads as prose, else nothing. */
export function downWhy(a: StatusApp): string {
  if (/^heartbeat:/i.test(a.name)) return " stopped checking in";
  const label = a.checks?.find((c) => !c.ok)?.label?.trim() ?? "";
  return label && !machineryIn(label).length ? ` is down: ${label.replace(/[.\s]+$/, "")}` : " is down";
}

/** Pages are capped here (F13); a card over the cap drops whole app lines, never half of one. */
export const PAGE_CAP = 380;
/**
 * The page (F13): one card per poll. A 🔴 card when anything went red (the title carries the full count, so lines dropped by the cap are
 * still counted), a ✅ card when only recoveries remain, one line per app either way.
 */
export function composePage(t: Transitions): string | null {
  const lines: string[] = [];
  for (const a of t.wentRed) lines.push(`🔴 ${appWords(a.name)}${downWhy(a)}.`);
  for (const n of t.recovered) lines.push(`✅ ${appWords(n)} is back.`);
  if (lines.length === 0) return null;
  const down = t.wentRed.length, up = t.recovered.length, apps = (n: number) => `${n} app${n === 1 ? "" : "s"}`;
  const title = down && up ? `${apps(down)} down, ${up} recovered` : down ? `${apps(down)} down` : `${apps(up)} recovered`;
  return textCard({ kind: down ? "down" : "recovered", title, body: lines, cap: PAGE_CAP });
}

// ── IO ───────────────────────────────────────────────────────────────────────

export function readState(): PagerState | null {
  try { return JSON.parse(readFileSync(STATE_PATH, "utf8")) as PagerState; } catch { return null; }
}

export function writeState(s: PagerState): void {
  invariant(s && typeof s.red === "object", "cloud-pager state must carry red");
  for (const [name, iso] of Object.entries(s.red)) invariant(name.length > 0 && !Number.isNaN(Date.parse(iso)), `red[${name}] must be an ISO time`);
  for (const [name, iso] of Object.entries(s.pending ?? {})) invariant(name.length > 0 && !Number.isNaN(Date.parse(iso)) && !s.red[name], `pending[${name}] must be an ISO time for an app not already paged`);
  mkdirSync(join(STATE_PATH, ".."), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + "\n");
}

export async function fetchStatus(): Promise<StatusApp[] | null> {
  const cfg = heartbeatConfig();
  if (!cfg) return null;
  try {
    const r = await fetch(`${cfg.url}/status`, { headers: { Authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return null;
    const j = (await r.json()) as { apps?: StatusApp[] };
    return Array.isArray(j.apps) ? j.apps : null;
  } catch { return null; }
}

const NOT_CONFIGURED_MARKER = lifeosPath("MEMORY", "STATE", "cloud-pager-unconfigured.marker");
export const NOT_CONFIGURED_NOTICE = "CloudPager: no site-health worker configured. Set site_health_worker or LIFEOS_HEARTBEAT_URL to enable paging.";

/**
 * A Workflows config can exist without a worker. An explicit target keeps reporting errors,
 * as does a legacy default target for a pager that has already polled and saved its baseline.
 */
export function workerConfigured(
  readConfig: () => string = () => readFileSync(workflowsConfigPath(), "utf8"),
  envUrl: string | undefined = process.env.LIFEOS_HEARTBEAT_URL,
  hasBaseline: () => boolean = () => readState() !== null,
): boolean {
  if (envUrl) return true;
  let config: string;
  try { config = readConfig(); } catch { return false; }
  return !!configuredHeartbeatWorker(config) || (parseHeartbeatConfig(config) !== null && hasBaseline());
}

/** Report changes in a pager's failure and reset its episode on a successful run. */
export function pagerFailureTracker(): (tool: string, code: number | null, stdout: string, stderr: string) => boolean {
  const failures = new Map<string, string>();
  return (tool, code, stdout, stderr) => {
    if (code === 0) {
      failures.delete(tool);
      return false;
    }
    const signature = JSON.stringify([code, Bun.hash(stdout).toString(), Bun.hash(stderr).toString()]);
    if (failures.get(tool) === signature) return false;
    failures.set(tool, signature);
    return true;
  };
}

export interface OnceResult { polled: boolean; configured?: boolean; notice?: string; seeded?: string[]; wentRed: string[]; recovered: string[]; text: string | null; sent?: { ok: boolean; reason: string } }

/** One pager run at a time: Pulse starts one every five minutes without waiting, and two runs reading the same state send the same page twice. */
export function takeLock(path: string = LOCK_PATH, now: number = Date.now()): (() => void) | null {
  mkdirSync(join(path, ".."), { recursive: true });
  try { if (now - statSync(path).mtimeMs > LOCK_STALE_MS) rmSync(path, { force: true }); } catch { /* no lock yet */ }
  try { closeSync(openSync(path, "wx")); } catch { return null; }
  return () => { try { rmSync(path, { force: true }); } catch { /* released by staleness */ } };
}

export async function once(opts: { dryRun: boolean }, configured: boolean = workerConfigured()): Promise<OnceResult> {
  if (opts.dryRun || !configured) return onceLocked(opts, configured);
  const release = takeLock();
  if (!release) return { polled: false, configured: true, notice: "another pager run holds the lock", wentRed: [], recovered: [], text: null };
  try { return await onceLocked(opts, configured); } finally { release(); }
}

async function onceLocked(opts: { dryRun: boolean }, configured: boolean): Promise<OnceResult> {
  if (!configured) {
    // Say it once: a marker records that the notice was given, and is cleared when a worker is configured.
    const first = !existsSync(NOT_CONFIGURED_MARKER);
    if (first && !opts.dryRun) {
      try { mkdirSync(join(NOT_CONFIGURED_MARKER, ".."), { recursive: true }); writeFileSync(NOT_CONFIGURED_MARKER, new Date().toISOString() + "\n"); } catch { /* the notice is a courtesy */ }
    }
    return { polled: false, configured: false, notice: first ? NOT_CONFIGURED_NOTICE : undefined, wentRed: [], recovered: [], text: null };
  }
  if (!opts.dryRun) { try { rmSync(NOT_CONFIGURED_MARKER, { force: true }); } catch { /* ignore */ } }
  const apps = await fetchStatus();
  if (!apps) return { polled: false, configured: true, wentRed: [], recovered: [], text: null };
  const nowIso = new Date().toISOString();
  const prev = readState();
  // First run ever: the pager reports TRANSITIONS from the moment it starts. Rows already
  // red were paged by the worker's email leg; texting them now would be a day-old alarm.
  // They are recorded as the baseline and named in the log line instead.
  if (!prev) {
    const seeded: PagerState = { red: Object.fromEntries(apps.filter((a) => a.state === "red").map((a) => [a.name, nowIso])), pending: {} };
    if (!opts.dryRun) writeState(seeded);
    return { polled: true, seeded: Object.keys(seeded.red), wentRed: [], recovered: [], text: null };
  }
  const t = transitions(prev, apps, nowIso);
  const text = composePage(t);
  let sent: { ok: boolean; reason: string } | undefined;
  if (text && !opts.dryRun && inQuietHours()) {
    // Quiet hours: send nothing and leave the ledger where it was, so a red that is still red
    // at the end of the window pages then, and one that recovered overnight never pages at all.
    return { polled: true, wentRed: t.wentRed.map((a) => a.name), recovered: t.recovered, text, sent: { ok: false, reason: "quiet hours" } };
  }
  if (text && !opts.dryRun) {
    const r = sendOwnText(text, "cloudpager");
    sent = { ok: r.ok, reason: r.reason };
    // Only advance the ledger when the page actually left; a failed send retries next poll. A page Relay held for showing
    // code is final (it is recorded for the owner), so the ledger moves on rather than retrying it every five minutes.
    if (r.ok || r.held) writeState(t.next);
  } else if (!text && !opts.dryRun) {
    writeState(t.next);
  }
  return { polled: true, wentRed: t.wentRed.map((a) => a.name), recovered: t.recovered, text, sent };
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd !== "once") { console.error("usage: CloudPager.ts once [--dry-run]"); process.exit(1); }
  const r = await once({ dryRun: args.includes("--dry-run") });
  console.log(JSON.stringify(r));
  // Unconfigured is neutral (exit 0); a configured worker that cannot be polled is a fault (exit 3).
  process.exit(r.polled || r.configured === false ? 0 : 3);
}
