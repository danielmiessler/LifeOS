/**
 * TextsLedger — the `messages` tick source (People ISA F12, ISC-92 to ISC-93). The Messages reader, the one binary
 * with Full Disk Access, exports per-handle text counts and recent lines beside its state
 * (LIFEOS/TOOLS/Messages/PeopleExport.ts). This module turns the last 730 days of those counts into `text` events,
 * one per person, UTC day and direction, so the rollup, the activity rule and the profiles count texting exactly as
 * they count mail. It also hands a person's recent lines to the profile writer.
 *
 * A handle is matched by phone key or email to exactly one record. A handle two or more records hold (a family line
 * on two cards that are not one person) lands on no one and is reported. Events carry a hashed ref, never a handle
 * or a message, and the source replaces its own events each run, so a re-matched handle moves with its person.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { phoneKey } from "./merge";
import { replaceSourceEvents } from "./store";
import type { InteractionEvent, PersonRecord } from "./types";

export const TEXT_WINDOW_DAYS = 730;
export const EXPORT_STALE_MS = 24 * 3600_000;

const stateDir = () => process.env.MESSAGES_STATE_DIR || join(homedir(), ".local", "state", "lifeos", "messages");
export const countsPath = () => join(stateDir(), "people-texts.json");
export const recentPath = () => join(stateDir(), "people-texts-recent.json");

export interface HandleCounts { first: string; group: number; days: Record<string, [number, number, string]> }
export interface TextCounts { v: 2; cursor: number; at: string; handles: Record<string, HandleCounts> }
export interface RecentLine { at: string; fromMe: boolean; text: string }

/** One comparison key for a handle: the phone key, or a lowercased email. */
export function keyOf(handle: string): string | null {
  const s = (handle ?? "").trim().toLowerCase();
  if (!s) return null;
  return s.includes("@") ? s : phoneKey(s);
}

/** Every handle key a record holds. */
export const keysOf = (r: PersonRecord): string[] =>
  [...new Set([...(r.phones ?? []).map(keyOf), ...(r.emails ?? []).map(keyOf)].filter((k): k is string => !!k))];

/** Handle key → the one record holding it; keys held by more than one record are returned apart (ISC-92.1). */
export function handleIndex(records: PersonRecord[]): { owner: Map<string, string>; shared: Set<string> } {
  const holders = new Map<string, Set<string>>();
  for (const r of records) for (const k of keysOf(r)) (holders.get(k) ?? holders.set(k, new Set()).get(k)!).add(r.id);
  const owner = new Map<string, string>();
  const shared = new Set<string>();
  for (const [k, ids] of holders) (ids.size === 1 ? owner.set(k, [...ids][0]!) : shared.add(k));
  return { owner, shared };
}

const refOf = (key: string, day: string, dir: "in" | "out") => `t:${createHash("sha256").update(key).digest("hex").slice(0, 16)}:${day}:${dir}`;

export interface TextEventsResult { events: InteractionEvent[]; matched: number; shared: number; unmatched: { key: string; days: number }[] }

/** The `text` events the export implies, against the records as they stand. Pure. */
export function textEvents(counts: TextCounts, records: PersonRecord[], now = new Date().toISOString()): TextEventsResult {
  const { owner, shared } = handleIndex(records);
  const since = new Date(Date.parse(now) - TEXT_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
  const events: InteractionEvent[] = [];
  const unmatched: { key: string; days: number }[] = [];
  let matched = 0, sharedHit = 0;
  for (const [raw, h] of Object.entries(counts.handles ?? {})) {
    const key = keyOf(raw);
    if (!key) continue;
    const days = Object.entries(h.days ?? {}).filter(([d]) => d >= since);
    if (!days.length) continue;
    if (shared.has(key)) { sharedHit++; continue; }
    const person = owner.get(key);
    if (!person) { unmatched.push({ key, days: days.length }); continue; }
    matched++;
    for (const [day, [inN, outN, last]] of days) {
      if (inN > 0) events.push({ person, kind: "text", at: last, source: "messages", ref: refOf(key, day, "in"), direction: "in" });
      if (outN > 0) events.push({ person, kind: "text", at: last, source: "messages", ref: refOf(key, day, "out"), direction: "out" });
    }
  }
  unmatched.sort((a, b) => b.days - a.days);
  return { events, matched, shared: sharedHit, unmatched };
}

export function readCounts(): TextCounts | null {
  try {
    const c = JSON.parse(readFileSync(countsPath(), "utf8")) as TextCounts;
    return c?.v === 2 && c.handles && typeof c.handles === "object" ? c : null;
  } catch { return null; }
}

/** The tick source: skipped with no export, failed when the export is over a day old, else the ledger's text events
 *  replaced with what the export implies (ISC-92, ISC-92.2). */
export function ingestTexts(records: PersonRecord[], now = new Date().toISOString()): { status?: "skipped" | "failed"; note: string } {
  if (!existsSync(countsPath())) return { status: "skipped", note: "no Messages export yet (the reader writes people-texts.json)" };
  const counts = readCounts();
  if (!counts) return { status: "failed", note: "Messages export unreadable" };
  const age = Date.parse(now) - statSync(countsPath()).mtimeMs;
  if (age > EXPORT_STALE_MS) return { status: "failed", note: `Messages export is ${Math.round(age / 3600_000)}h old; is the reader running?` };
  const r = textEvents(counts, records, now);
  const w = replaceSourceEvents("messages", r.events);
  return { note: `${r.matched} people, ${w.added} text days, ${r.shared} shared handles skipped, ${r.unmatched.length} handles unmatched` };
}

/** A person's recent direct lines from the reader's export, newest last. Terminal-and-refresh use only. */
export function recentLinesFor(r: PersonRecord, limit = 25): RecentLine[] {
  let all: Record<string, RecentLine[]>;
  try { all = (JSON.parse(readFileSync(recentPath(), "utf8")) as { handles: Record<string, RecentLine[]> }).handles ?? {}; } catch { return []; }
  const keys = new Set(keysOf(r));
  const lines = Object.entries(all).filter(([h]) => { const k = keyOf(h); return !!k && keys.has(k); }).flatMap(([, ls]) => ls);
  return lines.sort((a, b) => (a.at < b.at ? -1 : 1)).slice(-limit);
}

/** Heavy texters the export holds that no record matches, most days first (the map's closing section). */
export function unmatchedTexters(records: PersonRecord[], now = new Date().toISOString(), min = 10): { key: string; days: number }[] {
  const c = readCounts();
  return c ? textEvents(c, records, now).unmatched.filter((u) => u.days >= min) : [];
}
