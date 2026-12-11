// lifeos-tex: the always-on front door for Tex. Linq webhooks land here, are verified, and wait in one Durable Object
// inbox until the Mac's bridge takes them over a WebSocket (Relay ISA F28). The Worker never runs a model on a text and
// never decides who may drive tools; admission stays in the bridge.
// Calls (F29, F44): Twilio rings /voice/incoming; an allowlisted caller on an unlocked line is connected to a Call
// Durable Object whose talker runs only after the spoken passphrase, and hands real work to the Mac through the same
// inbox. {{DA_NAME}}'s lines render in the Call object as soon as they are queued, and Twilio fetches each by a signed link.
// Deployed only through Airlock.ts (P6).
import { DurableObject } from "cloudflare:workers";
import { InboxCore, type HeldEvent, type InboxStore } from "./inbox-core";
import { safeEqual, verifyStandardWebhook, verifyTwilio } from "./sig";
import { classify } from "./classify";
import { anthropicStream } from "./anthropic";
import { AUTH_FAIL, AUTH_OK, AUTH_RETRY, CallSession, FILLER, greeting, LISTEN_NUDGE, RECOVERY, TIME_UP } from "./call-core";
import { namesFrom } from "./names";
import { callsEnabled } from "./calls";
import type { Names } from "./names";
import {
	admitCall, answerSay, callAudioFormat, CallLock, callPronunciations, callVoicePace, callVoiceSettings, connectTwiml, elevenSayUrl, type ElevenResult,
	fixedLineSet, issueCallToken, LineRenders, LOCK_AFTER_FAILED_CALLS, LOCKED_TEXT, parseCallVoice, passphraseMatches, refuseTwiml,
	renderCallLine, type Render, sayLink, splitPassphraseCheck, verifyCallToken, verifySayLink, type VoiceCacheTier,
} from "./voice";
import { invariant } from "../../../TOOLS/Invariant";

export interface Env {
	INBOX: DurableObjectNamespace<Inbox>;
	LINQ_WEBHOOK_SECRET: string;
	LINQ_API_KEY: string;
	BRIDGE_TOKEN: string;
	/** {{PRINCIPAL_NAME}}'s number(s), comma-separated E.164: used only to decide who gets the offline notice. */
	PRINCIPAL_HANDLES: string;
	CALL: DurableObjectNamespace<Call>;
	TWILIO_AUTH_TOKEN: string;
	/** The talker's model key and id (set from .env and models.ts by deploy.ts). */
	ANTHROPIC_API_KEY: string;
	TALKER_MODEL: string;
	/** ISC-461: the model a refused reply is retried on (deploy.ts pushes the current Sonnet); absent means no fallback. */
	TALKER_FALLBACK_MODEL?: string;
	/** The text countersign's hash as "<salt>:<sha256 hex>" (salt empty on pre-3.1 configs); the spoken passphrase
	 *  is checked against it. */
	PASSPHRASE_CHECK: string;
	/** The call voice: "Eleven:<voice id>" ({{DA_NAME}}'s own voice, ISC-396), or a ConversationRelay "provider:voice". */
	CALL_VOICE: string;
	/** ElevenLabs key (text-to-speech scope), model and voice settings JSON, for the call voice. */
	ELEVENLABS_API_KEY: string;
	ELEVENLABS_MODEL: string;
	ELEVENLABS_VOICE_SETTINGS?: string;
	/** ISC-466: the main voice's pace as {"pace": "..."}, pushed by deploy.ts; absent means no default pace. */
	ELEVENLABS_VOICE_PACE?: string;
	/** F44: "mp3" switches call lines back to 192 kbps MP3; unset or anything else is mu-law WAV (ISC-466). Set by `deploy.ts audio`. */
	CALL_AUDIO?: string;
	/** USER/PRINCIPAL/PRONUNCIATIONS.json, pushed by deploy.ts; absent means no rules. */
	PRONUNCIATIONS?: string;
	/** The assistant's name and the principal's first name, pushed by deploy.ts from the install's identity; absent means plain wording (names.ts). */
	DA_NAME?: string;
	PRINCIPAL_NAME?: string;
}

const LINQ_API = "https://api.linqapp.com/api/partner/v3";

/** F42: the longest a spoken line may take to render before the play is answered with an error. */
const SAY_TIMEOUT_MS = 10_000;
/** ISC-469: the passphrase window for a call whose caller ID was not A-attested. */
export const UNVERIFIED_PREAUTH_MS = 20_000;
/** A relay socket that has not proved its call within this long is closed. */
const SETUP_DEADLINE_MS = 10_000;
const CALL_SID = /^CA[0-9a-f]{32}$/i;

/** ISC-468: the lines every call says, the only ones ever cached (all other lines can carry a private answer). */
export function callFixedLines(names: Names): Set<string> {
	return fixedLineSet([greeting(names), AUTH_OK, AUTH_RETRY, AUTH_FAIL, LISTEN_NUDGE, FILLER, RECOVERY, TIME_UP]);
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const inbox = () => env.INBOX.get(env.INBOX.idFromName("main"));
		if (url.pathname === "/linq/webhook" && request.method === "POST") {
			const raw = await request.text();
			if (!(await verifyStandardWebhook(env.LINQ_WEBHOOK_SECRET, request.headers, raw))) { await audit(env, "linq_webhook_rejected"); return new Response("bad signature", { status: 401 }); }
			const c = classify(raw, env.PRINCIPAL_HANDLES ?? "");
			if (!c.keep) return new Response("ignored", { status: 200 });
			const fresh = await inbox().enqueue({ eventId: c.eventId, body: raw, principal: c.principal, chatId: c.chatId });
			return new Response(fresh ? "held" : "duplicate", { status: 200 });
		}
		// ISC-470: the Mac reopens a locked phone line with the bridge token, without opening a second bridge socket
		// (a second /bridge socket would replace the running bridge). The answer goes only to the token holder.
		if (url.pathname === "/bridge/call-unlock" && request.method === "POST") {
			const auth = request.headers.get("Authorization") ?? "";
			if (!env.BRIDGE_TOKEN || !safeEqual(auth, `Bearer ${env.BRIDGE_TOKEN}`)) { await audit(env, "bridge_auth_rejected", { route: "call-unlock" }); return new Response("unauthorized", { status: 401 }); }
			return Response.json({ wasLocked: await inbox().unlockCall() });
		}
		if (url.pathname === "/bridge") {
			const auth = request.headers.get("Authorization") ?? "";
			if (!env.BRIDGE_TOKEN || !safeEqual(auth, `Bearer ${env.BRIDGE_TOKEN}`)) { await audit(env, "bridge_auth_rejected"); return new Response("unauthorized", { status: 401 }); }
			if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
			return inbox().fetch(request);
		}
		// F45: a texting-only Worker holds the published value "off" in every call secret, so no /voice/ route answers.
		if (url.pathname.startsWith("/voice/") && !callsEnabled(env)) { await audit(env, "call_route_off", { route: url.pathname }); return new Response("not found", { status: 404 }); }
		if (url.pathname === "/voice/incoming" && request.method === "POST") {
			const params = Object.fromEntries([...(await request.formData()).entries()].map(([k, v]) => [k, String(v)]));
			if (!(await verifyTwilio(env.TWILIO_AUTH_TOKEN, request.url, params, request.headers.get("X-Twilio-Signature")))) { await audit(env, "twilio_signature_rejected"); return new Response("forbidden", { status: 403 }); }
			const twiml = (body: string) => new Response(body, { headers: { "Content-Type": "text/xml" } });
			const admitted = admitCall(params, env.PRINCIPAL_HANDLES ?? "");
			const callSid = params.CallSid ?? "";
			await audit(env, "call_incoming", { allow: admitted.allow, ...(admitted.allow ? { stir: admitted.stir } : { reason: admitted.reason }) });
			if (!admitted.allow) return twiml(refuseTwiml());
			if (!CALL_SID.test(callSid) || !env.BRIDGE_TOKEN) { await audit(env, "call_refused", { call: callSid, why: env.BRIDGE_TOKEN ? "bad-call-sid" : "no-bridge-token" }); return twiml(refuseTwiml()); }
			// ISC-470: a locked line answers exactly as a stranger's call is answered, so the lock shows nowhere public.
			// A lock check that cannot run refuses too: the lock is a security control and fails closed.
			const locked = await inbox().callLocked().catch(e => { void audit(env, "call_lock_check_failed", { call: callSid, error: String(e).slice(0, 120) }); return true; });
			if (locked) { await audit(env, "call_locked", { call: callSid, refused: true }); return twiml(refuseTwiml()); }
			const cv = parseCallVoice(env.CALL_VOICE);
			if (!cv) { await audit(env, "call_voice_unconfigured", { call: callSid, refused: true }); return twiml(refuseTwiml()); }
			const relayUrl = `wss://${url.host}/voice/relay?call=${encodeURIComponent(callSid)}`;
			const t = await issueCallToken(env.BRIDGE_TOKEN, callSid, admitted.stir, Date.now());
			const parameters = { token: t.token, exp: t.exp, nonce: t.nonce, stir: t.stir };
			// Twilio's own voice never speaks {{DA_NAME}}'s words; it stays named only because the TwiML requires one.
			return twiml(connectTwiml({ relayUrl, parameters, ttsProvider: "Google", voice: "en-US-Journey-D" }));
		}
		// ISC-467: a signed link to one line a live call already started rendering; the call itself serves the bytes.
		if (url.pathname === "/voice/say" && (request.method === "GET" || request.method === "HEAD")) {
			const link = await verifySayLink(env.BRIDGE_TOKEN, url.searchParams, Date.now());
			const eleven = parseCallVoice(env.CALL_VOICE) !== null;
			if (!link.ok || !eleven) { await audit(env, "say_rejected", { why: link.ok ? "no-eleven-voice" : link.why }); return new Response("forbidden", { status: 403 }); }
			return env.CALL.get(env.CALL.idFromName(link.callSid)).fetch(request);
		}
		if (url.pathname === "/voice/relay") {
			const call = url.searchParams.get("call") ?? "";
			if (!CALL_SID.test(call) || request.headers.get("Upgrade") !== "websocket") { await audit(env, "call_relay_rejected"); return new Response("bad request", { status: 400 }); }
			return env.CALL.get(env.CALL.idFromName(call)).fetch(request);
		}
		// ISC-470: nothing public says whether the bridge is up, what is held, or whether the line is locked.
		if (url.pathname === "/health") return Response.json({ ok: true });
		return new Response("not found", { status: 404 });
	},
};

/** ISC-468: rendered fixed lines kept in the Inbox's storage, newest first; this many survive a prune. */
export const VOICE_CACHE_KEEP = 64;

export class Inbox extends DurableObject<Env> {
	private readonly core: InboxCore;
	private readonly lock: CallLock;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		const sql = ctx.storage.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, body TEXT NOT NULL, principal INTEGER NOT NULL, chat_id TEXT, received_at INTEGER NOT NULL, noticed INTEGER NOT NULL DEFAULT 0)");
		sql.exec("CREATE TABLE IF NOT EXISTS seen (event_id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL)");
		// F44: calls that ended without the passphrase (ISC-470), and rendered fixed lines (ISC-468).
		sql.exec("CREATE TABLE IF NOT EXISTS call_fails (at INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS voice_cache (k TEXT PRIMARY KEY, wav BLOB NOT NULL, at INTEGER NOT NULL)");
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		const meta = (k: string) => (sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0] as any)?.v as number | undefined;
		const store: InboxStore = {
			seen: id => sql.exec("SELECT 1 FROM seen WHERE event_id = ?", id).toArray().length > 0,
			markSeen: (id, at) => { sql.exec("INSERT INTO seen (event_id, at) VALUES (?, ?) ON CONFLICT(event_id) DO UPDATE SET at = excluded.at", id, at); },
			put: e => { sql.exec("INSERT OR IGNORE INTO events (event_id, body, principal, chat_id, received_at) VALUES (?, ?, ?, ?, ?)", e.eventId, e.body, e.principal ? 1 : 0, e.chatId, e.receivedAt); },
			remove: id => { sql.exec("DELETE FROM events WHERE event_id = ?", id); },
			pending: () => sql.exec("SELECT event_id, body, principal, chat_id, received_at, noticed FROM events ORDER BY seq").toArray()
				.map((r: any): HeldEvent => ({ eventId: r.event_id, body: r.body, principal: r.principal === 1, chatId: r.chat_id, receivedAt: r.received_at, noticed: r.noticed === 1 })),
			markNoticed: ids => { for (const id of ids) sql.exec("UPDATE events SET noticed = 1 WHERE event_id = ?", id); },
			meta,
			setMeta: (k, v) => { sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v); },
			outboxPut: (text, at) => { sql.exec("INSERT INTO outbox (text, next_at) VALUES (?, ?)", text, at); },
			outboxDue: now => sql.exec("SELECT id, text, attempts FROM outbox WHERE next_at <= ? ORDER BY id", now).toArray() as any,
			outboxDone: id => { sql.exec("DELETE FROM outbox WHERE id = ?", id); },
			outboxRetry: (id, nextAt) => { sql.exec("UPDATE outbox SET attempts = attempts + 1, next_at = ? WHERE id = ?", nextAt, id); },
			outboxNext: () => (sql.exec("SELECT MIN(next_at) AS n FROM outbox").toArray()[0] as any)?.n ?? undefined,
			pruneSeen: before => { sql.exec("DELETE FROM seen WHERE at < ? AND event_id NOT IN (SELECT event_id FROM events)", before); },
		};
		this.lock = new CallLock({
			failures: () => sql.exec("SELECT at FROM call_fails ORDER BY at").toArray().map((r: any) => r.at as number),
			addFailure: at => { sql.exec("INSERT INTO call_fails (at) VALUES (?)", at); },
			dropFailuresBefore: at => { sql.exec("DELETE FROM call_fails WHERE at < ?", at); },
			clearFailures: () => { sql.exec("DELETE FROM call_fails"); },
			lockedAt: () => meta("call_locked_at"),
			setLockedAt: at => {
				if (at === undefined) sql.exec("DELETE FROM meta WHERE k = 'call_locked_at'");
				else sql.exec("INSERT INTO meta (k, v) VALUES ('call_locked_at', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", at);
			},
		});
		this.core = new InboxCore({
			store,
			daName: namesFrom(env).da,
			textPrincipal: async (text, key) => {
				try { await textPrincipal(env, text, key); } catch (e) { this.auditEvent("text_to_principal_failed", { key }); throw e; }
				this.auditEvent("text_to_principal", { key });
			},
			sockets: () => ctx.getWebSockets("bridge"),
			setAlarm: at => { void ctx.storage.getAlarm().then(cur => { if (cur === null || cur > at) return ctx.storage.setAlarm(at); }); },
			notify: async (chatId, text) => {
				const res = await fetch(`${LINQ_API}/chats/${chatId}/messages`, {
					method: "POST",
					headers: { Authorization: `Bearer ${env.LINQ_API_KEY}`, "Content-Type": "application/json" },
					body: JSON.stringify({ message: { parts: [{ type: "text", value: text }] } }),
				});
				if (!res.ok) {
					this.auditEvent("offline_notice_failed", { chatId, status: res.status, text });
					throw new Error(`offline notice ${res.status}`);
				}
				this.auditEvent("offline_notice", { chatId, text });
			},
		});
	}

	enqueue(e: Omit<HeldEvent, "receivedAt">): boolean { return this.core.enqueue(e); }

	/** Relay F33 ISC-412: a fact only the Worker saw, held for the bridge like any text so it reaches the Replay record
	 *  even while the Mac is offline. Rejections are capped at REJECT_CAP a minute so a flood cannot fill the record;
	 *  the one that reaches the cap says so, and the rest stay in the Worker log. */
	auditEvent(event: string, data: Record<string, unknown> = {}): void {
		console.log(JSON.stringify({ event, ...data }));
		let fields = data;
		if (/_rejected$/.test(event)) {
			const sql = this.ctx.storage.sql;
			const k = `audit_rejects_${Math.floor(Date.now() / 60_000)}`;
			const n = (((sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0] as any)?.v as number | undefined) ?? 0) + 1;
			sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, n);
			if (n === 1) sql.exec("DELETE FROM meta WHERE k LIKE 'audit_rejects_%' AND k <> ?", k);
			if (n > REJECT_CAP) return;
			if (n === REJECT_CAP) fields = { ...data, capped: true };
		}
		const eventId = crypto.randomUUID();
		this.core.enqueue({ eventId, body: JSON.stringify({ event_id: eventId, event_type: "tex.audit", created_at: new Date().toISOString(), data: { ...fields, event } }), principal: false, chatId: null });
	}

	/** F29: a request spoken on a call, or a finished call's transcript, for the bridge. Held like any text. */
	callEvent(type: "call.turn" | "call.ended", data: Record<string, unknown>): "queued" | "offline" {
		const eventId = crypto.randomUUID();
		this.core.enqueue({ eventId, body: JSON.stringify({ event_id: eventId, event_type: type, data }), principal: false, chatId: null });
		return this.core.status().bridge ? "queued" : "offline";
	}

	/** ISC-470: whether the phone line is locked. Answered only to the Worker itself, never on a public route. */
	callLocked(): boolean { return this.lock.locked(); }

	/** ISC-470: a call ended after a passphrase attempt without passing it. The failure that locks the line texts {{PRINCIPAL_NAME}} once. */
	async recordFailedPassphraseCall(): Promise<void> {
		if (!this.lock.recordFailure()) return;
		this.auditEvent("call_locked", { why: "failed-passphrase-calls", fails: LOCK_AFTER_FAILED_CALLS });
		await this.core.queueText(LOCKED_TEXT);
	}

	/** ISC-470: reopen the phone line; true when it was locked. Only the bridge reaches this (its socket, or its token). */
	unlockCall(): boolean {
		const wasLocked = this.lock.unlock();
		this.auditEvent("call_unlocked", { wasLocked });
		return wasLocked;
	}

	/** ISC-468: a rendered fixed line, or null. */
	voiceCacheGet(key: string): Uint8Array | null {
		const row = this.ctx.storage.sql.exec("SELECT wav FROM voice_cache WHERE k = ?", key).toArray()[0] as { wav?: ArrayBuffer } | undefined;
		return row?.wav ? new Uint8Array(row.wav) : null;
	}

	voiceCachePut(key: string, wav: Uint8Array): void {
		invariant(/^[0-9a-f]{64}$/.test(key), "voiceCachePut: key is not a sha256 hex digest");
		invariant(wav.byteLength > 58 && String.fromCharCode(...wav.subarray(0, 4)) === "RIFF", "voiceCachePut: value is not a WAV file");
		const sql = this.ctx.storage.sql;
		// SQL storage binds an ArrayBuffer for a BLOB, so the bytes are copied out of the view.
		const blob = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) as ArrayBuffer;
		sql.exec("INSERT INTO voice_cache (k, wav, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET wav = excluded.wav, at = excluded.at", key, blob, Date.now());
		sql.exec("DELETE FROM voice_cache WHERE k NOT IN (SELECT k FROM voice_cache ORDER BY at DESC LIMIT ?)", VOICE_CACHE_KEEP);
	}

	status(): { bridge: boolean; held: number } { return this.core.status(); }

	async fetch(_request: Request): Promise<Response> {
		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		const existing = this.ctx.getWebSockets("bridge");
		this.ctx.acceptWebSocket(server, ["bridge"]);
		this.core.attach(server, existing);
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(_ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== "string") return;
		let f: any;
		try { f = JSON.parse(message); } catch { return; }
		if (f?.type === "ack" && typeof f.event_id === "string") this.core.ack(f.event_id);
		// F29: the Mac's answer to a spoken request is read on the call when it is live, and always texted to {{PRINCIPAL_NAME}}, so
		// no answer depends on whether he heard it before hanging up.
		if (f?.type === "call_result" && typeof f.call_id === "string" && typeof f.text === "string" && f.text.trim()) {
			await this.env.CALL.get(this.env.CALL.idFromName(f.call_id)).deliver(f.text).catch(() => false);
			await this.core.queueText(`📞 ${f.text}`);
		}
		// ISC-470: only the bridge (this socket is bearer-authenticated at /bridge) reopens a locked line.
		if (f?.type === "call_unlock") this.unlockCall();
	}

	async webSocketClose(): Promise<void> { this.core.detached(); }
	async webSocketError(): Promise<void> { this.core.detached(); }
	async alarm(): Promise<void> { await this.core.alarm(); }
}

/** Relay F33 ISC-412: rejections recorded per minute before the rest go to the Worker log only. */
export const REJECT_CAP = 30;

/** Relay F33 ISC-412: log a fact the Worker saw and hand it to the inbox for the Replay record. Never throws. */
async function audit(env: Env, event: string, data: Record<string, unknown> = {}): Promise<void> {
	try { await env.INBOX.get(env.INBOX.idFromName("main")).auditEvent(event, data); }
	catch (e) { console.log(JSON.stringify({ event, ...data, audit_lost: String(e).slice(0, 120) })); }
}

async function textPrincipal(env: Env, text: string, idempotencyKey?: string): Promise<void> {
	const to = (env.PRINCIPAL_HANDLES ?? "").split(",")[0]?.trim();
	if (!to) throw new Error("no principal handle configured");
	const res = await fetch(`${LINQ_API}/messages`, {
		method: "POST",
		headers: { Authorization: `Bearer ${env.LINQ_API_KEY}`, "Content-Type": "application/json" },
		body: JSON.stringify({ to: [to], message: { parts: [{ type: "text", value: text }], ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}) } }),
	});
	// The Inbox's textPrincipal wrapper records the failure, with this status in its error, as text_to_principal_failed.
	if (!res.ok) throw new Error(`text to principal ${res.status}`);
}

/**
 * One live phone call (F29, F44). Not hibernating: the session lives in memory for the length of the call. A socket
 * gets the call only with a fresh, unused token for this call (ISC-471); the reservation is taken before any await, so
 * two sockets cannot both pass, and once the call has ended its storage says so and no socket opens it again. The call
 * also serves its own lines: each render starts when the line is queued and is fetched by its opaque id (ISC-467).
 */
export class Call extends DurableObject<Env> {
	private session?: CallSession;
	/** The socket that took the call, set synchronously when its setup arrives. */
	private claim?: WebSocket;
	/** Set the moment the call's socket closes, before the storage write that makes it permanent. */
	private closed = false;
	private readonly renders = new LineRenders();

	async fetch(request: Request): Promise<Response> {
		const reqUrl = new URL(request.url);
		if (reqUrl.pathname === "/voice/say") return this.serveSay(request, reqUrl);
		return this.relay(reqUrl);
	}

	/** The Mac's answer; false when the call is no longer live. */
	deliver(text: string): boolean { return this.session?.deliver(text) ?? false; }

	private async serveSay(request: Request, url: URL): Promise<Response> {
		const link = await verifySayLink(this.env.BRIDGE_TOKEN, url.searchParams, Date.now());
		if (!link.ok) { await audit(this.env, "say_rejected", { why: link.why }); return new Response("forbidden", { status: 403 }); }
		const live = !!this.session && !this.session.ended && !this.closed;
		const a = await answerSay(request.method === "HEAD" ? "HEAD" : "GET", live, this.renders.get(link.id), callAudioFormat(this.env.CALL_AUDIO));
		if (a.status === 403) { await audit(this.env, "say_rejected", { call: link.callSid, why: a.why }); return new Response("forbidden", { status: 403 }); }
		if (a.status === 502) { await audit(this.env, "eleven_tts_failed", { call: link.callSid, ...a.failure }); return new Response("voice unavailable", { status: 502 }); }
		return new Response(a.body, { headers: a.headers });
	}

	/** Start rendering one line now, and give Twilio the link it will fetch it by. */
	private queueLine(line: string, ctx: { previous?: string; next?: string }, host: string, callSid: string): Promise<string> {
		const id = this.renders.add(this.renderLine(line, ctx, host, callSid));
		return sayLink(this.env.BRIDGE_TOKEN, host, callSid, id, Date.now());
	}

	private renderLine(line: string, ctx: { previous?: string; next?: string }, host: string, callSid: string): Promise<Render> {
		const env = this.env;
		const cv = parseCallVoice(env.CALL_VOICE);
		if (!cv) return Promise.resolve({ ok: false, status: 0, error: "no ElevenLabs call voice" });
		const eleven = (body: Record<string, unknown>): Promise<ElevenResult> => fetch(elevenSayUrl(cv, callAudioFormat(env.CALL_AUDIO)), {
			method: "POST",
			headers: { "xi-api-key": env.ELEVENLABS_API_KEY, "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(SAY_TIMEOUT_MS),
		}).then(async (r): Promise<ElevenResult> => (r.ok ? { ok: true, bytes: new Uint8Array(await r.arrayBuffer()) } : { ok: false, status: r.status }))
			.catch((e): ElevenResult => ({ ok: false, status: 0, error: String(e).slice(0, 120) }));
		const inbox = () => env.INBOX.get(env.INBOX.idFromName("main"));
		const cache: VoiceCacheTier[] = [edgeCache(host), {
			get: async key => (await inbox().voiceCacheGet(key)) ?? null,
			put: async (key, wav) => { await inbox().voiceCachePut(key, wav); },
		}];
		const voice = { voiceId: cv.voiceId, model: env.ELEVENLABS_MODEL, settings: callVoiceSettings(env.ELEVENLABS_VOICE_SETTINGS), pace: callVoicePace(env.ELEVENLABS_VOICE_PACE), rules: callPronunciations(env.PRONUNCIATIONS), format: callAudioFormat(env.CALL_AUDIO) };
		const fixed = callFixedLines(namesFrom(env)).has(line);
		return renderCallLine(line, ctx, fixed, voice, { eleven, cache, diag: (event, data) => { void audit(env, event, { call: callSid, ...data }); } })
			.catch((e): Render => ({ ok: false, status: 0, error: String(e).slice(0, 120) }));
	}

	private async relay(reqUrl: URL): Promise<Response> {
		const callSid = reqUrl.searchParams.get("call") ?? "";
		const host = reqUrl.host;
		if (this.session || this.claim) { await audit(this.env, "call_socket_rejected", { call: callSid, why: "busy" }); return new Response("call already connected", { status: 409 }); }
		if (this.closed || (await this.ctx.storage.get<boolean>("ended"))) { await audit(this.env, "call_socket_rejected", { call: callSid, why: "ended" }); return new Response("call ended", { status: 403 }); }
		const eleven = parseCallVoice(this.env.CALL_VOICE) !== null;
		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		server.accept();
		const inbox = () => this.env.INBOX.get(this.env.INBOX.idFromName("main"));
		/** The session this socket owns, once its token proved the call. */
		let owned: CallSession | undefined;
		/** Frames route to the session only after the ones that arrived during the token check have gone through. */
		let mine: CallSession | undefined;
		let verifying = false;
		/** The socket closed while its token was being checked: the check must not hand it the call. */
		let socketClosed = false;
		const early: string[] = [];
		const reject = async (why: string): Promise<void> => {
			if (this.claim === server) this.claim = undefined;
			await audit(this.env, "call_socket_rejected", { call: callSid, why });
			try { server.close(1008, "unverified"); } catch { /* already closed */ }
		};
		const deadline = setTimeout(() => { if (!owned && !verifying) void reject("no-setup"); }, SETUP_DEADLINE_MS);
		server.addEventListener("message", async (m: MessageEvent) => {
			const raw = typeof m.data === "string" ? m.data : "";
			if (mine) { await mine.onFrame(raw); return; }
			if (verifying || owned) { early.push(raw); return; }
			verifying = true;
			clearTimeout(deadline);
			// Taken before any await: a second socket's setup now finds the call reserved.
			if (this.session || this.claim || this.closed) { await reject("busy"); return; }
			this.claim = server;
			let setup: any;
			try { setup = JSON.parse(raw); } catch { await reject("bad-setup"); return; }
			if (setup?.type !== "setup" || setup.callSid !== callSid) { await reject("bad-setup"); return; }
			const check = await verifyCallToken(this.env.BRIDGE_TOKEN, callSid, setup.customParameters, Date.now());
			if (!check.ok) { await reject(check.why); return; }
			if (await this.ctx.storage.get<boolean>("ended")) { await reject("ended"); return; }
			const nonceKey = `nonce:${check.nonce}`;
			if (await this.ctx.storage.get(nonceKey)) { await reject("replayed"); return; }
			await this.ctx.storage.put(nonceKey, Date.now());
			if (socketClosed) { if (this.claim === server) this.claim = undefined; return; }
			invariant(this.claim === server && !this.session, "Call.relay: the reservation changed hands during setup");
			const s = new CallSession({
				send: frame => { try { server.send(JSON.stringify(frame)); } catch (e) { void audit(this.env, "call_send_failed", { call: callSid, type: String(frame.type), error: String(e).slice(0, 120) }); } },
				llm: anthropicStream(this.env.ANTHROPIC_API_KEY, this.env.TALKER_MODEL),
				...(this.env.TALKER_FALLBACK_MODEL ? { fallbackLlm: anthropicStream(this.env.ANTHROPIC_API_KEY, this.env.TALKER_FALLBACK_MODEL) } : {}),
				// ISC-469: a caller ID that was not A-attested gets the shorter passphrase window.
				...(check.stir === "A" ? {} : { preAuthMs: UNVERIFIED_PREAUTH_MS }),
				diag: (event, data) => { void audit(this.env, event, { call: callSid, ...data }); },
				passphraseOk: spoken => { const { salt, hash } = splitPassphraseCheck(this.env.PASSPHRASE_CHECK ?? ""); return passphraseMatches(spoken, hash, salt); },
				handoff: request => inbox().callEvent("call.turn", { call_id: callSid, text: request }),
				names: namesFrom(this.env),
				...(eleven ? { playUrl: (line: string, ctx: { previous?: string; next?: string }) => this.queueLine(line, ctx, host, callSid) } : {}),
			});
			owned = this.session = s;
			// ElevenLabs mode has no TwiML greeting, so {{DA_NAME}} says it in his own voice once the socket is proven.
			if (eleven) s.say(greeting(namesFrom(this.env)));
			// Frames that came in during the check go first, in order; none is awaited, so an interrupt among them is
			// never held behind a whole reply.
			mine = s;
			for (const r of early.splice(0)) void s.onFrame(r);
		});
		server.addEventListener("close", async () => {
			socketClosed = true;
			clearTimeout(deadline);
			if (this.claim === server) this.claim = undefined;
			const s = owned;
			if (!s) return;
			this.closed = true;
			if (this.session === s) this.session = undefined;
			// End it first: a reply still streaming stops, and a request it was about to hand off never leaves. Twilio
			// already closed the socket, so no end frame is sent to it (ISC-474).
			s.end({ fromClose: true });
			this.renders.clear();
			await this.ctx.storage.put("ended", true);
			void audit(this.env, s.authed ? "call_ended" : "call_ended_before_passphrase", { call: callSid, lines: s.transcript.length });
			if (s.attempted && !s.authed) {
				await inbox().recordFailedPassphraseCall().catch(e => audit(this.env, "call_lock_record_failed", { call: callSid, error: String(e).slice(0, 120) }));
			}
			if (s.authed && s.transcript.length > 0) {
				await inbox().callEvent("call.ended", { call_id: callSid, transcript: s.transcriptText() })
					.catch(e => audit(this.env, "call_transcript_lost", { call: callSid, error: String(e).slice(0, 120) }));
			}
		});
		return new Response(null, { status: 101, webSocket: client });
	}
}

/**
 * ISC-468: the edge cache tier, keyed under this Worker's own host. Cloudflare documents the Cache API as functional on
 * custom domains; on workers.dev it may hold nothing, which is why the Inbox's storage is the tier behind it.
 */
function edgeCache(host: string): VoiceCacheTier {
	const req = (key: string) => new Request(`https://${host}/voice-cache/${key}`);
	return {
		get: async key => {
			const hit = await caches.default.match(req(key));
			return hit ? new Uint8Array(await hit.arrayBuffer()) : null;
		},
		put: async (key, wav) => {
			await caches.default.put(req(key), new Response(wav, { headers: { "Content-Type": "audio/wav", "Cache-Control": "public, max-age=2592000" } }));
		},
	};
}
