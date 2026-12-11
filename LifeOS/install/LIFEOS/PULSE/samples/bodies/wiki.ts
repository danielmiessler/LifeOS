/**
 * The wiki source's sample (Pulse ISA F67): the memory part of the /api/wiki answer, for an install with no note of its
 * own yet. The index also carries the documentation that ships, which /docs and /system read, so the sample fills one
 * field, `memory`, with the counts by kind and the newest changes the Cortex knowledge page draws, and leaves the real
 * tree, recent changes and stats alone. The notes are the same invented ones the sample memory graph draws.
 *
 * Times are laid out back from the hour the answer is drawn for.
 */

const HOUR = 3_600_000;

/** [category, title, author or "", hours before the anchor, words] newest first */
const RECENT: Array<[string, string, string, number, number]> = [
  ["lesson", "Test on a phone first", "", 2, 140],
  ["person", "Ada Fenwick", "", 5, 610],
  ["idea", "Small tools compound", "", 9, 890],
  ["isa", "Launch the onboarding page", "", 14, 2_300],
  ["book", "The Patient Lantern", "Mara Quellwood", 20, 1_150],
  ["company", "Lanternwright Works", "", 27, 430],
  ["research", "Sleep and deep work", "", 31, 3_400],
  ["wisdom", "Slow is smooth, smooth is fast", "", 40, 220],
  ["person", "Bram Okonkwo-Hale", "", 46, 380],
  ["blog", "Notes on a year of mornings", "", 55, 1_900],
  ["idea", "Write before you build", "", 63, 720],
  ["lesson", "Back up before migrating", "", 70, 160],
  ["company", "Quietfield Labs", "", 84, 510],
  ["research", "Home server options", "", 96, 2_750],
  ["isa", "Rebuild the weekly review", "", 110, 1_600],
  ["person", "Celia Marsh", "", 128, 290],
  ["book", "Maps of Small Rivers", "Ottilie Brannagh", 150, 980],
  ["idea", "Energy is the real budget", "", 171, 640],
  ["wisdom", "Attention is the scarce thing", "", 196, 180],
  ["lesson", "Write the summary first", "", 230, 150],
];

const slug = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const STATS = {
  totalPeople: 22,
  totalCompanies: 12,
  totalIdeas: 18,
  totalBlogs: 8,
  totalBooks: 10,
  totalResearch: 12,
  totalIsas: 14,
  totalLessons: 14,
  totalWisdom: 10,
};

function memory(now: Date): Record<string, unknown> {
  const anchor = Math.floor(now.getTime() / HOUR) * HOUR;
  const recentChanges = RECENT.map(([category, title, author, hoursAgo, wordCount]) => ({
    slug: slug(title),
    title,
    category,
    lastModified: new Date(anchor - hoursAgo * HOUR).toISOString(),
    wordCount,
    ...(author ? { author } : {}),
  }));
  const totalPages = Object.values(STATS).reduce((s, n) => s + n, 0);
  return { memory: { recentChanges, stats: { totalPages, ...STATS } } };
}

export const parts = {
  "/api/wiki": { memory },
};
