/**
 * Team track routes for Pulse (Pulse ISA F23, ISC-566 to ISC-568 and ISC-572; F54, ISC-1097 and ISC-1103).
 *
 *   GET  /api/teams                  → { runs: TeamRunSummary[] }   newest first
 *   GET  /api/teams/races            → { races: Race[] }            newest first
 *   GET  /api/teams/<run>            → TeamView
 *   POST /api/teams/<run>/decide     → { decision }   body { id, answer, other? }
 *
 * Nothing is computed here (ISC-567): every body is what LIFEOS/TOOLS/lib/TeamRecord.ts returns. A GET answers from a
 * saved copy (lib/saved-copy.ts) that a Bun Worker (teams-view.worker.ts) builds, so no projection runs inside a
 * request or on Pulse's main thread (ISC-1097); when the worker cannot start, the copy is built in-thread and that is
 * logged once. A run id from the URL reaches the filesystem only when TeamRecord's run-id check accepts it (ISC-572).
 * A write is refused when its Host is not loopback or its origin is foreign (ISC-568), the same two guards pulse.ts
 * applies to every write, repeated here so this module is safe and testable on its own. A decision drops that run's
 * saved copies and the list's before the POST answers (ISC-1103). The routes carry no per-caller check: the router
 * in observability.ts refuses a caller before any route runs, so a copy never reaches one that would be refused.
 *
 * On an install where no Team run has ever started (the teams folder was never made), the list and the races add
 * `configured: false` and a reason beside their empty bodies (Pulse ISA F67): the dashboard lays the shipped sample over
 * that answer, never the daemon. A teams folder that exists with no run or no race in it is set up and quiet.
 *
 * Called from handleObservabilityRequest in observability.ts.
 */
import { existsSync } from "node:fs";
import { invariant } from "../../TOOLS/Invariant";
import { isForbiddenCrossSiteWrite, isLoopbackHostHeader } from "../lib/host-guard";
import { SavedCopies } from "../lib/saved-copy";
import { workerBuilder } from "../lib/worker-builder";
import { TeamError, answerDecision, listRuns, teamsRoot, viewRun, type TeamOpts } from "../../TOOLS/lib/TeamRecord";
import { listRaces } from "../../TOOLS/lib/TeamRace";

const MAX_BODY = 16 * 1024;
/** A copy is fresh for 5 s; a dashboard polls every 20 s, so the next poll finds a copy at most one rebuild old. */
const FRESH_MS = 5_000;
/** Rebuilds stop 30 s after the last request for a copy: a closed dashboard costs nothing. */
const IDLE_MS = 30_000;
/** A copy this old (a dashboard opened after a long absence) waits for its rebuild instead of showing old runs. */
const MAX_AGE_MS = 120_000;
const MAX_KEYS = 64;
/** A projection that takes longer than this is abandoned and its worker replaced. */
const BUILD_TIMEOUT_MS = 90_000;

export type TeamsView = { kind: "list" } | { kind: "races" } | { kind: "run"; run: string };

/** Why the list and the races are empty on an install where no Team run has ever started. */
export const TEAMS_UNSET_REASON = "No team run has started yet. Type tt and an ask in any session to start one; its lead, members and messages appear here as they work.";

/** True when no Team run has ever started here: the teams folder was never made. */
export function teamsNeverSetUp(opts: TeamOpts): boolean {
  return !existsSync(teamsRoot(opts));
}

/** The JSON text of one team view: the single projection both the worker and the in-thread fallback run. */
export function projectTeams(view: TeamsView, opts: TeamOpts): string {
  const unset = view.kind !== "run" && teamsNeverSetUp(opts) ? { configured: false, reason: TEAMS_UNSET_REASON } : {};
  if (view.kind === "list") return JSON.stringify({ runs: listRuns(opts), ...unset });
  if (view.kind === "races") return JSON.stringify({ races: listRaces(opts), ...unset });
  return JSON.stringify(viewRun(view.run, opts));
}

// ── The worker ──────────────────────────────────────────────────────────────

export interface TeamsBuilder {
  build(view: TeamsView, opts: TeamOpts): Promise<string>;
  /** True while a worker is up and being used. */
  inUse(): boolean;
  /** Stops the worker; the next build starts a new one unless it never started. */
  close(): void;
}

/** What crosses to the worker: the options reach it only when a structured clone can carry them; an injected clock or sink cannot cross. */
export interface TeamsRequest { view: TeamsView; opts: TeamOpts }
const cloneable = ({ opts }: TeamsRequest): boolean => Object.values(opts).every((v) => typeof v !== "function");

/**
 * A builder of team views that runs each projection in a Bun Worker started from `workerUrl` (lib/worker-builder.ts).
 * When the worker cannot start or dies before it ever answered, every build runs in-thread instead and the reason is
 * logged once; a TeamError crosses the thread with its kind.
 */
export function teamsBuilder(workerUrl: string = new URL("./teams-view.worker.ts", import.meta.url).href): TeamsBuilder {
  const b = workerBuilder<TeamsRequest>({
    label: "teams",
    subject: "team projection",
    workerUrl,
    timeoutMs: BUILD_TIMEOUT_MS,
    inThread: ({ view, opts }) => projectTeams(view, opts),
    cloneable,
    reviveError: (message, kind) => (kind === "not-found" || kind === "invalid" ? new TeamError(message, kind) : null),
  });
  return { build: (view, opts) => b.build({ view, opts }), inUse: b.inUse, close: b.close };
}

/** The live builder. */
export const liveTeams = teamsBuilder();

// ── Saved copies ────────────────────────────────────────────────────────────

/** The one store the live routes answer from. */
export const teamCopies = new SavedCopies({
  freshMs: FRESH_MS,
  idleMs: IDLE_MS,
  maxKeys: MAX_KEYS,
  maxAgeMs: MAX_AGE_MS,
  onError: (key, error) => console.error(`[teams] rebuilding ${key} failed, serving the last good copy: ${error instanceof Error ? error.stack ?? error.message : error}`),
});

export interface TeamsDeps {
  /** Default: the live store. A test passes its own, so copies never leak between tests. */
  copies?: SavedCopies;
  /** Default: the live worker. A test counts or fails the builds with its own. */
  build?: (view: TeamsView, opts: TeamOpts) => Promise<string>;
}

/** Every key of one teams root starts with this, so two roots (a test's, the live one) never share a copy. */
const scope = (opts: TeamOpts) => `teams|${opts.root ?? ""}|${opts.projectsDir ?? ""}|${opts.workRoot ?? ""}|`;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const fail = (status: number, error: string) => json({ error }, status);

function statusOf(e: TeamError): number {
  return e.kind === "not-found" ? 404 : 400;
}

export async function handleTeamsRequest(req: Request, opts: TeamOpts = {}, deps: TeamsDeps = {}): Promise<Response | null> {
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "teams", ...]
  if (parts[0] !== "api" || parts[1] !== "teams") return null;
  const method = req.method.toUpperCase();
  const copies = deps.copies ?? teamCopies;
  const build = deps.build ?? liveTeams.build;
  const base = scope(opts);

  let run: string | undefined;
  try {
    run = parts[2] === undefined ? undefined : decodeURIComponent(parts[2]);
  } catch {
    return fail(400, "malformed run id");
  }

  const copy = (key: string, view: TeamsView) => copies.serve(base + key, () => build(view, opts), req);
  try {
    if (method === "GET" && parts.length === 2) return await copy("list", { kind: "list" });
    if (method === "GET" && parts.length === 3 && run === "races") return await copy("races", { kind: "races" });
    if (method === "GET" && parts.length === 3) return await copy(`run:${run}`, { kind: "run", run: run! });
    if (method === "POST" && parts.length === 4 && parts[3] === "decide") return await decide(req, run!, opts, copies, base);
  } catch (e) {
    if (e instanceof TeamError) return fail(statusOf(e), e.message);
    throw e; // an InvariantViolation or a programmer error is a 500, loud
  }
  return fail(method === "GET" || method === "POST" ? 404 : 405, "no such teams route");
}

async function decide(req: Request, run: string, opts: TeamOpts, copies: SavedCopies, base: string): Promise<Response> {
  const port = Number(new URL(req.url).port) || 31337;
  if (!isLoopbackHostHeader(req.headers.get("host"), port) && !process.env.LIFEOS_PULSE_BIND_ALL) return fail(403, "forbidden: non-loopback Host header");
  if (isForbiddenCrossSiteWrite(req, port)) return fail(403, "forbidden: cross-site state-changing request");

  const text = await req.text();
  if (text.length > MAX_BODY) return fail(413, "body too large");
  let body: { id?: unknown; answer?: unknown; other?: unknown };
  try { body = JSON.parse(text); } catch { return fail(400, "invalid JSON body"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "invalid JSON body");
  if (typeof body.id !== "string" || !/^D-\d{1,6}$/.test(body.id)) return fail(400, "id must look like D-1");
  if (typeof body.answer !== "string" || body.answer.trim() === "" || body.answer.length > 2000) return fail(400, "answer must be the option text or its number");
  if (body.other !== undefined && typeof body.other !== "boolean") return fail(400, "other must be true or false");

  invariant(run.length > 0 && base.length > 0, "a decision names a run and a copy scope");
  try {
    const decision = answerDecision(run, body.id, body.answer, { other: body.other === true, via: "pulse" }, opts);
    return json({ decision });
  } finally {
    // Whether or not the write landed, no copy built before it may be answered after it: this run's copies (the view)
    // and the list's (its decision counts) go before the response does.
    copies.drop(`${base}run:${run}`);
    copies.dropPrefix(`${base}run:${run}?`);
    copies.drop(`${base}list`);
  }
}
