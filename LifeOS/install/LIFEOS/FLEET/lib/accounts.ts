/**
 * Fleet's account pool: which subscription sign-in a run uses, and what happens
 * when one runs out. Since 2026-12-15 the sign-ins live on the Mac (lib/credentials.ts), read here under the host "mac"
 * and usable from any box. A box's own sign-ins, one per account slug, are the older form and count only while the
 * Mac holds none for that lane:
 *   Claude  ~/.config/fleet/claude-oauth-token (slug "default") and ~/.config/fleet/claude-tokens/<slug>
 *   Codex   ~/.codex/auth.json (slug "default") and ~/.config/fleet/codex/<slug>/auth.json
 * Morph Ultra shares one daily allowance across boxes. The pool keeps usage and reset times, each read by sending a token only to the
 * service that issued it. Accounts are selected in reset order.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { stateFile } from "./roster";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { usageFromHeaders } from "../../TOOLS/lib/AnthropicUsageHeaders";
import { normalizeApi } from "../../TOOLS/CodexUsage";
import { FLEET_PATH } from "./probe";
import { runOn, transportFor } from "./roster";
import type { Machine } from "./types";

export type Lane = "claude" | "codex";
export type PoolLane = Lane | "morph";
export interface Window { pct: number; resetsAt: string | null }
export interface AccountRow {
  host: string; lane: PoolLane; slug: string;
  daily?: Window & { spent: number; limit: number };
  readAt: string | null; fiveHour: Window | null; sevenDay: Window | null;
  exhaustedUntil?: string | null; why?: string | null;
  /** A short hash of the organization the sign-in belongs to: two slugs with the same one are one account. */
  accountId?: string | null; sameAs?: string | null;
}
export interface AccountsState { accounts: AccountRow[] }
export type AccountPick =
  | { ok: true; slug: string; why: string }
  | { ok: false; wakeAt: string | null; why: string };

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** The pool's host for an account held on the Mac (lib/credentials.ts): it serves any box, so it names no machine. */
export const MAC = "mac";
export const MIN_HEADROOM = 15;
export const STALE_MS = 30 * 60_000;
/** Headroom points a login loses in the ranking for each run already spending it, so runs spread across logins. */
export const INFLIGHT_PENALTY = 3;
// A limit with no reset time the box could read still has to end somewhere; Claude's shortest window is 5 hours.
const UNKNOWN_RESET_MS = 5 * 3600_000;
// Pinned, not CURRENT.haiku: on 2026-12-14 a setup-token got HTTP 429 with no usage headers from the 5.5 models on a
// raw Messages call, and 200 with them from this one (uzi pins the same model for the same probe).
export const PROBE_MODEL = "claude-haiku-4-5";

export const accountsFile = (env: NodeJS.ProcessEnv = process.env) => env.FLEET_ACCOUNTS ?? join(dirname(stateFile(env)), "accounts.json");
export const parkedFile = (env: NodeJS.ProcessEnv = process.env) => env.FLEET_PARKED ?? join(dirname(stateFile(env)), "parked.jsonl");

export function loadAccounts(file = accountsFile()): AccountsState {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as AccountsState;
    return Array.isArray(j?.accounts) ? j : { accounts: [] };
  } catch { return { accounts: [] }; }
}

function withLock<T>(file: string, action: () => T): T {
  mkdirSync(dirname(file), { recursive: true });
  const deadline = Date.now() + 5000;
  let lock = tryKernelLock(file + ".lock");
  while (lock.status === "busy" && Date.now() < deadline) { Bun.sleepSync(25); lock = tryKernelLock(file + ".lock"); }
  if (lock.status !== "held") throw new Error(`Fleet lock ${lock.status}: ${file}`);
  try { return action(); } finally { lock.release(); }
}

export function updateAccounts(change: (s: AccountsState) => void, file = accountsFile()): AccountsState {
  return withLock(file, () => {
    const s = loadAccounts(file);
    change(s);
    const body = JSON.stringify(s, null, 2) + "\n";
    if (/sk-ant-|eyJ[A-Za-z0-9_-]{20,}/.test(body)) throw new Error("refusing to write token material into the Fleet account file");
    const tmp = `${file}.tmp.${process.pid}`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, file);
    return s;
  });
}

const key = (r: { host: string; lane: PoolLane; slug: string }) => `${r.host}\u0000${r.lane}\u0000${r.slug}`;
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const used = (r: AccountRow) => Math.max(r.fiveHour?.pct ?? 0, r.sevenDay?.pct ?? 0, r.daily?.pct ?? 0);

/** A Codex login whose access token expired and that can refresh itself (rowsFromProbe): unread, but a run may take it. */
const awaitsRefresh = (r: AccountRow) => r.why?.startsWith("needs refresh") === true;

/**
 * Replaces one box's readings, keeping each account's exhausted mark until it lapses. A failed reading keeps an old
 * full one; a login awaiting refresh keeps none, so the run that refreshes it can take it.
 */
export function mergeReadings(s: AccountsState, host: string, rows: AccountRow[], nowMs = Date.now(), only?: PoolLane): void {
  const prev = new Map(s.accounts.filter((r) => r.host === host).map((r) => [key(r), r]));
  const next = rows.map((r) => {
    const old = prev.get(key(r));
    const until = old?.exhaustedUntil && ms(old.exhaustedUntil) > nowMs ? old.exhaustedUntil : null;
    if (!r.readAt && !awaitsRefresh(r) && old && used(old) >= 100) {
      return { ...r, fiveHour: old.fiveHour, sevenDay: old.sevenDay, daily: old.daily, exhaustedUntil: until };
    }
    return { ...r, exhaustedUntil: until };
  });
  s.accounts = [...s.accounts.filter((r) => r.host !== host || (only && r.lane !== only)), ...next];
}

export function markExhausted(s: AccountsState, at: { host: string; lane: PoolLane; slug: string }, untilIso: string | null, why: string, nowMs = Date.now()): string {
  const until = untilIso && ms(untilIso) > nowMs ? untilIso : new Date(nowMs + UNKNOWN_RESET_MS).toISOString();
  const row = s.accounts.find((r) => key(r) === key(at));
  if (row) Object.assign(row, { exhaustedUntil: until, why });
  else s.accounts.push({ ...at, readAt: null, fiveHour: null, sevenDay: null, exhaustedUntil: until, why });
  return until;
}

const expired = (w: Window | null | undefined, nowMs: number) => ms(w?.resetsAt) <= nowMs;
const signedOut = (r: AccountRow) => r.why?.startsWith("signed out");
const stale = (r: AccountRow, nowMs: number, staleMs: number) =>
  !Number.isFinite(ms(r.readAt)) || nowMs - ms(r.readAt) >= staleMs || (!r.fiveHour && !r.sevenDay && !r.daily && !signedOut(r));
const blockingWindows = (r: AccountRow, nowMs: number) =>
  [r.fiveHour, r.sevenDay, r.daily].filter((w): w is Window => !!w && w.pct >= 100 && !expired(w, nowMs));

export function needsRefresh(s: AccountsState, host: string, lane: PoolLane, nowMs = Date.now()): boolean {
  const rows = s.accounts.filter(r => r.host === host && r.lane === lane);
  return !rows.length || rows.some(r => stale(r, nowMs, STALE_MS) || expired(r.fiveHour, nowMs) || expired(r.sevenDay, nowMs) || expired(r.daily, nowMs));
}

export function blockingReset(r: AccountRow, nowMs = Date.now()): string | null {
  const resets = blockingWindows(r, nowMs).map(w => ms(w.resetsAt));
  if (resets.some(t => !Number.isFinite(t))) return new Date(nowMs + STALE_MS).toISOString();
  if (ms(r.exhaustedUntil) > nowMs) resets.push(ms(r.exhaustedUntil));
  const last = Math.max(...resets);
  return Number.isFinite(last) ? new Date(last).toISOString() : null;
}

type PickOptions = {
  minHeadroom?: number; staleMs?: number; refreshFailed?: boolean;
  inFlight?: Record<string, number>; quarantined?: ReadonlySet<string>;
};

/** Which sign-in on `host` a `lane` run uses. Pure. A box never probed runs on its default sign-in, as before the pool.
 *  Mac Codex quarantines exclude a login before ranking, even with stale readings or no runs on it.
 *  `inFlight` counts the runs already spending each login (credentials.codexInFlight): a login is shared, never held,
 *  but its readings lag, so each run on it costs INFLIGHT_PENALTY points of headroom in the ranking. Among logins with
 *  room that only breaks a tie on the weekly reset; with none above the floor it ranks them; stale readings ignore it. */
export function pickAccount(s: AccountsState, host: string, lane: PoolLane, nowMs = Date.now(), o: PickOptions = {}): AccountPick {
  const minHeadroom = o.minHeadroom ?? MIN_HEADROOM, staleMs = o.staleMs ?? STALE_MS;
  const mine = s.accounts.filter((r) => r.host === host && r.lane === lane);
  const blocked = host === MAC && lane === "codex" ? o.quarantined : undefined;
  if (!mine.length && !blocked?.has("default")) return { ok: true, slug: "default", why: `no ${lane} pool readings for ${host}; its default sign-in` };
  const eligible = mine.filter(r => !signedOut(r) && !r.sameAs && !blocked?.has(r.slug));
  if (!eligible.length && blocked?.size) {
    const slug = mine.length ? mine.find(r => blocked.has(r.slug))?.slug : "default";
    if (slug) return { ok: false, wakeAt: null, why: `Mac Codex login ${slug} is quarantined; sign in again with fleet account add codex ${slug}` };
  }
  const unknown: AccountRow[] = [], fresh: AccountRow[] = [];
  const wakes: number[] = [];
  for (const r of eligible) {
    const old = stale(r, nowMs, staleMs);
    const full = blockingWindows(r, nowMs);
    // A spent daily allowance stays spent until its reset, even if the reading ages out.
    const failedFull = (o.refreshFailed || !r.readAt) && used(r) >= 100 && !expired(r.daily, nowMs);
    if (ms(r.exhaustedUntil) > nowMs || failedFull || full.some(w => w === r.daily || !old || !Number.isFinite(ms(w.resetsAt)))) {
      const reset = blockingReset(r, nowMs);
      wakes.push(reset ? ms(reset) : nowMs + STALE_MS);
      continue;
    }
    if (expired(r.fiveHour, nowMs) || expired(r.sevenDay, nowMs) || expired(r.daily, nowMs)) {
      unknown.push({ ...r, daily: expired(r.daily, nowMs) ? undefined : r.daily, fiveHour: expired(r.fiveHour, nowMs) ? null : r.fiveHour, sevenDay: expired(r.sevenDay, nowMs) ? null : r.sevenDay });
    } else if (old) unknown.push(r);
    else fresh.push(r);
  }
  if (!unknown.length && !fresh.length) {
    const wakeAt = wakes.length ? new Date(Math.min(...wakes)).toISOString() : null;
    return { ok: false, wakeAt, why: `every ${lane} account on ${host} is at its limit${wakeAt ? `; the first frees at ${wakeAt}` : ""}` };
  }
  if (lane === "morph") {
    const row = fresh[0] ?? unknown[0]!;
    return { ok: true, slug: row.slug, why: row.daily ? `Morph daily: ${row.daily.spent}/${row.daily.limit} spent` : "Morph daily allowance unread" };
  }
  const reset7 = (r: AccountRow) => { const t = ms(r.sevenDay?.resetsAt); return Number.isFinite(t) ? t : Infinity; };
  const runs = (r: AccountRow) => o.inFlight?.[r.slug] ?? 0;
  const rank = (r: AccountRow) => 100 - used(r) - INFLIGHT_PENALTY * runs(r);
  const busy = (r: AccountRow) => (runs(r) ? `, ${runs(r)} run${runs(r) === 1 ? "" : "s"} on it` : "");
  const roomy = fresh.filter((r) => 100 - used(r) >= minHeadroom)
    .sort((a, b) => reset7(a) - reset7(b) || rank(b) - rank(a) || a.slug.localeCompare(b.slug));
  if (roomy.length) return { ok: true, slug: roomy[0]!.slug, why: `${roomy[0]!.slug}: ${100 - used(roomy[0]!)}% left${busy(roomy[0]!)}, weekly reset soonest of ${roomy.length} with room` };
  const any = fresh.filter((r) => used(r) < 100).sort((a, b) => rank(b) - rank(a) || a.slug.localeCompare(b.slug));
  if (any.length) return { ok: true, slug: any[0]!.slug, why: `${any[0]!.slug}: least used (${used(any[0]!)}%${busy(any[0]!)}); none above ${minHeadroom}% headroom` };
  unknown.sort((a, b) => used(a) - used(b) || (a.slug === "default" ? -1 : b.slug === "default" ? 1 : a.slug.localeCompare(b.slug)));
  return { ok: true, slug: unknown[0]!.slug, why: `${unknown[0]!.slug}: readings are stale; best guess` };
}

function limitSignal(value: unknown): boolean {
  return typeof value === "string" && /usage limit (reached|has been reached)|hit your (usage )?limit|usage_limit_reached|rate_limit_error|limit_reached"\s*:\s*true|out of (extra )?usage/i.test(value);
}

/** Only vendor diagnostics count. Successful results and tool output can quote these same errors. */
export function limitHit(stderr: string, events = "", runner: Lane = "codex"): boolean {
  if (limitSignal(stderr)) return true;
  for (const line of events.split("\n")) {
    if (!line.includes('"error"') && !line.includes('"turn.failed"') && !line.includes('"result"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (runner === "claude") {
      if (e?.type !== "result" || e.is_error !== true) continue;
      if (limitSignal(e.result) || (Array.isArray(e.errors) && e.errors.some(limitSignal))) return true;
    } else if (e?.type !== "error" && e?.type !== "turn.failed") continue;
    if (e.limit_reached === true || e.error?.limit_reached === true ||
        [e.message, e.code, e.error, e.error?.message, e.error?.code, e.error?.type].some(limitSignal)) return true;
  }
  return false;
}

/**
 * Whether codex gave up its turn on HTTP 429. Read only for a run with no pool account: on an account it could be a
 * passing throttle, which must not mark the account out. A retry codex got past is an `error` line, not `turn.failed`.
 */
export function rateLimitedTurn(events: string): boolean {
  return events.split("\n").some((line) => {
    if (!line.includes('"turn.failed"')) return false;
    try { const e = JSON.parse(line); return e?.type === "turn.failed" && /\b429\b/.test(String(e.error?.message ?? "")); } catch { return false; }
  });
}

/** The box-side probe: lists sign-ins by slug and reads each one's usage from its own issuer. Prints JSON with
 *  percentages, reset times and HTTP status only; a token never reaches stdout. Plain JS so any bun on the box runs it. */
export function probeProgram(haikuModel: string): string {
  return `
const fs = require("fs"), os = require("os"), path = require("path");
const H = os.homedir(), F = path.join(H, ".config", "fleet"), SLUG = ${SLUG_RE.toString()};
const list = (dir, file) => { try { return fs.readdirSync(dir).filter((s) => SLUG.test(s) && s !== "default").map((s) => [s, file ? path.join(dir, s, file) : path.join(dir, s)]).filter(([, f]) => fs.existsSync(f)); } catch { return []; } };
const claude = [...(fs.existsSync(path.join(F, "claude-oauth-token")) ? [["default", path.join(F, "claude-oauth-token")]] : []), ...list(path.join(F, "claude-tokens"))];
const codex = [...(fs.existsSync(path.join(H, ".codex", "auth.json")) ? [["default", path.join(H, ".codex", "auth.json")]] : []), ...list(path.join(F, "codex"), "auth.json")];
const out = [];
for (const [slug, f] of claude) {
  try {
    const t = fs.readFileSync(f, "utf8").trim();
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal: AbortSignal.timeout(20000),
      headers: { Authorization: "Bearer " + t, "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: ${JSON.stringify(haikuModel)}, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) });
    const headers = {}; r.headers.forEach((v, k) => { if (k.startsWith("anthropic-ratelimit-unified-")) headers[k] = v; });
    const org = r.headers.get("anthropic-organization-id");
    const id = org ? require("crypto").createHash("sha256").update(org).digest("hex").slice(0, 12) : null;
    out.push({ lane: "claude", slug, status: r.status, headers, id });
  } catch (e) { out.push({ lane: "claude", slug, error: String(e && e.name || "error") }); }
}
for (const [slug, f] of codex) {
  try {
    const j = JSON.parse(fs.readFileSync(f, "utf8")), tok = j && j.tokens && j.tokens.access_token, acct = j && j.tokens && j.tokens.account_id;
    if (!tok) { out.push({ lane: "codex", slug, status: 401 }); continue; }
    const h = { Authorization: "Bearer " + tok, Accept: "application/json", "User-Agent": "lifeos-fleet-usage" };
    if (acct) h["ChatGPT-Account-Id"] = acct;
    const r = await fetch("https://chatgpt.com/backend-api/codex/usage", { headers: h, signal: AbortSignal.timeout(20000) });
    let b = {}; try { b = await r.json(); } catch {}
    const id = acct ? require("crypto").createHash("sha256").update(String(acct)).digest("hex").slice(0, 12) : null;
    out.push({ lane: "codex", slug, status: r.status, payload: { rate_limit: b.rate_limit, plan_type: b.plan_type }, id, refreshable: typeof j.tokens.refresh_token === "string" && j.tokens.refresh_token.length > 0 });
  } catch (e) { out.push({ lane: "codex", slug, error: String(e && e.name || "error") }); }
}
console.log(JSON.stringify(out));
`;
}

/** One account's reading as a probe reports it: status and usage headers only, never a token. */
/** `refreshable`: a Codex login that holds its refresh token, so a 401 on its access token is one a run's codex refreshes. */
export type ProbeLine = { lane: Lane; slug: string; status?: number; headers?: Record<string, string>; payload?: Record<string, unknown>; error?: string; id?: string | null; refreshable?: boolean };

/** The probe's JSON → account rows. Pure. */
export function rowsFromProbe(host: string, json: string, nowMs = Date.now()): AccountRow[] {
  const lines = JSON.parse(json) as ProbeLine[];
  if (!Array.isArray(lines)) throw new Error("the account probe printed no list");
  const readAt = new Date(nowMs).toISOString();
  const rows = lines.filter((l) => (l.lane === "claude" || l.lane === "codex") && SLUG_RE.test(l.slug)).map((l) => {
    const id = typeof l.id === "string" && /^[0-9a-f]{12}$/.test(l.id) ? l.id : null;
    const base: AccountRow = { host, lane: l.lane, slug: l.slug, readAt: null, fiveHour: null, sevenDay: null, why: null, accountId: id, sameAs: null };
    if (l.error) return { ...base, why: `probe failed: ${l.error}` };
    // An expired access token on a Codex login that can refresh itself is unread, not signed out: a run may start and refresh it.
    if (l.status === 401 && l.lane === "codex" && l.refreshable === true) return { ...base, why: "needs refresh: the access token expired; a run refreshes it" };
    if (l.status === 401 || l.status === 403) return { ...base, readAt, why: "signed out" };
    if (l.lane === "claude") {
      const u = usageFromHeaders(l.headers ?? {});
      if (!u.ok) return { ...base, why: `no usage headers (HTTP ${l.status}): ${u.why}` };
      const w = (x: { pct: number; resets_at: string | null } | null) => (x ? { pct: x.pct, resetsAt: x.resets_at } : null);
      return { ...base, readAt, fiveHour: w(u.reading.five_hour), sevenDay: w(u.reading.seven_day) };
    }
    if (l.status !== 200 || !l.payload?.rate_limit) return { ...base, why: `no usage (HTTP ${l.status})` };
    const u = normalizeApi(l.payload, Math.floor(nowMs / 1000));
    const iso = (s: number) => (s > 0 ? new Date(s * 1000).toISOString() : null);
    const find = (secs: number) => u.windows.find((x) => x.window_seconds === secs);
    const five = find(5 * 3600), week = find(7 * 86400) ?? u.windows.at(-1);
    return { ...base, readAt, fiveHour: five ? { pct: five.pct, resetsAt: iso(five.reset_at) } : null, sevenDay: week ? { pct: week.pct, resetsAt: iso(week.reset_at) } : null };
  });
  // One account signed in twice counts once: the default (else the first slug) keeps it, the others point at it.
  const order = [...rows].sort((a, b) => (a.slug === "default" ? -1 : b.slug === "default" ? 1 : a.slug.localeCompare(b.slug)));
  const owner = new Map<string, string>();
  for (const r of order) {
    if (!r.accountId) continue;
    const k = `${r.lane}:${r.accountId}`, first = owner.get(k);
    if (first) r.sameAs = first; else owner.set(k, r.slug);
  }
  return rows;
}

/** Runs the probe on one machine. The program travels on stdin and is removed after; only its JSON comes back. */
export async function readAccounts(m: Machine, nowMs = Date.now()): Promise<{ ok: true; rows: AccountRow[] } | { ok: false; why: string }> {
  const sh = `set -u; d=$(mktemp -d) || exit 1; trap 'rm -rf "$d"' EXIT; cat > "$d/probe.mjs"; PATH=${FLEET_PATH}; export PATH; cd "$d" && bun --no-env-file probe.mjs`;
  const r = await runOn(transportFor(m), m, "/bin/sh -c '" + sh.replace(/'/g, "'\\''") + "'", 90_000, new Blob([probeProgram(PROBE_MODEL)]));
  if (r.code !== 0) return { ok: false, why: `exit ${r.code}: ${(r.err || r.out).replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED]").trim().slice(0, 200)}` };
  try { return { ok: true, rows: rowsFromProbe(m.name, r.out.trim().split("\n").at(-1) ?? "[]", nowMs) }; }
  catch (e) { return { ok: false, why: `unreadable probe output: ${e instanceof Error ? e.message : String(e)}` }; }
}

/** What a run on `slug` points at on the box: the token file for Claude, the auth.json for Codex. */
export function signInPath(lane: Lane, slug: string): string {
  if (!SLUG_RE.test(slug)) throw new Error(`bad account slug ${slug}`);
  if (lane === "claude") return slug === "default" ? `$HOME/.config/fleet/claude-oauth-token` : `$HOME/.config/fleet/claude-tokens/${slug}`;
  return slug === "default" ? `$HOME/.codex/auth.json` : `$HOME/.config/fleet/codex/${slug}/auth.json`;
}

interface Claim { type: "claimed"; id: string; at: string; pid: number; checkBudgetMs?: number }
export interface ParkRecord {
  type: "parked"; id: string; at: string; wakeAt: string | null; reason: string; entry: string; argv: string[];
  cwd: string | null; promptFile: string | null; host?: string; lane?: PoolLane; timeoutMs?: number; checkBudgetMs?: number; claim?: Claim;
}
export interface ResumeRecord { type: "resumed" | "dropped"; id: string; at: string }
type ParkInput = Omit<ParkRecord, "type" | "at" | "promptFile" | "claim"> & { prompt?: string };

function appendPark(file: string, record: ParkRecord | Claim | ResumeRecord): void {
  const fd = openSync(file, "a+", 0o600);
  try {
    // Separate a crash-truncated tail from the next valid claim.
    const size = fstatSync(fd).size, last = Buffer.alloc(1);
    if (size) readSync(fd, last, 0, 1, size - 1);
    appendFileSync(fd, (size && last[0] !== 10 ? "\n" : "") + JSON.stringify(record) + "\n");
  } finally { closeSync(fd); }
}

export function park(rec: ParkInput, file = parkedFile(), nowMs = Date.now(), owner?: number): ParkRecord {
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(rec.id)) throw new Error(`bad park id ${rec.id}`);
  return withLock(file, () => {
    const { prompt, ...rest } = rec;
    const previous = owner === undefined ? undefined : parkedRuns(file).find(p => p.id === rec.id);
    if (owner !== undefined && previous?.claim?.pid !== owner) throw new Error(`no longer owns park ${rec.id}`);
    let promptFile = previous?.promptFile ?? null;
    if (prompt !== undefined && !promptFile) {
      promptFile = join(dirname(file), "parked", `${rec.id}.prompt`);
      mkdirSync(dirname(promptFile), { recursive: true, mode: 0o700 });
      writeFileSync(promptFile, prompt, { mode: 0o600 });
    }
    const r: ParkRecord = { ...rest, type: "parked", at: new Date(nowMs).toISOString(), promptFile };
    appendPark(file, r);
    return r;
  });
}

export function parkedRuns(file = parkedFile()): ParkRecord[] {
  if (!existsSync(file)) return [];
  const open = new Map<string, ParkRecord>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as ParkRecord | Claim | ResumeRecord;
      if (r.type === "parked") open.set(r.id, r);
      else if (r.type === "claimed") {
        const p = open.get(r.id);
        if (p) p.claim = r;
      } else if (r.type === "resumed" || r.type === "dropped") open.delete(r.id);
    } catch { /* a torn last line from a crash; the rest still counts */ }
  }
  return [...open.values()];
}

function claimed(p: ParkRecord, nowMs: number): boolean {
  if (!p.claim) return false;
  // Older journals only have the timeout in argv.
  const flag = p.argv.findIndex(a => a === "--timeout-ms" || a.startsWith("--timeout-ms="));
  const legacy = flag < 0 ? undefined : p.argv[flag]!.split("=")[1] ?? p.argv[flag + 1];
  const timeout = p.timeoutMs ?? (Number(legacy) || 300_000);
  const checks = p.claim.checkBudgetMs ?? p.checkBudgetMs ?? 0;
  if (nowMs - ms(p.claim.at) >= timeout + checks + 30 * 60_000) return false;
  try { process.kill(p.claim.pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export function dueRuns(file = parkedFile(), nowMs = Date.now(), pool?: AccountsState): ParkRecord[] {
  return parkedRuns(file).filter(r => r.claim ? !claimed(r, nowMs) :
    !r.wakeAt || ms(r.wakeAt) <= nowMs || (pool && r.host && r.lane && pickAccount(pool, r.host, r.lane, nowMs).ok));
}

export function closePark(id: string, type: ResumeRecord["type"] = "resumed", file = parkedFile(), nowMs = Date.now(), owner?: number): void {
  withLock(file, () => {
    const p = parkedRuns(file).find(r => r.id === id);
    if (!p || (owner !== undefined && p.claim?.pid !== owner)) return;
    appendPark(file, { type, id, at: new Date(nowMs).toISOString() });
    if (p.promptFile) rmSync(p.promptFile, { force: true });
  });
}

export function setClaimBudget(id: string, checkBudgetMs: number, file = parkedFile(), owner = process.ppid): void {
  withLock(file, () => {
    const p = parkedRuns(file).find(r => r.id === id);
    if (p?.claim?.pid !== owner) throw new Error(`no longer owns park ${id}`);
    appendPark(file, { ...p.claim, checkBudgetMs });
  });
}

export function finishPark(id: string, verdict: string, file = parkedFile(), owner = process.ppid): void {
  if (!["parked", "unavailable", "refused"].includes(verdict)) return closePark(id, "resumed", file, Date.now(), owner);
  withLock(file, () => {
    const p = parkedRuns(file).find(r => r.id === id);
    if (p?.claim?.pid !== owner) return;
    appendPark(file, { ...p, claim: undefined, wakeAt: null, at: new Date().toISOString() });
  });
}

// A launch that raced the journal write (or whose parent process died before writing) must wait for proof of ownership.
export function ownsPark(id: string, file = parkedFile()): boolean {
  return withLock(file, () => parkedRuns(file).some(p => p.id === id && p.claim?.pid === process.ppid && claimed(p, Date.now())));
}

export function resumePark(p: ParkRecord, file = parkedFile()): number | null {
  return withLock(file, () => {
    const current = parkedRuns(file).find(r => r.id === p.id);
    if (!current || current.at !== p.at || claimed(current, Date.now())) return null;
    const dir = join(dirname(file), "parked");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let stdin: number | undefined, log: number | undefined;
    try {
      if (!current.promptFile) throw new Error(`${p.id}: missing parked prompt file`);
      try { stdin = openSync(current.promptFile, "r"); }
      catch (e) { throw new Error(`${p.id}: cannot open parked prompt: ${String(e)}`); }
      log = openSync(join(dir, `${p.id}.log`), "a", 0o600);
      // The shell owns the claim and stays alive for CodexProgress's parent watchdog.
      const child = Bun.spawn(["/bin/sh", "-c", '"$@"; exit $?', "sh", process.execPath, "--no-env-file",
        current.entry, ...current.argv, "--park-id", p.id], {
        cwd: current.cwd ?? undefined, stdio: [stdin, log, log], detached: true,
        env: { ...process.env, FLEET_PARKED: resolve(file) },
      });
      child.unref();
      appendPark(file, { type: "claimed", id: p.id, pid: child.pid, at: new Date().toISOString() });
      return child.pid;
    } finally {
      if (stdin !== undefined) closeSync(stdin);
      if (log !== undefined) closeSync(log);
    }
  });
}
