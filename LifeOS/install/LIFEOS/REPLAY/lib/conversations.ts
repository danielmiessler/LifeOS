/**
 * The `conversations` stream (Replay ISA F21, ISC-413, ISC-414): one row per inbound and outbound iMessage and per
 * inbound mail to the principal's own inboxes, written by the reader that already holds each message
 * (LIFEOS/TOOLS/Messages/MessagesSync.ts for iMessage, LIFEOS/TOOLS/JobGate.ts new-mail for mail). Vigil uses
 * this stream to see conversations before they are acted on elsewhere.
 *
 * A row is a pointer, never the words. Its data is exactly:
 *   channel    "imessage" | "mail"
 *   direction  "in" | "out"
 *   person     the counterpart's People id as a record may hold it (Identity.recordableId), or null when unresolved
 *   thread     `messages:<sha256(chat key) first 16 hex>` (the key threads.json files the chat under, the same hash
 *              Vigil's Plans.ts pointerOf uses) or `mail:<sha256(Gmail thread id) first 16 hex>`
 *   msg        the chat.db rowid (iMessage) or the Gmail message id (mail)
 *   at         when the message was sent, ISO 8601
 * The text, subject, address and number stay in the reader's local state. conversationRow() asserts that shape before
 * anything is appended (ISC-414): every field is held to a form that cannot carry words, an address or a number.
 *
 * appendConversations() never throws into its reader (ISC-414): the record row is a copy beside the reader's own job
 * (the heartbeat inbox, the mail gate's wake verdict), and that job must keep running when the record refuses a row or
 * a row breaks an invariant. Every such failure is returned to the reader, which reports it loudly on stderr and in
 * its own run log; nothing is swallowed.
 *
 * @version 1.0.0.0
 */
import { createHash } from "node:crypto";
import { invariant, InvariantViolation } from "../../TOOLS/Invariant";
import { append } from "./record";
import type { AppendResult, ReplayInput } from "./types";

export const CONVERSATIONS_STREAM = "conversations";
export const CHANNELS = ["imessage", "mail"] as const;
export type Channel = (typeof CHANNELS)[number];
export type Direction = "in" | "out";

export interface ConversationData {
  channel: Channel;
  direction: Direction;
  person: string | null;
  thread: string;
  msg: number | string;
  at: string;
}

export type ConversationWriter = (row: ReplayInput) => AppendResult;

export interface AppendConversationsResult {
  /** Rows the record took, spooled ones included (a spooled row reaches the record later). */
  written: number;
  /** One short reason per row that did not land: refused, failed, or an invariant. Never row content. */
  failed: string[];
}

const DATA_KEYS = ["at", "channel", "direction", "msg", "person", "thread"];
const POINTER_PREFIX: Record<Channel, string> = { imessage: "messages", mail: "mail" };
const POINTER = /^(messages|mail):[0-9a-f]{16}$/;
const HASHED_PERSON = /^sha256:[0-9a-f]{16}$/;
/** A Gmail message id: a short token of letters, digits, `_` or `-`. Never an address. */
const MAIL_ID = /^[A-Za-z0-9_-]{6,64}$/;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The hashed thread pointer for a chat key (iMessage) or a Gmail thread id (mail). */
export function threadPointer(channel: Channel, key: string): string {
  invariant(CHANNELS.includes(channel), "a thread pointer names a known channel");
  invariant(typeof key === "string" && key.trim().length > 0, "a thread pointer hashes a non-empty key");
  return `${POINTER_PREFIX[channel]}:${sha256(key).slice(0, 16)}`;
}

/**
 * A person id a row may hold: the hashed form, or an id with no address and no run of seven digits (the same rule
 * Identity.recordableId applies before it hashes). Anything else would put a handle on the record.
 */
function recordablePerson(person: unknown): boolean {
  if (person === null) return true;
  if (typeof person !== "string" || person.length === 0 || person.length > 128 || /\s/.test(person)) return false;
  return HASHED_PERSON.test(person) || !/@|\d{7,}/.test(person);
}

function isoInstant(at: unknown): boolean {
  if (typeof at !== "string") return false;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && new Date(ms).toISOString() === at;
}

/**
 * The one `conversations` row for a message. Asserts the ISC-414 shape: exactly the six data keys, each in a form that
 * cannot carry text, a subject, an address or a phone number. Throws InvariantViolation on anything else.
 */
export function conversationRow(data: ConversationData, writer: string): ReplayInput {
  invariant(typeof writer === "string" && /^[a-z]+:[A-Za-z0-9._-]+$/.test(writer), "a conversations writer is named kind:Name");
  invariant(data !== null && typeof data === "object", "conversation data is an object");
  invariant(JSON.stringify(Object.keys(data).sort()) === JSON.stringify(DATA_KEYS), "conversation data holds exactly channel, direction, person, thread, msg, at");
  invariant(CHANNELS.includes(data.channel), "conversation channel is imessage or mail");
  invariant(data.direction === "in" || data.direction === "out", "conversation direction is in or out");
  invariant(data.channel === "imessage" || data.direction === "in", "a mail row is inbound mail only");
  invariant(recordablePerson(data.person), "conversation person is null or a recordable People id, never a handle");
  invariant(typeof data.thread === "string" && POINTER.test(data.thread) && data.thread.startsWith(`${POINTER_PREFIX[data.channel]}:`), "conversation thread is a hashed pointer for its channel");
  invariant(
    data.channel === "imessage"
      ? Number.isSafeInteger(data.msg) && (data.msg as number) > 0
      : typeof data.msg === "string" && MAIL_ID.test(data.msg),
    "conversation msg is a chat.db rowid or a Gmail message id",
  );
  invariant(isoInstant(data.at), "conversation at is an ISO 8601 instant");
  const clean: ConversationData = { channel: data.channel, direction: data.direction, person: data.person, thread: data.thread, msg: data.msg, at: data.at };
  return { writer, stream: CONVERSATIONS_STREAM, class: "personal", kind: data.channel, data: clean };
}

/**
 * Append one row per conversation through `write` (Replay `append` by default). Never throws: a refused, failed or
 * invariant-breaking row is returned as a reason, so the reader that holds the message keeps doing its own job.
 */
export function appendConversations(items: readonly ConversationData[], writer: string, write: ConversationWriter = append): AppendConversationsResult {
  const out: AppendConversationsResult = { written: 0, failed: [] };
  for (const item of items) {
    try {
      const r = write(conversationRow(item, writer));
      if (r.ok || "spooled" in r) out.written++;
      else out.failed.push(`refused: ${r.refused.slice(0, 160)}`);
    } catch (e) {
      // The reader reports this loudly; stopping it here would stop the capture the record row only mirrors.
      const what = e instanceof InvariantViolation ? "invariant" : "failed";
      out.failed.push(`${what}: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
    }
  }
  return out;
}
