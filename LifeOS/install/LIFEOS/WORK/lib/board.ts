/**
 * Board derivations for the /work page (Work ISA ISC-36..43, 62, 78..80). Pure functions over the core library's cards
 * and the Replay `work-board` rows, plus the thin route handlers Pulse mounts. Pulse never touches GitHub itself: every
 * read goes through listBoard and every write through moveCard in lib/work.ts (ISC-43).
 *
 * @version 1.0.0.0
 */
import { BOARD_LABEL, createCard, listBoard, moveCard, showCard, WorkRefusal, STATUSES, type Card, type Status, type WorkCtx } from "./work";

export interface BoardRowLite {
  ts: string;
  session?: string;
  data: unknown;
}

export const COLUMNS = [
  { key: "triage", label: "Triage", statuses: ["needs-triage"] },
  { key: "queued", label: "Queued", statuses: ["queued"] },
  { key: "ready", label: "Ready", statuses: ["ready"] },
  { key: "running", label: "Running", statuses: ["in-progress"] },
  { key: "review", label: "Review", statuses: ["in-review"] },
  { key: "blocked", label: "Blocked", statuses: ["blocked", "needs-human"] },
  { key: "done", label: "Done", statuses: ["done"] },
] as const satisfies readonly { key: string; label: string; statuses: readonly Status[] }[];
export type ColumnKey = (typeof COLUMNS)[number]["key"];

/** The status a card dropped on a column gets. Blocked has no drop target: blocking needs a kind and a reason. */
export const COLUMN_TARGET: Record<ColumnKey, Status> = {
  triage: "needs-triage", queued: "queued", ready: "ready", running: "in-progress", review: "in-review", blocked: "blocked", done: "done",
};

export function columnOf(status: Status | null): ColumnKey {
  const hit = COLUMNS.find((c) => (c.statuses as readonly string[]).includes(status ?? "needs-triage"));
  return (hit ?? COLUMNS[0]).key;
}

interface D { card?: number; move?: string; actor?: string; origin?: string; session?: string; from?: string | null; to?: string; kind?: string; child?: number }
const d = (r: BoardRowLite): D => (r.data && typeof r.data === "object" ? (r.data as D) : {});

// ── age ─────────────────────────────────────────────────────────────────────

export function ageLabel(updatedAt: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(updatedAt));
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return `${Math.floor(ms / 60_000)}m`;
  if (h < 24) return `${h}h`;
  const days = Math.floor(h / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

export function durationLabel(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// ── history (ISC-39) ────────────────────────────────────────────────────────

export interface Run { agent: string; session: string; start: string; end: string | null; durationMs: number | null; duration: string; outcome: string }

/** A run starts when the card moves to in-progress and ends at the card's next status change or completion. */
export function runHistory(rows: BoardRowLite[], card: number, now: number = Date.now()): Run[] {
  const mine = rows.filter((r) => d(r).card === card).sort((a, b) => a.ts.localeCompare(b.ts));
  const runs: Run[] = [];
  let open: Run | null = null;
  const close = (r: Run, ts: string | null, outcome: string) => {
    r.end = ts;
    const to = ts ? Date.parse(ts) : now;
    r.durationMs = Math.max(0, to - Date.parse(r.start));
    r.duration = durationLabel(r.durationMs);
    r.outcome = outcome;
  };
  for (const r of mine) {
    const x = d(r);
    const statusChange = x.move === "move" || x.move === "block" || x.move === "complete";
    if (!statusChange || !x.to) continue;
    if (open && x.to !== "in-progress") {
      const outcome = x.move === "complete" ? "done" : x.to === "in-review" ? "review" : x.to === "blocked" || x.to === "needs-human" ? `blocked${x.kind ? ` (${x.kind})` : ""}` : `returned to ${x.to}`;
      close(open, r.ts, outcome);
      runs.push(open);
      open = null;
    } else if (!open && x.to === "in-progress") {
      open = { agent: x.actor ?? "", session: x.session || r.session || "", start: r.ts, end: null, durationMs: null, duration: "", outcome: "running" };
    }
  }
  if (open) { close(open, null, "running"); runs.push(open); }
  return runs;
}

// ── links between cards and /agents sessions (ISC-40, ISC-78) ───────────────

export interface SessionLinks {
  /** session id -> the card that session was started for (latest worker row wins). */
  sessionToCard: Record<string, number>;
  /** card number -> the session working it, only while the card has a run still open. */
  runningSession: Record<number, string>;
}

export function sessionLinks(rows: BoardRowLite[]): SessionLinks {
  const sessionToCard: Record<string, number> = {};
  const sorted = [...rows].sort((a, b) => a.ts.localeCompare(b.ts));
  for (const r of sorted) {
    const x = d(r);
    const s = x.session || r.session;
    if (x.origin === "worker" && s && typeof x.card === "number") sessionToCard[s] = x.card;
  }
  const runningSession: Record<number, string> = {};
  const cards = new Set(sorted.map((r) => d(r).card).filter((c): c is number => typeof c === "number"));
  for (const c of cards) {
    const last = runHistory(sorted, c).at(-1);
    if (last && last.outcome === "running" && last.session) runningSession[c] = last.session;
  }
  return { sessionToCard, runningSession };
}

// ── card views, filter, columns (ISC-36, 38, 41, 79) ────────────────────────

export interface CardView {
  number: number; title: string; url: string; status: Status | null; column: ColumnKey;
  agent: string | null; children: string | null; childrenDone: boolean; blockReason: string | null;
  age: string; dispatchable: boolean; session: string | null; parent: number | null; labels: string[];
}

export function parentMap(rows: BoardRowLite[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of [...rows].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const x = d(r);
    if (x.move === "link" && typeof x.card === "number" && typeof x.child === "number") m.set(x.child, x.card);
  }
  return m;
}

/** Default filter: cards made for the board or handed to the DA, plus every ancestor of one. `showAll` keeps every card. */
export function filterCards(cards: Card[], rows: BoardRowLite[], showAll: boolean): Card[] {
  if (showAll) return cards;
  const keep = new Set<number>();
  const parents = parentMap(rows);
  for (const c of cards) {
    if (!c.dispatchable && !c.labels.includes(BOARD_LABEL)) continue;
    let n: number | undefined = c.number;
    for (let hops = 0; n !== undefined && !keep.has(n) && hops < 10; hops++) { keep.add(n); n = parents.get(n); }
  }
  return cards.filter((c) => keep.has(c.number));
}

export function toView(c: Card, rows: BoardRowLite[], links: SessionLinks, parents: Map<number, number>, now: number): CardView {
  const blocked = c.status === "blocked" || c.status === "needs-human";
  const lastWorker = [...rows].filter((r) => d(r).card === c.number && d(r).origin === "worker").sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
  return {
    number: c.number, title: c.title, url: c.url, status: c.status, column: columnOf(c.status),
    agent: c.assignees[0] ?? (lastWorker ? d(lastWorker).actor ?? null : null),
    children: c.children ? `${c.children.completed}/${c.children.total}` : null,
    childrenDone: !!c.children && c.children.completed === c.children.total,
    blockReason: blocked ? (c.blockedKind ?? c.status) : null,
    age: ageLabel(c.updatedAt, now), dispatchable: c.dispatchable,
    session: c.status === "in-progress" ? links.runningSession[c.number] ?? null : null,
    parent: parents.get(c.number) ?? null,
    labels: c.labels.filter((l) => !l.startsWith("Status:") && !l.startsWith("Blocked:")),
  };
}

export interface BoardView {
  columns: { key: ColumnKey; label: string; cards: CardView[] }[];
  total: number; shown: number; showAll: boolean;
}

export function buildBoard(cards: Card[], rows: BoardRowLite[], opts: { showAll?: boolean; now?: number } = {}): BoardView {
  const now = opts.now ?? Date.now();
  const showAll = !!opts.showAll;
  const links = sessionLinks(rows);
  const parents = parentMap(rows);
  const kept = filterCards(cards, rows, showAll);
  const views = kept.map((c) => toView(c, rows, links, parents, now)).sort((a, b) => a.number - b.number);
  return {
    columns: COLUMNS.map((col) => ({ key: col.key, label: col.label, cards: views.filter((v) => v.column === col.key) })),
    total: cards.length, shown: kept.length, showAll,
  };
}

// ── route handlers Pulse mounts ─────────────────────────────────────────────

export type RowReader = () => BoardRowLite[];

export interface BoardCache { at: number; open: Card[]; closed: Card[] }
/** The board cache Pulse holds: the last load, the load in flight, and a generation that a write bumps so a load begun before it never lands. */
export interface BoardCacheBox { value?: BoardCache; inflight?: Promise<BoardCache>; gen?: number }
const OPEN_TTL_MS = 45_000;

async function loadBoard(ctx: WorkCtx, now: number): Promise<BoardCache> {
  const cards = await listBoard(ctx, { state: "open" });
  const seen = new Set(cards.map((c) => c.number));
  const closed: Card[] = [];
  for (const label of [BOARD_LABEL, ctx.dispatchLabel]) {
    for (const i of await ctx.gh.listRecentClosed(label, 30)) {
      if (seen.has(i.number)) continue;
      seen.add(i.number);
      closed.push((await listBoard(ctx, { state: "closed", issues: [i] }))[0]!);
    }
  }
  return { at: now, open: cards, closed };
}

/** One load in flight at a time; its result lands only if no write invalidated the box meanwhile. */
export function refreshBoard(ctx: WorkCtx, box: BoardCacheBox, now = Date.now()): Promise<BoardCache> {
  if (box.inflight) return box.inflight;
  const gen = box.gen ?? 0;
  const p = loadBoard(ctx, now)
    .then((v) => { if ((box.gen ?? 0) === gen) box.value = v; return v; })
    .finally(() => { if (box.inflight === p) box.inflight = undefined; });
  box.inflight = p;
  return p;
}

/** After a move or create: drop the cached board and any load begun before the write, so the next read shows the write. */
export function invalidateBoard(box: BoardCacheBox): void {
  box.value = undefined;
  box.inflight = undefined;
  box.gen = (box.gen ?? 0) + 1;
}

/**
 * Board read (ISC-95): with a cache, any cached board answers at once and a stale one refreshes in the background;
 * only an empty cache (first load, or right after a write) waits on GitHub.
 */
export async function boardResponse(ctx: WorkCtx, read: RowReader, showAll: boolean, opts: { cache?: BoardCacheBox; now?: number } = {}): Promise<BoardView & { repo: string }> {
  const now = opts.now ?? Date.now();
  let v: BoardCache;
  if (!opts.cache) v = await loadBoard(ctx, now);
  else if (!opts.cache.value) v = await refreshBoard(ctx, opts.cache, now);
  else {
    v = opts.cache.value;
    if (now - v.at >= OPEN_TTL_MS) refreshBoard(ctx, opts.cache, now).catch((err) => console.error(`[work] board refresh failed: ${err}`));
  }
  return { ...buildBoard([...v.open, ...v.closed], read(), { showAll }), repo: ctx.repo };
}

export async function cardResponse(ctx: WorkCtx, read: RowReader, n: number) {
  const card = await showCard(ctx, n);
  return { number: n, title: card.title, url: card.url, status: card.status, body: card.body, history: runHistory(read(), n) };
}

/** Board create (ISC-94): a rough task dropped on the board becomes a Triage card through createCard, never handed over. */
export async function createResponse(ctx: WorkCtx, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const b = (body && typeof body === "object" ? body : {}) as { title?: unknown; body?: unknown };
  const title = typeof b.title === "string" ? b.title.trim().slice(0, 200) : "";
  const text = typeof b.body === "string" ? b.body.slice(0, 8000) : "";
  if (!title) return { status: 400, json: { ok: false, error: "a card needs a title" } };
  try {
    const r = await createCard(ctx, { title, body: text });
    return { status: 201, json: { ok: true, ...r } };
  } catch (e) {
    if (e instanceof WorkRefusal) return { status: 409, json: { ok: false, error: e.message } };
    throw e;
  }
}

export async function moveResponse(ctx: WorkCtx, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const b = (body && typeof body === "object" ? body : {}) as { card?: unknown; to?: unknown };
  const n = Number(b.card);
  const to = typeof b.to === "string" ? b.to : "";
  if (!Number.isInteger(n) || n <= 0 || !(STATUSES as readonly string[]).includes(to)) {
    return { status: 400, json: { ok: false, error: "move needs a positive card number and a known status" } };
  }
  try {
    const r = await moveCard(ctx, n, to as Status);
    return { status: 200, json: { ok: true, ...r } };
  } catch (e) {
    if (e instanceof WorkRefusal) return { status: 409, json: { ok: false, error: e.message } };
    throw e;
  }
}
