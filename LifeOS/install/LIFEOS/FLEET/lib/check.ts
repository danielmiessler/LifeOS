/**
 * `fleet check` (ISA ISC-5, ISC-7, ISC-25): checks every enrolled machine at once, rewrites the check state, and
 * writes one Replay row per capability that changed. A machine that loses a capability is degraded, never removed;
 * the job loop and the local lane read the state and stop using it at once (ISC-7).
 */
import { macHeldLanes } from "./credentials";
import { checkMachine, deriveCapabilities, LOAD_PROBE, parseLoad, selfLoad } from "./probe";
import { loadRoster, loadState, runOn, saveState, transportFor } from "./roster";
import type { Sink } from "./sink";
import type { FleetState, Load, MachineState, Transport } from "./types";

export const STATE_STALE_S = 1800;

export async function checkAll(o: { deep: boolean; transport?: Transport; sink?: Sink; roster?: string; state?: string; fetcher?: typeof fetch; host?: (a: string) => string | null; only?: string; macHeld?: { claude: boolean; codex: boolean } }): Promise<FleetState> {
  const roster = loadRoster(o.roster);
  const prev = loadState(o.state);
  const prevBy = new Map((prev?.machines ?? []).map((m) => [m.name, m]));
  const targets = roster.machines.filter((m) => !o.only || m.name === o.only);
  // A box with no sign-in of its own is fine for a lane the Mac holds accounts for: the run carries one (credentials.ts).
  const macHeld = o.macHeld ?? macHeldLanes();
  const fresh = await Promise.all(targets.map((m) => checkMachine(m, { transport: o.transport, deep: o.deep, previous: prevBy.get(m.name), fetcher: o.fetcher, host: o.host, macHeld })));
  // Checks overlap (the status line's 5-minute check, the daily deep check, one run by hand), so the state is re-read at
  // save time: a model-server answer newer than the one this check started from is kept, never overwritten (ISC-47).
  const latestBy = new Map((loadState(o.state)?.machines ?? []).map((m) => [m.name, m]));
  // An unreachable machine keeps its last known trouble: no reading cannot clear it, and keeping it means the clear is
  // recorded when the machine answers clear again.
  const keepTrouble = (m: MachineState): MachineState => {
    const t = (latestBy.get(m.name) ?? prevBy.get(m.name))?.trouble;
    return !m.reachable && !m.trouble && t ? { ...m, trouble: t } : m;
  };
  const freshBy = new Map(fresh.map((m) => [m.name, keepTrouble(keepNewerAnswer(m, latestBy.get(m.name)))]));
  // Machines not checked this time keep their last row; machines no longer enrolled drop out.
  const machines: MachineState[] = roster.machines.map((m) => freshBy.get(m.name) ?? latestBy.get(m.name) ?? prevBy.get(m.name)).filter((m): m is MachineState => !!m);
  const state: FleetState = { at: new Date().toISOString(), machines };
  saveState(state, o.state);
  for (const now of machines.filter((m) => freshBy.has(m.name))) {
    const was = prevBy.get(now.name);
    for (const cap of ["inference", "jobs"] as const) {
      const before = was?.capabilities[cap], after = now.capabilities[cap];
      if (before === after) continue;
      const lost = before === true && !after;
      const atDesk = now.self === true && cap === "jobs" && /^in use/.test(now.capabilities.why.jobs ?? "");
      o.sink?.write({
        what: lost ? "capability-lost" : "capability-changed", severity: lost && !atDesk ? "medium" : "info",
        title: `Fleet: ${now.name} ${after ? "gained" : "lost"} ${cap}`,
        summary: after ? `${now.name} now serves ${cap}` : `${now.name} stopped serving ${cap}: ${now.capabilities.why[cap] ?? "unknown"}`,
        dedupKey: `fleet:cap:${now.name}:${cap}:${after}:${now.at.slice(0, 13)}`,
        meta: { machine: now.name, capability: cap, now: after, reason: now.capabilities.why[cap] ?? null },
      });
    }
    // Trouble starting or clearing is recorded, quietly: it flaps with load, so it is info, never a page (ISC-250 draws it).
    // An unreachable machine has no new reading to clear its previous state.
    if (now.reachable && (was?.trouble?.kind ?? null) !== (now.trouble?.kind ?? null)) {
      o.sink?.write({ what: now.trouble ? "machine-trouble" : "machine-clear", severity: "info",
        title: now.trouble ? `Fleet: ${now.name} is in trouble` : `Fleet: ${now.name} is clear`,
        summary: now.trouble ? `${now.name}: ${now.trouble.detail}; it takes no new work until a check reads it clear` : `${now.name} takes work again`,
        dedupKey: `fleet:trouble:${now.name}:${now.trouble?.kind ?? "clear"}:${now.at.slice(0, 13)}`, meta: { machine: now.name, trouble: now.trouble?.kind ?? null } });
    }
    if (was?.reachable && !now.reachable) {
      o.sink?.write({ what: "machine-down", severity: "medium", title: `Fleet: ${now.name} is unreachable`, summary: now.error ?? "unreachable",
        dedupKey: `fleet:down:${now.name}:${now.at.slice(0, 13)}`, meta: { machine: now.name, error: now.error ?? null } });
    }
  }
  return state;
}

/** The machines that serve a capability right now, from a state no older than the stale limit (ISC-7, ISC-8). A machine
 *  in trouble takes no new jobs (ISC-249); inference calls are short and keep going to it. */
export function serving(state: FleetState | null, cap: "inference" | "jobs", nowMs = Date.now()): MachineState[] {
  if (!state || nowMs / 1000 - Date.parse(state.at) / 1000 > STATE_STALE_S) return [];
  return state.machines.filter((m) => m.reachable && m.capabilities[cap] && !(cap === "jobs" && m.trouble));
}

/** `now` with the newer of its own and `stored`'s model-server answer, capabilities re-derived when it changed (ISC-47). */
function keepNewerAnswer(now: MachineState, stored: MachineState | undefined): MachineState {
  const a = now.facts?.modelServer, b = stored?.facts?.modelServer;
  if (!now.facts || !a || !b?.answeredAt || (a.answeredAt && a.answeredAt >= b.answeredAt)) return now;
  const facts = { ...now.facts, modelServer: { ...a, answers: b.answers, answeredAt: b.answeredAt, ...(b.error ? { error: b.error } : {}) } };
  // Answer freshness changes capabilities, but none of the install readings.
  return { ...now, facts, capabilities: deriveCapabilities(facts, { self: now.self }) };
}

/**
 * The light load read (ISC-50): one short command per enrolled machine, at once, no logins and no model server, so the
 * status line can show load about a minute old. A machine that does not answer in 10 seconds is left out.
 */
export async function readLoads(o: { transport?: Transport; roster?: string } = {}): Promise<Record<string, Load>> {
  const got = await Promise.all(loadRoster(o.roster).machines.map(async (m) => {
    const r = await runOn(o.transport ?? transportFor(m), m, LOAD_PROBE, 10_000).catch(() => ({ code: 255, out: "", err: "" }));
    // The desk machine's CPU figure is the shared machine reading's (ISC-1133).
    const load = r.code === 0 ? (m.self ? selfLoad(parseLoad(r.out)) : parseLoad(r.out)) : undefined;
    return load ? ([m.name, load] as const) : null;
  }));
  return Object.fromEntries(got.filter((x): x is readonly [string, Load] => x !== null));
}
