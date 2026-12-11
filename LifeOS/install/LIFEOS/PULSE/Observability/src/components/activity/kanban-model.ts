// The Kanban tab's pure model (Pulse ISA F41: ISC-786, ISC-787, ISC-788, ISC-790). Everything a card or column
// draws is computed here from /api/algorithm rows (and, for models, the actors /api/events/recent already serves),
// so kanban-board.tsx stays a plain drawing and the tests read the same numbers the board shows.
import type { AlgorithmState, ActivityClass, RibbonBucket } from "@/types/algorithm";
import { deriveLifecycle, LIFECYCLE_META, LIFECYCLE_ORDER, type Lifecycle } from "@/lib/lifecycle";
import { claimCounts } from "@/lib/claim-counts";
import type { EventActor } from "@/lib/activity-attribution";
import { SERIES, seriesColor } from "@/lib/halo-series";

/** Lane membership is table policy (ascent.ts `board`): every 'lane' state is a column, 'hidden' (idle) never is. */
export const LANE_STATES: Lifecycle[] = LIFECYCLE_ORDER.filter((lc) => LIFECYCLE_META[lc].board === "lane");

/**
 * Each column's accent, one series colour apiece (ISC-787). Series 1 is the theme's body-text tone and series 7 its
 * red, which reads as an alarm, so neither is a column accent: the six columns take the six that remain.
 */
export const LANE_ACCENT: Record<Lifecycle, string> = {
  traverse: SERIES[1],
  marking: SERIES[4],
  ascending: SERIES[2],
  anchoring: SERIES[5],
  camped: SERIES[7],
  cairn: SERIES[3],
  idle: "var(--pewter)",
};

/** How wide an empty column's rail is drawn from md up (ISC-788). */
export const RAIL_PX = 44;

export interface LaneData {
  lc: Lifecycle;
  label: string;
  icon: string;
  accent: string;
  items: AlgorithmState[];
}

/** The columns in arc order, each holding the runs its derived state puts there, newest first (Cairn by completion). */
export function laneColumns(sessions: readonly AlgorithmState[]): LaneData[] {
  return LANE_STATES.map((lc) => ({
    lc,
    label: LIFECYCLE_META[lc].label,
    icon: LIFECYCLE_META[lc].icon,
    accent: LANE_ACCENT[lc],
    items: sessions
      .filter((s) => deriveLifecycle(s) === lc)
      .sort((a, b) =>
        lc === "cairn"
          ? (b.completedAt || b.phaseStartedAt || 0) - (a.completedAt || a.phaseStartedAt || 0)
          : (b.phaseStartedAt || 0) - (a.phaseStartedAt || 0),
      ),
  }));
}

/** The board's column widths: a column with cards shares the room, an empty one folds to a rail. All empty: all share. */
export function laneTemplate(lanes: readonly LaneData[]): string {
  if (lanes.every((l) => l.items.length === 0)) return lanes.map(() => "minmax(0,1fr)").join(" ");
  return lanes.map((l) => (l.items.length > 0 ? "minmax(0,1fr)" : `${RAIL_PX}px`)).join(" ");
}

// ─── State ───

/** What the live tool stream says the run is doing; a status word, so it takes the role tone, never a series colour. */
export const ACTIVITY_LABEL: Record<ActivityClass, string> = {
  exploring: "Exploring",
  building: "Building",
  verifying: "Verifying",
  delegating: "Delegating",
  other: "Working",
};

/** Activity counts as live this long after the last tool call. */
export const ACTIVITY_FRESH_MS = 5 * 60 * 1000;

/** The run's live activity when it is fresh and the run is not closed; null otherwise. */
export function freshActivity(s: AlgorithmState, now: number) {
  const a = s.activity;
  if (!s.active || !a?.state || !a.lastTs || now - a.lastTs > ACTIVITY_FRESH_MS) return null;
  if (s.currentPhase === "COMPLETE") return null;
  return { state: a.state, label: ACTIVITY_LABEL[a.state], lastTool: a.lastTool, lastTs: a.lastTs };
}

export interface StatePill {
  label: string;
  /** A role token: hand while it works this minute, halo while live, ash once complete, pewter when parked or quiet. */
  tone: string;
  live: boolean;
}

export function statePill(s: AlgorithmState, now: number): StatePill {
  const fresh = freshActivity(s, now);
  if (fresh) return { label: fresh.label, tone: "var(--hand)", live: true };
  if (s.active) return { label: "Live", tone: "var(--halo)", live: true };
  const lc = deriveLifecycle(s);
  if (lc === "cairn") return { label: "Complete", tone: "var(--ash)", live: false };
  if (lc === "camped") return { label: "Paused", tone: "var(--pewter)", live: false };
  return { label: "Quiet", tone: "var(--pewter)", live: false };
}

// ─── Progress ───

export interface Progress {
  done: number;
  total: number;
  failed: number;
  /** 0..1 */
  frac: number;
  pct: number;
}

export function progressOf(s: AlgorithmState): Progress | null {
  if (!s.tracked) return null;
  const { done, total } = claimCounts(s);
  if (total <= 0) return null;
  const failed = s.criteria.filter((c) => c.type !== "anti-criterion" && c.status === "failed").length;
  const frac = Math.min(1, Math.max(0, done / total));
  return { done, total, failed, frac, pct: Math.floor(frac * 100) };
}

/** ISC movement in the last hour, "+2 · ✓3 (1h)", only when something moved. */
export function deltaText(s: AlgorithmState): string | null {
  const d = s.iscDeltas;
  if (!d || (d.added1h === 0 && d.closed1h === 0)) return null;
  const parts: string[] = [];
  if (d.added1h > 0) parts.push(`+${d.added1h}`);
  if (d.closed1h > 0) parts.push(`✓${d.closed1h}`);
  return `${parts.join(" · ")} (1h)`;
}

// ─── Agents ───

/** Models by who ran: a session by its id, a subagent by "<sessionId>::<name>". Built from /api/events/recent's actors. */
export interface ModelIndex {
  session: Map<string, string>;
  agent: Map<string, string>;
}

export const EMPTY_MODELS: ModelIndex = { session: new Map(), agent: new Map() };

export function modelIndex(actors: Record<string, EventActor> | undefined | null): ModelIndex {
  const idx: ModelIndex = { session: new Map(), agent: new Map() };
  for (const a of Object.values(actors ?? {})) {
    if (!a?.model || !a.sessionId) continue;
    if (a.kind === "session") idx.session.set(a.sessionId, a.model);
    else {
      idx.agent.set(`${a.sessionId}::${a.name}`, a.model);
      if (a.title && a.title !== a.name) idx.agent.set(`${a.sessionId}::${a.title}`, a.model);
    }
  }
  return idx;
}

export interface AgentMark {
  key: string;
  name: string;
  role: "lead" | "agent";
  /** The agent's type (`general-purpose`, `Explore`); null for the lead. */
  type: string | null;
  /** A full model id when the record has one. */
  model: string | null;
  live: boolean;
  /** A series colour, the same one each time the card is drawn: the lead takes series 1, agents follow in spawn order. */
  color: string;
}

/**
 * The agents on a run: the lead when its model is on record, then every delegate it spawned, working ones first. A
 * model comes from the row itself (/api/algorithm resolves it from sidecars and transcripts), else from the actors
 * /api/events/recent serves; when neither knows it, it stays null and the card says "unknown".
 * Colours follow spawn order, so a mark keeps its colour when its agent finishes.
 */
export function agentMarks(s: AlgorithmState, models: ModelIndex = EMPTY_MODELS): AgentMark[] {
  const sid = s.sessionUUID || s.sessionId;
  const marks: AgentMark[] = [];
  const leadModel = s.model ?? models.session.get(sid) ?? models.session.get(s.sessionId) ?? null;
  if (leadModel) marks.push({ key: `lead:${sid}`, name: "lead", role: "lead", type: null, model: leadModel, live: s.active, color: SERIES[0] });
  const agents = (s.agents ?? []).map((a, i) => {
    const cut = a.name.indexOf("::");
    const owner = cut > 0 ? a.name.slice(0, cut) : sid;
    const name = cut > 0 ? a.name.slice(cut + 2) : a.name;
    return {
      key: `agent:${i}:${a.name}`,
      name: name || a.agentType,
      role: "agent" as const,
      type: a.agentType || null,
      model: a.model ?? models.agent.get(`${owner}::${name}`) ?? null,
      live: a.status === "active",
      color: seriesColor(i + 1),
    };
  });
  return [...marks, ...agents.filter((a) => a.live), ...agents.filter((a) => !a.live)];
}

// ─── Activity line ───

/** The ribbon classes as the climb chart colours them (ClimbChart RIBBON_COLORS): series for the four, pewter for other. */
export const RIBBON_TONE: Record<keyof Omit<RibbonBucket, "t">, string> = {
  e: SERIES[1],
  b: SERIES[3],
  v: SERIES[2],
  d: SERIES[4],
  o: "var(--pewter)",
};

export interface ActivityBar {
  /** minutes before now, 0 = this minute */
  ago: number;
  total: number;
  tone: string;
}

export const ACTIVITY_MINUTES = 30;

/** Tool calls a minute over the last half hour, each minute toned by its leading class. Null when the run made none. */
export function activityBars(s: AlgorithmState, now: number, minutes = ACTIVITY_MINUTES): ActivityBar[] | null {
  const ribbon = s.activity?.ribbon ?? [];
  const bars: ActivityBar[] = [];
  for (const r of ribbon) {
    const ago = Math.floor((now - r.t) / 60_000);
    if (ago < 0 || ago >= minutes) continue;
    const parts = (["e", "b", "v", "d", "o"] as const).map((k) => [k, r[k]] as const);
    const total = parts.reduce((n, [, v]) => n + v, 0);
    if (total <= 0) continue;
    const lead = parts.reduce((best, p) => (p[1] > best[1] ? p : best));
    bars.push({ ago, total, tone: RIBBON_TONE[lead[0]] });
  }
  return bars.length ? bars : null;
}

/** The climb as a step line in a w×h box (closed criteria over time), or null when fewer than two points exist. */
export function climbLine(s: AlgorithmState, w: number, h: number): string | null {
  const pts = s.climb ?? [];
  if (pts.length < 2) return null;
  const t0 = pts[0]!.ts;
  const span = Math.max(1, pts[pts.length - 1]!.ts - t0);
  const max = Math.max(1, ...pts.map((p) => p.total));
  const x = (ts: number) => ((ts - t0) / span) * w;
  const y = (n: number) => h - 1 - (n / max) * (h - 2);
  let d = `M 0 ${y(pts[0]!.done).toFixed(1)}`;
  for (const p of pts.slice(1)) d += ` H ${x(p.ts).toFixed(1)} V ${y(p.done).toFixed(1)}`;
  return d;
}
