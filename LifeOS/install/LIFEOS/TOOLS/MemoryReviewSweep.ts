#!/usr/bin/env bun
/**
 * MemoryReviewSweep — reads every ended terminal conversation for memory, once.
 *
 * The Stop hook (hooks/MemoryReviewFire.hook.ts) reviews a live session every few turns on one shared 30-minute
 * clock. Sessions can finish between reviews, leaving turns unread. This sweep owns ended conversations: the memory-review-sweep Workflow runs it
 * hourly. It lists every interactive terminal conversation whose transcript and reviewer state have both been
 * quiet for idleHours, that ended within lookbackDays, and has turns no finished review covered, from the
 * reviewer's per-session state files and from Memento's episodes. It reviews them newest first, at most `limit`
 * a run, inside a time budget.
 *
 * Rules:
 * - A conversation is an interactive CLI transcript (its head carries "entrypoint":"cli", Memento's own test), not
 *   a fixture or headless job, and never one under a temp directory.
 * - Its runs never move the global last-review clock (stampGlobalClock: false), so live sessions keep their floor.
 * - Each conversation is claimed (last_spawn_at) before its review and re-checked for activity right before it; a
 *   claim younger than CLAIM_MS is skipped, and only one sweep runs at a time (a lock file).
 * - After a finished or empty review the waiting turns drop by what was read; turns that arrived during the review
 *   stay. A failed review leaves the turns and marks its run as accounted for, so the hook never restores turns
 *   an earlier review already read.
 * - Failures count only since the last finished review; MAX_FAILURES of them give a conversation up. Two failures
 *   in a row stop the run (an outage), and nothing starts where inference is switched off.
 * The summary and the Replay event carry counts only.
 *
 * CLI:
 *   bun LIFEOS/TOOLS/MemoryReviewSweep.ts list [--json]
 *   bun LIFEOS/TOOLS/MemoryReviewSweep.ts run [--limit 8] [--json] [--event]
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { getClaudeDir, installBehindSlot, slotsRootFor, systemTreeDir } from "./Paths";
import { invariant } from "./Invariant";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** lookbackDays matches the hook's 7-day pruning of state files. maxTurns bounds one prompt; older waiting turns past it are not read. */
export const SWEEP_DEFAULTS = { idleHours: 2, lookbackDays: 7, limit: 8, maxTurns: 40, maxFailures: 3, budgetMs: 12 * MINUTE };
/** A claim younger than this belongs to a review still running (the hook's or another sweep's). */
export const CLAIM_MS = 30 * MINUTE;

/** Directories whose transcripts are test fixtures, never conversations. */
export function tempRoots(): string[] {
  const roots = new Set<string>(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", tmpdir()]);
  try { roots.add(realpathSync(tmpdir())); } catch { /* gone */ }
  return [...roots];
}

const under = (p: string, roots: string[]) => roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : r + sep));

/** The temp roots to refuse for a store: none when the store itself lives under one (a test world reviews its own fixtures), else every temp root. */
export function fixtureRootsFor(storeDir: string): string[] {
  const roots = tempRoots();
  let real = storeDir;
  try { real = realpathSync(storeDir); } catch { /* not created yet */ }
  return under(storeDir, roots) || under(real, roots) ? [] : roots;
}

/** A transcript a memory review may read: a jsonl file that exists and does not live under a refused temp root. */
export function isReviewableTranscript(path: string | null | undefined, roots: string[] = tempRoots(), projects?: string[]): path is string {
  if (!path || !path.endsWith(".jsonl") || under(path, roots)) return false;
  try {
    const real = realpathSync(path);
    return !under(real, roots) && (projects === undefined || under(real, projects)) && statSync(real).isFile();
  } catch { return false; }
}

function readHead(path: string, bytes: number): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* closed */ }
  }
}

/** An interactive Claude Code session, by the same test Memento uses: its head carries the CLI entrypoint. */
export function isInteractiveTranscript(path: string): boolean {
  return readHead(path, 20_000).includes('"entrypoint":"cli"');
}

export interface SweepPaths {
  /** The reviewer's per-session state files (hooks/MemoryReviewFire.hook.ts SESSION_STATE_DIR). */
  stateDir: string;
  /** reviewer-runs.jsonl, one row per review. */
  runsLog: string;
  /** Where harness transcripts live: each holds project folders of <session id>.jsonl files. */
  projectRoots: string[];
}

export function livePaths(): SweepPaths {
  const claude = getClaudeDir();
  const roots = [join(claude, "projects")];
  const slots = slotsRootFor(process.env, homedir());
  const install = systemTreeDir(claude);
  try {
    for (const entry of readdirSync(slots, { withFileTypes: true })) {
      const slot = join(slots, entry.name);
      if (entry.isDirectory() && installBehindSlot(slot) === install) roots.push(join(slot, "projects"));
    }
  } catch { /* no slots */ }
  return {
    stateDir: join(claude, "LIFEOS/MEMORY/STATE/memory-review"),
    runsLog: join(claude, "LIFEOS/MEMORY/OBSERVABILITY/reviewer-runs.jsonl"),
    projectRoots: roots,
  };
}

/** A terminal conversation as Memento remembers it: when it ended and its session ids. */
export interface EpisodeRef { ended: number; sessions: string[] }

export async function liveEpisodes(): Promise<EpisodeRef[]> {
  const { listEpisodes, mementoDir } = await import("../MEMENTO/lib");
  const out: EpisodeRef[] = [];
  for (const s of listEpisodes(mementoDir())) {
    if (s.episode.channel !== "terminal") continue;
    const ended = Date.parse(s.episode.ended);
    const sessions = s.episode.raw.filter((p) => p.startsWith("session:")).map((p) => p.slice("session:".length)).filter((id) => UUID.test(id));
    if (Number.isFinite(ended) && sessions.length) out.push({ ended, sessions });
  }
  return out;
}

interface RunRow { transcript?: unknown; ok?: unknown; skipped?: unknown; ts?: unknown }

function runRows(path: string): RunRow[] {
  if (!existsSync(path)) return [];
  const out: RunRow[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line */ }
  }
  return out;
}

/** What the run log says about one session: the last finished review, the last empty one, failures since the last finished one. */
interface History { finishedAt: number | null; skippedAt: number | null; failures: number }

function histories(rows: RunRow[]): Map<string, History> {
  const by = new Map<string, History>();
  for (const r of rows) {
    const id = String(r.transcript ?? "").match(UUID)?.[0];
    if (!id) continue;
    const h = by.get(id) ?? { finishedAt: null, skippedAt: null, failures: 0 };
    const at = Date.parse(String(r.ts ?? ""));
    const t = Number.isFinite(at) ? at : 0;
    if (r.ok === true && r.skipped === true) h.skippedAt = Math.max(h.skippedAt ?? 0, t);
    else if (r.ok === true) { h.finishedAt = Math.max(h.finishedAt ?? 0, t); h.failures = 0; } // rows are in time order
    else if (r.ok === false && r.skipped !== true) h.failures++;
    by.set(id, h);
  }
  return by;
}

interface SessionState {
  turn_count_since_last_review: number;
  last_message_at: string | null;
  last_review_at: string | null;
  last_turns_sent: number;
  last_spawn_at?: string;
  compensated_run_id: string | null;
  transcript_path?: string | null;
  schema_version: 1;
}

function readState(path: string): SessionState | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const turns = typeof raw.turn_count_since_last_review === "number" && Number.isFinite(raw.turn_count_since_last_review) ? Math.max(0, Math.floor(raw.turn_count_since_last_review)) : 0;
    return {
      turn_count_since_last_review: turns,
      last_message_at: typeof raw.last_message_at === "string" ? raw.last_message_at : null,
      last_review_at: typeof raw.last_review_at === "string" ? raw.last_review_at : null,
      last_turns_sent: typeof raw.last_turns_sent === "number" && Number.isFinite(raw.last_turns_sent) && raw.last_turns_sent >= 0 ? Math.floor(raw.last_turns_sent) : 0,
      ...(typeof raw.last_spawn_at === "string" ? { last_spawn_at: raw.last_spawn_at } : {}),
      compensated_run_id: typeof raw.compensated_run_id === "string" ? raw.compensated_run_id : null,
      transcript_path: typeof raw.transcript_path === "string" ? raw.transcript_path : null,
      schema_version: 1,
    };
  } catch {
    return null;
  }
}

function writeState(path: string, state: SessionState): void {
  invariant(Number.isInteger(state.turn_count_since_last_review) && state.turn_count_since_last_review >= 0, "session turn counter must be a non-negative integer");
  invariant(Number.isInteger(state.last_turns_sent) && state.last_turns_sent >= 0, "last_turns_sent must be a non-negative integer");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

function realProjectRoots(roots: string[]): string[] {
  return roots.flatMap(root => {
    try {
      const profile = realpathSync(dirname(root));
      const projects = realpathSync(root);
      return projects !== profile && under(projects, [profile]) ? [projects] : [];
    } catch { return []; }
  });
}

function findTranscript(id: string, roots: string[], allowed: (path: string) => boolean): string | null {
  if (id.match(UUID)?.[0] !== id) return null;
  for (const root of roots) {
    let projects: string[];
    try { projects = readdirSync(root); } catch { continue; }
    for (const p of projects) {
      const f = join(root, p, `${id}.jsonl`);
      if (allowed(f)) return f;
    }
  }
  return null;
}

const mtime = (p: string) => { try { return statSync(p).mtimeMs; } catch { return Number.POSITIVE_INFINITY; } };

export interface Due {
  session: string;
  transcript: string;
  /** Turns to read: the waiting count from the state file, or maxTurns when only Memento knows the conversation. */
  turns: number;
  /** When the conversation went quiet (ms): the later of its last recorded turn and its transcript's last write. */
  quietSince: number;
  from: "state" | "episode";
}

export interface DueList { due: Due[]; givenUp: number; notReviewable: number; claimed: number }

export interface SweepOptions {
  now?: number;
  paths?: SweepPaths;
  episodes?: EpisodeRef[];
  tempRoots?: string[];
  idleHours?: number;
  lookbackDays?: number;
  maxTurns?: number;
  maxFailures?: number;
}

/** Every ended conversation whose turns no finished review covered, newest first. Reads files only; writes nothing. */
export function listDue(opts: SweepOptions & { episodes: EpisodeRef[] }): DueList {
  const now = opts.now ?? Date.now();
  const paths = opts.paths ?? livePaths();
  const roots = opts.tempRoots ?? fixtureRootsFor(paths.stateDir);
  const idle = (opts.idleHours ?? SWEEP_DEFAULTS.idleHours) * HOUR;
  const lookback = (opts.lookbackDays ?? SWEEP_DEFAULTS.lookbackDays) * DAY;
  const maxTurns = opts.maxTurns ?? SWEEP_DEFAULTS.maxTurns;
  const maxFailures = opts.maxFailures ?? SWEEP_DEFAULTS.maxFailures;
  const hist = histories(runRows(paths.runsLog));
  const out = new Map<string, Due>();
  let givenUp = 0, notReviewable = 0, claimed = 0;
  const failedOut = (id: string) => (hist.get(id)?.failures ?? 0) >= maxFailures;
  const inWindow = (t: number) => now - t >= idle && now - t < lookback;
  const projectRoots = realProjectRoots(paths.projectRoots);
  const allowed = (t: string | null | undefined): t is string => isReviewableTranscript(t, roots, projectRoots);
  const conversation = (t: string | null): t is string => allowed(t) && isInteractiveTranscript(t);

  // 1. The reviewer's own state: a session with turns still waiting.
  let names: string[] = [];
  try { names = readdirSync(paths.stateDir).filter((n) => n.endsWith(".json")); } catch { /* no state yet */ }
  const withState = new Map<string, SessionState>();
  for (const name of names) {
    const id = name.slice(0, -".json".length);
    if (id.match(UUID)?.[0] !== id) continue; // Tex threads and the unknown bucket review elsewhere
    const st = readState(join(paths.stateDir, name));
    if (!st) continue;
    withState.set(id, st);
    const last = Date.parse(st.last_message_at ?? "");
    if (st.turn_count_since_last_review < 1 || !Number.isFinite(last)) continue;
    const transcript = allowed(st.transcript_path) ? st.transcript_path : findTranscript(id, paths.projectRoots, allowed);
    const quiet = Math.max(last, transcript ? mtime(transcript) : 0);
    if (!inWindow(quiet)) continue;
    if (st.last_spawn_at && now - Date.parse(st.last_spawn_at) < CLAIM_MS) { claimed++; continue; }
    if (failedOut(id)) { givenUp++; continue; }
    if (!conversation(transcript)) { notReviewable++; continue; }
    out.set(id, { session: id, transcript, turns: Math.min(st.turn_count_since_last_review, maxTurns), quietSince: quiet, from: "state" });
  }

  // 2. Memento's episodes without a review or tracked turns, including legacy zero-turn sweep claims.
  for (const e of opts.episodes) {
    for (const id of e.sessions) {
      if (out.has(id)) continue;
      const state = withState.get(id);
      if (state) {
        const legacyClaim = state.turn_count_since_last_review === 0 && state.last_review_at === null
          && state.last_turns_sent === 0 && !!(state.last_spawn_at || state.compensated_run_id);
        if (!legacyClaim) continue;
        if (state.last_spawn_at && now - Date.parse(state.last_spawn_at) < CLAIM_MS) { claimed++; continue; }
      }
      const h = hist.get(id);
      if (h?.finishedAt || h?.skippedAt) continue;
      const transcript = findTranscript(id, paths.projectRoots, allowed);
      const quiet = Math.max(e.ended, transcript ? mtime(transcript) : 0);
      if (!inWindow(quiet)) continue;
      if (failedOut(id)) { givenUp++; continue; }
      if (!conversation(transcript)) { notReviewable++; continue; }
      out.set(id, { session: id, transcript, turns: maxTurns, quietSince: quiet, from: "episode" });
    }
  }
  const due = [...out.values()].sort((a, b) => b.quietSince - a.quietSince);
  invariant(due.every((d) => d.turns >= 1), "a due conversation has at least one turn to read");
  return { due, givenUp, notReviewable, claimed };
}

/** The outcome of one review, as MemoryReviewer.review reports it. */
export interface ReviewOutcome { ok: boolean; skipped?: boolean; runId?: string }
export type Reviewer = (input: { input: string; turns: number }) => Promise<ReviewOutcome>;

export interface SweepSummary {
  due: number;
  reviewed: number;
  skipped: number;
  failed: number;
  givenUp: number;
  notReviewable: number;
  /** Due when the run began but not reviewed by it: past the limit or the time budget, gone active again, or claimed. */
  remaining: number;
  /** 1 when the run stopped early: two failures in a row, or inference switched off. */
  stopped: number;
}

/** LIFEOS_INFERENCE_DISABLED as Inference.ts reads it. */
export function inferenceDisabled(env: Record<string, string | undefined>): boolean {
  const v = env.LIFEOS_INFERENCE_DISABLED;
  return !!v && v !== "0" && v.toLowerCase() !== "false";
}

function takeLock(path: string, now: number): boolean {
  mkdirSync(dirname(path), { recursive: true });
  try {
    const fd = openSync(path, "wx");
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() }));
    closeSync(fd);
    return true;
  } catch {
    // A lock older than the claim window belongs to a run that died.
    try {
      const at = Date.parse(JSON.parse(readFileSync(path, "utf8")).at);
      if (!(now - at < CLAIM_MS)) { unlinkSync(path); return takeLock(path, now); }
    } catch { /* unreadable: leave it, the next hour retries */ }
    return false;
  }
}

/** Review due conversations newest first, at most `limit`, inside the time budget. */
export async function runSweep(opts: SweepOptions & { episodes: EpisodeRef[]; review: Reviewer; limit?: number; budgetMs?: number; env?: Record<string, string | undefined>; clock?: () => number }): Promise<SweepSummary> {
  const paths = opts.paths ?? livePaths();
  const clock = opts.clock ?? (() => opts.now ?? Date.now());
  const started = clock();
  const limit = Math.max(0, Math.floor(opts.limit ?? SWEEP_DEFAULTS.limit));
  const budget = opts.budgetMs ?? SWEEP_DEFAULTS.budgetMs;
  const idle = (opts.idleHours ?? SWEEP_DEFAULTS.idleHours) * HOUR;
  const refusedRoots = opts.tempRoots ?? fixtureRootsFor(paths.stateDir);
  const projectRoots = realProjectRoots(paths.projectRoots);
  const list = listDue({ ...opts, paths, now: started });
  const summary: SweepSummary = { due: list.due.length, reviewed: 0, skipped: 0, failed: 0, givenUp: list.givenUp, notReviewable: list.notReviewable, remaining: list.due.length, stopped: 0 };
  if (inferenceDisabled(opts.env ?? process.env)) { summary.stopped = 1; return summary; }
  const lock = join(paths.stateDir, ".sweep.lock");
  if (!takeLock(lock, started)) { summary.stopped = 1; return summary; }
  try {
    let inARow = 0;
    for (const d of list.due.slice(0, limit)) {
      const now = clock();
      if (now - started > budget) break;
      if (!isReviewableTranscript(d.transcript, refusedRoots, projectRoots)) continue;
      const statePath = join(paths.stateDir, `${d.session}.json`);
      // Re-check right before reviewing: the conversation may have resumed, or another review may have claimed it.
      const before = readState(statePath);
      const lastTurn = Date.parse(before?.last_message_at ?? "");
      if (now - Math.max(Number.isFinite(lastTurn) ? lastTurn : 0, mtime(d.transcript)) < idle) continue;
      if (before?.last_spawn_at && now - Date.parse(before.last_spawn_at) < CLAIM_MS) continue;
      const base: SessionState = before ?? { turn_count_since_last_review: 0, last_message_at: new Date(d.quietSince).toISOString(), last_review_at: null, last_turns_sent: 0, compensated_run_id: null, transcript_path: d.transcript, schema_version: 1 };
      const claimAt = new Date(now).toISOString();
      // For an episode without a counter, the bounded read becomes the outstanding work.
      const countAtClaim = d.from === "episode" ? Math.max(base.turn_count_since_last_review, d.turns) : base.turn_count_since_last_review;
      const claim = { ...base, turn_count_since_last_review: countAtClaim, last_spawn_at: claimAt, transcript_path: d.transcript };
      writeState(statePath, claim);

      let outcome: ReviewOutcome;
      try { outcome = await opts.review({ input: d.transcript, turns: d.turns }); } catch { outcome = { ok: false }; }

      // Settle against what is on disk now: a turn the hook counted during the review stays waiting.
      const after = readState(statePath) ?? claim;
      const arrived = Math.max(0, after.turn_count_since_last_review - countAtClaim);
      const { last_spawn_at: _claim, ...rest } = after;
      summary.remaining--;
      if (outcome.ok) {
        inARow = 0;
        if (outcome.skipped) summary.skipped++; else summary.reviewed++;
        // The review read the newest d.turns; anything older than maxTurns is past what one review reads, and only
        // turns that arrived during it still wait.
        writeState(statePath, { ...rest, turn_count_since_last_review: arrived, last_review_at: new Date(clock()).toISOString(), last_turns_sent: d.turns, compensated_run_id: null });
      } else {
        summary.failed++;
        inARow++;
        // The turns stay waiting. The failed run is marked accounted for, so the hook never restores turns an earlier review already read.
        writeState(statePath, { ...rest, compensated_run_id: outcome.runId ?? `sweep-failed:${claimAt}` });
        if (inARow >= 2) { summary.stopped = 1; break; }
      }
    }
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
  invariant(summary.reviewed + summary.skipped + summary.failed + summary.remaining === summary.due, "every due conversation is reviewed, failed or left waiting");
  return summary;
}

async function liveReviewer(): Promise<Reviewer> {
  const { review } = await import("./MemoryReviewer");
  return async ({ input, turns }) => {
    const r = await review({ input, turns, stampGlobalClock: false });
    return { ok: r.ok === true, skipped: r.skipped === true, runId: r.runId };
  };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const json = process.argv.includes("--json");
  const episodes = await liveEpisodes();
  if (cmd === "list") {
    const l = listDue({ episodes });
    const counts = { due: l.due.length, fromState: l.due.filter((d) => d.from === "state").length, fromEpisodes: l.due.filter((d) => d.from === "episode").length, givenUp: l.givenUp, notReviewable: l.notReviewable, claimed: l.claimed };
    console.log(json ? JSON.stringify(counts) : `${counts.due} conversations due (${counts.fromState} from state, ${counts.fromEpisodes} from Memento); ${counts.givenUp} given up; ${counts.notReviewable} not conversations; ${counts.claimed} being reviewed`);
    return;
  }
  if (cmd === "run") {
    const raw = arg("--limit");
    const parsed = raw !== undefined && raw.trim() !== "" ? Number(raw) : NaN;
    const limit = Number.isInteger(parsed) && parsed >= 0 ? parsed : SWEEP_DEFAULTS.limit;
    const s = await runSweep({ episodes, review: await liveReviewer(), limit });
    if (process.argv.includes("--event")) {
      const { writeEvent } = await import("../REPLAY/index.ts");
      const w = writeEvent({
        source: "cortex", ts: new Date().toISOString(), kind: "other", severity: s.failed || s.stopped ? "low" : "info",
        title: `Memory review sweep: ${s.reviewed} reviewed, ${s.skipped} empty, ${s.failed} failed, ${s.remaining} waiting`,
        summary: `due ${s.due}, reviewed ${s.reviewed}, empty ${s.skipped}, failed ${s.failed}, given up ${s.givenUp}, not conversations ${s.notReviewable}, waiting ${s.remaining}, stopped early ${s.stopped}`,
        dedup_key: `memory-review-sweep:${new Date().toISOString().slice(0, 13)}`,
        privacy_class: "personal",
      });
      if (!w.ok) console.error(`memory-review-sweep: the event was refused (${w.refused})`);
    }
    console.log(json ? JSON.stringify(s) : `Reviewed ${s.reviewed}, empty ${s.skipped}, failed ${s.failed}, still waiting ${s.remaining} (of ${s.due} due)`);
    process.exit(s.failed > s.reviewed + s.skipped ? 1 : 0);
  }
  console.error("Usage: bun MemoryReviewSweep.ts {list|run [--limit N]} [--json] [--event]");
  process.exit(2);
}

if (import.meta.main) await main();
