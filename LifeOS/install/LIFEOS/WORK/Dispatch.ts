#!/usr/bin/env bun
/**
 * Dispatch: one tick of the Work dispatcher (Work ISA F3).
 *
 *   bun LIFEOS/WORK/Dispatch.ts tick [--json]      one tick (what the `work-dispatch` workflow runs)
 *   bun LIFEOS/WORK/Dispatch.ts deadman [--json]   alert when the dispatcher has stalled while cards wait in Ready
 *   bun LIFEOS/WORK/Dispatch.ts status [--json]
 *
 * A tick holds a file lock (two ticks never both act), then in order: settles worker runs that ended or went stale,
 * promotes queued children whose dependencies are done, moves parents whose children are all done to done, decomposes
 * board cards in Triage, passes the dispatch label from a validated parent to its children, and finally starts workers
 * for Ready cards that carry the dispatch label, one worker per card, within the caps.
 *
 * Safety is the label and the record. A card is dispatched only when the label's actor, read from the GitHub issue
 * timeline, is on the approved list AND no worker-origin Work tool row on Replay applied it (agents act through the
 * principal's own gh login, so the timeline alone cannot tell them apart), and its body and title have not been changed
 * since by an unapproved actor or a worker (the body becomes the agent's instructions). State lives in plain files under
 * MEMORY/STATE/work-dispatch/. Nothing here names a person, a repo or a DA: they come from USER data.
 *
 * @version 1.0.0.0
 */
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import { emitVigilEvent, vigilEvent, type VigilEvent } from "../TOOLS/lib/VigilOptional";
import { realGhRunner, type GhRunner, type RestIssue } from "./lib/gh";
import type { DispatchLimits } from "./lib/config";
import { BOARD_LABEL, WorkRefusal, blockCard, labelCard, moveCard, statusOf, type WorkCtx } from "./lib/work";
import { notifyAfter, noNotify, type Notifier } from "./Notify";
import { decomposeCard, parseDepends, parseParent, realRowReader, type BoardRow, type DecomposeDeps, type RowReader } from "./Decompose";
import { cardSha, defaultStateDir, extraRow, heartbeatPath, recordWorkerSession, resultPath, runsDir, spawnWorkerProcess, type RunResult } from "./Worker";

export type Spawner = (job: { card: number; session: string; cardSha: string }) => { pid: number };
export type Alive = (pid: number) => boolean;
export type Emit = (e: VigilEvent) => void;

export const realAlive: Alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
const realEmit: Emit = (e) => {
  try { emitVigilEvent(e); } catch (err) { console.error(`[work-dispatch] vigil event refused: ${err instanceof Error ? err.message : String(err)}`); }
};

export interface TickDeps {
  ctx: WorkCtx;
  /** The gh runner the context was built on (WorkCtx hides it); used for timeline and edit-history reads. */
  runner?: GhRunner;
  cfg: DispatchLimits;
  stateDir?: string;
  now?: () => number;
  spawn?: Spawner;
  alive?: Alive;
  rows?: RowReader;
  emit?: Emit;
  uuid?: () => string;
  /** Decomposer settings, or false to skip the decompose step. Default: on, real model. */
  decompose?: Omit<DecomposeDeps, "ctx" | "depth" | "rows" | "onCap"> | false;
  /** A lock older than this is stale even when its pid lives (a hung tick). Default 10 minutes. */
  lockTtlMs?: number;
  /** Texts for needs-human blocks and finished parents (F4). Default: the live notifier on the live state dir, none when a test passes its own stateDir. */
  notify?: Notifier;
}

export interface TickResult {
  ran: boolean;
  skipped?: string;
  dispatched: number[];
  promoted: number[];
  completedParents: number[];
  settled: number[];
  decomposed: number[];
  cascaded: number[];
  refused: Array<{ card: number; reason: string }>;
}

// ── plain-file state ────────────────────────────────────────────────────────

interface CardLedger { runs: number; failures: number; capBlocked?: boolean; capBlockedAt?: string; capNotified?: boolean; decomposeFailures?: number; depthNotified?: boolean }
interface Ledger { cards: Record<string, CardLedger>; days: Record<string, { runs: number; notified?: boolean }>; deadMan?: { notifiedFor?: string; since?: string } }
interface RunRecord { card: number; session: string; pid: number | null; startedAt: string; attempt: number; state: "running" | "settled"; note?: string }
interface LastTick { completedAt: string; dispatched: number[] }

const ledgerPath = (d: string) => join(d, "ledger.json");
const lastTickPath = (d: string) => join(d, "last-tick.json");
const runPath = (d: string, card: number) => join(runsDir(d), `${card}.json`);

function readJson<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, "utf-8")) as T; } catch { return fallback; }
}
function writeAtomic(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function loadLedger(d: string): Ledger {
  const l = readJson<Partial<Ledger>>(ledgerPath(d), {});
  return { cards: l.cards ?? {}, days: l.days ?? {}, deadMan: l.deadMan };
}
function saveLedger(d: string, l: Ledger): void {
  for (const [k, c] of Object.entries(l.cards)) {
    invariant(/^\d+$/.test(k), `ledger card key must be a number, got ${k}`);
    invariant(c.runs >= 0 && c.failures >= 0, `ledger counts for card ${k} cannot be negative`);
  }
  for (const [k, c] of Object.entries(l.days)) invariant(/^\d{4}-\d{2}-\d{2}$/.test(k) && c.runs >= 0, `ledger day ${k} is malformed`);
  writeAtomic(ledgerPath(d), JSON.stringify(l, null, 2));
}
const cardLedger = (l: Ledger, n: number): CardLedger => (l.cards[String(n)] ??= { runs: 0, failures: 0 });

function readRun(d: string, card: number): RunRecord | null {
  const r = readJson<RunRecord | null>(runPath(d, card), null);
  return r && r.card === card ? r : null;
}
function writeRun(d: string, r: RunRecord): void {
  invariant(Number.isInteger(r.card) && r.card > 0, "a run record names a card");
  invariant(/^[0-9a-f-]{36}$/i.test(r.session), "a run record names a session uuid");
  invariant(r.state === "running" || r.state === "settled", "a run record has a known state");
  writeAtomic(runPath(d, r.card), JSON.stringify(r));
}
/** Append a finished run to history.jsonl and clear its files, so the next dispatch can claim the card again. */
function archiveRun(d: string, r: RunRecord): void {
  invariant(r.state === "settled", "only a settled run is archived");
  appendFileSync(join(d, "history.jsonl"), JSON.stringify({ ...r, archivedAt: new Date().toISOString() }) + "\n");
  for (const p of [runPath(d, r.card), heartbeatPath(d, r.card), resultPath(d, r.card)]) rmSync(p, { force: true });
}
function listRuns(d: string): RunRecord[] {
  if (!existsSync(runsDir(d))) return [];
  return readdirSync(runsDir(d)).filter((f) => /^\d+\.json$/.test(f)).map((f) => readRun(d, Number(f.slice(0, -5)))).filter((r): r is RunRecord => r !== null);
}

// ── the lock (ISC-25) ───────────────────────────────────────────────────────

interface LockBody { pid: number; token: string; ts: number }
export interface Lock { release(): void }

/** Take the tick lock, or null when another live tick holds it. A dead holder's or an expired lock is stolen once. */
export function acquireLock(stateDir: string, now: number, alive: Alive, ttlMs = 600_000): Lock | null {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "tick.lock");
  const mine: LockBody = { pid: process.pid, token: randomUUID(), ts: now };
  const read = (p: string): LockBody | null => { try { return JSON.parse(readFileSync(p, "utf-8")) as LockBody; } catch { return null; } };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, JSON.stringify(mine));
      closeSync(fd);
      return { release: () => { if (read(path)?.token === mine.token) rmSync(path, { force: true }); } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const cur = read(path);
    if (!cur) continue; // vanished or half-written: try again
    const stale = !alive(cur.pid) || now - cur.ts > ttlMs;
    if (!stale) return null;
    const grave = `${path}.stale.${mine.token}`;
    try { renameSync(path, grave); } catch { continue; }
    const moved = read(grave);
    if (moved && moved.token !== cur.token) {
      // took a live lock that was created after we looked: put it back and stand down
      try { linkSync(grave, path); } catch { /* another tick already holds a new lock */ }
      rmSync(grave, { force: true });
      return null;
    }
    rmSync(grave, { force: true });
  }
  return null;
}

// ── provenance: who applied the label, who edited the card (ISC-23, 24, 46) ──

interface TimelineEvent { event: string; created_at: string; actor?: { login?: string } | null; label?: { name?: string } | null }

export async function fetchTimeline(runner: GhRunner, repo: string, n: number): Promise<TimelineEvent[]> {
  const r = await runner(["api", "--paginate", `repos/${repo}/issues/${n}/timeline?per_page=100`, "--jq", ".[]"]);
  if (r.code !== 0) throw new Error(`timeline of #${n}: ${r.stderr.trim().slice(0, 200)}`);
  return r.stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as TimelineEvent);
}

const EDITS_QUERY = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){lastEditedAt editor{login} userContentEdits(first:100){totalCount nodes{createdAt editor{login}}}}}}";

export interface BodyEdit { at: string; login: string | null }
export interface EditHistory { lastEditedAt: string | null; edits: BodyEdit[]; lastEditor: string | null; /** every edit is in `edits`; false or absent when the history was longer than one page */ complete?: boolean }
export async function fetchBodyEdits(runner: GhRunner, repo: string, n: number): Promise<EditHistory> {
  const [owner, name] = repo.split("/");
  invariant(owner && name, `repo must be owner/name, got ${repo}`);
  const r = await runner(["api", "graphql", "-f", `query=${EDITS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${n}`]);
  if (r.code !== 0) throw new Error(`edit history of #${n}: ${r.stderr.trim().slice(0, 200)}`);
  const issue = JSON.parse(r.stdout)?.data?.repository?.issue;
  if (!issue) throw new Error(`edit history of #${n}: no issue in reply`);
  const nodes: any[] = issue.userContentEdits?.nodes ?? [];
  return {
    lastEditedAt: issue.lastEditedAt ?? null,
    lastEditor: issue.editor?.login ?? null,
    edits: nodes.map((x) => ({ at: String(x.createdAt), login: x.editor?.login ?? null })),
    complete: typeof issue.userContentEdits?.totalCount === "number" && issue.userContentEdits.totalCount <= nodes.length,
  };
}

export type ProvenanceFail = "no-label-event" | "label-actor-unapproved" | "label-applied-by-worker" | "body-edited" | "lookup-failed";
export type Provenance = { ok: true; actor: string; labeledAt: string } | { ok: false; reason: ProvenanceFail; detail: string };

const isApproved = (login: string | null | undefined, approved: string[]): boolean => !!login && approved.some((a) => a.toLowerCase() === login.toLowerCase());

export type CascadeVerdict = { ok: true } | { ok: false; detail: string };

/**
 * May a child card take its parent's dispatch label? A person approved the parent by labelling it; nobody read the
 * child. So the child's words must be wholly the work of approved accounts: opened by one, and every body edit and
 * rename by one, at any time. A history that cannot be read in full fails.
 */
export function judgeCascadeChild(o: { author: string | undefined; approved: string[]; timeline: TimelineEvent[]; edits: EditHistory }): CascadeVerdict {
  const off = (who: string | null | undefined) => `${who || "an unknown account"}, who is not on the approved list`;
  if (!isApproved(o.author, o.approved)) return { ok: false, detail: `it was opened by ${off(o.author)}` };
  if (o.edits.complete !== true) return { ok: false, detail: "its edit history could not be read in full" };
  const edit = o.edits.edits.find((e) => !isApproved(e.login, o.approved));
  if (edit) return { ok: false, detail: `its text was changed by ${off(edit.login)}` };
  if (o.edits.lastEditedAt && !isApproved(o.edits.lastEditor, o.approved)) return { ok: false, detail: `its text was changed by ${off(o.edits.lastEditor)}` };
  const renamed = o.timeline.find((e) => e.event === "renamed" && !isApproved(e.actor?.login, o.approved));
  if (renamed) return { ok: false, detail: `its title was changed by ${off(renamed.actor?.login)}` };
  return { ok: true };
}

/**
 * May this card's dispatch label and body be trusted as the principal's instruction? Pure over the fetched facts so the
 * rule is testable without a network: timeline events, edit history and the card's Replay rows.
 */
export function judgeProvenance(o: {
  label: string; approved: string[]; card: number; timeline: TimelineEvent[];
  edits: EditHistory; rows: BoardRow[];
  /** Login that opened the card; needed when the label reached it by cascade. */
  author?: string;
}): Provenance {
  const t = (s: string) => Date.parse(s);
  const labelEvents = o.timeline.filter((e) => e.event === "labeled" && e.label?.name === o.label).sort((a, b) => t(a.created_at) - t(b.created_at));
  const last = labelEvents[labelEvents.length - 1];
  if (!last) return { ok: false, reason: "no-label-event", detail: "no labeled event for the dispatch label on the timeline" };
  const actor = last.actor?.login ?? "";
  if (!isApproved(actor, o.approved)) return { ok: false, reason: "label-actor-unapproved", detail: `label applied by ${actor || "an unknown actor"}, not on the approved list` };
  const labeledAt = t(last.created_at);
  // A worker-origin row that applied the label counts against it unless the label was removed and re-applied after it.
  const lastRemoved = o.timeline.filter((e) => e.event === "unlabeled" && e.label?.name === o.label && t(e.created_at) <= labeledAt).map((e) => t(e.created_at)).sort((a, b) => b - a)[0] ?? -Infinity;
  const mine = o.rows.filter((r) => r.data.card === o.card && r.data.origin === "worker");
  const workerLabel = mine.find((r) =>
    ((r.data.move === "label" && Array.isArray(r.data.added) && r.data.added.includes(o.label)) ||
     (r.data.move === "create" && Array.isArray(r.data.labels) && r.data.labels.includes(o.label))) && t(r.ts) >= lastRemoved);
  if (workerLabel) return { ok: false, reason: "label-applied-by-worker", detail: "a worker-origin Work tool row applied the dispatch label" };
  // The label reached this card by cascade from its parent and no person has re-applied it since: nobody read this
  // card, so the cascade rule holds again here, where an edit that landed between the cascade's check and its label shows.
  const cascaded = o.rows.some((r) => r.data.card === o.card && r.data.move === "cascade" && t(r.ts) >= lastRemoved);
  if (cascaded) {
    const child = judgeCascadeChild({ author: o.author, approved: o.approved, timeline: o.timeline, edits: o.edits });
    if (!child.ok) return { ok: false, reason: "body-edited", detail: child.detail };
  }
  // Body and title: nobody off the approved list, and no worker, may have changed them since the label. GitHub stamps
  // events to the second, so an edit in the label's own second cannot be placed before or after it and counts as after.
  if (o.edits.lastEditedAt && t(o.edits.lastEditedAt) >= labeledAt && o.edits.complete !== true) {
    return { ok: false, reason: "body-edited", detail: "the card changed at or after dispatch approval and its edit history is incomplete" };
  }
  const badEdit = o.edits.edits.find((e) => t(e.at) >= labeledAt && !isApproved(e.login, o.approved));
  const renamed = o.timeline.find((e) => e.event === "renamed" && t(e.created_at) >= labeledAt && !isApproved(e.actor?.login, o.approved));
  const unseen = o.edits.lastEditedAt && t(o.edits.lastEditedAt) >= labeledAt && o.edits.edits.every((e) => t(e.at) < labeledAt) && !isApproved(o.edits.lastEditor, o.approved);
  const workerEdit = mine.find((r) => r.data.move === "edit-body" && t(r.ts) >= labeledAt);
  if (badEdit || renamed || unseen || workerEdit) {
    const who = badEdit?.login ?? renamed?.actor?.login ?? (workerEdit ? "a worker session" : o.edits.lastEditor) ?? "an unknown actor";
    return { ok: false, reason: "body-edited", detail: `the card's text was changed by ${who} after the dispatch label was applied` };
  }
  return { ok: true, actor, labeledAt: last.created_at };
}

async function checkProvenance(d: Required<Pick<TickDeps, "runner" | "cfg">> & { ctx: WorkCtx; rows: BoardRow[] }, issue: RestIssue): Promise<Provenance> {
  try {
    const [timeline, edits] = await Promise.all([fetchTimeline(d.runner, d.ctx.repo, issue.number), fetchBodyEdits(d.runner, d.ctx.repo, issue.number)]);
    return judgeProvenance({ label: d.ctx.dispatchLabel, approved: d.cfg.approvedLabelers, card: issue.number, timeline, edits, rows: d.rows, author: issue.author });
  } catch (e) {
    return { ok: false, reason: "lookup-failed", detail: e instanceof Error ? e.message : String(e) };
  }
}

// ── vigil events for caps and the dead man ──────────────────────────────────

function capEvent(emit: Emit, ref: string, state: string, title: string, summary: string): void {
  emit(vigilEvent("work-dispatch", ref, state, "medium", title, summary, "infra"));
}

// ── the tick ────────────────────────────────────────────────────────────────

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function runTick(deps: TickDeps): Promise<TickResult> {
  const { ctx, cfg } = deps;
  const stateDir = deps.stateDir ?? defaultStateDir();
  const now = deps.now ?? Date.now;
  const alive = deps.alive ?? realAlive;
  const emit = deps.emit ?? realEmit;
  const runner = deps.runner ?? realGhRunner;
  const spawn = deps.spawn ?? ((j) => spawnWorkerProcess(j));
  const notify = deps.notify ?? (deps.stateDir ? noNotify : notifyAfter);
  const result: TickResult = { ran: false, dispatched: [], promoted: [], completedParents: [], settled: [], decomposed: [], cascaded: [], refused: [] };
  invariant(cfg.maxWorkers >= 1 && cfg.maxAttempts >= 1 && cfg.staleAfterMinutes >= 1, "dispatch limits are positive");

  const lock = acquireLock(stateDir, now(), alive, deps.lockTtlMs);
  if (!lock) return { ...result, skipped: "another tick holds the lock" };
  try {
    result.ran = true;
    const ledger = loadLedger(stateDir);
    const touched = new Set<number>();
    let rowCache: BoardRow[] | null = null;
    const rows = () => (rowCache ??= (deps.rows ?? realRowReader)());
    let issues = await ctx.gh.listIssues("open");
    const byNumber = new Map(issues.map((i) => [i.number, i]));
    const stateOf = async (n: number): Promise<RestIssue | null> => {
      const hit = byNumber.get(n);
      if (hit) return hit;
      try { const i = await ctx.gh.getIssue(n); byNumber.set(n, i); return i; } catch { return null; }
    };
    const isDone = (i: RestIssue | null) => !!i && (i.state === "closed" || statusOf(i.labels, i.state) === "done");

    // 1. settle worker runs: ended, or stale (ISC-28, 29, 74, 75)
    const failure = async (card: number): Promise<void> => {
      const cl = cardLedger(ledger, card);
      cl.failures++;
      const issue = await stateOf(card);
      if (!issue || statusOf(issue.labels, issue.state) !== "in-progress") return;
      if (cl.failures >= cfg.maxAttempts) {
        await blockCard(ctx, card, "capability", `This card failed ${cl.failures} runs in a row, so it is blocked until a person moves it. Check the run history, then move it back to Ready.`);
        cl.capBlocked = true;
        cl.capBlockedAt = new Date(now()).toISOString();
      } else {
        await moveCard(ctx, card, "ready");
      }
      touched.add(card);
    };
    const staleMs = cfg.staleAfterMinutes * 60_000;
    for (const rec of listRuns(stateDir)) {
      if (rec.state === "settled") continue;
      const res = readJson<RunResult | null>(resultPath(stateDir, rec.card), null);
      if (res && res.session === rec.session) {
        if (res.outcome === "succeeded") cardLedger(ledger, rec.card).failures = 0;
        else await failure(rec.card);
        writeRun(stateDir, { ...rec, state: "settled", note: res.outcome });
        result.settled.push(rec.card);
        continue;
      }
      const hb = readJson<{ session?: string; ts?: string } | null>(heartbeatPath(stateDir, rec.card), null);
      const beat = hb && hb.session === rec.session && hb.ts ? Date.parse(hb.ts) : 0;
      const last = Math.max(Date.parse(rec.startedAt), beat);
      if (now() - last <= staleMs) continue;
      const live = rec.pid !== null && alive(rec.pid);
      ctx.replay(extraRow({ card: rec.card, move: "stale", actor: await ctx.actor(), origin: "human", session: rec.session, detail: { outcome: live ? "process-alive" : "process-gone", pid: rec.pid, silentMinutes: Math.round((now() - last) / 60_000) } }));
      if (live) {
        const issue = await stateOf(rec.card);
        if (issue && statusOf(issue.labels, issue.state) === "in-progress") {
          await blockCard(ctx, rec.card, "transient", `The worker has sent no heartbeat for ${cfg.staleAfterMinutes} minutes but its process is still running, so it is not restarted. Look at the live session, then move the card back to Ready.`);
          touched.add(rec.card);
        }
        writeRun(stateDir, { ...rec, state: "settled", note: "stale-alive" });
      } else {
        await failure(rec.card);
        writeRun(stateDir, { ...rec, state: "settled", note: "stale-dead" });
      }
      result.settled.push(rec.card);
    }

    // 2. promote queued children whose dependencies are all done (ISC-18)
    for (const i of issues) {
      if (i.state !== "open" || !i.labels.includes(BOARD_LABEL) || statusOf(i.labels, i.state) !== "queued") continue;
      const deps_ = parseDepends(i.body);
      if (deps_.length === 0 || deps_.includes(i.number)) continue;
      let all = true;
      for (const d of deps_) if (!isDone(await stateOf(d))) { all = false; break; }
      if (!all) continue;
      await moveCard(ctx, i.number, "ready");
      touched.add(i.number);
      result.promoted.push(i.number);
    }

    // 3. a parent whose children are all done is done (ISC-20, 70)
    for (const i of issues) {
      if (i.state !== "open" || !i.labels.includes(BOARD_LABEL) || !i.subIssues || i.subIssues.total === 0) continue;
      if (statusOf(i.labels, i.state) === "done") continue;
      if (i.subIssues.completed < i.subIssues.total) continue;
      await moveCard(ctx, i.number, "done");
      await notify(ctx, i.number); // ISC-33
      touched.add(i.number);
      result.completedParents.push(i.number);
    }

    // 4. decompose board cards in Triage (ISC-16, 49, 53)
    if (deps.decompose !== false) {
      let budget = 3;
      for (const i of issues) {
        if (budget <= 0) break;
        if (i.state !== "open" || !i.labels.includes(BOARD_LABEL) || statusOf(i.labels, i.state) !== "needs-triage") continue;
        const cl = cardLedger(ledger, i.number);
        if (cl.depthNotified || (cl.decomposeFailures ?? 0) >= 2) continue;
        const r = await decomposeCard({
          ...(deps.decompose || {}), ctx, rows: rows, depth: cfg.decompositionDepth,
          onCap: (card) => {
            if (cl.depthNotified) return;
            cl.depthNotified = true;
            ctx.replay(extraRow({ card, move: "cap", actor: "dispatcher", origin: "human", detail: { cap: "decompositionDepth", limit: cfg.decompositionDepth } }));
            capEvent(emit, `card:${card}`, "cap-depth", "Work dispatch: decomposition depth cap reached", `Card #${card} is already a child card and was not split again (decompositionDepth ${cfg.decompositionDepth}).`);
          },
        }, i.number);
        if (r.ok) { result.decomposed.push(i.number); budget--; continue; }
        if ("error" in r) {
          budget--;
          cl.decomposeFailures = (cl.decomposeFailures ?? 0) + 1;
          if (cl.decomposeFailures >= 2) await blockCard(ctx, i.number, "needs-human", `The card could not be split into child cards (${r.error.slice(0, 160)}). Split it by hand or reword it, then move it back to Triage.`); if (cl.decomposeFailures >= 2) await notify(ctx, i.number, "This card could not be split into child cards.");
        }
      }
    }
    if (result.decomposed.length || result.promoted.length || result.completedParents.length || result.settled.length) issues = await ctx.gh.listIssues("open");
    byNumber.clear();
    for (const i of issues) byNumber.set(i.number, i);

    const provDeps = { ctx, runner, cfg, rows: [] as BoardRow[] };
    const prov = async (issue: RestIssue): Promise<Provenance> => { provDeps.rows = rows(); return checkProvenance(provDeps, issue); };

    // 5. a validated parent's label reaches its children (the principal labels the parent once)
    const parentOk = new Map<number, boolean>();
    const subsOf = new Map<number, Set<number>>();
    for (const i of issues) {
      const p = parseParent(i.body);
      if (!p || i.state !== "open" || !i.labels.includes(BOARD_LABEL) || i.labels.includes(ctx.dispatchLabel)) continue;
      const parent = byNumber.get(p);
      if (!parent || !parent.labels.includes(ctx.dispatchLabel) || parent.subIssues?.total === 0) continue;
      if (!parentOk.has(p)) parentOk.set(p, (await prov(parent)).ok);
      if (!parentOk.get(p)) continue;
      // The body's Parent line is text anyone who can open an issue can type; only GitHub's sub-issue link, which needs
      // write access, proves the card is this parent's child (RC 9.3.344.0 review: a forged Parent line inherited dispatch).
      if (!subsOf.has(p)) subsOf.set(p, new Set(await ctx.gh.listSubIssues(p).catch(() => [] as number[])));
      if (!subsOf.get(p)!.has(i.number)) { result.refused.push({ card: i.number, reason: "parent-line-not-a-sub-issue" }); continue; }
      // The person who labelled the parent never read this child, so its own text has to pass before it inherits.
      let child: CascadeVerdict | null = null;
      try {
        const [childTimeline, childEdits] = await Promise.all([fetchTimeline(runner, ctx.repo, i.number), fetchBodyEdits(runner, ctx.repo, i.number)]);
        child = judgeCascadeChild({ author: i.author, approved: cfg.approvedLabelers, timeline: childTimeline, edits: childEdits });
      } catch { /* a failed lookup cascades nothing and blocks nothing: the next tick looks again */ }
      if (!child?.ok) {
        result.refused.push({ card: i.number, reason: child ? "cascade-child-text-unapproved" : "cascade-child-lookup-failed" });
        if (child && statusOf(i.labels, i.state) !== "needs-human") {
          await blockCard(ctx, i.number, "needs-human", `Not handed over with its parent: ${child.detail}. A card's text becomes the agent's instructions, so read it, then apply the dispatch label yourself if it is right.`);
        }
        continue;
      }
      await labelCard(ctx, i.number, [ctx.dispatchLabel]);
      ctx.replay(extraRow({ card: i.number, move: "cascade", actor: await ctx.actor(), origin: "human", detail: { parent: p } }));
      result.cascaded.push(i.number);
    }
    if (result.cascaded.length) { issues = await ctx.gh.listIssues("open"); byNumber.clear(); for (const i of issues) byNumber.set(i.number, i); }

    // 6. dispatch (ISC-22 .. 31, 46, 52, 53)
    const today = dayKey(now());
    const day = (ledger.days[today] ??= { runs: 0 });
    let running = listRuns(stateDir).filter((r) => r.state === "running" || (r.pid !== null && alive(r.pid))).length;
    const ready = issues
      .filter((i) => i.state === "open" && !i.isPullRequest && statusOf(i.labels, i.state) === "ready" && i.labels.includes(ctx.dispatchLabel))
      .sort((a, b) => a.number - b.number);
    for (const issue of ready) {
      const n = issue.number;
      if (touched.has(n)) continue;
      if (issue.subIssues && issue.subIssues.total > 0) continue; // a parent is worked through its children
      const cl = cardLedger(ledger, n);

      if (cl.capBlocked) {
        // ISC-76: a capability block lifts only when a person moved the card; a worker-origin move does not count.
        // The latest move to Ready since the block decides: a worker's means the block stands; a person's, or none on
        // record (a label dragged in the GitHub UI), lifts it.
        const since = Date.parse(cl.capBlockedAt ?? "1970-01-01");
        const lastToReady = rows()
          .filter((r) => r.data.card === n && r.data.move === "move" && r.data.to === "ready" && Date.parse(r.ts) >= since)
          .sort((a, b2) => Date.parse(a.ts) - Date.parse(b2.ts)).pop();
        if (lastToReady?.data.origin === "worker") {
          await blockCard(ctx, n, "capability", "An agent moved this card out of its capability block. The block stands until a person moves it back to Ready.");
          touched.add(n);
          result.refused.push({ card: n, reason: "capability-blocked, moved by an agent" });
          continue;
        }
        cl.capBlocked = false; cl.capBlockedAt = undefined; cl.failures = 0; cl.runs = 0; cl.capNotified = false;
      }

      const rec = readRun(stateDir, n);
      if (rec && (rec.state === "running" || (rec.pid !== null && alive(rec.pid)))) { result.refused.push({ card: n, reason: "previous worker still alive" }); continue; } // ISC-52
      if (rec) archiveRun(stateDir, rec);

      if (cl.runs >= cfg.maxRunsPerCard) {
        if (!cl.capNotified) {
          cl.capNotified = true;
          ctx.replay(extraRow({ card: n, move: "cap", actor: "dispatcher", origin: "human", detail: { cap: "maxRunsPerCard", limit: cfg.maxRunsPerCard } }));
          capEvent(emit, `card:${n}`, "cap-card-runs", "Work dispatch: a card hit its run cap", `Card #${n} has had ${cl.runs} runs (maxRunsPerCard ${cfg.maxRunsPerCard}) and is blocked until a person moves it.`);
        }
        await blockCard(ctx, n, "capability", `This card has used its ${cfg.maxRunsPerCard} runs. It is blocked until a person moves it back to Ready.`);
        cl.capBlocked = true; cl.capBlockedAt = new Date(now()).toISOString();
        touched.add(n);
        result.refused.push({ card: n, reason: "maxRunsPerCard" });
        continue;
      }
      if (day.runs >= cfg.maxRunsPerDay) {
        if (!day.notified) {
          day.notified = true;
          ctx.replay(extraRow({ card: n, move: "cap", actor: "dispatcher", origin: "human", detail: { cap: "maxRunsPerDay", limit: cfg.maxRunsPerDay } }));
          capEvent(emit, `day:${today}`, "cap-day-runs", "Work dispatch: the daily run cap was reached", `${day.runs} workers have started today (maxRunsPerDay ${cfg.maxRunsPerDay}); Ready cards wait until tomorrow.`);
        }
        result.refused.push({ card: n, reason: "maxRunsPerDay" });
        break;
      }
      if (running >= cfg.maxWorkers) { result.refused.push({ card: n, reason: "maxWorkers" }); break; } // ISC-27

      const p = await prov(issue);
      if (!p.ok) {
        result.refused.push({ card: n, reason: p.reason });
        if (p.reason === "body-edited") {
          await blockCard(ctx, n, "needs-human", `Not dispatched: ${p.detail}. The card's text becomes the agent's instructions, so read it, then remove and re-apply the dispatch label to hand it over.`); // ISC-72
          await notify(ctx, n, "Someone else edited this card after it was handed over. Read it, then re-apply the label if it is right.");
          touched.add(n);
        }
        continue;
      }

      // defence in depth: the selection predicate again, on the card as it stands now
      invariant(issue.labels.includes(ctx.dispatchLabel) && statusOf(issue.labels, issue.state) === "ready", `card ${n} must be Ready and labelled to be dispatched`);
      invariant(running < cfg.maxWorkers, "a dispatch never exceeds maxWorkers");
      const session = (deps.uuid ?? randomUUID)();
      const claim: RunRecord = { card: n, session, pid: null, startedAt: new Date(now()).toISOString(), attempt: cl.runs + 1, state: "running" };
      try { mkdirSync(runsDir(stateDir), { recursive: true }); writeFileSync(runPath(stateDir, n), JSON.stringify(claim), { flag: "wx" }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") { result.refused.push({ card: n, reason: "claimed by another tick" }); continue; } throw e; }
      recordWorkerSession(stateDir, session, n);
      const sessionCtx: WorkCtx = { ...ctx, env: { ...ctx.env, CLAUDE_CODE_SESSION_ID: session } };
      try {
        await moveCard(sessionCtx, n, "in-progress"); // ISC-26; the row carries the worker session id (ISC-73)
      } catch (e) {
        rmSync(runPath(stateDir, n), { force: true });
        if (e instanceof WorkRefusal) { result.refused.push({ card: n, reason: `move refused: ${e.message}` }); continue; }
        throw e;
      }
      let pid: number;
      try {
        pid = spawn({ card: n, session, cardSha: cardSha(issue) }).pid;
      } catch (e) {
        rmSync(runPath(stateDir, n), { force: true });
        cl.failures++;
        await moveCard(ctx, n, "ready");
        touched.add(n);
        result.refused.push({ card: n, reason: `spawn failed: ${e instanceof Error ? e.message : String(e)}` });
        continue;
      }
      writeRun(stateDir, { ...claim, pid });
      cl.runs++; day.runs++; running++;
      ctx.replay(extraRow({ card: n, move: "dispatch", actor: await ctx.actor(), origin: "human", session, detail: { pid, attempt: claim.attempt, labeledBy: p.actor } }));
      result.dispatched.push(n);
    }

    saveLedger(stateDir, ledger);
    const last: LastTick = { completedAt: new Date(now()).toISOString(), dispatched: result.dispatched };
    writeAtomic(lastTickPath(stateDir), JSON.stringify(last));
    return result;
  } finally {
    lock.release();
  }
}

// ── the dead-man check (ISC-55) ─────────────────────────────────────────────

export interface DeadManDeps { ctx: WorkCtx; cfg: DispatchLimits; stateDir?: string; now?: () => number; emit?: Emit }

/** One Vigil event when no tick has completed for deadManMinutes while labelled cards wait in Ready. Once per stall. */
export async function checkDeadMan(deps: DeadManDeps): Promise<{ alerted: boolean; waiting: number; silentMinutes: number }> {
  const stateDir = deps.stateDir ?? defaultStateDir();
  const now = (deps.now ?? Date.now)();
  const emit = deps.emit ?? realEmit;
  const ledger = loadLedger(stateDir);
  const last = readJson<LastTick | null>(lastTickPath(stateDir), null);
  ledger.deadMan ??= {};
  if (!last) ledger.deadMan.since ??= new Date(now).toISOString(); // no tick yet: the clock starts now
  const marker = last?.completedAt ?? ledger.deadMan.since!;
  const silent = Math.floor((now - Date.parse(marker)) / 60_000);
  const waiting = silent >= deps.cfg.deadManMinutes
    ? (await deps.ctx.gh.listIssues("open")).filter((i) => statusOf(i.labels, i.state) === "ready" && i.labels.includes(deps.ctx.dispatchLabel)).length
    : 0;
  let alerted = false;
  if (silent >= deps.cfg.deadManMinutes && waiting > 0 && ledger.deadMan.notifiedFor !== marker) {
    emit(vigilEvent("work-dispatch", "deadman", "stalled", "high", "Work dispatcher has stopped", `No dispatcher tick has completed for ${silent} minutes while ${waiting} card${waiting === 1 ? "" : "s"} wait in Ready.`, "infra", null, marker));
    ledger.deadMan.notifiedFor = marker;
    alerted = true;
  }
  invariant(!alerted || waiting > 0, "a dead-man alert needs cards waiting");
  saveLedger(stateDir, ledger);
  return { alerted, waiting, silentMinutes: silent };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes("--json");
  const out = (v: unknown, line: string) => console.log(json ? JSON.stringify(v) : line);
  const { loadDispatchConfig } = await import("./lib/config");
  const { openContext } = await import("./lib/work");
  const cfg = loadDispatchConfig();
  if (!cfg.enabled) { out({ ran: false, skipped: cfg.reason }, `dispatch off: ${cfg.reason}`); process.exit(0); }
  let ctx: WorkCtx;
  try { ctx = openContext(); } catch (e) { out({ ran: false, skipped: String(e) }, `work board unavailable: ${e instanceof Error ? e.message : e}`); process.exit(0); }
  if (cmd === "tick") {
    const r = await runTick({ ctx, cfg });
    out(r, r.ran ? `tick: dispatched [${r.dispatched}] promoted [${r.promoted}] parents done [${r.completedParents}] settled [${r.settled}] decomposed [${r.decomposed}]` : `tick skipped: ${r.skipped}`);
  } else if (cmd === "deadman") {
    const r = await checkDeadMan({ ctx, cfg });
    out(r, `deadman: silent ${r.silentMinutes}m, ${r.waiting} waiting, ${r.alerted ? "alerted" : "quiet"}`);
  } else if (cmd === "status") {
    const d = defaultStateDir();
    out({ runs: listRuns(d), last: readJson(lastTickPath(d), null), ledger: loadLedger(d) }, `${listRuns(d).length} run record(s); last tick ${readJson<LastTick | null>(lastTickPath(d), null)?.completedAt ?? "never"}`);
  } else { console.error("usage: Dispatch.ts <tick|deadman|status> [--json]"); process.exit(2); }
}
