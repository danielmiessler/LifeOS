#!/usr/bin/env bun
/**
 * Memento.ts — the DA's memory of its conversations with the principal (Memento ISA; doc
 * LIFEOS/DOCUMENTATION/Memento/MementoSystem.md).
 *
 *   bun LIFEOS/MEMENTO/Memento.ts sync [--since 7d|all] [--dry-run] [--limit N] [--redo text,terminal] [--json] [--event]
 *   bun LIFEOS/MEMENTO/Memento.ts recall "<words>" [--json]
 *   bun LIFEOS/MEMENTO/Memento.ts open <episode path | source>
 *   bun LIFEOS/MEMENTO/Memento.ts turn "<words>" [--json]          the exact moment: session, line, date, words (ISC-23)
 *   bun LIFEOS/MEMENTO/Memento.ts open <session id> --around <line> [--window N]   the turns around one moment (ISC-24)
 *   bun LIFEOS/MEMENTO/Memento.ts recent
 *   bun LIFEOS/MEMENTO/Memento.ts check [--json]
 *   bun LIFEOS/MEMENTO/Memento.ts rebuild --into <dir>
 *   bun LIFEOS/MEMENTO/Memento.ts eval [--make N]      "remember when" recall@3 over real memories (ISC-14)
 *   bun LIFEOS/MEMENTO/Memento.ts eval --turns [--make N]   exact-moment recall@3 over real turns (ISC-25)
 *
 * Exit codes: 0 ok, 1 a check or run failed, 2 bad usage.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { rowById, scan } from "../REPLAY/index.ts";
import { writeEvent } from "../REPLAY/index.ts";
import {
  type Episode, type Stored, displayZone, episodeRelPath, scrub, findBySource, listEpisodes, localParts, mementoDir, parseEpisode, privacyProblems,
  rebuildFromRecord, recall, search, shapeProblems, terms, writeEpisode, writeMonth, writeRecent,
} from "./lib.ts";
import { makeTurnEval, openAround, recallTurn, runTurnEval, type TurnCase } from "./turns.ts";
import { callEpisodes, callSessionIds, isPrincipalLine, type Keyworder, keywordsFor, keywordsFrom, memoryRoot, noteDays, type Pending, projectsDir, readSession, sessionsDue, speakers, SUMMARY_LANE, summarize, type Summarize, textDays, textRows } from "./sources.ts";

const DAY = 86_400_000;

function sinceMs(arg: string | undefined, now: number): number {
  if (!arg || arg === "all") return arg === "all" ? 0 : now - 7 * DAY;
  const m = /^(\d+)d$/.exec(arg);
  if (!m) throw new Error(`--since takes Nd or all, got ${arg}`);
  return now - Number(m[1]) * DAY;
}

export interface SyncResult { calls: number; texts: number; terminal: number; notes: number; unchanged: number; failed: string[]; due: number; months: string[] }

/** One pass: write every episode that is due, then the recent list and the pages of closed months touched. */
export async function sync(opts: { since?: number; dryRun?: boolean; limit?: number; summarizer?: Summarize; keyworder?: Keyworder; now?: number; concurrency?: number; redo?: string[] } = {}): Promise<SyncResult> {
  const now = opts.now ?? Date.now();
  const since = opts.since ?? now - 7 * DAY;
  const res: SyncResult = { calls: 0, texts: 0, terminal: 0, notes: 0, unchanged: 0, failed: [], due: 0, months: [] };
  const touched = new Set<string>();
  const stored = new Map(listEpisodes().map((s) => [s.episode.source, s.episode]));

  // Calls carry their own summary, never re-summarized; keywords come from one model call per call, kept after (ISC-5).
  const calls = callEpisodes();
  const keyworder = opts.keyworder ?? keywordsFor;
  if (opts.dryRun) for (const e of calls) { if (!stored.get(e.source)?.keywords?.length) res.due++; }
  else {
    let nextCall = 0;
    const callWorker = async () => {
      while (nextCall < calls.length) {
        const e = calls[nextCall++]!;
        try {
          let keywords = stored.get(e.source)?.keywords ?? [];
          if (!keywords.length) {
            // A failed keyword call is recorded and the next sync asks again; the call is still written, so it stays recallable by its summary.
            try { keywords = await keyworder(`${e.title}\n${e.bullets.join("\n")}\n\n${callTranscript(e)}`); } catch (err) { res.failed.push(`${e.source}: keywords: ${String(err).slice(0, 160)}`); }
          }
          const w = writeEpisode(keywords.length ? { ...e, keywords } : e);
          if (w.changed) { res.calls++; touched.add(localParts(e.started).date.slice(0, 7)); } else res.unchanged++;
        } catch (err) { res.failed.push(`${e.source}: ${String(err).slice(0, 160)}`); }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, callWorker));
  }

  // Texts and sessions need a summary; skip any whose stored episode already ends where the conversation ends.
  const fromDate = new Date(since).toISOString().slice(0, 10);
  const pending: Pending[] = [...textDays(textRows(fromDate), now), ...sessionsDue(since, callSessionIds(calls), now), ...noteDays(mementoDir())]
    .filter((p) => opts.redo?.includes(p.channel) || stored.get(p.source)?.ended !== p.ended)
    .sort((a, b) => Date.parse(b.ended) - Date.parse(a.ended));
  const todo = opts.limit ? pending.slice(0, opts.limit) : pending;
  res.due += pending.length;
  if (opts.dryRun) return res;

  const summarizer = opts.summarizer ?? summarize;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const p = todo[next++]!;
      try {
        const s = await summarizer(p.transcript, p.channel);
        if (!s || s.bullets.length === 0) { res.failed.push(`${p.source}: no summary`); continue; }
        const e: Episode = { channel: p.channel, source: p.source, started: p.started, ended: p.ended, title: s.title, topics: s.topics, ...(s.keywords?.length ? { keywords: s.keywords } : {}), bullets: s.bullets, raw: p.raw };
        const w = writeEpisode(e);
        if (w.changed) { res[p.channel === "text" ? "texts" : p.channel === "note" ? "notes" : "terminal"]++; touched.add(localParts(e.started).date.slice(0, 7)); } else res.unchanged++;
      } catch (err) { res.failed.push(`${p.source}: ${String(err).slice(0, 160)}`); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, worker));

  writeRecent();
  const thisMonth = localParts(new Date(now).toISOString()).date.slice(0, 7);
  for (const m of touched) if (m < thisMonth) { writeMonth(m); res.months.push(m); }
  return res;
}

/** A call record's transcript section, scrubbed and capped, for its keywords. */
function callTranscript(e: Episode): string {
  const ptr = e.raw.find((r) => r.startsWith("call-record:"));
  const text = (ptr && resolvePointer(ptr, { full: true })) || "";
  return scrub((/## Transcript\n([\s\S]*)$/.exec(text)?.[1] ?? "").slice(0, 12_000));
}

// ── open: the full record behind an episode (ISC-13) ────────────────────────────────────────────────────────────────

function sessionPath(id: string): string | null {
  const root = projectsDir();
  if (!existsSync(root)) return null;
  for (const d of readdirSync(root)) { const p = join(root, d, `${id}.jsonl`); if (existsSync(p)) return p; }
  return null;
}

/** Resolves one pointer to the text it points at, or null when it does not open (ISC-2). */
export function resolvePointer(ptr: string, opts: { full?: boolean } = {}): string | null {
  const [kind, ...rest] = ptr.split(":");
  const val = rest.join(":");
  if (kind === "call-record") { const p = join(memoryRoot(), val); return existsSync(p) ? (opts.full ? readFileSync(p, "utf8") : p) : null; }
  if (kind === "session") return sessionPath(val);
  if (kind === "note") { const p = resolve(mementoDir(), val); return p.startsWith(resolve(mementoDir(), "raw") + "/") && existsSync(p) ? (opts.full ? readFileSync(p, "utf8") : p) : null; }
  if (kind === "statvs") { const r = rowById(val); return r ? (opts.full ? JSON.stringify(r.data) : r.id) : null; }
  return null;
}

/** The exact words of a conversation, from the record its episode points to. */
export function openEpisode(e: Episode): string {
  if (e.channel === "call") {
    const ptr = e.raw.find((r) => r.startsWith("call-record:"));
    return (ptr && resolvePointer(ptr, { full: true })) || "(the call record does not open)";
  }
  if (e.channel === "text") {
    // Follow the episode's own pointers: every line of the principal's thread from its first row to its last (checker D6).
    const ids = e.raw.filter((r) => r.startsWith("statvs:")).map((r) => rowById(r.slice(7)));
    const first = ids[0], last = ids[ids.length - 1];
    if (!first || !last) return "(the text rows do not open)";
    const rows = scan({ streams: ["relay"], classes: ["personal"], fromDate: first.ts.slice(0, 10) }).rows
      .filter((r) => r.stream === "relay" && isPrincipalLine(r) && r.ts >= first.ts && r.ts <= last.ts);
    const who = speakers();
    return rows.map((r) => { const d = r.data as { event?: string; text?: string }; return `${localParts(r.ts, displayZone()).time} ${d.event === "text_in" ? who.principal : who.da}: ${d.text}`; }).join("\n");
  }
  if (e.channel === "note") {
    const note = e.raw.find((r) => r.startsWith("note:"));
    return (note && resolvePointer(note, { full: true })) || "(the note does not open)";
  }
  const ptr = e.raw.find((r) => r.startsWith("session:"));
  const p = ptr ? resolvePointer(ptr) : null;
  if (!p) return "(the session transcript does not open)";
  return readSession(p).transcript;
}

// ── check (ISC-1, ISC-2, ISC-17) ────────────────────────────────────────────────────────────────────────────────────

export function check(stored: Stored[] = listEpisodes()): { episodes: number; problems: string[] } {
  const problems: string[] = [];
  for (const s of stored) {
    for (const p of shapeProblems(s.episode)) problems.push(`${s.path}: ${p}`);
    if (s.path !== episodeRelPath(s.episode)) problems.push(`${s.path}: not at its own path`);
    for (const r of s.episode.raw) if (resolvePointer(r) === null) problems.push(`${s.path}: pointer does not open: ${r.split(":")[0]}`);
    for (const p of privacyProblems(readFileSync(join(mementoDir(), s.path), "utf8"))) problems.push(`${s.path}: carries a ${p}`);
  }
  return { episodes: stored.length, problems };
}

// ── eval: "remember when" recall (ISC-14) ────────────────────────────────────────────────────────────────────────────

export const evalPath = (): string => join(mementoDir(), "eval", "remember-when.jsonl");
export interface EvalCase { q: string; source: string }

function questionSystem(who = speakers()): string {
  return `You write one question ${who.principal} might ask his AI assistant ${who.da} weeks later to recall a past conversation, in the casual way a person asks a friend ("remember when we…", "what did we decide about…", "that time we talked about…").
You are shown ONE fact from that conversation and a list of FORBIDDEN words. Paraphrase the fact in everyday words and use none of the forbidden words. Return only JSON: {"q": string}.`;
}

/** Title words a question may not use, so the eval tests recall from a paraphrase, not a title match (checker D7). */
export function titleWords(title: string): string[] { return terms(title).filter((w) => w.length >= 4); }
export function sharesTitleWord(q: string, title: string): boolean {
  const t = titleWords(title);
  return terms(q).some((w) => t.some((x) => w === x || (w.length >= 5 && x.startsWith(w)) || (x.length >= 5 && w.startsWith(x))));
}

/** Writes the question set: one paraphrased question per sampled episode, from a single bullet, never the title. */
export async function makeEval(n: number, summarizer?: (system: string, user: string) => Promise<string | null>): Promise<EvalCase[]> {
  const { createHash } = await import("node:crypto");
  const all = listEpisodes().filter((s) => s.episode.bullets.length > 0);
  const order = (xs: Stored[]) => [...xs].sort((a, b) => createHash("sha256").update(a.episode.source).digest("hex").localeCompare(createHash("sha256").update(b.episode.source).digest("hex")));
  // Every call and text day (they are few), a quarter of the set from the pre-Memento notes, terminal sessions for the rest.
  const by = (c: string) => order(all.filter((s) => s.episode.channel === c));
  const fixed = [...by("call"), ...by("text")];
  const notes = by("note").slice(0, Math.round(n / 4));
  const pick = [...fixed, ...notes, ...by("terminal")].slice(0, n);
  const ask = summarizer ?? (async (system: string, user: string) => {
    const { inference } = await import("../TOOLS/Inference.ts");
    const r = await inference({ systemPrompt: system, userPrompt: user, ...SUMMARY_LANE, expectJson: true, persistSession: false, timeout: 60_000 });
    const p = (r.parsed ?? null) as { q?: unknown } | null;
    return r.success && typeof p?.q === "string" ? p.q : null;
  });
  const out: EvalCase[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < pick.length) {
      const s = pick[i++]!;
      const fact = s.episode.bullets[Number.parseInt(createHash("sha256").update(s.episode.source).digest("hex").slice(0, 4), 16) % s.episode.bullets.length]!;
      const user = `FORBIDDEN words: ${titleWords(s.episode.title).join(", ")}\nFact: ${fact}`;
      let q = await ask(questionSystem(), user);
      if (q && sharesTitleWord(q, s.episode.title)) q = await ask(questionSystem(), `${user}\nYour last try used a forbidden word. Use none of them.`);
      if (q && !sharesTitleWord(q, s.episode.title)) out.push({ q, source: s.episode.source });
    }
  }));
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(mementoDir(), "eval"), { recursive: true, mode: 0o700 });
  writeFileSync(evalPath(), out.map((c) => JSON.stringify(c)).join("\n") + "\n", { mode: 0o600 });
  return out;
}

/** recall@3: the share of questions whose conversation is among the top three memories. */
export async function runEval(cases: EvalCase[], stored: Stored[] = listEpisodes(), find: (q: string, s: Stored[]) => Promise<{ hits: { episode: Episode }[]; judged: boolean }> = (q, s) => recall(q, s, { limit: 3 })): Promise<{ cases: number; hits: number; recall3: number; misses: EvalCase[]; unjudged: number }> {
  const misses: EvalCase[] = [];
  let hits = 0, next = 0, unjudged = 0;
  // The real recall path, a few questions at a time.
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < cases.length) {
      const c = cases[next++]!;
      const got = await find(c.q, stored);
      if (!got.judged) unjudged++;
      if (got.hits.slice(0, 3).some((h) => h.episode.source === c.source)) hits++;
      else misses.push(c);
    }
  }));
  return { cases: cases.length, hits, recall3: cases.length ? hits / cases.length : 0, misses, unjudged };
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

async function main(argv: string[]): Promise<number> {
  const flag = (n: string) => argv.includes(n);
  const val = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const json = flag("--json");
  switch (argv[0]) {
    case "sync": {
      const now = Date.now();
      const r = await sync({ since: sinceMs(val("--since"), now), dryRun: flag("--dry-run"), ...(val("--limit") ? { limit: Number(val("--limit")) } : {}), ...(val("--redo") ? { redo: val("--redo")!.split(",") } : {}) });
      if (flag("--event")) {
        writeEvent({ source: "memento", ts: new Date().toISOString(), kind: "other", severity: r.failed.length ? "low" : "info", title: `Memento sync: ${r.calls + r.texts + r.terminal} new memories`, summary: `calls ${r.calls}, text days ${r.texts}, terminal ${r.terminal}, unchanged ${r.unchanged}, failed ${r.failed.length}${r.failed.length ? `: ${r.failed.slice(0, 3).join("; ")}` : ""}`.slice(0, 1000), privacy_class: "personal", dedup_key: `memento-sync-${new Date().toISOString().slice(0, 13)}` } as Parameters<typeof writeEvent>[0]);
      }
      console.log(json ? JSON.stringify(r) : `memento sync: ${r.calls} calls, ${r.texts} text days, ${r.terminal} sessions, ${r.notes} notes written; ${r.unchanged} unchanged; ${r.due} due; ${r.failed.length} failed${r.failed.length ? `\n  ${r.failed.join("\n  ")}` : ""}`);
      return r.failed.length && r.calls + r.texts + r.terminal === 0 && r.due > 0 ? 1 : 0;
    }
    case "recall": {
      const query = argv.slice(1).filter((a) => !a.startsWith("--")).join(" ");
      if (!query) { console.error("usage: Memento.ts recall \"<words>\""); return 2; }
      const found = await recall(query, listEpisodes());
      const hits = found.hits;
      if (!found.judged) console.error(`(ranked by keywords only; the judgment layer did not answer: ${found.note})`);
      if (json) { console.log(JSON.stringify(hits)); return 0; }
      if (hits.length === 0) { console.log(`no memory matches "${query}"`); return 0; }
      for (const h of hits) {
        const { date, time } = localParts(h.episode.started);
        console.log(`${date} ${time} · ${h.episode.channel} · ${h.episode.title}\n${h.episode.bullets.map((b) => `  - ${b}`).join("\n")}\n  open: bun LIFEOS/MEMENTO/Memento.ts open ${h.path}\n`);
      }
      return 0;
    }
    case "turn": {
      const query = argv.slice(1).filter((a) => !a.startsWith("--")).join(" ");
      if (!query) { console.error("usage: Memento.ts turn \"<words>\""); return 2; }
      const found = await recallTurn(query);
      if (!found.judged) console.error(`(ranked by keywords only; the judgment layer did not answer: ${found.note})`);
      if (json) { console.log(JSON.stringify(found.hits)); return 0; }
      if (!found.hits.length) { console.log(`no moment matches "${query}"`); return 0; }
      for (const t of found.hits) {
        const { date, time } = localParts(t.when);
        console.log(`${date} ${time} · ${t.title}\n  "${t.said.slice(0, 300)}"\n  open: bun LIFEOS/MEMENTO/Memento.ts open ${t.session} --around ${t.line}\n`);
      }
      return 0;
    }
    case "open": {
      const key = argv[1];
      if (!key) { console.error("usage: Memento.ts open <episode path | source> | <session id> --around <line> [--window N]"); return 2; }
      if (val("--around")) {
        const line = Number(val("--around")), w = val("--window") ? Number(val("--window")) : 6;
        if (!Number.isInteger(line) || line < 1 || !Number.isFinite(w)) { console.error("--around takes a line number, --window a count"); return 2; }
        const out = openAround(key, line, w);
        if (out === null) { console.error(`no turn at line ${line} of session ${key}`); return 1; }
        console.log(out);
        return 0;
      }
      const abs = resolve(mementoDir(), key);
      const inside = abs.startsWith(resolve(mementoDir(), "episodes") + "/") && abs.endsWith(".md");
      const s = inside && existsSync(abs) ? { episode: parseEpisode(readFileSync(abs, "utf8"))! } : findBySource(key);
      if (!s?.episode) { console.error(`no episode ${key}`); return 1; }
      console.log(openEpisode(s.episode));
      return 0;
    }
    case "recent": console.log(writeRecent()); return 0;
    case "check": {
      const r = check();
      console.log(json ? JSON.stringify(r) : `memento check: ${r.episodes} episodes, ${r.problems.length} problems${r.problems.length ? `\n  ${r.problems.join("\n  ")}` : ""}`);
      return r.problems.length ? 1 : 0;
    }
    case "rebuild": {
      const into = val("--into");
      if (!into) { console.error("usage: Memento.ts rebuild --into <dir>"); return 2; }
      console.log(JSON.stringify(rebuildFromRecord(into)));
      return 0;
    }
    case "eval": {
      if (flag("--turns")) {
        const path = join(mementoDir(), "eval", "remember-moment.jsonl");
        if (val("--make")) { const made = await makeTurnEval(Number(val("--make")), path); console.log(`wrote ${made.length} questions to ${path}`); }
        if (!existsSync(path)) { console.error("no moment question set yet: run eval --turns --make 40"); return 1; }
        const cases = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as TurnCase);
        const r = await runTurnEval(cases);
        console.log(json ? JSON.stringify(r) : `memento moment eval: recall@3 ${(r.recall3 * 100).toFixed(1)}% (${r.hits}/${r.cases}), threshold 80%`);
        if (r.unjudged) { console.error(`memento moment eval: ${r.unjudged} of ${r.cases} recalls were not judged; no result`); return 1; }
        return r.recall3 >= 0.8 ? 0 : 1;
      }
      if (val("--make")) { const made = await makeEval(Number(val("--make"))); console.log(`wrote ${made.length} questions to ${evalPath()}`); }
      if (!existsSync(evalPath())) { console.error("no question set yet: run eval --make 40"); return 1; }
      const cases = readFileSync(evalPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as EvalCase);
      const r = await runEval(cases);
      console.log(json ? JSON.stringify(r) : `memento eval: recall@3 ${(r.recall3 * 100).toFixed(1)}% (${r.hits}/${r.cases}), threshold 90%${r.misses.length ? `\n  missed: ${r.misses.map((m) => m.q).join("\n  missed: ")}` : ""}`);
      // A run where the judgment layer did not answer measured the keyword stage only: it is not a result (an unavailable check is never a pass).
      if (r.unjudged) { console.error(`memento eval: ${r.unjudged} of ${r.cases} recalls were not judged; no result`); return 1; }
      return r.recall3 >= 0.9 ? 0 : 1;
    }
    default:
      console.error("usage: Memento.ts sync|recall|turn|open|recent|check|rebuild|eval (see the file header)");
      return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
