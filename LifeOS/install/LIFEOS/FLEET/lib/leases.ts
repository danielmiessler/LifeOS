/**
 * Placement leases (Fleet ISA ISC-246). A worker run placed on a fleet machine holds a lease on it for as long as the
 * coordinator process that started it lives, so runs that start together spread across the fleet instead of all
 * reading the same Fleet check and landing on one machine. One file, `MEMORY/STATE/fleet/leases.json`, changed only
 * under an exclusive lock file. Local heavy work shares that file and lock, with liveness based on its holder and
 * heartbeat instead of the placement timeout.
 */
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { RESOURCE_LIMITS } from "../../WORKFLOWS/engine/admission";
import { lifeosDir } from "./roster";
import { pickWorkerHost, RUN_SIZE, type HostPick, type WorkerRunner } from "./worker";
import type { FleetState, Machine } from "./types";

export interface Lease { id: string; item: string; host: string; runner: WorkerRunner; pid: number | null; cores: number; ramGb: number; at: string }
export interface LocalLease { id: string; item: string; pid: number; at: string; heartbeat: string }
interface LeaseFile { leases: Lease[]; local: LocalLease[] }
export type Alive = (pid: number) => boolean;

export const leasesPath = (): string => join(lifeosDir(), "MEMORY", "STATE", "fleet", "leases.json");
export const LOCAL_LEASE_ENV = "LIFEOS_LOCAL_HEAVY_LEASE";
export const LOCAL_HEARTBEAT_MS = 60_000;
/** A lease with no holder process yet is dropped after five minutes; any lease after the longest a worker run may take. */
const NO_HOLDER_MS = 5 * 60_000;
const LONGEST_MS = 6 * 3_600_000;
const LOCK_STALE_MS = 10_000;

/** Every coordinator runs as this user, so EPERM means the id now belongs to another user's process: the holder is gone. */
export const pidAlive: Alive = (pid) => {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** The leases still held: a holder still alive, or no holder yet and young. Pure given `alive`. */
export function liveLeases(all: Lease[], nowMs: number, alive: Alive = pidAlive): Lease[] {
  return all.filter((l) => {
    const age = nowMs - Date.parse(l.at);
    if (!(age < LONGEST_MS)) return false;
    return l.pid === null ? age < NO_HOLDER_MS : alive(l.pid);
  });
}

export function readLeases(path = leasesPath()): Lease[] {
  try { return readLeaseFile(path).leases; } catch { return []; }
}

function readLeaseFile(path: string): LeaseFile {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as Partial<LeaseFile>;
    return { leases: Array.isArray(v.leases) ? v.leases : [], local: Array.isArray(v.local) ? v.local : [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { leases: [], local: [] };
  }
}

function writeLeases(path: string, { leases, local }: LeaseFile): void {
  for (const l of leases) invariant(typeof l.id === "string" && typeof l.host === "string" && l.host !== "" && !Number.isNaN(Date.parse(l.at)), "every lease names its machine and time");
  for (const l of local) invariant(typeof l.id === "string" && l.item.length > 0 && validPid(l.pid) && Number.isFinite(Date.parse(l.at)) && Number.isFinite(Date.parse(l.heartbeat)), "every local lease names its item, holder and heartbeat");
  invariant(local.length <= RESOURCE_LIMITS.heavy, "local leases fit the heavy cap");
  invariant(new Set([...leases, ...local].map((l) => l.id)).size === leases.length + local.length, "lease ids are unique");
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(local.length ? { leases, local } : { leases }, null, 1) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run `fn` holding the lease lock. A lock older than ten seconds belongs to a holder that died mid-change, and is taken. */
export function withLeaseLock<T>(path: string, fn: () => T): T;
export function withLeaseLock<T>(path: string, fn: () => T, tryOnly: true): T | null;
export function withLeaseLock<T>(path: string, fn: () => T, tryOnly = false): T | null {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  for (let i = 0; i < 300; i++) {
    let fd: number;
    try { fd = openSync(lock, "wx"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true }); } catch { /* gone already */ }
      if (tryOnly) return null;
      pause(10);
      continue;
    }
    try {
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      return fn();
    } finally { rmSync(lock, { force: true }); }
  }
  throw new Error("the Fleet lease lock stayed held for three seconds");
}

export type Reserved = HostPick & { lease?: Lease };

/**
 * Pick a machine for one run and lease it, in one step under the lock, so the next run's pick already counts this one.
 * `item` names the run (its slug and lane); a second reservation for an item still leased is refused.
 */
export function reserveHost(want: string, o: { item: string; runner?: WorkerRunner; pid?: number | null; roster?: Machine[]; state?: FleetState | null; nowMs?: number; alive?: Alive; path?: string; size?: { cores: number; ramGb: number }; os?: "macos" | "linux" }): Reserved {
  invariant(o.item.trim() !== "", "a lease names its run");
  const path = o.path ?? leasesPath();
  const nowMs = o.nowMs ?? Date.now();
  const size = o.size ?? RUN_SIZE;
  return withLeaseLock(path, () => {
    const file = readLeaseFile(path);
    const held = liveLeases(file.leases, nowMs, o.alive);
    const dup = held.find((l) => l.item === o.item);
    if (dup) return { ok: false as const, reason: `${o.item} already runs on ${dup.host}` };
    const pick = pickWorkerHost(want, { roster: o.roster, state: o.state, nowMs, runner: o.runner, placed: held, size, os: o.os });
    if (!pick.ok) { writeLeases(path, { ...file, leases: held }); return pick; }
    const lease: Lease = { id: randomUUID(), item: o.item, host: pick.host.name, runner: o.runner ?? "codex", pid: o.pid ?? null, cores: size.cores, ramGb: size.ramGb, at: new Date(nowMs).toISOString() };
    writeLeases(path, { ...file, leases: [...held, lease] });
    return { ...pick, lease };
  });
}

/** Give a lease back. Releasing one already gone is a no-op. */
export function releaseLease(id: string, path = leasesPath()): void {
  withLeaseLock(path, () => {
    const file = readLeaseFile(path);
    const leases = file.leases.filter(l => l.id !== id);
    const local = file.local.filter(l => l.id !== id);
    if (leases.length !== file.leases.length || local.length !== file.local.length) writeLeases(path, { leases, local });
  });
}

/** The machine a run's lease names, while it is held. */
export function leasedHost(item: string, o: { path?: string; nowMs?: number; alive?: Alive } = {}): string | null {
  return liveLeases(readLeases(o.path), o.nowMs ?? Date.now(), o.alive).find((l) => l.item === item)?.host ?? null;
}

function validPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0;
}

function liveLocal(local: LocalLease[], nowMs: number, alive: Alive): LocalLease[] {
  return local.filter(l => validPid(l.pid) && nowMs - Date.parse(l.heartbeat) < LOCAL_HEARTBEAT_MS && alive(l.pid));
}

export function readLiveLocalLeases(path = leasesPath(), nowMs = Date.now(), alive = pidAlive): LocalLease[] {
  return liveLocal(readLeaseFile(path).local, nowMs, alive);
}

/** A full lane or busy lock returns immediately. Running workflow keys cover runs started without a lease. */
export function tryAcquireLocal(item: string, pid: number, o: { path?: string; nowMs?: number; alive?: Alive; running?: readonly string[] } = {}): LocalLease | null {
  invariant(item.trim() !== "" && validPid(pid), "local heavy work needs an item and holder PID");
  const path = o.path ?? leasesPath();
  return withLeaseLock(path, () => {
    const nowMs = o.nowMs ?? Date.now();
    const file = readLeaseFile(path);
    const local = liveLocal(file.local, nowMs, o.alive ?? pidAlive);
    const leased = new Set(local.map(l => l.item));
    const unleased = o.running?.filter(key => !leased.has(key)).length ?? 0;
    if (local.length + unleased >= RESOURCE_LIMITS.heavy) return null;
    const at = new Date(nowMs).toISOString();
    const lease = { id: randomUUID(), item, pid, at, heartbeat: at };
    writeLeases(path, { ...file, local: [...local, lease] });
    return lease;
  }, true);
}

function updateLocalLease(id: string, pid: number, holder: number, path: string, nowMs?: number): boolean {
  return withLeaseLock(path, () => {
    const file = readLeaseFile(path);
    const now = nowMs ?? Date.now();
    const lease = liveLocal(file.local, now, pidAlive).find(l => l.id === id && l.pid === pid);
    if (!lease) return false;
    lease.pid = holder;
    lease.heartbeat = new Date(now).toISOString();
    writeLeases(path, file);
    return true;
  });
}

/** Transfer a dispatch reservation to the child before the dispatcher yields. */
export function handOffLocalLease(lease: LocalLease, pid: number, path = leasesPath()): void {
  invariant(validPid(pid), "a dispatched heavy run needs a child PID");
  invariant(updateLocalLease(lease.id, lease.pid, pid, path), "a dispatched heavy run must still hold its reservation");
}

/** Refresh only a live lease that still belongs to this process. A stale lease is never revived. */
export function refreshLocalLease(id: string, path = leasesPath(), nowMs?: number): boolean {
  return updateLocalLease(id, process.pid, process.pid, path, nowMs);
}

export function startLocalLeaseHeartbeat(id: string, path = leasesPath()): () => void {
  const timer = setInterval(() => {
    try { if (!refreshLocalLease(id, path)) clearInterval(timer); }
    catch (e) { console.error(`Fleet lease heartbeat: ${e instanceof Error ? e.message : String(e)}`); }
  }, LOCAL_HEARTBEAT_MS / 4);
  timer.unref();
  return () => clearInterval(timer);
}
