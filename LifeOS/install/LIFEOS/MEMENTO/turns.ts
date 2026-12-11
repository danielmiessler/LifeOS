/**
 * turns.ts — exact-moment recall (Memento ISA F4, ISC-23..25): "remember when I said…" lands on the turn itself, not
 * only on the conversation. The principal's own turns are read from the session transcripts at query time and never
 * copied into a store (an episode points to its record; the record is not duplicated). Two stages, like episode
 * recall: keyword (BM25) search over the turns plus a model's guess at the words used keeps 30 candidates, then Assay's
 * judgment layer (caller `memento-turn-recall`, ranking only) orders them by meaning. `openAround` then reads a
 * bounded window of the conversation around the turn, so the exact words come back without loading a whole transcript.
 *
 * Turn-level search can recover a relevant exchange when a paraphrase shares few keywords with it.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Stored, listEpisodes, localParts, scrub, expandQuery } from "./lib.ts";
import { projectsDir, speakers } from "./sources.ts";
import { loadLifeosConfig } from "../TOOLS/LifeosConfig.ts";

export const TURN_CANDIDATES = 30;
// A compaction summary arrives as a user line but is the harness speaking, not the principal.
const NOT_A_PROMPT = /^(<(command-|local-command|system-reminder|task-notification|bash-|user-prompt-submit-hook)|Base directory for this skill|\[SYSTEM|This session is being continued from a previous conversation)/;
const STOP = new Set("the and that this with from have what were when your about there their would could should which into they them then than been just like also some only over more most very will make made does did done want need know think remember time thing things where while after before because those these something you are was for not but can all get one how why its it's i'm don't".split(" "));
export const turnTerms = (s: string): string[] => (s.toLowerCase().match(/[a-z][a-z0-9'-]{2,}/g) ?? []).filter((w) => !STOP.has(w));

export interface Turn { session: string; line: number; when: string; title: string; episode: string; said: string }
interface Indexed extends Turn { tf: Map<string, number>; len: number }

/** Every transcript under the projects folder by session id, found in one directory walk. */
function transcripts(root = projectsDir()): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(root)) return out;
  for (const d of readdirSync(root)) {
    let files: string[] = [];
    try { files = readdirSync(join(root, d)); } catch { continue; }
    for (const f of files) if (f.endsWith(".jsonl")) out.set(f.slice(0, -6), join(root, d, f));
  }
  return out;
}

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const blocks = content as { type?: string; text?: string }[];
  if (blocks.some((b) => b.type === "tool_result")) return "";
  return blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n");
}

/** The principal's turns of every terminal conversation that has an episode, read from the transcripts (ISC-23: no copy). */
export function principalTurns(stored: Stored[] = listEpisodes()): Turn[] {
  const paths = transcripts();
  const out: Turn[] = [];
  for (const s of stored) {
    if (s.episode.channel !== "terminal") continue;
    const id = (s.episode.raw.find((r) => r.startsWith("session:")) ?? "").slice(8);
    const p = id ? paths.get(id) : undefined;
    if (!p) continue;
    readFileSync(p, "utf8").split("\n").forEach((raw, i) => {
      if (!raw.includes('"type":"user"')) return;
      let j: { type?: string; isSidechain?: boolean; isMeta?: boolean; isCompactSummary?: boolean; timestamp?: string; message?: { content?: unknown } };
      try { j = JSON.parse(raw); } catch { return; }
      if (j.type !== "user" || j.isSidechain || j.isMeta || j.isCompactSummary) return;
      const t = userText(j.message?.content).trim();
      if (!t || NOT_A_PROMPT.test(t)) return;
      out.push({ session: id, line: i + 1, when: j.timestamp ?? s.episode.started, title: s.episode.title, episode: s.path, said: scrub(t.replace(/\s+/g, " ").slice(0, 1200)) });
    });
  }
  return out;
}

/** BM25 over the turns; returns the best `limit` turns with any query word. */
export function searchTurns(query: string, turns: Turn[], limit = TURN_CANDIDATES): Turn[] {
  const rows: Indexed[] = turns.map((t) => { const tk = turnTerms(t.said); const tf = new Map<string, number>(); for (const w of tk) tf.set(w, (tf.get(w) ?? 0) + 1); return { ...t, tf, len: tk.length }; });
  if (!rows.length) return [];
  const df = new Map<string, number>();
  for (const r of rows) for (const w of r.tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const n = rows.length, avg = rows.reduce((a, r) => a + r.len, 0) / n || 1;
  const qs = [...new Set(turnTerms(query))];
  return rows.map((r) => {
    let s = 0;
    for (const w of qs) { const f = r.tf.get(w); if (!f) continue; const d = df.get(w)!; s += Math.log(1 + (n - d + 0.5) / (d + 0.5)) * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * r.len / avg)); }
    return { r, s };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, limit).map(({ r }) => ({ session: r.session, line: r.line, when: r.when, title: r.title, episode: r.episode, said: r.said }));
}

export interface TurnRecalled { hits: Turn[]; judged: boolean; note?: string }

/** ISC-23: keyword candidates, then the judgment layer orders them. Never silent about an unjudged ranking. */
export async function recallTurn(query: string, opts: { limit?: number; turns?: Turn[]; expand?: (q: string) => Promise<string[]>; judge?: boolean } = {}): Promise<TurnRecalled> {
  if (!query.trim()) return { hits: [], judged: true };
  const turns = opts.turns ?? principalTurns();
  if (!turns.length) return { hits: [], judged: true };
  const extra = await (opts.expand ?? expandQuery)(query);
  const cand = searchTurns([query, ...extra].join(" "), turns);
  const limit = opts.limit ?? 5;
  if (cand.length <= 1 || opts.judge === false) return { hits: cand.slice(0, limit), judged: cand.length <= 1 };
  try {
    const { rank } = await import("../ASSAY/Chain.ts");
    const who = speakers();
    const ranked = await rank(
      cand.map((t, i) => ({ i, when: localParts(t.when).date, conversation: t.title, said: t.said.slice(0, 600) })),
      "is_recalled_moment",
      `${who.principal} asked ${who.da} to recall a moment from a past conversation: "${query.replace(/"/g, "'")}". Is this the thing ${who.principal} said that he means?`,
      { caller: "memento-turn-recall" },
    );
    const errors = ranked.filter((r) => r.error);
    if (errors.length === ranked.length) return { hits: cand.slice(0, limit), judged: false, note: errors[0]!.error ?? "no answer" };
    return { hits: ranked.map((r) => cand[(r.item as { i: number }).i]!).slice(0, limit), judged: true, ...(errors.length ? { note: `${errors.length} of ${ranked.length} not judged` } : {}) };
  } catch (e) {
    return { hits: cand.slice(0, limit), judged: false, note: String(e).slice(0, 160) };
  }
}

export const WINDOW_MAX = 20;
const TURN_CHARS = 1500;

/** ISC-24: the conversation around one turn, at most `window` turns each side, each turn cut to TURN_CHARS. */
export function openAround(session: string, line: number, window = 6): string | null {
  const p = transcripts().get(session);
  if (!p) return null;
  const w = Math.max(0, Math.min(WINDOW_MAX, window));
  const who = speakers();
  const turns: { line: number; text: string }[] = [];
  readFileSync(p, "utf8").split("\n").forEach((raw, i) => {
    if (!raw) return;
    let j: { type?: string; isSidechain?: boolean; isMeta?: boolean; timestamp?: string; message?: { content?: unknown } };
    try { j = JSON.parse(raw); } catch { return; }
    if (j.isSidechain || j.isMeta || (j.type !== "user" && j.type !== "assistant")) return;
    const c = j.message?.content;
    const t = (j.type === "user" ? userText(c) : Array.isArray(c) ? (c as { type?: string; text?: string }[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "").trim();
    if (!t || NOT_A_PROMPT.test(t)) return;
    const time = j.timestamp ? localParts(j.timestamp).time + " " : "";
    turns.push({ line: i + 1, text: `${i + 1 === line ? "▶ " : ""}${time}${j.type === "user" ? who.principal : who.da}: ${scrub(t.replace(/\s+/g, " ").slice(0, TURN_CHARS))}` });
  });
  const at = turns.findIndex((t) => t.line >= line);
  if (at < 0) return null;
  return turns.slice(Math.max(0, at - w), at + w + 1).map((t) => t.text).join("\n");
}

// ── eval (ISC-25): exact-moment recall@3 over real turns ───────────────────────────────────────────────────────────

export interface TurnCase { q: string; session: string; line: number }

/** turn recall@3: the share of questions whose exact turn is among the top three. */
export async function runTurnEval(cases: TurnCase[], find?: (q: string) => Promise<TurnRecalled>): Promise<{ cases: number; hits: number; recall3: number; unjudged: number; misses: string[] }> {
  // The transcripts are read once for the whole set, not once per question.
  let turns: Turn[] | undefined;
  const ask = find ?? ((q: string) => recallTurn(q, { limit: 3, turns: (turns ??= principalTurns()) }));
  let hits = 0, unjudged = 0, next = 0;
  const misses: string[] = [];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < cases.length) {
      const c = cases[next++]!;
      const r = await ask(c.q);
      if (!r.judged) unjudged++;
      if (r.hits.slice(0, 3).some((h) => h.session === c.session && h.line === c.line)) hits++; else misses.push(c.q);
    }
  }));
  return { cases: cases.length, hits, recall3: cases.length ? hits / cases.length : 0, unjudged, misses };
}

const MOMENT_SYSTEM = `Write one casual question someone might ask their assistant weeks later to recall a specific moment in a past conversation. You see one thing the speaker said and a list of forbidden words. Paraphrase it in everyday words without using any forbidden words. Make it specific enough that only that moment fits. Return JSON with one string field named q.`;

/** Writes the moment question set. Provider-bound generation requires consent to send sampled turn text. */
export async function makeTurnEval(n: number, path: string, ask?: (system: string, user: string) => Promise<string | null>): Promise<TurnCase[]> {
  const { createHash } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const h = (s: string) => createHash("sha256").update(s).digest("hex");
  if (!ask) {
    let config: unknown;
    try { config = loadLifeosConfig().integrations.memento; } catch { /* deny unless configured */ }
    if (!config || typeof config !== "object" || !("allowRemoteTurnEval" in config) || config.allowRemoteTurnEval !== true) {
      throw new Error("Set integrations.memento.allowRemoteTurnEval in USER config to send sampled turns to the model provider");
    }
  }
  const call = ask ?? (async (system: string, user: string) => {
    const { inference } = await import("../TOOLS/Inference.ts");
    const { SUMMARY_LANE } = await import("./sources.ts");
    const r = await inference({ systemPrompt: system, userPrompt: user, ...SUMMARY_LANE, expectJson: true, persistSession: false, timeout: 60_000 });
    const p = (r.parsed ?? null) as { q?: unknown } | null;
    return r.success && typeof p?.q === "string" ? p.q : null;
  });
  const bySession = new Map<string, Turn[]>();
  for (const t of principalTurns()) if (t.said.length >= 60 && t.said.length <= 700) (bySession.get(t.session) ?? bySession.set(t.session, []).get(t.session)!).push(t);
  const out: TurnCase[] = [];
  for (const [session, ts] of [...bySession.entries()].filter(([, ts]) => ts.length >= 3).sort((a, b) => h(a[0]).localeCompare(h(b[0])))) {
    if (out.length >= n) break;
    const pick = ts[Number.parseInt(h(session).slice(0, 6), 16) % ts.length]!;
    const forbid = [...new Set(turnTerms(pick.said).filter((w) => w.length >= 4))].sort((a, b) => b.length - a.length).slice(0, 10);
    const user = `FORBIDDEN words: ${forbid.join(", ")}\nWhat the speaker said: ${pick.said}`;
    const uses = (q: string) => forbid.some((w) => q.toLowerCase().includes(w));
    let q = await call(MOMENT_SYSTEM, user);
    if (q && uses(q)) q = await call(MOMENT_SYSTEM, `${user}\nYour last try used a forbidden word. Use none of them.`);
    if (q && !uses(q)) out.push({ q, session, line: pick.line });
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, out.map((c) => JSON.stringify(c)).join("\n") + "\n", { mode: 0o600 });
  return out;
}
