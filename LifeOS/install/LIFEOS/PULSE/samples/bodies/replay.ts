/**
 * The replay source's sample (Pulse ISA F67): /api/replay and /api/replay/moment for an install where no writer has added a
 * row to the record yet. A month of an invented, healthy record: every trust check clean, thirty days of what each writer
 * added, a rebuild scoreboard with its trend, the proofs and the record's jobs, and a twenty-minute window of sessions,
 * commits, watch events and workflow runs. Every writer, title, stream count and size is invented, and named in plain words.
 *
 * Everything is laid out back from the minute of the anchor the dashboard fixes once per page load, so repeated polls
 * answer the same rows; nothing here reads the clock.
 */

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);
const minuteOf = (now: Date) => Math.floor(now.getTime() / MIN) * MIN;

/**
 * [writer, class, typical KB a day, weekend factor]: the writers of the invented record, named in plain words (a sample
 * shows no machine stream names). The three classes are balanced enough that each day's column shows all three colours,
 * and weekends run quieter, so the thirty days read as a working month rather than one flat wall.
 */
const WRITERS: Array<[string, "personal" | "system" | "public", number, number]> = [
  ["Session turns", "personal", 1_500, 0.45],
  ["Tool use", "personal", 1_100, 0.4],
  ["Workflow runs", "system", 700, 0.8],
  ["Watcher", "system", 420, 0.9],
  ["Cloud sync", "system", 380, 0.7],
  ["Model routing", "personal", 300, 0.4],
  ["Commits", "system", 260, 0.3],
  ["Site releases", "public", 520, 0.25],
];

/** A steady, deterministic wobble (0.55 to 1.35) so the days do not draw as one flat bar. */
const wobble = (i: number, k: number) => 0.55 + ((Math.imul(i + 3, 2654435761) ^ Math.imul(k + 7, 40503)) >>> 0) % 81 / 100;

function overview(now: Date): Record<string, unknown> {
  const t = minuteOf(now);
  const days: string[] = [];
  for (let k = 29; k >= 0; k--) days.push(day(t - k * D));
  const writers = WRITERS.map(([writer, , kb, weekday], wi) => {
    const per: Record<string, number> = {};
    days.forEach((d, k) => {
      const dow = new Date(d + "T12:00:00Z").getUTCDay();
      const weekend = dow === 0 || dow === 6 ? weekday : 1;
      per[d] = Math.round(kb * 1024 * weekend * wobble(wi, k));
    });
    return { writer, bytes: Object.values(per).reduce((s, b) => s + b, 0), days: per };
  }).sort((a, b) => b.bytes - a.bytes);
  const perDay = days.map((d) => {
    const byClass: Record<string, number> = {};
    let bytes = 0;
    for (const [writer, cls] of WRITERS) {
      const b = writers.find((w) => w.writer === writer)!.days[d] ?? 0;
      byClass[cls] = (byClass[cls] ?? 0) + b;
      bytes += b;
    }
    return { date: d, bytes, byClass };
  });
  const total = perDay.reduce((s, p) => s + p.bytes, 0);
  const trend = Array.from({ length: 14 }, (_, i) => {
    const k = 13 - i;
    return { date: day(t - k * D), loss: 2_410 - i * 37 + (i % 3) * 12, unclaimed: 2_410 - i * 37 + (i % 3) * 12, viewsEqual: i < 4 ? 10 : 11, viewsTotal: 11 };
  });
  const checks = [
    { key: "writing", name: "Writing", state: "ok", reading: "Rows arriving", detail: "When any writer last added a row to the record on this Mac.", at: iso(t - 40_000) },
    { key: "shipping", name: "Shipped to the cloud", state: "ok", reading: "Up to date", detail: "Every row on this Mac has reached the cloud copy; the next batch goes in a few minutes.", at: iso(t - 9 * MIN), fix: "bun LIFEOS/REPLAY/core/tools/ship.ts --dry-run" },
    { key: "sealing", name: "Sealed", state: "ok", reading: day(t - D - 14 * H) + " sealed", detail: "A sealed day cannot be edited without verify failing.", at: null, fix: "bun LIFEOS/REPLAY/Replay.ts seal" },
    { key: "drill", name: "Rebuild drill", state: "ok", reading: "Nothing at risk", detail: "All 11 views rebuild exactly from the record.", at: iso(t - 7 * H), fix: "bun LIFEOS/REPLAY/Replay.ts drill" },
    { key: "restore", name: "Restore drill", state: "ok", reading: "Restored and verified", detail: "4,862 segments restored and checked, from the offsite copy.", at: iso(t - 19 * H), fix: "bun LIFEOS/REPLAY/Replay.ts restore-drill" },
    { key: "witness", name: "Witness check", state: "ok", reading: "No gaps", detail: "Every hour the record is compared with transcripts, gate refusals, the shipper and the schedules.", at: iso(t - 26 * MIN), fix: "bun LIFEOS/REPLAY/Replay.ts reconcile" },
    { key: "jobs", name: "Record jobs", state: "ok", reading: "5 of 5 ran clean", detail: "Each scheduled job that keeps the record (sync, witness check, rebuild, restore, collect) ran clean in the last two days.", at: null },
  ];
  return {
    available: true,
    generated_at: iso(t),
    health: {
      state: "ok",
      line: "The record is writing, shipped, sealed, rebuildable and restorable.",
      checks,
      drill: { at: iso(t - 7 * H), historyAtRisk: 0, loss: trend[13]!.loss, viewsTotal: 11, viewsEqual: 11, unequal: [], unmaterialized: [], unclaimedTop: [{ dir: "Image previews", files: 812 }, { dir: "Search index", files: 604 }, { dir: "Thumbnails", files: 513 }, { dir: "Download cache", files: 388 }, { dir: "Old exports", files: 291 }, { dir: "Log archive", files: 176 }], trend, refusedSinceLast: 0 },
      restore: { at: iso(t - 19 * H), restored: 4_862, exact: 4_862, prefix: 0, notBackedUp: 0, verifyOk: true, offsite: true },
      proofs: { reviewSuite: { at: iso(t - 5 * H), verdict: "pass", reason: "14 of 14 fixed misses stayed fixed" }, turnReplays30d: 37, lastTurnReplay: iso(t - 3 * H) },
      jobs: [
        { name: "Cloud sync", at: iso(t - 9 * MIN), state: "succeeded" },
        { name: "Witness check", at: iso(t - 26 * MIN), state: "succeeded" },
        { name: "Rebuild drill", at: iso(t - 7 * H), state: "succeeded" },
        { name: "Restore drill", at: iso(t - 19 * H), state: "succeeded" },
        { name: "Collect from apps", at: iso(t - 2 * H), state: "succeeded" },
      ],
      counters: { refused: 0, spooled: 0, quarantined: 0, drained: 41 },
    },
    footprint: {
      days, perDay, writers,
      floods: [],
      total, silentStreams: [],
    },
    index: { days: 30, earliest: days[0]!, latest: days[29]! },
    streams: 41,
  };
}

/**
 * [minutes before the window's end, writer, stream, class, title]: the window, newest first. Streams and writers are plain
 * words, and every lane writes across the whole window, so the lanes read as a steady working session.
 */
const ROWS: Array<[number, string, string, "personal" | "system" | "public", string]> = [
  [0.5, "Session turns", "session start", "personal", "Plan the first release"],
  [1, "Tool use", "tool call", "personal", "Read the release plan"],
  [1.5, "Tool use", "tool call", "personal", "Edit the onboarding screen"],
  [2, "Commits", "commit", "system", "Add the welcome step to onboarding"],
  [2.5, "Tool use", "tool call", "personal", "Run the onboarding tests"],
  [3, "Cloud sync", "cloud sync", "system", "Synced 186 rows"],
  [3.5, "Session turns", "session end", "personal", "Plan the first release"],
  [4, "Model routing", "routing", "personal", "Planning turn sent to the deep model"],
  [4.5, "Tool use", "tool call", "personal", "Look for open to-dos"],
  [5, "Workflow runs", "workflow run", "system", "Daily review finished"],
  [5.5, "Watcher", "watch event", "system", "Disk use back under the watch line"],
  [6, "Session turns", "session start", "personal", "Tidy the reading notes"],
  [6.5, "Tool use", "tool call", "personal", "Write the reading summary"],
  [7, "Tool use", "tool call", "personal", "Read the reading list"],
  [8, "Commits", "commit", "system", "Tidy the reading-list layout"],
  [8.5, "Tool use", "tool call", "personal", "Read the reading notes"],
  [9, "Session turns", "session end", "personal", "Tidy the reading notes"],
  [9.5, "Cloud sync", "cloud sync", "system", "Synced 212 rows"],
  [10, "Workflow runs", "workflow run", "system", "Notes backup finished"],
  [10.5, "Tool use", "tool call", "personal", "List the project files"],
  [11, "Session turns", "session start", "personal", "Plan the first release"],
  [11.5, "Tool use", "worker run", "personal", "Map the project files"],
  [12, "Watcher", "watch event", "system", "Battery health check passed"],
  [12.5, "Model routing", "routing", "personal", "Small edit sent to the fast model"],
  [13, "Tool use", "tool call", "personal", "Read the route list"],
  [13.5, "Tool use", "tool call", "personal", "Read the app shell"],
  [14, "Site releases", "deploy", "public", "Preview site published"],
  [14.5, "Tool use", "tool call", "personal", "Run the build"],
  [15, "Commits", "commit", "system", "Write the first release plan"],
  [15.5, "Watcher", "watch event", "system", "Backups checked and current"],
  [16, "Tool use", "tool call", "personal", "Edit the release plan"],
  [16.5, "Cloud sync", "cloud sync", "system", "Synced 97 rows"],
  [17, "Workflow runs", "workflow run", "system", "Inbox sweep finished"],
  [17.5, "Tool use", "tool call", "personal", "Search the web for release checklists"],
  [18, "Commits", "commit", "system", "Add the release checklist"],
  [18.5, "Tool use", "skill run", "personal", "Writing skill run"],
  [19, "Session turns", "session end", "personal", "Plan the first release"],
  [19.5, "Session turns", "session start", "personal", "Plan the first release"],
];

const LANES: Array<[string, string, string[]]> = [
  ["sessions", "Sessions", ["session start", "session end", "tool call", "routing", "skill run", "worker run"]],
  ["code", "Code and releases", ["commit", "deploy"]],
  ["apps", "Apps", []],
  ["gates", "Gates", []],
  ["watch", "Watching", ["watch event"]],
  ["work", "Workflows", ["workflow run"]],
  ["people", "People", []],
  ["record", "The record", ["cloud sync"]],
];

const SESSION_EDGES = new Set(["session start", "session end"]);

function window20(now: Date): Record<string, unknown> {
  const to = minuteOf(now);
  const minutes = 20;
  const from = to - minutes * MIN;
  const rows = ROWS.map(([ago, writer, stream, cls, text]) => ({
    ts: iso(to - ago * MIN),
    writer,
    stream,
    class: cls,
    ...(SESSION_EDGES.has(stream) ? { session: "sample-session-" + (text.startsWith("Tidy") ? "2" : "1") } : {}),
    title: text,
  }));
  const lanes = LANES.map(([key, label, streams]) => {
    const mine = rows.filter((r) => streams.includes(r.stream));
    const perMinute = Array.from({ length: minutes }, (_, i) => mine.filter((r) => Math.floor((Date.parse(r.ts) - from) / MIN) === i).length);
    const counted: Record<string, number> = {};
    for (const s of streams) counted[s] = mine.filter((r) => r.stream === s).length;
    return { key, label, rows: mine.length, streams: counted, perMinute };
  });
  const n = (s: string) => rows.filter((r) => r.stream === s).length;
  const counts = {
    sessions: new Set(rows.filter((r) => "session" in r).map((r) => (r as { session?: string }).session)).size,
    asks: 0, toolCalls: n("tool call"), commits: n("commit"), deploys: n("deploy"), releases: 0,
    refusals: 0, events: n("watch event"), appErrors: 0, workflowRuns: n("workflow run"), conversations: 0,
  };
  const total = rows.length;
  return {
    available: true,
    obfuscated: false,
    from: iso(from), to: iso(to), minutes,
    rows, truncated: false, total, lanes, counts,
    sentence: "In these 20 minutes: " + counts.sessions + " sessions, " + counts.toolCalls + " tool calls, " + counts.commits + " commits, " + counts.deploys + " deploy, " + counts.workflowRuns + " workflow runs, " + counts.events + " events (" + total + " rows in all).",
    blind: { silentWriters: [], unsealedDays: [], gaps: [], notIndexed: false },
  };
}

export const routes = {
  "/api/replay": overview,
  "/api/replay/moment": window20,
};
