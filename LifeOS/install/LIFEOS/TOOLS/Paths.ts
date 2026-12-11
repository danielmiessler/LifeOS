/**
 * @version 1.0.6.7
 * Centralized Path Resolution — canonical home is LIFEOS/TOOLS.
 *
 * Moved here from hooks/lib/paths.ts on 2026-09-03 (hooks/lib/paths.ts now
 * re-exports this file). TOOLS imports modules from hooks/lib, and DeployCore
 * places both LIFEOS/TOOLS and hooks/lib at step 4.5 on every install.
 * Surfaced by the config-root class reports (public issues #1974 @sabo961,
 * #1968 @bytebyrobert, #1955 @pybe).
 *
 * Two root directories:
 * - LIFEOS_DIR (~/.claude/LIFEOS) — LifeOS data: MEMORY, Algorithm, Tools, USER
 * - Claude home (~/.claude) — Claude Code: settings, skills, hooks, commands, agents
 *
 * Usage:
 *   import { getLifeosDir, getClaudeDir, lifeosPath } from "../../LIFEOS/TOOLS/Paths";  // or "./Paths" inside LIFEOS/TOOLS
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'fs';
import { homedir, tmpdir, userInfo } from 'os';
import { dirname, join, resolve, sep } from 'path';

/** expandPath against an explicit home directory, for callers that must not read the process's own. */
export function expandPathFrom(path: string, home: string): string {
  return path
    .replace(/^\$HOME(?=\/|$)/, () => home)
    .replace(/^\$\{HOME\}(?=\/|$)/, () => home)
    .replace(/^~(?=\/|$)/, () => home);
}

/**
 * Expand shell variables in a path string
 * Supports: $HOME, ${HOME}, ~
 */
export function expandPath(path: string): string {
  const home = homedir();

  return path
    .replace(/^\$HOME(?=\/|$)/, home)
    .replace(/^\$\{HOME\}(?=\/|$)/, home)
    .replace(/^~(?=\/|$)/, home);
}

/**
 * Get the LifeOS data directory (expanded).
 *
 * Priority:
 *   1. CLAUDE_PLUGIN_ROOT (plugin install) → <root>/LIFEOS
 *   2. LIFEOS_DIR env var (expanded)
 *   3. ~/.claude/LIFEOS  (live default — byte-identical to pre-plugin behavior)
 *
 * The CLAUDE_PLUGIN_ROOT guard MUST precede the LIFEOS_DIR check: in a packed
 * plugin, the launcher exports LIFEOS_DIR equal to CLAUDE_PLUGIN_ROOT (the flattened
 * claude-home root), so trusting LIFEOS_DIR first would drop the trailing /LIFEOS
 * segment and mis-resolve lifeosPath() to ROOT/MEMORY instead of ROOT/LIFEOS/MEMORY.
 * Resolving via getClaudeDir() + 'LifeOS' keeps the live ~/.claude/LIFEOS →
 * plugin ${ROOT}/LIFEOS mapping that the packer's ~/.claude/ → ${LIFEOS_DIR} rewrite assumes.
 */
export function getLifeosDir(): string {
  return lifeosDirFor(process.env, homedir());
}

/** getLifeosDir against an explicit environment and home, for callers (and tests) that must not read process.env. */
export function lifeosDirFor(env: Record<string, string | undefined>, home: string): string {
  if (env.CLAUDE_PLUGIN_ROOT) {
    return join(claudeDirFor(env, home), 'LIFEOS');
  }

  // CLAUDE_CONFIG_DIR outranks LIFEOS_DIR deliberately. Isolating the config
  // root is the explicit act of separating profiles; LIFEOS_DIR's job is
  // relocating LIFEOS *within* an install. With the old order, a shell that
  // exports LIFEOS_DIR (the default dev setup does) sent every isolated
  // install's writes back into the home profile — the same cross-profile leak
  // as discussion #1900 finding 2, wearing a different env var. Caught by
  // probe, not by report: the first fix here still wrote to ~/.claude.
  const envLifeosDir = env.LIFEOS_DIR;

  // LIFEOS_SKILLS_DIR is the same kind of isolation signal as CLAUDE_CONFIG_DIR
  // (install.sh's only root marker), so it gets the same precedence over
  // LIFEOS_DIR — otherwise a dev shell exporting LIFEOS_DIR would split one
  // install across two profiles (public issue #1968, @bytebyrobert).
  if (envLifeosDir && !env.CLAUDE_CONFIG_DIR && !env.LIFEOS_SKILLS_DIR) {
    return expandPathFrom(envLifeosDir, home);
  }

  // Derive from claudeDirFor(env, home) rather than re-deriving homedir here, so
  // CLAUDE_CONFIG_DIR is honored in exactly one place (public issue #1665).
  return join(claudeDirFor(env, home), 'LIFEOS');
}

/**
 * Get the Claude Code home directory.
 *
 * Plugin install: CLAUDE_PLUGIN_ROOT is the flattened plugin root that plays the
 * live ~/.claude role (skills/ and hooks/ sit directly under it, matching live
 * .claude/skills and .claude/hooks). Live default: ~/.claude — byte-identical to
 * pre-plugin behavior, since CLAUDE_PLUGIN_ROOT is unset on a normal install.
 */
export function getClaudeDir(): string {
  return claudeDirFor(process.env, homedir());
}

/**
 * The install a checked-out snapshot stands for, when this run is one: the RC checks a clean checkout of the pinned
 * commit with the install's ignored machine state linked in, and names the install in LIFEOS_SNAPSHOT_OF. Checks
 * that judge the machine (plugin wiring, links on disk) compare against this root. Null on a normal run.
 */
export function snapshotOf(): string | null {
  const v = process.env.LIFEOS_SNAPSHOT_OF;
  return v ? realpathSync(v) : null;
}

/**
 * The physical LifeOS tree behind the Claude home. A SubRouter slot sets CLAUDE_CONFIG_DIR to a folder of symlinks into
 * the tree (`~/.claude-slots/<id>`), so getClaudeDir() names the slot and `realpath` of it is still the slot. Any check
 * that asks "is this the system tree?" compares against this instead: the tree is the real parent of its LIFEOS folder.
 * Falls back to the Claude home when there is no LIFEOS folder to resolve (a bare test home, a fresh install).
 */
export function systemTreeDir(claudeDir: string = getClaudeDir()): string {
  try { return dirname(realpathSync(join(claudeDir, 'LIFEOS'))); } catch {}
  try { return realpathSync(claudeDir); } catch { return claudeDir; }
}

/** The default Claude home under a given home directory, before any override. */
export function defaultClaudeDir(home: string): string {
  return join(home, '.claude');
}

/** The root SubRouter keeps its slot homes under (SUBROUTER/src/config.ts: SUBROUTER_SLOTS_DIR, else ~/.claude-slots). */
export function slotsRootFor(env: Record<string, string | undefined>, home: string): string {
  return resolve(expandPathFrom(env.SUBROUTER_SLOTS_DIR || join(home, '.claude-slots'), home));
}

/**
 * True when `dir` is the slots root or a slot home under it. A slot home is one session's temporary config home, removed
 * when that session ends, so it is never an install root to hand to anything that outlives the session.
 */
export function isSlotHome(dir: string | undefined, slotsRoot: string): boolean {
  if (!dir || !slotsRoot) return false;
  const d = resolve(dir);
  const root = resolve(slotsRoot);
  return d === root || d.startsWith(root + sep);
}

/**
 * The install a slot home stands for: where its LIFEOS link leads, followed to the end, so a chain of links or a link to
 * nothing never names a place that is not there. Null once the slot is gone.
 */
export function installBehindSlot(slot: string): string | null {
  try { return dirname(realpathSync(join(slot, 'LIFEOS'))); } catch { return null; }
}

/**
 * The config root to write into anything that outlives this process (a launchd plist, a unit file): the session's own
 * root, or, when that is a slot home, the install the slot links to, and the default root once the slot is gone.
 */
export function durableClaudeDirFor(env: Record<string, string | undefined>, home: string): string {
  const dir = claudeDirFor(env, home);
  const slots = slotsRootFor(env, home);
  if (!isSlotHome(dir, slots)) return dir;
  const install = installBehindSlot(dir);
  const fallback = defaultClaudeDir(home);
  if (install === null || isSlotHome(install, slots)) return fallback;
  // The default install keeps its usual spelling, whatever links lie under the home directory.
  let realFallback = fallback;
  try { realFallback = realpathSync(fallback); } catch { /* no default install on disk */ }
  return install === realFallback ? fallback : install;
}

export function durableClaudeDir(): string {
  return durableClaudeDirFor(process.env, homedir());
}

/** getClaudeDir against an explicit environment and home, for callers (and tests) that must not read process.env. */
export function claudeDirFor(env: Record<string, string | undefined>, home: string): string {
  const pluginRoot = env.CLAUDE_PLUGIN_ROOT;

  if (pluginRoot) {
    return expandPathFrom(pluginRoot, home);
  }

  // Isolated/project-scoped installs set CLAUDE_CONFIG_DIR. Install-time tooling
  // honored it; this resolver did not, so every hook that routes through here
  // wrote into ~/.claude regardless — the seam both #1665 and #1584 need, and
  // the reason a scratch profile could touch the default one
  // (public issues #1665 @rogdex24, #1584 @ramazanpolat, #1896 @maer).
  const configDir = env.CLAUDE_CONFIG_DIR;

  if (configDir) {
    return expandPathFrom(configDir, home);
  }

  // install.sh derives the config root as dirname(LIFEOS_SKILLS_DIR) and never
  // exports CLAUDE_CONFIG_DIR, so an install placed via LIFEOS_SKILLS_DIR alone
  // had every runtime path (and Doctor) resolving back to ~/.claude
  // (public issue #1968, @bytebyrobert). Below CLAUDE_CONFIG_DIR by design.
  const skillsDir = env.LIFEOS_SKILLS_DIR;

  if (skillsDir) {
    return dirname(expandPathFrom(skillsDir, home));
  }

  return defaultClaudeDir(home);
}

/**
 * Map a path inside a Claude Code worktree of this install back to its live-tree twin.
 *
 * The desktop app opens sessions in `<claudeDir>/.claude/worktrees/<name>/`, a checkout of
 * this same tree. LIFEOS/MEMORY is a tracked symlink to one absolute target, so an ISA written
 * through a worktree path is physically the live ISA; only its recorded path differs. A
 * `<claudeDir>/.claude/worktrees/<one segment>/<rest>` path returns `<claudeDir>/<rest>` only
 * when both paths exist and resolve to the same physical file. A tracked file such as a project
 * ISA (a subsystem's ISA.md) is the worktree's own copy, a different file from the live one, so
 * it comes back unchanged, as does every other path (a bare worktrees dir, a worktree root with
 * no remainder, a `.` / `..` segment, or a path that does not exist on both sides). It only
 * relabels a path and grants no access. The commit-time leak scan (`classifyTarget`)
 * deliberately does not use this, so a worktree commit keeps being scanned as strictly as
 * before (public issue #2396, @jacobo-ortiz).
 */
export function liveTreePath(p: string): string {
  // A path that spells a `.` or `..` segment is never remapped, however it would normalize.
  if (p.split(/[\\/]/).some((seg) => seg === '.' || seg === '..')) return p;
  const abs = resolve(expandPath(p));
  const prefix = join(getClaudeDir(), '.claude', 'worktrees') + sep;
  if (!abs.startsWith(prefix)) return p;
  const [segment, ...rest] = abs.slice(prefix.length).split(sep);
  if (!segment || segment === '.' || segment === '..' || rest.length === 0 || rest.some((r) => !r)) return p;
  const twin = join(getClaudeDir(), ...rest);
  try {
    // Same physical file only (a path under a tracked symlink such as LIFEOS/MEMORY); a missing side throws.
    if (realpathSync(abs) !== realpathSync(twin)) return p;
  } catch {
    return p;
  }
  return twin;
}

/**
 * Get the settings.json path (lives in Claude home)
 */
export function getSettingsPath(): string {
  return join(getClaudeDir(), 'settings.json');
}

/**
 * Get the authoritative .env path (~/.claude/.env).
 * All credentials live here; LIFEOS/.env is deprecated.
 */
export function getEnvPath(): string {
  return join(getClaudeDir(), '.env');
}

/**
 * Parse `.env` text the way the shell's `source` read it: `KEY=value`, optional `export`, a quoted value keeps its
 * inside, an unquoted one drops a trailing ` # comment` (a `#` that opens the value is kept, as the shell keeps it), and a
 * line may end in CRLF. In a double-quoted value a backslash before `"`, `\`, `$` or a
 * backtick is an escape: the backslash goes and the next character is kept, so an escaped quote does not end the value;
 * any other backslash stays. A single-quoted value has no escapes. Later lines win. Callers never print what this returns.
 */
export function parseEnvText(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    const r = m[2]!.replace(/^\s+/, '');
    const q = r[0];
    if (q === '"') {
      let v = '';
      let i = 1;
      for (; i < r.length && r[i] !== '"'; i++) {
        if (r[i] === '\\' && i + 1 < r.length && '"\\$`'.includes(r[i + 1]!)) i++;
        v += r[i];
      }
      out.set(m[1]!, i < r.length ? v : r.slice(1).trim());
    } else if (q === "'") {
      const end = r.indexOf(q, 1);
      out.set(m[1]!, end === -1 ? r.slice(1).trim() : r.slice(1, end));
    } else {
      // Only a `#` after whitespace starts a comment, so `KEY=#abc` keeps `#abc`; `KEY= # note` is empty.
      out.set(m[1]!, /^\s+#/.test(m[2]!) ? '' : r.replace(/\s+#.*$/, '').trim());
    }
  }
  return out;
}

/**
 * Put the keys from the authoritative `.env` into this process's environment, all of them or only `names`, without
 * replacing any already set. A LifeOS tool calls this (through `LoadSecrets.ts`) so it finds its keys from any
 * folder, and the shell no longer has to export every secret to every process it starts. Idempotent.
 */
export function loadSecrets(names?: readonly string[], path: string = getEnvPath()): void {
  if (!existsSync(path)) return;
  // A process that may not read the file (a worker's sandbox denies it on purpose) is where a process with no secrets
  // file is: it gets no keys, and a tool that needs one says which key is missing. Any other read failure still throws.
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (e) { const code = (e as NodeJS.ErrnoException)?.code; if (code === 'EPERM' || code === 'EACCES') return; throw e; }
  const want = names ? new Set(names) : null;
  for (const [k, v] of parseEnvText(text)) {
    if (want && !want.has(k)) continue;
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

/**
 * Get a path relative to LIFEOS_DIR
 */
export function lifeosPath(...segments: string[]): string {
  const rel = join(...segments);
  if (rel === OBSERVABILITY_REL || rel.startsWith(OBSERVABILITY_REL + sep)) {
    const testDir = testObservabilityDir();
    if (testDir) return join(testDir, rel.slice(OBSERVABILITY_REL.length));
  }
  return join(getLifeosDir(), ...segments);
}

const OBSERVABILITY_REL = join('MEMORY', 'OBSERVABILITY');

/**
 * Under `bun test`, an OBSERVABILITY path that resolves into the live install goes to one temp dir
 * for the whole test run instead (2026-10-09: judge.test.ts wrote rows into the live assay.jsonl and
 * eval-judge read as 100% errors). A test that isolated its root keeps that root. The dir is shared
 * through LIFEOS_TEST_OBSERVABILITY_DIR so hooks a test spawns write beside it. Same rule as OutputLedger.
 */
function testObservabilityDir(): string | null {
  if (process.env.NODE_ENV !== 'test') return null;
  if (realOr(getLifeosDir()) !== realOr(join(userInfo().homedir, '.claude', 'LIFEOS'))) return null;
  return process.env.LIFEOS_TEST_OBSERVABILITY_DIR ??= mkdtempSync(join(tmpdir(), 'lifeos-obs-test-'));
}

function realOr(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/**
 * The Assay skill's USER folder under a LIFEOS root. The skill was named Evals until
 * 2026-09-28 and the install overlay never moves USER data, so a USER tree that
 * predates the rename keeps working from its old folder until the principal moves it.
 */
export function assayUserDir(lifeosDir: string = getLifeosDir()): string {
  const skills = join(lifeosDir, 'USER', 'CUSTOMIZATIONS', 'SKILLS');
  const current = join(skills, 'Assay');
  const legacy = join(skills, 'Evals');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

/**
 * Get the hooks directory (lives in Claude home)
 */
export function getHooksDir(): string {
  return join(getClaudeDir(), 'hooks');
}

/**
 * Get the skills directory (lives in Claude home)
 */
export function getSkillsDir(): string {
  return join(getClaudeDir(), 'skills');
}

/**
 * Get the MEMORY directory
 */
export function getMemoryDir(): string {
  return lifeosPath('MEMORY');
}
