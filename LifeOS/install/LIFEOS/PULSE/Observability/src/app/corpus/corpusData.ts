// The record /corpus draws (Pulse ISA F44, ISC-871): GET /api/corpus shape-checked into one row per channel, the index's
// health and its sync runs, with every developer phrase the Corpus Worker sends (script paths, file names, cron strings,
// status codes) put into plain words. Pure functions only, so tests/glow-corpus.test.tsx exercises them without a server.
// Colours are theme variables only (HALO-13): each channel keeps the series colour /content gives it.
import { SERIES } from "@/lib/halo-series";
import { CHANNEL_META } from "@/app/content/contentData";

export interface Scan { status: string; scope: string[]; error: string | null; updatedAt: string | null }
export interface Channel {
  source: string; short: string; long: string; accent: string; kind: Kind;
  documents: number; undated: number; oldest: string | null; newest: string | null; scan: Scan | null;
}
export interface Run { id: string; word: string; status: string; startedAt: string | null; finishedAt: string | null; minutes: number | null; notes: string[] }
export interface Projection { status: string; count: number }
export interface CorpusData {
  host: string; fetchedAt: string | null; channels: Channel[]; total: number;
  projection: Projection[]; projected: number; projectionTotal: number; runs: Run[];
  tweetsWithMetrics: number | null; metricsAt: string | null; coverage: string[];
}
export type Overview =
  | { kind: "unconfigured" }
  | { kind: "failed"; detail: string }
  | { kind: "ok"; data: CorpusData };

export type Kind = "writing" | "social" | "spoken" | "shipped" | "other";
/** The four kinds of work the channels fall into, each in its own colour, in reading order. */
export const KINDS: Array<{ kind: Kind; label: string; accent: string }> = [
  { kind: "writing", label: "Writing", accent: SERIES[2] },
  { kind: "social", label: "Social posts", accent: SERIES[1] },
  { kind: "spoken", label: "Video and audio", accent: SERIES[7] },
  { kind: "shipped", label: "Shipped work", accent: SERIES[0] },
  { kind: "other", label: "Other", accent: "var(--ash)" },
];
const KIND_OF: Record<string, Kind> = { blog: "writing", newsletter: "writing", article: "writing", tweet: "social", linkedin: "social", video: "spoken", podcast: "spoken", project: "shipped" };
/** Short names for tight places (the search filters, the ring's legend); the long names come from /content's channel list. */
const SHORT: Record<string, string> = { blog: "Blog", newsletter: "Newsletter", video: "Video", tweet: "X", linkedin: "LinkedIn", podcast: "Podcast", article: "Article", project: "Projects" };
const OPEN_Q = "“", CLOSE_Q = "”";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const numOr = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
export const sentence = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** A channel's names and colour; a source the page has never seen gets its own name and a quiet colour. */
export function channelMeta(source: string): { short: string; long: string; accent: string; kind: Kind } {
  const m = CHANNEL_META[source];
  const plain = sentence(source.replace(/[_-]+/g, " "));
  return { short: SHORT[source] ?? plain, long: m?.label ?? plain, accent: m?.accent ?? "var(--ash)", kind: KIND_OF[source] ?? "other" };
}

/**
 * One clause of a scan's scope in plain words: a script path becomes the list it reads ("pushed from the shipped list"),
 * a file name becomes its title in words, and a run of words joined by underscores is spaced. Pure.
 */
export function plainClause(raw: string): string {
  let t = raw.trim();
  t = t.replace(/(?<![\w/])\/(?:Users|opt|private|var|home)\/\S+/g, "a local file").replace(/~\/\S+/g, "a local file");
  t = t.replace(/\b(?:[\w.-]+\/)+([\w-]+)\.(?:ts|tsx|js|mjs|py|sh)\b/g, (_m, stem: string) => "the " + stem.replace(/[-_]+/g, " ") + " list");
  t = t.replace(/\b([\w-]+)\.(?:mdx?|json|csv|ya?ml|txt|html)\b/gi, (_m, stem: string) => OPEN_Q + stem.replace(/[-_]+/g, " ") + CLOSE_Q);
  t = t.replace(/\b([a-z]+)_([a-z_]+)\b/g, (m) => m.replace(/_/g, " "));
  return sentence(t);
}
/** A scope string as its clauses, each in plain words. */
export const plainScope = (scope: string) => scope.split(/;\s*/).map((c) => c.trim()).filter(Boolean).map(plainClause);

/** What a sync run is, in words: the daily one, one started by hand, or its trigger spaced out. */
export function runWord(trigger: string): string {
  if (/^cron:/.test(trigger)) return /^cron:\s*\S+\s+\S+\s+\*\s+\*\s+\*\s*$/.test(trigger) ? "Daily sync" : "Scheduled sync";
  if (trigger === "authenticated-trigger" || trigger === "manual") return "Manual sync";
  return sentence(trigger.replace(/[:_-]+/g, " ").trim()) || "Sync";
}

/** A run's error as short plain notes: the Worker's known phrases reworded, anything else sanitized, "inspect status" dropped. */
export function runNotes(error: string | null): string[] {
  if (!error) return [];
  const out: string[] = [];
  for (const part of error.split(/;\s*/).map((p) => p.trim()).filter(Boolean)) {
    if (/^inspect status$/i.test(part)) continue;
    if (/^source or projection failures?$/i.test(part)) { out.push("Some sources or the index did not finish"); continue; }
    if (/^alert not delivered/i.test(part)) { out.push("Its alert did not send"); continue; }
    const t = plainClause(part.replace(/^(?:error|fatal)\s*:\s*/i, "").replace(/\bCommand failed\b:?\s*/gi, "").replace(/\b[\w-]+\.[A-Za-z]{1,5}:\d+:\d+\b/g, "")).trim();
    if (t.length >= 3) out.push(t.length > 140 ? t.slice(0, t.lastIndexOf(" ", 140)) : t);
  }
  return out;
}

/** A status word for display: underscores spaced. */
export const statusWord = (s: string) => s.replace(/[_-]+/g, " ");

/**
 * A sampled answer as the page reads it (Pulse ISA F67): the dashboard keeps `configured: false` and the module's reason on
 * a sample it laid over a never-set-up Corpus, and the sample's own record is what the page draws under its mark. A plain
 * answer comes back as it was. Pure.
 */
export function sampleRecord(raw: unknown, sampled: boolean): unknown {
  const o = rec(raw);
  if (!sampled || !o) return raw;
  const { configured: _configured, reason: _reason, ...record } = o;
  return record;
}

/** The overview, shape-checked. Never throws: a payload with nothing usable is a failed read in plain words. */
export function cleanOverview(raw: unknown): Overview {
  const o = rec(raw);
  if (!o) return { kind: "failed", detail: "The corpus answered with nothing the page can read." };
  if (o.configured === false) return { kind: "unconfigured" };
  if (str(o.error)) return { kind: "failed", detail: str(o.error) };
  const st = rec(o.status);
  if (!st) return { kind: "failed", detail: "The corpus answered without its record." };
  const scans = new Map<string, Scan>();
  for (const s of Array.isArray(st.source_scans) ? st.source_scans : []) {
    const r = rec(s);
    if (!r || !str(r.source)) continue;
    scans.set(str(r.source), { status: str(r.status) || "unknown", scope: plainScope(str(r.scope)), error: str(r.error) || null, updatedAt: str(r.updatedAt) || null });
  }
  const channels: Channel[] = [];
  for (const d of Array.isArray(st.documents) ? st.documents : []) {
    const r = rec(d);
    const source = r ? str(r.source) : "";
    if (!r || !source || typeof r.documents !== "number") continue;
    channels.push({
      source, ...channelMeta(source), documents: r.documents, undated: numOr(r.undated, 0),
      oldest: str(r.oldest) || null, newest: str(r.newest) || null, scan: scans.get(source) ?? null,
    });
  }
  channels.sort((a, b) => b.documents - a.documents || a.source.localeCompare(b.source));
  const projection: Projection[] = [];
  for (const p of Array.isArray(st.projection) ? st.projection : []) {
    const r = rec(p);
    if (r && str(r.status) && typeof r.count === "number") projection.push({ status: str(r.status), count: r.count });
  }
  const runs: Run[] = [];
  (Array.isArray(st.runs) ? st.runs : []).forEach((x, i) => {
    const r = rec(x);
    if (!r) return;
    const startedAt = str(r.startedAt) || null, finishedAt = str(r.finishedAt) || null;
    const ms = startedAt && finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : NaN;
    runs.push({
      id: str(r.id) || String(i), word: runWord(str(r.trigger)), status: str(r.status) || "unknown", startedAt, finishedAt,
      minutes: Number.isFinite(ms) && ms >= 0 ? Math.max(1, Math.round(ms / 60_000)) : null, notes: runNotes(str(r.error) || null),
    });
  });
  const projected = projection.find((p) => p.status === "complete")?.count ?? 0;
  return {
    kind: "ok",
    data: {
      host: str(o.host), fetchedAt: str(o.fetchedAt) || null, channels, total: channels.reduce((n, c) => n + c.documents, 0),
      projection, projected, projectionTotal: projection.reduce((n, p) => n + p.count, 0), runs,
      tweetsWithMetrics: typeof st.tweets_with_metrics === "number" ? st.tweets_with_metrics : null,
      metricsAt: str(st.metrics_captured_at) || null,
      coverage: plainScope(str(st.coverageScope)),
    },
  };
}

/** A status's place: complete is good, in-flight is neutral, partial is a warning, anything else failed. */
export type Tone = "ok" | "neutral" | "warn" | "err";
export const toneOf = (status: string): Tone =>
  status === "complete" ? "ok" : ["running", "verifying", "pending", "queued"].includes(status) ? "neutral" : ["partial", "retry"].includes(status) ? "warn" : "err";
export const TONE_COLOR: Record<Tone, string> = { ok: "var(--ok)", neutral: "var(--ash)", warn: "var(--warn)", err: "var(--flare)" };

/** The index share embedded and verified, never rounded up to 100 while anything is outstanding (999 of 1,000 reads 99.9). */
export function projectedLabel(projected: number, total: number): string {
  if (!total) return "–";
  if (projected >= total) return "100";
  return String(Math.min(99.9, Math.floor((projected / total) * 1000) / 10));
}

export const num = (n: number) => n.toLocaleString("en-US");
export const plural = (n: number, one: string, many = one + "s") => num(n) + " " + (n === 1 ? one : many);

/** The alarms the page line leads with: sources whose last scan failed, and index entries in a failed state. */
export function alarms(d: CorpusData): { failedScans: Channel[]; projectionAlarms: Projection[]; parts: string[] } {
  const failedScans = d.channels.filter((c) => c.scan && toneOf(c.scan.status) === "err");
  const projectionAlarms = d.projection.filter((p) => p.status !== "complete" && toneOf(p.status) === "err" && p.count > 0);
  const parts = [
    failedScans.length ? failedScans.length + " of " + d.channels.length + " sources failed their last scan" : null,
    ...projectionAlarms.map((p) => num(p.count) + " " + statusWord(p.status) + " in the index"),
  ].filter((x): x is string => Boolean(x));
  return { failedScans, projectionAlarms, parts };
}

/** A date's fractional year (2007-07-02 is about 2007.5); null for no date. */
export function fracYear(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const y = new Date(t).getUTCFullYear();
  const start = Date.UTC(y, 0, 1), end = Date.UTC(y + 1, 0, 1);
  return y + (t - start) / (end - start);
}

/** The span of years the record covers: the first year anything was published to the current year. */
export function yearSpan(channels: Channel[], now: number): { from: number; to: number } {
  const to = new Date(now).getUTCFullYear();
  const firsts = channels.map((c) => fracYear(c.oldest)).filter((y): y is number => y !== null);
  const from = firsts.length ? Math.floor(Math.min(...firsts)) : to - 10;
  return { from: Math.min(from, to - 1), to };
}

export function daysSince(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : null;
}

/** How long ago, in words a phone reader takes in at once: "today", "yesterday", "5 days ago", "3 months ago", "2 years ago". */
export function agoWords(days: number | null): string {
  if (days === null) return "no date";
  if (days < 1) return "today";
  if (days < 2) return "yesterday";
  if (days < 45) return days + " days ago";
  if (days < 548) return Math.round(days / 30.4) + " months ago";
  return Math.round(days / 365.25) + " years ago";
}

/** A time since an ISO stamp, short: "4 min ago", "15 h ago", "57 d ago"; a dash for none. */
export function age(iso: string | null | undefined, now: number): string {
  if (!iso) return "–";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "–";
  const h = ms / 3_600_000;
  if (h < 1) return Math.max(1, Math.round(ms / 60_000)) + " min ago";
  if (h < 48) return Math.round(h) + " h ago";
  return Math.round(h / 24) + " d ago";
}
/** An ISO stamp as "2026-11-28 11:20". */
export const stamp = (iso: string | null | undefined) => (iso ? iso.slice(0, 16).replace("T", " ") : "–");

/** The documents per kind of work, largest first, kinds with none left out. */
export function byKind(channels: Channel[]): Array<{ kind: Kind; label: string; accent: string; documents: number; channels: Channel[] }> {
  return KINDS.map((k) => {
    const cs = channels.filter((c) => c.kind === k.kind);
    return { ...k, documents: cs.reduce((n, c) => n + c.documents, 0), channels: cs };
  }).filter((k) => k.channels.length > 0).sort((a, b) => b.documents - a.documents);
}

/** A share of a whole as a percent a reader trusts: "<1%" for a sliver, one decimal under 10, whole numbers above. */
export function sharePct(part: number, whole: number): string {
  if (!whole || part <= 0) return "0%";
  const p = (part / whole) * 100;
  if (p < 1) return "<1%";
  if (p < 10) return Math.round(p * 10) / 10 + "%";
  return Math.round(p) + "%";
}

// ────────── Search ──────────

export interface Hit { title: string; url: string; date: string | null; source: string | null; excerpt: string; attribution: string }
export interface SearchView { hits: Hit[]; partial: boolean; partialWhy: string | null; error: string | null }

/** A search answer, shape-checked; a body with no results array reads as no results, never undefined. */
export function cleanSearch(raw: unknown): SearchView {
  const o = rec(raw) ?? {};
  const hits: Hit[] = [];
  for (const h of Array.isArray(o.results) ? o.results : []) {
    const r = rec(h);
    if (!r || !str(r.url)) continue;
    hits.push({ title: str(r.title) || str(r.url), url: str(r.url), date: str(r.date) || null, source: str(r.source) || null, excerpt: str(r.excerpt), attribution: str(r.attribution) || "principal" });
  }
  const rs = str(o.retrieval_status);
  return { hits, partial: o.partial === true, partialWhy: rs ? statusWord(rs) : null, error: str(o.error) || null };
}

/** The hits per channel, in the page's channel order, and the years they come from. */
export function hitSummary(hits: Hit[], order: string[]): { bySource: Array<{ source: string; n: number }>; years: Array<{ year: number; n: number }> } {
  const counts = new Map<string, number>();
  for (const h of hits) counts.set(h.source ?? "unknown", (counts.get(h.source ?? "unknown") ?? 0) + 1);
  const rank = (s: string) => { const i = order.indexOf(s); return i < 0 ? order.length : i; };
  const bySource = [...counts].map(([source, n]) => ({ source, n })).sort((a, b) => rank(a.source) - rank(b.source));
  const ys = new Map<number, number>();
  for (const h of hits) { const y = fracYear(h.date); if (y !== null) ys.set(Math.floor(y), (ys.get(Math.floor(y)) ?? 0) + 1); }
  return { bySource, years: [...ys].map(([year, n]) => ({ year, n })).sort((a, b) => a.year - b.year) };
}

// ────────── Themes (GET /api/corpus/mentions, ISC-876) ──────────

export interface Theme {
  term: string; label: string; documents: number; occurrences: number; partial: boolean; undated: number;
  first: string | null; latest: string | null; lastYear: number; years: Array<{ year: number; n: number }>; error: string | null;
}
export type ThemesView =
  | { kind: "unconfigured" }
  | { kind: "unset" }
  | { kind: "failed"; detail: string }
  | { kind: "ok"; fetchedAt: string | null; definition: string; themes: Theme[] };

/** The theme counts, shape-checked, largest first and any word that could not be counted last; every word failing is a failed read. */
export function cleanThemes(raw: unknown): ThemesView {
  const o = rec(raw);
  if (!o) return { kind: "failed", detail: "The theme counts came back empty." };
  if (o.configured === false) return { kind: "unconfigured" };
  const themes: Theme[] = [];
  for (const t of Array.isArray(o.terms) ? o.terms : []) {
    const r = rec(t);
    const term = r ? str(r.term) : "";
    if (!r || !term) continue;
    const years: Theme["years"] = [];
    for (const y of Array.isArray(r.years) ? r.years : []) {
      const yr = rec(y);
      if (yr && typeof yr.year === "number" && typeof yr.n === "number") years.push({ year: yr.year, n: yr.n });
    }
    themes.push({
      term, label: sentence(term), documents: numOr(r.documents, 0), occurrences: numOr(r.occurrences, 0), partial: r.partial === true,
      undated: numOr(r.undated, 0), first: str(r.first) || null, latest: str(r.latest) || null, lastYear: numOr(r.lastYear, 0), years,
      error: str(r.error) || null,
    });
  }
  if (!themes.length) return Array.isArray(o.terms) && o.terms.length === 0 ? { kind: "unset" } : { kind: "failed", detail: "The theme counts came back with no words." };
  if (themes.every((t) => t.error)) return { kind: "failed", detail: themes[0]!.error! };
  themes.sort((a, b) => Number(!!a.error) - Number(!!b.error) || b.documents - a.documents);
  return { kind: "ok", fetchedAt: str(o.fetchedAt) || null, definition: str(o.countDefinition), themes };
}
