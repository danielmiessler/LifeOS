import { STATE_STALE_S } from "./check";
import { OVERLOAD_PER_CORE, probeLoad } from "./probe";
import { assertFits, defaultSize, machineSizing, usableRamGb, packageSize, RUN_SIZE, type RunCaps, type RunSize } from "./run-caps";
import { dataLacking, everyBox, recordGap, type Gap } from "./prerequisites";
import { checkedLimits, loadRoster, loadState } from "./roster";
import type { AdmissionLimits, FleetState, Machine, MachineState, Roster, Transport } from "./types";

export { RUN_SIZE };

const configuredSize = (roster: Roster, row: Machine | undefined, request: Pick<PlacementOptions, "size">) => request.size ?? row?.runSize ?? roster.runSize;

export function reservationFor(roster: Roster, row: Machine | undefined, request: Pick<PlacementOptions, "size" | "packageCaps">) {
  const configured = configuredSize(roster, row, request);
  // Before explicit sizing, a package held its entire burst cap and each start charged one load unit.
  const size = configured ?? (request.packageCaps ? packageSize(request.packageCaps) : defaultSize(row?.runCaps));
  return { size, loadUnits: configured?.cores };
}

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
  size?: RunSize;
  packageCaps?: RunCaps;
  roster?: Machine[] | Roster;
  exclude?: string[];
  skipped?: ReadonlyMap<string, string>;
  state?: FleetState | null;
  nowMs?: number;
  transport?: Transport;
}

/** Read candidate loads before locking. The picker rechecks freshness with the leases under lock. */
export function workerSnapshot(want: string, o: PlacementOptions, previous?: ReadonlyMap<string, MachineState>) {
  const config: Roster = Array.isArray(o.roster) ? { machines: o.roster, exclude: o.exclude } : o.roster ?? loadRoster();
  const state = o.state === undefined ? loadState() : o.state;
  const byName = new Map((state?.machines ?? []).map(m => [m.name, m]));
  for (const row of config.machines) {
    if (row.self || o.skipped?.has(row.name) || config.exclude?.includes(row.name) || (want === "auto" ? row.prefer === "manual" : row.name !== want)) continue;
    const m = byName.get(row.name);
    if (!m?.capabilities.jobs) continue;
    // Light probes are local to this decision. Keep a newer sample when reranking after another box's install.
    const prior = previous?.get(row.name);
    const candidate = prior?.facts?.load?.at && m.facts && prior.at === m.at && readingTime(prior) > readingTime(m)
      ? { ...m, facts: { ...m.facts, load: prior.facts.load } } : m;
    byName.set(row.name, refreshLoad(candidate, row, limitsFor(config, row.name), o.nowMs ?? Date.now(), o.transport));
  }
  return { config, stateAt: state?.at, byName };
}

export function hostReading(host: string, o: Pick<PlacementOptions, "state" | "nowMs" | "transport"> = {}) {
  const roster = loadRoster();
  const limits = limitsFor(roster, host);
  if (roster.exclude?.includes(host)) return { roster, limits, refusal: "is excluded by fleet.json" };
  const cached = (o.state === undefined ? loadState() : o.state)?.machines.find(m => m.name === host);
  const machine = cached && refreshLoad(cached, roster.machines.find(m => m.name === host), limits, o.nowMs ?? Date.now(), o.transport);
  return { roster, limits, machine, refusal: machine?.trouble?.detail };
}

/** Staging rechecks the measured load after reserveHost has already charged this run. */
export function assertPlacementAllowed(host: string, transport?: Transport) {
  const reading = hostReading(host, { transport });
  const refusal = reading.refusal ?? loadRefusal(reading.machine, [], reading.limits);
  if (refusal) throw new Error(host + " " + refusal);
  return reading;
}

// A five-minute average lags a burst. Keep both load and RAM reserved until the sample
// itself is at least five minutes past the start, even when the decision happens later.
export function pendingReservations<T extends { at: string }>(machine: MachineState, placed: T[]): T[] {
  const reading = readingTime(machine);
  return placed.filter(run => !(reading - Date.parse(run.at) >= 300_000));
}

export function loadRefusal(machine?: MachineState, placed: { at: string; ramGb: number; loadUnits?: number }[] = [], limits: AdmissionLimits = {}, nowMs = Date.now(), candidate?: { ramGb: number; loadUnits?: number }): string | null {
  const facts = machine?.facts;
  if (!machine || !facts?.load) return "has no load reading, so its load is unknown";
  const issue = readingIssue(machine, limits, nowMs);
  if (issue) return issue;
  const { cores, ramGb, load: { load5, memPct } } = facts;
  if (!cores || !Number.isFinite(cores) || cores < 0) return "has no core count for load admission";
  const maxLoad = Math.min(limits.maxLoad ?? cores - 2, cores * OVERLOAD_PER_CORE);
  const maxMemoryPct = limits.maxMemoryPct ?? 75;
  const pending = pendingReservations(machine, placed);
  let units = pending.reduce((sum, run) => sum + (run.loadUnits ?? 1), 0);
  if (candidate && load5 + units <= maxLoad) units += candidate.loadUnits ?? 1;
  const load = load5 + units;
  if (load > maxLoad) {
    const source = limits.maxLoad === undefined ? ` (${cores} cores − 2)` : "";
    const detail = units ? ` (${load5} measured + ${units} reserved)` : "";
    return `has no room under the load ceiling — load ${load} over ${maxLoad}${source}${detail}`;
  }
  let reserved = pending.reduce((sum, run) => sum + run.ramGb, 0);
  if (candidate && memPct <= maxMemoryPct) reserved += candidate.ramGb;
  if (reserved && (!ramGb || !Number.isFinite(ramGb) || ramGb < 0)) return "has no RAM size for load admission";
  const memory = memPct + (ramGb ? reserved * 100 / ramGb : 0);
  if (memory > maxMemoryPct) {
    const detail = reserved ? ` (${memPct}% measured + ${reserved} GiB reserved)` : "";
    const rounded = Number(memory.toFixed(2));
    return `has no room under the load ceiling — memory ${rounded > maxMemoryPct ? rounded : memory}% over ${maxMemoryPct}%${detail}`;
  }
  return null;
}

export type WorkerHost = { name: string; ssh: string; linux?: { machine: MachineState; caps?: Machine["runCaps"] } };
/** Which harness a worker run is: codex (F11), Claude Code (F16, inside the OS sandbox claude-play.ts sets up), or a heavy
 *  shell command a busy coordinator sends out (F30, lib/command.ts, inside the same sandbox). */
export type WorkerRunner = "codex" | "claude" | "command";
export type HostPick = { ok: true; host: WorkerHost; why: string } | { ok: false; reason: string };
/** A run this coordinator already placed on a machine (lib/leases.ts): the machine and what the run is counted as taking. */
export type PlacedRun = { loadUnits?: number; exclusive?: true; host: string; cores: number; ramGb: number; at: string };

export function freeRamGb(m: MachineState, pending: PlacedRun[]) {
  const facts = m.facts;
  if (!facts?.ramGb || !facts.load) return Infinity;
  return facts.ramGb - facts.load.memUsedGb - pending.reduce((sum, p) => sum + p.ramGb, 0);
}

/** Estimate physical room for ranking and explicit package sizes. Admission uses loadRefusal. */
export function roomFor(m: MachineState | undefined, placed: PlacedRun[], size: RunSize = RUN_SIZE): number {
  if (!m?.facts?.load || !m.facts.cores) return -1;
  const pending = pendingReservations(m, placed);
  const freeCores = m.facts.cores - m.facts.load.load5 - pending.reduce((sum, p) => sum + p.cores, 0);
  return Math.min(freeCores / size.cores, freeRamGb(m, pending) / size.ramGb);
}

/** Why a machine that is up and takes jobs cannot take a heavy command (ISC-1500): it needs bun and the OS sandbox claude-play.ts uses. Pure. */
function commandRefusal(m: MachineState): string | null {
  const f = m.facts;
  if (!f?.tools.bun) return "has no bun installed";
  if (f.os === "macos" && !f.tools.sandboxExec) return "cannot sandbox a command (no sandbox-exec)";
  if (f.os === "linux" && !f.bwrapOk) return "cannot sandbox a command (" + (f.tools.bwrap ? "bubblewrap is refused" : "no bubblewrap") + ")";
  return null;
}

/** Why a machine that is up and takes jobs cannot take a Claude Code run (ISC-127), or null. Pure. */
function claudeRefusal(m: MachineState): string | null {
  const f = m.facts;
  if (!f?.tools.claude) return "has no Claude Code installed";
  if (!f.logins.claude && !f.macHeld?.claude) return "has Claude Code signed out and the Mac holds no Claude account (fleet account add claude <slug>)";
  if (f.os === "macos" && !f.tools.sandboxExec) return "cannot sandbox a Claude run (no sandbox-exec)";
  if (f.os === "linux" && !f.bwrapOk) return "cannot sandbox a Claude run (" + (f.tools.bwrap ? "bubblewrap is refused" : "no bubblewrap") + ")";
  return null;
}

export interface WorkerOptions extends PlacementOptions {
  repoKey?: string;
  runner?: WorkerRunner | "prime";
  os?: "macos" | "linux";
  linuxOnly?: boolean;
  worktree?: boolean;
  exclusive?: boolean;
  /** The run's model is reached with a Coordinator-held API key, so the box needs no Codex login. */
  keyed?: boolean;
}

/** A Linux box that could take the run once it has room. Load and the age of a reading are left out: both pass. */
function couldRun(m: MachineState | undefined, o: WorkerOptions) {
  if (!m?.reachable || !m.capabilities.jobs || m.facts?.os !== "linux") return false;
  if (o.runner === "claude") return claudeRefusal(m) === null;
  return !!m.facts.tools.codex && (!!o.keyed || !!m.facts.logins.codex || !!m.facts.macHeld?.codex);
}

/** Which boxes are known to lack the repo's test data, and whether another that could take the run is not. */
function testDataBoxes(repo: string, o: WorkerOptions, config: Roster, byName: ReadonlyMap<string, MachineState>) {
  const lacking = dataLacking(repo, [...byName.values()]);
  const held = config.machines.some(r => !r.self && r.prefer !== "manual" && !lacking.has(r.name) && !config.exclude?.includes(r.name)
    && !o.skipped?.has(r.name) && couldRun(byName.get(r.name), o));
  return { lacking, held };
}

/** Records that a box lacks a repo's test data. The gap is every box's once no other box may hold it, which only a
 *  person can change. Placement reads the same rule, so a box's gap means the next run really goes elsewhere. */
export function reportDataGap(gap: Gap, repo: string, o: WorkerOptions): Gap {
  recordGap(repo, gap);
  const byName = new Map((loadState()?.machines ?? []).map(m => [m.name, m]));
  return testDataBoxes(repo, o, loadRoster(), byName).held ? gap : everyBox(gap);
}

/** Automatic placement ranks eligible machines by requested clone freshness, preference, spread and room. */
export function pickWorkerHost(want: string, o: WorkerOptions & { placed?: PlacedRun[] } = {}, snapshot = workerSnapshot(want, o)): HostPick {
  const { config, stateAt, byName } = snapshot;
  const { placed = [], nowMs = Date.now() } = o;
  const { machines: roster, exclude } = config;
  const host = (row: Machine): WorkerHost => {
    const machine = byName.get(row.name)!;
    const linux = machine.facts?.os === "linux" || (machine.facts?.os !== "macos" && row.os === "linux");
    return { name: row.name, ssh: row.ssh, ...(linux ? { linux: { machine, caps: machineSizing(config, row, machine, configuredSize(config, row, o)).runCaps } } : {}) };
  };
  const runner = o.runner ?? "codex";
  const linux = (r?: Machine) => (o.linuxOnly && r && byName.get(r.name)?.facts?.os !== "linux" ? "is not Linux (--broker and --worktree require Linux, macOS is unsupported)" : null);
  const on = (r: Machine) => placed.filter((p) => p.host === r.name);
  const room = (r: Machine) => roomFor(byName.get(r.name), on(r), reservationFor(config, r, o).size);
  const full = (r: Machine) => {
    const machine = byName.get(r.name)!;
    const facts = machine.facts;
    const { size, loadUnits } = reservationFor(config, r, o);
    if (loadUnits !== undefined || o.packageCaps) {
      if (!facts?.ramGb || !facts.cores) return "needs RAM and core facts to place a run";
      const caps = o.packageCaps ?? machineSizing(config, r, machine, configuredSize(config, r, o)).runCaps;
      if (caps) {
        try { assertFits(size, caps, r.name); }
        catch (error) { return String(error); }
      }
      const usable = usableRamGb(facts.ramGb);
      if (size.ramGb > usable) return `cannot fit a ${size.ramGb} GiB reservation in ${usable} GiB of usable RAM`;
      if (!(room(r) >= 1)) return `has no room for a ${o.packageCaps ? "package" : "run"} needing ${size.ramGb} GiB and ${size.cores} cores`;
      return null;
    }
    return freeRamGb(machine, pendingReservations(machine, on(r))) >= size.ramGb ? null : "has no room for another run";
  };
  const refusal = (r?: Machine) => {
    if (r && o.skipped?.has(r.name)) return o.skipped.get(r.name)!;
    if (r && exclude?.includes(r.name)) return "is excluded by fleet.json";
    if (r && on(r).some(p => o.exclusive || p.exclusive)) return "cannot share an exclusive reservation";
    const { size, loadUnits } = reservationFor(config, r, o);
    return workerRefusal(r, r ? byName.get(r.name) : undefined, stateAt, nowMs, runner, r ? on(r) : [], r && limitsFor(config, r.name), o.keyed, { ...size, loadUnits }, o.worktree) ?? linux(r);
  };
  // With no box that may hold the data none is passed over, so the run that needs it can report it is nowhere.
  const data = o.repoKey && runner !== "prime" ? testDataBoxes(o.repoKey, { ...o, runner }, config, byName) : undefined;
  const lacks = (r: Machine) => data?.held && data.lacking.has(r.name) ? `lacks test data ${data.lacking.get(r.name)} for this repo` : null;
  if (want !== "auto") {
    const row = roster.find((r) => r.name === want);
    const why = refusal(row) ?? lacks(row!) ?? full(row!);
    return why ? { ok: false, reason: `${want} ${why}` } : { ok: true, host: host(row!), why: `${want} as named` };
  }
  // A manual-only machine is used only when named (ISC-263).
  // A run that must see the coordinator's own OS (Fleet ISC-1509) skips machines on another one.
  const osWhy = (r: Machine) => (o.os && byName.get(r.name)?.facts?.os !== o.os ? `is not ${o.os}` : null);
  const why = (r: Machine) => refusal(r) ?? osWhy(r) ?? (r.prefer === "manual" ? "is manual-only; name it to use it" : null) ?? lacks(r) ?? full(r);
  // Equal or unknown clone times keep the normal spread and preference rules.
  const less = (r: Machine) => (r.prefer === "less" ? 1 : 0);
  const pref = (r: Machine) => (r.prefer === "prefer" ? 0 : 1);
  const synced = (r: Machine) => o.repoKey ? byName.get(r.name)?.facts?.cloneSync?.[o.repoKey] ?? 0 : 0;
  const eligible = roster.filter((r) => !r.self && why(r) === null)
    .sort((a, b) => synced(b) - synced(a) || less(a) - less(b) || on(a).length - on(b).length || pref(a) - pref(b) || room(b) - room(a) || a.name.localeCompare(b.name));
  if (!eligible.length) {
    const reasons = roster.filter((r) => !r.self).map((r) => `${r.name} ${why(r)}`);
    return { ok: false, reason: `no fleet machine can take a ${runner === "claude" ? "Claude Code" : runner === "command" ? "heavy command" : runner} run: ${reasons.join("; ") || "none enrolled"}` };
  }
  const best = eligible[0]!;
  const n = on(best).length;
  return { ok: true, host: host(best), why: `${best.name}: ${n === 0 ? "no run" : n === 1 ? "1 run" : `${n} runs`} placed there, best of ${eligible.length} that qualify` };
}

/** Why a machine cannot take a codex worker run right now, or null when it can. Pure. */
export function workerRefusal(row: Machine | undefined, m: MachineState | undefined, stateAt: string | undefined, nowMs = Date.now(), runner: WorkerRunner | "prime" = "codex", placed: PlacedRun[] = [], limits: AdmissionLimits = row ?? {}, keyed = false, candidate?: { ramGb: number; loadUnits?: number }, worktree = false): string | null {
  if (!row) return "is not enrolled in Fleet";
  if (row.self) return "is this machine; run without --host";
  if (!m || !stateAt) return "has no Fleet check yet; run fleet check";
  // Use the machine's row timestamp because a check of any peer can refresh the state file timestamp.
  const age = (t: string | undefined) => { const ms = t ? Date.parse(t) : NaN; return Number.isNaN(ms) ? Infinity : nowMs / 1000 - ms / 1000; };
  if (age(m.at) > STATE_STALE_S || age(stateAt) > STATE_STALE_S) return "has a stale Fleet check; run fleet check"; // a missing or unreadable time is stale
  if (!m.reachable) return `is unreachable (${m.error ?? "no answer"})`;
  if (m.trouble) return `is in trouble (${m.trouble.detail}); new runs wait until a check reads it clear`;
  if (!m.capabilities.jobs) return `takes no jobs (${m.capabilities.why.jobs ?? "unknown"})`;
  const busy = loadRefusal(m, placed, limits, nowMs, candidate);
  if (busy) return busy;
  if (runner === "prime") return m.facts?.bwrapOk ? null : "cannot sandbox checks with bubblewrap";
  if (runner === "claude") return claudeRefusal(m);
  if (runner === "command") return commandRefusal(m);
  if (!m.facts?.tools.codex) return "has no codex installed";
  if (!keyed && !m.facts.logins.codex && !m.facts.macHeld?.codex) return "has codex signed out and the Mac holds no Codex account (fleet account add codex <slug>)";
  if (!m.facts.codexSandbox?.confines) return `cannot sandbox a codex run (${m.facts.codexSandbox?.reason ?? "not probed yet; run fleet check"})`;
  if (worktree && m.facts.os === "linux" && !m.facts.bwrapOk)
    return "cannot sandbox a Codex worktree build (" + (m.facts.tools.bwrap ? "bubblewrap is refused" : "no bubblewrap") + ")";
  return null;
}
