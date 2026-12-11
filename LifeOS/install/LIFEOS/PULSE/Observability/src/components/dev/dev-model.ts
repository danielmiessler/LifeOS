/**
 * The Development tab's list contract and how it maps onto the page's one selection (Pulse ISA F26).
 *
 * `GET /api/dev` lists regular sessions doing work, live first then newest first. Each summary carries `rows`: the
 * Work board row keys of that session, so a `run:<row>` selection made anywhere on /agents names the same session
 * here, and a pick here writes `run:<rows[0]>` so the band above shows it. Pure: no React, no fetch.
 */

import { parseFocus, type AgentsSelection } from "@/lib/agents-selection";
import { criteriaOf, defaultRun, runRecency, type RunSummary } from "@/components/teams/model";

/** A session id is a UUID; nothing else reaches a URL (Pulse ISA ISC-592 on the page side). */
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isSessionId(id: string): boolean {
  return SESSION_UUID.test(id);
}

/** One row of the Development tab's session picker. */
export interface DevRunSummary extends RunSummary {
  live: boolean;
  /** Every agent the session spawned. */
  agents: number;
  /** Work board row keys of this session, the ids a `run:` selection carries. */
  rows: string[];
  /** When the session last wrote anything (its own transcript or an agent's); null until the server sends it. */
  lastActive: string | null;
  /** Every ISA the session worked on, one per Work board row, the default row first (ISC-607). */
  isas: DevIsa[];
}

/** One ISA a session worked on: the Work board row that climbs it, its title, its path. */
export interface DevIsa {
  row: string;
  title: string;
  isa: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Read `isas` from a list summary; entries without a row key or a title are dropped. */
function isasOf(v: unknown): DevIsa[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) =>
    isRecord(x) && typeof x.row === "string" && x.row && typeof x.title === "string" && x.title.trim()
      ? [{ row: x.row, title: x.title, isa: typeof x.isa === "string" ? x.isa : null }]
      : [],
  );
}

/**
 * The picker's entries with the session on screen named by the ISA it shows. The list describes a session by its
 * default row (`rows[0]`); when another row is selected, that session's entry takes the selected ISA's title and
 * drops the default row's count, so it never pairs one ISA's name with another's numbers (ISC-606, ISC-607).
 */
export function pickerRunsFor<R extends Pick<DevRunSummary, "id" | "rows" | "isas" | "title" | "criteria">>(list: R[], sessionId: string | null, row: string | null): R[] {
  return list.map((r) => {
    if (r.id !== sessionId || !row || row === r.rows[0]) return r;
    const isa = r.isas.find((i) => i.row === row);
    return isa ? { ...r, title: isa.title, criteria: null } : r;
  });
}

/**
 * The picker's order (ISC-608): sessions that spawned agents first, then the rest; within each part the most
 * recently active first, so the list reads in time order before and after its "Show all". The tab's default
 * session is the first of this order.
 */
export function orderDevRuns<R extends Pick<DevRunSummary, "agents" | "lastActive" | "ended" | "started">>(list: R[]): R[] {
  const byRecent = (a: R, b: R) => runRecency(b) - runRecency(a);
  return [...list.filter((r) => r.agents > 0).sort(byRecent), ...list.filter((r) => r.agents <= 0).sort(byRecent)];
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Read `{ runs: [...] }` (or a bare array) from `/api/dev`. Items without a UUID id are dropped. Order is the
 * server's (live first, then newest first); the list is never re-sorted here.
 */
export function parseDevList(body: unknown): DevRunSummary[] {
  const raw: unknown[] = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.runs) ? body.runs : [];
  const out: DevRunSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || !isSessionId(item.id)) continue;
    const members = Array.isArray(item.members) ? item.members.filter(isRecord) : [];
    const ended = typeof item.ended === "string" ? item.ended : null;
    out.push({
      id: item.id,
      title: typeof item.title === "string" && item.title.trim() ? item.title : "Untitled session",
      ask: typeof item.ask === "string" ? item.ask : "",
      started: typeof item.started === "string" ? item.started : "",
      ended,
      live: typeof item.live === "boolean" ? item.live : ended === null,
      members: null,
      messages: num(item.messages),
      criteria: criteriaOf(item.criteria),
      lastActive: typeof item.lastActive === "string" && item.lastActive ? item.lastActive : null,
      isas: isasOf(item.isas),
      colors: members.flatMap((m) => (typeof m.color === "string" ? [m.color] : [])),
      agents: num(item.agents) ?? Math.max(0, members.length - 1),
      rows: Array.isArray(item.rows) ? item.rows.filter((r): r is string => typeof r === "string" && r.length > 0) : [],
    });
  }
  return out;
}

/** True when this selection names this session: one of its Work board rows, or the session id itself. */
export function selectsDevRun(sel: AgentsSelection | null, run: Pick<DevRunSummary, "id" | "rows">): boolean {
  return sel?.kind === "run" && (run.rows.includes(sel.id) || run.id === sel.id);
}

/**
 * The session the Development tab shows: the one the page's selection names, else the first live session of the
 * list (ISC-742), else the first listed while none is live, else none while the list is empty.
 */
export function resolveDevRun<R extends Pick<DevRunSummary, "id" | "rows" | "ended" | "live">>(list: R[], sel: AgentsSelection | null): R | null {
  return list.find((r) => selectsDevRun(sel, r)) ?? defaultRun(list);
}

/**
 * The Work board row whose ISA and title the session's view is read for (ISC-599). One session can carry several
 * rows (one per ISA it climbed); the band above draws the selected row, so the view must be read for that same row.
 * The selected row when it is one of this session's rows; otherwise the default row (`rows[0]`), the one the tab is
 * about to select, so the view is read once and not again a moment later. Null when the session has no row.
 */
export function devViewRow(run: Pick<DevRunSummary, "id" | "rows">, sel: AgentsSelection | null): string | null {
  if (sel?.kind === "run" && run.rows.includes(sel.id)) return sel.id;
  return run.rows[0] ?? null;
}

/**
 * The selection a pick writes: `run:<first Work board row>`, so the band above shows the same session. A session
 * with no row on the Work board falls back to its own id, which the selection grammar accepts too.
 */
export function devSelection(run: Pick<DevRunSummary, "id" | "rows">): AgentsSelection {
  for (const id of [...run.rows, run.id]) {
    const sel = parseFocus(`run:${id}`);
    if (sel) return sel;
  }
  throw new Error(`No selectable id for session ${run.id}`);
}
