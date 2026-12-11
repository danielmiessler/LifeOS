"use client";

/**
 * The one way the dashboard talks to the Pulse daemon (Pulse ISA F6).
 *
 * Every read goes through `useApi(path)`, a TanStack Query hook keyed by the path, so two cards reading the same
 * endpoint share one request and one cache entry, a revisited tab paints from cache at once, and polling
 * (`refetchInterval`) pauses while the browser tab is hidden. Every write goes through `useApiMutation`.
 * This file holds the dashboard's only raw `fetch` call; ISC-26 fails on any other.
 *
 * It is also where a sample meets an answer (Pulse ISA F67): a JSON GET whose source was never set up gets that source's
 * shipped sample, marked `sample`, laid over it here and nowhere else, so the daemon and every server reader never see one.
 *
 * And it is where observer mode meets an answer (Pulse ISA F73). While observer mode is on the daemon projects every answer
 * and says so in the `X-Pulse-Observer: projected` header; here each withheld answer, part or field is filled from the
 * route's shipped sample and tagged `observer` (ISC-1444, ISC-1445). The header is also the confirmation: a tab that
 * expects observer mode refuses any answer without it (ISC-1452), and a tab that does not expect it learns from a projected
 * answer that the switch flipped.
 */

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions,
  type UseQueryOptions,
} from "@tanstack/react-query";
import { loadSampleBody, observerFor, observerNeed, observerOf, routeOf, sampleFor, sampleNeed, type SampleBody } from "../../../samples/overlay";
import { OBSERVER_CLASS, OBSERVER_HEADER, OBSERVER_PROJECTED } from "./observer";

export class ApiError extends Error {
  constructor(public status: number, public path: string, public body: string) {
    super(`API ${status} on ${path}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }
}

/** A withheld answer with no example data to stand in for it (Pulse ISA F73, ISC-1448): the page draws a placeholder. */
export class ObserverWithheldError extends ApiError {
  constructor(path: string) {
    super(423, path, "Withheld while observer mode is on; no example data stands in for it");
    this.name = "ObserverWithheldError";
  }
}

/** An answer that came without the projection header while this tab expects observer mode (ISC-1452): never painted. */
export class ObserverUnconfirmedError extends ApiError {
  constructor(path: string) {
    super(423, path, "Observer mode is on and Pulse did not confirm this answer was projected");
    this.name = "ObserverUnconfirmedError";
  }
}

/** True for a read observer mode withheld with nothing to stand in for it. */
export function isObserverWithheld(err: unknown): err is ObserverWithheldError {
  return err instanceof ObserverWithheldError;
}

/** The shared obfuscation switch (LIFEOS/TOOLS/Obfuscate.ts). Always read, confirmed or not: it is how a tab learns the switch. */
export const OBFUSCATE_PATH = "/api/obfuscate";

/** What this tab believes about observer mode: `expected` is the switch it loaded or flipped to, `confirmed` whether the last answer carried the projection header. */
export interface ObserverWire {
  expected: boolean;
  confirmed: boolean;
}

/** The pre-paint script (lib/observer.ts) has already marked <html> when the page loaded with observer on. */
function loadedWithObserver(): boolean {
  try {
    return typeof document !== "undefined" && document.documentElement.classList.contains(OBSERVER_CLASS.active);
  } catch {
    return false;
  }
}

let wire: ObserverWire = { expected: loadedWithObserver(), confirmed: false };
const wireListeners = new Set<() => void>();
const switchListeners = new Set<(on: boolean) => void>();

const setWire = (next: ObserverWire) => {
  if (next.expected === wire.expected && next.confirmed === wire.confirmed) return;
  wire = next;
  for (const fn of wireListeners) fn();
};

/** The tab's observer state, a stable object between changes (for useSyncExternalStore). */
export function observerWire(): ObserverWire {
  return wire;
}

/** Called whenever `observerWire()` changes. */
export function subscribeObserverWire(fn: () => void): () => void {
  wireListeners.add(fn);
  return () => void wireListeners.delete(fn);
}

/** The switch this tab now runs under; answers are checked against it from the next one on. */
export function setObserverExpected(on: boolean): void {
  setWire({ ...wire, expected: on });
}

/** Hear every report of the switch's state: the live stream's observer event, or a projected answer on a tab that expected none. */
export function onObserverSwitch(fn: (on: boolean) => void): () => void {
  switchListeners.add(fn);
  return () => void switchListeners.delete(fn);
}

/** Report the switch's state to whoever follows it (ObserverModeContext). */
export function reportObserverSwitch(on: boolean): void {
  for (const fn of [...switchListeners]) fn(on);
}

/** Record whether an answer carried the projection header; a projected answer on a tab that expected none is a flip. */
function noteProjection(projected: boolean): void {
  setWire({ ...wire, confirmed: projected });
  if (projected && !wire.expected) reportObserverSwitch(true);
}

/** Reset the observer state to a page load's, for tests. */
export function resetObserverWire(expected = false): void {
  wire = { expected, confirmed: false };
}

type Parse = "json" | "text";

/** Fetch a Pulse path and parse it. Throws ApiError on a non-2xx status. */
export async function apiFetch<T = unknown>(path: string, init?: RequestInit & { parse?: Parse }): Promise<T> {
  const { parse = "json", ...rest } = init ?? {};
  const headers = new Headers(rest.headers);
  if (rest.body !== undefined && typeof rest.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { cache: "no-store", ...rest, headers });
  // Only the daemon's /api answers are projected; a static file never carries the header and says nothing about it.
  const daemon = /^\/api\//.test(path);
  const projected = res.headers?.get(OBSERVER_HEADER) === OBSERVER_PROJECTED;
  if (daemon) noteProjection(projected);
  if (!res.ok) throw new ApiError(res.status, path, await res.text().catch(() => ""));
  if (daemon && wire.expected && !projected && routeOf(path) !== OBFUSCATE_PATH) {
    await res.body?.cancel().catch(() => {});
    throw new ObserverUnconfirmedError(path);
  }
  if (parse === "text") return (await res.text()) as T;
  if (res.status === 204) return undefined as T;
  const body: unknown = await res.json();
  if ((rest.method ?? "GET").toUpperCase() !== "GET") return body as T;
  return (await withSample(path, await withObserver(path, body))) as T;
}

/**
 * True when observer mode withheld the value at `path` (a dotted field path: "denyList", "content", "subsystems.cron.status",
 * "runs[].title") and no sample stood in for it, so the page says the value is hidden instead of drawing an empty state,
 * a zero or "unknown" from it (Pulse ISA F73, ISC-1448). Read from the answer's own envelope: an unfilled `field:` entry
 * covering the path (a wildcard step "*" covers any key, which is how the daemon names keys its policy does not list) or
 * an unfilled part, with the value absent (a "[]" step reads the list's first item; an empty list holds nothing to read).
 */
export function observerHidden(d: unknown, path: string): boolean {
  if (!d || typeof d !== "object") return false;
  const env = (d as { observer?: { projected?: unknown; unfilled?: unknown } }).observer;
  if (!env || env.projected !== true) return false;
  if (env.unfilled === "all") return true;
  if (!Array.isArray(env.unfilled)) return false;
  const steps = path.split(".");
  const head = steps[0]!.replace(/\[\]$/, "");
  let at: unknown = d;
  for (const s of steps) {
    const key = s.replace(/\[\]$/, "");
    at = at && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined;
    if (s.endsWith("[]")) at = Array.isArray(at) ? at[0] : undefined;
    if (at === undefined) break;
  }
  if (at !== undefined) return false;
  return env.unfilled.some((e) => {
    if (typeof e !== "string") return false;
    if (e === "part:" + head) return true;
    if (!e.startsWith("field:")) return false;
    const pat = e.slice(6).split(".");
    return pat.length <= steps.length && pat.every((p, i) => p === steps[i] || p === "*" || (p === "*[]" && steps[i]!.endsWith("[]")));
  });
}

/**
 * A projected answer with what the daemon withheld filled from the route's shipped sample (Pulse ISA F73, ISC-1444),
 * else the answer as it was. A body that fails to load leaves each withheld piece absent, never real. A whole answer with
 * nothing to stand in for it throws ObserverWithheldError, so the page draws its placeholder instead of an empty answer.
 */
export async function withObserver(path: string, body: unknown, load: (source: string) => Promise<SampleBody> = loadSampleBody, at: () => Date = sampleAnchor): Promise<unknown> {
  if (!observerOf(body)) return body;
  const need = observerNeed(path, body);
  let bodies: SampleBody | null = null;
  if (need) {
    try {
      bodies = await load(need);
    } catch (err) {
      console.warn(`[observer] the ${need} sample did not load; withheld values stay out`, err);
    }
  }
  let out: unknown;
  try {
    out = observerFor(path, body, bodies, at());
  } catch (err) {
    console.warn(`[observer] the ${need} sample did not build; withheld values stay out`, err);
    out = observerFor(path, body, null, at());
  }
  if (observerOf(out)?.unfilled === "all") throw new ObserverWithheldError(path);
  return out;
}

let anchor: Date | null = null;

/** The local calendar day a time falls on, as the reader's browser counts days. */
const dayKey = (d: Date): string => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/**
 * The one time every sample on this page is drawn against. It is fixed at the first sample a page load needs and moves
 * at most once a day: the first sample needed on a later local day re-anchors it to that moment, so a tab left open
 * overnight shows today's sample day, not yesterday's. Within a day a sampled route polled again answers the same rows,
 * so nothing that holds rows across polls (the Activity tab) can pile up copies of a sample, and a sample's "now" never
 * drifts between two reads of one page. `now` is the clock, passed in only by tests.
 */
export function sampleAnchor(now: Date = new Date()): Date {
  if (!anchor || dayKey(anchor) !== dayKey(now)) anchor = new Date(now.getTime());
  return anchor;
}

/**
 * The answer with its sample laid over it when its source was never set up (Pulse ISA F67), else the answer as it was.
 * The sample's body is its own chunk, fetched only when this answer needs it. A body that fails to load (an offline
 * chunk, a build that left it out) or to build falls back to the plain answer, which says "not set up" on its own: a
 * sample is never worth an error.
 */
export async function withSample(path: string, body: unknown, load: (source: string) => Promise<SampleBody> = loadSampleBody, at: () => Date = sampleAnchor): Promise<unknown> {
  const need = sampleNeed(path, body);
  if (!need) return body;
  try {
    return sampleFor(path, body, await load(need), at());
  } catch (err) {
    console.warn(`[samples] the ${need} sample did not load; showing the plain answer`, err);
    return body;
  }
}

/** POST/PUT/DELETE a JSON body (or none) to a Pulse path. */
export function apiSend<T = unknown>(path: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown, init?: RequestInit): Promise<T> {
  return apiFetch<T>(path, { ...init, method, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** The query key for a path. Keyed by path alone, so the same endpoint is the same cache entry everywhere. */
export const apiKey = (path: string) => ["api", path] as const;

/** A read that gets no answer in this long is aborted with a TimeoutError, so a hung daemon reads as an error. */
export const READ_TIMEOUT_MS = 30_000;

/** Query options for a path, shared by the hook and by imperative fetchQuery/prefetchQuery calls. */
export function apiQuery<T>(path: string, parse: Parse = "json", timeoutMs = READ_TIMEOUT_MS) {
  return {
    queryKey: parse === "json" ? apiKey(path) : (["api", path, parse] as const),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiFetch<T>(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), parse }),
  };
}

type ApiQueryOpts<T, S> = Omit<UseQueryOptions<T, Error, S>, "queryKey" | "queryFn"> & { parse?: Parse };

/**
 * Read a Pulse path. Pass `null` to wait (the query stays disabled until a path exists).
 * Polling: `{ refetchInterval: 60_000 }` replaces a hand-rolled setInterval and pauses on a hidden tab.
 */
export function useApi<T = unknown, S = T>(path: string | null | undefined, opts: ApiQueryOpts<T, S> = {}) {
  const { parse = "json", enabled, ...rest } = opts;
  const base = apiQuery<T>(path ?? "", parse);
  return useQuery<T, Error, S>({
    ...rest,
    queryKey: base.queryKey,
    queryFn: base.queryFn,
    enabled: !!path && enabled !== false,
  });
}

/** Mark every cached read whose path starts with one of these prefixes stale, so mounted readers refetch. */
export function invalidateApi(client: QueryClient, ...prefixes: string[]) {
  return client.invalidateQueries({
    predicate: (q) => q.queryKey[0] === "api" && typeof q.queryKey[1] === "string" && prefixes.some((p) => (q.queryKey[1] as string).startsWith(p)),
  });
}

/**
 * A write. `mutationFn` does the request (usually `apiSend`); `invalidates` lists path prefixes to refetch on success.
 */
export function useApiMutation<TData = unknown, TVars = void>(
  mutationFn: (vars: TVars) => Promise<TData>,
  opts: Omit<UseMutationOptions<TData, Error, TVars>, "mutationFn"> & { invalidates?: string[] } = {},
) {
  const client = useQueryClient();
  const { invalidates, onSuccess, ...rest } = opts;
  return useMutation<TData, Error, TVars>({
    ...rest,
    mutationFn,
    onSuccess: async (data, vars, ctx, mctx) => {
      if (invalidates?.length) await invalidateApi(client, ...invalidates);
      await onSuccess?.(data, vars, ctx, mctx);
    },
  });
}
