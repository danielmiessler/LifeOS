/**
 * IsaSync.ts — this session's ISA and repo sync, as the statusline draws it.
 *
 * One writer: hooks/IsaCodeSyncGate.hook.ts, at every Stop (recovery passes included), from the very verdict the gate
 * enforces: each ISA the gate checked is "owed" when the gate charged it a problem, else "synced". Per repo this session
 * worked in it also records which of the session's commits are not pushed and which of its files are not committed;
 * a count is null when git could not say (no upstream, a git error), and an unknown count never draws as green.
 * One reader: the statusline's mode chips (LIFEOS/STATUSLINE/sections/Ultracode.ts), as a `wake:` input.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { invariant } from "../Invariant";

/** An all-clear record older than this draws nothing; a record that still shows debt never ages out. */
export const SYNC_TTL_MS = 30 * 60_000;
const SAFE_SESSION = /^[A-Za-z0-9_-]{1,128}$/;

export type IsaState = "synced" | "owed";
export type IsaVerdict = { isa: string; state: IsaState };
export type SyncRepo = { repo: string; isas: IsaVerdict[]; ahead: number | null; dirty: number | null; commits: string[]; files: string[] };
export type SyncRecord = { at: string; repos: SyncRepo[] };
/** `ahead` and `dirty` are null when any repo's state is unknown: the repo mark is then not drawn. */
export type SyncView = { isa: IsaState | null; ahead: number | null; dirty: number | null };

export function syncDir(root: string, env: Record<string, string | undefined> = process.env): string {
  return env.LIFEOS_ISA_SYNC_DIR || join(root, "MEMORY", "STATE", "isa-sync");
}

/** This session's file, or "" when the id cannot name one. */
export function syncPath(dir: string, sessionId: string): string {
  return SAFE_SESSION.test(sessionId ?? "") ? join(dir, `${sessionId}.json`) : "";
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const verdicts = (v: unknown): IsaVerdict[] =>
  Array.isArray(v)
    ? v.filter((x): x is IsaVerdict => !!x && typeof x.isa === "string" && (x.state === "synced" || x.state === "owed")).map((x) => ({ isa: x.isa, state: x.state }))
    : [];

export function readSync(path: string): SyncRecord | null {
  if (!path) return null;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { at?: unknown; repos?: unknown };
    if (typeof j.at !== "string" || !Array.isArray(j.repos)) return null;
    const repos = j.repos
      .filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && typeof (r as { repo?: unknown }).repo === "string")
      .map((r) => ({ repo: r.repo as string, isas: verdicts(r.isas), ahead: count(r.ahead), dirty: count(r.dirty), commits: strings(r.commits), files: strings(r.files) }));
    return { at: j.at, repos };
  } catch { return null; }
}

export function writeSync(path: string, rec: SyncRecord): void {
  invariant(path.endsWith(".json"), "isa-sync path must name a session file");
  invariant(Number.isFinite(Date.parse(rec.at)), "isa-sync record needs a valid time");
  invariant(rec.repos.every((r) => (r.ahead === null || r.ahead === r.commits.length) && (r.dirty === null || r.dirty === r.files.length)), "isa-sync counts must match their lists");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** Every repo folded into one view: any owed ISA makes it owed, counts add up, any unknown count makes both unknown. */
export function syncView(rec: SyncRecord | null, now: number): SyncView | null {
  if (!rec || rec.repos.length === 0) return null;
  const states = rec.repos.flatMap((r) => r.isas.map((i) => i.state));
  const isa: IsaState | null = states.includes("owed") ? "owed" : states.length ? "synced" : null;
  const unknown = rec.repos.some((r) => r.ahead === null || r.dirty === null);
  const ahead = unknown ? null : rec.repos.reduce((n, r) => n + (r.ahead ?? 0), 0);
  const dirty = unknown ? null : rec.repos.reduce((n, r) => n + (r.dirty ?? 0), 0);
  const debt = isa === "owed" || rec.repos.some((r) => (r.ahead ?? 0) > 0 || (r.dirty ?? 0) > 0);
  const at = Date.parse(rec.at);
  if (!debt && (!Number.isFinite(at) || now - at > SYNC_TTL_MS)) return null;
  return { isa, ahead, dirty };
}
