#!/usr/bin/env bun
/**
 * InstallAll — the one deterministic command that brings LifeOS up on this machine: the whole
 * mechanical half of Setup (fresh) or Update (existing install), ending with the core background
 * services running and Pulse serving.
 *
 *   bun Tools/InstallAll.ts                      # plan only: prints every step, changes nothing
 *   bun Tools/InstallAll.ts --yes                # the single consent: run the chain
 *   bun Tools/InstallAll.ts --yes --json         # same, one JSON report on stdout
 *   bun Tools/InstallAll.ts --apply              # same as --yes (every sibling tool takes --apply)
 *
 * Flags: --components <csv>        enhancement components for DeployComponents (default: Setup.md step 7's documented set;
 *                                  `automode` deploys only when named here)
 *        --decline-services <csv>  core services the user said no to (recorded in USER/CONFIG/services.json)
 *        --no-hooks                skip InstallHooks (a harness without hooks, or the user declined)
 *        --mode fresh|upgrade      force the chain (default: upgrade when an install is already present)
 *        --skills all|core|<csv>    place all skills, Core, or Core plus named skills (default: core)
 *        --config-root <dir>  --skill-root <dir>  --allow-dev
 *
 * Fresh:   InstallSettings, DeployCore, ScaffoldUser, LinkUser, InstallHooks, DeployComponents, RenderIdentity,
 *          CortexGenesis (`CortexLedger.ts genesis --if-empty`), Migrate, core services.
 * Upgrade: Migrate --mark-from (records the pre-upgrade VERSION before the overlay rewrites it), OverlaySystem,
 *          InstallHooks (only where hooks are already wired), ScaffoldUser, LinkUser, the statusline refresher, DeployComponents (only
 *          with --components), RenderIdentity, Migrate, RootManifest (DeployCore.refreshRootManifest), PushGuard (installPushGuard below), core services (which restarts Pulse on the
 *          new code).
 * Both chains then append USER_DATA ignore rules a newer release added (UserDataIgnores) and, before the first settings
 * merge, seed the user's own settings.json keys into the overlay and run MergeSettings once (SettingsLayers).
 * Migrate runs the USER-tree migrations newer than the install's from-version (installer ISA ISC-28), so Doctor, which the
 * Update intent runs after this command, always sees a migrated tree.
 * Core services are the Services.ts registry rows with optIn:false, installed with `Services.ts install --yes`, minus any
 * the user declined now or earlier (`_declined` in services.json). Each one must be loaded afterwards, or, for a row whose
 * work runs as a Workflow definition on macOS (status's `workflow`), have that definition switched on; Pulse must answer.
 *
 * It is the same chain the release boot runs, so the gate tests the path a user takes. Every child is a sibling tool
 * that is idempotent on its own, so a second run changes nothing. It stops at the first failing step. RenderIdentity fills
 * what the config already knows (version, zone, voice) and leaves scaffold names as tokens; the Interview hand-off runs it
 * again with --strict once the names are real. The TELOS interview and the launch alias stay in the agentic Setup.
 *
 * A plan (no --yes/--apply) reports ok:false: nothing was installed, and a caller reading only ok must never take a plan
 * for an install (installer ISA ISC-24).
 *
 * Imports stay inside the skill: this runs from the download directory before ../../../LIFEOS exists.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { refreshRootManifest } from "./DeployCore";
import { refuseDevInstallWrites, USER_DATA_UPGRADE_RULES } from "./InstallEngine";
import { claudeDirFor } from "./lib/claude-dir";
import { CONSENT_ONLY_COMPONENTS, DOCUMENTED_OPTIONAL_COMPONENTS, recordDeclinedServices } from "./DeployComponents";
import { hookRegistrationKeys } from "./InstallHooks";
import { assertInstallerPath, copyInstallerFile, expandSettingsEnv, expandLeadingHome, installerStat, permissionRootMapper, rebaseSettingsRoot, unsafeConfigRootReason, writeInstallerFile } from "./lib/env-expand";

import { EXEC_ALLOW_ENTRY } from "./lib/exec-allow";
import { hardenSettingsPermissions, permissionChanges, type PermissionChange } from "./lib/public-permissions";

class InvariantViolation extends Error { constructor(m: string) { super(`invariant violated: ${m}`); this.name = "InvariantViolation"; } }
function invariant(cond: unknown, msg: string): asserts cond { if (!cond) throw new InvariantViolation(msg); }

// ── the push guard (public issue #2425, @udeepji) ─────────────────────

export type PushGuardAction = "installed" | "refreshed" | "current" | "planned" | "foreign" | "skipped" | "failed";
export interface PushGuardTree { tree: string; action: PushGuardAction; hook?: string; detail?: string }

const PRE_PUSH_MARKER = "lifeos-pre-push";
const DEFAULT_PREPUSH_TOOL = "$HOME/.claude/LIFEOS/TOOLS/githooks/PrePush.ts";

/**
 * Install the git pre-push guard that replaced 7.x's PublicPushGate into each private LifeOS tree that is its own git
 * repository: the config root and the USER data repo behind LIFEOS/USER. 8.x moved push protection into git, and the
 * upgrade chain never laid the hook down, so an upgraded install that keeps its config root in git had no push guard
 * at all. Only pre-push: the pre-commit guard refuses every commit without gitleaks and every rendered tree (#2424),
 * so it stays the explicit `Secrets.ts install-hook` step that Doctor's git-hooks check names.
 *
 * Never destructive. A tree inside a larger repository, a tree whose hooks are redirected by core.hooksPath, and a
 * pre-push hook that is not the LifeOS guard are each left alone and reported. A LifeOS guard that differs is backed
 * up beside itself before it is refreshed. A relocated config root gets the checker path rendered to where it lives.
 */
export function installPushGuard(configRoot: string, apply: boolean, home: string = homedir()): PushGuardTree[] {
  const src = join(configRoot, "LIFEOS", "TOOLS", "githooks", "pre-push");
  if (!existsSync(src)) return [{ tree: configRoot, action: "skipped", detail: `no guard source at ${src}` }];
  let body = readFileSync(src, "utf8");
  // The default root is the empty-environment answer of the installer's resolver: <home>/.claude.
  if (resolve(configRoot) !== resolve(claudeDirFor({}, home))) {
    const assignment = 'tool="${LIFEOS_PREPUSH_TOOL:-' + DEFAULT_PREPUSH_TOOL + '}"';
    if (!body.includes(assignment)) return [{ tree: configRoot, action: "failed", detail: "guard source is missing its checker assignment" }];
    const checker = join(configRoot, "LIFEOS", "TOOLS", "githooks", "PrePush.ts");
    const quoted = "'" + checker.replaceAll("'", "'\\''") + "'";
    body = body.replace(assignment, () => `tool=${quoted}\n` + 'tool="${LIFEOS_PREPUSH_TOOL:-$tool}"');
  }
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"]) delete gitEnv[name];
  const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, ...a], { env: gitEnv, encoding: "utf8", timeout: 20_000 });
  const real = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } };

  const candidates = [configRoot, join(configRoot, "LIFEOS", "USER")].map(real).filter((p): p is string => p !== null);
  const out: PushGuardTree[] = [];
  for (const tree of [...new Set(candidates)]) {
    const top = git(tree, "rev-parse", "--show-toplevel");
    if (top.status !== 0) { out.push({ tree, action: "skipped", detail: "not a git repository" }); continue; }
    if (real(top.stdout.trim()) !== tree) { out.push({ tree, action: "skipped", detail: `inside the larger repository ${top.stdout.trim()}, whose pushes this guard does not own` }); continue; }
    const hooksPath = git(tree, "config", "--get", "core.hooksPath");
    if (hooksPath.status === 0 && hooksPath.stdout.trim()) { out.push({ tree, action: "skipped", detail: `core.hooksPath is ${hooksPath.stdout.trim()}; install the guard there by hand (Doctor git-hooks names the source)` }); continue; }
    const rel = git(tree, "rev-parse", "--git-path", "hooks");
    if (rel.status !== 0 || !rel.stdout.trim()) { out.push({ tree, action: "failed", detail: "git could not report the hooks directory" }); continue; }
    const hook = join(resolve(tree, rel.stdout.trim()), "pre-push");
    try {
      const common = git(tree, "rev-parse", "--git-common-dir");
      const gitDir = resolve(tree, common.stdout.trim());
      if (common.status !== 0 || !common.stdout.trim() || !installerStat(gitDir)?.isDirectory() || dirname(hook) !== join(gitDir, "hooks")) {
        throw new Error("git hooks directory is outside the repository's Git directory or is redirected");
      }
      assertInstallerPath(hook, gitDir);
      const prior = installerStat(hook);
      if (prior && !prior.isFile()) throw new Error(`expected a regular hook at ${hook}`);
      const existing = prior ? readFileSync(hook, "utf8") : null;
      if (existing !== null && !existing.includes(PRE_PUSH_MARKER)) { out.push({ tree, hook, action: "foreign", detail: "a pre-push hook that is not the LifeOS guard is in place; left untouched" }); continue; }
      if (existing === body && (prior!.mode & 0o111)) { out.push({ tree, hook, action: "current" }); continue; }
      if (!apply) { out.push({ tree, hook, action: "planned" }); continue; }
      invariant(body.includes(PRE_PUSH_MARKER), "the pre-push guard written carries its marker");
      if (existing !== null) copyInstallerFile(hook, `${hook}.lifeos-bak-${new Date().toISOString().replace(/[:.]/g, "-")}`, gitDir);
      writeInstallerFile(hook, body, gitDir, 0o755);
      out.push({ tree, hook, action: existing === null ? "installed" : "refreshed" });
    } catch (e) {
      out.push({ tree, hook, action: "failed", detail: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

// ── the settings layers (public issues #2759 @ptsnac, #2775 @AmanzioJW) ──

/** Keys the installer writes into settings.json itself; MergeSettings carries them from the live file (its INSTALLER_OWNED_KEYS). */
const INSTALLER_OWNED_SETTINGS = ["hooks", "statusLine", "spinnerVerbs", "spinnerTipsOverride"];
/** A top-level key that grants, withholds or bypasses trust. Never seeded: the overlay wins conflicts in every later merge. */
const TRUST_KEY = /[Pp]ermission|[Aa]utoMode|[Hh]ook|[Ss]andbox|[Hh]elper|[Mm]cp|[Cc]redential|[Ll]ogin|[Dd]angerous|[Bb]ypass|[Aa]llow|[Tt]rust|^env$|[Aa]piKey|[Aa]uth(?![a-z])/;

const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The user's own top-level keys in the live settings.json that the first merge would drop. Until a merge snapshot
 * exists, MergeSettings rebuilds settings.json from settings.system.json and the overlay alone and SettingsBackport
 * skips, so a key the user had before LifeOS (enabledPlugins, model, attribution) was lost on the first merge:
 * enabledPlugins came back as the shipped {}. Preferences that differ from the system defaults are migrated
 * when the overlay does not already specify them. Trust-bearing values have explicit migration rules below.
 */
export function userOwnedSettings(live: Record<string, unknown>, system: Record<string, unknown>, overlay: Record<string, unknown>): string[] {
  return Object.keys(live).filter((k) => !INSTALLER_OWNED_SETTINGS.includes(k) && !TRUST_KEY.test(k)
    && !(k in overlay) && !isDeepStrictEqual(live[k], system[k])
    && !JSON.stringify(live[k] ?? null).includes('"command"'));
}

const readJsonObject = (p: string): Record<string, unknown> => {
  const v: unknown = JSON.parse(readFileSync(p, "utf8"));
  if (!plainObject(v)) throw new Error(`${p} is not a JSON object`);
  return v;
};

const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
const object = (v: unknown): Record<string, unknown> => plainObject(v) ? v : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const restrictions = ["deny", "ask"] as const;
const promptSettings = ["skipDangerousModePermissionPrompt", "skipAutoPermissionPrompt"] as const;
const carriedKeys = ["allowManagedHooksOnly", "allowManagedPermissionRulesOnly"] as const;
const carriedPermissionKeys = ["defaultMode", "disableBypassPermissionsMode"] as const;
const adoptableAllow = (rule: unknown): rule is string => typeof rule === "string" && !EXEC_ALLOW_ENTRY.test(rule);
const appendedValues = (v: unknown): unknown[] => object(v).__merge === "append" ? list(object(v).values) : list(v);

function adoptRuleList(live: unknown[], system: unknown, overlay: Record<string, unknown>, key: string, preserveReplacement = false): void {
  if (!live.length) return;
  const existing = overlay[key];
  const current = appendedValues(existing);
  if (preserveReplacement && ((Array.isArray(existing) && existing.length) || object(existing).__merge === "remove")) {
    overlay[key] = [...new Set([...current, ...live])];
    return;
  }
  const defaults = list(system);
  const values = [...new Set([...current, ...live.filter((rule) => !defaults.includes(rule))])];
  if (values.length || Object.hasOwn(overlay, key)) overlay[key] = { __merge: "append", values };
}

function adoptSandbox(live: Record<string, unknown>, system: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const adopted = new Map(Object.entries(overlay));
  for (const [key, value] of Object.entries(live)) {
    const existing = adopted.get(key);
    if (plainObject(value) && (!adopted.has(key) || (plainObject(existing) && !Object.hasOwn(existing, "__merge")))) {
      const child = adoptSandbox(value, object(system[key]), object(existing));
      if (Object.keys(child).length) adopted.set(key, child);
    } else if (!adopted.has(key)) {
      if (Array.isArray(value)) {
        const defaults = list(system[key]);
        const values = value.filter((entry) => !defaults.some((shipped) => isDeepStrictEqual(entry, shipped)));
        if (values.length) adopted.set(key, { __merge: "append", values });
      } else adopted.set(key, value);
    }
  }
  return Object.fromEntries(adopted);
}

function adoptLiveSettings(live: Record<string, unknown>, system: Record<string, unknown>, overlay: Record<string, unknown>, home: string) {
  for (const key of userOwnedSettings(live, system, overlay))
    Object.defineProperty(overlay, key, { value: live[key], enumerable: true, writable: true, configurable: true });
  const overlayPermissions = object(overlay.permissions);
  const livePermissions = object(live.permissions);
  const systemPermissions = object(system.permissions);
  for (const key of restrictions) adoptRuleList(list(livePermissions[key]), systemPermissions[key], overlayPermissions, key);
  for (const [source, defaults, target, key, replace] of [
    [livePermissions, systemPermissions, overlayPermissions, "additionalDirectories", true],
    [live, system, overlay, "disabledMcpjsonServers", false],
  ] as const) {
    if (Array.isArray(source[key]) && !(key in defaults) && !(key in target)) target[key] = [];
    adoptRuleList(list(source[key]), defaults[key], target, key, replace);
  }
  adoptRuleList(list(livePermissions.allow).filter(adoptableAllow), systemPermissions.allow, overlayPermissions, "allow", true);
  for (const key of carriedPermissionKeys) {
    if (Object.hasOwn(livePermissions, key) && !Object.hasOwn(overlayPermissions, key)) overlayPermissions[key] = livePermissions[key];
  }
  if (Object.keys(overlayPermissions).length) overlay.permissions = overlayPermissions;
  overlay.sandbox = adoptSandbox(object(live.sandbox), object(system.sandbox), object(overlay.sandbox));
  for (const key of carriedKeys) {
    if (Object.hasOwn(live, key) && !Object.hasOwn(overlay, key)) overlay[key] = live[key];
  }
  for (const key of promptSettings) {
    if (typeof live[key] === "boolean" && live[key] !== system[key] && !Object.hasOwn(overlay, key)) overlay[key] = live[key];
  }
  if (live.disableAllHooks === true && !Object.hasOwn(overlay, "disableAllHooks")) overlay.disableAllHooks = true;
  const env = object(overlay.env);
  for (const [key, value] of Object.entries(object(live.env))) {
    const expanded = typeof value === "string" ? expandLeadingHome(value, home) : value;
    if (!(key in env) && !isDeepStrictEqual(expanded, object(system.env)[key]))
      Object.defineProperty(env, key, { value, enumerable: true, writable: true, configurable: true });
  }
  if (Object.keys(env).length) overlay.env = env;
}

/** An object can pick up additional system defaults while retaining every live entry. */
function carries(actual: unknown, expected: unknown): boolean {
  if (plainObject(expected)) {
    return plainObject(actual) && Object.entries(expected).every(([key, value]) => carries(actual[key], value));
  }
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((item) => actual.some((value) => isDeepStrictEqual(value, item)));
  return isDeepStrictEqual(actual, expected);
}

function uncarriedSettings(live: Record<string, unknown>, merged: Record<string, unknown>, home: string): string[] {
  return Object.entries(live).flatMap(([key, value]) => {
    if (key === "permissions" || key === "env") {
      return Object.entries(object(value)).flatMap(([subkey, entry]) => {
        const expected = key === "env" && typeof entry === "string" ? expandLeadingHome(entry, home) : entry;
        return carries(object(merged[key])[subkey], expected) ? [] : [`${key}.${subkey}`];
      });
    }
    return carries(merged[key], value) ? [] : [key];
  });
}

function verifyAdoptedSettings(live: Record<string, unknown>, system: Record<string, unknown>, merged: Record<string, unknown>, home: string): void {
  for (const key of restrictions) {
    const required = [...list(object(live.permissions)[key]), ...list(object(system.permissions)[key])];
    if (required.some((rule) => !list(object(merged.permissions)[key]).includes(rule)))
      throw new Error(`first settings merge would drop a permissions.${key} rule`);
  }
  for (const key of ["sandbox", ...carriedKeys, "disabledMcpjsonServers"] as const) {
    if (Object.hasOwn(live, key) && !carries(merged[key], live[key]))
      throw new Error(`first settings merge would change the existing ${key} setting`);
  }
  const livePermissions = object(live.permissions);
  const mergedPermissions = object(merged.permissions);
  for (const key of ["disableBypassPermissionsMode", "additionalDirectories"] as const) {
    if (Object.hasOwn(livePermissions, key) && !carries(mergedPermissions[key], livePermissions[key]))
      throw new Error(`first settings merge would change the existing permissions.${key} setting`);
  }
  const allows = list(livePermissions.allow).filter(adoptableAllow);
  if (allows.length && !carries(mergedPermissions.allow, allows))
    throw new Error("first settings merge would drop a non-exec permissions.allow rule");
  for (const [key, value] of Object.entries(object(live.env))) {
    if (!isDeepStrictEqual(typeof value === "string" ? expandLeadingHome(value, home) : value, object(merged.env)[key]))
      throw new Error(`first settings merge would change the existing env entry ${key}`);
  }
  if (live.disableAllHooks === true && merged.disableAllHooks !== true)
    throw new Error("first settings merge would enable hooks disabled in the live settings");
}

// ── types ────────────────────────────────────────────────────────────

export type Mode = "fresh" | "upgrade";

export interface InstallOpts {
  configRoot: string;
  skillRoot: string;
  apply: boolean;
  /** Enhancement components the user picked; undefined = the documented default set. */
  components?: string[];
  skills?: string;
  /** Core service labels or short names the user declined in this run. */
  declineServices: string[];
  hooks: boolean;
  /** Forced chain; undefined = detectMode(). */
  mode?: Mode;
  allowDev: boolean;
  platform: NodeJS.Platform;
  bun: string;
}

export interface RunResult { exit: number; stdout: string; stderr: string; timedOut: boolean }
export type Runner = (argv: string[], env: Record<string, string>, timeoutMs: number) => RunResult;

export interface Deps {
  run: Runner;
  /** True when the URL answers HTTP 200. */
  httpOk: (url: string) => boolean;
}

export interface PlannedStep { name: string; argv: string[]; timeoutMs: number }

export interface StepReport {
  name: string;
  command: string;
  status: "ok" | "failed" | "skipped" | "planned" | "not-run";
  exit?: number;
  reason?: string;
  /** The child's JSON report when it printed one, else its output tail. */
  report?: unknown;
  tail?: string;
  /** Wall time the step took, in milliseconds; set on every step that ran (never on planned, skipped or not-run). */
  durationMs?: number;
}

/** platformUnavailable: Services.ts has no installer for this platform for the row (public issues #2993, #3030).
 *  workflow: the row's work runs as that Workflow definition here (macOS), so installing it switches the definition on
 *  and loads no launchd job; enabled says whether it is on now. */
export interface ServiceRow { label: string; optIn: boolean; loaded: boolean; available: boolean; platformUnavailable?: boolean; workflow?: { name: string; enabled: boolean } }

export interface ServicesReport {
  core: string[];
  declined: string[];
  targets: string[];
  /** Targets whose installer is not present in this install (Services.ts skips them). */
  skippedInstallers: string[];
  loaded: string[];
  /** Targets that run as a Workflow definition and were switched on (they load no launchd job of their own). */
  workflows: string[];
  notLoaded: string[];
  /** Targets with no unit for this platform (e.g. the macOS menu-bar app on Linux). */
  unavailable: string[];
  pulseHealthy: boolean | null;
  recordedDeclined?: string[];
}

export interface RetirementSummary { moved: number; refused: number; failures: number; retiredDir: string | null }

export interface InstallReport {
  ok: boolean;
  dryRun: boolean;
  mode: Mode;
  configRoot: string;
  skillRoot: string;
  components: string[];
  steps: StepReport[];
  services: ServicesReport | null;
  /** OverlaySystem's retirement pass (upgrade only). */
  retirements: RetirementSummary | null;
  sandboxNote?: string;
  error?: string;
  /** Set on a plan: what to run to actually install. */
  next?: string;
  /**
   * Where the wall time went, in milliseconds: `preflight` reads the service registry before any step, `serviceCheck`
   * re-reads it and waits for Pulse after CoreServices, `total` is the whole run. Per-step times are on each step.
   */
  timings?: { preflightMs: number; serviceCheckMs?: number; totalMs: number };
}

// ── pure planning ────────────────────────────────────────────────────

export const PULSE_LABEL = "com.lifeos.pulse";
export const PULSE_HEALTH_URL = "http://127.0.0.1:31337/healthz";
const SERVICE_PREFIX = /^com\.lifeos\./;

export const shortName = (label: string): string => label.replace(SERVICE_PREFIX, "");

/** An existing install has the runtime VERSION, a settings.json and a USER tree; anything less re-runs the fresh chain (copyMissing, safe). */
const setupStatePath = (root: string): string => join(root, ".lifeos-setup.json");
type SetupChoices = Pick<InstallOpts, "hooks" | "components" | "skills" | "declineServices"> & { fromVersion?: string };
type SetupState = { status: "installing" | "complete"; choices: SetupChoices };

function readSetupState(configRoot: string): SetupState | undefined {
  const path = setupStatePath(configRoot);
  assertInstallerPath(path, configRoot);
  if (!installerStat(path)) return;
  const state = readJsonObject(path);
  const choices = object(state.choices);
  const strings = (v: unknown) => Array.isArray(v) && v.every((item) => typeof item === "string");
  if (!["installing", "complete"].includes(String(state.status)) || typeof choices.hooks !== "boolean"
    || !strings(choices.declineServices) || (choices.components !== undefined && !strings(choices.components))
    || (choices.skills !== undefined && typeof choices.skills !== "string") || (choices.fromVersion !== undefined && typeof choices.fromVersion !== "string"))
    throw new Error(`invalid setup state in ${path}`);
  return state as unknown as SetupState;
}

export function detectMode(configRoot: string): Mode {
  if (readSetupState(configRoot)?.status === "installing") return "fresh";
  return existsSync(join(configRoot, "LIFEOS", "VERSION")) && existsSync(join(configRoot, "settings.json")) && existsSync(join(configRoot, "LIFEOS", "USER"))
    ? "upgrade" : "fresh";
}

/** The install marker's version before any step runs, or undefined when there is no valid marker. */
export function installedVersion(configRoot: string): string | undefined {
  const p = join(configRoot, "LIFEOS", "VERSION");
  if (!existsSync(p)) return undefined;
  const v = readFileSync(p, "utf8").trim().replace(/^v/, "");
  // Four-level Major.Minor.Feature.Patch, or a legacy three-level value (shape inlined: LIFEOS/TOOLS/Version.ts is not guaranteed on a fresh install).
  return /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(v) ? v : undefined;
}

/** True when a registration matches the payload's event, matcher and LifeOS command identity. */
export function hooksWired(configRoot: string, skillRoot: string): boolean {
  try {
    const installed = hookRegistrationKeys(JSON.parse(readFileSync(join(configRoot, "settings.json"), "utf8")).hooks, configRoot);
    const incoming = hookRegistrationKeys(JSON.parse(readFileSync(join(skillRoot, "install", "hooks", "hooks.json"), "utf8")).hooks, configRoot);
    return [...installed].some((key) => incoming.has(key));
  } catch { return false; }
}

/**
 * The DeployComponents selection: the user's picks (or the documented set), minus the core launchd services the
 * services step installs (installing Pulse twice restarts it twice). Consent-only components pass only when named.
 */
export function componentSelection(requested: string[] | undefined, coreShortNames: readonly string[]): string[] {
  const base = requested ?? [...DOCUMENTED_OPTIONAL_COMPONENTS];
  const core = new Set(coreShortNames);
  return [...new Set(base)].filter((c) => !core.has(shortName(c)) && (requested !== undefined || !(CONSENT_ONLY_COMPONENTS as readonly string[]).includes(c)));
}

/** The core service set for this install: registry rows with optIn:false. */
export function coreLabels(rows: ServiceRow[]): string[] {
  return rows.filter((r) => r.optIn === false).map((r) => r.label);
}

/** `_declined` from USER/CONFIG/services.json, or [] when the file is absent or has none. Malformed JSON throws. */
export function readDeclined(servicesJson: string): string[] {
  if (!existsSync(servicesJson)) return [];
  const rows = JSON.parse(readFileSync(servicesJson, "utf8"));
  if (!Array.isArray(rows)) throw new Error(`${servicesJson} must be a JSON array`);
  const meta = rows.find((r) => Array.isArray(r?._declined));
  return meta ? (meta._declined as unknown[]).filter((x): x is string => typeof x === "string") : [];
}

/** Normalise a user-typed service name to the registry label it names (unknown names are returned as typed). */
export function toLabel(name: string, labels: readonly string[]): string {
  return labels.find((l) => l === name || shortName(l) === name) ?? name;
}

/** Services.ts install's skip lines: `  <label> … ⏭  skipped (installer not present …)`. */
export function parseSkippedInstallers(out: string): string[] {
  const hits: string[] = [];
  for (const m of out.matchAll(/^\s+(\S+) … ⏭/gm)) hits.push(m[1]);
  return hits;
}

/**
 * Parse `Services.ts status --json`; throws with the output when it is not the expected array. A row with no optIn is
 * read as opt-in: an older Services.ts emits a per-install services.json row without it, and only `optIn: false` makes
 * a row core, so the install neither stops on that row nor installs it unasked (public issue #2465, @mj-deving).
 */
export function parseServiceRows(out: string): ServiceRow[] {
  let v: unknown;
  try { v = JSON.parse(out.trim()); } catch { throw new Error(`Services.ts status --json did not print JSON: ${out.trim().slice(-300)}`); }
  if (!Array.isArray(v)) throw new Error("Services.ts status --json did not print an array");
  return v.map((r: any) => {
    if (typeof r?.label !== "string" || (r?.optIn !== undefined && typeof r.optIn !== "boolean")) throw new Error(`malformed Services.ts row: ${JSON.stringify(r)}`);
    if (r.workflow !== undefined && (typeof r.workflow?.name !== "string" || typeof r.workflow?.enabled !== "boolean")) throw new Error(`malformed Services.ts row: ${JSON.stringify(r)}`);
    return {
      label: r.label, optIn: r.optIn !== false, loaded: r.loaded === true, available: r.available === true,
      ...(r.platformUnavailable === true ? { platformUnavailable: true } : {}),
      ...(r.workflow !== undefined ? { workflow: { name: r.workflow.name, enabled: r.workflow.enabled } } : {}),
    };
  });
}

/** The tool steps for a mode, before the core services step. */
export function planSteps(o: Pick<InstallOpts, "configRoot" | "skillRoot" | "hooks" | "skills" | "allowDev" | "bun">, mode: Mode, components: string[], wired: boolean, fromVersion?: string): { steps: PlannedStep[]; skipped: StepReport[] } {
  const tool = (name: string, ...args: string[]): PlannedStep => ({
    name,
    argv: [o.bun, join(o.skillRoot, "Tools", `${name}.ts`), "--config-root", o.configRoot, ...args, "--apply", ...(o.allowDev ? ["--allow-dev"] : [])],
    timeoutMs: name === "DeployComponents" || name === "OverlaySystem" ? 600_000 : 300_000,
  });
  // public issue #2420, @pybe — the Cortex ledger is seeded at install, so the first memory write finds both
  // memory files already anchored (a write before genesis anchors only the file it wrote, and verify then reports
  // the sibling `no-events`: CRITICAL). It runs after RenderIdentity so the anchored bytes are the rendered ones,
  // and `--if-empty` makes a ledger that already has rows a no-op. Fresh installs only: there the anchored bytes are
  // the scaffold rendered a moment earlier, never content a person or a loop wrote.
  const cortexGenesis = (): PlannedStep => ({
    name: "CortexGenesis",
    argv: [o.bun, join(o.configRoot, "LIFEOS", "TOOLS", "CortexLedger.ts"), "genesis", "--if-empty"],
    timeoutMs: 60_000,
  });
  const skipped: StepReport[] = [];
  const steps: PlannedStep[] = [];
  const skillArgs = ["--skill-root", o.skillRoot, ...(o.skills ? ["--skills", o.skills] : [])];
  const hooksStep = (allowed: boolean, why: string) => {
    if (allowed) steps.push(tool("InstallHooks", "--skill-root", o.skillRoot));
    else skipped.push({ name: "InstallHooks", command: "bun Tools/InstallHooks.ts --apply", status: "skipped", reason: why });
  };
  if (mode === "fresh") {
    steps.push(tool("InstallSettings", "--skill-root", o.skillRoot), tool("DeployCore", ...skillArgs), tool("ScaffoldUser"), tool("LinkUser"));
    hooksStep(o.hooks, "--no-hooks: hooks not installed (Core runs un-bannered and un-augmented)");
    if (components.length) steps.push(tool("DeployComponents", "--components", components.join(",")));
    steps.push(tool("RenderIdentity"), cortexGenesis(), tool("Migrate", ...(fromVersion ? ["--from", fromVersion] : [])));
  } else {
    // The overlay writes the new VERSION, so the old one is recorded in the USER tree first: a re-run after a failed
    // step still migrates from the version the user came from (an earlier recorded version wins).
    if (fromVersion) steps.push({ ...tool("Migrate", "--mark-from", fromVersion), name: "MigrateMark" });
    // The overlay reads the release payload from --skill-root (default: the installed skill, which may be bootstrap-only),
    // so the payload this run was started from has to be passed through.
    steps.push(tool("OverlaySystem", ...skillArgs));
    hooksStep(o.hooks && wired, o.hooks ? "hooks are not wired in settings.json for this install" : "--no-hooks");
    steps.push(tool("ScaffoldUser"));
    // An install made before the MEMORY leg existed still has a real LIFEOS/MEMORY directory, and the overlay never
    // touches MEMORY. LinkUser moves it into the data home and links it (a no-op once both legs hold), so an upgraded
    // install meets the same two-leg contract Doctor checks.
    steps.push(tool("LinkUser"));
    steps.push({ ...tool("DeployComponents", "--refresh-statusline"), name: "RefreshStatusline" });
    if (components.length) steps.push(tool("DeployComponents", "--components", components.join(",")));
    // No CortexGenesis on an upgrade: the memory files may carry edits nobody reviewed, and anchoring them would stamp
    // those bytes as the first trusted row. The health check asks the person to run genesis instead (#2412 decision).
    steps.push(tool("RenderIdentity"), tool("Migrate"));
  }
  return { steps, skipped };
}

const display = (argv: string[], o: Pick<InstallOpts, "configRoot" | "skillRoot">): string =>
  argv.map((a) => a.replace(o.skillRoot, "<skill>").replace(o.configRoot, "<config>")).join(" ");

function parseJson(s: string): unknown {
  try { return JSON.parse(s.trim()); } catch { return undefined; }
}

const tailOf = (s: string, n = 1500): string => (s.length <= n ? s : "…" + s.slice(-n));

export function summarizeRetirements(overlay: unknown): RetirementSummary | null {
  const r = (overlay as { retirements?: { moved?: unknown; refused?: unknown; failures?: unknown; retiredDir?: unknown } } | undefined)?.retirements;
  if (!r || typeof r !== "object") return null;
  const len = (x: unknown) => (Array.isArray(x) ? x.length : 0);
  return { moved: len(r.moved), refused: len(r.refused), failures: len(r.failures), retiredDir: typeof r.retiredDir === "string" ? r.retiredDir : null };
}

// ── run ──────────────────────────────────────────────────────────────

/** A finished plan: never ok (nothing was installed), and it says what installs. */
function planned(report: InstallReport): InstallReport {
  invariant(report.dryRun, "planned() is only for a dry run");
  report.ok = false;
  report.next = "plan only, nothing installed: re-run with --yes (or --apply) to install";
  return report;
}

/** Services.ts in the live runtime, else the shipped payload copy (planning before DeployCore). */
/** The payload's own Services.ts first: an upgrade must not ask an older installed copy for a contract it predates
 *  (RC 8.620.0: 7.40.4's Services.ts has no `status --json`, so the upgrade boot failed). The installed copy is the
 *  fallback for an install run without its payload. */
export function servicesTool(configRoot: string, skillRoot: string): string | null {
  return [join(skillRoot, "install", "LIFEOS", "TOOLS", "Services.ts"), join(configRoot, "LIFEOS", "TOOLS", "Services.ts")].find(existsSync) ?? null;
}

const since = (start: number): number => Math.round(performance.now() - start);

export function runInstall(o: InstallOpts, deps: Deps): InstallReport {
  const runStart = performance.now();
  const report = runInstallSteps(o, deps);
  report.timings = { preflightMs: 0, ...report.timings, totalMs: since(runStart) };
  return report;
}

function runInstallSteps(o: InstallOpts, deps: Deps): InstallReport {
  invariant(isAbsolute(o.configRoot) && resolve(o.configRoot) !== "/", `config root must be an absolute, non-root path: ${o.configRoot}`);
  const report: InstallReport = { ok: false, dryRun: !o.apply, mode: o.mode ?? "fresh", configRoot: o.configRoot, skillRoot: o.skillRoot, components: [], steps: [], services: null, retirements: null };
  const env: Record<string, string> = { ...(process.env as Record<string, string>), CLAUDE_CONFIG_DIR: o.configRoot };

  // The registry decides which launchd services are core. Before DeployCore it is read from the payload copy; a plan
  // without either copy cannot name them, and an apply re-reads it after the tool steps.
  const statusRows = (): ServiceRow[] | null => {
    const tool = servicesTool(o.configRoot, o.skillRoot);
    if (!tool) return null;
    const r = deps.run([o.bun, tool, "status", "--json"], env, 60_000);
    if (r.exit !== 0) throw new Error(`Services.ts status --json exited ${r.exit}: ${tailOf(r.stderr || r.stdout, 300)}`);
    return parseServiceRows(r.stdout);
  };

  try {
    const home = env.HOME || homedir();
    const unsafe = unsafeConfigRootReason(home, o.configRoot);
    if (unsafe) throw new Error(unsafe);
    const state = readSetupState(o.configRoot);
    if (state?.status === "installing" && o.mode === "upgrade") throw new Error("finish the pending fresh setup before upgrading");
    const mode = o.mode ?? detectMode(o.configRoot);
    report.mode = mode;
    let choices: SetupChoices = { hooks: o.hooks, components: o.components, skills: o.skills, declineServices: o.declineServices, fromVersion: installedVersion(o.configRoot) };
    if (state?.status === "installing")
      choices = { ...state.choices, hooks: state.choices.hooks && o.hooks, declineServices: o.declineServices.length ? o.declineServices : state.choices.declineServices };
    const preflightStart = performance.now();
    const initialRows = statusRows();
    report.timings = { preflightMs: since(preflightStart), totalMs: 0 };
    const knownCore = coreLabels(initialRows ?? []);
    if (initialRows) {
      const unknownDecline = choices.declineServices.filter((name) => !knownCore.includes(toLabel(name, knownCore)));
      if (unknownDecline.length) throw new Error(`--decline-services names no core service: ${unknownDecline.join(", ")} (core: ${knownCore.map(shortName).join(", ")})`);
    }
    if (mode === "fresh" && o.apply && (state?.status !== "installing" || !isDeepStrictEqual(state.choices, JSON.parse(json(choices))))) {
      const path = setupStatePath(o.configRoot);
      refuseDevInstallWrites(o.configRoot, [path], o.allowDev);
      writeInstallerFile(path, json({ status: "installing", choices }), o.configRoot, 0o600);
    }
    report.components = mode === "fresh" || choices.components ? componentSelection(choices.components, knownCore.map(shortName)) : [];
    const { steps, skipped } = planSteps({ ...o, ...choices }, mode, report.components, mode === "upgrade" && hooksWired(o.configRoot, o.skillRoot), choices.fromVersion);

    for (const s of skipped) report.steps.push(s);
    for (const step of steps) {
      const command = display(step.argv, o);
      if (!o.apply) { report.steps.push({ name: step.name, command, status: "planned" }); continue; }
      const stepStart = performance.now();
      const r = deps.run(step.argv, env, step.timeoutMs);
      const durationMs = since(stepStart);
      const parsed = parseJson(r.stdout);
      const ok = r.exit === 0;
      report.steps.push({
        name: step.name, command, status: ok ? "ok" : "failed", exit: r.exit, durationMs,
        ...(r.timedOut ? { reason: `timed out after ${step.timeoutMs / 1000}s` } : {}),
        ...(parsed !== undefined ? { report: parsed } : { tail: tailOf(r.stdout + r.stderr) }),
      });
      if (step.name === "OverlaySystem") report.retirements = summarizeRetirements(parsed);
      if (!ok) {
        const rest = steps.slice(steps.indexOf(step) + 1);
        for (const n of rest) report.steps.push({ name: n.name, command: display(n.argv, o), status: "not-run" });
        report.steps.push({ name: "CoreServices", command: "bun LIFEOS/TOOLS/Services.ts install --yes", status: "not-run" });
        report.error = `step ${step.name} failed (exit ${r.exit})`;
        return report;
      }
    }

    // The shared runtime manifest: DeployCore writes it only when absent, so an upgrade kept the old one and a package a
    // release added failed with "Cannot find package" (public issue #2518, @drpaulobernardy).
    if (mode === "upgrade") {
      const command = "refresh <config>/package.json from the payload's install/package.json, then bun install";
      if (!o.apply) report.steps.push({ name: "RootManifest", command, status: "planned" });
      else {
        const started = performance.now();
        const m = refreshRootManifest(join(o.skillRoot, "install"), o.configRoot, true);
        report.steps.push({ name: "RootManifest", command, status: m.failures.length ? "failed" : "ok", report: m, durationMs: since(started) });
        if (m.failures.length) {
          report.steps.push({ name: "CoreServices", command: "bun LIFEOS/TOOLS/Services.ts install --yes", status: "not-run" });
          report.error = `step RootManifest failed: ${m.failures.join("; ")}`;
          return report;
        }
      }
    }

    // The push guard the overlay's githooks/ source describes; an upgrade from 7.x lost PublicPushGate (#2425).
    if (mode === "upgrade") {
      const command = "install LIFEOS/TOOLS/githooks/pre-push into each private tree that is its own git repository";
      if (!o.apply) report.steps.push({ name: "PushGuard", command, status: "planned" });
      else {
        const started = performance.now();
        const trees = installPushGuard(o.configRoot, true);
        const failed = trees.filter((t) => t.action === "failed");
        report.steps.push({ name: "PushGuard", command, status: failed.length ? "failed" : "ok", report: trees, durationMs: since(started) });
        if (failed.length) {
          report.steps.push({ name: "CoreServices", command: "bun LIFEOS/TOOLS/Services.ts install --yes", status: "not-run" });
          report.error = `step PushGuard failed: ${failed.map((t) => `${t.tree}: ${t.detail}`).join("; ")}`;
          return report;
        }
      }
    }

    // The USER_DATA repo's .gitignore is seeded once and never rewritten, so an ignore rule a later release adds has to
    // be appended: the Replay record stayed tracked and its receipt rows tripped gitleaks (public issue #2625, @gjaworski86).
    const userLink = join(o.configRoot, "LIFEOS", "USER");
    const dataHome = existsSync(userLink) ? realpathSync(userLink) : null;
    const userIgnore = dataHome ? join(dataHome, ".gitignore") : null;
    if (dataHome && userIgnore && existsSync(userIgnore)) {
      assertInstallerPath(userIgnore, dataHome);
      const existing = readFileSync(userIgnore, "utf8");
      const have = new Set(existing.split("\n").map((l) => l.trim()));
      const missing = USER_DATA_UPGRADE_RULES.filter((r) => !have.has(r));
      const command = `append ${USER_DATA_UPGRADE_RULES.join(", ")} to the USER_DATA .gitignore where missing`;
      if (missing.length && !o.apply) report.steps.push({ name: "UserDataIgnores", command, status: "planned" });
      else if (missing.length) {
        const started = performance.now();
        refuseDevInstallWrites(o.configRoot, [userIgnore], o.allowDev);
        const separator = existing.length && !existing.endsWith("\n") ? "\n" : "";
        writeInstallerFile(userIgnore, existing + separator + missing.join("\n") + "\n", dataHome);
        report.steps.push({ name: "UserDataIgnores", command, status: "ok", durationMs: since(started), report: { gitignore: "written", added: missing, note: "a file git already tracks stays tracked; `git rm -r --cached <path>` in the USER_DATA repo stops tracking it" } });
      }
    }

    // Before the first merge (no snapshot yet), the user's own settings.json keys go into the overlay, then
    // MergeSettings runs once so the snapshot SettingsBackport diffs against exists from here on. Without both, the
    // first SessionStart merge rebuilt settings.json from the two layers and dropped those keys (public issues #2759,
    // @ptsnac, and #2775, @AmanzioJW). After this merge, MergeSettings itself runs SettingsBackport before every overwrite.
    const livePath = join(o.configRoot, "settings.json");
    const overlayPath = join(userLink, "CONFIG", "settings.user.json");
    const systemLayer = join(o.configRoot, "settings.system.json");
    const mergeTool = join(o.configRoot, "LIFEOS", "TOOLS", "MergeSettings.ts");
    const snapshotPath = join(o.configRoot, "LIFEOS", "MEMORY", "STATE", "settings-merge-snapshot.json");
    const firstMerge = !installerStat(snapshotPath);
    const systemSrc = [systemLayer, join(o.skillRoot, "install", "settings.system.json")].find((path) => installerStat(path));
    const merge = firstMerge && !!systemSrc && (mode === "fresh" || (!!installerStat(livePath) && !!dataHome));
    const layersCommand = "harden settings permissions, install the rebased system layer and verify any first merge";

    if (!o.apply) {
      if (systemSrc || installerStat(livePath) || installerStat(overlayPath))
        report.steps.push({ name: "SettingsLayers", command: layersCommand, status: "planned" });
    } else if (systemSrc || installerStat(livePath) || installerStat(overlayPath)) {
      const layersStart = performance.now();
      try {
        const lifeos = join(o.configRoot, "LIFEOS");
        const memory = join(lifeos, "MEMORY");
        const snapshotRoot = existsSync(memory) ? realpathSync(memory) : lifeos;
        const snapshotTarget = join(snapshotRoot, ...(snapshotRoot === lifeos ? ["MEMORY"] : []), "STATE", "settings-merge-snapshot.json");
        const overlayTarget = dataHome ? join(dataHome, "CONFIG", "settings.user.json") : undefined;
        refuseDevInstallWrites(o.configRoot, [livePath, systemLayer, snapshotTarget, ...(overlayTarget ? [overlayTarget] : [])], o.allowDev);
        assertInstallerPath(lifeos, o.configRoot);
        assertInstallerPath(livePath, o.configRoot);
        assertInstallerPath(systemLayer, o.configRoot);
        assertInstallerPath(snapshotTarget, snapshotRoot);
        if (overlayTarget) assertInstallerPath(overlayTarget, dataHome!);

        const mapRule = permissionRootMapper(home, o.configRoot);
        const systemMap = permissionRootMapper(home, o.configRoot, true);
        const dataRoot = env.LIFEOS_CONFIG_DIR ? resolve(expandLeadingHome(env.LIFEOS_CONFIG_DIR, home)) : undefined;
        const homePrefix = resolve(home) + "/";
        const sandboxDataHome = dataRoot?.startsWith(homePrefix) ? `~/${dataRoot.slice(homePrefix.length)}` : dataRoot;
        const priorLive = installerStat(livePath) ? readJsonObject(livePath) : undefined;
        const priorOverlay = overlayTarget && installerStat(overlayTarget) ? readJsonObject(overlayTarget) : undefined;
        const priorSystem = systemSrc ? readJsonObject(systemSrc) : undefined;
        const priorSnapshot = firstMerge ? undefined : readJsonObject(snapshotTarget);
        const live = structuredClone(priorLive ?? {});
        const overlay = structuredClone(priorOverlay ?? {});
        const system = structuredClone(priorSystem ?? {});
        const snapshot = priorSnapshot ? structuredClone(priorSnapshot) : undefined;
        rebaseSettingsRoot(system, home, o.configRoot, true);
        hardenSettingsPermissions(system, { mapRule: systemMap, mapSandboxPath: mapRule, sandboxDataHome });
        expandSettingsEnv(system, home, o.configRoot);
        const livePolicy = { mapRule, sandboxDataHome, preserveAllow: true };
        hardenSettingsPermissions(live, livePolicy);
        hardenSettingsPermissions(overlay, { ...livePolicy, overlay: true });
        if (snapshot) hardenSettingsPermissions(snapshot, livePolicy);
        const sandboxOptOut = object(priorLive?.sandbox).enabled === false;
        if (sandboxOptOut) {
          overlay.sandbox = { ...object(overlay.sandbox), enabled: false };
        }

        let effective = live;
        let seeded: string[] = [];
        let notCarried: string[] = [];
        if (merge) {
          if (!priorLive || !overlayTarget || !existsSync(mergeTool)) {
            throw new Error("first settings merge requires settings.json, a USER data directory and the installed MergeSettings.ts");
          }
          seeded = userOwnedSettings(live, system, overlay);
          adoptLiveSettings(live, system, overlay, home);
          const staging = mkdtempSync(join(o.configRoot, ".lifeos-first-merge-"));
          try {
            const preview = join(staging, "settings.json");
            const stagedSystem = join(staging, "settings.system.json");
            const stagedOverlay = join(staging, "settings.user.json");
            writeInstallerFile(preview, json(live), staging);
            writeInstallerFile(stagedSystem, json(system), staging, 0o600);
            writeInstallerFile(stagedOverlay, json(overlay), staging);
            const result = deps.run([o.bun, mergeTool, "--system", stagedSystem, "--user", stagedOverlay, "--output", preview], { ...env, HOME: home }, 60_000);
            if (result.exit !== 0) throw new Error(`MergeSettings exited ${result.exit}: ${tailOf(result.stderr || result.stdout, 300)}`);
            effective = readJsonObject(preview);
            verifyAdoptedSettings(live, system, effective, home);
            notCarried = uncarriedSettings(priorLive, effective, home);
          } finally {
            rmSync(staging, { recursive: true, force: true });
          }
        }

        const unchanged = (path: string, previous: Record<string, unknown> | undefined) =>
          isDeepStrictEqual(previous, installerStat(path) ? readJsonObject(path) : undefined);
        if (!unchanged(livePath, priorLive) || (overlayTarget && !unchanged(overlayTarget, priorOverlay))
          || (systemSrc && !unchanged(systemSrc, priorSystem)) || !unchanged(snapshotTarget, priorSnapshot))
          throw new Error("settings changed while the installer was preparing the settings layers; retry the install");

        const liveChanged = !!priorLive && !isDeepStrictEqual(priorLive, effective);
        const overlayChanged = !!overlayTarget && !isDeepStrictEqual(priorOverlay, overlay);
        const systemChanged = !!systemSrc && (systemSrc !== systemLayer || !isDeepStrictEqual(priorSystem, system));
        const snapshotChanged = !!snapshot && !isDeepStrictEqual(priorSnapshot, snapshot);
        if (priorLive && (merge || liveChanged)) {
          const backup = merge ? "first-merge" : "permissions";
          copyInstallerFile(livePath, `${livePath}.lifeos-${backup}-backup-${Date.now()}`, o.configRoot);
        }
        if (overlayChanged) writeInstallerFile(overlayTarget!, json(overlay), dataHome!);
        if (systemChanged) writeInstallerFile(systemLayer, json(system), o.configRoot);
        if (liveChanged) writeInstallerFile(livePath, json(effective), o.configRoot);
        if (merge || snapshotChanged) writeInstallerFile(snapshotTarget, json(merge ? effective : snapshot), snapshotRoot, priorSnapshot ? undefined : 0o600);
        if (sandboxOptOut) report.sandboxNote = "Bash sandbox remains disabled because sandbox.enabled is false.";
        if (merge || liveChanged || overlayChanged || systemChanged || snapshotChanged) {
          const changes = (before: unknown, after: unknown) => permissionChanges(object(object(before).permissions), object(object(after).permissions));
          report.steps.push({
            name: "SettingsLayers", command: layersCommand, status: "ok", durationMs: since(layersStart),
            report: { seeded, merged: merge, notCarried, permissionChanges: {
              live: priorLive ? changes(priorLive, effective) : [],
              overlay: overlayChanged ? changes(priorOverlay, overlay) : [],
              system: systemChanged ? changes(priorSystem, system) : [],
              snapshot: merge || snapshotChanged ? changes(priorSnapshot, merge ? effective : snapshot) : [],
            } },
          });
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        report.steps.push({ name: "SettingsLayers", command: layersCommand, status: "failed", reason, durationMs: since(layersStart) });
        report.steps.push({ name: "CoreServices", command: "bun LIFEOS/TOOLS/Services.ts install --yes", status: "not-run" });
        report.error = `step SettingsLayers failed: ${reason}`;
        return report;
      }
    }

    // Core services: re-read the registry from the live runtime now that DeployCore/Overlay placed it.
    const rows = o.apply ? statusRows() : initialRows;
    if (!rows) {
      report.steps.push({ name: "CoreServices", command: "bun LIFEOS/TOOLS/Services.ts install --yes", status: o.apply ? "failed" : "planned", reason: "Services.ts not found in the runtime or the payload" });
      if (o.apply) { report.error = "Services.ts not found: cannot install the core services"; return report; }
      return planned(report);
    }
    const core = coreLabels(rows);
    const servicesJson = join(o.configRoot, "LIFEOS", "USER", "CONFIG", "services.json");
    const declinedNow = choices.declineServices.map((n) => toLabel(n, core));
    const unknownDecline = declinedNow.filter((l) => !core.includes(l));
    if (unknownDecline.length) throw new Error(`--decline-services names no core service: ${unknownDecline.join(", ")} (core: ${core.map(shortName).join(", ")})`);
    const declined = [...new Set([...readDeclined(servicesJson), ...declinedNow])].filter((l) => core.includes(l)).sort();
    const targets = core.filter((l) => !declined.includes(l));
    const svc: ServicesReport = { core, declined, targets, skippedInstallers: [], loaded: [], workflows: [], notLoaded: [], unavailable: [], pulseHealthy: null };
    report.services = svc;
    const tool = servicesTool(o.configRoot, o.skillRoot)!;
    // Services.ts exits 1 on a row named with --only that has no installer for this platform (the menu-bar app on
    // Linux), so the decline path leaves those rows out of --only; they stay in targets and land in services.unavailable
    // below (public issues #2993, #3030). Rows that merely report available:false still install because
    // service installers can generate a unit that doesn't exist when status runs.
    const onlyTargets = targets.filter((l) => rows.find((x) => x.label === l)?.platformUnavailable !== true);
    const installArgv = [o.bun, tool, "install", ...(declined.length ? ["--only", onlyTargets.join(",")] : []), "--yes"];
    const runnable = declined.length ? onlyTargets.length > 0 : targets.length > 0;
    // A step skipped because no remaining row has an installer here reports the bare install command, never an empty
    // --only. The every-service-declined skip keeps the string it has always reported (public issues #2993, #3030).
    const command = display(runnable || targets.length === 0 ? installArgv : [o.bun, tool, "install", "--yes"], o);
    const skipReason = targets.length ? "no remaining core service has an installer on this platform" : "every core service was declined";

    if (!o.apply) {
      report.steps.push({ name: "CoreServices", command, status: runnable ? "planned" : "skipped", ...(runnable ? {} : { reason: skipReason }) });
      return planned(report);
    }

    if (runnable) {
      const started = performance.now();
      const r = deps.run(installArgv, env, 900_000);
      svc.skippedInstallers = parseSkippedInstallers(r.stdout);
      report.steps.push({ name: "CoreServices", command, status: r.exit === 0 ? "ok" : "failed", exit: r.exit, tail: tailOf(r.stdout + r.stderr), durationMs: since(started) });
      if (r.exit !== 0) { report.error = `core service install failed (exit ${r.exit})`; return report; }
    } else {
      report.steps.push({ name: "CoreServices", command, status: "skipped", reason: skipReason });
    }

    // Evidence, not exit codes: every targeted service is loaded afterwards, and Pulse answers.
    const checkStart = performance.now();
    const after = statusRows() ?? [];
    // The Linux available:false rule predates the platform flag. A Services.ts that flags any row reports its
    // platform gaps itself, so there an unloaded row is notLoaded, as on macOS, and an installer that exits 0 but
    // writes no unit fails the run. Only a Services.ts that flags no row keeps the old rule (public issues #2993, #3030).
    const platformFlagged = after.some((x) => x.platformUnavailable === true);
    for (const label of targets) {
      if (svc.skippedInstallers.includes(label)) continue;
      const row = after.find((x) => x.label === label);
      // A row that runs as a workflow is proven by its definition being switched on, not by a launchd job (Services.ts retires that).
      if (row?.workflow) (row.workflow.enabled ? svc.workflows : svc.notLoaded).push(label);
      else if (row?.platformUnavailable === true) svc.unavailable.push(label); // any platform (public issues #2993, #3030)
      else if (row?.loaded) svc.loaded.push(label);
      else if (!platformFlagged && o.platform === "linux" && row && !row.available) svc.unavailable.push(label);
      else svc.notLoaded.push(label);
    }
    if (svc.loaded.includes(PULSE_LABEL)) svc.pulseHealthy = deps.httpOk(PULSE_HEALTH_URL);
    report.timings = { preflightMs: report.timings?.preflightMs ?? 0, serviceCheckMs: since(checkStart), totalMs: 0 };
    // Only what the user said no to is recorded as declined; a service never offered is never "declined".
    const asLaunchd = rows.map((x) => ({ label: x.label, component: shortName(x.label), optIn: x.optIn }));
    svc.recordedDeclined = recordDeclinedServices(servicesJson, asLaunchd, targets, declinedNow, (l) => svc.loaded.includes(l) || svc.workflows.includes(l));

    const notOn = (l: string) => { const wf = after.find((x) => x.label === l)?.workflow; return wf ? `${l} (its ${wf.name} workflow is still paused)` : l; };
    if (svc.notLoaded.length) report.error = `core service(s) not loaded after install: ${svc.notLoaded.map(notOn).join(", ")}`;
    else if (svc.pulseHealthy === false) report.error = `Pulse is loaded but ${PULSE_HEALTH_URL} does not answer 200`;
    report.ok = !report.error;
    if (report.ok && mode === "fresh")
      writeInstallerFile(setupStatePath(o.configRoot), json({ status: "complete", choices }), o.configRoot, 0o600);
    return report;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    report.error = e instanceof Error ? e.message : String(e);
    report.ok = false;
    return report;
  }
}

// ── CLI ──────────────────────────────────────────────────────────────

export const defaultDeps: Deps = {
  run: (argv, env, timeoutMs) => {
    const p = Bun.spawnSync(argv, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs });
    const timedOut = p.exitCode === null;
    return { exit: p.exitCode ?? 124, stdout: p.stdout.toString(), stderr: p.stderr.toString(), timedOut };
  },
  httpOk: (url) => {
    // Pulse can take a moment to bind after launchd loads it: poll for up to 20s.
    for (let i = 0; i < 20; i++) {
      const p = Bun.spawnSync(["curl", "-fsS", "--max-time", "3", "-o", "/dev/null", "-w", "%{http_code}", url], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
      if (p.stdout.toString().trim() === "200") return true;
      Bun.sleepSync(1000);
    }
    return false;
  },
};

function arg(a: string[], flag: string): string | undefined {
  const i = a.indexOf(flag);
  return i >= 0 && a[i + 1] !== undefined && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
}

const csv = (s: string | undefined): string[] | undefined => (s === undefined ? undefined : s.split(",").map((x) => x.trim()).filter(Boolean));

export function parseArgs(a: string[], env: Record<string, string | undefined> = process.env, home: string = homedir()): InstallOpts | { error: string } {
  const mode = arg(a, "--mode");
  if (mode !== undefined && mode !== "fresh" && mode !== "upgrade") return { error: `--mode must be fresh or upgrade, got ${mode}` };
  for (const f of ["--components", "--skills", "--decline-services", "--config-root", "--skill-root"]) {
    if (a.includes(f) && arg(a, f) === undefined) return { error: `${f} needs a value` };
  }
  return {
    configRoot: resolve(arg(a, "--config-root") || env.CLAUDE_CONFIG_DIR || join(env.HOME || home, ".claude")),
    skillRoot: resolve(arg(a, "--skill-root") || join(import.meta.dir, "..")),
    apply: a.includes("--yes") || a.includes("--apply"),
    components: csv(arg(a, "--components")),
    skills: arg(a, "--skills"),
    declineServices: csv(arg(a, "--decline-services")) ?? [],
    hooks: !a.includes("--no-hooks"),
    mode: mode as Mode | undefined,
    allowDev: a.includes("--allow-dev"),
    platform: process.platform,
    bun: /\/bun$/.test(process.execPath) ? process.execPath : "bun",
  };
}

export function human(r: InstallReport): string {
  const lines = [`LifeOS ${r.mode} install ${r.dryRun ? "plan (nothing changed; re-run with --yes or --apply)" : r.ok ? "complete" : "FAILED"}`];
  for (const step of r.steps) {
    lines.push(`  ${step.status.padEnd(8)} ${step.name}${step.reason ? ` — ${step.reason}` : ""}`);
    if (step.name !== "InstallSettings" && step.name !== "SettingsLayers") continue;
    const details = step.report as { permissionChanges?: PermissionChange[] | Record<string, PermissionChange[]>; notCarried?: string[] } | undefined;
    const changes = details?.permissionChanges;
    const layers = !changes ? {} : Array.isArray(changes) ? { live: changes } : changes;
    for (const [layer, entries] of Object.entries(layers)) {
      for (const { action, bucket, rule } of entries) lines.push(`    ${layer}: ${action} permissions.${bucket} ${rule}`);
    }
    if (details?.notCarried?.length) lines.push(`    settings not carried into the first merge: ${details.notCarried.join(", ")}`);
  }
  if (r.sandboxNote) lines.push(r.sandboxNote);
  const overlay = r.steps.find((step) => step.name === "OverlaySystem")?.report as { skills?: { added?: string[] } } | undefined;
  if (overlay?.skills?.added?.length) lines.push(`  skills added: ${overlay.skills.added.join(", ")}`);
  if (r.services && !r.dryRun) {
    lines.push(`  core services loaded: ${r.services.loaded.map(shortName).join(", ") || "none"}`);
    if (r.services.workflows.length) lines.push(`  running as workflows: ${r.services.workflows.map(shortName).join(", ")}`);
    if (r.services.declined.length) lines.push(`  declined: ${r.services.declined.map(shortName).join(", ")}`);
    if (r.services.notLoaded.length) lines.push(`  NOT loaded: ${r.services.notLoaded.join(", ")}`);
    if (r.services.unavailable.length) lines.push(`  not available on this platform: ${r.services.unavailable.map(shortName).join(", ")}`); // public issues #2993, #3030
    if (r.services.pulseHealthy !== null) lines.push(`  Pulse ${r.services.pulseHealthy ? "answers on :31337" : "does NOT answer on :31337"}`);
  }
  if (r.error) lines.push(`  error: ${r.error}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const a = process.argv.slice(2);
  if (a.includes("--help") || a.includes("-h")) {
    console.log(readFileSync(join(import.meta.dir, "InstallAll.help.md"), "utf8").trimEnd());
    console.log("\n--skills all|core|<csv>   Place every skill, Core, or Core plus named skills (default core).");
    process.exit(0);
  }
  const parsed = parseArgs(a);
  if ("error" in parsed) {
    console.log(JSON.stringify({ ok: false, error: parsed.error }, null, 2));
    process.exit(1);
  }
  const report = runInstall(parsed, defaultDeps);
  console.log(a.includes("--json") ? JSON.stringify(report, null, 2) : human(report));
  process.exit(report.ok ? 0 : 1);
}
