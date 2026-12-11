/**
 * The books source's sample (Pulse ISA F67): the two parts of /api/books, each drawn while its own source was never set
 * up. Favourites fill the top shelf, the lists, the years, authors and themes; the reading list fills "Every book read"
 * with six years of finished books. Every title, author, series and link is invented and names no one: the authors are
 * made-up names and every link points at the reserved example.com domain.
 *
 * Dates are laid out from the day the answer is drawn for, so a later poll on the same day draws the same rows.
 */

const DAY = 86_400_000;
/** A day as YYYY-MM-DD in the reader's own calendar. */
const isoDay = (t: number) => { const d = new Date(t); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
/** Midday of the reader's day, so a day's arithmetic never slips across midnight. */
const dayOf = (now: Date) => new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).getTime();

type Fav = { title: string; author: string; year: number; rating?: number; themes: string[]; canonical?: boolean; note?: string };

const FAVORITES: Array<{ category: string; books: Fav[] }> = [
  {
    category: "Changed how I think",
    books: [
      { title: "The Patient Lantern", author: "Mara Quellwood", year: 1987, rating: 10, themes: ["attention", "meaning"], canonical: true, note: "Reread every winter." },
      { title: "Maps of Small Rivers", author: "Ottilie Brannagh", year: 2004, rating: 9, themes: ["systems", "nature"], canonical: true },
      { title: "A Grammar of Quiet Decisions", author: "Isidro Fenwold", year: 2016, rating: 9, themes: ["decisions", "meaning"] },
      { title: "The Second Reading of Ilsa Moor", author: "Halvard Ostrine", year: 1962, rating: 8, themes: ["attention", "craft"] },
      { title: "Weather Notes for the Unhurried", author: "Junia Calloway-Pratt", year: 2011, rating: 8, themes: ["systems"] },
    ],
  },
  {
    category: "Changed how I work",
    books: [
      { title: "Workshop Hours at Fenwick Lane", author: "Teodor Vashkin", year: 1998, rating: 9, themes: ["craft", "habits"], canonical: true, note: "The chapter on unfinished work." },
      { title: "A Ledger Kept at Dawn", author: "Pell Aranda", year: 2019, rating: 8, themes: ["habits", "money"] },
      { title: "Build the Small Thing First", author: "Wren Halloway", year: 2021, rating: 8, themes: ["craft", "decisions"] },
      { title: "Notes from the Blue Drafting Table", author: "Corin Ashdown", year: 1979, rating: 7, themes: ["craft"] },
    ],
  },
  {
    category: "Stories I return to",
    books: [
      { title: "The Glass Orchard at Linden Fold", author: "Seraphine Doyle-March", year: 1994, rating: 10, themes: ["family", "meaning"], canonical: true },
      { title: "Harbour of Paper Kites", author: "Anselm Rook", year: 2008, rating: 9, themes: ["adventure", "family"] },
      { title: "Eleven Bells at Vantry", author: "Lio Marchetti-Fane", year: 2013, rating: 8, themes: ["adventure"] },
      { title: "The Cartographer of Vantry", author: "Mara Quellwood", year: 1999, rating: 8, themes: ["family", "nature"] },
      { title: "Salt Road North", author: "Edda Brennick", year: 1958, rating: 7, themes: ["adventure", "nature"] },
    ],
  },
  {
    category: "Health and long life",
    books: [
      { title: "Sleep Like a Field", author: "Dr. Imre Castellane", year: 2017, rating: 8, themes: ["health", "habits"] },
      { title: "Forty Thousand Steps to Breakfast", author: "Ottilie Brannagh", year: 2020, rating: 7, themes: ["health", "nature"] },
      { title: "Kitchen Table Strength", author: "Rosalind Ebbe", year: 2015, themes: ["health"] },
    ],
  },
];

function favorites(now: Date): Record<string, unknown> {
  const groups = FAVORITES.map((g) => ({ category: g.category, books: g.books.map((b) => ({ ...b })) }));
  return { count: groups.reduce((n, g) => n + g.books.length, 0), lastUpdated: isoDay(dayOf(now) - 9 * DAY), groups };
}

// ── Every book read: built from word lists so the list is long, varied and the same on every draw ──

const OPENERS = ["The Last", "A House of", "The Quiet", "Songs of", "The Lantern", "Under the", "The Long", "Letters from", "The Hollow", "Children of", "The Iron", "A Season of"];
const SUBJECTS = ["Orchard", "Lighthouse", "Ferrymen", "Winter Market", "Archivist", "Glass Coast", "Tide Clock", "Paper Moon", "Northern Weavers", "Salt Garden", "Copper Hills", "River Court"];
const AUTHORS = ["Mara Quellwood", "Anselm Rook", "Junia Calloway-Pratt", "Teodor Vashkin", "Edda Brennick", "Lio Marchetti-Fane", "Seraphine Doyle-March", "Corin Ashdown", "Pell Aranda", "Wren Halloway", "Isidro Fenwold", "Halvard Ostrine"];
const SERIES = ["The Vantry Cycle", "Tidewater Chronicles", "The Ember Accords"];
const PER_YEAR = [14, 12, 11, 9, 8, 6];

function library(now: Date): Record<string, unknown> {
  const today = dayOf(now);
  const thisYear = new Date(today).getFullYear();
  const books: Array<Record<string, unknown>> = [];
  let k = 0;
  PER_YEAR.forEach((n, back) => {
    for (let i = 0; i < n; i++, k++) {
      const year = thisYear - back;
      // Spread through the year; the current year only up to today.
      const start = new Date(year, 0, 1, 12).getTime();
      const span = back === 0 ? Math.max(1, today - start) : 365 * DAY;
      const when = isoDay(start + Math.floor(((i + 0.5) / n) * span));
      const title = OPENERS[k % OPENERS.length] + " " + SUBJECTS[(k + Math.floor(k / OPENERS.length)) % SUBJECTS.length];
      const inSeries = k % 7 === 3;
      books.push({
        title,
        authors: [AUTHORS[(k * 3 + back) % AUTHORS.length]!],
        ...(inSeries ? { series: SERIES[k % SERIES.length], seq: String(1 + (k % 4)) } : {}),
        url: "https://example.com/books/" + title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        when,
        dated: k % 3 === 0 ? "listened" : "finished",
      });
    }
  });
  books.sort((a, b) => String(b.when).localeCompare(String(a.when)));
  return { library: { updated: isoDay(today - DAY), count: books.length, books } };
}

export const parts = {
  "/api/books": { favorites, library },
};
