/**
 * promises adapter — Vigil ISA F16 ISC-508 (Socrates F2: answers come from engines already running): does every dated
 * promise {{PRINCIPAL_NAME}} made by text in the last week have an open or closed commitment?
 *
 * refs: promises-tracked
 *
 * Reads the advocate's decision rows in Replay from the last 7 days (stream `vigil`, kind `advocate-decision`): the
 * promise handler names each dated promise it detected by key, due date and status. Each key is looked up in the
 * handler's commitment ledger (LIFEOS/VIGIL/Promises.ts, under the Vigil state dir); a commitment with an issue URL is
 * checked against GitHub (`gh issue view --json state`), and OPEN or CLOSED both pass. A detected promise with no
 * ledger entry, or only a dry-run `would-log` one, fails the question, so the miss is caught while the handler is in
 * dry-run or broken. No dated promise in the window passes; an issue that cannot be read is unknown, never pass.
 * Undated promises are not tracked commitments (CommitmentLog needs a due date) and are not counted. Read-only.
 * @version 1.0.0
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Adapter } from "./types";
import type { AnswerInput } from "../Store";
import type { Question } from "../Registry";

const VERSION = "promises/1.0.0";
const WINDOW_MS = 7 * 86_400_000;
/** Handler statuses that mean a dated promise was detected. */
export const DETECTED = new Set(["logged", "would-log", "exists"]);

export interface DetectedPromise { key: string; due: string; status: string; ts: string }
export interface LedgerEntry { key: string; status: string; url: string | null }
export interface PromisesDeps {
  /** Dated promises the advocate detected since this instant. */
  promises: (sinceMs: number) => DetectedPromise[];
  ledger: () => LedgerEntry[];
  issueState: (url: string) => Promise<"open" | "closed">;
  now: () => Date;
}

/** One promise per key: a message seen twice, or a promise repeated, is one promise. */
export function uniquePromises(rows: DetectedPromise[]): DetectedPromise[] {
  const out = new Map<string, DetectedPromise>();
  for (const r of rows) if (DETECTED.has(r.status) && /^[0-9a-f]{32}$/.test(r.key)) out.set(r.key, r);
  return [...out.values()];
}

export async function answerPromisesTracked(q: Question, deps: PromisesDeps): Promise<AnswerInput> {
  const now = deps.now();
  const promises = uniquePromises(deps.promises(now.getTime() - WINDOW_MS));
  const computed_from = { touched: ["Replay stream vigil, kind advocate-decision (7 days)", "Vigil promises commitment ledger", "GitHub issue state (gh issue view)"], untouched: ["outbound messages the advocate never read (the conversations stream's own health is Replay's)", "undated promises"] };
  if (promises.length === 0) return { question_id: q.id, verdict: "pass", value: "0 promises", evidence: "no dated promise detected in the last 7 days", computed_from, closer_version: VERSION };
  const ledger = new Map(deps.ledger().map((c) => [c.key, c]));
  const missing: string[] = [];
  for (const p of promises) {
    const c = ledger.get(p.key);
    if (!c || c.status !== "logged" || !c.url) { missing.push(`${p.key.slice(0, 8)} due ${p.due} (${c ? c.status : "no ledger entry"})`); continue; }
    await deps.issueState(c.url); // open or closed both count; a read failure throws and the answer is unknown
  }
  return missing.length
    ? { question_id: q.id, verdict: "fail", value: `${missing.length}/${promises.length} untracked`, evidence: `detected promises with no open or closed commitment: ${missing.join("; ").slice(0, 400)}`, computed_from, closer_version: VERSION }
    : { question_id: q.id, verdict: "pass", value: `${promises.length}/${promises.length} tracked`, evidence: "every dated promise of the last 7 days has a commitment issue, open or closed", computed_from, closer_version: VERSION };
}

async function liveDeps(): Promise<PromisesDeps> {
  const { scan } = await import("../../REPLAY/index");
  const { readCommitments, defaultPromisesDir } = await import("../../VIGIL/Promises");
  return {
    now: () => new Date(),
    promises: (sinceMs) => scan({ streams: ["vigil"], classes: ["personal"], fromDate: new Date(sinceMs).toISOString().slice(0, 10) }).rows
      .filter((r) => r.kind === "advocate-decision" && Date.parse(r.ts) >= sinceMs)
      .flatMap((r) => {
        const list = ((r.data as { handlers?: { promises?: { promises?: unknown } } } | null)?.handlers?.promises?.promises);
        return Array.isArray(list) ? list.flatMap((p) => { const x = p as Partial<DetectedPromise>; return typeof x.key === "string" && typeof x.due === "string" && typeof x.status === "string" ? [{ key: x.key, due: x.due, status: x.status, ts: r.ts }] : []; }) : [];
      }),
    ledger: () => readCommitments(defaultPromisesDir()).map((c) => ({ key: c.key, status: c.status, url: c.url })),
    issueState: async (url) => {
      if (process.env.NODE_ENV === "test") throw new Error("promises adapter: the real GitHub lookup is refused under NODE_ENV=test");
      if (!/^https:\/\/github\.com\/[^\s]+\/issues\/\d+$/.test(url)) throw new Error("not a GitHub issue URL");
      const { stdout } = await promisify(execFile)("gh", ["issue", "view", url, "--json", "state"], { timeout: 30_000 });
      const s = (JSON.parse(stdout) as { state?: unknown }).state;
      if (s !== "OPEN" && s !== "CLOSED") throw new Error(`unexpected issue state ${String(s)}`);
      return s === "OPEN" ? "open" : "closed";
    },
  };
}

export const promises: Adapter = {
  name: "promises",
  version: VERSION,
  async answers(questions: Question[]): Promise<AnswerInput[]> {
    const deps = await liveDeps();
    const out: AnswerInput[] = [];
    for (const q of questions) {
      if (q.answerer?.ref !== "promises-tracked") { out.push({ question_id: q.id, verdict: "unknown", evidence: `unknown ref ${String(q.answerer?.ref)}`, computed_from: { touched: [], untouched: ["promises"] }, closer_version: VERSION }); continue; }
      try { out.push(await answerPromisesTracked(q, deps)); }
      catch (e) { out.push({ question_id: q.id, verdict: "unknown", evidence: `could not read: ${(e as Error).message.slice(0, 200)}`, computed_from: { touched: [], untouched: ["GitHub issue state"] }, closer_version: VERSION }); }
    }
    return out;
  },
};
