// The data side of /content (Pulse ISA F44, ISC-867): the production board GET /api/content serves and the publishing
// record GET /api/corpus serves, cleaned into the shapes ContentViews.tsx draws. Pure functions only, so
// tests/glow-content.test.tsx checks them without a server. Colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

export const DAY = 86_400_000;

// ────────── The production board (GET /api/content) ──────────

export interface Item {
  id: string;
  title: string;
  type: string;
  stage: string;
  legs: Record<string, string>;
  stage_status?: string;
  activity?: string;
  activity_at?: string;
  blocked?: boolean;
  attempt?: number;
  requested_run?: string;
  /** Produce components from the type profile (typed intake); absent on older rows. */
  steps?: Record<string, string>;
  /** Named run for this type: regular | sponsored | podcast. */
  run?: string;
  created: string;
}
export interface TypeProfile {
  label: string;
  legs: string[];
  steps: string[];
  run: string;
}
export interface BoardData {
  /** False before the pipeline has ever written its ledger; the page then shows a setup state. */
  configured?: boolean;
  reason?: string;
  columns: string[];
  legs: string[];
  types: Record<string, TypeProfile>;
  items: Item[];
  counts: Record<string, number>;
}

export const DEFAULT_COLUMNS = ["inbox", "prep", "produce", "review", "publishing", "done"];

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strMap = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, s] of Object.entries(v)) if (typeof s === "string") out[k] = s;
  return out;
};
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.length > 0) : []);

/** The board payload, shape-checked: a malformed field is dropped, never thrown on. */
export function cleanBoard(raw: unknown): BoardData {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const columns = strList(o.columns);
  const types: Record<string, TypeProfile> = {};
  if (o.types && typeof o.types === "object") {
    for (const [k, v] of Object.entries(o.types as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const p = v as Record<string, unknown>;
      types[k] = { label: str(p.label) || k, legs: strList(p.legs), steps: strList(p.steps), run: str(p.run) || "regular" };
    }
  }
  const items: Item[] = [];
  for (const v of Array.isArray(o.items) ? o.items : []) {
    if (!v || typeof v !== "object") continue;
    const r = v as Record<string, unknown>;
    const id = str(r.id);
    if (!id) continue;
    items.push({
      id,
      title: str(r.title) || "Untitled recording",
      type: str(r.type),
      stage: str(r.stage) || "inbox",
      legs: strMap(r.legs),
      stage_status: str(r.stage_status) || undefined,
      activity: str(r.activity) || undefined,
      activity_at: str(r.activity_at) || undefined,
      blocked: r.blocked === true,
      attempt: typeof r.attempt === "number" ? r.attempt : undefined,
      requested_run: str(r.requested_run) || undefined,
      steps: r.steps && typeof r.steps === "object" ? strMap(r.steps) : undefined,
      run: str(r.run) || undefined,
      created: str(r.created),
    });
  }
  const counts: Record<string, number> = {};
  if (o.counts && typeof o.counts === "object") for (const [k, n] of Object.entries(o.counts as Record<string, unknown>)) if (typeof n === "number") counts[k] = n;
  const unset = o.configured === false;
  return { ...(unset ? { configured: false, reason: str(o.reason) || undefined } : {}), columns: columns.length ? columns : DEFAULT_COLUMNS, legs: strList(o.legs), types, items, counts };
}

export type ItemState = "running" | "blocked" | "ready" | "idle";
/** An item's state at its stage: running, blocked (failed or held), ready (the stage's work is done) or idle. */
export function itemState(it: Item): ItemState {
  if (it.stage_status === "running") return "running";
  if (it.stage_status === "failed" || it.blocked) return "blocked";
  if (it.stage_status === "done") return "ready";
  return "idle";
}
export const STATE_WORD: Record<ItemState, string> = { running: "Running", blocked: "Blocked", ready: "Ready", idle: "Idle" };
export const STATE_COLOR: Record<ItemState, string> = { running: SERIES[3], blocked: "var(--flare)", ready: SERIES[2], idle: "var(--pewter)" };

/** A step's or a leg's status → its colour: done green, running the moving tone, failed flare, changes amber, pending lead. */
export function partColor(status: string): string {
  return ({ done: SERIES[2], running: SERIES[3], failed: "var(--flare)", "changes-requested": "var(--warn)" } as Record<string, string>)[status] ?? "var(--slate)";
}
export function partWord(status: string): string {
  return ({ done: "done", running: "running", failed: "failed", "changes-requested": "changes asked", pending: "to do" } as Record<string, string>)[status] ?? status;
}

/** Each stage of the conveyor in its own colour; a stage the board adds later takes the quiet ink. */
export const STAGE_ACCENT: Record<string, string> = {
  inbox: "var(--ash)",
  prep: SERIES[5],
  produce: SERIES[3],
  review: SERIES[4],
  publishing: SERIES[7],
  done: SERIES[2],
};
export const stageAccent = (s: string) => STAGE_ACCENT[s] ?? "var(--ash)";
/** What happens at each stage, in a few plain words. */
export const STAGE_NOTE: Record<string, string> = {
  inbox: "dropped, not yet read",
  prep: "transcribed and typed",
  produce: "the steps being made",
  review: "waiting on your look",
  publishing: "going out on its channels",
  done: "out everywhere",
};

/** Each type of content in its own colour, by its place in the type list. */
const TYPE_CYCLE = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7], "var(--hand)"];
export function typeAccents(types: Record<string, TypeProfile>): Record<string, string> {
  const out: Record<string, string> = {};
  Object.keys(types).forEach((k, i) => (out[k] = TYPE_CYCLE[i % TYPE_CYCLE.length]!));
  return out;
}

/** Names whose casing a plain capitalised word would get wrong; every other step or leg name is capitalised as written. */
const WORDS: Record<string, string> = { youtube: "YouTube" };
/** A step or leg name as a word: "sponsor-intro" reads "Sponsor intro", "youtube" reads "YouTube". */
export function partName(k: string): string {
  if (WORDS[k]) return WORDS[k]!;
  const s = k.replace(/[-_]+/g, " ").trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : k;
}
export const sentence = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** Done over all of a record of parts (steps or legs). */
export function tally(parts: Record<string, string> | undefined): { done: number; total: number; failed: number; running: number } {
  const v = Object.values(parts ?? {});
  return { done: v.filter((s) => s === "done").length, total: v.length, failed: v.filter((s) => s === "failed").length, running: v.filter((s) => s === "running").length };
}

/**
 * A local path in an activity line as plain words: "~/Downloads/clip-review" reads "the clip-review folder in
 * Downloads" and a file reads "cut.mp4 in Downloads", so a line never shows a path (ISC-867, the dev-text rules).
 */
export function plainActivity(text: string): string {
  return text.replace(/(?:~|\/(?:Users|home)\/[^\s/]+|\/(?:private|opt|var)(?:\/[^\s/;,]+)*?)((?:\/[^\s/;,]+)+)\/?/g, (_m, rest: string) => {
    const segs = rest.split("/").filter(Boolean);
    const name = segs[segs.length - 1] ?? "";
    const parent = segs.length > 1 ? segs[segs.length - 2]! : "your home folder";
    return /\.[A-Za-z0-9]{2,5}$/.test(name) ? name + " in " + parent : "the " + name + " folder in " + parent;
  });
}

/** Time since an ISO moment, compact: 42s, 7m, 3h 20m, 93d 7h. Empty when it does not parse. */
export function elapsed(fromISO: string | undefined, nowMs: number): string {
  if (!fromISO) return "";
  const t = Date.parse(fromISO);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
  if (s < 86400) return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
  return Math.floor(s / 86400) + "d " + Math.floor((s % 86400) / 3600) + "h";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "11 Sep 2026" in local time; empty when it does not parse. */
export function shortDate(iso: string | undefined | null, withYear = true): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.getDate() + " " + MONTHS[d.getMonth()] + (withYear ? " " + d.getFullYear() : "");
}
export function daysSince(iso: string | undefined | null, now: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / DAY));
}
export const agoWords = (days: number | null) => (days === null ? "undated" : days === 0 ? "today" : days === 1 ? "yesterday" : days + " days ago");

export interface BoardSummary {
  total: number;
  awaiting: Item[];
  blocked: Item[];
  running: number;
  stepsDone: number;
  stepsTotal: number;
  legsDone: number;
  legsTotal: number;
  byStage: Array<{ stage: string; items: Item[] }>;
}
/** The answer first: what waits on the principal (review), what is stuck, and the made and shipped totals. */
export function summarizeBoard(b: BoardData): BoardSummary {
  const awaiting = b.items.filter((it) => it.stage === "review");
  const blocked = b.items.filter((it) => it.stage !== "review" && itemState(it) === "blocked");
  let stepsDone = 0, stepsTotal = 0, legsDone = 0, legsTotal = 0;
  for (const it of b.items) {
    const s = tally(it.steps), l = tally(it.legs);
    stepsDone += s.done; stepsTotal += s.total; legsDone += l.done; legsTotal += l.total;
  }
  const known = new Set(b.columns);
  const byStage = b.columns.map((stage) => ({ stage, items: b.items.filter((it) => it.stage === stage) }));
  const stray = b.items.filter((it) => !known.has(it.stage));
  if (stray.length && byStage[0]) byStage[0].items.push(...stray);
  return { total: b.items.length, awaiting, blocked, running: b.items.filter((it) => itemState(it) === "running").length, stepsDone, stepsTotal, legsDone, legsTotal, byStage };
}

/** The cards in the order that matters: waiting on you, then stuck, then nearest to shipped. */
export function productionOrder(b: BoardData): Item[] {
  const rank = (it: Item) => (it.stage === "review" ? 0 : itemState(it) === "blocked" ? 1 : 2);
  const at = (it: Item) => b.columns.indexOf(it.stage);
  return [...b.items].sort((x, y) => rank(x) - rank(y) || at(y) - at(x) || y.created.localeCompare(x.created));
}

/** Every step and every leg any type uses, in the order the types first name them. */
export function catalogParts(types: Record<string, TypeProfile>, boardLegs: string[]): { steps: string[]; legs: string[] } {
  const steps: string[] = [];
  const legs: string[] = [...boardLegs];
  for (const p of Object.values(types)) {
    for (const s of p.steps) if (!steps.includes(s)) steps.push(s);
    for (const l of p.legs) if (!legs.includes(l)) legs.push(l);
  }
  return { steps, legs };
}

// ────────── The publishing record (GET /api/corpus) ──────────

export interface Channel { source: string; label: string; documents: number; undated: number; newest: string | null; oldest: string | null; scan: string | null; scanError: string | null; accent: string }
export interface CorpusView { channels: Channel[]; total: number; lastRun: { status: string; finishedAt: string | null } | null; tweetsWithMetrics: number | null }

/** The corpus's sources as the reader names them, in the order the page lists them, each in its own colour. */
export const CHANNEL_META: Record<string, { label: string; accent: string }> = {
  video: { label: "Videos", accent: SERIES[7] },
  blog: { label: "Blog posts", accent: SERIES[2] },
  newsletter: { label: "Newsletter issues", accent: SERIES[3] },
  linkedin: { label: "LinkedIn posts", accent: SERIES[5] },
  tweet: { label: "Posts on X", accent: SERIES[1] },
  podcast: { label: "Podcast appearances", accent: SERIES[4] },
  article: { label: "Articles and talks", accent: "var(--hand)" },
  project: { label: "Shipped projects", accent: SERIES[0] },
};

/** The corpus overview, shape-checked into one row per channel; null when it carries no channel at all. */
export function cleanCorpus(raw: unknown): CorpusView | null {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const st = o.status && typeof o.status === "object" ? (o.status as Record<string, unknown>) : null;
  if (!st) return null;
  const docs = Array.isArray(st.documents) ? st.documents : [];
  const scans = Array.isArray(st.source_scans) ? st.source_scans : [];
  const scanOf = (src: string) => scans.find((s) => s && typeof s === "object" && (s as Record<string, unknown>).source === src) as Record<string, unknown> | undefined;
  const order = Object.keys(CHANNEL_META);
  const channels: Channel[] = [];
  for (const d of docs) {
    if (!d || typeof d !== "object") continue;
    const r = d as Record<string, unknown>;
    const source = str(r.source);
    if (!source || typeof r.documents !== "number") continue;
    const meta = CHANNEL_META[source] ?? { label: sentence(source), accent: "var(--ash)" };
    const scan = scanOf(source);
    channels.push({
      source,
      label: meta.label,
      accent: meta.accent,
      documents: r.documents,
      undated: typeof r.undated === "number" ? r.undated : 0,
      newest: str(r.newest) || null,
      oldest: str(r.oldest) || null,
      scan: scan ? str(scan.status) || null : null,
      scanError: scan ? str(scan.error) || null : null,
    });
  }
  if (!channels.length) return null;
  const rank = (s: string) => { const i = order.indexOf(s); return i < 0 ? order.length : i; };
  channels.sort((a, b) => rank(a.source) - rank(b.source) || a.source.localeCompare(b.source));
  const runs = Array.isArray(st.runs) ? st.runs : [];
  const r0 = runs[0] && typeof runs[0] === "object" ? (runs[0] as Record<string, unknown>) : null;
  return {
    channels,
    total: channels.reduce((s, c) => s + c.documents, 0),
    lastRun: r0 ? { status: str(r0.status) || "unknown", finishedAt: str(r0.finishedAt) || null } : null,
    tweetsWithMetrics: typeof st.tweets_with_metrics === "number" ? st.tweets_with_metrics : null,
  };
}

/** A channel's span on record: the years of its first and newest dated piece and its average a year over that span. */
export interface ChannelSpan { from: number | null; to: number | null; dated: number; perYear: number | null }
export function channelSpan(ch: Channel): ChannelSpan {
  const o = ch.oldest ? Date.parse(ch.oldest) : NaN;
  const n = ch.newest ? Date.parse(ch.newest) : NaN;
  const dated = Math.max(0, ch.documents - ch.undated);
  if (Number.isNaN(n)) return { from: null, to: null, dated, perYear: null };
  const to = new Date(n).getFullYear();
  if (Number.isNaN(o) || o > n) return { from: to, to, dated, perYear: null };
  return { from: new Date(o).getFullYear(), to, dated, perYear: dated / Math.max(1, (n - o) / (365.25 * DAY)) };
}
/** The years every channel's strip shares: from the earliest first piece to this year. */
export function yearAxis(channels: Channel[], now: number): { from: number; to: number } {
  const to = new Date(now).getFullYear();
  const froms = channels.map((c) => channelSpan(c).from).filter((y): y is number => y !== null);
  return { from: froms.length ? Math.min(to, ...froms) : to - 9, to };
}
/** An average a year in words: "about 1,250 a year", "about 2.5 a year", "under one a year". */
export function perYearWords(perYear: number): string {
  if (perYear < 1) return "under one a year";
  const v = perYear < 10 ? Math.round(perYear * 10) / 10 : Math.round(perYear);
  return "about " + v.toLocaleString("en-US") + " a year";
}

/** Channels that published within the last n days. */
export const freshWithin = (c: CorpusView, now: number, n: number) => c.channels.filter((ch) => { const d = daysSince(ch.newest, now); return d !== null && d < n; });
