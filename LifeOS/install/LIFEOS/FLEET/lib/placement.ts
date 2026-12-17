import { OVERLOAD_PER_CORE, probeLoad } from "./probe";
import { checkedLimits, loadRoster, loadState } from "./roster";
import type { AdmissionLimits, FleetState, Machine, MachineState, Roster, Transport } from "./types";

export { RUN_SIZE } from "./run-caps";

export function limitsFor(roster: Roster, host: string): AdmissionLimits {
  const row = roster.machines.find(m => m.name === host);
  return checkedLimits({ maxLoad: row?.maxLoad ?? roster.maxLoad, maxMemoryPct: row?.maxMemoryPct ?? roster.maxMemoryPct,
    maxLoadAgeSec: row?.maxLoadAgeSec ?? roster.maxLoadAgeSec });
}

const readingTime = (m: MachineState) => Date.parse(m.facts?.load?.at ?? m.at);

function readingIssue(m: MachineState, limits: AdmissionLimits, nowMs: number): string | null {
  const load = m.facts?.load;
  if (!load || ![load.load5, load.memPct].every(n => Number.isFinite(n) && n >= 0)) {
    return "has no load reading, so its load is unknown";
  }
  const age = nowMs - readingTime(m);
  const bound = limits.maxLoadAgeSec ?? 180;
  if (!(age >= 0 && age <= bound * 1000)) return `has a stale or invalid load reading (maximum age ${bound}s)`;
  return null;
}

/** Refresh only the load for this decision. A light probe cannot renew capabilities or clear trouble. */
export function refreshLoad(m: MachineState, row: Machine | undefined, limits: AdmissionLimits, nowMs: number, transport?: Transport): MachineState {
  if (!row || !m.reachable || m.trouble || !m.facts || !readingIssue(m, limits, nowMs)) return m;
  const load = probeLoad(row, transport);
  if (!load) return m;
  return { ...m, facts: { ...m.facts, load: { ...load, at: new Date(nowMs).toISOString() } } };
}

export interface PlacementOptions {
  roster?: Machine[] | Roster;
  exclude?: string[];
  state?: FleetState | null;
  nowMs?: number;
  transport?: Transport;
}

/** Read candidate loads before locking. The picker rechecks freshness with the leases under lock. */
export function workerSnapshot(want: string, o: PlacementOptions) {
  const config = Array.isArray(o.roster) ? { machines: o.roster, exclude: o.exclude } : o.roster ?? loadRoster();
  const state = o.state === undefined ? loadState() : o.state;
  const byName = new Map((state?.machines ?? []).map(m => [m.name, m]));
  for (const row of config.machines) {
    if (row.self || config.exclude?.includes(row.name) || (want === "auto" ? row.prefer === "manual" : row.name !== want)) continue;
    const m = byName.get(row.name);
    if (m?.capabilities.jobs) byName.set(row.name, refreshLoad(m, row, limitsFor(config, row.name), o.nowMs ?? Date.now(), o.transport));
  }
  return { config, stateAt: state?.at, byName };
}

export function hostReading(host: string, o: Pick<PlacementOptions, "state" | "nowMs" | "transport"> = {}) {
  const roster = loadRoster();
  const limits = limitsFor(roster, host);
  if (roster.exclude?.includes(host)) return { limits, refusal: "is excluded by fleet.json" };
  const cached = (o.state === undefined ? loadState() : o.state)?.machines.find(m => m.name === host);
  const machine = cached && refreshLoad(cached, roster.machines.find(m => m.name === host), limits, o.nowMs ?? Date.now(), o.transport);
  return { limits, machine, refusal: machine?.trouble?.detail };
}

/** Staging rechecks the measured load after reserveHost has already charged this run. */
export function assertPlacementAllowed(host: string) {
  const reading = hostReading(host);
  const refusal = reading.refusal ?? loadRefusal(reading.machine, [], reading.limits);
  if (refusal) throw new Error(host + " " + refusal);
}

// A five-minute average lags a burst. Keep both load and RAM reserved until the sample
// itself is at least five minutes past the start, even when the decision happens later.
export function pendingReservations<T extends { at: string }>(machine: MachineState, placed: T[]): T[] {
  const reading = readingTime(machine);
  return placed.filter(run => !(reading - Date.parse(run.at) >= 300_000));
}

/** Each unmeasured start contributes one load unit regardless of its CPU quota. */
export function loadRefusal(machine?: MachineState, placed: { at: string; ramGb: number }[] = [], limits: AdmissionLimits = {}, nowMs = Date.now()): string | null {
  const facts = machine?.facts;
  if (!machine || !facts?.load) return "has no load reading, so its load is unknown";
  const issue = readingIssue(machine, limits, nowMs);
  if (issue) return issue;
  const { cores, ramGb, load: { load5, memPct } } = facts;
  if (!cores || !Number.isFinite(cores) || cores < 0) return "has no core count for load admission";
  const maxLoad = Math.min(limits.maxLoad ?? cores - 2, cores * OVERLOAD_PER_CORE);
  const maxMemoryPct = limits.maxMemoryPct ?? 75;
  const pending = pendingReservations(machine, placed);
  const load = load5 + pending.length;
  if (load > maxLoad) {
    const source = limits.maxLoad === undefined ? ` (${cores} cores − 2)` : "";
    const detail = pending.length ? ` (${load5} measured + ${pending.length} reserved)` : "";
    return `has no room under the load ceiling — load ${load} over ${maxLoad}${source}${detail}`;
  }
  const reserved = pending.reduce((sum, run) => sum + run.ramGb, 0);
  if (reserved && (!ramGb || !Number.isFinite(ramGb) || ramGb < 0)) return "has no RAM size for load admission";
  const memory = memPct + (ramGb ? reserved * 100 / ramGb : 0);
  if (memory > maxMemoryPct) {
    const detail = reserved ? ` (${memPct}% measured + ${reserved} GiB reserved)` : "";
    const rounded = Number(memory.toFixed(2));
    return `has no room under the load ceiling — memory ${rounded > maxMemoryPct ? rounded : memory}% over ${maxMemoryPct}%${detail}`;
  }
  return null;
}
