/**
 * Calls into {{PRINCIPAL_NAME}}'s thread (Relay ISA F29).
 *
 * The Worker hands the bridge two kinds of call event over the inbox: `call.turn`, a request {{PRINCIPAL_NAME}} spoke after the
 * passphrase, and `call.ended`, the finished call's transcript. A turn becomes an ordinary handler message on his
 * direct thread, marked with the call service, so the request runs exactly like a text (full access, the guard, memory)
 * and its answer is sent back to the call instead of iMessage. A finished call becomes its own conversation
 * (call-record.ts, F40); the thread keeps a pointer to its transcript file, so a later text can still open it.
 */
import { invariant } from "../../TOOLS/Invariant.ts";
import type { ConversationMessage } from "./conversation.ts";
import { CALL_SERVICE } from "./handler.ts";
import { threadIdFor, type LinqEvent, type Mapped } from "./linq.ts";

export const CALL_PREFIX = "[Spoken on a phone call with {{DA_NAME}}]";

export function callTurn(event: LinqEvent, principal: string): (Mapped & { callId: string }) | null {
  if (event.event_type !== "call.turn") return null;
  const callId = event.data?.call_id, text = event.data?.text;
  if (typeof callId !== "string" || typeof text !== "string" || !text.trim() || !principal) return null;
  const space = { id: threadIdFor("", false, principal, "iMessage"), type: "direct", chatId: "" };
  return {
    callId, space,
    message: { id: event.event_id, sender: { id: principal, service: CALL_SERVICE }, direction: "inbound", timestamp: new Date(), content: { type: "text", text: `${CALL_PREFIX} ${text.trim()}` } },
  };
}

/** A finished call's transcript, addressed to {{PRINCIPAL_NAME}}'s direct thread (Relay F29, F40). */
export function callEnded(event: LinqEvent, principal: string): { callId: string; transcript: string; sender: string; thread: string } | null {
  if (event.event_type !== "call.ended") return null;
  const transcript = event.data?.transcript;
  if (typeof transcript !== "string" || !transcript.trim() || !principal) return null;
  const callId = typeof event.data?.call_id === "string" && event.data.call_id ? event.data.call_id : event.event_id;
  return { callId, transcript: transcript.trim(), sender: principal, thread: threadIdFor("", false, principal, "iMessage") };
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
