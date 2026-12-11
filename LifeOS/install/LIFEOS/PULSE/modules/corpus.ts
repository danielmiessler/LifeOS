/**
 * Corpus module — feeds the Pulse CORPUS page: the principal's published body of work (blog, newsletter,
 * videos, X, LinkedIn, podcasts, articles) as indexed by the Corpus Worker.
 *
 * Zero data in this file. Endpoint and credentials resolve through the private Corpus skill client, which
 * reads its Config.md and the private .env. The theme words the page counts are the reader's own, one per line in
 * a Themes.md beside that Config.md. On an install without that client, config or list the module answers
 * `configured: false` with a plain-words `reason` (and never an `error`), and the page renders its setup guide.
 */
// release-allow: private-skill-names (the client loader existsSync-guards the private client and config before any import)
/**
 * Routes (all under /api/corpus):
 *   GET  /api/corpus          → { configured, host, status, fetchedAt } (status cached 60 s)
 *   POST /api/corpus/search   → { query, source?, limit? } → ranked, dated, linked excerpts
 *   GET  /api/corpus/mentions → { configured, fetchedAt, countDefinition, terms[] }: per theme word, how many documents in
 *                                the whole record mention it and when (cached 6 h; Pulse ISA F44, ISC-876)
 *   GET  /api/corpus/status   → module health
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getClaudeDir } from "../../TOOLS/Paths";

const MODULE = "corpus";
const CACHE_MS = 60_000;
const SOURCES = new Set(["blog", "newsletter", "video", "tweet", "linkedin", "podcast", "article"]);
const root = () => getClaudeDir();
const clientDir = () => join(root(), "skills", "_CORPUS");
const settingsDir = () => join(root(), "LIFEOS", "USER", "CUSTOMIZATIONS", "SKILLS", "_CORPUS");
const configFile = () => join(settingsDir(), "Config.md");
const themesFile = () => join(settingsDir(), "Themes.md");

const NOT_INSTALLED = "The Corpus service is not part of this install.";
const NOT_CONFIGURED = "Corpus has no service address yet, so there is nothing to read.";

type Mentions = { total_mentions?: number; total_occurrences?: number; count_definition?: string; partial?: boolean; error?: string; mentions?: Array<{ date?: string }> };
type Client = { api: { status(): Promise<any>; findPost(o: { query: string; limit?: number; source?: string }): Promise<any>; searchMentions(term: string): Promise<Mentions> }; endpoint(): string };
const state: {
  running: boolean; startedAt: Date | null; cache: { body: unknown; expiresAt: number } | null; client: Client | null | undefined;
  themes: { body: unknown; expiresAt: number } | null; themesInFlight: Promise<unknown> | null;
} = { running: false, startedAt: null, cache: null, client: undefined, themes: null, themesInFlight: null };

/**
 * The theme words the Corpus page counts (ISC-876): the reader's own list, one word or phrase per line (a leading dash and
 * "#" comment lines are allowed). The Worker's /mentions counts literal, case-folded substrings, including inside longer
 * words, so only whole words of four letters or more are kept: a short word ("ai") would match inside ordinary words
 * ("said", "maintain"), so it is asked as a longer phrase. At most 24 words are counted, each once. Pure.
 */
export const MAX_THEMES = 24;
export function parseThemeTerms(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.replace(/^\s*(?:[-*]\s+)?/, "").trim().toLowerCase();
    if (!t || t.startsWith("#") || !t.split(/\s+/).every((w) => /^[a-z]{4,}$/.test(w))) continue;
    const term = t.split(/\s+/).join(" ");
    if (!out.includes(term)) out.push(term);
    if (out.length === MAX_THEMES) break;
  }
  return out;
}
/** The reader's theme words; empty when no list was written. */
function themeTerms(): string[] {
  try { return parseThemeTerms(readFileSync(themesFile(), "utf8")); } catch { return []; }
}
/** A full set of counts is kept 6 h, so a page view never fans out to the Worker; a set with a failed word is kept 10 min. */
const THEMES_MS = 6 * 3_600_000;
const THEMES_RETRY_MS = 10 * 60_000;
const YEAR_MS = 365.25 * 86_400_000;

export interface ThemeCount {
  term: string; documents: number; occurrences: number; partial: boolean; undated: number;
  first: string | null; latest: string | null; lastYear: number; years: Array<{ year: number; n: number }>; error: string | null;
}

/** One /mentions answer as the page's counts: the documents, when the first and latest were published, the last 12 months, and documents per year. Pure. */
export function summarizeMentions(term: string, r: Mentions, now: number): ThemeCount {
  const empty: ThemeCount = { term, documents: 0, occurrences: 0, partial: false, undated: 0, first: null, latest: null, lastYear: 0, years: [], error: null };
  if (!r || typeof r !== "object") return { ...empty, error: "The corpus answered with nothing readable." };
  if (typeof r.error === "string" && r.error) return { ...empty, error: r.error };
  if (typeof r.total_mentions !== "number" || !Array.isArray(r.mentions)) return { ...empty, error: "The corpus answered without a count." };
  const times = r.mentions.map((m) => Date.parse(typeof m?.date === "string" ? m.date : "")).filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  const byYear = new Map<number, number>();
  for (const t of times) { const y = new Date(t).getUTCFullYear(); byYear.set(y, (byYear.get(y) ?? 0) + 1); }
  return {
    term, documents: r.total_mentions, occurrences: typeof r.total_occurrences === "number" ? r.total_occurrences : 0, partial: r.partial === true,
    undated: Math.max(0, r.mentions.length - times.length),
    first: times.length ? new Date(times[0]!).toISOString() : null, latest: times.length ? new Date(times.at(-1)!).toISOString() : null,
    lastYear: times.filter((t) => t >= now - YEAR_MS).length,
    years: [...byYear].map(([year, n]) => ({ year, n })).sort((a, b) => a.year - b.year), error: null,
  };
}

/** Every theme word counted, two at a time, each retried once after 1.5 s (the Worker answers 503 under load); cached, and one count in flight at once however many pages ask. */
async function themes(): Promise<unknown> {
  if (state.themes && state.themes.expiresAt > Date.now()) return state.themes.body;
  if (state.themesInFlight) return state.themesInFlight;
  const run = (async () => {
    const c = await client();
    if (!c) return { configured: false, reason: setupReason() };
    const terms = themeTerms();
    if (!terms.length) return { configured: true, fetchedAt: new Date().toISOString(), countDefinition: "", terms: [], reason: "No theme words are listed yet, so there is nothing to count." };
    const out: ThemeCount[] = new Array(terms.length);
    let definition = "";
    let next = 0;
    const worker = async () => {
      while (next < terms.length) {
        const i = next++;
        const term = terms[i]!;
        let r: Mentions;
        const ask = async (): Promise<Mentions> => { try { return await c.api.searchMentions(term); } catch (error) { return { error: String(error) }; } };
        r = await ask();
        if (r?.error) { await new Promise((res) => setTimeout(res, 1500)); r = await ask(); }
        if (!definition && typeof r?.count_definition === "string") definition = r.count_definition;
        out[i] = summarizeMentions(term, r, Date.now());
      }
    };
    await Promise.all([worker(), worker()]);
    const failed = out.filter((t) => t.error).length;
    const body = { configured: true, fetchedAt: new Date().toISOString(), countDefinition: definition, terms: out };
    if (failed < out.length) state.themes = { body, expiresAt: Date.now() + (failed ? THEMES_RETRY_MS : THEMES_MS) };
    return body;
  })();
  state.themesInFlight = run;
  try { return await run; } finally { state.themesInFlight = null; }
}

/** Why there is no client: the service is not installed, or it is installed and has no address yet. */
function setupReason(): string {
  return existsSync(join(clientDir(), "index.ts")) ? NOT_CONFIGURED : NOT_INSTALLED;
}

/** The private client, or null when this install has none (a public release, or Corpus never set up). */
async function client(): Promise<Client | null> {
  if (state.client !== undefined) return state.client;
  if (!existsSync(join(clientDir(), "index.ts")) || !existsSync(configFile())) return (state.client = null);
  try {
    const [index, config] = await Promise.all([import(join(clientDir(), "index.ts")), import(join(clientDir(), "config.ts"))]);
    config.endpoint(); // throws when Config.md carries no endpoint
    return (state.client = { api: new index.CorpusAPI(), endpoint: config.endpoint });
  } catch {
    return (state.client = null);
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function start(): Promise<void> {
  state.running = true;
  state.startedAt = new Date();
  console.log(`[${MODULE}] Starting`);
}
export async function stop(): Promise<void> { state.running = false; }
export function health() {
  return { module: MODULE, running: state.running, startedAt: state.startedAt?.toISOString() ?? null, configured: state.client ? true : state.client === null ? false : null };
}

async function overview() {
  if (state.cache && state.cache.expiresAt > Date.now()) return state.cache.body;
  const c = await client();
  if (!c) return { configured: false, reason: setupReason() };
  const status = await c.api.status();
  const body = { configured: true, host: new URL(c.endpoint()).host, fetchedAt: new Date().toISOString(), ...(status.error ? { error: status.error } : { status }) };
  if (!status.error) state.cache = { body, expiresAt: Date.now() + CACHE_MS };
  return body;
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (pathname === "/api/corpus/status" && req.method === "GET") return json(health());
  if (pathname === "/api/corpus" && req.method === "GET") return json(await overview());
  if (pathname === "/api/corpus/mentions" && req.method === "GET") return json(await themes());
  if (pathname === "/api/corpus/search" && req.method === "POST") {
    const c = await client();
    if (!c) return json({ configured: false, reason: setupReason(), results: [] });
    let body: any;
    try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const query = typeof body?.query === "string" ? body.query.trim() : "";
    if (!query || query.length > 500) return json({ error: "A query of 1 to 500 characters is required" }, 400);
    const source = typeof body?.source === "string" && SOURCES.has(body.source) ? body.source : undefined;
    const limit = Number.isInteger(body?.limit) ? Math.min(Math.max(body.limit, 1), 25) : 10;
    return json(await c.api.findPost({ query, limit, source }));
  }
  return null;
}
