/**
 * The growth source's sample (Pulse ISA F67): a whole /api/life/growth answer for an install with no audience source
 * connected. An invented newsletter, video channel and website, with thirty days of signups ending on the reader's
 * today, so the audience hero, list health, today, the signup bars, the channels, the videos and the web card draw.
 * The daily counts are a fixed series, so every poll draws the same page. Every title and number is invented.
 */

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Signups per day for the last thirty days, oldest first. */
const SIGNUPS = [31, 36, 42, 29, 24, 38, 44, 47, 35, 33, 27, 22, 39, 41, 52, 46, 37, 30, 26, 43, 48, 40, 36, 34, 28, 45, 51, 49, 42, 38];

const share = (total: number, parts: Array<[string, number]>) => {
  const sum = parts.reduce((s, [, w]) => s + w, 0);
  const out: Record<string, number> = {};
  let left = total;
  parts.forEach(([k, w], i) => {
    const n = i === parts.length - 1 ? left : Math.round((total * w) / sum);
    out[k] = n;
    left -= n;
  });
  return out;
};

function growth(now: Date): Record<string, unknown> {
  const dailyTrend = SIGNUPS.map((count, i) => {
    const d = new Date(now);
    d.setDate(d.getDate() - (SIGNUPS.length - 1 - i));
    return { date: dayKey(d), count };
  });
  const new30d = SIGNUPS.reduce((s, n) => s + n, 0);
  const new7d = SIGNUPS.slice(-7).reduce((s, n) => s + n, 0);
  const newToday = SIGNUPS[SIGNUPS.length - 1]!;
  const mix: Array<[string, number]> = [["recommendation", 34], ["referral", 22], ["direct", 19], ["magic_link", 11], ["import", 8], ["api", 6]];
  return {
    generatedAt: new Date(now.getTime() - 4 * 60_000).toISOString(),
    newsletter: {
      totalActive: 12_480,
      free: 11_720,
      premium: 760,
      newToday,
      new7d,
      new30d,
      avgPerDay7d: Math.round((new7d / 7) * 10) / 10,
      avgPerDay30d: Math.round((new30d / 30) * 10) / 10,
      openRate: 46.2,
      clickRate: 4.1,
      dailyTrend,
      todayChannels: share(newToday, mix.filter(([k]) => k !== "import")),
      channels30d: share(new30d, mix),
    },
    youtube: {
      subscribers: 8_340,
      totalViews: 412_900,
      videoCount: 64,
      recentVideos: [
        { title: "A calmer weekly review in twenty minutes", views: 18_240, likes: 1_130, comments: 142 },
        { title: "Building a small tool people pay for", views: 12_610, likes: 884, comments: 97 },
        { title: "What a year of morning pages taught me", views: 9_870, likes: 702, comments: 61 },
        { title: "Three notebooks, one system", views: 7_420, likes: 515, comments: 48 },
        { title: "Studio tour: a desk built for focus", views: 5_930, likes: 401, comments: 37 },
      ],
    },
    web: { range: "7d", pageviews: 18_420, visitors: 6_910 },
    errors: [],
  };
}

export const routes = {
  "/api/life/growth": growth,
};
