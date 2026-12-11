/**
 * Nudge.ts — which sent alerts a 👍 can nudge (Vigil ISA F28).
 *
 * A session alert the running adapter could tie to a Rex pane carries meta.nudge_block. When Vigil texts it, one row
 * goes here: the window name the text shows, the pane, and the verdict kind. Relay handles the operator's authenticated tapback, then uses this
 * local 0600 ledger to match the sent alert to its pane.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { VigilEvent } from "../REPLAY/lib/refuse";
import { statePath } from "../REPLAY/lib/collectState";

export const NUDGE_FILE = "nudges.jsonl";
/** An alert older than this is no longer nudged by a 👍: the session has moved on or closed. */
export const NUDGE_TTL_MS = 24 * 3600_000;
/** The words every nudgeable alert ends on. */
export const NUDGE_OFFER = "👍 to nudge it.";
export type NudgeRow = { ts: string; name: string; block: string; kind: string };

const BLOCK = /^block:[0-9a-f-]{36}$/;
const nudgePath = () => statePath(NUDGE_FILE);

/** The nudge an event offers, from its meta; null for every other event. */
export function nudgeOf(e: Pick<VigilEvent, "meta">): Omit<NudgeRow, "ts"> | null {
  const m = e.meta ?? {};
  const block = m.nudge_block, name = m.nudge_name, kind = m.nudge_kind;
  return typeof block === "string" && BLOCK.test(block) && typeof name === "string" && name && typeof kind === "string" ? { name, block, kind } : null;
}

/** Record a sent alert's nudge. Called only after the text went out. */
export function recordNudge(e: Pick<VigilEvent, "meta">, now = new Date(), path = nudgePath()): boolean {
  const n = nudgeOf(e);
  if (!n) return false;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify({ ts: now.toISOString(), ...n }) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return true;
}

/** The nudge a tapped or answered text offers: the newest live row whose name the text shows (the longest name wins), or null. */
export function nudgeFor(text: string, now = Date.now(), path = nudgePath()): NudgeRow | null {
  if (!text.includes("nudge") || !existsSync(path)) return null;
  let best: NudgeRow | null = null;
  for (const line of readFileSync(path, "utf8").split("\n").slice(-500)) {
    let r: NudgeRow;
    try { r = JSON.parse(line); } catch { continue; }
    const age = now - Date.parse(r.ts);
    if (!(age >= 0 && age <= NUDGE_TTL_MS) || !r.name || !BLOCK.test(r.block) || !text.includes(r.name)) continue;
    if (!best || r.name.length > best.name.length || (r.name.length === best.name.length && r.ts >= best.ts)) best = r;
  }
  return best;
}
