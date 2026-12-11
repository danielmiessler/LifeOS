/**
 * Pulse nav use (Pulse ISA F50, ISC-925..926): which pages the user opens, counted on this server so the laptop and
 * the phone draw the same most-used bar on top of the nav.
 *
 *   GET  /api/nav/top    → { pins, slots }   pins first, then the ranked slots
 *   POST /api/nav/visit  { href }            one visit to a nav page
 *   POST /api/nav/pin    { href, pinned }    pin or unpin a page
 *   POST /api/nav/order  { hrefs }           the order the person arranged the bar in (ISC-1201)
 *   POST /api/nav/hide   { href, hidden }    take a page off the bar so it never shows or ranks back on, or let it back as it was (ISC-1202)
 *
 * Plain text only: visits append one JSON line each to state/nav-visits.jsonl; the bar's slots and pins sit in
 * state/nav-bar.json. Slots stay put: a page keeps its slot while its score stays in the top HOLD, a freed slot goes
 * to the best-scoring page not on the bar, and pins come first, never drop, and sit on top of the SLOTS ranked pages
 * rather than taking their room, so a pin may wrap the bar onto a second row (ISC-1187). The client fills any room left from
 * its default list and drops pages whose module is off.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";

export const SLOTS = 8;
export const HOLD = 16;
export const HALF_LIFE_DAYS = 14;
/** Visits older than this no longer move a score enough to matter; they are skipped on read. */
const WINDOW_DAYS = 180;

/**
 * A nav page's href: one or two lowercase path segments, the shapes nav-manifest entries have (/telos, /memory/health).
 * One segment only kept /memory/health off the bar: its visits and pins were refused with a 400 (ISC-1194).
 */
export const HREF = /^\/[a-z0-9][a-z0-9-]{0,39}(?:\/[a-z0-9][a-z0-9-]{0,39})?$/;

export interface Visit { ts: number; href: string }
/**
 * order: the sequence the person arranged the bar in; the client draws pages in this order and puts any page not in it
 * after them. hidden: pages the person took off the bar; they never rank, pin or fill back on until pinned again.
 */
export interface BarState { slots: string[]; pins: string[]; order: string[]; hidden: string[] }
/** Enough for every nav page; a longer list is cut. */
export const ORDER_MAX = 64;

/** Each page's visits, each worth half as much per HALF_LIFE_DAYS of age. */
export function scores(visits: Visit[], now: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const v of visits) {
    const age = Math.max(0, (now - v.ts) / 86_400_000);
    out.set(v.href, (out.get(v.href) ?? 0) + Math.pow(0.5, age / HALF_LIFE_DAYS));
  }
  return out;
}

/**
 * The bar's ranked slots, holding positions: a slotted page stays where it is while it ranks in the top `hold`;
 * each freed or empty position takes the best-ranked page not already shown. Pins are excluded: they lead the bar and
 * add to its n ranked pages, never take their room (ISC-1187).
 */
export function rankSlots(prev: string[], pins: string[], score: Map<string, number>, n = SLOTS, hold = HOLD, hidden: string[] = []): string[] {
  const room = n;
  const off = new Set(hidden);
  const ranked = [...score.entries()].filter(([h, s]) => s > 0 && !off.has(h)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([h]) => h);
  const held = new Set(ranked.slice(0, hold));
  const pinned = new Set(pins);
  const seen = new Set<string>();
  const slots: (string | null)[] = prev.filter((h) => !pinned.has(h)).slice(0, room).map((h) => {
    if (!held.has(h) || seen.has(h)) return null;
    seen.add(h);
    return h;
  });
  while (slots.length < room) slots.push(null);
  const fresh = ranked.filter((h) => !pinned.has(h) && !seen.has(h));
  const filled = slots.map((h) => h ?? fresh.shift() ?? null).filter((h): h is string => h !== null);
  return filled;
}

export function stateDir(): string {
  return process.env.PULSE_NAV_STATE_DIR ?? join(import.meta.dir, "..", "state");
}
const visitsPath = () => join(stateDir(), "nav-visits.jsonl");
const barPath = () => join(stateDir(), "nav-bar.json");

export function readVisits(now = Date.now()): Visit[] {
  if (!existsSync(visitsPath())) return [];
  const since = now - WINDOW_DAYS * 86_400_000;
  const out: Visit[] = [];
  for (const line of readFileSync(visitsPath(), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as Visit;
      if (typeof v.ts === "number" && v.ts >= since && typeof v.href === "string" && HREF.test(v.href)) out.push(v);
    } catch {
      // A torn last line from a crash mid-append: skip it, the rest still counts.
    }
  }
  return out;
}

export function readBar(): BarState {
  try {
    const raw = JSON.parse(readFileSync(barPath(), "utf8")) as Partial<BarState>;
    const ok = (a: unknown) => (Array.isArray(a) ? a.filter((h): h is string => typeof h === "string" && HREF.test(h)) : []);
    return { slots: ok(raw.slots), pins: ok(raw.pins), order: ok(raw.order).slice(0, ORDER_MAX), hidden: ok(raw.hidden) };
  } catch {
    return { slots: [], pins: [], order: [], hidden: [] };
  }
}

function writeBar(bar: BarState): void {
  invariant(bar.pins.every((h) => HREF.test(h)) && bar.slots.every((h) => HREF.test(h)), "nav bar holds only nav hrefs");
  invariant(new Set([...bar.pins, ...bar.slots]).size === bar.pins.length + bar.slots.length, "nav bar shows no page twice");
  invariant(bar.slots.length <= SLOTS, "nav bar ranks at most SLOTS pages beside its pins");
  invariant([...bar.order, ...bar.hidden].every((h) => HREF.test(h)), "nav order and hidden hold only nav hrefs");
  invariant(new Set(bar.order).size === bar.order.length && bar.order.length <= ORDER_MAX, "nav order names a page once, at most ORDER_MAX");
  invariant(!bar.hidden.some((h) => bar.slots.includes(h)), "a hidden page is never ranked");
  mkdirSync(stateDir(), { recursive: true });
  const tmp = barPath() + ".tmp";
  writeFileSync(tmp, JSON.stringify(bar, null, 2) + "\n");
  renameSync(tmp, barPath());
}

export function recordVisit(href: string, now = Date.now()): void {
  invariant(HREF.test(href), "a nav visit names a nav href");
  mkdirSync(stateDir(), { recursive: true });
  appendFileSync(visitsPath(), JSON.stringify({ ts: now, href }) + "\n");
}

/** The bar as it stands now, re-ranked from the visits; the new slots are saved when they changed. */
export function currentBar(now = Date.now()): BarState {
  const bar = readBar();
  const slots = rankSlots(bar.slots, bar.pins, scores(readVisits(now), now), SLOTS, HOLD, bar.hidden);
  if (slots.join(" ") !== bar.slots.join(" ")) writeBar({ ...bar, slots });
  return { ...bar, slots };
}

export function setPin(href: string, pinned: boolean): BarState {
  invariant(HREF.test(href), "a nav pin names a nav href");
  const bar = readBar();
  const pins = pinned ? (bar.pins.includes(href) ? bar.pins : [...bar.pins, href]) : bar.pins.filter((h) => h !== href);
  // Pinning a page the person took off the bar brings it back.
  const hidden = pinned ? bar.hidden.filter((h) => h !== href) : bar.hidden;
  writeBar({ ...bar, pins, hidden, slots: bar.slots.filter((h) => !pins.includes(h)).slice(0, SLOTS) });
  return currentBar();
}

/** The person's arrangement of the bar: nav hrefs, each once, in the order they want them drawn (ISC-1201). */
export function setOrder(hrefs: string[]): BarState {
  const seen = new Set<string>();
  const order = hrefs.filter((h) => HREF.test(h) && !seen.has(h) && (seen.add(h), true)).slice(0, ORDER_MAX);
  writeBar({ ...readBar(), order });
  return currentBar();
}

/**
 * Take a page off the bar (ISC-1202): it leaves the ranked slots, the client draws it nowhere, and no visit, default or
 * ranking puts it back. Its pin and its place in the order are kept, so putting it back (hidden=false) returns it
 * exactly as it was; pinning it from its group panel also lets it back.
 */
export function setHidden(href: string, hidden: boolean): BarState {
  invariant(HREF.test(href), "a hidden nav page names a nav href");
  const bar = readBar();
  if (!hidden) {
    writeBar({ ...bar, hidden: bar.hidden.filter((h) => h !== href) });
    return currentBar();
  }
  writeBar({ ...bar, slots: bar.slots.filter((h) => h !== href), hidden: bar.hidden.includes(href) ? bar.hidden : [...bar.hidden, href] });
  return currentBar();
}

async function hrefFrom(req: Request): Promise<{ href: string; body: Record<string, unknown> } | null> {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    return typeof body.href === "string" && HREF.test(body.href) ? { href: body.href, body } : null;
  } catch {
    return null;
  }
}

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (!pathname.startsWith("/api/nav/")) return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  const method = req.method.toUpperCase();
  if (pathname === "/api/nav/top") {
    if (method !== "GET") return new Response("method not allowed", { status: 405 });
    return Response.json(currentBar(), { headers: { "cache-control": "no-store" } });
  }
  if (pathname === "/api/nav/order") {
    if (method !== "POST") return new Response("method not allowed", { status: 405 });
    let hrefs: unknown;
    try {
      hrefs = ((await req.json()) as Record<string, unknown>).hrefs;
    } catch {
      hrefs = null;
    }
    if (!Array.isArray(hrefs) || !hrefs.every((h) => typeof h === "string" && HREF.test(h)))
      return Response.json({ error: "hrefs must be a list of nav page paths such as /telos" }, { status: 400 });
    return Response.json(setOrder(hrefs as string[]));
  }
  if (pathname === "/api/nav/visit" || pathname === "/api/nav/pin" || pathname === "/api/nav/hide") {
    if (method !== "POST") return new Response("method not allowed", { status: 405 });
    const got = await hrefFrom(req);
    if (!got) return Response.json({ error: "href must be a nav page path such as /telos" }, { status: 400 });
    if (pathname === "/api/nav/visit") {
      recordVisit(got.href);
      return Response.json(currentBar());
    }
    if (pathname === "/api/nav/hide") return Response.json(setHidden(got.href, got.body.hidden !== false));
    return Response.json(setPin(got.href, got.body.pinned !== false));
  }
  return Response.json({ error: "unknown nav route" }, { status: 404 });
}
