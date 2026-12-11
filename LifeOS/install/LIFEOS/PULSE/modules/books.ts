/**
 * Books Pulse module — read-only surface over USER/BOOKS.md (the principal's favorite books).
 * Holds ZERO data: parses the USER file on each request and serves it. The dashboard
 * page renders whatever this returns.
 *
 * Route: GET /api/books → { count, lastUpdated, groups: [{ category, books:[…] }], library, unavailable? }
 *
 * The answer holds two sources, the favourites and the reading list, so a source never set up is filed under
 * `unavailable[favorites]` or `unavailable[library]` with a plain-words reason (Pulse ISA F67), and the dashboard draws
 * that part from the shipped sample. Never set up means no favourites file holds a book of the reader's own: each is
 * absent, the untouched shipped template, or only the template's "(sample)" rows. A file the reader emptied is set up.
 * The "(sample)" rows are the template, never the reader's, so they are left out of the books served.
 *
 * `library` is every book read: the same list the public reading-list page shows, read through the install's own
 * reading-list provider (a module exporting `readingList()`, named in the user's PULSE.user.toml) so the two never
 * drift (ISC-1308). Null when the install names no provider, or the provider or its data is absent.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { getClaudeDir } from "../../TOOLS/Paths.ts";
import { isSampleEntry, scaffoldOnly } from "../lib/scaffold.ts";

const MODULE_NAME = "books";
const USER_DIR = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "LIFEOS", "USER");
// Sources, first one that actually yields books wins: USER/BOOKS.md (the
// pseudo-YAML store; the install scaffold ships an empty template of it, so an
// existing file is not enough), then the `## Books` section of TELOS/TELOS.md
// (the same key /telos reads), then USER/TELOS/BOOKS.md. (public issue #1960,
// public issue #2397 and PR #2398)
const state = { running: false };

interface Book {
  title: string;
  author?: string;
  year?: number;
  rating?: number;
  themes?: string[];
  canonical?: boolean;
  note?: string;
}
interface Group { category: string; books: Book[] }

const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, "");

/**
 * One plain bullet: `- **Title** — note`, `- *Title* by Author`, or `- Title — note`.
 * A leading emphasis span is the title (asterisks stripped); a trailing ` by Author`
 * is read only after an emphasised title so a title like "Stand by Me" stays whole;
 * the text after a spaced dash is the note. (public issue #2397 / PR #2398)
 */
function parsePlainBullet(text: string): Book {
  const dash = text.match(/^(.+?)\s+[—–-]\s+(.*)$/);
  const head = (dash ? dash[1] : text).trim();
  const note = dash ? dash[2].trim() : "";
  const em = head.match(/^(\*{1,2}|_)(.+?)\1(?:\s+by\s+(.+))?$/);
  const book: Book = em ? { title: em[2].trim() } : { title: unquote(head) };
  if (em?.[3]) book.author = em[3].trim();
  if (note) book.note = note;
  return book;
}

/** Parse the pseudo-YAML BOOKS.md into category groups. Tolerant; ignores prose sections. */
export function parseBooks(md: string): { groups: Group[]; lastUpdated: string | null } {
  const groups = new Map<string, Book[]>();
  let category = "Uncategorized";
  let cur: Book | null = null;
  // A file with no `- title:` rows (the TELOS/BOOKS.md scaffold) is plain
  // bullets: each `- Title — note` bullet is a title, H2/H3 the category.
  // A file with any `- title:` row keeps the strict parse. (public issue #1960)
  const plain = !/^-\s+title:/m.test(md);
  const flush = () => {
    if (cur && cur.title) {
      if (!groups.has(category)) groups.set(category, []);
      groups.get(category)!.push(cur);
    }
    cur = null;
  };
  let lastUpdated: string | null = null;

  for (const raw of md.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const lu = line.match(/^last_updated:\s*(.+)$/);
    if (lu) lastUpdated = unquote(lu[1]);
    const h = line.match(plain ? /^#{2,3}\s+(.+)/ : /^##\s+(.+)/);
    if (h) { flush(); category = h[1].trim(); continue; }
    if (plain) {
      const pb = line.match(/^-\s+(.+)$/);
      if (pb) { flush(); cur = parsePlainBullet(pb[1]); continue; }
    } else {
      const t = line.match(/^-\s+title:\s*(.+)$/);
      if (t) { flush(); cur = { title: unquote(t[1]) }; continue; }
    }
    if (!cur) continue;
    const kv = line.match(/^\s+(\w+):\s*(.+)$/);
    if (!kv) continue;
    const [, k, vRaw] = kv;
    const v = vRaw.trim();
    if (k === "author") cur.author = unquote(v);
    else if (k === "year") cur.year = parseInt(v, 10) || undefined;
    else if (k === "rating") cur.rating = parseInt(v, 10) || undefined;
    else if (k === "themes") cur.themes = v.replace(/^\[|\]$/g, "").split(",").map((s) => unquote(s)).filter(Boolean);
    else if (k === "canonical") cur.canonical = v === "true";
  }
  flush();

  // Keep only groups that actually hold books (drops Daemon/Cross-reference prose).
  const out: Group[] = [...groups.entries()].filter(([, b]) => b.length > 0).map(([c, b]) => ({ category: c, books: b }));
  return { groups: out, lastUpdated };
}

/** The `## Books` H2 body of a unified TELOS.md (comments stripped, ends at the next H2). */
export function telosBooksSection(md: string): string {
  const lines = md.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const out: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      if (inside) break;
      inside = /^##\s+Books\b/i.test(line);
      continue;
    }
    if (inside) out.push(line);
  }
  return out.join("\n").trim();
}

type BooksResult = { count: number; lastUpdated: string | null; groups: Group[] };

export interface LibraryBook { title: string; authors: string[]; series?: string; seq?: string; cover?: string; url: string; when: string; dated: string }
export type Library = { updated: string; count: number; books: LibraryBook[] } | null;

/**
 * The reading-list provider this install names: `[books] reading_list_tool` in LIFEOS/USER/CONFIG/PULSE.user.toml, a
 * path to a module that exports `readingList()`, absolute or relative to the config root. Null when the file, the key
 * or a usable value is missing, which is every fresh install.
 */
export function readingListTool(configRoot: string = getClaudeDir()): string | null {
  let parsed: { books?: { reading_list_tool?: unknown } };
  try {
    parsed = Bun.TOML.parse(readFileSync(join(configRoot, "LIFEOS", "USER", "CONFIG", "PULSE.user.toml"), "utf8")) as typeof parsed;
  } catch {
    return null;
  }
  const p = parsed.books?.reading_list_tool;
  if (typeof p !== "string" || !p.trim()) return null;
  return isAbsolute(p) ? p : join(configRoot, p);
}

const isLibrary = (v: unknown): v is NonNullable<Library> =>
  !!v && typeof v === "object" && typeof (v as { updated?: unknown }).updated === "string" &&
  typeof (v as { count?: unknown }).count === "number" && Array.isArray((v as { books?: unknown }).books);

/** Every book read, from the one reading list; null (the empty state) when no provider is named or it has nothing. */
export async function readLibrary(tool: string | null = readingListTool()): Promise<Library> {
  if (!tool) return null;
  try {
    const mod = (await import(tool)) as { readingList?: () => unknown };
    const list = mod.readingList?.() ?? null;
    return isLibrary(list) ? list : null;
  } catch {
    return null;
  }
}

/** A file the release ships and the reader has not touched: its frontmatter still says `provenance: template`. */
const TEMPLATE_RE = /^---\r?\n(?:.*\r?\n)*?provenance:\s*template\s*\r?\n(?:.*\r?\n)*?---/;

/** The favourites sources in the order they are read; each loader answers null when its source is absent. */
function favouriteSources(userDir: string): Array<() => string | null> {
  const read = (...p: string[]): string | null => {
    try { return readFileSync(join(userDir, ...p), "utf8"); } catch { return null; }
  };
  return [
    () => read("BOOKS.md"),
    () => { const md = read("TELOS", "TELOS.md"); return md === null ? null : telosBooksSection(md) || null; },
    () => read("TELOS", "BOOKS.md"),
  ];
}

/**
 * Every title one source holds, the shipped "(sample)" rows included, for the never-set-up test; null when the source is
 * absent or is the untouched shipped template with no book in it. Pure.
 */
export function sourceRows(md: string | null): string[] | null {
  if (md === null) return null;
  const titles = parseBooks(md).groups.flatMap((g) => g.books.map((b) => b.title));
  if (titles.length === 0 && TEMPLATE_RE.test(md)) return null;
  return titles;
}

/** Groups without the shipped "(sample)" rows; a group left empty is dropped. Pure. */
function withoutPlaceholders(groups: Group[]): Group[] {
  return groups
    .map((g) => ({ category: g.category, books: g.books.filter((b) => !isSampleEntry(b.title)) }))
    .filter((g) => g.books.length > 0);
}

/** Resolve the books from the first source under `userDir` that holds any of the reader's own. */
export function readBooks(userDir: string): BooksResult {
  for (const load of favouriteSources(userDir)) {
    const md = load();
    if (!md) continue;
    const parsed = parseBooks(md);
    const groups = withoutPlaceholders(parsed.groups);
    const count = groups.reduce((n, g) => n + g.books.length, 0);
    if (count > 0) return { count, lastUpdated: parsed.lastUpdated, groups };
  }
  return { count: 0, lastUpdated: null, groups: [] };
}

/** True when no favourites source was ever set up: each is absent, the untouched template, or template rows only. */
export function favouritesNeverSetUp(userDir: string): boolean {
  return favouriteSources(userDir).every((load) => scaffoldOnly(sourceRows(load())));
}

export const FAVORITES_UNSET = "No favourite books are listed yet. Add the books that shaped you and they fill this shelf.";
export const LIBRARY_UNSET = "No reading list is connected yet. Name a reading-list provider in your Pulse settings and every book you have read appears here.";

/** The whole /api/books answer for one install: the favourites, the reading list, and each part never set up. */
export async function booksAnswer(userDir: string, tool: string | null): Promise<Record<string, unknown>> {
  const unavailable: Record<string, { reason: string }> = {};
  if (favouritesNeverSetUp(userDir)) unavailable.favorites = { reason: FAVORITES_UNSET };
  if (!tool) unavailable.library = { reason: LIBRARY_UNSET };
  return { ...readBooks(userDir), library: await readLibrary(tool), ...(Object.keys(unavailable).length ? { unavailable } : {}) };
}

function read(): BooksResult {
  return readBooks(USER_DIR);
}

export async function start(): Promise<void> {
  state.running = true;
  console.log(`[${MODULE_NAME}] started`);
}
export async function stop(): Promise<void> {
  state.running = false;
}
export function health(): { status: string; details?: Record<string, unknown> } {
  let count = 0;
  try { count = read().count; } catch { /* ignore */ }
  return { status: state.running ? "healthy" : "stopped", details: { books: count } };
}
export async function handleRequest(_req: Request, pathname: string): Promise<Response | null> {
  const sub = pathname.replace(/^\/api\/books/, "") || "/";
  if (sub === "/" || sub === "/list") return Response.json(await booksAnswer(USER_DIR, readingListTool()));
  if (sub === "/library") return Response.json(await readLibrary());
  if (sub === "/status" || sub === "/health") return Response.json(health());
  return null;
}
