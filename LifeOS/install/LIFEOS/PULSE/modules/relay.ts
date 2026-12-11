/**
 * Relay Pulse module — read-only status card for the texting bridge.
 *
 * Routes:
 *   GET /api/relay/status → bridge up, last inbound, last reply, guard denies (24h), lock state;
 *                           on an install that never set the bridge up, 200 { available: false, configured: false, reason }
 *
 * The data comes from LIFEOS/TOOLS/RelayStatus.ts, the same read the texting skill's Status tool prints.
 * It carries no sender number and no hash, so the card never shows digits.
 */
import { readRelayStatus, type RelayStatus } from "../../TOOLS/RelayStatus.ts";

const MODULE_NAME = "relay";
/** The status read spawns launchctl and ps and tails two logs; the card polls every 15 s, so 15 s is the floor (Pulse ISA ISC-57). */
export const CACHE_TTL_MS = 15_000;
const state: { running: boolean; cache: { at: number; body: unknown } | null; inflight: Promise<unknown> | null } = { running: false, cache: null, inflight: null };

export function start(): void {
  state.running = true;
  console.log(`[${MODULE_NAME}] Started — serving /api/relay/status`);
}

/** The set-up state a bridge that was never installed answers with, in plain words. */
export const NEVER_SET_UP_REASON = "Relay, the texting bridge, is not set up on this install yet. Set it up to text your DA over iMessage; until then this page has nothing to report.";

/**
 * True when nothing about the bridge exists on this install: its service is not loaded, it has no config, no sender
 * and no log rows. A bridge that ran once and stopped has rows, so it still reads as down, never as never-set-up.
 */
export function neverSetUp(s: Pick<RelayStatus, "service" | "configOk" | "senders" | "started" | "lastInboundAt" | "lastReplyAt" | "tapEnabled">): boolean {
  return s.service === "down" && !s.configOk && s.senders === 0 && !s.started && !s.lastInboundAt && !s.lastReplyAt && !s.tapEnabled;
}

export function health(): { running: boolean } {
  return { running: state.running };
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (pathname !== "/api/relay/status") return null;
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  const now = Date.now();
  if (!state.cache || now - state.cache.at > CACHE_TTL_MS) {
    try {
      // One read at a time: concurrent requests past the TTL share the same in-flight read.
      state.inflight ??= readRelayStatus().finally(() => { state.inflight = null; });
      const status = await state.inflight as RelayStatus;
      state.cache = {
        at: now,
        body: neverSetUp(status)
          ? { available: false, configured: false, reason: NEVER_SET_UP_REASON }
          : { available: true, checked_at: new Date(now).toISOString(), ...status },
      };
    } catch (err) {
      return Response.json({ available: false, reason: String(err) }, { status: 503 });
    }
  }
  return Response.json(state.cache.body);
}
