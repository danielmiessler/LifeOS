import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MachineState } from "./types";

export type RunCaps = { memoryMax: string; cpuQuota: string };
export const RUN_SIZE = { cores: 2, ramGb: 4 } as const;

export function checkedCaps(value: unknown): RunCaps {
  const caps = value as Partial<RunCaps> | null;
  if (typeof caps?.memoryMax !== "string" || !/^[1-9]\d{0,15}[KMGT]?$/.test(caps.memoryMax)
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

/** Use the same RAM per core as placement. Even a fractional quota can run one worker. */
export function checkCapacity(caps: RunCaps) {
  const { cores, ramGb } = packageSize(caps);
  return Math.max(1, Math.floor(Math.min(cores, ramGb * RUN_SIZE.cores / RUN_SIZE.ramGb)));
}

export const usableRamGb = (ramGb: number) => ramGb * 0.9;

export function runCaps(override: RunCaps | undefined, machine: MachineState, exclusive = false): RunCaps {
  if (override !== undefined) return checkedCaps(override);
  const { cores, ramGb } = machine.facts ?? {};
  const { slots } = machine.capabilities;
  if (!cores || !ramGb || !Number.isSafeInteger(slots) || slots < 1) throw new Error("Linux run needs Fleet core, RAM and slot facts or explicit runCaps");
  return checkedCaps({
    memoryMax: String(Math.floor(usableRamGb(ramGb) * 1024 ** 3 / (exclusive ? 1 : slots))),
    cpuQuota: `${Number((cores * 100 / slots).toFixed(2))}%`,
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
