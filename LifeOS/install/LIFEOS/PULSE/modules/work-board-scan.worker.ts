/**
 * The work-board read off Pulse's main thread (Pulse ISA ISC-718): Replay's scan reads every segment file, seconds of
 * synchronous work on a big record, so it runs here and posts back only the board's rows and the read offsets.
 */
import { scan } from "../../REPLAY/index";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

self.onmessage = (e: MessageEvent) => {
  const { id, since } = e.data as { id: number; since: Record<string, number> };
  try {
    const r = scan({ streams: ["work-board"], since });
    self.postMessage({ id, rows: r.rows.map((x) => ({ ts: x.ts, session: x.session, data: x.data })), offsets: r.offsets });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
