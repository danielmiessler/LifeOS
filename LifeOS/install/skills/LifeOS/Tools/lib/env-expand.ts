/**
 * env-expand — the one write-time transform for the payload's settings `env` values.
 *
 * The harness injects env values verbatim with no shell expansion, so InstallSettings
 * expands them when it writes settings.json, and Uninstall applies the same transform
 * to recognise the values it placed.
 */

import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function installerStat(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function canonicalPath(path: string): string {
  const abs = resolve(path);
  if (installerStat(abs)) return realpathSync(abs);
  return join(canonicalPath(dirname(abs)), relative(dirname(abs), abs));
}

/** The anchor is an explicitly chosen root. Refuse links and special files beneath it. */
export function assertInstallerPath(path: string, anchor = dirname(path)): void {
  const rel = relative(anchor, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error(`${path} is outside ${anchor}`);
  let current = resolve(anchor);
  for (const segment of rel.split(sep).filter(Boolean)) {
    current = join(current, segment);
    const entry = installerStat(current);
    if (entry && !entry.isDirectory() && !entry.isFile()) throw new Error(`installer refuses a symlink or special file at ${current}`);
  }
}

export function newSettingsMode(path: string): number | undefined {
  return ["settings.json", "settings.user.json"].includes(basename(path)) ? 0o600 : undefined;
}

/** Create an exclusive sibling and publish it with one rename, preserving the destination mode. */
export function writeInstallerFile(path: string, content: string, anchor: string, mode?: number): void {
  assertInstallerPath(path, anchor);
  const existing = installerStat(path);
  if (existing && !existing.isFile()) throw new Error(`installer expected a regular file at ${path}`);
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const temp = mkdtempSync(join(parent, ".lifeos-write-"));
  const file = join(temp, "file");
  try {
    const effective = mode ?? (existing ? existing.mode & 0o7777 : newSettingsMode(path));
    writeFileSync(file, content, { flag: "wx", mode: effective });
    if (effective !== undefined) chmodSync(file, effective);
    assertInstallerPath(path, anchor);
    renameSync(file, path);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function copyInstallerFile(source: string, destination: string, anchor: string): void {
  assertInstallerPath(destination, anchor);
  copyFileSync(source, destination, constants.COPYFILE_EXCL);
}

/** Expand a LEADING $HOME / ${HOME} / ~ path segment. Mid-string refs are left alone. */
export function expandLeadingHome(value: string, home: string): string {
  if (!home) return value;
  if (value === "$HOME" || value === "${HOME}" || value === "~") return home;
  if (value.startsWith("$HOME/")) return home + value.slice("$HOME".length);
  if (value.startsWith("${HOME}/")) return home + value.slice("${HOME}".length);
  if (value.startsWith("~/")) return home + value.slice(1);
  return value;
}

/**
 * The template writes the default config root as `$HOME/.claude`. A value under it is
 * rebased onto the actual config root first (so `--config-root <dir>` moves LIFEOS_DIR
 * with the settings), then any remaining leading home reference is expanded.
 */
export function expandEnvValue(value: string, home: string, configRoot: string): string {
  const m = value.match(/^(?:\$HOME|\$\{HOME\}|~)\/\.claude(?=\/|$)/);
  if (m && configRoot) return configRoot.replace(/\/+$/, "") + value.slice(m[0].length);
  return expandLeadingHome(value, home);
}

export function expandSettingsEnv(settings: Record<string, unknown>, home: string, configRoot: string): number {
  const env = settings.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return 0;
  const values = env as Record<string, unknown>;
  let changed = 0;
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== "string") continue;
    const expanded = expandEnvValue(value, home, configRoot);
    if (expanded !== value) { values[key] = expanded; changed++; }
  }
  return changed;
}

// ── Relocated config root (GHSA-9mrq-6fc8-fmc7, @jdrolls) ──────────────────────────────
// The shipped permission rules and autoMode prose name the default root as `~/.claude`.
// On an install whose root is elsewhere (`--config-root` / CLAUDE_CONFIG_DIR) those rules
// match nothing, so the `.env` deny/ask guards and the root-removal guards protect a
// directory LifeOS does not live in. These helpers rewrite a `~/.claude` / `$HOME/.claude`
// / `${HOME}/.claude` path token to the real root. At the default root they change
// nothing, so the default install is byte-identical.

/** `~/.claude` (or its $HOME spellings) as a whole path token; `~/.claude.json` and `~/.claudeX` are other files. */
const DEFAULT_ROOT_TOKEN = /(^|[\s("'`=:,])(~|\$HOME|\$\{HOME\})\/\.claude(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;

/** File-path rule tools: an absolute path in their specifier is written `//abs` (Claude Code permission syntax). */
const PATH_RULE = /^(?:Read|Edit|Write|Glob|Grep|NotebookEdit|NotebookRead)\(/;

function trimRoot(p: string): string { return p.length > 1 ? p.replace(/\/+$/, "") : p; }

/** True when `configRoot` is the default `<home>/.claude`, the only root the shipped rules name correctly. */
export function isDefaultConfigRoot(home: string, configRoot: string): boolean {
  return !configRoot || !home || trimRoot(configRoot) === `${trimRoot(home)}/.claude`;
}

/**
 * Why `configRoot` cannot carry the shipped rules, or null when it can. A relative root
 * has no fixed meaning (`alt` would become `Read(/alt/.env)`), and a root that is home,
 * an ancestor of home, or `/` turns `Edit(~/.claude/**)` into `Edit(~/**)` or wider: every
 * root guard and trust line would then cover the user's whole home.
 */
export function unsafeConfigRootReason(home: string, configRoot: string): string | null {
  if (!configRoot) return null;
  if (!configRoot.startsWith("/")) return `config root "${configRoot}" is not an absolute path; resolve it before rebasing`;
  let root: string, h: string;
  try {
    root = canonicalPath(configRoot);
    h = canonicalPath(home);
  } catch (error) {
    return `config root "${configRoot}" cannot be resolved safely: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (root === "/" || root === h || h.startsWith(`${root}/`))
    return `config root "${configRoot}" is ${root === h ? "the home directory" : "an ancestor of the home directory"}; the shipped ~/.claude rules would widen to cover all of ${root === h ? "~" : root}. Choose a dedicated directory such as ~/.claude-alt`;
  return null;
}

/**
 * Rebase one rule or prose string onto `configRoot`. Under home the root keeps the
 * spelling it was written with (`~/alt`, `$HOME/alt`); outside home it becomes the
 * absolute path, written `//abs` inside a Read/Edit-style path rule. Throws on a root
 * `unsafeConfigRootReason` refuses: the transform never emits a widened rule.
 */
export function rebaseRootRef(value: string, home: string, configRoot: string, pathRule = false): string {
  const unsafe = unsafeConfigRootReason(home, configRoot);
  if (unsafe) throw new Error(`rebaseRootRef: ${unsafe}`);
  if (isDefaultConfigRoot(home, configRoot)) return value;
  return renderRootRef(value, home, configRoot, pathRule);
}

/** Rebase shipped rules without rewriting any user-authored rules. */
export function permissionRootMapper(home: string, configRoot: string, absoluteNested = false): (rule: string) => string {
  const unsafe = unsafeConfigRootReason(home, configRoot);
  if (unsafe) throw new Error(unsafe);
  return isDefaultConfigRoot(home, configRoot)
    ? (rule) => rule
    : (rule) => renderRootRef(rule, home, configRoot, PATH_RULE.test(rule), absoluteNested);
}

function renderRootRef(value: string, home: string, configRoot: string, pathRule = false, absoluteNested = false): string {
  const root = trimRoot(configRoot), h = trimRoot(home);
  // A persisted nested system layer is rebased again by the runtime merger.
  const rel = root.startsWith(`${h}/`) && !(absoluteNested && root.startsWith(`${h}/.claude/`))
    ? root.slice(h.length + 1) : null;
  return value.replace(DEFAULT_ROOT_TOKEN, (_m, lead: string, spelling: string) => {
    if (rel !== null) return `${lead}${spelling}/${rel}`;
    return `${lead}${pathRule ? "/" : ""}${root}`;
  });
}

const ruleLists = (settings: Record<string, unknown>): unknown[][] => {
  const out: unknown[][] = [];
  const perms = settings.permissions;
  if (perms && typeof perms === "object") for (const k of ["allow", "deny", "ask"]) { const l = (perms as Record<string, unknown>)[k]; if (Array.isArray(l)) out.push(l); }
  const auto = settings.autoMode;
  if (auto && typeof auto === "object") for (const l of Object.values(auto as Record<string, unknown>)) if (Array.isArray(l)) out.push(l);
  return out;
};

function sandboxPathLists(settings: Record<string, unknown>): unknown[][] {
  const sandbox = settings.sandbox as Record<string, unknown> | undefined;
  const filesystem = sandbox?.filesystem as Record<string, unknown> | undefined;
  return [filesystem?.allowWrite, filesystem?.denyWrite, filesystem?.denyRead].filter(Array.isArray);
}

/**
 * Rebase permission rules, autoMode prose, and sandbox filesystem paths onto
 * `configRoot`, in place; returns how many strings changed. A no-op
 * at the default root. Callers pass the shipped template only, never a user's own rules
 * (a user rule naming a real ~/.claude means that directory).
 */
export function rebaseSettingsRoot(settings: Record<string, unknown>, home: string, configRoot: string, absoluteNested = false): number {
  const unsafe = unsafeConfigRootReason(home, configRoot);
  if (unsafe) throw new Error(`rebaseSettingsRoot: ${unsafe}`);
  if (isDefaultConfigRoot(home, configRoot)) return 0;
  const perms = settings.permissions as Record<string, unknown> | undefined;
  const permLists = new Set<unknown>(perms && typeof perms === "object" ? [perms.allow, perms.deny, perms.ask] : []);
  const sandboxLists = new Set(sandboxPathLists(settings));
  let n = 0;
  for (const list of [...ruleLists(settings), ...sandboxLists]) {
    const sandboxPaths = sandboxLists.has(list);
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      if (typeof v !== "string" || (sandboxPaths && !namesDefaultRoot(v, home, configRoot))) continue;
      const next = renderRootRef(v, home, configRoot, permLists.has(list) && PATH_RULE.test(v), absoluteNested && !sandboxPaths);
      if (next !== v) { list[i] = next; n++; }
    }
  }
  return n;
}

/** Whether a settings value still names the default root. */
function namesDefaultRoot(value: unknown, home = "", configRoot = ""): value is string {
  if (typeof value !== "string") return false;
  const nested = trimRoot(configRoot).startsWith(`${trimRoot(home)}/.claude/`)
    ? trimRoot(configRoot).slice(`${trimRoot(home)}/.claude`.length) : "";
  return [...value.matchAll(DEFAULT_ROOT_TOKEN)].some((match) => {
    if (!nested) return true;
    const rest = value.slice(match.index + match[0].length);
    return !rest.startsWith(nested) || !/^(?:$|[/\s)"'`,*;:?!]|\.(?![A-Za-z0-9]))/.test(rest.slice(nested.length));
  });
}

export function defaultRootRefs(settings: Record<string, unknown>, home?: string, configRoot?: string): string[] {
  return [...ruleLists(settings), ...sandboxPathLists(settings)].flat().filter((v): v is string => namesDefaultRoot(v, home, configRoot));
}

// ── Healing an existing install's autoMode (GHSA-9mrq-6fc8-fmc7, second half) ───────────
// An install that already has `autoMode` keeps it through a merge, so a relocated install
// upgraded in place kept prose that names only ~/.claude. The heal is add-only: no line is
// removed or edited; each line that names ~/.claude gets its real-root twin appended to the
// same list. A twin may only tighten, never grant trust the user did not already hold:
//   - restricting lists (hard_deny, soft_deny, any list but the two below): every line;
//   - trust-granting lists (allow, environment): only a line LifeOS shipped verbatim, whose
//     twin is the line a fresh install at this root gets. A trust line the user wrote about
//     ~/.claude means that directory and is left alone, unduplicated.

/** autoMode lists whose lines grant trust; a twin there widens what the classifier approves. */
const AUTO_MODE_TRUST_LISTS: ReadonlySet<string> = new Set(["allow", "environment"]);

export interface AutoModeHeal {
  /** `<list>: <twin>` for every real-root line appended. */
  added: string[];
  /** Trust lines naming ~/.claude that stay as written: user lines (no twin), and shipped lines (twin added). */
  staleTrust: string[];
}

function twinsOwed(list: unknown[], key: string, shipped: ReadonlySet<unknown>, home: string, configRoot: string): string[] {
  return list.filter((v): v is string => namesDefaultRoot(v, home, configRoot))
    .filter((line) => !AUTO_MODE_TRUST_LISTS.has(key) || shipped.has(line));
}

const shippedLines = (shippedAutoMode: unknown, key: string): ReadonlySet<unknown> => {
  const l = shippedAutoMode && typeof shippedAutoMode === "object" ? (shippedAutoMode as Record<string, unknown>)[key] : undefined;
  return new Set(Array.isArray(l) ? l : []);
};

/**
 * Append, in place, the real-root twin of every autoMode line the rules above say is owed
 * one. `shippedAutoMode` is the payload template's autoMode BEFORE rebasing (the lines
 * LifeOS wrote). A no-op at the default root or when `settings.autoMode` is not an object.
 */
export function healAutoModeRoot(settings: Record<string, unknown>, shippedAutoMode: unknown, home: string, configRoot: string): AutoModeHeal {
  const out: AutoModeHeal = { added: [], staleTrust: [] };
  const auto = settings.autoMode;
  if (isDefaultConfigRoot(home, configRoot) || !auto || typeof auto !== "object") return out;
  for (const [key, list] of Object.entries(auto as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    if (AUTO_MODE_TRUST_LISTS.has(key)) out.staleTrust.push(...list.filter((v) => namesDefaultRoot(v, home, configRoot)).map((l) => `${key}: ${l}`));
    for (const line of twinsOwed(list, key, shippedLines(shippedAutoMode, key), home, configRoot)) {
      const twin = rebaseRootRef(line, home, configRoot);
      if (list.includes(twin)) continue;
      list.push(twin);
      out.added.push(`${key}: ${twin}`);
    }
  }
  return out;
}

/** Owed real-root twins still missing from `settings.autoMode`, as `<list>: <line>`; empty when healed. */
export function autoModeRootGaps(settings: Record<string, unknown>, shippedAutoMode: unknown, home: string, configRoot: string): string[] {
  const auto = settings.autoMode;
  if (isDefaultConfigRoot(home, configRoot) || !auto || typeof auto !== "object") return [];
  const gaps: string[] = [];
  for (const [key, list] of Object.entries(auto as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    for (const line of twinsOwed(list, key, shippedLines(shippedAutoMode, key), home, configRoot))
      if (!list.includes(rebaseRootRef(line, home, configRoot))) gaps.push(`${key}: ${line}`);
  }
  return gaps;
}
