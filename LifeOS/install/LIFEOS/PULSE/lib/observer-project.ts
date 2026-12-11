/**
 * Observer projection (Pulse ISA F73, ISC-1433 to ISC-1438, ISC-1440): while observer mode is on, every answer that
 * leaves the daemon passes through here on its way out, after any saved copy and any compression, so a value the table
 * (`lib/observer-policy.ts`) does not serve never leaves the process.
 *
 * Observer mode is active for a request when the shared switch is on (`obfuscation().on`, LIFEOS/TOOLS/Obfuscate.ts) or
 * its Host is `observer.localhost` on any port, the address that is always projected.
 *
 *   project()                the pure projection of one parsed JSON answer through its route's policy
 *   observerWriteRefusal()   the write gate: a browser write while observer is active answers 423 unless allowlisted
 *   prepareObservedRequest() drops If-None-Match and If-Modified-Since, so a 304 can never point a browser back at a
 *                            real body it cached before the switch flipped
 *   observeResponse()        the outbound wrap: projects JSON, decodes gzip, deflate or br first, refuses every other
 *                            body on a route that is not open with 423, stamps X-Pulse-Observer, and sets pulse-obf=1 on
 *                            everything served at the observer address
 *
 * Wire shape while projecting (fixed by the F73 lead):
 *   - every /api answer carries `X-Pulse-Observer: projected`
 *   - a JSON object answer carries `observer: { projected: true, withheld: "all" | string[] }`; a whole withhold is exactly
 *     `{ "observer": { "projected": true, "withheld": "all" } }`, also for a top-level array
 *   - parts: the part's top-level fields are removed and `withheld` lists "part:<key>"; any other top-level field the
 *     policy's `serve` does not list is removed too and reported as "field:*", so a field added later fails closed
 *     (ISC-1467)
 *   - fields: only served paths are kept and `withheld` names policy paths with `*` for unlisted keys. A served path serves
 *     its whole subtree; an array element adds "[]" to the path ("items[].count"), and so does each value of a plain
 *     object whose path is served with "[]" (a record keyed by name: its keys are served with its values). A dropped key
 *     absent from the policy is reported as "<parent>.*".
 *   - a module that filtered rows itself under observer (wiki, workflows) names them in its body's observer.withheld as
 *     "rows:<collection>" (ROWS_ENTRY, lib/observer-public.ts; never a count, since a private collection's size is private). Those entries, and nothing else from the body's
 *     own `observer`, are carried into the stamp for open, parts and fields; the body's `observer` key is never
 *     projected or reported as a dropped field.
 *   - parts or fields on an answer that is not a JSON object (a top-level array, a bare value) withholds it whole, since
 *     there is nowhere to put the stamp and nothing to fill a part into.
 *
 * Pure apart from reading the request and response it is handed; it imports no sample (ISC-1326).
 */
import { brotliDecompressSync, inflateSync } from "node:zlib";
import type { ObserverPolicy } from "./observer-policy.ts";
import { ROWS_ENTRY } from "./observer-public.ts";

export const OBSERVER_HOST = "observer.localhost";
export const OBSERVER_HEADER = "X-Pulse-Observer";
/** The SSE stream carries only source names and the switch state; it passes unprojected. */
export const LIVE_ROUTE = "/api/live";
/** Writes a browser may still make while observer is active: the switch itself and display preferences (ISC-1437). */
export const WRITE_ALLOWLIST: ReadonlySet<string> = new Set(["POST /api/obfuscate", "POST /api/nav/visit", "POST /api/nav/pin"]);
/** How long a JSON body may take to arrive before the answer is refused instead. */
export const READ_TIMEOUT_MS = 30_000;

export type Withheld = "all" | string[];
export interface ObserverStamp { projected: true; withheld: Withheld }

const withheldAll = (): { observer: ObserverStamp } => ({ observer: { projected: true, withheld: "all" } });

// ── The pure projection ──

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A key with a path character in it never matches a served path, so data cannot spell its way onto the public surface. */
const PATHLIKE_KEY = /[.[\]]/;
const DROP: unique symbol = Symbol("drop");

/** Every strict prefix of a served path that ends at a segment boundary ("a.b[].c" gives "", "a", "a.b", "a.b[]"). */
function ancestorsOf(served: Iterable<string>): Set<string> {
  const out = new Set<string>([""]);
  for (const s of served) {
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "." || s.startsWith("[]", i)) out.add(s.slice(0, i));
    }
  }
  return out;
}

function projectFields(body: Record<string, unknown>, serve: readonly string[]): { kept: Record<string, unknown>; dropped: string[] } {
  const served = new Set(serve.map((s) => s.trim()).filter(Boolean));
  const ancestors = ancestorsOf(served);
  const dropped = new Set<string>();
  const visit = (node: unknown, path: string, shown: string): unknown => {
    if (served.has(path)) return node;
    if (!ancestors.has(path)) { dropped.add(shown); return DROP; }
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const el of node) { const v = visit(el, path + "[]", shown + "[]"); if (v !== DROP) out.push(v); }
      return out;
    }
    if (isObject(node)) {
      // "k[]" on a plain object: a record, every value of which is an element; its keys are served with it.
      if (served.has(path + "[]")) return node;
      if (ancestors.has(path + "[]")) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node)) { const r = visit(v, path + "[]", shown + "[]"); if (r !== DROP) out[k] = r; }
        return out;
      }
      return visitObject(node, path, shown);
    }
    // A bare value where the policy expected more structure underneath: nothing under it is served.
    dropped.add(shown);
    return DROP;
  };
  const visitObject = (node: Record<string, unknown>, path: string, shown: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      const masked = shown ? `${shown}.*` : "*";
      if (PATHLIKE_KEY.test(k)) { dropped.add(masked); continue; }
      const childPath = path ? `${path}.${k}` : k;
      const r = visit(v, childPath, ancestors.has(childPath) ? childPath : masked);
      if (r !== DROP) out[k] = r;
    }
    return out;
  };
  const kept = visitObject(body, "", "");
  return { kept, dropped: [...dropped].sort() };
}

/**
 * Splits a module's own `observer` off a body: the body without it, and the ROWS_ENTRY strings from its `withheld`,
 * deduped and sorted. Any other value there is dropped, so a module can never pass a name through the stamp.
 */
function moduleRows(raw: Record<string, unknown>): { body: Record<string, unknown>; rows: string[] } {
  const { observer, ...body } = raw;
  const listed = isObject(observer) && Array.isArray(observer.withheld) ? observer.withheld : [];
  const rows = [...new Set(listed.filter((e): e is string => typeof e === "string" && ROWS_ENTRY.test(e)))].sort();
  return { body, rows };
}

/**
 * The answer that leaves the daemon for one parsed JSON body under its route's policy. A null policy (a route missing
 * from the table) withholds the whole answer, so a new route fails closed (ISC-1433). `route` is the /api route the
 * body answered; anything else is withheld whole.
 */
export function project(route: string, raw: unknown, policy: ObserverPolicy | null): unknown {
  if (apiRoute(route) === null) return withheldAll();
  if (policy === null || policy.kind === "withhold") return withheldAll();
  if (!isObject(raw)) return policy.kind === "open" ? raw : withheldAll();
  const { body, rows } = moduleRows(raw);
  const stamp = (withheld: string[]) => ({ observer: { projected: true, withheld: [...withheld, ...rows.filter((r) => !withheld.includes(r))] } });
  if (policy.kind === "open") return { ...body, ...stamp([]) };
  if (policy.kind === "parts") {
    const removed = new Set(Object.values(policy.parts).flat());
    const served = new Set(policy.serve);
    const kept: Record<string, unknown> = {};
    let dropped = false;
    for (const [k, v] of Object.entries(body)) {
      if (removed.has(k)) continue;
      if (served.has(k)) { kept[k] = v; continue; }
      dropped = true;
    }
    const parts = Object.keys(policy.parts).sort().map((p) => `part:${p}`);
    if (dropped) parts.push("field:*");
    return { ...kept, ...stamp(parts) };
  }
  if (policy.kind === "fields") {
    const { kept, dropped } = projectFields(body, policy.serve);
    return { ...kept, ...stamp(dropped.map((p) => `field:${p}`)) };
  }
  return withheldAll(); // a policy kind this projector does not know serves nothing
}

// ── The request ──

/** True when a Host header names the observer address, on any port. */
export function isObserverHost(host: string | null | undefined): boolean {
  if (!host) return false;
  const m = host.trim().toLowerCase().match(/^([^:[\]]+?)\.?(?::\d+)?$/);
  return !!m && m[1] === OBSERVER_HOST;
}

/** True when observer mode covers this request: the switch is on, or it came to the observer address. */
export function observerActive(req: Request, switchOn: () => boolean): boolean {
  return isObserverHost(req.headers.get("host")) || switchOn();
}

/** The switch, read at most once per `ttlMs`, so a page load's thirty requests read the state file once. */
export function cachedSwitch(read: () => boolean, ttlMs = 250, now: () => number = Date.now): () => boolean {
  let at = -Infinity;
  let value = true;
  return () => {
    const t = now();
    if (t - at >= ttlMs) {
      try { value = read(); } catch { value = true; } // a failed read fails closed
      at = t;
    }
    return value;
  };
}

/** The /api route a pathname names, slashes collapsed and any trailing slash dropped; null when it is not under /api. */
export function apiRoute(pathname: string): string | null {
  const p = pathname.replace(/\/{2,}/g, "/");
  if (p !== "/api" && !p.startsWith("/api/")) return null;
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/** A browser sends Origin or Sec-Fetch-Site on every write; hooks, CLIs, the menu bar and the voice lines send neither. */
export function isBrowserRequest(req: Request): boolean {
  return req.headers.has("origin") || req.headers.has("sec-fetch-site");
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The write gate (ISC-1437): while observer is active, a write from a browser, or any write to the observer address,
 * answers 423 before it reaches a handler, unless it is on WRITE_ALLOWLIST. A click on an example row so never changes
 * real state. Header-less local clients (Claude Code hooks, /notify, the Siri and phone turns, CLIs) are not clicks on a
 * captured page and keep working through a stream.
 */
export function observerWriteRefusal(req: Request, pathname: string, active: boolean): Response | null {
  if (!active) return null;
  const method = req.method.toUpperCase();
  if (READ_METHODS.has(method)) return null;
  const route = apiRoute(pathname) ?? pathname.replace(/\/{2,}/g, "/");
  if (WRITE_ALLOWLIST.has(`${method} ${route}`)) return null;
  if (!isBrowserRequest(req) && !isObserverHost(req.headers.get("host"))) return null;
  return Response.json({ error: "Observer mode is on" }, { status: 423, headers: { [OBSERVER_HEADER]: "projected", "Cache-Control": "no-store" } });
}

/**
 * The mark a module reads to learn that observer mode covers the request it is handling (ISC-1466: wiki and workflows
 * answer only public items under observer). Set only by prepareObservedRequest, on the very Request object pulse.ts
 * hands every module; any value a client sent is removed first.
 */
export const OBSERVED_REQUEST_HEADER = "x-pulse-observed";

/** True when observer mode covers this request. Read it inside a module handler; never trust a header of your own. */
export function isObservedRequest(req: Request): boolean {
  return req.headers.get(OBSERVED_REQUEST_HEADER) === "1";
}

/**
 * Marks an observed /api request for the modules (OBSERVED_REQUEST_HEADER) and drops its conditional headers, so a
 * saved copy answers a body, never a 304. Runs on every request, so a forged mark is always removed.
 */
export function prepareObservedRequest(req: Request, active: boolean): void {
  req.headers.delete(OBSERVED_REQUEST_HEADER); // a client can never set the mark, either way
  if (!active || apiRoute(new URL(req.url).pathname) === null) return;
  req.headers.set(OBSERVED_REQUEST_HEADER, "1");
  req.headers.delete("if-none-match");
  req.headers.delete("if-modified-since");
}

// ── The response ──

const isJsonType = (ct: string): boolean => /^application\/(?:[\w.+-]*\+)?json\b/.test(ct.trim().toLowerCase());
const OBSERVED = { [OBSERVER_HEADER]: "projected", "Cache-Control": "no-store" };

function refused(): Response {
  return Response.json({ error: "Withheld while observer mode is on", ...withheldAll() }, { status: 423, headers: OBSERVED });
}

/** A copy of a response with its headers changed; the body is passed through untouched unless one is given. */
function rebuilt(resp: Response, edit: (h: Headers) => void, body: BodyInit | null = resp.body): Response {
  const headers = new Headers(resp.headers);
  edit(headers);
  return new Response(body, { status: resp.status, statusText: resp.statusText, headers });
}

const stamp = (h: Headers) => { h.set(OBSERVER_HEADER, "projected"); };
/** A projected answer is never cached and never validated against the real body's validators. */
const uncached = (h: Headers) => {
  h.delete("etag"); h.delete("last-modified"); h.delete("content-length"); h.delete("content-encoding");
  h.set("Cache-Control", "no-store");
};

async function readWithin(resp: Response, ms: number): Promise<Uint8Array<ArrayBuffer>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("body read timed out")), ms); });
  try {
    return new Uint8Array(await Promise.race([resp.arrayBuffer(), timeout]));
  } catch (err) {
    try { await resp.body?.cancel(); } catch { /* already closed */ }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The body's bytes with its Content-Encoding undone; an encoding this does not know throws, and the answer is refused. */
function decoded(bytes: Uint8Array<ArrayBuffer>, encoding: string | null): Uint8Array {
  const e = (encoding ?? "").trim().toLowerCase();
  if (e === "" || e === "identity") return bytes;
  if (e === "gzip" || e === "x-gzip") return Bun.gunzipSync(bytes);
  if (e === "deflate") return new Uint8Array(inflateSync(bytes));
  if (e === "br") return new Uint8Array(brotliDecompressSync(bytes));
  throw new Error(`unknown content-encoding: ${e}`);
}

const OBSERVER_COOKIE = "pulse-obf=1; Path=/; SameSite=Strict";

/** Everything served at the observer address tells the page it is in observer mode (ISC-1440). */
function withObserverCookie(resp: Response): Response {
  return rebuilt(resp, (h) => {
    const others = h.getSetCookie().filter((c) => !/^\s*pulse-obf=/i.test(c));
    h.delete("set-cookie");
    for (const c of others) h.append("set-cookie", c);
    h.append("set-cookie", OBSERVER_COOKIE);
  });
}

const HIDDEN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Pulse</title></head>` +
  `<body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#0a0a0a;color:#a3a3a3;font:16px system-ui">` +
  `<p>Hidden while observer mode is on</p></body></html>`;

/**
 * The page a personal page (/p, /p/<slug>, a personal page's own /<slug>) or Talk (/talk, /talk/...) answers while
 * observer is active (ISC-1468): a fixed page with no USER content, 423. Reads only: a write is the write gate's to
 * judge, so a header-less local client (a session posting to Talk) keeps working. Null when the page may be served.
 */
export function observerHiddenPage(req: Request, active: boolean): Response | null {
  if (!active) return null;
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return null;
  return new Response(method === "HEAD" ? null : HIDDEN_PAGE, {
    status: 423,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", [OBSERVER_HEADER]: "projected" },
  });
}

export interface ObserveOptions { readTimeoutMs?: number }

export interface ObserverDeps {
  switchOn: () => boolean;
  policyFor: (route: string) => ObserverPolicy | null;
  /** Requests no screen ever draws (the voice-line tunnel), which observer mode leaves alone. */
  exempt?: (req: Request) => boolean;
  readTimeoutMs?: number;
}

/**
 * The whole daemon handler wrapped for observer mode: conditional headers dropped on the way in, the answer projected
 * on the way out. pulse.ts serves through this; the write gate runs inside the handler, after the caller gates.
 */
export function observed(
  handler: (req: Request) => Promise<Response | undefined>,
  deps: ObserverDeps,
): (req: Request) => Promise<Response | undefined> {
  return async (req) => {
    const active = !deps.exempt?.(req) && observerActive(req, deps.switchOn);
    prepareObservedRequest(req, active);
    return observeResponse(req, await handler(req), active, deps.policyFor, { readTimeoutMs: deps.readTimeoutMs });
  };
}

/**
 * The outbound wrap: what actually leaves the daemon for one request while observer is active. A request that is not
 * observed, or an upgraded socket (no response), passes untouched.
 */
export async function observeResponse(
  req: Request,
  resp: Response | undefined,
  active: boolean,
  policyFor: (route: string) => ObserverPolicy | null,
  opts: ObserveOptions = {},
): Promise<Response | undefined> {
  if (!active || !resp) return resp;
  const route = apiRoute(new URL(req.url).pathname);
  if (route === null) return isObserverHost(req.headers.get("host")) ? withObserverCookie(resp) : resp;

  const method = req.method.toUpperCase();
  // Writes that passed the gate (the allowlist, header-less local clients) and preflights carry no read of real data.
  if (method !== "GET" && method !== "HEAD") return rebuilt(resp, stamp);
  if (route === LIVE_ROUTE) return rebuilt(resp, stamp);
  const policy = policyFor(route);
  if (policy?.kind === "open") return rebuilt(resp, stamp);

  // A 304 would point the browser at a body it cached unprojected. The conditional headers were dropped on the way in,
  // so one here came from a handler that ignores that, and the answer is withheld whole.
  if (resp.status === 304) return Response.json(withheldAll(), { headers: OBSERVED });
  if (resp.body === null || method === "HEAD") {
    try { await resp.body?.cancel(); } catch { /* nothing to cancel */ }
    return rebuilt(resp, (h) => { stamp(h); uncached(h); }, null);
  }
  if (!isJsonType(resp.headers.get("content-type") ?? "")) {
    try { await resp.body.cancel(); } catch { /* already closed */ }
    return refused();
  }
  let parsed: unknown;
  try {
    const bytes = decoded(await readWithin(resp, opts.readTimeoutMs ?? READ_TIMEOUT_MS), resp.headers.get("content-encoding"));
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return refused();
  }
  const body = JSON.stringify(project(route, parsed, policy));
  return rebuilt(resp, (h) => { stamp(h); uncached(h); h.set("Content-Type", "application/json; charset=utf-8"); }, body);
}
