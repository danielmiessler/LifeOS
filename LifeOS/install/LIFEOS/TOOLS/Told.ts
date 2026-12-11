/**
 * Told.ts — what the principal has already been told by text, across every job that texts them, and the one test
 * for whether a new text says anything they have not heard.
 *
 * A shared record catches repeated questions across jobs and briefs. Compare meaning so numbers such
 * as a street number or a clock time do not make an otherwise repeated message look fresh.
 *
 * The rules, all deterministic:
 *  - Told means sent by ANY texting job in the last 72 hours (every `<job>/sent.jsonl` under the agent-job state dir).
 *  - Same story: the words overlap (0.6 of the shorter text), or the two share most of their proper names and
 *    places (at least 4 names, 0.6 of the smaller set) with a word overlap of 0.35 or more.
 *  - A material change makes it new: a time, a date or an amount the earlier text did not have, or a change word
 *    (moved, cancelled, rescheduled …) the earlier text did not use. Street numbers, distances and counts are not.
 *  - A text with bullet lines is judged line by line: a line already told is dropped and the rest goes out; when
 *    every line was told, the whole text is held. A schedule line (one that opens on a clock time) stays told for
 *    20 hours, so a routine can appear again in the next day's brief.
 * @version 1.0.0.1
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const TOLD_WINDOW_MS = 72 * 3_600_000;
export const SCHEDULE_TOLD_WINDOW_MS = 20 * 3_600_000;
const WORD_OVERLAP = 0.6, NAME_OVERLAP = 0.6, NAME_MIN_SHARED = 4, NAME_WORD_FLOOR = 0.35;

export type SentText = { ts: string; text: string; origin: string };
export type ToldVerdict =
  | { kind: "new"; text: string }
  | { kind: "trimmed"; text: string; dropped: string[] }
  | { kind: "repeat"; matched: SentText };

const CHANGE = /\b(moved|cancel+ed|cancel+ation|reschedul\w*|postponed|delayed|changed|updated|now at|instead|declined|confirmed|accepted|signed|paid|resolved|closed)\b/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const NOT_NAMES = new Set(["i", "i'll", "i've", "i'm", "a", "an", "the", "your", "you", "you're", "you'll", "we", "it", "its", "this", "that", "these", "they", "they're", "there", "here", "and", "but", "or", "for", "from", "to", "on", "at", "in", "of", "with", "if", "no", "yes", "ok", "also", "both", "one", "two", "which", "what", "when", "where", "who", "how", "should", "want", "do", "would", "will", "it's", "added", "tomorrow", "today", "tonight", "overnight", "now", "new", "note", "reminder", "heads", "fyi", "am", "pm", "mon", "tue", "wed", "thu", "fri", "sat", "sun", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", ...MONTHS]);

const lower = (s: string): string => s.toLowerCase().replace(/[’]/g, "'");
const stripMarkup = (s: string): string => s.replace(/https?:\/\/\S+/g, " ").replace(/\*\*|__|`/g, "");

/** Word-set overlap between two texts, 0..1, over the shorter text. */
export function wordOverlap(a: string, b: string): number {
  const words = (s: string) => new Set(lower(stripMarkup(s)).replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 || /\d/.test(w)));
  return overlap(words(a), words(b));
}

function overlap(A: Set<string>, B: Set<string>): number {
  if (!A.size || !B.size) return 0;
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return both / Math.min(A.size, B.size);
}

/** Proper names and places: capitalised words that are not sentence glue, weekdays or months. */
export function names(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of stripMarkup(text).split(/[^A-Za-z0-9&'’-]+/)) {
    if (!/^[A-Z]/.test(w)) continue;
    const n = lower(w).replace(/'s$/, "");
    if (n.length > 1 && !NOT_NAMES.has(n)) out.add(n);
  }
  return out;
}

const pad = (n: string | number): string => String(n).padStart(2, "0");
/** The times, dates and amounts a text states, normalised so "6pm" and "18:00" compare equal. */
export function materialTokens(text: string): Set<string> {
  const t = lower(stripMarkup(text)), out = new Set<string>();
  for (const m of t.matchAll(/\b(\d{1,2})[:.](\d{2})\s*(am|pm|a\.m\.|p\.m\.)?/g)) {
    let h = Number(m[1]); const pm = m[3]?.startsWith("p"), am = m[3]?.startsWith("a");
    if (pm && h < 12) h += 12; if (am && h === 12) h = 0;
    if (h < 24) out.add(`t${pad(h)}:${m[2]}`);
  }
  for (const m of t.matchAll(/\b(\d{1,2})\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])/g)) {
    let h = Number(m[1]); if (m[2]!.startsWith("p") && h < 12) h += 12; if (m[2]!.startsWith("a") && h === 12) h = 0;
    if (h < 24) out.add(`t${pad(h)}:00`);
  }
  for (const m of t.matchAll(/\b\d{4}-(\d{2})-(\d{2})\b/g)) out.add(`d${m[1]}-${m[2]}`);
  for (const m of t.matchAll(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})\\b`, "g"))) out.add(`d${pad(MONTHS.indexOf(m[1]!) + 1)}-${pad(m[2]!)}`);
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})\\s+${MONTH}(?![a-z])`, "g"))) out.add(`d${pad(MONTHS.indexOf(m[2]!) + 1)}-${pad(m[1]!)}`);
  for (const m of t.matchAll(/(?:\$|€|£)\s?(\d[\d,]*(?:\.\d+)?)\s*(k|m)?\b|\b(\d[\d,]*(?:\.\d+)?)\s*(k|m)?\s*(usd|eur|gbp|dollars)\b/g)) out.add(`m${(m[1] ?? m[3])!.replace(/,/g, "")}${m[2] ?? m[4] ?? ""}`);
  return out;
}

/** A material change: a change word the earlier text lacked, or a time, date or amount it never stated. */
export function isMaterialChange(text: string, earlier: string): boolean {
  if (CHANGE.test(text) && !CHANGE.test(earlier)) return true;
  const before = materialTokens(earlier);
  return [...materialTokens(text)].some((tok) => !before.has(tok));
}

/** Same underlying story, however it was worded. */
export function sameStory(text: string, earlier: string): boolean {
  const words = wordOverlap(text, earlier);
  if (words >= WORD_OVERLAP) return true;
  if (words < NAME_WORD_FLOOR) return false;
  const A = names(text), B = names(earlier);
  let shared = 0;
  for (const n of A) if (B.has(n)) shared++;
  return shared >= NAME_MIN_SHARED && overlap(A, B) >= NAME_OVERLAP;
}

/** True when `text` retells something in `earlier` with nothing material changed. */
export const retells = (text: string, earlier: string): boolean => sameStory(text, earlier) && !isMaterialChange(text, earlier);

const BULLET = /^\s*(?:[•▪◦‣*-]|\d+[.)])\s+/;
const SCHEDULE_LINE = /^\s*(?:[•▪◦‣*-]|\d+[.)])\s+\d{1,2}[:.]\d{2}/;
/** The told texts split into the units a line is compared against: each whole text and each of its lines. */
function units(sent: SentText[]): Array<{ unit: string; from: SentText }> {
  return sent.flatMap((s) => [{ unit: s.text, from: s }, ...s.text.split("\n").filter((l) => BULLET.test(l)).map((l) => ({ unit: l, from: s }))]);
}

/**
 * The verdict for one outgoing text against what was already told. `now` bounds the windows; a sent row outside
 * the 72 h window, or with an unreadable time, is not told.
 */
export function judgeAgainstTold(text: string, sent: SentText[], now = Date.now()): ToldVerdict {
  const recent = sent.filter((s) => { const t = Date.parse(s.ts); return Number.isFinite(t) && now - t < TOLD_WINDOW_MS && now >= t - 60_000; });
  const whole = recent.find((s) => retells(text, s.text));
  if (whole) return { kind: "repeat", matched: whole };
  const lines = text.split("\n");
  const bullets = lines.filter((l) => BULLET.test(l));
  if (bullets.length === 0) return { kind: "new", text };
  const pool = units(recent);
  const dropped: string[] = [];
  const kept = lines.filter((line) => {
    if (!BULLET.test(line)) return true;
    const window = SCHEDULE_LINE.test(line) ? SCHEDULE_TOLD_WINDOW_MS : TOLD_WINDOW_MS;
    const told = pool.some((u) => now - Date.parse(u.from.ts) < window && retells(line, u.unit));
    if (told) dropped.push(line.trim());
    return !told;
  });
  if (dropped.length === 0) return { kind: "new", text };
  if (dropped.length === bullets.length) return { kind: "repeat", matched: recent.find((s) => dropped.some((d) => retells(d, s.text) || s.text.split("\n").some((l) => retells(d, l)))) ?? recent[0]! };
  return { kind: "trimmed", text: kept.join("\n"), dropped };
}

/** Every text any texting job sent: each `<job>/sent.jsonl` under `stateDir`, malformed rows skipped. */
export function readSentTexts(stateDir: string): SentText[] {
  if (!existsSync(stateDir)) return [];
  const out: SentText[] = [];
  for (const job of readdirSync(stateDir)) {
    const path = join(stateDir, job, "sent.jsonl");
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { ts?: unknown; text?: unknown };
        if (typeof e.ts === "string" && typeof e.text === "string") out.push({ ts: e.ts, text: e.text, origin: job });
      } catch { /* a torn row is skipped; the rest of the log still counts */ }
    }
  }
  return out;
}
