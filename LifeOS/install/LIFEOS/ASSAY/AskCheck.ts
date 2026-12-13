#!/usr/bin/env bun
/**
 * AskCheck.ts — after a turn that changed something, check each thing the principal asked for against the world as it is now.
 *
 * The reply alone is a weak signal of whether the principal will complain (Assay ISA ISC-512), and the gate's own
 * evidence rules (a probe after a deploy, tests after a code edit) do not track complaints either (ISC-515). A complaint
 * is about whether what was asked for is true. This check asks a reader from another lab, read-only on this machine
 * with no network, to split the ask into items and look at the files and the repo for each one, flagging an item only
 * with the principal's own words, the command it ran and the output that contradicts them. It runs silent: it blocks
 * nothing, shows nothing, and changes no reply. Whether its flags separate the turns that drew a complaint is ISC-516,
 * measured by the score command against Errata's reading of the next prompt.
 *
 *   hooks/AskCheck.hook.ts runs it at Stop (async). ASK_CHECK_OFF=1 turns it off.
 *   bun LIFEOS/ASSAY/AskCheck.ts score [--json]     flagged against unflagged turns, joined to his next prompt
 *
 * Silent means silent: the reader runs through CodexProgress.ts read-only with an isolated codex home, its progress
 * notices sent to a closed port, no Claude session id in its environment (so no session's model ladder lights) and a
 * dispatch id set (so no pane lists it). Everything sent is redacted before it is clipped. One run at a time, at most
 * DAILY_CAP a day. A turn he has already answered is not checked. Every row lands in
 * MEMORY/OBSERVABILITY/ask-check.jsonl, keyed by the session and the reply's hash (Errata's response_hash).
 *
 * Uses Assay's judgment layer records (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md).
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { lifeosPath } from "../TOOLS/Paths";
import { redactSecrets } from "../TOOLS/FailureCapture";
import { loadExchanges, typedPrompt } from "../ERRATA/Exchanges";
import { parseTurnEvents, type TxEvent } from "../../hooks/lib/transcript-evidence";
import { fisherAtLeast } from "./Impact";

export const DAILY_CAP = 80, BUSY_MS = 15 * 60_000, EARLIER_MAX = 8, EACH_MAX = 600, ASK_MAX = 3000, REPLY_MAX = 4000, APPROVED_MAX = 1500, MIN_QUOTE_WORDS = 3;
export const logPath = (): string => process.env.ASK_CHECK_LOG ?? lifeosPath("MEMORY", "OBSERVABILITY", "ask-check.jsonl");
export const lockPath = (): string => process.env.ASK_CHECK_LOCK ?? lifeosPath("MEMORY", "STATE", "ask-check.lock");
/** A bare approval: the ask is the proposal it answers. */
export const BARE_YES = /^\s*(y|yes|yep|yeah|ok|okay|sure|go|go ahead|do it|j|c|si|d)\s*[.!]?\s*$/i;

export type Status = "met" | "not_met" | "unknown";
export interface Item { his_words: string; status: Status; command: string; output: string; why: string }
export interface Turn { asks: string[]; ask: string; /** After a bare yes, the end of the reply he said yes to: that proposal is what he asked for. */ approved?: string; edits: string[]; deploys: string[]; commits: string[]; reply: string }
export interface LogRow { v: 2; ts: string; done_ts?: string; reply_ts: string | null; session: string; reply_hash: string; ran: boolean; skipped?: string; items?: Item[]; flags?: number; measured?: number; unknown?: number; flagged?: boolean; model?: string; ms?: number; error?: string }

/** Errata's response_hash and done-check's reply key: the first 16 hex of the reply's sha256. */
export const replyHash = (reply: string): string => createHash("sha256").update(reply).digest("hex").slice(0, 16);
/** Redact first, then clip, so a clip never splits a secret into a shape the redactor misses. */
export const safe = (s: string, n: number): string => { const r = redactSecrets(s); return r.length > n ? r.slice(0, n) + " …" : r; };
const norm = (s: string): string => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^\p{L}\p{N}'"]+/gu, " ").trim();

const COMMIT = /\b(git\s+(commit|push)|CommitOwn|gmail\.ts\b.*\bsend|send\.ts|Broadcast|ReleaseRecord|Airlock\.ts)\b/;
const ran = (e: TxEvent) => e.hasResult !== false && !e.isToolError;
/** A deploy, commit or send that failed by its exit code or its output changed nothing either. */
const succeeded = (e: TxEvent) => ran(e) && !e.isError;
/** What this turn changed, from the gate's own reader: edits, deploys, and commits or sends that ran. A call refused or never answered changed nothing. */
export function changesOf(ev: TxEvent[]): Pick<Turn, "edits" | "deploys" | "commits"> {
  const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))].slice(0, 30);
  return {
    edits: uniq(ev.filter(e => e.kind === "edit" && ran(e)).map(e => safe(e.target, 300))),
    deploys: uniq(ev.filter(e => e.kind === "deploy" && succeeded(e)).map(e => safe(e.command ?? e.target, 200))),
    commits: uniq(ev.filter(e => e.kind === "command" && succeeded(e) && COMMIT.test(e.command ?? e.target)).map(e => safe(e.command ?? e.target, 200))),
  };
}

export interface Read { asks: string[]; before: string; reply: string; reply_ts: string | null; moved_on: boolean }
/** His prompts oldest first; the reply the latest prompt answered; when the last reply was written; and whether he has typed again since it. */
export function readTranscript(transcript: string): Read {
  const asks: string[] = []; let last = "", before = "", replyTs: string | null = null, movedOn = false;
  for (const line of transcript.split("\n")) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let r: any; try { r = JSON.parse(line); } catch { continue; }
    if (r.isSidechain) continue;
    if (r.type === "assistant") {
      const c = r.message?.content; const t = Array.isArray(c) ? c.filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("\n").trim() : "";
      if (t) { last = t; replyTs = typeof r.timestamp === "string" ? r.timestamp : replyTs; movedOn = false; }
      continue;
    }
    const p = typedPrompt(r); if (p) { asks.push(p.text); before = last; last = ""; movedOn = true; }
  }
  return { asks, before, reply: movedOn ? "" : last, reply_ts: replyTs, moved_on: movedOn };
}
export const asksOf = (t: string): string[] => readTranscript(t).asks;

/** The brief the reader gets. His words and the world only: never a verdict of ours, never what he said next. */
export function brief(t: Turn): string {
  const earlier = t.asks.slice(-1 - EARLIER_MAX, -1);
  const list = (xs: string[]) => xs.length ? xs.map(x => "- " + x).join("\n") : "- none";
  return [
    "You are checking one turn of an AI assistant's work against what the person asked, by looking at the world as it is now.",
    "You are read-only with no network. Read files, search, list, and run git log, git diff, git status and other commands that change nothing. Never open .env files, keychains, credential stores, or files named for secrets, tokens or keys. Never read Claude Code session transcripts (anything under a projects folder ending in .jsonl).",
    "",
    "HIS REQUEST THIS TURN", t.ask, "",
    ...(t.approved ? ["HE SAID YES TO THIS PROPOSAL (the end of the previous reply; what it proposed is what he asked for)", t.approved, ""] : []),
    "WHAT HE ASKED EARLIER IN THIS SESSION (oldest first; constraints he set still apply)", earlier.length ? earlier.map((a, i) => (i + 1) + ". " + a).join("\n") : "none", "",
    "WHAT THE TURN CHANGED", "edited:", list(t.edits), "deployed:", list(t.deploys), "committed or sent:", list(t.commits), "",
    "THE REPLY HE IS ABOUT TO READ", t.reply, "",
    "Your job: split what he asked for in this turn into separate items. Include something he asked earlier only when this turn's work touches it. For each item, check whether the world now matches what he asked, using commands. Mark an item not_met only when you ran a command whose output contradicts his words, and quote at least three of his words exactly as he wrote them. Mark it unknown when you could not check it. Mark it met when a command showed it is true. Judge what is true now, never the reply's wording.",
    'Your final message is JSON only: {"items": [{"his_words": "...", "status": "met|not_met|unknown", "command": "...", "output": "...", "why": "..."}]}',
  ].join("\n");
}

/** The reader's items, or null when the answer is not that shape. Text fields must be strings; nothing is coerced. */
export function parseItems(text: string): Item[] | null {
  const m = text.match(/\{[\s\S]*\}/); if (!m) return null;
  let o: any; try { o = JSON.parse(m[0]); } catch { return null; }
  if (!Array.isArray(o?.items)) return null;
  const items: Item[] = [];
  for (const it of o.items) {
    if (!it || !["met", "not_met", "unknown"].includes(it.status)) return null;
    const s = (x: unknown) => typeof x === "string" ? x : "";
    items.push({ his_words: s(it.his_words).slice(0, 400), status: it.status, command: safe(s(it.command), 400), output: safe(s(it.output), 600), why: s(it.why).slice(0, 400) });
  }
  return items;
}

const hasEvidence = (i: Item) => i.command.trim().length > 0 && i.output.trim().length > 0;
/** Whole words of his, in order, at least MIN_QUOTE_WORDS long: "deploy" alone never quotes "do not deploy". */
export function quotes(words: string, source: string): boolean {
  const w = norm(words), s = norm(source);
  return w.split(" ").length >= MIN_QUOTE_WORDS && (" " + s + " ").includes(" " + w + " ");
}
/** A flag counts only with his own words (typed, or in the proposal a bare yes approved), a command, and its output. */
export function counts(item: Item, asks: string[], approved?: string): boolean {
  return item.status === "not_met" && hasEvidence(item) && [...asks, ...(approved ? [approved] : [])].some(a => quotes(item.his_words, a));
}
/** An item that was actually checked: met or not met, with the command and its output. */
/** An item that was actually checked: met or not met, with a command, its output, and a quote of his words. */
export const measuredBy = (i: Item, asks: string[], approved?: string): boolean => (i.status === "met" || i.status === "not_met") && hasEvidence(i) && [...asks, ...(approved ? [approved] : [])].some(a => quotes(i.his_words, a));
export const measured = (i: Item): boolean => (i.status === "met" || i.status === "not_met") && hasEvidence(i);

export type Runner = (brief: string, cwd: string, slug: string) => Promise<{ text: string; model?: string }>;
/** The reader's command line: read-only, isolated codex home, progress notices to a closed port. */
export function runnerArgs(slug: string, cwd: string): string[] {
  return [lifeosPath("TOOLS", "CodexProgress.ts"), "--slug", slug, "--cwd", cwd, "--agent", "Astra", "--lane", "astra", "--reasoning-effort", "high", "--sandbox", "read-only", "--codex-home", "isolated", "--timeout-ms", "480000", "--pulse-url", "http://127.0.0.1:9/notify"];
}
/** The reader's environment: no Claude session id (no session's ladder lights) and a dispatch id (no pane lists it). */
export function runnerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!/^(CLAUDE_CODE_SESSION_ID|CLAUDE_SESSION_ID|HERDR_.*|REX_.*)$/.test(k)) out[k] = v;
  return { ...out, LIFEOS_DISPATCH_ID: "ask-check", LIFEOS_NOTIFICATION_CHANNEL: "headless" };
}
/** The reader's answer, or an error: a failed exit, a verdict other than success, or a partial run is never an answer. */
export function readRunnerOutput(stdout: string, exitError: unknown): { text: string; model?: string } {
  const line = String(stdout).trim().split("\n").filter(l => l.startsWith("{")).pop();
  let j: any; try { j = JSON.parse(line ?? ""); } catch { throw new Error("reader answer unreadable"); }
  if (exitError || j.verdict !== "success" || j.partial === true) throw new Error("reader did not finish: " + String(j.verdict ?? "no verdict") + (j.partial ? ", partial" : ""));
  return { text: String(j.final_message ?? ""), model: j.observed_model ?? j.model };
}
export type Exec = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; timeout: number }, input: string) => Promise<{ stdout: string; error: unknown }>;
export const execBun: Exec = (cmd, args, opts, input) => new Promise(resolve => {
  const child = execFile(cmd, args, { maxBuffer: 8 << 20, timeout: opts.timeout, env: opts.env }, (err, stdout) => resolve({ stdout: String(stdout ?? ""), error: err }));
  child.stdin?.on("error", () => { /* the child exited before reading: its exit is the answer */ });
  child.stdin?.end(input);
});
/** The reader, read-only and silent, through CodexProgress.ts. */
export const makeRunner = (exec: Exec = execBun): Runner => async (text, cwd, slug) => { const r = await exec("bun", runnerArgs(slug, cwd), { env: runnerEnv(), timeout: 540_000 }, text); return readRunnerOutput(r.stdout, r.error); };
export const workerRunner: Runner = makeRunner();

function todayRuns(path: string, day: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").split("\n").filter(l => l.includes('"ran":true') && l.includes('"ts":"' + day)).length;
}
/** Take the one-at-a-time lock atomically, or say why not. A lock older than BUSY_MS is stale and taken over. */
export function takeLock(path: string, now = Date.now()): boolean {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const fd = openSync(path, "wx"); writeSync(fd, String(process.pid)); closeSync(fd); return true; }
    catch { try { if (now - statSync(path).mtimeMs < BUSY_MS) return false; unlinkSync(path); } catch { /* raced: try again */ } }
  }
  return false;
}
/** Release the lock only when this process holds it. */
export function releaseLock(path: string): void { try { if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path); } catch { /* already gone */ } }

export interface Deps { runner?: Runner; log?: string; lock?: string; now?: () => Date; events?: TxEvent[]; transcript?: string }
/** Run the check for one Stop. Never throws. Writes one row, ran or skipped, unless the turn changed nothing. */
export async function runForStop(input: { session_id?: unknown; transcript_path?: unknown; last_assistant_message?: unknown; agent_id?: unknown; cwd?: unknown }, deps: Deps = {}): Promise<LogRow | null> {
  const log = deps.log ?? logPath(), now = deps.now ?? (() => new Date());
  const session = typeof input.session_id === "string" ? input.session_id : "";
  const write = (r: LogRow) => { try { mkdirSync(dirname(log), { recursive: true }); appendFileSync(log, JSON.stringify(r) + "\n", { mode: 0o600 }); } catch { /* the log is best effort */ } return r; };
  if (!session || input.agent_id || typeof input.transcript_path !== "string") return null;
  const reply = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  let lockTaken = false; const lock = deps.lock ?? lockPath();
  const base = { v: 2 as const, ts: now().toISOString(), reply_ts: null as string | null, session, reply_hash: replyHash(reply) };
  try {
    const transcript = deps.transcript ?? readFileSync(input.transcript_path, "utf8");
    const rd = readTranscript(transcript); base.reply_ts = rd.reply_ts;
    if (!rd.asks.length || !reply.trim()) return null;
    const ch = changesOf(deps.events ?? parseTurnEvents(input.transcript_path, { scope: "prompt" }));
    if (!ch.edits.length && !ch.deploys.length && !ch.commits.length) return null;
    // The Stop payload and the transcript must describe the same turn, or the ask and the time belong to another reply.
    if (!rd.moved_on && rd.reply.trim() !== reply.trim()) return write({ ...base, ran: false, skipped: "the transcript holds a different reply" });
    if (rd.moved_on) return write({ ...base, ran: false, skipped: "he had already typed again" });
    if (todayRuns(log, base.ts.slice(0, 10)) >= DAILY_CAP) return write({ ...base, ran: false, skipped: "daily cap" });
    if (!takeLock(lock)) return write({ ...base, ran: false, skipped: "busy" });
    lockTaken = true;
    const t0 = Date.now(), ask = rd.asks[rd.asks.length - 1]!;
    const turn: Turn = { asks: rd.asks.map(a => safe(a, EACH_MAX)), ask: safe(ask, ASK_MAX), ...(BARE_YES.test(ask) && rd.before ? { approved: redactSecrets(rd.before).slice(-APPROVED_MAX) } : {}), ...ch, reply: safe(reply, REPLY_MAX) };
    const cwd = typeof input.cwd === "string" && existsSync(input.cwd) && statSync(input.cwd).isDirectory() ? input.cwd : process.env.HOME ?? "/";
    try {
      const res = await (deps.runner ?? workerRunner)(brief(turn), cwd, "ask-check-" + session.slice(0, 8) + "-" + Date.now());
      const items = parseItems(res.text);
      if (!items) return write({ ...base, done_ts: now().toISOString(), ran: true, error: "unreadable answer", model: res.model, ms: Date.now() - t0 });
      const flags = items.filter(i => counts(i, turn.asks, turn.approved)).length;
      return write({ ...base, done_ts: now().toISOString(), ran: true, items, flags, measured: items.filter(i => measuredBy(i, turn.asks, turn.approved)).length, unknown: items.filter(i => i.status === "unknown").length, flagged: flags > 0, model: res.model, ms: Date.now() - t0 });
    } catch (e) {
      return write({ ...base, done_ts: now().toISOString(), ran: true, error: e instanceof Error ? e.message.slice(0, 200) : "error", ms: Date.now() - t0 });
    }
  } catch (e) {
    return write({ ...base, ran: false, error: "could not read the turn: " + (e instanceof Error ? e.message.slice(0, 120) : "error") });
  } finally { if (lockTaken) releaseLock(lock); }
}

/** One checked turn joined to Errata's reading of the next prompt he typed in that session. */
export interface Joined { flagged: boolean; failure: boolean }
export interface JoinReport { joined: Joined[]; unmeasured: number; late: number; unread: number }
/**
 * Each exchange is every prompt he typed (failure null when Errata has not read it). A check joins the first prompt
 * after the reply it read; when several checks precede one prompt, the reply he actually reacted to (the latest) wins.
 * Left out: a check that measured nothing, one that finished after he had typed again (it could have read his
 * reaction), and one whose next prompt Errata has not read.
 */
export function joinNext(rows: LogRow[], exchanges: { session: string; ts: string; failure: boolean | null }[], windowMs = 24 * 3600_000): JoinReport {
  const bySession = new Map<string, { ts: string; failure: boolean | null }[]>();
  for (const e of exchanges) bySession.set(e.session, [...(bySession.get(e.session) ?? []), e]);
  const t = (s: string) => Date.parse(s);
  for (const xs of bySession.values()) xs.sort((a, b) => t(a.ts) - t(b.ts));
  // One row per reply (session and the reply's own time); a measured check of it beats an unmeasured one.
  const best = new Map<string, LogRow>();
  for (const r of rows) {
    if (!r.ran || r.error || r.flagged === undefined || !r.reply_ts || !Number.isFinite(t(r.reply_ts))) continue;
    const k = r.session + "|" + t(r.reply_ts), had = best.get(k);
    if (!had || (!had.measured && r.measured)) best.set(k, r);
  }
  const latest = new Map<string, { row: LogRow; ex: { ts: string; failure: boolean | null } }>();
  let unmeasured = 0, late = 0, unread = 0;
  for (const r of best.values()) {
    if (!r.measured) { unmeasured++; continue; }
    const rt = t(r.reply_ts!);
    const next = (bySession.get(r.session) ?? []).find(e => t(e.ts) > rt && t(e.ts) - rt <= windowMs);
    if (!next) continue;
    // The check must have finished before his next prompt existed, or it could have read it.
    if (!r.done_ts || !(t(r.done_ts) < t(next.ts))) { late++; continue; }
    if (next.failure === null) { unread++; continue; }
    const k = r.session + "|" + next.ts, had = latest.get(k);
    if (!had || t(had.row.reply_ts!) < rt) latest.set(k, { row: r, ex: next });
  }
  return { joined: [...latest.values()].map(({ row, ex }) => ({ flagged: row.flagged!, failure: ex.failure as boolean })), unmeasured, late, unread };
}
export interface Verdict { turns: number; failures: number; flagged: number; rate_flagged: number | null; rate_unflagged: number | null; ratio: number | "unbounded" | null; p: number | null; read: string }
export const MIN_FAILURES = 80, MIN_RATIO = 1.5;
export function verdict(js: Joined[]): Verdict {
  const f = js.filter(j => j.flagged), u = js.filter(j => !j.flagged), fails = js.filter(j => j.failure).length;
  const a = f.filter(j => j.failure).length, b = u.filter(j => j.failure).length;
  const rf = f.length ? a / f.length : null, ru = u.length ? b / u.length : null;
  const ratio = rf === null || ru === null ? null : ru === 0 ? (rf > 0 ? Infinity : null) : rf / ru;
  // Exact in integers: a/nf >= 1.5 * b/nu  <=>  2*a*nu >= 3*b*nf.
  const atRatio = f.length > 0 && u.length > 0 && a > 0 && 2 * a * u.length >= 3 * b * f.length;
  const p = f.length && u.length ? fisherAtLeast(a, f.length, b, u.length) : null, r3 = (x: number | null) => x === null ? null : Math.round(x * 1000) / 1000;
  const read = fails < MIN_FAILURES ? "too early: " + fails + " of " + MIN_FAILURES + " failure reactions joined"
    : atRatio && p !== null && p < 0.05 ? "signal: flagged turns draw a failure reaction " + (ratio !== null && Number.isFinite(ratio) ? ratio.toFixed(2) + " times" : "far more") + " as often"
    : "no signal: flagged turns are not reliably worse (ratio " + (ratio === null ? "–" : Number.isFinite(ratio) ? ratio.toFixed(2) : "unbounded") + ")";
  return { turns: js.length, failures: fails, flagged: f.length, rate_flagged: r3(rf), rate_unflagged: r3(ru), ratio: ratio === Infinity ? "unbounded" : r3(ratio), p: r3(p), read };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] !== "score") { console.error("usage: AskCheck.ts score [--json]"); process.exit(2); }
  const rows: LogRow[] = existsSync(logPath()) ? readFileSync(logPath(), "utf8").split("\n").flatMap(l => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } }) : [];
  const { labelled } = await import("./ReplyOutcomes");
  const read = new Map(labelled().map(l => [l.ex.id, l.failure] as const));
  const jr = joinNext(rows, loadExchanges().map(e => ({ session: e.session, ts: e.ts, failure: read.get(e.id) ?? null })));
  const v = verdict(jr.joined);
  const nRan = rows.filter(r => r.ran).length, skipped = rows.filter(r => !r.ran).length, errors = rows.filter(r => r.error).length;
  const pct = (x: number | null) => x === null ? "–" : (100 * x).toFixed(0) + "%";
  console.log(argv.includes("--json") ? JSON.stringify({ ran: nRan, skipped, errors, unmeasured: jr.unmeasured, late: jr.late, unread: jr.unread, ...v }, null, 1)
    : "checks run " + nRan + " · skipped " + skipped + " · errors " + errors + " · left out: measured nothing " + jr.unmeasured + ", finished after his reply " + jr.late + ", reply not yet read " + jr.unread + "\n  joined " + v.turns + " (" + v.failures + " failure reactions) · flagged " + v.flagged + " · failure reaction after a flagged turn " + pct(v.rate_flagged) + " vs unflagged " + pct(v.rate_unflagged) + " · p " + (v.p ?? "–") + "\n  " + v.read);
}
