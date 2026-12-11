/**
 * The conduit source's sample (Pulse ISA F67): today, the last week, the four capture sources and the hourly read, for an
 * install whose capture service has never run. Every app label is a generic kind of app, never a product; the days are
 * drawn against a fixed anchor (the reader's clock floored to the minute), so repeated polls give the same rows.
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const VERSION = "1.0.0";
const anchorOf = (now: Date) => Math.floor(now.getTime() / MIN) * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

type Kind = "creation" | "consumption" | "neutral";
/** [label, kind, share of the day's minutes]. */
const APPS: Array<[string, Kind, number]> = [
  ["Code editor", "creation", 0.27],
  ["Terminal", "creation", 0.14],
  ["Notes", "creation", 0.09],
  ["Design tool", "creation", 0.06],
  ["Browser: docs", "neutral", 0.1],
  ["Email", "neutral", 0.08],
  ["Chat", "neutral", 0.06],
  ["Video site", "consumption", 0.09],
  ["News reader", "consumption", 0.06],
  ["Music player", "consumption", 0.05],
];

/** [total minutes, creation tilt, sessions, commits] for the seven days before today, oldest first. */
const WEEK: Array<[number, number, number, number]> = [
  [372, 0.06, 4, 9], [418, 0.1, 5, 14], [296, -0.08, 3, 4], [455, 0.12, 6, 17], [338, 0.0, 4, 8], [182, -0.15, 2, 1], [240, -0.05, 2, 3],
];

function record(date: string, total: number, tilt: number, sessions: number, commits: number): Record<string, unknown> {
  const blocks = APPS.map(([label, kind, share]) => {
    const lean = kind === "creation" ? 1 + tilt : kind === "consumption" ? 1 - tilt * 2 : 1;
    return { label, kind, minutes: Math.max(1, Math.round(total * share * lean)) };
  });
  const sum = (k: Kind) => blocks.filter((b) => b.kind === k).reduce((n, b) => n + b.minutes, 0);
  return {
    date, conduitVersion: VERSION,
    totalMinutes: blocks.reduce((n, b) => n + b.minutes, 0),
    creationMinutes: sum("creation"), consumptionMinutes: sum("consumption"), neutralMinutes: sum("neutral"),
    blocks, commits, sessions,
  };
}

function today(now: Date): Record<string, unknown> {
  return record(dayKey(anchorOf(now)), 286, 0.08, 3, 7);
}

function recent(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  // Newest first, as the module serves them.
  return { records: WEEK.map(([total, tilt, sessions, commits], i) => record(dayKey(at - (WEEK.length - i) * DAY), total, tilt, sessions, commits)).reverse() };
}

function sources(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  return {
    pollIntervalSec: 120,
    generatedAt: iso(at),
    date: dayKey(at),
    sources: [
      { id: "appFocus", label: "App focus", captures: "Which app is in front, every poll", eventType: "app_focus", enabled: true, pollIntervalSec: 120, eventsToday: 143, lastEventTs: iso(at - 1 * MIN) },
      { id: "git", label: "Git commits", captures: "Commits in the repos you list", eventType: "git_commit", enabled: true, pollIntervalSec: 120, eventsToday: 7, lastEventTs: iso(at - 4 * MIN) },
      { id: "claudeSession", label: "LifeOS sessions", captures: "Assistant sessions starting and ending", eventType: "session", enabled: true, pollIntervalSec: 120, eventsToday: 6, lastEventTs: iso(at - 3 * MIN) },
      { id: "github", label: "GitHub activity", captures: "Pull requests and issues you touch", eventType: "github", enabled: false, pollIntervalSec: 120, eventsToday: 0, lastEventTs: null },
    ],
  };
}

function insight(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  return {
    available: true,
    stale: false,
    building: false,
    date: dayKey(at),
    generatedAt: iso(at - 26 * MIN),
    level: "hourly",
    model: "sample model",
    eventsConsidered: 156,
    narrative: "A building morning: most of the time went to the editor and the terminal on one small app, with short breaks for email and chat. The afternoon tilted toward reading, and the evening was mostly video and music.",
    contentTypes: [
      { label: "Writing code", share: 0.38, evidence: "Long editor and terminal stretches with seven commits" },
      { label: "Reading documentation", share: 0.16, evidence: "Browser docs tabs between build sessions" },
      { label: "Messages and email", share: 0.14, evidence: "Short, frequent switches to email and chat" },
      { label: "Note-taking", share: 0.1, evidence: "Notes open beside the editor" },
      { label: "Watching video", share: 0.14, evidence: "An evening block on the video site" },
      { label: "Listening to music", share: 0.08, evidence: "The music player in front between tasks" },
    ],
  };
}

export const routes = {
  "/api/conduit/today": today,
  "/api/conduit/recent": recent,
  "/api/conduit/sources": sources,
  "/api/conduit/insight": insight,
};
