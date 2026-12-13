#!/usr/bin/env bun
// ApplyProfile: install LifeOS side by side at the profile's config root and layer the Life2 customizations on top.
//   bun life2/tools/ApplyProfile.ts --profile <path> --machine <id> [--apply] [--json]
// Dry run by default and always JSON. With --apply it executes the plan in order and stops at the first failing run step.
// It never edits a shell rc file; the PATH line to add yourself is printed as `alias_hint`.
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
  aliasHint,
  buildPlanDetailed,
  generatedSteps,
  isProtectedPath,
  isUnder,
  mergeSessionEnd,
  mergeDataHome, mergeWeatherOff,
  mergeZoneGuard,
  AGENTSVIEW_VERSION_PATH,
  UPSTREAM_PROMPT_REL,
  type Env,
  type ServicePlan,
  type Step,
} from "../lib/plan.ts";
import { ProfileError, expandHome, homeDir, isProtectedReal, loadProfile, selectMachine, type Machine, type Profile } from "../lib/profile.ts";

export interface RunResult {
  exit: number;
  stdout: string;
  stderr: string;
}
/** `env` is the step's own environment; the runner merges it over the process environment. */
export type Runner = (argv: string[], env: Record<string, string>) => RunResult;

export interface StepReport {
  id: string;
  status: "planned" | "ok" | "advisory-failed" | "unchanged" | "skipped" | "skip-edited" | "failed" | "not-run";
  detail?: string;
}

export interface Report {
  dry_run: boolean;
  ok: boolean;
  steps: StepReport[];
  skipped_edited: string[];
  /** Advisory lines: what Pulse will and will not honour, the records-roots state, the pending agentsview pin. */
  notes: string[];
  /** The decline list InstallAll was given, as settled on apply; null in a dry run or when install-all did not get that far. */
  services: ServiceReport | null;
  alias_hint: string;
}

export interface ServiceReport {
  /** Core services upstream offers in this install. */
  core: string[];
  /** Profile decline labels that upstream offers, as core labels. */
  declined: string[];
  /** Profile decline labels upstream does not offer here; not passed to InstallAll. */
  not_offered: string[];
  /** Core services the profile did not decline, declined anyway because the install is side by side. */
  deferred_to_cutover: string[];
}

/**
 * After InstallAll, side by side: null when its --json report shows that no core service was set up, else why the
 * step fails. InstallAll re-reads the service list after its own steps, so a core row that appeared mid-run would
 * be a target there even though the probe before it did not list it.
 */
export function setUpServices(installAllStdout: string): string | null {
  let rep: { steps?: { name?: string; status?: string }[]; services?: { targets?: unknown } | null };
  try {
    rep = JSON.parse(installAllStdout);
  } catch {
    return "cannot confirm that InstallAll set up no core service: its report is not JSON";
  }
  const targets = Array.isArray(rep?.services?.targets) ? (rep.services!.targets as unknown[]).map(String) : null;
  const core = rep?.steps?.find((s) => s?.name === "CoreServices");
  if (targets === null || !core) return "cannot confirm that InstallAll set up no core service: its report has no services or CoreServices step";
  if (targets.length || core.status !== "skipped")
    return `InstallAll set up core services side by side: ${targets.join(", ") || `CoreServices ${core.status}`}`;
  return null;
}

export const SERVICES_DRY_NOTE =
  "core services: decline labels are matched against upstream's service list on apply; side by side, every core service is deferred to cutover";

/** Settles InstallAll's decline list from the probe output (`Services.ts status --json`). Throws on unreadable output. */
export function settleServices(probeStdout: string, plan: ServicePlan): ServiceReport {
  const rows = JSON.parse(probeStdout) as unknown;
  if (!Array.isArray(rows)) throw new Error("not a JSON array");
  const core = rows
    .filter((r): r is { label: string; optIn: boolean } => typeof r?.label === "string" && r?.optIn === false)
    .map((r) => r.label);
  if (!core.length) throw new Error("no core services listed");
  const short = (l: string) => l.replace(/^com\.lifeos\./, "");
  const match = (name: string) => core.find((l) => l === name || short(l) === name);
  const declined: string[] = [];
  const notOffered: string[] = [];
  for (const n of plan.decline) {
    const l = match(n);
    if (l === undefined) notOffered.push(n);
    else if (!declined.includes(l)) declined.push(l);
  }
  const deferred = plan.deferCore ? core.filter((l) => !declined.includes(l)) : [];
  return { core, declined, not_offered: notOffered, deferred_to_cutover: deferred };
}

/**
 * Inherited variables that would point upstream tools at another install: every LIFEOS_*, PROJECTS_DIR, CLAUDE_CONFIG_DIR.
 * LIFEOS_ACCEPT_RESPONSIBILITY is kept: it is the operator's own yes to the bootstrap's no-warranty question (upstream
 * 10.0 refuses to run without a terminal or that answer), never a path.
 */
const INHERITED_PATH_VAR = /^(LIFEOS_(?!ACCEPT_RESPONSIBILITY$).*|PROJECTS_DIR|CLAUDE_CONFIG_DIR)$/;

/** A child's environment: the parent's without inherited install paths, then the step's own, then HOME. */
export function childEnv(parent: Record<string, string | undefined>, step: Record<string, string>, home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !INHERITED_PATH_VAR.test(k)) out[k] = v;
  return { ...out, ...step, HOME: home };
}

export function realRunner(home: string): Runner {
  return (argv, env) => {
    const r = Bun.spawnSync(argv, {
      env: childEnv(process.env, env, home),
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    return { exit: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };
}

export function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

const tail = (s: string, n = 600) => (s.length > n ? "..." + s.slice(-n) : s).trim();

export function applyProfile(opts: {
  profile: Profile;
  machine: Machine;
  env: Env;
  apply: boolean;
  runner?: Runner;
  read?: (absPath: string) => string | null;
  /** Clock for the pin's detected_at. */
  now?: () => Date;
}): Report {
  const { profile: p, machine: m, env, apply } = opts;
  const read = opts.read ?? readOrNull;
  const plan = buildPlanDetailed(p, m, env, read);
  const { configRoot, dataHome } = plan;
  const hint = aliasHint(p, env, configRoot);
  const skipped = [...plan.skipped_edited];
  const doctorStep = plan.steps.find((x) => x.id === "doctor");
  const notes: string[] = [];
  if (doctorStep?.kind === "run" && doctorStep.doctor) {
    notes.push(...doctorStep.doctor.notes);
    if (doctorStep.doctor.pin) notes.push(`agentsview pin: the version will be read from ${doctorStep.doctor.pin.url} on apply`);
  }

  if (!apply && plan.steps.some((s) => s.kind === "run" && s.services)) notes.push(SERVICES_DRY_NOTE);

  if (!apply) {
    return {
      dry_run: true,
      ok: true,
      steps: plan.steps.map((s) => ({ id: s.id, status: "planned" as const })),
      skipped_edited: skipped,
      notes,
      services: null,
      alias_hint: hint,
    };
  }
  let services: ServiceReport | null = null;

  const runner = opts.runner ?? realRunner(env.home);

  const ci = env.platform !== "linux";
  /** Resolve symlinks in the nearest existing ancestor; the not-yet-existing tail is appended unchanged. */
  const real = (abs: string, followLast = true): string => {
    let cur = followLast ? abs : dirname(abs);
    const tail: string[] = followLast ? [] : [basename(abs)];
    for (;;) {
      if (existsSync(cur)) break;
      try {
        lstatSync(cur);
        throw new Error(`refusing a dangling symlink: ${cur}`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      const up = dirname(cur);
      if (up === cur) break;
      tail.unshift(basename(cur));
      cur = up;
    }
    return [realpathSync(cur).replace(/\\/g, "/").replace(/\/$/, ""), ...tail].join("/");
  };
  const realRoots = [real(configRoot), real(dataHome)];

  /**
   * Every concrete write, copy and move target must resolve (through symlinks) to a place under the real config
   * root or real data home, and never under a real protected root. `followLast:false` is for moves, which act
   * on a link itself rather than on what it points to.
   */
  const guard = (abs: string, followLast = true): string => {
    if (abs.split("/").includes("..")) throw new Error(`refusing a path with "..": ${abs}`);
    const lexical = (isUnder(abs, configRoot, ci) || isUnder(abs, dataHome, ci)) && !isProtectedPath(abs, env.home);
    if (!lexical) throw new Error(`refusing to write outside the config root and data home: ${abs}`);
    const r = real(abs, followLast);
    const inside = realRoots.some((root) => isUnder(r, root, ci));
    const protectedHit = isProtectedReal(r, env.home);
    if (!inside || protectedHit) throw new Error(`refusing ${abs}: it resolves to ${r}, outside the config root and data home or inside a protected root`);
    return abs;
  };

  const writeBytes = (abs: string, content: string, mode?: number): "ok" | "unchanged" => {
    guard(abs);
    const existing = readOrNull(abs);
    if (existing === content) {
      if (mode !== undefined && (statSync(abs).mode & 0o777) !== mode) {
        chmodSync(abs, mode);
        return "ok";
      }
      return "unchanged";
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    if (mode !== undefined) chmodSync(abs, mode);
    return "ok";
  };

  /**
   * Read the agentsview version through the runner (curl, so tests need no network) and record it. An unreachable
   * or unreadable agentsview is a note, never a failure, and writes nothing. An unchanged pin keeps its detected_at.
   */
  const detectPin = (url: string, relPath: string): string => {
    let version: string | null = null;
    try {
      const r = runner(["curl", "-fsS", "-m", "5", url], {});
      if (r.exit === 0) {
        const v = (JSON.parse(r.stdout) as { version?: unknown }).version;
        if (typeof v === "string" && v.trim() !== "") version = v.trim();
      }
    } catch {
      // handled below as unreachable
    }
    // Only the version lookup is advisory. A refused or failing write below is deliberately not caught: the
    // symlink guard must be able to stop the run, so it surfaces as a failed step.
    if (version === null) return `agentsview pin: not written, ${url} did not answer with a version`;
    const abs = `${configRoot}/${relPath}`;
    const baseUrl = url.slice(0, url.length - AGENTSVIEW_VERSION_PATH.length);
    let detectedAt = (opts.now ?? (() => new Date()))().toISOString();
    try {
      const prior = JSON.parse(readOrNull(abs) ?? "null");
      if (prior && prior.version === version && prior.url === baseUrl && typeof prior.detected_at === "string") detectedAt = prior.detected_at;
    } catch {
      // an unreadable prior pin is replaced
    }
    const st = writeBytes(guard(abs), JSON.stringify({ version, detected_at: detectedAt, url: baseUrl }, null, 2) + "\n");
    return `agentsview pin: ${version} (${st === "ok" ? "written" : "unchanged"})`;
  };

  const settingsPath = `${configRoot}/settings.json`;
  const overlayPath = `${configRoot}/LIFEOS/USER/CONFIG/settings.user.json`;
  const settingsSteps = plan.steps.filter((s) => s.kind === "settings");
  const patch = (settings: Record<string, unknown>, which: "zoneguard" | "session-end" | "data-home" | "statusline-weather-off") =>
    which === "zoneguard"
      ? mergeZoneGuard(settings, configRoot)
      : which === "session-end"
        ? mergeSessionEnd(settings, configRoot)
        : which === "data-home"
          ? mergeDataHome(settings, dataHome, configRoot)
          : mergeWeatherOff(settings);
  const loadSettings = (): Record<string, unknown> => {
    const text = readOrNull(settingsPath);
    if (text === null) return {};
    const v = JSON.parse(text);
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("settings.json is not an object");
    return v;
  };
  let backedUp = false;

  let expanded: Map<string, Step> | null = null;

  const exec = (step: Step): { status: StepReport["status"]; detail?: string } => {
    switch (step.kind) {
      case "marker":
        return { status: "ok" };
      case "run": {
        let argv = step.argv;
        let servicesLine: string | undefined;
        if (step.services) {
          // Fails closed: without upstream's list the side-by-side deferral cannot be applied.
          const pr = runner(step.services.probe, step.env);
          try {
            if (pr.exit !== 0) throw new Error(`exit ${pr.exit}: ${tail(pr.stderr || pr.stdout, 300)}`);
            services = settleServices(pr.stdout, step.services);
          } catch (e) {
            return { status: "failed", detail: `cannot read upstream's core services: ${(e as Error).message}` };
          }
          const all = [...services.declined, ...services.deferred_to_cutover];
          if (all.length) argv = [...argv, "--decline-services", all.join(",")];
          servicesLine =
            `declined: ${services.declined.join(", ") || "none"}; not-offered: ${services.not_offered.join(", ") || "none"}; ` +
            `deferred-to-cutover: ${services.deferred_to_cutover.join(", ") || "none"}`;
        }
        let base: { status: StepReport["status"]; detail?: string };
        try {
          const r = runner(argv, step.env);
          const out = tail(r.stdout + (r.stderr ? "\n" + r.stderr : ""), step.advisory ? 4000 : 600);
          base =
            r.exit !== 0
              ? { status: step.advisory ? "advisory-failed" : "failed", detail: `exit ${r.exit}: ${out}` }
              : { status: "ok", detail: step.advisory ? `exit 0: ${out}` : undefined };
          if (r.exit === 0 && step.services?.deferCore) {
            const why = setUpServices(r.stdout);
            if (why) base = { status: "failed", detail: why };
          }
        } catch (e) {
          if (!step.advisory) throw e;
          base = { status: "advisory-failed", detail: (e as Error).message };
        }
        if (servicesLine) base = { status: base.status, detail: [servicesLine, base.detail].filter(Boolean).join("\n") };
        if (!step.doctor) return base;
        const notes = [...step.doctor.notes];
        const pin = step.doctor.pin;
        if (pin) notes.push(detectPin(pin.url, pin.relPath));
        return { status: base.status, detail: [base.detail, ...notes].filter(Boolean).join("\n") };
      }
      case "write":
        return { status: writeBytes(guard(`${configRoot}/${step.relPath}`), step.content, step.mode) };
      case "patch": {
        const abs = guard(`${configRoot}/${step.relPath}`);
        const text = readOrNull(abs);
        if (text === null) return { status: "skipped", detail: `${step.relPath} not installed` };
        if (text.includes(step.replace)) return { status: "unchanged" };
        const at = text.indexOf(step.find);
        if (at < 0 || text.indexOf(step.find, at + 1) >= 0)
          return { status: "skipped", detail: `${step.relPath} no longer has the expected line once; upstream changed it, check whether the fix is still needed` };
        writeBytes(abs, text.slice(0, at) + step.replace + text.slice(at + step.find.length));
        return { status: "ok" };
      }
      case "diff": {
        // -f: never ask; -F 0: no fuzz, so a diff never lands on lines it was not written for.
        const base = ["patch", "-p1", "-s", "-f", "-F", "0", "-d", configRoot, "-i", step.patchFile];
        if (runner([...base, "-R", "--dry-run"], {}).exit === 0) return { status: "unchanged" };
        const check = runner([...base, "-N", "--dry-run"], {});
        if (check.exit !== 0)
          return { status: "skipped", detail: `${step.patchFile.split("/").pop()} no longer applies cleanly; upstream changed those lines, check whether the fix is still needed` };
        const r = runner([...base, "-N"], {});
        return r.exit === 0 ? { status: "ok" } : { status: "failed", detail: `patch exit ${r.exit}: ${tail(r.stdout + r.stderr, 300)}` };
      }
      case "copy": {
        const pairs = step.files
          ? step.files.map((f) => ({ from: `${step.from}/${f.from}`, to: `${step.to}/${f.to}`, mode: f.mode }))
          : [{ from: step.from, to: step.to, mode: undefined as number | undefined }];
        let changed = false;
        for (const f of pairs) {
          guard(f.to);
          if (!existsSync(f.from)) return { status: "failed", detail: `missing source ${f.from}` };
          if (statSync(f.from).isDirectory()) {
            mkdirSync(f.to, { recursive: true });
            cpSync(f.from, f.to, { recursive: true });
            changed = true;
            continue;
          }
          const same = existsSync(f.to) && readFileSync(f.from).equals(readFileSync(f.to));
          if (!same) {
            mkdirSync(dirname(f.to), { recursive: true });
            copyFileSync(f.from, f.to);
            changed = true;
          }
          if (f.mode !== undefined && (statSync(f.to).mode & 0o777) !== f.mode) {
            chmodSync(f.to, f.mode);
            changed = true;
          }
        }
        return { status: changed ? "ok" : "unchanged" };
      }
      case "move": {
        guard(step.from, false);
        guard(step.to, false);
        if (!existsSync(step.from)) {
          return step.optional ? { status: "skipped", detail: "not installed" } : { status: "failed", detail: `missing ${step.from}` };
        }
        if (existsSync(step.to)) return { status: "failed", detail: `destination exists: ${step.to}` };
        mkdirSync(dirname(step.to), { recursive: true });
        renameSync(step.from, step.to);
        return { status: "ok" };
      }
      case "settings": {
        guard(settingsPath);
        if (!backedUp) {
          backedUp = true;
          if (existsSync(settingsPath)) {
            let probe = loadSettings();
            let would = false;
            for (const s of settingsSteps) {
              if (s.kind !== "settings") continue;
              const r = patch(probe, s.patch);
              would ||= r.changed;
              probe = r.settings;
            }
            const backup = `${settingsPath}.life2-backup-${env.stamp}`;
            if (would && !existsSync(backup)) copyFileSync(settingsPath, guard(backup));
          }
        }
        const r = patch(loadSettings(), step.patch);
        if (r.changed) writeBytes(settingsPath, JSON.stringify(r.settings, null, 2) + "\n");
        // Upstream rebuilds settings.json from settings.system.json plus the USER overlay at session start after an
        // upgrade (MergeSettings.ts). env and preferences are not installer-owned keys there, so a patch written only
        // to settings.json is lost. Mirror these two into the overlay; hooks are installer-owned and survive.
        let overlayChanged = false;
        if (step.patch === "data-home" || step.patch === "statusline-weather-off") {
          const text = readOrNull(overlayPath);
          const current = text === null ? {} : JSON.parse(text);
          if (typeof current !== "object" || current === null || Array.isArray(current))
            return { status: "failed", detail: "USER/CONFIG/settings.user.json is not an object" };
          const o = patch(current, step.patch);
          if (o.changed) {
            const backup = `${overlayPath}.life2-backup-${env.stamp}`;
            if (text !== null && !existsSync(backup)) copyFileSync(overlayPath, guard(backup));
            writeBytes(guard(overlayPath), JSON.stringify(o.settings, null, 2) + "\n");
            overlayChanged = true;
          }
        }
        return { status: r.changed || overlayChanged ? "ok" : "unchanged" };
      }
      case "render": {
        if (!expanded) {
          const prompt = read(`${configRoot}/${UPSTREAM_PROMPT_REL}`);
          if (prompt === null) return { status: "failed", detail: "upstream system prompt not found after install-all" };
          const g = generatedSteps(p, m, env, read, prompt);
          expanded = new Map(g.steps.map((s) => [s.id, s]));
          if (g.pulse) expanded.set(g.pulse.id, g.pulse);
          for (const f of g.skipped_edited) if (!skipped.includes(f)) skipped.push(f);
        }
        const concrete = expanded.get(step.id);
        if (concrete) return exec(concrete);
        if (step.target === "generated" && skipped.includes(step.relPath)) return { status: "skip-edited" };
        return { status: "unchanged" };
      }
    }
  };

  const reports: StepReport[] = [];
  let failed = false;
  for (const step of plan.steps) {
    if (failed) {
      reports.push({ id: step.id, status: "not-run" });
      continue;
    }
    let r: { status: StepReport["status"]; detail?: string };
    try {
      r = exec(step);
    } catch (e) {
      r = { status: "failed", detail: (e as Error).message };
    }
    reports.push({ id: step.id, status: r.status, ...(r.detail ? { detail: r.detail } : {}) });
    if (r.status === "failed") failed = true;
  }
  return { dry_run: false, ok: !failed, steps: reports, skipped_edited: skipped, notes, services, alias_hint: hint };
}

export function stampNow(d = new Date()): string {
  const z = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${z(d.getUTCMonth() + 1)}${z(d.getUTCDate())}-${z(d.getUTCHours())}${z(d.getUTCMinutes())}${z(d.getUTCSeconds())}`;
}

function main(argv: string[]): number {
  const val = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const profilePath = val("--profile");
  const machineId = val("--machine");
  if (!profilePath || !machineId) {
    console.error("usage: ApplyProfile.ts --profile <path> --machine <id> [--apply] [--json]");
    return 2;
  }
  const repoRoot = resolve(import.meta.dir, "..", "..");
  const home = homeDir();
  const skillsDir = `${repoRoot}/LifeOS/install/skills`;
  try {
    const profile = loadProfile(profilePath, existsSync(skillsDir) ? readdirSync(skillsDir) : undefined);
    const machine = selectMachine(profile, machineId);
    const platform = (["darwin", "win32", "linux"] as const).find((x) => x === process.platform) ?? "linux";
    const apply = argv.includes("--apply");
    const report = applyProfile({ profile, machine, env: { home, repoRoot, platform, stamp: stampNow() }, apply });
    if (report.dry_run || argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const s of report.steps) console.log(`${s.status.padEnd(11)} ${s.id}${s.detail ? `  ${s.detail}` : ""}`);
      for (const f of report.skipped_edited) console.log(`skip-edited ${f} (edited by hand; left as is)`);
      console.log(`\nAdd the launcher to your PATH yourself:\n  ${report.alias_hint}`);
    }
    return report.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof ProfileError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
