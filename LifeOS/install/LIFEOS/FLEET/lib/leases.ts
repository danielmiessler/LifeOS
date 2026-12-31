/**
 * Placement leases (Fleet ISA ISC-246). A worker run placed on a fleet machine holds a lease on it for as long as the
 * coordinator process that started it lives, so runs that start together spread across the fleet instead of all
 * reading the same Fleet check and landing on one machine. One file, `MEMORY/STATE/fleet/leases.json`, changed only
 * under an exclusive lock file; a detached prime can outlive the process that launched it. Local heavy work shares
 * that file and lock, with liveness based on its holder and heartbeat instead of the placement timeout.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { RESOURCE_LIMITS } from "../../WORKFLOWS/engine/admission";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { catchUp, catchUpTarget } from "./catch-up";
import { hostReading, loadRefusal, reservationFor, workerSnapshot, pickWorkerHost, roomFor, type HostPick, type WorkerOptions, type WorkerRunner } from "./placement";
import { lifeosDir } from "./roster";
import type { RunSize } from "./run-caps";
import type { FleetState, Machine, Transport } from "./types";

export interface Lease { prime?: { unit: string; until: number }; loadUnits?: number; exclusive?: true; id: string; item: string; host: string; runner: WorkerRunner | "prime" | "batch"; pid: number | null; cores: number; ramGb: number; at: string }
export interface LocalLease { id: string; item: string; pid: number; at: string; heartbeat: string }
interface LeaseFile { leases: Lease[]; local: LocalLease[] }
export type Alive = (pid: number) => boolean;

export const leasesPath = (): string => join(lifeosDir(), "MEMORY", "STATE", "fleet", "leases.json");
export const LOCAL_LEASE_ENV = "LIFEOS_LOCAL_HEAVY_LEASE";
export const LOCAL_HEARTBEAT_MS = 60_000;
/** A lease with no holder process yet is dropped after five minutes; any lease after the longest a worker run may take. */
const NO_HOLDER_MS = 5 * 60_000;
const LONGEST_MS = 6 * 3_600_000;

/** Every coordinator runs as this user, so EPERM means the id now belongs to another user's process: the holder is gone. */
export const pidAlive: Alive = (pid) => {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** The leases still held: a holder still alive, or no holder yet and young. Pure given `alive`. */
export function liveLeases(all: Lease[], nowMs: number, alive: Alive = pidAlive): Lease[] {
  return all.filter((l) => {
    if (l.prime) return nowMs < l.prime.until;
    const age = nowMs - Date.parse(l.at);
    if (!(age < LONGEST_MS)) return false;
    return l.pid === null ? age < NO_HOLDER_MS : alive(l.pid);
  });
}

function validateLeases(leases: Lease[]): void {
  invariant(Array.isArray(leases), "expected a Fleet lease ledger");
  for (const l of leases) {
    invariant(l && typeof l.id === "string" && !!l.id && typeof l.item === "string" && typeof l.host === "string" && !!l.host
      && (l.exclusive === undefined || l.exclusive === true) && ["batch", "command", "codex", "claude", "prime"].includes(l.runner)
      && typeof l.at === "string" && Number.isFinite(Date.parse(l.at)) && (l.pid === null || (Number.isSafeInteger(l.pid) && l.pid > 0))
      && (l.prime === undefined || (l.runner === "prime" && /^prime-[a-f0-9-]{36}$/.test(l.prime.unit) && Number.isSafeInteger(l.prime.until)))
      && (l.loadUnits === undefined || (Number.isFinite(l.loadUnits) && l.loadUnits > 0))
      && [l.cores, l.ramGb].every(n => Number.isFinite(n) && n > 0), "invalid Fleet lease");
  }
  invariant(new Set(leases.map(l => l.id)).size === leases.length, "lease ids are unique");
}

export function readLeases(path = leasesPath()): Lease[] {
  return readLeaseFile(path).leases;
}

function readLeaseFile(path: string): LeaseFile {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { leases: [], local: [] };
  if (!stat.isFile()) throw new Error("expected a regular Fleet lease ledger");
  const ledger = JSON.parse(readFileSync(path, "utf8"));
  validateLeases(ledger?.leases);
  invariant(ledger.local === undefined || Array.isArray(ledger.local), "expected local heavy leases");
  return { leases: ledger.leases, local: ledger.local ?? [] };
}

function writeLeases(path: string, { leases, local }: LeaseFile): void {
  validateLeases(leases);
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

export function withLeaseLock<T>(path: string, fn: () => T): T;
export function withLeaseLock<T>(path: string, fn: () => T, tryOnly: true): T | null;
export function withLeaseLock<T>(path: string, fn: () => T, tryOnly = false): T | null {
  for (let i = 0; i < 300; i++) {
    const lock = tryKernelLock(path + ".lock");
    if (lock.status === "unavailable") throw new Error("the Fleet lease lock is unavailable");
    if (lock.status === "held") {
      try { return fn(); } finally { lock.release(); }
    }
    if (tryOnly) return null;
    pause(10);
  }
  throw new Error("the Fleet lease lock stayed held for three seconds");
}

export type Reserved = HostPick & { lease?: Lease };

/**
 * Pick a machine for one run and lease it, in one step under the lock, so the next run's pick already counts this one.
 * `item` names the run (its slug and lane); a second reservation for an item still leased is refused.
 */
export async function reserveHost(want: string, o: WorkerOptions & { item: string; pid?: number | null; alive?: Alive; path?: string }): Promise<Reserved> {
  invariant(o.item.trim() !== "", "a lease names its run");
  const path = o.path ?? leasesPath();
  const skipped = new Map<string, string>();
  const ready = new Set<string>();
  let snapshot = workerSnapshot(want, o);
  for (;;) {
    const result = withLeaseLock<Reserved | { target: Machine }>(path, () => {
      const nowMs = o.nowMs ?? Date.now();
      const file = readLeaseFile(path);
      const held = liveLeases(file.leases, nowMs, o.alive);
      const dup = held.find((l) => l.item === o.item);
      if (dup) return { ok: false as const, reason: `${o.item} already runs on ${dup.host}` };
      const pick = pickWorkerHost(want, { ...o, nowMs, placed: held, skipped }, snapshot);
      if (!pick.ok) { writeLeases(path, { ...file, leases: held }); return pick; }
      const target = catchUpTarget(snapshot.config, snapshot.byName.get(pick.host.name));
      if (target && !ready.has(target.name)) return { target };
      const row = snapshot.config.machines.find(m => m.name === pick.host.name);
      const { size, loadUnits } = reservationFor(snapshot.config, row, o);
      const lease: Lease = { ...(o.exclusive && { exclusive: true as const }), id: randomUUID(), item: o.item, host: pick.host.name, runner: o.runner ?? "codex", pid: o.pid ?? null, ...size, loadUnits, at: new Date(nowMs).toISOString() };
      writeLeases(path, { ...file, leases: [...held, lease] });
      return { ...pick, lease };
    });
    if (!("target" in result)) return result;
    // Never hold the fleet lease lock over an install. Rank again with fresh load and leases.
    const { target } = result;
    const reason = await catchUp(target, o.transport);
    if (reason) skipped.set(target.name, reason);
    else ready.add(target.name);
    snapshot = workerSnapshot(want, { ...o, skipped }, snapshot.byName);
  }
}

/** Persist the detached lifetime before sending the launch, which can succeed without an SSH acknowledgement. */
export function holdPrime(id: string, unit: string, runtimeSeconds: number) {
  const path = leasesPath();
  withLeaseLock(path, () => {
    const file = readLeaseFile(path);
    const lease = file.leases.find(l => l.id === id);
    invariant(lease, "prime lost its lease before launch");
    // Also how an unstoppable checks run keeps its box charged; the ledger takes a deadline only on a prime.
    lease.runner = "prime";
    lease.prime = { unit, until: Date.now() + runtimeSeconds * 1000 + NO_HOLDER_MS };
    writeLeases(path, file);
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

export type Charge = { ok: true; release: () => void } | { ok: false; reason: string };

/**
 * Charge one batch unit, remote or local, against its machine's load ceiling before it starts: its last
 * reading plus live leases the reading does not yet cover, decided and leased in one step under
 * the lease lock, so concurrent starts never all pass on one reading. Missing or stale readings require a successful
 * light probe. The lease holds until `release`, or until its holder process is gone.
 */
export function chargeLoad(host: string | undefined, o: { item: string; state?: FleetState | null; pid?: number; nowMs?: number; alive?: Alive; path?: string; size?: RunSize; transport?: Transport }): Charge {
  if (!host) return { ok: false, reason: "this machine is not enrolled in Fleet, so its load is unknown" };
  const path = o.path ?? leasesPath();
  const reading = hostReading(host, o);
  const row = reading.roster.machines.find(m => m.name === host);
  const { size, loadUnits } = o.size ? { size: o.size, loadUnits: undefined } : reservationFor(reading.roster, row, {});
  return withLeaseLock(path, () => {
    const nowMs = o.nowMs ?? Date.now();
    const file = readLeaseFile(path);
    const held = liveLeases(file.leases, nowMs, o.alive);
    const placed = held.filter(l => l.host === host);
    const why = placed.some(l => l.exclusive) ? "is reserved exclusively" : reading.refusal ?? loadRefusal(reading.machine, placed, reading.limits, nowMs, { ...size, loadUnits })
      ?? (loadUnits !== undefined && !(roomFor(reading.machine, placed, size) >= 1) ? "has no room for another run" : null);
    if (why) { writeLeases(path, { ...file, leases: held }); return { ok: false as const, reason: `${host} ${why}` }; }
    const lease: Lease = { id: randomUUID(), item: o.item, host, runner: "batch", pid: o.pid ?? process.pid, ...size, loadUnits, at: new Date(nowMs).toISOString() };
    writeLeases(path, { ...file, leases: [...held, lease] });
    // A release that cannot take the lock leaves the lease charged until this process exits: over-counted, never under.
    return { ok: true as const, release: () => { try { releaseLease(lease.id, path); } catch { /* see above */ } } };
  });
}
