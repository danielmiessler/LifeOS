// modules/personal-pages.ts — Personal pages: standalone HTML served from the USER tree.
//
//   GET /p          → an index of every personal page
//   GET /p/<slug>   → USER/PULSE/pages/<slug>.html, served as-is
//
// These are the principal's OWN pages — a home for a private project, a note, a dashboard
// that isn't a system surface. The content lives under LIFEOS/USER/PULSE/pages/ (the USER
// tree, excluded from the public release), so nothing here ships; this module is a generic,
// empty-by-default server. Drop an .html file in that directory and it appears at /p — no
// code change, no nav edit. Reachable over loopback and the private tailnet (so the phone
// can open it); it serves only static HTML and holds no secret.
//
// Not in the public nav manifest on purpose: a page that asks for a nav place gets one at run time from
// GET /api/personal-pages, at its own address /<slug> (the dashboard's /mine shell drawn there, the page inside it),
// so an install with none shows none. A slug a dashboard page already holds keeps /mine?p=<slug>. A built page asks with a
// "// nav: <group>" line in its header, a static one with <meta name="pulse-nav" content="<group>">.
//
// A page can also be built on every view (Pulse ISA ISC-1342): <slug>.ts in the same directory is run with bun,
// and what it prints is the page. Its first line may name it ("// title: Garden notes"). A build is cached for
// BUILD_TTL_MS, killed after BUILD_TIMEOUT_MS, and a failed build serves the last good one, else the
// <slug>.html beside it, else a 502 that says why. Only files the principal put in USER/PULSE/pages run;
// the request picks a slug, never a path or a command.

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs"
import { invariant } from "../../TOOLS/Invariant"
import { join } from "node:path"

const PAGES_DIR = process.env.LIFEOS_PULSE_PAGES_DIR ?? join(import.meta.dir, "..", "..", "USER", "PULSE", "pages")
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/** Pull a human title out of a page: its <title>, else its first <h1>, else the slug. */
function titleOf(html: string, slug: string): string {
  const t = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim()
  if (t) return t
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, "").trim()
  return h1 || slug
}

export interface PageEntry { slug: string; title: string; updated: string; built?: boolean; nav?: string }

const GROUP = /^[a-z]{2,20}$/
/** The nav group a page asks for, if any: a "// nav: <group>" header line in a builder, a pulse-nav meta tag in HTML. */
function navOf(text: string, builder: boolean): string | undefined {
  const g = builder
    ? text.split("\n").slice(0, 10).map((l) => l.match(/^\/\/\s*nav:\s*([a-z]+)\s*$/i)?.[1]).find(Boolean)
    : text.match(/<meta\s+name=["']pulse-nav["']\s+content=["']([a-z]+)["']/i)?.[1]
  return g && GROUP.test(g.toLowerCase()) ? g.toLowerCase() : undefined
}

const BUILD_TTL_MS = 15_000
const BUILD_TIMEOUT_MS = 30_000
const built = new Map<string, { html: string; at: number }>()
const inFlight = new Map<string, Promise<string>>()

/** A generated page's own name: its "// title: X" first line, else the slug. */
function builtTitle(path: string, slug: string): string {
  try { return readFileSync(path, "utf8").split("\n", 1)[0]!.match(/^\/\/\s*title:\s*(.+)$/i)?.[1]?.trim() || slug } catch { return slug }
}

/** Runs USER/PULSE/pages/<slug>.ts and returns what it printed; throws with its error when it fails. */
async function runBuild(slug: string): Promise<string> {
  invariant(SLUG.test(slug), "a built page is named by a slug")
  const path = join(PAGES_DIR, `${slug}.ts`)
  invariant(path.startsWith(PAGES_DIR + "/"), "a built page lives in the pages directory")
  const p = Bun.spawn([process.execPath, path], { cwd: PAGES_DIR, stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => p.kill(), BUILD_TIMEOUT_MS)
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  clearTimeout(timer)
  if (code !== 0 || !/<html/i.test(out)) throw new Error(`${slug}.ts exited ${code}: ${(err || out).trim().slice(-400)}`)
  return out
}

/** The page for a slug that has a .ts builder: a fresh build, the cached one, or the last good one when a build fails. */
export async function buildPage(slug: string): Promise<{ html: string; error?: string }> {
  const hit = built.get(slug)
  if (hit && Date.now() - hit.at < BUILD_TTL_MS) return { html: hit.html }
  let job = inFlight.get(slug)
  if (!job) { job = runBuild(slug).finally(() => inFlight.delete(slug)); inFlight.set(slug, job) }
  try {
    const html = await job
    built.set(slug, { html, at: Date.now() })
    return { html }
  } catch (e) {
    const error = String((e as Error).message ?? e)
    if (hit) return { html: hit.html, error }
    const fallback = join(PAGES_DIR, `${slug}.html`)
    if (existsSync(fallback)) return { html: readFileSync(fallback, "utf8"), error }
    return { html: "", error }
  }
}

/** Every personal page on disk, newest first. */
export function listPages(): PageEntry[] {
  if (!existsSync(PAGES_DIR)) return []
  const files = readdirSync(PAGES_DIR)
  const builders = new Set(files.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => f.slice(0, -3)))
  const statics = files.filter((f) => f.endsWith(".html") && !builders.has(f.slice(0, -5))).map((f) => {
    const slug = f.slice(0, -5)
    const path = join(PAGES_DIR, f)
    let title = slug, nav: string | undefined
    try { const html = readFileSync(path, "utf8"); title = titleOf(html, slug); nav = navOf(html, false) } catch {}
    return { slug, title, updated: statSync(path).mtime.toISOString(), nav }
  })
  const live = [...builders].map((slug) => {
    const path = join(PAGES_DIR, `${slug}.ts`)
    let nav: string | undefined
    try { nav = navOf(readFileSync(path, "utf8"), true) } catch {}
    return { slug, title: builtTitle(path, slug), updated: new Date().toISOString(), built: true, nav }
  })
  return [...live, ...statics]
    .filter((e) => SLUG.test(e.slug))
    .sort((a, b) => b.updated.localeCompare(a.updated))
}

function indexHtml(): string {
  const rows = listPages()
  const items = rows.length
    ? rows.map((p) => `    <li><a href="/p/${esc(p.slug)}">${esc(p.title)}</a> <span class="when">${esc(p.updated.slice(0, 10))}</span></li>`).join("\n")
    : `    <li class="empty">No personal pages yet. Drop an .html file in <code>LIFEOS/USER/PULSE/pages/</code>.</li>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Personal pages</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #090c12; color: #e7edf5; font: 16px/1.6 -apple-system, system-ui, sans-serif; padding: 2rem 1.25rem; }
  main { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 1.1rem; letter-spacing: .14em; text-transform: uppercase; color: #7cc5ff; margin: 0 0 1.25rem; }
  ul { list-style: none; padding: 0; margin: 0; }
  li { padding: .85rem 1rem; background: #111722; border: 1px solid #1d2635; border-radius: 10px; margin-bottom: .6rem; display: flex; justify-content: space-between; gap: 1rem; align-items: baseline; }
  a { color: #e7edf5; text-decoration: none; font-weight: 600; }
  a:hover { color: #7cc5ff; }
  .when { color: #6b7a90; font-size: .8rem; font-variant-numeric: tabular-nums; }
  .empty { color: #8a98ac; font-weight: 400; display: block; }
  code { background: #0c1119; padding: .1rem .35rem; border-radius: 4px; color: #f5b942; }
</style></head><body><main>
  <h1>Personal pages</h1>
  <ul>
${items}
  </ul>
</main></body></html>`
}

/** Whether the dashboard export already has a page at /<slug>; such a slug keeps /mine?p=<slug>. */
function dashboardHas(dashDir: string | undefined, slug: string): boolean {
  return !!dashDir && (existsSync(join(dashDir, `${slug}.html`)) || existsSync(join(dashDir, slug, "index.html")))
}

/** A page's address in Pulse: /<slug> for a page with a nav place the dashboard doesn't already hold, else /mine?p=<slug>. */
export function hrefOf(slug: string, dashDir?: string, nav?: string): string {
  return nav && !dashboardHas(dashDir, slug) ? `/${slug}` : `/mine?p=${slug}`
}

/**
 * GET /<slug> and its client-navigation payload /<slug>.txt for a page that asked for a nav place: the dashboard's
 * /mine shell, which reads the slug from the address and shows the page inside Pulse. Null for anything else, so
 * unknown addresses still reach the dashboard's not-found page. Called only after the dashboard found no file.
 */
export function pageShell(req: Request, pathname: string, dashDir: string): Response | null {
  if (req.method !== "GET") return null
  const m = pathname.match(/^\/([a-z0-9][a-z0-9-]{0,63})(\.txt)?$/)
  if (!m || dashboardHas(dashDir, m[1]!)) return null
  if (!listPages().some((p) => p.slug === m[1] && p.nav)) return null
  const shell = join(dashDir, m[2] ? "mine.txt" : "mine.html")
  if (!existsSync(shell)) return null
  return new Response(Bun.file(shell), { headers: { "Content-Type": m[2] ? "text/plain; charset=utf-8" : "text/html; charset=utf-8", "Cache-Control": "no-store" } })
}

export async function handleRequest(req: Request, pathname: string, dashDir?: string): Promise<Response | null> {
  if (req.method !== "GET") return null
  if (pathname === "/api/personal-pages") {
    return Response.json({ pages: listPages().map((p) => ({ slug: p.slug, title: p.title, href: hrefOf(p.slug, dashDir, p.nav), built: p.built === true, nav: p.nav ?? null })) }, { headers: { "Cache-Control": "no-store" } })
  }
  if (pathname === "/p" || pathname === "/p/") {
    return new Response(indexHtml(), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })
  }
  const m = pathname.match(/^\/p\/([^/]+)$/)
  if (!m) return null
  const slug = decodeURIComponent(m[1])
  if (!SLUG.test(slug)) return new Response("not found", { status: 404 })
  if (existsSync(join(PAGES_DIR, `${slug}.ts`))) {
    const { html, error } = await buildPage(slug)
    if (!html) return new Response(`This page could not be built: ${error}`, { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" } })
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...(error ? { "X-Page-Build-Error": error.slice(0, 200).replace(/[^\x20-\x7e]/g, " ") } : {}) } })
  }
  const path = join(PAGES_DIR, `${slug}.html`)
  if (!path.startsWith(PAGES_DIR) || !existsSync(path)) return new Response("not found", { status: 404 })
  return new Response(readFileSync(path, "utf8"), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })
}
