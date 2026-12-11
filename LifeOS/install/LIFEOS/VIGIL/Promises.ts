#!/usr/bin/env bun
/**
 * Promises.ts — Vigil F16 ISC-507: a promise {{PRINCIPAL_NAME}} makes in an outbound text becomes one tracked commitment, and
 * Vigil texts him on the due day if it is still open. (LIFEOS/VIGIL/ISA.md F16, maintainer-side and not in the public release; ISC-507; the Socrates question
 * `promises-tracked` is ISC-508.)
 *
 * The advocate (Advocate.ts runPrepare) hands every thread with new `conversations` rows to `promiseHandler`. For each
 * outbound iMessage row it finds the message in the Messages reader's threads.json (the record carries pointers only),
 * skips any message with no promise cue (code, no model), and asks `CommitmentDetect.ts detectCommitment()` (the
 * commitment-detect judgment-layer question, then Haiku). A detected promise with a due date that is not already
 * tracked becomes ONE commitment, keyed by thread, due date and subject, through `CommitmentLog.ts` (a Type:commitment
 * issue in the private work repo). A promise with no due date is counted, never logged.
 *
 * `remindDue` runs after each advocate pass: a commitment due today (in the principal's zone) whose issue is still open gets
 * one text to {{PRINCIPAL_NAME}} between 09:00 and 21:00, through Vigil's own job-text door (`Vigil.ts emit --source promises
 * --class prep --now`, F12). ISC-441: nothing here contacts anyone but {{PRINCIPAL_NAME}}. The issue invites, assigns and
 * mentions no one, and the only send carries no recipient.
 *
 * MODE: USER/CONFIG/promises.json `{ "mode": "dry-run" | "live" }`, dry-run when the file is absent. Dry-run detects
 * and records `would-log` and `would-remind` in its own ledger, and never creates an issue or sends a text. Switch live:
 * write `{"mode":"live"}` to USER/CONFIG/promises.json.
 *
 * State (local, 0600, under the Vigil state dir): promises/seen.jsonl (thread, msg, result: a message is detected
 * once), promises/commitments.jsonl (key, thread, due, subject, beneficiary, status, url), promises/reminders.jsonl.
 * Replay gets no message text: the advocate's decision row names each promise by key, due date and status, and each
 * reminder writes one `promise-reminder` row with key, due date and outcome.
 * @version 1.0.0
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { invariant } from "../TOOLS/Invariant";
import { lifeosPath } from "../TOOLS/Paths";
import type { AppendResult, ReplayInput } from "../REPLAY/index";
import type { ChatEntry, HandlerResult, PrepareHandler, ThreadWork } from "./Advocate";
import { localParts } from "./Plans";
import { stateDir } from "./State";

const run = promisify(execFile);

export type PromiseMode = "dry-run" | "live";
export const PROMISE_SOURCE = "promises";
export const REMINDER_KIND = "promise-reminder";
/** A detection below this confidence is not tracked. */
export const MIN_CONFIDENCE = 0.6;
/** Due-day texts go out between these local hours only. */
export const REMIND_FROM_HOUR = 9;
export const REMIND_UNTIL_HOUR = 21;
/**
 * Code prefilter, no model: an outbound text with none of these cues is not a promise, so it costs no engine call.
 * First-person future and offers ("I'll", "I will", "let me", "gonna"), a send/get/follow-up verb in the future, or a
 * deadline phrase ("by Friday", "tomorrow", "next week", "EOD").
 */
export const PROMISE_CUE = /\b(i['’]?ll|i will|i['’]?m going to|i am going to|gonna|let me|i can (send|get|do|have)|will (send|get|do|share|follow|circle|have|look|call|text|email)|promise|by (mon|tues|wednes|thurs|fri|satur|sun)day|by (tomorrow|tonight|eod|end of|next|the)|tomorrow|next week|this week|eod)\b/i;
const CLAUDE_DIR = join(import.meta.dir, "..", "..");
const COMMITMENT_LOG = join(CLAUDE_DIR, "LIFEOS", "TOOLS", "CommitmentLog.ts");
const VIGIL = join(import.meta.dir, "Vigil.ts");
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface Detection { detected: boolean; subject: string | null; beneficiary: string | null; due: string | null; confidence: number; error?: string }
export type CommitmentStatus = "logged" | "would-log";
export interface Commitment { key: string; thread: string; msg: string; due: string; subject: string; beneficiary: string; mode: PromiseMode; status: CommitmentStatus; url: string | null; ts: string }

export interface PromiseDeps {
  mode: PromiseMode;
  now: () => Date;
  /** <Vigil state dir>/promises */
  dir: string;
  detect: (text: string, today: string) => Promise<Detection>;
  /** Creates the Type:commitment issue through CommitmentLog.ts and returns its URL. */
  log: (c: { beneficiary: string; subject: string; due: string; sourceLink: string }) => Promise<string>;
  issueState: (url: string) => Promise<"open" | "closed">;
  /** Hands Vigil one job text for {{PRINCIPAL_NAME}}; true when Vigil sent it. There is no recipient: it only reaches {{PRINCIPAL_NAME}}. */
  send: (text: string, key: string) => Promise<boolean>;
  append: (input: ReplayInput) => AppendResult;
}

export function readPromiseMode(path = lifeosPath("USER", "CONFIG", "promises.json")): PromiseMode {
  try { return (JSON.parse(readFileSync(path, "utf8")) as { mode?: unknown }).mode === "live" ? "live" : "dry-run"; }
  catch { return "dry-run"; }
}

export const defaultPromisesDir = (): string => join(stateDir(), "promises");

/** One commitment per thread, due date and subject (case, spacing and punctuation folded). */
export function promiseKey(thread: string, due: string, subject: string): string {
  const norm = subject.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return createHash("sha256").update(`${thread}|${due}|${norm}`).digest("hex").slice(0, 32);
}

// ── Ledgers ──────────────────────────────────────────────────────────────────

function jsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as T]; } catch { return []; } });
}
function appendLine(path: string, row: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  appendFileSync(path, JSON.stringify(row) + "\n", { mode: 0o600 });
}

export const readCommitments = (dir: string): Commitment[] => jsonl<Commitment>(join(dir, "commitments.jsonl"));
const seenSet = (dir: string): Set<string> => new Set(jsonl<{ thread: string; msg: string }>(join(dir, "seen.jsonl")).map((r) => `${r.thread}|${r.msg}`));
const remindedSet = (dir: string): Set<string> => new Set(jsonl<{ key: string }>(join(dir, "reminders.jsonl")).map((r) => r.key));

function markSeen(dir: string, thread: string, msg: string, result: string, ts: string): void {
  invariant(/^messages:[0-9a-f]{16}$/.test(thread) && msg.length > 0, "promises: a seen row names a thread and a message id");
  appendLine(join(dir, "seen.jsonl"), { thread, msg, result, ts });
}

function recordCommitment(dir: string, c: Commitment): void {
  invariant(/^[0-9a-f]{32}$/.test(c.key) && DATE_RE.test(c.due), "promises: a commitment has a key and a YYYY-MM-DD due date");
  invariant((c.status === "logged") === (c.url !== null), "promises: a logged commitment has an issue URL, a would-log one has none");
  invariant(c.status === "would-log" || c.mode === "live", "promises: only live mode logs a commitment");
  invariant(!readCommitments(dir).some((x) => x.key === c.key), `promises: commitment ${c.key} is already tracked`);
  appendLine(join(dir, "commitments.jsonl"), c);
}

// ── The handler ──────────────────────────────────────────────────────────────

/** The outbound message a row points at: chat.db rowid first, else the same instant from {{PRINCIPAL_NAME}}. */
function entryFor(messages: ChatEntry[], msg: string, at: string): ChatEntry | undefined {
  return messages.find((m) => m.fromMe && String(m.rowid) === msg) ?? messages.find((m) => m.fromMe && Date.parse(m.at) === Date.parse(at));
}

export function promiseHandler(deps: PromiseDeps): PrepareHandler {
  return {
    name: "promises",
    handles: (w: ThreadWork) => w.rows.some((r) => r.channel === "imessage" && r.direction === "out"),
    async handle(w: ThreadWork): Promise<HandlerResult> {
      if (!w.chat) return { outcome: "let-be", reason: "promises: thread not in the reader's threads.json yet", retry: true };
      const now = deps.now(), ts = now.toISOString(), today = localParts(now).date;
      const seen = seenSet(deps.dir);
      const tracked = new Set(readCommitments(deps.dir).map((c) => c.key));
      const found: Array<{ key: string; due: string; status: string }> = [];
      const counts = { messages: 0, cue: 0, none: 0, undated: 0 };
      const waits: string[] = [];
      for (const r of w.rows.filter((x) => x.channel === "imessage" && x.direction === "out")) {
        if (seen.has(`${w.thread}|${r.msg}`)) continue;
        const entry = entryFor(w.chat.messages, r.msg, r.at);
        if (!entry || typeof entry.text !== "string") { waits.push("message not in threads.json yet"); continue; }
        counts.messages++;
        if (!PROMISE_CUE.test(entry.text)) { markSeen(deps.dir, w.thread, r.msg, "no-cue", ts); continue; }
        counts.cue++;
        const d = await deps.detect(entry.text, today);
        if (d.error) { waits.push(`detect failed: ${d.error.slice(0, 80)}`); continue; }
        if (!d.detected || d.confidence < MIN_CONFIDENCE) { counts.none++; markSeen(deps.dir, w.thread, r.msg, "none", ts); continue; }
        if (!d.due || !DATE_RE.test(d.due)) { counts.undated++; markSeen(deps.dir, w.thread, r.msg, "no-due", ts); continue; }
        if (d.due < today) { markSeen(deps.dir, w.thread, r.msg, "past-due", ts); continue; }
        const subject = (d.subject ?? "follow up").slice(0, 200);
        const beneficiary = (d.beneficiary ?? w.chat.name?.trim()?.split(/\s+/)[0] ?? "them").slice(0, 80) || "them";
        const key = promiseKey(w.thread, d.due, subject);
        if (tracked.has(key)) { found.push({ key, due: d.due, status: "exists" }); markSeen(deps.dir, w.thread, r.msg, "exists", ts); continue; }
        let url: string | null = null;
        if (deps.mode === "live") {
          try { url = await deps.log({ beneficiary, subject, due: d.due, sourceLink: `${w.thread}:${r.msg}` }); }
          catch (e) { waits.push(`commitment log failed: ${String((e as Error).message).slice(0, 80)}`); continue; }
        }
        const status: CommitmentStatus = url ? "logged" : "would-log";
        recordCommitment(deps.dir, { key, thread: w.thread, msg: r.msg, due: d.due, subject, beneficiary, mode: deps.mode, status, url, ts });
        tracked.add(key);
        markSeen(deps.dir, w.thread, r.msg, status, ts);
        found.push({ key, due: d.due, status });
      }
      const made = found.filter((f) => f.status === "logged" || f.status === "would-log").length;
      const reason = `promises (${deps.mode}): ${counts.messages} outbound read, ${counts.cue} with a cue, ${found.length} dated promise(s), ${made} new commitment(s)${counts.undated ? `, ${counts.undated} undated` : ""}${waits.length ? `; waiting: ${[...new Set(waits)].join(", ")}` : ""}`;
      return { outcome: made ? "prepare" : "let-be", reason, ...(waits.length ? { retry: true } : {}), data: { mode: deps.mode, promises: found } };
    },
  };
}

// ── The due-day text ─────────────────────────────────────────────────────────

export function reminderText(c: Pick<Commitment, "beneficiary" | "subject" | "url">): string {
  return `Due today: you told ${c.beneficiary} you would ${c.subject}. Still open${c.url ? `: ${c.url}` : "."}`;
}

export interface RemindSummary { due: number; sent: number; outcomes: Array<{ key: string; outcome: string }>; note?: string }

/** Texts {{PRINCIPAL_NAME}} once about each commitment due today that is still open. Dry-run records would-remind and sends nothing. */
export async function remindDue(deps: PromiseDeps): Promise<RemindSummary> {
  const now = deps.now(), { date: today, time } = localParts(now), hour = Number(time.slice(0, 2));
  if (hour < REMIND_FROM_HOUR || hour >= REMIND_UNTIL_HOUR) return { due: 0, sent: 0, outcomes: [], note: "outside reminder hours" };
  const reminded = remindedSet(deps.dir);
  const dueToday = readCommitments(deps.dir).filter((c) => c.due === today && !reminded.has(c.key));
  const outcomes: RemindSummary["outcomes"] = [];
  let sent = 0;
  for (const c of dueToday) {
    let outcome: string;
    if (deps.mode !== "live" || c.status !== "logged" || !c.url) outcome = "would-remind";
    else {
      let state: "open" | "closed";
      try { state = await deps.issueState(c.url); } catch { continue; } // unreadable: the next run tries again today
      if (state === "closed") outcome = "closed";
      else {
        const text = reminderText(c);
        invariant(text.length <= 600, "promises: a reminder is one short line");
        outcome = (await deps.send(text, `promise:${c.key}`)) ? "sent" : "handed-not-sent";
        if (outcome === "sent") sent++;
      }
    }
    invariant(!remindedSet(deps.dir).has(c.key), `promises: commitment ${c.key} was already reminded`);
    appendLine(join(deps.dir, "reminders.jsonl"), { key: c.key, outcome, ts: now.toISOString() });
    deps.append({ writer: "wf:vigil-advocate", stream: "vigil", class: "personal", kind: REMINDER_KIND, ref: c.thread, data: { key: c.key, due: c.due, outcome, mode: deps.mode } });
    outcomes.push({ key: c.key, outcome });
  }
  return { due: dueToday.length, sent, outcomes };
}

// ── Live seams ───────────────────────────────────────────────────────────────

function refuseUnderTest(what: string): void {
  if (process.env.NODE_ENV === "test") throw new Error(`promises: the real ${what} is refused under NODE_ENV=test; pass a stub`);
}

export async function livePromiseDeps(): Promise<PromiseDeps> {
  const replay = await import("../REPLAY/index");
  return {
    mode: readPromiseMode(),
    now: () => new Date(),
    dir: defaultPromisesDir(),
    detect: async (text, today) => {
      refuseUnderTest("commitment detector");
      const { detectCommitment } = await import("../TOOLS/CommitmentDetect");
      return detectCommitment(text, { today });
    },
    log: async (c) => {
      refuseUnderTest("commitment log");
      const { stdout } = await run("bun", [COMMITMENT_LOG, "--beneficiary", c.beneficiary, "--subject", c.subject, "--due", c.due, "--channel", "imessage", "--source-link", c.sourceLink], { timeout: 60_000 });
      const out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { ok?: unknown; url?: unknown };
      if (out.ok !== true || typeof out.url !== "string" || !/^https:\/\/github\.com\//.test(out.url)) throw new Error("CommitmentLog returned no issue URL");
      return out.url;
    },
    issueState: async (url) => {
      refuseUnderTest("issue lookup");
      invariant(/^https:\/\/github\.com\/[^\s]+\/issues\/\d+$/.test(url), "promises: an issue URL is a GitHub issue link");
      const { stdout } = await run("gh", ["issue", "view", url, "--json", "state"], { timeout: 30_000 });
      const s = (JSON.parse(stdout) as { state?: unknown }).state;
      if (s !== "OPEN" && s !== "CLOSED") throw new Error(`unexpected issue state ${String(s)}`);
      return s === "OPEN" ? "open" : "closed";
    },
    send: async (text, key) => {
      refuseUnderTest("text send");
      const dir = mkdtempSync(join(tmpdir(), "vigil-promises-"));
      try {
        const file = join(dir, "text.txt");
        writeFileSync(file, text, { mode: 0o600 });
        const { stdout } = await run("bun", [VIGIL, "emit", "--text-file", file, "--source", PROMISE_SOURCE, "--class", "prep", "--key", key, "--now"], { timeout: 60_000 });
        const r = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { outcome?: string };
        return r.outcome === "sent";
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
    append: (input) => replay.append(input),
  };
}
