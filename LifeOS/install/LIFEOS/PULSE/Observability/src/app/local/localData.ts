// The facts /local draws, worked out from what GET /api/local-intelligence and its /history route serve (Pulse ISA F44,
// ISC-887). Pure: no React, no fetch, so tests/glow-local.test.tsx runs every rule here on made-up digests.
import { SERIES } from "@/lib/halo-series";
import { plainError } from "@/app/today/sections";

export type SourceStatus = "ok" | "unavailable" | "empty";
export type Item = { title: string; source: string; url: string; date: string; summary?: string };
export type FetchResult = { items: Item[]; source_status: SourceStatus; errors?: string[] };
export type HistoryItem = Item & { digest_date: string };

export type SectionKey = "construction" | "crime" | "business" | "officials" | "legislation" | "elections" | "arrests" | "news";
export const SECTION_KEYS: SectionKey[] = ["construction", "crime", "business", "officials", "legislation", "elections", "arrests", "news"];

export interface Digest {
  meta: {
    city: string;
    state: string;
    county?: string;
    zip?: string;
    generated_at: string;
    sources_used: string[];
    sources_failed: string[];
    errors: string[];
  };
  construction: FetchResult;
  crime: FetchResult;
  business: FetchResult;
  officials: FetchResult;
  legislation: FetchResult;
  elections: FetchResult;
  arrests: FetchResult;
  news: FetchResult;
}

export interface History {
  range: string;
  window_days: number;
  days_covered: number;
  first_date: string | null;
  last_date: string | null;
  city: string | null;
  state: string | null;
  sections: Record<SectionKey, { items: HistoryItem[]; days_with_data: number }>;
}

export type Range = "day" | "week" | "month" | "year";
export const RANGES: { id: Range; label: string }[] = [
  { id: "day", label: "Day" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "year", label: "Year" },
];

/**
 * Each section's name, accent and empty line. Every accent is a theme variable (HALO-13): six series colours, the
 * theme's warm warn for arrests, and series 1 (the body tone) for the general news feed.
 */
export const SECTION_META: Record<SectionKey, { label: string; accent: string; empty: string }> = {
  construction: { label: "Construction", accent: SERIES[3], empty: "No new construction permits in this window." },
  crime: { label: "Crime", accent: SERIES[6], empty: "No new crime reports in this window." },
  business: { label: "New Business", accent: SERIES[2], empty: "No new business openings in this window." },
  officials: { label: "Officials", accent: SERIES[1], empty: "No officials news in this window." },
  legislation: { label: "Legislation", accent: SERIES[4], empty: "No pending or enacted laws in this window." },
  elections: { label: "Elections", accent: SERIES[5], empty: "No election news in this window." },
  arrests: { label: "Arrests", accent: "var(--warn)", empty: "No new arrests reported in this window." },
  news: { label: "Local News", accent: SERIES[0], empty: "No local news in this window." },
};

export const DAY = 86_400_000;
export const STALE_AFTER_MS = 36 * 3600 * 1000;

/** When an item happened: its own date, else the day its digest was made (noon UTC keeps a bare day fixed); null when neither parses. */
export function whenOf(item: Item | HistoryItem): number | null {
  const own = item.date ? Date.parse(item.date.length === 10 ? item.date + "T12:00:00Z" : item.date) : NaN;
  if (Number.isFinite(own)) return own;
  const dd = (item as HistoryItem).digest_date;
  const fall = dd ? Date.parse(dd.length === 10 ? dd + "T12:00:00Z" : dd) : NaN;
  return Number.isFinite(fall) ? fall : null;
}

/** Local midnight that starts the day holding now. */
export function dayStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Whole local days back from today (0 today, 1 yesterday); negative for a day still ahead; null when undated. */
export function daysAgo(item: Item | HistoryItem, now: number): number | null {
  const t = whenOf(item);
  if (t === null) return null;
  return Math.floor((dayStart(now) + DAY - 1 - t) / DAY);
}

export type Recency = "fresh" | "week" | "month" | "older" | "ahead" | "undated";
export const RECENCY_ORDER: Recency[] = ["fresh", "week", "month", "older", "ahead", "undated"];
/** Recency reads as a ramp from the current-moment accent down to the quiet tones, apart from the section hues. */
export const RECENCY_META: Record<Recency, { label: string; color: string }> = {
  fresh: { label: "Last 2 days", color: "var(--hand)" },
  week: { label: "This week", color: "var(--halo)" },
  month: { label: "This month", color: "var(--ash)" },
  older: { label: "Older", color: "var(--slate)" },
  ahead: { label: "Coming up", color: "var(--glow)" },
  undated: { label: "Undated", color: "var(--lead)" },
};

export function recencyOf(item: Item | HistoryItem, now: number): Recency {
  const d = daysAgo(item, now);
  if (d === null) return "undated";
  if (d < 0) return "ahead";
  if (d <= 1) return "fresh";
  if (d <= 7) return "week";
  if (d <= 30) return "month";
  return "older";
}

export function recencyMix(items: (Item | HistoryItem)[], now: number): Record<Recency, number> {
  const out: Record<Recency, number> = { fresh: 0, week: 0, month: 0, older: 0, ahead: 0, undated: 0 };
  for (const it of items) out[recencyOf(it, now)]++;
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A day as "Nov 28" (with the year when it is not this year), in local time. */
export function shortDay(t: number, now: number): string {
  const d = new Date(t);
  const y = d.getFullYear() !== new Date(now).getFullYear() ? " " + d.getFullYear() : "";
  return MONTHS[d.getMonth()] + " " + d.getDate() + y;
}

/** How long ago an item is, in words that fit a meta line: "today", "3d ago", "2mo ago", or the day for one ahead. */
export function ageWords(item: Item | HistoryItem, now: number): string {
  const t = whenOf(item);
  const d = daysAgo(item, now);
  if (t === null || d === null) return "undated";
  if (d < 0) return shortDay(t, now);
  if (d === 0) return "today";
  if (d === 1) return "yesterday";
  if (d < 30) return d + "d ago";
  if (d < 365) return Math.floor(d / 30) + "mo ago";
  return Math.floor(d / 365) + "y ago";
}

/** A timestamp as "15h ago", "3d ago": for when the digest was made. */
export function agoWords(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "at an unknown time";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

/** Items newest first, undated last. */
export function newestFirst<T extends Item | HistoryItem>(items: T[]): T[] {
  return [...items].sort((a, b) => (whenOf(b) ?? -Infinity) - (whenOf(a) ?? -Infinity));
}

/** Per-day counts over the last n days, oldest first, the last bin today; items outside the window are left out. */
export function dayBins(items: (Item | HistoryItem)[], n: number, now: number): number[] {
  const bins = new Array<number>(n).fill(0);
  for (const it of items) {
    const d = daysAgo(it, now);
    if (d === null || d < 0 || d >= n) continue;
    bins[n - 1 - d]++;
  }
  return bins;
}

/** Per-month counts for the twelve months ending this one, oldest first. */
export function monthBins(items: (Item | HistoryItem)[], now: number): { label: string; key: string; count: number }[] {
  const cur = new Date(now);
  const out: { label: string; key: string; count: number }[] = [];
  for (let back = 11; back >= 0; back--) {
    const m = new Date(cur.getFullYear(), cur.getMonth() - back, 1);
    out.push({ label: MONTHS[m.getMonth()]!, key: m.getFullYear() + "-" + (m.getMonth() + 1), count: 0 });
  }
  const index = new Map(out.map((b, i) => [b.key, i]));
  for (const it of items) {
    const t = whenOf(it);
    if (t === null) continue;
    const d = new Date(t);
    const i = index.get(d.getFullYear() + "-" + (d.getMonth() + 1));
    if (i !== undefined) out[i]!.count++;
  }
  return out;
}

/** The thirty-day lane of one section: which day each item sits on, and how many fall before or after the window. */
export function lane(items: (Item | HistoryItem)[], days: number, now: number): { bins: number[]; older: number; ahead: number; undated: number } {
  let older = 0, ahead = 0, undated = 0;
  for (const it of items) {
    const d = daysAgo(it, now);
    if (d === null) undated++;
    else if (d < 0) ahead++;
    else if (d >= days) older++;
  }
  return { bins: dayBins(items, days, now), older, ahead, undated };
}

/** Counts of a field's values, largest first, ties by name. */
function countBy(values: string[]): { name: string; n: number }[] {
  const m = new Map<string, number>();
  for (const v of values) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
}

/** Where a section's items came from: the outlet before any " · Google News" relay tag. */
export function sourceCounts(items: (Item | HistoryItem)[]): { name: string; n: number }[] {
  return countBy(items.map((it) => (it.source || "").split(" · ")[0]!.trim()));
}

/** A crime report's kind, from a title written "Vehicle — 6400 Main St": the words before the dash, when they are short. */
export function crimeKind(title: string): string | null {
  const m = /^([^—–]{2,28}?)\s+[—–]\s+\S/.exec(title || "");
  if (!m) return null;
  const k = m[1]!.trim();
  return k.split(/\s+/).length <= 3 ? k : null;
}

export function crimeKinds(items: (Item | HistoryItem)[]): { name: string; n: number }[] {
  return countBy(items.map((it) => crimeKind(it.title) ?? "Other"));
}

const itemKey = (it: Item) => (it.url || "") + "|" + (it.title || "").toLowerCase();

/**
 * What a section card lists for today: today's items newest first, then, when today holds fewer than n, the newest
 * items from earlier digests marked as earlier, so no card stands half empty beside a full one.
 */
export function cardRows(today: Item[], earlier: HistoryItem[], n: number): { item: Item | HistoryItem; earlier: boolean }[] {
  const rows: { item: Item | HistoryItem; earlier: boolean }[] = newestFirst(today).slice(0, n).map((item) => ({ item, earlier: false }));
  if (rows.length >= n) return rows;
  const seen = new Set(today.map(itemKey));
  for (const it of newestFirst(earlier)) {
    if (rows.length >= n) break;
    if (seen.has(itemKey(it))) continue;
    seen.add(itemKey(it));
    rows.push({ item: it, earlier: true });
  }
  return rows;
}

/** What a refused or failed refresh says, in plain words: the server's own reason when its answer carried one. */
export function refreshFailureWords(body: string): string {
  try {
    const j = JSON.parse(body) as { reason?: unknown };
    if (typeof j.reason === "string" && j.reason.trim()) return j.reason.trim();
  } catch { /* not JSON: fall through to the generic sentence */ }
  return "The refresh could not be started. Try again in a moment.";
}

/** A section's feed note: what went wrong with one source, said in plain words with the section it belongs to. */
export interface FeedNote { section: SectionKey | null; source: string; kind: "nofeed" | "limited" | "missing" | "other"; text: string }

const isKey = (k: string): k is SectionKey => (SECTION_KEYS as string[]).includes(k);

/**
 * The digest's error lines as plain words (ISC-830): a fetcher that is not built says the research pass fills the
 * section, a 429 says the source turned the request away for a while, a feed that answered 404 says its address is
 * gone. No TODO, command, address or code path survives.
 */
export function feedNote(raw: string): FeedNote {
  const line = (raw || "").trim();
  const head = /^([\w-]+):\s*([\s\S]*)$/.exec(line);
  const sec = head && isKey(head[1]!.toLowerCase()) ? (head[1]!.toLowerCase() as SectionKey) : null;
  const rest = head && sec ? head[2]! : line;
  if (/fetcher not yet implemented/i.test(rest)) {
    return { section: sec, source: "Direct feed", kind: "nofeed", text: "No direct feed yet, so the daily research pass fills this section." };
  }
  const user = /^user-source\s+(.+?)\s*\((\w+)\):\s*(.*)$/i.exec(line);
  if (user) {
    const s2 = isKey(user[2]!.toLowerCase()) ? (user[2]!.toLowerCase() as SectionKey) : null;
    const msg = user[3]!;
    if (/\b429\b/.test(msg)) return { section: s2, source: user[1]!, kind: "limited", text: user[1]! + " turned the request away for a while (too many requests)." };
    const code = /HTTP\s*(\d{3})/i.exec(msg);
    if (code) return { section: s2, source: user[1]!, kind: "missing", text: user[1]! + " answered with an error (" + code[1] + ")." };
    return { section: s2, source: user[1]!, kind: "other", text: user[1]! + ": " + (plainError(msg) || "it did not answer.") };
  }
  const answered = /^(.+?)\s+returned\s+(\d{3})\b/i.exec(rest);
  if (answered) {
    const code = answered[2]!;
    const why = code === "404" ? "its feed address no longer exists" : code === "429" ? "it turned the request away for a while" : "it answered with an error";
    return { section: sec, source: answered[1]!, kind: code === "429" ? "limited" : "missing", text: answered[1]! + " could not be read: " + why + " (" + code + ")." };
  }
  if (/\b429\b/.test(rest)) return { section: sec, source: "A source", kind: "limited", text: "A source turned the request away for a while (too many requests)." };
  return { section: sec, source: "A source", kind: "other", text: plainError(rest) || "A source did not answer." };
}

export function feedNotes(errors: string[]): FeedNote[] {
  return (errors ?? []).map(feedNote);
}

/** The numbers the page opens on. */
export function digestSummary(d: Digest, now: number) {
  const todayItems = SECTION_KEYS.reduce((a, k) => a + (d[k]?.items?.length ?? 0), 0);
  const used = d.meta.sources_used.length;
  const down = d.meta.sources_failed.length;
  const total = used + down;
  const generated = Date.parse(d.meta.generated_at);
  const stale = Number.isFinite(generated) && now - generated > STALE_AFTER_MS;
  const statuses = SECTION_KEYS.map((k) => d[k]?.source_status ?? "unavailable");
  return {
    todayItems,
    used,
    down,
    total,
    stale,
    answered: statuses.filter((s) => s === "ok").length,
    empty: statuses.filter((s) => s === "empty").length,
    unavailable: statuses.filter((s) => s === "unavailable").length,
    withItems: SECTION_KEYS.filter((k) => (d[k]?.items?.length ?? 0) > 0).length,
  };
}

/**
 * A sampled history cut to the range the page asked for (Pulse ISA F67): the shipped sample answers every range with its
 * whole year, so the days before the window are dropped here and the coverage is counted over what is left. A history of
 * the reader's own passes through unchanged. Pure.
 */
export function sampleWindow(h: History | null, range: Exclude<Range, "day">, now: number, sampled: boolean): History | null {
  if (!h || !sampled) return h;
  const windowDays = range === "week" ? 7 : range === "month" ? 30 : 365;
  const cutoff = new Date(dayStart(now) - (windowDays - 1) * DAY);
  const from = cutoff.getFullYear() + "-" + String(cutoff.getMonth() + 1).padStart(2, "0") + "-" + String(cutoff.getDate()).padStart(2, "0");
  const days = new Set<string>();
  const sections = Object.fromEntries(SECTION_KEYS.map((k) => {
    const items = (h.sections?.[k]?.items ?? []).filter((it) => it.digest_date >= from);
    for (const it of items) days.add(it.digest_date);
    return [k, { items, days_with_data: new Set(items.map((it) => it.digest_date)).size }];
  })) as History["sections"];
  const sorted = [...days].sort();
  return { ...h, range, window_days: windowDays, days_covered: sorted.length, first_date: sorted[0] ?? null, last_date: sorted[sorted.length - 1] ?? null, sections };
}

/** A digest from the route, made safe to draw: every section present with an items list, every meta list a list. */
export function cleanDigest(raw: unknown): Digest | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const m = (r.meta ?? {}) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const item = (v: unknown): Item | null => {
    if (!v || typeof v !== "object") return null;
    const o = v as Record<string, unknown>;
    if (typeof o.title !== "string" || !o.title.trim()) return null;
    return { title: o.title, source: typeof o.source === "string" ? o.source : "", url: typeof o.url === "string" ? o.url : "", date: typeof o.date === "string" ? o.date : "", summary: typeof o.summary === "string" ? o.summary : undefined };
  };
  const section = (v: unknown): FetchResult => {
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    const st = o.source_status;
    return {
      items: Array.isArray(o.items) ? o.items.map(item).filter((x): x is Item => !!x) : [],
      source_status: st === "ok" || st === "empty" || st === "unavailable" ? st : "unavailable",
      errors: list(o.errors),
    };
  };
  const out = {
    meta: {
      city: typeof m.city === "string" ? m.city : "Your town",
      state: typeof m.state === "string" ? m.state : "",
      county: typeof m.county === "string" ? m.county : undefined,
      zip: typeof m.zip === "string" ? m.zip : undefined,
      generated_at: typeof m.generated_at === "string" ? m.generated_at : "",
      sources_used: list(m.sources_used),
      sources_failed: list(m.sources_failed),
      errors: list(m.errors),
    },
  } as Digest;
  for (const k of SECTION_KEYS) out[k] = section(r[k]);
  return out;
}
