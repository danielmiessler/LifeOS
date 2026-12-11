/**
 * Boundary — the shared primitives for every place LifeOS touches a path, a write, a lock or a
 * secret on its way out (ISA 20261015-boundary-primitives, C3).
 *
 *   confinedPath(root, p)      the real path of `p` when it stays inside `root`, else null. Every
 *                              existing component is resolved physically (symlinks followed, `..`
 *                              taken from the real parent), never folded lexically first.
 *   atomicWrite(path, data)    owner-only by default (0600 file, 0700 for directories it creates):
 *                              temp file in the same directory, fsync, rename over the target, so a
 *                              symlink at the target is replaced, never written through.
 *   withLock(lockPath, fn)     an exclusive lock file stamped with the holder's process identity. A stale lock is
 *                              broken only after re-checking it is still the exact lock that was
 *                              judged stale, so two recoverers never both acquire.
 *   redact / redactStructured  the one redactor, over hooks/lib/label-redact (label, PIN, passphrase,
 *   isVerificationCode         verification-code rules) and hooks/lib/egress-shapes (secret shapes).
 *
 * New tools import these instead of hand-rolling path, write, lock or redaction code.
 * @version 1.0.1.0
 */

import {
  closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, chmodSync, fchmodSync,
  openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync,
} from "node:fs"
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { hostname } from "node:os"
import { basename, dirname, isAbsolute, join, type PlatformPath } from "node:path"
import { invariant, InvariantViolation } from "../Invariant"
import { hasPosixModes, isWithin, nativePath } from "../../../hooks/lib/portable-path"
import {
  isVerificationCode as labelIsVerificationCode,
  redactLabelled,
  redactStructured as labelRedactStructured,
} from "../../../hooks/lib/label-redact"

// ── confinedPath ─────────────────────────────────────────────────────────────

/** The filesystem and path flavour confinedPath walks; tests inject path.win32 and an in-memory tree. */
export interface ConfinedPathHost {
  path: PlatformPath
  realpath(p: string): string
  lstat(p: string): { isSymbolicLink(): boolean; isDirectory(): boolean }
  stat(p: string): { isDirectory(): boolean }
}

const nodeHost: ConfinedPathHost = { path: nativePath, realpath: realpathSync, lstat: lstatSync, stat: statSync }

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code
}

/**
 * The real path `p` names when it stays inside `root`, or null. A relative `p` is walked from the
 * real root and refused the moment it leaves it; an absolute `p` is walked from its own filesystem
 * root (`/` on POSIX, `C:\` or `\\host\share\` on Windows) and judged by where it lands. Each
 * existing component is resolved through the filesystem, so `link/../x` with `link` pointing outside
 * goes where the kernel would go. After the first missing component the rest is appended as written.
 * Refused (null): a missing root, `..` after a missing component, a dangling or looping symlink, a
 * component under a file, and any result outside the root. On POSIX the walk is the same one it
 * always was; Windows walked from `\`, made `C:` a component that never exists, and refused every
 * absolute path (public issue #2568, @bcbeatty; public PR #2572, @JuckZ).
 */
export function confinedPath(root: string, p: string, host: ConfinedPathHost = nodeHost): string | null {
  if (typeof root !== "string" || root === "" || typeof p !== "string") return null
  const { sep, dirname, join } = host.path
  // Containment is a path test: separators, trailing separators and (NTFS) case do not matter.
  const within = (real: string, realRoot: string): boolean => isWithin(real, realRoot, host.path)
  let realRoot: string
  try { realRoot = host.realpath(root) } catch { return null }

  // Windows accepts "/" too ("C:/Users/x" from Git Bash and bun). Only separators are rewritten;
  // ".." is never folded lexically, it is taken from the real parent below.
  if (sep === "\\") p = p.replace(/\//g, sep)
  const relative = !host.path.isAbsolute(p)
  const start = relative ? "" : host.path.parse(p).root
  let cur = relative ? realRoot : start
  let curIsDir = true
  let missing = false
  const tail: string[] = []

  for (const comp of p.slice(start.length).split(sep)) {
    if (comp === "" || comp === ".") continue
    if (missing) {
      if (comp === "..") return null
      tail.push(comp)
      continue
    }
    if (!curIsDir) return null
    if (comp === "..") {
      cur = dirname(cur)
    } else {
      const next = cur.endsWith(sep) ? cur + comp : cur + sep + comp
      let st
      try { st = host.lstat(next) } catch (e) {
        if (errCode(e) === "ENOENT") { missing = true; tail.push(comp); continue }
        return null
      }
      if (st.isSymbolicLink()) {
        try { cur = host.realpath(next) } catch { return null }
        try { curIsDir = host.stat(cur).isDirectory() } catch { return null }
      } else {
        cur = next
        curIsDir = st.isDirectory()
      }
    }
    if (relative && !within(cur, realRoot)) return null
  }

  const result = tail.length ? join(cur, ...tail) : cur
  return within(result, realRoot) ? result : null
}

// ── atomicWrite ──────────────────────────────────────────────────────────────

export interface AtomicWriteOptions {
  /** File mode, 0..0o777. Default 0o600. */
  mode?: number
  /** Mode for parent directories this call creates, 0o700..0o777. Default 0o700. Existing ones keep theirs. */
  dirMode?: number
}

/** Create the missing ancestors of `dir`, each with `dirMode` whatever the umask. Existing directories are untouched. */
function ensureDir(dir: string, dirMode: number): void {
  const missing: string[] = []
  let d = dir
  for (;;) {
    try {
      const st = statSync(d)
      invariant(st.isDirectory(), `atomicWrite: parent ${d} exists and is not a directory`)
      break
    } catch (e) {
      if (e instanceof InvariantViolation) throw e
      if (errCode(e) !== "ENOENT") throw e
      missing.push(d)
      const up = dirname(d)
      invariant(up !== d, `atomicWrite: no existing ancestor for ${dir}`)
      d = up
    }
  }
  for (const m of missing.reverse()) {
    try {
      mkdirSync(m, { mode: dirMode })
    } catch (e) {
      if (errCode(e) === "EEXIST") continue // a peer made it; it keeps its own mode
      throw e
    }
    chmodSync(m, dirMode)
  }
}

/**
 * Write `data` to `path` atomically: a same-directory temp file created exclusively with `mode`,
 * fsynced, then renamed over `path`. Readers see the old file or the new one, never a partial one.
 */
export function atomicWrite(path: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): void {
  const mode = opts.mode ?? 0o600
  const dirMode = opts.dirMode ?? 0o700
  invariant(typeof path === "string" && path.length > 0, "atomicWrite: path must be a non-empty string")
  invariant(isAbsolute(path), `atomicWrite: path must be absolute, got ${JSON.stringify(path)}`)
  invariant(Number.isInteger(mode) && mode >= 0 && mode <= 0o777, `atomicWrite: file mode must be within 0..0o777, got 0o${mode.toString(8)}`)
  invariant(Number.isInteger(dirMode) && dirMode >= 0o700 && dirMode <= 0o777, `atomicWrite: dirMode must be within 0o700..0o777, got 0o${dirMode.toString(8)}`)
  invariant(typeof data === "string" || data instanceof Uint8Array, "atomicWrite: data must be a string or bytes")

  const dir = dirname(path)
  ensureDir(dir, dirMode)

  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
  const fd = openSync(tmp, "wx", mode)
  let renamed = false
  try {
    try {
      fchmodSync(fd, mode)
      let off = 0
      while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off)
      fsyncSync(fd)
      // Windows has no POSIX permission bits (stat reports 0o666 whatever was asked) and the profile ACL
      // governs access there, so this equality could only fail on win32. macOS and Linux keep it.
      if (hasPosixModes()) {
        invariant((fstatSync(fd).mode & 0o777) === mode, `atomicWrite: temp file mode is not 0o${mode.toString(8)}`)
      }
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
    renamed = true
  } finally {
    if (!renamed) { try { unlinkSync(tmp) } catch { /* already gone */ } }
  }
}

// ── withLock ─────────────────────────────────────────────────────────────────

export interface LockHolder {
  pid: number
  host: string
  nonce: string
  bootId?: string
  procStart?: number
  /** The exact bytes written to the lock file; release and stale-break compare against these. */
  raw: string
}

export interface LockObservation {
  /** The lock file's bytes when observed. */
  raw: string
  /** Inode when observed, so a rewritten lock with identical bytes is still a different lock. */
  ino: number
  /** True when the holder is gone, the PID was reused, or an unverifiable lock expired. */
  stale: boolean
  reason: "holder-process-gone" | "holder-boot-changed" | "holder-process-reused" | "holder-alive"
    | "unverifiable-holder-within-ttl" | "expired-unverifiable-holder"
}

export interface LockProbes {
  bootId: () => string | null
  procStart: (pid: number) => number | null
  kill: (pid: number, signal: 0) => void
}

export interface WithLockOptions {
  /** How long to wait for a live holder. Default 5000 ms; 0 tries once. */
  timeoutMs?: number
  /** Age after which a lock whose holder cannot be checked counts as stale. Default 5 minutes. */
  staleMs?: number
  /** Pause between attempts. Default 50 ms. */
  retryMs?: number
  /** Override the process identity and liveness probes. */
  probes?: LockProbes
}

export class LockBusyError extends Error {
  constructor(public readonly lockPath: string, public readonly holder: string | null) {
    super(`lock busy: ${lockPath}`)
    this.name = "LockBusyError"
  }
}

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_STALE_MS = 5 * 60_000
const DEFAULT_RETRY_MS = 50
/** Process start is reported to second precision. Leave room for a small wall-clock skew. */
const PROCESS_START_SKEW_MS = 5_000
/** A `.break` guard older than this was left by a crashed breaker and may be cleared. */
const BREAKER_STALE_MS = 30_000

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function macProbe(file: string, args: string[]): string | null {
  if (process.platform !== "darwin") return null
  try {
    const result = spawnSync(file, args, {
      encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" }, timeout: 500, maxBuffer: 4_096,
    })
    return result.status === 0 ? result.stdout.trim() || null : null
  } catch { return null }
}

let localBootId: string | null = null
let localProcStart: number | null = null
const defaultLockProbes: LockProbes = {
  bootId: () => localBootId ??= macProbe("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]),
  procStart(pid) {
    if (pid === process.pid && localProcStart !== null) return localProcStart
    const value = macProbe("/bin/ps", ["-p", String(pid), "-o", "lstart="])
    const start = value === null ? NaN : Date.parse(`${value} UTC`)
    if (!Number.isFinite(start)) return null
    if (pid === process.pid) localProcStart = start
    return start
  },
  kill: (pid, signal) => { process.kill(pid, signal) },
}

function holderExited(pid: number, probes: LockProbes): boolean {
  // Signal zero checks existence. EPERM and probe failures do not establish that the holder exited.
  try { probes.kill(pid, 0); return false } catch (e) { return errCode(e) === "ESRCH" }
}

function readLock(lockPath: string): { raw: string; ino: number; mtimeMs: number } | null {
  let fd: number
  try { fd = openSync(lockPath, "r") } catch (e) {
    if (errCode(e) === "ENOENT") return null
    throw e
  }
  try {
    const st = fstatSync(fd)
    return { raw: readFileSync(fd, "utf8"), ino: st.ino, mtimeMs: st.mtimeMs }
  } finally {
    closeSync(fd)
  }
}

/** Read and classify the lock. Null when there is no lock. */
export function observeLock(lockPath: string, staleMs: number, probes = defaultLockProbes): LockObservation | null {
  const seen = readLock(lockPath)
  if (!seen) return null
  const aged = Date.now() - seen.mtimeMs > staleMs
  let stamp: Partial<LockHolder> | null = null
  try { stamp = JSON.parse(seen.raw) } catch { /* unparseable: judge by age */ }
  const outcome = (stale: boolean, reason: LockObservation["reason"]) => ({ raw: seen.raw, ino: seen.ino, stale, reason })
  const pid = stamp?.pid
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || stamp?.host !== hostname()) {
    return aged ? outcome(true, "expired-unverifiable-holder") : outcome(false, "unverifiable-holder-within-ttl")
  }
  if (holderExited(pid, probes)) return outcome(true, "holder-process-gone")
  const bootId = typeof stamp.bootId === "string" && stamp.bootId.length > 0 ? probes.bootId() : null
  if (bootId !== null && bootId !== stamp.bootId) return outcome(true, "holder-boot-changed")
  const procStart = probes.procStart(pid)
  const startVerified = typeof stamp.procStart === "number" && Number.isFinite(stamp.procStart) && procStart !== null
  if (startVerified && procStart !== stamp.procStart) return outcome(true, "holder-process-reused")
  if (bootId !== null && startVerified) return outcome(false, "holder-alive")
  if (procStart !== null && procStart > seen.mtimeMs + PROCESS_START_SKEW_MS) return outcome(true, "holder-process-reused")
  return aged ? outcome(true, "expired-unverifiable-holder") : outcome(false, "holder-alive")
}

/** Take the lock if nobody holds it: the identity is written to a temp file, then hard-linked into
 * place, which fails if the lock exists. Null when it is held. */
function tryAcquire(lockPath: string, probes = defaultLockProbes): LockHolder | null {
  invariant(typeof lockPath === "string" && isAbsolute(lockPath), `withLock: lock path must be absolute, got ${JSON.stringify(lockPath)}`)
  ensureDir(dirname(lockPath), 0o700)
  const bootId = probes.bootId()
  const procStart = probes.procStart(process.pid)
  const identity = {
    pid: process.pid, host: hostname(), nonce: randomUUID(),
    ...(bootId === null ? {} : { bootId }),
    ...(procStart === null ? {} : { procStart }),
  }
  const raw = JSON.stringify(identity)
  const tmp = `${lockPath}.${identity.nonce}.tmp`
  const fd = openSync(tmp, "wx", 0o600)
  try {
    try {
      fchmodSync(fd, 0o600)
      writeSync(fd, raw)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(tmp, lockPath)
    } catch (e) {
      if (errCode(e) === "EEXIST") return null
      throw e
    }
    return { ...identity, raw }
  } finally {
    try { unlinkSync(tmp) } catch { /* already gone */ }
  }
}

function sameLock(a: { raw: string; ino: number } | null, b: LockObservation): boolean {
  return !!a && a.raw === b.raw && a.ino === b.ino
}

/** Remove a lock judged stale, only if it is still exactly the lock that was observed. One breaker at a
 * time (a `.break` guard); the lock is renamed aside and compared again, and put back on a mismatch.
 * True when the observed lock was removed. */
function breakStale(lockPath: string, seen: LockObservation): boolean {
  invariant(seen && typeof seen.raw === "string" && seen.stale, "withLock: breakStale needs a stale observation")
  const breaker = `${lockPath}.break`
  let bfd: number
  try {
    bfd = openSync(breaker, "wx", 0o600)
  } catch (e) {
    if (errCode(e) !== "EEXIST") throw e
    try {
      if (Date.now() - statSync(breaker).mtimeMs > BREAKER_STALE_MS) unlinkSync(breaker)
    } catch { /* gone already */ }
    return false
  }
  closeSync(bfd)
  try {
    if (!sameLock(readLock(lockPath), seen)) return false
    const aside = `${lockPath}.stale.${randomUUID()}`
    try { renameSync(lockPath, aside) } catch (e) {
      if (errCode(e) === "ENOENT") return false
      throw e
    }
    const moved = readLock(aside)
    if (moved && sameLock(moved, seen)) {
      unlinkSync(aside)
      return true
    }
    // Someone else's lock was moved: put it back unless a new holder already took the path.
    try { linkSync(aside, lockPath) } catch { /* path retaken; the moved lock's holder will find it gone */ }
    try { unlinkSync(aside) } catch { /* gone */ }
    return false
  } finally {
    try { unlinkSync(breaker) } catch { /* gone */ }
  }
}

/** Release a lock this holder took. Never removes a lock someone else now holds. */
function release(lockPath: string, holder: LockHolder): void {
  invariant(holder && typeof holder.raw === "string" && typeof holder.nonce === "string", "withLock: release needs the holder returned by tryAcquire")
  const now = readLock(lockPath)
  if (!now || now.raw !== holder.raw) return
  const aside = `${lockPath}.rel.${holder.nonce}`
  try { renameSync(lockPath, aside) } catch (e) {
    if (errCode(e) === "ENOENT") return
    throw e
  }
  const moved = readLock(aside)
  if (moved && moved.raw !== holder.raw) {
    try { linkSync(aside, lockPath) } catch { /* path retaken */ }
  }
  try { unlinkSync(aside) } catch { /* gone */ }
}

/**
 * Run `fn` while holding the exclusive lock at `lockPath`. Waits up to `timeoutMs` for a live holder,
 * breaks a stale one, and throws LockBusyError when the wait runs out. The lock is released when `fn`
 * returns or throws, or, for an async `fn`, when its promise settles.
 */
export function withLock<T>(lockPath: string, fn: () => T, opts: WithLockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS
  invariant(typeof fn === "function", "withLock: fn must be a function")
  invariant(timeoutMs >= 0 && staleMs > 0 && retryMs >= 0, "withLock: timeoutMs and retryMs must be >= 0, staleMs > 0")

  const deadline = Date.now() + timeoutMs
  let holder: LockHolder | null = null
  for (let spins = 0; !holder; spins++) {
    holder = tryAcquire(lockPath, opts.probes)
    if (holder) break
    const seen = observeLock(lockPath, staleMs, opts.probes)
    if (seen === null && spins < 1000) continue // released between our two looks
    if (seen?.stale && breakStale(lockPath, seen)) continue
    if (Date.now() >= deadline) throw new LockBusyError(lockPath, seen?.raw ?? null)
    sleepSync(Math.min(retryMs, Math.max(0, deadline - Date.now())))
  }

  const held = holder
  let result: T
  try {
    result = fn()
  } catch (e) {
    release(lockPath, held)
    throw e
  }
  if (result && typeof (result as { then?: unknown }).then === "function") {
    return (result as unknown as Promise<unknown>).finally(() => release(lockPath, held)) as unknown as T
  }
  release(lockPath, held)
  return result
}

/** The lock steps, exported for race tests that interleave two recoverers deterministically. */
export const _lockInternals = { observe: observeLock, breakStale, tryAcquire, release }

// ── redaction ────────────────────────────────────────────────────────────────

/** `text` with every secret-shaped value, credential-labelled value, PIN, passphrase and verification
 * code replaced by [REDACTED]. Pure and idempotent; run it on the whole text before any cut. */
export function redact(text: string): string {
  return redactLabelled(text)
}

/** A structured value with secret-keyed leaves (password, token, passphrase, PIN, …) replaced and
 * every other string leaf run through `redact`. Cycles become [CIRCULAR]. Pure. */
export function redactStructured(value: unknown): unknown {
  return labelRedactStructured(value)
}

/** True when a message carries a one-time code (numeric or alphanumeric). Filters drop these before
 * anything reads them. */
export function isVerificationCode(text: string): boolean {
  return labelIsVerificationCode(text)
}
