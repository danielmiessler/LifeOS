// ── Module registry ──
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
// ported from public PR #1748, @elhoim
//
// A switch is not the whole story: a surface whose backend this install does not carry
// (a component the public payload leaves out, a CLI that was never installed) is reported
// off by `withBackendAvailability()`, so the nav never offers a tab that opens on nothing.
//
// Every Pulse surface a human can switch off, and the default it ships with.
// Infrastructure the daemon needs in order to serve anything at all —
// observability (the dashboard itself), hooks, tab-freshness, menubar, siri,
// doctor — is deliberately absent: those are not modules you use, they are how
// Pulse runs, and a "disabled" one would leave a dashboard that cannot render.
//
// Keys are the tab/module name. `resolveModules()` layers these defaults, then
// the system PULSE.toml, then the user PULSE.user.toml (which wins) — and
// within each tier, the legacy per-section `[x].enabled` flags first, then the
// `[modules]` table. Existing installs keep working untouched.
//
// Every default below is the value the pre-[modules] code actually produced for
// a config with no such section, so an unchanged PULSE.toml resolves to exactly
// the module set it loaded before. That is why `syslog` and `da` are false: their old gates were truthy checks (`config.x?.enabled`) over a
// `{ enabled: false }` fallback, unlike everything else, whose gates were
// `!== false`.
export const MODULE_DEFAULTS: Record<string, boolean> = {
  // The read-only workflow inventory; PULSE.toml ships it on, and pulse.ts has always loaded it.
  workflows: true,
  telos: true, work: true, content: true, health: true, finances: true,
  business: true, growth: true, local: true, gear: true, atlas: true,
  memory: true, synapse: true, homesecurity: true, fleet: true, hillclimb: true, assay: true, books: true, "user-index": true, conduit: true, projects: true, prioritize: true, today: true, "ideal-state": true, review: true, ask: true,
  ledger: true, replay: true, upgrades: true, hypotheses: true, usage: true, router: true,
  performance: true, bunker: true, algorithm: true, evals: true, gauntlet: true,
  threatmodel: true, achilles: true, pentest: true, cassandra: true, campaigns: true, socrates: true, vigil: true, relay: true, vera: true, docs: true, voice: true, velocity: true, share: true,
  syslog: false, da: false,
  // Corpus and House read private skills (a corpus client and Worker; home-device bridges) that a release does
  // not include, so both are opt-in: a fresh install never shows a tab whose setup files were pruned.
  corpus: false, house: false,
}

// Legacy `[section].enabled` flags that predate the `[modules]` table, mapped to
// their module key. Honouring these is what keeps a pre-existing PULSE.toml
// working after an upgrade — notably `[local_intelligence]`, `[hypotheses]` and
// `[upgrades]`, whose flags were read by loadModules() but never plumbed
// through loadPulseConfig(), so setting any of them to false silently did
// nothing.
export const LEGACY_SECTION_KEYS: Record<string, string> = {
  local_intelligence: "local", hypotheses: "hypotheses", upgrades: "upgrades",
  telos: "telos", work: "work", content: "content", bunker: "bunker",
  performance: "performance", syslog: "syslog", voice: "voice",
  da: "da",
}

// One config tier's worth of overrides: legacy `[section].enabled` flags first,
// then the `[modules]` table (which wins within the tier).
function applyTier(modules: Record<string, boolean>, parsed: Record<string, unknown>): void {
  for (const [section, key] of Object.entries(LEGACY_SECTION_KEYS)) {
    const enabled = (parsed[section] as { enabled?: boolean } | undefined)?.enabled
    if (typeof enabled === "boolean") modules[key] = enabled
  }
  const table = parsed.modules as Record<string, unknown> | undefined
  if (table) {
    for (const [key, value] of Object.entries(table)) {
      if (typeof value === "boolean") modules[key] = value
    }
  }
}

/**
 * Merge defaults ← system tier ← user tier into one map. Within each tier the
 * legacy section flags apply first, then that tier's `[modules]` table.
 *
 * The user tier (LIFEOS/USER/CONFIG/PULSE.user.toml, release-stripped) is where
 * machine-specific module choices live — the shipped PULSE.toml stays generic.
 * With no user file (`userParsed` absent) this resolves exactly as the old
 * single-argument form did, so fresh installs are byte-for-byte unchanged.
 */
export function resolveModules(
  systemParsed: Record<string, unknown>,
  userParsed?: Record<string, unknown>,
): Record<string, boolean> {
  const modules = { ...MODULE_DEFAULTS }
  applyTier(modules, systemParsed)
  if (userParsed) applyTier(modules, userParsed)
  return modules
}

interface BackendProbe {
  pulseDir: string
  env: Record<string, string | undefined>
  home: string
  onPath: (cmd: string) => string | null
}

/**
 * Every file in the config root a surface needs, config-root relative (Release ISA ISC-679). A surface defaults off when
 * any one of its paths is absent: withBackendAvailability() reads this map on every Pulse start, and the release boot
 * reads the same export from the exported payload to check that no surface it turns on lacks a file. `{role}` stands
 * for the skill USER/CONFIG/private-skills.json names in that role (no release names a private skill); with no such
 * entry the path counts as absent. Share is listed empty: its CLI lives outside the config root (see MODULE_PROBES).
 */
export const MODULE_BACKEND_PATHS: Readonly<Record<string, readonly string[]>> = {
  // The five below are private modules, absent from every release payload, so a fresh install draws none of them.
  homesecurity: ["LIFEOS/PULSE/modules/homesecurity.ts"], // private: the camera and sensor module
  gauntlet: ["LIFEOS/PULSE/modules/gauntlet.ts"], // private: the benchmark module
  campaigns: ["LIFEOS/PULSE/modules/campaigns.ts"], // private: the influence-campaign module
  da: ["LIFEOS/PULSE/Assistant/module.ts"], // private: the assistant subsystem
  bunker: ["LIFEOS/PULSE/Bunker/bin/bunker.ts"], // private: the Bunker harness CLI
  // The private API routes that serve /api/pentest and the assessments tool they read.
  pentest: ["LIFEOS/PULSE/Observability/PrivateRoutes.ts", "LIFEOS/TOOLS/PentestAssessments.ts"],
  // An optional user-supplied reader for the growth tab; no release ships it.
  growth: ["LIFEOS/USER/CUSTOMIZATIONS/TOOLS/Growth.ts"],
  // The local-intelligence skill's refresher, which makes the civic digest the tab shows.
  local: ["skills/{localintelligence}/Tools/Refresh.ts"],
  share: [],
}

/** The skill a USER/CONFIG/private-skills.json role names, or null when the file, the role or a safe name is missing. */
function privateSkill(lifeosDir: string, role: string): string | null {
  const file = join(lifeosDir, "USER", "CONFIG", "private-skills.json")
  if (!existsSync(file)) return null
  try {
    const name = (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)[role]
    return typeof name === "string" && /^[\w.-]+$/.test(name) ? name : null
  } catch {
    return null
  }
}

/**
 * Where a MODULE_BACKEND_PATHS entry sits on disk for the Pulse at `pulseDir` (the config root's LIFEOS/PULSE), or null
 * when its role names no skill. LIFEOS/PULSE/ and LIFEOS/ paths resolve from pulseDir itself, so a Pulse tree is judged
 * by its own neighbours.
 */
export function backendPathOnDisk(path: string, pulseDir: string): string | null {
  const lifeosDir = dirname(pulseDir)
  let resolved = path
  for (const [token, role] of path.matchAll(/\{(\w+)\}/g)) {
    const skill = privateSkill(lifeosDir, role)
    if (skill === null) return null
    resolved = resolved.replace(token, skill)
  }
  if (resolved.startsWith("LIFEOS/PULSE/")) return join(pulseDir, resolved.slice("LIFEOS/PULSE/".length))
  if (resolved.startsWith("LIFEOS/")) return join(lifeosDir, resolved.slice("LIFEOS/".length))
  return join(dirname(lifeosDir), resolved)
}

const declaredPresent = (key: string, pulseDir: string): boolean =>
  (MODULE_BACKEND_PATHS[key] ?? []).every((path) => {
    const onDisk = backendPathOnDisk(path, pulseDir)
    return onDisk !== null && existsSync(onDisk)
  })

/**
 * Where a backend can live outside the config root: an override in the environment, or a CLI. A surface listed here is
 * on when its declared paths are all present or this probe finds the backend elsewhere.
 */
const MODULE_PROBES: Record<string, (p: BackendProbe) => boolean> = {
  // BUNKER_DIR moves the harness out of LIFEOS/PULSE/Bunker.
  bunker: (p) => !!p.env.BUNKER_DIR && existsSync(join(p.env.BUNKER_DIR, "bin", "bunker.ts")),
  // The share CLI: the SHARE_CLI override, the bun bin directory, then PATH (the order modules/share.ts resolves it).
  share: (p) => [p.env.SHARE_CLI, join(p.home, ".bun", "bin", "share")].some((c) => !!c && existsSync(c)) || !!p.onPath("share"),
}

const backendPresent = (key: string, p: BackendProbe): boolean =>
  (MODULE_BACKEND_PATHS[key]!.length > 0 && declaredPresent(key, p.pulseDir)) || (MODULE_PROBES[key]?.(p) ?? false)

/** Whether this install carries the backend a surface needs; a surface with no backend probe needs none. */
export function moduleBackendPresent(
  key: string,
  pulseDir: string,
  env: Record<string, string | undefined> = process.env,
  onPath: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
  home: string = env.HOME ?? env.USERPROFILE ?? homedir(),
): boolean {
  return !Object.hasOwn(MODULE_BACKEND_PATHS, key) || backendPresent(key, { pulseDir, env, home, onPath })
}

/**
 * Switch off every surface whose backend this install lacks. An explicit `false` in the
 * config stays false; this never turns a surface on.
 */
export function withBackendAvailability(
  modules: Record<string, boolean>,
  pulseDir: string,
  env: Record<string, string | undefined> = process.env,
  onPath: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
  home: string = env.HOME ?? env.USERPROFILE ?? homedir(),
): Record<string, boolean> {
  const out = { ...modules }
  for (const key of Object.keys(MODULE_BACKEND_PATHS)) {
    if (out[key] && !backendPresent(key, { pulseDir, env, home, onPath })) out[key] = false
  }
  return out
}

/** Why a surface reads off: its switch, a backend this install lacks, or a module that failed when Pulse started. */
export type ModuleOffReason = "config" | "backend-missing" | "startup-error"

/**
 * The reason behind every surface that reads off in `resolved` (public issue #3303). `configured` is the map the config
 * tiers produced before withBackendAvailability(); `startupFailed` names the modules Pulse switched off when their start
 * threw. A surface the config switched off reads "config" even when its backend is also missing, because turning it on
 * is the first step either way. A surface that reads on has no entry.
 */
export function moduleOffReasons(
  configured: Record<string, boolean>,
  resolved: Record<string, boolean>,
  startupFailed: ReadonlySet<string> = new Set(),
): Record<string, ModuleOffReason> {
  const out: Record<string, ModuleOffReason> = {}
  for (const [key, on] of Object.entries(resolved)) {
    if (on) continue
    out[key] = configured[key] === false ? "config" : startupFailed.has(key) ? "startup-error" : "backend-missing"
  }
  return out
}

/**
 * The routes whose first path segment is not the key of the module that owns them: the local-intelligence module answers
 * under `/api/local-intelligence` for the `local` module, and observability.ts serves the Health, Finances, Business and
 * Growth surfaces under `/api/life/`. Each route covers itself and everything under it. A route that needs no entry here
 * is `/api/<module>`, read by its first segment (moduleOfPath).
 */
export const ROUTE_MODULES: Readonly<Record<string, string>> = {
  "/api/local-intelligence": "local",
  "/api/life/health": "health",
  "/api/life/finances": "finances",
  "/api/life/business": "business",
  "/api/life/growth": "growth",
}

/** The ROUTE_MODULES entry a path falls under (the longest route it equals or sits below), or null. */
export function mappedModule(pathname: string): string | null {
  let best: string | null = null
  for (const route of Object.keys(ROUTE_MODULES)) {
    if ((pathname === route || pathname.startsWith(route + "/")) && (!best || route.length > best.length)) best = route
  }
  return best ? ROUTE_MODULES[best]! : null
}

/**
 * The module key a `/api/` path belongs to: its ROUTE_MODULES entry, else its first segment after `/api/`. The segment
 * is a candidate only: it names a module when the resolved map has that key. Null for a path outside `/api/`.
 */
export function moduleOfPath(pathname: string): string | null {
  if (!pathname.startsWith("/api/")) return null
  return mappedModule(pathname) ?? (pathname.split("/")[2] || null)
}

/**
 * The module a read is addressed to when that module is switched off or absent (Pulse ISA ISC-937): a GET under a
 * ROUTE_MODULES route whose module does not read true, or a GET of `/api/<module>` or anything under it, where
 * `<module>` is a key of the resolved map and reads false. Null for a write, a path outside `/api/`, a name that is not
 * a module, and a module that is on.
 */
export function moduleReadSwitchedOff(method: string, pathname: string, modules: Record<string, boolean>): string | null {
  if (method !== "GET" || !pathname.startsWith("/api/")) return null
  const mapped = mappedModule(pathname)
  if (mapped) return modules[mapped] === true ? null : mapped
  const name = pathname.split("/")[2] ?? ""
  return Object.hasOwn(modules, name) && modules[name] === false ? name : null
}
