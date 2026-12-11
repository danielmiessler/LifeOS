/**
 * The share source's sample (Pulse ISA F67): an /api/share answer for an install with no share command, a library of
 * two dozen invented files spread over the last month. Every file name, slug and size is invented; every link points at
 * the reserved share.example host, so nothing on the page reaches a real service.
 *
 * Times are laid out back from the hour the answer is drawn for, so polls within the hour draw the same rows.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** [filename, mime, size in bytes, hours before the anchor, views, link lifetime in days or null] */
const FILES: Array<[string, string, number, number, number, number | null]> = [
  ["launch-teaser-v3.mp4", "video/mp4", 148_000_000, 3, 41, null],
  ["onboarding-flow.png", "image/png", 2_400_000, 7, 12, 7],
  ["quarterly-notes.pdf", "application/pdf", 860_000, 20, 5, 30],
  ["garden-timelapse.mp4", "video/mp4", 312_000_000, 29, 118, null],
  ["team-photo-retreat.jpg", "image/jpeg", 6_100_000, 46, 64, null],
  ["podcast-episode-12.mp3", "audio/mpeg", 58_000_000, 52, 23, null],
  ["design-review-board.png", "image/png", 3_900_000, 70, 9, 7],
  ["release-notes-draft.md", "text/markdown", 18_000, 77, 3, 3],
  ["demo-walkthrough.mp4", "video/mp4", 96_000_000, 98, 187, null],
  ["dataset-sample.zip", "application/zip", 41_000_000, 121, 7, 30],
  ["reaction-loop.gif", "image/gif", 4_700_000, 140, 156, null],
  ["invoice-template.pdf", "application/pdf", 240_000, 166, 2, 14],
  ["workshop-slides.pdf", "application/pdf", 12_300_000, 190, 48, null],
  ["map-sketch.png", "image/png", 1_800_000, 214, 14, null],
  ["interview-raw-take.mp4", "video/mp4", 420_000_000, 260, 4, 7],
  ["reading-list.txt", "text/plain", 6_000, 301, 11, null],
  ["product-shots.zip", "application/zip", 88_000_000, 355, 19, 30],
  ["moodboard-autumn.jpg", "image/jpeg", 5_300_000, 402, 33, null],
  ["voice-memo-ideas.m4a", "audio/mp4", 9_400_000, 455, 1, 14],
  ["kitchen-remodel-plan.pdf", "application/pdf", 3_200_000, 510, 27, null],
  ["bike-route.gpx", "application/gpx+xml", 410_000, 566, 8, null],
  ["holiday-card.png", "image/png", 2_100_000, 610, 72, null],
  ["screen-recording-bug.mov", "video/quicktime", 64_000_000, 655, 6, 7],
  ["birthday-slideshow.mp4", "video/mp4", 205_000_000, 700, 94, null],
];

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A slug in the share service's alphabet, the same for a file on every draw. */
function slugOf(name: string, i: number): string {
  let h = 2166136261 ^ i;
  let out = "";
  for (let k = 0; k < 9; k++) {
    for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    out += BASE58[(h + k * 31) % BASE58.length];
  }
  return out;
}

function library(now: Date): Record<string, unknown> {
  const anchor = Math.floor(now.getTime() / HOUR) * HOUR;
  const shares = FILES.map(([filename, mime, size, hoursAgo, views, life], i) => {
    const created = anchor - hoursAgo * HOUR;
    const slug = slugOf(filename, i);
    return {
      slug,
      filename,
      size,
      mime,
      created_at: new Date(created).toISOString(),
      expires_at: life === null ? null : new Date(created + life * DAY).toISOString(),
      views,
      og: 0,
      url: "https://share.example/" + slug,
    };
  });
  return {
    available: true,
    shares,
    stats: { shares: shares.length, bytes: shares.reduce((s, r) => s + r.size, 0) },
    fetched_at: new Date(anchor).toISOString(),
    cache_age_ms: 0,
  };
}

export const routes = {
  "/api/share": library,
};
