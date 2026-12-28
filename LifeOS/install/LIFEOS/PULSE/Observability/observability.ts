import { PRIVATE_SKILL_NAMES } from "../../TOOLS/CodeDataBoundary.ts";
import { documentDateEntry } from "../lib/generated-date.ts";
import { isSampleEntry, scaffoldOnly } from "../lib/scaffold.ts";
import { loadRecoverySummary } from "./recovery-summary.ts";
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir.
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * LifeOS Pulse — Observability Module
 *
 * Observability module for the unified Pulse daemon.
 * Does NOT create its own HTTP server — the parent pulse.ts calls
 * handleObservabilityRequest() for matching routes.
 *
 * Route prefixes handled:
 *   GET  /api/algorithm              — Work sessions from work.json
 *   GET  /api/agents                 — Subagent events from JSONL
 *   GET  /api/events/recent          — Merged recent events
 *   GET  /api/observability/*        — Voice events, tool failures
 *   GET  /api/novelty                — Novelty state
 *   GET  /api/security               — Security model snapshot: the three layers + the native deny list
 *   GET  /api/onboarding/state       — Template mode flag + DA name (drives onboarding banner)
 *   POST /api/security/patterns      — DEPRECATED (returns 410 Gone)
 *   POST /api/security/rules         — DEPRECATED (returns 410 Gone)
 *   GET  /, /work, /telos, /health, etc. — Static Next.js pages (fallback handler)
 */

import { basename, dirname, extname, isAbsolute, join, resolve } from "path"
import { readFileSync, readdirSync, existsSync, realpathSync, statSync, watch, openSync, readSync, closeSync, fstatSync, writeFileSync, renameSync, unlinkSync, chmodSync, type FSWatcher } from "fs"
import { createHash } from "crypto"
import { execFile, spawn, spawnSync } from "child_process"
import { homedir } from "os"
import YAML from "yaml"
import { PULSE_BASE } from "../endpoint"
import { handleCameraPreviews } from "./home-camera-previews"
import { RUN_ACTIVITY } from "../../TOOLS/ascent"
import { aliveSessionIds } from "../../TOOLS/LiveSessions"
import { loadLifeosConfig } from "../../TOOLS/LifeosConfig"
import { claudeDirFor, getClaudeDir, getLifeosDir, getSkillsDir } from "../../TOOLS/Paths"
import { houseCommand, houseScript, type HouseActionBody } from "./house-skill"
import { hasRealContent } from "../../TOOLS/GenerateTelosSummary"
import { exciseRegions, parseRegions } from "../../TOOLS/TelosRegions"
import { invariant, InvariantViolation } from "../../TOOLS/Invariant"
import { confinedPath } from "../../TOOLS/lib/Boundary"
import { projectIsaRefs } from "../../TOOLS/lib/IsaScope"
import { isWithin, rootRelativeKey } from "../../../hooks/lib/portable-path"
import { workEventsArchiveDir } from "../../../hooks/lib/work-events"
import { TelosLockTimeout, withTelosLockAsync, type TelosLockHandle, type TelosLockOptions } from "../../TOOLS/TelosLock"
import { workflowsConfigPath } from "../../TOOLS/WorkflowsConfig"
import { retiredPageRedirect } from "./src/lib/observer"
import { redactGraph, type MemGraph } from "./src/app/memory/graph/cloud-model"
import { buildLabs } from "./src/lib/labs"
import { handleTeamsRequest } from "./teams-routes"
import { handleDevRequest, type DevRegistryRow } from "./dev-routes"
import { attributeEvents, fsIdentity, packActors } from "./activity-identity"
import { obfuscation, setMode, toggle } from "../../TOOLS/Obfuscate"
import { cosmosConfigured, cosmosJson } from "../../TOOLS/Cosmos"
import { resolveCompanyDir as resolveCompanyDirIn, latestRevenueFile } from "../lib/business-sources"
import { dayKey } from "../../TOOLS/lib/Timezone"
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts"
// This install's private API routes live in PrivateRoutes.ts beside this file, which the release never ships. It is
// loaded lazily behind an existsSync guard (a static import would crash the shipped Pulse server); an install without
// it has no private routes, and a broken one fails loudly instead of quietly dropping its routes.
const PRIVATE_ROUTES = join(import.meta.dir, "PrivateRoutes.ts")
type PrivateRoutes = { handlePrivateRoute(method: string, pathname: string, req: Request): Promise<Response | null> }
let privateRoutes: Promise<PrivateRoutes | null> | undefined
function privateRoute(method: string, pathname: string, req: Request): Promise<Response | null> {
  privateRoutes ??= existsSync(PRIVATE_ROUTES) ? (import(PRIVATE_ROUTES) as Promise<PrivateRoutes>) : Promise.resolve(null)
  return privateRoutes.then((routes) => (routes ? routes.handlePrivateRoute(method, pathname, req) : null))
}

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

// Growth is an OPTIONAL USER customization (USER/CUSTOMIZATIONS/TOOLS/Growth.ts): present on the
// principal's machine, absent on fresh installs (private code, not shipped). It is loaded via a
// guarded dynamic import in handleLifeGrowth so the Pulse server boots without it. A static import
// here would hard-fail module resolution on any fresh install and prevent Pulse from booting at all.
type GrowthData = Record<string, unknown>

// Bun is always the runtime here (Pulse launches this via `bun`). The Next
// tsconfig's DOM+esnext lib doesn't include bun-types, so declare the minimal
// surface we actually use. Narrow to what's called, not a global `any`.
declare const Bun: {
  file(path: string): {
    size: number
    exists(): Promise<boolean>
    stat(): Promise<{ mtime: Date }>
    text(): Promise<string>
  } & Blob
  write(path: string, content: string): Promise<number>
  gzipSync(data: Uint8Array): Uint8Array
}

// ── Config ──

export interface ObservabilityConfig {
  enabled: boolean
  dashboard_dir?: string // path to Next.js out/ directory
}

// ── Path Construction ──

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
const CLAUDE_DIR = getClaudeDir()
const LIFEOS_DIR = join(CLAUDE_DIR, "LIFEOS")
const MEMORY_DIR = join(LIFEOS_DIR, "MEMORY")

const WORK_JSON_PATH = join(MEMORY_DIR, "STATE", "work.json")
const WORK_EVENTS_PATH = join(MEMORY_DIR, "STATE", "work-events.jsonl")
const NOVELTY_STATE_PATH = join(MEMORY_DIR, "STATE", "novelty-state.json")
const SUBAGENT_EVENTS_PATH = join(MEMORY_DIR, "OBSERVABILITY", "subagent-events.jsonl")
const VOICE_EVENTS_PATH = join(MEMORY_DIR, "VOICE", "voice-events.jsonl")
const TOOL_FAILURES_PATH = join(MEMORY_DIR, "OBSERVABILITY", "tool-failures.jsonl")
const TOOL_ACTIVITY_PATH = join(MEMORY_DIR, "OBSERVABILITY", "tool-activity.jsonl")
const SETTINGS_PATH = join(CLAUDE_DIR, "settings.json")

const DEFAULT_DASHBOARD_DIR = join(LIFEOS_DIR, "PULSE", "Observability", "out")

let moduleStartedAt: string | null = null

// ── MIME Types ──

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}

// ── Lifecycle ──

let config: ObservabilityConfig = { enabled: false }

export function startObservability(cfg: ObservabilityConfig): void {
  config = cfg
  moduleStartedAt = new Date().toISOString()
}

export function observabilityHealth(): Record<string, unknown> {
  return {
    module: "observability",
    enabled: config.enabled,
    startedAt: moduleStartedAt,
  }
}

// ── JSONL Helper ──

// BYTE-BOUNDED since 2026-07-26. The old body did readFileSync of the WHOLE
// file and split it — against a large tool-activity.jsonl that allocated gigabytes
// of transient strings PER POLL of /api/events/recent, stalling the event loop
// until /health timed out and the daemon got SIGKILLed (the Pulse crash-loop
// found while building the root-spine ISA). The tail window is derived from
// maxLines: 4KB/line generously covers every event shape in OBSERVABILITY.
function readJsonlTail(filePath: string, maxLines = 100): any[] {
  const parsed = readJsonlByteTail(filePath, Math.max(1024 * 1024, maxLines * 4096))
  return parsed.slice(-maxLines)
}

// Byte-bounded JSONL tail: read only the last maxBytes of a file, drop the
// (possibly partial) first line, parse the rest. tool-activity.jsonl grows large;
// reading it whole per request is banned (capabilities ISA C2/A1).
function readJsonlByteTail(filePath: string, maxBytes: number): any[] {
  try {
    if (!existsSync(filePath)) return []
    const size = statSync(filePath).size
    const start = Math.max(0, size - maxBytes)
    const fd = openSync(filePath, "r")
    // try/finally so a throw between open and close can't leak the descriptor —
    // same idiom as getClimbData/getActivityData below.
    let text: string
    try {
      const buf = Buffer.alloc(size - start)
      readSync(fd, buf, 0, buf.length, start)
      text = buf.toString("utf-8")
    } finally {
      closeSync(fd)
    }
    if (start > 0) {
      const nl = text.indexOf("\n")
      text = nl === -1 ? "" : text.slice(nl + 1)
    }
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

// ── Static File Serving ──

function existsSafe(path: string): boolean {
  try {
    realpathSync(path)
    return true
  } catch {
    return false
  }
}

function getDashboardDir(): string {
  const dir = config.dashboard_dir ?? DEFAULT_DASHBOARD_DIR
  // Resolve relative paths against the install root's Pulse directory (public PR #3156, @photomohsen)
  if (!dir.startsWith("/")) {
    return join(LIFEOS_DIR, "PULSE", dir)
  }
  return dir
}

/**
 * The real path of the regular file a dashboard URL names, or null. Every candidate goes through
 * Boundary's confinedPath, which resolves each existing component with realpath (symlinks followed,
 * `..` taken from the real parent) and refuses anything that lands outside the real static root,
 * so a symlink in `out/` cannot serve a file elsewhere on disk.
 * Order is unchanged: an extensionless path tries `<path>.html`, then `<path>/index.html`, then
 * the path itself. The raw pathname is used undecoded, as before, so `%2f` never becomes a separator.
 */
function resolveDashboardFile(root: string, pathname: string): string | null {
  const rel = pathname.replace(/^\/+/, "")
  const candidates = extname(rel) ? [rel] : [`${rel}.html`, join(rel, "index.html"), rel]
  for (const candidate of candidates) {
    const real = confinedPath(root, candidate)
    if (real === null) continue
    try {
      if (statSync(real).isFile()) return real
    } catch {
      // vanished between the walk and the stat: try the next candidate
    }
  }
  return null
}

/** Text types worth compressing (Pulse ISA F54, ISC-1099); images and fonts are already compressed. */
const GZIP_EXTS = new Set([".html", ".js", ".css", ".json", ".svg", ".txt"])
/** A file this small or smaller is sent as it is: the gzip header and the work cost more than they save. */
const GZIP_MIN_BYTES = 1024
/** Gzipped bytes kept across requests, per file and mtime, so a file is compressed once. */
const GZIP_CACHE_MAX_BYTES = 32 * 1024 * 1024
const gzipCache = new Map<string, { size: number; mtimeMs: number; bytes: Uint8Array }>()
let gzipCacheBytes = 0

// shortcut: the compressed-bytes cache is bounded by total size and evicts the oldest file first; upgrade to a real LRU
// if a profile ever shows the dashboard's working set re-compressing under the 32 MB cap.
function gzipOf(filePath: string, size: number, mtimeMs: number, raw: Uint8Array): Uint8Array {
  const hit = gzipCache.get(filePath)
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.bytes
  const bytes = Bun.gzipSync(raw)
  if (hit) { gzipCacheBytes -= hit.bytes.length; gzipCache.delete(filePath) }
  // Keep it only when the bytes read are the bytes the stat described, so a file rewritten in between is not cached under the old mtime.
  if (raw.length === size && bytes.length <= GZIP_CACHE_MAX_BYTES) {
    gzipCache.set(filePath, { size, mtimeMs, bytes })
    gzipCacheBytes += bytes.length
    while (gzipCacheBytes > GZIP_CACHE_MAX_BYTES) {
      const [oldest, entry] = gzipCache.entries().next().value as [string, { bytes: Uint8Array }]
      gzipCache.delete(oldest)
      gzipCacheBytes -= entry.bytes.length
    }
  }
  return bytes
}

/** True when an Accept-Encoding header allows gzip (a "gzip" token whose q is not 0). */
function acceptsGzip(header: string | null): boolean {
  if (!header) return false
  return header.split(",").some((part) => {
    const [token, ...params] = part.trim().split(";")
    if (token!.trim().toLowerCase() !== "gzip") return false
    const q = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith("q="))
    return q === undefined || Number(q.slice(2)) > 0
  })
}

function ifNoneMatches(header: string | null, etag: string): boolean {
  if (!header) return false
  if (header.trim() === "*") return true
  return header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)
}

/**
 * One dashboard file (Pulse ISA F54, ISC-1099 and ISC-1100). Files under /_next/static/ are content-hashed, so they are
 * cached for a year and never revalidated; every other file is "no-cache" with an ETag from its size and mtime and
 * answers 304 to a match, so a rebuild is picked up on the next load. A text file over 1 KB goes gzip-compressed to a
 * browser that accepts it, the compressed bytes kept per file and mtime. A page also sets the pulse-obf cookie from the
 * shared obfuscation switch, which the pre-paint script reads instead of asking the server (ISC-1100).
 */
async function serveStaticFile(pathname: string, req?: Request): Promise<Response | null> {
  const filePath = resolveDashboardFile(getDashboardDir(), pathname)
  if (filePath === null) return null

  try {
    const stat = statSync(filePath)
    const ext = extname(filePath)
    const text = GZIP_EXTS.has(ext)
    const gzip = text && stat.size > GZIP_MIN_BYTES && acceptsGzip(req?.headers.get("accept-encoding") ?? null)
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${gzip ? "-gzip" : ""}"`
    const headers: Record<string, string> = { "Content-Type": MIME[ext] || "application/octet-stream", ETag: etag }
    headers["Cache-Control"] = pathname.startsWith("/_next/static/") ? "public, max-age=31536000, immutable" : "no-cache"
    if (text) headers["Vary"] = "Accept-Encoding"
    if (ext === ".html") headers["Set-Cookie"] = `pulse-obf=${obfuscation().on ? 1 : 0}; Path=/; SameSite=Strict`
    // No MIME sniffing, and no framing by another origin (GHSA-328j).
    // A script CSP is deliberately absent: the static export's inline bootstrap
    // scripts change per build, and the markdown sanitizer is the script-side wall.
    headers["X-Content-Type-Options"] = "nosniff"
    headers["X-Frame-Options"] = "SAMEORIGIN"
    headers["Content-Security-Policy"] = "frame-ancestors 'self'"
    if (ifNoneMatches(req?.headers.get("if-none-match") ?? null, etag)) return new Response(null, { status: 304, headers })
    if (!gzip) return new Response(Bun.file(filePath), { headers })
    headers["Content-Encoding"] = "gzip"
    return new Response(gzipOf(filePath, stat.size, stat.mtimeMs, new Uint8Array(await Bun.file(filePath).arrayBuffer())) as BodyInit, { headers })
  } catch {
    return null
  }
}

// ════════════════════════════════════════
// API Handlers
// ════════════════════════════════════════

// ── /api/algorithm ──

// ── Climb data (2026-07-14 agents-dashboard redesign) ──
//
// The work-events.jsonl log is the source of truth for HOW a run progressed:
// every ISASync upsert that changed `progress` or `criteria` is an event with
// a timestamp. Folding those per-slug yields the ascent — criteria closed over
// time — with zero dependency on declared phases. Cached by (inode,size) so
// the 100ms SSE poll never re-reads an unchanged file.
interface ClimbPoint {
  ts: number
  done: number
  total: number
}

// Suffix-fold cache: the event log is append-only,
// so after the first full read we only parse bytes past the cached offset —
// the same trick readLiveRegistry uses. A torn final line (no trailing
// newline yet) is left unconsumed until the writer completes it.
const climbCache: { ino: number; offset: number; data: Map<string, ClimbPoint[]> } = { ino: 0, offset: 0, data: new Map() }

// A compaction moves the log into work-events-archive/ and puts a fresh file in its
// place, so the live log alone holds only the newest stretch of a climb. Archives never
// change: each is folded once per process, and a compaction folds only the new one.
// `lines` are the climb lines of the newest archive, because events appended during a
// compaction sit in both files and must count once.
const climbArchive: { names: Set<string>; lines: Set<string>; data: Map<string, ClimbPoint[]>; tries: number } = {
  names: new Set(),
  lines: new Set(),
  data: new Map(),
  tries: 0,
}

// Most events move no criterion. Skipping those before JSON.parse keeps a long archive cheap.
function isClimbLine(line: string): boolean {
  return line.includes('"progress"') || line.includes('"criteria"')
}

// A first read of hundreds of archives takes over a second, so it runs in steps of this
// length with the event loop free between them. climbNextStep is the one step waiting.
const CLIMB_STEP_MS = 100
const CLIMB_READ_TRIES = 3
const CLIMB_RETRY_MS = 1000
let climbNextStep: ReturnType<typeof setTimeout> | null = null

/** Folds the archives not yet seen, oldest first. Returns the wait before the next step, or null after the last archive. */
function foldClimbArchives(): number | null {
  const dir = workEventsArchiveDir(WORK_EVENTS_PATH)
  if (!existsSync(dir)) return null
  const deadline = Date.now() + CLIMB_STEP_MS
  let reading = dir
  try {
    // Names carry the compaction's ISO time, so name order is time order.
    const unseen = readdirSync(dir).filter((n) => /^work-events-.+\.jsonl$/.test(n) && !climbArchive.names.has(n)).sort()
    for (const [i, name] of unseen.entries()) {
      if (i > 0 && Date.now() >= deadline) return 0
      reading = join(dir, name)
      const lines = readFileSync(reading, "utf-8").split("\n").filter(isClimbLine)
      climbArchive.names.add(name)
      climbArchive.tries = 0
      for (const line of lines) if (!climbArchive.lines.has(line)) foldClimbLine(climbArchive.data, line)
      climbArchive.lines = new Set(lines)
      // After every archive, as a Pulse that saw each compaction happen would have done.
      evictSeriesByCount(climbArchive.data, CLIMB_SERIES_CAP)
    }
  } catch (e) {
    // The newer archives wait for this one, so the points stay in order. After the last
    // try it is left out: one unreadable archive costs its own points, never the whole chart.
    climbArchive.tries++
    console.error(`[Observability] climb archive read failed (try ${climbArchive.tries} of ${CLIMB_READ_TRIES}): ${reading}`, e)
    if (climbArchive.tries < CLIMB_READ_TRIES) return CLIMB_RETRY_MS
    climbArchive.tries = 0
    if (reading !== dir) {
      climbArchive.names.add(basename(reading))
      return 0
    }
  }
  return null
}

/** One step of a fold under way: starts over from the archives, and tells open dashboards when the last one is in. */
function stepClimbFold(): void {
  climbNextStep = null
  climbCache.ino = 0
  getClimbData()
  if (!climbNextStep) broadcastAlgorithmState()
}

function foldClimbLine(map: Map<string, ClimbPoint[]>, line: string): void {
  if (!isClimbLine(line)) return
  let ev: any
  try {
    ev = JSON.parse(line)
  } catch {
    return
  }
  if (!ev?.slug || ev.op !== "upsert" || !ev.fields) return

  let done: number | null = null
  let total: number | null = null
  if (typeof ev.fields.progress === "string" && /^\d+\/\d+$/.test(ev.fields.progress)) {
    const [d, t] = ev.fields.progress.split("/")
    done = parseInt(d)
    total = parseInt(t)
  } else if (Array.isArray(ev.fields.criteria) && ev.fields.criteria.length > 0) {
    // Exclude anti-criteria: the `progress` frontmatter convention counts only
    // real criteria, and mixing denominators made the chart's totals jump and the
    // delta fold overcount closes (caught on pixels).
    const claims = ev.fields.criteria.filter((c: any) => c && c.type !== "anti-criterion")
    if (claims.length > 0) {
      done = claims.filter((c: any) => c.status === "completed").length
      total = claims.length
    }
  }
  if (done === null || total === null || total === 0) return

  const ts = Date.parse(ev.ts)
  if (!Number.isFinite(ts)) return
  const points = map.get(ev.slug) || []
  const last = points[points.length - 1]
  // Only record actual movement — dedupe repeated identical snapshots.
  if (last && last.done === done && last.total === total) return
  points.push({ ts, done, total })
  if (points.length > 200) points.shift()
  map.set(ev.slug, points)
}

// Key eviction for the two suffix-fold caches. Each per-key series is already
// ring-buffered (200 climb points, ACTIVITY_TICK_CAP ticks), but the number of
// KEYS was unbounded: every slug and every session_id the daemon ever folded
// stayed resident for the life of the process. Both evictors run on the fold
// path only, so an unchanged log returns early and grows nothing.
//
// Two different bounds on purpose. A climb series is an ISA's all-time progress
// curve, and a quiet ISA has to keep its totals through weeks of silence, so
// climb evicts by key COUNT (least-recently-moved first) and never by age.
// Session ticks are genuinely ephemeral — nothing reads a session whose newest
// tick predates the stalest run window (RUN_ACTIVITY.nativeStaleMs, 4h) — so
// those evict by age.
// The climb series is bounded by a count, so all-time totals survive quiet ISAs.
const CLIMB_SERIES_CAP = 500
const ACTIVITY_RETENTION_MS = 24 * 60 * 60 * 1000

function lastTs<T extends { ts: number }>(series: T[]): number {
  return series[series.length - 1]?.ts ?? 0
}

function evictSeriesByCount<T extends { ts: number }>(map: Map<string, T[]>, cap: number): void {
  if (map.size <= cap) return
  const byRecency = [...map.entries()].sort((a, b) => lastTs(b[1]) - lastTs(a[1]))
  for (const [key] of byRecency.slice(cap)) map.delete(key)
}

function evictSeriesByAge<T extends { ts: number }>(map: Map<string, T[]>, now: number, maxAgeMs: number): void {
  for (const [key, series] of map) {
    if (now - lastTs(series) > maxAgeMs) map.delete(key)
  }
}

export function getClimbData(): Map<string, ClimbPoint[]> {
  try {
    if (!existsSync(WORK_EVENTS_PATH)) return new Map()
    const seen = statSync(WORK_EVENTS_PATH)
    if (seen.ino === climbCache.ino && seen.size === climbCache.offset) return climbCache.data

    const fd = openSync(WORK_EVENTS_PATH, "r")
    let chunk: string
    try {
      const st = fstatSync(fd)
      if (st.ino !== climbCache.ino || st.size < climbCache.offset) {
        // First read, or a compaction swapped the log — start over from the archives.
        // The inode tells, not the size: a fresh log can outgrow the cached offset.
        const wait = foldClimbArchives()
        if (wait !== null) climbNextStep ??= setTimeout(stepClimbFold, wait)
        climbCache.data = new Map([...climbArchive.data].map(([slug, points]) => [slug, [...points]]))
        climbCache.offset = 0
        climbCache.ino = st.ino
      }
      const len = st.size - climbCache.offset
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, climbCache.offset)
      chunk = buf.toString("utf-8")
    } finally {
      closeSync(fd)
    }

    // Consume only complete lines; a torn tail waits for the next call.
    const lastNewline = chunk.lastIndexOf("\n")
    if (lastNewline === -1) return climbCache.data
    const complete = chunk.slice(0, lastNewline)
    climbCache.offset += Buffer.byteLength(complete, "utf-8") + 1

    for (const line of complete.split("\n")) if (!climbArchive.lines.has(line)) foldClimbLine(climbCache.data, line)
    evictSeriesByCount(climbCache.data, CLIMB_SERIES_CAP)
    return climbCache.data
  } catch {
    return climbCache.data
  }
}

// ── Live activity (2026-07-22 agents-board-live-state) ──
//
// tool-activity.jsonl records every tool call (EventLogger). Folding it per
// session yields the run's LIVE state — what the tools say is happening right
// now — with zero new instrumentation. Same suffix-fold cache pattern as
// climbCache; the first load tail-seeks so a multi-MB history is never fully
// parsed. Read-only over MEMORY, like everything in this module.

export type ActivityClass = "exploring" | "building" | "verifying" | "delegating" | "other"

interface ToolTick {
  ts: number
  cls: ActivityClass
  tool: string
}

export interface RibbonBucket {
  t: number
  e: number
  b: number
  v: number
  d: number
  o: number
}

export interface ActivitySummary {
  state: ActivityClass | null
  lastTool: string | null
  lastTs: number | null
  ribbon: RibbonBucket[]
}

const ACTIVITY_TAIL_BYTES = 512 * 1024 // first-load window into the log
const ACTIVITY_TICK_CAP = 600 // per-session ring buffer
const ACTIVITY_WINDOW_MS = 3 * 60 * 1000 // dominant-class window
const RIBBON_MINUTES = 30

const EXPLORE_TOOLS = new Set([
  "Read", "Grep", "Glob", "WebFetch", "WebSearch", "ToolSearch",
  "LSP", "ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool",
])
const BUILD_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"])
const DELEGATE_TOOLS = new Set(["Agent", "Task", "Workflow", "Skill", "SendMessage"])

// Bash is ambiguous — a small deterministic keyword split. Imperfect is fine;
// "other" is a valid class and the chip stays honest.
const VERIFY_BASH_RE =
  /\b(bun +test|npm +test|pytest|vitest|jest|curl|wrangler +tail|tsc\b|bunker +test|--dry-run|lighthouse)\b/i
const EXPLORE_BASH_RE =
  /^\s*\(?(rg|fd|ls|eza|cat|bat|head|tail|wc|find|tree|which|stat|du|git +(log|status|show|blame|diff))\b/

export function classifyTool(tool: string, preview: string): ActivityClass {
  if (BUILD_TOOLS.has(tool)) return "building"
  if (EXPLORE_TOOLS.has(tool)) return "exploring"
  if (DELEGATE_TOOLS.has(tool)) return "delegating"
  if (tool === "Bash") {
    // preview is JSON like {"command":"..."} — extract the command when possible.
    let cmd = preview
    const m = preview.match(/"command"\s*:\s*"((?:[^"\\]|\\.)*)/)
    if (m) cmd = m[1].replace(/\\n/g, "\n")
    if (VERIFY_BASH_RE.test(cmd)) return "verifying"
    if (EXPLORE_BASH_RE.test(cmd)) return "exploring"
    return "other"
  }
  return "other"
}

const activityCache: { offset: number; bySession: Map<string, ToolTick[]> } = {
  offset: 0,
  bySession: new Map(),
}

function foldActivityLine(line: string): void {
  if (!line) return
  let ev: any
  try {
    ev = JSON.parse(line)
  } catch {
    return
  }
  if (ev?.type !== "tool_use" || !ev.session_id || !ev.tool_name) return
  const ts = Date.parse(ev.timestamp)
  if (!Number.isFinite(ts)) return
  const ticks = activityCache.bySession.get(ev.session_id) || []
  ticks.push({ ts, cls: classifyTool(ev.tool_name, ev.tool_input_preview || ""), tool: ev.tool_name })
  if (ticks.length > ACTIVITY_TICK_CAP) ticks.shift()
  activityCache.bySession.set(ev.session_id, ticks)
}

export function getActivityData(): Map<string, ToolTick[]> {
  try {
    if (!existsSync(TOOL_ACTIVITY_PATH)) return activityCache.bySession
    const st = statSync(TOOL_ACTIVITY_PATH)
    if (st.size === activityCache.offset) return activityCache.bySession
    if (st.size < activityCache.offset) {
      // Rotation/truncation — start over.
      activityCache.offset = 0
      activityCache.bySession = new Map()
    }
    let readFrom = activityCache.offset
    const firstLoad = readFrom === 0
    if (firstLoad && st.size > ACTIVITY_TAIL_BYTES) readFrom = st.size - ACTIVITY_TAIL_BYTES

    const fd = openSync(TOOL_ACTIVITY_PATH, "r")
    let chunk: string
    try {
      const len = st.size - readFrom
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, readFrom)
      chunk = buf.toString("utf-8")
    } finally {
      closeSync(fd)
    }
    // Tail-seek landed mid-line — drop the partial first line.
    if (firstLoad && readFrom > 0) {
      const nl = chunk.indexOf("\n")
      chunk = nl === -1 ? "" : chunk.slice(nl + 1)
    }
    // Consume only complete lines; a torn tail waits for the next call.
    const lastNewline = chunk.lastIndexOf("\n")
    if (lastNewline === -1) return activityCache.bySession
    const remainder = chunk.slice(lastNewline + 1)
    activityCache.offset = st.size - Buffer.byteLength(remainder, "utf-8")
    for (const line of chunk.slice(0, lastNewline).split("\n")) foldActivityLine(line)
    evictSeriesByAge(activityCache.bySession, Date.now(), ACTIVITY_RETENTION_MS)
    return activityCache.bySession
  } catch {
    return activityCache.bySession
  }
}

export function buildActivitySummary(ticks: ToolTick[] | undefined, now: number): ActivitySummary | undefined {
  if (!ticks || ticks.length === 0) return undefined
  const last = ticks[ticks.length - 1]

  // Dominant class over the recent window; ties break to the latest tick's class.
  const counts = new Map<ActivityClass, number>()
  for (let i = ticks.length - 1; i >= 0; i--) {
    const t = ticks[i]
    if (now - t.ts > ACTIVITY_WINDOW_MS) break
    counts.set(t.cls, (counts.get(t.cls) || 0) + 1)
  }
  let state: ActivityClass | null = null
  let best = 0
  for (const [cls, n] of counts) {
    if (n > best || (n === best && cls === last.cls)) {
      state = cls
      best = n
    }
  }

  // Per-minute ribbon buckets, oldest→newest, capped to the last RIBBON_MINUTES.
  const startMin = Math.floor((now - RIBBON_MINUTES * 60_000) / 60_000)
  const byMin = new Map<number, { e: number; b: number; v: number; d: number; o: number }>()
  for (const t of ticks) {
    const min = Math.floor(t.ts / 60_000)
    if (min < startMin) continue
    const bucket = byMin.get(min) || { e: 0, b: 0, v: 0, d: 0, o: 0 }
    if (t.cls === "exploring") bucket.e++
    else if (t.cls === "building") bucket.b++
    else if (t.cls === "verifying") bucket.v++
    else if (t.cls === "delegating") bucket.d++
    else bucket.o++
    byMin.set(min, bucket)
  }
  const ribbon: RibbonBucket[] = [...byMin.entries()]
    .sort((a, z) => a[0] - z[0])
    .map(([min, c]) => ({ t: min * 60_000, ...c }))

  return { state, lastTool: last.tool, lastTs: last.ts, ribbon }
}

// ── ISC deltas — adds and closes folded from the climb points ──

export interface IscDeltas {
  addedTotal: number
  closedTotal: number
  added1h: number
  closed1h: number
}

export function buildIscDeltas(points: ClimbPoint[] | undefined, now: number): IscDeltas | undefined {
  if (!points || points.length === 0) return undefined
  const HOUR_MS = 60 * 60 * 1000
  let addedTotal = 0
  let closedTotal = 0
  let added1h = 0
  let closed1h = 0
  let prevDone = 0
  let prevTotal = 0
  for (const p of points) {
    const add = Math.max(0, p.total - prevTotal)
    const close = Math.max(0, p.done - prevDone)
    addedTotal += add
    closedTotal += close
    if (now - p.ts < HOUR_MS) {
      added1h += add
      closed1h += close
    }
    prevDone = p.done
    prevTotal = p.total
  }
  return { addedTotal, closedTotal, added1h, closed1h }
}

/** Human-readable fallback title from a work slug: strip the date prefix, de-dash. */
function humanizeSlug(slug: string): string {
  return slug
    .replace(/^\d{8}[-_]?\d*[-_]?/, "")
    .replace(/[-_]+/g, " ")
    .trim() || slug
}

// ISC-55 (Pulse ISA F9): a session is active only with an event in the last 24 hours, and the
// sessions the hook-bridge tests write into the real work.json never show. Both are read-time
// filters; work.json itself is never rewritten.
export const ACTIVE_EVENT_CEILING_MS = 24 * 60 * 60 * 1000
const TEST_FIXTURE_SLUG = /^native-[a-z][a-z-]*-test(?:-[a-z]+)?$/
const TEST_FIXTURE_SLUGS = new Set(["native-bridge-test-session", "native-native-path-test"])

/** True for a hook-bridge test session: a known fixture id, or a `native-<words>-test[-word]` id (real native ids are `native-<uuid>`). */
export function isTestFixtureSession(slug: string): boolean {
  return TEST_FIXTURE_SLUGS.has(slug) || TEST_FIXTURE_SLUG.test(slug)
}

/** True when the last event (tool call or work update) falls inside the ceiling; no event time means no. */
/**
 * One running session works on one thing at a time (Pulse ISA ISC-1489). A long-open session touches many ISAs, and
 * each of those rows used to read alive for as long as its terminal stayed open, so nine sessions drew as twenty.
 * Among the rows of one running session only the most recently touched stays alive and active; the others read as
 * resumable, the way they would if that session had moved on. Rows with no session, or whose session is not running,
 * are left as they are.
 */
export function oneLiveRowPerSession<T extends { sessionUUID?: string; alive?: boolean; active: boolean; phaseStartedAt: number }>(rows: T[]): T[] {
  const latest = new Map<string, T>()
  for (const r of rows) {
    if (r.alive !== true || !r.sessionUUID) continue
    const cur = latest.get(r.sessionUUID)
    if (!cur || r.phaseStartedAt > cur.phaseStartedAt) latest.set(r.sessionUUID, r)
  }
  for (const r of rows) {
    if (r.alive !== true || !r.sessionUUID || latest.get(r.sessionUUID) === r) continue
    r.alive = false
    r.active = false
  }
  return rows
}

export function hasEventWithin(lastEventMs: number, nowMs: number, ceilingMs: number = ACTIVE_EVENT_CEILING_MS): boolean {
  return lastEventMs > 0 && nowMs - lastEventMs <= ceilingMs
}

// 2026-05-24 (realtime-phase-tracking): extracted the data-producing function
// from handleAlgorithmApi so the SSE channel (handleAlgorithmStreamApi) can
// reuse the exact same payload shape. handleAlgorithmApi just wraps this.
function buildAlgorithmStatePayload(): { algorithms: any[]; active: boolean; pulseStrip: any[] } {
  try {
    if (!existsSync(WORK_JSON_PATH)) {
      return { algorithms: [], active: false, pulseStrip: [] }
    }
    const data = JSON.parse(readFileSync(WORK_JSON_PATH, "utf-8"))
    const sessions: Record<string, any> = data.sessions || {}
    const climbMap = getClimbData()
    const activityMap = getActivityData()
    const nowMs = Date.now()
    // "Running" = a tool call fired in the last 5 minutes. Matches the native
    // stale threshold so a long-running tool call can't briefly flip a session
    // to stale and back. `updatedAt` is a weaker fallback for sessions that
    // predate the lastToolActivity field.
    // Thresholds come from the ONE table (ascent.ts). They were local constants
    // here, which is exactly why the stored `ascent` blob and this server could
    // disagree about whether a run was parked (2026-07-30).
    const RUNNING_WINDOW_MS = RUN_ACTIVITY.runningWindowMs
    // Wave 1 (2026-05-23): lifted from 5min → 4h. Native sessions were
    // disappearing from the dashboard 5min after the last prompt even when the
    // terminal was still open, because the criteria-required filter at the end
    // of this function would then drop them entirely (native has no criteria).
    // 4h matches the new native cleanup window in isa-utils.ts.
    const NATIVE_STALE_MS = RUN_ACTIVITY.nativeStaleMs
    const ALGORITHM_STALE_MS = RUN_ACTIVITY.staleMs
    // v6.9.0: a phase=complete session that received tool activity or an edit
    // within this window is treated as actively resumed — surfaces in Iterate
    // as an active session, not bucketed into completed.
    const RESUME_RECENT_ACTIVITY_WINDOW_MS = 5 * 60 * 1000
    // Which sessions are running right now, from the one source (LiveSessions, Agents ISA ISC-88). A row whose
    // session has exited is never active, however recently it was touched; an open native session is active for as
    // long as its terminal is open. null when the probe itself failed: then recency alone decides, as it did before.
    let alive: Set<string> | null = null
    try { alive = aliveSessionIds() } catch { alive = null }

    const algorithms = Object.entries(sessions).filter(([slug]) => !isTestFixtureSession(slug)).map(([slug, s]: [string, any]) => {
      const phase = (s.phase || "idle").toUpperCase()
      const [doneStr, totalStr] = (s.progress || "0/0").split("/")
      const done = parseInt(doneStr) || 0
      const total = parseInt(totalStr) || 0
      const startedAt = s.started ? new Date(s.started).getTime() : Date.now()
      const updatedAtMs = s.updatedAt ? new Date(s.updatedAt).getTime() : startedAt
      const toolActivityMs = s.lastToolActivity ? new Date(s.lastToolActivity).getTime() : 0
      // Prefer lastToolActivity for live-ness — it only moves when real work happens.
      const lastActivity = Math.max(updatedAtMs, toolActivityMs)
      // v6.9.0: soften hard completeness — recently-touched complete sessions
      // are actively resumed, not terminal.
      const isRecentlyTouched = lastActivity > 0 && Date.now() - lastActivity < RESUME_RECENT_ACTIVITY_WINDOW_MS
      const isExplicitlyComplete = s.phase === "complete" && !isRecentlyTouched
      const isNativeOrStarting = phase === "NATIVE" || phase === "STARTING"
      const staleThreshold = isNativeOrStarting ? NATIVE_STALE_MS : ALGORITHM_STALE_MS
      const hasRecentToolActivity = toolActivityMs > 0 && Date.now() - toolActivityMs < RUNNING_WINDOW_MS
      // A session is stale if no tool call in the running window AND overall inactivity exceeds the soft threshold.
      // Backward compat: if lastToolActivity missing, fall back to the old updatedAt check.
      const isStale = !isExplicitlyComplete && (
        toolActivityMs > 0
          ? !hasRecentToolActivity && Date.now() - lastActivity > staleThreshold
          : Date.now() - lastActivity > staleThreshold
      )

      const criteria = Array.isArray(s.criteria)
        ? s.criteria.map((c: any) => ({
            id: c.id || "",
            description: c.description || c.text || "",
            type: c.type || "criterion",
            status: c.status || (c.done ? "completed" : "pending"),
            createdInPhase: (c.createdInPhase || "OBSERVE").toUpperCase(),
          }))
        : []

      const processAlive: boolean | undefined = alive && typeof s.sessionUUID === "string" && s.sessionUUID.length > 0 ? alive.has(s.sessionUUID) : undefined
      const recencyActive = !isExplicitlyComplete && !isStale && hasEventWithin(lastActivity, nowMs)
      const isActive = processAlive === undefined ? recencyActive : processAlive && (isNativeOrStarting ? !isExplicitlyComplete : recencyActive)
      const isOver = isExplicitlyComplete || isStale || processAlive === false
      const ratings = Array.isArray(s.ratings) ? s.ratings : []
      // Tracked = an ISA backs this row. That's the real dichotomy on the board:
      // tracked runs climb (criteria close on evidence); untracked sessions are
      // liveness-only. Replaces the retired mode/currentMode machinery.
      const tracked = typeof s.isa === "string" && s.isa.length > 0

      // Never emit a placeholder title — fall through to intent, then the slug.
      const placeholderTitle = (t: unknown) =>
        typeof t !== "string" || t.length === 0 || /^(working\.{0,3}|algorithm\s*run|starting\.{0,3})$/i.test(t)
      // intent was dropped from this chain (2026-07-20): it's a raw context
      // snippet (a dated note line leaked as a card title).
      // humanizeSlug is the honest fallback; intent renders in expanded view.
      const title = [s.sessionName, s.task]
        .find((t) => !placeholderTitle(t)) as string | undefined

      return {
        active: isActive,
        sessionId: slug,
        taskDescription: title || humanizeSlug(slug),
        currentPhase: phase,
        phaseStartedAt: lastActivity,
        algorithmStartedAt: startedAt,
        criteria,
        // Each agent's model, from its sidecar and transcript (activity-identity.ts), found by the description it was
        // spawned with; the name reads "<spawning session>::<description>". Null when it cannot be told (F41 ISC-786).
        agents: Array.isArray(s.agents)
          ? s.agents.map((a: any) => {
              const name = typeof a.name === "string" && a.name ? a.name : "Unknown"
              const cut = name.indexOf("::")
              const owner = cut > 0 ? name.slice(0, cut) : (typeof s.sessionUUID === "string" ? s.sessionUUID : "")
              const label = cut > 0 ? name.slice(cut + 2) : name
              return {
                name,
                agentType: a.agentType || "general",
                status: a.status || "completed",
                task: a.task || undefined,
                model: owner ? eventIdentity().agentModelByLabel(owner, label) : null,
              }
            })
          : [],
        model: typeof s.sessionUUID === "string" && s.sessionUUID ? eventIdentity().sessionModel(s.sessionUUID) : null,
        capabilities: Array.isArray(s.capabilities) ? s.capabilities : [],
        progress: { done, total },
        rawTask: s.task || "",
        intent: typeof s.intent === "string" && s.intent.length > 0 ? s.intent : undefined,
        criteriaParseWarning: typeof s.criteriaParseWarning === "string" ? s.criteriaParseWarning : undefined,
        iteration: s.iteration || 1,
        reworkCount: s.iteration ? s.iteration - 1 : 0,
        tracked,
        climb: climbMap.get(slug) ?? [],
        activity: s.sessionUUID ? buildActivitySummary(activityMap.get(s.sessionUUID), nowMs) : undefined,
        iscDeltas: buildIscDeltas(climbMap.get(slug), nowMs),
        ratings,
        sessionUUID: s.sessionUUID || undefined,
        ...(processAlive === undefined ? {} : { alive: processAlive }),
        ...(isOver && !isActive ? { completedAt: lastActivity } : {}),
      }
    })

    oneLiveRowPerSession(algorithms as any[])

    // Merge sessions with same sessionUUID
    const uuidMap = new Map<string, any[]>()
    for (const algo of algorithms) {
      if (!algo.sessionUUID || algo.sessionUUID === "__pulse_strip") continue
      const existing = uuidMap.get(algo.sessionUUID) || []
      existing.push(algo)
      uuidMap.set(algo.sessionUUID, existing)
    }

    const merged: any[] = []
    const mergedUUIDs = new Set<string>()
    for (const algo of algorithms) {
      if (algo.sessionUUID === "__pulse_strip") continue
      if (algo.sessionUUID && mergedUUIDs.has(algo.sessionUUID)) continue
      if (algo.sessionUUID) mergedUUIDs.add(algo.sessionUUID)

      const group = algo.sessionUUID ? uuidMap.get(algo.sessionUUID) || [algo] : [algo]
      if (group.length <= 1) {
        merged.push(algo)
        continue
      }

      const withCriteria = group.filter((g) => g.criteria?.length > 0)
      const placeholders = group.filter((g) => !g.criteria?.length)

      for (const item of withCriteria) merged.push(item)
      for (const item of placeholders) merged.push(item)
    }

    const pulseStripEntry = algorithms.find((a) => a.sessionId === "__pulse_strip")
    const pulseStrip = pulseStripEntry ? pulseStripEntry.ratings : []

    // Wave 1 (2026-05-23): rewrote the dashboard visibility filter so resumable
    // sessions don't silently disappear. The prior logic required criteria to
    // exist for stale non-active sessions to render, which evaporated every
    // native session and any algorithm session whose ISA hadn't yet emitted
    // checkbox criteria. New rules:
    //   - Active sessions always render.
    //   - Complete sessions render for 24h after completion.
    //   - Native/starting sessions render for 24h after last activity (the
    //     terminal is still open, the principal wants to see it).
    //   - Algorithm sessions render for 7 days after last activity (matches
    //     the new cleanup window in isa-utils.ts — "Resumable" cadence).
    //   - The criteria-required gate is gone. Loud presence beats silent drop.
    const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
    const filtered = merged.filter((a) => {
      if (a.active) return true
      if (a.currentPhase === "COMPLETE")
        return a.completedAt && Date.now() - a.completedAt < TWENTY_FOUR_HOURS_MS
      const lastUpdate = a.phaseStartedAt || a.algorithmStartedAt || 0
      const idleMs = Date.now() - lastUpdate
      if (a.currentPhase === "NATIVE" || a.currentPhase === "STARTING") {
        return idleMs < TWENTY_FOUR_HOURS_MS
      }
      return idleMs < SEVEN_DAYS_MS
    })

    return { algorithms: filtered, active: filtered.some((a: any) => a.active), pulseStrip }
  } catch {
    return { algorithms: [], active: false, pulseStrip: [] }
  }
}

function handleAlgorithmApi(): Response {
  // No work registry has ever been written: no session has run on this install (Pulse ISA F67).
  const unset = existsSafe(WORK_JSON_PATH) ? {} : { configured: false, reason: "No work session has run yet. Sessions and their progress appear here once you start working with your assistant." }
  return Response.json({ ...buildAlgorithmStatePayload(), ...unset })
}

/**
 * The work-registry rows /api/algorithm serves, for the Development tab (Pulse ISA F26): its title and its own
 * notion of active, plus each row's ISA from work.json made absolute. Read-only.
 */
export function devRegistryRows(): DevRegistryRow[] {
  const { algorithms } = buildAlgorithmStatePayload()
  let sessions: Record<string, any> = {}
  try {
    sessions = JSON.parse(readFileSync(WORK_JSON_PATH, "utf-8")).sessions || {}
  } catch {
    /* no registry: every row carries no ISA */
  }
  return algorithms
    .filter((a: any) => typeof a.sessionUUID === "string" && a.sessionUUID.length > 0)
    .map((a: any) => {
      const isa = sessions[a.sessionId]?.isa
      return {
        key: a.sessionId,
        sessionUUID: a.sessionUUID,
        isa: typeof isa === "string" && isa.length > 0 ? (isa.startsWith("/") ? isa : join(LIFEOS_DIR, isa)) : null,
        title: a.taskDescription,
        updatedAt: a.phaseStartedAt,
        // Live on the Native tab means the session is running (LiveSessions), not that its row was touched lately.
        active: typeof a.alive === "boolean" ? a.alive : a.active === true,
      }
    })
}

// ── /api/algorithm/stream — SSE realtime channel ──
//
// Server-sent events fan-out for work.json changes. Single shared 100ms
// mtime-poll watches work.json; on change, the current /api/algorithm
// payload is broadcast to all connected subscribers. Polling-fallback in
// the dashboard hook keeps things working when SSE is disabled.
//
// Disable via env var: LIFEOS_NO_SSE=1 (returns 503).
//
// Latency budget: file write → SSE event delivered to client ≤100ms +
// debounce + network. Beats the prior 2s polling floor by ~20x.

interface SSEAlgorithmSub {
  writer: WritableStreamDefaultWriter<Uint8Array>
  lastKeepaliveMs: number
  closed: boolean
}

const algorithmStreamSubs = new Set<SSEAlgorithmSub>()
let algorithmStreamPoller: ReturnType<typeof setInterval> | null = null
// Push trigger (2026-06-10, work-events): fs.watch on the STATE *directory* —
// never the file, because work.json is replaced by rename (watchers follow the
// inode) and work-events.jsonl can be rotated. FSEvents may coalesce or drop;
// the 100ms mtime poll below stays as the fallback, watch just makes the
// common case instant.
let algorithmStreamWatcher: FSWatcher | null = null
let lastWatchBroadcastMs = 0
let lastBroadcastMtimeMs = 0
// Wall clock of the last actual broadcast, from either path. The poller used to
// debounce on `now - lastBroadcastMtimeMs`, comparing a clock against a file
// mtime — that measures how long ago work.json was written, not how long ago we
// broadcast.
let lastBroadcastAtMs = 0
const SSE_POLL_INTERVAL_MS = 100
const SSE_KEEPALIVE_INTERVAL_MS = 25_000
const SSE_DEBOUNCE_MS = 25
const SSE_ENCODER = new TextEncoder()
const SSE_DISABLED = process.env.LIFEOS_NO_SSE === "1"

function removeAlgorithmStreamSub(sub: SSEAlgorithmSub): void {
  if (sub.closed) return
  sub.closed = true
  algorithmStreamSubs.delete(sub)
  try { sub.writer.close() } catch {}
  if (algorithmStreamSubs.size === 0 && algorithmStreamPoller) {
    clearInterval(algorithmStreamPoller)
    algorithmStreamPoller = null
  }
  if (algorithmStreamSubs.size === 0 && algorithmStreamWatcher) {
    try { algorithmStreamWatcher.close() } catch {}
    algorithmStreamWatcher = null
  }
}

function broadcastAlgorithmState(): void {
  if (algorithmStreamSubs.size === 0) return
  let frame: Uint8Array
  try {
    const payload = buildAlgorithmStatePayload()
    const json = JSON.stringify(payload)
    frame = SSE_ENCODER.encode(`event: algorithm\ndata: ${json}\n\n`)
  } catch {
    return
  }
  lastBroadcastAtMs = Date.now()
  // Fan-out — independent try/catch per subscriber so one slow consumer
  // never blocks the others.
  for (const sub of [...algorithmStreamSubs]) {
    if (sub.closed) continue
    sub.writer.write(frame).catch(() => removeAlgorithmStreamSub(sub))
    sub.lastKeepaliveMs = Date.now()
  }
}

function ensureAlgorithmStreamPoller(): void {
  if (algorithmStreamPoller) return
  // Seed mtime so we don't fire a spurious initial broadcast — subscribers
  // already receive the snapshot synchronously on connect (see handler).
  try {
    lastBroadcastMtimeMs = existsSync(WORK_JSON_PATH)
      ? statSync(WORK_JSON_PATH).mtimeMs
      : 0
  } catch { lastBroadcastMtimeMs = 0 }

  algorithmStreamPoller = setInterval(() => {
    try {
      if (algorithmStreamSubs.size === 0) return
      let mtimeMs = 0
      try {
        mtimeMs = statSync(WORK_JSON_PATH).mtimeMs
      } catch { return }
      const now = Date.now()
      // mtime change is the trigger; the wall clock is the rate limit.
      if (mtimeMs !== lastBroadcastMtimeMs && now - lastBroadcastAtMs > SSE_DEBOUNCE_MS) {
        lastBroadcastMtimeMs = mtimeMs
        broadcastAlgorithmState()
      }
      // Keepalive sweep — per-subscriber so slow ones don't drag the rest.
      for (const sub of [...algorithmStreamSubs]) {
        if (sub.closed) continue
        if (now - sub.lastKeepaliveMs > SSE_KEEPALIVE_INTERVAL_MS) {
          sub.writer.write(SSE_ENCODER.encode(": keepalive\n\n")).catch(() => removeAlgorithmStreamSub(sub))
          sub.lastKeepaliveMs = now
        }
      }
    } catch {}
  }, SSE_POLL_INTERVAL_MS)
  // Don't keep the event loop alive just for SSE polling.
  if (typeof (algorithmStreamPoller as any)?.unref === "function") {
    (algorithmStreamPoller as any).unref()
  }

  // Push path: broadcast the moment a registry write lands instead of waiting
  // for the next poll tick. Filename filter keeps busy STATE-dir neighbors
  // (caches, kitty-env) from triggering spurious payload rebuilds.
  if (!algorithmStreamWatcher) {
    try {
      algorithmStreamWatcher = watch(join(MEMORY_DIR, "STATE"), (_event, filename) => {
        try {
          if (filename !== "work.json" && filename !== "work-events.jsonl") return
          if (algorithmStreamSubs.size === 0) return
          const now = Date.now()
          if (now - lastWatchBroadcastMs < SSE_DEBOUNCE_MS) return
          lastWatchBroadcastMs = now
          try { lastBroadcastMtimeMs = statSync(WORK_JSON_PATH).mtimeMs } catch {}
          broadcastAlgorithmState()
        } catch {}
      })
      if (typeof (algorithmStreamWatcher as any)?.unref === "function") {
        (algorithmStreamWatcher as any).unref()
      }
    } catch {
      algorithmStreamWatcher = null // watch unavailable — poll fallback carries it
    }
  }
}

function handleAlgorithmStreamApi(req: Request): Response {
  if (SSE_DISABLED) {
    return new Response("SSE disabled via LIFEOS_NO_SSE=1", { status: 503 })
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const writer: WritableStreamDefaultWriter<Uint8Array> = {
        async write(chunk: Uint8Array) {
          try { controller.enqueue(chunk) } catch { throw new Error("stream closed") }
        },
        async close() { try { controller.close() } catch {} },
        async abort(reason?: any) { try { controller.error(reason) } catch {} },
        get closed() { return Promise.resolve() },
        get desiredSize() { return controller.desiredSize ?? 0 },
        get ready() { return Promise.resolve() },
        releaseLock() {},
      } as unknown as WritableStreamDefaultWriter<Uint8Array>

      const sub: SSEAlgorithmSub = {
        writer,
        lastKeepaliveMs: Date.now(),
        closed: false,
      }
      algorithmStreamSubs.add(sub)
      ensureAlgorithmStreamPoller()

      // Send initial snapshot synchronously so the dashboard renders
      // immediately on connect, no waiting for the next change.
      try {
        const payload = buildAlgorithmStatePayload()
        const json = JSON.stringify(payload)
        controller.enqueue(SSE_ENCODER.encode(`event: algorithm\ndata: ${json}\n\n`))
      } catch {}

      // Wire client disconnect → remove subscriber.
      const signal = req.signal
      if (signal) {
        if (signal.aborted) removeAlgorithmStreamSub(sub)
        else signal.addEventListener("abort", () => removeAlgorithmStreamSub(sub))
      }
    },
    cancel() {
      // Stream was cancelled (client disconnected) — already handled by abort.
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no", // disable proxy buffering
    },
  })
}

// ── /api/agents ──

function handleAgentsApi(): Response {
  return Response.json({ events: readJsonlTail(SUBAGENT_EVENTS_PATH, 100).reverse() })
}

// ── /api/events/recent ──

function handleEventsRecentApi(): Response {
  const voiceEvents = readJsonlTail(VOICE_EVENTS_PATH, 50).map((e) => ({
    ...e,
    source: "voice",
    type: e.event || e.type || "voice",
  }))
  const toolFailures = readJsonlTail(TOOL_FAILURES_PATH, 100).map((e) => ({
    ...e,
    source: "tool-failure",
    type: e.event || e.type || "tool-failure",
  }))
  const subagentEvents = readJsonlTail(SUBAGENT_EVENTS_PATH, 50).map((e) => ({
    ...e,
    source: "subagent",
    type: e.event || e.type || "subagent",
  }))
  // F41: 400 calls, not 100, so every agent in the window has marks to draw; each event is then credited to its author.
  const toolActivity = readJsonlTail(TOOL_ACTIVITY_PATH, 400).map((e) => ({
    ...e,
    source: "tool-activity",
    type: e.event || e.type || "tool_use",
  }))

  const all = [...voiceEvents, ...toolFailures, ...subagentEvents, ...toolActivity]
  all.sort((a, b) => {
    const ta = new Date(a.timestamp || 0).getTime()
    const tb = new Date(b.timestamp || 0).getTime()
    return tb - ta
  })

  const packed = packActors(attributeEvents(all.slice(0, 600), eventIdentity()))
  // An install whose hooks have never written any of the four logs has never run a session: the activity source was
  // never set up, said beside the empty body (Pulse ISA F67). A log that exists and is empty is set up and quiet.
  return Response.json(activityNeverStarted(ACTIVITY_LOGS) ? { ...packed, configured: false, reason: ACTIVITY_UNSET_REASON } : packed)
}

const ACTIVITY_LOGS = [VOICE_EVENTS_PATH, TOOL_FAILURES_PATH, SUBAGENT_EVENTS_PATH, TOOL_ACTIVITY_PATH]
const ACTIVITY_UNSET_REASON = "No session activity has been recorded yet. It fills in as you work with your assistant."

/** True when none of the activity logs exists: no session has ever run on this install. */
export function activityNeverStarted(logs: readonly string[]): boolean {
  return logs.every((p) => !existsSafe(p))
}

// The session titles the work registry holds, read at most every 10 s (the registry reader walks work.json).
let sessionTitles: { at: number; byId: Map<string, string> } | null = null
function registryTitle(sessionId: string): string | null {
  if (!sessionTitles || Date.now() - sessionTitles.at > 10_000) {
    const newest = new Map<string, { at: number; title: string }>()
    try {
      for (const r of devRegistryRows()) {
        const t = typeof r.title === "string" ? r.title.trim() : ""
        const seen = newest.get(r.sessionUUID)
        if (t && (!seen || r.updatedAt > seen.at)) newest.set(r.sessionUUID, { at: r.updatedAt, title: t })
      }
    } catch {
      /* no registry: sessions are named by their id */
    }
    sessionTitles = { at: Date.now(), byId: new Map([...newest].map(([k, v]) => [k, v.title])) }
  }
  return sessionTitles.byId.get(sessionId) ?? null
}

let identity: ReturnType<typeof fsIdentity> | null = null
function eventIdentity() {
  identity ??= fsIdentity({ registryTitle, projectsDir: join(claudeDirFor(process.env, HOME), "projects") })
  return identity
}

// ── /api/capabilities ──
//
// Capability telemetry for the agents page strip: which harness capabilities
// are in use — skills, agent dispatches, parallel bursts, orchestrator
// (Workflow), MCP tools, web tools — parsed from existing hook-written JSONL.
// Zero inference, zero tokens; bounded byte-tail reads only.

const CAPABILITY_WINDOWS_MIN = [60, 360, 1440]

function handleCapabilitiesApi(searchParams: URLSearchParams): Response {
  const requested = parseInt(searchParams.get("window") ?? "60", 10)
  const windowMin = CAPABILITY_WINDOWS_MIN.includes(requested) ? requested : 60
  const cutoff = Date.now() - windowMin * 60_000

  // Tail size scales with window; even 16MB parses in well under 500ms in Bun.
  const maxBytes = windowMin <= 60 ? 4_000_000 : windowMin <= 360 ? 10_000_000 : 20_000_000
  const activity = readJsonlByteTail(TOOL_ACTIVITY_PATH, maxBytes).filter((e) => {
    if (e.event !== "tool_use" || !e.tool_name) return false
    const t = new Date(e.timestamp || 0).getTime()
    return t >= cutoff
  })
  const oldestParsed = activity.length > 0 ? activity[0].timestamp : null

  const subagents = readJsonlByteTail(SUBAGENT_EVENTS_PATH, 500_000).filter((e) => {
    if (e.event !== "subagent_start") return false
    return new Date(e.timestamp || 0).getTime() >= cutoff
  })

  // ── Aggregate ──
  const skills: Record<string, number> = {}
  const mcpServers: Record<string, number> = {}
  const toolCounts: Record<string, number> = {}
  const agentModels: Record<string, number> = {}
  const agentTypes: Record<string, number> = {}
  const sessions = new Set<string>()
  let agentDispatches = 0
  let workflowRuns = 0
  let sendMessages = 0
  let toolSearches = 0
  let webSearches = 0
  let webFetches = 0

  // Recency per capability (ms epoch) — lets the strip order chips by what
  // fired last and pulse the fresh ones (dynamic-strip pass).
  const lastUsed: Record<string, number> = {}
  const touch = (key: string, ts: number) => {
    if (ts > (lastUsed[key] ?? 0)) lastUsed[key] = ts
  }

  // Tool-call volume over the window, bucketed for the strip's sparkline.
  const SERIES_BUCKETS = 30
  const bucketMs = (windowMin * 60_000) / SERIES_BUCKETS
  const series = new Array<number>(SERIES_BUCKETS).fill(0)

  for (const e of activity) {
    sessions.add(e.session_id ?? "unknown")
    toolCounts[e.tool_name] = (toolCounts[e.tool_name] ?? 0) + 1

    const ts = new Date(e.timestamp || 0).getTime()
    touch("tool_call", ts)
    const bucket = Math.min(SERIES_BUCKETS - 1, Math.max(0, Math.floor((ts - cutoff) / bucketMs)))
    series[bucket]++

    if (e.tool_name === "Skill") {
      let name = "unknown"
      try {
        name = JSON.parse(e.tool_input_preview)?.skill ?? "unknown"
      } catch {
        const m = /"skill"\s*:\s*"([^"]+)"/.exec(e.tool_input_preview ?? "")
        if (m) name = m[1]
      }
      skills[name] = (skills[name] ?? 0) + 1
      touch("skills", ts)
    } else if (e.tool_name === "Agent") {
      agentDispatches++
      touch("agents", ts)
    } else if (e.tool_name === "Workflow") {
      workflowRuns++
      touch("workflow", ts)
    } else if (e.tool_name === "SendMessage") {
      sendMessages++
      touch("send_messages", ts)
    } else if (e.tool_name === "ToolSearch") {
      toolSearches++
    } else if (e.tool_name === "WebSearch") {
      webSearches++
      touch("web", ts)
    } else if (e.tool_name === "WebFetch") {
      webFetches++
      touch("web", ts)
    } else if (e.tool_name.startsWith("mcp__")) {
      const server = e.tool_name.split("__")[1] ?? "unknown"
      mcpServers[server] = (mcpServers[server] ?? 0) + 1
      touch("mcp", ts)
    }
  }

  for (const s of subagents) {
    if (s.subagent_model) agentModels[s.subagent_model] = (agentModels[s.subagent_model] ?? 0) + 1
    if (s.subagent_type) agentTypes[s.subagent_type] = (agentTypes[s.subagent_type] ?? 0) + 1
  }

  // ── Parallel bursts ──
  // Heuristic (1s log resolution): ≥2 tool calls stamped the same second in
  // one session = a parallel burst. Multi-Agent same-second = agent fan-out.
  const bySecond = new Map<string, { count: number; agents: number }>()
  for (const e of activity) {
    const key = `${e.session_id}|${e.timestamp}`
    const slot = bySecond.get(key) ?? { count: 0, agents: 0 }
    slot.count++
    if (e.tool_name === "Agent") slot.agents++
    bySecond.set(key, slot)
  }
  let parallelBursts = 0
  let maxBurstWidth = 0
  let agentFanouts = 0
  let maxAgentFanout = 0
  for (const slot of bySecond.values()) {
    if (slot.count >= 2) {
      parallelBursts++
      if (slot.count > maxBurstWidth) maxBurstWidth = slot.count
    }
    if (slot.agents >= 2) {
      agentFanouts++
      if (slot.agents > maxAgentFanout) maxAgentFanout = slot.agents
    }
  }

  const topSkills = Object.entries(skills)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count }))
  const topTools = Object.entries(toolCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([name, count]) => ({ name, count }))

  return Response.json({
    // No activity log was ever written: no session has run here (Pulse ISA F67).
    ...(activityNeverStarted(ACTIVITY_LOGS) ? { configured: false, reason: ACTIVITY_UNSET_REASON } : {}),
    generated_at: new Date().toISOString(),
    window_minutes: windowMin,
    oldest_event_parsed: oldestParsed,
    totals: {
      tool_calls: activity.length,
      sessions: sessions.size,
      skills: topSkills.reduce((s, x) => s + x.count, 0),
      agent_dispatches: agentDispatches,
      workflow_runs: workflowRuns,
      send_messages: sendMessages,
      tool_searches: toolSearches,
      web_searches: webSearches,
      web_fetches: webFetches,
    },
    skills: topSkills,
    agents: {
      dispatches: agentDispatches,
      models: agentModels,
      types: agentTypes,
      fanouts: agentFanouts,
      max_fanout: maxAgentFanout,
    },
    parallel: { bursts: parallelBursts, max_width: maxBurstWidth },
    mcp: Object.entries(mcpServers).map(([server, count]) => ({ server, count })),
    tools: topTools,
    last_used: lastUsed,
    series: { buckets: series, bucket_minutes: windowMin / SERIES_BUCKETS },
  })
}

// ── /api/observability/voice-events ──

function handleVoiceEventsApi(): Response {
  return Response.json(eventLogAnswer(VOICE_EVENTS_PATH, "No voice notification has been sent yet. They are logged here once your assistant speaks."))
}

/**
 * One activity log's newest 100 events, newest first, as an object (Pulse ISA F67): a log the hooks never wrote says
 * so in `configured: false` beside the empty list, and one that exists and is empty is set up and quiet.
 */
function eventLogAnswer(path: string, unsetReason: string): { events: any[]; configured?: false; reason?: string } {
  const events = readJsonlTail(path, 100).reverse()
  return existsSafe(path) ? { events } : { events, configured: false, reason: unsetReason }
}

// ── /api/observability/tool-failures ──

function handleToolFailuresApi(): Response {
  return Response.json(eventLogAnswer(TOOL_FAILURES_PATH, "No tool failure has been logged yet. Failed tool calls are listed here once sessions run."))
}

// ── /api/novelty ──

function handleNoveltyApi(): Response {
  try {
    if (!existsSync(NOVELTY_STATE_PATH)) {
      return Response.json({ runs: [] })
    }
    const data = JSON.parse(readFileSync(NOVELTY_STATE_PATH, "utf-8"))
    return Response.json(data)
  } catch {
    return Response.json({ runs: [] })
  }
}

// ── /api/security ──
//
// Since 2026-10-24 the security system is three layers, and no LifeOS hook reads a tool call:
// L1. Constitutional Security Protocol in CONSTITUTION.md
// L2. Native Claude Code permissions.deny / ask in settings.json, locked by managed settings
// L3. Git pre-commit / pre-push hooks and the subagent Seatbelt
// (See LIFEOS/DOCUMENTATION/Security/README.md for the full model.)
//
// This API surfaces the three layers and the native deny list. It has no `hooks` field: no LifeOS
// hook reads a tool call, and the old list was always empty (Pulse ISA ISC-58).
// The legacy PATTERNS.yaml + SECURITY_RULES.md + inspector pipeline are gone.

function handleSecurityApi(): Response {
  let denyList: string[] = []
  try {
    if (existsSync(SETTINGS_PATH)) {
      const settings = JSON.parse(readFileSync(SETTINGS_PATH, "utf-8"))
      denyList = settings.permissions?.deny ?? []
    }
  } catch (e) {
    console.error("[Observability] Failed to read settings.json for security:", e)
  }

  return Response.json({
    model: "minimal-v1",
    description:
      "Three-layer defense: the Security Protocol the model reads (system prompt), native permissions.deny and ask (settings.json, locked by managed settings), and git pre-commit / pre-push hooks plus the subagent Seatbelt. No LifeOS hook reads a tool call. See LIFEOS/DOCUMENTATION/Security/README.md.",
    denyList,
  })
}

// ── GET /api/security/attack-surface ──
//
// PRIVATE. Surfaces the Workflows infra-security scan: the continuously-discovered attack surface
// (curated + machine-discovered sites + worker origins) and the latest scan findings. Reads
// the local discovery snapshot (token-free) plus the last scan report. All principal-specific
// values (bearer token, worker subdomain) are read at RUNTIME from the local Workflows config, so
// no hostname or token is baked into this SYSTEM file, and the static export ships the page
// shell only — none of this real inventory/findings lands in a release.
const ATTACK_SURFACE_SNAPSHOT = join(
  HOME, ".config", "LIFEOS", "USER", "CUSTOMIZATIONS", "WORKFLOWS", "Shared", "attack-surface.snapshot.json",
)
const WORKFLOWS_CONFIG_PATH = workflowsConfigPath(HOME)

function readWorkflowsConfigValue(key: string): string {
  try {
    if (!existsSync(WORKFLOWS_CONFIG_PATH)) return ""
    const line = readFileSync(WORKFLOWS_CONFIG_PATH, "utf-8").split("\n").find((l) => l.startsWith(`${key}:`))
    return line ? line.slice(key.length + 1).trim().replace(/^["']|["']$/g, "") : ""
  } catch {
    return ""
  }
}

// The discovery sync's workflow name and the scanner's schedule are install facts read from the Workflows config
// (`attack_surface_workflow`, `scan_schedule`); these are the names and cadence the shipped scanner uses.
const DEFAULT_ATTACK_SURFACE_SYNC_WORKFLOW = "attacksurfacesync"
const DEFAULT_SCAN_SCHEDULE = "0 * * * * — hourly (UTC)"
// Under the install root's LIFEOS tree, $HOME/.claude/LIFEOS on a default install (public PR #3156, @photomohsen).
const WORKFLOWS_DIR = join(LIFEOS_DIR, "USER", "WORKFLOWS")

/** Formats daily schedules, such as `0 0,6,12,18 * * *` as `4×/day at 00:00, 06:00, 12:00, 18:00`. Other shapes stay as raw cron. */
export function describeCron(cron: string): string {
  const m = cron.trim().match(/^(\d{1,2}) (\d{1,2}(?:,\d{1,2})*) \* \* \*$/)
  if (!m) return `cron ${cron.trim()}`
  const minute = m[1].padStart(2, "0")
  const hours = m[2].split(",").map((h) => `${h.padStart(2, "0")}:${minute}`)
  return hours.length === 1 ? `daily at ${hours[0]}` : `${hours.length}×/day at ${hours.join(", ")}`
}

/**
 * The discovery sync's schedule, read from its Workflows definition (`<name>.workflow.yaml`, the first
 * `type: schedule` trigger), never from a launchd label: the job moved into Workflows on 2026-10-22 and
 * the old "com.lifeos.attacksurfacesync — not installed" text read a plist that no longer exists (Pulse ISA ISC-58).
 */
export function readWorkflowSchedule(workflowsDir: string, name: string): { cron: string; timezone: string | null; label: string } | null {
  const path = join(workflowsDir, `${name}.workflow.yaml`)
  if (!existsSync(path)) return null
  let inSchedule = false
  let cron = ""
  let timezone: string | null = null
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const trig = line.match(/^\s*-\s*type:\s*(\S+)/)
    if (trig) {
      if (inSchedule && cron) break
      inSchedule = trig[1] === "schedule"
      continue
    }
    if (/^\S/.test(line)) { if (inSchedule && cron) break; inSchedule = false; continue }
    if (!inSchedule) continue
    const c = line.match(/^\s+cron:\s*(.+?)\s*$/)
    if (c) cron = c[1].replace(/^["']|["']$/g, "")
    const tz = line.match(/^\s+timezone:\s*(.+?)\s*$/)
    if (tz) timezone = tz[1].replace(/^["']|["']$/g, "")
  }
  if (!cron) return null
  return { cron, timezone, label: `${describeCron(cron)}${timezone ? ` (${timezone})` : ""}` }
}

/** Runs `compute` at most once per `ttlMs`; concurrent callers share the in-flight call. Pure of I/O itself. */
export function ttlMemo<T>(compute: () => Promise<T>, ttlMs: number, now: () => number = Date.now): () => Promise<T> {
  let hit: { at: number; value: T } | null = null
  let inflight: Promise<T> | null = null
  return async () => {
    if (hit && now() - hit.at < ttlMs) return hit.value
    if (inflight) return inflight
    inflight = compute().then((value) => { hit = { at: now(), value }; return value }).finally(() => { inflight = null })
    return inflight
  }
}

const ATTACK_SURFACE_TTL_MS = 60_000
const attackSurfaceCached = ttlMemo(async () => {
  const res = await computeAttackSurface()
  return { status: res.status, body: await res.json() as unknown }
}, ATTACK_SURFACE_TTL_MS)

async function handleAttackSurfaceApi(): Promise<Response> {
  const { status, body } = await attackSurfaceCached()
  return Response.json(body, { status })
}

async function computeAttackSurface(): Promise<Response> {
  let inventory: unknown = null
  try {
    if (existsSync(ATTACK_SURFACE_SNAPSHOT)) {
      const s = JSON.parse(readFileSync(ATTACK_SURFACE_SNAPSHOT, "utf-8"))
      inventory = {
        lastSync: s.generatedAt ?? null,
        curated: s.curatedCount ?? null,
        discovered: s.discoveredCount ?? null,
        dnsHosts: s.dnsHostCount ?? null,
        workerOrigins: s.workerOriginCount ?? null,
        targets: Array.isArray(s.discovered) ? s.discovered : [],
      }
    }
  } catch (e) {
    console.error("[Observability] attack-surface snapshot read failed:", e)
  }

  let scan: unknown = null
  try {
    const token = readWorkflowsConfigValue("auth_token")
    const subdomain = readWorkflowsConfigValue("subdomain")
    if (token && subdomain) {
      // Worker NAME is an install-private fact — read from config, never
      // hardcoded here. Generic default, not this install's.
      const securityWorker = readWorkflowsConfigValue("security_worker") || "infra-security"
      const reportUrl = `https://${securityWorker}.${subdomain}.workers.dev/report`
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 6000)
      const resp = await fetch(reportUrl, {
        headers: { Authorization: `Bearer ${token}` },
        signal: ctrl.signal,
      }).finally(() => clearTimeout(timer))
      if (resp.ok) {
        const report = (await resp.json()) as { checks?: unknown[]; summary?: unknown; timestamp?: string }
        const checks = (report.checks ?? []) as Array<{ status: string; severity: string; target: string; category: string; check: string; evidence: string }>
        const bySeverity: Record<string, Array<{ target: string; category: string; check: string; evidence: string }>> = { critical: [], high: [], medium: [], low: [] }
        for (const f of checks.filter((c) => c.status === "fail")) {
          ;(bySeverity[f.severity] ??= []).push({ target: f.target, category: f.category, check: f.check, evidence: f.evidence })
        }
        scan = {
          timestamp: report.timestamp ?? null,
          summary: report.summary ?? null,
          targetsScanned: new Set(checks.map((c) => c.target)).size,
          findingCounts: { critical: bySeverity.critical.length, high: bySeverity.high.length, medium: bySeverity.medium.length, low: bySeverity.low.length },
          findings: bySeverity,
        }
      }
    }
  } catch (e) {
    console.error("[Observability] attack-surface report fetch failed:", e)
  }

  // Discovery is an OPTIONAL per-install sync job: its definition is not part of the
  // release payload, so reporting it unconditionally would tell every install it has
  // a service it does not. The definition is looked up below and reported as found or absent.
  // Nothing configured on this install — no snapshot on disk AND no live scan
  // source. Answer 200 { configured: false, reason } so the page draws its set-up
  // state, never a zero-findings dashboard: "Critical 0 / High 0" would be a false
  // security assurance on an install that never scanned anything, and a 404 would
  // read as a failed source rather than one that was never set up.
  if (inventory === null && scan === null) {
    return Response.json(
      { configured: false, reason: "No attack-surface snapshot and no Workflows scanner configured on this install." },
    )
  }

  const syncWorkflow = readWorkflowsConfigValue("attack_surface_workflow") || DEFAULT_ATTACK_SURFACE_SYNC_WORKFLOW
  const sync = readWorkflowSchedule(WORKFLOWS_DIR, syncWorkflow)
  return Response.json({
    schedule: readWorkflowsConfigValue("scan_schedule") || DEFAULT_SCAN_SCHEDULE,
    discovery: sync
      ? `${syncWorkflow} workflow — ${sync.label}`
      : `${syncWorkflow} workflow — no definition on this install (optional discovery sync); inventory below is whatever was last written`,
    discoverySchedule: sync ? { cron: sync.cron, timezone: sync.timezone } : null,
    inventory,
    scan,
  })
}

// ── POST /api/security/patterns + /rules — DEPRECATED ──
//
// PATTERNS.yaml and SECURITY_RULES.md were removed when the security system
// was simplified. These endpoints return HTTP 410 Gone for any caller still
// referencing them. To change deny rules, edit settings.json directly.

async function handleSecurityPatternsMutation(_req: Request): Promise<Response> {
  return Response.json(
    { error: "PATTERNS.yaml removed in security simplification. Edit settings.json permissions.deny instead." },
    { status: 410 },
  )
}

async function handleSecurityRulesMutation(_req: Request): Promise<Response> {
  return Response.json(
    { error: "SECURITY_RULES.md removed in security simplification. The model is the security boundary; see LIFEOS/DOCUMENTATION/Security/README.md." },
    { status: 410 },
  )
}

// The /api/knowledge routes (GET list, GET note, PUT note) were removed; no caller existed.


function parseFrontmatter(content: string): Record<string, string | string[]> {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return {}
  const result: Record<string, string | string[]> = {}
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":")
    if (idx === -1) continue
    const key = line.substring(0, idx).trim()
    let value = line.substring(idx + 1).trim()
    if (key.startsWith(" ") || !key) continue
    // Handle arrays like [tag1, tag2]
    if (value.startsWith("[") && value.endsWith("]")) {
      result[key] = value.slice(1, -1).split(",").map(s => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
    } else {
      result[key] = value.replace(/^["']|["']$/g, "")
    }
  }
  return result
}

// A USER markdown file whose frontmatter says `provenance: template` is the
// shipped scaffold, not captured data. Every reader that turns a USER file
// into a number checks this first, so a fresh install renders "not captured"
// instead of the sample's Energy 5/10 / Mood 8.
export function isTemplate(content: string): boolean {
  const fm = parseFrontmatter(content)
  if (fm.provenance !== "template") return false
  const by = fm.last_updated_by
  if (by && by !== "bootstrap-template") return false
  const reviewer = fm.last_reviewed_by
  if (typeof reviewer !== "string" || !reviewer || reviewer === "bootstrap-template") return true

  // A legacy review of the SNAPSHOT scaffold leaves its sample lines in place.
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
  return /^\s*>\s*(?:🎯\s*)?SAMPLE TEMPLATE\b/m.test(body) || /\(sample\)/i.test(body)
}

// ── Never set up (Pulse ISA F67) ──
//
// A USER-file source is never set up when its files are absent or hold only what the release shipped: a file whose own
// frontmatter says it is the bootstrap template (isTemplate), or one whose every data row is a placeholder. The
// placeholder test is the shared one (lib/scaffold.ts scaffoldOnly); the scaffolds also write the marker inside a row
// ("— $X balance (sample)", "Dr. Sample Provider (sample)"), so a row carrying "(sample" anywhere is handed to it led by
// the marker. A file the reader emptied is set up and empty: it is theirs, and no sample stands in for it.

/** The data rows of a markdown file: its bullet items and its table body rows, without list, pipe or bold marks. */
export function userFileRows(content: string): string[] {
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
  const lines = body.split("\n").map((l) => l.trim())
  const isSeparator = (l: string) => /^\|[\s:|-]*-[\s:|-]*\|?$/.test(l)
  const rows: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (/^[-*]\s+\S/.test(l)) rows.push(l.replace(/^[-*]\s+/, "").replace(/\*\*/g, "").trim())
    else if (l.startsWith("|") && !isSeparator(l) && !isSeparator(lines[i + 1] ?? "")) {
      rows.push(l.split("|").map((c) => c.replace(/\*\*/g, "").trim()).filter(Boolean).join(" | "))
    }
  }
  return rows.filter((r) => r.length > 0)
}

const placeholderLed = (row: string): string => (/\(sample\b/i.test(row) ? `(sample) ${row}` : row)

/** True when one USER file was never set up: null (absent), the shipped template by its frontmatter, or placeholders only. */
export function userFileNeverSetUp(content: string | null): boolean {
  if (content === null) return scaffoldOnly(null)
  if (isTemplate(content)) return true
  return scaffoldOnly(userFileRows(content).map(placeholderLed))
}

/** A USER file's text, or null when it is absent. */
function readUserFile(path: string): string | null {
  if (!existsSafe(path)) return null
  try { return readFileSync(path, "utf-8") } catch { return null }
}

/** True when every markdown file in a USER folder (its README aside) was never set up; an absent or empty folder too. */
export function userDirNeverSetUp(dir: string): boolean {
  if (!existsSafe(dir)) return true
  let names: string[]
  try { names = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md") } catch { return false }
  return names.every((f) => userFileNeverSetUp(readUserFile(join(dir, f))))
}

// Memory Graph — serves MEMORY/GRAPH/graph.json (built by LIFEOS/TOOLS/MemoryGraph.ts)
// shaped for the KnowledgeGraph D3 component: category = community id, backlinkCount = degree.
// Colored/clustered by DISCOVERED community (not domain), sized by degree — all silos.
/**
 * The Cortex graph. `redact` is the showcase view (/memory/graph?redact=1, Pulse ISA ISC-73): every id, title and silo
 * becomes its type code and tags keep only the theme tags, done here, before the answer leaves, so a recorded or streamed
 * showcase never carries a real name in its payload (rc review, 2026-12-07: the page used to redact after the full load).
 */
function handleMemoryGraphApi(redact = false): Response {
  try {
    const graphPath = join(MEMORY_DIR, "GRAPH", "graph.json")
    if (!existsSync(graphPath)) {
      return Response.json({ nodes: [], edges: [], communities: [], built: null, note: "run: bun LIFEOS/TOOLS/MemoryGraph.ts build --all", configured: false, reason: "The knowledge graph has not been built yet. It is built from your memory notes once there are some." })
    }
    const g = JSON.parse(readFileSync(graphPath, "utf-8")) as {
      generated: string; nodeCount: number; edgeCount: number
      nodes: Array<{ id: string; silo: string; type: string; title: string; community: number; pagerank: number; degree: number; tags: string[] }>
      edges: Array<{ from: string; to: string; weight: number; kind: string }>
    }
    // Themes = tag frequencies. Tags are curated human vocabulary, so they make
    // legible clusters; the discovered communities were statistical accidents
    // labeled by one member's title, which confused readers.
    const tagCounts = new Map<string, number>()
    for (const n of g.nodes) {
      for (const t of n.tags ?? []) {
        const tag = t.toLowerCase().trim()
        if (!tag || tag.length < 2 || tag === "untagged") continue
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
      }
    }
    const themes = [...tagCounts.entries()]
      .filter(([, c]) => c >= 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 48)
      .map(([tag, count]) => ({ tag, count }))
    const nodes = g.nodes.map((n) => ({
      id: n.id, title: n.title, category: n.type,
      backlinkCount: n.degree, silo: n.silo, type: n.type,
      tags: (n.tags ?? []).slice(0, 8), pagerank: n.pagerank,
    }))
    const edges = g.edges.map((e) => ({ source: e.from, target: e.to, kind: e.kind }))
    const graph = { nodes, edges, themes, built: g.generated, nodeCount: g.nodeCount, edgeCount: g.edgeCount }
    return Response.json(redact ? redactGraph(graph as MemGraph) : graph)
  } catch (e) {
    return Response.json({ error: String(e), nodes: [], edges: [], communities: [] }, { status: 500 })
  }
}

// ════════════════════════════════════════
// Life Dashboard APIs (/api/life/*)
// ════════════════════════════════════════

const USER_DIR = join(LIFEOS_DIR, "USER")
const TELOS_DIR = join(USER_DIR, "TELOS")
// Post-2026-05-01 USER/ restructure: HEALTH and FINANCES live under TELOS/;
// BUSINESS data lives under WORK/YOUR_COMPANIES/; PROJECTS flattened to a top-level file.
const HEALTH_DIR = join(USER_DIR, "HEALTH")
const FINANCES_DIR = join(USER_DIR, "FINANCES")
const BUSINESS_DIR = join(USER_DIR, "WORK", "YOUR_COMPANIES")
const PROJECTS_FILE = join(USER_DIR, "PROJECTS.md")
// TELOS.md is the canonical single source of truth (consolidated 2026-05-01).
// Legacy per-section filenames preserved for back-compat in case any installs
// still have them as separate files.
const TELOS_FILE_ALLOWLIST = new Set<string>([
  "TELOS.md",
  "MISSION.md", "GOALS.md", "PROBLEMS.md", "STRATEGIES.md", "CHALLENGES.md",
  "NARRATIVES.md", "BELIEFS.md", "WISDOM.md", "STATUS.md", "PROJECTS.md",
  "METRICS.md", "TEAM.md", "BUDGET.md", "MODELS.md", "PREDICTIONS.md",
  "FRAMES.md", "WRONG.md", "LEARNED.md", "IDEAS.md", "AUTHORS.md",
  "BOOKS.md", "MOVIES.md", "TRAUMAS.md", "SPARKS.md",
])

function readMd(path: string): string {
  try { return existsSync(path) ? readFileSync(path, "utf-8") : "" } catch { return "" }
}

function validateTelosFileName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "name must be a string" }
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..")) return { ok: false, error: "invalid path" }
  if (!raw.endsWith(".md")) return { ok: false, error: "must end with .md" }
  if (!TELOS_FILE_ALLOWLIST.has(raw)) return { ok: false, error: "not an allowed TELOS file" }
  return { ok: true, name: raw }
}

// Load a YAML file; return null on missing or parse failure so callers can
// degrade gracefully when a file is absent.
function loadYaml<T = any>(path: string): T | null {
  try {
    if (!existsSync(path)) return null
    const raw = readFileSync(path, "utf-8")
    return YAML.parse(raw) as T
  } catch (err) {
    console.error(`[finances] YAML parse failed: ${path}`, err)
    return null
  }
}

interface VendorYaml {
  id: string
  name?: string
  scope: "business" | "personal" | "mixed"
  cadence: "monthly" | "annual" | "quarterly" | "one_time" | "variable"
  source: "collector" | "manual" | "stripe" | "webhook"
  collector?: string
  manual_monthly_usd?: number
  manual_annual_usd?: number
  tags?: string[]
  notes?: string
  business_share?: number // 0..1; for mixed vendors, share of cost attributed to business
}

interface ObligationYaml {
  id: string
  name?: string
  // Same union as VendorYaml: an obligation the user marks business-paid must
  // survive normalization as such, so this can't be the literal "personal".
  scope: "business" | "personal" | "mixed"
  cadence: "monthly" | "annual" | "quarterly" | "one_time" | "variable"
  amount_usd: number
  category: string
  notes?: string
}

interface CollectorEntry {
  vendor: string
  month: string // "YYYY-MM"
  cost_usd: number
  captured_at: string
  source: string
  scope?: string
}

// Read vendor-costs.jsonl and return the most recent monthly entry per vendor
// within the last 35 days. Missing file = empty map (collectors not wired yet).
interface SpendAggregate {
  merchant: string
  display: string
  tags: string[]
  scope: "business"|"personal"|"mixed"
  accounts: string[]
  transaction_count: number
  charge_count: number
  credit_count: number
  gross_charges_usd: number
  gross_credits_usd: number
  net_usd: number
  first_seen: string
  last_seen: string
  active_months: number
  cadence: "monthly_recurring"|"annual_subscription"|"observed_one_month"|"one_time"
  confidence?: "high"|"medium"|"low"
  monthly_avg_usd: number
  annualized_usd: number
  observed_total_usd?: number
  observation_window_days?: number
  samples?: Array<{ date: string; amount: number; raw: string }>
}

interface SpendAggregateBundle {
  generated_at: string | null
  records: SpendAggregate[]
}

// Reads MEMORY/OBSERVABILITY/statement-spend.jsonl produced by the statement
// analyzer in the finances tools. First line is the header
// (schema, generated_at, record_count, sources); subsequent lines are
// one JSON record per normalized merchant. Returns empty bundle if the
// file is missing — the analyzer hasn't been run yet.
function readStatementSpendJsonl(): SpendAggregateBundle {
  const path = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "statement-spend.jsonl")
  if (!existsSync(path)) return { generated_at: null, records: [] }
  try {
    const lines = readFileSync(path, "utf-8").split("\n").filter(Boolean)
    if (lines.length === 0) return { generated_at: null, records: [] }
    let generated_at: string | null = null
    const records: SpendAggregate[] = []
    for (let i = 0; i < lines.length; i++) {
      try {
        const obj = JSON.parse(lines[i])
        if (i === 0 && obj?.schema === "pulse.statement_spend.v1") {
          generated_at = obj.generated_at ?? null
          continue
        }
        if (typeof obj?.merchant === "string") records.push(obj as SpendAggregate)
      } catch { /* skip malformed */ }
    }
    return { generated_at, records }
  } catch {
    return { generated_at: null, records: [] }
  }
}

interface SpendInsightLine {
  display: string
  monthly_usd: number
  annual_usd: number
  current_monthly_usd?: number
  lapsed?: boolean
  observed_usd: number
  cadence: string
  confidence: "high"|"medium"|"low"
  scope: string
  tags: string[]
  active_months: number
  charge_count: number
  last_seen: string
}

function toInsightLine(r: SpendAggregate): SpendInsightLine {
  return {
    display: r.display,
    monthly_usd: r.monthly_avg_usd,
    annual_usd: r.annualized_usd,
    current_monthly_usd: (r as { current_monthly_usd?: number }).current_monthly_usd ?? 0,
    lapsed: (r as { lapsed?: boolean }).lapsed ?? false,
    observed_usd: r.observed_total_usd ?? r.net_usd,
    cadence: r.cadence,
    confidence: r.confidence ?? "medium",
    scope: r.scope,
    tags: r.tags,
    active_months: r.active_months,
    charge_count: r.charge_count,
    last_seen: r.last_seen,
  }
}

// Build the four insight buckets the Expenses tab renders. All filtering
// excludes transfers / self-business-charges so the user sees real outflows.
function buildSpendInsights(records: SpendAggregate[]) {
  const isReal = (r: SpendAggregate) =>
    !r.tags.includes("transfer") && !r.tags.includes("cc-payment") && !r.tags.includes("self-business-charge")

  const real = records.filter(isReal)

  const top_bills = real
    .slice()
    .sort((a, b) => b.annualized_usd - a.annualized_usd)
    .slice(0, 12)
    .map(toInsightLine)

  const top_ai_services = real
    .filter(r => r.tags.includes("ai"))
    .sort((a, b) => b.annualized_usd - a.annualized_usd)
    .slice(0, 10)
    .map(toInsightLine)

  const top_infrastructure_services = real
    .filter(r => r.tags.includes("infrastructure"))
    .sort((a, b) => b.annualized_usd - a.annualized_usd)
    .slice(0, 10)
    .map(toInsightLine)

  // Cut candidates — heuristic blend:
  //   1. Subscription items with only one charge so far (haven't recurred — verify still needed)
  //   2. Subscriptions <$200/yr that are easy wins to cancel
  //   3. Multiple subscriptions with overlapping function (newsletter platforms, dev IDEs, etc.)
  const subscriptionLike = real.filter(r =>
    r.tags.some(t => ["subscription", "saas"].includes(t))
  )
  const flagged = new Set<string>()
  const cuts: SpendAggregate[] = []
  for (const r of subscriptionLike) {
    if (r.charge_count === 1 && r.cadence === "annual_subscription" && r.annualized_usd < 1500) {
      cuts.push(r); flagged.add(r.merchant)
    }
  }
  for (const r of subscriptionLike) {
    if (flagged.has(r.merchant)) continue
    if (r.cadence === "monthly_recurring" && r.annualized_usd < 200) {
      cuts.push(r); flagged.add(r.merchant)
    }
  }
  // Detect overlapping-function clusters (≥2 in newsletter / video / podcast / ide / email)
  const clusterTags = ["newsletter", "podcast", "ide", "email", "video", "automation", "image"]
  for (const tag of clusterTags) {
    const inTag = subscriptionLike.filter(r => r.tags.includes(tag))
    if (inTag.length >= 2) {
      const sorted = inTag.slice().sort((a, b) => a.annualized_usd - b.annualized_usd)
      // Flag the cheaper duplicates (keep the most-used / most-expensive)
      for (const r of sorted.slice(0, sorted.length - 1)) {
        if (!flagged.has(r.merchant)) {
          cuts.push(r); flagged.add(r.merchant)
        }
      }
    }
  }
  const cut_candidates = cuts
    .sort((a, b) => b.annualized_usd - a.annualized_usd)
    .slice(0, 12)
    .map(r => ({ ...toInsightLine(r), reason: cutReason(r, subscriptionLike) }))

  // Category roll-up
  const categories = new Map<string, { annual_usd: number; merchants: number }>()
  const CATEGORY_TAGS = ["taxes", "payroll", "ai", "infrastructure", "saas", "food", "transportation", "utilities", "entertainment", "health", "news", "shopping", "travel", "business-services", "debt", "advertising"]
  for (const r of real) {
    let cat = "other"
    for (const t of CATEGORY_TAGS) if (r.tags.includes(t)) { cat = t; break }
    const cur = categories.get(cat) ?? { annual_usd: 0, merchants: 0 }
    cur.annual_usd += r.annualized_usd
    cur.merchants += 1
    categories.set(cat, cur)
  }
  const by_category = Array.from(categories.entries())
    .map(([category, v]) => ({ category, annual_usd: Math.round(v.annual_usd), merchants: v.merchants }))
    .sort((a, b) => b.annual_usd - a.annual_usd)

  const total_annualized = Math.round(real.reduce((s, r) => s + r.annualized_usd, 0))

  // AI spend deep-dive. Everything here is derived from the user's data files —
  // observed lines from the statement/QBO aggregate (tag "ai"), unattributed
  // AI-labeled buckets by name match, and expense-ledger AI lines that never
  // appear in observed charges (billed on accounts the aggregate can't see).
  const aiObserved = real.filter(r => r.tags.includes("ai"))
  const aiBuckets = real.filter(r => !r.tags.includes("ai") && /(^|\W)ai(\W|$)/i.test(r.display))
  const observedNorms = real.map(r => r.merchant)
  const aiLedgerBlindSpots: { vendor: string; item: string; monthly_usd: number | null }[] = []
  try {
    const ledgerPath = join(FINANCES_DIR, "expenses.json")
    if (existsSync(ledgerPath)) {
      const led = JSON.parse(readFileSync(ledgerPath, "utf-8"))
      for (const l of [...(led.subscriptions ?? []), ...(led.oneoffs ?? [])]) {
        if (!/ai|llm/i.test(String(l.category ?? ""))) continue
        if (l.status !== "active" && l.status !== "needs-amount") continue
        const n = String(l.vendor ?? "").toLowerCase().trim()
        if (!n) continue
        if (observedNorms.some(m => m.includes(n) || n.includes(m))) continue
        aiLedgerBlindSpots.push({ vendor: l.vendor, item: l.item ?? "", monthly_usd: l.amount ?? null })
      }
    }
  } catch { /* ledger unreadable → no blind-spot rows */ }
  const ai_summary = {
    total_annualized: Math.round(
      aiObserved.reduce((s, r) => s + r.annualized_usd, 0) +
      aiBuckets.reduce((s, r) => s + r.annualized_usd, 0),
    ),
    observed: aiObserved.sort((a, b) => b.annualized_usd - a.annualized_usd).map(toInsightLine),
    unattributed_buckets: aiBuckets.sort((a, b) => b.annualized_usd - a.annualized_usd).map(toInsightLine),
    ledger_blind_spots: aiLedgerBlindSpots,
  }

  return { top_bills, top_ai_services, top_infrastructure_services, cut_candidates, by_category, total_annualized, ai_summary }
}

function cutReason(r: SpendAggregate, all: SpendAggregate[]): string {
  if (r.charge_count === 1 && r.cadence === "annual_subscription" && r.annualized_usd < 1500) {
    return "Annual subscription — confirm still needed before next renewal"
  }
  if (r.cadence === "monthly_recurring" && r.annualized_usd < 200) {
    return "Low-value recurring charge — easy cancellation win"
  }
  // Cluster-based reason
  for (const tag of ["newsletter", "podcast", "ide", "email", "video", "automation", "image"]) {
    if (r.tags.includes(tag)) {
      const peers = all.filter(p => p.tags.includes(tag) && p.merchant !== r.merchant).map(p => p.display)
      if (peers.length > 0) {
        return `Overlapping ${tag} tool — also paying for ${peers.slice(0, 2).join(", ")}`
      }
    }
  }
  return "Review for cancellation"
}

// Newest QBO monthly P&L export (FINANCES/QBO/*ProfitAndLoss*.csv, produced by
// the books-refresh workflow). Parses the Income section into streams and the
// Total Income / Total Expenses / Net Income rows into a real monthly trend —
// replacing the flat-baseline placeholder whenever the books data exists.
interface QboPnl {
  asOf: string | null
  months: string[]
  streams: { label: string; annual: number }[]
  trend: { month: string; income: number; outbound: number; net: number }[]
  totalIncome: number
}

// Every month the books hold, for the date filter on /finances: FINANCES/QBO/PnlHistory_byMonth.csv when present
// (the full history the books-refresh writes), else the newest twelve-month export. Per month: income, operating
// expenses, net, and expenses by account, where a parent account with a "Total for" row counts once at its total.
export interface QboHistoryMonth { month: string; partial: boolean; income: number; outbound: number; net: number; expenses: Record<string, number> }
export function parseQboPnlHistory(text: string): QboHistoryMonth[] {
  const rows = text.split("\n").map(l => {
    const c: string[] = []; let cur = "", q = false
    for (const ch of l) {
      if (ch === '"') q = !q
      else if (ch === "," && !q) { c.push(cur); cur = "" }
      else cur += ch
    }
    c.push(cur); return c
  })
  const headerIdx = rows.findIndex(r => r.length > 2 && r[0].trim() === "" && /total/i.test(r[r.length - 1] ?? ""))
  if (headerIdx < 0) return []
  const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]
  const cols = rows[headerIdx].slice(1, -1).map(h => {
    const m = h.trim().match(/^([A-Z][a-z]{2})[a-z]*\s+(\d{1,2}-\d{1,2}\s+)?(\d{4})$/)
    if (!m || MON.indexOf(m[1]) < 0) return null
    return { month: `${m[3]}-${String(MON.indexOf(m[1]) + 1).padStart(2, "0")}`, partial: !!m[2] }
  })
  const num = (s: string | undefined) => { const n = Number(String(s ?? "").replace(/[$,"]/g, "").trim()); return Number.isFinite(n) ? n : 0 }
  const vals = (r: string[]) => cols.map((_, i) => num(r[i + 1]))
  let income: number[] | null = null, outbound: number[] | null = null, net: number[] | null = null
  let inExpenses = false
  const accounts: { label: string; v: number[] }[] = []
  for (const r of rows.slice(headerIdx + 1)) {
    const label = (r[0] ?? "").trim()
    if (!label) continue
    if (/^total (for )?income$/i.test(label)) { income = vals(r); continue }
    if (/^expenses$/i.test(label)) { inExpenses = true; continue }
    if (/^total (for )?expenses$/i.test(label)) { outbound = vals(r); inExpenses = false; continue }
    if (/^net income$/i.test(label)) { net = vals(r); continue }
    if (!inExpenses) continue
    const totalFor = label.match(/^total for (.+)$/i)
    if (totalFor) {
      const at = accounts.findIndex(a => a.label === totalFor[1].trim())
      if (at >= 0) accounts.splice(at, accounts.length - at, { label: totalFor[1].trim(), v: vals(r) })
      continue
    }
    accounts.push({ label, v: vals(r) })
  }
  if (!income) return []
  const out: QboHistoryMonth[] = []
  cols.forEach((c, i) => {
    if (!c) return
    const expenses: Record<string, number> = {}
    for (const a of accounts) { const v = Math.round(a.v[i] * 100) / 100; if (v !== 0) expenses[a.label.replace(/^\d+\s+/, "")] = v }
    const inc = Math.round(income![i]), outb = Math.round(outbound?.[i] ?? 0)
    out.push({ month: c.month, partial: c.partial, income: inc, outbound: outb, net: Math.round(net?.[i] ?? inc - outb), expenses })
  })
  return out
}

function readQboPnlHistory(): { file: string; months: QboHistoryMonth[] } | null {
  try {
    const dir = join(FINANCES_DIR, "QBO")
    if (!existsSync(dir)) return null
    const names = readdirSync(dir)
    const file = names.includes("PnlHistory_byMonth.csv") ? "PnlHistory_byMonth.csv" : names.filter(f => /ProfitAndLoss.*byMonth.*\.csv$/i.test(f)).sort().pop()
    if (!file) return null
    const months = parseQboPnlHistory(readFileSync(join(dir, file), "utf-8"))
    return months.length ? { file, months } : null
  } catch {
    return null
  }
}

function readQboPnlMonthly(): QboPnl | null {
  try {
    const dir = join(FINANCES_DIR, "QBO")
    if (!existsSync(dir)) return null
    const files = readdirSync(dir).filter(f => /ProfitAndLoss.*\.csv$/i.test(f)).sort()
    if (files.length === 0) return null
    const file = files[files.length - 1]
    const asOf = file.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? null
    const text = readFileSync(join(dir, file), "utf-8")
    const rows = text.split("\n").map(l => {
      const c: string[] = []; let cur = "", q = false
      for (const ch of l) {
        if (ch === '"') q = !q
        else if (ch === "," && !q) { c.push(cur); cur = "" }
        else cur += ch
      }
      c.push(cur); return c
    })
    const monthOf = (h: string): string | null => {
      const m = h.match(/([A-Z][a-z]{2})[a-z]* (?:[\d-]+ )?(\d{4})/)
      if (!m) return null
      const idx = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"].indexOf(m[1])
      return idx < 0 ? null : `${m[2]}-${String(idx + 1).padStart(2, "0")}`
    }
    const headerIdx = rows.findIndex(r => r.length > 2 && r[0].trim() === "" && /total/i.test(r[r.length - 1] ?? ""))
    if (headerIdx < 0) return null
    const header = rows[headerIdx]
    const months = header.slice(1, -1).map(h => monthOf(h.trim())).filter((m): m is string => m !== null)
    const num = (s: string | undefined): number => {
      const n = Number(String(s ?? "").replace(/[$,"]/g, "").trim())
      return Number.isFinite(n) ? n : 0
    }
    let section = ""
    const streams: { label: string; annual: number }[] = []
    let incomeRow: number[] | null = null, expenseRow: number[] | null = null, netRow: number[] | null = null
    for (const r of rows.slice(headerIdx + 1)) {
      const label = (r[0] ?? "").trim()
      if (!label) continue
      if (/^income$/i.test(label)) { section = "income"; continue }
      if (/^expenses$/i.test(label)) { section = "expenses"; continue }
      const monthVals = () => r.slice(1, 1 + months.length).map(num)
      if (/^total (for )?income$/i.test(label)) { incomeRow = monthVals(); section = ""; continue }
      if (/^total (for )?expenses$/i.test(label)) { expenseRow = monthVals(); section = ""; continue }
      if (/^net income$/i.test(label)) { netRow = monthVals(); continue }
      if (section === "income" && !/^total/i.test(label)) {
        const annual = num(r[r.length - 1])
        if (annual !== 0) streams.push({ label: label.replace(/^\d+\s+/, ""), annual })
      }
    }
    if (!incomeRow) return null
    const trend = months.map((month, i) => ({
      month,
      income: Math.round(incomeRow?.[i] ?? 0),
      outbound: Math.round(expenseRow?.[i] ?? 0),
      net: Math.round(netRow?.[i] ?? (incomeRow?.[i] ?? 0) - (expenseRow?.[i] ?? 0)),
    }))
    return { asOf, months, streams: streams.sort((a, b) => b.annual - a.annual), trend, totalIncome: Math.round(incomeRow.reduce((s, v) => s + v, 0)) }
  } catch {
    return null
  }
}

function readVendorCostsJsonl(): Map<string, CollectorEntry> {
  const latest = new Map<string, CollectorEntry>()
  const path = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "vendor-costs.jsonl")
  if (!existsSync(path)) return latest
  try {
    const lines = readFileSync(path, "utf-8").split("\n").filter(Boolean)
    const cutoffMs = Date.now() - 35 * 86400_000
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as CollectorEntry
        if (!entry.vendor || !entry.cost_usd) continue
        const capturedMs = Date.parse(entry.captured_at)
        if (Number.isNaN(capturedMs) || capturedMs < cutoffMs) continue
        const prev = latest.get(entry.vendor)
        if (!prev || Date.parse(prev.captured_at) < capturedMs) {
          latest.set(entry.vendor, entry)
        }
      } catch { /* skip malformed */ }
    }
  } catch { /* no file */ }
  return latest
}

function cadenceToMonthly(amount: number, cadence: string): number {
  switch (cadence) {
    case "monthly": return amount
    case "annual": return amount / 12
    case "quarterly": return amount / 3
    case "one_time": return amount / 12 // amortize
    default: return amount
  }
}

// Parse the effective tax rate from TAXES.md. Looks for "effective rate" or
// "effective tax rate" followed by a percentage. Falls back to 0.25 if not
// found. Returns { rate, source } so the UI can flag estimated values.
function parseEffectiveTaxRate(content: string): { rate: number; source: "parsed" | "estimated" } {
  if (!content) return { rate: 0.25, source: "estimated" }
  const m = content.match(/effective\s+(?:tax\s+)?rate[^\d]{0,10}([\d.]+)\s*%/i)
  if (m) {
    const pct = parseFloat(m[1])
    // 0% is a real rate, not "not found".
    if (Number.isFinite(pct) && pct >= 0 && pct < 100) return { rate: pct / 100, source: "parsed" }
  }
  const m2 = content.match(/~?\s*([\d.]+)\s*%\s*effective/i)
  if (m2) {
    const pct = parseFloat(m2[1])
    if (Number.isFinite(pct) && pct >= 0 && pct < 100) return { rate: pct / 100, source: "parsed" }
  }
  return { rate: 0.25, source: "estimated" }
}

export function parseBoldFields(content: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const line of content.split("\n")) {
    // Accept both `**Field:** value` and bullet-list `- Field: value` shapes —
    // TELOS.md sections use the bullet form, and the bold-only parser rendered
    // "Unknown, Unknown energy" over populated data.
    const m = line.match(/\*\*(.+?):\*\*\s*(.+)/) ?? line.match(/^\s*[-*]\s+([A-Za-z][\w ]{0,40}?):\s+(.+)/)
    if (m) fields[m[1].toLowerCase().replace(/\s+/g, "_")] = m[2].trim()
  }
  return fields
}

function parseNumberedList(content: string, heading: string): string[] {
  const section = content.split(heading)[1] || ""
  return section.split("\n")
    .filter(l => /^\d+\./.test(l.trim()))
    .map(l => l.trim().replace(/^\d+\.\s*/, ""))
    .slice(0, 10)
}

function parseBullets(content: string): string[] {
  return content.split("\n")
    .filter(l => /^[-*]\s/.test(l.trim()))
    .map(l => l.trim().replace(/^[-*]\s*/, ""))
}

// ─── Freshness helpers (universal pattern for all life tabs) ───

const MONTHS: Record<string, number> = {
  january:0, february:1, march:2, april:3, may:4, june:5,
  july:6, august:7, september:8, october:9, november:10, december:11,
  jan:0, feb:1, mar:2, apr:3, jun:5, jul:6, aug:7, sep:8, sept:8, oct:9, nov:10, dec:11,
}

// Pulls a LAST-UPDATED date out of a block of text. Only matches explicit
// last-modified phrasing — never bare "Date:" or frontmatter `date:` which
// often means CREATED date, not updated. Supported:
//   "Last updated: April 2031"      "As of: Jan 2031"     "Updated: 2031-03-03"
//   "*Last updated: March 3, 2031*"
// Returns ISO yyyy-mm-dd (clamped to not exceed today) or null.
function parseContentDate(content: string): string | null {
  if (!content) return null
  const head = content.slice(0, 2000)
  const prefix = "(?:last[-_ ]updated|last[-_ ]modified|as[-_ ]of|updated)"
  const iso = head.match(new RegExp(`${prefix}[^\\n]*?(\\d{4}-\\d{2}-\\d{2})`, "i"))
  if (iso) return clampFuture(iso[1])
  const monthYear = head.match(new RegExp(`${prefix}[^\\n]*?([A-Za-z]{3,9})\\s+(?:\\d{1,2},?\\s+)?(\\d{4})`, "i"))
  if (monthYear) {
    const m = MONTHS[monthYear[1].toLowerCase()]
    if (m !== undefined) {
      const dayMatch = monthYear[0].match(/([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/)
      const day = dayMatch ? parseInt(dayMatch[2]) : 1
      return clampFuture(`${monthYear[2]}-${String(m+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`)
    }
  }
  return null
}

/** The twelve months ending with the principal's current local month, oldest first, as "YYYY-MM". */
export function trendMonths(now: Date = new Date()): string[] {
  const today = dayKey(now)!
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)) - 1
  return Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(y, m - (11 - i), 1)).toISOString().slice(0, 7))
}

// "Not in the future" means past the principal's local today, not the UTC one.
export function clampFuture(iso: string): string {
  const today = dayKey(new Date())!
  return iso > today ? today : iso
}

// Parses dates hidden in filenames: lab_results_Jan2032.md → 2032-01-01,
// lab_results_Mar42031.md → 2031-03-04, report-2031-03-03.md → 2031-03-03.
function parseFilenameDate(name: string): string | null {
  const iso = name.match(/(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const mdy = name.match(/([A-Za-z]{3,9})(\d{0,2})(\d{4})/)
  if (mdy) {
    const m = MONTHS[mdy[1].toLowerCase()]
    if (m !== undefined) {
      const day = mdy[2] ? parseInt(mdy[2]) : 1
      return `${mdy[3]}-${String(m+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`
    }
  }
  return null
}

export interface FreshnessFile { name: string; date: string | null; source: "state"|"content"|"filename"|"mtime"|"unknown" }
export interface Freshness {
  dataDate: string | null      // ISO yyyy-mm-dd
  label: string                // "Sep 3, 2025" or "No date info"
  daysOld: number | null
  tier: "fresh"|"aging"|"stale"|"unknown"
  perFile: FreshnessFile[]
}

// Core resolver. Callers pass a list of candidate sources per file.
// Preference: explicit source date → content-parsed date → filename date → mtime.
// Files with no date are included in perFile with source:"unknown" but don't pollute overall.
function computeFreshness(entries: Array<{
  name: string
  content?: string           // raw file content, if available
  sourceDate?: string | null // domain-authoritative override (e.g. state.json.last_run)
}>): Freshness {
  const perFile: FreshnessFile[] = entries.map(e => {
    if (e.sourceDate) return { name: e.name, date: clampFuture(e.sourceDate.slice(0,10)), source: "state" as const }
    const byContent = e.content ? parseContentDate(e.content) : null
    if (byContent) return { name: e.name, date: byContent, source: "content" as const }
    const byName = parseFilenameDate(e.name)
    if (byName) return { name: e.name, date: byName, source: "filename" as const }
    return { name: e.name, date: null, source: "unknown" as const }
  })

  const dated = perFile.filter(f => f.date).sort((a,b) => a.date!.localeCompare(b.date!))
  if (dated.length === 0) {
    return { dataDate: null, label: "No date info", daysOld: null, tier: "unknown", perFile }
  }
  const oldest = dated[0].date!
  const daysOld = Math.max(0, Math.floor((Date.now() - new Date(oldest + "T00:00:00Z").getTime()) / 86_400_000))
  const tier: Freshness["tier"] =
    daysOld < 30 ? "fresh" :
    daysOld < 120 ? "aging" : "stale"
  const d = new Date(oldest + "T00:00:00Z")
  const label = d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
  return { dataDate: oldest, label, daysOld, tier, perFile }
}

// Cadence label as it appears in a "Frequency" column → the cadence values
// cadenceToMonthly() understands. Same intent as the FREQUENCY_TO_CADENCE map in
// handleLifeFinances, kept separate because that one keys off a fixed YAML enum
// while this one keys off free-text table cells and needs the synonyms.
const TABLE_FREQUENCY_TO_CADENCE: Record<string, string> = {
  monthly: "monthly",
  annual: "annual", annually: "annual", yearly: "annual",
  quarterly: "quarterly",
  "one-time": "one_time", "one time": "one_time", onetime: "one_time",
}

// Parses the FIRST markdown pipe-table found in `content` and returns
// { label, annual } pairs. The label is column 0; the amount column is picked by
// header name (first header matching amount/annual/monthly/total/cost/value),
// falling back to column 1 when no header matches — which preserves the old
// fixed-column behavior for tables with unlabeled or differently-named columns.
// When a Frequency/Cadence/Period column is present too, its value annualizes a
// per-period amount instead of the cell being read as an annual figure.
// The shipped EXPENSES.md template is `| Category | Vendor | Amount | Frequency |
// Notes |`, where column 1 is a vendor name and column 2 is a MONTHLY figure, so
// the old hardcoded cells[1] read zero expenses off exactly the layout LifeOS
// ships. Summary rows whose label starts with "Total" (with or without markdown
// bold) are excluded. Dollar strings like "$12,000", "~$9,500", "~$40K" all
// parse to a number.
/** Every pipe-table in `content` with the heading above it, in order. */
function splitTables(content: string): { heading: string; text: string }[] {
  const out: { heading: string; text: string }[] = []
  let heading = "", cur: string[] | null = null
  for (const raw of content.split("\n")) {
    const line = raw.trim()
    if (line.startsWith("|")) { if (!cur) { cur = []; out.push({ heading, text: "" }) } cur.push(line); out[out.length - 1].text = cur.join("\n"); continue }
    cur = null
    if (/^#{1,6}\s/.test(line)) heading = line.replace(/^#+\s*/, "")
  }
  return out
}

// A file with a summary table ("Annual Expense Summary", "Annual Income Estimate") is
// summarised by it, so its detail tables below are not added again. A file with no
// summary heading, like the shipped EXPENSES.md (Fixed, Subscriptions, Variable,
// Annual), is the sum of all its tables. A table under a "monthly" heading with no
// frequency column reads as monthly amounts.

export function parseCurrencyTable(content: string): { label: string; annual: number }[] {
  if (!content) return []
  const tables = splitTables(content)
  if (tables.length === 0) return []
  const summarised = tables.some((t) => /summary|estimate/i.test(t.heading))
  const used = summarised || tables.length === 1 ? tables.slice(0, 1) : tables
  return used.flatMap((t) => parseFirstCurrencyTable(t.text, /monthly/i.test(t.heading) && !/annual/i.test(t.heading)))
}

/** Expected monthly income from the "**Expected monthly income ...:** $N" bullet, times 12, for an INCOME.md with no table (the shipped shape). 0 when absent or still a placeholder. */
export function parseExpectedMonthlyIncome(content: string): number {
  const m = content?.match(/\*\*\s*Expected monthly income[^*]*:\s*\*\*\s*([^\n]+)/i)
  return m ? parseCurrencyCell(m[1]) * 12 : 0
}

function parseFirstCurrencyTable(content: string, monthlyDefault = false): { label: string; annual: number }[] {
  if (!content) return []
  const lines = content.split("\n")
  const rows: { label: string; annual: number }[] = []
  let inTable = false
  let sawHeader = false
  let amountIdx = 1
  let frequencyIdx = -1
  for (const raw of lines) {
    const line = raw.trim()
    if (!line.startsWith("|")) {
      if (inTable) break // table ended
      continue
    }
    // Separator row like |---|---|
    if (/^\|\s*-+/.test(line)) { inTable = true; continue }
    if (!inTable) {
      // First |...| line is the header
      if (!sawHeader) {
        sawHeader = true
        const headers = line.split("|").slice(1, -1).map(h => h.trim().toLowerCase())
        const amountCol = headers.findIndex(h => /amount|annual|monthly|total|cost|value|average/.test(h))
        if (amountCol !== -1) amountIdx = amountCol
        const freqCol = headers.findIndex(h => /frequency|cadence|period|^when$/.test(h))
        if (freqCol !== -1) frequencyIdx = freqCol
        continue
      }
    }
    const cells = line.split("|").slice(1, -1).map(c => c.trim())
    if (cells.length <= amountIdx) continue
    const label = cells[0].replace(/\*\*/g, "").trim()
    if (!label || /^total/i.test(label)) continue
    let amount = parseCurrencyCell(cells[amountIdx])
    if (amount > 0 && frequencyIdx !== -1 && cells[frequencyIdx]) {
      const cadence = TABLE_FREQUENCY_TO_CADENCE[cells[frequencyIdx].toLowerCase()]
      if (cadence) amount = cadenceToMonthly(amount, cadence) * 12
    } else if (amount > 0 && monthlyDefault && frequencyIdx === -1) amount *= 12
    if (amount > 0) rows.push({ label, annual: amount })
  }
  return rows
}

// Magnitude suffixes recognized after a numeral, keyed case-insensitively.
// Data, not branching — a new locale's short-scale word is a new entry here,
// not a new code path. "K"/"M" cover English "$12K"; "万"/"億" cover Japanese
// "¥120万" (man, 10,000) / "1.2億" (oku, 100,000,000).
const CURRENCY_MAGNITUDE: Record<string, number> = { k: 1_000, m: 1_000_000, "万": 10_000, "億": 100_000_000 }

function parseCurrencyCell(cell: string): number {
  if (!cell) return 0
  // Strip bold markers, common currency symbols (¥ ￥ $ € £ ₩ ₹), the word
  // "円" (yen), approximation markers ("~", "約"), and thousands commas before
  // magnitude parsing. A GBP cell such as "£1,234" previously survived cleaning
  // as "£1234", failed the leading-digit match and returned 0, so every row on
  // a non-USD dashboard silently became zero rather than failing visibly.
  // The Unicode minus (U+2212) folds to ASCII "-" so negative rows parse
  // instead of being dropped by the `amount > 0` filter in parseCurrencyTable.
  const cleaned = cell
    .replace(/\*\*/g, "")
    .replace(/[~$,¥￥€£₩₹]|円|約/g, "")
    .replace(/−/g, "-")
    .trim()
  for (const [suffix, mult] of Object.entries(CURRENCY_MAGNITUDE)) {
    // \b only makes sense for ASCII letter suffixes (K/M) — it's what stopped
    // the original regex from matching into a following word. \b is unreliable
    // for CJK suffixes (万/億 aren't \w chars), so skip it there; the fixed
    // single-character alternation is unambiguous without it.
    const boundary = /^[a-z]$/i.test(suffix) ? "\\b" : ""
    const re = new RegExp(`^(-?[\\d.]+)\\s*(${suffix})${boundary}`, "i")
    const m = cleaned.match(re)
    if (m) return parseFloat(m[1]) * mult
  }
  const plain = cleaned.match(/^-?[\d.]+/)
  return plain ? parseFloat(plain[0]) : 0
}

export function parseGoals(content: string): { id: string, text: string, progress?: number }[] {
  // Explicit-ID goals come in two shapes: bullet form (- **G0**: …) and
  // heading form (### G0: …) — the unified TELOS.md writes headings.
  const withIds = content.split("\n")
    .filter(l => /^(?:[-*]\s*|#{2,4}\s+)\*{0,2}G\d+\*{0,2}:/.test(l))
    .map(l => {
      const m = l.match(/\*{0,2}(G\d+)\*{0,2}:\s*(.+)/)
      // `- **G0:** text` closes the bold after the colon, so the capture starts with the dangling `** `
      // Only a `**` followed by whitespace is stripped, never a bold
      // opening like `**Ship** it`.
      return m ? { id: m[1], text: m[2].replace(/^\*{1,2}(?=\s)/, "").trim() } : null
    })
    .filter(Boolean) as { id: string, text: string, progress?: number }[]
  if (withIds.length > 0) {
    // Hand-set progress: a `- Progress: N%` bullet inside the goal's H3 block —
    // the contract the /life goals card hint promises. Percent only.
    const progressById = new Map<string, number>()
    for (const block of content.split(/^#{2,4} /m).slice(1)) {
      const head = block.match(/^\*{0,2}(G\d+)\*{0,2}:/)
      const prog = block.match(/^[-*]\s*\*{0,2}Progress\*{0,2}:\s*(\d{1,3})\s*%/im)
      if (head && prog) progressById.set(head[1], Math.min(100, parseInt(prog[1], 10)))
    }
    return withIds.map(g => progressById.has(g.id) ? { ...g, progress: progressById.get(g.id) } : g)
  }
  // ID-less prose fallback (unified TELOS, 2026-06-09 contract: explicit IDs
  // win, prose paragraphs get positional IDs — same rule as
  // GenerateTelosSummary.paragraphItems). Without this, /api/life/home renders
  // zero goals against a prose GOALS section.
  return content
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(p => p.length > 0 && !p.startsWith("#") && !/^-{3,}$/.test(p))
    .map((p, i) => ({ id: `G${i}`, text: p.replace(/\s*\n\s*/g, " ").replace(/^-\s+/, "").trim() }))
}

/**
 * Active goals only (Pulse ISA ISC-62): a goal marked ACHIEVED or DROPPED in its text is closed, so
 * /life Active Goals leaves it out. The markers are the uppercase words TELOS writes
 * (`✅ ACHIEVED 2026-08-12: …`, `[DROPPED 2026-09-06 — folded into G0] …`). Ids are kept as they are,
 * so a remaining goal still reads as its own G-number.
 */
export function activeGoalsOnly<T extends { text: string }>(goals: T[]): T[] {
  return goals.filter((g) => !/\b(?:ACHIEVED|DROPPED)\b/.test(g.text))
}

export function parseSections(content: string): { heading: string, body: string }[] {
  // HTML comments (freshness markers like <!-- updated: ... -->) and horizontal
  // rules are document plumbing, not content — without this strip they surface
  // as literal "sections" on /life and /telos (the "unknown/empty" 2026-08-13 bug).
  content = content.replace(/<!--[\s\S]*?-->/g, "").replace(/^\s*-{3,}\s*$/gm, "")
  if (!content.trim()) return []
  const sections: { heading: string, body: string }[] = []

  const parts = content.split(/^## /m)
  for (const part of parts.slice(1)) {
    const newline = part.indexOf("\n")
    if (newline === -1) continue
    const heading = part.slice(0, newline).trim()
    const body = part.slice(newline + 1).trim()
    if (body) sections.push({ heading, body })
  }
  if (sections.length > 0) return sections

  // Unified-TELOS section bodies carry their entries as H3s (### M1: …).
  // Treat ID-form H3s as the entries instead of falling through to the
  // paragraph fallback, which shreds **Summary:**/**References:** lines into
  // fake entries on /life. Field labels are structure, not content: drop the
  // Summary prefix and the References line so consumers get prose.
  const h3Entries: { heading: string, body: string }[] = []
  for (const part of content.split(/^### /m).slice(1)) {
    const newline = part.indexOf("\n")
    const heading = (newline === -1 ? part : part.slice(0, newline)).trim()
    const body = (newline === -1 ? "" : part.slice(newline + 1))
      .replace(/^\s*\*\*Summary:\*\*\s*/im, "")
      .replace(/^\s*\*\*References:\*\*[^\n]*$/gim, "")
      .trim()
    if (/^[A-Z]{1,4}\d+[a-z]?\s*:/.test(heading)) h3Entries.push({ heading, body })
  }
  if (h3Entries.length > 0) return h3Entries

  const lines = content.split("\n")
  let currentBullet: { heading: string, body: string } | null = null
  let currentPara: string[] = []

  const commitPara = () => {
    if (currentPara.length === 0) return
    const joined = currentPara.join(" ").replace(/\s+/g, " ").trim()
    if (joined) {
      const heading = joined.length > 80 ? joined.slice(0, 77).trim() + "..." : joined
      sections.push({ heading, body: joined })
    }
    currentPara = []
  }
  const commitBullet = () => {
    if (currentBullet) sections.push(currentBullet)
    currentBullet = null
  }

  for (const line of lines) {
    const idBullet = line.match(/^-\s+\*{0,2}([A-Z]{1,3}\d+[a-z]?)\*{0,2}:\s*(.+)$/)
    const plainBullet = line.match(/^-\s+(.+)$/)
    const indented = line.match(/^\s+(\S.*)$/)
    const isBlank = line.trim() === ""
    const isHeading = /^#{1,6}\s/.test(line)

    if (idBullet) {
      commitPara()
      commitBullet()
      currentBullet = { heading: idBullet[1], body: idBullet[2].replace(/^\*{1,2}(?=\s)/, "").trim() }
    } else if (plainBullet) {
      commitPara()
      commitBullet()
      const text = plainBullet[1].trim()
      const heading = text.length > 70 ? text.slice(0, 67).trim() + "..." : text
      currentBullet = { heading, body: text }
    } else if (indented && currentBullet) {
      currentBullet.body += " " + indented[1].trim()
    } else if (isBlank) {
      commitPara()
      commitBullet()
    } else if (isHeading) {
      commitPara()
      commitBullet()
    } else {
      commitBullet()
      currentPara.push(line.trim())
    }
  }
  commitPara()
  commitBullet()

  return sections
}

function readDirMdFiles(dir: string): { name: string, content: string, sections: { heading: string, body: string }[] }[] {
  if (!existsSync(dir)) return []
  const files: { name: string, content: string, sections: { heading: string, body: string }[] }[] = []
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md") || f === "README.md") continue
    const content = readMd(join(dir, f))
    files.push({ name: f.replace(".md", ""), content: content.slice(0, 2000), sections: parseSections(content) })
  }
  return files
}

// ── GET /api/user-index ──
// Serves PULSE/state/user-index.json, produced by PULSE/modules/user-index.ts.
// Optional ?filter=stats|publish|stale|gaps to return sub-slices.

function handleUserIndexApi(filter: string | null): Response {
  try {
    // LIFEOS_DIR still relocates LIFEOS within an install; the root variables outrank it, as in getLifeosDir (public PR #3156, @photomohsen).
    const LIFEOS_DIR = getLifeosDir()
    const indexPath = join(LIFEOS_DIR, "PULSE", "state", "user-index.json")
    const raw = Bun.file(indexPath)
    if (!raw.size) {
      return Response.json({
        configured: false,
        reason: "The index of your files has not been built yet. It is built from your own files once there are some.",
      })
    }
    // An index of the shipped USER template indexes no file of the reader's: never set up (Pulse ISA F67).
    if (userTreeIsTemplate()) {
      return Response.json({ configured: false, reason: USER_TREE_UNSET_REASON })
    }
    const text = readFileSync(indexPath, "utf-8")
    const index = JSON.parse(text)
    if (filter === "stats") return Response.json(index.stats)
    if (filter === "publish") return Response.json(index.publish_feed)
    if (filter === "stale") return Response.json(index.stale_queue)
    if (filter === "gaps") return Response.json(index.interview_gaps)
    return Response.json(index)
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 500 })
  }
}

// ── GET /api/life/home ──

// Parses the Current State section's real shape: an optional freshness marker
// (<!-- updated: YYYY-MM-DD by:Name -->) followed by ### <Domain> subsections
// of prose (Health, Finances, Relationships, ...). This is what the interview
// workflow writes; the older **Mood:** bold-field format is kept as a legacy
// path but nothing has produced it since the June 2026 unified-TELOS migration.
export function parseCurrentDomains(content: string): {
  updated: string | null
  updatedBy: string | null
  domains: { name: string, summary: string, body: string }[]
} {
  const marker = content.match(/<!--\s*updated:\s*([\d-]+)(?:\s+by:\s*([^\s>]+))?\s*-->/)
  const updated = marker?.[1] ?? null
  const updatedBy = marker?.[2] ?? null

  const domains: { name: string, summary: string, body: string }[] = []
  const parts = content.replace(/<!--[\s\S]*?-->/g, "").split(/^###\s+/m)
  for (const part of parts.slice(1)) {
    const newline = part.indexOf("\n")
    if (newline === -1) continue
    const name = part.slice(0, newline).trim()
    const body = part.slice(newline + 1).replace(/^\s*-{3,}\s*$/gm, "").trim()
    if (!name || !body) continue
    const summary = body.split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, " ").trim()
    domains.push({ name, summary, body: body.slice(0, 1500) })
  }
  return { updated, updatedBy, domains }
}

function handleLifeHome(): Response {
  try {
    const sections = parseTelosUnified()
    const current = telosSectionOrFile(sections, "current state", "CURRENT.md")
    const goalsRaw = telosSectionOrFile(sections, "goals", "GOALS.md")
    const sparksRaw = telosSectionOrFile(sections, "sparks", "SPARKS.md")
    const timelineRaw = telosTimeline(sections)

    // The freshness marker is an HTML comment, which the section split above strips.
    // Read it (and the domains, which strip comments themselves) from a comment-keeping
    // split of the same file, or `updated` is always null.
    const currentWithMarker = parseTelosUnifiedContent(readMd(join(TELOS_DIR, "TELOS.md")), true)["current state"]
      || readMd(join(TELOS_DIR, "CURRENT.md"))
    const fields = parseBoldFields(current)
    const { updated, updatedBy, domains } = parseCurrentDomains(currentWithMarker)
    const actions = parseNumberedList(current, "Next likely actions")
    const goals = parseGoals(goalsRaw).slice(0, 3)
    const sparkNames = parseSparkBullets(sparksRaw)
    const randomSpark = sparkNames.length > 0 ? sparkNames[Math.floor(Math.random() * sparkNames.length)] : null
    const timelineBlocks = timelineRaw.split("\n").filter(l => l.startsWith("### ")).length

    // Legacy bold-field banner only when the fields actually exist — never
    // fabricate "Unknown, Unknown energy" (the /life empty-banner bug).
    const oneSentence = (fields.mood || fields.energy || fields.focus)
      ? `${fields.mood || "—"}, ${fields.energy || "—"} energy. Focused on: ${fields.focus || "—"}.`
      : null
    // Focus is what is being worked on right now: the live work session wins,
    // a hand-written **Focus:** field is the fallback. Set after the banner so a
    // live session never fabricates a mood/energy sentence.
    fields.focus = activeWorkFocus() || fields.focus || ""

    return Response.json({
      // A TELOS that holds only the shipped placeholders was never set up (Pulse ISA F67).
      ...(telosNeverSetUp() ? { configured: false, reason: TELOS_UNSET_REASON } : {}),
      oneSentence,
      updated,
      updatedBy,
      domains,
      current: fields,
      topGoals: goals,
      nextActions: actions,
      spark: randomSpark,
      sparkCount: sparkNames.length,
      timelineBlockCount: timelineBlocks,
      topIntent: fields.top_intent || null,
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

const AFFIRMATION_UNSET_REASON = "No affirmation has been chosen yet, and no daily practice has been logged."

// ── GET /api/life/affirmation ──

// Reads the affirmations practice (TELOS/AFFIRMATIONS.md) plus the A-dimension
// journal (USER/STATE/log.jsonl). The streak is computed from the journal —
// the file's own "Streak:" line is display prose, never the source.
function handleLifeAffirmation(): Response {
  try {
    const path = join(TELOS_DIR, "AFFIRMATIONS.md")
    if (!existsSync(path)) return Response.json({ active: null, configured: false, reason: AFFIRMATION_UNSET_REASON })
    const content = readFileSync(path, "utf-8")

    const activeBlock = content.split(/^## Active\s*$/m)[1]?.split(/^## /m)[0] ?? ""
    const affirmation = activeBlock.match(/\*\*"?([^*"]+)"?\*\*/)?.[1]?.trim() ?? null
    const target = activeBlock.match(/^- Target:\s*(.+)$/m)?.[1]?.trim() ?? null
    const started = activeBlock.match(/^- Started:\s*([\d-]+)/m)?.[1] ?? null

    const queueBlock = content.split(/^## Queue\s*$/m)[1]?.split(/^## /m)[0] ?? ""
    const queue = queueBlock.split("\n")
      .map(l => l.match(/^\|\s*\d+\s*\|\s*([^|]+)\|/)?.[1]?.trim())
      .filter((t): t is string => Boolean(t))

    // Consecutive local days with an A entry, ending today or yesterday.
    const days = new Set<string>()
    const logPath = join(USER_DIR, "STATE", "log.jsonl")
    if (existsSync(logPath)) {
      for (const line of readFileSync(logPath, "utf-8").split("\n")) {
        if (!line.trim()) continue
        try {
          const e = JSON.parse(line)
          if (e.dim === "A" && e.ts) days.add(new Date(e.ts).toLocaleDateString("en-CA"))
        } catch { /* skip malformed journal lines */ }
      }
    }
    const dayStr = (offset: number) => { const d = new Date(); d.setDate(d.getDate() - offset); return d.toLocaleDateString("en-CA") }
    const todayDone = days.has(dayStr(0))
    let streak = 0
    for (let i = todayDone ? 0 : 1; days.has(dayStr(i)); i++) streak++

    // The shipped template with no affirmation of the reader's and no rep ever logged: never set up (Pulse ISA F67).
    const unset = !affirmation && queue.length === 0 && days.size === 0 && isTemplate(content)
    return Response.json({
      ...(unset ? { configured: false, reason: AFFIRMATION_UNSET_REASON } : {}),
      active: affirmation, target, started, streak, todayDone, queue, queueCount: queue.length,
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── GET /api/life/health ──

// Live pipeline data written by the health sync job: current.json (today's
// snapshot + per-source status) and DATA/oura/YYYY-MM-DD.json daily files.
// The markdown files above are curated prose; this is the incoming stream.
interface HealthDaily {
  day: string
  sleep: number | null
  readiness: number | null
  activity: number | null
  steps: number | null
  spo2: number | null
}

// One rich day for the trend board. Flat keys so Recharts can address them
// directly; every field is `null` when the source has nothing (never 0 — the
// charts draw gaps for null, and a zero would be a fake dip).
interface HealthDay {
  day: string
  sleepScore: number | null
  sleepH: number | null
  sleepEff: number | null
  deepH: number | null
  remH: number | null
  lightH: number | null
  awakeH: number | null
  sleepHr: number | null
  hrv: number | null
  restingHr: number | null
  bedtime: string | null
  wake: string | null
  readiness: number | null
  tempDev: number | null
  activity: number | null
  steps: number | null
  activeCal: number | null
  activeMin: number | null
  spo2: number | null
  bdi: number | null
  stressMin: number | null
  recoveryMin: number | null
  weightKg: number | null
  vo2max: number | null
  respRate: number | null
  /** Which stores contributed: "oura", "apple", or "oura+apple". */
  src: string
}

// A day of the state journal (LIFEOS/USER/STATE/log.jsonl): last value per
// rating dim that day, plus whether a workout / walk was logged. Only days with
// at least one entry appear — the journal is sparse and the board shows it so.
interface HealthJournalDay {
  day: string
  H: number | null
  M: number | null
  E: number | null
  S: number | null
  C: number | null
  CF: number | null
  W: boolean
  K: boolean
}


function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}
function secToH(v: unknown): number | null {
  const n = numOrNull(v)
  return n === null ? null : Math.round((n / 3600) * 100) / 100
}
function secToMin(v: unknown): number | null {
  const n = numOrNull(v)
  return n === null ? null : Math.round(n / 60)
}

// The night's session is `long_sleep`; Oura lists naps first, so `sleep[0]` is
// often a short nap. Prefer long_sleep, else the longest session, else nothing.
function pickNight(sessions: unknown): Record<string, unknown> | null {
  if (!Array.isArray(sessions) || sessions.length === 0) return null
  const rows = sessions.filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null)
  const long = rows.find(s => s.type === "long_sleep")
  if (long) return long
  let best: Record<string, unknown> | null = null
  for (const s of rows) {
    const d = numOrNull(s.total_sleep_duration)
    if (d !== null && (best === null || d > (numOrNull(best.total_sleep_duration) ?? -1))) best = s
  }
  return best
}

function ouraDayRecord(day: string, j: any): HealthDay {
  const m = j?.metrics ?? {}
  const raw = m.raw ?? {}
  const night = pickNight(raw.sleep)
  const readiness = raw.daily_readiness?.[0] ?? null
  const activity = raw.daily_activity?.[0] ?? null
  const spo2 = raw.daily_spo2?.[0] ?? null
  const stress = raw.daily_stress?.[0] ?? null
  const activeSec =
    activity && [activity.high_activity_time, activity.medium_activity_time].some(v => numOrNull(v) !== null)
      ? (numOrNull(activity.high_activity_time) ?? 0) + (numOrNull(activity.medium_activity_time) ?? 0)
      : null
  return {
    day,
    sleepScore: numOrNull(m.oura_sleep_score),
    sleepH: numOrNull(m.sleep_duration_h) ?? secToH(night?.total_sleep_duration),
    sleepEff: numOrNull(m.sleep_efficiency) ?? numOrNull(night?.efficiency),
    deepH: secToH(night?.deep_sleep_duration),
    remH: secToH(night?.rem_sleep_duration),
    lightH: secToH(night?.light_sleep_duration),
    awakeH: secToH(night?.awake_time),
    sleepHr: numOrNull(m.avg_sleep_hr) ?? numOrNull(night?.average_heart_rate),
    hrv: numOrNull(m.avg_sleep_hrv) ?? numOrNull(night?.average_hrv),
    restingHr: numOrNull(night?.lowest_heart_rate),
    bedtime: typeof night?.bedtime_start === "string" ? night.bedtime_start : null,
    wake: typeof night?.bedtime_end === "string" ? night.bedtime_end : null,
    readiness: numOrNull(m.oura_readiness_score),
    tempDev: numOrNull(readiness?.temperature_deviation),
    activity: numOrNull(m.oura_activity_score),
    steps: numOrNull(m.steps),
    activeCal: numOrNull(activity?.active_calories),
    activeMin: activeSec === null ? null : Math.round(activeSec / 60),
    spo2: numOrNull(m.spo2_avg),
    bdi: numOrNull(spo2?.breathing_disturbance_index),
    stressMin: secToMin(stress?.stress_high),
    recoveryMin: secToMin(stress?.recovery_high),
    weightKg: null,
    vo2max: null,
    respRate: null,
    src: "oura",
  }
}

// Apple Health day (hourly Health Auto Export drain, or the bulk export via
// `AppleHealthImport.ts --days-out`). Fills whatever Oura left null for that
// day, and is the only source for weight / VO2 max / respiratory rate. Oura
// keeps priority where both have a value: it is the ring on the finger.
function appleFill(base: HealthDay | null, day: string, j: any): HealthDay {
  const m = j?.metrics ?? {}
  const n = (k: string) => numOrNull(m[k])
  const r: HealthDay = base ?? {
    day, sleepScore: null, sleepH: null, sleepEff: null, deepH: null, remH: null, lightH: null, awakeH: null,
    sleepHr: null, hrv: null, restingHr: null, bedtime: null, wake: null, readiness: null, tempDev: null,
    activity: null, steps: null, activeCal: null, activeMin: null, spo2: null, bdi: null, stressMin: null,
    recoveryMin: null, weightKg: null, vo2max: null, respRate: null, src: "apple",
  }
  const fill = (k: keyof HealthDay, v: number | null) => {
    if (v !== null && (r as any)[k] === null) (r as any)[k] = v
  }
  fill("steps", n("steps"))
  fill("activeCal", n("active_energy_kcal"))
  fill("activeMin", n("exercise_minutes"))
  fill("restingHr", n("resting_hr"))
  fill("hrv", n("hrv_ms"))
  fill("spo2", n("spo2_pct"))
  fill("sleepH", n("sleep_hours"))
  fill("deepH", n("sleep_deep_h"))
  fill("remH", n("sleep_rem_h"))
  fill("lightH", n("sleep_core_h"))
  fill("awakeH", n("sleep_awake_h"))
  fill("weightKg", n("weight_kg"))
  fill("vo2max", n("vo2max"))
  fill("respRate", n("respiratory_rate"))
  if (base) r.src = "oura+apple"
  return r
}

// `limit` reads only the newest N day files (Pulse ISA ISC-58).
function readDayDir(dir: string, limit: number = Number.POSITIVE_INFINITY): Array<[string, unknown]> {
  if (!existsSync(dir)) return []
  const out: Array<[string, unknown]> = []
  const names = readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
  for (const f of Number.isFinite(limit) ? names.slice(-limit) : names) {
    try {
      out.push([f.replace(".json", ""), JSON.parse(readFileSync(join(dir, f), "utf8"))])
    } catch {}
  }
  return out
}

function readHealthJournal(userDir: string = USER_DIR): HealthJournalDay[] {
  const file = join(userDir, "STATE", "log.jsonl")
  if (!existsSync(file)) return []
  const byDay = new Map<string, HealthJournalDay>()
  const RATING = new Set(["H", "M", "E", "S", "C", "CF"])
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue
    let e: any
    try { e = JSON.parse(line) } catch { continue }
    if (typeof e?.ts !== "string" || typeof e?.dim !== "string") continue
    const t = new Date(e.ts)
    if (Number.isNaN(t.getTime())) continue
    const day = t.toLocaleDateString("en-CA")
    const row = byDay.get(day) ?? { day, H: null, M: null, E: null, S: null, C: null, CF: null, W: false, K: false }
    if (RATING.has(e.dim)) {
      const v = numOrNull(e.value)
      if (v !== null && v >= 1 && v <= 5) (row as any)[e.dim] = v
    } else if (e.dim === "W") row.W = true
    else if (e.dim === "K") row.K = true
    byDay.set(day, row)
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
}

/** Maximum number of daily rows /api/life/health sends to the browser. */
export const HEALTH_LIVE_MAX_DAYS = 180

function mtimeOf(path: string): number {
  try { return statSync(path).mtimeMs } catch { return 0 }
}

/**
 * Cache key for the health store: the mtimes of the two day dirs and their newest day file (the hourly
 * sync rewrites today's file, which does not move the dir's mtime), `current.json` and the state journal.
 * Changes exactly when a source the response reads changes; a stat of a handful of paths, no parsing.
 */
export function healthSourceSignature(healthDir: string, userDir: string): string {
  const parts: number[] = [mtimeOf(join(healthDir, "current.json")), mtimeOf(join(userDir, "STATE", "log.jsonl"))]
  for (const src of ["oura", "apple"]) {
    const dir = join(healthDir, "DATA", src)
    parts.push(mtimeOf(dir))
    try {
      const newest = readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().pop()
      parts.push(newest ? mtimeOf(join(dir, newest)) : 0)
    } catch { parts.push(0) }
  }
  return parts.join(":")
}

type HealthLive = ReturnType<typeof readHealthLiveFrom>

/** One reader per store: it re-reads only when `healthSourceSignature` moves, and keeps the last value otherwise. */
export function makeHealthLiveReader(healthDir: string, userDir: string, maxDays: number = HEALTH_LIVE_MAX_DAYS): () => HealthLive {
  let cached: { sig: string; value: HealthLive } | null = null
  return () => {
    const sig = healthSourceSignature(healthDir, userDir)
    if (cached && cached.sig === sig) return cached.value
    const value = readHealthLiveFrom(healthDir, userDir, maxDays)
    cached = { sig, value }
    return value
  }
}

const readHealthLive = makeHealthLiveReader(HEALTH_DIR, USER_DIR)
// /health's trend board offers Year and Lifetime, so it asks for every stored day (`?days=all`); /life keeps the 180-day read.
const readHealthLiveAll = makeHealthLiveReader(HEALTH_DIR, USER_DIR, Number.POSITIVE_INFINITY)

export function readHealthLiveFrom(healthDir: string, userDir: string, maxDays: number = HEALTH_LIVE_MAX_DAYS): {
  current: unknown | null
  daily: HealthDaily[]
  days: HealthDay[]
  journal: HealthJournalDay[]
} {
  let current: unknown = null
  try {
    current = JSON.parse(readFileSync(join(healthDir, "current.json"), "utf8"))
  } catch {}
  const daily: HealthDaily[] = []
  // Union of the newest stored days across sources, keyed by day; Oura first, Apple fills.
  const byDay = new Map<string, HealthDay>()
  for (const [day, j] of readDayDir(join(healthDir, "DATA", "oura"), maxDays)) byDay.set(day, ouraDayRecord(day, j))
  for (const [day, j] of readDayDir(join(healthDir, "DATA", "apple"), maxDays)) byDay.set(day, appleFill(byDay.get(day) ?? null, day, j))
  const sorted = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
  const days = Number.isFinite(maxDays) ? sorted.slice(-maxDays) : sorted
  // `daily` is the original 30-day shape; other pages read it, so it stays byte-compatible.
  for (const d of days.slice(-30)) {
    daily.push({ day: d.day, sleep: d.sleepScore, readiness: d.readiness, activity: d.activity, steps: d.steps, spo2: d.spo2 })
  }
  // The journal is held to the same window as the day rows it is drawn against.
  const first = days[0]?.day ?? ""
  return { current, daily, days, journal: readHealthJournal(userDir).filter(j => j.day >= first) }
}

const HEALTH_UNSET_REASON = "No health data is connected yet: no sleep or activity readings, no lab results, and the health notes hold only the shipped template."

function handleLifeHealth(params?: URLSearchParams): Response {
  try {
    const files = readDirMdFiles(HEALTH_DIR)
    // Also check for lab results
    const labFiles = existsSync(HEALTH_DIR)
      ? readdirSync(HEALTH_DIR).filter(f => f.startsWith("lab_results"))
      : []

    // Freshness: lab file names encode dates; content date on structured files.
    // Most recent lab result wins when fresher than content dates.
    const freshnessEntries: Array<{ name: string; content?: string; sourceDate?: string | null }> = []
    for (const lab of labFiles) {
      freshnessEntries.push({ name: lab, sourceDate: parseFilenameDate(lab) })
    }
    for (const structured of ["CONDITIONS.md", "MEDICATIONS.md", "SUPPLEMENTS.md", "FITNESS.md", "NUTRITION.md", "METRICS.md", "HISTORY.md"]) {
      freshnessEntries.push({ name: structured, content: readMd(join(HEALTH_DIR, structured)) })
    }
    const live = params?.get("days") === "all" ? readHealthLiveAll() : readHealthLive()
    // Keep the age of each curated file visible. When live readings exist,
    // use their newest date for the page's freshness verdict.
    let freshness = computeFreshness(freshnessEntries)
    const newestLive = live.days.length > 0 ? live.days[live.days.length - 1].day : null
    if (newestLive) {
      // Compare against local midnight because provider day keys represent local calendar days.
      const daysOld = Math.max(0, Math.floor((Date.now() - new Date(newestLive + "T00:00:00").getTime()) / 86_400_000))
      const liveRow: FreshnessFile = { name: "Health pipeline (Oura / Apple)", date: newestLive, source: "state" }
      freshness = {
        ...freshness,
        dataDate: newestLive,
        label: new Date(newestLive + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }),
        daysOld,
        // Same bands the file check uses; a pipeline that stops shows aging, then stale.
        tier: daysOld < 30 ? "fresh" : daysOld < 120 ? "aging" : "stale",
        perFile: [liveRow, ...freshness.perFile],
      }
    }

    // No reading, no lab record, no journal day and no curated file of the reader's: never set up (Pulse ISA F67).
    const healthUnset = live.days.length === 0 && live.current == null && live.journal.length === 0 && labFiles.length === 0 && userDirNeverSetUp(HEALTH_DIR)
    return Response.json({
      ...(healthUnset ? { configured: false, reason: HEALTH_UNSET_REASON } : {}),
      files: files.map(f => ({ name: f.name, sections: f.sections.map(s => s.heading) })),
      conditions: parseSections(readMd(join(HEALTH_DIR, "CONDITIONS.md"))),
      medications: parseSections(readMd(join(HEALTH_DIR, "MEDICATIONS.md"))),
      supplements: parseSections(readMd(join(HEALTH_DIR, "SUPPLEMENTS.md"))),
      fitness: parseSections(readMd(join(HEALTH_DIR, "FITNESS.md"))),
      nutrition: parseSections(readMd(join(HEALTH_DIR, "NUTRITION.md"))),
      routine: parseSections(readMd(join(HEALTH_DIR, "routine.md"))),
      providers: parseSections(readMd(join(HEALTH_DIR, "PROVIDERS.md"))),
      metrics: parseSections(readMd(join(HEALTH_DIR, "METRICS.md"))),
      history: parseSections(readMd(join(HEALTH_DIR, "HISTORY.md"))),
      labReports: labFiles,
      // Every lab record as panels and markers for the Labs tab (Pulse ISA F61).
      labs: buildLabs(labFiles.map((f) => ({ name: f, text: readMd(join(HEALTH_DIR, f)) }))),
      live,
      freshness,
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── GET /api/life/finances/recurring ──
// MRR and ARR by category, built by the recurring-revenue builder in the finances tools (Pulse ISA F31). Served as written.
function handleLifeFinancesRecurring(): Response {
  const path = join(FINANCES_DIR, "recurring.json")
  if (!existsSync(path)) return Response.json({ configured: false, reason: "No recurring revenue history has been built yet. Once your subscription and books history is gathered, monthly and yearly recurring revenue draw here." })
  try {
    return new Response(readFileSync(path), { headers: { "content-type": "application/json" } })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── GET /api/life/finances/signups ──
// Each product's new accounts and where they came from, kept by ProductSignups.ts (Pulse ISA F72). Served as written.
function handleLifeFinancesSignups(): Response {
  const path = join(FINANCES_DIR, "product-signups.json")
  if (!existsSync(path)) return Response.json({ configured: false, reason: "No product signups have been read yet. Once a product's admin key is on this machine and the hourly read has run, its new accounts and where they came from draw here." })
  try {
    return new Response(readFileSync(path), { headers: { "content-type": "application/json" } })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── GET /api/life/finances ──

// ISO 4217 code driving the Finances tab's number formatting. Reads
// [principal].currency from LIFEOS_CONFIG.toml; missing config, missing key,
// or a malformed TOML all fall back to "USD" rather than failing the request
// (same fail-open contract as loadYaml() above).
function resolveFinanceCurrency(): string {
  try {
    return loadLifeosConfig().principal.currency || "USD"
  } catch {
    return "USD"
  }
}

// PLAN.md parsers. The forward-plan file is human-authored markdown; these
// turn its `## Flywheel` ordered list into stages and any pipe-table (e.g.
// `## Targets`) into headers+rows. All plan CONTENT lives in PLAN.md — these
// only shape it. Reuses parseSections for the narrative sections.
function parseFlywheelBody(body: string): { n: number; stage: string; text: string }[] {
  const out: { n: number; stage: string; text: string }[] = []
  for (const line of body.split("\n")) {
    const m = line.match(/^\s*(\d+)\.\s+\*\*(.+?)\*\*\s*[—–-]\s*(.+)$/)
    if (m) out.push({ n: parseInt(m[1], 10), stage: m[2].trim(), text: m[3].trim() })
  }
  return out
}

function parseMarkdownTable(body: string): { headers: string[]; rows: string[][] } | null {
  const cells = (l: string) => l.split("|").slice(1, -1).map(c => c.replace(/\*\*/g, "").trim())
  const isSep = (l: string) => /^\|[\s|:-]+\|?$/.test(l)
  const lines = body.split("\n").map(l => l.trim()).filter(l => l.startsWith("|"))
  if (lines.length < 2) return null
  const headers = cells(lines[0])
  const rows = lines.slice(1).filter(l => !isSep(l)).map(cells).filter(r => r.some(c => c))
  if (!headers.length || !rows.length) return null
  return { headers, rows }
}

/**
 * A "these accounts are closed" notice at the top of INVESTMENTS.md, as a blockquote line that says
 * `closed`. The Investments
 * card labels its figures as closed accounts when this is present, instead of presenting an old
 * snapshot as current (Pulse ISA ISC-58 addendum). `closedOn` is the first date in the notice.
 */
export function investmentsClosedNotice(raw: string): { notice: string; closedOn: string | null } | null {
  for (const line of raw.split("\n")) {
    if (!/^>\s/.test(line) || !/\bclosed\b/i.test(line)) continue
    const text = line.replace(/^>\s*/, "").replace(/\*\*|`/g, "").trim()
    return { notice: text, closedOn: text.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1] ?? null }
  }
  return null
}

async function handleLifeFinances(): Promise<Response> {
  try {
    const stateJson = readMd(join(FINANCES_DIR, "state.json"))
    let state = {}
    try { state = JSON.parse(stateJson) } catch {}

    const incomeRaw = readMd(join(FINANCES_DIR, "INCOME.md"))
    const expensesRaw = readMd(join(FINANCES_DIR, "EXPENSES.md"))
    const accountsRaw = readMd(join(FINANCES_DIR, "ACCOUNTS.md"))
    const investmentsRaw = readMd(join(FINANCES_DIR, "INVESTMENTS.md"))
    const taxesRaw = readMd(join(FINANCES_DIR, "TAXES.md"))
    const planRaw = readMd(join(FINANCES_DIR, "PLAN.md"))

    // Freshness: state.json.last_run is the authoritative statement-processing
    // timestamp; per-file content dates are a fallback for files the user
    // writes by hand. See freshness helpers above for the source priority.
    const stateLastRun = (state as any)?.last_run ?? null
    const vendorsRaw = readMd(join(FINANCES_DIR, "vendors.yaml"))
    const obligationsRaw = readMd(join(FINANCES_DIR, "obligations.yaml"))

    // Per-card freshness — each card surfaces its own indicator pulling
    // only from the files it actually depends on. The composite `freshness`
    // is preserved for the page header / Income hero.
    // Composite (page-level) freshness: when a books export exists it follows
    // the LIVE data sources; the hand-written docs each carry their own
    // per-card pill, so the composite no longer inherits the oldest document.
    const qboPnlForFreshness = readQboPnlMonthly()
    const freshness = qboPnlForFreshness?.asOf
      ? computeFreshness([
          { name: "QBO books export", sourceDate: qboPnlForFreshness.asOf },
        ])
      : computeFreshness([
          { name: "Statement imports (state.json)", sourceDate: stateLastRun },
          { name: "INCOME.md", content: incomeRaw },
          { name: "EXPENSES.md", content: expensesRaw },
          { name: "ACCOUNTS.md", content: accountsRaw },
          { name: "INVESTMENTS.md", content: investmentsRaw },
          { name: "TAXES.md", content: taxesRaw },
        ])
    const qboPnl = readQboPnlMonthly()
    const freshnessIncome = computeFreshness(
      qboPnl?.asOf
        ? [{ name: "QBO P&L export", sourceDate: qboPnl.asOf }]
        : [
            { name: "Statement imports (state.json)", sourceDate: stateLastRun },
            { name: "INCOME.md", content: incomeRaw },
          ],
    )
    // Outbound freshness follows the LIVE sources: the expense ledger
    // (expenses.json meta.updated) and the statement/books aggregate
    // (statement-spend.jsonl header). The legacy hand-edited yaml files only
    // count when no ledger exists — a stale yaml must not mark fresh data
    // stale, and a fresh yaml must not mask a dead pipeline.
    const ledgerPathForFreshness = join(FINANCES_DIR, "expenses.json")
    let ledgerUpdatedAt: string | null = null
    try {
      if (existsSync(ledgerPathForFreshness)) {
        ledgerUpdatedAt = JSON.parse(readFileSync(ledgerPathForFreshness, "utf-8"))?.meta?.updated ?? null
      }
    } catch { /* unreadable ledger → fall back to yaml freshness */ }
    const spendGeneratedAt = readStatementSpendJsonl().generated_at
    const freshnessOutbound = computeFreshness(
      ledgerUpdatedAt || spendGeneratedAt
        ? [
            { name: "expenses.json (ledger)", sourceDate: ledgerUpdatedAt },
            { name: "statement-spend.jsonl", sourceDate: spendGeneratedAt },
          ]
        : [
            { name: "EXPENSES.md", content: expensesRaw },
            { name: "vendors.yaml", content: vendorsRaw },
            { name: "obligations.yaml", content: obligationsRaw },
          ],
    )
    // Accounts card freshness follows the document itself plus the newest books
    // export — state.json.last_run only tracks the statement-import pipeline and
    // was pinning this card stale even after the doc was reviewed and refreshed.
    // A document with generated figures (FinanceCards.ts) dates by them; one without keeps its own
    // "Last updated" line (Pulse ISA ISC-562). Investments is never generated (ISC-564).
    const freshnessAccounts = computeFreshness([
      documentDateEntry("ACCOUNTS.md", accountsRaw),
      ...(qboPnl?.asOf ? [{ name: "QBO books export", sourceDate: qboPnl.asOf }] : [{ name: "Statement imports (state.json)", sourceDate: stateLastRun }]),
    ])
    const freshnessInvestments = computeFreshness([
      { name: "INVESTMENTS.md", content: investmentsRaw },
    ])
    const freshnessTaxes = computeFreshness([
      documentDateEntry("TAXES.md", taxesRaw),
    ])
    const freshnessPlan = computeFreshness([
      documentDateEntry("PLAN.md", planRaw),
    ])
    const freshnessOverall = qboPnl?.asOf || ledgerUpdatedAt
      ? computeFreshness([
          { name: "QBO P&L export", sourceDate: qboPnl?.asOf ?? null },
          { name: "expenses.json (ledger)", sourceDate: ledgerUpdatedAt },
        ])
      : freshness

    // ── Forward financial plan (Plan tab) ──
    // parseSections gives the narrative cards; parseFlywheelBody turns the
    // `## Flywheel` ordered list into loop stages; the `## Targets` pipe-table
    // becomes a structured table. Nothing here is hardcoded — all from PLAN.md.
    const planSections = parseSections(planRaw)
    const flywheelSection = planSections.find(s => /^flywheel$/i.test(s.heading))
    const planFlywheel = flywheelSection ? parseFlywheelBody(flywheelSection.body) : []
    const targetsSection = planSections.find(s => /^targets/i.test(s.heading))
    const planTargets = targetsSection ? parseMarkdownTable(targetsSection.body) : null
    const plan = {
      present: planSections.length > 0,
      flywheel: planFlywheel,
      targets: planTargets,
      sections: planSections,
    }

    // Pull numeric flow data from the first summary table in each file:
    // INCOME.md's "Annual Income Estimate", EXPENSES.md's "Annual Expense
    // Summary". parseCurrencyTable finds the first pipe-table, skips any Total
    // rows, and resolves the amount column by header name rather than assuming
    // column 1 (see that function). The shipped INCOME.md template is bulleted
    // prose with no table at all, so a fresh install reads zero income here
    // until the user runs the Finances interview or writes a table — the
    // per-source bullet keys are too heterogeneous to sum without guessing.
    const incomeStreams = parseCurrencyTable(incomeRaw)
    const expenseCategories = parseCurrencyTable(expensesRaw)
    const annualIncome = incomeStreams.length ? incomeStreams.reduce((s, r) => s + r.annual, 0) : parseExpectedMonthlyIncome(incomeRaw)
    const annualExpenses = expenseCategories.reduce((s, r) => s + r.annual, 0)
    const monthlyIncome = annualIncome / 12
    const monthlyExpenses = annualExpenses / 12
    const net = annualIncome - annualExpenses

    // ── v2 envelope: Income / Outbound / Overall ──

    const vendorsYaml = loadYaml<{ vendors?: VendorYaml[] }>(join(FINANCES_DIR, "vendors.yaml"))
    const obligationsYaml = loadYaml<{ obligations?: ObligationYaml[] }>(join(FINANCES_DIR, "obligations.yaml"))
    // Normalize both known on-disk shapes. The shipped install
    // templates use a legacy shape ({name, purpose, category, direction, match}
    // and {vendor, amount: "$X", frequency}) with no `id`, which crashed the
    // endpoint (`v.id.toLowerCase()` on undefined) and left the dashboard on an
    // infinite spinner. Coerce legacy entries into the code shape; entries with
    // no usable name are dropped rather than crashing.
    const slugify = (s: string) => s.toLowerCase().trim().replace(/\s+/g, "_")
    const vendors: VendorYaml[] = (vendorsYaml?.vendors ?? [])
      .filter((v: any) => v && (typeof v.id === "string" || typeof v.name === "string"))
      .map((v: any): VendorYaml => ({
        ...v,
        id: typeof v.id === "string" ? v.id : slugify(v.name),
        name: v.name ?? v.id,
        scope: v.scope ?? "mixed",
        cadence: v.cadence ?? "monthly",
        source: v.source ?? "manual",
      }))
    const FREQUENCY_TO_CADENCE: Record<string, ObligationYaml["cadence"]> = {
      monthly: "monthly", annual: "annual", quarterly: "quarterly", "one-time": "one_time",
    }
    const obligations: ObligationYaml[] = (obligationsYaml?.obligations ?? [])
      .filter((o: any) => o && (typeof o.id === "string" || typeof o.name === "string" || typeof o.vendor === "string"))
      .map((o: any): ObligationYaml => {
        const name = o.name ?? o.vendor ?? o.id
        const scope = o.scope
        // Share the table parser so a symbol-prefixed, magnitude-suffixed, or
        // negative `amount:` string parses the same way an EXPENSES.md cell does.
        const amount = typeof o.amount_usd === "number"
          ? o.amount_usd
          : parseCurrencyCell(String(o.amount ?? ""))
        return {
          ...o,
          id: typeof o.id === "string" ? o.id : slugify(name),
          name,
          // Honour an explicit scope when the file states one. Hardcoding this
          // mislabelled every business-paid obligation as personal. Unrecognized
          // values fall back rather than leaking a bad string into the envelope.
          scope: scope === "business" || scope === "mixed" ? scope : "personal",
          cadence: o.cadence ?? FREQUENCY_TO_CADENCE[o.frequency] ?? "variable",
          amount_usd: amount,
          category: o.category ?? "other",
        }
      })
    // The expense ledger (expenses.json) is the single source of truth for
    // money-out when it exists: its active subscription lines REPLACE the
    // hand-maintained vendors.yaml list, so the Expenses cards always show the
    // ledger's current state. vendors.yaml remains the fallback for installs
    // without a ledger. Collector overrides still apply by matching name.
    interface LedgerSubLine { id?: string; vendor?: string; item?: string; category?: string; scope?: string; cycle?: string; amount?: number | null; status?: string; note?: string }
    let ledgerVendorLines: VendorYaml[] = []
    try {
      const lp = join(FINANCES_DIR, "expenses.json")
      if (existsSync(lp)) {
        const led = JSON.parse(readFileSync(lp, "utf-8"))
        const CYCLE_TO_MONTHLY: Record<string, number> = { monthly: 1, annual: 1 / 12, quarterly: 1 / 3, weekly: 52 / 12 }
        ledgerVendorLines = ((led?.subscriptions ?? []) as LedgerSubLine[])
          .filter(l => (l.status === "active" || l.status === "needs-amount") && (l.vendor || l.id))
          .map(l => {
            const monthly = typeof l.amount === "number" ? l.amount * (CYCLE_TO_MONTHLY[l.cycle ?? "monthly"] ?? 1) : 0
            const oldMatch = vendors.find(v => {
              const a = (v.name ?? v.id).toLowerCase(); const b = String(l.vendor ?? l.id).toLowerCase()
              return a.includes(b) || b.includes(a)
            })
            return {
              id: l.id ?? slugify(String(l.vendor)),
              name: `${l.vendor}${l.item ? ` — ${l.item}` : ""}`,
              scope: (l.scope === "business" || l.scope === "personal" || l.scope === "mixed" ? l.scope : "mixed") as VendorYaml["scope"],
              cadence: (l.cycle === "annual" ? "annual" : "monthly") as VendorYaml["cadence"],
              source: "manual",
              manual_monthly_usd: Math.round(monthly * 100) / 100,
              tags: l.category ? [l.category] : undefined,
              notes: l.note ?? (monthly === 0 ? "amount not yet priced" : undefined),
              collector: oldMatch?.collector,
            } as VendorYaml
          })
      }
    } catch { /* unreadable ledger → vendors.yaml fallback */ }
    const vendorSource: VendorYaml[] = ledgerVendorLines.length > 0 ? ledgerVendorLines : vendors

    const collectorData = readVendorCostsJsonl()
    const spendBundle = readStatementSpendJsonl()
    const spendInsights = buildSpendInsights(spendBundle.records)

    // Resolve each vendor's monthly spend.
    // Priority: collector JSONL (≤35d) > manual_monthly_usd > manual_annual_usd/12.
    interface ResolvedLine {
      id: string
      name: string
      scope: string
      monthly_usd: number
      annual_usd: number
      source: "collector" | "manual" | "unconfigured"
      cadence: string
      tags?: string[]
      notes?: string
      collector?: string
      basis?: string
    }

    // When the CFO skill is installed, its reconciled view is the source of truth
    // for vendor and obligation lines: it already applied invoices, vendor APIs and
    // statements per line, and it counts lines that share one invoice as one group.
    // Resolving collector data a second time here would double-count them. The view
    // is computed from the ledger on every request and never stored, so a ledger
    // edit shows on the next load.
    interface CfoSnapLine { id: string; vendor: string; item: string; category: string; scope: string; monthly_usd: number | null; basis: string; source: string; members?: string[] }
    let cfoSnap: any = null
    try {
      const cfoCli = join(getSkillsDir(), PRIVATE_SKILL_NAMES.cfo, "Tools", "Cfo.ts")
      if (existsSync(cfoCli)) {
        // Async so a slow ledger read never stalls the rest of the server.
        const stdout = await new Promise<string>((resolve, reject) =>
          execFile("bun", [cfoCli, "snapshot", "--json"], { encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024 * 1024 }, (err, out, errOut) =>
            err ? reject(new Error(`${err.message} ${String(errOut).slice(0, 200)}`)) : resolve(out)))
        if (stdout.trim()) cfoSnap = JSON.parse(stdout)
      }
    } catch (e) { console.error(`[finances] Cfo.ts snapshot failed: ${(e as Error).message}`); cfoSnap = null }
    // "Owed to you": the Recover intent's summary, passed through to the page untouched. It carries amounts and
    // capped titles for the principal's own screen, so it is never logged, cached or stored here.
    const recoverySummary = await loadRecoverySummary(join(getSkillsDir(), PRIVATE_SKILL_NAMES.cfo, "Tools", "Recover.ts"))
    const cfoResolved: ResolvedLine[] | null = Array.isArray(cfoSnap?.lines)
      ? (cfoSnap.lines as CfoSnapLine[]).map(l => ({
          id: l.id,
          name: l.item ? `${l.vendor} — ${l.item}` : l.vendor,
          scope: l.scope,
          monthly_usd: l.monthly_usd ?? 0,
          annual_usd: Math.round((l.monthly_usd ?? 0) * 12 * 100) / 100,
          source: l.basis === "invoice" || l.basis === "api" ? "collector" : l.monthly_usd == null ? "unconfigured" : "manual",
          cadence: "monthly",
          tags: [l.category],
          notes: `${l.basis}: ${l.source}${l.members ? ` (${l.members.length} ledger lines)` : ""}`,
          basis: l.basis,
        }))
      : null
    const cfoSummary = cfoSnap?.totals
      ? {
          generated_at: cfoSnap.generated_at,
          totals: cfoSnap.totals,
          discrepancies: cfoSnap.discrepancies ?? [],
          unledgered: (cfoSnap.unledgered ?? []).slice(0, 8),
          unledgered_count: (cfoSnap.unledgered ?? []).length,
          ai: cfoSnap.ai ?? null,
          delta: cfoSnap.delta ?? null,
          sources: cfoSnap.sources ?? [],
          alerts: cfoSnap.alerts ?? [],
          breakdown: cfoSnap.breakdown ?? null,
          // Recurring statement charges no bucket counted (the named ones carry a "statement:" item id).
          breakdown_not_counted_monthly: (() => {
            const counted = new Set<string>((cfoSnap.breakdown?.buckets ?? []).flatMap((b: any) => b.items.map((i: any) => i.id)))
            return Math.round((cfoSnap.unledgered ?? []).filter((u: any) => !counted.has(`statement:${String(u.merchant).toLowerCase().replace(/[^a-z0-9]+/g, "")}`)).reduce((s: number, u: any) => s + u.monthly_avg_usd, 0) * 100) / 100
          })(),
        }
      : null

    const resolvedVendors: ResolvedLine[] = cfoResolved ?? vendorSource.map(v => {
      const hit = collectorData.get(v.id) ?? (v.collector ? collectorData.get(v.collector) : undefined)
      if (hit) {
        return {
          id: v.id,
          name: v.name ?? v.id,
          scope: v.scope,
          monthly_usd: Math.round(hit.cost_usd * 100) / 100,
          annual_usd: Math.round(hit.cost_usd * 12 * 100) / 100,
          source: "collector",
          cadence: v.cadence,
          tags: v.tags,
          notes: v.notes,
          collector: v.collector,
        }
      }
      const monthly = v.manual_monthly_usd ??
        (v.manual_annual_usd ? v.manual_annual_usd / 12 : 0)
      return {
        id: v.id,
        name: v.name ?? v.id,
        scope: v.scope,
        monthly_usd: Math.round(monthly * 100) / 100,
        annual_usd: Math.round(monthly * 12 * 100) / 100,
        source: monthly > 0 ? "manual" : "unconfigured",
        cadence: v.cadence,
        tags: v.tags,
        notes: v.notes,
        collector: v.collector,
      }
    })

    const cfoObligations: ResolvedLine[] | null = Array.isArray(cfoSnap?.obligations)
      ? (cfoSnap.obligations as { id: string; name: string; scope: string; category: string | null; cadence: string; monthly_usd: number | null; note?: string }[]).map(o => ({
          id: o.id,
          name: o.name ?? o.id,
          scope: o.scope,
          monthly_usd: o.monthly_usd ?? 0,
          annual_usd: Math.round((o.monthly_usd ?? 0) * 12 * 100) / 100,
          source: o.monthly_usd == null ? "unconfigured" : "manual",
          cadence: o.cadence,
          tags: [o.category ?? "other"],
          notes: o.note,
        }))
      : null
    const resolvedObligations: ResolvedLine[] = cfoObligations ?? obligations.map(o => {
      const monthly = cadenceToMonthly(o.amount_usd, o.cadence)
      return {
        id: o.id,
        name: o.name ?? o.id,
        // Second place the same field was flattened; fixing only the normalizer
        // above has no visible effect because this override runs after it.
        scope: o.scope,
        monthly_usd: Math.round(monthly * 100) / 100,
        annual_usd: Math.round(monthly * 12 * 100) / 100,
        source: "manual",
        cadence: o.cadence,
        tags: [o.category],
        notes: o.notes,
      }
    })

    // "Other" outbound = EXPENSES.md rows whose label doesn't match any vendor
    // or obligation. Keeps legacy subscriptions, personal lifestyle, etc.
    // Matching is case-insensitive substring in either direction.
    // Guarded + empty-filtered: a missing id/name must neither throw nor add
    // "" to the set (an empty known label substring-matches every expense row).
    // Only suppress an EXPENSES.md row when the matching vendor/obligation actually
    // contributes spend. A £0 "unconfigured" entry — every row of the shipped sample
    // vendors.yaml, until a user clears it — has nothing to double-count, so letting
    // it match silently deleted real expenses from the outbound total.
    const contributes = (l: ResolvedLine) => l.monthly_usd > 0 || l.annual_usd > 0
    const knownLabels = new Set<string>([
      ...resolvedVendors.filter(contributes).map(v => (v.name ?? v.id ?? "").toLowerCase()),
      ...resolvedVendors.filter(contributes).map(v => (v.id ?? v.name ?? "").toLowerCase()),
      ...resolvedObligations.filter(contributes).map(o => (o.name ?? o.id ?? "").toLowerCase()),
    ].filter(Boolean))
    // Category totals in EXPENSES.md can summarize the same spend as itemized rows.
    // Use them only when the ledger has no spend so the template still works (ISC-524).
    const ledgerCarriesSpend = resolvedVendors.some(contributes) || resolvedObligations.some(contributes)
    const otherOutbound: ResolvedLine[] = (ledgerCarriesSpend ? [] : expenseCategories)
      .filter(e => {
        const lower = e.label.toLowerCase()
        for (const known of knownLabels) {
          if (lower.includes(known) || known.includes(lower)) return false
        }
        return true
      })
      .map(e => ({
        id: e.label.toLowerCase().replace(/\s+/g, "_"),
        name: e.label,
        scope: "mixed",
        monthly_usd: Math.round((e.annual / 12) * 100) / 100,
        annual_usd: e.annual,
        source: "manual" as const,
        cadence: "annual",
        tags: ["legacy"],
      }))

    const outboundVendorsAnnual = resolvedVendors.reduce((s, v) => s + v.annual_usd, 0)
    const outboundObligationsAnnual = resolvedObligations.reduce((s, o) => s + o.annual_usd, 0)
    const outboundOtherAnnual = otherOutbound.reduce((s, o) => s + o.annual_usd, 0)
    const outboundAnnual = outboundVendorsAnnual + outboundObligationsAnnual + outboundOtherAnnual
    const outboundMonthly = outboundAnnual / 12

    // Income: FINANCES/income.json (books for the months the P&L export covers, live
    // payment-provider and agency sheets after it) wins; then the bare P&L export; then
    // INCOME.md's table for installs with neither.
    let incomeJson: { updated?: string; total_ttm?: number; window?: { from: string; to: string }; streams?: { stream: string; ttm: number }[]; history?: { month: string; source: string; partial?: boolean; total: number; by_stream: Record<string, number> }[] } | null = null
    try {
      const raw = readMd(join(FINANCES_DIR, "income.json"))
      if (raw.trim()) incomeJson = JSON.parse(raw)
    } catch { incomeJson = null }
    const incomeJsonStreams = incomeJson?.streams?.length && Number.isFinite(incomeJson.total_ttm)
      ? incomeJson.streams.map(s => ({ label: s.stream, annual: Math.round(s.ttm) }))
      : null
    const incomeStreamsEff = incomeJsonStreams ?? (qboPnl?.streams?.length ? qboPnl.streams : incomeStreams)
    const annualIncomeEff = incomeJsonStreams ? Number(incomeJson!.total_ttm) : qboPnl ? qboPnl.totalIncome : annualIncome
    const monthlyIncomeEff = annualIncomeEff / 12

    // Income breakdown with MRR estimate (membership + any annual/12 stream).
    const mrrAnnualMarkers = /membership|subscription|substack|beehiiv|patreon/i
    const mrrAnnual = incomeStreamsEff
      .filter(s => mrrAnnualMarkers.test(s.label))
      .reduce((sum, s) => sum + s.annual, 0)
    const mrrMonthly = mrrAnnual / 12

    // Effective tax rate from TAXES.md for post-tax overall.
    const { rate: effectiveTaxRate, source: effectiveTaxRateSource } = parseEffectiveTaxRate(taxesRaw)
    // Net compares like with like: when the books cover every month of the income window, spending is the books' spend
    // over those months (including payroll, commissions, and taxes). Otherwise use the ledger's recurring rate.
    const qboHistory = readQboPnlHistory()
    const win = incomeJson?.window
    const booksWindow = win && qboHistory ? qboHistory.months.filter(m => m.month >= win.from && m.month <= win.to) : []
    const booksOutAnnual = win && booksWindow.length === 12 ? booksWindow.reduce((s, m) => s + m.outbound, 0) : null
    const outboundForNet = booksOutAnnual ?? outboundAnnual
    const overallAnnual = annualIncomeEff - outboundForNet
    const netPreTax = overallAnnual
    const netPostTax = overallAnnual * (1 - effectiveTaxRate)
    const overallMonthly = overallAnnual / 12

    // 12-month trend: real per-month Income / Expenses / Net from the QBO P&L
    // whenever books data exists; the flat-baseline placeholder only for
    // installs with no export yet.
    const trend = qboPnl?.trend?.length
      ? qboPnl.trend
      : trendMonths().map((month) => {
          return {
            month,
            income: Math.round(annualIncomeEff / 12),
            outbound: Math.round(outboundMonthly),
            net: Math.round(overallMonthly),
          }
        })

    // An operator-side sponsorship report writes FINANCES/sponsorships.json.
    // Bookings, not revenue: rendered beside the
    // income numbers, never summed into them (the books' income accounts are revenue of record). Absent
    // file → null, same fail-open contract as every other optional source here.
    let sponsorships: Record<string, unknown> | null = null
    try {
      const raw = readMd(join(FINANCES_DIR, "sponsorships.json"))
      if (raw.trim()) sponsorships = JSON.parse(raw)
    } catch { sponsorships = null }
    const freshnessSponsorships = sponsorships?.updated
      ? computeFreshness([{ name: "sponsorships.json", sourceDate: String(sponsorships.updated) }])
      : null

    const v2 = {
      version: 2,
      income: {
        streams: incomeStreamsEff,
        annual: annualIncomeEff,
        monthly: monthlyIncomeEff,
        mrr_monthly: Math.round(mrrMonthly),
        mrr_annual: mrrAnnual,
        source: incomeJsonStreams ? "income.json" : qboPnl ? "qbo-pnl" : "INCOME.md",
        updated: incomeJsonStreams ? incomeJson!.updated ?? null : qboPnl?.asOf ?? null,
        window: incomeJsonStreams ? incomeJson!.window ?? null : null,
        // Every month by stream, for the date filter; null until the income builder writes it.
        history: incomeJsonStreams ? incomeJson!.history ?? null : null,
      },
      sponsorships,
      outbound: {
        vendors: resolvedVendors,
        obligations: resolvedObligations,
        other: otherOutbound,
        annual: Math.round(outboundAnnual),
        monthly: Math.round(outboundMonthly),
        vendors_annual: Math.round(outboundVendorsAnnual),
        obligations_annual: Math.round(outboundObligationsAnnual),
        other_annual: Math.round(outboundOtherAnnual),
      },
      overall: {
        net_pre_tax_annual: Math.round(netPreTax),
        net_pre_tax_monthly: Math.round(netPreTax / 12),
        net_post_tax_annual: Math.round(netPostTax),
        net_post_tax_monthly: Math.round(netPostTax / 12),
        effective_tax_rate: effectiveTaxRate,
        effective_tax_rate_source: effectiveTaxRateSource,
        trend,
        // What the net subtracts: the books' spend over the income window, or the ledger's rate when the books fall short.
        outbound_annual: Math.round(outboundForNet),
        outbound_basis: booksOutAnnual !== null ? "books" : "ledger",
        // Every month the books hold (income, expenses by account, net), for the date filter.
        history: qboHistory,
      },
      collector_status: {
        configured_vendors: resolvedVendors.filter(v => v.collector).length,
        active_collectors: Array.from(collectorData.keys()),
        jsonl_path: "MEMORY/OBSERVABILITY/vendor-costs.jsonl",
      },
      cfo: cfoSummary,
      recovery: recoverySummary,
      insights: {
        ...spendInsights,
        statement_spend: {
          generated_at: spendBundle.generated_at,
          record_count: spendBundle.records.length,
          jsonl_path: "MEMORY/OBSERVABILITY/statement-spend.jsonl",
        },
      },
    }

    // Nothing from any finance source (no statements, ledger, books export or filled income and expense notes):
    // never set up, which the page reads as the invitation, not as zeros.
    // The finance notes must also be the shipped template's (or absent): accounts or a plan of the reader's with no amounts
    // yet are theirs, and no sample stands in for them.
    const neverSetUp = annualIncome === 0 && annualExpenses === 0 && incomeStreams.length === 0 && !ledgerUpdatedAt && !qboPnl
      && userDirNeverSetUp(FINANCES_DIR)
    return Response.json({
      ...(neverSetUp ? { configured: false, reason: "No finance data is set up yet. Accounts, income, expenses and the plan draw here once statements, a ledger or your finance notes are added." } : {}),
      // v2 envelope
      ...v2,
      currency: resolveFinanceCurrency(),
      // v1 fields preserved (backward compat for existing page.tsx until migrated)
      accounts: parseSections(readMd(join(FINANCES_DIR, "ACCOUNTS.md"))),
      expenses: parseSections(expensesRaw),
      investments: parseSections(investmentsRaw),
      investments_closed: investmentsClosedNotice(investmentsRaw),
      goals: parseSections(readMd(join(FINANCES_DIR, "GOALS.md"))),
      taxes: parseSections(readMd(join(FINANCES_DIR, "TAXES.md"))),
      overview: parseSections(readMd(join(FINANCES_DIR, "FINANCES.md"))),
      plan,
      incomeStreams,
      expenseCategories,
      annualIncome,
      annualExpenses,
      monthlyIncome,
      monthlyExpenses,
      net,
      freshness,
      freshness_per_card: {
        income: freshnessIncome,
        outbound: freshnessOutbound,
        overall: freshnessOverall,
        accounts: freshnessAccounts,
        investments: freshnessInvestments,
        taxes: freshnessTaxes,
        plan: freshnessPlan,
        sponsorships: freshnessSponsorships,
      },
      state,
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── GET /api/life/business ──

// Resolve the active company directory by enumeration, never by a hardcoded name.
// BUSINESS_DIR is the generic parent (USER/WORK/YOUR_COMPANIES); each installer names
// their own company dir, so a literal name here works for exactly one person and
// silently returns empty revenue for everyone else. Only a dir that actually has a
// REVENUE folder qualifies — the old `?? dirs[0]` fallback named an arbitrary company
// as the active one and rendered its README as authoritative. No qualifying dir returns "", which the page reads as a fresh install.
// The rule lives in lib/business-sources.ts, shared with the tab-freshness pill (ISC-19.1).
function resolveCompanyDir(): string {
  return resolveCompanyDirIn(BUSINESS_DIR)
}

function handleLifeBusiness(): Response {
  try {
    const companyDir = resolveCompanyDir()
    // No company folder with a revenue folder means the business was never set up: the shipped folder README is
    // only the scaffold's own text, so none of it is served as if it were this install's business.
    if (!companyDir) {
      return Response.json({
        configured: false,
        reason: "No company is set up yet. Once a company folder with a revenue reports folder exists, its revenue, accounts and deals draw here.",
        latestRevenueReport: "", revenueSummary: "", revenueByProduct: "", revenueAllSections: [], companyOverview: [], businessOverview: [],
      })
    }
    const revenueDir = join(companyDir, "REVENUE")

    // Find most recent revenue report
    let latestRevenue = ""
    let latestRevenueFileName = ""
    const latest = latestRevenueFile(revenueDir)
    if (latest) {
      latestRevenueFileName = latest
      latestRevenue = readMd(join(revenueDir, latest))
    }

    // Parse revenue summary table
    const revenueSections = parseSections(latestRevenue)
    const summarySection = revenueSections.find(s => s.heading === "Summary")
    const revenueByProduct = revenueSections.find(s => s.heading.includes("Product"))

    return Response.json({
      latestRevenueReport: latestRevenueFileName,
      revenueSummary: summarySection?.body || "",
      revenueByProduct: revenueByProduct?.body || "",
      revenueAllSections: revenueSections,
      companyOverview: parseSections(readMd(join(companyDir, "README.md"))),
      businessOverview: parseSections(readMd(join(BUSINESS_DIR, "README.md"))),
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── GET /api/life/growth ──
// Audience growth (newsletter + YouTube + web). Data lives in the USER-zone
// Growth tool (single source of truth shared with the CLI). Cached 10 min —
// cold fetch parallelizes Beehiiv pages to stay quick, warm is instant.

let growthCache: { data: GrowthData; ts: number } | null = null
const GROWTH_TTL_MS = 10 * 60 * 1000

async function handleLifeGrowth(): Promise<Response> {
  try {
    if (growthCache && Date.now() - growthCache.ts < GROWTH_TTL_MS) {
      return Response.json(growthCache.data)
    }
    // Guarded dynamic import: Growth is an optional USER customization. Variable path defeats
    // static resolution so `bun --check` / boot don't fail when the module is absent (fresh install).
    const growthModPath = join(USER_DIR, "CUSTOMIZATIONS", "TOOLS", "Growth")
    const growthMod: any = await import(growthModPath).catch(() => null)
    if (!growthMod?.fetchGrowth) {
      // Match the frontend GrowthData shape so growth/page.tsx renders its
      // "not connected" empty states instead of crashing on missing fields.
      return Response.json({
        generatedAt: new Date().toISOString(),
        newsletter: null,
        youtube: null,
        web: null,
        configured: false,
        reason: "No audience source is connected yet, so there are no newsletter, YouTube or web numbers to draw.",
      })
    }
    const data = (await growthMod.fetchGrowth()) as GrowthData
    growthCache = { data, ts: Date.now() }
    return Response.json(data)
  } catch (err: any) {
    if (growthCache) return Response.json(growthCache.data) // serve stale on error
    return Response.json({ error: err?.message || String(err) }, { status: 500 })
  }
}

// ── GET /api/life/work ──

/**
 * The data rows of the markdown tables in `scope`. A row is skipped by its shape, never its words: a separator
 * row (only dashes, colons, pipes and spaces) and the header row right above it. The old filter dropped any row
 * that contained "Project" or "---" anywhere, so a project whose notes said "Project notes live in the repo"
 * vanished from /life.
 */
export function projectTableRows(scope: string): string[] {
  const table = scope.split("\n").map(l => l.trim()).filter(l => l.startsWith("|"))
  const isSeparator = (l: string) => /^\|[\s:|-]*-[\s:|-]*$/.test(l)
  const rows: string[] = []
  for (let i = 0; i < table.length; i++) {
    const next = table[i + 1]
    if (isSeparator(table[i])) continue
    if (next !== undefined && isSeparator(next)) continue // the header row
    rows.push(table[i])
  }
  return rows
}

function handleLifeWork(): Response {
  try {
    const projectsContent = readMd(PROJECTS_FILE)
    // Parse project table rows, scoped to the "## Projects" / "## Active
    // projects" section when one exists — other tables in the registry
    // (routing aliases, authored tools) otherwise leak their rows in as
    // projects.
    let projectLines = projectTableRows(activeProjectsScope(projectsContent))
      .map(l => {
        const cols = l.split("|").map(c => c.trim()).filter(Boolean)
        return cols.length >= 3 ? { name: cols[0]?.replace(/\*\*/g, ""), path: cols[1], url: cols[2] } : null
      })
      .filter(Boolean)
      .slice(0, 20)
    // Narrative fallback: a PROJECTS.md with no table rows but real `## `
    // headings previously rendered "No active projects tracked" while its
    // data sat right there.
    if (projectLines.length === 0) {
      projectLines = projectsContent.split("\n")
        .filter(l => /^##\s+\S/.test(l))
        .map(l => ({ name: l.replace(/^##\s+/, "").replace(/\*\*/g, "").trim(), path: "", url: "" }))
        .filter(p => p.name.length > 0)
        .slice(0, 20)
    }

    // Current workstreams — unified "## Current State" section, CURRENT.md legacy fallback
    const current = telosSectionOrFile(parseTelosUnified(), "current state", "CURRENT.md")
    const fields = parseBoldFields(current)

    // Active algorithm sessions from work.json
    let activeSessions: any[] = []
    try {
      if (existsSync(WORK_JSON_PATH)) {
        const workData = JSON.parse(readFileSync(WORK_JSON_PATH, "utf-8"))
        const sessions = workData.sessions || {}
        activeSessions = Object.entries(sessions)
          .filter(([slug]) => !isTestFixtureSession(slug))
          .map(([slug, s]: [string, any]) => ({
            slug,
            task: s.task || slug,
            phase: s.phase || "idle",
            progress: s.progress || "0/0",
            effort: s.effort || "standard",
          }))
          .filter((s: any) => s.phase !== "complete" && s.phase !== "idle")
          .slice(0, 10)
      }
    } catch {}

    // No projects file, or only the shipped template's, and no session running: never set up (Pulse ISA F67).
    const projectsUnset = activeSessions.length === 0 && userFileNeverSetUp(readUserFile(PROJECTS_FILE))
    return Response.json({
      ...(projectsUnset ? { configured: false, reason: PROJECTS_UNSET_REASON } : {}),
      projects: projectLines,
      // Live work state first (the active session's ISA), hand-written
      // **Focus:** as the fallback. The TELOS.md § Current State section
      // never carries a Focus field, so the old read was empty on every
      // install.
      currentFocus: activeWorkFocus() || fields.focus || "",
      currentProject: fields.current_project || "",
      activeWorkstreams: fields.active_workstreams || "",
      algorithmSessions: activeSessions,
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

const PROJECTS_UNSET_REASON = "No projects are listed yet: the projects file holds only the shipped template's example row."

// ── GET /api/life/goals ──

function handleLifeGoals(): Response {
  try {
    // Unified sections first, legacy per-topic files as fallback
    const sections = parseTelosUnified()
    const mission = telosSectionOrFile(sections, "mission", "MISSION.md")
    const goalsRaw = telosSectionOrFile(sections, "goals", "GOALS.md")
    const strategies = telosSectionOrFile(sections, "strategies", "STRATEGIES.md")
    const challenges = telosSectionOrFile(sections, "challenges", "CHALLENGES.md")
    const beliefs = telosSectionOrFile(sections, "beliefs", "BELIEFS.md")
    const models = telosSectionOrFile(sections, "models", "MODELS.md")
    const narratives = telosSectionOrFile(sections, "narratives", "NARRATIVES.md")
    const wisdom = telosSectionOrFile(sections, "wisdom", "WISDOM.md")
    const problems = telosSectionOrFile(sections, "problems", "PROBLEMS.md")
    const predictions = telosSectionOrFile(sections, "predictions", "PREDICTIONS.md")
    const frames = telosSectionOrFile(sections, "frames", "FRAMES.md")
    const wrong = telosSectionOrFile(sections, "wrong", "WRONG.md")
    const learned = telosSectionOrFile(sections, "learned", "LEARNED.md")
    const ideas = telosSectionOrFile(sections, "ideas", "IDEAS.md")
    const sparks = telosSectionOrFile(sections, "sparks", "SPARKS.md")
    const timeline = telosTimeline(sections)
    const authors = telosSectionOrFile(sections, "authors", "AUTHORS.md")
    const books = telosSectionOrFile(sections, "books", "BOOKS.md")
    const movies = telosSectionOrFile(sections, "movies", "MOVIES.md")
    const traumas = telosSectionOrFile(sections, "traumas", "TRAUMAS.md")
    const status = telosSectionOrFile(sections, "status", "STATUS.md")
    const telosProjects = telosSectionOrFile(sections, "projects", "PROJECTS.md")
    // TELOS.md is the master file — contains LESSONS and richer content than individual files
    const telosMaster = readMd(join(TELOS_DIR, "TELOS.md"))

    return Response.json({
      // A TELOS that holds only the shipped placeholders was never set up (Pulse ISA F67).
      ...(telosNeverSetUp() ? { configured: false, reason: TELOS_UNSET_REASON } : {}),
      mission: parseSections(mission),
      goals: activeGoalsOnly(parseGoals(goalsRaw)),
      problems: parseSections(problems),
      strategies: parseSections(strategies),
      narratives: parseSections(narratives),
      challenges: parseSections(challenges),
      beliefs: parseBullets(beliefs),
      models: parseSections(models),
      wisdom: parseSections(wisdom),
      predictions: parseSections(predictions),
      frames: parseBullets(frames),
      wrong: parseSections(wrong),
      learned: parseSections(learned),
      ideas: parseSections(ideas),
      authors: parseBullets(authors),
      books: parseBullets(books),
      movies: parseBullets(movies),
      traumas: parseSections(traumas),
      status: parseSections(status),
      telosProjects: parseSections(telosProjects),
      sparks: parseSparkBullets(sparks),
      timelineBlocks: timeline.split("\n").filter(l => l.startsWith("### ")).length,
      timelineRaw: timeline,
      telosMasterRaw: telosMaster,
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── TELOS v7 file editor APIs ──

interface LifeSection {
  heading: string
  body: string
}

interface LifeGoalEntry {
  id: string
  text?: string
  title?: string
  kpi?: string
  target?: string
  pct?: number
}

interface LifeGoalsPayload {
  mission?: unknown
  goals?: unknown
  problems?: unknown
  strategies?: unknown
  challenges?: unknown
}

interface ParsedHeading {
  id: string
  title: string
  body: string
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function asLifeSections(value: unknown): LifeSection[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is LifeSection => (
    isRecord(item) && typeof item.heading === "string" && typeof item.body === "string"
  ))
}

function asLifeGoals(value: unknown): LifeGoalEntry[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is LifeGoalEntry => (
    isRecord(item) && typeof item.id === "string"
  ))
}

function cleanInlineMarkdown(value: string): string {
  return value.replace(/\*\*/g, "").replace(/\*/g, "").trim()
}

function firstParagraph(value: string): string {
  const para = value.split(/\n\s*\n/).find((part) => part.trim().length > 0)
  return cleanInlineMarkdown(para ?? value).replace(/\s+/g, " ").trim()
}

function parseHeadingText(heading: string, prefix: string, body: string): ParsedHeading | null {
  const match = heading.match(new RegExp(`^(${prefix}\\d+[a-z]?)\\s*:\\s*(.+)$`, "i"))
  if (!match) return null
  return { id: match[1], title: cleanInlineMarkdown(match[2]), body }
}

function parseNestedHeadings(body: string, prefix: string): ParsedHeading[] {
  const out: ParsedHeading[] = []
  let current: ParsedHeading | null = null
  let currentBody: string[] = []
  const commit = (): void => {
    if (!current) return
    out.push({ ...current, body: currentBody.join("\n").trim() })
    current = null
    currentBody = []
  }

  for (const line of body.split("\n")) {
    const match = line.match(new RegExp(`^#{2,4}\\s+(${prefix}\\d+[a-z]?)\\s*:\\s*(.+)$`, "i"))
    if (match) {
      commit()
      current = { id: match[1], title: cleanInlineMarkdown(match[2]), body: "" }
      currentBody = []
    } else if (current) {
      currentBody.push(line)
    } else {
      continue
    }
  }
  commit()
  return out
}

function parseSourceHeadings(sections: LifeSection[], prefix: string): ParsedHeading[] {
  const seen = new Set<string>()
  const out: ParsedHeading[] = []
  const add = (entry: ParsedHeading): void => {
    if (seen.has(entry.id)) return
    seen.add(entry.id)
    out.push(entry)
  }

  for (const section of sections) {
    const parsed = parseHeadingText(section.heading, prefix, section.body)
    if (parsed) add(parsed)
    for (const nested of parseNestedHeadings(section.body, prefix)) add(nested)
  }
  return out
}

// ── TELOS file editor: region-aware and hash-guarded ──
//
// GET returns the file, the sha256 of its exact bytes (the base hash), and the
// file split into segments: hand-written text the editor may change, and each
// machine-owned AUTOMATED region (LIFEOS/TOOLS/TelosRegions.ts) as a read-only
// span from its BEGIN line through its END line. PUT carries the base hash back.
// When the file changed since it was loaded (a scheduled region write, a second
// tab, a hand edit) the save is refused with 409 and nothing is written. A save
// that changes or drops any region byte is refused with 422.

const TELOS_FILE_MAX_CHARS = 1_048_576
const SHA256_HEX = /^[0-9a-f]{64}$/

export type TelosFileSegment =
  | { kind: "text"; text: string }
  | { kind: "region"; which: string; text: string }

/** sha256 of the exact file bytes. Covers the regions too, so a region write between load and save is a conflict. */
export function telosFileHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex")
}

/** Split into editable text and read-only region spans. Concatenating every segment's text gives back `content`. */
export function telosFileSegments(content: string): TelosFileSegment[] {
  const out: TelosFileSegment[] = []
  let cursor = 0
  for (const r of [...parseRegions(content).regions].sort((a, b) => a.start - b.start)) {
    const nl = content.indexOf("\n", r.bodyEnd)
    const spanEnd = nl === -1 ? content.length : nl + 1
    if (r.start > cursor) out.push({ kind: "text", text: content.slice(cursor, r.start) })
    out.push({ kind: "region", which: r.which, text: content.slice(r.start, spanEnd) })
    cursor = spanEnd
  }
  if (cursor < content.length || out.length === 0) out.push({ kind: "text", text: content.slice(cursor) })
  return out
}

function regionSpans(content: string): string[] {
  return telosFileSegments(content).flatMap((s) => (s.kind === "region" ? [s.text] : []))
}

function sameSpans(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

async function handleTelosFileGet(searchParams: URLSearchParams): Promise<Response> {
  return telosFileGetResponse(TELOS_DIR, searchParams)
}

export async function telosFileGetResponse(dir: string, searchParams: URLSearchParams): Promise<Response> {
  try {
    const valid = validateTelosFileName(searchParams.get("name"))
    if (!valid.ok) return Response.json({ error: valid.error }, { status: 400 })

    const p = join(dir, valid.name)
    if (!existsSync(p)) {
      return Response.json({ name: valid.name, content: "", mtime: null, missing: true, hash: null, segments: telosFileSegments("") })
    }

    // The allowlisted name can still be a symlink: read only a real path inside the TELOS folder.
    const target = telosConfinedTarget(dir, valid.name)
    if (!target) return Response.json({ error: "refusing to read through a link that leaves the TELOS folder" }, { status: 403 })
    const content = readFileSync(target, "utf8")
    const mtime = statSync(target).mtime.toISOString()
    return Response.json({
      name: valid.name,
      content,
      mtime,
      missing: false,
      hash: telosFileHash(content),
      segments: telosFileSegments(content),
    })
  } catch (err) {
    return Response.json({ error: errorMessage(err) }, { status: 500 })
  }
}

async function handleTelosFilePut(req: Request): Promise<Response> {
  return telosFilePutResponse(TELOS_DIR, req)
}

/**
 * The real path a read or save of `name` reaches, or null when it resolves outside `dir` (a symlink
 * escaping it). Both sides go through realpathSync before the boundary check.
 */
function telosConfinedTarget(dir: string, name: string): string | null {
  const dirReal = realpathSync(dir)
  const p = join(dir, name)
  const real = existsSync(p) ? realpathSync(p) : join(dirReal, name)
  return real === join(dirReal, name) || real.startsWith(dirReal + "/") ? real : null
}

function readIfPresent(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null
}

export async function telosFilePutResponse(dir: string, req: Request, lockOpts: TelosLockOptions = {}): Promise<Response> {
  try {
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 })
    }

    if (!isRecord(body)) return Response.json({ error: "body must be an object" }, { status: 400 })
    const valid = validateTelosFileName(body.name)
    if (!valid.ok) return Response.json({ error: valid.error }, { status: 400 })
    const content = body.content
    if (typeof content !== "string") return Response.json({ error: "content must be a string" }, { status: 400 })
    if (content.length > TELOS_FILE_MAX_CHARS) return Response.json({ error: "content exceeds 1 MiB" }, { status: 400 })
    if (!("baseHash" in body)) {
      return Response.json({ error: "baseHash is required: reload the file and save again" }, { status: 428 })
    }
    const baseHash = body.baseHash
    if (!(baseHash === null || (typeof baseHash === "string" && SHA256_HEX.test(baseHash)))) {
      return Response.json({ error: "baseHash must be a sha256 hex string or null" }, { status: 400 })
    }

    const target = telosConfinedTarget(dir, valid.name)
    if (!target) return Response.json({ error: "refusing to write through a link that leaves the TELOS folder" }, { status: 403 })

    // The read, the hash compare and the rename all run under the one TELOS lock
    // every writer takes, so no other writer can land between the check and the
    // replace. The locked body is synchronous; only the wait for the lock yields.
    try {
      return await withTelosLockAsync(target, (lock) => saveTelosFileLocked(dir, valid.name, target, content, baseHash, lock), lockOpts)
    } catch (err) {
      if (err instanceof TelosLockTimeout) return Response.json({ error: err.message, busy: true }, { status: 503 })
      throw err
    }
  } catch (err) {
    // An invariant breach is a programmer error: fail loud, never fold it into a 500 body.
    if (err instanceof InvariantViolation) throw err
    return Response.json({ error: errorMessage(err) }, { status: 500 })
  }
}

function saveTelosFileLocked(dir: string, name: string, target: string, content: string, baseHash: string | null, lock: TelosLockHandle): Response {
  const current = readIfPresent(target)
  const currentHash = current === null ? null : telosFileHash(current)
  if (currentHash !== baseHash) {
    return Response.json({ error: "the file changed on disk after it was loaded", conflict: true, hash: currentHash }, { status: 409 })
  }
  if (!sameSpans(regionSpans(content), regionSpans(current ?? ""))) {
    return Response.json({ error: "the AUTOMATED regions are machine-owned and read-only here; edit only the hand-written text" }, { status: 422 })
  }

  const dirReal = realpathSync(dir)
  invariant(target === join(dirReal, name) || target.startsWith(dirReal + "/"), `TELOS save target escaped the TELOS folder: ${name}`)
  invariant(sameSpans(regionSpans(content), regionSpans(current ?? "")), "TELOS save would change AUTOMATED region bytes")
  invariant(content.length <= TELOS_FILE_MAX_CHARS, "TELOS save exceeds the size limit")

  // Write beside the target, then rename over it, so a reader never sees a half-written file.
  const mode = current === null ? 0o644 : statSync(target).mode & 0o777
  const tmp = join(dirReal, `.${name}.${process.pid}.${Date.now()}.tmp`)
  try {
    writeFileSync(tmp, content, "utf8")
    chmodSync(tmp, mode)
    // Locked writers cannot land here; this re-check still narrows the window for a
    // writer outside LifeOS (a text editor) that takes no lock.
    const latest = readIfPresent(target)
    const latestHash = latest === null ? null : telosFileHash(latest)
    if (latestHash !== baseHash) {
      unlinkSync(tmp)
      return Response.json({ error: "the file changed on disk after it was loaded", conflict: true, hash: latestHash }, { status: 409 })
    }
    invariant(lock.held(), `TELOS lock on ${name} was lost before the save could replace the file`)
    renameSync(tmp, target)
  } catch (err) {
    if (existsSync(tmp)) unlinkSync(tmp)
    throw err
  }
  const mtime = statSync(target).mtime.toISOString()
  return Response.json({ ok: true, mtime, hash: telosFileHash(content) })
}

// Format-tolerant ID-prefixed entry parser. Reads `## ID: text`, `### ID: text`,
// and `- ID: text` / `- **ID**: text` (with possible multi-line continuation)
// from a raw markdown body. Returns the entries in document order.
//
// Body sub-extraction (new 2026-05-01): if the body contains a line of the
// form `**Summary:** <text>`, the parser also returns that as `summary`.
// Anything after `**Detail:**` (or the rest of the body if no Detail marker)
// becomes `detail`. Both fall back to "" when absent — back-compat preserved
// because consumers that ignore summary/detail just see body unchanged.
export function parseIdEntries(content: string, prefix: string): Array<{ id: string; title: string; body: string; summary: string; detail: string; references: string[] }> {
  if (!content) return []
  type Raw = { id: string; title: string; body: string }
  const raw: Raw[] = []
  const seen = new Set<string>()
  const idRe = new RegExp(`^${prefix}\\d+[a-z]?$`, "i")

  // Pass 1: heading form (## or ###)
  const lines = content.split("\n")
  let cur: { id: string; title: string; body: string[] } | null = null
  for (const line of lines) {
    const h = line.match(new RegExp(`^#{2,4}\\s+(${prefix}\\d+[a-z]?)\\s*:\\s*(.+?)\\s*$`, "i"))
    if (h) {
      if (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        raw.push({ id: cur.id, title: cur.title, body: cur.body.join("\n").trim() })
      }
      cur = { id: h[1], title: cleanInlineMarkdown(h[2]).replace(/\s*\(.*\)\s*$/, "").trim(), body: [] }
    } else if (cur) {
      cur.body.push(line)
    }
  }
  if (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    raw.push({ id: cur.id, title: cur.title, body: cur.body.join("\n").trim() })
  }

  // Pass 2: bullet form `- ID: text` (with possible **bold**) — only IDs not seen above
  let bulletCur: { id: string; title: string; body: string[] } | null = null
  const flushBullet = () => {
    if (!bulletCur) return
    if (!seen.has(bulletCur.id)) {
      seen.add(bulletCur.id)
      // Child lines stay on their own lines: joined with a space, `- KPI: x - Target: y` became one line and the
      // line-anchored pickBulletValue read the Target text as the KPI.
      raw.push({ id: bulletCur.id, title: bulletCur.title, body: bulletCur.body.join("\n").trim() })
    }
    bulletCur = null
  }
  for (const line of lines) {
    const b = line.match(new RegExp(`^-\\s+\\*?\\*?(${prefix}\\d+[a-z]?)\\*?\\*?\\s*:\\s*(.+?)\\s*$`, "i"))
    if (b) {
      flushBullet()
      bulletCur = { id: b[1], title: cleanInlineMarkdown(b[2]), body: [] }
    } else if (bulletCur && /^\s+\S/.test(line)) {
      // Indented continuation line
      bulletCur.body.push(line.trim())
    } else if (bulletCur && line.trim() === "") {
      // blank line ends the bullet entry
      flushBullet()
    } else {
      flushBullet()
    }
  }
  flushBullet()

  // Pass 3: ID-less prose fallback.
  // Each blank-line-separated paragraph is one entry; IDs assigned positionally.
  // Only runs when zero ID-form entries matched — explicit IDs always win.
  if (raw.length === 0) {
    const paras = content
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && !/^-{3,}$/.test(p) && !p.startsWith("#"))
    paras.forEach((p, i) => {
      const pLines = p.split("\n")
      const title = cleanInlineMarkdown(pLines[0].replace(/^-\s+/, "")).trim()
      raw.push({ id: `${prefix.toUpperCase()}${i}`, title, body: pLines.slice(1).join("\n").trim() })
    })
  }

  // Per-entry summary/detail/references extraction. Looks for `**Summary:**`,
  // `**Detail:**`, and `**References:** <comma-separated IDs>`.
  // - If a section is missing, the corresponding field is "" or [].
  // - References parses any IDs (M0, G3, P0, S1, C2, etc.) regardless of order.
  const extractSummaryDetailRefs = (body: string): { summary: string; detail: string; references: string[] } => {
    const summaryMatch = body.match(/(?:^|\n)\s*\*\*Summary:\*\*\s*([^\n]+)/i)
    const detailIdx = body.search(/(?:^|\n)\s*\*\*Detail:\*\*\s*/i)
    const refsMatch = body.match(/(?:^|\n)\s*\*\*References:\*\*\s*([^\n]*)/i)
    const summary = summaryMatch ? cleanInlineMarkdown(summaryMatch[1].trim()) : ""
    let detail = body
    if (detailIdx >= 0) {
      detail = body.slice(detailIdx).replace(/^[^*]*\*\*Detail:\*\*\s*/i, "").trim()
    } else if (summary) {
      detail = body.replace(/(?:^|\n)\s*\*\*Summary:\*\*\s*[^\n]+/i, "").trim()
    }
    const references: string[] = []
    if (refsMatch && refsMatch[1].trim().length > 0) {
      // Match ID tokens like M0, G15, P3, S11, C3a — uppercase prefix (case-
      // insensitive match), digits, optional lowercase suffix preserved.
      // Sub-suffix MUST stay lowercase: C3a and C3b are distinct IDs.
      const tokenRe = /\b([A-Z]+)(\d+)([a-z]?)\b/gi
      let m: RegExpExecArray | null
      while ((m = tokenRe.exec(refsMatch[1])) !== null) {
        const id = m[1].toUpperCase() + m[2] + (m[3] || "").toLowerCase()
        if (!references.includes(id)) references.push(id)
      }
    }
    return { summary, detail, references }
  }

  // Sort by id numeric suffix to keep document order stable
  return raw
    .filter((e) => idRe.test(e.id))
    .sort((a, b) => {
      const an = parseInt(a.id.replace(/\D/g, ""), 10)
      const bn = parseInt(b.id.replace(/\D/g, ""), 10)
      return an - bn
    })
    .map((e) => {
      const { summary, detail, references } = extractSummaryDetailRefs(e.body)
      return { ...e, summary, detail, references }
    })
}

// Pull a single bullet-format `- key: value` line, returning the value or null.
export function pickBulletValue(content: string, key: string): string | null {
  if (!content) return null
  const re = new RegExp(`^[-*]\\s+\\*?\\*?${key}\\*?\\*?\\s*:\\s*(.+?)\\s*$`, "im")
  const m = content.match(re)
  return m ? cleanInlineMarkdown(m[1]) : null
}

// Four Human-3.0 surface dimensions: health, creative freedom, relationships,
// finances. The underlying IDEAL_STATE/ may contain more files (creative,
// freedom, rhythms etc.); the surface composes them. Both Pulse hero rings and
// the shell status line render these four — same source, same numbers.
//
// Composite rule for creative_freedom: average the underlying creative and
// freedom percentages from LIFEOS_STATE.json. An unmeasured source is left out.
//
// `cur: null` means nothing measures the dimension (LIFEOS_STATE.json `pct: null`,
// UpdateLifeosState 1.0.6.0): the dashboard draws a dash, never 0 and never the
// articulation score (Loop ISA ISC-61).
export function buildDimensionsFromIdealState(): Array<{ id: string; label: string; cur: number | null; ideal: number; velo: number | null; color: string }> {
  const idealDir = join(TELOS_DIR, "IDEAL_STATE")
  if (!existsSync(idealDir)) return []

  const statePath = join(TELOS_DIR, "LIFEOS_STATE.json")
  let pcts: Record<string, number> = {}
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as { dimensions?: Record<string, { pct?: number }> }
      for (const [id, d] of Object.entries(parsed.dimensions ?? {})) {
        if (typeof d?.pct === "number") pcts[id] = d.pct
      }
    } catch {
      // LIFEOS_STATE.json corrupt — fall through with every dimension unmeasured
    }
  }

  // Average only measured values. If there are none, return null so the UI draws a dash.
  const avg = (...vals: Array<number | undefined>): number | null => {
    const present = vals.filter((v): v is number => Number.isFinite(v))
    if (present.length === 0) return null
    return Math.round(present.reduce((a, b) => a + b, 0) / present.length)
  }

  // Each surface dim declares how it derives from underlying state. The
  // existence check guards against fully-empty IDEAL_STATE/ on fresh installs;
  // any dim with a corresponding source file (or any source for composites)
  // appears in the output.
  const surfaces: Array<{
    id: string
    label: string
    color: string
    sources: string[]                  // filenames in IDEAL_STATE/ that back this surface
    cur: number | null
  }> = [
    { id: "health",            label: "Health",            color: "--health",        sources: ["HEALTH.md"],
      cur: avg(pcts.health) },
    { id: "creative_freedom",  label: "Creative Freedom",  color: "--creative",      sources: ["CREATIVE.md", "FREEDOM.md"],
      cur: avg(pcts.creative, pcts.freedom) },
    { id: "relationships",     label: "Relationships",     color: "--relationships", sources: ["RELATIONSHIPS.md"],
      cur: avg(pcts.relationships) },
    { id: "finances",          label: "Finances",          color: "--money",         sources: ["MONEY.md", "FINANCES.md"],
      cur: avg(pcts.finances ?? pcts.money) },
  ]

  return surfaces
    .filter((s) => s.sources.some((f) => existsSync(join(idealDir, f))))
    // No dated history of a dimension's value is kept anywhere (LIFEOS_STATE.json holds only the latest), so its velocity is
    // unknown, never zero: the page shows no trend instead of "steady" (public issue #3188).
    .map(({ sources: _sources, ...rest }) => ({ ...rest, ideal: 100, velo: null }))
}

// Reads the unified TELOS.md and splits it into a map of {sectionTitle:
// sectionBody} keyed by H2 header text (case-insensitive, with header decoration
// stripped). Replaces the previous one-file-per-section read pattern. The
// returned map is consumed by handleTelosOverview, which runs parseIdEntries
// on each section's body to extract M0 / G0 / P0 / S0 / C0 IDs as before.
// Prefer the unified TELOS section and fall back to legacy files so both install layouts render consistently.
function telosSectionOrFile(sections: Record<string, string>, sectionKey: string, legacyFile: string): string {
  return sections[sectionKey] || stripMdComments(readMd(join(TELOS_DIR, legacyFile)))
}

// The TELOS horizon section ("<year> — A Day in the Life…") is keyed by its year once the heading's
// decoration is stripped, so it is found by that shape and not by one year; the legacy per-year file is
// the fallback.
function telosTimeline(sections: Record<string, string>): string {
  const body = Object.entries(sections).find(([key, text]) => /^\d{4}$/.test(key) && text)?.[1]
  if (body) return body
  if (!existsSync(TELOS_DIR)) return ""
  const legacy = readdirSync(TELOS_DIR).find(f => /^\d{4}\.md$/.test(f))
  return legacy ? stripMdComments(readMd(join(TELOS_DIR, legacy))) : ""
}

// Sparks are bold-lead bullets ("- **Gardening** — …") under H3 category
// headings. The old read surfaced the H3 categories as the sparks; a legacy
// H3-only file keeps working (falls back to the headings).
export function parseSparkBullets(raw: string): string[] {
  // `(sample)` bullets are the shipped scaffold's shape-showing, not sparks:
  // a scaffold yields no sparks, never its category headings.
  const bullets = raw.split("\n")
    .filter(l => /^[-*]\s+\*\*/.test(l))
    .map(l => l.replace(/^[-*]\s+/, "").replace(/\*\*/g, "").trim())
  if (bullets.length > 0) return bullets.filter(s => !isSampleEntry(s))
  return raw.split("\n").filter(l => l.startsWith("### ")).map(l => l.replace(/^###\s*/, ""))
}

// The "## Projects" / "## Active projects" section of PROJECTS.md when one
// exists, else the whole file.
export function activeProjectsScope(content: string): string {
  return content.split(/^## /m)
    .find((s) => /^(active )?projects( table)?\s*$/i.test(s.split("\n", 1)[0] ?? "")) ?? content
}

function focusIsaPath(root: string, isa: string): string | null {
  const dataRoots = [join(root, "MEMORY"), join(root, "USER")]
  if (!isAbsolute(isa)) {
    if (isa.split(/[\\/]/).includes("..")) return null
    const confined = confinedPath(root, isa)
    if (confined) return confined
    // The configured data roots can themselves be symlinks.
    const candidate = resolve(root, isa)
    for (const dir of dataRoots) {
      const key = rootRelativeKey(resolve(dir), candidate)
      if (key) return confinedPath(dir, key)
    }
    return null
  }

  if (!["ISA.md", "PRD.md"].includes(basename(isa))) return null
  let real: string
  try { real = realpathSync(isa) } catch { return null }
  if (!["ISA.md", "PRD.md"].includes(basename(real))) return null
  for (const dir of [root, ...dataRoots]) {
    try { if (isWithin(real, realpathSync(dir))) return real } catch { /* root not provisioned */ }
  }
  const refs = projectIsaRefs(readMd(join(root, "USER", "PROJECTS.md")), { claudeDir: dirname(root) })
  for (const ref of refs) {
    if (!ref.exists) continue
    try { if (realpathSync(ref.path) === real) return real } catch { /* stale reference */ }
  }
  return null
}

// What is being worked on right now, from the live session registry
// (MEMORY/STATE/work.json): the most recently active non-complete session
// that carries an ISA, preferring Algorithm runs over native ones — the same
// precedence as LIFEOS/TOOLS/current-work-dir.ts. Returns the ISA's H1 title,
// else the slug; "" when nothing is open.
export function activeWorkFocus(workJsonPath: string = WORK_JSON_PATH, root: string = LIFEOS_DIR): string {
  try {
    if (!existsSync(workJsonPath)) return ""
    const sessions = (JSON.parse(readFileSync(workJsonPath, "utf-8")).sessions ?? {}) as Record<string, any>
    const open = Object.entries(sessions).filter(([, s]) => typeof s?.isa === "string" && s.isa && s.phase !== "complete")
    const ts = (s: any) => Date.parse(s.lastToolActivity ?? s.updatedAt ?? "") || 0
    const pick = (xs: [string, any][]) => xs.reduce<[string, any] | null>((b, c) => (!b || ts(c[1]) > ts(b[1]) ? c : b), null)
    const picked = pick(open.filter(([, s]) => s.phase !== "native")) ?? pick(open)
    if (!picked) return ""
    const [slug, s] = picked
    const isa = focusIsaPath(root, s.isa)
    const title = isa ? readMd(isa).match(/^#\s+(.+?)\s*$/m)?.[1] ?? "" : ""
    return title.replace(/^ISA\s*[—–-]\s*/i, "").trim() || slug
  } catch {
    return ""
  }
}

// lifeos-freshness-v1 markers (`<!-- updated: ... by:... -->`) are metadata, not
// content — left in place, parseIdEntries' ID-less prose fallback reads each
// one as a positional entry (M0 rendered as a raw comment in the /telos hero).
function stripMdComments(s: string): string {
  return s.replace(/<!--[\s\S]*?-->/g, "")
}

function parseTelosUnified(): Record<string, string> {
  return parseTelosUnifiedContent(readMd(join(TELOS_DIR, "TELOS.md")))
}

// The machine-owned AUTOMATED regions (LIFEOS/TOOLS/TelosRegions.ts) are cut out
// FIRST. Their fences are HTML comments, so stripping comments first would delete
// the markers and leave the region body behind as if it were hand-written content
// (its bullets would then overwrite the bold fields and the /telos hero).
//
// `keepComments` leaves the remaining HTML comments in each section body. Only the
// freshness-marker reader wants that (`<!-- updated: YYYY-MM-DD by:Name -->` is the
// one comment with meaning); every content reader keeps the default.
export function parseTelosUnifiedContent(raw: string, keepComments = false): Record<string, string> {
  const content = keepComments ? exciseRegions(raw) : stripMdComments(exciseRegions(raw))
  if (!content) return {}
  const sections: Record<string, string> = {}
  const lines = content.split("\n")
  let currentTitle: string | null = null
  let currentBody: string[] = []
  const flush = () => {
    if (currentTitle === null) return
    sections[currentTitle.toLowerCase()] = currentBody.join("\n").trim()
  }
  for (const line of lines) {
    const m = line.match(/^##\s+(.+?)\s*$/)
    if (m) {
      flush()
      // Strip parenthetical decoration like "Wrong (Things I've been wrong about)"
      // → "wrong"; "Status — Current Work" → "status". Parentheticals are stripped
      // FIRST so any decoration nested inside them (e.g. a "CURRENT -> IDEAL" arrow)
      // is gone before the dash pass runs. The dash pass requires a SPACED dash
      // (" — ", " – ", " - ") so an unspaced arrow like "->" never matches and never
      // mangles headings such as "Current State (The CURRENT in CURRENT -> IDEAL State)".
      const cleaned = m[1]
        .replace(/\s*\(.*\)\s*$/, "")
        .replace(/\s+[—–-]\s+.*$/, "")
        .trim()
      currentTitle = cleaned
      currentBody = []
    } else if (currentTitle !== null) {
      currentBody.push(line)
    }
  }
  flush()
  return sections
}

// Reads /api/work (served by the work module in this same process) and
// composes a one-paragraph narrative summarizing what's in motion. Renders
// below the dimension rings on /telos. Three-stage fallback so the paragraph
// always says something useful: in-progress > recently shipped > queued/inbox.
export interface WorkNarrative {
  summary: string
  inProgress: number
  done: number
  ready: number
  inbox: number
  blocked: number
  inReview: number
}

type WorkCol = Array<{ title: string; ageHours: number; column?: string; labels?: string[] }>

/**
 * Folds the work board's columns into the /telos narrative (Pulse ISA ISC-60). The board's real
 * columns are In-Progress, Queued, Content, Blocked, In-Review and Complete (`/api/work` `config.columns`);
 * legacy column names still count when a board uses them. Pure.
 */
export function summarizeWorkColumns(cols: Record<string, WorkCol> | undefined | null): WorkNarrative | null {
  const c = cols ?? {}
  const pick = (...names: string[]): WorkCol => names.flatMap((n) => c[n] ?? [])
  const inProgress = pick("In-Progress")
  const done = pick("Complete", "Done")
  const queued = pick("Queued", "Ready")
  const waiting = pick("Content", "Inbox")
  const blocked = pick("Blocked")
  const inReview = pick("In-Review")

  const fmtAge = (h: number): string => {
    if (h < 1) return "just now"
    if (h < 24) return `${Math.round(h)}h`
    const d = h / 24
    if (d < 14) return `${Math.round(d)}d`
    return `${Math.round(d / 7)}w`
  }

  let summary = ""
  if (inProgress.length > 0) {
    const top = inProgress.slice(0, 3).map((x) => x.title).join(" · ")
    const tail = inProgress.length > 3 ? ` (+${inProgress.length - 3} more)` : ""
    summary = `In motion: ${top}${tail}.`
    if (inReview.length > 0) summary += ` ${inReview.length} in review.`
    if (blocked.length > 0) summary += ` ${blocked.length} blocked.`
    if (queued.length > 0) summary += ` ${queued.length} queued for next.`
  } else if (done.length > 0) {
    const recent = [...done].sort((a, b) => a.ageHours - b.ageHours).slice(0, 3)
    const titles = recent.map((x) => `${x.title} (${fmtAge(x.ageHours)})`).join(" · ")
    summary = `Nothing in motion. Recently completed: ${titles}.`
    if (queued.length > 0) summary += ` ${queued.length} queued to pick up next.`
  } else if (queued.length > 0) {
    summary = `Nothing active. ${queued.length} queued, ${waiting.length} waiting.`
  } else if (waiting.length > 0) {
    summary = `Nothing active. ${waiting.length} items waiting to be triaged.`
  } else {
    return null // Empty work system — render nothing instead of "nothing active"
  }

  return {
    summary,
    inProgress: inProgress.length,
    done: done.length,
    ready: queued.length,
    inbox: waiting.length,
    blocked: blocked.length,
    inReview: inReview.length,
  }
}

async function buildWorkNarrative(): Promise<WorkNarrative | null> {
  try {
    const res = await fetch(`${PULSE_BASE}/api/work`)
    if (!res.ok) return null
    const data = await res.json() as { columns?: Record<string, WorkCol> }
    return summarizeWorkColumns(data.columns)
  } catch {
    return null
  }
}

function buildSnapshotFromCurrentState(): Array<{ id: string; label: string; v: number; of: number }> | null {
  return snapshotFromContent(readMd(join(TELOS_DIR, "CURRENT_STATE", "SNAPSHOT.md")))
}

// The shipped SNAPSHOT.md scaffold (`provenance: template`, Energy 5/10,
// Mood "steady") rendered as the principal's current state on every fresh
// install. A template is "not captured": null, never the sample numbers.
export function snapshotFromContent(content: string): Array<{ id: string; label: string; v: number; of: number }> | null {
  if (!content || isTemplate(content)) return null
  const fields = parseBoldFields(content)
  const parseScore = (raw: string | undefined): number | null => {
    if (!raw) return null
    const m = raw.match(/(\d+(?:\.\d+)?)\s*\/\s*10/)
    if (m) return parseFloat(m[1])
    const n = parseFloat(raw)
    return Number.isFinite(n) ? n : null
  }
  const energy = parseScore(fields.energy)
  if (energy === null && !fields.mood && !fields.focus) return null
  const out: Array<{ id: string; label: string; v: number; of: number }> = []
  // Parse numeric N/10 first for ALL three fields; the keyword regex is only
  // a fallback for prose-style entries, and an unparseable field is omitted
  // (renders "—") instead of a hardcoded default. Before this, Mood "8/10"
  // fell to a default 7 via an English-only regex and Focus was hardcoded 8.
  if (fields.mood && fields.mood.toLowerCase() !== "tbd") {
    const moodParsed = parseScore(fields.mood)
    const moodScore = moodParsed !== null ? moodParsed :
                      /steady|good|great|sharp|clear|energized/i.test(fields.mood) ? 8 :
                      /mixed|moderate|fair/i.test(fields.mood) ? 6 :
                      /low|down|drained|stuck/i.test(fields.mood) ? 3 : null
    if (moodScore !== null) out.push({ id: "mood", label: "Mood", v: moodScore, of: 10 })
  }
  if (energy !== null) out.push({ id: "energy", label: "Energy", v: energy, of: 10 })
  if (fields.focus && fields.focus.toLowerCase() !== "tbd") {
    const focusScore = parseScore(fields.focus)
    if (focusScore !== null) out.push({ id: "focus", label: "Focus", v: focusScore, of: 10 })
  }
  return out.length > 0 ? out : null
}

// Unified TELOS.md sections first, legacy per-topic files second, the same
// resolution /api/life/* uses.
function buildPreferencesFromTelos(sections: Record<string, string>): {
  books: string[]
  films: string[]
  anime: string[]
  characters: string[]
  aphorisms: string[]
  hobbies: string[]
  literature: string[]
} | null {
  // The template's `(sample)` rows are placeholders, not the reader's books (public issue #3194).
  const real = (file: string, name: string): string[] => parseBullets(telosSectionOrFile(sections, name, file)).filter((s) => !isSampleEntry(s)).slice(0, 8)
  const books = real("BOOKS.md", "books")
  const movies = real("MOVIES.md", "movies")
  const authors = real("AUTHORS.md", "authors")
  if (books.length === 0 && movies.length === 0 && authors.length === 0) return null
  return {
    books,
    films: movies,
    anime: [],
    characters: [],
    aphorisms: [],
    hobbies: [],
    literature: authors,
  }
}

// Narrative synthesis — pull "Right now / Today / This week" cues from the
// `## Current State` H2 body and produce a 2-4 sentence prose summary. Returns
// null when the section is missing or contains only TBD placeholders.
function buildCurrentStateNarrative(currentRaw: string): string | null {
  if (!currentRaw) return null
  const fields = parseBoldFields(currentRaw)
  const focus = fields.focus
  const energy = fields.energy
  const mood = fields.mood
  const topIntent = fields.top_intent
  const wins = fields.wins
  const stalled = fields.stalled
  const isReal = (v: string | undefined): v is string =>
    !!v && v.trim().length > 0 && !/^tbd\b/i.test(v) && v.toLowerCase() !== "(empty)"
  // No bold-field data (prose-authored Current State) → try the subsection
  // fallback before giving up, so a `### <Dimension>` Current State narrates.
  if (![focus, energy, mood, topIntent, wins].some(isReal)) {
    const subs = buildStateBulletsFromSubsections(currentRaw)
    if (!subs) return null
    return `Right now, across ${subs.length} dimensions: ${subs.map((b) => `${b.label.toLowerCase()} — ${b.value}`).join("; ")}.`
  }
  // Strip a trailing comma-clause that's just "post-X clarity" decoration on
  // mood — the long mood string was leaking into prose and reading as noise.
  const tidyMood = (m: string): string => m.replace(/,\s*post-.*$/i, "").trim().toLowerCase()
  const parts: string[] = []
  if (isReal(focus) || isReal(energy) || isReal(mood)) {
    const bits: string[] = []
    if (isReal(focus)) bits.push(`heads-down on ${focus}`)
    if (isReal(energy)) bits.push(`energy at ${energy}`)
    if (isReal(mood)) bits.push(tidyMood(mood))
    parts.push(`You're ${bits.join(", ")}.`)
  }
  if (isReal(topIntent)) parts.push(`This week the intent is to ${topIntent.charAt(0).toLowerCase() + topIntent.slice(1)}.`)
  if (isReal(wins)) parts.push(`Behind you: ${wins}.`)
  if (isReal(stalled)) parts.push(`Still stalled: ${stalled}.`)
  return parts.join(" ").replace(/\s+/g, " ").trim()
}

// Schema-driven bullet rendering for the CURRENT STATE card. Reads the same
// `## Current State` body and emits one bullet per populated bold field —
// labels are taken verbatim from the source markdown (Focus, Energy, Mood,
// Top intent, Wins, Stalled, etc.) so this stays templated, not hardcoded.
// Returns null on a fresh install where every value is TBD.
function buildCurrentStateBullets(currentRaw: string): Array<{ label: string; value: string }> | null {
  if (!currentRaw) return null
  // Hard-pick the small set of fields that read well as a card bullet list.
  // Order is editorial — these are the cues a person actually wants at a
  // glance. The label remains schema-derived (the markdown's bold key, not
  // a hardcoded string), so any rename of the source key flows through.
  const ORDER: Array<{ key: string; display?: string }> = [
    { key: "focus", display: "Focus" },
    { key: "energy", display: "Energy" },
    { key: "mood", display: "Mood" },
    { key: "top_intent", display: "Top intent" },
    { key: "wins", display: "Wins" },
    { key: "stalled", display: "Stalled" },
  ]
  const fields = parseBoldFields(currentRaw)
  const isReal = (v: string | undefined): v is string =>
    !!v && v.trim().length > 0 && !/^tbd\b/i.test(v) && v.toLowerCase() !== "(empty)"
  const bullets: Array<{ label: string; value: string }> = []
  for (const o of ORDER) {
    const raw = fields[o.key]
    if (isReal(raw)) {
      // Strip the same "post-X" trailing decoration we strip in the narrative
      const value = o.key === "mood" ? raw.replace(/,\s*post-.*$/i, "").trim() : raw.trim()
      bullets.push({ label: o.display ?? o.key, value })
    }
  }
  // Fallback: when the bold-field schema (Pulse-heartbeat format) yields nothing,
  // read the manually-authored `### <Dimension>` subsections the same way the
  // Ideal card does — symmetric with buildIdealStateBullets so a TELOS.md that
  // authors Current State as prose-under-H3 lights the card instead of rendering
  // null. One bullet per dimension, value = first non-bold paragraph.
  return bullets.length > 0 ? bullets : buildStateBulletsFromSubsections(currentRaw)
}

// Shared subsection reader for the CURRENT card's prose-authored format. Mirrors
// buildIdealStateBullets' H3 walk but takes the first paragraph as the value
// (Current State has no North-star line). Returns null when no subsection has body.
function buildStateBulletsFromSubsections(raw: string): Array<{ label: string; value: string }> | null {
  if (!raw) return null
  const subsectionRe = /^###\s+(.+?)\s*$/gm
  const positions: number[] = []
  let m: RegExpExecArray | null
  while ((m = subsectionRe.exec(raw)) !== null) positions.push(m.index)
  const stripIdTrace = (s: string): string =>
    s.replace(/\s*\((?:ties|relates|maps)\s+to\s+[^)]*\)\s*/gi, " ").replace(/\s+/g, " ").trim().replace(/[.;]$/, "")
  const bullets: Array<{ label: string; value: string }> = []
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i]
    const end = i + 1 < positions.length ? positions[i + 1] : raw.length
    const block = raw.slice(start, end)
    const headerMatch = block.match(/^###\s+(.+?)\s*$/m)
    if (!headerMatch) continue
    const label = headerMatch[1].replace(/\s*\(.*\)\s*$/, "").trim()
    const body = block.slice(block.indexOf("\n") + 1)
    const para = body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p.length > 0 && !/^\*\*/.test(p))
    if (para) {
      const value = stripIdTrace(cleanInlineMarkdown(para))
      if (value.length > 0) bullets.push({ label, value })
    }
  }
  return bullets.length > 0 ? bullets : null
}

// Narrative synthesis — pull north-star aspirations from the `## Ideal State`
// H2 body. Each `### <Dimension>` block typically ends in a `**North-star
// aspiration:**` bullet; we collect those, strip ID-trace parentheticals, and
// stitch them into a single paragraph in conversational voice. Returns null
// when the section is missing or no north-stars are present.
function buildIdealStateNarrative(idealRaw: string): string | null {
  if (!idealRaw) return null
  const stars: string[] = []
  const subsectionRe = /^###\s+(.+?)\s*$/gm
  const blocks: Array<{ name: string; body: string }> = []
  const positions: number[] = []
  let m: RegExpExecArray | null
  while ((m = subsectionRe.exec(idealRaw)) !== null) positions.push(m.index)
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i]
    const end = i + 1 < positions.length ? positions[i + 1] : idealRaw.length
    const block = idealRaw.slice(start, end)
    const headerMatch = block.match(/^###\s+(.+?)\s*$/m)
    const name = headerMatch ? headerMatch[1].replace(/\s*\(.*\)\s*$/, "").trim() : ""
    const body = block.slice(block.indexOf("\n") + 1)
    blocks.push({ name, body })
  }
  // Strip ID-trace parentheticals like "(ties to M2)" / "(ties to M0, M1, S1)"
  // — they're routing info for the trace view, not human-facing prose.
  const stripIdTrace = (s: string): string =>
    s.replace(/\s*\((?:ties|relates|maps)\s+to\s+[^)]*\)\s*/gi, " ")
     .replace(/\s+/g, " ")
     .trim()
     .replace(/\.$/, "")
  for (const b of blocks) {
    const ns = b.body.match(/\*\*North-star aspirations?:\*\*\s*([^\n]+)/i)
    if (ns) {
      const text = stripIdTrace(cleanInlineMarkdown(ns[1]))
      stars.push(`${b.name.toLowerCase()} — ${text}`)
    }
  }
  if (stars.length === 0) return null
  // Conversational lead. "Where you're trying to land:" reads like a friend
  // recapping a conversation, not a schema dump.
  return `Where you're trying to land, across the ${blocks.length} dimensions: ${stars.join("; ")}.`
}

// Schema-driven bullet rendering for the IDEAL STATE card. One bullet per
// `### <Dimension>` H3 in `## Ideal State`. Label = dimension name verbatim
// from the markdown header. Value = the dimension's `**North-star aspiration:**`
// bullet (or a fallback first paragraph) with ID-trace parentheticals stripped.
// Stays templated — adding/renaming a dimension in TELOS.md flows through.
function buildIdealStateBullets(idealRaw: string): Array<{ label: string; value: string }> | null {
  if (!idealRaw) return null
  const subsectionRe = /^###\s+(.+?)\s*$/gm
  const positions: number[] = []
  let m: RegExpExecArray | null
  while ((m = subsectionRe.exec(idealRaw)) !== null) positions.push(m.index)
  const stripIdTrace = (s: string): string =>
    s.replace(/\s*\((?:ties|relates|maps)\s+to\s+[^)]*\)\s*/gi, " ")
     .replace(/\s+/g, " ")
     .trim()
     .replace(/[.;]$/, "")
  const bullets: Array<{ label: string; value: string }> = []
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i]
    const end = i + 1 < positions.length ? positions[i + 1] : idealRaw.length
    const block = idealRaw.slice(start, end)
    const headerMatch = block.match(/^###\s+(.+?)\s*$/m)
    if (!headerMatch) continue
    // Drop annotations like "Health (metric)" → "Health"
    const label = headerMatch[1].replace(/\s*\(.*\)\s*$/, "").trim()
    const body = block.slice(block.indexOf("\n") + 1)
    // Prefer North-star bullet
    const ns = body.match(/\*\*North-star aspirations?:\*\*\s*([^\n]+)/i)
    let value: string | null = null
    if (ns) {
      value = stripIdTrace(cleanInlineMarkdown(ns[1]))
    } else {
      // Fall back to the first non-empty paragraph
      const para = body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p.length > 0 && !/^\*\*/.test(p))
      if (para) value = stripIdTrace(cleanInlineMarkdown(para))
    }
    if (value && value.length > 0) bullets.push({ label, value })
  }
  // The shipped template writes flat `- Health: text` bullets with no H3 blocks (public issue #3187).
  if (positions.length === 0) return buildIdealStateBulletsFromFlatList(idealRaw)
  return bullets.length > 0 ? bullets : null
}

// Flat-bullet form of `## Ideal State`: one `- Label: text` (or `- **Label:** text`) bullet per dimension. Shipped
// `(sample)` placeholders are the template, not the reader's ideal state, so they draw nothing.
function buildIdealStateBulletsFromFlatList(idealRaw: string): Array<{ label: string; value: string }> | null {
  const bullets: Array<{ label: string; value: string }> = []
  for (const line of idealRaw.split("\n")) {
    const m = line.match(/^[-*]\s+(?:\*\*)?([^:*\n]+?)(?::\*\*|\*\*:|:)\s*(.+?)\s*$/)
    if (!m) continue
    const label = m[1].replace(/\s*\(.*\)\s*$/, "").trim()
    const raw = m[2].trim()
    if (!label || isSampleEntry(raw)) continue
    const value = cleanInlineMarkdown(raw).replace(/\s*\((?:ties|relates|maps)\s+to\s+[^)]*\)\s*/gi, " ").replace(/\s+/g, " ").trim().replace(/[.;]$/, "")
    if (value.length > 0) bullets.push({ label, value })
  }
  return bullets.length > 0 ? bullets : null
}

// Structured synthesis — emits an array of typed segments instead of a flat
// string so the renderer can style each TELOS primitive (mission, problem,
// challenge, strategy, work) distinctly and make them clickable to focus
// the trace view. Schema-driven; nothing here knows the user's actual entries.
type SynthSegment =
  | { kind: "text"; text: string }
  | { kind: "mission" | "problem" | "challenge" | "strategy" | "goal" | "work"; text: string; id?: string }
function buildSynthesisSegments(input: SynthesisInputs): SynthSegment[] | null {
  const { missions, problems, challenges, strategies, goals, workNarrative } = input
  if (missions.length === 0 && problems.length === 0 && challenges.length === 0 && strategies.length === 0) {
    return null
  }
  const cleanTitle = (t: string): string =>
    t.split(/\s+[—–-]\s+/)[0].replace(/[.:;,]+$/, "").trim()
  const segs: SynthSegment[] = []
  const T = (text: string) => segs.push({ kind: "text", text })
  // Mission framing
  if (missions.length > 0) {
    T("Right now your work is pointed at ")
    const ms = missions.slice(0, 2)
    ms.forEach((mi, idx) => {
      segs.push({ kind: "mission", text: cleanTitle(mi.title), id: mi.id })
      if (idx === 0 && ms.length === 2) T(" and ")
    })
    T(" — that's where everything lines up.")
  }
  // Binding gaps — top problems if any, else binding challenges
  const bindingProblems = problems.slice(0, 2)
  const bindingChallenges = (() => {
    const sorted = [...challenges].sort((a, b) => (b.blocks?.length ?? 0) - (a.blocks?.length ?? 0))
    return sorted.slice(0, 2).filter((c) => (c.blocks?.length ?? 0) > 0)
  })()
  const articleFor = (t: string): string => /^the\s/i.test(t) ? "" : "the "
  if (bindingProblems.length > 0) {
    T(" The two gaps you keep running into are ")
    bindingProblems.forEach((p, idx) => {
      const t = cleanTitle(p.title)
      const article = articleFor(t)
      if (article) T(article)
      segs.push({ kind: "problem", text: t, id: p.id })
      if (idx === 0 && bindingProblems.length === 2) T(" and ")
    })
    T(".")
  } else if (bindingChallenges.length > 0) {
    T(" The two things slowing you down are ")
    bindingChallenges.forEach((c, idx) => {
      const t = cleanTitle(c.title)
      const article = articleFor(t)
      if (article) T(article)
      segs.push({ kind: "challenge", text: t, id: c.id })
      if (idx === 0 && bindingChallenges.length === 2) T(" and ")
    })
    T(".")
  }
  // Active strategies
  const activeStrategies = strategies.filter((s) => s.active)
  const sChosen = activeStrategies.length > 0 ? activeStrategies.slice(0, 3) : strategies.slice(0, 3)
  if (sChosen.length > 0) {
    T(" Which is exactly why you're sitting on ")
    sChosen.forEach((s, idx) => {
      segs.push({ kind: "strategy", text: cleanTitle(s.title), id: s.id })
      if (idx === sChosen.length - 2) T(", and ")
      else if (idx < sChosen.length - 1) T(", ")
    })
    T(" as your strategy stack.")
  }
  // Work posture
  if (workNarrative) {
    if (workNarrative.inProgress > 0) {
      T(` You've got `)
      segs.push({ kind: "work", text: `${workNarrative.inProgress} ${workNarrative.inProgress === 1 ? "thread" : "threads"}` })
      T(" in motion right now.")
    } else if (workNarrative.ready > 0) {
      T(" Nothing's actively moving, but ")
      segs.push({ kind: "work", text: `${workNarrative.ready} ${workNarrative.ready === 1 ? "thread is" : "threads are"} queued` })
      T(" — pick one and let's go.")
    } else if (workNarrative.inbox > 0) {
      T(" Nothing's in flight; ")
      segs.push({ kind: "work", text: `${workNarrative.inbox} ${workNarrative.inbox === 1 ? "item is" : "items are"} waiting` })
      T(" in the inbox.")
    }
  } else if (goals.length > 0) {
    T(" The goals on your plate: ")
    goals.slice(0, 2).forEach((g, idx) => {
      segs.push({ kind: "goal", text: cleanTitle(g.title), id: g.id })
      if (idx === 0 && goals.length >= 2) T(" and ")
    })
    T(".")
  }
  return segs
}

// Synthesis paragraph — names the current→ideal posture, the binding gaps as
// problem/challenge titles, and the strategies/projects in flight. Operates on
// already-parsed schema; returns null on a fresh install.
interface SynthesisInputs {
  missions: ReadonlyArray<{ id: string; title: string; active?: boolean }>
  problems: ReadonlyArray<{ id: string; title: string }>
  challenges: ReadonlyArray<{ id: string; title: string; blocks?: readonly string[] }>
  strategies: ReadonlyArray<{ id: string; title: string; active?: boolean }>
  goals: ReadonlyArray<{ id: string; title: string }>
  workNarrative: WorkNarrative | null
}
function buildSynthesisParagraph(input: SynthesisInputs): string | null {
  const { missions, problems, challenges, strategies, goals, workNarrative } = input
  if (missions.length === 0 && problems.length === 0 && challenges.length === 0 && strategies.length === 0) {
    return null
  }
  // Title cleanup — preserve casing as the user wrote it, just trim em-dash
  // suffixes and trailing punctuation while preserving title capitalization.
  const cleanTitle = (t: string): string =>
    t.split(/\s+[—–-]\s+/)[0].replace(/[.:;,]+$/, "").trim()
  const parts: string[] = []
  // Mission framing — first 1-2 missions, kept in their natural case
  if (missions.length > 0) {
    const titles = missions.slice(0, 2).map((m) => cleanTitle(m.title))
    const joined = titles.length === 2 ? `${titles[0]} and ${titles[1]}` : titles[0]
    parts.push(`Right now your work is pointed at ${joined} — that's where everything lines up.`)
  }
  // Binding gaps — top 2 problems by appearance order; fall back to challenges
  // that block the most goals. Drop the (P0) / (C2) trace IDs from this prose
  // — they belong in the graph view, not in the human-facing paragraph.
  const bindingProblems = problems.slice(0, 2)
  const bindingChallenges = (() => {
    const sorted = [...challenges].sort((a, b) => (b.blocks?.length ?? 0) - (a.blocks?.length ?? 0))
    return sorted.slice(0, 2).filter((c) => (c.blocks?.length ?? 0) > 0)
  })()
  if (bindingProblems.length > 0) {
    const phrasing = bindingProblems
      .map((p) => {
        const t = cleanTitle(p.title)
        return /^the\s/i.test(t) ? t : `the ${t}`
      })
      .join(" and ")
    parts.push(`The two gaps you keep running into are ${phrasing}.`)
  } else if (bindingChallenges.length > 0) {
    const phrasing = bindingChallenges
      .map((c) => {
        const t = cleanTitle(c.title)
        return /^the\s/i.test(t) ? t : `the ${t}`
      })
      .join(" and ")
    parts.push(`The two things slowing you down are ${phrasing}.`)
  }
  // Active strategies — pull `active: true` if any, else first 2-3
  const activeStrategies = strategies.filter((s) => s.active)
  const sChosen = activeStrategies.length > 0 ? activeStrategies.slice(0, 3) : strategies.slice(0, 3)
  if (sChosen.length > 0) {
    const titles = sChosen.map((s) => cleanTitle(s.title))
    const last = titles.pop()
    const phrasing = titles.length > 0 ? `${titles.join(", ")}, and ${last}` : last
    parts.push(`Which is exactly why you're sitting on ${phrasing} as your strategy stack.`)
  }
  // Work narrative — what's actually moving, rephrased to sound like the DA
  if (workNarrative) {
    if (workNarrative.inProgress > 0) {
      const verb = workNarrative.inProgress === 1 ? "thread" : "threads"
      parts.push(`You've got ${workNarrative.inProgress} ${verb} in motion right now.`)
    } else if (workNarrative.ready > 0) {
      parts.push(`Nothing's actively moving, but ${workNarrative.ready} ${workNarrative.ready === 1 ? "thread is" : "threads are"} queued and ready — pick one and let's go.`)
    } else if (workNarrative.inbox > 0) {
      parts.push(`Nothing's in flight; ${workNarrative.inbox} ${workNarrative.inbox === 1 ? "item is" : "items are"} sitting in the inbox waiting to be triaged.`)
    }
  } else if (goals.length > 0) {
    const top = goals.slice(0, 2).map((g) => cleanTitle(g.title))
    parts.push(`The goals on your plate: ${top.join(" and ")}.`)
  }
  return parts.join(" ").replace(/\s+/g, " ").trim()
}

// Recommended next action — single line drawn from the work system's current
// posture. In-progress threads take priority; then ready/queued; then inbox.
function buildRecommendedNextAction(
  workNarrative: WorkNarrative | null
): string | null {
  if (!workNarrative) return null
  if (workNarrative.inProgress > 0) {
    return workNarrative.inProgress === 1
      ? "Finish the in-progress thread before picking up anything new."
      : `Pick the strongest of the ${workNarrative.inProgress} in-progress threads and finish it.`
  }
  if (workNarrative.ready > 0) {
    return workNarrative.ready === 1
      ? "Start the one ready thread waiting in the queue."
      : `Pick one of the ${workNarrative.ready} ready threads and start.`
  }
  if (workNarrative.inbox > 0) {
    return `Triage the inbox — ${workNarrative.inbox} item${workNarrative.inbox === 1 ? "" : "s"} waiting.`
  }
  return null
}

// ── Live status builders (projects / metrics / team) ──
// The main page's Projects-and-Work, Metrics, and Team sections previously
// shipped `null` and rendered as blank shells. These builders fill them from
// live sources only — the Bunker monitor state, launchd, the work registry,
// and USER identity files parsed at request time. No values are invented and
// no user-identifying content is hardcoded here (this file ships in releases).

// Bunker monitor state is per-install USER data
// (BunkerSystem.md: per-app state lives in the user tree; SystemUserBoundary.md: all per-install
// state under the USER data home). It sits with the rest of the Bunker data in USER/PULSE/Bunker/
// — the same directory PULSE/modules/bunker.ts reads shots from — not in a home-relative
// dot-directory outside both the config root and the USER tree.
const BUNKER_STATE_FILE = join(USER_DIR, "PULSE", "Bunker", "monitor-state.json")

interface BunkerAppState { status: "green" | "red"; failing: string[]; since: string }

function readBunkerState(): Record<string, BunkerAppState> {
  try { return JSON.parse(readFileSync(BUNKER_STATE_FILE, "utf8")) } catch { return {} }
}

type ServiceCounts = { healthy: number; loaded: number }

/** `launchctl list` rows (PID, last exit status, label): the LifeOS labels, healthy when running or last exit was 0. */
export function countLaunchdServices(stdout: string): ServiceCounts {
  let healthy = 0
  let loaded = 0
  for (const line of stdout.split("\n")) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 3 || !cols[2].startsWith("com.lifeos.")) continue
    loaded++
    if (cols[0] !== "-" || cols[1] === "0") healthy++
  }
  return { healthy, loaded }
}

/** `systemctl --user list-units` rows (unit, load, active, sub, description): the LifeOS units, healthy when active. */
export function countSystemdServices(stdout: string): ServiceCounts {
  let healthy = 0
  let loaded = 0
  for (const line of stdout.split("\n")) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 4 || !cols[0].startsWith("com.lifeos.") || cols[1] !== "loaded") continue
    loaded++
    if (cols[2] === "active") healthy++
  }
  return { healthy, loaded }
}

// The service manager is an external process: cache for 60s so overview requests stay cheap.
let svcCache: ({ at: number } & ServiceCounts) | null = null
function backgroundServicesUp(): ServiceCounts {
  if (svcCache && Date.now() - svcCache.at < 60_000) return svcCache
  let counts: ServiceCounts = { healthy: 0, loaded: 0 }
  try {
    if (process.platform === "linux") {
      const p = spawnSync("systemctl", ["--user", "list-units", "--type=service", "--all", "--no-legend", "--plain", "com.lifeos.*"], { encoding: "utf8" })
      counts = countSystemdServices(p.stdout ?? "")
    } else {
      const p = spawnSync("launchctl", ["list"], { encoding: "utf8" })
      counts = countLaunchdServices(p.stdout ?? "")
    }
  } catch { /* no service manager on this machine: report zeros */ }
  svcCache = { at: Date.now(), ...counts }
  return svcCache
}

interface WorkApiItem { title?: string; column?: string; slug?: string; number?: number; ageHours?: number; labels?: string[] }

async function fetchWorkItems(): Promise<WorkApiItem[]> {
  try {
    const res = await fetch(`${PULSE_BASE}/api/work`)
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data?.items) ? data.items : []
  } catch { return [] }
}

function cleanWorkTitle(raw: string): string {
  return raw
    .replace(/^\[[^\]]+\]\s*/, "")          // "[LifeOS] " prefix
    .replace(/\s*\[slug:[^\]]+\]\s*$/, "")  // trailing "[slug:…]"
    .trim()
}

export function agentFromLabels(labels: string[] | undefined): string {
  // WorkSweep writes `Agent:<name>`; the repo taxonomy may hold either casing.
  const l = (labels ?? []).find((x) => x.toLowerCase().startsWith("agent:"))
  if (!l) return ""
  const name = l.slice("agent:".length)
  return name.charAt(0).toUpperCase() + name.slice(1)
}

// First `<prefix><value>` label, any casing, else "".
function labelValue(labels: string[] | undefined, prefix: string): string {
  const l = (labels ?? []).find((x) => x.toLowerCase().startsWith(prefix.toLowerCase()))
  return l ? l.slice(prefix.length) : ""
}

function etaFromAge(ageHours: number | undefined): string {
  if (typeof ageHours !== "number") return ""
  return ageHours < 48 ? `${Math.round(ageHours)}h` : `${Math.round(ageHours / 24)}d`
}

interface OverviewWork { id: string; title: string; strategy: string; eta: string; status: "green" | "amber" | "red"; owner: string }
interface OverviewProject { id: string; title: string; strategy: string; dims: string[]; status: "green" | "amber" | "red"; work: OverviewWork[] }

function buildProjectsFromStatus(inFlight: WorkApiItem[]): OverviewProject[] | null {
  const apps = Object.entries(readBunkerState())
  const projects: OverviewProject[] = []

  if (inFlight.length > 0) {
    // Badge and owner are never empty: the card's Strategy: label, else its
    // Property:, else an explicit "unmapped"; owner falls back to
    // "unassigned".
    const badge = (w: WorkApiItem) => labelValue(w.labels, "Strategy:") || labelValue(w.labels, "Property:") || "unmapped"
    projects.push({
      id: "WORK",
      title: "Work in flight",
      strategy: [...new Set(inFlight.map(badge))].find((b) => b !== "unmapped") ?? "unmapped",
      dims: [],
      // Any thread older than a week without closing gets an amber row and
      // ambers the card — staleness is visible, not judged.
      status: inFlight.some((w) => (w.ageHours ?? 0) > 168) ? "amber" : "green",
      work: inFlight.map((w) => ({
        id: w.slug || String(w.number ?? ""),
        title: cleanWorkTitle(w.title ?? ""),
        strategy: badge(w),
        eta: etaFromAge(w.ageHours),
        status: (w.ageHours ?? 0) > 168 ? "amber" : "green",
        owner: agentFromLabels(w.labels) || "unassigned",
      })),
    })
  }

  for (const [name, s] of apps) {
    projects.push({
      id: name,
      title: name,
      strategy: "",
      dims: [],
      status: s.status === "red" ? "red" : "green",
      work: (s.failing ?? []).map((isc) => ({
        id: `${name}-${isc}`,
        title: `${isc} failing`,
        strategy: "",
        eta: "",
        status: "red" as const,
        owner: "monitor",
      })),
    })
  }
  return projects.length > 0 ? projects : null
}

interface OverviewMetric { id: string; label: string; value: string; unit: string; trend: number; spark: number[]; feeds: string[]; color: string }

function buildStatusMetrics(
  workNarrative: Pick<WorkNarrative, "inProgress" | "done" | "ready" | "inbox"> | null,
): OverviewMetric[] | null {
  const metrics: OverviewMetric[] = []
  const apps = Object.values(readBunkerState())
  if (apps.length > 0) {
    const green = apps.filter((a) => a.status === "green").length
    metrics.push({
      id: "SYS0", label: "Monitored apps green", value: `${green}/${apps.length}`, unit: "",
      trend: 0, spark: [], feeds: [], color: green === apps.length ? "#22C55E" : "#F87171",
    })
  }
  const svc = backgroundServicesUp()
  if (svc.loaded > 0) {
    metrics.push({
      id: "SYS1", label: "Background services healthy", value: `${svc.healthy}/${svc.loaded}`, unit: "",
      trend: 0, spark: [], feeds: [], color: svc.healthy === svc.loaded ? "#22C55E" : "#FBBF24",
    })
  }
  if (workNarrative) {
    metrics.push({
      id: "SYS2", label: "Threads in motion", value: String(workNarrative.inProgress), unit: "",
      trend: 0, spark: [], feeds: [], color: "#9ACBFF",
    })
    metrics.push({
      id: "SYS3", label: "Queued / inbox", value: `${workNarrative.ready}/${workNarrative.inbox}`, unit: "",
      trend: 0, spark: [], feeds: [], color: "#9ACBFF",
    })
  }
  return metrics.length > 0 ? metrics : null
}

interface OverviewTeam { id: string; name: string; role: string; kind: "human" | "agent"; owns: string[]; avatar: string; note: string }

// Team is parsed from USER files at request time — names never live in this file.
// After the principal and DA come the installed agents (agents/*.md frontmatter: name, and the description's first
// sentence as the note), then any `Fleet:` line in PROJECTS.md with a neutral caption. Before this the card held only
// the principal and DA on any install without that undocumented line.
export function buildTeamFromUserFiles(
  appIds: string[],
  dirs: { userDir: string; agentsDir: string; projectsFile: string } = { userDir: USER_DIR, agentsDir: join(LIFEOS_DIR, "..", "agents"), projectsFile: PROJECTS_FILE },
): OverviewTeam[] | null {
  const team: OverviewTeam[] = []
  const nameFrom = (md: string): string => {
    const m = md.match(/\*\*Name:\*\*\s*([^|(\n]+)/)
    return m ? m[1].trim() : ""
  }
  const principal = nameFrom(readMd(join(dirs.userDir, "PRINCIPAL", "PRINCIPAL_IDENTITY.md")))
  if (principal) {
    team.push({
      id: "T0", name: principal, role: "Principal", kind: "human", owns: [],
      avatar: principal.charAt(0), note: "Sets direction. Everything here serves their TELOS.",
    })
  }
  const da = nameFrom(readMd(join(dirs.userDir, "DIGITAL_ASSISTANT", "DA_IDENTITY.md")))
  if (da) {
    team.push({
      id: "T1", name: da, role: "Primary DA", kind: "agent", owns: appIds,
      avatar: da.charAt(0), note: "Runs the system: builds, deploys, monitors, verifies.",
    })
  }
  let agentFiles: string[] = []
  try { agentFiles = readdirSync(dirs.agentsDir).filter((f) => f.endsWith(".md")).sort() } catch { /* no agents dir */ }
  for (const file of agentFiles) {
    const fm = readMd(join(dirs.agentsDir, file)).match(/^---\n([\s\S]*?)\n---/)
    let meta: { name?: unknown; description?: unknown } | null = null
    try { meta = fm ? YAML.parse(fm[1]) : null } catch { /* malformed frontmatter: skip this agent */ }
    const name = typeof meta?.name === "string" ? meta.name.trim() : ""
    if (!name || name === da) continue
    const description = typeof meta?.description === "string" ? meta.description.trim() : ""
    team.push({
      id: `T${team.length}`, name, role: "Agent", kind: "agent", owns: [],
      avatar: name.charAt(0), note: description.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? description,
    })
  }
  const fleetMatch = readMd(dirs.projectsFile).match(/Fleet:\s*([A-Za-z /]+?)\*\*/)
  if (fleetMatch) {
    fleetMatch[1].split("/").map((n) => n.trim()).filter(Boolean).forEach((n) => {
      team.push({
        id: `T${team.length}`, name: n, role: "Fleet worker", kind: "agent", owns: [],
        avatar: n.charAt(0), note: "Delegated workloads.",
      })
    })
  }
  return team.length > 0 ? team : null
}

async function handleTelosOverview(): Promise<Response> {
  try {
    // Single source of truth: LIFEOS/USER/TELOS/TELOS.md, split by H2 sections.
    // Falls back to legacy per-file reads if TELOS.md is absent or a section
    // is missing — preserves back-compat for installs that haven't migrated.
    const sections = parseTelosUnified()
    // apply hasRealContent check to TELOS.md sections
    // so a still-template TELOS.md section correctly falls through to a populated
    // legacy file, matching GenerateTelosSummary.ts's own logic.
    const sectionOrFile = (sectionKey: string, legacyFile: string): string => {
      const sectionText = sections[sectionKey]
      if (sectionText && hasRealContent(sectionText)) return sectionText
      return readMd(join(TELOS_DIR, legacyFile))
    }
    const missionRaw = sectionOrFile("mission", "MISSION.md")
    const goalsRaw = sectionOrFile("goals", "GOALS.md")
    const problemsRaw = sectionOrFile("problems", "PROBLEMS.md")
    const strategiesRaw = sectionOrFile("strategies", "STRATEGIES.md")
    const challengesRaw = sectionOrFile("challenges", "CHALLENGES.md")
    const currentStateRaw = sections["current state"] ?? ""
    const idealStateRaw = sections["ideal state"] ?? ""

    // Helper to filter references list by ID prefix. Each entry's References
    // field can mix prefixes (e.g., a Strategy may reference both challenges
    // and goals); the parser bins by section semantics:
    //   - Mission references: P* → addresses[]
    //   - Goal references: P* → addresses[]  (goals don't reference missions)
    //   - Problem references: M* → affects[]
    //   - Strategy references: C* → overcomes[]; G* → implements[]
    //   - Challenge references: G* → blocks[]
    const refsByPrefix = (refs: string[], prefix: string): string[] =>
      refs.filter((id) => id.toUpperCase().startsWith(prefix.toUpperCase()))

    const goalEntries = parseIdEntries(goalsRaw, "G")
    const goals = goalEntries.length > 0
      ? goalEntries.map((g) => ({
          id: g.id,
          title: cleanInlineMarkdown(g.title),
          summary: g.summary,
          references: g.references,
          addresses: refsByPrefix(g.references, "P"),
          kpi: pickBulletValue(g.body, "KPI") ?? "",
          target: pickBulletValue(g.body, "Target") ?? "",
          // Same hand-set `- Progress: N%` bullet parseGoals reads for /life.
          pct: Math.min(100, parseInt((pickBulletValue(g.body, "Progress") ?? "").match(/(\d{1,3})\s*%/)?.[1] ?? "0", 10)),
          delta: null,
          dims: [],
          metrics: [],
        }))
      : asLifeGoals((await (handleLifeGoals().json())).goals).map((g) => ({
          id: g.id,
          title: cleanInlineMarkdown(g.title ?? g.text ?? g.id),
          summary: "",
          references: [],
          addresses: [] as string[],
          kpi: typeof g.kpi === "string" ? g.kpi : "",
          target: typeof g.target === "string" ? g.target : "",
          pct: typeof g.pct === "number" ? g.pct : 0,
          delta: null,
          dims: [],
          metrics: [],
        }))
    const missionsFull = parseIdEntries(missionRaw, "M").map((m) => ({
      id: m.id,
      title: m.title,
      summary: m.summary,
      references: m.references,
      horizon: "",
      active: false,
      addresses: refsByPrefix(m.references, "P"),
    }))
    const problems = parseIdEntries(problemsRaw, "P").map((p) => ({
      id: p.id,
      title: p.title,
      summary: p.summary,
      references: p.references,
      note: p.summary || firstParagraph(p.body),
      severity: "med",
      affects: refsByPrefix(p.references, "M"),
    }))
    const strategies = parseIdEntries(strategiesRaw, "S").map((s) => ({
      id: s.id,
      title: s.title,
      summary: s.summary,
      references: s.references,
      overcomes: refsByPrefix(s.references, "C"),
      implements: refsByPrefix(s.references, "G"),
      active: false,
    }))
    const challenges = parseIdEntries(challengesRaw, "C").map((c) => ({
      id: c.id,
      title: c.title,
      summary: c.summary,
      references: c.references,
      note: c.summary || firstParagraph(c.body),
      blocks: refsByPrefix(c.references, "G"),
    }))

    const dimensions = buildDimensionsFromIdealState()
    const snapshot = buildSnapshotFromCurrentState()
    const preferences = buildPreferencesFromTelos(sections)
    const workNarrative = await buildWorkNarrative()

    // Live status sections — real sources only (Bunker monitor, work registry,
    // launchd, USER identity files). Null when a source has nothing.
    const workItems = await fetchWorkItems()
    // Column naming varies ("In Progress" / "In-Progress") — match normalized.
    const inFlight = workItems.filter((w) => (w.column ?? "").toLowerCase().replace(/[^a-z]/g, "") === "inprogress")
    const liveProjects = buildProjectsFromStatus(inFlight)
    const liveMetrics = buildStatusMetrics(workNarrative)
    const liveTeam = buildTeamFromUserFiles(Object.keys(readBunkerState()))

    const currentStateNarrative = buildCurrentStateNarrative(currentStateRaw)
    const idealStateNarrative = buildIdealStateNarrative(idealStateRaw)
    const currentStateBullets = buildCurrentStateBullets(currentStateRaw)
    const idealStateBullets = buildIdealStateBullets(idealStateRaw)
    const synthesisInputs = {
      missions: missionsFull,
      problems,
      challenges,
      strategies,
      goals,
      workNarrative,
    }
    const synthesisParagraph = buildSynthesisParagraph(synthesisInputs)
    const synthesisSegments = buildSynthesisSegments(synthesisInputs)
    const recommendedNextAction = buildRecommendedNextAction(workNarrative)

    // Personalized vs. fresh-install signal. The presence of any real TELOS
    // content is the signal — no marker file. The client uses this to decide
    // whether to fall back to the showcase fixture (fresh installs only) or
    // render empty-states for unpopulated sections (personalized installs).
    const isPersonalized =
      missionsFull.length > 0 ||
      goals.length > 0 ||
      problems.length > 0 ||
      strategies.length > 0 ||
      challenges.length > 0

    return Response.json({
      // A TELOS never set up says so, added beside the empty body and never replacing it (ISC-1327); the dashboard puts
      // the shipped sample over exactly this answer, and every other reader keeps reading "not set up".
      ...(telosNeverSetUp() ? { configured: false, reason: TELOS_UNSET_REASON } : {}),
      meta: { isPersonalized },
      owner: null,
      idealState: null,
      dimensions: dimensions.length > 0 ? dimensions : null,
      snapshot,
      problems,
      missions: missionsFull,
      goals,
      metrics: liveMetrics,
      challenges,
      strategies,
      projects: liveProjects,
      team: liveTeam,
      budget: null,
      recommendations: null,
      stranded: null,
      subtabs: null,
      preferences,
      narrativeSeed: null,
      workNarrative,
      currentStateNarrative,
      idealStateNarrative,
      currentStateBullets,
      idealStateBullets,
      synthesisParagraph,
      synthesisSegments,
      recommendedNextAction,
    })
  } catch (err) {
    return Response.json({ error: errorMessage(err) }, { status: 500 })
  }
}

// ── GET /api/life/air ──

/** A monitor heard from within this window is live; older is offline (Pulse ISA ISC-63). */
export const AIR_LIVE_WINDOW_MS = 60 * 60 * 1000

const PM25_BREAKPOINTS: Array<[number, number, number, number]> = [
  [0, 12, 0, 50],
  [12.1, 35.4, 51, 100],
  [35.5, 55.4, 101, 150],
  [55.5, 150.4, 151, 200],
  [150.5, 250.4, 201, 300],
  [250.5, 500.4, 301, 500],
]
function aqiFromPm25(pm: number): number {
  for (const [cLo, cHi, aLo, aHi] of PM25_BREAKPOINTS) {
    if (pm >= cLo && pm <= cHi) return Math.round(((aHi - aLo) / (cHi - cLo)) * (pm - cLo) + aLo)
  }
  return pm > 500 ? 500 : 0
}
function aqiBandLabel(a: number): string {
  if (a <= 50) return "Good"
  if (a <= 100) return "Moderate"
  if (a <= 150) return "USG"
  if (a <= 200) return "Unhealthy"
  if (a <= 300) return "Very Unhealthy"
  return "Hazardous"
}

/**
 * Splits the AirGradient cache into live and offline monitors. Only a monitor whose reading is
 * under an hour old is counted and graded; a stale one (last heard from long ago)
 * comes back in `offline` with its last reading time, never in the worst-AQI figure.
 * Pure: `nowMs` is passed in.
 */
export function shapeAirMonitors(monitors: any[], nowMs: number, liveWindowMs: number = AIR_LIVE_WINDOW_MS) {
  const live: any[] = []
  const offline: Array<{ id: unknown; name: string; type: string | null; lastSeen: string | null }> = []
  for (const m of monitors) {
    const ts = typeof m?.timestamp === "string" ? Date.parse(m.timestamp) : NaN
    const name = String(m?.locationName || "").trim()
    if (!Number.isFinite(ts) || nowMs - ts > liveWindowMs) {
      offline.push({ id: m?.locationId, name, type: m?.locationType || null, lastSeen: Number.isFinite(ts) ? m.timestamp : null })
      continue
    }
    const pm25 = m.pm02_corrected ?? m.pm02
    const co2 = m.rco2_corrected ?? m.rco2
    const temp = m.atmp_corrected ?? m.atmp
    const rh = m.rhum_corrected ?? m.rhum
    const aqi = typeof pm25 === "number" ? aqiFromPm25(pm25) : null
    live.push({
      id: m.locationId,
      name,
      pm25, co2, temp, rh,
      tvoc: m.tvocIndex ?? null,
      nox: m.noxIndex ?? null,
      aqi,
      aqiLabel: aqi !== null ? aqiBandLabel(aqi) : null,
      timestamp: m.timestamp,
      type: m.locationType || null,
    })
  }
  const worstAqi = live.reduce((w: number | null, x: any) => {
    if (x.aqi === null) return w
    return w === null || x.aqi > w ? x.aqi : w
  }, null as number | null)
  return {
    count: live.length,
    worst_aqi: worstAqi,
    worst_label: worstAqi !== null ? aqiBandLabel(worstAqi) : null,
    monitors: live,
    offline,
  }
}

function handleLifeAir(): Response {
  try {
    const cachePath = join(MEMORY_DIR, "_AIRGRADIENT", "latest.json")
    if (!existsSync(cachePath)) {
      return Response.json({
        configured: false,
        reason: "No air monitor is connected yet. Once an AirGradient API token is saved and the poller is on, readings appear here.",
        monitors: [], offline: [], count: 0,
      })
    }
    const data = JSON.parse(readFileSync(cachePath, "utf8"))
    const monitors = Array.isArray(data?.monitors) ? data.monitors : []
    return Response.json({
      fetched_at: data.fetched_at ?? null,
      ...shapeAirMonitors(monitors, Date.now()),
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}

// ── House (home devices: lights + vacuums, v1) ───────────────────────────────
// Reads the cache the house-poll job primes; the handler never does device I/O.
function handleHouseApi(): Response {
  try {
    const cachePath = join(MEMORY_DIR, "_HOUSE", "latest.json")
    if (!existsSync(cachePath)) {
      // Never read yet: a house with no poller output is a house that was not set up, not a failure.
      return Response.json({ ok: false, configured: false, reason: "No home devices have been read yet. Lights, vacuums, thermostats, cameras and the bed appear here once a home integration is set up and the house poller has run." })
    }
    return Response.json(JSON.parse(readFileSync(cachePath, "utf8")))
  } catch (e) {
    return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}

// ── House efficiency (Pulse ISA F56): live whole-house draw, the always-on floor, and the measured lighting loads ──
// The gateway read and the floor are spawned without blocking (execFile) and kept for 30 s and an hour, and a request
// that arrives while one is in flight shares it, so the tab's polling never stacks reads on the gateway.
type EffLive = { at: string; loadW: number; solarW: number; gridW: number; batteryW: number; chargePct: number | null }
let effLive: { at: number; value: EffLive | null; error: string | null } | null = null
let effLiveInflight: Promise<void> | null = null
let effFloor: { at: number; kw: number | null; month: string | null } | null = null
function bunJson(args: string[], timeout: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile("bun", args, { timeout, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(stdout)) } catch (e) { reject(e) }
    })
  })
}
function houseEnergyTool(): string | null {
  try {
    // [integrations.house_energy] gateway_tool in LIFEOS_CONFIG.toml, relative to LifeOS or absolute.
    const energy = loadLifeosConfig().integrations.house_energy as { gateway_tool?: unknown } | undefined
    const tool = energy?.gateway_tool
    if (typeof tool !== "string" || !tool.trim()) return null
    const path = resolve(LIFEOS_DIR, tool)
    return statSync(path).isFile() ? path : null
  } catch {
    return null
  }
}
async function handleHouseEfficiency(): Promise<Response> {
  const gateway = houseEnergyTool()
  const decompose = gateway && houseScript(getSkillsDir(), PRIVATE_SKILL_NAMES.energy, join("Tools", "Decompose.ts"))
  if (!gateway || !decompose) {
    return Response.json({ ok: false, configured: false, reason: "House energy readings appear here once the home battery gateway and the energy skill are set up." })
  }
  const now = Date.now()
  if (!effLive || now - effLive.at > 30_000) {
    effLiveInflight ??= bunJson([gateway, "live"], 20_000)
      .then((j) => {
        const r = j as Record<string, number | string>
        effLive = { at: Date.now(), error: null, value: { at: String(r.timestamp), loadW: Number(r.load_power), solarW: Number(r.solar_power), gridW: Number(r.grid_power), batteryW: Number(r.battery_power), chargePct: typeof r.percentage_charged === "number" ? r.percentage_charged : null } }
      })
      .catch(() => { effLive = { at: Date.now(), value: null, error: "The home battery gateway did not answer." } })
      .finally(() => { effLiveInflight = null })
    await effLiveInflight
  }
  if (!effFloor || now - effFloor.at > 3_600_000) {
    // The floor comes from the latest month the stored record covers for at least a week, named with its month.
    const d = new Date(now - 120 * 86_400_000)
    const from = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
    try {
      const rows = (await bunJson([decompose, "months", "--from", from, "--json"], 30_000)) as Array<{ period?: string; days?: number; floor_kw?: number }>
      const full = rows.filter((r) => (r.days ?? 0) >= 7 && typeof r.floor_kw === "number").at(-1)
      effFloor = { at: now, kw: full?.floor_kw ?? null, month: full?.period ?? null }
    } catch { effFloor = { at: now, kw: null, month: null } }
  }
  let lights: unknown = null
  const lightsPath = join(USER_DIR, "HOUSE", "ENERGY", "EXPERIMENTS", "lights-latest.json")
  try { if (existsSync(lightsPath)) lights = JSON.parse(readFileSync(lightsPath, "utf8")) } catch { lights = null }
  return Response.json({ ok: true, live: effLive?.value ?? null, liveError: effLive?.error ?? null, floorKw: effFloor.kw, floorMonth: effFloor.month, lights })
}

/** The Observer button and any client: { action: "toggle" | "on" | "off" | "auto" }, default toggle. */
async function handleObfuscatePost(req: Request): Promise<Response> {
  let body: { action?: unknown } = {}
  try { body = await req.json() } catch { /* an empty body means toggle */ }
  const action = body.action ?? "toggle"
  if (action === "toggle") return Response.json(toggle())
  if (action === "on" || action === "off" || action === "auto") return Response.json(setMode(action))
  return Response.json({ ok: false, error: "action must be toggle, on, off or auto" }, { status: 400 })
}

// Control: routes to the device CLI by its most direct path, then re-primes the
// cache so the next GET reflects reality. Args are passed as an array (no shell
// interpolation); device/action are allow-listed. Garage/locks are not exposed
// in v1 — when added they gate behind an explicit confirm token here.
// Cross-site browser writes are refused before routing (pulse.ts isForbiddenCrossSiteWrite).
async function handleHouseAction(req: Request): Promise<Response> {
  let body: HouseActionBody
  try {
    body = await req.json()
  } catch {
    return Response.json({ ok: false, error: "invalid JSON body" }, { status: 400 })
  }
  if (!body || typeof body !== "object") return Response.json({ ok: false, error: "invalid JSON body" }, { status: 400 })
  if (typeof body.target !== "string" || !/^[A-Za-z0-9 _-]{1,32}$/.test(body.target)) return Response.json({ ok: false, error: "bad target" }, { status: 400 })

  const cmd = houseCommand(body)
  if (!cmd) return Response.json({ ok: false, error: "unsupported device/action" }, { status: 400 })

  // The home skill is private and optional: an install without it answers "not installed" instead of failing the spawn.
  const script = houseScript(getSkillsDir(), PRIVATE_SKILL_NAMES.home, cmd[0]!)
  if (!script) return Response.json({ ok: false, error: "house controls are not installed on this machine" }, { status: 501 })

  // NOKICK: this route re-primes the cache itself below, so the CLI must not spawn its own kick.
  const run = spawnSync("bun", [script, ...cmd.slice(1)], { encoding: "utf8", timeout: 25_000, env: { ...process.env, LIFEOS_HOUSE_NOKICK: "1" } })
  if (run.status !== 0) {
    return Response.json({ ok: false, error: (run.stderr || run.stdout || "command failed").trim() }, { status: 502 })
  }
  // Re-read the house so the UI can confirm from real device state: now, and again at 15 s and 40 s, because a
  // robot takes seconds to change phase after a command (Pulse ISA ISC-847). The answer does not wait on the reads.
  const repoll = () => { spawn("bun", ["run", join(LIFEOS_DIR, "PULSE", "checks", "house-poll.ts")], { cwd: join(LIFEOS_DIR, "PULSE"), stdio: "ignore" }).on("error", () => {}) }
  repoll()
  setTimeout(repoll, 15_000)
  setTimeout(repoll, 40_000)
  return Response.json({ ok: true, result: run.stdout.trim() })
}

// ── Legacy /api/observability/life-card (redirects to /api/life/home) ──

function handleLifeCardApi(): Response {
  return handleLifeHome()
}

// The telos source's "never set up" test (Pulse ISA F67, ISC-1327), the one /api/telos/overview answers with
// `configured: false` and the onboarding banner arms on. The shipped TELOS scaffold seeds every core section with
// `(sample)` placeholder entries that carry real M0/G0/P0-style IDs, so a bare "has any entry" test reads the untouched
// template as set up (#1394). The rows are read from TELOS.md's own sections, unfiltered, plus any legacy per-section
// file, and judged by the shared `scaffoldOnly()`: absent, or every entry a placeholder, is never set up; a TELOS the
// reader emptied is set up and empty, and stays theirs.
const TELOS_CORE: Array<[section: string, legacyFile: string, prefix: string]> = [
  ["mission", "MISSION.md", "M"],
  ["goals", "GOALS.md", "G"],
  ["problems", "PROBLEMS.md", "P"],
  ["strategies", "STRATEGIES.md", "S"],
  ["challenges", "CHALLENGES.md", "C"],
]
const TELOS_UNSET_REASON = "TELOS has not been set up yet: it holds only the shipped placeholder entries."

/** Every core TELOS entry's text, or null when neither TELOS.md nor any legacy section file exists. */
function telosEntryRows(): string[] | null {
  const files = ["TELOS.md", ...TELOS_CORE.map(([, f]) => f)]
  if (!files.some((f) => existsSafe(join(TELOS_DIR, f)))) return null
  const sections = parseTelosUnified()
  return TELOS_CORE.flatMap(([key, legacyFile, prefix]) =>
    [...parseIdEntries(sections[key] ?? "", prefix), ...parseIdEntries(readMd(join(TELOS_DIR, legacyFile)), prefix)]
      .map((e) => (e.title || e.body || "").trim()),
  )
}

/** True when the reader has never set TELOS up: the files are absent or hold only the shipped placeholders. */
export function telosNeverSetUp(): boolean {
  try {
    return scaffoldOnly(telosEntryRows())
  } catch {
    return false
  }
}

const USER_TREE_UNSET_REASON = "Your files have not been added yet: the folder still holds only the template LifeOS ships with."

/**
 * True while the USER tree is still the shipped template: armed by the release's build flag or its `.template-mode`
 * marker, disarmed by real TELOS content, so a marker nobody deleted heals itself (#1394).
 */
export function userTreeIsTemplate(markerPath: string = join(LIFEOS_DIR, "USER", ".template-mode")): boolean {
  const buildTimeFlag = process.env.LIFEOS_TEMPLATE_MODE === "1"
  return (buildTimeFlag || existsSafe(markerPath)) && telosNeverSetUp()
}

// ── /api/onboarding/state ──
//
// Drives the TemplateOnboarding banner shown above every dashboard page on a
// fresh install. Two signals ARM template mode:
//   1. Build-time env flag — `LIFEOS_TEMPLATE_MODE=1` set during the release
//      build. The flag is baked into the static export via Next.js, so
//      releases ship banner-on regardless of runtime state.
//   2. Runtime marker file — `~/.claude/LIFEOS/USER/.template-mode`. Written by
//      `install.sh` on fresh install.
// The banner DISARMS the moment TELOS is set up (telosNeverSetUp, the telos source's own unset test), regardless
// of either signal. The marker was historically never deleted after
// personalization (#1394), so a marker-only gate left the banner up forever;
// deriving the off-switch from the same isPersonalized signal the dashboard
// uses is self-healing and keeps the two views in agreement. DA name pulled
// from USER/DIGITAL_ASSISTANT/DA_IDENTITY.md so the copy reads in the user's voice.
function handleOnboardingState(): Response {
  const markerPath = join(LIFEOS_DIR, "USER", ".template-mode")
  // DA_IDENTITY.md lives under USER/DIGITAL_ASSISTANT/, not at the USER root —
  // the wrong path made existsSafe() always false, so daName was permanently
  // stuck at its "your DA" default and the onboarding copy addressed everyone's
  // assistant generically. Matches the correct join at line ~3889.
  const daIdentityPath = join(USER_DIR, "DIGITAL_ASSISTANT", "DA_IDENTITY.md")

  const templateMode = userTreeIsTemplate(markerPath)

  let daName = "your DA"
  try {
    if (existsSafe(daIdentityPath)) {
      const content = readFileSync(daIdentityPath, "utf-8")
      const nameMatch = content.match(/\*\*Name:\*\*\s*([^\s|]+(?:\s+[^\s|*]+)*)/)
      if (nameMatch && nameMatch[1]) {
        const candidate = nameMatch[1].trim()
        if (candidate && !/^your[\s-]?da$/i.test(candidate)) daName = candidate
      }
    }
  } catch {
    // Fall through to default — banner still renders, just with generic copy
  }

  return Response.json({
    templateMode,
    daName,
    interviewCommand: "/interview",
  })
}

// ════════════════════════════════════════
// Request Router
// ════════════════════════════════════════

/** The cosmos Worker's figures, kept five minutes; a miss keeps the last good answer. */
let cosmosCache: { at: number; body: unknown } | null = null
async function handleCosmosApi(): Promise<Response> {
  // Not configured is the empty setup state (200, null body the room field already handles); 503 only when a configured Worker fails.
  if (!cosmosConfigured()) return Response.json(null, { headers: { "Cache-Control": "no-store" } })
  if (!cosmosCache || Date.now() - cosmosCache.at > 5 * 60_000) {
    const body = await cosmosJson()
    if (body) cosmosCache = { at: Date.now(), body }
  }
  return cosmosCache ? Response.json(cosmosCache.body, { headers: { "Cache-Control": "no-store" } }) : Response.json(null, { status: 503 })
}

/**
 * Every route below serves the principal's private records (finances, TELOS, health, business,
 * sessions) or changes state, so the router checks its caller itself before any route runs, the
 * same check pulse.ts runs ahead of routing (lib/module-caller.ts): a process on this Mac, or one of
 * the principal's tailnet devices with the principal's identity, with a loopback or own Host and no
 * cross-site write. `peerAddress` is the socket's remote address; with LAN access on, a request
 * whose address is unknown is refused. The second argument is the pathname pulse.ts passes; the
 * router reads the path from the request itself.
 */
export async function handleObservabilityRequest(req: Request, _pathname?: string, peerAddress?: string | null): Promise<Response | null> {
  if (!config.enabled) return null
  const refusal = moduleCallerRefusal(req, peerAddress)
  if (refusal) return callerRefusedResponse(refusal)

  const url = new URL(req.url)
  const pathname = url.pathname
  const method = req.method

  // This install's private routes, when it has any (PrivateRoutes.ts).
  const privateResponse = await privateRoute(method, pathname, req)
  if (privateResponse) return privateResponse

  // Team track (Pulse ISA F23): teams-routes.ts returns what TeamRecord projects, and guards its own write.
  if (pathname === "/api/teams" || pathname.startsWith("/api/teams/")) return handleTeamsRequest(req)
  // Development tab (Pulse ISA F26): dev-routes.ts serves regular sessions through DevRecord, read-only, from /api/algorithm's rows.
  if (pathname === "/api/dev" || pathname.startsWith("/api/dev/")) return handleDevRequest(req, { registry: devRegistryRows, neverSetUp: () => !existsSafe(WORK_JSON_PATH) })

  // ── PUT routes ──

  if (method === "PUT") {
    if (pathname === "/api/telos/file") return handleTelosFilePut(req)
    return null
  }

  // ── POST routes ──

  if (method === "POST") {
    if (pathname === "/api/security/patterns") return handleSecurityPatternsMutation(req)
    if (pathname === "/api/security/rules") return handleSecurityRulesMutation(req)
    if (pathname === "/api/house/action") return handleHouseAction(req)
    if (pathname === "/api/obfuscate") return handleObfuscatePost(req)

    return null
  }

  // ── GET routes ──

  if (method === "GET") {
    // A retired page answers with a permanent redirect so old links and bookmarks land.
    const moved = retiredPageRedirect(pathname)
    if (moved) return new Response(null, { status: 308, headers: { Location: moved } })

    if (pathname === "/api/house/cameras") return handleCameraPreviews(req)
    // How fast we are moving, the statusline's cosmos figures (LIFEOS/TOOLS/Cosmos.ts), for the backdrop's panel (ThemeISA HALO-45).
    if (pathname === "/api/cosmos") return handleCosmosApi()
    // The shared obfuscation switch (LIFEOS/TOOLS/Obfuscate.ts): OBS running or `ob`. Every tab polls it for Observer mode.
    if (pathname === "/api/obfuscate") return Response.json(obfuscation(), { headers: { "Cache-Control": "no-store" } })
    // Work sessions
    if (pathname === "/api/algorithm") return handleAlgorithmApi()
    // SSE realtime channel (2026-05-24 realtime-phase-tracking)
    if (pathname === "/api/algorithm/stream") return handleAlgorithmStreamApi(req)

    // Novelty
    if (pathname === "/api/novelty") return handleNoveltyApi()

    // Subagent events
    if (pathname === "/api/agents") return handleAgentsApi()

    // Merged recent events
    if (pathname === "/api/events/recent") return handleEventsRecentApi()

    if (pathname === "/api/capabilities") return handleCapabilitiesApi(url.searchParams)

    // Life Dashboard APIs
    if (pathname === "/api/life/home") return handleLifeHome()
    if (pathname === "/api/life/health") return handleLifeHealth(url.searchParams)
    if (pathname === "/api/life/finances") return handleLifeFinances()
    if (pathname === "/api/life/finances/recurring") return handleLifeFinancesRecurring()
    if (pathname === "/api/life/finances/signups") return handleLifeFinancesSignups()
    if (pathname === "/api/life/business") return handleLifeBusiness()
    if (pathname === "/api/life/growth") return handleLifeGrowth()
    if (pathname === "/api/life/work") return handleLifeWork()
    if (pathname === "/api/life/goals") return handleLifeGoals()
    if (pathname === "/api/life/air") return handleLifeAir()
    if (pathname === "/api/life/affirmation") return handleLifeAffirmation()
    if (pathname === "/api/house/efficiency") return handleHouseEfficiency()
    if (pathname === "/api/house") return handleHouseApi()
    if (pathname === "/api/telos/file") return handleTelosFileGet(url.searchParams)
    if (pathname === "/api/telos/overview") return handleTelosOverview()

    // Life OS user-index (from Pulse/modules/user-index.ts)
    if (pathname === "/api/user-index") return handleUserIndexApi(url.searchParams.get("filter"))
    if (pathname === "/api/observability/life-card") return handleLifeCardApi()

    // Individual observability sources
    if (pathname === "/api/observability/voice-events") return handleVoiceEventsApi()
    if (pathname === "/api/observability/tool-failures") return handleToolFailuresApi()

    // Onboarding state — drives TemplateOnboarding banner on fresh installs
    if (pathname === "/api/onboarding/state") return handleOnboardingState()

    // Knowledge
    if (pathname === "/api/memory/graph") return handleMemoryGraphApi(url.searchParams.get("redact") === "1")

    // Security
    if (pathname === "/api/security") return handleSecurityApi()
    if (pathname === "/api/security/attack-surface") return handleAttackSurfaceApi()

    // Static files — serve from Next.js out/ directory.
    // Root `/` is the Life dashboard; `/work`, `/telos`, `/health`, `/finances`,
    // `/business`, `/agents`, `/security`, etc. are Next.js pages. No `/dashboard`
    // URL prefix — it used to alias root, which created duplicate URLs.
    const fallback = await serveStaticFile(pathname, req)
    if (fallback) return fallback
  }

  return null
}
