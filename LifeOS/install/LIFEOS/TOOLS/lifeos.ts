#!/usr/bin/env bun
/**
 * @version 1.0.7.46
 * lifeos — the LifeOS launcher CLI
 * (Canonical name `lifeos`; alias it to whatever you like — public PR #1631, @elhoim.)
 *
 * Comprehensive CLI for managing Claude Code with dynamic MCP loading,
 * updates, version checking, and profile management.
 *
 * Usage:
 *   lifeos             Launch Claude (default profile)
 *   lifeos -m <mcp>    Launch with specific MCP(s)
 *   lifeos -r / --resume  Resume a session (picker, or pass a session ID)
 *   lifeos --local     Stay in current directory even when start_in_config_root is enabled
 *   lifeos -- <flags...>  Forward everything after -- verbatim to `claude`
 *   lifeos update      Update LifeOS
 *   lifeos update claude  Update Claude Code
 *   lifeos add <Skill>[,<Skill>...] | --list | --all
 *   lifeos uninstall [--apply]  Preview, then run, skills/LifeOS/Tools/Uninstall.ts for this config root
 *   lifeos version     Show version info
 *   lifeos profiles    List available profiles
 *   lifeos mcp list    List available MCPs
 *   lifeos mcp set <profile>  Set MCP profile
 */

import { spawn, spawnSync } from "bun";
import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import { closeSync, constants, existsSync, openSync, readFileSync, writeFileSync, readdirSync, symlinkSync, unlinkSync, lstatSync, renameSync, statSync, mkdirSync } from "fs";
import { homedir } from "os";
import { join, basename, dirname, resolve } from "path";
import { PULSE_BASE } from "../PULSE/endpoint";
import { expandPath, getClaudeDir, getLifeosDir, isSlotHome, slotsRootFor } from "./Paths"; // public issue #1974 @sabo961, PR #1943 @MarnuLombard
import { startupPrompt } from "./StartupContext";
import { loadLifeosConfig, type LifeosLauncher } from "./LifeosConfig";
import { invariant } from "./Invariant";
import { assertSafeDestination } from "./lib/NoFollowWrite";

// ============================================================================
// Configuration
// ============================================================================

const CLAUDE_DIR = getClaudeDir();
const MCP_DIR = join(CLAUDE_DIR, "MCPs");
const ACTIVE_MCP = join(CLAUDE_DIR, ".mcp.json");
const BANNER_SCRIPT = join(CLAUDE_DIR, "LIFEOS", "TOOLS", "Banner.ts");
const VOICE_SERVER = `${PULSE_BASE}/notify/personality`;
const WALLPAPER_DIR = join(homedir(), "Projects", "Wallpaper");
// Note: RAW archiving removed - Claude Code handles its own cleanup (30-day retention in projects/)

// MCP shorthand mappings
const MCP_SHORTCUTS: Record<string, string> = {
  bd: "Brightdata-MCP.json",
  brightdata: "Brightdata-MCP.json",
  dev: "dev-work.mcp.json",
  sec: "security.mcp.json",
  security: "security.mcp.json",
  research: "research.mcp.json",
  full: "full.mcp.json",
  min: "minimal.mcp.json",
  minimal: "minimal.mcp.json",
  none: "none.mcp.json",
};

// Profile descriptions
const PROFILE_DESCRIPTIONS: Record<string, string> = {
  none: "No MCPs (maximum performance)",
  minimal: "Essential MCPs (content, daemon)",
  "dev-work": "Development tools (Shadcn, Codex, Supabase)",
  security: "Security tools (httpx, naabu)",
  research: "Research tools (Brightdata)",
  full: "All available MCPs",
};

// ============================================================================
// Utilities
// ============================================================================

function log(message: string, emoji = "") {
  console.log(emoji ? `${emoji} ${message}` : message);
}

// Pin the spawned Claude Code (and every hook it runs) to the config root this
// launcher resolved. Claude Code itself reads only CLAUDE_CONFIG_DIR, so an install
// placed via LIFEOS_SKILLS_DIR (install.sh's only root marker, public issue #1968)
// had the harness on ~/.claude while the tools ran elsewhere. Exported only when that
// signal chose the root: a default install sets nothing, so LIFEOS_DIR keeps
// relocating LIFEOS within it (the resolver ignores LIFEOS_DIR once CLAUDE_CONFIG_DIR
// is present). CLAUDE_PLUGIN_ROOT is deliberately NOT a trigger — that is Claude
// Code's own marker for a plugin loaded INTO an existing config dir, and pointing
// CLAUDE_CONFIG_DIR at the plugin tree would invert it. An explicit CLAUDE_CONFIG_DIR
// always wins. ported from public PR #1943, @MarnuLombard
function pinConfigRoot(env: Record<string, string | undefined>): void {
  if (env.CLAUDE_CONFIG_DIR) return;
  if (process.env.LIFEOS_SKILLS_DIR) env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;
}


// True when the current directory is a git repo's MAIN checkout (not a linked
// worktree) AND the repo uses the .claude/worktrees convention. The main
// checkout has --git-dir == --git-common-dir; a linked worktree's --git-dir
// points into .git/worktrees/<name>, so they differ. Fail-open: anything
// unexpected returns false and the launch proceeds (public PR #1579,
// @asdf8675309).
export function inMainCheckoutWithWorktrees(): boolean {
  try {
    // No --path-format flag → works on any git version; the two paths stay
    // directly comparable (both ".git" in a main checkout, divergent in a
    // linked worktree).
    const r = spawnSync(["git", "rev-parse", "--git-dir", "--git-common-dir"]);
    if (r.exitCode !== 0) return false; // not a git repo
    const [gitDir, commonDir] = r.stdout.toString().trim().split("\n");
    if (!gitDir || gitDir !== commonDir) return false; // linked worktree → fine
    const top = spawnSync(["git", "rev-parse", "--show-toplevel"]).stdout.toString().trim();
    if (top.length === 0) return false;
    // "In use" means the dir actually CONTAINS worktrees. The harness creates
    // an empty .claude/worktrees as a side effect of one-off agent isolation;
    // an empty directory must leave the main checkout available to --local.
    const wtDir = join(top, ".claude", "worktrees");
    return existsSync(wtDir) && readdirSync(wtDir).length > 0;
  } catch {
    return false;
  }
}

function error(message: string): never {
  console.error(`❌ ${message}`);
  process.exit(1);
}

function launcherSettings(): LifeosLauncher {
  const path = process.env.LIFEOS_CONFIG_PATH ?? join(getLifeosDir(), "USER", "CONFIG", "LIFEOS_CONFIG.toml");
  const defaults = { startInConfigRoot: false, subscriptionOnly: false, updateWithGit: false };
  if (!existsSync(path)) return defaults;
  // A config that is still being filled in (no timezone yet, no voice) must not stop the launcher:
  // the launcher keys fall back to the customer defaults and the config's own check reports the gap elsewhere.
  try { return loadLifeosConfig({ path }).launcher; } catch (fullError) {
    // The rest of the config can be incomplete; the launcher keys are still honoured when they parse,
    // so an explicit subscription_only = true never silently turns into API billing.
    try {
      const raw = (Bun.TOML.parse(readFileSync(path, "utf8")) as { launcher?: Record<string, unknown> }).launcher ?? {};
      const flag = (key: string): boolean => {
        const v = raw[key];
        if (v === undefined || typeof v === "boolean") return v === true;
        if (v === "true" || v === "false") { console.error(`⚠️  [launcher] ${key} should be true or false without quotes (${path})`); return v === "true"; }
        console.error(`⚠️  [launcher] ${key} must be true or false; using false (${path})`);
        return false;
      };
      return { startInConfigRoot: flag("start_in_config_root"), subscriptionOnly: flag("subscription_only"), updateWithGit: flag("update_with_git") };
    } catch {
      console.error(`⚠️  Could not read ${path} (${(fullError as Error).message.split("\n")[0]}); launching with the default settings.`);
      return defaults;
    }
  }
}

function claudeLaunchEnv(subscriptionOnly: boolean) {
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CODE_WORKFLOWS: "1" };
  // Subscription-only launches use OAuth (`claude /login`). Other launches
  // keep an inherited ANTHROPIC_API_KEY available for API billing.
  if (subscriptionOnly) delete env.ANTHROPIC_API_KEY;
  parkSubrouter(env);
  return env;
}

// A Core-only install declines the hooks tree, so ../../hooks/lib/identity may
// not exist on disk. Resolve it lazily and fall back to a nameless, voiceless
// identity when it is absent (public issue #1694, @dissembler21-png). With the
// hooks tree present this resolves exactly as the former static import did.
type IdentityModule = typeof import("../../hooks/lib/identity");
type Identity = ReturnType<IdentityModule["getIdentity"]>;

const FALLBACK_IDENTITY: Identity = {
  name: "LifeOS",
  fullName: "LifeOS",
  displayName: "LifeOS",
  mainDAVoiceID: "",
  color: "#3B82F6",
};

let identityModule: IdentityModule | null | undefined;

async function loadIdentityModule(): Promise<IdentityModule | null> {
  if (identityModule === undefined) {
    try {
      identityModule = await import("../../hooks/lib/identity");
    } catch {
      identityModule = null;
    }
  }
  return identityModule;
}

async function getIdentity(): Promise<Identity> {
  const mod = await loadIdentityModule();
  if (!mod) return FALLBACK_IDENTITY;
  try {
    return mod.getIdentity();
  } catch {
    return FALLBACK_IDENTITY;
  }
}

async function getStartupCatchphrase(): Promise<string> {
  const mod = await loadIdentityModule();
  if (!mod) return `${FALLBACK_IDENTITY.name} here, ready to go.`;
  try {
    return mod.getStartupCatchphrase();
  } catch {
    return `${FALLBACK_IDENTITY.name} here, ready to go.`;
  }
}

// Resolves once a POST is written to the server, never waiting for the answer: the voice server speaks before it
// answers, and the launcher is about to become Claude Code (becomeClaude), which would cut off a request still on its
// way out. A raw socket write is used because it is done when the bytes are in the kernel, which survives the process
// being replaced; fetch is not. http and https, IPv6 literals and query strings all go through. A server that is down
// or slow never holds the launch past capMs, and the socket is closed when the cap ends the wait.
export function postAndLeave(url: string, body: string, capMs: number = 300): Promise<void> {
  return new Promise((resolve) => {
    let socket: Socket | undefined;
    let settled = false;
    const done = () => { if (!settled) { settled = true; clearTimeout(cap); resolve(); } };
    const cap = setTimeout(() => { socket?.destroy(); done(); }, capMs);
    try {
      const u = new URL(url);
      const secure = u.protocol === "https:";
      if (!secure && u.protocol !== "http:") return done();
      const host = u.hostname.replace(/^\[|\]$/g, "");
      const port = Number(u.port) || (secure ? 443 : 80);
      const request = `POST ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
      const send = () => socket!.write(request, done);
      socket = secure ? connectTls({ host, port, servername: /^[\d.]+$|:/.test(host) ? undefined : host }, send) : connect(port, host, send);
      socket.unref();
      socket.setTimeout(5000, () => socket?.destroy());
      socket.on("error", done);
      socket.on("data", () => {});
      socket.on("end", () => socket?.destroy());
    } catch { done(); }
  });
}

// leave: the caller is about to replace this process (cmdLaunch), so the request must be on the wire before it
// returns. Other callers keep an ordinary fetch.
async function notifyVoice(message: string, leave: boolean = false): Promise<void> {
  const identity = await getIdentity();
  const personality = identity.personality;
  const send = (url: string, body: string): Promise<void> => leave
    ? postAndLeave(url, body)
    : (fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(5000) }).catch(() => {}), Promise.resolve());

  if (!personality?.baseVoice) {
    // Fall back to simple notify if no personality configured
    return send(`${PULSE_BASE}/notify`, JSON.stringify({ message, play: true }));
  }

  return send(VOICE_SERVER, JSON.stringify({
    message,
    personality: {
      name: identity.name.toLowerCase(),
      base_voice: personality.baseVoice,
      enthusiasm: personality.enthusiasm,
      energy: personality.energy,
      expressiveness: personality.expressiveness,
      resilience: personality.resilience,
      composure: personality.composure,
      optimism: personality.optimism,
      warmth: personality.warmth,
      formality: personality.formality,
      directness: personality.directness,
      precision: personality.precision,
      curiosity: personality.curiosity,
      playfulness: personality.playfulness,
    },
  }));
}

// The banner is its own process, so it draws while this one assembles the system prompt and loads the identity.
// Wait for the banner before other terminal output so the two cannot interleave.
function startBanner(): Promise<unknown> {
  if (!existsSync(BANNER_SCRIPT)) return Promise.resolve();
  try {
    return spawn(["bun", BANNER_SCRIPT], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited.catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

// The launcher wraps the Claude Code CLI. On machines without it (e.g. an
// OpenCode-driven install, #1448) fail with directions, not a bare ENOENT.
function requireClaudeCli() {
  if (Bun.which("claude")) return;
  console.error("❌ Claude Code CLI not found on PATH — `lifeos` wraps the `claude` binary.");
  console.error("   Either install Claude Code (https://claude.com/claude-code), or launch your");
  console.error("   own harness with its system-prompt flag pointed at LIFEOS/CONSTITUTION.md");
  console.error("   (see INSTALL.md § Launch command for the non-Claude-Code launch shape).");
  process.exit(1);
}

// The `claude` this launcher starts. An optional account-router shim, when one is installed anywhere
// on PATH, is the one to run, whatever sits ahead of it, so a reordered PATH cannot bypass it; the
// shim finds the real binary itself. The shim's finder loads only when it is on disk, so a standard
// install runs plain `claude`.
const FIND_SHIM_FILE = join(import.meta.dir, "..", "SUBROUTER", "src", "find-shim.ts");
type FindShim = (pathEnv: string) => string | null;

// The router is parked: Claude Code refuses Code Mode for any session behind a gateway, so every session this
// launcher starts runs direct. The shim honours SUBROUTER_OFF=1 and execs the real binary with no base URL.
// Set this to false to route again.
export const SUBROUTER_PARKED = true;
export function parkSubrouter(env: Record<string, string | undefined>, parked: boolean = SUBROUTER_PARKED): void {
  if (parked) env.SUBROUTER_OFF = "1";
}

// An interactive launch asks the shim for a slot: its own config home on its own account, which SubRouter moves alone
// and keeps fresh, with Code Mode on (SubRouter ISA F12, ISC-190). SUBROUTER_OFF=1 keeps it off the relay either way,
// and when SubRouter does not answer within about a second the session starts in the default home, as before. An
// explicit SUBROUTER_SLOT (0 to opt out) is left as the caller set it.
export function slotIntent(env: Record<string, string | undefined>): void {
  if (env.SUBROUTER_SLOT === undefined) env.SUBROUTER_SLOT = "1";
}

// A launch from inside a slot session inherits that session's CLAUDE_CONFIG_DIR, a slot home SubRouter reaps when that
// session ends. It is never this launch's own config home, so an interactive launch drops it and asks for a slot of its
// own (or starts in the default home), instead of pinConfigRoot treating it as an explicit choice. The slots root is
// SubRouter's (SUBROUTER_SLOTS_DIR, else ~/.claude-slots: SUBROUTER/src/config.ts).
export function dropSlotHome(env: Record<string, string | undefined>, slotsDir: string = slotsRootFor(env, env.HOME || homedir())): void {
  if (isSlotHome(env.CLAUDE_CONFIG_DIR, slotsDir)) delete env.CLAUDE_CONFIG_DIR;
}

export function claudeCommand(pathEnv: string = process.env.PATH ?? "", subrouterInstalled: boolean = existsSync(FIND_SHIM_FILE)): string {
  if (!subrouterInstalled) return "claude";
  const mod = require(FIND_SHIM_FILE) as { findShim?: unknown };
  if (typeof mod.findShim !== "function") throw new Error(`lifeos: ${FIND_SHIM_FILE} loaded but exports no findShim function`);
  return (mod.findShim as FindShim)(pathEnv) ?? "claude";
}

function getCurrentVersion(): string | null {
  if (!Bun.which("claude")) return null;
  const result = spawnSync(["claude", "--version"]);
  const output = result.stdout.toString();
  const match = output.match(/([0-9]+\.[0-9]+\.[0-9]+)/);
  return match ? match[1] : null;
}

function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (partsA[i] > partsB[i]) return 1;
    if (partsA[i] < partsB[i]) return -1;
  }
  return 0;
}

async function getLatestVersion(): Promise<string | null> {
  try {
    const response = await fetch(
      "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/latest",
      { signal: AbortSignal.timeout(30000) }
    );
    const version = (await response.text()).trim();
    if (/^[0-9]+\.[0-9]+\.[0-9]+/.test(version)) {
      return version;
    }
  } catch {
    return null;
  }
  return null;
}

// ============================================================================
// MCP Management
// ============================================================================

function getMcpProfiles(): string[] {
  if (!existsSync(MCP_DIR)) return [];
  return readdirSync(MCP_DIR)
    .filter((f) => f.endsWith(".mcp.json"))
    .map((f) => f.replace(".mcp.json", ""));
}

function getIndividualMcps(): string[] {
  if (!existsSync(MCP_DIR)) return [];
  return readdirSync(MCP_DIR)
    .filter((f) => f.endsWith("-MCP.json"))
    .map((f) => f.replace("-MCP.json", ""));
}

function getCurrentProfile(): string | null {
  if (!existsSync(ACTIVE_MCP)) return null;
  try {
    const stats = lstatSync(ACTIVE_MCP);
    if (stats.isSymbolicLink()) {
      const realpath = Bun.spawnSync(["readlink", ACTIVE_MCP]).stdout.toString().trim();
      return basename(realpath).replace(".mcp.json", "");
    }
    return "custom";
  } catch {
    return null;
  }
}

function mergeMcpConfigs(mcpFiles: string[]): object {
  const merged: Record<string, any> = { mcpServers: {} };

  for (const file of mcpFiles) {
    const filepath = join(MCP_DIR, file);
    if (!existsSync(filepath)) {
      log(`Warning: MCP file not found: ${file}`, "⚠️");
      continue;
    }
    try {
      const config = JSON.parse(readFileSync(filepath, "utf-8"));
      if (config.mcpServers) {
        Object.assign(merged.mcpServers, config.mcpServers);
      }
    } catch (e) {
      log(`Warning: Failed to parse ${file}`, "⚠️");
    }
  }

  return merged;
}

function setMcpProfile(profile: string) {
  const profileFile = join(MCP_DIR, `${profile}.mcp.json`);
  if (!existsSync(profileFile)) {
    error(`Profile '${profile}' not found`);
  }

  // Remove existing
  if (existsSync(ACTIVE_MCP)) {
    unlinkSync(ACTIVE_MCP);
  }

  // Create symlink
  symlinkSync(profileFile, ACTIVE_MCP);
  log(`Switched to '${profile}' profile`, "✅");
  log("Restart Claude Code to apply", "⚠️");
}

function isMcpConfigured(file: string): boolean {
  return statSync(join(MCP_DIR, file), { throwIfNoEntry: false })?.isFile() ?? false;
}

function resolveMcpFiles(mcpNames: string[]): string[] {
  const files: string[] = [];

  for (const name of mcpNames) {
    const shortcut = name.toLowerCase();
    const file = MCP_SHORTCUTS[shortcut];
    if (file && isMcpConfigured(file)) {
      files.push(file);
    } else if (file) {
      if (shortcut === "bd" || shortcut === "brightdata" || shortcut === "research") {
        error(`MCP mode '${name}' is not set up (missing ${file}).`);
      }
      // public issue #2156, @tzioup: stop before the write, or .mcp.json is
      // replaced with an empty config and exits 0.
      error(`MCP '${name}' maps to ${file}, which is not in ${MCP_DIR}; .mcp.json left untouched`);
    } else {
      // Try direct file match
      const directFile = `${name}-MCP.json`;
      const profileFile = `${name}.mcp.json`;
      if (existsSync(join(MCP_DIR, directFile))) {
        files.push(directFile);
      } else if (existsSync(join(MCP_DIR, profileFile))) {
        files.push(profileFile);
      } else {
        error(`Unknown MCP: ${name}`);
      }
    }
  }

  return files;
}

function setMcpCustom(mcpNames: string[], files: string[]) {
  invariant(files.length > 0 && files.length === mcpNames.length, "Each requested MCP must resolve before writing .mcp.json");
  const merged = mergeMcpConfigs(files);

  // Remove symlink if exists, write new file
  if (existsSync(ACTIVE_MCP)) {
    unlinkSync(ACTIVE_MCP);
  }
  writeFileSync(ACTIVE_MCP, JSON.stringify(merged, null, 2));

  const serverCount = Object.keys((merged as any).mcpServers || {}).length;
  if (serverCount > 0) {
    log(`Configured ${serverCount} MCP server(s): ${mcpNames.join(", ")}`, "✅");
  }
}

// ============================================================================
// Wallpaper Management
// ============================================================================

function isWallpaperConfigured(): boolean {
  return statSync(WALLPAPER_DIR, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function getWallpapers(): string[] {
  return readdirSync(WALLPAPER_DIR)
    .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
    .sort();
}

function getWallpaperName(filename: string): string {
  return basename(filename).replace(/\.(png|jpg|jpeg|webp)$/i, "");
}

function findWallpaper(query: string): string | null {
  const wallpapers = getWallpapers();
  const queryLower = query.toLowerCase();

  // Exact match (without extension)
  const exact = wallpapers.find((w) => getWallpaperName(w).toLowerCase() === queryLower);
  if (exact) return exact;

  // Partial match
  const partial = wallpapers.find((w) => getWallpaperName(w).toLowerCase().includes(queryLower));
  if (partial) return partial;

  // Fuzzy: any word match
  const words = queryLower.split(/[-_\s]+/);
  const fuzzy = wallpapers.find((w) => {
    const name = getWallpaperName(w).toLowerCase();
    return words.some((word) => name.includes(word));
  });
  return fuzzy || null;
}

// The AppleScript source is a constant; the path travels as argv item 1, never
// interpolated, so a filename containing quotes cannot inject script.
export function macWallpaperCommand(fullPath: string): string[] {
  return [
    "osascript",
    "-e", "on run argv",
    "-e", 'tell application "System Events" to tell every desktop to set picture to (item 1 of argv)',
    "-e", "end run",
    "--", fullPath,
  ];
}

function setWallpaper(filename: string): boolean {
  if (filename !== basename(filename)) {
    log(`Refusing wallpaper name with path components: ${filename}`, "❌");
    return false;
  }
  const fullPath = join(WALLPAPER_DIR, filename);
  if (!existsSync(fullPath)) {
    log(`Wallpaper not found: ${fullPath}`, "❌");
    return false;
  }

  let success = true;

  // Set Kitty background
  try {
    const kittyResult = spawnSync(["kitty", "@", "set-background-image", fullPath]);
    if (kittyResult.exitCode === 0) {
      log("Kitty background set", "✅");
    } else {
      log("Failed to set Kitty background", "⚠️");
      success = false;
    }
  } catch {
    log("Kitty not available", "⚠️");
  }

  // Set macOS desktop background
  try {
    const macResult = spawnSync(macWallpaperCommand(fullPath));
    if (macResult.exitCode === 0) {
      log("macOS desktop set", "✅");
    } else {
      log("Failed to set macOS desktop", "⚠️");
      success = false;
    }
  } catch {
    log("Could not set macOS desktop", "⚠️");
  }

  return success;
}

/**
 * `lifeos doctor` — the capability check. Doctor.ts and the statusline both advise
 * running "lifeos doctor" on a capability regression, but there was no such
 * subcommand: the only working invocation was the more obscure
 * `bun LIFEOS/TOOLS/Doctor.ts`. Extra args are forwarded verbatim, so
 * `lifeos doctor --network` and `lifeos doctor decline <name>` work too.
 * public PR #1637, @elhoim
 */
function cmdDoctor(args: string[]) {
  const doctor = join(CLAUDE_DIR, "LIFEOS", "TOOLS", "Doctor.ts");
  const result = spawnSync(["bun", doctor, ...args], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  process.exit(result.exitCode ?? 0);
}

function cmdWallpaper(args: string[]) {
  if (!isWallpaperConfigured()) error(`Wallpaper mode is not set up (missing ${WALLPAPER_DIR}).`);
  const wallpapers = getWallpapers();

  if (wallpapers.length === 0) {
    error(`No wallpapers found in ${WALLPAPER_DIR}`);
  }

  // No args or --list: show available wallpapers
  if (args.length === 0 || args[0] === "--list" || args[0] === "-l" || args[0] === "list") {
    log("Available wallpapers:", "🖼️");
    console.log();
    wallpapers.forEach((w, i) => {
      console.log(`  ${i + 1}. ${getWallpaperName(w)}`);
    });
    console.log();
    log("Usage: lifeos -w <name>", "💡");
    log("Example: lifeos -w circuit-board", "💡");
    return;
  }

  // Find and set the wallpaper
  const query = args.join(" ");
  const match = findWallpaper(query);

  if (!match) {
    log(`No wallpaper matching "${query}"`, "❌");
    console.log("\nAvailable wallpapers:");
    wallpapers.forEach((w) => console.log(`  - ${getWallpaperName(w)}`));
    process.exit(1);
  }

  const name = getWallpaperName(match);
  log(`Switching to: ${name}`, "🖼️");

  const success = setWallpaper(match);
  if (success) {
    log(`Wallpaper set to ${name}`, "✅");
    void notifyVoice(`Wallpaper changed to ${name}`);
  } else {
    error("Failed to set wallpaper");
  }
}


// ============================================================================
// Commands
// ============================================================================

// public issue #2255, @coygeek: a missing system prompt used to be dropped silently, so the
// session ran without the constitutional layer and nothing said so. An explicit -s path that
// does not exist is a hard error; a missing default warns loudly and continues.
/** Write a private file through a temporary sibling renamed into place, so a reader never sees it half written. */
export function writeAtomic(path: string, text: string): void {
  // A fresh install has no MEMORY/STATE yet; the first launch must not die on a missing directory.
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const target = assertSafeDestination(path);
  const tmp = `${target}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
    if (assertSafeDestination(path) !== target) throw new Error(`startup prompt directory changed: ${dir}`);
    renameSync(tmp, target);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* preserve the original write or rename error */ }
    throw error;
  }
}

/** The first-prompt file, read once and deleted: its text as claude's opening prompt, or nothing when it is empty. */
export function takeFirstPrompt(path: string): string[] {
  if (!existsSync(path)) throw new Error(`first prompt file not found: ${path}`);
  const first = readFileSync(path, "utf8").trim();
  unlinkSync(path);
  return first ? [first] : [];
}

/** The opening prompt as claude argv: after a bare "--", so text that starts with a dash is never read as a flag. */
export function firstPromptArgs(path: string): string[] {
  const prompt = takeFirstPrompt(path);
  return prompt.length ? ["--", ...prompt] : [];
}

/**
 * The one-time first-run note: FirstRun.ts writes it with fixed wording when setup finishes, and the first
 * launch after that appends it to the system prompt and deletes it, so it reaches exactly one session.
 * Returns "" when there is none. Never fails a launch: an unreadable note is dropped.
 */
export function takeFirstRunNote(root: string): string {
  const path = join(root, "LIFEOS", "MEMORY", "STATE", "first-run-note.md");
  if (!existsSync(path)) return "";
  let text = "";
  try { text = readFileSync(path, "utf8").trim(); } catch { text = ""; }
  try { unlinkSync(path); } catch { /* a note that cannot be removed would repeat; leave it for the next launch to retry */ }
  return text;
}

function systemPromptArgs(explicit?: string): string[] {
  // The constitution was LIFEOS_SYSTEM_PROMPT.md until 2026-11-05. Aliases written before then pass
  // the old name with -s; the overlay never deletes that file, so it would load stale doctrine forever.
  // An old-name path whose CONSTITUTION.md sibling exists resolves to the sibling.
  const renamed = explicit && basename(explicit) === "LIFEOS_SYSTEM_PROMPT.md" ? join(dirname(explicit), "CONSTITUTION.md") : undefined;
  const file = renamed && existsSync(renamed) ? renamed : explicit ?? join(CLAUDE_DIR, "LIFEOS", "CONSTITUTION.md");
  // There is no CLAUDE.md since 2026-11-06, so the launcher loads the identity files and the Preferences itself:
  // one private file holding this system prompt followed by them (StartupContext.ts owns the list).
  if (existsSync(file)) {
    const merged = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "STATE", "startup-prompt.md");
    // Written to a private temporary file and renamed into place: launches that start together (Pulse starts, Work ISA
    // ISC-139) never read a prompt another launch is halfway through writing.
    const note = takeFirstRunNote(CLAUDE_DIR);
    writeAtomic(merged, `${readFileSync(file, "utf8")}\n\n${startupPrompt({ root: CLAUDE_DIR, constitution: false })}${note ? `\n\n${note}` : ""}`);
    return ["--append-system-prompt-file", merged];
  }
  if (explicit !== undefined) {
    console.error(`lifeos: system prompt not found: ${explicit}`);
    process.exit(1);
  }
  console.error(`lifeos: warning: default system prompt not found (${file}); this session has no LifeOS constitution`);
  return [];
}

// The launcher becomes Claude Code instead of running it as a child, so the shell that ran the launcher is Claude's
// parent. A terminal that brings programs back after its server restarts (Rex session restore) resumes only a program a
// shell started; under a launcher parent it reads as wrapped and comes back as an empty shell (session-restore ISA
// ISC-26). Returns only when the process could not be replaced: no execve in this runtime (Windows, an old bun), the
// command is not on PATH, or the call failed. The caller then starts Claude as a child, as before.
type Execve = (file: string, args: string[], env: Record<string, string>) => void;
const runtimeExecve: Execve | null = typeof (process as { execve?: unknown }).execve === "function"
  ? (file, args, env) => (process as unknown as { execve: Execve }).execve(file, args, env)
  : null;
export function becomeClaude(args: string[], env: Record<string, string | undefined>, execve: Execve | null = runtimeExecve): void {
  if (!execve || !args[0]) return;
  const clean: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(env)) if (value !== undefined) clean[key] = value;
  const file = args[0].includes("/") ? args[0] : Bun.which(args[0], { PATH: clean.PATH ?? "" });
  if (!file) return;
  try { execve(file, args, clean); } catch { /* not replaced: the caller starts Claude as a child */ }
}

async function cmdLaunch(options: { mcp?: string; resume?: boolean; resumeId?: string; local?: boolean; systemPrompt?: string; passthrough?: string[]; quiet?: boolean; firstPromptFile?: string }) {
  // No global CLAUDE.md since 2026-11-06 — startup context is assembled in systemPromptArgs(); no build step needed.
  // Algorithm spec is loaded on-demand when Algorithm mode triggers.
  // (InstantiatePAI.ts is retired — kept for reference only)

  const mcpNames = options.mcp?.split(",").map((s) => s.trim());
  const mcpFiles = mcpNames && resolveMcpFiles(mcpNames);
  requireClaudeCli();
  const settings = launcherSettings();
  const banner = startBanner();
  const args = [claudeCommand()];

  // LifeOS System Prompt — constitutional rules appended to Claude Code's system prompt
  // These rules get highest instruction authority (system prompt layer > CLAUDE.md layer)
  args.push(...systemPromptArgs(options.systemPrompt));
  const catchphrase = getStartupCatchphrase().catch(() => `${FALLBACK_IDENTITY.name} here, ready to go.`);
  await banner; // nothing below writes to the terminal before the banner has finished drawing

  // Handle MCP configuration
  if (mcpNames && mcpFiles) {
    setMcpCustom(mcpNames, mcpFiles);
  }

  // Add flags
  // NOTE: We never pass --dangerously-skip-permissions. Permissions come from
  // the settings.json allow/deny/ask system, full stop. (A comment here used to
  // advertise a --dangerous flag the parser never implemented — public issue
  // #1691, @catchingknives.)
  if (options.resume) {
    args.push("--resume");
    // Forward a specific session ID when given; bare --resume opens the picker.
    if (options.resumeId) {
      args.push(options.resumeId);
    }
  }

  // Guard (public PR #1579, @asdf8675309): --local launches Claude in the
  // CURRENT directory. If that's a repo's main checkout (not a worktree) and
  // the repo uses .claude/worktrees, the whole session would run on whatever
  // stale branch the root is parked on. Refuse unless explicitly overridden.
  // Staying in the launch directory is the default now, so the worktree guard applies whenever we stay, not only with --local.
  if (!(settings.startInConfigRoot && !options.local) && process.env.LIFEOS_ALLOW_ROOT !== "1" && inMainCheckoutWithWorktrees()) {
    error(
      "You're in the main checkout root, not a worktree.\n" +
        "   A --local session here runs on whatever branch the root is parked on.\n" +
        "   cd into a worktree first, or set LIFEOS_ALLOW_ROOT=1 to override.",
    );
  }

  if (settings.startInConfigRoot && !options.local) {
    process.chdir(CLAUDE_DIR);
  }

  // Flags this CLI doesn't model (e.g. --fork-session) reach `claude` verbatim
  // after a bare `--`. Without it the parser's default branch swallowed every
  // unrecognized dash-flag silently (public issue #1690, @catchingknives).
  if (options.passthrough?.length) {
    args.push(...options.passthrough);
  }

  // A first prompt handed over in a file (Work ISA ISC-139: a session started from Pulse names its item this way):
  // read once and deleted, then given to claude as its opening prompt, so the text never passes through a shell.
  if (options.firstPromptFile) {
    // After a bare "--" so a prompt that starts with a dash is passed as text.
    try { args.push(...firstPromptArgs(options.firstPromptFile)); } catch (e) { error(e instanceof Error ? e.message : String(e)); }
  }

  // Send the greeting as plain text so it uses the same delivery as the spoken closer.
  // The v4 voice engine performs emotion markers as audio directions.
  // Reads daidentity.startupCatchphrase from settings.json so the user's
  // install-time catchphrase is actually honored. Falls back to the
  // historical "<name> here, ready to go." default when unset.
  if (!options.quiet) await notifyVoice(await catchphrase, true);

  const launchEnv = claudeLaunchEnv(settings.subscriptionOnly);
  slotIntent(launchEnv);
  dropSlotHome(launchEnv);
  pinConfigRoot(launchEnv);
  becomeClaude(args, launchEnv);
  // Still here: this runtime could not replace the process, so Claude runs as a child.
  const proc = spawn(args, {
    stdio: ["inherit", "inherit", "inherit"],
    env: launchEnv,
  });

  // Wait for Claude to exit, and exit with its status, as the replaced launcher does.
  process.exit(await proc.exited);
}

/** `lifeos add --list`: one line per skill in the release, its one-line summary, and a mark on the placed ones. */
export function skillListing(available: readonly string[], summaries: Readonly<Record<string, string | null>>, placed: readonly string[]): string {
  if (!available.length) return "No skills in this release's payload.";
  const here = new Set(placed);
  const width = Math.max(...available.map((name) => name.length));
  return [
    "Skills in this release (✓ = placed). Add one with: lifeos add <Skill>",
    ...available.map((name) => `${here.has(name) ? "✓" : " "} ${name.padEnd(width)}  ${summaries[name] ?? "(its SKILL.md has no description)"}`),
    `Placed skills: ${placed.join(", ") || "none"}`,
  ].join("\n");
}

function cmdUninstall(args: string[]) {
  const configRoot = resolve(CLAUDE_DIR);
  const tool = join(configRoot, "skills", "LifeOS", "Tools", "Uninstall.ts");
  if (!existsSync(tool)) error(`LifeOS uninstall is unavailable (missing ${tool}).`);
  const proc = spawnSync([process.execPath, "--no-env-file", tool, "--config-root", configRoot, ...args],
    { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  process.exit(proc.exitCode ?? 1);
}

function cmdAdd(args: string[]) {
  const selection = args[0];
  if (args.length !== 1 || !selection ||
      (selection.startsWith("-") && selection !== "--list" && selection !== "--all")) {
    error("Usage: lifeos add <Skill>[,<Skill>...] | lifeos add --list | lifeos add --all");
  }
  const configRoot = resolve(CLAUDE_DIR);
  const skillRoot = join(configRoot, "skills", "LifeOS");
  const deploy = join(skillRoot, "Tools", "DeployCore.ts");
  if (!existsSync(deploy)) error(`LifeOS skill placement is unavailable (missing ${deploy}).`);
  const flags = selection === "--list" ? ["--list"] : ["--skills", selection === "--all" ? "all" : selection, "--apply"];
  const proc = spawnSync([process.execPath, "--no-env-file", deploy, "--config-root", configRoot, "--skill-root", skillRoot, "--skills-only", ...flags],
    { stdout: "pipe", stderr: "pipe" });
  let report: { available?: string[]; summaries?: Record<string, string | null>; placed?: string[]; selected?: string[]; blockers?: string[]; failures?: string[] };
  try {
    report = JSON.parse(proc.stdout.toString());
  } catch {
    error(proc.stderr.toString().trim() || proc.stdout.toString().trim() || "LifeOS skill placement did not produce a report.");
  }
  if (proc.exitCode !== 0) {
    error([...(report.blockers ?? []), ...(report.failures ?? [])].join("\n") || "LifeOS skill placement failed.");
  }
  if (selection === "--list") {
    console.log(skillListing(report.available ?? [], report.summaries ?? {}, report.placed ?? []));
  } else {
    const placed = new Set(report.placed);
    invariant(report.selected?.every((name) => placed.has(name)), "successful placement reports every selected skill as placed");
    log(`Placed skills: ${(report.selected ?? []).join(", ")}`);
  }
}

function cmdUpdateLifeos() {
  const configRoot = resolve(CLAUDE_DIR);
  const override = process.env.LIFEOS_SKILLS_DIR && resolve(expandPath(process.env.LIFEOS_SKILLS_DIR));
  const skillsDir = override && dirname(override) === configRoot ? override : join(configRoot, "skills");
  const skillRoot = join(skillsDir, "LifeOS");
  const installer = join(skillRoot, "install", "install.sh");
  // A source checkout says so in its own config ([launcher] update_with_git); the overlay would write over tracked files.
  // An unreadable config cannot say whether this is a source checkout, so update refuses rather than guess.
  const cfgPath = process.env.LIFEOS_CONFIG_PATH ?? join(getLifeosDir(), "USER", "CONFIG", "LIFEOS_CONFIG.toml");
  if (existsSync(cfgPath)) {
    try { Bun.TOML.parse(readFileSync(cfgPath, "utf8")); } catch (err) {
      error(`Cannot read ${cfgPath} (${(err as Error).message.split("\n")[0]}). Fix it, then run lifeos update again.`);
    }
  }
  if (launcherSettings().updateWithGit) error("This config root is a LifeOS source checkout ([launcher] update_with_git = true). Update it with git.");
  if (!existsSync(installer)) error(`LifeOS update is not set up (missing ${installer}).`);
  invariant(dirname(skillsDir) === configRoot, "The LifeOS bootstrap and overlay must target the same config root");

  const before = statSync(skillRoot);
  const options = {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
    env: { ...process.env, CLAUDE_CONFIG_DIR: configRoot, LIFEOS_SKILLS_DIR: skillsDir, LIFEOS_NO_LAUNCH: "1" },
  } as const;
  // The bootstrap recognizes the installed skill and asks for responsibility on its terminal.
  const fetchRelease = spawnSync(["bash", installer], options);
  if (fetchRelease.exitCode !== 0) process.exit(fetchRelease.exitCode ?? 1);

  // A fetched release replaces the skill directory. The bootstrap can also exit
  // successfully without replacing it, for example on a dry run.
  const after = statSync(skillRoot);
  if (after.ino === before.ino && after.dev === before.dev) return;

  const overlay = spawnSync(["bun", "Tools/InstallAll.ts", "--yes", "--config-root", configRoot], { ...options, cwd: skillRoot });
  if (overlay.exitCode !== 0) process.exit(overlay.exitCode ?? 1);
  const doctor = spawnSync(["bun", join(configRoot, "LIFEOS", "TOOLS", "Doctor.ts")], { ...options, cwd: configRoot });
  if (doctor.exitCode !== 0) process.exit(doctor.exitCode ?? 1);
}

async function cmdUpdateClaude() {
  log("Checking for updates...", "🔍");

  const current = getCurrentVersion();
  const latest = await getLatestVersion();

  if (!current) {
    error("Could not detect current version");
  }

  console.log(`Current: v${current}`);
  if (latest) {
    console.log(`Latest:  v${latest}`);
  }

  // Skip if already up to date
  if (latest && compareVersions(current, latest) >= 0) {
    log("Already up to date", "✅");
    return;
  }

  log("Updating Claude Code...", "🔄");

  // Step 1: Update Bun
  log("Step 1/2: Updating Bun...", "📦");
  const bunResult = spawnSync(["bun", "upgrade"]);
  if (bunResult.exitCode !== 0) {
    log("Bun update skipped (may already be latest)", "⚠️");
  } else {
    log("Bun updated", "✅");
  }

  // Step 2: Update Claude Code
  log("Step 2/2: Installing latest Claude Code...", "🤖");
  const claudeResult = spawnSync(["bash", "-c", claudeInstallScript()]);
  if (claudeResult.exitCode !== 0) {
    error("Claude Code installation failed");
  }
  log("Claude Code updated", "✅");

  // Show final version
  const newVersion = getCurrentVersion();
  if (newVersion) {
    console.log(`Now running: v${newVersion}`);
  }
}

// pipefail: a failed curl must not be masked by bash exiting 0 on empty stdin.
export function claudeInstallScript(): string {
  return "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash";
}

async function cmdVersion() {
  const marker = join(getLifeosDir(), "VERSION");
  const lifeosVersion = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
  log(`LifeOS: ${lifeosVersion || "version unavailable"}`);

  const current = getCurrentVersion();
  if (!current) {
    error("Claude Code version unavailable");
  }

  console.log(`Claude Code: v${current}`);
  const latest = await getLatestVersion();
  if (latest) {
    console.log(`Latest Claude Code: v${latest}`);
    const cmp = compareVersions(current, latest);
    if (cmp >= 0) {
      log("Up to date", "✅");
    } else {
      log("Update available (run 'lifeos update claude')", "⚠️");
    }
  } else {
    log("Could not fetch latest version", "⚠️");
  }
}

function cmdProfiles() {
  log("Available MCP Profiles:", "📋");
  console.log();

  const current = getCurrentProfile();
  const profiles = getMcpProfiles();

  for (const profile of profiles) {
    const isCurrent = profile === current;
    const desc = PROFILE_DESCRIPTIONS[profile] || "";
    const marker = isCurrent ? "→ " : "  ";
    const badge = isCurrent ? " (active)" : "";
    console.log(`${marker}${profile}${badge}`);
    if (desc) console.log(`    ${desc}`);
  }

  console.log();
  log("Usage: lifeos mcp set <profile>", "💡");
}

function cmdMcpList() {
  log("Available MCPs:", "📋");
  console.log();

  // Individual MCPs
  log("Individual MCPs (use with -m):", "📦");
  const mcps = getIndividualMcps();
  for (const mcp of mcps) {
    const shortcut = Object.entries(MCP_SHORTCUTS)
      .filter(([_, v]) => v === `${mcp}-MCP.json`)
      .map(([k]) => k);
    const shortcuts = shortcut.length > 0 ? ` (${shortcut.join(", ")})` : "";
    console.log(`  ${mcp}${shortcuts}`);
  }

  console.log();
  log("Profiles (use with 'lifeos mcp set'):", "📁");
  const profiles = getMcpProfiles();
  for (const profile of profiles) {
    const desc = PROFILE_DESCRIPTIONS[profile] || "";
    console.log(`  ${profile}${desc ? ` - ${desc}` : ""}`);
  }

  const examples = [
    isMcpConfigured(MCP_SHORTCUTS.bd) && "  lifeos -m bd          # Bright Data only",
    isMcpConfigured(MCP_SHORTCUTS.research) && "  lifeos mcp set research  # Full research profile",
  ].filter(Boolean);
  if (examples.length) console.log(`\n💡 Examples:\n${examples.join("\n")}`);
}

async function cmdPrompt(prompt: string, local: boolean) {
  // One-shot prompt execution
  // NOTE: No --dangerously-skip-permissions - rely on settings.json permissions
  // Keep --bare off so subscription-only launches can use OAuth.
  requireClaudeCli();
  const settings = launcherSettings();
  // Headless runs never show the trust dialog, so repository settings are never loaded (ACH-0801).
  const args = [claudeCommand(), "-p", "--setting-sources", "user", prompt];

  // Same constitutional layer as interactive launches — without this, one-shots
  // ran bare Claude Code (no constitution, no output format, no security protocol).
  args.push(...systemPromptArgs());

  if (settings.startInConfigRoot && !local) {
    process.chdir(CLAUDE_DIR);
  }

  const env = claudeLaunchEnv(settings.subscriptionOnly);
  pinConfigRoot(env);
  const proc = spawn(args, {
    stdio: ["inherit", "inherit", "inherit"],
    env,
  });

  const exitCode = await proc.exited;
  process.exit(exitCode);
}

/** The installed LifeOS version, read from LIFEOS/VERSION, the same marker `lifeos version` shows. */
export function lifeosVersion(lifeosDir: string = getLifeosDir()): string {
  const marker = join(lifeosDir, "VERSION");
  return existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
}

/**
 * The help text, built from what this install holds: MCP lines appear only when MCPs/ holds a profile or an MCP,
 * and the Bright Data, research and wallpaper lines only when each is set up.
 */
export function helpText(o: { version: string; mcp: boolean; brightData: boolean; research: boolean; wallpaper: boolean }): string {
  const lines = (...parts: Array<string | false>) => parts.filter((part): part is string => part !== false).join("\n");
  return `
lifeos — LifeOS launcher (LifeOS ${o.version || "version unavailable"})

USAGE:
${lines(
  "  lifeos                   Launch Claude with LifeOS loaded",
  o.mcp && "  lifeos -m <mcp>          Launch with specific MCP(s) (comma-separated)",
  o.mcp && o.brightData && "  lifeos -m bd,dev         Launch with multiple MCPs",
  "  lifeos -r, --resume [id]  Resume a session (interactive picker, or a specific session ID)",
  "  lifeos -s, --system-prompt <file>  System prompt file to append (default: CONSTITUTION.md)",
  "  lifeos -l, --local       Stay in the launch directory even if start_in_config_root is enabled",
  "  lifeos --quiet           Launch without the spoken greeting",
  "  lifeos --first-prompt-file <file>  Open the session with the text in <file> as the first prompt (the file is read once and deleted)",
  "  lifeos -- <flags...>     Forward everything after -- straight to \`claude\`",
)}

COMMANDS:
${lines(
  "  lifeos update            Update LifeOS",
  "  lifeos update claude     Update Claude Code and Bun",
  "  lifeos add --list        List the skills in this release, one line each, with the placed ones marked",
  "  lifeos add <Skill>[,<Skill>...] | --all   Add shipped skills, with the skills and commands they need",
  "  lifeos version, -v       Show LifeOS and Claude Code versions",
  o.mcp && "  lifeos profiles          List available MCP profiles",
  o.mcp && "  lifeos mcp list          List all available MCPs",
  o.mcp && "  lifeos mcp set <profile>  Set MCP profile permanently",
  "  lifeos prompt \"<text>\", -p \"<text>\"   One-shot prompt execution",
  o.wallpaper && "  lifeos -w, --wallpaper   List/switch wallpapers (Kitty + macOS)",
  "  lifeos doctor [args]     Run the capability check (args forwarded to Doctor.ts)",
  "  lifeos uninstall [--apply]  Preview removing LifeOS; --apply moves it to a trash folder (args forwarded to Uninstall.ts)",
  "  lifeos help, -h          Show this help",
)}
${o.mcp ? `
MCP SHORTCUTS:
${lines(
  o.brightData && "  bd, brightdata           Bright Data scraping",
  "  dev                      Development tools",
  "  sec, security            Security tools",
  o.research && "  research                 Research tools (Bright Data)",
  "  full                     All MCPs",
  "  min, minimal             Essential MCPs only",
  "  none                     No MCPs",
)}
` : ""}
EXAMPLES:
${lines(
  "  lifeos                   Start LifeOS",
  o.mcp && o.brightData && "  lifeos -m bd             Start with Bright Data",
  "  lifeos -r                Resume a session (picker), or 'lifeos -r <id>' for a specific one",
  o.mcp && o.research && "  lifeos mcp set research  Switch to research profile",
  "  lifeos add --list        See what else this release can add",
  "  lifeos update            Update LifeOS",
  "  lifeos prompt \"What time is it?\"  One-shot prompt",
  o.wallpaper && "  lifeos -w                List available wallpapers",
  "  lifeos -r -- --fork-session  Resume, forwarding --fork-session to claude",
)}

NOTE:
  Flags this CLI doesn't know are ignored, not rejected. To hand a native
  Claude Code flag to the underlying \`claude\` process, put it after \`--\`.
`;
}

function cmdHelp() {
  console.log(helpText({
    version: lifeosVersion(),
    mcp: getMcpProfiles().length + getIndividualMcps().length > 0,
    brightData: isMcpConfigured(MCP_SHORTCUTS.bd),
    research: isMcpConfigured(MCP_SHORTCUTS.research),
    wallpaper: isWallpaperConfigured(),
  }));
}

// ============================================================================
// Main
// ============================================================================

async function main() {
  const args = process.argv.slice(2);

  // No args - launch without touching MCP config (use native /mcp commands)
  if (args.length === 0) {
    await cmdLaunch({});
    return;
  }

  // The launcher runs through `bun <this file>`, and bun CONSUMES a `--` that sits
  // immediately after the script path — verified: `-- --fork-session` arrives as
  // ["--fork-session"], while `-r -- --fork-session` keeps its separator. Only
  // that first one is eaten. So a leading dash-flag we don't model is the tail of
  // a separator the runtime swallowed; forwarding it is what the user asked for,
  // and the default branch below would otherwise silently drop it all over again
  // (public issue #1690, @catchingknives).
  const KNOWN_FLAGS = new Set([
    "-m", "--mcp", "-r", "--resume", "-s", "--system-prompt", "-l", "--local",
    "-v", "--version", "-h", "--help", "-p", "-w", "--wallpaper", "--", "--quiet", "--first-prompt-file",
  ]);
  if (args[0].startsWith("-") && !KNOWN_FLAGS.has(args[0])) {
    await cmdLaunch({ passthrough: args });
    return;
  }

  // Parse arguments
  let mcp: string | undefined;
  let resume = false;
  let resumeId: string | undefined;
  let local = false;
  let systemPrompt: string | undefined;
  let command: string | undefined;
  let subCommand: string | undefined;
  let subArg: string | undefined;
  let promptText: string | undefined;
  let wallpaperArgs: string[] = [];
  let doctorArgs: string[] = [];
  let addArgs: string[] = [];
  let uninstallArgs: string[] = [];
  let passthrough: string[] = [];
  let quiet = false;
  let firstPromptFile: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    switch (arg) {
      case "-m":
      case "--mcp":
        const nextArg = args[i + 1];
        // -m with no arg, or -m 0, or -m "" means no MCPs
        if (!nextArg || nextArg.startsWith("-") || nextArg === "0" || nextArg === "") {
          mcp = "none";
          if (nextArg === "0" || nextArg === "") i++;
        } else {
          mcp = args[++i];
        }
        break;
      case "-r":
      case "--resume":
        resume = true;
        // Optional session ID: `lifeos -r <session-id>` resumes that session
        // directly; bare `lifeos -r` opens the interactive picker.
        if (args[i + 1] && !args[i + 1].startsWith("-")) {
          resumeId = args[++i];
        }
        break;
      case "-s":
      case "--system-prompt":
        systemPrompt = args[++i];
        break;
      case "-l":
      case "--local":
        local = true;
        break;
      case "--quiet":
        quiet = true;
        break;
      case "--first-prompt-file":
        firstPromptFile = args[++i];
        break;
      case "-v":
      case "--version":
      case "version":
        command = "version";
        break;
      case "-h":
      case "--help":
      case "help":
        command = "help";
        break;
      case "update":
        command = "update";
        subCommand = args[i + 1] === "claude" ? args[++i] : undefined;
        break;
      case "profiles":
        command = "profiles";
        break;
      case "mcp":
        command = "mcp";
        subCommand = args[++i];
        subArg = args[++i];
        break;
      case "prompt":
      case "-p":
        command = "prompt";
        promptText = args.slice(i + 1).join(" ");
        i = args.length; // Exit loop
        break;
      case "-w":
      case "--wallpaper":
        command = "wallpaper";
        wallpaperArgs = args.slice(i + 1);
        i = args.length; // Exit loop
        break;
      case "doctor":
        command = "doctor";
        doctorArgs = args.slice(i + 1);
        i = args.length; // Exit loop
        break;
      case "add":
        command = "add";
        addArgs = args.slice(i + 1);
        i = args.length;
        break;
      case "uninstall":
        command = "uninstall";
        uninstallArgs = args.slice(i + 1);
        i = args.length;
        break;
      case "--":
        // Everything after a bare `--` is forwarded verbatim to `claude`.
        passthrough = args.slice(i + 1);
        i = args.length; // Exit loop
        break;
      default:
        if (!arg.startsWith("-")) {
          // Might be an unknown command
          error(`Unknown command: ${arg}. Use 'lifeos help' for usage.`);
        }
    }
  }

  // Handle commands
  switch (command) {
    case "version":
      await cmdVersion();
      break;
    case "help":
      cmdHelp();
      break;
    case "update": {
      const extra = process.argv.slice(process.argv.indexOf("update") + 1).filter((a) => a !== "claude");
      if (extra.length) error(`lifeos update takes no options (got: ${extra.join(" ")}). Run 'lifeos update' or 'lifeos update claude'.`);
      if (subCommand === "claude") await cmdUpdateClaude();
      else cmdUpdateLifeos();
    }
      break;
    case "add":
      cmdAdd(addArgs);
      break;
    case "uninstall":
      cmdUninstall(uninstallArgs);
      break;
    case "profiles":
      cmdProfiles();
      break;
    case "mcp":
      if (subCommand === "list") {
        cmdMcpList();
      } else if (subCommand === "set" && subArg) {
        setMcpProfile(subArg);
      } else {
        error("Usage: lifeos mcp list | lifeos mcp set <profile>");
      }
      break;
    case "prompt":
      if (!promptText) {
        error("Usage: lifeos prompt \"your prompt here\"");
      }
      await cmdPrompt(promptText, local);
      break;
    case "wallpaper":
      cmdWallpaper(wallpaperArgs);
      break;
    case "doctor":
      cmdDoctor(doctorArgs);
      break;
    default:
      // Launch with options
      await cmdLaunch({ mcp, resume, resumeId, local, systemPrompt, passthrough, quiet, firstPromptFile });
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
