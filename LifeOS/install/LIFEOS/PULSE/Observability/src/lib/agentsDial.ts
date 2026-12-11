/**
 * The Agents dial (Pulse ISA ISC-934): the pure parts of the header's big radial mark. The dial reads four things in
 * rings from the centre out: live sessions, the agents under each, when each last acted in the last hour, and the Fleet
 * machines with the skiffs each has out. Geometry is in degrees clockwise from twelve, where the lime hand marks now.
 */
import type { Planet } from "./agentsCrown";

/** The slice of /api/fleet the dial reads. */
export interface FleetLite {
  machines?: { name: string; self?: boolean; reachable?: boolean }[];
  work?: Record<string, { mode?: string; procs?: { label: string; work?: boolean }[] } | undefined>;
  active?: { machine: string; skiff?: string; label?: string | null }[];
}

/** One Fleet machine on the outer ring. */
export interface Box { name: string; up: boolean; busy: boolean; skiffs: number; why: string; self: boolean }

export const MAX_BARS = 5;      // agent bars drawn on one session's segment
export const MAX_DIAMONDS = 4;  // skiff marks drawn outside one machine
export const MAX_ROWS = 5;      // named waiting sessions beside the dial

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/**
 * Every Fleet machine with whether it is in use. A machine is busy when Fleet reads work on it, when it has a skiff out,
 * or when it is the machine Pulse runs on and sessions are live, because those sessions run there. A machine that cannot be reached is down, never busy. `why` says it in words, naming the jobs
 * Fleet sees, for the hover card.
 */
export function boxes(fleet: FleetLite | undefined, liveSessions: number): Box[] {
  const out = new Map<string, number>();
  for (const k of fleet?.active ?? []) out.set(k.machine, (out.get(k.machine) ?? 0) + 1);
  return (fleet?.machines ?? []).map((m) => {
    const up = m.reachable !== false, skiffs = out.get(m.name) ?? 0;
    const mode = fleet?.work?.[m.name]?.mode ?? "idle";
    const sessions = m.self ? liveSessions : 0;
    const jobs = (fleet?.work?.[m.name]?.procs ?? []).filter((p) => p.work).map((p) => p.label);
    const reasons = [
      ...(sessions ? [plural(sessions, "session")] : []),
      ...(mode !== "idle" ? (jobs.length ? jobs : ["work running"]) : []),
      ...(skiffs ? [plural(skiffs, "skiff") + " out"] : []),
    ];
    const busy = up && reasons.length > 0;
    return { name: m.name, up, busy, skiffs, why: !up ? "down" : busy ? reasons.join(", ") : "idle", self: !!m.self };
  });
}

/** Sessions in ring order: working ones first, then the waiting ones with the longest wait last. */
export function dialOrder(all: Planet[]): Planet[] {
  return [...all.filter((p) => p.active), ...all.filter((p) => !p.active).sort((a, b) => a.quietMs - b.quietMs)];
}

/** The waiting sessions as the list beside the dial: longest wait first. */
export function waitingList(all: Planet[]): Planet[] {
  return all.filter((p) => !p.active).sort((a, b) => b.quietMs - a.quietMs);
}

/** Where a session's notch sits on the hour scale: six degrees a minute since it last acted, kept clear of the hand. */
export function notchDeg(quietMs: number): number {
  const min = Number.isFinite(quietMs) ? quietMs / 60_000 : 60;
  return Math.min(357, Math.max(1.5, min * 6));
}

/** "13m", "2h", "4d": a wait in one unit, three characters at most, so the list lines up. */
export function shortQuiet(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${Math.max(1, m)}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  return `${Math.min(99, Math.floor(m / 1440))}d`;
}

/** A point at radius r and angle deg, clockwise from twelve, about the origin. */
export function polar(r: number, deg: number): [number, number] {
  const t = (deg * Math.PI) / 180;
  return [r * Math.sin(t), -r * Math.cos(t)];
}

const f = (n: number) => (Math.abs(n) < 0.005 ? 0 : n).toFixed(2);

/** An arc of radius r from a0 to a1 degrees, clockwise from twelve, about the origin. */
export function arcPath(r: number, a0: number, a1: number): string {
  const end = Math.min(a1, a0 + 359.99);
  const [x0, y0] = polar(r, a0), [x1, y1] = polar(r, end);
  return `M ${f(x0)} ${f(y0)} A ${r} ${r} 0 ${end - a0 > 180 ? 1 : 0} 1 ${f(x1)} ${f(y1)}`;
}

/** A session name cut to fit its row. */
export function fit(name: string, max: number): string {
  return name.length > max ? name.slice(0, max - 1).trimEnd() + "…" : name;
}
