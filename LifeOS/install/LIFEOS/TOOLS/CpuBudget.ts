/**
 * @version 1.1.0.2
 * CpuBudget — how much of the Mac a background check may take, so no check ever pegs it.
 *
 * A check (an eval, a verify pass, a harvest transcription) runs beside the principal's own work and other sessions.
 * Two limits hold together:
 *   - threads: a quarter of the cores per call, since whisper otherwise takes every core;
 *   - priority: the first call moves the process to macOS background priority (`taskpolicy -b`).
 *     Children inherit it and yield to foreground work even when multiple checks run concurrently.
 *
 *   import { checkThreads } from "LIFEOS/TOOLS/CpuBudget.ts";
 *   spawn(["whisper", wav, "--threads", String(checkThreads()), ...])
 */
import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";

let backgrounded = false;

/** Moves this process, and every child it starts from now on, to background priority. Idempotent; macOS only. */
export function backgroundSelf(): boolean {
  if (backgrounded) return true;
  if (process.platform !== "darwin" || process.env.LIFEOS_CHECK_FOREGROUND === "1") return false;
  backgrounded = spawnSync("/usr/sbin/taskpolicy", ["-b", "-p", String(process.pid)], { stdio: "ignore" }).status === 0;
  return backgrounded;
}

/** A quarter of the machine's cores, at least 2, split across `share` parallel workers; backgrounds the caller. */
export function checkThreads(share = 1): number {
  backgroundSelf();
  const budget = Math.max(2, Math.floor(availableParallelism() / 4));
  return Math.max(1, Math.floor(budget / Math.max(1, share)));
}
