/**
 * Memory — Pulse module exposing the autonomic-memory subsystem state.
 *
 * Renders the live autonomic loop into the Pulse dashboard: cadence,
 * recent reviewer runs, dispatch history per type, pending proposal queue,
 * health status, and the current contents of both hot-layer _MEMORY.md
 * files.
 *
 * Routes:
 *   GET /api/memory          → full snapshot { state, lastRun, health, files, proposals, recentRuns[] }
 *   GET /api/memory/state    → just review-state.json contents
 *   GET /api/memory/health   → last memory-health.jsonl row
 *   GET /api/memory/runs     → last N reviewer runs with dispatch + items
 *   GET /api/memory/vitals   → whether relationship memory is alive: cadence, health and learning, as counts,
 *                              dates and states only (Pulse ISA F59; LIFEOS/TOOLS/MemoryVitals.ts)
 *
 * The vitals read the ledger, every conversation memory and the people store, so a GET answers from a saved copy
 * (lib/saved-copy.ts) that a Bun Worker (memory-health.worker.ts) builds through lib/worker-builder.ts: the read
 * never runs on Pulse's main thread. A copy is fresh for a minute and rebuilds stop five minutes after the last
 * request. A first build that fails answers { available: false, reason } with 503; a later failed rebuild keeps
 * serving the last good copy.
 *
 * Failure modes:
 *   - Any missing source file returns null for that field (no errors thrown).
 *   - Returns a 200 with a partial payload rather than 5xx — the dashboard
 *     surfaces partials gracefully.
 *
 * The snapshot, state, health and runs routes are read-only: they never write
 * to memory state, never invoke the reviewer, never touch identity files.
 *
 * Proposal decisions (public issue #2142): the pending
 * queue is the one place a human-gated memory proposal waits, and until now
 * only the ProposalDecide CLI could resolve one. Two routes are thin wrappers
 * over the same decision library the CLI drives (lib/memory-proposals.ts), so
 * the transitions, the target pinning and the logging are not reimplemented:
 *   GET  /api/memory/proposals                      → the whole open queue (configured:false with a reason when the
 *                                                     memory loop never ran and no proposal was ever filed)
 *   POST /api/memory/proposals/:id/accept           → apply the row's own text, close it
 *   POST /api/memory/proposals/:id/reject           → close it, write nothing
 *   POST /api/memory/proposals/:id/edit             {text}  → apply alternate text, close it
 *   POST /api/memory/proposals/:id/applied-elsewhere {note} → close it, note where it landed
 * A refused decision answers 400, an unknown id 404. Writes sit behind the
 * loopback Host check and the cross-site write guard that pulse.ts applies to
 * every state-changing route.
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { readJsonlTail } from "../lib/jsonl-window.ts";
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";
import { parseMemoryContent } from "../../TOOLS/MemoryWriter";
import {
  acceptProposal,
  editProposal,
  isTerminalStatus,
  markProposalAppliedElsewhere,
  pendingProposals,
  rejectProposal,
  type DecisionResult,
} from "../lib/memory-proposals";
import { PENDING_PROPOSALS_PATH } from "../../TOOLS/MemoryTypes";
import { homedir } from "node:os";
import { SavedCopies } from "../lib/saved-copy";
import { workerBuilder, type WorkerBuilder } from "../lib/worker-builder";
import { vitals } from "../../TOOLS/MemoryVitals";
import { claudeDirFor } from "../../TOOLS/Paths";

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const CLAUDE = claudeDirFor(process.env, HOME);
const OBS_DIR = join(CLAUDE, "LIFEOS/MEMORY/OBSERVABILITY");

const REVIEW_STATE = join(OBS_DIR, "review-state.json");
const HEALTH_LOG = join(OBS_DIR, "memory-health.jsonl");
const FIRES_LOG = join(OBS_DIR, "reviewer-fires.jsonl");
const PROPOSALS_LOG = join(OBS_DIR, "pending-proposals.jsonl");
const REVIEWER_RUNS = join(OBS_DIR, "reviewer-runs");
const PRINCIPAL_MEMORY = join(CLAUDE, "LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md");
const DA_MEMORY = join(CLAUDE, "LIFEOS/USER/DIGITAL_ASSISTANT/DA_MEMORY.md");
const CADENCE_CONFIG = join(CLAUDE, "LIFEOS/USER/CONFIG/memory-review.json");

interface ModuleState {
  running: boolean;
  startedAt: Date | null;
}

const state: ModuleState = {
  running: false,
  startedAt: null,
};

export async function start(): Promise<void> {
  state.running = true;
  state.startedAt = new Date();
}

export async function stop(): Promise<void> {
  state.running = false;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: state.running ? "healthy" : "stopped",
    details: {
      uptime: state.startedAt
        ? Math.floor((Date.now() - state.startedAt.getTime()) / 1000)
        : 0,
      review_state_exists: existsSync(REVIEW_STATE),
      health_log_exists: existsSync(HEALTH_LOG),
    },
  };
}

function safeReadJson(path: string): any | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function safeReadJsonLines(path: string, lastN: number = 50): any[] {
  // Read only a byte-bounded tail so work stays bounded as the log grows.
  return readJsonlTail(path, lastN, 8192);
}


function readMemoryFile(path: string): { entries: string[]; count: number; charsUsed: number } {
  if (!existsSync(path)) return { entries: [], count: 0, charsUsed: 0 };
  try {
    // Shared lenient parser (MemoryWriter owns it) — the old strict indexOf slice
    // showed an EMPTY panel on marker-corrupted files, which is how weeks of
    // zero-memory sessions went unnoticed. (public PR #1593)
    const { entries } = parseMemoryContent(readFileSync(path, "utf-8"));
    const charsUsed = entries.reduce((s, e) => s + e.length, 0);
    return { entries, count: entries.length, charsUsed };
  } catch {
    return { entries: [], count: 0, charsUsed: 0 };
  }
}

/**
 * The newest `n` run folders under `root`. Run folders are named by their start time, so the names sort newest-last;
 * check only the newest names for being folders to keep per-request filesystem work bounded (ISC-1314). Read-only.
 */
export function newestRunDirs(root: string, n: number, isDir: (p: string) => boolean = (p) => statSync(p).isDirectory()): string[] {
  let names: string[];
  try {
    names = readdirSync(root).sort().reverse();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (out.length >= n) break;
    try {
      if (isDir(join(root, name))) out.push(name);
    } catch {}
  }
  return out;
}

function recentReviewerRuns(n: number = 10): Array<{
  runId: string;
  ts: string;
  itemsTotal: number;
  itemsOk: number;
  itemsFailed: number;
  byType: Record<string, number>;
  itemPaths: Array<{ type: string; file: string }>;
}> {
  if (!existsSync(REVIEWER_RUNS)) return [];
  try {
    const dirs = newestRunDirs(REVIEWER_RUNS, n);
    return dirs.map((dir) => {
      const dispatchPath = join(REVIEWER_RUNS, dir, "dispatch.log");
      let itemsTotal = 0;
      let itemsOk = 0;
      let itemsFailed = 0;
      let byType: Record<string, number> = {};
      let itemPaths: Array<{ type: string; file: string }> = [];
      if (existsSync(dispatchPath)) {
        try {
          const txt = readFileSync(dispatchPath, "utf-8");
          const m = txt.match(/Items:\s*(\d+)\s*\(succeeded=(\d+)\s*failed=(\d+)\)/);
          if (m) {
            itemsTotal = parseInt(m[1]!, 10);
            itemsOk = parseInt(m[2]!, 10);
            itemsFailed = parseInt(m[3]!, 10);
          }
          const t = txt.match(/By type:\s*(\{[^}]+\})/);
          if (t) {
            try {
              byType = JSON.parse(t[1]!);
            } catch {}
          }
          const itemMatches = [...txt.matchAll(/\[\d+\]\s+OK\s+(\w+):\s+(\S+)/g)];
          itemPaths = itemMatches.map((im) => ({
            type: im[1]!,
            file: (im[2]!.split("/").pop() || im[2]!),
          }));
        } catch {}
      }
      // Convert runId timestamp to ISO
      const isoLike = dir.replace(
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
        "$1-$2-$3T$4:$5:$6.$7Z",
      );
      return {
        runId: dir,
        ts: isoLike,
        itemsTotal,
        itemsOk,
        itemsFailed,
        byType,
        itemPaths,
      };
    });
  } catch {
    return [];
  }
}

export const MEMORY_UNSET = "The memory system has not run here yet. It starts with your first sessions: the reviewer files what is worth keeping, and the health check reports on it.";

/**
 * True when the autonomic memory loop never ran on this install (Pulse ISA F67): no review state, no health check, no
 * reviewer fire or run, no proposal ever filed. Each of those is a record that only grows, so a quiet day never reads
 * as never set up.
 */
export function memoryNeverRan(paths: readonly string[] = [REVIEW_STATE, HEALTH_LOG, FIRES_LOG, REVIEWER_RUNS, PROPOSALS_LOG]): boolean {
  return paths.every((p) => !existsSync(p));
}

export const PROPOSALS_UNSET = "No memory proposals yet: the memory reviewer has not run here. It starts with your first sessions and files what is worth remembering for you to accept or reject.";

/**
 * The open queue, with `configured: false` and a reason added when proposals were never set up (Pulse ISA F67): the memory
 * loop never ran (memoryNeverRan's records) and the queue file was never written. A queue file that exists, even empty,
 * is a reviewer that has run and has nothing waiting: set up. Never set up here implies the snapshot reads never set up
 * too, so a page never pairs a sample queue with the reader's own snapshot.
 */
export function proposalsAnswer(queuePath: string = PENDING_PROPOSALS_PATH, records: readonly string[] = [REVIEW_STATE, HEALTH_LOG, FIRES_LOG, REVIEWER_RUNS, PROPOSALS_LOG]): { count: number; proposals: ReturnType<typeof pendingProposals>; configured?: false; reason?: string } {
  const rows = pendingProposals(queuePath);
  const never = memoryNeverRan([...records, queuePath]);
  return { count: rows.length, proposals: rows, ...(never ? { configured: false as const, reason: PROPOSALS_UNSET } : {}) };
}

function buildSnapshot() {
  const reviewState = safeReadJson(REVIEW_STATE) || {
    turn_count_since_last_review: 0,
    last_review_at: null,
    last_message_at: null,
    pending_review: false,
  };
  const config = safeReadJson(CADENCE_CONFIG) || {
    turn_threshold: 8,
    min_minutes_between: 30,
    idle_threshold: 2,
    confidence_threshold: 0.7,
  };
  const healthRows = safeReadJsonLines(HEALTH_LOG, 1);
  const health = healthRows.length > 0 ? healthRows[0] : null;
  const firesAll = safeReadJsonLines(FIRES_LOG, 200);
  const proposals = safeReadJsonLines(PROPOSALS_LOG, 50);
  const principal = readMemoryFile(PRINCIPAL_MEMORY);
  const da = readMemoryFile(DA_MEMORY);
  const runs = recentReviewerRuns(10);

  // Compute derived state
  let derivedState = "cold";
  const turns = reviewState.turn_count_since_last_review || 0;
  const threshold = config.turn_threshold || 8;
  if (health?.overall === "critical") derivedState = "unhealthy_critical";
  else if (health?.overall === "warn") derivedState = "unhealthy_warn";
  else if (reviewState.pending_review) derivedState = "pending";
  else if (turns >= threshold) derivedState = "waiting";
  else if (turns >= threshold / 2) derivedState = "building";
  else if (reviewState.last_review_at) derivedState = "idle_warm";
  else derivedState = "cold";

  return {
    ts: new Date().toISOString(),
    derivedState,
    cadenceConfig: config,
    reviewState,
    health,
    lastFireCount: firesAll.length,
    recentFires: firesAll.slice(-5),
    // Terminal statuses come from lib/memory-proposals.ts — the old inline list
    // counted rejected/accepted/edited rows as pending forever (public issue
    // #1610) and then drifted from the union again once
    // "applied-elsewhere" existed (public issue #1805).
    // "sent" stays counted: surfaced, awaiting a decision. So does any status
    // the union hasn't caught up with — unknown means open, not invisible.
    pendingProposals: proposals.filter((p: any) => !isTerminalStatus(p.status)).length,
    autoAppliedProposals: proposals.filter((p: any) => p.status === "auto-applied").length,
    proposalsRecent: proposals.slice(-5),
    principalMemory: principal,
    daMemory: da,
    recentRuns: runs,
    ...(memoryNeverRan() ? { configured: false, reason: MEMORY_UNSET } : {}),
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json" } });

/** Largest decision body accepted: a note or replacement wording, never a document. */
const MAX_DECISION_BODY = 16 * 1024;

async function decide(req: Request, id: string, verb: string, queuePath?: string): Promise<Response> {
  if (!["accept", "reject", "edit", "applied-elsewhere"].includes(verb)) return json({ error: `unknown decision '${verb}'` }, 404);
  let body: { text?: unknown; note?: unknown } = {};
  if (verb === "edit" || verb === "applied-elsewhere") {
    const raw = await req.text();
    if (raw.length > MAX_DECISION_BODY) return json({ error: "body too large" }, 413);
    try { body = raw.trim() ? JSON.parse(raw) : {}; } catch { return json({ error: "body must be JSON" }, 400); }
  }
  let result: DecisionResult;
  if (verb === "accept") result = acceptProposal(id, queuePath);
  else if (verb === "reject") result = rejectProposal(id, queuePath);
  else if (verb === "edit") result = editProposal(id, typeof body.text === "string" ? body.text : "", queuePath);
  else result = markProposalAppliedElsewhere(id, typeof body.note === "string" ? body.note : "", queuePath);
  if (result.ok) return json({ ok: true, row: result.row });
  const missing = /^no proposal with id /.test(result.reason ?? "");
  return json({ error: result.reason ?? "refused" }, missing ? 404 : 400);
}

/**
 * `queuePath` is for tests; Pulse passes none and the library's live queue is used. `peerAddress` is the socket's remote
 * address (Bun's server.requestIP). Every route serves or decides on the principal's identity proposals, so each runs the
 * module caller gate (lib/module-caller.ts) before it reads or writes anything.
 */
// ── vitals: the health of relationship memory (Pulse ISA F59, ISC-1157) ────────────────────────────────────────────

const VITALS_PATH = "/api/memory/vitals";

/** An error as a log line with every path taken out, since a path under memory can name a person or a topic. */
export function scrubbed(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/(?:~|\.{0,2})?\/[^\s'"`),]+/g, "<path>").slice(0, 300);
}
const VITALS_KEY = "vitals";
const VITALS_FRESH_MS = 60_000;
const VITALS_IDLE_MS = 300_000;
/** A read that takes longer than this is abandoned and its worker replaced. */
const VITALS_TIMEOUT_MS = 60_000;

export const VITALS_UNSET = "Nothing has been remembered here yet. Memory health fills in as you work: each conversation, note and person you mention gives it something to measure.";

type VitalsRead = ReturnType<typeof vitals>;

/**
 * The read with `configured: false` and a reason added when relationship memory was never set up (Pulse ISA F67): no
 * memory but the shipped identity files has any record, and no stage of the learning loop is measured. Identity is left
 * out because the release ships those two files, so their dates are the install's. Every record counted is one that
 * only grows, so a quiet week never reads as never set up. Pure.
 */
export function withSetUpState(v: VitalsRead): VitalsRead | (VitalsRead & { configured: false; reason: string }) {
  const own = v.memories.filter((m) => m.key !== "identity");
  const never = own.length > 0 && own.every((m) => m.last === null) && v.loop.every((s) => !s.measured);
  return never ? { ...v, configured: false, reason: VITALS_UNSET } : v;
}

/** The JSON text of one read, the single projection both the worker and the in-thread fallback run. */
export function projectVitals(): string {
  return JSON.stringify(withSetUpState(vitals()));
}

/** The live builder: the read in memory-health.worker.ts. It carries no request, so nothing can fail to clone. */
export const liveVitals: WorkerBuilder<null> = workerBuilder<null>({
  label: "memory",
  subject: "memory vitals",
  workerUrl: new URL("./memory-health.worker.ts", import.meta.url).href,
  timeoutMs: VITALS_TIMEOUT_MS,
  // No in-thread fallback: the read walks the whole conversation store, so a worker that cannot start fails the
  // build (503, or the last good copy) rather than moving that read onto Pulse's main thread.
  inThread: () => { throw new Error("the memory vitals worker cannot be used"); },
});

/** The one store the live route answers from. */
export const vitalsCopies = new SavedCopies({
  freshMs: VITALS_FRESH_MS,
  idleMs: VITALS_IDLE_MS,
  maxKeys: 1,
  onError: (key, error) => console.error(`[memory] rebuilding ${key} failed, serving the last good copy: ${scrubbed(error)}`),
});

export interface MemoryDeps {
  /** Default: the live store. A test passes its own, so copies never leak between tests. */
  copies?: SavedCopies;
  /** Default: the live worker. A test counts or fails the builds with its own. */
  build?: () => Promise<string> | string;
}

/** Test hook: drop the saved copy and the worker, so the next read builds afresh. */
export function _resetVitals(): void {
  vitalsCopies.clear();
  liveVitals.close();
}

async function serveVitals(req: Request, deps: MemoryDeps): Promise<Response> {
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const copies = deps.copies ?? vitalsCopies;
  const build = deps.build ?? (() => liveVitals.build(null));
  try {
    return await copies.serve(VITALS_KEY, build, req);
  } catch (e) {
    // The reason names the failure, never a file or a memory: the page shows it as "the read is unavailable".
    console.error(`[memory] the vitals read failed: ${scrubbed(e)}`);
    return json({ available: false, reason: "The memory read failed. The memory system keeps running; this page draws when the read answers." }, 503);
  }
}

export async function handleRequest(req: Request, pathname: string, queuePath?: string, peerAddress?: string | null, deps: MemoryDeps = {}): Promise<Response | null> {
  if (!pathname.startsWith("/api/memory")) return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  if (pathname === VITALS_PATH) return serveVitals(req, deps);
  if (req.method === "POST") {
    const m = pathname.match(/^\/api\/memory\/proposals\/([^/]+)\/([^/]+)\/?$/);
    if (!m) return null;
    let id: string;
    try { id = decodeURIComponent(m[1]); } catch { return json({ error: "bad proposal id" }, 400); }
    return decide(req, id, m[2], queuePath);
  }
  if (req.method !== "GET") return null;

  if (pathname === "/api/memory/proposals" || pathname === "/api/memory/proposals/") {
    return json(proposalsAnswer(queuePath));
  }

  if (pathname === "/api/memory" || pathname === "/api/memory/") {
    const snap = buildSnapshot();
    return new Response(JSON.stringify(snap, null, 2), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (pathname === "/api/memory/state") {
    const reviewState = safeReadJson(REVIEW_STATE) || {};
    return new Response(JSON.stringify(reviewState, null, 2), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (pathname === "/api/memory/health") {
    const healthRows = safeReadJsonLines(HEALTH_LOG, 1);
    return new Response(JSON.stringify(healthRows[0] || null, null, 2), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (pathname === "/api/memory/runs") {
    const runs = recentReviewerRuns(20);
    return new Response(JSON.stringify(runs, null, 2), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  return null;
}
