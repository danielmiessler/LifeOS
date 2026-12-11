// The facts /growth draws (Pulse ISA F44, ISC-883), read from the shape /api/life/growth serves. Every function here is
// pure, so tests/glow-growth.test.tsx checks the arithmetic without a server and GrowthViews.tsx only draws.
import { plainError } from "@/app/today/sections";

export interface NewsletterData {
  totalActive: number;
  free: number;
  premium: number;
  newToday: number;
  new7d: number;
  new30d: number;
  avgPerDay7d: number;
  avgPerDay30d: number;
  openRate: number;
  clickRate: number;
  dailyTrend: { date: string; count: number }[];
  todayChannels: Record<string, number>;
  channels30d: Record<string, number>;
}

export interface YoutubeData {
  subscribers: number;
  totalViews: number;
  videoCount: number;
  recentVideos: { title: string; views: number; likes: number; comments: number }[];
}

export interface WebData {
  range: string;
  pageviews: number;
  visitors: number;
}

export interface GrowthData {
  generatedAt: string;
  newsletter: NewsletterData | null;
  youtube: YoutubeData | null;
  web: WebData | null;
  /** One line per source that was set up and then failed to read; absent for a source never set up. */
  errors?: string[];
  /** false when no audience source is connected on this install; `reason` then says so in plain words. */
  configured?: boolean;
  reason?: string;
}

export interface GoalsData {
  goals?: Array<{ id: string; text: string; progress?: number | null }>;
}

/** A count short enough for a readout: 716, 12.5K, 250K, 1.2M. */
export function compact(n: number): string {
  const a = Math.abs(n);
  const trim = (s: string) => s.replace(/\.0$/, "");
  if (a >= 1_000_000) return trim((n / 1_000_000).toFixed(1)) + "M";
  if (a >= 100_000) return Math.round(n / 1000) + "K";
  if (a >= 1_000) return trim((n / 1_000).toFixed(1)) + "K";
  return String(Math.round(n));
}

/** A whole count with thousands separators, fixed to en-US so a test and the page agree. */
export const whole = (n: number): string => Math.round(n).toLocaleString("en-US");

/** A rate as the feed gives it, to at most two decimals and no trailing zeros. */
export const pct = (v: number): string => String(Math.round(v * 100) / 100);

/** "2026-11-05" → "11/05", the day label the page has always used. */
export function mmdd(d: string): string {
  const p = d.split("-");
  return p.length === 3 ? p[1] + "/" + p[2] : d;
}

/**
 * Find the next multiple of the count's order of magnitude, the amount left, progress through the step,
 * and days left at the daily pace.
 */
export function nextMilestone(total: number, perDay: number): { target: number; from: number; toGo: number; frac: number; days: number | null } {
  const t = Math.max(0, Math.floor(total));
  const mag = t >= 10 ? Math.pow(10, Math.floor(Math.log10(t))) : 10;
  const target = (Math.floor(t / mag) + 1) * mag;
  const from = target - mag;
  const toGo = target - t;
  return { target, from, toGo, frac: (t - from) / mag, days: perDay > 0 ? Math.ceil(toGo / perDay) : null };
}

/** This week's daily signups against the month's: the ratio, and a word for it (within 10% reads as steady). */
export function signupPace(avg7: number, avg30: number): { ratio: number | null; word: "faster" | "slower" | "steady" | null; changePct: number | null } {
  if (!(avg30 > 0)) return { ratio: null, word: null, changePct: null };
  const ratio = avg7 / avg30;
  const changePct = Math.round((ratio - 1) * 100);
  return { ratio, changePct, word: Math.abs(changePct) < 10 ? "steady" : changePct > 0 ? "faster" : "slower" };
}

/** The trend read back in weeks, newest first: each run of seven days with its total, the oldest run possibly shorter. */
export function weeklyRuns(trend: readonly { date: string; count: number }[]): Array<{ from: string; to: string; days: number; total: number }> {
  const out: Array<{ from: string; to: string; days: number; total: number }> = [];
  for (let end = trend.length; end > 0; end -= 7) {
    const run = trend.slice(Math.max(0, end - 7), end);
    out.push({ from: run[0]!.date, to: run[run.length - 1]!.date, days: run.length, total: run.reduce((s, d) => s + d.count, 0) });
  }
  return out;
}

/** The trend's best day (the latest of a tie) and its mean per day; null for an empty trend. */
export function trendStats(trend: readonly { date: string; count: number }[]): { best: { date: string; count: number }; mean: number; total: number } | null {
  if (trend.length === 0) return null;
  let best = trend[0]!;
  for (const d of trend) if (d.count >= best.count) best = d;
  const total = trend.reduce((s, d) => s + d.count, 0);
  return { best, mean: total / trend.length, total };
}

const CHANNEL_NAMES: Record<string, string> = {
  recommendation: "Recommendations",
  recommendations: "Recommendations",
  referral: "Referrals",
  api: "API sign-ups",
  direct: "Direct",
  import: "Imports",
  magic_link: "Magic links",
};

/** A signup channel as a reader says it: "recommendation" → "Recommendations"; an unknown one is spaced and capitalised. */
export function channelName(key: string): string {
  const k = key.trim().toLowerCase();
  if (CHANNEL_NAMES[k]) return CHANNEL_NAMES[k]!;
  const spaced = key.replace(/[_-]+/g, " ").trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : "Unknown";
}

/** Where the month's signups came from, largest first, each with its share and today's count. */
export function sourceRows(channels30d: Record<string, number>, today: Record<string, number>): Array<{ key: string; name: string; count: number; share: number; today: number }> {
  const rows = Object.entries(channels30d).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((s, [, v]) => s + v, 0) || 1;
  return rows.map(([key, count]) => ({ key, name: channelName(key), count, share: (count / total) * 100, today: today[key] ?? 0 }));
}

/** Today's signups by channel, largest first, under the names the month's list uses. */
export function todayRows(today: Record<string, number>): Array<{ key: string; name: string; count: number }> {
  return Object.entries(today).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, name: channelName(key), count }));
}

export type SourceKey = "newsletter" | "youtube" | "web";
export const SOURCE_LABEL: Record<SourceKey, string> = { newsletter: "The newsletter", youtube: "YouTube", web: "Web traffic" };

export interface SourceIssue {
  source: SourceKey | "other";
  /** not-connected: this machine has no account for it; failed: it is connected and the read went wrong. */
  kind: "not-connected" | "failed";
  /** One plain sentence, never a key name, path or raw output; absent when nothing plain is left to say. */
  reason?: string;
}

/** A reason with every configuration key, parenthetical aside and path taken out, or nothing when that leaves no sense. */
function plainReason(raw: string): string | undefined {
  const lowered = raw.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  if (/\bno RUM data\b/i.test(lowered)) return "The web analytics account returned no visitor numbers for this week.";
  const p = plainError(lowered);
  if (!p || /[A-Z]{2,}_[A-Z_]+|\.env\b|[\\/]|`/.test(p)) return undefined;
  return p;
}

/** The route's errors list, one plain issue per entry ("newsletter: missing …" is a source not connected here). */
export function sourceIssues(errors: readonly string[] | undefined): SourceIssue[] {
  return (errors ?? []).map((e) => {
    const m = e.match(/^\s*(newsletter|youtube|web)\b[^:]*:\s*([\s\S]*)$/i);
    const source = (m?.[1]?.toLowerCase() as SourceKey | undefined) ?? "other";
    const body = m ? m[2]! : e;
    if (/^missing\b/i.test(body.trim())) return { source, kind: "not-connected" as const };
    return { source, kind: "failed" as const, reason: plainReason(body) };
  });
}

/** The first issue for a source, so its section can say what happened. */
export const issueFor = (issues: readonly SourceIssue[], source: SourceKey): SourceIssue | undefined => issues.find((i) => i.source === source);

/** The days a range such as "7d" covers, or null when it says no number of days. */
export function rangeDays(range: string): number | null {
  const m = range.match(/(\d+)\s*d/i);
  return m ? Math.max(1, parseInt(m[1]!, 10)) : null;
}

/** "7d" → "last 7 days"; any other range word is kept as it is. */
export function rangeWords(range: string): string {
  const d = rangeDays(range);
  return d === null ? range : d === 1 ? "last day" : "last " + d + " days";
}

const AUDIENCE = /newsletter|subscriber|follower|video|youtube|linkedin|audience|podcast|blog|readers?\b/i;

/** The goals the audience feeds: the ones that name a channel, a follower count or the newsletter platform. */
export function audienceGoals(goals: GoalsData | null | undefined): Array<{ id: string; text: string; progress: number | null }> {
  return (goals?.goals ?? []).filter((g) => AUDIENCE.test(g.text))
    .map((g) => ({ id: g.id, text: g.text, progress: typeof g.progress === "number" && Number.isFinite(g.progress) ? Math.max(0, Math.min(100, Math.round(g.progress))) : null }));
}

/** A goal's statement without the dated aside in brackets after it; a goal that opens with a bracket stays whole. */
export function goalStatement(text: string): string {
  const i = text.indexOf(" (");
  const head = (i > 0 ? text.slice(0, i) : text).trim().replace(/[\s,;:—–-]+$/, "");
  return head || text.trim();
}
