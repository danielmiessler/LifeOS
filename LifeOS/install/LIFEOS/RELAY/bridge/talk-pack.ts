/**
 * The picture {{DA_NAME}} holds in an app conversation (Relay ISA F54 ISC-580, F55).
 *
 * The Worker's talker is fast and knows nothing of {{PRINCIPAL_NAME}}'s day by itself. The bridge builds this picture from the live
 * sources and keeps it current in the Worker: at start-up, every few minutes, and whenever something happens on any
 * door (a text is answered, an app conversation ends, work comes back), so a conversation opens on a picture that is
 * minutes old, never the last conversation's. It holds what was said and done lately through every door, so the app
 * is the same {{DA_NAME}} as the terminal and the text line.
 *
 * Every source runs with its own deadline. One that fails keeps its last good text, marked with the time it was
 * read, and one that never worked is named as unavailable: the talker must know what it does not know. The text
 * changes only when a source does, so the Worker's cached prompt stays warm between refreshes.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LinqEvent } from "./linq.ts";
import { PRIVATE_SKILL_NAMES } from "../../TOOLS/CodeDataBoundary.ts";
import { loadLifeosConfig } from "../../TOOLS/LifeosConfig.ts";

export interface PackSource { title: string; run: () => Promise<string>; /** Longest this section may be. */ cap?: number; /** Its own deadline, when the default is wrong for it. */ ms?: number }
export interface TalkPack { text: string; at: number; tz: string; missing: string[]; /** Sections served from an earlier read. */ kept: string[] }
/** A section's last good text and when it was read. */
export type PackMemory = Map<string, { text: string; at: number }>;

export const SOURCE_MS = 6_000;
export const UNAVAILABLE = "(not available right now; use do_work for anything about this)";
const MAX_PACK_CHARS = 30_000;
const DEFAULT_CAP = 4_000;
const memory: PackMemory = new Map();

export function talkStarted(event: LinqEvent): { callId: string } | null {
  if (event.event_type !== "talk.started") return null;
  const callId = event.data?.call_id;
  return typeof callId === "string" && /^KV[0-9a-f]{32}$/.test(callId) ? { callId } : null;
}

const deadline = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise((ok, fail) => { const t = setTimeout(() => fail(new Error("timed out")), ms); p.then(v => { clearTimeout(t); ok(v); }, e => { clearTimeout(t); fail(e); }); });

const dayHm = (at: number | Date, tz: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
/** A cut that never ends mid-line when it can help it. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max), nl = cut.lastIndexOf("\n");
  return (nl > max * 0.6 ? cut.slice(0, nl) : cut).trimEnd() + " …";
}

/** F55 ISC-1381: a section that cannot be read keeps its last good text, marked with the time it was read; only one
 *  that has never been read is named unavailable. The picture carries no clock of its own (the Worker says the time). */
export async function buildTalkPack(sources: PackSource[], now: Date, tz: string, sourceMs = SOURCE_MS, mem: PackMemory = memory): Promise<TalkPack> {
  const got = await Promise.all(sources.map(async (s) => {
    try {
      const text = clip((await deadline(s.run(), s.ms ?? sourceMs)).trim(), s.cap ?? DEFAULT_CAP);
      if (!text) throw new Error("empty");
      mem.set(s.title, { text, at: now.getTime() });
      return { title: s.title, text, state: "fresh" as const };
    } catch {
      const last = mem.get(s.title);
      if (last) return { title: `${s.title} (could not be refreshed; this is from ${dayHm(last.at, tz)})`, text: last.text, state: "kept" as const, plain: s.title };
      return { title: s.title, text: UNAVAILABLE, state: "missing" as const };
    }
  }));
  const text = got.map(g => `### ${g.title}\n${g.text}`).join("\n\n").slice(0, MAX_PACK_CHARS);
  return { text, at: now.getTime(), tz, missing: got.filter(g => g.state === "missing").map(g => g.title), kept: got.filter(g => g.state === "kept").map(g => g.plain!) };
}

/** A command's standard output, run with an argument array and no shell. */
async function out(root: string, args: string[], ms = SOURCE_MS): Promise<string> {
  const p = Bun.spawn(["bun", ...args], { cwd: root, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const kill = setTimeout(() => p.kill(), ms + 500);
  try {
    const text = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) throw new Error("command failed");
    return text;
  } finally { clearTimeout(kill); }
}

/** The part of a markdown file under one heading, up to the next heading of the same or a higher level. */
export function section(md: string, heading: string, max: number): string {
  const lines = md.split("\n");
  const at = lines.findIndex(l => l.trim() === heading);
  if (at < 0) return "";
  const level = heading.match(/^#+/)?.[0].length ?? 2;
  const body: string[] = [];
  for (const l of lines.slice(at + 1)) {
    const h = l.match(/^(#+)\s/);
    if (h && h[1]!.length <= level + 1) break;
    body.push(l);
  }
  return body.join("\n").trim().slice(0, max);
}

/** Calendar items as short lines in his zone. The tool's JSON is read defensively: an unknown shape is passed through, cut short. */
export function calendarLines(json: string, tz: string): string {
  let items: unknown;
  try { items = (JSON.parse(json) as { items?: unknown }).items; } catch { return json.slice(0, 2_000); }
  if (!Array.isArray(items)) return json.slice(0, 2_000);
  if (items.length === 0) return "Nothing on the calendar in this window.";
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" });
  // F55 ISC-1378: an all-day item names a calendar day, not a moment. It is said as that day wherever he is; read as
  // a moment (midnight UTC) it lands on the day before in any zone west of Greenwich.
  const plainDay = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false });
  const when = (v: unknown): { d: Date; allDay: boolean } | null => {
    const o = v && typeof v === "object" ? v as Record<string, unknown> : null;
    const s = typeof v === "string" ? v : typeof o?.dateTime === "string" ? o.dateTime : typeof o?.date === "string" ? o.date : "";
    const allDay = /^\d{4}-\d{2}-\d{2}$/.test(s);
    const d = s ? new Date(allDay ? `${s}T00:00:00Z` : s) : null;
    return d && !Number.isNaN(d.getTime()) ? { d, allDay } : null;
  };
  return items.slice(0, 40).map((raw) => {
    const i = raw as Record<string, unknown>;
    const start = when(i.start), end = when(i.end);
    const title = String(i.summary ?? i.title ?? "(no title)").slice(0, 120);
    const time = !start ? "" : start.allDay ? `${plainDay.format(start.d)}, all day` : `${day.format(start.d)} ${clock.format(start.d)}${end ? `–${clock.format(end.d)}` : ""}`;
    const where = typeof i.location === "string" && i.location ? ` · at ${i.location.slice(0, 80)}` : "";
    const cal = typeof i.calendar === "string" ? ` · ${i.calendar} calendar` : "";
    return `- ${time} · ${title}${where}${cal}`;
  }).join("\n");
}

/** Midnight today in his zone (a day with a clock change is off by that hour, which this window absorbs). */
export function startOfDay(now: Date, tz: string): Date {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(now).map(x => [x.type, x.value]));
  const into = (Number(p.hour) % 24) * 3_600 + Number(p.minute) * 60 + Number(p.second);
  return new Date(now.getTime() - into * 1_000 - now.getMilliseconds());
}

const frontmatter = (md: string): Record<string, string> => {
  const m = /^---\n([\s\S]*?)\n---/.exec(md);
  const o: Record<string, string> = {};
  for (const l of (m?.[1] ?? "").split("\n")) { const k = /^([a-z_]+):\s*(.*)$/.exec(l); if (k) o[k[1]!] = k[2]!.replace(/^"(.*)"$/, "$1"); }
  return o;
};
const newestFiles = (dir: string, n: number): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith(".md")).map(f => ({ f: join(dir, f), t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(0, n).map(x => x.f);
};

/** F55 ISC-1379: the last conversations in the app, newest first: when each ended, what it was, what was settled, and
 *  the closing lines of the latest one, so the next conversation carries on from it. */
export function appConversations(dir: string, tz: string, now: Date, n = 4): string {
  // Only the last week: an older conversation is a memory, found through do_work, not something to carry on from.
  const files = newestFiles(dir, n).filter(f => now.getTime() - statSync(f).mtimeMs < 7 * 86_400_000);
  if (!files.length) return "";
  return files.map((f, i) => {
    const md = readFileSync(f, "utf8"), fm = frontmatter(md);
    const ended = fm.ended ? new Date(fm.ended) : new Date(statSync(f).mtimeMs);
    const ago = Math.round((now.getTime() - ended.getTime()) / 60_000);
    const head = `- ${dayHm(ended, tz)}${ago >= 0 && ago < 600 ? ` (${ago < 90 ? `${ago} min` : `${Math.round(ago / 60)} h`} ago)` : ""} · ${fm.title ?? "a conversation"}`;
    const summary = clip(section(md, "## Summary", 900).split("\n").filter(l => l.trim()).map(l => `  ${l.trim()}`).join("\n"), 900);
    const lines = i === 0 ? section(md, "## Transcript", 20_000).split("\n").filter(l => l.trim()).slice(-6).map(l => `  > ${clip(l.trim(), 320)}`).join("\n") : "";
    return [head, summary, lines ? "  How it ended:\n" + lines : ""].filter(Boolean).join("\n");
  }).join("\n");
}

/** F55 ISC-1379: the last texts between them, oldest first. Tool output, echoes and whole call records are left out. */
export function recentTexts(threadRoot: string, tz: string, now: Date, n = 12): string {
  if (!existsSync(threadRoot)) return "";
  const rows: { kind: string; text: string; date: string }[] = [];
  for (const who of readdirSync(threadRoot)) {
    const main = join(threadRoot, who, "main");
    if (!existsSync(main)) continue;
    for (const f of readdirSync(main).filter(x => x.endsWith(".jsonl")).sort().slice(-2)) {
      for (const l of readFileSync(join(main, f), "utf8").split("\n")) {
        if (!l) continue;
        try {
          const r = JSON.parse(l) as { kind?: string; text?: string; date?: string; tid?: string };
          if (!r.text || !r.date || !["user", "reply", "notification"].includes(r.kind ?? "")) continue;
          if (typeof r.tid === "string" && r.tid.startsWith("call.ended:")) continue;
          rows.push({ kind: r.kind!, text: r.text, date: r.date });
        } catch { /* a line being written */ }
      }
    }
  }
  const since = now.getTime() - 36 * 3_600_000;
  const recent = rows.filter(r => new Date(r.date).getTime() >= since).sort((a, b) => a.date.localeCompare(b.date));
  // What the two of them said to each other comes first; the alerts {{DA_NAME}} sent on his own are kept to the last few.
  const said = recent.filter(r => r.kind !== "notification").slice(-n), told = recent.filter(r => r.kind === "notification").slice(-3);
  return [...said, ...told].sort((a, b) => a.date.localeCompare(b.date)).map(r => {
    const spoken = r.text.startsWith("[Spoken on a phone call with {{DA_NAME}}]");
    const who = r.kind === "user" ? (spoken ? "He said (aloud)" : "He texted") : r.kind === "reply" ? "You answered" : "You told him";
    return `- ${dayHm(new Date(r.date), tz)} · ${who}: ${clip(r.text.replace(/^\[Spoken on a phone call with {{DA_NAME}}\]\s*/, "").replace(/\s+/g, " ").trim(), 280)}`;
  }).join("\n");
}

/** F55 ISC-1379: what the two of them did lately through any door, newest first, from the memories kept of each
 *  conversation: when, where, what, and the first lines of what happened. */
export function recentEpisodes(root: string, tz: string, now: Date, n = 8): string {
  const months: string[] = [];
  for (let k = 0; k < 2; k++) { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1)); months.push(join(root, String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, "0"))); }
  const eps = months.flatMap(m => existsSync(m) ? readdirSync(m).filter(f => f.endsWith(".md")).map(f => join(m, f)) : []).map(f => { const md = readFileSync(f, "utf8"); return { md, fm: frontmatter(md) }; })
    // Conversations in the app have their own section above.
    .filter(e => e.fm.ended && e.fm.channel !== "call").sort((a, b) => b.fm.ended!.localeCompare(a.fm.ended!)).slice(0, n);
  return eps.map(e => {
    const bullets = e.md.replace(/^---\n[\s\S]*?\n---/, "").split("\n").filter(l => l.startsWith("- ")).slice(0, 3).map(l => `  ${clip(l, 260)}`).join("\n");
    return `- ${dayHm(new Date(e.fm.ended!), tz)} · ${e.fm.channel ?? "?"} · ${e.fm.title ?? ""}\n${bullets}`;
  }).join("\n");
}

/** Words in a transcript that look like a key or token are never carried into the picture. */
export function maskSecrets(text: string): string {
  return text.replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]+|[A-Za-z0-9_+/=-]{32,})\b/g, "[hidden]");
}

/** The words of one transcript line's message, or "" when it holds none a person typed or read. */
function said(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join(" ");
}

/** F55 ISC-1386: the terminal sessions he is working in right now, newest first: what each is, what he last asked there,
 *  and the last thing said back, read straight from the live transcripts, so the app knows what the terminal is doing
 *  within minutes instead of after a session goes quiet. Only sessions he opened himself count; jobs and agents do not. */
export async function liveTerminal(projects: string, now: Date, withinMs = 3 * 3_600_000, n = 6): Promise<string> {
  if (!existsSync(projects)) return "";
  const files: { f: string; t: number }[] = [];
  for (const d of readdirSync(projects)) {
    const dir = join(projects, d);
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const f = join(dir, name);
      try { const t = statSync(f).mtimeMs; if (now.getTime() - t < withinMs) files.push({ f, t }); } catch { /* gone */ }
    }
  }
  files.sort((a, b) => b.t - a.t);
  const out: string[] = [];
  for (const { f, t } of files) {
    if (out.length >= n) break;
    const file = Bun.file(f);
    const head = await file.slice(0, 40_000).text();
    const rows = (s: string) => s.split("\n").map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as any[];
    const first = rows(head);
    if (!first.some(r => r.entrypoint === "cli")) continue;
    const tail = rows(await file.slice(Math.max(0, file.size - 600_000)).text());
    const title = [...tail, ...first].reverse().find(r => (r.type === "custom-title" && r.customTitle) || (r.type === "ai-title" && r.aiTitle));
    const asked = [...tail].reverse().map(r => r.type === "user" && !r.isMeta ? said(r.message?.content).trim() : "").find(s => s && !s.startsWith("<") && !s.startsWith("[Request interrupted") && !s.startsWith("Caveat:"));
    const answered = [...tail].reverse().map(r => r.type === "assistant" ? said(r.message?.content).trim() : "").find(Boolean);
    if (!asked && !answered) continue;
    const ago = Math.round((now.getTime() - t) / 60_000);
    // Plain words only: the reply format's marks and table pipes mean nothing read aloud.
    const clean = (s: string, max: number) => clip(maskSecrets(s.replace(/[◆*`|#]+/g, " ").replace(/\s+/g, " ").trim()), max);
    out.push([`- ${title?.customTitle ?? title?.aiTitle ?? "A terminal session"} (active ${ago < 2 ? "just now" : `${ago} min ago`})`,
      asked ? `  He last asked there: ${clean(asked, 260)}` : "", answered ? `  Last said there: ${clean(answered, 360)}` : ""].filter(Boolean).join("\n"));
  }
  return out.join("\n");
}

interface MatterRow { id?: string; title?: string; state?: string; stage?: string; next?: string; money?: string; dates?: { label?: string; when?: string }[]; updated?: string }
/** F55 ISC-1380: each matter whole (its stage, its next step and its dates as written, nothing cut mid-word), with the
 *  day it was last updated, so a note that has gone old can be told from one that is current. */
export function matterLines(json: string, max = 12): string {
  const rows = JSON.parse(json) as MatterRow[];
  if (!Array.isArray(rows)) throw new Error("not a list");
  return rows.slice(0, max).map(m => {
    const dates = (m.dates ?? []).filter(d => d.label && d.when).map(d => `${d.label} ${d.when}`).join("; ");
    return [`- ${m.title ?? "(untitled)"} (${m.state ?? "open"}${m.updated ? `, note last updated ${m.updated.slice(0, 10)}` : ""})`,
      m.stage ? `  Where it stands: ${clip(m.stage, 260)}` : "", m.next ? `  Next step as last noted: ${clip(m.next, 260)}` : "", dates ? `  Dates: ${dates}` : ""].filter(Boolean).join("\n");
  }).join("\n");
}
/** Matters finished or dropped in the last days: named so they are never raised as still to do. */
export function finishedMatters(json: string, now: Date, days = 4): string {
  const rows = JSON.parse(json) as MatterRow[];
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  return rows.filter(m => (m.state === "done" || m.state === "dropped") && (m.updated ?? "") >= since).slice(0, 10).map(m => `- ${m.title} (${m.state}${m.updated ? ` ${m.updated.slice(0, 10)}` : ""})`).join("\n");
}

/** The matters roster tool. Optional: a maintainer tool the public release does not ship (classification.txt marks it private). */
export const MATTERS_TOOL = "LIFEOS/TOOLS/Matters.ts"; // private: not in the public release, so every use checks existsSync first

/**
 * The live sources, read from the install at run time. Nothing of the principal's is written in this file.
 * Two are optional integrations. The calendar is the skill USER config names for the calendar role (PRIVATE_SKILL_NAMES):
 * with no role set there is no calendar section; with one set whose reader is missing, the section fails and is named
 * unavailable like any failed source (ISC-580). The matters sections exist only where MATTERS_TOOL is installed. An
 * install without an integration is not told a door is "unavailable right now" that it never had.
 */
export function talkPackSources(root: string, tz: string, now: Date = new Date()): PackSource[] {
  const user = (...p: string[]) => readFileSync(join(root, "LIFEOS", "USER", ...p), "utf8");
  const dayStart = startOfDay(now, tz).toISOString();
  const twoDays = new Date(now.getTime() + 48 * 3_600_000).toISOString();
  const calendarSkill = PRIVATE_SKILL_NAMES.calendar;
  const gcal = calendarSkill ? join(root, "skills", calendarSkill, "Tools", "gcal.ts") : "";
  const hasMatters = existsSync(join(root, MATTERS_TOOL));
  return [
    // Who he is and who {{DA_NAME}} is change rarely; they come first so the Worker's cached prompt keeps its long head.
    { title: "Who you are", cap: 2_400, run: async () => section(user("DIGITAL_ASSISTANT", "DA_IDENTITY.md"), "## Personality", 2_400) },
    { title: "How you talk to him", cap: 2_600, run: async () => section(user("DIGITAL_ASSISTANT", "DA_IDENTITY.md"), "### How I talk to {{PRINCIPAL_NAME}}", 2_600) },
    { title: "Your settings", cap: 1_000, run: async () => section(user("DIGITAL_ASSISTANT", "DA_IDENTITY.md"), "### Settings", 1_000) },
    { title: "Who he is", cap: 1_600, run: async () => section(user("PRINCIPAL", "PRINCIPAL_IDENTITY.md"), "## Quick Reference", 2_000).split("\n").filter(l => !/address and phone/i.test(l)).join("\n") },
    { title: "Where he is", cap: 300, run: async () => {
      const j = JSON.parse(await out(root, ["LIFEOS/LOCATION/Location.ts", "now", "--json"])) as { name?: string; at_home?: boolean; stale?: boolean; fallback?: boolean; distance_home_km?: number };
      if (!j.name) throw new Error("no place");
      return `${j.name}${j.at_home ? ", at home" : typeof j.distance_home_km === "number" ? `, ${j.distance_home_km} km from home` : ""}${j.stale || j.fallback ? " (this fix is old; say so if it matters)" : ""}`;
    } },
    ...(gcal ? [{ title: "His calendar, from this morning through tomorrow", cap: 2_400, ms: 12_000, run: async () => {
      if (!existsSync(gcal)) throw new Error(`no calendar reader installed (${gcal} is absent)`);
      return calendarLines(await out(root, [gcal, "list", "--from", dayStart, "--to", twoDays], 12_000), tz);
    } }] : []),
    { title: "Your last conversations with him in this app, newest first (what was said then; where your own words there disagree with the calendar or a matter's note, those win)", cap: 4_200, run: async () => appConversations(join(root, "LIFEOS", "MEMORY", "CALLS", loadLifeosConfig().da.name.toLowerCase()), tz, now) },
    { title: "What he is doing in the terminal right now, newest first (live sessions with you there)", cap: 3_600, ms: 8_000, run: async () => (await liveTerminal(join(root, "projects"), now)) || "No terminal sessions in the last three hours." },
    { title: "Your recent texts with him, oldest first", cap: 3_400, run: async () => recentTexts(join(root, "LIFEOS", "USER", "RELAY", "thread"), tz, now) },
    { title: "What the two of you did lately, through any door, newest first", cap: 4_200, run: async () => recentEpisodes(join(root, "LIFEOS", "MEMORY", "MEMENTO", "episodes"), tz, now) },
    ...(hasMatters ? [
      { title: "Open matters in his life, soonest first (notes; each says when it was last updated)", cap: 5_200, ms: 20_000, run: async () => matterLines(await out(root, [MATTERS_TOOL, "list", "--json"], 20_000)) },
      { title: "Finished lately: never raise these as still to do", cap: 900, ms: 20_000, run: async () => finishedMatters(await out(root, [MATTERS_TOOL, "list", "--all", "--json"], 20_000), now) || "Nothing marked finished in the last few days." },
    ] : []),
  ];
}

export const LIFEOS_ROOT = resolve(import.meta.dir, "..", "..", "..");
