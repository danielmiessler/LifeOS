// The page row of the command palette (Pulse ISA F47, ISC-854): a page's name with its plain line under it, and the
// score that lets a search for what a page does ("blood test", "what ran overnight") find it, typed as a phrase or asked
// as a question ("which goals am I behind on").
import type { CSSProperties } from "react";
import { fuzzyScore } from "@/lib/palette/fuzzy";
import { navLabel, type NavItem } from "@/lib/palette/nav-manifest";

/** Description matches weigh less than the name and keywords, and only by word prefix or substring, never by scattered letters. */
const DESCRIPTION_WEIGHT = 0.7;

/** How well a query matches the plain line: every query word must start a word of it (or, for one word, sit inside it). 0 = no match. */
export function descriptionScore(rawQuery: string, description: string): number {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return 0;
  const text = description.toLowerCase();
  const words = text.split(/[^a-z0-9]+/).filter(Boolean);
  const terms = query.split(/\s+/).filter(Boolean);
  if (terms.every((t) => words.some((w) => w.startsWith(t)))) return 80 * DESCRIPTION_WEIGHT;
  if (text.includes(query)) return 60 * DESCRIPTION_WEIGHT;
  return 0;
}

/**
 * Question and filler words dropped from a need typed as a question (ISC-881), so "which goals am I behind on" is
 * scored as "goals behind". Only whole words go; a query of nothing but these scores 0.
 */
export const FILLER_WORDS: ReadonlySet<string> = new Set([
  "which", "what", "whats", "what's", "where", "who", "how", "when", "why", "is", "are", "am", "was", "were", "do", "does", "did",
  "i", "me", "my", "we", "our", "on", "of", "the", "a", "an", "to", "for", "in", "at", "this", "that", "any", "anything",
  "came", "much", "many", "have", "has", "there", "show", "find", "see", "can", "get",
]);

/** The words of a query left once question and filler words are dropped, lower case, punctuation gone. */
export function coreWords(rawQuery: string): string[] {
  return rawQuery.toLowerCase().replace(/[^a-z0-9'\s-]+/g, " ").split(/\s+/).filter((w) => w && !FILLER_WORDS.has(w));
}

/** One word against one text: a whole word 100, a word prefix 80, inside a word 60 (four letters or more). */
function wordHit(word: string, text: string): number {
  const words = text.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  if (words.includes(word)) return 100;
  if (words.some((w) => w.startsWith(word))) return 80;
  return word.length >= 4 && words.some((w) => w.includes(word)) ? 60 : 0;
}

/** One word against a page: its name at full weight, keywords at 80%, the plain line at 70%. */
function wordScore(word: string, entry: NavItem): number {
  return Math.max(
    wordHit(word, entry.label),
    0.8 * Math.max(0, ...(entry.keywords ?? []).map((k) => wordHit(word, k))),
    DESCRIPTION_WEIGHT * wordHit(word, entry.description),
  );
}

/** A question's score for a page: its core words as a phrase, or word by word. Below the same words typed exactly. */
export function questionScore(rawQuery: string, entry: NavItem): number {
  const core = coreWords(rawQuery);
  if (core.length === 0) return 0;
  const phrase = core.join(" ");
  const asPhrase = Math.max(fuzzyScore(phrase, entry.label, entry.keywords), descriptionScore(phrase, entry.description));
  const each = core.map((w) => wordScore(w, entry));
  const hits = each.filter((x) => x > 0).length;
  const mean = each.reduce((a, b) => a + b, 0) / core.length;
  // Every core word found: nearly a phrase hit. At least half found: a weaker hint. Fewer: no match.
  const byWord = hits === core.length ? 0.9 * mean : hits * 2 >= core.length ? 0.6 * mean : 0;
  return QUESTION_WEIGHT * Math.max(asPhrase, byWord);
}

/** Anything found only through a question's core words ranks below an exact hit on the query as typed. */
const QUESTION_WEIGHT = 0.95;

/** A page's palette score: the best of its name and keywords (fuzzy), its plain line, and the query read as a question. */
export function pageMatchScore(query: string, entry: NavItem): number {
  const exact = Math.max(fuzzyScore(query, entry.label, entry.keywords), descriptionScore(query, entry.description));
  // One word is never a question; only a query of two or more words is read for its core.
  return query.trim().includes(" ") ? Math.max(exact, questionScore(query, entry)) : exact;
}

/** The words of a page row: the name in title case as the nav draws it, then the plain line in the quieter ink. */
export function PageRowText({ entry, selected, font }: { entry: NavItem; selected: boolean; font?: CSSProperties }) {
  return (
    <span className="flex-1 min-w-0 flex flex-col">
      <span className={`truncate text-sm ${selected ? "text-ink-1" : "text-ink-2"}`} style={font}>
        {navLabel(entry.label)}
      </span>
      <span className="truncate text-[13px] text-ink-3" style={font} title={entry.description}>
        {entry.description}
      </span>
    </span>
  );
}
