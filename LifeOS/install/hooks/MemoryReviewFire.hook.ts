#!/usr/bin/env bun
/**
 * @version 2.0.4.4
 *
 * Save before spawn (public PR #2369, @0ut5ider): the reviewer used to start before the cadence state was
 * written, so a killed hook or a save that threw started a reviewer that no stamp recorded, and the next Stop
 * started another. Both state files are now written first, and a save that throws reaches the catch with no
 * reviewer started (the rate cap only ever gets stricter). Both writers use atomicWriteText, a unique temp
 * file per process, so two concurrent Stops no longer race on one `.tmp` name.
 *
 * Ended conversations (2026-12-02, work ISA 20261202-memory-review-sweep): the hourly memory-review-sweep Workflow
 * (LIFEOS/TOOLS/MemoryReviewSweep.ts) reviews every ended conversation with waiting turns, newest first. The stranded
 * pick below stays for installs without that Workflow, and shares its rule for which transcripts are conversations.
 *
 * Stranded sessions (public issue #2310, @rain77-work): the reviewer only ran from the CURRENT session's
 * Stop, so turns in a session that ended below the threshold were never reviewed. Each Stop now saves its
 * transcript_path in the session file, and a Stop that is not itself due, with the global floor open,
 * reviews the one session idle longest past `stranded_after_hours` (default 2) that still has turns and a
 * transcript. One review per fire, behind the same 30-minute floor, through the same window planner.
 * MemoryReviewFire — Stop hook that owns the in-session memory-review cadence (ended conversations: the sweep, above).
 *
 * Lost-window compensation (public issue #1908, @jacobo-ortiz): the spawn used to
 * zero the session counter unconditionally, so a reviewer run that then timed out
 * or failed silently lost every turn it was sent. Now the spawn subtracts what it
 * sent and records it; the next fire reads this transcript's latest row from
 * reviewer-runs.jsonl and, if that run failed and has not been compensated yet,
 * restores those turns once. The window is capped at 2× turn_threshold so a
 * backlog drains over several fires instead of building one giant prompt (the
 * thing most likely to time out again).
 *
 * Consolidation (2026-07-11, thinking-system BLE strip): the old design split
 * the cadence across two hooks — MemoryReviewTrigger (per-prompt: tick counter,
 * idle detection, pending_review flag, debounce-cancel) and this one (consume
 * the flag at Stop). Firing at Stop is already the quiet moment the idle/
 * debounce machinery approximated, so the handshake was scaffolding. Now:
 *
 *   On every primary-session Stop:
 *     1. THIS SESSION's turn_count += 1, last_message_at = now
 *     2. If this session's turn_count >= turn_threshold — OR the GLOBAL last
 *        review is older than max_hours_since_review and this session has moved
 *        at all — AND minutes since the GLOBAL last_review >= min_minutes_between
 *        → spawn MemoryReviewer.ts detached, reset this session's counter, stamp
 *        the global clock.
 *
 * Per-session cadence (public issue #1711, @jacobo-ortiz): the turn counter used
 * to live in the single global review-state.json, so two concurrent sessions
 * incremented and reset each other's count — a busy session could starve a quiet
 * one, and read-modify-write interleaving lost ticks outright. The counter now
 * lives per session at MEMORY/STATE/memory-review/<session_id>.json, mirroring
 * the per-session pattern already used by hooks/MemoryTurnStart.hook.ts.
 *
 * The two halves of the trigger are deliberately scoped differently:
 *   - turn_threshold is PER SESSION. It asks "has this conversation moved enough
 *     to be worth reviewing?", which is only meaningful within one transcript.
 *   - min_minutes_between stays GLOBAL. It is the inference-volume guard, and a
 *     per-session rate cap would let N sessions run N reviews per window.
 *
 * OBSERVABILITY/review-state.json is still written on every Stop as a mirror, so
 * the statusline 🧠 MEM line, MemoryStatus.ts, MemoryHealthCheck.ts and the Pulse
 * memory module keep reading the schema they already know. Its `last_review_at`
 * remains load-bearing (it IS the global rate cap); its turn count is now
 * display-only and last-writer-wins across concurrent sessions.
 * Cadence parameters: LIFEOS/USER/CONFIG/memory-review.json.
 *
 * Failure mode: any error logs to stderr and exits 0 (never block Stop).
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve as pathResolve } from "node:path";
import { isSubagentContext as isSubagent } from './lib/subagent';
import { invariant } from '../LIFEOS/TOOLS/Invariant';
import { claudeChildEnv } from "../LIFEOS/TOOLS/lib/ClaudeChildEnv";
import { withKernelLock } from "../LIFEOS/TOOLS/lib/LedgerCore";
import { principalThreadDir } from "../LIFEOS/TOOLS/DeliveredContext";
import { getClaudeDir } from "./lib/paths"; // public issue #1665 @rogdex24, #1584 @ramazanpolat — aliased resolve sites missed by the 09-03 sweep
import { atomicWriteText } from "../LIFEOS/PULSE/lib/atomic-write"; // public PR #2369, @0ut5ider
import { fixtureRootsFor, inferenceDisabled, isReviewableTranscript } from "../LIFEOS/TOOLS/MemoryReviewSweep";
export { inferenceDisabled };

const CLAUDE_ROOT = getClaudeDir();
const STATE_PATH = pathResolve(CLAUDE_ROOT, "LIFEOS/MEMORY/OBSERVABILITY/review-state.json");
const SESSION_STATE_DIR = pathResolve(CLAUDE_ROOT, "LIFEOS/MEMORY/STATE/memory-review");
const CONFIG_PATH = pathResolve(CLAUDE_ROOT, "LIFEOS/USER/CONFIG/memory-review.json");
const FIRE_LOG_PATH = pathResolve(CLAUDE_ROOT, "LIFEOS/MEMORY/OBSERVABILITY/reviewer-fires.jsonl");
const REVIEWER_PATH = pathResolve(CLAUDE_ROOT, "LIFEOS/TOOLS/MemoryReviewer.ts");
const RUNS_LOG_PATH = pathResolve(CLAUDE_ROOT, "LIFEOS/MEMORY/OBSERVABILITY/reviewer-runs.jsonl");

/** Per-session state files older than this are pruned opportunistically. */
const SESSION_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RUN_LOG_GRACE_MS = 10 * 60 * 1000;
const RUN_LOG_SKEW_MS = 5_000;

interface ReviewState {
  turn_count_since_last_review: number;
  last_review_at: string | null;
  last_message_at: string | null;
  pending_review: boolean; // kept for statusline schema compat; always false now
  schema_version: 1;
}

const INITIAL_STATE: ReviewState = {
  turn_count_since_last_review: 0,
  last_review_at: null,
  last_message_at: null,
  pending_review: false,
  schema_version: 1,
};

/** A session idle this long, with unreviewed turns, counts as stranded (public issue #2310, @rain77-work). */
const DEFAULT_STRANDED_AFTER_HOURS = 2;

function loadConfig(): { turn_threshold: number; min_minutes_between: number; max_hours_since_review: number; stranded_after_hours: number } {
  const fallback = { turn_threshold: 8, min_minutes_between: 30, max_hours_since_review: 24, stranded_after_hours: DEFAULT_STRANDED_AFTER_HOURS };
  try {
    if (!existsSync(CONFIG_PATH)) return fallback;
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    return {
      turn_threshold: typeof raw.turn_threshold === "number" ? raw.turn_threshold : fallback.turn_threshold,
      min_minutes_between: typeof raw.min_minutes_between === "number" ? raw.min_minutes_between : fallback.min_minutes_between,
      max_hours_since_review:
        typeof raw.max_hours_since_review === "number" ? raw.max_hours_since_review : fallback.max_hours_since_review,
      stranded_after_hours:
        typeof raw.stranded_after_hours === "number" && raw.stranded_after_hours > 0 ? raw.stranded_after_hours : fallback.stranded_after_hours,
    };
  } catch {
    return fallback;
  }
}

function loadState(): ReviewState {
  try {
    if (!existsSync(STATE_PATH)) return { ...INITIAL_STATE };
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    return {
      turn_count_since_last_review: typeof raw.turn_count_since_last_review === "number" ? raw.turn_count_since_last_review : 0,
      last_review_at: typeof raw.last_review_at === "string" ? raw.last_review_at : null,
      last_message_at: typeof raw.last_message_at === "string" ? raw.last_message_at : null,
      pending_review: false,
      schema_version: 1,
    };
  } catch {
    return { ...INITIAL_STATE };
  }
}

function saveState(state: ReviewState): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  atomicWriteText(STATE_PATH, JSON.stringify(state, null, 2) + "\n", 0o600);
}

// ── Per-session cadence state (public issue #1711, @jacobo-ortiz) ────────────

export interface SessionReviewState {
  turn_count_since_last_review: number;
  last_review_at: string | null;
  last_message_at: string | null;
  /** Turns handed to the reviewer at the last spawn — what a failed run loses (public issue #1908, @jacobo-ortiz). */
  last_turns_sent: number;
  /** Outstanding spawn whose run row has not been accounted for. */
  last_spawn_at?: string;
  /** runId of the failed run whose turns were already restored, so restoration happens once. */
  compensated_run_id: string | null;
  /** The transcript of the last Stop in this session, so a later Stop elsewhere can review it if it ends stranded (public issue #2310). */
  transcript_path?: string | null;
  schema_version: 1;
}

/**
 * Same sanitiser as hooks/MemoryTurnStart.hook.ts so both per-session stores
 * key off an identical filename for a given session.
 *
 * A null session_id (no stdin, or unparseable) degrades to one shared "unknown"
 * bucket — i.e. exactly the pre-fix global behaviour, which is the right
 * fallback: it never fires more often than the old code did.
 */
/** The counter bucket. A Tex thread outlives its Claude sessions (a 6h TTL and policy resets start new ones),
 *  so its turns count against the thread, hashed so no number lands in a filename (Tex ISA F17). */
export function counterKey(sessionId: string | null, env: Record<string, string | undefined> = process.env): string | null {
  const thread = env.LIFEOS_TEXTING_THREAD;
  return env.LIFEOS_TEXTING_SESSION && thread ? `texting-${createHash("sha256").update(thread).digest("hex").slice(0, 16)}` : sessionId;
}

function sessionStatePath(sessionId: string | null): string {
  const safe = (sessionId ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_");
  return join(SESSION_STATE_DIR, `${safe}.json`);
}

function loadSessionState(sessionId: string | null): SessionReviewState {
  const empty: SessionReviewState = {
    turn_count_since_last_review: 0,
    last_review_at: null,
    last_message_at: null,
    last_turns_sent: 0,
    compensated_run_id: null,
    schema_version: 1,
  };
  try {
    const p = sessionStatePath(sessionId);
    if (!existsSync(p)) return empty;
    const raw = JSON.parse(readFileSync(p, "utf8"));
    return {
      turn_count_since_last_review:
        typeof raw.turn_count_since_last_review === "number" ? raw.turn_count_since_last_review : 0,
      last_review_at: typeof raw.last_review_at === "string" ? raw.last_review_at : null,
      last_message_at: typeof raw.last_message_at === "string" ? raw.last_message_at : null,
      last_turns_sent: typeof raw.last_turns_sent === "number" ? raw.last_turns_sent : 0,
      last_spawn_at: typeof raw.last_spawn_at === "string" ? raw.last_spawn_at : undefined,
      compensated_run_id: typeof raw.compensated_run_id === "string" ? raw.compensated_run_id : null,
      transcript_path: typeof raw.transcript_path === "string" ? raw.transcript_path : null,
      schema_version: 1,
    };
  } catch {
    return empty;
  }
}

/**
 * The one stranded session to review now, or null. A candidate has unreviewed turns, a saved transcript that
 * still exists, and has been idle at least `idleMs`; it is not the current session's bucket and not a Tex thread
 * bucket (those review from the thread log). Of those, the one idle longest wins. Pure over the directory it is
 * given. (public issue #2310, @rain77-work)
 */
export function pickStrandedSession(
  dir: string,
  currentBucket: string | null,
  nowMs: number,
  idleMs: number,
  fixtureRoots: string[] = fixtureRootsFor(dir),
): { bucket: string; state: SessionReviewState } | null {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return null;
  }
  const currentName = `${(currentBucket ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
  let best: { bucket: string; state: SessionReviewState; idleSince: number } | null = null;
  for (const name of names) {
    const bucket = name.slice(0, -".json".length);
    if (name === currentName || bucket.startsWith("texting-")) continue;
    let raw: Partial<SessionReviewState>;
    try {
      raw = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    const count = typeof raw.turn_count_since_last_review === "number" ? raw.turn_count_since_last_review : 0;
    const last = typeof raw.last_message_at === "string" ? Date.parse(raw.last_message_at) : NaN;
    const transcript = typeof raw.transcript_path === "string" ? raw.transcript_path : null;
    // A transcript under a temp directory is a test fixture, never a conversation (work ISA 20261202-memory-review-sweep, ISC-4).
    if (count < 1 || Number.isNaN(last) || nowMs - last < idleMs || !isReviewableTranscript(transcript, fixtureRoots)) continue;
    if (best && best.idleSince <= last) continue;
    best = {
      bucket,
      idleSince: last,
      state: {
        turn_count_since_last_review: count,
        last_review_at: typeof raw.last_review_at === "string" ? raw.last_review_at : null,
        last_message_at: raw.last_message_at as string,
        last_turns_sent: typeof raw.last_turns_sent === "number" ? raw.last_turns_sent : 0,
        last_spawn_at: typeof raw.last_spawn_at === "string" ? raw.last_spawn_at : undefined,
        compensated_run_id: typeof raw.compensated_run_id === "string" ? raw.compensated_run_id : null,
        transcript_path: transcript,
        schema_version: 1,
      },
    };
  }
  return best ? { bucket: best.bucket, state: best.state } : null;
}

/** Latest reviewer-runs.jsonl row for this transcript: the outcome of the last run this session spawned. */
export interface LastRun { runId: string; ok: boolean; ts?: string }
function lastRunFor(transcriptPath: string | null, logPath: string = RUNS_LOG_PATH): LastRun | null {
  if (!transcriptPath || !existsSync(logPath)) return null;
  try {
    const lines = readFileSync(logPath, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      try {
        const r = JSON.parse(lines[i]);
        if (r?.transcript === transcriptPath && typeof r.runId === "string") {
          return { runId: r.runId, ok: r.ok === true, ts: typeof r.ts === "string" ? r.ts : undefined };
        }
      } catch { /* malformed line — keep looking */ }
    }
  } catch { /* unreadable log — treat the run row as missing */ }
  return null;
}

/**
 * Decide the review window for this fire (public issue #1908, @jacobo-ortiz).
 * If the run failed or its row is still missing after the grace period, its
 * turns come back into the counter once. While waiting for the row, keep the
 * outstanding spawn and its turn count intact. The window is min(counter, 2×threshold)
 * and is SUBTRACTED from the counter, never zeroed, so a backlog drains over
 * several fires. Mutates `session`; returns what to send and what was restored.
 */
export function planReviewWindow(session: SessionReviewState, lastRun: LastRun | null, turnThreshold: number, nowMs = Date.now()): { turns: number; restored: number } {
  const spawn = session.last_spawn_at;
  const spawnMs = Date.parse(spawn ?? "");
  const runMs = Date.parse(lastRun?.ts ?? "");
  let failedRun = lastRun && !lastRun.ok ? lastRun.runId : null;
  if (spawn && Number.isFinite(spawnMs)) {
    if (!(runMs >= spawnMs - RUN_LOG_SKEW_MS)) {
      if (nowMs - spawnMs < RUN_LOG_GRACE_MS) return { turns: 0, restored: 0 };
      failedRun = `missing:${spawn}`;
    }
    delete session.last_spawn_at;
  } else if (session.compensated_run_id?.startsWith("missing:")) {
    const compensatedSpawn = Date.parse(session.compensated_run_id.slice("missing:".length));
    if (!(runMs >= compensatedSpawn - RUN_LOG_SKEW_MS)) failedRun = null;
  }
  let restored = 0;
  if (failedRun !== null && failedRun !== session.compensated_run_id && session.last_turns_sent > 0) {
    restored = session.last_turns_sent;
    session.turn_count_since_last_review += restored;
    session.compensated_run_id = failedRun;
  }
  const turns = Math.min(session.turn_count_since_last_review, Math.max(1, 2 * turnThreshold));
  session.turn_count_since_last_review -= turns;
  session.last_turns_sent = turns;
  return { turns, restored };
}

function saveSessionState(sessionId: string | null, state: SessionReviewState): void {
  invariant(Number.isInteger(state.turn_count_since_last_review) && state.turn_count_since_last_review >= 0, `session turn counter must be a non-negative integer, got ${state.turn_count_since_last_review}`);
  invariant(Number.isInteger(state.last_turns_sent) && state.last_turns_sent >= 0, `last_turns_sent must be a non-negative integer, got ${state.last_turns_sent}`);
  const p = sessionStatePath(sessionId);
  mkdirSync(dirname(p), { recursive: true });
  atomicWriteText(p, JSON.stringify(state, null, 2) + "\n", 0o600);
}

/**
 * Drop per-session files untouched for SESSION_STATE_TTL_MS. Called only when a
 * review actually fires — rare enough to keep Stop cheap, frequent enough that
 * the directory cannot grow without bound. Never removes the current session's
 * file, and never throws.
 */
function pruneSessionStates(currentPath: string, nowMs: number): void {
  try {
    if (!existsSync(SESSION_STATE_DIR)) return;
    for (const name of readdirSync(SESSION_STATE_DIR)) {
      if (!name.endsWith(".json")) continue;
      const p = join(SESSION_STATE_DIR, name);
      if (p === currentPath) continue;
      try {
        if (nowMs - statSync(p).mtimeMs > SESSION_STATE_TTL_MS) unlinkSync(p);
      } catch { /* skip this file */ }
    }
  } catch { /* best-effort */ }
}

/** Where the memory-review-sweep Workflow is installed, it owns ended conversations and the stranded pick stands down,
 *  so the two never review the same session at once (work ISA 20261202-memory-review-sweep, Neon finding 3). */
function sweepInstalled(): boolean {
  return existsSync(pathResolve(CLAUDE_ROOT, "LIFEOS/USER/WORKFLOWS/memory-review-sweep.workflow.yaml"));
}

function minutesSince(iso: string | null, nowMs: number): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (nowMs - t) / 60_000);
}

function logFire(payload: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(FIRE_LOG_PATH), { recursive: true });
    appendFileSync(FIRE_LOG_PATH, JSON.stringify(payload) + "\n", "utf8");
  } catch { /* best-effort */ }
}

/**
 * Claude Code hands every Stop hook a JSON payload on stdin carrying
 * session_id and transcript_path — the identity of the session that just
 * fired. Read it so the reviewer analyzes THIS session's transcript instead
 * of guessing via globally-newest-mtime, which grabs a concurrent session's
 * transcript whenever two sessions overlap (public issue #1495, @christauff).
 * `input` is the whole payload — the subagent guard reads its agent stamp, the
 * only marker a forked subagent sets (public PR #1958, @theNetworkChuck).
 */
function readHookInput(): { sessionId: string | null; transcriptPath: string | null; input: unknown } {
  try {
    const raw = readFileSync(0, "utf8");
    if (!raw.trim()) return { sessionId: null, transcriptPath: null, input: null };
    const j = JSON.parse(raw);
    return {
      sessionId: typeof j.session_id === "string" ? j.session_id : null,
      transcriptPath: typeof j.transcript_path === "string" ? j.transcript_path : null,
      input: j,
    };
  } catch {
    return { sessionId: null, transcriptPath: null, input: null };
  }
}

/**
 * The reviewer's argv. A text on the principal's own line starts a fresh session, so its transcript holds that
 * one text; the reviewer reads the principal thread's log instead, every text since its last run (Tex ISA F19,
 * ISC-246). Only the thread directory (a hash) crosses the argv, never the number. Any other session keeps its
 * transcript.
 */
export function reviewerArgs(
  turnsReviewed: number,
  transcriptPath: string | null,
  env: Record<string, string | undefined> = process.env,
  threadRoot?: string,
): string[] {
  const args = [REVIEWER_PATH, "review", "--turns", String(turnsReviewed)];
  const thread = reviewThread(env, threadRoot);
  if (thread) args.push("--thread", thread);
  else if (transcriptPath && existsSync(transcriptPath)) args.push("--input", transcriptPath);
  return args;
}

function reviewThread(env: Record<string, string | undefined>, threadRoot?: string): string | null {
  const sender = env.LIFEOS_TEXTING_SESSION;
  return sender ? principalThreadDir(sender, threadRoot) : null;
}

/**
 * `otherSession`: the review is of a stranded session, not the one whose Stop is running (public issue #2310). Its
 * reviewer gets no Tex variables, so the argv and the child both treat it as the terminal session it was, even when
 * the Stop that found it is a Tex one.
 */
export function spawnReviewer(turnsReviewed: number, transcriptPath: string | null, otherSession = false, bin = "bun"): { spawned: boolean; reason: string } {
  if (!existsSync(REVIEWER_PATH)) {
    return { spawned: false, reason: "reviewer-not-found" };
  }
  try {
    const env = claudeChildEnv(process.env); // public issue #2525, @drpaulobernardy
    if (otherSession) {
      delete env.LIFEOS_TEXTING_SESSION;
      delete env.LIFEOS_TEXTING_THREAD;
    }
    const proc = spawn(bin, reviewerArgs(turnsReviewed, transcriptPath, env), {
      env,
      stdio: "ignore",
      detached: true,
    });
    // A start that fails (ENOENT, EACCES, EAGAIN) does not throw here in Bun: the child comes back with no pid and an
    // "error" event on a later tick. Unhandled, that event crashed the hook after it had logged the fire as spawned
    // with pid=undefined. The pid check below logs it as a failed start instead; the window it was given comes back
    // through the lost-window compensation, which reads a spawn with no run row as lost. public PR #3159 (item 15), @photomohsen
    proc.on("error", () => {});
    proc.unref();
    if (proc.pid === undefined) return { spawned: false, reason: "spawn-failed: no pid" };
    return { spawned: true, reason: `pid=${proc.pid}` };
  } catch (e) {
    return { spawned: false, reason: `spawn-failed: ${(e as Error)?.message || String(e)}` };
  }
}

function fireOnStop(sessionId: string | null, transcriptPath: string | null): void {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const config = loadConfig();
  const global = loadState();
  const bucket = counterKey(sessionId);
  const session = loadSessionState(bucket);

  // Tick THIS session only. A concurrent session's Stop no longer touches it.
  session.turn_count_since_last_review += 1;
  session.last_message_at = now;
  if (transcriptPath) session.transcript_path = transcriptPath;
  const effectiveTranscript = transcriptPath ?? session.transcript_path ?? null;

  // Turn threshold: per session (has this conversation moved enough?).
  // Minute floor: global (the inference-volume guard across all sessions).
  const minutesSinceReview = minutesSince(global.last_review_at, nowMs);
  const turnsDue = session.turn_count_since_last_review >= config.turn_threshold;

  // Time-based safety net (public issue #1893, @waveman2020-sudo): the turn
  // threshold is per session, so a principal who works in many short sessions
  // never reaches it in any single one and the reviewer starves indefinitely
  // despite heavy cumulative activity. Once max_hours_since_review have passed
  // since the GLOBAL last review, partial progress in this session is enough.
  // The global minute floor below still gates the actual fire, so this can
  // widen when a review is due but can never produce a burst. A null
  // last_review_at (never reviewed) reads as infinitely stale in both terms.
  const staleDue =
    session.turn_count_since_last_review >= 1 &&
    minutesSinceReview >= config.max_hours_since_review * 60;

  // No review starts where inference is switched off (a liveness probe, a test): it could only fail, and the
  // failure spent the turns (work ISA 20261202-memory-review-sweep, ISC-5). The turns stay waiting.
  const inferenceOff = inferenceDisabled(process.env);
  const due = !inferenceOff && (turnsDue || staleDue) && minutesSinceReview >= config.min_minutes_between;

  // Plan first, write state, spawn last (public PR #2369, @0ut5ider): a review is only started once the
  // stamps that rate-limit it are on disk.
  let fire: { turns: number; restored: number; trigger: string } | null = null;
  let stranded: { bucket: string; state: SessionReviewState; turns: number; restored: number } | null = null;
  if (due) {
    // Restore a lost window once, cap it, subtract instead of zeroing (public issue #1908, @jacobo-ortiz).
    const thread = reviewThread(process.env);
    const source = thread ?? effectiveTranscript;
    const { turns, restored } = planReviewWindow(session, lastRunFor(source), config.turn_threshold, nowMs);
    if (turns > 0) {
      fire = { turns, restored, trigger: turnsDue ? "turns" : "stale" };
      session.last_review_at = now;
      if (thread !== null || (effectiveTranscript !== null && existsSync(effectiveTranscript))) {
        session.last_spawn_at = now;
      }
    }
  } else if (!inferenceOff && !sweepInstalled() && minutesSinceReview >= config.min_minutes_between) {
    // This Stop is not due but the global floor is open: review the session idle longest instead
    // (public issue #2310, @rain77-work).
    const pick = pickStrandedSession(SESSION_STATE_DIR, bucket, nowMs, config.stranded_after_hours * 3_600_000);
    if (pick) {
      const { turns, restored } = planReviewWindow(pick.state, lastRunFor(pick.state.transcript_path ?? null), config.turn_threshold, nowMs);
      if (turns > 0) {
        pick.state.last_spawn_at = pick.state.last_review_at = now;
        stranded = { ...pick, turns, restored };
      }
    }
  }
  if (fire || stranded) global.last_review_at = now;

  // Mirror for the statusline / MemoryStatus / MemoryHealthCheck / Pulse.
  // Schema is unchanged; the turn count reflects whichever session wrote last
  // and is display-only, while last_review_at above is the real rate cap.
  // Merge, never clobber: MemoryReviewer.stampLastReviewAt (PR #2032) also
  // writes last_review_at when a run completes, possibly between this hook's
  // load and save. Keep whichever stamp is later. public issue #1908, @jacobo-ortiz
  const onDisk = loadState().last_review_at;
  if (onDisk && (!global.last_review_at || Date.parse(onDisk) > Date.parse(global.last_review_at))) global.last_review_at = onDisk;
  global.turn_count_since_last_review = session.turn_count_since_last_review;
  global.last_message_at = now;
  // The global stamp (the rate cap) is written first: if a session save after it throws, the floor is closed, no
  // reviewer starts, and the session file on disk still holds its unreviewed turns.
  saveState(global);
  saveSessionState(bucket, session);
  if (stranded) saveSessionState(stranded.bucket, stranded.state);

  if (fire) {
    const { spawned, reason } = spawnReviewer(fire.turns, effectiveTranscript);
    logFire({ ts: now, turns_since_last_review: fire.turns, restored_turns: fire.restored, turns_carried: session.turn_count_since_last_review, trigger: fire.trigger, spawned, reason, session_id: sessionId, transcript_path: effectiveTranscript });
    pruneSessionStates(sessionStatePath(bucket), nowMs);
  }
  if (stranded) {
    const { spawned, reason } = spawnReviewer(stranded.turns, stranded.state.transcript_path ?? null, true);
    logFire({ ts: now, turns_since_last_review: stranded.turns, restored_turns: stranded.restored, turns_carried: stranded.state.turn_count_since_last_review, trigger: "stranded", spawned, reason, session_id: stranded.bucket, transcript_path: stranded.state.transcript_path });
  }
}

function main(): void {
  try {
    const { sessionId, transcriptPath, input } = readHookInput();
    if (isSubagent(input)) return;
    // Stops must see the previous claim before deciding whether the floor is open.
    const locked = withKernelLock(STATE_PATH + ".lock", () => fireOnStop(sessionId, transcriptPath), { deadlineMs: 2000 });
    if (!locked.ok) process.stderr.write(`MemoryReviewFire: ${locked.message}\n`);
  } catch (e) {
    process.stderr.write(`MemoryReviewFire error: ${(e as Error)?.message || String(e)}\n`);
  }
}

// Guarded so the planning function is importable by tests (public issue #1908, @jacobo-ortiz).
if (import.meta.main) main();
