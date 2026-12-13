/**
 * What a fleet box runs for one heavy command a busy coordinator sent out (Fleet ISA F30, ISC-1502). Copied into the run
 * folder beside claude-play.ts, whose sandbox it uses, and run by the box's own bun; it imports nothing but node builtins
 * and that file.
 *
 *   bun command-play.ts <runDir> '<{"argv":[...],"sub":"<folder in the checkout>","install":true|false}>'
 *
 * The command runs in <runDir>/work (the checkout) inside the same deny-by-default sandbox a Claude run gets: the box's
 * home, its logins and every other folder are closed; the checkout, the run's home and tmp are writable. Before the
 * command starts, the sandbox is proven to hold (confinementFault), and `bun install --frozen-lockfile` runs first when the
 * checkout carries a bun lockfile, because node_modules never travels. Output passes straight through.
 *
 * Two lines on stderr are the protocol with the coordinator (lib/command.ts): `FLEET-COMMAND-FAULT <why>` with exit 222 when
 * the box could not run the command (the coordinator then runs it at home, in full), and `FLEET-COMMAND-STARTED` just
 * before the command itself starts. stdin is the lifeline: when the SSH connection closes, the command's group is killed
 * and the run folder goes.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { join } from "node:path";
import { confinementFault, sandboxPrefix, type Box } from "./claude-play.ts";

export const FAULT_EXIT = 222;

/** The whole environment the command gets: an allowlist, never the SSH login's (ISC-1502). Pure. */
export function commandEnv(run: string, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "LANG", "LC_ALL", "TERM", "USER", "LOGNAME", "SHELL"]) if (from[k]) env[k] = from[k]!;
  return { ...env, HOME: join(run, "home"), TMPDIR: join(run, "tmp"), BUN_INSTALL_CACHE_DIR: join(run, "tmp", "bun-cache"), CI: "1", LIFEOS_FLEET_COMMAND: "1" };
}

/** True when the checkout needs its packages installed before the command: a package.json with a bun lockfile. Pure. */
export function needsInstall(work: string, exists: (p: string) => boolean = existsSync): boolean {
  return exists(join(work, "package.json")) && (exists(join(work, "bun.lock")) || exists(join(work, "bun.lockb")));
}

/** A child's end as one exit code: its own code, or 128 plus the signal's number. Pure. */
export function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  const n = signal ? (osConstants.signals as Record<string, number>)[signal] : undefined;
  return 128 + (n ?? 15);
}

async function main(): Promise<void> {
  const [dir, specJson] = process.argv.slice(2);
  // The lifeline is armed before anything else, so a dropped connection during the sandbox check or the install still
  // ends every process this run started and removes its folder (Sol audit 2026-12-12, finding 6).
  let current: ReturnType<typeof spawn> | null = null;
  let ending = false;
  const removeRunDir = () => {
    if (!dir) return;
    const open = (p: string) => { try { if (!lstatSync(p).isDirectory()) return; chmodSync(p, 0o700); for (const n of readdirSync(p)) open(join(p, n)); } catch { /* gone */ } };
    open(dir); try { rmSync(dir, { recursive: true, force: true }); } catch { /* fleet clean sweeps it */ }
  };
  const killGroup = (sig: NodeJS.Signals) => { try { if (current?.pid) process.kill(-current.pid, sig); } catch { /* gone */ } };
  const end = (code: number) => {
    if (ending) return;
    ending = true;
    killGroup("SIGTERM");
    setTimeout(() => { killGroup("SIGKILL"); removeRunDir(); process.exit(code); }, 1000);
  };
  process.stdin.on("end", () => end(137));
  process.stdin.resume();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => end(143));
  const fault = (why: string): never => { console.error("FLEET-COMMAND-FAULT " + why); removeRunDir(); process.exit(FAULT_EXIT); };
  let spec: { argv?: unknown; sub?: unknown };
  try { spec = JSON.parse(specJson ?? "{}"); } catch { return fault("the spec is not JSON"); }
  const argv = spec.argv;
  if (!dir || !Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === "string")) return fault("needs a run dir and a command");
  const sub = typeof spec.sub === "string" ? spec.sub : "";
  if (sub.startsWith("/") || sub.split("/").includes("..")) return fault("the working folder leaves the checkout");
  const realHome = realpathSync(homedir()), run = realpathSync(dir), work = join(run, "work");
  for (const d of ["home", "tmp"]) mkdirSync(join(run, d), { recursive: true, mode: 0o700 });
  const box: Box = { os: process.platform === "darwin" ? "macos" : "linux", realHome, run, work, audit: false };
  const prefix = sandboxPrefix(box);
  const held = confinementFault(box, prefix, join(realHome, ".config", "fleet", "claude-oauth-token"));
  if (held) return fault("the sandbox does not hold (" + held + ")");
  const env = commandEnv(run);
  const cwd = sub ? join(work, sub) : work;
  if (needsInstall(work)) {
    current = spawn(prefix[0]!, [...prefix.slice(1), "bun", "install", "--frozen-lockfile"], { cwd: work, env, detached: true, stdio: ["ignore", 2, 2] });
    const installed = await new Promise<number>((res) => { current!.on("error", () => res(127)); current!.on("close", (c, s) => res(exitCodeOf(c, s))); });
    current = null;
    if (ending) return;
    if (installed !== 0) return fault("bun install --frozen-lockfile exited " + installed);
  }
  // On Linux bubblewrap's own --chdir is the checkout root; a subfolder is entered by the shell bubblewrap starts.
  const inner = box.os === "linux" && sub ? ["/bin/sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", cwd, ...(argv as string[])] : (argv as string[]);
  if (ending) return;
  const child = spawn(prefix[0]!, [...prefix.slice(1), ...inner], { cwd, env, detached: true, stdio: ["ignore", "inherit", "inherit"] });
  current = child;
  // Started is said only once the process exists, so a launch failure is a fault the coordinator runs at home.
  child.on("spawn", () => console.error("FLEET-COMMAND-STARTED"));
  child.on("error", (e) => fault("the command did not start: " + e.message));
  child.on("close", (code, signal) => end(exitCodeOf(code, signal)));
}

if (import.meta.main) void main();
