/**
 * Usage Pulse module — read-only surface over Anthropic subscription + token/cost usage.
 *
 * Routes:
 *   GET /api/usage/summary            → { ts, subscription:{fiveHourPct,sevenDayPct}, monthUsedUsd,
 *                                          today, week, month, hasDaily }
 *   GET /api/usage/trend?range=daily|weekly|monthly → { range, points:[{label,totalTokens,costUsd,messages}] }
 *   GET /api/usage/models?window=30|all             → { window, models:[{model,messages,totalTokens,costUsd,pct}] }
 *   GET /api/usage/accounts           → per-account Claude Code usage rows (an install's per-account extension writes them; without one, a single row for the install's own subscription from the status line's usage cache)
 *   GET /api/usage/codex              → { accounts:[{email,plan,source,fetched_at,limit_reached,stale,windows}] }
 *
 * SOURCES (all read-only, produced elsewhere):
 *   - MEMORY/OBSERVABILITY/anthropic-cost.jsonl  — live subscription 5h/7d % + admin cost_report monthly $ (CostTracker cron)
 *   - MEMORY/OBSERVABILITY/usage-daily.jsonl     — DURABLE per-day token/cost/model rollup (UsageAggregator nightly: launchd on macOS, a systemd --user timer on Linux; public issue #2725)
 *
 * No secret is read or emitted here — only the already-computed aggregates.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { readJsonlCached, readJsonlTail } from "../lib/jsonl-window.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { dayKey } from "../../TOOLS/lib/Timezone.ts"; // public PR #2294, @jacobo-ortiz
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";
import { getClaudeDir } from "../../TOOLS/Paths";

const MODULE_NAME = "usage";
const CLAUDE_DIR = getClaudeDir();
const OBS_DIR = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "OBSERVABILITY");
const ANTHROPIC_COST = join(OBS_DIR, "anthropic-cost.jsonl");
const USAGE_DAILY = join(OBS_DIR, "usage-daily.jsonl");
const OVERAGE_SUMMARY = join(OBS_DIR, "overage-summary.json");
const OVERAGE_LEDGER = join(OBS_DIR, "overage-ledger.jsonl");
const OVERAGE_STATE = join(OBS_DIR, "overage-state.json");
const OVERAGE_CONFIG = join(CLAUDE_DIR, "LIFEOS", "USER", "CONFIG", "overage.json");
const OVERAGE_CEILING_DEFAULT_USD = 1000;

/** How the monthly ceiling was arrived at. "default": no file, or a file that sets none, so the built-in ceiling applies.
 *  "set": a positive ceiling the principal chose. "closed": the file sets 0, which keeps the emergency lane shut (the
 *  shipped template does this, and Overage.ts refuses to bill on it), so the ceiling shown is 0, the number the CLI enforces.
 *  "unreadable": the file exists but cannot supply a ceiling, so the shown ceiling is the default by fallback, not by choice
 *  (public issue #2508, @drpaulobernardy). Absent is never unreadable. */
export type OverageCeilingState = { ceilingUsd: number; kind: "default" | "set" | "closed" | "unreadable" };

/** The ceiling this surface quotes, read from the same config file Overage.ts reads (ISC O1). */
export function overageCeilingState(path: string = OVERAGE_CONFIG): OverageCeilingState {
  if (!existsSync(path)) return { ceilingUsd: OVERAGE_CEILING_DEFAULT_USD, kind: "default" };
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { ceilingUsd?: unknown } | null;
    if (j === null || typeof j !== "object" || Array.isArray(j)) return { ceilingUsd: OVERAGE_CEILING_DEFAULT_USD, kind: "unreadable" };
    if (j.ceilingUsd === undefined) return { ceilingUsd: OVERAGE_CEILING_DEFAULT_USD, kind: "default" };
    if (j.ceilingUsd === 0) return { ceilingUsd: 0, kind: "closed" };
    const n = Number(j.ceilingUsd);
    return Number.isFinite(n) && n > 0 ? { ceilingUsd: n, kind: "set" } : { ceilingUsd: OVERAGE_CEILING_DEFAULT_USD, kind: "unreadable" };
  } catch { return { ceilingUsd: OVERAGE_CEILING_DEFAULT_USD, kind: "unreadable" }; }
}

/** The live arm state, so a recompute never reports "disarmed" while the lane is on. */
export function overageArm(path: string = OVERAGE_STATE): { armed: boolean; sessionId?: string; reason?: string; expiresAt?: number; unreadable?: boolean } {
  // A state file that exists but cannot be read says "unknown", never "Disarmed" (public issue #2508, @drpaulobernardy).
  if (existsSync(path)) {
    try { JSON.parse(readFileSync(path, "utf8")); } catch { return { armed: false, unreadable: true }; }
  }
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as { armed?: boolean; expiresAt?: number };
    if (!s?.armed) return { armed: false };
    if (typeof s.expiresAt === "number" && s.expiresAt > 0 && s.expiresAt <= Math.floor(Date.now() / 1000)) return { armed: false };
    return s as { armed: boolean };
  } catch { return { armed: false }; }
}
const state = { running: false };

/** The last failure per polled source, cleared by the next success. Poll failures used to reach only
 *  the console, so the page showed the same empty state it shows before the first poll (public issue #2508, @drpaulobernardy). */
export const pollFailures: { accounts?: { at: string; message: string }; codex?: { at: string; message: string } } = {};

interface ModelAgg { messages: number; totalTokens: number; costUsd: number }
interface DayAgg {
  date: string; messages: number; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; cacheCreationTokens: number; totalTokens: number;
  costUsd: number; models: Record<string, ModelAgg>;
}
interface OverageCall {
  ts: string; vendor: "openai" | "anthropic"; lane: string; model: string;
  inputTokens: number; outputTokens: number; costUsd: number; sessionId?: string; reason?: string;
}
interface OverageSummary {
  month: string; ceilingUsd: number; spentUsd: number; remainingUsd: number;
  byVendor: (Pick<OverageCall, "vendor" | "lane" | "model" | "inputTokens" | "outputTokens" | "costUsd"> & { calls: number })[];
  armed: { armed: boolean; sessionId?: string; reason?: string; expiresAt?: number; unreadable?: boolean };
  /** Set when overage.json exists but gave no usable ceiling, so ceilingUsd is the fallback default. */
  ceilingUnreadable?: boolean;
  /** Set when no ceiling was chosen, so ceilingUsd is the built-in default. */
  ceilingDefault?: boolean;
  /** Set when overage.json sets the ceiling to 0: the emergency lane is closed until the principal opens it. */
  ceilingClosed?: boolean;
  recent: OverageCall[]; updated: string;
}

// ── Source readers ───────────────────────────────────────────────────────────

/** Last non-empty JSON line of a jsonl file, or null. */
function lastLine<T = any>(path: string): T | null {
  // Bound the read by bytes so a growing cost log stays cheap to poll.
  const rows = readJsonlTail(path, 1, 64 * 1024);
  return rows.length ? (rows[rows.length - 1] as T) : null;
}

/** LIFEOS_USAGE_DAILY points the module at a fixture store (tests); read per call. */
function usageDailyPath(): string { return process.env.LIFEOS_USAGE_DAILY || USAGE_DAILY; }
function readDaily(): DayAgg[] {
  const path = usageDailyPath();
  if (!existsSync(path)) return [];
  const out = readJsonlCached(path) as DayAgg[];
  return [...out].sort((a, b) => a.date.localeCompare(b.date));
}

/** Current month ("YYYY-MM") in the principal's zone (public PR #2294, @jacobo-ortiz). */
function monthNow(): string { return (dayKey(new Date()) ?? new Date().toISOString().slice(0, 10)).slice(0, 7); }
function asNumber(value: unknown): number { return typeof value === "number" && Number.isFinite(value) ? value : 0; }
function roundUsd(value: number): number { return Math.round(value * 100) / 100; }
export function emptyOverage(configPath: string = OVERAGE_CONFIG): OverageSummary {
  const ceiling = overageCeilingState(configPath);
  return {
    month: monthNow(), ceilingUsd: ceiling.ceilingUsd, spentUsd: 0, remainingUsd: ceiling.ceilingUsd,
    byVendor: [], armed: overageArm(), recent: [], updated: new Date().toISOString(),
    ...(ceiling.kind === "unreadable" ? { ceilingUnreadable: true } : ceiling.kind === "default" ? { ceilingDefault: true } : ceiling.kind === "closed" ? { ceilingClosed: true } : {}),
  };
}

function isOverageCall(value: unknown): value is OverageCall {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.ts === "string" && (row.vendor === "openai" || row.vendor === "anthropic")
    && typeof row.lane === "string" && typeof row.model === "string";
}

function buildOverage(): OverageSummary {
  const empty = emptyOverage();
  if (!existsSync(OVERAGE_LEDGER)) return empty;
  const rows = (readJsonlCached(OVERAGE_LEDGER) as unknown[])
    .filter(isOverageCall)
    .filter((row) => row.ts.slice(0, 7) === empty.month);
  const vendors = new Map<string, OverageSummary["byVendor"][number]>();
  for (const row of rows) {
    const key = `${row.vendor}\u0000${row.lane}\u0000${row.model}`;
    const current = vendors.get(key) ?? { vendor: row.vendor, lane: row.lane, model: row.model, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    current.calls += 1;
    current.inputTokens += asNumber(row.inputTokens);
    current.outputTokens += asNumber(row.outputTokens);
    current.costUsd += asNumber(row.costUsd);
    vendors.set(key, current);
  }
  const spentUsd = roundUsd(rows.reduce((total, row) => total + asNumber(row.costUsd), 0));
  return {
    ...empty,
    spentUsd,
    remainingUsd: Math.max(0, roundUsd(empty.ceilingUsd - spentUsd)),
    byVendor: [...vendors.values()].map((row) => ({ ...row, costUsd: roundUsd(row.costUsd) })).sort((a, b) => b.costUsd - a.costUsd),
    recent: [...rows].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 20).map((row) => ({
      ...row, inputTokens: asNumber(row.inputTokens), outputTokens: asNumber(row.outputTokens), costUsd: roundUsd(asNumber(row.costUsd)),
    })),
  };
}

function buildOverageSummary(): OverageSummary {
  if (!existsSync(OVERAGE_SUMMARY)) return buildOverage();
  try {
    const cached = JSON.parse(readFileSync(OVERAGE_SUMMARY, "utf8")) as OverageSummary;
    const cacheIsFresh = !existsSync(OVERAGE_LEDGER) || statSync(OVERAGE_SUMMARY).mtimeMs >= statSync(OVERAGE_LEDGER).mtimeMs;
    // A current cache is authoritative only until the ledger advances; malformed cache data falls back too.
    if (cacheIsFresh && cached?.month === monthNow() && typeof cached.updated === "string" && Array.isArray(cached.byVendor) && Array.isArray(cached.recent) && cached.armed) return cached;
  } catch { /* ledger fallback intentionally handles absent or partial cache writes */ }
  return buildOverage();
}

// ── Aggregation helpers ──────────────────────────────────────────────────────

interface Totals { totalTokens: number; costUsd: number; messages: number }
const ZERO: Totals = { totalTokens: 0, costUsd: 0, messages: 0 };
function sumDays(days: DayAgg[]): Totals {
  return days.reduce<Totals>((s, d) => ({
    totalTokens: s.totalTokens + (d.totalTokens || 0),
    costUsd: s.costUsd + (d.costUsd || 0),
    messages: s.messages + (d.messages || 0),
  }), { ...ZERO });
}
function round2(t: Totals): Totals { return { ...t, costUsd: Math.round(t.costUsd * 100) / 100 }; }

/** Date key N calendar days before today, where today is the principal's local day (public PR #2294, @jacobo-ortiz).
 *  Subtracts calendar days from the local key, not multiples of 24 h, so a DST change cannot move the cut. */
function daysAgo(n: number): string {
  const today = dayKey(new Date()) ?? new Date().toISOString().slice(0, 10);
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
function isoWeek(date: string): string {
  const d = new Date(date + "T00:00:00Z");
  const day = (d.getUTCDay() + 6) % 7; // Mon=0
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d.getTime() - firstThu.getTime()) / 86_400_000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

// ── Per-account usage (an optional, install-local extension) ─────────────────
//
// An install can add per-account polling by placing an extension module beside this one
// (usage-accounts.ts; LIFEOS_USAGE_ACCOUNTS_EXT points elsewhere for tests). The extension writes
// the per-account state file this module reads (accounts-usage.json). Without it nothing polls,
// nothing logs, and /accounts reads whatever state file exists: none on a fresh install, so the
// list is empty. Pulse owns the cadence: one poll at start, then every 15 min — the same TTL the
// status line uses for the usage endpoint.

/** LIFEOS_ACCOUNTS_FILE points the module at a fixture state file (tests, fixture renders); read per request. */
function accountsStatePath(): string { return process.env.LIFEOS_ACCOUNTS_FILE || join(OBS_DIR, "accounts-usage.json"); }
const ACCOUNTS_POLL_MS = 15 * 60_000;
let accountsTimer: ReturnType<typeof setInterval> | null = null;

/** What a per-account extension module exports. */
export interface AccountsExtension {
  /** False when the extension is present but no accounts are configured: polling stays silent. */
  configured(): boolean | Promise<boolean>;
  /** Refresh the per-account state file. */
  poll(): Promise<void>;
  /** The one command that logs this account in, or null for an unknown slug. */
  loginCommand(slug: string): string | null;
  /** Runs after each timed poll, when present. */
  afterPoll?(): Promise<void>;
  /** True only when this install has the private skill that owns account recommendations. Absent or
   *  false, /accounts carries no recommendation, so the page never prompts a move to another account. */
  showsRecommendation?(): boolean;
}

/** Read per call so tests can point it at a fixture or at nothing. */
export function accountsExtensionPath(): string {
  return process.env.LIFEOS_USAGE_ACCOUNTS_EXT || join(import.meta.dir, "usage-accounts.ts");
}

/** The extension, or null when the file is absent (the normal public install). A file that exists
 *  but does not export the contract throws, so a broken extension is loud, never silently skipped. */
export async function loadAccountsExtension(path: string = accountsExtensionPath()): Promise<AccountsExtension | null> {
  if (!existsSync(path)) return null;
  const mod = (await import(path)) as Partial<AccountsExtension>;
  if (typeof mod.configured !== "function" || typeof mod.poll !== "function" || typeof mod.loginCommand !== "function") {
    throw new Error(`${path} must export configured(), poll() and loginCommand()`);
  }
  if (mod.afterPoll !== undefined && typeof mod.afterPoll !== "function") throw new Error(`${path}: afterPoll must be a function`);
  if (mod.showsRecommendation !== undefined && typeof mod.showsRecommendation !== "function") throw new Error(`${path}: showsRecommendation must be a function`);
  return mod as AccountsExtension;
}

/** One poll. `ext` undefined loads the installed extension; null (or an absent file) is a quiet no-op. */
export async function pollAccounts(ext?: AccountsExtension | null): Promise<void> {
  try {
    const e = ext === undefined ? await loadAccountsExtension() : ext;
    if (!e || !(await e.configured())) return;
    await e.poll();
    delete pollFailures.accounts;
  } catch (err) {
    console.error(`[${MODULE_NAME}] account poll failed: ${String(err)}`);
    pollFailures.accounts = { at: new Date().toISOString(), message: String(err) };
  }
}

/** The extension's post-poll step; a failure is logged and never escapes the usage timer. */
export async function afterAccountsPoll(): Promise<void> {
  try {
    const e = await loadAccountsExtension();
    // An install with no accounts set up has nothing to switch between.
    if (e?.afterPoll && (await e.configured())) await e.afterPoll();
  } catch (err) {
    console.error(`[${MODULE_NAME}] post-poll step failed: ${String(err)}`);
  }
}

/** One entry per state-file row, each with `active` (slug === active_slug, so at most one card) and an
 *  `org_label`: "Personal" for a personal org, else the org name. */
export function accountsView(s: any, now = Date.now()) {
  const age = now - Date.parse(s?.fetched_at ?? 0);
  const activeSlug: string | null = typeof s?.active_slug === "string" ? s.active_slug : null;
  const rows: any[] = Array.isArray(s?.accounts) ? s.accounts : [];
  return {
    ...s, active_slug: activeSlug, stale: !(age < 2 * ACCOUNTS_POLL_MS),
    accounts: rows.map((a) => ({ ...a, active: activeSlug !== null && a.slug === activeSlug, org_label: a.kind === "team" ? a.org ?? "Team" : a.kind === "personal" ? "Personal" : a.org ?? null })),
  };
}

/** The active account's row, by active_slug only; null when the state cannot say which row is live. */
export function activeRow(state: any): any | null {
  if (typeof state?.active_slug !== "string" || !Array.isArray(state?.accounts)) return null;
  return state.accounts.find((a: any) => a.slug === state.active_slug && a.status === "ok") ?? null;
}

// ── The subscription this install runs on (no per-account extension) ────────
//
// The status line keeps the subscription's limits fresh in MEMORY/STATE/usage-cache.json. When no per-account
// state file exists, /accounts answers with one row built from that cache, so a public install still sees its own
// Anthropic card. An installed extension writes the state file and takes precedence (public discussion #3105).

/** LIFEOS_USAGE_CACHE points the module at a fixture cache (tests); read per request. */
function usageCachePath(): string { return process.env.LIFEOS_USAGE_CACHE || join(CLAUDE_DIR, "LIFEOS", "MEMORY", "STATE", "usage-cache.json"); }
/** Claude Code keeps the signed-in account's plan beside the config root, or in the home directory by default. */
function claudeJsonPath(): string { return process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(homedir(), ".claude.json"); }
const LOCAL_ACCOUNT_STALE_MS = 3_600_000;

interface LocalWindow { name: string; pct: number; resets_at: string | null; active: boolean }

/** The labelled windows of a usage cache: the five_hour and seven_day objects, or the limits[] list with its per-model weekly scopes. Pure. */
export function cacheWindows(cache: any): LocalWindow[] {
  const out: LocalWindow[] = [];
  const pct = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);
  const at = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  if (Array.isArray(cache?.limits) && cache.limits.length > 0) {
    for (const l of cache.limits) {
      const p = pct(l?.percent);
      if (p === null) continue;
      if (l.kind === "session") out.push({ name: "5h", pct: p, resets_at: at(l.resets_at), active: false });
      else if (l.kind === "weekly_all") out.push({ name: "7d", pct: p, resets_at: at(l.resets_at), active: false });
      else if (l.kind === "weekly_scoped") {
        const model = l.scope?.model?.display_name;
        if (typeof model === "string" && model) out.push({ name: `7d ${model.toLowerCase()}`, pct: p, resets_at: at(l.resets_at), active: false });
      }
    }
    return out;
  }
  for (const [key, name] of [["five_hour", "5h"], ["seven_day", "7d"], ["seven_day_opus", "7d opus"], ["seven_day_sonnet", "7d sonnet"]] as const) {
    const p = pct(cache?.[key]?.utilization);
    if (p !== null) out.push({ name, pct: p, resets_at: at(cache[key].resets_at), active: false });
  }
  return out;
}

/** The per-account state shape with one row for the install's own subscription, or null when the cache has no window. Pure. */
export function localAccountState(cache: any, plan: string | null, now = Date.now()) {
  const windows = cacheWindows(cache);
  if (windows.length === 0) return null;
  const worst = windows.reduce((a, b) => (b.pct > a.pct ? b : a));
  const marked = windows.map((w) => ({ ...w, active: w === worst }));
  const first = (name: string) => marked.find((w) => w.name === name);
  const fetchedAt = typeof cache?.fetched_at === "string" ? cache.fetched_at : null;
  const age = now - Date.parse(fetchedAt ?? "");
  return {
    fetched_at: fetchedAt, active_email: null, active_slug: "claude", recommendation: null,
    stale: !(age < LOCAL_ACCOUNT_STALE_MS), configured: true,
    accounts: [{
      slug: "claude", email: plan || "Claude subscription", status: "ok", kind: "personal", active: true, org_label: "Personal",
      five_hour: first("5h"), seven_day: first("7d"),
      windows: marked.filter((w) => w.name !== "5h" && w.name !== "7d"),
      headroom: Math.max(0, 100 - worst.pct), binding: worst.name.replace(" ", "_"), fetched_at: fetchedAt ?? undefined,
    }],
  };
}

function localAccounts() {
  let cache: unknown;
  try { cache = JSON.parse(readFileSync(usageCachePath(), "utf8")); } catch { return null; }
  let plan: string | null = null;
  try {
    const p = JSON.parse(readFileSync(claudeJsonPath(), "utf8"))?.oauthAccount?.planDisplayName;
    if (typeof p === "string" && p.trim()) plan = p.trim();
  } catch { /* no account file: the card says "Claude subscription" */ }
  return localAccountState(cache, plan);
}

function buildAccounts() {
  const path = accountsStatePath();
  if (!existsSync(path)) return localAccounts() ?? { fetched_at: null, active_email: null, active_slug: null, accounts: [], recommendation: null, stale: true, configured: false, reason: "No Claude accounts are set up for per-account tracking yet." };
  // Absent is the normal fresh install; present but unreadable is a failure the page must say (public issue #2508).
  let raw: any;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch (err) { return { fetched_at: null, active_email: null, active_slug: null, accounts: [], recommendation: null, stale: true, error: `accounts state unreadable: ${String((err as Error)?.message ?? err)}` }; }
  return accountsView(raw);
}

/** A needs-login card carries the one command that logs that account in (the extension's
 *  loginCommand); without it the card sat blank. */
export function withLoginHints<T extends { accounts: { slug: string; status: string }[] }>(
  state: T, login: (slug: string) => string | null,
): T {
  return {
    ...state,
    accounts: state.accounts.map((a) => {
      const cmd = a.status === "needs-login" ? login(a.slug) : null;
      return cmd ? { ...a, login: cmd } : a;
    }),
  };
}

/** The /accounts body: the state file's rows, with login hints when an extension is installed. The
 *  state file's recommendation passes through only when the extension says this install shows one
 *  (showsRecommendation); a public install has no extension, so its body always carries null. */
export async function buildAccountsWithLogin(ext?: AccountsExtension | null) {
  const e = ext === undefined ? await loadAccountsExtension() : ext;
  const raw = buildAccounts();
  const state = e?.showsRecommendation?.() === true ? raw : { ...raw, recommendation: null };
  const withHints = e ? withLoginHints(state, (slug) => e.loginCommand(slug)) : state;
  const pollErr = pollFailures.accounts ? `account poll failed: ${pollFailures.accounts.message}` : null;
  const error = [(withHints as { error?: string }).error, pollErr].filter(Boolean).join("; ");
  return error ? { ...withHints, error } : withHints;
}

// ── Codex accounts (the ChatGPT plan the codex workers ride) ─────────────────
//
// LIFEOS/TOOLS/CodexUsage.ts is the statusline's fetcher: endpoint first, newest
// rollout row as fallback, one owner-only cache carrying percentages, plan and
// email, never a token. Pulse reads the same cache so the two cannot disagree,
// and refreshes the array of accounts on its timer.

// Registry (USER data): LIFEOS/USER/CONFIG/openai-accounts.json. The `default` row is the
// login in ~/.codex, which the codex workers ride; every other row has its own CODEX_HOME at
// <configDirRoot>/<slug>, logged in once by hand, and its own cache beside the default one.
const CODEX_REGISTRY = join(CLAUDE_DIR, "LIFEOS", "USER", "CONFIG", "openai-accounts.json");
interface CodexRow { slug: string; email: string; default?: boolean }
interface CodexRegistry { configDirRoot: string; accounts: CodexRow[] }

export function codexRegistry(path: string = CODEX_REGISTRY): CodexRegistry | null {
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as CodexRegistry;
    if (!Array.isArray(r?.accounts) || typeof r.configDirRoot !== "string") return null;
    // The shipped template's placeholder row is no one's login: a registry of only those is no registry (Pulse ISA F67).
    return r.accounts.some((a) => !isPlaceholderLogin(String(a?.email ?? ""))) ? r : null;
  } catch { return null; }
}

/** A login the shipped registry templates name in place of the reader's (`your-email@example.com`): reserved
 *  documentation domains only, so no real account is ever read as a placeholder. */
export function isPlaceholderLogin(email: string): boolean {
  return /@example\.(?:com|org|net)$/i.test(email.trim());
}
export function codexHomeFor(reg: Pick<CodexRegistry, "configDirRoot">, slug: string): string {
  return join(reg.configDirRoot.replace(/^~(?=\/|$)/, homedir()), slug);
}
export function codexCacheFor(defaultCache: string, row: Pick<CodexRow, "slug" | "default">): string {
  return row.default ? defaultCache : join(dirname(defaultCache), `codex-usage-${row.slug}.json`);
}

async function pollCodex(): Promise<void> {
  try {
    const { refresh, readAuth, cachePath } = await import("../../TOOLS/CodexUsage.ts");
    await refresh();
    const reg = codexRegistry();
    for (const row of reg?.accounts ?? []) {
      if (row.default) continue;
      const home = codexHomeFor(reg!, row.slug);
      if (!existsSync(join(home, "auth.json"))) continue; // not logged in yet: the card says so
      await refresh({ auth: readAuth(home), roots: [join(home, "sessions")], path: codexCacheFor(cachePath(), row) });
    }
    delete pollFailures.codex;
  } catch (err) {
    console.error(`[${MODULE_NAME}] codex poll failed: ${String(err)}`);
    pollFailures.codex = { at: new Date().toISOString(), message: String(err) };
  }
}

interface CodexCache {
  source: string; plan: string; email: string; fetched_at: number; limit_reached: boolean;
  windows: { label: string; pct: number; reset_at: number }[];
  reset_credits?: { available: number; applicable: number };
}

/** Every registry account: its usage row when a cache exists, else a needs-login row carrying the
 *  one command that logs it in. No registry → the single default login, as before. */
export function buildCodexAll(defaultCache: string, reg: CodexRegistry | null, now = Date.now()) {
  const pollErr = pollFailures.codex ? `codex poll failed: ${pollFailures.codex.message}` : null;
  const withPoll = <T extends { error?: string }>(r: T): T => {
    const error = [r.error, pollErr].filter(Boolean).join("; ");
    return error ? { ...r, error } : r;
  };
  if (!reg) {
    const only = buildCodex(defaultCache, now);
    // No cache and nothing failed: Codex usage was never set up here, which is a state, not a fault.
    const unset = only.accounts.length === 0 && !only.error && !pollFailures.codex
      ? { configured: false, reason: "Codex usage is not set up yet. Once Codex is signed in on this machine, its plan limits appear here." } : {};
    return withPoll({ ...only, ...unset });
  }
  const errors: string[] = [];
  const accounts = reg.accounts.map((row) => {
    const built = buildCodex(codexCacheFor(defaultCache, row), now);
    if (built.error) errors.push(`${row.slug}: ${built.error}`);
    let got = built.accounts[0];
    // Reject a cache whose signed-in email belongs to another account. An unknown email cannot establish a mismatch.
    let same = !got?.email || got.email.toLowerCase() === row.email.toLowerCase();
    // The default row whose ~/.codex is someone else's may still have its own cache, written from another machine.
    if (row.default && got && !same) {
      const own = buildCodex(codexCacheFor(defaultCache, { slug: row.slug }), now).accounts[0];
      if (own && (!own.email || own.email.toLowerCase() === row.email.toLowerCase())) { got = own; same = true; }
    }
    if (got && same) return { slug: row.slug, status: "ok" as const, ...got, email: got.email || row.email };
    // Use the account's own store so an interrupted login cannot replace credentials used by workers.
    // A later switch moves the selected account into the default store.
    const home = codexHomeFor(reg, row.slug);
    const quotedHome = "'" + home.replaceAll("'", "'\\''") + "'";
    return {
      slug: row.slug, status: "needs-login" as const, email: row.email, plan: "", source: "", limit_reached: false,
      // codex refuses a CODEX_HOME that does not exist yet, so the hint creates it first.
      fetched_at: null, stale: true, windows: [], login: `mkdir -p -- ${quotedHome} && CODEX_HOME=${quotedHome} codex login --device-auth`,
    };
  });
  return withPoll({ accounts, ...(errors.length ? { error: errors.join("; ") } : {}) } as { accounts: typeof accounts; error?: string });
}

export function buildCodex(cachePath: string, now = Date.now()): { accounts: any[]; error?: string } {
  if (!existsSync(cachePath)) return { accounts: [] };
  let c: CodexCache;
  // Absent stays "no usage yet"; a cache that exists but is corrupt or has no windows is an error, not an empty list (public issue #2508).
  try { c = JSON.parse(readFileSync(cachePath, "utf8")) as CodexCache; }
  catch (err) { return { accounts: [], error: `codex cache unreadable: ${String((err as Error)?.message ?? err)}` }; }
  if (!c || !Array.isArray(c.windows)) return { accounts: [], error: "codex cache has no usage windows" };
  const nowSec = Math.floor(now / 1000);
  const iso = (sec: number) => (sec > 0 ? new Date(sec * 1000).toISOString() : null);
  return {
    accounts: [{
      email: c.email || "", plan: c.plan || "", source: c.source, limit_reached: c.limit_reached === true,
      fetched_at: iso(c.fetched_at),
      resets: c.reset_credits && typeof c.reset_credits.available === "number"
        ? { available: c.reset_credits.available, applicable: asNumber(c.reset_credits.applicable) } : null,
      stale: !(now - c.fetched_at * 1000 < 2 * ACCOUNTS_POLL_MS),
      // Same clamp as the statusline: a window whose reset has passed reads 0, never its old value.
      windows: c.windows.map((w) => ({
        label: w.label, pct: w.reset_at > 0 && w.reset_at <= nowSec ? 0 : asNumber(w.pct), resets_at: iso(w.reset_at),
      })),
    }],
  };
}

async function codexCachePath(): Promise<string> {
  return (await import("../../TOOLS/CodexUsage.ts")).cachePath();
}

export function buildSummary(accounts: any = buildAccounts()) {
  const cost = lastLine<any>(ANTHROPIC_COST);
  const days = readDaily();
  const today = daysAgo(0);
  const weekCut = daysAgo(7);
  const monthCut = daysAgo(30);
  // The gauges follow the ACTIVE account's live row when the per-account state has one;
  // the CostTracker ledger is the fallback (it lags a /login by up to a poll cycle).
  const active = activeRow(accounts);
  return {
    ts: active?.fetched_at ?? cost?.ts ?? null,
    subscription: {
      fiveHourPct: active?.five_hour?.pct ?? cost?.subscription?.five_hour_pct ?? null,
      sevenDayPct: active?.seven_day?.pct ?? cost?.subscription?.seven_day_pct ?? null,
    },
    monthUsedUsd: cost?.api_spend?.month_used_usd ?? null,
    monthUsedSource: cost?.api_spend?.source ?? null,
    today: round2(sumDays(days.filter((d) => d.date === today))),
    week: round2(sumDays(days.filter((d) => d.date >= weekCut))),
    month: round2(sumDays(days.filter((d) => d.date >= monthCut))),
    hasDaily: days.length > 0,
    daysTracked: days.length,
    ...(!active && usageNeverSetUp() ? { configured: false, reason: USAGE_UNSET_REASON } : {}),
  };
}

const USAGE_UNSET_REASON = "Usage is not tracked yet: no daily rollup and no cost ledger have been written on this install.";

/** Neither the daily rollup nor the cost ledger was ever written: usage tracking was never set up (Pulse ISA F67). */
export function usageNeverSetUp(): boolean {
  return !existsSync(usageDailyPath()) && !existsSync(ANTHROPIC_COST);
}

const OVERAGE_UNSET_REASON = "The emergency API lane has never been used here: no overage call has been logged.";

/** No overage ledger and no summary: the emergency lane was never used (Pulse ISA F67). */
export function overageNeverUsed(): boolean {
  return !existsSync(OVERAGE_LEDGER) && !existsSync(OVERAGE_SUMMARY);
}

function buildTrend(range: string) {
  const days = readDaily();
  if (range === "monthly") {
    const buckets = new Map<string, Totals>();
    for (const d of days) {
      const k = d.date.slice(0, 7); // YYYY-MM
      const b = buckets.get(k) ?? { ...ZERO };
      b.totalTokens += d.totalTokens || 0; b.costUsd += d.costUsd || 0; b.messages += d.messages || 0;
      buckets.set(k, b);
    }
    const points = [...buckets.entries()].sort().slice(-12).map(([label, t]) => ({ label, ...round2(t) }));
    return { range, points };
  }
  if (range === "weekly") {
    const buckets = new Map<string, Totals>();
    for (const d of days) {
      const k = isoWeek(d.date);
      const b = buckets.get(k) ?? { ...ZERO };
      b.totalTokens += d.totalTokens || 0; b.costUsd += d.costUsd || 0; b.messages += d.messages || 0;
      buckets.set(k, b);
    }
    const points = [...buckets.entries()].sort().slice(-12).map(([label, t]) => ({ label, ...round2(t) }));
    return { range, points };
  }
  // daily — last 30 days present in the store
  const points = days.slice(-30).map((d) => ({
    label: d.date,
    totalTokens: d.totalTokens || 0,
    costUsd: Math.round((d.costUsd || 0) * 100) / 100,
    messages: d.messages || 0,
  }));
  return { range: "daily", points };
}

function buildModels(windowArg: string) {
  const days = readDaily();
  const scoped = windowArg === "all" ? days : days.filter((d) => d.date >= daysAgo(30));
  const agg = new Map<string, ModelAgg>();
  for (const d of scoped) {
    for (const [model, m] of Object.entries(d.models || {})) {
      const cur = agg.get(model) ?? { messages: 0, totalTokens: 0, costUsd: 0 };
      cur.messages += m.messages || 0;
      cur.totalTokens += m.totalTokens || 0;
      cur.costUsd += m.costUsd || 0;
      agg.set(model, cur);
    }
  }
  const totalMsgs = [...agg.values()].reduce((s, m) => s + m.messages, 0) || 1;
  const models = [...agg.entries()]
    .map(([model, m]) => ({
      model,
      messages: m.messages,
      totalTokens: m.totalTokens,
      costUsd: Math.round(m.costUsd * 100) / 100,
      pct: Math.round((m.messages / totalMsgs) * 1000) / 10,
    }))
    .sort((a, b) => b.messages - a.messages);
  return { window: windowArg === "all" ? "all" : "30d", models };
}

// ── Module contract ──────────────────────────────────────────────────────────

export async function start(): Promise<void> {
  state.running = true;
  void pollAccounts();
  void pollCodex();
  accountsTimer = setInterval(async () => {
    await pollAccounts();
    await pollCodex();
    await afterAccountsPoll();
  }, ACCOUNTS_POLL_MS);
  console.log(`[${MODULE_NAME}] started`);
}
export async function stop(): Promise<void> {
  state.running = false;
  if (accountsTimer) { clearInterval(accountsTimer); accountsTimer = null; }
}
export function healthStatus(running: boolean, failing: boolean): string {
  return !running ? "stopped" : failing ? "degraded" : "healthy";
}
export function health(): { status: string; details?: Record<string, unknown> } {
  const failing = Object.keys(pollFailures).length > 0;
  return {
    status: healthStatus(state.running, failing),
    details: { hasDaily: existsSync(USAGE_DAILY), ...(failing ? { pollFailures } : {}) },
  };
}
/**
 * These answers carry account emails, organization and plan, spend and recent sessions, so this
 * door checks its caller itself (lib/module-caller.ts), the same check pulse.ts runs ahead of
 * routing: a process on this Mac or one of the principal's tailnet devices with the principal's
 * identity, and a loopback or own Host. `peerAddress` is the socket's remote address; with LAN
 * access on, a request whose address is unknown is refused.
 */
export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (pathname !== "/api/usage" && !pathname.startsWith("/api/usage/")) return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  const url = new URL(req.url);
  const sub = pathname.replace(/^\/api\/usage/, "") || "/";
  try {
    if (sub === "/" || sub === "/summary") return Response.json(buildSummary());
    const unset = usageNeverSetUp() ? { configured: false, reason: USAGE_UNSET_REASON } : {};
    if (sub === "/trend") return Response.json({ ...buildTrend(url.searchParams.get("range") || "daily"), ...unset });
    if (sub === "/models") return Response.json({ ...buildModels(url.searchParams.get("window") || "30"), ...unset });
    if (sub === "/overage") return Response.json({ ...buildOverageSummary(), ...(overageNeverUsed() ? { configured: false, reason: OVERAGE_UNSET_REASON } : {}) });
    if (sub === "/accounts") return Response.json(await buildAccountsWithLogin());
    if (sub === "/codex") return Response.json(buildCodexAll(await codexCachePath(), codexRegistry()));
    if (sub === "/status" || sub === "/health") return Response.json(health());
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 500 });
  }
  return null;
}
