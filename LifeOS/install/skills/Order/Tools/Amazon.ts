#!/usr/bin/env bun
/**
 * Amazon.ts — the principal's own Amazon account, through the signed-in session in the Interceptor test profile.
 *
 * Amazon has no API for a consumer account, so every verb here reads or acts on the account pages the way the
 * account owner would, in the pinned test context, slowly, at a fixed rate. Reads (session, orders, order, search,
 * product, cart, review) are free and never gated. cart-add and cart-remove change only the named item. place is
 * the only code path that presses "Place your order": it re-reads the cart and the checkout page, holds the
 * ceiling, the configured ship-to and card, and exact cart contents, and needs the principal's echoed token or a
 * configured no-ask ceiling. A sign-in page or robot check ends the run (exit 4) and is never retried.
 *
 * Amazon's Conditions of Use carry Agent Terms (read 2026-12-01, terms dated 2026-08-14): software acting for a
 * person must name itself in its user agent string as "Agent/<name>", must not hide that it is an agent (imitating
 * a person's timing is named), and must stop when Amazon asks. Whether this tool runs at all, and whether it names
 * itself, is the account owner's decision, recorded as the "Amazon agent terms" line in Config.md. With no such
 * line every browser verb refuses (exit 2). The delay between page loads is a fixed rate limit, never jitter.
 *
 * Usage:
 *   bun Amazon.ts session [--json] [--no-event]
 *   bun Amazon.ts orders [--open] [--window last30|months-3|year-YYYY] [--pages N] [--json]
 *   bun Amazon.ts order <order-id> [--json]
 *   bun Amazon.ts search "<query>" [--max N] [--json]
 *   bun Amazon.ts product <ASIN> [--json]
 *   bun Amazon.ts cart [--json]
 *   bun Amazon.ts cart-add <ASIN> [--qty N] [--json]
 *   bun Amazon.ts cart-remove <ASIN> [--json]
 *   bun Amazon.ts review [--json]
 *   bun Amazon.ts place <request.json> --issue-confirmation | --confirmation-token <echo> | --standing
 *
 * Request: {"items":[{"asin":"B0XXXXXXXX","qty":1}],"amountUsd":12.34,"card":"Visa ending 4242","subscribe":false}
 *
 * Exit: 0 ok · 1 failed or confirmation refused · 2 bad usage or the gate refused · 3 signed out ·
 * 4 sign-in page or robot check · 5 the click happened but the order could not be confirmed (never retry).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { issue, requireConfirmation } from "../../../LIFEOS/TOOLS/Confirm.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths.ts";
import { orderCeilingUsd } from "./SubmitOrder.ts";

const run = promisify(execFile);
export const ORIGIN = "https://www.amazon.com";
const CONFIG = join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Order/Config.md");
const ORDER_ID = /(?:\d{3}|D\d{2})-\d{7}-\d{7}/;
const ASIN = /^[A-Z0-9]{10}$/;

// ── pure: challenges and session ───────────────────────────────────────────

export type Challenge = "signin" | "captcha" | null;

/** A page that asks who we are or whether we are a person. Either one ends the run; nothing here answers it. */
export function challenge(url: string, text: string): Challenge {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (/^\/ap\/(?:signin|cvf|mfa|challenge|forgotpassword)/i.test(u.pathname)) return "signin";
  if (/\/errors\/validateCaptcha|^\/checkpoint\//i.test(u.pathname)) return "captcha";
  if (/Enter the characters you see below|Type the characters you see in this image|discuss automated access to Amazon data|make sure you're not a robot|Check the box to continue/i.test(text)) return "captcha";
  // A sign-in or password prompt can appear on any path (checkout re-asks for the password in place).
  if (/^(?:Sign in|Sign-In)$/m.test(text) && /Email or mobile phone number|Enter your password|Forgot your password|Keep me signed in/i.test(text)) return "signin";
  return null;
}

export class ChallengeError extends Error {
  constructor(readonly kind: Exclude<Challenge, null>) {
    super(kind === "signin" ? "Amazon asked for a sign-in; stopped." : "Amazon showed a human check (\"I am human\" or a robot test); stopped and not answered, since an assistant may not pass one.");
  }
}

export type SessionState = "signed_in" | "signed_out" | "unknown";
export interface Page { url: string; text: string }

/** signed_in needs the exact host, the orders page path and the orders page's own content; anything unclear is unknown. */
export function classifySession(page: Page): SessionState {
  if (typeof page?.url !== "string" || typeof page?.text !== "string") return "unknown";
  let u: URL;
  try { u = new URL(page.url); } catch { return "unknown"; }
  if (u.protocol !== "https:" || u.hostname !== "www.amazon.com") return "unknown";
  const c = challenge(page.url, page.text);
  if (c === "signin") return "signed_out";
  if (c === "captcha") return "unknown";
  if (/^Hello, sign in$/m.test(page.text)) return "signed_out";
  if (!/^\/(?:gp\/css\/order-history|your-orders\/orders|gp\/your-account\/order-history)(?:\/|$)/.test(u.pathname)) return "unknown";
  return /^Your Orders$/m.test(page.text) && /\borders? placed in\b/.test(page.text) ? "signed_in" : "unknown";
}

// ── pure: orders ───────────────────────────────────────────────────────────

export type ShipState = "open" | "delivered" | "cancelled" | "return";
export interface Item { title: string; asin: string | null; qty: number }
export interface Shipment { status: string; detail: string; state: ShipState; items: Item[]; track: string | null }
export interface Order { id: string; placed: string; total: number | null; shipments: Shipment[] }

/** "$1,327.89" → 1327.89; null when no dollar amount can be read. */
export function usd(s: unknown): number | null {
  const m = String(s ?? "").match(/(-?)\$\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?/);
  if (!m) return null;
  const n = Number(m[2]!.replace(/,/g, "") + (m[3] ?? ""));
  return Number.isFinite(n) ? (m[1] ? -n : n) : null;
}

/**
 * The strict reader the purchase gate uses: the whole string must be one non-negative dollar amount with cents.
 * "$1,327.89" → 132789. Two amounts, a minus sign, missing cents or any other text → null, and the gate refuses.
 */
export function centsOf(s: unknown): number | null {
  const m = String(s ?? "").trim().match(/^\$\s?(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})$/);
  return m ? Number(m[1]!.replace(/,/g, "")) * 100 + Number(m[2]) : null;
}

/** A status that is not plainly finished counts as open, so an order never drops out of "where is my stuff". */
export function shipState(status: string): ShipState {
  const s = status.trim();
  if (/^(?:Delivered|Picked up|Handed to)/i.test(s)) return "delivered";
  if (/cancel/i.test(s)) return "cancelled";
  if (/^(?:Return|Refund|Replacement)|return (?:started|complete|received)|refunded/i.test(s)) return "return";
  return "open";
}

export function normalizeOrders(raw: unknown): Order[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: Order[] = [];
  for (const o of list as any[]) {
    const id = String(o?.id ?? "").match(ORDER_ID)?.[0];
    if (!id) continue;
    const shipments: Shipment[] = (Array.isArray(o.shipments) ? o.shipments : []).map((s: any) => {
      const status = String(s?.status ?? "").trim();
      const track = typeof s?.track === "string" && s.track.startsWith("/progress-tracker/") ? s.track : null;
      const items: Item[] = (Array.isArray(s?.items) ? s.items : []).filter((i: any) => i?.title).map((i: any) => ({
        title: String(i.title).trim(), asin: ASIN.test(String(i.asin ?? "")) ? String(i.asin) : null,
        qty: Number.isSafeInteger(i.qty) && i.qty > 0 ? i.qty : 1,
      }));
      return { status, detail: String(s?.detail ?? "").trim(), state: shipState(status), items, track };
    });
    out.push({ id, placed: String(o.placed ?? "").trim(), total: usd(o.total), shipments });
  }
  return out;
}

export const isOpen = (o: Order) => o.shipments.some((s) => s.state === "open");

export type Carrier = "amazon" | "ups" | "fedex" | "usps" | "dhl" | "ontrac";

/**
 * Where a package stands, from its tracker page: the page's own status line when it names one of the steps, else the last
 * step drawn as reached, else the status line alone; null when the page gave none of them.
 */
export function trackerStage(t: { status?: string; milestones?: { label: string; done: boolean }[] }): string | null {
  const steps = t.milestones ?? [];
  const status = String(t.status ?? "").trim();
  const named = steps.find((m) => m.label.toLowerCase() === status.toLowerCase());
  if (named) return named.label;
  const reached = steps.filter((m) => m.done).map((m) => m.label);
  return reached[reached.length - 1] ?? (status || null);
}

/**
 * Whether a package has left the seller. True or false only on evidence: a stage that says so either way, or a carrier's
 * tracking id. Null means the tracker was not read or said nothing, and is never shown as "not shipped".
 */
export function shippedOf(stage: string | null, trackingId: string | null): boolean | null {
  if (stage && /^(?:ordered|order received|preparing for shipment|not yet shipped)$/i.test(stage.trim())) return false;
  if (stage && /\b(?:shipped|out for delivery|in transit|on the way|delivered|arriving)\b/i.test(stage)) return true;
  return trackingId ? true : null;
}

/** The tracker page is ready once its steps are drawn; a page that never draws them is still returned, and reads as unknown. */
const trackerReady = (x: { status?: string; milestones: { done: boolean }[] }) => x.milestones.length > 0 && (!!x.status || x.milestones.some((m) => m.done));

/** The carrier from the tracker page's own words, then from the shape of its tracking id; null when neither says. */
export function carrierOf(text: string, trackingId: string | null): Carrier | null {
  const named = text.match(/(?:Delivery facilitated by|Shipped with|Delivery by|Delivered by|Carrier:?)\s*(Amazon|UPS|FedEx|USPS|U\.S\. Postal Service|DHL|OnTrac)\b/i)?.[1]?.toLowerCase();
  if (named) return named.startsWith("u.s.") ? "usps" : (named as Carrier);
  const id = (trackingId ?? "").toUpperCase();
  if (/^TBA\d+$/.test(id)) return "amazon";
  if (/^1Z[0-9A-Z]{16}$/.test(id)) return "ups";
  if (/^(?:9[2-5]\d{18,24}|[A-Z]{2}\d{9}US)$/.test(id)) return "usps";
  if (/^(?:\d{12}|\d{15}|\d{20})$/.test(id)) return "fedex";
  if (/^(?:JJD\d+|\d{10})$/.test(id)) return "dhl";
  if (/^[CD]\d{14}$/.test(id)) return "ontrac";
  return null;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * The first day a shipment status promises, as YYYY-MM-DD in the principal's zone, from Amazon's own words
 * ("Arriving tomorrow", "Arriving Friday", "Arriving December 22 - January 5", "Now expected Dec 9"). Null when the
 * words name no day. `today` is the principal's local date.
 */
export function etaStart(status: string, today: string): string | null {
  const s = status.toLowerCase();
  const base = new Date(today + "T12:00:00Z");
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const plus = (n: number) => { const d = new Date(base); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
  if (/\btoday\b/.test(s)) return today;
  if (/\btomorrow\b/.test(s)) return plus(1);
  const wd = WEEKDAYS.findIndex((w) => new RegExp("\\b" + w + "\\b").test(s));
  const mo = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/);
  if (mo) {
    const m = MONTHS.findIndex((x) => x.startsWith(mo[1]!));
    let y = base.getUTCFullYear();
    if (m < base.getUTCMonth() - 6) y++;
    return y + "-" + String(m + 1).padStart(2, "0") + "-" + String(Number(mo[2])).padStart(2, "0");
  }
  if (wd >= 0) { const n = (wd - base.getUTCDay() + 7) % 7; return plus(n === 0 ? 7 : n); }
  return null;
}

/**
 * The day a delivered shipment arrived, as YYYY-MM-DD in the principal's calendar, from Amazon's own words
 * ("Delivered today", "Delivered yesterday", "Delivered Monday", "Delivered December 3"). A delivery is always in the
 * past, so a month later than today's is last year's and a weekday is the most recent one before today. Null when the
 * words name no day.
 */
export function deliveredOn(status: string, today: string): string | null {
  const s = status.toLowerCase();
  const base = new Date(today + "T12:00:00Z");
  const minus = (n: number) => { const d = new Date(base); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  if (/\btoday\b/.test(s)) return today;
  if (/\byesterday\b/.test(s)) return minus(1);
  const mo = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/);
  if (mo) {
    const m = MONTHS.findIndex((x) => x.startsWith(mo[1]!));
    const y = base.getUTCFullYear() - (m > base.getUTCMonth() ? 1 : 0);
    return y + "-" + String(m + 1).padStart(2, "0") + "-" + String(Number(mo[2])).padStart(2, "0");
  }
  const wd = WEEKDAYS.findIndex((w) => new RegExp("\\b" + w + "\\b").test(s));
  if (wd >= 0) { const n = (base.getUTCDay() - wd + 7) % 7; return minus(n === 0 ? 7 : n); }
  return null;
}

/** How far back the Delivered tab looks. */
export const DELIVERED_DAYS = 14;

/** A product title cut to what a person would call it: before the first " | " or " - " spec run, at most 70 characters. */
export function shortTitle(title: string): string {
  let t = title.split(/\s[|–]\s|\s-\s/)[0]!.trim();
  if (t.length > 70) t = t.slice(0, 70).replace(/[\s,;:]+\S*$/, "") + "…";
  return t;
}

/** Ship-to, payment and the cost lines from the order details page text. */
export function parseDetailText(text: string) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
  const s = at(/^Ship to$/), p = at(/^Payment method$/), sum = at(/^Order Summary$/);
  const shipTo = s >= 0 && p > s ? lines.slice(s + 1, p) : [];
  const payment = p >= 0 && lines[p + 1] && !/^(?:View|Order Summary)/.test(lines[p + 1]!) ? lines[p + 1]! : null;
  const summary: { label: string; amount: number | null }[] = [];
  if (sum >= 0) {
    for (let i = sum + 1; i < lines.length - 1 && summary.length < 20; i++) {
      if (!/:$/.test(lines[i]!)) continue;
      summary.push({ label: lines[i]!.replace(/:$/, ""), amount: usd(lines[i + 1]) });
      if (/^Grand Total:$/i.test(lines[i]!)) break;
    }
  }
  return { shipTo, payment, summary, total: summary.find((l) => /^Grand Total$/i.test(l.label))?.amount ?? null };
}

// ── pure: config and the purchase gate ─────────────────────────────────────

export type AgentTerms = "identify" | "accepted" | null;
export interface AmazonConfig { ceilingUsd: number; standingUsd: number; shipToMarkers: string[]; cardLast4: string | null; cardBrand: string | null; agentTerms: AgentTerms; agentName: string | null }

/**
 * Amazon's lines in the Order Config.md. They carry their own names so the DoorDash readers never pick them up:
 * "Amazon order ceiling: $N" (absent: the shared Per-order ceiling, default $75), "Amazon no-ask ceiling: $N"
 * (absent: no standing approval), "Amazon ship-to:" with each marker in backticks, "Amazon card: Brand ending NNNN".
 */
export function amazonConfig(configPath = CONFIG): AmazonConfig {
  if (!existsSync(configPath)) throw new Error("No order config at " + configPath + "; set the skill up first (see Setup.md).");
  const lines = readFileSync(configPath, "utf8").split("\n");
  // A setting is a line that starts with its label ("- **Label:** value"); prose that merely mentions the label is not one.
  const find = (label: string) => {
    const re = new RegExp("^\\s*(?:[-*]\\s+)?" + label + "\\s*:", "i");
    const hits = lines.filter((l) => re.test(l.replace(/\*\*/g, "")));
    if (hits.length > 1) throw new Error("Config.md has more than one \"" + label + "\" line; keep one.");
    return hits[0]?.replace(/\*\*/g, "").replace(re, "").trim();
  };
  // The amount must be the whole value ("$300" or "$300 USD"); "disabled (was $50)" or "$50 (disabled)" is unreadable, never $50.
  const dollars = (value: string | undefined, what: string): number | null => {
    if (value === undefined) return null;
    const n = Number(value.match(/^\$\s?(\d+(?:\.\d{1,2})?)(?:\s*USD)?\.?$/i)?.[1] ?? NaN);
    if (!Number.isFinite(n) || n <= 0) throw new Error("Config.md names an " + what + " this tool cannot read: \"" + value + "\". Write it as \"$300\".");
    return n;
  };
  const ceilingUsd = dollars(find("Amazon order ceiling"), "Amazon order ceiling") ?? orderCeilingUsd(configPath);
  const standing = dollars(find("Amazon no-ask ceiling"), "Amazon no-ask ceiling") ?? 0;
  const shipLine = find("Amazon ship-to") ?? "";
  const cardLine = find("Amazon card") ?? "";
  // The owner's decision about Amazon's Agent Terms: "identify as Agent/<name>" or "accepted, unidentified".
  const termsLine = find("Amazon agent terms") ?? "";
  // Only a complete decision counts, optionally followed by a parenthesised note of who decided and when. "accepted?" or "pending" is no decision.
  const idM = termsLine.match(/^identify as Agent\/([A-Za-z0-9_-]{1,40})(?:\s+\([^()]*\))?$/i);
  const agentName = idM?.[1] ?? null;
  const agentTerms: AgentTerms = idM ? "identify" : /^accepted, unidentified(?:\s+\([^()]*\))?$/i.test(termsLine) ? "accepted" : null;
  return {
    agentTerms, agentName,
    ceilingUsd, standingUsd: Math.min(standing, ceilingUsd),
    shipToMarkers: [...shipLine.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim()).filter(Boolean),
    cardLast4: cardLine.match(/\b(\d{4})\b(?!.*\b\d{4}\b)/)?.[1] ?? null,
    cardBrand: cardLine.match(/^([A-Za-z][A-Za-z ]*?)\s+(?:ending|\d{4})/)?.[1]?.trim() ?? null,
  };
}

export interface RequestItem { asin: string; qty: number }
export interface PlaceRequest { items: RequestItem[]; amountUsd: number; card: string; subscribe?: boolean }
export interface CartItem { asin: string; qty: number; price: number | null; title: string }
export interface Review {
  /** The order total in dollars, set only when the page shows exactly one readable "Order total" row. */
  total: number | null; totals: string[]; units: number | null; lines: string[]; to: string; address: string; addressFields: number;
  pay: string; payFields: number; arrival: string;
  items: { title: string; qty: number | null }[]; subscription: boolean; placeButtons: number;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export type GateMode = "issue" | "token" | "standing";
export type GateResult = { ok: true; detail: string } | { ok: false; reason: string };

const cents = (n: number) => Math.round(n * 100);

/** The checks that need no browser: the request's shape and its stated total against the ceiling. */
export function checkRequest(r: PlaceRequest, cfg: AmazonConfig, mode: GateMode): GateResult {
  const refuse = (reason: string): GateResult => ({ ok: false, reason: "Order refused: " + reason });
  if (!r || !Array.isArray(r.items) || r.items.length === 0 || !r.items.every((i) => typeof i?.asin === "string" && ASIN.test(i.asin) && Number.isSafeInteger(i?.qty) && i.qty > 0 && i.qty <= 99)
    || new Set(r.items.map((i) => i.asin)).size !== r.items.length || typeof r.amountUsd !== "number" || !Number.isFinite(r.amountUsd) || r.amountUsd <= 0
    || Math.abs(r.amountUsd * 100 - Math.round(r.amountUsd * 100)) > 1e-6 || typeof r.card !== "string" || !r.card.trim() || (r.subscribe !== undefined && typeof r.subscribe !== "boolean"))
    return refuse("the request needs items (ASIN and quantity, each ASIN once), the confirmed total and the card shown at the gate.");
  if (r.amountUsd > cfg.ceilingUsd) return refuse("$" + r.amountUsd.toFixed(2) + " is above the $" + cfg.ceilingUsd + " ceiling; a higher total is the principal's to place or to raise in Config.md.");
  if (cfg.shipToMarkers.length === 0 || !cfg.cardLast4 || !cfg.cardBrand) return refuse("Config.md names no Amazon ship-to or Amazon card (brand and last four), so the destination and card cannot be checked.");
  if (mode === "standing" && r.subscribe === true) return refuse("a subscription starts recurring charges, which the no-ask ceiling never covers; show the terms and get the principal's yes.");
  if (mode === "standing" && cfg.standingUsd <= 0) return refuse("Config.md names no Amazon no-ask ceiling, so there is no standing approval; show the total and get the principal's yes.");
  if (mode === "standing" && r.amountUsd > cfg.standingUsd) return refuse("$" + r.amountUsd.toFixed(2) + " is above the $" + cfg.standingUsd + " no-ask ceiling; show the total and get the principal's yes.");
  return { ok: true, detail: "" };
}

/** The cart must hold exactly the requested products and quantities: one readable row each, and nothing else. */
export function checkCart(r: PlaceRequest, cart: CartItem[]): GateResult {
  const refuse = (reason: string): GateResult => ({ ok: false, reason: "Order refused: " + reason });
  const want = new Map(r.items.map((i) => [i.asin, i.qty]));
  if (new Set(cart.map((c) => c.asin)).size !== cart.length) return refuse("the cart lists the same product on more than one row; that is the principal's to sort out.");
  if (cart.some((c) => !Number.isSafeInteger(c.qty) || c.qty < 1)) return refuse("a cart row shows no readable quantity.");
  const extra = cart.filter((c) => !want.has(c.asin));
  if (extra.length) return refuse("the cart also holds " + extra.map((c) => "\"" + c.title.slice(0, 60) + "\"").join(", ") + ", which this order did not ask for. Checkout would buy it too; ask the principal whether to include it.");
  const have = new Map(cart.map((c) => [c.asin, c.qty]));
  for (const [asin, qty] of want) if (have.get(asin) !== qty) return refuse("the cart holds " + (have.get(asin) ?? 0) + " of " + asin + ", not the " + qty + " confirmed.");
  return { ok: true, detail: "" };
}

/** A placed order matches a request when its items are exactly the requested products and quantities. */
export function sameItems(o: Order, r: PlaceRequest): boolean {
  const got = new Map<string, number>();
  for (const s of o.shipments) for (const i of s.items) { if (!i.asin) return false; got.set(i.asin, (got.get(i.asin) ?? 0) + i.qty); }
  return got.size === r.items.length && r.items.every((i) => got.get(i.asin) === i.qty);
}

/**
 * Every check between a reviewed checkout page and the click. The detail it returns is what a confirmation token
 * binds: the request and the checkout page's own total, cost lines, address, card and items.
 */
export function gate(r: PlaceRequest, cfg: AmazonConfig, cart: CartItem[], review: Review, mode: GateMode): GateResult {
  const pre = checkRequest(r, cfg, mode);
  if (!pre.ok) return pre;
  const refuse = (reason: string): GateResult => ({ ok: false, reason: "Order refused: " + reason });
  const cc = checkCart(r, cart);
  if (!cc.ok) return cc;
  if (review.totals.length !== 1 || review.total === null) return refuse("the checkout page shows no single readable order total (" + review.totals.length + " found), so the ceiling cannot be checked.");
  if (review.total > cfg.ceilingUsd) return refuse("the checkout total $" + review.total.toFixed(2) + " is above the $" + cfg.ceilingUsd + " ceiling.");
  if (cents(review.total) !== cents(r.amountUsd)) return refuse("the confirmed total $" + r.amountUsd.toFixed(2) + " is not the checkout total $" + review.total.toFixed(2) + "; show the new total and confirm again.");
  // The checkout page must list the same products in the same quantities as the cart that was just checked.
  if (review.items.length !== r.items.length) return refuse("the checkout page lists " + review.items.length + " item line(s), not the " + r.items.length + " confirmed.");
  const units = r.items.reduce((n, i) => n + i.qty, 0);
  if (review.units !== units) return refuse("the checkout page counts " + (review.units ?? "an unreadable number of") + " item(s), not the " + units + " confirmed.");
  const left = [...review.items];
  for (const c of cart) {
    const key = norm(c.title).slice(0, 60);
    const at = key.length < 8 ? -1 : left.findIndex((i) => i.qty === c.qty && norm(i.title).startsWith(key));
    if (at < 0) return refuse("the checkout page does not show \"" + c.title.slice(0, 60) + "\" at quantity " + c.qty + ".");
    left.splice(at, 1);
  }
  if (review.addressFields !== 1 || !cfg.shipToMarkers.every((m) => new RegExp("(?<![A-Za-z0-9])" + esc(m) + "(?![A-Za-z0-9])", "i").test(review.address))) return refuse("the checkout ship-to is not the configured Amazon ship-to address.");
  const payM = review.payFields === 1 ? review.pay.match(/^Paying with (.+?) (\d{4})$/) : null;
  if (!payM || payM[2] !== cfg.cardLast4 || !norm(payM[1]!).includes(norm(cfg.cardBrand!)) || !new RegExp("(?<!\\d)" + cfg.cardLast4 + "(?!\\d)").test(r.card)) return refuse("the checkout card is not the configured Amazon card (" + cfg.cardBrand + " ending " + cfg.cardLast4 + ").");
  if (review.subscription && r.subscribe !== true) return refuse("the checkout carries a Subscribe and Save line, which starts a recurring order nobody asked for.");
  if (review.subscription && mode === "standing") return refuse("a subscription starts recurring charges, which the no-ask ceiling never covers.");
  if (review.placeButtons !== 1) return refuse("the checkout page does not show exactly one Place your order button.");
  if (mode === "standing" && review.total > cfg.standingUsd) return refuse("the checkout total $" + review.total.toFixed(2) + " is above the $" + cfg.standingUsd + " no-ask ceiling.");
  return { ok: true, detail: JSON.stringify({ request: r, total: review.total, lines: review.lines, to: review.to, address: review.address, pay: review.pay, items: review.items, subscription: review.subscription }) };
}

/** A failure reason safe for the record: one line, no URL, no ids, short. */
export function scrub(raw: string): string {
  return String(raw).split("\n")[0]!.replace(/https?:\/\/\S+/g, "<url>").replace(ORDER_ID, "<order>").replace(/^Command failed: .*$/, "browser command failed").slice(0, 140);
}

// ── in-page extractors (plain functions, sent as source; no closures, each returns a JSON string) ──────────

function xOrders() {
  const tx = (e: Element | null) => (e ? (e.textContent || "").replace(/\s+/g, " ").trim() : "");
  const itemsOf = (root: Element) => [...root.querySelectorAll(".item-box")].map((b) => {
    const link = b.querySelector("a[href*='/dp/'], a[href*='/gp/product/']");
    const m = link ? (link.getAttribute("href") || "").match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/) : null;
    const q = tx(b.querySelector(".product-image__qty"));
    return { title: tx(b.querySelector(".yohtmlc-product-title")), asin: m ? m[1] : null, qty: /^\d+$/.test(q) ? Number(q) : 1 };
  }).filter((i) => i.title);
  const orders = [...document.querySelectorAll(".order-card")].map((c) => {
    const head = tx(c.querySelector(".order-header"));
    const boxes = [...c.querySelectorAll(".delivery-box")];
    const shipments = boxes.map((b) => {
      let root: Element = b;
      while (root.parentElement && root.parentElement !== c && root.parentElement.querySelectorAll(".delivery-box").length === 1) root = root.parentElement;
      const t = root.querySelector("a[href*='progress-tracker']");
      return { status: tx(b.querySelector(".delivery-box__primary-text")), detail: tx(b.querySelector(".delivery-box__secondary-text")), items: itemsOf(root), track: t ? t.getAttribute("href") : null };
    });
    if (!shipments.length) shipments.push({ status: /cancel/i.test(tx(c)) ? "Cancelled" : "", detail: "", items: itemsOf(c), track: null });
    return {
      id: (head.match(/(?:\d{3}|D\d{2})-\d{7}-\d{7}/) || [""])[0],
      placed: (head.match(/ORDER PLACED\s+([A-Z][a-z]+ \d{1,2}, \d{4})/i) || ["", ""])[1],
      total: (head.match(/TOTAL\s+(\$[\d,]+\.\d{2})/i) || ["", ""])[1], shipments,
    };
  });
  const next = document.querySelector(".a-pagination .a-last a");
  return JSON.stringify({ orders, count: tx(document.querySelector(".num-orders")), next: !!next });
}

function xDetail() {
  const tx = (e: Element | null) => (e ? (e.textContent || "").replace(/\s+/g, " ").trim() : "");
  const shipments = [...document.querySelectorAll("[data-component='shipments']")].map((s) => {
    const st = s.querySelector("[data-component='shipmentStatus']") as HTMLElement | null;
    const parts = st ? (st.innerText || "").split("\n").map((l) => l.trim()).filter(Boolean) : [];
    const t = s.querySelector("a[href*='progress-tracker']");
    const items = [...s.querySelectorAll("[data-component='purchasedItems']")].map((b) => {
      const link = b.querySelector("a[href*='/dp/'], a[href*='/gp/product/']");
      const m = link ? (link.getAttribute("href") || "").match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/) : null;
      const q = tx(b.querySelector(".od-item-view-qty, .product-image__qty"));
      return { title: tx(b.querySelector("[data-component='itemTitle']")), asin: m ? m[1] : null, qty: /^\d+$/.test(q) ? Number(q) : 1, price: tx(b.querySelector("[data-component='unitPrice'] .a-offscreen, [data-component='unitPrice']")) };
    }).filter((i) => i.title);
    return { status: parts[0] || "", detail: parts.slice(1).join(" "), items, track: t ? t.getAttribute("href") : null };
  });
  const id = tx(document.querySelector("[data-component='orderId']"));
  return JSON.stringify({ id, placed: tx(document.querySelector("[data-component='orderDate']")), shipments });
}

function xTracker() {
  const tx = (e: Element | null) => (e ? (e.textContent || "").replace(/\s+/g, " ").trim() : "");
  const milestones = [...document.querySelectorAll(".pt-status-milestone")].map((m) => ({
    label: tx(m.querySelector(".pt-status-milestone-label")),
    done: /\bactive\b/.test(String(m.querySelector(".pt-status-milestone-marker")?.className ?? "")),
  })).filter((m) => m.label);
  const body = ((document.querySelector("#pt-page-container-inner") as HTMLElement | null)?.innerText || "");
  return JSON.stringify({
    headline: tx(document.querySelector(".pt-promise-main-slot")), status: tx(document.querySelector(".pt-status-main-status")), milestones,
    carrier: (body.match(/(?:Delivery facilitated by|Shipped with|Delivery by|Delivered by|Carrier:?)\s*([^\n]{2,40})/) || ["", ""])[1].trim(),
    body: body.slice(0, 3000),
    trackingId: (body.match(/Tracking ID:?\s*([A-Z0-9]{8,40})/) || ["", ""])[1],
  });
}

function xSearch(max: number) {
  const tx = (e: Element | null) => (e ? (e.textContent || "").replace(/\s+/g, " ").trim() : "");
  const seen = new Set<string>();
  const results = [...document.querySelectorAll("[data-component-type='s-search-result'][data-asin]")].map((e) => ({
    asin: (e as HTMLElement).dataset.asin || "", title: tx(e.querySelector("h2")), price: tx(e.querySelector(".a-price .a-offscreen")),
    rating: (e.querySelector("[aria-label*='out of 5']")?.getAttribute("aria-label") || "").replace(/,.*$/, ""),
    delivery: tx(e.querySelector("[data-cy='delivery-recipe']")).slice(0, 110),
    prime: !!e.querySelector(".a-icon-prime, [aria-label='Amazon Prime']"),
    sponsored: !!e.querySelector(".puis-sponsored-label-text, .s-sponsored-label-text") || /^Sponsored/.test(tx(e).slice(0, 40)),
  })).filter((r) => r.asin && r.title && !(seen.has(r.asin + r.sponsored) || !seen.add(r.asin + r.sponsored))).slice(0, max);
  return JSON.stringify({ results });
}

function xProduct() {
  const tx = (e: Element | null) => (e ? (e.textContent || "").replace(/\s+/g, " ").trim() : "");
  const q = (s: string) => document.querySelector(s);
  return JSON.stringify({
    asin: (q("#ASIN") as HTMLInputElement | null)?.value || "", title: tx(q("#productTitle")),
    price: tx(q("#corePrice_feature_div .a-offscreen, #corePriceDisplay_desktop_feature_div .a-offscreen, #apex_desktop .a-offscreen")),
    availability: tx(q("#availability span, #availability")).replace(/\s*\{.*$/, ""),
    soldBy: tx(q("#sellerProfileTriggerId, #merchantInfoFeature_feature_div .offer-display-feature-text-message")),
    shipsFrom: tx(q("#fulfillerInfoFeature_feature_div .offer-display-feature-text-message")),
    delivery: tx(q("#mir-layout-DELIVERY_BLOCK")).slice(0, 200), returns: tx(q("#returnsInfoFeature_feature_div .offer-display-feature-text-message")),
    canAdd: !!q("#add-to-cart-button"), quantities: [...document.querySelectorAll("#quantity option")].map((o) => (o as HTMLOptionElement).value).filter((v) => /^\d+$/.test(v)).map(Number),
  });
}

function xCart() {
  const tx = (e: Element | null) => (e ? (e.textContent || "").replace(/\s+/g, " ").trim() : "");
  const items = [...document.querySelectorAll("#sc-active-cart .sc-list-item[data-asin]")].map((e) => {
    const d = (e as HTMLElement).dataset;
    return { asin: d.asin || "", qty: /^\d+$/.test(d.quantity || "") ? Number(d.quantity) : 0, price: d.price || "", title: tx(e.querySelector(".sc-product-title .a-truncate-full")) || tx(e.querySelector(".sc-product-title, .sc-grid-item-product-title")) };
  }).filter((i) => i.asin);
  return JSON.stringify({ ready: !!document.querySelector("#sc-active-cart, .sc-your-amazon-cart-is-empty, #sc-empty-cart"), items, subtotal: tx(document.querySelector("#sc-subtotal-amount-buybox, #sc-subtotal-amount-activecart")) });
}

function xSetQty(n: number) {
  const s = document.querySelector("#quantity") as HTMLSelectElement | null;
  if (!s || ![...s.options].some((o) => o.value === String(n))) return JSON.stringify({ ok: false });
  s.value = String(n);
  s.dispatchEvent(new Event("change", { bubbles: true }));
  return JSON.stringify({ ok: true });
}

function xCount(sel: string) { return JSON.stringify({ n: document.querySelectorAll(sel).length }); }

function xContinueHref() {
  const a = [...document.querySelectorAll("a")].find((e) => /^\s*Continue to checkout\s*$/i.test(e.textContent || "")) as HTMLAnchorElement | undefined;
  return JSON.stringify({ href: a ? a.href : "" });
}

function xReview() {
  const shown = (e: Element | null): e is HTMLElement => !!e && e.getClientRects().length > 0;
  const one = (e: HTMLElement) => (e.innerText || "").replace(/\s+/g, " ").trim();
  // Cost rows: visible only, exactly one dollar amount each, label then amount.
  const rows = [...new Set([...document.querySelectorAll("#subtotals-marketplace-table li, #subtotals-marketplace-table tr")].filter(shown).map(one))]
    .filter((s) => /^[^$]+:\s*-?\$[\d,]+\.\d{2}$/.test(s));
  const items = [...document.querySelectorAll(".lineitem-container")].filter(shown).map((e) => {
    const ls = (e.innerText || "").split("\n").map((l) => l.trim()).filter(Boolean);
    const qi = ls.findIndex((l) => /^Change quantity of /i.test(l));
    const q = qi >= 0 ? ls[qi + 1] : "";
    return { title: ls[0] || "", qty: /^\d+$/.test(q || "") ? Number(q) : null, text: ls.join("\n") };
  }).filter((i) => i.title);
  const addr = [...document.querySelectorAll("#deliver-to-address-text")].filter(shown);
  const pay = [...document.querySelectorAll("#payment-option-text-default")].filter(shown);
  const recurring = /Subscribe\s*(?:&|and)\s*Save|Subscription saving|Delivery every|Ships every|Auto-deliver/i;
  const body = (document.body as HTMLElement).innerText || "";
  const units = rows.map((l) => l.match(/^Items? \((\d+)\):/)).find(Boolean);
  return JSON.stringify({
    lines: rows, totals: rows.filter((l) => /^Order total:/i.test(l)).map((l) => l.replace(/^Order total:\s*/i, "")),
    units: units ? Number(units[1]) : null,
    to: one((document.querySelector("#deliver-to-customer-text") as HTMLElement | null) ?? document.createElement("i")),
    address: addr[0] ? one(addr[0]) : "", addressFields: addr.length,
    pay: pay[0] ? ((pay[0].innerText || "").split("\n").map((l) => l.trim()).filter(Boolean)[0] || "") : "", payFields: pay.length,
    arrival: (body.match(/^Arriving .+$/m) || [""])[0], items: items.map((i) => ({ title: i.title, qty: i.qty })),
    subscription: rows.some((l) => recurring.test(l)) || items.some((i) => recurring.test(i.text)) || !!document.querySelector("[id^='sns-item']"),
    placeButtons: [...document.querySelectorAll("#submitOrderButtonId input[name='placeYourOrder1']")].length,
    path: location.origin + location.pathname,
  });
}

function xChallenge() {
  const q = (s: string) => !!document.querySelector(s);
  const body = ((document.body as HTMLElement | null)?.innerText || "");
  return JSON.stringify({
    signin: [...document.querySelectorAll("form[name='signIn'], #ap_email, #ap_password, #auth-mfa-otpcode, form[action*='/ap/signin']")].some((e) => e.getClientRects().length > 0),
    captcha: q("form[action*='validateCaptcha'], form[action*='/checkpoint/'], #captchacharacters, iframe[src*='captcha']") || /^\/checkpoint\//.test(location.pathname) || /Enter the characters you see below|Type the characters you see in this image|discuss automated access to Amazon data|make sure you're not a robot|Check the box to continue/i.test(body),
  });
}

function xThanks() {
  const body = (document.body as HTMLElement).innerText || "";
  // Only a page that has left checkout review can be a confirmation; text on the review page itself never counts.
  const left = !/\/spc(?:\/|$)/.test(location.pathname) && !document.querySelector("#submitOrderButtonId");
  const link = [...document.querySelectorAll("a[href*='orderId='], a[href*='orderID=']")].map((a) => a.getAttribute("href") || "").join(" ");
  return JSON.stringify({ placed: left && /thankyou/i.test(location.pathname) && /Order placed, thank|Thank you, your order has been placed/i.test(body), id: left ? ((link.match(/(?:orderI[dD])=(\d{3}-\d{7}-\d{7})/) || ["", ""])[1]) : "", arrival: (body.match(/(?:Arriving|Delivery:|Estimated delivery:?)\s*[^\n]{3,60}/) || [""])[0] });
}
// ── the browser ────────────────────────────────────────────────────────────

const PLACE = "#submitOrderButtonId input[name='placeYourOrder1']";

/**
 * Whether `place` may reach the browser. False since 2026-12-01: two independent reviews failed the path, because the
 * page is checked and then clicked in separate steps and products are matched by displayed title, not a stable id.
 * It turns true only with a passing independent review recorded in the work's ISA. Until then an order ends with the
 * product in the cart and the checkout read back, and the account owner places it themselves.
 */
export const PLACE_CLEARED = false;

function testContextId(): string {
  const prefs = join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env");
  const m = existsSync(prefs) ? readFileSync(prefs, "utf8").match(/^\s*(?:export\s+)?INTERCEPTOR_TEST_CONTEXT_ID=["']?([^"'\s#]+)/m) : null;
  if (!m) throw new Error("INTERCEPTOR_TEST_CONTEXT_ID is not set in the Interceptor preferences.env");
  return m[1]!;
}

async function icp(args: string[], timeout = 60_000): Promise<any> {
  let stdout = "";
  try { ({ stdout } = await run("interceptor", [...args, "--json"], { timeout, maxBuffer: 32 * 1024 * 1024 })); }
  catch (e: any) { stdout = String(e?.stdout ?? ""); if (!stdout) throw new Error("interceptor " + args[0] + " failed"); }
  let j: any;
  try { j = JSON.parse(stdout); } catch { throw new Error("interceptor " + args[0] + " returned no JSON"); }
  if (!j.success) throw new Error("interceptor " + args[0] + " failed: " + scrub(String(j.error ?? "")));
  return j;
}

/** A fixed rate limit between page loads. Deliberately not randomized: it slows the tool down, it does not disguise it. */
const pace = () => Bun.sleep(1500);

export class Tab {
  private constructor(private ctx: string, readonly id: string) {}
  /** A tab already opened by this run on a page that is not Amazon's. */
  static adopt(ctx: string, id: string): Tab { invariant(/^\d+$/.test(id), "a tab id"); return new Tab(ctx, id); }
  static async open(url: string): Promise<Tab> {
    const script = join(getClaudeDir(), "skills/Interceptor/Tools/EnsureTestProfile.sh");
    try { await run("bash", [script], { timeout: 120_000 }); }
    catch (e: any) { throw new Error("test browser not ready: " + scrub((e?.stderr || e?.message || "").toString().trim().split("\n").pop() ?? "")); }
    const ctx = testContextId();
    const j = await icp(["open", url, "--context", ctx, "--text-only", "--no-reuse", "--timeout", "8000"]);
    const id = j.data?.tabId ?? j.tabId;
    if (id === undefined || id === null) throw new Error("the browser opened no tab");
    const tab = new Tab(ctx, String(id));
    await tab.guard();
    return tab;
  }
  private get at() { return ["--context", this.ctx, "--tab", this.id]; }
  async url(): Promise<string> {
    const tabs: { id: number; url: string }[] = (await icp(["tabs", "--context", this.ctx])).data ?? [];
    const t = tabs.find((x) => String(x.id) === this.id);
    if (!t) throw new Error("the working tab disappeared");
    return t.url;
  }
  async text(): Promise<string> { return String((await icp(["text", ...this.at])).data ?? ""); }
  /** Ends the run on a sign-in page or robot check. */
  async guard() {
    const u = await this.url();
    if (new URL(u).hostname !== "www.amazon.com") throw new Error("the tab left amazon.com");
    let c = challenge(u, "");
    if (!c) {
      // Structure first (a sign-in form or captcha field actually on the page), the page's whole text when that cannot run.
      const s = await this.js<{ signin: boolean; captcha: boolean }>(xChallenge).catch(() => null);
      c = s ? (s.signin ? "signin" : s.captcha ? "captcha" : null) : challenge(u, await this.text());
    }
    if (c) throw new ChallengeError(c);
  }
  async goto(url: string) {
    invariant(url.startsWith(ORIGIN + "/"), "navigation stays on amazon.com");
    await pace();
    await icp(["navigate", url, ...this.at]);
    await Bun.sleep(1200);
    await this.guard();
  }
  async js<T>(fn: Function, ...args: unknown[]): Promise<T> {
    const code = "(" + fn.toString() + ")(" + args.map((a) => JSON.stringify(a)).join(",") + ")";
    const d = (await icp(["eval", code, "--main", "--no-reload", ...this.at])).data;
    return (typeof d === "string" ? JSON.parse(d) : d) as T;
  }
  /** Polls an extractor until ok(result) or the time runs out; returns the last result either way. */
  async until<T>(fn: Function, ok: (r: T) => boolean, ms = 12_000, ...args: unknown[]): Promise<T> {
    const end = Date.now() + ms;
    let last = await this.js<T>(fn, ...args).catch(() => null as T);
    while (!(last && ok(last)) && Date.now() < end) { await Bun.sleep(700); last = await this.js<T>(fn, ...args).catch(() => null as T); }
    // A page that never became readable may be a challenge; that ends the run here instead of further polling or navigation.
    if (!(last && ok(last))) await this.guard();
    return last;
  }
  /** Clicks a selector only when it matches exactly one element. */
  async click(selector: string) {
    const { n } = await this.js<{ n: number }>(xCount, selector);
    if (n !== 1) throw new Error("expected one element to click, found " + n);
    await icp(["click", "--selector", selector, ...this.at]);
  }
  async close() { await icp(["tab", "close", this.id, "--context", this.ctx]).catch(() => {}); }
}

/** The name this tool gives itself to Amazon, from the owner's decision; null when the owner chose not to name it. */
let agentName: string | null = null;
const agentLock = () => join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Order/amazon-browser.lock");
const uaCache = () => join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Order/amazon-browser-ua.txt");
/** A page on this machine to read the browser's own user agent from before any request reaches Amazon. */
const LOCAL_PAGE = "http://localhost:31337/";

/**
 * Opens a tab on the url and runs the work in it. When the owner chose to name the tool, Amazon's Agent Terms want
 * "Agent/<name>" in the user agent string of every request. Interceptor's header rule covers the whole test profile, not
 * one tab, so it is added only for the length of one run, under a lock so a second run waits instead of removing the tag
 * from under the first, and removed when the run ends. The tab starts on a local page, where the browser's own user agent
 * is read and the rule is set, so no request reaches Amazon untagged.
 */
async function withTab<T>(url: string, work: (tab: Tab) => Promise<T>): Promise<T> {
  if (!agentName) {
    const tab = await Tab.open(url);
    try { return await work(tab); } finally { await tab.close(); }
  }
  const script = join(getClaudeDir(), "skills/Interceptor/Tools/EnsureTestProfile.sh");
  try { await run("bash", [script], { timeout: 120_000 }); } catch { throw new Error("test browser not ready"); }
  const ctx = testContextId();
  const lock = agentLock();
  mkdirSync(dirname(lock), { recursive: true });
  const until = Date.now() + 120_000;
  for (;;) {
    try { mkdirSync(lock); break; } catch {
      // A lock left by a run that died more than ten minutes ago is stale.
      try { const { mtimeMs } = await import("node:fs").then((f) => f.statSync(lock)); if (Date.now() - mtimeMs > 600_000) { rmdirSync(lock); continue; } } catch {}
      if (Date.now() > until) throw new Error("another Amazon run held the browser for two minutes");
      await Bun.sleep(1000);
    }
  }
  let tab: Tab | null = null;
  try {
    const j = await icp(["open", LOCAL_PAGE, "--context", ctx, "--text-only", "--no-reuse", "--timeout", "5000"]);
    tab = Tab.adopt(ctx, String(j.data?.tabId ?? j.tabId));
    let ua = String((await icp(["eval", "navigator.userAgent", "--main", "--no-reload", "--context", ctx, "--tab", tab.id]).catch(() => ({ data: "" }))).data ?? "");
    if (/^Mozilla\/5\.0 /.test(ua)) writeFileSync(uaCache(), ua + "\n");
    else if (existsSync(uaCache())) ua = readFileSync(uaCache(), "utf8").trim();
    if (!/^Mozilla\/5\.0 /.test(ua) || /\bAgent\//.test(ua)) throw new Error("the browser's user agent could not be read, so the Agent tag cannot be set; nothing was sent to Amazon");
    await icp(["headers", "add", "User-Agent", ua + " Agent/" + agentName, "--context", ctx]);
    await tab.goto(url);
    return await work(tab);
  } finally {
    // "headers remove" adds a rule that strips the header (verified 2026-12-01: requests then went out with no user agent
    // at all), so the tag is taken off by clearing the rules this run set.
    await icp(["headers", "clear", "--context", ctx]).catch(() => {});
    if (tab) await tab.close();
    try { rmdirSync(lock); } catch {}
  }
}

// ── reads ──────────────────────────────────────────────────────────────────

const ORDERS_URL = (window: string, page: number) => ORIGIN + "/your-orders/orders?timeFilter=" + encodeURIComponent(window) + "&startIndex=" + page * 10;

async function readOrders(tab: Tab, window: string, pages: number) {
  const orders: Order[] = [];
  let more = false, count = "";
  for (let p = 0; p < pages; p++) {
    if (p > 0) await tab.goto(ORDERS_URL(window, p));
    const r = await tab.until<{ orders: unknown[]; count: string; next: boolean }>(xOrders, (x) => x.orders.length > 0 || !!x.count, 10_000);
    if (!r) throw new Error("the orders page could not be read");
    orders.push(...normalizeOrders(r.orders));
    count = r.count || count; more = r.next;
    if (!r.next) break;
  }
  return { orders, more, count };
}

async function readCart(tab: Tab): Promise<{ items: CartItem[]; subtotal: number | null }> {
  await tab.goto(ORIGIN + "/gp/cart/view.html");
  const r = await tab.until<{ ready: boolean; items: any[]; subtotal: string }>(xCart, (x) => x.ready, 10_000);
  if (!r?.ready) throw new Error("the cart page could not be read");
  return { items: r.items.map((i) => ({ asin: i.asin, qty: i.qty, price: usd("$" + i.price), title: i.title })), subtotal: usd(r.subtotal) };
}

/** From the cart to the checkout review page, reading it and clicking nothing that buys or adds. */
async function toReview(tab: Tab): Promise<Review> {
  await tab.click("input[name='proceedToRetailCheckout']");
  await Bun.sleep(4000);
  await tab.guard();
  for (let hop = 0; hop < 2; hop++) {
    const u = new URL(await tab.url());
    if (/\/checkout\/p\/[^/]+\/spc/.test(u.pathname)) break;
    // The "Need anything else?" page sits between cart and checkout; its Continue link is followed, its Add buttons never.
    const { href } = await tab.js<{ href: string }>(xContinueHref);
    if (!href.startsWith(ORIGIN + "/checkout/")) throw new Error("checkout asked for a choice (address, payment or delivery) before the review page; that choice is the principal's");
    await tab.goto(href);
    await Bun.sleep(3500);
  }
  return readReview(tab);
}

/** Reads the checkout review page the tab is on. The total is set only from exactly one strictly parsed "Order total" row. */
async function readReview(tab: Tab): Promise<Review> {
  if (!/\/checkout\/p\/[^/]+\/spc/.test(new URL(await tab.url()).pathname)) throw new Error("the checkout review page was not reached");
  const r = await tab.until<any>(xReview, (x) => x.lines.length > 0 && x.placeButtons > 0, 12_000);
  if (!r || !String(r.path).startsWith(ORIGIN + "/checkout/p/")) throw new Error("the checkout review page could not be read");
  const c = r.totals.length === 1 ? centsOf(r.totals[0]) : null;
  return { ...r, total: c === null ? null : c / 100 };
}

const pendingPath = () => join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Order/amazon-pending.json");

// ── session state and the record ───────────────────────────────────────────

interface SessionRecord { enrolled: boolean; enrolledAt: string | null; lastState: SessionState; stateSince: string; lastChecked: string }
const sessionPath = () => join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Order/amazon-session.json");

export function nextSession(prev: SessionRecord | null, state: SessionState, iso: string): SessionRecord {
  const next: SessionRecord = {
    enrolled: !!prev?.enrolled || state === "signed_in", enrolledAt: prev?.enrolledAt ?? (state === "signed_in" ? iso : null),
    lastState: state, stateSince: prev && prev.lastState === state ? prev.stateSince : iso, lastChecked: iso,
  };
  invariant(!next.enrolled || next.enrolledAt, "an enrolled session has an enrolledAt");
  invariant(next.stateSince <= next.lastChecked, "stateSince is not after lastChecked");
  return next;
}

/** Only a session that was once signed in is worth a text when it lapses. */
export function sessionSeverity(rec: SessionRecord): "info" | "low" | "high" {
  if (!rec.enrolled || rec.lastState === "signed_in") return "info";
  return rec.lastState === "signed_out" ? "high" : "low";
}

async function record(e: Record<string, unknown>) {
  const { writeEvent } = await import("../../../LIFEOS/REPLAY/lib/event.ts");
  const r = writeEvent(e as any);
  if (!r.ok) throw new Error("Replay refused the event: " + r.refused);
}

// ── commands ───────────────────────────────────────────────────────────────

const flag = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const money = (n: number | null) => (n === null ? "?" : "$" + n.toFixed(2));

function printOrder(o: Order) {
  console.log(o.id + " · " + o.placed + " · " + money(o.total));
  for (const s of o.shipments) {
    console.log("  " + (s.status || "(no status shown)") + (s.detail ? " — " + s.detail : ""));
    for (const i of s.items) console.log("    " + (i.qty > 1 ? i.qty + "× " : "") + i.title.slice(0, 110));
  }
}

const COMMANDS = ["session", "orders", "order", "search", "product", "cart", "cart-add", "cart-remove", "review", "place", "pending", "deliveries"];

/** Where the deliveries snapshot lives; Pulse's Today page reads it. */
export const deliveriesPath = () => join(getClaudeDir(), "LIFEOS/MEMORY/STATE/deliveries.json");
/** The most tracker pages one deliveries run reads, so a refresh stays a handful of page loads. */
const TRACKER_CAP = 8;

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const json = args.includes("--json");
  const out = (o: unknown, human: () => void) => { if (json) console.log(JSON.stringify(o, null, 2)); else human(); };
  if (!cmd || !COMMANDS.includes(cmd)) return usage();
  if (cmd === "pending") {
    // An order attempt whose click was sent and never confirmed. It blocks further orders until someone has read Your Orders.
    const p = pendingPath();
    if (!existsSync(p)) { console.log("No unconfirmed Amazon order attempt."); return 0; }
    if (args.includes("--clear")) {
      // Never while an order run holds the lock: that run may be the attempt this record is about.
      try { mkdirSync(p + ".lock"); } catch { console.error("An Amazon order run is in progress; nothing cleared."); return 2; }
      try { rmSync(p); } finally { rmdirSync(p + ".lock"); }
      console.log("Cleared.");
      return 0;
    }
    console.log(readFileSync(p, "utf8").trim());
    return 0;
  }
  const terms = amazonConfig();
  if (terms.agentTerms === null) {
    console.error("Amazon refused: Config.md records no decision on Amazon's Agent Terms (the \"Amazon agent terms\" line), so nothing touches the account. That decision is the account owner's.");
    return 2;
  }
  agentName = terms.agentTerms === "identify" ? terms.agentName : null;

  if (cmd === "session") {
    const iso = new Date().toISOString();
    let state = "unknown" as SessionState;
    let reason: string | undefined;
    let humanCheck = false;
    try { await withTab(ORDERS_URL("last30", 0), async (tab) => { state = classifySession({ url: await tab.url(), text: await tab.text() }); }); }
    catch (e) {
      if (e instanceof ChallengeError && e.kind === "signin") state = "signed_out";
      else { humanCheck = e instanceof ChallengeError; reason = scrub(e instanceof Error ? e.message : String(e)); }
    }
    const path = sessionPath();
    const prev = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as SessionRecord) : null;
    const rec = nextSession(prev, state, iso);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path + ".tmp", JSON.stringify(rec, null, 2) + "\n");
    renameSync(path + ".tmp", path);
    const label = state.replace("_", " ");
    if (!args.includes("--no-event")) await record({
      source: "order-amazon", kind: "life", severity: humanCheck && rec.enrolled ? "high" : sessionSeverity(rec), privacy_class: "personal", ts: iso,
      title: humanCheck ? "Amazon wants a person to tick a box" : "Amazon session " + label,
      summary: state === "signed_in" ? "Amazon account session is signed in." : state === "signed_out" ? "Amazon signed out in the test browser, so order status and ordering are paused until it is signed in again." : humanCheck ? "Amazon put an \"I am human\" check in front of the account in the test browser, so order status and shopping are paused until you tick it there once." : "Cannot tell whether Amazon is signed in.",
      dedup_key: "order-amazon:session:" + (humanCheck ? "human-check" : state) + ":" + rec.stateSince.slice(0, 10),
    });
    out({ state, enrolled: rec.enrolled, since: rec.stateSince, humanCheck, ...(reason ? { reason } : {}) }, () => console.log("Amazon: " + label + (reason ? " — " + reason : "")));
    return state === "signed_in" ? 0 : state === "signed_out" ? 3 : humanCheck ? 4 : 1;
  }

  if (cmd === "deliveries") {
    const now = new Date();
    const { principalTimezone } = await import("../../../LIFEOS/TOOLS/lib/Timezone.ts");
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: principalTimezone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    const rows = await withTab(ORDERS_URL("months-3", 0), async (tab) => {
      const { orders } = await readOrders(tab, "months-3", 2);
      const out: Record<string, unknown>[] = [];
      const done: Record<string, unknown>[] = [];
      const since = new Date(new Date(today + "T12:00:00Z").getTime() - DELIVERED_DAYS * 86_400_000).toISOString().slice(0, 10);
      let trackers = 0;
      for (const o of orders) for (const s of o.shipments) {
        if (s.state === "delivered") {
          const on = deliveredOn(s.status, today);
          if (on && on >= since) done.push({ merchant: "amazon", order_id: o.id, status: s.status, delivered_on: on, items: s.items.map((i) => ({ title: shortTitle(i.title), qty: i.qty })) });
          continue;
        }
        if (s.state !== "open") continue;
        let carrier: Carrier | null = null, trackingId: string | null = null, stage: string | null = null;
        if (s.track && trackers < TRACKER_CAP) {
          trackers++;
          await tab.goto(ORIGIN + s.track);
          const t = await tab.until<any>(xTracker, trackerReady, 10_000);
          if (t) {
            trackingId = t.trackingId || null;
            carrier = carrierOf(String(t.body ?? ""), trackingId);
            stage = trackerStage(t);
          }
        }
        out.push({
          merchant: "amazon", order_id: o.id, placed: o.placed, total: o.total, status: s.status, detail: s.detail,
          eta_start: etaStart(s.status, today), stage, shipped: shippedOf(stage, trackingId), carrier, tracking_id: trackingId,
          items: s.items.map((i) => ({ title: shortTitle(i.title), qty: i.qty })),
        });
      }
      done.sort((a, b) => String(b.delivered_on).localeCompare(String(a.delivered_on)));
      return { out, done };
    });
    const delivered = rows.done;
    rows.out.sort((a, b) => String(a.eta_start ?? "9999").localeCompare(String(b.eta_start ?? "9999")));
    const snap = { generated_at: now.toISOString(), today, sources: ["amazon"], deliveries: rows.out, delivered };
    if (args.includes("--write")) {
      const p = deliveriesPath();
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p + ".tmp", JSON.stringify(snap, null, 2) + "\n");
      renameSync(p + ".tmp", p);
    }
    out(snap, () => {
      for (const d of rows.out as any[]) console.log((d.eta_start ?? "?") + " · " + (d.carrier ?? "carrier unknown") + " · " + d.status + " · " + d.items.map((i: any) => (i.qty > 1 ? i.qty + "× " : "") + i.title).join(", "));
      for (const d of delivered as any[]) console.log(d.delivered_on + " · delivered · " + d.items.map((i: any) => (i.qty > 1 ? i.qty + "× " : "") + i.title).join(", "));
      console.log(rows.out.length + " open deliveries, " + delivered.length + " delivered in " + DELIVERED_DAYS + " days" + (args.includes("--write") ? ", written to " + deliveriesPath() : ""));
    });
    return 0;
  }

  if (cmd === "orders") {
    const window = flag(args, "--window") ?? "months-3";
    const pages = Number(flag(args, "--pages") ?? 3);
    if (!/^(?:last30|months-3|year-\d{4})$/.test(window) || !Number.isSafeInteger(pages) || pages < 1 || pages > 20) return usage();
    const r = await withTab(ORDERS_URL(window, 0), (tab) => readOrders(tab, window, pages));
    const orders = args.includes("--open") ? r.orders.filter(isOpen) : r.orders;
    out({ orders, scanned: r.orders.length, more: r.more, window }, () => {
      for (const o of orders) printOrder(o);
      console.log("\n" + orders.length + (args.includes("--open") ? " open of " : " of ") + r.orders.length + " orders read" + (r.more ? " (older pages not read; raise --pages)" : "") + ".");
    });
    return 0;
  }

  if (cmd === "order") {
    const id = String(args[1] ?? "").match(ORDER_ID)?.[0];
    if (!id) return usage();
    const r = await withTab(ORIGIN + "/your-orders/order-details?orderID=" + id, async (tab) => {
      const d = await tab.until<any>(xDetail, (x) => x.shipments.length > 0, 10_000);
      const info = parseDetailText(await tab.text());
      const [order] = normalizeOrders([{ id, placed: d?.placed ?? "", total: info.total === null ? "" : "$" + info.total.toFixed(2), shipments: d?.shipments ?? [] }]);
      const tracking: Record<string, unknown>[] = [];
      for (const s of order?.shipments ?? []) {
        if (s.state !== "open" || !s.track) continue;
        await tab.goto(ORIGIN + s.track);
        const t = await tab.until<any>(xTracker, trackerReady, 10_000);
        if (t) tracking.push({ items: s.items.map((i) => i.title.slice(0, 60)), ...t });
      }
      return { order, ...info, tracking };
    });
    if (!r.order) throw new Error("that order could not be read");
    out(r, () => {
      printOrder(r.order!);
      for (const l of r.summary) console.log("  " + l.label + ": " + money(l.amount));
      if (r.payment) console.log("  Paid with: " + r.payment);
      for (const t of r.tracking as any[]) console.log("  Tracker: " + t.headline + (t.milestones.length ? " · " + t.milestones.map((m: any) => (m.done ? "✓ " : "· ") + m.label).join("  ") : "") + (t.carrier ? " · " + t.carrier : "") + (t.trackingId ? " " + t.trackingId : ""));
    });
    return 0;
  }

  if (cmd === "search") {
    const q = args[1]; const max = Number(flag(args, "--max") ?? 8);
    if (!q || q.startsWith("--") || !Number.isSafeInteger(max) || max < 1 || max > 30) return usage();
    const r = await withTab(ORIGIN + "/s?k=" + encodeURIComponent(q), (tab) => tab.until<{ results: any[] }>(xSearch, (x) => x.results.length > 0, 10_000, max));
    const results = (r?.results ?? []).map((x) => ({ ...x, price: usd(x.price) }));
    out({ results }, () => { for (const x of results) console.log(x.asin + " · " + money(x.price) + (x.sponsored ? " · sponsored" : "") + " · " + x.title.slice(0, 90) + (x.delivery ? "\n    " + x.delivery : "")); });
    return 0;
  }

  if (cmd === "product") {
    const asin = String(args[1] ?? "");
    if (!ASIN.test(asin)) return usage();
    const p = await withTab(ORIGIN + "/dp/" + asin, (tab) => tab.until<any>(xProduct, (x) => !!x.title, 10_000));
    if (!p?.title) throw new Error("that product page could not be read");
    const product = { ...p, price: usd(p.price) };
    out(product, () => console.log(product.title + "\n  " + money(product.price) + " · " + product.availability + "\n  Sold by " + (product.soldBy || "?") + ", ships from " + (product.shipsFrom || "?") + "\n  " + product.delivery + (product.returns ? "\n  " + product.returns : "")));
    return 0;
  }

  if (cmd === "cart") {
    const c = await withTab(ORIGIN + "/gp/cart/view.html", readCart);
    out(c, () => { for (const i of c.items) console.log(i.asin + " · " + i.qty + " × " + money(i.price) + " · " + i.title.slice(0, 90)); console.log(c.items.length ? "Subtotal " + money(c.subtotal) : "The cart is empty."); });
    return 0;
  }

  if (cmd === "cart-add") {
    const asin = String(args[1] ?? ""); const qty = Number(flag(args, "--qty") ?? 1);
    if (!ASIN.test(asin) || !Number.isSafeInteger(qty) || qty < 1 || qty > 99) return usage();
    const r = await withTab(ORIGIN + "/gp/cart/view.html", async (tab) => {
      const before = await readCart(tab);
      if (before.items.some((i) => i.asin === asin)) return { added: false, reason: "already in the cart", cart: before };
      await tab.goto(ORIGIN + "/dp/" + asin);
      const p = await tab.until<any>(xProduct, (x) => !!x.title, 10_000);
      if (!p?.canAdd) return { added: false, reason: "this product page has no Add to Cart button (unavailable, or it needs a choice of seller or option)", cart: before };
      if (qty > 1 && !(await tab.js<{ ok: boolean }>(xSetQty, qty)).ok) return { added: false, reason: "quantity " + qty + " is not offered on the product page", cart: before };
      await tab.click("#add-to-cart-button");
      await Bun.sleep(3000);
      const after = await readCart(tab);
      const line = after.items.find((i) => i.asin === asin);
      return { added: !!line && line.qty === qty, reason: line ? (line.qty === qty ? "" : "the cart shows quantity " + line.qty) : "the item did not appear in the cart", product: { title: p.title, price: usd(p.price), soldBy: p.soldBy, delivery: p.delivery }, cart: after };
    });
    out(r, () => console.log((r.added ? "Added. " : "Not added: " + r.reason + ". ") + "Cart: " + r.cart.items.map((i) => i.qty + "× " + i.title.slice(0, 50)).join(" | ") + " · subtotal " + money(r.cart.subtotal)));
    return r.added ? 0 : 1;
  }

  if (cmd === "cart-remove") {
    const asin = String(args[1] ?? "");
    if (!ASIN.test(asin)) return usage();
    const r = await withTab(ORIGIN + "/gp/cart/view.html", async (tab) => {
      const before = await readCart(tab);
      if (!before.items.some((i) => i.asin === asin)) return { removed: false, cart: before };
      await tab.click("#sc-active-cart .sc-list-item[data-asin='" + asin + "'] input[name^='submit.delete-active']");
      await Bun.sleep(2500);
      const after = await readCart(tab);
      return { removed: !after.items.some((i) => i.asin === asin), cart: after };
    });
    out(r, () => console.log((r.removed ? "Removed. " : "Not in the cart, nothing removed. ") + (r.cart.items.length ? "Cart: " + r.cart.items.map((i) => i.qty + "× " + i.title.slice(0, 50)).join(" | ") : "The cart is empty.")));
    return r.removed ? 0 : 1;
  }

  if (cmd === "review") {
    const r = await withTab(ORIGIN + "/gp/cart/view.html", async (tab) => {
      const cart = await readCart(tab);
      if (!cart.items.length) return { cart, review: null };
      const review = await toReview(tab);
      await tab.goto(ORIGIN + "/gp/cart/view.html");
      return { cart, review };
    });
    out(r, () => {
      if (!r.review) { console.log("The cart is empty; nothing to review."); return; }
      for (const i of r.review.items) console.log((i.qty ?? "?") + "× " + i.title.slice(0, 110));
      for (const l of r.review.lines) console.log("  " + l);
      console.log("  " + r.review.to + ", " + r.review.address + "\n  " + r.review.pay + "\n  " + r.review.arrival + (r.review.subscription ? "\n  Carries a Subscribe and Save line." : ""));
    });
    return 0;
  }

  if (cmd === "place") {
    const path = args[1];
    if (!path || path.startsWith("--")) return usage();
    const modes = ["--issue-confirmation", "--standing", "--confirmation-token"].filter((m) => args.includes(m));
    if (modes.length > 1 || args.filter((a) => a === "--confirmation-token").length > 1) { console.error("Order refused: give exactly one of --issue-confirmation, --confirmation-token <echo> or --standing."); return 2; }
    const token = flag(args, "--confirmation-token");
    if (modes[0] === "--confirmation-token" && !/^[a-f0-9]{64}$/.test(token ?? "")) { console.error("Confirmation refused: invalid confirmation token"); return 1; }
    const mode: GateMode = modes[0] === "--issue-confirmation" ? "issue" : modes[0] === "--standing" ? "standing" : "token";
    const request = (await Bun.file(path).json()) as PlaceRequest;
    const cfg = terms;
    const pre = checkRequest(request, cfg, mode);
    if (!pre.ok) { console.error(pre.reason); return 2; }
    if (mode === "token" && !token) { const r = requireConfirmation({ action: "amazon-place", detail: JSON.stringify(request) }); if (!r.ok) console.error(r.reason); return 1; }
    // One order run at a time on this account; the unconfirmed-attempt check happens inside the lock.
    const lock = pendingPath() + ".lock";
    mkdirSync(dirname(lock), { recursive: true });
    try { mkdirSync(lock); } catch { console.error("Order refused: another Amazon order run is in progress."); return 2; }
    const toCart = (tab: Tab) => tab.goto(ORIGIN + "/gp/cart/view.html");
    try {
      if (existsSync(pendingPath())) { console.error("Order refused: an earlier Amazon order attempt was never confirmed. Read Your Orders first, then clear it with: Amazon.ts pending --clear"); return 2; }
      if (!PLACE_CLEARED) { console.error("Order refused: placing Amazon orders is switched off until an independent review passes this path. Nothing was opened or clicked. Put the item in the cart, read the checkout back with review, and the account owner places it."); return 2; }
      return await withTab(ORDERS_URL("last30", 0), async (tab) => {
        // The orders that already exist, so only an order that appears after the click can count as this one.
        const before = new Set((await readOrders(tab, "last30", 1)).orders.map((o) => o.id));
        const cart = await readCart(tab);
        // Cart contents are checked before checkout is entered, so a foreign item never reaches the review page on our click.
        const cc = checkCart(request, cart.items);
        if (!cc.ok) { console.error(cc.reason); return 2; }
        const review = await toReview(tab);
        const g = gate(request, cfg, cart.items, review, mode);
        if (!g.ok) { console.error(g.reason); await toCart(tab); return 2; }
        if (mode === "issue") {
          console.log(JSON.stringify({ action: "amazon-place", token: issue("amazon-place", g.detail), review }, null, 2));
          await toCart(tab);
          return 0;
        }
        if (mode === "token") {
          const r = requireConfirmation({ action: "amazon-place", detail: g.detail, token });
          if (!r.ok) { console.error(r.reason); await toCart(tab); return 1; }
        }
        // Read the page again right before the click: anything that moved since the gate voids the run.
        const again = await readReview(tab);
        const g2 = gate(request, cfg, cart.items, again, mode);
        if (!g2.ok || g2.detail !== g.detail) { console.error("Order refused: the checkout page changed between the check and the click; nothing was placed."); await toCart(tab); return 2; }
        await tab.guard();
        writeFileSync(pendingPath(), JSON.stringify({ at: new Date().toISOString(), total: review.total, itemLines: request.items.length }) + "\n");
        // The one click that spends money. It happens once; from here every failure is exit 5, never a retry.
        let outcome: { id: string; arrival: string } | null = null;
        try {
          await tab.click(PLACE);
          await Bun.sleep(5000);
          const done = await tab.until<{ placed: boolean; id: string; arrival: string }>(xThanks, (x) => x.placed, 20_000);
          if (done?.placed && done.id && !before.has(done.id)) outcome = { id: done.id, arrival: done.arrival };
          else {
            await tab.goto(ORDERS_URL("last30", 0));
            const fresh = (await readOrders(tab, "last30", 1)).orders.find((o) => !before.has(o.id) && o.total !== null && cents(o.total) === cents(review.total!) && sameItems(o, request));
            if (fresh) outcome = { id: fresh.id, arrival: fresh.shipments[0]?.status ?? "" };
          }
        } catch { outcome = null; }
        if (!outcome) {
          console.error("The Place your order click was sent, but no confirmation page or new matching order was found. Do not place it again; read Your Orders first, then run: Amazon.ts pending --clear");
          return 5;
        }
        rmSync(pendingPath(), { force: true });
        await record({
          source: "order-amazon", kind: "life", severity: "info", privacy_class: "personal", ts: new Date().toISOString(),
          title: "Amazon order placed", summary: "Amazon order placed: " + request.items.length + " item line(s), " + money(review.total) + ".",
          dedup_key: "order-amazon:placed:" + outcome.id,
        }).catch(() => console.error("order placed; the record was not written"));
        console.log(JSON.stringify({ placed: true, orderId: outcome.id, total: review.total, arrival: outcome.arrival || review.arrival, items: review.items }, null, 2));
        return 0;
      });
    } finally { try { rmdirSync(lock); } catch {} }
  }

  return usage();
}

function usage(): number {
  console.error("usage: Amazon.ts session | orders [--open] [--window W] [--pages N] | order <id> | search \"<q>\" [--max N] | product <ASIN> | cart | cart-add <ASIN> [--qty N] | cart-remove <ASIN> | review | place <request.json> --issue-confirmation|--confirmation-token <echo>|--standing | pending [--clear] | deliveries [--write]   (add --json for structured output)");
  return 2;
}

if (import.meta.main) {
  main().then((c) => process.exit(c)).catch((e) => {
    if (e instanceof ChallengeError) { console.error(e.message); process.exit(e.kind === "signin" ? 3 : 4); }
    console.error("Amazon: " + scrub(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  });
}
