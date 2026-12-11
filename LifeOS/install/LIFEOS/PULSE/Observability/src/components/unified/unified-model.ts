/**
 * Unified, the third view of the Dev group on /agents (Pulse ISA F41, ISC-768 to ISC-771): the live work of both tracks
 * on one clock. Native sessions that spawned agents (`/api/dev`) and Team runs (`/api/teams`) are read through their
 * own hooks and drawn here as one picture. Pure: no React, no fetch, so the tests exercise every number directly.
 */

import { formatFocus, type AgentsSelection } from "@/lib/agents-selection";
import { devSelection, orderDevRuns, type DevRunSummary } from "@/components/dev/dev-model";
import { runRecency, summaryLive, type CriteriaCount, type MemberWire, type RunSummary, type TeamViewWire } from "@/components/teams/model";

export type UnifiedTrack = "native" | "team";

/**
 * Each track's mark: its label, the tab that draws one run of it, and its colour. The two colours are series 2 and 4
 * of the theme (src/lib/halo-series.ts), a blue and an amber in every theme, so the tracks never read as one.
 */
export const TRACKS: Record<UnifiedTrack, { label: string; tab: "dev" | "teams"; color: string; noun: [string, string] }> = {
  native: { label: "Native", tab: "dev", color: "var(--series-2)", noun: ["session", "sessions"] },
  team: { label: "Team", tab: "teams", color: "var(--series-4)", noun: ["run", "runs"] },
};

/**
 * A run of either track, as the lists name it, before its view is read. `ended` is set only on a track's last ended
 * run shown while the track has no live one (ISC-808): the time it ended, as a string.
 */
export type UnifiedSource = { track: "native"; run: DevRunSummary; ended?: string } | { track: "team"; run: RunSummary; ended?: string };

/** A live run with its view (null while it loads or when it cannot be read). */
export interface UnifiedRun {
  track: UnifiedTrack;
  id: string;
  title: string;
  started: string;
  /** The list's criteria count, used while the view has none. */
  criteria: CriteriaCount | null;
  /** The ISA the run climbs, as the list names it (a Native session's default row); the view's own wins once read. */
  isa: string | null;
  /**
   * Set only on a track's last ended run, shown while the track has no live run (ISC-808): when it ended. A run with
   * no `ended` is live. An ended run is drawn and marked Ended, and never counted in the totals (ISC-809).
   */
  ended?: string | null;
  /** The page selection a pick writes: `run:<row>` for a Native session, `team:<id>` for a Team run. */
  selection: AgentsSelection;
  view: TeamViewWire | null;
  loading: boolean;
  error: string | null;
}

/**
 * What Unified draws: every live Native session that spawned agents, in the Native tab's order, then every live Team
 * run, newest first. A session with no agents is a lone main thread and stays on the Native tab.
 */
export function liveSources(dev: DevRunSummary[], teams: RunSummary[]): UnifiedSource[] {
  const native = orderDevRuns(dev.filter((r) => summaryLive(r) && r.agents > 0));
  const team = teams.filter(summaryLive);
  return [...native.map((run) => ({ track: "native" as const, run })), ...team.map((run) => ({ track: "team" as const, run }))];
}

/** True for a track's ended run shown beside the live ones: it is marked Ended and counts in no total. */
export function isEnded(run: Pick<UnifiedRun, "ended">): boolean {
  return typeof run.ended === "string";
}

/** When an ended run ended, as the list gives it: its end, else its last activity, else its start; "" when it names none. */
function endTimeOf(r: Pick<RunSummary, "started" | "ended" | "lastActive">): string {
  return r.ended ?? r.lastActive ?? r.started ?? "";
}

/**
 * The newest ended run of each track that has no live run (ISC-808): a Native session that spawned agents, a Team run,
 * the most recently active of each. A track with a live run shows none, so an ended run leaves the moment a run on its
 * track goes live (ISC-809).
 */
export function endedSources(dev: DevRunSummary[], teams: RunSummary[]): UnifiedSource[] {
  const newest = <R extends RunSummary>(list: R[]): R | null => list.reduce<R | null>((best, r) => (best && runRecency(best) >= runRecency(r) ? best : r), null);
  const out: UnifiedSource[] = [];
  if (!dev.some((r) => summaryLive(r) && r.agents > 0)) {
    const run = newest(dev.filter((r) => !summaryLive(r) && r.agents > 0));
    if (run) out.push({ track: "native", run, ended: endTimeOf(run) });
  }
  if (!teams.some(summaryLive)) {
    const run = newest(teams.filter((r) => !summaryLive(r)));
    if (run) out.push({ track: "team", run, ended: endTimeOf(run) });
  }
  return out;
}

/** What Unified draws: the live runs of both tracks, then the last ended run of any track with none live. */
export function unifiedSources(dev: DevRunSummary[], teams: RunSummary[]): UnifiedSource[] {
  return [...liveSources(dev, teams), ...endedSources(dev, teams)];
}

/** An end time as a reader says it: the clock time today, else the day and the time ("Nov 26, 14:32"); "" when unreadable. */
export function endedAt(iso: string, now: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** A source's page selection: the Native tab's own rule for a session, `team:<id>` for a run. */
export function sourceSelection(s: UnifiedSource): AgentsSelection {
  return s.track === "native" ? devSelection(s.run) : { kind: "team", id: s.run.id };
}

/** The ISA a source climbs, as its list entry names it: a Native session's default row's ISA; a Team list entry names none. */
export function sourceIsa(s: UnifiedSource): string | null {
  if (s.track !== "native") return null;
  const row = s.run.rows[0];
  return s.run.isas.find((i) => i.row === row)?.isa ?? null;
}

/** The link that opens a run on its own tab with it selected: `?tab=dev&focus=run:<row>` or `?tab=teams&focus=team:<id>`. */
export function runHref(run: Pick<UnifiedRun, "track" | "selection">): string {
  const q = new URLSearchParams({ tab: TRACKS[run.track].tab, focus: formatFocus(run.selection) });
  return `?${q.toString()}`;
}

/** True when the page's selection names this run. */
export function selectsRun(sel: AgentsSelection | null, run: Pick<UnifiedRun, "selection">): boolean {
  return !!sel && sel.kind === run.selection.kind && sel.id === run.selection.id;
}

/* ── totals ── */

export const TOOL_WINDOW_MS = 10 * 60_000;

/** The calls a member's view carries: its five newest, or its last one on a view from before `recentTools`. */
export function callsOf(m: Pick<MemberWire, "recentTools" | "lastTool">): Array<{ name: string; summary: string; at: string }> {
  if (Array.isArray(m.recentTools) && m.recentTools.length) return m.recentTools;
  return m.lastTool ? [m.lastTool] : [];
}

/** The newest calls a view carries per member (the projection keeps five). */
export const RECENT_PER_MEMBER = 5;

/**
 * A member's tool calls in the ten minutes up to `now`. `floor` is true when every call its view carries falls in the
 * window and the view carries the most it ever does: the member may have made more, so the count is a floor.
 */
export function memberCalls10m(m: Pick<MemberWire, "recentTools" | "lastTool">, now: number): { count: number; floor: boolean } {
  const calls = callsOf(m);
  const inWindow = calls.filter((c) => {
    const t = Date.parse(c.at);
    return Number.isFinite(t) && t > now - TOOL_WINDOW_MS && t <= now;
  }).length;
  return { count: inWindow, floor: calls.length >= RECENT_PER_MEMBER && inWindow === calls.length };
}

/** One run's numbers, as its own row and every total read them. */
export interface RunNumbers {
  working: number;
  agents: number;
  tools10m: number;
  toolsFloor: boolean;
  closed: number;
  total: number;
}

/**
 * A run's numbers. Agents counts every member of the view, the main session or lead included; working counts the ones
 * whose state is working. Criteria closed is the run's ISA count closed with evidence, from the view, else the list.
 */
export function runNumbers(run: Pick<UnifiedRun, "view" | "criteria">, now: number): RunNumbers {
  const members = run.view?.members ?? [];
  let tools10m = 0;
  let toolsFloor = false;
  for (const m of members) {
    const c = memberCalls10m(m, now);
    tools10m += c.count;
    toolsFloor ||= c.floor;
  }
  const crit = run.view?.criteria ?? run.criteria;
  return {
    working: members.filter((m) => m.state === "working").length,
    agents: members.length,
    tools10m,
    toolsFloor,
    closed: crit?.checked ?? 0,
    total: crit?.total ?? 0,
  };
}

export interface TrackTotals {
  runs: number;
  working: number;
  tools10m: number;
  toolsFloor: boolean;
  closed: number;
}

export interface UnifiedTotals extends TrackTotals {
  native: TrackTotals;
  team: TrackTotals;
}

type Countable = Pick<UnifiedRun, "track" | "id" | "view" | "criteria" | "isa" | "ended">;

/** The ISA a run's criteria count belongs to: the view's ISA, else the list's, else the run itself (an ISA nobody else shares). */
export function isaKey(run: Pick<UnifiedRun, "track" | "id" | "view" | "isa">): string {
  return run.view?.run.isa ?? run.isa ?? `${run.track}:${run.id}`;
}

/** Criteria closed over a set of runs, each distinct ISA once (two runs on one ISA read the same count; the larger is kept). */
export function closedOnce(runs: Countable[], now: number): number {
  const byIsa = new Map<string, number>();
  for (const r of runs) byIsa.set(isaKey(r), Math.max(byIsa.get(isaKey(r)) ?? 0, runNumbers(r, now).closed));
  return [...byIsa.values()].reduce((a, b) => a + b, 0);
}

function sumTrack(runs: Countable[], now: number): TrackTotals {
  const t: TrackTotals = { runs: runs.length, working: 0, tools10m: 0, toolsFloor: false, closed: closedOnce(runs, now) };
  for (const r of runs) {
    const n = runNumbers(r, now);
    t.working += n.working;
    t.tools10m += n.tools10m;
    t.toolsFloor ||= n.toolsFloor;
  }
  return t;
}

/**
 * The four totals (ISC-769), per track and combined, over the live runs only: an ended run counts in none (ISC-809). Runs, agents working and tool calls are the Native count plus the
 * Team count. Criteria closed counts each distinct ISA once, within a track and across both, so a Native session and a
 * Team run climbing one ISA never count its criteria twice.
 */
export function unifiedTotals(all: Countable[], now: number): UnifiedTotals {
  const runs = all.filter((r) => !isEnded(r));
  const native = sumTrack(runs.filter((r) => r.track === "native"), now);
  const team = sumTrack(runs.filter((r) => r.track === "team"), now);
  return {
    native,
    team,
    runs: native.runs + team.runs,
    working: native.working + team.working,
    tools10m: native.tools10m + team.tools10m,
    toolsFloor: native.toolsFloor || team.toolsFloor,
    closed: closedOnce(runs, now),
  };
}

/**
 * The clock's order: runs with an agent working first, then the rest; oldest first within each, so the busy runs lead
 * and each part reads as a cascade down the axis.
 */
export function clockOrder<R extends Pick<UnifiedRun, "started" | "view">>(runs: R[]): R[] {
  const busy = (r: R) => (r.view?.members ?? []).some((m) => m.state === "working");
  const start = (r: R) => Date.parse(r.started) || 0;
  return [...runs].sort((a, b) => Number(busy(b)) - Number(busy(a)) || start(a) - start(b));
}

/* ── the two views ── */

/** Unified's two views: the overview of run pictures (the default) and the clock. */
export type UnifiedViewId = "overview" | "clock";
export const VIEW_PARAM = "view";

/** The view a `?view=` value names: "clock", else the overview. */
export function parseUnifiedView(search: string): UnifiedViewId {
  return new URLSearchParams(search).get(VIEW_PARAM) === "clock" ? "clock" : "overview";
}

/** The address with the view in it: `?view=clock`, or no `view` for the overview; every other parameter kept. */
export function withUnifiedView(href: string, view: UnifiedViewId): string {
  const url = new URL(href);
  if (view === "clock") url.searchParams.set(VIEW_PARAM, "clock");
  else url.searchParams.delete(VIEW_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/* ── the overview's stage and strip ── */

/** How long the stage shows one run before it moves to the next, and how long a pick holds it. */
export const ROTATE_MS = 12_000;
export const PICK_HOLD_MS = 90_000;

/** A run's key on the overview: its track and id, since the two tracks' ids never collide but read better kept apart. */
export const runKey = (r: Pick<UnifiedRun, "track" | "id">) => `${r.track}:${r.id}`;

/** The stage's rotation (ISC-781, ISC-797): which run is featured, since when, and what holds it. */
export interface Rotation {
  featured: string | null;
  since: number;
  /** A pick holds the stage until this moment. */
  heldUntil: number;
  /** The pointer is on the stage: it holds while it stays. */
  pointer: boolean;
  /**
   * The control resumed the rotation with the pointer on the stage (it lives there): the pointer holds nothing more
   * until it leaves the stage and comes back.
   */
  pointerSpent: boolean;
  /** Paused by its own control: holds until played again. */
  paused: boolean;
}

/** What the stage shows: the carousel through every ready run, or the run with the newest tool call (ISC-798). */
export type StageMode = "carousel" | "latest";
/** Latest stays this long on a run before following another, so the stage never flickers between two busy runs. */
export const LATEST_MIN_MS = 10_000;

/**
 * Where the rotation starts: the asked run when it is live, else the first run whose view has arrived (`ready`, every
 * run when not given), else the first run.
 */
export function startRotation(keys: string[], now: number, first: string | null = null, ready: string[] = keys): Rotation {
  const featured = first && keys.includes(first) ? first : keys.find((k) => ready.includes(k)) ?? keys[0] ?? null;
  return { featured, since: now, heldUntil: 0, pointer: false, pointerSpent: false, paused: false };
}

/** True while something holds the stage: a recent pick, the pointer on the stage (unless the control spent it), or the pause control. */
export function rotationHeld(r: Rotation, now: number): boolean {
  return (r.pointer && !r.pointerSpent) || r.paused || now < r.heldUntil;
}

/** The pointer enters or leaves the stage. Leaving re-arms it: the next time it comes back, it holds again. */
export function rotationPointer(r: Rotation, on: boolean): Rotation {
  return on ? (r.pointer ? r : { ...r, pointer: true }) : { ...r, pointer: false, pointerSpent: false };
}

/**
 * One click on the stage's control (ISC-797). While paused or held (by a pick or the pointer) it resumes at once: the
 * pause, the pick's hold and the pointer's hold are all cleared, and the count starts again (Latest may follow the
 * newest run straight away). While running it pauses.
 */
export function rotationControl(r: Rotation, now: number, mode: StageMode = "carousel"): Rotation {
  if (r.paused || rotationHeld(r, now)) {
    return { ...r, paused: false, heldUntil: 0, pointerSpent: r.pointer, since: mode === "latest" ? now - LATEST_MIN_MS : now };
  }
  return { ...r, paused: true, since: now };
}

/** The control's words, always true to the state: paused, held (one click resumes), following the latest run, or the countdown. */
export function rotationLabel(r: Rotation, now: number, mode: StageMode = "carousel"): string {
  if (r.paused) return "Paused · play";
  if (rotationHeld(r, now)) return "Holding · play";
  if (mode === "latest") return "Following latest";
  return `Next in ${Math.max(0, Math.ceil((ROTATE_MS - (now - r.since)) / 1000))}s`;
}

/** The newest tool call a run's view carries, as a time; 0 when it carries none. */
export function newestCallAt(run: Pick<UnifiedRun, "view">): number {
  let best = 0;
  for (const m of run.view?.members ?? []) {
    for (const c of callsOf(m)) {
      const t = Date.parse(c.at);
      if (Number.isFinite(t) && t > best) best = t;
    }
  }
  return best;
}

/** The run that made the most recent tool call, among those whose view has arrived; null when none made any. */
export function latestKey(runs: Array<Pick<UnifiedRun, "track" | "id" | "view">>): string | null {
  let best: string | null = null;
  let at = 0;
  for (const r of runs) {
    const t = newestCallAt(r);
    if (r.view && t > at) {
      at = t;
      best = runKey(r);
    }
  }
  return best;
}

/**
 * One tick of the stage (ISC-781, ISC-795, ISC-798). `ready` names the runs whose view has arrived (every run when not
 * given): the stage only ever turns to one of those, so it never shows a run still loading or one whose view failed.
 * A featured run that is no longer live gives way to the first ready one; a featured run that is not ready gives way
 * to the first ready one unless something holds it. Otherwise, unless something holds the stage: the carousel moves to
 * the next ready run once the current one has had its `ROTATE_MS`; Latest moves to `latest` (the run with the newest
 * call) once the current one has had `LATEST_MIN_MS`. With no other run to go to, the stage stays.
 */
export function rotationTick(r: Rotation, keys: string[], now: number, ready: string[] = keys, mode: StageMode = "carousel", latest: string | null = null): Rotation {
  if (keys.length === 0) return r.featured === null ? r : { ...r, featured: null, since: now };
  const isReady = (k: string) => ready.includes(k);
  const firstReady = keys.find(isReady) ?? null;
  if (!r.featured || !keys.includes(r.featured)) return { ...r, featured: (mode === "latest" && latest && isReady(latest) ? latest : firstReady) ?? keys[0]!, since: now };
  const held = rotationHeld(r, now);
  if (!isReady(r.featured) && !held && firstReady) return { ...r, featured: firstReady, since: now };
  // While held the count stays at its start, so the next run comes a full period after the hold ends.
  if (held) return r.since === now ? r : { ...r, since: now };
  if (mode === "latest") {
    if (latest && latest !== r.featured && keys.includes(latest) && isReady(latest) && now - r.since >= LATEST_MIN_MS) return { ...r, featured: latest, since: now };
    return r;
  }
  if (keys.length === 1 || now - r.since < ROTATE_MS) return r;
  const at = keys.indexOf(r.featured);
  for (let step = 1; step < keys.length; step++) {
    const k = keys[(at + step) % keys.length]!;
    if (isReady(k)) return { ...r, featured: k, since: now };
  }
  return r;
}

/** The stage mode in the address: `&stage=latest`; the carousel, the default, leaves it out. */
export const STAGE_PARAM = "stage";
/** Where a browser remembers the stage mode across visits. */
export const STAGE_MODE_KEY = "pulse.unified.stage";

/** The stage mode to open on: the address's when it names one, else the one this browser remembered, else the carousel. */
export function parseStageMode(search: string, stored: string | null): StageMode {
  const asked = new URLSearchParams(search).get(STAGE_PARAM);
  if (asked === "latest" || asked === "carousel") return asked;
  return stored === "latest" ? "latest" : "carousel";
}

/** The address with the stage mode in it: `stage=latest`, or no `stage` for the carousel; every other parameter kept. */
export function withStageMode(href: string, mode: StageMode): string {
  const url = new URL(href);
  if (mode === "latest") url.searchParams.set(STAGE_PARAM, "latest");
  else url.searchParams.delete(STAGE_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The browser's storage when it has one it lets the page use; null otherwise (private modes, the static render). */
function stageStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : (window.localStorage ?? null);
  } catch {
    return null;
  }
}

/** The stage mode this page opens on, from its address and this browser's memory. */
export function readStageMode(): StageMode {
  if (typeof window === "undefined") return "carousel";
  let stored: string | null = null;
  try {
    stored = stageStorage()?.getItem(STAGE_MODE_KEY) ?? null;
  } catch {
    stored = null;
  }
  return parseStageMode(window.location.search, stored);
}

/** Keep a chosen stage mode: in the address without a navigation, and in this browser for the next visit. */
export function writeStageMode(mode: StageMode): void {
  if (typeof window === "undefined") return;
  window.history.replaceState(window.history.state, "", withStageMode(window.location.href, mode));
  try {
    stageStorage()?.setItem(STAGE_MODE_KEY, mode);
  } catch {
    /* not remembered across visits; the address still carries it */
  }
}

/** A pick features that run and holds it for `PICK_HOLD_MS`. */
export function rotationPick(r: Rotation, key: string, now: number): Rotation {
  return { ...r, featured: key, since: now, heldUntil: now + PICK_HOLD_MS };
}

/**
 * How the strip draws its cards (ISC-782): none for a single run (the stage is the whole picture), a row of small
 * pictures up to seven runs, and past that a wrap of compact chips in a strip held to 180 px.
 */
export type StripMode = "none" | "cards" | "chips";
export const STRIP_CARDS_MAX = 7;
export const STRIP_MAX_PX = 180;

export function stripMode(runs: number): StripMode {
  if (runs <= 1) return "none";
  return runs <= STRIP_CARDS_MAX ? "cards" : "chips";
}

/** A box on the stage, in the stage's own pixels. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The stage's fixed bands: the run's hero band (one row when wide enough, two below), its time ribbon, the gaps. */
export const STAGE_HERO_H = 104;
export const STAGE_HERO_H_2ROW = 172;
export const STAGE_HERO_ONE_ROW_MIN = 1240;
export const STAGE_RIBBON_H = 74;
export const STAGE_PAD = 16;
/** The space between the lead's card and the first row of agents, where their lines run. */
export const STAGE_LINK_GAP = 72;
/** Gaps between agent cards; the row gap carries the lines to later rows and their count pills. */
export const STAGE_GX = 18;
export const STAGE_GY = 34;
/** Rails down each side of the crew, where lines to later rows travel. */
export const STAGE_RAIL = 22;
/** The smallest an agent card is drawn: its name, state, model, current tool and call marks still fit. */
export const STAGE_CARD_MIN_W = 176;
export const STAGE_CARD_MIN_H = 80;
/** The largest: past this a card stops growing and the band centres it. */
export const STAGE_CARD_MAX_W = 520;
export const STAGE_CARD_MAX_H = 900;
/** A crew this small sits beside the lead (a duet), so the lead and every agent take the stage's full height. */
export const STAGE_DUET_MAX = 3;
/**
 * The horizontal gap a duet's lines cross between the lead and its agents: wide enough that a line's count pill
 * ("1 sent · 0 back") clears both cards' edges (Pulse ISA F67, wave 9 round 2; it was 110 and the pill overlapped).
 */
export const STAGE_DUET_GAP = 150;
/** Below this width the stage is one flowing column: hero, ribbon, the lead, then every agent's card. */
export const STAGE_NARROW_BELOW = 900;

export interface StagePlan {
  mode: "wide" | "narrow";
  /** "duet": the lead's card down the left, its few agents stacked on the right; "tree": the lead above a grid of agents. */
  layout: "duet" | "tree";
  hero: Box;
  ribbon: Box;
  lead: Box | null;
  /** One box per crew member drawn, in the order given. */
  cards: Box[];
  /** Agents past what the stage holds; drawn as one summary box when non-zero. */
  more: number;
  moreBox: Box | null;
  /** The crew's area, inside the rails. */
  crew: Box;
}

/** The columns that give one band's `n` cards the most room, and the boxes they make; null when none fits the minimum. */
function fitBand(n: number, area: Box): { cols: number; boxes: Box[] } | null {
  let best: { score: number; cols: number; cw: number; ch: number } | null = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const cw = (area.w - (cols - 1) * STAGE_GX) / cols;
    const ch = (area.h - (rows - 1) * STAGE_GY) / rows;
    if (cw < STAGE_CARD_MIN_W) break;
    if (ch < STAGE_CARD_MIN_H) continue;
    // Cards read best a little taller than wide; empty cells in the last row cost a little.
    const empty = rows * cols - n;
    const score = Math.min(Math.min(cw, STAGE_CARD_MAX_W), Math.min(ch, STAGE_CARD_MAX_H) * 0.95) - empty * 6;
    if (!best || score > best.score) best = { score, cols, cw, ch };
  }
  if (!best) return null;
  const cw = Math.min(best.cw, STAGE_CARD_MAX_W);
  const ch = Math.min(best.ch, STAGE_CARD_MAX_H);
  const rows = Math.ceil(n / best.cols);
  const gridW = best.cols * cw + (best.cols - 1) * STAGE_GX;
  const gridH = rows * ch + (rows - 1) * STAGE_GY;
  const x0 = area.x + (area.w - gridW) / 2;
  const y0 = area.y + (area.h - gridH) / 2;
  const boxes: Box[] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / best.cols);
    const inRow = r === rows - 1 ? n - r * best.cols : best.cols;
    // A short last row is centred under the others.
    const rowX = x0 + ((best.cols - inRow) * (cw + STAGE_GX)) / 2;
    const c = i - r * best.cols;
    boxes.push({ x: Math.round(rowX + c * (cw + STAGE_GX)), y: Math.round(y0 + r * (ch + STAGE_GY)), w: Math.floor(cw), h: Math.floor(ch) });
  }
  return { cols: best.cols, boxes };
}

/** The most cards one band holds at the minimum size, for a crew too big to draw whole. */
function capacity(area: Box): { cols: number; rows: number } {
  return {
    cols: Math.max(1, Math.floor((area.w + STAGE_GX) / (STAGE_CARD_MIN_W + STAGE_GX))),
    rows: Math.max(1, Math.floor((area.h + STAGE_GY) / (STAGE_CARD_MIN_H + STAGE_GY))),
  };
}

/**
 * The featured run's stage, `w` by `h` pixels (ISC-780, ISC-784, ISC-785). Wide: the hero band and the time ribbon
 * across the top, the lead's card centred under them, and the crew's cards filling the rest, sized to the room they
 * have: two agents get two big cards, eighteen a dense grid. With six or more agents of whom some are working, the
 * working ones take a band of their own above the rest, with bigger cards. A crew larger than the stage holds at the
 * minimum size keeps its first cards (working first) and draws the rest as one summary box. Narrow: one column.
 * `crew` is in stage order (stageOrder), so the working agents come first.
 */
export function planStage(crew: Array<{ state: MemberWire["state"] }>, hasLead: boolean, w: number, h: number): StagePlan {
  const first = layoutStage(crew, hasLead, w, h, STAGE_RIBBON_H);
  if (first.mode === "narrow") return first;
  // Height the cards cannot use (they stop growing at their largest) goes to the time ribbon, up to a limit.
  const bottom = Math.max(...[first.lead, ...first.cards, first.moreBox].filter((b): b is Box => !!b).map((b) => b.y + b.h));
  const spare = h - STAGE_PAD - bottom;
  if (spare < 40) return first;
  return layoutStage(crew, hasLead, w, h, STAGE_RIBBON_H + Math.min(STAGE_RIBBON_GROW, spare));
}

/** How much the time ribbon may grow into height the cards leave. */
export const STAGE_RIBBON_GROW = 220;

function layoutStage(crew: Array<{ state: MemberWire["state"] }>, hasLead: boolean, w: number, h: number, ribbonH: number): StagePlan {
  const heroH = w >= STAGE_HERO_ONE_ROW_MIN ? STAGE_HERO_H : STAGE_HERO_H_2ROW;
  const hero: Box = { x: 0, y: 0, w, h: heroH };
  const ribbon: Box = { x: 0, y: heroH, w, h: ribbonH };
  if (w < STAGE_NARROW_BELOW) {
    return { mode: "narrow", layout: "tree", hero, ribbon, lead: null, cards: [], more: 0, moreBox: null, crew: { x: 0, y: 0, w, h: 0 } };
  }
  const top = heroH + ribbonH + STAGE_PAD;
  const area: Box = { x: STAGE_PAD, y: top, w: w - 2 * STAGE_PAD, h: Math.max(STAGE_CARD_MIN_H * 2, h - top - STAGE_PAD) };
  if (crew.length === 0) {
    const lw = Math.min(960, area.w);
    return { mode: "wide", layout: "tree", hero, ribbon, lead: hasLead ? { x: Math.round(area.x + (area.w - lw) / 2), y: area.y, w: lw, h: Math.min(area.h, STAGE_CARD_MAX_H) } : null, cards: [], more: 0, moreBox: null, crew: area };
  }
  if (hasLead && crew.length <= STAGE_DUET_MAX) {
    // A duet: the lead down the left, its agents stacked on the right, everyone the stage's full height between them.
    const leadW = Math.round(Math.max(STAGE_CARD_MIN_W, Math.min(560, area.w * 0.4)));
    const colX = area.x + leadW + STAGE_DUET_GAP;
    const colW = area.x + area.w - colX;
    const n = crew.length;
    const ch = Math.floor((area.h - (n - 1) * STAGE_GY) / n);
    const stackH = n * ch + (n - 1) * STAGE_GY;
    const cards = crew.map((_, i) => ({ x: colX, y: area.y + i * (ch + STAGE_GY), w: colW, h: ch }));
    return { mode: "wide", layout: "duet", hero, ribbon, lead: { x: area.x, y: area.y, w: leadW, h: Math.max(stackH, Math.min(area.h, STAGE_CARD_MAX_H)) }, cards, more: 0, moreBox: null, crew: { x: colX, y: area.y, w: colW, h: stackH } };
  }
  // A small crew leaves the lead a big card; a large one gives the room to the crew and keeps the lead compact.
  const leadH = !hasLead ? 0 : crew.length <= 6 ? Math.round(Math.min(250, Math.max(168, area.h * 0.3))) : Math.round(Math.min(168, Math.max(96, area.h * 0.17)));
  const leadW = Math.round(Math.min(640, Math.max(STAGE_CARD_MIN_W, area.w * 0.46)));
  const lead = hasLead ? { x: Math.round(area.x + (area.w - leadW) / 2), y: area.y, w: leadW, h: leadH } : null;
  const crewTop = area.y + (hasLead ? leadH + STAGE_LINK_GAP : 0);
  const crewBox: Box = { x: area.x + STAGE_RAIL, y: crewTop, w: area.w - 2 * STAGE_RAIL, h: area.y + area.h - crewTop };

  const n = crew.length;
  const working = crew.filter((m) => m.state === "working").length;
  // Working agents get their own band of bigger cards when the crew is big enough for size to tell them apart.
  if (n >= 6 && working > 0 && working < n) {
    const share = Math.min(0.62, Math.max(0.4, 0.34 + (working / n) * 0.5));
    // The rest's band keeps at least the height its cards need at the minimum size; the working band takes what is left.
    const perRow = Math.max(1, Math.floor((crewBox.w + STAGE_GX) / (STAGE_CARD_MIN_W + STAGE_GX)));
    const rowsB = Math.ceil((n - working) / perRow);
    const needB = rowsB * STAGE_CARD_MIN_H + (rowsB - 1) * STAGE_GY;
    const hA = Math.floor(Math.min((crewBox.h - STAGE_GY) * share, crewBox.h - STAGE_GY - needB));
    const bandA: Box = { ...crewBox, h: hA };
    const bandB: Box = { ...crewBox, y: crewBox.y + hA + STAGE_GY, h: crewBox.h - hA - STAGE_GY };
    const a = hA >= STAGE_CARD_MIN_H ? fitBand(working, bandA) : null;
    const b = a ? fitBand(n - working, bandB) : null;
    if (a && b) return { mode: "wide", layout: "tree", hero, ribbon, lead, cards: [...a.boxes, ...b.boxes], more: 0, moreBox: null, crew: crewBox };
  }
  const all = fitBand(n, crewBox);
  if (all) return { mode: "wide", layout: "tree", hero, ribbon, lead, cards: all.boxes, more: 0, moreBox: null, crew: crewBox };
  // Too many for the minimum size: the first cards, then one box for the rest.
  const cap = capacity(crewBox);
  const room = cap.cols * cap.rows;
  const grid = fitBand(room, crewBox) ?? { cols: cap.cols, boxes: [] };
  const drawn = Math.max(0, room - 1);
  return { mode: "wide", layout: "tree", hero, ribbon, lead, cards: grid.boxes.slice(0, drawn), more: n - drawn, moreBox: grid.boxes[drawn] ?? null, crew: crewBox };
}

/** The featured run's crew in stage order: working first, then stalled, idle, not started and done, spawn order within. */
export function stageOrder<M extends Pick<MemberWire, "role" | "state">>(members: M[]): M[] {
  const rank = (m: M) => (m.state === "working" ? 0 : m.state === "stalled" ? 1 : m.state === "idle" ? 2 : m.state === "not-started" ? 3 : 4);
  return members.filter((m) => m.role !== "lead").map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map((x) => x.m);
}

/* ── the overview's pictures ── */

/** A run's tool calls in each of the last `spans` spans of `spanMs`, oldest first, from every member's newest calls. */
export function callsPerSpan(run: Pick<UnifiedRun, "view">, now: number, spans: number, spanMs: number): number[] {
  const out = Array.from({ length: spans }, () => 0);
  for (const m of run.view?.members ?? []) {
    for (const c of callsOf(m)) {
      const ago = now - Date.parse(c.at);
      if (Number.isFinite(ago) && ago >= 0 && ago < spans * spanMs) out[spans - 1 - Math.floor(ago / spanMs)] += 1;
    }
  }
  return out;
}

/* ── the one clock ── */

const MIN = 60_000;

export type Zoom = "all" | "1h" | "10m";

export const ZOOMS: Array<{ id: Zoom; label: string }> = [
  { id: "all", label: "All live work" },
  { id: "1h", label: "Last hour" },
  { id: "10m", label: "Last 10 min" },
];

/** The clock: from `t0` to now (`t1`). A long window folds its past: before `hinge` the time is pressed into the first `hingeX` percent. */
export interface ClockWindow {
  t0: number;
  t1: number;
  hinge: number | null;
  hingeX: number;
}

/** A window longer than this folds everything before the last hour into its left part, so recent work keeps its room. */
export const FOLD_AFTER_MS = 90 * MIN;
/** The recent part of a folded window, and the share of the width the earlier part keeps. */
export const RECENT_MS = 60 * MIN;
export const FOLD_X = 26;

/**
 * The window every lane is drawn against (ISC-770). "all" runs from the earliest start of any live run, on either
 * track, to now, so every run fits whole; past ninety minutes its earlier part is folded, so a session started
 * yesterday and a run started ten minutes ago both read on the one axis. The others are the last hour or ten minutes.
 * Never under five minutes.
 */
export function clockWindow(runs: Array<Pick<UnifiedRun, "started">>, now: number, zoom: Zoom = "all"): ClockWindow {
  if (zoom === "1h") return { t0: now - 60 * MIN, t1: now, hinge: null, hingeX: 0 };
  if (zoom === "10m") return { t0: now - 10 * MIN, t1: now, hinge: null, hingeX: 0 };
  const starts = runs.map((r) => Date.parse(r.started)).filter(Number.isFinite);
  const first = starts.length ? Math.min(...starts) : now - 10 * MIN;
  const t0 = Math.min(first, now - 5 * MIN);
  return now - t0 > FOLD_AFTER_MS ? { t0, t1: now, hinge: now - RECENT_MS, hingeX: FOLD_X } : { t0, t1: now, hinge: null, hingeX: 0 };
}

/** Where a time sits on the clock, 0 to 100, clamped; on a folded clock the part before the hinge is pressed left. */
export function clockX(t: number, w: Pick<ClockWindow, "t0" | "t1"> & Partial<Pick<ClockWindow, "hinge" | "hingeX">>): number {
  const clamp = (v: number) => Math.min(100, Math.max(0, v));
  if (w.hinge != null && w.hingeX != null) {
    if (t < w.hinge) return clamp(((t - w.t0) / Math.max(1, w.hinge - w.t0)) * w.hingeX);
    return clamp(w.hingeX + ((t - w.hinge) / Math.max(1, w.t1 - w.hinge)) * (100 - w.hingeX));
  }
  return clamp(((t - w.t0) / Math.max(1, w.t1 - w.t0)) * 100);
}

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * MIN);

function stepTicks(a: number, b: number, max: number): number[] {
  const step = STEPS.find((s) => (b - a) / s <= max) ?? STEPS[STEPS.length - 1];
  const out: number[] = [];
  for (let t = Math.ceil(a / step) * step; t <= b; t += step) out.push(t);
  return out;
}

/**
 * The clock's ticks: round times a step apart, each with its place on the clock. A folded clock ticks each part on
 * its own step (a few over the folded past, more over the last hour) and keeps the hinge itself as a tick.
 */
export function clockTicks(w: ClockWindow, max = 6): Array<{ t: number; x: number; hinge?: boolean }> {
  if (w.hinge == null) return stepTicks(w.t0, w.t1, max).map((t) => ({ t, x: clockX(t, w) }));
  const past = stepTicks(w.t0, w.hinge, 2).map((t) => ({ t, x: clockX(t, w) })).filter((k) => w.hingeX - k.x > 8);
  const recent = stepTicks(w.hinge, w.t1, max).map((t) => ({ t, x: clockX(t, w) })).filter((k) => k.x - w.hingeX > 6);
  return [...past, { t: w.hinge, x: w.hingeX, hinge: true }, ...recent];
}

/** A member's time at work: from when it started (else the run's start) to now while working, else to when it last wrote. */
export function memberSpan(m: Pick<MemberWire, "started" | "lastActive" | "state">, runStarted: string, now: number): { a: number; b: number } {
  const a = Date.parse(m.started ?? runStarted);
  const start = Number.isFinite(a) ? a : Date.parse(runStarted);
  const last = Date.parse(m.lastActive ?? "");
  const b = m.state === "working" || m.state === "stalled" ? now : Number.isFinite(last) ? last : start;
  return { a: start, b: Math.max(start, b) };
}

/** The time at a place on the clock: clockX's inverse. */
export function timeAt(x: number, w: ClockWindow): number {
  if (w.hinge != null) {
    if (x < w.hingeX) return w.t0 + (x / w.hingeX) * (w.hinge - w.t0);
    return w.hinge + ((x - w.hingeX) / (100 - w.hingeX)) * (w.t1 - w.hinge);
  }
  return w.t0 + (x / 100) * (w.t1 - w.t0);
}

/**
 * How many agents were at work across the clock, per track: `buckets` samples, each counting the members whose span
 * covers its moment, spread evenly along the clock's width. The ribbon over the lanes stacks the two.
 */
export function concurrency(runs: Array<Pick<UnifiedRun, "track" | "started" | "view">>, w: ClockWindow, now: number, buckets = 120): Array<{ t: number; native: number; team: number }> {
  const spans = runs.flatMap((r) => (r.view?.members ?? []).map((m) => ({ track: r.track, ...memberSpan(m, r.started, now) })));
  return Array.from({ length: buckets + 1 }, (_, i) => {
    const t = timeAt((i / buckets) * 100, w);
    let native = 0;
    let team = 0;
    for (const s of spans) {
      if (s.a <= t && t <= s.b) {
        if (s.track === "native") native += 1;
        else team += 1;
      }
    }
    return { t, native, team };
  });
}
