/**
 * InstallEngine — shared install logic for the LifeOS bare-skill installer.
 *
 * This is a standalone install engine, reshaped for the bare-skill context
 * from the now-retired pre-6.x GUI installer engine (detect logic + types):
 * no web/electron wizard, no separate types module, plus
 * the bare-skill extras the wizard never needed — harness detection (the skill
 * installs into Claude Code / Hermes / Cursor / OpenClaw) and dev-tree refusal
 * (never mutate the author's source repo).
 *
 * All detection here is READ-ONLY and non-destructive. The 7 setup Tools import
 * from this one sibling module (flat 2-level skill structure forbids a lib/ dir).
 */

import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { claudeDirFor } from "./lib/claude-dir";
import { atomicWriteBytes, atomicWriteText, unlinkedPath } from "./lib/atomic-write";
import { assertInstallerPath, copyInstallerFile, installerStat, newSettingsMode, writeInstallerFile } from "./lib/env-expand";
import { dataHomeEditAsk } from "./lib/public-permissions";

// ── Types (inlined — the skill ships without the engine's types.ts) ──

export type Platform = "darwin" | "linux" | "windows";

export interface OsInfo {
  platform: Platform;
  arch: string;
  version: string;
  name: string;
}

export interface ToolInfo {
  installed: boolean;
  version?: string;
  path?: string;
}

export type Harness = "claude-code" | "opencode" | "hermes" | "cursor" | "openclaw" | "unknown";

export interface HarnessInfo {
  name: Harness;
  /** Where this harness loads skills from (absolute), if known. */
  skillsDir?: string;
  /** The config root the harness resolves (e.g. ~/.claude). */
  configRoot?: string;
  /**
   * "detected" = the harness binary was found on PATH; "assumed" = inferred
   * from a config dir alone, or the clean-machine default. The Setup intent
   * must confirm an "assumed" harness with the user before branching (#1448 —
   * a leftover ~/.claude dir sent an OpenCode install down the Claude Code path).
   */
  confidence: "detected" | "assumed";
}

export interface EnvDetection {
  os: OsInfo;
  harness: HarnessInfo;
  /** Has a graphical session (vs headless/SSH) — gates GUI-dependent steps. */
  display: boolean;
  /** Running inside an SSH session. */
  ssh: boolean;
  bun: ToolInfo;
  git: ToolInfo;
  /**
   * A prior LifeOS install is present. Keyed on `<configRoot>/LIFEOS/VERSION`,
   * which only DeployCore writes — settings.json exists on any harness that has
   * ever run, LifeOS or not (public issue #1727, @rpriven).
   */
  existingInstall: boolean;
  /**
   * This IS the author's live source tree — refuse all mutation. Marker: the
   * private maintenance skill only exists in the source repo,
   * never in a public install.
   */
  isDevTree: boolean;
  settingsExists: boolean;
  claudeMdExists: boolean;
  homeDir: string;
  configRoot: string;
  timezone: string;
}

// ── Low-level probes (from engine detect.ts, unchanged) ──

function tryExec(cmd: string): string | null {
  try {
    return execSync(cmd, { timeout: 5000, stdio: ["pipe", "pipe", "pipe"] }).toString().trim();
  } catch {
    return null;
  }
}

export function detectOS(): OsInfo {
  const platform: Platform =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  const arch = process.arch;
  let version = "";
  let name = "";
  if (platform === "darwin") {
    version = tryExec("sw_vers -productVersion") || "";
    name = `macOS ${version}`.trim();
  } else if (platform === "linux") {
    name = tryExec("cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d= -f2 | tr -d '\"'") || "Linux";
    version = tryExec("uname -r") || "";
  } else {
    name = "Windows";
    version = tryExec("ver") || "";
  }
  return { platform, arch, version, name };
}

/**
 * Resolve a binary on PATH. The probes used to run `command -v <name>` through
 * execSync, which is cmd.exe on win32 where `command` is not a built-in, so every
 * tool and harness read as missing on Windows (public issue #2295, @Simonvm9114;
 * public PR #2297, @Simonvm9114). win32 resolves through Bun.which, which reads PATH
 * and PATHEXT, with `where` as the fallback when no Bun global exists. Every other
 * platform keeps the POSIX `command -v` lookup it always had, with the name passed
 * as an argument so it is never part of a shell string. Returns the path or null.
 */
export function findBin(name: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!/^[\w.+-]+$/.test(name)) return null;
  if (platform === "win32") {
    if (typeof Bun !== "undefined") return Bun.which(name) ?? null;
    try {
      const out = execFileSync("where", [name], { timeout: 5000, stdio: ["pipe", "pipe", "pipe"] }).toString();
      return out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync("sh", ["-c", 'command -v "$1"', "sh", name], { timeout: 5000, stdio: ["pipe", "pipe", "pipe"] })
      .toString()
      .trim();
    return out || null;
  } catch {
    return null;
  }
}

export function detectTool(name: string, versionCmd: string): ToolInfo {
  const path = findBin(name);
  if (!path) return { installed: false };
  const out = tryExec(versionCmd);
  const m = out?.match(/(\d+\.\d+[.\d]*)/);
  return { installed: true, version: m?.[1] || out || undefined, path };
}

// ── Harness detection (NEW — bare-skill needs to know where it landed) ──

/**
 * Detect which harness is hosting this install and where it loads skills from.
 * Signal strength (#1448): config dir + harness binary on PATH beats config dir
 * alone beats binary alone — a leftover ~/.claude dir on a machine without the
 * claude CLI must not out-rank a live OpenCode install. Anything short of a
 * binary match is reported as confidence "assumed", never as fact.
 */
export function detectHarness(home: string): HarnessInfo {
  const candidates: Array<{ name: Harness; root: string; skills: string; bin: string }> = [
    { name: "claude-code", root: resolve(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude")), skills: "skills", bin: "claude" },
    { name: "opencode", root: process.env.OPENCODE_CONFIG_DIR || join(home, ".config", "opencode"), skills: "skills", bin: "opencode" },
    { name: "hermes", root: join(home, ".hermes"), skills: "skills", bin: "hermes" },
    { name: "cursor", root: join(home, ".cursor"), skills: "skills", bin: "cursor" },
    { name: "openclaw", root: join(home, ".openclaw"), skills: "skills", bin: "openclaw" },
  ];
  const hasBin = (c: (typeof candidates)[number]) => !!findBin(c.bin);
  const info = (c: (typeof candidates)[number], confidence: HarnessInfo["confidence"]): HarnessInfo => ({
    name: c.name,
    configRoot: c.root,
    skillsDir: join(c.root, c.skills),
    confidence,
  });
  // Explicit override wins outright: the operator has said which harness is
  // running this install, so no confirm is needed (public issue #1937, @mj-deving).
  const override = process.env.LIFEOS_HARNESS?.trim();
  const overridden = override ? candidates.find((c) => c.name === override) : undefined;
  if (overridden) return info(overridden, "detected");
  // A machine with two live harnesses (config dir + binary for both) used to
  // report the first as "detected", which bypassed the Setup confirm and sent
  // the install down the wrong path. More than one qualifier is a guess, so it
  // reports "assumed", and Setup.md step 1 then takes the harness the agent is running in.
  const live = candidates.filter((c) => existsSync(c.root) && hasBin(c));
  if (live.length === 1) return info(live[0], "detected");
  if (live.length > 1) return info(live[0], "assumed");
  for (const c of candidates) {
    if (existsSync(c.root)) return info(c, "assumed");
  }
  for (const c of candidates) {
    if (hasBin(c)) return info(c, "detected");
  }
  // Default assumption when nothing is present yet (a clean machine pre-bootstrap).
  return { name: "claude-code", configRoot: join(home, ".claude"), skillsDir: join(home, ".claude", "skills"), confidence: "assumed" };
}

/**
 * Dev-tree refusal marker. The private maintenance skill exists
 * ONLY in the author's source repo — never in a public install (release tooling
 * strips all `_ALLCAPS` skills). Its presence means "this is the live source;
 * do not mutate." A `.git` remote check is a secondary signal, while the private maintenance marker alone
 * is decisive and cheap.
 */
export function detectDevTree(configRoot: string): boolean {
  return existsSync(join(configRoot, "skills", "_LIFEOS"));
}

// ── Dev-install write guard ──

/**
 * Canonical path of `p` even when it does not exist yet: realpath the deepest
 * existing ancestor (following symlinks, canonical case on darwin), then append
 * the not-yet-created tail. A dangling symlink is followed to where it points.
 */
export function realPathLoose(p: string, depth = 0): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    const rest = (): string[] => [...tail].reverse();
    try {
      return join((realpathSync.native ?? realpathSync)(cur), ...rest());
    } catch { /* missing or dangling — try the symlink, then the parent */ }
    try {
      if (depth < 16 && lstatSync(cur).isSymbolicLink()) {
        return realPathLoose(join(resolve(dirname(cur), readlinkSync(cur)), ...rest()), depth + 1);
      }
    } catch { /* not a symlink / unreadable */ }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.push(basename(cur));
    cur = parent;
  }
}

function isWithin(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

export interface DevWriteViolation {
  /** The write target as the tool spelled it. */
  target: string;
  /** Where that target really lives after resolving symlinks. */
  resolved: string;
  /** The dev install's config root (real path). */
  devRoot: string;
  /** Which protected area of that install the target landed in. */
  via: "config-root" | "user-tree" | "data-home";
}

/**
 * Config roots that might be a maintainer install, even when the tool was
 * pointed somewhere else. A temporary HOME hides ~/.claude from `homedir()`, but
 * the environment (LIFEOS_DIR, CLAUDE_CONFIG_DIR) and the passwd entry
 * (`userInfo().homedir`, which ignores $HOME) still name it.
 */
function devRootCandidates(extra: string[]): string[] {
  const c = [...extra];
  const env = process.env;
  if (env.CLAUDE_CONFIG_DIR) c.push(env.CLAUDE_CONFIG_DIR);
  if (env.LIFEOS_DIR) c.push(env.LIFEOS_DIR, dirname(resolve(env.LIFEOS_DIR)));
  // Every home the OS or the environment names, in the same order as before. This is a deny-side
  // guard on the maintainer's HOME profile, so it deliberately does not follow CLAUDE_CONFIG_DIR here.
  const homes: string[] = [];
  if (env.HOME) homes.push(env.HOME);
  try { homes.push(homedir()); } catch { /* no home */ }
  try { homes.push(userInfo().homedir); } catch { /* no passwd entry */ }
  for (const h of homes) c.push(join(h, ".claude"));
  return c;
}

/**
 * Generalised dev-install test. A path is protected when, after `realpath`, it
 * is inside (a) a config root containing `skills/_LIFEOS`, (b) that root's
 * `LIFEOS/USER` (or `LIFEOS/MEMORY`) link target wherever it really lives, or
 * (c) the data home holding that USER target (`<configDir>`). Checking the
 * resolved WRITE TARGETS, not only the config root, is the point: a clean temp
 * root plus LIFEOS_CONFIG_DIR at the maintainer's data home used to pass.
 *
 * Returns the first violation, or null when every target is clear.
 */
export function findDevWriteViolation(targets: string[], extraRoots: string[] = []): DevWriteViolation | null {
  const seen = new Set<string>();
  const protectedAreas: Array<{ path: string; devRoot: string; via: DevWriteViolation["via"] }> = [];
  for (const cand of devRootCandidates(extraRoots)) {
    const root = realPathLoose(cand);
    if (seen.has(root) || !detectDevTree(root)) continue;
    seen.add(root);
    protectedAreas.push({ path: root, devRoot: root, via: "config-root" });
    for (const link of ["USER", "MEMORY"]) {
      const real = realPathLoose(join(root, "LIFEOS", link));
      if (!isWithin(real, root)) {
        protectedAreas.push({ path: real, devRoot: root, via: "user-tree" });
        // The data home is the directory that holds the USER tree (~/.config/LIFEOS).
        const home = basename(real) === "USER" ? dirname(real) : basename(dirname(real)) === "USER" ? dirname(dirname(real)) : null;
        if (home && home !== dirname(home)) protectedAreas.push({ path: home, devRoot: root, via: "data-home" });
      }
    }
  }
  for (const target of targets) {
    const resolved = realPathLoose(target);
    for (const area of protectedAreas) {
      if (isWithin(resolved, area.path)) return { target, resolved, devRoot: area.devRoot, via: area.via };
    }
  }
  return null;
}

/**
 * Entry point for every writing install tool. Exits 2 with a `dev-tree` refusal
 * when any write target resolves inside a maintainer install; `allowDev` is the
 * explicit sandbox override. The tool's config root is always a candidate dev
 * root and a target, so the old `detectDevTree(configRoot)` refusal is subsumed.
 */
export function refuseDevInstallWrites(configRoot: string, writeTargets: string[], allowDev: boolean): void {
  if (allowDev) return;
  const v = findDevWriteViolation([configRoot, ...writeTargets], [configRoot]);
  if (!v) return;
  console.log(JSON.stringify({
    ok: false,
    refused: "dev-tree",
    detail: `${v.target} resolves to ${v.resolved}, inside the LifeOS dev install at ${v.devRoot} (${v.via}; a source tree, dev-tree marker present) — refusing to write. Point --config-root/--config-dir (or LIFEOS_CONFIG_DIR/LIFEOS_DIR) at a clean location, or use --allow-dev only in a sandbox.`,
    target: v.target,
    resolved: v.resolved,
    devRoot: v.devRoot,
  }, null, 2));
  process.exit(2);
}

// ── Composite env detection (the DetectEnv Tool payload) ──

export function detectEnv(): EnvDetection {
  const home = homedir();
  const os = detectOS();
  const harness = detectHarness(home);
  const configRoot = harness.configRoot || join(home, ".claude");
  const settingsPath = join(configRoot, "settings.json");
  const claudeMdPath = join(configRoot, "CLAUDE.md");
  const ssh = !!(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT);
  // GUI session: macOS always has one locally; Linux needs DISPLAY/WAYLAND and not pure-SSH.
  const display =
    os.platform === "darwin" ? !ssh : !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) && !ssh;

  return {
    os,
    harness,
    display,
    ssh,
    bun: detectTool("bun", "bun --version"),
    git: detectTool("git", "git --version"),
    // public issue #1727, @rpriven — LifeOS-specific marker, not settings.json.
    existingInstall: existsSync(join(configRoot, "LIFEOS", "VERSION")),
    isDevTree: detectDevTree(configRoot),
    settingsExists: existsSync(settingsPath),
    claudeMdExists: existsSync(claudeMdPath),
    homeDir: home,
    configRoot,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

// ── Existing-content + API-key scan (from engine detect.ts, inlined types) ──

type ApiKeyProvider = "elevenLabs" | "anthropic" | "openai" | "google" | "perplexity";
export type ApiKeyScan = Partial<Record<ApiKeyProvider, { name: string; path: string }>>;

/** Discover assignments in shell and config files. Only the key name and source path leave the scan. */
export function scanApiKeys(home: string, configDir: string): ApiKeyScan {
  const candidates = [
    join(home, ".zshenv"),
    join(home, ".zshrc"),
    join(home, ".zprofile"),
    join(home, ".bashrc"),
    join(home, ".bash_profile"),
    join(home, ".profile"),
    join(configDir, ".env"),
    join(configDir, "credentials.env"),
    join(home, ".config", "LIFEOS", ".env"),
  ];
  const patterns: Array<[ApiKeyProvider, RegExp]> = [
    ["elevenLabs", /(?:^|\n)[ \t]*(?:export[ \t]+)?(ELEVENLABS_API_KEY)[ \t]*=[ \t]*["']?([^"'\s#]+)/],
    ["anthropic", /(?:^|\n)[ \t]*(?:export[ \t]+)?(ANTHROPIC_API_KEY)[ \t]*=[ \t]*["']?([^"'\s#]+)/],
    ["openai", /(?:^|\n)[ \t]*(?:export[ \t]+)?(OPENAI_API_KEY)[ \t]*=[ \t]*["']?([^"'\s#]+)/],
    ["google", /(?:^|\n)[ \t]*(?:export[ \t]+)?(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_API_KEY)[ \t]*=[ \t]*["']?([^"'\s#]+)/],
    ["perplexity", /(?:^|\n)[ \t]*(?:export[ \t]+)?(PERPLEXITY_API_KEY)[ \t]*=[ \t]*["']?([^"'\s#]+)/],
  ];
  const placeholder = /^(your-key-here|sk-xxxxxxxx|xxxxx|REPLACE_ME|TODO)/i;
  const found: ApiKeyScan = {};
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    let content: string;
    try {
      content = readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    for (const [provider, regex] of patterns) {
      if (found[provider]) continue;
      const m = content.match(regex);
      if (!m) continue;
      const [, name, value] = m;
      if (value.startsWith("$")) continue;
      if (placeholder.test(value)) continue;
      if (value.length < 12) continue;
      found[provider] = { name, path: file };
    }
  }
  return found;
}

function fileExists(root: string, rel: string): boolean {
  return existsSync(join(root, rel));
}

export interface ExistingUserContent {
  telosPresent: boolean;
  identityPresent: boolean;
  contactsPresent: boolean;
  projectsPresent: boolean;
  /** True if the user config tree already holds real (non-template) content. */
  populated: boolean;
}

/**
 * Read-only scan of a user config tree for already-present content, so setup
 * can branch on "populated tree" vs "fresh scaffold" without overwriting.
 */
export function detectExistingUserContent(lifeosUserDir: string): ExistingUserContent {
  // Covers both the current single-file schema (TELOS/TELOS.md) and the legacy
  // split layout (TELOS/MISSION.md, TELOS/GOALS.md).
  const telosPresent =
    fileExists(lifeosUserDir, "TELOS/TELOS.md") ||
    fileExists(lifeosUserDir, "TELOS/MISSION.md") ||
    fileExists(lifeosUserDir, "TELOS/GOALS.md");
  const identityPresent =
    fileExists(lifeosUserDir, "PRINCIPAL/PRINCIPAL_IDENTITY.md") ||
    fileExists(lifeosUserDir, "PRINCIPAL_IDENTITY.md") ||
    fileExists(lifeosUserDir, "DIGITAL_ASSISTANT/DA_IDENTITY.md");
  const contactsPresent = fileExists(lifeosUserDir, "CONTACTS.md");
  const projectsPresent = fileExists(lifeosUserDir, "PROJECTS.md");
  return {
    telosPresent,
    identityPresent,
    contactsPresent,
    projectsPresent,
    populated: telosPresent || identityPresent,
  };
}

// ── Settings.json hook inspection (read-only; InstallHooks does the writes) ──

export interface SettingsHookScan {
  exists: boolean;
  hookEventCount: number;
  hookEntryCount: number;
}

/**
 * Read-only count of existing hooks in a harness settings.json, so ScanConflicts
 * can report what's already wired before InstallHooks proposes a merge.
 */
export function scanSettingsHooks(settingsPath: string): SettingsHookScan {
  if (!existsSync(settingsPath)) return { exists: false, hookEventCount: 0, hookEntryCount: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
  } catch {
    return { exists: true, hookEventCount: 0, hookEntryCount: 0 };
  }
  if (typeof parsed !== "object" || parsed === null) return { exists: true, hookEventCount: 0, hookEntryCount: 0 };
  const hooks = (parsed as Record<string, unknown>).hooks;
  if (typeof hooks !== "object" || hooks === null) return { exists: true, hookEventCount: 0, hookEntryCount: 0 };
  const events = Object.keys(hooks as Record<string, unknown>);
  let entries = 0;
  for (const ev of events) {
    const bucket = (hooks as Record<string, unknown>)[ev];
    if (Array.isArray(bucket)) entries += bucket.length;
  }
  return { exists: true, hookEventCount: events.length, hookEntryCount: entries };
}

// ════════════════════════════════════════════════════════════════════
//  Mutating helpers (used by ScaffoldUser / LinkUser /
//  InstallHooks). Each is purpose-built for the bare-skill installer but
//  follows the proven logic from the legacy engine actions.ts.
// ════════════════════════════════════════════════════════════════════

import { constants, copyFileSync, cpSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";

// Extended 2026-07-25 (Forge finding, v7.15.0 re-audit). The set stopped at .ts,
// so every Pulse component and the built Next bundle were invisible to
// substitution — a fresh install shipped a dashboard rendering
// `desc="scored against TELOS — is this good for what {{PRINCIPAL_NAME}} is
// actually doing?"` to the user, both in src and in the served
// out/_next/static chunk. .css carries them too (placeholders in CSS content strings).
const TEMPLATE_EXTENSIONS = new Set([
  ".md", ".json", ".txt", ".ts", ".toml", ".yaml", ".yml", ".sh",
  ".tsx", ".jsx", ".js", ".css",
]);
const SKIP_DIRS = new Set(["node_modules", ".git", "MEMORY"]);

/**
 * Directory skip shared by BOTH template walkers (`substituteTree` and
 * `checkSurvivingPlaceholders`). If it lives in only one walker the two
 * disagree about what they traverse — the checker reports "surviving
 * placeholders" in files substitution deliberately skips, and the gate reads
 * as broken substitution (public issues #1852, @DRAZY; #1874, @GRyndStone).
 * Anything skipped here is skipped by both, which is the property that makes
 * the substitute → verify pair a closed loop.
 *
 * Three classes:
 *  - SKIP_DIRS (node_modules, .git, MEMORY — user state, never templatized);
 *  - the redistribution payload `skills/LifeOS/install/`, whose ~121 template
 *    files must stay generic for the NEXT install (public issue #1828,
 *    @Piroshki, root cause @DRAZY);
 *  - the install skill's own machinery `skills/LifeOS/{Tools,Intents}`, so the
 *    engine can never rewrite the IDENTITY_PLACEHOLDERS table it verifies
 *    against, or the Setup.md prose that documents the tokens.
 */
function shouldSkipDir(dir: string, entryName: string): boolean {
  if (SKIP_DIRS.has(entryName)) return true;
  if (!dir.endsWith(join("skills", "LifeOS"))) return false;
  return entryName === "install" || entryName === "Tools" || entryName === "Intents";
}

/**
 * Extension of a path's BASENAME, lowercased; "" when there is none.
 *
 * Was `filePath.slice(filePath.lastIndexOf("."))`, which searches the whole path:
 * for `~/.claude/skills/Fabric/Patterns/raycast/yt` that returns
 * ".claude/skills/Fabric/Patterns/raycast/yt" — the dot in `.claude`. Harmless by
 * accident (no such key in the set, so extension-less files were skipped), but it
 * would have mis-typed any file under a dotted directory the moment the set grew.
 */
function fileExtension(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

export function isIdentityTemplate(file: string): boolean {
  return TEMPLATE_EXTENSIONS.has(fileExtension(file));
}

/**
 * Recursive, additive copy. Copies only files/dirs absent at dst —
 * NEVER overwrites a populated target. Returns count + any failures. (Ported
 * from engine actions.ts copyMissing.)
 */
// Copies keep their source timestamps, so Cortex does not date every MEMORY entry to the update day (public issue #2556, @Patrickraveaux).
export function copyMissing(src: string, dst: string, boundary = dirname(resolve(dst))): { copied: number; failures: string[] } {
  const failures: string[] = [];
  let copied = 0;
  const walk = (s: string, d: string): void => {
    try {
      const source = lstatSync(s, { throwIfNoEntry: false });
      if (!source?.isFile() && !source?.isDirectory()) return;
      const target = unlinkedPath(boundary, d, true);
      const existing = lstatSync(target, { throwIfNoEntry: false });
      if (source.isFile()) {
        if (existing) return;
        const mode = newSettingsMode(target);
        if (mode === undefined) copyFileSync(s, target, constants.COPYFILE_EXCL);
        else writeFileSync(target, readFileSync(s), { flag: "wx", mode });
        utimesSync(target, source.atime, source.mtime);
        copied++;
        return;
      }
      if (!existing) mkdirSync(target);
      else if (!existing.isDirectory()) throw new Error(`not a directory: ${target}`);
      for (const entry of readdirSync(s, { withFileTypes: true })) {
        if (!SKIP_DIRS.has(entry.name) && (entry.isDirectory() || entry.isFile())) walk(join(s, entry.name), join(d, entry.name));
      }
    } catch (err) {
      failures.push(`${s} → ${d}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (!existsSync(src)) return { copied, failures };
  try {
    if (!existsSync(boundary)) mkdirSync(boundary, { recursive: true });
  } catch (err) {
    return { copied, failures: [`create ${boundary}: ${String(err)}`] };
  }
  walk(src, dst);
  return { copied, failures };
}

export interface TemplateVars {
  [placeholder: string]: string;
}

type TomlTable = Record<string, unknown>;
const table = (value: unknown): TomlTable => value && typeof value === "object" && !Array.isArray(value) ? value as TomlTable : {};
const stringValue = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;

export interface IdentityVars {
  vars: TemplateVars;
  configPath: string;
  /** Required tokens with no value at all (config absent, or the key absent or empty). */
  missing: string[];
  /** Required tokens whose value is still the shipped scaffold name: the Interview has not run yet. */
  pending: string[];
}

/**
 * The tokens every install must render before it is identity-correct. Each one has a
 * value the Interview always captures (or the payload always ships). The voice ids are
 * deliberately NOT here: a no-key install or a declined voice leaves them
 * unset, and a required-but-optional token used to block the whole substitution pass.
 */
export const REQUIRED_IDENTITY_TOKENS: readonly string[] = [
  "LIFEOS_VERSION", "PRINCIPAL_NAME", "PRINCIPAL_FULL_NAME", "DA_NAME", "DA_FULL_NAME",
].map((n) => "{{" + n + "}}");

/**
 * The names the shipped LIFEOS_CONFIG.toml scaffold carries before the Interview runs.
 * Mirrors the name entries of `SCAFFOLD_SENTINELS` in hooks/lib/identity.ts (this skill
 * runs before hooks/ exists, so it cannot import it; a test holds the two in step).
 * Keep scaffold sentinels unrendered so the interview can fill the name later.
 */
export const SCAFFOLD_NAMES: ReadonlySet<string> = new Set(["Your Name", "Aria"]);

/**
 * Resolve the identity placeholders from this install's own config — the same
 * source the Interview writes and Setup step 9(d) substitutes from. Returns the
 * unresolved REQUIRED keys in `missing` so the caller can refuse to substitute
 * (and say so loudly) rather than baking an empty string into the tree.
 * Use the name when `full_name` is empty so upgrades can still render the identity.
 */
function validateIdentityValue(key: string, value: string | undefined, voice = false): string | undefined {
  if (value && ([...value].length > 80 || /[\p{Cc}\u2028\u2029]/u.test(value) || (voice && !/^[A-Za-z0-9_-]{1,64}$/.test(value)))) {
    throw new Error(`invalid identity value for ${key}`);
  }
  return value;
}

export function resolveIdentityVars(configRoot: string, payloadInstall: string, explicitConfigPath?: string): IdentityVars {
  const configPath = explicitConfigPath
    || process.env.LIFEOS_CONFIG_PATH
    || join(configRoot, "LIFEOS", "USER", "CONFIG", "LIFEOS_CONFIG.toml");
  const vars: TemplateVars = {};
  const missing: string[] = [];
  const pending: string[] = [];

  const versionSrc = join(payloadInstall, "LIFEOS", "VERSION");
  if (existsSync(versionSrc)) {
    let version: string | undefined;
    try { version = readFileSync(versionSrc, "utf8").trim(); } catch { /* reported via missing below */ }
    if (version) vars["{{LIFEOS_VERSION}}"] = validateIdentityValue("LIFEOS_VERSION", version)!;
  }
  if (!vars["{{LIFEOS_VERSION}}"]) missing.push("{{LIFEOS_VERSION}}");

  let toml: TomlTable;
  try {
    toml = table(Bun.TOML.parse(readFileSync(configPath, "utf8")));
  } catch {
    return { vars, configPath, missing: [...missing, "{{PRINCIPAL_NAME}}", "{{PRINCIPAL_FULL_NAME}}", "{{DA_NAME}}", "{{DA_FULL_NAME}}"], pending };
  }

  const set = (token: string, value: string | undefined): void => {
    const required = REQUIRED_IDENTITY_TOKENS.includes(token);
    if (value && SCAFFOLD_NAMES.has(value.trim())) { if (required) pending.push(token); }
    else if (value) vars[token] = value;
    else if (required) missing.push(token);
  };
  const principalTable = table(toml.principal);
  const daTable = table(toml.da);
  const voices = table(daTable.voices);
  const principal = validateIdentityValue("principal.name", stringValue(principalTable.name));
  const da = validateIdentityValue("da.name", stringValue(daTable.name));
  const fullNameKey = daTable.full_name == null ? "fullName" : "full_name";
  set("{{PRINCIPAL_NAME}}", principal);
  set("{{PRINCIPAL_FULL_NAME}}", validateIdentityValue("principal.full_name", stringValue(principalTable.full_name)) || principal);
  set("{{DA_NAME}}", da);
  set("{{DA_FULL_NAME}}", validateIdentityValue(`da.${fullNameKey}`, stringValue(daTable[fullNameKey])) || da);
  for (const [slot, token] of [["main", "{{PRIMARY_VOICE_ID}}"], ["secondary", "{{SECONDARY_VOICE_ID}}"]]) {
    const voice = table(voices[slot]);
    const key = voice.voice_id == null ? "voiceId" : "voice_id";
    set(token, validateIdentityValue(`da.voices.${slot}.${key}`, stringValue(voice[key]), true));
  }
  // An unrendered timezone token is left to substituteTree, which fills it from the machine.
  const tz = validateIdentityValue("principal.timezone", stringValue(principalTable.timezone));
  if (tz && !tz.includes("{")) vars["{{TIMEZONE}}"] = tz;
  return { vars, configPath, missing, pending };
}

/**
 * Walk a tree and replace `{{PLACEHOLDER}}` tokens in template-extension files.
 * Atomic per-file (tmp + rename). Directory skips are `shouldSkipDir` — the same
 * set `checkSurvivingPlaceholders` uses, so substitution and verification always
 * traverse identically. `opts.dryRun` counts what would change and writes nothing.
 * (Simplified from engine actions.ts substituteTemplates.)
 */
/** Both walkers follow the explicit USER link and keep all other links within the tree being walked. */
function templateLinks(rootDir: string): { user: string; target: (path: string) => { real: string; directory: boolean } | undefined } {
  const root = realOr(rootDir);
  const user = resolve(rootDir, ...(basename(resolve(rootDir)) === "LIFEOS" ? ["USER"] : ["LIFEOS", "USER"]));
  const userReal = realOr(user);
  return { user, target(path) {
    try {
      const real = realpathSync(path);
      const stat = statSync(real);
      const directory = stat.isDirectory();
      if (!directory && !stat.isFile()) return undefined;
      const logical = resolve(path);
      const inUser = isWithin(logical, user);
      if (logical === user && directory) return { real, directory };
      if (!inUser && isWithin(real, userReal)) return undefined;
      if (isWithin(real, inUser ? userReal : root)) return { real, directory };
    } catch { /* missing or dangling link */ }
    return undefined;
  } };
}

/**
 * A symlink supplied as the render root must resolve within its own parent.
 * This also lets a linked CLAUDE.md be treated as a file (public issue #2759, @ptsnac).
 */
function rootKind(rootDir: string): "file" | "dir" | "skip" {
  if (!existsSync(rootDir)) return "dir"; // a missing or dangling root: the walk returns at once
  const st = lstatSync(rootDir);
  if (st.isFile()) return "file";
  if (!st.isSymbolicLink()) return st.isDirectory() ? "dir" : "skip";
  const real = realpathSync(rootDir);
  if (!isWithin(real, realOr(dirname(resolve(rootDir))))) return "skip";
  const target = statSync(real);
  return target.isDirectory() ? "dir" : target.isFile() ? "file" : "skip";
}

// ── Identity render manifest (public issue #2424, @udeepji) ──
// Every value the render writes is recorded as (file, token, offset, length, sha256 of the value), so the config
// root's pre-commit leak scan (LIFEOS/TOOLS/githooks/StagedLeakScan.ts, which reads this file on its own) can
// subtract a derived-hash hit only where the bytes at that exact offset are still the value the render wrote.
// An absent, unreadable or foreign manifest is empty, and an empty manifest exempts nothing.
/** Config-root-relative path of the manifest; StagedLeakScan.ts carries the same string (a test holds them in step). */
export const RENDER_MANIFEST_REL = "LIFEOS/USER/CONFIG/identity-render-manifest.json";
/** Offsets and lengths are UTF-16 code units of the file's UTF-8-decoded text, as `readFileSync(p, "utf-8")` returns it. */
export interface RenderSpan { token: string; offset: number; length: number; sha256: string }
export interface RenderManifest { root: string; files: Map<string, RenderSpan[]> }

const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const realOr = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

/** Check every recorded substitution and all literal text against a shipped template. */
export function matchesRecordedIdentityRender(source: Buffer, target: Buffer, spans: RenderSpan[] | undefined): boolean {
  if (!spans?.length || !spans.every((span) => span && typeof span.token === "string" && /^[A-Z0-9_]+$/.test(span.token)
    && Number.isSafeInteger(span.offset) && span.offset >= 0 && Number.isSafeInteger(span.length) && span.length > 0)) return false;
  const before = source.toString("utf8");
  const after = target.toString("utf8");
  if (!source.equals(Buffer.from(before)) || !target.equals(Buffer.from(after))) return false;
  let originalEnd = 0;
  let renderedEnd = 0;
  for (const { token, offset, length, sha256 } of [...spans].sort((a, b) => a.offset - b.offset)) {
    const value = after.slice(offset, offset + length);
    if (offset < renderedEnd || value.length !== length || sha256Hex(value) !== sha256) return false;
    const literal = after.slice(renderedEnd, offset);
    if (!before.startsWith(literal, originalEnd)) return false;
    const at = originalEnd + literal.length;
    const modern = `{{${token}}}`;
    const spelling = [modern, ...Object.keys(DOTTED_TOKENS).filter((key) => DOTTED_TOKENS[key] === modern)]
      .find((key) => before.startsWith(key, at));
    if (!spelling) return false;
    originalEnd = at + spelling.length;
    renderedEnd = offset + length;
  }
  return before.slice(originalEnd) === after.slice(renderedEnd);
}

/** The manifest key of a rendered file: its path relative to the config root (lexical or real), or null outside it. */
export function renderManifestKey(root: string, filePath: string): string | null {
  for (const r of [resolve(root), realOr(root)]) {
    for (const f of [resolve(filePath), realOr(filePath)]) {
      const rel = relative(r, f);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
    }
  }
  return null;
}

export function loadRenderManifest(configRoot: string): RenderManifest {
  const root = realOr(configRoot);
  const files = new Map<string, RenderSpan[]>();
  try {
    const raw = JSON.parse(readFileSync(renderManifestPath(configRoot), "utf-8")) as { version?: unknown; configRoot?: unknown; files?: unknown };
    // Another root's manifest (a copied USER tree) records nothing true about this one.
    if (raw.version === 1 && raw.configRoot === root && raw.files && typeof raw.files === "object") {
      for (const [rel, spans] of Object.entries(raw.files as Record<string, unknown>)) {
        if (Array.isArray(spans)) files.set(rel, spans as RenderSpan[]);
      }
    }
  } catch { /* absent or unreadable: an empty manifest exempts nothing */ }
  return { root, files };
}

function renderManifestPath(configRoot: string, createParents = false): string {
  const userRoot = join(configRoot, "LIFEOS", "USER");
  unlinkedPath(configRoot, dirname(userRoot));
  return unlinkedPath(existsSync(userRoot) ? userRoot : configRoot, join(configRoot, RENDER_MANIFEST_REL), createParents);
}

export function saveRenderManifest(configRoot: string, m: RenderManifest): void {
  const files: Record<string, RenderSpan[]> = {};
  for (const [rel, spans] of [...m.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (spans.length === 0) continue;
    if (rel.startsWith("..") || isAbsolute(rel) || rel.includes("\\")) throw new Error(`InvariantViolation: render manifest key leaves the config root: ${rel}`);
    for (const s of spans) {
      if (!/^[A-Z0-9_]+$/.test(s.token) || !Number.isInteger(s.offset) || s.offset < 0 || !Number.isInteger(s.length) || s.length <= 0 || !/^[0-9a-f]{64}$/.test(s.sha256)) {
        throw new Error(`InvariantViolation: malformed render manifest span in ${rel}`);
      }
    }
    files[rel] = spans;
  }
  atomicWriteText(renderManifestPath(configRoot, true), JSON.stringify({ version: 1, configRoot: m.root, files }, null, 1) + "\n");
}

export const DOTTED_TOKENS: Readonly<Record<string, string>> = {
  "{PRINCIPAL.NAME}": "{{PRINCIPAL_NAME}}", "{PRINCIPAL.FULL_NAME}": "{{PRINCIPAL_FULL_NAME}}",
  "{DA_IDENTITY.NAME}": "{{DA_NAME}}", "{DA_IDENTITY.FULL_NAME}": "{{DA_FULL_NAME}}",
  "{DA_IDENTITY.DISPLAY_NAME}": "{{DA_NAME}}", "{DA_IDENTITY.VOICEID}": "{{PRIMARY_VOICE_ID}}",
};
const RENDER_TOKEN = /\{\{[A-Z0-9_]+\}\}|\{(?:PRINCIPAL|DA_IDENTITY)\.[A-Z_]+\}/g;
const SCRIPT_LOADERS = { ".js": "js", ".ts": "ts", ".jsx": "jsx", ".tsx": "tsx" } as const;

/** JSX decodes entities in text and attribute values, while JavaScript strings leave the entity literal. */
function jsxTextOffsets(ext: ".tsx" | ".jsx", source: string, file: string): Set<number> {
  const probe = source.replace(RENDER_TOKEN, (_token, offset: number) => `__lifeosIdentity${offset}_&lt;__`);
  if (probe === source) return new Set();
  try {
    const compiled = new Bun.Transpiler({ loader: SCRIPT_LOADERS[ext] }).transformSync(probe);
    return new Set(Array.from(compiled.matchAll(/__lifeosIdentity(\d+)_<__/g), (match) => Number(match[1])));
  } catch {
    throw new Error(`identity substitution cannot determine JSX context in ${file}`);
  }
}

function escapeIdentityValue(ext: string, value: string, text: string, offset: number): string {
  const jsonString = () => JSON.stringify(value).slice(1, -1);
  switch (ext) {
    case ".json": return jsonString();
    case ".toml": return jsonString().replace(/\x7f/g, "\\u007f");
    case ".js": case ".ts": case ".jsx": case ".tsx":
      // Unicode escapes have the same cooked value in all three JS string delimiters.
      return value.replace(/['"`\\${}\x00-\x1f\u2028\u2029]|\*(?=\/)|^\//g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    case ".sh": return shellQuoteRoot(value, quoteStateAt(text, offset));
    case ".css": return value.replace(/["'\\\x00-\x1f]/g, (c) => "\\" + c.charCodeAt(0).toString(16) + " ");
    default: return value;
  }
}

/** Compare the parsed values as well as syntax, so a replacement cannot introduce keys or change a scalar's type. */
function renderedData(value: unknown, replacement: (token: string) => string): unknown {
  if (typeof value === "string") return value.replace(RENDER_TOKEN, replacement);
  if (Array.isArray(value)) return value.map((item) => renderedData(item, replacement));
  if (value && typeof value === "object" && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    const entries = Object.entries(value);
    const rendered = Object.fromEntries(entries.map(([key, item]) => [key.replace(RENDER_TOKEN, replacement), renderedData(item, replacement)]));
    if (Object.keys(rendered).length !== entries.length) throw new Error("identity substitution would duplicate a data key");
    return rendered;
  }
  return value;
}

/** Render the original tokens once and keep manifest offsets in the same UTF-16 coordinates as the output. */
export function renderTemplateText(file: string, before: string, vars: TemplateVars, previous: RenderSpan[] = []): { text: string; spans: RenderSpan[]; applied: number } {
  const ext = fileExtension(file);
  const spans: RenderSpan[] = [];
  const preserved = previous.filter((span) => sha256Hex(before.slice(span.offset, span.offset + span.length)) === span.sha256);
  let delta = 0;
  let applied = 0;
  const valueFor = (token: string): string | undefined => token === "{{TIMEZONE}}"
    ? vars[token] || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
    : vars[token];
  const jsx = ext === ".tsx" || ext === ".jsx" ? jsxTextOffsets(ext, before, file) : undefined;
  const text = before.replace(RENDER_TOKEN, (needle: string, offset: number) => {
    const token = DOTTED_TOKENS[needle] ?? needle;
    const value = valueFor(token);
    if (value === undefined) return needle;
    const escaped = jsx?.has(offset)
      ? Bun.escapeHTML(value).replaceAll("{", "&#123;").replaceAll("}", "&#125;")
      : escapeIdentityValue(ext, value, before, offset);
    for (const span of preserved) {
      if (span.offset >= offset + needle.length) continue;
      if (span.offset + span.length <= offset) spans.push({ ...span, offset: span.offset + delta });
    }
    for (let i = preserved.length - 1; i >= 0; i--) {
      if (preserved[i]!.offset < offset + needle.length) preserved.splice(i, 1);
    }
    if (escaped.length) spans.push({ token: token.slice(2, -2), offset: offset + delta, length: escaped.length, sha256: sha256Hex(escaped) });
    delta += escaped.length - needle.length;
    applied++;
    return escaped;
  });
  spans.push(...preserved.map((span) => ({ ...span, offset: span.offset + delta })));
  if (text !== before) {
    try {
      const parse = ext === ".json" ? JSON.parse : ext === ".toml" ? Bun.TOML.parse : ext === ".yaml" || ext === ".yml" ? Bun.YAML.parse : undefined;
      if (parse) {
        const expected = renderedData(parse(before), (needle) => valueFor(DOTTED_TOKENS[needle] ?? needle) ?? needle);
        if (!isDeepStrictEqual(parse(text), expected)) throw new Error("identity substitution changed the data structure");
      } else if (Object.hasOwn(SCRIPT_LOADERS, ext)) {
        new Bun.Transpiler({ loader: SCRIPT_LOADERS[ext as keyof typeof SCRIPT_LOADERS] }).transformSync(text);
      }
    } catch {
      throw new Error(`identity substitution produced invalid ${ext} syntax or altered its data structure in ${file}`);
    }
  }
  return { text, spans, applied };
}

export function substituteTree(rootDir: string, vars: TemplateVars, opts: {
  dryRun?: boolean;
  includeFile?: (file: string) => boolean;
  /** The profile whose real boundary encloses this render root. */
  configRoot?: string;
  /**
   * When given (and not a dry run), every value written is recorded in this manifest, and the spans already
   * recorded for a file are carried through the new render. The caller loads and saves it. Public issue #2424, @udeepji.
   */
  manifest?: RenderManifest;
  /**
   * The shipped USER scaffold (`install/USER`). When given, a file under the `LIFEOS/USER` link is
   * rendered only if the same relative path exists in this directory; every other USER file is the
   * user's own and stays byte-identical, tokens and all. A missing directory renders no USER file.
   * Omitted: the whole USER link renders (legacy). Public issue #2417, @pybe.
   */
  userScaffoldDir?: string;
} = {}): { scanned: number; modified: number; applied: number } {
  if (opts.configRoot && !insideRenderProfile(rootDir, opts.configRoot)) return { scanned: 0, modified: 0, applied: 0 };
  let scanned = 0;
  let modified = 0;
  let applied = 0;
  // Set while the walk is inside the USER link: the root a file's scaffold path is measured from.
  let userRoot: string | null = null;
  const isScaffoldFile = (filePath: string): boolean => {
    if (userRoot === null || opts.userScaffoldDir === undefined) return true;
    const rel = relative(userRoot, filePath);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
    try { return statSync(join(opts.userScaffoldDir, rel)).isFile(); } catch { return false; }
  };
  const processFile = (filePath: string): void => {
    if (!isIdentityTemplate(filePath)) return;
    if (!isScaffoldFile(filePath)) return;
    if (opts.includeFile && !opts.includeFile(filePath)) return;
    scanned++;
    const before = readFileSync(filePath, "utf-8");
    const key = opts.manifest ? renderManifestKey(opts.manifest.root, filePath) : null;
    const { text: after, spans, applied: count } = renderTemplateText(filePath, before, vars, key === null ? [] : opts.manifest!.files.get(key));
    applied += count;
    if (after !== before && opts.dryRun) { modified++; return; }
    if (after !== before) {
      // Preserve the original mode: writeFileSync creates the tmp at umask
      // default (0644) and renameSync replaces the inode, so without this every
      // substituted hook lost its exec bit — 10 wired hooks silently dead on a
      // fresh install (public issue #1803, @mark-219).
      atomicWriteText(filePath, after);
      modified++;
    }
    // Written or not, the file's entry is now exactly the spans whose bytes hold their value (stale ones drop).
    if (key !== null && !opts.dryRun) opts.manifest!.files.set(key, spans);
  };
  // LinkUser makes <configRoot>/LIFEOS/USER a symlink before this pass runs, and a Dirent
  // reports a symlink as neither file nor directory, so the USER scaffold (and its
  // {{TIMEZONE}}) was never visited (round-6 in-family audit). Symlinked directories are
  // followed once each, by real path, so a cycle cannot loop. A followed link must stay inside the walked root or
  // inside that one sanctioned cross-root link (LIFEOS/USER, or USER when the root is LIFEOS/): a link whose real path
  // leaves them points at another profile, a checkout or a system file, and rendering it would write there.
  const seen = new Set<string>();
  const links = templateLinks(rootDir);
  const descend = (child: string): void => {
    const entering = resolve(child) === links.user;
    if (entering) userRoot = child;
    try { walk(child); } finally { if (entering) userRoot = null; }
  };
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (shouldSkipDir(dir, entry.name)) continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) descend(child);
      else if (entry.isFile()) processFile(child);
      else if (entry.isSymbolicLink()) {
        const target = links.target(child);
        if (!target) continue;
        if (!target.directory) processFile(child);
        else if (!seen.has(target.real)) { seen.add(target.real); descend(child); }
      }
    }
  };
  const kind = rootKind(rootDir);
  // By real path, so rendering a linked root writes its target and leaves the link in place.
  if (kind === "file") processFile(realpathSync(rootDir));
  else if (kind === "dir") walk(rootDir);
  return { scanned, modified, applied };
}

export function insideRenderProfile(path: string, configRoot: string): boolean {
  return isWithin(realPathLoose(path), realPathLoose(configRoot));
}

/**
 * Identity placeholders the release sanitizer emits and `substituteTree` is
 * expected to fill. Scoped deliberately: the payload legitimately contains other
 * `{{TOKEN}}` forms (Art's thumbnail templating, Fabric pattern bodies, prose
 * about placeholders), so a blanket `{{[A-Z_]+}}` sweep is noise, not a signal.
 */
// Built at runtime so the literal `{{TOKEN}}` form never appears in this file:
// a substitution pass that reaches it (a file-shaped root, a walker without the
// skip list) would otherwise rewrite the very table the gate verifies against.
// ported from public PR #2022, @rathko
const IDENTITY_TOKEN_NAMES = [
  "DA_NAME", "DA_FULL_NAME", "PRINCIPAL_NAME", "PRINCIPAL_FULL_NAME",
  "PRIMARY_VOICE_ID", "SECONDARY_VOICE_ID", "LIFEOS_VERSION", "TIMEZONE",
] as const;
const IDENTITY_PLACEHOLDERS: readonly string[] = [
  ...IDENTITY_TOKEN_NAMES.map((n) => "{{" + n + "}}"),
  // The dotted prose form substituteTree also fills (in-family audit, 7.52.0 cut).
  ...["PRINCIPAL.NAME", "PRINCIPAL.FULL_NAME", "DA_IDENTITY.NAME", "DA_IDENTITY.FULL_NAME", "DA_IDENTITY.DISPLAY_NAME", "DA_IDENTITY.VOICEID"].map((n) => "{" + n + "}"),
];

/**
 * Post-substitution verification: report any identity placeholder still present
 * in the installed tree.
 *
 * Tools/RenderIdentity.ts runs the renderer and checks its model-facing
 * surfaces. LIFEOS/TOOLS/Doctor.ts runs the identity-placeholders probe
 * against those installed surfaces.
 */
export function checkSurvivingPlaceholders(rootDir: string): {
  passed: boolean; files: Array<{ file: string; placeholder: string; count: number }>; total: number; scanned: number;
} {
  const files: Array<{ file: string; placeholder: string; count: number }> = [];
  let total = 0;
  let scanned = 0;
  const processFile = (filePath: string): void => {
    if (!isIdentityTemplate(filePath)) return;
    scanned++;
    let src: string;
    try { src = readFileSync(filePath, "utf-8"); } catch { return; }
    for (const placeholder of IDENTITY_PLACEHOLDERS) {
      const count = src.split(placeholder).length - 1;
      if (count > 0) { files.push({ file: filePath, placeholder, count }); total += count; }
    }
  };
  const seen = new Set<string>();
  const links = templateLinks(rootDir);
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // Same skip set as substituteTree — see shouldSkipDir. A walker that
      // descends where substitution never went reports unfillable tokens as
      // install failures (public issues #1852, @DRAZY; #1874, @GRyndStone).
      if (shouldSkipDir(dir, entry.name)) continue;
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) processFile(child);
      else if (entry.isSymbolicLink()) {
        // Same symlink rule as substituteTree: the USER link is walked once, by real path, and a link
        // that leaves the walked root is not checked, since rendering never wrote there.
        const target = links.target(child);
        if (!target) continue;
        if (!target.directory) processFile(child);
        else if (!seen.has(target.real)) { seen.add(target.real); walk(child); }
      }
    }
  };
  const kind = rootKind(rootDir);
  if (kind === "file") processFile(rootDir);
  else if (kind === "dir") walk(rootDir);
  // public issue #2058, @cammcd: require both scanned > 0 and total === 0 to pass
  return { passed: scanned > 0 && total === 0, files, total, scanned };
}

/**
 * Establish the system/user separation contract: the live `<configRoot>/LIFEOS/USER`
 * becomes a SYMLINK to `<configDir>/USER` (the private user-data home). Copies any
 * live USER content into the data home first (existsSync-guarded), then replaces
 * the live dir with a symlink. Idempotent — a correct symlink is left untouched.
 * EXDEV (cross-filesystem) rename falls back to cp + rm. (Ported from engine.)
 */
/** Byte-compare two files; treats unreadable as "differs" (conservative). */
function filesDiffer(a: string, b: string): boolean {
  try {
    return !readFileSync(a).equals(readFileSync(b));
  } catch {
    return true;
  }
}

/**
 * Merge `src` into `dst` with LIVE-WINS semantics for the USER migration: a
 * missing dst file is copied; a byte-identical one is skipped; a DIFFERING one
 * is overwritten with src AFTER the displaced dst file is preserved aside as
 * `<file>.replaced-<stamp>`. Lossless in every direction — nothing is removed
 * without a recoverable copy. MEMORY and .git are moved as complete trees (including links)
 * into an unoccupied destination.
 */
function mergeTree(src: string, dst: string, stamp: string, noOverwrite: boolean) {
  let copied = 0;
  let overwritten = 0;
  let preserved = 0;
  const failures: string[] = [];
  const protectedCopies: { path: string; directory: boolean }[] = [];
  const walk = (s: string, d: string, protectedTree = false): void => {
    try {
      const source = lstatSync(s);
      const target = unlinkedPath(dst, d, true);
      const existing = lstatSync(target, { throwIfNoEntry: false });
      if (protectedTree && existing) throw new Error(`destination already exists: ${target}`);
      if (source.isSymbolicLink()) {
        symlinkSync(readlinkSync(s), target);
        protectedCopies.push({ path: target, directory: false });
        return;
      }
      if (source.isFile()) {
        if (!existing) {
          copyFileSync(s, target, constants.COPYFILE_EXCL);
          if (protectedTree) protectedCopies.push({ path: target, directory: false });
          utimesSync(target, source.atime, source.mtime);
          copied++;
        } else {
          if (!existing.isFile()) throw new Error(`not a regular file: ${target}`);
          if (filesDiffer(s, target)) {
            if (noOverwrite) throw new Error(`destination already exists: ${target}`);
            const backup = `${target}.replaced-${stamp}`;
            copyFileSync(target, backup, constants.COPYFILE_EXCL);
            utimesSync(backup, existing.atime, existing.mtime);
            preserved++;
            atomicWriteBytes(target, readFileSync(s), source.mode & 0o777, source);
            overwritten++;
          }
        }
        return;
      }
      if (!source.isDirectory()) throw new Error(`not a regular file or directory: ${s}`);
      if (!existing) {
        mkdirSync(target, protectedTree ? { mode: 0o700 } : undefined);
        if (protectedTree) protectedCopies.push({ path: target, directory: true });
      }
      else if (!existing.isDirectory()) throw new Error(`not a directory: ${target}`);
      for (const entry of readdirSync(s, { withFileTypes: true })) {
        const protect = protectedTree || entry.name === "MEMORY" || entry.name === ".git";
        if (protect || (entry.name !== "node_modules" && (entry.isDirectory() || entry.isFile())))
          walk(join(s, entry.name), join(d, entry.name), protect);
      }
    } catch (err) {
      failures.push(`${s} → ${d}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  walk(src, dst);
  const rollbackProtectedCopies = (): void => {
    for (const { path, directory } of protectedCopies.reverse()) {
      try { if (directory) rmdirSync(path); else unlinkSync(path); }
      catch (error) { failures.push(`could not roll back ${path}: ${String(error)}`); }
    }
  };
  return { copied, overwritten, preserved, failures, rollbackProtectedCopies };
}

export interface LinkResult {
  action: "already-linked" | "linked" | "scaffolded-linked" | "link-repair-failed";
  target: string;
  copied: number;
  overwritten?: number;
  preserved?: number;
  backup?: string;
  error?: string;
}

/**
 * Establish ONE `live → data` directory symlink under the boundary contract.
 * Extracted from setupUserSeparation so `LIFEOS/USER` and `LIFEOS/MEMORY` get
 * byte-identical branch/backup/merge semantics rather than one of them being a
 * real directory in the harness tree (public issue #1882, @jacobo-ortiz,
 * @CarbonRaven, @xg-gh-25). `SystemUserBoundary.md` documents BOTH as symlinks
 * into the private USER_DATA repo; the installer only ever created the first,
 * so every personal write under MEMORY landed in the system tree.
 */
function establishLink(liveUserDir: string, dataUserDir: string, noOverwrite = false): LinkResult {
  // Same path on both sides (configDir resolves inside configRoot) — nothing to
  // separate; the rename-aside branch below would EEXIST on its own symlink and
  // strand the backup tree. Public issue #1694, @dissembler21-png.
  if (resolve(liveUserDir) === resolve(dataUserDir)) {
    return { action: "already-linked", target: dataUserDir, copied: 0 };
  }

  // Branch (a): inspect any symlink occupying liveUserDir. lstatSync does NOT
  // follow the link, so it sees a DANGLING link (target moved, deleted, or
  // restored from backup) that existsSync — which follows — reports as absent.
  // Detect a dangling link before creating the replacement at its occupied path.
  const liveLstat = lstatSync(liveUserDir, { throwIfNoEntry: false });
  if (liveLstat?.isSymbolicLink()) {
    let dest: string | null = null;
    try { dest = readlinkSync(liveUserDir); } catch { /* unreadable link → treat as stale */ }
    if (dest === dataUserDir && existsSync(liveUserDir)) {
      // Correct link, target present → genuine no-op.
      return { action: "already-linked", target: dataUserDir, copied: 0 };
    }
    // Wrong target, or dangling (target missing) → remove the stale link so the
    // rebuild branches below recreate it. Unlinking a symlink never touches the
    // target's contents.
    try {
      unlinkSync(liveUserDir);
    } catch (err) {
      return { action: "link-repair-failed", target: dataUserDir, copied: 0, error: `could not remove stale/dangling USER symlink at ${liveUserDir}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  if (installerStat(dataUserDir)?.isSymbolicLink()) {
    return { action: "link-repair-failed", target: dataUserDir, copied: 0, error: `refusing symlink: ${dataUserDir}` };
  }
  mkdirSync(dataUserDir, { recursive: true });
  let copied = 0;

  // Branch (b): live USER is a real dir → migrate into the data home LOSSLESSLY,
  // then symlink. Merge while the live directory is still in place. Only a
  // complete merge can switch the link, with the original kept as a backup.
  if (existsSync(liveUserDir) && lstatSync(liveUserDir).isDirectory()) {
    const stamp = String(Date.now());
    const backupDir = `${liveUserDir}.pre-link-backup-${stamp}`;
    const merged = mergeTree(liveUserDir, dataUserDir, stamp, noOverwrite);
    copied = merged.copied;
    if (merged.failures.length) {
      merged.rollbackProtectedCopies();
      return { action: "link-repair-failed", target: dataUserDir, copied, overwritten: merged.overwritten, preserved: merged.preserved, error: merged.failures.join(" | ") };
    }
    try {
      if (lstatSync(backupDir, { throwIfNoEntry: false })) throw new Error(`backup already exists: ${backupDir}`);
      renameSync(liveUserDir, backupDir);
    } catch (err) {
      merged.rollbackProtectedCopies();
      return { action: "link-repair-failed", target: dataUserDir, copied: 0, error: `could not move live USER aside before symlink: ${err instanceof Error ? err.message : String(err)}` };
    }
    try {
      // public issue #1730, @umair-a11y — "junction" lets Windows link a dir without
      // elevation; the arg is ignored on POSIX.
      symlinkSync(dataUserDir, liveUserDir, "junction");
      return { action: "linked", target: dataUserDir, copied, overwritten: merged.overwritten, preserved: merged.preserved, backup: backupDir };
    } catch (err) {
      merged.rollbackProtectedCopies();
      let backup: string | undefined = backupDir;
      try {
        if (!lstatSync(liveUserDir, { throwIfNoEntry: false })) { renameSync(backupDir, liveUserDir); backup = undefined; }
      } catch { /* The original directory is still available at backupDir. */ }
      return { action: "link-repair-failed", target: dataUserDir, copied, overwritten: merged.overwritten, preserved: merged.preserved, backup, error: `symlink creation failed (live directory preserved at ${backup ?? liveUserDir}): ${String(err)}` };
    }
  }

  // Branch (c): fresh install — scaffold the data home (if empty) + symlink.
  try {
    mkdirSync(dirname(liveUserDir), { recursive: true });
    // public issue #1730, @umair-a11y — see junction note above.
    symlinkSync(dataUserDir, liveUserDir, "junction");
    return { action: "scaffolded-linked", target: dataUserDir, copied };
  } catch (err) {
    return { action: "scaffolded-linked", target: dataUserDir, copied, error: `symlink creation failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * The `.gitignore` seeded into a fresh USER_DATA repo. This file IS the
 * implementation of the durable/ephemeral split that `SystemUserBoundary.md`
 * describes for `LIFEOS/MEMORY/**` — durable notes are tracked, runtime state is
 * local-only. Keep the two in step: the doc names this constant as the control
 * of record, so a change here is a change to the documented contract.
 *
 * Everything not matched below is tracked, which is why the durable set
 * (KNOWLEDGE, RELATIONSHIP, WISDOM, PLANS, RESEARCH, BOOKMARKS, REFERENCE,
 * SKILLS, PROJECT, TEAMS, SYSTEMUPDATES, VERIFICATION) needs no entry.
 */
export const USER_DATA_GITIGNORE = `# LifeOS USER_DATA repo — durable/ephemeral split.
# Contract: LIFEOS/DOCUMENTATION/SystemUserBoundary.md § USER.
# Durable life data is tracked; runtime state and secrets stay machine-local.

# --- Secrets — never push, even to a private repo ---
CONFIG/CREDENTIALS/
*.env
*.env.*
!*.env.example

# --- Top-level runtime state ---
CACHE/
DAEMON/
INBOX/
Backups/

# --- Nested projects with their own git lifecycle ---
CUSTOMIZATIONS/WORKFLOWS/

# --- MEMORY: ephemeral subtrees (durable ones are tracked by omission) ---
MEMORY/OBSERVABILITY/
MEMORY/LEARNING/
MEMORY/SECURITY/
MEMORY/VOICE/
MEMORY/CACHE/
MEMORY/PULSE_DATA/
MEMORY/SCRATCHPAD/
MEMORY/RAW/
MEMORY/AUTO/
MEMORY/CALLS/
MEMORY/INBOX/
MEMORY/ARCHIVE/
MEMORY/DATA/
# Per-skill runtime state and browser profiles, by convention underscore-prefixed.
MEMORY/_*/
# The Replay record (MEMORY/STATVS): its plaintext holds personal-class rows and receipt digests, so it stays machine-local.
MEMORY/STATVS/

# STATE/ is ephemeral caches EXCEPT work.json, the canonical session registry.
# Must use /* (file glob) not / (dir match): git cannot re-include a file inside
# a fully-excluded directory.
MEMORY/STATE/*
!MEMORY/STATE/work.json

# WORK/<slug>/ keeps only ISA.md — per-session intermediates are local-only.
MEMORY/WORK/*/*
!MEMORY/WORK/*/ISA.md

# --- Build/OS artifacts ---
node_modules/
*.log
.DS_Store
`;

/**
 * USER_DATA ignore rules added after a release seeded that repo's `.gitignore`. A seeded file is never rewritten,
 * so an upgrade appends these with ensureGitignoreRules (InstallAll's UserDataIgnores step). MEMORY/STATVS/ is the
 * Replay record: tracked, its receipt rows tripped the installed gitleaks pre-commit (public issue #2625, @gjaworski86).
 */
export const USER_DATA_UPGRADE_RULES: readonly string[] = ["MEMORY/STATVS/"];

export interface UserRepoResult {
  action: "already-repo" | "initialized" | "skipped" | "init-failed";
  path: string;
  /** Why the step no-op'd, for "already-repo" and "skipped". */
  reason?: string;
  gitignore: "written" | "present" | "not-written";
  error?: string;
}

/** Run a git command in `cwd`, returning trimmed stdout or null on any failure. */
function tryGit(cwd: string, args: string): string | null {
  try {
    return execSync(`git ${args}`, { cwd, timeout: 15000, stdio: ["pipe", "pipe", "pipe"] }).toString().trim();
  } catch {
    return null;
  }
}

/**
 * Initialize the private USER_DATA repo at `<configDir>/USER` — `git init`, the
 * durable/ephemeral `.gitignore` above, and a seed commit.
 *
 * `SystemUserBoundary.md` has documented this repo and its git-tracked split
 * since Phase G.1, but no install tool ever created it: `setupUserSeparation`
 * only laid the symlinks, so a fresh install had the documented control on paper
 * and nothing on disk (public issue #1897, @waveman2020-sudo).
 *
 * Three guards, all provable no-ops rather than best-effort:
 *  - a directory that is already the top level of a git repo is left untouched;
 *  - a directory INSIDE an existing repo (a config dir nested under the harness
 *    tree, or under any other checkout) is skipped, never nested-init'd;
 *  - no git on PATH is a skip, not a failure.
 * The seed commit stages `.gitignore` by explicit path — never `-A` — so the
 * step can only ever add the file it just wrote, whatever else is lying around.
 * Committer identity is passed per-invocation with `-c`, so a machine with no
 * global git identity still gets a commit and its config is never mutated.
 */
export function initUserDataRepo(dataUserDir: string): UserRepoResult {
  if (installerStat(join(dataUserDir, ".git"))) {
    return { action: "already-repo", path: dataUserDir, reason: "existing .git entry",
      gitignore: existsSync(join(dataUserDir, ".gitignore")) ? "present" : "not-written" };
  }
  return initLocalRepo(dataUserDir, USER_DATA_GITIGNORE, "LifeOS: initialize private USER_DATA repo");
}

/**
 * Ignore rules the config-root repo needs BEFORE any commit can happen there:
 * the env file, the harness's OAuth token store, per-skill sessions, the two
 * links into the private USER_DATA tree (no trailing slash, so the symlink
 * entries themselves are ignored — and the real dirs too if linking failed),
 * and Claude Code's own transcript/state dirs. Appended line-by-line when
 * missing, because install.sh already seeds a capture-rules `.gitignore` at
 * this root before Setup runs, so a write-if-absent would leave `.env`
 * uncovered (public issue #2036, @tzioup).
 */
export const CONFIG_ROOT_GITIGNORE_RULES = [
  "# LifeOS config-root repo — local history only; secrets and harness state are never tracked",
  ".env",
  ".env.*",
  "!.env.example",
  // Keep the sealed copy eligible for source control while plaintext stays ignored.
  "!.env.age",
  "!.env.age.meta.json",
  "/.credentials.json",
  "**/.session/",
  "LIFEOS/USER",
  "LIFEOS/MEMORY",
  // establishLink renames a real USER/MEMORY dir aside to <dir>.pre-link-backup-<ts>
  // inside the config root (ImportPrevious finds it by readdir, so it cannot move);
  // the exact-name rules above never matched it, so `git add LIFEOS` would stage the
  // principal's whole personal tree (public issue #2429, @udeepji).
  "LIFEOS/*.pre-link-backup-*/",
  "projects/",
  ".lifeos-skill-backups/",
  "history.jsonl",
  "file-history/",
  "shell-snapshots/",
  "session-env/",
  "paste-cache/",
  "todos/",
  "debug/",
  "telemetry/",
  "[Ss]tatsig/",
  "node_modules/",
  "*.log",
  ".retired-*/",
  ".lifeos-overlay-backups/",
  "*.lifeos-backup-*",
  "LifeOS.backup-*/",
];

/** Append whichever of `rules` the file lacks (exact-line match). Idempotent. */
export function ensureGitignoreRules(dir: string, rules: string[]): UserRepoResult["gitignore"] {
  if (rules.length === 0) throw new Error("InvariantViolation: ensureGitignoreRules called with no rules");
  const file = join(dir, ".gitignore");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const have = new Set(existing.split("\n").map((l) => l.trim()));
  const missing = rules.filter((r) => !have.has(r));
  if (missing.length === 0) return "present";
  try {
    const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    atomicWriteText(file, `${existing}${sep}${missing.join("\n")}\n`);
    return "written";
  } catch {
    return "not-written";
  }
}

/**
 * Initialize a LOCAL git repo at the config root (no remote is ever created),
 * so an install has history from day one — public issue #2036, @tzioup. The
 * ignore rules are ensured FIRST and unconditionally: they protect whichever
 * repo sees this tree — the one created here, one the operator already keeps
 * (#1566), or a parent checkout this root is nested in (git honours a nested
 * `.gitignore`, and nesting a second repo is refused as before).
 */
export function initConfigRootRepo(configRoot: string): UserRepoResult {
  if (!existsSync(configRoot)) return { action: "skipped", path: configRoot, reason: "config root does not exist", gitignore: "not-written" };
  const gitignore = ensureGitignoreRules(configRoot, CONFIG_ROOT_GITIGNORE_RULES);
  const r = initLocalRepo(configRoot, `${CONFIG_ROOT_GITIGNORE_RULES.join("\n")}\n`, "LifeOS: initialize config-root repo");
  return { ...r, gitignore: gitignore === "written" ? "written" : r.gitignore };
}

function initLocalRepo(path: string, seedGitignore: string, commitMessage: string): UserRepoResult {
  if (!existsSync(path)) return { action: "skipped", path, reason: "directory does not exist", gitignore: "not-written" };

  if (!findBin("git")) {
    // Non-fatal by contract: the boundary is the symlinks, and those are already
    // established. Record the degradation and let the install finish.
    return { action: "skipped", path, reason: "git not found on PATH", gitignore: "not-written" };
  }

  // `--show-toplevel` answers both "is this a repo?" and "whose repo?" in one
  // call, which a bare existsSync(.git) cannot: it also catches the case where an
  // ancestor is the checkout and we would otherwise nest a second repo inside it.
  const toplevel = tryGit(path, "rev-parse --show-toplevel");
  if (toplevel) {
    let here = path;
    try { here = realpathSync(path); } catch { /* fall back to the literal path */ }
    let top = toplevel;
    try { top = realpathSync(toplevel); } catch { /* ditto */ }
    if (top === here) return { action: "already-repo", path, reason: `already a git repo (${toplevel})`, gitignore: existsSync(join(path, ".gitignore")) ? "present" : "not-written" };
    return { action: "skipped", path, reason: `inside an existing git repo (${toplevel}) — refusing to nest a second one`, gitignore: "not-written" };
  }

  // `-b main` needs git >= 2.28; fall back to whatever the default branch is.
  if (tryGit(path, "init -b main") === null && tryGit(path, "init") === null) {
    return { action: "init-failed", path, gitignore: "not-written", error: `git init failed in ${path}` };
  }

  const gitignorePath = join(path, ".gitignore");
  let gitignore: UserRepoResult["gitignore"] = "present";
  if (!existsSync(gitignorePath)) {
    try {
      writeFileSync(gitignorePath, seedGitignore, { flag: "wx" });
      gitignore = "written";
    } catch (err) {
      return { action: "initialized", path, gitignore: "not-written", error: `git init succeeded but .gitignore write failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const ident = `-c user.name="LifeOS Installer" -c user.email="installer@lifeos.local"`;
  if (tryGit(path, "add -- .gitignore") === null) {
    return { action: "initialized", path, gitignore, error: "repo created but staging .gitignore failed" };
  }
  if (tryGit(path, `${ident} commit -m "${commitMessage}" -- .gitignore`) === null) {
    return { action: "initialized", path, gitignore, error: "repo created but the seed commit failed" };
  }
  return { action: "initialized", path, gitignore };
}

/**
 * The boundary contract in full: BOTH `<configRoot>/LIFEOS/USER` and
 * `<configRoot>/LIFEOS/MEMORY` become symlinks into `<configDir>/USER`.
 *
 * MEMORY was previously left as a real directory inside the harness tree, so an
 * install honoured half of `SystemUserBoundary.md` and wrote knowledge notes,
 * transcripts and observability JSONL into the system tree — invisible to the
 * USER_DATA repo the doc says holds them (public issue #1882, @jacobo-ortiz,
 * @CarbonRaven, @xg-gh-25). This links it instead of sanctioning a second root.
 * A MEMORY-leg failure is folded into the returned `error` so callers fail loud
 * rather than reporting a half-established boundary as success.
 *
 * The third leg initializes the private USER_DATA git repo the boundary doc has
 * always assumed exists (public issue #1897, @waveman2020-sudo). It runs last,
 * so the seed commit sees the finished layout. Unlike the MEMORY leg its failure
 * is NOT folded into `error`: the boundary itself is the two symlinks, and those
 * are already established by the time it runs, so a machine with no git gets a
 * working install plus a recorded `repo.reason` rather than a failed one.
 */
export function setupUserSeparation(
  configRoot: string,
  configDir: string,
): LinkResult & { memory: LinkResult; repo: UserRepoResult } {
  const liveUser = join(configRoot, "LIFEOS", "USER");
  const dataUser = join(configDir, "USER");
  const memoryTarget = join(dataUser, "MEMORY");
  const user = establishLink(liveUser, dataUser);
  const memory: LinkResult = user.error
    ? { action: "link-repair-failed", target: memoryTarget, copied: 0 }
    : establishLink(join(configRoot, "LIFEOS", "MEMORY"), memoryTarget, true);
  const repo: UserRepoResult = user.error || memory.error
    ? { action: "skipped", path: dataUser, reason: "data migration failed", gitignore: "not-written" }
    : initUserDataRepo(dataUser);
  const error = [user.error, memory.error ? `MEMORY: ${memory.error}` : undefined].filter(Boolean).join(" | ") || undefined;
  const grant = user.error ? undefined : grantDataHome(configRoot, join(configDir, "USER"));
  return { ...user, error, memory, repo, ...(grant ? { grant } : {}) };
}

export interface DataHomeRules { additionalDirectories: string[]; allow: string[]; ask: string[]; deny: string[] }
export interface DataHomeGrant { dataHome: string; refused?: string; overlay: string[]; live: string[]; skipped: string[] }

/**
 * The permission rules that let a session write its own data home, which LIFEOS/USER and LIFEOS/MEMORY resolve into.
 * The home is outside every allowed directory, so each write under those links prompted (public issue #2787,
 * @hkbockster). Every rule names the data home's real path (`prefix`: `~/rel` under home, `//abs` outside it). The one
 * allow is Edit(<prefix>/**). The ask rules keep its .env files, CONFIG/CREDENTIALS and the settings layer itself
 * behind a prompt, for Read too because additionalDirectories opens reads, and the deny keeps the Proof receipts
 * write-once where the shipped deny names only the default data home. Claude Code checks deny, then ask, then allow,
 * so nothing guarded falls under the new allow. Null for a data home that is relative, `/`, home or above home: its
 * allow would reach past the data home.
 */
export function dataHomeRules(dataHome: string, home: string = homedir()): (DataHomeRules & { prefix: string }) | null {
  const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
  const root = trim(dataHome);
  const homes = [home];
  try { homes.push(realpathSync(home)); } catch { /* the literal home only */ }
  if (!isAbsolute(root) || root === "/" || homes.map(trim).some((h) => root === h || h.startsWith(`${root}/`))) return null;
  const h = homes.map(trim).find((x) => root.startsWith(`${x}/`));
  const prefix = h ? `~/${root.slice(h.length + 1)}` : `/${root}`;
  return {
    prefix,
    additionalDirectories: [root],
    allow: [`Edit(${prefix}/**)`],
    ask: [
      `Read(${prefix}/**/.env)`, `Read(${prefix}/**/.env.*)`, `Edit(${prefix}/**/.env)`, `Edit(${prefix}/**/.env.*)`,
      `Read(${prefix}/CONFIG/CREDENTIALS/**)`, `Edit(${prefix}/CONFIG/CREDENTIALS/**)`,
      ...dataHomeEditAsk(prefix),
      // The allow never covers the repo's git hooks, the security config or the memory files a fold owns: each
      // stays behind a prompt (public issue #2787, @hkbockster).
      `Edit(${prefix}/.git/**)`, `Edit(${prefix}/SECURITY/**)`,
      `Edit(${prefix}/PRINCIPAL/PRINCIPAL_MEMORY.md)`, `Edit(${prefix}/DIGITAL_ASSISTANT/DA_MEMORY.md)`,
    ],
    deny: [`Edit(${prefix}/MEMORY/STATE/Proof/receipts/**)`],
  };
}

/** The rule list a settings file holds under `key`: a plain array, an append annotation's values, null when absent, undefined for any other form. */
function ruleList(cur: unknown): unknown[] | null | undefined {
  if (cur === undefined) return null;
  if (Array.isArray(cur)) return cur;
  const a = cur as { __merge?: unknown; values?: unknown } | null;
  return a && typeof a === "object" && a.__merge === "append" && Array.isArray(a.values) ? a.values : undefined;
}

/**
 * Add the data home rules to the user settings layer (as append annotations, so the shipped lists stay live under
 * the merge) and, add-only and backed up, to a live settings.json, the only layer in force on a fresh install until
 * the first merge. Never removes or reorders a rule; a list held in another form (a remove marker) is left alone and
 * named in `skipped`. public issue #2787, @hkbockster.
 */
export function grantDataHome(configRoot: string, dataUserDir: string, home: string = homedir()): DataHomeGrant {
  const dataHome = realpathSync(dataUserDir);
  const out: DataHomeGrant = { dataHome, overlay: [], live: [], skipped: [] };
  const rules = dataHomeRules(dataHome, home);
  if (!rules) return { ...out, refused: `data home ${dataHome} is relative, /, home or above home; no rule written` };
  const { prefix, ...lists } = rules;
  const named = Object.values(lists).flat();
  if (!named.every((r) => r === dataHome || r.includes(`(${prefix}/`)) || lists.allow.length !== 1) {
    throw new Error(`InvariantViolation: a data home rule names a path outside ${dataHome}: ${named.join(", ")}`);
  }
  const addTo = (file: string, anchor: string, annotate: boolean, added: string[]): void => {
    try {
      assertInstallerPath(file, anchor);
      const existing = installerStat(file);
      if (!existing && !annotate) return;
      const settings: unknown = existing ? JSON.parse(readFileSync(file, "utf8")) : {};
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("not a JSON object");
      const s = settings as Record<string, unknown>;
      if (s.permissions === undefined) s.permissions = {};
      if (!s.permissions || typeof s.permissions !== "object" || Array.isArray(s.permissions)) throw new Error("invalid permissions block");
      const perms = s.permissions as Record<string, unknown>;
      if (ruleList(perms.ask) === undefined) {
        if (!annotate || (perms.ask as { __merge?: unknown } | null)?.__merge !== "remove")
          throw new Error("permissions.ask cannot hold data-home restrictions");
        delete perms.ask;
      }
      const changes: string[] = [];
      for (const [key, values] of Object.entries(lists)) {
        const list = ruleList(perms[key]);
        if (list === undefined) { out.skipped.push(`${file}: permissions.${key}`); continue; }
        const missing = values.filter((v) => !(list ?? []).includes(v));
        if (missing.length === 0) continue;
        if (list === null) perms[key] = annotate ? { __merge: "append", values: missing } : missing;
        else list.push(...missing);
        changes.push(...missing.map((m) => `permissions.${key}: ${m}`));
      }
      if (changes.length === 0) return;
      if (!annotate) copyInstallerFile(file, `${file}.backup-${new Date().toISOString().replace(/[:.]/g, "-")}`, anchor);
      writeInstallerFile(file, JSON.stringify(s, null, 2) + "\n", anchor);
      added.push(...changes);
    } catch (error) {
      out.skipped.push(`${file}: ${error instanceof SyntaxError ? "not valid JSON" : error instanceof Error ? error.message : String(error)}`);
    }
  };
  addTo(join(dataHome, "CONFIG", "settings.user.json"), dataHome, true, out.overlay);
  addTo(join(configRoot, "settings.json"), configRoot, false, out.live);
  return out;
}

/**
 * Establish only the MEMORY leg. LinkUser uses it when the USER leg already
 * resolves correctly, so a missing or wrong MEMORY link is repaired without
 * rebuilding the USER link.
 */
export function linkMemory(configRoot: string, configDir: string): LinkResult {
  return establishLink(join(configRoot, "LIFEOS", "MEMORY"), join(configDir, "USER", "MEMORY"), true);
}

/**
 * Validate the symlink contract, both legs: `<configRoot>/LIFEOS/USER` is a
 * symlink → `<configDir>/USER`, and `<configRoot>/LIFEOS/MEMORY` is a symlink
 * → `<configDir>/USER/MEMORY` (the pair setupUserSeparation establishes).
 * (Ported from engine validate.ts runSymlinkContractCheck.)
 *
 * Only the USER leg was checked, so an install whose MEMORY link was never
 * made (or was later replaced by a real directory) passed the contract while
 * writing memory into the system tree (public issue #1972, @willhern829, @spazbg).
 */
/** True when both paths exist and canonicalize to the same directory. */
function sameRealDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

export function checkSymlinkContract(configRoot: string, configDir: string): { passed: boolean; detail: string } {
  const legs: ReadonlyArray<readonly [link: string, expected: string]> = [
    [join(configRoot, "LIFEOS", "USER"), join(configDir, "USER")],
    [join(configRoot, "LIFEOS", "MEMORY"), join(configDir, "USER", "MEMORY")],
  ];
  const passed: string[] = [];
  for (const [link, expected] of legs) {
    if (!existsSync(link)) return { passed: false, detail: `missing: ${link}` };
    const st = lstatSync(link);
    if (!st.isSymbolicLink()) return { passed: false, detail: `${link} is not a symlink (system/user separation broken)` };
    let target: string;
    try {
      target = readlinkSync(link);
    } catch (err) {
      return { passed: false, detail: `readlink failed for ${link}: ${err instanceof Error ? err.message : String(err)}` };
    }
    // The contract is where the link resolves, not how its target is spelled: a
    // relative link, a symlinked home or /private canonicalization reaches the
    // same directory with a different string (public issue #1694).
    if (target !== expected && !sameRealDir(link, expected)) {
      return { passed: false, detail: `${link}: symlink points to ${target}, expected ${expected}` };
    }
    passed.push(target === expected ? `${link} → ${expected}` : `${link} → ${target} (resolves to ${expected})`);
  }
  return { passed: true, detail: passed.join("; ") };
}

// ── Hooks merge (InstallHooks core — the one genuinely-new piece) ──

type HookEntry = { type?: string; command?: string; url?: string; [k: string]: unknown };
type MatcherGroup = { matcher?: string; hooks?: HookEntry[]; [k: string]: unknown };
type HooksMap = Record<string, MatcherGroup[]>;

/**
 * Every spelling of the install root a hook command may carry. Order matters: the
 * `${CLAUDE_CONFIG_DIR:-…}` default forms must match WHOLE, ahead of the bare
 * ~/.claude / $HOME/.claude they contain, so an upgrade dedupes a stale
 * `$HOME/.claude/x` entry against the new templated form of the same hook.
 * LIFEOS_DIR / CLAUDE_PROJECT_DIR / CLAUDE_PLUGIN_ROOT stay in the set — dropping
 * any would un-dedupe hooks written that way.
 * ported from public PR #1943, @MarnuLombard
 */
const ROOT_FORMS: RegExp[] = [
  /\$\{CLAUDE_CONFIG_DIR:-\$HOME\/\.claude\}/,
  /\$\{CLAUDE_CONFIG_DIR:-\$\{HOME\}\/\.claude\}/,
  /\$\{CLAUDE_CONFIG_DIR:-~\/\.claude\}/,
  /\$\{?CLAUDE_CONFIG_DIR\}?/,
  /\$\{?LIFEOS_DIR\}?/,
  /\$\{?CLAUDE_PROJECT_DIR\}?/,
  /\$\{?CLAUDE_PLUGIN_ROOT\}?/,
  /~\/\.claude/,
  /\$HOME\/\.claude/,
  /\$\{HOME\}\/\.claude/,
];
const ROOT_PATTERN = new RegExp(ROOT_FORMS.map((r) => r.source).join("|"), "g");

/**
 * A leading `bun` interpreter word: bare, as a path ending in `/bun` (`~/.bun/bin/bun`,
 * `/opt/homebrew/bin/bun`), optionally quoted, followed by whitespace. A `.hook.ts` file
 * carries a bun shebang, so `bun <script>` and `<script>` run the same file.
 */
const BUN_PREFIX = /^(["']?)(?:[^\s"']*\/)?bun\1\s+/;
/** A command whose first word is a quoted script path: `"…/x.hook.ts" args` → the path unquoted, args kept. */
const QUOTED_HEAD = /^(["'])([^"']+)\1(?=\s|$)/;

/** True when the command runs its script through a leading `bun` word. Pure. */
export function hasBunPrefix(cmd: string): boolean {
  return BUN_PREFIX.test(cmd.trim());
}

/**
 * Normalize a hook command for dedup: collapse any install-root spelling (see
 * ROOT_FORMS) to a single canonical token, drop a leading `bun` interpreter word
 * and the quotes around the script path, and squeeze whitespace, so the same hook
 * expressed as `${LIFEOS_DIR}/x`, `$HOME/.claude/x`, `bun "$HOME/.claude/x"` or
 * `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/x` all dedupe to one.
 *
 * The interpreter strip is what stops an upgrade from double-registering every hook:
 * releases before 2026-11-09 wired `$HOME/.claude/hooks/X.hook.ts` (direct exec), the
 * payload now wires `bun $HOME/.claude/hooks/X.hook.ts`, and both must be one key
 * (FUNCTIONHOOKS ISA ISC-241).
 */
function normalizeCommand(cmd: string, configRoot?: string): string {
  let out = cmd;
  // An already-installed entry carries the resolved configRoot literal while the
  // incoming payload entry still carries the $HOME form. Both must collapse to
  // the same token or a second run duplicates every hook.
  // A Windows root is also spelled with forward slashes (what the installer writes now) and backslash-escaped
  // (what it wrote before public issue #3202); all three are the same hook, so a reinstall dedupes them.
  if (configRoot) for (const spelling of rootSpellings(configRoot)) out = out.split(spelling).join("§ROOT§");
  out = out
    .replace(ROOT_PATTERN, "§ROOT§")
    .replace(/\s+/g, " ")
    .trim()
    .replace(BUN_PREFIX, "");
  return out.replace(QUOTED_HEAD, "$2");
}

/** True for a Windows root: a drive path (`C:\Users\u\.claude`, `C:/Users/u/.claude`) or a UNC path. */
function isWindowsRoot(root: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(root);
}

/** The root as a hook command writes it: a Windows root with forward slashes (Git Bash, cmd and bun all read it, and no shell has a backslash to eat), any other root unchanged. */
function hookRootPath(root: string): string {
  return isWindowsRoot(root) ? root.replace(/\\/g, "/") : root;
}

/** The spelling an install before public issue #3202 wrote for a Windows root: native backslashes, each one shell-escaped. */
function legacyEscapedRoot(root: string): string {
  return shellQuoteRoot(root, "none");
}

/** Every spelling of the install root a hook command may carry, longest first so one never eats part of another. */
function rootSpellings(root: string): string[] {
  const all = isWindowsRoot(root) ? [legacyEscapedRoot(root), root, hookRootPath(root)] : [root];
  return [...new Set(all)].sort((a, b) => b.length - a.length);
}

/** Identity key for a hook entry: http → url, else normalized command. */
export function hookKey(h: HookEntry, configRoot?: string): string {
  if (h.type === "http" && h.url) return `http:${h.url}`;
  if (h.command) return `cmd:${normalizeCommand(h.command, configRoot)}`;
  return `raw:${JSON.stringify(h)}`;
}

/** Remove only registrations that name a retired hook script. Pure; preserves foreign hooks. */
export function pruneRetiredHooks(existing: HooksMap, retirements: string[], configRoot?: string, home: string = process.env.HOME || homedir()): { hooks: HooksMap; pruned: number } {
  const retired = new Set(retirements.filter(path => /^hooks\/.+\.(?:ts|js|sh)$/.test(path)).map(path => `§ROOT§/${path}`));
  const hooks: HooksMap = {};
  let pruned = 0;
  // Pruning is narrower than deduplication: project and plugin roots belong to
  // their owners, and a later argument can merely mention a retired filename.
  const pruneRoots = [
    /\$\{CLAUDE_CONFIG_DIR:-\$HOME\/\.claude\}/,
    /\$\{CLAUDE_CONFIG_DIR:-\$\{HOME\}\/\.claude\}/,
    /\$\{CLAUDE_CONFIG_DIR:-~\/\.claude\}/,
    /\$\{?CLAUDE_CONFIG_DIR\}?/,
    /\$\{?LIFEOS_DIR\}?/,
    /~\/\.claude/,
    /\$HOME\/\.claude/,
    /\$\{HOME\}\/\.claude/,
  ];
  const rootPattern = new RegExp(pruneRoots.map(root => root.source).join("|"), "g");
  const literalRoot = configRoot ? resolve(configRoot) : undefined;
  // Public issue #2492, @sabo961: a config root under home is also spelled `$HOME/<rel>`, `${HOME}/<rel>` or
  // `~/<rel>` (how users rewrote hook paths by hand for a root other than ~/.claude). Those name this install's own
  // root, so a retired hook registered that way is pruned too. The default root's spellings are already above.
  const homeRoot = resolve(home);
  const rootSpellings = literalRoot ? [`${literalRoot}/`] : [];
  if (literalRoot && literalRoot.startsWith(`${homeRoot}/`)) {
    const rel = literalRoot.slice(homeRoot.length + 1);
    rootSpellings.push(`$HOME/${rel}/`, `\${HOME}/${rel}/`, `~/${rel}/`);
  }
  const executedScript = (command: string): string => {
    const tokens = command.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
    const first = tokens[0]?.replace(/^["']|["']$/g, "") ?? "";
    const runner = /^(?:bun|node|bash|sh)$/.test(first);
    return (runner ? tokens[1] : tokens[0])?.replace(/^["']|["']$/g, "") ?? "";
  };
  for (const [event, groups] of Object.entries(existing ?? {})) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = groups.flatMap(group => {
      if (!group || !Array.isArray(group.hooks)) return [group];
      const entries = group.hooks;
      const remaining = entries.filter(entry => {
        const script = typeof entry?.command === "string" ? executedScript(entry.command) : "";
        const spelled = rootSpellings.find(s => script.startsWith(s));
        const normalized = (spelled ? `§ROOT§/${script.slice(spelled.length)}` : script).replace(rootPattern, "§ROOT§");
        const matches = retired.has(normalized);
        if (matches) pruned++;
        return !matches;
      });
      if (remaining.length === entries.length) return [group];
      return remaining.length ? [{ ...group, hooks: remaining }] : [];
    });
    if (kept.length || groups.length === 0 || kept.length === groups.length) hooks[event] = kept;
  }
  return { hooks, pruned };
}

// The tool coverage of these members in PostToolObserver's MEMBERS_BY_TOOL.
const OBSERVER_MEMBER_TOOLS: Record<string, readonly string[]> = {
  ISASync: ["Read", "Write", "Edit", "MultiEdit"],
  CheckpointPerISC: ["Write", "Edit", "MultiEdit"],
  KnowledgeWriteGuard: ["Write", "Edit", "MultiEdit"],
  AtlasEventCapture: ["Write", "Edit", "MultiEdit", "Bash"],
};

/** Remove standalone system hooks only where both the incoming and installed observer cover their tools. */
export function pruneSupersededHooks(merged: HooksMap, incoming: HooksMap, configRoot?: string): { hooks: HooksMap; pruned: number } {
  const event = "PostToolUse";
  if (!Array.isArray(merged[event]) || !Array.isArray(incoming[event])) return { hooks: merged, pruned: 0 };

  const systemHook = (entry: HookEntry | undefined, name: string): boolean => {
    if (!entry || (entry.type && entry.type !== "command") || typeof entry.command !== "string") return false;
    const command = entry.command.trim();
    const script = command.replace(BUN_PREFIX, "");
    const template = `$HOME/.claude/hooks/${name}.hook.ts`;
    if (/\$(?:\{)?(?:CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_ROOT|LIFEOS_DIR)\b/.test(command)) return false;
    return normalizeCommand(command, configRoot) === normalizeCommand(template)
      || (!!configRoot && (script === rewriteHomeRoot(template, configRoot) || script === rewriteHomeRoot(`"${template}"`, configRoot)));
  };
  const allTools = (matcher: string | undefined) => !matcher || matcher === "*" || matcher === ".*";
  const literalTools = (matcher: string | undefined) =>
    typeof matcher === "string" && /^[\w]+(?:\|[\w]+)*$/.test(matcher) ? matcher.split("|") : [];
  const observerCoverage = (groups: MatcherGroup[]) => {
    const observers = groups.filter((group) => Array.isArray(group?.hooks) &&
      group.hooks.some((entry) => systemHook(entry, "PostToolObserver") && !entry.if && !entry.async && !entry.asyncRewake));
    const coversAll = observers.some((group) => allTools(group.matcher));
    const covered = new Set(observers.flatMap((group) => literalTools(group.matcher)));
    return (tool: string) => coversAll || covered.has(tool);
  };
  const incomingCovers = observerCoverage(incoming[event]);
  const installedCovers = observerCoverage(merged[event]);

  let pruned = 0;
  const groups = merged[event].flatMap((group) => {
    if (!Array.isArray(group?.hooks)) return [group];
    const tools = literalTools(group.matcher);
    if (!tools.length || !tools.every((tool) => incomingCovers(tool) && installedCovers(tool))) return [group];
    const remaining = group.hooks.filter((entry) => {
      const superseded = Object.entries(OBSERVER_MEMBER_TOOLS).some(([name, memberTools]) =>
        tools.every((tool) => memberTools.includes(tool)) && systemHook(entry, name));
      if (superseded) pruned++;
      return !superseded;
    });
    if (remaining.length === group.hooks.length) return [group];
    return remaining.length ? [{ ...group, hooks: remaining }] : [];
  });
  if (!pruned) return { hooks: merged, pruned: 0 };
  const hooks = { ...merged };
  if (groups.length) hooks[event] = groups;
  else delete hooks[event];
  return { hooks, pruned };
}

type QuoteState = "none" | "single" | "double";

/** Which quote (if any) the shell is inside at `offset` of `cmd`, scanning left to right. */
function quoteStateAt(cmd: string, offset: number): QuoteState {
  let state: QuoteState = "none";
  let wordStart = true;
  for (let i = 0; i < offset; i++) {
    const c = cmd[i];
    if (state === "none") {
      if (c === "#" && wordStart) {
        const end = cmd.indexOf("\n", i);
        if (end < 0) break;
        i = end;
      } else if (c === "\\") {
        if (cmd[++i] !== "\n") wordStart = false;
      } else {
        if (c === "'") state = "single";
        else if (c === '"') state = "double";
        wordStart = /[ \t\n;|&()<>]/.test(c);
      }
    } else if (state === "double") {
      if (c === "\\") i++;
      else if (c === '"') state = "none";
    } else if (c === "'") state = "none";
  }
  return state;
}

/** The config root as the shell must read it at that position: one word whatever the path holds (spaces, `$`, `;`, quotes). */
function shellQuoteRoot(root: string, state: QuoteState): string {
  if (state === "single") return root.replace(/'/g, "'\\''"); // verbatim inside '…'; a ' closes the quote, adds an escaped ', reopens
  if (state === "double") return root.replace(/[\\"$`]/g, "\\$&");
  return root.replace(/[^A-Za-z0-9_./:@%+,=~-]/g, "\\$&");
}

/**
 * Resolve the payload's HOME-relative hook paths to `configRoot` BEFORE merge.
 *
 * `install/hooks/hooks.json` ships every command as a literal
 * `$HOME/.claude/hooks/<name>` (the release export round-trips the live settings.json).
 * normalizeCommand collapsed that form for the DEDUP comparison only — nothing
 * ever rewrote it on the write path, so an install into any non-default config
 * root wrote commands pointing at `$HOME/.claude`. `$HOME` expands at hook FIRE
 * time, so those hooks were not merely dead: on a machine that also has a real
 * `~/.claude`, the isolated profile executed the DEFAULT profile's hook
 * binaries on every event (discussion #1900 finding 1, @Patrickraveaux).
 *
 * Harness-provided vars (LIFEOS_DIR, CLAUDE_PROJECT_DIR, CLAUDE_PLUGIN_ROOT)
 * are left alone — those resolve correctly at fire time by design.
 */
export function rewriteHookRoots(hooks: HooksMap, configRoot: string): HooksMap {
  const out: HooksMap = JSON.parse(JSON.stringify(hooks ?? {}));
  for (const groups of Object.values(out)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (typeof h.command === "string") h.command = rewriteHomeRoot(h.command, configRoot);
      }
    }
  }
  return out;
}

const HOME_FORMS = /(?:~|\$HOME|\$\{HOME\})\/\.claude/g;

/** One command with every HOME-relative `.claude` root resolved to `configRoot`, quoted for its shell position. */
function rewriteHomeRoot(cmd: string, configRoot: string): string {
  const root = hookRootPath(configRoot);
  return cmd.replace(HOME_FORMS, (_m, offset: number) => shellQuoteRoot(root, quoteStateAt(cmd, offset)));
}

/**
 * Repoint installed LifeOS hook registrations that still name `$HOME/.claude` inside a custom `configRoot`.
 *
 * An install made before rewriteHookRoots existed wrote the payload's `$HOME/.claude/hooks/<name>` literals into a
 * non-default profile's settings.json. mergeHooks dedups that entry against the rewritten incoming one (both normalize
 * to the same key) and keeps the stale command, so the profile went on firing the DEFAULT profile's hooks after every
 * upgrade. Only an entry whose rewritten command is exactly a shipped incoming command is touched, so a foreign hook
 * that deliberately names `~/.claude` stays as written. The default root needs no repair: `$HOME/.claude` already is it.
 * Pure (no I/O).
 */
export function repointHookRoots(existing: HooksMap, incoming: HooksMap, configRoot: string, home: string): { hooks: HooksMap; repointed: number } {
  const hooks: HooksMap = JSON.parse(JSON.stringify(existing ?? {}));
  const isDefaultRoot = resolve(configRoot) === resolve(claudeDirFor({}, home));
  // A Windows install before public issue #3202 wrote the root backslash-escaped; the shell ate the backslashes, so
  // those hooks never ran. They are repaired here, default root or not.
  const legacy = isWindowsRoot(configRoot) ? [legacyEscapedRoot(configRoot), configRoot] : [];
  if (isDefaultRoot && !legacy.length) return { hooks, repointed: 0 };
  const shipped = new Set(
    Object.values(incoming ?? {})
      .flatMap((groups) => (Array.isArray(groups) ? groups : []))
      .flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []))
      .map((h) => h.command)
      .filter((c): c is string => typeof c === "string"),
  );
  let repointed = 0;
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!Array.isArray(g?.hooks)) continue;
      for (const h of g.hooks) {
        if (typeof h.command !== "string") continue;
        const base = legacy.reduce((c, spelling) => c.split(spelling).join("$HOME/.claude"), h.command);
        if (isDefaultRoot && base === h.command) continue;
        const rewritten = rewriteHomeRoot(base, configRoot);
        if (rewritten !== h.command && shipped.has(rewritten)) {
          h.command = rewritten;
          repointed++;
        }
      }
    }
  }
  return { hooks, repointed };
}

/**
 * Additively merge `incoming` hooks into `existing` settings.hooks, per matcher
 * bucket, idempotent by normalized-command (and url for http). NEVER removes or
 * reorders a foreign entry. Returns the merged map + counts. Pure (no I/O).
 *
 * One exception to "existing wins": an installed entry that execs a shipped hook
 * directly (`$HOME/.claude/hooks/X.hook.ts`) while the payload ships it as
 * `bun …/X.hook.ts` takes the shipped command, so an upgrade leaves the bun form and
 * the hook survives a file written without its exec bit. Further entries of that
 * same shipped hook in the same matcher's groups (an install already upgraded by an
 * engine that kept both forms) are dropped, so the hook runs once. Both only ever
 * touch entries whose key equals a shipped hook's key — those are LifeOS's own — and
 * are counted in `replaced` and `collapsed`.
 */
export function mergeHooks(existing: HooksMap, incoming: HooksMap, configRoot?: string): { merged: HooksMap; added: number; skipped: number; replaced: number; collapsed: number } {
  // Deep-clone existing so we never mutate the caller's object.
  const merged: HooksMap = JSON.parse(JSON.stringify(existing ?? {}));
  let added = 0;
  let skipped = 0;
  let replaced = 0;
  let collapsed = 0;

  for (const [event, incomingGroups] of Object.entries(incoming ?? {})) {
    if (!Array.isArray(merged[event])) merged[event] = [];
    const eventBucket = merged[event];
    const emptied = new Set<MatcherGroup>();

    for (const inGroup of incomingGroups) {
      const matcher = inGroup.matcher ?? "";
      const inHooks = Array.isArray(inGroup.hooks) ? inGroup.hooks : [];
      // Find a same-matcher group already present.
      let target = eventBucket.find((g) => (g.matcher ?? "") === matcher);
      if (!target) {
        // New matcher bucket — append a fresh group, then fill it (counts each hook as added).
        target = { matcher, hooks: [] };
        eventBucket.push(target);
      }
      if (!Array.isArray(target.hooks)) target.hooks = [];
      // Dedup against EVERY same-matcher group, not just the first: a settings.json
      // can carry the same matcher twice (hand edits, older installers), and a hook
      // living in the second group was re-added to the first on every upgrade. New
      // hooks still land in the first group. public issue #2239, @Clausinho
      const sameMatcher = eventBucket.filter((g) => (g.matcher ?? "") === matcher);
      const present = new Set(
        sameMatcher.flatMap((g) => (Array.isArray(g.hooks) ? g.hooks : []).map((h) => hookKey(h, configRoot))),
      );
      for (const h of inHooks) {
        const key = hookKey(h, configRoot);
        if (present.has(key)) {
          skipped++;
          if (typeof h.command === "string") {
            const r = adoptShippedForm(sameMatcher, key, h.command, configRoot, emptied);
            replaced += r.replaced;
            collapsed += r.collapsed;
          }
        } else {
          target.hooks.push(h);
          present.add(key);
          added++;
        }
      }
    }
    // A collapse can leave a same-matcher group with no hooks; drop only the groups this merge emptied,
    // never one that arrived empty.
    if (emptied.size) merged[event] = eventBucket.filter((g) => !emptied.has(g));
  }
  return { merged, added, skipped, replaced, collapsed };
}

/**
 * For one shipped hook already present under `key` in `groups` (one event, one matcher): the first entry
 * takes the shipped bun-form command when it execs the script directly, and every later entry under the
 * same key is removed. An entry already in bun form keeps its own spelling. Mutates `groups`' entries and
 * adds each group a removal left empty to `emptied`.
 */
function adoptShippedForm(groups: MatcherGroup[], key: string, shippedCommand: string, configRoot: string | undefined, emptied: Set<MatcherGroup>): { replaced: number; collapsed: number } {
  let replaced = 0;
  let collapsed = 0;
  let kept = false;
  for (const g of groups) {
    if (!Array.isArray(g.hooks)) continue;
    const before = g.hooks.length;
    g.hooks = g.hooks.filter((entry) => {
      if (hookKey(entry, configRoot) !== key) return true;
      if (kept) { collapsed++; return false; }
      kept = true;
      if (typeof entry.command === "string" && !hasBunPrefix(entry.command) && hasBunPrefix(shippedCommand)) {
        entry.command = shippedCommand;
        replaced++;
      }
      return true;
    });
    if (before > 0 && g.hooks.length === 0) emptied.add(g);
  }
  return { replaced, collapsed };
}

export { resolve };
