/**
 * @version 1.0.0.0
 * Minds.ts — which thinking skills and second minds this turn used (Router ISA F46, R432-R439), kept per session in
 * MEMORY/STATE/session-minds/<session>.json for the statusline's SESSION line chips. Display only: nothing reads it to
 * start, block or ask for a skill or a model (R437).
 *
 * The one list of thinking skills lives here (R438). A skill is kept only when it is on that list and a mind only when
 * it is a known model name with a state of running, ok or failed; a later state for a mind replaces the earlier one,
 * and first appearance fixes the order. The file is the same shape of thing as Shape.ts's session-shape file and is
 * written the same way: the SESSION_ID rule, Boundary.confinedPath, Boundary.atomicWrite, invariant() before the write.
 *
 * The record functions are called by hooks and tools whose own work must not fail because of this file, so an unknown
 * name, an unsafe id, a path that leaves the folder and any filesystem error write nothing and return. A missing or torn
 * file reads as empty. The statusline reads this every second, so it imports nothing heavy. The file's own mtime is the
 * statusline's wake signal (STATUSLINE/fast/wake), so nothing else is touched.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { invariant, InvariantViolation } from "../TOOLS/Invariant";
import { atomicWrite, confinedPath } from "../TOOLS/lib/Boundary";
import { lifeosPath } from "../TOOLS/Paths";

/** The thinking skills the SESSION line counts, the one list (SkillPickRecount.ts reads it too). */
export const THINKING_SKILLS = [
  "FirstPrinciples", "Superior", "SystemsThinking", "IterativeDepth", "ApertureOscillation", "RedTeam", "Council",
  "Science", "BeCreative", "RootCauseAnalysis", "Unify", "Simplify", "BitterLessonEngineering", "Novelty",
] as const;
/** The second minds the SESSION line names. */
export const MIND_NAMES = ["Neon", "Carbon", "Sol", "Astra", "Fable", "Grok"] as const;
export const MIND_STATES = ["running", "ok", "failed"] as const;

export type MindName = (typeof MIND_NAMES)[number];
/** Who makes each mind, so the SESSION line can wear the maker's brand colours (Router ISA R452). */
export const MIND_VENDOR: Record<MindName, "anthropic" | "openai" | "google" | "xai"> = { Neon: "google", Carbon: "google", Sol: "openai", Astra: "openai", Fable: "anthropic", Grok: "xai" };
export type MindState = (typeof MIND_STATES)[number];
export type Minds = { session: string; skills: string[]; minds: { name: MindName; state: MindState; /** The process running it, while it runs: ties a finish to its own start and lets a reader see a run that died. */ pid?: number; /** This mind already answered once this turn: a later run that fails does not take that back. */ won?: true }[] };

/** A session id that is safe as one file name (the same rule as Shape.ts). */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const isSkill = (v: unknown): v is (typeof THINKING_SKILLS)[number] => typeof v === "string" && (THINKING_SKILLS as readonly string[]).includes(v);
const isName = (v: unknown): v is MindName => typeof v === "string" && (MIND_NAMES as readonly string[]).includes(v);
const isState = (v: unknown): v is MindState => typeof v === "string" && (MIND_STATES as readonly string[]).includes(v);

export function mindsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.LIFEOS_SESSION_MINDS_DIR || lifeosPath("MEMORY", "STATE", "session-minds");
}

/** The worker lane's mind name, or null for a lane that is not a second mind (opus, sonnet, gemini, anything else). */
const LANE_MINDS: Record<string, MindName> = { neon: "Neon", carbon: "Carbon", sol: "Sol", astra: "Astra", grok: "Grok" };
export function laneMind(lane: string): MindName | null {
  return Object.prototype.hasOwnProperty.call(LANE_MINDS, lane) ? LANE_MINDS[lane] : null;
}

/** How a lane run ended: ok only on a success verdict with a final answer that says something. */
export function runState(verdict: unknown, finalMessage: unknown): "ok" | "failed" {
  return verdict === "success" && typeof finalMessage === "string" && finalMessage.trim() !== "" ? "ok" : "failed";
}

const none = (session: string): Minds => ({ session, skills: [], minds: [] });
const isPid = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
/** Whether the process still runs; EPERM means it does, under another user. */
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/** A record is a few hundred bytes; anything larger is not ours and is never read. */
const MAX_BYTES = 8192;

/**
 * The session's own file: absent, or a small regular file. Null for an unsafe id, a path that leaves the folder, and
 * a symlink, a pipe or anything large at the session's name, so one session never reads or writes another's record
 * through a link and a reader never blocks on a pipe.
 */
function ownPath(session: string, dir: string): string | null {
  if (!SESSION_ID.test(session)) return null;
  const path = confinedPath(dir, `${session}.json`);
  if (path === null) return null;
  try {
    const st = lstatSync(join(resolve(dir), `${session}.json`));
    if (!st.isFile() || st.size > MAX_BYTES) return null;
  } catch { /* absent */ }
  return path;
}

/**
 * One writer at a time per session, so two minds that start together both land: a lock folder beside the file, waited
 * on for at most 400 ms and broken when older than two seconds (a writer that died holding it). No lock, no write.
 */
function locked(path: string, work: () => void): void {
  const lock = `${path}.lock`;
  const deadline = Date.now() + 400;
  for (;;) {
    try { mkdirSync(lock); break; } catch { /* held, or not ours to make */ }
    if (Date.now() > deadline) return;
    try { if (Date.now() - statSync(lock).mtimeMs > 2000) rmdirSync(lock); } catch { /* gone already */ }
    Bun.sleepSync(5);
  }
  try { work(); } finally { try { rmdirSync(lock); } catch { /* broken as stale by another writer */ } }
}

/**
 * The stored record, or an empty one when the file is missing, torn or malformed. Entries that are not on the lists are
 * dropped and repeats fold to their first place, so a hand-edited file never draws anything the writer would refuse.
 */
export function readMinds(session: string, dir: string = mindsDir()): Minds {
  const path = ownPath(session, dir);
  if (path === null) return none(session);
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as { skills?: unknown; minds?: unknown };
    const skills = [...new Set(Array.isArray(r.skills) ? r.skills.filter(isSkill) : [])];
    const minds: Minds["minds"] = [];
    if (Array.isArray(r.minds)) for (const m of r.minds) {
      if (!m || typeof m !== "object" || !isName((m as { name?: unknown }).name) || !isState((m as { state?: unknown }).state)) continue;
      const { name, pid } = m as Minds["minds"][number];
      const won = (m as { won?: unknown }).won === true || m.state === "ok";
      // A run whose process is gone never finished: it reads as failed, so a killed worker does not show as running.
      // A mind that already answered this turn stays ok through a later run that fails.
      const dead = m.state === "running" && isPid(pid) && !alive(pid);
      const state: MindState = (dead || m.state === "failed") ? (won ? "ok" : "failed") : (m as Minds["minds"][number]).state;
      const entry = { name, state, ...(state === "running" && isPid(pid) ? { pid } : {}), ...(won && state === "running" ? { won: true as const } : {}) };
      const at = minds.findIndex((x) => x.name === name);
      if (at >= 0) minds[at] = entry; else minds.push(entry);
    }
    return { session, skills, minds };
  } catch { return none(session); }
}

/** The path a write goes to, or null when the id is unsafe or the path would leave the folder. The folder is made first, so the first write has a root to confine to. */
function writablePath(session: string, dir: string): string | null {
  if (!SESSION_ID.test(session)) return null;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return ownPath(session, dir);
}

function put(path: string, m: Minds): void {
  invariant(SESSION_ID.test(m.session), `session-minds: session id must be a plain file name, got ${JSON.stringify(m.session)}`);
  invariant(m.skills.every(isSkill) && new Set(m.skills).size === m.skills.length, "session-minds: skills must be distinct names on the thinking list");
  invariant(m.minds.every((x) => isName(x.name) && isState(x.state) && (x.pid === undefined || isPid(x.pid)) && (x.won === undefined || x.won === true)) && new Set(m.minds.map((x) => x.name)).size === m.minds.length, "session-minds: minds must be distinct known names with a known state");
  atomicWrite(path, JSON.stringify({ session: m.session, skills: m.skills, minds: m.minds }) + "\n");
}

/** Runs one record function's work: a filesystem or path failure writes nothing and returns; only a broken invariant, a bug, is let through. */
function quietly(work: () => void): void {
  try { work(); } catch (e) { if (e instanceof InvariantViolation) throw e; }
}

/** Notes that this turn ran a thinking skill; a name off the list, or a second note of the same one, changes nothing. */
export function recordSkill(session: string, skill: string, dir: string = mindsDir()): void {
  quietly(() => {
    if (!isSkill(skill)) return;
    const path = writablePath(session, dir);
    if (path === null) return;
    locked(path, () => {
      const now = readMinds(session, dir);
      if (now.skills.includes(skill)) return;
      put(path, { ...now, skills: [...now.skills, skill] });
    });
  });
}

/** Notes a second mind's state; a later state for the same mind replaces the earlier one in place. */
export function recordMind(session: string, name: string, state: string, dir: string = mindsDir(), pid?: number): void {
  quietly(() => {
    if (!isName(name) || !isState(state)) return;
    const path = writablePath(session, dir);
    if (path === null) return;
    locked(path, () => {
      const now = readMinds(session, dir);
      const at = now.minds.findIndex((x) => x.name === name);
      const won = at >= 0 && (now.minds[at].won === true || now.minds[at].state === "ok");
      const kept: MindState = state === "failed" && won ? "ok" : (state as MindState);
      const entry = { name, state: kept, ...(kept === "running" && isPid(pid) ? { pid } : {}), ...(won && kept === "running" ? { won: true as const } : {}) };
      if (at >= 0 && now.minds[at].state === kept && now.minds[at].pid === entry.pid) return;
      const minds = at >= 0 ? now.minds.map((x, i) => (i === at ? entry : x)) : [...now.minds, entry];
      put(path, { ...now, minds });
    });
  });
}

/**
 * Notes how a run that was recorded as started came out. It changes only a mind already on this turn's record, so a run
 * that finishes after the next typed prompt cleared the record does not put last turn's chip back.
 */
export function endMind(session: string, name: string, state: "ok" | "failed", dir: string = mindsDir(), pid?: number): void {
  quietly(() => {
    if (!isName(name) || !isState(state) || !existsSync(dir)) return;
    const path = ownPath(session, dir);
    if (path === null) return;
    locked(path, () => {
      const now = readMinds(session, dir);
      const at = now.minds.findIndex((x) => x.name === name);
      if (at < 0) return;
      // A finish with a pid ends only the run that pid started, so an old run never ends a newer one of the same model.
      if (pid !== undefined && now.minds[at].pid !== undefined && now.minds[at].pid !== pid) return;
      const kept = state === "failed" && now.minds[at].won === true ? "ok" : state;
      if (now.minds[at].state === kept && now.minds[at].pid === undefined) return;
      put(path, { ...now, minds: now.minds.map((x, i) => (i === at ? { name, state: kept } : x)) });
    });
  });
}

/** Empties this session's record at a new turn. A session with nothing recorded gets no file; an emptied one keeps its file, so its mtime wakes the statusline. */
export function clearMinds(session: string, dir: string = mindsDir()): void {
  quietly(() => {
    if (!existsSync(dir)) return;
    const path = ownPath(session, dir);
    if (path === null) return;
    locked(path, () => {
      const now = readMinds(session, dir);
      if (!now.skills.length && !now.minds.length) return;
      put(path, none(session));
    });
  });
}
