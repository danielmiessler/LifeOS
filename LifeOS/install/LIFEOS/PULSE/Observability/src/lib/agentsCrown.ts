/**
 * The Agents crown in the header (Pulse ISA ISC-916): a live orrery of who is working. Pure functions here, so the
 * mapping from the API to the picture is tested (agentsCrown.test.ts) apart from the drawing in AgentsCrown.tsx.
 *
 * Inner ring: one dot per live Claude session, filled when it acted in the last two minutes, hollow when it is quiet
 * (most often waiting on the principal). Outer ring: one dot per working subagent and per working team member, in the
 * member's own colour. Each ring turns faster the more is working on it, on a log scale, so the picture stays calm.
 */

export interface DevRun { live: boolean; lastActive?: string | null; agents?: number | null; members?: { role?: string; state?: string; color?: string }[] }
export interface TeamRun { live: boolean; members?: { role?: string; state?: string; color?: string }[] }

/** A session that acted this recently counts as working; a live one quieter than this is waiting. */
export const ACTIVE_MS = 120_000;
/** The most dots each ring draws; the rest show as a count in the label and a brighter core. */
export const MAX_SESSIONS = 10;
export const MAX_AGENTS = 16;

export interface CrownSummary {
  sessions: { active: boolean }[];
  agents: { color: string }[];
  active: number;
  waiting: number;
  working: number;
  overflow: number;
  label: string;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export function summarize(dev: DevRun[] | undefined, teams: TeamRun[] | undefined, now: number): CrownSummary {
  const live = (dev ?? []).filter((r) => r.live);
  const isActive = (r: DevRun) => !!r.lastActive && now - Date.parse(r.lastActive) <= ACTIVE_MS;
  // Working sessions first, so the filled dots sit together and the hollow ones trail them round the ring.
  const sessions = live.map((r) => ({ active: isActive(r) })).sort((a, b) => Number(b.active) - Number(a.active));
  const agents: { color: string }[] = [];
  for (const r of live) {
    if (!isActive(r)) continue;
    const subs = (r.members ?? []).filter((m) => m.role !== "lead" && m.state === "working").length;
    for (let i = 0; i < Math.max(subs, r.agents ?? 0); i++) agents.push({ color: "var(--hand)" });
  }
  for (const t of (teams ?? []).filter((t) => t.live))
    for (const m of t.members ?? []) if (m.state === "working") agents.push({ color: m.color || "var(--series-2)" });
  const active = sessions.filter((s) => s.active).length, waiting = sessions.length - active, working = agents.length;
  const overflow = Math.max(0, working - MAX_AGENTS) + Math.max(0, sessions.length - MAX_SESSIONS);
  const parts = live.length === 0 ? ["nothing running"]
    : [`${plural(active, "session")} working`, ...(waiting ? [`${waiting} waiting for you`] : []), ...(working ? [`${plural(working, "agent")} under them`] : [])];
  return { sessions: sessions.slice(0, MAX_SESSIONS), agents: agents.slice(0, MAX_AGENTS), active, waiting, working, overflow, label: `Agents: ${parts.join(", ")}` };
}

/** Seconds per turn for a ring with `n` things working on it: none stands still, one turns once a minute, twenty
 *  about every fifteen seconds, and it never goes faster than that. */
export function periodFor(n: number): number {
  if (n <= 0) return Infinity;
  return Math.max(15, 60 / (1 + 0.694 * Math.log2(n)));
}

export interface DevRunFull extends DevRun { title?: string; criteria?: { ticked: number; total: number } | null }
export interface TeamRunFull extends TeamRun { title?: string; criteria?: { ticked: number; total: number } | null }

/** One live session or team run, as the header dial reads it (first drawn as a planet in the orrery, ISC-933). */
export interface Planet { key: string; name: string; long: string; full: string; active: boolean; quietMs: number; moons: string[]; progress: number | null }

/** Session titles carry a long tail after a dash ("Pulse — the LifeOS local runtime …"); the planet shows the head. */
export function shortName(title: string | undefined, max = 10): string {
  const head = (title ?? "session").split(/\s[—–-]\s/)[0]!.trim() || "session";
  return head.length > max ? head.slice(0, max - 1).trimEnd() + "…" : head;
}

/** Eight planets fit the 440 px orrery with every name clear of its neighbours; the rest show as +N. */
export const MAX_PLANETS = 8;
export const MAX_MOONS = 8;

/** Every live session and team run as a planet: working ones first, then by how many agents work under them, then the
 *  most recently quiet. Moons are the working subagents (chartreuse) or team members (their colour). */
export function planets(dev: DevRunFull[] | undefined, teams: TeamRunFull[] | undefined, now: number): Planet[] {
  const out: Planet[] = [];
  for (const [i, r] of (dev ?? []).filter((r) => r.live).entries()) {
    const quietMs = r.lastActive ? Math.max(0, now - Date.parse(r.lastActive)) : Infinity;
    const active = quietMs <= ACTIVE_MS;
    const subs = active ? Math.max((r.members ?? []).filter((m) => m.role !== "lead" && m.state === "working").length, r.agents ?? 0) : 0;
    const c = r.criteria;
    out.push({ key: "d" + i, name: shortName(r.title), long: shortName(r.title, 24), full: r.title ?? "session", active, quietMs, moons: Array(subs).fill("var(--hand)"),
      progress: c && c.total > 0 ? c.ticked / c.total : null });
  }
  for (const [i, t] of (teams ?? []).filter((t) => t.live).entries()) {
    const working = (t.members ?? []).filter((m) => m.state === "working");
    const c = t.criteria;
    out.push({ key: "t" + i, name: shortName(t.title), long: shortName(t.title, 24), full: (t.title ?? "team run") + " (team)", active: working.length > 0, quietMs: 0,
      moons: working.map((m) => m.color || "var(--series-2)"), progress: c && c.total > 0 ? c.ticked / c.total : null });
  }
  return out.sort((a, b) => Number(b.active) - Number(a.active) || b.moons.length - a.moons.length || a.quietMs - b.quietMs);
}

/** "4m", "1h 12m", "2d": how long a waiting session has been quiet. */
export function quietText(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${Math.max(1, m)}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `${Math.floor(m / 1440)}d`;
}
