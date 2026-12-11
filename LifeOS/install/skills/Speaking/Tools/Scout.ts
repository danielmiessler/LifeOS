#!/usr/bin/env bun
// Scout: scheduled discovery of conferences that fit the topics in Config.md.
//   bun Scout.ts discover [--months N] [--today YYYY-MM-DD] [--lane FLAG]   → JSON on stdout
//   bun Scout.ts record [--today YYYY-MM-DD] [--dir PATH] [--no-notify] < {found}   → JSON on stdout
// discover searches the live web once per topic and reads nothing but Config.md and the ledger.
// record keeps the ledger (events.jsonl), writes a digest, and tells the principal through Vigil only
// when an event is new, a call for speakers opened, or one closes inside the Immediate window.
// It never writes Config.md or the opportunities list. Exit: 0 ok, 1 failed, 2 usage.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { safeFetch, SafeFetchRefusal, type Resolver } from "../../../LIFEOS/TOOLS/lib/SafeFetch.ts";

export const IMMEDIATE_DAYS = 14;
const CFP = ["open", "closed", "not_open_yet", "invite_only", "unknown"] as const;
const PAYS = ["yes", "no", "unknown"] as const;
const FIT = ["high", "medium", "low"] as const;

export interface Topic { name: string; keywords: string }
export interface Config { topics: Topic[]; excluded: string[]; seeds: string[]; contact: string }
export interface Event {
  id: string; name: string; series: string; organizer: string; url: string; start: string; end: string;
  location: string; cfp_status: (typeof CFP)[number]; cfp_close: string; speak_url: string;
  pays: (typeof PAYS)[number]; why: string; source_url: string; topics: string[]; fit?: (typeof FIT)[number];
  first_seen?: string; last_seen?: string; closing_told?: boolean;
}
export interface Recorded {
  ledger: Event[]; fresh: Event[]; opened: Event[]; closing: Event[]; recent: Event[]; upcoming: Event[]; watch: Event[];
}

const section = (text: string, heading: string): string => {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim().toLowerCase() === ("## " + heading).toLowerCase());
  if (at < 0) return "";
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
};
const bullets = (body: string): string[] => body.split("\n").filter((l) => /^\s*[-*] /.test(l)).map((l) => l.replace(/^\s*[-*] /, "").trim());
const plain = (s: string): string => s.replace(/\*\*/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim();

export function parseConfig(text: string): Config {
  const topics = bullets(section(text, "Topics")).map((b) => {
    const m = plain(b).match(/^([^:]+):\s*(.*)$/);
    return m ? { name: m[1].trim(), keywords: m[2].trim() } : { name: plain(b), keywords: "" };
  }).filter((t) => t.name);
  const excluded = bullets(section(text, "Excluded events")).flatMap((b) => {
    const p = plain(b);
    const legacyList = p.match(/^Events I help run:\s*(.*)$/i);
    if (!legacyList && p.includes(":")) return [p.split(":", 1)[0].trim()];
    return (legacyList?.[1] ?? p).split(",")
      .map((s) => s.replace(/^\s*and\s+/i, "").replace(/\.$/, "").trim())
      .filter((s) => !/\bsimilar\b|\bothers?\b/i.test(s));
  }).filter(Boolean);
  const conf = section(text, "Conferences");
  const rows = conf.split("\n").filter((l) => /^\|\s*\*\*/.test(l)).map((l) => plain(l.split("|")[1] ?? ""));
  const targets = bullets(conf).map((b) => plain(b).split(/\s+-\s+/)[0].trim());
  const seeds = [...new Set([...rows, ...targets].filter(Boolean))];
  const contact = plain(section(text, "Booking contact").split("\n").find((l) => l.trim() && !l.startsWith("<!--")) ?? "").replace(/^[-*] /, "");
  return { topics, excluded, seeds, contact };
}

const clean = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, " ").replace(/[*_`<>|]/g, "").replace(/\s+/g, " ").trim().slice(0, max) : "";
/** A fixed-vocabulary answer ("invite_only", "Not open yet") as its token; clean() would strip the underscore. */
const token = (v: unknown): string => (typeof v === "string" ? v.toLowerCase().trim().replace(/[\s-]+/g, "_").slice(0, 20) : "");
const isDate = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
const link = (v: unknown): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(s)) return "";
  try { new URL(s); return s.slice(0, 300); } catch { return ""; }
};
const slug = (s: string): string => s.toLowerCase().replace(/['’]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const norm = (s: string): string => slug(s).replace(/-/g, " ");

export function eventKey(name: string, series: string, start: string): string {
  // Keyed on the event's own name: a search names the series differently from run to run, the event rarely.
  const base = slug((name || series).replace(/\b20\d{2}\b/g, ""));
  const year = isDate(start) ? start.slice(0, 4) : (name.match(/\b20\d{2}\b/)?.[0] ?? "tba");
  return base + "-" + year;
}

/** One search answer's raw item → a validated event, or null when it has no usable name. Web text is data. */
export function toEvent(raw: unknown, topic: string): Event | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = clean(r.name, 100);
  if (name.length < 3) return null;
  const series = clean(r.series, 100) || name.replace(/\b20\d{2}\b/g, "").replace(/\s+/g, " ").trim();
  const start = isDate(clean(r.start, 10)) ? clean(r.start, 10) : "";
  const end = isDate(clean(r.end, 10)) ? clean(r.end, 10) : "";
  const status = token(r.cfp_status) as Event["cfp_status"];
  const close = clean(r.cfp_close, 10).toLowerCase();
  const pays = token(r.pays) as Event["pays"];
  const fit = token(r.fit) as NonNullable<Event["fit"]>;
  return {
    id: eventKey(name, series, start), name, series, organizer: clean(r.organizer, 80), url: link(r.url), start, end,
    location: clean(r.location, 80), cfp_status: CFP.includes(status) ? status : "unknown",
    cfp_close: close === "rolling" ? "rolling" : isDate(close) ? close : "", speak_url: link(r.speak_url),
    pays: PAYS.includes(pays) ? pays : "unknown", why: clean(r.why, 240), source_url: link(r.source_url), topics: topic ? [topic] : [], fit: FIT.includes(fit) ? fit : "high",
  };
}

/** The first JSON array in a search answer, tolerant of prose, code fences and colour codes around it. */
export function extractArray(out: string): unknown[] | null {
  const text = out.replace(/\x1b\[[0-9;]*m/g, "");
  const ends: number[] = [];
  for (let i = text.length - 1; i >= 0 && ends.length < 40; i--) if (text[i] === "]") ends.push(i);
  let tried = 0;
  for (let i = text.indexOf("["); i >= 0 && tried < 40; i = text.indexOf("[", i + 1)) {
    if (!/^\[\s*[{\]]/.test(text.slice(i, i + 200))) continue;
    tried++;
    for (const e of ends) {
      if (e <= i) break;
      try { const v = JSON.parse(text.slice(i, e + 1)); if (Array.isArray(v)) return v; } catch { /* keep looking */ }
    }
  }
  return null;
}

/** Every event-shaped object in a search answer, one by one, so an answer cut off mid-list still yields what it finished. */
export function extractItems(out: string): unknown[] {
  const whole = extractArray(out);
  if (whole) return whole;
  const text = out.replace(/\x1b\[[0-9;]*m/g, "");
  const items: unknown[] = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = depth > 0; continue; }
    if (c === "{") { if (depth === 0) start = i; depth++; continue; }
    if (c === "}" && depth > 0 && --depth === 0) {
      try { const v = JSON.parse(text.slice(start, i + 1)); if (v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string") items.push(v); } catch { /* not an event */ }
    }
  }
  return items;
}

const filled = (e: Event): number => [e.url, e.start, e.end, e.location, e.cfp_close, e.speak_url, e.why, e.source_url].filter(Boolean).length + (e.cfp_status !== "unknown" ? 1 : 0);
export function isExcluded(e: Event, excluded: string[]): boolean {
  const n = norm(e.name + " " + e.series);
  return excluded.some((x) => norm(x) && n.includes(norm(x)));
}
const host = (u: string): string => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
/** A second identity for an event a search named differently: the same first day on the same site. */
export const alias = (e: Event): string => (e.start && host(e.url) ? e.start + "|" + host(e.url) : "");
/** Many answers → one event per key or alias, the fuller copy kept, the topics joined and the higher fit kept. */
export function mergeEvents(events: Event[]): Event[] {
  const by = new Map<string, Event>();
  const byAlias = new Map<string, string>();
  for (const e of events) {
    const a = alias(e);
    const k = by.has(e.id) ? e.id : ((a && byAlias.get(a)) || e.id);
    const had = by.get(k);
    if (a && !byAlias.has(a)) byAlias.set(a, k);
    if (!had) { by.set(k, { ...e, topics: [...e.topics] }); continue; }
    const keep = filled(e) > filled(had) ? { ...e, id: had.id, name: had.name } : { ...had };
    keep.topics = [...new Set([...had.topics, ...e.topics])];
    keep.fit = had.fit === "high" || e.fit === "high" ? "high" : keep.fit;
    by.set(k, keep);
  }
  return [...by.values()];
}

const days = (from: string, to: string): number => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
const isPast = (e: Event, today: string): boolean => { const last = e.end || e.start; return !!last && days(today, last) < 0; };

/** Fold this run's finds into the ledger and say what changed. Never drops a ledger row. */
export function recordEvents(found: Event[], ledger: Event[], cfg: Pick<Config, "excluded">, today: string): Recorded {
  invariant(isDate(today), "record needs today as YYYY-MM-DD");
  const by = new Map(ledger.map((e) => [e.id, { ...e }]));
  invariant(by.size === ledger.length, "ledger holds a duplicate key");
  const fresh: Event[] = [], opened: Event[] = [], recent: Event[] = [];
  const byAlias = new Map<string, string>();
  for (const e of ledger) if (alias(e)) byAlias.set(alias(e), e.id);
  // Excluded and low-fit events leave before the merge, so one can never absorb a real event that shares its day and site.
  for (const e of mergeEvents(found.filter((x) => !isExcluded(x, cfg.excluded) && x.fit !== "low"))) {
    const had = by.get(e.id) ?? by.get(byAlias.get(alias(e)) ?? "");
    if (!had) {
      const row = { ...e, first_seen: today, last_seen: today };
      by.set(e.id, row);
      if (alias(e)) byAlias.set(alias(e), e.id);
      // News is an event with a date or an open call. One with neither is watched until it has one.
      if (isPast(e, today)) recent.push(row);
      else if (row.start || row.cfp_status === "open") fresh.push(row);
      continue;
    }
    const was = had.cfp_status;
    const next: Event = { ...had, last_seen: today, topics: [...new Set([...had.topics, ...e.topics])] };
    for (const f of ["url", "start", "end", "location", "cfp_close", "speak_url", "why", "source_url", "organizer"] as const) if (e[f]) next[f] = e[f];
    if (e.cfp_status !== "unknown") next.cfp_status = e.cfp_status;
    if (e.pays !== "unknown") next.pays = e.pays;
    if (e.fit) next.fit = e.fit;
    by.set(had.id, next);
    if (!had.start && next.start && !isPast(next, today) && was !== "open") fresh.push(next);
    else if (was !== "open" && next.cfp_status === "open" && !isPast(next, today)) opened.push(next);
  }
  const closing: Event[] = [];
  for (const e of by.values()) {
    if (e.closing_told || e.cfp_status !== "open" || !isDate(e.cfp_close) || isPast(e, today)) continue;
    const left = days(today, e.cfp_close);
    if (left >= 0 && left <= IMMEDIATE_DAYS) { e.closing_told = true; closing.push(e); }
  }
  const out = [...by.values()];
  invariant(out.length >= ledger.length, "the ledger never loses a row");
  const upcoming = out.filter((e) => e.start && !isPast(e, today)).sort((a, b) => a.start.localeCompare(b.start));
  const watch = out.filter((e) => !e.start).sort((a, b) => a.name.localeCompare(b.name));
  return { ledger: out, fresh, opened, closing, recent, upcoming, watch };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (d: string): string => (isDate(d) ? MONTHS[Number(d.slice(5, 7)) - 1] + " " + Number(d.slice(8, 10)) + ", " + d.slice(0, 4) : "date not announced");
const shortDay = (d: string): string => (isDate(d) ? MONTHS[Number(d.slice(5, 7)) - 1] + " " + Number(d.slice(8, 10)) : "date TBA");
const cfpWords = (e: Event): string =>
  e.cfp_status === "open" ? "open" + (e.cfp_close === "rolling" ? ", rolling" : e.cfp_close ? ", closes " + day(e.cfp_close) : "")
  : e.cfp_status === "not_open_yet" ? "not open yet" : e.cfp_status === "invite_only" ? "invite only" : e.cfp_status;
const rank = (a: Event, b: Event): number => Number(b.fit === "high") - Number(a.fit === "high") || Number(b.cfp_status === "open") - Number(a.cfp_status === "open") || (a.start || "9999").localeCompare(b.start || "9999");

/** The text sent to the principal: plain words, names and dates only, 400 characters at most. "" when nothing moved. */
export function notifyText(r: Pick<Recorded, "fresh" | "opened" | "closing">, contact: string): string {
  // Only the events rated squarely on the speaker's subjects lead a text; the rest wait in the digest.
  const lead = r.fresh.filter((e) => e.fit !== "medium");
  if (!lead.length && !r.opened.length && !r.closing.length) return "";
  const who = contact.split(/[\s,(]/)[0];
  const label = (e: Event) => e.name + " (" + shortDay(e.start) + (e.location ? ", " + e.location.split(",")[0] : "") + ")";
  const parts: string[] = [];
  if (lead.length) {
    const top = [...lead].sort(rank).slice(0, 3);
    const more = lead.length - top.length;
    parts.push("🎤 **" + lead.length + " new conference" + (lead.length === 1 ? "" : "s") + "**" + (who ? " to raise with " + who : "") + ": " + top.map(label).join("; ") + (more > 0 ? ", plus " + more + " more" : "") + ".");
  }
  if (r.opened.length) parts.push((parts.length ? "" : "🎤 ") + "Speaker call just opened: " + r.opened.slice(0, 2).map((e) => e.name).join("; ") + ".");
  if (r.closing.length) parts.push((parts.length ? "" : "🎤 ") + "Speaker call closes within two weeks: " + r.closing.slice(0, 2).map((e) => e.name + " (" + shortDay(e.cfp_close) + ")").join("; ") + ".");
  let text = parts.join(" ");
  if (text.length > 400) text = text.slice(0, 396).replace(/\s+\S*$/, "") + " …";
  return text;
}

export function digest(r: Recorded, cfg: Pick<Config, "contact">, today: string, failed: { topic: string; error: string }[], unconfirmed: { name: string; url: string }[] = []): string {
  const row = (e: Event) => "| " + [e.url ? "[" + e.name + "](" + e.url + ")" : e.name, day(e.start), e.location || "unknown", e.speak_url ? "[" + cfpWords(e) + "](" + e.speak_url + ")" : cfpWords(e), e.pays, e.why].join(" | ") + " |";
  const table = (title: string, list: Event[]) => list.length ? ["## " + title, "", "| Event | Starts | Where | Call for speakers | Pays | What it is |", "|---|---|---|---|---|---|", ...[...list].sort(rank).map(row), ""] : [];
  const lines = ["# Speaking scout: " + today, ""];
  if (cfg.contact) lines.push("Events under New and Speaker call opened are the ones to raise with " + cfg.contact.replace(/\.$/, "") + ".", "");
  if (!r.fresh.length && !r.opened.length && !r.closing.length) lines.push("Nothing new this run.", "");
  lines.push(...table("New", r.fresh), ...table("Speaker call opened", r.opened), ...table("Speaker call closes within " + IMMEDIATE_DAYS + " days", r.closing));
  lines.push(...table("Ran recently: watch for the next edition", r.recent), ...table("Everything upcoming (" + r.upcoming.length + ")", r.upcoming), ...table("No date yet: watching (" + r.watch.length + ")", r.watch));
  if (unconfirmed.length) lines.push("## Left out: its own site did not open", "", ...unconfirmed.map((u) => "- " + u.name + (u.url ? " (" + u.url + ")" : " (no site given)")), "");
  if (failed.length) lines.push("## Could not check", "", ...failed.map((f) => "- " + f.topic + ": " + f.error), "");
  return lines.join("\n");
}

export function readLedger(path: string): Event[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Event);
}
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp-" + process.pid;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function buildPrompt(topic: string, today: string, until: string, known: string[], excluded: string[], subjects: string[] = []): string {
  return [
    "Find conferences, summits and curated events about: " + topic + ".",
    subjects.length ? "They are for one speaker whose subjects, taken together, are: " + subjects.join("; ") + ". Rate each event's fit for that speaker: mark high only the few, 8 at most, whose main program is squarely about those subjects and where that speaker would belong on the main stage, and mark the rest medium. Leave out events where the subjects would be a side note." : "",
    "At most 25 events, the best fit first.",
    "Window: events starting between " + today + " and " + until + ", plus annual events whose last edition ran in the 4 months before " + today + " (their next edition is what matters).",
    "Include first-time and newly announced events, practitioner and executive events, and invite-only summits. Leave out academic paper conferences, vendor webinars, local meetups and pay-to-speak expos." + (excluded.length ? " Also leave out: " + excluded.join(", ") + "." : ""),
    "Search the live web and open each event's own site. Report only what a live page shows; use \"\" or \"unknown\" for anything you could not confirm. Never guess a date.",
    known.length ? "Already known (include them again only with what their own site shows now, under exactly these names): " + known.join("; ") + "." : "",
    "Reply with one JSON array and nothing else. Each item:",
    '{"name": "event name with year or edition", "series": "the recurring event\'s name without the year", "organizer": "", "url": "event site", "start": "YYYY-MM-DD or \'\'", "end": "YYYY-MM-DD or \'\'", "location": "city, country or \'virtual\'", "cfp_status": "open | closed | not_open_yet | invite_only | unknown", "cfp_close": "YYYY-MM-DD, \'rolling\' or \'\'", "speak_url": "call for speakers, speaker application or contact page, or \'\'", "pays": "yes | no | unknown", "fit": "high | medium", "why": "one sentence: who attends and what it covers", "source_url": "the page that shows the dates"}',
  ].filter(Boolean).join("\n");
}

const flag = (args: string[], name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const localDay = (): string => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
const addMonths = (d: string, n: number): string => { const x = new Date(d + "T00:00:00Z"); x.setUTCMonth(x.getUTCMonth() + n); return x.toISOString().slice(0, 10); };

async function search(tool: string, lane: string[], prompt: string, cwd: string): Promise<string> {
  const proc = Bun.spawn(["bun", tool, ...lane, prompt], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(("search exited " + code + ": " + (err || out)).replace(/\s+/g, " ").slice(0, 200));
  return out;
}

/** A public web host: never an address, localhost or an internal name, since the links come from web text. */
export function publicHost(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.includes(".") && !/^[\d.]+$/.test(h) && !h.includes(":") && !/(^|\.)(localhost|local|internal|lan|home|test)$/.test(h);
  } catch { return false; }
}
const TRACKED = "Tracked conferences";
/** "gone" only when the page is shown not to exist (no such host, 404 or 410); a block or a timeout proves nothing and reads "ok". */
async function pageState(url: string, resolve?: Resolver): Promise<"ok" | "gone"> {
  try {
    const res = await safeFetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; event-link-check)" } }, { resolve, timeoutMs: 12000 });
    void res.body?.cancel().catch(() => {});
    return res.status === 404 || res.status === 410 ? "gone" : "ok";
  } catch (e) {
    if (e instanceof SafeFetchRefusal) return "gone";
    return /ENOTFOUND|EAI_AGAIN|getaddrinfo|ConnectionRefused|FailedToOpenSocket|Unable to connect/i.test(String((e as Error).message) + " " + String((e as { code?: string }).code ?? "")) ? "gone" : "ok";
  }
}
/** ok: the event's page opens. origin: the page is gone but its site exists, so the event is real and its details are not. dead: no such site. */
export async function siteState(url: string, resolve?: Resolver): Promise<"ok" | "origin" | "dead"> {
  if (!url || !publicHost(url)) return "dead";
  if ((await pageState(url, resolve)) === "ok") return "ok";
  const origin = new URL(url).origin + "/";
  return origin !== url && (await pageState(origin, resolve)) === "ok" ? "origin" : "dead";
}
/** An event whose page a search made up: keep the name and the site, drop every detail read off the missing page. */
export function unverified(e: Event): Event {
  const url = new URL(e.url).origin + "/";
  return { ...e, url, start: "", end: "", cfp_status: "unknown", cfp_close: "", speak_url: "", source_url: "", id: eventKey(e.name, e.series, "") };
}

async function discover(args: string[], root: string, userDir: string): Promise<void> {
  const today = flag(args, "--today") ?? localDay();
  const until = addMonths(today, Number(flag(args, "--months") ?? 12));
  const lane = (flag(args, "--lane") ?? "").split(" ").filter(Boolean);
  const cfg = parseConfig(readFileSync(join(userDir, "Config.md"), "utf8"));
  invariant(cfg.topics.length > 0, "Config.md has no ## Topics: see Setup.md");
  const known = readLedger(join(userDir, "Scout", "events.jsonl")).filter((e) => !isPast(e, today)).map((e) => e.name).slice(0, 60);
  const tool = join(root, "LIFEOS/TOOLS/GeminiSearch.ts");
  const subjects = cfg.topics.map((t) => t.name + (t.keywords ? " (" + t.keywords + ")" : ""));
  const jobs: { topic: string; prompt: string; tries: number }[] = cfg.topics.map((t, i) => ({ topic: t.name, tries: 0, prompt: buildPrompt(subjects[i], today, until, known, cfg.excluded, subjects) }));
  if (cfg.seeds.length) jobs.push({ topic: TRACKED, tries: 0, prompt: buildPrompt("the next edition of each of these named events: " + cfg.seeds.join("; "), today, until, [], cfg.excluded).replace("At most 25 events, the best fit first.", "One item per named event.") });
  const events: Event[] = [], queries: { topic: string; found: number; ms: number }[] = [], failed: { topic: string; error: string }[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      const t0 = Date.now();
      try {
        // The second try runs on the search tool's default model: a different model fails differently.
        const answer = await search(tool, job.tries ? [] : lane, job.prompt, root);
        const got = extractItems(answer).map((i) => toEvent(i, job.topic === TRACKED ? "" : job.topic)).filter((e): e is Event => !!e);
        if (!got.length) throw new Error("no events in the answer, which began: " + answer.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim().slice(0, 120));
        if (job.topic === TRACKED) for (const e of got) e.fit = e.fit === "low" ? "medium" : e.fit;
        events.push(...got);
        queries.push({ topic: job.topic, found: got.length, ms: Date.now() - t0 });
      } catch (e) {
        if (job.tries++ === 0) jobs.push(job);
        else failed.push({ topic: job.topic, error: String((e as Error).message).slice(0, 200) });
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  const merged = mergeEvents(events.filter((e) => !isExcluded(e, cfg.excluded)));
  // A search answer can name an event that does not exist. One whose own site is missing or gone is left out and named.
  const state = await Promise.all(merged.map((e) => siteState(e.url)));
  const unconfirmed = merged.filter((_, i) => state[i] === "dead").map((e) => ({ name: e.name, url: e.url }));
  const kept = merged.filter((_, i) => state[i] !== "dead").map((e, i, all) => (state[merged.indexOf(all[i])] === "origin" ? unverified(e) : e));
  process.stdout.write(JSON.stringify({ today, until, events: kept, unconfirmed, queries, failed }));
  if (!queries.length) process.exit(1);
}

interface Found { events?: unknown[]; failed?: { topic: string; error: string }[]; unconfirmed?: { name: string; url: string }[] }

async function record(args: string[], root: string, userDir: string): Promise<void> {
  const today = flag(args, "--today") ?? localDay();
  const dir = flag(args, "--dir") ?? join(userDir, "Scout");
  const input = JSON.parse(await Bun.stdin.text()) as { found?: Found } & Found;
  const found = input.found ?? input;
  const cfg = parseConfig(readFileSync(join(userDir, "Config.md"), "utf8"));
  const events = (found.events ?? []).map((raw) => {
    const e = toEvent(raw, "");
    if (e && Array.isArray((raw as Event).topics)) e.topics = (raw as Event).topics.map((t) => clean(t, 60)).filter(Boolean).slice(0, 6);
    return e;
  }).filter((e): e is Event => !!e);
  const failed = (found.failed ?? []).map((f) => ({ topic: clean(f.topic, 60), error: clean(f.error, 200) }));
  const unconfirmed = (found.unconfirmed ?? []).map((u) => ({ name: clean(u.name, 100), url: link(u.url) })).filter((u) => u.name);
  const ledgerPath = join(dir, "events.jsonl");
  const r = recordEvents(events, readLedger(ledgerPath), cfg, today);
  writeAtomic(ledgerPath, r.ledger.map((e) => JSON.stringify(e)).join("\n") + (r.ledger.length ? "\n" : ""));
  const digestPath = join(dir, "digest-" + today + ".md");
  const body = digest(r, cfg, today, failed, unconfirmed);
  writeAtomic(digestPath, body);
  writeAtomic(join(dir, "latest.md"), body);
  const text = notifyText(r, cfg.contact);
  let notify = "quiet";
  if (text) {
    const vigil = join(root, "LIFEOS/VIGIL/Vigil.ts");
    if (args.includes("--no-notify") || process.env.SPEAKING_SCOUT_NOTIFY === "off") notify = "off";
    else if (!existsSync(vigil)) notify = "unavailable: no Vigil on this install";
    else {
      const textFile = join(dir, "text-" + today + ".txt");
      writeAtomic(textFile, text);
      const p = Bun.spawnSync(["bun", vigil, "emit", "--text-file", textFile, "--source", "speaking-scout", "--class", "prep", "--key", "speaking-scout:" + today], { cwd: root, stdout: "pipe", stderr: "pipe" });
      notify = p.exitCode === 0 ? "emitted" : "failed: " + (p.stderr.toString() || p.stdout.toString()).replace(/\s+/g, " ").slice(0, 160);
    }
  }
  process.stdout.write(JSON.stringify({ ok: !notify.startsWith("failed"), new: r.fresh.length, opened: r.opened.length, closing: r.closing.length, upcoming: r.upcoming.length, watching: r.watch.length, unchecked: failed.length, unconfirmed: unconfirmed.length, digest: digestPath, notify, text }));
  if (notify.startsWith("failed")) process.exit(1);
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const root = getClaudeDir();
  // The skill's USER folder carries the skill's own folder name, so a rename keeps working.
  const userDir = flag(args, "--user-dir") ?? join(root, "LIFEOS/USER/CUSTOMIZATIONS/SKILLS", basename(dirname(import.meta.dir)));
  try {
    if (cmd === "discover") await discover(args, root, userDir);
    else if (cmd === "record") await record(args, root, userDir);
    else { console.error("usage: Scout.ts discover [--months N] [--today YYYY-MM-DD] [--lane FLAG] | record [--today YYYY-MM-DD] [--dir PATH] [--no-notify] < {found}"); process.exit(2); }
  } catch (e) {
    console.error(String((e as Error).message));
    process.exit(1);
  }
}
