#!/usr/bin/env bun
/**
 * CloudPager.ts — turn the cloud site-health worker's red rows into a text on the principal's line.
 *
 * The cloud dead-man switch (the site-health worker) pages by email. A local watcher can go quiet
 * at night while the machine's scheduler is frozen, and an email alone can sit unread for hours.
 * The always-on Pulse
 * process polls the worker's /status every 5 minutes and texts once per episode the WORKER has decided
 * (Bunker ISC-290, D-28): down when the worker holds a red episode open, back when the worker closed it.
 * It keeps no confirmation rule of its own, so the mail and the text can never tell two different stories.
 *
 * Named limit: this runs on the Mac. A sleeping or dead Mac still gets only the email leg.
 *
 *   bun LIFEOS/TOOLS/CloudPager.ts once [--dry-run]
 *
 * State: MEMORY/STATE/cloud-pager.json — { red: { <app name>: <since ISO> } }: the apps texted as down.
 * An app is texted when the worker holds its episode open and it is red now: the worker's two confirming cycles
 * are the only hold, so a text never trails or misses a page the mail already sent. When the worker closes the
 * episode (55 minutes out of red) the app is texted once more, by what it closed on: "is back" on green,
 * or "working again, a lesser check still failing" on degraded, and never "back" for an app that
 * only left red (2026-12-10: "Surface is back" went out with two of its checks still failing).
 * One run at a time (a lock file). Pages say what is true in plain words: down only when the home was not
 * served (ISC-291).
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
/** A lock older than this belongs to a run that died. */
export const LOCK_STALE_MS = 10 * 60_000;

/** A row of the worker's /status. `alerted` is "red" while the worker holds an episode open; `reason` says why a red row is red. */
export interface StatusApp { name: string; state: string; type?: string; url?: string; since?: string; updated_at?: string; alerted?: string | null; reason?: string; checks?: Array<{ label: string; ok: boolean; path?: string; critical?: boolean; security?: boolean }> }
/** red: apps texted as down, with when. unreachableSince: when the worker's /status first stopped answering, cleared the moment it answers. */
export interface PagerState { red: Record<string, string>; unreachableSince?: string }
/** The worker's rows are evidence only while it is cycling. Past this age they are not, and that itself is the news (ISC-294). */
export const STALE_MS = 60 * 60_000;
/** The row that stands for the worker itself when it has gone quiet. */
export const MONITOR_NAME = "app-monitoring";
/** eased: apps whose episode the worker closed while a lesser check still fails: the outage is over, the app is not all green. */
export interface Transitions { wentRed: StatusApp[]; recovered: string[]; eased?: string[]; next: PagerState }

// ── Pure (tested) ────────────────────────────────────────────────────────────

export function transitions(prev: PagerState, apps: StatusApp[], nowIso: string): Transitions {
  const next: PagerState = { red: {} };
  const wentRed: StatusApp[] = [];
  const recovered: string[] = [];
  const eased: string[] = [];
  for (const a of apps) {
    const open = a.alerted === "red"; // the worker's own confirmed, still-open episode
    if (prev.red[a.name]) {
      // Texted as down. While the worker holds the episode open it stays, silently, whatever its state this cycle;
      // so does an app that is red again before the worker has confirmed it. Once the worker has closed the
      // episode the app leaves the ledger, so its next outage is texted: back if it closed on green, eased if not.
      if (open || a.state === "red") next.red[a.name] = prev.red[a.name]!;
      else if (a.state === "green") recovered.push(a.name);
      else eased.push(a.name);
      continue;
    }
    if (open && a.state === "red") { next.red[a.name] = nowIso; wentRed.push(a); }
  }
  // An app removed from the checker is absent from `apps`, so it leaves the ledger silently, never "is back".
  return { wentRed, recovered, eased, next };
}

/** True when the worker's newest row is older than staleMs: it has stopped cycling, or its store has stopped taking writes. */
export function monitoringStale(apps: StatusApp[], nowIso: string, staleMs: number = STALE_MS): { stale: boolean; newest: string | null } {
  const times = apps.map((a) => Date.parse(a.updated_at ?? "")).filter((t) => Number.isFinite(t));
  if (times.length === 0) return { stale: false, newest: null };
  const newest = Math.max(...times);
  return { stale: Date.parse(nowIso) - newest >= staleMs, newest: new Date(newest).toISOString() };
}

/**
 * The rows the pager acts on (ISC-294). While the worker is cycling: its rows, plus a green row for monitoring itself.
 * Once it has gone quiet its rows are no evidence about any app, so every app already texted is held exactly where it
 * was, nothing new is paged from them, and one red row says monitoring stopped.
 */
export function withMonitor(prev: PagerState, apps: StatusApp[], nowIso: string, staleMs: number = STALE_MS): StatusApp[] {
  const m = monitoringStale(apps, nowIso, staleMs);
  if (!m.stale) return [...apps.filter((a) => a.name !== MONITOR_NAME), { name: MONITOR_NAME, state: "green", alerted: "" }];
  const held = Object.keys(prev.red).filter((n) => n !== MONITOR_NAME).map((n): StatusApp => ({ name: n, state: "red", alerted: "red", since: prev.red[n] }));
  return [...held, { name: MONITOR_NAME, state: "red", alerted: "red", reason: "watcher", since: m.newest ?? nowIso }];
}

/** How a page names an app: a heartbeat job by its job, anything else by its name, always in words. */
export function appWords(name: string): string { return plainName(name); }

/** True when the row is a plain outage or a quiet watcher: the two shapes the word "down" is true for. */
const isDown = (a: StatusApp): boolean => !a.reason || a.reason === "down" || a.reason === "watcher";

/**
 * What is wrong, in plain words, from the worker's own reason (ISC-291): "down" only when the home was not served.
 * A failing check's label is quoted only when it reads as prose, and for a not-working app it is the critical one.
 */
export function downWhy(a: StatusApp): string {
  if (a.name === MONITOR_NAME) return " has stopped checking your apps";
  if (a.reason === "watcher" || a.type === "heartbeat" || /^heartbeat:/i.test(a.name)) return " stopped checking in";
  if (a.reason === "exposed") return " is serving something it should refuse";
  const failing = a.checks?.filter((c) => !c.ok) ?? [];
  const boundary = (c: { label: string; security?: boolean }): boolean => c.security === true || /\[security\]/i.test(c.label);
  // The worker's own pick: a critical check that is not a boundary row (severity.ts); those are critical as exposures.
  // A down app quotes its home check or nothing: the first failing row of a dead site is whichever page was probed first.
  const cause = a.reason === "not-working" ? failing.find((c) => c.critical && !boundary(c)) ?? failing[0]
    : a.reason === "down" ? failing.find((c) => c.path === "/" && !boundary(c)) : failing[0];
  const label = cause?.label?.trim() ?? "";
  const said = label && !machineryIn(label).length ? `: ${label.replace(/[.\s]+$/, "")}` : "";
  return a.reason === "not-working" ? ` is up, but a key part of it is failing${said}` : ` is down${said}`;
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
  for (const n of t.eased ?? []) lines.push(`✅ ${appWords(n)} is working again. A lesser check is still failing.`);
  if (lines.length === 0) return null;
  const down = t.wentRed.length, up = t.recovered.length + (t.eased?.length ?? 0), apps = (n: number) => `${n} app${n === 1 ? "" : "s"}`;
  const word = t.wentRed.every(isDown) ? "down" : "in trouble";
  // "recovered" is said only when every closing app is green; an app that closed with a lesser check failing is "working again".
  const upWord = (t.eased?.length ?? 0) > 0 ? "working again" : "recovered";
  const title = down && up ? `${apps(down)} ${word}, ${up} ${upWord}` : down ? `${apps(down)} ${word}` : `${apps(up)} ${upWord}`;
  return textCard({ kind: down ? "down" : "recovered", title, body: lines, cap: PAGE_CAP });
}

// ── IO ───────────────────────────────────────────────────────────────────────

export function readState(): PagerState | null {
  try { return JSON.parse(readFileSync(STATE_PATH, "utf8")) as PagerState; } catch { return null; }
}

export function writeState(s: PagerState): void {
  invariant(s && typeof s.red === "object", "cloud-pager state must carry red");
  for (const [name, iso] of Object.entries(s.red)) invariant(name.length > 0 && !Number.isNaN(Date.parse(iso)), `red[${name}] must be an ISO time`);
  invariant(s.unreachableSince === undefined || !Number.isNaN(Date.parse(s.unreachableSince)), "unreachableSince must be an ISO time");
  mkdirSync(join(STATE_PATH, ".."), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + "\n");
}

/**
 * One poll's decision, pure (ISC-294). `apps` is null when /status did not answer and empty when it answered with
 * no rows: either way there is no evidence about any app, so every texted app is held where it was. A worker that
 * has not answered for STALE_MS is the same news as one whose rows are that old, and is said once.
 */
export function plan(prev: PagerState, apps: StatusApp[] | null, nowIso: string, staleMs: number = STALE_MS): Transitions {
  const red = prev.red ?? {};
  if (apps && apps.length > 0) return transitions({ red }, withMonitor({ red }, apps, nowIso, staleMs), nowIso);
  const since = prev.unreachableSince ?? nowIso;
  const quiet = Date.parse(nowIso) - Date.parse(since) >= staleMs;
  const next: PagerState = { red: { ...red }, unreachableSince: since };
  if (!quiet || red[MONITOR_NAME]) return { wentRed: [], recovered: [], eased: [], next };
  next.red[MONITOR_NAME] = nowIso;
  return { wentRed: [{ name: MONITOR_NAME, state: "red", alerted: "red", reason: "watcher", since }], recovered: [], eased: [], next };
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
  const nowIso = new Date().toISOString();
  const prev = readState();
  // First run ever: the pager reports TRANSITIONS from the moment it starts. Episodes the worker already holds
  // open were paged by its email leg; texting them now would be a day-old alarm. They are recorded as the
  // baseline and named in the log line instead. Only confirmed episodes seed: an unconfirmed red that cleared
  // would otherwise text "is back" for an outage nobody was told about.
  if (!prev) {
    if (!apps || apps.length === 0) return { polled: false, configured: true, wentRed: [], recovered: [], text: null };
    const seeded: PagerState = { red: Object.fromEntries(apps.filter((a) => a.alerted === "red").map((a) => [a.name, nowIso])) };
    if (!opts.dryRun) writeState(seeded);
    return { polled: true, seeded: Object.keys(seeded.red), wentRed: [], recovered: [], text: null };
  }
  const polled = !!apps && apps.length > 0;
  const t = plan(prev, apps, nowIso);
  const text = composePage(t);
  const names = { wentRed: t.wentRed.map((a) => a.name), recovered: [...t.recovered, ...(t.eased ?? [])] };
  let sent: { ok: boolean; reason: string } | undefined;
  if (text && !opts.dryRun && inQuietHours()) {
    // Quiet hours: send nothing and leave the texted apps where they were, so a red that is still red
    // at the end of the window pages then, and one that recovered overnight never pages at all.
    // The unreachable clock still runs, so a worker that went quiet overnight is said when the window ends.
    writeState({ red: prev.red ?? {}, ...(t.next.unreachableSince ? { unreachableSince: t.next.unreachableSince } : {}) });
    return { polled, configured: true, ...names, text, sent: { ok: false, reason: "quiet hours" } };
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
  return { polled, configured: true, ...names, text, sent };
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd !== "once") { console.error("usage: CloudPager.ts once [--dry-run]"); process.exit(1); }
  const r = await once({ dryRun: args.includes("--dry-run") });
  console.log(JSON.stringify(r));
  // Unconfigured is neutral (exit 0); a configured worker that cannot be polled is a fault (exit 3).
  process.exit(r.polled || r.configured === false ? 0 : 3);
}
