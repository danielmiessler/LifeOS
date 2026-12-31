#!/usr/bin/env bun

/**
 * @version 1.0.3.21
 * Deep-merges a system settings JSON value with a user overlay.
 * Objects merge recursively while preserving system key order.
 * New user-only object keys are appended after system keys at each level.
 * Scalars and arrays replace by default, with user values winning conflicts.
 * Arrays can opt into append via { "__merge": "append", "values": [...] }.
 * Any key can be dropped from the output via { "__merge": "remove" } in the overlay.
 * Merge annotations are consumed and never emitted in the output.
 *
 * Where an annotation may stand: remove only as an object key's value, append only in place of
 * a whole array. Inside an overlay array, each element is merged on its own, so an annotation at
 * a key of an element (a hook group's `hooks` key, say) is interpreted; an element that IS an
 * annotation has no form in the grammar and fails the merge with its path. Before anything is
 * written or checked, a last guard (residualMergeKeys) refuses any output still carrying a
 * __merge key, whatever path produced it: one in settings.json makes hooks[*].hooks[*]
 * schema-invalid, and Claude Code can then reject the whole file (public issue #2497, @udeepji).
 *
 * By design, overlay hooks linger. While settings.system.json defines no hooks, the live
 * settings.json's hooks are the base and the overlay's hook groups are appended to them on every
 * merge (see carriedFromExisting). An overlay group that was merged once is part of that base
 * from then on: editing it in settings.user.json appends the edited group beside the old one, and
 * deleting it from settings.user.json leaves the old copy in place. To retire one, delete it from
 * settings.user.json and from settings.json. A remove marker cannot do it, because the merge never
 * drops an installed hook.
 */

import { readFile } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { atomicWriteText } from "../PULSE/lib/atomic-write";
import { homedir } from "node:os";
import { expandPathFrom, getClaudeDir, lifeosPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { invariant } from "./Invariant";
import { redact } from "./lib/Boundary";

/**
 * Snapshot of the last merge output, written alongside every successful
 * --output run. SettingsBackport diffs the live settings.json against THIS
 * (three-way base), not against a freshly computed merge — so source-file
 * edits that haven't been merged yet never read as "drift" and never get
 * clobbered back into the overlay.
 */
export const MERGE_SNAPSHOT_PATH = lifeosPath("MEMORY", "STATE", "settings-merge-snapshot.json");

type CliMode =
  | { kind: "output"; path: string }
  | { kind: "check"; path: string };

export type CliOptions = {
  systemPath: string;
  userPath: string;
  mode: CliMode;
  allowDenyRemoval?: boolean;
};

type Difference = {
  path: string;
  expectedType: string;
  actualType: string;
};

type AppendAnnotation = {
  __merge: "append";
  values: any[];
};

function isObjectRecord(value: any): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwnKey(value: Record<string, any>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function isAppendAnnotation(value: any): value is AppendAnnotation {
  return (
    isObjectRecord(value) &&
    value.__merge === "append" &&
    Array.isArray(value.values)
  );
}

/** `{ "__merge": "remove" }` in the overlay drops the key from the output, the system layer's value included. */
export function isRemoveAnnotation(value: any): boolean {
  return isObjectRecord(value) && value.__merge === "remove" && Object.keys(value).length === 1;
}

function hasInvalidMergeAnnotation(value: any): boolean {
  return isObjectRecord(value) && hasOwnKey(value, "__merge") && !isAppendAnnotation(value) && !isRemoveAnnotation(value);
}

function cloneJsonValue(value: any): any {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item));
  }

  if (isObjectRecord(value)) {
    const clone: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      clone[key] = cloneJsonValue(value[key]);
    }
    return clone;
  }

  return value;
}

export function applyArrayMerge(systemValue: any, userValue: AppendAnnotation): any[] {
  if (systemValue === undefined) {
    return cloneJsonValue(userValue.values);
  }

  if (Array.isArray(systemValue)) {
    // An appended value the system layer already carries adds nothing; keep only the first copy.
    const seen = new Set(systemValue.map((item) => JSON.stringify(item)));
    const added = userValue.values.filter((item) => {
      const key = JSON.stringify(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return [...cloneJsonValue(systemValue), ...cloneJsonValue(added)];
  }

  throw new Error(
    '__merge: "append" requires the system value to be an array or absent',
  );
}

/**
 * Permission-array overlay guard (public issue #1527, @vichong).
 *
 * Arrays replace wholesale by design, but a scaffolded overlay carrying a literal
 * empty array — `"deny": []` — silently erased the entire system denylist, turning
 * the security layer off from install day with no signal. For the three permission
 * arrays only: an EMPTY user array is treated as "no opinion" (system list kept),
 * and any omitted system deny rule requires an explicit override. Compare
 * membership because a same-length replacement can still remove a rule.
 */
export function guardPermissionOverlays(system: any, user: any, merged: any, allowDenyRemoval = false): string[] {
  const warnings: string[] = [];
  const systemPerms = validatePermissionFields(system, "system");
  const userPerms = user?.permissions;
  const mergedPerms = validatePermissionFields(merged, "merged");

  for (const arrayName of PERMISSION_ARRAYS) {
    const systemArr = systemPerms?.[arrayName];
    if (!Array.isArray(systemArr) || systemArr.length === 0) continue;
    const userArr = isObjectRecord(userPerms) ? userPerms[arrayName] : undefined;
    if (mergedPerms && Array.isArray(userArr) && userArr.length === 0) {
      mergedPerms[arrayName] = cloneJsonValue(systemArr);
      warnings.push(
        `permissions.${arrayName}: user overlay is an empty array — treated as no-opinion, kept the ${systemArr.length} system rule(s). To append instead, use { "__merge": "append", "values": [...] }.`,
      );
    }
  }

  const systemDeny = systemPerms && hasOwnKey(systemPerms, "deny") ? systemPerms.deny : [];
  const mergedDeny = mergedPerms && hasOwnKey(mergedPerms, "deny") ? mergedPerms.deny : [];
  const kept = new Set(mergedDeny);
  const removed = [...new Set(systemDeny)].filter((rule) => !kept.has(rule)).length;
  if (removed > 0) {
    const warning = `permissions.deny: the user overlay removes ${removed} shipped deny rule(s)`;
    if (!allowDenyRemoval) throw new Error(`${warning}. Use --allow-deny-removal to accept this explicitly.`);
    warnings.push(warning);
  }

  return warnings;
}

/**
 * Keys the INSTALLER writes straight into the merged settings.json (InstallHooks, the statusline
 * and spinner deployers) rather than into either source layer. The shipped settings.system.json
 * omits them on purpose, so a regeneration from system ⊕ user must carry them forward from the
 * existing output or the first SessionStart after the user creates an overlay silently removes
 * every hook (in-family audit, round 15, 7.52.0 cut). A layer that DOES define the key wins,
 * with one exception: hooks. See carriedFromExisting.
 */
export const INSTALLER_OWNED_KEYS = ["hooks", "statusLine", "spinnerVerbs", "spinnerTipsOverride"] as const;

/**
 * True when the next merge takes the live settings.json's value of installer-owned key `k` as its
 * base. That holds when settings.system.json does not define the key and, for every key but hooks,
 * the overlay does not either. hooks are additive: an overlay `hooks` adds to the installed hooks and
 * never replaces them, so the installed set stays the base even when the overlay defines hooks. One
 * overlay hook used to replace the whole installed set, security hooks included (public issues
 * #2588 @Alessandro-Improta, #2590 @dsather, #2466 @mj-deving). SettingsBackport reads this same
 * rule to leave a hand edit under such a key in settings.json, where the merge already keeps it
 * (public issues #2445 @IvanLeontev-stack, #2488 @m8ryx).
 */
export function carriedFromExisting(k: string | undefined, system: any, user: any): boolean {
  if (k === undefined || !(INSTALLER_OWNED_KEYS as readonly string[]).includes(k)) return false;
  if (isObjectRecord(system) && hasOwnKey(system, k)) return false;
  if (k === "hooks") return true;
  return !(isObjectRecord(user) && hasOwnKey(user, k));
}

/**
 * The installed hooks with the overlay's hooks added. Each overlay event's matcher groups (a plain
 * array or an append annotation) append to that event's installed groups, an identical group kept
 * once; an event the install lacks is added. Nothing installed is ever dropped: a
 * `{ "__merge": "remove" }` aimed at installed hooks is ignored and reported in `warnings`.
 */
export function mergeInstalledHooks(installed: any, overlay: any, warnings: string[] = []): any {
  if (!isObjectRecord(installed)) return mergeSettings(undefined, overlay, "$.hooks");
  const out = cloneJsonValue(installed);
  if (!isObjectRecord(overlay) || isRemoveAnnotation(overlay)) {
    warnings.push(`hooks: the overlay's hooks is not an object of events (${isRemoveAnnotation(overlay) ? "a remove marker" : typeof overlay}), so it was ignored and the installed hooks kept. An overlay can add hooks, never drop installed ones.`);
    return out;
  }
  if (hasOwnKey(overlay, "__merge")) {
    throw new Error('hooks in the overlay must be an object of events; a __merge annotation belongs on one event\'s array');
  }
  for (const event of Object.keys(overlay)) {
    const value = overlay[event];
    if (isRemoveAnnotation(value)) {
      if (hasOwnKey(installed, event)) {
        warnings.push(`hooks.${event}: { "__merge": "remove" } cannot drop installed hooks, so they were kept. Remove an installed hook from settings.json itself.`);
      }
      continue;
    }
    const added = mergeSettings(undefined, value, `$.hooks.${event}`);
    if (!Array.isArray(added)) {
      throw new Error(`hooks.${event} in the overlay must be an array of matcher groups or an append annotation`);
    }
    const base = Array.isArray(out[event]) ? out[event] : [];
    out[event] = applyArrayMerge(base, { __merge: "append", values: added });
  }
  return out;
}

/** Installed hook groups (as "Event: group") that `merged` no longer carries. Empty when nothing installed was lost. */
export function lostInstalledHooks(installed: any, merged: any): string[] {
  if (!isObjectRecord(installed)) return [];
  const lost: string[] = [];
  for (const event of Object.keys(installed)) {
    const groups = Array.isArray(installed[event]) ? installed[event] : [];
    const kept = isObjectRecord(merged) && Array.isArray(merged[event]) ? merged[event] : [];
    for (const group of groups) {
      if (!kept.some((g: any) => deepEqual(g, group))) lost.push(`${event}: ${JSON.stringify(group)}`);
    }
  }
  return lost;
}

/**
 * system ⊕ user, with each installer-owned key that carriedFromExisting names taken from `existing`
 * (hooks: the existing hooks plus the overlay's). Notes about overlay input that was ignored go to
 * `warnings`.
 */
export function mergeSettingsPreserving(system: any, user: any, existing: any, warnings: string[] = []): any {
  if (!isObjectRecord(system)) throw new Error("system settings must be a JSON object");
  if (!isObjectRecord(user)) throw new Error("user settings must be a JSON object");
  const merged = mergeSettings(system, user);
  if (!isObjectRecord(existing)) return merged;
  for (const k of INSTALLER_OWNED_KEYS) {
    if (!hasOwnKey(existing, k) || !carriedFromExisting(k, system, user)) continue;
    const overlayDefines = isObjectRecord(user) && hasOwnKey(user, k);
    merged[k] = overlayDefines ? mergeInstalledHooks(existing[k], user[k], warnings) : cloneJsonValue(existing[k]);
  }
  return merged;
}

/**
 * An overlay array's elements, each merged on its own so an annotation at a key inside one is
 * consumed. An element that is itself an annotation has no form in the grammar (remove drops an
 * object key, append stands in for a whole array), so it is refused with its path, never copied
 * through (public issue #2497).
 */
function mergeArrayItems(items: any[], at: string): any[] {
  return items.map((item, index) => {
    const itemPath = `${at}[${index}]`;
    if (isObjectRecord(item) && hasOwnKey(item, "__merge")) {
      throw new Error(
        `${itemPath}: a __merge annotation cannot be an array element. { "__merge": "remove" } drops an object key and { "__merge": "append", "values": [...] } stands in for a whole array; neither has an element form. To add hooks, list matcher groups; an installed hook is removed from settings.json itself, never through the overlay (public issue #2497).`,
      );
    }
    return mergeSettings(undefined, item, itemPath);
  });
}

/** system ⊕ user. `at` is the overlay path of `user`, used in error messages only. */
export function mergeSettings(system: any, user: any, at = "$"): any {
  if (isAppendAnnotation(user)) {
    return applyArrayMerge(system, { __merge: "append", values: mergeArrayItems(user.values, `${at}.values`) });
  }

  if (hasInvalidMergeAnnotation(user)) {
    throw new Error(
      `${at}: __merge annotations must use { "__merge": "append", "values": [...] } or { "__merge": "remove" }`,
    );
  }

  // The key loops below skip a remove marker before recursing, so one that arrives here stands
  // where no key can be dropped (the overlay's top level). Copying it would emit "__merge".
  if (isRemoveAnnotation(user)) {
    throw new Error(`${at}: { "__merge": "remove" } works only as an object key's value, where it drops that key`);
  }

  if (isObjectRecord(system) && isObjectRecord(user)) {
    const merged: Record<string, any> = {};

    for (const key of Object.keys(system)) {
      if (hasOwnKey(user, key)) {
        if (isRemoveAnnotation(user[key])) continue;
        merged[key] = mergeSettings(system[key], user[key], `${at}.${key}`);
      } else {
        merged[key] = cloneJsonValue(system[key]);
      }
    }

    for (const key of Object.keys(user)) {
      if (isRemoveAnnotation(user[key])) continue;
      if (!hasOwnKey(system, key)) {
        merged[key] = mergeSettings(undefined, user[key], `${at}.${key}`);
      }
    }

    return merged;
  }

  // An overlay-only object (or one replacing a scalar/array) still runs the key loop, so nested
  // append/remove annotations are consumed, never emitted raw. public issue #2307
  if (isObjectRecord(user)) return mergeSettings({}, user, at);

  // Arrays replace, but each element is walked so annotations inside it are consumed or refused.
  if (Array.isArray(user)) return mergeArrayItems(user, at);

  return cloneJsonValue(user);
}

/**
 * The path of every object in `value` that carries a __merge key, at any depth. The last guard
 * before settings.json is written or checked: it must come back empty whatever the inputs held,
 * the carried installer-owned keys from the old settings.json included (public issue #2497).
 */
export function residualMergeKeys(value: any, at = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => residualMergeKeys(item, `${at}[${index}]`));
  if (!isObjectRecord(value)) return [];
  const found: string[] = [];
  for (const key of Object.keys(value)) {
    if (key === "__merge") found.push(at);
    found.push(...residualMergeKeys(value[key], `${at}.${key}`));
  }
  return found;
}

/**
 * Expand a LEADING $HOME / ${HOME} / ~ token in a string to the real home dir.
 * Only the prefix is expanded, and only when the token is a whole path segment
 * ($HOMEFOO is left untouched). Returns the string unchanged if no match.
 */
function expandLeadingHome(value: string, home: string): string {
  if (value === "${HOME}") return home;
  if (value.startsWith("${HOME}/")) return home + value.slice("${HOME}".length);
  if (value === "$HOME") return home;
  if (value.startsWith("$HOME/")) return home + value.slice("$HOME".length);
  if (value === "~") return home;
  if (value.startsWith("~/")) return home + value.slice(1);
  return value;
}

/**
 * Expand leading $HOME/${HOME}/~ references in settings `env` values to the real
 * home directory, in place. The Claude Code harness sets `env` values verbatim —
 * it does NOT expand shell variables — so a shipped value like
 * "$HOME/.claude/LIFEOS" would be exported literally, making LIFEOS_DIR resolve
 * to the string "$HOME/…" and breaking every downstream path (worst on fresh
 * installs and Linux). Issues #1404 / #1422.
 */
export function expandEnvHomeReferences(settings: any, home: string): void {
  const env = settings?.env;
  if (!isObjectRecord(env) || !home) return;
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (typeof value === "string") {
      env[key] = expandLeadingHome(value, home);
    }
  }
}

/**
 * Relocated config root (GHSA-9mrq-6fc8-fmc7, @jdrolls). The shipped permission rules and
 * autoMode prose name the root as `~/.claude`; on an install rooted elsewhere they match
 * nothing, so the `.env` deny/ask guards, sandbox paths and root-removal guards protect the wrong
 * directory. This rebases the SYSTEM layer's rules onto the real roots, in place, before the
 * merge: a user overlay rule naming ~/.claude means that real directory and is left alone.
 * At the default root it changes nothing. Same transform as the installer's
 * skills/LifeOS/Tools/lib/env-expand.ts rebaseSettingsRoot (kept in step by
 * MergeSettings.root.test.ts); duplicated because this runs at SessionStart and must not
 * depend on where the installer skill lives. Returns how many strings changed.
 */
const DEFAULT_ROOT_TOKEN = /(^|[\s("'`=:,])(~|\$HOME|\$\{HOME\})\/\.claude(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
const PATH_RULE_TOOL = /^(?:Read|Edit|Write|Glob|Grep|NotebookEdit|NotebookRead)\(/;
const DEFAULT_DATA_HOME_TOKEN = /(^|[\s("'`=:,])~\/\.config\/LIFEOS(?=\/)/g;
export function rebaseSystemRoot(settings: any, home: string, configRoot: string, configuredDataHome?: string): number {
  const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
  if (!home || !configRoot) return 0;
  // A relative root resolves first, so "alt" never becomes Read(/alt/.env) (GHSA-9mrq follow-up, mirrors env-expand unsafeConfigRootReason).
  const root = trim(path.resolve(configRoot)), h = trim(home);
  // A root at or above home would widen every shipped ~/.claude rule to the whole home (Edit(~/**)) or beyond: refuse it.
  if (root === "/" || root === h || h.startsWith(`${root}/`))
    throw new Error(`rebaseSystemRoot: config root "${configRoot}" is the home directory or one of its ancestors; choose a dedicated directory such as ~/.claude-alt`);
  const rel = root.startsWith(`${h}/`) ? root.slice(h.length + 1) : null;
  const dataRoot = configuredDataHome ? trim(path.resolve(expandPathFrom(configuredDataHome, h))) : `${h}/.config/LIFEOS`;
  const dataRel = dataRoot.startsWith(`${h}/`) ? dataRoot.slice(h.length + 1) : null;
  const nested = rel?.startsWith(".claude/") ? rel.slice(".claude".length) : "";
  const nestedData = dataRel?.startsWith(".config/LIFEOS/") ? dataRel.slice(".config/LIFEOS".length) : "";
  const alreadyRebased = (value: string, start: number, suffix: string): boolean =>
    suffix !== "" && value.startsWith(suffix, start) && /^(?:$|[/\s)"'`,*;:?!]|\.(?![A-Za-z0-9]))/.test(value.slice(start + suffix.length));
  const rebase = (value: string, pathRule: boolean, mapDataHome: boolean) => {
    if (mapDataHome && dataRoot !== `${h}/.config/LIFEOS`) {
      const mapped = value.replace(DEFAULT_DATA_HOME_TOKEN, (match, lead: string, start: number) => {
        if (alreadyRebased(value, start + match.length, nestedData)) return match;
        return dataRel !== null ? `${lead}~/${dataRel}` : `${lead}${pathRule ? "/" : ""}${dataRoot}`;
      });
      if (mapped !== value) return mapped;
    }
    if (rel === ".claude") return value;
    return value.replace(DEFAULT_ROOT_TOKEN, (match, lead: string, spelling: string, start: number) => {
      if (alreadyRebased(value, start + match.length, nested)) return match;
      return rel !== null ? `${lead}${spelling}/${rel}` : `${lead}${pathRule ? "/" : ""}${root}`;
    });
  };
  let n = 0;
  const walk = (list: unknown, kind: "permission" | "sandbox" | "prose") => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      if (typeof list[i] !== "string") continue;
      const next = rebase(list[i], kind === "permission" && PATH_RULE_TOOL.test(list[i]), kind !== "prose");
      if (next !== list[i]) { list[i] = next; n++; }
    }
  };
  if (isObjectRecord(settings?.permissions)) for (const k of ["allow", "deny", "ask"]) walk(settings.permissions[k], "permission");
  if (isObjectRecord(settings?.autoMode)) for (const list of Object.values(settings.autoMode)) walk(list, "prose");
  const filesystem = settings?.sandbox?.filesystem;
  if (isObjectRecord(filesystem)) for (const k of ["allowWrite", "denyWrite", "denyRead"]) walk(filesystem[k], "sandbox");
  return n;
}

/** True when this run regenerates the config root's own settings.json from its own system layer. */
export function targetsOwnRoot(options: CliOptions): boolean {
  const root = getClaudeDir();
  return path.resolve(options.mode.path) === path.resolve(root, "settings.json") &&
    path.resolve(options.systemPath) === path.resolve(root, "settings.system.json");
}

/**
 * Tool names the Claude Code harness accepts in permission rules.
 * Source: core tools always present + the deferred-tool registry surfaced via
 * ToolSearch. When the harness adds or removes a tool, update this set — a rule
 * naming a tool not in here is pruned at merge time (the harness rejects it
 * anyway with "matches no known tool"). MultiEdit was removed from the harness;
 * its absence here is deliberate and is what prunes the dead MultiEdit(...) rules.
 */
export const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "NotebookRead",
  "NotebookEdit", "TodoWrite", "Edit", "Write", "Bash", "BashOutput", "KillShell",
  "Task", "Skill", "SlashCommand", "AskUserQuestion", "Agent", "ToolSearch",
  "EnterPlanMode", "ExitPlanMode", "EnterWorktree", "ExitWorktree", "LSP",
  "Monitor", "RemoteTrigger", "PushNotification", "SendMessage",
  "ListMcpResourcesTool", "ReadMcpResourceTool",
  "TaskCreate", "TaskGet", "TaskList", "TaskStop", "TaskUpdate",
  "CronCreate", "CronDelete", "CronList", "TeamCreate", "TeamDelete",
]);

const PERMISSION_ARRAYS = ["allow", "ask", "deny"] as const;

function validatePermissionFields(settings: Record<string, any>, layer: string): Record<string, any> | undefined {
  if (!hasOwnKey(settings, "permissions")) return undefined;
  const permissions = settings.permissions;
  if (!isObjectRecord(permissions)) throw new Error(`${layer} settings: permissions must be an object`);
  for (const key of [...PERMISSION_ARRAYS, "additionalDirectories"]) {
    if (!hasOwnKey(permissions, key)) continue;
    const value = permissions[key];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new Error(`${layer} settings: permissions.${key} must be a string array`);
    }
  }
  for (const key of ["defaultMode", "disableBypassPermissionsMode"]) {
    if (hasOwnKey(permissions, key) && typeof permissions[key] !== "string") {
      throw new Error(`${layer} settings: permissions.${key} must be a string`);
    }
  }
  return permissions;
}

export type DroppedRule = { array: string; rule: string; reason: string };

/**
 * File-editing tools whose PATH rules the harness never matches. File permission
 * checks resolve against `Edit(path)` ONLY, and Edit covers every file-editing
 * tool — so `Write(/etc/**)` is dead weight next to `Edit(/etc/**)`, and dead
 * weight the CLI complains about at startup.
 *
 * Verified live, not counted: with only `Edit(~/.claude/projects/**\/memory/**)`
 * present and no Write twin, the Write tool was DENIED there; with no Write allow
 * rule present, Write to `~/.claude/` was ALLOWED (commit b68b1a5c4, 2026-07-26).
 *
 * This has been "fixed" the wrong way three times — 2026-07-16 (dropped), 07-25
 * (restored on a config-shape count), 07-27 (restored again) — each time from an
 * audit that read the settings file and saw an Edit rule without a Write twin.
 * The count is not evidence; the probe is. Pruning here is what makes the wrong
 * fix harmless no matter which source layer it lands in.
 */
const INERT_FILE_RULE_TOOLS = new Set(["Write", "MultiEdit"]);

/**
 * Returns null when the rule is valid, or a human reason when the harness would
 * reject or silently ignore it. Three rejection classes:
 *   1. mcp wildcard not in tool position — `mcp__*` is illegal; a glob is only
 *      allowed AFTER a literal `mcp__<server>__` prefix.
 *   2. Non-mcp rule naming a tool not in KNOWN_TOOL_NAMES (e.g. MultiEdit).
 *   3. `Write(path)` / `MultiEdit(path)` — a real tool, but file permissions
 *      match Edit(path) only, so the rule is inert (see INERT_FILE_RULE_TOOLS).
 *      Bare `Write` with no specifier is untouched: that is a tool-level rule
 *      and the harness does honor it.
 */
export function permissionRuleRejectionReason(rule: string): string | null {
  if (typeof rule !== "string" || rule.length === 0) {
    return "rule is not a non-empty string";
  }

  if (rule.startsWith("mcp__")) {
    const parts = rule.split("__");
    // Valid shapes: mcp__<server> (every tool from that server, per the Claude
    // Code permissions docs) or mcp__<server>__<tool-or-glob>. Either way the
    // server segment is non-empty and not itself a wildcard. The bare form used
    // to be pruned, which silently deleted deny rules (public PR #2484, @jackmaninov).
    if (parts[1].length === 0 || parts[1].includes("*")) {
      return `mcp wildcard "${rule}" is not in tool position — globs are only allowed after a literal mcp__<server>__ prefix`;
    }
    return null;
  }

  const hasSpecifier = rule.includes("(");
  const toolName = hasSpecifier ? rule.slice(0, rule.indexOf("(")) : rule;
  if (!KNOWN_TOOL_NAMES.has(toolName)) {
    return `tool "${toolName}" matches no known tool`;
  }
  if (hasSpecifier && INERT_FILE_RULE_TOOLS.has(toolName)) {
    const path = rule.slice(rule.indexOf("(") + 1, rule.lastIndexOf(")"));
    return `${toolName}(...) path rules are inert — file permissions match Edit(...) only, and Edit covers every file-editing tool (live probe, commit b68b1a5c4). Use Edit(${path}); do not "restore" a Write twin.`;
  }
  return null;
}

/**
 * Removes permission rules the harness would reject from a merged settings
 * object (mutating a clone is the caller's job — this mutates in place on the
 * passed object's permission arrays). Returns the list of dropped rules so the
 * caller can warn loudly. The merged file the harness reads is thereby always
 * free of invalid permission rules, making the "Invalid settings" startup error
 * structurally impossible regardless of what the source files contain.
 */
export function prunePermissionRules(settings: any): DroppedRule[] {
  const dropped: DroppedRule[] = [];
  const permissions = settings?.permissions;
  if (!isObjectRecord(permissions)) {
    return dropped;
  }

  for (const arrayName of PERMISSION_ARRAYS) {
    const rules = permissions[arrayName];
    if (!Array.isArray(rules)) {
      continue;
    }
    permissions[arrayName] = rules.filter((rule: any) => {
      const reason = permissionRuleRejectionReason(rule);
      if (reason !== null) {
        dropped.push({ array: arrayName, rule: String(rule), reason });
        return false;
      }
      return true;
    });
  }

  return dropped;
}

export async function parseJsonFileOrThrow(filePath: string): Promise<any> {
  let contents: string;

  try {
    contents = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(
      `Failed to read JSON file ${filePath}: ${formatErrorMessage(error)}`,
    );
  }

  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(
      `Failed to parse JSON file ${filePath}: ${formatErrorMessage(error)}`,
    );
  }
}

export function deepEqual(left: any, right: any): boolean {
  if (Object.is(left, right)) {
    return true;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false;
    }

    if (left.length !== right.length) {
      return false;
    }

    for (let index = 0; index < left.length; index += 1) {
      if (!deepEqual(left[index], right[index])) {
        return false;
      }
    }

    return true;
  }

  if (isObjectRecord(left) || isObjectRecord(right)) {
    if (!isObjectRecord(left) || !isObjectRecord(right)) {
      return false;
    }

    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }

    for (const key of leftKeys) {
      if (!hasOwnKey(right, key) || !deepEqual(left[key], right[key])) {
        return false;
      }
    }

    return true;
  }

  return false;
}

function differenceAt(path: string, expected: unknown, actual: unknown): Difference {
  const valueType = (value: unknown) => value === undefined ? "<missing>" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  return { path, expectedType: valueType(expected), actualType: valueType(actual) };
}

function propertyPath(parent: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function collectDifferences(expected: any, actual: any, currentPath = "$"): Difference[] {
  if (deepEqual(expected, actual)) {
    return [];
  }

  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return [differenceAt(currentPath, expected, actual)];
    }

    const differences: Difference[] = [];
    const length = Math.max(expected.length, actual.length);
    for (let index = 0; index < length; index += 1) {
      const itemPath = `${currentPath}[${index}]`;
      if (index >= expected.length) {
        differences.push(differenceAt(itemPath, undefined, actual[index]));
      } else if (index >= actual.length) {
        differences.push(differenceAt(itemPath, expected[index], undefined));
      } else {
        differences.push(...collectDifferences(expected[index], actual[index], itemPath));
      }
    }
    return differences;
  }

  if (isObjectRecord(expected) || isObjectRecord(actual)) {
    if (!isObjectRecord(expected) || !isObjectRecord(actual)) {
      return [differenceAt(currentPath, expected, actual)];
    }

    const differences: Difference[] = [];
    for (const key of Object.keys(expected)) {
      const keyPath = propertyPath(currentPath, key);
      if (!hasOwnKey(actual, key)) {
        differences.push(differenceAt(keyPath, expected[key], undefined));
      } else {
        differences.push(...collectDifferences(expected[key], actual[key], keyPath));
      }
    }

    for (const key of Object.keys(actual)) {
      if (!hasOwnKey(expected, key)) {
        differences.push(differenceAt(propertyPath(currentPath, key), undefined, actual[key]));
      }
    }

    return differences;
  }

  return [differenceAt(currentPath, expected, actual)];
}

function validateRoundTripOrThrow(value: any): string {
  const residual = residualMergeKeys(value);
  if (residual.length > 0) {
    throw new Error(
      `refusing to emit settings carrying ${residual.length} __merge key(s), at ${residual.slice(0, 5).join(", ")}: a merge annotation in settings.json makes it schema-invalid and Claude Code can reject the whole file (public issue #2497). Remove it from the source layer, or from settings.json itself when an earlier merge left it there.`,
    );
  }

  let serialized: string;

  try {
    serialized = JSON.stringify(value, null, 2);
  } catch (error) {
    throw new Error(`Failed to stringify merged output: ${formatErrorMessage(error)}`);
  }

  try {
    JSON.parse(JSON.stringify(value));
  } catch (error) {
    throw new Error(`Merged output failed JSON round-trip validation: ${formatErrorMessage(error)}`);
  }

  return `${serialized}\n`;
}

function formatDifferences(differences: Difference[]): string {
  return differences
    .map(
      (difference) =>
        `${redact(difference.path)}: expected ${difference.expectedType}, actual ${difference.actualType}`,
    )
    .join("\n");
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function usage(): string {
  return [
    "Usage:",
    "  bun MergeSettings.ts --system SYSTEM --user USER --output OUTPUT",
    "  bun MergeSettings.ts --system SYSTEM --user USER --check EXISTING",
    "  --allow-deny-removal explicitly permits the overlay to remove shipped deny rules.",
  ].join("\n");
}

function parseArgs(argv: string[]): CliOptions {
  let systemPath: string | undefined;
  let userPath: string | undefined;
  let outputPath: string | undefined;
  let checkPath: string | undefined;
  let allowDenyRemoval = false;

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];

    if (flag === "--system") {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --system\n${usage()}`);
      }
      systemPath = value;
      index += 1;
    } else if (flag === "--user") {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --user\n${usage()}`);
      }
      userPath = value;
      index += 1;
    } else if (flag === "--output") {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --output\n${usage()}`);
      }
      outputPath = value;
      index += 1;
    } else if (flag === "--check") {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --check\n${usage()}`);
      }
      checkPath = value;
      index += 1;
    } else if (flag === "--allow-deny-removal") {
      allowDenyRemoval = true;
    } else {
      throw new Error(`Unknown flag: ${flag}\n${usage()}`);
    }
  }

  if (systemPath === undefined) {
    throw new Error(`Missing required --system flag\n${usage()}`);
  }

  if (userPath === undefined) {
    throw new Error(`Missing required --user flag\n${usage()}`);
  }

  if (outputPath !== undefined && checkPath !== undefined) {
    throw new Error(`Use exactly one of --output or --check\n${usage()}`);
  }

  if (outputPath === undefined && checkPath === undefined) {
    throw new Error(`Missing required --output or --check flag\n${usage()}`);
  }

  return {
    systemPath,
    userPath,
    allowDenyRemoval,
    mode:
      outputPath !== undefined
        ? { kind: "output", path: outputPath }
        : { kind: "check", path: checkPath! }, // checkPath is defined here: lines above throw if both output+check are undefined
  };
}

function countObjectKeys(value: any): number {
  if (isObjectRecord(value)) {
    return Object.keys(value).length;
  }

  return 0;
}

/**
 * Before an --output run overwrites the live settings.json, run SettingsBackport so any edit made
 * to the generated file since the last merge lands in the user overlay first. Applies only when
 * the run targets the config root's own three files (the ones SettingsBackport reads); a merge
 * aimed at a scratch path or test layers is left alone. Returns a refusal message when the
 * backport fails, so the write never happens with an edit still unrecorded.
 */
export function backportBeforeOverwrite(options: CliOptions): string | null {
  if (options.mode.kind !== "output") return null;
  const root = getClaudeDir();
  const own =
    path.resolve(options.mode.path) === path.resolve(root, "settings.json") &&
    path.resolve(options.systemPath) === path.resolve(root, "settings.system.json") &&
    path.resolve(options.userPath) === path.resolve(root, "LIFEOS", "USER", "CONFIG", "settings.user.json");
  if (!own || !existsSync(options.mode.path) || !existsSync(MERGE_SNAPSHOT_PATH)) return null;
  const res = Bun.spawnSync(["bun", path.join(import.meta.dir, "SettingsBackport.ts")], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode === 0) return null;
  const why = `${res.stderr.toString()}${res.stdout.toString()}`.trim().split("\n").slice(-3).join(" | ");
  return `refusing to overwrite ${options.mode.path}: backporting its hand edits failed (exit ${res.exitCode}${why ? `: ${why}` : ""}). Run bun LIFEOS/TOOLS/SettingsBackport.ts --dry-run to see the drift.`;
}

function readTextOrNull(file: string): string | null {
  try { return readFileSync(file, "utf8"); } catch { return null; }
}

/** True when two paths name one file, symlinks followed; a path that does not resolve is compared as written. */
export function sameFile(a: string, b: string): boolean {
  const real = (p: string): string => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

/** The CLI and Replaced use the same merge. Retirement supplies the installed
 * base with only the explicitly listed hook entries already removed. */
export function renderSettings(system: any, user: any, existing: unknown, home: string, allowDenyRemoval = false) {
  const warnings: string[] = [];
  const merged = mergeSettingsPreserving(system, user, existing, warnings);
  warnings.push(...guardPermissionOverlays(system, user, merged, allowDenyRemoval));
  expandEnvHomeReferences(merged, home);
  const dropped = prunePermissionRules(merged);
  return { merged, warnings, dropped, outputJson: validateRoundTripOrThrow(merged) };
}

async function runCli(argv: string[]): Promise<number> {
  let options: CliOptions;

  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${formatErrorMessage(error)}\n`);
    return 2;
  }

  // Root-overlay footgun (public issue #1575, @dactylmedia): a user overlay at
  // <configRoot>/settings.user.json is a natural-but-wrong guess (both
  // settings.system.json and the generated settings.json live at the root),
  // and the merge reads only the canonical --user path — so a root-level copy
  // is silently inert, leaving its hooks and deny rules unapplied. Warn whenever a root-level copy exists that is
  // not the canonical file. This runs BEFORE the fresh-install no-op guard:
  // canonical-absent + root-stray-present is exactly the footgun case.
  const rootStray = path.join(getClaudeDir(), "settings.user.json");
  if (existsSync(rootStray) && path.resolve(rootStray) !== path.resolve(options.userPath)) {
    process.stderr.write(
      `⚠️  MergeSettings: ${rootStray} exists but is NOT read by the merge.\n` +
      `   The user overlay is read ONLY from the canonical path passed via --user\n` +
      `   (${options.userPath}).\n` +
      `   Move your overlay there, or its rules/hooks will never take effect.\n`,
    );
  }

  // Fresh-install guard (audit 20260702 F-001): the SessionStart maintenance hook
  // invokes this with a system+user settings layer a fresh skill-only install has not
  // established yet. If either input is absent there is nothing to merge — no-op
  // cleanly (exit 0) instead of throwing on the missing input file.
  // The no-op is for generation only. --check is a verification: with an input absent
  // nothing was compared, so it exits non-zero and says so (S093: it used to pass).
  if (!existsSync(options.systemPath) || !existsSync(options.userPath)) {
    if (options.mode.kind === "check") {
      const missing = [options.systemPath, options.userPath].filter((p) => !existsSync(p));
      process.stderr.write(`MergeSettings: cannot check ${path.resolve(options.mode.path)}: input layer absent (${missing.join(", ")}) — nothing was compared\n`);
      return 1;
    }
    process.stdout.write("MergeSettings: input(s) absent (system/user settings layer not established) — nothing to merge\n");
    return 0;
  }

  try {
    // Regenerating the live settings.json first folds any hand edit made since the last merge
    // into the user overlay, whoever triggers the run, so the overwrite can never lose it.
    // Backport before regeneration so edits made directly to settings.json survive a mid-session merge.
    const backportRefusal = backportBeforeOverwrite(options);
    if (backportRefusal) {
      process.stderr.write(`MergeSettings: ${backportRefusal}\n`);
      return 1;
    }
    const system = await parseJsonFileOrThrow(options.systemPath);
    const user = await parseJsonFileOrThrow(options.userPath);
    // A relocated install's own regeneration rebases the shipped rules onto its root, as
    // InstallSettings did, so SessionStart never puts the ~/.claude literals back (GHSA-9mrq).
    if (targetsOwnRoot(options)) rebaseSystemRoot(system, homedir(), getClaudeDir(), process.env.LIFEOS_CONFIG_DIR);
    // Both modes carry the installer-owned keys forward from the file at mode.path: --check
    // verifies what --output would write to that same file, so it must preserve them too.
    let existingOutput: unknown = null;
    if (existsSync(options.mode.path)) {
      try {
        existingOutput = await parseJsonFileOrThrow(options.mode.path);
      } catch (error) {
        throw new Error(
          `Refusing to overwrite unreadable ${path.resolve(options.mode.path)}: ${formatErrorMessage(error)}. Fix the JSON, or move the file away and merge again.`,
        );
      }
    }
    const { merged, warnings, dropped, outputJson } = renderSettings(system, user, existingOutput, homedir(), options.allowDenyRemoval);
    for (const warning of warnings) {
      process.stderr.write(`⚠️  MergeSettings: ${warning}\n`);
    }

    if (dropped.length > 0) {
      process.stderr.write(
        `⚠️  MergeSettings pruned ${dropped.length} invalid permission rule(s) the harness would reject:\n`,
      );
      for (const item of dropped) {
        process.stderr.write(`   - permissions.${item.array}: ${redact(item.rule)}  (${redact(item.reason)})\n`);
      }
      process.stderr.write(
        `   Fix these at the SOURCE (settings.system.json / settings.user.json) so the warning clears.\n`,
      );
    }

    if (options.mode.kind === "output") {
      // The installed hooks are the base whenever settings.system.json lacks hooks, so a merge that
      // would drop one is a bug in this file, never a user choice: refuse the write.
      if (carriedFromExisting("hooks", system, user) && isObjectRecord(existingOutput)) {
        const lost = lostInstalledHooks((existingOutput as Record<string, any>).hooks, merged.hooks);
        invariant(lost.length === 0, `the merge would drop ${lost.length} installed hook group(s) from ${options.mode.path}: ${lost.slice(0, 3).join("; ")}`);
      }
      // Atomic: this runs at SessionStart under a 15s hook timeout, so a kill
      // mid-write must not leave settings.json truncated — that drops every
      // hook, permission rule and env var on the next launch.
      // public PR #1643, @elhoim
      // An output that already holds these bytes is left alone. Every session start runs this merge, and rewriting
      // an unchanged settings.json made Claude Code reload settings and fire ConfigChange in every open session
      // (2026-11-21).
      try {
        if (readTextOrNull(options.mode.path) !== outputJson) atomicWriteText(options.mode.path, outputJson);
      } catch (error) {
        throw new Error(
          `Failed to write merged settings to ${options.mode.path}: ${formatErrorMessage(error)}`,
        );
      }

      // Record the merge base for SettingsBackport's three-way diff.
      // Best-effort: a failed snapshot write must never fail the merge itself
      // (backport skips safely when the snapshot is missing/stale).
      // Only when the output IS the config root's settings.json: a merge aimed at a scratch path
      // (a release-gate probe, a dry run) must not plant a snapshot anywhere, least of all inside
      // a payload under test (in-family audit, round 16, 7.52.0 cut).
      // Compared with symlinks followed: a SubRouter slot's config root holds settings.json as a link to the install's,
      // and a merge run from a slot session left the snapshot stale, so the next start backported the same drift again.
      if (sameFile(options.mode.path, path.join(getClaudeDir(), "settings.json"))) {
        try {
          if (readTextOrNull(MERGE_SNAPSHOT_PATH) !== outputJson) atomicWriteText(MERGE_SNAPSHOT_PATH, outputJson);
        } catch {
          process.stderr.write(`⚠️  could not write merge snapshot to ${MERGE_SNAPSHOT_PATH}\n`);
        }
      }

      process.stdout.write(
        `Merged ${countObjectKeys(system)} system keys + ${countObjectKeys(user)} user overlays into ${path.resolve(options.mode.path)}\n`,
      );
      return 0;
    }

    const existing = await parseJsonFileOrThrow(options.mode.path);
    if (deepEqual(merged, existing)) {
      process.stdout.write(`no differences: ${path.resolve(options.mode.path)}\n`);
      return 0;
    }

    const differences = collectDifferences(merged, existing);
    process.stdout.write(`${formatDifferences(differences)}\n`);
    return 1;
  } catch (error) {
    process.stderr.write(`${formatErrorMessage(error)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runCli(Bun.argv.slice(2));
  process.exit(exitCode);
}
