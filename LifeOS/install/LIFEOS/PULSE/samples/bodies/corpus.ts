/**
 * The corpus source's sample (Pulse ISA F67): an /api/corpus answer for an install whose Corpus service was never set
 * up. Eight publishing channels with invented counts and spans, the newest pieces spread over the last weeks so some
 * channels read as out this week and one as quiet. The host is the reserved corpus.example name.
 *
 * Dates are laid out back from the day the answer is drawn for.
 */

const DAY = 86_400_000;
/** Midnight of the reader's own day. */
const dayOf = (now: Date) => new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

/** [source, pieces, undated, days since the newest, years since the oldest] */
const CHANNELS: Array<[string, number, number, number, number]> = [
  ["video", 214, 0, 2, 9],
  ["blog", 486, 12, 5, 14],
  ["newsletter", 318, 0, 1, 8],
  ["linkedin", 742, 3, 0, 6],
  ["tweet", 5_820, 40, 0, 12],
  ["podcast", 46, 2, 23, 5],
  ["article", 61, 9, 48, 11],
  ["project", 27, 4, 16, 7],
];

function overview(now: Date): Record<string, unknown> {
  const today = dayOf(now);
  const documents = CHANNELS.map(([source, documents, undated, newest, oldestYears]) => ({
    source,
    documents,
    undated,
    newest: new Date(today - newest * DAY + 15 * 3_600_000).toISOString(),
    oldest: new Date(today - Math.round(oldestYears * 365.25) * DAY).toISOString(),
  }));
  return {
    host: "corpus.example",
    fetchedAt: new Date(today + 9 * 3_600_000).toISOString(),
    status: {
      documents,
      source_scans: CHANNELS.map(([source]) => ({ source, status: "ok" })),
      runs: [{ status: "complete", finishedAt: new Date(today - DAY + 4 * 3_600_000).toISOString() }],
      tweets_with_metrics: 5_204,
    },
  };
}

export const routes = {
  "/api/corpus": overview,
};
