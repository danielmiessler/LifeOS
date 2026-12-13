#!/usr/bin/env bun
/**
 * OverlaySystem.ts — the update-path counterpart to DeployCore: refresh SYSTEM-OWNED files
 * that already exist, which copyMissing by contract cannot do.
 *
 * Ported from public PR #1771, @bnkath2o (posted by "Abe" on Ben's behalf). Fixes #1770.
 * Adaptation on the way in: an operator's system prompt is BACKED UP to a timestamped
 * file before it is overlaid, so hand-edits to the constitution are recoverable rather
 * than silently lost. See overlayFile()'s backupFirst path.
 *
 * DeployCore is additive: `copyMissing` writes only when the destination is absent, so a
 * populated install can receive NEW files but never an UPDATED one. That is the right
 * contract for a fresh install and the wrong one for an update — `Intents/Update.md`
 * step 3 ("Re-overlay system") describes this tool, which did not previously exist.
 *
 * SystemTrees.ts defines the tree destinations. SYSTEM_FILES below lists the
 * individual files placed outside those trees.
 *
 * CLAUDE.md is no longer overlaid (retired 2026-11-08, Release ISA ISC-48): the `lifeos`
 * launcher loads the startup files through LIFEOS/TOOLS/StartupContext.ts. A config-root
 * CLAUDE.md that an earlier release placed from its template is backed up and removed
 * (retireClaudeTemplate); one the user wrote is left exactly as it is.
 *
 * Never touched: USER/ (the principal's tree), LIFEOS/MEMORY/ (per-install state),
 * settings.json (hook registrations — InstallHooks owns that merge), node_modules, .git.
 *
 * The overlay writes shipped paths, preserving operator-authored hooks, skills and tools.
 * RETIREMENTS.json moves named paths into `.retired-<ts>/`. Replaced files and an external
 * upgrade's prior local payload are backed up under `.lifeos-overlay-backups/<ts>/`.
 *
 * After the copies, the overlay finishes the job an update actually needs:
 *   1. retirements   — move payload-retired paths aside
 *   2. substitution  — re-render identity placeholders in the files IT wrote
 *   3. nested deps   — `bun install` the nested package.json manifests (DeployCore)
 *   4. completeness  — every payload file has a counterpart on disk
 *
 * VERSION is written LAST and only on a fully successful, COMPLETE --apply, so a partial
 * update can never present as complete (the failure mode where the marker says the new
 * version while the machinery is still the old one — and where the release check then
 * reports "already current" forever).
 *
 * Dry-run by default (`--apply` to mutate); REFUSES the author's live source tree
 * (`--allow-dev` to override; exit 2), matching DeployCore's failure contract.
 *
 * Usage:
 *   bun OverlaySystem.ts [--config-root <dir>] [--skill-root <dir>] [--skills all|core|<csv>] [--apply] [--allow-dev]
 */

import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, cpSync, type Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { insideRenderProfile, loadRenderManifest, refuseDevInstallWrites, resolveIdentityVars, saveRenderManifest, substituteTree, type IdentityVars } from "./InstallEngine";
import { dashboardNeedsBuild, deployNestedDependencies, restampDashboardAfterRender } from "./DeployCore";
import { availableSkills, commandsForSkills, placedSkills, planSkills, preservesSkillPath } from "./SkillSelection";
import { RETIRED_SYSTEM_TREES, SYSTEM_TREE_MAPPINGS } from "./SystemTrees";
import { atomicWriteBytes, atomicWriteText, privateDirectory, unlinkedPath } from "./lib/atomic-write";

export { REQUIRED_IDENTITY_TOKENS, resolveIdentityVars, SCAFFOLD_NAMES, type IdentityVars } from "./InstallEngine";

/** Directories inside a system tree that are never overlaid, at any depth. */
export const SKIP_DIRS = new Set(["node_modules", ".git", "MEMORY", "USER", ".next"]);

/**
 * System-owned trees: [payload-relative, configRoot-relative].
 * Anything not listed here is left alone — absence from this list is the safety property.
 */
export const SYSTEM_TREES = SYSTEM_TREE_MAPPINGS;

/**
 * Opt-in trees: agents and commands are DeployComponents extras a user may have declined
 * (NON_LAUNCHD_COMPONENTS). The overlay refreshes them only where they are already installed;
 * creating them would install an enhancement the user never chose (public issue #2258, @coygeek).
 * hooks/ stays out of this set: it is core, and a missing one is a real gap.
 */
export const OPT_IN_TREES: ReadonlySet<string> = new Set(["agents", "commands"]);

/** True when `payloadRel` is an opt-in tree whose destination directory does not exist. */
export function optInNotInstalled(payloadRel: string, dst: string): boolean {
  return OPT_IN_TREES.has(payloadRel) && !existsSync(dst);
}

/** Only descendants of directories owned by the overlay may be retired. */
export function isRetirablePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..")) return false;
  if (/(?:^|\/)(?:CLAUDE\.md|CONSTITUTION\.md|settings[^/]*\.json|\.env[^/]*)$/.test(path)) return false;
  // An underscore skill is private: a public install never received the maintainer's, and the user's own are theirs.
  if (/^skills\/_/.test(path)) return false;
  return SYSTEM_TREES.some(([, destination]) => path.startsWith(`${destination}/`)) || RETIRED_SYSTEM_TREES.some((tree) => path.startsWith(`${tree}/`));
}

/**
 * System-owned single files: [payload-relative, configRoot-relative, backupFirst].
 * backupFirst files are ones an operator is likely to have hand-edited (the constitution
 * and the system prompt), so we snapshot the existing copy before overwriting it.
 */
const SYSTEM_FILES: Array<[string, string, boolean]> = [
  ["LIFEOS/CONSTITUTION.md", "LIFEOS/CONSTITUTION.md", true],
  // The system half of the settings layer. SessionStart regenerates settings.json
  // by merging settings.system.json + USER/CONFIG/settings.user.json, so leaving
  // the system layer stale meant an update shipped new hooks and defaults that the
  // very next merge overwrote with the old ones (public issue #1851, @DRAZY;
  // #1860, @hjbrandt). Backed up first — an operator may have hand-edited it.
  ["settings.system.json", "settings.system.json", true],
  // Two more system files an update left stale: the Cortex index policy (a
  // runtime writer may have touched it — backed up) and the statusline script,
  // which DeployComponents only places when absent (public issue #1950, @mj-deving).
  ["LIFEOS/CORTEX_INDEX_POLICY.json", "LIFEOS/CORTEX_INDEX_POLICY.json", true],
  ["LIFEOS/LIFEOS_StatusLine.sh", "LIFEOS/LIFEOS_StatusLine.sh", true],
];

function arg(a: string[], flag: string): string | undefined {
  const i = a.indexOf(flag);
  return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
}

function sameBytes(a: string, b: string): boolean {
  try {
    const x = readFileSync(a);
    const y = readFileSync(b);
    return x.length === y.length && x.equals(y);
  } catch {
    return false;
  }
}

/** Timestamp safe for a filename: 2026-08-06T05-59-00-000Z. */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

const BACKUP_DIR = ".lifeos-overlay-backups";
/** Backups live beside served system trees, never inside a destination such as PULSE/Observability/out. */
export function overlayBackupPath(configRoot: string, destination: string, backupStamp = stamp()): string {
  const rel = relative(resolve(configRoot), resolve(destination));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`backup destination escapes config root: ${destination}`);
  return join(configRoot, BACKUP_DIR, backupStamp, rel + ".bak");
}

function prepareBackup(configRoot: string, destination: string, backupStamp: string): string {
  if (backupStamp === "." || backupStamp === ".." || !/^[\w.-]+$/.test(backupStamp)) throw new Error("invalid overlay backup directory name");
  const target = overlayBackupPath(configRoot, destination, backupStamp);
  privateDirectory(configRoot, join(configRoot, BACKUP_DIR, backupStamp));
  const backup = unlinkedPath(configRoot, target, true);
  if (lstatSync(backup, { throwIfNoEntry: false })) throw new Error(`backup already exists: ${backup}`);
  return backup;
}

function copyBackup(configRoot: string, destination: string, backupStamp: string): string {
  const backup = prepareBackup(configRoot, destination, backupStamp);
  copyFileSync(destination, backup, constants.COPYFILE_EXCL);
  return backup;
}

interface OverlayResult {
  what: string;
  src: string;
  dst: string;
  present: boolean;
  /** existed and differed → rewritten */
  updated: number;
  /** already byte-identical → untouched */
  current: number;
  /** absent → created */
  created: number;
  /** path of the backup written before an operator-owned file was overlaid, if any */
  backupPath?: string;
  /**
   * Backups written before overwriting differing files in a TREE overlay. Only
   * three named single files ever got backupPath; every file under hooks/,
   * skills/, agents/, commands/ and the LIFEOS/* trees was clobbered outright,
   * which cost a reporter an Observability fallback and a hand-merged
   * integration, twice (public issue #1891, @waveman2020-sudo).
   */
  backups: string[];
  /** absolute destination paths this overlay wrote (or, in dry-run, would write) */
  written: string[];
  failures: string[];
}

/**
 * True when target, symlinks dereferenced, stays inside root. resolve() is lexical, so a symlinked
 * component can point a write outside the tree: realpath the nearest EXISTING ancestor of target
 * (target itself when present) and require it inside realpath(root).
 */
export function insideRealRoot(target: string, root: string): boolean {
  let probe = target;
  while (lstatSync(probe, { throwIfNoEntry: false }) === undefined) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const probeReal = realpathSync(probe);
  const rootReal = realpathSync(root);
  return probeReal === rootReal || probeReal.startsWith(rootReal + sep);
}

/**
 * Walk the payload tree and write each file to the matching relative path under dst.
 * Updates and creations are both performed; deletions never are. A destination whose
 * real path leaves configRoot (a symlinked directory or file pointing elsewhere) is
 * refused, never written through.
 */
export function overlayTree(src: string, dst: string, what: string, apply: boolean, configRoot: string, backupStamp = stamp(), selectedSkills?: ReadonlySet<string>, include?: (path: string, dir: boolean) => boolean): OverlayResult {
  const r: OverlayResult = { what, src, dst, present: existsSync(src), updated: 0, current: 0, created: 0, written: [], failures: [], backups: [] };
  if (!r.present) return r;

  const walk = (s: string, d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(s);
    } catch (err) {
      r.failures.push(`readdir ${s}: ${String(err)}`);
      return;
    }
    for (const name of entries) {
      if (s === src && selectedSkills && !selectedSkills.has(name)) continue;
      const sp = join(s, name);
      const dp = join(d, name);
      let st: Stats;
      try {
        st = lstatSync(sp);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue; // never follow or replace symlinks (USER is one)
      if (include && !include(relative(dst, dp).split(sep).join("/"), st.isDirectory())) continue;
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(sp, dp);
        continue;
      }
      if (!st.isFile()) continue;
      try {
        if (!insideRealRoot(dp, configRoot)) {
          r.failures.push(`refused ${dp}: a symlinked component leaves ${configRoot}`);
          continue;
        }
        unlinkedPath(configRoot, dp);
      } catch (err) {
        r.failures.push(`refused ${dp}: boundary realpath failed: ${String(err)}`);
        continue;
      }
      if (existsSync(dp)) {
        if (sameBytes(sp, dp)) {
          r.current++;
          continue;
        }
        if (apply) {
          // Same guarantee overlayFile already gave its three named files: a
          // file that EXISTS and DIFFERS may be carrying local edits, and the
          // overlay cannot tell an upstream change from someone's patch. Snapshot
          // before overwriting. A failed backup ABORTS this file's overwrite —
          // losing the edit is the harm we are preventing, so refusing to
          // proceed is the safe direction (public issue #1891, @waveman2020-sudo).
          try {
            r.backups.push(copyBackup(configRoot, dp, backupStamp));
          } catch (err) {
            r.failures.push(`backup ${dp}: ${String(err)}`);
            continue;
          }
          try {
            atomicWriteBytes(unlinkedPath(configRoot, dp), readFileSync(sp), st.mode & 0o777);
          } catch (err) {
            r.failures.push(`copy ${sp}: ${String(err)}`);
            continue;
          }
        }
        r.updated++;
        r.written.push(dp);
      } else {
        if (apply) {
          try {
            atomicWriteBytes(unlinkedPath(configRoot, dp, true), readFileSync(sp), st.mode & 0o777);
          } catch (err) {
            r.failures.push(`copy ${sp}: ${String(err)}`);
            continue;
          }
        }
        r.created++;
        r.written.push(dp);
      }
    }
  };

  walk(src, dst);
  return r;
}

/** One system file to an unlinked path under configRoot. */
export function overlayFile(src: string, dst: string, what: string, apply: boolean, backupFirst: boolean, configRoot: string, backupStamp: string, content?: string): OverlayResult {
  const r: OverlayResult = { what, src, dst, present: existsSync(src), updated: 0, current: 0, created: 0, written: [], failures: [], backups: [] };
  if (!r.present) return r;
  try {
    if (!insideRealRoot(dst, configRoot)) {
      r.failures.push(`refused ${dst}: a symlinked component leaves ${configRoot}`);
      return r;
    }
    unlinkedPath(configRoot, dst);
  } catch (err) {
    r.failures.push(`refused ${dst}: boundary realpath failed: ${String(err)}`);
    return r;
  }
  const exists = existsSync(dst);
  if (exists && (content === undefined ? sameBytes(src, dst) : readFileSync(dst, "utf8") === content)) {
    r.current = 1;
    return r;
  }
  if (apply) {
    // Preserve an operator's hand-edited file before overwriting it (adaptation from the
    // ported PR): the constitution especially is expected to carry local edits, and the overlay
    // restores it from the payload. A recoverable snapshot beats a silent clobber.
    if (exists && backupFirst) {
      try {
        const bak = copyBackup(configRoot, dst, backupStamp);
        r.backupPath = bak;
        r.backups.push(bak); // uniform with overlayTree so one report field lists every snapshot
      } catch (err) {
        r.failures.push(`backup ${dst}: ${String(err)}`);
        return r;
      }
    }
    try {
      const target = unlinkedPath(configRoot, dst, true);
      if (content === undefined) atomicWriteBytes(target, readFileSync(src), lstatSync(src).mode & 0o777);
      else atomicWriteText(target, content);
    } catch (err) {
      r.failures.push(`copy ${src}: ${String(err)}`);
      return r;
    }
  }
  if (exists) r.updated = 1;
  else r.created = 1;
  r.written.push(dst);
  return r;
}

// ── the retired CLAUDE.md template (Release ISA ISC-48, 2026-11-08) ──

// The overlay runs from the downloaded payload before ../../../LIFEOS exists, so the invariant helper is inlined.
class InvariantViolation extends Error { constructor(m: string) { super(`invariant violated: ${m}`); this.name = "InvariantViolation"; } }
function invariant(cond: unknown, msg: string): asserts cond { if (!cond) throw new InvariantViolation(msg); }

const BOOTSTRAP_BANNER = /^> \*\*This is the INSTALLED copy of the LifeOS skill, not the distribution root\.\*\*\r?\n> Its `install\/` directory holds only bootstrap files\.[^\r\n]*\r?\n> `bash <configRoot>\/skills\/LifeOS\/install\/install\.sh`[^\r\n]*\r?\n> the payload tools[^\r\n]*\r?\n> Run every tool by its full path:[^\r\n]*\r?\n(?:\r?\n)?/m;

/** Keep the full descriptor at the install root and the bootstrap descriptor inside the payload. */
function overlayLifeOSDescriptor(skillRoot: string, installed: string, configRoot: string, apply: boolean, backupStamp: string): OverlayResult {
  const full = join(skillRoot, "SKILL.md");
  const nested = join(skillRoot, "install", "skills", "LifeOS", "SKILL.md");
  const src = existsSync(full) ? full : nested;
  const dst = join(installed, "SKILL.md");
  const content = existsSync(src) ? readFileSync(src, "utf8").replace(BOOTSTRAP_BANNER, "") : undefined;
  return overlayFile(src, dst, "LifeOS descriptor", apply, true, configRoot, backupStamp, content);
}

/** Stage an external distribution before replacing the generic local payload. */
export function refreshLocalPayload(src: string, dst: string, configRoot: string, backupStamp: string): string | undefined {
  invariant(insideRealRoot(dst, configRoot), "the local release payload stays inside the config root");
  mkdirSync(dirname(dst), { recursive: true });
  const stage = mkdtempSync(join(dirname(dst), ".lifeos-payload-"));
  const staged = join(stage, "install");
  let backup: string | undefined;
  try {
    cpSync(src, staged, { recursive: true, filter: (file) => {
      const rel = relative(src, file);
      return !rel.split(sep).some((name) => ["node_modules", ".git", ".next", "MEMORY"].includes(name))
        && !lstatSync(file).isSymbolicLink();
    } });
    invariant(availableSkills(staged).length > 0, "an updated payload contains a skill catalog");
    if (lstatSync(dst, { throwIfNoEntry: false })) {
      backup = prepareBackup(configRoot, dst, backupStamp);
      renameSync(dst, backup);
    }
    try {
      renameSync(staged, dst);
    } catch (err) {
      if (backup) renameSync(backup, dst);
      throw err;
    }
    return backup;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * The title every CLAUDE.md template LifeOS placed opened with: `# LifeOS <version> — the Life Operating System`
 * (7.x on), and `# LifeOS <version> — LifeOS (the Life Operating System)` before it. The version may still be the
 * unrendered `{{LIFEOS_VERSION}}` token.
 */
const CLAUDE_TEMPLATE_TITLE = /^# LifeOS (?:v?\d+(?:\.\d+){2,3}|\{\{LIFEOS_VERSION\}\}) — (?:the Life Operating System|LifeOS \(the Life Operating System\))$/;
const CLAUDE_TEMPLATE_BODIES = new Set([
  [
    "> **LifeOS is the AI harness that moves you from current state to ideal state.**", "",
    "@LIFEOS/DOCUMENTATION/ARCHITECTURE_SUMMARY.md",
    "# Identity @-imports below are activated by the agentic `/LifeOS setup` once the principal scaffolds USER files.",
    "@LIFEOS/USER/TELOS/PRINCIPAL_TELOS.md",
    "@LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md",
    "@LIFEOS/USER/DIGITAL_ASSISTANT/DA_IDENTITY.md",
    "@LIFEOS/USER/PROJECTS.md",
    "@LIFEOS/USER/CONFIG/PREFERENCES.md", "",
    "## Constitutional layer",
  ].join("\n"),
  [
    "@LIFEOS/DOCUMENTATION/ARCHITECTURE_SUMMARY.md",
    "<!-- @LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md -->",
    "<!-- @LIFEOS/USER/DIGITAL_ASSISTANT/DA_IDENTITY.md -->",
  ].join("\n"),
  [
    "# @LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md",
    "# @LIFEOS/USER/DIGITAL_ASSISTANT/DA_IDENTITY.md",
  ].join("\n"),
]);
// The full v8.761.0 public template body, with the five identity imports still dormant.
const CLAUDE_V8_761_BODY_SHA256 = "8ae0647d490e8d2ca9b59fd7abcde0dfa7516b514ec9b642ec82e5e45384e7d4";
const CLAUDE_V8_761_ACTIVE_IMPORT = /^(@LIFEOS\/USER\/(?:TELOS\/PRINCIPAL_TELOS|PRINCIPAL\/PRINCIPAL_IDENTITY|DIGITAL_ASSISTANT\/DA_IDENTITY|PROJECTS|CONFIG\/OPERATIONAL_PREFERENCES)\.md)$/gm;

/**
 * A complete known legacy template, with version, outer whitespace, and the old setup's import activation normalized.
 */
export function isLifeosClaudeTemplate(text: string): boolean {
  const [title, ...body] = text.trim().replace(/\r\n/g, "\n").split("\n");
  if (!CLAUDE_TEMPLATE_TITLE.test(title ?? "")) return false;
  const content = body.join("\n").trim();
  if (CLAUDE_TEMPLATE_BODIES.has(content)) return true;
  const dormant = content.replace(CLAUDE_V8_761_ACTIVE_IMPORT, "# $1");
  return createHash("sha256").update(dormant).digest("hex") === CLAUDE_V8_761_BODY_SHA256;
}

export interface ClaudeMdRetirement {
  /** absent: no CLAUDE.md · kept: not a LifeOS template (or not a plain file), left untouched · would-retire: dry run · retired: backed up and removed · failed: see failures */
  status: "absent" | "kept" | "would-retire" | "retired" | "failed";
  path: string;
  reason: string;
  backupPath?: string;
  failures: string[];
}

/**
 * Back up and remove a config-root CLAUDE.md that an earlier release placed from its template. The install no longer
 * ships one, and a leftover would keep @-importing the identity files the `lifeos` launcher now appends itself.
 * A CLAUDE.md the user wrote, a symlink, or anything that is not a plain file inside the config root is left alone.
 * The backup is written and byte-verified before the file is removed; a failed or mismatched backup keeps the file.
 */
export function retireClaudeTemplate(configRoot: string, apply: boolean, backupStamp: string): ClaudeMdRetirement {
  const path = join(configRoot, "CLAUDE.md");
  const r: ClaudeMdRetirement = { status: "kept", path, reason: "", failures: [] };
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return { ...r, status: "absent", reason: "no CLAUDE.md in the config root" };
  if (st.isSymbolicLink() || !st.isFile()) return { ...r, reason: "not a plain file (a symlink or directory the user set up); left untouched" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return { ...r, status: "failed", reason: "unreadable", failures: [`read ${path}: ${String(err)}`] };
  }
  if (!isLifeosClaudeTemplate(text)) return { ...r, reason: "not a LifeOS template with a verified pristine body; left untouched" };
  if (!apply) return { ...r, status: "would-retire", reason: "a LifeOS-written template; --apply backs it up and removes it" };
  let bak: string;
  try {
    bak = copyBackup(configRoot, path, backupStamp);
  } catch (err) {
    return { ...r, status: "failed", reason: "backup failed; CLAUDE.md kept", failures: [`backup ${path}: ${String(err)}`] };
  }
  if (!sameBytes(path, bak)) return { ...r, status: "failed", reason: "backup does not match; CLAUDE.md kept", failures: [`backup ${bak} differs from ${path}`] };
  // Removal is the one irreversible step: it may only run on a template file whose verified copy sits inside the config root.
  invariant(isLifeosClaudeTemplate(readFileSync(bak, "utf8")) && insideRealRoot(bak, configRoot), `CLAUDE.md backup ${bak} is not a verified template copy inside ${configRoot}`);
  try {
    unlinkSync(path);
  } catch (err) {
    return { ...r, status: "failed", reason: "remove failed after backup", backupPath: bak, failures: [`remove ${path}: ${String(err)}`] };
  }
  return { ...r, status: "retired", reason: "a LifeOS-written template; backed up and removed", backupPath: bak };
}

// ── identity substitution over the overlaid files (public issue #1851, @DRAZY) ──

/**
 * Re-render identity placeholders in the files THIS overlay just wrote.
 *
 * The payload ships generic — every file carrying an identity token arrives
 * un-rendered, so an update quietly un-personalized whatever it refreshed and
 * the install started addressing its owner by a raw token again. Scoped to the
 * overlay's own write list: nothing else on disk is touched, and the payload
 * copy under skills/LifeOS/install/ stays generic for the next install.
 */
export function overlayIdentity(configRoot: string, payloadInstall: string): IdentityVars {
  const identity = resolveIdentityVars(configRoot, payloadInstall);
  if (process.env.LIFEOS_CONFIG_PATH || lstatSync(identity.configPath, { throwIfNoEntry: false })) return identity;
  // The upgrade chain scaffolds USER and runs RenderIdentity after the overlay.
  const scaffold = join(payloadInstall, "USER", "CONFIG", "LIFEOS_CONFIG.toml");
  return existsSync(scaffold) ? resolveIdentityVars(configRoot, payloadInstall, scaffold) : identity;
}

function substituteWritten(written: string[], ident: IdentityVars, apply: boolean, configRoot?: string): {
  files: number; excluded: number; applied: number; modified: number; skipped: boolean; instruction?: string;
} {
  // substituteTree()'s directory skips do NOT apply when it is handed a single
  // FILE path, and the overlay legitimately writes into the nested redistribution
  // payload (skills/LifeOS/install/) — so rendering the write list wholesale would
  // bake THIS user's identity into the copy the NEXT install ships from, which is
  // the exact regression #1828 fixed. Excluded here instead.
  const generic = (p: string): boolean =>
    p.includes(`${sep}skills${sep}LifeOS${sep}install${sep}`)
    || p.includes(`${sep}skills${sep}LifeOS${sep}Tools${sep}`)
    || p.includes(`${sep}skills${sep}LifeOS${sep}Intents${sep}`);
  const targets = written.filter((p) => !generic(p));
  const excluded = written.length - targets.length;
  written = targets;

  if (ident.missing.length > 0) {
    return {
      files: written.length, excluded, applied: 0, modified: 0, skipped: true,
      instruction:
        `IDENTITY SUBSTITUTION SKIPPED — could not resolve ${ident.missing.join(", ")} from ${ident.configPath}. `
        + `The ${written.length} overlaid file(s) still carry raw identity placeholders. `
        + `Fix the config, then re-run this overlay or bun Tools/RenderIdentity.ts --apply before using this install.`,
    };
  }
  // Scaffold names are not rendered (a baked sentinel leaves the Interview nothing to fill);
  // everything else is, and the note says the names wait for the Interview's RenderIdentity run.
  const instruction = ident.pending.length
    ? `IDENTITY PENDING — ${ident.pending.join(", ")} still carry the shipped scaffold names in ${ident.configPath}; `
      + `they stay as tokens until the Interview captures real names and runs Tools/RenderIdentity.ts --apply --strict.`
    : undefined;
  if (!apply) return { files: written.length, excluded, applied: 0, modified: 0, skipped: false, ...(instruction ? { instruction } : {}) };
  let applied = 0;
  let modified = 0;
  // Record every value written for the config root's pre-commit leak scan (public issue #2424, @udeepji).
  const manifest = configRoot ? loadRenderManifest(configRoot) : undefined;
  for (const f of written) {
    const r = substituteTree(f, ident.vars, { manifest, configRoot });
    applied += r.applied;
    modified += r.modified;
  }
  if (configRoot && manifest && modified > 0) saveRenderManifest(configRoot, manifest);
  return { files: written.length, excluded, applied, modified, skipped: false, ...(instruction ? { instruction } : {}) };
}

// ── retirement pass (public issue #1862, @hjbrandt) ──

/** Only a manifest entry can authorize a change outside the install tree. Keep this
 * code self-contained: OverlaySystem also runs before LIFEOS/TOOLS is installed. */
export interface RetirementStep {
  locations: string[];
  actions: string[];
  verify(): void;
  apply(): void;
}

/** Remove individual commands, preserving other matchers, siblings and merge annotations. */
export function pruneWiring(hooks: Record<string, any>, matches: (command: string) => boolean): string[] {
  const removed: string[] = [];
  function keep(entry: any, at: string): boolean {
    const command = typeof entry === "string" ? entry : entry?.command;
    if (typeof command === "string" && matches(command)) {
      removed.push(at);
      return false;
    }
    if (Array.isArray(entry?.hooks)) {
      const count = entry.hooks.length;
      entry.hooks = entry.hooks.filter((child: unknown, i: number) => keep(child, at + ".hooks." + i));
      return !count || entry.hooks.length > 0;
    }
    return true;
  }
  for (const [event, group] of Object.entries(hooks)) {
    const append = group?.__merge === "append";
    const entries = append ? group.values : group;
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter((entry, i) => keep(entry, event + (append ? ".values." : ".") + i));
    if (append) group.values = kept;
    else hooks[event] = kept;
  }
  return removed;
}

export function retirementTrash(home: string): string {
  return join(home, ".Trash", "LifeOS-" + new Date().toISOString().replace(/:/g, "-") + "-" + randomUUID());
}

/** Bind both ends and the precise bytes to the preview. Refuse a link even
 * when it would currently resolve inside the home. */
export function parkFile(home: string, path: string, trash: string, expected?: string): RetirementStep {
  const dst = join(trash, relative(home, path));
  const source = unlinkedPath(home, path);
  const hash = () => createHash("sha256").update(readFileSync(source)).digest("hex");
  const digest = expected ?? hash();
  const verify = () => {
    invariant(unlinkedPath(home, path) === source && lstatSync(source).isFile() && hash() === digest,
      "retirement source changed since preview: " + path);
    invariant(dirname(trash) === join(home, ".Trash") && !lstatSync(unlinkedPath(home, dst), { throwIfNoEntry: false }),
      "retirement destination must be unused inside Trash: " + dst);
  };
  verify();
  return { locations: [path], actions: [path + " → " + dst], verify, apply() {
    verify();
    const target = unlinkedPath(home, dst, true);
    invariant(insideRealRoot(target, trash) && insideRealRoot(source, home), "retirement stays in the selected home");
    renameSync(source, target);
  } };
}

interface AgentFile {
  agent: string; tool: string; path: string; retired?: string;
  marker?: string; sha256?: string; command?: string;
}

export function planAgentFiles(entries: AgentFile[], home: string, env: NodeJS.ProcessEnv, trash: string, tool?: string) {
  const homes = new Map([
    ["codex", [join(home, ".codex"), env.CODEX_HOME]],
    ["opencode", [join(home, ".config/opencode"), env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, "opencode"), env.OPENCODE_CONFIG_DIR]],
    ["pi", [join(home, ".pi/agent"), env.PI_CODING_AGENT_DIR]], // the Pi front door's home, retired 2026-10-24: searched only to remove what it left
    ["gemini", [join(home, ".gemini")]], ["cursor", [join(home, ".cursor")]],
  ]);
  const steps: RetirementStep[] = [];
  const refused: string[] = [];
  const files = new Map<string, AgentFile[]>();
  for (const e of entries) {
    if (tool ? e.tool?.toLowerCase() !== tool.toLowerCase() : !e.retired) continue;
    const dirs = homes.get(e.agent);
    const hookFile = /^(?:hooks|settings|opencode)\.json$/.test(e.path);
    const generated = /^(?:(?:plugins?|extensions|hooks)\/[\w.-]+\.[cm]?[jt]s|APPEND_SYSTEM\.md)$/.test(e.path);
    const proof = [e.command, e.sha256, e.marker].filter(v => v !== undefined);
    if (!dirs || !e.tool || !(hookFile || generated) || proof.length !== 1 ||
        !(hookFile && e.command?.trim() || /^[a-f0-9]{64}$/.test(e.sha256 ?? "") || generated && e.marker?.includes("LIFEOS-MANAGED"))) {
      refused.push("invalid agent retirement " + e.agent + "/" + e.path);
      continue;
    }
    for (const dir of new Set(dirs)) {
      if (!dir || !isAbsolute(dir) || resolve(dir) === resolve(home)) continue;
      const path = join(dir, e.path);
      try {
        const source = unlinkedPath(home, path);
        const st = lstatSync(source, { throwIfNoEntry: false });
        if (!st) continue;
        if (!st.isFile() || !insideRealRoot(source, dir)) throw new Error("expected a regular file in the agent home");
        files.set(path, [...files.get(path) ?? [], e]);
      } catch (err) { refused.push(path + " — " + String(err)); }
    }
  }
  for (const [path, rows] of files) {
    const bytes = readFileSync(unlinkedPath(home, path));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const raw = bytes.toString("utf8");
    if (rows.every(e => e.command)) {
      const data = JSON.parse(raw);
      const wrapped = "hooks" in data;
      const removed = pruneWiring(wrapped ? data.hooks : path.endsWith("hooks.json") ? data : {}, cmd => rows.some(e => e.command === cmd));
      if (!removed.length) continue;
      const locations = removed.map(key => path + (wrapped ? "#hooks." : ".") + key);
      const verify = () => invariant(readFileSync(unlinkedPath(home, path), "utf8") === raw, "agent hooks changed: " + path);
      steps.push({ locations, actions: locations.map(loc => "remove " + loc), verify, apply() {
        verify();
        invariant(removed.length > 0, "only listed agent hook commands can be removed");
        atomicWriteText(unlinkedPath(home, path), JSON.stringify(data, null, 2) + "\n");
      } });
    } else if (rows.length === 1 && (rows[0]!.sha256
        ? digest === rows[0]!.sha256
        : raw.split(/\r?\n/, 1)[0] === rows[0]!.marker)) {
      steps.push(parkFile(home, path, trash, digest));
    } else refused.push(path + " — ownership not verified, leave to principal");
  }
  return { steps, refused };
}

interface Retirement { path: string; retired?: string; note?: string }

interface RetirementReport {
  present: boolean;
  moved: string[];
  skipped: string[];
  refused: string[];
  failures: string[];
  agentChanges?: string[];
  bootstrapBackups?: string[];
  /** where the moved paths went, set once the first move lands */
  retiredDir?: string;
}

/** The snapshots explicitly handed off by bootstrap, newest first. */
function readBootstrapBackups(record: string, configRoot: string, missing: string[] = []): string[] {
  const stat = lstatSync(record, { throwIfNoEntry: false });
  if (!stat) return [];
  invariant(stat.isFile() && insideRealRoot(record, configRoot), "the bootstrap backup record is a file inside the config root");
  const names = readFileSync(record, "utf8").trimEnd().split("\n").filter(Boolean);
  return names.flatMap((name) => {
    invariant(/^LifeOS\.backup-\d{8}-\d{6}(?:-\d+)?$/.test(name), "the bootstrap backup name is valid");
    const backup = join(configRoot, ".lifeos-skill-backups", name);
    const st = lstatSync(backup, { throwIfNoEntry: false });
    // A backup the user removed is reported and skipped; it never blocks the other retirements or the upgrade.
    if (!st) { missing.push(backup); return []; }
    invariant(st.isDirectory() && insideRealRoot(backup, configRoot), `the bootstrap backup is a directory inside the config root: ${backup}`);
    return [backup];
  });
}

/** Refresh workflow scripts whose installed bytes still match the previous release. */
function overlayWorkflows(payloadInstall: string, configRoot: string, apply: boolean, backupStamp: string): OverlayResult | undefined {
  const src = join(payloadInstall, "workflows");
  const dst = join(configRoot, "workflows");
  if (!lstatSync(src, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(dst, { throwIfNoEntry: false })?.isDirectory()) return;
  const local = join(configRoot, "skills", "LifeOS", "install");
  const prior = [local, ...readBootstrapBackups(join(local, ".lifeos-bootstrap-backups"), configRoot).map((backup) => join(backup, "install"))]
    .filter((path) => existsSync(path) && realpathSync(path) !== realpathSync(payloadInstall));
  return overlayTree(src, dst, "workflows", apply, configRoot, backupStamp, undefined, (rel, directory) => {
    if (directory) return true;
    try {
      const live = unlinkedPath(configRoot, join(dst, rel));
      if (!lstatSync(live, { throwIfNoEntry: false })?.isFile()) return false;
      return prior.some((path) => {
        const previous = unlinkedPath(configRoot, join(path, "workflows", rel));
        return lstatSync(previous, { throwIfNoEntry: false })?.isFile() && sameBytes(previous, live);
      });
    } catch { return false; }
  });
}

/**
 * Move install-tree paths the payload has RETIRED aside into `.retired-<ts>/`.
 *
 * The overlay never deletes, which is the right default and also means a file
 * LifeOS removed upstream lives on the user's disk forever — stale hooks kept
 * firing and retired tools kept resolving. A payload-shipped RETIREMENTS.json
 * makes removal explicit and auditable: entries are MOVED, never deleted, so a
 * wrong entry costs nothing. Paths already replaced by bootstrap are copied
 * from its snapshot so the archive is complete and the snapshot stays intact.
 * Keep the entry points of installed skills and all files of installed skills
 * dropped from the payload. Accepts a bare array or
 * `{ retirements: [...] }`.
 */
export function applyRetirements(payloadInstall: string, configRoot: string, apply: boolean, host?: { home: string; env: NodeJS.ProcessEnv }): RetirementReport {
  const out: RetirementReport = { present: false, moved: [], skipped: [], refused: [], failures: [] };
  const backupRecord = join(configRoot, "skills", "LifeOS", "install", ".lifeos-bootstrap-backups");
  const hasRecord = Boolean(lstatSync(backupRecord, { throwIfNoEntry: false }));
  const dropRecord = () => {
    invariant(insideRealRoot(backupRecord, configRoot), "the completed bootstrap backup record stays inside the config root");
    unlinkSync(backupRecord);
  };
  let bootstrapBackups: string[];
  try {
    const missing: string[] = [];
    bootstrapBackups = readBootstrapBackups(backupRecord, configRoot, missing);
    if (bootstrapBackups.length) out.bootstrapBackups = bootstrapBackups;
    for (const m of missing) out.skipped.push(`${m} — bootstrap backup no longer exists; its files could not be archived`);
  } catch (err) {
    out.failures.push(`read bootstrap backups: ${String(err)}`);
    return out;
  }
  const manifest = join(payloadInstall, "RETIREMENTS.json");
  let entries: Retirement[] = [];
  out.present = existsSync(manifest);
  if (!out.present && !bootstrapBackups.length) {
    // Every recorded backup is gone: nothing is left to archive, so the record is spent and must not outlive this run.
    if (apply && hasRecord) {
      try { dropRecord(); } catch (err) { out.failures.push(`clear bootstrap backup record: ${String(err)}`); }
    }
    return out;
  }
  if (out.present) {
    try {
      const parsed = JSON.parse(readFileSync(manifest, "utf8"));
      if (host && parsed?.agentFiles) {
        const plan = planAgentFiles(parsed.agentFiles, host.home, host.env, retirementTrash(host.home));
        out.refused.push(...plan.refused);
        out.agentChanges = plan.steps.flatMap(step => step.actions);
        if (apply) for (const step of plan.steps) step.apply();
      }
      entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.retirements) ? parsed.retirements : [];
    } catch (err) {
      if (err instanceof InvariantViolation) throw err;
      out.failures.push(`read or apply ${manifest}: ${String(err)}`);
      return out;
    }
  }
  // Include each shipped file and its ancestors so a directory retirement cannot
  // remove a newly shipped child. Compare names independently of the host volume.
  const shipped = new Set<string>();
  const collectShipped = (dir: string, prefix = ""): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.isDirectory()) collectShipped(full, prefix ? `${prefix}/${name}` : name);
      else if (stat.isFile()) {
        const parts = (prefix ? `${prefix}/${name}` : name).toLowerCase().split("/");
        for (let i = 1; i <= parts.length; i++) shipped.add(parts.slice(0, i).join("/"));
      }
    }
  };
  if (entries.length) collectShipped(payloadInstall);
  const placed = placedSkills(configRoot);
  const installed = new Set(placed.map((name) => name.toLowerCase()));
  const descriptors = new Set(placed.filter((name) => existsSync(join(configRoot, "skills", name, "SKILL.md")))
    .map((name) => name.toLowerCase()));
  const available = new Set(availableSkills(payloadInstall).map((name) => name.toLowerCase()));
  const retiredDir = join(configRoot, `.retired-${stamp()}`);
  const rootReal = resolve(configRoot);
  // Parents before children: the manifest lists a retired directory and files under it, and moving a child first
  // creates the parent inside retiredDir, so the parent's rename then fails ENOTEMPTY and the overlay goes red
  // (v7.40.4 -> 8.5.0 upgrade boot, skills/Evals, 2026-10-12). With the parent moved first, each child is already absent.
  const depth = (e: Retirement): number => (typeof e?.path === "string" ? e.path.replace(/\/$/, "").split("/").length : 0);
  entries = entries.map((e, i) => ({ e, i })).sort((a, b) => depth(a.e) - depth(b.e) || a.i - b.i).map(({ e }) => e);
  for (const e of entries) {
    const rel = typeof e?.path === "string" ? e.path : "";
    const normalizedRel = rel.replace(/\/$/, "");
    // Containment: relative, no traversal, and resolving inside configRoot. A
    // manifest is payload data, so it is treated as untrusted input.
    if (!isRetirablePath(normalizedRel)) {
      out.refused.push(`${rel || "(empty)"} — not a safe relative path`);
      continue;
    }
    if (shipped.has(normalizedRel.toLowerCase())) {
      out.skipped.push(`${rel} — payload ships this path`);
      continue;
    }
    if (preservesSkillPath(normalizedRel, installed, available, descriptors)) {
      out.skipped.push(`${rel} — keeping an installed skill`);
      continue;
    }
    const target = resolve(join(configRoot, rel));
    if (target !== rootReal && !target.startsWith(rootReal + sep)) {
      out.refused.push(`${rel} — resolves outside ${configRoot}`);
      continue;
    }
    // Resolve symlinks before checking that the target stays inside the configuration root.
    try {
      if (!insideRealRoot(target, rootReal)) {
        out.refused.push(`${rel} — symlinked component escapes ${configRoot}`);
        continue;
      }
    } catch (err) {
      out.refused.push(`${rel} — boundary realpath failed: ${String(err)}`);
      continue;
    }
    try {
      const dst = join(retiredDir, normalizedRel);
      let source = target;
      if (!lstatSync(target, { throwIfNoEntry: false })) {
        const skillPath = /^skills\/LifeOS\/(?!install(?:\/|$))(.+)$/i.exec(normalizedRel)?.[1];
        // A retired parent may already have brought this child into the archive.
        const backup = skillPath && !lstatSync(dst, { throwIfNoEntry: false })
          ? bootstrapBackups.find((dir) => lstatSync(join(dir, skillPath), { throwIfNoEntry: false }))
          : undefined;
        if (!backup || !skillPath) {
          out.skipped.push(`${rel} — already absent`);
          continue;
        }
        source = join(backup, skillPath);
        invariant(insideRealRoot(source, backup), `the archived path stays inside the bootstrap backup: ${source}`);
      }
      if (!apply) { out.moved.push(`${rel} → ${dst}`); continue; }
      invariant(!lstatSync(dst, { throwIfNoEntry: false }) && insideRealRoot(dst, configRoot),
        `the retirement destination is unused and inside the config root: ${dst}`);
      mkdirSync(dirname(dst), { recursive: true });
      if (source === target) renameSync(source, dst);
      else cpSync(source, dst, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
      out.moved.push(`${rel} → ${dst}`);
      out.retiredDir = retiredDir;
    } catch (err) {
      out.failures.push(`retire ${rel}: ${String(err)}`);
    }
  }
  if (apply && hasRecord && !out.failures.length && !out.refused.length) {
    try {
      invariant(insideRealRoot(backupRecord, configRoot), "the completed bootstrap backup record stays inside the config root");
      unlinkSync(backupRecord);
    } catch (err) {
      out.failures.push(`clear bootstrap backup record: ${String(err)}`);
    }
  }
  return out;
}

export interface StaleService {
  label: string;
  plist: string;
  paths: string[];
}

/**
 * Find launchd definitions that still point at a retired or missing executable.
 * This is deliberately read-only: stopping and moving a service need explicit
 * operator consent because a plist can be locally owned even when its label is
 * LifeOS-shaped.
 */
export function staleServices(launchAgentsDir: string, movedAside: string[]): StaleService[] {
  let plists: string[];
  try { plists = readdirSync(launchAgentsDir).filter((name) => /^com\.lifeos\..+\.plist$/.test(name)); }
  catch { return []; }
  const moved = new Set(movedAside.map((path) => resolve(path)));
  const home = homedir();
  const pathArg = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    if (value.startsWith("$HOME/")) return join(home, value.slice("$HOME/".length));
    if (value.startsWith("${HOME}/")) return join(home, value.slice("${HOME}/".length));
    if (value.startsWith("~/")) return join(home, value.slice(2));
    return value.startsWith("/") ? value : null;
  };
  const found: StaleService[] = [];
  for (const name of plists) {
    const plist = join(launchAgentsDir, name);
    let parsed: { Label?: unknown; ProgramArguments?: unknown };
    try {
      parsed = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
    } catch { continue; }
    const paths = ((Array.isArray(parsed.ProgramArguments) ? parsed.ProgramArguments : []) as unknown[])
      .map(pathArg)
      .filter((path): path is string => path !== null)
      .filter((path) => moved.has(resolve(path)) || !existsSync(path));
    if (paths.length > 0) {
      found.push({
        label: typeof parsed.Label === "string" ? parsed.Label : name.replace(/\.plist$/, ""),
        plist,
        paths,
      });
    }
  }
  return found;
}

/**
 * The Linux counterpart of staleServices (public issue #2615, @drpaulobernardy): systemd user units
 * (`com.lifeos.*.service`) whose `ExecStart=` names a moved-aside or missing file. Same read-only contract and the same
 * StaleService shape; `plist` holds the unit path. `%h`, `$HOME`, `${HOME}` and `~` expand to `home`.
 */
/** systemd quotes whole command words and uses C-style escapes within them. */
function systemdWords(command: string): string[] {
  const words: string[] = [];
  const token = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^\s"'\\])+)/y;
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", s: " ", t: "\t", v: "\v", "\\": "\\", '"': '"', "'": "'" };
  let offset = 0;
  while (offset < command.length) {
    if (/\s/.test(command[offset]!)) { offset++; continue; }
    token.lastIndex = offset;
    const match = token.exec(command);
    if (!match || (token.lastIndex < command.length && !/\s/.test(command[token.lastIndex]!))) return [];
    offset = token.lastIndex;
    const word = (match[1] ?? match[2] ?? match[3]!).replace(/\\(x[\da-f]{2}|u[\da-f]{4}|U[\da-f]{8}|[0-7]{3}|.)/gi, (escape, code: string) => {
      if (Object.hasOwn(escapes, code)) return escapes[code]!;
      const point = /^[xu]/i.test(code) ? Number.parseInt(code.slice(1), 16) : Number.parseInt(code, 8);
      return Number.isInteger(point) && point <= 0x10ffff && code.length >= 3 ? String.fromCodePoint(point) : escape;
    });
    words.push(word);
  }
  return words;
}

export function staleSystemdServices(unitsDir: string, movedAside: string[], home: string = homedir()): StaleService[] {
  let units: string[];
  try { units = readdirSync(unitsDir).filter((name) => /^com\.lifeos\..+\.service$/.test(name)); }
  catch { return []; }
  const moved = new Set(movedAside.map((path) => resolve(path)));
  const expand = (token: string): string | null => {
    let t = token;
    if (t.startsWith("%h/")) t = join(home, t.slice(3));
    else if (t.startsWith("$HOME/")) t = join(home, t.slice(6));
    else if (t.startsWith("${HOME}/")) t = join(home, t.slice(8));
    else if (t.startsWith("~/")) t = join(home, t.slice(2));
    return t.startsWith("/") ? t : null;
  };
  const found: StaleService[] = [];
  for (const name of units) {
    const unit = join(unitsDir, name);
    let text: string;
    try { text = readFileSync(unit, "utf8"); } catch { continue; }
    const paths: string[] = [];
    const logical = text.replace(/\\\r?\n(?:[ \t]*[#;][^\n]*\n)*/g, " ");
    for (const line of logical.split("\n")) {
      const m = /^\s*ExecStart\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      // Drop systemd's exec-prefix characters (-, @, +, !, :) from the command word, then read each argument as a path.
      const words = systemdWords(m[1]!.trim().replace(/^[-@+!:]+/, ""));
      for (const word of words) {
        const path = expand(word);
        if (path !== null && (moved.has(resolve(path)) || !existsSync(path)) && !paths.includes(path)) paths.push(path);
      }
    }
    if (paths.length > 0) found.push({ label: name.replace(/\.service$/, ""), plist: unit, paths });
  }
  return found;
}

// ── completeness walk (VERSION gate) ──

/**
 * Every payload file under a system tree/file must have a counterpart in the
 * config root. VERSION is the install's claim about what version it IS, so it is
 * written only after that holds — a partial overlay that stamped the new version
 * left the user with a marker that lied and an update that could never self-heal
 * (it would report "already current" forever).
 */
export function completenessGaps(payloadInstall: string, configRoot: string, rebuiltOut: ReadonlySet<string> = new Set(), selectedSkills?: ReadonlySet<string>): string[] {
  const gaps: string[] = [];
  const commands = commandsForSkills(payloadInstall, new Set(placedSkills(configRoot)));
  const walk = (s: string, d: string, rel: string): void => {
    // A build output the deploy just rebuilt names its files afresh; it is checked by its build, not by the payload (Pulse ISC-65.1).
    if (rebuiltOut.has(resolve(d))) return;
    let entries: string[];
    try { entries = readdirSync(s); } catch { return; }
    for (const name of entries) {
      if (rel === "skills" && selectedSkills && !selectedSkills.has(name)) continue;
      const sp = join(s, name);
      let st: Stats;
      try { st = lstatSync(sp); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(sp, join(d, name), join(rel, name));
        continue;
      }
      if (!st.isFile()) continue;
      const file = join(rel, name);
      if (file.startsWith("commands" + sep) && !commands.has(relative("commands", file).split(sep).join("/"))) continue;
      if (!existsSync(join(d, name))) gaps.push(file);
    }
  };
  for (const [ps, ds] of SYSTEM_TREES) {
    const src = join(payloadInstall, ps);
    if (optInNotInstalled(ps, join(configRoot, ds))) continue; // declined enhancement, not a gap (#2258)
    if (existsSync(src)) walk(src, join(configRoot, ds), ds);
  }
  for (const [ps, ds] of SYSTEM_FILES) {
    if (existsSync(join(payloadInstall, ps)) && !existsSync(join(configRoot, ds))) gaps.push(ds);
  }
  return gaps;
}

async function main(): Promise<void> {
  const a = process.argv.slice(2);
  const apply = a.includes("--apply");
  const allowDev = a.includes("--allow-dev");
  const configRoot = resolve(arg(a, "--config-root") || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  const skillRoot = arg(a, "--skill-root") || join(configRoot, "skills", "LifeOS");
  const launchAgentsDir = resolve(arg(a, "--launch-agents-dir") || process.env.LIFEOS_LAUNCH_AGENTS_DIR || join(homedir(), "Library", "LaunchAgents"));
  const systemdUnitsDir = resolve(arg(a, "--systemd-units-dir") || process.env.LIFEOS_SYSTEMD_UNITS_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user"));
  const payloadInstall = join(skillRoot, "install");
  const backupStamp = `${stamp()}-${randomUUID()}`;
  const selection = arg(a, "--skills");

  refuseDevInstallWrites(configRoot, [join(configRoot, "skills"), join(configRoot, "LIFEOS"), join(configRoot, "hooks")], allowDev);
  if (a.includes("--skills") && selection === undefined) {
    console.log(JSON.stringify({ ok: false, blockers: ["--skills needs a value"] }, null, 2));
    process.exit(1);
  }
  if (!existsSync(payloadInstall)) {
    console.log(JSON.stringify({ ok: false, blockers: [`payload absent: ${payloadInstall}`] }, null, 2));
    process.exit(1);
  }

  // Older installs may have a bootstrap-only skill. Refuse an absent or partial
  // payload before overlaying any trees or advancing VERSION.
  const missingTrees = SYSTEM_TREES.map(([ps]) => ps).filter((ps) => !existsSync(join(payloadInstall, ps)));
  if (missingTrees.length === SYSTEM_TREES.length) {
    console.log(JSON.stringify({
      ok: false,
      blockers: [
        `payload at ${payloadInstall} is bootstrap-only (no system trees: ${missingTrees.join(", ")}) — run \`bash ${join(skillRoot, "install", "install.sh")}\` to fetch the full release payload, then re-run this overlay`,
      ],
    }, null, 2));
    process.exit(1);
  }
  if (missingTrees.length > 0) {
    console.log(JSON.stringify({
      ok: false,
      blockers: [`payload at ${payloadInstall} is incomplete — missing system tree(s): ${missingTrees.join(", ")}. Re-fetch the release payload before overlaying.`],
    }, null, 2));
    process.exit(1);
  }

  const before = placedSkills(configRoot);
  const skillPlan = planSkills(payloadInstall, selection ?? "core", { withCore: true, existing: before });
  const selectedSkills = new Set(skillPlan.selected);
  const added = skillPlan.selected.filter((name) => !before.includes(name));
  const skillsDst = join(configRoot, "skills");
  const skillsStat = lstatSync(skillsDst, { throwIfNoEntry: false });
  if (skillsStat && !skillsStat.isDirectory()) {
    skillPlan.blockers.push(`skill destination is not a real directory: ${skillsDst}`);
  } else if (skillsStat) {
    const names = readdirSync(skillsDst);
    for (const name of selectedSkills) {
      const collision = names.find((entry) => entry !== name && entry.toLowerCase() === name.toLowerCase());
      if (collision) skillPlan.blockers.push(`payload skill ${name} collides with existing entry ${collision}`);
      if (names.includes(name) && !lstatSync(join(skillsDst, name)).isDirectory()) {
        skillPlan.blockers.push(`skill destination is not a real directory: ${join(skillsDst, name)}`);
      }
    }
  }
  const skillReport = { core: skillPlan.core, closure: skillPlan.closure, available: skillPlan.available, added };
  if (skillPlan.blockers.length) {
    console.log(JSON.stringify({ ok: false, skills: { ...skillReport, placed: before, added: [] }, blockers: skillPlan.blockers }, null, 2));
    process.exit(1);
  }

  const results: OverlayResult[] = [];
  const skippedTrees: string[] = [];
  const installedSkill = join(skillsDst, "LifeOS");
  const localPayload = join(installedSkill, "install");
  const externalPayload = !existsSync(localPayload) || realpathSync(payloadInstall) !== realpathSync(localPayload);
  const commands = commandsForSkills(payloadInstall, new Set([...before, ...selectedSkills]));
  for (const [ps, ds] of SYSTEM_TREES) {
    if (optInNotInstalled(ps, join(configRoot, ds))) {
      skippedTrees.push(`${ps} — enhancement not installed`);
      continue;
    }
    results.push(overlayTree(join(payloadInstall, ps), join(configRoot, ds), ps, apply, configRoot, backupStamp,
      ps === "skills" ? selectedSkills : undefined,
      ps === "skills" ? (file) => file !== "LifeOS/SKILL.md"
        : ps === "commands" ? (file, dir) => dir || commands.has(file) : undefined));
  }
  results.push(overlayLifeOSDescriptor(skillRoot, installedSkill, configRoot, apply, backupStamp));
  for (const [ps, ds, backup] of SYSTEM_FILES) {
    results.push(overlayFile(join(payloadInstall, ps), join(configRoot, ds), ps, apply, backup, configRoot, backupStamp));
  }
  const workflows = overlayWorkflows(payloadInstall, configRoot, apply, backupStamp);
  if (workflows) results.push(workflows);

  const failures = results.flatMap((r) => r.failures);
  const updated = results.reduce((n, r) => n + r.updated, 0);
  const created = results.reduce((n, r) => n + r.created, 0);
  const current = results.reduce((n, r) => n + r.current, 0);
  const backups = results.flatMap((r) => r.backups);

  // The install no longer ships a CLAUDE.md: a template an earlier release placed is backed up and removed, a user's own is kept.
  const claudeMd = retireClaudeTemplate(configRoot, apply, backupStamp);
  failures.push(...claudeMd.failures);

  // Retire what the payload says is gone (move-aside, never delete).
  const retirements = applyRetirements(payloadInstall, configRoot, apply, { home: homedir(), env: process.env });
  failures.push(...retirements.failures);
  backups.push(...(retirements.bootstrapBackups ?? []));
  const movedAside = retirements.moved.map((entry) => entry.split(" → ")[0]!).filter(Boolean).map((rel) => join(configRoot, rel));
  const stale = process.platform === "linux" ? staleSystemdServices(systemdUnitsDir, movedAside) : staleServices(launchAgentsDir, movedAside);

  // Re-render identity placeholders in exactly the files the overlay wrote — the
  // payload ships generic, so without this an update un-personalizes the tree.
  const ident = overlayIdentity(configRoot, payloadInstall);
  const dashboardDir = join(configRoot, "LIFEOS", "PULSE", "Observability");
  const dashboardFresh = apply && insideRenderProfile(dashboardDir, configRoot) && existsSync(dashboardDir) && !dashboardNeedsBuild(dashboardDir);
  const substitution = substituteWritten(results.flatMap((r) => r.written), ident, apply, configRoot);
  if (apply) restampDashboardAfterRender(dashboardDir, dashboardFresh);

  // Nested package.json manifests (LIFEOS/PULSE, per-skill tools) — the update
  // path never ran them, so a refreshed tree could import packages nothing had
  // installed (public issue #1873, @GRyndStone).
  const nestedDeps = await deployNestedDependencies(payloadInstall, configRoot, apply);
  failures.push(...nestedDeps.failures);

  // Completeness before VERSION: every payload file must have a counterpart on
  // disk. Only meaningful after a real apply — a dry-run legitimately shows the
  // whole delta as absent.
  const rebuiltOut = new Set((nestedDeps.rebuilt ?? []).map((dir) => resolve(join(dir, "out"))));
  const gaps = apply ? completenessGaps(payloadInstall, configRoot, rebuiltOut, selectedSkills) : [];
  const placed = apply ? placedSkills(configRoot) : before;
  if (apply) {
    for (const name of before) if (!placed.includes(name)) failures.push(`placed skill ${name} went missing during the overlay`);
    for (const name of selectedSkills) if (!placed.includes(name)) failures.push(`selected skill ${name} was not placed`);
  }
  let payloadRefreshed = false;
  if (apply && externalPayload && failures.length === 0 && gaps.length === 0 && !substitution.skipped) {
    try {
      const backup = refreshLocalPayload(payloadInstall, localPayload, configRoot, backupStamp);
      if (backup) backups.push(backup);
      payloadRefreshed = true;
    } catch (err) {
      failures.push(`refresh local release payload: ${String(err)}`);
    }
  }
  const ok = failures.length === 0 && gaps.length === 0 && !substitution.skipped;

  // VERSION last, and only when everything else succeeded — a partial update must never
  // leave a marker claiming the new version.
  const version: { from: string | null; to: string | null; written: boolean } = { from: null, to: null, written: false };
  const versionSrc = join(payloadInstall, "LIFEOS", "VERSION");
  const versionDst = join(configRoot, "LIFEOS", "VERSION");
  if (existsSync(versionSrc)) {
    version.to = readFileSync(versionSrc, "utf8").trim();
    try {
      const marker = unlinkedPath(configRoot, versionDst);
      const existing = lstatSync(marker, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) throw new Error(`not a regular file: ${marker}`);
      version.from = existing ? readFileSync(marker, "utf8").trim() : null;
      if (apply && ok) {
        if (existing && version.to !== version.from) backups.push(copyBackup(configRoot, versionDst, backupStamp));
        atomicWriteText(unlinkedPath(configRoot, versionDst, true), version.to);
        version.written = true;
      }
    } catch (err) {
      failures.push(`write VERSION: ${String(err)}`);
    }
  }

  const notes: string[] = [];
  if (!apply) notes.push("dry-run — re-run with --apply to overlay (VERSION is written only on a successful, complete apply)");
  notes.push("USER/, LIFEOS/MEMORY/ and settings.json are never touched; nothing is removed without a verified copy kept");
  if (backups.length) {
    notes.push(
      `backups for this upgrade: ${backups.join(", ")} — reconcile any hand-edits from these copies`,
    );
  }
  if (substitution.instruction) notes.push(substitution.instruction);
  if (gaps.length) {
    notes.push(`INCOMPLETE — ${gaps.length} payload file(s) have no counterpart in ${configRoot}; VERSION NOT written. Re-run the overlay, and if they persist re-fetch the release payload.`);
  }
  if (claudeMd.status === "retired") notes.push(`CLAUDE.md was a LifeOS-written template: backed up to ${claudeMd.backupPath} and removed — the lifeos command loads the startup files now; reconcile any hand-edits from the backup`);
  if (claudeMd.status === "would-retire") notes.push("CLAUDE.md is a LifeOS-written template: --apply backs it up and removes it (the lifeos command loads the startup files now)");
  if (claudeMd.status === "kept") notes.push(`CLAUDE.md left untouched: ${claudeMd.reason}`);
  if (retirements.retiredDir) notes.push(`retired ${retirements.moved.length} path(s) into ${retirements.retiredDir} (moved, not deleted)`);
  if (stale.length) notes.push(process.platform === "linux"
    ? `stale systemd user unit(s) found: ${stale.map((service) => service.label).join(", ")} — with the user's consent, disable each with systemctl --user disable --now and move its unit files aside`
    : `stale LaunchAgent plist(s) found: ${stale.map((service) => service.label).join(", ")} — with the user's consent, boot each out and move its plist aside`);

  // Recomputed after the VERSION write, which can itself fail.
  const finalOk = failures.length === 0 && gaps.length === 0 && !substitution.skipped;
  console.log(JSON.stringify({
    ok: finalOk,
    dryRun: !apply,
    configRoot,
    payloadInstall,
    localPayload: { path: localPayload, refresh: externalPayload, refreshed: payloadRefreshed },
    updated,
    created,
    alreadyCurrent: current,
    backups,
    substitution,
    retirements,
    claudeMd,
    staleServices: stale,
    skippedTrees,
    skills: { ...skillReport, placed, added: apply ? added.filter((name) => placed.includes(name)) : added },
    nestedDeps: { installed: nestedDeps.copied, actions: nestedDeps.actions, failures: nestedDeps.failures },
    completeness: { checked: apply, missing: gaps.slice(0, 25), missingTotal: gaps.length },
    version,
    failures,
    results,
    note: notes.join(" | "),
  }, null, 2));
  process.exit(finalOk ? 0 : 1);
}

// Keep the overlay importable by its coverage tests without executing an update.
if (import.meta.main) await main();
