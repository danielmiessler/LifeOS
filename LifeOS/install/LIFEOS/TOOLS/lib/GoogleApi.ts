/**
 * @version 1.0.0.0
 * GoogleApi: the one HTTP path to Google for gmail.ts and gcal.ts (mail-calendar-hardening ISC-15). It holds the
 * refresh-token exchange and a fetch that always times out, reads the status, and retries what is safe to retry.
 *
 * The retry rule is about what Google may already have done. A 429, or a 403 that names a rate limit, was never
 * processed, so any method retries it. A 5xx or a dropped connection may have been processed, so only a GET (or a
 * call the caller marks idempotent) retries it: a send or an insert is never made twice.
 */
import type { GoogleCreds } from "../GoogleCreds";

export const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export type GoogleDeps = { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number };
export type GoogleCallOptions = GoogleDeps & { timeoutMs?: number; attempts?: number; idempotent?: boolean };
export type GoogleResponse = { status: number; ok: boolean; text: string };

const RATE_LIMITED = /rateLimitExceeded|userRateLimitExceeded/i;
const MAX_BACKOFF_MS = 10_000;

/** Whether a failed call may be made again without risk of doing its work twice. Pure. */
export function retryable(method: string, status: number, body: string, idempotent = false): boolean {
  if (status === 429 || (status === 403 && RATE_LIMITED.test(body))) return true;
  return (method === "GET" || idempotent) && status >= 500 && status <= 504;
}

/** How long to wait before attempt n+1: Google's Retry-After when it sends one, else 0.5 s doubling, capped at 10 s. Pure. */
export function backoffMs(attempt: number, retryAfter: string | null): number {
  const asked = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) * 1000 : null;
  return Math.min(MAX_BACKOFF_MS, asked ?? 500 * 2 ** (attempt - 1));
}

/** One Google call. Resolves with the status and body whatever the status; throws only when no answer came at all. */
export async function googleFetch(url: string, init: RequestInit = {}, opts: GoogleCallOptions = {}): Promise<GoogleResponse> {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const method = (init.method ?? "GET").toUpperCase();
  const again = method === "GET" || opts.idempotent === true;
  const attempts = opts.attempts ?? 4;
  for (let attempt = 1; ; attempt++) {
    let r: Response, text: string;
    try {
      r = await doFetch(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000) });
      // The body is part of the answer: a connection that drops while it is read is the same failure as one that never opened.
      text = await r.text();
    } catch (e) {
      if (!again || attempt >= attempts) throw e;
      await sleep(backoffMs(attempt, null));
      continue;
    }
    if (r.ok || attempt >= attempts || !retryable(method, r.status, text, opts.idempotent)) return { status: r.status, ok: r.ok, text };
    await sleep(backoffMs(attempt, r.headers.get("retry-after")));
  }
}

// Access tokens live for an hour and only in this process's memory, keyed by the credential that minted them.
const tokens = new Map<string, { token: string; expires: number }>();
// Exchanges under way, so calls that start together share one instead of each making their own.
const exchanging = new Map<string, Promise<string>>();

/** A live access token for a credential: one exchange per credential per process, renewed a minute before it lapses. */
export async function googleAccessToken(creds: GoogleCreds, deps: GoogleDeps = {}): Promise<string> {
  const now = (deps.now ?? Date.now)();
  const key = creds.client_id + "\n" + creds.refresh_token;
  const hit = tokens.get(key);
  if (hit && hit.expires > now + 60_000) return hit.token;
  const underWay = exchanging.get(key);
  if (underWay) return underWay;
  const exchange = exchangeToken(creds, deps, key, now).finally(() => exchanging.delete(key));
  exchanging.set(key, exchange);
  return exchange;
}

async function exchangeToken(creds: GoogleCreds, deps: GoogleDeps, key: string, now: number): Promise<string> {
  const body = new URLSearchParams({ client_id: creds.client_id, client_secret: creds.client_secret, refresh_token: creds.refresh_token, grant_type: "refresh_token" });
  // The exchange changes nothing at Google, so it is safe to repeat after a 5xx.
  const r = await googleFetch(TOKEN_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }, { ...deps, timeoutMs: 30_000, idempotent: true });
  let j: { access_token?: string; expires_in?: number } = {};
  try { j = JSON.parse(r.text); } catch { /* not JSON: reported below with the status */ }
  if (!r.ok || !j.access_token) throw new Error("token refresh failed " + r.status + ": " + r.text.slice(0, 300));
  tokens.set(key, { token: j.access_token, expires: now + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}
