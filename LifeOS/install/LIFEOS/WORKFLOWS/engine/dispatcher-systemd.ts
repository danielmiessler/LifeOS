/**
 * The Workflows dispatcher as a systemd --user service, for Linux hosts (no launchd there). ISA ISC-343.
 *
 * Same process, environment and restart pacing as `dispatcherPlist`: a long-lived `dispatcher.ts serve`.
 *   KeepAlive + ThrottleInterval 30 → Restart=always, RestartSec=30. `always`, not `on-failure`, because `serve` exits 0
 *                                     when its engine source changes and must come back on the new code.
 *   AbandonProcessGroup             → KillMode=process, so a dispatcher restart never kills the runs it started.
 * The unit text comes from `TOOLS/lib/SystemdUser.ts` renderService, which refuses control characters in every field,
 * so no install-root value can inject a directive. Every effect is injectable (unit directory, systemctl) so tests never
 * reach a real user manager. Called only through schedule-install.ts's platform switch.
 *
 * public issue #2460, @jdrolls; public PR #2491, @m8ryx
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { renderService, type UnitSpec } from "../../TOOLS/lib/SystemdUser.ts";
import { writeFileAtomic } from "./ledger.ts";
import { defaultPath, HEADLESS_CHANNEL } from "./schedule.ts";

export type Systemctl = (args: string[]) => { code: number; stderr: string };

/** `systemctl --user`, synchronously. A non-interactive shell often lacks XDG_RUNTIME_DIR, without which the user bus is unreachable. */
export function realSystemctl(args: string[]): { code: number; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env };
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  if (!env.XDG_RUNTIME_DIR && uid >= 0 && existsSync(`/run/user/${uid}`)) env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  try {
    const p = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "pipe", stderr: "pipe", env });
    return { code: p.exitCode ?? 1, stderr: p.stderr.toString().slice(0, 300) };
  } catch (error) {
    // No systemctl at all (a container without systemd): a failed call the caller reports, never an unhandled throw.
    return { code: 127, stderr: String(error).slice(0, 300) };
  }
}

export interface SystemdDispatcherOptions {
  label: string;
  /** The dispatcher.ts the unit runs. */
  dispatcher: string;
  home?: string;
  bun?: string;
  path?: string;
  /** The install-root variables (installRootEnv), baked in as the plist bakes them. */
  extraEnv?: Record<string, string>;
  /** XDG_STATE_HOME of the installing process, when set. */
  stateHome?: string;
  /** Where the unit file goes; `~/.config/systemd/user` by default. */
  unitDir?: string;
  systemctl?: Systemctl;
  /** false writes the unit without touching the user manager. */
  load?: boolean;
}

export const unitName = (label: string) => `${label}.service`;

export function logsDir(home: string = homedir(), stateHome?: string): string {
  return join(stateHome || join(home, ".local", "state"), "lifeos", "logs");
}

export function dispatcherUnitSpec(opts: SystemdDispatcherOptions): UnitSpec {
  const home = opts.home ?? homedir();
  const path = opts.path ?? defaultPath(home);
  const logs = logsDir(home, opts.stateHome);
  return {
    label: opts.label,
    description: "LifeOS Workflows dispatcher (evaluates every local time trigger)",
    // The PATH lookup, not this process's execPath, for the same reason as the plist.
    exec: [opts.bun ?? Bun.which("bun", { PATH: path }) ?? process.execPath, opts.dispatcher, "serve"],
    logPath: join(logs, `${opts.label}.out.log`),
    errLogPath: join(logs, `${opts.label}.err.log`),
    environment: { ...(opts.extraEnv ?? {}), PATH: path, HOME: home, LIFEOS_NOTIFICATION_CHANNEL: HEADLESS_CHANNEL },
    schedule: { kind: "daemon", restartSec: 30 },
    killMode: "process",
  };
}

export function dispatcherUnit(opts: SystemdDispatcherOptions): string {
  return renderService(dispatcherUnitSpec(opts), { env: {} });
}

function unitTarget(opts: SystemdDispatcherOptions): string {
  const dir = opts.unitDir ?? join(opts.home ?? homedir(), ".config", "systemd", "user");
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  const path = join(real, unitName(opts.label));
  invariant(dirname(path) === real, `Unit path escapes the systemd user directory: ${path}`);
  return path;
}

export interface SystemdResult { unitPath: string; loaded: boolean }

export function installSystemd(opts: SystemdDispatcherOptions): SystemdResult {
  const unitPath = unitTarget(opts);
  const spec = dispatcherUnitSpec(opts);
  mkdirSync(dirname(spec.logPath), { recursive: true });
  writeFileAtomic(unitPath, renderService(spec, { env: {} }));
  if (opts.load === false) return { unitPath, loaded: false };
  const systemctl = opts.systemctl ?? realSystemctl;
  const unit = unitName(opts.label);
  // restart, not start: a unit already running picks up the rewritten file; KillMode=process keeps its runs alive.
  for (const args of [["daemon-reload"], ["enable", unit], ["restart", unit]]) {
    const r = systemctl(args);
    invariant(r.code === 0, `systemctl --user ${args.join(" ")} failed (${r.code}): ${r.stderr}`);
  }
  return { unitPath, loaded: systemctl(["is-active", "--quiet", unit]).code === 0 };
}

/** Leaves a current, active unit alone (a restart costs a minute of clock); reinstalls a missing, stale or stopped one. */
export function ensureSystemd(opts: SystemdDispatcherOptions): SystemdResult {
  const unitPath = unitTarget(opts);
  const current = existsSync(unitPath) && readFileSync(unitPath, "utf8") === dispatcherUnit(opts);
  const running = opts.load !== false && (opts.systemctl ?? realSystemctl)(["is-active", "--quiet", unitName(opts.label)]).code === 0;
  if (current && (running || opts.load === false)) return { unitPath, loaded: running };
  return installSystemd(opts);
}

export function uninstallSystemd(opts: SystemdDispatcherOptions): { unitPath: string; removed: boolean } {
  const unitPath = unitTarget(opts);
  const systemctl = opts.systemctl ?? realSystemctl;
  if (opts.load !== false) systemctl(["disable", "--now", unitName(opts.label)]);
  const removed = existsSync(unitPath);
  if (removed) rmSync(unitPath, { force: true });
  if (opts.load !== false) systemctl(["daemon-reload"]);
  return { unitPath, removed };
}
