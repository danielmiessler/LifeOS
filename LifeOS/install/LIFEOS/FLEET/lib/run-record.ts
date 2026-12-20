import { existsSync, fsyncSync, ftruncateSync, readSync, fstatSync, closeSync, readFileSync, readdirSync, renameSync, writeSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { isRegularFile, openAppendNoFollow, writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import type { CheckSpec } from "./repo";
import { RUN_ID, stayReason, textHoldsSecret, unsafeEntry, type Staged, type WorkerRunner } from "./worker";

type Settings = {
  agent: string; model: string; effort: string; lane?: string; timeoutMs: number; net: "off" | "local";
  oomRetry?: boolean; broker?: string[]; parkId?: string; verifyVite?: string[]; verifyReverse?: string; checkBase?: string;
};
export type RunRecord = {
  runId: string; host: string; ssh: string; cwd: string; build: boolean;
  staged: Pick<Staged, "shipped" | "stayed" | "bytes" | "hashes"> & {
    runner: WorkerRunner; git?: Pick<NonNullable<Staged["git"]>, "root" | "key" | "base">;
  };
  settings: Settings; checks?: CheckSpec[]; account?: string;
  // Where the account's sign-in is held, fixed at the pick: a reattach never re-reads it from today's inventory.
  accountHeld?: "mac" | "box";
  // The provider account id of the Mac-held Codex login lent to this run, fixed when it was lent: every renewal the
  // run is given is checked against it.
  accountId?: string;
  binding: { session_id: string | null; agent_id: string | null } | null;
  startMs: number; startCommit: string | null; eventsStart: number; localBytes: number; remoteBytes: number;
  brokerRowsLost?: number; // Includes unresolved attempts. Absent on runs started before loss accounting survived reattach.
  brokerVersion?: 2; // The staged supervisor understands rotating ports and publishes the agent deadline.
  brokerPort?: number;
  brokerExpiresAt?: number;
  caps?: import("./run-caps").RunCaps;
  // Renew admission against the original package limits, even when the retry can use the whole box.
  packageCaps?: import("./run-caps").RunCaps;
  packagePrefix?: string;
  packageSize?: import("./run-caps").RunSize;
  staging?: boolean; stagingFailure?: string; stagingOwner?: string; relaunched?: boolean;
  published?: { verdict: string; digest: string; retryPark?: string };
  collected?: { limited: boolean; timedOut: boolean; sessionsDir: string | null; fault: string | null };
  promptBytes: number; parkOwner?: number; streamEnded?: boolean;
};

export function runRecordFor(staged: Staged, settings: Settings, meta: Omit<RunRecord, "runId" | "host" | "ssh" | "staged" | "settings" | "remoteBytes">): RunRecord {
  const { agent, model, effort, lane, timeoutMs, net, broker, parkId } = settings;
  const { git, shipped, stayed, bytes, hashes } = staged;
  return {
    cwd: meta.cwd, build: meta.build, checks: meta.checks, account: meta.account, accountHeld: meta.accountHeld, accountId: meta.accountId, binding: meta.binding,
    startMs: meta.startMs, startCommit: meta.startCommit, eventsStart: meta.eventsStart, localBytes: meta.localBytes,
    brokerPort: meta.brokerPort, brokerVersion: meta.brokerVersion, brokerExpiresAt: meta.brokerExpiresAt,
    packageCaps: settings.oomRetry ? meta.packageCaps : undefined,
    caps: meta.caps, packagePrefix: meta.packagePrefix, packageSize: meta.packageSize, staging: meta.staging, stagingOwner: meta.stagingOwner, promptBytes: meta.promptBytes, parkOwner: meta.parkOwner,
    runId: staged.id, host: staged.host.name, ssh: staged.host.ssh, remoteBytes: 0, brokerRowsLost: meta.brokerRowsLost ?? 0,
    settings: { agent, model, effort, lane, timeoutMs, net, broker, parkId, oomRetry: settings.oomRetry, verifyVite: settings.verifyVite, verifyReverse: settings.verifyReverse,
      checkBase: settings.checkBase },
    staged: { shipped, hashes, stayed: stayed.map(({ path, why }) => ({ path, why })), bytes, runner: staged.runner ?? "codex",
      git: git && { root: git.root, key: git.key, base: git.base } },
  };
}

export function saveRun(path: string, record: RunRecord) {
  const json = JSON.stringify(record);
  if (textHoldsSecret(Buffer.from(json))) throw new Error("credential-shaped value in Fleet run metadata");
  writeFileNoFollow(path, json + "\n", { mode: 0o600, durable: true });
}

export function readRun(path: string): RunRecord {
  if (!isRegularFile(path)) throw new Error("missing Fleet run record");
  const r = JSON.parse(readFileSync(path, "utf8")) as RunRecord;
  if (typeof r.runId !== "string" || !RUN_ID.test(r.runId) || !isAbsolute(r.cwd)
    || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(r.settings.agent) || typeof r.build !== "boolean"
    || ![r.startMs, r.eventsStart, r.localBytes, r.remoteBytes, r.promptBytes].every(n => Number.isSafeInteger(n) && n >= 0)
    || (r.brokerRowsLost !== undefined && (!Number.isSafeInteger(r.brokerRowsLost) || r.brokerRowsLost < 0))
    || (r.brokerPort !== undefined && (!Number.isInteger(r.brokerPort) || r.brokerPort < 1024 || r.brokerPort > 65535))
    || (r.brokerVersion !== undefined && (r.brokerVersion !== 2 || !r.brokerPort || !r.caps))
    || (r.brokerExpiresAt !== undefined && !Number.isSafeInteger(r.brokerExpiresAt))
    || r.localBytes < r.eventsStart + r.remoteBytes
    || (r.published && (!r.collected || !r.streamEnded || !/^[a-f0-9]{64}$/.test(r.published.digest)))
    || (r.settings.parkId !== undefined && !/^[A-Za-z0-9._-]{1,160}$/.test(r.settings.parkId))
    || r.staged.shipped.some(p => unsafeEntry(p) || !p || p === "." || stayReason(p))
    || (r.staged.git && (!isAbsolute(r.staged.git.root) || !(r.cwd === r.staged.git.root || r.cwd.startsWith(r.staged.git.root + "/"))))) {
    throw new Error("invalid Fleet run record");
  }
  return r;
}

export function findRun(root: string, id: string) {
  if (!RUN_ID.test(id)) throw new Error("invalid Fleet run id");
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !/^[\w.-]+$/.test(dir.name)) continue;
    const slugDir = join(root, dir.name);
    for (const name of readdirSync(slugDir)) {
      if (!/^fleet-run(?:-[\w-]+)?\.json$/.test(name)) continue;
      const path = join(slugDir, name);
      try {
        const record = readRun(path);
        if (record.runId === id) return { slug: dir.name, path, record };
      } catch { /* an unrelated or concurrently removed record */ }
    }
  }
  throw new Error(`no Fleet run record for ${id}`);
}

export type Recovery = ReturnType<typeof findRun>;

function runPaths(dir: string, agent: string) {
  const other = join(dir, `fleet-run-${agent.toLowerCase()}.json`);
  return { primary: join(dir, "fleet-run.json"), other, lock: other + ".lock" };
}

/** `dead`: the id of a run status found dead, whose record is kept aside as `<record>.stale-<time>` instead of refusing. */
export function lockRun(dir: string, agent: string, recovery?: Recovery, dead?: string) {
  const { primary, other, lock } = runPaths(dir, agent);
  // Two agents may share a slug, but never an events file.
  const owner = tryKernelLock(lock);
  if (owner.status !== "held") throw new Error(`Fleet coordinator lock ${owner.status} for ${agent}`);
  ftruncateSync(owner.fd, 0);
  writeSync(owner.fd, `${process.pid}\n`);
  let shared: ReturnType<typeof tryKernelLock> | undefined;
  const release = () => { if (shared?.status === "held") shared.release(); owner.release(); };
  try {
    if (recovery) {
      const path = join(dir, basename(recovery.path));
      if (path !== primary && path !== other) throw new Error("invalid Fleet record path");
      const current = readRun(path);
      if (current.runId !== recovery.record.runId) throw new Error("Fleet run already collected");
      recovery.record = current;
      return { path, release };
    }
    for (const path of [other, primary]) {
      if (!existsSync(path)) continue;
      let previous: RunRecord | undefined;
      try { previous = readRun(path); } catch (error) { if (path === primary) throw error; }
      if (path === primary && previous!.settings.agent.toLowerCase() !== agent.toLowerCase()) continue;
      if (previous && dead && previous.runId === dead) { renameSync(path, `${path}.stale-${Date.now()}`); continue; }
      throw new Error(`reattach the previous Fleet run for ${agent} before starting another${previous ? ` (fleet reattach ${previous.runId})` : ""}`);
    }
    shared = tryKernelLock(primary + ".lock");
    return { path: shared.status === "held" && !existsSync(primary) ? primary : other, release };
  } catch (error) { release(); throw error; }
}

/** The live process holding this agent's run lock in `dir`, with the pid it wrote, or null when no one holds it. Creates nothing. */
export function runLockHolder(dir: string, agent: string): { pid: number | null } | null {
  const { lock } = runPaths(dir, agent);
  if (!existsSync(lock)) return null;
  const probe = tryKernelLock(lock);
  if (probe.status === "held") probe.release();
  if (probe.status !== "busy") return null;
  const pid = Number(readFileSync(lock, "utf8").trim());
  return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null };
}

/** A detached unit can outlive its local lock file. Local runs leave only the lock and their output. */
export function lockedAgents(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir);
  const agents = new Set(files.flatMap(name => /^fleet-run-([a-z][a-z0-9_-]{0,31})\.json\.lock$/.exec(name)?.[1] ?? []));
  for (const name of files) {
    if (!/^fleet-run(?:-[\w-]+)?\.json$/.test(name)) continue;
    try { agents.add(readRun(join(dir, name)).settings.agent.toLowerCase()); }
    catch { /* a record being replaced or removed */ }
  }
  return [...agents];
}

/** This agent's run record in `dir`, wherever lockRun placed it, or null when there is none or it cannot be read. */
export function agentRun(dir: string, agent: string): RunRecord | null {
  const { primary, other } = runPaths(dir, agent);
  for (const path of [other, primary]) {
    if (!existsSync(path)) continue;
    try {
      const record = readRun(path);
      if (record.settings.agent.toLowerCase() === agent.toLowerCase()) return record;
    } catch { /* a record being replaced or not this agent's */ }
  }
  return null;
}

export function eventLog(file: string, path: string, record: RunRecord) {
  const fd = openAppendNoFollow(file, { read: true });
  const length = fstatSync(fd).size;
  if (length < record.eventsStart + record.remoteBytes) { closeSync(fd); throw new Error("truncated Fleet events file"); }
  // Remote bytes are copied unchanged. The file length is the crash-safe cursor, even between an append and SIGKILL.
  let offset = record.remoteBytes + (record.streamEnded ? 0 : Math.max(0, length - record.localBytes));
  function write(bytes: Buffer) {
    let at = 0;
    while (at < bytes.length) {
      const n = writeSync(fd, bytes, at, bytes.length - at);
      if (!n) throw new Error("short Fleet event write");
      at += n;
    }
  }
  function local(line: string) {
    // Broker rows share this log. Checkpoint their boundary before appending so they never count as box output.
    const bytes = Buffer.from(line);
    record.localBytes = fstatSync(fd).size + bytes.length;
    record.remoteBytes = offset;
    fsyncSync(fd);
    saveRun(path, record);
    write(bytes);
  }
  return {
    start: offset,
    remote(bytes: Buffer, synthetic = false) {
      const raw = synthetic ? bytes.subarray(0, -1) : bytes;
      write(raw);
      offset += raw.length;
      if (synthetic) local("\n");
    },
    local,
    end(endBytes: number) {
      // SIGKILL can also land immediately before writing the separator. Repair that side of the boundary.
      const length = fstatSync(fd).size, last = Buffer.alloc(1);
      if (length && readSync(fd, last, 0, 1, length - 1) && last[0] !== 10) local("\n");
      fsyncSync(fd);
      record.localBytes = fstatSync(fd).size;
      record.remoteBytes = endBytes;
      record.streamEnded = true;
      saveRun(path, record);
    },
    close() { closeSync(fd); },
  };
}
