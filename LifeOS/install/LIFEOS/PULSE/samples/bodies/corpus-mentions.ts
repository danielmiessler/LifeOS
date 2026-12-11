/**
 * The corpus-mentions source's sample (Pulse ISA F67): the /api/corpus/mentions answer for an install whose Corpus
 * service was never set up. Eight invented theme words counted across the corpus sample's record: how many documents
 * mention each, when the first and latest were published, the last twelve months, and documents per year over the
 * fourteen years the sample's oldest channel spans, so every theme tile draws its bars.
 *
 * Drawn against a fixed anchor, the start of the reader's current day, so every poll that day returns the same counts.
 */

const DAY = 86_400_000;
const YEAR_DAYS = 365.25;

/** [term, documents per year oldest first (fourteen years), undated, days since the latest mention] */
const TERMS: Array<[string, number[], number, number]> = [
  ["writing", [4, 9, 14, 18, 22, 25, 31, 36, 40, 44, 51, 57, 62, 21], 6, 0],
  ["tools", [2, 3, 6, 9, 12, 18, 24, 29, 35, 41, 48, 55, 63, 24], 4, 1],
  ["habits", [0, 0, 3, 7, 12, 16, 14, 19, 22, 18, 21, 26, 30, 9], 2, 3],
  ["design", [6, 8, 10, 9, 13, 15, 17, 16, 19, 22, 20, 24, 27, 8], 3, 2],
  ["privacy", [0, 1, 2, 4, 6, 9, 15, 21, 19, 17, 22, 28, 33, 12], 1, 5],
  ["teaching", [0, 0, 0, 2, 5, 8, 11, 13, 12, 15, 18, 16, 19, 6], 0, 9],
  ["gardening", [3, 5, 4, 6, 8, 7, 5, 4, 6, 3, 4, 2, 3, 1], 2, 41],
  ["community", [0, 0, 1, 1, 3, 4, 6, 9, 12, 15, 17, 21, 24, 7], 0, 4],
];

function mentions(now: Date): Record<string, unknown> {
  const anchor = new Date(now);
  anchor.setHours(0, 0, 0, 0);
  const t0 = anchor.getTime();
  // Nothing is dated after the hour the answer is drawn for.
  const hour = Math.floor(now.getTime() / 3_600_000) * 3_600_000;
  const thisYear = anchor.getFullYear();
  // The share of each year the anchor has reached, so this year's documents split across the last twelve months fairly.
  const into = (t0 - new Date(thisYear, 0, 1).getTime()) / (YEAR_DAYS * DAY);
  const terms = TERMS.map(([term, perYear, undated, latestAgo]) => {
    const first = perYear.findIndex((n) => n > 0);
    const years = perYear.map((n, i) => ({ year: thisYear - (perYear.length - 1 - i), n })).filter((y) => y.n > 0);
    const dated = perYear.reduce((s, n) => s + n, 0);
    const lastYear = perYear.at(-1)! + Math.round(perYear.at(-2)! * (1 - into));
    return {
      term,
      documents: dated + undated,
      occurrences: Math.round((dated + undated) * 2.6),
      partial: false,
      undated,
      first: new Date(new Date(thisYear - (perYear.length - 1 - first), 2, 9).getTime() + 10 * 3_600_000).toISOString(),
      latest: new Date(Math.min(hour, t0 - latestAgo * DAY + 15 * 3_600_000)).toISOString(),
      lastYear,
      years,
      error: null,
    };
  });
  return {
    fetchedAt: new Date(hour).toISOString(),
    countDefinition: "A document counts once under each word it contains at least once.",
    terms,
  };
}

export const routes = {
  "/api/corpus/mentions": mentions,
};
