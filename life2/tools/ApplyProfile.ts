#!/usr/bin/env bun
// ApplyProfile: install LifeOS side by side at the profile's config root and layer the Life2 customizations on top.
//   bun life2/tools/ApplyProfile.ts --profile <path> --machine <id> [--apply] [--json]
// Dry run by default and always JSON. With --apply it executes the plan in order and stops at the first failing run step.
// It never edits a shell rc file; the PATH line to add yourself is printed as `alias_hint`.
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  aliasHint,
  buildPlanDetailed,
  generatedSteps,
  isProtectedPath,
  isUnder,
  mergeWeatherOff,
  mergeZoneGuard,
  type Env,
  type Step,
} from "../lib/plan.ts";
import { ProfileError, loadProfile, selectMachine, type Machine, type Profile } from "../lib/profile.ts";

export interface RunResult {
  exit: number;
  stdout: string;
  stderr: string;
}
/** `env` is the step's own environment; the runner merges it over the process environment. */
export type Runner = (argv: string[], env: Record<string, string>) => RunResult;

export interface StepReport {
  id: string;
  status: "planned" | "ok" | "unchanged" | "skipped" | "skip-edited" | "failed" | "not-run";
  detail?: string;
}

export interface Report {
  dry_run: boolean;
  ok: boolean;
  steps: StepReport[];
  skipped_edited: string[];
  alias_hint: string;
}

export function realRunner(home: string): Runner {
  return (argv, env) => {
    const r = Bun.spawnSync(argv, {
      env: { ...(process.env as Record<string, string>), ...env, HOME: home },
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
}): Report {
  const { profile: p, machine: m, env, apply } = opts;
  const read = opts.read ?? readOrNull;
  const plan = buildPlanDetailed(p, m, env, read);
  const { configRoot, dataHome } = plan;
  const hint = aliasHint(p, env, configRoot);
  const skipped = [...plan.skipped_edited];

  if (!apply) {
    return {
      dry_run: true,
      ok: true,
      steps: plan.steps.map((s) => ({ id: s.id, status: "planned" as const })),
      skipped_edited: skipped,
      alias_hint: hint,
    };
  }

  const runner = opts.runner ?? realRunner(env.home);

  /** Every concrete write, copy and move target must sit under the config root or data home, never a protected root. */
  const guard = (abs: string): string => {
    const ok = (isUnder(abs, configRoot) || isUnder(abs, dataHome)) && !isProtectedPath(abs, env.home);
    if (!ok) throw new Error(`refusing to write outside the config root and data home: ${abs}`);
    if (abs.split("/").includes("..")) throw new Error(`refusing a path with "..": ${abs}`);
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

  const settingsPath = `${configRoot}/settings.json`;
  const settingsSteps = plan.steps.filter((s) => s.kind === "settings");
  const patch = (settings: Record<string, unknown>, which: "zoneguard" | "statusline-weather-off") =>
    which === "zoneguard" ? mergeZoneGuard(settings, configRoot) : mergeWeatherOff(settings);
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
        const r = runner(step.argv, step.env);
        const out = tail(r.stdout + (r.stderr ? "\n" + r.stderr : ""), step.advisory ? 4000 : 600);
        if (r.exit !== 0 && !step.advisory) return { status: "failed", detail: `exit ${r.exit}: ${out}` };
        return { status: "ok", detail: step.advisory ? `exit ${r.exit}: ${out}` : undefined };
      }
      case "write":
        return { status: writeBytes(guard(`${configRoot}/${step.relPath}`), step.content, step.mode) };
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
        guard(step.from);
        guard(step.to);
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
        if (!r.changed) return { status: "unchanged" };
        writeBytes(settingsPath, JSON.stringify(r.settings, null, 2) + "\n");
        return { status: "ok" };
      }
      case "render": {
        if (!expanded) {
          const prompt = read(`${configRoot}/LIFEOS/LIFEOS_SYSTEM_PROMPT.md`);
          if (prompt === null) return { status: "failed", detail: "upstream system prompt not found after install-all" };
          const g = generatedSteps(p, m, env, read, prompt);
          expanded = new Map(g.steps.map((s) => [s.id, s]));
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
  return { dry_run: false, ok: !failed, steps: reports, skipped_edited: skipped, alias_hint: hint };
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
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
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
