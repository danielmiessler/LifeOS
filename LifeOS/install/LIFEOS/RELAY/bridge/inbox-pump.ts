/**
 * What the bridge does with the Tex Worker's inbox (Relay ISA F51): takes each held event, starts its turns, and acks
 * it to the Worker only once those turns have settled; sends replies left unsent when the link connects; and on
 * SIGUSR1 stops taking events, waits for the turns it runs, then exits for launchd to start it again.
 *
 * Why the ack waits (ISC-528): the Worker deletes an event when it is acked. Acked at dispatch, a text whose turn was
 * cut off by a restart, or that sat queued behind a running task, was gone. Acked at settle, the Worker still holds it
 * and replays it to the next bridge; the conversation store's claim then tells a finished turn from one cut off inside.
 *
 * Why the in-flight set (ISC-529): with acks held until settle, every reconnect replays the events still running. A
 * replay must start nothing: no second turn, and no "earlier attempt was interrupted" notice from the claim check
 * (the false notice F25 fixed once). Events settled recently are acked again instead of rerun, since their first
 * ack may have gone out on a socket that was already dead.
 */
import type { LinqEvent } from "./linq.ts";
import { RECOVERED_LEAD, recordSend, type ConversationStore } from "./conversation.ts";

type Log = (event: string, data?: Record<string, unknown>) => void;

/** The part of InboxLink the pump uses. */
export interface InboxSource {
  events(): AsyncIterable<LinqEvent>;
  ack(eventId: string): boolean | void;
}

export interface InboxPumpOptions {
  link: InboxSource;
  /** Starts every turn the event carries and returns their promises; it must not await them (Relay F8 ISC-77). */
  handle: (event: LinqEvent) => Promise<unknown>[];
  log: Log;
  /** How many settled event ids are remembered, so a late replay is acked rather than run again. */
  rememberSettled?: number;
}

/** A handler's turn rejects with this when the event's work was not made safe (a call's record could not be written):
 *  the event is then left unacked, so the Worker keeps it and hands it to the bridge again at the next connect. */
export class KeepEvent extends Error {}

const DRAIN = Symbol("drain");

export class InboxPump {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly settled = new Set<string>();
  private draining = false;
  private wake: () => void = () => {};
  private readonly drainRequested = new Promise<typeof DRAIN>(resolve => { this.wake = () => resolve(DRAIN); });

  constructor(private readonly o: InboxPumpOptions) {}

  /** Events whose turns are still running. */
  get running(): number { return this.inFlight.size; }

  /** Takes events until the link ends or a drain is requested. An event the link hands over after that is left
   *  unacked, so the Worker keeps it for the next bridge. */
  async run(): Promise<void> {
    const it = this.o.link.events()[Symbol.asyncIterator]();
    while (!this.draining) {
      const next = await Promise.race([it.next(), this.drainRequested]);
      if (next === DRAIN || next.done) break;
      this.take(next.value);
    }
  }

  /** Stops taking events and resolves once every running turn has settled and its event is acked. */
  drain(): Promise<void> {
    this.draining = true;
    this.wake();
    return this.idle();
  }

  private async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight.values()]);
  }

  private take(event: LinqEvent): void {
    const id = event.event_id;
    if (this.inFlight.has(id)) { this.o.log("inbox_replay_in_flight", { event: id }); return; }
    if (this.settled.has(id)) { this.o.log("inbox_replay_settled", { event: id }); this.o.link.ack(id); return; }
    let turns: Promise<unknown>[] = [];
    // An event the bridge cannot read is acked at once (it settles with no turns), or it would replay forever.
    try { turns = this.o.handle(event); }
    catch (e) { this.o.log("loop_error", { error: String(e).slice(0, 500) }); }
    const done = Promise.allSettled(turns).then((results) => {
      this.inFlight.delete(id);
      // Not acked and not remembered: the Worker still holds it, and a replay runs it again.
      if (results.some(r => r.status === "rejected" && r.reason instanceof KeepEvent)) { this.o.log("inbox_event_kept", { event: id }); return; }
      this.remember(id);
      this.o.link.ack(id);
    });
    this.inFlight.set(id, done);
  }

  private remember(id: string): void {
    this.settled.add(id);
    const cap = this.o.rememberSettled ?? 1_000;
    for (const old of this.settled) {
      if (this.settled.size <= cap) break;
      this.settled.delete(old);
    }
  }
}

/** Sends one text to a transport chat; resolves with the provider's message id. */
export type ChatSend = (chat: string, body: string, rich: boolean) => Promise<{ id: string; timestamp?: Date } | undefined>;

/** Relay F51 ISC-530: sends every reply left in `.pending` that names its chat, with the recovered-reply lead, and
 *  finishes each one sent. Run when the inbox link connects, so an answer the Mac already has no longer waits for the
 *  principal's next text. A failed send stays pending for the next connect or the next text. Never throws. */
export async function deliverPendingReplies(store: ConversationStore, send: ChatSend, log: Log): Promise<{ sent: number; failed: number; unreadable: number }> {
  let sent = 0, failed = 0;
  let found: ReturnType<ConversationStore["pendingReplies"]>;
  try { found = store.pendingReplies(); }
  catch (e) { log("pending_reply_scan_failed", { error: String(e).slice(0, 200) }); return { sent, failed, unreadable: 0 }; }
  if (found.unreadable) log("pending_reply_unreadable", { count: found.unreadable });
  for (const p of found.replies) {
    if (!store.takeReply(p.sender, p.thread, p.requestId)) continue;
    try {
      // Tex F22 ISC-348: the record keeps the masked copy; the chat gets the reply as written.
      await recordSend(store, p.sender, p.thread, `${RECOVERED_LEAD}${p.recorded ?? p.text}`, "reply", () => send(p.chat, `${RECOVERED_LEAD}${p.text}`, p.rich ?? false), p.requestId);
      store.finishReply(p.sender, p.thread, p.requestId);
      sent++;
    } catch (e) {
      store.releaseReply(p.sender, p.thread, p.requestId);
      failed++;
      log("pending_reply_retry_failed", { error: String(e).slice(0, 200), onConnect: true });
    }
  }
  if (sent || failed) log("pending_replies_delivered", { sent, failed });
  return { sent, failed, unreadable: found.unreadable };
}

export interface RestartWhenIdleOptions {
  /** Stops taking new work and resolves when the work already running has finished. */
  drain: () => Promise<void>;
  running: () => number;
  log: Log;
  /** Ends the process; launchd's KeepAlive starts a fresh bridge. */
  exit: () => void;
  warnEveryMs?: number;
  /** Test seam: how the handler is registered. */
  on?: (signal: "SIGUSR1", handler: () => void) => void;
}

/** Relay F51 ISC-532: SIGUSR1 means "restart when idle". The bridge stops taking inbox events, waits for every running
 *  turn to finish, then exits. The wait has no cap on purpose: a restart never cuts a turn off. While it waits it logs
 *  how many turns still run every few minutes; a forced restart (`launchctl kickstart -k`) stays the operator's call. */
export function restartWhenIdle(o: RestartWhenIdleOptions): void {
  let requested = false;
  const on = o.on ?? ((signal, handler) => { process.on(signal, handler); });
  on("SIGUSR1", () => {
    if (requested) { o.log("restart_already_waiting", { running: o.running() }); return; }
    requested = true;
    o.log("restart_requested", { running: o.running() });
    const warn = setInterval(() => o.log("restart_waiting", { running: o.running() }), o.warnEveryMs ?? 300_000);
    (warn as any).unref?.();
    o.drain().then(
      () => { clearInterval(warn); o.log("restart_drained", {}); o.exit(); },
      // The bridge keeps running rather than cut a turn off; a second SIGUSR1 tries again.
      (e) => { clearInterval(warn); requested = false; o.log("restart_drain_failed", { error: String(e).slice(0, 200) }); },
    );
  });
}
