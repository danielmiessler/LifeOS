/**
 * @version 1.0.0.0
 * KernelLockHandle: a non-blocking flock(2) lock held across `await`, for callers that cannot give LedgerCore's
 * withKernelLock a synchronous action (public issue #2521, @drpaulobernardy).
 *
 * The kernel drops the lock when the holder's fd closes or the process dies, so there is no staleness rule and no
 * takeover race. The lockfile is created on first use and never removed (removing it would let a waiter lock an
 * unlinked inode). Where flock(2) is not available (Windows, a failed FFI load) the result is "unavailable" and the
 * caller keeps its own fallback.
 */
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

type FlockFn = (fd: number, op: number) => number;
let flockFn: FlockFn | null | undefined;
const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;

function flock(): FlockFn | null {
  if (flockFn !== undefined) return flockFn;
  if (process.platform === "win32") return (flockFn = null);
  try {
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = process.platform === "darwin" ? "libc.dylib" : "libc.so.6";
    const lib = dlopen(libc, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    flockFn = (fd, op) => lib.symbols.flock(fd, op) as number;
  } catch {
    flockFn = null;
  }
  return flockFn;
}

export type KernelLockTry = { status: "held"; fd: number; release: () => void } | { status: "busy" } | { status: "unavailable" };

/** One non-blocking attempt. Shared holders exclude only exclusive attempts. */
export function tryKernelLock(lockPath: string, mode: "exclusive" | "shared" = "exclusive"): KernelLockTry {
  const fl = flock();
  if (!fl) return { status: "unavailable" };
  let fd: number;
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
    fd = openSync(lockPath, "a");
  } catch {
    return { status: "unavailable" };
  }
  if (fl(fd, (mode === "shared" ? LOCK_SH : LOCK_EX) | LOCK_NB) !== 0) {
    try { closeSync(fd); } catch { /* ignore */ }
    return { status: "busy" };
  }
  let released = false;
  return {
    status: "held", fd,
    release: () => {
      if (released) return;
      released = true;
      try { closeSync(fd); } catch { /* closing releases the flock */ }
    },
  };
}
