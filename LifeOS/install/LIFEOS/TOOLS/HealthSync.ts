#!/usr/bin/env bun
/**
 * @version 1.0.3.9
 * HealthSync foundation CLI.
 *
 * Usage:
 *   bun LIFEOS/TOOLS/HealthSync.ts pull
 *   bun LIFEOS/TOOLS/HealthSync.ts backfill oura --since 2031-01-01   # one-off history pull
 *   bun LIFEOS/TOOLS/HealthSync.ts pull --source oura
 *   bun LIFEOS/TOOLS/HealthSync.ts status
 *   bun LIFEOS/TOOLS/HealthSync.ts current
 *   bun LIFEOS/TOOLS/HealthSync.ts auth oura
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import type {
  Ctx,
  CurrentJson,
  LastNight,
  OuraTokens,
  SourceName,
  SourceResult,
  SourceState,
  SourceStatus,
  SyncState,
} from "./healthsync/types";
import {
  appendJsonl,
  buildCtx,
  dayKey,
  isoNow,
  loadState,
  saveState,
  saveTokens,
  timedFetch,
  withTimeout,
  writeJson,
} from "./healthsync/store";
import { lifeosPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

type SourcePull = (ctx: Ctx) => Promise<SourceResult>;
type SourceModule = { pull: SourcePull };
type CliCommand = "pull" | "status" | "current" | "auth" | "backfill";

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const PREFIX = "[HealthSync]";
const SOURCE_NAMES: readonly SourceName[] = ["oura", "eightsleep", "apple", "function"];
const CURRENT_PATH = lifeosPath("USER", "HEALTH", "current.json");
const HEALTHSYNC_LOG_PATH = lifeosPath("MEMORY", "OBSERVABILITY", "healthsync.jsonl");
const FRESH_MS = 25 * 60 * 60 * 1000;
const RUN_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const AUTH_PORT = 8474;
// Oura rejects the literal 127.0.0.1 form with 400 invalid_request; localhost
// is accepted (302) and resolves to the same loopback the callback server binds.
const AUTH_REDIRECT_URI = `http://localhost:${AUTH_PORT}/callback`;

function usage(): string {
  return [
    "Usage:",
    "  bun LIFEOS/TOOLS/HealthSync.ts pull [--source oura|eightsleep|apple|function]",
    "  bun LIFEOS/TOOLS/HealthSync.ts status [--source oura|eightsleep|apple|function]",
    "  bun LIFEOS/TOOLS/HealthSync.ts current",
    "  bun LIFEOS/TOOLS/HealthSync.ts auth oura",
    "  bun LIFEOS/TOOLS/HealthSync.ts backfill oura --since YYYY-MM-DD [--overwrite] [--dry-run]",
  ].join("\n");
}

/**
 * One-off history pull. Only Oura today: its cloud holds the whole ring
 * history, and the hourly pull only ever asks for the last 7 days.
 */
async function runBackfill(args: string[]): Promise<number> {
  const source = args[0];
  if (source !== "oura") {
    console.error(`${PREFIX} backfill supports: oura (got "${source ?? ""}")`);
    return 1;
  }
  const sinceAt = args.indexOf("--since");
  const since = sinceAt !== -1 ? args[sinceAt + 1] : undefined;
  if (!since || since.startsWith("--")) {
    console.error(`${PREFIX} backfill needs --since YYYY-MM-DD`);
    return 1;
  }
  const ctx = await buildCtx();
  const mod = (await loadSourceModule("oura")) as unknown as {
    backfill: (c: Ctx, s: string, o: { overwrite?: boolean; dryRun?: boolean }) => Promise<import("./healthsync/oura").BackfillResult>;
  };
  const r = await mod.backfill(ctx, since, {
    overwrite: args.includes("--overwrite"),
    dryRun: args.includes("--dry-run"),
  });
  if (!r.ok) {
    console.error(`${PREFIX} backfill failed: ${r.error}`);
    return 1;
  }
  log(
    `oura backfill ${r.since}..${r.until}: ${r.records} records over ${r.pages} pages → ${r.daysSeen} days ` +
    `(${r.firstDay}..${r.lastDay}), ${r.written} written, ${r.skipped} already present` +
    (args.includes("--dry-run") ? " [dry run]" : ""),
  );
  return 0;
}

function log(message: string): void {
  console.log(`${PREFIX} ${message}`);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function parseSource(value: string): SourceName {
  if ((SOURCE_NAMES as readonly string[]).includes(value)) {
    return value as SourceName;
  }
  throw new Error(`invalid source: ${value}`);
}

function selectedSources(args: string[]): SourceName[] {
  const sourceAt = args.indexOf("--source");
  if (sourceAt === -1) {
    return [...SOURCE_NAMES];
  }

  const value = args[sourceAt + 1];
  if (value === undefined) {
    throw new Error("--source requires a value");
  }
  return [parseSource(value)];
}

function emptyResult(source: SourceName, status: SourceStatus, lastError: string | null): SourceResult {
  return {
    source,
    status,
    records: 0,
    lastError,
    lastSuccess: null,
    ms: 0,
  };
}

async function modulePull(
  source: SourceName,
  loader: () => Promise<SourceModule>,
  ctx: Ctx,
): Promise<SourceResult> {
  const startedAt = Date.now();
  try {
    const mod = await loader();
    // A per-fetch timeout of 15 seconds cannot bound a
    // module doing sequential login + data calls (or a hung brctl).
    const result = await withTimeout(mod.pull(ctx), 25_000, `${source} pull`);
    return {
      ...result,
      ms: result.ms || Date.now() - startedAt,
    };
  } catch (error) {
    const message = errorMessage(error);
    const isMissingModule =
      message.includes("Cannot find module") ||
      message.includes("Module not found") ||
      message.includes("ENOENT") ||
      message.includes("ResolveMessage");

    if (isMissingModule) {
      return {
        ...emptyResult(source, "unconfigured", "module not yet built"),
        ms: Date.now() - startedAt,
      };
    }

    return {
      ...emptyResult(source, "failed", message),
      ms: Date.now() - startedAt,
    };
  }
}

async function loadSourceModule(source: SourceName): Promise<SourceModule> {
  const modulePath = `./healthsync/${source}.ts`;
  return (await import(modulePath)) as SourceModule;
}

const SOURCES: Record<SourceName, SourcePull> = {
  oura: (ctx: Ctx) => modulePull("oura", () => loadSourceModule("oura"), ctx),
  eightsleep: (ctx: Ctx) => modulePull("eightsleep", () => loadSourceModule("eightsleep"), ctx),
  apple: (ctx: Ctx) => modulePull("apple", () => loadSourceModule("apple"), ctx),
  function: (ctx: Ctx) => modulePull("function", () => loadSourceModule("function"), ctx),
};

async function isolatedPull(source: SourceName, ctx: Ctx): Promise<SourceResult> {
  const startedAt = Date.now();
  try {
    return await SOURCES[source](ctx);
  } catch (error) {
    return {
      source,
      status: "failed",
      records: 0,
      lastError: errorMessage(error),
      lastSuccess: null,
      ms: Date.now() - startedAt,
    };
  }
}

function mergeState(prev: SyncState, results: SourceResult[]): SyncState {
  const next: SyncState = { ...prev };
  for (const result of results) {
    const oldState: SourceState = next[result.source] ?? {
      lastSuccess: null,
      lastError: null,
      lastHash: null,
    };
    next[result.source] = {
      lastSuccess: result.status === "ok" ? result.lastSuccess : oldState.lastSuccess,
      lastError: result.lastError,
      lastHash: result.lastHash === undefined ? oldState.lastHash : result.lastHash,
      // Lockout protection for unofficial APIs: count consecutive failed logins.
      consecutiveAuthFailures: result.authAttempted === true
        ? (result.authFailed === true ? (oldState.consecutiveAuthFailures ?? 0) + 1 : 0)
        : oldState.consecutiveAuthFailures ?? 0,
      lastAuthAttempt: result.authAttempted === true
        ? new Date().toISOString()
        : oldState.lastAuthAttempt ?? null,
    };
  }
  return next;
}

function blankLastNight(): LastNight {
  return {
    sleep_duration_h: null,
    sleep_efficiency: null,
    oura_sleep_score: null,
    oura_readiness_score: null,
    eightsleep_score: null,
    bed_temp_c: null,
  };
}

async function guardedJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const file = Bun.file(path);
    if (!(await file.exists())) {
      return null;
    }
    const parsed = await file.json();
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nestedRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = obj[key];
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/** Read a source's metrics for the most recent day (within `lookback`) that has a non-null sleep signal. */
async function mostRecentSleepMetrics(
  ctx: Ctx,
  source: SourceName,
  day: string,
  sleepKey: string,
  lookback: number,
): Promise<Record<string, unknown> | null> {
  // The local day is already known. UTC is used only to step calendar dates.
  const baseMs = Date.parse(`${day}T00:00:00Z`);
  for (let i = 0; i <= lookback; i++) {
    const probe = Number.isFinite(baseMs)
      ? new Date(baseMs - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
      : day;
    const file = await guardedJson(join(ctx.dataDir, source, `${probe}.json`));
    const metrics = file === null ? null : nestedRecord(file, "metrics");
    if (metrics !== null && numberOrNull(metrics[sleepKey]) !== null) {
      return metrics;
    }
  }
  return null;
}

async function buildLastNight(ctx: Ctx, day: string): Promise<LastNight> {
  const lastNight = blankLastNight();
  // Today's sleep often hasn't synced from the device yet; fall back to the most
  // recent night that actually has a sleep score (up to 3 days back).
  const ouraMetrics = await mostRecentSleepMetrics(ctx, "oura", day, "oura_sleep_score", 3);
  const eightMetrics = await mostRecentSleepMetrics(ctx, "eightsleep", day, "eightsleep_score", 3);

  if (ouraMetrics !== null) {
    lastNight.sleep_duration_h = numberOrNull(ouraMetrics.sleep_duration_h);
    lastNight.sleep_efficiency = numberOrNull(ouraMetrics.sleep_efficiency);
    lastNight.oura_sleep_score = numberOrNull(ouraMetrics.oura_sleep_score);
    lastNight.oura_readiness_score = numberOrNull(ouraMetrics.oura_readiness_score);
  }

  if (eightMetrics !== null) {
    lastNight.eightsleep_score = numberOrNull(eightMetrics.eightsleep_score);
    lastNight.bed_temp_c = numberOrNull(eightMetrics.bed_temp_c);
  }

  return lastNight;
}

/**
 * The per-source block of current.json. A source whose pull failed this run still carries its last good read from the
 * merged sync state, so the snapshot can show the time of the last successful pull after a failure.
 */
export function resultRecord(
  results: SourceResult[],
  priorSources: Record<string, unknown> | null,
  merged: SyncState = {},
): Record<SourceName, SourceResult> {
  const bySource = Object.fromEntries(
    SOURCE_NAMES.map((source) => [source, emptyResult(source, "unconfigured", null)]),
  ) as Record<SourceName, SourceResult>;
  // Single-source pulls must not clobber the other sources' last real status
  // Seed from the prior snapshot before overlaying.
  if (priorSources !== null) {
    for (const source of SOURCE_NAMES) {
      const prior = priorSources[source];
      if (typeof prior === "object" && prior !== null && !Array.isArray(prior)) {
        bySource[source] = prior as SourceResult;
      }
    }
  }
  for (const result of results) {
    bySource[result.source] = { ...result, lastSuccess: result.lastSuccess ?? merged[result.source]?.lastSuccess ?? null };
  }
  return bySource;
}

async function writeCurrent(ctx: Ctx, results: SourceResult[], merged: SyncState): Promise<CurrentJson> {
  const day = dayKey(ctx.now.getTime());
  const prior = await guardedJson(CURRENT_PATH);
  const current: CurrentJson = {
    generated_at: isoNow(ctx.now),
    day,
    last_night: await buildLastNight(ctx, day),
    sources: resultRecord(results, prior === null ? null : nestedRecord(prior, "sources"), merged),
  };
  await writeJson(CURRENT_PATH, current);
  return current;
}

/**
 * A day reaching this threshold of medium plus high activity resets workout freshness (State.ts W)
 * even without a manual entry. Any workout Oura recorded that day also resets the counter regardless
 * of duration, whether detected and confirmed, logged in the app, or imported from Apple Health.
 */
export const ACTIVE_MINUTES_FOR_WORKOUT = 60;
const OURA_DAY_DIR = lifeosPath("USER", "HEALTH", "DATA", "oura");

/** Medium plus high activity minutes from one Oura day file, or null when the day has no activity record. */
export function ouraActiveMinutes(dayFile: unknown): number | null {
  const metrics = (dayFile as { metrics?: { raw?: { daily_activity?: Array<Record<string, unknown>> } } })?.metrics;
  const a = metrics?.raw?.daily_activity?.[0];
  if (!a) return null;
  const sec = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return Math.floor((sec(a.high_activity_time) + sec(a.medium_activity_time)) / 60);
}

/** The workouts Oura recorded in one day file, as "<activity> <n> min" labels; empty when it recorded none. */
export function ouraWorkouts(dayFile: unknown): string[] {
  const items = (dayFile as { metrics?: { raw?: { workout?: unknown } } })?.metrics?.raw?.workout;
  if (!Array.isArray(items)) return [];
  const labels: string[] = [];
  for (const w of items as Array<Record<string, unknown>>) {
    const start = typeof w?.start_datetime === "string" ? Date.parse(w.start_datetime) : Number.NaN;
    const end = typeof w?.end_datetime === "string" ? Date.parse(w.end_datetime) : Number.NaN;
    const activity = typeof w?.activity === "string" && w.activity !== "" ? w.activity : "workout";
    labels.push(Number.isFinite(start) && Number.isFinite(end) && end > start ? `${activity} ${Math.round((end - start) / 60_000)} min` : activity);
  }
  return labels;
}

export type WorkoutDay = { day: string; minutes: number | null; workouts?: string[] };

/** The log note for a day that earned a W reset: its recorded workouts when there are any, else its active minutes. */
function workoutNote(d: WorkoutDay): string {
  return d.workouts && d.workouts.length > 0 ? `oura ${d.day}: ${d.workouts.join(", ")}` : `oura ${d.day}: ${d.minutes} active minutes`;
}

/** Pure: the days that earn a W reset and have not had one from Oura yet (an `oura <day>` note marks a done day). */
export function workoutResetsDue(days: WorkoutDay[], log: Array<{ dim: string; source: string; note?: string }>): Array<WorkoutDay & { note: string }> {
  const done = new Set(log.filter((e) => e.dim === "W" && e.source === "oura").map((e) => (e.note ?? "").split(":")[0]));
  return days
    .filter((d) => ((d.workouts?.length ?? 0) > 0 || (d.minutes !== null && d.minutes >= ACTIVE_MINUTES_FOR_WORKOUT)) && !done.has(`oura ${d.day}`))
    .map((d) => ({ ...d, note: workoutNote(d) }));
}

/** Reads yesterday's and today's Oura day files and writes one W reset per qualifying day through State.ts. */
async function resetWorkoutFromOura(now: Date): Promise<Array<WorkoutDay & { note: string }>> {
  const { logEntry, readLog } = await import("./State");
  const dayKeys = [dayKey(now.getTime() - 86_400_000), dayKey(now.getTime())];
  const days = await Promise.all(dayKeys.map(async (day) => {
    const f = Bun.file(join(OURA_DAY_DIR, `${day}.json`));
    if (!(await f.exists())) return { day, minutes: null, workouts: [] };
    const json = await f.json();
    return { day, minutes: ouraActiveMinutes(json), workouts: ouraWorkouts(json) };
  }));
  const due = workoutResetsDue(days, readLog());
  for (const d of due) logEntry({ dim: "W", value: null, note: d.note }, "oura");
  return due;
}

async function runPull(args: string[]): Promise<number> {
  const ctx = await buildCtx();
  const sources = selectedSources(args);
  const explicit = args.includes("--source");
  const state = await loadState(ctx);
  const run = async (): Promise<SourceResult[]> => {
    const settled = await Promise.allSettled(sources.map((source) => isolatedPull(source, ctx)));
    return settled.map((item, index) => {
      if (item.status === "fulfilled") {
        return item.value;
      }
      return {
        source: sources[index],
        status: "failed",
        records: 0,
        lastError: errorMessage(item.reason),
        lastSuccess: null,
        ms: 0,
      };
    });
  };
  const results = await withTimeout(run(), RUN_TIMEOUT_MS, "health sync run");
  const nextState = mergeState(state, results);

  await writeCurrent(ctx, results, nextState);
  await saveState(ctx, nextState);
  await appendJsonl(HEALTHSYNC_LOG_PATH, {
    at: isoNow(ctx.now),
    command: "pull",
    sources,
    results,
  });
  if (results.some((r) => r.source === "oura" && r.status === "ok")) {
    try {
      for (const r of await resetWorkoutFromOura(ctx.now)) log(`workout freshness reset from Oura: ${r.note.slice(5)}`);
    } catch (error) {
      log(`workout reset from Oura skipped: ${errorMessage(error)}`); // the pull itself already succeeded
    }
  }

  // public PR #2108, @pai-scaffolde: Group unconfigured providers into one skip line
  const skipped: string[] = [];
  for (const result of results) {
    if (isSkipped(result)) {
      if (explicit) log(`${result.source}: ${result.status}; ${setupReason(result)}`);
      else skipped.push(result.source);
    } else {
      log(`${result.source}: ${result.status}; records=${result.records}; ms=${result.ms}; error=${result.lastError ?? "none"}`);
    }
  }

  if (skipped.length > 0) {
    log(`skipped (not configured): ${skipped.join(", ")}`);
  }

  return pullExitCode(results, explicit);
}

/**
 * Exit code for a pull. A selected source that failed (including a timeout) or came back
 * stale is a failure the scheduler must see. A skip fails only an explicitly selected pull.
 */
export function pullExitCode(results: readonly Pick<SourceResult, "status">[], explicit = false): number {
  return results.some((r) => r.status === "failed" || r.status === "stale" || (explicit && isSkipped(r))) ? 1 : 0;
}

function isSkipped(result: Pick<SourceResult, "status">): boolean {
  return result.status === "unconfigured" || result.status === "awaiting-first-export";
}

function setupReason(result: SourceResult): string {
  return result.lastError ?? result.note ?? `run: bun LIFEOS/TOOLS/HealthSync.ts pull --source ${result.source}`;
}

function isFresh(result: SourceResult, nowMs: number): boolean {
  if (result.status !== "ok" || result.lastSuccess === null) {
    return false;
  }
  const lastSuccessMs = Date.parse(result.lastSuccess);
  return Number.isFinite(lastSuccessMs) && nowMs - lastSuccessMs < FRESH_MS;
}

async function runStatus(args: string[]): Promise<number> {
  const sources = selectedSources(args);
  const explicit = args.includes("--source");
  const ctx = await buildCtx();
  const current = await guardedJson(CURRENT_PATH);
  if (current === null) {
    log("current.json missing");
    return 1;
  }

  const rawSources = nestedRecord(current, "sources");
  if (rawSources === null) {
    log("current.json has no sources object");
    return 1;
  }

  let allFresh = true;
  for (const source of sources) {
    const rawResult = rawSources[source];
    if (typeof rawResult !== "object" || rawResult === null || Array.isArray(rawResult)) {
      log(`${source}: missing`);
      allFresh = false;
      continue;
    }

    const result = rawResult as SourceResult;
    if (isSkipped(result)) {
      log(`${source}: ${result.status}; fresh=n/a; ${setupReason(result)}`);
      if (explicit) allFresh = false;
      continue;
    }
    const fresh = isFresh(result, ctx.now.getTime());
    log(`${source}: ${result.status}; fresh=${fresh ? "yes" : "no"}${result.lastError ? `; ${result.lastError}` : ""}`);
    allFresh = allFresh && fresh;
  }

  return allFresh ? 0 : 1;
}

async function runCurrent(): Promise<number> {
  const current = await guardedJson(CURRENT_PATH);
  if (current === null) {
    log("current.json missing");
    return 1;
  }
  console.log(JSON.stringify(current, null, 2));
  return 0;
}

function requiredEnv(ctx: Ctx, name: string): string {
  const value = ctx.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`missing required env var: ${name}`);
  }
  return value;
}

async function openBrowser(url: string): Promise<void> {
  const proc = Bun.spawn(["open", url], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
}

async function parseJsonResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    throw new Error(`OAuth server returned invalid JSON with status ${response.status}`);
  }
  throw new Error(`OAuth server returned non-object JSON with status ${response.status}`);
}

function tokenString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value === "") {
    throw new Error(`OAuth response missing ${key}`);
  }
  return value;
}

function tokenNumber(obj: Record<string, unknown>, key: string): number | null {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function exchangeOuraCode(ctx: Ctx, code: string): Promise<OuraTokens> {
  const clientId = requiredEnv(ctx, "OURA_CLIENT_ID");
  const clientSecret = requiredEnv(ctx, "OURA_CLIENT_SECRET");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: AUTH_REDIRECT_URI,
    client_id: clientId,
    client_secret: clientSecret,
  });
  const response = await timedFetch(
    "https://api.ouraring.com/oauth/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
    FETCH_TIMEOUT_MS,
  );

  if (!response.ok) {
    throw new Error(`Oura OAuth exchange failed with HTTP ${response.status}`);
  }

  const json = await parseJsonResponse(response);
  const expiresIn = tokenNumber(json, "expires_in") ?? 86_400;
  return {
    access_token: tokenString(json, "access_token"),
    refresh_token: tokenString(json, "refresh_token"),
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
  };
}

/** A fresh, unguessable, single-use OAuth `state` value. */
export function newOAuthState(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Constant-time check that a callback echoed the state we issued. The caller spends the
 * state on first success (see waitForOuraCode), so a replay is refused too.
 */
export function oauthStateMatches(expected: string, received: string | null): boolean {
  if (expected === "" || received === null || received === "") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function waitForOuraCode(expectedState: string): Promise<string> {
  let stateSpent = false;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let resolveCode: (code: string) => void;
  let rejectCode: (error: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: AUTH_PORT,
    fetch(req: Request): Response {
      const url = new URL(req.url);
      if (url.pathname !== "/callback") {
        return new Response("Not found", { status: 404 });
      }

      // Bind the callback to the authorization request this process started. A callback
      // that does not echo our state (a forged hit from a web page, a replay) is refused
      // and ignored; the listener keeps waiting, so it cannot cancel the real consent.
      if (stateSpent || !oauthStateMatches(expectedState, url.searchParams.get("state"))) {
        return new Response("Invalid state.", { status: 400, headers: { "Content-Type": "text/plain" } });
      }
      stateSpent = true;

      const error = url.searchParams.get("error");
      if (error !== null) {
        rejectCode(new Error(`Oura OAuth failed: ${error}`));
        return new Response("Authentication failed. Return to the terminal.", {
          status: 400,
          headers: { "Content-Type": "text/plain" },
        });
      }

      const code = url.searchParams.get("code");
      if (code === null || code === "") {
        rejectCode(new Error("Oura OAuth callback did not include a code"));
        return new Response("Missing code. Return to the terminal.", {
          status: 400,
          headers: { "Content-Type": "text/plain" },
        });
      }

      // Resolve after the response flushes: the finally block's force-stop
      // otherwise cuts the connection and the browser shows a blank page.
      setTimeout(() => resolveCode(code), 500);
      return new Response("HealthSync Oura auth complete. Return to the terminal.", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    },
  });

  try {
    // 5 min: a cold Oura web login (email → password/magic-link → consent) can
    // run well past 2 min, especially when the operator must sign in first.
    return await withTimeout(codePromise, 300_000, "Oura OAuth");
  } finally {
    server.stop(true);
  }
}

async function runAuth(args: string[]): Promise<number> {
  const source = args[0];
  if (source !== "oura") {
    throw new Error("only `auth oura` is implemented");
  }

  const ctx = await buildCtx();
  const clientId = requiredEnv(ctx, "OURA_CLIENT_ID");
  const authUrl = new URL("https://cloud.ouraring.com/oauth/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", AUTH_REDIRECT_URI);
  const state = newOAuthState();
  authUrl.searchParams.set("state", state);
  // Valid v2 scopes only — "sleep" is not a scope; daily covers daily_* endpoints,
  // session covers sleep sessions, spo2 covers daily_spo2.
  authUrl.searchParams.set("scope", "email personal daily heartrate workout tag session spo2 heart_health");

  if (process.platform === "linux") {
    // public issue #2539, @jdrolls: a headless Linux host has no `open`; print the URL. The callback listens on
    // localhost:8474, so forward it first: ssh -L 8474:localhost:8474 <host>.
    log(`open this URL in a browser: ${authUrl.toString()}`);
  } else {
    log("opening Oura authorization page; credential values will not be printed");
    await openBrowser(authUrl.toString());
  }
  const code = await waitForOuraCode(state);
  const oura = await exchangeOuraCode(ctx, code);
  await saveTokens(ctx, { oura });
  log("Oura tokens saved");
  return 0;
}

async function main(): Promise<number> {
  const [rawCommand, ...args] = Bun.argv.slice(2);
  const command = rawCommand as CliCommand | undefined;

  if (command === "pull") {
    return runPull(args);
  }
  if (command === "status") {
    return runStatus(args);
  }
  if (command === "current") {
    return runCurrent();
  }
  if (command === "auth") {
    return runAuth(args);
  }
  if (command === "backfill") {
    return runBackfill(args);
  }

  console.log(usage());
  return command === undefined ? 0 : 1;
}

if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`${PREFIX} ${errorMessage(error)}`);
      process.exitCode = 1;
    });
}
