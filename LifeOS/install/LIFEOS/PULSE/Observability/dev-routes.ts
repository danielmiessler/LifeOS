/**
 * Development tab routes for Pulse (Pulse ISA F26, ISC-588 to ISC-592): regular (Native track) sessions drawn the way
 * the Team Development tab draws a team run.
 *
 *   GET /api/dev               → { runs: DevRunSummary[] }   live first, then newest first
 *   GET /api/dev/<sessionUUID> → TeamView                    that session, projected by DevRecord.viewSession
 *       ?row=<key>             one of the session's registry rows gives the ISA and title (run.row); default rows[0]
 *   any other method           → 405 (read-only, ISC-591)
 *
 * On an install where no work session has ever run (`neverSetUp`, the work registry was never written), the list adds
 * `configured: false` and its reason beside its empty rows (Pulse ISA F67): the dashboard lays the shipped sample over
 * that answer, never the daemon. A registry that exists with no session in it is set up and quiet, and says nothing.
 *
 * Nothing is projected here: this module gathers the facts a transcript cannot give (title, ISA, liveness, registry
 * rows) from the work registry rows /api/algorithm serves, finds each session's transcript, leaves out every session
 * that leads a team run (ISC-590), and hands the rest to LIFEOS/TOOLS/lib/DevRecord.ts. A session id from the URL
 * reaches the filesystem only when it is a UUID (ISC-592). Nothing here writes.
 *
 * Both routes answer from saved copies (lib/saved-copy.ts, Pulse ISA F54 ISC-1098): a poll reads stored bytes and never
 * waits on a transcript read; the copy is built through the code above, in this thread, behind a stale answer.
 *
 * Called from handleObservabilityRequest in observability.ts, which passes the registry rows.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TeamError, RUN_ID, findTranscript, teamsRoot, type TeamOpts } from "../../TOOLS/lib/TeamRecord";
import { SESSION_ID, listSessions, viewSession, type DevOpts, type SessionInput } from "../../TOOLS/lib/DevRecord";
import { SavedCopies } from "../lib/saved-copy";

/** One work-registry row as /api/algorithm serves it. Several rows can share one session. */
export interface DevRegistryRow {
  /** The registry key (work.json slug). */
  key: string;
  sessionUUID: string;
  /** Absolute ISA path, or null when the row has none. */
  isa: string | null;
  title: string;
  /** Last activity, epoch ms: the newest row of a session gives its ISA and title. */
  updatedAt: number;
  /** /api/algorithm's own notion of active. */
  active: boolean;
}

export interface DevRouteOpts {
  /** The registry rows; observability.ts passes the reader /api/algorithm uses. */
  registry: () => DevRegistryRow[];
  /** True when no work session has ever run here (no work registry was ever written). Default: never. */
  neverSetUp?: () => boolean;
  /** Where session transcripts live. Default: ~/.claude/projects. */
  projectsDir?: string;
  /** Where team runs live, to leave their lead sessions out. Default: TeamRecord's teams root. */
  teams?: TeamOpts;
  dev?: DevOpts;
  /** Default: the live store. A test passes its own, so copies never leak between tests. */
  copies?: SavedCopies;
}

/** The one store the live routes answer from; the same windows as the team routes. */
export const devCopies = new SavedCopies({
  freshMs: 5_000,
  idleMs: 30_000,
  maxKeys: 64,
  maxAgeMs: 120_000,
  onError: (key, error) => console.error(`[dev] rebuilding ${key} failed, serving the last good copy: ${error instanceof Error ? error.stack ?? error.message : error}`),
});

const HEADERS = { "Cache-Control": "no-store" };
const CLAUDE_ROOT = resolve(import.meta.dir, "../../..");
/** How long a session with no transcript anywhere is not looked for again. */
const MISS_TTL_MS = 60_000;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });

/** Why the list is empty on an install where no work session has ever run. */
export const DEV_UNSET_REASON = "No work session has run yet. Your sessions and the agents they spawn appear here once you start working with your assistant.";
const fail = (status: number, error: string) => json({ error }, status);

export async function handleDevRequest(req: Request, opts: DevRouteOpts): Promise<Response | null> {
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "dev", ...]
  if (parts[0] !== "api" || parts[1] !== "dev") return null;
  if (req.method.toUpperCase() !== "GET") return fail(405, "the dev routes are read-only");

  const copies = opts.copies ?? devCopies;
  // Two registries or two transcript folders never share a copy.
  const scope = `dev|${opts.projectsDir ?? ""}|`;
  try {
    if (parts.length === 2) {
      return await copies.serve(`${scope}list`, () => JSON.stringify({
        runs: listSessions(gather(opts).sessions.map((s) => s.input), opts.dev),
        ...(opts.neverSetUp?.() ? { configured: false, reason: DEV_UNSET_REASON } : {}),
      }), req);
    }
    if (parts.length === 3) {
      let id: string;
      try { id = decodeURIComponent(parts[2]!); } catch { return fail(400, "malformed session id"); }
      if (!SESSION_ID.test(id)) return fail(400, "not a session id");
      const asked = url.searchParams.get("row");
      // shortcut: every distinct ?row value is its own copy key (the store's key bound caps the cost); upgrade if a page
      // ever links to rows that are not the session's own.
      return await copies.serve(`${scope}view|${id.toLowerCase()}|${asked ?? ""}`, () => buildView(id, asked, opts), req);
    }
  } catch (e) {
    if (e instanceof TeamError) return fail(e.kind === "not-found" ? 404 : 400, e.message);
    throw e; // an InvariantViolation or a programmer error is a 500, loud
  }
  return fail(404, "no such dev route");
}

/**
 * One session's view as JSON text. A refusal (no such session, another session's row) throws a TeamError, so a
 * route answers it as 404 or 400 and no copy is kept for it.
 */
async function buildView(id: string, asked: string | null, opts: DevRouteOpts): Promise<string> {
  const { sessions, rowOwner } = gather(opts);
  const session = sessions.find((s) => s.input.sessionId.toLowerCase() === id.toLowerCase());
  if (!session) throw new TeamError(`no such session: ${id}`, "not-found");
  // ?row=<key> picks which of the session's rows gives the ISA and title (ISC-599). The key is only compared with
  // registry keys: another session's row is refused, an unknown or empty one falls back to the default row.
  let row = session.rows[0]!;
  if (asked) {
    const mine = session.rows.find((r) => r.key === asked);
    const owner = rowOwner.get(asked);
    if (mine) row = mine;
    else if (owner !== undefined && owner.toLowerCase() !== session.input.sessionId.toLowerCase()) throw new TeamError("that row belongs to another session", "invalid");
  }
  return JSON.stringify(await viewSession({ ...session.input, isa: row.isa, title: row.title, row: row.key }, opts.dev));
}

interface Gathered {
  /** Each session's input for DevRecord (default row's ISA and title) and its rows, the default row first. */
  sessions: Array<{ input: SessionInput; rows: DevRegistryRow[] }>;
  /** Every registry row key, team leads' and transcript-less sessions' included, to the session that carries it. */
  rowOwner: Map<string, string>;
}

/**
 * The sessions the registry knows, one per session id, each with a transcript, none of them a team run's lead. A
 * session's default row is its most recently updated one; it is `rows[0]` in the list and the view's row when no
 * `?row` picks another, so a pick that writes `run:<rows[0]>` and the view agree (ISC-599).
 */
function gather(opts: DevRouteOpts): Gathered {
  const leads = teamLeadSessions(teamsRoot(opts.teams ?? {}));
  const bySession = new Map<string, DevRegistryRow[]>();
  const rowOwner = new Map<string, string>();
  for (const row of opts.registry()) {
    if (typeof row.sessionUUID !== "string") continue;
    rowOwner.set(row.key, row.sessionUUID);
    if (!SESSION_ID.test(row.sessionUUID) || leads.has(row.sessionUUID)) continue;
    const list = bySession.get(row.sessionUUID) ?? [];
    list.push(row);
    bySession.set(row.sessionUUID, list);
  }
  const sessions: Gathered["sessions"] = [];
  for (const [sessionId, found] of bySession) {
    const transcript = locate(sessionId, opts.projectsDir ?? join(CLAUDE_ROOT, "projects"));
    if (!transcript) continue;
    const newest = found.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
    const rows = [newest, ...found.filter((r) => r !== newest)];
    sessions.push({
      rows,
      input: {
        sessionId, transcript, title: newest.title, isa: newest.isa, active: found.some((r) => r.active), rows: rows.map((r) => r.key), row: newest.key,
        isas: rows.map((r) => ({ row: r.key, title: r.title, isa: r.isa })),
      },
    });
  }
  return { sessions, rowOwner };
}

/** Session ids that lead a team run, read from each run's manifest. A broken run folder is skipped. */
function teamLeadSessions(root: string): Set<string> {
  const out = new Set<string>();
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    if (!RUN_ID.test(name)) continue;
    try {
      const m = JSON.parse(readFileSync(join(root, name, "run.json"), "utf8")) as { sessionId?: unknown };
      if (typeof m.sessionId === "string") out.add(m.sessionId);
    } catch { /* no manifest, or torn: not a lead we can name */ }
  }
  return out;
}

// A session's transcript sits in one of hundreds of project folders; remember where, so a poll stats one path.
const found = new Map<string, string>();
const missed = new Map<string, number>();

function locate(sessionId: string, projectsDir: string): string | null {
  const key = `${projectsDir}\u0000${sessionId}`;
  const hit = found.get(key);
  if (hit && existsSync(hit)) return hit;
  found.delete(key);
  const miss = missed.get(key);
  if (miss !== undefined && Date.now() - miss < MISS_TTL_MS) return null;
  const path = findTranscript(sessionId, projectsDir);
  if (path) { found.set(key, path); missed.delete(key); } else missed.set(key, Date.now());
  return path;
}
