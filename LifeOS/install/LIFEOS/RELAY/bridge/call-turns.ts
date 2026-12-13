/**
 * Calls into {{PRINCIPAL_NAME}}'s thread (Relay ISA F29).
 *
 * The Worker hands the bridge two kinds of call event over the inbox: `call.turn`, a request {{PRINCIPAL_NAME}} spoke after the
 * passphrase, and `call.ended`, the finished call's transcript. A turn becomes an ordinary handler message on his
 * direct thread, marked with the call service, so the request runs exactly like a text (full access, the guard, memory)
 * and its answer is sent back to the call instead of iMessage. A finished call becomes its own conversation
 * (call-record.ts, F40); the thread keeps a pointer to its transcript file, so a later text can still open it.
 */
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import type { ConversationMessage } from "./conversation.ts";
import { APP_CALL_SERVICE, CALL_SERVICE } from "./handler.ts";
import { threadIdFor, type LinqEvent, type Mapped } from "./linq.ts";

export const CALL_PREFIX = "[Spoken on a phone call with {{DA_NAME}}]";

export function callTurn(event: LinqEvent, principal: string): (Mapped & { callId: string }) | null {
  if (event.event_type !== "call.turn") return null;
  const callId = event.data?.call_id, text = event.data?.text;
  if (typeof callId !== "string" || typeof text !== "string" || !text.trim() || !principal) return null;
  // Relay F54 (Sol audit 2026-12-12): an app conversation is known by its id, which only the Worker's talk door mints;
  // a turn marked "app" with any other id is refused, never run as the phone line.
  const appCall = /^KV[0-9a-f]{32}$/.test(callId);
  if (event.data?.door === "app" && !appCall) return null;
  const space = { id: threadIdFor("", false, principal, "iMessage"), type: "direct", chatId: "" };
  return {
    callId, space,
    // Relay F54: the Worker's talk session marks its turns door "app"; the phone line's carry no door.
    message: { id: event.event_id, call: callId, sender: { id: principal, service: appCall ? APP_CALL_SERVICE : CALL_SERVICE }, direction: "inbound", timestamp: new Date(), content: { type: "text", text: `${CALL_PREFIX} ${text.trim()}` } },
  };
}

/** Relay F54 ISC-1368: his answer to an approval card, as the Worker passed it on from the phone. Shapes only: the guard
 *  that holds the action checks the signature against its own pin; nothing here can approve anything. */
export type CardAnswer = { call: string; hold: string; decision: "approve" | "decline"; time?: number; sig?: string };
export function talkConfirm(event: LinqEvent): CardAnswer | null {
  if (event.event_type !== "talk.confirm") return null;
  const d = event.data ?? {};
  const call = d.call_id, hold = d.hold, decision = d.decision;
  if (typeof call !== "string" || !/^KV[0-9a-f]{32}$/.test(call) || typeof hold !== "string" || !/^[0-9a-f]{32}$/.test(hold)) return null;
  if (decision === "decline") return { call, hold, decision };
  if (decision !== "approve" || typeof d.time !== "number" || !Number.isSafeInteger(d.time) || typeof d.sig !== "string" || d.sig.length > 200 || !/^[A-Za-z0-9+/=]+$/.test(d.sig)) return null;
  return { call, hold, decision, time: d.time, sig: d.sig };
}

/** Relay F54 ISC-1368: hands his answer to the guard that is waiting on that hold, once. A hold that is gone (answered,
 *  run out) or belongs to another conversation takes nothing. */
export function writeCardAnswer(state: string, a: CardAnswer, now = Date.now()): "written" | "no-hold" | "answered" {
  let held: { call?: unknown; expires_at?: unknown } | null = null;
  try { held = JSON.parse(readFileSync(join(state, "talk-holds", `${a.hold}.json`), "utf8")); } catch { held = null; }
  if (!held || held.call !== a.call || typeof held.expires_at !== "number" || held.expires_at <= now) return "no-hold";
  const dir = join(state, "talk-answers");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written whole, then linked into place, so the guard never reads half an answer and the first answer wins.
  const tmp = join(dir, `.${a.hold}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify({ hold: a.hold, decision: a.decision, ...(a.decision === "approve" ? { time: a.time, sig: a.sig } : {}) }), { mode: 0o600 });
  try { linkSync(tmp, join(dir, `${a.hold}.json`)); } catch { return "answered"; } finally { rmSync(tmp, { force: true }); }
  return "written";
}

/** Relay F54 ISC-1368: the holds an app turn's guard has open for this conversation, read from its state dir. */
export function openHolds(state: string, call: string): { hold: string; title: string; text: string; expires_at: number }[] {
  let names: string[] = [];
  try { names = readdirSync(join(state, "talk-holds")).filter((n) => /^[0-9a-f]{32}\.json$/.test(n)); } catch { return []; }
  const out: { hold: string; title: string; text: string; expires_at: number }[] = [];
  for (const n of names) {
    try {
      const h = JSON.parse(readFileSync(join(state, "talk-holds", n), "utf8"));
      if (h?.call === call && h.hold === n.slice(0, 32) && typeof h.title === "string" && typeof h.text === "string" && typeof h.expires_at === "number") out.push({ hold: h.hold, title: h.title, text: h.text, expires_at: h.expires_at });
    } catch { /* a hold being written or removed */ }
  }
  return out;
}

/** A finished call's transcript, addressed to {{PRINCIPAL_NAME}}'s direct thread (Relay F29, F40). */
export function callEnded(event: LinqEvent, principal: string): { callId: string; transcript: string; sender: string; thread: string; turns?: number } | null {
  if (event.event_type !== "call.ended") return null;
  const transcript = event.data?.transcript;
  if (typeof transcript !== "string" || !transcript.trim() || !principal) return null;
  const callId = typeof event.data?.call_id === "string" && event.data.call_id ? event.data.call_id : event.event_id;
  // F54: an app conversation says how many times he spoke; a phone call does not.
  const turns = typeof event.data?.turns === "number" && Number.isInteger(event.data.turns) && event.data.turns >= 0 ? event.data.turns : undefined;
  return { callId, transcript: transcript.trim(), sender: principal, thread: threadIdFor("", false, principal, "iMessage"), ...(turns !== undefined ? { turns } : {}) };
}

/** F40: the text thread keeps a pointer to the call, never the call itself, so a later text can open the file. */
export function callPointer(eventId: string, when: string, path: string): ConversationMessage {
  const message: ConversationMessage = {
    id: eventId, timestamp: new Date().toISOString(), direction: "inbound", source: "principal",
    text: `[Phone call with {{DA_NAME}}, ${when}. It is its own conversation; the full transcript is at ${path}]`,
  };
  invariant(message.text.includes(path), "a call pointer names its transcript file");
  return message;
}
