#!/usr/bin/env bun
/**
 * AccountPool — usage across every Claude subscription account on this machine.
 *
 * Claude Code shows the usage of the one account that is logged in. This tool
 * reads every `Claude Code-credentials*` entry in the login Keychain (one per
 * CLAUDE_CONFIG_DIR that has ever logged in), asks Anthropic for each token's
 * profile and usage, and writes one state file with percentages only:
 *
 *   MEMORY/OBSERVABILITY/accounts-usage.json
 *
 * Consumers: Pulse /usage (Accounts panel), the status line (⇄ chip), /acct.
 *
 * Commands
 *   poll [--force] [--verbose]   fetch usage for every account (15-min TTL per token)
 *   status                       print the table from the state file
 *   recommend [--json]           which account has headroom, and whether to switch now
 *   login [slug]                 print the command that logs a registry account in
 *   refresh                      subrouter reload, fresh poll, sign-in commands for every pooled login that needs one (exit 3) or all clear (exit 0)
 *
 * Rules
 *   - No token ever leaves the Keychain. The state file carries emails and numbers.
 *   - The default `~/.claude` entry is READ-ONLY here; Claude Code refreshes it.
 *     Idle config-dir entries are refreshed by this tool and written back to
 *     their own entry in the same JSON shape.
 *   - Accounts are matched to registry rows by the profile email, never by
 *     config dir, so `/login` as a different account in the default dir is fine.
 *
 * Registry (USER data, never in this file): LIFEOS/USER/CONFIG/anthropic-accounts.json
 */
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { invariant } from "./Invariant.ts";
import { getClaudeDir } from "./Paths.ts";
import { principalTimezone } from "./lib/Timezone.ts";

const execFileP = promisify(execFile);

const CLAUDE_DIR = getClaudeDir();
/** LIFEOS_ACCOUNTS_REGISTRY points the CLI at a fixture registry (tests, dry runs). */
const REGISTRY = process.env.LIFEOS_ACCOUNTS_REGISTRY || join(CLAUDE_DIR, "LIFEOS", "USER", "CONFIG", "anthropic-accounts.json");
const STATE_DIR = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "OBSERVABILITY");
export const STATE_FILE = join(STATE_DIR, "accounts-usage.json");
/** The subscription router's live windows per account, from the rate-limit headers on the replies it relays. */
export const LIVE_FILE = process.env.LIFEOS_POOL_LIVE_FILE || join(STATE_DIR, "pool-live.json");
export const DEFAULT_SERVICE = "Claude Code-credentials";
const SERVICE_PREFIX = "Claude Code-credentials";
const API = "https://api.anthropic.com";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
/** Claude Code's public OAuth client id (present in the CLI binary). */
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const OAUTH_BETA = "oauth-2025-04-20";
/** Under Pulse's 15-minute poll and the status line's 15-minute stale line: a cached reading keeps its old
 *  fetched_at, so a TTL equal to the poll interval left Mac-held rows reading `--` for part of every cycle (2026-10-06). */
export const POLL_TTL_MS = 10 * 60_000;

// ── Types ────────────────────────────────────────────────────────────────────

/** `org: "team"` binds the slug to that email's team organization; absent means the personal (Max/Pro) org.
 *  `orgName` is the organization to pick in the browser at login (shown by `login <slug>`).
 *  `pool: false` keeps the account's usage readable here but takes it out of the subscription router, the status line
 *  and /board, and it is never recommended; setting it back to true (or deleting it) restores all four. */
export interface RegistryAccount { slug: string; email: string; org?: "team"; orgName?: string; pool?: boolean }
export type OrgKind = "personal" | "team";
/** Max and Pro plans are personal organizations; every other organization type is a team seat. */
export function orgKind(type: string | null | undefined): OrgKind {
  return type === "claude_max" || type === "claude_pro" ? "personal" : "team";
}
export function registryKind(a: Pick<RegistryAccount, "org">): OrgKind { return a.org === "team" ? "team" : "personal"; }
export interface Registry {
  accounts: RegistryAccount[];
  configDirRoot: string;
  switchThresholdPct: number;
  headroomDeltaPts: number;
  autoSwitch?: boolean;
}
export interface Window { pct: number | null; resets_at: string | null; active: boolean }
export interface Resets {
  /** Grant resets left, summed over unexpired grants. */
  available: number;
  total: number;
  /** A grant that can be used right now (server-judged). */
  usable_now: boolean;
  grants: { id: string; label: string; left: number; total: number; usable_now: boolean; ends_at: string | null }[];
  /** The weekly session-limit reset: whether it can be used now, and when the next one opens. */
  weekly: { available: boolean; next_available_at: string | null; per_week: number } | null;
}
export type AccountStatus = "ok" | "expired" | "needs-login" | "error" | "wrong-org";
export interface AccountUsage {
  slug: string;
  email: string;
  status: AccountStatus;
  source: "default" | "config-dir" | "none";
  service?: string;
  /** The token's organization: uuid, display name, and personal/team kind. */
  org_uuid?: string;
  org?: string;
  kind?: OrgKind;
  /** false when the registry row is out of the pool; absent otherwise. */
  pool?: false;
  tier?: string;
  five_hour?: Window;
  seven_day?: Window;
  windows?: { name: string; pct: number; resets_at: string | null; active: boolean }[];
  extra?: { enabled: boolean; used_cents: number; limit_cents: number; reached: boolean };
  /** 100 − the highest window utilization; null when no data. */
  headroom: number | null;
  /** The window that is currently binding, e.g. "5h" | "7d" | "FABLE". */
  binding?: string;
  fetched_at?: string;
  error?: string;
  /** Usage-limit resets the plan holds: promotional grants (`cedar_ember.grants[]`) plus the weekly session reset
   *  (`juniper_tide`). Read from the usage call with the CLI identity headers; the server keys eligibility on surface. */
  resets?: Resets;
  /** When the stored login ends: Anthropic ends each login about 28 days after sign-in and no refresh moves it
   *  (SubRouter ISA ISC-118). Read from the credential, never the token. */
  login_ends_at?: string;
}
export interface Recommendation {
  current: string | null;
  current_headroom: number | null;
  best: string | null;
  best_headroom: number | null;
  switch: boolean;
  reason: string;
}
export interface PoolState {
  fetched_at: string;
  active_email: string | null;
  /** The row the live ~/.claude.json is on, chosen by email + oauthAccount.organizationUuid; null when unknowable. */
  active_slug: string | null;
  accounts: AccountUsage[];
  recommendation: Recommendation;
}

export interface KeychainCreds {
  claudeAiOauth?: {
    accessToken: string; refreshToken: string; expiresAt: number;
    refreshTokenExpiresAt?: number; scopes?: string[]; subscriptionType?: string; rateLimitTier?: string;
  };
  [k: string]: unknown;
}

// ── Registry + state ─────────────────────────────────────────────────────────

export function readRegistry(path = REGISTRY): Registry {
  if (!existsSync(path)) throw new Error(`registry missing: ${path}`);
  const r = JSON.parse(readFileSync(path, "utf8")) as Registry;
  invariant(Array.isArray(r.accounts) && r.accounts.length > 0, "registry has no accounts");
  return {
    accounts: r.accounts.map(a => {
      invariant(a.org === undefined || a.org === "team", `registry row ${a.slug}: org must be "team" or absent`);
      return a;
    }),
    autoSwitch: r.autoSwitch === true,
    configDirRoot: r.configDirRoot || "~/.claude-accounts",
    switchThresholdPct: r.switchThresholdPct ?? 80,
    headroomDeltaPts: r.headroomDeltaPts ?? 25,
  };
}

export function readState(path = STATE_FILE): PoolState | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")) as PoolState; } catch { return null; }
}

function liveAccount(): { emailAddress?: string; organizationUuid?: string } | null {
  try { return JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8"))?.oauthAccount ?? null; } catch { return null; }
}
export function activeEmail(): string | null { return liveAccount()?.emailAddress ?? null; }
/** The organization the live default login is on; null when ~/.claude.json does not say. */
export function activeOrgUuid(): string | null { return liveAccount()?.organizationUuid ?? null; }

// ── Keychain ─────────────────────────────────────────────────────────────────

/** The Keychain services of SubRouter's slot homes, read from the slots directory itself. */
export function slotServices(root = join(homedir(), ".claude-slots")): string[] {
  try { return readdirSync(root).filter((d) => /^[0-9a-f]{12}$/.test(d)).map((d) => serviceForDir(join(root, d))); } catch { return []; }
}
/**
 * Linux has no Keychain: Claude Code keeps each login in `<config dir>/.credentials.json` (0600). Each store keeps the
 * service name the Keychain would give it (the default login, or serviceForDir of an account's config dir), so the
 * rest of the pool is unchanged. Only stores whose file exists are listed.
 */
export const KEYCHAIN = process.platform === "darwin";
export function linuxStores(reg: Pick<Registry, "accounts" | "configDirRoot"> | null = (() => { try { return readRegistry(); } catch { return null; } })(), home = homedir()): Map<string, string> {
  const out = new Map<string, string>();
  const add = (service: string, dir: string) => { const f = join(dir, ".credentials.json"); if (existsSync(f)) out.set(service, f); };
  add(DEFAULT_SERVICE, join(home, ".claude"));
  for (const a of reg?.accounts ?? []) {
    const dir = resolve((reg?.configDirRoot || "~/.claude-accounts").replace(/^~(?=\/|$)/, home), a.slug);
    add(serviceForDir(dir), dir);
  }
  return out;
}

export async function listServices(): Promise<string[]> {
  if (!KEYCHAIN) {
    const out = new Set(linuxStores().keys());
    for (const s of slotServices()) out.delete(s);
    return [...out];
  }
  // `security dump-keychain` without -d prints attributes only, never secrets.
  const { stdout } = await execFileP("security", ["dump-keychain"], { maxBuffer: 64 * 1024 * 1024 });
  const out = new Set<string>();
  for (const m of stdout.matchAll(/"svce"<blob>="([^"]+)"/g)) {
    if (m[1].startsWith(SERVICE_PREFIX)) out.add(m[1]);
  }
  // A SubRouter slot (~/.claude-slots/<id>) holds an access-only copy of a pooled login; the pool reads each account
  // from its own entry, so a slot copy is never read, polled or counted (SubRouter ISC-191, ISC-189).
  for (const s of slotServices()) out.delete(s);
  return [...out];
}

/** Every Keychain read is bounded: a `security` call that hangs (seen 2026-11-20) would otherwise hold the pool lock and
 *  Claude Code's refresh lock with it. A read that times out reads as null, which every caller treats as unreadable. */
export const KEYCHAIN_TIMEOUT_MS = 20_000;
export async function readCreds(service: string, run: typeof execFileP = execFileP): Promise<KeychainCreds | null> {
  if (!KEYCHAIN && run === execFileP) {
    const file = linuxStores().get(service);
    try { return file ? (JSON.parse(readFileSync(file, "utf8")) as KeychainCreds) : null; } catch { return null; }
  }
  try {
    const { stdout } = await run("security", ["find-generic-password", "-s", service, "-w"], { timeout: KEYCHAIN_TIMEOUT_MS });
    return JSON.parse(String(stdout).trim()) as KeychainCreds;
  } catch { return null; }
}

export type SecuritySpawn = typeof spawn;

export function securityInput(args: string[]): string {
  invariant(args.every(a => !/[\r\n\0]/.test(a)), "keychain commands are a single line");
  return args.map(a => '"' + a.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"').join(" ") + "\n";
}

/**
 * `security -i` reads one command per line into a 4,096-byte buffer. A longer line is cut there and the cut command still
 * runs: measured 2026-11-20, a 4,210-character value was stored as its first 4,013 characters and the call failed, which
 * left an unparseable login behind (SubRouter ISA ISC-181). Claude Code's own writer has the same limit and the same way
 * round it (read from the 2.1.329 binary): a command that does not fit goes as arguments instead of on stdin.
 */
export const SECURITY_STDIN_MAX = 4_000;
export async function runSecurityInput(args: string[], spawnImpl: SecuritySpawn = spawn): Promise<void> {
  invariant(args[0] === "add-generic-password", "only credential installation uses interactive security");
  const input = securityInput(args);
  const overStdin = Buffer.byteLength(input, "utf8") > SECURITY_STDIN_MAX;
  await new Promise<void>((resolve, reject) => {
    // Over the limit the value rides in the argument list, as Claude Code does for the same item: visible to this
    // user's own process list for the length of the write, and whole. A cut value is the worse outcome.
    const child = overStdin
      ? spawnImpl("security", args, { stdio: ["ignore", "ignore", "pipe"] })
      : spawnImpl("security", ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
    let failed = false;
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("keychain write timed out")); }, 20_000);
    // Interactive security may exit zero after a command error. Never retain its output.
    child.stderr?.on("data", (chunk: Buffer) => { if (/SecKeychain|error|failed/i.test(chunk.toString())) failed = true; });
    child.on("error", () => { clearTimeout(timer); reject(new Error("keychain write failed")); });
    child.on("close", code => { clearTimeout(timer); code === 0 && !failed ? resolve() : reject(new Error("keychain write failed")); });
    if (overStdin) return;
    child.stdin?.on("error", () => { child.kill("SIGKILL"); });
    child.stdin?.end(input);
  });
}

export async function writeCreds(service: string, creds: KeychainCreds, spawnImpl: SecuritySpawn = spawn): Promise<void> {
  invariant(service !== DEFAULT_SERVICE, "refusing to write the default keychain entry");
  invariant(creds.claudeAiOauth?.accessToken, "refusing to write creds without an access token");
  if (!KEYCHAIN && spawnImpl === spawn) {
    const file = linuxStores().get(service);
    invariant(file, "a Linux login is written only over an existing account store");
    const temp = `${file}.tmp.${process.pid}`;
    writeFileSync(temp, JSON.stringify(creds), { mode: 0o600 });
    renameSync(temp, file);
    return;
  }
  await runSecurityInput(["add-generic-password", "-U", "-a", process.env.USER || "claude", "-s", service, "-w", JSON.stringify(creds)], spawnImpl);
}

/**
 * A refresh rotates the refresh token: from the moment Anthropic answers, the new login exists only in this process until
 * it reaches the Keychain. So the response is written and read back, and written again on a failure, never refreshed a
 * second time (SubRouter ISA ISC-220). A process that dies before it lands loses that login; that gap is documented
 * (SubRouter docs/Operations.md).
 */
export const PERSIST_TRIES = 3;
export async function persistRefreshed(io: { write: (service: string, c: KeychainCreds) => Promise<void>; read: (service: string) => Promise<KeychainCreds | null> }, service: string, creds: KeychainCreds, sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms)): Promise<void> {
  invariant(service !== DEFAULT_SERVICE && creds.claudeAiOauth?.refreshToken, "a refreshed login goes to its own entry whole");
  for (let attempt = 1; ; attempt++) {
    try {
      await io.write(service, creds);
      const back = await io.read(service);
      if (JSON.stringify(back) === JSON.stringify(creds)) return;
      throw new Error("refreshed login did not read back");
    } catch (e) {
      if (attempt >= PERSIST_TRIES) throw new Error(`refreshed login not saved after ${attempt} writes: ${String(e instanceof Error ? e.message : e).slice(0, 80)}`);
      await sleep(250 * attempt);
    }
  }
}

export const LOCK_FILE = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "STATE", "accountpool.lock");
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}
export async function withPoolLock<T>(work: () => Promise<T>, opts: {
  path?: string; now?: () => number; sleep?: (ms: number) => Promise<void>; alive?: (pid: number) => boolean;
} = {}): Promise<T> {
  const path = opts.path ?? LOCK_FILE, now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? (ms => Bun.sleep(ms)), alive = opts.alive ?? pidAlive;
  const start = now();
  invariant(path.endsWith(".lock"), "pool lock path");
  mkdirSync(resolve(path, ".."), { recursive: true });
  let owned: ReturnType<typeof statSync>;
  for (;;) {
    try {
      invariant(Number.isInteger(process.pid), "lock owner pid");
      const fd = openSync(path, "wx", 0o600);
      try { writeFileSync(fd, String(process.pid)); owned = statSync(path); } finally { closeSync(fd); }
      break;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    try {
      const before = statSync(path), pid = Number(readFileSync(path, "utf8"));
      if (Number.isInteger(pid) && pid > 1 && !alive(pid) && statSync(path).ino === before.ino) {
        invariant(!alive(pid), "stale lock owner is dead"); unlinkSync(path); continue;
      }
    } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
    if (now() - start >= 30_000) throw new Error("account pool lock busy after 30 s");
    await sleep(Math.min(100, 30_000 - (now() - start)));
  }
  try { return await work(); } finally {
    invariant(statSync(path).ino === owned!.ino, "release only our lock"); unlinkSync(path);
  }
}

// ── Anthropic OAuth calls ────────────────────────────────────────────────────

export async function oauthGet(path: string, token: string): Promise<{ ok: boolean; status: number; body: any }> {
  const res = await fetch(`${API}${path}`, {
    // The CLI identity headers: without them the server answers the reset blocks with ineligible_reason "surface".
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": OAUTH_BETA, "Content-Type": "application/json", "User-Agent": "claude-cli/2.1.280 (external, cli)", "x-app": "cli" },
    signal: AbortSignal.timeout(8000),
  });
  let body: any = null;
  try { body = await res.json(); } catch { body = null; }
  return { ok: res.ok, status: res.status, body };
}

export async function refreshCreds(creds: KeychainCreds): Promise<KeychainCreds> {
  const o = creds.claudeAiOauth!;
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: o.refreshToken, client_id: CLIENT_ID }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j: any = await res.json();
  invariant(typeof j.access_token === "string", "refresh response has no access_token");
  return {
    ...creds,
    claudeAiOauth: {
      ...o,
      accessToken: j.access_token,
      refreshToken: typeof j.refresh_token === "string" ? j.refresh_token : o.refreshToken,
      expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000,
      scopes: typeof j.scope === "string" ? j.scope.split(" ") : o.scopes,
    },
  };
}

// ── Usage parsing ────────────────────────────────────────────────────────────

function win(u: any, kind: string, limits: any[]): Window {
  const lim = limits.find((l) => l?.kind === kind);
  return {
    pct: u?.utilization ?? (lim?.percent ?? null),
    resets_at: u?.resets_at ?? lim?.resets_at ?? null,
    active: Boolean(lim?.is_active),
  };
}

export function parseUsage(body: any): Pick<AccountUsage, "five_hour" | "seven_day" | "windows" | "extra" | "headroom" | "binding"> {
  const limits: any[] = Array.isArray(body?.limits) ? body.limits : [];
  const five_hour = win(body?.five_hour, "session", limits);
  const seven_day = win(body?.seven_day, "weekly_all", limits);
  const windows = limits
    .filter((l) => l?.scope?.model?.display_name)
    .map((l) => ({ name: String(l.scope.model.display_name).toUpperCase(), pct: Number(l.percent ?? 0), resets_at: l.resets_at ?? null, active: Boolean(l.is_active) }));
  for (const [k, name] of [["seven_day_opus", "OPUS"], ["seven_day_sonnet", "SONNET"]] as const) {
    if (body?.[k]?.utilization != null && !windows.some((w) => w.name === name)) {
      windows.push({ name, pct: Number(body[k].utilization), resets_at: body[k].resets_at ?? null, active: false });
    }
  }
  const extra = body?.extra_usage
    ? { enabled: Boolean(body.extra_usage.is_enabled), used_cents: Math.round(Number(body.extra_usage.used_credits ?? 0)), limit_cents: Math.round(Number(body.extra_usage.monthly_limit ?? 0)), reached: Boolean(body.extra_usage.spend_limit_reached) }
    : undefined;
  return { five_hour, seven_day, windows, extra, ...tightest(five_hour, seven_day, windows) };
}

/** Headroom is measured against the tightest window, per-model windows included. */
function tightest(five_hour: Window | undefined, seven_day: Window | undefined, windows: { name: string; pct: number }[] | undefined): Pick<AccountUsage, "headroom" | "binding"> {
  const candidates: { name: string; pct: number }[] = [];
  if (five_hour?.pct != null) candidates.push({ name: "5h", pct: five_hour.pct });
  if (seven_day?.pct != null) candidates.push({ name: "7d", pct: seven_day.pct });
  for (const w of windows ?? []) candidates.push({ name: w.name, pct: w.pct });
  const top = candidates.sort((a, b) => b.pct - a.pct)[0];
  return { headroom: top ? Math.max(0, Math.round(100 - top.pct)) : null, binding: top?.name };
}

export interface LiveWindow { pct: number; resets_at: string | null; at: number }
export interface LiveReading { five?: LiveWindow | null; week?: LiveWindow | null }

/** Lays a subscription-router relay reading over a row when its weekly window is under POLL_TTL_MS old and newer than the
 *  row's own reading (ISC-49); true when it did. The weekly window is the reading: Anthropic stopped reporting the 5-hour
 *  window (2026-11-21), so it rides along only when the reading carries a fresh one, and fetched_at is the older of the
 *  windows taken. Requiring both refused every reading from then on (ISC-232). A reading with no reset time keeps the row's own. */
export function overlayLive(row: AccountUsage, live: LiveReading | null | undefined, now: number): boolean {
  const since = row.fetched_at ? Date.parse(row.fetched_at) : 0;
  const take = (w: LiveWindow | null | undefined) =>
    w && Number.isFinite(w.pct) && Number.isFinite(w.at) && now - w.at < POLL_TTL_MS && w.at > since ? w : null;
  const five = take(live?.five), week = take(live?.week);
  if (!week) return false;
  if (five) row.five_hour = { pct: Math.round(five.pct), resets_at: five.resets_at ?? row.five_hour?.resets_at ?? null, active: row.five_hour?.active ?? false };
  row.seven_day = { pct: Math.round(week.pct), resets_at: week.resets_at ?? row.seven_day?.resets_at ?? null, active: row.seven_day?.active ?? false };
  Object.assign(row, tightest(row.five_hour, row.seven_day, row.windows), { fetched_at: new Date(five ? Math.min(five.at, week.at) : week.at).toISOString() });
  return true;
}

function readLive(): Record<string, LiveReading> {
  try {
    const j = JSON.parse(readFileSync(LIVE_FILE, "utf8"));
    return j && typeof j.accounts === "object" && j.accounts ? j.accounts : {};
  } catch { return {}; }
}

// ── Recommendation ───────────────────────────────────────────────────────────

/** The reset blocks of a usage payload → one Resets row; null when the payload carries neither block. */
export function parseResets(body: any): Resets | null {
  const ce = body?.cedar_ember, jt = body?.juniper_tide;
  if (!ce && !jt) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const grants = (Array.isArray(ce?.grants) ? ce.grants : []).map((g: any) => ({
    id: String(g?.id ?? ""), label: String(g?.label ?? ""), left: n(g?.resets_left), total: n(g?.resets_total),
    usable_now: g?.usable_now === true && g?.paused !== true, ends_at: typeof g?.ends_at === "string" ? g.ends_at : null,
  }));
  return {
    available: grants.reduce((t: number, g: { left: number }) => t + g.left, 0),
    total: grants.reduce((t: number, g: { total: number }) => t + g.total, 0),
    usable_now: grants.some((g: { usable_now: boolean; left: number }) => g.usable_now && g.left > 0),
    grants,
    weekly: jt && typeof jt === "object"
      ? { available: jt.available === true, next_available_at: typeof jt.next_available_at === "string" ? jt.next_available_at : null, per_week: n(jt.resets_per_week) || 1 }
      : null,
  };
}

/** `activeSlug` names the active ROW (one email can hold a personal and a team row). Candidates are live
 *  personal rows other than the active one; team seats and wrong-org rows are never named best. */
export function recommend(accounts: AccountUsage[], activeSlug: string | null, reg: Pick<Registry, "switchThresholdPct" | "headroomDeltaPts">): Recommendation {
  const live = accounts.filter((a) => a.status === "ok" && a.headroom != null && a.kind !== "team" && a.pool !== false);
  const cur = activeSlug == null ? null : accounts.find((a) => a.slug === activeSlug) ?? null;
  const others = live.filter((a) => a.slug !== activeSlug).sort((a, b) => (b.headroom ?? 0) - (a.headroom ?? 0));
  const best = others[0] ?? null;
  const base: Recommendation = {
    current: cur?.slug ?? null, current_headroom: cur?.headroom ?? null,
    best: best?.slug ?? null, best_headroom: best?.headroom ?? null, switch: false, reason: "",
  };
  if (!best) return { ...base, reason: cur ? "no other account has live data" : "no live account data" };
  if (activeSlug == null) return { ...base, reason: `active account row unknown; ${best.slug} has ${best.headroom}% headroom` };
  if (!cur || cur.headroom == null) return { ...base, reason: `current account unknown; ${best.slug} has ${best.headroom}% headroom` };
  const curUsed = 100 - cur.headroom;
  if (curUsed >= reg.switchThresholdPct && (best.headroom ?? 0) - cur.headroom >= reg.headroomDeltaPts) {
    return { ...base, switch: true, reason: `${cur.slug} ${cur.binding} at ${curUsed}%; ${best.slug} has ${best.headroom}% headroom` };
  }
  if (curUsed >= reg.switchThresholdPct) {
    return { ...base, reason: `${cur.slug} at ${curUsed}% but ${best.slug} is not much better (${best.headroom}% headroom)` };
  }
  return { ...base, reason: `${cur.slug} has ${cur.headroom}% headroom; stay` };
}

// ── Poll ─────────────────────────────────────────────────────────────────────

const REDACT = /"(accessToken|refreshToken|access_token|refresh_token)"/;

export function assertNoSecrets(json: string): void {
  invariant(!REDACT.test(json), "state file must never carry a token");
  invariant(!/sk-ant-/.test(json), "state file must never carry a token");
}

function writeState(state: PoolState): void {
  const json = JSON.stringify(state, null, 2);
  assertNoSecrets(json);
  invariant(state.accounts.every(a => typeof a.email === "string"), "usage rows have identities");
  mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp.${process.pid}`;
  invariant(!REDACT.test(json), "public usage only");
  writeFileSync(tmp, json, { mode: 0o600 });
  invariant(existsSync(tmp), "usage write completed");
  renameSync(tmp, STATE_FILE);
}

function carry(row: AccountUsage, from: AccountUsage): void {
  Object.assign(row, {
    five_hour: from.five_hour, seven_day: from.seven_day, windows: from.windows, extra: from.extra, resets: from.resets,
    headroom: from.headroom, binding: from.binding, fetched_at: from.fetched_at,
  });
}

export interface PollIO {
  registry: () => Registry; previous: () => PoolState | null; active: () => string | null;
  services: typeof listServices; read: typeof readCreds; refresh: typeof refreshCreds;
  write: typeof writeCreds; get: typeof oauthGet; save: (state: PoolState) => void;
  /** A store's identity from its own .claude.json: an email, or the email with its organization uuid. */
  identity: (service: string, reg: Registry) => string | Identity | null;
  /** The live default login's organization uuid (~/.claude.json oauthAccount.organizationUuid). */
  activeOrg?: () => string | null;
  /** The status line's own /api/oauth/usage body for the default login, with when it was fetched (epoch ms). */
  sessionUsage?: () => { body: any; at: number } | null;
  /** The subscription router's relay readings by slug (LIVE_FILE). */
  relayUsage?: () => Record<string, LiveReading>;
  /** Hands the default login's fresh /api/oauth/usage body to the status line's cache (SubRouter ISC-189). */
  shareUsage?: (body: unknown, now: number) => void;
  /** True for a service SubRouter holds a refreshed login for that has not reached the Keychain yet: the stored copy then
   *  carries a spent refresh token, so this poll never refreshes it (SubRouter ISA ISC-220). */
  held?: (service: string) => boolean;
  /** Takes a refreshed login this poll could not save, with the refresh token it spent; true once taken. SubRouter's
   *  credential store holds, serves and lands it like its own refresh (ISC-220). Absent, or false, the poll holds it. */
  hold?: (service: string, creds: KeychainCreds, spentRefreshToken: string) => boolean;
}
export interface Identity { email: string; org_uuid: string | null }

function accountDir(reg: Registry, slug: string): string {
  return resolve(reg.configDirRoot.replace(/^~(?=\/|$)/, homedir()), slug);
}

/** One registry row per store; every other entry resolves by email and org kind. */
export function storeSlug(service: string, reg: Registry): string | null {
  for (const a of reg.accounts) if (service === serviceForDir(accountDir(reg, a.slug))) return a.slug;
  return null;
}
function storedIdentity(service: string, reg: Registry): Identity | null {
  for (const a of reg.accounts) {
    const dir = accountDir(reg, a.slug);
    if (service !== serviceForDir(dir)) continue;
    try {
      const o = JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8"))?.oauthAccount;
      return typeof o?.emailAddress === "string" ? { email: o.emailAddress, org_uuid: typeof o.organizationUuid === "string" ? o.organizationUuid : null } : null;
    } catch { return null; }
  }
  return null;
}
export function serviceForDir(dir: string): string {
  return DEFAULT_SERVICE + "-" + new Bun.CryptoHasher("sha256").update(resolve(dir)).digest("hex").slice(0, 8);
}
/** The pool publishes the default login's usage for the status line to avoid duplicate requests on the same
 *  rate-limited token. The status line fetches only when the pool has stopped (ISC-189). */
export function writeStatusLineUsage(body: unknown, now: number): void {
  invariant(typeof body === "object" && body !== null && "five_hour" in body, "only a real usage payload reaches the status line cache");
  const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "lifeos-statusline");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "usage.json"), tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...(body as object), fetched_at: Math.floor(now / 1000) }, null, 2) + "\n");
  renameSync(tmp, file);
}
/** The status line caches the same usage call for the default login (LIFEOS_StatusLine.sh USAGE_CACHE, fetched_at in epoch seconds). */
export function statusLineUsage(): { body: any; at: number } | null {
  try {
    const file = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "lifeos-statusline", "usage.json");
    const body = JSON.parse(readFileSync(file, "utf8"));
    return typeof body?.fetched_at === "number" && body.five_hour !== undefined ? { body, at: body.fetched_at * 1000 } : null;
  } catch { return null; }
}
const pollIO: PollIO = { registry: readRegistry, previous: readState, active: activeEmail, services: listServices, read: readCreds, refresh: refreshCreds, write: writeCreds, get: oauthGet, save: writeState, identity: storedIdentity, activeOrg: activeOrgUuid, sessionUsage: statusLineUsage, relayUsage: readLive, shareUsage: writeStatusLineUsage };
/** `held` and `hold` are SubRouter's (PollIO): the poll SubRouter runs in its own process leaves the logins it holds to it,
 *  and hands it any refreshed login it could not save. */
export async function poll(opts: { force?: boolean; verbose?: boolean; held?: PollIO["held"]; hold?: PollIO["hold"] } = {}): Promise<PoolState> {
  return withPoolLock(() => {
    // A switch journal, or F13's detach and restore journal beside it (AccountSwitch deskJournalPath), means a login is
    // between entries.
    const state = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "STATE");
    if (["account-switch.journal.json", "account-switch-desk.journal.json"].some((n) => existsSync(join(state, n)))) throw new Error("unfinished switch; run AccountSwitch.ts --status");
    return pollInsideLock(opts, { ...pollIO, ...(opts.held ? { held: opts.held } : {}), ...(opts.hold ? { hold: opts.hold } : {}) });
  });
}
/**
 * Whether this poll may refresh a config-dir entry now, decided on a fresh read of the default item and the identity claim
 * (SubRouter ISA F13, ISC-220), never on a sample taken before the poll's network calls. "default": Claude Code owns the
 * grant, because the default item holds a full login with this refresh token or the claim names this account while the
 * default item is full (the entry is a mirror). "suspended": the default item does not read and the claim names this
 * account, so it may hold the same grant, or SubRouter holds a refreshed login for `service` that has not landed yet.
 * "own": the entry is its account's one refreshable copy.
 */
export async function refreshAuthority(io: Pick<PollIO, "read" | "active" | "activeOrg" | "held">, services: string[], email: string, orgUuid: string | null, refreshToken: string | undefined, service?: string): Promise<"own" | "default" | "suspended"> {
  if (service !== undefined && io.held?.(service)) return "suspended";
  const claim = io.active(), claimOrg = io.activeOrg?.() ?? null;
  const claimed = email === claim && (orgUuid == null || claimOrg == null || orgUuid === claimOrg);
  if (!services.includes(DEFAULT_SERVICE)) return "own";
  const d = (await io.read(DEFAULT_SERVICE))?.claudeAiOauth;
  if (!d?.accessToken) return claimed ? "suspended" : "own";
  if (!d.refreshToken) return "own";
  return d.refreshToken === refreshToken || claimed ? "default" : "own";
}
/** Refreshed logins this process could not save and no holder took (PollIO.hold), by Keychain service, with a fingerprint
 *  of the refresh token they spent. The rotated login exists only here until it lands, so it is served, landed before
 *  anything else touches its entry, and never refreshed again while it waits, as SubRouter's CredStore holds its own
 *  (ISC-220). A process that ends first loses it; that gap is documented (SubRouter docs/Operations.md). */
const unsavedRefreshes = new Map<string, { creds: KeychainCreds; spent: string }>();
const tokenPrint = (t: string): string => new Bun.CryptoHasher("sha256").update(t).digest("hex").slice(0, 16);
/** The login to use for `service` when one is held for it, landed first while the entry still holds the refresh token it
 *  spent; null when none is held, or the entry holds a newer login (a sign-in since), which wins. An entry that did not
 *  read, or a write that fails again, keeps it held and served. */
async function landUnsaved(io: Pick<PollIO, "read" | "write">, service: string, stored: KeychainCreds | null): Promise<KeychainCreds | null> {
  const h = unsavedRefreshes.get(service);
  if (!h) return null;
  const rt = stored?.claudeAiOauth?.refreshToken;
  if (!rt) return h.creds;
  if (rt === h.creds.claudeAiOauth?.refreshToken) { unsavedRefreshes.delete(service); return stored; }
  if (tokenPrint(rt) !== h.spent) { unsavedRefreshes.delete(service); return null; }
  try { await persistRefreshed(io, service, h.creds); unsavedRefreshes.delete(service); } catch { /* still held, and served */ }
  return h.creds;
}
export async function pollInsideLock(opts: { force?: boolean; verbose?: boolean } = {}, io: PollIO = pollIO): Promise<PoolState> {
  const reg = io.registry();
  const prev = io.previous();
  const active = io.active();
  const activeOrg = io.activeOrg?.() ?? null;
  const relay = io.relayUsage?.() ?? {};
  const now = Date.now();
  const log = (s: string) => { if (opts.verbose) console.error(`[AccountPool] ${s}`); };

  // Read the default slot last so an account's own login takes precedence over its duplicate.
  const services = (await io.services()).sort((a, b) => Number(a === DEFAULT_SERVICE) - Number(b === DEFAULT_SERVICE));
  log(`keychain entries: ${services.length}`);
  // One row per credential identity: email + organization. An OAuth token is bound to one org, so one
  // email in a personal and a team org is two usage pools and two rows.
  const byKey = new Map<string, AccountUsage>();
  // If a Keychain entry could not be read, missing accounts may still be signed in. Report them as unverified.
  let unread = 0;

  for (const service of services) {
    const isDefault = service === DEFAULT_SERVICE;
    let creds = await io.read(service);
    creds = (await landUnsaved(io, service, creds)) ?? creds;
    if (creds == null) { unread++; log(`${service}: unreadable`); continue; }
    const o = creds.claudeAiOauth;
    if (!o?.accessToken) { log(`${service}: no oauth block`); continue; }

    // Resolve and dedupe identity before anyone may refresh this credential.
    const profile = await io.get("/api/oauth/profile", o.accessToken);
    const stored = isDefault ? (active ? { email: active, org_uuid: activeOrg } : null) : identityOf(io.identity(service, reg));
    let orgInfo: any = profile.ok && profile.body?.organization && typeof profile.body.organization === "object" ? profile.body.organization : null;
    let email: string | null = profile.ok ? profile.body?.account?.email ?? null : null;
    let orgUuid: string | null = typeof orgInfo?.uuid === "string" ? orgInfo.uuid : null;
    if (!email) { email = stored?.email ?? null; orgUuid = stored?.org_uuid ?? null; }
    else if (!orgUuid && stored?.email === email) orgUuid = stored.org_uuid;
    if (!email) { log(service + ": identity unavailable"); continue; }
    const key = `${email}\u0000${orgUuid ?? "?"}`;
    const live = o.expiresAt > now + 60_000;
    const existing = byKey.get(key);
    // A second entry for one identity is never refreshed; it is read only when its token is live and the first row is not ok.
    if (existing && (existing.status === "ok" || !live)) { log(service + ": duplicate"); continue; }
    // The live default login's account, on any entry. An unknown org counts as the same identity.
    const isActive = email === active && (orgUuid == null || activeOrg == null || orgUuid === activeOrg);

    // Refresh idle (non-default) entries; the default one belongs to Claude Code.
    let status: AccountStatus = "ok";
    let error: string | undefined;
    if (!live) {
      if (isDefault) { status = "expired"; error = undefined; }
      else if (o.refreshTokenExpiresAt && o.refreshTokenExpiresAt <= now) { status = "needs-login"; error = undefined; }
      else {
        // SubRouter F13: who owns this grant is read now, after this loop's network calls, not before them.
        const held = (s: string) => unsavedRefreshes.has(s) || !!io.held?.(s);
        const owner = await refreshAuthority({ ...io, held }, services, email, orgUuid, o.refreshToken, service);
        // A config-dir copy of a full default login is a mirror: Claude Code owns its refresh.
        if (owner === "default") { log(service + ": mirror"); continue; }
        if (owner === "suspended") { status = "expired"; error = held(service) ? "refresh suspended: a newer login is held for it" : "refresh suspended: the default login did not read"; log(`${service}: refresh suspended`); }
        else {
          let refreshed: KeychainCreds | null = null;
          try { refreshed = await io.refresh(creds!); }
          catch (e) { status = "needs-login"; error = String(e).match(/HTTP \d{3}/)?.[0]; }
          if (refreshed) {
            try { await persistRefreshed(io, service, refreshed); log(`${service}: refreshed`); }
            catch (e) {
              // The refresh token it came from is spent, so the rotated login is never dropped: SubRouter's holder takes it,
              // or this process holds it and lands it at its next poll (review 4, item 1).
              invariant(o.refreshToken, "a refresh spends a refresh token");
              if (!io.hold?.(service, refreshed, o.refreshToken)) unsavedRefreshes.set(service, { creds: refreshed, spent: tokenPrint(o.refreshToken) });
              error = "refreshed login held, not yet saved";
              log(`${service}: ${String(e).slice(0, 120)}`);
            }
            creds = refreshed;
          }
        }
      }
    }
    const token = creds!.claudeAiOauth!.accessToken;

    if (status === "ok") {
      const p = await io.get("/api/oauth/profile", token);
      if (!p.ok) { status = p.status === 401 ? "needs-login" : "error"; error = "HTTP " + p.status; }
      else if (p.body?.account?.email !== email) { status = "error"; }
      else if (!orgInfo && p.body?.organization && typeof p.body.organization === "object") orgInfo = p.body.organization;
    }
    const kind: OrgKind | undefined = orgInfo ? orgKind(orgInfo.organization_type ?? orgInfo.type) : undefined;
    const regRow = registryRow(reg, service, email, kind);
    const row: AccountUsage = {
      slug: regRow?.slug ?? (kind === "team" ? `${email} (team)` : email),
      email, status, source: isDefault ? "default" : "config-dir", service,
      org_uuid: typeof orgInfo?.uuid === "string" ? orgInfo.uuid : orgUuid ?? undefined,
      org: typeof orgInfo?.name === "string" ? orgInfo.name : undefined, kind: kind ?? (regRow ? registryKind(regRow) : undefined),
      tier: creds!.claudeAiOauth!.rateLimitTier, headroom: null, error,
      ...loginEnd(creds!.claudeAiOauth!.refreshTokenExpiresAt),
    };

    // Usage — respect the TTL unless forced; reuse the previous row's numbers.
    const prevRow = prev?.accounts.find((a) => a.slug === row.slug && a.email === email);
    const fresh = prevRow?.fetched_at ? now - Date.parse(prevRow.fetched_at) < POLL_TTL_MS : false;
    if (status === "ok" && fresh && !opts.force && prevRow?.headroom != null) {
      carry(row, prevRow);
      log(`${row.slug}: cached (${Math.round((now - Date.parse(prevRow.fetched_at!)) / 1000)}s old)`);
    } else if (status === "ok") {
      let sl: { body: any; at: number } | null = null;
      const u = await io.get("/api/oauth/usage", token);
      if (u.ok && u.body?.five_hour !== undefined) {
        Object.assign(row, parseUsage(u.body), { fetched_at: new Date(now).toISOString() });
        // The active account's reading, from whichever entry it was read on (its own while the desk is detached, F13).
        if (isDefault || isActive) { try { io.shareUsage?.(u.body, now); } catch (e) { log(`status line cache write failed: ${String(e).slice(0, 120)}`); } }
        // The reset blocks only come back on the at-wall variant of the same call.
        const w = await io.get("/api/oauth/usage?at_wall=1&skip_spend=1", token);
        const resets = w.ok ? parseResets(w.body) : null;
        if (resets) row.resets = resets; else if (prevRow?.resets) row.resets = prevRow.resets;
        log(`${row.slug}: 5h=${row.five_hour?.pct} 7d=${row.seven_day?.pct} headroom=${row.headroom}`);
      } else if ((isDefault || isActive) && (sl = io.sessionUsage?.() ?? null) && now - sl.at < POLL_TTL_MS
        && !(prevRow?.fetched_at && Date.parse(prevRow.fetched_at) >= sl.at)) {
        // Both callers share the token's rate limit, so the status line's cached response can cover a refused poll.
        Object.assign(row, parseUsage(sl.body), { fetched_at: new Date(sl.at).toISOString() });
        if (prevRow?.resets) row.resets = prevRow.resets;
        row.error = `HTTP ${u.status}; status-line reading`;
        log(`${row.slug}: HTTP ${u.status}, took the status line reading`);
      } else if (prevRow?.headroom != null) {
        // A3: never overwrite last-known-good with a 429 or garbage.
        carry(row, prevRow);
        row.error = `HTTP ${u.status}`;
      } else { row.status = "error"; row.error = `HTTP ${u.status}`; }
    } else if (prevRow?.headroom != null) {
      carry(row, prevRow); // expired / needs-login: keep the last numbers, flagged by status
    }
    // Prefer a newer first-hand subscription router reading over a cached or refused poll.
    if (status === "ok" && overlayLive(row, relay[row.slug], now)) {
      row.status = "ok";
      if (row.error) row.error += "; relay reading";
      log(`${row.slug}: relay reading 5h=${row.five_hour?.pct} 7d=${row.seven_day?.pct}`);
    }
    // A token on the other kind of org than its registry row (a personal login in a team store) is misfiled.
    if (regRow && kind && registryKind(regRow) !== kind) row.status = "wrong-org";
    byKey.set(key, row);
  }

  // One row per slug: a correctly filed live row wins over a misfiled or dead one.
  const bySlug = new Map<string, AccountUsage>();
  for (const row of byKey.values()) {
    const held = bySlug.get(row.slug);
    if (!held || (held.status !== "ok" && row.status === "ok")) bySlug.set(row.slug, row);
  }
  // Registry rows with no keychain entry at all. Only a poll that read every entry, and found any, may say an account has
  // no login; otherwise the row is unverified and keeps its last reading.
  const unverified = unread > 0 || services.length === 0;
  const absent = (a: RegistryAccount): AccountUsage => {
    if (!unverified) return { slug: a.slug, email: a.email, status: "needs-login", source: "none", kind: registryKind(a), headroom: null };
    const row: AccountUsage = { slug: a.slug, email: a.email, status: "error", error: "keychain unreadable", source: "none", kind: registryKind(a), headroom: null };
    const p = prev?.accounts.find((x) => x.slug === a.slug);
    if (p?.fetched_at) { carry(row, p); if (p.login_ends_at) row.login_ends_at = p.login_ends_at; }
    return row;
  };
  const accounts: AccountUsage[] = reg.accounts.map((a) => bySlug.get(a.slug) ?? absent(a));
  for (const [slug, row] of bySlug) if (!reg.accounts.some((a) => a.slug === slug)) accounts.push(row);
  for (const row of accounts) if (reg.accounts.some((a) => a.slug === row.slug && a.pool === false)) row.pool = false;

  const active_slug = activeSlugOf(accounts, active, activeOrg);
  let state: PoolState = {
    fetched_at: new Date(now).toISOString(),
    active_email: active,
    active_slug,
    accounts,
    recommendation: recommend(accounts, active_slug, reg),
  };
  io.save(state);
  return state;
}

function identityOf(v: string | Identity | null): Identity | null {
  return typeof v === "string" ? { email: v, org_uuid: null } : v;
}

/** The registry row a token belongs to: its store's row when the store holds that email, else the email's row of the token's org kind. */
export function registryRow(reg: Registry, service: string, email: string, kind: OrgKind | undefined): RegistryAccount | undefined {
  const bound = storeSlug(service, reg);
  const boundRow = bound ? reg.accounts.find((a) => a.slug === bound) : undefined;
  if (boundRow?.email === email) return boundRow;
  const rows = reg.accounts.filter((a) => a.email === email);
  return rows.find((a) => registryKind(a) === (kind ?? "personal")) ?? rows[0];
}

/** The active row: the active email's row on the live org uuid. With no org uuid, only an unambiguous single row counts; never a guess. */
export function activeSlugOf(accounts: AccountUsage[], email: string | null, orgUuid: string | null): string | null {
  if (!email) return null;
  const rows = accounts.filter((a) => a.email === email);
  const seen = rows.filter((a) => a.source !== "none");
  const pool = seen.length ? seen : rows;
  if (orgUuid) {
    const hit = rows.find((a) => a.org_uuid === orgUuid);
    if (hit) return hit.slug;
    const unknown = pool.filter((a) => a.org_uuid == null);
    return pool.length === 1 && unknown.length === 1 ? unknown[0].slug : null;
  }
  return pool.length === 1 ? pool[0].slug : null;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

/** The one sign-in line (SubRouter ISA ISC-122). SUBROUTER_OFF=1 is the claude shim's own off switch, so the login runs
 *  direct, never through the relay (where a session "just lets you in" on other accounts' logins), and `auth login`
 *  opens the browser sign-in even in a config dir that is already onboarded. */
const SHELL_LITERAL = /^[A-Za-z0-9_./@%+=:-]+$/;
function shellArg(value: string): string {
  return SHELL_LITERAL.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

export function loginCommand(reg: Registry, slug: string): string {
  const email = reg.accounts.find((a) => a.slug === slug)?.email;
  invariant(/^[A-Za-z0-9_-]+$/.test(slug), "invalid registry slug");
  invariant(typeof reg.configDirRoot === "string" && !/[\x00-\x1f\x7f]/.test(reg.configDirRoot), "invalid registry config directory");
  invariant(email === undefined || (typeof email === "string" && /^(?!-)[^@\s\x00-\x1f\x7f]+@[^@\s\x00-\x1f\x7f]+$/.test(email)), "invalid registry email");
  const dir = accountDir(reg, slug);
  const homePrefix = homedir() + "/";
  const homeRelative = dir.startsWith(homePrefix) ? dir.slice(homePrefix.length) : "";
  const dirArg = reg.configDirRoot.startsWith("~/") && SHELL_LITERAL.test(homeRelative) ? `~/${homeRelative}` : shellArg(dir);
  return `SUBROUTER_OFF=1 CLAUDE_CONFIG_DIR=${dirArg} claude auth login${email ? ` --email ${shellArg(email)}` : ""}`;
}

/** The environment a DA-run sign-in uses (account-pool ISA ISC-80): this session's Claude Code, relay and key
 *  variables removed so the login cannot inherit them, the router off, the account's own config dir, and BROWSER
 *  pointed at a capture script so the DA opens the page in the principal's browser itself. */
export function signinEnv(base: Record<string, string | undefined>, dir: string, browser: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k === "CLAUDE_CONFIG_DIR" || k === "ANTHROPIC_BASE_URL" || k === "ANTHROPIC_API_KEY" || k === "ANTHROPIC_AUTH_TOKEN") continue;
    env[k] = v;
  }
  return { ...env, SUBROUTER_OFF: "1", CLAUDE_CONFIG_DIR: dir, BROWSER: browser };
}

/** Whether `claude auth status` output shows the expected account (ISC-81). A browser already signed in as another
 *  account authorizes that one into the slot, so every sign-in is checked by email before it counts. */
export function signedInAs(statusJson: string, email: string): { ok: boolean; got: string | null } {
  try {
    const got = (JSON.parse(statusJson) as { email?: unknown }).email;
    return typeof got === "string" ? { ok: got.toLowerCase() === email.toLowerCase(), got } : { ok: false, got: null };
  } catch { return { ok: false, got: null }; }
}

/** The login_ends_at field for a credential's refresh end, or nothing when the credential carries none. */
export function loginEnd(at: number | undefined): { login_ends_at?: string } {
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? { login_ends_at: new Date(at).toISOString() } : {};
}

/** The login line for one registry row plus the organization to pick in the browser. A team-bound slug
 *  names its org: the registry's orgName, else the org name a polled team row for that email carries. */
export function loginText(reg: Registry, slug: string, state: PoolState | null = null): string {
  const a = reg.accounts.find((x) => x.slug === slug);
  invariant(a, `registered slug ${slug}`);
  const team = registryKind(a) === "team";
  const org = team ? a.orgName ?? state?.accounts.find((r) => r.email === a.email && r.kind === "team" && r.org)?.org ?? null : null;
  const pick = team
    ? `In the browser, sign in as ${a.email} and pick the organization "${org ?? "the team organization"}", not the personal one.`
    : `In the browser, sign in as ${a.email} and pick the personal organization.`;
  return `${a.slug} ${a.email}\n${loginCommand(reg, a.slug)}\n          ${pick}`;
}

/** How far ahead an ending login counts as needing a sign-in now; matches SubRouter's 3-day warning (ISC-119). */
export const LOGIN_ENDING_MS = 3 * 24 * 3600 * 1000;

/** A login end as `Sat 12:33 PST` in the principal's current zone, 24-hour (PREFERENCES § Time display). */
export function endStamp(at: number, tz = principalTimezone()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" })
    .formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${parts.weekday} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
}

/** The pooled rows that need a sign-in now (SubRouter ISC-123): a dead, expired or wrong-org login, or one ending within 3 days.
 *  Out-of-pool rows (`pool: false`) are left out. */
export function signInRows(state: PoolState, reg: Registry, now = Date.now()): { slug: string; reason: string }[] {
  const pooled = new Set(reg.accounts.filter((a) => a.pool !== false).map((a) => a.slug));
  const out: { slug: string; reason: string }[] = [];
  for (const a of state.accounts) {
    if (!pooled.has(a.slug) || a.status === "error") continue;
    if (a.status === "needs-login" || a.status === "expired" || a.status === "wrong-org") { out.push({ slug: a.slug, reason: a.status }); continue; }
    const end = a.login_ends_at ? Date.parse(a.login_ends_at) : NaN;
    if (Number.isFinite(end) && end - now <= LOGIN_ENDING_MS) out.push({ slug: a.slug, reason: end <= now ? "login ended" : `login ends ${endStamp(end)}` });
  }
  return out;
}

/** The `refresh` report: one block per account to sign in, or the all-clear (SubRouter ISC-123, ISC-124). */
export function refreshText(state: PoolState, reg: Registry, reloaded: string, now = Date.now()): { text: string; code: number } {
  const rows = signInRows(state, reg, now);
  const lines = [`SubRouter reload: ${reloaded}`];
  const unverifiable = state.accounts.filter(a => a.status === "error" && reg.accounts.some(r => r.slug === a.slug && r.pool !== false));
  if (unverifiable.length) lines.push(`Could not verify: ${unverifiable.map(a => a.slug).join(", ")}.`);
  if (!rows.length) {
    if (unverifiable.length || (reloaded !== "ok" && !reloaded.startsWith("skipped ("))) return { text: lines.join("\n"), code: 1 };
    lines.push("Pool clear: every pooled login is signed in, none ends within 3 days.");
    return { text: lines.join("\n"), code: 0 };
  }
  lines.push(`${rows.length} account${rows.length === 1 ? "" : "s"} to sign in. Run \`AccountPool.ts signin\` to sign them in, or run each line in a plain terminal tab (not inside a Claude session):`, "");
  for (const r of rows) lines.push(`# ${r.slug}: ${r.reason}`, loginText(reg, r.slug, state), "");
  lines.push("Then run `AccountPool.ts refresh` again to reload SubRouter and confirm.");
  return { text: lines.join("\n"), code: 3 };
}

function fmtPct(w?: Window): string { return w?.pct == null ? "  —" : `${String(Math.round(w.pct)).padStart(3)}%`; }
function fmtReset(w?: Window): string {
  if (!w?.resets_at) return "";
  const d = new Date(w.resets_at);
  return d.toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", hour12: true });
}

/** Resets held on a row, the rule Pulse /usage and the /board pool (StatusSnapshot claudeResets) share: grants left plus
 *  one for an available weekly reset; null when the row has no reset block or is not ok (carried-forward counts are stale). */
export function resetCount(a: Pick<AccountUsage, "status" | "resets">): number | null {
  if (a.status !== "ok" || !a.resets) return null;
  return a.resets.available + (a.resets.weekly?.available ? 1 : 0);
}

/** The status table as text: the file line, the header, one row per account, then the recommendation. */
export function statusText(state: PoolState): string {
  const age = Math.round((Date.now() - Date.parse(state.fetched_at)) / 60000);
  const out = [`accounts-usage.json · ${age} min old · active: ${state.active_slug ?? "?"} (${state.active_email ?? "?"})`];
  out.push(" slug      org       email                              status       5h                 7d                 resets  headroom");
  for (const a of state.accounts) {
    const mark = a.slug === state.active_slug ? "*" : " ";
    const win5 = `${fmtPct(a.five_hour)} ${fmtReset(a.five_hour)}`.padEnd(18);
    const win7 = `${fmtPct(a.seven_day)} ${fmtReset(a.seven_day)}`.padEnd(18);
    const extra = a.windows?.length ? " " + a.windows.map((w) => `${w.name} ${Math.round(w.pct)}%`).join(" ") : "";
    const held = resetCount(a);
    const resets = (held === null ? "—" : String(held)).padEnd(7);
    out.push(`${mark}${a.slug.padEnd(9)} ${(a.kind ?? "?").padEnd(9)} ${a.email.padEnd(34)} ${a.status.padEnd(12)} ${win5} ${win7} ${resets} ${a.headroom == null ? "—" : a.headroom + "%"}${extra}${a.error ? `  (${a.error})` : ""}`);
  }
  const r = state.recommendation;
  out.push(`\n${r.switch ? "SWITCH → " + r.best : "stay"}: ${r.reason}`);
  return out.join("\n");
}

function printStatus(state: PoolState): void { console.log(statusText(state)); }

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0] ?? "status";
  const flag = (f: string) => argv.includes(f);
  try {
    if (cmd === "poll") { const s = await poll({ force: flag("--force"), verbose: flag("--verbose") }); if (flag("--json")) console.log(JSON.stringify(s, null, 2)); else printStatus(s); return 0; }
    if (cmd === "status") { const s = readState(); if (!s) { console.log("no state yet — run: bun LIFEOS/TOOLS/AccountPool.ts poll"); return 1; } if (flag("--json")) console.log(JSON.stringify(s, null, 2)); else printStatus(s); return 0; }
    if (cmd === "recommend") {
      let s = readState();
      if (!s || Date.now() - Date.parse(s.fetched_at) > POLL_TTL_MS) s = await poll();
      const r = s.recommendation;
      if (flag("--json")) console.log(JSON.stringify(r));
      else console.log(r.switch ? `Switch to ${r.best} (${r.best_headroom}% headroom). ${r.reason}.` : `Stay on ${r.current ?? "current"}. ${r.reason}.`);
      return 0;
    }
    if (cmd === "login") {
      const reg = readRegistry();
      const slug = argv[1];
      const rows = slug ? reg.accounts.filter((a) => a.slug === slug) : reg.accounts;
      if (!rows.length) { console.error(`unknown slug ${slug}; known: ${reg.accounts.map((a) => a.slug).join(", ")}`); return 1; }
      const state = readState();
      for (const a of rows) console.log(loginText(reg, a.slug, state));
      console.log("\nRun in a plain terminal tab (not inside a Claude session). The browser opens on the sign-in page; pick the matching account and organization.");
      return 0;
    }
    if (cmd === "signin") {
      // The DA's own sign-in (ISC-80, ISC-81): run the login with a clean env, open its page in the principal's browser,
      // wait for the one browser choice, check which account landed, then reload SubRouter and report like refresh.
      const reg = readRegistry();
      let slugs = argv.slice(1).filter((x) => !x.startsWith("--"));
      if (!slugs.length) {
        let s = readState();
        if (!s || Date.now() - Date.parse(s.fetched_at) > POLL_TTL_MS) s = await poll();
        slugs = signInRows(s, reg).map((r) => r.slug);
      }
      if (!slugs.length) { console.log("Nothing to sign in: every pooled login is signed in, none ends within 3 days."); return 0; }
      const unknown = slugs.filter((x) => !reg.accounts.some((a) => a.slug === x));
      if (unknown.length) { console.error(`unknown slug ${unknown.join(", ")}; known: ${reg.accounts.map((a) => a.slug).join(", ")}`); return 1; }
      const claude = Bun.which("claude");
      invariant(claude, "claude on PATH");
      const state = readState();
      let failed = 0;
      for (const slug of slugs) {
        const a = reg.accounts.find((x) => x.slug === slug)!;
        const tmp = mkdtempSync(join(tmpdir(), "acct-signin-"));
        const urlFile = join(tmp, "url");
        const browser = join(tmp, "browser.sh");
        writeFileSync(browser, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${urlFile}'\n`, { mode: 0o700 });
        const env = signinEnv(process.env, accountDir(reg, slug), browser);
        const proc = Bun.spawn([claude, "auth", "login", ...(a.email ? ["--email", a.email] : [])], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        let url = "";
        for (let i = 0; i < 60 && !url; i++) { await Bun.sleep(500); if (existsSync(urlFile)) url = readFileSync(urlFile, "utf8").trim().split("\n")[0] ?? ""; }
        if (!url) { proc.kill(); rmSync(tmp, { recursive: true, force: true }); console.log(`${slug}: the login never produced a sign-in page; nothing changed.`); failed++; continue; }
        const shown = Bun.spawnSync(["bun", join(getClaudeDir(), "LIFEOS/TOOLS/ShowPrincipal.ts"), "--asked", url], { stdout: "pipe", stderr: "pipe" });
        const pick = loginText(reg, slug, state).split("\n")[2]?.trim() ?? "";
        console.log(`${slug}: sign-in page ${shown.exitCode === 0 ? "open in your browser" : `did not open; open it yourself: ${url}`}.`);
        console.log(`   ${pick} If the page shows another account, click "Switch account" first.`);
        const timer = setTimeout(() => proc.kill(), 10 * 60_000);
        const code = await proc.exited;
        clearTimeout(timer);
        rmSync(tmp, { recursive: true, force: true });
        if (code !== 0) { console.log(`${slug}: the sign-in did not finish (exit ${code}).`); failed++; continue; }
        const who = signedInAs(Bun.spawnSync([claude, "auth", "status"], { env, stdout: "pipe", stderr: "pipe" }).stdout.toString(), a.email);
        if (!who.ok) { console.log(`${slug}: WRONG ACCOUNT, signed in as ${who.got ?? "unknown"} instead of ${a.email}. Run signin ${slug} again and switch account on the page.`); failed++; continue; }
        console.log(`${slug}: signed in as ${a.email}.`);
      }
      const bin = Bun.which("subrouter");
      let reloaded = "skipped (no subrouter command on PATH)";
      if (bin) { const r = Bun.spawnSync([bin, "reload"], { stdout: "pipe", stderr: "pipe" }); reloaded = r.exitCode === 0 ? "ok" : `failed (exit ${r.exitCode})`; }
      const s = await poll({ force: true });
      const { text, code } = refreshText(s, readRegistry(), reloaded);
      console.log(`\n${text}`);
      return failed ? 1 : code;
    }
    if (cmd === "refresh") {
      // Reload first so SubRouter re-reads any sign-in that just happened, then poll fresh for the report.
      const bin = Bun.which("subrouter");
      let reloaded = "skipped (no subrouter command on PATH)";
      if (bin) { const r = Bun.spawnSync([bin, "reload"], { stdout: "pipe", stderr: "pipe" }); reloaded = r.exitCode === 0 ? "ok" : `failed (exit ${r.exitCode}): ${r.stderr.toString().trim().slice(0, 200)}`; }
      const s = await poll({ force: true });
      const { text, code } = refreshText(s, readRegistry(), reloaded);
      console.log(text);
      return code;
    }
    console.error("usage: AccountPool.ts poll [--force] [--verbose] [--json] | status [--json] | recommend [--json] | login [slug] | signin [slug...] | refresh");
    return 2;
  } catch (e) { console.error(`AccountPool: ${String(e)}`); return 1; }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
