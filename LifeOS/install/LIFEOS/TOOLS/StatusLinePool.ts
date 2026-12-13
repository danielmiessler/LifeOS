/**
 * StatusLinePool — the payment label and the per-account pool blocks on the status line.
 *
 * The payment label identifies the billing route. Subscription blocks show each account's state, and an arrow marks the account serving this session.
 *
 * The label comes from the Claude Code process's own environment (the status line is its child):
 *   ANTHROPIC_API_KEY set                       → API
 *   ANTHROPIC_BASE_URL set, not the pool URL    → API
 *   ANTHROPIC_BASE_URL equals the pool URL      → SUBSCRIPTION POOL
 *   neither                                     → DIRECT
 * The pool URL is the local proxy's loopback address, `http://127.0.0.1:8319` (override with LIFEOS_POOL_URL or SUBROUTER_PORT).
 *
 * A pool session gets one block per Claude account whose accounts-usage.json row has source
 * `proxy`: weekly and Fable percent remaining, extra-usage dollars when enabled, a billing-next mark
 * at 95% with extra usage on, an error mark when its status is not ok, `--` with a stale mark when
 * the reading is missing or older than 15 minutes, and an arrow on the account the served map
 * (PoolServed.ts, written by the subscription router) names for this session within 30 minutes, plus the time and reason
 * the subscription router last moved this session. Rows wrap to the width. The statusline draws them through
 * LIFEOS/STATUSLINE/producers/UsageView.ts payment(), the one builder.
 *
 * Read-only: reads env and local files, writes nothing, never touches the network.
 */
import { readFileSync } from "fs";
import { SERVED_LOGIN, type ServedMap } from "./PoolServed.ts";
import { lifeosPath } from "./Paths.ts";
import { emailForms } from "./StatusLineAbbrev.ts";
import { LANE_ROSTER, laneForUse } from "./lib/ModelUse.ts";
import { pictographCells as cellWidth } from "../STATUSLINE/Width.ts";
import { T } from "../STATUSLINE/Ansi.ts";

/** Bold before a theme colour: palette slots carry no weight of their own. */
const B = "\x1b[1m";

export type PaymentLabel = "SUBSCRIPTION POOL" | "DIRECT" | "API";

/** Past this age an account's reading is unread: its row keeps the last amounts and draws them grey (ISC-247). It is the router's own unread age (SubRouter
 *  `STALE_MS` in src/switcher.ts, ISC-185, and FableBudget's): at 15 minutes it sat one poll past the 10-minute refresh, so a
 *  single refused usage call blanked a row the router still counted as read (ISC-233). StatusLinePool.test holds them equal. */
export const STALE_MS = 30 * 60 * 1000;
export const ARROW_WINDOW_MS = 30 * 60 * 1000;
export const BILLING_NEXT_PCT = 95;

export const MARK = {
  arrow: "▶",
  stale: "stale",
  error: "✗",
  billingNext: "⚑",
  separator: " │ ",
} as const;

/** Theme colours follow the terminal palette (STATUSLINE/Ansi.ts T). Warning and error colours stay fixed (SubRouter ISA ISC-222). */
const ANSI = {
  label: T.blue,
  slug: T.text,
  dim: T.subtle,
  warn: "\x1b[38;2;251;191;36m",
  bad: "\x1b[38;2;248;113;113m",
  arrow: T.green,
  name: T.text,
  dimName: T.muted,
  // A reset under a day away (HH:mm, hours, minutes) reads in a faint cyan tint of the email colour beside the day counts (2026-10-09).
  soon: T.cyan,
  dimSoon: T.cyanDim,
  reset: "\x1b[0m",
} as const;

/** Lowercased scheme+host+port, no trailing slash or path noise, so `http://h:1/` equals `http://H:1`. */
export function normalizeUrl(u: string): string {
  const s = u.trim();
  try {
    const p = new URL(s);
    const path = p.pathname.replace(/\/+$/, "");
    return `${p.protocol}//${p.host}${path}`.toLowerCase();
  } catch {
    return s.replace(/\/+$/, "").toLowerCase();
  }
}

/** The pool URL: LIFEOS_POOL_URL, else the local account-pool proxy's loopback address on this Mac. */
export function resolvePoolUrl(env: Record<string, string | undefined> = process.env): string | null {
  if (env.LIFEOS_POOL_URL) return env.LIFEOS_POOL_URL;
  return `http://127.0.0.1:${env.SUBROUTER_PORT || 8319}`;
}

/** The payment label for a process environment. API key wins, then a foreign base URL, then the pool URL. */
export function paymentLabel(env: Record<string, string | undefined>, poolUrl: string | null): PaymentLabel {
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY.trim() !== "") return "API";
  const base = env.ANTHROPIC_BASE_URL?.trim();
  if (base) {
    if (poolUrl && normalizeUrl(base) === normalizeUrl(poolUrl)) return "SUBSCRIPTION POOL";
    return "API";
  }
  return "DIRECT";
}

export interface PoolRow {
  slug?: unknown;
  /** When the stored login ends (AccountPool, SubRouter ISA ISC-118). */
  login_ends_at?: unknown;
  email?: unknown;
  status?: unknown;
  source?: unknown;
  kind?: unknown;
  org?: unknown;
  provider?: unknown;
  pool?: unknown;
  five_hour?: { pct?: unknown; resets_at?: unknown } | null;
  seven_day?: { pct?: unknown; resets_at?: unknown } | null;
  extra?: { enabled?: unknown; used_cents?: unknown; limit_cents?: unknown } | null;
  fetched_at?: unknown;
  resets?: { available?: unknown; weekly?: { available?: unknown } | null } | null;
}

function claudeRows(state: { accounts?: unknown } | null, out: ReadonlySet<string>): PoolRow[] {
  if (!state || !Array.isArray(state.accounts)) return [];
  return (state.accounts as PoolRow[]).filter((r) =>
    r && typeof r === "object" && r.pool !== false && typeof r.slug === "string" && r.slug !== "" &&
    !out.has(r.slug) && (r.provider === null || r.provider === undefined || r.provider === "claude"));
}

/** Included-use Claude accounts. Older config-dir rows without a kind are excluded. */
export function poolRows(state: { accounts?: unknown } | null, out: ReadonlySet<string> = new Set()): PoolRow[] {
  return claudeRows(state, out).filter((r) => r.kind === undefined ? r.source !== "config-dir" : r.kind !== "team");
}

type RelayWindow = { pct?: unknown; resets_at?: unknown; at?: unknown } | null | undefined;
const RELAY_MAX_MS = 10 * 60 * 1000;

/** Overlays a newer relay usage reading (pool-live.json) when the account poll lacks fresh data. AccountPool's
 *  overlayLive requires a weekly reading under ten minutes old (ISC-49). The optional five-hour reading is used
 *  only when fresh (ISC-232). A reading with no reset time keeps the row's own reset clock. */
export function withRelay<T extends { accounts?: unknown } | null>(state: T, relay: { accounts?: Record<string, { five?: RelayWindow; week?: RelayWindow }> } | null, now: number): T {
  if (!state || !Array.isArray(state.accounts) || !relay?.accounts) return state;
  const accounts = (state.accounts as PoolRow[]).map((r) => {
    if (r?.kind === "team") return r;
    const live = typeof r?.slug === "string" ? relay.accounts![r.slug] : undefined;
    const since = typeof r?.fetched_at === "string" ? Date.parse(r.fetched_at) : 0;
    const take = (w: RelayWindow) =>
      w && typeof w.pct === "number" && typeof w.at === "number" && now - w.at < RELAY_MAX_MS && w.at <= now + 60_000 && w.at > (Number.isFinite(since) ? since : 0) ? w : null;
    const five = take(live?.five), week = take(live?.week);
    if (!week) return r;
    return {
      ...r, status: r.status === "error" ? "ok" : r.status,
      ...(five ? { five_hour: { ...(r.five_hour ?? {}), pct: Math.round(five.pct as number), resets_at: five.resets_at ?? r.five_hour?.resets_at ?? null } } : {}),
      seven_day: { ...(r.seven_day ?? {}), pct: Math.round(week.pct as number), resets_at: week.resets_at ?? r.seven_day?.resets_at ?? null },
      fetched_at: new Date(five ? Math.min(five.at as number, week.at as number) : (week.at as number)).toISOString(),
    };
  });
  return { ...state, accounts };
}

/** Slugs the registry marks `"pool": false`, read straight from the registry so a poller still running older code
 *  (Pulse, the subscription router) cannot put a removed account back by rewriting accounts-usage.json without the flag. */
export function poolRegistry(path: string = process.env.LIFEOS_ACCOUNTS_REGISTRY || lifeosPath("USER", "CONFIG", "anthropic-accounts.json")) {
  const out = new Set<string>();
  const creditEmails = new Map<string, string>();
  const teamNames = new Map<string, string | undefined>();
  try {
    const reg = JSON.parse(readFileSync(path, "utf8")) as { accounts?: { slug?: unknown; pool?: unknown; email?: unknown; org?: unknown; orgName?: unknown }[] };
    for (const a of reg.accounts ?? []) {
      if (typeof a?.slug !== "string") continue;
      if (a.pool === false) out.add(a.slug);
      if (a.org === undefined && typeof a.email === "string") creditEmails.set(a.slug, a.email);
      if (a.org === "team") teamNames.set(a.slug, typeof a.orgName === "string" ? a.orgName.trim() || undefined : undefined);
    }
  } catch { /* Registry absent or unreadable. */ }
  return { out, creditEmails, teamNames };
}

export function outOfPool(path?: string): Set<string> {
  return poolRegistry(path).out;
}

/** The account this Claude Code login is on, from ~/.claude.json: org uuid first, then email. */
export interface Login { email?: string; orgUuid?: string }

export function loginSlug(rows: PoolRow[], login: Login | null): string | null {
  if (!login) return null;
  const byOrg = login.orgUuid ? rows.find((r) => (r as { org_uuid?: unknown }).org_uuid === login.orgUuid) : undefined;
  if (byOrg) return String(byOrg.slug);
  const byEmail = login.email ? rows.filter((r) => r.email === login.email) : [];
  return byEmail.length === 1 ? String(byEmail[0].slug) : null;
}

export function readLogin(file: string): Login | null {
  try {
    const a = (JSON.parse(readFileSync(file, "utf8")) as { oauthAccount?: { emailAddress?: unknown; organizationUuid?: unknown } }).oauthAccount;
    if (!a) return null;
    return {
      email: typeof a.emailAddress === "string" ? a.emailAddress : undefined,
      orgUuid: typeof a.organizationUuid === "string" ? a.organizationUuid : undefined,
    };
  } catch {
    return null;
  }
}

function pctOf(w: { pct?: unknown } | null | undefined): number | null {
  const v = w?.pct;
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

/** The slug the served map names for this session, or null when absent, too old, or ambiguous. */
export function servedSlug(map: ServedMap | null, sessionId: string | undefined, now: number): string | null {
  if (!map || !sessionId) return null;
  const hits = map.entries.filter((e) => {
    const at = Date.parse(e.at);
    return sessionId.startsWith(e.prefix) && Number.isFinite(at) && now - at <= ARROW_WINDOW_MS && at - now <= ARROW_WINDOW_MS;
  });
  const slugs = new Set(hits.map((e) => e.slug));
  if (slugs.size !== 1) return null;
  return hits.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0].slug;
}

/** The account this session runs on: the one the subscription router served it in a pool session, else this Claude Code login. */
export function activeSlug(label: PaymentLabel, accounts: PoolRow[], map: ServedMap | null, sessionId: string | undefined, login: Login | null, now: number): string | null {
  const served = label === "SUBSCRIPTION POOL" ? servedSlug(map, sessionId, now) : null;
  return served !== null && served !== SERVED_LOGIN ? served : loginSlug(accounts, login);
}

interface Piece { text: string; color?: string }

/** How open an account is: the smaller of its 5-hour and weekly percent left. */
export type Openness = "open" | "good" | "half" | "low" | "out" | "spent" | "stale" | "error";

/**
 * Number colours, Tokyo Night palette: only the numbers are coloured, by how much is available.
 * Foreground only, no row fill.
 */
export const CHIP: Record<Openness, { fg: string }> = {
  open: { fg: "158;206;106" },   // > 60% left   green   #9ECE6A
  good: { fg: "122;162;247" },   // 41–60% left  blue    #7AA2F7
  half: { fg: "224;175;104" },   // 21–40% left  yellow  #E0AF68
  low: { fg: "255;158;100" },    // 11–20% left  orange  #FF9E64
  out: { fg: "247;118;142" },    // ≤ 10% left   red     #F7768E
  spent: { fg: "247;118;142" },  // 0% left, unusable until reset  red #F7768E
  stale: { fg: "86;95;137" },    // unread or older than the stale limit  comment #565F89
  error: { fg: "187;154;247" },  // login not ok  magenta #BB9AF7
};

/** Every level but green: a window at one of these draws its reset in the same colour. */
export const HOT: ReadonlySet<Openness> = new Set<Openness>(["good", "half", "low", "out", "spent"]);

/** One window's level from its percent left: 60% turns blue, 40% yellow, 20% orange, 10% red (2026-10-09). */
export function levelOf(v: number | null | undefined): Openness {
  if (typeof v !== "number") return "stale";
  return v > 60 ? "open" : v > 40 ? "good" : v > 20 ? "half" : v > 10 ? "low" : v > 0 ? "out" : "spent";
}

/** Which subscription a chip belongs to: Claude Code, Codex, or Google as AN: the Antigravity subscription's Gemini windows (2026-11-22, SubRouter ISA ISC-210) and the Google API key's Cloud spend, which the Gemini worker lanes bill to.
 *  AP is a monthly Anthropic API credit SubRouter spends on headless work (SubRouter ISA F11, ISC-150). */
export type Vendor = "CC" | "TM" | "AP" | "CO" | "AN" | "FL";

/** Rows with no reset grants to hold read N/A in the R column. */
const noHeld = (v: Vendor): boolean => v === "TM" || v === "AP" || v === "AN" || v === "FL";

/** One window's percent left; `undefined` when the plan has no such window, null when unread. */
type Left = number | null | undefined;

export interface ChipData { slug: string; name: string; vendor: Vendor; left5: Left; leftWk: Left; leftFb: Left; state: Openness; resets?: number | null; wkResetIn?: number | null; fbResetIn?: number | null;
  /** Amount columns holding an older reading than the rest of the row; they draw in the unread grey (ISC-247). */
  unreadCols?: { fb?: boolean; wk?: boolean };
  /** The long window has nothing left that resets or expires (a credit past its expiry, a credit total with none usable):
   *  LR reads N/A, where `--` would say a reading is missing (ISC-234). */
  noLongReset?: boolean;
  /** When the 5-hour window resets, epoch ms; null when unknown, stale or past. */
  fiveResetAt?: number | null;
  /** Pool total only: one level per Claude account, drawn as coloured dots in the name column. */
  dots?: Openness[];
  /** Pool total only: the parts its name is built from, so a narrow pane can drop them one at a time. */
  pool?: { open: number; count: number; best: string };
  /** A row named by figures, not an email (AN): its name forms fullest first, one per shortening level. */
  forms?: string[];
  /** A spend row: percent of budget used for the W cell and its level. */
  usedWk?: number | null;
  spend?: { usedCents: number; limitCents: number } | null;
  credit?: { usdLeft: number | null; expiresAt: number | null };
  access?: string;
  /** A Fleet row only: the level of the machine's up dot, which its name carries as ● or ○. */
  hostDot?: Openness;
  /** The Fleet header only: one level per enrolled machine, in roster order, painting its ● and ○ dots one by one. */
  hostDots?: Openness[];
  /** A section header row (the Fleet header): its own band, a symbol in the tag column, its label in caps (Fleet ISA ISC-40). */
  head?: boolean;
  /** A Fleet row only: its own layout, drawn by width instead of the account columns (Fleet ISA ISC-44). */
  fl?: FlRow;
  /** A Claude row: milliseconds until its login's fixed end, null when unknown or past (SubRouter ISA ISC-121). */
  loginEndsIn?: number | null }

/** How close a login's end must be before its row shows it, the same lead SubRouter warns at (ISC-119). */
export const LOGIN_WARN_MS = 3 * 24 * 3_600_000;

/** The name cell split in two: the name, cut and padded so the ending-login suffix (" 2d") ends the cell, and that suffix.
 *  The cell stays exactly nameW wide; a cell too narrow for both drops the suffix (SubRouter ISA ISC-121). */
export function nameCell(c: ChipData, nameW: number): { base: string; suffix: string } {
  const ends = typeof c.loginEndsIn === "number" && c.loginEndsIn > 0 && c.loginEndsIn <= LOGIN_WARN_MS;
  const suffix = ends ? ` ${untilText(c.loginEndsIn)}` : "";
  const room = nameW - suffix.length;
  if (suffix && room < 2) return nameCell({ ...c, loginEndsIn: null }, nameW);
  const base = c.name.length > room ? `${c.name.slice(0, Math.max(1, room - 1))}…` : c.name.padEnd(room);
  return { base, suffix };
}

/** The W cell's level on a spend row: by budget left until 80% used, then orange however far past (nothing stops at the budget). */
const spendLevel = (used: number): Openness => (used >= 80 ? "low" : levelOf(100 - used));

/** A reset moment (epoch ms) when it is still ahead, else null. */
const futureAt = (at: number | null | undefined, now: number): number | null => (typeof at === "number" && Number.isFinite(at) && at > now ? at : null);

/** Milliseconds until a weekly reset at `at` (epoch ms), null when unknown or already past. */
const untilMs = (at: number, now: number): number | null => (Number.isFinite(at) && at > now ? at - now : null);

/** Time to the weekly reset, days or hours (2026-10-06): "40m" under an hour, hours under two days, then days. */
export function untilText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "--";
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

/** Usage-limit resets held, the rule Pulse /usage, /board and `AccountPool.ts status` share: grants left plus one for an
 *  available weekly reset; null when the row has no reset block or its login is not ok. */
function claudeResets(row: PoolRow): number | null {
  const r = row.resets;
  if (row.status !== "ok" || !r || typeof r !== "object") return null;
  const n = typeof r.available === "number" && Number.isFinite(r.available) ? r.available : 0;
  return n + (r.weekly?.available === true ? 1 : 0);
}

const leftOf = (used: number | null): number | null => (used === null ? null : Math.max(0, Math.min(100, 100 - used)));

function openness(ok: boolean, stale: boolean, lefts: Left[]): Openness {
  if (!ok) return "error";
  if (stale) return "stale";
  const known = lefts.filter((v): v is number => typeof v === "number");
  if (known.length === 0) return "stale";
  return levelOf(Math.min(...known));
}

function accountAccess(status: unknown): string {
  switch (status) {
    case "ok": return "Signed in";
    case "needs-login": return "Needs sign-in";
    case "expired": return "Sign-in expired";
    case "wrong-org": return "Wrong organization";
    default: return "Sign-in unverified";
  }
}

export function chipData(row: PoolRow, now: number, obfuscate = false): ChipData {
  const fetched = typeof row.fetched_at === "string" ? Date.parse(row.fetched_at) : NaN;
  const five = pctOf(row.five_hour);
  const week = pctOf(row.seven_day);
  // The Fable weekly window, when the plan has one.
  const fbRow = Array.isArray((row as { windows?: unknown }).windows)
    ? ((row as { windows: { name?: unknown; pct?: unknown; resets_at?: unknown }[] }).windows.find((w) => w && w.name === "FABLE"))
    : undefined;
  // The 5-hour window is optional: a plan may not report one, so only the weekly reading decides staleness.
  const stale = !Number.isFinite(fetched) || now - fetched > STALE_MS || week === null;
  const left5 = leftOf(five);
  const leftWk = leftOf(week);
  const leftFb: Left = fbRow ? leftOf(pctOf(fbRow)) : undefined;
  // The chip names the account by its email address.
  const slug = String(row.slug);
  const name = obfuscate ? slugName(slug) : typeof row.email === "string" && row.email !== "" ? row.email : slug;
  // Colour is how open the account is for general use: WK, and 5H while Anthropic still reports it; FB is shown, not scored.
  // "login ✗" is for a login known to be out (needs-login, expired, wrong-org). An unverified row ("error": a refused
  // usage call or a Keychain read that failed) is not a sign-in problem, so it keeps its last amounts in the unread grey.
  const unverified = row.status === "error";
  const state = openness(row.status === "ok" || unverified, stale || unverified, [left5, leftWk]);
  // An unread row keeps its last amounts, and the stale state draws them grey (ISC-247). `--` is left for a window no
  // reading ever reached.
  const wkAt = typeof row.seven_day?.resets_at === "string" ? Date.parse(row.seven_day.resets_at) : NaN;
  const fiveAt = typeof row.five_hour?.resets_at === "string" ? Date.parse(row.five_hour.resets_at) : NaN;
  const fbAt = typeof fbRow?.resets_at === "string" ? Date.parse(fbRow.resets_at) : NaN;
  return { slug, name, vendor: "CC", left5, leftWk, leftFb, state, access: accountAccess(row.status), resets: claudeResets(row), wkResetIn: untilMs(wkAt, now),
    fbResetIn: fbRow ? untilMs(fbAt, now) : null, fiveResetAt: futureAt(fiveAt, now),
    loginEndsIn: typeof row.login_ends_at === "string" ? untilMs(Date.parse(row.login_ends_at), now) : null };
}

/** Team seats bill against a monthly cap and have no included windows or reset grants (ISC-243, ISC-244). */
export function teamChips(input: Pick<PoolSources, "state" | "out" | "teamNames">, now: number, obfuscate: boolean): ChipData[] {
  return claudeRows(input.state, input.out ?? new Set()).filter((row) => row.kind === "team").map((row) => {
    const slug = String(row.slug);
    const org = typeof row.org === "string" && row.org.trim() ? row.org.trim() : input.teamNames?.get(slug) ?? slugName(slug);
    const email = typeof row.email === "string" && row.email ? row.email : null;
    const forms = harnessForms(obfuscate && org.includes("@") ? "Team seat" : org, email, obfuscate, "Team");
    const fetched = typeof row.fetched_at === "string" ? Date.parse(row.fetched_at) : NaN;
    const used = row.extra?.used_cents, limit = row.extra?.limit_cents;
    const fresh = Number.isFinite(fetched) && now - fetched <= STALE_MS;
    // An old reading keeps its dollars and draws grey (ISC-247).
    const spend = row.status === "ok" &&
      typeof used === "number" && Number.isFinite(used) && used >= 0 && typeof limit === "number" && Number.isFinite(limit) && limit > 0
      ? { usedCents: used, limitCents: limit } : null;
    const usedWk = spend ? Math.round(spend.usedCents / spend.limitCents * 100) : null;
    return { slug, name: forms[0]!, forms, vendor: "TM", left5: undefined, leftFb: undefined, leftWk: null, usedWk, spend,
      noLongReset: true, state: usedWk === null || !fresh ? "stale" : spendLevel(usedWk), access: accountAccess(row.status) };
  });
}

/** A stale chip redrawn from this session's own windows (percent used). FABLE comes from this login's own usage
 *  cache (--livefb), so every column fills; a window the
 *  session did not report keeps the row's last amount (ISC-247). */
export function withLive(c: ChipData, live: { five: number | null; week: number | null; fable?: number | null; fiveResetAt?: number | null }): ChipData {
  const left5 = leftOf(live.five);
  const leftWk = leftOf(live.week);
  if (left5 === null && leftWk === null) return c;
  const fb = leftOf(live.fable ?? null);
  const leftFb: Left = fb !== null ? fb : c.leftFb;
  const week = leftWk ?? c.leftWk;
  // The week is what a level is read from: with no fresh one the row stays as it was, grey. A short-term amount the
  // session did not report is the row's old one, and draws grey beside the fresh week.
  const carried = fb === null && typeof c.leftFb === "number";
  return { ...c, left5, leftWk: week, leftFb, state: leftWk === null ? c.state : openness(true, false, [left5, week]),
    unreadCols: leftWk !== null && carried ? { fb: true } : undefined, fiveResetAt: live.fiveResetAt ?? c.fiveResetAt ?? null };
}

/** The Codex plan cache (CodexUsage.ts): one account, windows labelled 5H/WK, percent used, epoch seconds. */
export interface CodexCache { email?: unknown; windows?: unknown; fetched_at?: unknown; limit_reached?: unknown; reset_credits?: { available?: unknown } | null }
export const CODEX_STALE_MS = 60 * 60 * 1000;

/** A plan row's name forms: the harness, a bar, then the account it bills
 *  ("Codex | <email>"), shortening to the bare local part, then the harness alone; obfuscation keeps only the harness. */
export function harnessForms(harness: string, email: string | null, obfuscate: boolean, short?: string): string[] {
  const tail = short ? [harness, short] : [harness];
  if (obfuscate || !email) return tail;
  const at = email.lastIndexOf("@");
  const local = at > 0 ? email.slice(0, at) : email;
  return [`${harness} | ${email}`, `${harness} | ${local}`, ...tail];
}

export function codexChip(c: CodexCache | null, now: number, obfuscate = false): ChipData | null {
  if (!c || typeof c.email !== "string" || !Array.isArray(c.windows)) return null;
  const find = (label: string) => (c.windows as { label?: unknown; pct?: unknown; reset_at?: unknown }[]).find((x) => x && x.label === label);
  const win = (label: string): Left => {
    const w = find(label);
    return w ? leftOf(pctOf(w)) : undefined;
  };
  const wkReset = find("WK")?.reset_at;
  const fiveReset = find("5H")?.reset_at;
  const fetched = typeof c.fetched_at === "number" ? c.fetched_at * 1000 : NaN;
  const stale = !Number.isFinite(fetched) || now - fetched > CODEX_STALE_MS;
  const left5 = win("5H"), leftWk = win("WK");
  const state = openness(true, stale, [left5, leftWk]);
  const held = c.reset_credits?.available;
  const resets = typeof held === "number" && Number.isFinite(held) ? held : null;
  const forms = harnessForms("Codex", c.email, obfuscate, "CX");
  // The plan's 5-hour window, when it reports one, fills the ST (short-term) column.
  return { slug: "codex", name: forms[0]!, forms, vendor: "CO", left5, leftWk, leftFb: left5, state, resets,
    wkResetIn: typeof wkReset === "number" ? untilMs(wkReset * 1000, now) : null,
    fbResetIn: typeof fiveReset === "number" ? untilMs(fiveReset * 1000, now) : null,
    fiveResetAt: typeof fiveReset === "number" ? futureAt(fiveReset * 1000, now) : null };
}

/** Google Cloud spend, the AN row (not an apples-to-apples comparison with the plan rows).
 *  Google bills per token with no plan windows, so the row maps its one figure, the monthly budget, onto the long-window
 *  column: W is the percent of budget used at the highest alert threshold crossed, and its reset is the month's end.
 *  The budget is an alert line, never a cap, so W reads spend, not room left (it is not a subscription).
 *  The name column carries the dollars: this month's floor over the budget, then last month's bill. */
export interface GoogleSpendInput { month: string; floorUsd: number | null; pct: number | null; budgetUsd: number | null; bill: { month: string; usd: number } | null }

const dollars = (v: number): string => `$${Math.round(v)}`;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthShort = (m: string): string => MONTH_SHORT[Number(m.slice(5, 7)) - 1] ?? m;

export function googleChip(g: GoogleSpendInput | null, now: number): ChipData | null {
  if (!g || (g.floorUsd === null && g.bill === null)) return null;
  const floor = g.floorUsd !== null ? `≥${dollars(g.floorUsd)}` : null;
  const ofBudget = floor && g.budgetUsd !== null ? `${floor}/${dollars(g.budgetUsd)}` : floor;
  const bill = g.bill ? `${monthShort(g.bill.month)} ${dollars(g.bill.usd)}` : null;
  const forms = floor
    ? [...(bill ? [`Gemini API ${ofBudget} · ${bill}`] : []), `Gemini API ${ofBudget}`, `API ${floor}`, floor]
    : [`Gemini API · ${bill}`, bill!];
  const usedWk = g.pct !== null ? Math.max(0, Math.round(g.pct)) : null;
  const leftWk = usedWk !== null ? Math.max(0, 100 - usedWk) : null;
  const d = new Date(now);
  const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return { slug: "google", name: forms[0]!, forms, vendor: "AN", left5: undefined, leftWk, leftFb: undefined, usedWk,
    state: usedWk !== null ? spendLevel(usedWk) : "stale", resets: null, wkResetIn: untilMs(monthEnd, now), fiveResetAt: null };
}

/** The Antigravity quota cache (STATUSLINE/producers/AntigravityQuota.ts): the Gemini group's windows, times in epoch seconds. */
export interface AntigravityQuotaInput { at: number; fiveLeft: number | null; fiveResetAt: number | null; weekLeft: number | null; weekResetAt: number | null; email?: string | null }
/** What a credit row says about its key while the credit cache is too old to say. */
export const CREDIT_UNREAD = "Key status unavailable";

/** Past this age the Antigravity reading is unread: its last figures stay, drawn grey (SubRouter ISA ISC-212, ISC-247). */
const ANTIGRAVITY_STALE_S = 1800;

/** The Antigravity row (SubRouter ISA ISC-210/211, ISC-223): the subscription's Gemini weekly window in WK and its
 *  five-hour window in ST, with the earlier reset shown. Limits use the same format as Claude rows. */
export function antigravityChip(q: AntigravityQuotaInput | null, now: number, obfuscate = false): ChipData | null {
  if (!q) return null;
  // The row names the account the plan bills, the way a Claude row names its login (its email
  // address); obfuscation drops it, so no email reaches a stream.
  const email = !obfuscate && q.email ? q.email : null;
  // With no email to show the row reads `Antigravity`, never `Antigravity plan` (ISC-228).
  const forms = harnessForms("Antigravity", email, false, "AGY");
  const stale = now / 1000 - q.at > ANTIGRAVITY_STALE_S;
  // Only a number is a reading: a cache missing a window draws `--` there, never NaN or 0%.
  const clamp = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null);
  const left5 = clamp(q.fiveLeft), leftWk = clamp(q.weekLeft);
  return { slug: "antigravity", name: forms[0]!, forms, vendor: "AN", left5, leftWk, leftFb: left5,
    state: openness(true, stale, [left5, leftWk]), resets: null,
    wkResetIn: q.weekResetAt !== null ? untilMs(q.weekResetAt * 1000, now) : null,
    fbResetIn: left5 !== null && q.fiveResetAt !== null ? untilMs(q.fiveResetAt * 1000, now) : null,
    fiveResetAt: q.fiveResetAt !== null ? futureAt(q.fiveResetAt * 1000, now) : null };
}

/** SubRouter's credit cache (SUBROUTER/src/credits.ts writeCache): each monthly API credit by slug with its estimated
 *  dollars left, its Console reading, its state and its expiry, written every minute. Slugs, dollars, states and times
 *  only (SubRouter ISA ISC-153). */
export interface CreditCacheInput {
  at: string;
  credits: { slug: string; state: string; until: string | null; usdLeft: number | null; usdReading: number | null; readingAt: string | null; expires: string | null }[];
}
/** Past this age SubRouter is not writing (it writes every minute), so every credit row draws `--`. */
export const CREDITS_STALE_MS = 10 * 60_000;
/** The word a credit row shows in place of its dollars when it cannot be sent a request (SubRouter ISA ISC-152). */
const CREDIT_WORD: Record<string, string> = { spent: "spent", expired: "expired", dead: "dead", missing: "no key", billed: "not routed", unlinked: "not linked" };

/** The percent of a reading left, 0 to 100; null when either figure is unknown. */
const creditPct = (left: number | null, reading: number | null): number | null =>
  left === null || reading === null || reading <= 0 ? null : Math.max(0, Math.min(100, Math.round((left / reading) * 100)));
const isoMs = (v: string | null | undefined): number | null => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

/** The cache when it is readable and fresh, else null; a cache with a usable shape but an old `at` is `stale`. */
function creditCache(c: CreditCacheInput | null, now: number): { rows: CreditCacheInput["credits"]; stale: boolean } | null {
  if (!c || !Array.isArray(c.credits)) return null;
  const rows = c.credits.filter((r) => r && typeof r.slug === "string" && typeof r.state === "string");
  if (rows.length === 0) return null;
  const at = isoMs(c.at);
  return { rows, stale: at === null || now - at > CREDITS_STALE_MS };
}

/** The collapsed Team area (ISC-246): one TM row named as the first seat's organization, its W cell the dollars spent over
 *  every seat with a reading against their summed caps, grey when any of those readings is an old one. No seat with a reading
 *  draws `--`; no seat draws no row. */
export function teamTotalChip(seats: ChipData[]): ChipData | null {
  if (seats.length === 0) return null;
  const read = seats.filter((c) => c.spend);
  const spend = read.length ? { usedCents: read.reduce((s, c) => s + c.spend!.usedCents, 0), limitCents: read.reduce((s, c) => s + c.spend!.limitCents, 0) } : null;
  const usedWk = spend ? Math.round(spend.usedCents / spend.limitCents * 100) : null;
  const first = seats[0]!;
  const org = (first.forms?.[0] ?? first.name).split(" | ")[0]!;
  return { ...first, slug: "team:all", name: org, forms: org === "Team" ? [org] : [org, "Team"], usedWk, spend, state: usedWk === null || read.some((c) => c.state === "stale") ? "stale" : spendLevel(usedWk) };
}

/** Each Anthropic account's email by slug, from the accounts registry, team-org entries left out (SubRouter ISA ISC-215). */
export function creditEmails(path: string = process.env.LIFEOS_ACCOUNTS_REGISTRY || lifeosPath("USER", "CONFIG", "anthropic-accounts.json")): Map<string, string> {
  return poolRegistry(path).creditEmails;
}

/** The harness every credit row names, so the AP credits rows read like the plan rows. */
const API_HARNESS = "Anthropic API";

/**
 * One AP row per credit, in cache order (SubRouter ISA ISC-150, ISC-152, ISC-154, ISC-215): named `Anthropic API | <email>`
 * like the other plan rows, the account's nickname standing in when the registry has no email or obfuscation is on; the
 * percent of its Console reading left in W, the time to its expiry in the W reset cell, N/A in every Fable cell. No dollars
 * in the name: the W percent carries what is left. Spent and expired read 0%; a state W cannot show (`dead`, `no key`,
 * `not routed`, `not linked`) follows the name. No reading draws `--`. A stale cache keeps every row's last figures, grey (ISC-247).
 */
export function creditChips(c: CreditCacheInput | null, now: number, obfuscate = false, emails: Map<string, string> = creditEmails()): ChipData[] {
  const cache = creditCache(c, now);
  if (!cache) return [];
  const rows = cache.rows.map((r) => {
    const nick = slugName(r.slug);
    const email = obfuscate ? null : emails.get(r.slug) ?? null;
    const local = email ? email.slice(0, email.lastIndexOf("@")) : nick;
    const named = (tail: string): string[] => [`${API_HARNESS} | ${email ?? nick}${tail}`, `${API_HARNESS} | ${local}${tail}`, `${nick}${tail}`, `API ${nick}`];
    const base = { slug: `credit:${r.slug}`, vendor: "AP" as const, left5: undefined, leftFb: undefined, resets: null, fiveResetAt: null };
    const expires = isoMs(r.expires);
    const wkResetIn = expires !== null ? untilMs(expires, now) : null;
    const word = Object.hasOwn(CREDIT_WORD, r.state) ? CREDIT_WORD[r.state] : undefined;
    const known = (v: number | null): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const access = word ? word.charAt(0).toUpperCase() + word.slice(1) : "Key ready";
    const credit = (usdLeft: number | null) => ({ usdLeft, expiresAt: expires });
    // A held credit with a Console reading shows in W the share of its grant left at that reading (ISC-156), with why it is
    // held after the name; it never counts in the collapsed total, which sums only what SubRouter can send to.
    if ((r.state === "billed" || r.state === "unlinked") && known(r.usdLeft) !== null) {
      const f = named(` · ${word}`);
      return { ...base, name: f[0]!, forms: f, leftWk: creditPct(r.usdLeft, r.usdReading), state: "stale" as const, wkResetIn, access, credit: credit(known(r.usdLeft)) };
    }
    if (word !== undefined) {
      // Spent and expired have nothing left to send on: 0% says it. Dead, no-key and held credits are unknown here: --, so
      // the word stays.
      const gone = r.state === "spent" || r.state === "expired";
      const f = named(gone ? "" : ` · ${word}`);
      // A credit past its expiry has no expiry left to time: N/A, not a missing reading (ISC-234).
      return { ...base, name: f[0]!, forms: f, leftWk: gone ? 0 : null, state: "spent" as const, wkResetIn, access, credit: credit(gone ? 0 : null), ...(expires !== null && expires <= now ? { noLongReset: true } : {}) };
    }
    const leftWk = creditPct(known(r.usdLeft), known(r.usdReading));
    const f = named("");
    return { ...base, name: f[0]!, forms: f, leftWk, state: leftWk === null ? ("open" as const) : levelOf(leftWk), wkResetIn, access, credit: credit(known(r.usdLeft)) };
  });
  // An old cache keeps each credit's last figures and draws them grey; what the key can do now is not known (ISC-247).
  return cache.stale ? rows.map((c) => ({ ...c, state: c.state === "spent" ? ("spent" as const) : ("stale" as const), access: CREDIT_UNREAD })) : rows;
}

/**
 * The collapsed AP row (SubRouter ISA ISC-151, ISC-215): `Anthropic API`, the dollars left over every usable credit (ready,
 * not at $0) as a percent of their readings in W, and the soonest expiry among them in the W reset cell. None usable reads
 * 0%; a stale cache keeps the last figure, grey (ISC-247).
 */
export function creditTotalChip(c: CreditCacheInput | null, now: number): ChipData | null {
  const cache = creditCache(c, now);
  if (!cache) return null;
  const forms = [API_HARNESS, "API"];
  const base = { slug: "credit:total", vendor: "AP" as const, name: API_HARNESS, forms, left5: undefined, leftFb: undefined, resets: null, fiveResetAt: null };
  const usable = cache.rows.filter((r) => r.state === "ready" && !(typeof r.usdLeft === "number" && r.usdLeft <= 0)
    && !((isoMs(r.expires) ?? Infinity) <= now));
  if (usable.length === 0) return { ...base, leftWk: 0, state: "spent", wkResetIn: null, noLongReset: true };
  const known = usable.filter((r) => typeof r.usdLeft === "number" && typeof r.usdReading === "number");
  const left = known.reduce((a, r) => a + r.usdLeft!, 0), reading = known.reduce((a, r) => a + r.usdReading!, 0);
  const leftWk = known.length > 0 ? creditPct(left, reading) : null;
  const soonest = usable.map((r) => isoMs(r.expires)).filter((t): t is number => t !== null);
  return { ...base, leftWk, state: cache.stale ? "stale" : leftWk === null ? "open" : levelOf(leftWk), wkResetIn: soonest.length > 0 ? untilMs(Math.min(...soonest), now) : null };
}

/** What a row shows for a window its plan does not have: N/A, never a figure. */
const NA_TEXT = (_narrow: boolean): string => "N/A";

/** A reset cell for a window a Codex plan does not have (2026-10-13: every cell says something). */
const NO_WINDOW = "N/A";

/** Which window the one reset cell times: the weekly unless only the ST window exists or it resets sooner. */
const resetWindow = (c: ChipData): "wk" | "fb" | null => {
  const wk = !c.noLongReset && !(c.leftWk === undefined && c.usedWk === undefined), fb = c.leftFb !== undefined;
  if (!wk && !fb) return null;
  if (!wk) return "fb";
  if (!fb) return "wk";
  const a = c.wkResetIn ?? null, b = c.fbResetIn ?? null;
  return a === null && b !== null ? "fb" : a !== null && b !== null && b < a ? "fb" : "wk";
};
/** The earlier reset, for callers that display one clock. */
export const resetText = (c: ChipData): string => {
  const w = resetWindow(c);
  return w === null ? NO_WINDOW : untilText(w === "fb" ? c.fbResetIn : c.wkResetIn);
};
/** Two reset cells, one for the long reset time and one for the short (SubRouter ISA ISC-224): LR times the long (weekly) window, SR
 *  the short-term (ST) window, each N/A when the row has no such window. */
export const longResetText = (c: ChipData): string =>
  c.noLongReset || (c.leftWk === undefined && c.usedWk === undefined) ? NO_WINDOW : untilText(c.wkResetIn);
export const shortResetText = (c: ChipData): string => (c.leftFb === undefined ? NO_WINDOW : untilText(c.fbResetIn));

/** Separates the remaining amounts from the reset clock and held resets at the right edge. */
export const RESET_SEP = " │";

/** The pool total heads the columns, so its cells carry a two-letter prefix: WK for the
 *  weekly amount left, ST for the short-term window left, whichever plan has one: a Claude row's Fable
 *  window, an Antigravity or Codex row's five-hour window. RT is the reset timing, RN the number of resets held.
 *  Account rows stay bare, and a narrow pane drops them with the % signs. */
export const COL_PREFIX = { wk: "WK:", fb: "ST:", lreset: "LR:", sreset: "SR:", held: "RN:" } as const;
/** What a window's cell reads: percent AVAILABLE, the room left, never the amount used.
 *  A spend row (AN) carries percent of budget used, so its cell reads the budget left, 0 once past it. */
export const usedText = (v: number, spend = false): number => (spend ? Math.max(0, Math.min(100, 100 - v)) : v);

const weeklyAmount = (c: ChipData): Left =>
  typeof c.usedWk === "number" ? usedText(c.usedWk, c.vendor !== "TM") : c.leftWk;

/** Extra cells every number column takes, so the account rows line up under the prefixed total; none when narrow. */
const prefixW = (narrow: boolean): number => (narrow ? 0 : 3);

/** One chip's text: arrow slot, email padded to `nameW`, then WK and FB left, the divider, time to the next reset, resets held. `narrow` drops the % signs. */
export function chipText(c: ChipData, active: boolean, narrow: boolean, nameW = 4, w = colWidth(narrow)): string {
  const lw = w + prefixW(narrow);
  const pre = (t: string, p: string) => (t && c.dots && !narrow ? p + t : t).padStart(lw);
  const n = (v: Left, p: string) => pre(v === undefined ? NA_TEXT(narrow) : v === null ? "--" : String(v) + (narrow ? "" : "%"), p);
  const cell = nameCell(c, nameW);
  const name = cell.base + cell.suffix;
  const rs = pre(noHeld(c.vendor) ? NO_WINDOW : (c.resets ?? null) === null ? "--" : String(c.resets), COL_PREFIX.held);
  const blank = "".padStart(lw);
  const body = c.state === "error"
    ? `${name} ${"login".padStart(lw)} ${"✗".padStart(lw)}${RESET_SEP} ${blank} ${blank} ${blank}`
    : `${name} ${n(c.leftFb, COL_PREFIX.fb)} ${n(weeklyAmount(c), COL_PREFIX.wk)}${RESET_SEP} ${pre(shortResetText(c), COL_PREFIX.sreset)} ${pre(longResetText(c), COL_PREFIX.lreset)} ${rs}`;
  return `${active ? MARK.arrow : " "}${body}${narrow ? "" : " "}`;
}

/**
 * Cells per number column: room for the spelled-out heads at full size, the WK/FB form when the pane is narrow.
 */
export const colWidth = (narrow: boolean): number => (narrow ? 3 : 8);
/** Full-size column widths, roomiest first; 4 still holds "100%". */
export const WIDE_COLS = [8, 7, 6, 5, 4] as const;
/** The narrowest column that still holds the spelled-out heads. */
const SPELLED_W = 6;

/** The weekly cells carry the numbers that matter, so they are always bold; the Fable cells matter much less, so they
 *  fade halfway toward the comment grey and are never bold (SubRouter ISA ISC-89). */
const boldEsc = (esc: string | undefined): string | undefined => (esc === undefined || esc.startsWith("\x1b[1m") ? esc : `\x1b[1m${esc}`);
const GREY = CHIP.stale.fg.split(";").map(Number);
export const fadeEsc = (esc: string | undefined): string | undefined =>
  esc?.replace("\x1b[1m", "").replace(/\x1b\[(3[0-7]|9[0-7])m/, "\x1b[2;$1m").replace(/38;2;(\d+);(\d+);(\d+)m/, (_m, ...rgb: string[]) => `38;2;${rgb.slice(0, 3).map((v, i) => Math.round((Number(v) + GREY[i]!) / 2)).join(";")}m`);

/** The W amount column runs as a vertical band: a tint one step
 *  above the row's own ground, carried through the dotted rules so it reads as one column (SubRouter ISA ISC-90). */
export const W_BAND = { plain: "\x1b[48;2;41;46;66m", active: "\x1b[48;2;72;80;118m", pool: "\x1b[48;2;66;52;100m", fleet: "\x1b[48;2;38;72;90m" } as const;
/** Where the W band sits, in cells after the vendor tag: [start, width] for the amount column only; the W reset is bold
 *  but unbanded. The band is only as wide as the widest W text (`inner`), plus one space each side,
 *  the trailing one taken from the next cell's gap, so row widths do not change (SubRouter ISA ISC-91). */
export const wBandSpans = (nameW: number, lw: number, inner = lw): [number, number][] => [[1 + nameW + (lw + 1) + lw - inner, inner + 2]];

/** The W amount cell's text as drawn, prefix included, so the band can fit the widest one. */
export function wCellText(c: ChipData, narrow: boolean): string {
  if (c.state === "error") return "login";
  const v = weeklyAmount(c);
  const t = v === undefined ? NA_TEXT(narrow) : v === null ? "--" : String(v) + (narrow ? "" : "%");
  return (c.dots && !narrow ? COL_PREFIX.wk : "") + t;
}

/** One chip as pieces: the email in plain text, each number in its own level colour, bold on the active row. */
export function chipPieces(c: ChipData, active: boolean, narrow: boolean, nameW = 4, w = colWidth(narrow), bold = active, bandW?: number): Piece[] {
  const fg = (o: Openness) => `${bold ? "\x1b[1m" : ""}\x1b[38;2;${CHIP[o].fg}m`;
  const out: Piece[] = [{ text: active ? MARK.arrow : " ", color: active ? ANSI.arrow : undefined }];
  if (c.dots) out.push(...poolNamePieces(c, nameW));
  else {
    const cell = nameCell(c, nameW);
    const lg = VENDOR_LOGO[c.vendor];
    if (lg && cell.base.startsWith(`${lg.glyph} `)) {
      out.push({ text: lg.glyph, color: lg.color }, { text: cell.base.slice(lg.glyph.length), color: active ? ANSI.name : ANSI.dimName });
    } else out.push({ text: cell.base, color: active ? ANSI.name : ANSI.dimName });
    if (cell.suffix) out.push({ text: cell.suffix, color: `${bold ? "\x1b[1m" : ""}${ANSI.warn}` });
  }
  const lw = w + prefixW(narrow);
  const blank = "".padStart(lw);
  const band = active ? W_BAND.active : c.dots ? W_BAND.pool : c.head ? W_BAND.fleet : W_BAND.plain;
  // The band's inner width: the widest W text in the section, never wider than the column.
  const inner = Math.min(lw, bandW ?? lw);
  if (c.state === "error") {
    // Short first (ISC-225): the ST cell, then the banded WK cell, whose trailing band space is the divider's own gap.
    out.push({ text: ` ${"login".padStart(lw)}`, color: fg("error") });
    out.push({ text: " ".repeat(lw - inner) });
    out.push({ text: ` ${"✗".padStart(inner)} `, color: band + fg("error") });
    out.push({ text: RESET_SEP.slice(1), color: ANSI.dim });
    out.push({ text: ` ${blank} ${blank} ${blank}` });
  } else {
    const clockOf = (t: string) => `${bold ? "\x1b[1m" : ""}${/^(\d\d:\d\d|\d+[hm])$/.test(t) ? (bold ? ANSI.soon : ANSI.dimSoon) : bold ? ANSI.name : ANSI.dimName}`;
    // One number cell after its gap: on the pool total a dim one-letter prefix, so only the number takes its colour.
    // A banded (W) cell also takes the next cell's leading space, so the band has a space on each side of its number.
    let taken = 0;
    const cell = (t: string, prefix: string, color: string | undefined, bg?: string) => {
      const p = t && c.dots && !narrow ? prefix : "";
      const pad = " ".repeat(Math.max(0, lw - p.length - t.length + 1 - taken));
      taken = 0;
      if (!bg) {
        out.push({ text: pad });
        if (p) out.push({ text: p, color: ANSI.dim });
        out.push({ text: t, color });
        return;
      }
      // Only the last `inner + 1` cells before the text's end are banded: one space, then the widest W text.
      const lead = Math.max(0, pad.length - Math.max(0, inner + 1 - p.length - t.length));
      if (lead) out.push({ text: pad.slice(0, lead) });
      if (pad.length > lead) out.push({ text: pad.slice(lead), color: bg });
      if (p) out.push({ text: p, color: bg + ANSI.dim });
      out.push({ text: t, color: bg + (color ?? "") });
      out.push({ text: " ", color: bg });
      taken = 1;
    };
    const levels: Openness[] = [];
    const spend = typeof c.usedWk === "number";
    // Short first, then long (ISC-225).
    for (const [v, prefix, isWk] of [[c.leftFb, COL_PREFIX.fb, false], [spend ? c.usedWk : c.leftWk, COL_PREFIX.wk, true]] as const) {
      // A window the plan does not have reads N/A in the comment grey (SubRouter ISA ISC-87; was 100% from 2026-10-09).
      const na = v === undefined;
      const t = na ? NA_TEXT(narrow) : v === null ? "--" : String(isWk ? weeklyAmount(c) : v) + (narrow ? "" : "%");
      const unread = c.state === "stale" || (isWk ? c.unreadCols?.wk : c.unreadCols?.fb) === true;
      const level: Openness = na || v === undefined ? "stale" : unread ? "stale" : spend && isWk && typeof v === "number" ? spendLevel(v) : levelOf(v);
      levels.push(level);
      const color = na ? `${active ? "\x1b[1m" : ""}\x1b[38;2;${CHIP.stale.fg}m` : v === undefined ? undefined : fg(level);
      if (isWk) cell(t, prefix, boldEsc(color), band);
      else cell(t, prefix, fadeEsc(color));
    }
    // On every row, a window that is not green draws its reset in exactly its amount's colour.
    const resetColor = (t: string, level: Openness) => (t && HOT.has(level) ? fg(level) : clockOf(t));
    const [lFb, lWk] = levels as [Openness, Openness];
    // The two reset clocks sit behind the divider (ISC-224), in the email's colour
    // (a clock, not a level), hour-scale in cyan, and in their window's amount colour when that window is not green.
    // LR, the weekly reset, is bold like its amount; SR, the short-term reset, fades like ST.
    // The banded WK cell's trailing space is the divider's own leading gap.
    out.push({ text: taken ? RESET_SEP.slice(1) : RESET_SEP, color: ANSI.dim });
    taken = 0;
    const tL = longResetText(c), tS = shortResetText(c);
    cell(tS, COL_PREFIX.sreset, tS === NO_WINDOW ? `${active ? "\x1b[1m" : ""}\x1b[38;2;${CHIP.stale.fg}m` : fadeEsc(resetColor(tS, lFb)));
    cell(tL, COL_PREFIX.lreset, boldEsc(resetColor(tL, lWk)));
    // Resets held, at the far right: green when there is one to spend, the comment grey for none or unknown.
    const held = c.resets ?? null;
    // Google spend has no reset grants to hold, so its cell reads N/A.
    cell(noHeld(c.vendor) ? NO_WINDOW : held === null ? "--" : String(held), COL_PREFIX.held, fg(held !== null && held > 0 ? "open" : "stale"));
  }
  if (!narrow) out.push({ text: " " });
  return out;
}

/** One account's dot: hollow only when we cannot use the account, because it cannot be read (no login, or no fresh
 *  poll) or a window is spent; low but usable stays a filled red dot. */
export const dotGlyph = (o: Openness): string => (o === "spent" || o === "stale" || o === "error" ? "○" : "●");

/** The pool total's name column: its first word (SUBS, or the payment label when the section draws it) in purple,
 *  one dot per account in its level colour (dotGlyph), then the rest of the name.
 *  Cut to `nameW` cells and padded out to it. */
function poolNamePieces(c: ChipData, nameW: number): Piece[] {
  const dots = c.dots ?? [];
  const head = c.name.slice(0, c.name.indexOf(" ") + 1);
  const pieces: Piece[] = [{ text: head, color: POOL_TAG }];
  for (const o of dots) pieces.push({ text: dotGlyph(o), color:`\x1b[38;2;${CHIP[o].fg}m` });
  const rest = c.name.slice(head.length + dots.length);
  const star = rest.indexOf(BEST_MARK);
  if (star < 0) pieces.push({ text: rest, color: ANSI.name });
  else pieces.push({ text: rest.slice(0, star), color: ANSI.name }, { text: BEST_MARK, color: BEST_COLOR }, { text: rest.slice(star + 1), color: ANSI.name });
  const cut = clip(pieces, nameW);
  const pad = nameW - cellWidth(cut.map((p) => p.text).join(""));
  if (pad > 0) cut.push({ text: " ".repeat(pad) });
  return cut;
}

/** Terminal cell width: astral-plane pictographs (emoji) take two cells, everything else one (public Width.ts). */
export { cellWidth };

function paint(pieces: Piece[], color: boolean): string {
  return pieces.map((p) => (color && p.color ? `${p.color}${p.text}${ANSI.reset}` : p.text)).join("");
}

/** Cut pieces to at most `max` cells, ending in an ellipsis when anything was dropped. */
function clip(pieces: Piece[], max: number): Piece[] {
  const total = cellWidth(pieces.map((p) => p.text).join(""));
  if (total <= max) return pieces;
  if (max <= 0) return [];
  const out: Piece[] = [];
  let used = 0;
  const budget = max - 1;
  for (const p of pieces) {
    let t = "";
    for (const ch of p.text) {
      const cw = cellWidth(ch);
      if (used + cw > budget) break;
      t += ch;
      used += cw;
    }
    if (t) out.push({ text: t, color: p.color });
    if (t.length < p.text.length) break;
  }
  out.push({ text: "…" });
  return out;
}

/** The desk switcher's state file as the status line reads it: on or off, and when it last ticked. */
export interface DeskInput { on?: unknown; at?: unknown }
/** The switcher ticks every 15 s, so a state older than this means it stopped. */
export const DESK_FRESH_MS = 2 * 60_000;
/** True while SubRouter's desk switcher is on and ticking: a direct session is then a pooled one (SubRouter ISA ISC-170). */
export function deskOn(desk: DeskInput | null | undefined, now: number): boolean {
  if (!desk || desk.on !== true || typeof desk.at !== "string") return false;
  const at = Date.parse(desk.at);
  return Number.isFinite(at) && now - at <= DESK_FRESH_MS && at - now <= 60_000;
}

export interface PoolSources {
  state: { accounts?: unknown } | null;
  /** Slugs out of the pool, from the registry (outOfPool); absent means none. */
  out?: ReadonlySet<string>;
  teamNames?: ReadonlyMap<string, string | undefined>;
  codex?: CodexCache | null;
  /** The Antigravity quota reading for the first AN row; absent or null draws no row. */
  antigravity?: AntigravityQuotaInput | null;
  /** Each Anthropic account's email by slug for the AP rows; absent reads the accounts registry. */
  creditEmails?: Map<string, string>;
  /** SubRouter's credit cache for the AP rows (SubRouter ISA ISC-150, ISC-151); absent, null or empty draws none. */
  credits?: CreditCacheInput | null;
}

export interface SectionInput extends PoolSources {
  env: Record<string, string | undefined>;
  poolUrl: string | null;
  served: ServedMap | null;
  login?: Login | null;
  /** Google Cloud spend for the second AN row (StatusLineMoney googleSpend); absent or null draws no row. */
  google?: GoogleSpendInput | null;
  /** SubRouter's desk switcher state (SubRouter ISA F12, ISC-170); a fresh `on` labels a direct session SUBROUTER. */
  desk?: DeskInput | null;
  sessionId?: string;
  /** This session's own windows, percent used, from Claude Code's status-line stdin; drawn on a stale active row in a DIRECT session only. */
  live?: { five: number | null; week: number | null; fable?: number | null } | null;
  /** When this session's 5-hour window resets, epoch ms; fills the active row's AT cell when its reading has none. */
  fiveResetAt?: number | null;
  now: number;
  cols: number;
  color?: boolean;
  /** True while obfuscation is on: every chip is named by nickname, never by email. */
  obfuscate?: boolean;
  /** The local model hosts' reading (STATUSLINE/producers/LocalHosts.ts, epoch seconds): which model each Fleet machine has
   *  loaded; absent, null or stale, a Fleet row draws no model part. */
  local?: LocalHostsInput | null;
  /** The Fleet reading (STATUSLINE/producers/LocalHosts.ts fleetRefresh, epoch seconds), written from Fleet's check: each
   *  enrolled machine with its reach, capabilities, slots and measured figures; absent or null draws no FL rows (Fleet ISA F5). */
  fleet?: FleetInput | null;
  /** The Fleet machines this session is using (Fleet ISA ISC-1126), read by the status line from its own root; absent marks none. */
  fleetMine?: string[];
  /** False draws the section collapsed, one row per type (SubRouter ISA ISC-115). Absent draws every row. It is the
   *  value for every area `open` does not name. */
  expanded?: boolean;
  /** Which of the three lists draw open (SubRouter ISA ISC-182): the Claude accounts, the API credits, the Fleet machines.
   *  The status line reads it from SubrouterView.ts, which defaults to all collapsed. */
  open?: Partial<OpenAreas>;
}
export interface OpenAreas { claude: boolean; team: boolean; api: boolean; fleet: boolean }

/** The local-host cache the statusline refresher writes: every host the local lane lists, up or down, with its models. */
export interface LocalHostsInput { at: number; hosts: { host: string; up: boolean; models: string[]; loaded: string[] }[] }
/** The Fleet cache the statusline refresher writes from Fleet's check (Fleet ISA ISC-5): one row per enrolled machine. */
export interface FleetInput { at: number; hosts: { host: string; reach: boolean; inference: boolean; jobs: boolean; slots: number; cores: number | null; ramGb: number | null; gpuGb: number | null; why?: { inference?: string; jobs?: string };
  /** Whose memory its GPU uses (Fleet ISA ISC-96, ISC-97): the cards' own, the machine's RAM, or no GPU; absent on an older reading. */
  gpuMem?: "own" | "shared" | "none";
  os?: "macos" | "linux"; osVersion?: string; chip?: string; gpu?: string; model?: string;
  /** The coordinator itself (Fleet ISA ISC-55). */
  self?: boolean;
  /** Behind the official Fleet install on an auto piece (Fleet ISA ISC-231): its dot draws amber. */
  installBehind?: boolean;
  /** What an up machine is struggling with (Fleet ISA ISC-250): its dot draws red and its row says so. */
  trouble?: "memory" | "disk" | "overloaded";
  /** Load about a minute old, chosen by STATUSLINE/producers/LocalHosts.ts withFleetLoad (Fleet ISA ISC-48, ISC-50). */
  load?: FleetLoadIn;
  /** What it is running now, from Fleet's activity read (STATUSLINE/producers/LocalHosts.ts withFleetActivity, Fleet ISA
   *  ISC-93): work on the machine itself and skiffs out from it; null when its read failed, absent with no fresh reading. */
  runs?: { ship: number; skiff: number; mode?: string; gpuPct?: number;
    jobs?: { kind: string; label: string; gpu?: boolean; pct?: number; startedAt?: string }[];
    skiffs?: { label: string | null; startedAt?: string }[] } | null;
  /** The runs Fleet placed on it that are still out, from the use rows of every session (STATUSLINE/producers/LocalHosts.ts
   *  withFleetOut, Fleet ISA ISC-1551); absent with none. */
  placed?: { kind: string; label: string; startedAt?: string; mine?: boolean }[] }[] }
/** One machine's load: 1-minute load average and its share of the cores, memory in use and its share of RAM. */
export interface FleetLoadIn { load1: number; cpuPct: number; memUsedGb: number; memPct: number;
  /** Memory in use on the cards themselves, where they have their own (Fleet ISA ISC-96). */
  gpuMemUsedGb?: number }
type FleetHostIn = FleetInput["hosts"][number];

/** Nerd Font logos (Ghostty and kitty carry the symbols built in), each in its maker's colour (Fleet ISA ISC-42). */
export const FLEET_LOGO = {
  apple: { glyph: "\uF179", color: "\x1b[38;2;192;202;245m" },
  ubuntu: { glyph: "\uF31B", color: "\x1b[38;2;233;84;32m" },
  linux: { glyph: "\uF17C", color: "\x1b[38;2;224;175;104m" },
  // The terminal font has no NVIDIA logo, so its eye stands in, in NVIDIA green.
  nvidia: { glyph: "\u25C9", color: "\x1b[38;2;118;185;0m" },
} as const;

/** Model companies on the SUBROUTER rows (SubRouter ISA ISC-136): Google is its real logo; the font has none for
 *  Anthropic or OpenAI, so Claude's spark and a hexagon knot stand in. */
export const VENDOR_LOGO: Partial<Record<Vendor, { glyph: string; color: string }>> = {
  CC: { glyph: "\u273B", color: "\x1b[38;2;217;119;87m" },
  // The Anthropic API rows carry Anthropic's own spark, the same mark and clay colour as the Claude rows (SubRouter ISA
  // ISC-215).
  AP: { glyph: "\u273B", color: "\x1b[38;2;217;119;87m" },
  CO: { glyph: "\u232C", color: "\x1b[38;2;220;224;240m" },
  AN: { glyph: "\uF1A0", color: "\x1b[38;2;66;133;244m" },
};

/** Who made the machine: NVIDIA for a Spark or an NVIDIA card, Apple for a Mac, else its Linux. */
function fleetMaker(h: FleetHostIn): "apple" | "nvidia" | "ubuntu" | "linux" | undefined {
  if (/GB10|NVIDIA|RTX|GeForce/i.test(h.gpu ?? "")) return "nvidia";
  if (h.os === "macos") return "apple";
  if (h.os === "linux") return /ubuntu/i.test(h.osVersion ?? "") ? "ubuntu" : "linux";
  return undefined;
}

/** Like machines sit together (Fleet ISA ISC-43): Macs, then NVIDIA, then other Linux, each by chip; roster order within. */
export function fleetOrder<T extends FleetHostIn>(hosts: T[]): T[] {
  const rank = { apple: 0, nvidia: 1, ubuntu: 2, linux: 3 } as const;
  const key = (h: T) => { const m = fleetMaker(h); return [m ? rank[m] : 4, m ? (fleetSpec(h)[1] ?? "") : ""] as const; };
  return hosts.map((h, i) => ({ h, i, k: key(h) })).sort((a, b) => a.k[0] - b.k[0] || a.k[1].localeCompare(b.k[1], undefined, { numeric: true }) || a.i - b.i).map((x) => x.h);
}

function fleetLogo(h: FleetHostIn): { glyph: string; color: string } | undefined {
  const m = fleetMaker(h);
  return m ? FLEET_LOGO[m] : undefined;
}

/** The machine's spec, longest first: OS and version, chip, cores, RAM; then chip and RAM. Empty before a check read it. */
export function fleetSpec(h: FleetHostIn): string[] {
  if (!h.os) return [];
  const os = h.os === "macos" ? (h.osVersion ? `macOS ${h.osVersion}` : "macOS")
    : h.osVersion ? (h.osVersion.match(/^([A-Za-z]+)\D*?(\d+(?:\.\d+)?)/)?.slice(1).join(" ") ?? h.osVersion.split(" ")[0]!) : h.os === "linux" ? "Linux" : "";
  const chip = fleetChipName(h);
  const ram = h.ramGb != null ? `${h.ramGb}G` : "";
  const cores = h.cores != null ? `${h.cores}c` : "";
  const full = [os, chip, cores, ram].filter(Boolean).join(" · ");
  const short = [chip, ram].filter(Boolean).join(" · ");
  return [...new Set([full, short].filter(Boolean))];
}
/** Past this age the Fleet reading draws `Fleet --` and hollow dots, never figures (Fleet ISA ISC-22); the same limit as LocalHosts.ts. */
const FLEET_STALE_S = 1800;
/** The FL tag in the theme cyan (Tokyo Night #7DCFFF). */
const FLEET_TAG = B + T.cyan;
/** The Fleet header's label, symbol and band: caps like SUBROUTER, a desktop monitor for the machines, a dim cyan ground
 *  (ISC-40). The symbol is the desktop-computer emoji with its variation selector, and it must stay in the glyph table
 *  (hooks/lib/glyph-core.ts, `fleet`). The frame uses a Nerd Font monitor plus a space to reserve two cells
 *  because terminals can render the emoji at different widths. */
export const FLEET_LABEL = "FLEET";
export const FLEET_SYMBOL = String.fromCodePoint(0x1f5a5, 0xfe0f); // the desktop-computer emoji with its variation selector
const FLEET_BG = "\x1b[48;2;24;50;64m";
/** Past this age a local-host reading is not trusted for what a machine has loaded; the same limit as LocalHosts.ts. */
const LOCAL_STALE_S = 600;

/** A model's short name: its ladder label when the roster has one (QWEN), else the tag with no namespace or variant;
 *  under obfuscation a model off the roster reads `other`, so a stream never shows a private model's name. */
function localModelName(m: string, obfuscate = false): string {
  const lane = laneForUse(m);
  return LANE_ROSTER.find((r) => r.lane === lane)?.label ?? (obfuscate ? "other" : m.replace(/^.*\//, "").replace(/:.*$/, ""));
}

const hostName = (h: string): string => h.charAt(0).toUpperCase() + h.slice(1);

/** A host chip with every number cell N/A, as a machine has no plan windows (SubRouter ISA ISC-87, ISC-88). */
function hostChip(slug: string, forms: string[], level: Openness): ChipData {
  return { slug, name: forms[0]!, forms, vendor: "FL", left5: undefined, leftWk: undefined, leftFb: undefined, state: level,
    resets: null, wkResetIn: null, fiveResetAt: null, hostDot: level };
}

/** One Fleet row, laid out by its own width rather than the account columns, which hold no Fleet figures (Fleet ISA ISC-44). */
export interface FlRow {
  /** Logo, name and up dot; on the header FLEET and a dot per machine. Never dropped. */
  lead: Piece[];
  /** Type and specs after the lead, each in its own colour; when room is short the lowest `keep` goes first. A spec
   *  with `parts` draws them in place of its piece, each in its own colour; the piece's text is still their text. */
  specs: { piece: Piece; keep: number; kind: string; parts?: Piece[];
    /** The flexible cell only (ISC-103, ISC-106): its pieces for a given width, richest form that fits. */
    fit?: (w: number) => Piece[] }[];
  /** What the machine is doing, longest form first, drawn flush with the right edge (the header; machine rows use columns). */
  right: Piece[][];
  /** A machine row only: the cell where its name starts, so the MACHINE title sits over the names (ISC-75). */
  nameAt?: number;
}

/** Each kind of value on a Fleet row has its own Tokyo Night colour, so a row reads at a glance (Fleet ISA ISC-44). */
export const FL_COLOR = {
  name: T.text, type: B + T.magenta, os: T.blue, chip: T.cyan,
  cores: T.yellow, ram: T.green, gpu: T.cyan, quiet: T.subtle,
  // Pulse's fleet page fixes these three (Fleet ISA ISC-104): teal is native CPU work, purple is GPU work, the warm hand colour is a skiff VM (the theme's yellow slot here).
  total: T.blue, ship: B + T.cyan, gpuJob: B + T.magenta, skiff: B + T.yellow, model: T.blue, warn: "\x1b[38;2;255;158;100m", down: "\x1b[38;2;247;118;142m", up: "\x1b[38;2;158;206;106m",
} as const;

/** The machine's kind: its own model name (Mac mini, MacBook Pro), DGX Spark for a GB10, else Mac or Linux PC. */
export function fleetType(h: FleetHostIn): string {
  const m = (h.model ?? "").replace(/_/g, " ").trim().replace(/^NVIDIA /, "");
  const junk = !m || /O\.?E\.?M|System Product Name|Default string|To be filled/i.test(m);
  if (/GB10/i.test(h.gpu ?? "")) return !junk && /spark/i.test(m) ? m : "DGX Spark";
  if (!junk) return m;
  return h.os === "macos" ? "Mac" : h.os === "linux" ? "Linux PC" : "";
}

/** A load percentage's colour: green under 50, amber to 80, red above (Fleet ISA ISC-48). */
export const loadColor = (pct: number): string => (pct > 80 ? FL_COLOR.down : pct >= 50 ? FL_COLOR.warn : FL_COLOR.up);
/** A figure the way the load columns print it: one decimal under 10, whole above. */
const fig = (n: number): string => (n < 9.95 ? n.toFixed(1) : String(Math.round(n)));
/** The memory cell: GB in use over GB installed (ISC-61). */
const memCell = (usedGb: number, ramGb: number): string => `${fig(usedGb)}/${Math.round(ramGb)}G`;
/** The narrowest the memory cell is drawn, so an ordinary change in use never moves the column. */
const MEM_CELL_W = 8;
/** The memory cell's width for a set of rows: the widest cell among them, so the percentages line up for any size of machine (ISC-61). */
export const memCellWidth = (hs: { load?: FleetLoadIn; ramGb: number | null }[]): number =>
  Math.max(MEM_CELL_W, ...hs.map((h) => (h.load && h.ramGb ? memCell(h.load.memUsedGb, h.ramGb).length : 0)));
/** Label the CPU and memory values directly because the header has no title row (ISC-49). */
const cpuRun = (load1: number, pct: number): FlRow["specs"][number] =>
  ({ piece: { text: `CPU ${fig(load1).padStart(4)} ${String(pct).padStart(3)}%`, color: loadColor(pct) }, keep: 9, kind: "cpu" });
const memRun = (usedGb: number, ramGb: number, pct: number, w = MEM_CELL_W): FlRow["specs"][number] => {
  const parts: Piece[] = [{ text: "MEM ", color: loadColor(pct) }, ...memParts(usedGb, ramGb, pct, w)];
  return { piece: { text: parts.map((p) => p.text).join(""), color: loadColor(pct) }, keep: 9, kind: "mem", parts };
};
/** A memory figure in three colours (Fleet ISA ISC-77), so numerator and denominator read apart: the GB in
 *  use and the percentage in the load colour, the installed total in its own blue, so the two numbers never blur. */
export function memParts(usedGb: number, ramGb: number, pct: number, w = MEM_CELL_W): Piece[] {
  const used = fig(usedGb), total = `/${Math.round(ramGb)}G`;
  const pad = w - (used.length + total.length);
  return [...(pad > 0 ? [{ text: " ".repeat(pad) }] : []), { text: used, color: loadColor(pct) }, { text: total, color: FL_COLOR.total },
    { text: ` ${String(pct).padStart(3)}%`, color: loadColor(pct) }];
}

/**
 * The machine table's columns in reading order, each under its own title (Fleet ISA ISC-75): what the machine is, then
 * its load, then what it is doing. Numbers sit right-aligned under their titles. The keep sets what gives way when room
 * is short: OS, then cores, then type, then chip (ISC-44), then the model count, then the load figures (ISC-51); what it
 * is serving and its jobs never drop.
 */
export const FL_COLUMNS: { kind: string; title: string; keep: number; right?: boolean; flex?: boolean }[] = [
  { kind: "type", title: "TYPE", keep: 3 },
  { kind: "chip", title: "CHIP", keep: 4 },
  { kind: "os", title: "OS", keep: 1 },
  { kind: "cores", title: "CORES", keep: 2, right: true },
  { kind: "load", title: "LOAD", keep: 9, right: true },
  { kind: "cpu", title: "CPU", keep: 9, right: true },
  // Live GPU use (ISC-107): a Mac trains on its GPU at a few percent CPU, so CPU alone reads a busy machine as idle.
  { kind: "gpuuse", title: "GPU", keep: 8, right: true },
  { kind: "mem", title: "MEMORY", keep: 9, right: true },
  // The cards' own memory beside the system's, `shared` where the GPU uses the RAM (Fleet ISA ISC-97):
  // a Mac's GPU shares system memory, while other machines have cards with their own.
  { kind: "vram", title: "GPU MEM", keep: 7, right: true },
  // What the machine is running now, as Pulse's fleet page says it (Fleet ISA F15), in one short phrase
  // rather than separate serving, skiff, VM and slot columns. One column takes the row's spare width; model and slot counts live on Pulse.
  { kind: "now", title: "RUNNING NOW", keep: 11, flex: true },
];
/** The title row's colour: the quiet grey, bold, so it reads as a label and never as a value (ISC-75). */
export const FL_TITLE_COLOR = B + T.muted;
/** The most a gap between two table columns grows past its two cells when the row has room to spare. */
const FL_GAP_GROW = 3;
/** The most cells the RUNNING NOW column asks other columns to give way for, and the fewest it is drawn at (ISC-103). */
export const FL_NOW_WANT = 44;
export const FL_NOW_FULL = 80;
/** Columns with a keep up to this say what the machine is; above it, what it is doing. */
const FL_SPEC_KEEP = 4;
export const FL_NOW_MIN = 12;
/** The machine column's title, over the names. */
export const FL_MACHINE_TITLE = "MACHINE";

/** The chip a row names: GB10 for a Spark, the Apple chip without "Apple", an NVIDIA card without the brand, else the CPU. */
export function fleetChipName(h: FleetHostIn): string {
  const gpu = h.gpu ?? "";
  return /GB10/i.test(gpu) ? "GB10" : h.chip?.startsWith("Apple ") ? h.chip.slice(6) : /NVIDIA|RTX|GeForce/i.test(gpu) ? gpu.replace(/NVIDIA |GeForce /g, "") : cpuName(h.chip ?? "");
}
/** A CPU's marketing string cut to its model (Fleet ISA ISC-76): `Intel(R) Xeon(R) W-3245 CPU @ 3.20GHz` reads `Xeon W-3245`, so one long
 *  name can never push the rest of the table off the row. */
export const cpuName = (s: string): string =>
  s.replace(/\((R|TM)\)/gi, "").replace(/\s*@.*$/, "").replace(/\bCPU\b/g, "").replace(/^\s*(Intel|AMD)\s+/i, "").replace(/\s+\d+-Core\b/i, "").replace(/\bProcessor\b/i, "").replace(/\s+/g, " ").trim();

/**
 * Lays Fleet rows into `avail` cells together, as a table (Fleet ISA ISC-44): every row keeps the same specs, each kind
 * padded to one column, and its state flush right. Specs drop (lowest `keep` first) only once some row could not fit its
 * state in a form that still holds every part; the last resort is any state form, then the lead alone.
 */
export function flLines(rows: FlRow[], avail: number): Piece[][] {
  const w = (ps: Piece[]) => cellWidth(ps.map((p) => p.text).join(""));
  const kinds = [...new Set(rows.flatMap((r) => r.specs.map((s) => s.kind)))];
  const keepOf = new Map(rows.flatMap((r) => r.specs.map((s) => [s.kind, s.keep] as const)));
  const cuts = [-Infinity, ...[...new Set(keepOf.values())].sort((a, b) => a - b)];
  const lay = (cut: number, strict: boolean): Piece[][] | null => {
    const shown = kinds.filter((k) => keepOf.get(k)! > cut);
    const colW = new Map(shown.map((k) => [k, Math.max(0, ...rows.map((r) => cellWidth(r.specs.find((s) => s.kind === k)?.piece.text ?? "")))]));
    const out: Piece[][] = [];
    for (const r of rows) {
      const left: Piece[] = [...r.lead];
      shown.forEach((k, i) => {
        const s = r.specs.find((x) => x.kind === k);
        const cw = colW.get(k)!;
        if (!rows.some((x) => x.specs.length > 0)) return;
        const last = i === shown.length - 1;
        left.push({ text: "  " }, ...(s ? s.parts ?? [s.piece] : []), { text: last ? "" : " ".repeat(cw - cellWidth(s?.piece.text ?? "")) });
      });
      const forms = strict && r.right.length > 1 ? r.right.slice(0, -1) : r.right;
      const right = forms.find((f) => avail - w(left) - w(f) >= 2);
      if (!right) return null;
      out.push([...left, { text: " ".repeat(avail - w(left) - w(right)) }, ...right]);
    }
    return out;
  };
  for (const strict of [true, false]) for (const cut of cuts) { const got = lay(cut, strict); if (got) return got; }
  return rows.map((r) => { const c = clip(r.lead, avail); const g = avail - w(c); return g > 0 ? [...c, { text: " ".repeat(g) }] : c; });
}

/**
 * Lays the machine rows out as one table under a title row (Fleet ISA ISC-44, ISC-75): every column as wide as its
 * widest cell or title, numbers right-aligned, the row's spare cells shared out between the gaps so the table fills the
 * section, and the last column (SLOTS) flush with the right edge. Columns drop by their keep when the table cannot fit;
 * with no column fitting, the lead alone is drawn and there is no title row.
 */
export function flTable(rows: FlRow[], avail: number): { lines: Piece[][]; head: Piece[] } {
  const w = (ps: Piece[]) => cellWidth(ps.map((p) => p.text).join(""));
  const sp = (n: number): Piece[] => (n > 0 ? [{ text: " ".repeat(n) }] : []);
  const leadW = Math.max(0, ...rows.map((r) => w(r.lead)));
  const nameAt = rows[0]?.nameAt ?? 1;
  const cols = FL_COLUMNS.filter((c) => rows.some((r) => r.specs.some((s) => s.kind === c.kind)));
  const cellW = (c: { kind: string; title: string }) => Math.max(cellWidth(c.title), ...rows.map((r) => cellWidth(r.specs.find((s) => s.kind === c.kind)?.piece.text ?? "")));
  const draw = (shown: typeof cols, colW: number[], gap: number[]) => {
    const lay = (lead: Piece[], cell: (kind: string) => FlRow["specs"][number] | { piece: Piece } | undefined): Piece[] => {
      const out: Piece[] = [...lead, ...sp(leadW - w(lead))];
      shown.forEach((c, i) => {
        const s = cell(c.kind);
        // The flexible cell is left-aligned and unpadded: it draws the richest form that fits its width (ISC-106).
        // Padded to its full width, so every row is one length: the frame centres each row by its own width.
        if (c.flex) { const got = s ? ("fit" in s && s.fit ? s.fit(colW[i]!) : clip([s.piece], colW[i]!)) : []; out.push(...sp(gap[i]!), ...got, ...sp(colW[i]! - w(got))); return; }
        const pad = colW[i]! - cellWidth(s?.piece.text ?? "");
        out.push(...sp(gap[i]! + (c.right ? pad : 0)), ...(s ? ("parts" in s && s.parts) || [s.piece] : []), ...(c.right ? [] : sp(pad)));
      });
      return out;
    };
    const lines = rows.map((r) => lay(r.lead, (k) => r.specs.find((s) => s.kind === k)));
    const head = lay([...sp(nameAt), { text: FL_MACHINE_TITLE, color: FL_TITLE_COLOR }], (k) => ({ piece: { text: FL_COLUMNS.find((c) => c.kind === k)!.title, color: FL_TITLE_COLOR } }));
    return { lines, head };
  };
  const cuts = [-Infinity, ...[...new Set(cols.map((c) => c.keep))].sort((a, b) => a - b)];
  for (const cut of cuts) {
    const shown = cols.filter((c) => c.keep > cut);
    if (shown.length === 0) break;
    const flexAt = shown.findIndex((c) => c.flex);
    // The flexible column asks for its fullest row (ISC-103): what a machine is, which never changes (type, chip, OS, cores),
    // gives way for the whole of it up to FL_NOW_FULL; the live figures give way only until it has FL_NOW_WANT.
    const specsLeft = shown.some((c) => c.keep <= FL_SPEC_KEEP);
    const colW = shown.map((c) => (c.flex ? Math.min(specsLeft ? FL_NOW_FULL : FL_NOW_WANT, cellW(c)) : cellW(c)));
    const natural = leadW + colW.reduce((n, x) => n + 2 + x, 0);
    if (natural > avail) continue;
    // Spare cells widen each gap by up to FL_GAP_GROW, so a full table spreads out. What is left goes to the flexible
    // column when there is one, else before the last column, so a sparse table stays together and SLOTS still sits flush right.
    const extra = avail - natural;
    const grow = Math.min(FL_GAP_GROW, Math.floor(extra / shown.length));
    const rest = extra - grow * shown.length;
    const gap = shown.map((_, i) => 2 + grow + (flexAt < 0 && i === shown.length - 1 ? rest : 0));
    if (flexAt >= 0) colW[flexAt] = colW[flexAt]! + rest;
    return draw(shown, colW, gap);
  }
  // Nothing fits at full size: the flexible column alone, squeezed to what is left, before the names stand alone.
  const flex = cols.find((c) => c.flex);
  if (flex && avail - leadW - 2 >= FL_NOW_MIN) return draw([flex], [avail - leadW - 2], [2]);
  return { lines: rows.map((r) => { const c = clip(r.lead, avail); return [...c, ...sp(avail - w(c))]; }), head: [] };
}

/** How long ago, the way a status row says it: minutes to an hour and a half, hours to two days, then days. */
export function runAge(startedAt: string | undefined, nowMs: number): string {
  const t = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(t)) return "";
  const m = Math.max(1, Math.round((nowMs - t) / 60_000));
  return m < 90 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}
/** A job kind as a word, for a stream that must not show a label (obfuscation). */
const RUN_KIND_WORD: Record<string, string> = { vm: "VM", training: "Training", labelling: "Labelling", inference: "Inference", agent: "Agent", tool: "Tool", other: "Job" };
/** A label cut in its middle to `n` cells, keeping its start and its end, where run names differ (ISC-106). */
export function midCut(label: string, n: number): string {
  if (cellWidth(label) <= n) return label;
  if (n < 4) return label.slice(0, Math.max(0, n));
  const head = Math.ceil((n - 1) / 2), tail = n - 1 - head;
  return `${label.slice(0, head)}…${tail > 0 ? label.slice(-tail) : ""}`;
}

/**
 * What a machine is running, richest form first (Fleet ISA ISC-104, ISC-105, ISC-106), in the words and colours of Pulse's
 * fleet page: each native job by its label and age, teal on the CPU, purple with a `gpu` tag on the GPU, GPU jobs first;
 * a skiff out as `<label> skiff <age>`, several as `N skiffs`, in the hand orange; a loaded model as `<MODEL> loaded`;
 * `Idle` when there is nothing; `Read failed` when the machine's read failed; `--` with no fresh reading. The forms
 * shed ages, then fold every job after the first into `+N`; skiffs never fold. The last form is what fitRunning cuts.
 */
export function runningForms(runs: FleetHostIn["runs"], loaded: string[], degraded: boolean, nowMs: number, obfuscate = false, placed: NonNullable<FleetHostIn["placed"]> = []): Piece[][] {
  const Q = FL_COLOR.quiet, dot: Piece = { text: " · ", color: Q };
  const join = (items: Piece[][]): Piece[] => items.flatMap((it, i) => (i ? [dot, ...it] : it));
  const tail: Piece[][] = [];
  if (loaded.length) tail.push([{ text: `${loaded.join("+")} loaded`, color: FL_COLOR.model }]);
  if (degraded) tail.push([{ text: "degraded", color: FL_COLOR.warn }]);
  // What Fleet placed here and is still out (ISC-1551), ahead of anything the process read lists: Fleet knows it the
  // moment it starts, and the read can miss it. A skiff is left to the read while there is one, which already draws it.
  const outRuns = placed.filter((p) => !readShowsSkiff(p, runs));
  const placedText = (p: (typeof placed)[number]): string => {
    if (p.kind === "worker") {
      const cut = p.label.lastIndexOf("/"), lane = cut >= 0 ? p.label.slice(cut + 1) : "", slug = cut >= 0 ? p.label.slice(0, cut) : p.label;
      return obfuscate ? lane || "worker" : lane ? `${lane} ${slug}` : slug || "worker";
    }
    return obfuscate || !p.label || p.label === p.kind ? p.kind : `${p.kind} ${p.label}`;
  };
  const out = (p: (typeof placed)[number], age: boolean): Piece[] => {
    // A run out is often seconds old, and the session row's chip counts those seconds, so this does too.
    const secs = p.startedAt ? Math.round((nowMs - Date.parse(p.startedAt)) / 1000) : NaN;
    // A start up to a minute ahead of this clock (lib/use.ts allows the skew) reads as just started.
    const a = !age ? "" : secs < 60 ? `${Math.max(0, secs)}s` : runAge(p.startedAt, nowMs);
    return [{ text: placedText(p), color: (p.mine ? B : "") + FL_PLACED }, ...(a ? [{ text: ` ${a}`, color: Q }] : [])];
  };
  const failed: Piece[][] = runs === null ? [[{ text: "Read failed", color: FL_COLOR.warn }]] : [];
  if (!runs && outRuns.length === 0) return [failed.length ? join([...failed, ...tail]) : tail.length ? join(tail) : [{ text: "--", color: Q }]];
  // With no read, or a failed one, the runs out still shed by the same forms as a read row, the failure kept beside them.
  if (!runs) {
    const lead0 = (age: boolean): Piece[][] => outRuns.map((p) => out(p, age));
    const rest = outRuns.length > 1 ? [[{ text: `+${outRuns.length - 1}`, color: Q }]] : [];
    const forms0 = [join([...lead0(true), ...failed, ...tail]), join([...lead0(false), ...failed, ...tail]), join([...lead0(true).slice(0, 1), ...rest, ...failed, ...tail]),
      join([...lead0(false).slice(0, 1), ...rest, ...failed, ...tail]), join([...lead0(false).slice(0, 1), ...rest, ...failed])];
    const seen0 = new Set<string>();
    return forms0.filter((f) => { const k = f.map((p) => p.text).join(""); return seen0.has(k) ? false : (seen0.add(k), true); });
  }
  // A reading that carries only counts (written before ISC-102) still says how many.
  const unnamed = runs.ship - (runs.jobs ?? []).length;
  // A worker run is its machine's agent process: named once, as the run.
  const hasWorker = outRuns.some((p) => p.kind === "worker");
  const jobs = [...(runs.jobs ?? [])].filter((j) => !(hasWorker && j.kind === "agent")).sort((a, b) => Number(!!b.gpu) - Number(!!a.gpu) || (b.pct ?? 0) - (a.pct ?? 0));
  const job = (j: (typeof jobs)[number], age: boolean): Piece[] => {
    const c = j.gpu ? FL_COLOR.gpuJob : FL_COLOR.ship, a = age ? runAge(j.startedAt, nowMs) : "";
    return [{ text: obfuscate ? (RUN_KIND_WORD[j.kind] ?? "Job") : j.label, color: c }, ...(j.gpu ? [{ text: " gpu", color: T.magenta }] : []), ...(a ? [{ text: ` ${a}`, color: Q }] : [])];
  };
  const named = outRuns.length + jobs.length;
  const more = (n: number): Piece[][] => (n > 0 ? [[{ text: named ? `+${n}` : `${n} native job${n === 1 ? "" : "s"}`, color: named ? Q : FL_COLOR.ship }]] : []);
  const skiff = (age: boolean): Piece[][] => {
    if (runs.skiff <= 0) return [];
    const one = runs.skiff === 1 ? runs.skiffs?.[0] : undefined;
    if (!one) return [[{ text: `${runs.skiff} skiff${runs.skiff === 1 ? "" : "s"}`, color: FL_COLOR.skiff }]];
    const a = age ? runAge(one.startedAt, nowMs) : "";
    return [[{ text: `${one.label && !obfuscate ? `${one.label} ` : ""}skiff`, color: FL_COLOR.skiff }, ...(a ? [{ text: ` ${a}`, color: Q }] : [])]];
  };
  if (named === 0 && unnamed <= 0 && runs.skiff <= 0) return [tail.length ? join(tail) : [{ text: "Idle", color: Q }]];
  const lead = (age: boolean): Piece[][] => [...outRuns.map((p) => out(p, age)), ...jobs.map((j) => job(j, age))];
  const full = (age: boolean) => join([...lead(age), ...more(unnamed), ...skiff(age), ...tail]);
  const folded = (age: boolean) => join([...lead(age).slice(0, 1), ...more(Math.max(0, named - 1) + Math.max(0, unnamed)), ...skiff(false), ...tail]);
  const bare = join([...lead(false).slice(0, 1), ...more(Math.max(0, named - 1) + Math.max(0, unnamed)), ...skiff(false)]);
  const seen = new Set<string>();
  return [full(true), full(false), folded(true), folded(false), bare].filter((f) => { const k = f.map((p) => p.text).join(""); return seen.has(k) ? false : (seen.add(k), true); });
}

/** The richest form that fits `w` cells; when none does, the tersest with its first label cut in the middle (ISC-106). */
export function fitRunning(forms: Piece[][], w: number): Piece[] {
  const width = (ps: Piece[]) => cellWidth(ps.map((p) => p.text).join(""));
  const hit = forms.find((f) => width(f) <= w);
  if (hit) return hit;
  const last = forms[forms.length - 1]!;
  const room = w - (width(last) - cellWidth(last[0]!.text));
  return room >= 4 ? [{ ...last[0]!, text: midCut(last[0]!.text, room) }, ...last.slice(1)] : clip(last, w);
}

/**
 * One FL row per enrolled machine (Fleet ISA ISC-21, ISC-22, ISC-44, ISC-75): its logo, name and up dot, then one cell
 * per table column. What the machine is: type, chip, OS, cores. Its load: the 1-minute load average, that load's share
 * of the cores, memory in use over installed. What it is doing: how many models it holds and what it is serving (the
 * loaded model, or idle) from the 60-second local-host reading (`local`), and its jobs (slots, `in use` on the desk
 * machine, `off`). A capability that is off draws no cell of its own; an up machine with neither draws `degraded`.
 * A down machine reads `down`; a stale Fleet reading reads `○ --` for every machine, never up (ISC-22); a stale
 * local-host reading reads `--` for what it is serving. Names are padded to one width so the dots line up.
 */
/** What a struggling machine is short of, as its row says it. */
export const FL_TROUBLE = { memory: "Low memory", disk: "Low disk", overloaded: "Overloaded" } as const;

/** A machine this session is using (Fleet ISA ISC-1126): its name on the FLEET chip's blue, the same as the session row's chip. */
export const FL_MINE = "\x1b[48;2;30;64;175m\x1b[1;38;2;219;234;254m";
/** Its header dot (ISC-1126), so the collapsed view shows which machines are this session's too. */
export const FL_MINE_DOT = "◉";
/**
 * Whether a placed run is already drawn by the machine's own read (ISC-1551): only a skiff, and only while that read
 * counts a skiff out. A skiff the read has not caught yet (it is up to a minute old) is drawn and counted as a run out.
 */
export const readShowsSkiff = (p: { kind: string }, runs: FleetHostIn["runs"]): boolean => p.kind === "skiff" && !!runs && runs.skiff > 0;
/** A run Fleet placed on a machine (ISC-1551): the FLEET chip's blue as a text colour, so the Fleet area and the session row say it the same way. */
export const FL_PLACED = "\x1b[38;2;96;165;250m";

export function fleetHostChips(fleet: FleetInput | null, local: LocalHostsInput | null, nowMs: number, obfuscate = false, mine: ReadonlySet<string> = new Set()): ChipData[] {
  if (!fleet || fleet.hosts.length === 0) return [];
  fleet = { ...fleet, hosts: fleetOrder(fleet.hosts) };
  const stale = nowMs / 1000 - fleet.at > FLEET_STALE_S;
  const localFresh = local !== null && nowMs / 1000 - local.at <= LOCAL_STALE_S;
  const nameW = Math.max(0, ...fleet.hosts.map((h) => cellWidth(hostName(h.host))));
  // A logo column only when some machine has one, so a fleet read before ISC-42 draws no blank column.
  const logos = fleet.hosts.some((h) => fleetLogo(h));
  const Q = FL_COLOR.quiet;
  const memW = memCellWidth(fleet.hosts);
  const keep = (kind: string) => FL_COLUMNS.find((c) => c.kind === kind)!.keep;
  return fleet.hosts.map((h) => {
    const reading = localFresh ? local!.hosts.find((l) => l.host === h.host) : undefined;
    const up = !stale && (h.reach || reading?.up === true);
    const level: Openness = up ? "open" : stale ? "stale" : "out";
    const logo = logos ? fleetLogo(h) : undefined;
    const lead: Piece[] = [{ text: " " }];
    if (logos) lead.push(logo ? { text: logo.glyph, color: logo.color } : { text: " " }, { text: " " });
    // An up machine behind the official Fleet install on an auto piece draws its dot amber; one blocked only on named
    // prereq steps stays green, with the steps in `fleet check` (Fleet ISA ISC-231).
    // A struggling machine's dot is red, ahead of the amber of an install that is behind (Fleet ISA ISC-250).
    // Only a kind this build has words for: the cache is read raw, so a null or a newer kind must draw as no trouble.
    const troubleWord = up && h.trouble ? FL_TROUBLE[h.trouble] : undefined;
    const troubled = troubleWord !== undefined;
    const dot = troubled ? FL_COLOR.down : up && h.installBehind === true ? FL_COLOR.warn : `\x1b[38;2;${CHIP[level].fg}m`;
    // The name piece stays one piece (`nameAt`); this session's machine carries the chip blue on the name alone, its padding outside it.
    const nm = hostName(h.host), ours = mine.has(h.host);
    lead.push(ours ? { text: nm, color: FL_MINE } : { text: nm.padEnd(nameW), color: FL_COLOR.name }, { text: ours ? " ".repeat(Math.max(0, nameW - cellWidth(nm))) + " " : " " }, { text: up ? "●" : "○", color: dot });
    const cells: FlRow["specs"] = [];
    const add = (kind: string, text: string, color: string) => { if (text) cells.push({ piece: { text, color }, keep: keep(kind), kind }); };
    const done = (): ChipData => ({ ...hostChip(h.host, [hostName(h.host)], level), fl: { lead, specs: cells, right: [], nameAt: logos ? 3 : 1 } });
    if (stale) { add("now", "--", Q); return done(); }
    // What the machine is, from its last check (ISC-42); a reading with no OS facts draws none.
    if (h.os) {
      add("type", fleetType(h), FL_COLOR.type);
      add("chip", fleetChipName(h), FL_COLOR.chip);
      add("os", fleetSpec(h)[0]?.split(" · ")[0] ?? "", FL_COLOR.os);
      add("cores", h.cores != null ? String(h.cores) : "", FL_COLOR.cores);
    }
    if (!up) { add("now", "Down", FL_COLOR.down); return done(); }
    // Load figures only on an up machine (ISC-48), memory only when its RAM is read (ISC-61, ISC-62).
    if (h.load) {
      add("load", fig(h.load.load1), loadColor(h.load.cpuPct));
      add("cpu", `${h.load.cpuPct}%`, loadColor(h.load.cpuPct));
    }
    // Live GPU use (ISC-107): blank at zero or with no GPU, quiet under Pulse's 20% line for a busy GPU, purple from it.
    const gpuUse = h.gpuMem === "none" ? undefined : h.runs?.gpuPct;
    if (gpuUse != null && Math.round(gpuUse) > 0) add("gpuuse", `${Math.round(gpuUse)}%`, gpuUse >= 20 ? FL_COLOR.gpuJob : Q);
    if (h.load) {
      if (h.ramGb) {
        const parts = memParts(h.load.memUsedGb, h.ramGb, h.load.memPct, memW);
        cells.push({ piece: { text: parts.map((p) => p.text).join(""), color: loadColor(h.load.memPct) }, keep: keep("mem"), kind: "mem", parts });
      }
    }
    // GPU memory beside system memory (ISC-97), in numbers on every machine with a GPU, never the bare
    // word shared: GB the GPU holds over GB it can reach, like MEMORY, the total alone when in use
    // was not read. A GPU that shares the RAM reaches the RAM, so its total matches MEMORY's; `N/A` with no GPU.
    if ((h.gpuMem === "own" || h.gpuMem === "shared") && h.gpuGb) {
      const used = h.load?.gpuMemUsedGb;
      if (used != null) {
        const pct = Math.round((used / h.gpuGb) * 100);
        const parts = memParts(used, h.gpuGb, pct, 0);
        cells.push({ piece: { text: parts.map((p) => p.text).join(""), color: loadColor(pct) }, keep: keep("vram"), kind: "vram", parts });
      } else add("vram", `${Math.round(h.gpuGb)}G`, FL_COLOR.total);
    } else if (h.gpuMem === "none") add("vram", "N/A", Q);
    // What it is running now, as Pulse's fleet page says it (F15): jobs by name, skiffs, a loaded model, or Idle.
    const loaded = reading ? reading.loaded.map((m) => localModelName(m, obfuscate)) : [];
    const degraded = !h.jobs && !h.inference && !(h.self === true && /^in use/.test(h.why?.jobs ?? ""));
    // A struggling machine says what it is short of in place of what it runs: it takes no new work until a check reads
    // it clear, and that is the one thing to know about it (Fleet ISA ISC-250).
    if (troubled) { add("now", `${troubleWord} · no new work`, FL_COLOR.down); return done(); }
    const forms = runningForms(h.runs, loaded, degraded, nowMs, obfuscate, h.placed);
    cells.push({ piece: { text: forms[0]!.map((p) => p.text).join(""), color: Q }, keep: keep("now"), kind: "now", fit: (w) => fitRunning(forms, w) });
    // A busy machine's name is bold, so it is found in one look.
    if (((h.runs && (h.runs.ship > 0 || h.runs.skiff > 0)) || (h.placed?.length ?? 0) > 0) && !mine.has(h.host)) lead[lead.length - 3] = { ...lead[lead.length - 3]!, color: B + FL_COLOR.name };
    return done();
  });
}

/**
 * The Fleet header row that opens the local section in both views (Fleet ISA ISC-20, ISC-23, ISC-40): FLEET and a dot
 * per machine, then what the up machines add up to (GPU memory, RAM, cores), each in its own colour, and flush right the
 * machines up of machines enrolled. A machine counts as up when Fleet reached it or its model server answered. A stale
 * reading draws hollow dots and `--`, never figures (ISC-22).
 */
export function fleetChip(fleet: FleetInput | null, local: LocalHostsInput | null, nowMs: number, mine: ReadonlySet<string> = new Set()): ChipData | null {
  if (!fleet || fleet.hosts.length === 0) return null;
  fleet = { ...fleet, hosts: fleetOrder(fleet.hosts) };
  // `hot` marks the up machines that are struggling: their header dot is red like their row's, so the collapsed view,
  // which draws only this header, still shows it (Fleet ISA ISC-250).
  const head = (dots: Openness[], specs: FlRow["specs"], right: Piece[][], level: Openness, hot: boolean[] = []): ChipData => {
    const lead: Piece[] = [{ text: " " }, { text: FLEET_LABEL, color: FLEET_TAG }, { text: " " },
      ...dots.map((d, i): Piece => ({ text: d === "open" ? (mine.has(fleet!.hosts[i]!.host) ? FL_MINE_DOT : "●") : "○", color: d === "open" && hot[i] ? FL_COLOR.down : `\x1b[38;2;${CHIP[d].fg}m` }))];
    return { ...hostChip("fleet", [FLEET_LABEL], level), head: true, hostDots: dots, fl: { lead, specs, right } };
  };
  if (nowMs / 1000 - fleet.at > FLEET_STALE_S) return head(fleet.hosts.map((): Openness => "stale"), [], [[{ text: "--", color: FL_COLOR.quiet }]], "stale");
  const localFresh = local !== null && nowMs / 1000 - local.at <= LOCAL_STALE_S;
  const isUp = (h: FleetInput["hosts"][number]) => h.reach || (localFresh && local!.hosts.some((l) => l.host === h.host && l.up));
  const up = fleet.hosts.filter(isUp);
  const sum = (k: "gpuGb" | "ramGb" | "cores") => up.reduce((n, h) => n + (h[k] ?? 0), 0);
  // The cards' own memory apart from memory a GPU shares with RAM (ISC-98), so the shared part is never read as GPU
  // memory on top of the RAM figure beside it; a reading from before the check carried the split keeps the one sum.
  const gpuOf = (kind: "own" | "shared") => up.filter((h) => h.gpuMem === kind).reduce((n, h) => n + (h.gpuGb ?? 0), 0);
  const own = gpuOf("own"), shared = gpuOf("shared");
  const gpuText = !up.some((h) => h.gpuMem) ? `${sum("gpuGb")} GB GPU` : own && shared ? `${own} GB GPU + ${shared} shared` : shared ? `${shared} GB shared GPU` : `${own} GB GPU`;
  const specs: FlRow["specs"] = [
    { piece: { text: gpuText, color: FL_COLOR.gpu }, keep: 3, kind: "gpu" },
    { piece: { text: `${sum("ramGb")} GB RAM`, color: FL_COLOR.ram }, keep: 2, kind: "ram" },
    { piece: { text: `${sum("cores")} cores`, color: FL_COLOR.cores }, keep: 1, kind: "cores" },
  ];
  // The fleet's load (ISC-49): each figure sums the up rows that draw it, so the header never disagrees with its rows.
  // Load over cores counts every row with a load reading; memory in use over RAM counts those whose RAM is read (ISC-62).
  const cpuOf = up.filter((h) => h.load && h.cores), memOf = up.filter((h) => h.load && h.ramGb);
  if (cpuOf.length) {
    const load = cpuOf.reduce((n, h) => n + h.load!.load1, 0), cores = cpuOf.reduce((n, h) => n + h.cores!, 0);
    specs.push(cpuRun(load, Math.round((load / cores) * 100)));
  }
  if (memOf.length) {
    const used = memOf.reduce((n, h) => n + h.load!.memUsedGb, 0), ram = memOf.reduce((n, h) => n + h.ramGb!, 0);
    specs.push(memRun(used, ram, Math.round((used / ram) * 100)));
  }
  const count = `${up.length}/${fleet.hosts.length}`;
  const tone = up.length === fleet.hosts.length ? FL_COLOR.up : up.length > 0 ? FL_COLOR.warn : FL_COLOR.down;
  // What the whole fleet is running now (ISC-93), first after the dots and the last figure to give way: the up machines
  // with a fresh activity read, summed. No fresh read draws no count, never a zero.
  const read = up.filter((h) => h.runs);
  // The runs Fleet placed and still has out (ISC-1552), counted whether or not a machine's process read is fresh. A skiff
  // the read already counts stays in the read's figure, and a worker's agent process is the run itself, never a native job too.
  const outN = up.reduce((n, h) => n + (h.placed ?? []).filter((p) => !readShowsSkiff(p, h.runs)).length, 0);
  if (read.length > 0 || outN > 0) {
    const native = (h: FleetHostIn): number => {
      const worker = (h.placed ?? []).some((p) => p.kind === "worker");
      return h.runs!.ship - (worker ? (h.runs!.jobs ?? []).filter((j) => j.kind === "agent").length : 0);
    };
    const ship = read.reduce((n, h) => n + Math.max(0, native(h)), 0), skiff = read.reduce((n, h) => n + h.runs!.skiff, 0);
    // Pulse's own Running now line (ISC-108): `N native jobs · M skiffs out`, a zero part quiet, `Nothing running` for none.
    const Qh = FL_COLOR.quiet;
    const counts: Piece[] = read.length === 0 ? [] : ship === 0 && skiff === 0 ? (outN ? [] : [{ text: "Nothing running", color: Qh }]) : [
      { text: `${ship} native job${ship === 1 ? "" : "s"}`, color: ship ? FL_COLOR.ship : Qh }, { text: " · ", color: Qh },
      { text: `${skiff} skiff${skiff === 1 ? "" : "s"} out`, color: skiff ? FL_COLOR.skiff : Qh },
    ];
    const parts: Piece[] = outN === 0 ? counts : [{ text: `${outN} run${outN === 1 ? "" : "s"} out`, color: B + FL_PLACED }, ...(counts.length ? [{ text: " · ", color: Qh }, ...counts] : [])];
    specs.unshift({ piece: { text: parts.map((p) => p.text).join(""), color: FL_COLOR.quiet }, keep: 10, kind: "runs", parts });
  }
  return head(fleet.hosts.map((h): Openness => (isUp(h) ? "open" : "out")), specs, [[{ text: `${count} up`, color: tone }], [{ text: count, color: tone }]], up.length > 0 ? "open" : "out",
    fleet.hosts.map((h) => isUp(h) && !!h.trouble && h.trouble in FL_TROUBLE));
}

/**
 * The collapsed areas (SubRouter ISA ISC-115, ISC-182): a collapsed area is one row per type. The Claude accounts are one
 * `CC` row named `Claude Code`, above the Antigravity and Codex rows (ISC-228): the pool total's figures when there is a total, else the active Claude
 * account's own (else the first). The API credits keep their first row, and the Fleet header is the whole local section
 * (Fleet ISA ISC-23). An open area keeps every row. The other subscriptions (Codex, Google) follow the Claude area.
 */
const CLAUDE_FORMS = ["Claude Code", "Claude", "CC"];
function collapseChips(chips: ChipData[], total: ChipData | null, active: string | null, open: OpenAreas): ChipData[] {
  const areaOpen = (v: Vendor): boolean => (v === "AP" ? open.api : v === "FL" ? open.fleet : v === "TM" ? open.team : open.claude);
  const team = open.team ? null : teamTotalChip(chips.filter((c) => c.vendor === "TM"));
  const first = chips.find((c) => c.vendor === "CC") ?? null;
  const own = chips.find((c) => c.vendor === "CC" && c.slug === active) ?? first;
  // The total's row carries no dots or pool parts, so it draws as an account row; the one account keeps its slug and arrow.
  const claude: ChipData | null = total ? { ...total, slug: "claude:all", name: CLAUDE_FORMS[0]!, forms: CLAUDE_FORMS, dots: undefined, pool: undefined }
    : own ? { ...own, name: CLAUDE_FORMS[0]!, forms: CLAUDE_FORMS } : null;
  const out: ChipData[] = [];
  const seen = new Set<Vendor>(["CC"]);
  for (const c of chips) {
    if (areaOpen(c.vendor)) { out.push(c); continue; }
    if (c.vendor === "TM") { if (team && !seen.has("TM")) { seen.add("TM"); out.push(team); } continue; }
    if (c.vendor === "CC") { if (c === first && claude) out.push(claude); continue; }
    if (seen.has(c.vendor)) continue;
    seen.add(c.vendor);
    out.push(c);
  }
  return out;
}

/** The name an obfuscated Codex row draws; a Claude row draws its registry nickname (slugName). */
const OBFUSCATED_NAME: Partial<Record<Vendor, string>> = { CO: "Codex" };

export interface Section { label: PaymentLabel; rows: string[]; active: string | null }

/** The active row's background: Tokyo Night fg_gutter #3B4261, one step above bg_highlight. */
const ACTIVE_BG = "\x1b[48;2;59;66;97m";
/** The pool total's background: a dim Tokyo Night purple, so the summary row reads apart from the active band. */
const POOL_BG = "\x1b[48;2;48;38;74m";
const POOL_TAG = B + T.magenta;
/** The account with the most room is starred in Tokyo Night gold #E0AF68 ("Best:" stays, ISC-42; SubRouter ISA ISC-135). */
export const BEST_MARK = "★";
const BEST_COLOR = B + T.yellow;

/** Vendor tag colours, Tokyo Night: Claude in blue #7AA2F7, API credits in gold #E0AF68, Codex in teal #73DACA, the pool total in purple #BB9AF7. */
const VENDOR_COLOR: Record<Vendor | "≋", string> = { CC: B + T.blue, TM: B + T.green, AP: B + T.yellow, CO: B + T.cyan, AN: "\x1b[1;38;2;66;133;244m", FL: FLEET_TAG, "≋": B + T.magenta };

/** Uppercase short account slugs for display and capitalize the first letter of longer slugs. */
export const slugName = (slug: string): string => (slug.length <= 2 ? slug.toUpperCase() : slug.charAt(0).toUpperCase() + slug.slice(1));

/** Use the highest known value so the pool total never reads below any account row. */
const highest = (vs: Left[]): Left => {
  const known = vs.filter((v): v is number => typeof v === "number");
  return known.length > 0 ? Math.max(...known) : vs.every((v) => v === undefined) ? undefined : null;
};

/**
 * The pool total shows the highest readable percentage remaining in each window, the combined resets held and the
 * earliest weekly reset. It also shows one coloured dot per account, how many accounts have room in both windows,
 * and the account with the most room. At least two Claude account rows are needed to show a total.
 */
export function poolTotal(chips: ChipData[]): ChipData | null {
  const cc = chips.filter((c) => c.vendor === "CC");
  if (cc.length < 2) return null;
  const read = cc.filter((c) => c.state !== "stale" && c.state !== "error");
  const open = read.filter((c) => (c.left5 ?? 100) > 0 && (c.leftWk ?? 0) > 0).length;
  const held = read.map((c) => c.resets).filter((v): v is number => typeof v === "number");
  const soon = read.map((c) => c.wkResetIn).filter((v): v is number => typeof v === "number");
  const soon5 = read.map((c) => c.fiveResetAt).filter((v): v is number => typeof v === "number");
  const soonFb = read.map((c) => c.fbResetIn).filter((v): v is number => typeof v === "number");
  // A column no lately-read account fills keeps the highest last amount among the unread ones (ISC-247).
  const unread = cc.filter((c) => c.state === "stale");
  // A column a lately-read row only carried from an older reading (unreadCols) counts with the unread rows for that column.
  const col = (of: (c: ChipData) => Left, carried: (c: ChipData) => boolean = () => false): { v: Left; old: boolean } => {
    const fresh = read.filter((c) => !carried(c)), old = [...unread, ...read.filter(carried)];
    const a = highest(fresh.map(of));
    if (typeof a === "number") return { v: a, old: false };
    const b = highest(old.map(of));
    return typeof b === "number" ? { v: b, old: read.length > 0 } : { v: fresh.length > 0 ? a : b, old: false };
  };
  const c5 = col((c) => c.left5), cWk = col((c) => c.leftWk, (c) => c.unreadCols?.wk === true), cFb = col((c) => c.leftFb, (c) => c.unreadCols?.fb === true);
  const left5 = c5.v, leftWk = cWk.v;
  // A dot per Claude account, its own level: the lower of its two windows, so a spent 5H shows red.
  const dots: Openness[] = cc.map((c) => (c.state === "stale" || c.state === "error" ? c.state
    : levelOf(Math.min(c.left5 ?? 100, c.leftWk ?? 100))));
  const room = (c: ChipData) => Math.min(c.left5 ?? 100, c.leftWk ?? 0);
  const best = read.filter((c) => room(c) > 0).sort((a, b) => room(b) - room(a))[0];
  const bestText = best ? ` · ${BEST_MARK} Best: ${slugName(best.slug)}` : "";
  return {
    slug: "pool", name: `SUBS ${dots.map(dotGlyph).join("")} ${open}/${read.length}${bestText}`, vendor: "CC", dots,
    left5, leftWk, leftFb: cFb.v, unreadCols: cWk.old || cFb.old ? { wk: cWk.old || undefined, fb: cFb.old || undefined } : undefined,
    state: openness(true, read.length === 0, [left5, leftWk]),
    resets: held.length > 0 ? held.reduce((a, b) => a + b, 0) : null,
    wkResetIn: soon.length > 0 ? Math.min(...soon) : null,
    fbResetIn: soonFb.length > 0 ? Math.min(...soonFb) : null,
    fiveResetAt: soon5.length > 0 ? Math.min(...soon5) : null,
    pool: { open, count: read.length, best: best ? slugName(best.slug) : "" },
  };
}

const LABEL_TEXT: Record<PaymentLabel, string> = { "SUBSCRIPTION POOL": "SUBROUTER", DIRECT: "SUBSCRIPTION", API: "API" };
/** The payment label in four letters, for a pane too narrow for the word. */
const LABEL_SHORT: Record<string, string> = { SUBROUTER: "SUBR", SUBSCRIPTION: "SUBS", API: "API" };

/**
 * The pool total name, fullest first: label, dots, open/count and the best account; then without "Best:"; without the
 * best account; with the label shortened; and last the short label and count alone, dots gone. Each form carries the
 * dots it draws, since the name column paints them from that list.
 */
export function poolNameForms(total: ChipData, labelText: string): { name: string; dots: Openness[] }[] {
  const dots = total.dots ?? [];
  const p = total.pool;
  if (!p) return [{ name: total.name.replace(/^SUBS /, `${labelText} `), dots }];
  const marks = dots.map(dotGlyph).join("");
  const count = `${p.open}/${p.count}`;
  const short = LABEL_SHORT[labelText] ?? labelText.slice(0, 4);
  const forms = [
    ...(p.best ? [{ name: `${labelText} ${marks} ${count} · ${BEST_MARK} Best: ${p.best}`, dots }, { name: `${labelText} ${marks} ${count} · ${BEST_MARK} ${p.best}`, dots }] : []),
    { name: `${labelText} ${marks} ${count}`, dots },
    { name: `${short} ${marks} ${count}`, dots },
    { name: `${short} ${count}`, dots: [] as Openness[] },
    { name: count, dots: [] as Openness[] },
  ];
  return forms;
}

/**
 * The label row, then one account chip per row, named by email. The active account (`▶`) is the one the
 * proxy served this session in a pool session, else the one this Claude Code login is on. Chips show
 * percent LEFT; each number is coloured by its own level, and the active row's numbers are bold.
 */
export function renderSection(input: SectionInput): Section {
  const label = paymentLabel(input.env, input.poolUrl);
  const color = input.color ?? false;
  const width = Math.max(1, Math.floor(input.cols));
  const accounts = poolRows(input.state, input.out);
  // A pool session the subscription router passed through on its own login (an entry naming SERVED_LOGIN), or with no entry
  // yet, is on this Claude Code login.
  const active = activeSlug(label, accounts, input.served, input.sessionId, input.login ?? null, input.now);
  // Every session draws the whole pool, direct ones included (SubRouter ISA ISC-159).
  const chips = accounts.map((r) => chipData(r, input.now));
  // A DIRECT session knows its own account's windows first-hand; a stale pool reading never blanks them
  // (an account row once read `-- -- --` while the session ran on that very account).
  if (label === "DIRECT" && input.live && active) {
    const i = chips.findIndex((c) => c.vendor === "CC" && c.slug === active && c.state === "stale");
    if (i >= 0) chips[i] = withLive(chips[i], { ...input.live, fiveResetAt: futureAt(input.fiveResetAt, input.now) });
  }
  // The active row with no 5H reset of its own takes this session's, which Claude Code reports first-hand.
  const own = futureAt(input.fiveResetAt, input.now);
  if (own !== null) {
    const i = chips.findIndex((c) => c.vendor === "CC" && c.slug === active && (c.fiveResetAt ?? null) === null && c.state !== "stale" && c.state !== "error");
    if (i >= 0) chips[i] = { ...chips[i], fiveResetAt: own };
  }
  // The payment label and its symbol ride on the pool total row in place of SUBS and ≋, so the separate label row
  // goes (2026-10-12). With no total row the label row still draws.
  const pooled = poolTotal(chips);
  // A direct session is a pooled one while the desk switcher is on: SubRouter moves it by switching the login (ISC-170).
  const labelText = label === "DIRECT" && deskOn(input.desk, input.now) ? LABEL_TEXT["SUBSCRIPTION POOL"] : LABEL_TEXT[label];
  const total = pooled ? { ...pooled, name: pooled.name.replace(/^SUBS /, `${labelText} `) } : null;
  const symbol = labelText === LABEL_TEXT["SUBSCRIPTION POOL"] ? "♻️" : "💳";
  // The other subscriptions under the Claude accounts read AN, CO, then the API credits at the bottom (ISC-213).
  // Antigravity before the Cloud spend row, so a collapsed section's one AN row is the subscription's limits (ISC-211).
  // The Antigravity subscription row shows plan limits. API spend has its own row and can appear without a plan reading.
  // Each of the three lists is collapsed (the status line's default) or open: `slc` the Claude accounts, `sla` the API
  // credits, `slt` all three. A collapsed list is one row and draws no rules (ISC-115, ISC-116, ISC-182).
  const every = input.expanded ?? true;
  const open: OpenAreas = { claude: input.open?.claude ?? every, team: input.open?.team ?? every, api: input.open?.api ?? every, fleet: input.open?.fleet ?? every };
  // A collapsed list draws no email address (ISC-227): its rows are named as obfuscation names them, the harness or the account's nickname alone. The
  // plan rows under the Claude accounts follow the Claude list.
  const bare = { claude: input.obfuscate === true || !open.claude, team: input.obfuscate === true || !open.team, api: input.obfuscate === true || !open.api };
  chips.push(...teamChips(input, input.now, bare.team));
  const ag = antigravityChip(input.antigravity ?? null, input.now, bare.claude);
  const ge = ag ? null : googleChip(input.google ?? null, input.now);
  if (ag) chips.push(ag);
  else if (ge) chips.push(ge);
  const cx = codexChip(input.codex ?? null, input.now, bare.claude);
  if (cx) chips.push(cx);
  // The monthly API credits come last (ISC-150, ISC-213).
  chips.push(...creditChips(input.credits ?? null, input.now, bare.api, input.creditEmails ?? creditEmails()));
  // The local section closes the pool: the Fleet header first, then one row per enrolled machine (Fleet ISA ISC-20, ISC-23).
  // This session's machines are marked in both views (Fleet ISA ISC-1126), as the status line read them from its own root.
  const mine = new Set(input.fleetMine ?? []);
  const fl = fleetChip(input.fleet ?? null, input.local ?? null, input.now, mine);
  if (fl) chips.push(fl, ...fleetHostChips(input.fleet ?? null, input.local ?? null, input.now, input.obfuscate, mine));
  if (!(open.claude && open.team && open.api && open.fleet)) {
    // Collapsed, the credits are one row: their sum and soonest expiry in place of the first credit row (ISC-151).
    const apTotal = open.api ? null : creditTotalChip(input.credits ?? null, input.now);
    chips.splice(0, chips.length, ...collapseChips(chips, total, active, open).map((c) => (c.vendor === "AP" && apTotal ? apTotal : c)));
  }
  // Obfuscation (Obfuscate.ts: OBS running, or `ob`) names each account by nickname so no email reaches a stream.
  // The AN row drops its email inside antigravityChip, so its plain forms stay.
  // A collapsed Claude list is one `Claude Code` row, named by its own forms (ISC-227, ISC-228).
  if (input.obfuscate) chips.forEach((c, i) => { if (!c.forms) chips[i] = { ...c, name: OBFUSCATED_NAME[c.vendor] ?? slugName(c.slug) }; });
  // Each row starts with a vendor tag in its own colour, so Claude and Codex rows read apart
  //.
  // The tag column is as wide as the widest tag drawn plus a space, never under three, so a wider tag pads every other
  // tag to its width and no column moves out of line (SubRouter ISA ISC-134, Fleet ISA ISC-21).
  const TAG_W = Math.max(3, ...chips.map((c) => cellWidth(c.vendor) + 1));
  const fixed = (narrow: boolean, w: number) => TAG_W + cellWidth(chipText({ slug: "", name: "", vendor: "CC", left5: 0, leftWk: 0, leftFb: 0, state: "open", resets: 0 }, false, narrow, 0, w));
  // Names shorten by rule, never by a mid-word cut (2026-10-13): each email has five forms (StatusLineAbbrev), and the
  // pool total drops "Best:", then the best account, then its dots, then shortens its label.
  const forms = emailForms(chips.map((c) => c.name));
  // A row named by figures (AN) shortens by its own forms, one per level, so its name never holds the column wide.
  chips.forEach((c, i) => { if (c.forms) forms.forEach((f, lv) => { f[i] = c.forms![Math.min(lv, c.forms!.length - 1)]!; }); });
  // Each account row opens its name with its model company's logo, at every form, so the column sizes around it (ISC-136).
  chips.forEach((c, i) => { const lg = VENDOR_LOGO[c.vendor]; if (lg && !c.dots && !c.head && !c.hostDot) forms.forEach((f) => { f[i] = `${lg.glyph} ${f[i]}`; }); });
  const poolForms = total ? poolNameForms(total, labelText) : [];
  const longestAt = (lv: number) => Math.max(0, ...forms[lv]!.map(cellWidth));
  const poolFull = poolForms.length > 0 ? cellWidth(poolForms[0]!.name) : 0;
  const need = (lv: number) => Math.max(longestAt(lv), poolForms.length > 0 ? cellWidth(poolForms[poolForms.length - 1]!.name) : 0);
  // Full names first while the gaps narrow from 8 cells to 4; then the names shorten down to the bare local part;
  // only then the % signs drop, and the names may go to their shortest form.
  const MAX_WIDE_LEVEL = 3;
  const tightW = WIDE_COLS[WIDE_COLS.length - 1]!;
  const levels = forms.map((_, lv) => lv);
  const tries = [
    ...WIDE_COLS.map((cw) => ({ narrow: false, w: cw as number, lv: 0 })),
    ...levels.slice(1, MAX_WIDE_LEVEL + 1).map((lv) => ({ narrow: false, w: tightW as number, lv })),
    ...levels.map((lv) => ({ narrow: true, w: colWidth(true), lv })),
  ];
  const pick = tries.find((t) => need(t.lv) <= width - fixed(t.narrow, t.w)) ?? { narrow: true, w: colWidth(true), lv: levels.length - 1 };
  const { narrow, w, lv } = pick;
  const room = width - fixed(narrow, w);
  // With no layout that fits, the names keep their shortest whole form and the row clip takes the last reset cell instead.
  const baseW = need(lv) <= room ? Math.min(Math.max(longestAt(lv), poolFull), room) : longestAt(lv);
  // Size the name column for the two reset clocks (ISC-224), independently of Fleet rows (Fleet ISA ISC-42, ISC-44).
  const nameW = baseW;
  chips.forEach((c, i) => { chips[i] = { ...c, name: forms[lv]![i]! }; });
  const shownTotal = total ? { ...total, ...(poolForms.find((f) => cellWidth(f.name) <= nameW) ?? poolForms[poolForms.length - 1]!) } : null;
  const head: Piece[] = [
    // The subscription router round-robins the subscriptions, so its label leads with ♻️ (2026-10-09); a direct or API session keeps 💳.
    { text: `${symbol} ` },
    { text: labelText, color: label === "API" ? ANSI.bad : ANSI.label },
  ];
  // No moved-account note: the grey "Moved HH:mm · cache cold" row above the section is gone (2026-10-12).
  const rows: string[] = !total ? [paint(clip(head, width), color)] : [];
  if (chips.length === 0) return { label, rows, active };
  // Columns, unheaded since 2026-10-12; the pool total's cells carry WK:, ST:, RT:, RN: (2026-11-21, ST from 2026-11-23):
  // WK and ST left, then behind the divider LR and SR, the two reset clocks (ISC-224), and RN, resets held, at the far right.
  // The pool total leads, right under the column heads.
  // A row-wide dotted rule: the width of an account row, never wider than the pane.
  const bandW = Math.max(0, ...[shownTotal, ...chips].filter((c): c is ChipData => !!c).map((c) => cellWidth(wCellText(c, narrow))));
  const rule = () => "┄".repeat(Math.min(width, TAG_W + 1 + nameW + 5 * (w + prefixW(narrow) + 1) + RESET_SEP.length + (narrow ? 0 : 1)));
  // A rule carries the W band through it, so the column reads unbroken from the pool row down.
  const bandedRule = (fgEsc: string): string => {
    const r = rule();
    if (!color) return r;
    let out = "", i = 0;
    for (const [s0, n] of wBandSpans(nameW, w + prefixW(narrow), Math.min(bandW, w + prefixW(narrow)))) {
      const s = TAG_W + s0;
      if (s >= r.length) break;
      out += `${fgEsc}${r.slice(i, s)}${ANSI.reset}${W_BAND.plain}${fgEsc}${r.slice(s, s + n)}${ANSI.reset}`;
      i = Math.min(r.length, s + n);
    }
    return i < r.length ? `${out}${fgEsc}${r.slice(i)}${ANSI.reset}` : out;
  };
  const drawn: { c: ChipData; tag: Vendor | "≋" }[] = chips.map((c) => ({ c, tag: c.vendor }));
  // Fleet rows are laid out by width (ISC-44): the header on its own, the machines together so their specs form columns.
  const flLaid = new Map<ChipData, Piece[]>();
  const flAvail = cellWidth(rule()) - TAG_W;
  const flHead = chips.filter((c) => c.fl && c.head), flHosts = chips.filter((c) => c.fl && !c.head);
  flHead.forEach((c) => flLaid.set(c, flLines([c.fl!], flAvail)[0]!));
  const flTab = flTable(flHosts.map((c) => c.fl!), flAvail);
  flTab.lines.forEach((ps, i) => flLaid.set(flHosts[i]!, ps));
  if (shownTotal) drawn.unshift({ c: shownTotal, tag: "≋" });
  let prev: Vendor | "≋" | null = null;
  for (const { c, tag: t } of drawn) {
    // A dotted rule separates the Claude accounts from the other subscriptions (ISC-205).
    const toVendor = prev === "CC" && (t === "TM" || t === "AN" || t === "CO" || t === "AP");
    // The API credits open with their own rule under the subscriptions, open or collapsed (ISC-213).
    const claudeEnds = prev !== null && prev !== "CC" && prev !== "AP" && prev !== "≋" && t === "AP";
    // A rule separates Team seats from the plans and credits below them (ISC-245).
    const teamEnds = prev === "TM" && t !== "TM" && t !== "FL";
    // The local section (the Fleet header, then its machines) opens with one rule, so it reads as its own block.
    // A collapsed Claude row draws no rule under it; open credits still start on their own (ISC-213, ISC-228).
    if (claudeEnds || teamEnds || (toVendor && (open.claude || (t === "AP" && open.api))) || (t === "FL" && prev !== "FL" && open.fleet)) rows.push(bandedRule(ANSI.dim));
    prev = t;
    const isActive = t !== "≋" && c.vendor === "CC" && c.slug === active;
    const isPool = t === "≋";
    const isHead = c.head === true;
    // Each section header carries a two-cell symbol in place of its tag: ♻️ or 💳 for SUBROUTER, FLEET_SYMBOL for FLEET.
    const label = isPool ? symbol : isHead ? FLEET_SYMBOL : t;
    // A header keeps its one space after the symbol, whose drawn width the terminal decides; a vendor tag pads to the column.
    const pad = isPool || isHead ? " ".repeat(1 + TAG_W - 3) : " ".repeat(Math.max(1, TAG_W - cellWidth(label)));
    const tag = color ? `${VENDOR_COLOR[t]}${label}${ANSI.reset}${pad}` : `${label}${pad}`;
    // Clipped to the pane: on the narrowest panes the last reset cell drops rather than wrapping the row.
    // A Fleet row lays itself out across the row (no account columns apply to a machine), flush with the rule's right edge.
    const line = tag + paint(c.fl ? flLaid.get(c)! : clip(chipPieces(c, isActive, narrow, nameW, w, isActive || isPool || isHead, bandW), width - TAG_W), color);
    // The active row sits on a faint Tokyo Night band behind the ▶, the pool total on a purple one, the Fleet header on a cyan one.
    // Every reset re-opens the band so it runs the full row.
    const bg = isActive ? ACTIVE_BG : isPool ? POOL_BG : isHead ? FLEET_BG : null;
    rows.push(color && bg ? `${bg}${line.split(ANSI.reset).join(ANSI.reset + bg)}${ANSI.reset}` : line);
    // Each header's dotted rule matches its colour: purple for the pool and cyan for Fleet.
    if (isPool && (open.claude || open.api)) rows.push(bandedRule(POOL_TAG));
    if (isHead && open.fleet) rows.push(bandedRule(FLEET_TAG));
    // Under the Fleet header's rule, the machine table's titles, one per column (Fleet ISA ISC-75).
    if (isHead && open.fleet && flHosts.length > 0 && flTab.head.length > 0) rows.push(" ".repeat(TAG_W) + paint(flTab.head, color));
  }
  return { label, rows, active };
}
