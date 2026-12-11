/**
 * Items — the Loop's whole-picture comparison (LoopSystem.md § The whole-picture comparison; ISA F9).
 *
 * Every hand-written item in TELOS.md's Ideal State, plus every IDEAL_STATE row whose CURRENT_STATE twin records no
 * status rows, judged against everything the current state records: have, partial, missing or unknown, with the
 * current-state lines behind the verdict (kept only when they appear word for word) and a short gap line.
 *
 * The judge is Assay's text judge (`namedJudge`, Sonnet), one call per domain, all domains in parallel. Workers AI's
 * engines were tried first and were too small: one choice over the whole current state judged an item the current
 * state plainly met (a synthetic example: "runs 5 km under 30 minutes") as only partial, and the extractor returned
 * word fragments for most items.
 *
 * Verdicts are cached by the bytes they judged (question version, domain, item, current state), so a rerun with
 * nothing changed makes no judge call. Each run writes one counts-only Replay row: per-domain counts and the overall
 * score, never item text or evidence (ISA Constraints: no health, money or want text in an event body).
 *
 * Moved here from skills/Telos/Tools/StateDelta.ts on 2026-11-03, which now only renders it.
 *
 * @version 0.0.1.0
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EventInput } from "../REPLAY/lib/event";
import { allRows, type Row } from "../IDEALSTATE/Rows";
import { guarded, realWriter, type Writer } from "./Tick";

const LIFEOS = join(import.meta.dir, "..");
const TELOS = join(LIFEOS, "USER", "TELOS");
const CACHE_FILE = join(LIFEOS, "MEMORY", "STATE", "loop", "items-verdicts.json");
/** Where the cache lived before the move; adopted once so the move costs no judge calls. */
const OLD_CACHE_FILE = join(LIFEOS, "MEMORY", "STATE", "state-delta", "verdicts.json");

export type Verdict = "have" | "partial" | "missing" | "unknown" | "unjudged";
export interface Item {
  domain: string; ideal: string; verdict: Verdict; evidence: string | null; gap: string | null; cached: boolean;
  /** The judge gave a verdict but none of its quotes held up word for word, so the item counts as unknown (ISC-54.3). */
  rejected?: boolean;
}
export type Counts = { have: number; partial: number; missing: number; unknown: number; unjudged: number };
export interface Domain extends Counts {
  name: string; items: Item[]; pct: number | null;
  /** Status rows the domain's CURRENT_STATE file already records against its IDEAL_STATE rows, when it has them. */
  tracked: { have: number; partial: number; missing: number } | null;
}
export interface ItemsResult {
  now: string; currentStateUpdated: string | null; idealStateUpdated: string | null;
  domains: Domain[];
  totals: Counts & { items: number; pct: number | null };
  /** Judge calls this run made (one per domain that held an uncached item). */
  calls: number;
  written: boolean;
  problems: string[];
}
/** One judge call: a prompt in, the reply text out. */
export type Judge = (prompt: string) => Promise<{ ok: boolean; text: string; error?: string }>;

// ── parsing ──────────────────────────────────────────────────────────────────

/** The body of one `## <title…>` section of TELOS.md, up to the next H2. */
export function section(md: string, title: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${title}`));
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

/**
 * The hand-written ideal items: every non-empty line under an H3. The machine-owned AUTOMATED regions are skipped
 * from BEGIN to END and reading resumes after them (ISC-53.3), and lines that are not ideals are skipped: code fences
 * and what they hold, table rows, HTML comments (one line or several), rules and fully parenthesized notes (ISC-53.4).
 * An H2 or a rule after the last H3 ends the domain, so a trailing note never joins the last domain.
 */
export function idealItems(idealSection: string): Array<{ domain: string; ideal: string }> {
  const out: Array<{ domain: string; ideal: string }> = [];
  let domain: string | null = null;
  let inRegion = false, inFence = false, inComment = false;
  for (const raw of idealSection.split("\n")) {
    const line = raw.trim();
    if (inRegion) { if (line.startsWith("<!-- AUTOMATED:END")) inRegion = false; continue; }
    if (line.startsWith("<!-- AUTOMATED:BEGIN")) { inRegion = true; continue; }
    if (line.startsWith("```")) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (inComment) { if (line.includes("-->")) inComment = false; continue; }
    if (line.startsWith("<!--")) { if (!line.includes("-->")) inComment = true; continue; }
    const h = line.match(/^###\s+(.+?)\s*(?:\(.*\))?\s*$/);
    if (h) { domain = h[1]!.trim(); continue; }
    if (line === "---" || /^#{1,2}\s/.test(line)) { domain = null; continue; }
    if (!domain || !line || line.startsWith("#") || line.startsWith("|") || /^\(.*\)$/.test(line)) continue;
    out.push({ domain, ideal: line.replace(/^[-*]\s+/, "") });
  }
  return out;
}

const updatedOf = (s: string) => s.match(/<!--\s*updated:\s*(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;

/** Everything the current state records, as one text: TELOS.md's Current State section, then each CURRENT_STATE file. */
export function currentEvidence(currentSection: string, files: Array<{ name: string; body: string }>): string {
  const clean = (s: string) => s.split("\n").filter((l) => !/^\s*<!--.*-->\s*$/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const parts = [`# TELOS.md — Current State\n\n${clean(currentSection)}`];
  for (const f of files) parts.push(`# CURRENT_STATE/${f.name}\n\n${clean(f.body.replace(/^---\n[\s\S]*?\n---\n/, ""))}`);
  return parts.join("\n\n");
}

export interface StatusRow { label: string; status: "have" | "partial" | "missing" }
/** `- **Label:** text — status: x` or `- **name: "X"** | status: x`, anchored at line end so the template line
 *  `status: have | partial | missing` never counts. */
const STATUS_RE = /^\s*-\s+(.+?)\s+(?:—|\|)\s+status:\s*(have|partial|missing)\s*$/;
export function statusRows(md: string): StatusRow[] {
  const out: StatusRow[] = [];
  for (const line of md.split("\n")) {
    const m = line.match(STATUS_RE);
    if (m) out.push({ label: labelOf(m[1]!), status: m[2] as StatusRow["status"] });
  }
  return out;
}

/** `**Label:** rest` → "Label"; else the first few words. */
export function labelOf(text: string): string {
  const m = text.match(/\*\*(.+?):?\*\*/);
  return (m ? m[1]! : text.split(/\s+/).slice(0, 4).join(" "))
    .replace(/:$/, "").replace(/^name:\s*/, "").replace(/^"(.*)"$/, "$1").trim();
}

/** An IDEAL_STATE row's ideal in words: `**Label:** value — type: … — id: …` → "Label: value". */
export function rowIdeal(text: string): string {
  return text.replace(/\s+—\s+(type|id|measure|pursuit):.*$/, "").replace(/\*\*(.+?)\*\*/g, "$1").trim();
}

/** IDEAL_STATE file → the TELOS.md domain it belongs to. Files not listed take their own name. */
const DOMAIN_OF: Record<string, string> = {
  "HEALTH.md": "Health", "MONEY.md": "Finances", "CREATIVE.md": "Creative", "INFRASTRUCTURE.md": "Digital Assistant",
  "FREEDOM.md": "Freedom", "RHYTHMS.md": "Rhythms", "RELATIONSHIPS.md": "Lifestyle",
};
/** CURRENT_STATE names that differ from the IDEAL_STATE file (UpdateLifeosState.ts § DIMENSIONS). */
const CURRENT_ALIASES: Record<string, string[]> = { "MONEY.md": ["FINANCIAL.md"], "RELATIONSHIPS.md": ["SOCIAL.md"] };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * IDEAL_STATE rows hold ideals TELOS.md never states (Freedom, Rhythms, much of Money and Creative). A file whose
 * current-state twin already records a status per row is not judged again: its recorded counts go on the domain.
 */
export function rowItems(rows: Row[], currentDir: string): { extra: Array<{ domain: string; ideal: string }>; tracked: Map<string, Domain["tracked"] & {}> } {
  const tracked = new Map<string, { have: number; partial: number; missing: number }>();
  const extra: Array<{ domain: string; ideal: string }> = [];
  for (const file of [...new Set(rows.map((r) => r.file))]) {
    const domain = DOMAIN_OF[file] ?? cap(file.replace(/\.md$/, "").toLowerCase());
    const cur = [...(CURRENT_ALIASES[file] ?? []), file].map((n) => join(currentDir, n)).find((p) => existsSync(p));
    const srows = cur ? statusRows(readFileSync(cur, "utf8")) : [];
    if (srows.length) {
      const n = (s: StatusRow["status"]) => srows.filter((x) => x.status === s).length;
      tracked.set(domain, { have: n("have"), partial: n("partial"), missing: n("missing") });
      continue;
    }
    for (const r of rows.filter((x) => x.file === file && (x.type === "target" || x.type === "north_star"))) {
      const ideal = rowIdeal(r.text);
      if (/\bTBD\b/i.test(ideal)) continue; // not written yet, so there is nothing to compare
      extra.push({ domain, ideal });
    }
  }
  return { extra, tracked };
}

/**
 * How far the record shows the principal toward the ideal: (have + ½ partial) over every item, so an item the current
 * state says nothing about counts as not yet shown. Scoring only judged items made a domain read 100% from one item of
 * ten (2026-11-03). Null when no item has any evidence, so a domain is never scored from nothing.
 */
export function score(c: { have: number; partial: number; missing: number; unknown?: number; unjudged?: number }): number | null {
  if (c.have + c.partial + c.missing === 0) return null;
  const n = c.have + c.partial + c.missing + (c.unknown ?? 0) + (c.unjudged ?? 0);
  return Math.round(((c.have + 0.5 * c.partial) / n) * 100);
}

// ── judgment ─────────────────────────────────────────────────────────────────

export const QUESTION_VERSION = "2026-11-03.3";
export const JUDGE = "sonnet";
const VERDICTS = ["have", "partial", "missing", "unknown"] as const;

export function domainPrompt(domain: string, ideals: string[], evidence: string): string {
  return [
    `Below are the items from the principal's written IDEAL STATE in the domain "${domain}", numbered, and then everything his CURRENT STATE records.`,
    "For each item, decide how far the recorded current state already meets it:",
    "- have: met. A number at or past the ideal's number (lower or higher, whichever the ideal asks for), or the described thing is already true.",
    "- partial: real progress, or part of it is true, but not met.",
    "- missing: not true yet with no meaningful progress, or the current state shows the opposite.",
    "- unknown: the current state does not speak to it.",
    "Judge only from the CURRENT STATE text, never from general knowledge. For every verdict except unknown, quote one to three lines from CURRENT STATE word for word as evidence: exact substrings, no paraphrase, no ellipses.",
    'Also give "gap": at most 14 plain words on what stands between now and the ideal (empty for have).',
    'Reply with JSON only: {"items":[{"n":1,"verdict":"have|partial|missing|unknown","evidence":["..."],"gap":"..."}]}',
    "",
    `IDEAL STATE — ${domain}:`,
    ...ideals.map((t, i) => `${i + 1}. ${t}`),
    "",
    "CURRENT STATE:",
    evidence,
  ].join("\n");
}

/** A quote as shown: emphasis and a leading bullet marker dropped. */
export const cleanQuote = (q: string) => q.replace(/\*\*/g, "").replace(/^\s*[-*]\s+/, "").trim();
/** Markdown emphasis, code ticks and spacing removed; case kept. */
const flat = (s: string) => s.replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
const wordChar = /[\p{L}\p{N}]/u;
/** `needle` occurs in `hay` starting and ending on word boundaries, so "22 kg" never matches inside "122 kg". */
export function occursOnBoundary(hay: string, needle: string): boolean {
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const before = hay[i - 1], after = hay[i + needle.length];
    const startsWord = wordChar.test(needle[0]!), endsWord = wordChar.test(needle[needle.length - 1]!);
    if ((!startsWord || !before || !wordChar.test(before)) && (!endsWord || !after || !wordChar.test(after))) return true;
  }
  return false;
}
/**
 * The quotes that really are in the current state, word for word with the case kept (markdown emphasis and spacing
 * aside), on word boundaries, at least two words long, and never a bare heading (ISC-54.1, ISC-54.4).
 */
export function verifiedQuotes(quotes: unknown, evidence: string): string[] {
  if (!Array.isArray(quotes)) return [];
  const hay = flat(evidence);
  return quotes.filter((q): q is string => {
    if (typeof q !== "string") return false;
    const n = flat(cleanQuote(q));
    return n.split(" ").length >= 2 && !n.startsWith("#") && occursOnBoundary(hay, n);
  }).map(cleanQuote);
}

/** The JSON object in a judge reply, tolerating a fenced block or prose around it. */
export function parseReply(text: string): Array<{ n: number; verdict: string; evidence?: unknown; gap?: unknown }> | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return Array.isArray(j.items) ? j.items : null; } catch { return null; }
}

type Cached = { verdict: Verdict; evidence: string | null; gap: string | null; rejected?: boolean };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * What every cache key carries besides the item and the evidence: the question version, the judge's name and the
 * prompt template, so a changed prompt or judge never reuses an old verdict (ISC-55.1, ISC-55.3).
 */
export function keySalt(judge = JUDGE): string {
  return `${QUESTION_VERSION}\n${judge}\n${sha(domainPrompt("\u0000", ["\u0000"], "\u0000"))}`;
}

function readCache(file: string): Record<string, Cached> {
  if (file === CACHE_FILE && !existsSync(CACHE_FILE) && existsSync(OLD_CACHE_FILE)) {
    try { mkdirSync(dirname(CACHE_FILE), { recursive: true }); renameSync(OLD_CACHE_FILE, CACHE_FILE); } catch { /* judged again instead */ }
  }
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
}

/** Write the cache through a temp file and a rename, so two runs at once never leave half a file. */
function writeCache(file: string, data: Record<string, Cached>): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 1) + "\n");
  renameSync(tmp, file);
}

/** The real judge: Assay's named text judge, loaded lazily so tests that inject one never reach a model. */
async function realJudge(): Promise<Judge> {
  const { namedJudge } = await import("../ASSAY/JudgeCall");
  const j = namedJudge(JUDGE);
  return (prompt) => j.ask(prompt);
}

/** One reply element turned into a cache entry, or a reason it could not be. Pure; never throws (ISC-58.2). */
export function entryOf(p: unknown, evidence: string): Cached | null {
  if (!p || typeof p !== "object") return null;
  const o = p as { verdict?: unknown; evidence?: unknown; gap?: unknown };
  if (typeof o.verdict !== "string" || !(VERDICTS as readonly string[]).includes(o.verdict)) return null;
  const quotes = verifiedQuotes(o.evidence, evidence);
  const gap = typeof o.gap === "string" && o.gap.trim() ? o.gap.trim() : null;
  // A verdict that claims anything needs a quote that holds up; without one it is unknown (ISC-54.3).
  if (o.verdict !== "unknown" && quotes.length === 0) return { verdict: "unknown", evidence: null, gap: null, rejected: true };
  return { verdict: o.verdict as Verdict, evidence: quotes.length ? quotes.join(" · ") : null, gap };
}

/** Judge every domain holding an item not cached for these exact bytes. */
export async function judgeItems(
  raw: Array<{ domain: string; ideal: string }>, evidence: string,
  opts: { fresh?: boolean; judge?: Judge; judgeName?: string; cacheFile?: string; problems?: string[] } = {},
): Promise<{ items: Item[]; calls: number }> {
  const cacheFile = opts.cacheFile ?? CACHE_FILE;
  const problems = opts.problems ?? [];
  const cache = opts.fresh ? {} : readCache(cacheFile);
  const salt = `${keySalt(opts.judgeName)}\n${sha(evidence)}`;
  const keyOf = (r: { domain: string; ideal: string }) => sha(`${salt}\n${r.domain}\n${r.ideal}`);
  const stale = [...new Set(raw.filter((r) => !cache[keyOf(r)]).map((r) => r.domain))];
  let calls = 0;
  if (stale.length) {
    let judge: Judge | null = opts.judge ?? null;
    if (!judge) { try { judge = await realJudge(); } catch (e) { problems.push(`judge unavailable: ${(e as Error).message}`); } }
    if (judge) {
      await Promise.all(stale.map(async (domain) => {
        // Everything for one domain sits inside one try, so a bad reply costs that domain and never the run (ISC-58.2).
        try {
          const mine = raw.filter((r) => r.domain === domain);
          calls++;
          const reply = await judge!(domainPrompt(domain, mine.map((r) => r.ideal), evidence));
          const parsed = reply.ok ? parseReply(reply.text) : null;
          if (!parsed) { problems.push(`${domain}: ${reply.ok ? "reply was not the JSON asked for" : `judge failed: ${reply.error ?? "no reason"}`}`); return; }
          const answered = new Set<number>();
          for (const p of parsed) {
            const n = p && typeof p === "object" ? Number((p as { n?: unknown }).n) : NaN;
            const r = Number.isInteger(n) ? mine[n - 1] : undefined;
            const e = r ? entryOf(p, evidence) : null;
            if (!r || !e) continue;
            cache[keyOf(r)] = e;
            answered.add(n);
          }
          const missed = mine.length - answered.size;
          if (missed > 0) problems.push(`${domain}: ${missed} item(s) left unanswered by the judge`);
        } catch (e) { problems.push(`${domain}: ${(e as Error).message}`); }
      }));
    }
    try {
      const live = new Set(raw.map(keyOf));
      writeCache(cacheFile, Object.fromEntries(Object.entries(cache).filter(([k]) => live.has(k))));
    } catch (e) { problems.push(`cache unwritable: ${(e as Error).message}`); }
  }
  const staleSet = new Set(stale);
  return {
    calls,
    items: raw.map((r) => {
      const c = cache[keyOf(r)];
      return c ? { ...r, ...c, cached: !staleSet.has(r.domain) } : { ...r, verdict: "unjudged" as const, evidence: null, gap: null, cached: false };
    }),
  };
}

// ── the run ──────────────────────────────────────────────────────────────────

export function countsOf(items: Item[]): Counts {
  const n = (v: Verdict) => items.filter((i) => i.verdict === v).length;
  return { have: n("have"), partial: n("partial"), missing: n("missing"), unknown: n("unknown"), unjudged: n("unjudged") };
}

/**
 * Domain names the row may carry as written. A domain is named by the principal's own H3 heading, which could say
 * anything, so any other name goes on the row only as its position (ISC-57.5).
 */
export const PLAIN_DOMAINS = new Set(["Health", "Finances", "Money", "Lifestyle", "Creative", "Content", "Digital Assistant", "Freedom", "Rhythms", "Relationships", "Work", "Infrastructure", "Home", "Learning"]);

/** The counts-only Replay row for one run: no item text, no evidence, no gap text (ISC-57.1, ISC-57.4). */
export function itemsRow(r: Omit<ItemsResult, "written">): EventInput {
  return {
    source: "loop", ts: r.now, kind: "infra", severity: r.problems.length ? "medium" : "info",
    title: "Loop items comparison",
    summary: `${r.totals.items} ideal item(s): ${r.totals.have} have, ${r.totals.partial} partial, ${r.totals.missing} missing, ${r.totals.unknown} unknown, ${r.totals.unjudged} unjudged; ${r.calls} judge call(s), ${r.problems.length} problem(s)`.slice(0, 300),
    privacy_class: "personal", dedup_key: `loop:items:${r.now}`,
    meta: {
      speed: "items", pct: r.totals.pct, calls: r.calls, problems: r.problems.length,
      // Replay meta holds scalars, so the per-domain figures are one string: "Name pct% have/partial/missing/unknown/unjudged; …".
      domains: r.domains.map((d, i) => `${PLAIN_DOMAINS.has(d.name) ? d.name : `domain ${i + 1}`} ${d.pct === null ? "—" : `${d.pct}%`} ${d.have}/${d.partial}/${d.missing}/${d.unknown}/${d.unjudged}`).join("; ").slice(0, 600),
    },
  };
}

type ItemsOptions = { now?: Date; telosDir?: string; fresh?: boolean; judge?: Judge; judgeName?: string; writer?: Writer; cacheFile?: string };

function writeRow(result: Omit<ItemsResult, "written">, writer: Writer): ItemsResult {
  const w = writer.always(itemsRow(result));
  if (!w.ok) result.problems.push(`items row refused${w.error ? ` (${w.error})` : ""}`);
  return { ...result, written: w.ok };
}

/** One items run. The clock, the inputs, the judge and the writer are injectable so tests write nothing real. */
export async function items(opts: ItemsOptions = {}): Promise<ItemsResult> {
  const now = (opts.now ?? new Date()).toISOString();
  const problems: string[] = [];
  const writer = guarded(() => opts.writer ?? realWriter());
  const telos = opts.telosDir ?? TELOS;
  const telosMd = join(telos, "TELOS.md"), idealDir = join(telos, "IDEAL_STATE"), currentDir = join(telos, "CURRENT_STATE");
  const empty = { have: 0, partial: 0, missing: 0, unknown: 0, unjudged: 0, items: 0, pct: null };
  let md = "";
  try { md = readFileSync(telosMd, "utf8"); } catch (e) { problems.push(`TELOS.md unreadable: ${(e as Error).message}`); }
  const idealSec = section(md, "Ideal State"), currentSec = section(md, "Current State");
  if (md && !idealSec.trim()) problems.push("TELOS.md has no Ideal State section");
  // Without TELOS.md there is no ideal to judge and only part of the evidence, so nothing is judged and the cache
  // is left as it was; the row still records the failed run (ISC-55.2, ISC-55.4).
  if (!md || !idealSec.trim()) return writeRow({ now, currentStateUpdated: null, idealStateUpdated: null, domains: [], totals: empty, calls: 0, problems }, writer);

  let files: Array<{ name: string; body: string }> = [];
  try { files = existsSync(currentDir) ? readdirSync(currentDir).filter((f) => f.endsWith(".md") && f !== "README.md").sort().map((name) => ({ name, body: readFileSync(join(currentDir, name), "utf8") })) : []; }
  catch (e) { problems.push(`current state unreadable: ${(e as Error).message}`); }
  let rows: Row[] = [];
  try { rows = existsSync(idealDir) ? allRows(idealDir) : []; } catch (e) { problems.push(`ideal-state rows unreadable: ${(e as Error).message}`); }
  let extra: Array<{ domain: string; ideal: string }> = [], tracked = new Map<string, { have: number; partial: number; missing: number }>();
  try { ({ extra, tracked } = rowItems(rows, currentDir)); } catch (e) { problems.push(`ideal-state rows unreadable: ${(e as Error).message}`); }

  const evidence = currentEvidence(currentSec, files);
  const { items: judged, calls } = await judgeItems([...idealItems(idealSec), ...extra], evidence, { fresh: opts.fresh, judge: opts.judge, judgeName: opts.judgeName, cacheFile: opts.cacheFile, problems });

  const domains: Domain[] = [...new Set(judged.map((i) => i.domain))].map((name) => {
    const mine = judged.filter((i) => i.domain === name);
    const c = countsOf(mine);
    return { name, items: mine, ...c, pct: score(c), tracked: tracked.get(name) ?? null };
  });
  const t = countsOf(judged);
  return writeRow({ now, currentStateUpdated: updatedOf(currentSec), idealStateUpdated: updatedOf(idealSec), domains, totals: { ...t, items: judged.length, pct: score(t) }, calls, problems }, writer);
}

/**
 * The run as `Loop.ts items` calls it: anything that still throws becomes a problem on a row, so the command always
 * exits 0 and a failed run never reaches the principal as a failed-workflow text (ISC-58, ISC-48).
 */
export async function itemsSafe(opts: ItemsOptions = {}, run: typeof items = items): Promise<ItemsResult> {
  try { return await run(opts); }
  catch (e) {
    const now = (opts.now ?? new Date()).toISOString();
    const empty = { have: 0, partial: 0, missing: 0, unknown: 0, unjudged: 0, items: 0, pct: null };
    return writeRow({ now, currentStateUpdated: null, idealStateUpdated: null, domains: [], totals: empty, calls: 0, problems: [`items run threw: ${(e as Error).message}`] }, guarded(() => opts.writer ?? realWriter()));
  }
}
