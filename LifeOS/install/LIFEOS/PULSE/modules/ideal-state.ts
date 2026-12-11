/**
 * Ideal State — Pulse module for the recommend-only ideal-state loop.
 *
 *   GET /api/ideal-state/recommendations   open recommendations (rows and builds)
 *   GET /api/ideal-state/gap               the latest reconcile report
 *   GET /api/ideal-state/lanes             the state system's four lanes, their workflows and one number each (LOOP/Lanes.ts), 60 s cache
 *
 * Read-only: accepting or dismissing a recommendation stays a principal action
 * through `bun LIFEOS/IDEALSTATE/IdealState.ts accept|dismiss <id>`.
 *
 */
import { loadStore } from "../../IDEALSTATE/Recommend"
import { readJson, statePath } from "../../IDEALSTATE/Store"

/** The lanes read the workflow ledger from its end; a minute of cache keeps a page left open from re-reading it. */
const LANES_CACHE_MS = 60_000
let lanesCache: { at: number; body: unknown } | null = null

export function start(): void {}
export function stop(): void {}
export function health(): { status: string } { return { status: "healthy" } }

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (req.method !== "GET") return null
  const sub = pathname.replace(/^\/api\/ideal-state/, "") || "/"
  if (sub === "/recommendations" || sub === "/") {
    const recs = loadStore().recs.filter((r) => r.status === "open")
    return Response.json({ open: recs.length, recommendations: recs })
  }
  if (sub === "/gap") return Response.json(readJson(statePath("reconcile.json"), null))
  if (sub === "/lanes") {
    if (!lanesCache || Date.now() - lanesCache.at > LANES_CACHE_MS) {
      const { lanesReport, liveSources } = await import("../../LOOP/Lanes")
      lanesCache = { at: Date.now(), body: lanesReport(await liveSources()) }
    }
    return Response.json(lanesCache.body)
  }
  return null
}
