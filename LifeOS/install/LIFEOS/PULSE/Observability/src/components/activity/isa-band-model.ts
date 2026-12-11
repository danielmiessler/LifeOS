// The arithmetic of the /agents top band (the Dossier): which ISAs are climbing and in which order, which ISA
// is on the table, which of its criteria lines the page opens at, the index's totals and cells, and the
// 24-hour clock with the lit arc of the climb on the table. Pure functions over /api/algorithm rows, so the
// components only draw and the numbers are tested on their own (tests/isa-dossier.test.tsx).
import type { AlgorithmCriterion, AlgorithmState } from "@/types/algorithm";
import { deriveLifecycle } from "@/lib/lifecycle";
import { claimCounts } from "@/lib/claim-counts";

export type CritStatus = AlgorithmCriterion["status"];

export const HOUR = 3_600_000;
export const WINDOW = 24 * HOUR;

/** Rows in the index before "+N more on the board below". */
export const INDEX_ROWS = 5;

/** An ISA longer than this draws its index row as runs of one colour per state, combed into cells. */
export const CELL_LIMIT = 90;

/** Lines the page can open with: as many as fit on a wide screen, four on a phone so the board stays near the top. */
export const PAGE_LINES = { wide: 14, phone: 4 } as const;

// ── which ISAs, in which order ──

/** The live climbs, in the order the Criteria panel has always used: tracked, active, not cairn, the climb
 *  whose phase moved last first. */
export function climbsOf(rows: readonly AlgorithmState[]): AlgorithmState[] {
  return rows
    .filter((s) => s.tracked && s.active && deriveLifecycle(s) !== "cairn")
    .sort((a, b) => (b.phaseStartedAt || 0) - (a.phaseStartedAt || 0));
}

/** The ISA on the table: the one the viewer picked while it is still climbing, else the newest climb. */
export function featuredOf(climbs: readonly AlgorithmState[], pickedId: string | null): AlgorithmState | null {
  if (pickedId) {
    const picked = climbs.find((s) => s.sessionId === pickedId);
    if (picked) return picked;
  }
  return climbs[0] ?? null;
}

// ── words on the page ──

export function nameOf(s: AlgorithmState): string {
  return (s.taskDescription || s.intent || s.sessionId || "Untitled").replace(/\s+/g, " ").trim();
}

/** The Ideal State line: the ISA's intent without HTML comments (a project ISA's header note); empty when it
 *  only repeats the title, so the page leaves the section out. */
export function idealOf(s: AlgorithmState): string {
  const intent = (s.intent ?? "").replace(/<!--[\s\S]*?(-->|$)/g, "").replace(/\s+/g, " ").trim();
  return intent === nameOf(s) ? "" : intent;
}

/** The criteria that are claims (anti-criteria are guards, not lines the climb closes). */
export function claimsOf(s: AlgorithmState): AlgorithmCriterion[] {
  return (s.criteria ?? []).filter((c) => c.type !== "anti-criterion");
}

/** A criterion as one readable line: no italic asides, no falsifier, no markdown marks. */
export function claimText(c: AlgorithmCriterion): string {
  return (c.description ?? "")
    .replace(/\*\([^)]*\)\*/g, "")
    .split(/\s*Falsifier:/)[0]
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const idNum = (c: AlgorithmCriterion): number => {
  const m = String(c.id ?? "").match(/(\d+)/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
};

/** The lines the page opens at: ISC order, three lines above where the climb is (the line being worked, else
 *  the first open line). `above` is how many lines sit above the window, `aboveClosed` whether all are closed. */
export function pageWindow(
  claims: readonly AlgorithmCriterion[],
  max: number,
): { start: number; rows: AlgorithmCriterion[]; total: number; aboveClosed: boolean } {
  const list = [...claims].sort((a, b) => idNum(a) - idNum(b));
  let anchor = list.findIndex((c) => c.status === "in_progress");
  if (anchor < 0) anchor = list.findIndex((c) => c.status !== "completed");
  if (anchor < 0) anchor = 0;
  const start = Math.max(0, Math.min(anchor - 3, list.length - max));
  return {
    start,
    rows: list.slice(start, start + max),
    total: list.length,
    aboveClosed: list.slice(0, start).every((c) => c.status === "completed"),
  };
}

/** A climb's age the way the stamp reads it: 17m, 3h 05m, 2d 4h. */
export function elapsed(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Local wall-clock time, 24-hour. */
export function hhmm(t: number): string {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export const startOf = (s: Pick<AlgorithmState, "algorithmStartedAt" | "phaseStartedAt">, now: number): number =>
  s.algorithmStartedAt || s.phaseStartedAt || now;

// ── colours by status (theme roles only) ──

export const statusColor = (st: CritStatus): string =>
  st === "completed" ? "var(--halo)" : st === "in_progress" ? "var(--hand)" : st === "failed" ? "var(--flare)" : "var(--lead)";

export const statusRank = (st: CritStatus): number =>
  st === "completed" ? 0 : st === "in_progress" ? 1 : st === "failed" ? 2 : 3;

// ── the index ──

export type IndexTotals = {
  done: number;
  total: number;
  open: number;
  working: number;
  failed: number;
  added1h: number;
  closed1h: number;
  pct: number;
};

export function indexTotals(climbs: readonly AlgorithmState[]): IndexTotals {
  let done = 0, total = 0, working = 0, failed = 0, added1h = 0, closed1h = 0;
  for (const s of climbs) {
    const k = claimCounts(s);
    done += k.done;
    total += k.total;
    const claims = claimsOf(s);
    working += claims.filter((c) => c.status === "in_progress").length;
    failed += claims.filter((c) => c.status === "failed").length;
    added1h += s.iscDeltas?.added1h ?? 0;
    closed1h += s.iscDeltas?.closed1h ?? 0;
  }
  return {
    done, total, working, failed, added1h, closed1h,
    open: Math.max(0, total - done),
    pct: total ? Math.round((done / total) * 100) : 0,
  };
}

/** One status per criterion, closed first. Rows written before criteria were parsed carry only counts:
 *  closed then open from those. */
export function cellsOf(s: AlgorithmState): CritStatus[] {
  const claims = claimsOf(s);
  if (claims.length) return [...claims].sort((a, b) => statusRank(a.status) - statusRank(b.status)).map((c) => c.status);
  const k = claimCounts(s);
  return [...Array<CritStatus>(k.done).fill("completed"), ...Array<CritStatus>(Math.max(0, k.total - k.done)).fill("pending")];
}

/** Runs of equal statuses, for a long ISA's index row. */
export function runsOf(cells: readonly CritStatus[]): { st: CritStatus; n: number }[] {
  const out: { st: CritStatus; n: number }[] = [];
  for (const st of cells) {
    const last = out[out.length - 1];
    if (last && last.st === st) last.n++;
    else out.push({ st, n: 1 });
  }
  return out;
}


// ── the subject: whatever is selected on /agents, as the band draws it ──

/** The member states a team run reports (LIFEOS/TOOLS/lib/TeamTypes.ts MemberState). */
export type MemberState = "not-started" | "working" | "idle" | "stalled" | "done";

export type SubjectMember = {
  name: string;
  state: MemberState;
  started: number | null;
  lastActive: number | null;
};

/** The parts of a team run's view (GET /api/teams/<run>) the band reads. */
export type TeamViewLike = {
  run: { id: string; title: string; ask: string; started: string; ended: string | null; sessionId?: string | null };
  members: Array<{ name: string; role: string; state: MemberState; started: string | null; lastActive: string | null; criteria?: { held: string[]; closed: number } }>;
  /** `ticked` (the IsaClaims count) is what the band counts (ISC-606); `checked` is closed with evidence. */
  criteria: { checked: number; total: number; ticked?: number; items?: Array<{ id: string; text: string; checked: boolean; ticked?: boolean }> } | null;
};

export type Subject = {
  /** The selection it answers: `run:<sessionId>` or `team:<runId>`. */
  key: string;
  /** climb: a live tracked climb; run: any other work session; team: an agent-team run. */
  kind: "climb" | "run" | "team";
  title: string;
  ideal: string;
  claims: AlgorithmCriterion[];
  done: number;
  total: number;
  started: number;
  /** Null while it is still working. */
  ended: number | null;
  /** The word on the page's stamp. */
  status: string;
  added1h: number;
  closed1h: number;
  /** When each of its criteria closed, as far as the climb record shows, newest last. */
  closes: number[];
  /** A team run's members; null for a work session. */
  members: SubjectMember[] | null;
  /** The /api/algorithm session it is (or, for a team run, the lead's session), for the index and the clock. */
  rowId: string | null;
};

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** Criteria closes from a climb record: each rise in `done` between two points is that many closes at the later point. */
export function closesOf(climb: readonly { ts: number; done: number }[] | undefined): number[] {
  const out: number[] = [];
  const pts = [...(climb ?? [])].sort((a, b) => a.ts - b.ts);
  for (let i = 1; i < pts.length; i++) {
    const rise = pts[i].done - pts[i - 1].done;
    for (let k = 0; k < rise; k++) out.push(pts[i].ts);
  }
  return out;
}

/** A work session from /api/algorithm as the band's subject. */
export function subjectFromRow(s: AlgorithmState, now: number): Subject {
  const k = claimCounts(s);
  const climbing = s.tracked && s.active && deriveLifecycle(s) !== "cairn";
  return {
    key: `run:${s.sessionId}`,
    kind: climbing ? "climb" : "run",
    title: nameOf(s),
    ideal: idealOf(s),
    claims: claimsOf(s),
    done: k.done,
    total: k.total,
    started: startOf(s, now),
    ended: s.active ? null : s.completedAt || s.phaseStartedAt || startOf(s, now),
    // An open session with no climb is "open": its agents may all be idle, so it never claims to be working (ISC-609).
    status: climbing ? "climbing" : s.active ? "open" : stoppedWord(s),
    added1h: s.iscDeltas?.added1h ?? 0,
    closed1h: s.iscDeltas?.closed1h ?? 0,
    closes: closesOf(s.climb),
    members: null,
    rowId: s.sessionId,
  };
}

/** The work session a team run's lead runs in: same Claude session, tracked first, newest phase first. */
export function rowForTeam(rows: readonly AlgorithmState[], view: TeamViewLike): AlgorithmState | null {
  const sid = view.run.sessionId;
  if (!sid) return null;
  return (
    rows
      .filter((r) => r.sessionUUID === sid)
      .sort((a, b) => Number(b.tracked) - Number(a.tracked) || (b.phaseStartedAt || 0) - (a.phaseStartedAt || 0))[0] ?? null
  );
}

/** A team run as the band's subject: its title and ask from the run, its criteria from the run's ISA (a criterion a
 *  working member holds and has not closed reads as in progress), its timing and closes from the lead's session. */
export function subjectFromTeam(view: TeamViewLike, row: AlgorithmState | null, now: number): Subject {
  const working = new Set(
    view.members.filter((m) => m.state === "working").flatMap((m) => m.criteria?.held ?? []),
  );
  const claims: AlgorithmCriterion[] = (view.criteria?.items ?? []).map((c) => ({
    id: c.id,
    description: c.text,
    type: "criterion",
    // A ticked criterion reads as done on the sheet, as it does on the Work board and in the headline (ISC-606).
    status: (c.ticked ?? c.checked) ? "completed" : working.has(c.id) ? "in_progress" : "pending",
  }));
  const started = ms(view.run.started) ?? (row ? startOf(row, now) : now);
  const ended = ms(view.run.ended);
  return {
    key: `team:${view.run.id}`,
    kind: "team",
    title: view.run.title,
    ideal: view.run.ask.replace(/\s+/g, " ").trim(),
    claims,
    done: view.criteria?.ticked ?? (claims.length ? claims.filter((c) => c.status === "completed").length : view.criteria?.checked ?? 0),
    total: view.criteria?.total ?? claims.length,
    started,
    ended,
    status: ended === null ? "team, live" : "team, finished",
    added1h: row?.iscDeltas?.added1h ?? 0,
    closed1h: row?.iscDeltas?.closed1h ?? 0,
    closes: row ? closesOf(row.climb) : [],
    members: view.members.map((m) => ({ name: m.name, state: m.state, started: ms(m.started), lastActive: ms(m.lastActive) })),
    rowId: row?.sessionId ?? null,
  };
}

// ── the clock ──

/** Clock geometry, in the clock's own frame: viewBox 0 0 440 440, centre 220. Inside the hour ring only words:
 *  the centre readout (r < 98) and the hour labels (r 112). Outside it, in order: runs alive per hour as the
 *  ring's weight (r 146) · the subject's criteria closed per hour, outward from r 155 · lanes (r 176 to 204) ·
 *  the subject's lit arc outermost (r 213). The corners carry the legend. */
export const CLOCK = {
  size: 440,
  c: 220,
  labels: 112,
  ring: 140,
  weight: 146,
  closesFrom: 155,
  closesMax: 15,
  laneIn: 176,
  laneOut: 204,
  lit: 213,
} as const;

/** A point on the clock: φ in degrees clockwise from twelve. */
export function polar(r: number, phi: number): [number, number] {
  const a = (phi * Math.PI) / 180;
  return [CLOCK.c + r * Math.sin(a), CLOCK.c - r * Math.cos(a)];
}

/** A clockwise arc of radius r from φ0 to φ1, as SVG path data. */
export function arc(r: number, a0: number, a1: number): string {
  const [x0, y0] = polar(r, a0);
  const [x1, y1] = polar(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/** Where a moment sits on the clock: 0 at now, −360 a full day ago. */
export const phiOf = (t: number, now: number): number => (-Math.min(WINDOW, Math.max(0, now - t)) / WINDOW) * 360;

/** How a lane is drawn: the subject lit, a live climb, or a team member by state. */
export type LaneTone = "climb" | "working" | "idle" | "stalled" | "done";
export type ClockLane = { key: string; r: number; a0: number; a1: number; tone: LaneTone };

export type ClockModel = {
  /** Runs working now. */
  live: number;
  /** Live runs that climb an ISA. */
  climbs: number;
  /** Runs that stopped in the last 24 hours. */
  finished: number;
  /** Runs alive per hour, k = 0 the hour ending now. */
  perHour: number[];
  peak: number;
  /** The subject's criteria closed per hour, k = 0 the hour ending now. */
  closesPerHour: number[];
  ticks: { t: number; h: number; phi: number; major: boolean }[];
  /** Inner lanes: the other live climbs, or a team run's members. */
  lanes: ClockLane[];
  /** The subject's own span, lit; null when it ended more than a day ago. */
  lit: { a0: number; a1: number } | null;
};

type Span = { id: string; start: number; end: number; active: boolean; tracked: boolean };

const span = (a0: number, a1: number) => ({ a0: Math.max(-359.5, a0), a1: Math.min(-0.5, Math.max(a1, Math.max(-359.5, a0) + 1.2)) });

/** Spread n lanes over the lane band, inner to outer, never closer than 4.5 units. */
function laneRadii(n: number): number[] {
  if (n <= 0) return [];
  if (n === 1) return [CLOCK.laneOut];
  const step = Math.max(4.5, Math.min(7, (CLOCK.laneOut - CLOCK.laneIn) / (n - 1)));
  return Array.from({ length: n }, (_, i) => CLOCK.laneOut - (n - 1 - i) * step).filter((r) => r >= CLOCK.laneIn - 0.01);
}

export function clockModel(rows: readonly AlgorithmState[], subject: Subject | null, now: number): ClockModel {
  const spans: Span[] = rows
    .map((r) => {
      const start = startOf(r, now);
      const end = r.active ? now : r.completedAt || r.phaseStartedAt || start;
      return { id: r.sessionId, start, end, active: !!r.active, tracked: !!r.tracked };
    })
    .filter((s) => s.end >= now - WINDOW);
  const live = spans.filter((s) => s.active);
  const perHour = Array.from({ length: 24 }, (_, k) => {
    const hi = now - k * HOUR;
    const lo = hi - HOUR;
    return spans.filter((s) => s.start < hi && s.end >= lo).length;
  });
  const closesPerHour = Array.from({ length: 24 }, (_, k) => {
    const hi = now - k * HOUR;
    return (subject?.closes ?? []).filter((t) => t <= hi && t > hi - HOUR).length;
  });
  const top = new Date(now);
  top.setMinutes(0, 0, 0);
  const ticks = Array.from({ length: 24 }, (_, k) => {
    const t = top.getTime() - k * HOUR;
    const h = new Date(t).getHours();
    return { t, h, phi: phiOf(t, now), major: h % 6 === 0 };
  });

  // Inner lanes: a team run's members (from when each started to its last act, or now while working); otherwise
  // every other live climb from when it began. Oldest innermost, so the lanes read as a stack of start times.
  let inner: { key: string; start: number; end: number; tone: LaneTone }[];
  if (subject?.members) {
    inner = subject.members
      .filter((m) => m.state !== "not-started" && m.started !== null)
      .map((m) => ({
        key: m.name,
        start: m.started as number,
        end: m.state === "working" ? now : m.lastActive ?? (m.started as number),
        tone: m.state === "working" ? "working" : m.state === "stalled" ? "stalled" : m.state === "done" ? "done" : "idle",
      }));
  } else {
    inner = rows
      .filter((r) => r.tracked && r.active && deriveLifecycle(r) !== "cairn" && r.sessionId !== subject?.rowId)
      .map((r) => ({ key: r.sessionId, start: startOf(r, now), end: now, tone: "climb" as const }));
  }
  inner = inner.filter((l) => l.end >= now - WINDOW).sort((a, b) => a.start - b.start);
  const radii = laneRadii(inner.length);
  const kept = inner.slice(inner.length - radii.length);
  const lanes = kept.map((l, i) => ({ key: l.key, r: radii[i], tone: l.tone, ...span(phiOf(l.start, now), phiOf(l.end, now)) }));

  const lit =
    subject && (subject.ended ?? now) >= now - WINDOW
      ? span(phiOf(subject.started, now), subject.ended === null ? 0 : phiOf(subject.ended, now))
      : null;

  return {
    live: live.length,
    climbs: live.filter((s) => s.tracked).length,
    finished: spans.length - live.length,
    perHour,
    peak: Math.max(1, ...perHour),
    closesPerHour,
    ticks,
    lanes,
    lit,
  };
}

/** The subject's index cells: one per criterion, closed first; from its counts when no criteria were parsed. */
export function subjectCells(s: Pick<Subject, "claims" | "done" | "total">): CritStatus[] {
  if (s.claims.length) return [...s.claims].sort((a, b) => statusRank(a.status) - statusRank(b.status)).map((c) => c.status);
  return [...Array<CritStatus>(s.done).fill("completed"), ...Array<CritStatus>(Math.max(0, s.total - s.done)).fill("pending")];
}

/** What the band shows: the page's selection when it can be read (a work session, or a team run once its view
 *  has arrived), else the most active climb, pinned so a refetch never swaps it. */
export function resolveSubject(
  selection: { kind: "run" | "team"; id: string } | null,
  rows: readonly AlgorithmState[],
  team: TeamViewLike | null,
  pinnedId: string | null,
  now: number,
): Subject | null {
  if (selection?.kind === "run") {
    const row = rows.find((r) => r.sessionId === selection.id);
    if (row) return subjectFromRow(row, now);
  }
  if (selection?.kind === "team" && team && team.run.id === selection.id) return subjectFromTeam(team, rowForTeam(rows, team), now);
  const featured = featuredOf(climbsOf(rows), pinnedId);
  return featured ? subjectFromRow(featured, now) : null;
}

/** What a session that stopped is: finished (every criterion closed, or closed out), camped (an ISA left part way,
 *  to be picked up again), or ended (a session with no ISA). */
export function stoppedWord(s: AlgorithmState): string {
  const lc = deriveLifecycle(s);
  return lc === "cairn" ? "finished" : lc === "camped" ? "camped" : "ended";
}
