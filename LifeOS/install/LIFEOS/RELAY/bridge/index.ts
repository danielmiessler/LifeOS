#!/usr/bin/env bun
/**
 * The Tex bridge: iMessage in, a full-capability headless DA session (guarded by hooks/TextingGuard.hook.ts), the
 * reply out on the same thread. The session logic lives in session.ts and the per-message flow in handler.ts; this
 * file only connects them to a transport, chosen by `transport` in the bridge config:
 *
 *   linq    Linq webhooks → the lifeos-tex Worker's inbox → this process over one WebSocket (inbox-link.ts);
 *           replies through Linq's REST API (linq.ts). Relay ISA F28.
 *   photon  (default until F28's cutover) Photon Spectrum's gRPC stream through spectrum-ts. ISC-9 guard: refuses
 *           the production project while Hermes' photon plugin is still enabled (single-consumer rule).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Spectrum, markdown, text, typing } from "spectrum-ts";
import { imessage } from "spectrum-ts/providers/imessage";
import * as textLock from "./textlock.ts";
const textLockArmed = await textLock.armed();
import { admit, askDA, confirmIsOpen, forgetSession, heldDisplay, ingestAttachment, invariant, loadConfig, loadEnv, log, pinnedAllowFrom, safeHistoryText, serviceRatchet, STATE, CONFIG } from "./session.ts";
import type { IncomingMessage, MessageSpace } from "./handler.ts";
import { auditFact, LinqClient, linqVoiceClient, mapEvent, placeReaction, threadIdFor } from "./linq.ts";
import { InboxLink } from "./inbox-link.ts";
import { deliverPendingReplies, InboxPump, restartWhenIdle, KeepEvent } from "./inbox-pump.ts";
import { bridgeToken } from "../worker/deploy.ts";
import { callEnded, callPointer, callTurn, openHolds, talkConfirm, writeCardAnswer } from "./call-turns.ts";
import { buildTalkPack, LIFEOS_ROOT, talkPackSources, talkStarted } from "./talk-pack.ts";
/** Relay F55 ISC-1382: how long after something happens the picture is rebuilt, and how often it is rebuilt anyway. */
const PACK_SETTLE_MS = 4_000;
const PACK_EVERY_MS = 5 * 60_000;
import { existingRecord, newRecord, savedText, seedConversation, writeRecord } from "./call-record.ts";
import { principalTimezone } from "../../TOOLS/lib/Timezone.ts";
import { countBridges, HEALTH_PROMPT, HEALTH_SENDER, startHealthCheck, writeHealthEvent } from "./health.ts";
import { synthesizeSpeech } from "./voice.ts";
import { remoteLinks } from "./remote-links.ts";
import { CONVERSATIONS, ConversationStore } from "./conversation.ts";
import { syncContactChannels } from "./contacts-sync.ts";
import { APP_CALL_SERVICE, GROUP_SENDER, handleMessage, invalidateGroupContext } from "./handler.ts";
import { closeLostTurns, followGuardLog, useWorkerSinks } from "./record.ts";
import { routeWorkflowTapback, spawnResume } from "./workflow-tapback.ts";
import { routeNudge, runNudge } from "./nudge.ts";
import { chatReply, groupChatReply, namesDA } from "./chat.ts";
import { identify } from "./identity.ts";
import { loadValidRings, ringOfHandle } from "../../RINGS/policy.ts";
import { loadRecords } from "../../PEOPLE/query.ts";

/** Relay F34 ISC-420: a sender's Security Rings ring for the record; any failure is Ring 3. */
function ringOfSender(handle: string): number {
  try { return ringOfHandle(handle, loadValidRings(), loadRecords()); } catch { return 3; }
}
import { hydrateConversation, providerClient } from "./provider-context.ts";
import { remoteClient, sendNativeVoice } from "./voice-send.ts";
import { HerdrMirror } from "./herdr.ts";
import { PrincipalThread, PrincipalThreadHandle, THREAD_ROOT, resolvePrincipalThread } from "./thread.ts";
import { inferenceSummarizer } from "./compactor.ts";
import { statusWriter } from "./status-line.ts";
import { exitWhenOrphaned } from "./orphan.ts";
import { relaySend } from "./send.ts";
import { applyCallFact, callKey } from "./call-active.ts";
import { InvariantViolation } from "../../TOOLS/Invariant.ts";
import { workCardTurn } from "./work-card.ts";
import { openContext as openWorkContext } from "../../WORK/lib/work.ts";
import { OriginStore as WorkOriginStore } from "../../WORK/Notify.ts";

/** Relay F31: the principal's own number, where a reply from someone {{DA_NAME}} texted is forwarded. */
function ownNumber(): string | undefined { return cfg.allowFrom.find(n => /^\+\d{8,15}$/.test(n)); }
/** Relay F31 / ISC-423: the People name for any handle (phone in any format, email, thread id); unresolved is undefined. */
const nameFor = (sender: string): string | undefined => identify(sender)?.name;

const cfg = loadConfig();
try { log("contacts_synced", syncContactChannels({ configPath: CONFIG })); }
catch (error) { log("contacts_sync_failed", { error: error instanceof Error ? error.message : "Contact sync failed" }); }
const transport: "linq" | "photon" = (cfg as { transport?: string }).transport === "linq" ? "linq" : "photon";
if (transport === "photon") invariant(cfg.projectId && cfg.projectSecret, "PHOTON_PROJECT_ID / PHOTON_PROJECT_SECRET missing from ~/.claude/.env");

if (transport === "photon" && cfg.projectId === cfg.prodProjectId) {
  const hermesCfg = join(homedir(), ".hermes/config.yaml");
  if (existsSync(hermesCfg)) {
    const yaml = readFileSync(hermesCfg, "utf8");
    const enabledBlock = yaml.split(/^plugins:/m)[1] ?? "";
    if (/^\s*-\s*platforms\/photon\s*$/m.test(enabledBlock.split(/^\s*disabled:/m)[0] ?? "")) {
      log("refuse_start", { reason: "production project while Hermes photon plugin enabled" });
      process.exit(1);
    }
  }
}

mkdirSync(STATE, { recursive: true });
log("bridge_starting", { transport, ...(transport === "photon" ? { projectId: cfg.projectId.slice(0, 8) } : {}), pid: process.pid, tools: "full", guard: "TextingGuard", allowFromCount: cfg.allowFrom.length, chatFromCount: cfg.chatFrom.length, countersign: !!cfg.countersignSha256, textLock: textLockArmed.ok, ...(textLockArmed.why ? { textLockOff: textLockArmed.why } : {}), tap: !!cfg.approve?.enabled, allowFromPin: pinnedAllowFrom().state });
// Relay F25: a restart that kills RelayHost must not leave this bridge running beside the new one.
exitWhenOrphaned(log);

// Relay F21: Replay writes run on a worker thread (ISC-282); texts cut off by the last stop get their outcome
// (ISC-283); guard decisions reach Replay through the bridge, since the guard hook imports only its core (ISC-270).
useWorkerSinks();
closeLostTurns();
followGuardLog();
setInterval(() => { followGuardLog(); }, 5_000).unref();

// Tex F19 (ISC-244): every record the bridge writes reaches the principal thread when it is written. The hook is
// called only after both are set up below, and principalMemory.recorded never throws into a send.
const conversations: ConversationStore = new ConversationStore(CONVERSATIONS, (sender, thread, message) => principalMemory.recorded(conversations, sender, thread, message));
const herdr = process.env.LIFEOS_HERDR_MIRROR === "1" ? new HerdrMirror({ stateDir: STATE }) : undefined;
// Tex F18: the bridge is the thread's single writer. It takes the lock now and runs the Haiku compactor queue
// in-process; if the Thread CLI holds the lock (a backfill), texts fall back to the delivered-history block until it exits.
const principal = resolvePrincipalThread(cfg.ownChannels.numbers, conversations);
const principalMemory = new PrincipalThreadHandle(
  principal,
  dir => PrincipalThread.open({ dir, summarizer: inferenceSummarizer(), onError: error => log("thread_compaction_failed", { error: String(error).slice(0, 200) }) }),
  (event, data) => log(event, data ?? {}),
  THREAD_ROOT,
  // The bridge resolves the thread once, here; the marker lets the memory reviewer read this same log (ISC-246).
  { writeActiveMarker: true },
);
if (principal) {
  principalMemory.forTurn(principal.sender, principal.thread);
  // Catch up on startup (ISC-249): records written while the bridge was down or on older code reach the thread now,
  // not at the next text.
  const swept = principalMemory.sweep(conversations);
  log("thread_startup_sweep", swept);
} else log("thread_unavailable", { reason: "ownChannels.numbers must name exactly one line" });
process.on("exit", () => principalMemory.close());
const ratchet = serviceRatchet();
// Relay F26: one real turn through this process's own spawn path, two minutes after start and then hourly.
// Relay F38: the Linq transport adds an authenticated read to each check and fails health on the first refused call.
let linqAuth: (() => Promise<{ ok: true } | { ok: false; status: number; error?: string }>) | undefined;
const health = startHealthCheck({
  ask: () => { forgetSession(HEALTH_SENDER); return askDA(HEALTH_SENDER, HEALTH_PROMPT, cfg); },
  auth: () => linqAuth ? linqAuth() : Promise.resolve({ ok: true as const }),
  bridges: countBridges, emit: writeHealthEvent, log,
});

/** What a transport does for one inbound message; everything else the handler needs is the same on every transport. */
interface TransportOps {
  send: (body: string, rich: boolean) => Promise<{ id: string; timestamp?: Date } | undefined>;
  typing: (state: "start" | "stop") => Promise<unknown>;
  react: (m: IncomingMessage, emoji: string) => Promise<unknown>;
  ack: (m: IncomingMessage) => Promise<undefined>;
  sendVoice: (body: string) => Promise<{ id: string; timestamp?: Date } | undefined>;
  hydrate?: (sender: string, thread: string, messageId: string) => Promise<{ replyTo?: string; count: number }>;
  /** Relay F32: a group's active members, read live for every group text so a newly added stranger is seen at once. */
  groupMembers?: () => Promise<string[]>;
}

// Never await a task here: the loop must keep receiving so a follow-up, a "stop", or a second
// thread is seen while a long task runs (F8 ISC-77). handleMessage serializes per thread itself. The returned promise
// settles when the turn does and never rejects; the Linq inbox acks its event then (Relay F51 ISC-528).
/** Relay F55 ISC-1382: set once the inbox link exists; asks for the app's picture to be rebuilt after anything that
 *  changes what {{DA_NAME}} knows (a text answered, a conversation ended, work done). */
const packHooks = { refresh: (_why: string): void => {} };

/** Relay F8 ISC-1387: one status writer for every turn; each call is its own short model call. */
const textStatusWriter = statusWriter();

function dispatch(space: MessageSpace, message: IncomingMessage, ops: TransportOps): Promise<void> {
  return handleDispatch(space, message, ops).finally(() => packHooks.refresh("turn"));
}

function handleDispatch(space: MessageSpace, message: IncomingMessage, ops: TransportOps): Promise<void> {
  return handleMessage(space, message, {
      store: conversations, allowFrom: cfg.allowFrom, chatFrom: cfg.chatFrom,
      admit: (sender, body, opts) => admit(sender, body, cfg, Date.now(), space.id, opts),
      ask: (sender, prompt, context) => askDA(sender, prompt, cfg, { ...context, memory: principalMemory.forTurn(sender, context.thread) }),
      chat: (_sender, history, body, who) => chatReply(who, history, body),
      groupChat: (history, body, people) => groupChatReply(history, body, people),
      identify,
      namesDA,
      ringOf: ringOfSender,
      ...(ops.groupMembers ? { groupMembers: ops.groupMembers } : {}),
      herdr,
      attachment: ingestAttachment,
      confirmOpen: sender => confirmIsOpen(sender, cfg),
      serviceRatchet: ratchet,
      heldAction: sender => heldDisplay(sender, cfg),
      safeHistoryText: body => safeHistoryText(body, cfg) && !textLock.passphraseIn(body, textLock.loadPassphrase()),
      // Relay F46: the text line locks on a screened injection, gibberish or second voice; the call passphrase reopens it.
      ...(textLockArmed.ok ? { lock: {
        locked: sender => textLock.isLocked(sender),
        silent: sender => !!textLock.lockState(sender).silent,
        isPassphrase: text => textLock.passphraseIn(text, textLock.loadPassphrase()),
        attempt: (sender, text) => textLock.attempt(sender, text, textLock.loadPassphrase()),
        screen: (text, recent) => textLock.screen(text, recent),
        lockNow: (sender, reason) => textLock.lockNow(sender, reason),
        inGrace: sender => textLock.inGrace(sender),
        // ISC-498.1: "run" lets a text through when the screen is out for a reason the text cannot cause; absent, it locks.
        outageRuns: (cfg as { screenOutage?: unknown }).screenOutage === "run",
      } } : {}),
      sweep: () => { principalMemory.sweep(conversations); },
      // Relay F8 ISC-1387: a long turn's status is written from his request and the live work.
      statusLine: textStatusWriter,
      // Work ISA F6/F4: board asks and replies to board notices (the handler gates this to the principal's own thread).
      workCard: (_sender, thread, text, o) => workCardTurn({ ctx: openWorkContext(), origins: new WorkOriginStore() }, { thread, text, swipeReply: o.swipeReply }),
      workflowTapback: (sender, thread, content) => routeWorkflowTapback(sender, thread, content, conversations, { resume: runId => spawnResume(runId, log) }),
      // Vigil ISA F28: the nudge runs beside the thread (it waits up to 5 minutes for the pane to answer) and texts its own result.
      nudge: (sender, thread, content, replyTo) => {
        const r = routeNudge(sender, thread, content, replyTo, conversations);
        if (!r.handled) return { handled: false };
        void runNudge(r.row, { log, notify: async (text) => {
          const to = ownNumber();
          if (!to) throw new Error("no own number to report the nudge to");
          const sent = await relaySend({ to, body: text, origin: "nudge" });
          if (!sent.ok) throw new Error(sent.message.slice(0, 200));
        } });
        return { handled: true, log: r.log };
      },
      ...(ops.hydrate ? { hydrate: ops.hydrate } : {}),
      send: ops.send,
      remoteLinks,
      typing: ops.typing, log,
      react: ops.react,
      sendVoice: ops.sendVoice,
      ack: ops.ack,
      nameFor,
      forwardToPrincipal: async (body) => {
        const to = ownNumber();
        if (!to) throw new Error("no own number to forward to");
        const r = await relaySend({ to, body, origin: "relay-reply" });
        if (!r.ok) throw new Error(r.message.slice(0, 200));
      },
  }).catch(e => log("task_error", { error: String(e).slice(0, 500) }));
}

if (transport === "linq") {
  // Relay F28. The inbox URL lives in the 0600 bridge config, the Linq API key in .env, and the bridge token in the
  // login Keychain, where the Worker's deploy script minted it.
  const env = loadEnv();
  const linqCfg = (cfg as { linq?: { inboxUrl?: string } }).linq ?? {};
  const token = bridgeToken();
  invariant(!!env.LINQ_API_KEY, "LINQ_API_KEY missing from ~/.claude/.env");
  invariant(!!token, "the Tex bridge token is missing from the Keychain (bun LIFEOS/RELAY/worker/deploy.ts secrets)");
  invariant(typeof linqCfg.inboxUrl === "string" && /^wss:\/\//.test(linqCfg.inboxUrl), "linq.inboxUrl must be the Worker's wss:// /bridge URL");
  const linq = new LinqClient({
    apiKey: env.LINQ_API_KEY,
    onAuthError: (status, where) => { log("linq_auth_refused", { status, where }); void health.fail(`the send key was refused (Linq ${status} on ${where})`); },
  });
  linqAuth = () => linq.authCheck();
  // Relay F51 ISC-530: each connect sends the replies a failed send or a dead process left in `.pending`.
  const link = new InboxLink({
    url: linqCfg.inboxUrl, token, log,
    onConnected: () => {
      // Legacy pending group replies have no verified recipient roster for replay.
      for (const p of conversations.pendingReplies().replies) {
        if (p.sender === GROUP_SENDER) conversations.finishReply(p.sender, p.thread, p.requestId);
      }
      void deliverPendingReplies(conversations, (chat, body, rich) => linq.sendText(chat, body, undefined, rich), log);
      // F55 ISC-1382: the Worker may hold an old picture; it gets a fresh one at every connect.
      lastPack = "";
      packHooks.refresh("connected");
    },
  }).start();
  // Relay F55 ISC-1382: the app's picture is kept current without waiting for a conversation to start. It is rebuilt a
  // few seconds after anything happens and every few minutes regardless, and sent only when it changed, so the
  // Worker's cached prompt stays warm. One build runs at a time; a request during one runs once more after it.
  let lastPack = "", building = false, again = false, soon: ReturnType<typeof setTimeout> | undefined;
  async function rebuildPack(why: string): Promise<void> {
    if (building) { again = true; return; }
    building = true;
    try {
      const tz = principalTimezone();
      const p = await buildTalkPack(talkPackSources(LIFEOS_ROOT, tz), new Date(), tz);
      if (p.text === lastPack) return;
      if (link.send({ type: "talk_pack", text: p.text, at: p.at, tz: p.tz })) {
        lastPack = p.text;
        log("talk_pack_pushed", { why, chars: p.text.length, missing: p.missing, kept: p.kept });
      }
    } catch (e) { log("talk_pack_failed", { why, error: String(e).slice(0, 200) }); }
    finally { building = false; if (again) { again = false; packHooks.refresh("again"); } }
  }
  packHooks.refresh = (why) => { if (soon) clearTimeout(soon); soon = setTimeout(() => { soon = undefined; void rebuildPack(why); }, PACK_SETTLE_MS); };
  setInterval(() => { void rebuildPack("interval"); }, PACK_EVERY_MS).unref();
  const principalNumber = cfg.ownChannels.numbers[0] ?? "";
  // Relay F51 ISC-528/529: an event is acked when every turn it started has settled, and a replay of one still
  // running starts nothing.
  /** Relay F54 ISC-1368: sends each hold the guard opens for this conversation to the phone, and clears it once the
   *  guard stops waiting; the returned stop clears whatever is still up when the turn settles. */
  function relayHolds(callId: string): () => void {
    const sent = new Set<string>();
    const tick = () => {
      const open = openHolds(STATE, callId);
      for (const h of open) {
        if (sent.has(h.hold)) continue;
        if (link.send({ type: "talk_confirm", call_id: callId, hold: h.hold, title: h.title, text: h.text, expires_at: h.expires_at })) { sent.add(h.hold); log("talk_confirm_sent", { call: callId }); }
      }
      for (const hold of [...sent]) if (!open.some((h) => h.hold === hold)) { link.send({ type: "talk_confirm_clear", call_id: callId, hold }); sent.delete(hold); }
    };
    const timer = setInterval(tick, 250);
    return () => { clearInterval(timer); for (const hold of sent) link.send({ type: "talk_confirm_clear", call_id: callId, hold }); sent.clear(); };
  }
  const pump = new InboxPump({ link, log, handle: (event) => {
    const turns: Promise<unknown>[] = [];
    try {
      // Relay F29: a request spoken on a call runs like a text on {{PRINCIPAL_NAME}}'s thread; its answer goes back to the call.
      // Only the Worker's own call session emits call events: a Twilio-signed call from a listed number, after the spoken
      // passphrase (worker/src/index.ts handoff). A Linq webhook never carries one (worker/src/classify.ts keeps only
      // message, reaction and delivery facts), and this socket opens only with the bridge token. call-origin.test.ts.
      const turn = callTurn(event, principalNumber);
      // Relay F54 ISC-1368: while an app turn runs, each hold its guard opens goes to the phone as a card, and comes
      // down when the guard stops waiting (answered, declined or run out).
      const relay = turn && turn.message.sender?.service === APP_CALL_SERVICE ? relayHolds(turn.callId) : undefined;
      if (turn) {
        turns.push((dispatch(turn.space, turn.message, {
          send: async (body) => {
            if (!link.send({ type: "call_result", call_id: turn.callId, text: body })) throw new Error("inbox not connected");
            return { id: `call-${crypto.randomUUID()}`, timestamp: new Date() };
          },
          typing: async () => undefined,
          react: async () => undefined,
          ack: async () => undefined,
          sendVoice: async () => undefined,
        })).finally(() => relay?.()));
      }
      // Relay F54 ISC-1368: his answer on the phone goes to the guard waiting on that hold, which checks it itself.
      const answer = talkConfirm(event);
      if (answer) log("talk_confirm_answer", { call: answer.call, decision: answer.decision, outcome: writeCardAnswer(STATE, answer) });
      const ended = callEnded(event, principalNumber);
      // A finished call that cannot be read as one here (no own number configured, say) still carries its only
      // transcript: it is kept for a bridge that can read it, never acked away.
      if (!ended && event.event_type === "call.ended" && typeof event.data?.transcript === "string" && event.data.transcript.trim()) {
        log("call_record_failed", { error: "the call's end could not be read as a call" });
        turns.push(Promise.reject(new KeepEvent("the call's end could not be read")));
        return turns;
      }
      // F54: an app conversation in which he never spoke (a double tap by accident) is not kept as a conversation.
      if (ended && ended.turns === 0) log("call_record_skipped", { call: ended.callId, why: "he said nothing" });
      else if (ended) {
        // The Worker deletes its copy when this event is acked. Until the record is known to be on disk the event is
        // owed: whatever goes wrong before then, in any step, the event is kept and handed over again (F40, F54 ISC-600).
        let made: ReturnType<typeof newRecord> | undefined;
        try {
          // Relay F33 ISC-414: the words go on the record; the passphrase is already a placeholder in them (call-core.ts).
          log("call_transcript_recorded", { chars: ended.transcript.length, text: ended.transcript });
          // F40: the call is its own conversation. A replayed call.ended finds its record and makes nothing new.
          if (existingRecord(ended.callId)) log("call_record_duplicate", { call: ended.callId });
          else { made = newRecord(ended.callId, ended.transcript, new Date(), principalTimezone()); writeRecord(made); packHooks.refresh("call-ended"); }
        } catch (e) {
          log("call_record_failed", { call: ended.callId, error: String(e).slice(0, 200) });
          turns.push(Promise.reject(new KeepEvent("the call's record was not written")));
          return turns;
        }
        if (made) {
          const rec = made;
        conversations.record(ended.sender, ended.thread, callPointer(event.event_id, rec.when, rec.path));
        principalMemory.sweep(conversations);
        log("call_record_written", { call: ended.callId, file: rec.path });
        // Tracked like a turn, so a restart waits for the call's conversation and its text (ISC-532).
        turns.push(seedConversation(rec)
          .then(async (done) => {
            log("call_conversation_saved", { call: ended.callId, file: done.path, session: done.sessionId, title: done.title });
            packHooks.refresh("call-saved");
            // Relay F54 ISC-583: a conversation in the app is never followed by a text; the phone line's still is (F40).
            if (/^KV[0-9a-f]{32}$/.test(ended.callId)) return;
            const sent = await relaySend({ to: principalNumber, body: savedText(done), md: true, origin: "call-record" });
            if (!sent.ok) log("call_saved_text_failed", { call: ended.callId, message: sent.message.slice(0, 200) });
          })
          .catch((e) => log("call_conversation_failed", { call: ended.callId, file: rec.path, error: String(e).slice(0, 300) })));
        }
      }
      // Relay F54 ISC-580: an app conversation opened; build the picture {{DA_NAME}} holds and send it back. Only sizes are logged.
      const talk = talkStarted(event);
      if (talk) {
        const tz = principalTimezone();
        turns.push(buildTalkPack(talkPackSources(LIFEOS_ROOT, tz), new Date(), tz)
          .then((p) => {
            const sent = link.send({ type: "talk_pack", call_id: talk.callId, text: p.text, at: p.at, tz: p.tz });
            if (sent) lastPack = p.text;
            log(sent ? "talk_pack_sent" : "talk_pack_unsent", { call: talk.callId, chars: p.text.length, missing: p.missing, kept: p.kept });
          })
          .catch((e) => log("talk_pack_failed", { call: talk.callId, error: String(e).slice(0, 200) })));
      }
      const fact = auditFact(event);
      if (fact) log(fact.event, fact.data);
      // F44: while a call is live the desktop voice stays silent, so a closer cannot reach the phone mic as {{PRINCIPAL_NAME}}.
      if (fact) {
        try {
          const hold = applyCallFact(fact.event, fact.data, { createdAt: event.created_at });
          if (hold) log("phone_call_hold", { call: callKey(fact.data.call), hold });
        } catch (e) {
          if (e instanceof InvariantViolation) throw e;
          log("phone_call_hold_failed", { error: String(e).slice(0, 200) });
        }
      }
      if (event.event_type === "participant.added" || event.event_type === "participant.removed") {
        const chatId = event.data?.chat?.id ?? event.data?.chat_id;
        if (typeof chatId === "string" && chatId) invalidateGroupContext(conversations, threadIdFor(chatId, true, ""));
      }
      for (const mapped of mapEvent(event)) turns.push(placeReaction(mapped, (chatId) => linq.isGroupChat(chatId)).then((placed) => {
        // ACH-0835: a tapback lands on its own chat's thread; one whose chat Linq cannot name is dropped.
        if (!placed) { log("reaction_dropped", { reason: "chat kind unknown" }); return; }
        const { space, message } = placed;
        // A caption sent with a photo arrives as a second part (`<id>#1`); Linq tapbacks and receipts go to the message.
        const linqId = message.id.replace(/#\d+$/, "");
        return dispatch(space, message, {
          send: (body, rich) => linq.sendText(space.chatId, body, undefined, rich),
          ...(space.type === "group" ? { groupMembers: () => linq.chatMembers(space.chatId) } : {}),
          typing: state => linq.typing(space.chatId, state),
          react: async (m, emoji) => {
            if (m.id !== message.id) throw new Error("react unavailable");
            await linq.react(linqId, emoji);
          },
          // 👀 + read receipt at receipt (F8 ISC-78), once per message, never per part.
          ack: async (m) => {
            if (m.id !== message.id || message.id !== linqId) return undefined;
            void linq.markRead(space.chatId).catch(() => {});
            await linq.react(linqId, "👀");
            return undefined;
          },
          sendVoice: async (body) => {
            const { buffer } = await synthesizeSpeech(body);
            return sendNativeVoice(linqVoiceClient(linq) as Parameters<typeof sendNativeVoice>[0], space.chatId, buffer);
          },
        });
      }));
    } catch (e) {
      // The turns already started stay tracked, so the event is still acked only when they settle.
      log("loop_error", { error: String(e).slice(0, 500) });
    }
    return turns;
  } });
  // Relay F51 ISC-532: SIGUSR1 stops taking events, lets running turns finish and ack, then exits for launchd.
  restartWhenIdle({
    drain: () => pump.drain(), running: () => pump.running, log,
    // The close frame and the last acks go out before the process ends.
    exit: () => { link.stop(); setTimeout(() => process.exit(0), 500); },
  });
  await pump.run();
  // Draining: the process ends from restartWhenIdle's exit once the running turns settle.
  await new Promise<never>(() => {});
}

const app = await Spectrum({
  projectId: cfg.projectId,
  projectSecret: cfg.projectSecret,
  providers: [imessage.config()],
});
log("stream_connected", {});
// Relay F51 ISC-532 on Photon: the stream holds nothing while no bridge listens, so it keeps receiving while a restart
// waits, and the bridge exits at the first moment no turn is running.
const photonTurns = new Set<Promise<void>>();
restartWhenIdle({
  drain: async () => { while (photonTurns.size) await Promise.allSettled([...photonTurns]); },
  running: () => photonTurns.size, log, exit: () => process.exit(0),
});
for await (const [space, message] of app.messages) {
  try {
    const turn = dispatch(space, message, {
      hydrate: (sender, thread, messageId) => hydrateConversation(providerClient(app, imessage(space).phone), conversations, sender, thread, messageId, body => safeHistoryText(body, cfg)),
      send: (body, rich) => space.send(rich ? markdown(body) : text(body)),
      typing: state => space.send(typing(state)),
      react: async (m, emoji) => {
        const msg = message as typeof message & { react?: (e: string) => Promise<unknown> };
        if (m.id !== message.id || typeof msg.react !== "function") throw new Error("react unavailable");
        await msg.react(emoji);
      },
      sendVoice: async (body) => {
        const { buffer } = await synthesizeSpeech(body);
        return sendNativeVoice(remoteClient(app, imessage(space).phone), space.id, buffer);
      },
      // Leave the 👀 tapback in place because iMessage sends a notification when a reaction is removed (F8 ISC-78).
      ack: async (m) => {
        const msg = message as typeof message & { react?: (e: string) => Promise<unknown> };
        if (m.id !== message.id || typeof msg.react !== "function") return undefined;
        void space.read(message).catch(() => {});
        await msg.react("👀");
        return undefined;
      },
    });
    photonTurns.add(turn);
    void turn.finally(() => photonTurns.delete(turn));
  } catch (e) {
    log("loop_error", { error: String(e).slice(0, 500) });
  }
}
