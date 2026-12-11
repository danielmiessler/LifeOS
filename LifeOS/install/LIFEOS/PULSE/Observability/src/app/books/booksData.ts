// The facts /books draws (Pulse ISA F44, ISC-863), worked out from what GET /api/books serves: the lists, the books
// that are starred or rated, the years they came out, the authors on the shelf more than once and the themes. Pure,
// so tests/glow-books.test.tsx checks every number without a server. Colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

export interface Book {
  title: string;
  author?: string;
  year?: number;
  rating?: number;
  themes?: string[];
  canonical?: boolean;
  note?: string;
}
export interface BookGroup { category: string; books: Book[] }
export interface BooksData { count: number; lastUpdated: string | null; groups: BookGroup[] }

/** A book with the lists it sits on (the same book can sit on two). */
export interface ShelvedBook extends Book { lists: string[] }

/**
 * Each list's accent, by its place on the page. Series 1 is the body-text tone and series 7 reads as an alarm, so
 * neither marks a list.
 */
const LIST_CYCLE = [SERIES[4], SERIES[1], SERIES[5], SERIES[3], SERIES[2], SERIES[7]];
export const listAccent = (i: number): string => LIST_CYCLE[((i % LIST_CYCLE.length) + LIST_CYCLE.length) % LIST_CYCLE.length]!;

/** The accents of the page's own sections. */
export const ACCENT = {
  shelf: SERIES[3],
  overview: SERIES[1],
  years: SERIES[5],
  authors: SERIES[4],
  themes: SERIES[2],
  star: SERIES[3],
} as const;

/** A theme's colour, by its place in the theme list. */
const THEME_CYCLE = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];
export const themeAccent = (i: number): string => THEME_CYCLE[((i % THEME_CYCLE.length) + THEME_CYCLE.length) % THEME_CYCLE.length]!;

/** The anchor a list's card carries, so the overview's legend can jump to it. */
export const listAnchor = (category: string): string =>
  "list-" + (category.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "untitled");

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const bookKey = (b: Book) => b.title.trim().toLowerCase() + "|" + (b.author ?? "").trim().toLowerCase();

/** The payload as the page may trust it: lists with a name and books with a title; anything else is dropped. */
export function cleanBooks(raw: unknown): BooksData {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<BooksData>;
  const groups: BookGroup[] = [];
  for (const g of Array.isArray(r.groups) ? r.groups : []) {
    if (!g || typeof g.category !== "string" || !Array.isArray(g.books)) continue;
    const books = g.books.filter((b): b is Book => !!b && typeof b.title === "string" && b.title.trim().length > 0);
    groups.push({ category: g.category.trim() || "Untitled list", books });
  }
  const total = groups.reduce((s, g) => s + g.books.length, 0);
  return { count: isNum(r.count) ? r.count : total, lastUpdated: typeof r.lastUpdated === "string" ? r.lastUpdated : null, groups };
}

/** Every book once, with the lists it is on, in the order the lists give them. */
export function allBooks(data: BooksData): ShelvedBook[] {
  const seen = new Map<string, ShelvedBook>();
  for (const g of data.groups) {
    for (const b of g.books) {
      const k = bookKey(b);
      const had = seen.get(k);
      if (had) {
        if (!had.lists.includes(g.category)) had.lists.push(g.category);
        had.canonical = had.canonical || b.canonical;
        if (!isNum(had.rating) && isNum(b.rating)) had.rating = b.rating;
        if (!had.themes?.length && b.themes?.length) had.themes = b.themes;
        if (!had.year && b.year) had.year = b.year;
        if (!had.note && b.note) had.note = b.note;
      } else seen.set(k, { ...b, lists: [g.category] });
    }
  }
  return [...seen.values()];
}

/** The top shelf: the starred books first, then the rated ones, highest rating first, ties in list order. */
export function topShelf(books: readonly ShelvedBook[]): ShelvedBook[] {
  return books
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => b.canonical || isNum(b.rating))
    .sort((x, y) => Number(!!y.b.canonical) - Number(!!x.b.canonical) || (y.b.rating ?? -1) - (x.b.rating ?? -1) || x.i - y.i)
    .map(({ b }) => b);
}

/** One author string as its people: "A and B", "A, B" and "A & B" are two. */
export function authorsOf(author: string | undefined): string[] {
  if (!author) return [];
  return author.split(/\s*(?:,|&|\band\b)\s*/).map((s) => s.trim()).filter(Boolean);
}

export interface AuthorCount { name: string; books: ShelvedBook[] }

/** Every author with their books, most books first, then by name. */
export function authorCounts(books: readonly ShelvedBook[]): AuthorCount[] {
  const by = new Map<string, AuthorCount>();
  for (const b of books) {
    for (const name of authorsOf(b.author)) {
      const k = name.toLowerCase();
      const a = by.get(k) ?? { name, books: [] };
      a.books.push(b);
      by.set(k, a);
    }
  }
  return [...by.values()].sort((a, b) => b.books.length - a.books.length || a.name.localeCompare(b.name));
}

export interface ThemeCount { theme: string; books: ShelvedBook[] }

/** Every theme with the books that carry it, most books first, then in the order they first appear. */
export function themeCounts(books: readonly ShelvedBook[]): ThemeCount[] {
  const by = new Map<string, ThemeCount & { at: number }>();
  let at = 0;
  for (const b of books) {
    for (const t of b.themes ?? []) {
      const name = String(t).trim();
      if (!name) continue;
      const k = name.toLowerCase();
      const c = by.get(k) ?? { theme: name, books: [], at: at++ };
      if (!c.books.includes(b)) c.books.push(b);
      by.set(k, c);
    }
  }
  return [...by.values()].sort((a, b) => b.books.length - a.books.length || a.at - b.at).map(({ theme, books }) => ({ theme, books }));
}

export interface YearBucket { key: string; label: string; from: number; books: ShelvedBook[] }

/**
 * The books by when they came out: one bucket for everything before 1900, then one per decade that has a book.
 * Books with no year are left out (the caller says how many).
 */
export function yearBuckets(books: readonly ShelvedBook[]): YearBucket[] {
  const by = new Map<number, YearBucket>();
  for (const b of books) {
    if (!isNum(b.year)) continue;
    const from = b.year < 1900 ? -Infinity : Math.floor(b.year / 10) * 10;
    const bucket = by.get(from) ?? {
      key: from === -Infinity ? "before-1900" : String(from),
      label: from === -Infinity ? "<1900" : "’" + String(from).slice(2) + "s",
      from,
      books: [],
    };
    bucket.books.push(b);
    by.set(from, bucket);
  }
  return [...by.values()].sort((a, b) => a.from - b.from);
}

/** The middle year of the books that have one; null when none do. */
export function medianYear(books: readonly Book[]): number | null {
  const ys = books.map((b) => b.year).filter(isNum).sort((a, b) => a - b);
  if (ys.length === 0) return null;
  const m = Math.floor(ys.length / 2);
  return ys.length % 2 ? ys[m]! : Math.round((ys[m - 1]! + ys[m]!) / 2);
}

export interface ShelfSummary {
  total: number;
  lists: number;
  canon: number;
  rated: number;
  avgRating: number | null;
  authors: number;
  oldest: ShelvedBook | null;
  newest: ShelvedBook | null;
  median: number | null;
  themed: number;
  undated: number;
}

export function summarize(data: BooksData, books: readonly ShelvedBook[] = allBooks(data)): ShelfSummary {
  const rated = books.filter((b) => isNum(b.rating));
  const dated = books.filter((b) => isNum(b.year)).sort((a, b) => a.year! - b.year!);
  return {
    total: data.count,
    lists: data.groups.length,
    canon: books.filter((b) => b.canonical).length,
    rated: rated.length,
    avgRating: rated.length ? Math.round((rated.reduce((s, b) => s + b.rating!, 0) / rated.length) * 10) / 10 : null,
    authors: authorCounts(books).length,
    oldest: dated[0] ?? null,
    newest: dated[dated.length - 1] ?? null,
    median: medianYear(books),
    themed: books.filter((b) => (b.themes?.length ?? 0) > 0).length,
    undated: books.length - dated.length,
  };
}

/** Whole days from a YYYY-MM-DD date to now; null when it does not parse. */
export function daysSince(date: string | null | undefined, now: number): number | null {
  if (!date) return null;
  const t = Date.parse(date);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / 86_400_000));
}

/** A small stable number from a string, for the spine heights and cover angles. */
export function hashOf(s: string): number {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}


// ────────── Every book read (ISC-1309) ──────────

/** One book from the shared reading list: the same rows the public reading-list page draws. */
export interface ReadBook { title: string; authors: string[]; series?: string; seq?: string; cover?: string; url: string; when: string; dated: string }
export interface ReadingLibrary { updated: string | null; count: number; books: ReadBook[] }

/** The library as the page may trust it: books with a title and a date; null when the feed has none. */
export function cleanLibrary(raw: unknown): ReadingLibrary | null {
  const r = (raw && typeof raw === "object" ? (raw as { library?: unknown }).library : null) as Partial<ReadingLibrary> | null | undefined;
  if (!r || !Array.isArray(r.books)) return null;
  const books = r.books.filter((b): b is ReadBook => !!b && typeof b.title === "string" && b.title.trim().length > 0 && typeof b.when === "string")
    .map((b) => ({ ...b, authors: Array.isArray(b.authors) ? b.authors.filter((a) => typeof a === "string") : [] }));
  return { updated: typeof r.updated === "string" && r.updated ? r.updated : null, count: books.length, books };
}

/** Books per year read, newest year first. */
export function readYears(books: readonly ReadBook[]): Array<{ year: string; count: number }> {
  const m = new Map<string, number>();
  for (const b of books) { const y = b.when.slice(0, 4); m.set(y, (m.get(y) ?? 0) + 1); }
  return [...m.entries()].map(([year, count]) => ({ year, count })).sort((a, b) => b.year.localeCompare(a.year));
}

/** The books matching a search (title, author or series) and a year, in list order. */
export function filterRead(books: readonly ReadBook[], query: string, year: string | null): ReadBook[] {
  const q = query.trim().toLowerCase();
  return books.filter((b) => (!year || b.when.startsWith(year)) &&
    (!q || b.title.toLowerCase().includes(q) || b.authors.some((a) => a.toLowerCase().includes(q)) || (b.series ?? "").toLowerCase().includes(q)));
}
