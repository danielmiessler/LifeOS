#!/usr/bin/env bun
/**
 * InstallSettings — Setup step 4's settings placement, as a deterministic tool.
 * Places the payload's `install/settings.system.json` into the harness
 * `settings.json` with the one transform the copy-by-hand step kept getting
 * wrong: **`env` values are expanded at write time** (`$HOME`/`${HOME}`/`~` →
 * the real home, and a leading `$HOME/.claude` → the actual config root, so
 * `--config-root` moves LIFEOS_DIR with the settings). The harness injects env values verbatim with NO shell
 * expansion (LifeOS#1404/#1451) — a literal `"$HOME/..."` value creates a real
 * `$HOME/` directory on disk that silently captures runtime state. Command
 * strings (hooks, statusLine) are shell-evaluated and ship untouched.
 *
 * It places no CLAUDE.md (retired 2026-11-08, Release ISA ISC-48): the `lifeos` launcher
 * loads the startup files through LIFEOS/TOOLS/StartupContext.ts, so a fresh install has the
 * same startup structure as the private one. A CLAUDE.md the user already has is never touched.
 *
 * Semantics match the sibling installers (DeployCore/InstallHooks):
 *   - settings.json absent → write the expanded template whole.
 *   - settings.json present → additive merge: only ABSENT top-level keys and
 *     ABSENT env keys are added (expanded). The public permission policy also revokes retired pre-approvals.
 *     `permissions.deny` and `permissions.ask` are merged rule by rule, add-only:
 *     a shipped rule the file lacks is appended, a user rule is never removed
 *     (public issue #2516, @drpaulobernardy). Without this, any install that had
 *     ever approved a command kept none of the shipped deny rules, the .env
 *     fence included, and the report said nothing.
 *   - A config root other than ~/.claude gets the shipped permission rules and
 *     autoMode prose rebased onto it, so the .env and root guards name the real
 *     root (GHSA-9mrq-6fc8-fmc7, @jdrolls). The default root is unchanged. An
 *     existing autoMode is healed add-only (env-expand healAutoModeRoot): each
 *     line naming ~/.claude that is owed one gets its real-root twin appended,
 *     and nothing the file holds is removed or edited.
 *   - The root is resolved to an absolute path first (a relative `alt` would
 *     otherwise become `Read(/alt/.env)`), and a root that is home, above home or
 *     `/` is refused: it would widen `Edit(~/.claude/**)` to `Edit(~/**)`.
 *   - Dry-run by default; `--apply` mutates; backup before every write.
 *   - REFUSES the author's live source tree (`--allow-dev` to override).
 *
 * Usage:
 *   bun InstallSettings.ts [--config-root <dir>] [--skill-root <dir>] [--apply] [--allow-dev]
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { refuseDevInstallWrites } from "./InstallEngine";
import {
  assertInstallerPath, autoModeRootGaps, copyInstallerFile, defaultRootRefs, expandSettingsEnv, expandLeadingHome,
  healAutoModeRoot, isDefaultConfigRoot, permissionRootMapper, rebaseSettingsRoot, unsafeConfigRootReason, writeInstallerFile, type AutoModeHeal,
} from "./lib/env-expand";
import { hardenSettingsPermissions, permissionChanges } from "./lib/public-permissions";

export { expandLeadingHome };

class InvariantViolation extends Error { constructor(m: string) { super(`invariant violated: ${m}`); this.name = "InvariantViolation"; } }
function invariant(cond: unknown, msg: string): asserts cond { if (!cond) throw new InvariantViolation(msg); }

/** Append each template rule the current list lacks; never remove or reorder a current rule. */
function mergeRulesAddOnly(current: Record<string, unknown>, template: Record<string, unknown>, key: "deny" | "ask"): void {
  const tpl = (template.permissions as Record<string, unknown> | undefined)?.[key];
  if (!Array.isArray(tpl) || tpl.length === 0) return;
  const perms = (current.permissions && typeof current.permissions === "object" ? current.permissions : (current.permissions = {})) as Record<string, unknown>;
  const have = Array.isArray(perms[key]) ? (perms[key] as unknown[]) : [];
  const seen = new Set(have);
  const added = tpl.filter((r): r is string => typeof r === "string" && !seen.has(r));
  if (added.length) perms[key] = [...have, ...added];
}

interface Args { configRoot: string; skillRoot: string; apply: boolean; allowDev: boolean; }

function parseArgs(): Args {
  const a = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = a.indexOf(flag);
    return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
  };
  const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
  // Absolute before anything is rebased onto it: a relative root has no fixed meaning in a permission rule.
  const rawRoot = get("--config-root") || process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  return {
    configRoot: resolve(expandLeadingHome(rawRoot, home)),
    skillRoot: get("--skill-root") || join(import.meta.dir, ".."),
    apply: a.includes("--apply"),
    allowDev: a.includes("--allow-dev"),
  };
}

const args = parseArgs();
const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
const templatePath = join(args.skillRoot, "install", "settings.system.json");
const targetPath = join(args.configRoot, "settings.json");

const unsafeRoot = unsafeConfigRootReason(home, args.configRoot);
if (unsafeRoot) {
  console.log(JSON.stringify({ ok: false, error: unsafeRoot }, null, 2));
  process.exit(1);
}
refuseDevInstallWrites(args.configRoot, [targetPath], args.allowDev);
assertInstallerPath(targetPath, args.configRoot);
if (!existsSync(templatePath)) {
  console.log(JSON.stringify({ ok: false, error: `payload settings.system.json not found at ${templatePath}` }, null, 2));
  process.exit(1);
}

const template = JSON.parse(readFileSync(templatePath, "utf8")) as Record<string, unknown>;
// The autoMode lines LifeOS ships, before rebasing: the heal tells them apart from lines the user wrote.
const shippedAutoMode: unknown = structuredClone(template.autoMode);
const mapRule = permissionRootMapper(home, args.configRoot);
const dataRoot = process.env.LIFEOS_CONFIG_DIR ? resolve(expandLeadingHome(process.env.LIFEOS_CONFIG_DIR, home)) : undefined;
const homePrefix = resolve(home) + "/";
const sandboxDataHome = dataRoot?.startsWith(homePrefix) ? `~/${dataRoot.slice(homePrefix.length)}` : dataRoot;
const policy = { mapRule, sandboxDataHome };
const templateChanges = hardenSettingsPermissions(template);
const expandedCount = expandSettingsEnv(template, home, args.configRoot);
const rebasedCount = rebaseSettingsRoot(template, home, args.configRoot);
// A relocated install must not be written with a guard that still names ~/.claude: that rule matches nothing.
const staleRootRefs = defaultRootRefs(template, home, args.configRoot);
invariant(isDefaultConfigRoot(home, args.configRoot) || staleRootRefs.length === 0,
  `template rules still name ~/.claude after rebasing onto ${args.configRoot}: ${staleRootRefs.slice(0, 3).join(", ")}`);
if (sandboxDataHome) hardenSettingsPermissions(template, policy);

const report: Record<string, unknown> = { ok: true, apply: args.apply, target: targetPath, envValuesExpanded: expandedCount, permissionRulesRebased: rebasedCount };

if (!existsSync(targetPath)) {
  report.mode = "create";
  report.topLevelKeys = Object.keys(template).length;
  report.permissionChanges = [
    ...templateChanges.filter(({ action }) => action === "removed"),
    ...permissionChanges({}, template.permissions as Record<string, unknown>),
  ];
  // Atomic — never leave a half-written settings.json (public PR #1643, @elhoim)
  if (args.apply) writeInstallerFile(targetPath, JSON.stringify(template, null, 2) + "\n", args.configRoot);
} else {
  const current = JSON.parse(readFileSync(targetPath, "utf8")) as Record<string, unknown>;
  const originalPermissions = structuredClone(current.permissions ?? {}) as Record<string, unknown>;
  const originalSandbox = structuredClone(current.sandbox);
  const addedKeys: string[] = [];
  for (const [k, v] of Object.entries(template)) {
    if (k === "env") continue;               // handled per-key below
    if (!(k in current)) { current[k] = v; addedKeys.push(k); }
  }
  hardenSettingsPermissions(current, { ...policy, preserveAllow: true });
  const curEnv = (current.env && typeof current.env === "object" ? current.env : (current.env = {})) as Record<string, unknown>;
  const tplEnv = (template.env || {}) as Record<string, unknown>;
  const addedEnv: string[] = [];
  for (const [k, v] of Object.entries(tplEnv)) {
    if (!(k in curEnv)) { curEnv[k] = v; addedEnv.push(k); }
  }
  mergeRulesAddOnly(current, template, "deny");
  mergeRulesAddOnly(current, template, "ask");
  // An autoMode the file already had kept naming only ~/.claude on a relocated root (GHSA-9mrq).
  // One this merge just added is the rebased template, already whole.
  const healed: AutoModeHeal = addedKeys.includes("autoMode")
    ? { added: [], staleTrust: [] }
    : healAutoModeRoot(current, shippedAutoMode, home, args.configRoot);
  const gaps = autoModeRootGaps(current, shippedAutoMode, home, args.configRoot);
  invariant(gaps.length === 0, `autoMode still names only ~/.claude after healing onto ${args.configRoot}: ${gaps.slice(0, 3).join(", ")}`);
  report.mode = "merge";
  const changes = permissionChanges(originalPermissions, current.permissions as Record<string, unknown>);
  report.permissionChanges = changes;
  const removed = changes.filter(({ action }) => action === "removed").map(({ rule }) => rule);
  if (removed.length) report.revokedAllowEntries = removed;
  report.addedKeys = addedKeys;
  report.addedEnv = addedEnv;
  report.addedDeny = changes.filter(({ action, bucket }) => action === "added" && bucket === "deny").length;
  report.addedAsk = changes.filter(({ action, bucket }) => action === "added" && bucket === "ask").length;
  if (healed.added.length) report.autoModeRootLinesAdded = healed.added;
  if (healed.staleTrust.length) {
    report.autoModeStaleTrust = healed.staleTrust;
    report.autoModeStaleTrustNote = `autoMode still grants trust to ~/.claude, which is not this install's root (${args.configRoot}). Left unchanged: ask the user whether to remove these lines.`;
  }
  if (args.apply && (addedKeys.length || addedEnv.length || changes.length || healed.added.length || !isDeepStrictEqual(originalSandbox, current.sandbox))) {
    copyInstallerFile(targetPath, targetPath + ".backup-" + new Date().toISOString().replace(/[:.]/g, "-"), args.configRoot);
    writeInstallerFile(targetPath, JSON.stringify(current, null, 2) + "\n", args.configRoot);
  } else if (args.apply) {
    report.note = "nothing to add — no write, no backup";
  }
}

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
