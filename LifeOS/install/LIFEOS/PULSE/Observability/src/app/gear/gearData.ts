// The data side of /gear (Pulse ISA F44, ISC-877): GET /api/assets as the page may trust it, read into areas
// (computers, studio, network, home, body, carry, software), with each item's state, price and dates read from its own
// words, and every string made plain for display (no file names, paths, markdown marks or template comments).
// Pure: tests/glow-gear.test.tsx runs it on made-up rows. The colours are theme variables only (HALO-13).
import { SERIES } from "@/lib/halo-series";

export interface RawItem { name: string; detail: string; use: string; subgroup?: string }
export interface RawSection { category: string; items: RawItem[]; notes: string[]; todos: string[] }
export interface RawAsset { name: string; category: string; detail: string; use: string; source: string; ip?: string }
export interface AssetsData {
  count: number;
  sources: string[];
  generatedAt: string;
  categories: string[];
  networkEndpoints: number;
  assets: RawAsset[];
  gear: { sections: RawSection[]; updated: string | null };
  error?: string;
  /** false when this install has no inventory at all; `reason` then says so in plain words. */
  configured?: boolean;
  reason?: string;
}

export type AreaId = "computers" | "studio" | "network" | "home" | "body" | "carry" | "software" | "other";
export type ItemState = "owned" | "on-order" | "gone";

export interface AreaDef { id: AreaId; label: string; blurb: string; accent: string }

/** The areas in the order the page draws them, each in its own series colour (series 7 reads as an alarm, so it marks none). */
export const AREAS: readonly AreaDef[] = [
  { id: "computers", label: "Computers", blurb: "Machines, screens and compute", accent: SERIES[1] },
  { id: "studio", label: "Studio", blurb: "Audio, lights, instruments and the desk", accent: SERIES[3] },
  { id: "network", label: "Network", blurb: "Network and smart-home devices", accent: SERIES[5] },
  { id: "home", label: "Home", blurb: "The house, appliances and the kitchen", accent: SERIES[2] },
  { id: "body", label: "Body", blurb: "Health, sleep, care and clothes", accent: SERIES[4] },
  { id: "carry", label: "Carry", blurb: "Pockets and vehicles", accent: SERIES[7] },
  { id: "software", label: "Software", blurb: "Apps, services and the stack", accent: SERIES[0] },
  { id: "other", label: "Other", blurb: "Everything else", accent: "var(--ash)" },
];
export const AREA: Record<AreaId, AreaDef> = Object.fromEntries(AREAS.map((a) => [a.id, a])) as Record<AreaId, AreaDef>;

/** A category's area, by what its name means; never by a specific inventory. */
export function areaOf(category: string): AreaId {
  const c = category.toLowerCase();
  if (/software|stack|\bapps?\b|services?/.test(c)) return "software";
  if (/network|smart home|camera|sensor/.test(c)) return "network";
  if (/computer|display|laptop|compute|server/.test(c)) return "computers";
  if (/audio|studio|music|drum|light|instrument|office|desk/.test(c)) return "studio";
  if (/health|sleep|fitness|skin|groom|cloth|apparel|wear/.test(c)) return "body";
  if (/carry|edc|wallet|\bcar\b|vehicle|bike/.test(c)) return "carry";
  if (/house|home|theater|appliance|furniture|coffee|kitchen|garden|tool|survey|measure/.test(c)) return "home";
  return "other";
}

// ────────── Plain words ──────────

/** A status shouted in capitals after a dash ("Desk lamp — ON ORDER") or as a whole field reads in sentence case. */
export function calmCaps(s: string): string {
  const shouted = (w: string) => /[A-Z]{2,}\s+[A-Z]{2,}/.test(w) && w === w.toUpperCase();
  const tail = s.match(/^(.*?\S)\s+([—–-])\s+([A-Z][A-Z\s]*[A-Z])$/);
  if (tail && shouted(tail[3]!)) return tail[1] + " " + tail[2] + " " + tail[3]!.toLowerCase();
  if (shouted(s.trim())) return s.charAt(0) + s.slice(1).toLowerCase();
  return s;
}

// A reference to a file or folder, which is the inventory's own bookkeeping rather than a fact about what is owned.
const HOME_PATH = String.raw`(?<![\w.:/~-])~\/[^\s,;()]*`;
const ABS_PATH = String.raw`(?<![\w.:/~-])\/(?:Users|opt|private|var|root|etc|tmp)\/?[^\s,;()]*`;
const MD_FILE = String.raw`(?<![\w.-])(?:[\w.-]+\/)*[\w.-]+\.md\b`;
const SYS_FOLDER = String.raw`(?<![\w:/.~-])(?:LIFEOS|USER|PULSE)\/[^\s,;()]*`;
const HARD = new RegExp("(?:" + [HOME_PATH, ABS_PATH, MD_FILE, SYS_FOLDER].join("|") + ")[.]?", "g");
const hasHard = (s: string) => new RegExp(HARD.source).test(s);
/** A capitalised folder and a closing slash ("Archive/Old Drives/"): drawn as its parts. */
const FOLDER = /(?<![\w:/.~-])([A-Z][\w-]*)\/((?:[\w -]*\w\/)*)(?=$|[\s.,;:)\]])/g;

function softFolders(s: string): string {
  return s.replace(FOLDER, (_m, head: string, rest: string) => [head, ...rest.split("/").filter(Boolean)].join(" › "));
}

/** Markup the inventory is written in, taken off: template comments, strike marks, emphasis stars, backticks. */
export function stripMarks(s: string): string {
  return s
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/~~/g, "")
    .replace(/(?<![\w*])\*{1,2}(?=[^\s*])([^*\n]{1,200}?)(?<=[^\s*])\*{1,2}(?![\w*])/g, "$1")
    .replace(/\x60/g, "")
    .replace(/\bTODO:/g, "To do:")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Parentheticals that point at a file: the parts that do are dropped, and the brackets go if nothing is left. */
function dropFileAsides(s: string): string {
  return s.replace(/\s?\(([^()]*)\)/g, (whole, inner: string) => {
    const lead = whole.startsWith(" ") ? " " : "";
    const bare = inner.trim();
    if (!hasHard(bare) && !/^(?:[A-Z][\w-]*\/)+$/.test(bare)) return whole;
    const keep = inner.split(/[,;]\s+/).filter((p) => !hasHard(p) && !/^\s*(?:see\s+)?(?:[A-Z][\w-]*\/)+\s*$/i.test(p) && p.trim());
    return keep.length ? lead + "(" + keep.join(", ").trim() + ")" : "";
  });
}

/** "carries a" is how a template names the field a record holds, so the shared developer-text check reads it as one;
 *  in the inventory's own sentences it means "has a", and is drawn that way. */
const everyday = (s: string) => s.replace(/\b(c|C)arries a\b/g, (_m, c: string) => (c === "C" ? "Has a" : "has a"));

/** An item field made plain: marks off, file asides dropped, any file reference left reads as a local file or folder. */
export function plainField(raw: string): string {
  let s = dropFileAsides(stripMarks(raw ?? ""));
  s = s.replace(HARD, (m, at: number, whole: string) => {
    const dot = m.endsWith(".") ? "." : "";
    const core = dot ? m.slice(0, -1) : m;
    const noun = /\.[A-Za-z0-9]{1,5}$/.test(core) ? "file" : "folder";
    // "the old <path> folder" reads "the old local folder"; a bare path reads "a local folder".
    const named = /^\s+(?:folder|file|directory|dir)\b/i.test(whole.slice(at + m.length));
    const owned = /\b(?:a|an|the|its|his|her|their|my|our|this|that)\s+(?:[\w-]+\s+)?$/i.test(whole.slice(0, at));
    return (owned ? "" : "a ") + "local" + (named ? "" : " " + noun) + dot;
  });
  return everyday(softFolders(s).replace(/\s+([,.;:])/g, "$1").replace(/\s{2,}/g, " ").trim());
}

/** A note made plain: a sentence that only points at a file is left out; an empty note is dropped by the caller. */
export function plainNote(raw: string): string {
  const s = dropFileAsides(stripMarks(raw ?? ""));
  const sentences = s.split(/(?<=[.!?])\s+(?=[A-Z(“"'0-9])/);
  return everyday(softFolders(sentences.filter((t) => !hasHard(t)).join(" ")).replace(/\s+([,.;:])/g, "$1").trim());
}

// ────────── Reading an item ──────────

export interface Item {
  key: string;
  name: string;
  detail: string;
  use: string;
  subgroup?: string;
  category: string;
  area: AreaId;
  state: ItemState;
  /** "On order", "Returned", "Retired" or "No longer owned": the word the state is drawn with. */
  stateWord: string | null;
  /** The first price the entry names, as written ("$500"). */
  price: string | null;
  /** The earliest and latest dates the entry names, as YYYY-MM or YYYY-MM-DD, none later than now. */
  firstDate: string | null;
  lastDate: string | null;
  /** A duration the entry names as its value ("10h 30m"), in minutes. */
  minutes: number | null;
  /** The column names of the table the row sits in, when it sits in one. */
  columns: Columns | null;
}

export interface Columns { name: string; detail: string; use: string }

export interface Section {
  category: string;
  label: string;
  area: AreaId;
  anchor: string;
  items: Item[];
  notes: string[];
  todos: string[];
  /** The section's own column names, when its first row was a table header ("Step | Product | Size"). */
  columns: Columns | null;
  /** Whether the section holds a table of durations (time spent per app), drawn as bars. */
  timed: boolean;
}

const DATE = /\b(20[0-3]\d)-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?\b/g;
/** Every date an entry names, no later than now, oldest first. */
export function datesIn(text: string, now: number): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(DATE)) {
    const d = m[0];
    const t = Date.parse((m[3] ? d : d + "-01") + "T00:00:00Z");
    if (Number.isFinite(t) && t <= now) out.push(d);
  }
  return out.sort();
}

export function priceIn(text: string): string | null {
  const m = text.match(/(?<![\w$])\$\s?\d(?:[\d,]*\d)?(?:\.\d{1,2})?(?:\s?[kKmM]\b)?/);
  return m ? m[0].replace(/\s/g, "") : null;
}

/** Converts durations such as "10h 30m", "20m", and "5h" to minutes. Returns null for other inputs. */
export function minutesOf(s: string): number | null {
  const m = s.trim().match(/^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/);
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

function stateOf(raw: RawItem, category: string): { state: ItemState; word: string | null } {
  const all = raw.name + " " + raw.detail + " " + raw.use;
  if (/~~/.test(raw.name) || /^~~/.test(raw.detail.trim())) {
    const word = /\breturned\b/i.test(all) ? "Returned" : /\bretired\b/i.test(all) ? "Retired" : /\bsold\b/i.test(all) ? "Sold" : /\bgiven away\b/i.test(all) ? "Given away" : "No longer owned";
    return { state: "gone", word };
  }
  if (/\bon order\b/i.test(raw.use) || /\bon order\b/i.test(raw.detail) || /\bon order\b/i.test(category)) return { state: "on-order", word: "On order" };
  return { state: "owned", word: null };
}

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
/** A first row that is a table's header: short plain words in every field, no figures, no brackets. */
function isHeaderRow(i: RawItem | undefined, count: number): boolean {
  if (!i || count < 3) return false;
  const f = [i.name, i.detail, i.use];
  return !!i.detail.trim() && f.every((s) => words(s) <= 4 && !/[\d()$~]/.test(s)) && /^[A-Z]/.test(i.name.trim());
}
/** A header part-way down a section: all three fields one plain capitalised word each ("Position | Model | Count").
 *  A two-field row of single words ("Obsidian | Installed") is as likely an item, so it stays one. */
function isInnerHeader(i: RawItem): boolean {
  const f = [i.name, i.detail, i.use].map((s) => s.trim());
  return f.every((s) => /^[A-Z][a-z]+$/.test(s));
}
/** Whether a row still belongs to the table a header opened: a time column takes only durations, otherwise the
 *  row fills the same fields the header names. */
function fitsTable(h: RawItem, r: RawItem): boolean {
  if (/time|hours|duration/i.test(h.detail)) return minutesOf(r.detail) !== null;
  return !!r.use.trim() === !!h.use.trim() && !!r.detail.trim();
}

export const anchorOf = (category: string): string =>
  "gear-" + (category.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "section");

/** One section of the inventory as the page draws it. Sections with no items and nothing to record are left out. */
export function readSection(raw: RawSection, now: number): Section | null {
  const rawItems = Array.isArray(raw.items) ? raw.items.filter((i) => i && typeof i.name === "string") : [];
  const header = isHeaderRow(rawItems[0], rawItems.length);
  // Rows of a table carry their header's column names; the header rows themselves are not items.
  const body: Array<{ r: RawItem; h: RawItem | null }> = [];
  let open: RawItem | null = null;
  rawItems.forEach((r, i) => {
    if ((i === 0 && header) || (i > 0 && isInnerHeader(r) && rawItems[i + 1] && fitsTable(r, rawItems[i + 1]!))) { open = r; return; }
    if (open && (!fitsTable(open, r) || r.subgroup !== rawItems[i - 1]?.subgroup)) open = null;
    body.push({ r, h: open });
  });
  const category = String(raw.category ?? "").trim() || "Unsorted";
  const area = areaOf(category);
  const items: Item[] = body.map(({ r, h }, i) => {
    const rr = { name: String(r.name ?? ""), detail: String(r.detail ?? ""), use: String(r.use ?? ""), subgroup: r.subgroup };
    const { state, word } = stateOf(rr, category);
    const text = rr.name + " " + rr.detail + " " + rr.use;
    const dates = datesIn(text, now);
    const use = plainField(rr.use);
    return {
      key: category + "#" + i,
      name: plainField(rr.name),
      detail: plainField(rr.detail),
      use: state === "on-order" && /^on order$/i.test(use.trim()) ? "" : calmCaps(use),
      subgroup: rr.subgroup ? plainField(rr.subgroup) : undefined,
      category,
      area,
      state,
      stateWord: word,
      price: priceIn(rr.detail + " " + rr.use),
      firstDate: dates[0] ?? null,
      lastDate: dates[dates.length - 1] ?? null,
      minutes: minutesOf(rr.detail),
      columns: h ? { name: plainField(h.name), detail: plainField(h.detail), use: plainField(h.use) } : null,
    };
  });
  const notes = (Array.isArray(raw.notes) ? raw.notes : []).map(plainNote).filter((n) => n.length > 1);
  const todos = (Array.isArray(raw.todos) ? raw.todos : []).map(plainNote).filter((n) => n.length > 1);
  if (items.length === 0 && todos.length === 0) return null;
  const timedCount = items.filter((i) => i.minutes !== null).length;
  return {
    category,
    label: calmCaps(category),
    area,
    anchor: anchorOf(category),
    items,
    notes,
    todos,
    columns: header ? { name: plainField(rawItems[0]!.name), detail: plainField(rawItems[0]!.detail), use: plainField(rawItems[0]!.use) } : null,
    timed: timedCount >= 3,
  };
}

// ────────── The whole inventory ──────────

export interface AreaSummary {
  def: AreaDef;
  sections: Section[];
  count: number;
  onOrder: number;
  gone: number;
  todos: number;
  priced: number;
  dated: number;
  first: string | null;
  last: string | null;
}

export interface Shelf {
  sections: Section[];
  areas: AreaSummary[];
  total: number;
  onOrder: number;
  gone: number;
  todos: Array<{ text: string; section: Section }>;
  updated: string | null;
  network: RawAsset[];
  endpoints: number;
  error: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";

/** The payload as the page may trust it; a malformed payload is cleaned, never thrown on. */
export function readShelf(raw: unknown, now: number): Shelf {
  const d = isObj(raw) ? raw : {};
  const gear = isObj(d.gear) ? d.gear : {};
  const rawSections = Array.isArray(gear.sections) ? (gear.sections as RawSection[]).filter(isObj) : [];
  const sections = rawSections.map((s) => readSection(s, now)).filter((s): s is Section => s !== null);
  const all = sections.flatMap((s) => s.items);
  const areas: AreaSummary[] = AREAS.map((def) => {
    const secs = sections.filter((s) => s.area === def.id);
    const items = secs.flatMap((s) => s.items);
    const firsts = items.map((i) => i.firstDate).filter((x): x is string => !!x).sort();
    const lasts = items.map((i) => i.lastDate).filter((x): x is string => !!x).sort();
    return {
      def,
      sections: secs,
      count: items.length,
      onOrder: items.filter((i) => i.state === "on-order").length,
      gone: items.filter((i) => i.state === "gone").length,
      todos: secs.reduce((n, s) => n + s.todos.length, 0),
      priced: items.filter((i) => i.price).length,
      dated: firsts.length,
      first: firsts[0] ?? null,
      last: lasts[lasts.length - 1] ?? null,
    };
  });
  const assets = Array.isArray(d.assets) ? (d.assets as RawAsset[]).filter(isObj) : [];
  const network = assets.filter((a) => a.source === "topology-snapshot");
  const keep = areas.filter((a) => a.count > 0 || a.todos > 0 || (a.def.id === "network" && network.length > 0));
  return {
    sections,
    areas: keep,
    total: all.length,
    onOrder: all.filter((i) => i.state === "on-order").length,
    gone: all.filter((i) => i.state === "gone").length,
    todos: sections.flatMap((s) => s.todos.map((text) => ({ text, section: s }))),
    updated: typeof gear.updated === "string" ? gear.updated : null,
    network,
    endpoints: typeof d.networkEndpoints === "number" ? d.networkEndpoints : 0,
    error: typeof d.error === "string" && d.error ? d.error : null,
  };
}

/** Whole days from a date to now; null when the date does not read. */
export function daysSince(date: string | null, now: number): number | null {
  if (!date) return null;
  const t = Date.parse(date.length <= 10 ? date + "T12:00:00" : date);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : null;
}

/** "today", "yesterday", "N days ago", "N weeks ago", "N months ago". */
export function agoWords(days: number | null): string {
  if (days === null) return "";
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return days + " days ago";
  if (days < 60) return Math.round(days / 7) + " weeks ago";
  if (days < 730) return Math.round(days / 30.4) + " months ago";
  return Math.round(days / 365) + " years ago";
}

/** A date as words: "Nov 2026" for a month, "25 Nov 2026" for a day. */
export function dateWords(d: string | null): string {
  if (!d) return "";
  const m = d.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (!m) return d;
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1] ?? m[2];
  return (m[3] ? Number(m[3]) + " " : "") + mon + " " + m[1];
}

/** Fractional year of a YYYY-MM(-DD) date, for placing it on a time axis. */
export function yearPos(d: string): number {
  const m = d.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (!m) return NaN;
  return Number(m[1]) + (Number(m[2]) - 1) / 12 + (m[3] ? (Number(m[3]) - 1) / 365 : 0);
}

/** Items whose newest date is within the last so many days, newest first. */
export function recentlyNoted(shelf: Shelf, now: number, days = 120): Item[] {
  return shelf.sections
    .flatMap((s) => s.items)
    .filter((i) => i.lastDate && (daysSince(i.lastDate, now) ?? Infinity) <= days)
    .sort((a, b) => (b.lastDate! < a.lastDate! ? -1 : b.lastDate! > a.lastDate! ? 1 : 0));
}

/** Items per year of their first date, per area, across the span the inventory covers. */
export function yearCounts(items: readonly Item[], from: number, to: number): number[] {
  const out = Array.from({ length: Math.max(0, to - from + 1) }, () => 0);
  for (const i of items) {
    if (!i.firstDate) continue;
    const y = Number(i.firstDate.slice(0, 4));
    if (y >= from && y <= to) out[y - from]! += 1;
  }
  return out;
}

/** The first and last year any item names, clamped to now. */
export function yearSpan(shelf: Shelf, now: number): [number, number] | null {
  const years = shelf.sections.flatMap((s) => s.items).map((i) => i.firstDate).filter((x): x is string => !!x).map((d) => Number(d.slice(0, 4)));
  if (!years.length) return null;
  return [Math.min(...years), Math.max(Math.max(...years), new Date(now).getUTCFullYear())];
}

/** Text an item matches a search on. */
export function matches(needle: string, i: Item): boolean {
  const n = needle.trim().toLowerCase();
  if (!n) return true;
  return [i.name, i.detail, i.use, i.subgroup, i.category].some((f) => f?.toLowerCase().includes(n));
}

export const plural = (n: number, one: string, many = one + "s") => n.toLocaleString("en-US") + " " + (n === 1 ? one : many);
