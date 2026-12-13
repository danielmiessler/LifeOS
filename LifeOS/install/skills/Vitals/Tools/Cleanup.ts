#!/usr/bin/env bun
/**
 * Cleanup.ts — find what a Mac no longer uses and remove it completely, reversibly.
 *
 * Moves, in order; each refuses work the earlier ones did not produce:
 *   audit    Read-only inventory: every app with its use evidence, its leftovers, the leftovers of
 *            apps that are gone, and live pieces whose app is gone (reported, never proposed).
 *   plan     Turn an audit into a plan file: one item per removal, approved:false.
 *   pick     Record a judgment per item (keep, ask, remove) with its reason.
 *   approve  Mark plan items approved (by id, by group, or --all: judged-remove items only).
 *   apply    Run approved items only. Files move to a dated quarantine folder, never rm.
 *   restore  Put a run's quarantined files and user background jobs back.
 *   purge    Delete a run's quarantine after its soak period.
 *
 * No shell interpolation: fixed argv arrays only. Apply never calls sudo: an item that needs admin rights goes
 * whole into sudo.sh as a chain of guarded moves (no launchctl, nothing deleted). See Cleanup.help.md.
 */
import { accessSync, appendFileSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths";

class InvariantViolation extends Error {}
function invariant(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new InvariantViolation("invariant: " + msg);
}

const HOME = process.env.CLEANUP_HOME ?? homedir();
const SYS = process.env.CLEANUP_SYSROOT ?? ""; // test prefix for /Applications, /Library and /Users/Shared
const QUARANTINE = process.env.CLEANUP_QUARANTINE ?? join(HOME, "Cleanup-Quarantine");
const DAY = 86400000;
export const PLAN_SCHEMA = "vitals-cleanup-plan/2";
const PLAN_MAX_AGE_DAYS = 7;

// ---------- pure helpers (exported for tests) ----------

const CLI_GENERIC = new Set(["cli", "app", "apps", "data", "storage", "default", "helper", "helpers", "desktop", "mac", "macos", "agent", "core", "sdk", "service", "daemon"]);
/** Installed commands as owners: owns(id) when a part of the id after its first names a command on the given paths; holds(dir) when an installed command or job program really lives inside dir. */
export function cliOwnership(binDirs: string[], programs: string[]): { owns: (id: string) => boolean; holds: (dir: string) => boolean } {
  const names = new Set<string>(), real: string[] = [];
  for (const d of binDirs) {
    let list: string[] = [];
    try { list = readdirSync(d); } catch { continue; }
    // a link whose target is gone (the app it came with was deleted) owns nothing
    for (const n of list) { try { real.push(realpathSync(join(d, n))); names.add(n.toLowerCase()); } catch {} }
  }
  for (const p of programs) { real.push(p); try { real.push(realpathSync(p)); } catch {} }
  return {
    owns: (id) => id.toLowerCase().split(".").slice(1).some((s) => s.length >= 3 && !CLI_GENERIC.has(s) && names.has(s)),
    holds: (dir) => { const pre = dir.replace(/\/+$/, "") + "/"; let rd = pre; try { rd = realpathSync(dir) + "/"; } catch {} return real.some((r) => r.startsWith(pre) || r.startsWith(rd)); },
  };
}

export const norm = (s: string) => s.toLowerCase().replace(/\.app$/, "").replace(/[^a-z0-9]/g, "");
/** A reverse-DNS bundle id. Later components may hold spaces (some makers put the product name and version there). */
export const isBundleId = (s: string) => /^[a-z]{2,12}(\.[A-Za-z0-9_ -]+){2,}$/.test(s) && !/\.(dat|tmp|log|db|txt|json)$/i.test(s);
/** Any dotted id at all: enough to read a maker from, too loose to call a leftover. */
export const looseId = (s: string) => /^[A-Za-z0-9][A-Za-z0-9_ -]*(\.[A-Za-z0-9_ -]+){1,}$/.test(s);
const SHARED_SECOND_LEVEL = new Set(["com.github", "io.github", "com.electron", "org.gnu", "net.sourceforge", "com.googlecode"]);
const TLDS = new Set(["com", "org", "net", "io", "us", "co", "ac", "gov", "edu", "mil", "int", "app", "dev", "ai", "eu", "me", "tv", "cc", "so", "is", "md", "fm", "im", "sh", "xyz", "pro", "biz", "info", "online", "site", "page", "global", "company", "software", "audio", "studio", "cloud", "tech", "inc", "ltd", "llc", "corp", "gmbh", "group", "groups", "systemgroup"]);
const SECOND_LEVEL = new Set(["co", "ac", "com", "org", "net", "gov", "edu", "ne", "or", "go"]);
/**
 * The word in an id that names its maker, by position: the part after the top-level domain (com.maker.x),
 * after a country's second level (jp.co.maker.x), or first when the id is written the other way (maker.us.x).
 */
export function makerToken(id: string): string {
  // launchd and sandbox wrap the real id: application.<id>.<n>.<n>, TEAMID.<id>, group.<id>
  let raw = id.replace(/^application\./i, "");
  for (let prev = ""; prev !== raw; ) { prev = raw; raw = raw.replace(/^[A-Z0-9]{10}\./, "").replace(/^(group|groups|systemgroup)\./i, ""); }
  const c = raw.toLowerCase().split(".");
  let i = SHARED_SECOND_LEVEL.has(c.slice(0, 2).join(".")) ? 2 : 0;
  if (i === 0) {
    const tld = (x: string) => TLDS.has(x) || /^[a-z]{2}$/.test(x);
    if (!tld(c[0])) return norm(c[0]);
    i = 1;
    // jp.co.maker (a country's second level, even with nothing after it) and us.co.maker.x (a two-letter top level we list)
    if (/^[a-z]{2}$/.test(c[0]) && SECOND_LEVEL.has(c[1] ?? "") && c.length >= 3) i = 2;
  }
  return norm(c[i] ?? c[c.length - 1]);
}
export const sameMaker = (a: string, b: string) => !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a))));
/** Ids that belong to macOS itself under another name (Shortcuts keeps its pre-Apple id; CUPS is the print system). */
export const isApple = (id: string) => /^(com\.apple\.|is\.workflow\.|org\.cups\.)/i.test(id);
/** Strip the suffixes and prefixes macOS adds, leaving the id a Library entry is keyed by. */
export function entryId(base: string, kind: string): string {
  let s = base.replace(/\.(plist|savedState|binarycookies|lockfile|component|vst3|vst|driver|plugin|appex|kext|prefPane)$/i, "").replace(/\.plist$/, "");
  if (kind === "Preferences/ByHost") s = s.replace(/\.([0-9A-Fa-f-]{36}|[0-9a-f]{12})$/, "");
  // team ids and group prefixes wrap the real id, in any order: group.TEAMID.com.x, TEAMID.group.com.x
  for (let prev = ""; prev !== s; ) { prev = s; s = s.replace(/^[A-Z0-9]{10}\./, "").replace(/^(group|groups|systemgroup)\./i, ""); }
  return s;
}
/** True when a Library entry's name carries an app-group or team wrapper: data made to be shared between apps. */
export const isGroupWrapped = (base: string) => /^[A-Z0-9]{10}\./.test(base) || /^(group|groups|systemgroup)\./i.test(base);
/** The installed app that owns an id: exact match or the longest app id that prefixes it. */
export function ownerOf(id: string, appIds: string[]): string | null {
  const l = id.toLowerCase();
  let best: string | null = null;
  for (const a of appIds) {
    const al = a.toLowerCase();
    if (al && (l === al || l.startsWith(al + ".")) && (!best || al.length > best.length)) best = a;
  }
  return best;
}
/** A folder named after an app, as a whole word: "Focus" owns "Focus Data" but not "Focusrite". */
export const namePrefix = (folder: string, app: string) => folder.toLowerCase() === app.toLowerCase() || new RegExp("^" + app.toLowerCase().replace(/[.*+?^$()|[\]\\{}]/g, "\\$&") + "[ _-]").test(folder.toLowerCase());

export type Signals = {
  keep: boolean; running: boolean; background_loaded: boolean; sysext_active: boolean;
  last_used_days: number | null; // Spotlight's last-opened date; null when it has none
  focus_last_days: number | null; // last day the app had focus, when the install records focus time
  focus_covered: boolean; // focus records exist on most days of the whole window
  history_days: number; // how far back the focus records reach, for the report
  background_app: boolean; // LSUIElement or LSBackgroundOnly: focus time can never see it
  installed_days: number | null; // when this copy was installed (Spotlight date added, else bundle birth)
  bundle_changed_days: number | null; self_updating: boolean;
  data_touched_days: number | null; declared: boolean; in_dock: boolean; referenced: number;
  default_handler: number; system_component: string | null; sibling_in_use: string | null; duplicate_copy: string | null;
  data_undatable?: boolean; // some of its own data could not be dated (a guarded container, an unreadable folder)
  hosts?: string | null; // extensions or login items it carries and registers (audio units, Finder, login helpers)
};
/**
 * KEEP: positive evidence of recent use. REMOVE: installed for the whole window, a use record that covers
 * the whole window says unused, and nothing depends on it. REVIEW: anything less.
 */
export function classify(input: Signals, stale: number): { verdict: "KEEP" | "REVIEW" | "REMOVE"; reasons: string[] } {
  if (!Number.isFinite(stale) || stale < 1) return { verdict: "REVIEW", reasons: ["no valid window of days"] };
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const s: Signals = { ...input, last_used_days: num(input.last_used_days), focus_last_days: num(input.focus_last_days), installed_days: num(input.installed_days), bundle_changed_days: num(input.bundle_changed_days), data_touched_days: num(input.data_touched_days), history_days: num(input.history_days) ?? 0 };
  const keep: string[] = [];
  if (s.keep) keep.push("on the keep list");
  if (s.running) keep.push("running now");
  if (s.background_loaded) keep.push("has a loaded background job");
  if (s.sysext_active) keep.push("owns an active system extension");
  if (s.last_used_days != null && s.last_used_days < stale) keep.push("opened " + s.last_used_days + "d ago");
  if (s.focus_last_days != null && s.focus_last_days < stale) keep.push("had focus " + s.focus_last_days + "d ago");
  if (s.self_updating && s.bundle_changed_days != null && s.bundle_changed_days < 30) keep.push("installed or updated " + s.bundle_changed_days + "d ago");
  if (keep.length) return { verdict: "KEEP", reasons: keep };
  // a background app starts at login or from other apps without Spotlight noticing, so its last-opened date proves nothing
  const spotlightProof = !s.background_app && s.last_used_days != null && s.last_used_days >= stale;
  const focusProof = !s.background_app && s.focus_covered === true && s.history_days >= stale;
  const unused: string[] = [];
  if (spotlightProof) unused.push("last opened " + s.last_used_days + "d ago");
  if (focusProof) unused.push("no focus time in " + s.history_days + "d of records");
  if (s.data_touched_days != null && s.data_touched_days >= stale) unused.push("its data last changed " + s.data_touched_days + "d ago");
  const hold: string[] = [];
  if (s.system_component) hold.push("its maker runs " + s.system_component);
  if (s.sibling_in_use) hold.push("same maker as " + s.sibling_in_use + ", which is in use");
  if (s.duplicate_copy) hold.push("another copy is installed at " + s.duplicate_copy);
  if (s.declared) hold.push("listed as software in use");
  if (s.referenced) hold.push("named in " + s.referenced + " config or script file(s)");
  if (s.in_dock) hold.push("pinned in the Dock");
  if (s.data_touched_days != null && s.data_touched_days < stale) hold.push("its data changed " + s.data_touched_days + "d ago");
  if (s.default_handler) hold.push("default handler for " + s.default_handler + " file type(s) or link scheme(s)");
  if (s.hosts) hold.push("it hosts " + s.hosts);
  if (s.data_undatable) hold.push("some of its data could not be dated");
  const against = unused.length ? ["against: " + unused.join(", ")] : [];
  if (hold.length) return { verdict: "REVIEW", reasons: [...hold, ...against] };
  if (s.installed_days == null || s.installed_days < stale) return { verdict: "REVIEW", reasons: [s.installed_days == null ? "install date unknown" : "installed " + s.installed_days + "d ago, inside the window", ...against] };
  if (!spotlightProof && !focusProof) {
    return { verdict: "REVIEW", reasons: [s.background_app ? "runs in the background, so neither focus time nor Spotlight can show its use" : "use records do not cover the whole window (" + s.history_days + "d of focus history, no Spotlight date)", ...against] };
  }
  return { verdict: "REMOVE", reasons: [...unused, "installed " + s.installed_days + "d ago", "not running, no background job, nothing references it"] };
}

/** Split a shell command string into words, honouring quotes and backslashes. */
export function tokenize(cmd: string): string[] {
  const out: string[] = [];
  let cur = "", q: string | null = null, any = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) { if (ch === q) q = null; else if (ch === "\\" && q === '"' && i + 1 < cmd.length) cur += cmd[++i]; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; any = true; continue; }
    if (ch === "\\" && i + 1 < cmd.length) { cur += cmd[++i]; any = true; continue; }
    if (/\s|;|&|\|/.test(ch)) { if (cur || any) out.push(cur); cur = ""; any = false; continue; }
    cur += ch; any = true;
  }
  if (cur || any) out.push(cur);
  return out;
}
const isFilePath = (t: string) => t.startsWith("/") && !t.startsWith("//") && !/[$:`*]/.test(t);
const WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "env", "open", "caffeinate", "nice", "nohup", "arch", "exec"]);
/** The program a launchd job runs, looking past a shell or env wrapper; null when no checkable path exists. */
export function launchdTarget(p: { Program?: string; ProgramArguments?: string[] }): string | null {
  const args = (p.ProgramArguments ?? []).map(String);
  const first = p.Program ?? args[0] ?? null;
  if (!first) return null;
  if (!WRAPPERS.has(basename(first)) && first.startsWith("/")) return isFilePath(first) ? first : null;
  let words = p.Program && args.length && args[0] === p.Program ? args.slice(1) : p.Program ? args : args.slice(1);
  const c = words.indexOf("-c");
  if (c !== -1 && words[c + 1] != null) {
    if (/[;&|\n]/.test(words[c + 1])) return null; // several commands: no single program to check
    words = tokenize(words[c + 1]);
  }
  for (const w of words) {
    if (w.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(basename(w))) continue;
    // the first real word is the program; a bare command name has no path to check, and later words are its arguments
    return isFilePath(w) && !/^\/(bin|usr\/bin|usr\/sbin|sbin)\//.test(w) ? w : null;
  }
  return null;
}
/** present, absent (provably: the nearest existing folder above it is readable), or unknown. */
export function presence(path: string): "present" | "absent" | "unknown" {
  const lower = resolve(path).toLowerCase().replace(/^\/system\/volumes\/data(?=\/)/, "");
  if (lower.startsWith("/volumes/")) return "unknown"; // a drive that is not mounted now may be mounted later
  if (lower.startsWith(join(HOME, "Library/Containers").toLowerCase() + "/") || lower.startsWith(join(HOME, "Library/Group Containers").toLowerCase() + "/")) return "unknown";
  try { lstatSync(path); return "present"; } catch (e: any) { if (e?.code !== "ENOENT") return "unknown"; }
  for (let d = dirname(path); ; d = dirname(d)) {
    try { statSync(d); accessSync(d, constants.R_OK | constants.X_OK); return "absent"; }
    catch (e: any) { if (e?.code === "ENOENT" && d !== "/") continue; return "unknown"; }
  }
}

const USER_DIRS = ["Application Support", "Caches", "Preferences", "Preferences/ByHost", "Saved Application State", "Containers", "Group Containers", "HTTPStorages", "WebKit", "Logs", "Cookies", "Application Scripts"];
const SYS_DIRS = ["Application Support", "Caches", "Preferences", "PrivilegedHelperTools", "Logs", "Audio/Plug-Ins/Components", "Audio/Plug-Ins/VST", "Audio/Plug-Ins/VST3"];

let appleNamesCache: Set<string> | null = null;
/** Names macOS itself uses for folders: every system framework, service, app, daemon and helper name. */
export function appleNames(): Set<string> {
  if (appleNamesCache) return appleNamesCache;
  const s = new Set<string>();
  const add = (dir: string, strip: RegExp) => { try { for (const e of readdirSync(dir)) s.add(norm(e.replace(strip, ""))); } catch {} };
  add("/System/Library/Frameworks", /\.framework$/);
  add("/System/Library/PrivateFrameworks", /\.framework$/);
  add("/System/Library/CoreServices", /\.(app|bundle)$/);
  add("/System/Applications", /\.app$/);
  add("/System/Applications/Utilities", /\.app$/);
  add("/usr/libexec", /$/);
  add("/usr/sbin", /$/);
  for (const d of ["/System/Library/LaunchAgents", "/System/Library/LaunchDaemons"]) {
    try { for (const e of readdirSync(d)) { const l = e.replace(/\.plist$/, "").split("."); s.add(norm(l[l.length - 1])); } } catch {}
  }
  for (const n of ["apple", "crashreporter", "diagnosticreports", "mobilesync", "mobiledevice", "addressbook", "clouddocs", "knowledge", "callhistorydb", "callhistorytransactions", "callservices", "dock", "icloud", "facetime", "syncservices", "familycircle", "accounts", "assistant", "homekit", "keychains", "audio", "coremediaio", "systemconfiguration", "managedclient", "applicationsupport"]) s.add(n);
  s.delete("");
  return (appleNamesCache = s);
}

/**
 * The one gate every move passes: an absolute, literal path (no .., no trailing slash, no symlinked folder on the way)
 * that names one entry directly inside a known Library category, a /Users/Shared folder, or an app bundle.
 * Returns the path to move, or why it is refused.
 */
export function checkTarget(path: unknown, opts: { ownerId?: string; appleOk?: boolean } = {}, home = HOME, sys = SYS): { ok: true; path: string } | { ok: false; why: string } {
  if (typeof path !== "string" || !path) return { ok: false, why: "no path" };
  if (/[\x00-\x1f\x7f]/.test(path)) return { ok: false, why: "path holds a control character" };
  if (!path.startsWith("/")) return { ok: false, why: "path is not absolute" };
  if (path.endsWith("/")) return { ok: false, why: "path ends in a slash" };
  if (path.split("/").some((seg) => seg === ".." || seg === ".")) return { ok: false, why: "path holds a . or .. segment" };
  if (resolve(path) !== path) return { ok: false, why: "path is not in its plain form" };
  const parent = dirname(path), name = basename(path);
  if (name.startsWith(".")) return { ok: false, why: "a hidden file" };
  let realParent: string;
  try { realParent = realpathSync(parent); } catch { return { ok: false, why: "parent folder does not exist: " + parent }; }
  if (realParent !== parent) return { ok: false, why: "a folder on the way is a symlink: " + parent + " resolves to " + realParent };
  if (realParent.startsWith("/System/")) return { ok: false, why: "inside /System" };
  const cats = [
    ...USER_DIRS.map((d) => join(home, "Library", d)), join(home, "Library/LaunchAgents"),
    ...SYS_DIRS.map((d) => join(sys + "/Library", d)), sys + "/Library/LaunchAgents", sys + "/Library/LaunchDaemons", sys + "/Library/Audio/Plug-Ins/HAL",
    sys + "/Users/Shared", sys + "/Library/CoreMediaIO/Plug-Ins/DAL",
  ];
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  const inCategory = cats.some((c) => real(c) === realParent);
  let isApp = false;
  if (name.endsWith(".app")) {
    for (const root of [sys + "/Applications", join(home, "Applications")]) {
      const rr = real(root);
      if (realParent === rr || realParent.startsWith(rr + "/")) {
        const rel = realParent.slice(rr.length).split("/").filter(Boolean);
        if (rel.length <= 2 && !rel.some((r) => r.endsWith(".app"))) isApp = true;
      }
    }
  }
  if (!inCategory && !isApp) return { ok: false, why: "not one entry inside a Library category, an app bundle, or a /Users/Shared folder" };
  const categoryNames = new Set([...USER_DIRS, ...SYS_DIRS, "LaunchAgents", "LaunchDaemons", "HAL", "DAL", "Plug-Ins"].map((d) => d.split("/").pop()!.toLowerCase()));
  if (categoryNames.has(name.toLowerCase())) return { ok: false, why: "a category folder itself" };
  // on a case-insensitive disk a differently-cased name can reach another entry: the name must be listed exactly as given
  try { if (exists(path) && !readdirSync(realParent).includes(name)) return { ok: false, why: "the name differs in case from the entry on disk" }; } catch { return { ok: false, why: "its folder cannot be listed" }; }
  if (isApp && exists(path)) { try { if (!lstatSync(path).isDirectory()) return { ok: false, why: "an app bundle that is not a folder" }; } catch {} }
  const id = entryId(name, "").toLowerCase();
  if (name.toLowerCase().startsWith("com.apple.") || isApple(id)) {
    const owner = (opts.ownerId ?? "").toLowerCase();
    const own = !!opts.appleOk && isBundleId(owner) && isApple(owner) && (id === owner || id.startsWith(owner + "."));
    if (!own) return { ok: false, why: "an Apple-owned name, not this app's own" };
  }
  if (!isApp && appleNames().has(norm(name.replace(/\.(plist|app)$/i, "")))) return { ok: false, why: "macOS uses this name" };
  // only ByHost files carry a host suffix to strip; a top-level preferences file keeps its last part (com.vendor.<hex>)
  if (/\/Library\/Preferences(\/ByHost)?$/.test(realParent) && !isBundleId(entryId(name, realParent.endsWith("/ByHost") ? "Preferences/ByHost" : "Preferences"))) return { ok: false, why: "a preferences file that is not named for an app" };
  try { if (realpathSync(path).startsWith("/System/")) return { ok: false, why: "resolves into /System" }; } catch {}
  return { ok: true, path };
}
export const shq = (s: string) => "'" + s.split("'").join("'\\''") + "'";
export const validLabel = (l: unknown): l is string => typeof l === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{2,200}$/.test(l) && !isApple(l);
// no set -e: each line stands alone, so one missing source never stops the rest
const SUDO_HEAD = "#!/bin/sh\n# Written by Cleanup.ts. Absolute binaries and a fixed PATH; read it before running it with sudo.\nset -u\nPATH=/usr/bin:/bin:/usr/sbin:/sbin\nexport PATH\n";

// ---------- process helpers ----------

async function sh(bin: string, args: string[], o: { timeoutMs?: number; env?: Record<string, string>; stdin?: string } = {}): Promise<string> {
  try {
    const p = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "ignore", env: o.env ? { ...process.env, ...o.env } : process.env, stdin: o.stdin != null ? new Blob([o.stdin]) : "ignore" });
    const t = setTimeout(() => p.kill(), o.timeoutMs ?? 60000);
    const out = await new Response(p.stdout).text();
    await p.exited;
    clearTimeout(t);
    return out.trim();
  } catch { return ""; }
}
/** Like sh, but says whether the command succeeded, so a failed probe reads as unknown and never as "nothing found". */
async function run(bin: string, args: string[], o: { timeoutMs?: number; env?: Record<string, string>; stdin?: string } = {}): Promise<{ ok: boolean; out: string; code: number | null }> {
  try {
    const p = Bun.spawn([bin, ...args], { stdin: o.stdin != null ? new Blob([o.stdin]) : "ignore", stdout: "pipe", stderr: "ignore", env: o.env ? { ...process.env, ...o.env } : process.env });
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; p.kill(); }, o.timeoutMs ?? 60000);
    const out = await new Response(p.stdout).text();
    await p.exited;
    clearTimeout(t);
    return { ok: p.exitCode === 0 && !timedOut, out: out.trim(), code: timedOut ? null : p.exitCode };
  } catch { return { ok: false, out: "", code: null }; }
}
async function shOk(bin: string, args: string[]): Promise<{ ok: boolean; code: number | null; out: string }> {
  try {
    const p = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    await p.exited;
    return { ok: p.exitCode === 0, code: p.exitCode, out: (out + err).trim() };
  } catch (e) { return { ok: false, code: null, out: String(e) }; }
}
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}
const tilde = (p: string) => (p.startsWith("~/") ? join(HOME, p.slice(2)) : p);
const which = (names: string[]) => names.find((n) => { try { lstatSync(n); return true; } catch { return false; } }) ?? null;
const exists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

type Config = { keep?: string[]; refRoots?: string[]; refExclude?: string[]; declaredSoftwareFile?: string; gearSyncFile?: string; usageEventsDir?: string; usageDailyDir?: string; staleDays?: number };
function loadConfig(): Config {
  const root = getClaudeDir();
  const p = process.env.CLEANUP_CONFIG ?? join(root, "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Vitals/Cleanup.json");
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return {}; }
}

// ---------- audit ----------

const NO_DESCEND = new Set(["Containers", "Group Containers"]); // reading inside prompts "access data from other apps"
const NAME_DIRS = new Set(["Application Support", "Caches", "Logs", "Audio/Plug-Ins/Components", "Audio/Plug-Ins/VST", "Audio/Plug-Ins/VST3"]);
/** Kinds made to be shared between apps or loaded by other processes: never an app's residue, never a leftover by id. */
const SHARED_KINDS = new Set(["Group Containers", "Users/Shared", "PrivilegedHelperTools", "Audio/Plug-Ins/Components", "Audio/Plug-Ins/VST", "Audio/Plug-Ins/VST3"]);
const HIGH_CONF = new Set(["Saved Application State", "HTTPStorages", "Preferences", "Preferences/ByHost", "Caches", "Cookies", "WebKit", "PrivilegedHelperTools"]);

function findApps(): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let ents: string[] = [];
    try { ents = readdirSync(dir); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e);
      if (e.endsWith(".app")) out.push(p);
      else if (depth < 2 && !e.startsWith(".")) { try { if (lstatSync(p).isDirectory()) walk(p, depth + 1); } catch {} }
    }
  };
  walk(SYS + "/Applications", 0);
  walk(join(HOME, "Applications"), 0);
  return out;
}
/** App bundles in vendor support folders and printer folders, which Spotlight often misses. */
function outsideApps(): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let ents: string[] = [];
    try { ents = readdirSync(dir); } catch { return; }
    for (const e of ents) {
      if (e.startsWith(".") || isApple(e) || e === "PPDs" || (depth === 0 && appleNames().has(norm(e)))) continue;
      const p = join(dir, e);
      let st; try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (e.endsWith(".app")) { out.push(p); continue; }
      if (depth < 5) walk(p, depth + 1);
    }
  };
  for (const d of [SYS + "/Library/Application Support", SYS + "/Library/Printers", join(HOME, "Library/Application Support")]) walk(d, 0);
  return out;
}
/** Login items, agents, daemons and system extensions an app carries inside its own bundle (macOS 13 registers them from there). */
function embeddedParts(app: string): string[] {
  const out: string[] = [];
  for (const [sub, what] of [["Contents/Library/LoginItems", "a login item"], ["Contents/Library/LaunchAgents", "a background agent"], ["Contents/Library/LaunchDaemons", "a background service"], ["Contents/Library/SystemExtensions", "a system extension"], ["Contents/PlugIns", "an app extension"], ["Contents/Library/QuickLook", "a Quick Look plug-in"], ["Contents/Library/Spotlight", "a Spotlight importer"]] as const) {
    try { if (readdirSync(join(app, sub)).some((e) => !e.startsWith("."))) out.push(what + " in its bundle"); } catch {}
  }
  return out;
}
/** When a probe failed, no app is proposed for removal. */
function degradedVerdict(v: { verdict: "KEEP" | "REVIEW" | "REMOVE"; reasons: string[] }, degraded: string[]) {
  return v.verdict === "REMOVE" && degraded.length ? { verdict: "REVIEW" as const, reasons: ["a probe failed (" + degraded.join(", ") + "), so removal is not proposed", ...v.reasons] } : v;
}
function mdDate(v: string | undefined): string | null {
  if (!v || v === "(null)") return null;
  const m = v.match(/^(\S+) (\S+) \+0000$/);
  return m ? m[1] + "T" + m[2] + "Z" : null;
}
/** Whether anything under a path changed in the last N days, looking all the way down; null when that cannot be told. */
async function changedWithin(path: string, days: number): Promise<boolean | null> {
  try { lstatSync(path); } catch { return null; }
  const d = new Date(Date.now() - days * DAY);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const local = d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
  const r = await run("/usr/bin/find", [path, "-newermt", local, "-print", "-quit"], { timeoutMs: 30000 });
  if (r.out.length > 0) return true;
  return r.ok ? false : null;
}
/** The newest modification time under a path within the last N days, looking all the way down; null when none or unreadable. */
async function newestWithin(path: string, days: number): Promise<number | null> {
  const d = new Date(Date.now() - days * DAY);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const local = d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
  const r = await run("/usr/bin/find", [path, "-newermt", local, "-print"], { timeoutMs: 30000 });
  let t: number | null = null;
  for (const f of r.out.split("\n").filter(Boolean).slice(0, 5000)) { try { t = Math.max(t ?? 0, lstatSync(f).mtimeMs); } catch {} }
  return t;
}
function newestMtime(path: string, descend: boolean): number | null {
  try {
    let t = lstatSync(path).mtimeMs;
    if (descend && lstatSync(path).isDirectory()) for (const e of readdirSync(path).slice(0, 300)) { try { t = Math.max(t, lstatSync(join(path, e)).mtimeMs); } catch {} }
    return t;
  } catch { return null; }
}
async function duKb(path: string): Promise<number | null> {
  const o = await sh("/usr/bin/du", ["-sk", path], { timeoutMs: 120000 });
  const n = parseInt(o.split(/\s+/)[0] ?? "", 10);
  return Number.isFinite(n) ? n : null;
}
const infoCache = new Map<string, string>();
async function infoIdOf(app: string): Promise<string> {
  if (!infoCache.has(app)) infoCache.set(app, String((await plistJson(join(app, "Contents/Info.plist"))).CFBundleIdentifier ?? ""));
  return infoCache.get(app)!;
}
async function plistJson(path: string): Promise<any> {
  try { return JSON.parse(await sh("/usr/bin/plutil", ["-convert", "json", "-o", "-", path])); } catch {}
  const p: any = {};
  for (const k of ["Label", "Program", "CFBundleIdentifier", "CFBundleName", "CFBundleDisplayName", "CFBundleExecutable", "LSUIElement", "LSBackgroundOnly"]) {
    const v = await sh("/usr/bin/plutil", ["-extract", k, "raw", "-o", "-", path]);
    if (v) p[k] = v === "true" ? true : v === "false" ? false : v;
  }
  try { p.ProgramArguments = JSON.parse(await sh("/usr/bin/plutil", ["-extract", "ProgramArguments", "json", "-o", "-", path])); } catch {}
  return p;
}

async function audit(staleDays: number) {
  const cfg = loadConfig();
  const now = Date.now();
  const ago = (iso: string | null) => (iso ? Math.floor((now - Date.parse(iso)) / DAY) : null);
  const agoMs = (ms: number | null) => (ms ? Math.floor((now - ms) / DAY) : null);
  const brew = which(["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]);
  const rg = which(["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"]);
  const uid = String(process.getuid?.() ?? 501);
  const keepSet = new Set((cfg.keep ?? []).map((k) => k.toLowerCase()));
  const kept = (...keys: (string | null | undefined)[]) => keys.some((k) => k && keepSet.has(k.toLowerCase()));

  // the probes a leftover verdict leans on: if any fails, the audit is degraded and proposes no leftover
  const [psR, loadedR, dockOut, lsOut, sysextR, caskOut, pluginR] = await Promise.all([
    run("/bin/ps", ["-axww", "-o", "comm="]),
    run("/bin/launchctl", ["list"]),
    sh("/usr/bin/defaults", ["read", "com.apple.dock", "persistent-apps"]),
    sh("/usr/bin/defaults", ["read", "com.apple.LaunchServices/com.apple.launchservices.secure", "LSHandlers"]),
    run("/usr/bin/systemextensionsctl", ["list"]),
    brew ? sh(brew, ["info", "--cask", "--json=v2", "--installed"], { timeoutMs: 120000, env: { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_ANALYTICS: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" } }) : Promise.resolve(""),
    run("/usr/bin/pluginkit", ["-mA"]),
  ]);
  const degraded: string[] = [];
  if (!psR.ok || !psR.out) degraded.push("running processes (ps)");
  if (!loadedR.ok) degraded.push("loaded background jobs (launchctl list)");
  if (!sysextR.ok) degraded.push("system extensions (systemextensionsctl)");
  if (!pluginR.ok) degraded.push("registered app extensions (pluginkit)");
  // every app bundle macOS has registered, wherever it lives: the main answer to "is there another copy" and "is anything from this maker installed"
  const lsR = await run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-dump"], { timeoutMs: 120000 });
  if (!lsR.ok || !lsR.out) degraded.push("LaunchServices registry (lsregister)");
  const lsApps: { id: string; path: string }[] = [];
  for (const b of lsR.out.split(/\n-{20,}\n/)) {
    const p = b.match(/^path:\s+(.+?)(?: \(0x[0-9a-f]+\))?$/m)?.[1];
    const id = b.match(/^identifier:\s+(.+?)\s*$/m)?.[1]; // ids may hold spaces
    // App Store placeholder stubs and anything inside a guarded container are not installs
    // the Trash, caches, project dependencies and placeholders hold registered bundles that are not installs
    if (!p || !id || !p.endsWith(".app") || p.includes(".app/") || /\/(Daemon |Group )?Containers\/|Placeholders-v\d|\/Cleanup-Quarantine\/|\/\.Trash(es)?\/|\/node_modules\/|\/Library\/Caches\/|\/\.cache\/|\/go\/pkg\/mod\//.test(p)) continue;
    try { lstatSync(p); lsApps.push({ id, path: p }); } catch {}
  }
  if (lsR.ok && lsApps.length < 5) degraded.push("LaunchServices registry (returned almost no apps)");
  // an empty Spotlight answer means "no other copy" only while Spotlight is indexing the startup disk
  const mdu = await run("/usr/bin/mdutil", ["-s", "/"]);
  if (!mdu.ok || !/indexing enabled/i.test(mdu.out)) degraded.push("Spotlight index (mdutil)");
  const psOut = psR.out, loadedOut = loadedR.out, sysextOut = sysextR.out, pluginOut = pluginR.out;
  const running = psOut.split("\n").filter(Boolean);
  const runningSet = new Set(running);
  const userLoaded = new Set(loadedOut.split("\n").map((l) => l.split("\t")[2]).filter(Boolean));
  const dock = new Set([...dockOut.matchAll(/"bundle-identifier" = "([^"]+)"/g)].map((m) => m[1].toLowerCase()));
  const handlers = new Map<string, string[]>();
  for (const block of lsOut.split(/\},/)) {
    const what = block.match(/LSHandler(?:ContentType|URLScheme|ContentTag)\s*=\s*"?([^";\n]+)"?;/)?.[1];
    for (const m of block.matchAll(/LSHandlerRole\w+\s*=\s*"?([^";\n]+)"?;/g)) {
      const id = m[1].toLowerCase();
      if (what && id !== "-") handlers.set(id, [...new Set([...(handlers.get(id) ?? []), what])]);
    }
  }
  const sysexts = sysextOut.split("\n").map((l) => l.split("\t")).filter((f) => f.length >= 6 && /^[A-Z0-9]{10}$/.test(f[2]))
    .map((f) => ({ id: f[3].replace(/\s*\(.*$/, ""), enabled: f[0] === "*", active: f[1] === "*", state: f[5].replace(/[\[\]]/g, "") }));
  const pluginIds = pluginOut.split("\n").map((l) => l.trim().replace(/^[+\-!=]\s*/, "").replace(/\(.*$/, "").trim()).filter(Boolean);
  const caskOf = new Map<string, string>();
  try { for (const c of JSON.parse(caskOut || "{}").casks ?? []) for (const a of c.artifacts ?? []) for (const app of a.app ?? []) if (typeof app === "string") caskOf.set(norm(basename(app)), c.token); } catch {}

  // focus time: per app, and which days have any record at all
  const focus = new Map<string, { seconds: number; last: string }>();
  const recordDays = new Set<string>();
  const addFocus = (app: string, ts: string, secs: number) => {
    const k = norm(app); if (!k || !/^\d{4}-\d\d-\d\dT/.test(ts) || !Number.isFinite(Date.parse(ts))) return;
    const cur = focus.get(k) ?? { seconds: 0, last: ts };
    cur.seconds += secs; if (ts > cur.last) cur.last = ts;
    focus.set(k, cur); recordDays.add(ts.slice(0, 10));
  };
  if (cfg.usageEventsDir) {
    try {
      for (const f of readdirSync(tilde(cfg.usageEventsDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
        for (const line of readFileSync(join(tilde(cfg.usageEventsDir), f), "utf8").split("\n")) {
          if (!line.includes('"app-focus"')) continue;
          try { const e = JSON.parse(line); addFocus(String(e.app ?? ""), String(e.ts), Number(e.detail?.intervalSec ?? 0)); } catch {}
        }
      }
    } catch {}
  }
  if (cfg.usageDailyDir) {
    try {
      for (const f of readdirSync(tilde(cfg.usageDailyDir)).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f))) {
        try { for (const b of JSON.parse(readFileSync(join(tilde(cfg.usageDailyDir), f), "utf8")).blocks ?? []) if (b.minutes) addFocus(String(b.label ?? ""), f.slice(0, 10) + "T12:00:00Z", Number(b.minutes) * 60); } catch {}
      }
    } catch {}
  }
  const days = [...recordDays].sort();
  const historyDays = days.length ? Math.floor((now - Date.parse(days[0] + "T00:00:00Z")) / DAY) : 0;
  const windowStart = new Date(now - staleDays * DAY).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  const windowDaysWithRecords = days.filter((d) => d >= windowStart && d <= today).length;
  const recentStart = new Date(now - 14 * DAY).toISOString().slice(0, 10);
  const recentDaysWithRecords = days.filter((d) => d >= recentStart && d <= today).length;
  // most days of the window, and the recent stretch too, so a tracker that stopped a month ago proves nothing
  const focusCovered = historyDays >= staleDays && windowDaysWithRecords >= Math.ceil(staleDays * 0.8) && recentDaysWithRecords >= 10;
  const declared = new Set<string>();
  if (cfg.declaredSoftwareFile) {
    try { for (const m of readFileSync(tilde(cfg.declaredSoftwareFile), "utf8").matchAll(/\*\*([^*\n]+)\*\*/g)) for (const part of m[1].split(/\s+[·/+]\s+|,\s+/)) declared.add(norm(part)); } catch {}
  }
  // the gear check's own lists: apps that never take focus, and installed names mapped to the names GEAR uses
  if (cfg.gearSyncFile) {
    try {
      const gs = JSON.parse(readFileSync(tilde(cfg.gearSyncFile), "utf8"));
      for (const n of gs.background ?? []) declared.add(norm(String(n)));
      for (const [from, to] of Object.entries(gs.alias ?? {})) if (declared.has(norm(String(to)))) declared.add(norm(from));
    } catch {}
  }
  const isDeclared = (names: string[]) => names.some((n) => declared.has(norm(n)) || declared.has(norm(n.replace(/\s+v?\d[\w.]*$/, ""))));

  // apps
  const apps = (await pool(findApps(), 12, async (path) => {
    const md = await sh("/usr/bin/mdls", ["-name", "kMDItemCFBundleIdentifier", "-name", "kMDItemLastUsedDate", "-name", "kMDItemUseCount", "-name", "kMDItemDateAdded", "-name", "kMDItemVersion", path]);
    const f: Record<string, string> = {};
    for (const l of md.split("\n")) { const m = l.match(/^(\w+)\s*=\s*(.*)$/); if (m) f[m[1]] = m[2].replace(/^"|"$/g, ""); }
    const info = await plistJson(join(path, "Contents/Info.plist"));
    const id = String((f.kMDItemCFBundleIdentifier && f.kMDItemCFBundleIdentifier !== "(null)" ? f.kMDItemCFBundleIdentifier : info.CFBundleIdentifier) ?? "");
    let realPath = path, sealed = false;
    try { realPath = realpathSync(path); sealed = realPath.startsWith("/System/"); } catch {}
    if (!sealed && id.startsWith("com.apple.")) sealed = (await sh("/bin/ls", ["-ldO", path])).includes("restricted");
    if (sealed) return null;
    const name = basename(path).replace(/\.app$/, "");
    const cask = caskOf.get(norm(name)) ?? null;
    let landed: number | null = null, changed: number | null = null;
    // an archive keeps its build date as the bundle's birth time; ctime is when this copy landed on this disk
    try { const st = lstatSync(path); landed = Math.max(st.birthtimeMs, st.ctimeMs); changed = Math.max(st.birthtimeMs, st.mtimeMs); } catch {} // ctime also moves on a migration, so it never counts as use
    const added = mdDate(f.kMDItemDateAdded) ?? (landed ? new Date(landed).toISOString() : null);
    return {
      name, path, real_path: realPath, bundle_id: id, version: f.kMDItemVersion && f.kMDItemVersion !== "(null)" ? f.kMDItemVersion : null,
      focus_names: [...new Set([name, info.CFBundleName, info.CFBundleDisplayName, info.CFBundleExecutable].filter((x): x is string => typeof x === "string" && !!x).map(norm))],
      background_app: [info.LSUIElement, info.LSBackgroundOnly].some((v) => v === true || v === 1 || /^(1|yes|true)$/i.test(String(v ?? ""))),
      spotlight_record: !!(f.kMDItemCFBundleIdentifier && f.kMDItemCFBundleIdentifier !== "(null)"),
      source: id.startsWith("com.apple.") ? "apple" : exists(join(path, "Contents/_MASReceipt")) ? "app-store" : cask ? "homebrew" : path.includes("/Setapp/") ? "setapp" : "direct",
      cask, added, bundle_changed: changed ? new Date(changed).toISOString() : null, last_used: mdDate(f.kMDItemLastUsedDate),
      use_count: f.kMDItemUseCount && f.kMDItemUseCount !== "(null)" ? Number(f.kMDItemUseCount) : null,
    };
  })).filter((a): a is NonNullable<typeof a> => a != null);
  const appIds = [...new Set(apps.map((a) => a.bundle_id).filter(Boolean))];
  const copies = new Map<string, string[]>();
  for (const a of apps) if (a.bundle_id) copies.set(a.bundle_id.toLowerCase(), [...(copies.get(a.bundle_id.toLowerCase()) ?? []), a.path]);
  const nameCount = new Map<string, number>();
  for (const a of apps) nameCount.set(norm(a.name), (nameCount.get(norm(a.name)) ?? 0) + 1);
  const byName = new Map(apps.filter((a) => norm(a.name).length >= 4 && nameCount.get(norm(a.name)) === 1).map((a) => [norm(a.name), a]));
  const isRunning = (a: { path: string; real_path: string }) => running.some((r) => r.startsWith(a.path + "/") || r.startsWith(a.real_path + "/"));
  // an app's maker: from its id, or from an app installed beside it in the same vendor folder
  const makerOf = new Map<string, string>();
  const folderOf = (p: string) => { const rel = p.startsWith(SYS + "/Applications/") ? p.slice((SYS + "/Applications/").length) : ""; const top = rel.split("/")[0]; return rel.includes("/") && !top.endsWith(".app") ? top : null; };
  for (const a of apps) if (a.bundle_id.split(".").length >= 3) makerOf.set(a.path, makerToken(a.bundle_id));
  for (const a of apps) if (!makerOf.has(a.path)) { const fo = folderOf(a.path); const mate = fo ? apps.find((b) => folderOf(b.path) === fo && makerOf.has(b.path)) : undefined; if (mate) makerOf.set(a.path, makerOf.get(mate.path)!); }

  // launchd jobs, with the real loaded and running state
  type Job = { plist: string; scope: "user" | "system"; label: string; program: string | null; presence: "present" | "absent" | "unknown"; loaded: boolean | null; running: boolean; owner: string | null; program_changed_days: number | null; empty: boolean };
  const jobFiles: [string, "user" | "system"][] = [];
  for (const [dir, scope] of [[join(HOME, "Library/LaunchAgents"), "user"], [SYS + "/Library/LaunchAgents", "system"], [SYS + "/Library/LaunchDaemons", "system"]] as const) {
    try { for (const e of readdirSync(dir)) if (e.endsWith(".plist")) jobFiles.push([join(dir, e), scope]); } catch {}
  }
  const jobs: Job[] = await pool(jobFiles, 12, async ([plist, scope]) => {
    const p = await plistJson(plist);
    const label = String(p.Label ?? basename(plist, ".plist"));
    const program = launchdTarget(p);
    const pres = program ? presence(program) : "unknown";
    // a job can be loaded in either domain whatever folder its plist sits in, so both are asked
    const loaded = userLoaded.has(label) || (await shOk("/bin/launchctl", ["print", "gui/" + uid + "/" + label])).ok || (await shOk("/bin/launchctl", ["print", "user/" + uid + "/" + label])).ok || (await shOk("/bin/launchctl", ["print", "system/" + label])).ok;
    let readable = false;
    try { readFileSync(plist); readable = true; } catch {}
    // empty only when the file could be read and holds nothing; a root-only plist reads as nothing too
    const empty = readable && !p.Label && !p.Program && !(Array.isArray(p.ProgramArguments) && p.ProgramArguments.length);
    const inApp = program ? apps.find((a) => program.startsWith(a.path + "/") || program === a.path || program.startsWith(a.real_path + "/")) : undefined;
    let pc: number | null = null;
    if (program && pres === "present") { try { pc = agoMs(lstatSync(program).mtimeMs); } catch {} }
    return { plist, scope, label, program, presence: pres, loaded, running: !!program && (runningSet.has(program) || running.some((r) => r.startsWith(program + "/"))), owner: inApp?.bundle_id ?? (appIds.find((x) => x.toLowerCase() === label.toLowerCase()) ?? null), program_changed_days: pc, empty };
  });

  // Library entries: owned by an app, or nobody
  type Entry = { path: string; kind: string; scope: "user" | "system"; id: string; owner: string | null; match: "bundle-id" | "name" | null; protected?: boolean };
  const entries: Entry[] = [];
  const apple = appleNames();
  for (const [root, dirs, scope] of [[join(HOME, "Library"), USER_DIRS, "user"], [SYS + "/Library", SYS_DIRS, "system"]] as const) {
    for (const kind of dirs) {
      let ents: string[] = [];
      try { ents = readdirSync(join(root, kind)); } catch { continue; }
      for (const e of ents) {
        if (e.startsWith(".") || (kind === "Preferences" && e === "ByHost")) continue;
        const id = entryId(e, kind);
        let owner: string | null = null, match: Entry["match"] = null;
        if (looseId(id) && id.split(".").length >= 3) { owner = ownerOf(id, appIds); if (owner) match = "bundle-id"; }
        else if (NAME_DIRS.has(kind) && byName.has(norm(id))) { owner = byName.get(norm(id))!.bundle_id || null; match = owner ? "name" : null; }
        entries.push({ path: join(root, kind, e), kind: isGroupWrapped(e) ? "Group Containers" : kind, scope, id, owner, match });
      }
    }
  }
  try {
    for (const e of readdirSync(SYS + "/Users/Shared")) {
      if (e.startsWith(".")) continue;
      const mate = byName.get(norm(e));
      entries.push({ path: join(SYS + "/Users/Shared", e), kind: "Users/Shared", scope: "system", id: e, owner: mate?.bundle_id || null, match: mate ? "name" : null });
    }
  } catch {}
  for (const e of entries) {
    if (e.id.includes(".") || !(e.kind === "Application Support" || e.kind === "Users/Shared")) continue;
    if (apple.has(norm(e.id))) { e.protected = true; continue; }
    try { if (lstatSync(e.path).isSymbolicLink()) { e.protected = true; continue; } readdirSync(e.path); } catch (err: any) { if (err?.code === "EPERM" || err?.code === "EACCES") e.protected = true; }
  }

  // references in config and scripts; an excluded prefix always wins
  const refs = new Map<string, Set<string>>();
  let refsOk = false;
  const extraRoots = (cfg.refRoots ?? []).map(tilde).filter((r) => !/\/Library(\/(Group )?Containers)?\/?$|\/Library\/(Group )?Containers\//i.test(r));
  const excluded = [...(cfg.refExclude ?? []).map(tilde), ...(cfg.declaredSoftwareFile ? [tilde(cfg.declaredSoftwareFile)] : [])];
  const roots = [join(HOME, ".zshrc"), join(HOME, ".zprofile"), join(HOME, ".bashrc"), join(HOME, ".config"), ...extraRoots].filter(exists);
  if (!roots.length) refsOk = true; // nothing configured to search
  if (rg && roots.length) {
    const pats = new Map<string, string>();
    for (const a of apps) { if (!a.bundle_id) continue; pats.set(a.name + ".app", a.bundle_id); pats.set(a.bundle_id, a.bundle_id); pats.set('-a "' + a.name + '"', a.bundle_id); pats.set('application "' + a.name + '"', a.bundle_id); }
    const skip = ["!*.jsonl", "!*.log", "!node_modules", "!**/Library/Containers/**", "!**/Library/Group Containers/**", "!**/Containers/**", "!**/Group Containers/**"];
    for (const x of excluded) for (const r of roots) if (x.startsWith(r + "/")) skip.push("!" + x.slice(r.length + 1) + "/**", "!" + x.slice(r.length + 1));
    const rr = await run(rg, ["-o", "-F", "-f", "-", "--no-heading", "--with-filename", "--no-line-number", "--max-filesize", "1M", ...skip.flatMap((g) => ["-g", g]), ...roots], { timeoutMs: 120000, stdin: [...pats.keys()].join("\n") });
    refsOk = rr.ok || (rr.code === 1 && !rr.out); // exit 2 means some file could not be read: not a complete search
    const out = rr.out;
    for (const l of out.split("\n")) {
      const i = l.lastIndexOf(":"); if (i < 0) continue;
      const id = pats.get(l.slice(i + 1)); if (!id) continue;
      const fileName = l.slice(0, i);
      // an exclusion never cancels a search root named inside it: a hit under a narrower root counts
      if (excluded.some((x) => fileName.startsWith(x) && !extraRoots.some((r) => r.length > x.length && r.startsWith(x) && fileName.startsWith(r)))) continue;
      refs.set(id, (refs.get(id) ?? new Set()).add(fileName));
    }
  }
  if (!refsOk) degraded.push("references (ripgrep)");

  // drivers, daemons, helpers, camera plug-ins and extensions, by maker
  /** Bundles in a folder and one vendor subfolder below it. */
  const bundles = async (dir: string, ext: RegExp) => {
    const found: string[] = [];
    try {
      for (const e of readdirSync(dir)) {
        if (ext.test(e)) found.push(join(dir, e));
        else { try { const sub = join(dir, e); if (lstatSync(sub).isDirectory() && !e.startsWith(".")) for (const s of readdirSync(sub)) if (ext.test(s)) found.push(join(sub, s)); } catch {} }
      }
    } catch {}
    return pool(found, 8, async (p) => ({ path: p, name: basename(p), id: String((await plistJson(join(p, "Contents/Info.plist"))).CFBundleIdentifier ?? (await plistJson(join(p, "Resources/Info.plist"))).CFBundleIdentifier ?? "") }));
  };
  const [hal, dal, kexts, panes, auPlugins, vst, vst3] = await Promise.all([
    bundles(SYS + "/Library/Audio/Plug-Ins/HAL", /\.driver$/), bundles(SYS + "/Library/CoreMediaIO/Plug-Ins/DAL", /\.plugin$/),
    bundles(SYS + "/Library/Extensions", /\.kext$/), bundles(SYS + "/Library/PreferencePanes", /\.prefPane$/),
    bundles(SYS + "/Library/Audio/Plug-Ins/Components", /\.component$/), bundles(SYS + "/Library/Audio/Plug-Ins/VST", /\.vst$/), bundles(SYS + "/Library/Audio/Plug-Ins/VST3", /\.vst3$/),
  ]);
  const more = (await Promise.all([
    ...["Components", "VST", "VST3", "CLAP"].map((k) => bundles(join(HOME, "Library/Audio/Plug-Ins", k), /\.(component|vst3?|clap)$/)),
    bundles(SYS + "/Library/Audio/Plug-Ins/CLAP", /\.clap$/), bundles(SYS + "/Library/Application Support/Avid/Audio/Plug-Ins", /\.aaxplugin$/),
    bundles(SYS + "/Library/Audio/MIDI Drivers", /\.plugin$/), bundles(SYS + "/Library/Image Capture/Devices", /\.app$/),
    bundles(SYS + "/Library/Frameworks", /\.framework$/), bundles(join(HOME, "Library/PreferencePanes"), /\.prefPane$/),
  ])).flat();
  const plugins = [...auPlugins, ...vst, ...vst3, ...more];
  // which makers are live: installed apps, active system extensions, registered app extensions, loaded or running jobs,
  // and anything that runs inside another process (drivers, camera plug-ins, kernel extensions, settings panes, audio plug-ins, helpers)
  // app bundles that live outside the Applications folders (vendor support folders, helpers) still mean the maker is installed
  const otherApps = (await pool(outsideApps(), 8, async (p) => ({ path: p, id: await infoIdOf(p) }))).filter((o) => looseId(o.id) && !isApple(o.id));
  const otherAppIds = [...otherApps.map((o) => o.id), ...lsApps.map((l) => l.id).filter((id) => looseId(id) && !isApple(id))];
  const liveTokens = new Set<string>([...makerOf.values()]);
  for (const id of otherAppIds) liveTokens.add(makerToken(id));
  for (const s of sysexts) if (s.active) liveTokens.add(makerToken(s.id));
  for (const j of jobs) if (j.presence !== "absent" && (j.loaded || j.running)) liveTokens.add(makerToken(j.label));
  for (const b of [...hal, ...dal, ...kexts, ...panes, ...plugins]) if (looseId(b.id) && !isApple(b.id)) liveTokens.add(makerToken(b.id));
  for (const id of pluginIds) if (looseId(id) && !isApple(id)) liveTokens.add(makerToken(id));
  for (const l of userLoaded) if (looseId(l) && !isApple(l)) liveTokens.add(makerToken(l));
  for (const r of running) { const m = r.match(/^(.*?\.app)\//); if (m && !/\/Library\/(Group )?Containers\//i.test(m[1])) { const id = await infoIdOf(m[1]); if (id && looseId(id) && !isApple(id)) liveTokens.add(makerToken(id)); } }
  // a helper runs only through a launchd job, so it makes its maker live only while such a job is loaded or running
  for (const e of entries) if (e.kind === "PrivilegedHelperTools" && looseId(e.id) && jobs.some((j) => j.program === e.path && (j.loaded || j.running))) liveTokens.add(makerToken(e.id));
  const liveTokenList = [...liveTokens].filter(Boolean);
  // command-line tools own data too: a folder holding an installed command's real file, or an id naming an installed command
  // macOS's own command folders hold no third-party tool, so their names (sudo, logger, installer) own nothing
  const binDirs = [...new Set([...(process.env.PATH ?? "").split(":"), SYS + "/opt/homebrew/bin", SYS + "/usr/local/bin", join(HOME, ".local/bin"), join(HOME, "go/bin"), join(HOME, ".cargo/bin"), join(HOME, ".bun/bin")].filter((d) => d && !/^\/(usr\/(bin|sbin|libexec)|bin|sbin|System|Library\/Apple|var\/run\/com\.apple)(\/|$)/.test(d)))];
  const cli = cliOwnership(binDirs, jobs.map((j) => j.program).filter((p): p is string => !!p));
  const unowned = (id: string) => looseId(id) && !isApple(id) && !cli.owns(id) && !ownerOf(id, appIds) && !ownerOf(id, pluginIds) && !ownerOf(id, otherAppIds) && !liveTokenList.some((t) => sameMaker(t, makerToken(id))) && !kept(id);
  const makerParts = new Map<string, string[]>();
  const part = (id: string, what: string) => { if (looseId(id) && !isApple(id)) { const t = makerToken(id); makerParts.set(t, [...(makerParts.get(t) ?? []), what]); } };
  for (const j of jobs) if (j.scope === "system" && j.presence !== "absent") part(j.label, "the background service " + j.label);
  for (const s of sysexts) part(s.id, "the system extension " + s.id);
  for (const h of hal) part(h.id, "the audio driver " + h.name);
  for (const p of plugins) part(p.id, "the audio plug-in " + p.name);
  for (const d of dal) part(d.id, "the camera plug-in " + d.name);
  for (const k of kexts) part(k.id, "the kernel extension " + k.name);
  for (const p of panes) part(p.id, "the settings pane " + p.name);
  for (const e of entries) if (e.kind === "PrivilegedHelperTools") part(e.id, "the privileged helper " + e.id);
  const weight = (w: string) => (/driver|system extension|kernel|camera/.test(w) ? 0 : /plug-in|helper/.test(w) ? 1 : 2);
  const partsFor = (t: string) => [...makerParts.entries()].filter(([k]) => sameMaker(k, t)).flatMap(([, v]) => v).sort((x, y) => weight(x) - weight(y));
  const pre = new Map(apps.map((a) => {
    const fo = a.focus_names.map((n) => focus.get(n)).filter(Boolean).sort((x, y) => (y!.last > x!.last ? 1 : -1))[0];
    const ownJobs = a.bundle_id ? jobs.filter((j) => j.owner === a.bundle_id) : [];
    const live = kept(a.name, a.bundle_id, a.path) || isDeclared([a.name, ...a.focus_names]) || dock.has(a.bundle_id.toLowerCase()) || isRunning(a) || ownJobs.some((j) => j.loaded) || sysexts.some((s) => s.active && a.bundle_id && ownerOf(s.id, [a.bundle_id])) || (a.last_used && ago(a.last_used)! < staleDays) || (fo && ago(fo.last)! < staleDays);
    return [a.path, !!live];
  }));

  // whether anything deep inside an app's own data changed in the window (checked once per app, for its exact-id data)
  const residueFresh = new Map<string, boolean | null>();
  const residueNewest = new Map<string, number>();
  await pool(apps, 6, async (a) => {
    if (!a.bundle_id || isRunning(a)) return;
    const own = entries.filter((e) => e.owner === a.bundle_id && e.match === "bundle-id" && !NO_DESCEND.has(e.kind) && e.kind !== "Caches" && !SHARED_KINDS.has(e.kind));
    let any: boolean | null = false;
    for (const e of own) { const r = await changedWithin(e.path, staleDays); if (r === true) { any = true; break; } if (r === null) any = null; }
    residueFresh.set(a.path, any);
    if (any === true) { let t: number | null = null; for (const e of own) { const n = await newestWithin(e.path, staleDays); if (n != null) t = Math.max(t ?? 0, n); } if (t != null) residueNewest.set(a.path, t); }
  });

  // other copies of each app anywhere Spotlight knows of; when the search fails the app is held as if a copy existed
  const mdCopies = new Map<string, string[]>();
  await pool(apps.filter((a) => a.bundle_id), 8, async (a) => {
    const r = await run("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == '" + a.bundle_id.replace(/['\\]/g, "") + "'c"]);
    const lines = r.out.split("\n");
    // when Spotlight knows this app but its answer leaves this copy out, the answer cannot be trusted either
    // LaunchServices is the main answer; when neither it nor Spotlight knows even this copy, other copies cannot be ruled out
    const lsKnows = lsApps.some((l) => l.path === a.path);
    const lsOthers = lsApps.filter((l) => l.id.toLowerCase() === a.bundle_id.toLowerCase() && l.path !== a.path).map((l) => l.path);
    const mdOthers = r.ok ? lines.filter((p) => p.endsWith(".app") && p !== a.path && !p.includes("/Cleanup-Quarantine/") && !/\/(Daemon |Group )?Containers\//.test(p) && !p.includes(".app/")) : [];
    mdCopies.set(a.path, [...(!lsKnows && !(r.ok && lines.includes(a.path)) ? ["(no registry knows this copy, so other copies cannot be ruled out)"] : []), ...lsOthers, ...mdOthers]);
  });

  // per-app evidence and verdict
  const report = apps.map((a) => {
    const maker = makerOf.get(a.path) ?? null;
    const others = [...(copies.get(a.bundle_id.toLowerCase()) ?? []), ...otherApps.filter((o) => a.bundle_id && o.id.toLowerCase() === a.bundle_id.toLowerCase()).map((o) => o.path), ...(mdCopies.get(a.path) ?? [])].filter((p, i, all) => p !== a.path && all.indexOf(p) === i);
    const liveSibling = maker && maker !== "apple" ? apps.find((b) => b.path !== a.path && makerOf.get(b.path) && sameMaker(makerOf.get(b.path)!, maker) && pre.get(b.path)) : undefined;
    const owned = others.length || !a.bundle_id ? [] : entries.filter((e) => e.owner === a.bundle_id && !SHARED_KINDS.has(e.kind));
    // only data that is this app's alone: its exact id
    const residue = owned.filter((e) => e.match === "bundle-id" && e.id.toLowerCase() === a.bundle_id.toLowerCase());
    const held = owned.filter((e) => !residue.includes(e)).map((e) => e.path); // data matched only by name or a child id stays
    const myJobs = others.length || !a.bundle_id ? [] : jobs.filter((j) => j.owner === a.bundle_id);
    const mySys = a.bundle_id ? sysexts.filter((s) => ownerOf(s.id, [a.bundle_id])) : [];
    const touched = residue.filter((r) => !NO_DESCEND.has(r.kind) && r.kind !== "Caches").map((r) => newestMtime(r.path, true)).filter((t): t is number => t != null);
    const deepTouched = residueFresh.get(a.path);
    const fo = a.focus_names.map((n) => focus.get(n)).filter((x): x is { seconds: number; last: string } => !!x);
    const foLast = fo.map((x) => x.last).sort().pop() ?? null;
    const refFiles = [...(refs.get(a.bundle_id) ?? [])];
    const parts = maker && maker !== "apple" ? partsFor(maker) : [];
    const hosted = [...(a.bundle_id ? pluginIds.filter((p) => ownerOf(p, [a.bundle_id])).map((p) => "the extension " + p) : []), ...embeddedParts(a.path)];
    const undatable = deepTouched === null || residue.some((r) => NO_DESCEND.has(r.kind));
    const signals: Signals = {
      keep: kept(a.name, a.bundle_id, a.path),
      running: isRunning(a),
      background_loaded: myJobs.some((j) => j.loaded === true),
      sysext_active: mySys.some((s) => s.active),
      last_used_days: ago(a.last_used), focus_last_days: foLast ? ago(foLast) : null, focus_covered: focusCovered, history_days: historyDays,
      background_app: a.background_app, installed_days: ago(a.added),
      bundle_changed_days: ago(a.bundle_changed), self_updating: a.source !== "app-store" && a.source !== "apple",
      data_touched_days: deepTouched === true ? (residueNewest.has(a.path) ? agoMs(residueNewest.get(a.path)!) : 0) : touched.length ? agoMs(Math.max(...touched)) : null,
      declared: isDeclared([a.name, ...a.focus_names]), in_dock: dock.has(a.bundle_id.toLowerCase()), referenced: refFiles.length,
      default_handler: (handlers.get(a.bundle_id.toLowerCase()) ?? []).length,
      hosts: hosted.length ? hosted.slice(0, 2).join(" and ") + (hosted.length > 2 ? " (+" + (hosted.length - 2) + " more)" : "") : null, data_undatable: undatable,
      system_component: parts.length ? parts.slice(0, 2).join(" and ") + (parts.length > 2 ? " (+" + (parts.length - 2) + " more)" : "") : null, sibling_in_use: liveSibling?.name ?? null, duplicate_copy: others[0] ?? null,
    };
    return {
      ...a, maker, focus_hours: fo.length ? +(fo.reduce((s, x) => s + x.seconds, 0) / 3600).toFixed(1) : days.length ? 0 : null, signals, ...degradedVerdict(classify(signals, staleDays), degraded),
      residue: residue.map((r) => ({ path: r.path, kind: r.kind, scope: r.scope, match: r.match, id: r.id, size_kb: null as number | null })),
      held_residue: held, jobs: myJobs, system_extensions: mySys, referenced_by: refFiles.slice(0, 5), default_handler_for: (handlers.get(a.bundle_id.toLowerCase()) ?? []).slice(0, 8),
      size_kb: null as number | null,
    };
  });
  await pool(report.filter((a) => a.verdict !== "KEEP"), 8, async (a) => {
    a.size_kb = await duKb(a.path);
    for (const r of a.residue) if (!NO_DESCEND.has(r.kind) && !entries.find((e) => e.path === r.path)?.protected) r.size_kb = await duKb(r.path);
  });

  // leftovers of apps that are gone: nothing installed, registered, running or loaded from that maker, and nothing changed in the window
  const cand = degraded.length ? [] : entries.filter((e) => !e.owner && !SHARED_KINDS.has(e.kind) && isBundleId(e.id) && unowned(e.id) && !cli.holds(e.path));
  const elsewhere = new Set<string>();
  await pool([...new Set(cand.map((e) => e.id))], 12, async (id) => {
    const r = await run("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == '" + id.replace(/['\\]/g, "") + "'c"]);
    if (!r.ok || r.out) elsewhere.add(id); // found, or could not tell: either way not a leftover
  });
  const measured = await pool(cand.filter((e) => !elsewhere.has(e.id)), 8, async (e) => {
    const deep = !NO_DESCEND.has(e.kind);
    const fresh = deep ? await changedWithin(e.path, staleDays) : null;
    return {
      path: e.path, kind: e.kind, scope: e.scope, id: e.id, confidence: HIGH_CONF.has(e.kind) ? "high" : "medium",
      size_kb: deep ? await duKb(e.path) : null, last_changed_days: agoMs(newestMtime(e.path, deep)), fresh,
    };
  });
  // changed in the window, or (outside guarded containers) undatable: not a leftover
  const freshIds = new Set(measured.filter((o) => o.fresh === true || (o.fresh === null && !NO_DESCEND.has(o.kind)) || (o.last_changed_days != null && o.last_changed_days < staleDays)).map((o) => o.id.toLowerCase()));
  const orphanData = measured.filter((o) => !freshIds.has(o.id.toLowerCase())).map((o) => ({ ...o, undated: NO_DESCEND.has(o.kind) }));

  // background jobs: proposed only when provably dead; live ones whose app is gone are reported, never proposed
  const deadJobs: (Job & { why: string })[] = [], liveOrphans: (Job & { why: string })[] = [];
  for (const j of jobs) {
    if (j.owner || kept(j.label, j.plist) || isApple(j.label)) continue;
    if (degraded.length) continue;
    const idle = j.loaded === false && !j.running;
    if (j.empty && idle && unowned(j.label)) { deadJobs.push({ ...j, why: "its job file is empty, nothing is loaded under its name, and no app from its maker is installed" }); continue; }
    if (j.presence === "absent" && idle && unowned(j.label)) { deadJobs.push({ ...j, why: "its program is gone: " + j.program }); continue; }
    const cli = !!j.program && (/^\/(opt\/homebrew|usr\/local)\//.test(j.program) || j.program.startsWith(HOME + "/")) || j.label.startsWith("homebrew.");
    if (j.presence === "present" && idle && !cli && unowned(j.label) && (j.program_changed_days ?? 0) >= staleDays) { deadJobs.push({ ...j, why: "no app from its maker is installed; only this helper remains, not loaded and not running: " + j.program }); continue; }
    // a live job always makes its own maker look live, so this report asks only whether any installed app comes from that maker
    if ((j.loaded || j.running) && !apps.some((a) => makerOf.get(a.path) && sameMaker(makerOf.get(a.path)!, makerToken(j.label)))) liveOrphans.push({ ...j, why: (j.running ? "running" : "loaded") + "; no installed app from its maker" + (j.program ? ": " + j.program : "") });
  }
  const drivers = degraded.length ? [] : [...hal, ...dal].filter((h) => /\/(HAL|DAL)$/.test(dirname(h.path)) && !kept(h.id, h.path) && !otherAppIds.some((id) => sameMaker(makerToken(id), makerToken(h.id))) && looseId(h.id) && !isApple(h.id) && !apps.some((a) => makerOf.get(a.path) && sameMaker(makerOf.get(a.path)!, makerToken(h.id))))
    .map((h) => ({ path: h.path, id: h.id, name: h.name, last_changed_days: agoMs(newestMtime(h.path, false)) }))
    .filter((h) => (h.last_changed_days ?? 0) >= staleDays);

  // large folders with no app behind them
  const onPath = (name: string) => [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin", join(HOME, ".local/bin"), join(HOME, "go/bin"), join(HOME, ".cargo/bin"), join(HOME, ".bun/bin")].some((d) => d && exists(join(d, name)));
  const makerFolder = (name: string) => { const n = norm(name); return n.length >= 3 && (apps.some((a) => norm(a.name).startsWith(n) || namePrefix(name, a.name)) || liveTokenList.some((t) => sameMaker(t, n))); };
  const folders = degraded.length ? [] : entries.filter((e) => !e.owner && !e.protected && !e.id.includes(".") && ((e.kind === "Application Support" && e.scope === "user") || e.kind === "Users/Shared") && !onPath(e.id) && !onPath(e.id.toLowerCase()) && !cli.holds(e.path) && !makerFolder(e.id) && !kept(e.id, e.path)).map((e) => e.path);
  const unnamed = (await pool(folders, 6, async (p) => {
    const size = await duKb(p);
    if (size == null || size < 51200) return null;
    const fresh = await changedWithin(p, staleDays);
    if (fresh !== false) return null;
    return { path: p, id: basename(p), size_kb: size, last_changed_days: agoMs(newestMtime(p, true)) };
  })).filter((x): x is NonNullable<typeof x> => x != null).sort((a, b) => b.size_kb - a.size_kb);

  // privacy permissions (needs Full Disk Access) and background items (needs sudo)
  const access: Record<string, string> = {};
  const tcc: { db: string; service: string; client: string; kind: "bundle" | "path"; allowed: boolean; orphan: boolean }[] = [];
  for (const [db, label] of [[join(HOME, "Library/Application Support/com.apple.TCC/TCC.db"), "user"], [SYS + "/Library/Application Support/com.apple.TCC/TCC.db", "system"]] as const) {
    const r = await shOk("/usr/bin/sqlite3", ["-readonly", "-separator", "\t", db, "select service, client, client_type, auth_value from access"]);
    if (!r.ok) { access["privacy_permissions_" + label] = "unreadable: the terminal app needs Full Disk Access"; continue; }
    access["privacy_permissions_" + label] = "read";
    for (const l of r.out.split("\n").filter(Boolean)) {
      const cols = l.split("\t");
      if (cols.length !== 4) continue;
      const [service, client, type, auth] = cols;
      const isPath = type === "1";
      const md = isPath ? null : await run("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == '" + client.replace(/['\\]/g, "") + "'c"]);
      const orphan = degraded.length ? false : isPath ? presence(client) === "absent" : unowned(client) && !!md?.ok && !md.out;
      tcc.push({ db: label, service: service.replace(/^kTCCService/, ""), client, kind: isPath ? "path" : "bundle", allowed: Number(auth) >= 2, orphan });
    }
  }
  if (degraded.length) access.degraded = "probes failed: " + degraded.join(", ") + "; no leftover or background job is proposed until they work";
  access.background_items = "not read: the Login Items list needs 'sudo sfltool dumpbtm'; jobs were read from their files and launchctl";
  access.focus_time = days.length ? historyDays + " days back to " + days[0] + "; " + windowDaysWithRecords + " of the last " + staleDays + " days have records" + (focusCovered ? "" : " (too few to prove non-use)") : "no focus-time source configured";
  access.spotlight = apps.filter((a) => a.spotlight_record).length + " of " + apps.length + " apps have a Spotlight record; the rest have no last-opened date";
  access.references = !rg ? "not searched: ripgrep not found" : refsOk ? "searched " + roots.length + " root(s)" : "search failed or timed out, so no app is called unreferenced";

  return {
    generated_at: new Date(now).toISOString(), stale_days: staleDays, access,
    counts: { apps: report.length, keep: report.filter((a) => a.verdict === "KEEP").length, review: report.filter((a) => a.verdict === "REVIEW").length, remove: report.filter((a) => a.verdict === "REMOVE").length, orphan_data: orphanData.length, orphan_ids: new Set(orphanData.map((o) => o.id)).size, dead_jobs: deadJobs.length, live_orphan_jobs: liveOrphans.length, drivers: drivers.length, big_unmatched_folders: unnamed.length, orphan_permissions: new Set(tcc.filter((t) => t.orphan).map((t) => t.client)).size },
    apps: report.sort((a, b) => a.verdict.localeCompare(b.verdict) || (b.size_kb ?? 0) - (a.size_kb ?? 0)),
    orphans: { data: orphanData.sort((a, b) => (b.size_kb ?? 0) - (a.size_kb ?? 0)), unnamed, jobs: deadJobs, live_jobs: liveOrphans, drivers, permissions: tcc.filter((t) => t.orphan), fresh_unowned: [...freshIds] },
    system_extensions: sysexts, permissions_total: tcc.length, degraded,
  };
}

// ---------- plan ----------

type Action =
  | { do: "quarantine"; path: string; owner_id?: string; apple_ok?: boolean }
  | { do: "bootout"; label: string; scope: "user" | "system"; plist: string }
  | { do: "permissions-reset"; bundle_id: string; app_path: string }
  | { do: "manual"; text: string };
type Item = { id: string; key: string; group: string; title: string; evidence: string[]; size_kb: number | null; caution: string | null; actions: Action[]; approved: boolean; review_only: boolean; cask?: string | null; judgment?: { pick: "keep" | "ask" | "remove"; why: string }; cluster?: string };
type Plan = { schema: string; created_at: string; audit_generated_at: string; stale_days: number; access: Record<string, string>; degraded?: string[]; items: Item[] };
const REVIEW_ONLY = new Set(["review-app", "leftover-driver", "unmatched-folder", "running-leftover", "leftover-permission", "system-background-job"]);

/** One item per removal. The key names what the item is, so apply can find the same item in a fresh audit. */
function buildPlan(a: any): Plan {
  const items: Item[] = [];
  let n = 0;
  const next = (p: string) => p + String(++n).padStart(3, "0");
  const push = (it: Omit<Item, "approved" | "review_only"> & { review_only?: boolean }) => items.push({ ...it, approved: false, review_only: it.review_only || REVIEW_ONLY.has(it.group) });
  const tccGone = new Set<string>(a.orphans.permissions.filter((t: any) => t.kind === "bundle").map((t: any) => String(t.client)));
  for (const app of a.apps.filter((x: any) => x.verdict !== "KEEP")) {
    const actions: Action[] = [];
    if (app.bundle_id && !app.signals.duplicate_copy) actions.push({ do: "permissions-reset", bundle_id: app.bundle_id, app_path: app.path });
    for (const j of app.jobs) actions.push({ do: "bootout", label: j.label, scope: j.scope, plist: j.plist });
    actions.push({ do: "quarantine", path: app.path, owner_id: app.bundle_id, apple_ok: app.source === "apple" });
    for (const r of app.residue) actions.push({ do: "quarantine", path: r.path, owner_id: app.bundle_id, apple_ok: app.source === "apple" });
    const cautions = [
      app.signals.system_component ? "its maker runs " + app.signals.system_component + ": confirm that hardware or service is retired first" : null,
      app.held_residue?.length ? app.held_residue.length + " data location(s) shared with the maker's other apps stay" : null,
      app.cask ? "Homebrew keeps listing the cask " + app.cask + " until 'brew uninstall --cask " + app.cask + "' after the purge" : null,
      app.bundle_id && !app.signals.duplicate_copy ? "its privacy permission rows are left for you to remove in System Settings, so every step can be undone" : null,
    ].filter(Boolean);
    push({ id: next(app.verdict === "REMOVE" ? "A" : "R"), key: "app:" + app.path, group: app.verdict === "REMOVE" ? "unused-app" : "review-app", title: app.name + (app.version ? " " + app.version : ""), evidence: app.reasons,
      size_kb: (app.size_kb ?? 0) + app.residue.reduce((s: number, r: any) => s + (r.size_kb ?? 0), 0), caution: cautions.join("; ") || null, actions, cask: app.cask });
  }
  const byOrphan = new Map<string, any[]>();
  for (const o of a.orphans.data) byOrphan.set(o.id, [...(byOrphan.get(o.id) ?? []), o]);
  for (const [id, list] of byOrphan) {
    const actions: Action[] = list.map((o) => ({ do: "quarantine", path: o.path }));
    if (tccGone.has(id)) { actions.push({ do: "manual", text: "remove " + id + " from System Settings › Privacy & Security; macOS cannot reset permissions for an app that is gone" }); tccGone.delete(id); }
    const undated = list.some((o) => o.undated);
    const days = Math.min(...list.map((o) => o.last_changed_days ?? 99999));
    push({ id: next("O"), key: "data:" + id, group: "leftover-data", title: id, evidence: ["no app, extension, plug-in, driver, running process or loaded job from this maker", undated ? "outside its container nothing changed in " + a.stale_days + "d" : "nothing under it changed in " + a.stale_days + "d (last " + days + "d ago)", list.length + " location(s): " + [...new Set(list.map((o) => o.kind))].join(", ")],
      size_kb: list.some((o) => o.size_kb == null) ? null : list.reduce((s, o) => s + (o.size_kb ?? 0), 0), caution: undated ? "includes a container macOS guards, so its contents were neither dated nor sized" : null, actions, review_only: undated });
  }
  for (const id of tccGone) push({ id: next("P"), key: "perm:" + id, group: "leftover-permission", title: id, evidence: ["holds a privacy permission", "no app with this id is installed or indexed"], size_kb: null, caution: "manual: macOS cannot reset permissions for an app that is gone", actions: [{ do: "manual", text: "remove " + id + " in System Settings › Privacy & Security" }] });
  for (const t of [...new Map(a.orphans.permissions.filter((t: any) => t.kind === "path").map((t: any) => [t.client, t])).values()] as any[]) push({ id: next("P"), key: "perm:" + t.client, group: "leftover-permission", title: t.client, evidence: ["holds the " + t.service + " permission", "the program it names is gone"], size_kb: null, caution: "manual", actions: [{ do: "manual", text: "remove " + t.client + " in System Settings › Privacy & Security" }] });
  for (const j of a.orphans.jobs) {
    const helper = j.program && j.program.startsWith(SYS + "/Library/PrivilegedHelperTools/") && j.presence === "present" ? j.program : null;
    const actions: Action[] = j.empty ? [{ do: "quarantine", path: j.plist }] : [{ do: "bootout", label: j.label, scope: j.scope, plist: j.plist }];
    if (helper) actions.push({ do: "quarantine", path: helper });
    push({ id: next("J"), key: "job:" + j.plist, group: j.scope === "user" ? "leftover-background-job" : "system-background-job", title: j.label, evidence: [j.why, j.scope + " scope", "not loaded, not running"], size_kb: null, caution: j.scope === "system" ? "admin-owned: moves through sudo.sh, and only if it is not loaded" : null, actions });
  }
  for (const j of a.orphans.live_jobs) push({ id: next("L"), key: "live:" + j.plist, group: "running-leftover", title: j.label, evidence: [j.why, j.scope + " scope"], size_kb: null, caution: "loaded now: apply never unloads a job", actions: [{ do: "manual", text: "unload " + j.label + " (quit what runs it, or log out); the next audit then proposes its job file" }] });
  for (const o of a.orphans.drivers ?? []) push({ id: next("D"), key: "driver:" + o.path, group: "leftover-driver", title: o.name + " (" + o.id + ")", evidence: ["no installed app from this maker", "unchanged for " + o.last_changed_days + "d"], size_kb: null, caution: "a driver can work with no app; check nothing uses it", actions: [{ do: "quarantine", path: o.path }] });
  for (const o of a.orphans.unnamed) push({ id: next("U"), key: "folder:" + o.path, group: "unmatched-folder", title: o.path, evidence: ["matches no installed app, maker or command by name", "nothing under it changed in " + a.stale_days + "d"], size_kb: o.size_kb, caution: "matched by name only", actions: [{ do: "quarantine", path: o.path }] });
  return { schema: PLAN_SCHEMA, created_at: new Date().toISOString(), audit_generated_at: a.generated_at, stale_days: a.stale_days, access: a.access, degraded: a.degraded ?? [], items };
}
const mb = (kb: number | null) => (kb == null ? "?" : kb >= 1048576 ? (kb / 1048576).toFixed(1) + " GB" : Math.round(kb / 1024) + " MB");
function planMarkdown(p: Plan): string {
  const out = ["# Mac cleanup plan", "", "Created " + p.created_at + " · unused means no sign of use in " + p.stale_days + " days · nothing has been changed.", ""];
  for (const [k, v] of Object.entries(p.access)) out.push("- " + k.replace(/_/g, " ") + ": " + v);
  for (const g of [...new Set(p.items.map((i) => i.group))]) {
    const list = p.items.filter((i) => i.group === g);
    out.push("", "## " + g + " (" + list.length + ", " + mb(list.reduce((s, i) => s + (i.size_kb ?? 0), 0)) + ")", "", "| Id | What | Size | Why | Caution | Pick | Approved |", "|---|---|---:|---|---|---|---|");
    for (const i of list) out.push("| " + [i.id, i.title, mb(i.size_kb), i.evidence.join("; "), i.caution ?? "", i.judgment ? i.judgment.pick + ": " + i.judgment.why : "", i.approved ? "yes" : "no"].join(" | ") + " |");
  }
  return out.join("\n") + "\n";
}
function readPlan(path: string): Plan {
  const p = JSON.parse(readFileSync(path, "utf8"));
  invariant(p && p.schema === PLAN_SCHEMA && Array.isArray(p.items) && p.items.every((i: any) => typeof i.key === "string"), "not a " + PLAN_SCHEMA + " plan file: run plan again");
  return p;
}
const writePlan = (path: string, p: Plan) => { invariant(p.schema === PLAN_SCHEMA, "plan schema"); writeFileSync(path, JSON.stringify(p, null, 2)); };

// ---------- apply / restore / purge ----------

/** One root-run move: refuses (exit 1) when something is already at the destination, since BSD mv would nest a folder inside it. */
const guardedMove = (src: string, dst: string) => "if [ -e " + shq(dst) + " ] || [ -L " + shq(dst) + " ]; then echo " + shq("stopped: something is already at " + dst) + " >&2; false; else /bin/mkdir -p " + shq(dirname(dst)) + " && /bin/mv -n -- " + shq(src) + " " + shq(dst) + "; fi";
const inLaunchFolder = (p: string) => /\/Library\/(LaunchAgents|LaunchDaemons)$/.test(dirname(p)) && p.endsWith(".plist");
const infoId = async (app: string) => String((await plistJson(join(app, "Contents/Info.plist"))).CFBundleIdentifier ?? "");
/** Whether the owner can move this entry into the quarantine folder without admin rights: same volume, writable parent, and for a folder, writable itself. */
function userMovable(path: string, quarantineDev: number): string | null {
  try {
    const st = lstatSync(path), parent = dirname(path), pst = statSync(parent);
    const uid = process.getuid?.() ?? -1;
    if (pst.dev !== quarantineDev || st.dev !== quarantineDev) return "on another volume from the quarantine folder";
    accessSync(parent, constants.W_OK);
    // in a sticky folder (/Library/Caches, /Users/Shared) only the owner of the entry or of the folder may move it
    if ((pst.mode & 0o1000) && st.uid !== uid && pst.uid !== uid) return "needs admin rights";
    if (st.isDirectory() && !st.isSymbolicLink()) accessSync(path, constants.W_OK);
    return null;
  } catch (e: any) { return e?.code === "EACCES" || e?.code === "EPERM" ? "needs admin rights" : String(e?.code ?? e); }
}

/**
 * Runs approved items. The plan file says only which items were approved (by key); what each item does is rebuilt
 * from a fresh audit made now, so an edited plan file cannot widen what runs. An item runs whole or not at all:
 * if any of its paths needs admin rights, or one of its jobs is loaded as a system service, nothing in it is done.
 */
async function apply(planPath: string, dry: boolean) {
  const plan = readPlan(planPath);
  const age = (Date.now() - Date.parse(plan.audit_generated_at)) / DAY;
  if (!(age >= 0 && age <= PLAN_MAX_AGE_DAYS)) { console.log("Refused: the audit behind this plan is " + (Number.isFinite(age) ? age.toFixed(1) + " days" : "of unknown") + " old; run audit and plan again (limit " + PLAN_MAX_AGE_DAYS + " days)."); return 2; }
  if (!Number.isFinite(plan.stale_days) || plan.stale_days < 1) { console.log("Refused: the plan's window of days is not valid."); return 2; }
  const approvedItems = new Map(plan.items.filter((i) => i.approved === true).map((i) => [i.key, i]));
  if (!approvedItems.size) { console.log("Nothing approved in this plan; nothing changed."); return 0; }
  console.log("Re-auditing so every action comes from what is on the machine now…");
  const freshAudit = await audit(plan.stale_days);
  if (freshAudit.degraded.length) { console.log("Refused: probes failed (" + freshAudit.degraded.join(", ") + "); nothing changed."); return 2; }
  const fresh = buildPlan(freshAudit);
  // run only what was approved and is still true: same group, same evidence, and only actions the owner saw
  const sig = (a: Action) => a.do + "|" + ("path" in a ? a.path : "label" in a ? a.label + "|" + a.plist : "bundle_id" in a ? a.bundle_id : a.text);
  const shape = (i: Item) => [...(i.evidence ?? []), i.caution ?? ""].map((s) => String(s).replace(/\d+(\.\d+)?/g, "#")).sort().join("|");
  const todo: Item[] = [];
  for (const f of fresh.items) {
    const was = approvedItems.get(f.key);
    if (!was) continue;
    if (f.group !== was.group) { console.log("SKIP  " + was.id + " — it moved from " + was.group + " to " + f.group + " since the plan; plan again"); continue; }
    if (shape(f) !== shape(was)) { console.log("SKIP  " + was.id + " — its evidence changed since the plan; plan again"); continue; }
    const seen = new Set((Array.isArray(was.actions) ? was.actions : []).map(sig));
    const keep = f.actions.filter((a) => seen.has(sig(a)));
    for (const a of f.actions) if (!seen.has(sig(a))) console.log("SKIP  " + was.id + " — new since the plan, not shown to the owner: " + sig(a));
    if (keep.length) todo.push({ ...f, id: was.id, actions: keep });
  }
  for (const [key, was] of approvedItems) if (!fresh.items.some((i) => i.key === key)) console.log("SKIP  " + was.id + " — the fresh audit no longer proposes it (" + key + ")");
  if (!todo.length) { console.log("Nothing approved is still proposed; nothing changed."); return 0; }
  if (!dry) mkdirSync(QUARANTINE, { recursive: true });
  let qBase = QUARANTINE;
  while (!exists(qBase) && qBase !== "/") qBase = dirname(qBase);
  const qDev = statSync(qBase).dev;
  const runDir = join(dry ? QUARANTINE : realpathSync(QUARANTINE), new Date().toISOString().replace(/[:.]/g, "-"));
  const filesRoot = join(runDir, "files");
  const manifest = join(runDir, "manifest.jsonl");
  const uid = String(process.getuid?.() ?? 501);
  let failed = 0, skippedItems = 0;
  const sudo: string[] = [], unsudo: string[] = [];
  const log = (row: Record<string, unknown>) => {
    if (!dry) appendFileSync(manifest, JSON.stringify({ ts: new Date().toISOString(), ...row }) + "\n");
    console.log((row.ok === false ? "FAIL  " : dry ? "WOULD " : "OK    ") + row.item + " " + row.do + " " + (row.from ?? row.target ?? "") + (row.error ? " — " + row.error : row.note ? " — " + row.note : ""));
    if (row.ok === false) failed++;
  };
  if (!dry) { mkdirSync(runDir); mkdirSync(filesRoot); }
  const domainsOf = async (label: string) => {
    const out: { domain: string; path: string | null }[] = [];
    for (const d of ["gui/" + uid, "user/" + uid, "system"]) {
      const p = await shOk("/bin/launchctl", ["print", d + "/" + label]);
      if (p.ok) out.push({ domain: d, path: p.out.match(/^\s*path = (.+)$/m)?.[1]?.trim() ?? null });
    }
    return out;
  };

  for (const it of todo) {
    // preflight: every path checked and movable by the owner, every job a user job; otherwise the whole item waits
    type Move = { path: string; ownerId?: string; appleOk?: boolean; extra: Record<string, unknown> };
    const moves: Move[] = [], jobs: { label: string; plist: string; domain: string | null }[] = [];
    const plists = () => [...new Set(jobs.map((j) => j.plist))];
    let blocked: string | null = null;
    const appPath = it.key.startsWith("app:") ? it.key.slice(4) : null;
    const appMove = appPath ? it.actions.find((a): a is Extract<Action, { do: "quarantine" }> => a.do === "quarantine" && a.path === appPath) : undefined;
    if (appPath && !appMove) blocked = "the approval does not include the app itself";
    for (const a of it.actions) {
      if (blocked) break;
      if (a.do === "quarantine") {
        const c = checkTarget(a.path, { ownerId: a.owner_id, appleOk: a.apple_ok });
        if (!c.ok) { blocked = c.why + ": " + a.path; break; }
        moves.push({ path: c.path, ownerId: a.owner_id, appleOk: a.apple_ok, extra: a === appMove && it.cask ? { cask: it.cask } : {} });
      } else if (a.do === "bootout") {
        const c = checkTarget(a.plist);
        if (!validLabel(a.label) || !c.ok || !inLaunchFolder(c.path)) { blocked = "job refused: " + a.label; break; }
        if (String((await plistJson(c.path)).Label ?? "") !== a.label) { blocked = "the job file's own label differs: " + c.path; break; }
        // apply never unloads anything: a job that is loaded now means the item waits (quit it or log out, then apply again)
        const found = await domainsOf(a.label);
        if (found.length) { blocked = a.label + " is loaded now (" + found.map((f) => f.domain).join(", ") + "); quit it or log out, then run apply again"; break; }
        jobs.push({ label: a.label, plist: c.path, domain: null });
      }
    }
    let admin = false;
    for (const m of [...moves.map((m) => m.path), ...plists()]) {
      if (blocked) break;
      if (!exists(m)) continue;
      const why = userMovable(m, qDev);
      if (why === "needs admin rights") admin = true;
      else if (why) blocked = why + ": " + m;
    }
    if (blocked) { skippedItems++; console.log("SKIP  " + it.id + " — " + blocked + "; nothing in this item was done"); continue; }

    // an item that needs admin rights goes whole into sudo.sh: the app first, then each job file and data path only if the one before moved
    if (admin) {
      const appFirst = [...moves.filter((m) => m.path === appMove?.path), ...plists().map((p) => ({ path: p, extra: {} } as Move)), ...moves.filter((m) => m.path !== appMove?.path)].filter((m) => exists(m.path));
      if (!appFirst.length) { skippedItems++; console.log("SKIP  " + it.id + " — nothing of it is left to move"); continue; }
      const chain = appFirst.map((m) => guardedMove(m.path, join(filesRoot, m.path)));
      const tag = String(it.id).replace(/[^A-Za-z0-9]/g, "");
      sudo.push("# item " + tag, "{ " + chain.join(" && ") + "; } || echo " + shq("stopped " + tag + "; what moved is in the run's files folder") + " >&2");
      for (const m of appFirst) unsudo.push("if [ -e " + shq(join(filesRoot, m.path)) + " ] || [ -L " + shq(join(filesRoot, m.path)) + " ]; then " + guardedMove(join(filesRoot, m.path), m.path) + " || true; fi");
      for (const m of appFirst) log({ item: it.id, do: "quarantine", from: m.path, to: join(filesRoot, m.path), ok: true, admin: true, owner_id: m.ownerId, ...m.extra, note: "in sudo.sh" });
      for (const a of it.actions) if (a.do === "permissions-reset") log({ item: it.id, do: "manual", target: a.bundle_id, ok: true, note: "permissions: remove this app's rows in System Settings › Privacy & Security once sudo.sh has run" });
      for (const a of it.actions) if (a.do === "manual") log({ item: it.id, do: "manual", target: a.text, ok: true, note: "left for the owner" });
      continue;
    }

    const appId = appMove && exists(appMove.path) ? await infoId(appMove.path) : null;
    // move the app, then its job files and data; jobs were checked above to be unloaded, so nothing is unloaded or reloaded here
    const move = (m: Move): boolean => {
      if (!exists(m.path)) { log({ item: it.id, do: "quarantine", from: m.path, ok: true, note: "already gone" }); return true; }
      const to = join(filesRoot, m.path);
      invariant(to.startsWith(filesRoot + "/"), "quarantine destination stays inside the run folder");
      const job = jobs.find((j) => j.plist === m.path);
      const jobInfo = job ? { job_label: job.label } : {};
      if (dry) { log({ item: it.id, do: "quarantine", from: m.path, to }); return true; }
      if (exists(to)) { log({ item: it.id, do: "quarantine", from: m.path, ok: false, error: "already in this run's quarantine" }); return false; }
      try { mkdirSync(dirname(to), { recursive: true }); renameSync(m.path, to); log({ item: it.id, do: "quarantine", from: m.path, to, ok: true, owner_id: m.ownerId, ...m.extra, ...jobInfo }); return true; }
      catch (e: any) { log({ item: it.id, do: "quarantine", from: m.path, ok: false, error: String(e?.code ?? e?.message ?? e) }); return false; }
    };
    const appM = appMove ? moves.find((m) => m.path === appMove.path) : undefined;
    if (appM && !move(appM)) continue;
    for (const p of plists()) move({ path: p, extra: {} });
    for (const m of moves) if (m !== appM) move(m);
    // 3. permissions are never reset here (tccutil cannot be undone); the item names them for System Settings
    for (const a of it.actions) if (a.do === "permissions-reset" && appMove?.path === a.app_path && appId === a.bundle_id) log({ item: it.id, do: "manual", target: a.bundle_id, ok: true, note: "permissions: remove this app's rows in System Settings › Privacy & Security" });
    for (const a of it.actions) if (a.do === "manual") log({ item: it.id, do: "manual", target: a.text, ok: true, note: "left for the owner" });
  }
  if (sudo.length && !dry) {
    writeFileSync(join(runDir, "sudo.sh"), SUDO_HEAD + "if [ $(( $(/bin/date +%s) - " + Math.floor(Date.now() / 1000) + " )) -gt 86400 ]; then echo 'This script is over a day old; run apply again so it is checked against the Mac as it is now.' >&2; exit 1; fi\n" + sudo.join("\n") + "\n/usr/bin/touch " + shq(join(runDir, "sudo-ran")) + "\n", { mode: 0o700 });
    writeFileSync(join(runDir, "restore-sudo.sh"), SUDO_HEAD + unsudo.join("\n") + "\n", { mode: 0o700 });
    console.log("\nItems that need admin rights wait in " + join(runDir, "sudo.sh") + " (moves only; undo with restore-sudo.sh)");
  }
  console.log("\n" + (dry ? "Dry run: nothing changed." : "Quarantine: " + runDir) + " · " + todo.length + " item(s) · " + skippedItems + " skipped · " + failed + " failure(s)");
  return failed ? 1 : 0;
}
/** Run folder checks shared by restore and purge: one folder directly inside the quarantine folder, no symlink. */
function runFolder(runDir: string): string {
  const plain = runDir.replace(/\/+$/, "");
  const qReal = realpathSync(QUARANTINE), real = realpathSync(plain);
  invariant(dirname(real) === qReal && !lstatSync(plain).isSymbolicLink(), "only one run folder directly inside the quarantine folder");
  return real;
}
async function restore(runDir: string) {
  const real = runFolder(runDir);
  const filesRoot = join(real, "files");
  invariant(exists(filesRoot) && !lstatSync(filesRoot).isSymbolicLink() && realpathSync(filesRoot) === filesRoot, "the run's files folder is a plain folder inside it");
  let back = 0, skipped = 0;
  const rows = readFileSync(join(real, "manifest.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // the app first (rows are in the order they were moved), so a job never reloads before its program is back
  for (const r of rows) {
    if (r.do !== "quarantine" || r.ok !== true || r.admin || typeof r.to !== "string" || typeof r.from !== "string") continue;
    if (r.to !== join(filesRoot, r.from)) { skipped++; console.log("SKIP " + r.to + " (does not match its source)"); continue; }
    let toReal: string;
    try { toReal = join(realpathSync(dirname(r.to)), basename(r.to)); } catch { continue; }
    if (!toReal.startsWith(filesRoot + "/")) { skipped++; console.log("SKIP " + r.to + " (leaves this run)"); continue; }
    const c = checkTarget(r.from, { ownerId: r.owner_id, appleOk: true });
    if (!c.ok) { skipped++; console.log("SKIP " + r.from + " — " + c.why); continue; }
    if (!exists(r.to)) continue;
    if (exists(r.from)) { skipped++; console.log("SKIP " + r.from + " (something is there now)"); continue; }
    try { renameSync(r.to, r.from); back++; console.log("BACK " + r.from); } catch (e: any) { skipped++; console.log("FAIL " + r.from + " — " + (e?.message ?? e)); }
  }
  if (exists(join(real, "restore-sudo.sh"))) console.log("\nItems moved by sudo.sh come back with: sudo " + join(real, "restore-sudo.sh"));
  console.log("\nRestored " + back + ", skipped " + skipped + ". Background jobs load again at the next login. Privacy permissions were never touched.");
  return skipped ? 1 : 0;
}
async function purge(runDir: string, soakDays: number) {
  if (!Number.isFinite(soakDays) || soakDays < 0) { console.log("Refused: --soak-days must be a number of days."); return 2; }
  const real = runFolder(runDir);
  const manifest = join(real, "manifest.jsonl");
  const clock = Math.max(lstatSync(manifest).mtimeMs, exists(join(real, "sudo-ran")) ? lstatSync(join(real, "sudo-ran")).mtimeMs : 0); // the soak runs from the last move
  const age = (Date.now() - clock) / DAY;
  if (!(age >= soakDays)) { console.log("Refused: this run's last move was " + age.toFixed(1) + " days ago and the soak is " + soakDays + " days."); return 1; }
  const files = join(real, "files");
  invariant(!exists(files) || !lstatSync(files).isSymbolicLink(), "the run's files folder is a plain folder inside it");
  const uid = String(process.getuid?.() ?? 501);
  const foreign = exists(files) ? await run("/usr/bin/find", [files, "!", "-user", uid, "-print", "-quit"]) : { ok: true, out: "" };
  if (!foreign.ok || foreign.out) {
    writeFileSync(join(real, "purge-sudo.sh"), SUDO_HEAD + "/bin/rm -rf -- " + shq(join(real, "files")) + "\n", { mode: 0o700 });
    console.log("Some quarantined files belong to another user. Run: sudo " + join(real, "purge-sudo.sh") + ", then purge again. Nothing was removed.");
    return 1;
  }
  const casks = new Set<string>();
  try { for (const l of readFileSync(manifest, "utf8").split("\n").filter(Boolean)) { const r = JSON.parse(l); if (typeof r.cask === "string") casks.add(r.cask); } } catch {}
  rmSync(real, { recursive: true, force: true });
  console.log("Purged " + real);
  for (const c of casks) console.log("Homebrew still lists the cask " + c + ": brew uninstall --cask " + c);
  return 0;
}

// ---------- cli ----------

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? "help";
  const flag = (n: string) => { const i = argv.indexOf("--" + n); const v = i !== -1 ? argv[i + 1] : undefined; return v && !v.startsWith("--") ? v : undefined; };
  const has = (n: string) => argv.includes("--" + n);
  if (cmd === "audit") {
    const stale = Number(flag("stale-days") ?? loadConfig().staleDays ?? 90);
    if (!Number.isFinite(stale) || stale < 1) { console.log("--stale-days must be a number of days"); return 2; }
    const a = await audit(stale);
    if (flag("out")) writeFileSync(flag("out")!, JSON.stringify(a, null, 2));
    if (has("json")) { console.log(JSON.stringify(a, null, 2)); return 0; }
    console.log("Apps: " + a.counts.apps + " · keep " + a.counts.keep + " · review " + a.counts.review + " · remove " + a.counts.remove);
    console.log("Leftovers of apps that are gone: " + a.counts.orphan_ids + " app id(s) in " + a.counts.orphan_data + " location(s), " + a.counts.dead_jobs + " dead background job(s), " + a.counts.live_orphan_jobs + " live helper(s) whose app is gone, " + a.counts.drivers + " driver(s), " + a.counts.big_unmatched_folders + " large folder(s)");
    for (const [k, v] of Object.entries(a.access)) console.log("  " + k.replace(/_/g, " ") + ": " + v);
    for (const v of ["REMOVE", "REVIEW"]) for (const x of a.apps.filter((y) => y.verdict === v)) console.log(v.padEnd(7) + x.name.padEnd(34).slice(0, 34) + mb(x.size_kb).padStart(9) + "  " + x.reasons.join("; "));
    return 0;
  }
  if (cmd === "plan") {
    if (!flag("audit") || !flag("out")) { console.log("plan needs --audit and --out"); return 2; }
    const p = buildPlan(JSON.parse(readFileSync(flag("audit")!, "utf8")));
    writePlan(flag("out")!, p);
    if (flag("md")) writeFileSync(flag("md")!, planMarkdown(p));
    console.log("Plan: " + p.items.length + " item(s), none approved. " + flag("out"));
    return 0;
  }
  if (cmd === "pick") {
    if (!flag("plan")) { console.log("pick needs --plan"); return 2; }
    const p = readPlan(flag("plan")!);
    const byId = new Map(p.items.map((i) => [i.id, i]));
    const rows: { id: string; pick: string; why: string; cluster?: string }[] = flag("file") ? JSON.parse(readFileSync(flag("file")!, "utf8")) : (flag("ids") ?? "").split(",").filter(Boolean).map((id) => ({ id, pick: flag("as") ?? "", why: flag("why") ?? "", cluster: flag("cluster") }));
    const bad = rows.filter((r) => !byId.has(r.id) || !["keep", "ask", "remove"].includes(r.pick) || !r.why);
    if (bad.length || !rows.length) { console.log("Refused: " + (rows.length ? bad.map((r) => r.id + (!byId.has(r.id) ? " (no such item)" : !r.why ? " (no reason)" : " (pick is keep, ask or remove)")).join(", ") : "no items named")); return 1; }
    for (const r of rows) { const it = byId.get(r.id)!; it.judgment = { pick: r.pick as any, why: r.why }; if (r.cluster) it.cluster = r.cluster; if (r.pick !== "remove") it.approved = false; }
    writePlan(flag("plan")!, p);
    if (flag("md")) writeFileSync(flag("md")!, planMarkdown(p));
    console.log("Recorded " + rows.length + " judgment(s).");
    return 0;
  }
  if (cmd === "approve") {
    if (!flag("plan")) { console.log("approve needs --plan"); return 2; }
    const p = readPlan(flag("plan")!);
    const ids = (flag("ids") ?? "").split(",").filter(Boolean), except = new Set((flag("except") ?? "").split(",").filter(Boolean)), group = flag("group");
    const known = new Set(p.items.map((i) => i.id));
    const unknown = [...ids, ...except].filter((i) => !known.has(i));
    if (unknown.length) { console.log("Refused: no such item(s): " + unknown.join(", ")); return 1; }
    if (group && !p.items.some((i) => i.group === group)) { console.log("Refused: no item in group " + group); return 1; }
    if (!ids.length && !group && !has("all")) { console.log("Name --ids, --group or --all."); return 2; }
    const judged = p.items.some((i) => i.judgment);
    const heldSkipped: string[] = [];
    let n = 0;
    for (const i of p.items) {
      if (except.has(i.id)) continue;
      // a held item (review_only) is approved only by naming it: a blanket approval never overrides the audit's hold
      const bulk = !i.review_only && (!judged || i.judgment?.pick === "remove");
      if ((has("all") || (!!group && i.group === group)) && !bulk && i.review_only && i.judgment?.pick === "remove" && !ids.includes(i.id)) heldSkipped.push(i.id);
      const byAll = has("all") && bulk;
      const byGroup = !!group && i.group === group && bulk;
      if (ids.includes(i.id) || byAll || byGroup) { i.approved = true; n++; }
    }
    writePlan(flag("plan")!, p);
    if (flag("md")) writeFileSync(flag("md")!, planMarkdown(p));
    console.log("Approved " + n + " item(s); " + p.items.filter((i) => i.approved).length + " of " + p.items.length + " approved in total.");
    if (heldSkipped.length) console.log(heldSkipped.length + " held item(s) judged remove were not approved; name each with --ids: " + heldSkipped.join(","));
    return 0;
  }
  if (cmd === "apply") { if (!flag("plan")) { console.log("apply needs --plan"); return 2; } return apply(flag("plan")!, has("dry-run")); }
  if (cmd === "restore") { if (!flag("run")) { console.log("restore needs --run"); return 2; } return restore(flag("run")!); }
  if (cmd === "purge") { if (!flag("run")) { console.log("purge needs --run"); return 2; } return purge(flag("run")!, flag("soak-days") == null ? 14 : Number(flag("soak-days"))); }
  console.log("Cleanup.ts audit|plan|pick|approve|apply|restore|purge — see Cleanup.help.md");
  return cmd === "help" ? 0 : 2;
}
if (import.meta.main) process.exit(await main());
