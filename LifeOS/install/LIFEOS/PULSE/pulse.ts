#!/usr/bin/env bun
/**
 * LifeOS Pulse — The Unified Daemon
 *
 * Single process managing all LifeOS daemon functionality:
 *   - Cron job scheduling (heartbeat loop)
 *   - Voice notifications (ElevenLabs TTS)
 *   - Hook validation (skill-guard, agent-guard)
 *   - Observability (data APIs + dashboard)
 *   - GitHub work polling (LifeOS Worker)
 *
 * One process. One port. One launchd plist. One log file.
 */

import "../TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { join } from "path"
import { readFileSync, existsSync } from "fs"
import { dashboardHealthAt, type DashboardHealth } from "./lib/dashboard-health"
import { loadLifeosConfig } from "../TOOLS/LifeosConfig"
import { principalTimezone } from "../TOOLS/lib/Timezone"
import { parseEnv } from "../TOOLS/Env"
import { getLifeosDir, getEnvPath } from "../TOOLS/Paths"
import { isForbiddenCrossSiteWrite, isLoopbackPeer, lanCallerRefusal, loopbackPeerRefusal } from "./lib/host-guard.ts"
import { loadTailnetAccess } from "./lib/tailnet-identity.ts"
import { obfuscation } from "../TOOLS/Obfuscate"
import { policyFor } from "./lib/observer-policy.ts"
import { cachedSwitch, observed, observerActive, observerHiddenPage, observerWriteRefusal, type ObserverDeps } from "./lib/observer-project.ts"
import { moduleCallerRefusal } from "./lib/module-caller.ts"
import { getDAName } from "../../hooks/lib/identity"
import { cancellableSleep } from "./lib/cancellable-sleep" // public issue #2599, @MatiasBarboza
import { pageNotFound } from "./lib/page-not-found"

// Sentinel Host headers the Cloudflare tunnel ingress sends, so a tunnel-origin
// request is told from a loopback one. The DA-neutral form plus the per-name
// form a tunnel configured with the DA's name sends. Computed once, never a literal name.
const TUNNEL_SENTINEL_HOSTS: ReadonlySet<string> = new Set([
  "da-line.internal",
  `${getDAName().trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")}-line.internal`,
])

// ── Load .env before anything else ──

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
// public issue #2492, @sabo961: resolve the install root through Paths.ts, not a hard-coded ~/.claude
const LIFEOS_DIR = getLifeosDir()
const PULSE_DIR = join(LIFEOS_DIR, "PULSE")

const envPath = getEnvPath() // public issue #2492, @sabo961
try {
  const envContent = readFileSync(envPath, "utf-8")
  // public issue #2100, @bowlax: use unified parseEnv to handle CRLF and export prefix
  const parsed = parseEnv(envContent)
  for (const [key, value] of Object.entries(parsed)) {
    if (!process.env[key]) process.env[key] = value
  }
} catch { /* .env not found — rely on process environment */ }

// ── BILLING GUARD (defense-in-depth) ──
// Strip ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN from the daemon environment
// AFTER .env load. Every downstream module (siri, spawnClaude)
// inherits this. Prevents the Claude Agent SDK and `claude` CLI from billing
// either key instead of CLAUDE_CODE_OAUTH_TOKEN — both outrank OAuth in
// Anthropic's auth precedence chain. Each module also strips these keys (see LIFEOS/TOOLS/Inference.ts).
delete process.env.ANTHROPIC_API_KEY
delete process.env.ANTHROPIC_AUTH_TOKEN

// ── Imports ──

import {
  type CronDisablementReason,
  type DaemonState,
  loadConfig,
  isDue,
  matchesCron,
  readState,
  writeState,
  log,
  dispatch,
  isSentinel,
  runJob,
  parseConfigToml,
  moduleReadSwitchedOff,
  resolveModules,
  withBackendAvailability,
  isOversizeLanBody,
} from "./lib"

import { mappedModule, moduleOffReasons } from "./lib/modules"
import { startHooks, handleHooksRequestAsync, hooksHealth } from "./modules/hooks"
import { homedir } from "node:os";
import { heapStats } from "bun:jsc"
import { installBlockWatch, type BlockWatch } from "./lib/block-watch"
import { profileBoot, profileFor } from "./lib/profile"
import { pagerFailureTracker } from "../TOOLS/CloudPager"

// Conditional imports — modules may not exist yet during incremental migration
let voiceModule: any = null
let observabilityModule: any = null
let wikiModule: any = null
let siriModule: any = null
let gptliveModule: any = null
let talkModule: any = null
let personalPagesModule: any = null
let assistantModule: any = null
let performanceModule: any = null
let syslogModule: any = null
let workModule: any = null
let askModule: any = null
let localIntelligenceModule: any = null
let telosModule: any = null
let tabFreshnessModule: any = null
let navUseModule: any = null
let hypothesesModule: any = null
let upgradesModule: any = null
let memoryModule: any = null
let conduitModule: any = null
let menubarModule: any = null
let booksModule: any = null
let userIndexModule: any = null
let synapseModule: any = null
let homesecurityModule: any = null
let fleetModule: any = null
let hillclimbModule: any = null
let assayModule: any = null
let prioritizeModule: any = null
let todayModule: any = null
let idealStateModule: any = null
let reviewModule: any = null
let ledgerModule: any = null
let projectsModule: any = null
let assetsModule: any = null
let atlasModule: any = null
let shareModule: any = null
let velocityModule: any = null
let threatModelModule: any = null
let achillesModule: any = null
let cassandraModule: any = null
let campaignsModule: any = null
let replayModule: any = null
let socratesModule: any = null
let workflowsModule: any = null
let vigilModule: any = null
let relayModule: any = null
let corpusModule: any = null
let gauntletModule: any = null
// Modules whose start threw and that Pulse then switched off, so /api/config/modules can say why (public issue #3303).
const moduleStartupFailed = new Set<string>()
let veraModule: any = null
let usageModule: any = null
let routerModule: any = null
let bunkerModule: any = null
let contentModule: any = null
let doctorModule: any = null
let algorithmTabModule: any = null
let evalsModule: any = null

// Module gates read config.modules — one resolved map layering MODULE_DEFAULTS,
// the legacy [section].enabled flags, then the [modules] table. Infrastructure
// (observability, hooks, siri, tab-freshness, menubar, doctor) stays ungated:
// it is how Pulse serves anything at all, not a surface you switch off.
// Banner-only /notify when the voice module is off (`[voice] enabled = false`): before, the route was not mounted
// at all, so silent-banner callers (CommitmentSweep, PegWatch) got a 404 and their alert reached nobody.
// public issue #2519, @drpaulobernardy. The voice code is loaded on the first such call only to reach its own
// validation, rate limit, mute and banner path; every request it sees is rewritten to `voice_enabled: false`,
// so nothing is ever spoken. Answers 200 {voice: "off"} on success; null (a 404) if the code cannot load.
let bannerOnlyVoice: any = null
async function bannerOnlyNotify(req: Request, pathname: string): Promise<Response | null> {
  if (req.method !== "POST" && req.method !== "OPTIONS") return null
  if (!bannerOnlyVoice) {
    try {
      const mod = await import("./VoiceServer/voice")
      // Loads the settings the banner obeys (desktop notifications on or off); startVoice opens no timer or socket.
      mod.startVoice({ enabled: true })
      bannerOnlyVoice = mod
    } catch (err) {
      log("warn", "Banner-only /notify unavailable", { error: String(err) })
      return null
    }
  }
  if (req.method === "OPTIONS") return bannerOnlyVoice.handleVoiceRequest(req)
  let data: Record<string, unknown>
  try {
    const parsed = await req.json()
    data = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {}
  } catch {
    return Response.json({ status: "error", message: "Invalid JSON" }, { status: 400 })
  }
  const personality = pathname === "/notify/personality"
  const body = {
    title: personality ? "LifeOS Notification" : data.title,
    message: data.message ?? (personality ? "Notification" : undefined),
    voice_enabled: false,
    desktop_banner: data.desktop_banner,
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  const fwd = req.headers.get("x-forwarded-for")
  if (fwd) headers["x-forwarded-for"] = fwd
  const resp: Response | null = await bannerOnlyVoice.handleVoiceRequest(
    new Request(new URL("/notify", req.url), { method: "POST", headers, body: JSON.stringify(body) }),
  )
  if (!resp || !resp.ok) return resp
  const out = new Headers(resp.headers)
  out.delete("content-length")
  return Response.json({ ...(await resp.json()), voice: "off" }, { status: resp.status, headers: out })
}

let blockWatch: BlockWatch | null = null

// ported from public PR #1748, @elhoim
async function loadModules(config: PulseConfig) {
  if (config.modules.voice) {
    try {
      voiceModule = await import("./VoiceServer/voice")
    } catch (err) {
      log("warn", "Voice module not available", { error: String(err) })
    }
  }
  if (config.observability?.enabled !== false) {
    try {
      observabilityModule = await import("./Observability/observability")
    } catch (err) {
      log("warn", "Observability module not available", { error: String(err) })
    }
  }
  // Wiki module — the /docs surface.
  if (config.modules.docs) {
    try {
      wikiModule = await import("./modules/wiki")
    } catch (err) {
      log("warn", "Wiki module not available", { error: String(err) })
    }
  }
  // Siri voice-turn endpoint — always load; fails closed without SIRI_API_KEY
  try {
    siriModule = await import("./modules/siri")
  } catch (err) {
    log("warn", "Siri module not available", { error: String(err) })
  }
  // GPT-Live bridge (Twilio Media Streams ↔ GPT-Live) — always load; fails closed without keys
  try {
    gptliveModule = await import("./modules/gptlive")
  } catch (err) {
    log("warn", "gptlive module not available", { error: String(err) })
  }
  // Talk: the live voice conversation beside a session (loopback only; fails closed without the agent)
  try {
    talkModule = await import("./modules/talk")
  } catch (err) {
    log("warn", "talk module not available", { error: String(err) })
  }
  // Personal pages: standalone HTML served from the USER tree at /p (generic, empty by default)
  try {
    personalPagesModule = await import("./modules/personal-pages")
  } catch (err) {
    log("warn", "personal-pages module not available", { error: String(err) })
  }
  // Assistant (DA subsystem) is a private module stripped from the public
  // release payload. Existence-check before importing so a fresh public install
  // boots cleanly and simply omits the /assistant routes. #1419. withBackendAvailability()
  // has already switched the flag off when the module is absent.
  if (config.modules.da && existsSync(join(PULSE_DIR, "Assistant", "module.ts"))) {
    try {
      assistantModule = await import("./Assistant/module")
    } catch (err) {
      log("warn", "Assistant module not available", { error: String(err) })
    }
  }
  if (config.modules.performance) {
    try {
      performanceModule = await import("./Performance/module")
    } catch (err) {
      log("warn", "Performance module not available", { error: String(err) })
    }
  }
  if (config.modules.syslog) {
    try {
      syslogModule = await import("./modules/syslog")
    } catch (err) {
      log("warn", "Syslog module not available", { error: String(err) })
    }
  }
  if (config.modules.work) {
    try {
      workModule = await import("./modules/work")
    } catch (err) {
      log("warn", "Work module not available", { error: String(err) })
    }
  }
  if (config.modules.content) {
    try {
      contentModule = await import("./modules/content")
    } catch (err) {
      log("warn", "Content module not available", { error: String(err) })
    }
  }
  if (config.modules.local) {
    try {
      localIntelligenceModule = await import("./modules/local-intelligence")
    } catch (err) {
      log("warn", "LocalIntelligence module not available", { error: String(err) })
    }
  }
  if (config.modules.telos) {
    try {
      telosModule = await import("./modules/telos")
      // Without this, state.running stays false and /api/telos/health reports
      // "stopped" forever while every other telos endpoint works.
      // public PR #1622, @elhoim
      if (telosModule.start) await telosModule.start()
    } catch (err) {
      log("warn", "Telos freshness module not available", { error: String(err) })
    }
  }
  if (config.modules.hypotheses) {
    try {
      hypothesesModule = await import("./modules/hypotheses")
      if (hypothesesModule.start) hypothesesModule.start()
    } catch (err) {
      log("warn", "Hypotheses module not available", { error: String(err) })
    }
  }
  if (config.modules.upgrades) {
    try {
      upgradesModule = await import("./modules/upgrades")
      if (upgradesModule.start) upgradesModule.start()
    } catch (err) {
      log("warn", "Upgrades module not available", { error: String(err) })
    }
  }
  // Tab freshness — universal per-tab data-source freshness (always loaded).
  try {
    tabFreshnessModule = await import("./modules/tab-freshness")
  } catch (err) {
    log("warn", "Tab freshness module not available", { error: String(err) })
  }
  // Nav use — the most-used bar on top of the nav, counted here so every device draws the same one (always loaded, ISA F50).
  try {
    navUseModule = await import("./modules/nav-use")
  } catch (err) {
    log("warn", "Nav use module not available", { error: String(err) })
  }
  // Memory — autonomic-memory subsystem state surface.
  if (config.modules.memory) {
    try {
      memoryModule = await import("./modules/memory")
      if (memoryModule.start) memoryModule.start()
    } catch (err) {
      log("warn", "Memory module not available", { error: String(err) })
    }
  }
  // Replay — can the record be trusted, and what was going on at any moment (/replay, Pulse ISA F60).
  if (config.modules.replay) {
    try {
      replayModule = await import("./modules/replay")
      if (replayModule.start) replayModule.start()
    } catch (err) {
      log("warn", "Replay module not available", { error: String(err) })
    }
  }
  // Conduit — sensory layer daily-record surface (read-only; capture is launchd).
  if (config.modules.conduit) {
    try {
      conduitModule = await import("./modules/conduit")
      if (conduitModule.start) conduitModule.start()
    } catch (err) {
      log("warn", "Conduit module not available", { error: String(err) })
    }
  }
  // Menu bar — cross-subsystem aggregator behind the rich native menu bar dropdown.
  try {
    menubarModule = await import("./modules/menubar")
    if (menubarModule.start) menubarModule.start()
  } catch (err) {
    log("warn", "Menubar module not available", { error: String(err) })
  }
  // Books — favorite-books surface over USER/BOOKS.md.
  if (config.modules.books) {
    try {
      booksModule = await import("./modules/books")
      if (booksModule.start) booksModule.start()
    } catch (err) {
      log("warn", "Books module not available", { error: String(err) })
    }
  }
  // User index — frontmatter index of USER/ (state/user-index.json), rebuilt as files change. It was
  // written and documented as a module but never loaded, so the index went stale and its subroutes
  // 404'd. (public issue #2154, @tzioup)
  if (config.modules["user-index"]) {
    try {
      userIndexModule = await import("./modules/user-index")
      await userIndexModule.start()
    } catch (err) {
      userIndexModule = null
      log("warn", "User-index module not available", { error: String(err) })
    }
  }
  // Prioritize — work prioritization recommendations.
  if (config.modules.prioritize) {
    try {
      prioritizeModule = await import("./modules/prioritize")
      if (prioritizeModule.start) prioritizeModule.start()
    } catch (err) {
      log("warn", "Prioritize module not available", { error: String(err) })
    }
  }
  // Ideal State — recommend-only loop: open recommendations and the latest gap (read-only).
  if (config.modules["ideal-state"]) {
    try {
      idealStateModule = await import("./modules/ideal-state")
    } catch (err) {
      log("warn", "Ideal-state module not available", { error: String(err) })
    }
  }
  // Ask — the principal asks about anything on a page and the answer streams back (Pulse ISA F62).
  if (config.modules.ask) {
    try {
      askModule = await import("./modules/ask")
    } catch (err) {
      log("warn", "Ask module not available", { error: String(err) })
    }
  }
  // Review — LifeOS reviews itself daily, weekly, monthly; the principal decides here.
  if (config.modules.review) {
    try {
      reviewModule = await import("./modules/review")
    } catch (err) {
      log("warn", "Review module not available", { error: String(err) })
    }
  }
  // Today — the daily front door: agenda, blockers, top work, next move, body and mood.
  if (config.modules.today) {
    try {
      todayModule = await import("./modules/today")
      if (todayModule.start) todayModule.start()
      // Open pages learn of a rebuild over /api/live and reload themselves (Pulse ISA ISC-1431).
      // Each rebuild, and the build served at start, also starts the observer leak probe (Pulse ISA F73, ISC-1460): one run
      // per build, since the Workflows ledger refuses a repeated occurrence. Observer flips reach open pages as an
      // `observer` event on /api/live (ISC-1441).
      if (process.env.PULSE_LIVE !== "0") {
        const live = await import("./modules/live")
        const probe = process.env.PULSE_OBSERVER_PROBE === "0" ? null : live.leakProbe({
          cli: join(LIFEOS_DIR, "WORKFLOWS", "workflow.ts"),
          cwd: join(LIFEOS_DIR, ".."),
          onResult: (r) => r.skipped
            ? log("info", "Observer leak probe not started", { ...r })
            : log(r.code === 0 ? "info" : "warn", "Observer leak probe finished", { ...r }),
        })
        live.watchBuild(dashboardDir(config), live.hub, 5_000, (id) => { probe?.trigger(id) })
        if (live.hub.build) probe?.trigger(live.hub.build)
        live.watchObserver(() => obfuscation().on)
      }
    } catch (err) {
      log("warn", "Today module not available", { error: String(err) })
    }
  }
  // Synapse — input routing & capture surface (ledger, knowledge, bookmarks, flows).
  if (config.modules.synapse) {
    try {
      synapseModule = await import("./modules/synapse")
      if (synapseModule.start) synapseModule.start()
    } catch (err) {
      log("warn", "Synapse module not available", { error: String(err) })
    }
  }
  // Home security — the camera wall and recorder detections on /house (USER camera table, live probes, frames).
  if (config.modules.homesecurity && existsSync(join(PULSE_DIR, "modules", "homesecurity.ts"))) {
    try {
      homesecurityModule = await import("./modules/homesecurity")
      if (homesecurityModule.start) homesecurityModule.start()
    } catch (err) {
      log("warn", "Home security module not available", { error: String(err) })
    }
  }
  // Fleet — the machines and their throwaway VMs (skiffs) behind /fleet; reads Fleet's own state and Replay rows.
  if (config.modules.fleet) {
    try {
      fleetModule = await import("./modules/fleet")
      if (fleetModule.start) fleetModule.start()
    } catch (err) {
      log("warn", "Fleet module not available", { error: String(err) })
    }
  }
  // HillClimb — climbs, hills and ideas behind /hillclimb; reads HillClimb's own ledger and survey (Pulse ISA F35).
  if (config.modules.hillclimb) {
    try {
      hillclimbModule = await import("./modules/hillclimb")
      if (hillclimbModule.start) hillclimbModule.start()
    } catch (err) {
      log("warn", "HillClimb module not available", { error: String(err) })
    }
  }
  // Assay — the eval system's own overview behind /assay (Pulse ISA F74); reads through Assay's overview, starts nothing.
  if (config.modules.assay) {
    try {
      assayModule = await import("./modules/assay")
      if (assayModule.start) assayModule.start()
    } catch (err) {
      log("warn", "Assay module not available", { error: String(err) })
    }
  }
  // Ledger — change-tracking surface (versions, update registry, deploys, integrity, drift).
  if (config.modules.ledger) {
    try {
      ledgerModule = await import("./modules/ledger")
      if (ledgerModule.start) ledgerModule.start()
    } catch (err) {
      log("warn", "Ledger module not available", { error: String(err) })
    }
  }
  // Projects — project routing-table surface over USER/PROJECTS.md.
  if (config.modules.projects) {
    try {
      projectsModule = await import("./modules/projects")
      if (projectsModule.start) await projectsModule.start()
    } catch (err) {
      log("warn", "Projects module not available", { error: String(err) })
    }
  }
  // Assets — unified read-only inventory over USER/GEAR.md + network topology.
  if (config.modules.gear) {
    try {
      assetsModule = await import("./modules/assets")
      if (assetsModule.start) await assetsModule.start()
    } catch (err) {
      log("warn", "Assets module not available", { error: String(err) })
    }
  }
  // Atlas — read-only surface over the asset-graph snapshot (LIFEOS/ATLAS).
  if (config.modules.atlas) {
    try {
      atlasModule = await import("./modules/atlas")
      if (atlasModule.start) atlasModule.start()
    } catch (err) {
      log("warn", "Atlas module not available", { error: String(err) })
    }
  }
  // Share — the file-sharing library, driven through the Share project CLI (no worker write path).
  if (config.modules.share) {
    try {
      shareModule = await import("./modules/share")
      if (shareModule.start) shareModule.start()
    } catch (err) {
      log("warn", "Share module not available", { error: String(err) })
    }
  }
  // Velocity — read-only surface over MEMORY/STATE/velocity.json (commits-to-main across repos).
  if (config.modules.velocity) {
    try {
      velocityModule = await import("./modules/velocity")
      if (velocityModule.start) velocityModule.start()
    } catch (err) {
      log("warn", "Velocity module not available", { error: String(err) })
    }
  }
  // ThreatModel — read-only surface over the private risk register
  // (skills/ThreatModel; data in LIFEOS/USER/SECURITY/THREATMODEL).
  if (config.modules.threatmodel) {
    try {
      threatModelModule = await import("./modules/threatmodel")
      if (threatModelModule.start) threatModelModule.start()
    } catch (err) {
      log("warn", "ThreatModel module not available", { error: String(err) })
    }
  }
  // Achilles — vulnerability management registry surface (read-only; CLI mutates).
  if (config.modules.achilles) {
    try {
      achillesModule = await import("./modules/achilles")
      if (achillesModule.start) achillesModule.start()
    } catch (err) {
      log("warn", "Achilles module not available", { error: String(err) })
    }
  }
  // Cassandra — the risk register surface (read-only; Cassandra.ts reads, nothing writes).
  if (config.modules.cassandra) {
    try {
      cassandraModule = await import("./modules/cassandra")
      if (cassandraModule.start) cassandraModule.start()
    } catch (err) {
      log("warn", "Cassandra module not available", { error: String(err) })
    }
  }
  // Campaigns — a standing operator per goal (read-only; Campaigns.ts and the record are the sources).
  // Campaigns is private: a public install has no module, so withBackendAvailability() has already switched it off.
  if (config.modules.campaigns && existsSync(join(PULSE_DIR, "modules", "campaigns.ts"))) {
    try {
      campaignsModule = await import("./modules/campaigns")
      if (campaignsModule.start) campaignsModule.start()
    } catch (err) {
      log("warn", "Campaigns module not available", { error: String(err) })
    }
  }
  // Socrates — standing-question ledger surface (read-only; CLI mutates).
  if (config.modules.socrates) {
    try {
      socratesModule = await import("./modules/socrates")
      if (socratesModule.start) socratesModule.start()
    } catch (err) {
      log("warn", "Socrates module not available", { error: String(err) })
    }
  }
  if (config.modules.workflows) {
    try {
      workflowsModule = await import("./modules/workflows")
      if (workflowsModule.start) workflowsModule.start()
    } catch (err) {
      log("warn", "Workflows module not available", { error: String(err) })
    }
  }
  if (config.modules.corpus) { try { corpusModule = await import("./modules/corpus"); if (corpusModule.start) corpusModule.start() } catch (err) { log("warn", "Corpus module not available", { error: String(err) }) } }
  if (config.modules.relay) { try { relayModule = await import("./modules/relay"); if (relayModule.start) relayModule.start() } catch (err) { log("warn", "Relay module not available", { error: String(err) }) } }
  if (config.modules.vigil) { try { vigilModule = await import("./modules/vigil"); if (vigilModule.start) vigilModule.start() } catch (err) { log("warn", "Vigil module not available", { error: String(err) }) } }
  // Gauntlet is private: a public install has no module, so withBackendAvailability() has already switched it off.
  if (config.modules.gauntlet && existsSync(join(PULSE_DIR, "modules", "gauntlet.ts"))) {
    try {
      gauntletModule = await import("./modules/gauntlet")
      gauntletModule.start()
    } catch (err) {
      // Private on public installs: switch the flag off so the nav drops the tab instead of opening a dead page.
      config.modules.gauntlet = false
      moduleStartupFailed.add("gauntlet")
      log("warn", "Gauntlet module not available", { error: String(err) })
    }
  }
  // Vera — person-profile ledger surface (read-only; CLI mutates).
  if (config.modules.vera) {
    try {
      veraModule = await import("./modules/vera")
      if (veraModule.start) veraModule.start()
    } catch (err) {
      log("warn", "Vera module not available", { error: String(err) })
    }
  }
  // Usage — Anthropic subscription + durable token/cost/model usage surface.
  if (config.modules.usage) {
    try {
      usageModule = await import("./modules/usage")
      if (usageModule.start) await usageModule.start()
    } catch (err) {
      log("warn", "Usage module not available", { error: String(err) })
    }
  }
  // Router — which models did the work, on one clock with the routing changes (Pulse ISA F55; read-only).
  if (config.modules.router) {
    try {
      routerModule = await import("./modules/router")
      if (routerModule.start) routerModule.start()
    } catch (err) {
      log("warn", "Router module not available", { error: String(err) })
    }
  }
    // Bunker — application-harness registry surface (reads ~/.claude/LIFEOS/PULSE/Bunker, a maintainer-private runtime location, via its CLI).
  if (config.modules.bunker) {
    try {
      bunkerModule = await import("./modules/bunker")
    } catch (err) {
      log("warn", "Bunker module not available", { error: String(err) })
    }
  }
  // Doctor — read-only System Health surface over the advisory capability
  // manifest + heartbeat written by LIFEOS/TOOLS/Doctor.ts (always loaded).
  try {
    doctorModule = await import("./modules/doctor")
    if (doctorModule.start) await doctorModule.start()
  } catch (err) {
    log("warn", "Doctor module not available", { error: String(err) })
  }
  // Algorithm — the thinking chain surface: doctrine (versioned edits), rules
  // files, AI-generated workflow summary for the /algorithm tab.
  if (config.modules.algorithm) {
    try {
      algorithmTabModule = await import("./modules/algorithm-tab")
      if (algorithmTabModule.start) algorithmTabModule.start()
    } catch (err) {
      log("warn", "AlgorithmTab module not available", { error: String(err) })
    }
  }
  // Evals — standing eval-suite status (pass^k, regressions) for the /algorithm tab.
  if (config.modules.evals) {
    try {
      evalsModule = await import("./modules/evals")
    } catch (err) {
      log("warn", "Evals module not available", { error: String(err) })
    }
  }
}

// ── Config Types ──

interface PulseConfig {
  port: number
  /**
   * Resolved on/off state for every switchable surface. See MODULE_DEFAULTS.
   * ported from public PR #1748, @elhoim
   */
  modules: Record<string, boolean>
  /** The map the config tiers produced before backend availability, kept so an off surface can say why (#3303). */
  configuredModules: Record<string, boolean>
  tls?: { enabled: boolean; cert: string; key: string } // unused — TLS removed
  voice?: { enabled: boolean; [key: string]: unknown }
  observability?: { enabled: boolean; dashboard_dir?: string; [key: string]: unknown }
  hooks?: { enabled: boolean; blocked_skills?: string[] }
  da?: { enabled: boolean; primary?: string; [key: string]: unknown }
  performance?: { enabled: boolean; [key: string]: unknown }
  syslog?: { enabled: boolean; port?: number; [key: string]: unknown }
  work?: { enabled: boolean; [key: string]: unknown }
  bunker?: { enabled: boolean; [key: string]: unknown }
  content?: { enabled: boolean; [key: string]: unknown }
  local_intelligence?: { enabled: boolean; [key: string]: unknown }
  telos?: { enabled: boolean; [key: string]: unknown }
  hypotheses?: { enabled: boolean; [key: string]: unknown }
  upgrades?: { enabled: boolean; [key: string]: unknown }
  worker?: { name: string; [key: string]: unknown }
  jobs: Array<{
    name: string
    schedule: string
    type: "script" | "claude"
    command?: string
    prompt?: string
    model?: string
    output: string | string[]
    enabled: boolean
    timeout_ms?: number
  }>
}

// ── Load Unified Config ──

async function loadPulseConfig(): Promise<PulseConfig> {
  const raw = await Bun.file(join(PULSE_DIR, "PULSE.toml")).text()
  // parseConfigToml expands ${VAR} in every string value (public PR #1544,
  // @m8ryx), so config sections can carry secrets by reference (e.g. [discord]
  // bot_token) instead of literal values checked into the file.
  const parsed = parseConfigToml(raw)

  const daemonConfig = await loadConfig(PULSE_DIR)

  // Converge DA identity on one source of truth (PR #1459, author anikin-xyz): PULSE.toml
  // ships a placeholder [da].primary, but the DA's real name lives in LIFEOS_CONFIG.toml
  // [da].name. Defer to it when present; fresh installs without the user config keep PULSE.toml.
  const da = (parsed.da as PulseConfig["da"]) ?? { enabled: false }
  try {
    const daName = loadLifeosConfig().da.name
    if (daName) da.primary = daName
  } catch { /* LIFEOS_CONFIG.toml absent/invalid — keep PULSE.toml value */ }

  // User-tier overrides (PULSE.user.toml, release-stripped): machine-specific
  // module choices layer over the shipped template, so the template stays
  // generic while a live instance keeps e.g. its syslog collector on. The
  // [syslog] section merges too — its `port` is what the collector binds
  // (exported to PULSE_SYSLOG_PORT before syslogModule.start() below).
  const userParsed = daemonConfig.userParsed
  const systemSyslog = (parsed.syslog as PulseConfig["syslog"]) ?? { enabled: false, port: 5514 }
  const userSyslog = userParsed?.syslog as PulseConfig["syslog"] | undefined

  const configuredModules = { workflows: true, ...resolveModules(parsed, userParsed) }
  return {
    port: (parsed.port as number) ?? parseInt(process.env.PULSE_PORT || "31337", 10),
    modules: withBackendAvailability(configuredModules, PULSE_DIR),
    configuredModules,
    tls: (parsed.tls as PulseConfig["tls"]) ?? undefined,
    voice: (parsed.voice as PulseConfig["voice"]) ?? { enabled: true },
    observability: (parsed.observability as PulseConfig["observability"]) ?? { enabled: true },
    performance: (parsed.performance as PulseConfig["performance"]) ?? { enabled: true },
    syslog: userSyslog ? { ...systemSyslog, ...userSyslog } : systemSyslog,
    work: (parsed.work as PulseConfig["work"]) ?? { enabled: true },
    bunker: (parsed.bunker as PulseConfig["bunker"]) ?? { enabled: true },
    content: (parsed.content as PulseConfig["content"]) ?? { enabled: true },
    telos: (parsed.telos as PulseConfig["telos"]) ?? { enabled: true },
    hooks: (parsed.hooks as PulseConfig["hooks"]) ?? { enabled: true },
    da,
    worker: parsed.worker as PulseConfig["worker"],
    jobs: daemonConfig.jobs,
  }
}

// ── Constants ──

const STATE_PATH = join(PULSE_DIR, "state", "state.json")
const PID_PATH = join(PULSE_DIR, "state", "pulse.pid")
const MAX_FAILURES = 3
// A latched job (>= MAX_FAILURES) gets one retry attempt after this cooldown
// instead of being dead until manual state surgery — three transient failures
// (e.g. during an outage window) previously disabled a job permanently.
const FAILURE_RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000
const MAX_SLEEP_MS = 60_000
const MIN_SLEEP_MS = 1_000

// (The unused supervise() restart loop was removed: it had no callers and would have
// restarted an instantly-exiting subsystem every 10s forever. public issue #2205, @bak3r)

// ── Compute next due time ──

function msUntilNextDue(jobs: PulseConfig["jobs"], state: DaemonState): number {
  const now = new Date()
  for (let offset = 1; offset <= 60; offset++) {
    const future = new Date(now.getTime() + offset * 60_000)
    for (const job of jobs) {
      if (!job.enabled) continue
      try {
        if (matchesCron(job.schedule, future)) return offset * 60_000
      } catch {
        // An unusable schedule is never due. Already reported by name at load
        // time; sleeping is not the place to report it again every tick.
        // public PR #1644, @elhoim
      }
    }
  }
  return MAX_SLEEP_MS
}

// ── Unified Health Response ──

// Content-liveness: the process being alive doesn't mean the product works.
// Check the exported dashboard assets so a running process with missing pages reports degraded health.
function dashboardDir(config: PulseConfig): string {
  const dir = config.observability?.dashboard_dir ?? "Observability/out"
  return dir.startsWith("/") ? dir : join(PULSE_DIR, dir)
}

function dashboardHealth(config: PulseConfig): DashboardHealth {
  // The static server lives in the Observability module, so the dashboard is servable only when it loaded.
  return dashboardHealthAt(dashboardDir(config), observabilityModule !== null, config.observability?.enabled === false)
}

function buildHealthResponse(state: DaemonState, config: PulseConfig, req: Request, peerAddress?: string | null): Response {
  const subsystems: Record<string, unknown> = {}

  // Cron jobs
  subsystems.cron = {
    status: "ok",
    disabled: state.disabledJobs ?? [],
    jobs: Object.entries(state.jobs).map(([name, s]) => ({
      name,
      lastRun: new Date(s.lastRun).toISOString(),
      agoMs: Date.now() - s.lastRun,
      result: s.lastResult,
      failures: s.consecutiveFailures,
    })),
  }

  // Hooks
  if (config.hooks?.enabled !== false) {
    subsystems.hooks = hooksHealth()
  }

  // Voice
  // Voice health names live call status and the voice identifiers, so it runs the voice module's own caller check here
  // as /voice/health does; a caller that fails it sees the subsystem withheld, never its fields.
  if (voiceModule && config.modules.voice) {
    subsystems.voice = moduleCallerRefusal(req, peerAddress) ? { status: "withheld", reason: "caller check" } : voiceModule.voiceHealth()
  }

  // Observability
  if (observabilityModule && config.observability?.enabled !== false) {
    subsystems.observability = observabilityModule.observabilityHealth()
  }

  // Performance
  if (performanceModule && config.modules.performance) {
    subsystems.performance = performanceModule.performanceHealth()
  }


  // Assistant
  if (assistantModule && config.modules.da) {
    subsystems.assistant = assistantModule.assistantHealth()
  }

  // Syslog
  if (syslogModule && config.modules.syslog) {
    subsystems.syslog = syslogModule.health()
  }

  // Dashboard assets (content-liveness, not just process-liveness)
  const dash = dashboardHealth(config)
  subsystems.dashboard = dash

  // Truthful top-level status: degraded when the dashboard build is missing
  // or any cron job has hit the failure ceiling. Reasons name the cause.
  const reasons: string[] = []
  if (dash.status === "missing") {
    reasons.push(`dashboard build missing: ${dash.indexPath} — run: cd ${PULSE_DIR}/Observability && bun install && bun run build`)
  } else if (dash.status === "unservable") {
    reasons.push(`dashboard unservable: ${dash.reason}`)
  }
  // Only enabled jobs count toward degraded — a disabled job's stale failure
  // counter would otherwise pin healthz at "degraded" forever.
  const enabledJobNames = new Set(config.jobs.filter((j) => j.enabled).map((j) => j.name))
  for (const [name, s] of Object.entries(state.jobs)) {
    if (!enabledJobNames.has(name)) continue
    if (s.consecutiveFailures >= MAX_FAILURES) reasons.push(`job ${name}: ${s.consecutiveFailures} consecutive failures`)
  }
  const status = reasons.length === 0 ? "ok" : "degraded"

  // HTTP 503 ONLY for genuinely unservable conditions (missing dashboard
  // build, serving module not loaded, assets missing; ISC-2.1). Job failures are routine/transient — they report as degraded in
  // the BODY but stay HTTP 200, so monitors keying on the status code don't
  // alarm-fatigue or restart-loop a healthy server over a flaky cron job.
  const httpStatus = dash.status === "ok" || dash.status === "off" ? 200 : 503

  return Response.json({
    status,
    reasons,
    service: "pulse",
    pid: process.pid,
    port: config.port,
    startedAt: new Date(state.startedAt).toISOString(),
    uptime: Math.round((Date.now() - state.startedAt) / 1000),
    memory: memorySnapshot(),
    subsystems,
  }, { status: httpStatus })
}

// ── Memory snapshot ──
// Report heap usage for the Pulse ISA row and Bunker probe. RSS on macOS counts pages JavaScriptCore
// has freed but kept mapped, so RSS can read several times the physical
// footprint; the heap figures below are the live truth. Cheap: no
// subprocess, no vmmap — the health endpoint is polled.
function memorySnapshot(): { rssMb: number; heapUsedMb: number; heapCapacityMb: number; externalMb: number; objects: number } {
  const mu = process.memoryUsage()
  let heapSize = mu.heapUsed, heapCapacity = mu.heapTotal, objects = 0
  try {
    const hs = heapStats()
    heapSize = hs.heapSize; heapCapacity = hs.heapCapacity; objects = hs.objectCount
  } catch { /* bun:jsc unavailable — process.memoryUsage figures stand */ }
  const mb = (n: number) => Math.round(n / 1048576)
  return { rssMb: mb(mu.rss), heapUsedMb: mb(heapSize), heapCapacityMb: mb(heapCapacity), externalMb: mb(mu.external ?? 0), objects }
}

// ── Main ──

async function main() {
  // A singleton prevents duplicate pollers, jobs, and voice servers from contending for shared state.
  try {
    // First boot has no pid file; on Windows the awaited read of a missing file
    // was seen to never settle and the process exited 0 silently.
    // public issue #2223, @aveneri
    const oldPid = existsSync(PID_PATH) ? parseInt((await Bun.file(PID_PATH).text()).trim(), 10) : NaN
    if (oldPid && oldPid !== process.pid) {
      process.kill(oldPid, 0) // throws if oldPid is dead → guard passes
      const cmd = new TextDecoder()
        .decode(Bun.spawnSync(["ps", "-p", String(oldPid), "-o", "command="]).stdout)
        .trim()
      if (cmd.includes("pulse.ts")) {
        log("error", "Another pulse.ts is already running — refusing to start a duplicate", {
          existingPid: oldPid,
          existingCommand: cmd,
        })
        process.exit(1)
      }
    }
  } catch { /* stale or missing pid file — normal boot */ }

  await Bun.write(PID_PATH, String(process.pid))

  const config = await loadPulseConfig()
  let state = await readState(STATE_PATH)
  state.startedAt = Date.now()
  // One memory line an hour in the daemon log: the growth curve the leak
  // investigation never had (ISC-23, Pulse ISA).
  setInterval(() => log("info", "memory", memorySnapshot() as unknown as Record<string, unknown>), 60 * 60 * 1000).unref()

  // Pulse drives the pager independently of launchd intervals so it can detect a scheduler freeze.
  // SchedulerWatch restarts pending jobs and texts once per freeze. CloudPager texts on cloud health transitions.
  // Each is a standalone CLI so it can be exercised independently.
  const reportPagerFailure = pagerFailureTracker()
  const runPager = () => {
    // SchedulerWatch watches launchd, so off macOS it is not spawned at all (public issue #2541, @jdrolls).
    const pagerTools = ([["SchedulerWatch.ts", ["heal"]], ["CloudPager.ts", ["once"]]] as const).filter(([tool]) => tool !== "SchedulerWatch.ts" || process.platform === "darwin");
    for (const [tool, args] of pagerTools) {
      try {
        const p = Bun.spawn(["bun", join(LIFEOS_DIR, "TOOLS", tool), ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, LIFEOS_NOTIFICATION_CHANNEL: "headless" } })
        Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]).then(([code, stdout, stderr]) => {
          const out = stdout.trim()
          if (reportPagerFailure(tool, code, out, stderr.trim()) || (code === 0 && /"(kicked|wentRed)":\[[^\]]/.test(out))) {
            log(code === 0 ? "warn" : "error", `pager ${tool}`, { subsystem: "pager", code, out: out.slice(0, 600) })
          }
        }).catch(() => {})
      } catch (err) {
        if (reportPagerFailure(tool, null, "", String(err))) {
          log("error", `pager ${tool} failed to spawn`, { subsystem: "pager", error: String(err) })
        }
      }
    }
  }
  setTimeout(runPager, 60 * 1000).unref()
  setInterval(runPager, 5 * 60 * 1000).unref()

  // Drop state for jobs the config no longer declares. A renamed or deleted
  // job otherwise leaves its JobState behind forever — it accumulates in
  // state.json and keeps surfacing in anything that walks state.jobs.
  // Keyed on config.jobs, NOT the enabled subset: a job switched off in TOML
  // is still declared, and must keep its run history for when it comes back.
  // public issue #1768, @xmasyx
  const declaredJobNames = new Set(config.jobs.map((j) => j.name))
  for (const name of Object.keys(state.jobs)) {
    if (!declaredJobNames.has(name)) {
      log("info", `Pruning state for job no longer in config: ${name}`, {
        job: name,
        subsystem: "cron",
      })
      delete state.jobs[name]
    }
  }

  const enabledJobs = config.jobs.filter((j) => j.enabled)
  const disabledJobs = new Map<string, CronDisablementReason>()
  for (const job of config.jobs) {
    if (job.scheduleError) disabledJobs.set(job.name, "invalid-schedule")
  }
  const publishDisabledJobs = () => {
    state.disabledJobs = Array.from(disabledJobs, ([name, reason]) => ({ name, reason }))
  }
  publishDisabledJobs()
  // Publish the enabled set so state-only readers (menubar) ignore disabled jobs'
  // leftover failure counters; persist now, since the first heartbeat is 30s out
  // (public issue #2204, @bak3r).
  state.enabledJobs = enabledJobs.map((j) => j.name)
  await writeState(STATE_PATH, state).catch((err) =>
    log("error", "Failed to persist enabled job list at boot", { error: String(err) })
  )
  log("info", "LifeOS Pulse starting (unified daemon)", {
    pid: process.pid,
    port: config.port,
    jobs: enabledJobs.length,
    // Report the RESOLVED state, so the boot line matches what actually
    // loaded. hooks/observability are infrastructure and have no module key.
    modules: {
      voice: config.modules.voice,
      hooks: config.hooks?.enabled !== false,
      observability: config.observability?.enabled !== false,
      syslog: config.modules.syslog,
      da: config.modules.da,
    },
  })

  // Graceful shutdown
  let shuttingDown = false
  // Lets shutdown() cut the main loop's sleep short (up to a minute) so cleanup starts at once.
  let wakeFromSleep: (() => void) | null = null
  const isShuttingDown = () => shuttingDown
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    log("info", "Shutting down gracefully")
    wakeFromSleep?.()
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)

  // ── Block watch (ISA ISC-717): before modules load, so every module's timers are timed and every stall is logged ──
  blockWatch = installBlockWatch((level, msg, data) => log(level, msg, data))
  profileBoot((level, msg, data) => log(level, msg, data), join(import.meta.dir, "logs", "pulse-profile.json"))

  // ── Load Modules ──
  await loadModules(config)

  // ── Startup self-check: content-liveness ──
  // A missing dashboard export means every page 404s while the process looks
  // healthy. Scream at boot so the failure is visible in logs immediately.
  const dashAtBoot = dashboardHealth(config)
  if (dashAtBoot.status === "missing") {
    log("error", "DASHBOARD BUILD MISSING — all dashboard pages will 503 until rebuilt", {
      expected: dashAtBoot.indexPath,
      fix: `cd ${PULSE_DIR}/Observability && bun install && bun run build`,
    })
  }

  // ── Initialize Modules ──
  if (config.hooks?.enabled !== false) {
    startHooks(config.hooks ?? { enabled: true })
  }

  // These start-time gates read the same resolved config.modules keys as the
  // load-time gates above. Reading the legacy [section].enabled flag here
  // instead would let the two disagree — a module enabled via the [modules]
  // table but disabled by a stale legacy flag would load and then never start.
  // public PR #1748, @elhoim
  if (voiceModule && config.modules.voice) {
    voiceModule.startVoice(config.voice)
    log("info", "Voice module loaded")
  }

  if (observabilityModule && config.observability?.enabled !== false) {
    observabilityModule.startObservability(config.observability)
    log("info", "Observability module loaded")
  }

  if (performanceModule && config.modules.performance) {
    performanceModule.startPerformance(config.performance)
    log("info", "Performance module loaded")
  }

  if (wikiModule) {
    // Builds its index after the port opens, yielding between batches (ISA ISC-716); never awaited here.
    void wikiModule.startWiki()
    log("info", "Wiki module loaded")
  }

  if (assistantModule && config.modules.da) {
    // Pass ALL jobs (not just enabled) so the dashboard can render every
    // job from disk — visible, editable, removable. The cron loop still
    // filters by enabled at execution time; visibility is a separate axis.
    assistantModule.startAssistant(config.da, config.jobs)
    log("info", "Assistant module loaded")
  }

  if (syslogModule && config.modules.syslog) {
    try {
      if (config.syslog?.port) process.env.PULSE_SYSLOG_PORT = String(config.syslog.port)
      await syslogModule.start()
      log("info", "Syslog module loaded")
    } catch (err) {
      log("error", "Syslog module failed to start", { error: String(err) })
      syslogModule = null
    }
  }

  if (workModule && config.modules.work) {
    try {
      await workModule.start()
      log("info", "Work module loaded")
    } catch (err) {
      log("error", "Work module failed to start", { error: String(err) })
      workModule = null
    }
  }

  if (bunkerModule && config.modules.bunker) {
    try {
      await bunkerModule.start()
      log("info", "Bunker module loaded")
    } catch (err) {
      log("error", "Bunker module failed to start", { error: String(err) })
      bunkerModule = null
    }
  }

  if (contentModule && config.modules.content) {
    try {
      await contentModule.start()
      log("info", "Content module loaded")
    } catch (err) {
      log("error", "Content module failed to start", { error: String(err) })
      contentModule = null
    }
  }

  // config.local_intelligence was never populated by loadPulseConfig, so this
  // second gate read undefined and always passed. Same resolved key as the
  // load-time gate. public PR #1748, @elhoim
  if (localIntelligenceModule && config.modules.local) {
    try {
      await localIntelligenceModule.start()
      log("info", "LocalIntelligence module loaded")
    } catch (err) {
      log("error", "LocalIntelligence module failed to start", { error: String(err) })
      localIntelligenceModule = null
    }
  }

  // ── HTTP/HTTPS Server (single port, all routes) ──

  // Bind loopback by default — safe for public release on shared networks.
  // Opt in to all-interface binding (for LAN access from phone, Mac mini
  // fleet, etc.) via LIFEOS_PULSE_BIND_ALL=1 in the env or .env file.
  const bindAll = (process.env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1"
  // Who may call through `tailscale serve --http` (lib/tailnet-identity.ts); re-read at most every 30 s.
  const tailnetAccess = () => loadTailnetAccess(config.port)
  const startupAccess = tailnetAccess()
  log("info", "Tailnet access list", startupAccess.problem
    ? { accepted: false, problem: startupAccess.problem }
    : { accepted: true, devices: startupAccess.deviceIps.size, names: startupAccess.hosts.size })
  // Observer mode's shared switch (LIFEOS/TOOLS/Obfuscate.ts: OBS running or `ob`), read at most every 250 ms by requests.
  const observerSwitch = cachedSwitch(() => obfuscation().on)
  // The voice-line tunnel, which no screen draws, is left alone.
  const observerDeps: ObserverDeps = {
    switchOn: observerSwitch,
    policyFor,
    exempt: (r) => TUNNEL_SENTINEL_HOSTS.has((r.headers.get("host") ?? "").trim().toLowerCase()),
  }
  const server = Bun.serve<Record<string, unknown>>({
    hostname: bindAll ? "0.0.0.0" : "127.0.0.1",
    port: config.port,
    // Voice routes can legitimately hold a connection while audio streams;
    // Bun's 10s default would sever them mid-turn.
    idleTimeout: 120,
    // Share uploads stream whole files (multi-GB screen recordings) through
    // /api/share/upload to the project CLI; Bun's 128 MB default refused them.
    // The cap is server-wide, so a non-loopback peer (possible only under
    // LIFEOS_PULSE_BIND_ALL) is held to the 128 MB default in the fetch handler.
    maxRequestBodySize: 16 * 1024 * 1024 * 1024,
    // Observer mode (Pulse ISA F73): every answer leaves through lib/observer-project.ts (observerDeps above), projected
    // while it is on. The handler below is the whole router, run on this same request.
    async fetch(req): Promise<Response> {
      return observed(async (): Promise<Response> => {
      const url = new URL(req.url)
      const pathname = url.pathname
      blockWatch?.noteRequest(pathname)

      // Tunnel-origin guard (Astra F3, 2026-08-25): the voice-line Cloudflare
      // Tunnel sends a sentinel Host header (see TUNNEL_SENTINEL_HOSTS), so Pulse can
      // tell tunnel traffic apart from a real loopback client even though the
      // tunnel terminates at localhost. Tunnel traffic reaches ONLY the two
      // voice paths here — a second wall behind the edge ingress regex, so the
      // whole unauthed dashboard/API is not one misconfigured rule away from the
      // internet. Path-normalized before the check (defeats /api/siri/..%2f..).
      const hostHeader = (req.headers.get("host") ?? "").trim().toLowerCase()
      const peerAddress = server.requestIP(req)?.address
      // LAN caller gate (LIFEOS_PULSE_BIND_ALL only), in lib/host-guard.ts lanCallerRefusal: a
      // non-loopback peer reaches no route, pages and every data API included, unless its socket
      // address is one of the principal's tailnet devices (the F28 access list) with one of our
      // Host names; the bearer-authenticated Siri turn is the one exception. It runs ahead of the
      // tunnel branch so a LAN peer cannot borrow a sentinel Host to skip it. Loopback peers pass
      // to the gates below. Tests in tests/lan-guard.test.ts.
      if (bindAll) {
        const lanRefusal = lanCallerRefusal(req.headers, peerAddress, pathname, config.port, tailnetAccess())
        if (lanRefusal) return new Response(lanRefusal, { status: 403 })
      }
      if (TUNNEL_SENTINEL_HOSTS.has(hostHeader)) {
        const norm = decodeURIComponent(pathname).replace(/\/+/g, "/")
        if (!/^\/api\/(siri|voicellm)\//.test(norm)) {
          return new Response("not found", { status: 404 })
        }
      } else {
        // Caller gate for a loopback socket (every bind mode), in lib/host-guard.ts loopbackPeerRefusal:
        //  1. Tailnet gate (Pulse ISA F28): a request proxied by `tailscale serve --http` (it
        //     carries X-Forwarded-For) reaches no route unless it dialled this machine's tailnet
        //     name with the principal's login from one of the principal's devices. It runs first
        //     so a forged loopback Host cannot carry a tailnet caller past the Host check.
        //  2. Anti-DNS-rebinding: reject any Host that isn't loopback or this machine's own name.
        //     A rebinding page sends its own hostname; real local clients send 127.0.0.1/localhost
        //     or omit Host.
        // Under LIFEOS_PULSE_BIND_ALL both checks still hold for a loopback peer, so a page that
        // rebinds its hostname to 127.0.0.1 is refused in LAN mode as in loopback-only mode; only a
        // non-loopback peer skips them (LAN clients send a non-loopback Host by design) and it is held
        // by lanCallerRefusal above instead. Tests in lib/host-guard.test.ts, tests/write-guard.test.ts
        // and tests/lan-guard.test.ts.
        const refusal = loopbackPeerRefusal(req.headers, peerAddress, bindAll, config.port, tailnetAccess())
        if (refusal) return new Response(refusal, { status: 403 })
        // Observer write gate (Pulse ISA F73, ISC-1437), once the caller is known to be ours: while observer mode is on, a
        // browser write, or any write to observer.localhost, answers 423 before any handler, except the allowlist in
        // lib/observer-project.ts. Tunnel traffic (the branch above) is never drawn on a screen and is not gated.
        const observerRefusal = observerWriteRefusal(req, pathname, observerActive(req, observerSwitch))
        if (observerRefusal) return observerRefusal
      }

      // Cross-site write guard (CSRF): the Host check above cannot stop a plain
      // cross-origin POST (text/plain body → no preflight → Host is ours). One
      // gate ahead of ALL routing covers every state-changing route — house
      // actions, TELOS file PUT, security rules, doctrine/file writes, remounts.
      // Local CLIs send no Origin/Sec-Fetch-Site and pass untouched. Logic +
      // tests in lib/host-guard.ts.
      if (isForbiddenCrossSiteWrite(req, config.port, tailnetAccess().hosts)) {
        return new Response("forbidden: cross-site state-changing request", { status: 403 })
      }

      // LAN body bound: the 16 GB cap above is for loopback peers (share uploads);
      // a LAN peer under LIFEOS_PULSE_BIND_ALL keeps Bun's 128 MB default.
      if (isOversizeLanBody(req, server.requestIP(req)?.address)) {
        return new Response("payload too large: LAN requests are limited to 128 MB with a Content-Length", { status: 413 })
      }

      // Health (unified) — moved to /api/pulse/health to avoid conflict with Life Dashboard /health page
      if (req.method === "GET" && (pathname === "/api/pulse/health" || pathname === "/healthz")) {
        return buildHealthResponse(state, config, req, peerAddress)
      }

      // On-demand profile (ISA ISC-717): which of our functions kept the main thread busy over N seconds. Loopback
      // only, never through the tailnet proxy, because it names our files.
      if (req.method === "GET" && pathname === "/api/debug/profile") {
        if (!isLoopbackPeer(peerAddress) || req.headers.get("x-forwarded-for")) return new Response("loopback only", { status: 403 })
        return Response.json(await profileFor(Number(url.searchParams.get("seconds") ?? 20)))
      }

      // Which surfaces are switched on. The dashboard reads this to avoid
      // rendering a tab whose backend was never loaded — without it, disabling a
      // module leaves a nav entry that opens an empty page.
      // ported from public PR #1748, @elhoim
      // `reasons` says why each off surface is off (config, backend-missing, startup-error) beside the unchanged
      // boolean map, which Desktop parses strictly (public issue #3303, @gjaworski86).
      if (req.method === "GET" && pathname === "/api/config/modules") {
        return Response.json({ modules: config.modules, reasons: moduleOffReasons(config.configuredModules, config.modules, moduleStartupFailed) })
      }

      // The principal's current zone (a fresh location fix, else config). Every dashboard clock reads it
      // through Observability/src/lib/principal-tz-sync.tsx, so the clocks follow the principal on a trip (Pulse ISA F7).
      if (req.method === "GET" && pathname === "/api/config/timezone") {
        return Response.json({ timezone: principalTimezone() }, { headers: { "Cache-Control": "no-store" } })
      }

      // Voice routes: /notify, /notify/personality, /voice/health, /voice/mute, /voice/stop
      // (/voice/health is implemented and advertised by the module but was never
      // forwarded, so it 404'd — public PR #1621, @elhoim; /voice/stop is voice mode's barge-in)
      if (voiceModule && (pathname === "/notify" || pathname === "/notify/personality" || pathname === "/voice/health" || pathname === "/voice/mute" || pathname === "/voice/stop")) {
        const resp = await voiceModule.handleVoiceRequest(req, server.requestIP(req)?.address)
        if (resp) return resp
      }
      // Voice module off: /notify still raises the silent banner (public issue #2519, @drpaulobernardy).
      if (!voiceModule && (pathname === "/notify" || pathname === "/notify/personality")) {
        const resp = await bannerOnlyNotify(req, pathname)
        if (resp) return resp
      }

      // Hook routes: /hooks/*
      if (pathname.startsWith("/hooks/")) {
        const resp = await handleHooksRequestAsync(req, pathname)
        if (resp) return resp
      }

      // Siri voice-turn route: POST /api/siri/turn (bearer-authed, tunnel-exposed)
      if (siriModule && pathname.startsWith("/api/siri")) {
        const resp = await siriModule.handleSiriRequest(req, pathname)
        if (resp) return resp
      }

      // GPT-Live outbound phone bridge: media WebSocket plus loopback-only call control.
      // Talk: page, token, context, hand-off inbox and progress streams.
      if (talkModule && (pathname === "/talk" || pathname.startsWith("/talk/"))) {
        // Under observer, Talk answers a page with no USER content (Pulse ISA F73, ISC-1468).
        const hidden = observerHiddenPage(req, observerActive(req, observerSwitch))
        if (hidden) return hidden
        const resp = await talkModule.handleTalkRequest(req, pathname, peerAddress)
        if (resp) return resp
      }

      // Personal pages: /p and /p/<slug> (standalone HTML from the USER tree, or built on each view) and the nav's list of them.
      if (personalPagesModule && (pathname === "/p" || pathname.startsWith("/p/") || pathname === "/api/personal-pages")) {
        // Under observer, a personal page answers a page with no USER content (ISC-1468); the list route is the table's.
        const hidden = pathname === "/api/personal-pages" ? null : observerHiddenPage(req, observerActive(req, observerSwitch))
        if (hidden) return hidden
        const resp = await personalPagesModule.handleRequest(req, pathname, dashboardDir(config))
        if (resp) return resp
      }

      if (gptliveModule && pathname.startsWith("/api/voicellm/live")) {
        const resp = await gptliveModule.handleGptLiveRequest(req, pathname, (r: Request, data: Record<string, unknown>) => server.upgrade(r, { data }), server.requestIP(req)?.address)
        if (resp === undefined) return undefined as unknown as Response // upgraded to WebSocket
        if (resp) return resp
      }

      // Wiki routes: /api/wiki/*
      if (wikiModule && pathname.startsWith("/api/wiki")) {
        const resp = await wikiModule.handleWikiRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Assistant routes: /assistant/*
      if (assistantModule && pathname.startsWith("/assistant/")) {
        const resp = await assistantModule.handleAssistantRequest(req, pathname)
        if (resp) return resp
      }

      // Performance routes: /api/performance/*
      if (performanceModule && pathname.startsWith("/api/performance/")) {
        const resp = await performanceModule.handlePerformanceRequest(req)
        if (resp) return resp
      }

      // Syslog routes: /api/syslog/*
      if (syslogModule && pathname.startsWith("/api/syslog")) {
        const subPath = pathname.replace(/^\/api\/syslog/, "")
        const body: Record<string, unknown> = Object.fromEntries(url.searchParams)
        return syslogModule.handleRequest(subPath, body)
      }

      // Workflows: /api/workflows — ahead of /api/work, whose prefix would swallow it.
      if (workflowsModule && pathname.startsWith("/api/workflows")) {
        const resp = await workflowsModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Ask: POST /api/ask streams an answer about a page, section or item (Pulse ISA F62)
      if (askModule && pathname.startsWith("/api/ask")) {
        const resp = await askModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Work routes: /api/work/*  (data API consumed by the dashboard /work tab)
      if (workModule && pathname.startsWith("/api/work")) {
        const resp = await workModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Evals route: /api/evals  (standing eval-suite status for the /algorithm tab)
      if (evalsModule && pathname.startsWith("/api/evals")) {
        const resp = await evalsModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Content routes: /api/content/*  (Conveyor board API consumed by the dashboard /content tab)
      if (contentModule && pathname.startsWith("/api/content")) {
        const resp = await contentModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Bunker routes: /api/bunker/*  (data API consumed by the dashboard /bunker tab)
      if (bunkerModule && pathname.startsWith("/api/bunker")) {
        const resp = await bunkerModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // LocalIntelligence routes: /api/local-intelligence[/refresh|/status]
      if (localIntelligenceModule && pathname.startsWith("/api/local-intelligence")) {
        const resp = await localIntelligenceModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Telos + multi-file freshness: /api/telos/freshness[*], /api/freshness[*]
      if (telosModule && (pathname.startsWith("/api/telos") || pathname.startsWith("/api/freshness"))) {
        const resp = await telosModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Tab freshness: /api/tab-freshness?tab=<id>
      if (tabFreshnessModule && pathname === "/api/tab-freshness") {
        const resp = await tabFreshnessModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Nav use: /api/nav/top, /api/nav/visit, /api/nav/pin (ISA F50)
      if (navUseModule && pathname.startsWith("/api/nav/")) {
        const resp = await navUseModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Hypotheses API: /api/hypotheses[/...]. The /hypotheses page itself is
      // a Next.js tab inside Observability — only the JSON API is served here.
      if (hypothesesModule && pathname.startsWith("/api/hypotheses")) {
        const resp = await hypothesesModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Upgrades API: /api/upgrades[/...] — the unified system-improvement
      // queue (Upgrades store + pending hypotheses mapped as source=autonomous).
      if (upgradesModule && pathname.startsWith("/api/upgrades")) {
        const resp = await upgradesModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Memory API: /api/memory[/state|/health|/runs]
      if (memoryModule && pathname.startsWith("/api/memory")) {
        const resp = await memoryModule.handleRequest(req, pathname, undefined, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Replay API: /api/replay, /api/replay/moment
      if (replayModule && pathname.startsWith("/api/replay")) {
        const resp = await replayModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Conduit API: /api/conduit[/today|/recent|/sources|/insight|/insight/build|/status]
      if (conduitModule && pathname.startsWith("/api/conduit")) {
        const resp = await conduitModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Menu bar API: /api/menubar (cross-subsystem aggregate for the native menu bar app)
      if (menubarModule && pathname.startsWith("/api/menubar")) {
        const resp = await menubarModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Books API: /api/books
      if (booksModule && pathname.startsWith("/api/books")) {
        const resp = await booksModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // User index subroutes: /api/user-index/category/<c>, /file/<path>, /stats ... The bare
      // /api/user-index route (with its ?filter=) stays in observability. (public issue #2154, @tzioup)
      if (userIndexModule && pathname.startsWith("/api/user-index/")) {
        return await userIndexModule.handleRequest(pathname.slice("/api/user-index".length), {})
      }

      // Prioritize API: /api/prioritize
      if (prioritizeModule && pathname.startsWith("/api/prioritize")) {
        const resp = await prioritizeModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }
      // Ideal State API: /api/ideal-state/recommendations, /api/ideal-state/gap
      if (idealStateModule && pathname.startsWith("/api/ideal-state")) {
        const resp = await idealStateModule.handleRequest(req, pathname)
        if (resp) return resp
      }
      // Review API: /api/review, /api/review/decide, /api/review/label
      if (reviewModule && pathname.startsWith("/api/review")) {
        const resp = await reviewModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }
      // Today API: /api/today, /api/today/checkin, /api/today/todo. The module re-checks its caller itself (todayCallerRefusal),
      // so it is handed the socket peer and the port, and refuses a call that arrives without them.
      if (todayModule && (pathname.startsWith("/api/today") || pathname === "/api/live")) {
        const resp = await todayModule.handleRequest(req, pathname, { peerAddress: server.requestIP(req)?.address, port: config.port })
        if (resp) return resp
      }
      // Synapse API: /api/synapse
      if (synapseModule && pathname.startsWith("/api/synapse")) {
        const resp = await synapseModule.handleRequest(req, pathname)
        if (resp) return resp
      }
      // Home security API: /api/homesecurity
      if (homesecurityModule && pathname.startsWith("/api/homesecurity")) {
        const resp = await homesecurityModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }
      // Fleet API: /api/fleet
      if (fleetModule && pathname.startsWith("/api/fleet")) {
        const resp = await fleetModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }
      // Assay API: /api/assay (read-only)
      if (assayModule && pathname.startsWith("/api/assay")) {
        const resp = await assayModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }
      // HillClimb API: /api/hillclimb (read-only)
      if (hillclimbModule && pathname.startsWith("/api/hillclimb")) {
        const resp = await hillclimbModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Ledger API: /api/ledger
      if (ledgerModule && pathname.startsWith("/api/ledger")) {
        const resp = await ledgerModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Projects API: /api/projects (before the observability /api/* catch-all)
      if (projectsModule && pathname.startsWith("/api/projects")) {
        const resp = await projectsModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Assets API: /api/assets
      if (assetsModule && pathname.startsWith("/api/assets")) {
        const resp = await assetsModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Atlas API: /api/atlas (asset-graph snapshot)
      if (atlasModule && pathname.startsWith("/api/atlas")) {
        const resp = await atlasModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Share API: /api/share (file-sharing library; mutations run the project CLI)
      if (shareModule && pathname.startsWith("/api/share")) {
        const resp = await shareModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Velocity API: /api/velocity (shipping velocity state, read-only)
      if (velocityModule && pathname.startsWith("/api/velocity")) {
        const resp = await velocityModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Achilles API: /api/achilles (vulnerability registry, read-only)
      if (achillesModule && pathname.startsWith("/api/achilles")) {
        const resp = await achillesModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Campaigns API: /api/campaigns (pace, curve and pitches per campaign, read-only)
      if (campaignsModule && pathname.startsWith("/api/campaigns")) {
        const resp = await campaignsModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Cassandra API: /api/cassandra (risk register, read-only)
      if (cassandraModule && pathname.startsWith("/api/cassandra")) {
        const resp = await cassandraModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Socrates API: /api/socrates (standing-question ledger, read-only)
      if (socratesModule && pathname.startsWith("/api/socrates")) {
        const resp = await socratesModule.handleRequest(req, pathname)
        if (resp) return resp
      }
      if (corpusModule && pathname.startsWith("/api/corpus")) { const resp = await corpusModule.handleRequest(req, pathname); if (resp) return resp }
      if (relayModule && pathname.startsWith("/api/relay")) { const resp = await relayModule.handleRequest(req, pathname); if (resp) return resp }
      if (vigilModule && pathname.startsWith("/api/vigil")) { const resp = await vigilModule.handleRequest(req, pathname); if (resp) return resp }

      if (gauntletModule && (pathname === "/api/gauntlet" || pathname.startsWith("/api/gauntlet/"))) {
        const resp = await gauntletModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Vera API: /api/vera (person-profile ledger, read-only)
      if (veraModule && pathname.startsWith("/api/vera")) {
        const resp = await veraModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // ThreatModel API: /api/threatmodel (risk-register posture, redacted)
      if (threatModelModule && pathname.startsWith("/api/threatmodel")) {
        const resp = await threatModelModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Usage API: /api/usage/*
      if (usageModule && pathname.startsWith("/api/usage")) {
        const resp = await usageModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Router API: /api/router (route days, markers, churn, Errata counts, weekly Claude share; Pulse ISA F55)
      if (routerModule && pathname.startsWith("/api/router")) {
        const resp = await routerModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Doctor API: /api/doctor (System Health — capabilities, heartbeat, hook reconcile)
      if (doctorModule && pathname.startsWith("/api/doctor")) {
        const resp = await doctorModule.handleRequest(req, pathname)
        if (resp) return resp
      }

      // Algorithm tab API: /api/algorithm-tab/* (thinking chain: doctrine, rules, summary). The peer address lets the
      // module refuse a hook-source write from a LAN peer under LIFEOS_PULSE_BIND_ALL (Pulse ISA ISC-535).
      if (algorithmTabModule && pathname.startsWith("/api/algorithm-tab")) {
        const resp = await algorithmTabModule.handleRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // A read of a module that is switched off, or absent from this install, is a source that was never set up:
      // 200 with configured:false and the reason, so a page that also reads another module's data settles into its
      // setup state instead of an error (Pulse ISA ISC-937). Writes and unknown paths still fall through to 404.
      // `module_off` tells it apart from a source never set up: a module the reader switched off is never sampled (F67).
      // The routes whose path does not name their module (the life surfaces, local intelligence) are found through
      // ROUTE_MODULES in lib/modules.ts.
      const offModule = moduleReadSwitchedOff(req.method, pathname, config.modules)
      if (offModule) return Response.json({ configured: false, module_off: true, reason: `The ${offModule} module is switched off on this install.` })

      // A write to a switched-off surface that ROUTE_MODULES maps is refused at the route: the HEALTH / FINANCES /
      // BUSINESS / GROWTH surfaces have no module of their own (observability.ts serves them directly), so there is no
      // module load to skip. Ported from public PR #1748, @elhoim.
      const mappedOff = mappedModule(pathname)
      if (mappedOff && config.modules[mappedOff] !== true) {
        return Response.json({ error: "module disabled", module: mappedOff }, { status: 404 })
      }

      // Observability routes: /api/*, /dashboard/*
      if (observabilityModule && (pathname.startsWith("/api/") || pathname.startsWith("/dashboard") || pathname.startsWith("/_next/") || pathname === "/favicon.ico")) {
        const resp = await observabilityModule.handleObservabilityRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Fallback: serve dashboard pages at root level (Next.js expects /, /agents, /security, etc.)
      if (observabilityModule && req.method === "GET") {
        const resp = await observabilityModule.handleObservabilityRequest(req, pathname, server.requestIP(req)?.address)
        if (resp) return resp
      }

      // Missing-build guard: a page-like GET that fell through while the
      // dashboard export is absent gets an explanatory 503, never a bare 404
      // with green health lights (2026-06-10 incident).
      if (req.method === "GET" && !pathname.includes(".") && !pathname.startsWith("/api/") && dashboardHealth(config).status === "missing") {
        const cmd = `cd ${PULSE_DIR}/Observability && bun install && bun run build`
        return new Response(
          `<!doctype html><html><head><title>Pulse — dashboard build missing</title></head>` +
          `<body style="font-family:monospace;background:#0a0a0a;color:#e5e5e5;padding:3rem;max-width:48rem">` +
          `<h1 style="color:#f87171">Pulse is running, but the dashboard build is missing</h1>` +
          `<p>The server and APIs are up. The Next.js static export at <code>Observability/out/</code> ` +
          `does not exist (usually a fresh clone or cleaned build artifacts).</p>` +
          `<p>Rebuild it:</p><pre style="background:#171717;padding:1rem">${cmd}</pre>` +
          `<p>Then reload — no Pulse restart needed.</p>` +
          `<p><a style="color:#60a5fa" href="/healthz">/healthz</a> shows full subsystem status.</p>` +
          `</body></html>`,
          { status: 503, headers: { "Content-Type": "text/html" } },
        )
      }

      // A personal page that asked for a nav place answers at its own address, /<slug> (Pulse ISA ISC-1342).
      if (personalPagesModule && req.method === "GET") {
        const resp = personalPagesModule.pageShell(req, pathname, dashboardDir(config))
        if (resp) return observerHiddenPage(req, observerActive(req, observerSwitch)) ?? resp
      }

      // A page address no dashboard file serves (a page withheld from this install, or a mistyped one) gets the
      // dashboard's own not-found page, so the chrome loads and ModuleGate draws its designed page (Pulse ISA F67).
      return pageNotFound(req.method, pathname, dashboardDir(config)) ?? new Response("Not found", { status: 404 })
      }, observerDeps)(req) as Promise<Response>
    },
    // Twilio Media Streams for the GPT-Live bridge; the only WebSocket Pulse serves.
    websocket: {
      open(ws) { gptliveModule?.websocketHandlers.open(ws) },
      message(ws, message) { gptliveModule?.websocketHandlers.message(ws, message) },
      close(ws) { gptliveModule?.websocketHandlers.close(ws) },
      idleTimeout: 600,
      maxPayloadLength: 1024 * 1024,
    },
  })

  log("info", "HTTP server listening", { port: server.port })

  // Menu bar app is launched by its own launchd agent (com.lifeos.pulse-menubar)
  // Do NOT spawn it here — that causes duplicate menu bar icons

  // ── Cron Heartbeat Loop ──

  // Preflight: a script job whose referenced script file doesn't exist on this
  // install (e.g. a private module stripped from the public release payload)
  // is disabled up front with one warning — it must not run, fail repeatedly,
  // and leave /healthz permanently degraded on an otherwise healthy install
  // (public issue #1392).
  let missingScripts = false
  for (const job of config.jobs) {
    if (!job.enabled || job.type === "claude" || !job.command) continue
    const scriptRefs = job.command.match(/[^\s'"]+\.(?:ts|js|sh)\b/g) ?? []
    // Resolve like the executor does: spawnScript runs via bash -c, so "~/"
    // expands to HOME at runtime — the existence check must match or every
    // "~/" job gets falsely disabled as "not present on this install".
    const resolveRef = (p: string): string => {
      if (p.startsWith("~/")) return join(homedir(), p.slice(2))
      return p.startsWith("/") ? p : join(PULSE_DIR, p)
    }
    const missing = scriptRefs.filter((p) => !existsSync(resolveRef(p)))
    if (missing.length > 0) {
      disabledJobs.set(job.name, "missing-script")
      missingScripts = true
      log("warn", `Disabling cron job ${job.name}: script not present on this install`, {
        missing,
        subsystem: "cron",
      })
    }
  }
  if (missingScripts) {
    publishDisabledJobs()
    await writeState(STATE_PATH, state).catch((err) =>
      log("error", "Failed to persist cron disablements", { error: String(err) })
    )
  }

  // public issue #2064, @0bsolescence: Heartbeat, independent of the run loop. state.json
  // used to be written only after a job ran, so any quiet stretch over two minutes read as
  // "tick stale" on every menu bar (2026-09-04). A write inside the loop was not enough: the
  // loop blocks on a running job, and memory-consolidation is allowed 600s (codex review,
  // same day). This timer keeps writing while a job runs, so the file's age means what
  // readers assume: how long since the daemon last proved itself alive. writeState gives each
  // write its own tmp file and chains writes to the same path, so this timer firing mid-persist
  // cannot race the loop's own write (lib.ts writeState).
  const heartbeat = setInterval(() => {
    state.lastTick = Date.now()
    writeState(STATE_PATH, state).catch((err) =>
      log("error", "Failed to persist heartbeat", { error: String(err) })
    )
  }, 30_000)

  while (!shuttingDown) {
    const tickStart = Date.now()
    const now = new Date()

    for (const job of config.jobs) {
      if (!job.enabled) continue
      // A load-time schedule error is already handled by the enabled flag.
      const reason = disabledJobs.get(job.name)
      if (reason === "missing-script" || reason === "runtime-schedule-error") continue
      if (shuttingDown) break

      const jobState = state.jobs[job.name]

      let due: boolean
      try {
        due = isDue(job.schedule, now, jobState?.lastRun)
      } catch (err) {
        // Keep an unusable schedule out of future ticks even if it reached
        // the loop past loadConfig's validation (public PR #1644, @elhoim).
        disabledJobs.set(job.name, "runtime-schedule-error")
        publishDisabledJobs()
        log("error", `Disabling cron job ${job.name}: unusable schedule`, {
          schedule: job.schedule,
          error: String(err),
          subsystem: "cron",
        })
        await writeState(STATE_PATH, state).catch((err) =>
          log("error", "Failed to persist cron disablements", { error: String(err) })
        )
        continue
      }
      if (!due) continue

      if ((jobState?.consecutiveFailures ?? 0) >= MAX_FAILURES) {
        const sinceLastRun = Date.now() - (jobState?.lastRun ?? 0)
        if (sinceLastRun < FAILURE_RETRY_COOLDOWN_MS) {
          log("warn", `Skipping ${job.name}: ${jobState!.consecutiveFailures} consecutive failures`, {
            lastResult: jobState!.lastResult,
          })
          continue
        }
        log("info", `Retrying ${job.name} after failure cooldown`, {
          consecutiveFailures: jobState!.consecutiveFailures,
          subsystem: "cron",
        })
      }

      log("info", `Running: ${job.name}`, { type: job.type, subsystem: "cron" })
      const startMs = Date.now()

      try {
        const output = await runJob(job)

        const durationMs = Date.now() - startMs

        if (!isSentinel(output)) {
          await dispatch(output, job.output as any, job.name)
          const targets = Array.isArray(job.output) ? job.output.join(", ") : job.output
          log("info", `${job.name} completed — dispatched to ${targets}`, {
            durationMs,
            subsystem: "cron",
            outputPreview: output.slice(0, 200),
          })
        } else {
          log("info", `${job.name} completed — nothing to report`, { durationMs, subsystem: "cron" })
        }

        state.jobs[job.name] = { lastRun: Date.now(), lastResult: "ok", consecutiveFailures: 0 }
      } catch (err) {
        const failures = (jobState?.consecutiveFailures ?? 0) + 1
        state.jobs[job.name] = { lastRun: Date.now(), lastResult: "error", consecutiveFailures: failures }
        log("error", `${job.name} failed`, {
          error: String(err),
          failures,
          subsystem: "cron",
          durationMs: Date.now() - startMs,
        })
      }

      await writeState(STATE_PATH, state).catch((err) =>
        log("error", "Failed to persist state", { error: String(err) })
      )
    }

    const nextDueMs = msUntilNextDue(config.jobs, state)
    const elapsed = Date.now() - tickStart
    const sleepMs = Math.max(MIN_SLEEP_MS, Math.min(nextDueMs - elapsed, MAX_SLEEP_MS))

    if (!shuttingDown) {
      const nap = cancellableSleep(sleepMs)
      wakeFromSleep = nap.cancel
      await nap.promise
      wakeFromSleep = null
    }
  }

  // ── Cleanup ──
  clearInterval(heartbeat)
  server.stop()
  // public issue #2101, @bowlax: await module stops then explicit process.exit(0)
  // on the success path. Otherwise module-side polling loops hold the event loop open.
  await assistantModule?.stopAssistant?.()
  if (syslogModule) await syslogModule.stop?.()
  if (userIndexModule) await userIndexModule.stop?.()
  await writeState(STATE_PATH, state).catch(() => {})
  log("info", "LifeOS Pulse stopped", { uptimeMs: Date.now() - state.startedAt })
  process.exit(0)
}

main().catch((err) => {
  log("error", "Pulse crashed", { error: String(err) })
  process.exit(1)
})
