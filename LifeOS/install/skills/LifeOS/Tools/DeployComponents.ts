#!/usr/bin/env bun
/**
 * DeployComponents — Setup step 7 (opt-in). Deploys the AI-wide runtime
 * components that the bare skill SHIPS but does not auto-activate: the Pulse
 * dashboard service, the statusline, and the optional launchd jobs
 * (worksweep, derivedsync; on macOS derivedsync is a shipped Workflow instead, public issue #2322, @cristbc). Each component is OPT-IN — the Setup intent asks
 * which the user wants, then calls this with `--components <csv>` (or `--all`).
 *
 * Thin orchestrator: it does not reimplement plist substitution / launchctl.
 * Every launchd component (pulse, worksweep, derivedsync, and any other
 * registry service) is delegated to `LIFEOS/TOOLS/Services.ts install --only`,
 * the single source of truth for background services, which runs that
 * service's own installer (deployViaServices below).
 *
 * Self-staging: every component reads from the live runtime tree
 * `<configRoot>/LIFEOS`, falling back to the shipped payload `install/LifeOS/`
 * when the runtime tree is absent, using the same source selection for all four components.
 *
 * Safety: dry-run by default (`--apply` to mutate); REFUSES on the author's live
 * source tree (`--allow-dev` to override); idempotent per component (a loaded,
 * unchanged service is left running — no restart, no backup churn); never
 * overwrites a populated file without a timestamped backup; a component whose
 * prerequisites are absent reports a LOUD blocker and fails the run (no silent
 * no-op success).
 *
 * Consent-only components: `automode` is a real component but is NEVER part of
 * `--all` or the no-selection planning view. It changes how the harness asks for
 * permission, so it only ever deploys when the installer typed its name — see
 * CONSENT_ONLY_COMPONENTS below.
 *
 * Usage:
 *   bun DeployComponents.ts [--components pulse,statusline,worksweep,derivedsync | --all]
 *                           [--config-root <dir>] [--skill-root <dir>]
 *                           [--apply] [--allow-dev] [--decline-services <csv>]
 *   bun DeployComponents.ts --components automode --apply            # opt in
 *   bun DeployComponents.ts --components automode --revoke --apply   # turn it back off
 *   (dry-run by default — reports the plan per component without writing)
 */

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { copyMissing, refuseDevInstallWrites } from "./InstallEngine";
import { deployPulseDesktopDependencies, deploySkillCommands } from "./DeployCore";
import { assertInstallerPath, copyInstallerFile, installerStat, unsafeConfigRootReason, writeInstallerFile } from "./lib/env-expand";

// Enhancement components are the à-la-carte half of setup. The "LifeOS Core"
// (skills + system prompt + base settings + CLAUDE.md) is installed by Setup's
// core steps; these are the opt-in extras the user (or their AI) picks some/all/none of.
//
// Two kinds:
// - Non-launchd: settings.json merges, file copies and optional terminal installs
// - Launchd services: delegated to Services.ts, the single source of truth for every background service
export const NON_LAUNCHD_COMPONENTS = ["statusline", "tooltips", "spinnerverbs", "agents", "commands", "workflows", "helm", "pulse-desktop", "automode"] as const;

/**
 * The default components documented in Setup.md step 7's component table. This is
 * the single source of truth for `--all` and the no-selection dry-run plan;
 * hooks use InstallHooks.ts and therefore are not a DeployComponents entry.
 */
export const DOCUMENTED_OPTIONAL_COMPONENTS = [
  "statusline", "tooltips", "spinnerverbs", "agents", "commands", "workflows",
  "pulse", "worksweep", "derivedsync",
] as const;

/**
 * Components that a blanket selection must never reach. `--all` and the
 * no-selection dry-run plan both skip these; they deploy only when the
 * installer names them in `--components`.
 *
 * `automode` qualifies because it does not add a feature — it removes the
 * per-action permission prompt. 8.0.0 shipped that state as a silent default and
 * a stranger's install could push and ssh without ever being asked; the fix was
 * conservative defaults plus this explicitly-typed path back in. A component that
 * changes how consent itself works cannot ride in on "install everything".
 */
export const CONSENT_ONLY_COMPONENTS = ["automode"] as const;

/** The three settings keys the automode opt-in owns — the complete set, in both directions. */
export const AUTOMODE_OPTED_IN = {
  permissionsDefaultMode: "auto",
  skipDangerousModePermissionPrompt: true,
  skipAutoPermissionPrompt: true,
} as const;

/** A launchd service as this tool addresses it: short name for the CLI, full label for the probe. */
interface LaunchdComponent {
  /** what the user types and what Services.ts receives as `--only` (short form) */
  component: string;
  /** the launchd/systemd label the load probe asserts */
  label: string;
  optIn: boolean;
}

// A component is just a name — the launchd half is resolved at runtime, so it
// cannot be typed as a literal union any more.
type Component = string;

/**
 * Read the launchd service list from the Services.ts registry instead of
 * restating it (public issue #1872, @GRyndStone).
 *
 * The hand-maintained copy had drifted in both directions: it advertised three
 * services the registry no longer has, and it offered one whose `install` is a
 * `#`-prefixed NOTE rather than a runnable command — so `--all` asked Services.ts
 * to install things that either do not exist or cannot be installed. Entries
 * whose install starts with `#` are filtered here for that reason.
 *
 * Services.ts guards its CLI behind `import.meta.main`, so importing it is a
 * pure read of the registry. Try the live tree first, then the shipped payload
 * if the live registry cannot be loaded.
 */
async function loadLaunchdComponents(lifeosDir: string, payloadRoot: string): Promise<{ components: LaunchdComponent[]; source?: string; blocker?: string }> {
  const candidates = [join(lifeosDir, "TOOLS", "Services.ts"), join(payloadRoot, "TOOLS", "Services.ts")];
  const blockers: string[] = [];
  for (const source of new Set(candidates)) {
    if (!existsSync(source)) continue;
    try {
      const mod = (await import(source)) as { SERVICES?: Array<{ label?: unknown; install?: unknown; optIn?: unknown }> };
      if (!Array.isArray(mod.SERVICES)) {
        blockers.push(`${source} exports no SERVICES array`);
        continue;
      }
      const components = mod.SERVICES
        .filter((s) => typeof s?.label === "string" && typeof s?.install === "string" && !s.install.trimStart().startsWith("#"))
        .map((s) => ({ label: s.label as string, component: (s.label as string).replace(/^com\.lifeos\./, ""), optIn: s.optIn === true }));
      return { components, source };
    } catch (err) {
      blockers.push(`importing ${source} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const missing = `Services.ts not found (looked in ${candidates.join(", ")}) — cannot resolve the launchd service registry`;
  return { components: [], blocker: blockers.length ? blockers.join("\n") : missing };
}

export interface Ctx {
  configRoot: string;
  lifeosDir: string; // <configRoot>/LIFEOS — the live runtime root
  payloadRoot: string; // <skillRoot>/install/LIFEOS — the shipped runtime tree
  installRoot: string; // <skillRoot>/install — settings.enhancements.json + agents/ live here
  home: string;
  bun: string; // resolved bun binary path — substituted for __BUN_PATH__ in launchd plists
  launchAgents: string;
  apply: boolean;
  revoke: boolean; // automode only: turn the opt-in back off instead of on
  launchd: LaunchdComponent[]; // resolved from the Services.ts registry
  registrySource?: string;
}

interface ComponentResult {
  component: Component;
  ready: boolean; // can be deployed (present in live tree OR payload)
  actions: string[]; // what apply will / did do
  blockers: string[]; // why it can't run — a non-empty list FAILS the run
  applied?: boolean;
  probe?: { name: string; passed: boolean; detail: string };
  error?: string;
}

// ── helpers ──────────────────────────────────────────────────────────

function arg(a: string[], flag: string): string | undefined {
  const i = a.indexOf(flag);
  return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : undefined;
}

/**
 * Resolve the live runtime dir robustly. The runtime references all-caps
 * `LIFEOS` (statusline, plists), but the sibling install tools use mixed-case
 * `LifeOS` (works on macOS's case-insensitive FS, latent on Linux). Pick
 * whichever actually exists; default to the all-caps runtime name.
 */
function resolveLifeosDir(configRoot: string): string {
  for (const name of ["LIFEOS", "LifeOS"]) {
    if (existsSync(join(configRoot, name))) return join(configRoot, name);
  }
  return join(configRoot, "LIFEOS");
}

const stamp = (): string => String(Date.now());

/** Back up a file aside as <file>.lifeos-backup-<ts> (only if it exists). */
function backup(path: string, root: string): string | undefined {
  assertInstallerPath(path, root);
  if (!existsSync(path)) return undefined;
  const dst = `${path}.lifeos-backup-${stamp()}`;
  copyInstallerFile(path, dst, root);
  return dst;
}

/** Where a component's path can be sourced from. */
function availability(rel: string, ctx: Ctx): { inLive: boolean; inPayload: boolean } {
  return { inLive: existsSync(join(ctx.lifeosDir, rel)), inPayload: existsSync(join(ctx.payloadRoot, rel)) };
}

/**
 * Ensure a component path exists in the live tree, copying from the shipped
 * payload only when ABSENT (never overwrites a populated target — idempotent).
 * Returns whether the path is present after the call.
 */
function ensurePresent(rel: string, ctx: Ctx): boolean {
  const dst = join(ctx.lifeosDir, rel);
  assertInstallerPath(dst, ctx.configRoot);
  if (existsSync(dst)) return true;
  const src = join(ctx.payloadRoot, rel);
  if (!existsSync(src)) return false;
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true, force: false, errorOnExist: true });
  return true;
}

const uid = (): string => execFileSync("id", ["-u"]).toString().trim();

function launchctl(args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync("launchctl", args, { stdio: ["pipe", "pipe", "pipe"], timeout: 15000 }).toString();
    return { ok: true, out };
  } catch (err) {
    return { ok: false, out: err instanceof Error ? err.message : String(err) };
  }
}

/** True when any systemd --user unit named `<label>.{service,timer,path}` appears in `listing`. */
export function systemdListingHasLabel(listing: string, label: string): boolean {
  return listing.split("\n").some((line) => /^(.+)\.(service|timer|path)$/.exec(line.trim().split(/\s+/)[0] ?? "")?.[1] === label);
}

/** Is the service loaded? launchd on macOS, systemd --user on Linux — the same split Services.ts installs with. */
export function serviceLoaded(label: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "linux") {
    try {
      const listing = execFileSync("systemctl", ["--user", "list-units", "--all", "--type=service,timer,path", "--plain", "--no-legend"], { stdio: ["pipe", "pipe", "pipe"], timeout: 15000 }).toString();
      return systemdListingHasLabel(listing, label);
    } catch { return false; }
  }
  return launchctl(["print", `gui/${uid()}/${label}`]).ok;
}

// ── component deployers ──────────────────────────────────────────────

/** The Workflow that keeps the statusline's shared caches fresh: the renderer only reads them. */
export const STATUSLINE_REFRESH = "statusline-refresh";
/** The launchd job that runs it: the one Workflows dispatcher, which evaluates every local schedule (Workflows ISA ISC-311/312). */
export const STATUSLINE_REFRESH_LABEL = "com.lifeos.workflows-dispatcher";

export interface RefreshDeps {
  platform?: NodeJS.Platform;
  /** Is the launchd job already loaded? */
  loaded?: (label: string) => boolean;
  /** Does the loaded dispatcher execute this profile's engine and read its definitions? */
  dispatcherOwns?: (ctx: Ctx, platform: NodeJS.Platform) => boolean;
  /** Runs one argv; returns stdout or throws with the failure text. */
  run?: (argv: string[], env: Record<string, string>) => string;
  /**
   * The account's real home, the one whose launchd / systemd user domain a schedule install reaches. A `ctx.home`
   * that differs from it is a trial or sandbox install, which must not reload the real user's scheduler.
   * Left unset, it is the account's home when the real `run` is used; a caller that injects `run` cannot reach the
   * live domain, so it gets no guard (public issue #2436, @IvanLeontev-stack).
   */
  accountHome?: string;
}

export interface RefreshOutcome {
  /** What apply will do (dry run) or did. */
  actions: string[];
  /** True when the schedule is in place (or already was), or does not apply here. A false value fails the statusline probe. */
  ok: boolean;
  schedule: "skipped" | "planned" | "verified";
  detail: string;
}

/**
 * launchd starts the refresher with only the plist's environment, and schedule-install bakes the install-root variables of
 * the process that ran it into that plist. An install in a non-default config directory must hand them over, or the job
 * looks for `$HOME/.claude` every minute. The default location needs nothing, so its plist stays unchanged.
 */
export function installRootEnv(ctx: Pick<Ctx, "configRoot" | "lifeosDir" | "home">): Record<string, string> {
  if (resolve(ctx.configRoot) === resolve(join(ctx.home, ".claude"))) return {};
  return { CLAUDE_CONFIG_DIR: ctx.configRoot, LIFEOS_DIR: ctx.lifeosDir };
}

const runArgv = (argv: string[], env: Record<string, string>): string =>
  execFileSync(argv[0], argv.slice(1), { env, stdio: ["ignore", "pipe", "pipe"], timeout: 60000 }).toString();

/** One Workflow definition a component ships and schedules through the Workflows engine (the one scheduler). */
export interface ShippedWorkflow {
  /** The workflow's name; also the definition file stem. */
  name: string;
  /** What the schedule is, in the words of the dry run: "every minute". */
  cadence: string;
  /** A file in the runtime tree whose absence in both the live tree and the payload means this runtime has nothing to schedule. */
  runtime: string;
  /** Runtime directories staged from the payload on apply, before the schedule is installed. */
  stage: string[];
  noRuntime: string;
  engineMissing: string;
  noScheduler: string;
  /** True when the workflow is scheduled through the dispatcher's systemd user service on Linux (public issue #2614, @drpaulobernardy). Absent: macOS only. */
  linux?: boolean;
}

export const STATUSLINE_WORKFLOW: ShippedWorkflow = {
  name: STATUSLINE_REFRESH,
  cadence: "every minute",
  runtime: "STATUSLINE/Refresh.ts",
  stage: ["STATUSLINE", "WORKFLOWS"],
  noRuntime: "no Bun statusline renderer in this runtime — nothing to refresh",
  engineMissing: "Workflows engine not in the live tree or payload — the statusline caches will not refresh",
  noScheduler: "no scheduler for the statusline refresher on this platform (launchd is macOS-only); run `bun LIFEOS/STATUSLINE/Refresh.ts` from your own scheduler every minute",
  linux: true,
};

/**
 * Derived-file sync as a Workflow on macOS (public issue #2322, @cristbc). The launchd job it replaces watched seven whole USER
 * directories, so every write under them (ledgers, caches, the session's own memory) started DerivedSync, about a hundred
 * runs an hour. DerivedSync hashes its sources, so a five-minute poll misses no edit and starts it twelve times an hour.
 */
export const DERIVEDSYNC_WORKFLOW: ShippedWorkflow = {
  name: "derivedsync",
  cadence: "every 5 minutes",
  runtime: "TOOLS/DerivedSync.ts",
  stage: ["TOOLS", "WORKFLOWS"],
  noRuntime: "no DerivedSync.ts in this runtime — nothing to schedule",
  engineMissing: "Workflows engine not in the live tree or payload — derived files will not refresh on a schedule",
  noScheduler: "no scheduler for derivedsync on this platform (the Workflows dispatcher is launchd-only); Linux uses the systemd path unit from Services.ts",
};

function launchdArguments(output: string): string[] {
  const block = output.match(/^\s*arguments = \{\r?\n([\s\S]*?)^\s*\}/m)?.[1];
  return block?.trim().split(/\r?\n/).map((line) => line.trim().replace(/^"(.*)"$/, "$1")) ?? [];
}

function samePath(actual: string | undefined, expected: string): boolean {
  if (!actual || !actual.startsWith("/")) return false;
  if (resolve(actual) === resolve(expected)) return true;
  try { return realpathSync(actual) === realpathSync(expected); }
  catch { return false; }
}

function schedulerAccountHome(platform: NodeJS.Platform): string | undefined {
  try {
    // Bun's userInfo().homedir can reflect HOME, which is the trial home here.
    const options: ExecFileSyncOptionsWithStringEncoding = { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] };
    if (platform === "darwin")
      return execFileSync("/usr/bin/dscacheutil", ["-q", "user", "-a", "uid", uid()], options).match(/^dir:\s*(.+)$/m)?.[1].trim();
    return execFileSync("getent", ["passwd", uid()], options).trim().split(":")[5];
  } catch { return undefined; }
}

function dispatcherOwns(ctx: Ctx, platform: NodeJS.Platform): boolean {
  const script = join(ctx.lifeosDir, "WORKFLOWS", "engine", "dispatcher.ts");
  const definitions = join(ctx.lifeosDir, "USER", "WORKFLOWS");
  if (platform === "darwin") {
    const job = launchctl(["print", `gui/${uid()}/${STATUSLINE_REFRESH_LABEL}`]);
    const args = launchdArguments(job.out);
    const overrides = [...job.out.matchAll(/^\s*LIFEOS_WORKFLOWS_DIR\s*=>\s*(.*)$/gm)];
    return job.ok && samePath(args[1], script) && args[2] === "serve"
      && overrides.every((entry) => samePath(entry[1].trim(), definitions));
  }
  try {
    const unit = execFileSync("systemctl", ["--user", "show", `${STATUSLINE_REFRESH_LABEL}.service`, "-p", "MainPID", "-p", "Environment"], { encoding: "utf8", timeout: 15000 });
    const pid = unit.match(/^MainPID=([1-9]\d*)$/m)?.[1];
    const args = pid ? readFileSync(join("/proc", pid, "cmdline"), "utf8").split("\0") : [];
    return samePath(args[1], script) && args[2] === "serve" && !/\bLIFEOS_WORKFLOWS_DIR=/.test(unit);
  } catch { return false; }
}

/**
 * Put a shipped Workflow in place and scheduled. The renderer or tool it runs comes from the runtime tree and the definition
 * from the shipped USER template, so this puts the definition in place (copy-if-missing, a customised one wins) and installs
 * its schedule through the Workflows engine, the one scheduler. launchd is macOS-only; elsewhere nothing schedules it and the
 * outcome says so. A payload that predates the runtime file has nothing to do.
 */
export function installShippedWorkflow(ctx: Ctx, wf: ShippedWorkflow, deps: RefreshDeps = {}): RefreshOutcome {
  const platform = deps.platform ?? process.platform;
  const loaded = deps.loaded ?? ((label: string) => serviceLoaded(label, platform));
  const owns = deps.dispatcherOwns ?? dispatcherOwns;
  const run = deps.run ?? runArgv;
  const out: RefreshOutcome = { actions: [], ok: true, schedule: "skipped", detail: "" };
  const file = `${wf.name}.workflow.yaml`;

  const runtime = availability(wf.runtime, ctx);
  if (!runtime.inLive && !runtime.inPayload) {
    out.detail = wf.noRuntime;
    return out;
  }
  const engine = availability("WORKFLOWS/engine/schedule-install.ts", ctx);
  if (!engine.inLive && !engine.inPayload) {
    out.ok = false;
    out.detail = wf.engineMissing;
    return out;
  }
  const userDir = join(ctx.lifeosDir, "USER");
  const definition = join(userDir, "WORKFLOWS", file);
  const template = join(ctx.installRoot, "USER", "WORKFLOWS", file);
  if (!existsSync(definition) && !existsSync(template)) {
    out.ok = false;
    out.detail = `${file} is neither in ${userDir}/WORKFLOWS nor in the payload — run ScaffoldUser, then re-run this`;
    return out;
  }
  if (platform !== "darwin" && !(platform === "linux" && wf.linux === true)) {
    out.detail = wf.noScheduler;
    return out;
  }

  const schedule = join(ctx.lifeosDir, "WORKFLOWS", "engine", "schedule-install.ts");
  const copyDefinition = (): void => {
    if (existsSync(definition)) return;
    // Invariant: only a shipped definition is ever copied in, and only into the install's own USER/WORKFLOWS.
    if (!existsSync(template)) throw new Error(`invariant violated: ${file} has no shipped template at ${template}`);
    const realUser = realpathSync(userDir);
    const target = join(realUser, "WORKFLOWS", file);
    assertInstallerPath(target, realUser);
    mkdirSync(dirname(target), { recursive: true });
    copyInstallerFile(template, target, realUser);
  };
  if (!existsSync(definition)) out.actions.push(`copy ${file} from payload → ${definition}`);
  // A scratch home cannot schedule or retire jobs in the user's service domain.
  const accountHome = deps.accountHome ?? (deps.run ? undefined : schedulerAccountHome(platform));
  if (!accountHome && !deps.run) {
    out.ok = false;
    out.detail = `could not verify the account home before scheduling ${wf.name}`;
    return out;
  }
  if (accountHome !== undefined && !samePath(ctx.home, accountHome)) {
    out.detail = `${wf.name} not scheduled: ${ctx.home} is not this account's home (${accountHome}), and scheduling would reload the real user's ${STATUSLINE_REFRESH_LABEL}`;
    out.actions.push(out.detail);
    return out;
  }
  if (loaded(STATUSLINE_REFRESH_LABEL)) {
    if (!owns(ctx, platform)) {
      out.ok = false;
      out.detail = `${STATUSLINE_REFRESH_LABEL} is loaded but ownership by ${ctx.configRoot} could not be verified`;
      return out;
    }
    out.detail = `${STATUSLINE_REFRESH_LABEL} already scheduled (left as is)`;
    if (!ctx.apply) {
      out.schedule = "planned";
      out.actions.push(out.detail);
      return out;
    }
    // The schedule stays untouched, but a definition that went missing is put back, as the dry run said it would be.
    if (!existsSync(definition)) {
      try { copyDefinition(); } catch (err) {
        out.ok = false;
        out.detail = `${out.detail}; could not restore ${file}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    if (out.ok) out.schedule = "verified";
    return out;
  }
  out.actions.push(`bun ${schedule.replace(ctx.home, "~")} install ${wf.name} (${platform === "linux" ? "systemd" : "launchd"} ${STATUSLINE_REFRESH_LABEL}, ${wf.cadence})`);
  if (!ctx.apply) { out.schedule = "planned"; return out; }

  try {
    for (const dir of wf.stage) ensurePresent(dir, ctx);
    if (!existsSync(userDir)) {
      out.ok = false;
      out.detail = `${userDir} does not exist yet — run ScaffoldUser and LinkUser first`;
      return out;
    }
    copyDefinition();
    // systemctl --user needs the caller's session bus; a fresh env without these fails with "Failed to connect to user scope bus".
    const bus: Record<string, string> = {};
    if (platform === "linux") {
      for (const k of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
        const v = process.env[k];
        if (v) bus[k] = v;
      }
    }
    run([ctx.bun, schedule, "install", wf.name], { HOME: ctx.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LIFEOS_NOTIFICATION_CHANNEL: "headless", ...bus, ...installRootEnv(ctx) });
    const active = loaded(STATUSLINE_REFRESH_LABEL);
    out.ok = active && owns(ctx, platform);
    if (out.ok) out.schedule = "verified";
    out.detail = out.ok ? `${STATUSLINE_REFRESH_LABEL} loaded (${wf.cadence})`
      : active ? `${STATUSLINE_REFRESH_LABEL} is loaded but ownership by ${ctx.configRoot} could not be verified`
      : `schedule-install exited 0 but ${STATUSLINE_REFRESH_LABEL} is not loaded`;
  } catch (err) {
    out.ok = false;
    out.detail = `could not schedule ${wf.name}: ${err instanceof Error ? err.message.split("\n").slice(0, 3).join(" | ") : String(err)}`;
  }
  return out;
}

/** The statusline's refresher. The Bun renderer only reads caches; the `statusline-refresh` Workflow fills them every minute. */
export function installStatuslineRefresh(ctx: Ctx, deps: RefreshDeps = {}): RefreshOutcome {
  return installShippedWorkflow(ctx, STATUSLINE_WORKFLOW, deps);
}

// ── derivedsync (macOS: Workflow, not a launchd file watch) ──────────

/** The pre-workflow launchd job. The workflow and this job must never both run: two clocks would rebuild the derived files twice. */
export const DERIVEDSYNC_LEGACY_LABEL = "com.lifeos.derivedsync";

export interface LegacyJobDeps {
  /** Is the legacy launchd job loaded? */
  legacyLoaded?: (label: string) => boolean;
  /** Does the loaded legacy job, or its plist, name this profile? */
  legacyOwns?: (ctx: Ctx, loaded: boolean, plist: string) => boolean;
  /** Boot the legacy job out of launchd; returns whether it is gone. */
  bootout?: (label: string) => boolean;
}

const defaultBootout = (label: string): boolean => {
  const r = launchctl(["bootout", `gui/${uid()}/${label}`]);
  return r.ok || !serviceLoaded(label, "darwin");
};

function legacyOwns(ctx: Ctx, loaded: boolean, plist: string): boolean {
  const script = join(ctx.lifeosDir, "TOOLS", "DerivedSync.ts");
  const rootMatches = (key: string, value: string): boolean => {
    if (key === "CLAUDE_CONFIG_DIR" || key === "CLAUDE_PLUGIN_ROOT") return samePath(value, ctx.configRoot);
    if (key === "LIFEOS_DIR") return samePath(value, ctx.lifeosDir);
    if (key === "LIFEOS_SKILLS_DIR") return samePath(dirname(value), ctx.configRoot);
    return true;
  };
  if (loaded) {
    const job = launchctl(["print", `gui/${uid()}/${DERIVEDSYNC_LEGACY_LABEL}`]);
    if (!job.ok || !samePath(launchdArguments(job.out)[1], script)) return false;
    for (const [, key, value] of job.out.matchAll(/^\s*(\w+)\s*=>\s*(.*)$/gm)) {
      if (!rootMatches(key, value.trim())) return false;
    }
  }
  if (!existsSync(plist)) return loaded;
  try {
    assertInstallerPath(plist, ctx.home);
    const job = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8", timeout: 15000 }));
    return Array.isArray(job.ProgramArguments) && samePath(job.ProgramArguments[1], script)
      && Object.entries(job.EnvironmentVariables ?? {}).every(([key, value]) => typeof value === "string" && rootMatches(key, value));
  } catch { return false; }
}

/**
 * Retire the legacy launchd job after the workflow is scheduled, never before: an upgraded install keeps its derived files
 * fresh the whole time. Boots the job out and removes its plist from this install's LaunchAgents directory.
 */
export function retireLegacyDerivedSync(ctx: Ctx, deps: LegacyJobDeps = {}): { actions: string[]; ok: boolean; detail: string } {
  const legacyLoaded = deps.legacyLoaded ?? ((label: string) => serviceLoaded(label, "darwin"));
  const bootout = deps.bootout ?? defaultBootout;
  const plist = join(ctx.launchAgents, `${DERIVEDSYNC_LEGACY_LABEL}.plist`);
  const out = { actions: [] as string[], ok: true, detail: "no legacy launchd job to retire" };
  const isLoaded = legacyLoaded(DERIVEDSYNC_LEGACY_LABEL);
  if (!isLoaded && !existsSync(plist)) return out;
  if (!(deps.legacyOwns ?? legacyOwns)(ctx, isLoaded, plist))
    return { ...out, ok: false, detail: `legacy ${DERIVEDSYNC_LEGACY_LABEL} ownership by ${ctx.configRoot} could not be verified` };
  out.actions.push(`boot out the legacy ${DERIVEDSYNC_LEGACY_LABEL} launchd job and remove ${plist.replace(ctx.home, "~")} (the workflow replaces it)`);
  if (!ctx.apply) return out;
  if (isLoaded && !bootout(DERIVEDSYNC_LEGACY_LABEL)) {
    out.ok = false;
    out.detail = `could not boot out ${DERIVEDSYNC_LEGACY_LABEL}; the file watch and the workflow would both run`;
    return out;
  }
  // Moved aside, never deleted: a backup next to the plist is the rollback copy.
  if (existsSync(plist)) {
    assertInstallerPath(plist, ctx.home);
    renameSync(plist, `${plist}.retired-${stamp()}`);
  }
  out.detail = `${DERIVEDSYNC_LEGACY_LABEL} retired`;
  return out;
}

/** derivedsync on macOS: schedule the shipped workflow, then retire the launchd file watch it replaces. */
export function deployDerivedSyncWorkflow(ctx: Ctx, deps: RefreshDeps & LegacyJobDeps = {}): ComponentResult {
  const r: ComponentResult = { component: "derivedsync", ready: false, actions: [], blockers: [] };
  const wf = installShippedWorkflow(ctx, DERIVEDSYNC_WORKFLOW, deps);
  r.actions.push(...wf.actions);
  if (!wf.ok) {
    r.blockers.push(wf.detail);
    return r;
  }
  r.ready = true;
  if (wf.schedule === "skipped" || (ctx.apply && wf.schedule !== "verified")) return r;
  const legacy = retireLegacyDerivedSync(ctx, deps);
  r.actions.push(...legacy.actions);
  if (!ctx.apply) return r;
  r.applied = true;
  r.probe = { name: "derivedsync-scheduled", passed: legacy.ok, detail: `${wf.detail || "scheduled"}; ${legacy.detail}` };
  return r;
}

/** Does settings.json already point statusLine at the shipped LIFEOS_StatusLine.sh? A user who declined the statusline has no such command. */
export function statuslineWired(ctx: Pick<Ctx, "configRoot">): boolean {
  try {
    const settings = JSON.parse(readFileSync(join(ctx.configRoot, "settings.json"), "utf-8")) as { statusLine?: { command?: unknown } };
    const command = settings.statusLine?.command;
    return typeof command === "string" && command.includes("LIFEOS_StatusLine.sh");
  } catch { return false; }
}

/**
 * The update path (Update.md step 3, leg d). An install that updates gets the renderer from OverlaySystem and the definition
 * from ScaffoldUser, but nothing there schedules it. This does only that one thing, and only for an install whose
 * settings.json already uses the shipped statusline: it never wires statusLine, so a user who declined it gets no job.
 * Idempotent: a schedule that is already loaded is left as it is.
 */
export function refreshStatuslineOnUpdate(ctx: Ctx, deps: RefreshDeps = {}): RefreshOutcome {
  if (!statuslineWired(ctx)) {
    return { actions: [], ok: true, schedule: "skipped", detail: "statusline is not wired in settings.json — the refresher is not scheduled" };
  }
  return installStatuslineRefresh(ctx, deps);
}

/**
 * The settings.json statusLine command for the script at `scriptPath`. Claude Code runs it through a shell, so a
 * home or config root holding a space or shell metacharacter must stay one word: those paths are single-quoted
 * (with `$HOME` kept outside the quotes so it still expands). A plain path keeps the unquoted `$HOME/...` form
 * every existing install already has, so an upgrade does not rewrite it.
 */
export function statuslineCommand(scriptPath: string, home: string): string {
  const plain = (s: string) => /^[A-Za-z0-9_./:@%+,=~-]*$/.test(s);
  const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  if (scriptPath.startsWith(`${home}/`)) {
    const rel = scriptPath.slice(home.length + 1);
    return plain(home) && plain(rel) ? `$HOME/${rel}` : `"$HOME"/${sq(rel)}`;
  }
  return plain(scriptPath) ? scriptPath : sq(scriptPath);
}

/** Statusline: place the script, chmod +x, wire settings.json statusLine, schedule its cache refresher. */
function deployStatusline(ctx: Ctx): ComponentResult {
  const r: ComponentResult = { component: "statusline", ready: false, actions: [], blockers: [] };
  const av = availability("LIFEOS_StatusLine.sh", ctx);
  const scriptPath = join(ctx.lifeosDir, "LIFEOS_StatusLine.sh");
  const settingsPath = join(ctx.configRoot, "settings.json");
  // Build the settings.json command from the ACTUAL install root (ctx.lifeosDir),
  // not a hardcoded ~/.claude — a custom --config-root (e.g. ~/.claude-alt) places
  // the script under its own LIFEOS/, and the old literal pointed at the wrong tree.
  const command = statuslineCommand(scriptPath, ctx.home);

  if (!av.inLive && !av.inPayload) {
    r.blockers.push(`LIFEOS_StatusLine.sh not in live tree (${scriptPath}) or payload`);
    return r;
  }
  r.ready = true;
  if (!ctx.apply) {
    if (!av.inLive) r.actions.push(`copy LIFEOS_StatusLine.sh from payload → ${scriptPath}`);
    r.actions.push(`chmod +x ${scriptPath}`, `wire settings.json statusLine → ${command}`);
    const plan = installStatuslineRefresh(ctx);
    r.actions.push(...plan.actions);
    if (!plan.ok) r.blockers.push(plan.detail);
    return r;
  }

  try {
    ensurePresent("LIFEOS_StatusLine.sh", ctx);
    assertInstallerPath(scriptPath, ctx.configRoot);
    chmodSync(scriptPath, 0o755);

    // A populated-but-unparseable settings.json must NOT be rewritten from {} —
    // that would silently drop the user's whole config. Abort with a blocker.
    let settings: Record<string, unknown> = {};
    if (existsSync(settingsPath)) {
      try {
        settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      } catch {
        r.blockers.push(`settings.json exists but is not valid JSON — refusing to rewrite (would drop your config). Fix it, then re-run.`);
        return r;
      }
    }
    const current = settings.statusLine as Record<string, unknown> | undefined;
    // A pre-7.40.4 install wired refreshInterval: 1 — a full render (with its git
    // subprocesses) every second. Idempotency must not preserve that value, so a
    // matching command with interval 1 counts as NOT wired and is rewritten to 5
    // (public issue #1998, @hjo20).
    const alreadyWired = current?.command === command && current?.refreshInterval !== 1;
    if (!alreadyWired) {
      backup(settingsPath, ctx.configRoot);
      // ported from public PR #1772, @asdf8675309; value adapted to 5 — a 1s
      // refresh re-runs the statusline script every second for no visible gain.
      settings.statusLine = { type: "command", command, refreshInterval: 5 };
      // Atomic — never leave a half-written settings.json (public PR #1643, @elhoim)
      writeInstallerFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", ctx.configRoot);
    }
    r.applied = !alreadyWired;
    const reread = JSON.parse(readFileSync(settingsPath, "utf-8"));
    const wired = (reread.statusLine as Record<string, unknown> | undefined)?.command === command;
    let executable = false;
    try { execFileSync("test", ["-x", scriptPath]); executable = true; } catch { executable = false; }
    const refresh = installStatuslineRefresh(ctx);
    r.probe = { name: "statusline-wired", passed: wired && executable && refresh.ok, detail: `wired=${wired} executable=${executable}${alreadyWired ? " (idempotent)" : ""}; refresher: ${refresh.detail || "scheduled"}` };
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

/**
 * Merge a single Claude-Code enhancement key (spinnerTipsOverride / spinnerVerbs)
 * from the shipped `install/settings.enhancements.json` into the user's
 * settings.json — set-the-key semantics (these are whole-object settings, like
 * statusLine). Idempotent (deep-equal → skip), backup-before-write, parse-abort.
 */
function deploySettingsKey(component: Component, key: string, ctx: Ctx): ComponentResult {
  const r: ComponentResult = { component, ready: false, actions: [], blockers: [] };
  const enhPath = join(ctx.installRoot, "settings.enhancements.json");
  if (!existsSync(enhPath)) {
    r.blockers.push(`settings.enhancements.json not in payload (${enhPath}) — runtime not staged`);
    return r;
  }
  let enh: Record<string, unknown>;
  try { enh = JSON.parse(readFileSync(enhPath, "utf-8")); } catch { r.blockers.push(`${enhPath} is not valid JSON`); return r; }
  if (!(key in enh)) {
    r.blockers.push(`${key} not present in settings.enhancements.json`);
    return r;
  }
  // A user's own taste overrides the shipped neutral value: when
  // <configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/LifeOS/<key>.json exists it is
  // deployed instead. A present-but-malformed file is a blocker naming the file
  // and key, never a silent fall back to the shipped value.
  const userOverride = join(ctx.lifeosDir, "USER", "CUSTOMIZATIONS", "SKILLS", "LifeOS", `${key}.json`);
  if (key === "spinnerVerbs" && existsSync(userOverride)) {
    let ov: unknown;
    try { ov = JSON.parse(readFileSync(userOverride, "utf-8")); } catch { r.blockers.push(`${userOverride} is not valid JSON (key ${key})`); return r; }
    if (!ov || typeof ov !== "object" || !Array.isArray((ov as { verbs?: unknown }).verbs)) {
      r.blockers.push(`${userOverride} has no \`verbs\` array (key ${key})`);
      return r;
    }
    enh = { ...enh, [key]: ov };
  }
  r.ready = true;
  const settingsPath = join(ctx.configRoot, "settings.json");
  if (!ctx.apply) {
    r.actions.push(`merge settings.${key} into ${settingsPath} (backup-first, idempotent)`);
    return r;
  }
  try {
    let settings: Record<string, unknown> = {};
    if (existsSync(settingsPath)) {
      try { settings = JSON.parse(readFileSync(settingsPath, "utf-8")); }
      catch { r.blockers.push(`settings.json exists but is not valid JSON — refusing to rewrite (would drop your config).`); return r; }
    }
    const already = JSON.stringify(settings[key]) === JSON.stringify(enh[key]);
    if (!already) {
      backup(settingsPath, ctx.configRoot);
      settings[key] = enh[key];
      // Atomic — never leave a half-written settings.json (public PR #1643, @elhoim)
      writeInstallerFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", ctx.configRoot);
    }
    r.applied = !already;
    const reread = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf-8")) : {};
    const passed = JSON.stringify(reread[key]) === JSON.stringify(enh[key]);
    r.probe = { name: `${component}-merged`, passed, detail: `settings.${key} set${already ? " (idempotent)" : ""}` };
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

/**
 * Read settings.json for a write. A populated-but-unparseable file must NOT be
 * rewritten from `{}` — that would silently drop the user's whole config — so
 * that case records a blocker and returns undefined.
 */
function readSettingsForWrite(settingsPath: string, r: ComponentResult): Record<string, unknown> | undefined {
  if (!existsSync(settingsPath)) return {};
  try {
    return JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
  } catch {
    r.blockers.push("settings.json exists but is not valid JSON — refusing to rewrite (would drop your config). Fix it, then re-run.");
    return undefined;
  }
}

/** Does this settings object already carry the exact opted-in (or revoked) auto-mode shape? */
const AUTO_PROMPTS = ["skipDangerousModePermissionPrompt", "skipAutoPermissionPrompt"] as const;
type AutoModePrevious = {
  hadPermissions: boolean;
  mode?: unknown;
  skipDangerousModePermissionPrompt?: unknown;
  skipAutoPermissionPrompt?: unknown;
};

function currentAutoMode(settings: Record<string, unknown>): AutoModePrevious {
  const permissions = settings.permissions as Record<string, unknown> | undefined;
  const state: AutoModePrevious = { hadPermissions: Object.hasOwn(settings, "permissions") };
  if (permissions && Object.hasOwn(permissions, "defaultMode")) state.mode = permissions.defaultMode;
  for (const key of AUTO_PROMPTS) if (Object.hasOwn(settings, key)) state[key] = settings[key];
  return state;
}

function automodeMatches(settings: Record<string, unknown>): boolean {
  const state = currentAutoMode(settings);
  return state.mode === AUTOMODE_OPTED_IN.permissionsDefaultMode
    && AUTO_PROMPTS.every((key) => state[key] === AUTOMODE_OPTED_IN[key]);
}

/**
 * Apply the auto-mode opt-in (or its reversal) to a settings object, in place.
 *
 * Exactly three keys, in both directions. It does not touch `permissions.allow`,
 * `permissions.deny`, `permissions.ask`, or the `autoMode` prose block. 8.0.0's
 * outbound verb pre-approvals (ssh, scp, rsync, curl, git push, wrangler,
 * osascript) and its self-modification pre-authorization were removed on purpose:
 * they let a stranger's install push and ssh with no prompt, and no flag —
 * including this one — brings them back. Auto mode means "stop asking before
 * file edits and command runs", not "pre-approve reaching off this machine".
 */
export function applyAutoMode(settings: Record<string, unknown>, revoke: boolean, previous?: AutoModePrevious): Record<string, unknown> {
  const perms = settings.permissions as Record<string, unknown> | undefined;
  if (revoke) {
    const old = previous ?? { hadPermissions: !!perms, skipDangerousModePermissionPrompt: false, skipAutoPermissionPrompt: false };
    const next = { ...perms };
    if (Object.hasOwn(old, "mode")) next.defaultMode = old.mode;
    else delete next.defaultMode;
    if (old.hadPermissions || Object.keys(next).length) settings.permissions = next;
    else delete settings.permissions;
    for (const key of AUTO_PROMPTS) {
      if (Object.hasOwn(old, key)) settings[key] = old[key];
      else delete settings[key];
    }
  } else {
    settings.permissions = { ...(perms ?? {}), defaultMode: AUTOMODE_OPTED_IN.permissionsDefaultMode };
    for (const key of AUTO_PROMPTS) settings[key] = AUTOMODE_OPTED_IN[key];
  }
  return settings;
}

/**
 * automode: the informed opt-in. Writes the permission mode and the two skip
 * flags into the installed settings — and nothing else — when the installer
 * asked for it by name. `--revoke` is the documented way back off, and it is the
 * same three keys in reverse, so the reversal is as exact as the opt-in.
 *
 * This is the only component whose name must be typed: `--all` never reaches it
 * (CONSENT_ONLY_COMPONENTS).
 */
function deployAutoMode(ctx: Ctx): ComponentResult {
  const revoke = ctx.revoke;
  const r: ComponentResult = { component: "automode", ready: true, actions: [], blockers: [] };
  const settingsPath = join(ctx.configRoot, "settings.json");
  const statePath = join(ctx.configRoot, ".lifeos-automode.json");
  const change = revoke
    ? "restore the permission mode and prompt settings saved at opt-in"
    : 'set permissions.defaultMode="auto", skipDangerousModePermissionPrompt=true and skipAutoPermissionPrompt=true';

  if (!ctx.apply) {
    r.actions.push(`${revoke ? "revoke" : "apply"} auto mode in ${settingsPath} — ${change} (backup-first, idempotent; no permission rules and no autoMode prose are written)`);
    return r;
  }

  try {
    assertInstallerPath(settingsPath, ctx.configRoot);
    assertInstallerPath(statePath, ctx.configRoot);
    const settings = readSettingsForWrite(settingsPath, r);
    if (!settings) { r.ready = false; return r; }
    if (Object.hasOwn(settings, "permissions") && (!settings.permissions || typeof settings.permissions !== "object" || Array.isArray(settings.permissions)))
      throw new Error("settings.json permissions must be an object");
    const hasState = !!installerStat(statePath);
    const previous: AutoModePrevious | undefined = hasState ? JSON.parse(readFileSync(statePath, "utf8")) : undefined;
    if (hasState && typeof previous?.hadPermissions !== "boolean") throw new Error(`invalid auto-mode state in ${statePath}`);
    const before = currentAutoMode(settings);
    if (!revoke && !hasState) writeInstallerFile(statePath, JSON.stringify(before, null, 2) + "\n", ctx.configRoot, 0o600);
    if (!revoke || previous || automodeMatches(settings)) applyAutoMode(settings, revoke, previous);
    const expected = currentAutoMode(settings);
    if (!revoke && !automodeMatches(settings)) throw new Error("auto-mode settings did not match the requested opt-in");
    const changed = !isDeepStrictEqual(before, expected);
    if (changed) {
      backup(settingsPath, ctx.configRoot);
      writeInstallerFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", ctx.configRoot);
    }
    r.applied = changed;
    const reread = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    const passed = isDeepStrictEqual(currentAutoMode(reread), expected);
    if (revoke && hasState && passed) unlinkSync(statePath);
    r.probe = {
      name: revoke ? "automode-revoked" : "automode-applied",
      passed,
      detail: revoke && !hasState && changed ? "restored conservative defaults for an opt-in without saved settings"
        : `${change}${changed ? "" : " (idempotent)"}`,
    };
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

/** Agents: copyMissing the shipped agents tree into the harness agents dir (never overwrites). */
function deployAgents(ctx: Ctx): ComponentResult {
  const r: ComponentResult = { component: "agents", ready: false, actions: [], blockers: [] };
  const src = join(ctx.installRoot, "agents");
  const dst = join(ctx.configRoot, "agents");
  if (!existsSync(src) && !existsSync(dst)) {
    r.blockers.push(`agents not in payload (${src}) and not already installed (${dst})`);
    return r;
  }
  r.ready = true;
  if (!ctx.apply) {
    r.actions.push(existsSync(src) ? `copyMissing agents → ${dst} (never overwrites existing)` : `agents already present at ${dst} — no-op`);
    return r;
  }
  try {
    if (!existsSync(src)) {
      r.applied = false;
      r.probe = { name: "agents-present", passed: true, detail: `already present at ${dst} (no payload to copy)` };
      return r;
    }
    assertInstallerPath(dst, ctx.configRoot);
    const { copied, failures } = copyMissing(src, dst, ctx.configRoot);
    r.applied = copied > 0;
    r.probe = { name: "agents-copied", passed: failures.length === 0 && existsSync(dst), detail: `${copied} agent file(s) copied${failures.length ? `, ${failures.length} failed` : ""}` };
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

function deployCommands(ctx: Ctx): ComponentResult {
  const r: ComponentResult = { component: "commands", ready: false, actions: [], blockers: [] };
  const src = join(ctx.installRoot, "commands");
  const dst = join(ctx.configRoot, "commands");
  if (!existsSync(src) && !existsSync(dst)) {
    r.blockers.push(`commands not in payload (${src}) and not already installed (${dst})`);
    return r;
  }
  r.ready = true;
  const { copied, actions, failures } = deploySkillCommands(ctx.installRoot, ctx.configRoot, ctx.apply);
  r.actions = actions;
  if (failures.length) r.error = failures.join("\n");
  if (ctx.apply) {
    r.applied = copied > 0;
    r.probe = { name: "commands-copied", passed: failures.length === 0, detail: `${copied} command file(s) copied` };
  }
  return r;
}

// workflows mirrors commands: copy the payload's install/workflows/ (the public
// Workflow-tool scripts the RELEASE_MANIFEST "workflows" component promises —
// UpgradeFanout.js, invoked by the Upgrade skill by its meta.name) into the
// user's ~/.claude/workflows/, never overwriting. Existence-gated on both sides
// like commands: a payload without the dir is a blocker only when nothing is
// installed either. public issue #1953, @catchingknives
function deployWorkflows(ctx: Ctx): ComponentResult {
  const r: ComponentResult = { component: "workflows", ready: false, actions: [], blockers: [] };
  const src = join(ctx.installRoot, "workflows");
  const dst = join(ctx.configRoot, "workflows");
  if (!existsSync(src) && !existsSync(dst)) {
    r.blockers.push(`workflows not in payload (${src}) and not already installed (${dst})`);
    return r;
  }
  r.ready = true;
  if (!ctx.apply) {
    r.actions.push(existsSync(src) ? `copyMissing workflows → ${dst} (never overwrites existing)` : `workflows already present at ${dst} — no-op`);
    return r;
  }
  try {
    if (!existsSync(src)) {
      r.applied = false;
      r.probe = { name: "workflows-present", passed: true, detail: `already present at ${dst} (no payload to copy)` };
      return r;
    }
    assertInstallerPath(dst, ctx.configRoot);
    const { copied, failures } = copyMissing(src, dst, ctx.configRoot);
    r.applied = copied > 0;
    r.probe = { name: "workflows-copied", passed: failures.length === 0 && existsSync(dst), detail: `${copied} workflow file(s) copied${failures.length ? `, ${failures.length} failed` : ""}` };
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

/**
 * Probe Pulse's actual HTTP surface, not just its launchd label (public issue
 * #1873, @GRyndStone). A loaded label proves launchd accepted the plist; it says
 * nothing about whether the server bound its port — and a Pulse that loads and
 * then dies on a missing build is exactly the state users reported as "installed
 * but the dashboard is dead". This is the same two-evidence-class rule the
 * Setup/Update intents state for Pulse.
 */
function probePulseHealth(): { ok: boolean; detail: string } {
  const url = "http://127.0.0.1:31337/healthz";
  try {
    const code = execFileSync("curl", ["-fsS", "--max-time", "5", "-o", "/dev/null", "-w", "%{http_code}", url], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 15000,
    }).toString().trim();
    return { ok: code === "200", detail: `${url} → HTTP ${code || "(no status)"}` };
  } catch (err) {
    return { ok: false, detail: `${url} unreachable — the service label loaded but the server is not answering (${err instanceof Error ? err.message.split("\n")[0] : String(err)})` };
  }
}

/**
 * Delegate launchd service install to Services.ts — the single source of truth for
 * every background service. This keeps DeployComponents focused on non-launchd
 * components (settings merges, file copies) while Services.ts owns the full
 * launchd machinery.
 */
function deployViaServices(entry: LaunchdComponent, ctx: Ctx): ComponentResult {
  const component = entry.component;
  const r: ComponentResult = { component, ready: false, actions: [], blockers: [] };
  const servicesTs = ctx.registrySource ?? join(ctx.lifeosDir, "TOOLS", "Services.ts");

  // Services.ts must be present (either in live tree or staged from payload)
  const av = availability("TOOLS", ctx);
  if (!av.inLive && !av.inPayload) {
    r.blockers.push(`TOOLS not in live tree (${join(ctx.lifeosDir, "TOOLS")}) or payload`);
    return r;
  }
  r.ready = true;

  // The registry's own label — not a reconstructed one. A vendor-labelled service
  // (a third-party sidecar such as sh.brew.moshi-hook) has no com.lifeos. prefix to add back.
  const label = entry.label;

  if (!ctx.apply) {
    if (!av.inLive) r.actions.push(`stage TOOLS from payload → ${join(ctx.lifeosDir, "TOOLS")}`);
    r.actions.push(`bun ${servicesTs.replace(ctx.home, "~")} install --only ${component} --yes`);
    return r;
  }

  try {
    ensurePresent("TOOLS", ctx);
    if (!existsSync(servicesTs)) {
      r.blockers.push(`Services.ts still missing after staging: ${servicesTs}`);
      return r;
    }
    // Delegate to Services.ts. It resolves its tree from CLAUDE_CONFIG_DIR (Paths.getClaudeDir), never from
    // --config-root, so the root this install targets is handed over explicitly; otherwise a custom-root
    // install wires the services of the ambient or default profile and reports them as installed.
    const out = execFileSync("bun", [servicesTs, "install", "--only", component, "--yes"], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 120000, // some services take longer (e.g. Pulse waits for healthz)
      cwd: dirname(servicesTs),
      env: { ...process.env, CLAUDE_CONFIG_DIR: ctx.configRoot, LIFEOS_DIR: ctx.lifeosDir },
    }).toString();
    r.applied = true;
    // Confirm the job actually loaded
    const loaded = serviceLoaded(label);
    if (!loaded) {
      r.probe = { name: `${component}-loaded`, passed: false, detail: `Services.ts exit 0 but ${label} not loaded: ${out.trim().split("\n").slice(-1)[0]}` };
      return r;
    }
    // Pulse gets a second evidence class: the label is loaded AND the server answers.
    if (component === "pulse") {
      const health = probePulseHealth();
      r.probe = { name: "pulse-healthz", passed: health.ok, detail: `${label} loaded via Services.ts; ${health.detail}` };
      return r;
    }
    r.probe = { name: `${component}-loaded`, passed: true, detail: `${label} loaded via Services.ts` };
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

/**
 * helm: the reference terminal (Ghostty config layer, herdr config, shell layer, Hammerspoon
 * hotkeys) through its own installer, `LIFEOS/DOCUMENTATION/Terminal/install.sh`, which is
 * idempotent and never overwrites a user's herdr config or real files. Ghostty is the Helm
 * terminal; a Linux machine with only kitty gets the kitty layer (`--kitty`). Windows has no
 * Helm terminal, Linux needs Ghostty or kitty already installed, and a Mac needs Ghostty or
 * Homebrew to get it, so each of those reports a plain skip rather than a blocker: Helm is the
 * reference setup, never a prerequisite for LifeOS.
 */
export function helmApplicability(platform: NodeJS.Platform, hasGhostty: boolean, hasBrew = false, hasKitty = false): string | null {
  if (platform === "darwin") return hasGhostty || hasBrew ? null : "neither Ghostty nor Homebrew is installed — install one, then run Terminal/install.sh";
  if (platform === "linux") return hasGhostty || hasKitty ? null : "neither Ghostty nor kitty is installed — install Ghostty 1.4+, then run Terminal/install.sh";
  return `no Helm terminal build for ${platform}`;
}

function deployHelm(ctx: Ctx): ComponentResult {
  const r: ComponentResult = { component: "helm", ready: false, actions: [], blockers: [] };
  const script = join(ctx.lifeosDir, "DOCUMENTATION", "Terminal", "install.sh");
  if (!existsSync(script)) {
    r.blockers.push(`Helm installer missing at ${script}`);
    return r;
  }
  r.ready = true;
  const has = (cmd: string) => { try { execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }); return true; } catch { return false; } };
  const hasGhostty = has("ghostty") || existsSync("/Applications/Ghostty.app");
  const hasKitty = has("kitty") || existsSync("/Applications/kitty.app");
  const skip = helmApplicability(process.platform, hasGhostty, has("brew"), hasKitty);
  // Only a Linux machine with kitty and no Ghostty takes the kitty layer; everywhere else Helm is Ghostty.
  const useKitty = process.platform === "linux" && !hasGhostty && hasKitty;
  const args = useKitty ? [script, "--kitty"] : [script];
  if (skip) {
    r.actions.push(`skipped: ${skip}`);
    r.applied = false;
    return r;
  }
  if (!ctx.apply) {
    r.actions.push(`bash ${args.join(" ")} (${useKitty ? "kitty" : "Ghostty"} + config link, Helm.app, helm on PATH, herdr config if absent, shell layer, Hammerspoon hotkeys if installed)`);
    return r;
  }
  try {
    const out = execFileSync("bash", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 600_000, env: { ...process.env, HOME: ctx.home } }).toString();
    r.applied = true;
    const linked = useKitty ? join(ctx.home, ".config", "kitty") : join(ctx.home, ".config", "ghostty", "config.ghostty");
    r.probe = { name: "helm-installed", passed: existsSync(linked) && /✓ Done/.test(out), detail: out.trim().split("\n").slice(-1)[0] ?? "" };
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

function deploy(component: Component, ctx: Ctx): ComponentResult {
  // Non-launchd components: handled directly
  switch (component) {
    case "helm": return deployHelm(ctx);
    case "pulse-desktop": {
      const result = deployPulseDesktopDependencies(ctx.lifeosDir, ctx.apply);
      const blockers = [...result.blockers, ...result.failures];
      return { component, ready: blockers.length === 0, actions: result.actions, blockers };
    }
    case "statusline": return deployStatusline(ctx);
    case "tooltips": return deploySettingsKey("tooltips", "spinnerTipsOverride", ctx);
    case "spinnerverbs": return deploySettingsKey("spinnerverbs", "spinnerVerbs", ctx);
    case "agents": return deployAgents(ctx);
    case "commands": return deployCommands(ctx);
    case "workflows": return deployWorkflows(ctx);
    case "automode": return deployAutoMode(ctx);
  }
  // derivedsync on macOS is a Workflow on the dispatcher, not a launchd file watch (public issue #2322, @cristbc);
  // Linux keeps its systemd path unit through Services.ts.
  if (component === "derivedsync" && process.platform === "darwin") return deployDerivedSyncWorkflow(ctx);
  // Launchd components: delegate to Services.ts
  const entry = ctx.launchd.find((l) => l.component === component || l.label === component);
  if (entry) return deployViaServices(entry, ctx);
  return { component, ready: false, actions: [], blockers: [`unknown component: ${component}`] };
}

// ── selection ────────────────────────────────────────────────────────

/**
 * Turn the CLI selection into the component list to deploy.
 *
 * One rule, one place: a blanket selection (`--all`, or the no-selection dry-run
 * planning view) is exactly Setup.md step 7's default component set. Other
 * components are available only through an explicit `--components` csv.
 */
export function expandSelection(selectAll: boolean, requested: string[], _known: readonly string[]): string[] {
  return selectAll ? [...DOCUMENTED_OPTIONAL_COMPONENTS] : [...requested];
}

/**
 * Persist the install's core-service choices in the existing per-install service registry.
 *
 * Only a core service the user was asked about and said no to (`declined`, labels or short names) is added. A core
 * service that is selected or loaded leaves the list. Anything else keeps its previous state: a service the user was
 * never offered is never recorded as declined (before 2026-10-13 every unselected core service was, so the six core
 * services InstallAll now installs read as "declined" on installs that never saw the question).
 */
export function recordDeclinedServices(path: string, services: Pick<LaunchdComponent, "label" | "component" | "optIn">[], selected: string[], declined: string[], loaded: (label: string) => boolean): string[] {
  // LinkUser deliberately links the USER leg into the selected data home.
  const user = dirname(dirname(path));
  const linkedUser = installerStat(user)?.isSymbolicLink() && path === join(user, "CONFIG", "services.json");
  const root = linkedUser ? realpathSync(user) : user;
  const target = linkedUser ? join(root, "CONFIG", "services.json") : path;
  assertInstallerPath(target, root);
  const entries: Record<string, unknown>[] = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) : [];
  if (!Array.isArray(entries)) throw new Error(`${path} must be a JSON array`);
  const metadata = entries.find((entry) => Array.isArray(entry?._declined));
  const previous = new Set<string>(metadata?._declined as string[] | undefined ?? []);
  const next = new Set(previous);
  const names = (s: { label: string; component: string }) => [s.label, s.component];
  for (const service of services.filter((s) => !s.optIn)) {
    if (names(service).some((n) => declined.includes(n))) next.add(service.label);
    else if (names(service).some((n) => selected.includes(n)) || loaded(service.label)) next.delete(service.label);
  }
  const labels = [...next].sort();
  if (JSON.stringify([...previous].sort()) !== JSON.stringify(labels) || !metadata) {
    if (metadata) metadata._declined = labels;
    else entries.push({ _declined: labels });
    backup(target, root);
    writeInstallerFile(target, JSON.stringify(entries, null, 2) + "\n", root);
  }
  return labels;
}

// ── main ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const a = process.argv.slice(2);
  const home = process.env.HOME || homedir(); // public issue #1729, @umair-a11y
  const configRoot = resolve(arg(a, "--config-root") || process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const skillRoot = arg(a, "--skill-root") || join(import.meta.dir, "..");
  const apply = a.includes("--apply");
  const allowDev = a.includes("--allow-dev");
  const revoke = a.includes("--revoke");

  refuseDevInstallWrites(configRoot, [resolveLifeosDir(configRoot), join(configRoot, "settings.json")], allowDev);
  const unsafe = unsafeConfigRootReason(home, configRoot);
  if (unsafe) throw new Error(unsafe);

  const lifeosDir = resolveLifeosDir(configRoot);
  assertInstallerPath(lifeosDir, configRoot);
  const payloadRoot = existsSync(join(skillRoot, "install", "LIFEOS"))
    ? join(skillRoot, "install", "LIFEOS")
    : join(skillRoot, "install", "LifeOS");

  // Update.md step 3, leg d: only the statusline refresher's schedule, nothing else, no component selection.
  if (a.includes("--refresh-statusline")) {
    const ctx: Ctx = {
      configRoot, lifeosDir, payloadRoot, installRoot: join(skillRoot, "install"), home, launchd: [], apply, revoke: false,
      bun: /\/bun$/.test(process.execPath) ? process.execPath : join(home, ".bun", "bin", "bun"),
      launchAgents: join(home, "Library", "LaunchAgents"),
    };
    const outcome = refreshStatuslineOnUpdate(ctx);
    console.log(JSON.stringify({ ok: outcome.ok, dryRun: !apply, configRoot, ...outcome, note: apply ? undefined : "dry-run — re-run with --apply" }, null, 2));
    process.exit(outcome.ok ? 0 : 1);
  }

  // Selection: --all, or --components csv. Dry-run with no selection plans all.
  const csvFlag = (flag: string): string[] | undefined => {
    if (!a.includes(flag)) return undefined;
    const value = a[a.indexOf(flag) + 1];
    const values = value && !value.startsWith("--") ? value.split(",").map((item) => item.trim()) : [];
    if (!values.length || values.some((item) => !item)) throw new Error(`${flag} needs a comma-separated list of nonempty names`);
    return values;
  };
  const requested = csvFlag("--components");
  const declinedNow = csvFlag("--decline-services") ?? [];
  const selectAll = a.includes("--all");
  // The registry is only needed when the selection can include a launchd service.
  // A statusline-only run on a tree without the runtime should not fail on it.
  const needsRegistry = selectAll || !requested || declinedNow.length > 0 || requested.some((c) => !(NON_LAUNCHD_COMPONENTS as readonly string[]).includes(c));
  const registry = await loadLaunchdComponents(lifeosDir, payloadRoot);
  if (needsRegistry && registry.blocker) {
    console.log(JSON.stringify({ ok: false, error: registry.blocker, hint: "deploy the runtime (DeployCore.ts) or pass --skill-root at a staged release, then re-run" }, null, 2));
    process.exit(1);
  }
  const known = [...NON_LAUNCHD_COMPONENTS, ...registry.components.map((l) => l.component)];

  let selected: Component[];
  if (selectAll) {
    selected = expandSelection(true, requested ?? [], known);
  } else if (requested) {
    const unknown = requested.filter((c) => !known.includes(c) && !registry.components.some((l) => l.label === c));
    if (unknown.length) {
      console.log(JSON.stringify({ ok: false, error: `unknown component(s): ${unknown.join(", ")}`, known }, null, 2));
      process.exit(1);
    }
    selected = expandSelection(false, requested, known);
  } else if (apply) {
    console.log(JSON.stringify({ ok: false, error: "--apply needs --components <csv> or --all (opt-in: nothing deploys implicitly)", known }, null, 2));
    process.exit(1);
  } else {
    selected = expandSelection(true, [], known); // dry-run planning view
  }

  // --revoke belongs to automode and nothing else. Silently ignoring it on a
  // mixed selection would read as "the reversal ran"; refuse instead.
  const revokable = (CONSENT_ONLY_COMPONENTS as readonly string[]).filter((c) => selected.includes(c));
  if (revoke && (revokable.length === 0 || selected.length !== revokable.length)) {
    console.log(JSON.stringify({ ok: false, error: `--revoke applies only to ${CONSENT_ONLY_COMPONENTS.join(", ")} — select just that component to turn it back off`, selected }, null, 2));
    process.exit(1);
  }

  const ctx: Ctx = {
    configRoot,
    lifeosDir,
    payloadRoot,
    installRoot: join(skillRoot, "install"),
    home,
    launchd: registry.components,
    registrySource: registry.source,
    // launchd runs the plist with a minimal PATH, so ProgramArguments[0] must be an
    // absolute bun path. Prefer the interpreter running this installer; fall back to
    // the standard bun install location.
    bun: /\/bun$/.test(process.execPath) ? process.execPath : join(home, ".bun", "bin", "bun"),
    launchAgents: join(home, "Library", "LaunchAgents"),
    apply,
    revoke,
  };

  const declines = new Set<string>();
  for (const name of declinedNow) {
    const service = registry.components.find((entry) => !entry.optIn && (entry.label === name || entry.component === name));
    if (!service) throw new Error(`--decline-services names no core service: ${name}`);
    declines.add(service.label);
    declines.add(service.component);
  }
  const selectionConflicts = selected.filter((component) => declines.has(component));
  selected = selected.filter((component) => !declines.has(component));
  const results = selected.map((c) => deploy(c, ctx));
  // A blocked component (prereq absent, nothing written) is a FAILURE, not a
  // silent success — `ok` factors in blockers, error, AND probe in both modes.
  let ok = results.every((r) => r.blockers.length === 0 && !r.error && (!r.probe || r.probe.passed));
  let declined: string[] | undefined;
  let declarationError: string | undefined;
  // Record only explicit declines. A decline in this invocation wins even if the service was already loaded.
  // a core service this run never offered is not "declined" (InstallAll installs the core set).
  if (apply) {
    try { declined = recordDeclinedServices(join(ctx.lifeosDir, "USER/CONFIG/services.json"), ctx.launchd, selected, declinedNow, serviceLoaded); }
    catch (e) { declarationError = e instanceof Error ? e.message : String(e); ok = false; }
  }

  console.log(JSON.stringify({
    ok,
    dryRun: !apply,
    configRoot,
    lifeosDir: ctx.lifeosDir,
    payloadRoot: ctx.payloadRoot,
    registry: { source: registry.source, launchdServices: registry.components.length },
    selected,
    selectionConflicts,
    declined,
    declarationError,
    consentOnly: {
      components: [...CONSENT_ONLY_COMPONENTS],
      note: "never included by --all or the default plan; deploys only when named in --components, after the installer says yes (Setup.md step 7)",
    },
    results,
    note: apply ? undefined : "dry-run — re-run with --apply --components <csv> after the user opts in",
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

// Guarded so the tests can import the pure helpers without running the CLI.
if (import.meta.main) {
  main().catch((err) => {
    console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
    process.exit(1);
  });
}
