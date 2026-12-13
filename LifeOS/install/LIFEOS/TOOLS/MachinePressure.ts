#!/usr/bin/env bun
/**
 * MachinePressure.ts — the one reading of how hard this Mac is working (Vigil ISA F33: ISC-1439..1444).
 *
 * A sampler reads the kernel's CPU tick counters (Mach HOST_CPU_LOAD_INFO) and memory readings (sysctlbyname) through
 * libSystem every five seconds, starting no process, runs them through one detector with enter and clear lines, and
 * writes one snapshot atomically. Every consumer (workflow admission, MachineLoad and the prompt blocks, Fleet's
 * self-probe, PegWatch, Vigil Health) reads that snapshot, so they all say the same thing. A snapshot older than
 * STALE_MS reads `unknown`: never room, never over. The Workflows dispatcher runs the sampler (startSampler).
 *
 *   bun LIFEOS/TOOLS/MachinePressure.ts now [--json]     the reading every consumer sees
 *   bun LIFEOS/TOOLS/MachinePressure.ts sample [--for 30s] a foreground sampler into its own temp file, never the shared one
 *
 * @version 1.1.0.0
 */
import { availableParallelism, cpus, freemem, loadavg, tmpdir, totalmem } from "node:os";
import { invariant } from "./Invariant";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SNAPSHOT_PATH = join(import.meta.dir, "..", "MEMORY", "STATE", "machine-pressure.json");
export const SAMPLE_MS = 5_000;
/** Older than this, the snapshot is unknown (ISC-1441). */
export const STALE_MS = 20_000;
/** Samples kept: one minute. */
export const WINDOW = 12;

/* ── The detector's lines (ISC-1440) ─────────────────────────────────────── */
export const OVER_CPU = 90, OVER_CLEAR_CPU = 80, BUSY_CPU = 75, BUSY_CLEAR_CPU = 65;
export const PRESSURE_WARNING = 2, OVER_SEGMENTS = 0.75, OVER_CLEAR_SEGMENTS = 0.70;
export const BUSY_FREE_MEMORY_PCT = 15, BUSY_CLEAR_FREE_MEMORY_PCT = 18;

export type PressureState = "room" | "busy" | "over" | "unknown";
export type PressureWhy = "cpu" | "memory" | null;
export type Level = PressureState;

/** One sample: CPU busy share over the last interval and the kernel's memory readings (absent when unread). */
export interface Sample { at: number; cpu: number; freeMemoryPct?: number; pressure?: number; segments?: number; /** false when a memory field this platform always gives was not read */ memComplete?: boolean }

/** The published state with the two latches it came from, so neither CPU nor memory can erase the other's hysteresis. */
export interface Verdict { state: PressureState; why: PressureWhy; cpu?: Level; mem?: Level }

export interface Pressure {
  v: 1;
  state: PressureState;
  why: PressureWhy;
  /** When the current state began (ms). */
  since: number;
  at: number;
  seq: number;
  /** The sampler that wrote it. */
  pid?: number;
  /** Each latch on its own, carried across a dispatcher restart. */
  latch?: { cpu: Level; mem: Level };
  /** CPU busy %, latest sample and mean over the window. */
  cpu: { now: number; avg60: number } | null;
  cores: number;
  load: [number, number, number];
  /** kern.memorystatus_level: memory available, in percent. */
  freeMemoryPct: number;
  pressure?: number;
  segments?: number;
}

/* ── The detector (pure) ─────────────────────────────────────────────────── */

/** Samples needed before CPU says anything: a cold start never reads room (ISC-1441). */
export const CPU_MIN_SAMPLES = 3;
/** A gap longer than this between samples starts the CPU window over. */
export const GAP_MS = 3 * SAMPLE_MS;

const lastN = (s: Sample[], n: number) => s.slice(Math.max(0, s.length - n));
const all = (s: Sample[], n: number, f: (x: Sample) => boolean) => s.length >= n && lastN(s, n).every(f);

/** The CPU latch after this window, given the CPU latch before it; unknown until CPU_MIN_SAMPLES contiguous samples. */
export function cpuState(window: Sample[], before: Level): Level {
  // Too few samples to judge: a cold start stays unknown, and a warm restart keeps the latch it carried.
  if (window.length < CPU_MIN_SAMPLES) return before;
  const was = before === "unknown" ? "room" : before;
  const six = lastN(window, 6);
  if (six.length >= 6 && six.filter((x) => x.cpu >= OVER_CPU).length >= 5 && all(window, 2, (x) => x.cpu >= OVER_CPU)) return "over";
  if (was === "over" && !all(window, 3, (x) => x.cpu < OVER_CLEAR_CPU)) return "over";
  if (all(window, 3, (x) => x.cpu >= BUSY_CPU)) return "busy";
  if ((was === "busy" || was === "over") && !all(window, 3, (x) => x.cpu < BUSY_CLEAR_CPU)) return "busy";
  return "room";
}

/** The memory latch from the latest sample, given the memory latch before it. A sample with no memory reading keeps the latch. */
export function memoryState(s: Sample, before: Level): Level {
  // A reading missing a field this platform gives never clears memory and never reads room (ISC-1441).
  if (s.memComplete === false) return before === "over" || (s.pressure ?? 0) >= PRESSURE_WARNING || (s.segments ?? 0) >= OVER_SEGMENTS ? "over" : "unknown";
  const p = s.pressure ?? 0, seg = s.segments ?? 0;
  if (p >= PRESSURE_WARNING || seg >= OVER_SEGMENTS) return "over";
  if (before === "over" && seg >= OVER_CLEAR_SEGMENTS) return "over";
  if (s.freeMemoryPct === undefined) return "unknown";
  if (s.freeMemoryPct < BUSY_FREE_MEMORY_PCT) return "busy";
  if ((before === "busy" || before === "over") && s.freeMemoryPct < BUSY_CLEAR_FREE_MEMORY_PCT) return "busy";
  return "room";
}

/** The two latches merged: over wins, then busy, then unknown; memory names the reason on a tie, since waiting does not clear it. */
export function merge(cpu: Level, mem: Level): Verdict {
  if (mem === "over") return { state: "over", why: "memory", cpu, mem };
  if (cpu === "over") return { state: "over", why: "cpu", cpu, mem };
  if (mem === "busy") return { state: "busy", why: "memory", cpu, mem };
  if (cpu === "busy") return { state: "busy", why: "cpu", cpu, mem };
  if (cpu === "unknown" || mem === "unknown") return { state: "unknown", why: null, cpu, mem };
  return { state: "room", why: null, cpu, mem };
}

/** A verdict's latches, read back from an older verdict that carried only its merged state. */
function latches(prev: Verdict): { cpu: Level; mem: Level } {
  if (prev.cpu && prev.mem) return { cpu: prev.cpu, mem: prev.mem };
  return { cpu: prev.why === "cpu" ? prev.state : prev.state === "unknown" ? "unknown" : "room", mem: prev.why === "memory" ? prev.state : prev.state === "unknown" ? "unknown" : "room" };
}

/** The next verdict from the window and the previous verdict, each latch on its own (ISC-1440). */
export function detect(window: Sample[], prev: Verdict): Verdict {
  const s = window[window.length - 1];
  if (!s) return { state: "unknown", why: null, cpu: "unknown", mem: "unknown" };
  const l = latches(prev);
  return merge(cpuState(window, l.cpu), memoryState(s, l.mem));
}

/* ── The kernel readers (ISC-1439) ───────────────────────────────────────── */

export interface Kernel {
  ticks(): number[] | null;
  memory(): { freeMemoryPct?: number; pressure?: number; segments?: number };
  /** The memory fields this platform always gives; one missing makes the reading incomplete. */
  fields?: readonly ("freeMemoryPct" | "pressure" | "segments")[];
}

/** Busy share between two tick readings (user, system, idle, nice), u32 counters that wrap. */
export function busyPct(a: number[], b: number[]): number | null {
  const d = b.map((v, i) => (v - a[i]!) >>> 0);
  const total = d.reduce((x, y) => x + y, 0);
  return total > 0 ? (100 * (total - d[2]!)) / total : null;
}

let darwinKernel: Kernel | null = null;
/** Linux: /proc/stat and /proc/meminfo, read as files; no process is started. */
export function linuxKernel(read: (p: string) => string = (p) => readFileSync(p, "utf8")): Kernel {
  return {
    ticks() {
      try {
        const line = read("/proc/stat").split("\n").find((l) => /^cpu\s/.test(l));
        if (!line) return null;
        const f = line.trim().split(/\s+/).slice(1).map(Number);
        if (f.length < 4 || !f.every(Number.isFinite)) return null;
        const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = f;
        // In the Mach order busyPct expects (user, system, idle, nice), wrapped to u32 like the Mach counters.
        return [user >>> 0, (system + irq + softirq + steal) >>> 0, (idle + iowait) >>> 0, nice >>> 0];
      } catch { return null; }
    },
    memory() {
      try {
        const m = read("/proc/meminfo"), kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(m)?.[1]);
        const total = kb("MemTotal"), avail = kb("MemAvailable");
        return total > 0 && avail >= 0 ? { freeMemoryPct: Math.round((avail / total) * 100) } : {};
      } catch { return {}; }
    },
    fields: ["freeMemoryPct"],
  };
}

/** Anywhere else (Windows): libuv's per-core tick counters and free memory, in-process; no process is started. */
export function osKernel(src: { cpus: () => { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]; freemem: () => number; totalmem: () => number } = { cpus, freemem, totalmem }): Kernel {
  return {
    ticks() {
      const c = src.cpus();
      if (!c.length) return null;
      const s = c.reduce((a, x) => [a[0]! + x.times.user, a[1]! + x.times.sys + x.times.irq, a[2]! + x.times.idle, a[3]! + x.times.nice], [0, 0, 0, 0]);
      return s.map((n) => Math.round(n) >>> 0);
    },
    memory() { const t = src.totalmem(); return t > 0 ? { freeMemoryPct: Math.round((src.freemem() / t) * 100) } : {}; },
    fields: ["freeMemoryPct"],
  };
}

/** The kernel reader for this platform: libSystem through Bun's FFI on macOS, /proc on Linux, none elsewhere. */
export function realKernel(): Kernel | null {
  if (process.platform === "linux") return (darwinKernel ??= linuxKernel());
  if (process.platform !== "darwin") return (darwinKernel ??= osKernel());
  if (darwinKernel) return darwinKernel;
  const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    mach_host_self: { args: [], returns: FFIType.u32 },
    host_statistics: { args: [FFIType.u32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    sysctlbyname: { args: [FFIType.cstring, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  });
  const host = lib.symbols.mach_host_self();
  const HOST_CPU_LOAD_INFO = 3;
  const buf = new Uint32Array(4), cnt = new Uint32Array(1);
  const out = new BigInt64Array(1), len = new BigUint64Array(1);
  const names = new Map<string, Buffer>();
  const sys = (name: string): number | undefined => {
    let n = names.get(name);
    if (!n) { n = Buffer.from(name + "\0"); names.set(name, n); }
    out[0] = 0n; len[0] = 8n;
    if (lib.symbols.sysctlbyname(n, ptr(out), ptr(len), null, 0n) !== 0) return undefined;
    if (len[0] === 4n) return new Int32Array(out.buffer)[0];
    if (len[0] === 8n) return Number(out[0]);
    return undefined; // a width this reader does not know decides nothing
  };
  darwinKernel = {
    ticks() { cnt[0] = 4; return lib.symbols.host_statistics(host, HOST_CPU_LOAD_INFO, ptr(buf), ptr(cnt)) === 0 && cnt[0] === 4 ? Array.from(buf) : null; },
    memory() {
      const level = sys("kern.memorystatus_level"), pressure = sys("kern.memorystatus_vm_pressure_level");
      const total = sys("vm.compressor.segment.total"), limit = sys("vm.compressor.segment.limit");
      return { ...(level !== undefined && level >= 0 && level <= 100 ? { freeMemoryPct: level } : {}), ...(pressure !== undefined && pressure >= 0 && pressure <= 4 ? { pressure } : {}), ...(total !== undefined && limit !== undefined && limit > 0 && total >= 0 ? { segments: total / limit } : {}) };
    },
    fields: ["freeMemoryPct", "pressure", "segments"],
  };
  return darwinKernel;
}

/* ── The snapshot ────────────────────────────────────────────────────────── */

export function writeSnapshot(p: Pressure, path: string = SNAPSHOT_PATH): void {
  invariant(p.v === 1 && Number.isFinite(p.at) && Number.isFinite(p.since) && p.since <= p.at && p.cores > 0, "A machine snapshot has a time, a start and cores");
  invariant((p.state === "busy" || p.state === "over") === (p.why !== null), "A busy or over snapshot names why, and only those do");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(p) + "\n");
  renameSync(tmp, path);
}

const UNKNOWN = (now: number): Pressure => ({ v: 1, state: "unknown", why: null, since: now, at: 0, seq: 0, cpu: null, cores: availableParallelism(), load: loadavg() as [number, number, number], freeMemoryPct: -1 });

/** The shared reading (ISC-1441): the snapshot, or unknown when it is missing, unreadable or older than STALE_MS. */
export function readPressure(now: number = Date.now(), path: string = SNAPSHOT_PATH): Pressure {
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as Pressure;
    const whole = p?.v === 1 && typeof p.at === "number" && typeof p.since === "number" && typeof p.seq === "number" && typeof p.cores === "number"
      && p.cores > 0 && Array.isArray(p.load) && p.load.length === 3 && p.load.every(Number.isFinite) && typeof p.freeMemoryPct === "number"
      && (p.cpu === null || (Number.isFinite(p.cpu?.now) && Number.isFinite(p.cpu?.avg60)))
      && (p.state === "room" ? p.why === null : p.why === "cpu" || p.why === "memory");
    if (!whole || !["room", "busy", "over"].includes(p.state)) return UNKNOWN(now);
    if (now - p.at > STALE_MS || p.at - now > STALE_MS) return { ...UNKNOWN(now), at: p.at, seq: p.seq };
    return p;
  } catch {
    return UNKNOWN(now);
  }
}

/* ── The sampler (ISC-1439) ──────────────────────────────────────────────── */

export interface SamplerDeps { kernel: Kernel | null; now: () => number; write: (p: Pressure) => void; load: () => number[]; cores: () => number; prev?: Pressure }

/** One step: read the kernel, update the window, decide, write. Returns what it wrote, or null when no CPU delta was taken. */
export function sampler(deps: SamplerDeps): () => Pressure | null {
  let window: Sample[] = [];
  let last: number[] | null = null;
  let lastTickAt = 0;
  // A restart inside the fresh window carries both latches on, so a dispatcher restart does not flap the reading.
  const carried = deps.prev && deps.prev.state !== "unknown" && deps.prev.latch ? deps.prev.latch : null;
  let verdict: Verdict = carried ? { state: deps.prev!.state, why: deps.prev!.why, ...carried } : { state: "unknown", why: null, cpu: "unknown", mem: "unknown" };
  let since = carried ? deps.prev!.since : deps.now();
  let seq = deps.prev?.seq ?? 0;
  return () => {
    const k = deps.kernel;
    const t = k?.ticks() ?? null;
    if (!t || t.length !== 4) return null;
    const at = deps.now();
    const prevTicks = last, prevAt = lastTickAt;
    last = t;
    lastTickAt = at;
    if (!prevTicks) return null;
    // A stall or sleep: the delta spans the gap and the old samples no longer describe now, so start over from this tick.
    if (at - prevAt > GAP_MS) { window = []; return null; }
    const cpu = busyPct(prevTicks, t);
    if (cpu === null) return null;
    const mem = k!.memory();
    const memComplete = (k!.fields ?? []).every((f) => mem[f] !== undefined);
    window.push({ at, cpu, ...mem, memComplete });
    while (window.length > WINDOW) window.shift();
    const next = detect(window, verdict);
    if (next.state !== verdict.state || next.why !== verdict.why) since = at;
    verdict = next;
    const l = deps.load();
    const p: Pressure = {
      v: 1, state: verdict.state, why: verdict.why, since, at, seq: ++seq, pid: process.pid, latch: { cpu: verdict.cpu ?? "unknown", mem: verdict.mem ?? "unknown" },
      cpu: { now: Math.round(cpu * 10) / 10, avg60: Math.round((window.reduce((s, x) => s + x.cpu, 0) / window.length) * 10) / 10 },
      cores: deps.cores(), load: [l[0] ?? 0, l[1] ?? 0, l[2] ?? 0].map((n) => Math.round(n * 100) / 100) as [number, number, number],
      freeMemoryPct: mem.freeMemoryPct ?? -1, ...(mem.pressure !== undefined ? { pressure: mem.pressure } : {}), ...(mem.segments !== undefined ? { segments: Math.round(mem.segments * 1000) / 1000 } : {}),
    };
    deps.write(p);
    return p;
  };
}

/** Runs the sampler every SAMPLE_MS inside a long-lived process; returns a stop function. A failed step is logged once and never stops the loop. */
export function startSampler(path: string = SNAPSHOT_PATH): () => void {
  // A reader that fails to open is tried again every interval, so a transient failure never leaves the job blind for
  // its lifetime; the stale snapshot reads unknown meanwhile, which Vigil Health reports.
  let step: (() => Pressure | null) | null = null;
  let told = false;
  const say = (what: string, e: unknown) => { if (!told) console.error(`machine-pressure: ${what}: ${e instanceof Error ? e.message : String(e)}`); told = true; };
  const run = () => {
    try {
      if (!step) {
        const kernel = realKernel();
        if (!kernel) throw new Error("no kernel reader on this platform");
        step = sampler({ kernel, now: Date.now, write: (p) => writeSnapshot(p, path), load: loadavg, cores: availableParallelism, prev: readPressure(Date.now(), path) });
      }
      step();
      told = false;
    } catch (e) { say(step ? "sample failed" : "no kernel reader", e); }
  };
  run();
  const id = setInterval(run, SAMPLE_MS);
  return () => clearInterval(id);
}

/** One line for a person. */
export function describe(p: Pressure): string {
  if (p.state === "unknown") return p.at ? "No machine verdict yet: the sampler is warming up or could not read memory." : "No fresh machine reading: the sampler in the Workflows dispatcher has not written one in the last 20 seconds.";
  const cpu = p.cpu ? `CPU ${Math.round(p.cpu.now)}% now, ${Math.round(p.cpu.avg60)}% over the last minute` : "CPU not read";
  const mins = Math.max(0, Math.round((p.at - p.since) / 60_000));
  const head = p.state === "room" ? "This Mac has room" : p.state === "busy" ? "This Mac is busy" : "This Mac is over its limit";
  return `${head}${p.why ? ` (${p.why === "cpu" ? "CPU" : "memory"})` : ""}${p.state !== "room" ? ` for ${mins} min` : ""}: ${cpu}; load ${p.load.map((n) => n.toFixed(1)).join(" ")} on ${p.cores} cores; memory ${p.freeMemoryPct < 0 ? "not read" : `${p.freeMemoryPct}% available`}${p.pressure !== undefined ? `, pressure ${p.pressure}` : ""}${p.segments !== undefined ? `, segments ${Math.round(p.segments * 100)}% of limit` : ""}.`;
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  if (verb === "now") {
    const p = readPressure();
    console.log(rest.includes("--json") ? JSON.stringify(p) : describe(p));
    process.exit(0);
  }
  if (verb === "sample") {
    const i = rest.indexOf("--for");
    const m = /^(\d+)(s|m)?$/.exec(i >= 0 ? rest[i + 1] ?? "" : "");
    const ms = m ? Number(m[1]) * (m[2] === "m" ? 60_000 : 1_000) : 30_000;
    // Its own file, so a foreground run never writes over the dispatcher's snapshot (one writer per path).
    const path = join(tmpdir(), `machine-pressure.sample.${process.pid}.json`);
    const stop = startSampler(path);
    try { await Bun.sleep(ms); console.log(describe(readPressure(Date.now(), path))); }
    finally { stop(); rmSync(path, { force: true }); }
    process.exit(0);
  }
  console.error("usage: MachinePressure.ts now [--json] | sample [--for 30s]");
  process.exit(2);
}
