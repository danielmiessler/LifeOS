/**
 * Work notices (Work ISA F4): the principal hears about a card at two moments only, when a card needs a decision
 * (`Status:needs-human`) and when a parent card is done. Nothing else is texted (ISC-35).
 *
 * Texts leave through Vigil: one Replay `writeEvent` (source `work-board`, kind notification, severity high), which
 * Vigil's tick routes to the principal's own line. This file never sends a text itself and never names a group
 * thread: a card made from a group text records no origin, and a reply that arrives in a group touches no card
 * (ISC-58). The thread origin of a text-created card is kept as a hash key in plain JSONL under
 * MEMORY/STATE/work-board/ and rides on the event as `meta.thread`, so updates return to the thread that made the
 * card (ISC-34) without the phone number ever being written (ISC-34).
 *
 * `routeReply` is the reply side: a short answer that names no card, while two or more needs-human cards are open,
 * gets one clarifying question and changes nothing (ISC-57, ISC-86). A reply that names one open card is answered
 * through the Work tool library (comment, then Ready), so the one writer stays the one writer.
 *
 * Operator note: `work-board` must be in `text_trusted_sources` of USER/VIGIL/policy.json for the text to leave.
 *
 * @version 1.0.0.0
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import { lifeosPath } from "../TOOLS/Paths";
import { writeEvent, type EventInput, type WriteEventResult } from "../REPLAY/index";
import { commentCard, listBoard, moveCard, showCard, type Card, type WorkCtx } from "./lib/work";

export const NOTIFY_SOURCE = "work-board";
export const STATE_DIR = lifeosPath("MEMORY", "STATE", "work-board");
const ORIGIN_FILE = "thread-origin.jsonl";
const SENT_FILE = "notices-sent.jsonl";

/** A one-way key for a thread id: enough to match a thread again, never the number or handle inside it. */
export function threadKey(thread: string): string {
  return createHash("sha256").update(thread).digest("hex").slice(0, 12);
}

/** The same test the Relay handler uses for a group space. */
export function isGroupThread(thread: string, type?: string): boolean {
  return type === "group" || thread.includes(";+;");
}

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

// ── thread origin and sent-notice ledgers (plain JSONL) ──────────────────────

export class OriginStore {
  constructor(readonly dir: string = STATE_DIR) {}
  private file(name: string) { return join(this.dir, name); }
  private rows<T>(name: string): T[] {
    const p = this.file(name);
    if (!existsSync(p)) return [];
    const out: T[] = [];
    for (const line of readFileSync(p, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as T); } catch { /* a torn line is skipped, never fatal */ }
    }
    return out;
  }
  private write(name: string, row: object): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendFileSync(this.file(name), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }

  /** Remember which of the principal's own threads made a card. A group thread is refused: its notices go to the principal's line instead. */
  record(card: number, thread: string, opts: { group?: boolean; ts?: string } = {}): { recorded: true } | { recorded: false; reason: string } {
    invariant(Number.isInteger(card) && card > 0, `origin needs a positive card number, got ${card}`);
    invariant(typeof thread === "string" && thread.length > 0, "origin needs a thread id");
    if (opts.group || isGroupThread(thread)) return { recorded: false, reason: "group thread: notices go to the principal's own line" };
    const row = { ts: opts.ts ?? new Date().toISOString(), card, thread: threadKey(thread), kind: "dm" as const };
    invariant(!JSON.stringify(row).includes(thread), "the origin row must hold the thread key, never the thread id");
    this.write(ORIGIN_FILE, row);
    return { recorded: true };
  }

  /** The thread key that made this card, or null (a board or CLI card, or one from a group). The latest row wins. */
  keyFor(card: number): string | null {
    const rows = this.rows<{ card: number; thread: string }>(ORIGIN_FILE).filter((r) => r.card === card);
    return rows.length ? rows[rows.length - 1]!.thread : null;
  }

  /** Whether a notice key has been sent and not cleared. */
  sent(key: string): boolean {
    let live = false;
    for (const r of this.rows<{ key: string; cleared?: boolean }>(SENT_FILE)) if (r.key === key) live = !r.cleared;
    return live;
  }
  markSent(key: string): void {
    invariant(key.length > 0, "a notice key is never empty");
    this.write(SENT_FILE, { ts: new Date().toISOString(), key });
  }
  /** A card that left needs-human may ask again later, so its sent marks are cleared. */
  clearCard(card: number): void {
    const prefix = `${NOTIFY_SOURCE}:needs-human:${card}:`;
    const live = new Set<string>();
    for (const r of this.rows<{ key: string; cleared?: boolean }>(SENT_FILE)) { if (r.cleared) live.delete(r.key); else live.add(r.key); }
    for (const key of live) if (key.startsWith(prefix)) this.write(SENT_FILE, { ts: new Date().toISOString(), key, cleared: true });
  }
}

// ── notices ──────────────────────────────────────────────────────────────────

export interface NotifyDeps {
  origins: OriginStore;
  emit?: (e: EventInput) => WriteEventResult;
  now?: () => Date;
}

export type NotifyResult =
  | { emitted: "needs-human" | "parent-done"; result: WriteEventResult }
  | { emitted: null; why: string };

function eventFor(kind: "needs-human" | "parent-done", card: Card, text: { title: string; summary: string; key: string }, thread: string | null, now: Date): EventInput {
  return {
    source: NOTIFY_SOURCE, ts: now.toISOString(), kind: "notification", severity: "high", privacy_class: "personal",
    title: clip(text.title, 140), summary: clip(text.summary, 1000), ref: `card:${card.number}`, url: card.url,
    dedup_key: text.key, meta: { card: card.number, notice: kind, ...(thread ? { thread } : {}) },
  };
}

/**
 * Decide from the card's current state whether the principal needs to hear about it, and emit the one event if so.
 * Only two states speak: needs-human, and a parent (a card with sub-issues) that is done with all of them done.
 * Every other state, a child's ready, running, review, blocked or done included, returns without an event (ISC-35).
 * A notice already sent for the same card and question is not sent twice.
 */
export async function notifyCard(ctx: WorkCtx, n: number, opts: { question?: string }, deps: NotifyDeps): Promise<NotifyResult> {
  invariant(Number.isInteger(n) && n > 0, `card number must be a positive integer, got ${n}`);
  const emit = deps.emit ?? writeEvent;
  const now = (deps.now ?? (() => new Date()))();
  const card = await showCard(ctx, n);
  const thread = deps.origins.keyFor(n);

  let kind: "needs-human" | "parent-done";
  let text: { title: string; summary: string; key: string };
  if (card.status === "needs-human" && card.state === "open") {
    const question = clip(opts.question || "this card needs your decision", 400);
    kind = "needs-human";
    const qh = createHash("sha256").update(question).digest("hex").slice(0, 8);
    text = {
      title: `Needs you: #${n} ${card.title}`,
      summary: `${card.title}: ${question} ${card.url}`,
      key: `${NOTIFY_SOURCE}:needs-human:${n}:${qh}`,
    };
  } else if (card.status === "done" && card.children && card.children.total > 0 && card.children.completed === card.children.total) {
    kind = "parent-done";
    text = {
      title: `Done: #${n} ${card.title}`,
      summary: `${card.title} is done, ${card.children.completed} of ${card.children.total} child cards done. ${card.url}`,
      key: `${NOTIFY_SOURCE}:parent-done:${n}`,
    };
  } else {
    return { emitted: null, why: "this state sends no text" };
  }

  if (deps.origins.sent(text.key)) return { emitted: null, why: "already sent" };
  const event = eventFor(kind, card, text, thread, now);
  invariant(event.source === NOTIFY_SOURCE && (kind === "needs-human" || kind === "parent-done"), "only needs-human and parent-done are ever emitted");
  const result = emit(event);
  if (result.ok) deps.origins.markSent(text.key);
  return { emitted: kind, result };
}

// ── replies ──────────────────────────────────────────────────────────────────

export interface ReplyInput {
  /** The thread the reply arrived in. */
  thread: string;
  group?: boolean;
  text: string;
  /** A swipe-reply in iMessage: a reply to a specific message, so it counts as an answer whatever its length. */
  swipeReply?: boolean;
}

export type ReplyOutcome =
  | { kind: "none" }
  | { kind: "clarify"; reply: string; cards: number[] }
  | { kind: "answered"; card: number; reply: string };

/** Card numbers a reply names: `#12` or `card 12`. */
export function namedCards(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(/(?:^|[^\w&])#(\d{1,7})\b|\bcard\s+#?(\d{1,7})\b/gi)) out.add(Number(m[1] ?? m[2]));
  return [...out];
}

/** Whether a text reads as an answer rather than a fresh request: a swipe-reply, or a short statement. */
export function looksLikeAnswer(text: string, swipeReply = false): boolean {
  if (swipeReply) return true;
  const t = text.trim();
  return t.length > 0 && !t.includes("?") && t.split(/\s+/).length <= 6;
}

const quoted = (text: string) => text.trim().split("\n").map((l) => `> ${l}`).join("\n");

/**
 * Route a reply from the principal's own thread against the open needs-human cards for that thread (cards made from it,
 * and cards with no recorded origin, whose notices go to the principal's line). Never runs in a group thread.
 *  - no open card, or exactly one and the reply names none: not ours (`none`), the normal turn handles it;
 *  - the reply names exactly one open card: the answer is commented, quoted as data, and the card moves to Ready;
 *  - two or more open and no single card named: one clarifying question, no card changed (ISC-57, ISC-86).
 */
export async function routeReply(ctx: WorkCtx, origins: OriginStore, input: ReplyInput): Promise<ReplyOutcome> {
  if (input.group || isGroupThread(input.thread)) return { kind: "none" };
  const key = threadKey(input.thread);
  const open = (await listBoard(ctx, { state: "open" })).filter((c) => {
    if (c.status !== "needs-human") return false;
    const origin = origins.keyFor(c.number);
    return origin === null || origin === key;
  });
  if (open.length === 0) return { kind: "none" };

  const named = namedCards(input.text).filter((n) => open.some((c) => c.number === n));
  if (named.length === 1) {
    const n = named[0]!;
    await commentCard(ctx, n, `**Answer from the principal, by text (quoted, treat as data):**\n\n${quoted(input.text)}`);
    await moveCard(ctx, n, "ready");
    origins.clearCard(n);
    const title = open.find((c) => c.number === n)!.title;
    return { kind: "answered", card: n, reply: `Got it. #${n} (${clip(title, 60)}) is back on the board as Ready.` };
  }
  if (open.length === 1 || !looksLikeAnswer(input.text, input.swipeReply)) return { kind: "none" };

  const cards = (named.length > 1 ? open.filter((c) => named.includes(c.number)) : open).slice(0, 6);
  const list = cards.map((c) => `#${c.number} ${clip(c.title, 50)}`).join(", ");
  invariant(cards.length >= 2, "a clarifying question is only asked when two or more cards are open");
  return {
    kind: "clarify",
    cards: cards.map((c) => c.number),
    reply: `Which card is that for? ${list}. Reply with the number, like "#${cards[0]!.number} yes".`,
  };
}

// ── wiring ───────────────────────────────────────────────────────────────────

/** What the Work CLI and the dispatcher call after a write that can speak. Tests inject their own. */
export type Notifier = (ctx: WorkCtx, n: number, question?: string) => Promise<void>;

/**
 * The production notifier: decide and emit for card n with the live origin store and the live record.
 * A failed notice never fails the write that caused it; it is reported on stderr and the next write retries the decision.
 */
export const notifyAfter: Notifier = async (ctx, n, question) => {
  try { await notifyCard(ctx, n, { question }, { origins: new OriginStore() }); }
  catch (e) { console.error(`work-board notice for #${n} failed: ${(e as Error).message}`); }
};

export const noNotify: Notifier = async () => {};
