import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine, MachineState, Roster } from "./types";

export type RunCaps = { memoryMax: string; cpuQuota: string };
export type RunSize = { cores: number; ramGb: number };
export const RUN_SIZE: RunSize = { cores: 2, ramGb: 4 };

export function checkedSize(value: unknown): RunSize {
  const size = value as Partial<RunSize> | null;
  if (typeof size?.cores !== "number" || !Number.isFinite(size.cores) || size.cores <= 0 ||
      typeof size.ramGb !== "number" || !Number.isFinite(size.ramGb) || size.ramGb <= 0 ||
      Object.keys(size).some(k => k !== "cores" && k !== "ramGb"))
    throw new Error("runSize needs only cores and ramGb, both positive finite numbers");
  return { cores: size.cores, ramGb: size.ramGb };
}

export function checkedCaps(value: unknown): RunCaps {
  const caps = value as Partial<RunCaps> | null;
  if (typeof caps?.memoryMax !== "string" || Object.keys(caps).some(k => k !== "cpuQuota" && k !== "memoryMax") || !/^[1-9]\d{0,15}[KMGT]?$/.test(caps.memoryMax)
    || typeof caps.cpuQuota !== "string" || !/^[1-9]\d{0,8}(?:\.\d{1,2})?%$/.test(caps.cpuQuota)) {
    throw new Error("runCaps needs a positive memoryMax (bytes or K/M/G/T) and cpuQuota (percent)");
  }
  return { memoryMax: caps.memoryMax, cpuQuota: caps.cpuQuota };
}

function memoryBytes(memoryMax: string): bigint {
  const [, amount, suffix] = /^(\d+)([KMGT]?)$/.exec(memoryMax)!;
  return BigInt(amount!) * 1024n ** BigInt(" KMGT".indexOf(suffix!));
}

export function packageSize(caps: RunCaps) {
  const { memoryMax, cpuQuota } = checkedCaps(caps);
  return { ramGb: Number(memoryBytes(memoryMax)) / 1024 ** 3, cores: Number(cpuQuota.slice(0, -1)) / 100 };
}

export function assertFits(size: RunSize, caps: RunCaps, label: string) {
  const limit = packageSize(caps);
  // A calculated cap is rounded down, so a size that divides the box exactly lands a hair above it.
  if (size.cores > limit.cores + 1e-4 || size.ramGb > limit.ramGb + 1e-6)
    throw new Error(`${label} runSize (${size.cores} cores, ${size.ramGb} GiB) exceeds burst cap (${caps.cpuQuota}, ${caps.memoryMax})`);
}

export function defaultSize(caps?: RunCaps): RunSize {
  if (!caps) return RUN_SIZE;
  const limit = packageSize(caps);
  return { cores: Math.min(RUN_SIZE.cores, limit.cores), ramGb: Math.min(RUN_SIZE.ramGb, limit.ramGb) };
}

/** How many runs of a configured size fit on the box. The slot count assumes a fixed run size, so a larger one needs its own count. */
export function runsThatFit(size: RunSize, { facts, capabilities }: MachineState): number {
  if (!facts?.cores || !facts.ramGb) return capabilities.slots;
  // 18 * 0.9 / 5.4 is 2.9999999999999996, which would lose a whole run.
  const fit = Math.floor(Math.min(facts.cores / size.cores, usableRamGb(facts.ramGb) / size.ramGb) * (1 + 1e-12));
  return Math.max(1, Math.min(capabilities.slots, fit));
}

/** Cores nobody reserved are lent to whoever wants them, so a run can reach its own share plus all the spare ones. Memory cannot be taken back, so it is only divided. */
function burstCaps(size: RunSize, machine: MachineState): RunCaps {
  const runs = runsThatFit(size, machine);
  const { memoryMax } = runCaps(undefined, { ...machine, capabilities: { ...machine.capabilities, slots: runs } });
  const cores = Math.max(machine.facts!.cores! - (runs - 1) * size.cores, 0.01);
  return checkedCaps({ memoryMax, cpuQuota: `${Number((cores * 100).toFixed(2))}%` });
}

/** `size` is the reservation the run was given, when it differs from the machine's own. */
export function machineSizing(roster: Roster, row: Machine, machine?: MachineState, size = row.runSize ?? roster.runSize) {
  let caps = row.runCaps;
  if (!caps && row.os === "linux" && machine?.facts?.ramGb && machine.facts.cores && machine.capabilities.slots > 0)
    caps = size ? burstCaps(size, machine) : runCaps(undefined, machine);
  return { runSize: row.runSize ?? roster.runSize ?? defaultSize(row.runCaps), runCaps: caps };
}

/** Even a fractional quota can run one worker. */
export function checkCapacity(caps: RunCaps) {
  const { cores, ramGb } = packageSize(caps);
  return Math.max(1, Math.floor(Math.min(cores, ramGb * RUN_SIZE.cores / RUN_SIZE.ramGb)));
}

/** Vitest starts a worker for each core it sees, which counts the cores a run may only borrow. Every worker keeps its own memory, so a builder gets the limit its checks run under. */
export function testWorkerEnv(caps: RunCaps): Record<string, string> {
  const most = String(checkCapacity(caps));
  return { VITEST_MAX_WORKERS: most, VITEST_MAX_THREADS: most, VITEST_MAX_FORKS: most, VITEST_MIN_THREADS: "1", VITEST_MIN_FORKS: "1" };
}

export const usableRamGb = (ramGb: number) => ramGb * 0.9;

export function runCaps(override: RunCaps | undefined, machine: MachineState, exclusive = false): RunCaps {
  const caps = override === undefined ? undefined : checkedCaps(override);
  if (caps && !exclusive) return caps;
  const { cores, ramGb } = machine.facts ?? {};
  const { slots } = machine.capabilities;
  if (!ramGb) throw new Error("Linux run needs Fleet RAM facts for its memory limit");
  let cpuQuota = caps?.cpuQuota;
  if (!cpuQuota) {
    if (!cores || !Number.isSafeInteger(slots) || slots < 1) throw new Error("Linux run needs Fleet core and slot facts for its CPU quota");
    cpuQuota = `${Number((cores * 100 / slots).toFixed(2))}%`;
  }
  return checkedCaps({
    memoryMax: String(Math.floor(usableRamGb(ramGb) * 1024 ** 3 / (exclusive ? 1 : slots))),
    cpuQuota,
  });
}

// This module also travels to the box. Read the process's own unified hierarchy, never the login shell's.
export function verifyCaps(request: RunCaps, membership: string, root: string, pageBytes: number) {
  const { memoryMax, cpuQuota } = checkedCaps(request);
  const group = /^0::(\/.*)$/m.exec(membership)?.[1];
  if (!group || group.split("/").includes("..")) throw new Error("cannot locate this unit's cgroup v2");
  const read = (name: string) => {
    try { return readFileSync(join(root, group, name), "utf8").trim(); }
    catch { throw new Error(`cannot read ${name} in ${group} (controller not delegated?)`); }
  };
  // Linux stores memory.max in whole pages. CPUQuota is a ratio, independent of the chosen period.
  const bytes = memoryBytes(memoryMax);
  if (!Number.isSafeInteger(pageBytes) || pageBytes < 1) throw new Error("cannot determine memory.max page size");
  const page = BigInt(pageBytes), memory = read("memory.max");
  if (!/^\d+$/.test(memory) || BigInt(memory) !== bytes / page * page || BigInt(memory) === 0n)
    throw new Error(`memory.max=${memory}, requested ${memoryMax} (controller not delegated?)`);
  const cpu = read("cpu.max");
  const [quota, period] = cpu.split(/\s+/);
  const percent = BigInt(Math.round(Number(cpuQuota.slice(0, -1)) * 100));
  if (!/^\d+\s+\d+$/.test(cpu) || BigInt(period!) === 0n || BigInt(quota!) * 10000n !== percent * BigInt(period!))
    throw new Error(`cpu.max=${cpu}, requested ${cpuQuota} (controller not delegated?)`);
}

if (import.meta.main) {
  try {
    const pages = Bun.spawnSync(["getconf", "PAGESIZE"]);
    if (pages.exitCode !== 0) throw new Error("cannot determine memory.max page size");
    const spec = JSON.parse(readFileSync("spec.json", "utf8"));
    verifyCaps(spec.caps, readFileSync("/proc/self/cgroup", "utf8"), "/sys/fs/cgroup", Number(pages.stdout.toString()));
  } catch (error) {
    console.error(`Fleet refused to start worker: ${String(error)}`);
    process.exit(1);
  }
}
