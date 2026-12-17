/**
 * One Mac-held Codex login serves every run on it at once (decided 2026-12-16). The design is uzi's coordinated refresh
 * (github.com/vtmocanu/uzi, api/internal/workersvc/codexrefresh.go), written again here over files and a kernel lock:
 * a run never gets the refresh token, only the coordinator spends it, one rotation at a time, with a durable intent so
 * a crash never spends it twice.
 *
 *   lend      codexAccess hands out the login with its refresh token blanked (credentials.accessOnly), refreshed first
 *             when its access token has under LEND_MIN_VALID_MS left. A box's supervisor asks the same question over
 *             the run's broker (lib/broker.ts /codex-login) before its copy runs out, and writes the answer into the
 *             run's scratch home, where codex reloads it.
 *   rotate    under the slug's kernel lock (credentials.codexRefreshLock), the store is read again: a rotation another
 *             caller finished meanwhile is simply lent. Otherwise the intent names the refresh token about to be spent
 *             (by hash) and is written durably; then the one exchange; then the result is written into the intent
 *             (the recovery copy); then the store; then the intent goes. Every caller waiting on the lock gets the
 *             one rotated login.
 *   reconcile an intent found under the lock is settled before anything else. The store's refresh token moved past it:
 *             the rotation (or a new sign-in) landed, the intent goes. It holds a recovery copy of the same account: that
 *             copy is committed. Otherwise the refresh token may or may not have been spent, so it is never tried again:
 *             the slug is quarantined. Existing runs keep their copies, but no login is lent again until a new
 *             sign-in with `fleet account add codex <slug>`.
 * No value is ever printed, logged or put in a message here: only slugs and outcomes.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import { accessOnly, type CodexAuth, codexLoginFile, codexRefreshIntent, codexRefreshLock, parseCodexAuth, readAuth } from "./credentials";

/** A login is lent only with at least this long left on its access token; a box asks again well before that runs out. */
export const LEND_MIN_VALID_MS = 30 * 60_000;
/** The OAuth client codex itself refreshes as (read off codex 0.177.4's own refresh request). */
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_URL = "https://auth.openai.com/oauth/token";

export type Exchanged = { access_token: string; id_token?: string; refresh_token?: string };
/** Spends one refresh token for a new set. Any throw after the request may have reached the issuer is ambiguous. */
export type Exchange = (refreshToken: string) => Promise<Exchanged>;
export type Access = { ok: true; auth: string; rotated: boolean } | { ok: false; why: string };
type Intent = { op: string; from: string; at: string; state: "rotating" | "exchanged" | "unrecoverable"; login?: string; why?: string };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** The token endpoint: only a test run (NODE_ENV=test) honours FLEET_CODEX_TOKEN_URL, as codex-store.ts does its override. */
const tokenUrl = () => (process.env.NODE_ENV === "test" && process.env.FLEET_CODEX_TOKEN_URL) || TOKEN_URL;

// Only the POST's transport can establish that it never sent the body. An arbitrary Exchange can throw
// the same error after a successful POST. Never infer the phase from a message, reset or generic timeout.
class RefreshNotSent extends Error {}
const beforeSend = new Set([
  "ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "DNSResolutionFailed",
  "DNS_ENOTFOUND", "DNS_EAI_AGAIN", "DNS_ESERVFAIL", "DNS_ETIMEOUT", "DNS_EREFUSED", "DNS_ECONNREFUSED",
  "ECONNREFUSED", "ConnectionRefused", "FailedToOpenSocket", "UND_ERR_CONNECT_TIMEOUT",
  "TLSHandshakeFailed", "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function failedPost(error: unknown): never {
  const outer = error as NodeJS.ErrnoException | null;
  const cause = error instanceof TypeError && !outer?.code ? error.cause as NodeJS.ErrnoException | null : outer;
  if (cause?.code && beforeSend.has(cause.code)) throw new RefreshNotSent();
  if (cause?.syscall === "connect" && ["ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT"].includes(cause.code ?? "")) throw new RefreshNotSent();
  throw error;
}

/** Use a fresh connection and refuse redirects so a connection error cannot describe a second hop.
 * Only classify the fetch rejection. Any HTTP response or failure reading it means the POST went out. */
export const exchangeRefreshToken: Exchange = async (refreshToken) => {
  const r = await fetch(tokenUrl(), {
    method: "POST", redirect: "error", keepalive: false, signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID, grant_type: "refresh_token", refresh_token: refreshToken }),
  }).catch(failedPost);
  if (!r.ok) throw new Error(`the token endpoint answered ${r.status}`);
  const j = await r.json().catch(() => null) as Record<string, unknown> | null;
  if (typeof j?.access_token !== "string" || !j.access_token) throw new Error("the token endpoint returned no access token");
  return { access_token: j.access_token, ...(typeof j.id_token === "string" ? { id_token: j.id_token } : {}), ...(typeof j.refresh_token === "string" ? { refresh_token: j.refresh_token } : {}) };
};

/** A JWT's claims, or null for a token that is not one. Pure. */
function claims(token: string | undefined): Record<string, unknown> | null {
  try { const c = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8")); return c && typeof c === "object" ? c : null; }
  catch { return null; }
}

/** When an access token stops working, or null when it does not say. Pure. */
export function accessExpiry(token: string): number | null {
  const exp = claims(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

/** The account a set of tokens says it is for, or null when none of them says. Pure. */
function tokensAccount(t: { id_token?: string; access_token?: string }): string | null {
  for (const tok of [t.id_token, t.access_token]) {
    const id = (claims(tok)?.["https://api.openai.com/auth"] as Record<string, unknown> | undefined)?.chatgpt_account_id;
    if (typeof id === "string" && id) return id;
  }
  return null;
}

/** The access token's hash, which is what a run names when it asks for a fresh one. Pure. */
export const accessHash = (auth: CodexAuth) => sha(auth.tokens.access_token);

/**
 * Whether the login needs a rotation: its access token has under `minValidMs` left, or the caller forces one for the
 * very token the store still holds (`observed`, a hash). A forced ask for a token already rotated away is answered
 * with the new one. An access token that does not say when it ends is rotated only when forced. Pure.
 */
export function needsRotation(auth: CodexAuth, nowMs: number, minValidMs: number, observed?: string | null, force = false): boolean {
  const exp = accessExpiry(auth.tokens.access_token);
  if (exp !== null && exp - nowMs < minValidMs) return true;
  return force && !!observed && observed === accessHash(auth);
}

/** The login after an exchange: new access and id tokens, the rotated refresh token (or the old one when none came). Pure. */
export function mergeExchanged(prev: CodexAuth, got: Exchanged, nowMs: number): CodexAuth {
  return { ...prev, tokens: { ...prev.tokens, access_token: got.access_token, ...(got.id_token ? { id_token: got.id_token } : {}), refresh_token: got.refresh_token ?? prev.tokens.refresh_token }, last_refresh: new Date(nowMs).toISOString() };
}

function readIntent(slug: string, env: NodeJS.ProcessEnv): Intent | null {
  try { return JSON.parse(readFileSync(codexRefreshIntent(slug, env), "utf8")) as Intent; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; return { op: "unreadable", from: "", at: "", state: "unrecoverable", why: "its intent record could not be read" }; }
}

const writeDurable = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileNoFollow(file, text, { mode: 0o600, durable: true }); };

/** Writes the slug's login here durably, refusing a home that leads to the everyday login. */
function commitLogin(slug: string, text: string, env: NodeJS.ProcessEnv): void {
  const file = codexLoginFile(slug, env);
  if (!file) throw new Error(`${slug}'s home here leads to the everyday Codex login`);
  writeDurable(file, text);
}

const quarantined = (slug: string) => `a refresh of ${slug} was interrupted after its refresh token may have been spent, so it is not tried again; sign in again with fleet account add codex ${slug}`;

/**
 * Settles a rotation an earlier process left behind; the caller holds the slug's lock. Returns "clear" when no
 * rotation is unresolved now, else "quarantined".
 */
export function reconcileCodexRefresh(slug: string, env: NodeJS.ProcessEnv = process.env): "clear" | "quarantined" {
  const it = readIntent(slug, env);
  if (!it) return "clear";
  const store = parseCodexAuth(readAuth(slug, env) ?? "");
  const file = codexRefreshIntent(slug, env);
  if (store && it.from && sha(store.tokens.refresh_token) !== it.from) { rmSync(file, { force: true }); return "clear"; }
  const copy = it.state === "exchanged" && it.login ? parseCodexAuth(it.login) : null;
  if (store && copy && (!store.tokens.account_id || copy.tokens.account_id === store.tokens.account_id)) {
    commitLogin(slug, it.login!, env);
    rmSync(file, { force: true });
    return "clear";
  }
  if (it.state !== "unrecoverable") writeDurable(file, JSON.stringify({ op: it.op, from: it.from, at: it.at, state: "unrecoverable", why: it.state === "exchanged" ? "its recovery copy is not this account's" : "it stopped between spending the refresh token and storing the result" } satisfies Intent));
  return "quarantined";
}

/** Check live intents even when usage readings are cached. A busy rotation can still finish normally.
 * With the lock, use the lending decision itself so a crash, recovery copy or new sign-in counts immediately. */
export function codexQuarantines(slugs: Iterable<string>, env: NodeJS.ProcessEnv = process.env): Set<string> {
  const blocked = new Set<string>();
  for (const slug of slugs) {
    const intent = readIntent(slug, env);
    if (!intent) continue;
    const lock = tryKernelLock(codexRefreshLock(slug, env));
    if (lock.status !== "held") {
      if (lock.status === "unavailable" || intent.state === "unrecoverable") blocked.add(slug);
      continue;
    }
    try {
      if (reconcileCodexRefresh(slug, env) === "quarantined") blocked.add(slug);
    } finally { lock.release(); }
  }
  return blocked;
}

async function lockSlug(slug: string, env: NodeJS.ProcessEnv, waitMs: number) {
  const file = codexRefreshLock(slug, env), deadline = Date.now() + waitMs;
  let l = tryKernelLock(file);
  while (l.status === "busy" && Date.now() < deadline) { await Bun.sleep(50); l = tryKernelLock(file); }
  return l;
}

/**
 * The slug's login as a run may have it: fresh and without its refresh token. `observed` is the hash of the access
 * token the asking run holds now and `force` asks for a rotation even before it is due; `expectedAccount` is the account
 * that was lent to the run: a login that is now another account's is never handed to it.
 */
export async function codexAccess(slug: string, o: { observed?: string | null; force?: boolean; expectedAccount?: string | null; minValidMs?: number; exchange?: Exchange; env?: NodeJS.ProcessEnv; now?: () => number; waitMs?: number } = {}): Promise<Access> {
  const env = o.env ?? process.env, now = o.now ?? Date.now, minValidMs = o.minValidMs ?? LEND_MIN_VALID_MS;
  const read = () => { const text = readAuth(slug, env); const auth = text ? parseCodexAuth(text) : null; return text && auth ? { text, auth } : null; };
  const lend = (text: string, rotated: boolean): Access => ({ ok: true, auth: accessOnly(text), rotated });
  const notThis = (cur: CodexAuth) => !!o.expectedAccount && cur.tokens.account_id !== o.expectedAccount;
  let cur = read();
  if (!cur) return { ok: false, why: `the Mac no longer holds the codex account ${slug}` };
  if (notThis(cur.auth)) return { ok: false, why: `the ${slug} login here now belongs to a different account than the one lent` };
  if (!readIntent(slug, env) && !needsRotation(cur.auth, now(), minValidMs, o.observed, o.force)) return lend(cur.text, false);
  const lock = await lockSlug(slug, env, o.waitMs ?? 60_000);
  if (lock.status === "busy") return { ok: false, why: `another refresh of ${slug} did not finish in time` };
  if (lock.status === "unavailable") return { ok: false, why: "this machine has no kernel lock, so a Codex login cannot be refreshed safely" };
  try {
    const settled = reconcileCodexRefresh(slug, env);
    cur = read();
    if (!cur) return { ok: false, why: `the Mac no longer holds the codex account ${slug}` };
    if (notThis(cur.auth)) return { ok: false, why: `the ${slug} login here now belongs to a different account than the one lent` };
    if (settled === "quarantined") return { ok: false, why: quarantined(slug) };
    if (!needsRotation(cur.auth, now(), minValidMs, o.observed, o.force)) return lend(cur.text, false);
    if (!cur.auth.tokens.refresh_token) return { ok: false, why: `the ${slug} login here holds no refresh token; sign in again with fleet account add codex ${slug}` };
    const intent: Intent = { op: randomUUID(), from: sha(cur.auth.tokens.refresh_token), at: new Date(now()).toISOString(), state: "rotating" };
    writeDurable(codexRefreshIntent(slug, env), JSON.stringify(intent));
    let got: Exchanged;
    try { got = await (o.exchange ?? exchangeRefreshToken)(cur.auth.tokens.refresh_token); }
    catch (e) {
      if (e instanceof RefreshNotSent) {
        rmSync(codexRefreshIntent(slug, env), { force: true });
        return { ok: false, why: `refreshing ${slug} failed before sending the request; retry later` };
      }
      reconcileCodexRefresh(slug, env);
      return { ok: false, why: `refreshing ${slug} failed (${e instanceof Error ? e.message : "error"}); ${quarantined(slug)}` };
    }
    const next = mergeExchanged(cur.auth, got, now()), claimed = tokensAccount(got);
    const text = JSON.stringify(next);
    if (claimed && cur.auth.tokens.account_id && claimed !== cur.auth.tokens.account_id) {
      writeDurable(codexRefreshIntent(slug, env), JSON.stringify({ ...intent, state: "unrecoverable", why: "the issuer answered for another account" } satisfies Intent));
      return { ok: false, why: `refreshing ${slug} returned another account's login, which is not stored; sign in again with fleet account add codex ${slug}` };
    }
    writeDurable(codexRefreshIntent(slug, env), JSON.stringify({ ...intent, state: "exchanged", login: text } satisfies Intent));
    commitLogin(slug, text, env);
    rmSync(codexRefreshIntent(slug, env), { force: true });
    return lend(text, true);
  } finally { lock.release(); }
}
