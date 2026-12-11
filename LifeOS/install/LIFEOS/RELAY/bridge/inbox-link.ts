/**
 * The bridge's one connection to the Tex Worker's inbox (Relay ISA F28).
 *
 * The Worker holds every Linq event until a bridge acks it. This link keeps one WebSocket open, reconnecting with
 * backoff, and yields each event once per delivery; the caller acks it once the turns it started have settled
 * (inbox-pump.ts, Relay F51). A replayed event is safe: the pump ignores one still running, and the conversation
 * store claims each message id once.
 *
 * Wire protocol, both directions JSON:
 *   Worker → bridge  { type: "event", event: LinqEvent }   one held event
 *   bridge → Worker  { type: "ack", event_id }             delete it from the inbox
 *   "ping" / "pong"                                        keepalive, answered by the Worker without waking it
 * A newer bridge connecting closes this one with code 4000; the link then exits rather than fight for the inbox.
 *
 * Relay F51 ISC-531: a half-open socket (the Mac slept and woke onto a dead TCP connection) may never fire `close`,
 * so the link times its pongs. When none has arrived for two ping intervals it drops that socket and connects anew.
 */
import type { LinqEvent } from "./linq.ts";

export const REPLACED_CLOSE_CODE = 4000;
/** The close code the bridge puts on a socket it gave up on because its pongs stopped (ISC-531). */
export const PONG_TIMEOUT_CLOSE_CODE = 4001;

export interface InboxLinkOptions {
  url: string;
  token: string;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Called when a newer bridge took the inbox; the default exits so launchd's one bridge stays the only one. */
  onReplaced?: () => void;
  /** Relay F51 ISC-530: runs each time the link connects; the bridge sends replies left in `.pending` from here. */
  onConnected?: () => void;
  /** Test seam. */
  socket?: (url: string, token: string) => WebSocket;
  pingMs?: number;
  /** Test seam for the pong clock. */
  now?: () => number;
}

export class InboxLink {
  private queue: LinqEvent[] = [];
  private waiters: ((e: LinqEvent) => void)[] = [];
  private ws?: WebSocket;
  private backoff = 1_000;
  private stopped = false;
  connected = false;

  constructor(private readonly o: InboxLinkOptions) {}

  start(): this { this.connect(); return this; }
  stop(): void { this.stopped = true; this.ws?.close(1000, "bridge stopping"); }

  private connect(): void {
    if (this.stopped) return;
    const make = this.o.socket ?? ((url, token) => new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as any));
    const now = this.o.now ?? Date.now;
    const pingMs = this.o.pingMs ?? 30_000;
    const ws = make(this.o.url, this.o.token);
    this.ws = ws;
    let ping: ReturnType<typeof setInterval> | undefined;
    let lastPong = now();
    // Each listener acts only while `ws` is still the link's socket: one dropped for a missed pong may fire `close`
    // much later, and must not mark the new socket disconnected or schedule a second reconnect.
    const current = () => this.ws === ws;
    ws.addEventListener("open", () => {
      if (!current()) return;
      this.connected = true; this.backoff = 1_000;
      lastPong = now();
      this.o.log("inbox_connected", {});
      ping = setInterval(() => {
        if (!current()) { clearInterval(ping); return; }
        const silentMs = now() - lastPong;
        if (silentMs > 2 * pingMs) { clearInterval(ping); this.abandon(ws, silentMs); return; }
        try { ws.send("ping"); } catch { /* the pong deadline or the close handler reconnects */ }
      }, pingMs);
      (ping as any).unref?.();
      try { this.o.onConnected?.(); }
      catch (e) { this.o.log("inbox_on_connected_failed", { error: String(e).slice(0, 200) }); }
    });
    ws.addEventListener("message", (m: MessageEvent) => {
      if (!current()) return;
      if (m.data === "pong") { lastPong = now(); return; }
      let frame: any;
      try { frame = JSON.parse(String(m.data)); } catch { this.o.log("inbox_bad_frame", {}); return; }
      if (frame?.type !== "event" || typeof frame.event?.event_id !== "string") return;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame.event); else this.queue.push(frame.event);
    });
    ws.addEventListener("close", (c: CloseEvent) => {
      clearInterval(ping);
      if (!current()) return;
      this.connected = false;
      if (c.code === REPLACED_CLOSE_CODE) {
        this.o.log("inbox_replaced", {});
        this.stopped = true;
        (this.o.onReplaced ?? (() => process.exit(0)))();
        return;
      }
      if (this.stopped) return;
      this.o.log("inbox_disconnected", { code: c.code, retryMs: this.backoff });
      this.reconnectAfter(this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    });
    ws.addEventListener("error", () => { /* close follows */ });
  }

  /** ISC-531: give up on a socket whose pongs stopped. Its `close` may never come, so the link detaches it first and
   *  reconnects at once; whatever the Worker still holds is replayed on the new socket. */
  private abandon(ws: WebSocket, silentMs: number): void {
    this.o.log("inbox_pong_timeout", { silentMs });
    this.ws = undefined;
    this.connected = false;
    try { ws.close(PONG_TIMEOUT_CLOSE_CODE, "no pong"); } catch { /* a dead socket may refuse even close; it is detached */ }
    if (!this.stopped) this.reconnectAfter(0);
  }

  private reconnectAfter(ms: number): void {
    const t = setTimeout(() => this.connect(), ms);
    (t as any).unref?.();
  }

  /** A frame for the Worker (Relay F29: `call_result`, the answer to a spoken request). False when not connected. */
  send(frame: Record<string, unknown>): boolean {
    if (!this.connected || !this.ws) return false;
    try { this.ws.send(JSON.stringify(frame)); return true; } catch { return false; }
  }

  /** Tell the Worker this event is taken, so it is deleted from the inbox. False when it could not be sent; the
   *  Worker then still holds the event and replays it on the next connection, where the pump acks it again. */
  ack(eventId: string): boolean {
    if (!this.connected || !this.ws) { this.o.log("inbox_ack_unsent", { event: eventId }); return false; }
    try { this.ws.send(JSON.stringify({ type: "ack", event_id: eventId })); return true; }
    catch { this.o.log("inbox_ack_failed", { event: eventId }); return false; }
  }

  /** Every event, in the order the Worker sent them. */
  async *events(): AsyncGenerator<LinqEvent> {
    while (!this.stopped || this.queue.length) {
      const next = this.queue.shift() ?? await new Promise<LinqEvent>(resolve => this.waiters.push(resolve));
      yield next;
    }
  }
}
