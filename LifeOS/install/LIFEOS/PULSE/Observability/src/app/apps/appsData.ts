// The data of /apps (Pulse ISA F52, ISC-962, ISC-963): the shape GET /api/projects/apps serves, read and checked here so
// the views draw only what holds. Nothing about any one app is written in this file: every name, icon, version and line
// comes from the API at request time (ISC-966). Colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

export type Platform = "macos" | "ios" | "tvos";
export type VersionState = "current" | "update" | "ahead" | "not-installed" | "unknown" | "on-device";

export interface AppChange {
  version: string;
  date: string;
  notes: string[];
}

export interface AppCard {
  slug: string;
  name: string;
  tagline: string | null;
  summary: string | null;
  about: string[];
  vision: string | null;
  platform: Platform;
  bundle: string;
  version: { repo: string | null; build: string | null; installed: string | null; state: VersionState };
  ships: "testflight" | "direct";
  /** An itms-beta:// link that opens the app in TestFlight, or null (ISC-1104). */
  testflight: string | null;
  install: string | null;
  icon: string | null;
  iconLayers: string[] | null;
  /** github: the app's GitHub repo; private is null when the projects file does not say. */
  repo: { path: string; url: string | null; github: { url: string; private: boolean | null } | null };
  /** template/latest/missing: standing against the latest ISA template; checkup: "YYYY-MM-DD <verdict> <n>→<m>" or null (ISC-910). */
  isa: { path: string; progress: string | null; phase: string | null; template: string | null; latest: boolean | null; missing: string[]; checkup: string | null } | null;
  changes: AppChange[];
  activity: { lastCommit: string | null; commits30d: number | null };
}

export interface AppsShelf {
  generatedAt: string | null;
  apps: AppCard[];
  /** A sentence from the server when it could not read the list, or apps it had to skip. */
  error: string | null;
  /** False when this install has no projects file to read apps from. */
  configured: boolean;
}

// ────────── Reading the payload ──────────

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && !!s.trim()) : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

const PLATFORMS: readonly Platform[] = ["macos", "ios", "tvos"];
const STATES: readonly VersionState[] = ["current", "update", "ahead", "not-installed", "unknown", "on-device"];

/** One app from the payload, or null when it lacks what every card needs (a slug, a name, a platform). */
export function readApp(raw: unknown): AppCard | null {
  const a = obj(raw);
  if (!a) return null;
  const slug = str(a.slug);
  const name = str(a.name);
  const platform = PLATFORMS.find((p) => p === a.platform);
  if (!slug || !name || !platform) return null;
  const v = obj(a.version) ?? {};
  const state = STATES.find((s) => s === v.state) ?? "unknown";
  const repo = obj(a.repo) ?? {};
  const isa = obj(a.isa);
  const gh = obj(repo.github);
  const ghUrl = gh ? safeUrl(str(gh.url)) : null;
  const act = obj(a.activity) ?? {};
  const changes = Array.isArray(a.changes)
    ? a.changes.map((c) => obj(c)).filter((c): c is Record<string, unknown> => !!c && !!str(c.version))
        .map((c) => ({ version: str(c.version)!, date: str(c.date) ?? "", notes: strs(c.notes) }))
    : [];
  const layers = strs(a.iconLayers);
  return {
    slug,
    name,
    tagline: str(a.tagline),
    summary: str(a.summary),
    about: strs(a.about),
    vision: str(a.vision),
    platform,
    bundle: str(a.bundle) ?? "",
    version: { repo: str(v.repo), build: str(v.build), installed: str(v.installed), state },
    ships: a.ships === "direct" ? "direct" : "testflight",
    testflight: a.ships !== "direct" && typeof a.testflight === "string" && /^itms-beta:\/\/beta\.itunes\.apple\.com\/v1\/app\/\d+$/.test(a.testflight) ? a.testflight : null,
    install: str(a.install),
    icon: str(a.icon),
    iconLayers: layers.length >= 2 ? layers : null,
    repo: {
      path: str(repo.path) ?? "",
      url: str(repo.url),
      github: ghUrl && /^https:\/\/github\.com\/[^/]+\/[^/]+/.test(ghUrl) ? { url: ghUrl, private: typeof gh!.private === "boolean" ? gh!.private : null } : null,
    },
    isa: isa
      ? {
          path: str(isa.path) ?? "", progress: str(isa.progress), phase: str(isa.phase),
          template: str(isa.template), latest: typeof isa.latest === "boolean" ? isa.latest : null, missing: strs(isa.missing), checkup: str(isa.checkup),
        }
      : null,
    changes,
    activity: { lastCommit: str(act.lastCommit), commits30d: num(act.commits30d) },
  };
}

/** The whole payload: apps that read, the server's own error, and whether this install is set up for apps at all. */
export function readShelf(raw: unknown): AppsShelf {
  const r = obj(raw);
  if (!r) return { generatedAt: null, apps: [], error: "The app list came back in a shape this page cannot read.", configured: true };
  const list = Array.isArray(r.apps) ? r.apps : [];
  const apps = list.map(readApp).filter((a): a is AppCard => !!a);
  const seen = new Set<string>();
  const unique = apps.filter((a) => (seen.has(a.slug) ? false : (seen.add(a.slug), true)));
  const skipped = list.length - apps.length;
  const error = str(r.error) ?? (skipped > 0 ? `${skipped} ${skipped === 1 ? "entry" : "entries"} in the list could not be read and ${skipped === 1 ? "is" : "are"} left out.` : null);
  return { generatedAt: str(r.generatedAt), apps: unique, error, configured: r.configured !== false };
}

// ────────── Platforms ──────────

export interface PlatformMeta {
  id: Platform;
  /** Where it runs, as a person says it. */
  label: string;
  /** The device an app on this platform installs onto. */
  device: string;
  /** The platform's own series colour (a theme variable). */
  accent: string;
}

export const PLATFORM: Record<Platform, PlatformMeta> = {
  macos: { id: "macos", label: "Mac", device: "Mac", accent: SERIES[1] },
  ios: { id: "ios", label: "iPhone", device: "iPhone", accent: SERIES[2] },
  tvos: { id: "tvos", label: "Apple TV", device: "Apple TV", accent: SERIES[4] },
};

export const PLATFORM_ORDER: readonly Platform[] = ["macos", "ios", "tvos"];

/** The address word for each platform filter (?on=mac). */
export const PLATFORM_SLUG: Record<Platform, string> = { macos: "mac", ios: "iphone", tvos: "tv" };

export function platformFromSlug(s: string | null): Platform | null {
  return PLATFORM_ORDER.find((p) => PLATFORM_SLUG[p] === s) ?? null;
}

export interface PlatformGroup {
  platform: Platform;
  apps: AppCard[];
}

/** Apps grouped by where they run, in Mac, iPhone, Apple TV order, empty groups left out. */
export function groupByPlatform(apps: AppCard[]): PlatformGroup[] {
  return PLATFORM_ORDER.map((platform) => ({ platform, apps: apps.filter((a) => a.platform === platform) })).filter((g) => g.apps.length > 0);
}

/**
 * Lays platform groups out in rows of at most `max` columns so no row is left half empty: a group with `max` or more apps
 * takes whole rows of its own, with as many columns as balance its rows (8 in 4, 6 in 3, 5 in 3); smaller groups share a
 * row, each spanning as many columns as it has apps, and the row's columns are the sum of their spans, so it always fills.
 */
export function packGroups(groups: PlatformGroup[], max = 4): Array<{ cols: number; cells: Array<{ group: PlatformGroup; span: number; cols: number }> }> {
  const rows: Array<{ cols: number; cells: Array<{ group: PlatformGroup; span: number; cols: number }> }> = [];
  let open: { cols: number; cells: Array<{ group: PlatformGroup; span: number; cols: number }> } | null = null;
  for (const g of groups) {
    const n = g.apps.length;
    if (n >= max) {
      open = null;
      const cols = balancedCols(n, max);
      rows.push({ cols, cells: [{ group: g, span: cols, cols }] });
      continue;
    }
    if (!open || open.cols + n > max) {
      open = { cols: 0, cells: [] };
      rows.push(open);
    }
    open.cells.push({ group: g, span: n, cols: n });
    open.cols += n;
  }
  return rows;
}

/** Columns for n items, at most max, with as few rows as max allows and the columns spread evenly over them: 8 → 4, 5 → 3, 6 → 3, 3 → 3. */
export function balancedCols(n: number, max: number): number {
  if (n <= 0) return 1;
  const rows = Math.ceil(n / max);
  return Math.ceil(n / rows);
}

/**
 * A group's tiles as whole rows of `cols` and the rest: the rest is drawn as a row of its own with that many columns, so a
 * short last row still spans the width (10 in 4 columns: two rows of 4, then 2 wide tiles).
 */
export function splitRows<T>(items: T[], cols: number): { full: T[]; rest: T[] } {
  const c = Math.max(1, cols);
  const cut = items.length - (items.length % c);
  return { full: items.slice(0, cut), rest: items.slice(cut) };
}

// ────────── Versions, progress, activity ──────────

export interface StateMeta {
  /** A short word for the mark. */
  word: string;
  /** The sentence the app page and the title give. */
  sentence: (app: AppCard) => string;
  color: string;
}

const MAC = (a: AppCard) => (a.platform === "macos" ? "this Mac" : "this device");

export const STATE: Record<VersionState, StateMeta> = {
  current: { word: "Up to date", color: "var(--ok)", sentence: (a) => `${cap(MAC(a))} runs ${a.version.installed ?? "the repo's version"}, the same as the repo.` },
  update: { word: "Update ready", color: "var(--warn)", sentence: (a) => `${cap(MAC(a))} runs ${a.version.installed ?? "an older copy"}; the repo is at ${a.version.repo ?? "a newer version"}.` },
  ahead: { word: "Ahead of repo", color: "var(--glow)", sentence: (a) => `${cap(MAC(a))} runs ${a.version.installed ?? "a newer copy"}, newer than the repo's ${a.version.repo ?? "version"}.` },
  "not-installed": { word: "Not installed", color: "var(--pewter)", sentence: (a) => `Not on this Mac yet; the repo is at ${a.version.repo ?? "an unnumbered version"}.` },
  unknown: {
    word: "Version unknown", color: "var(--pewter)",
    sentence: (a) => a.version.installed
      ? `This Mac runs ${a.version.installed}; the repo does not state a version to compare.`
      : "Neither this Mac nor the repo states a version to compare.",
  },
  "on-device": {
    word: "On device", color: "var(--glow)",
    sentence: (a) => `Installs on your ${PLATFORM[a.platform].device}${a.version.repo ? `, version ${a.version.repo}` : ""}${a.version.build ? ` build ${a.version.build}` : ""}.`,
  },
};

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "20/30" → { done: 20, total: 30 }; null for anything else or a total of 0. */
export function isaFraction(progress: string | null | undefined): { done: number; total: number } | null {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(progress ?? "");
  if (!m) return null;
  const done = Number(m[1]), total = Number(m[2]);
  return total > 0 && done <= total ? { done, total } : null;
}

/** Whole days between an ISO time and now, or null when it does not parse. */
export function daysSince(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((now - t) / 86_400_000));
}

export function agoWords(days: number | null): string {
  if (days === null) return "no commits on record";
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  return `${Math.round(days / 30)} months ago`;
}

/** The app most recently worked on, the shelf's lead; ties keep list order. Null for an empty list. */
export function latestApp(apps: AppCard[]): AppCard | null {
  let best: AppCard | null = null;
  let bestT = -Infinity;
  for (const a of apps) {
    const t = a.activity.lastCommit ? Date.parse(a.activity.lastCommit) : NaN;
    const score = Number.isFinite(t) ? t : -Infinity;
    if (!best || score > bestT) {
      best = a;
      bestT = score;
    }
  }
  return best;
}

/** The busiest app's 30-day commit count, the scale every activity bar reads against (at least 1). */
export function busiest(apps: AppCard[]): number {
  return Math.max(1, ...apps.map((a) => a.activity.commits30d ?? 0));
}

/** A link's plain label: "Source on GitHub" for a GitHub page, else the site's host name. */
export function linkLabel(url: string): string {
  try {
    const u = new URL(url);
    if (/(^|\.)github\.com$/i.test(u.hostname)) return "Source on GitHub";
    return u.hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return url;
  }
}

/** Only http(s) links are drawn as links. */
export function safeUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** The address of an app's page. */
export const appHref = (slug: string) => `/apps?app=${encodeURIComponent(slug)}`;

export function plural(n: number, one: string, many = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ────────── Build health (ISC-910) ──────────

/** Parse a checkup such as "2031-04-10 upgraded 10→0" into the date, verdict and open-criteria counts. */
export function checkupParts(v: string | null | undefined): { date: string; verdict: string; from: number; to: number } | null {
  const m = /^(\d{4}-\d{2}-\d{2}) ([A-Za-z][\w-]*) (\d+)→(\d+)$/.exec((v ?? "").trim());
  return m ? { date: m[1]!, verdict: m[2]!, from: parseInt(m[3]!, 10), to: parseInt(m[4]!, 10) } : null;
}

/** "Latest template (2.30.0): Yes", or null when the app has no ISA or its standing could not be read. Pure. */
export function templateWords(app: AppCard): string | null {
  const i = app.isa;
  if (!i || i.latest === null || !i.template) return null;
  return `Latest template (${i.template}): ${i.latest ? "Yes" : "No"}`;
}

/** "Checkup 2031-04-10 · upgraded 10→0", or "No checkup yet"; null when the app has no ISA. */
export function checkupWords(app: AppCard): string | null {
  if (!app.isa) return null;
  const v = app.isa.checkup;
  if (!v) return "No checkup yet";
  const c = checkupParts(v);
  return c ? `Checkup ${c.date} · ${c.verdict} ${c.from}→${c.to}` : `Checkup ${v}`;
}

/** "github.com/owner/repo" for a GitHub URL; the URL itself for anything else. Pure. */
export function repoWords(url: string): string {
  try {
    const u = new URL(url);
    return (u.hostname.replace(/^www\./i, "") + u.pathname).replace(/\/+$/, "");
  } catch {
    return url;
  }
}

/** Whether an app answers a typed filter: every word of it appears in the app's name, its stack line or its one sentence. Pure. */
export function matchesQuery(app: AppCard, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [app.name, app.summary ?? "", app.tagline ?? ""].join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}
