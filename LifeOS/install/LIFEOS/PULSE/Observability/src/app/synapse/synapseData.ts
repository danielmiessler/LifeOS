// The data side of /synapse (Pulse ISA F44, ISC-891): GET /api/synapse read into checked shapes, and every figure the views
// draw, computed here so tests/glow-synapse.test.tsx can check them without a server. Pure: no React, no fetch.
import { SERIES } from "@/lib/halo-series";

export interface Capture {
  id: string;
  source: string;
  score: number | null;
  title: string | null;
  url: string | null;
  author: string | null;
  contentKind: string;
  excerpt: string | null;
  gradeVersion: string | null;
  /** Where routing sent it; null when the ledger has no routing record for the row. */
  actions: string[] | null;
  alert: string | null;
  capturedAt: string;
  status: string;
  note: { category: string; slug: string } | null;
}
export interface Note { title: string; category: string; slug: string; type: string; created: string }
export interface Issue { issue: number; url: string; createdAt: string }
/** live: evidence of use on this install; idle: the mechanism exists, nothing has arrived through it; roadmap: not built. */
export type InputState = "live" | "idle" | "roadmap";
export interface Input { n: number; name: string; trigger: string; component: string; state: InputState; live: boolean; ledgerCount: number | null }
export interface SheetPath { name: string; count: number | null; note: string }
export interface TypeCount { type: string; total: number; last7d: number; last30d: number }

export interface Synapse {
  generatedAt: string;
  ledger: {
    total: number;
    bySource: Array<{ source: string; count: number }>;
    byStatus: Array<{ status: string; count: number }>;
    waiting: number;
    routed: number;
    recent: Capture[];
  } | null;
  alerts: Capture[];
  knowledge: { total: number; last7d: number; last30d: number; promoted: number; byType: TypeCount[]; recent: Note[] } | null;
  bookmarks: { cloud: number | null; local: number; issuesCreated: number; issuesSkipped: number; recentIssues: Issue[] };
  sheet: SheetPath[];
  inputs: Input[];
  /** Feeds the server could not read, by name, each with its raw reason (drawn only through plainError). */
  errors: Array<{ feed: string; detail: string }>;
  /** Feeds the server found were never set up on this install: a quiet state, never a failure. */
  notSetUp: string[];
}

export type SynapseView = { kind: "ok"; data: Synapse } | { kind: "failed"; detail: string } | { kind: "unconfigured"; reason: string };

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function cleanCapture(v: unknown): Capture | null {
  const c = obj(v);
  const id = str(c?.id), at = str(c?.captured_at);
  if (!c || !id || !at) return null;
  const note = obj(c.note);
  const score = num(c.score);
  return {
    id,
    source: str(c.source) ?? "unknown",
    score: score === null ? null : Math.max(0, Math.min(10, Math.round(score))),
    title: str(c.title),
    url: str(c.url),
    author: str(c.author),
    contentKind: str(c.content_kind) ?? "other",
    excerpt: str(c.excerpt),
    gradeVersion: str(c.grade_version),
    actions: Array.isArray(c.routed_actions) ? c.routed_actions.filter((a): a is string => typeof a === "string") : null,
    alert: str(c.alert),
    capturedAt: at,
    status: str(c.status) ?? "captured",
    note: note && str(note.category) && str(note.slug) ? { category: note.category as string, slug: note.slug as string } : null,
  };
}

const counts = (v: unknown): Array<[string, number]> =>
  Object.entries(obj(v) ?? {}).flatMap(([k, n]) => (num(n) === null ? [] : [[k, n as number] as [string, number]])).sort((a, b) => b[1] - a[1]);

/** The /api/synapse answer as checked shapes; anything not that shape is a failed read, never a crash. */
export function cleanSynapse(raw: unknown): SynapseView {
  const d = obj(raw);
  if (!d) return { kind: "failed", detail: typeof raw === "string" ? raw : "The answer was not a Synapse report." };
  // A source never set up that arrives with the shipped sample over it (Pulse ISA F67) is drawn as a report, under its mark.
  if (d.configured === false && !d.sample) return { kind: "unconfigured", reason: str(d.reason) ?? "Synapse has nothing to show yet." };
  if (str(d.error) && !d.ledger && !d.knowledge) return { kind: "failed", detail: d.error as string };
  const L = obj(d.ledger), K = obj(d.knowledge), B = obj(d.bookmarks) ?? {}, S = obj(d.sheet) ?? {};
  const ledger: Synapse["ledger"] = L
    ? {
        total: num(L.total) ?? 0,
        bySource: counts(L.by_source).map(([source, count]) => ({ source, count })),
        byStatus: counts(L.by_status).map(([status, count]) => ({ status, count })),
        waiting: num(L.captured) ?? 0,
        routed: num(L.routed) ?? 0,
        recent: arr(L.recent).map(cleanCapture).filter((c): c is Capture => !!c),
      }
    : null;
  const knowledge: Synapse["knowledge"] = K
    ? {
        total: num(K.total) ?? 0,
        last7d: num(K.last7d) ?? 0,
        last30d: num(K.last30d) ?? 0,
        promoted: num(K.amber_promoted) ?? 0,
        byType: Object.entries(obj(K.by_type) ?? {})
          .flatMap(([type, v]) => {
            const t = obj(v);
            return t ? [{ type, total: num(t.total) ?? 0, last7d: num(t.last7d) ?? 0, last30d: num(t.last30d) ?? 0 }] : [];
          })
          .sort((a, b) => b.last30d - a.last30d || b.total - a.total),
        recent: arr(K.recent).flatMap((v) => {
          const n = obj(v);
          const title = str(n?.title), category = str(n?.category), slug = str(n?.slug), created = str(n?.created);
          return n && title && category && slug && created ? [{ title, category, slug, type: str(n.type) ?? category, created }] : [];
        }),
      }
    : null;
  return {
    kind: "ok",
    data: {
      generatedAt: str(d.generated_at) ?? new Date(0).toISOString(),
      ledger,
      alerts: arr(d.alerts).map(cleanCapture).filter((c): c is Capture => !!c),
      knowledge,
      bookmarks: {
        cloud: num(B.cloud_parsed),
        local: num(B.local_seen) ?? 0,
        issuesCreated: num(B.issues_created) ?? 0,
        issuesSkipped: num(B.issues_skipped) ?? 0,
        recentIssues: arr(B.recent_issues).flatMap((v) => {
          const i = obj(v);
          const issue = num(i?.issue), url = str(i?.url), at = str(i?.created_at);
          return issue !== null && url && at ? [{ issue, url, createdAt: at }] : [];
        }),
      },
      sheet: arr(S.paths).flatMap((v) => {
        const p = obj(v);
        const name = str(p?.name);
        return p && name ? [{ name, count: num(p.count), note: str(p.note) ?? "" }] : [];
      }),
      inputs: arr(d.inputs).flatMap((v) => {
        const i = obj(v);
        const name = str(i?.name);
        const state: InputState = i?.status === "live" ? "live" : i?.status === "roadmap" ? "roadmap" : "idle";
        return i && name
          ? [{ n: num(i.n) ?? 0, name, trigger: str(i.trigger) ?? "", component: str(i.component) ?? "", state, live: state === "live", ledgerCount: num(i.ledger_count) }]
          : [];
      }),
      errors: Object.entries(obj(d.errors) ?? {}).flatMap(([feed, v]) => (typeof v === "string" ? [{ feed, detail: v }] : [])),
      notSetUp: Object.keys(obj(d.not_set_up) ?? {}),
    },
  };
}

// ────────── Words ──────────

export const fmt = (n: number | null | undefined): string => (n === null || n === undefined ? "–" : n.toLocaleString("en-US"));
export const plural = (n: number, one: string, many = one + "s") => (n === 1 ? one : many);

/** "3 min ago", "5 h ago", "2 days ago". */
export function agoWords(ts: string | null | undefined, now: number): string {
  const t = ts ? Date.parse(ts) : NaN;
  if (!Number.isFinite(t)) return "no time";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m + " min ago";
  const h = Math.round(m / 60);
  if (h < 24) return h + " h ago";
  const days = Math.round(h / 24);
  return days + " " + plural(days, "day") + " ago";
}

export function domainOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** "city-council-s-new-budget" → "City council's new budget": hyphens to spaces, a lone s back to 's. */
export function slugWords(slug: string): string {
  const w = decodeSafe(slug).replace(/\.(html?|php|aspx?)$/i, "").replace(/[-_+]+/g, " ").replace(/\s+/g, " ").trim().replace(/(\w) s\b/g, "$1's");
  return w ? w.charAt(0).toUpperCase() + w.slice(1) : "";
}

/** Note slugs are cut at a fixed length, often mid-word; past that length the last, maybe partial, word goes. */
export const SLUG_CUT = 56;
function noteWords(slug: string): string {
  const w = slugWords(slug);
  if (slug.length < SLUG_CUT) return w;
  const i = w.lastIndexOf(" ");
  return i > 0 ? w.slice(0, i) : w;
}

/** The words of a link: its last path part that reads as words (not an id or a date), or null. */
export function urlWords(url: string | null): string | null {
  if (!url) return null;
  let parts: string[];
  try {
    parts = new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return null;
  }
  for (const p of parts.reverse()) {
    const w = slugWords(p);
    // An id, a number, a date or a single short token is not a title.
    if (w.length >= 12 && /[a-z]{3}/i.test(w) && w.includes(" ") && !/^[\d\s]+$/.test(w)) return w;
  }
  return null;
}

/** What a capture is called: its title, else the note it became, else its link's words, else its site. */
export function captureTitle(c: Pick<Capture, "title" | "note" | "url" | "contentKind">): string {
  if (c.title) return c.title;
  const fromUrl = urlWords(c.url);
  if (c.note) {
    const w = noteWords(c.note.slug);
    // A cut slug loses to the link's own words when the link says more.
    if (w && !(c.note.slug.length >= SLUG_CUT && fromUrl && fromUrl.length > w.length)) return w;
  }
  if (fromUrl) return fromUrl;
  const d = domainOf(c.url);
  if (d) return (c.contentKind === "tweet" ? "A post on " : "A page on ") + d;
  return "A text note";
}

/** A line of scraped page chrome: a menu word, a short label, or a run of capitals ("Skip to content", "NEWS SPORT LOG IN"). */
const chromeLine = (l: string): boolean => {
  const words = l.split(/\s+/).filter(Boolean);
  const letters = l.replace(/[^A-Za-z]/g, "");
  return words.length < 5 || (letters.length > 0 && letters === letters.toUpperCase());
};

/**
 * An excerpt as one paragraph, starting at the first line that reads as a sentence: the scraper keeps a page's menus and
 * labels before its text, and those are noise. Nothing left that reads as a sentence: no excerpt.
 */
export function excerptLine(t: string | null): string | null {
  if (!t) return null;
  const lines = t.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const from = lines.findIndex((l) => !chromeLine(l));
  if (from < 0) return null;
  return lines.slice(from).filter((l) => !chromeLine(l)).join(" ").replace(/\s+/g, " ").trim() || null;
}

/** The ledger keeps the first 240 characters of a page; an excerpt that long was cut, so it ends at its last whole word with an ellipsis. */
export function excerptText(raw: string | null): string | null {
  const line = excerptLine(raw);
  if (!line || !raw || raw.length < 240) return line;
  const at = line.lastIndexOf(" ");
  return (at > 40 ? line.slice(0, at) : line).replace(/[\s,;:.–—-]+$/, "") + "…";
}

// ────────── Colours: one per source, one per destination (theme variables only) ──────────

const CYCLE = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[6]];
const hashPick = (key: string) => {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CYCLE[h % CYCLE.length]!;
};

const SOURCE_META: Record<string, { label: string; color: string }> = {
  "x-bookmark": { label: "X bookmarks", color: SERIES[5] },
  "x-bookmarks": { label: "Bookmark issues", color: SERIES[5] },
  hotkey: { label: "Hotkey", color: SERIES[3] },
  manual: { label: "By hand", color: SERIES[4] },
  cli: { label: "Command line", color: SERIES[2] },
  feed: { label: "Feeds", color: SERIES[6] },
  knowledge: { label: "Knowledge notes", color: SERIES[2] },
};
/** A source tag's plain name and colour; the tag itself stays visible beside it. */
export const sourceMeta = (s: string) => SOURCE_META[s] ?? { label: slugWords(s) || s, color: hashPick(s) };

const ACTION_META: Record<string, { label: string; color: string }> = {
  create_knowledge_idea_entry: { label: "Knowledge idea", color: SERIES[2] },
  create_knowledge_research_entry: { label: "Knowledge research", color: SERIES[2] },
  quote_queue_entry: { label: "Quote queue", color: SERIES[4] },
  blog_seed_queue_entry: { label: "Blog seed", color: SERIES[3] },
  create_blog_seed: { label: "Blog seed", color: SERIES[3] },
  upgrade_queue_entry: { label: "Upgrades queue", color: SERIES[1] },
  question_queue_entry: { label: "Question", color: SERIES[6] },
  "open_github_issue:reminder": { label: "Reminder issue", color: SERIES[5] },
  "open_github_issue:Type:project": { label: "Project issue", color: SERIES[5] },
  "open_github_issue:Type:queue": { label: "Queue issue", color: SERIES[5] },
  create_work_issue: { label: "Work issue", color: SERIES[5] },
  issue_created: { label: "Issue created", color: SERIES[5] },
  add_feed_source: { label: "Feed source", color: SERIES[6] },
  security_alert: { label: "Security alert", color: "var(--warn)" },
  held: { label: "Held in amber", color: "var(--pewter)" },
  waiting: { label: "Not routed yet", color: "var(--ash)" },
};
/** A routing destination's plain name and colour. Unknown ones read from their key. */
export function actionMeta(a: string): { label: string; color: string } {
  if (ACTION_META[a]) return ACTION_META[a]!;
  if (a.startsWith("quarantined")) return { label: "Quarantined", color: "var(--flare)" };
  const w = slugWords(a.replace(/[:]/g, " "));
  return { label: w || a, color: hashPick(a) };
}

/** A grade's colour: what routing acts on is bright, the middle is amber, the rest steps back. */
export const gradeColor = (s: number): string => (s >= 7 ? SERIES[2] : s >= 4 ? SERIES[3] : "var(--pewter)");

// ────────── Figures ──────────

const DAY = 86_400_000;

/** The captures of the last 24 hours, and how many were routed. */
export function lastDay(captures: Capture[], now: number) {
  const inDay = captures.filter((c) => {
    const t = Date.parse(c.capturedAt);
    return Number.isFinite(t) && now - t >= 0 && now - t < DAY;
  });
  const routed = inDay.filter((c) => c.status === "routed").length;
  return { inDay, routed, waiting: inDay.length - routed };
}

/** How the latest captures graded: a count per grade 0–10, the mean, and how many carry a grade. */
export function grades(captures: Capture[]) {
  const bins = Array.from({ length: 11 }, () => 0);
  let sum = 0, graded = 0;
  for (const c of captures) {
    if (c.score === null) continue;
    bins[c.score]! += 1;
    sum += c.score;
    graded++;
  }
  const versions = new Map<string, number>();
  for (const c of captures) if (c.gradeVersion) versions.set(c.gradeVersion, (versions.get(c.gradeVersion) ?? 0) + 1);
  return { bins, graded, mean: graded ? sum / graded : null, versions: [...versions.entries()].sort((a, b) => b[1] - a[1]) };
}

/** Where the latest captures went: sources on the left, destinations on the right, one link per pair. */
export function flow(captures: Capture[]) {
  const src = new Map<string, number>(), dst = new Map<string, number>(), link = new Map<string, number>();
  for (const c of captures) {
    src.set(c.source, (src.get(c.source) ?? 0) + 1);
    const to = c.status !== "routed" ? ["waiting"] : c.actions && c.actions.length ? [...new Set(c.actions)] : ["held"];
    for (const d of to) {
      dst.set(d, (dst.get(d) ?? 0) + 1);
      const k = c.source + "|" + d;
      link.set(k, (link.get(k) ?? 0) + 1);
    }
  }
  const order = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, count }));
  return {
    sources: order(src),
    dests: order(dst),
    links: [...link.entries()].map(([k, count]) => {
      const at = k.indexOf("|");
      return { source: k.slice(0, at), dest: k.slice(at + 1), count };
    }),
    total: captures.length,
    notes: captures.filter((c) => c.note).length,
  };
}

/** Content kinds among the latest captures, most first. */
export function kinds(captures: Capture[]): Array<{ kind: string; count: number }> {
  const m = new Map<string, number>();
  for (const c of captures) m.set(c.contentKind, (m.get(c.contentKind) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([kind, count]) => ({ kind, count }));
}

// ────────── The stream: captures, notes and bookmark issues, newest first ──────────

export type StreamKind = "capture" | "note" | "issue";
export interface StreamItem {
  kind: StreamKind;
  id: string;
  origin: string;
  title: string;
  href: string | null;
  noteRef: { category: string; slug: string } | null;
  capture: Capture | null;
  noteType: string | null;
  ts: string;
}

export function streamOf(data: Synapse): StreamItem[] {
  const items: StreamItem[] = [];
  const promoted = new Set<string>();
  for (const c of data.ledger?.recent ?? []) {
    if (c.note) promoted.add(c.note.slug);
    items.push({ kind: "capture", id: c.id, origin: c.source, title: captureTitle(c), href: c.url, noteRef: null, capture: c, noteType: null, ts: c.capturedAt });
  }
  for (const n of data.knowledge?.recent ?? []) {
    // A note Synapse promoted already rides on its capture's row.
    if (promoted.has(n.slug)) continue;
    items.push({ kind: "note", id: "note:" + n.category + "/" + n.slug, origin: "knowledge", title: n.title, href: null, noteRef: { category: n.category, slug: n.slug }, capture: null, noteType: n.type, ts: n.created });
  }
  for (const i of data.bookmarks.recentIssues) {
    items.push({ kind: "issue", id: "issue:" + i.issue, origin: "x-bookmarks", title: "X bookmark became work issue #" + i.issue, href: i.url, noteRef: null, capture: null, noteType: null, ts: i.createdAt });
  }
  return items.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

export function originCounts(items: StreamItem[]): Array<{ origin: string; count: number }> {
  const m = new Map<string, number>();
  for (const it of items) m.set(it.origin, (m.get(it.origin) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([origin, count]) => ({ origin, count }));
}

// ────────── Plain words for what the server describes in its own terms ──────────

/** What a spreadsheet path says about itself: the server's own note. */
export function sheetPathWords(p: SheetPath): string {
  return p.note;
}

const FEED_WORDS: Record<string, string> = {
  ledger: "The amber ledger",
  alerts: "The security alerts",
  knowledge: "The Knowledge Archive",
  bookmarks: "The X bookmark counts",
  sheet: "The spreadsheet counts",
  captures: "The latest captures",
  bookmarks_cloud: "The cloud bookmark count",
};
/** A feed name from the server's errors map, said plainly. */
export const feedWords = (feed: string): string => FEED_WORDS[feed] ?? (slugWords(feed) || feed);
