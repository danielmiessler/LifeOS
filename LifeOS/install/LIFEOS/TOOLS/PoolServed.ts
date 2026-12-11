#!/usr/bin/env bun
/**
 * PoolServed — the served map: which pooled account the subscription router is serving each Claude Code session on,
 * and when and why it last moved that session.
 *
 * The account-pool relay writes the map on the desktop as it relays requests; the status line
 * reads it to put its arrow on the account serving this session and to show the last move. Nothing here
 * reaches another machine.
 * No credential crosses: an entry carries a session id, a slug and times, never a token.
 *
 *   bun LIFEOS/TOOLS/PoolServed.ts print       print the current map as JSON
 *   bun LIFEOS/TOOLS/PoolServed.ts age         print the map's age in seconds (exit 1 at 2 minutes or older)
 */
import { readFileSync } from "fs";
import { lifeosPath } from "./Paths.ts";

/** Entries older than this are dropped by the writer; the arrow window is 30 minutes. */
export const KEEP_MS = 60 * 60 * 1000;
export const FRESH_MS = 2 * 60_000;
/** The slug the subscription router writes when a session went out on its own login (fallback or paused); the router's LOGIN_SLUG. */
export const SERVED_LOGIN = "login";

export interface ServedEntry { prefix: string; slug: string; at: string; moved_at?: string; moved_reason?: string }
export interface ServedMap { generated_at: string; entries: ServedEntry[] }

export function servedFile(): string {
  return process.env.LIFEOS_POOL_SERVED_FILE || lifeosPath("MEMORY", "OBSERVABILITY", "pool-served.json");
}

/** The subscription router's live windows per account, read off the replies it relays. */
export function liveFile(): string {
  return process.env.LIFEOS_POOL_LIVE_FILE || lifeosPath("MEMORY", "OBSERVABILITY", "pool-live.json");
}

export function accountsFile(): string {
  return process.env.LIFEOS_ACCOUNTS_FILE || lifeosPath("MEMORY", "OBSERVABILITY", "accounts-usage.json");
}

export function readServedMap(path: string = servedFile()): ServedMap | null {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as ServedMap;
    if (!j || !Array.isArray(j.entries) || typeof j.generated_at !== "string") return null;
    return j;
  } catch {
    return null;
  }
}

/** Age of the map in ms at `now`, or null when there is no readable map. */
export function servedAgeMs(map: ServedMap | null, now: number = Date.now()): number | null {
  if (!map) return null;
  const at = Date.parse(map.generated_at);
  return Number.isFinite(at) ? now - at : null;
}

function main(): number {
  const cmd = process.argv[2] ?? "print";
  if (cmd === "print") {
    console.log(JSON.stringify(readServedMap(), null, 2));
    return 0;
  }
  if (cmd === "age") {
    const age = servedAgeMs(readServedMap());
    console.log(age === null ? "missing" : String(Math.round(age / 1000)));
    return age !== null && age < FRESH_MS ? 0 : 1;
  }
  console.error("usage: PoolServed.ts print | age");
  return 2;
}

if (import.meta.main) process.exit(main());
