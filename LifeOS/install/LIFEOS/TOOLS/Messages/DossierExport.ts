/**
 * DossierExport — one person's whole direct-chat history, written by the one binary that may read chat.db, only when
 * People asks for it (People ISA F13, ISC-97, ISC-97.2). People writes a request naming the person's text handles
 * (the export keys PeopleExport uses); the next reader run writes that person's transcript beside its state, 0600,
 * outside every repo. People's dossier build reads it once and removes it and the request (ISC-97.1), so the text
 * leaves chat.db only for the length of one build.
 *
 *   dossier-requests.json   { v: 1, requests: [{ id, keys, at, since? }] }   written by People; `since` asks for
 *                           only the messages after that time (an update, People ISA ISC-104)
 *   dossier-<id>.<ms>.jsonl one line per message, oldest first: { rowid, at, fromMe, text }; <ms> is the request's time
 *
 * Lines pass the same filters as thread context (no tapbacks, system rows, machines, excluded handles or
 * verification codes). Direct chats only, unless the request sets `groups`: then the small group chats the person is
 * in (at most SMALL_GROUP members besides the principal) come too, each line naming its sender (People ISA F15).
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { invariant } from "../Invariant.ts";
import { messageText, threadEntry, type AdmitOptions, type RawRow } from "./ChatDb.ts";
import { exportKey } from "./PeopleExport.ts";

export const DOSSIER_REQUESTS = "dossier-requests.json";
export interface DossierRequest { id: string; keys: string[]; at: string; since?: string; groups?: boolean }
export interface DossierRequests { v: 1; requests: DossierRequest[] }
/** A group line carries `group: true` and, when someone else wrote it, `from`: the sender's handle (ISC-122). */
export interface TranscriptLine { rowid: number; at: string; fromMe: boolean; text: string; group?: true; from?: string }
/** A group chat is read with a person only when it has at most this many members besides the principal (ISC-122). */
export const SMALL_GROUP = 3;

const ID = /^[a-f0-9]{16}$/;
/** A request or transcript older than this is abandoned (a build that was killed) and removed (ISC-97.1). */
export const DOSSIER_TTL_MS = 45 * 60_000;
/** A transcript is named for the one request it answers (the request's own time), so no run can read what another
 *  request asked for: not a tail as a whole history, not a killed run's leftover, not a file a reader wrote for a
 *  request that has since been replaced (ISC-104.1). */
export const transcriptName = (id: string, at: string): string => {
  invariant(ID.test(id), "dossier id is 16 hex characters");
  invariant(typeof at === "string" && !Number.isNaN(Date.parse(at)), "a request names its time");
  return `dossier-${id}.${Date.parse(at)}.jsonl`;
};
const TRANSCRIPT = /^dossier-[a-f0-9]{16}(\.[\w-]+)*\.jsonl(\.tmp)?$/;
const valid = (r: DossierRequest): boolean => typeof r.at === "string" && !Number.isNaN(Date.parse(r.at)) && (r.since === undefined || (typeof r.since === "string" && !Number.isNaN(Date.parse(r.since))));

export function readRequests(stateDir: string): DossierRequests {
  try {
    const j = JSON.parse(readFileSync(join(stateDir, DOSSIER_REQUESTS), "utf8")) as DossierRequests;
    if (j?.v === 1 && Array.isArray(j.requests)) return { v: 1, requests: j.requests.filter((r) => ID.test(r?.id) && Array.isArray(r.keys)) };
  } catch { /* no file, or unreadable: no requests */ }
  return { v: 1, requests: [] };
}

const COLUMNS = `m.ROWID AS rowid, m.guid AS guid, m.date AS date, m.is_from_me AS is_from_me,
           m.text AS text, m.attributedBody AS body,
           COALESCE(m.associated_message_type, 0) AS assoc, COALESCE(m.item_type, 0) AS item_type,
           COALESCE(m.cache_has_attachments, 0) AS att,
           h.id AS handle, c.chat_identifier AS chat, c.display_name AS chat_name, c.style AS style`;

/** One transcript line: thread context's filters, the message whole (thread context clips at 600 characters). A row
 *  whose body cannot be decoded is skipped, never fatal to the export. */
function lineOf(r: RawRow, opts: AdmitOptions): TranscriptLine | null {
  try {
    const e = threadEntry(r, opts);
    if (!e) return null;
    const whole = messageText(r);
    return { rowid: e.rowid, at: e.at, fromMe: e.fromMe, text: whole || e.text };
  } catch { return null; }
}

/** Every filtered line of the direct chats whose counterpart is one of `keys`, oldest first; with `since`, only the
 *  lines after that time (ISC-104). Pure over the db. */
export function transcriptOf(db: Database, keys: string[], opts: AdmitOptions, since?: string, groups = false): TranscriptLine[] {
  invariant(since === undefined || !Number.isNaN(Date.parse(since)), "since is a time"); // never widen to the whole history on a bad value
  const after = since ? Date.parse(since) : NaN;
  const want = new Set(keys.map((k) => exportKey(k)).filter(Boolean));
  const chats = (db.query("SELECT ROWID AS rowid, chat_identifier AS id FROM chat WHERE COALESCE(style, 45) != 43").all() as { rowid: number; id: string }[])
    .filter((c) => c.id && want.has(exportKey(c.id)));
  const seen = new Set<number>();
  const out: TranscriptLine[] = [];
  for (const chat of chats) {
    const rows = db.query(`SELECT ${COLUMNS} FROM chat_message_join cmj JOIN message m ON m.ROWID = cmj.message_id
      LEFT JOIN handle h ON h.ROWID = m.handle_id JOIN chat c ON c.ROWID = cmj.chat_id WHERE cmj.chat_id = ? ORDER BY m.ROWID`).all(chat.rowid) as RawRow[];
    for (const r of rows) {
      if (seen.has(r.rowid)) continue;
      const l = lineOf(r, opts);
      if (!l) continue;
      seen.add(r.rowid);
      out.push(l);
    }
  }
  // Small group chats the person is in, on request (ISC-122): every member's lines, each naming its sender.
  if (groups) {
    const rooms = db.query("SELECT ROWID AS rowid FROM chat WHERE style = 43").all() as { rowid: number }[];
    for (const room of rooms) {
      const members = (db.query("SELECT h.id AS id FROM chat_handle_join chj JOIN handle h ON h.ROWID = chj.handle_id WHERE chj.chat_id = ?").all(room.rowid) as { id: string }[]).map((m) => m.id);
      if (!members.length || members.length > SMALL_GROUP || !members.some((m) => want.has(exportKey(m)))) continue;
      const rows = db.query(`SELECT ${COLUMNS} FROM chat_message_join cmj JOIN message m ON m.ROWID = cmj.message_id
        LEFT JOIN handle h ON h.ROWID = m.handle_id JOIN chat c ON c.ROWID = cmj.chat_id WHERE cmj.chat_id = ? ORDER BY m.ROWID`).all(room.rowid) as RawRow[];
      for (const r of rows) {
        if (seen.has(r.rowid)) continue;
        const l = lineOf(r, opts);
        if (!l) continue;
        seen.add(r.rowid);
        invariant(l.fromMe || !!r.handle, "a group line names its sender");
        out.push({ ...l, group: true, ...(l.fromMe ? {} : { from: r.handle! }) });
      }
    }
  }
  // Messages chat.db never filed under a chat are still the person's, as the counts count them (row.chat ?? row.handle).
  const orphans = db.query(`SELECT ${COLUMNS} FROM message m JOIN handle h ON h.ROWID = m.handle_id
    LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID LEFT JOIN chat c ON c.ROWID = cmj.chat_id
    WHERE cmj.message_id IS NULL ORDER BY m.ROWID`).all() as RawRow[];
  for (const r of orphans) {
    if (seen.has(r.rowid) || !r.handle || !want.has(exportKey(r.handle))) continue;
    const l = lineOf(r, opts);
    if (!l) continue;
    seen.add(r.rowid);
    out.push(l);
  }
  const kept = Number.isNaN(after) ? out : out.filter((l) => Date.parse(l.at) > after);
  return kept.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.rowid - b.rowid));
}

export interface DossierExportResult { written: number; removed: number }

/** Write a transcript for each pending request that has none, and remove any transcript no request names (ISC-97.2). */
export function exportDossiers(db: Database, opts: AdmitOptions, stateDir: string, now = Date.now()): DossierExportResult {
  // Expired requests are ignored, never rewritten here: People owns the request file, so a request it adds while this
  // runs is never lost. The builder prunes expired entries when it next adds one.
  const requests = readRequests(stateDir).requests.filter((r) => valid(r) && now - Date.parse(r.at) < DOSSIER_TTL_MS);
  const wanted = new Set(requests.map((r) => transcriptName(r.id, r.at)));
  let removed = 0;
  for (const f of readdirSync(stateDir)) {
    if (!TRANSCRIPT.test(f)) continue;
    try {
      const stale = now - statSync(join(stateDir, f)).mtimeMs >= DOSSIER_TTL_MS;
      if (!wanted.has(f.replace(/\.tmp$/, "")) || stale) { unlinkSync(join(stateDir, f)); removed++; }
    } catch { /* removed by the build meanwhile */ }
  }
  let written = 0;
  for (const r of requests) {
    const path = join(stateDir, transcriptName(r.id, r.at));
    if (existsSync(path)) continue;
    const lines = transcriptOf(db, r.keys, opts, r.since, r.groups === true);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""), { mode: 0o600 });
    renameSync(tmp, path);
    written++;
  }
  return { written, removed };
}
