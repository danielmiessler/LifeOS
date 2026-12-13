import { estatePath } from "../../CASSANDRA/Estate";
import { dayKey } from "../../TOOLS/lib/Timezone";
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
 *     dataDate: "2026-01-15",
 *     label: "TELOS context",
 *     daysOld: 0,
 *     tier: "fresh" | "aging" | "stale" | "unknown",
 *     perFile: [{ name, date, source }],
 *   }
 *
 * Tier mapping: ≤7d fresh · ≤30d aging · >30d stale · null unknown. A hand-curated file with its own review interval
 * (TelosFreshness.reviewIntervalDays) is graded against that interval instead: grade A or B fresh, C or D aging, F stale.
 *
 * Unregistered tabs return `tier: "unknown"` with HTTP 200 — never 404, so
 * the client pill stays visible across all routes.
 */

import { existsSync, statSync, readdirSync, openSync, readSync, closeSync } from "fs"
import { join, relative } from "path"
import { homedir } from "node:os";
import { businessSourcePaths } from "../lib/business-sources.ts"
import { claudeDirFor } from "../../TOOLS/Paths.ts"
import { loadDefinitionFile } from "../../WORKFLOWS/engine/format.ts"
import { occurrencesIn, isTimeTrigger } from "../../WORKFLOWS/engine/clock.ts"
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts"
import { freshnessGrade, reviewIntervalDays } from "../../TOOLS/TelosFreshness.ts"

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
// The install root (CLAUDE_PLUGIN_ROOT, CLAUDE_CONFIG_DIR or LIFEOS_SKILLS_DIR), $HOME/.claude on a default install (public PR #3156, @photomohsen).
// Resolved against the HOME read above, not os.homedir(), which Bun fixes at process start.
const CLAUDE_DIR = claudeDirFor(process.env, HOME)
const LIFEOS_DIR = join(CLAUDE_DIR, "LIFEOS")
const USER_DIR = join(LIFEOS_DIR, "USER")
const TELOS_DIR = join(USER_DIR, "TELOS")

// ── Per-tab data-source registry ──
//
// Each entry lists files (or directories) whose mtime contributes to the
// tab's freshness. Globs are expanded shallowly: a directory entry contributes
// every direct *.md, *.json, *.jsonl, *.yaml or *.yml file. Missing files are silently ignored — the tab can
// still render `unknown` rather than 500.

interface SourceSpec {
  /** Display name shown in tooltip (short — under 30 chars). */
  name: string
  /** Absolute path on disk. */
  path: string
  /** When `true`, expand to direct .md/.json/.jsonl/.yaml/.yml children at runtime. */
  expand?: boolean
  /** A file name to date inside each direct subfolder of `path` (a skill's SKILL.md sits one folder down). */
  nested?: string
  /** The workflow that writes this file. Its own schedule is the file's cadence (ISC-19.3); a source with
   *  no producer is hand-curated and keeps the day tiers. */
  producer?: string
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
    { name: "STATE/work.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "work.json"), producer: "worksweep" },
    { name: "WORK/config.yaml", path: join(USER_DIR, "WORK", "config.yaml") },
    { name: "PROJECTS.md", path: join(USER_DIR, "PROJECTS.md") },
  ],
  today: [
    { name: "HEALTH/current.json", path: join(USER_DIR, "HEALTH", "current.json"), producer: "healthsync" },
    { name: "STATE/log.jsonl", path: join(USER_DIR, "STATE", "log.jsonl") },
    { name: "prioritize/latest.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "prioritize", "latest.json"), producer: "prioritize" },
    { name: "STATE/work.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "work.json"), producer: "worksweep" },
  ],
  health: [
    { name: "HEALTH/current.json", path: join(USER_DIR, "HEALTH", "current.json"), producer: "healthsync" },
    { name: "HEALTH/", path: join(USER_DIR, "HEALTH"), expand: true },
    { name: "IDEAL_STATE/HEALTH.md", path: join(TELOS_DIR, "IDEAL_STATE", "HEALTH.md") },
  ],
  finances: [
    { name: "FINANCES/cfo-state.json", path: join(USER_DIR, "FINANCES", "cfo-state.json"), producer: "cfo-check" },
    { name: "FINANCES/", path: join(USER_DIR, "FINANCES"), expand: true },
    { name: "IDEAL_STATE/MONEY.md", path: join(TELOS_DIR, "IDEAL_STATE", "MONEY.md") },
  ],
  // public PR #2104, @pai-scaffolde: Business data lives under WORK/YOUR_COMPANIES/ in the
  // shipped USER scaffold; the scaffold ships no USER/BUSINESS. The pill dates exactly the files
  // /api/life/business reads (ISC-19.1): expanding the directory saw only the scaffold README.
  business: () => businessSourcePaths(BUSINESS_DIR).map((path) => ({ name: relative(BUSINESS_DIR, path), path })),
  local: [
    // public PR #2208, @pai-scaffolde: USER/LOCAL/ does not exist; the local digest is written here.
    ...(PRIVATE_SKILL_NAMES.localintelligence ? [{ name: "LocalIntelligence/latest.json", path: join(USER_DIR, "CUSTOMIZATIONS", "SKILLS", PRIVATE_SKILL_NAMES.localintelligence, "latest.json"), producer: "local-intelligence-refresh" }] : []),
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
    { name: "CONSTITUTION.md", path: join(LIFEOS_DIR, "CONSTITUTION.md") },
    { name: "PREFERENCES.md", path: join(USER_DIR, "CONFIG", "PREFERENCES.md") },
  ],
  // The skills page reads every skills/<Name>/SKILL.md; expanding skills/ alone saw only the loose files at its top, never a skill's SKILL.md (public issue #3222).
  skills: [
    { name: "skills/", path: join(CLAUDE_DIR, "skills"), expand: true },
    { name: "skills/", path: join(CLAUDE_DIR, "skills"), nested: "SKILL.md" },
  ],
  // The agents page reads the subagent event log, so a recent run keeps the pill fresh however old the definitions are (public issue #3221).
  agents: [
    { name: "agents/", path: join(CLAUDE_DIR, "agents"), expand: true },
    { name: "subagent-events.jsonl", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "subagent-events.jsonl") },
  ],
  docs: [
    { name: "DOCUMENTATION/", path: join(LIFEOS_DIR, "DOCUMENTATION"), expand: true },
  ],
  // The workflows page reads the definitions home (USER/WORKFLOWS) and the run ledger; USER/CUSTOMIZATIONS/WORKFLOWS ships
  // no definitions, so dating it made the pill stale while runs were minutes old (public issue #3221).
  workflows: [
    { name: "USER/WORKFLOWS/", path: join(USER_DIR, "WORKFLOWS"), expand: true },
    { name: "STATE/workflows/runs.jsonl", path: join(LIFEOS_DIR, "MEMORY", "STATE", "workflows", "runs.jsonl") },
  ],
  risk: [
    { name: "TELOS.md (## Risks)", path: join(TELOS_DIR, "TELOS.md") },
    { name: "estate register", path: estatePath() },
    { name: "Achilles registry.json", path: join(USER_DIR, "SECURITY", "ACHILLES", "registry.json") },
  ],
  security: [
    { name: "USER/SECURITY/", path: join(USER_DIR, "SECURITY"), expand: true },
  ],
  performance: [
    { name: "MEMORY/OBSERVABILITY/", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY"), expand: true },
  ],
  fleet: [
    { name: "STATE/fleet/check.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "fleet", "check.json") },
  ],
  hillclimb: [
    { name: "STATE/HillClimb/", path: join(LIFEOS_DIR, "MEMORY", "STATE", "HillClimb"), expand: true },
  ],
  synapse: [
    { name: "KNOWLEDGE/Ideas/", path: join(LIFEOS_DIR, "MEMORY", "KNOWLEDGE", "Ideas"), expand: true },
    ...(PRIVATE_SKILL_NAMES.social ? [{ name: `${PRIVATE_SKILL_NAMES.social}/State/`, path: join(CLAUDE_DIR, "skills", PRIVATE_SKILL_NAMES.social, "State") }] : []),
  ],
  replay: [
    { name: "statvs ship.log", path: join(HOME, ".local", "state", "lifeos", "statvs", "ship.log") },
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
    { name: "atlas/snapshot.json", path: join(HOME, ".local", "state", "lifeos", "atlas", "snapshot.json"), producer: "atlas" },
  ],
  // public issue #3308: the six pages that had no pill date the files their own APIs read.
  apps: [
    { name: "PROJECTS.md", path: join(USER_DIR, "PROJECTS.md") },
    { name: "apps cards.json", path: join(process.env.PULSE_APPS_CACHE || join(HOME, "Library", "Caches", "LifeOS", "pulse-apps"), "cards.json") },
  ],
  router: [
    { name: "STATE/route-ledger/", path: join(LIFEOS_DIR, "MEMORY", "STATE", "route-ledger"), expand: true },
    { name: "usage-daily.jsonl", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "usage-daily.jsonl") },
  ],
  usage: [
    { name: "usage-daily.jsonl", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "usage-daily.jsonl") },
    { name: "anthropic-cost.jsonl", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "anthropic-cost.jsonl") },
    { name: "accounts-usage.json", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "accounts-usage.json") },
    { name: "overage-summary.json", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "overage-summary.json") },
  ],
  velocity: [
    { name: "velocity/meta.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "velocity", "meta.json") },
    { name: "velocity/deeds.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "velocity", "deeds.json") },
    { name: "velocity/prs.json", path: join(LIFEOS_DIR, "MEMORY", "STATE", "velocity", "prs.json") },
  ],
  vigil: [
    { name: "vigil outbox.jsonl", path: join(process.env.VIGIL_STATE_DIR || join(HOME, ".local", "state", "lifeos", "vigil"), "outbox.jsonl") },
    { name: "vigil ticks.jsonl", path: join(process.env.VIGIL_STATE_DIR || join(HOME, ".local", "state", "lifeos", "vigil"), "ticks.jsonl") },
  ],
  // /watcher runs its checks live on each read; the vigil tick is what says when they last ran on their own.
  watcher: [
    { name: "vigil ticks.jsonl", path: join(process.env.VIGIL_STATE_DIR || join(HOME, ".local", "state", "lifeos", "vigil"), "ticks.jsonl") },
  ],
  // /memory/health (Pulse ISA F59): the memories whose health the page reads. Named in plain words, since the page
  // shows nothing a memory holds and no file of it.
  "memory-health": [
    { name: "Memory of the principal", path: join(USER_DIR, "PRINCIPAL", "PRINCIPAL_MEMORY.md") },
    { name: "Memory of the assistant", path: join(USER_DIR, "DIGITAL_ASSISTANT", "DA_MEMORY.md") },
    // The reviewer log, never the conversation files: a file there is named for what was said.
    { name: "Memory reviews", path: join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "reviewer-runs.jsonl") },
  ],
}

// A tab whose page belongs to a module a public install does not carry is registered only when that module is
// present beside this file, so a registry entry never reads a private module's data on an install without it.
if (existsSync(join(import.meta.dir, "campaigns.ts"))) {
  REGISTRY.campaigns = [{ name: "USER/CAMPAIGNS/", path: join(USER_DIR, "CAMPAIGNS"), expand: true }]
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
const EXPAND_LIMIT = 200

// ── Helpers ──

interface ResolvedSource {
  name: string
  path: string
  exists: boolean
  mtime: Date | null
  producer?: string
}

// ── Producer cadence (ISC-19.3, ISC-19.5) ──
//
// A produced file is due as often as the workflow that writes it runs. The cadence is read from that
// workflow's own definition, so a schedule change moves the check with it. A definition is parsed again
// only when its file's mtime changes; nothing here runs on a timer.

const DEFS_DIR = join(USER_DIR, "WORKFLOWS")
const cadenceCache = new Map<string, { mtimeMs: number; minutes: number | null }>()
let definitionParses = 0

/** Shortest repeat period across a definition's time triggers, in minutes, or null when it has none. */
function periodMinutes(path: string): number | null {
  definitionParses++
  let def: ReturnType<typeof loadDefinitionFile>["def"]
  try {
    def = loadDefinitionFile(path).def
  } catch {
    return null
  }
  const now = new Date()
  const until = new Date(now.getTime() + 62 * 86_400_000)
  let best: number | null = null
  for (const t of def.triggers ?? []) {
    if (!isTimeTrigger(t) || t.type === "once") continue
    let minutes: number | null = null
    if (t.type === "interval") minutes = t.minutes
    else {
      const zone = t.timezone && t.timezone !== "principal" ? t.timezone : "UTC"
      // The median gap, so a clock-change day (a 23 or 25 h "day") does not set the cadence.
      const at = occurrencesIn(t, now, until, zone).map((o) => o.at.getTime())
      const gaps = at.slice(1).map((v, i) => Math.round((v - at[i]) / 60_000)).sort((a, b) => a - b)
      if (gaps.length) minutes = gaps[Math.floor(gaps.length / 2)]
    }
    if (minutes && (best == null || minutes < best)) best = minutes
  }
  return best
}

/** True once this install has defined any workflow: only then can a named producer be missing or misspelled. */
function hasWorkflowDefinitions(): boolean {
  try {
    return readdirSync(DEFS_DIR).some((f) => f.endsWith(".workflow.yaml"))
  } catch {
    return false
  }
}

export function producerCadenceMinutes(workflow: string): number | null {
  const path = join(DEFS_DIR, `${workflow}.workflow.yaml`)
  let mtimeMs: number
  try {
    mtimeMs = statSync(path).mtimeMs
  } catch {
    cadenceCache.delete(workflow)
    return null
  }
  const hit = cadenceCache.get(workflow)
  if (hit && hit.mtimeMs === mtimeMs) return hit.minutes
  const minutes = periodMinutes(path)
  cadenceCache.set(workflow, { mtimeMs, minutes })
  return minutes
}

type Tier = "fresh" | "aging" | "stale" | "unknown"
const TIER_RANK: Record<Tier, number> = { unknown: 0, fresh: 1, aging: 2, stale: 3 }

/** One missed run plus a half-period is aging; two missed runs is stale. The 30 min covers a run's own length. */
export function producedTier(ageMinutes: number, cadenceMinutes: number): Tier {
  if (ageMinutes <= cadenceMinutes * 1.5 + 30) return "fresh"
  if (ageMinutes <= cadenceMinutes * 3 + 30) return "aging"
  return "stale"
}

export function freshnessStats(): { definitionParses: number } {
  return { definitionParses }
}

/** A modification time that is a real instant: a zero or negative time is no timestamp, never 1970. */
const realTime = (d: Date): Date | null => (d.getTime() > 0 ? d : null)

/** One dated entry per direct subfolder that holds `spec.nested`; a folder with none contributes nothing. */
function resolveNested(spec: SourceSpec, dirMtime: Date): ResolvedSource[] {
  const base = spec.name.replace(/\/$/, "")
  let subs: string[] = []
  try {
    subs = readdirSync(spec.path, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return [{ name: spec.name, path: spec.path, exists: false, mtime: null }]
  }
  const found: ResolvedSource[] = []
  for (const sub of subs) {
    const p = join(spec.path, sub, spec.nested!)
    try {
      const s = statSync(p)
      if (s.isFile()) found.push({ name: `${base}/${sub}/${spec.nested}`, path: p, exists: true, mtime: realTime(s.mtime) })
    } catch {
      // a folder without the file is not a source
    }
  }
  if (found.length === 0) return [{ name: spec.name, path: spec.path, exists: true, mtime: realTime(dirMtime) }]
  if (found.length > EXPAND_LIMIT) {
    // Date a large set by its newest member so the pill stays cheap and honest (ISC-19.5).
    const newest = found.reduce<Date | null>((m, r) => (r.mtime && (!m || r.mtime > m) ? r.mtime : m), null)
    return [{ name: `${base}/*/${spec.nested} (${found.length} files)`, path: spec.path, exists: true, mtime: newest }]
  }
  return found
}

function resolveSpec(spec: SourceSpec): ResolvedSource[] {
  if (!existsSync(spec.path)) {
    return [{ name: spec.name, path: spec.path, exists: false, mtime: null, producer: spec.producer }]
  }
  const stat = statSync(spec.path)
  if (spec.nested && stat.isDirectory()) return resolveNested(spec, stat.mtime)
  if (spec.expand && stat.isDirectory()) {
    const out: ResolvedSource[] = []
    let entries: string[] = []
    try {
      // ported from public PR #1741, @elhoim — `.yml` is as valid a YAML suffix as `.yaml`
      // `.jsonl` ledgers are data files too (public PR #2293, @jacobo-ortiz): MEMORY/OBSERVABILITY holds the
      // performance tab's ledgers, and without them the pill dated the directory instead of the data.
      entries = readdirSync(spec.path).filter((e) => e.endsWith(".md") || e.endsWith(".json") || e.endsWith(".jsonl") || e.endsWith(".yaml") || e.endsWith(".yml"))
    } catch {
      // unreadable dir — record as missing
      return [{ name: spec.name, path: spec.path, exists: false, mtime: null }]
    }
    if (entries.length > EXPAND_LIMIT) {
      // Date large folders by their own mtime so freshness checks need no per-file reads (ISC-19.5).
      return [{ name: `${spec.name.replace(/\/$/, "")}/ (${entries.length} files)`, path: spec.path, exists: true, mtime: realTime(stat.mtime) }]
    }
    for (const e of entries) {
      const p = join(spec.path, e)
      try {
        const s = statSync(p)
        if (s.isFile()) {
          out.push({ name: `${spec.name.replace(/\/$/, "")}/${e}`, path: p, exists: true, mtime: realTime(s.mtime) })
        }
      } catch {
        // ignore single-file failure
      }
    }
    if (out.length === 0) {
      // directory exists but no qualifying children — treat directory mtime as the signal
      return [{ name: spec.name, path: spec.path, exists: true, mtime: realTime(stat.mtime) }]
    }
    return out
  }
  return [{ name: spec.name, path: spec.path, exists: true, mtime: realTime(stat.mtime), producer: spec.producer }]
}

// A frontmatter day ("2026-01-01") parses as UTC midnight, so its UTC slice is that day exactly; isoDate keeps it
// as written instead of moving it into the principal's zone. public issue #2851, @MatiasBarboza
const writtenDays = new WeakSet<Date>()
function asDate(raw: string): Date | null {
  const d = new Date(raw)
  if (isNaN(d.getTime()) || d.getTime() <= 0) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) writtenDays.add(d)
  return d
}

// Pull `last_reviewed` (preferred) or `last_updated` from a markdown file's
// frontmatter. Returns null if neither is present or the file is unreadable.
// This lets the freshness pill prefer the principal-curated date over a hot
// auto-generated mtime where available.
function readFrontmatterDate(filePath: string): Date | null {
  try {
    // Frontmatter sits at the top: read 4 KB, never the whole file (ISC-19.5).
    const fd = openSync(filePath, "r")
    const buf = Buffer.alloc(4096)
    let n = 0
    try {
      n = readSync(fd, buf, 0, buf.length, 0)
    } finally {
      closeSync(fd)
    }
    const content = buf.subarray(0, n).toString("utf-8")
    if (!content.startsWith("---")) return null
    const end = content.indexOf("\n---", 3)
    if (end < 0) return null
    const fm = content.slice(0, end)
    const reviewed = fm.match(/^last_reviewed:\s*([^\s\n]+)/m)
    if (reviewed) {
      const d = asDate(reviewed[1])
      if (d) return d
    }
    const updated = fm.match(/^last_updated:\s*([^\s\n]+)/m)
    if (updated) {
      const d = asDate(updated[1])
      if (d) return d
    }
    return null
  } catch {
    return null
  }
}

/** A file with its own review interval is graded on it, the A-F ratio the freshness grade uses (public issue #3223). */
function tierFromInterval(daysOld: number, intervalDays: number): Tier {
  const grade = freshnessGrade(daysOld, intervalDays)
  return grade === "A" || grade === "B" ? "fresh" : grade === "F" ? "stale" : "aging"
}

/** The file's review interval when it sits under this install's LIFEOS dir and has one, else null. */
function intervalFor(path: string): number | null {
  const rel = relative(LIFEOS_DIR, path)
  return rel.startsWith("..") ? null : reviewIntervalDays(rel, path)
}

function tierFromDays(daysOld: number | null): Tier {
  if (daysOld == null) return "unknown"
  if (daysOld <= 7) return "fresh"
  if (daysOld <= 30) return "aging"
  return "stale"
}

// A badge's data date is the principal's local day, not the UTC one. public issue #2851, @MatiasBarboza
export function isoDate(d: Date): string {
  return writtenDays.has(d) ? d.toISOString().slice(0, 10) : dayKey(d)!
}

interface FreshnessFilePayload {
  name: string
  date: string | null
  source: "state" | "content" | "filename" | "mtime" | "unknown"
  /** Produced sources only: the writing workflow, its cadence, the file's age, and whether it is past fresh. */
  producer?: string
  cadenceMinutes?: number
  ageMinutes?: number | null
  late?: boolean
  unresolved?: boolean
  /** Hand-curated sources with their own review interval: that interval, in days. */
  reviewIntervalDays?: number
}

interface FreshnessPayload {
  tabId: string
  dataDate: string | null
  label: string
  daysOld: number | null
  tier: Tier
  perFile: FreshnessFilePayload[]
}

interface LateSource {
  tab: string
  name: string
  producer: string
  ageMinutes: number | null
  cadenceMinutes: number
}

function computeTabFreshness(tabId: string): FreshnessPayload {
  const entry = Object.prototype.hasOwnProperty.call(REGISTRY, tabId) ? REGISTRY[tabId] : undefined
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
  // A produced file named explicitly may also sit inside an expanded directory; list it once, as produced.
  const byPath = new Map<string, ResolvedSource>()
  for (const r of specs.flatMap((s) => resolveSpec(s))) {
    const prior = byPath.get(r.path)
    if (!prior || (!prior.producer && r.producer)) byPath.set(r.path, r)
  }
  const now = Date.now()
  const workflowsInUse = hasWorkflowDefinitions()
  const perFile: FreshnessFilePayload[] = []
  let mostRecent: Date | null = null
  let anyExist = false
  let producedTierMax: Tier | null = null
  // Hand-curated sources: the tab is as fresh as its freshest one, each graded on its own interval or the day tiers.
  let curatedBest: Tier | null = null
  for (const r of byPath.values()) {
    const cadence = r.producer ? producerCadenceMinutes(r.producer) : null
    // A named producer with no recurring schedule (renamed, misspelled, unparseable) is reported, so it cannot
    // pass the probe by quietly reading as hand-curated (ISC-19.11). An install that has no workflow definitions
    // at all has set no producer up, so there is nothing to resolve and its sources are just unknown.
    const unresolved = r.producer && !cadence && (r.exists || workflowsInUse) ? { producer: r.producer, unresolved: true } : {}
    if (!r.exists || !r.mtime) {
      // A produced file that is missing was never written by its producer: that is late, not unknown.
      if (r.producer && cadence) {
        perFile.push({ name: r.name, date: null, source: "unknown", producer: r.producer, cadenceMinutes: cadence, ageMinutes: null, late: true })
        producedTierMax = "stale"
      } else perFile.push({ name: r.name, date: null, source: "unknown", ...unresolved })
      continue
    }
    anyExist = true
    if (r.producer && cadence) {
      // Produced data is dated by when it was written; frontmatter is for hand-curated files.
      const ageMinutes = Math.floor((now - r.mtime.getTime()) / 60_000)
      const t = producedTier(ageMinutes, cadence)
      perFile.push({ name: r.name, date: isoDate(r.mtime), source: "mtime", producer: r.producer, cadenceMinutes: cadence, ageMinutes, late: t !== "fresh" })
      if (!producedTierMax || TIER_RANK[t] > TIER_RANK[producedTierMax]) producedTierMax = t
      if (!mostRecent || r.mtime > mostRecent) mostRecent = r.mtime
      continue
    }
    // Prefer frontmatter date for .md files
    const fmDate = r.path.endsWith(".md") ? readFrontmatterDate(r.path) : null
    const effective = fmDate ?? r.mtime
    const interval = intervalFor(r.path)
    const ageDays = Math.floor((now - effective.getTime()) / 86_400_000)
    const t = interval ? tierFromInterval(ageDays, interval) : tierFromDays(ageDays)
    if (!curatedBest || TIER_RANK[t] < TIER_RANK[curatedBest]) curatedBest = t
    perFile.push({
      ...unresolved,
      name: r.name,
      date: isoDate(effective),
      source: fmDate ? "content" : "mtime",
      ...(interval ? { reviewIntervalDays: interval } : {}),
    })
    if (!mostRecent || effective > mostRecent) mostRecent = effective
  }
  const daysOld = mostRecent
    ? Math.floor((now - mostRecent.getTime()) / 86_400_000)
    : null
  // A tab with produced data is as fresh as its worst produced source (ISC-19.4); hand-curated tabs keep the day tiers.
  const tier = producedTierMax ?? curatedBest ?? "unknown"
  const lateCount = perFile.filter((p) => p.late).length
  const label = anyExist || producedTierMax
    ? `${perFile.filter((p) => p.date).length} of ${perFile.length} sources dated${lateCount ? ` · ${lateCount} late` : ""}`
    : "no sources on disk"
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

/** Every tab id with registered sources, so the dashboard's pill map can be checked against it (ISC-19.9). */
export function registeredTabs(): string[] {
  return Object.keys(REGISTRY)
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

/**
 * The answer names the principal's files and their dates across every tab, so this door checks its
 * caller itself (lib/module-caller.ts), the same check pulse.ts runs ahead of routing: a process on
 * this Mac or one of the principal's tailnet devices with the principal's identity, and a loopback
 * or own Host. `peerAddress` is the socket's remote address; with LAN access on, a request whose
 * address is unknown is refused.
 */
export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (pathname !== "/api/tab-freshness") return null
  const refusal = moduleCallerRefusal(req, peerAddress)
  if (refusal) return callerRefusedResponse(refusal)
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
  if (tabId === "all") return Response.json(allTabs())
  // An id with no registered sources is answered without a lookup that could reach Object.prototype, and without a
  // cache entry, so made-up ids cannot grow the cache (ISC-19.10).
  if (!Object.prototype.hasOwnProperty.call(REGISTRY, tabId)) return Response.json(computeTabFreshness(tabId))
  return Response.json(cachedTab(tabId))
}

// 60s in-process cache; a read is the only thing that computes (ISC-19.5).
function cachedTab(tabId: string): FreshnessPayload {
  const now = Date.now()
  const cached = state.cache.get(tabId)
  if (cached && now < cached.expiresAt) return cached.payload as FreshnessPayload
  const payload = computeTabFreshness(tabId)
  state.cache.set(tabId, { payload, expiresAt: now + CACHE_TTL_MS })
  return payload
}

/** The ISC-19 probe: every registered tab, each produced source past its producer's cadence, and each producer
 *  that could not be resolved to a schedule. */
function allTabs(): { tabs: FreshnessPayload[]; late: LateSource[]; unresolved: { tab: string; name: string; producer: string }[] } {
  const tabs = Object.keys(REGISTRY).map(cachedTab)
  const late: LateSource[] = []
  const unresolved: { tab: string; name: string; producer: string }[] = []
  for (const t of tabs) {
    for (const p of t.perFile) {
      if (p.late && p.producer && p.cadenceMinutes) late.push({ tab: t.tabId, name: p.name, producer: p.producer, ageMinutes: p.ageMinutes ?? null, cadenceMinutes: p.cadenceMinutes })
      if (p.unresolved && p.producer) unresolved.push({ tab: t.tabId, name: p.name, producer: p.producer })
    }
  }
  return { tabs, late, unresolved }
}
