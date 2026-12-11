/**
 * Oura source module — OFFICIAL API v2 (OAuth2; PATs were removed by Oura Dec 2025).
 * Provenance: https://cloud.ouraring.com/v2/docs + /docs/authentication, verified 2026-06-11.
 */
import { join } from "node:path";
import type { Ctx, DayFile, OuraTokens, SourceResult } from "./types";
import {
  dayKey,
  dayKeyLA,
  isoNowLA,
  loadTokens,
  readJsonSafe,
  saveTokens,
  timedFetch,
  timedReadRetry,
  writeDayFile,
} from "./store";

const BASE = "https://api.ouraring.com/v2/usercollection";
const TOKEN_URL = "https://api.ouraring.com/oauth/token";
const FETCH_TIMEOUT_MS = 15_000;
/** Each of a data page's two tries (timedReadRetry): two still fit the 25 s each source gets. */
const READ_ATTEMPT_MS = 10_000;
const WINDOW_DAYS = 7;
const REFRESH_SKEW_S = 120;

const ENDPOINTS = [
  "daily_sleep",
  "daily_readiness",
  "daily_activity",
  "sleep",
  "daily_stress",
  "daily_spo2",
  "workout",
] as const;

type Endpoint = (typeof ENDPOINTS)[number];
type OuraItem = Record<string, unknown>;

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Pure: bucket endpoint items by their LA day key. Items without a resolvable day are dropped, never thrown. */
export function groupOuraByDay(items: OuraItem[]): Record<string, OuraItem[]> {
  const byDay: Record<string, OuraItem[]> = {};
  for (const item of items) {
    let day = str(item.day);
    if (day === null) {
      const ts = str(item.timestamp) ?? str(item.bedtime_end);
      const parsed = ts === null ? Number.NaN : Date.parse(ts);
      day = Number.isFinite(parsed) ? dayKeyLA(parsed) : null;
    }
    if (day === null || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      continue;
    }
    (byDay[day] ??= []).push(item);
  }
  return byDay;
}

/** Pure: flatten one day's endpoint buckets into the day-file metrics shape. */
export function summarizeOuraDay(
  byEndpoint: Partial<Record<Endpoint, OuraItem[]>>,
  unavailable: readonly Endpoint[] = [],
): Record<string, unknown> {
  const dailySleep = byEndpoint.daily_sleep?.[0];
  const readiness = byEndpoint.daily_readiness?.[0];
  const activity = byEndpoint.daily_activity?.[0];
  const spo2 = byEndpoint.daily_spo2?.[0];
  const sessions = byEndpoint.sleep ?? [];

  let durationS: number | null = null;
  let efficiency: number | null = null;
  let avgHr: number | null = null;
  let avgHrv: number | null = null;
  for (const s of sessions) {
    const d = num(s.total_sleep_duration);
    if (d !== null && (durationS === null || d > durationS)) {
      durationS = d;
      efficiency = num(s.efficiency);
      avgHr = num(s.average_heart_rate);
      avgHrv = num(s.average_hrv);
    }
  }

  const spo2Pct =
    spo2 !== undefined &&
    typeof spo2.spo2_percentage === "object" &&
    spo2.spo2_percentage !== null
      ? num((spo2.spo2_percentage as OuraItem).average)
      : null;

  const metricsByEndpoint: Partial<Record<Endpoint, Record<string, unknown>>> = {
    daily_sleep: { oura_sleep_score: num(dailySleep?.score) },
    daily_readiness: { oura_readiness_score: num(readiness?.score) },
    daily_activity: { oura_activity_score: num(activity?.score), steps: num(activity?.steps) },
    sleep: {
      sleep_duration_h: durationS === null ? null : Math.round((durationS / 3600) * 100) / 100,
      sleep_efficiency: efficiency,
      avg_sleep_hr: avgHr,
      avg_sleep_hrv: avgHrv,
    },
    daily_spo2: { spo2_avg: spo2Pct },
  };
  const metrics: Record<string, unknown> = { raw: byEndpoint };
  for (const endpoint of ENDPOINTS) {
    if (!unavailable.includes(endpoint)) Object.assign(metrics, metricsByEndpoint[endpoint]);
  }
  return metrics;
}

function unconfigured(message: string, startedAt: number): SourceResult {
  return {
    source: "oura",
    status: "unconfigured",
    records: 0,
    lastError: message,
    lastSuccess: null,
    ms: Date.now() - startedAt,
  };
}

type RefreshOutcome =
  | { ok: true; oura: OuraTokens }
  | { ok: false; status: "failed" | "unconfigured"; error: string };

async function refreshTokens(ctx: Ctx, oura: OuraTokens): Promise<RefreshOutcome> {
  const failed = (reason: string): RefreshOutcome => ({ ok: false, status: "failed", error: `Oura token refresh failed: ${reason}` });

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: oura.refresh_token,
    client_id: ctx.env.OURA_CLIENT_ID,
    client_secret: ctx.env.OURA_CLIENT_SECRET,
  });

  try {
    const response = await timedFetch(
      TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      },
      FETCH_TIMEOUT_MS,
    );
    if (!response.ok) {
      const oauthError = response.status === 400 ? (await response.json().catch(() => null))?.error : null;
      if (response.status === 401 || response.status === 403 ||
          oauthError === "invalid_grant" || oauthError === "invalid_client" || oauthError === "unauthorized_client") {
        return {
          ok: false, status: "unconfigured",
          error: "Oura token refresh failed — re-run: bun LIFEOS/TOOLS/HealthSync.ts auth oura",
        };
      }
      return failed(`HTTP ${response.status}`);
    }
    const json = (await response.json()) as OuraItem;
    const accessToken = str(json.access_token);
    const refreshToken = str(json.refresh_token) ?? oura.refresh_token;
    const expiresIn = num(json.expires_in) ?? 86_400;
    if (accessToken === null) {
      return failed("response missing an access token");
    }
    const updated = {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: Math.floor(Date.now() / 1000) + expiresIn,
    };
    await saveTokens(ctx, { oura: updated });
    return { ok: true, oura: updated };
  } catch {
    return failed("could not complete the token refresh request or save its result");
  }
}

async function fetchEndpoint(
  endpoint: Endpoint,
  token: string,
  startDate: string,
  endDate: string,
): Promise<{ items: OuraItem[]; status: number }> {
  const url = `${BASE}/${endpoint}?start_date=${startDate}&end_date=${endDate}`;
  try {
    const response = await timedFetch(
      url,
      { headers: { Authorization: `Bearer ${token}` } },
      FETCH_TIMEOUT_MS,
    );
    if (!response.ok) return { items: [], status: response.status };
    const json = (await response.json()) as OuraItem;
    if (Array.isArray(json?.data) && json.data.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
      return { items: json.data as OuraItem[], status: response.status };
    }
  } catch {
    // Transport and decoding failures leave this endpoint unavailable for the run.
  }
  return { items: [], status: 0 };
}

export async function pull(ctx: Ctx): Promise<SourceResult> {
  const startedAt = Date.now();
  if (
    str(ctx.env.OURA_CLIENT_ID) === null ||
    str(ctx.env.OURA_CLIENT_SECRET) === null
  ) {
    return unconfigured("OURA_CLIENT_ID / OURA_CLIENT_SECRET not set in ~/.claude/.env", startedAt);
  }

  let { oura } = await loadTokens(ctx);
  if (oura === undefined) {
    return unconfigured("no Oura tokens — run: bun LIFEOS/TOOLS/HealthSync.ts auth oura", startedAt);
  }

  const refreshFailure = (result: Extract<RefreshOutcome, { ok: false }>): SourceResult => ({
    ...unconfigured(result.error, startedAt), status: result.status,
  });
  if (oura.expires_at <= Math.floor(Date.now() / 1000) + REFRESH_SKEW_S) {
    const refreshed = await refreshTokens(ctx, oura);
    if (!refreshed.ok) return refreshFailure(refreshed);
    oura = refreshed.oura;
  }

  // The window runs through tomorrow in UTC, which is today or later in every zone, so the newest
  // score is always asked for wherever the principal is; Oura's own `day` tag files each record.
  // Ending on "today" in one zone missed the morning's score when the principal was in a different zone.
  const endDate = dayKey(ctx.now.getTime() + 24 * 60 * 60 * 1000, "UTC");
  const startDate = dayKey(ctx.now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000, "UTC");

  let token = oura.access_token;
  let results = await Promise.all(
    ENDPOINTS.map((endpoint) => fetchEndpoint(endpoint, token, startDate, endDate)),
  );

  if (results.some((r) => r.status === 401)) {
    const refreshed = await refreshTokens(ctx, oura);
    if (!refreshed.ok) return refreshFailure(refreshed);
    token = refreshed.oura.access_token;
    results = await Promise.all(
      ENDPOINTS.map((endpoint) => fetchEndpoint(endpoint, token, startDate, endDate)),
    );
  }

  // Auth/scope failures on ANY endpoint fail the whole source before any write
  // (Cato finding: a missing scope returning 403 on one endpoint must surface
  // as misconfiguration, not silently pass as ok with partial data).
  const authFailures = ENDPOINTS.filter(
    (_endpoint, i) => results[i].status === 401 || results[i].status === 403,
  );
  if (authFailures.length > 0) {
    return {
      source: "oura",
      status: "failed",
      records: 0,
      lastError: `Oura auth/scope rejection (401/403) on: ${authFailures.join(", ")} — check app scopes, re-run auth oura`,
      lastSuccess: null,
      ms: Date.now() - startedAt,
    };
  }

  const transientFailures = ENDPOINTS.filter(
    (_endpoint, i) => results[i].status !== 200,
  );
  const partial = transientFailures.length > 0;
  if (results.every((r) => r.items.length === 0) && transientFailures.length > 0) {
    return {
      source: "oura",
      status: "failed",
      records: 0,
      lastError: `Oura API requests failed on: ${transientFailures.join(", ")}`,
      lastSuccess: null,
      ms: Date.now() - startedAt,
    };
  }

  const dayBuckets: Record<string, Partial<Record<Endpoint, OuraItem[]>>> = {};
  let records = 0;
  ENDPOINTS.forEach((endpoint, index) => {
    const grouped = groupOuraByDay(results[index].items);
    for (const [day, items] of Object.entries(grouped)) {
      (dayBuckets[day] ??= {})[endpoint] = items;
      records += items.length;
    }
  });

  for (const [day, byEndpoint] of Object.entries(dayBuckets)) {
    const previous = partial
      ? (await readJsonSafe<DayFile | null>(join(ctx.dataDir, "oura", `${day}.json`), null))?.metrics
      : undefined;
    const metrics = summarizeOuraDay(byEndpoint, previous ? transientFailures : []);
    const raw = previous?.raw as Partial<Record<Endpoint, OuraItem[]>> | undefined;
    for (const endpoint of transientFailures) {
      if (Array.isArray(raw?.[endpoint])) byEndpoint[endpoint] = raw[endpoint];
    }
    await writeDayFile(ctx, "oura", day, { ...previous, ...metrics });
  }

  return {
    source: "oura",
    status: partial ? "stale" : "ok",
    records,
    lastError: partial ? `Oura partial pull; unavailable endpoints: ${transientFailures.join(", ")}` : null,
    lastSuccess: partial ? null : isoNowLA(ctx.now),
    ms: Date.now() - startedAt,
  };
}

// ── Backfill ──
//
// The hourly pull keeps a 7-day window; Oura's cloud keeps the whole ring
// history, often years of it. `backfill` walks every endpoint from
// `since` to today following `next_token` (1000 items a page) and writes one
// DayFile per day, so the Pulse Year / Lifetime tabs read real years. Days that
// already have a file are left alone unless `overwrite` — the same API wrote them.

async function fetchAllPages(
  endpoint: Endpoint,
  token: string,
  startDate: string,
  endDate: string,
): Promise<{ items: OuraItem[]; status: number; pages: number }> {
  const items: OuraItem[] = [];
  let next: string | null = null;
  let pages = 0;
  do {
    const url =
      `${BASE}/${endpoint}?start_date=${startDate}&end_date=${endDate}` +
      (next ? `&next_token=${encodeURIComponent(next)}` : "");
    const response = await timedReadRetry(url, { headers: { Authorization: `Bearer ${token}` } }, READ_ATTEMPT_MS);
    if (!response.ok) return { items, status: response.status, pages };
    const json = (await response.json()) as OuraItem;
    if (Array.isArray(json.data)) items.push(...(json.data as OuraItem[]));
    next = str(json.next_token);
    pages += 1;
  } while (next !== null && pages < 200);
  return { items, status: 200, pages };
}

export type BackfillResult = {
  ok: boolean;
  error: string | null;
  since: string;
  until: string;
  records: number;
  pages: number;
  daysSeen: number;
  written: number;
  skipped: number;
  firstDay: string | null;
  lastDay: string | null;
};

export async function backfill(
  ctx: Ctx,
  since: string,
  opts: { overwrite?: boolean; dryRun?: boolean } = {},
): Promise<BackfillResult> {
  const base: BackfillResult = {
    ok: false, error: null, since, until: dayKeyLA(ctx.now.getTime()),
    records: 0, pages: 0, daysSeen: 0, written: 0, skipped: 0, firstDay: null, lastDay: null,
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return { ...base, error: `--since must be YYYY-MM-DD, got "${since}"` };
  if (str(ctx.env.OURA_CLIENT_ID) === null || str(ctx.env.OURA_CLIENT_SECRET) === null) {
    return { ...base, error: "OURA_CLIENT_ID / OURA_CLIENT_SECRET not set in ~/.claude/.env" };
  }
  let { oura } = await loadTokens(ctx);
  if (oura === undefined) return { ...base, error: "no Oura tokens — run: bun LIFEOS/TOOLS/HealthSync.ts auth oura" };
  if (oura.expires_at <= Math.floor(Date.now() / 1000) + REFRESH_SKEW_S) {
    const refreshed = await refreshTokens(ctx, oura);
    if (!refreshed.ok) return { ...base, error: refreshed.error };
    oura = refreshed.oura;
  }
  const token = oura.access_token;

  // Endpoints run one at a time: the whole history is ~20 requests, and
  // sequential keeps us far inside Oura's rate limit with no retry logic needed.
  const dayBuckets: Record<string, Partial<Record<Endpoint, OuraItem[]>>> = {};
  let records = 0;
  let pages = 0;
  for (const endpoint of ENDPOINTS) {
    const r = await fetchAllPages(endpoint, token, since, base.until);
    pages += r.pages;
    if (r.status === 401 || r.status === 403) return { ...base, error: `Oura auth/scope rejection (${r.status}) on ${endpoint}` };
    if (r.status !== 200) return { ...base, error: `Oura HTTP ${r.status} on ${endpoint} after ${r.pages} pages` };
    for (const [day, items] of Object.entries(groupOuraByDay(r.items))) {
      (dayBuckets[day] ??= {})[endpoint] = items;
      records += items.length;
    }
  }

  const days = Object.keys(dayBuckets).sort();
  let written = 0;
  let skipped = 0;
  const { existsSync } = await import("node:fs");
  for (const day of days) {
    const path = join(ctx.dataDir, "oura", `${day}.json`);
    if (existsSync(path) && !opts.overwrite) { skipped += 1; continue; }
    if (!opts.dryRun) await writeDayFile(ctx, "oura", day, summarizeOuraDay(dayBuckets[day]));
    written += 1;
  }
  return {
    ...base, ok: true, records, pages, daysSeen: days.length, written, skipped,
    firstDay: days[0] ?? null, lastDay: days[days.length - 1] ?? null,
  };
}
