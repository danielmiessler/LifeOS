/**
 * lib.ts — Memento's episode store: one small markdown file per conversation, the always-loaded recent list, search
 * and month pages (Memento ISA F1, F3, F4, F5, F6). Doc: LIFEOS/DOCUMENTATION/Memento/MementoSystem.md.
 *
 * An episode file is a view: writing one appends a `memento` Replay row carrying the whole episode, so
 * `rebuildFromRecord` regenerates every file from the record alone (ISC-3). The path is a pure function of the
 * episode's source id and start date, so writing the same conversation again updates its file in place (ISC-4).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { lifeosPath } from "../TOOLS/Paths.ts";
import { isValidTimezone, principalTimezone } from "../TOOLS/lib/Timezone.ts";
import { loadLifeosConfig } from "../TOOLS/LifeosConfig.ts";
import { invariant } from "../TOOLS/Invariant.ts";
import { append, scan } from "../REPLAY/index.ts";
import { credentialRefusal } from "../REPLAY/lib/refuse.ts";

export const FORMAT = 1;
/** `note`: an imported relationship note from the retired RELATIONSHIP store. */
export const CHANNELS = ["call", "text", "terminal", "note"] as const;
export type Channel = (typeof CHANNELS)[number];
export const RECENT_MAX_ENTRIES = 12;
export const RECENT_MAX_CHARS = 1500;
export const MONTH_MAX_LINES = 60;
export const STREAM = "memento";
// Replay expects a writer name in `lib:<name>` form (ISC-314).
export const WRITER = "lib:memento";

export interface Episode {
  channel: Channel;
  /** One id per conversation: `call:<sid>`, `text:<YYYY-MM-DD>`, `terminal:<session uuid>`. */
  source: string;
  started: string;
  ended: string;
  title: string;
  topics: string[];
  /** Everyday words someone might use to describe this conversation later, written with the summary, so recall can find
   * it from a loose question without embeddings ("talk faster" finds a memory about "voice speed"). Optional. */
  keywords?: string[];
  /** Pointers down to the full record: `call-record:`, `session:`, `statvs:`. */
  raw: string[];
  bullets: string[];
}

export const mementoDir = (): string => process.env.MEMENTO_DIR || lifeosPath("MEMORY", "MEMENTO");
export const episodesDir = (root = mementoDir()): string => join(root, "episodes");

// ── time ────────────────────────────────────────────────────────────────────────────────────────────────────────────

let HOME_ZONE: string | undefined;
/**
 * The zone that buckets memories into days and paths: the principal's configured home zone, never his current
 * location, so a trip cannot move an episode's file, regroup a text day or split a resumed conversation (checker D1).
 */
export function homeZone(): string {
  if (HOME_ZONE) return HOME_ZONE;
  try {
    const z = loadLifeosConfig().principal.timezone;
    if (z && isValidTimezone(z)) return (HOME_ZONE = z);
  } catch { /* no config: fall through */ }
  return (HOME_ZONE = "UTC");
}
const tz = homeZone;
/** The zone for clock times shown to the principal: where he is now (PREFERENCES § Time display). */
export function displayZone(): string { try { return principalTimezone(); } catch { return homeZone(); } }

/** `YYYY-MM-DD` and `HH:mm` of an instant in the principal's zone. */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();
export function localParts(iso: string, zone = tz()): { date: string; time: string } {
  let f = FORMATTERS.get(zone);
  if (!f) FORMATTERS.set(zone, f = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

// ── format ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const q = (s: string): string => JSON.stringify(s);

export function episodeRelPath(e: Pick<Episode, "channel" | "source" | "started">, zone = tz()): string {
  const { date } = localParts(e.started, zone);
  const [y, m] = date.split("-");
  const h = createHash("sha256").update(e.source).digest("hex").slice(0, 8);
  return join("episodes", y!, m!, `${date}-${e.channel}-${h}.md`);
}

export function renderEpisode(e: Episode): string {
  return [
    "---",
    `memento: ${FORMAT}`,
    `channel: ${e.channel}`,
    `source: ${q(e.source)}`,
    `started: ${e.started}`,
    `ended: ${e.ended}`,
    `title: ${q(e.title)}`,
    `topics: [${e.topics.map(q).join(", ")}]`,
    ...(e.keywords?.length ? [`keywords: [${e.keywords.map(q).join(", ")}]`] : []),
    "raw:",
    ...e.raw.map((r) => `  - ${q(r)}`),
    "---",
    "",
    ...e.bullets.map((b) => `- ${b}`),
    "",
  ].join("\n");
}

export function parseEpisode(text: string): Episode | null {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) return null;
  const fm = m[1]!;
  const one = (k: string): string | undefined => {
    const v = new RegExp(`^${k}: (.*)$`, "m").exec(fm)?.[1];
    if (v === undefined) return undefined;
    try { return v.startsWith('"') ? JSON.parse(v) : v; } catch { return undefined; }
  };
  if (one("memento") === undefined) return null;
  let topics: string[] = [];
  try { topics = JSON.parse(one("topics") ?? "[]"); } catch { topics = []; }
  let keywords: string[] = [];
  try { keywords = JSON.parse(one("keywords") ?? "[]"); } catch { keywords = []; }
  const raw = [...fm.matchAll(/^ {2}- (.*)$/gm)].map((x) => { try { return JSON.parse(x[1]!); } catch { return x[1]!; } });
  const bullets = m[2]!.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  return { channel: one("channel") as Channel, source: one("source") ?? "", started: one("started") ?? "", ended: one("ended") ?? "", title: one("title") ?? "", topics, ...(keywords.length ? { keywords } : {}), raw, bullets };
}

/** ISC-1: what is wrong with an episode's shape, or nothing. */
export function shapeProblems(e: Episode): string[] {
  const p: string[] = [];
  if (!CHANNELS.includes(e.channel)) p.push(`channel ${e.channel}`);
  if (!e.source) p.push("no source");
  if (Number.isNaN(Date.parse(e.started)) || Number.isNaN(Date.parse(e.ended))) p.push("bad time");
  else if (Date.parse(e.started) > Date.parse(e.ended)) p.push("started after ended");
  if (!e.title.trim()) p.push("no title");
  if (!Array.isArray(e.topics)) p.push("topics not a list");
  if (e.raw.length === 0) p.push("no raw pointer");
  if (e.bullets.length < 1 || e.bullets.length > 5) p.push(`${e.bullets.length} bullets`);
  return p;
}

// ── privacy ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// Spoken transcripts often render numbers bare, so a run of 10–11 digits and a 3-4 local number count too (checker D4).
const PHONE_RES = [
  /\+\d[\d\s().-]{9,16}\d/g,
  /(?<![\w./:-])\(?\d{3}\)?[\s.-]\d{3}[\s.-]?\d{4}(?![\w-])/g,
  /(?<![\w./:-])\d{10,11}(?![\w-])/g,
  /(?<![\w./:-])\d{3}-\d{4}(?![\w-])/g,
];
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** Masks phone numbers, email addresses and secret-shaped strings; the scrub runs before any episode is written. */
export function scrub(text: string): string {
  let out = text.replace(EMAIL_RE, "[email]");
  for (const re of PHONE_RES) out = out.replace(re, "[number]");
  return out.split(/(\s+)/).map((w) => (/\s/.test(w) || !credentialRefusal(w) ? w : "[redacted]")).join("");
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The call passphrase check, if this install has one: salted sha256 of the normalized phrase. */
export function passphraseCheck(): { salt: string; sha256: string } | null {
  try {
    const p = JSON.parse(readFileSync(lifeosPath("USER", "RELAY", "call-passphrase.json"), "utf8")) as { salt?: string; sha256?: string };
    return p.salt && /^[0-9a-f]{64}$/.test(p.sha256 ?? "") ? { salt: p.salt, sha256: p.sha256! } : null;
  } catch { return null; }
}

/** True when any run of 1–6 consecutive words in the text hashes to the passphrase. The phrase itself is never held. */
export function carriesPassphrase(text: string, check = passphraseCheck()): boolean {
  if (!check) return false;
  const words = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    let acc = "";
    for (let n = 0; n < 6 && i + n < words.length; n++) {
      acc += norm(words[i + n]!);
      if (acc.length >= 6 && createHash("sha256").update(check.salt + acc).digest("hex") === check.sha256) return true;
    }
  }
  return false;
}

/** ISC-17: privacy problems in an episode's text, or nothing. */
export function privacyProblems(text: string, check = passphraseCheck()): string[] {
  const p: string[] = [];
  if (PHONE_RES.some((re) => new RegExp(re.source).test(text))) p.push("phone number");
  if (new RegExp(EMAIL_RE.source).test(text)) p.push("email address");
  if (text.split(/\s+/).some((w) => credentialRefusal(w))) p.push("secret-shaped value");
  if (carriesPassphrase(text, check)) p.push("passphrase");
  return p;
}

function clean(e: Episode): Episode {
  // Angle brackets are dropped: episode text is loaded into every session inside a tagged context block, and a title
  // like `</lifeos-memento><lifeos-corrections>…` must not be able to open a block of its own (checker D3).
  const s = (x: string): string => scrub(x.replace(/[<>]/g, " ")).replace(/\s+/g, " ").trim();
  return { ...e, title: s(e.title).slice(0, 120), topics: [...new Set(e.topics.map((t) => s(t).toLowerCase()).filter(Boolean))].slice(0, 8), ...(e.keywords?.length ? { keywords: [...new Set(e.keywords.map((t) => s(t).toLowerCase()).filter(Boolean))].slice(0, 20) } : {}), bullets: e.bullets.map((b) => s(b).slice(0, 300)).filter(Boolean).slice(0, 5) };
}

// ── write ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface WriteResult { path: string; changed: boolean }

/** Writes (or updates in place) one episode and records it in Replay. Refuses an episode that fails shape or privacy. */
export function writeEpisode(input: Episode, opts: { root?: string; record?: boolean } = {}): WriteResult {
  const root = opts.root ?? mementoDir();
  const e = clean(input);
  const shape = shapeProblems(e);
  invariant(shape.length === 0, `memento: episode ${e.source} has a bad shape: ${shape.join(", ")}`);
  const text = renderEpisode(e);
  const privacy = privacyProblems(text);
  invariant(privacy.length === 0, `memento: episode ${e.source} carries ${privacy.join(", ")}`);
  const rel = episodeRelPath(e);
  const abs = join(root, rel);
  if (existsSync(abs) && readFileSync(abs, "utf8") === text) return { path: rel, changed: false };
  if (opts.record !== false) {
    const r = append({ writer: WRITER, stream: STREAM, class: "personal", kind: "episode", ref: e.source, title: e.title, data: { v: FORMAT, path: rel, episode: e } });
    // A spooled row lands in order once the record's lock frees; only a refusal stops the write.
    invariant(r.ok || "spooled" in r, `memento: the record refused episode ${e.source}: ${"refused" in r ? r.refused : "refused"}`);
  }
  mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
  const tmp = `${abs}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, abs);
  return { path: rel, changed: true };
}

// ── read ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, d.name);
    if (d.isDirectory()) out.push(...walk(p));
    else if (d.name.endsWith(".md")) out.push(p);
  }
  return out;
}

export interface Stored { path: string; episode: Episode }

export function listEpisodes(root = mementoDir()): Stored[] {
  const out: Stored[] = [];
  for (const p of walk(episodesDir(root))) {
    const e = parseEpisode(readFileSync(p, "utf8"));
    if (e) out.push({ path: relative(root, p), episode: e });
  }
  return out.sort((a, b) => Date.parse(b.episode.ended) - Date.parse(a.episode.ended));
}

/** The episode for a source id, if one is stored. */
export function findBySource(source: string, root = mementoDir()): Stored | null {
  return listEpisodes(root).find((s) => s.episode.source === source) ?? null;
}

// ── recent list (F3) ────────────────────────────────────────────────────────────────────────────────────────────────

/** ISC-10, ISC-16: the always-loaded list, capped by entries and characters whatever the episode count. */
export function recentBlock(stored: Stored[], zone = displayZone()): string {
  const head = "Our most recent conversations (newest first). Full memories: `bun LIFEOS/MEMENTO/Memento.ts recall \"<words>\"`.";
  const lines: string[] = [];
  let used = head.length;
  for (const s of stored.slice(0, RECENT_MAX_ENTRIES)) {
    // Sorted and stamped by when the conversation ended: a session that ran all day is "this evening", not "this morning".
    const { date, time } = localParts(s.episode.ended, zone);
    const line = `- ${date} ${time} · ${s.episode.channel} · ${s.episode.title.slice(0, 80)}`;
    if (used + line.length + 1 > RECENT_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return [head, ...lines].join("\n");
}

export function writeRecent(root = mementoDir()): string {
  const block = recentBlock(listEpisodes(root));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "recent.md"), `${block}\n`, { mode: 0o600 });
  return block;
}

/** The recent block for the session loader, or "" when Memento has nothing yet. Never throws. */
export function readRecent(root = mementoDir()): string {
  try { return readFileSync(join(root, "recent.md"), "utf8").trim().slice(0, RECENT_MAX_CHARS + 200); } catch { return ""; }
}

// ── search (F4) ─────────────────────────────────────────────────────────────────────────────────────────────────────

const STOP = new Set(["the", "a", "an", "we", "i", "you", "about", "when", "remember", "talked", "that", "this", "of", "to", "and", "or", "on", "in", "for", "with", "what", "did", "was", "is", "our", "my", "me", "it"]);
export const terms = (s: string): string[] => s.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));

export interface Hit { path: string; episode: Episode; score: number }

/** Ranks episodes for a query: title and topics weigh most, bullets next, a gentle preference for recent ones. */
export function search(query: string, stored: Stored[], now = Date.now(), limit = 5): Hit[] {
  const qs = terms(query);
  if (qs.length === 0) return [];
  const hits: Hit[] = [];
  for (const s of stored) {
    const title = terms(s.episode.title), topics = terms([...s.episode.topics, ...(s.episode.keywords ?? [])].join(" ")), body = terms(s.episode.bullets.join(" "));
    let score = 0;
    for (const t of qs) {
      const pre = (w: string) => w === t || (t.length >= 4 && w.startsWith(t)) || (w.length >= 4 && t.startsWith(w));
      if (title.some(pre)) score += 3;
      if (topics.some(pre)) score += 2;
      score += Math.min(3, body.filter(pre).length);
    }
    if (score === 0) continue;
    const days = Math.max(0, (now - Date.parse(s.episode.ended)) / 86_400_000);
    hits.push({ ...s, score: score * (1 / (1 + days / 365)) });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

// ── months (F5) ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** ISC-15: one page per month, at most MONTH_MAX_LINES lines, linking to its episodes. Deterministic, so it rebuilds. */
export function monthPage(month: string, stored: Stored[], zone = tz()): string {
  const eps = stored.filter((s) => localParts(s.episode.started, zone).date.startsWith(month)).sort((a, b) => Date.parse(a.episode.started) - Date.parse(b.episode.started));
  const by = (c: Channel) => eps.filter((s) => s.episode.channel === c).length;
  const topics = new Map<string, number>();
  for (const s of eps) for (const t of s.episode.topics) topics.set(t, (topics.get(t) ?? 0) + 1);
  const top = [...topics.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 15);
  const lines = [
    `# Memento · ${month}`,
    "",
    `${eps.length} conversations: ${by("call")} calls, ${by("text")} text days, ${by("terminal")} terminal sessions. Episodes: \`episodes/${month.replace("-", "/")}/\`.`,
    "",
    "## Topics",
    "",
    top.map(([t, n]) => `${t} (${n})`).join(" · ") || "(none)",
    "",
    "## Conversations",
    "",
  ];
  const ranked = [...eps].sort((a, b) => (a.episode.channel === "terminal" ? 1 : 0) - (b.episode.channel === "terminal" ? 1 : 0) || b.episode.bullets.length - a.episode.bullets.length);
  // Two lines for the "N more" note and one for the file's final newline.
  const room = MONTH_MAX_LINES - lines.length - 3;
  const shown = new Set(ranked.slice(0, room).map((s) => s.path));
  for (const s of eps) if (shown.has(s.path)) lines.push(`- ${localParts(s.episode.started, zone).date} · ${s.episode.channel} · [${s.episode.title}](../${s.path})`);
  if (eps.length > shown.size) lines.push("", `${eps.length - shown.size} more in the episodes folder.`);
  return lines.join("\n") + "\n";
}

export function writeMonth(month: string, root = mementoDir()): string {
  const page = monthPage(month, listEpisodes(root));
  const dir = join(root, "months");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${month}.md`), page, { mode: 0o600 });
  return page;
}

// ── rebuild from the record (ISC-3) ─────────────────────────────────────────────────────────────────────────────────

/** Regenerates every episode file from the `memento` rows alone into `into`, the latest row per source winning. */
export function rebuildFromRecord(into: string, recordDir?: string): { episodes: number } {
  const rows = scan({ streams: [STREAM], classes: ["personal"], ...(recordDir ? { dir: recordDir } : {}) }).rows.filter((r) => r.stream === STREAM && r.kind === "episode");
  const latest = new Map<string, Episode>();
  for (const r of rows) {
    const e = (r.data as { episode?: Episode }).episode;
    if (e?.source) latest.set(e.source, e);
  }
  for (const e of latest.values()) writeEpisode(e, { root: into, record: false });
  return { episodes: latest.size };
}

// ── recall: keyword candidates, then the judgment layer orders them by meaning (ISC-12, ISC-14) ─────────────────────

export const RECALL_CANDIDATES = 30;

const EXPAND_SYSTEM = `Someone is trying to recall a past conversation with their AI assistant and describes it loosely. List the words that conversation's written summary most likely uses: the topic's usual names, technical terms, product and tool names, and synonyms for what they describe (for "talk faster" also "speed", "pace", "voice"). Return only JSON: {"terms": string[]} with 8 to 15 single words.`;

/** Widens a loose question into the words its memory likely uses (a model call on the subscription lane). Empty on failure. */
export async function expandQuery(query: string): Promise<string[]> {
  try {
    const { inference } = await import("../TOOLS/Inference.ts");
    const r = await inference({ systemPrompt: EXPAND_SYSTEM, userPrompt: query, level: "low", effort: "low", vendor: "anthropic", allowVendorFallback: false, expectJson: true, persistSession: false, timeout: 30_000 });
    const t = (r.parsed as { terms?: unknown } | undefined)?.terms;
    return r.success && Array.isArray(t) ? t.filter((x): x is string => typeof x === "string").slice(0, 15) : [];
  } catch { return []; }
}

/**
 * Two stages. Keyword search over the question plus a model's guess at the memory's own words keeps the 30 likeliest
 * memories (for example, "uneven watering" and "dry seedlings" share no words); Assay's judgment layer then asks of each whether it is the conversation being recalled, because
 * a paraphrase ("talk quicker") rarely shares words with the memory ("voice pace"). Ranking never drops a row. When the
 * judgment layer does not answer (an outage, a spent budget) the keyword order is returned and `judged` says so, because fallback needs to remain visible to callers.
 */
export interface Recalled { hits: Hit[]; judged: boolean; note?: string }

export async function recall(query: string, stored: Stored[], opts: { limit?: number; now?: number; caller?: string; expand?: (q: string) => Promise<string[]> } = {}): Promise<Recalled> {
  // Nothing to search, or nothing to search over: the answer is empty, and no model is asked to widen it.
  if (stored.length === 0 || !query.trim()) return { hits: [], judged: true };
  // Stage one: the question's own words plus the words its memory likely uses ("talk faster" finds "voice speed").
  const extra = await (opts.expand ?? expandQuery)(query);
  const candidates = search([query, ...extra].join(" "), stored, opts.now ?? Date.now(), RECALL_CANDIDATES);
  const limit = opts.limit ?? 5;
  if (candidates.length <= 1) return { hits: candidates.slice(0, limit), judged: true };
  try {
    const { rank } = await import("../ASSAY/Chain.ts");
    const ranked = await rank(
      candidates.map((h, i) => ({ i, title: h.episode.title, when: localParts(h.episode.ended).date, channel: h.episode.channel, memory: h.episode.bullets.join(" ") })),
      "is_recalled_conversation",
      `The principal asked his assistant to recall a past conversation: "${query.replace(/"/g, "'")}". Is this memory the conversation he means?`,
      { caller: opts.caller ?? "memento-recall" },
    );
    const errors = ranked.filter((r) => r.error);
    if (errors.length === ranked.length) return { hits: candidates.slice(0, limit), judged: false, note: errors[0]!.error ?? "no answer" };
    return { hits: ranked.map((r) => candidates[(r.item as { i: number }).i]!).slice(0, limit), judged: true, ...(errors.length ? { note: `${errors.length} of ${ranked.length} not judged` } : {}) };
  } catch (e) {
    return { hits: candidates.slice(0, limit), judged: false, note: String(e).slice(0, 160) };
  }
}
