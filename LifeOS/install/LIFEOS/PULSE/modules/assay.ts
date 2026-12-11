/**
 * Assay Pulse module (Pulse ISA F74): the read behind /assay.
 *
 * Assay owns the evals; Pulse owns the page. This module holds no data of its own and reads no Assay store file: it
 * serves Assay's own overview read (LIFEOS/ASSAY/Overview.ts, the function behind `Assay.ts overview --json`, Assay ISA
 * ISC-1128), built in a Bun Worker so its ~1 s of file reads never stalls Pulse's main thread:
 *   GET /api/assay → the overview, plus servedAt; configured:false with a reason while no Assay store exists here
 *
 * It starts nothing and writes nothing. The page starts and stops eval and climb runs through /api/workflows/run and
 * /api/workflows/stop (ISC-1475), links to /hillclimb for climbs (ISC-1476), and shows unearned flags read-only until
 * the label grant path (Assay ISA ISC-472) exists: labels.jsonl is never written from here (ISC-1477).
 */
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";
import { workerBuilder } from "../lib/worker-builder";
import type { Misses, Overview } from "../../ASSAY/Overview.ts";

const noStore = { "Cache-Control": "no-store" };
/** A read is served for this long before the next request starts a fresh one; the request never waits on it. */
export const FRESH_MS = 60_000;
const BUILD_TIMEOUT_MS = 60_000;
/** The misses read (Errata's false passes and the checks they became) takes ~20 s, so it runs on its own slower clock. */
export const MISSES_FRESH_MS = 15 * 60_000;
const MISSES_TIMEOUT_MS = 180_000;
/** Store sections; `runs` is Assay's list of its own workflows, not a store, and `callers` is the registry every install is seeded with from its setup template, so it never shows that this install built anything. */
export const STORE_SECTIONS = ["suites", "receipts", "intentSuites", "bunker"] as const;
export const NEVER_SET_UP_REASON = "Assay has no store on this install yet: no suite has run, and no receipt, intent suite or Bunker snapshot exists.";

/** The one projection the worker and the in-thread fallback both run. */
export async function projectOverview(): Promise<string> {
  const { overview } = await import("../../ASSAY/Overview.ts");
  return JSON.stringify(overview());
}

/** Never set up (Pulse ISA F67): every store section reads not set up. One that exists and holds nothing is set up. */
export function withSetUpState(o: Overview): Overview & { configured?: false; reason?: string } {
  return STORE_SECTIONS.every((k) => o[k].state === "not-set-up") ? { ...o, configured: false, reason: NEVER_SET_UP_REASON } : o;
}

const builder = workerBuilder<null>({
  label: "assay",
  subject: "Assay overview",
  workerUrl: new URL("./assay.worker.ts", import.meta.url).href,
  timeoutMs: BUILD_TIMEOUT_MS,
  inThread: () => projectOverview(),
});

const missesBuilder = workerBuilder<null>({
  label: "assay",
  subject: "Assay misses",
  workerUrl: new URL("./assay-misses.worker.ts", import.meta.url).href,
  timeoutMs: MISSES_TIMEOUT_MS,
  inThread: async () => JSON.stringify(await (await import("../../ASSAY/Overview.ts")).readMisses()),
});

let misses: { at: number; body: Misses | null; error: string | null } = { at: 0, body: null, error: null };
let missesBusy: Promise<void> | null = null;
function refreshMisses(): Promise<void> {
  if (missesBusy) return missesBusy;
  missesBusy = missesBuilder.build(null)
    .then((text) => { misses = { at: Date.now(), body: JSON.parse(text) as Misses, error: null }; })
    .catch((e) => { misses = { ...misses, at: Date.now(), error: String((e as Error)?.message ?? e).slice(0, 200) }; })
    .finally(() => { missesBusy = null; });
  return missesBusy;
}

let cache: { at: number; body: Overview | null; error: string | null } = { at: 0, body: null, error: null };
let busy: Promise<void> | null = null;
function refresh(): Promise<void> {
  if (busy) return busy;
  busy = builder.build(null)
    .then((text) => { cache = { at: Date.now(), body: JSON.parse(text) as Overview, error: null }; })
    .catch((e) => { cache = { ...cache, at: Date.now(), error: String((e as Error)?.message ?? e).slice(0, 200) }; })
    .finally(() => { busy = null; });
  return busy;
}

export async function read(): Promise<Response> {
  if (cache.at === 0) await refresh(); // the first read after a start waits once; every later one serves the last copy
  else if (Date.now() - cache.at > FRESH_MS) void refresh();
  // The misses never hold up the overview: the first request starts them and the page shows them as reading until they land.
  if (misses.at === 0 || Date.now() - misses.at > MISSES_FRESH_MS) void refreshMisses();
  if (!cache.body) return Response.json({ error: cache.error ?? "The Assay overview has not been read yet." }, { status: 503, headers: noStore });
  const errors = { ...(cache.error ? { read: cache.error } : {}), ...(misses.error ? { misses: misses.error } : {}) };
  return Response.json({
    ...withSetUpState(cache.body),
    ...(misses.body ? { misses: misses.body, missesAt: new Date(misses.at).toISOString() } : {}),
    servedAt: new Date(cache.at).toISOString(),
    ...(Object.keys(errors).length ? { errors } : {}),
  }, { headers: noStore });
}

export function start() { void refresh(); void refreshMisses(); }

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (pathname !== "/api/assay" && pathname !== "/api/assay/") return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  return read();
}

export function health(): { running: boolean; readAt: string | null; error: string | null } {
  return { running: true, readAt: cache.at ? new Date(cache.at).toISOString() : null, error: cache.error };
}
