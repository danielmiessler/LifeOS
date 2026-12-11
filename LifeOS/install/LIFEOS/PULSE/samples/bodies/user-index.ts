/**
 * The user-index source's sample (Pulse ISA F67): a whole /api/user-index answer for an install whose files are still
 * the shipped template. The counts of an invented, lived-in set of personal files by category, with their completeness,
 * a few interview gaps and stale files, so /life's System Context draws its rings and categories. It names no file of
 * anyone's.
 */

const files = (category: string, n: number) => Array.from({ length: n }, (_, i) => ({ path: `${category}/note-${i + 1}.md`, category }));

function userIndex(now: Date): Record<string, unknown> {
  const by_category: Record<string, unknown[]> = {
    identity: files("identity", 9),
    voice: files("voice", 6),
    mind: files("mind", 14),
    taste: files("taste", 11),
    shape: files("shape", 7),
    ops: files("ops", 18),
    domain: files("domain", 23),
    unknown: files("unknown", 4),
  };
  const all = Object.values(by_category).flat();
  return {
    version: 1,
    generated_at: new Date(now.getTime() - 20 * 60_000).toISOString(),
    files: all,
    by_category,
    domains: [],
    publish_feed: files("publish", 3),
    stale_queue: files("stale", 5),
    interview_gaps: files("gap", 4),
    stats: {
      total_files: all.length,
      total_size_bytes: all.length * 3_400,
      avg_completeness: 64,
      frontmatter_coverage: 81,
      by_kind: { collection: 6, narrative: 22, reference: 31, index: 8, metric: 5, unknown: 20 },
      by_publish: { false: all.length - 3, daemon: 2, "daemon-summary": 1, public: 0 },
    },
  };
}

export const routes = {
  "/api/user-index": userIndex,
};
