// One conversation from the app (Relay ISA F54): the Durable Object that holds a TalkSession for as long as the phone
// is connected. The front door (talk-door.ts) has already checked the phone's signature.
//
// Who may go on (ISC-573, ISC-594). The Inbox's open list is the one authority. This object is admitted under an
// enrollment generation, keeps it, and is never carried into another. Everything that passes through the Inbox (a
// hand-off to the Mac, an answer or a picture coming back, a new connection) is checked there against the list, in the
// same object that changes the key. Everything this object sends to the phone needs a lease: a yes from the Inbox no
// older than LEASE_MS, asked for every LEASE_RENEW_MS and counted from the moment of asking. No yes, no sending. So
// when the key changes the Inbox need only stop saying yes: this object falls silent within one lease whether or not
// any message reaches it, and the Inbox reports a revocation done only after that time, or after this object answered
// its call to stop, whichever is first.
//
// What is kept (ISC-586, ISC-600). What was said is saved at every return to listening and at the end, and is deleted
// only after the Inbox answered that it holds the record, under an id that makes a second offer a no-op. The Inbox in
// turn lets it go only when the Mac has written it.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";
import { TalkSession, type TalkContext } from "./talk-core";
import { elevenTalk, talkLlm } from "./talk-io";
import { audioFrame, FLUX_MODEL, fluxOptions, FluxStream, type AudioDrop, type FluxSocket } from "./talk-stt";
import { laterThan, Lease, LEASE_RENEW_MS, RECONNECT_MS, recordRetryMs } from "./talk-door";
import { talkCallId } from "./talk-auth";
import { namesFrom, talkHeaders } from "./names";

const MAX_TEXT_FRAME = 4_096;
const MAX_PHONE_DIAGS = 20;
/** A phone-supplied string for the record: printable ASCII only, cut to length; anything else is empty. */
const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/[^\x20-\x7E]/g, " ").slice(0, n) : "");
const CANNOT_HEAR = "I can't hear you right now. Try again in a minute.";
/** PROTOCOL.md: thirty seconds with no frame from the phone and its socket is taken as gone. */
const SILENT_PHONE_MS = 30_000;
/** A live conversation's alarm, pushed out at every checkpoint: it fires only if this object lost its memory with nobody left to end it. */
const ORPHAN_MS = 65 * 60_000;
/** F54 ISC-1368: a hold id the Mac's guard mints. */
const HOLD_ID = /^[0-9a-f]{32}$/;
/** F54 ISC-606: what {{DA_NAME}} says when an approval card goes up, so he knows to look even with the phone in a pocket. */
export const ON_SCREEN = "It's on your screen to approve.";

export class Talk extends DurableObject<Env> {
	private session?: TalkSession;
	private socket?: WebSocket;
	private stt?: FluxStream;
	private droppedWhy = new Set<AudioDrop>();
	private heardAudio = false;
	private phoneDiags = 0;
	private pack?: TalkContext;
	private callId = "";
	private sid = "";
	/** The enrollment generation this conversation was admitted under. */
	private gen = 0;
	private starting?: Promise<void>;
	/** What was said, and how many times he spoke, before this object last lost its memory. */
	private prior = "";
	private priorTurns = 0;
	private lastSeen = 0;
	private watch?: number;
	/** The Inbox's last yes, good for a few seconds on this object's clock: without it nothing is sent to the phone. */
	private readonly lease = new Lease();
	/** The signed time of the newest connection this object accepted for admission. */
	private latest = 0;
	/** What was said, held here from the moment the conversation ends until storage has it. */
	private closing?: { transcript: string; turns: number };
	private finalizing?: Promise<void>;
	private recording?: Promise<void>;
	private macOnline = false;
	private toldDeaf = false;
	private done = false;
	/** F54 ISC-1368: approval cards the Mac is waiting on right now, by hold id. Only these may be answered. */
	private readonly confirms = new Set<string>();

	private inbox() { return this.env.INBOX.get(this.env.INBOX.idFromName("main")); }
	private audit(event: string, data: Record<string, unknown> = {}): void {
		void this.inbox().auditEvent(event, { call: this.callId, ...data }).catch(() => { console.log(JSON.stringify({ event, audit_lost: true })); });
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const sid = (url.searchParams.get("sid") ?? "").toLowerCase();
		const signed = talkHeaders(this.env);
		const time = Number(request.headers.get(signed.time));
		this.callId ||= talkCallId(sid);
		this.sid ||= sid;
		const st = this.ctx.storage;
		const over = () => new Response("conversation ended", { status: 403 });
		const refused = () => new Response("unauthorized", { status: 401 });
		const [last, ended, owned, droppedAt] = await Promise.all([st.get<number>("time"), st.get<boolean>("ended"), st.get<number>("gen"), st.get<number>("droppedAt")]);
		if (ended || this.done) { this.audit("talk_socket_rejected", { why: "ended" }); return over(); }
		if (!Number.isFinite(time) || !laterThan(last, time)) { this.audit("talk_auth_rejected", { why: "replayed" }); return refused(); }
		// ISC-588: a dropped conversation is held for a minute and no longer, whether or not its alarm has fired yet.
		if (droppedAt !== undefined && Date.now() - droppedAt > RECONNECT_MS) { this.audit("talk_socket_rejected", { why: "expired" }); await this.finish("dropped"); return over(); }
		this.latest = time;
		await st.put({ time, call: this.callId });
		// The reconnect alarm is pushed out first, so it cannot end the conversation while this connection is being admitted.
		await st.setAlarm(Date.now() + ORPHAN_MS);
		// ISC-573, ISC-594: the key that signed this must still be the enrolled one, and a conversation that was open
		// before is admitted only under the enrollment it began in. Admission replaces any other open conversation.
		const gen = await this.inbox().talkOpen(this.callId, request.headers.get(signed.key) ?? "", owned ?? null).catch(() => 0);
		// Anything may have happened while the Inbox was asked: a revocation, or the conversation ending. It is checked again.
		if (this.done) return over();
		if (!gen) {
			// Refused as a conversation from an earlier enrollment: it is over, and nothing of it is carried on.
			if (owned !== undefined) { await this.finish("unauthorized"); return refused(); }
			if (!this.socket) await st.setAlarm(Date.now() + RECONNECT_MS);
			return refused();
		}
		this.gen = gen;
		await st.put("gen", gen);
		// Two connections racing in share one start, so there is only ever one session.
		if (!this.session || this.session.ended) await (this.starting ??= this.start().finally(() => { this.starting = undefined; }));
		if (this.done || !this.session || this.session.ended) return over();
		// The last word before a socket exists: a lease. Without a fresh yes from the Inbox there is no socket.
		await this.renew();
		if (this.done) return over();
		if (!this.leased()) { await this.finish("unauthorized"); return refused(); }
		// A newer signed connection was accepted while this one waited: the newer one stands, whichever finished first.
		// Nothing is awaited between this check and the socket taking its place.
		if (this.latest !== time) { this.audit("talk_auth_rejected", { why: "superseded" }); return refused(); }
		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		// ISC-1366: the phone's audio arrives as ArrayBuffer. The runtime's default is Blob, which no frame check here reads.
		(server as unknown as { binaryType: string }).binaryType = "arraybuffer";
		server.accept();
		this.droppedWhy.clear();
		const old = this.socket;
		this.socket = server;
		if (old) { try { old.send(JSON.stringify({ type: "bye", reason: "replaced" })); old.close(1000, "replaced"); } catch { /* already closed */ } }
		// Nothing is awaited between the lease check above and the answer below.
		this.ctx.waitUntil(st.delete("droppedAt"));
		this.lastSeen = Date.now();
		this.watch ??= setInterval(() => { this.check(); }, LEASE_RENEW_MS) as unknown as number;
		server.addEventListener("message", (m: MessageEvent) => { this.onMessage(server, m); });
		const gone = () => { void this.onClose(server); };
		server.addEventListener("close", gone);
		server.addEventListener("error", gone);
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Asks the Inbox for a lease. A yes extends it from the moment of asking; a no ends the conversation at once; no
	 *  answer extends nothing, and the lease runs out by itself. */
	private async renew(): Promise<void> {
		const asked = Date.now();
		const yes = await this.inbox().talkLease(this.callId, this.gen).catch(() => undefined);
		if (yes === true) this.lease.granted(asked);
		else if (yes === false) { this.lease.denied(); void this.revoke("unauthorized"); }
	}

	/** True while this conversation may send to the phone. */
	private leased(): boolean { return !this.done && this.lease.held(); }

	/** Every two seconds while a phone is connected: is it still sending, and is the lease renewed? */
	private check(): void {
		const ws = this.socket;
		if (!ws || this.done) { this.stopWatch(); return; }
		if (Date.now() - this.lastSeen > SILENT_PHONE_MS) {
			this.audit("talk_phone_silent", {});
			try { ws.close(1001, "silent"); } catch { /* already closed */ }
			void this.onClose(ws);
			return;
		}
		void this.renew().then(() => { if (!this.done && this.socket && !this.leased()) void this.revoke("ended"); });
	}

	private async start(): Promise<void> {
		const env = this.env;
		const callId = this.callId;
		const gen = this.gen;
		const names = namesFrom(env);
		this.pack = (await this.inbox().talkPack(callId, gen).catch(() => null)) ?? undefined;
		const [prior, priorTurns] = await Promise.all([this.ctx.storage.get<string>("transcript"), this.ctx.storage.get<number>("turns")]);
		this.prior = prior ?? "";
		this.priorTurns = priorTurns ?? 0;
		const s = new TalkSession({
			send: f => {
				this.send(f.type === "ready" ? { ...f, sid: this.sid, mac: this.macOnline ? "online" : "offline" } : f);
				// Every return to listening is a checkpoint, so a restart of this object loses at most the turn in flight.
				if (f.type === "state" && (f.state === "listening" || f.state === "working")) this.ctx.waitUntil(this.checkpoint());
			},
			audio: pcm => { if (!this.leased()) return; try { this.socket?.send(pcm); } catch { /* the close handler takes it from here */ } },
			llm: talkLlm(env.ANTHROPIC_API_KEY, env.TALKER_MODEL),
			...(env.TALKER_FALLBACK_MODEL ? { fallbackLlm: talkLlm(env.ANTHROPIC_API_KEY, env.TALKER_FALLBACK_MODEL) } : {}),
			speak: (line, ctx, signal) => elevenTalk(env, line, ctx, signal),
			// The Inbox hands a request to the Mac only for a conversation on its open list, under this enrollment.
			handoff: async text => {
				const r = await this.inbox().talkEvent("call.turn", callId, gen, { text });
				if (r === "failed") throw new Error("conversation is not open");
				return r;
			},
			context: () => this.pack,
			// ISC-594: asked before every reply. With no lease in hand one is asked for; without one, nothing is answered.
			allowed: async () => { if (!this.leased()) await this.renew(); return this.leased(); },
			// ISC-600: after a restart mid-conversation the talker is given back what had been said.
			prior: () => this.prior || undefined,
			diag: (event, data) => { this.audit(event, data); },
			names,
			onEnd: () => { this.finalizing ??= this.finalize(); this.ctx.waitUntil(this.finalizing); },
			// F54 ISC-583: the Inbox learns what this phone's app can do; an app that shows answers is handed the ones
			// stored while no conversation was open, and each leaves the store only when the phone reports it shown.
			caps: c => {
				this.ctx.waitUntil((async () => {
					await this.inbox().talkCaps(callId, gen, c.answer);
					if (c.answer) for (const w of await this.inbox().talkWaitingOpen(callId, gen)) s.carry(w.text, w.id);
				})().catch(() => { this.audit("talk_waiting_failed", {}); }));
			},
			answered: ids => { this.ctx.waitUntil(Promise.resolve(this.inbox().talkAnswersShown(callId, gen, ids)).then(() => {}, () => {})); },
		});
		this.session = s;
		this.stt = new FluxStream(async () => {
			// In WebSocket mode the inputs are only the listen options; audio follows on the socket.
			const res = await (env.AI as unknown as { run(model: string, inputs: unknown, opts: unknown): Promise<Response> }).run(FLUX_MODEL, fluxOptions(names.da), { websocket: true });
			if (res.status !== 101 || !res.webSocket) throw new Error(`flux ${res.status}`);
			res.webSocket.accept();
			return res.webSocket as unknown as FluxSocket;
		}, e => {
			if (e.type === "start") s.speechStarted();
			else if (e.type === "partial") s.partial(e.text);
			else s.turnEnded(e.text);
		}, (event, data) => { this.audit(event, data); if (event === "stt_dropped" || event === "stt_stopped") s.hearingLost(); });
		// ISC-580: ask the Mac for a fresh picture. It comes back over the bridge and is read from the next turn on.
		this.macOnline = (await this.inbox().talkEvent("talk.started", callId, gen, {}).catch(() => "offline" as const)) === "queued";
	}

	private send(f: Record<string, unknown>): void {
		// ISC-594: no frame of any kind leaves for the phone without a lease. A conversation that ends without one just closes.
		if (!this.leased()) return;
		try { this.socket?.send(JSON.stringify(f)); } catch (e) { this.audit("talk_send_failed", { type: String(f.type), error: String(e).slice(0, 120) }); }
	}

	private onMessage(ws: WebSocket, m: MessageEvent): void {
		const s = this.session;
		if (ws !== this.socket || !s || s.ended || this.done) return;
		this.lastSeen = Date.now();
		// ISC-594: without a lease nothing is taken from the phone either: no audio is heard, no command is acted on.
		if (!this.leased()) return;
		if (typeof m.data !== "string") {
			if (!s.started) return;
			const b = audioFrame(m.data);
			// ISC-1366: a frame that is not audio is never dropped without a record; one line per reason per connection.
			if (typeof b === "string") { if (!this.droppedWhy.has(b)) { this.droppedWhy.add(b); this.audit("talk_audio_dropped", { why: b }); } return; }
			if (!this.heardAudio) { this.heardAudio = true; this.audit("talk_audio_first", {}); }
			this.stt?.push(b);
			if (this.stt?.down && !this.toldDeaf) { this.toldDeaf = true; this.send({ type: "error", code: "hearing", message: CANNOT_HEAR }); }
			return;
		}
		if (m.data.length > MAX_TEXT_FRAME) return;
		let f: unknown;
		try { f = JSON.parse(m.data); } catch { return; }
		if (!f || typeof f !== "object" || Array.isArray(f)) return;
		const frame = f as Record<string, unknown>;
		if (frame.type === "ping") { this.send({ type: "pong", now: Date.now() }); return; }
		// F54 ISC-1367: his answer to an approval card goes to the Mac, which checks it; the talker never sees it.
		if (frame.type === "confirm_reply") { this.onConfirmReply(frame); return; }
		// ISC-1366: the phone says what went wrong on its side (its audio engine, its microphone), so a failure there is on the record.
		if (frame.type === "diag") {
			if (this.phoneDiags++ < MAX_PHONE_DIAGS) this.audit("talk_phone_diag", { what: clip(frame.what, 40), detail: clip(frame.detail, 160) });
			return;
		}
		s.onFrame(frame);
	}

	/** ISC-588: the phone dropped without saying it was done. What was said is kept safe, and the conversation waits. */
	private async onClose(ws: WebSocket): Promise<void> {
		if (ws !== this.socket) return;
		this.socket = undefined;
		const s = this.session;
		if (!s || s.ended || this.done) return;
		s.lostPhone();
		await this.ctx.storage.put({ ...this.said(), droppedAt: Date.now() });
		await this.ctx.storage.setAlarm(Date.now() + RECONNECT_MS);
		this.audit("talk_dropped", { lines: s.transcript.length });
	}

	private stopWatch(): void {
		if (this.watch !== undefined) clearInterval(this.watch);
		this.watch = undefined;
	}

	/** Everything said in this conversation, and how often he spoke: what an earlier life of this object saved, then this one's. */
	private said(): { transcript: string; turns: number } {
		return { transcript: [this.prior, this.session?.transcriptText() ?? ""].filter(Boolean).join("\n"), turns: this.priorTurns + (this.session?.turns ?? 0) };
	}

	private async checkpoint(): Promise<void> {
		const s = this.session;
		if (this.done || !s || s.ended) return;
		await this.ctx.storage.put(this.said());
		if (this.socket && !this.done) await this.ctx.storage.setAlarm(Date.now() + ORPHAN_MS);
	}

	async alarm(): Promise<void> {
		// An ended conversation's alarm is only ever its record being offered to the Inbox again.
		if (await this.ctx.storage.get<boolean>("ended")) { await this.record(); return; }
		// Ended in memory but not yet in storage: that write is what is owed, and it is made again from here.
		if (this.done) { await this.saveEnd(); return; }
		if (this.socket && this.session && !this.session.ended) { await this.ctx.storage.setAlarm(Date.now() + ORPHAN_MS); return; }
		await this.finish("dropped");
	}

	/** Ends the conversation for `reason` and resolves only when the end is saved and its record offered. */
	private async finish(reason: string): Promise<void> {
		if (this.session && !this.session.ended) this.session.end(reason);
		await (this.finalizing ??= this.finalize());
	}

	/** ISC-573, ISC-594: the key was replaced or revoked, this phone opened another conversation, or the Inbox says this
	 *  one is no longer open. From this call on the conversation sends nothing; it resolves once that is so and the end
	 *  is saved. Safe to call at any time, any number of times. */
	async revoke(reason: string): Promise<void> {
		await this.finish(reason);
	}

	/** The conversation is over. This object takes no socket again. What was said is written to storage as ended, then
	 *  offered to the Inbox, and stays in storage until the Inbox has it. */
	private async finalize(): Promise<void> {
		if (this.done) return;
		this.done = true;
		this.stt?.close();
		this.stopWatch();
		try { this.socket?.close(1000, "ended"); } catch { /* already closed */ }
		this.socket = undefined;
		if (this.session) this.closing = this.said();
		await this.saveEnd();
	}

	/** Marks the conversation ended in storage, with everything said. If that write fails it is tried again from the
	 *  alarm; nothing already saved is touched in the meantime. */
	private async saveEnd(): Promise<void> {
		const st = this.ctx.storage;
		try {
			const kept = this.closing ?? { transcript: (await st.get<string>("transcript")) ?? "", turns: (await st.get<number>("turns")) ?? 0 };
			await st.put({ ended: true, ...kept, ...(this.callId ? { call: this.callId } : {}) });
			this.closing = undefined;
		} catch (e) {
			console.log(JSON.stringify({ event: "talk_end_unsaved", error: String(e).slice(0, 120) }));
			await st.setAlarm(Date.now() + recordRetryMs(1)).catch(() => {});
			return;
		}
		await this.record();
	}

	/** One run at a time, however many callers. */
	private record(): Promise<void> {
		return this.recording ??= this.recordOnce().finally(() => { this.recording = undefined; });
	}

	/** ISC-586, ISC-600: hands the Inbox the conversation's record and tells it the conversation is closed. Every record
	 *  with anything in it is offered, with how many times he spoke; whether a conversation in which he never spoke is
	 *  worth keeping is the Mac's call, not a reason to delete it here. The saved copy is deleted only after the Inbox
	 *  answered that it holds the record. The offer carries the conversation's own id, so offering it again after a lost
	 *  answer adds nothing. On anything else it all stays, and this runs again from the alarm, without limit. */
	private async recordOnce(): Promise<void> {
		const st = this.ctx.storage;
		const [callId, transcript, turns, recorded, tries] = await Promise.all([st.get<string>("call"), st.get<string>("transcript"), st.get<number>("turns"), st.get<boolean>("recorded"), st.get<number>("tries")]);
		let settled = true;
		if (callId && transcript?.trim() && !recorded) {
			// The Inbox stores the event before it answers, and answers only "queued" (the Mac is connected) or "offline"
			// (it is held for the Mac). Either is the receipt; anything else, or no answer, is not.
			const held = await this.inbox().callEvent("call.ended", { call_id: callId, transcript, turns: turns ?? 0 }, `call.ended:${callId}`).catch(() => "failed" as const);
			if (held === "queued" || held === "offline") await st.put("recorded", true);
			else settled = false;
		}
		if (callId) await this.inbox().talkClosed(callId).catch(() => { settled = false; });
		if (!settled) {
			const n = (tries ?? 0) + 1;
			await st.put("tries", n);
			await st.setAlarm(Date.now() + recordRetryMs(n));
			console.log(JSON.stringify({ event: "talk_record_retry", n }));
			return;
		}
		await st.delete(["transcript", "turns", "tries", "droppedAt"]);
		await st.deleteAlarm();
	}

	/** The Mac's answer, read at the next pause; with no phone connected it waits for the phone to come back. The Inbox
	 *  texts every answer as well (ISC-583), so nothing here decides whether he gets it. */
	deliver(text: string, stored?: number): boolean {
		const s = this.session;
		if (!s || s.ended || this.done) return false;
		return s.deliver(text, stored);
	}

	/** F54 ISC-1368: the Mac holds an action for his tap on Approve. The card goes to the phone and {{DA_NAME}} says where it is. */
	confirm(p: { hold: unknown; title: unknown; text: unknown; expires_at: unknown }): boolean {
		if (!this.session || this.session.ended || this.done) return false;
		if (typeof p.hold !== "string" || !HOLD_ID.test(p.hold) || typeof p.title !== "string" || p.title.length > 400 || typeof p.text !== "string" || !p.text || p.text.length > 700 || typeof p.expires_at !== "number") return false;
		this.confirms.add(p.hold);
		this.send({ type: "confirm", id: p.hold, title: p.title, text: p.text, expires_at: p.expires_at });
		this.audit("talk_confirm_shown", {});
		this.session.deliver(ON_SCREEN);
		return true;
	}

	/** F54 ISC-1368: the Mac stopped waiting; the card goes away and can no longer be answered. */
	confirmClear(hold: unknown): void {
		if (typeof hold !== "string" || !this.confirms.delete(hold)) return;
		this.send({ type: "confirm_clear", id: hold });
	}

	private onConfirmReply(f: Record<string, unknown>): void {
		const id = f.id, decision = f.decision;
		if (typeof id !== "string" || !this.confirms.has(id) || (decision !== "approve" && decision !== "decline")) { this.audit("talk_confirm_refused", { why: "shape" }); return; }
		const time = typeof f.time === "number" ? f.time : NaN, sig = f.sig;
		if (decision === "approve" && (!Number.isSafeInteger(time) || typeof sig !== "string" || sig.length > 200 || !/^[A-Za-z0-9+/=]+$/.test(sig))) { this.audit("talk_confirm_refused", { why: "approval" }); return; }
		this.confirms.delete(id);
		this.audit("talk_confirm_answered", { decision });
		void this.inbox().talkEvent("talk.confirm", this.callId, this.gen, { hold: id, decision, ...(decision === "approve" ? { time, sig } : {}) }).catch(() => {});
	}

	/** ISC-580: a fresh picture from the Mac, read from the next turn on. A conversation that is over takes none. */
	/** A newer picture replaces the one held; an older one that arrives late never does (F55 ISC-1382). */
	setPack(p: TalkContext): void { if (!this.done && (!this.pack || p.at >= this.pack.at)) this.pack = p; }
}