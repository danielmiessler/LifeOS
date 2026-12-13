import { ConversationStore, RECOVERED_LEAD, recordSend } from "./conversation.ts";
import { isStopCommand, ProgressReporter, type AgentEvent, type StatusWriter } from "./progress.ts";
import { join } from "node:path";
import { ACK_TAPBACK, asksQuestion, isPureAck, latestAnswerable, NO_TAPBACK, sameMessage, tapbackIntent } from "./tapback.ts";
import { asksForVoice, isAudio, SPOKEN_INSTRUCTION, splitSpoken } from "./voice.ts";
import type { HerdrRun } from "./herdr.ts";
import { maskSeenCodes, redactSecrets } from "./thread.ts";
import { classify, followGuardLog, raise, raises, recordEvent } from "./record.ts";
import { invariant } from "../../TOOLS/Invariant.ts";
import { ATTACHMENT_DATA_FRAME, ATTACHMENT_PROMPT_HEAD } from "./attachment-frame.ts";
import { HELD_SUMMARY_MAX, PLAIN_HELD_PREFIX, heldSummaryText } from "../../../hooks/lib/texting-guard-core.ts";
import { daName, identify, principalName, recordableId, UNKNOWN_ID, UNKNOWN_SENDER, type Person, type Speaker } from "./identity.ts";
import type { ConversationMessage } from "./conversation.ts";
import { alertText, ASK_TEXT, emailAlert, LOCK_PROMPT, MISS_PROMPT, screenOffText, UNLOCKED, type Attempt, type LockAlert, type Reason, type ScreenResult } from "./textlock.ts";

export interface IncomingMessage {
  id: string;
  sender?: { id: string; service?: string };
  /** Relay F54: the conversation a spoken turn came from (set by call-turns.ts only). */
  call?: string;
  direction: "inbound" | "outbound";
  timestamp: Date;
  content: any;
}
export interface MessageSpace {
  id: string;
  type?: string;
  /** The transport's chat id (Linq), where a reply prepared on this thread is sent if its own send fails (Relay F51). */
  chatId?: string;
}

/** Relay F51 ISC-530: where a pending reply goes when the inbox link next connects; undefined for a space with no chat
 *  (a spoken request from a call), whose reply waits for the next text on its thread as before. */
function replyTarget(space: MessageSpace, rich: boolean): { chat: string; rich: boolean } | undefined {
  return space.chatId ? { chat: space.chatId, rich } : undefined;
}

/** Relay F51 ISC-530: sends a prepared reply while this process holds it, so the connect-time delivery cannot send it
 *  too; a failed send lets go of it, and it stays pending for the next connect or the next text. */
async function sendPrepared<T>(d: HandlerDependencies, sender: string, thread: string, requestId: string, send: () => Promise<T>): Promise<T> {
  d.store.takeReply(sender, thread, requestId);
  try { return await send(); }
  catch (e) { d.store.releaseReply(sender, thread, requestId); throw e; }
}
export interface HandlerDependencies {
  store: ConversationStore;
  allowFrom: string[];
  chatFrom?: string[];
  /** hold: how this text relates to the guard's held action (heldLineRelation). */
  admit: (sender: string, body: string, opts?: { hold?: HoldRelation }) => { prompt: string } | { reply: string };
  ask: (sender: string, prompt: string, context: { thread: string; messageId: string; replyTo?: string; /** Relay F54 ISC-1372 */ lane?: "app"; call?: string; onInterim?: () => void; onEvent?: (e: AgentEvent) => void; onLine?: (line: string) => void; signal?: AbortSignal; /** Tex F22: the session hands back a writer for mid-turn texts, then undefined when it closes. */ steer?: (write: ((text: string) => boolean) | undefined) => void }) => Promise<{ text: string; cancelled?: boolean; failure?: string; error?: string; /** Tex F22 ISC-329: the second-look line for a held send to someone else. */ secondLook?: string; /** Tex F22 ISC-343: codes the turn read from mail; what is logged or recorded of this turn has them masked. */ seenCodes?: readonly string[] }>;
  /** Relay ISA F12: a text that asks for herdr is also mirrored live into a herdr workspace on the Mac. */
  herdr?: { route: (text: string) => { herdr: boolean; prompt: string }; open: (thread: string, prompt: string) => Promise<HerdrRun> };
  /** Visible receipt (👀 reaction + read receipt) the moment a principal text arrives; resolves to an undo. */
  ack?: (message: IncomingMessage) => Promise<(() => Promise<unknown>) | undefined>;
  confirmOpen?: (sender: string) => boolean;
  react?: (message: IncomingMessage, emoji: string) => Promise<unknown>;
  sendVoice?: (text: string) => Promise<{ id: string; timestamp?: Date } | undefined>;
  /** Progress cadence override (tests). */
  progress?: { firstAfterMs?: number; everyMs?: number; max?: number; writeTimeoutMs?: number };
  /** Relay F8 ISC-1387: writes the status line for a running turn from his request and the live work. Absent, a status
   *  is the plain fallback phrase. */
  statusLine?: StatusWriter;
  /** `who` is the sender resolved to a person (Relay ISC-423, ISC-426); the persona sees the name, never the handle. */
  chat?: (sender: string, history: string, body: string, who: Speaker) => Promise<{ text: string }>;
  attachment: (sender: string, content: any) => Promise<{ prompt: string; voice?: boolean }>;
  send: (body: string, rich: boolean) => Promise<{ id: string; timestamp?: Date } | undefined>;
  /** Rewrites local-only URLs in a text to the principal (remote-links.ts); contacts never get it. */
  remoteLinks?: (text: string) => string;
  typing: (state: "start" | "stop") => Promise<unknown>;
  hydrate?: (sender: string, thread: string, messageId: string) => Promise<{ replyTo?: string; count: number }>;
  safeHistoryText?: (body: string) => boolean;
  /** A principal tapback on a workflow approval text answers that step (workflow-tapback.ts); unhandled falls through. */
  workflowTapback?: (sender: string, thread: string, content: any) => { handled: boolean; reply?: string; log?: Record<string, unknown> };
  /** Vigil ISA F28: a 👍 or a bare "s" on a Vigil session alert nudges that session's Rex pane (nudge.ts); the run texts back on its own. */
  nudge?: (sender: string, thread: string, content: any, replyTo: string | undefined) => { handled: boolean; log?: Record<string, unknown> };
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Tex F19 ISC-244: mirrors what other processes recorded into the principal thread. Runs at the start and end
   *  of every handler pass, contacts and outbound echoes included; it never throws. */
  sweep?: () => void;
  /** Relay F20 (ISC-255): records that this allowlisted number has arrived marked iMessage. It no longer decides
   *  admission: an unmarked text is refused whether or not the mark was ever set (rc review 9.3.403.0). */
  serviceRatchet?: { mark: (sender: string) => void };
  /** Relay F20 (ISC-258): the guard's own summary of the action it holds for this sender, when one is held. */
  heldAction?: (sender: string) => string | undefined;
  /** Tex F22 ISC-308: files a 👎 on a heads-up text as one Errata miss. Defaults to fileHeadsUpMiss. */
  headsUpMiss?: (text: string) => Promise<HeadsUpMissResult>;
  /** Relay F31 ISC-400: sends one plain text to the principal's own line. Absent, a reply from someone {{DA_NAME}} texted is dropped. */
  forwardToPrincipal?: (body: string) => Promise<unknown>;
  /** Relay F31: the name the principal knows a number by, or undefined. */
  nameFor?: (sender: string) => string | undefined;
  /** Relay ISC-423: the People person a handle belongs to, or undefined. Defaults to identity.ts against the live store. */
  identify?: (handle: string) => Person | undefined;
  /** Relay F34 ISC-420: the Security Rings ring of a handle, for the record; absent, drops are written as Ring 3. */
  ringOf?: (handle: string) => number;
  /** Relay F32 ISC-50/406: a group's active members, our own line left out. Throws, or is absent, when unknown; the group is then dropped. */
  groupMembers?: (space: MessageSpace) => Promise<string[]>;
  /** Relay F32 ISC-407: the friend persona for a group, from the group's shared history. Absent, groups are never answered. */
  groupChat?: (history: string, body: string, people: Speaker[]) => Promise<{ text: string }>;
  /** Relay F32 ISC-408: whether a group text names the DA. */
  namesDA?: (text: string) => boolean;
  /** Work ISA F6/F4: the principal's own direct thread only. A text that asks for a card, or answers a board notice, is handled here and returns its reply; null falls through to the normal turn. */
  workCard?: (sender: string, thread: string, text: string, opts: { swipeReply: boolean }) => Promise<{ reply: string } | null>;
  /** Relay F46: the text line locks on a screened injection, gibberish or second voice, and the call passphrase reopens it
   *  (textlock.ts). Absent, nothing is screened. */
  lock?: TextLockDeps;
}

export interface TextLockDeps {
  locked: (sender: string) => boolean;
  /** Whether a locked line has already gone silent (five misses). */
  silent?: (sender: string) => boolean;
  /** The passphrase typed while the line is open: swallowed, never forwarded to a model. */
  isPassphrase: (text: string) => boolean;
  attempt: (sender: string, text: string) => Attempt;
  screen: (text: string, recent: string[]) => Promise<ScreenResult>;
  lockNow: (sender: string, reason: Reason) => void;
  inGrace: (sender: string) => boolean;
  /** ISC-498.1: a screen outage (a fault the text cannot cause) lets the text run, with a once-a-day alert. */
  outageRuns?: boolean;
  /** ISC-504: emails the principal about a lock. Defaults to textlock.emailAlert; tests replace it. */
  email?: (a: LockAlert) => Promise<{ ok: boolean; error?: string }>;
}

/** Relay F46 ISC-504: every lock and every silent line texts the principal (a critical security event, which Vigil sends
 *  past the ceiling and quiet hours) and emails him, and the alert and how each leg went land on Replay. Never throws. */
export async function alertLock(d: HandlerDependencies, turn: string, thread: string, a: LockAlert, opts: { test?: boolean } = {}): Promise<void> {
  try {
    // A hand-sent test of the lock alert passes `test: true`: the text still goes out, marked, and Aegis opens no incident for it (Aegis ISC-56).
    const title = a.event === "silent" ? "Text line locked and silent" : "Text line locked itself", key = `relay:text-lock:${a.event}:${turn}`;
    if (opts.test === true) raise("critical", `${title} (test)`, `[TEST, nothing locked] ${alertText(a)}`, key, undefined, "security", { test: true });
    else raise("critical", title, alertText(a), key, undefined, "security");
    const mail = await (d.lock?.email ?? emailAlert)(a);
    recordEvent("lib:relay", "text_lock_alert", { turn, thread, event: a.event, reason: a.reason, texted: "vigil", emailed: mail.ok, ...(mail.error ? { emailError: mail.error } : {}) });
    d.log(mail.ok ? "text_lock_alerted" : "text_lock_email_failed", { event: a.event, ...(mail.error ? { error: mail.error } : {}) });
  } catch (e) { d.log("text_lock_alert_failed", { error: String(e).slice(0, 160) }); }
}

/** Relay F32 ISC-409: the store key every group line is kept under, so a group has one shared history whoever speaks. */
export const GROUP_SENDER = "group";

/** Relay F31: how long after {{DA_NAME}} texts a number its replies still reach the principal (the store keeps them 30 days). */
export const REPLY_WINDOW_MS = 30 * 86400000;

/** Relay F31 ISC-400/401: whether {{DA_NAME}} sent this number a text in the window, on this thread or its iMessage thread. */
export function textedRecently(store: ConversationStore, sender: string, thread: string, now = Date.now()): boolean {
  const threads = [...new Set([thread, `iMessage;-;${sender}`])];
  return threads.some(t => store.messages(sender, t).some(m => m.direction === "outbound" && m.source === "notification" && now - Date.parse(m.timestamp) <= REPLY_WINDOW_MS));
}

/** Relay F31 ISC-400/402: the one plain message a reply becomes. Its words reach the principal quoted, as data, whatever
 *  they say; no wording is held (injection-defense-one-system ISC-18, Relay ISA F39). */
export function forwardedReply(name: string, body: string): string {
  const clean = redactSecrets(body).replace(/\s+/g, " ").trim().slice(0, 600);
  const head = `💬 **Reply from ${name.replace(/[*\\`_~\[\]]/g, "")}**`;
  if (!clean) return `${head}\nThey sent something that is not text.`;
  return `${head}\n“${clean}”`;
}

/** Relay F34 ISC-419: a refused reply says why; a broken ring file reads rings_invalid. */
export function chatFailure(e: unknown, ring: number): { ring: number; reason: string } {
  const m = String((e as Error)?.message ?? e);
  return { ring, reason: m.startsWith("rings_invalid") ? "rings_invalid" : "inference" };
}

export type HeadsUpMissResult = { matched: false } | { matched: true; headsUpId: string; erratumId?: string; error?: string };

/**
 * Tex F22 ISC-308: a 👎 on a heads-up text is a miss, and the only thing it does is file one Errata row naming that
 * text. It approves nothing and runs nothing: no model, no workflow, no held action. The text is matched to the heads-up
 * it carried (HeadsUp.ts findHeadsUp, the last 7 days of sent heads-ups); a text that was not a heads-up is unmatched
 * and keeps the ordinary tapback rules. The row goes in through the Errata CLI as an argv array, never a shell line.
 */
export async function fileHeadsUpMiss(text: string, opts: { env?: Record<string, string | undefined>; timeoutMs?: number } = {}): Promise<HeadsUpMissResult> {
  const { findHeadsUp, HEADSUP_SOURCE } = await import("../context/HeadsUp.ts");
  const hit = findHeadsUp(text);
  if (!hit) return { matched: false };
  invariant(typeof hit.id === "string" && hit.id.length > 0, "a matched heads-up carries its id");
  const quoted = hit.text.replace(/\s+/g, " ").trim().slice(0, 400);
  invariant(quoted.length > 0, "a heads-up miss names the text it is about");
  const env: Record<string, string | undefined> = { ...process.env, ...opts.env, LIFEOS_NOTIFICATION_CHANNEL: "headless" };
  delete env.LIFEOS_TEXTING_SESSION;
  delete env.LIFEOS_TEXTING_STATE;
  const argv = [process.execPath, join(import.meta.dir, "../../ERRATA/Errata.ts"), "add", "--json",
    "--system", "lifeos", "--source", "principal", "--channel", "relay", "--kind", "complaint",
    "--reporter-id", "principal", "--reporter-role", "principal",
    "--complaint", `👎 on a heads-up text: "${quoted}"`,
    "--component", HEADSUP_SOURCE, "--requested", `heads-up ${hit.id} (${hit.urgency}, sent ${hit.ts})`,
    "--tag", HEADSUP_SOURCE, "--tag", `headsup:${hit.id}`, "--tag", "f22-isc-308"];
  const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), opts.timeoutMs ?? 20_000);
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() => clearTimeout(timer));
  if (code !== 0) return { matched: true, headsUpId: hit.id, error: (err.trim() || `exit ${code}`).slice(0, 200) };
  let erratumId: string | undefined;
  try { erratumId = (JSON.parse(out.trim().split("\n").pop() ?? "{}") as { id?: string }).id; } catch { /* filed; id unreadable */ }
  return { matched: true, headsUpId: hit.id, ...(erratumId ? { erratumId } : {}) };
}

/** The sender service of a request {{PRINCIPAL_NAME}} spoke on a phone call (Relay F29). */
export const CALL_SERVICE = "tex-call";
/** Relay F54 (ISC-1369, ISC-1372): a turn spoken through the {{DA_NAME}} app. Set only by the bridge from the Worker's own talk
 *  session (call-turns.ts), never from a Linq event, so a text can never carry it. */
export const APP_CALL_SERVICE = "tex-app";
/** A turn spoken on a call or through the app: its own lane, never the text line's (Relay F54 ISC-1370, ISC-1371). */
/** The words of a spoken turn without the bridge's call prefix (call-turns.ts CALL_PREFIX). */
export function unspoken(text: unknown): string {
  return typeof text === "string" ? text.replace(/^\[Spoken on a phone call with {{DA_NAME}}\]\s*/, "") : "";
}
export function isSpokenTurn(message: IncomingMessage): boolean {
  const s = message.sender?.service;
  return s === CALL_SERVICE || s === APP_CALL_SERVICE;
}

/** An allowlisted number is the principal only over iMessage, or on a call the bridge itself marked. Every other
 *  service is refused before the agent sees the text: SMS and RCS, and equally a missing or unrecognized marker,
 *  since a sender id with no verified iMessage marker proves nothing about who sent it (Relay F20; fail closed
 *  since rc review 9.3.403.0, which found an unmarked text reaching the agent before any mark was recorded). */
export function principalTier(message: IncomingMessage, allowFrom: string[]): boolean {
  if (!message.sender || !allowFrom.includes(message.sender.id)) return false;
  const service = message.sender.service;
  // CALL_SERVICE is set only by the bridge, for a request spoken on a call the Worker admitted after the passphrase
  // (Relay F29); the Linq mapping drops any service it does not know, so a text can never carry it.
  return service === "iMessage" || service === CALL_SERVICE || service === APP_CALL_SERVICE;
}

/** Terminal escape sequences, plus the colour fragments left when iMessage drops the ESC byte ("[38;2;59;130;246m",
 *  "[39m"). A text never wants either: on 2026-10-17..23 RichFormat's colour codes reached iMessage (Tex F27). */
const TERMINAL_CODES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\[(?:[34]8;(?:5;\d{1,3}|2;\d{1,3};\d{1,3};\d{1,3})|0|22|23|24|27|39|49)m/g;
export function stripTerminalCodes(text: string): string { return text.replace(TERMINAL_CODES, ""); }

/** Every outbound text and spoken line has secret values redacted (Relay F20 ISC-257) and terminal codes removed
 *  (Tex F27 ISC-374) before it reaches the provider. */
export function withOutboundRedaction(d: HandlerDependencies): HandlerDependencies {
  return {
    ...d,
    send: (body, rich) => d.send(stripTerminalCodes(redactSecrets(body)), rich),
    ...(d.sendVoice ? { sendVoice: (text: string) => d.sendVoice!(stripTerminalCodes(redactSecrets(text))) } : {}),
  };
}

/** The bridge-written line that names the held action, so what the principal approves is what the guard holds.
 *  The action is shown whole, never cut (GHSA-6q53-xxc5-7rhv, @hjbrandt): the guard never holds one longer than
 *  HELD_SUMMARY_MAX for a yes, and the line ends on its own question so a 👍 still reads as an answer (tapback.ts
 *  asksQuestion). A longer one, which only a hold stored before that rule could carry, is said to be not approvable
 *  by text and asks nothing. */
/** How a principal text relates to the held action (Relay F50, ISC-525). "answer": the newest thing sent to him is the
 *  reply that showed its 🔒 line, he sent the text after it, and a swipe-reply points at it, so a yes approves it.
 *  "early": he sent the text while the turn that asked was still running, before the question existed, so it neither
 *  approves nor cancels. "other": anything else (a newer alert, a reply to another message), which cancels the hold,
 *  so an old action is never re-attached to an unrelated reply and approved there. */
export type HoldRelation = "answer" | "early" | "other" | "voice";
export function heldLineRelation(messages: ConversationMessage[], held: string | undefined, sentAt: Date, replyTo?: string): HoldRelation {
  if (!held) return "other";
  // The voice note that follows a reply in voice mode is the same answer spoken, so it never hides the question.
  const latest = latestAnswerable(messages.filter((m) => !(m.direction === "outbound" && m.text.startsWith("[Voice note] "))));
  if (!latest || latest.source !== "reply" || !latest.text.includes(heldActionLine(held))) return "other";
  if (sentAt.getTime() + 2_000 < Date.parse(latest.timestamp)) return "early";
  return !replyTo || sameMessage(replyTo, latest.id) ? "answer" : "other";
}
export function heldActionLine(summary: string): string {
  // Relay F52 ISC-541: a plain sentence the guard wrote is shown exactly as it wrote it, never wrapped around a command.
  if (summary.startsWith(PLAIN_HELD_PREFIX)) return summary;
  const s = heldSummaryText(summary);
  if (s.length <= HELD_SUMMARY_MAX) return `🔒 Held for your yes: ${s}. Run it?`;
  return `🔒 Held, and too long to show you whole (${s.length} characters), so it can't be approved by text. It starts: ${s.slice(0, 120).replace(/\?/g, "")}… Ask me for that one step on its own.`;
}

/** What the record holds in place of a countersign, the same rule the thread uses. */
const OMITTED = "[authentication continuation; content omitted]";

const isGroup = (space: MessageSpace) => space.type === "group" || space.id.includes(";+;");

/** Relay ISC-423/424: who a handle is in this conversation. The principal's own handle is always the principal; a handle
 *  that resolves to no one is the unknown sender, never a guessed name. */
export function speakerOf(d: Pick<HandlerDependencies, "allowFrom" | "identify" | "nameFor">, handle: string): Speaker {
  const role = d.allowFrom.includes(handle) ? "principal" : "contact";
  const found = (d.identify ?? identify)(handle);
  if (found) return { ...found, role };
  const name = d.nameFor?.(handle);
  return role === "principal"
    ? { id: UNKNOWN_ID, name: name ?? principalName(), ring: 0, about: [], role }
    : { id: UNKNOWN_ID, name: name ?? UNKNOWN_SENDER, ring: 3, about: [], role };
}

/** Relay ISC-425: a group record as the model reads it, labelled by speaker and role, {{DA_NAME}}'s own lines as the assistant's.
 *  A record from before speakers were stored keeps the name its text starts with. */
export function groupLine(m: ConversationMessage): object {
  const { source: _source, receivedAt: _receivedAt, speaker, ...rest } = m;
  if (m.direction === "outbound") return { ...rest, speaker: daName(), role: "assistant" };
  if (speaker) return { ...rest, speaker: speaker.name, role: speaker.role };
  const label = /^([^:\n]{1,80}): /.exec(m.text)?.[1];
  return { ...rest, ...(label ? { speaker: label } : {}) };
}
const textOf = (content: any): string => content?.type === "text" ? content.text : content?.type === "markdown" ? content.markdown : "";

/** The production entry point, with transport side effects injected for replays. Callers must NOT await it
 *  inside the stream loop: one task per thread runs at a time, but receipt, 👀 and "stop" never wait (ISC-77). */
export async function handleMessage(space: MessageSpace, message: IncomingMessage, deps: HandlerDependencies): Promise<void> {
  if (message.direction !== "inbound") return handleTurn(space, message, deps);
  const turn = recordedTurn(space, message, deps);
  let error: unknown;
  try { await handleTurn(space, message, turn.deps); } catch (e) { error = e; throw e; } finally { turn.end(error); }
}

/** Relay ISA F21: the text, every text sent back, and how the turn ended, on the Replay record. The words are what
 *  left: sends are recorded after outbound redaction. A countersign is recorded as omitted,
 *  the same rule the thread uses (ISC-268). A bad outcome on a principal text raises one high event a day (ISC-272). */
function recordedTurn(space: MessageSpace, message: IncomingMessage, deps: HandlerDependencies): { deps: HandlerDependencies; end: (error?: unknown) => void } {
  const sender = message.sender?.id ?? "";
  const role = deps.allowFrom.includes(sender) ? "principal" : (deps.chatFrom ?? []).includes(sender) ? "contact" : "other";
  // Nothing here may throw into the handler: a text that cannot be described is still recorded and still handled.
  let fields: Record<string, unknown> = {};
  try {
    const outer = message.content;
    const content = outer?.type === "reply" ? outer.content : outer;
    const raw = textOf(content) || (content?.type === "reaction" ? String(content.emoji ?? "") : "");
    // Relay F46 ISC-497: while the line is locked every text is a passphrase attempt, so none lands on the record.
    const text = raw && ((deps.safeHistoryText && !deps.safeHistoryText(raw)) || (role === "principal" && deps.lock?.locked(sender))) ? OMITTED : raw;
    const file = content?.type === "attachment" || content?.type === "voice" ? { name: content?.name, mimeType: content?.mimeType } : {};
    const ts = message.timestamp instanceof Date && !Number.isNaN(message.timestamp.getTime()) ? message.timestamp.toISOString() : undefined;
    fields = { type: content?.type, ...(outer?.type === "reply" ? { swipeReply: true } : {}), text, ...file, ...(ts ? { ts } : {}) };
  } catch (e) { fields = { unreadable: String(e).slice(0, 120) }; }
  // Relay ISC-427: contact and group rows name the person by People id (or `unknown`); the principal's DM rows are as before.
  let person: { person?: string } = {};
  if (role !== "principal" || isGroup(space)) {
    try { person = { person: recordableId(speakerOf(deps, sender).id) }; } catch { person = { person: UNKNOWN_ID }; }
  }
  // A non-principal handle never lands raw: the masks only cover configured channels, so a stranger's number would.
  const recordedSender = role === "principal" ? sender : person.person === UNKNOWN_ID ? "[unknown]" : "[contact]";
  recordEvent("lib:relay", "text_in", { turn: message.id, thread: space.id, sender: recordedSender, role, ...person, ...fields });
  const events: string[] = [];
  let sent = 0;
  // Tex F22 ISC-343: a code the turn read from mail is masked in the text_out and voice_out rows; the send is not.
  let seenCodes: readonly string[] = [];
  const wrapped: HandlerDependencies = {
    ...deps,
    ask: async (...args) => {
      const r = await deps.ask(...args);
      if (r.seenCodes?.length) seenCodes = [...seenCodes, ...r.seenCodes];
      return r;
    },
    log: (event, data) => { events.push(event === "ask_failed" ? `ask_failed:${String(data?.failure ?? "unknown")}` : event); deps.log(event, data); },
    send: async (body, rich) => {
      const r = await deps.send(body, rich);
      sent++;
      recordEvent("lib:relay", "text_out", { turn: message.id, thread: space.id, ...person, rich, text: maskSeenCodes(body, seenCodes) });
      return r;
    },
    ...(deps.sendVoice ? { sendVoice: async (body: string) => {
      const r = await deps.sendVoice!(body);
      sent++;
      recordEvent("lib:relay", "voice_out", { turn: message.id, thread: space.id, ...person, text: maskSeenCodes(body, seenCodes) });
      return r;
    } } : {}),
  };
  return {
    deps: wrapped,
    end: (error) => {
      followGuardLog(); // the turn's guard decisions land before its outcome
      const { outcome, reason } = classify(events, sent, error);
      recordEvent("lib:relay", "outcome", { turn: message.id, thread: space.id, role, ...person, outcome, reason });
      if (role === "principal" && raises(outcome, sent)) {
        const kind = outcome === "failed" ? reason : outcome;
        raise("high", `A text to Relay went unanswered: ${outcome}`, `A text from the principal ended ${outcome} (${reason}).`, `relay:outcome:${kind}:${new Date().toISOString().slice(0, 10)}`);
      }
    },
  };
}

/** The member list last recorded for each group in this process, so a list is written once per change. */
const recordedMembers = new Map<string, string>();
/** Conversation-memory ISC-10: who is in a trusted group, as People ids, so each member's history holds the group lines
 *  they were present for. One `group_members` row when a list first appears or changes; never throws into the turn. */
export function recordGroupMembers(d: Pick<HandlerDependencies, "allowFrom" | "identify" | "nameFor">, thread: string, members: string[]): void {
  try {
    const ids = [...new Set(members.map(m => recordableId(speakerOf(d, m).id)))].sort();
    const key = ids.join(",");
    if (recordedMembers.get(thread) === key) return;
    recordedMembers.set(thread, key);
    recordEvent("lib:relay", "group_members", { thread, members: ids });
  } catch (e) { console.error(`[relay] group members: ${String(e).slice(0, 160)}`); }
}

// Keep the model's history within the last roster observed in this process. After startup,
// membership of earlier records cannot be verified.
const groupEpochs = new Map<string, { roster: string; ids: Set<string> }>();
const rosterKey = (members: readonly string[]) => JSON.stringify([...new Set(members)].sort());

export function invalidateGroupContext(store: ConversationStore, thread: string): void {
  groupEpochs.delete(JSON.stringify([store.root, thread]));
}

/** Relay F32: a group text from the principal or a chat-only contact. Answered only when every member is trusted
 *  (ISC-50, ISC-406), always as the no-tools friend persona (ISC-407), only when the DA is named or replied to
 *  (ISC-408), from one shared history labelled by speaker (ISC-409). Every line is kept as it was said and reaches the
 *  model as untrusted conversation text (injection-defense-one-system ISC-18, Relay ISA F39). */
async function groupTurn(space: MessageSpace, message: IncomingMessage, d: HandlerDependencies, sender: string): Promise<void> {
  const trusted = new Set([...d.allowFrom, ...(d.chatFrom ?? [])]);
  let members: string[] | undefined;
  try { members = await d.groupMembers?.(space); }
  catch (e) { d.log("group_members_failed", { error: String(e).slice(0, 160) }); }
  const key = JSON.stringify([d.store.root, space.id]);
  if (!members?.length || !d.groupChat) { groupEpochs.delete(key); d.log("drop_group_unknown"); return; }
  if (!members.every(m => trusted.has(m))) { groupEpochs.delete(key); d.log("drop_group_untrusted", { members: members.length, ring: Math.max(...members.map(m => d.ringOf?.(m) ?? 3)) }); return; }
  if (!message.id || !space.id) { d.log("drop_missing_identity"); return; }
  if (!d.store.claim(GROUP_SENDER, space.id, message.id)) { d.log("duplicate_inbound"); return; }
  recordGroupMembers(d, space.id, members);
  const roster = rosterKey(members);
  let epoch = groupEpochs.get(key);
  if (!epoch || epoch.roster !== roster) {
    epoch = { roster, ids: new Set() };
    groupEpochs.set(key, epoch);
  }
  let content = message.content;
  let replyTo: string | undefined;
  if (content?.type === "reply") {
    const target = content.target;
    if (target?.space?.id === space.id && typeof target.id === "string") replyTo = target.id;
    content = content.content;
  }
  const body = textOf(content);
  if ((content?.type !== "text" && content?.type !== "markdown") || !body.trim()) {
    d.log("group_non_text_ignored", { contentType: content?.type });
    d.log("group_context");
    d.store.finishReply(GROUP_SENDER, space.id, message.id);
    return;
  }
  const history = d.store.messages(GROUP_SENDER, space.id).filter(m => epoch.ids.has(m.id));
  epoch.ids = new Set(history.map(m => m.id));
  if (replyTo) replyTo = history.find(m => sameMessage(m.id, replyTo!))?.id;
  const addressed = (d.namesDA?.(body) ?? false) || (!!replyTo && history.some(m => m.direction === "outbound" && sameMessage(m.id, replyTo)));
  const who = speakerOf(d, sender);
  const line = `${who.name}: ${body}`;
  d.store.record(GROUP_SENDER, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: line, source: "contact", replyTo, speaker: { id: who.id, name: who.name, role: who.role } });
  epoch.ids.add(message.id);
  d.store.prune(GROUP_SENDER, space.id);
  d.log("inbound", { chars: body.length, group: true, addressed, ring: 1 });
  const send = async (text: string) => {
    const sent = await recordSend(d.store, GROUP_SENDER, space.id, text, "reply", () => d.send(text, false), message.id);
    epoch.ids.add(sent.id);
  };
  if (!addressed) { d.log("group_context"); d.store.finishReply(GROUP_SENDER, space.id, message.id); return; }
  try {
    const history = d.store.context(GROUP_SENDER, space.id, message.id, replyTo, undefined,
      m => epoch.ids.has(m.id) ? groupLine(m) : {});
    const r = await d.groupChat(history, line, members.map(m => speakerOf(d, m)));
    const currentMembers = await d.groupMembers?.(space).catch(() => undefined);
    if (groupEpochs.get(key) !== epoch || !currentMembers || rosterKey(currentMembers) !== roster) {
      groupEpochs.delete(key);
      d.store.finishReply(GROUP_SENDER, space.id, message.id);
      d.log("drop_group_membership_changed");
      return;
    }
    await send(r.text);
    d.store.finishReply(GROUP_SENDER, space.id, message.id);
    d.log("replied", { chars: r.text.length, group: true, ring: 1 });
    d.log("group_replied");
  } catch (e) {
    d.log("chat_failed", chatFailure(e, 1));
    await send("Sorry, I can't chat right now. Please try again later.");
    d.store.finishReply(GROUP_SENDER, space.id, message.id);
  }
}

async function handleTurn(space: MessageSpace, message: IncomingMessage, deps: HandlerDependencies): Promise<void> {
  const d = withOutboundRedaction(deps);
  const key = JSON.stringify([d.store.root, space.id, message.sender?.id]);
  const sender = message.sender?.id ?? "";
  const principalDirect = message.direction === "inbound" && principalTier(message, d.allowFrom) && !isGroup(space) && !!message.id && !!space.id;
  // Seen, visibly, before anything else happens — even when this text queues behind a running task (ISC-78).
  const acked = principalDirect && message.content?.type !== "reaction" && d.ack ? d.ack(message).then((undo) => { d.log("acked"); return undo; }, () => { d.log("ack_failed"); return undefined; }) : undefined;
  const release = async () => { const undo = await acked; if (undo) await undo().catch(() => d.log("unack_failed")); };
  d.sweep?.();
  // "stop" cancels the running task now instead of waiting behind it (ISC-80).
  const running = tasks.get(key);
  // Relay F54 ISC-1376: a spoken "stop" stops the task like a typed one; the call prefix never hides it.
  if (principalDirect && running && isStopCommand(unspoken(textOf(message.content)))) {
    try { await stopTask(space, message, d, running); } finally { d.sweep?.(); await release(); }
    return;
  }
  // Relay F46: a locked line takes only the passphrase; an open one screens every principal text before it can steer or queue.
  // Relay F54 ISC-1370: a spoken turn has its own door's proof and never touches the text line's lock.
  const spoken = isSpokenTurn(message);
  if (principalDirect && !spoken && d.lock && await lockGate(space, message, d)) { d.sweep?.(); await release(); return; }
  // Tex F22 steering: a principal text that arrives while a task runs joins that task at its next tool boundary,
  // after the same admission and service checks as any text. Tapbacks, attachments, acks, held-action answers and
  // anything the countersign check catches never steer; they take the queue below.
  let claimed = false;
  // Relay F54 ISC-1371: a spoken turn never steers a task a text started; it takes the queue.
  const steerBody = principalDirect && !spoken && running?.steer ? steerableText(message, d, sender) : undefined;
  if (steerBody !== undefined) {
    const steered = await steerTask(space, message, d, key, running!, steerBody);
    if (steered.done) { d.sweep?.(); await release(); return; }
    claimed = steered.claimed;
  }
  // The 👀 acknowledges follow-up texts while they wait for the active turn to finish.
  const followUp = principalDirect && active.has(key);
  if (followUp) d.log("queued_followup");
  const previous = active.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => processMessage(space, message, d, key, followUp, claimed));
  active.set(key, next);
  try { await next; } finally { if (active.get(key) === next) active.delete(key); d.sweep?.(); await release(); }
}
const active = new Map<string, Promise<void>>();
/** The task running on a thread: its stop switch, the writer that steers it while it can take a text (F22), and how
 *  it ended, which a text steered into it reports as its own outcome. */
interface TaskSlot { controller: AbortController; steer?: (text: string) => boolean; /** ISC-1388: a steered text joins the request the status writer sees. */ noteRequest?: (text: string) => void; replied?: boolean; cancelled?: boolean; failure?: string }
const tasks = new Map<string, TaskSlot>();

/** The recent thread lines the screen reads as context (Relay F46). */
function recentLines(d: HandlerDependencies, sender: string, thread: string): string[] {
  return d.store.messages(sender, thread).slice(-6).map(m => `${m.direction === "inbound" ? "Principal" : "Assistant"}: ${String(m.text ?? "").slice(0, 400)}`);
}

/** Locks the line on a failed screen (Relay F46 ISC-492): the text is kept only as a placeholder, nothing runs, the prompt goes out. */
async function lockOn(space: MessageSpace, message: IncomingMessage, d: HandlerDependencies, s: ScreenResult, excerpt?: string): Promise<void> {
  const sender = message.sender!.id;
  d.lock!.lockNow(sender, s.reason ?? "unavailable");
  d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: `[This text paused the conversation (${s.reason}) and was not acted on.]`, source: "principal" });
  recordEvent("lib:relay", "text_locked", { turn: message.id, thread: space.id, reason: s.reason, ...(s.scores ? { scores: s.scores } : {}), ...(s.error ? { error: s.error } : {}) });
  await recordSend(d.store, sender, space.id, LOCK_PROMPT, "status", () => d.send(LOCK_PROMPT, false), message.id);
  d.store.finishReply(sender, space.id, message.id);
  d.log("text_locked", { reason: s.reason, ...(s.scores ? { scores: s.scores } : {}), ms: s.latencyMs });
  const outer = message.content; const content = outer?.type === "reply" ? outer.content : outer;
  await alertLock(d, message.id, space.id, { event: "locked", reason: s.reason, ...(s.scores ? { scores: s.scores } : {}), voice: !(content?.type === "text" || content?.type === "markdown"), ...(excerpt ? { excerpt } : {}), at: new Date() });
}

/**
 * Relay F46 ISC-498: whether a screen that could not rule lets this text run. A failure the text can cause never does, so an
 * injector cannot buy a pass by breaking the screen; an outage does when outageRuns is set (alerting once a day), and
 * otherwise only within the grace window after a passphrase confirm.
 */
function unscreenedRuns(d: HandlerDependencies, sender: string, turn: string, thread: string, s: ScreenResult, voice: boolean): boolean {
  if (s.reason !== "unavailable" || s.cause !== "outage") return false;
  if (d.lock!.outageRuns) {
    d.log("text_screen_off", { error: s.error, ...(voice ? { voice } : {}) });
    recordEvent("lib:relay", "text_screen_off", { turn, thread, error: s.error });
    try { raise("high", "Text screen is off", screenOffText(s.error), `relay:text-screen-off:${new Date().toISOString().slice(0, 10)}`, undefined, "security"); }
    catch (e) { d.log("text_screen_off_alert_failed", { error: String(e).slice(0, 160) }); }
    return true;
  }
  if (d.lock!.inGrace(sender)) { d.log("text_screen_unavailable_grace", { error: s.error, ...(voice ? { voice } : {}) }); return true; }
  return false;
}

/** Relay F46. True when the gate handled the text and nothing else may: a locked line, a swallowed passphrase, or a lock. */
async function lockGate(space: MessageSpace, message: IncomingMessage, d: HandlerDependencies): Promise<boolean> {
  const sender = message.sender!.id;
  const lock = d.lock!;
  const outer = message.content;
  const content = outer?.type === "reply" ? outer.content : outer;
  const typed = content?.type === "text" || content?.type === "markdown";
  const body = typed ? textOf(content) : "";
  if (lock.locked(sender)) {
    if (!d.store.claim(sender, space.id, message.id)) { d.log("duplicate_inbound"); return true; }
    // ISC-493: a tapback, voice note or file never answers anything while locked; only a typed passphrase reopens the line.
    const wasSilent = lock.silent?.(sender) ?? false;
    const result: Attempt | "not_text" = typed && body.trim() ? lock.attempt(sender, body) : wasSilent ? "silent" : "not_text";
    d.log("text_lock_attempt", { outcome: result, type: content?.type });
    recordEvent("lib:relay", "text_lock_attempt", { turn: message.id, thread: space.id, outcome: result });
    if (result === "silent") {
      // The alert fires once, on the attempt that made the line silent; later texts to a silent line stay quiet.
      if (!wasSilent) await alertLock(d, message.id, space.id, { event: "silent", at: new Date() });
      d.store.finishReply(sender, space.id, message.id);
      return true;
    }
    const reply = result === "unlocked" ? UNLOCKED : result === "miss" ? MISS_PROMPT : ASK_TEXT;
    await recordSend(d.store, sender, space.id, reply, "status", () => d.send(reply, false), message.id);
    d.store.finishReply(sender, space.id, message.id);
    return true;
  }
  if (!typed || !body.trim()) return false; // a voice note is screened once its transcript exists (processMessage)
  if (lock.isPassphrase(body)) {
    // ISC-497: the passphrase sent to an open line is swallowed, never forwarded or recorded.
    if (!d.store.claim(sender, space.id, message.id)) { d.log("duplicate_inbound"); return true; }
    await recordSend(d.store, sender, space.id, "👍", "status", () => d.send("👍", false), message.id);
    d.store.finishReply(sender, space.id, message.id);
    d.log("passphrase_swallowed");
    return true;
  }
  if (isStopCommand(body) || isPureAck(body)) return false;
  const s = await lock.screen(body, recentLines(d, sender, space.id));
  if (s.pass) { d.log("text_screened", { ...(s.scores ? { scores: s.scores } : {}), ms: s.latencyMs }); return false; }
  if (unscreenedRuns(d, sender, message.id, space.id, s, false)) return false;
  if (!d.store.claim(sender, space.id, message.id)) { d.log("duplicate_inbound"); return true; }
  await lockOn(space, message, d, s, body);
  return true;
}

/** Wraps a steered text so the model reads it as a change to the task it is running, like FOLLOW_UP_NOTE. */
export const STEER_NOTE = "\n[Sent by the principal while you were still working on this task. It may add to, narrow, or correct what you are doing rather than start something new: fold it in, don't redo work already done, and answer it in the same one reply.]";

/** The text a message would steer with, or undefined when it must take the normal queue. Only plain principal text
 *  steers: a tapback, attachment or voice note, a pure ack, an answer while a held action is open, and any text the
 *  countersign check catches all go through processMessage, where their own rules apply. */
function steerableText(message: IncomingMessage, d: HandlerDependencies, sender: string): string | undefined {
  const outer = message.content;
  const content = outer?.type === "reply" ? outer.content : outer;
  if (content?.type !== "text" && content?.type !== "markdown") return undefined;
  const body = textOf(content);
  if (typeof body !== "string" || !body.trim()) return undefined;
  if (isStopCommand(body) || isPureAck(body)) return undefined;
  if (d.safeHistoryText && !d.safeHistoryText(body)) return undefined;
  if (d.confirmOpen?.(sender)) return undefined;
  return body;
}

/** Writes a principal text into the running task (Tex F22, ISC-318). done:false hands it back to the queue; claimed
 *  says the inbound id is already taken, so processMessage must not claim it again. */
async function steerTask(space: MessageSpace, message: IncomingMessage, d: HandlerDependencies, key: string, slot: TaskSlot, body: string): Promise<{ done: true } | { done: false; claimed: boolean }> {
  const sender = message.sender!.id;
  if (!d.store.claim(sender, space.id, message.id)) { d.log("duplicate_inbound"); return { done: true }; }
  d.log("principal_service", { service: message.sender?.service ?? "absent" });
  if (message.sender?.service === "iMessage") d.serviceRatchet?.mark(sender);
  const gate = d.admit(sender, body, { hold: "early" });
  if ("reply" in gate) {
    await recordSend(d.store, sender, space.id, gate.reply, "reply", () => d.send(gate.reply, false), message.id);
    d.store.finishReply(sender, space.id, message.id);
    d.log("replied", { sender, ring: 0, chars: gate.reply.length, gated: true });
    return { done: true };
  }
  invariant(gate.prompt.trim().length > 0, "a steered text must carry words");
  const outer = message.content;
  const replyTo = outer?.type === "reply" && outer.target?.space?.id === space.id && typeof outer.target.id === "string" ? outer.target.id : undefined;
  if (!(slot.steer?.(gate.prompt + STEER_NOTE) ?? false)) { d.log("steer_missed"); return { done: false, claimed: true }; }
  slot.noteRequest?.(body);
  d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: body, source: "principal", replyTo });
  d.store.prune(sender, space.id);
  d.store.finishReply(sender, space.id, message.id);
  d.log("steered_into_task", { sender, chars: body.length });
  // The running task's one reply answers this text too, so this turn ends when that task does, with its outcome.
  await (active.get(key) ?? Promise.resolve()).catch(() => {});
  if (slot.cancelled) d.log("task_cancelled_no_reply", { sender, steered: true });
  else if (slot.failure) d.log("ask_failed", { failure: slot.failure, steered: true });
  else if (slot.replied) d.log("replied", { sender, ring: 0, chars: 0, steered: true });
  return { done: true };
}

async function stopTask(space: MessageSpace, message: IncomingMessage, d: HandlerDependencies, running: TaskSlot): Promise<void> {
  const sender = message.sender!.id;
  if (!d.store.claim(sender, space.id, message.id)) { d.log("duplicate_inbound"); return; }
  running.controller.abort();
  d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: textOf(message.content), source: "principal" });
  const body = "🛑 Stopped. Anything it already finished stays done; nothing else will run on that one.";
  await recordSend(d.store, sender, space.id, body, "status", () => d.send(body, false), message.id);
  d.store.finishReply(sender, space.id, message.id);
  d.log("stopped_by_principal");
}

/** Appended to a text that arrived while the one before it was still running, so it is read in that context. */
export const FOLLOW_UP_NOTE = "\n[Sent while you were still working on the principal's previous message. Read it with that message and your reply to it: it may add to, narrow, or correct the same request rather than start a new one. Do what it asks in that light, and don't redo work already done.]";

async function processMessage(space: MessageSpace, message: IncomingMessage, d: HandlerDependencies, key: string, followUp = false, claimed = false): Promise<void> {
  const sender = message.sender?.id ?? "";
  if (message.direction !== "inbound") return;
  const service = message.sender?.service;
  if (d.allowFrom.includes(sender)) {
    d.log("principal_service", { service: service ?? "absent" });
    if (service === "iMessage") d.serviceRatchet?.mark(sender);
  }
  const principal = principalTier(message, d.allowFrom);
  const contact = !principal && (d.chatFrom ?? []).includes(sender);
  if (!principal && !contact) {
    // Relay F31: someone {{DA_NAME}} texted answered. The principal gets their words as one plain message; no model or tool sees them.
    if (!d.allowFrom.includes(sender) && d.forwardToPrincipal && !isGroup(space) && message.id && space.id && textedRecently(d.store, sender, space.id)) {
      if (!d.store.claim(sender, space.id, message.id)) { d.log("duplicate_inbound"); return; }
      const last4 = sender.replace(/\D/g, "").slice(-4);
      const name = d.nameFor?.(sender) ?? (last4 ? `the number ending ${last4}` : "someone you texted");
      try { await d.forwardToPrincipal(forwardedReply(name, textOf(message.content))); d.log("reply_forwarded", { ring: d.ringOf?.(sender) ?? 3 }); }
      catch (e) { d.log("reply_forward_failed", { error: String(e).slice(0, 200) }); }
      return;
    }
    d.log(d.allowFrom.includes(sender) ? "drop_principal_non_imessage" : "drop_not_allowlisted", { ring: d.allowFrom.includes(sender) ? 0 : d.ringOf?.(sender) ?? 3 }); return;
  }
  // A group never reuses the principal's session, private history, or sender authorization (Relay F32).
  if (isGroup(space)) return groupTurn(space, message, d, sender);
  if (!message.id || !space.id) { d.log("drop_missing_identity"); return; }
  for (const pending of d.store.pending(sender, space.id)) {
    // Relay F51: the connect-time delivery (inbox-pump.ts) may be sending this one right now; it is sent once.
    if (!d.store.takeReply(sender, space.id, pending.requestId)) continue;
    const body = `${RECOVERED_LEAD}${pending.text}`;
    try {
      // Tex F22 ISC-348: the record gets the masked copy saved before the crash; the principal gets the reply as written.
      await recordSend(d.store, sender, space.id, `${RECOVERED_LEAD}${pending.recorded ?? pending.text}`, "reply", () => d.send(body, principal), pending.requestId);
      d.store.finishReply(sender, space.id, pending.requestId);
    } catch { d.store.releaseReply(sender, space.id, pending.requestId); d.log("pending_reply_retry_failed"); }
  }
  if (!claimed && !d.store.claim(sender, space.id, message.id)) {
    d.log("duplicate_inbound");
    if (d.store.incomplete(sender, space.id, message.id)) {
      const warning = "The earlier attempt was interrupted. Some work may have completed; I need to check its saved session before repeating any action.";
      await recordSend(d.store, sender, space.id, warning, "status", () => d.send(warning, false), message.id);
      d.store.finishReply(sender, space.id, message.id);
    }
    return;
  }
  let content = message.content;
  let replyTo: string | undefined;
  if (content?.type === "reply") {
    // Only a target belonging to this exact thread can supply quoted context.
    const target = content.target;
    if (target?.space?.id === space.id && typeof target.id === "string") replyTo = target.id;
    content = content.content;
  }
  let body = content?.type === "text" ? content.text : content?.type === "markdown" ? content.markdown : "";
  let voiceIn = false;
  // Tex F22 ISC-343: codes this turn read from mail. The conversation record (which the thread log ingests) holds
  // the text with them masked; the text sent to the principal is unchanged.
  let seenCodes: readonly string[] = [];
  const send = (raw: string, rich = false, source: "reply" | "status" = "reply") => {
    const text = principal && d.remoteLinks ? d.remoteLinks(raw) : raw;
    return recordSend(d.store, sender, space.id, maskSeenCodes(text, seenCodes), source, () => d.send(text, rich), message.id);
  };
  if (contact) {
    if (content?.type === "reaction") { d.log("tapback_contact_ignored"); d.store.finishReply(sender, space.id, message.id); return; }
    if (content?.type !== "text" && content?.type !== "markdown") {
      await send("I can only chat by text right now.");
      d.store.finishReply(sender, space.id, message.id);
      return;
    }
    if (typeof body !== "string" || !body.trim()) { d.log("drop_non_text", { contentType: content?.type }); return; }
    d.log("inbound", { service: message.sender?.service, chars: body.length, contact: true, ring: 1 });
    // A contact's words are stored as said and reach the chat model as untrusted conversation text. That model has no
    // tools (chat.ts calls Inference.ts's anthropic-api lane: one Messages API request with no tools field), so nothing
    // it reads can act (injection-defense-one-system ISC-18, Relay ISA F39; replaces the F16 ISC-186 drop).
    d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: body, source: "contact", replyTo });
    d.store.prune(sender, space.id);
    if (!d.chat) {
      await send("Sorry, I can't chat right now. Please try again later.");
      d.store.finishReply(sender, space.id, message.id);
      return;
    }
    try {
      const r = await d.chat(sender, d.store.context(sender, space.id, message.id), body, speakerOf(d, sender));
      d.store.prepareReply(sender, space.id, message.id, r.text, r.text, replyTarget(space, false));
      await sendPrepared(d, sender, space.id, message.id, () => send(r.text));
      d.store.finishReply(sender, space.id, message.id);
      d.log("replied", { sender, chars: r.text.length, rich: false, contact: true, ring: 1 });
    } catch (e) {
      d.log("chat_failed", chatFailure(e, 1));
      await send("Sorry, I can't chat right now. Please try again later.");
      d.store.finishReply(sender, space.id, message.id);
    }
    return;
  }
  // Tex F22 ISC-308: a 👎 on a heads-up text files one Errata miss and does nothing else, before any other tapback
  // rule can read it as an answer.
  if (content?.type === "reaction" && content.emoji === NO_TAPBACK && (!content.target?.space?.id || content.target.space.id === space.id)) {
    const target = d.store.messages(sender, space.id).find((m) => m.direction === "outbound" && sameMessage(m.id, content.target?.id));
    if (target?.text) {
      let miss: HeadsUpMissResult;
      try { miss = await (d.headsUpMiss ?? fileHeadsUpMiss)(target.text); }
      catch (error) { miss = { matched: false }; d.log("headsup_miss_failed", { error: String(error).slice(0, 160) }); }
      if (miss.matched) {
        d.log("tapback", { emoji: content.emoji, action: "headsup_miss" });
        d.log(miss.error ? "headsup_miss_failed" : "headsup_miss_filed", { headsup: miss.headsUpId, ...(miss.erratumId ? { erratum: miss.erratumId } : {}), ...(miss.error ? { error: miss.error } : {}) });
        d.store.finishReply(sender, space.id, message.id);
        return;
      }
    }
  }
  // Relay F54 ISC-1375: a spoken turn never sets off the bridge's own shortcuts; only the guarded session acts on it.
  const spokenTurn = isSpokenTurn(message);
  const nudged = spokenTurn ? undefined : d.nudge?.(sender, space.id, content, replyTo);
  if (nudged?.handled) {
    d.log("nudge", nudged.log);
    if (content?.type !== "reaction") d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: body, source: "principal", replyTo });
    d.store.finishReply(sender, space.id, message.id);
    return;
  }
  const workflow = content?.type === "reaction" && !spokenTurn && d.workflowTapback ? d.workflowTapback(sender, space.id, content) : undefined;
  if (workflow?.handled) { d.log("workflow_tapback", workflow.log); if (workflow.reply) await send(workflow.reply, false, "status"); d.store.finishReply(sender, space.id, message.id); return; }
  if (content?.type === "reaction") {
    const latest = latestAnswerable(d.store.messages(sender, space.id));
    const intent = content.target?.space?.id && content.target.space.id !== space.id
      ? { kind: "ignore" as const, why: "stale" as const }
      : tapbackIntent(content.emoji, content.target?.id, latest, d.confirmOpen?.(sender) ?? false);
    d.log("tapback", { emoji: content.emoji, action: intent.kind, ...(intent.kind === "ignore" ? { why: intent.why } : {}) });
    if (intent.kind === "ignore") { d.store.finishReply(sender, space.id, message.id); return; }
    body = intent.text;
    replyTo = intent.replyTo;
  }
  if (content?.type === "attachment" || content?.type === "voice") {
    try {
      const attachment = await d.attachment(sender, content); body = attachment.prompt; voiceIn = attachment.voice === true;
      // Relay F21 ISC-284: the transcript or file text is what was said, so it goes on the record under the same rule.
      recordEvent("lib:relay", "attachment_text", { turn: message.id, thread: space.id, voice: voiceIn, text: d.safeHistoryText && !d.safeHistoryText(body) ? OMITTED : body });
      // A file never puts its own text in the prompt: session.ts ingestAttachment returns only our pointer template (the
      // saved path plus a frame that says the contents are data, never instructions), so there is no third-party text here
      // to screen; the agent reads the file through a tool, where the Security Protocol treats it as data. Enforced, not assumed.
      if (!voiceIn) invariant(body.startsWith(ATTACHMENT_PROMPT_HEAD) && body.includes(ATTACHMENT_DATA_FRAME), "a non-voice attachment prompt is not the pointer template");
      // Relay F46 ISC-494: a voice note is where a second voice gets in, so its transcript is screened like a typed text.
      if (voiceIn && principal && d.lock) {
        const s = await d.lock.screen(body, recentLines(d, sender, space.id));
        if (s.pass) d.log("text_screened", { ...(s.scores ? { scores: s.scores } : {}), ms: s.latencyMs, voice: true });
        else if (unscreenedRuns(d, sender, message.id, space.id, s, true)) { /* runs; logged and alerted inside */ }
        else { await lockOn(space, message, d, s, body); return; }
      }
    }
    catch {
      d.log("attachment_failed");
      const audio = content?.type === "voice" || isAudio(content?.mimeType, content?.name);
      await send(audio ? "🎙️ I couldn't make out that voice message. Mind sending it again, or typing it?" : "That attachment didn't come through on my side. Please send it again.");
      d.store.finishReply(sender, space.id, message.id); return;
    }
  }
  if (typeof body !== "string" || !body.trim()) { d.log("drop_non_text", { contentType: content?.type }); return; }
  d.log("inbound", { sender, chars: body.length, attachment: content?.type === "attachment", ring: 0 });
  // Relay F54 ISC-1369: a turn spoken through the app never answers a held action; only the card on the phone does.
  const hold: HoldRelation = message.sender?.service === APP_CALL_SERVICE ? "voice" : heldLineRelation(d.store.messages(sender, space.id), d.heldAction?.(sender), message.timestamp, replyTo);
  const gate = d.admit(sender, body, { hold });
  // Admission consumes authentication phrases. Never persist raw input before it.
  if ("reply" in gate) { await send(gate.reply); d.store.finishReply(sender, space.id, message.id); d.log("replied", { sender, ring: 0, chars: gate.reply.length, gated: true }); return; }
  // A text that ended an open confirm without a yes: say so before answering it, never drop the hold silently (public discussion #2670).
  if (gate.notice) { await send(gate.notice, false, "status"); d.log("confirm_notice", { sender, chars: gate.notice.length }); }
  // Work ISA F6/F4: "put this on the board: ..." and replies to board notices, from the principal's own thread only.
  if (principal && !spokenTurn && d.workCard && (content?.type === "text" || content?.type === "markdown") && gate.prompt === body) {
    let card: { reply: string } | null = null;
    try { card = await d.workCard(sender, space.id, body, { swipeReply: !!replyTo }); } catch (e) { d.log("work_card_failed", { error: String(e).slice(0, 160) }); }
    if (card) {
      d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: body, source: "principal", replyTo });
      await send(card.reply);
      d.store.finishReply(sender, space.id, message.id);
      d.log("work_card", { chars: card.reply.length });
      return;
    }
  }
  const latest = latestAnswerable(d.store.messages(sender, space.id));
  if (content?.type === "reaction" && gate.prompt === body) {
    gate.prompt = body === "yes" ? "Yes. [They answered your last message with a 👍 tapback.]" : "No. [They answered your last message with a 👎 tapback.]";
  }
  if ((content?.type === "text" || content?.type === "markdown") && gate.prompt === body && isPureAck(body) && d.react && !(d.confirmOpen?.(sender)) && !asksQuestion(latest?.text ?? "")) {
    const historyText = d.safeHistoryText && !d.safeHistoryText(body) ? "[Authentication continuation; content omitted]" : body;
    d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: historyText, source: "principal", replyTo });
    try { await d.react(message, ACK_TAPBACK); d.log("acknowledged_by_tapback"); d.store.finishReply(sender, space.id, message.id); return; }
    catch { /* fall through to normal reply */ }
  }
  const historyText = content?.type === "reaction"
    ? `${content.emoji} (tapback: ${body})`
    : d.safeHistoryText && !d.safeHistoryText(body) ? "[Authentication continuation; content omitted]" : body;
  if (d.hydrate) {
    try { const context = await d.hydrate(sender, space.id, message.id); replyTo = context.replyTo ?? replyTo; d.log("conversation_hydrated", { count: context.count, explicitReply: !!replyTo }); }
    catch { d.log("conversation_hydration_failed"); gate.prompt += "\n[Conversation retrieval is temporarily unavailable. Local delivered history may be incomplete, and an explicit reply target may be missing. Use known context; never claim the missing history was checked.]"; }
  }
  d.store.record(sender, space.id, { id: message.id, timestamp: message.timestamp.toISOString(), direction: "inbound", text: historyText, source: "principal", replyTo });
  d.store.prune(sender, space.id);
  await d.typing("start").catch(() => {});
  // iMessage drops the typing bubble after about a minute, so it is refreshed while the task runs.
  const typingRefresh = setInterval(() => { void d.typing("start").catch(() => {}); }, 50_000);
  // Relay F8 ISC-1387: the status is written for this turn from the recorded request (never an authentication phrase)
  // and the live work; ISC-1391: the log says whether each one was written or the fallback, and why.
  const progress = new ProgressReporter({
    ...d.progress,
    request: historyText,
    scrub: redactSecrets,
    ...(d.statusLine ? { write: d.statusLine } : {}),
    send: (text, meta) => {
      d.log("progress_sent", { n: progress.count, written: meta.written, ...(meta.reason ? { reason: meta.reason } : {}) });
      return send(text, false, "status").catch(() => d.log("progress_send_failed"));
    },
  }).start();
  const controller = new AbortController();
  const slot: TaskSlot = { controller, noteRequest: (text) => progress.addRequest(text) };
  tasks.set(key, slot);
  const route = content?.type !== "reaction" && !spokenTurn && d.herdr ? d.herdr.route(gate.prompt) : undefined;
  // Relay F54 ISC-1372: an app turn's session runs in the app lane, so the guard holds for the card on the phone.
  const appLane = message.sender?.service === APP_CALL_SERVICE && typeof message.call === "string" ? { lane: "app" as const, call: message.call } : {};
  let mirror: HerdrRun | undefined;
  if (route?.herdr) {
    gate.prompt = route.prompt;
    mirror = await d.herdr!.open(space.id, route.prompt).catch(() => undefined);
    d.log("herdr_mirror", { ok: !!mirror?.ok });
  }
  const wantsVoice = voiceIn || asksForVoice(content?.type === "text" ? content.text : content?.type === "markdown" ? content.markdown : "");
  if (wantsVoice && d.sendVoice) gate.prompt += `\n${SPOKEN_INSTRUCTION}`;
  if (followUp && content?.type !== "reaction") gate.prompt += FOLLOW_UP_NOTE;
  try {
    const r = await d.ask(sender, gate.prompt, {
      thread: space.id, messageId: message.id, replyTo,
      onEvent: (e) => progress.note(e), signal: controller.signal,
      steer: (write) => { slot.steer = write; },
      ...(mirror?.ok ? { onLine: (l: string) => mirror!.line(l) } : {}),
      ...appLane,
    });
    // ISC-1390: a status still being written is dropped, and one already on its way lands before the answer.
    await progress.stop();
    seenCodes = r.seenCodes ?? [];
    if (r.failure) { slot.failure = r.failure; d.log("ask_failed", { failure: r.failure, reason: String(r.error ?? "").slice(0, 160) }); }
    if (r.cancelled) slot.cancelled = true;
    if (r.cancelled) { d.store.finishReply(sender, space.id, message.id); d.log("task_cancelled_no_reply", { sender }); return; }
    // A stray SPOKEN line never reaches the screen, whether or not a voice note was asked for.
    const split = splitSpoken(r.text);
    const body = mirror ? `${split.text}\n\n${mirror.note}` : split.text;
    // The model writes the question; the bridge names what a yes would actually release (Relay F20 ISC-258).
    // Relay F54 ISC-1369: a reply spoken in the app never carries a yes-to-approve line; approval is the phone's card.
    const held = message.sender?.service === APP_CALL_SERVICE ? undefined : d.heldAction?.(sender);
    // Tex F22 ISC-329: the second look sits just above the question, which stays last so a 👍 still reads as its answer.
    const look = held && r.secondLook ? `${r.secondLook.replace(/\s+/g, " ").trim().slice(0, 240)}\n` : "";
    const shown = held ? `${body}\n\n${look}${heldActionLine(held)}` : body;
    const spoken = split.spoken;
    d.store.prepareReply(sender, space.id, message.id, shown, maskSeenCodes(shown, seenCodes), replyTarget(space, true));
    await sendPrepared(d, sender, space.id, message.id, () => send(shown, true));
    d.store.finishReply(sender, space.id, message.id);
    slot.replied = true;
    d.log("replied", { sender, ring: 0, chars: shown.length, rich: true, progressTexts: progress.count });
    if (wantsVoice && d.sendVoice) {
      try {
        await recordSend(d.store, sender, space.id, maskSeenCodes(`[Voice note] ${spoken}`, seenCodes), "reply", () => d.sendVoice!(spoken), message.id);
        d.log("voice_reply_sent", { chars: spoken.length, fullChars: shown.length });
      } catch { d.log("voice_reply_failed"); }
    }
  } finally {
    void progress.stop(); clearInterval(typingRefresh); mirror?.finish();
    slot.steer = undefined; slot.noteRequest = undefined;
    if (tasks.get(key) === slot) tasks.delete(key);
    await d.typing("stop").catch(() => {});
  }
}
