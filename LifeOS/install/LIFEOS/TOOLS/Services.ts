#!/usr/bin/env bun
import { PRIVATE_SKILL_NAMES } from "./CodeDataBoundary.ts";
/**
 * @version 1.0.1.50
 * 1.1.42 (2026-10-28): uninstall without --yes is a dry preview (public issue #2423, @jacobo-ortiz); a failed install or
 *   uninstall prints the first non-banner error line (public issue #2416, @selinium).
 * 1.1.39 (2026-10-13): install and uninstall run as argument arrays
 *   (cmd/splitCommand/runCommand), the default uninstall validates the label, and a service named
 *   with --only whose installer is absent exits 1 instead of reporting success.
 * Services — the one-shot control surface for every LifeOS background service.
 *
 * Single source of truth (SERVICES below) + live discovery/parse of the actual
 * launchd plists, so `status` reports reality, not a hand-maintained guess.
 *
 *   bun Services.ts status              # what's running vs installed vs available
 *   bun Services.ts install [--all|--only a,b] [--yes] [--strict]
 *                                       # exit 1 when an install fails or an opt-in service named in --only
 *                                       # has no installer here; --strict makes every missing installer fatal
 *   bun Services.ts uninstall --only a,b [--yes]
 *                                       # without --yes it only prints what it would remove, like install
 *   bun Services.ts doc                 # emit the canonical markdown table (for the doc)
 *
 * launchctl install/uninstall are the privileged steps; `status`/`doc` are read-only.
 *
 * Linux: `status`/`doc` branch on `process.platform` to read systemd --user
 * units instead of launchd plists (same pattern as InstallWorkSweep.ts and
 * the sibling Install*.ts scripts, which each materialize a systemd unit
 * pair on Linux). `install` runs each service's `install:` command, which is
 * itself platform-dispatching inside the Install*.ts script; its one platform
 * check is a row's `platforms` list, so a row with no installer for this
 * platform (the macOS menu-bar app on Linux) is reported unavailable instead of
 * run (public issues #2993, #3030). A row with no list means macOS and Linux;
 * on Windows only Pulse installs, through manage.ps1 (discussion #2994). `uninstall` DOES branch: most entries define no explicit
 * `uninstall:`, so the default command is written here and must speak systemd
 * on Linux and launchd on macOS. The macOS menu-bar app has no systemd unit
 * (launchd-only by design) and correctly reports "✗ missing" on Linux; that's
 * fact, not a bug. The deriver installs a systemd timer on Linux through
 * manage-deriver.sh (public PR #2815, @Heretic-tripto).
 *
 * ported from public PR #1705, @takanorinishida
 */
import { spawnSync } from "node:child_process";
import { invariant } from "./Invariant";
import { atomicWriteJSON } from "../PULSE/lib/atomic-write";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getClaudeDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

const IS_LINUX = process.platform === "linux";
const HOME = homedir();
const CLAUDE = getClaudeDir();
const LIFEOS = join(CLAUDE, "LIFEOS");
const TOOLS = join(LIFEOS, "TOOLS");
const PULSE = join(LIFEOS, "PULSE");
const LAUNCH_AGENTS = join(HOME, "Library", "LaunchAgents");
const SYSTEMD_USER = join(HOME, ".config", "systemd", "user");

/**
 * Shell-safe command construction. A path that holds a space or a
 * shell metacharacter (an install root under a name like "My Drive", or a hostile one) must reach the
 * installer as ONE argument. `cmd()` quotes each word, `splitCommand()` reads such a string back into
 * an argv, and `runCommand()` executes that argv directly with no shell, so nothing is re-parsed.
 * Only a hand-written USER/CONFIG/services.json row that really needs shell syntax (`&&`, `$HOME`, a
 * glob) falls back to bash -c.
 */
export function shq(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Build the install or uninstall string for an argv; every word is quoted when it needs it. */
export function cmd(...argv: string[]): string {
  return argv.map(shq).join(" ");
}

/**
 * Read a simple command line back into an argv. Returns null when the string needs a shell
 * (operators, expansion, globbing, a leading VAR=value, an unterminated quote), and the caller then
 * keeps the old bash -c behaviour for that one row.
 */
export function splitCommand(command: string): string[] | null {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") { if (c === "'") quote = null; else cur += c; continue; }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "$" || c === "`" || c === "\\") return null;
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; inWord = true; continue; }
    if (c === "\\") { if (i + 1 >= command.length) return null; cur += command[++i]; inWord = true; continue; }
    if (/\s/.test(c)) { if (inWord) { words.push(cur); cur = ""; inWord = false; } continue; }
    if (";&|<>()$`*?[]{}!#~\n".includes(c)) return null;
    cur += c; inWord = true;
  }
  if (quote) return null;
  if (inWord) words.push(cur);
  if (words.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) return null;
  return words;
}

export type Cat = "pulse" | "sidecar" | "capture" | "sync" | "sweep" | "maintenance" | "jobs";
export interface Svc {
  /** `com.lifeos.<x>` for services LifeOS installs; a vendor label for a mounted sidecar. */
  label: string;
  title: string;
  purpose: string;
  category: Cat;
  optIn: boolean;           // opt-in at install (vs default-on core)
  install: string;          // shell command that installs+loads it ("#"-prefixed = note, not runnable
  uninstall?: string;
  /** True for entries loaded from the USER-tree config — per-instance private
   *  machinery. `doc` renders these with a containment marker instead of the
   *  raw install command, so the shipped generated table never carries a
   *  private path when regenerated. */
  perInstance?: boolean;
  /** Document a conditional maintainer service without exposing its unshipped installer path. */
  maintainerOnly?: boolean;
  /** Platforms this row has an installer for. Absent: macOS and Linux (DEFAULT_PLATFORMS), since the Install*.ts scripts speak launchd
   *  and systemd only; a row with a Windows installer lists win32 itself (public issues #2993, #3030, discussion #2994). */
  platforms?: NodeJS.Platform[];
  /** A host tool the installer cannot work without. When it is missing the row is skipped and reported, never run. */
  needs?: Needs;
}

export interface Needs { ok: () => boolean; what: string }

/** swiftc from the Xcode Command Line Tools. xcode-select -p is asked first because on a Mac without them xcrun opens
 *  Apple's install dialog; a stock Mac skips the menu-bar app instead of failing the whole core install. */
export const SWIFTC: Needs = {
  what: "the Xcode Command Line Tools: run xcode-select --install, then bun LIFEOS/TOOLS/Services.ts install --only pulse-menubar --yes",
  ok: () => spawnSync("xcode-select", ["-p"], { stdio: "ignore" }).status === 0
    && spawnSync("xcrun", ["--find", "swiftc"], { stdio: "ignore" }).status === 0,
};

/** The platforms a row with no `platforms` list has an installer for: launchd and systemd --user (discussion #2994). */
export const DEFAULT_PLATFORMS: readonly NodeJS.Platform[] = ["darwin", "linux"];

/** True when this platform is not among the row's platforms, DEFAULT_PLATFORMS when it names none (public issues #2993, #3030, discussion #2994). */
export function unavailableOn(s: Pick<Svc, "platforms">, platform: NodeJS.Platform = process.platform): boolean {
  return !(Array.isArray(s.platforms) ? s.platforms : DEFAULT_PLATFORMS).includes(platform);
}

/** Pulse's install or uninstall command: manage.ps1 (a per-user logon task) on Windows, manage.sh everywhere else (discussion #2994). */
export function pulseCommand(verb: "install" | "uninstall", platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? cmd("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(PULSE, "manage.ps1"), verb)
    : cmd("bash", join(PULSE, "manage.sh"), verb);
}

/** The install line for such a row. No "⏭": InstallAll.parseSkippedInstallers reads ⏭ lines as absent installers. */
export function unavailableLine(label: string, platform: NodeJS.Platform = process.platform): string {
  return `  ${label} … ⊘  unavailable on ${platform} (no installer for this platform; nothing installed)`;
}

// Canonical registry: the human-meaningful metadata. Mechanical facts (cadence,
// runner) are read live from the plists in status()/doc().
export const SERVICES: Svc[] = [
  { label: "com.lifeos.pulse", title: "Pulse (dashboard server)", category: "pulse", optIn: false,
    purpose: "The Life Dashboard HTTP server on :31337 — Pulse, the visible surface onto LifeOS.",
    platforms: ["darwin", "linux", "win32"], // Windows installs through manage.ps1 (discussion #2994)
    install: pulseCommand("install"),
    ...(process.platform === "win32" ? { uninstall: pulseCommand("uninstall") } : {}) },
  { label: "com.lifeos.pulse-menubar", title: "Pulse menu-bar app", category: "pulse", optIn: false,
    purpose: "macOS menu-bar app for Pulse — quick status + open the dashboard.",
    platforms: ["darwin"], needs: SWIFTC, // its installer builds with swiftc; on Linux it failed the core install (public issues #2993, #3030)
    install: cmd("bash", join(PULSE, "MenuBar/install.sh")) },
  { label: "com.lifeos.deriver", title: "Pulse deriver", category: "pulse", optIn: true,
    purpose: "Once a day, LearningPatternSynthesis --hypothesize turns the learning record into hypotheses (nightly; the Data-Plane pages it once rebuilt were retired 2026-10-14).", // public issue #2725, @drpaulobernardy
    install: cmd("bash", join(PULSE, "manage-deriver.sh"), "install") },
  { label: "com.lifeos.conduit", title: "Conduit (sensory capture)", category: "capture", optIn: true,
    purpose: "Local current-state capture — feeds memory + TELOS current state.",
    install: cmd("bun", join(PULSE, "Conduit/InstallConduit.ts")) },
  { label: "com.lifeos.conduit.insight", title: "Conduit insight builder", category: "capture", optIn: true,
    purpose: "Builds insights from Conduit's captured signal.",
    install: cmd("bun", join(PULSE, "Conduit/InstallConduitInsight.ts")) },
  // com.lifeos.synthesis removed: no plist or installer ever shipped for it, and LearningPatternSynthesis --week
  // runs as a Pulse job (PULSE.toml). public issue #2757, @gjaworski86
  { label: "com.lifeos.distill", title: "Cortex distill (daily ideas digest)", category: "maintenance", optIn: true,
    purpose: "Weekly harvest of the Knowledge Archive into a routed digest — content ideas, upgrades, archive health.",
    install: `# manual plist (no shipped installer yet; public issue #2248, @mj-deving) — it runs bun ${join(TOOLS, "KnowledgeDistill.ts")} run --headless` },
  { label: "com.lifeos.conveyor-watcher", title: "Conveyor inbox watcher", category: "capture", optIn: true,
    purpose: "Watches ~/Recordings/Inbox and registers dropped recordings in the content-pipeline ledger (Conveyor P1).",
    install: cmd("bun", join(TOOLS, "InstallConveyorWatcher.ts")) },
  { label: "com.lifeos.conveyor-runner", title: "Conveyor stage engine", category: "capture", optIn: true,
    purpose: "Advances claimable INBOX items to PREP via transcription, lease-guarded, one item per tick (Conveyor P2 stage 1).",
    install: cmd("bun", join(TOOLS, "InstallConveyorRunner.ts")) },
  { label: "com.lifeos.worksweep", title: "Work sweep", category: "sweep", optIn: true,
    purpose: "Hourly work capture — untracked sessions, stale items, project checks, TELOS-goal derivation.",
    install: cmd("bun", join(TOOLS, "InstallWorkSweep.ts")) },
  { label: "com.lifeos.atlas", title: "Atlas asset-graph sync", category: "sync", optIn: true,
    purpose: "Reconciles the Atlas asset graph — 15-min tick (hourly full sync) + event-hint targeted syncs via WatchPaths.",
    // InstallAtlas.ts renders the shipped template (launchd or systemd); the row
    // used to point at a hand-made plist. public issue #2246, @mj-deving
    install: cmd("bun", join(LIFEOS, "CENSUS", "estate", "InstallAtlas.ts")),
    uninstall: cmd("bun", join(LIFEOS, "CENSUS", "estate", "InstallAtlas.ts"), "--uninstall") },
  // Listed only where the Apple Contacts Swift adapter exists (the private contacts skill, not
  // in the public release): without it the hourly tick's first source throws every run, so the
  // row collapses instead of registering a core service that fails out of the box (round 23).
  ...(existsSync(join(CLAUDE, "skills", PRIVATE_SKILL_NAMES.contacts, "Tools", "ContactsCli.swift")) ? [
  { label: "com.lifeos.people", title: "People (contacts sync)", category: "sync" as Cat, optIn: false,
    purpose: "Hourly, headless: runs the People sources in order — Apple Contacts, Gmail, calendar, Stripe, the newsletter — then rebuilds the one people store. Each source is isolated; a failure is recorded, never swallowed. Never writes the business projection: the tick module has no import path to the boundary. Doctrine: LIFEOS/DOCUMENTATION/People/PeopleSystem.md. Listed only where the maintainer-side Apple Contacts adapter exists; the row collapses without it.",
    install: cmd("bun", join(LIFEOS, "PEOPLE", "InstallPeople.ts")),
    uninstall: cmd("bun", join(LIFEOS, "PEOPLE", "InstallPeople.ts"), "--uninstall") }] : []),
  { label: "com.lifeos.derivedsync", title: "Derived-file sync", category: "sync", optIn: true,
    purpose: "Regenerates PRINCIPAL_TELOS, LIFEOS_STATE and the deny hashes when a USER source file changes. macOS: the derivedsync Workflow polls every 5 minutes (DeployComponents installs it; this row then hides, and InstallDerivedSync refuses the launchd file watch beside it). Linux: a systemd path unit.",
    install: cmd("bun", join(TOOLS, "InstallDerivedSync.ts")) },
  { label: "com.lifeos.velocity", title: "Shipping velocity sync", category: "sync", optIn: true,
    purpose: "Nightly 03:30 (and once at load): recounts commits-to-main across every configured repo into MEMORY/STATE/velocity.json for the Pulse /velocity tab.",
    install: cmd("bun", join(TOOLS, "InstallVelocitySync.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallVelocitySync.ts"), "--uninstall") },
  { label: "com.lifeos.healthsync", title: "Health sync", category: "sync", optIn: true,
    purpose: "Syncs health data into CURRENT_STATE.",
    install: cmd("bun", join(TOOLS, "InstallHealthSync.ts")) },
  // The published-content corpus lives in the corpus Worker (D1/R2/Vectorize; formerly content-mcp) with its own cron;
  // the local contentsync/contentwatch/contentfreshness jobs were retired 2026-09-15 (content-system ISA).
  // Opt-in services whose executables live in a private skill or a maintainer-only config
  // appear only where that dependency exists (Fable in-family audit, 7.52.0 cut).
  { label: "com.lifeos.interviewdue", title: "Interview due-check", category: "maintenance", optIn: true,
    purpose: "Daily 07:10: rebuilds state-evidence, freshness, and interview-due caches feeding the statusline interview chip. Caches only — never claims files.",
    install: cmd("bun", join(TOOLS, "InstallInterviewDue.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallInterviewDue.ts"), "--uninstall") },
  { label: "com.lifeos.modelsync", title: "Model sync (lineup + prices)", category: "maintenance", optIn: false,
    purpose: "Daily 05:10, headless: pulls the Claude lineup and price table from Anthropic's public docs (no key), bumps models.ts CURRENT forward, regenerates model-pricing.json, re-probes the carrier fact when >25d old. Nothing model-shaped is hand-edited.",
    install: cmd("bun", join(TOOLS, "InstallModelSync.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallModelSync.ts"), "--uninstall") },
  { label: "com.lifeos.codexupdate", title: "Codex update", category: "maintenance", optIn: true,
    purpose: "Keeps the Codex mirror / update state current.",
    install: cmd("bun", join(TOOLS, "InstallCodexUpdate.ts")) },
  ...(existsSync(join(TOOLS, "com.lifeos.lifelogideasweep.plist.template")) ? [
  { label: "com.lifeos.lifelogideasweep", title: "Lifelog idea sweep", category: "sweep", optIn: true,
    purpose: "Reads yesterday's wearable recordings for blog-worthy ideas — marked ones verbatim, unmarked ones as pointers — and emails them over. The unmarked pass sends the day's transcript, bystanders' speech included, to a model provider, so it is opt-in and off by default: \"ideaSweepModelPass\": true in USER/CONFIG/lifelog.json.",
    install: cmd("bun", join(TOOLS, "InstallLifelogIdeaSweep.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallLifelogIdeaSweep.ts"), "--uninstall") },
  ] as Svc[] : []),
  ...(existsSync(join(CLAUDE, "skills", PRIVATE_SKILL_NAMES.inbox, "com.lifeos.inboxsweep.plist.template")) ? [
  { label: "com.lifeos.inboxsweep", title: "Inbox sweep", category: "sweep", optIn: true,
    maintainerOnly: true,
    purpose: "Applies configured inbox triage rules while preserving protected message classes.",
    install: cmd("bun", join(TOOLS, "InstallInboxSweep.ts")), // maintainer-side, listed only where its private template exists
    uninstall: cmd("bun", join(TOOLS, "InstallInboxSweep.ts"), "--uninstall") }, // maintainer-side
  ] as Svc[] : []),
  { label: "com.lifeos.commitmentsweep", title: "Commitment sweep", category: "sweep", optIn: true,
    purpose: "Sweeps open Type:commitment issues on a cadence.", // public issue #2725, @drpaulobernardy
    install: cmd("bun", join(TOOLS, "InstallCommitmentSweep.ts")) },
  { label: "com.lifeos.coach", title: "Coach review (DA self-improvement)", category: "maintenance", optIn: true,
    purpose: "Reviews corrections and feedback on a schedule and queues improvement proposals in Pulse.",
    install: cmd("bun", join(TOOLS, "InstallCoach.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallCoach.ts"), "--uninstall") },
  // Blog discovery ranks against the maintainer's own product taxonomy; the tool is maintainer-side
  // and the entry exists only where its installer does (Lane A cross-vendor audit, 7.52.0 cut).
  ...(existsSync(join(TOOLS, "InstallBlogDiscovery.ts")) ? [ // maintainer-side installer
  { label: "com.lifeos.blogdiscovery", title: "Blog discovery", category: "sweep", optIn: true,
    maintainerOnly: true,
    purpose: "Discovers blog-worthy signal on a cadence.",
    install: cmd("bun", join(TOOLS, "InstallBlogDiscovery.ts")) }, // maintainer-side
  ] as Svc[] : []),
  { label: "com.lifeos.socrates", title: "Socrates standing-question tick", category: "maintenance", optIn: true,
    purpose: "Hourly, headless: runs the due Socrates adapters, applies three-valued answers (pass/fail/unknown), routes persisting findings to Achilles + the work repo, exports the redacted Pulse snapshot. Doctrine: LIFEOS/SOCRATES/ISA.md (maintainer-side; the ISA does not ship).",
    install: cmd("bun", join(LIFEOS, "SOCRATES", "InstallSocrates.ts")),
    uninstall: cmd("bun", join(LIFEOS, "SOCRATES", "InstallSocrates.ts"), "--uninstall") },
  ...(existsSync(join(LIFEOS, "VIGIL", "InstallVigil.ts")) ? [{ label: "com.lifeos.vigil", title: "Vigil monitor tick", category: "capture", optIn: true, maintainerOnly: true,
    purpose: "Collects LifeOS monitoring events every five minutes and routes them under the Vigil interruption policy.",
    install: cmd("bun", join(LIFEOS, "VIGIL", "InstallVigil.ts")),
    uninstall: cmd("bun", join(LIFEOS, "VIGIL", "InstallVigil.ts"), "--uninstall") }] as Svc[] : []),
  { label: "com.lifeos.usage-aggregator", title: "Usage aggregator", category: "maintenance", optIn: true,
    purpose: "Aggregates usage/cost telemetry for Pulse.",
    install: cmd("bun", join(TOOLS, "InstallUsageAggregator.ts")) },
  { label: "com.lifeos.messages", title: "Messages reader (iMessage inbox)", category: "capture", optIn: true,
    purpose: "Every 5 min, headless: the compiled lifeos-messages binary (the only process with Full Disk Access) copies new inbound iMessages from chat.db, read-only, into a private 0600 inbox the 10-minute heartbeat reads. Counts-only row per run in messages-reader.jsonl.",
    install: cmd("bun", join(TOOLS, "InstallMessagesSync.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallMessagesSync.ts"), "--uninstall") },
  { label: "com.lifeos.orphanreaper", title: "Orphan reaper (leaked dev servers)", category: "sweep", optIn: true,
    purpose: "Every 15 min, headless: kills dev servers (vitepress/vite/astro/next/wrangler/workerd/`bun run dev`) re-parented to launchd with no terminal and older than ten minutes — what a dead session leaves behind. One JSONL row per kill in orphan-reaper.jsonl.",
    install: cmd("bun", join(TOOLS, "InstallOrphanReaper.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallOrphanReaper.ts"), "--uninstall") },
  { label: "com.lifeos.pegwatch", title: "PegWatch (CPU/GPU peg detector)", category: "sweep", optIn: true,
    purpose: "Every 16 min: detects pegged CPU/GPU and short memory, attributes a likely cause from the process table, surfaces a recommendation via silent Pulse banner + pegwatch.jsonl.",
    install: cmd("bun", join(TOOLS, "InstallPegWatch.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallPegWatch.ts"), "--uninstall") },
  { label: "com.lifeos.bunkermonitor", title: "Bunker app monitor", category: "sweep", optIn: true,
    purpose: "Re-runs each Bunker app’s ISA Test Strategy probes every 15 minutes and emails on status changes.",
    install: cmd("bun", join(TOOLS, "InstallBunkerMonitor.ts")),
    uninstall: cmd("bun", join(TOOLS, "InstallBunkerMonitor.ts"), "--uninstall") },
  // One service per repo, so the installer writes each repo's own row to USER/CONFIG/services.json; this row only says how.
  { label: "com.lifeos.fleet-supervise", title: "Fleet supervisor", category: "jobs", optIn: true,
    purpose: "Runs one repo's Fleet loop pass after pass, starting at login (at boot on Linux). It restarts after a crash but not after a clean stop.",
    install: `# one service per repo: ${cmd("bun", join(LIFEOS, "FLEET", "InstallSupervise.ts"))} --repo owner/name` },
];

// Per-instance services live OUTSIDE this file, in the USER tree — an entry
// whose install command points into private infrastructure (a personal Workflows
// worker, a private repo) must never sit in shipped system code. This file
// ships; `LIFEOS/USER/CONFIG/services.json` does not. Absent or malformed
// config → empty list, silently: a fresh public install simply has no
// per-instance services yet.
const USER_SERVICES_PATH = join(LIFEOS, "USER/CONFIG/services.json");
/**
 * What one row of USER/CONFIG/services.json is. The one rule; loadUserServices and the Workflows
 * schedule installer (engine/schedule-install.ts) both ask it, so they cannot disagree on an edge row.
 *   service  — a non-empty string `label` and a string `install`: something this registry can install.
 *   sidecar  — a non-empty string `label` and no `install` key: a third-party service the registry
 *              names but has nothing to run for. Listed, never launched.
 *   metadata — neither a `label` nor an `install` key: the template's docs entry, the `_declined` record.
 *   invalid  — anything else: an `install` with no label (a real service that lost its label), an empty
 *              or non-string label, a non-string install, or a row that is not an object.
 */
export type ServiceRowKind = "service" | "sidecar" | "metadata" | "invalid";

export function classifyServiceRow(row: unknown): ServiceRowKind {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return "invalid";
  const r = row as Record<string, unknown>;
  const hasLabel = "label" in r;
  const hasInstall = "install" in r;
  if (!hasLabel && !hasInstall) return "metadata";
  if (typeof r.label !== "string" || r.label.length === 0) return "invalid";
  if (!hasInstall) return "sidecar";
  return typeof r.install === "string" ? "service" : "invalid";
}

/** True for a row this registry can install; sidecars, metadata and invalid rows are not services. */
export const isServiceRow = (row: unknown): row is { label: string; install: string } => classifyServiceRow(row) === "service";

export function loadUserServices(): Svc[] {
  try {
    const raw = JSON.parse(readFileSync(USER_SERVICES_PATH, "utf8"));
    if (!Array.isArray(raw)) return [];
    // A per-install row is an opt-in extra unless it says `optIn: false`. A row that omitted the field reached
    // `status --json` with no optIn, and InstallAll stopped on it (public issue #2465, @mj-deving).
    return raw
      .filter(isServiceRow)
      .map((s) => ({ ...s, optIn: (s as { optIn?: unknown }).optIn !== false, perInstance: true } as Svc));
  } catch { return []; }
}

/** The full registry: shipped system services + this install's per-instance ones. */
/**
 * Workflows own their schedules. When a service moves into a Workflow definition,
 * its matching launchd job (`com.lifeos.<x>` → `<x>` with dots as dashes) is retired, so
 * no consumer expects it loaded, reports it missing, or reinstalls it beside the workflow.
 *
 * macOS only: the one dispatcher that schedules local workflows is a launchd job. A Linux install can hold the same
 * definition (the shipped USER templates are copied on every platform) with nothing to run it, so there the service
 * stays a service and keeps its systemd units (public issue #2322, @cristbc: derivedsync's definition ships to every install).
 */
export function movedToWorkflow(label: string, defsDir: string = join(LIFEOS, "USER", "WORKFLOWS"), platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  if (!label.startsWith("com.lifeos.")) return false;
  return existsSync(join(defsDir, `${workflowNameFor(label)}.workflow.yaml`));
}

/** The workflow a `com.lifeos.<x>` service runs as once it has moved: `<x>`, dots as dashes. */
export function workflowNameFor(label: string): string {
  return label.slice("com.lifeos.".length).replaceAll(".", "-");
}

export type InstallStep =
  | { kind: "workflow"; name: string; argvs: string[][]; retire: string }
  | { kind: "service"; command: string };

/**
 * What `install` does for one row. On macOS a row whose work has a Workflow definition (movedToWorkflow) is switched on
 * there: the definition is resumed (the shipped ones ship paused), registered with the dispatcher, and the row's launchd
 * job is retired so the work never runs on two clocks. Every other row runs its own installer. Public discussion #3116,
 * @glitchking1337: the shipped scheduled jobs moved into shipped definitions, and the installer has to use them.
 */
export function installPlan(
  s: Pick<Svc, "label" | "install">,
  opts: { defsDir?: string; platform?: NodeJS.Platform; bun?: string; lifeos?: string } = {},
): InstallStep {
  const lifeos = opts.lifeos ?? LIFEOS;
  if (!movedToWorkflow(s.label, opts.defsDir ?? join(lifeos, "USER", "WORKFLOWS"), opts.platform ?? process.platform)) {
    return { kind: "service", command: s.install };
  }
  const name = workflowNameFor(s.label);
  const bun = opts.bun ?? process.execPath;
  return {
    kind: "workflow",
    name,
    argvs: [
      [bun, join(lifeos, "WORKFLOWS", "workflow.ts"), "resume", name, "--json"],
      [bun, join(lifeos, "WORKFLOWS", "engine", "schedule-install.ts"), "install", name],
    ],
    retire: s.label,
  };
}

export function allServices(): Svc[] {
  return registryServices().filter((s) => !movedToWorkflow(s.label));
}

/** Whether a workflow definition is switched on: its workflow-level `enabled` is not false (the shipped ones ship
 *  `enabled: false`; `workflow resume` sets it true). A definition that cannot be read or parsed is off, since the
 *  dispatcher cannot run it either. */
export function workflowEnabled(defPath: string): boolean {
  try {
    const def = Bun.YAML.parse(readFileSync(defPath, "utf8")) as { enabled?: unknown } | null;
    return typeof def === "object" && def !== null && !Array.isArray(def) && def.enabled !== false;
  } catch { return false; }
}

/** One `status --json` row. `workflow` is present only on a row whose work runs as a Workflow definition here (movedToWorkflow). */
export interface StatusRow {
  label: string;
  title: string;
  category: Cat;
  optIn: boolean;
  loaded: boolean;
  installed: boolean;
  available: boolean;
  cadence: string | null;
  platformUnavailable?: true;
  workflow?: { name: string; enabled: boolean };
}

/**
 * The rows `status --json` prints: every registry row, the moved ones included and marked with their workflow. Which
 * services are core (optIn:false) is a fact of the registry, never of which definitions sit in USER/WORKFLOWS when the
 * question is asked: FirstRun and the release boot ask the payload copy before ScaffoldUser places the shipped
 * definitions and InstallAll asks again after it, so a filtered list named a moved service core in the first answer and
 * unknown in the second, and a decline of it stopped the install (the 10.0.311 release candidate: "--decline-services names no core
 * service: com.lifeos.modelsync"). Moved or not is reported beside core, so each reader can tell a declined row from
 * a launchd job to load and a workflow to switch on.
 */
export function statusRows(o: {
  services?: Svc[];
  defsDir?: string;
  platform?: NodeJS.Platform;
  loaded?: Set<string>;
  plist?: (label: string) => { path: string; installed: boolean } | null;
  cadence?: (unitPath: string) => string;
} = {}): StatusRow[] {
  const defsDir = o.defsDir ?? join(LIFEOS, "USER", "WORKFLOWS");
  const platform = o.platform ?? process.platform;
  const loaded = o.loaded ?? loadedLabels();
  const plist = o.plist ?? findPlist;
  const cadence = o.cadence ?? cadenceOf;
  return (o.services ?? registryServices()).map((s) => {
    const pl = plist(s.label);
    const moved = movedToWorkflow(s.label, defsDir, platform);
    const name = workflowNameFor(s.label);
    return {
      label: s.label,
      title: s.title,
      category: s.category,
      optIn: s.optIn,
      loaded: loaded.has(s.label),
      installed: pl?.installed ?? false,
      available: Boolean(pl),
      cadence: pl ? cadence(pl.path) : null,
      // Only on a row with no installer for this platform, so every other row prints exactly as before (public issues #2993, #3030).
      ...(unavailableOn(s, platform) ? { platformUnavailable: true as const } : {}),
      ...(moved ? { workflow: { name, enabled: workflowEnabled(join(defsDir, `${name}.workflow.yaml`)) } } : {}),
    };
  });
}

/**
 * The documentation uses the unfiltered registry for consistent output across installations.
 * Status, install and the Workflows inventory keep allServices().
 */
export function registryServices(): Svc[] {
  return [...SERVICES, ...loadUserServices()];
}

function sh(command: string): { code: number; out: string } {
  const p = Bun.spawnSync(["bash", "-c", command], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: (p.stdout.toString() + p.stderr.toString()).trim() };
}

/** Run an argv with no shell; a missing binary is a failed result, not a throw. */
function runArgv(argv: string[]): { code: number; out: string } {
  try {
    const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode ?? 1, out: (p.stdout.toString() + p.stderr.toString()).trim() };
  } catch (e) {
    return { code: 127, out: `${argv[0]}: ${e instanceof Error ? e.message : "could not run"}` };
  }
}

/** Execute an install or uninstall string: directly as an argv when it is a simple command line, through bash only when it needs one. */
export function runCommand(command: string): { code: number; out: string } {
  const argv = splitCommand(command);
  return argv ? runArgv(argv) : sh(command);
}

/**
 * The first line of a failed command's output that says what went wrong. A crashing Bun script ends its
 * output with the runtime banner (`Bun v1.3.9 (Linux x64)`), so the old `split("\n").pop()` printed only the
 * banner, which reads like a runtime crash and hides the cause. Banner, blank and whitespace-only lines are
 * skipped; output that is nothing but the banner falls back to the banner itself.
 * public issue #2416, @selinium
 */
export function firstErrorLine(out: string): string {
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => !/^Bun v\d/.test(l)) ?? lines[0] ?? "";
}

/** A service label becomes a plist or unit file name and a launchctl target: letters, digits, dot, underscore, dash only. */
export const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

/** A sidecar registration belongs to the install. Its daemon does not.
 * Never run a free-form uninstall command when retiring just the listed wiring. */
export function retirementServices(path: string, namesTool: (name: string) => boolean, system: string[]) {
  const matchesLabel = (label: string) => namesTool(label.replace(/^com\.lifeos\./, ""));
  const jobs = new Set(system.filter(label => SAFE_LABEL.test(label) && label.startsWith("com.lifeos.") && matchesLabel(label)));
  const before = () => {
    if (!lstatSync(path, { throwIfNoEntry: false })) return null;
    if (!lstatSync(path).isFile()) throw new Error("expected regular services file: " + path);
    return readFileSync(path, "utf8");
  };
  const raw = before();
  const source = raw === null ? null : realpathSync(path);
  const rows = JSON.parse(raw ?? "[]");
  if (!Array.isArray(rows)) throw new Error("expected a services array: " + path);
  const labels: string[] = [];
  const actions: string[] = [];
  const kept = rows.filter((row: Svc, i: number) => {
    const kind = classifyServiceRow(row);
    if (kind === "invalid") throw new Error("invalid service row " + i);
    if (kind === "metadata" || !(matchesLabel(row.label) || typeof row.title === "string" && namesTool(row.title))) return true;
    if (!SAFE_LABEL.test(row.label)) throw new Error("unsafe service label at row " + i);
    labels.push(row.label);
    actions.push("remove " + path + "[" + i + "] " + row.label);
    if (kind === "service" && row.label.startsWith("com.lifeos.") && row.install.trim()) jobs.add(row.label);
    return false;
  });
  const verify = () => invariant(before() === raw && (raw === null || realpathSync(path) === source),
    "service registrations changed since preview");
  return { jobs, labels, actions, verify, apply() {
    verify();
    invariant(kept.length + actions.length === rows.length, "only listed service registrations can be removed");
    if (actions.length) atomicWriteJSON(path, kept);
  } };
}

export interface RetirementUninstall {
  loaded: boolean;
  park?: () => void;
  bootout?: (label: string) => { code: number; out: string };
}

/**
 * The default uninstall, run as argument arrays and direct file removal: the label is validated, never
 * interpolated into a shell string. Returns the result the CLI prints.
 */
export function defaultUninstall(label: string, opts: { linux: boolean; uid?: number; retirement?: RetirementUninstall } = { linux: IS_LINUX }): { code: number; out: string } {
  if (!SAFE_LABEL.test(label)) return { code: 1, out: `refusing to uninstall: unsafe service label ${JSON.stringify(label.slice(0, 80))}` };
  if (opts.retirement) {
    const { loaded, park, bootout } = opts.retirement;
    invariant(!opts.linux && label.startsWith("com.lifeos.") && (loaded || !!park), "only a listed LifeOS launchd job can be retired");
    if (loaded) {
      const result = bootout ? bootout(label) : runArgv(["launchctl", "bootout", `gui/${opts.uid ?? process.getuid?.()}/${label}`]);
      if (result.code !== 0) return result;
    }
    park?.();
    return { code: 0, out: "" };
  }
  const rm = (p: string) => { try { rmSync(p, { force: true }); } catch { /* absent or unremovable: the launchctl/systemctl result below is the signal */ } };
  if (opts.linux) {
    runArgv(["systemctl", "--user", "disable", "--now", `${label}.path`, `${label}.timer`, `${label}.service`]);
    for (const ext of ["service", "timer", "path"]) rm(join(SYSTEMD_USER, `${label}.${ext}`));
    return runArgv(["systemctl", "--user", "daemon-reload"]);
  }
  const uid = opts.uid ?? process.getuid?.() ?? Number(runArgv(["id", "-u"]).out);
  runArgv(["launchctl", "bootout", `gui/${uid}/${label}`]);
  rm(join(LAUNCH_AGENTS, `${label}.plist`));
  return { code: 0, out: "" };
}

/**
 * Which selected installers can run. A requested service (named in --only) whose installer script is
 * absent is a FAILURE: the caller asked for it by name, and exiting 0 would report it installed. A
 * default or --all sweep still skips an absent private installer and reports it separately.
 */
export function installerScript(install: string): string | null {
  const argv = splitCommand(install);
  if (argv) return argv.find((w) => /\.(?:ts|sh)$/.test(w)) ?? null;
  const m = install.match(/(\S+\.(?:ts|sh))/);
  return m ? m[1]! : null;
}

/** unavailableRequested: rows named with --only (or under --strict) that have no installer for this platform (public issues #2993, #3030). */
export function installExitCode(failed: number, skippedRequested: number, unavailableRequested = 0): number {
  return failed > 0 || skippedRequested > 0 || unavailableRequested > 0 ? 1 : 0;
}

/**
 * Every label launchd currently has loaded. Membership is tested by exact label,
 * so there is nothing to gain by pre-filtering the list — and a `lifeos` filter
 * silently reports any service under a vendor label (a third-party sidecar) as
 * missing forever, which is the kind of bug that hides a dead service.
 */
function loadedLabelsDarwin(): Set<string> {
  // Plain `launchctl list` sees no gui-domain jobs from a sandboxed, SSH or launchd shell, so every running
  // core service read as down. Ask the gui domain by name first, with no shell; `list` is the fallback.
  // public issue #2681, @glitchking1337
  const uid = process.getuid?.() ?? Number(runArgv(["id", "-u"]).out);
  const print = runArgv(["launchctl", "print", `gui/${uid}`]);
  const fromPrint = print.code === 0 ? parseLaunchdServices(print.out) : new Set<string>();
  if (fromPrint.size) return fromPrint;
  const list = runArgv(["launchctl", "list"]);
  if (list.code !== 0) return new Set();
  return new Set(list.out.split("\n").slice(1).map((l) => l.split("\t").pop()?.trim() ?? "").filter(Boolean));
}

/** The labels in the `services = { ... }` block of `launchctl print gui/<uid>`; each line ends `<tab><label>`. */
export function parseLaunchdServices(printOut: string): Set<string> {
  const labels = new Set<string>();
  let inBlock = false;
  for (const line of printOut.split("\n")) {
    if (!inBlock) { inBlock = /^\tservices = \{\s*$/.test(line); continue; }
    if (/^\t\}\s*$/.test(line)) break;
    const label = line.trim().split(/\s+/).pop();
    if (label) labels.add(label);
  }
  return labels;
}

/**
 * The systemd --user equivalent. Deliberately NOT filtered to `lifeos` either,
 * for the reason above: a vendor-labelled unit would otherwise read as missing
 * forever. The unit-type suffix is stripped so membership is tested against the
 * same bare label the registry stores.
 */
function loadedLabelsLinux(): Set<string> {
  const r = sh(
    "systemctl --user list-units --all --type=service,timer,path --plain --no-legend 2>/dev/null | awk '{print $1}'",
  );
  return new Set(
    r.out
      .split("\n")
      .map((s) => s.trim().replace(/\.(service|timer|path)$/, ""))
      .filter(Boolean),
  );
}

export function loadedLabels(): Set<string> {
  return IS_LINUX ? loadedLabelsLinux() : loadedLabelsDarwin();
}

/** Find the plist for a label: installed one wins, else a template in TOOLS/PULSE. */
function findPlistDarwin(label: string): { path: string; installed: boolean } | null {
  const installed = join(LAUNCH_AGENTS, `${label}.plist`);
  if (existsSync(installed)) return { path: installed, installed: true };
  const short = label.replace(/^com\.lifeos\./, "");
  // Subsystems that keep their own installer and template beside their code
  // (People) are searched too, so a not-yet-installed service reads "available"
  // instead of "✗ missing" — the Linux side already searched outside TOOLS/PULSE.
  for (const base of [TOOLS, PULSE, join(PULSE, "MenuBar"), join(PULSE, "Conduit"), join(LIFEOS, "PEOPLE"), join(LIFEOS, "FLEET")]) {
    for (const cand of [`${label}.plist`, `${label}.plist.template`, `${short}.plist`]) {
      const p = join(base, cand);
      if (existsSync(p)) return { path: p, installed: false };
    }
  }
  return null;
}

/**
 * Find the most cadence-informative systemd unit for a label: a `.timer`
 * (OnCalendar/OnUnitActiveSec) or `.path` (PathModified — the file-watch
 * case, e.g. derivedsync) wins over the bare `.service`, since that's where
 * the scheduling lives. Falls back to the `.service` alone for persistent
 * daemons with no timer/path pairing (e.g. pulse — the systemd analog of a
 * RunAtLoad-only launchd job). Searches the same bases as findPlistDarwin,
 * so a unit shipped beside its installer is found wherever that installer lives.
 */
function findPlistLinux(label: string): { path: string; installed: boolean } | null {
  for (const ext of ["timer", "path", "service"]) {
    const installed = join(SYSTEMD_USER, `${label}.${ext}`);
    if (existsSync(installed)) return { path: installed, installed: true };
  }
  // Not-yet-installed source: most Install*.ts ship a `.template` (placeholders
  // substituted at install time); manage.sh instead keeps pulse's systemd unit
  // as a bare `.service` in PULSE/ (its own __HOME__/__BUN_PATH__ sed step) —
  // the same dual pattern findPlistDarwin already handles on the plist side.
  for (const ext of ["timer", "path", "service"]) {
    for (const base of [TOOLS, PULSE, join(PULSE, "MenuBar"), join(PULSE, "Conduit"), join(LIFEOS, "CENSUS", "estate")]) {
      for (const cand of [`${label}.${ext}.template`, `${label}.${ext}`]) {
        const p = join(base, cand);
        if (existsSync(p)) return { path: p, installed: false };
      }
    }
  }
  return null;
}

export function findPlist(label: string): { path: string; installed: boolean } | null {
  return IS_LINUX ? findPlistLinux(label) : findPlistDarwin(label);
}

function cadenceOfDarwin(plistPath: string): string {
  try {
    const x = readFileSync(plistPath, "utf8");
    const si = x.match(/<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/);
    if (si) { const s = +si[1]; return s % 3600 === 0 ? `every ${s / 3600}h` : `every ${Math.round(s / 60)}m`; }
    if (/<key>StartCalendarInterval<\/key>/.test(x)) return "daily/scheduled";
    if (/<key>WatchPaths<\/key>/.test(x)) return "on file-change";
    if (/<key>RunAtLoad<\/key>\s*<true/.test(x)) return "at load";
    return "—";
  } catch { return "?"; }
}

function cadenceOfLinux(unitPath: string): string {
  try {
    const x = readFileSync(unitPath, "utf8");
    if (/^PathModified=/m.test(x)) return "on file-change";
    if (/^OnCalendar=/m.test(x)) return "daily/scheduled";
    // Our generated timers emit bare seconds (`900s` / `900`); accept the
    // min/h suffixes too, since a hand-written unit may use them.
    const oa = x.match(/^OnUnitActiveSec=(\d+)(s|min|h)?/m);
    if (oa) {
      const n = +oa[1];
      const s = oa[2] === "h" ? n * 3600 : oa[2] === "min" ? n * 60 : n;
      return s % 3600 === 0 ? `every ${s / 3600}h` : `every ${Math.round(s / 60)}m`;
    }
    if (/^\[Timer\]/m.test(x)) return "daily/scheduled"; // timer file with neither pattern matched above
    if (/^Type=simple/m.test(x)) return "at load"; // persistent daemon, no timer/path pairing (e.g. pulse)
    return "—";
  } catch { return "?"; }
}

export function cadenceOf(unitPath: string): string {
  return IS_LINUX ? cadenceOfLinux(unitPath) : cadenceOfDarwin(unitPath);
}

// CLI dispatch runs only when invoked directly. Pulse's `scheduled` module
// imports SERVICES so the registry has exactly one home; without this guard an
// import would execute a command and, worse, could exit the server process.
if (import.meta.main) {

const cmd = process.argv[2] || "status";
const onlyArg = (() => { const i = process.argv.indexOf("--only"); return i >= 0 ? process.argv[i + 1].split(",") : null; })();
const all = process.argv.includes("--all");
const yes = process.argv.includes("--yes");
const pick = (s: Svc) => (onlyArg ? onlyArg.includes(s.label) || onlyArg.includes(s.label.replace(/^com\.lifeos\./, "")) : true);

const REGISTRY = allServices();

if ((cmd === "status" || cmd === "list") && process.argv.includes("--json")) {
  // Machine-readable status, for probes that need one service's state rather than
  // a human table (People ISC-26 is the first). Same three facts the table shows:
  // is it loaded, is a plist installed, what cadence does that plist declare. Unlike the
  // table it keeps the rows that moved into a Workflow, marked `workflow` (statusRows).
  console.log(JSON.stringify(statusRows(), null, 2));
} else if (cmd === "status" || cmd === "list") {
  const loaded = loadedLabels();
  console.log(`LifeOS background services (${REGISTRY.length})\n`);
  console.log("  " + "STATE".padEnd(13) + "CADENCE".padEnd(16) + "SERVICE");
  for (const cat of ["pulse", "sidecar", "capture", "sync", "sweep", "maintenance", "jobs"] as Cat[]) {
    const rows = REGISTRY.filter((s) => s.category === cat);
    if (!rows.length) continue;
    console.log(`\n  ── ${cat} ──`);
    for (const s of rows) {
      const pl = findPlist(s.label);
      const state = loaded.has(s.label) ? "● running" : pl?.installed ? "○ installed" : pl ? "· available" : "✗ missing";
      const cad = pl ? cadenceOf(pl.path) : "—";
      console.log("  " + state.padEnd(13) + cad.padEnd(16) + `${s.title}  (${s.label})`);
    }
  }
  const missingCore = REGISTRY.filter((s) => !s.optIn && !loaded.has(s.label));
  // A gui domain always holds jobs; seeing none means this shell cannot read it, not that core is down (public issue #2681, @glitchking1337).
  if (!IS_LINUX && loaded.size === 0) console.log(`\n  ⚠️ could not read the gui launchd domain from this shell; running state unknown`);
  else if (missingCore.length) console.log(`\n  ⚠️ core not running: ${missingCore.map((s) => s.label).join(", ")}`);
} else if (cmd === "doc") {
  console.log("| Service | Category | Cadence | Opt-in | Purpose | Install |");
  console.log("|---------|----------|---------|--------|---------|---------|");
  // Omit per-instance entries from shipped documentation so job IDs, schedules,
  // and purposes stay local. One summary line represents these entries.
  let perInstance = false;
  for (const s of registryServices()) {   // unfiltered: the table is the same on every machine (public issue #2749)
    if (s.perInstance) { perInstance = true; continue; }
    const pl = findPlist(s.label);
    const cad = pl ? cadenceOf(pl.path) : "—";
    const inst = s.maintainerOnly ? "maintainer-side installer (not in the payload)" : s.install.startsWith("#") ? s.install.slice(1).trim().replaceAll(HOME, "~") : `\`${s.install.replaceAll(HOME, "~")}\``;
    const purpose = s.maintainerOnly ? `${s.purpose} (maintainer-side; not in the public release payload).` : s.purpose;
    console.log(`| **${s.title}** \`${s.label}\` | ${s.category} | ${cad} | ${s.optIn ? "yes" : "core"} | ${purpose} | ${inst} |`);
  }
  if (perInstance) console.log("\n_Per-install private services are defined in `LIFEOS/USER/CONFIG/services.json` and are not listed here._");
  console.log("\n_On macOS a service whose work has a same-named definition in `LIFEOS/USER/WORKFLOWS` (`com.lifeos.<x>` → `<x>.workflow.yaml`) runs as that workflow instead; `Services.ts status` and `install` then skip it._");
} else if (cmd === "install") {
  // The unfiltered registry: a row that moved into a Workflow definition is installed as that workflow (installPlan),
  // so it must stay selectable here even though status hides it (public discussion #3116).
  const INSTALLABLE = registryServices();
  const targets = INSTALLABLE.filter(pick).filter((s) => (all || onlyArg ? true : !s.optIn) && !s.install.startsWith("#"));
  // An explicit --only that matches nothing installable is a caller error, not a
  // no-op: DeployComponents delegates here per component and read exit 0 as
  // "installed" for labels this registry does not have, or has only as a
  // `#`-prefixed note (public issue #1872, @GRyndStone). Name each label and why.
  if (onlyArg && targets.length === 0) {
    const why = onlyArg.map((want) => {
      const hit = INSTALLABLE.find((s) => s.label === want || s.label.replace(/^com\.lifeos\./, "") === want);
      if (!hit) return `${want}: no such service in the registry`;
      if (hit.install.startsWith("#")) return `${want}: not installable here — ${hit.install.slice(1).trim()}`;
      return `${want}: matched but filtered out`;
    });
    console.error(`No installable service matched --only ${onlyArg.join(",")}:\n  ${why.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`Installing ${targets.length} service(s):`);
  if (!yes) {
    console.log("  (dry preview — re-run with --yes to execute)");
    for (const s of targets) {
      const plan = installPlan(s);
      console.log(`  ${s.label}: ${plan.kind === "workflow" ? `the ${plan.name} workflow (resume, register with the dispatcher, retire the launchd job)` : s.install.replace(HOME, "~")}`);
    }
    process.exit(0);
  }
  // Some services install from a script that lives in a private, release-stripped
  // skill, so on a public install the script simply is not there. Skipping those
  // explicitly beats running them: the bare failure was an opaque exit 1 that read
  // like a broken release rather than "this service belongs to a component you did
  // not install". Caught by a cross-vendor audit, which found the inbox
  // sweep always exiting 1 and an Amber installer advertised but never shipped.
  // A service the caller asked for by name is not allowed to vanish: skipping the absent installer of an
  // opt-in service named with --only is a failure, and --strict makes
  // every skip a failure. Core services keep the reported skip (InstallAll reads the "⏭" line and
  // lists them as skippedInstallers), as does any service in a default or --all sweep.
  const strict = process.argv.includes("--strict");
  let failed = 0, skipped = 0, skippedRequested = 0, unavailableRequested = 0;
  for (const s of targets) {
    // A row with no installer for this platform is reported, not run (public issues #2993, #3030). A default or
    // --all sweep moves on; any row named with --only, core or opt-in, or any row under --strict fails the run,
    // because an explicit request for something that cannot be installed here must not exit 0.
    if (unavailableOn(s)) {
      const requested = strict || Boolean(onlyArg);
      console.log(unavailableLine(s.label) + (requested ? " — REQUESTED, NOT INSTALLED" : ""));
      if (requested) unavailableRequested++;
      continue;
    }
    if (s.needs && !s.needs.ok()) {
      const requested = strict || Boolean(onlyArg);
      console.log(`  ${s.label} … ⏭  skipped${requested ? " — REQUESTED, NOT INSTALLED" : ""} (needs ${s.needs.what})`);
      skipped++;
      if (requested) skippedRequested++;
      continue;
    }
    const plan = installPlan(s);
    if (plan.kind === "workflow") {
      process.stdout.write(`  ${s.label} … `);
      const bad = plan.argvs.map((argv) => runArgv(argv)).find((r) => r.code !== 0);
      if (bad) { console.log(`⚠️ (${firstErrorLine(bad.out)})`); failed++; continue; }
      if (existsSync(join(LAUNCH_AGENTS, `${plan.retire}.plist`))) {
        const r = defaultUninstall(plan.retire);
        if (r.code !== 0) { console.log(`⚠️ (workflow on, launchd job not retired: ${firstErrorLine(r.out)})`); failed++; continue; }
      }
      console.log(`✅ (the ${plan.name} workflow)`);
      continue;
    }
    const script = installerScript(s.install);
    if (script && script.startsWith("/") && !existsSync(script)) {
      const requested = strict || (Boolean(onlyArg) && s.optIn);
      console.log(`  ${s.label} … ⏭  skipped${requested ? " — REQUESTED, NOT INSTALLED" : ""} (installer not present in this install: ${script.replace(HOME, "~")})`);
      skipped++;
      if (requested) skippedRequested++;
      continue;
    }
    process.stdout.write(`  ${s.label} … `);
    const r = runCommand(s.install);
    if (r.code === 0) console.log("✅");
    else { console.log(`⚠️ (${firstErrorLine(r.out)})`); failed++; } // public issue #2416, @selinium
  }
  console.log(`\nRun \`bun Services.ts status\` to confirm.${skipped ? ` ${skipped} ${skippedRequested ? "requested installer(s) missing" : "optional installer(s) skipped"}.` : ""}`);
  // Exit non-zero when something actually failed or a requested installer was missing. The old
  // loop printed a warning glyph and still exited 0, so any caller or install script treating
  // the exit code as truth recorded a false success.
  if (failed > 0) console.error(`${failed} service install(s) FAILED.`);
  if (skippedRequested > 0) console.error(`${skippedRequested} requested service installer(s) not present: nothing was installed for them.`);
  if (unavailableRequested > 0) console.error(`${unavailableRequested} requested service(s) not available on this platform (${process.platform}): nothing was installed for them.`); // public issues #2993, #3030
  process.exitCode = installExitCode(failed, skippedRequested, unavailableRequested);
} else if (cmd === "uninstall") {
  if (!onlyArg) { console.error("uninstall requires --only <labels> (refusing to remove everything at once)"); process.exit(1); }
  // Like install, uninstall without --yes is a dry preview: it prints what it would remove and changes
  // nothing (public issue #2423, @jacobo-ortiz: it used to boot the service out and delete its plist on the
  // first call). Callers that mean it, such as skills/LifeOS/Tools/Uninstall.ts, pass --yes.
  const victims = REGISTRY.filter(pick);
  if (!yes) {
    console.log(`Would uninstall ${victims.length} service(s):`);
    console.log("  (dry preview — re-run with --yes to execute)");
    for (const s of victims) console.log(`  ${s.label}: ${(s.uninstall ?? "launchctl bootout / systemctl --user disable --now, then delete its plist or unit files").replace(HOME, "~")}`);
    process.exit(0);
  }
  for (const s of victims) {
    // The DEFAULT uninstall is platform-dispatched here — unlike install, which
    // delegates to each service's own platform-aware Install*.ts. Only 2 of the
    // registry entries define an explicit `uninstall:`, so without this branch
    // the other 18 ran a launchd-only command that always failed on Linux
    // (Max audit, 7.31.5, on the PR #1705 port).
    // defaultUninstall runs argument arrays on a validated label; `.path` is in the
    // Linux set so a WatchPaths unit (such as derivedsync) cannot stay enabled
    // and keep triggering a deleted service.
    process.stdout.write(`  ${s.label} … `);
    const r = s.uninstall ? runCommand(s.uninstall) : defaultUninstall(s.label);
    console.log(r.code === 0 ? "🧹" : `⚠️ (${firstErrorLine(r.out)})`); // public issue #2416, @selinium
    if (r.code !== 0 && !SAFE_LABEL.test(s.label)) process.exitCode = 1;
  }
} else {
  console.log("usage: bun Services.ts <status|install|uninstall|doc> [--all] [--only a,b] [--yes] [--strict]");
  process.exit(1);
}

} // end import.meta.main
