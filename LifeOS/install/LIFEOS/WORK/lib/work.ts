/**
 * The Work library: createCard, moveCard, blockCard, commentCard, linkCards, completeCard, showCard, listBoard.
 * Work.ts (the CLI), the dispatcher, the decomposer and Pulse all go through these, so there is one writer and one
 * audit trail (Work ISA Principles). Every write checks the repo is private first (ISC-15), asserts its invariants,
 * and emits one `work-board` Replay row (ISC-4).
 *
 * A worker session is identified by the env var WORK_WORKER_CARD=<card number> that the dispatcher sets (ISC-45,
 * ISC-82): from such a session the tool refuses to add the dispatch label and refuses to edit a labelled card's body,
 * and every Replay row records origin worker|human.
 *
 * @version 1.0.0.0
 */
import { invariant } from "../../TOOLS/Invariant";
import { attribute } from "../../TOOLS/AgentComment";
import { redactWorkContent } from "../../TOOLS/lib/WorkRedact";
import { GhAdapter, type RestIssue, type GhRunner } from "./gh";
import { dispatchLabel, loadRepoBinding } from "./config";
import { emitBoardRow, realReplayWriter, type Move, type Origin, type ReplayWriter } from "./replay";

export const STATUSES = ["queued", "needs-triage", "ready", "in-progress", "in-review", "blocked", "needs-human", "done"] as const;
export type Status = (typeof STATUSES)[number];
export const BLOCK_KINDS = ["needs-human", "dependency", "capability", "transient"] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];
/** Marks cards the Work tool created for the board (the decomposer acts only on these, ISC-49). */
export const BOARD_LABEL = "work-board";
/** Marks harness test cards so close-test-cards can find them. */
export const TEST_LABEL = "work-test";
export const WORKER_ENV = "WORK_WORKER_CARD";

const STATUS_PREFIX = "Status:";
const BLOCKED_PREFIX = "Blocked:";

/** An expected refusal (bad input, rule violation). Never an invariant: callers print it and exit non-zero. */
export class WorkRefusal extends Error {
  constructor(message: string) { super(message); this.name = "WorkRefusal"; }
}

export type PrivateCheck = () => { ok: true } | { ok: false; reason: string };

export interface WorkCtx {
  repo: string;
  gh: GhAdapter;
  replay: ReplayWriter;
  env: Record<string, string | undefined>;
  privateCheck: PrivateCheck;
  actor: () => Promise<string>;
  dispatchLabel: string;
  /** Comment attribution; defaults to the AgentComment header for the identity file's DA. */
  attribute: (body: string) => string;
  /** Runs after a card closes; applies the Upgrades record an upgrade card names (ISC-144). */
  onDone: (card: { number: number; body: string }, summary: string) => void;
}

export interface CtxOverrides {
  repo?: string;
  runner?: GhRunner;
  replay?: ReplayWriter;
  env?: Record<string, string | undefined>;
  privateCheck?: PrivateCheck;
  actor?: () => Promise<string>;
  dispatchLabel?: string;
  attribute?: (body: string) => string;
  onDone?: (card: { number: number; body: string }, summary: string) => void;
}

/** Build a context. Without overrides: the bound repo from work_repo.json, the live private check, the real gh runner. */
/**
 * The live after-close step (ISC-144): a card naming an Upgrades record applies that record. A failure is said on stderr
 * with the card number and never undoes the close; the record then still reads accepted on /review.
 */
function realOnDone(card: { number: number; body: string }, summary: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { afterCardDone } = require("./upgrade-cards") as typeof import("./upgrade-cards");
    afterCardDone(card, summary);
  } catch (e) {
    console.error(`work: card ${card.number} closed, but its Upgrades record was not applied: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function openContext(o: CtxOverrides = {}): WorkCtx {
  let repo = o.repo;
  let privateCheck = o.privateCheck;
  if (!repo) {
    const b = loadRepoBinding();
    if (!b.enabled || !b.repo) throw new WorkRefusal(`work board disabled: ${b.reason}`);
    repo = b.repo;
  }
  const boundRepo = repo;
  if (!privateCheck) {
    privateCheck = () => {
      const b = loadRepoBinding();
      return b.enabled && b.repo === boundRepo ? { ok: true } : { ok: false, reason: b.reason ?? "bound repo changed" };
    };
  }
  const gh = new GhAdapter(boundRepo, o.runner, privateCheck);
  let cached: string | undefined;
  return {
    repo: boundRepo,
    gh,
    replay: o.replay ?? realReplayWriter,
    env: o.env ?? process.env,
    privateCheck,
    actor: o.actor ?? (async () => (cached ??= await gh.login())),
    dispatchLabel: o.dispatchLabel ?? dispatchLabel(),
    attribute: o.attribute ?? ((b) => attribute(b)),
    onDone: o.onDone ?? realOnDone,
  };
}

// ── origin and write guards ─────────────────────────────────────────────────

export function workerCard(ctx: WorkCtx): number | null {
  const v = ctx.env[WORKER_ENV];
  if (!v) return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}
export function originOf(ctx: WorkCtx): Origin {
  return ctx.env[WORKER_ENV] ? "worker" : "human";
}
function session(ctx: WorkCtx): string {
  return ctx.env.CLAUDE_CODE_SESSION_ID || ctx.env.CLAUDE_SESSION_ID || "";
}

/** Refuse any write when the bound repo fails its private check (ISC-15). Runs before any gh call. */
function assertWritable(ctx: WorkCtx): void {
  const c = ctx.privateCheck();
  if (!c.ok) throw new WorkRefusal(`refusing to write: bound repo failed its private check (${c.reason})`);
}

function assertCard(n: number, what = "card"): void {
  invariant(Number.isInteger(n) && n > 0, `${what} number must be a positive integer, got ${n}`);
}

async function record(ctx: WorkCtx, card: number, move: Move, detail?: Record<string, unknown>): Promise<void> {
  const r = emitBoardRow(ctx.replay, {
    card, move, actor: await ctx.actor(), origin: originOf(ctx), session: session(ctx), detail,
  });
  if (!r.ok && !("spooled" in r)) throw new WorkRefusal(`card ${card} changed on GitHub but the Replay record refused the row: ${r.refused}`);
}

// ── label helpers ───────────────────────────────────────────────────────────

export function statusOf(labels: string[], state: "open" | "closed" = "open"): Status | null {
  const s = labels.filter((l) => l.startsWith(STATUS_PREFIX)).map((l) => l.slice(STATUS_PREFIX.length));
  const known = s.find((x) => (STATUSES as readonly string[]).includes(x)) as Status | undefined;
  if (known) return known;
  return state === "closed" ? "done" : null;
}
export function blockedKindOf(labels: string[]): BlockKind | null {
  const k = labels.find((l) => l.startsWith(BLOCKED_PREFIX))?.slice(BLOCKED_PREFIX.length);
  return (BLOCK_KINDS as readonly string[]).includes(k ?? "") ? (k as BlockKind) : null;
}
const statusLabel = (s: Status) => `${STATUS_PREFIX}${s}`;

/** The label edit that leaves exactly one Status:* label, and Blocked:* only when `keepBlocked`. */
function relabel(current: string[], status: Status, blockedKind: BlockKind | null): { add: string[]; remove: string[] } {
  const want = new Set([statusLabel(status), ...(blockedKind ? [`${BLOCKED_PREFIX}${blockedKind}`] : [])]);
  const remove = current.filter((l) => (l.startsWith(STATUS_PREFIX) || l.startsWith(BLOCKED_PREFIX)) && !want.has(l));
  const add = [...want].filter((l) => !current.includes(l));
  return { add, remove };
}

// ── writes ──────────────────────────────────────────────────────────────────

export interface CreateInput { title: string; body?: string; labels?: string[]; test?: boolean }

export async function createCard(ctx: WorkCtx, input: CreateInput): Promise<{ number: number; url: string }> {
  assertWritable(ctx);
  const title = (input.title ?? "").trim();
  if (!title) throw new WorkRefusal("create needs a non-empty title");
  const extra = input.labels ?? [];
  if (workerCard(ctx) && extra.includes(ctx.dispatchLabel)) {
    throw new WorkRefusal(`refusing: a worker session may not add the dispatch label (${ctx.dispatchLabel})`);
  }
  const labels = [...new Set([statusLabel("needs-triage"), BOARD_LABEL, ...(input.test ? [TEST_LABEL] : []), ...extra])];
  invariant(labels.filter((l) => l.startsWith(STATUS_PREFIX)).length === 1, "a new card must carry exactly one Status label");
  // Issue 3583: card text reaches GitHub as typed unless it is redacted here,
  // like every other writer (Socrates, Achilles, CommitmentLog) already does.
  const made = await ctx.gh.createIssue(redactWorkContent(title).text, redactWorkContent(input.body ?? "").text, labels);
  await record(ctx, made.number, "create", { to: "needs-triage", labels });
  return made;
}

export async function moveCard(ctx: WorkCtx, n: number, to: Status): Promise<{ from: Status | null; to: Status }> {
  assertCard(n);
  invariant((STATUSES as readonly string[]).includes(to), `unknown status ${to}`);
  assertWritable(ctx);
  if (to === "blocked" || to === "needs-human") throw new WorkRefusal(`use "block --kind <kind> --reason <why>" to move a card to ${to}`);
  const issue = await ctx.gh.getIssue(n);
  if (to === "done") assertNoOpenChildren(issue);
  const from = statusOf(issue.labels, issue.state);
  const { add, remove } = relabel(issue.labels, to, null);
  await ctx.gh.editLabels(n, add, remove);
  if (to === "done" && issue.state === "open") await ctx.gh.close(n);
  if (to !== "done" && issue.state === "closed") await ctx.gh.reopen(n);
  if (to === "done" && issue.state === "open") ctx.onDone(issue, "Moved to Done on the board");
  invariant(
    [...issue.labels.filter((l) => !remove.includes(l)), ...add].filter((l) => l.startsWith(STATUS_PREFIX)).length === 1,
    `card ${n} would not carry exactly one Status label after move`,
  );
  await record(ctx, n, "move", { from, to });
  return { from, to };
}

export async function blockCard(ctx: WorkCtx, n: number, kind: BlockKind, reason: string): Promise<{ status: Status }> {
  assertCard(n);
  invariant((BLOCK_KINDS as readonly string[]).includes(kind), `unknown block kind ${kind}`);
  assertWritable(ctx);
  if (!reason || !reason.trim()) throw new WorkRefusal("block needs a --reason");
  const status: Status = kind === "needs-human" ? "needs-human" : "blocked";
  const issue = await ctx.gh.getIssue(n);
  const from = statusOf(issue.labels, issue.state);
  const { add, remove } = relabel(issue.labels, status, kind);
  await ctx.gh.editLabels(n, add, remove);
  if (issue.state === "closed") await ctx.gh.reopen(n);
  await ctx.gh.comment(n, ctx.attribute(`**Blocked (${kind}):** ${redactWorkContent(reason.trim()).text}`));
  await record(ctx, n, "block", { from, to: status, kind });
  return { status };
}

export async function commentCard(ctx: WorkCtx, n: number, body: string): Promise<void> {
  assertCard(n);
  assertWritable(ctx);
  if (!body || !body.trim()) throw new WorkRefusal("comment needs a body");
  await ctx.gh.comment(n, ctx.attribute(redactWorkContent(body).text));
  await record(ctx, n, "comment");
}

export async function linkCards(ctx: WorkCtx, parent: number, child: number): Promise<void> {
  assertCard(parent, "parent");
  assertCard(child, "child");
  invariant(parent !== child, "a card cannot be its own sub-issue");
  assertWritable(ctx);
  const c = await ctx.gh.getIssue(child);
  await ctx.gh.addSubIssue(parent, c.id);
  await record(ctx, parent, "link", { child });
}

const EVIDENCE_PATTERNS: RegExp[] = [
  /https?:\/\/\S+/i, // a link: commit, PR, artifact
  /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/, // a commit sha
  /(?:^|[\s`(])(?:~|\.{1,2})?\/?[\w.@-]+(?:\/[\w.@-]+)+\.[A-Za-z0-9]{1,8}\b/, // an artifact path with an extension
  /\b\d+\s+(?:pass|passed|passing)\b/i, // test output
];
export function hasEvidence(text: string): boolean {
  return EVIDENCE_PATTERNS.some((re) => re.test(text));
}

export async function completeCard(ctx: WorkCtx, n: number, summary: string, evidence?: string): Promise<void> {
  assertCard(n);
  assertWritable(ctx);
  const full = [summary ?? "", evidence ?? ""].join("\n").trim();
  if (!summary || !summary.trim()) throw new WorkRefusal("complete needs a summary");
  if (!hasEvidence(full)) {
    throw new WorkRefusal("complete refused: the summary has no evidence link (a commit, test output or artifact path); add --evidence");
  }
  const issue = await ctx.gh.getIssue(n);
  assertNoOpenChildren(issue);
  const from = statusOf(issue.labels, issue.state);
  await ctx.gh.comment(n, ctx.attribute(`**Done:** ${redactWorkContent(summary.trim()).text}${evidence ? `\n\nEvidence: ${redactWorkContent(evidence.trim()).text}` : ""}`));
  const { add, remove } = relabel(issue.labels, "done", null);
  await ctx.gh.editLabels(n, add, remove);
  if (issue.state === "open") await ctx.gh.close(n);
  await record(ctx, n, "complete", { from, to: "done" });
  ctx.onDone(issue, summary);
}

function assertNoOpenChildren(issue: RestIssue): void {
  const s = issue.subIssues;
  if (s && s.total - s.completed > 0) {
    throw new WorkRefusal(`card ${issue.number} has ${s.total - s.completed} open sub-issue(s); a parent is done only after its last child`);
  }
}

/** Add or remove arbitrary labels (not Status/Blocked; use move and block). Worker origin may not add the dispatch label (ISC-45). */
export async function labelCard(ctx: WorkCtx, n: number, add: string[], remove: string[] = []): Promise<void> {
  assertCard(n);
  assertWritable(ctx);
  if (add.length === 0 && remove.length === 0) throw new WorkRefusal("label needs --add or --remove");
  for (const l of [...add, ...remove]) {
    if (l.startsWith(STATUS_PREFIX) || l.startsWith(BLOCKED_PREFIX)) throw new WorkRefusal(`use move or block for ${l}`);
  }
  if (workerCard(ctx) && add.includes(ctx.dispatchLabel)) {
    throw new WorkRefusal(`refusing: a worker session may not add the dispatch label (${ctx.dispatchLabel})`);
  }
  await ctx.gh.editLabels(n, add, remove);
  await record(ctx, n, "label", { added: add, removed: remove });
}

/** Replace a card's body. Worker origin may not edit a labelled card's body (ISC-82): the body becomes the agent's instructions. */
export async function editBody(ctx: WorkCtx, n: number, body: string): Promise<void> {
  assertCard(n);
  assertWritable(ctx);
  const issue = await ctx.gh.getIssue(n);
  if (workerCard(ctx) && issue.labels.includes(ctx.dispatchLabel)) {
    throw new WorkRefusal(`refusing: a worker session may not edit the body of a card carrying ${ctx.dispatchLabel}`);
  }
  await ctx.gh.editBody(n, redactWorkContent(body).text);
  await record(ctx, n, "edit-body");
}

/** Close every open harness test card (label work-test). */
export async function closeTestCards(ctx: WorkCtx): Promise<number[]> {
  assertWritable(ctx);
  const closed: number[] = [];
  for (const i of await ctx.gh.listIssues("open")) {
    if (!i.labels.includes(TEST_LABEL)) continue;
    const { add, remove } = relabel(i.labels, "done", null);
    await ctx.gh.editLabels(i.number, add, remove);
    await ctx.gh.close(i.number);
    await record(ctx, i.number, "close-test", { to: "done" });
    closed.push(i.number);
  }
  return closed;
}

// ── reads ───────────────────────────────────────────────────────────────────

export interface Card {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed";
  status: Status | null;
  blockedKind: BlockKind | null;
  labels: string[];
  assignees: string[];
  children: { total: number; completed: number } | null;
  dispatchable: boolean;
  createdAt: string;
  updatedAt: string;
}

function toCard(ctx: WorkCtx, i: RestIssue): Card {
  return {
    number: i.number, title: i.title, url: i.url, state: i.state,
    status: statusOf(i.labels, i.state), blockedKind: blockedKindOf(i.labels),
    labels: i.labels, assignees: i.assignees,
    children: i.subIssues && i.subIssues.total > 0 ? i.subIssues : null,
    dispatchable: i.labels.includes(ctx.dispatchLabel),
    createdAt: i.createdAt, updatedAt: i.updatedAt,
  };
}

export async function showCard(ctx: WorkCtx, n: number): Promise<Card & { body: string }> {
  const i = await ctx.gh.getIssue(n);
  return { ...toCard(ctx, i), body: i.body };
}

/** Cards on the board. Needs no dispatch config: the board renders with dispatch off (ISC-62). */
export async function listBoard(ctx: WorkCtx, opts: { state?: "open" | "closed" | "all"; issues?: RestIssue[] } = {}): Promise<Card[]> {
  return (opts.issues ?? await ctx.gh.listIssues(opts.state ?? "open")).map((i) => toCard(ctx, i));
}
