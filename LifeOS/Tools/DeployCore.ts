#!/usr/bin/env bun
/**
 * DeployCore — LifeOS Core deploy step (Setup steps 4–6). Lays down the
 * functional skills library, the LIFEOS runtime tree (Algorithm, documentation,
 * tools, Pulse, statusline, version, user-templates), and the shared hooks/lib.
 * Without it a fresh install has exactly one skill, no runtime, and the active
 * `@LIFEOS/DOCUMENTATION/ARCHITECTURE_SUMMARY.md` import in CLAUDE.md dangles.
 *
 * Payload copies are file-additive. The skills and runtime use
 * InstallEngine.copyMissing, and hooks/lib uses an exclusive copy of plain files.
 * Dry-run by default (`--apply` to mutate); REFUSES the
 * author's live source tree (`--allow-dev` to override; exit 2). A required
 * payload source dir that is ABSENT is a LOUD blocker that fails the run
 * (exit 1) — never a silent ok (matches DeployComponents' failure contract).
 *
 * Targets the config-root runtime at the ALL-CAPS `<configRoot>/LIFEOS/` so it
 * matches the `@LIFEOS/...` imports in CLAUDE.md (NOT mixed-case `LifeOS`).
 *
 * Usage:
 *   bun DeployCore.ts [--config-root <dir>] [--config-dir <dir>] [--skill-root <dir>] [--components <csv>] [--skills all|core|<csv>] [--apply] [--allow-dev]
 *   (dry-run by default — reports the plan per target without writing)
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { copyMissing, loadRenderManifest, refuseDevInstallWrites, resolveIdentityVars, saveRenderManifest, substituteTree } from "./InstallEngine";
import { availableSkills, commandsForSkills, placedSkills, planSkills, skillSummary, type SkillPlan } from "./SkillSelection";
import { refreshLocalPayload } from "./OverlaySystem";

// Runtime top-level entries this tool does NOT deploy:
//  - USER           shipped separately as a scaffold (ScaffoldUser) + symlinked (LinkUser)
//  - MEMORY         per-install state, never shipped — but scaffoldMemory() creates the
//                   empty tree at install so ISASync/hooks/memory writes have a home
//                   (this is where the release's "MEMORY scaffolded fresh at setup" promise becomes true)
//  - node_modules / .git  never deploy
// copyMissing's own SKIP_DIRS covers MEMORY when nested, but these
// are TOP-LEVEL entries of the runtime payload, so we filter them here explicitly.
export const RUNTIME_SKIP = new Set(["USER", "MEMORY", "node_modules", ".git"]);

function arg(a: string[], flag: string): string | undefined {
  const i = a.indexOf(flag);
  return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
}

interface SkillConflict {
  payload: string;
  existing: string;
  detail: string;
}

interface DeployResult {
  what: "skills" | "commands" | "runtime" | "hooks-lib" | "memory" | "dependencies" | "nested-dependencies" | "local-payload";
  /** Wall time this part of the deploy took, in milliseconds (set by main on every part it ran). */
  durationMs?: number;
  src: string;
  dst: string;
  present: boolean;
  copied: number;
  actions: string[];
  /** Dirs whose build output (`out/`) this deploy rebuilt; the overlay's completeness gate skips their `out/` (Pulse ISC-65.1). */
  rebuilt?: string[];
  blockers: string[];
  failures: string[];
  warnings?: string[];
  /** Skills NOT deployed because a pre-existing user skill collides case-insensitively. */
  conflicts?: SkillConflict[];
  /** Exact-name dirs that already existed and were merged file-additively (prior install / re-run). */
  mergedExisting?: string[];
}

/**
 * (a) skills library: install/skills/<Skill> → configRoot/skills/<Skill>,
 * deployed PER SKILL DIRECTORY with case-insensitive collision detection
 * (public issue #1506, @mygirleatsmayo). On default macOS APFS, a payload
 * `Research/` resolves into a pre-existing user `research/` — one file-level
 * copyMissing would merge LifeOS files into the user's skill while skipping
 * its own SKILL.md, leaving OUR skill headless and THEIR dir polluted, with a
 * clean-looking report. A skill is atomic: it deploys whole into a dir we
 * created, or not at all.
 *
 *  - no entry with the same lowercased name → deploy (copyMissing)
 *  - EXACT-name dir already present → file-additive merge, reported in
 *    mergedExisting (keeps re-runs idempotent for prior LifeOS installs)
 *  - case-VARIANT name present (research vs Research) → foreign dir: SKIP the
 *    whole skill, record a conflict, tell the user how to resolve
 */
function deploySkills(payloadInstall: string, configRoot: string, plan: SkillPlan, apply: boolean): DeployResult {
  const src = join(payloadInstall, "skills");
  const dst = join(configRoot, "skills");
  const r: DeployResult = { what: "skills", src, dst, present: existsSync(src), copied: 0, actions: [], blockers: [...plan.blockers], failures: [], conflicts: [], mergedExisting: [] };
  if (r.blockers.length > 0) return r;
  invariant(plan.selected.every((name) => plan.available.includes(name)), "skill placement is limited to names selected from the payload");
  const existingByLower = new Map<string, string>();
  const destStat = lstatSync(dst, { throwIfNoEntry: false });
  if (destStat && !destStat.isDirectory()) {
    r.blockers.push(`skill destination is not a real directory: ${dst}`);
    return r;
  }
  if (destStat) {
    for (const e of readdirSync(dst)) existingByLower.set(e.toLowerCase(), e);
  }
  for (const name of plan.selected) {
    const ed = join(dst, name);
    const match = existingByLower.get(name.toLowerCase());
    if (match !== undefined && match !== name) {
      r.conflicts!.push({
        payload: name,
        existing: match,
        detail: `pre-existing '${match}' collides case-insensitively with payload '${name}' — skill NOT deployed, existing dir untouched. Resolve by renaming/moving '${join(dst, match)}', then re-run.`,
      });
    } else if (match === name && !lstatSync(ed).isDirectory()) {
      r.blockers.push(`skill destination is not a real directory: ${ed}`);
    }
  }
  for (const conflict of r.conflicts!) r.blockers.push(conflict.detail);
  if (r.blockers.length > 0) return r;
  for (const name of plan.selected) {
    const es = join(src, name);
    const ed = join(dst, name);
    const match = existingByLower.get(name.toLowerCase());
    if (match === name) r.mergedExisting!.push(name);
    if (!apply) {
      r.actions.push(`copyMissing ${es} → ${ed}${match === name ? " (exists — file-additive merge, never overwrites)" : ""}`);
      continue;
    }
    try {
      // An empty skill directory in the payload is still a selected directory.
      mkdirSync(ed, { recursive: true });
      const { copied, failures } = copyMissing(es, ed);
      r.copied += copied;
      r.failures.push(...failures);
    } catch (err) {
      r.failures.push(`place skill ${name}: ${String(err)}`);
    }
  }
  return r;
}

export function deploySkillCommands(payloadInstall: string, configRoot: string, apply: boolean, selected?: readonly string[]): DeployResult {
  const src = join(payloadInstall, "commands");
  const dst = join(configRoot, "commands");
  const r: DeployResult = { what: "commands", src, dst, present: existsSync(src), copied: 0, actions: [], blockers: [], failures: [] };
  try {
    const placed = new Set([...placedSkills(configRoot), ...(!apply ? selected ?? [] : [])]);
    const files = commandsForSkills(payloadInstall, placed, selected && new Set(selected));
    for (const file of files) {
      const target = join(dst, file);
      invariant(relative(dst, target) === file.split("/").join(sep), "command paths are relative to the command directory");
      for (let dir = dirname(target); dir !== dirname(dst); dir = dirname(dir)) {
        const stat = lstatSync(dir, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error(`command destination is not a real directory: ${dir}`);
      }
      r.actions.push(`copyMissing ${join(src, file)} → ${target}`);
      if (!apply || lstatSync(target, { throwIfNoEntry: false })) continue;
      const copy = copyMissing(join(src, file), target);
      r.copied += copy.copied;
      r.failures.push(...copy.failures);
    }
  } catch (err) {
    r.failures.push(`place commands: ${String(err)}`);
  }
  return r;
}

/** Render payload-owned files, including a generic copy left behind by an interrupted add. */
function renderAddedSkills(payloadInstall: string, configRoot: string, plan: SkillPlan, includeCommands: boolean): void {
  const { vars, missing } = resolveIdentityVars(configRoot, configRoot);
  // Preserve the payload bytes so add can retry after the required values are supplied.
  if (missing.length > 0) return;
  const manifest = loadRenderManifest(configRoot);
  let modified = 0;
  const render = (target: string, source: string): void => {
    const rel = relative(manifest.root, realpathSync(target));
    invariant(rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..", "added skill and command render targets stay in the config root");
    modified += substituteTree(target, vars, { manifest, includeFile: (file) => {
      const original = join(source, relative(target, file));
      return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true
        && lstatSync(original, { throwIfNoEntry: false })?.isFile() === true
        && readFileSync(file).equals(readFileSync(original));
    } }).modified;
  };
  for (const name of plan.selected) {
    render(join(configRoot, "skills", name), join(payloadInstall, "skills", name));
  }
  const commands = includeCommands
    ? commandsForSkills(payloadInstall, new Set(placedSkills(configRoot)), new Set(plan.selected))
    : [];
  for (const file of commands) {
    const target = join(configRoot, "commands", file);
    if (lstatSync(target, { throwIfNoEntry: false })?.isFile()) {
      render(realpathSync(target), join(payloadInstall, "commands", file));
    }
  }
  if (modified > 0) saveRenderManifest(configRoot, manifest);
}

/**
 * (f) the installed skill's own payload. A release unpacked outside the config root places the nested LifeOS skill,
 * whose install/ holds only bootstrap files, so the USER templates (ScaffoldUser, PulseHealth, ImportPrevious,
 * RenderIdentity and Migrate read them at skills/LifeOS/install/USER) and the catalog `lifeos add` reads were missing
 * from the install. The release payload is copied in beside it, the same way an update refreshes it. An install placed
 * by install.sh already runs from that directory, so nothing changes there.
 */
function deployLocalPayload(payloadInstall: string, configRoot: string, apply: boolean): DeployResult {
  const dst = join(configRoot, "skills", "LifeOS", "install");
  const r: DeployResult = { what: "local-payload", src: payloadInstall, dst, present: existsSync(payloadInstall), copied: 0, actions: [], blockers: [], failures: [] };
  const installedSkill = lstatSync(join(configRoot, "skills", "LifeOS"), { throwIfNoEntry: false });
  if (!installedSkill?.isDirectory() || !existsSync(join(payloadInstall, "USER"))) return r;
  if (existsSync(dst) && realpathSync(dst) === realpathSync(payloadInstall)) return r;
  // A re-run of the same release finds its payload already in place; an update's OverlaySystem refreshes it.
  const version = (root: string) => { try { return readFileSync(join(root, "LIFEOS", "VERSION"), "utf8").trim(); } catch { return null; } };
  if (existsSync(join(dst, "USER")) && version(dst) !== null && version(dst) === version(payloadInstall)) return r;
  r.actions.push(`copy the release payload ${payloadInstall} → ${dst}`);
  if (!apply) return r;
  try {
    const backup = refreshLocalPayload(payloadInstall, dst, configRoot, `local-payload-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    if (backup) r.actions.push(`previous ${dst} kept at ${backup}`);
    r.copied = 1;
  } catch (err) {
    // OverlaySystem raises its own InvariantViolation class, so the name is what identifies one.
    if (err instanceof Error && err.name === "InvariantViolation") throw err;
    r.failures.push(`place the release payload beside the LifeOS skill: ${String(err)}`);
  }
  return r;
}

/** (b) runtime: install/LIFEOS/<entry> → configRoot/LIFEOS/<entry>, skipping RUNTIME_SKIP. */
function deployRuntime(payloadInstall: string, configRoot: string, apply: boolean): DeployResult {
  // Prefer canonical all-caps LIFEOS (matches @LIFEOS/... imports on case-sensitive FS);
  // fall back to the legacy mixed-case dir so pre-fix tarballs still install.
  const src = existsSync(join(payloadInstall, "LIFEOS")) ? join(payloadInstall, "LIFEOS") : join(payloadInstall, "LifeOS");
  const dst = join(configRoot, "LIFEOS");
  const r: DeployResult = { what: "runtime", src, dst, present: existsSync(src), copied: 0, actions: [], blockers: [], failures: [] };
  if (!r.present) {
    r.blockers.push(`runtime payload missing: ${src} — the bare-skill payload is unpopulated (rebuild the release payload, or point --skill-root at a staged release)`);
    return r;
  }
  // Iterate top-level entries so USER (and the other skips) are excluded while the
  // rest of the runtime is copied via the shared, never-overwrite copyMissing.
  const entries = readdirSync(src, { withFileTypes: true })
    .filter((e) => !RUNTIME_SKIP.has(e.name))
    .map((e) => e.name)
    .sort();
  if (entries.length === 0) {
    r.blockers.push(`runtime payload at ${src} has nothing to deploy after skipping ${[...RUNTIME_SKIP].join(", ")}`);
    return r;
  }
  for (const name of entries) {
    const es = join(src, name);
    const ed = join(dst, name);
    if (!apply) {
      r.actions.push(`copyMissing ${es} → ${ed}`);
      continue;
    }
    const { copied, failures } = copyMissing(es, ed);
    r.copied += copied;
    r.failures.push(...failures);
  }
  return r;
}

export const HOOKS_LIB_EXCLUSION = /\.hook\.|^(?:(?:hooks|settings)\.json|hook\.(?:md|ya?ml)|handler\..+)$/i;
const HOOKS_LIB_LINK_UNSUPPORTED = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV"]);

function copyHooksLibFile(
  source: string, target: string, payloadNames: Set<string>, link: typeof linkSync, warn: (message: string) => void,
): boolean {
  let tempName: string;
  do {
    tempName = `.hooks-lib-${randomUUID()}.tmp`;
  } while (payloadNames.has(tempName));
  const temp = join(dirname(target), tempName);
  let tempCreated = false;
  try {
    const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(input);
      if (!stat.isFile()) throw new Error("source is not a regular file");
      const mode = stat.mode & 0o755;
      const output = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      tempCreated = true;
      try {
        const buffer = Buffer.alloc(64 * 1024);
        let bytesRead: number;
        while ((bytesRead = readSync(input, buffer, 0, buffer.length, null)) > 0) {
          let written = 0;
          while (written < bytesRead) {
            const count = writeSync(output, buffer, written, bytesRead - written, null);
            if (count === 0) throw new Error("write made no progress");
            written += count;
          }
        }
        fchmodSync(output, mode);
      } finally {
        closeSync(output);
      }
    } finally {
      closeSync(input);
    }
    try {
      link(temp, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") return false;
      if (!HOOKS_LIB_LINK_UNSUPPORTED.has(code) || lstatSync(target, { throwIfNoEntry: false })) throw err;
      renameSync(temp, target);
      tempCreated = false;
    }
    return true;
  } finally {
    if (tempCreated) {
      try {
        unlinkSync(temp);
      } catch (err) {
        warn(`could not remove temporary file ${temp}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** Shared code for runtime tools and hooks, deployed independently of hook registration. */
export function deployHooksLib(skillRoot: string, configRoot: string, apply: boolean, link = linkSync): DeployResult {
  const payloadInstall = join(skillRoot, "install");
  const src = join(payloadInstall, "hooks", "lib");
  const hooks = join(configRoot, "hooks");
  const dst = join(hooks, "lib");
  const r: DeployResult = { what: "hooks-lib", src, dst, present: false, copied: 0, actions: [], blockers: [], failures: [] };
  const warn = (message: string) => (r.warnings ??= []).push(`hooks-lib: ${message}`);

  try {
    const realpath = realpathSync.native ?? realpathSync;
    const sourceRoot = resolve(skillRoot);
    for (const dir of [sourceRoot, payloadInstall, join(payloadInstall, "hooks"), src]) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat?.isDirectory()) {
        warn(stat ? `payload path is not a real directory: ${dir}` : `payload missing: ${dir}`);
        return r;
      }
    }
    const expected = join(realpath(sourceRoot), "install", "hooks", "lib");
    if (realpath(src) !== expected) {
      warn(`payload resolves outside ${expected}: ${src}`);
      return r;
    }
    r.present = true;
    if (!apply) {
      r.actions.push(`copy ${src} → ${dst} (plain library files, missing destinations only)`);
      return r;
    }

    mkdirSync(configRoot, { recursive: true });
    const root = realpath(configRoot);
    const ensureDirectory = (dir: string): boolean => {
      if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        warn(`skipped ${dir}: destination is not a real directory`);
        return false;
      }
      const rel = relative(root, realpath(dir));
      if (!rel || isAbsolute(rel) || rel.split(sep, 1)[0] === "..") {
        warn(`skipped ${dir}: destination resolves outside ${root}`);
        return false;
      }
      return true;
    };

    const walk = (from: string, to: string): void => {
      const names = readdirSync(from).sort();
      const payloadNames = new Set(names.map((name) => name.toLowerCase()));
      for (const name of names) {
        const entry = join(from, name);
        const target = join(to, name);
        try {
          const stat = lstatSync(entry);
          if (stat.isDirectory()) {
            if (ensureDirectory(target)) walk(entry, target);
          } else if (!stat.isFile()) {
            warn(`skipped ${entry}: source is not a regular file (symlinks are skipped)`);
          } else if (HOOKS_LIB_EXCLUSION.test(name)) {
            warn(`skipped ${entry}: hook script or settings file`);
          } else {
            const existing = lstatSync(target, { throwIfNoEntry: false });
            if (existing?.isSymbolicLink()) warn(`skipped ${target}: destination is a symlink`);
            if (existing) continue;
            if (copyHooksLibFile(entry, target, payloadNames, link, warn)) r.copied++;
          }
        } catch (err) {
          warn(`${entry} → ${target}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
    if (ensureDirectory(hooks) && ensureDirectory(dst)) walk(src, dst);
  } catch (err) {
    warn(`${src} → ${dst}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return r;
}

// MEMORY is NOT shipped in the payload (per-install state), but the runtime writes
// to it immediately (ISASync → WORK + STATE, hooks → OBSERVABILITY, memory loop →
// KNOWLEDGE/LEARNING). Without the tree a fresh install throws on first write. This
// makes the release's "MEMORY scaffolded fresh at setup" claim actually true.
const MEMORY_SUBDIRS = ["WORK", "KNOWLEDGE", "LEARNING", "STATE", "OBSERVABILITY", "SKILLS"];

/**
 * (c) MEMORY scaffold: create the empty per-install state dirs (never overwrites).
 *
 * The dirs are created in the DATA home (`<configDir>/USER/MEMORY/...`) and
 * `<configRoot>/LIFEOS/MEMORY` is linked to them, because that is what
 * `SystemUserBoundary.md` says MEMORY is. mkdir-ing a real directory in the
 * harness tree here (the prior behaviour) silently created a second, unsanctioned
 * personal-data root that LinkUser then had to migrate out from under a running
 * install (public issue #1882, @jacobo-ortiz, @CarbonRaven, @xg-gh-25).
 *
 * Never-overwrite semantics are unchanged: an existing subdir is left alone, and
 * the link is created ONLY when nothing occupies `<configRoot>/LIFEOS/MEMORY` —
 * a pre-existing real dir from an older install is left for LinkUser to migrate.
 */
function scaffoldMemory(configRoot: string, configDir: string, apply: boolean): DeployResult {
  const dst = join(configDir, "USER", "MEMORY");
  const link = join(configRoot, "LIFEOS", "MEMORY");
  const r: DeployResult = { what: "memory", src: "(scaffold — not shipped)", dst, present: true, copied: 0, actions: [], blockers: [], failures: [] };
  for (const sub of MEMORY_SUBDIRS) {
    const d = join(dst, sub);
    if (existsSync(d)) continue;
    if (!apply) { r.actions.push(`mkdir -p ${d}`); continue; }
    try {
      mkdirSync(d, { recursive: true });
      r.copied++;
    } catch (err) {
      r.failures.push(`mkdir ${d}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // lstat, not existsSync: a DANGLING link occupies the path but reads as absent,
  // and symlinking over it would EEXIST.
  const occupied = lstatSync(link, { throwIfNoEntry: false }) !== undefined;
  if (!occupied) {
    if (!apply) {
      r.actions.push(`symlink ${link} → ${dst}`);
    } else {
      try {
        mkdirSync(dirname(link), { recursive: true });
        // "junction" lets Windows link a dir without elevation; ignored on POSIX
        // (public issue #1730, @umair-a11y).
        symlinkSync(dst, link, "junction");
        r.copied++;
      } catch (err) {
        r.failures.push(`symlink ${link} → ${dst}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  // Generate KNOWLEDGE/_schema.md so the Cortex skill's documented contract
  // exists on a fresh install — SKILL.md points at it five times, but nothing
  // shipped or generated it (public issue #1583, @elhoim). Derived from
  // KnowledgeSchema.ts, the same generated-doc pattern as ARCHITECTURE_SUMMARY.md.
  // Skipped quietly when the runtime tools aren't deployed yet (dry-run planning
  // still records the action).
  const schemaDoc = join(dst, "KNOWLEDGE", "_schema.md");
  const generator = join(configRoot, "LIFEOS", "TOOLS", "GenerateKnowledgeSchemaDoc.ts");
  if (!existsSync(schemaDoc) && existsSync(generator)) {
    if (!apply) {
      r.actions.push(`bun ${generator}`);
    // The generator runs before hooks are installed. It uses the shared path
    // resolver in LIFEOS/TOOLS/Paths.ts, which hooks/lib/paths.ts also re-exports.
    // See public issues #1974 and #1955.
    } else {
      // Thread configRoot through: the generator resolves its own output, and
      // without this a scratch-root install spawns it with the ambient env and
      // writes into the real home profile
      // (discussion #1900 finding 2, @Patrickraveaux).
      const proc = Bun.spawnSync(["bun", generator], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, CLAUDE_CONFIG_DIR: configRoot },
      });
      if (proc.exitCode === 0) r.copied++;
      else r.failures.push(`GenerateKnowledgeSchemaDoc exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`);
    }
  }
  return r;
}

/**
 * (d) shared runtime deps: install/package.json → configRoot/package.json, then
 * `bun install` in configRoot. Several deployed hooks/TOOLS scripts (e.g.
 * hooks/lib/identity.ts, LIFEOS/TOOLS/Banner.ts) import npm packages (yaml)
 * that resolve via node_modules walked up from configRoot — without this step
 * those scripts throw "Cannot find package" on first run after a fresh install.
 */
function deployDependencies(payloadInstall: string, configRoot: string, apply: boolean): DeployResult {
  const src = join(payloadInstall, "package.json");
  const dst = join(configRoot, "package.json");
  const r: DeployResult = { what: "dependencies", src, dst, present: existsSync(src), copied: 0, actions: [], blockers: [], failures: [] };
  if (!r.present) {
    r.blockers.push(`dependency manifest missing: ${src} — point --skill-root at a staged release`);
    return r;
  }
  if (!apply) {
    r.actions.push(`copyMissing ${src} → ${dst}`, `bun install --cwd ${configRoot}`);
    return r;
  }
  const { copied, failures } = copyMissing(src, dst);
  r.copied = copied;
  r.failures = failures;
  if (failures.length === 0) {
    const proc = Bun.spawnSync(["bun", "install"], { cwd: configRoot, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      r.failures.push(`bun install --cwd ${configRoot} exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`);
    } else {
      r.actions.push(`bun install --cwd ${configRoot}`);
    }
  }
  return r;
}

/**
 * The update-path half of deployDependencies (public issue #2518, @drpaulobernardy). deployDependencies writes the
 * shared manifest only when it is absent, and the upgrade chain never ran it, so a release that added a package to
 * install/package.json left every upgraded install on the old manifest and its hooks and tools failed with "Cannot
 * find package". This brings `<configRoot>/package.json` up to the payload's: every dependency the payload names is
 * set to the payload's version, any dependency the install added itself is kept, the old file is backed up first,
 * and `bun install` runs in configRoot only when the manifest changed. A symlinked manifest is refused, never
 * written through. An unreadable manifest is backed up and replaced by the payload's.
 */
export function refreshRootManifest(payloadInstall: string, configRoot: string, apply: boolean, backupStamp: string = new Date().toISOString().replace(/[:.]/g, "-")): DeployResult {
  const src = join(payloadInstall, "package.json");
  const dst = join(configRoot, "package.json");
  const r: DeployResult = { what: "root-manifest", src, dst, present: existsSync(src), copied: 0, actions: [], blockers: [], failures: [] };
  if (!r.present) return r;
  let shipped: { dependencies?: Record<string, string> };
  try { shipped = JSON.parse(readFileSync(src, "utf8")); } catch (err) { r.failures.push(`parse ${src}: ${String(err)}`); return r; }
  const shippedDeps = shipped?.dependencies ?? {};
  const dstStat = lstatSync(dst, { throwIfNoEntry: false });
  if (dstStat?.isSymbolicLink()) { r.failures.push(`refused ${dst}: a symlinked manifest is never written through`); return r; }

  let next: string;
  if (!dstStat) {
    next = readFileSync(src, "utf8");
  } else {
    const raw = readFileSync(dst, "utf8");
    let current: { dependencies?: Record<string, string> } | null = null;
    try { current = JSON.parse(raw); } catch { current = null; }
    if (current && typeof current === "object" && !Array.isArray(current)) {
      const currentDeps = current.dependencies ?? {};
      const missing = Object.entries(shippedDeps).filter(([name, version]) => currentDeps[name] !== version);
      if (missing.length === 0) return r; // already carries every shipped dependency at its shipped version
      next = JSON.stringify({ ...current, dependencies: { ...currentDeps, ...shippedDeps } }, null, 2) + "\n";
    } else {
      next = readFileSync(src, "utf8");
    }
  }
  const merged = JSON.parse(next) as { dependencies?: Record<string, string> };
  invariant(Object.entries(shippedDeps).every(([name, version]) => merged.dependencies?.[name] === version), "the refreshed manifest carries every shipped dependency at its shipped version");

  if (!apply) {
    r.actions.push(`${dstStat ? "refresh" : "write"} ${dst} from ${src}`, `bun install --cwd ${configRoot}`);
    return r;
  }
  if (dstStat) {
    const bak = join(configRoot, ".lifeos-overlay-backups", backupStamp, "package.json.bak");
    try {
      mkdirSync(dirname(bak), { recursive: true });
      writeFileSync(bak, readFileSync(dst));
      r.actions.push(`backup ${dst} → ${bak}`);
    } catch (err) {
      r.failures.push(`backup ${dst}: ${String(err)}`); // no backup, no overwrite
      return r;
    }
  }
  try {
    writeFileSync(dst, next);
    r.copied = 1;
    r.actions.push(`${dstStat ? "refresh" : "write"} ${dst}`);
  } catch (err) {
    r.failures.push(`write ${dst}: ${String(err)}`);
    return r;
  }
  const proc = Bun.spawnSync(["bun", "install"], { cwd: configRoot, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) r.failures.push(`bun install --cwd ${configRoot} exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`);
  else r.actions.push(`bun install --cwd ${configRoot}`);
  return r;
}

/**
 * (e) nested runtime deps (public PR #1581, @elhoim): several directories
 * INSIDE the deployed runtime tree ship their OWN package.json (LIFEOS/PULSE,
 * LIFEOS/PULSE/Observability, LIFEOS/TOOLS, ...) — declaring a dependency
 * there does not make bun/node resolve it. Module resolution stops walking up
 * at the first ancestor directory that owns a package.json, so the shared
 * configRoot/node_modules deployDependencies() just installed never satisfies
 * these. This is exactly why a fresh install died with `Cannot find package
 * 'smol-toml'` on `bun run pulse.ts`: LIFEOS/PULSE/package.json lists
 * smol-toml correctly, but nothing ever ran `bun install` inside LIFEOS/PULSE/.
 * Walk the deployed runtime tree for every package.json (skipping
 * node_modules/.git) and `bun install --cwd` each one. The Observability
 * dashboard additionally needs a build — it ships as a Next.js static export
 * (Observability/out/index.html); building it here does automatically what
 * pulse.ts otherwise reports as a copy-paste fix command, so a fresh Pulse
 * doesn't 503 until a human intervenes.
 */
function findNestedDependencyDirs(runtimeDst: string, skip: Set<string> = new Set()): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir) || skip.has(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (entry.isFile() && entry.name === "package.json") {
        found.push(dir);
      }
    }
  };
  walk(runtimeDst);
  return found.sort();
}

class InvariantViolation extends Error { constructor(m: string) { super(`invariant violated: ${m}`); this.name = "InvariantViolation"; } }
function invariant(cond: unknown, msg: string): asserts cond { if (!cond) throw new InvariantViolation(msg); }

/** Build outputs and installed deps are excluded: they are what the build makes, not what it reads. */
const DASHBOARD_HASH_SKIP = new Set(["node_modules", "out", ".next", ".git"]);
export const DASHBOARD_STAMP = ".lifeos-build.json";

/**
 * Hash of every source file the dashboard build reads (paths and bytes), so a
 * deploy can tell whether the served `out/` came from the source on disk.
 * Pulse ISA ISC-65: building only when `out/index.html` was missing let an
 * install updated in place keep serving a bundle from before a security fix
 * (GHSA-f3j2, the Knowledge Graph tooltip XSS).
 */
export function dashboardSourceHash(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string, rel: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (DASHBOARD_HASH_SKIP.has(e.name)) continue;
      const p = join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile()) { h.update(r); h.update("\0"); h.update(readFileSync(p)); h.update("\0"); }
    }
  };
  walk(dir, "");
  return h.digest("hex");
}

/**
 * Re-stamp a dashboard whose bundle matched its source before an identity render changed both
 * (the render writes the principal's names into source comments and into out/ chunks alike).
 * Without it, every upgrade saw the rendered source as new and rebuilt Next.js from scratch.
 */
export function restampDashboardAfterRender(dir: string, wasFresh: boolean): boolean {
  if (!wasFresh || !existsSync(join(dir, "out", DASHBOARD_STAMP))) return false;
  const stampPath = join(dir, "out", DASHBOARD_STAMP);
  const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>;
  invariant(typeof stamp === "object" && stamp !== null, "dashboard stamp is a JSON object");
  writeFileSync(stampPath, JSON.stringify({ ...stamp, sourceHash: dashboardSourceHash(dir), renderedAt: new Date().toISOString() }) + "\n");
  return true;
}

/** True when `out/` is missing or was not built from the current source. */
export function dashboardNeedsBuild(dir: string): boolean {
  if (!existsSync(join(dir, "out", "index.html"))) return true;
  try {
    const stamp = JSON.parse(readFileSync(join(dir, "out", DASHBOARD_STAMP), "utf8"));
    return stamp?.sourceHash !== dashboardSourceHash(dir);
  } catch {
    return true; // no stamp: built by an older deploy, so its source is unknown
  }
}

export function writeDashboardStamp(dir: string): void {
  const sourceHash = dashboardSourceHash(dir);
  invariant(/^[0-9a-f]{64}$/.test(sourceHash), "dashboard source hash is a sha256 hex digest");
  invariant(existsSync(join(dir, "out", "index.html")), "stamp is written only over a finished build");
  writeFileSync(join(dir, "out", DASHBOARD_STAMP), JSON.stringify({ sourceHash, builtAt: new Date().toISOString() }) + "\n");
}

/**
 * False only when the dir's package.json has an `os` list (npm's field) that excludes `platform`. A `!`-prefixed
 * entry excludes that platform, as npm reads it. An unreadable manifest or one without `os` runs everywhere.
 */
export function manifestRunsOn(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  let os: unknown;
  try { os = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))?.os; } catch { return true; }
  if (!Array.isArray(os) || os.length === 0) return true;
  const names = os.filter((x): x is string => typeof x === "string");
  if (names.includes(`!${platform}`)) return false;
  const allowed = names.filter((x) => !x.startsWith("!"));
  return allowed.length === 0 || allowed.includes(platform);
}

/** How many nested `bun install` runs go at once; each also spends its own time on the network and on disk. */
export const NESTED_INSTALL_CONCURRENCY = 4;
/** No single `bun install` or dashboard build may hold the deploy longer than this. */
const PACKAGE_STEP_TIMEOUT_MS = 600_000;

/** Run `work` over `items` with at most `limit` in flight; results come back in the items' order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  invariant(Number.isInteger(limit) && limit > 0, "a concurrency limit is a positive integer");
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

async function installPackageAsync(dir: string, apply: boolean, result: DeployResult): Promise<boolean> {
  if (apply) {
    invariant(result.present, "package installation runs only in a deployed tree");
    const proc = Bun.spawn(["bun", "install"], { cwd: resolve(dir), env: process.env, stdout: "pipe", stderr: "pipe", timeout: PACKAGE_STEP_TIMEOUT_MS });
    const [code, , stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (code !== 0) {
      result.failures.push(`bun install --cwd ${dir} exited ${code}: ${stderr.trim()}`);
      return false;
    }
    result.copied++;
  }
  result.actions.push(`bun install --cwd ${dir}`);
  return true;
}

function installPackage(dir: string, apply: boolean, result: DeployResult): boolean {
  if (apply) {
    invariant(result.present, "package installation runs only in a deployed tree");
    const proc = Bun.spawnSync(["bun", "install"], { cwd: resolve(dir), stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      result.failures.push(`bun install --cwd ${dir} exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`);
      return false;
    }
    result.copied++;
  }
  result.actions.push(`bun install --cwd ${dir}`);
  return true;
}

export function deployPulseDesktopDependencies(runtime: string, apply: boolean, platform: NodeJS.Platform = process.platform): DeployResult {
  const dir = join(runtime, "PULSE", "Desktop");
  const present = lstatSync(dirname(dir), { throwIfNoEntry: false })?.isDirectory() === true
    && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true
    && lstatSync(join(dir, "package.json"), { throwIfNoEntry: false })?.isFile() === true;
  const result: DeployResult = {
    what: "nested-dependencies", src: dir, dst: dir, present, copied: 0, actions: [], blockers: [], failures: [],
  };
  if (platform !== "darwin") result.actions.push(`skip Pulse Desktop (unavailable on ${platform})`);
  else if (!present) result.blockers.push(`Pulse Desktop package.json is missing or linked at ${dir}`);
  else installPackage(dir, apply, result);
  return result;
}

export async function deployNestedDependencies(payloadInstall: string, configRoot: string, apply: boolean, platform: NodeJS.Platform = process.platform, components: readonly string[] = [], onlySkills?: readonly string[]): Promise<DeployResult> {
  const runtimeDst = join(configRoot, "LIFEOS");
  const skillsDst = join(configRoot, "skills");
  const r: DeployResult = {
    what: "nested-dependencies", src: runtimeDst, dst: runtimeDst,
    present: onlySkills !== undefined || existsSync(runtimeDst), copied: 0, actions: [], blockers: [], failures: [],
  };
  if (!r.present) return r; // runtime not deployed yet — deployRuntime() already reports that blocker

  // Walk skills/ alongside LIFEOS/ — skills ship nested package.json manifests
  // too (Assay, Prompting templates, Art tools), and installing
  // only the runtime tree left them import-broken. Public issue #1605, @cristbc.
  //
  // Scoped to the skills THIS payload ships, per skill dir (ported from public
  // PR #1739, @elhoim): configRoot/skills also holds the principal's own
  // pre-existing skills — running `bun install` in those mutates dirs we never
  // deployed (and whose install we don't own), and any failure there fails OUR
  // deploy. Skills we skipped on a case-insensitive collision are excluded for
  // the same reason (not in the payload-name → deployed-dir set we created).
  const payloadSkills = join(payloadInstall, "skills");
  // The installed skill's generic payload is outside the runtime dependency scan.
  const nestedPayload = join(skillsDst, "LifeOS", "install");
  // By exact on-disk name, and only a real directory: on a case-insensitive filesystem existsSync("skills/HyperFrames")
  // is true for the user's own "hyperframes" (often a link into another checkout), so the walk ran `bun install` in a
  // skill we never deployed and an unreadable link target failed the deploy (public issue #2759, @ptsnac).
  const deployedNames = new Set(existsSync(skillsDst) ? readdirSync(skillsDst) : []);
  const ownSkillDirs = existsSync(payloadSkills)
    ? readdirSync(payloadSkills, { withFileTypes: true })
        .filter((e) => e.isDirectory() && deployedNames.has(e.name) && (onlySkills === undefined || onlySkills.includes(e.name)))
        .map((e) => join(skillsDst, e.name))
        .filter((d) => lstatSync(d).isDirectory())
    : [];
  const dirs = [
    ...(onlySkills === undefined ? findNestedDependencyDirs(runtimeDst, components.includes("pulse-desktop") || existsSync(join(runtimeDst, "PULSE", "Desktop", "node_modules")) ? undefined : new Set([join(runtimeDst, "PULSE", "Desktop")])) : []),
    ...ownSkillDirs.flatMap((d) => findNestedDependencyDirs(d, new Set([nestedPayload]))),
  ];
  // The installs are independent (each directory has its own node_modules and no manifest declares workspaces), so they
  // run NESTED_INSTALL_CONCURRENCY at a time; serial, they were most of a fresh install's wall time. Each directory's
  // outcome is merged back in walk order, so the report reads as it did.
  const outcomes = await mapLimit(dirs, NESTED_INSTALL_CONCURRENCY, async (dir): Promise<DeployResult> => {
    const one: DeployResult = { ...r, copied: 0, actions: [], blockers: [], failures: [] };
    // A manifest that names the platforms it runs on (npm's `os` field) is installed only on one of them: Pulse
    // Desktop is a macOS app whose node-pty native build failed a Linux install without make (public issue #2534,
    // @toastymcphone-cmd). Its own README builds it by hand where it runs. Manifests without `os` are unchanged.
    if (!manifestRunsOn(dir, platform)) {
      one.actions.push(`skip ${dir} (its package.json os field excludes ${platform})`);
      return one;
    }
    const isObservability = dir === join(runtimeDst, "PULSE", "Observability");
    const needsBuild = isObservability && dashboardNeedsBuild(dir);

    if (!await installPackageAsync(dir, apply, one)) return one;

    // Build the Observability dashboard once its deps resolve — see comment above.
    if (needsBuild) {
      if (!apply) { one.actions.push(`bun run build --cwd ${dir}`); return one; }
      const build = Bun.spawn(["bun", "run", "build"], { cwd: dir, env: process.env, stdout: "pipe", stderr: "pipe", timeout: PACKAGE_STEP_TIMEOUT_MS });
      const [code, , stderr] = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()]);
      if (code !== 0) {
        one.failures.push(`bun run build --cwd ${dir} exited ${code}: ${stderr.trim()}`);
      } else {
        writeDashboardStamp(dir);
        one.actions.push(`bun run build --cwd ${dir}`);
        (one.rebuilt ??= []).push(dir);
      }
    }
    return one;
  });
  for (const one of outcomes) {
    r.copied += one.copied;
    r.actions.push(...one.actions);
    r.failures.push(...one.failures);
    if (one.rebuilt) (r.rebuilt ??= []).push(...one.rebuilt);
  }
  return r;
}

async function main(): Promise<void> {
  const a = process.argv.slice(2);
  const home = process.env.HOME || homedir();
  const configRoot = arg(a, "--config-root") || process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  // Same precedence as LinkUser/ScaffoldUser — the private data home MEMORY and
  // USER both live in (public issue #1882).
  const configDir = arg(a, "--config-dir") || process.env.LIFEOS_CONFIG_DIR || join(home, ".config", "LIFEOS");
  const skillRoot = arg(a, "--skill-root") || join(import.meta.dir, "..");
  const payloadInstall = join(skillRoot, "install");
  const apply = a.includes("--apply");
  const allowDev = a.includes("--allow-dev");
  const components = (arg(a, "--components") ?? "").split(",").map((name) => name.trim());
  const skillsOnly = a.includes("--skills-only");
  const selection = arg(a, "--skills");

  if (skillsOnly && a.includes("--list")) {
    const available = availableSkills(payloadInstall);
    const summaries = Object.fromEntries(available.map((name) => [name, skillSummary(payloadInstall, name)]));
    console.log(JSON.stringify({
      ok: available.length > 0, available, summaries, placed: placedSkills(configRoot),
      blockers: available.length ? [] : [`skills payload missing or empty: ${join(payloadInstall, "skills")} — fetch the full LifeOS release payload`],
    }, null, 2));
    process.exit(available.length ? 0 : 1);
  }
  if ((skillsOnly || a.includes("--skills")) && !selection) {
    console.log(JSON.stringify({ ok: false, blockers: ["--skills needs a value"] }, null, 2));
    process.exit(1);
  }

  refuseDevInstallWrites(configRoot, [join(configRoot, "skills"), ...(skillsOnly ? [join(configRoot, "commands")] : [
    join(configRoot, "LIFEOS"), join(configDir, "USER", "MEMORY"), configDir,
    join(configRoot, "hooks"), join(configRoot, "hooks", "lib"),
  ])], allowDev);

  // Each part of the deploy carries its own wall time, so InstallAll's DeployCore step can be read part by part.
  const timed = async (part: () => DeployResult | Promise<DeployResult>): Promise<DeployResult> => {
    const started = performance.now();
    const result = await part();
    result.durationMs = Math.round(performance.now() - started);
    return result;
  };
  const planStart = performance.now();
  const plan = planSkills(payloadInstall, selection ?? "core", { withCore: !skillsOnly });
  const planMs = Math.round(performance.now() - planStart);
  const skillsResult = await timed(() => deploySkills(payloadInstall, configRoot, plan, apply));
  const results = [skillsResult];
  if (!skillsResult.blockers.length && !skillsResult.failures.length) {
    if (skillsOnly) {
      const includeCommands = lstatSync(join(configRoot, "commands"), { throwIfNoEntry: false })?.isDirectory() === true;
      const commands = includeCommands ? await timed(() => deploySkillCommands(payloadInstall, configRoot, apply, plan.selected)) : undefined;
      if (commands) results.push(commands);
      if (apply && !commands?.failures.length) {
        try {
          renderAddedSkills(payloadInstall, configRoot, plan, includeCommands);
        } catch (err) {
          if (err instanceof InvariantViolation) throw err;
          skillsResult.failures.push(`render added skills and commands: ${String(err)}`);
        }
      }
    }
    if (!skillsOnly) results.push(
      await timed(() => deployRuntime(payloadInstall, configRoot, apply)),
      await timed(() => deployHooksLib(skillRoot, configRoot, apply)),
      await timed(() => scaffoldMemory(configRoot, configDir, apply)),
      await timed(() => deployDependencies(payloadInstall, configRoot, apply)),
    );
    results.push(await timed(() => deployNestedDependencies(payloadInstall, configRoot, apply, process.platform, components, skillsOnly ? plan.selected : undefined)));
    if (!skillsOnly && results.every((r) => !r.blockers.length && !r.failures.length)) results.push(await timed(() => deployLocalPayload(payloadInstall, configRoot, apply)));
  }

  // A missing required payload source (blocker) or a copy failure is a hard
  // failure, not a silent success — `ok` requires both lists empty.
  const blockers = results.flatMap((r) => r.blockers);
  const failures = results.flatMap((r) => r.failures);
  const ok = blockers.length === 0 && failures.length === 0;
  const skillsCopied = skillsResult.copied;
  const runtimeCopied = results.find((r) => r.what === "runtime")?.copied ?? 0;
  const skillConflicts = skillsResult?.conflicts ?? [];

  const notes = results.flatMap((r) => r.warnings ?? []);
  if (skillConflicts.length > 0) {
    notes.push(`⚠️ ${skillConflicts.length} skill(s) NOT deployed — case-insensitive name collision with pre-existing skills (see skillConflicts). SURFACE THIS TO THE USER: their dirs were left untouched, and the colliding LifeOS skills are not installed until resolved.`);
  }
  if (!apply) notes.push("dry-run — re-run with --apply to deploy (a blocked source fails the run in both modes)");

  console.log(JSON.stringify({
    ok,
    dryRun: !apply,
    configRoot,
    configDir,
    payloadInstall,
    skillsDst: join(configRoot, "skills"),
    runtimeDst: join(configRoot, "LIFEOS"),
    skillsCopied,
    runtimeCopied,
    core: plan.core,
    closure: plan.closure,
    selected: plan.selected,
    placed: placedSkills(configRoot),
    available: plan.available,
    skillConflicts,
    blockers,
    failures,
    planMs,
    results,
    note: notes.length > 0 ? notes.join(" | ") : undefined,
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

// Guarded like Services.ts: OverlaySystem imports deployNestedDependencies() so
// the update path installs nested manifests too (public issue #1873,
// @GRyndStone) — an unguarded main() would run a full deploy on import.
if (import.meta.main) await main();
