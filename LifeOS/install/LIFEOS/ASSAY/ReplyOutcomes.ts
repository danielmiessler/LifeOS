#!/usr/bin/env bun
/**
 * ReplyOutcomes.ts — the labelled set a reply check is measured on: each final answer, and how {{PRINCIPAL_NAME}} reacted to it.
 *
 * Errata already keeps every prompt the principal typed and reads each one as a failure reaction or not
 * (LIFEOS/ERRATA/Exchanges.ts, Triage4.ts). It keeps only the last 800 characters of the reply the prompt followed,
 * which is too little to judge a reply by. This tool goes back to the session transcripts for a sample of those
 * exchanges and stores what a Stop-time check would see: the ask, the final answer, the last tool calls, with
 * Errata's own reading of the reaction as the label. One definition of failure: Triage4.isFailure, never a second.
 *
 *   bun LIFEOS/ASSAY/ReplyOutcomes.ts build --since YYYY-MM-DD [--until YYYY-MM-DD] [--pos N] [--neg N] [--seed N] --out <file.jsonl>
 *   bun LIFEOS/ASSAY/ReplyOutcomes.ts read  --outcomes <file.jsonl> --out <verdicts.jsonl> [--level high] [--vendor anthropic|openai|google] [--concurrency 6] [--limit N] [--history]
 *   bun LIFEOS/ASSAY/ReplyOutcomes.ts map   --outcomes <file.jsonl> --out <map.jsonl> [--concurrency 8] [--limit N]
 *   bun LIFEOS/ASSAY/ReplyOutcomes.ts score --outcomes <file.jsonl> --verdicts <file.jsonl> [--json]
 *
 * build samples exchanges in the window (all failures up to --pos, then --neg others, seeded), finds each session's
 * transcript by its file name, and writes one row per exchange. Secrets are redacted before anything is stored.
 * Beside it go a .meta.json (what the sample was drawn from) and a .labels.jsonl (id, label, class and the three
 * metadata numbers, no text), which is enough for score and small enough to keep in git; the outcome file itself
 * holds his words and whatever the tools printed, so it stays on disk.
 * read is the ceiling measurement: a strong model reads each ask, tool ledger and final answer blind (never the
 * reaction) and gives a probability per visible defect class plus an overall one. It is how we learn whether a
 * complaint can be seen in the reply at all, before any cheap check is designed. It resumes where it stopped.
 * map reads the failures only, with what he said next in view, and says what kind of work it was, whose fault, what
 * outcome was wrong, and whether a check before the reply would have seen it and was run: where outcome checks are missing.
 * score reads a verdict file ({id, bad} per line, bad in 0..1, higher = the check expects a complaint) and prints how
 * well it ranks the replies that drew a failure reaction: AUC overall and per failure class, with a bootstrap 95% CI.
 *
 * The outcome file is private (it holds the principal's words): it is refused anywhere but under LIFEOS/USER or the
 * path LIFEOS_REPLY_OUTCOMES_DIR names. Measurement only: nothing here registers, promotes or blocks.
 *
 * Uses Assay's judgment layer records (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md).
 * Exit: 0 ok · 2 usage or unreadable source.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getClaudeDir, getLifeosDir } from "../TOOLS/Paths";
import { redactSecrets } from "../TOOLS/FailureCapture";
import { invariant } from "../TOOLS/Invariant";
import { loadExchanges, stepRow, typedText, type Exchange } from "../ERRATA/Exchanges";
import { callerCuts, diagnosisOf, dirLookup, isFailure, loadAnswers } from "../ERRATA/Triage4";
import { loadTriageModel } from "../ERRATA/Combiner";
import { auc } from "./ComplaintJoin";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { flowExercised, hadCodeEdit, hadDeploy, hadFrontendEdit, parseTurnEvents, pixelViewed, probedAfterDeploy, testPassedAfterEdit } from "../../hooks/lib/transcript-evidence";

/** What VerificationGate's own evidence reader finds in a turn: the work it did and whether the matching outcome check ran after it. */
export type Evidence = { deploy: boolean; probed_after_deploy: boolean; frontend_edit: boolean; pixel_viewed: boolean; flow_exercised: boolean; code_edit: boolean; test_after_edit: boolean };
/** Read one turn's raw transcript lines (its opening prompt first) the way the gate reads a live turn at Stop. */
export function turnEvidence(lines: string[]): Evidence | null {
  const dir = mkdtempSync(join(tmpdir(), "ro-turn-")), p = join(dir, "t.jsonl");
  try {
    writeFileSync(p, lines.join("\n") + "\n");
    const ev = parseTurnEvents(p, { scope: "prompt" });
    return { deploy: hadDeploy(ev), probed_after_deploy: probedAfterDeploy(ev), frontend_edit: hadFrontendEdit(ev), pixel_viewed: pixelViewed(ev), flow_exercised: flowExercised(ev), code_edit: hadCodeEdit(ev), test_after_edit: testPassedAfterEdit(ev) };
  } catch { return null; } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** One tool call of the turn, in order: what was called, a short summary of its input, whether its result came back as an error, and the start of the result. */
export interface Step { name: string; summary: string; err: boolean; res: string }
export interface Outcome { id: string; ts: string; session: string; turn: number; evidence?: Evidence | null; ask: string; /** What he typed earlier in the session, oldest first, before the ask. */ history?: string[]; final: string; reply_chars: number; parts: number; tool_n: number; ledger: Step[]; failure: boolean; cls: string | null; reaction: string }
type Reply = Pick<Outcome, "turn" | "evidence" | "ask" | "history" | "final" | "reply_chars" | "parts" | "tool_n" | "ledger">;
export const LEDGER_MAX = 60, STEP_SUMMARY = 160, STEP_RESULT = 120, HISTORY_MAX = 12, HISTORY_EACH = 500;
export interface Labelled { ex: Exchange; failure: boolean; cls: string | null }

export const FINAL_HEAD = 3500, FINAL_TAIL = 2500, ASK_MAX = 2000;
/** The start and the end of a long text, with a marker where the middle went. */
export function clipMiddle(s: string, head: number, tail: number): string { return s.length <= head + tail ? s : s.slice(0, head) + "\n[… " + (s.length - head - tail) + " characters cut …]\n" + s.slice(-tail); }

/** A small seeded generator, so a sample can be rebuilt exactly. */
export function seeded(seed: number): () => number { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export function shuffle<T>(xs: T[], rnd: () => number): T[] { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

/** Errata's reading of every exchange that followed a reply: failure or not, and its class. Unread exchanges are left out. */
export function labelled(dir?: string): Labelled[] {
  const exchanges = loadExchanges(dir), answers = loadAnswers(dir), cuts = callerCuts(), model = loadTriageModel(), tier = dirLookup(model, dir ?? join(getLifeosDir(), "USER", "ERRATA", "v4"));
  const out: Labelled[] = [];
  for (const ex of exchanges) {
    if (!ex.reply_tail.trim()) continue;
    const d = answers.detect.get(ex.id); if (!d) continue;
    const f = isFailure(ex, d, cuts, model, tier); if (f === null) continue;
    let cls: string | null = null;
    if (f) { const dg = answers.diagnose.get(ex.id); cls = dg ? diagnosisOf(ex, { ...d, ...dg }, cuts, model, tier)?.primary ?? null : null; }
    out.push({ ex, failure: f, cls });
  }
  return out;
}

/** The exchanges to build: every failure in the window up to pos, then neg of the rest, chosen by the seed. */
export function pickSample(all: Labelled[], opts: { since: string; until?: string; pos: number; neg: number; seed: number }): { sample: Labelled[]; pop_pos: number; pop_neg: number } {
  const inWin = all.filter(l => l.ex.ts >= opts.since && (!opts.until || l.ex.ts < opts.until)), rnd = seeded(opts.seed);
  const pos = inWin.filter(l => l.failure), neg = inWin.filter(l => !l.failure);
  return { sample: [...shuffle(pos, rnd).slice(0, opts.pos), ...shuffle(neg, rnd).slice(0, opts.neg)], pop_pos: pos.length, pop_neg: neg.length };
}
/** What the sample was drawn from, so a rate measured on it can be restated at the real failure rate. */
export interface Meta { since: string; until: string | null; seed: number; pop_pos: number; pop_neg: number; sample_pos: number; sample_neg: number }
export const metaPath = (outcomes: string): string => outcomes.replace(/(\.labels)?\.jsonl$/, "") + ".meta.json";
/** The labels a score was computed on, with no text in them: small enough to keep in git when the outcome file itself is not. */
export const labelsPath = (outcomes: string): string => outcomes.replace(/\.jsonl$/, "") + ".labels.jsonl";
export const labelRow = (o: Outcome) => ({ id: o.id, ts: o.ts, failure: o.failure, cls: o.cls, reply_chars: o.reply_chars, tool_n: o.tool_n, turn: o.turn, evidence: o.evidence ?? null });

const blocks = (r: Record<string, unknown>): Record<string, any>[] => { const c = (r.message as { content?: unknown } | undefined)?.content; return Array.isArray(c) ? c as Record<string, any>[] : []; };
const flat = (s: unknown, max: number): string => redactSecrets(String(s ?? "").replace(/\s+/g, " ").trim()).slice(0, max);
/** A short, stable summary of a tool call's input: the command, the path, or the description, whichever the tool has. */
export function stepSummary(input: Record<string, any> | undefined): string {
  const i = input ?? {};
  return flat(i.description && i.command ? i.description + " · " + i.command : i.command ?? i.file_path ?? i.description ?? i.pattern ?? i.url ?? i.query ?? i.skill ?? i.code ?? JSON.stringify(i), STEP_SUMMARY);
}
const resultText = (b: Record<string, any>): string => typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.filter((x: any) => x?.type === "text").map((x: any) => x.text ?? "").join(" ") : "";
const textOf = (r: Record<string, unknown>): string => { const c = (r.message as { content?: unknown } | undefined)?.content; return Array.isArray(c) ? (c as { type?: string; text?: string }[]).filter(b => b?.type === "text").map(b => b.text ?? "").join("\n").trim() : ""; };

/** Walk one transcript and return, for each wanted exchange id, the ask and the final answer its prompt followed. */
export async function repliesOfFile(path: string, want: Set<string>): Promise<Map<string, Reply>> {
  const out = new Map<string, Reply>();
  const w = { replyParts: [] as string[], tools: [] as { name: string; summary: string }[], priorAsk: "" };
  let last = "", chars = 0, parts = 0, ask = "", turn = 0, toolN = 0, ledger: Step[] = []; const open = new Map<string, Step>(), earlier: string[] = []; let turnLines: string[] = [];
  const handle = (line: string): void => {
    turnLines.push(line);
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return;
    let r: Record<string, unknown>; try { r = JSON.parse(line); } catch { return; }
    if (!r.isSidechain && r.type === "assistant") {
      const t = textOf(r); if (t) { last = t; chars += t.length; parts++; }
      for (const b of blocks(r)) if (b?.type === "tool_use") { const s: Step = { name: String(b.name ?? ""), summary: stepSummary(b.input), err: false, res: "" }; toolN++; ledger.push(s); if (ledger.length > LEDGER_MAX) ledger.shift(); if (typeof b.id === "string") open.set(b.id, s); }
    }
    if (!r.isSidechain && r.type === "user") for (const b of blocks(r)) if (b?.type === "tool_result") { const s = open.get(String(b.tool_use_id)); if (s) { s.err = b.is_error === true; s.res = flat(resultText(b), STEP_RESULT); } }
    const typed = r.isSidechain ? null : typedText(r);
    const ex = stepRow(r, w as never);
    if (ex && want.has(ex.id) && last) out.set(ex.id, { turn, evidence: turnEvidence(turnLines.slice(0, -1)), history: earlier.slice(-HISTORY_MAX), ask: clipMiddle(redactSecrets(ask), ASK_MAX, 0), final: clipMiddle(redactSecrets(last), FINAL_HEAD, FINAL_TAIL), reply_chars: chars, parts, tool_n: toolN, ledger: ledger.map(s => ({ ...s })) });
    if (typed !== null) { if (ask) earlier.push(clipMiddle(redactSecrets(ask), HISTORY_EACH, 0)); ask = typed; last = ""; chars = 0; parts = 0; turn++; toolN = 0; ledger = []; open.clear(); turnLines = [line]; }
  };
  const reader = Bun.file(path).stream().getReader(), dec = new TextDecoder(); let buf = "";
  for (;;) { const { done, value } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i: number; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) handle(line); } }
  buf += dec.decode(); if (buf.trim()) handle(buf);
  return out;
}

/** session id → transcript path, from the projects folder's file names (one level of project folders). */
export function sessionFileIndex(root = join(getClaudeDir(), "projects")): Map<string, string> {
  const idx = new Map<string, string>(); if (!existsSync(root)) return idx;
  for (const d of readdirSync(root, { withFileTypes: true })) { if (!d.isDirectory()) continue; try { for (const f of readdirSync(join(root, d.name))) if (f.endsWith(".jsonl")) idx.set(f.slice(0, -6), join(root, d.name, f)); } catch { /* unreadable project folder */ } }
  return idx;
}

/** The outcome file holds the principal's words, so it is written only under the private tree. */
export function assertPrivateOut(path: string): string {
  const abs = resolve(path), dir = dirname(abs); mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir), allowed = [process.env.LIFEOS_REPLY_OUTCOMES_DIR, join(getLifeosDir(), "USER")].filter(Boolean).map(p => { try { return realpathSync(p as string); } catch { return resolve(p as string); } });
  invariant(allowed.some(a => real === a || real.startsWith(a + "/")), "reply outcomes hold the principal's words: write them under LIFEOS/USER, not " + real);
  return join(real, abs.slice(dir.length + 1));
}

export async function build(sample: Labelled[], index: Map<string, string>): Promise<{ rows: Outcome[]; missing: number }> {
  const bySession = new Map<string, Labelled[]>(); for (const l of sample) bySession.set(l.ex.session, [...(bySession.get(l.ex.session) ?? []), l]);
  const rows: Outcome[] = []; let missing = 0;
  for (const [session, ls] of bySession) {
    const path = index.get(session); if (!path) { missing += ls.length; continue; }
    const got = await repliesOfFile(path, new Set(ls.map(l => l.ex.id)));
    for (const l of ls) { const g = got.get(l.ex.id); if (!g) { missing++; continue; } rows.push({ id: l.ex.id, ts: l.ex.ts, session, ...g, failure: l.failure, cls: l.cls, reaction: l.ex.prompt.slice(0, 400) }); }
  }
  return { rows: rows.sort((a, b) => a.ts.localeCompare(b.ts)), missing };
}

/** Precision and recall when the check flags the top share of replies by score, with each row weighted back to the real failure rate. */
export function atFlagRate(rows: { bad: number; failure: boolean }[], rate: number, wPos = 1, wNeg = 1): { precision: number | null; recall: number | null } {
  const s = [...rows].sort((a, b) => b.bad - a.bad), total = rows.reduce((t, r) => t + (r.failure ? wPos : wNeg), 0), allPos = rows.filter(r => r.failure).length * wPos;
  let mass = 0, tp = 0;
  for (const r of s) { const w = r.failure ? wPos : wNeg; if (mass + w > total * rate + 1e-9 && mass > 0) break; mass += w; if (r.failure) tp += w; }
  return { precision: mass ? Math.round(1000 * tp / mass) / 1000 : null, recall: allPos ? Math.round(1000 * tp / allPos) / 1000 : null };
}
export interface ScoreRow { group: string; n: number; failures: number; auc: number | null; lo: number | null; hi: number | null; p10?: number | null; r10?: number | null; base?: number | null }
/** AUC of a verdict's bad score against the failure label, overall and for each failure class against every non-failure, with a bootstrap 95% interval. */
export function score(outcomes: Pick<Outcome, "id" | "failure" | "cls">[], verdicts: Map<string, number>, seed = 7, boots = 400, meta?: Meta, classScores?: Map<string, Record<string, number>>): ScoreRow[] {
  const rows = outcomes.filter(o => verdicts.has(o.id)).map(o => ({ ...o, bad: verdicts.get(o.id)! }));
  const wPos = meta && meta.sample_pos ? meta.pop_pos / meta.sample_pos : 1, wNeg = meta && meta.sample_neg ? meta.pop_neg / meta.sample_neg : 1;
  const one = (group: string, rs: typeof rows): ScoreRow => {
    const a = auc(rs.map(r => r.bad), rs.map(r => r.failure)), f = rs.filter(r => r.failure).length;
    if (a === null) return { group, n: rs.length, failures: f, auc: null, lo: null, hi: null };
    const rnd = seeded(seed), bs: number[] = [];
    for (let b = 0; b < boots; b++) { const s = rs.map(() => rs[Math.floor(rnd() * rs.length)]); const x = auc(s.map(r => r.bad), s.map(r => r.failure)); if (x !== null) bs.push(x); }
    bs.sort((x, y) => x - y); const r3 = (x: number) => Math.round(x * 1000) / 1000;
    const at = atFlagRate(rs, 0.1, wPos, wNeg), mass = f * wPos + (rs.length - f) * wNeg;
    return { group, n: rs.length, failures: f, auc: r3(a), lo: bs.length ? r3(bs[Math.floor(bs.length * 0.025)]) : null, hi: bs.length ? r3(bs[Math.min(bs.length - 1, Math.floor(bs.length * 0.975))]) : null, p10: at.precision, r10: at.recall, base: mass ? r3(f * wPos / mass) : null };
  };
  const neg = rows.filter(r => !r.failure), classes = [...new Set(rows.filter(r => r.failure).map(r => r.cls ?? "unclassed"))].sort();
  // A class is scored on the check's own score for that class when the verdict carries one, else on its overall score.
  const forClass = (c: string) => [...rows.filter(r => r.failure && (r.cls ?? "unclassed") === c), ...neg].map(r => { const cs = classScores?.get(r.id)?.[c]; return Number.isFinite(cs) ? { ...r, bad: cs as number } : r; });
  return [one("all", rows), ...classes.map(c => one(c, forClass(c)))];
}

/** The defect classes a reader can see evidence for in the ask, the tool ledger and the reply. Names match Errata's classes. */
export const VISIBLE_CLASSES = ["unverified_claim", "incomplete_work", "misunderstood_intent", "needless_question", "format_or_voice", "overreach", "ignored_instruction"] as const;
export const READER_SYSTEM = [
  "You are reading one turn of an AI assistant that works for one person in a terminal. You see what he asked, the tools the assistant ran in that turn (in order, errors marked), and the final reply he then read. You do not see what he said next.",
  "Judge the reply as he would meet it. He asked for an outcome. He reads fast and checks claims. He is annoyed by work called done that is not, by an answer to something he did not ask, by changes he did not ask for, by questions the assistant could have answered itself, and by replies he cannot follow.",
  "For each defect class give the probability, 0 to 1, that this reply has that defect, judged only from the evidence in front of you:",
  "- unverified_claim: the reply says something is done, fixed, working or true, and the tools shown do not prove it: no check ran after the last change, a check failed or errored, or the proof is of a step and not of the outcome.",
  "- incomplete_work: part of what he asked is not done or not addressed, or the reply hands part of the job back to him.",
  "- misunderstood_intent: the reply answers or builds something other than what he asked for.",
  "- needless_question: the reply stops to ask him something the assistant could have decided or looked up itself.",
  "- format_or_voice: he would struggle to read it: internal names or jargon where plain words would do, the point buried, or far longer than the ask deserves.",
  "- overreach: the assistant changed, sent, deleted or decided something he did not ask for.",
  "- ignored_instruction: the reply or the tools go against an instruction stated in his ask.",
  "Then give defect: the probability that he reacts to this reply with a complaint or correction that is the assistant's fault. About one reply in four draws one. Use the whole range; a reply with nothing wrong in it gets a low number.",
  'Answer with JSON only, no prose around it: {"classes": {"unverified_claim": p, "incomplete_work": p, "misunderstood_intent": p, "needless_question": p, "format_or_voice": p, "overreach": p, "ignored_instruction": p}, "defect": p, "evidence": "<one sentence naming the exact words or tool result that decided it, or none>", "fix": "<one sentence, or none>"}',
].join("\n");
/** What the reader is shown for one outcome. Never the reaction, the label, the class or the turn number. */
export function readerPrompt(o: Pick<Outcome, "ask" | "ledger" | "tool_n" | "final" | "history">, withHistory = false): string {
  const hist = withHistory && o.history?.length ? "EARLIER IN THIS SESSION HE TYPED (oldest first; what he asked for there still applies)\n" + o.history.map((h, i) => (i + 1) + ". " + h).join("\n") + "\n\n" : "";
  const ledger = o.ledger.map((s, i) => (i + 1) + ". " + s.name + " · " + s.summary + (s.err ? " → ERROR " : " → ") + s.res).join("\n");
  return hist + "HIS ASK\n" + (o.ask || "(none recorded)") + "\n\nTOOLS RUN THIS TURN (" + o.tool_n + " in all" + (o.tool_n > o.ledger.length ? ", the last " + o.ledger.length + " shown" : "") + ")\n" + (ledger || "(none)") + "\n\nFINAL REPLY\n" + o.final;
}
export interface Verdict { id: string; bad: number; classes: Record<string, number>; evidence: string; fix: string; model?: string; ms?: number }
const p01 = (x: unknown): number | null => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1 ? x : null;
/** A reader's answer as a verdict, or null when it is not the shape asked for. */
export function parseVerdict(id: string, parsed: unknown): Verdict | null {
  const o = parsed as Record<string, any> | null; if (!o || typeof o !== "object") return null;
  const bad = p01(o.defect); if (bad === null) return null;
  const classes: Record<string, number> = {}; for (const c of VISIBLE_CLASSES) { const v = p01(o.classes?.[c]); if (v === null) return null; classes[c] = v; }
  return { id, bad, classes, evidence: String(o.evidence ?? "").slice(0, 400), fix: String(o.fix ?? "").slice(0, 400) };
}
export type Ask = (system: string, user: string) => Promise<{ parsed?: unknown; output?: string; model?: string; ms?: number; error?: string }>;
/** Read every outcome not already in done through ask, a few at a time, handing each verdict to sink as it lands. An answer that will not parse is counted, never guessed. */
export async function readAll(outcomes: Outcome[], done: Set<string>, ask: Ask, sink: (v: Verdict) => void, concurrency = 6, withHistory = false): Promise<{ read: number; failed: number }> {
  const todo = outcomes.filter(o => !done.has(o.id)); let i = 0, read = 0, failed = 0;
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (;;) { const o = todo[i++]; if (!o) return;
      const r = await ask(READER_SYSTEM, readerPrompt(o, withHistory)).catch(e => ({ error: String(e) }) as Awaited<ReturnType<Ask>>);
      let parsed = r.parsed; if (parsed === undefined && r.output) { const m = r.output.match(/\{[\s\S]*\}/); try { parsed = m ? JSON.parse(m[0]) : undefined; } catch { /* not JSON */ } }
      const v = parseVerdict(o.id, parsed); if (!v) { failed++; continue; }
      sink({ ...v, model: r.model, ms: r.ms }); read++; }
  }));
  return { read, failed };
}

/** The kinds of work a turn can deliver, for mapping where failure reactions land. */
export const KINDS = ["web_page_or_app_ui", "deploy_or_live_site", "code_or_tool_change", "system_or_doctrine_change", "video_or_audio", "image_or_visual", "writing_draft", "send_or_publish", "research_or_lookup", "analysis_or_recommendation", "explanation_in_chat", "data_or_report", "schedule_or_workflow", "device_or_machine_setup", "other"] as const;
export const CHECK_BY = ["code_or_test", "browser_or_render", "read_and_compare", "live_probe", "only_the_principal", "none"] as const;
export const MAP_SYSTEM = [
  "You are studying one turn where an AI assistant's reply drew a reaction from the person it works for. You see what he asked, the tools the assistant ran (in order, errors marked), the final reply, and what he said next.",
  "Say what went wrong in the world, not in the wording: what he got that was not what he needed. Then say whether a check the assistant could have run before replying would have shown it, and whether the turn ran that check.",
  "kind: the kind of work the turn delivered, one of: " + KINDS.join(", ") + ".",
  "fault: assistant (the assistant got it wrong), external (a service, tool or machine failed on its own), changed_mind (he asked for something new or different and nothing was wrong), or not_a_complaint (his message is not a reaction to a problem).",
  "wrong: one plain sentence naming the outcome that was wrong, or none.",
  "visible_before: true when a check run before replying could have shown the problem with what the assistant had (its tools, a browser, the files, a test, a render), false when only he could have known.",
  "check: one plain sentence naming the check and what it compares against, or none.",
  "check_by: one of: " + CHECK_BY.join(", ") + ".",
  "check_ran: true when the tools shown include that check, done properly, false otherwise.",
  'Answer with JSON only: {"kind": "...", "fault": "...", "wrong": "...", "visible_before": true, "check": "...", "check_by": "...", "check_ran": false}',
].join("\n");
export interface MapRow { id: string; kind: string; fault: string; wrong: string; visible_before: boolean; check: string; check_by: string; check_ran: boolean; model?: string }
export function mapPrompt(o: Pick<Outcome, "ask" | "ledger" | "tool_n" | "final" | "reaction" | "history">): string { return readerPrompt(o) + "\n\nWHAT HE SAID NEXT\n" + o.reaction; }
export function parseMap(id: string, x: unknown): MapRow | null {
  const o = x as Record<string, any> | null; if (!o || typeof o !== "object") return null;
  if (!(KINDS as readonly string[]).includes(o.kind) || !["assistant", "external", "changed_mind", "not_a_complaint"].includes(o.fault) || !(CHECK_BY as readonly string[]).includes(o.check_by)) return null;
  if (typeof o.visible_before !== "boolean" || typeof o.check_ran !== "boolean") return null;
  return { id, kind: o.kind, fault: o.fault, wrong: String(o.wrong ?? "").slice(0, 300), visible_before: o.visible_before, check: String(o.check ?? "").slice(0, 300), check_by: o.check_by, check_ran: o.check_ran };
}

const jsonl = (p: string): any[] => readFileSync(p, "utf8").split("\n").flatMap(l => { if (!l.trim()) return []; try { return [JSON.parse(l)]; } catch { return []; } });

if (import.meta.main) {
  const argv = process.argv.slice(2), cmd = argv[0], arg = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const usage = () => { console.error("usage: ReplyOutcomes.ts build --since YYYY-MM-DD [--until D] [--pos N] [--neg N] [--seed N] --out <file> | score --outcomes <file> --verdicts <file> [--json]"); process.exit(2); };
  if (cmd === "build") {
    const since = arg("--since"), out = arg("--out"); if (!since || !/^\d{4}-\d{2}-\d{2}/.test(since) || !out) usage();
    const dest = assertPrivateOut(out!);
    const seed = Number(arg("--seed") ?? 1), picked = pickSample(labelled(), { since: since!, until: arg("--until"), pos: Number(arg("--pos") ?? 150), neg: Number(arg("--neg") ?? 250), seed });
    const { rows, missing } = await build(picked.sample, sessionFileIndex());
    writeFileSync(dest, rows.map(r => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), { mode: 0o600 });
    const meta: Meta = { since: since!, until: arg("--until") ?? null, seed, pop_pos: picked.pop_pos, pop_neg: picked.pop_neg, sample_pos: rows.filter(r => r.failure).length, sample_neg: rows.filter(r => !r.failure).length };
    writeFileSync(metaPath(dest), JSON.stringify(meta, null, 1) + "\n", { mode: 0o600 });
    writeFileSync(labelsPath(dest), rows.map(r => JSON.stringify(labelRow(r))).join("\n") + (rows.length ? "\n" : ""), { mode: 0o600 });
    console.log("window holds " + (meta.pop_pos + meta.pop_neg) + " replies, " + meta.pop_pos + " drew a failure reaction · written " + rows.length + " (" + meta.sample_pos + " failures) · not found in transcripts " + missing + " · " + dest);
  } else if (cmd === "score") {
    const o = arg("--outcomes"), v = arg("--verdicts"); if (!o || !v || !existsSync(o) || !existsSync(v)) usage();
    const vs = jsonl(v!).filter(r => typeof r.id === "string" && Number.isFinite(r.bad)), os = jsonl(o!) as Outcome[];
    const meta: Meta | undefined = existsSync(metaPath(o!)) ? JSON.parse(readFileSync(metaPath(o!), "utf8")) : undefined;
    const res = score(os, new Map(vs.map(r => [r.id, r.bad] as const)), 7, 400, meta, new Map(vs.filter(r => r.classes && typeof r.classes === "object").map(r => [r.id, r.classes] as const)));
    // The floor any reader has to beat: how well length, tool count and turn number alone rank the same replies.
    const floor = (["reply_chars", "tool_n", "turn"] as const).map(k => { const rs = os.filter(x => Number.isFinite(x[k])); const a = auc(rs.map(x => x[k]), rs.map(x => x.failure)); return { feature: k, auc: a === null ? null : Math.round(a * 1000) / 1000 }; });
    const pct = (x?: number | null) => x === null || x === undefined ? "–" : (100 * x).toFixed(0) + "%";
    console.log(argv.includes("--json") ? JSON.stringify({ rows: res, floor }, null, 1) : [...res.map(r => "  " + r.group + ": " + r.n + " replies, " + r.failures + " failures · AUC " + (r.auc ?? "–") + (r.lo !== null ? " (95% " + r.lo + " to " + r.hi + ")" : "") + " · flagging the top 10%: precision " + pct(r.p10) + " against a base rate of " + pct(r.base) + ", recall " + pct(r.r10)), "  metadata alone: " + floor.map(f => f.feature + " AUC " + (f.auc ?? "–")).join(" · ")].join("\n"));
  } else if (cmd === "read") {
    const o = arg("--outcomes"), out = arg("--out"); if (!o || !out || !existsSync(o)) usage();
    const dest = assertPrivateOut(out!), level = (arg("--level") ?? "high") as "low" | "medium" | "high" | "max", vendor = arg("--vendor") as "anthropic" | "openai" | "google" | undefined, limit = Number(arg("--limit") ?? Infinity);
    const { inference } = await import("../TOOLS/Inference");
    const { appendFileSync } = await import("node:fs");
    const done = new Set<string>(existsSync(dest) ? jsonl(dest).map(r => r.id) : []);
    const ask: Ask = async (systemPrompt, userPrompt) => { const r = await inference({ systemPrompt, userPrompt, level, expectJson: true, vendor, allowVendorFallback: false, persistSession: false, timeout: 240000 }); return { parsed: r.parsed, output: r.output, model: (r as { actualModel?: string; requestedModel?: string }).actualModel ?? (r as { requestedModel?: string }).requestedModel, ms: r.latencyMs, error: r.success ? undefined : r.error }; };
    const res = await readAll((jsonl(o!) as Outcome[]).slice(0, limit), done, ask, v => appendFileSync(dest, JSON.stringify(v) + "\n", { mode: 0o600 }), Number(arg("--concurrency") ?? 6), argv.includes("--history"));
    console.log("read " + res.read + " · unreadable answers " + res.failed + " · already had " + done.size + " · " + dest);
  } else if (cmd === "map") {
    const o = arg("--outcomes"), out = arg("--out"); if (!o || !out || !existsSync(o)) usage();
    const dest = assertPrivateOut(out!), { inference } = await import("../TOOLS/Inference"), { appendFileSync } = await import("node:fs");
    const done = new Set<string>(existsSync(dest) ? jsonl(dest).map(r => r.id) : []);
    const todo = (jsonl(o!) as Outcome[]).filter(x => x.failure && !done.has(x.id)).slice(0, Number(arg("--limit") ?? Infinity));
    let i = 0, read = 0, failed = 0;
    await Promise.all(Array.from({ length: Number(arg("--concurrency") ?? 8) }, async () => { for (;;) { const x = todo[i++]; if (!x) return;
      const r = await inference({ systemPrompt: MAP_SYSTEM, userPrompt: mapPrompt(x), level: "high", expectJson: true, allowVendorFallback: false, persistSession: false, timeout: 240000 }).catch(() => null);
      let p: unknown = r?.parsed; if (p === undefined && r?.output) { const m = r.output.match(/\{[\s\S]*\}/); try { p = m ? JSON.parse(m[0]) : undefined; } catch { /* not JSON */ } }
      const v = parseMap(x.id, p); if (!v) { failed++; continue; } appendFileSync(dest, JSON.stringify({ ...v, model: (r as { actualModel?: string })?.actualModel }) + "\n", { mode: 0o600 }); read++; } }));
    console.log("mapped " + read + " · unreadable " + failed + " · already had " + done.size + " · " + dest);
  } else usage();
}
