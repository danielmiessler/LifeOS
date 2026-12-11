/**
 * The relay source's sample (Pulse ISA F67): a whole /api/relay/status answer for an install that never set the texting
 * bridge up. A healthy bridge with two senders, a locked line and three denied texts, drawn against a fixed anchor (the
 * reader's clock floored to the minute). The bridge has been up most of the day and the last exchange was mid-afternoon,
 * so the day strip reads across its width. The shape carries counts only, never a process id, a number, a hash or a name.
 */

const MIN = 60_000;
const anchorOf = (now: Date) => Math.floor(now.getTime() / MIN) * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const agoWords = (minutes: number) => (minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`);

function status(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  const started = 20 * 60 + 10, inbound = 5 * 60 + 20, reply = 5 * 60 + 17, selfCheck = 34;
  return {
    available: true,
    checked_at: iso(at),
    service: "up",
    started: iso(at - started * MIN),
    startedAgo: agoWords(started),
    lastInboundAt: iso(at - inbound * MIN),
    lastReplyAt: iso(at - reply * MIN),
    lastInbound: agoWords(inbound),
    lastReply: agoWords(reply),
    unansweredInbound: 0,
    stuckPrincipalTexts: 0,
    senders: 2,
    lockState: ["locked"],
    configOk: true,
    countersignSalted: true,
    tapEnabled: true,
    deniesLast24h: 3,
    deniesByKind: { unknown_sender: 2, bad_countersign: 1 },
    looseModes: [],
    bridges: 1,
    selfCheck: "ok",
    selfCheckAgo: agoWords(selfCheck),
    selfCheckProblems: [],
    healthy: true,
  };
}

export const routes = {
  "/api/relay/status": status,
};
