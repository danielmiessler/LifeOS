#!/usr/bin/env bun
/**
 * YouTubeQuota — our own record of every YouTube Data API call, so "what used up today's quota?" is answered from the
 * ledger instead of the Google Cloud console.
 *
 * Every caller routes its YouTube fetch through `ledgeredFetch(caller, credential)`: the request goes out unchanged, and
 * one JSONL line per Data API call lands in MEMORY/STATE/youtube-quota.jsonl with the time, the caller, the credential
 * kind, the method (resource.verb), its unit cost, its bucket and the HTTP status. No URL, key, token or body is ever
 * written. A URL that is not a YouTube Data API v3 call passes through unrecorded, so a generic fetch helper can use it
 * for every request. Recording never changes the call: the response (or the thrown network error) is handed back as is,
 * and a ledger write that fails on disk is a stderr note.
 *
 * Quota model (developers.google.com/youtube/v3/determine_quota_cost, read 2026-12-11): videos.insert and search.list
 * each have their own bucket of 100 calls a day (1 per call); every other method draws on the 10,000 units a day the
 * Google Cloud project shares. All buckets reset at midnight Pacific.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/lib/YouTubeQuota.ts report [--day YYYY-MM-DD] [--json]
 *     Totals for one Pacific day (today by default): per bucket, per caller and per method.
 *
 * Env: YOUTUBE_QUOTA_LEDGER overrides the ledger path (a test run writes to a temp file unless it sets one).
 * Exit: 0 ok · 2 bad input.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { invariant, InvariantViolation } from "../Invariant";
import { lifeosPath } from "../Paths";

export type Credential = "oauth" | "apikey";
export type Bucket = "units" | "insert" | "search";

/** Units per call, from the quota cost page read 2026-12-11. videos.insert and search.list are 1 call in their own buckets. */
export const COSTS: Readonly<Record<string, number>> = Object.freeze({
  "activities.list": 1,
  "captions.list": 50, "captions.insert": 400, "captions.update": 450, "captions.delete": 50, "captions.download": 200,
  "channelBanners.insert": 50,
  "channels.list": 1, "channels.update": 50,
  "channelSections.list": 1, "channelSections.insert": 50, "channelSections.update": 50, "channelSections.delete": 50,
  "comments.list": 1, "comments.insert": 50, "comments.update": 50, "comments.setModerationStatus": 50, "comments.delete": 50,
  "commentThreads.list": 1, "commentThreads.insert": 50, "commentThreads.update": 50,
  "guideCategories.list": 1, "i18nLanguages.list": 1, "i18nRegions.list": 1,
  "members.list": 1, "membershipsLevels.list": 1,
  "playlistItems.list": 1, "playlistItems.insert": 50, "playlistItems.update": 50, "playlistItems.delete": 50,
  "playlists.list": 1, "playlists.insert": 50, "playlists.update": 50, "playlists.delete": 50,
  "search.list": 1,
  "subscriptions.list": 1, "subscriptions.insert": 50, "subscriptions.delete": 50,
  "superChatEvents.list": 1,
  "thumbnails.set": 50,
  "videoAbuseReportReasons.list": 1, "videoCategories.list": 1,
  "videos.list": 1, "videos.insert": 1, "videos.update": 50, "videos.rate": 50, "videos.getRating": 1, "videos.reportAbuse": 50, "videos.delete": 50,
  "watermarks.set": 50, "watermarks.unset": 50,
});
/** Daily allowance per bucket. */
export const BUCKET_LIMITS: Readonly<Record<Bucket, number>> = Object.freeze({ units: 10_000, insert: 100, search: 100 });
const OWN_BUCKET: Readonly<Record<string, Bucket>> = Object.freeze({ "videos.insert": "insert", "search.list": "search" });
const VERB: Readonly<Record<string, string>> = Object.freeze({ GET: "list", POST: "insert", PUT: "update", DELETE: "delete" });
const BUCKETS: readonly Bucket[] = ["units", "insert", "search"];
const API_HOSTS = new Set(["www.googleapis.com", "youtube.googleapis.com"]);
const API_PATH = /^\/(?:upload\/)?youtube\/v3\/([A-Za-z]+)(?:\/([A-Za-z0-9_-]+))?\/?$/;
const METHOD = /^[A-Za-z]+\.[A-Za-z]+$/;
const CALLER = /^[A-Za-z0-9_.:\/-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The Data API method a request calls ("videos.update"), or null when the URL is not a YouTube Data API v3 call.
 * The HTTP verb names the method (GET list, POST insert, PUT update, DELETE delete), except a named sub-path
 * (thumbnails/set, watermarks/unset, videos/rate, comments/setModerationStatus) and GET captions/{id}, which is download.
 */
export function methodName(httpMethod: string, url: string | URL): string | null {
  let u: URL;
  try { u = new URL(String(url)); } catch { return null; }
  if (!API_HOSTS.has(u.hostname)) return null;
  const m = API_PATH.exec(u.pathname);
  if (!m) return null;
  const [, resource, sub] = m;
  const verb = httpMethod.toUpperCase();
  if (sub) {
    if (`${resource}.${sub}` in COSTS) return `${resource}.${sub}`;
    if (resource === "captions" && verb === "GET") return "captions.download";
    return /^[A-Za-z]+$/.test(sub) ? `${resource}.${sub}` : null;
  }
  return `${resource}.${VERB[verb] ?? verb.toLowerCase()}`;
}

export interface QuotaCost { method: string; units: number | null; bucket: Bucket }
/** The method, its unit cost (null when the cost table does not price it) and its bucket; null for a non-Data-API URL. */
export function costOf(httpMethod: string, url: string | URL): QuotaCost | null {
  const method = methodName(httpMethod, url);
  if (!method || !METHOD.test(method)) return null;
  return { method, units: COSTS[method] ?? null, bucket: OWN_BUCKET[method] ?? "units" };
}

/** One ledger line. status 0 is a request that got no HTTP answer (a dropped connection or a timeout). */
export interface QuotaLine { ts: string; caller: string; credential: Credential; method: string; units: number | null; bucket: Bucket; status: number }

export function quotaLine(caller: string, credential: Credential, cost: QuotaCost, status: number, now: Date = new Date()): QuotaLine {
  return { ts: now.toISOString(), caller, credential, method: cost.method, units: cost.units, bucket: cost.bucket, status };
}

/** The shape every written line holds: a wrong line would persist and mislead every later report. */
export function assertLine(l: QuotaLine): void {
  invariant(!Number.isNaN(Date.parse(l.ts)) && l.ts.endsWith("Z"), `youtube-quota line needs an ISO UTC ts (got ${l.ts})`);
  invariant(CALLER.test(l.caller), `youtube-quota caller must be a plain tool name (got ${JSON.stringify(l.caller)})`);
  invariant(l.credential === "oauth" || l.credential === "apikey", `youtube-quota credential must be oauth or apikey (got ${l.credential})`);
  invariant(METHOD.test(l.method), `youtube-quota method must be resource.verb (got ${JSON.stringify(l.method)})`);
  invariant(l.units === null || (Number.isInteger(l.units) && l.units >= 0), `youtube-quota units must be a whole number or null (got ${l.units})`);
  invariant(BUCKETS.includes(l.bucket), `youtube-quota bucket must be units|insert|search (got ${l.bucket})`);
  invariant(Number.isInteger(l.status) && l.status >= 0 && l.status <= 599, `youtube-quota status must be an HTTP status or 0 (got ${l.status})`);
  invariant(Object.keys(l).length === 7, "youtube-quota line carries exactly ts, caller, credential, method, units, bucket, status");
}

/** The ledger file: YOUTUBE_QUOTA_LEDGER, else a per-process temp file under `bun test`, else MEMORY/STATE/youtube-quota.jsonl. */
export function ledgerPath(): string {
  const override = process.env.YOUTUBE_QUOTA_LEDGER?.trim();
  if (override) return override;
  if (process.env.NODE_ENV === "test") return join(tmpdir(), `youtube-quota-test-${process.pid}.jsonl`);
  return lifeosPath("MEMORY", "STATE", "youtube-quota.jsonl");
}

/** Append one line. Asserts its shape first; disk errors propagate to the caller (recordCall turns them into a note). */
export function appendQuotaLine(line: QuotaLine, path: string = ledgerPath()): void {
  assertLine(line);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(line) + "\n");
}

/**
 * Record one request when it is a Data API call; anything else is ignored. A disk failure is a stderr note and never
 * reaches the API call; an InvariantViolation (a bug in this module or a caller name) still fails loud.
 */
export function recordCall(caller: string, credential: Credential, httpMethod: string, url: string | URL, status: number, path: string = ledgerPath(), now: Date = new Date()): QuotaLine | null {
  const cost = costOf(httpMethod, url);
  if (!cost) return null;
  const line = quotaLine(caller, credential, cost, status, now);
  try {
    appendQuotaLine(line, path);
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    console.error(`YouTubeQuota: could not record ${line.method} for ${caller} (${(e as Error).message})`);
  }
  return line;
}

/**
 * A fetch that records every YouTube Data API call it makes and otherwise behaves exactly like `impl` (the global
 * fetch at call time when none is given, so a test that swaps globalThis.fetch is still honored).
 */
export function ledgeredFetch(caller: string, credential: Credential, impl?: typeof fetch): typeof fetch {
  invariant(CALLER.test(caller), `ledgeredFetch caller must be a plain tool name (got ${JSON.stringify(caller)})`);
  const wrapped = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const f = impl ?? globalThis.fetch;
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    let res: Response;
    try {
      res = await f(input, init);
    } catch (e) {
      recordCall(caller, credential, method, url, 0);
      throw e;
    }
    recordCall(caller, credential, method, url, res.status);
    return res;
  };
  return wrapped as typeof fetch;
}

/** YouTube's quota clock is US Pacific Time, whatever zone this install runs in. */
const PT = new Intl.DateTimeFormat("en-US", { timeZone: "US/Pacific", year: "numeric", month: "2-digit", day: "2-digit" });
/** The Pacific calendar day (YYYY-MM-DD) an instant falls in: the day YouTube's quota counts it against. */
export function pacificDay(d: Date): string {
  const p = Object.fromEntries(PT.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Every well-formed line in the ledger; `unreadable` counts lines that do not parse or do not hold the line shape. */
export function readLedger(path: string = ledgerPath()): { lines: QuotaLine[]; unreadable: number } {
  if (!existsSync(path)) return { lines: [], unreadable: 0 };
  const lines: QuotaLine[] = [];
  let unreadable = 0;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      const l = JSON.parse(raw) as QuotaLine;
      assertLine(l);
      lines.push(l);
    } catch { unreadable++; }
  }
  return { lines, unreadable };
}

export interface BucketTotal { calls: number; units: number; limit: number; failed: number }
export interface DayReport {
  day: string;
  calls: number;
  buckets: Record<Bucket, BucketTotal>;
  byCaller: Array<{ caller: string; credential: string; calls: number; units: number; insert: number; search: number; failed: number }>;
  byMethod: Array<{ method: string; bucket: Bucket; unitCost: number | null; calls: number; units: number; failed: number }>;
  unpriced: number;
  firstRecorded: string | null;
}

/** Totals for one Pacific day. `units` sums the nominal cost of every recorded call, failures included. */
export function dayReport(lines: readonly QuotaLine[], day: string): DayReport {
  invariant(DAY.test(day), `dayReport needs a YYYY-MM-DD day (got ${day})`);
  const todays = lines.filter((l) => pacificDay(new Date(l.ts)) === day);
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, { calls: 0, units: 0, limit: BUCKET_LIMITS[b], failed: 0 }])) as Record<Bucket, BucketTotal>;
  const callers = new Map<string, DayReport["byCaller"][number]>();
  const methods = new Map<string, DayReport["byMethod"][number]>();
  let unpriced = 0;
  for (const l of todays) {
    const failed = l.status === 0 || l.status >= 400 ? 1 : 0;
    const units = l.units ?? 0;
    if (l.units === null) unpriced++;
    const b = buckets[l.bucket];
    b.calls++; b.units += units; b.failed += failed;
    const c = callers.get(l.caller) ?? { caller: l.caller, credential: l.credential, calls: 0, units: 0, insert: 0, search: 0, failed: 0 };
    if (!c.credential.split("+").includes(l.credential)) c.credential += "+" + l.credential;
    c.calls++; c.failed += failed;
    if (l.bucket === "units") c.units += units; else c[l.bucket]++;
    callers.set(l.caller, c);
    const m = methods.get(l.method) ?? { method: l.method, bucket: l.bucket, unitCost: l.units, calls: 0, units: 0, failed: 0 };
    m.calls++; m.units += units; m.failed += failed;
    methods.set(l.method, m);
  }
  const order = <T extends { units: number; calls: number }>(a: T, b: T) => b.units - a.units || b.calls - a.calls;
  return {
    day, calls: todays.length, buckets,
    byCaller: [...callers.values()].sort(order),
    byMethod: [...methods.values()].sort(order),
    unpriced,
    firstRecorded: lines.length ? lines.reduce((min, l) => (l.ts < min ? l.ts : min), lines[0]!.ts) : null,
  };
}

export function formatReport(r: DayReport, path: string, unreadable = 0): string {
  const out: string[] = [`YouTube Data API quota, ${r.day} (Pacific day; resets at midnight PT)`, `ledger: ${path}`];
  if (!r.calls) {
    out.push(r.firstRecorded ? `no calls recorded for this day (the ledger starts ${r.firstRecorded})` : "no calls recorded yet: the ledger is empty");
  } else {
    out.push("", "bucket    used / limit   calls  failed");
    for (const b of BUCKETS) {
      const t = r.buckets[b];
      const used = b === "units" ? t.units : t.calls;
      out.push(`${b.padEnd(8)}  ${String(used).padStart(5)} / ${String(t.limit).padEnd(6)} ${String(t.calls).padStart(5)}  ${String(t.failed).padStart(6)}`);
    }
    out.push("", "by caller                     cred          units  insert  search  calls  failed");
    for (const c of r.byCaller) out.push(`${c.caller.padEnd(29)} ${c.credential.padEnd(12)} ${String(c.units).padStart(6)}  ${String(c.insert).padStart(6)}  ${String(c.search).padStart(6)}  ${String(c.calls).padStart(5)}  ${String(c.failed).padStart(6)}`);
    out.push("", "by method                     bucket  cost   calls   units  failed");
    for (const m of r.byMethod) out.push(`${m.method.padEnd(29)} ${m.bucket.padEnd(6)}  ${String(m.unitCost ?? "?").padStart(4)}  ${String(m.calls).padStart(6)}  ${String(m.units).padStart(6)}  ${String(m.failed).padStart(6)}`);
    out.push("", "units are the nominal cost of every recorded call, failed ones included.");
    if (r.unpriced) out.push(`${r.unpriced} call(s) used a method the cost table does not price (cost ?, counted as 0).`);
  }
  if (unreadable) out.push(`${unreadable} ledger line(s) could not be read and are left out.`);
  return out.join("\n");
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd !== "report") {
    console.error("usage: bun YouTubeQuota.ts report [--day YYYY-MM-DD] [--json]");
    return cmd === undefined || cmd === "--help" || cmd === "-h" ? 0 : 2;
  }
  let day = pacificDay(new Date());
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--json") json = true;
    else if (rest[i] === "--day") {
      const d = rest[++i] ?? "";
      const parsed = new Date(`${d}T12:00:00Z`);
      if (!DAY.test(d) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== d) { console.error(`YouTubeQuota: --day needs a real YYYY-MM-DD date (got ${JSON.stringify(d)})`); return 2; }
      day = d;
    } else { console.error(`YouTubeQuota: unknown argument ${rest[i]}`); return 2; }
  }
  const path = ledgerPath();
  const { lines, unreadable } = readLedger(path);
  const r = dayReport(lines, day);
  console.log(json ? JSON.stringify({ ...r, ledger: path, unreadable }, null, 2) : formatReport(r, path, unreadable));
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
