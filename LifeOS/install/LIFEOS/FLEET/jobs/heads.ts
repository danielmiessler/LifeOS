/**
 * The job loop's view of the fleet (Fleet ISA ISC-12, ISC-16). Heads are the enrolled machines whose last check says
 * they serve jobs; a head's status comes from that same check, so there is one probe and one owner (ISC-5).
 */
import { serving, STATE_STALE_S } from "../lib/check";
import { AWAY_S } from "../lib/probe";
import type { FleetState, HeadsConfig, HeadStatus, Machine, MachineState, Roster } from "../lib/types";

/** Every jobs-capable machine as a head, with the slot count its hardware earned. */
export function jobHeads(roster: Roster, state: FleetState | null, nowMs = Date.now()): { cfg: HeadsConfig; statuses: HeadStatus[] } {
  const up = new Map(serving(state, "jobs", nowMs).map((m) => [m.name, m]));
  // The self machine is the coordinator: it plays through the run's local slots, never as an SSH head (ISC-54).
  // A manual-only machine is used only when named (ISC-263), and a job run names no head, so it takes no units.
  const heads = roster.machines.filter((m) => !m.self && m.prefer !== "manual" && up.has(m.name)).map((m) => ({ name: m.name, ssh: m.ssh, os: m.os, owned: true as const, slots: up.get(m.name)!.capabilities.slots }));
  const statuses = heads.map((h): HeadStatus => {
    const f = up.get(h.name)!.facts!;
    return { name: h.name, reachable: true, osVersion: f.osVersion, tools: { bun: f.tools.bun, claude: f.tools.claude, codex: f.tools.codex, rg: f.tools.rg }, logins: f.logins, sandbox: f.sandbox.confines, leftoverBytes: f.leftoverBytes };
  });
  return { cfg: { heads }, statuses };
}

/**
 * The batch run's mid-run trouble read (ISC-249): which heads are in trouble now, from the state the five-minute check
 * keeps, re-read at most every `everyMs`. A stale state says nothing about now, so it stops no head.
 */
export function troubleReader(read: () => FleetState | null, now: () => number = Date.now, everyMs = 30_000): (head: string) => string | null {
  let readAt = -Infinity, troubles = new Map<string, string>();
  return (head) => {
    if (now() - readAt > everyMs) {
      readAt = now();
      const st = read();
      const fresh = !!st && now() / 1000 - Date.parse(st.at) / 1000 <= STATE_STALE_S;
      troubles = new Map(fresh ? st!.machines.flatMap((m) => (m.trouble ? [[m.name, m.trouble.detail] as const] : [])) : []);
    }
    return troubles.get(head) ?? null;
  };
}

/** Why `status` cannot play a unit that needs `needs`, or null: a missing CLI or a login that does not work. */
export function cannotPlay(status: HeadStatus, needs: string[]): string | null {
  if (!status.reachable) return "unreachable";
  if (!status.tools.bun) return "no bun";
  for (const n of needs) {
    if (n === "claude" && !(status.tools.claude && status.logins.claude)) return "claude not logged in";
    if (n === "codex" && !(status.tools.codex && status.logins.codex)) return "codex not logged in";
    if (n === "rg" && !status.tools.rg) return "no ripgrep";
    if (n === "sandbox" && status.sandbox !== true) return "no job sandbox";
    if (!["claude", "codex", "rg", "sandbox"].includes(n)) return `needs ${n}, which Fleet cannot check on a machine`;
  }
  return null;
}

/**
 * How many units the coordinator plays itself, and whether each must wait for the principal to be away (ISC-54, ISC-58).
 * An explicit `--local N` is his word: N, no wait. With no self machine enrolled the old default of 2 holds. With one,
 * the count is its earned slots when it serves jobs and 0 when it does not, and every local unit first reads the idle
 * time live: under 15 minutes, or unreadable, it waits.
 */
export function localPlan(o: { given: number | null; self?: Machine; selfState?: MachineState; idle: () => number | null }): { local: number; localGate?: () => boolean } {
  if (o.given !== null) return { local: o.given };
  if (!o.self) return { local: 2 };
  const st = o.selfState;
  return { local: st?.reachable && st.capabilities.jobs && !st.trouble ? st.capabilities.slots : 0, localGate: () => (o.idle() ?? -1) >= AWAY_S };
}
