// The facts the Subscriptions tab draws (Pulse ISA F65), read from recurring.json's `subscribers` block and its monthly
// rows, plus the newsletter's free readers from /api/life/growth. Pure, so tests/subscriptions-tab.test.ts checks the
// arithmetic without a server and SubscriptionsTab.tsx only draws. Product names come from the data, never from code.
import type { RecurringData, RecurringTrials, TrialStats } from "./RecurringTab";
import { inRange, movesIn, type MonthRange } from "./financeRange";
import { fmtDateTime } from "../../lib/time";

export interface ProductSubs { subscribers: number; mrr: number; list_mrr: number; started_30d: number; ended_30d: number }
export interface SubscribersBlock { as_of: string; basis?: string; by_product: Record<string, ProductSubs>; retired?: Record<string, { moving_to?: string; since?: string }>; accounts?: Record<string, string>; error?: string; moves_by_month?: Record<string, Record<string, { started: number; ended: number }>> }
export type RecurringWithSubs = RecurringData & { subscribers?: SubscribersBlock; trials?: RecurringTrials | null };

/** Where the newsletter's free readers come from: the growth surface, which Pulse answers only while its module is on. */
export const GROWTH_PATH = "/api/life/growth";

/** Pulse's answer from /api/config/modules: the resolved [modules] map, absent on a daemon that predates it. */
export interface ModulesAnswer { modules?: Record<string, boolean> }

/**
 * The path the tab reads the newsletter from, or null while it must not ask. Pulse answers /api/life/growth with no
 * newsletter (`module_off`) unless the growth module is on (a module the map leaves out counts as off there, see
 * ROUTE_MODULES in lib/modules.ts), so the tab waits for the module map and asks only when it says growth is on. A map that failed to
 * load, or a daemon that serves none, leaves the read as it was (the nav fails open the same way, useEnabledModules).
 */
export function growthFeedPath(answer: ModulesAnswer | null | undefined, mapFailed: boolean): string | null {
  if (mapFailed) return GROWTH_PATH;
  if (answer === undefined) return null;
  if (!answer || !answer.modules) return GROWTH_PATH;
  return answer.modules.growth === true ? GROWTH_PATH : null;
}

/** True when the module map is in and says this install has the growth module off, so the newsletter has no source here. */
export function growthModuleOff(answer: ModulesAnswer | null | undefined): boolean {
  return !!answer?.modules && answer.modules.growth !== true;
}

export interface SubsRow {
  name: string;
  subscribers: number;
  mrr: number;
  listMrr: number;
  /** This product's share of subscription MRR now, 0–1. */
  share: number;
  started: number;
  ended: number;
  /** The last twelve complete months of this product's MRR, oldest first; a month with nothing reads 0. */
  trend: { month: string; mrr: number }[];
  /** Percent change from the first to the last month of `trend`; null when the first month was 0. */
  change12: number | null;
  /** When `change12` is null: the first month in `trend` with billed revenue, or null when it has none. */
  billedSince: string | null;
  /** This product's trials, or null when the read carries no trial detail or the product has none. */
  trial: RowTrial | null;
}

/** A product's trials as the card draws them. */
export interface RowTrial {
  /** Subscriptions in trial now, and what they renew into a month. */
  inTrial: number;
  mrr: number;
  /** Trials started over the tab's period (the date filter's months, else the last 30 days). */
  started: number;
  /** Trials that ended in the last 12 months: how many went on to pay and how many were dropped. */
  converted: number;
  canceled: number;
  /** converted / (converted + canceled), or null when no trial has ended in 12 months. */
  pastRate: number | null;
}

export interface SubsView {
  asOf: string;
  rows: SubsRow[];
  total: { mrr: number; arr: number; listMrr: number; subscribers: number; started: number; ended: number };
  /** Average revenue a paying subscriber brings in a month. */
  perSubscriber: number | null;
  /** Retired products still billing: no card, not in the totals, named with where members are moving. */
  retired: (SubsRow & { movingTo: string | null })[];
  error: string | null;
  /** What the started and left counts cover: "Last 30 days", or the date filter's span. */
  period: string;
  /** Every product's trials together, retired products left out; null when the read carries no trial detail. */
  trials: { inTrial: number; mrr: number; started: number; converted: number; canceled: number; pastRate: number | null } | null;
}

const rateOf = (converted: number, canceled: number) => (converted + canceled > 0 ? converted / (converted + canceled) : null);
const ZERO_SUBS: ProductSubs = { subscribers: 0, mrr: 0, list_mrr: 0, started_30d: 0, ended_30d: 0 };

/** Trials started per product over the range's months, or null without a range or a monthly record. */
function trialStartsIn(byMonth: Record<string, Record<string, number>> | undefined, range: Pick<MonthRange, "from" | "to"> | null | undefined): Record<string, number> | null {
  if (!range || !byMonth) return null;
  const by: Record<string, number> = {};
  for (const [ym, prods] of Object.entries(byMonth)) if (inRange(ym, range)) for (const [p, n] of Object.entries(prods)) by[p] = (by[p] ?? 0) + n;
  return by;
}

/** The view, or null when recurring.json carries no subscriber read yet. */
export function buildSubscriptions(rec: RecurringWithSubs | null | undefined, range?: Pick<MonthRange, "from" | "to" | "label"> | null): SubsView | null {
  const block = rec?.subscribers;
  if (!block) return null;
  // With a date filter: starts and ends over its months, and revenue lines over its complete months (the last twelve
  // when it holds fewer than two). Without one, or before the builder wrote monthly moves: the last 30 days.
  const allComplete = (rec?.months ?? []).filter((m) => !m.partial);
  const inSpan = range ? allComplete.filter((m) => inRange(m.month, range)) : [];
  const complete = inSpan.length >= 2 ? inSpan : allComplete.slice(-12);
  const moves = range && block.moves_by_month ? movesIn(block.moves_by_month, range).by : null;
  const startedOf = (name: string, s: ProductSubs) => (moves ? moves[name]?.started ?? 0 : s.started_30d);
  const endedOf = (name: string, s: ProductSubs) => (moves ? moves[name]?.ended ?? 0 : s.ended_30d);
  const isRetired = (name: string) => !!block.retired?.[name];
  // Trials per product. A product in trial with nobody paying yet still gets a row, so its trials show.
  const detail: Record<string, TrialStats> | null = rec?.trials?.detail ?? null;
  const trialStarts = trialStartsIn(rec?.trials?.started_by_month, range);
  const trialStartedOf = (name: string) => (trialStarts ? trialStarts[name] ?? 0 : detail?.[name]?.started_30d ?? 0);
  const trialOf = (name: string): RowTrial | null => {
    const t = detail?.[name];
    if (!t) return null;
    const started = trialStartedOf(name);
    if (t.in_trial === 0 && started === 0 && t.converted_12m + t.canceled_12m === 0) return null;
    return { inTrial: t.in_trial, mrr: t.mrr, started, converted: t.converted_12m, canceled: t.canceled_12m, pastRate: rateOf(t.converted_12m, t.canceled_12m) };
  };
  const byProduct: Record<string, ProductSubs> = { ...(block.by_product ?? {}) };
  for (const name of Object.keys(detail ?? {})) byProduct[name] ??= ZERO_SUBS;
  const live = Object.entries(byProduct).filter(([n, s]) => s.subscribers > 0 || startedOf(n, s) > 0 || endedOf(n, s) > 0 || (detail?.[n]?.in_trial ?? 0) > 0 || trialStartedOf(n) > 0);
  const entries = live.filter(([n]) => !isRetired(n));
  const totalMrr = entries.reduce((a, [, s]) => a + s.mrr, 0);
  const toRow = ([name, s]: [string, ProductSubs]): SubsRow => {
    const trend = complete.map((m) => ({ month: m.month, mrr: Math.max(0, m.products?.[name] ?? 0) }));
    const first = trend[0]?.mrr ?? 0, last = trend[trend.length - 1]?.mrr ?? 0;
    return { name, subscribers: s.subscribers, mrr: s.mrr, listMrr: s.list_mrr, share: totalMrr > 0 ? s.mrr / totalMrr : 0, started: startedOf(name, s), ended: endedOf(name, s),
      trend, change12: first > 0 && trend.length > 1 ? ((last - first) / first) * 100 : null, billedSince: first > 0 ? null : trend.find((t) => t.mrr >= 1)?.month ?? null, trial: trialOf(name) };
  };
  const retired = live.filter(([n]) => isRetired(n)).map((e) => ({ ...toRow(e), share: 0, movingTo: block.retired?.[e[0]]?.moving_to ?? null }));
  const rows: SubsRow[] = entries
    .map(toRow)
    .sort((a, b) => b.mrr - a.mrr || b.subscribers - a.subscribers);
  const sum = (f: (r: SubsRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const subscribers = sum((r) => r.subscribers);
  const tr = rows.map((r) => r.trial).filter((t): t is RowTrial => !!t);
  const tsum = (f: (t: RowTrial) => number) => tr.reduce((a, t) => a + f(t), 0);
  const trials = detail ? { inTrial: tsum((t) => t.inTrial), mrr: tsum((t) => t.mrr), started: tsum((t) => t.started), converted: tsum((t) => t.converted), canceled: tsum((t) => t.canceled), pastRate: rateOf(tsum((t) => t.converted), tsum((t) => t.canceled)) } : null;
  return {
    asOf: block.as_of,
    rows,
    total: { mrr: totalMrr, arr: totalMrr * 12, listMrr: sum((r) => r.listMrr), subscribers, started: sum((r) => r.started), ended: sum((r) => r.ended) },
    perSubscriber: subscribers > 0 ? totalMrr / subscribers : null,
    retired,
    error: block.error ?? null,
    period: moves && range ? range.label : "Last 30 days",
    trials,
  };
}

/**
 * Products at or above `min` share of revenue get a card each, and so does any product with trials running or started,
 * so a new product's trials show before anyone pays; the rest are listed together as smaller lines.
 */
export function splitMinor(rows: SubsRow[], min = 0.02): { major: SubsRow[]; minor: SubsRow[] } {
  const big = (r: SubsRow) => r.share >= min || (!!r.trial && (r.trial.inTrial > 0 || r.trial.started > 0));
  return { major: rows.filter(big), minor: rows.filter((r) => !big(r)) };
}

/** A true minus sign, so a negative count reads as one. */
export const MINUS = "−";

/** "+12" / "−4" / "0". */
export const signedCount = (n: number): string => (n > 0 ? "+" + n : n < 0 ? MINUS + Math.abs(n) : "0");

/** How long ago an ISO time was, in plain words: "just now", "12 minutes ago", "3 hours ago", "2 days ago". */
export function ago(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (!Number.isFinite(m)) return "at an unknown time";
  if (m < 2) return "just now";
  if (m < 90) return m + " minutes ago";
  const h = Math.round(m / 60);
  if (h < 36) return h + " hours ago";
  return Math.round(h / 24) + " days ago";
}

// ─── New accounts: each product's signups and where they came from (Pulse ISA F72), from product-signups.json ───

export interface SignupRowIn { created_at: string; channel: string; subscribed: boolean; first_ref?: string | null; first_campaign?: string | null; last_ref?: string | null; last_campaign?: string | null }
export interface SignupsReportIn { as_of: string; days: number; total_signups: number; signups: SignupRowIn[]; by_channel: { channel: string; signups: number; subscribed: number }[] }
export interface SignupsProductIn { key: string; name: string; state: "ok" | "stale" | "unconfigured"; read_at: string; reason?: string; report?: SignupsReportIn }
/** What /api/life/finances/signups answers: the file the builder wrote, or { configured: false, reason }. */
export interface SignupsFile { configured?: boolean; reason?: string; updated?: string; products?: SignupsProductIn[] }

const CHANNEL_WORDS: Record<string, string> = {
  unrecorded: "Not recorded", "ai-assistant": "AI assistant", hackernews: "Hacker News", x: "X", github: "GitHub", linkedin: "LinkedIn", youtube: "YouTube",
};
/** A channel as words a person reads: "Newsletter", "Not recorded", "AI assistant", "Hacker News". */
export function channelWord(channel: string): string {
  const known = CHANNEL_WORDS[channel];
  if (known) return known;
  const words = channel.replace(/[-_]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Unknown";
}

export interface SignupsChannelView { channel: string; label: string; signups: number; subscribed: number }
export interface SignupsRecentView {
  /** ISO time the account was made. */
  at: string;
  /** The date and 24-hour time in the reader's zone. */
  when: string;
  channel: string;
  label: string;
  /** The campaign, else the referring site; null when it has neither. */
  source: string | null;
  subscribed: boolean;
}
export interface SignupsProductView {
  key: string;
  name: string;
  state: "ok" | "stale" | "unconfigured";
  /** A plain line for a stale or unconfigured product; null when the numbers are current. */
  note: string | null;
  /** Accounts made in the 7 and 30 days up to the read, and all time; null when there is no report to count. */
  counts: { d7: number; d30: number; total: number } | null;
  channels: SignupsChannelView[];
  /** The newest accounts, newest first, at most RECENT_MAX. */
  recent: SignupsRecentView[];
}
export interface SignupsView { updated: string | null; products: SignupsProductView[] }

export const RECENT_MAX = 12;
const DAY_MS = 86_400_000;

/** A referring address as its host: "https://news.example.test/a?b=1" reads "news.example.test". */
function refWord(ref: string): string {
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(ref) ? ref : "https://" + ref).hostname.replace(/^www\./, "") || ref; } catch { return ref; }
}

/**
 * The view of product-signups.json, or null when there is nothing to draw: no file, a not-set-up answer, or no product.
 * Windows count back from the moment of the read, so a stale product's numbers agree with the time the line gives.
 */
export function buildSignups(file: SignupsFile | null | undefined): SignupsView | null {
  if (!file || file.configured === false || !Array.isArray(file.products) || file.products.length === 0) return null;
  const products = file.products.map((p): SignupsProductView => {
    const r = p.report;
    const base = { key: p.key, name: p.name, state: p.state, counts: null, channels: [], recent: [] };
    if (p.state === "unconfigured" || !r) {
      return { ...base, note: p.state === "unconfigured" ? p.reason ?? "Its admin key is not on this machine yet." : "Nothing has been read from it yet. " + (p.reason ?? "") };
    }
    const asOf = Date.parse(r.as_of);
    const sorted = [...r.signups].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const channels = [...r.by_channel].sort((a, b) => b.signups - a.signups).map((c) => ({ channel: c.channel, label: channelWord(c.channel), signups: c.signups, subscribed: c.subscribed }));
    return {
      ...base,
      note: p.state === "stale" ? "These numbers are from " + fmtDateTime(p.read_at) + ". " + (p.reason ?? "") : null,
      counts: { d7: sorted.filter((s) => Date.parse(s.created_at) >= asOf - 7 * DAY_MS).length, d30: r.by_channel.reduce((a, c) => a + c.signups, 0), total: r.total_signups },
      channels,
      recent: sorted.slice(0, RECENT_MAX).map((s) => {
        const campaign = s.first_campaign || s.last_campaign, ref = s.first_ref || s.last_ref;
        return { at: s.created_at, when: fmtDateTime(s.created_at), channel: s.channel, label: channelWord(s.channel), source: campaign || (ref ? refWord(ref) : null), subscribed: s.subscribed };
      }),
    };
  });
  return { updated: file.updated ?? null, products };
}

// ─── Sponsorships from monthly sales and accounts receivable reports ───

export interface SponsorshipFeed {
  agency: string;
  updated: string;
  commission_rate: number;
  summary: { latest_month: string; latest_month_gross: number; latest_month_deals: number; latest_month_net_est: number; latest_month_commission_est?: number; trailing_months: number; trailing_gross: number; trailing_avg_per_month: number };
  months: { month: string; gross: number; deals: number }[];
  ar: { report_date: string; totals: { gross: number; commission: number; net: number; count: number }; overdue: { count: number; gross: number; net: number } } | null;
  collections?: { from: string; to: string; count: number; gross: number; commission: number; net: number }[];
}

export interface SponsorshipView {
  agency: string;
  updated: string;
  rate: number;
  sold: { month: string; gross: number; deals: number; toUs: number; toAgency: number };
  /** The last collection period: receivables that cleared between the two newest AR reports. */
  collected: { from: string; to: string; count: number; gross: number; toUs: number; toAgency: number } | null;
  owed: { gross: number; toUs: number; toAgency: number; count: number; overdueCount: number; overdueToUs: number; asOf: string } | null;
  /** Bookings by month, the last twelve the reports cover, oldest first. */
  trend: { month: string; gross: number }[];
  avgPerMonth: number;
}

export function buildSponsorships(s: SponsorshipFeed | null | undefined): SponsorshipView | null {
  if (!s?.summary) return null;
  const sm = s.summary, rate = s.commission_rate ?? 0;
  const c = s.collections?.at(-1) ?? null;
  return {
    agency: s.agency, updated: s.updated, rate,
    sold: { month: sm.latest_month, gross: sm.latest_month_gross, deals: sm.latest_month_deals, toUs: sm.latest_month_net_est, toAgency: sm.latest_month_commission_est ?? Math.round(sm.latest_month_gross * rate) },
    collected: c ? { from: c.from, to: c.to, count: c.count, gross: c.gross, toUs: c.net, toAgency: c.commission } : null,
    owed: s.ar ? { gross: s.ar.totals.gross, toUs: s.ar.totals.net, toAgency: s.ar.totals.commission, count: s.ar.totals.count, overdueCount: s.ar.overdue.count, overdueToUs: s.ar.overdue.net, asOf: s.ar.report_date } : null,
    trend: (s.months ?? []).slice(-12).map((m) => ({ month: m.month, gross: m.gross })),
    avgPerMonth: sm.trailing_avg_per_month,
  };
}

// ─── Trials: what the headline would read if a share of today's trials convert ───

/** The conversion rates the toggle offers; 0 is off. "past" is each product's own rate over the last 12 months. */
export const TRIAL_RATES = [0, "past", 0.5, 0.75, 1] as const;
export type TrialRate = number | "past";

export interface TrialAdd { addMrr: number; addSubscribers: number; rate: number }
export interface TrialProjection { rate: number; addMrr: number; addSubscribers: number; mrr: number; arr: number; subscribers: number; byProduct: Record<string, TrialAdd> }

/**
 * The headline and each product with `rate` of the trials converting at the price they renew into. With per-product
 * detail, "past" uses each product's own share of trials that converted over 12 months (all products' rate when a product
 * has no ended trials). Trials on a retired product are left out, as the product is. Subscribers round to whole people.
 */
export function projectTrials(view: SubsView, trials: { count: number; by_product: Record<string, number> } | null | undefined, rate: TrialRate | number): TrialProjection {
  const byProduct: Record<string, TrialAdd> = {};
  const withDetail = view.rows.some((r) => r.trial);
  if (withDetail) {
    const fallback = view.trials?.pastRate ?? 0;
    for (const r of view.rows) {
      if (!r.trial || r.trial.inTrial === 0) continue;
      const p = rate === "past" ? r.trial.pastRate ?? fallback : Math.max(0, Math.min(1, rate));
      byProduct[r.name] = { rate: p, addMrr: r.trial.mrr * p, addSubscribers: Math.round(r.trial.inTrial * p) };
    }
  } else {
    // An older read without per-product detail: the trial count is not split by product, so it is scaled by the share
    // of trial revenue that is not on a retired product.
    const r = rate === "past" ? 0 : Math.max(0, Math.min(1, rate));
    const retired = new Set(view.retired.map((x) => x.name));
    const entries = Object.entries(trials?.by_product ?? {}).filter(([p]) => !retired.has(p));
    const trialMrr = entries.reduce((a, [, v]) => a + v, 0);
    const allMrr = Object.values(trials?.by_product ?? {}).reduce((a, v) => a + v, 0);
    const count = trials ? (allMrr > 0 ? trials.count * (trialMrr / allMrr) : trials.count) : 0;
    for (const [p, v] of entries) byProduct[p] = { rate: r, addMrr: v * r, addSubscribers: 0 };
    const addMrr = trialMrr * r, addSubscribers = Math.round(count * r);
    return { rate: r, addMrr, addSubscribers, mrr: view.total.mrr + addMrr, arr: (view.total.mrr + addMrr) * 12, subscribers: view.total.subscribers + addSubscribers, byProduct };
  }
  const adds = Object.values(byProduct);
  const addMrr = adds.reduce((a, x) => a + x.addMrr, 0), addSubscribers = adds.reduce((a, x) => a + x.addSubscribers, 0);
  const inTrialMrr = view.trials?.mrr ?? 0;
  return { rate: inTrialMrr > 0 ? addMrr / inTrialMrr : 0, addMrr, addSubscribers, mrr: view.total.mrr + addMrr, arr: (view.total.mrr + addMrr) * 12, subscribers: view.total.subscribers + addSubscribers, byProduct };
}
