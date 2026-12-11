/**
 * PeopleExport — what People needs from the full text history, written by the one binary that may read chat.db
 * (People ISA F12, ISC-90 to ISC-91). People never opens chat.db; it reads these two files.
 *
 *   people-texts.json         counts only: per counterpart handle, per UTC day, direct texts in and out with the
 *                             last time, a separate count of group messages the handle sent, and the handle's first
 *                             date. Built from its own rowid checkpoint, so a run reads only new rows.
 *   people-texts-recent.json  the last 30 lines of each direct chat that was two-way within the last year, through the
 *                             same filters as thread context; rewritten at most once a day. Text, so it lives here
 *                             (0600, outside every repo) and nowhere else.
 *
 * Days are UTC so a trip never re-buckets a day and changes its ref. Exclusions bind what is already stored: an
 * excluded handle is dropped from both files on every run.
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { invariant } from "../Invariant.ts";
import { appleDate, chatHistory, isShortCode, normHandle, threadEntry, type AdmitOptions, type ChatRef } from "./ChatDb.ts";

export const PEOPLE_TEXTS = "people-texts.json";
export const PEOPLE_RECENT = "people-texts-recent.json";
const RECENT_LINES = 30;
const RECENT_EVERY_MS = 20 * 3600_000;
const BATCH = 20_000;

/** One handle's counts: days → [direct in, direct out, last ISO], group messages it sent, and its first date. */
export interface HandleCounts { first: string; group: number; days: Record<string, [number, number, string]> }
export interface TextCounts { v: 2; cursor: number; at: string; handles: Record<string, HandleCounts> }
export interface RecentLine { at: string; fromMe: boolean; text: string }
export interface RecentTexts { v: 2; at: string; handles: Record<string, RecentLine[]> }

interface LeanRow { rowid: number; date: number; is_from_me: number; assoc: number; item_type: number; handle: string | null; chat: string | null; style: number | null }

const excludedSet = (opts: AdmitOptions) => new Set(opts.excludeHandles.map(normHandle).filter(Boolean));

/** A handle as People matches it: an email keeps its dots (normHandle strips them, which breaks the address); a phone
 *  is normHandle's digits. Exclusions still compare on normHandle, as everywhere else in the reader. */
export const exportKey = (h: string): string => (h.includes("@") ? h.trim().toLowerCase() : normHandle(h));
const isExcluded = (key: string, excluded: Set<string>) => excluded.has(normHandle(key)) || isShortCode(key);

function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** The counterpart of one row and which side it counts on, or null for a row that is not a person's text. */
export function countOf(row: LeanRow, excluded: Set<string>): { key: string; group: boolean; out: boolean } | null {
  if (row.assoc !== 0 || row.item_type !== 0) return null; // tapbacks, edits, group events
  const group = row.style === 43;
  // A direct chat's counterpart is the chat itself, both ways; in a group only what the handle itself sent counts.
  const who = group ? (row.is_from_me ? null : row.handle) : (row.chat ?? row.handle);
  if (!who) return null;
  const key = exportKey(who);
  if (!key || isExcluded(key, excluded)) return null;
  return { key, group, out: !group && row.is_from_me === 1 };
}

/** Fold rows into the counts. Pure: the tests drive it with fixture rows. */
export function foldRows(counts: TextCounts, rows: LeanRow[], excluded: Set<string>): number {
  let n = 0;
  for (const row of rows) {
    const c = countOf(row, excluded);
    if (c) {
      const at = appleDate(row.date);
      const h = counts.handles[c.key] ??= { first: at, group: 0, days: {} };
      if (at < h.first) h.first = at;
      if (c.group) h.group++;
      else {
        const cell = h.days[at.slice(0, 10)] ??= [0, 0, at];
        cell[c.out ? 1 : 0]++;
        if (at > cell[2]) cell[2] = at;
      }
      n++;
    }
    counts.cursor = Math.max(counts.cursor, row.rowid);
  }
  return n;
}

function leanRowsAfter(db: Database, cursor: number): LeanRow[] {
  return db.query(`
    SELECT m.ROWID AS rowid, m.date AS date, m.is_from_me AS is_from_me,
           COALESCE(m.associated_message_type, 0) AS assoc, COALESCE(m.item_type, 0) AS item_type,
           h.id AS handle, c.chat_identifier AS chat, c.style AS style
    FROM message m
    LEFT JOIN handle h ON h.ROWID = m.handle_id
    LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
    LEFT JOIN chat c ON c.ROWID = cmj.chat_id
    WHERE m.ROWID > ?
    GROUP BY m.ROWID ORDER BY m.ROWID LIMIT ?`).all(cursor, BATCH) as LeanRow[];
}

/** Direct chats with a message each way in the last year. */
function twoWayChats(db: Database, sinceAppleNs: number): ChatRef[] {
  return db.query(`
    SELECT c.ROWID AS rowid, c.chat_identifier AS id, c.display_name AS name, c.style AS style
    FROM chat c JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID JOIN message m ON m.ROWID = cmj.message_id
    WHERE COALESCE(c.style, 45) != 43 AND m.date >= ? AND COALESCE(m.associated_message_type, 0) = 0
    GROUP BY c.ROWID HAVING SUM(m.is_from_me = 1) > 0 AND SUM(m.is_from_me = 0) > 0`).all(sinceAppleNs) as ChatRef[];
}

export interface ExportResult { handles: number; counted: number; recent: number | null; cursor: number }

/** Bring both files up to date. Throws on failure; the caller keeps that from ever failing the reader run (ISC-90.2). */
export function exportPeople(db: Database, opts: AdmitOptions, stateDir: string, now = Date.now()): ExportResult {
  const excluded = excludedSet(opts);
  const countsPath = join(stateDir, PEOPLE_TEXTS);
  const prior = readJson<TextCounts>(countsPath);
  // v2: email keys keep their dots. Any older file is recounted from the start.
  const counts: TextCounts = prior?.v === 2 && Number.isInteger(prior.cursor) ? prior : { v: 2, cursor: 0, at: "", handles: {} };
  // An exclusion added since the last run binds the stored counts too (ISC-90.1).
  for (const k of Object.keys(counts.handles)) if (isExcluded(k, excluded)) delete counts.handles[k];
  let counted = 0;
  for (;;) {
    const rows = leanRowsAfter(db, counts.cursor);
    if (!rows.length) break;
    counted += foldRows(counts, rows, excluded);
    if (rows.length < BATCH) break;
  }
  counts.at = new Date(now).toISOString();
  invariant(Number.isInteger(counts.cursor) && counts.cursor >= (prior?.v === 2 ? prior.cursor : 0), "people export cursor never moves backwards");
  writeJson(countsPath, counts);

  const recentPath = join(stateDir, PEOPLE_RECENT);
  let recent: number | null = null;
  const stored = readJson<RecentTexts>(recentPath);
  const fresh = existsSync(recentPath) && now - statSync(recentPath).mtimeMs < RECENT_EVERY_MS && stored?.v === 2;
  if (fresh && stored) {
    // Not due, but an exclusion still binds the stored lines today.
    const drop = Object.keys(stored.handles).filter((k) => isExcluded(k, excluded));
    if (drop.length) { for (const k of drop) delete stored.handles[k]; writeJson(recentPath, stored); }
  } else {
    const since = (now - 365 * 864e5 - Date.UTC(2001, 0, 1)) * 1e6;
    const out: RecentTexts = { v: 2, at: new Date(now).toISOString(), handles: {} };
    for (const chat of twoWayChats(db, since)) {
      const key = exportKey(chat.id);
      if (!key || isExcluded(key, excluded)) continue;
      const lines = chatHistory(db, chat, RECENT_LINES * 2).map((r) => threadEntry(r, opts)).filter((e): e is NonNullable<typeof e> => !!e).slice(-RECENT_LINES);
      if (lines.length) out.handles[key] = lines.map((e) => ({ at: e.at, fromMe: e.fromMe, text: e.text }));
    }
    writeJson(recentPath, out);
    recent = Object.keys(out.handles).length;
  }
  return { handles: Object.keys(counts.handles).length, counted, recent, cursor: counts.cursor };
}
