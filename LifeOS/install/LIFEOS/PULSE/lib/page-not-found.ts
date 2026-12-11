/**
 * The answer to a page address no dashboard file serves (Pulse ISA F67, ISC-1324). A page-like GET (no file extension,
 * not an API path) gets the dashboard's own exported not-found page with status 404, so the chrome loads and the
 * layout's ModuleGate can draw its designed "not part of this install" page for a page withheld from this install
 * (Campaigns, Gauntlet, Pentest on a payload install), and any other unknown address draws the designed not-found page.
 * Anything else, or an install whose export has no 404.html, gets null and the caller keeps its plain-text 404.
 */
import { statSync } from "node:fs"
import { extname, join } from "node:path"

export const NOT_FOUND_PAGE = "404.html"

/** True for a request a browser makes to open a page: a GET for an extensionless path outside /api/. */
export function isPageRequest(method: string, pathname: string): boolean {
  return method === "GET" && extname(pathname) === "" && !pathname.startsWith("/api/") && pathname !== "/api"
}

/** The dashboard's not-found page as a 404 for a page request, or null when the request is not one or the page is absent. */
export function pageNotFound(method: string, pathname: string, dashboardDir: string): Response | null {
  if (!isPageRequest(method, pathname)) return null
  const file = join(dashboardDir, NOT_FOUND_PAGE)
  try {
    if (!statSync(file).isFile()) return null
  } catch {
    return null
  }
  return new Response(Bun.file(file), {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
  })
}
