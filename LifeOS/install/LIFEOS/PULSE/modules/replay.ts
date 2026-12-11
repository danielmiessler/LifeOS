/**
 * Replay — Pulse module for /replay (Pulse ISA F60). Replay owns every read (Replay ISA F24: lib/moment.ts and
 * lib/health.ts); this module only serves them:
 *
 *   GET /api/replay                       can the record be trusted now: the checks, the writers' footprint for 30
 *                                         days, the rebuild scoreboard and the recent proofs
 *   GET /api/replay/moment?from&to        what was going on in one window (at most 120 minutes), as envelopes
 *   GET /api/replay/moment?at&minutes     the same, the window centred on `at`
 *
 * Both reads walk files (the first build indexes the record, up to about 15 s), so each answers from a saved copy
 * built in replay.worker.ts and never runs on Pulse's main thread. Nothing here writes to the record or starts a
 * drill, rewind or replay. While obfuscation is on, the moment drops the title, session and subject of every
 * personal row and the session of every row in the worker, so the bytes that leave hold none of them.
 */
import { SavedCopies } from "../lib/saved-copy"
import { workerBuilder, type WorkerBuilder } from "../lib/worker-builder"
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller"
import { obfuscation } from "../../TOOLS/Obfuscate"
import { invariant } from "../../TOOLS/Invariant"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { refreshIndex, moment, footprint, catalog, MAX_WINDOW_MIN, type Moment } from "../../REPLAY/lib/moment"
import { health } from "../../REPLAY/lib/health"
import { replayDir } from "../../REPLAY/lib/record"
import { STREAMS } from "../../REPLAY/streams"

const MIN = 60_000
const D = 86_400_000
const OVERVIEW_FRESH_MS = 60_000
const MOMENT_FRESH_MS = 30_000
const IDLE_MS = 300_000
const BUILD_TIMEOUT_MS = 180_000
/** Older days indexed per overview build, newest first, so the first build is quick and the backfill follows. */
const BACKFILL_DAYS_PER_BUILD = 10

export type ReplayReq = { kind: "overview" } | { kind: "moment"; from: number; to: number; obfuscate: boolean }

export function start(): void {}
export function stop(): void {}
export function health_(): { status: string } { return { status: "healthy" } }
export { health_ as health }

const utc = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** What the page says while no writer has ever added a row (Pulse ISA F67). */
export const RECORD_UNSET = "Nothing has been recorded yet. The record starts by itself once LifeOS runs its first session on this machine."

/**
 * True once any writer has opened a segment in the record: a dated folder under a class folder holding a .jsonl file.
 * The record is append-only, so a record that has ever had a segment was set up, even on a day it holds no new row; an
 * absent record, or one with no segment at all, was never written. Stops at the first segment it finds.
 */
export function recordStarted(dir: string = replayDir()): boolean {
  if (!existsSync(dir)) return false
  const sub = (p: string): string[] => { try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return [] } }
  const hasSegment = (p: string): boolean => { try { return readdirSync(p).some((n) => n.endsWith(".jsonl")) } catch { return false } }
  for (const cls of sub(dir)) {
    for (const child of sub(join(dir, cls))) {
      if (hasSegment(join(dir, cls, child))) return true
      // The customer class nests one more level: customer/<app>/<date>/.
      if (sub(join(dir, cls, child)).some((date) => hasSegment(join(dir, cls, child, date)))) return true
    }
  }
  return false
}

/** The never-set-up fields, added beside a body (never in place of it) while the record has no segment. */
const unsetFields = (dir: string): { configured?: false; reason?: string } => (recordStarted(dir) ? {} : { configured: false, reason: RECORD_UNSET })

/** The overview: index the last three days, backfill a few older ones, then read the checks and the footprint. */
/** `dir` is the record the never-set-up check reads; the reads themselves always use the install's record and its index. */
export function projectOverview(now = Date.now(), dir: string = replayDir()): string {
  refreshIndex({ dates: [0, 1, 2].map((k) => utc(now - k * D)) })
  const cat = catalog()
  const indexedDays = new Set(Object.values(cat).map((e) => e.date))
  const missing: string[] = []
  for (let k = 3; k < 400 && missing.length < BACKFILL_DAYS_PER_BUILD; k++) {
    const d = utc(now - k * D)
    if (!indexedDays.has(d)) missing.push(d)
  }
  if (missing.length) refreshIndex({ dates: missing })
  const days = new Set(Object.values(catalog()).map((e) => e.date))
  const sorted = [...days].sort()
  return JSON.stringify({
    available: true,
    generated_at: new Date(now).toISOString(),
    health: health({ now }),
    footprint: footprint(30, { now }),
    index: { days: sorted.length, earliest: sorted[0] ?? null, latest: sorted[sorted.length - 1] ?? null },
    streams: Object.keys(STREAMS).length,
    ...unsetFields(dir),
  })
}

/** One window, with personal titles, sessions and subjects dropped while obfuscation is on. */
export function projectMoment(req: { from: number; to: number; obfuscate: boolean }, dir: string = replayDir()): string {
  const m: Moment = moment(req.from, req.to)
  if (req.obfuscate) {
    // Session ids ride on system rows too (turn, turn-end), so they go from every row; titles and subjects from personal ones.
    for (const r of m.rows) { delete r.session; if (r.class === "personal") { delete r.title; delete r.subject } }
  }
  return JSON.stringify({ available: true, obfuscated: req.obfuscate, ...m, ...unsetFields(dir) })
}

export function project(req: ReplayReq): string {
  return req.kind === "overview" ? projectOverview() : projectMoment(req)
}

export const liveReplay: WorkerBuilder<ReplayReq> = workerBuilder<ReplayReq>({
  label: "replay",
  subject: "replay read",
  workerUrl: new URL("./replay.worker.ts", import.meta.url).href,
  timeoutMs: BUILD_TIMEOUT_MS,
  // No in-thread fallback: the first read walks the record, so a worker that cannot start fails the build.
  inThread: () => { throw new Error("the replay worker cannot be used") },
})

export const replayCopies = new SavedCopies({
  freshMs: OVERVIEW_FRESH_MS,
  idleMs: IDLE_MS,
  maxKeys: 1,
  onError: (key, e) => console.error(`[replay] rebuilding ${key} failed, serving the last good copy: ${e instanceof Error ? e.message : String(e)}`),
})
export const momentCopies = new SavedCopies({
  freshMs: MOMENT_FRESH_MS,
  idleMs: IDLE_MS,
  maxKeys: 24,
  onError: (key, e) => console.error(`[replay] rebuilding moment ${key} failed, serving the last good copy: ${e instanceof Error ? e.message : String(e)}`),
})

export interface ReplayDeps {
  overviewCopies?: SavedCopies
  momentCopies?: SavedCopies
  build?: (req: ReplayReq) => Promise<string> | string
  obfuscated?: () => boolean
  now?: () => number
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } })

/** The window a moment request asks for, in whole minutes, or the reason it cannot be served. */
export function parseWindow(u: URL, now: number): { from: number; to: number } | { error: string } {
  const num = (v: string | null) => (v === null || v === "" ? NaN : /^\d+$/.test(v) ? Number(v) : Date.parse(v))
  let from: number, to: number
  if (u.searchParams.has("from") || u.searchParams.has("to")) {
    from = num(u.searchParams.get("from")); to = num(u.searchParams.get("to"))
  } else {
    const minutes = Number(u.searchParams.get("minutes") ?? 20)
    if (!Number.isInteger(minutes) || minutes < 1) return { error: "minutes must be a whole number of minutes" }
    const atRaw = u.searchParams.get("at")
    if (!atRaw || atRaw === "now") { to = now; from = now - minutes * MIN }
    else { const at = num(atRaw); from = at - (minutes * MIN) / 2; to = at + (minutes * MIN) / 2 }
  }
  if (!Number.isFinite(from) || !Number.isFinite(to)) return { error: "from and to must be times" }
  from = Math.floor(from / MIN) * MIN
  to = Math.ceil(to / MIN) * MIN
  if (to <= from) return { error: "the window must end after it starts" }
  if (to - from > MAX_WINDOW_MIN * MIN) return { error: `a window is at most ${MAX_WINDOW_MIN} minutes` }
  return { from, to }
}

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null, deps: ReplayDeps = {}): Promise<Response | null> {
  if (pathname !== "/api/replay" && pathname !== "/api/replay/moment") return null
  const refusal = moduleCallerRefusal(req, peerAddress)
  if (refusal) return callerRefusedResponse(refusal)
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 })
  const build = deps.build ?? ((r: ReplayReq) => liveReplay.build(r))
  try {
    if (pathname === "/api/replay") {
      return await (deps.overviewCopies ?? replayCopies).serve("overview", () => build({ kind: "overview" }), req)
    }
    const now = (deps.now ?? Date.now)()
    const w = parseWindow(new URL(req.url), now)
    if ("error" in w) return json({ error: w.error }, 400)
    const obfuscate = (deps.obfuscated ?? (() => obfuscation().on))()
    invariant(w.to - w.from <= MAX_WINDOW_MIN * MIN, "a served window is bounded")
    const key = `${w.from}-${w.to}-${obfuscate ? 1 : 0}`
    return await (deps.momentCopies ?? momentCopies).serve(key, () => build({ kind: "moment", from: w.from, to: w.to, obfuscate }), req)
  } catch (e) {
    console.error(`[replay] the read failed: ${e instanceof Error ? e.message : String(e)}`.replace(/\/[^\s'"]+/g, "<path>"))
    return json({ available: false, reason: "The record read failed. The record keeps writing; this page draws when the read answers." }, 503)
  }
}
