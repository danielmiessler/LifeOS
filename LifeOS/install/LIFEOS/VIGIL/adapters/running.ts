/** Running work that lost its owner or ran past its deadline. Reads SessionTree's verdicts, never its own: the board state every live session saves, the machine-wide dead-session stragglers, and the process count. Exceptions only, as episodes; routine reaps stay silent. @version 0.0.2.1 — re-check fixes: agent and process keys apart, first sighting as the occurrence. 0.2.0 — audit fixes: per-episode story key, two-read persistence, hard ceiling, kind-free keys, executable-only process labels. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { collectConfig } from "../../REPLAY/lib/collectConfig";
import type { VigilEvent } from "../../REPLAY/lib/refuse";
import { readJson, statePath } from "../../REPLAY/lib/collectState";
import { STATE_DIR, deadSessionStragglers, fmtAge, readProcs, sessionTurns, type Proc, type Straggler, type TurnVerdict } from "../../TOOLS/SessionTree";
import { activeRuns, type ActiveRun } from "../../WORKFLOWS/engine/workflow-ops";
import { clip, clock, event, need, requireSource, withCursor } from "./common";
import { blockOfPid, paneName, paneOfBlock } from "../../TOOLS/RexPane";
import { readSessionIdentity } from "../../../hooks/lib/session-identity";
import { NUDGE_OFFER } from "../Nudge";

/** name: how {{PRINCIPAL_NAME}} knows the session (its Rex window label, or its own session name); block: the Rex pane, when one was found (Vigil ISA F28). */
type Seen = { kind: string; label: string; ageS: number; session: string; pid: number | null; reads: number; firstSeen: string; name?: string; place?: "window" | "session"; block?: string; cause?: string };
/** Where a session lives, as {{PRINCIPAL_NAME}} sees it. */
export type Where = { name: string; place: "window" | "session"; block?: string };
export type WhereOf = (pid: number | null, session: string) => Where | null;
/** The Rex window the process runs in (REX_BLOCK in its environment), else the session's own name, else nothing: never its id (F28). */
export const whereOf: WhereOf = (pid, session) => {
  const block = blockOfPid(pid);
  const pane = block ? paneOfBlock(block) : null;
  if (pane) return { name: paneName(pane), place: "window", block: pane.block };
  let named: string | null = null;
  try { named = session ? readSessionIdentity(session).name : null; } catch { named = null; }
  return named ? { name: named, place: "session" } : null;
};
const noWhere: WhereOf = () => null;
export type Snapshot = { at: string; procs: number; baseline: number; over: boolean; exploding: boolean; since: string | null; top: string; stragglers: Record<string, Seen> };

/** A live session's plugin rewrites its tree every few seconds; one older than this belongs to a session that ended. */
const FRESH_MS = 2 * 60_000;
/** Every straggler must be seen on two reads this far apart before it is news: a finished session's last tree, and a stray the plugin reaps within seconds, never qualify. */
const PERSIST_MS = 2 * 60_000;
/** OrphanReaper clears dead sessions every 15 minutes from 10 minutes old, so a younger one is still in its queue. */
const DEAD_SESSION_NEWS_S = 30 * 60;
const LOOK = "Look: bun LIFEOS/TOOLS/SessionTree.ts show --session <id>, or ps -axo pid,ppid,etime,command.";
/** Workflows decides a run is overdue (its own deadline_at); the adapter only carries that verdict. */
const WF = "wf:";
const TURN = "turn:";
/** A broken run ledger degrades only this leg, never the process-explosion and straggler reads beside it. */
export function overdueRuns(now: Date, read: (now: number) => ActiveRun[] = (at) => activeRuns(undefined, undefined, at)): ActiveRun[] {
  try { return read(now.getTime()).filter((r) => r.overdue); }
  catch (error) { console.error(`running: workflow runs unreadable, overdue check skipped this read: ${error instanceof Error ? error.message : String(error)}`); return []; }
}

const policy = () => ((collectConfig() as any).adapters?.running ?? {}) as { explosionMin?: number; explosionMultiple?: number; explosionCeiling?: number };
const short = (session: string) => session ? session.slice(0, 8) : "unknown";
const harness = (s: Seen) => (s.label.startsWith("Codex turn") ? "Codex" : "Claude");
/** The subject of a title: the quoted name {{PRINCIPAL_NAME}} sees in Rex, else "A Claude session" (F28: never an id or a pid). */
const who = (s: Seen) => (s.name ? `"${s.name}"` : `A ${harness(s)} session`);
/** The same inside a sentence. */
const whereIn = (s: Seen) => (s.name ? `the "${s.name}" ${s.place ?? "session"}` : `a ${harness(s)} session`);
const sentence = (t: string | undefined) => { const x = (t ?? "").trim().replace(/[.\s]+$/, ""); return x ? `${x.charAt(0).toUpperCase()}${x.slice(1)}.` : ""; };
const join_ = (...parts: string[]) => parts.filter(Boolean).join(" ");
/** A turn alert tied to a pane ends on the nudge offer and carries what Relay needs to type into it; machinery stays in meta, out of the text. */
function shaped(e: VigilEvent, s: Seen, nudge: boolean): VigilEvent {
  const meta: NonNullable<VigilEvent["meta"]> = { ...(e.meta ?? {}), session: s.session || null, pid: s.pid };
  if (nudge && s.block && s.name) Object.assign(meta, { nudge_block: s.block, nudge_name: s.name, nudge_kind: s.kind });
  return { ...e, meta };
}
const offer = (s: Seen) => (s.block && s.name ? NUDGE_OFFER : "");
const exe = (command: string) => (command.split(/\s+/)[0] ?? "").split("/").pop() || "?";
/** One identity per process, keyed by its pid. Agents are not watched here: their status is native. */
const keyOf = (s: Straggler) => `${short(s.session ?? "")}:pid-${s.pid ?? s.label}`;
/** Process labels carry arguments (paths, hosts), so only the executable name leaves the machine. */
const labelOf = (s: Straggler) => exe(s.label);

/** Every straggler the plugin saved for a session written in the last FRESH_MS. A missing directory is a blind read, never an empty one. */
export function sessionVerdicts(dir = STATE_DIR, now = Date.now()): Straggler[] {
  requireSource(dir, `session-tree state dir ${dir}`);
  const out: Straggler[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const path = join(dir, f);
    try { if (now - statSync(path).mtimeMs > FRESH_MS) continue; } catch { continue; }
    let t: { session?: string; stragglers?: Straggler[] };
    try { t = JSON.parse(readFileSync(path, "utf8")); } catch { continue; } // a tree mid-rename is read next tick
    need(Array.isArray(t.stragglers), `${f} carries stragglers`);
    for (const s of t.stragglers) out.push({ ...s, session: s.session ?? t.session });
  }
  return out;
}

/** The three executables with the most processes. */
export function topCommands(procs: Pick<Proc, "command">[]): string {
  const counts = new Map<string, number>();
  for (const p of procs) counts.set(exe(p.command), (counts.get(exe(p.command)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, c]) => `${n} ×${c.toLocaleString("en-US")}`).join(", ");
}

/**
 * The explosion line is max(min, multiple × baseline), capped at the ceiling so a baseline taken under load can never hide one.
 * Onset needs two reads over the line, or one read over the ceiling; it clears under 80% of the line, so a count at the line does not flap.
 */
export async function live(prev: Snapshot | null = null, procs: Proc[] = readProcs(), verdicts: Straggler[] = [...sessionVerdicts(), ...deadSessionStragglers(procs)], now = new Date(), overdue: ActiveRun[] = overdueRuns(now), turns: TurnVerdict[] = [], where: WhereOf = noWhere): Promise<Snapshot> {
  need(procs.length > 0, "process table read");
  const { explosionMin = 4000, explosionMultiple = 3, explosionCeiling = 6000 } = policy();
  const base = prev?.baseline ?? procs.length, line = Math.min(explosionCeiling, Math.max(explosionMin, explosionMultiple * base));
  const over = procs.length >= line;
  const exploding = (over && (!!prev?.over || procs.length >= explosionCeiling)) || (!!prev?.exploding && procs.length >= 0.8 * line);
  const at = now.toISOString();
  const stragglers: Record<string, Seen> = {};
  for (const s of verdicts) {
    const key = keyOf(s), before = prev?.stragglers[key];
    if (stragglers[key]) continue;
    stragglers[key] = { kind: s.kind, label: labelOf(s), ageS: s.ageS, session: s.session ?? "", pid: s.pid ?? null, reads: (before?.reads ?? 0) + 1, firstSeen: before?.firstSeen ?? at, ...placeOf(before, where, s.pid ?? null, s.session ?? "") };
  }
  for (const r of overdue) {
    const key = `${WF}${r.run_id}`, before = prev?.stragglers[key];
    stragglers[key] = { kind: "workflow-overdue", label: clip(r.workflow, 80), ageS: Math.max(0, Math.round((now.getTime() - Date.parse(r.started_at)) / 1000)), session: "", pid: null, reads: (before?.reads ?? 0) + 1, firstSeen: before?.firstSeen ?? at };
  }
  // A session's turn, judged by SessionTree (long, silent, or silent on a command). One key per turn and kind, so a turn that goes from long to silent says so once each.
  for (const t of turns) {
    const key = `${TURN}${short(t.session)}:${t.startedMs}:${t.kind}`, before = prev?.stragglers[key];
    stragglers[key] = { kind: t.kind, label: clip(t.label, 160), ageS: t.ageS, session: t.session, pid: t.pid, reads: (before?.reads ?? 0) + 1, firstSeen: before?.firstSeen ?? at, cause: clip(t.cause ?? "", 200), ...placeOf(before, where, t.pid ?? null, t.session) };
  }
  return {
    at, procs: procs.length, over, exploding, stragglers,
    baseline: over || exploding ? base : Math.round(base * 0.9 + procs.length * 0.1),
    since: exploding ? (prev?.exploding && prev.since ? prev.since : at) : null,
    top: topCommands(procs),
  };
}

/** Where a straggler lives, looked up once per key: the first read that finds it keeps it, so a tick never asks Rex twice for the same one. */
function placeOf(before: Seen | undefined, where: WhereOf, pid: number | null, session: string): Pick<Seen, "name" | "place" | "block"> {
  if (before?.name) return { name: before.name, place: before.place, ...(before.block ? { block: before.block } : {}) };
  const w = where(pid, session);
  return w ? { name: w.name, place: w.place, ...(w.block ? { block: w.block } : {}) } : {};
}

/** True once a straggler is news: seen on two reads PERSIST_MS apart, and for a dead session, old enough that OrphanReaper had its turn. */
export const qualifies = (s: Seen | undefined, at: string): boolean => !!s && s.reads >= 2 && Date.parse(at) - Date.parse(s.firstSeen) >= PERSIST_MS && (s.kind !== "dead-session" || s.ageS >= DEAD_SESSION_NEWS_S);

function describe(key: string, s: Seen): VigilEvent {
  const where = whereIn(s), age = fmtAge(s.ageS);
  switch (s.kind) {
    case "hung-hook": return shaped(event("running", key, "flagged", "medium", `Hook running too long: ${s.label}`, `A ${s.label} hook in ${where} has run ${age}, past the 10-minute line. Hooks are flagged, never killed automatically.`, "infra", null, s.firstSeen), s, false);
    case "over-deadline": return shaped(event("running", key, "flagged", "medium", `Work past its 30-minute deadline: ${s.label}`, `A ${s.label} process that ${where} started has run ${age} with no agent owning it. Its session is alive, so nothing stops it automatically; if it is not meant to keep running, stop it.`, "infra", null, s.firstSeen), s, false);
    case "workflow-overdue": { const run = key.slice(WF.length); /* occurrence is the run, never firstSeen: a run that drops out of one read and returns is the same run */ return event("running", key, "flagged", "medium", `Workflow run past its deadline: ${s.label}`, `Run ${run} of ${s.label} started ${age} ago and is past the deadline Workflows set for it, with no result in the run ledger. If it is hung, stop it: bun LIFEOS/WORKFLOWS/workflow.ts stop ${run}. Look: bun LIFEOS/WORKFLOWS/workflow.ts runs --active.`, "infra", null, run); }
    // The cause SessionTree read from evidence (ISC-30) is its own sentence, so the text drops it alone if it names machinery (ISC-31, Vigil F22).
    // F28: named by the Rex window {{PRINCIPAL_NAME}} sees, never a session id or pid, and a pane-tied alert ends on the nudge offer.
    case "silent-turn": return shaped(event("running", key, "flagged", "high", `${who(s)} looks hung: nothing written for 10+ minutes`, join_(`Nothing in ${where} has written for 10+ minutes, and it has been on one request for ${age}.`, sentence(s.cause && `it is ${s.cause}`), offer(s)), "infra", null, s.firstSeen), s, true);
    case "silent-command": return shaped(event("running", key, "flagged", "medium", `${who(s)} silent on a long command`, join_(`Nothing in ${where} has written for 10+ minutes while a command it started runs; it has been on one request for ${age}.`, sentence(s.cause && `it is ${s.cause}`), offer(s)), "infra", null, s.firstSeen), s, true);
    case "long-turn": return shaped(event("running", key, "flagged", "low", `${who(s)} has been on one request past 30 minutes`, join_(`${sentence(where).slice(0, -1)} has been on one request for ${age} and is still writing, so it is working, not hung.`, offer(s)), "infra", null, s.firstSeen), s, true);
    default: return shaped(event("running", key, "flagged", "medium", `Stray work survived its reaper: ${s.label}`, `A ${s.label} process (${s.kind}) in ${where} is ${age} old and was still there on a second read, so the reap that should have removed it did not.`, "infra", null, s.firstSeen), s, false);
  }
}

/** The 72-hour repeat hold reads the story key; without one per episode, a stripped dedup key would make every explosion the same story. */
const episode = (e: VigilEvent, since: string): VigilEvent => ({ ...e, meta: { ...(e.meta ?? {}), key: `running:processes:${since}` } });

export function diff(prev: Snapshot | undefined, next: Snapshot): VigilEvent[] {
  if (!prev) return [];
  const out: VigilEvent[] = [];
  if (next.exploding && !prev.exploding) { const since = next.since ?? next.at; out.push(episode(event("running", "processes", "exploding", "critical", `Process explosion: ${next.procs.toLocaleString("en-US")} processes`, `${next.procs.toLocaleString("en-US")} processes are running against a baseline of ${next.baseline.toLocaleString("en-US")}. Top: ${next.top}. Started ${clock(since)}. Find the parent chain of the top command and stop it. ${LOOK}`, "infra", null, since), since)); }
  if (!next.exploding && prev.exploding) { const since = prev.since ?? prev.at; out.push(episode(event("running", "processes", "cleared", "info", `Process explosion cleared at ${next.procs.toLocaleString("en-US")} processes`, `Back to ${next.procs.toLocaleString("en-US")} processes from an explosion that started ${clock(since)}. Top now: ${next.top}.`, "infra", null, since), since)); }
  for (const [key, s] of Object.entries(next.stragglers)) if (qualifies(s, next.at) && !qualifies(prev.stragglers[key], prev.at)) out.push(describe(key, s));
  return out;
}

export const read = () => withCursor("running", async () => { const procs = readProcs(), now = new Date(); return live(readJson<Snapshot | null>(statePath("cursors", "running.json"), null), procs, [...sessionVerdicts(), ...deadSessionStragglers(procs)], now, overdueRuns(now), await sessionTurns(procs, now.getTime()), whereOf); }, diff);
