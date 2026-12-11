/**
 * NamedIndex.ts — who a prompt can name, as a small file the prompt hook reads without loading People
 * (People ISA ISC-76).
 *
 * Most prompts need no contact lookup. This module imports nothing from People and reads one small JSON file of name
 * terms, and matches the prompt against it. Only when a term matches, or the file is missing or out of date, does it
 * load Card.ts, which builds the cards and rewrites the file.
 *
 * The file holds, for each nameable person, their ring and the folded spellings of their name: no id, no address
 * (ISC-76.2). It is valid while the files it was built from are unchanged and the day is the same, since who counts
 * as active moves with the calendar (ISC-76.1). It is a view of the store and the rings, never a second record of
 * anything: deleting it costs one slow prompt.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { getClaudeDir } from "../TOOLS/Paths.ts";

export interface NamedTerms { ring: number; terms: string[] }
interface IndexFile { v: 1; day: string; sources: { path: string; mtimeMs: number }[]; people: NamedTerms[] }

const OUTSIDE_RING = 3;

/** Where the index lives. Under `bun test` there is none unless a test names one, so no test writes the live file. */
export function namedIndexPath(): string | null {
  if (process.env.PEOPLE_NAMED_INDEX) return process.env.PEOPLE_NAMED_INDEX;
  if (process.env.NODE_ENV === "test") return null;
  return join(getClaudeDir(), "LIFEOS", "MEMORY", "STATE", "people", "named-index.json");
}

const mtime = (path: string): number => { try { return statSync(path).mtimeMs; } catch { return 0; } };
const today = (now = new Date()): string => now.toISOString().slice(0, 10);

// ── the words of a prompt ───────────────────────────────────────────────────────────────────────────────────────

/** Lowercase, accents folded: "Zoë" and "zoe" match. */
export const fold = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Letters the accent fold leaves alone, by their base letter. */
export const BASE: [RegExp, string][] = [[/đ/g, "d"], [/ø/g, "o"], [/ł/g, "l"], [/ß/g, "ss"], [/æ/g, "ae"], [/œ/g, "oe"]];
export const applyMap = (s: string, map: [RegExp, string][]): string => map.reduce((t, [re, to]) => t.replace(re, to), s);

const words = (s: string): string => ` ${fold(applyMap(s.toLowerCase(), BASE)).replace(/['’]s\b/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** The entries a prompt names. A ring member matches in any case, since the principal names them most and dictation
 *  does not always capitalize; anyone else needs the capital a name has. */
export function matchNamed<T extends NamedTerms>(prompt: string, people: T[]): T[] {
  const text = prompt.slice(0, 8000);
  const any = words(text);
  const capitalized = [...text.matchAll(/\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)*/gu)].map(m => words(m[0]));
  return people.filter(n => n.terms.some(t => (n.ring < OUTSIDE_RING ? any.includes(` ${t} `) : capitalized.some(run => run.includes(` ${t} `)))));
}

// ── the file ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The index when it is still true: same day, and every file it was built from unchanged. Otherwise null. */
export function readNamedIndex(now = new Date()): NamedTerms[] | null {
  const path = namedIndexPath();
  if (!path) return null;
  try {
    const f = JSON.parse(readFileSync(path, "utf8")) as IndexFile;
    if (f?.v !== 1 || f.day !== today(now) || !Array.isArray(f.people) || !Array.isArray(f.sources) || !f.sources.length) return null;
    if (f.sources.some(s => mtime(s.path) !== s.mtimeMs)) return null;
    return f.people;
  } catch { return null; }
}

/** Write the index beside the files it was built from. Never throws: a prompt is never held for a cache. */
export function writeNamedIndex(people: NamedTerms[], sourcePaths: string[], now = new Date()): void {
  const path = namedIndexPath();
  if (!path) return;
  try {
    const file: IndexFile = { v: 1, day: today(now), sources: sourcePaths.map(p => ({ path: p, mtimeMs: mtime(p) })), people: people.map(p => ({ ring: p.ring, terms: p.terms })) };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
    renameSync(tmp, path);
  } catch { /* the next prompt rebuilds it */ }
}

// ── the hook's entry ────────────────────────────────────────────────────────────────────────────────────────────

/** How many times this process loaded Card.ts for a prompt; a test reads it to prove the fast path stayed fast. */
export let slowLoads = 0;

/**
 * The `<lifeos-people>` block for a prompt. With a valid index and no name in the prompt it returns "" having read
 * one small file. Otherwise it loads Card.ts, which builds the block from the live store and rewrites the index.
 * Never throws.
 */
export function peopleBlockFast(prompt: string): string {
  try {
    if (!prompt.trim()) return "";
    const index = readNamedIndex();
    if (index && matchNamed(prompt, index).length === 0) return "";
    slowLoads++;
    const card = createRequire(import.meta.url)("./Card.ts") as { peopleBlock: (p: string) => string };
    return card.peopleBlock(prompt);
  } catch { return ""; }
}
