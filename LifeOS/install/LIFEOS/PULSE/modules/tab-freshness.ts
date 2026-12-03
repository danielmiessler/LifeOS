import { PRIVATE_SKILL_NAMES } from "../../TOOLS/CodeDataBoundary.ts";
/**
 * Pulse Tab Freshness Module
 *
 * Universal per-tab data-source freshness for the Pulse dashboard. Each tab in
 * the AppHeader consumes a known set of files / directories on disk; this
 * module maps `tabId → string[]` of source paths and exposes:
 *
 *   GET /api/tab-freshness?tab=<id>
 *
 * Returns a payload shaped to match the FreshnessIndicator component's
 * `FreshnessData` interface so the existing pill UI renders without
 * transformation:
 *
 *   {
 *     tabId: "telos",
 *     dataDate: "2026-05-04",
 *     label: "TELOS context",
 *     daysOld: 0,
 *     tier: "fresh" | "aging" | "stale" | "unknown",
 *     perFile: [{ name, date, source }],
 *   }
 *
 * Tier mapping: ≤7d fresh · ≤30d aging · >30d stale · null unknown.
 *
 * Unregistered tabs return `tier: "unknown"` with HTTP 200 — never 404, so
 * the client pill stays visible across all routes.
 */

import { existsSync, statSync, readdirSync, readFileSync } from "fs"
import { join, relative } from "path"
import { homedir } from "node:os";
import { businessSourcePaths } from "../lib/business-sources.ts"
import { getClaudeDir, getLifeosDir } from "../../TOOLS/Paths.ts"

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
// The install root and its LIFEOS dir, which are ~/.claude and ~/.claude/LIFEOS only on a default install.
const CLAUDE_DIR = getClaudeDir()
const LIFEOS_DIR = getLifeosDir()
const USER_DIR = join(LIFEOS_DIR, "USER")
const TELOS_DIR = join(USER_DIR, "TELOS")

// ── Per-tab data-source registry ──
//
// Each entry lists files (or directories) whose mtime contributes to the
// tab's freshness. Globs are expanded shallowly: a directory entry contributes
// every direct *.md file. Missing files are silently ignored — the tab can
// still render `unknown` rather than 500.

interface SourceSpec {
  /** Display name shown in tooltip (short — under 30 chars). */
  name: string
  /** Absolute path on disk. */
  path: string
  /** When `true`, expand to direct *.md children at runtime. */
  expand?: boolean
}

/** A tab whose sources move at runtime (the active company dir) registers a resolver instead of a fixed list. */
type SourceEntry = SourceSpec[] | (() => SourceSpec[])

const BUSINESS_DIR = join(USER_DIR, "WORK", "YOUR_COMPANIES")

const REGISTRY: Record<string, SourceEntry> = {
  telos: [
    { name: "TELOS.md", path: join(TELOS_DIR, "TELOS.md") },
    { name: "PRINCIPAL_TELOS.md", path: join(TELOS_DIR, "PRINCIPAL_TELOS.md") },
    { name: "LIFEOS_STATE.json", path: join(TELOS_DIR, "LIFEOS_STATE.json") },
    { name: "CURRENT_STATE/", path: join(TELOS_DIR, "CURRENT_STATE"), expand: true },
    { name: "IDEAL_STATE/", path: join(TELOS_DIR, "IDEAL_STATE"), expand: true },
  ],
  work: [
    { name: "STATE/work.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "work.json") },
    { name: "WORK/config.yaml", path: join(USER_DIR, "WORK", "config.yaml") },
    { name: "PROJECTS.md", path: join(USER_DIR, "PROJECTS.md") },
  ],
  today: [
    { name: "HEALTH/current.json", path: join(USER_DIR, "HEALTH", "current.json") },
    { name: "STATE/log.jsonl", path: join(USER_DIR, "STATE", "log.jsonl") },
    { name: "prioritize/latest.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "prioritize", "latest.json") },
    { name: "STATE/work.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "work.json") },
  ],
  health: [
    { name: "HEALTH/", path: join(USER_DIR, "HEALTH"), expand: true },
    { name: "IDEAL_STATE/HEALTH.md", path: join(TELOS_DIR, "IDEAL_STATE", "HEALTH.md") },
  ],
  finances: [
    { name: "FINANCES/", path: join(USER_DIR, "FINANCES"), expand: true },
    { name: "IDEAL_STATE/MONEY.md", path: join(TELOS_DIR, "IDEAL_STATE", "MONEY.md") },
  ],
  // public PR #2104, @pai-scaffolde: Business data lives under WORK/YOUR_COMPANIES/ in the
  // shipped USER scaffold; the scaffold ships no USER/BUSINESS. The pill dates exactly the files
  // /api/life/business reads (ISC-19.1): expanding the directory saw only the scaffold README.
  business: () => businessSourcePaths(BUSINESS_DIR).map((path) => ({ name: relative(BUSINESS_DIR, path), path })),
  local: [
    // public PR #2208, @pai-scaffolde: USER/LOCAL/ does not exist; the local digest is written here.
    { name: "LocalIntelligence/latest.json", path: join(USER_DIR, "CUSTOMIZATIONS", "SKILLS", PRIVATE_SKILL_NAMES.localintelligence, "latest.json") },
    { name: "PRINCIPAL_IDENTITY.md", path: join(USER_DIR, "PRINCIPAL", "PRINCIPAL_IDENTITY.md") },
  ],
  knowledge: [
    { name: "KNOWLEDGE/", path: join(LIFEOS_DIR, "MEMORY", "KNOWLEDGE"), expand: true },
  ],
  hooks: [
    { name: "hooks/", path: join(CLAUDE_DIR, "hooks"), expand: true },
    { name: "settings.json", path: join(CLAUDE_DIR, "settings.json") },
  ],
  algorithm: [
    { name: "ALGORITHM/", path: join(LIFEOS_DIR, "ALGORITHM"), expand: true },
    { name: "RULES/", path: join(LIFEOS_DIR, "RULES"), expand: true },
    { name: "LIFEOS_SYSTEM_PROMPT.md", path: join(LIFEOS_DIR, "LIFEOS_SYSTEM_PROMPT.md") },
    { name: "OPERATIONAL_PREFERENCES.md", path: join(USER_DIR, "CONFIG", "OPERATIONAL_PREFERENCES.md") },
  ],
  skills: [
    { name: "skills/", path: join(CLAUDE_DIR, "skills"), expand: true },
  ],
  agents: [
    { name: "agents/", path: join(CLAUDE_DIR, "agents"), expand: true },
  ],
  docs: [
    { name: "DOCUMENTATION/", path: join(LIFEOS_DIR, "DOCUMENTATION"), expand: true },
  ],
  workflows: [
    { name: "USER/CUSTOMIZATIONS/WORKFLOWS/", path: join(USER_DIR, "CUSTOMIZATIONS", "WORKFLOWS"), expand: true },
  ],
  security: [
    { name: "USER/SECURITY/", path: join(USER_DIR, "SECURITY"), expand: true },
  ],
  performance: [
    { name: "MEMORY/OBSERVABILITY/", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY"), expand: true },
  ],
  synapse: [
    { name: "KNOWLEDGE/Ideas/", path: join(LIFEOS_DIR, "MEMORY", "KNOWLEDGE", "Ideas"), expand: true },
    { name: `${PRIVATE_SKILL_NAMES.social}/State/`, path: join(CLAUDE_DIR, "skills", PRIVATE_SKILL_NAMES.social, "State") },
  ],
  ledger: [
    { name: "SYSTEMUPDATES/index.json", path: join(LIFEOS_DIR, "MEMORY", "SYSTEMUPDATES", "index.json") },
    { name: "SYSTEMUPDATES/deploys.jsonl", path: join(LIFEOS_DIR, "MEMORY", "SYSTEMUPDATES", "deploys.jsonl") },
    { name: "VERSION", path: join(LIFEOS_DIR, "VERSION") },
    { name: "STATE/integrity/", path: join(LIFEOS_DIR, "MEMORY", "STATE", "integrity"), expand: true },
  ],
  assistant: [
    { name: "DA_IDENTITY.md", path: join(USER_DIR, "DIGITAL_ASSISTANT", "DA_IDENTITY.md") },
    { name: "PRINCIPAL_IDENTITY.md", path: join(USER_DIR, "PRINCIPAL", "PRINCIPAL_IDENTITY.md") },
  ],
  gear: [
    { name: "GEAR.md", path: join(USER_DIR, "GEAR.md") },
  ],
  atlas: [
    { name: "atlas/snapshot.json", path: join(HOME, ".local", "state", "lifeos", "atlas", "snapshot.json") },
    { name: "atlas/atlas.db", path: join(HOME, ".local", "state", "lifeos", "atlas", "atlas.db") },
  ],
}

// ── Module state ──

const MODULE_NAME = "tab-freshness"

interface ModuleState {
  running: boolean
  startedAt: Date | null
  cache: Map<string, { payload: unknown; expiresAt: number }>
}

const state: ModuleState = {
  running: false,
  startedAt: null,
  cache: new Map(),
}

const CACHE_TTL_MS = 60_000

// ── Helpers ──

interface ResolvedSource {
  name: string
  path: string
  exists: boolean
  mtime: Date | null
}

function resolveSpec(spec: SourceSpec): ResolvedSource[] {
  if (!existsSync(spec.path)) {
    return [{ name: spec.name, path: spec.path, exists: false, mtime: null }]
  }
  const stat = statSync(spec.path)
  if (spec.expand && stat.isDirectory()) {
    const out: ResolvedSource[] = []
    let entries: string[] = []
    try {
      // ported from public PR #1741, @elhoim — `.yml` is as valid a YAML suffix as `.yaml`
      entries = readdirSync(spec.path).filter((e) => e.endsWith(".md") || e.endsWith(".json") || e.endsWith(".yaml") || e.endsWith(".yml"))
    } catch {
      // unreadable dir — record as missing
      return [{ name: spec.name, path: spec.path, exists: false, mtime: null }]
    }
    for (const e of entries) {
      const p = join(spec.path, e)
      try {
        const s = statSync(p)
        if (s.isFile()) {
          out.push({ name: `${spec.name.replace(/\/$/, "")}/${e}`, path: p, exists: true, mtime: s.mtime })
        }
      } catch {
        // ignore single-file failure
      }
    }
    if (out.length === 0) {
      // directory exists but no qualifying children — treat directory mtime as the signal
      return [{ name: spec.name, path: spec.path, exists: true, mtime: stat.mtime }]
    }
    return out
  }
  return [{ name: spec.name, path: spec.path, exists: true, mtime: stat.mtime }]
}

// Pull `last_reviewed` (preferred) or `last_updated` from a markdown file's
// frontmatter. Returns null if neither is present or the file is unreadable.
// This lets the freshness pill prefer the principal-curated date over a hot
// auto-generated mtime where available.
function readFrontmatterDate(filePath: string): Date | null {
  try {
    const content = readFileSync(filePath, "utf-8")
    if (!content.startsWith("---")) return null
    const end = content.indexOf("\n---", 3)
    if (end < 0) return null
    const fm = content.slice(0, end)
    const reviewed = fm.match(/^last_reviewed:\s*([^\s\n]+)/m)
    if (reviewed) {
      const d = new Date(reviewed[1])
      if (!isNaN(d.getTime())) return d
    }
    const updated = fm.match(/^last_updated:\s*([^\s\n]+)/m)
    if (updated) {
      const d = new Date(updated[1])
      if (!isNaN(d.getTime())) return d
    }
    return null
  } catch {
    return null
  }
}

function tierFromDays(daysOld: number | null): "fresh" | "aging" | "stale" | "unknown" {
  if (daysOld == null) return "unknown"
  if (daysOld <= 7) return "fresh"
  if (daysOld <= 30) return "aging"
  return "stale"
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

interface FreshnessFilePayload {
  name: string
  date: string | null
  source: "state" | "content" | "filename" | "mtime" | "unknown"
}

interface FreshnessPayload {
  tabId: string
  dataDate: string | null
  label: string
  daysOld: number | null
  tier: "fresh" | "aging" | "stale" | "unknown"
  perFile: FreshnessFilePayload[]
}

function computeTabFreshness(tabId: string): FreshnessPayload {
  const entry = REGISTRY[tabId]
  if (!entry) {
    return {
      tabId,
      dataDate: null,
      label: "no data sources registered",
      daysOld: null,
      tier: "unknown",
      perFile: [],
    }
  }
  const specs = typeof entry === "function" ? entry() : entry
  const resolved = specs.flatMap((s) => resolveSpec(s))
  const perFile: FreshnessFilePayload[] = []
  let mostRecent: Date | null = null
  let anyExist = false
  for (const r of resolved) {
    if (!r.exists || !r.mtime) {
      perFile.push({ name: r.name, date: null, source: "unknown" })
      continue
    }
    anyExist = true
    // Prefer frontmatter date for .md files
    const fmDate = r.path.endsWith(".md") ? readFrontmatterDate(r.path) : null
    const effective = fmDate ?? r.mtime
    perFile.push({
      name: r.name,
      date: isoDate(effective),
      source: fmDate ? "content" : "mtime",
    })
    if (!mostRecent || effective > mostRecent) mostRecent = effective
  }
  const daysOld = mostRecent
    ? Math.floor((Date.now() - mostRecent.getTime()) / 86_400_000)
    : null
  const tier = tierFromDays(anyExist ? daysOld : null)
  const label = anyExist ? `${perFile.filter((p) => p.date).length} of ${perFile.length} sources dated` : "no sources on disk"
  return {
    tabId,
    dataDate: mostRecent ? isoDate(mostRecent) : null,
    label,
    daysOld,
    tier,
    perFile,
  }
}

// ── Lifecycle ──

export async function start(): Promise<void> {
  console.log(`[${MODULE_NAME}] Starting...`)
  state.running = true
  state.startedAt = new Date()
  console.log(`[${MODULE_NAME}] Started — ${Object.keys(REGISTRY).length} tabs registered`)
}

export async function stop(): Promise<void> {
  console.log(`[${MODULE_NAME}] Stopping...`)
  state.running = false
  state.cache.clear()
  console.log(`[${MODULE_NAME}] Stopped`)
}

export function invalidate(): void {
  state.cache.clear()
}

export function health(): { status: string; details?: Record<string, unknown> } {
  if (!state.running) return { status: "stopped" }
  return {
    status: "healthy",
    details: {
      uptime_s: state.startedAt ? Math.floor((Date.now() - state.startedAt.getTime()) / 1000) : 0,
      tabs_registered: Object.keys(REGISTRY).length,
      cache_entries: state.cache.size,
    },
  }
}

// ── HTTP handler ──

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (pathname !== "/api/tab-freshness") return null
  const url = new URL(req.url)
  const tabId = (url.searchParams.get("tab") ?? "").trim().toLowerCase()
  if (!tabId) {
    return Response.json({
      tabId: "",
      dataDate: null,
      label: "missing ?tab= query parameter",
      daysOld: null,
      tier: "unknown",
      perFile: [],
    }, { status: 200 })
  }
  // 60s in-process cache
  const now = Date.now()
  const cached = state.cache.get(tabId)
  if (cached && now < cached.expiresAt) {
    return Response.json(cached.payload)
  }
  const payload = computeTabFreshness(tabId)
  state.cache.set(tabId, { payload, expiresAt: now + CACHE_TTL_MS })
  return Response.json(payload)
}
