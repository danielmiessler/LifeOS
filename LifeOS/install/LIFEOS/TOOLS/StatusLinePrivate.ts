/**
 * StatusLinePrivate — the optional account-pool extension to the statusline and status snapshot. It ships in the
 * release with the account pool (release ISA F7, 2026-11-01); the name is historical. It holds code only: account names
 * and logins live in the install's USER config and never in this file.
 *
 * The statusline core reaches it only through LIFEOS/STATUSLINE/Private.ts, which loads this file when it exists and
 * otherwise lets the statusline draw its generic rows. Everything that names the pool, the subscription router, the
 * served map or the "via SubRouter" transport lives here or in the modules it imports (StatusLinePool.ts,
 * PoolServed.ts), so the core statusline files carry none of it. The shape this module exports is the `PrivateExtension`
 * interface in Private.ts; a change here that breaks that shape fails the statusline tests loudly.
 *
 * Read-only except saveStdin, which keeps the last real pool stdin for a maintainer replay helper.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "./Invariant.ts";
import { obfuscation } from "./Obfuscate.ts";
import { readView, SHUT } from "./SubrouterView.ts";
import { accountsFile, liveFile, readServedMap, servedFile } from "./PoolServed.ts";
import {
  activeSlug as poolActiveSlug, chipData as poolChipData, outOfPool, paymentLabel, poolRegistry, poolRows, readLogin, renderSection,
  resolvePoolUrl, withRelay, type CodexCache, type CreditCacheInput, type DeskInput, type PoolRow as PoolAccountRow, type LocalHostsInput, type FleetInput, type AntigravityQuotaInput, type PoolSources } from "./StatusLinePool.ts";
import { mtime, readJson } from "../STATUSLINE/Cache.ts";
import { googleSpend } from "./StatusLineMoney.ts";
import { monthKey } from "./Overage.ts";
import { lifeosPath } from "./Paths.ts";

const obs = (f: string) => lifeosPath("MEMORY", "OBSERVABILITY", f);

export type PayKind = "POOL" | "API" | "DIRECT";

/** The full payment label the pool session draws where it has room; the short form is the kind itself ("POOL"). */
export const PAYMENT_TITLE = "SUBSCRIPTION POOL";

/** API, DIRECT, or POOL when the process's base URL is the local pool proxy. */
export function paymentKind(env: Record<string, string | undefined>): PayKind {
  const label = paymentLabel(env, resolvePoolUrl(env));
  return label === "SUBSCRIPTION POOL" ? "POOL" : label;
}

export interface PaymentSectionInput {
  env: Record<string, string | undefined>;
  home: string;
  sessionId?: string;
  live: { five: number | null; week: number | null; fable: number | null };
  fiveResetAt: number | null;
  codex: unknown;
  /** The local-host cache (STATUSLINE/producers/LocalHosts.ts); the Fleet rows read what each machine has loaded from it. */
  local?: unknown;
  /** The Fleet cache (STATUSLINE/producers/LocalHosts.ts, from Fleet's check); the section draws its FL header and rows. */
  fleet?: unknown;
  /** The Antigravity quota cache (STATUSLINE/producers/AntigravityQuota.ts); the section draws its first AN row. */
  antigravity?: unknown;
  /** The Fleet machines this session is using (Fleet ISA ISC-1126), read by the status line from its own root. */
  fleetMine?: string[];
  now: number;
  cols: number;
}

/** Cache inputs shared by the status line and Pulse. The status line already has its two plan readings this frame. */
export function readPoolSources(env: Record<string, string | undefined>, now: number, plans?: Pick<PaymentSectionInput, "codex" | "antigravity">): PoolSources {
  const cache = join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "lifeos-statusline");
  const registry = poolRegistry(env.LIFEOS_ACCOUNTS_REGISTRY);
  const usage = readJson(env.LIFEOS_ACCOUNTS_FILE || accountsFile()) as { accounts?: unknown } | null;
  // A seat with the wrong login still belongs to its registered pool type.
  const state = Array.isArray(usage?.accounts) ? {
    accounts: usage.accounts.map((row: PoolAccountRow) =>
      row?.kind !== "team" && typeof row?.slug === "string" && registry.teamNames.has(row.slug)
        ? { ...row, kind: "team", org: registry.teamNames.get(row.slug), status: row.kind === "personal" && row.status === "ok" ? "wrong-org" : row.status }
        : row),
  } : usage;
  return {
    ...registry,
    state: withRelay(state, readJson(env.LIFEOS_POOL_LIVE_FILE || liveFile()) as never, now),
    credits: readJson(env.LIFEOS_POOL_CREDITS_FILE || obs("subrouter-credits.json")) as CreditCacheInput | null,
    codex: (plans ? plans.codex : readJson(env.LIFEOS_CODEX_USAGE_CACHE || join(cache, "codex-usage.json"))) as CodexCache | null,
    antigravity: (plans ? plans.antigravity : readJson(join(cache, "antigravity-quota.json"))) as AntigravityQuotaInput | null,
  };
}

/** The payment kind and the per-account chip rows for a direct or pool session (the statusline's payment()). */
export function paymentSection(i: PaymentSectionInput): { label: PayKind; rows: string; collapsed?: () => string } {
  const poolUrl = resolvePoolUrl(i.env);
  const label = paymentLabel(i.env, poolUrl);
  const open = readView(i.env);
  const input = {
    env: i.env, poolUrl,
    ...readPoolSources(i.env, i.now, i),
    served: label === "SUBSCRIPTION POOL" ? readServedMap(servedFile()) : null,
    login: readLogin(sessionClaudeJson(i.env, i.home)),
    local: i.local as LocalHostsInput | null,
    fleet: i.fleet as FleetInput | null,
    fleetMine: i.fleetMine,
    // SubRouter's desk switcher writes this every 15 s while it is on (SubRouter ISA F12, ISC-170).
    desk: readJson(i.env.LIFEOS_POOL_DESK_FILE || obs("subrouter-desk.json")) as DeskInput | null,
    google: googleSpend(i.env.LIFEOS_BUDGET_FLOORS || obs("budget-floors.json"), i.env.LIFEOS_VENDOR_COSTS || obs("vendor-costs.jsonl"), monthKey(new Date(i.now))),
    sessionId: i.sessionId,
    live: i.live,
    fiveResetAt: i.fiveResetAt,
    now: i.now,
    cols: i.cols,
    color: true,
    obfuscate: obfuscation({ env: i.env, now: i.now }).on,
    open,
  };
  const text = (rows: string[]): string => rows.join("\n").replace(/\n+$/, "");
  // The open view also offers the collapsed rows, built only if the status line asks (the open rows do not fit the pane).
  let shut: string | undefined;
  const collapsed = open.claude || open.team || open.api || open.fleet ? (): string => (shut ??= text(renderSection({ ...input, open: SHUT }).rows)) : undefined;
  return { label: label === "SUBSCRIPTION POOL" ? "POOL" : label, rows: text(renderSection(input).rows), ...(collapsed !== undefined ? { collapsed } : {}) };
}

/**
 * The last real pool stdin, kept for the live-pool replay helper. Only a session whose transcript exists on disk
 * counts, so test fixtures never overwrite it. Session metadata only; owner-only file.
 */
export function saveStdin(s: { label: string; transcript: string; env: Record<string, string | undefined>; cacheRoot: string; rawInput: string }): void {
  if (s.label !== "POOL" || s.transcript === "" || mtime(s.transcript) === 0) return;
  try { if (!statSync(s.transcript).isFile()) return; } catch { return; }
  const file = s.env.LIFEOS_POOL_STDIN_FILE || join(s.cacheRoot, "pool-stdin.json");
  invariant(file.length > 0, "the pool stdin file has a path");
  const temp = `${file}.tmp.${process.pid}`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(temp, s.rawInput, { mode: 0o600 });
  renameSync(temp, file);
}

// ── The money row ───────────────────────────────────────────────────────────

function readJsonFile<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

/** This session's own .claude.json: a SubRouter slot session keeps its login identity in its config home
 *  (CLAUDE_CONFIG_DIR), so reading ~/.claude.json there marked the default login's account as this session's
 *  (2026-11-20: a slot session's arrow sat on the default login's account). LIFEOS_CLAUDE_JSON still wins, for tests. */
export function sessionClaudeJson(env: Record<string, string | undefined>, home: string): string {
  if (env.LIFEOS_CLAUDE_JSON) return env.LIFEOS_CLAUDE_JSON;
  return join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

/** What the money row needs to know about the accounts: the payment label, every pooled account, the served map, the login. */
export function moneyAccounts(env: Record<string, string | undefined>, home: string): { pay: string; accounts: PoolAccountRow[]; served: unknown; login: unknown } {
  const pay = paymentLabel(env, resolvePoolUrl(env));
  return {
    pay,
    accounts: poolRows(readJsonFile(accountsFile()), outOfPool()),
    served: pay === "SUBSCRIPTION POOL" ? readServedMap(servedFile()) : null,
    login: readLogin(sessionClaudeJson(env, home)),
  };
}

/** The account this session runs on, by the served map, then the login. */
export function activeSlug(pay: string, accounts: unknown[], served: unknown, sessionId: string | undefined, login: unknown, now: number): string | null {
  return poolActiveSlug(pay as Parameters<typeof poolActiveSlug>[0], accounts as PoolAccountRow[], served as Parameters<typeof poolActiveSlug>[2], sessionId, login as Parameters<typeof poolActiveSlug>[4], now);
}

/** One account row's windows as the money row reads them: left in the 5H and weekly windows, and the row's state. */
export function chipData(row: unknown, now: number): { left5: unknown; leftWk: unknown; state: string } {
  return poolChipData(row as PoolAccountRow, now);
}

// ── The status snapshot ─────────────────────────────────────────────────────

/** One pooled account in the pool snapshot: used percent per window (null = no reading), never a token. */
export interface PoolRow {
  slug: string;
  vendor: "claude" | "codex";
  status: string;
  active: boolean;
  fiveHour: number | null;
  weekly: number | null;
  weeklyResetsAt: string | null;
  /** Usage-limit resets held: Claude grants left plus an available weekly reset, Codex `reset_credits.available`; null when unknown or the row is not ok. */
  resets: number | null;
}
/**
 * The account pool as the status line shows it (PoolProxy F6). Capacity is the share of the readable
 * accounts' allowance still unused: the mean of (100 - used) over the rows that have a reading, so an
 * account with no reading neither adds capacity nor takes it away. "Open" means room in both windows.
 */
export interface PoolSnap {
  claude: { fiveHourLeft: number | null; weeklyLeft: number | null; open: number; readable: number; total: number; nextReset: string | null };
  /** Mean weekly use across distinct pooled Codex logins; null with none. */
  codexWeekly: number | null;
  accounts: PoolRow[];
  ageMin: number;
  stale: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const clamp = (n: number): number => Math.max(0, Math.min(100, n));
const mean = (xs: number[]): number | null => (xs.length === 0 ? null : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length));
const snapJson = (p: string): unknown => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

/** A window's used percent; a window whose reset has passed reads 0 (it has refilled). */
function usedPct(w: unknown, nowMs: number): number | null {
  const x = (w && typeof w === "object" ? w : {}) as { pct?: unknown; resets_at?: unknown };
  const pct = num(x.pct);
  if (pct === null) return null;
  const at = typeof x.resets_at === "string" ? Date.parse(x.resets_at) : NaN;
  return !Number.isNaN(at) && at <= nowMs ? 0 : clamp(pct);
}
/** A Claude row's reset count, the same rule Pulse /usage draws: grants left plus one for an available weekly reset. */
export function claudeResets(r: unknown): number | null {
  if (!r || typeof r !== "object") return null;
  const x = r as { available?: unknown; weekly?: { available?: unknown } | null };
  return (num(x.available) ?? 0) + (x.weekly?.available === true ? 1 : 0);
}

/** The pool: Claude rows from accounts-usage.json (every login, Keychain or proxy), Codex from the usage caches. */
export function poolOf(lifeosDir: string, dir: string, nowMs = Date.now()): PoolSnap | null {
  const raw = snapJson(join(lifeosDir, "MEMORY", "OBSERVABILITY", "accounts-usage.json")) as { fetched_at?: string; active_slug?: string | null; accounts?: Array<Record<string, any>> } | null;
  if (!raw || !Array.isArray(raw.accounts) || raw.accounts.length === 0) return null;
  const accounts: PoolRow[] = [];
  const five: number[] = [];
  const week: number[] = [];
  let open = 0;
  let readable = 0;
  let nextReset: string | null = null;
  const out = outOfPool(join(lifeosDir, "USER", "CONFIG", "anthropic-accounts.json"));
  for (const a of raw.accounts) {
    if (typeof a?.slug !== "string" || a.pool === false || out.has(a.slug)) continue;
    const f = a.status === "ok" ? usedPct(a.five_hour, nowMs) : null;
    const w = a.status === "ok" ? usedPct(a.seven_day, nowMs) : null;
    const resetsAt = typeof a.seven_day?.resets_at === "string" ? a.seven_day.resets_at : null;
    accounts.push({ slug: a.slug, vendor: "claude", status: String(a.status ?? "unknown"), active: raw.active_slug === a.slug, fiveHour: f, weekly: w, weeklyResetsAt: resetsAt, resets: a.status === "ok" ? claudeResets(a.resets) : null });
    if (f === null || w === null) continue;
    readable++;
    five.push(100 - f);
    week.push(100 - w);
    if (f < 100 && w < 100) open++;
    const t = resetsAt ? Date.parse(resetsAt) : NaN;
    if (!Number.isNaN(t) && t > nowMs && (nextReset === null || t < Date.parse(nextReset))) nextReset = resetsAt;
  }
  const claudeTotal = accounts.length;
  // Codex: one entry per login (email), the newest reading wins; the default cache usually repeats a slug's own.
  const byEmail = new Map<string, { slug: string; pct: number | null; fetched: number; resetsAt: string | null; resets: number | null }>();
  let files: string[] = [];
  try { files = readdirSync(dir).filter((n) => /^codex-usage(-[A-Za-z0-9_-]+)?\.json$/.test(n)).sort((x, y) => (x === "codex-usage.json" ? 1 : 0) - (y === "codex-usage.json" ? 1 : 0) || x.localeCompare(y)); } catch { /* no caches */ }
  for (const n of files) {
    const c = snapJson(join(dir, n)) as { email?: string; fetched_at?: number; windows?: Array<{ label?: string; pct?: number; reset_at?: number }>; reset_credits?: { available?: number } } | null;
    const email = typeof c?.email === "string" ? c.email.toLowerCase() : "";
    const wk = c?.windows?.find((x) => x.label === "WK");
    if (!email || !wk) continue;
    const resetsAt = num(wk.reset_at) !== null ? new Date(wk.reset_at! * 1000).toISOString() : null;
    const pct = usedPct({ pct: wk.pct, resets_at: resetsAt }, nowMs);
    const fetched = num(c?.fetched_at) ?? 0;
    const slug = n === "codex-usage.json" ? "codex" : n.replace(/^codex-usage-/, "").replace(/\.json$/, "");
    const resets = num(c?.reset_credits?.available);
    const held = byEmail.get(email);
    if (!held) byEmail.set(email, { slug, pct, fetched, resetsAt, resets });
    else if (fetched > held.fetched) byEmail.set(email, { slug: held.slug, pct, fetched, resetsAt, resets });
  }
  const codexPcts: number[] = [];
  for (const c of byEmail.values()) {
    accounts.push({ slug: c.slug, vendor: "codex", status: "ok", active: false, fiveHour: null, weekly: c.pct, weeklyResetsAt: c.resetsAt, resets: c.resets });
    if (c.pct !== null) codexPcts.push(c.pct);
  }
  const ageMin = Math.max(0, Math.round((nowMs - Date.parse(raw.fetched_at ?? "")) / 60_000));
  const known = Number.isFinite(ageMin);
  return {
    claude: { fiveHourLeft: mean(five), weeklyLeft: mean(week), open, readable, total: claudeTotal, nextReset },
    codexWeekly: mean(codexPcts),
    accounts,
    ageMin: known ? ageMin : 0,
    stale: !known || ageMin > 60,
  };
}

/** The status snapshot's pool field. */
export const accountsSnapshot = poolOf;

/** "via SubRouter" when the process carries a proxy base URL; the official API host is not a proxy. */
export function transportOf(baseUrl: string | null | undefined): "via SubRouter" | "direct" {
  const u = (baseUrl ?? "").trim();
  if (!u) return "direct";
  try { if (new URL(u).hostname === "api.anthropic.com") return "direct"; } catch { /* an odd value is still a base URL someone set */ }
  return "via SubRouter";
}

/** The pool's active row (active_slug) while the reading is under an hour old, so one email on two orgs names the right one. */
export function activeAccountSlug(lifeosDir: string, nowMs: number): string | null {
  const pool = snapJson(join(lifeosDir, "MEMORY", "OBSERVABILITY", "accounts-usage.json")) as { fetched_at?: string; active_slug?: string | null } | null;
  if (!pool || typeof pool.fetched_at !== "string") return null;
  const t = Date.parse(pool.fetched_at);
  const fresh = !Number.isNaN(t) && (nowMs - t) / 3_600_000 <= 1;
  return fresh ? pool.active_slug ?? null : null;
}
