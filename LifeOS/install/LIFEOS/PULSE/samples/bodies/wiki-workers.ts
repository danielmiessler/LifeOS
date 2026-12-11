/**
 * The wiki-workers source's sample (Pulse ISA F67): the /api/wiki/workers answer for an install whose Workers folder was
 * never set up (absent, or holding only the README the release ships). Six invented Cloudflare Workers, two of each kind
 * the folder names by prefix (`_A_` actions, `_P_` pipelines, and plain flows), each with the name its config deploys
 * under and when it last changed, spread over the last weeks.
 *
 * Every worker name is invented. Drawn against a fixed anchor, the start of the reader's current day, so every poll that
 * day returns the same list.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** [folder name, deployed name, days before the anchor, hour of that day] */
const WORKERS: Array<[string, string, number, number]> = [
  ["_A_LinkShortener", "link-shortener", 2, 10],
  ["_A_ResizeImages", "resize-images", 19, 16],
  ["_P_FeedDigest", "feed-digest", 1, 7],
  ["_P_NightlyBackupCheck", "nightly-backup-check", 6, 22],
  ["ContactForm", "contact-form", 33, 14],
  ["StatusPage", "status-page", 11, 9],
];

const kind = (name: string) => (name.startsWith("_A_") ? "action" : name.startsWith("_P_") ? "pipeline" : "flow");

function workers(now: Date): Record<string, unknown> {
  const anchor = new Date(now);
  anchor.setHours(0, 0, 0, 0);
  const list = WORKERS.map(([name, cfName, daysAgo, hour]) => ({
    name,
    type: kind(name),
    cfName,
    lastModified: new Date(anchor.getTime() - daysAgo * DAY + hour * HOUR).toISOString(),
  })).sort((a, b) => a.name.localeCompare(b.name));
  return {
    workers: list,
    total: list.length,
    actions: list.filter((w) => w.type === "action").length,
    pipelines: list.filter((w) => w.type === "pipeline").length,
    flows: list.filter((w) => w.type === "flow").length,
  };
}

export const routes = {
  "/api/wiki/workers": workers,
};
