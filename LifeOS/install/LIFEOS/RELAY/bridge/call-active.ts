/**
 * The phone-call hold (Relay F44). While {{DA_NAME}} is on a live phone call, the Mac's desktop voice stays silent: a closer
 * spoken by the desktop reaches the phone's microphone and is transcribed as the principal's words, which after the
 * passphrase carry the caller's authority.
 *
 * The bridge writes the flag from the Worker's audit facts; the Pulse voice server reads it before every clip. The
 * flag holds the call id and when the call started, never a phone number. A flag older than 45 minutes is ignored,
 * so a missed end fact never mutes the desktop for good (the Worker hangs up at 30 minutes).
 *
 * Pure node: no bridge session state, so Pulse can import the reader without loading the bridge.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { invariant } from "../../TOOLS/Invariant.ts";
import { lifeosDirFor } from "../../TOOLS/Paths.ts";

/** A flag older than this is stale and ignored. */
export const CALL_FLAG_STALE_MS = 45 * 60_000;
/** A start time this far in the future is a clock error, not a live call. */
const FUTURE_SLACK_MS = 60_000;

export interface CallFlag {
  /** The Twilio call id (CallSid), or "unknown" when the fact carried none. Never a phone number. */
  call: string;
  /** ISO time the call started. */
  since: string;
}

export type CallActivity = { kind: "start"; call: string } | { kind: "end"; call: string };

/** The flag file under the LifeOS dir for a home directory. `$HOME` first, as the voice server resolves it. */
export function phoneCallFlagPath(home: string = process.env.HOME ?? homedir(), env: Record<string, string | undefined> = process.env): string {
  return join(lifeosDirFor(env, home), "MEMORY", "STATE", "phone-call-active.json");
}

/** A call id the flag may hold: a token that starts with a letter, so a phone number can never be stored as one. */
export function callKey(raw: unknown): string {
  return typeof raw === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(raw) ? raw : "unknown";
}

/**
 * What a bridge audit fact means for the hold. An admitted incoming call starts it; either end fact stops it.
 * A refused call never starts it, and a rejected extra socket never ends it (a live call may still be on the line).
 */
export function callActivity(event: string, data: Record<string, unknown>): CallActivity | null {
  if (event === "worker_call_incoming") return data.allow === true ? { kind: "start", call: callKey(data.call) } : null;
  if (event === "worker_call_ended" || event === "worker_call_ended_before_passphrase") return { kind: "end", call: callKey(data.call) };
  return null;
}

/**
 * Apply one audit fact to the flag file. A start writes `{since, call}`, atomically, with `since` the event's own time
 * when it is valid and not in the future (so a replayed old fact is already stale). An end removes the flag only when
 * it names the call the flag holds, so one call ending never lifts the hold on a newer one. Returns what it did.
 */
export function applyCallFact(
  event: string,
  data: Record<string, unknown>,
  opts: { path?: string; now?: number; createdAt?: string } = {},
): "started" | "ended" | "kept" | null {
  const act = callActivity(event, data);
  if (!act) return null;
  const path = opts.path ?? phoneCallFlagPath();
  const now = opts.now ?? Date.now();
  if (act.kind === "start") {
    const created = opts.createdAt ? Date.parse(opts.createdAt) : NaN;
    const startMs = Number.isFinite(created) && created <= now ? created : now;
    const flag: CallFlag = { call: act.call, since: new Date(startMs).toISOString() };
    invariant(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(flag.call), "phone-call flag must hold a call id, never a number");
    invariant(Number.isFinite(Date.parse(flag.since)), "phone-call flag needs a valid start time");
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(flag) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
    return "started";
  }
  const held = readFlag(path);
  if (held && held.call !== act.call) return "kept";
  rmSync(path, { force: true });
  return "ended";
}

function readFlag(path: string): CallFlag | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (typeof raw?.call !== "string" || typeof raw?.since !== "string") return null;
    return { call: raw.call, since: raw.since };
  } catch {
    return null;
  }
}

/**
 * The live call the desktop voice must stay silent for, or null. A missing, unreadable or malformed flag is no call;
 * a flag 45 minutes old or more, or dated more than a minute ahead, is stale and is no call either.
 */
export function phoneCallActive(path: string = phoneCallFlagPath(), now: number = Date.now()): CallFlag | null {
  const flag = readFlag(path);
  if (!flag) return null;
  const start = Date.parse(flag.since);
  if (!Number.isFinite(start)) return null;
  const age = now - start;
  if (age >= CALL_FLAG_STALE_MS || age < -FUTURE_SLACK_MS) return null;
  return flag;
}
