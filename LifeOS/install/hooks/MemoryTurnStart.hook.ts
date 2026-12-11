#!/usr/bin/env bun
/**
 * @version 2.0.2.11
 * MemoryTurnStart.hook.ts — the ONE UserPromptSubmit memory hook.
 *
 * v2.1.0 (2026-09-03): registered
 * natively on UserPromptSubmit again (the one-evening TurnStart dispatcher is
 * reverted). `run()` returns parts; the shim below assembles them under the
 * harness inline ceiling with lib/memory-delivery.ts — the ~18 KB hot layer had
 * been persisted to a file with a 2 KB preview on every injection since
 * 2026-07-03, so it is now queued per session and delivered in k/N chunks over
 * consecutive turns. Timing goes
 * to hook-timing.jsonl (lib/hook-timing.ts; `/ic hook-latency` grades it).
 *
 *   hot      — the `<lifeos-memory>` block when the inject gate says this is an
 *              injection turn (queued and chunked by TurnStart), else null
 *   fixed    — the standing-facts / corrections blocks (queued with `hot`)
 *   required — the `<lifeos-memory-delta>` / `<lifeos-memory-health>` lines
 *   ground   — the query-specific `<lifeos-ground>` block, text sessions only
 *
 * Terminal sessions use recall on demand
 * (Cortex recall, `bun LIFEOS/TOOLS/MemoryRetriever.ts "<query>"`).
 *
 * Sub-modules, each still the owner of its logic and runnable standalone:
 *   1. LoadMemory.run()         — hot-layer + standing facts + corrections
 *   2. MemoryDeltaSurface.run() — <lifeos-memory-health>? + <lifeos-memory-delta>
 *   3. getRelevantContext()     — <lifeos-ground> BM25 retrieval, text sessions (public issue #1573)
 *   4. peopleBlock()            — <lifeos-people> the card of each person the prompt names (People ISA ISC-66)
 *
 * Text sessions (Tex ISA F17, 2026-10-09): memory is content, telemetry is not.
 * The bridge puts the hot layer, standing facts and corrections in the text
 * session's system prompt, so here a text gets only its ground block: no hot
 * queue, no delta or health line, no budget notice. Other headless sessions
 * still get nothing.
 *
 * Text sessions inject private context only for the principal (release review 9.4.451.0): the people cards and the
 * ground excerpts go into a text's prompt only when the session's sender (LIFEOS_TEXTING_SESSION) is on the Relay
 * principal allowlist, read here from the root-owned pin or bridge-config.json. Any other sender, or an allowlist
 * that cannot be read, gets neither block (fail closed), whatever the bridge upstream already checked.
 *
 * Fail-open per sub-module; this module never blocks a prompt.
 */

import { run as loadMemory } from "./LoadMemory.hook";
import { run as deltaSurface } from "./MemoryDeltaSurface.hook";
import { getRelevantContext } from "../LIFEOS/TOOLS/MemoryRetriever";
// The light half only: a prompt that names no one never loads the People store (People ISA ISC-76).
import { peopleBlockFast as peopleBlock } from "../LIFEOS/PEOPLE/NamedIndex";
import { textRequest } from "../LIFEOS/TOOLS/DeliveredContext";
import { clearLedger as clearSystemDelta } from "./SystemChangeSurface.hook";
import { doctrineDir, isDoctrineAsk, markAsked } from "../LIFEOS/TOOLS/DoctrineMark";
import { chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmdirSync, statSync, type Stats } from "node:fs";
import { atomicWrite } from "../LIFEOS/TOOLS/lib/Boundary";
import { invariant } from "../LIFEOS/TOOLS/Invariant";
import { createHash } from "node:crypto";
import { dirname, join, resolve as pathResolve } from "node:path";
import { isSubagentContext as isSubagent } from './lib/subagent';
import { getClaudeDir } from "./lib/paths"; // public issue #1665 @rogdex24, #1584 @ramazanpolat — aliased resolve sites missed by the 09-03 sweep
import { readStdinJson } from "./lib/hook-stdin";
import { HookTimer } from "./lib/hook-timing";
import { EMPTY_STATE, type DeliveryState, enqueue, planEmission, acknowledgeDelivery } from "./lib/memory-delivery";
import { hookDrawn, composerCovers, extractSurfaceLines, writeSurfaceLines } from "./lib/function-hooks";
import { clearEmission, deliveredSince, readEmission, transcriptOffset, writeEmission } from "./lib/emission-receipt";
import { unlinkSync } from "node:fs";

// Headless spawns never receive telemetry notes — keep telemetry out of delivered messages. A text session still gets memory CONTENT (Tex ISA F17); every
// other headless session gets nothing. Read at call time so a test can set the channel.
export const HEADLESS = !!(process.env.LIFEOS_TEXTING_SESSION || process.env.LIFEOS_NOTIFICATION_CHANNEL === "headless");
const textingSession = () => !!process.env.LIFEOS_TEXTING_SESSION;
const otherHeadless = () => !textingSession() && process.env.LIFEOS_NOTIFICATION_CHANNEL === "headless";
if (import.meta.main && otherHeadless()) process.exit(0);

// ── Hot-layer injection gate (2026-07-11, context-window cleanup #1) ─────────
// The <lifeos-memory> block is ~1.5K tokens; injecting it EVERY prompt duplicated
// it dozens of times per session. Policy: inject on a session's FIRST prompt,
// whenever a rendered block CHANGES. SessionStart (including Claude compact)
// and Codex PostCompact reset receipts for restoration on the next prompt.
// Corrections have their own receipt and do not depend on hot-memory edits. The 🧠 delta line and
// the cadence tick remain every-turn: the visible contract is unchanged.
const CLAUDE_ROOT = getClaudeDir();
export const STATE_DIR = pathResolve(CLAUDE_ROOT, "LIFEOS/MEMORY/STATE/memory-inject");

export function sessionStatePath(sessionId: string): string {
  return pathResolve(STATE_DIR, `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

const blockHash = (block: string) => createHash("sha256").update(block).digest("hex");
export function changedMemoryBlocks(previous: string[], current: string[]): string[] {
  return current.filter(block => !previous.includes(blockHash(block)));
}

function changedBlocks(sessionId: string, current: string[]): string[] {
  const statePath = sessionStatePath(sessionId);
  let previous: string[] = [];
  try {
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    if (Array.isArray(saved.hashes) && saved.hashes.every((b: unknown) => typeof b === "string")) previous = saved.hashes;
  } catch { /* absent/legacy state replays the full context */ }
  const changed = changedMemoryBlocks(previous, current);
  if (changed.length === 0) return [];
  invariant(current.every(block => typeof block === "string"), "Memory receipts contain text blocks");
  try {
    ensurePrivateStateDir();
    writeFileSync(statePath, JSON.stringify({ hashes: current.map(blockHash) }), { mode: 0o600 });
  } catch { /* best-effort — on state failure we fall back to injecting */ }
  return changed;
}

export interface MemoryTurnOutput {
  /** The `<lifeos-memory>` block on an injection turn, else null. */
  hot: string | null;
  /** Standing-facts / corrections blocks (only present on an injection turn). */
  fixed: string[];
  /** Every-turn lines: memory health, memory delta. */
  required: string[];
  /** Query-scoped ground block (text sessions only), or null. */
  ground: string | null;
  /** The relationship cards of the people this prompt names (People ISA ISC-66), or null. */
  people?: string | null;
}

export interface MemoryTurnOptions {
  /** Evaluated right before retrieval (Max MEDIUM-4: a boolean computed earlier never saw this module's own time). True → skip. */
  skipRetrieval?: boolean | (() => boolean);
  /** People seam for tests; defaults to the People card block. */
  people?: (prompt: string) => string;
  /** Retrieval seam for tests; defaults to the BM25 retriever. */
  retrieve?: (prompt: string, sessionId: string) => { markdownBlock: string };
  /** Principal-allowlist seam for tests; defaults to principalAllowlist(). Null means unreadable (fail closed). */
  allowlist?: () => readonly string[] | null;
}

// ── Text-session sender check: private context goes to the principal only ──
/** The root-owned copy of the Relay principal allowlist (Relay F20 ISC-261); a text session cannot rewrite it. */
export const RELAY_ALLOWFROM_PIN = "/usr/local/etc/lifeos/relay-allowfrom.json";
const E164 = /^\+[0-9]{8,15}$/;
const isHandleList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0);

/** True when the pin and every directory above it is a real file or directory owned by root and not group- or
 *  world-writable, the same chain the bridge checks before it trusts the pin. */
function pinChainSafe(pin: string, file: Stats): boolean {
  if (!file.isFile()) return false;
  const chain: Stats[] = [file];
  try {
    for (let d = dirname(pin); ; d = dirname(d)) {
      const parent = lstatSync(d);
      if (!parent.isDirectory()) return false;
      chain.push(parent);
      if (d === dirname(d)) break;
    }
  } catch { return false; }
  return chain.every((st) => st.uid === 0 && (st.mode & 0o022) === 0);
}

/**
 * The Relay principal allowlist, or null when it cannot be trusted. The pin, when present, is the whole list (an
 * unsafe or malformed pin is null, never a fall back to the editable config); with no pin, bridge-config.json's
 * `allowFrom` in the text session's state directory stands, as it does for the bridge.
 */
export function principalAllowlist(
  stateDir: string = process.env.LIFEOS_TEXTING_STATE || pathResolve(CLAUDE_ROOT, "LIFEOS/USER/RELAY/state"),
  pin: string = RELAY_ALLOWFROM_PIN,
): string[] | null {
  let pinStat: Stats | null = null;
  try {
    pinStat = lstatSync(pin);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  try {
    if (pinStat) {
      if (!pinChainSafe(pin, pinStat)) return null;
      const v: unknown = JSON.parse(readFileSync(pin, "utf8"))?.allowFrom;
      return isHandleList(v) && v.every((x) => E164.test(x)) ? v : null;
    }
    const v: unknown = JSON.parse(readFileSync(join(stateDir, "bridge-config.json"), "utf8"))?.allowFrom;
    return isHandleList(v) ? v : null;
  } catch { return null; }
}

/** Whether this text session's sender is the principal. Exact handle match, as the bridge's own principal tier. */
export function textSenderIsPrincipal(sender: string | undefined, allowlist: () => readonly string[] | null = principalAllowlist): boolean {
  if (!sender) return false;
  const list = allowlist();
  return !!list && list.includes(sender);
}

const MEMORY_BLOCK_RE = /<lifeos-memory>[\s\S]*?<\/lifeos-memory>\n?/;

/** Split LoadMemory's single string into the hot block and its trailing fixed blocks. */
export function splitLoadMemory(out: string): { hot: string | null; fixed: string[] } {
  const m = MEMORY_BLOCK_RE.exec(out);
  if (!m) return { hot: null, fixed: [...out.matchAll(/<(lifeos-[a-z-]+)>[\s\S]*?<\/\1>\n?/g)].map(x => x[0]) };
  const rest = (out.slice(0, m.index) + out.slice(m.index + m[0].length)).trim();
  const fixed = rest ? [...rest.matchAll(/<(lifeos-[a-z-]+)>[\s\S]*?<\/\1>\n?/g)].map((x) => x[0]) : [];
  return { hot: m[0], fixed };
}

export function run(input: Record<string, unknown> | null, opts: MemoryTurnOptions = {}): MemoryTurnOutput {
  const empty: MemoryTurnOutput = { hot: null, fixed: [], required: [], ground: null };
  if (otherHeadless()) return empty;
  const texting = textingSession();
  // The skip lives here, after stdin, because a fork is only distinguishable by
  // the agent stamp on the payload — its env is its parent's (see lib/subagent.ts).
  // public PR #1958, @theNetworkChuck
  if (isSubagent(input)) return empty;

  const j = input ?? {};
  const sessionId = (typeof j.session_id === "string" && j.session_id) || "unknown";
  const raw = typeof j.prompt === "string" ? j.prompt : "";
  // A text's prompt carries the thread view or the delivered history before the request; retrieval searches the
  // request only, through the one shared reader (Tex ISA F19, ISC-233/234). An unframed prompt is returned whole.
  const prompt = textRequest(raw);

  // Turn boundary for the ⚙️ SYSTEM surface. It lives here because this is the
  // ONE UserPromptSubmit composer's memory leg, so it needs no new settings.json
  // entry. Reusing the existing registration also avoids a separate settings write.
  // Per-session by construction; a concurrent session's turn must not clear this one's.
  if (!texting) try { clearSystemDelta(sessionId); } catch {}
  // "From now on X" is a doctrine change: open the statusline's doctrine mark for this turn
  // (ISA 20261025-doctrine-mark). Same boundary, same reason it lives here.
  if (!texting) try { if (isDoctrineAsk(prompt)) markAsked(doctrineDir(pathResolve(getClaudeDir(), "LIFEOS")), sessionId); } catch {}

  const out: MemoryTurnOutput = { hot: null, fixed: [], required: [], ground: null };
  // A text gets private context (people cards, ground excerpts) only when its sender is the principal; checked here,
  // at the injection site, so no caller upstream has to be right for this to hold. A terminal session is the principal.
  const privateContextAllowed = !texting || textSenderIsPrincipal(process.env.LIFEOS_TEXTING_SESSION, opts.allowlist);

  if (!texting) try {
      const memory = loadMemory();
      if (memory) {
        const blocks = [...memory.matchAll(/<(lifeos-[a-z-]+)>[\s\S]*?<\/\1>\n?/g)].map(m => m[0]);
        const split = splitLoadMemory(changedBlocks(sessionId, blocks).join("\n"));
        out.hot = split.hot;
        out.fixed = split.fixed;
      }
  } catch (e) {
      process.stderr.write(`MemoryTurnStart load error: ${(e as Error)?.message || String(e)}\n`);
  }
  if (!texting) try {
    const delta = deltaSurface();
    if (delta) out.required.push(delta);
  } catch (e) {
    process.stderr.write(`MemoryTurnStart delta error: ${(e as Error)?.message || String(e)}\n`);
  }

  // Who the prompt names (People ISA ISC-66): the card of each named person, on the terminal and on a text alike, so a
  // message to someone the DA already knows is drafted knowing them. People owns the card; no name means no block.
  if (privateContextAllowed && prompt.trim().length > 0) {
    try {
      const block = (opts.people ?? peopleBlock)(prompt);
      if (block) out.people = block;
    } catch (e) {
      process.stderr.write(`MemoryTurnStart people error: ${(e as Error)?.message || String(e)}\n`);
    }
  }

  // Task-scoped retrieval (public issue #1573, @christauff), text sessions only (Tex ISA F17). Terminal sessions
  // stopped getting it on 2026-11-13 (header). Empty markdownBlock (below threshold, empty corpus) injects nothing.
  if (texting && privateContextAllowed && prompt.trim().length > 0) {
    const skip = typeof opts.skipRetrieval === "function" ? opts.skipRetrieval() : !!opts.skipRetrieval;
    if (!skip) {
      try {
        // allowStaleIndex: the prompt never waits on a freshness walk or a rebuild; the async
        // Stop hook MemoryIndexRefresh refreshes the index after the turn.
        // push: no index notes, and no note this session already received (ISC-239).
        const ground = opts.retrieve ? opts.retrieve(prompt, sessionId) : getRelevantContext(prompt, { topK: 5, threshold: 0.20, allowStaleIndex: true, push: { sessionId } });
        if (ground.markdownBlock) out.ground = `<lifeos-ground>\n${ground.markdownBlock}\n</lifeos-ground>\n`;
      } catch (e) {
        process.stderr.write(`MemoryTurnStart ground error: ${(e as Error)?.message || String(e)}\n`);
      }
    }
  }
  return out;
}

// ── Delivery queue (per session): the hot layer + standing blocks drain in chunks ──
function queuePath(sessionId: string): string {
  return sessionStatePath(sessionId).replace(/\.json$/, ".queue.json");
}

function ensurePrivateStateDir(create = true): void {
  if (create) mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const dir = lstatSync(STATE_DIR);
  if (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid())) {
    throw new Error("memory queue state directory is not owned by the current user");
  }
  if (process.platform !== "win32" && (dir.mode & 0o777) !== 0o700) chmodSync(STATE_DIR, 0o700);
}
/**
 * The session's queue, or a typed read error. Only a missing file is an empty queue: a failed read used to
 * come back empty too, so that turn planned as if nothing were pending and its write dropped the chunks still
 * on disk (public issue #2821, @Luo0oo). A file that reads but does not parse is set aside as
 * `<queue>.corrupt` so the next turn starts clean instead of failing on it for good.
 */
export type QueueRead = { ok: true; state: DeliveryState } | { ok: false; error: string };
export function readQueue(sessionId: string): QueueRead {
  const p = queuePath(sessionId);
  let raw: string;
  try {
    ensurePrivateStateDir(false);
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    const fd = openSync(p, flags);
    try {
      const file = fstatSync(fd);
      if (!file.isFile()) throw new Error("memory queue is not a regular file");
      if (process.platform !== "win32" && (file.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      raw = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, state: { ...EMPTY_STATE } };
    return { ok: false, error: `read: ${(e as Error)?.message || String(e)}` };
  }
  try {
    const q = JSON.parse(raw) as DeliveryState;
    if (q && Array.isArray(q.pending) && q.pending.every((x) => typeof x === "string")) return { ok: true, state: q };
    throw new Error("no pending list");
  } catch (e) {
    try { renameSync(p, `${p}.corrupt`); } catch { /* left in place; the next read reports it again */ }
    return { ok: false, error: `parse: ${(e as Error)?.message || String(e)}` };
  }
}
export function writeQueue(sessionId: string, state: DeliveryState): void {
  invariant(state.pending.every(part => typeof part === "string"), "Memory queue contains text");
  try {
    const p = queuePath(sessionId);
    if (state.pending.length === 0) { if (existsSync(p)) unlinkSync(p); return; }
    ensurePrivateStateDir();
    atomicWrite(p, JSON.stringify(state));
  } catch {
    forgetReceipt(sessionId);
  }
}

/** A failed or skipped delivery write must not leave a receipt claiming its blocks were queued: the next turn replays them. */
function forgetReceipt(sessionId: string): void {
  try { unlinkSync(sessionStatePath(sessionId)); } catch { /* storage unavailable */ }
}

// One read-modify-write of a session's queue at a time (public issue #2821, @Luo0oo): an ack that read the
// queue, then wrote its older snapshot back after a second prompt's compose() appended, dropped those chunks.
const QUEUE_LOCK_WAIT_MS = 1000, QUEUE_LOCK_STALE_MS = 10_000;
export function withQueueLock<T>(sessionId: string, action: () => T): { locked: true; value: T } | { locked: false } {
  const lock = `${queuePath(sessionId)}.lock`;
  const deadline = Date.now() + QUEUE_LOCK_WAIT_MS;
  for (;;) {
    try { ensurePrivateStateDir(); mkdirSync(lock); break; } catch (e) {
      // Only a held lock is worth waiting on. Any other failure (a read-only or full state dir) gives up at once,
      // and every path checks the deadline, so the loop can never spin.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() > deadline) return { locked: false };
      try { if (Date.now() - statSync(lock).mtimeMs > QUEUE_LOCK_STALE_MS) { rmdirSync(lock); continue; } } catch { continue; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return { locked: true, value: action() }; } finally { try { rmdirSync(lock); } catch { /* gone already */ } }
}

/**
 * Acknowledge that memory chunks emitted with a given emissionId were successfully
 * delivered to an accepted turn. This marks those chunks as consumed and removes them
 * from the pending queue. Idempotent: duplicate acknowledgments are no-ops.
 *
 * ISC-14: Called from the acceptance boundary (after the plugin's next() returns)
 * to ensure chunks are only marked consumed when delivery is verified.
 */
export function acknowledgeEmission(sessionId: string, emissionId: string): boolean {
  if (!emissionId) return false;
  // Read, check and write under the queue lock; an unreadable queue or a lock not taken writes nothing and
  // acknowledges nothing, so the chunks go out again (public issue #2821, @Luo0oo).
  const r = withQueueLock(sessionId, () => {
    const read = readQueue(sessionId);
    if (!read.ok) { process.stderr.write(`MemoryTurnStart ack: queue unreadable (${read.error})\n`); return false; }
    if (read.state.emissionId !== emissionId) return false; // a stale id: nothing to write
    writeQueue(sessionId, acknowledgeDelivery(read.state, emissionId));
    return true;
  });
  return r.locked && r.value;
}

/**
 * Native path (no plugin): settle the previous prompt's emission before this prompt composes (public
 * issue #2608, @nbost130). Nothing acknowledged it before, so every prompt re-sent the whole queue. The
 * receipt is acknowledged when the transcript shows this hook's output reached the conversation, or,
 * with no readable transcript, because this next prompt arrived; a prompt another hook blocked
 * delivered nothing, so its chunks stay queued and go out again. The receipt is cleared either way.
 * Returns the id it acknowledged, or "".
 */
export function settlePreviousEmission(sessionId: string, claudeDir: string = CLAUDE_ROOT): string {
  const receipt = readEmission(sessionId, claudeDir);
  if (!receipt?.emissionId) return "";
  const delivered = deliveredSince(receipt, "MemoryTurnStart.hook.ts") !== false;
  const acked = delivered && acknowledgeEmission(sessionId, receipt.emissionId);
  clearEmission(sessionId, claudeDir);
  return acked ? receipt.emissionId : "";
}

/** One turn's stdout under the ceiling. Exported for tests. */
export async function compose(input: Record<string, unknown> | null): Promise<{ stdout: string; emissionId: string; timer: HookTimer; sent?: number; pending?: number }> {
  const timer = new HookTimer("UserPromptSubmit", input as never);
  const sessionId = (typeof input?.session_id === "string" && input.session_id) || "unknown";
  const mem = await timer.timed("MemoryTurnStart", async () => {
    const m = run(input);
    return m;
  });
  if (!mem) return { stdout: "", emissionId: "", timer };
  // Function-hook era (2026-09-05): when the LifeOSHooks plugin stamped this
  // session, IT draws the 🧠 / 🩺 lines beneath the answer, so the lines are
  // handed to it through a per-session file and never asked of the model. No
  // stamp → the echo blocks go out exactly as before (the fallback path).
  if (hookDrawn(sessionId)) {
    writeSurfaceLines(sessionId, extractSurfaceLines(mem.required));
    mem.required = [];
  }
  // The people block rides with the every-turn lines, after the plugin took its own: a card is small, and a ceiling
  // that dropped it would put the DA back to writing to someone it knows as a stranger (People ISA ISC-66).
  const required = [...mem.required, ...(mem.people ? [mem.people] : [])];
  const optional = mem.ground ? [mem.ground] : [];
  // Read, append, plan and write under the queue lock (public issue #2821, @Luo0oo). An unreadable queue or a
  // lock not taken sends no chunks and writes nothing, so what is on disk stays there, and the receipt is
  // forgotten so this turn's blocks are queued again next turn.
  const r = withQueueLock(sessionId, () => {
    const read = readQueue(sessionId);
    if (!read.ok) { process.stderr.write(`MemoryTurnStart: queue unreadable (${read.error}); no chunks this turn\n`); return null; }
    let queue = read.state;
    if (mem.hot || mem.fixed.length) {
      // Preserve unfinished delivery. A newer replacement follows the older
      // snapshot, so the last complete block remains authoritative.
      const added = enqueue([...(mem.hot ? [mem.hot] : []), ...mem.fixed]);
      // ISC-14: Reset sent when new blocks arrive (indicates fresh emission context).
      // This prevents stale sent counts from persisting across turn boundaries.
      queue = { pending: [...queue.pending, ...added.pending], total: queue.total + added.total, sent: 0, emissionId: "" };
    }
    const plan = planEmission(required, queue, optional);
    writeQueue(sessionId, plan.state);
    return plan;
  });
  const plan = r.locked ? r.value : null;
  if (!plan) {
    if (!r.locked) process.stderr.write("MemoryTurnStart: queue lock not taken; no chunks this turn\n");
    if (mem.hot || mem.fixed.length) forgetReceipt(sessionId);
    const lines = planEmission(required, { ...EMPTY_STATE }, optional);
    return { stdout: lines.stdout, emissionId: "", timer, sent: 0 };
  }
  return { stdout: plan.stdout, emissionId: plan.emissionId, timer, sent: plan.state.sent, pending: plan.state.pending.length };
}

if (import.meta.main) {
  const input = await readStdinJson(1500);
  // Armed session: the LifeOSHooks plugin runs compose() through
  // HookBridge prompt-context; a second run here would inject the block twice.
  if (composerCovers(typeof input?.session_id === "string" ? input.session_id : "", "MemoryTurnStart")) process.exit(0);
  try {
    const sessionId = (typeof input?.session_id === "string" && input.session_id) || "unknown";
    settlePreviousEmission(sessionId);
    const transcript = typeof input?.transcript_path === "string" ? input.transcript_path : "";
    const offset = transcriptOffset(transcript);
    const { stdout, emissionId, timer } = await compose(input);
    if (stdout) process.stdout.write(stdout);
    if (emissionId) {
      writeEmission(sessionId, CLAUDE_ROOT, { emissionId, createdAt: new Date().toISOString(), ...(offset !== undefined ? { transcript, offset } : {}) });
    }
    timer.flush();
  } catch (e) {
    process.stderr.write(`MemoryTurnStart error: ${(e as Error)?.message || String(e)}\n`);
  }
  process.exit(0);
}
