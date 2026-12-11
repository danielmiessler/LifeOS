/**
 * Placement leases (Fleet ISA ISC-246). A worker run placed on a fleet machine holds a lease on it for as long as the
 * coordinator process that started it lives, so runs that start together spread across the fleet instead of all
 * reading the same Fleet check and landing on one machine. One file, `MEMORY/STATE/fleet/leases.json`, changed only
 * under an exclusive lock file; a lease whose holder died, or that outlived any run, is dropped at the next read.
 */
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { lifeosDir } from "./roster";
import { pickWorkerHost, RUN_SIZE, type HostPick, type WorkerRunner } from "./worker";
import type { FleetState, Machine } from "./types";

export interface Lease { id: string; item: string; host: string; runner: WorkerRunner; pid: number | null; cores: number; ramGb: number; at: string }
export type Alive = (pid: number) => boolean;

export const leasesPath = (): string => join(lifeosDir(), "MEMORY", "STATE", "fleet", "leases.json");
/** A lease with no holder process yet is dropped after five minutes; any lease after the longest a worker run may take. */
const NO_HOLDER_MS = 5 * 60_000;
const LONGEST_MS = 6 * 3_600_000;
const LOCK_STALE_MS = 10_000;

/** Every coordinator runs as this user, so EPERM means the id now belongs to another user's process: the holder is gone. */
export const pidAlive: Alive = (pid) => {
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
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as { leases?: Lease[] };
    return Array.isArray(v.leases) ? v.leases : [];
  } catch { return []; }
}

function writeLeases(path: string, leases: Lease[]): void {
  for (const l of leases) invariant(typeof l.id === "string" && typeof l.host === "string" && l.host !== "" && !Number.isNaN(Date.parse(l.at)), "every lease names its machine and time");
  invariant(new Set(leases.map((l) => l.id)).size === leases.length, "lease ids are unique");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ leases }, null, 1) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run `fn` holding the lease lock. A lock older than ten seconds belongs to a holder that died mid-change, and is taken. */
export function withLeaseLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  for (let i = 0; i < 300; i++) {
    try {
      const fd = openSync(lock, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      try { return fn(); } finally { rmSync(lock, { force: true }); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true }); } catch { /* gone already */ }
      pause(10);
    }
  }
  throw new Error("the Fleet lease lock stayed held for three seconds");
}

export type Reserved = HostPick & { lease?: Lease };

/**
 * Pick a machine for one run and lease it, in one step under the lock, so the next run's pick already counts this one.
 * `item` names the run (its slug and lane); a second reservation for an item still leased is refused.
 */
export function reserveHost(want: string, o: { item: string; runner?: WorkerRunner; pid?: number | null; roster?: Machine[]; state?: FleetState | null; nowMs?: number; alive?: Alive; path?: string; size?: { cores: number; ramGb: number } }): Reserved {
  invariant(o.item.trim() !== "", "a lease names its run");
  const path = o.path ?? leasesPath();
  const nowMs = o.nowMs ?? Date.now();
  const size = o.size ?? RUN_SIZE;
  return withLeaseLock(path, () => {
    const held = liveLeases(readLeases(path), nowMs, o.alive);
    const dup = held.find((l) => l.item === o.item);
    if (dup) return { ok: false as const, reason: `${o.item} already runs on ${dup.host}` };
    const pick = pickWorkerHost(want, { roster: o.roster, state: o.state, nowMs, runner: o.runner, placed: held, size });
    if (!pick.ok) { writeLeases(path, held); return pick; }
    const lease: Lease = { id: randomUUID(), item: o.item, host: pick.host.name, runner: o.runner ?? "codex", pid: o.pid ?? null, cores: size.cores, ramGb: size.ramGb, at: new Date(nowMs).toISOString() };
    writeLeases(path, [...held, lease]);
    return { ...pick, lease };
  });
}

/** Give a lease back. Releasing one already gone is a no-op. */
export function releaseLease(id: string, path = leasesPath()): void {
  withLeaseLock(path, () => { writeLeases(path, readLeases(path).filter((l) => l.id !== id)); });
}

/** The machine a run's lease names, while it is held. */
export function leasedHost(item: string, o: { path?: string; nowMs?: number; alive?: Alive } = {}): string | null {
  return liveLeases(readLeases(o.path), o.nowMs ?? Date.now(), o.alive).find((l) => l.item === item)?.host ?? null;
}
