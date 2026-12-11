#!/usr/bin/env bun
/**
 * Uninstall — manifest-keyed removal of everything LifeOS placed, and only that.
 *
 * Dry-run by default: prints the plan as JSON and writes nothing. `--apply`
 * executes it. Nothing is ever deleted: every tree and file that leaves the
 * config root is MOVED into one trash directory (`--trash <dir>`, default
 * `~/.lifeos-uninstalled-<timestamp>`, mode 0700), so the whole operation is
 * reversible until the user removes that directory themselves. The user's data
 * home (`<configDir>`, default ~/.config/LIFEOS) is never touched unless
 * `--purge-user` is passed, and even then it is moved, not deleted.
 *
 * Ownership is decided by what the installer wrote, never by where a file sits:
 *   - shared dirs hooks/, agents/, commands/, workflows/: files with content
 *     hashes matching the shipped payload or its recorded identity render. A directory moves as a unit only
 *     when every entry is covered by those matches.
 *   - CLAUDE.md: moved only when it carries the LifeOS routing-table marker;
 *     a user's pre-existing CLAUDE.md is kept and reported.
 *   - LIFEOS/ whole (system-owned by the SystemUserBoundary contract). Its USER
 *     and MEMORY entries must be symlinks: they are unlinked first and their
 *     targets are user data. If either is a REAL directory, or the data home
 *     resolves inside anything that would move, the plan REFUSES without
 *     `--purge-user` — that is user data, and moving it silently while the
 *     report says "kept" is the failure this refusal exists to prevent.
 *   - the payload's skills (never a user's own skill), checkpoint-repos.txt,
 *     `.retired-*` parking dirs, install.sh's `.lifeos-setup.json` and
 *     `.lifeos-skill-backups/`, the overlay's `.lifeos-overlay-backups/`, and the runtime bundle (`package.json`,
 *     `bun.lock*`, `node_modules/`) when package.json equals the shipped one.
 *   - settings.json: hook entries by manifest key, plus entries that run a
 *     script under LIFEOS/ (that tree moves whole) and http hooks whose URL the
 *     template's allowedHttpHookUrls names; template-equal top-level keys; the
 *     statusLine when its command lives under LIFEOS/; spinner keys when equal
 *     to the shipped enhancements; template allow entries. `permissions.deny`
 *     is NEVER pruned — removing a deny rule widens permissions, and default-keep
 *     is the rule. The skip-permission flags go only when `permissions.defaultMode`
 *     goes with them, so a user is never left in auto mode with the prompts off.
 *     With no manifest, hook entries the tool cannot attribute are left in place.
 *   - every alias line that points at the LifeOS launcher (`lifeos`, and the
 *     pre-7.x names install.sh repointed) in the shell rc files, plus the fish
 *     function, rc backed up first.
 *   - background services first: stop the units for this config root and move them
 *     to the trash. Services.ts runs custom cleanup and handles registry-only
 *     entries, and manage.ps1 unregisters the Windows Pulse task.
 *   - Helm links and startup lines, restoring backups for the terminal links removed.
 *
 * Order inside --apply: services → Helm → unlink data symlinks → moves (rename, or
 * copy + verify + remove across volumes) → settings.json → aliases → optional
 * purge. Settings are pruned only AFTER every move succeeded, so a failed move
 * leaves a coherent, still-registered install. Any failure still prints the
 * report so far with the trash path and the step that failed.
 *
 * Refuses on a dev tree with no override: this is the one tool whose worst case
 * is the author's live source tree.
 *
 * Usage:
 *   bun Uninstall.ts [--config-root <dir>] [--config-dir <dir>] [--skill-root <dir>]
 *                    [--home <dir>] [--trash <dir>] [--apply] [--purge-user]
 *
 * Addresses public issue #920 by providing a documented uninstall path.
 */

import {
  closeSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, type Dirent,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { detectDevTree, findDevWriteViolation, hookKey, loadRenderManifest, matchesRecordedIdentityRender, rewriteHookRoots } from "./InstallEngine";
import { atomicWriteText, privateDirectory, unlinkedPath } from "./lib/atomic-write";
import { isLifeosClaudeTemplate } from "./OverlaySystem";
import { expandEnvValue, expandLeadingHome, rebaseSettingsRoot } from "./lib/env-expand";
import { invariant, InvariantViolation } from "./lib/claude-dir";

type HookEntry = { type?: string; command?: string; url?: string; [k: string]: unknown };
type HookGroup = { matcher?: string; hooks?: HookEntry[] };
type HooksMap = Record<string, HookGroup[]>;

export interface UninstallOptions {
  configRoot: string;
  configDir: string;
  skillRoot: string;
  home: string;
  purgeUser: boolean;
  /** where moved things land; default ~/.lifeos-uninstalled-<timestamp> */
  trash?: string;
  /** rc files to scan for the alias; defaults to the usual four under `home` plus the fish function */
  rcFiles?: string[];
  xdgConfigHome?: string;
  zdotdir?: string;
  platform?: NodeJS.Platform;
  now?: Date;
}

export interface UninstallPlan {
  ok: boolean;
  refused?: string;
  configRoot: string;
  configDir: string;
  trash: string;
  hooks: { remove: Array<{ event: string; matcher: string; key: string; by: "manifest" | "lifeos-tree" | "pulse-http" }>; keepForeign: number; manifestPresent: boolean };
  settings: {
    present: boolean;
    removeKeys: string[]; keepModified: string[];
    removeAllow: number; removeAllowEntries: string[];
    removePermissionKeys: string[];
    removeEnv: string[];
    removeStatusLine: boolean; removeSpinnerKeys: string[];
  };
  trees: { move: string[]; unlink: string[]; keepUserSkills: string[]; keepUserFiles: string[]; sharedHashes: Record<string, string> };
  alias: Array<{ file: string; lines: string[] }>;
  gitHooks: string[];
  services: { command: string[]; labels: string[] } | null;
  serviceUnits: Array<{ file: string; label: string }>;
  helm: {
    links: Array<{ file: string; target: string }>;
    restores: Array<{ file: string; backup: string }>;
    startup: Array<{ file: string; sources: string[]; header: string; lines: string[]; requiresRemovedLink?: string }>;
  };
  userData: { path: string; action: "keep" | "move" };
  leftInPlace: string[];
  notes: string[];
}

const SHARED_DIRS = ["hooks", "agents", "commands", "workflows"];
const RC_NAMES = [".zshrc", ".bashrc", ".bash_profile", ".profile"];
const FISH_FN = join(".config", "fish", "functions", "lifeos.fish");
/** any alias that points at the LifeOS launcher — the `lifeos` alias and the pre-7.x names install.sh repointed at it; never an alias that points elsewhere */
const ALIAS_HEADER_RE = /^\s*#\s*LifeOS .*launch alias/i;
/** a registry label as `Services.ts status` prints it, `(reverse.dns.label)`: com.lifeos.* and a vendor-labelled sidecar (com.example.sidecar) alike */
const SERVICE_LABEL_RE = /\(([a-z][a-z0-9-]*(?:\.[A-Za-z0-9_-]+){2,})\)/g;
const LAUNCHD_PLIST = /^com\.lifeos\.[\w.-]+\.plist$/;
const SYSTEMD_UNIT = /^com\.lifeos\..+\.(?:service|timer|path|socket|target|mount|automount|swap|device|slice|scope)$/;
const SYSTEMD_SINGLE_PATH = /^(?:WorkingDirectory|RootDirectory|ConditionPath\w*|AssertPath\w*|Path(?:Exists(?:Glob)?|Changed|Modified)|DirectoryNotEmpty|Standard(?:Output|Error))$/;

function readJson(p: string): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; }
}
function deepEqual(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
function isSymlink(p: string): boolean { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }
function isRealDir(p: string): boolean { try { const st = lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } }

function readSharedFile(root: string, file: string): Buffer | undefined {
  try {
    const path = unlinkedPath(root, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return readFileSync(fd); }
    finally { closeSync(fd); }
  } catch { return undefined; }
}

const hashBytes = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function sharedHash(root: string, file: string): string | undefined {
  const bytes = readSharedFile(root, file);
  return bytes && hashBytes(bytes);
}

function refuseLinkedWrite(file: string, leftInPlace: string[]): boolean {
  if (!isSymlink(file)) return false;
  const reason = `${file}: refused to write a symlinked file`;
  if (!leftInPlace.includes(reason)) leftInPlace.push(reason);
  return true;
}
/** realpath of p, or of its nearest existing ancestor with the rest appended (a trash dir not yet made still resolves /var → /private/var). */
function realOrSelf(p: string): string {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch { /* not there yet */ }
  const parent = dirname(abs);
  return parent === abs ? abs : join(realOrSelf(parent), basename(abs));
}
function norm(p: string): string { return p.replace(/\\/g, "/"); }
function under(child: string, parent: string): boolean {
  const c = norm(realOrSelf(child)), p = norm(realOrSelf(parent));
  return c === p || c.startsWith(p.endsWith("/") ? p : p + "/");
}

function expandTemplate(tpl: Record<string, unknown>, home: string, configRoot: string): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(tpl)) as Record<string, unknown>;
  const env = out.env;
  if (env && typeof env === "object") {
    for (const [k, v] of Object.entries(env as Record<string, unknown>)) if (typeof v === "string") (env as Record<string, unknown>)[k] = expandEnvValue(v, home, configRoot);
  }
  // The same rebase InstallSettings applies on a relocated root, so the allow entries, ask rules
  // and autoMode it placed are recognised as its own (GHSA-9mrq-6fc8-fmc7, @jdrolls).
  rebaseSettingsRoot(out, home, configRoot);
  return out;
}

/** Every file under a directory, as paths relative to it. */
export function listFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  let entries: Dirent[];
  try { entries = readdirSync(join(dir, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const r = rel ? join(rel, e.name) : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, r)); else out.push(r);
  }
  return out;
}

/** Every hook key the payload manifest would have merged, resolved to this configRoot. */
function manifestKeys(skillRoot: string, configRoot: string): { keys: Set<string>; present: boolean } {
  const p = join(skillRoot, "install", "hooks", "hooks.json");
  const keys = new Set<string>();
  if (!existsSync(p)) return { keys, present: false };
  const raw = (readJson(p)?.hooks ?? {}) as HooksMap;
  const incoming = rewriteHookRoots(raw as never, configRoot) as unknown as HooksMap;
  for (const groups of Object.values(incoming)) for (const g of groups ?? []) for (const h of g.hooks ?? []) keys.add(hookKey(h as never, configRoot));
  return { keys, present: true };
}

/** The script a command entry executes (first non-interpreter token of each segment), $HOME/~ expanded against `home`. */
function scriptPaths(command: string, home: string): string[] {
  return command.split(/;|&&|\|\|/).map((seg) => {
    const toks = seg.trim().split(/\s+/);
    const t = ["bun", "bash", "sh", "node", "powershell"].includes(toks[0] ?? "") ? toks[1] ?? "" : toks[0] ?? "";
    return norm(expandLeadingHome(t.replace(/^~(?=\/)/, "$HOME"), home));
  }).filter(Boolean);
}

/** Routing markers reported for review when the entire file cannot be verified. */
export function isLifeosClaudeMd(text: string): boolean {
  return /^# LifeOS \d/m.test(text) || text.includes("@LIFEOS/DOCUMENTATION/ARCHITECTURE_SUMMARY.md");
}

function launcherWords(text: string): string[] {
  const words: string[] = [];
  let word = "", quote = "", started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === ch) { quote = ""; continue; }
    if (ch === "\\" && quote !== "'") {
      if (++i === text.length) return [];
      word += text[i];
    } else if (quote) word += ch;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (/\s/.test(ch)) {
      if (started) words.push(word);
      word = "";
      started = false;
      continue;
    } else if (/[;&|<>`]/.test(ch)) return [];
    else word += ch;
    started = true;
  }
  if (quote) return [];
  if (started) words.push(word);
  return words;
}

function profileLauncher(words: string[], configRoot: string, home: string): boolean {
  const [bun, launcher, flag, prompt] = words;
  const matches = (word: string, target: string) => {
    const path = expandLeadingHome(word, home);
    return isAbsolute(path) && realOrSelf(path) === realOrSelf(join(configRoot, target));
  };
  return words.length === 4 && bun === "bun" && launcher !== undefined && flag === "-s" && prompt !== undefined
    && matches(launcher, "LIFEOS/TOOLS/lifeos.ts") && matches(prompt, "LIFEOS/CONSTITUTION.md");
}

function profileAliases(text: string, configRoot: string, home: string): string[] {
  const lines = text.split("\n");
  const launcher = (line: string): boolean => {
    const m = /^\s*alias\s+(?:lifeos|pai)=(.+)$/.exec(line);
    if (!m) return false;
    const definition = launcherWords(m[1]!);
    return definition.length === 1 && profileLauncher(launcherWords(definition[0]!), configRoot, home);
  };
  return lines.filter((line, i) => {
    if (launcher(line)) return true;
    if (!ALIAS_HEADER_RE.test(line)) return false;
    let end = i + 1;
    while (/^\s*alias\s+(?:lifeos|pai)=/.test(lines[end] ?? "")) end++;
    return end > i + 1 && lines.slice(i + 1, end).every(launcher);
  });
}

function profileFishFunction(text: string, configRoot: string, home: string): boolean {
  const lines = text.trim().split("\n").map((line) => line.trim()).filter((line) => !line.startsWith("#") && line !== "");
  if (lines.length !== 3 || !/^function lifeos(?:\s|$)/.test(lines[0]!) || lines[2] !== "end") return false;
  const words = launcherWords(lines[1]!);
  return words.pop() === "$argv" && profileLauncher(words, configRoot, home);
}

/** The installer uses default Git hooks paths and only installs in repository roots. */
function ownedPushHooks(configRoot: string, home: string): string[] {
  const tools = join(configRoot, "LIFEOS", "TOOLS", "githooks");
  const shipped = join(tools, "pre-push");
  if (!lstatSync(shipped, { throwIfNoEntry: false })?.isFile() || !under(shipped, configRoot)) return [];
  const body = readFileSync(shipped, "utf8");
  if (!body.includes("lifeos-pre-push")) return [];
  const defaultTool = "$HOME/.claude/LIFEOS/TOOLS/githooks/PrePush.ts";
  const tool = join(tools, "PrePush.ts");
  const assignment = 'tool="${LIFEOS_PREPUSH_TOOL:-' + defaultTool + '}"';
  const quoted = "'" + tool.replaceAll("'", "'\\''") + "'";
  const expected = resolve(configRoot) === resolve(home, ".claude") ? [body] : [
    body.replaceAll(defaultTool, tool),
    body.replace(assignment, () => `tool=${quoted}\ntool="${'${LIFEOS_PREPUSH_TOOL:-$tool}'}"`),
  ];
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"]) delete env[name];
  const hooks: string[] = [];
  for (const tree of new Set([configRoot, join(configRoot, "LIFEOS", "USER")].filter(existsSync).map(realOrSelf))) {
    const git = (...args: string[]) => spawnSync("git", ["-C", tree, ...args], { encoding: "utf8", env, timeout: 20_000 });
    const top = git("rev-parse", "--show-toplevel");
    if (top.status !== 0 || realOrSelf(top.stdout.trim()) !== tree) continue;
    const override = git("config", "--get", "core.hooksPath");
    if (override.status === 0 && override.stdout.trim()) continue;
    const result = git("rev-parse", "--git-path", "hooks");
    if (result.status !== 0 || !result.stdout.trim()) continue;
    const hook = join(resolve(tree, result.stdout.trim()), "pre-push");
    if (lstatSync(hook, { throwIfNoEntry: false })?.isFile() && expected.includes(readFileSync(hook, "utf8"))) hooks.push(hook);
  }
  return [...new Set(hooks)];
}

/**
 * Services.ts resolves its tree from CLAUDE_CONFIG_DIR (Paths.getClaudeDir), never from this tool's
 * --config-root, so both service calls are handed the target root. Without it a custom-root uninstall
 * enumerates and removes the ambient profile's services and leaves the target's running.
 */
function servicesEnv(configRoot: string, { home, xdgConfigHome }: UninstallOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: configRoot, LIFEOS_DIR: join(configRoot, "LIFEOS") };
  delete env.CLAUDE_PLUGIN_ROOT;
  if (xdgConfigHome !== undefined) env.XDG_CONFIG_HOME = xdgConfigHome;
  return env;
}

function entries(dir: string): Dirent[] {
  try { return readdirSync(dir, { withFileTypes: true }); }
  catch (e) {
    if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return [];
    throw e;
  }
}

function systemdDir(home: string, xdgConfigHome?: string): string {
  return join(xdgConfigHome && isAbsolute(xdgConfigHome) ? xdgConfigHome : join(home, ".config"), "systemd", "user");
}

function unitPaths(file: string, platform: NodeJS.Platform): Array<{ path: string; configRoot: string | undefined }> {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  const text = readFileSync(file, "utf8");
  let fields: string[];
  if (platform === "darwin") {
    const xml = text.startsWith("bplist00")
      ? execFileSync("plutil", ["-convert", "xml1", "-o", "-", "--", file], { encoding: "utf8" })
      : text;
    fields = [...xml.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<string>([\s\S]*?)<\/string>/g)].map(([, value]) =>
      value!.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" })[entity]!));
  } else {
    const unescape = (value: string): string =>
      value.replace(/\\(["\\])/g, "$1").replaceAll("%%", "%").replaceAll("$$", () => "$");
    fields = [...text.replace(/\\\r?\n/g, " ").matchAll(/^\s*([A-Za-z]\w*)\s*=(.*)$/gm)].flatMap(([, key, value]) => {
      const raw = value!.trim();
      // Path directives can name a single path containing unquoted spaces.
      if (SYSTEMD_SINGLE_PATH.test(key!) && !/^["']/.test(raw)) return [unescape(raw)];
      return [...raw.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s"']+)/g)]
        .map(([, double, single, bare]) => unescape(double ?? single ?? bare!));
    });
  }
  return fields.flatMap((value) => {
    const field = value.trim();
    const raw = field.replace(/^(?:\w+=|(?:append|file|truncate):|[-+!@:|]+)(?=\/)/, "");
    if (!isAbsolute(raw)) return [];
    const path = resolve(raw);
    const root = field.startsWith("CLAUDE_CONFIG_DIR=") ? path : field.startsWith("LIFEOS_DIR=") ? dirname(path) : undefined;
    return [{ path, configRoot: root }];
  });
}

function devRootFor(path: string): string | undefined {
  for (const candidate of new Set([path, realOrSelf(path)])) {
    for (let dir = candidate; dir !== dirname(dir); dir = dirname(dir)) {
      if (detectDevTree(dir)) return dir;
    }
  }
}

function discoverServiceUnits(configRoot: string, home: string, platform: NodeJS.Platform, xdgConfigHome?: string) {
  const units: UninstallPlan["serviceUnits"] = [];
  const left: Array<{ label: string; reason: string }> = [];
  const dir = platform === "darwin" ? join(home, "Library", "LaunchAgents") :
    platform === "linux" ? systemdDir(home, xdgConfigHome) : null;
  if (!dir) return { units, left };
  const pattern = platform === "darwin" ? LAUNCHD_PLIST : SYSTEMD_UNIT;
  const realRoot = realOrSelf(configRoot);
  const roots = [configRoot, realRoot];
  const ownsPath = (path: string) => roots.some((root) => path === root || path.startsWith(root + "/")) || under(path, realRoot);
  // A watch can reference this install's linked data directory by its real path.
  const linkedData = ["USER", "MEMORY"].map((name) => realOrSelf(join(configRoot, "LIFEOS", name)))
    .filter((path) => !ownsPath(path));
  const groups = new Map<string, string[]>();
  for (const entry of entries(dir).sort((a, b) => a.name.localeCompare(b.name))) {
    if ((!entry.isFile() && !entry.isSymbolicLink()) || !pattern.test(entry.name)) continue;
    const file = join(realOrSelf(dir), entry.name);
    const label = entry.name.slice(0, entry.name.lastIndexOf("."));
    const group = groups.get(label) ?? [];
    group.push(file);
    groups.set(label, group);
  }
  for (const [label, files] of groups) {
    // Pathless units inherit ownership from their group.
    const pathsByFile = files.map((file) => unitPaths(file, platform));
    const paths = pathsByFile.flat();
    const devRoot = files.map(devRootFor).find(Boolean) ?? paths.map(({ path }) => devRootFor(path)).find(Boolean);
    const foreignRoots = [...new Set(paths.flatMap(({ path, configRoot: explicitRoot }) => {
      if (!explicitRoot && linkedData.some((dir) => under(path, dir))) return [];
      const root = explicitRoot ?? /^(.*?)\/LIFEOS(?:\/|$)/.exec(path)?.[1] ?? /^(.*?\/\.claude)(?:\/|$)/.exec(path)?.[1];
      return root && realOrSelf(root) !== realRoot ? [root] : [];
    }))];
    if (!devRoot && !foreignRoots.length && paths.length > 0
      && pathsByFile.every((references) => references.length === 0 || references.some(({ path }) => ownsPath(path)))) {
      units.push(...files.map((file) => ({ file, label })));
      continue;
    }
    const reference = foreignRoots.length ? "points to another config root: " + foreignRoots.join(", ") :
      paths.length ? "config root unverified (references " + paths.map(({ path }) => path).join(", ") + ")" : "no config root reference found";
    const group = files.join(", ");
    left.push({ label, reason: devRoot ? group + ": points to LifeOS source tree " + devRoot : group + ": " + reference });
  }
  return { units, left };
}

function startupLines(text: string, sources: string[], header: string): { removed: string[]; kept: string } {
  const lines = text.split("\n");
  const removed: string[] = [];
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === header && sources.includes(lines[i + 1]!)) removed.push(lines[i]!, lines[++i]!);
    else kept.push(lines[i]!);
  }
  return { removed, kept: kept.join("\n") };
}

function planHelm(home: string, lifeos: string, leftInPlace: string[], zdotdir?: string): UninstallPlan["helm"] {
  const result: UninstallPlan["helm"] = { links: [], restores: [], startup: [] };
  const terminal = join(lifeos, "DOCUMENTATION", "Terminal");
  const ghostty = join(home, ".config", "ghostty");
  const hammerspoon = join(home, ".hammerspoon");
  const configs: [string, string][] = [
    [join(ghostty, "config.ghostty"), "ghostty/config.ghostty"],
    [join(home, ".config", "kitty"), "kitty"],
    [join(home, ".config", "rex"), "rex"],
  ];
  const links: [string, string][] = [
    [join(home, ".local", "bin", "helm"), "bin/helm"],
    ...["lifeos.lua", "helm_keys.lua", "ghostty_links.lua"].map((name): [string, string] => [join(hammerspoon, name), `hammerspoon/${name}`]),
  ];
  for (const [file, rel] of [...configs, ...links]) {
    if (!isSymlink(file)) continue;
    const target = readlinkSync(file);
    const destination = resolve(dirname(file), target);
    const owned = join(terminal, rel);
    if (destination === owned || realOrSelf(destination) === realOrSelf(owned)) result.links.push({ file, target });
  }
  for (const [file] of configs) {
    if (!result.links.some((link) => link.file === file)) continue;
    const prefix = `${basename(file)}.pre-helm.`;
    const latest = entries(dirname(file)).filter((e) => e.name.startsWith(prefix) && /^\d{14}$/.test(e.name.slice(prefix.length)))
      .map((e) => e.name).sort().at(-1);
    if (latest) result.restores.push({ file, backup: join(dirname(file), latest) });
  }

  const zshrc = join(zdotdir || home, ".zshrc");
  const layer = join(terminal, "zsh", "lifeos.zsh");
  if (!refuseLinkedWrite(zshrc, leftInPlace) && existsSync(zshrc)) {
    const text = readFileSync(zshrc, "utf8");
    const header = "# LifeOS shell layer (terminal): aliases, the herdr wrapper, the splash.";
    if (text.includes(header)) {
      const sources = [...new Set([layer, realOrSelf(layer)])].map((path) =>
        execFileSync("bash", ["-c", 'printf "[[ -f %q ]] && source %q" "$1" "$1"', "bash", path], { encoding: "utf8" }));
      const { removed } = startupLines(text, sources, header);
      if (removed.length) result.startup.push({ file: zshrc, sources, header, lines: removed });
    }
  }
  const init = join(hammerspoon, "init.lua");
  const lifeosLua = join(hammerspoon, "lifeos.lua");
  if (result.links.some(({ file }) => file === lifeosLua) && !refuseLinkedWrite(init, leftInPlace) && existsSync(init)) {
    const header = "-- LifeOS hotkeys (terminal): new session, voice mute, voice mode.";
    const sources = ['pcall(require, "lifeos")'];
    const { removed } = startupLines(readFileSync(init, "utf8"), sources, header);
    if (removed.length) result.startup.push({ file: init, sources, header, lines: removed, requiresRemovedLink: lifeosLua });
  }
  return result;
}

export function planUninstall(o: UninstallOptions): UninstallPlan {
  const now = o.now ?? new Date();
  const platform = o.platform ?? process.platform;
  const xdgConfigHome = o.xdgConfigHome ?? process.env.XDG_CONFIG_HOME;
  const configRoot = resolve(o.configRoot);
  const trash = o.trash ? resolve(o.trash) : join(o.home, `.lifeos-uninstalled-${now.toISOString().replace(/[:.]/g, "-")}`);
  const plan: UninstallPlan = {
    ok: true, configRoot, configDir: o.configDir, trash,
    hooks: { remove: [], keepForeign: 0, manifestPresent: false },
    settings: { present: false, removeKeys: [], keepModified: [], removeAllow: 0, removeAllowEntries: [], removePermissionKeys: [], removeEnv: [], removeStatusLine: false, removeSpinnerKeys: [] },
    trees: { move: [], unlink: [], keepUserSkills: [], keepUserFiles: [], sharedHashes: {} },
    alias: [], gitHooks: [], services: null, serviceUnits: [],
    helm: { links: [], restores: [], startup: [] },
    userData: { path: o.configDir, action: o.purgeUser ? "move" : "keep" },
    leftInPlace: [], notes: [],
  };
  const refuse = (why: string): UninstallPlan => { plan.ok = false; plan.refused = why; return plan; };

  if (detectDevTree(configRoot)) return refuse(`${configRoot} is a LifeOS source tree (dev-tree marker present) — Uninstall never runs against the author's source. There is no override.`);
  // Uninstall moves/unlinks under configRoot and, with --purge-user, the data home: neither may
  // resolve into a maintainer install (a clean configRoot with --config-dir at the real data home).
  const devHit = findDevWriteViolation([configRoot, o.configDir], [configRoot]);
  if (devHit) return refuse(`${devHit.target} resolves to ${devHit.resolved}, inside the LifeOS dev install at ${devHit.devRoot} (source tree) — Uninstall never runs against the author's source. There is no override.`);
  if (under(trash, configRoot)) return refuse(`--trash ${trash} is inside the config root it is emptying`);
  if (o.purgeUser && under(trash, o.configDir)) return refuse(`--trash ${trash} is inside the data home --purge-user moves into it`);

  // ── trees ──
  const lifeos = join(configRoot, "LIFEOS");
  if (isSymlink(lifeos)) return refuse(`${lifeos} is a symlink; refusing to uninstall a linked runtime tree.`);
  if (existsSync(lifeos)) {
    for (const link of ["USER", "MEMORY"]) {
      const lp = join(lifeos, link);
      if (isSymlink(lp)) plan.trees.unlink.push(lp);
      else if (isRealDir(lp) && !o.purgeUser) return refuse(`${lp} is a real directory, not a symlink into the data home — that is user data (identity, TELOS, memory). Pass --purge-user to move it into the trash with the rest, or relocate it first. Nothing was changed.`);
    }
    plan.trees.move.push(lifeos);
  }
  const renderManifest = loadRenderManifest(configRoot);
  for (const d of SHARED_DIRS) {
    const dir = join(configRoot, d);
    if (!existsSync(dir) && !isSymlink(dir)) continue;
    // A symlinked shared dir points at the user's own tree: walking it would move files out of that
    // tree, so it is never walked. The link and whatever the installer wrote through it stay put.
    if (isSymlink(dir)) { plan.leftInPlace.push(`${dir}: a symlink to ${realOrSelf(dir)}, never walked, so nothing in that directory moves; remove LifeOS files from it yourself`); continue; }
    const payloadDir = join(o.skillRoot, "install", d);
    const present = listFiles(dir);
    if (!existsSync(payloadDir)) {
      plan.notes.push(`payload ${d}/ listing not found — nothing under ${d}/ is attributed to LifeOS, all of it stays`);
      plan.trees.keepUserFiles.push(...present.map((rel) => join(dir, rel)));
      continue;
    }
    const mine: string[] = [];
    for (const rel of present) {
      const file = join(dir, rel);
      const target = readSharedFile(configRoot, file);
      const source = target && readSharedFile(o.skillRoot, join(payloadDir, rel));
      const spans = renderManifest.files.get(join(d, rel).split(sep).join("/"));
      if (source && target && (source.equals(target) || matchesRecordedIdentityRender(source, target, spans))) {
        plan.trees.sharedHashes[file] = hashBytes(target);
        mine.push(file);
      } else plan.trees.keepUserFiles.push(file);
    }
    if (mine.length && mine.length === present.length) plan.trees.move.push(dir);
    else plan.trees.move.push(...mine);
  }
  const claudeMd = join(configRoot, "CLAUDE.md");
  if (existsSync(claudeMd)) {
    const text = isSymlink(claudeMd) ? "" : readFileSync(claudeMd, "utf-8");
    const legacyRoutingFile = /^# LifeOS \d+(?:\.\d+)+ — the Life Operating System\r?\n@LIFEOS\/DOCUMENTATION\/ARCHITECTURE_SUMMARY\.md\r?\n?$/.test(text);
    if (legacyRoutingFile || isLifeosClaudeTemplate(text)) plan.trees.move.push(claudeMd);
    else {
      plan.trees.keepUserFiles.push(claudeMd);
      if (isLifeosClaudeMd(text)) plan.notes.push(`${claudeMd} has LifeOS routing markers but its contents are unverified; kept in place`);
    }
  }
  const ckpt = join(configRoot, "checkpoint-repos.txt");
  if (existsSync(ckpt)) plan.trees.move.push(ckpt);
  // install.sh writes the setup state and the skill backups beside the config root's own files (installer ISC-94).
  const installerState = new Set([".lifeos-overlay-backups", ".lifeos-setup.json", ".lifeos-skill-backups"]);
  try { for (const e of readdirSync(configRoot)) if (e.startsWith(".retired-") || installerState.has(e)) plan.trees.move.push(join(configRoot, e)); } catch { /* unreadable root */ }
  const pkg = join(configRoot, "package.json"), shippedPkg = join(o.skillRoot, "install", "package.json");
  if (existsSync(pkg) && existsSync(shippedPkg) && deepEqual(readJson(pkg), readJson(shippedPkg))) {
    for (const f of ["package.json", "bun.lock", "bun.lockb", "node_modules"]) { const p = join(configRoot, f); if (existsSync(p)) plan.trees.move.push(p); }
  } else if (existsSync(pkg)) plan.leftInPlace.push(`${pkg}: differs from the shipped package.json, so the runtime bundle (package.json, lockfile, node_modules) stays`);
  const payloadSkills = join(o.skillRoot, "install", "skills");
  const skillsDir = join(configRoot, "skills");
  if (existsSync(skillsDir)) {
    const shipped = new Set(existsSync(payloadSkills) ? readdirSync(payloadSkills) : []);
    shipped.add(basename(o.skillRoot));
    for (const s of readdirSync(skillsDir)) { if (shipped.has(s)) plan.trees.move.push(join(skillsDir, s)); else plan.trees.keepUserSkills.push(s); }
    if (!existsSync(payloadSkills)) plan.notes.push("payload skills list not found — only the LifeOS skill directory itself is removed from skills/");
  }
  // Every move renames an entry of a directory inside the config root. A parent that resolves
  // elsewhere (a symlinked skills/, say) would carry the user's own files out, so the plan refuses.
  const escapes = plan.trees.move.find((m) => !under(dirname(m), configRoot));
  if (escapes) return refuse(`${escapes} sits in ${realOrSelf(dirname(escapes))}, outside the config root ${configRoot} (a symlinked directory); moving it would take files from outside the install. Replace that symlink with a real directory or remove it first. Nothing was changed.`);
  // The data home must not be inside anything that moves unless the user asked for that.
  if (!o.purgeUser && existsSync(o.configDir)) {
    const hit = plan.trees.move.find((m) => under(o.configDir, m));
    if (hit) return refuse(`the data home ${o.configDir} resolves inside ${hit}, which the uninstall would move. Pass --purge-user to move it deliberately, or relocate it first. Nothing was changed.`);
  }

  // ── settings.json ──
  const settingsPath = join(configRoot, "settings.json");
  const settings = refuseLinkedWrite(settingsPath, plan.leftInPlace) ? null : readJson(settingsPath);
  const templatePath = join(o.skillRoot, "install", "settings.system.json");
  const template = existsSync(templatePath) ? expandTemplate(readJson(templatePath) ?? {}, o.home, o.configRoot) : null;
  const enhancements = readJson(join(o.skillRoot, "install", "settings.enhancements.json"));
  if (!template) plan.notes.push(`template ${templatePath} not found — settings keys cannot be matched, only hook entries are pruned`);
  if (settings) {
    plan.settings.present = true;
    const { keys, present } = manifestKeys(o.skillRoot, configRoot);
    plan.hooks.manifestPresent = present;
    if (!present) plan.notes.push("payload hooks.json not found — hook entries that cannot be attributed are LEFT IN PLACE (a path guess is how a user's own hook gets deleted); only entries running scripts under LIFEOS/ and the Pulse http hooks are removed");
    const httpAllowed = ((template?.allowedHttpHookUrls as string[] | undefined) ?? []).map((u) => u.replace(/\*$/, ""));
    const lifeosTree = norm(lifeos) + "/";
    const hooks = (settings.hooks ?? {}) as HooksMap;
    for (const [event, groups] of Object.entries(hooks)) {
      for (const g of groups ?? []) {
        for (const h of g.hooks ?? []) {
          const key = hookKey(h as never, configRoot);
          const matcher = g.matcher ?? "";
          if (present && keys.has(key)) plan.hooks.remove.push({ event, matcher, key, by: "manifest" });
          else if (typeof h.command === "string" && scriptPaths(h.command, o.home).some((s) => s.startsWith(lifeosTree))) plan.hooks.remove.push({ event, matcher, key, by: "lifeos-tree" });
          else if (h.type === "http" && typeof h.url === "string" && httpAllowed.some((u) => h.url!.startsWith(u))) plan.hooks.remove.push({ event, matcher, key, by: "pulse-http" });
          else plan.hooks.keepForeign++;
        }
      }
    }
    if (template) {
      for (const [k, v] of Object.entries(template)) {
        if (["hooks", "env", "permissions", "$schema", "statusLine", "skipDangerousModePermissionPrompt", "skipAutoPermissionPrompt"].includes(k)) continue;
        if (!(k in settings)) continue;
        if (deepEqual(settings[k], v)) plan.settings.removeKeys.push(k);
        else plan.settings.keepModified.push(k);
      }
      const tplPerm = (template.permissions ?? {}) as Record<string, unknown>;
      const curPerm = (settings.permissions ?? {}) as Record<string, unknown>;
      const tplAllow = new Set(((tplPerm.allow as unknown[]) ?? []).map((x) => JSON.stringify(x)));
      plan.settings.removeAllowEntries = ((curPerm.allow as unknown[]) ?? []).map((x) => JSON.stringify(x)).filter((x) => tplAllow.has(x));
      plan.settings.removeAllow = plan.settings.removeAllowEntries.length;
      for (const k of ["defaultMode", "ask", "additionalDirectories"]) if (k in curPerm && k in tplPerm && deepEqual(curPerm[k], tplPerm[k])) plan.settings.removePermissionKeys.push(k);
      if (Array.isArray(curPerm.deny) && (curPerm.deny as unknown[]).length) plan.leftInPlace.push("permissions.deny: never pruned — removing a deny rule widens permissions");
      // the skip flags leave only together with defaultMode; otherwise a user is left in auto mode with the prompts off
      const modeGoes = plan.settings.removePermissionKeys.includes("defaultMode") || !("defaultMode" in curPerm);
      for (const k of ["skipDangerousModePermissionPrompt", "skipAutoPermissionPrompt"]) {
        if (!(k in settings) || !(k in template)) continue;
        if (modeGoes && deepEqual(settings[k], template[k])) plan.settings.removeKeys.push(k);
        else plan.leftInPlace.push(`${k}: kept because permissions.defaultMode stays`);
      }
      const tplEnv = (template.env ?? {}) as Record<string, unknown>;
      const curEnv = (settings.env ?? {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(tplEnv)) if (k in curEnv && deepEqual(curEnv[k], v)) plan.settings.removeEnv.push(k);
      for (const k of plan.settings.keepModified.filter((k) => ["autoMode", "principal", "dynamicContext", "voiceEnabled", "preferences"].includes(k))) {
        plan.leftInPlace.push(`${k}: LifeOS-only key kept because it differs from the template (autoMode carries permission-widening rules — review it)`);
      }
    }
    const sl = settings.statusLine as { command?: string } | undefined;
    if (sl && typeof sl.command === "string" && scriptPaths(sl.command, o.home).some((s) => s.startsWith(lifeosTree))) plan.settings.removeStatusLine = true;
    if (enhancements) for (const k of ["spinnerVerbs", "spinnerTipsOverride"]) if (k in settings && deepEqual(settings[k], enhancements[k])) plan.settings.removeSpinnerKeys.push(k);
  } else plan.notes.push(`no settings.json at ${settingsPath}`);

  // ── aliases ──
  const rcFiles = o.rcFiles ?? [...RC_NAMES.map((n) => join(o.home, n)), join(o.home, FISH_FN)];
  for (const rc of rcFiles) {
    if (refuseLinkedWrite(rc, plan.leftInPlace)) continue;
    if (!existsSync(rc)) continue;
    const text = readFileSync(rc, "utf8");
    if (rc.endsWith("lifeos.fish")) {
      if (!isSymlink(rc) && profileFishFunction(text, configRoot, o.home)) plan.alias.push({ file: rc, lines: text.split("\n") });
      continue;
    }
    const lines = profileAliases(text, configRoot, o.home);
    if (lines.length) plan.alias.push({ file: rc, lines });
  }
  plan.gitHooks = ownedPushHooks(configRoot, o.home);

  // ── services ──
  let excludedServiceLabels: Set<string>;
  try {
    const discovered = discoverServiceUnits(configRoot, o.home, platform, xdgConfigHome);
    plan.serviceUnits = discovered.units;
    plan.leftInPlace.push(...discovered.left.map(({ reason }) => reason));
    excludedServiceLabels = new Set(discovered.left.map(({ label }) => label));
    plan.helm = planHelm(o.home, lifeos, plan.leftInPlace, o.zdotdir);
  } catch (e) { return refuse(e instanceof Error ? e.message : String(e)); }
  const extraTargets = [
    ...plan.serviceUnits.map(({ file }) => dirname(file)),
    ...plan.helm.links.map(({ file }) => dirname(file)),
    ...plan.helm.restores.map(({ file }) => dirname(file)),
    ...plan.helm.startup.map(({ file }) => file),
    ...plan.alias.map(({ file }) => file.endsWith("lifeos.fish") ? dirname(file) : file),
  ];
  const externalDevHit = findDevWriteViolation(extraTargets, [configRoot]);
  if (externalDevHit) return refuse(`${externalDevHit.target} resolves inside the LifeOS source tree ${externalDevHit.devRoot}`);

  const services = join(lifeos, "TOOLS", "Services.ts");
  if (existsSync(services)) {
    let labels: string[] = [];
    let uninstall: string[] = [];
    const env = servicesEnv(configRoot, o);
    const onDisk = new Set(plan.serviceUnits.map(({ label }) => label));
    try {
      const out = execFileSync("bun", [services, "status"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env });
      labels = [...new Set([...out.matchAll(SERVICE_LABEL_RE)].map((m) => m[1]!))];
      const defaultDir = systemdDir(o.home);
      const customSystemdDir = platform === "linux" && realOrSelf(systemdDir(o.home, xdgConfigHome)) !== realOrSelf(defaultDir);
      const candidates = labels.filter((label) => {
        if (excludedServiceLabels.has(label)) return false;
        if (!customSystemdDir) return true;
        // Some registry uninstallers hardcode this directory. Check the specific names
        // they could remove without discovering any units outside the active directory.
        const inactive = ["service", "timer", "path"].map((ext) => join(defaultDir, `${label}.${ext}`))
          .filter((file) => lstatSync(file, { throwIfNoEntry: false }));
        plan.leftInPlace.push(...inactive.map((file) => `${file}: outside the active systemd user unit directory`));
        return inactive.length === 0;
      });
      const discovered = candidates.filter((label) => onDisk.has(label));
      const custom = new Set<string>();
      if (discovered.length) {
        // The registry's dry preview lists each label and its cleanup command.
        const preview = execFileSync("bun", [services, "uninstall", "--only", discovered.join(",")], { encoding: "utf8", stdio: "pipe", env });
        for (const [, label, command] of preview.matchAll(/^  (\S+): (.+)$/gm)) {
          if (command !== "launchctl bootout / systemctl --user disable --now, then delete its plist or unit files") custom.add(label!);
        }
      }
      labels = candidates;
      uninstall = labels.filter((label) => !onDisk.has(label) || custom.has(label));
    } catch (e) {
      labels = ["<enumeration failed>"];
      plan.notes.push(`Services.ts enumeration failed (${e instanceof Error ? e.message.split("\n")[0] : String(e)}) — --apply will refuse`);
    }
    plan.services = { command: uninstall.length ? ["bun", services, "uninstall", "--only", uninstall.join(","), "--yes"] : [], labels };
    if (platform === "win32" && existsSync(join(lifeos, "PULSE", "manage.ps1"))) plan.notes.push(`win32: the Pulse scheduled task is unregistered via powershell -File ${join(lifeos, "PULSE", "manage.ps1")} uninstall`);
  }

  // ── known leftovers ──
  if (plan.helm.links.length || plan.helm.startup.length) {
    plan.leftInPlace.push("herdr select-above plugin link, if installed: remove it through herdr");
    if (platform === "darwin") plan.leftInPlace.push("Ghostty NSUserKeyEquivalents written with defaults, if set: review them in the macOS preferences");
  }
  if (platform === "darwin") {
    const helmApp = join(o.home, "Applications", "Helm.app");
    const menuBarApp = join(o.home, "Library", "Application Support", "LifeOS", "Helpers.noindex", "LifeOS Pulse.app");
    for (const app of [helmApp, menuBarApp]) if (lstatSync(app, { throwIfNoEntry: false })) plan.leftInPlace.push(`${app}: app bundle kept`);
  }
  plan.leftInPlace.push(`${join(configRoot, ".env")}: never touched — it may hold credentials the user owns`);
  plan.leftInPlace.push(`${join(configRoot, ".gitignore")} capture rules and the config-root git repo (if the installer initialised one): kept`);
  plan.leftInPlace.push("settings.json backups written by the installer (settings.json.backup-*, .lifeos-backup-*): kept");
  if (o.purgeUser) for (const f of listFiles(o.configDir)) if (/(^|\/)\.env(\.|$)/.test(norm(f))) plan.notes.push(`--purge-user moves a credentials file: ${join(o.configDir, f)}`);
  plan.notes.push(`nothing is deleted — everything removed is moved under ${trash} (mode 0700); remove that directory yourself when satisfied`);
  return plan;
}

/** rename when the volumes match; copy + verify + remove when they do not (EXDEV). Never a bare delete. */
export function moveOut(src: string, dst: string): "renamed" | "copied" {
  mkdirSync(join(dst, ".."), { recursive: true, mode: 0o700 });
  if (lstatSync(dst, { throwIfNoEntry: false })) throw new Error(`trash already contains ${dst}`);
  try { renameSync(src, dst); return "renamed"; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    cpSync(src, dst, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    const diff = copyMismatch(src, dst);
    if (diff) throw new Error(`cross-volume copy of ${src} not verified (${diff}) — source left in place`);
    rmSync(src, { recursive: true, force: false });
    return "copied";
  }
}

/** Two regular files hold the same bytes, read in chunks so a large file never loads whole. */
function sameBytes(a: string, b: string): boolean {
  if (statSync(a).size !== statSync(b).size) return false;
  const fa = openSync(a, "r"), fb = openSync(b, "r");
  try {
    const ba = Buffer.alloc(1 << 20), bb = Buffer.alloc(1 << 20);
    for (;;) {
      const na = readSync(fa, ba, 0, ba.length, null), nb = readSync(fb, bb, 0, bb.length, null);
      if (na !== nb || !ba.subarray(0, na).equals(bb.subarray(0, nb))) return false;
      if (na === 0) return true;
    }
  } finally { closeSync(fa); closeSync(fb); }
}

/**
 * The first way dst fails to be a faithful copy of src, or null: the same relative paths, each
 * symlink with the same target (copied verbatim), each regular file with the same bytes.
 */
export function copyMismatch(src: string, dst: string): string | null {
  const one = (s: string, d: string, rel: string): string | null => {
    const ss = lstatSync(s), ds = lstatSync(d, { throwIfNoEntry: false });
    if (!ds) return `${rel} missing from the copy`;
    if (ss.isSymbolicLink()) return ds.isSymbolicLink() && readlinkSync(s) === readlinkSync(d) ? null : `${rel} symlink differs`;
    if (ss.isFile()) return ds.isFile() && sameBytes(s, d) ? null : `${rel} content differs`;
    return null;
  };
  if (!lstatSync(src).isDirectory()) return one(src, dst, basename(src));
  const want = listFiles(src), got = new Set(listFiles(dst));
  if (got.size !== want.length) return `${got.size}/${want.length} files`;
  for (const rel of want) {
    if (!got.has(rel)) return `${rel} missing from the copy`;
    const why = one(join(src, rel), join(dst, rel), rel);
    if (why) return why;
  }
  return null;
}

function moveToTrash(src: string, trash: string, configRoot: string): string {
  const rel = relative(configRoot, src);
  if (!rel || rel.startsWith("..")) throw new Error(`refusing to move ${src}: not inside ${configRoot}`);
  if (!under(dirname(src), configRoot)) throw new Error(`refusing to move ${src}: its directory resolves to ${realOrSelf(dirname(src))}, outside ${configRoot}`);
  return moveIntoTrash(src, trash, join(trash, "config-root", rel));
}

export interface UninstallReport {
  ok: boolean; trash: string; step: string; error?: string;
  moved: string[]; unlinked: string[]; settingsBackup: string | null; rcBackups: string[]; services: string | null; userData: string | null;
  restored: Array<{ file: string; backup: string }>;
  leftInPlace: string[];
  followUp?: string;
}

function moveHostFile(file: string, trash: string): string {
  invariant(isAbsolute(file) && resolve(file) === file, "host file path is absolute and normalized");
  return moveIntoTrash(file, trash, join(trash, "host", file));
}

function moveIntoTrash(src: string, trash: string, target: string): string {
  const dst = unlinkedPath(trash, target, true);
  moveOut(src, dst);
  return dst;
}

function unloadUnits(units: UninstallPlan["serviceUnits"], platform: NodeJS.Platform, env: NodeJS.ProcessEnv): void {
  invariant(platform === "darwin" || platform === "linux", "discovered units belong to launchd or systemd");
  if (platform === "linux") {
    const trigger = /\.(?:path|timer)$/;
    const ordered = [...units].sort((a, b) => a.label.localeCompare(b.label)
      || Number(trigger.test(b.file)) - Number(trigger.test(a.file)));
    for (const { file } of ordered) {
      const name = basename(file);
      const result = spawnSync("systemctl", ["--user", "disable", "--now", name], { encoding: "utf8", env: { ...env, LC_ALL: "C" } });
      if (result.error) throw result.error;
      if (result.status === 0) continue;
      if (result.status !== null && /\b(?:unit(?: file)?\b[^\n]*\b(?:not loaded|not found|does not exist)|no such unit)\b/i.test(result.stderr)) continue;
      throw new Error(`systemctl --user disable --now ${name} failed: ${result.stderr.trim()}`);
    }
    return;
  }
  const domain = `gui/${process.getuid!()}`;
  for (const { label } of units) {
    const target = `${domain}/${label}`;
    const bootout = spawnSync("launchctl", ["bootout", target], { encoding: "utf8", env });
    if (bootout.error) throw bootout.error;
    if (bootout.status === 0) continue;
    // An inactive plist still belongs in the trash. A failed bootout of a live job blocks the move.
    const probe = spawnSync("launchctl", ["print", target], { encoding: "utf8", env });
    if (probe.error) throw probe.error;
    if (probe.status !== 0 && /Could not find (?:service|domain)/i.test(probe.stderr)) continue;
    throw new Error(`launchctl bootout ${target} failed: ${bootout.stderr.trim()}`);
  }
}

function applyHelm(plan: UninstallPlan, report: UninstallReport): void {
  const removedLinks = new Set<string>();
  for (const { file, target } of plan.helm.links) {
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    if (!isSymlink(file) || readlinkSync(file) !== target) throw new Error(`Helm link changed since planning: ${file}`);
    report.moved.push(moveHostFile(file, plan.trash));
    removedLinks.add(file);
  }
  for (const entry of plan.helm.restores) {
    const { file, backup } = entry;
    invariant(dirname(file) === dirname(backup), "Helm restores backups beside the original config");
    invariant(plan.helm.links.some((link) => link.file === file), "each Helm restore has a planned link removal");
    if (!removedLinks.has(file)) continue;
    if (lstatSync(file, { throwIfNoEntry: false })) throw new Error(`cannot restore Helm backup over ${file}`);
    renameSync(backup, file);
    report.restored.push(entry);
  }
  for (const { file, sources, header, requiresRemovedLink } of plan.helm.startup) {
    if (requiresRemovedLink && !removedLinks.has(requiresRemovedLink)) continue;
    if (refuseLinkedWrite(file, report.leftInPlace) || !existsSync(file)) continue;
    const { removed, kept } = startupLines(readFileSync(file, "utf8"), sources, header);
    if (!removed.length) continue;
    const backup = `${file}.lifeos-uninstall-backup-${Date.now()}-helm`;
    copyFileSync(file, backup, constants.COPYFILE_EXCL);
    report.rcBackups.push(backup);
    if (!refuseLinkedWrite(file, report.leftInPlace)) atomicWriteText(file, kept);
  }
}

export function applyUninstall(plan: UninstallPlan, o: UninstallOptions): UninstallReport {
  if (!plan.ok) throw new Error(plan.refused ?? "plan not ok");
  const platform = o.platform ?? process.platform;
  const configRoot = plan.configRoot;
  invariant(configRoot === resolve(o.configRoot), "uninstall applies to the config root it planned");
  const report: UninstallReport = { ok: false, trash: plan.trash, step: "start", moved: [], unlinked: [], settingsBackup: null, rcBackups: [], services: null, userData: null, restored: [],
    leftInPlace: [...plan.leftInPlace, ...plan.trees.keepUserFiles] };
  let trashLock: string | undefined;
  try {
    const rel = relative(resolve(o.home), plan.trash);
    const insideHome = rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
    if (!insideHome && realOrSelf(plan.trash) !== resolve(plan.trash)) throw new Error(`trash resolves through a symlink: ${plan.trash}`);
    let anchor = insideHome ? resolve(o.home) : dirname(plan.trash);
    while (!existsSync(anchor) && dirname(anchor) !== anchor) anchor = dirname(anchor);
    const trash = privateDirectory(anchor, plan.trash);
    if (under(trash, configRoot) || (o.purgeUser && under(trash, o.configDir))) throw new Error(`trash overlaps a tree being uninstalled: ${trash}`);
    const lock = join(trash, ".uninstall-in-progress");
    mkdirSync(lock, { mode: 0o700 });
    trashLock = lock;
    unlinkedPath(configRoot, join(configRoot, "LIFEOS"));

    // 1. services — failures stop the run before moving runtime files.
    report.step = "services";
    const serviceEnv = servicesEnv(configRoot, o);
    if (plan.services?.labels.includes("<enumeration failed>")) throw new Error("services could not be enumerated (Services.ts status failed) — nothing was moved or changed. Run `bun LIFEOS/TOOLS/Services.ts status` and fix that first.");
    if (plan.serviceUnits.length) unloadUnits(plan.serviceUnits, platform, serviceEnv);
    // Custom uninstallers can remove their unit files. Preserve the planned copies first.
    for (const { file } of plan.serviceUnits) {
      if (lstatSync(file, { throwIfNoEntry: false })) report.moved.push(moveHostFile(file, plan.trash));
    }
    if (plan.services) {
      if (plan.services.command.length) {
        const output = execFileSync(plan.services.command[0]!, plan.services.command.slice(1), { encoding: "utf8", stdio: "pipe", env: serviceEnv });
        const failure = output.split("\n").find((line) => /^\s*\S+ … ⚠/.test(line));
        if (failure) throw new Error(`service cleanup failed: ${failure.trim()}`);
        const status = execFileSync("bun", [join(configRoot, "LIFEOS", "TOOLS", "Services.ts"), "status", "--json"], { encoding: "utf8", stdio: "pipe", env: serviceEnv });
        // Older registries print their status table even when passed --json.
        if (status.trimStart().startsWith("[")) {
          const labels = new Set(plan.services.labels);
          const rows = JSON.parse(status) as { label: string; loaded: boolean }[];
          const loaded = rows.filter((row) => row.loaded && labels.has(row.label));
          if (loaded.length) throw new Error(`services still loaded after cleanup: ${loaded.map((row) => row.label).join(", ")}`);
        }
      }
      if (platform === "win32") {
        const ps1 = join(configRoot, "LIFEOS", "PULSE", "manage.ps1");
        if (existsSync(ps1)) execFileSync("powershell", ["-NoProfile", "-File", ps1, "uninstall"], { stdio: "pipe" });
      }
    }
    if (plan.serviceUnits.length && platform === "linux") {
      execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe", env: serviceEnv });
    }
    if (plan.services || plan.serviceUnits.length) {
      const labels = new Set([...(plan.services?.labels ?? []), ...plan.serviceUnits.map(({ label }) => label)]);
      report.services = labels.size ? `uninstalled: ${[...labels].join(", ")}` : "none registered";
    }

    report.step = "helm";
    applyHelm(plan, report);

    report.step = "git-hooks";
    if (plan.gitHooks.length) {
      const stillOwned = new Set(ownedPushHooks(configRoot, o.home));
      for (const hook of plan.gitHooks) {
        if (stillOwned.has(hook)) report.moved.push(moveHostFile(hook, plan.trash));
        else if (lstatSync(hook, { throwIfNoEntry: false })) throw new Error(`pre-push hook changed since planning: ${hook}`);
      }
    }

    // 2. symlinks out of the tree — unlink only; the targets are user data.
    report.step = "unlink";
    for (const lp of plan.trees.unlink) {
      unlinkedPath(configRoot, dirname(lp));
      if (!isSymlink(lp)) throw new Error(`data link changed since planning: ${lp}`);
      unlinkSync(lp);
      report.unlinked.push(lp);
    }

    // 3. trees and files → trash. Before settings, so a failed move leaves a coherent install.
    report.step = "move";
    const matchesPlan = (file: string) => {
      const hash = plan.trees.sharedHashes[file];
      return !!hash && sharedHash(configRoot, file) === hash;
    };
    const moveVerified = (file: string) => {
      if (matchesPlan(file)) report.moved.push(moveToTrash(file, plan.trash, configRoot));
      else report.leftInPlace.push(`${file}: content changed since uninstall planning`);
    };
    const sharedDirs = SHARED_DIRS.map((dir) => join(configRoot, dir));
    for (const p of plan.trees.move) {
      if (!existsSync(p) && !isSymlink(p)) continue;
      if (sharedDirs.includes(p)) {
        if (!isRealDir(p)) {
          report.leftInPlace.push(`${p}: shared directory changed since uninstall planning`);
          continue;
        }
        // Use a strict listing here. An unreadable directory must never hide
        // entries that would move along with otherwise verified files.
        const entries = readdirSync(p, { recursive: true, withFileTypes: true });
        const files = entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
        const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name) + sep);
        const planned = Object.keys(plan.trees.sharedHashes).filter((file) => file.startsWith(p + sep));
        if (files.length === planned.length && files.every(matchesPlan) && dirs.every((dir) => planned.some((file) => file.startsWith(dir)))) {
          report.moved.push(moveToTrash(p, plan.trash, configRoot));
        } else {
          for (const file of files) moveVerified(file);
          report.leftInPlace.push(`${p}: kept shared directory containing unverified entries`);
        }
      } else if (sharedDirs.some((dir) => p.startsWith(dir + sep))) {
        moveVerified(p);
      } else report.moved.push(moveToTrash(p, plan.trash, configRoot));
    }

    // 4. settings.json — prune from the PLAN only (the skill root is in the trash by now), atomic write.
    report.step = "settings";
    const settingsPath = join(configRoot, "settings.json");
    const settings = refuseLinkedWrite(settingsPath, report.leftInPlace) ? null : readJson(settingsPath);
    if (settings && plan.settings.present) {
      const backup = `${settingsPath}.lifeos-uninstall-backup-${Date.now()}`;
      copyFileSync(settingsPath, backup, constants.COPYFILE_EXCL);
      report.settingsBackup = backup;
      const removeKeys = new Set(plan.hooks.remove.map((r) => `${r.event}|${r.matcher}|${r.key}`));
      const hooks = (settings.hooks ?? {}) as HooksMap;
      for (const [event, groups] of Object.entries(hooks)) {
        const kept: HookGroup[] = [];
        for (const g of groups ?? []) {
          const hs = (g.hooks ?? []).filter((h) => !removeKeys.has(`${event}|${g.matcher ?? ""}|${hookKey(h as never, configRoot)}`));
          if (hs.length) kept.push({ ...g, hooks: hs });
        }
        if (kept.length) hooks[event] = kept; else delete hooks[event];
      }
      if (Object.keys(hooks).length === 0) delete settings.hooks;
      for (const k of plan.settings.removeKeys) delete settings[k];
      if (plan.settings.removeStatusLine) delete settings.statusLine;
      for (const k of plan.settings.removeSpinnerKeys) delete settings[k];
      const curPerm = settings.permissions as Record<string, unknown> | undefined;
      if (curPerm) {
        const gone = new Set(plan.settings.removeAllowEntries);
        if (Array.isArray(curPerm.allow)) curPerm.allow = (curPerm.allow as unknown[]).filter((x) => !gone.has(JSON.stringify(x)));
        if (Array.isArray(curPerm.allow) && (curPerm.allow as unknown[]).length === 0) delete curPerm.allow;
        for (const k of plan.settings.removePermissionKeys) delete curPerm[k];
        if (Object.keys(curPerm).length === 0) delete settings.permissions;
      }
      const curEnv = settings.env as Record<string, unknown> | undefined;
      if (curEnv) { for (const k of plan.settings.removeEnv) delete curEnv[k]; if (Object.keys(curEnv).length === 0) delete settings.env; }
      if (!refuseLinkedWrite(settingsPath, report.leftInPlace)) atomicWriteText(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    }

    // 5. alias lines and the fish function.
    report.step = "aliases";
    for (const { file, lines } of plan.alias) {
      if (refuseLinkedWrite(file, report.leftInPlace)) continue;
      const text = readFileSync(file, "utf8");
      if (file.endsWith("lifeos.fish")) {
        if (!isSymlink(file) && text === lines.join("\n") && profileFishFunction(text, configRoot, o.home)) {
          report.moved.push(moveIntoTrash(file, plan.trash, join(plan.trash, "fish", "lifeos.fish")));
        }
        continue;
      }
      const owned = new Set(profileAliases(text, configRoot, o.home));
      const planned = new Set(lines);
      const kept = text.split("\n").filter((line) => !(owned.has(line) && planned.has(line))).join("\n");
      if (kept === text) continue;
      const backup = `${file}.lifeos-uninstall-backup-${Date.now()}`;
      copyFileSync(file, backup, constants.COPYFILE_EXCL);
      report.rcBackups.push(backup);
      if (!refuseLinkedWrite(file, report.leftInPlace)) atomicWriteText(file, kept);
    }

    // 6. user data — only on explicit request, and still a move.
    report.step = "user-data";
    if (plan.userData.action === "move" && existsSync(o.configDir)) report.userData = moveIntoTrash(o.configDir, plan.trash, join(plan.trash, "user-data"));
    else report.userData = `kept at ${o.configDir}`;

    report.step = "done";
    report.ok = true;
    const trashedSkill = join(plan.trash, "config-root", "skills", basename(o.skillRoot));
    if (existsSync(trashedSkill)) report.followUp = `the tool itself is now in the trash; a later --purge-user runs from there: bun ${join(trashedSkill, "Tools", "Uninstall.ts")} --skill-root ${trashedSkill} --config-root ${configRoot} --config-dir ${o.configDir} --trash ${plan.trash} --apply --purge-user`;
    return report;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    report.error = e instanceof Error ? e.message : String(e);
    return report;
  } finally {
    if (trashLock) rmSync(trashLock, { recursive: true, force: true });
  }
}

function parseArgs(): UninstallOptions & { apply: boolean } {
  const a = process.argv.slice(2);
  const get = (flag: string): string | undefined => { const i = a.indexOf(flag); return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined; };
  const home = resolve(get("--home") || process.env.HOME || homedir());
  const configRoot = resolve(get("--config-root") || process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  return {
    home, configRoot,
    configDir: resolve(get("--config-dir") || process.env.LIFEOS_CONFIG_DIR || join(home, ".config", "LIFEOS")),
    skillRoot: resolve(get("--skill-root") || join(import.meta.dir, "..")),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
    zdotdir: process.env.ZDOTDIR ? resolve(process.env.ZDOTDIR) : undefined,
    trash: get("--trash"),
    apply: a.includes("--apply"),
    purgeUser: a.includes("--purge-user"),
  };
}

if (import.meta.main) {
  const o = parseArgs();
  const plan = planUninstall(o);
  if (!plan.ok) { console.log(JSON.stringify(plan, null, 2)); process.exit(2); }
  if (!o.apply) { console.log(JSON.stringify({ ...plan, dryRun: true, note: `nothing written; re-run with --apply --trash ${plan.trash} after the user confirms this plan (passing --trash keeps the confirmed path)` }, null, 2)); process.exit(0); }
  const report = applyUninstall(plan, o);
  console.log(JSON.stringify({ ok: report.ok, applied: true, plan, report }, null, 2));
  process.exit(report.ok ? 0 : 1);
}
