#!/usr/bin/env bun
/**
 * PegWatch — scheduled CPU/GPU peg detector with cause heuristics.
 *
 * Runs once per invocation: the `pegwatch` workflow fires it every five minutes where Workflows runs it, else the
 * launchd agent com.lifeos.pegwatch every 960s. Doc: LIFEOS/DOCUMENTATION/Vigil/VigilSystem.md § Machine watch. Detects a pegged GPU (two ioreg samples ≥ threshold,
 * 5s apart) or pegged CPU (top second-sample ≥ threshold), attributes a likely
 * cause from the live process table, and surfaces a recommendation:
 *   - appends a JSONL record to MEMORY/OBSERVABILITY/pegwatch.jsonl (every run)
 *   - on a peg: Pulse banner via /notify with voice_enabled:false (cadence job
 *     — never voice, PREFERENCES § Background work), deduped to one
 *     alert per cause per hour via MEMORY/STATE/pegwatch.json
 *
 * GPU attribution is dynamic, never an app-signature table: per-process GPU
 * ms/s via `sudo -n powermetrics` when a sudoers carve-out permits it, else
 * live AGXDeviceUserClient context owners (IORegistry, root-free) ranked by
 * current CPU — output labeled "measured" vs "correlated, not proven".
 *
 * It also clears a disk jam: 30 or more same-named siblings stuck in disk wait under one
 * parent for two minutes are paused and let through four at a time, nothing killed, and the
 * jam is reported to Vigil (medium when cleared, high when it would not drain).
 *
 * CPU samples can miss contention when the run queue stays full. Five minutes of load at twice
 * the core count is a peg; fifteen minutes triggers a Vigil alert. The cause is named by
 * process family (a whole simulator, a whole Claude session, a dev server), never by the one busiest process name.
 *
 *   bun PegWatch.ts            # one scheduled check (quiet unless pegged)
 *   bun PegWatch.ts --force    # verbose run to stdout regardless of state
 *   bun PegWatch.ts --simulate-peg gpu|cpu   # exercise alert+dedupe path
 *
 * It reads memory on every run too: the kernel's pressure level, what the compressor holds, its segments against
 * their limit, swap, and who holds the most. The reading goes in every log line, and a warning tells Vigil once a
 * day: medium while it is filling, critical when only a restart will fix it.
 *
 * It cannot go blind under the load it exists to catch: every command it runs is killed at RUN_LIMIT_MS, a missing
 * CPU sample falls back to the load alone, and each run leaves a heartbeat in Vigil's heartbeats folder.
 *
 * @version 1.0.4.0
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import os from "node:os";
import { invariant } from "./Invariant";
import { lifeosPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

const OBS_DIR = lifeosPath("MEMORY", "OBSERVABILITY");
const LOG_PATH = join(OBS_DIR, "pegwatch.jsonl");
const STATE_PATH = lifeosPath("MEMORY", "STATE", "pegwatch.json");
const PULSE_NOTIFY = "http://localhost:31337/notify";

export const GPU_PEG = 90; // % — both samples must reach it
export const CPU_PEG = 90; // % — total (100 - idle)
export const LOAD_PEG = 2; // runnable work per core (load average / cores): twice what the machine can run
export const LOAD_CPU_FLOOR = 50; // % — a high load with an idle CPU is not a CPU problem
const DEDUPE_MS = 60 * 60 * 1000;

const FORCE = process.argv.includes("--force");
const SIM = (() => {
  const i = process.argv.indexOf("--simulate-peg");
  return i >= 0 ? process.argv[i + 1] : null;
})();

export const RUN_LIMIT_MS = 20_000;

/** One command's stdout. A command that outlives its limit is killed and reads as empty, so a hung sampler on a jammed Mac costs one reading, never the run. */
export async function run(cmd: string[], limitMs: number = RUN_LIMIT_MS): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* already gone */ } }, limitMs);
  try {
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return proc.signalCode ? "" : out;
  } finally { clearTimeout(timer); }
}

/** The run's sign of life in Vigil's heartbeats folder, so a watcher that stopped running shows there as stale. Never fails a run. */
export async function beat(now: Date = new Date(), intervalS: number = Number(process.env.PEGWATCH_INTERVAL_S) || 960): Promise<string | null> {
  invariant(intervalS > 0 && Number.isFinite(now.getTime()), "a heartbeat carries a timestamp and a positive interval");
  try {
    const { statePath } = await import("../VIGIL/State");
    const path = statePath("heartbeats", "pegwatch.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ source: "pegwatch", ts: now.toISOString(), interval_seconds: intervalS, ok: true }));
    return path;
  } catch (e) {
    console.error(`pegwatch: heartbeat not written: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Max "Device Utilization %" across IOAccelerator entries; null if unavailable (no ioreg off macOS, public issue #2832, @pana-ce). */
export async function gpuUtil(platform: NodeJS.Platform = process.platform): Promise<number | null> {
  if (platform !== "darwin") return null;
  const out = await run(["/usr/sbin/ioreg", "-r", "-c", "IOAccelerator", "-d", "1"]);
  const matches = [...out.matchAll(/"Device Utilization %"=(\d+)/g)].map((m) => Number(m[1]));
  return matches.length ? Math.max(...matches) : null;
}

/**
 * Total CPU % busy between two samples of the aggregate `cpu` line of /proc/stat (user nice system idle iowait irq
 * softirq steal ...); idle is idle + iowait. Null when either sample is unreadable or no time passed.
 */
export function cpuFromProcStat(before: string, after: string): number | null {
  const ticks = (t: string) => t.split("\n").find((l) => /^cpu\s/.test(l))?.trim().split(/\s+/).slice(1).map(Number);
  const a = ticks(before), b = ticks(after);
  if (!a || !b || a.length < 4 || b.length < 4 || [...a, ...b].some((n) => !Number.isFinite(n))) return null;
  const sum = (v: number[]) => v.slice(0, 8).reduce((x, y) => x + y, 0);
  const idle = (v: number[]) => v[3]! + (v[4] ?? 0);
  const total = sum(b) - sum(a);
  return total > 0 ? (100 * (total - (idle(b) - idle(a)))) / total : null;
}

/**
 * Total CPU % from top's second sample (first sample is since-boot garbage). `top -l` is the macOS form, so Linux
 * reads two /proc/stat samples two seconds apart instead, and any other platform reports null (public issue #2832, @pana-ce).
 */
export async function cpuUtil(
  platform: NodeJS.Platform = process.platform,
  readStat: () => string = () => readFileSync("/proc/stat", "utf8"),
  sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
): Promise<number | null> {
  if (platform === "linux") {
    try { const a = readStat(); await sleep(2000); return cpuFromProcStat(a, readStat()); } catch { return null; }
  }
  if (platform !== "darwin") return null;
  const out = await run(["/usr/bin/top", "-l", "2", "-n", "0", "-s", "2"]);
  const lines = out.split("\n").filter((l) => l.startsWith("CPU usage:"));
  const last = lines[lines.length - 1];
  const idle = last?.match(/([\d.]+)% idle/);
  return idle ? 100 - Number(idle[1]) : null;
}

interface Proc { cpu: number; mem: number; name: string }

/** The process-list argv: BSD `-c` gives the bare command name on macOS; procps prints it with plain `-eo` (public issue #2832, @pana-ce). */
export function topProcsArgv(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "darwin" ? ["/bin/ps", "-Aceo", "pcpu=,rss=,comm="] : ["/bin/ps", "-eo", "pcpu=,rss=,comm="];
}

async function topProcs(): Promise<Proc[]> {
  const out = await run(topProcsArgv());
  return out
    .split("\n")
    .map((l) => l.trim().match(/^([\d.]+)\s+(\d+)\s+(.+)$/))
    .flatMap((m) => (m ? [{ cpu: Number(m[1]), mem: Number(m[2]), name: m[3] }] : []))
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, 8);
}

// ---- Dynamic GPU attribution (no hardcoded app names) ----------------------
// Ground truth (per-process GPU ms/s) exists only behind root: powermetrics.
// If a sudoers carve-out permits it non-interactively, use it. Otherwise fall
// back to correlation: the AGX driver lists every GPU context's owning pid in
// the IORegistry (no root needed) — rank those owners by live CPU. Correlation
// is labeled as such and never stated as fact.

interface GpuActor { pid: number; name: string; metric: number; how: "measured" | "correlated" }

/** Definitive: per-process GPU ms/s from a 3s powermetrics sample (root path). */
async function gpuActorsMeasured(): Promise<GpuActor[] | null> {
  const proc = Bun.spawn(
    ["sudo", "-n", "/usr/bin/powermetrics", "--samplers", "tasks", "--show-process-gpu", "-i", "3000", "-n", "1"],
    { stdout: "pipe", stderr: "ignore" },
  );
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) return null; // no sudoers carve-out — fall back
  const actors: GpuActor[] = [];
  for (const line of out.split("\n")) {
    // task table rows: "Name  pid  ... GPU ms/s" — take name, pid, last numeric column
    const m = line.match(/^(\S.*?)\s{2,}(\d+)\s.*?([\d.]+)\s*$/);
    if (m && Number(m[3]) > 0) actors.push({ pid: Number(m[2]), name: m[1].trim(), metric: Number(m[3]), how: "measured" });
  }
  return actors.sort((a, b) => b.metric - a.metric).slice(0, 5);
}

/** Fallback: GPU-context owners from the IORegistry, ranked by their live CPU. */
async function gpuActorsCorrelated(): Promise<GpuActor[]> {
  const out = await run(["/usr/sbin/ioreg", "-c", "AGXDeviceUserClient", "-r", "-d", "1"]);
  const owners = new Map<number, string>();
  for (const m of out.matchAll(/"IOUserClientCreator" = "pid (\d+), ([^"]+)"/g)) {
    owners.set(Number(m[1]), m[2]);
  }
  const actors: GpuActor[] = [];
  for (const [pid, name] of owners) {
    const psOut = (await run(["/bin/ps", "-o", "pcpu=,comm=", "-p", String(pid)])).trim();
    const m = psOut.match(/^([\d.]+)\s+(.+)$/);
    const cpu = m ? Number(m[1]) : NaN;
    // ioreg truncates creator names at 16 chars; ps has the full one
    const fullName = m ? (m[2].split("/").pop() ?? name) : name;
    if (Number.isFinite(cpu) && cpu > 10) actors.push({ pid, name: fullName, metric: cpu, how: "correlated" });
  }
  return actors.sort((a, b) => b.metric - a.metric).slice(0, 5);
}

async function gpuActors(): Promise<GpuActor[]> {
  return (await gpuActorsMeasured()) ?? (await gpuActorsCorrelated());
}

/**
 * Rank potential causes by observed activity and timing. Application names alone cannot identify a GPU peg.
 * WindowServer is the compositor: when it tops the ranking, the producer is
 * the next-ranked actor, so both are named.
 */
function diagnoseGpu(actors: GpuActor[]): { cause: string; rec: string } {
  if (actors.length === 0) {
    return {
      cause: "gpu-unattributed",
      rec: "GPU is pegged but no user-space actor is measurable (system/root process, or no busy context owners). Run `sudo powermetrics --samplers tasks --show-process-gpu -i 3000 -n 1` for ground truth.",
    };
  }
  const how = actors[0].how;
  const unit = how === "measured" ? "GPU ms/s" : "% CPU (context owner)";
  const ranking = actors.map((a) => `${a.name} (${a.metric.toFixed(1)} ${unit})`).join(", ");
  const producer = actors.find((a) => !/WindowServer/.test(a.name)) ?? actors[0];
  const viaCompositor = /WindowServer/.test(actors[0].name) && producer !== actors[0];
  const confidence = how === "measured" ? "measured" : "correlated, not proven";
  return {
    cause: `gpu:${producer.name}`,
    rec: `${confidence}: ${producer.name} is the top ${viaCompositor ? "producer behind WindowServer's compositing" : "GPU actor"}. Ranking: ${ranking}. Quit/inspect that process first${/Chrome|Safari|Helper/.test(producer.name) ? " (for a browser, its task manager shows the tab)" : ""}.`,
  };
}

// ---- Overload (load average) and cause by process family ---------------------

export interface Load { l1: number; l5: number; l15: number }

/** The 1, 5 and 15 minute load averages divided by the core count: 1.0 is a full machine, 2.0 is twice that. */
export function loadPerCore(load: number[] = os.loadavg(), cores: number = os.cpus().length): Load {
  const n = Math.max(1, cores);
  return { l1: (load[0] ?? 0) / n, l5: (load[1] ?? 0) / n, l15: (load[2] ?? 0) / n };
}

/**
 * Pegged: the CPU sample is at the peg, or five minutes of load sit at twice the cores while the CPU is busy.
 * Sustained: fifteen minutes of that load, which one run can see, so the report does not wait for a second run.
 * If the CPU sample is missing, use load by itself. A platform without load averages reports zeros.
 */
export function overload(cpu: number | null, load: Load): { pegged: boolean; sustained: boolean } {
  const busy = cpu === null || cpu >= LOAD_CPU_FLOOR;
  return { pegged: (cpu !== null && cpu >= CPU_PEG) || (busy && load.l5 >= LOAD_PEG), sustained: busy && load.l15 >= LOAD_PEG };
}

/** Programs started per second, from how far the pid counter moved; null when it wrapped or no time passed. */
export function launchRate(pidBefore: number, pidAfter: number, seconds: number): number | null {
  const d = pidAfter - pidBefore;
  return d < 0 || seconds <= 0 ? null : d / seconds;
}

async function probePid(): Promise<number> {
  const p = Bun.spawn(["/usr/bin/true"], { stdout: "ignore", stderr: "ignore" });
  await p.exited;
  return p.pid;
}

export interface Family { label: string; cpu: number; count: number }

/** Who owns a process's work: the Claude session above it, else its ancestor directly under launchd. */
function ownerOf<T extends { pid: number; ppid: number }>(r: T, by: Map<number, T>, isSession: (p: T) => boolean): T {
  let root = r, session: T | null = null;
  const seen = new Set<number>();
  for (let p: T | undefined = r; p && p.pid > 1 && !seen.has(p.pid); p = by.get(p.ppid)) {
    seen.add(p.pid);
    root = p;
    if (isSession(p)) session = p;
  }
  return session ?? root;
}

const WRAPPER = /^(node|bun|deno|python[\d.]*|Python|ruby|sh|bash|zsh|fish|env|sudo|login)$/;

/**
 * CPU summed by who owns the work, largest first. A process belongs to the Claude session above it, else to its
 * ancestor directly under launchd, so a simulator's 200 processes or a session's whole build count as one user.
 * `names` is ps's bare command name by pid (it may hold spaces, which the comm column in a Row cannot).
 */
export function families(rows: Row[], names: Map<number, string> = new Map()): Family[] {
  const by = new Map(rows.map((r) => [r.pid, r]));
  const nameOf = (r: Row) => names.get(r.pid) ?? r.comm.split("/").pop() ?? r.comm;
  const shown = (r: Row) => {
    if (!WRAPPER.test(nameOf(r))) return nameOf(r);
    const script = r.args.split(/\s+/).slice(1).find((t) => t.length > 0 && !t.startsWith("-"));
    // The bare name, without a path or a script extension: this label can reach the principal as a text.
    return script ? (script.split("/").pop() ?? script).replace(/\.(ts|js|mjs|cjs|sh|py|rb)$/, "") : nameOf(r);
  };
  const groups = new Map<number, { root: Row; cpu: number; count: number; busiest: Row | null }>();
  for (const r of rows) {
    if (r.pid <= 1 || r.pid === process.pid) continue;
    const owner = ownerOf(r, by, (p) => nameOf(p) === "claude");
    const g = groups.get(owner.pid) ?? { root: owner, cpu: 0, count: 0, busiest: null };
    g.cpu += r.cpu;
    g.count++;
    if (r.pid !== owner.pid && (!g.busiest || r.cpu > g.busiest.cpu)) g.busiest = r;
    groups.set(owner.pid, g);
  }
  return [...groups.values()]
    .sort((x, y) => y.cpu - x.cpu)
    .map((g) => {
      const root = nameOf(g.root), busy = g.busiest && g.busiest.cpu >= 20 ? shown(g.busiest) : null;
      const label = root === "launchd_sim" ? "iOS Simulator"
        : root === "claude" ? (busy ? `a Claude session running ${busy}` : "a Claude session")
        : WRAPPER.test(root) ? (g.busiest ? shown(g.busiest) : shown(g.root))
        : root;
      return { label, cpu: Math.round(g.cpu * 10) / 10, count: g.count };
    });
}

async function psNames(platform: NodeJS.Platform = process.platform): Promise<Map<number, string>> {
  const out = await run(platform === "darwin" ? ["/bin/ps", "-Aceo", "pid=,comm="] : ["/bin/ps", "-eo", "pid=,comm="]);
  return new Map(out.split("\n").flatMap((l) => { const m = l.trim().match(/^(\d+)\s+(.+)$/); return m ? [[+m[1], m[2]] as [number, string]] : []; }));
}

/** "11 cores, 225 processes" for a family: plain words, because this sentence can reach the principal as a text. */
function famText(f: Family): string {
  const cores = f.cpu / 100;
  return `${f.label} (${cores >= 10 ? Math.round(cores) : cores.toFixed(1)} cores${f.count > 1 ? `, ${f.count} processes` : ""})`;
}

/** CPU peg cause: the largest family IS the measurement; only two known
 *  non-obvious interpretations are special-cased (they mislead operators). */
export function diagnoseCpu(procs: Proc[], fams: Family[] = [], launches: number | null = null): { cause: string; rec: string } {
  const top = procs[0], lead = fams[0];
  if (lead ? /^(mds|mds_stores|mdworker\w*)$/.test(lead.label) : procs.some((p) => /mds_stores|mdworker/.test(p.name) && p.cpu > 30)) {
    return {
      cause: "spotlight-indexing",
      rec: "Spotlight is (re)indexing — heavy after a reboot or big file churn. It settles on its own; check progress with `mdutil -s /`.",
    };
  }
  if (lead ? lead.label === "kernel_task" : procs.some((p) => /kernel_task/.test(p.name) && p.cpu > 50)) {
    return {
      cause: "thermal",
      rec: "kernel_task high IS the cooling response, not a runaway process. Check vents/ambient temp and what else is hot; never kill it.",
    };
  }
  if (lead) {
    const storm = launches !== null && launches >= 50 ? ` About ${Math.round(launches)} programs are starting every second, which is itself a load.` : "";
    return {
      cause: `cpu:${lead.label}`,
      rec: `Biggest users: ${fams.slice(0, 3).map(famText).join(", ")}.${storm} Stopping the first frees the most.`,
    };
  }
  return {
    cause: `cpu:${top?.name ?? "unknown"}`,
    rec: `Top consumers: ${procs.slice(0, 3).map((p) => `${p.name} (${p.cpu}%)`).join(", ")}.`,
  };
}

// ---- Memory ---------------------------------------------------------------------
// A Mac can run out of memory over days while its CPU reads fine: the compressor fills, swap grows, and the kernel
// panics when the compressor's segments reach their limit. Every run reads what the kernel says about memory and who
// holds it, records it beside CPU and load, and judges it. Swap is recorded and not judged: the segments limit
// already measures what swap exhausts. Holders are ranked by resident memory, which misses a holder's compressed
// pages; the system-wide compressor readings cover that side.

export const MEM_COMPRESSED_WARN = 0.1; // the compressor's share of RAM
export const MEM_SEGMENTS_WARN = 0.5;   // compressor segments against the kernel's own limit; at 1.0 the kernel panics
export const MEM_SEGMENTS_CRIT = 0.75;
export const MEM_LEAK_SHARE = 0.04;     // one root service holding this share of RAM, and at least MEM_LEAK_FLOOR, is leaking
export const MEM_LEAK_FLOOR = 4 * 2 ** 30;
export const MEM_LEAK_CRIT_SHARE = 0.1;

const MEM_SYSCTLS = ["kern.memorystatus_vm_pressure_level", "vm.compressor.segment.total", "vm.compressor.segment.limit", "vm.compressor.swapper.swapfile_cnt", "vm.swapusage", "hw.memsize"];

export interface MemRow { pid: number; ppid: number; uid: number; rssKb: number; name: string }
export interface MemHolder { label: string; bytes: number; count: number; system: boolean }
/** One run's memory reading. Null is a value the machine did not give, never zero. */
export interface MemReading {
  ramBytes: number;
  /** The kernel's pressure level: 1 normal, 2 warning, 4 critical. */
  pressure: number | null;
  /** RAM the compressor occupies. */
  compressedBytes: number | null;
  swapUsedBytes: number | null;
  swapfiles: number | null;
  /** Compressor segments in use as a share of the kernel's limit, 0 to 1. */
  segments: number | null;
  procs: number | null;
  /** Who holds resident memory, largest first. */
  holders: MemHolder[];
}
export type MemLevel = "ok" | "warn" | "critical" | "unknown";
export interface MemVerdict { level: MemLevel; reasons: string[]; leak: MemHolder | null }

/**
 * Resident memory summed by who owns the work, largest first: every Claude session together, an app with its
 * helpers, a service by itself. A holder is a system service when its owner runs as root directly under launchd,
 * which is the kind nothing short of a restart (or an admin) can stop.
 */
export function memHolders(rows: MemRow[]): MemHolder[] {
  const by = new Map(rows.map((r) => [r.pid, r]));
  const groups = new Map<string, MemHolder & { kb: number }>();
  for (const r of rows) {
    if (r.pid <= 1) continue;
    const owner = ownerOf(r, by, (p) => p.name === "claude");
    const label = owner.name === "launchd_sim" ? "iOS Simulator" : owner.name === "claude" ? "Claude sessions" : owner.name;
    const system = owner.uid === 0 && owner.ppid === 1;
    const key = label + (system ? ":system" : "");
    const g = groups.get(key) ?? { label, bytes: 0, count: 0, system, kb: 0 };
    g.kb += r.rssKb;
    g.count++;
    groups.set(key, g);
  }
  return [...groups.values()].sort((x, y) => y.kb - x.kb).map((g) => ({ label: g.label, bytes: g.kb * 1024, count: g.count, system: g.system }));
}

/** The reading from the three commands' output: sysctl (name: value lines), vm_stat, and ps (pid ppid uid rss name). Pure. */
export function parseMemory(sysctl: string, vmStat: string, ps: string, totalRam: number = os.totalmem()): MemReading {
  const num = (name: string): number | null => {
    const line = sysctl.split("\n").find((l) => l.startsWith(name + ":"));
    const v = line?.slice(name.length + 1).trim();
    return v && /^\d+$/.test(v) ? Number(v) : null;
  };
  const page = Number(vmStat.match(/page size of (\d+) bytes/)?.[1]) || null;
  const occupied = vmStat.match(/Pages occupied by compressor:\s+(\d+)/);
  const swap = sysctl.match(/^vm\.swapusage:.*?used = ([\d.]+)([KMG])/m);
  const unit: Record<string, number> = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30 };
  const total = num("vm.compressor.segment.total"), limit = num("vm.compressor.segment.limit");
  const rows = ps.split("\n").flatMap((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    return m ? [{ pid: +m[1], ppid: +m[2], uid: +m[3], rssKb: +m[4], name: m[5] }] : [];
  });
  return {
    ramBytes: num("hw.memsize") ?? totalRam,
    pressure: num("kern.memorystatus_vm_pressure_level"),
    compressedBytes: page !== null && occupied ? Number(occupied[1]) * page : null,
    swapUsedBytes: swap ? Math.round(Number(swap[1]) * unit[swap[2]]!) : null,
    swapfiles: num("vm.compressor.swapper.swapfile_cnt"),
    segments: total !== null && limit ? total / limit : null,
    procs: rows.length || null,
    holders: memHolders(rows),
  };
}

/** Reads memory now. Off macOS only the holders are readable, so the kernel readings are null. */
export async function readMemory(platform: NodeJS.Platform = process.platform): Promise<MemReading> {
  const darwin = platform === "darwin";
  const [sysctl, vmStat, ps] = await Promise.all([
    darwin ? run(["/usr/sbin/sysctl", ...MEM_SYSCTLS]) : Promise.resolve(""),
    darwin ? run(["/usr/bin/vm_stat"]) : Promise.resolve(""),
    run(darwin ? ["/bin/ps", "-Aceo", "pid=,ppid=,uid=,rss=,comm="] : ["/bin/ps", "-eo", "pid=,ppid=,uid=,rss=,comm="]),
  ]);
  return parseMemory(sysctl, vmStat, ps);
}

const gbOf = (bytes: number): number => { const g = bytes / 2 ** 30; return g >= 10 ? Math.round(g) : Math.round(g * 10) / 10; };
const pctOf = (share: number): number => Math.round(share * 100);

/**
 * Judges a reading. The kernel's own pressure level and the segments limit decide by themselves at both levels; the
 * compressor's share of RAM is an early warning and never reads critical by itself; a root service holding a large
 * share of RAM is a leak, which shedding cannot fix. A missing reading neither raises nor clears anything.
 */
export function memoryVerdict(m: MemReading): MemVerdict {
  const reasons: string[] = [];
  let level = 0;
  const raise = (to: number, why: string) => { level = Math.max(level, to); reasons.push(why); };
  if (m.pressure === 4) raise(2, "macOS reports memory pressure at its critical level");
  else if (m.pressure === 2) raise(1, "macOS reports memory pressure at its warning level");
  if (m.segments !== null && m.segments >= MEM_SEGMENTS_WARN) raise(m.segments >= MEM_SEGMENTS_CRIT ? 2 : 1, "the memory compressor is at " + pctOf(m.segments) + "% of its hard limit");
  if (m.compressedBytes !== null && m.ramBytes > 0 && m.compressedBytes / m.ramBytes >= MEM_COMPRESSED_WARN) raise(1, gbOf(m.compressedBytes) + " GB of memory is compressed, " + pctOf(m.compressedBytes / m.ramBytes) + "% of what the Mac has");
  const floor = Math.max(MEM_LEAK_FLOOR, MEM_LEAK_SHARE * m.ramBytes);
  const leak = m.holders.find((h) => h.system && h.bytes >= floor) ?? null;
  if (leak) raise(leak.bytes >= MEM_LEAK_CRIT_SHARE * m.ramBytes ? 2 : 1, leak.label + ", a macOS system service, is holding " + gbOf(leak.bytes) + " GB, and only a restart frees it");
  const known = m.pressure !== null || m.segments !== null || m.compressedBytes !== null || m.holders.length > 0;
  return { level: level === 2 ? "critical" : level === 1 ? "warn" : known ? "ok" : "unknown", reasons, leak };
}

/** The memory block of a log line: the reading in gigabytes, the verdict, and the five largest holders. */
export function memRecord(m: MemReading, v: MemVerdict): Record<string, unknown> {
  const gb = (b: number | null) => (b === null ? null : Math.round((b / 2 ** 30) * 10) / 10);
  return {
    level: v.level, pressure: m.pressure, compressedGb: gb(m.compressedBytes), swapGb: gb(m.swapUsedBytes), swapfiles: m.swapfiles,
    segmentsPct: m.segments === null ? null : Math.round(m.segments * 1000) / 10, procs: m.procs,
    top: m.holders.slice(0, 5).map((h) => ({ label: h.label, gb: gb(h.bytes), count: h.count, ...(h.system ? { system: true } : {}) })),
    ...(v.reasons.length ? { reasons: v.reasons } : {}),
  };
}

/**
 * What Vigil is told about a verdict, in plain words because it can reach the principal as a text: nothing while
 * memory is fine, a medium event while memory is filling, and a critical one saying a restart is needed when a system
 * service is leaking or the verdict is critical. Critical, because Vigil holds a high event behind the day's text caps
 * and files it to the digest in quiet hours, and this is the text that must arrive. One event a day of each kind (the
 * day is in the dedup key).
 */
export function memoryEvent(m: MemReading, v: MemVerdict, day: string): { severity: "critical" | "medium"; title: string; summary: string; dedup: string } | null {
  if (v.level !== "warn" && v.level !== "critical") return null;
  const said = v.reasons.map((r) => r.charAt(0).toUpperCase() + r.slice(1)).join(". ") + ".";
  const holders = m.holders.filter((h) => h !== v.leak).slice(0, 3).map((h) => h.label + " (" + gbOf(h.bytes) + " GB" + (h.count > 1 ? ", " + h.count + " processes" : "") + ")").join(", ");
  const biggest = holders ? " Biggest holders: " + holders + "." : "";
  const byHand = " Restarting that service takes your password, and restarting the Mac clears it too. I can't do either myself.";
  // Two stories, so a leak that was texted about and then reaches critical is texted about again (Vigil holds a repeat of one story for 72 hours).
  if (v.level === "critical") return { severity: "critical", title: v.leak ? "The Mac is nearly out of memory: a system service is leaking and needs a restart" : "The Mac is nearly out of memory and needs a restart", summary: said + (v.leak ? byHand : biggest), dedup: "pegwatch:memory:critical:" + day };
  if (v.leak) return { severity: "critical", title: "A system service on the Mac is leaking memory and needs a restart", summary: said + byHand, dedup: "pegwatch:memory:leak:" + day };
  return { severity: "medium", title: "Mac memory is filling up", summary: said + biggest, dedup: "pegwatch:memory:warn:" + day };
}

// ---- Remediation ----
// On a CPU peg, PegWatch stops the two classes that are never legitimate at that point, then tells Vigil when the peg
// outlives the fix. Every kill is one Replay row. Anything outside these classes is reported, never touched.
//   - a one-shot scan (grep, rg, find, fd, du) still burning ≥ 50% after 10 minutes: a tool call that ran away
//   - a dev server (OrphanReaper's patterns) burning ≥ 50% after 24 hours: an idle dev server sits near 0%

export const SCAN_NAMES = new Set(["grep", "rg", "find", "fd", "du"]);
export const SCAN_MAX_S = 600;
export const DEV_MAX_S = 24 * 3600;
export const RUNAWAY_CPU = 50;

export interface Row { pid: number; ppid: number; cpu: number; ageS: number; comm: string; args: string }

/** ps `etime` ([[dd-]hh:]mm:ss) to seconds. */
export function etimeToS(e: string): number {
  const [d, rest] = e.includes("-") ? e.split("-") : ["0", e];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(d) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** Processes PegWatch will stop, with the reason. Pure: the ps rows in, the kill list out. */
export function runaways(rows: Row[], devPatterns: readonly RegExp[]): { row: Row; why: string }[] {
  const out: { row: Row; why: string }[] = [];
  for (const r of rows) {
    if (r.cpu < RUNAWAY_CPU || r.pid <= 1 || r.pid === process.pid) continue;
    const base = r.comm.split("/").pop() ?? r.comm;
    if (SCAN_NAMES.has(base) && r.ageS >= SCAN_MAX_S) out.push({ row: r, why: `scan ${base} at ${r.cpu}% for ${Math.round(r.ageS / 60)} min` });
    else if (r.ageS >= DEV_MAX_S && devPatterns.some((p) => p.test(r.args))) out.push({ row: r, why: `dev server at ${r.cpu}% for ${Math.round(r.ageS / 3600)} h` });
  }
  return out;
}

/**
 * The wrapper a runaway dev server dies with (its `bun run dev`), or null. Only a parent that is itself a dev-server
 * command is one: a server started straight from a shell has the shell as its parent, and that is never signalled.
 */
export function wrapperOf(row: Row, rows: Row[], devPatterns: readonly RegExp[]): number | null {
  const parent = row.ppid > 1 ? rows.find((r) => r.pid === row.ppid) : undefined;
  return parent && devPatterns.some((p) => p.test(parent.args)) ? parent.pid : null;
}

async function psRows(): Promise<Row[]> {
  const out = await run(["/bin/ps", "-Ao", "pid=,ppid=,pcpu=,etime=,comm=,args="]);
  return out.split("\n").flatMap((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    return m ? [{ pid: +m[1], ppid: +m[2], cpu: +m[3], ageS: etimeToS(m[4]), comm: m[5], args: m[6] }] : [];
  });
}

async function remediate(): Promise<{ pid: number; why: string; args: string }[]> {
  const { DEV_SERVER_PATTERNS } = await import("./OrphanReaper");
  const killed: { pid: number; why: string; args: string }[] = [];
  const rows = await psRows();
  for (const { row, why } of runaways(rows, DEV_SERVER_PATTERNS)) {
    try { process.kill(row.pid, "SIGTERM"); } catch { continue; }
    // A dev server's `bun run dev` wrapper dies with it; any other parent is left alone.
    const wrapper = why.startsWith("dev") ? wrapperOf(row, rows, DEV_SERVER_PATTERNS) : null;
    if (wrapper !== null) { try { process.kill(wrapper, "SIGTERM"); } catch { /* already gone */ } }
    killed.push({ pid: row.pid, why, args: row.args.slice(0, 200) });
  }
  if (killed.length) {
    await Bun.sleep(3000);
    for (const k of killed) { try { process.kill(k.pid, 0); process.kill(k.pid, "SIGKILL"); } catch { /* exited on TERM */ } }
  }
  return killed;
}

// ── Disk jam ────────────────────────────────────────────────────────────────
// A fan-out of identical children all stuck in disk wait under one parent. The CPU is idle while it happens, so the
// peg check above never sees it, yet every process that touches a file queues behind it, the window server and the
// Concurrent filesystem clones can saturate I/O while CPU remains below the peg threshold.
export const JAM_MIN = 30;       // same-named siblings under one parent
export const JAM_AGE_S = 120;    // each stuck at least this long
export const JAM_WIDTH = 4;      // how many run at once while it is let through
export const JAM_CAP_MS = 30 * 60_000;

export interface PsState { pid: number; ppid: number; state: string; ageS: number; comm: string }
export interface Jam { ppid: number; comm: string; pids: number[]; oldestS: number }

/** Groups of same-named siblings in uninterruptible wait (ps state U). Pure: the ps rows in, the jams out. */
export function diskJams(rows: PsState[]): Jam[] {
  const groups = new Map<string, Jam>();
  for (const r of rows) {
    // launchd's own children are system services, never a fan-out one of our tools started.
    if (!r.state.startsWith("U") || r.ageS < JAM_AGE_S || r.ppid <= 1 || r.pid === process.pid) continue;
    const comm = r.comm.split("/").pop() ?? r.comm;
    const key = `${r.ppid}:${comm}`;
    const g = groups.get(key) ?? { ppid: r.ppid, comm, pids: [], oldestS: 0 };
    g.pids.push(r.pid);
    g.oldestS = Math.max(g.oldestS, r.ageS);
    groups.set(key, g);
  }
  return [...groups.values()].filter((g) => g.pids.length >= JAM_MIN);
}

function stillRunning(pids: number[]): Set<number> {
  if (!pids.length) return new Set();
  const out = Bun.spawnSync(["/bin/ps", "-o", "pid=,state=", "-p", pids.join(",")]).stdout.toString();
  // A zombie has finished its work; only its parent has not collected it yet.
  return new Set(out.split("\n").flatMap((l) => { const m = l.trim().match(/^(\d+)\s+(\S+)/); return m && !m[2].startsWith("Z") ? [+m[1]] : []; }));
}

/**
 * Lets a jam through `width` at a time: pauses every member, resumes a few, and resumes the next as each one exits.
 * Nothing is killed, and however this ends (drained, cap reached, an error) every process it paused has been resumed.
 */
export async function meter(pids: number[], width = JAM_WIDTH, capMs = JAM_CAP_MS): Promise<{ finished: number; resumedAtCap: number; ms: number }> {
  invariant(Number.isInteger(width) && width > 0, `meter width is a positive whole number, got ${width}`);
  const send = (pid: number, sig: NodeJS.Signals) => { try { process.kill(pid, sig); return true; } catch { return false; } };
  const waiting = pids.filter((p) => p > 1 && p !== process.pid && send(p, "SIGSTOP"));
  const running = new Set<number>();
  const t0 = Date.now();
  let finished = pids.length - waiting.length;
  try {
    while ((waiting.length || running.size) && Date.now() - t0 < capMs) {
      const alive = stillRunning([...running]);
      for (const p of [...running]) if (!alive.has(p)) { running.delete(p); finished++; }
      while (running.size < width && waiting.length) {
        const p = waiting.shift()!;
        if (send(p, "SIGCONT")) running.add(p); else finished++;
      }
      await Bun.sleep(250);
    }
  } finally {
    for (const p of waiting) send(p, "SIGCONT");
  }
  return { finished, resumedAtCap: waiting.length, ms: Date.now() - t0 };
}

async function psStates(): Promise<PsState[]> {
  const out = await run(["/bin/ps", "-Ao", "pid=,ppid=,state=,etime=,comm="]);
  return out.split("\n").flatMap((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    return m ? [{ pid: +m[1], ppid: +m[2], state: m[3], ageS: etimeToS(m[4]), comm: m[5] }] : [];
  });
}

/** Finds every disk jam, lets each through, and reports it. Returns how many it found. */
async function clearJams(): Promise<number> {
  const jams = diskJams(await psStates());
  for (const jam of jams) {
    const parent = (await run(["/bin/ps", "-o", "args=", "-p", String(jam.ppid)])).trim().slice(0, 160) || `pid ${jam.ppid}`;
    const fix = process.argv.includes("--no-fix") ? null : await meter(jam.pids);
    logRecord({ ts: new Date().toISOString(), jam: true, comm: jam.comm, count: jam.pids.length, parent, oldestS: jam.oldestS, fix });
    const what = `${jam.pids.length} ${jam.comm} processes under "${parent}" were stuck in disk wait for ${Math.round(jam.oldestS / 60)} min, which freezes typing and windows`;
    const drained = fix !== null && fix.resumedAtCap === 0;
    await tellVigil({
      severity: drained ? "medium" : "high",
      title: drained ? `Cleared a disk jam: ${jam.pids.length} ${jam.comm} processes` : `Disk jam: ${jam.pids.length} ${jam.comm} processes stuck`,
      summary: drained ? `${what}. I let them through ${JAM_WIDTH} at a time; all finished in ${Math.round(fix.ms / 1000)} s and nothing was killed.`
        : `${what}. ${fix ? `Still not through after ${Math.round(fix.ms / 60000)} min, so they are all running again.` : "Not touched (--no-fix)."} Stop the parent to clear it.`,
      dedup: `pegwatch:jam:${jam.ppid}:${jam.comm}`, meta: { ppid: jam.ppid, comm: jam.comm, count: jam.pids.length, oldestS: jam.oldestS },
    });
    if (FORCE) console.log(JSON.stringify({ jam: jam.comm, count: jam.pids.length, parent, fix }));
  }
  return jams.length;
}

async function tellVigil(e: { severity: "critical" | "high" | "medium"; title: string; summary: string; dedup: string; meta: Record<string, unknown> }): Promise<void> {
  if (SIM) return;
  const { writeEvent } = await import("../REPLAY/index");
  const sent = writeEvent({
    id: crypto.randomUUID(), source: "pegwatch", ts: new Date().toISOString(), kind: "infra", severity: e.severity,
    title: e.title, summary: e.summary, ref: "LIFEOS/TOOLS/PegWatch.ts", url: null, privacy_class: "personal",
    dedup_key: e.dedup,
    // Replay meta holds scalars: lists ride as JSON text.
    meta: Object.fromEntries(Object.entries(e.meta).map(([k, v]) => [k, v === null || typeof v !== "object" ? (v as string | number | boolean | null) ?? null : JSON.stringify(v)])),
  }) as { ok: boolean; refused?: string };
  if (!sent.ok) console.error(`pegwatch: Replay refused the event: ${sent.refused}`);
}

interface State { lastAlert?: { cause: string; ts: number }; peggedSince?: number; lastMemAlert?: { key: string; ts: number } }

/** Tells Vigil about a memory verdict once per kind per day, and shows the Pulse banner at most once an hour. True when the state changed. */
async function reportMemory(m: MemReading, v: MemVerdict, state: State, now: Date = new Date()): Promise<boolean> {
  const e = memoryEvent(m, v, now.toISOString().slice(0, 10));
  if (!e) return false;
  const last = state.lastMemAlert;
  if (last?.key === e.dedup && now.getTime() - last.ts < DEDUPE_MS) return false;
  if (last?.key !== e.dedup) await tellVigil({ severity: e.severity, title: e.title, summary: e.summary, dedup: e.dedup, meta: { mem: memRecord(m, v) } });
  await notify("⚠️ " + e.title + ". " + e.summary);
  state.lastMemAlert = { key: e.dedup, ts: now.getTime() };
  return true;
}

function readState(): State {
  try { return JSON.parse(readFileSync(STATE_PATH, "utf8")); } catch { return {}; }
}

function writeState(state: State): void {
  invariant(!state.lastAlert || (state.lastAlert.cause.length > 0 && state.lastAlert.ts > 0),
    "pegwatch state lastAlert must carry a non-empty cause and a positive timestamp");
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function logRecord(record: Record<string, unknown>): void {
  invariant(typeof record.ts === "string" && (record.ts as string).length > 0, "pegwatch record needs an ISO ts");
  const line = JSON.stringify(record);
  invariant(JSON.parse(line) !== null, "pegwatch record must round-trip as JSON");
  mkdirSync(OBS_DIR, { recursive: true });
  appendFileSync(LOG_PATH, line + "\n");
}

async function notify(message: string): Promise<boolean> {
  try {
    const res = await fetch(PULSE_NOTIFY, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, voice_enabled: false }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false; // Pulse down: the JSONL record still carries the finding
  }
}

/** One reading: sample, beat, record, report. */
async function watch(): Promise<void> {
  const gpu1 = SIM === "gpu" ? 97 : await gpuUtil();
  const pid0 = SIM ? null : await probePid();
  const t0 = Date.now();
  const cpu = SIM === "cpu" ? 95 : await cpuUtil();
  const launches = pid0 === null ? null : launchRate(pid0, await probePid(), (Date.now() - t0) / 1000);
  const load = loadPerCore();
  const mem = SIM ? null : await readMemory();
  const memV = mem ? memoryVerdict(mem) : null;
  if (!SIM) await beat();
  let gpu2: number | null = gpu1;
  if (gpu1 !== null && gpu1 >= GPU_PEG && !SIM) {
    await Bun.sleep(5000);
    gpu2 = await gpuUtil();
  }

  const gpuPegged = gpu1 !== null && gpu2 !== null && gpu1 >= GPU_PEG && gpu2 >= GPU_PEG;
  const over = SIM ? { pegged: SIM === "cpu", sustained: false } : overload(cpu, load);
  const cpuPegged = over.pegged;
  const ts = new Date().toISOString();
  const seen = { load: [load.l1, load.l5, load.l15].map((n) => Math.round(n * 100) / 100), launches: launches === null ? null : Math.round(launches), ...(mem && memV ? { mem: memRecord(mem, memV) } : {}) };

  const state = readState();
  const memTold = mem && memV ? await reportMemory(mem, memV, state) : false;
  if (!gpuPegged && !cpuPegged) {
    logRecord({ ts, gpu: gpu1, cpu, ...seen, pegged: false });
    if (state.peggedSince || memTold) writeState({ lastAlert: state.lastAlert, lastMemAlert: state.lastMemAlert });
    if (FORCE) console.log(`ok — gpu=${gpu1}% cpu=${cpu?.toFixed(1)}% load/core=${seen.load.join(" ")} memory=${memV?.level ?? "not read"}${memV?.reasons.length ? ` (${memV.reasons.join("; ")})` : ""}`);
    return;
  }

  // A machine with no CPU left outranks a busy GPU: when both are true the report is about the CPU.
  const kind = cpuPegged ? "cpu" : "gpu";
  const killed = cpuPegged && !SIM && !process.argv.includes("--no-fix") ? await remediate() : [];
  const procs = await topProcs();
  const actors = gpuPegged ? await gpuActors() : [];
  const fams = cpuPegged && !SIM ? families(await psRows(), await psNames()) : [];
  const { cause, rec } = kind === "gpu" ? diagnoseGpu(actors) : diagnoseCpu(procs, fams, launches);
  logRecord({ ts, gpu: gpu1, gpu2, cpu, ...seen, pegged: true, kind, cause, rec, actors, top: procs.slice(0, 5), families: fams.slice(0, 5), killed });

  const peggedSince = state.peggedSince ?? Date.now();
  state.peggedSince = peggedSince;
  if (killed.length) {
    await tellVigil({ severity: "medium", title: `Stopped ${killed.length} runaway process${killed.length > 1 ? "es" : ""} pegging the Mac`,
      summary: killed.map((k) => `${k.why}: ${k.args}`).join("; "), dedup: `pegwatch:fixed:${killed.map((k) => k.pid).join(",")}`, meta: { killed } });
  }
  // Pegged across two runs (about 10 minutes), or fifteen minutes of load one run can see, with nothing left PegWatch
  // may stop: the principal gets a text.
  const minutes = Math.round((Date.now() - peggedSince) / 60000);
  const overloaded = kind === "cpu" && over.sustained;
  if (minutes >= 9 || overloaded) {
    // A machine with no CPU left is a text. A busy GPU alone (a local model running for hours) is digest news.
    await tellVigil({ severity: kind === "cpu" ? "high" : "medium",
      title: overloaded ? `Mac overloaded for 15 minutes: ${load.l15.toFixed(1)} times more work than it can run` : `Mac ${kind.toUpperCase()} pegged for ${minutes} min`,
      summary: `${rec}${killed.length ? ` Already stopped: ${killed.map((k) => k.why).join("; ")}.` : ""}`,
      // One overload is one report an hour, whichever family leads at that minute; a plain peg stays keyed by its cause.
      dedup: overloaded ? `pegwatch:overloaded:${new Date().toISOString().slice(0, 13)}` : `pegwatch:pegged:${cause}:${new Date().toISOString().slice(0, 13)}`, meta: { cpu, gpu: gpu1, ...seen, top: procs.slice(0, 5), families: fams.slice(0, 5) } });
  }

  const dup = state.lastAlert && state.lastAlert.cause === cause && Date.now() - state.lastAlert.ts < DEDUPE_MS;
  if (!dup) {
    const pct = kind === "gpu" ? `GPU pegged at ${gpu1}%` : overloaded || (cpu ?? 0) < CPU_PEG ? `Mac overloaded at ${load.l5.toFixed(1)} times its cores` : `CPU pegged at ${cpu?.toFixed(0)}%`;
    await notify(`⚠️ ${pct} — likely ${cause}. ${rec}`);
    state.lastAlert = { cause, ts: Date.now() };
  }
  writeState(state);
  if (FORCE || SIM) {
    console.log(JSON.stringify({ kind, cause, rec, load: seen.load, launches: seen.launches, memory: memV?.level ?? null, sustained: overloaded, deduped: Boolean(dup), top: procs.slice(0, 3) }, null, 2));
  }
}

/** The reading comes first and the jam after it: letting a jam through can take JAM_CAP_MS, and a watch that waits on it has no reading, no record and a stale heartbeat for that long. */
async function main(): Promise<void> {
  await watch();
  if (!SIM) await clearJams();
}

if (import.meta.main) await main();
