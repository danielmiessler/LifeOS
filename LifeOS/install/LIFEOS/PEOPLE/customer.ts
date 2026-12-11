#!/usr/bin/env bun
/**
 * People - customer.ts. Stripe and newsletter state, matched by email.
 * ISA: ISC-19, ISC-20, ISC-21.
 *
 * Bulk by construction: each backend's list is paginated ONCE into a
 * by-email index, then joined locally against the records. A few thousand people
 * against a few thousand customers is a handful of HTTP calls, not one call per person.
 *
 * A missing key is a `skipped` status with a note, never a throw. One backend
 * being unconfigured must not take the whole tick down (ISC-38 in spirit; the
 * tick itself is unit C).
 *
 * Keys come from the process environment, filled from ~/.claude/.env by the
 * LoadSecrets import below in any folder. This module never prints a key.
 */

import "../TOOLS/LoadSecrets.ts"; // keys from .env, not the shell (injection-defense ISC-7; People ISC-58)
import type { CustomerState, PersonRecord, SourceStatus } from "./types";
import { invariant } from "../TOOLS/Invariant";
import { readCacheJson, readCacheJsonl, writeCacheJson, writeCacheJsonl } from "./store";

export type CustomerLookup = {
  status: SourceStatus;
  note?: string;
  /** email -> the state that email implies. */
  byEmail: Map<string, CustomerState>;
};

const empty = (status: SourceStatus, note?: string): CustomerLookup => ({ status, note, byEmail: new Map() });

const norm = (e: string) => e.trim().toLowerCase();

async function getJson(url: string, key: string, timeoutMs: number): Promise<any> {
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`${r.status} ${url.split("?")[0]}: ${(await r.text()).slice(0, 160)}`);
  return r.json();
}

// -- Stripe (ISC-19) ----------------------------------------------------------

type StripeCustomer = { id: string; email?: string | null; created?: number };
type StripeSub = { customer: string; status: string };
type StripeCharge = { customer: string | null; amount: number; paid: boolean; refunded?: boolean; created: number };

const ACTIVE_SUB = new Set(["active", "trialing", "past_due", "unpaid"]);

/**
 * Three paginated sweeps - customers, subscriptions, charges - joined locally.
 * `maxPages` bounds every loop so a pagination bug cannot spin forever.
 */
export async function fetchStripe(
  opts: { limit?: number; maxPages?: number; timeoutMs?: number } = {},
): Promise<CustomerLookup> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return empty("skipped", "STRIPE_SECRET_KEY not in env");
  const limit = opts.limit ?? 100;
  const maxPages = opts.maxPages ?? 200;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  async function page<T>(path: string, params: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = [];
    let startingAfter: string | undefined;
    for (let p = 0; p < maxPages; p++) {
      const qp = new URLSearchParams({ limit: String(limit), ...params });
      if (startingAfter) qp.set("starting_after", startingAfter);
      const j = await getJson(`https://api.stripe.com/v1${path}?${qp}`, key!, timeoutMs);
      const data = (j.data ?? []) as T[];
      out.push(...data);
      if (!j.has_more || data.length === 0) break;
      startingAfter = (data[data.length - 1] as any).id;
      if (!startingAfter) break;
    }
    return out;
  }

  try {
    const [customers, subs, charges] = await Promise.all([
      page<StripeCustomer>("/customers"),
      page<StripeSub>("/subscriptions", { status: "all" }),
      page<StripeCharge>("/charges"),
    ]);

    const activeByCustomer = new Set<string>();
    for (const s of subs) if (ACTIVE_SUB.has(s.status)) activeByCustomer.add(s.customer);

    const paidByCustomer = new Map<string, { cents: number; first: number; last: number }>();
    for (const c of charges) {
      if (!c.customer || !c.paid || c.refunded) continue;
      const agg = paidByCustomer.get(c.customer) ?? { cents: 0, first: Infinity, last: 0 };
      agg.cents += c.amount;
      agg.first = Math.min(agg.first, c.created);
      agg.last = Math.max(agg.last, c.created);
      paidByCustomer.set(c.customer, agg);
    }

    const byEmail = new Map<string, CustomerState>();
    for (const c of customers) {
      if (!c.email) continue;
      const e = norm(c.email);
      const prior = byEmail.get(e)?.stripe;
      const paid = paidByCustomer.get(c.id);
      const firstSec = paid?.first !== undefined && paid.first !== Infinity ? paid.first : c.created;
      const merged = {
        active: (prior?.active ?? false) || activeByCustomer.has(c.id),
        lifetime_paid_cents: (prior?.lifetime_paid_cents ?? 0) + (paid?.cents ?? 0),
        first: minIso(prior?.first, firstSec),
        last: maxIso(prior?.last, paid?.last),
        customer_ids: [...new Set([...(prior?.customer_ids ?? []), c.id])].sort(),
      };
      byEmail.set(e, { ...(byEmail.get(e) ?? {}), stripe: merged });
    }
    return { status: "ok", byEmail };
  } catch (e) {
    return empty("failed", (e as Error).message);
  }
}

function minIso(cur: string | undefined, sec: number | undefined): string | undefined {
  if (sec === undefined || !Number.isFinite(sec)) return cur;
  const iso = new Date(sec * 1000).toISOString();
  return cur && cur < iso ? cur : iso;
}
function maxIso(cur: string | undefined, sec: number | undefined): string | undefined {
  if (sec === undefined || !Number.isFinite(sec) || sec === 0) return cur;
  const iso = new Date(sec * 1000).toISOString();
  return cur && cur > iso ? cur : iso;
}

// -- Beehiiv (ISC-20) ---------------------------------------------------------

type BeehiivSub = { email?: string; status?: string; subscription_tier?: string; tier?: string; created?: number | string };

/**
 * Subscriber lists can be large and costly to enumerate under provider rate limits. The sweep is:
 *
 * - daily, not hourly: a finished sweep is cached as plain JSONL and reused for
 *   NEWSLETTER_FRESH_MS, so most ticks make no Beehiiv call at all;
 * - paced, with Retry-After honoured on 429, instead of firing pages back to back;
 * - resumable: a sweep that runs out of its per-tick time or is still throttled
 *   saves its cursor and partial rows and carries on next tick;
 * - uncapped: a sweep follows the provider's cursor until the final page to avoid truncating large lists.
 *
 * Status is honest about each case: `ok` when the index served is a finished
 * sweep no older than NEWSLETTER_USABLE_MS, `skipped` while the very first sweep
 * is still making progress, `failed` when no usable index exists and the sweep
 * made no progress, or a sweep has been running past NEWSLETTER_USABLE_MS.
 */
export const NEWSLETTER_FRESH_MS = 24 * 3_600_000;
export const NEWSLETTER_USABLE_MS = 72 * 3_600_000;
const NL_INDEX = "newsletter.jsonl";
const NL_PARTIAL = "newsletter.partial.jsonl";
const NL_STATE = "newsletter.state.json";

type NewsletterRow = { email: string; status: string; tier?: string; subscribed_at?: string };
type NewsletterState = {
  /** When the index in newsletter.jsonl finished sweeping. */
  completedAt?: string;
  total?: number;
  /** An unfinished sweep: where to resume, and when it began. */
  sweep?: { startedAt: string; cursor: string; pages: number };
};

class RateLimited extends Error {}

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One GET, retrying 429s after Retry-After (or an exponential wait); throws RateLimited when they persist. */
async function getJsonPolite(
  url: string,
  key: string,
  timeoutMs: number,
  o: { retries: number; sleep: (ms: number) => Promise<unknown>; maxWaitMs: number },
): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) return r.json();
    const body = (await r.text()).slice(0, 160);
    if (r.status !== 429) throw new Error(`${r.status} ${url.split("?")[0]}: ${body}`);
    if (attempt >= o.retries) throw new RateLimited(`429 after ${attempt + 1} tries`);
    const after = Number(r.headers.get("retry-after"));
    const wait = Number.isFinite(after) && after > 0 ? after * 1000 : 5_000 * 2 ** attempt;
    await o.sleep(Math.min(wait, o.maxWaitMs));
  }
}

function rowFrom(s: BeehiivSub): NewsletterRow | undefined {
  if (!s.email) return undefined;
  return {
    email: norm(s.email),
    status: s.status ?? "unknown",
    ...(s.subscription_tier || s.tier ? { tier: (s.subscription_tier ?? s.tier)! } : {}),
    ...(s.created ? { subscribed_at: isoFrom(s.created) } : {}),
  };
}

function indexFrom(rows: NewsletterRow[]): Map<string, CustomerState> {
  const byEmail = new Map<string, CustomerState>();
  for (const r of rows) {
    byEmail.set(r.email, {
      newsletter: { status: r.status, ...(r.tier ? { tier: r.tier } : {}), ...(r.subscribed_at ? { subscribed_at: r.subscribed_at } : {}) },
    });
  }
  return byEmail;
}

function writeState(s: NewsletterState): void {
  invariant(!s.completedAt || !Number.isNaN(Date.parse(s.completedAt)), `newsletter completedAt not a date: ${s.completedAt}`);
  invariant(
    !s.sweep || (typeof s.sweep.cursor === "string" && s.sweep.cursor.length > 0 && s.sweep.pages > 0),
    "newsletter sweep state needs a cursor and a page count",
  );
  writeCacheJson(NL_STATE, s);
}

const hoursOld = (iso: string, now: number) => Math.round((now - Date.parse(iso)) / 3_600_000);

export async function fetchNewsletter(
  opts: {
    limit?: number;
    timeoutMs?: number;
    /** Wall time this call may spend sweeping before it saves its place. */
    budgetMs?: number;
    pacingMs?: number;
    retries?: number;
    maxPages?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
  } = {},
): Promise<CustomerLookup> {
  const key = process.env.BEEHIIV_API_KEY;
  const pub = process.env.BEEHIIV_PUB_ID ?? process.env.BEEHIIV_PUBLICATION_ID;
  if (!key) return empty("skipped", "BEEHIIV_API_KEY not in env");
  if (!pub) return empty("skipped", "BEEHIIV_PUB_ID not in env");
  const limit = opts.limit ?? 100;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const budgetMs = opts.budgetMs ?? 6 * 60_000;
  const pacingMs = opts.pacingMs ?? 600;
  const maxPages = opts.maxPages ?? 10_000; // a pagination-bug bound only, far above the real list
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepMs;
  const t0 = now();

  const state = readCacheJson<NewsletterState>(NL_STATE, {});
  const cacheUsable = !!state.completedAt && t0 - Date.parse(state.completedAt) < NEWSLETTER_USABLE_MS;
  const cached = () => indexFrom(readCacheJsonl<NewsletterRow>(NL_INDEX));

  if (state.completedAt && t0 - Date.parse(state.completedAt) < NEWSLETTER_FRESH_MS) {
    const byEmail = cached();
    return { status: "ok", note: `${byEmail.size} subscribers, swept ${hoursOld(state.completedAt, t0)}h ago`, byEmail };
  }

  // Start or resume the sweep.
  let cursor = state.sweep?.cursor;
  let pages = state.sweep?.pages ?? 0;
  const startedAt = state.sweep?.startedAt ?? new Date(t0).toISOString();
  const rows: NewsletterRow[] = cursor ? readCacheJsonl<NewsletterRow>(NL_PARTIAL) : [];
  let pagesThisRun = 0;
  let stopReason = "";
  let done = false;

  const save = () => {
    writeCacheJsonl(NL_PARTIAL, rows);
    writeState({ ...state, sweep: { startedAt, cursor: cursor!, pages } });
  };

  try {
    while (pages < maxPages) {
      if (now() - t0 > budgetMs) {
        stopReason = "out of time this tick";
        break;
      }
      const qp = new URLSearchParams({ limit: String(limit) });
      if (cursor) qp.set("cursor", cursor);
      let j: any;
      try {
        j = await getJsonPolite(`https://api.beehiiv.com/v2/publications/${pub}/subscriptions?${qp}`, key, timeoutMs, {
          retries: opts.retries ?? 3,
          sleep,
          maxWaitMs: 30_000,
        });
      } catch (e) {
        if (e instanceof RateLimited) {
          stopReason = "rate limited";
          break;
        }
        if (cursor && pagesThisRun === 0 && /^4\d\d /.test((e as Error).message)) {
          // A saved cursor Beehiiv no longer honours: start the sweep over next tick.
          writeState({ completedAt: state.completedAt, total: state.total });
          stopReason = `saved cursor refused (${(e as Error).message.slice(0, 40)}), restarting`;
          break;
        }
        throw e;
      }
      const data = (j.data ?? []) as BeehiivSub[];
      for (const s of data) {
        const row = rowFrom(s);
        if (row) rows.push(row);
      }
      pages++;
      pagesThisRun++;
      if (!j.has_more || !j.next_cursor || data.length === 0) {
        done = true;
        break;
      }
      cursor = j.next_cursor;
      if (pagesThisRun % 50 === 0) save();
      await sleep(pacingMs);
    }
    if (!done && pages >= maxPages) stopReason = `stopped at the ${maxPages}-page bound`;
  } catch (e) {
    stopReason = (e as Error).message;
  }

  if (done) {
    const byEmail = indexFrom(rows);
    writeCacheJsonl(NL_INDEX, [...byEmail].map(([email, c]) => ({ email, ...c.newsletter })));
    writeCacheJsonl(NL_PARTIAL, []);
    writeState({ completedAt: new Date(now()).toISOString(), total: byEmail.size });
    return { status: "ok", note: `${byEmail.size} subscribers, swept now (${pages} pages)`, byEmail };
  }

  if (pagesThisRun > 0 && cursor) save();
  const progress = `sweep at page ${pages}, ${stopReason}`;
  const sweepAgeMs = t0 - Date.parse(startedAt);

  if (cacheUsable) {
    const byEmail = cached();
    return { status: "ok", note: `${byEmail.size} subscribers from ${hoursOld(state.completedAt!, t0)}h-old sweep; ${progress}`, byEmail };
  }
  if (pagesThisRun > 0 && sweepAgeMs < NEWSLETTER_USABLE_MS) return empty("skipped", `first full ${progress}`);
  return empty("failed", state.completedAt ? `index ${hoursOld(state.completedAt, t0)}h old; ${progress}` : progress);
}

function isoFrom(v: number | string): string {
  if (typeof v === "number") return new Date(v * (v > 1e11 ? 1 : 1000)).toISOString();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

// -- join ---------------------------------------------------------------------

/**
 * Attaches customer state to the records it matches by email, returning new
 * record objects. A record that matches nothing keeps whatever it had - absence
 * of a match is not evidence the state was revoked, and the two backends are
 * attached independently so one being skipped never erases the other.
 */
export function attachCustomerState(
  records: PersonRecord[],
  lookups: { stripe?: CustomerLookup; newsletter?: CustomerLookup },
  now = new Date().toISOString(),
): { records: PersonRecord[]; matched: { stripe: number; newsletter: number } } {
  const matched = { stripe: 0, newsletter: 0 };
  const out = records.map((r) => {
    let customer: CustomerState | undefined = r.customer;
    for (const e of r.emails) {
      const s = lookups.stripe?.status === "ok" ? lookups.stripe.byEmail.get(e)?.stripe : undefined;
      if (s) {
        customer = { ...(customer ?? {}), stripe: s };
        matched.stripe++;
        break;
      }
    }
    for (const e of r.emails) {
      const n = lookups.newsletter?.status === "ok" ? lookups.newsletter.byEmail.get(e)?.newsletter : undefined;
      if (n) {
        customer = { ...(customer ?? {}), newsletter: n };
        matched.newsletter++;
        break;
      }
    }
    if (customer === r.customer) return r;
    return { ...r, customer, updated: now };
  });
  return { records: out, matched };
}

// -- the question the CLI asks (ISC-21) ---------------------------------------

export type CustomerVerdict = "now" | "past" | "no";

/**
 * `now` when any product state is active, `past` when Stripe shows history with
 * nothing active, `no` otherwise. A lapsed newsletter subscription alone is not
 * "past customer": money is the evidence that they ever were one.
 */
export function customerVerdict(r: Pick<PersonRecord, "customer">): CustomerVerdict {
  const c = r.customer;
  if (!c) return "no";
  const newsletterActive = !!c.newsletter && /^(active|validating|paid)$/i.test(c.newsletter.status);
  if (c.stripe?.active || newsletterActive) return "now";
  if (c.stripe && (c.stripe.lifetime_paid_cents > 0 || (c.stripe.customer_ids?.length ?? 0) > 0)) return "past";
  return "no";
}
