import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { lifeosDir, loadRoster, runOn, sshTransport } from "./roster";
import { readRun, type RunRecord } from "./run-record";
import type { Transport } from "./types";
import { stopUnitCommand, unitStateCommand } from "./unit";

export type BuildLook =
  | { kind: "staging" | "finished" }
  | { kind: "running"; stop(cwd: string): Promise<void> }
  | { kind: "gone"; why: string }
  | { kind: "result"; result: Record<string, unknown> };

export type Builds = {
  dir(slug: string): string;
  /** `host`: Worker's `--host`, `auto` or a roster machine. A local delta review runs without one. */
  /** `checkBase`: the clean commit the build's checks judge its change against, when the checkout starts elsewhere. */
  start(o: { slug: string; lane: string; cwd: string; brief: string; host: string; oomRetry?: boolean; readOnly?: boolean; localReview?: boolean; verifyVite?: string[]; verifyReverse?: string;
    checkBase?: string }, launchFd: number): Promise<void>;
  look(slug: string, lane: string): Promise<BuildLook>;
};

export const launchFile = (dir: string) => join(dir, "launch.lock");

export async function launchWorker(dir: string, args: string[], fd: number, brief?: string) {
  const log = openSync(join(dir, "orchestrator-launch.log"), "a", 0o600);
  let input: number | undefined;
  try {
    if (brief !== undefined) {
      const path = join(dir, "launch.stdin");
      input = openSync(path, "wx+", 0o600);
      unlinkSync(path);
      const bytes = Buffer.from(brief);
      for (let pos = 0; pos < bytes.length;) {
        const count = writeSync(input, bytes, pos, bytes.length - pos, pos);
        if (!count) throw new Error("short worker brief write");
        pos += count;
      }
    }
    // The child inherits the flock before it can be scheduled, even if the parent dies inside spawn.
    const child = spawn(process.execPath, args, { detached: true, stdio: [input ?? "ignore", log, log, fd] });
    await once(child, "spawn");
    child.unref();
  } finally {
    if (input !== undefined) closeSync(input);
    closeSync(log);
  }
}

function originalBox(record: RunRecord) {
  const box = loadRoster().machines.find(m => m.name === record.host);
  if (!box || box.self || box.os !== "linux" || box.ssh !== record.ssh) throw new Error("original Linux host is no longer enrolled");
  return box;
}

export async function onBox(record: RunRecord, transport: Transport = sshTransport): Promise<"staging" | "running" | "finished" | "gone"> {
  const box = originalBox(record);
  const { code, out } = await runOn(transport, box, unitStateCommand(record.runId));
  const state = out.trim();
  if (code !== 0 || !(state === "running" || state === "finished" || state === "gone" || state === "staging")) {
    throw new Error(`cannot determine Fleet run ${record.runId} on ${box.name}`);
  }
  return state;
}

async function inspect(dir: string, lane: string, transport: Transport, resume: (id: string, fd: number) => Promise<void>): Promise<BuildLook> {
  const knownLaunch = existsSync(launchFile(dir));
  const laneFile = `fleet-run-${lane}.json`;
  const checkpoint = existsSync(join(dir, "fleet-run.json")) || existsSync(join(dir, laneFile));
  const launchLock = knownLaunch || checkpoint ? tryKernelLock(launchFile(dir)) : undefined;
  if (launchLock?.status === "unavailable") throw new Error("cannot inspect launch lock");
  const owner = launchLock?.status === "busy" ? undefined : tryKernelLock(join(dir, laneFile + ".lock"));
  try {
    if (owner?.status === "unavailable") throw new Error("cannot inspect Fleet coordinator lock");
    const attached = launchLock?.status === "busy" || owner?.status === "busy";
    const files = readdirSync(dir);
    if (files.includes(`${lane}-result.json`)) {
      const result = (await import("../../TOOLS/Worker")).inspectRun(dir, lane);
      if (result.kind !== "result") throw new Error("unreadable Fleet result");
      return result;
    }
    const name = files.find(f => f === "fleet-run.json" || f === laneFile);
    if (!name) {
      if (attached) return { kind: "staging" };
      // Worktree builds must checkpoint before their first box write. Older launches lack the inherited lock.
      if (!knownLaunch) throw new Error("no verifiable Fleet launch or run record");
      return { kind: "gone", why: "parent process exited before staging" };
    }
    const record = readRun(join(dir, name));
    if (record.settings.agent.toLowerCase() !== lane) throw new Error("Fleet run lane mismatch");
    const state = await onBox(record, transport);
    if (state === "gone" && !record.staging && !attached) return { kind: "gone", why: `${record.runId} absent on ${record.host}` };
    if (!attached && launchLock?.status === "held") {
      if (owner?.status === "held") owner.release();
      await resume(record.runId, launchLock.fd);
    }
    if (state === "running") return { kind: state, stop: async cwd => {
      if (!record.build || record.cwd !== cwd) throw new Error("worker record does not match the repair checkout");
      const { code } = await runOn(transport, originalBox(record), stopUnitCommand(record.runId));
      if (code !== 0) throw new Error(`could not stop Fleet run ${record.runId} on ${record.host}`);
    } };
    return { kind: state === "gone" ? "staging" : state };
  } finally {
    if (owner?.status === "held") owner.release();
    if (launchLock?.status === "held") launchLock.release();
  }
}

export function workerBuilds(transport: Transport = sshTransport, spawnWorker = launchWorker): Builds {
  const dir = (slug: string) => join(lifeosDir(), "MEMORY", "WORK", slug);
  const worker = join(import.meta.dir, "..", "..", "TOOLS", "Worker.ts");
  const fleet = join(import.meta.dir, "..", "Fleet.ts");
  return {
    dir,
    start: ({ slug, lane, cwd, brief, host, oomRetry, readOnly, localReview, verifyVite, verifyReverse, checkBase }, fd) => spawnWorker(dir(slug), [
      worker, lane, "--slug", slug, "--cwd", cwd,
      ...(localReview && readOnly ? [] : ["--host", host, "--worktree"]),
      ...(oomRetry ? ["--oom-retry"] : []),
      ...(readOnly ? ["--mode", "ask"] : []),
      ...(verifyReverse ? ["--verify-reverse", verifyReverse] : []),
      ...(checkBase ? ["--check-base", checkBase] : []),
      ...(verifyVite ? ["--verify-vite", JSON.stringify(verifyVite)] : []),
    ], fd, brief),
    look: (slug, lane) => inspect(dir(slug), lane, transport, (id, fd) => spawnWorker(dir(slug), [fleet, "reattach", id], fd)),
  };
}
