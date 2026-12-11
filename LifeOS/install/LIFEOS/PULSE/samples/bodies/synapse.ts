/**
 * The synapse source's sample (Pulse ISA F67): a whole /api/synapse answer for an install with no capture source set up.
 * A capture ledger of a few hundred invented saves, the Knowledge Archive they fed, bookmark counts and the shipped input
 * catalogue with its evidence. Every title, link, note and issue is invented; links point at example domains.
 */

/** A small seeded generator, so the sample is the same on every poll and on every machine. */
function seeded(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The fixed point every sample time is drawn back from: the start of the reader's current hour, so polls within the hour give identical rows. */
function anchorOf(now: Date): number {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

const MIN = 60_000;
const DAY = 86_400_000;

/** [source, title, url path, content kind, score, routed actions]: the newest captures, newest first. */
const CAPTURES: Array<[string, string, string, string, number, string[]]> = [
  ["hotkey", "Why small teams ship faster with fewer meetings", "blog/small-teams", "article", 8, ["knowledge_note"]],
  ["x-bookmark", "A thread on measuring sleep without a wearable", "post/sleep-thread", "thread", 6, ["sheet"]],
  ["harvest", "Field notes on building a home weather station", "guides/weather-station", "article", 7, ["knowledge_note", "work_issue"]],
  ["feed", "The quiet comeback of plain-text note taking", "essays/plain-text", "article", 5, ["sheet"]],
  ["hotkey", "How a city library digitised its map archive", "stories/map-archive", "article", 9, ["knowledge_note"]],
  ["cli", "Checklist for a calm product launch", "notes/launch-checklist", "note", 7, ["knowledge_note"]],
  ["feed", "Benchmarks for running small language models on a laptop", "research/small-models", "paper", 8, ["knowledge_note", "work_issue"]],
  ["x-bookmark", "Tiny habit: write tomorrow's first task before bed", "post/first-task", "thread", 4, ["sheet"]],
  ["harvest", "Interview: designing tools for slow thinking", "video/slow-thinking", "video", 7, ["knowledge_note"]],
  ["hotkey", "A practical guide to home network segmentation", "guides/segmentation", "article", 8, ["knowledge_note"]],
  ["feed", "What a decade of personal finance spreadsheets taught me", "essays/spreadsheets", "article", 6, ["sheet"]],
  ["x-bookmark", "Diagram of how modern search engines rank pages", "post/ranking", "image", 5, ["sheet"]],
  ["cli", "Reading list for systems thinking", "notes/systems-reading", "note", 6, ["knowledge_note"]],
  ["harvest", "Podcast: the economics of open-source maintenance", "audio/open-source", "podcast", 8, ["knowledge_note"]],
  ["hotkey", "Notes on writing clear error messages", "blog/error-messages", "article", 7, ["knowledge_note"]],
  ["feed", "Gardening calendar for a mild coastal climate", "guides/garden-calendar", "article", 3, []],
  ["x-bookmark", "Short demo of a keyboard-only window manager", "post/window-manager", "video", 5, ["sheet"]],
  ["hotkey", "Five ways to make a weekly review stick", "blog/weekly-review", "article", 7, ["knowledge_note"]],
  ["feed", "A gentle introduction to property-based testing", "tutorials/property-tests", "article", 8, ["knowledge_note", "work_issue"]],
  ["harvest", "Lecture: how memory consolidates during sleep", "video/memory-sleep", "video", 9, ["knowledge_note"]],
];

const NOTES: Array<[string, string, string]> = [
  ["Ideas", "idea", "Weekly review that survives a busy week"],
  ["Research", "research", "Small language models on a laptop"],
  ["Ideas", "idea", "Error messages as part of the interface"],
  ["Books", "book", "Notes on a book about slow productivity"],
  ["Research", "research", "Home network segmentation"],
  ["Companies", "company", "A cooperative that maintains map archives"],
  ["Blogs", "blog", "Plain-text notes, revisited"],
  ["People", "person", "A researcher who studies sleep and memory"],
];

/** The shipped input catalogue (modules/synapse.ts INPUTS): product text, with invented evidence counts. */
const INPUTS: Array<[string, string, string, "live" | "idle" | "roadmap", string[], number | null]> = [
  ["Summarize hotkey", "browser hotkey on any page", "summarize action → ledger", "live", ["hotkey", "summarize-hotkey"], 142],
  ["Bookmarks → idea-issues", "bookmark sweep", "bookmark sweep → work queue", "live", [], null],
  ["Bookmarks → summarize (cloud)", "scheduled cloud job", "bookmark summarize job → ledger", "live", ["x-bookmark"], 96],
  ["Harvest → Knowledge", "harvest on a URL, video or text", "harvest skill → classify", "live", ["harvest"], 71],
  ["Voice markers", "“begin idea … end idea” spoken to a recorder", "lifelog capture", "idle", ["lifelog"], null],
  ["Feed pipeline", "RSS, YouTube and social polling", "feed poller → processor", "live", ["feed"], 88],
  ["CLI / skill capture", "amber capture <url|text>", "amber CLI → ledger", "live", ["cli"], 27],
  ["Gesture / wearable trigger", "physical trigger from anywhere", "—", "roadmap", [], null],
  ["Email → capture", "forward to a capture address", "—", "roadmap", [], null],
];

const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function report(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const r = seeded(4410);
  const at = (ms: number) => new Date(anchor - ms).toISOString();
  const recent = CAPTURES.map(([source, title, path, kind, score, actions], i) => ({
    id: "5a3f1e00-0000-4000-8000-" + String(1000 + i).padStart(12, "0"),
    source,
    score,
    title,
    url: "https://example.com/" + path,
    author: null,
    content_kind: kind,
    excerpt: "Key points: " + title.charAt(0).toLowerCase() + title.slice(1) + ", with worked examples and a short checklist at the end.",
    grade_version: "v3",
    routed_actions: actions,
    alert: null,
    captured_at: at(Math.round((i * 2.6 + r()) * 60) * MIN + 25 * MIN),
    status: "routed",
    note: actions.includes("knowledge_note") ? { category: "idea", slug: slugOf(title) } : null,
  }));
  const byType = { Ideas: [96, 4, 15], Research: [71, 3, 11], People: [38, 1, 4], Companies: [29, 0, 3], Blogs: [44, 2, 6], Books: [17, 0, 2] } as const;
  const k = Object.values(byType).reduce((s, [t, w, m]) => ({ total: s.total + t, last7d: s.last7d + w, last30d: s.last30d + m }), { total: 0, last7d: 0, last30d: 0 });
  return {
    generated_at: at(4 * MIN),
    ledger: {
      total: 412,
      by_source: { hotkey: 142, "x-bookmark": 96, feed: 88, harvest: 71, cli: 15 },
      by_status: { routed: 395, captured: 4, skipped: 13 },
      captured: 4,
      routed: 395,
      recent,
    },
    alerts: [],
    knowledge: {
      ...k,
      amber_promoted: 203,
      by_type: Object.fromEntries(Object.entries(byType).map(([t, [total, last7d, last30d]]) => [t, { total, last7d, last30d }])),
      recent: NOTES.map(([type, category, title], i) => ({ title, category, slug: slugOf(title), type, created: at((i * 3 + 1) * DAY + 5 * 3600_000) })),
    },
    bookmarks: {
      cloud_parsed: 118,
      local_seen: 164,
      issues_created: 23,
      issues_skipped: 9,
      recent_issues: [41, 39, 36].map((n, i) => ({ issue: n, url: "https://example.com/work/issues/" + n, created_at: at((i * 4 + 2) * DAY) })),
    },
    sheet: {
      paths: [
        { name: "Bookmark job → sheet", count: 118, note: "Seen-bookmark keys, written only after a successful summarize and send. They expire after 90 days, so this is a rolling window." },
        { name: "Hotkey and app saves → sheet", count: 142, note: "Ledger rows from the hotkey and app saves. Every summarize writes the sheet and the ledger together." },
      ],
    },
    inputs: INPUTS.map(([name, trigger, component, status, ledger_sources, ledger_count], i) => ({ n: i + 1, name, trigger, component, status, ledger_sources, ledger_count })),
  };
}

export const routes = { "/api/synapse": report };
