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
import { namesFrom, talkHeaders } from "./names";
import { callsEnabled } from "./calls";
import type { Names } from "./names";
import {
	admitCall, answerSay, callAudioFormat, CallLock, callPronunciations, callVoicePace, callVoiceSettings, connectTwiml, elevenSayUrl, type ElevenResult,
	fixedLineSet, issueCallToken, LineRenders, LOCK_AFTER_FAILED_CALLS, LOCKED_TEXT, parseCallVoice, passphraseMatches, refuseTwiml,
	renderCallLine, type Render, sayLink, splitPassphraseCheck, verifyCallToken, verifySayLink, type VoiceCacheTier,
} from "./voice";
import { invariant } from "../../../TOOLS/Invariant";
import { TALK_CALL_ID, talkCallId, type EnrolledKey } from "./talk-auth";
import { type DoorStore, keyCache, LiveTalks, minuteGate, type PairResult, silentBy, TalkDoor, talkRoute } from "./talk-door";
import type { TalkContext } from "./talk-core";
import { sqlWaitingStore, WaitingAnswers } from "./talk-door";
import { Talk } from "./talk";

export { Talk };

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
	/** F54: one Talk object per app conversation, and the Workers AI binding its transcriber runs on. */
	TALK: DurableObjectNamespace<Talk>;
	AI: Ai;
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
		// The audit is a rejection like any other, so the per-minute cap holds back a flood while the bridge is offline;
		// it records only the path's length, never the path, which a stranger chooses and could fill with anything.
		if (url.pathname.startsWith("/voice/") && !callsEnabled(env)) { await audit(env, "call_route_off_rejected", { route_chars: url.pathname.length }); return new Response("not found", { status: 404 }); }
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
		// F54: the Mac's own app-door routes, each behind the bridge token: open pairing, approve a code, shut the door.
		if (url.pathname.startsWith("/bridge/talk-") && request.method === "POST") {
			const route = url.pathname.slice("/bridge/".length);
			const auth = request.headers.get("Authorization") ?? "";
			if (!env.BRIDGE_TOKEN || !safeEqual(auth, `Bearer ${env.BRIDGE_TOKEN}`)) { await audit(env, "bridge_auth_rejected", { route: "talk" }); return new Response("unauthorized", { status: 401 }); }
			const noStore = { headers: { "Cache-Control": "no-store" } };
			if (route === "talk-pair-open") return Response.json({ open_for: Math.round((await inbox().talkPairOpen() - Date.now()) / 1000) }, noStore);
			if (route === "talk-approve") {
				const body = await request.json().catch(() => null) as { code?: unknown } | null;
				const r = typeof body?.code === "string" ? await inbox().talkApprove(body.code) : { ok: false as const };
				// F54 ISC-1377: the approval key goes to the Mac in this answer, the one place he approved it.
				return Response.json({ ok: r.ok, ...(r.ok && r.approveKey ? { approve_key: r.approveKey } : {}) }, { status: r.ok ? 200 : 404, ...noStore });
			}
			if (route === "talk-revoke") return Response.json(await inbox().talkRevoke(), noStore);
			return new Response("not found", { status: 404 });
		}
		// F54: the app door. A connection that does not carry the enrolled phone's signature gets 401 and nothing else.
		if (url.pathname.startsWith("/talk/")) {
			return talkRoute(request, url, {
				now: Date.now,
				key: keyId => enrolledKey(() => inbox().talkKey(), keyId),
				// Strangers asking to pair are counted here, in this isolate, before the Inbox is asked anything.
				pair: async (body): Promise<PairResult> => pairGate(Date.now()) ? inbox().talkPair(body) : { ok: false, why: "busy" },
				open: (sid, _time, _keyId, req) => env.TALK.get(env.TALK.idFromName(talkCallId(sid))).fetch(req),
				// Refusals are written to the record only up to a cap a minute, counted in this isolate.
				audit: (event, data) => { if (!/_rejected$/.test(event) || rejectGate(Date.now())) return audit(env, event, data); },
				headers: talkHeaders(env),
			});
		}
		// ISC-470: nothing public says whether the bridge is up, what is held, or whether the line is locked.
		if (url.pathname === "/health") return Response.json({ ok: true });
		return new Response("not found", { status: 404 });
	},
};

const rejectGate = minuteGate(30);
/** Sheds a flood of pairing requests before the Inbox is asked. The Inbox keeps the real limit, on new keys only. */
const pairGate = minuteGate(240);
let cachedKey: ReturnType<typeof keyCache> | undefined;
/** The enrolled key through this isolate's short cache (talk-door.ts keyCache). */
function enrolledKey(read: () => Promise<EnrolledKey | null>, keyId: string | null): Promise<EnrolledKey | null> {
	return (cachedKey ??= keyCache(read))(keyId, Date.now());
}

/** ISC-468: rendered fixed lines kept in the Inbox's storage, newest first; this many survive a prune. */
export const VOICE_CACHE_KEEP = 64;

export class Inbox extends DurableObject<Env> {
	private readonly core: InboxCore;
	private readonly lock: CallLock;
	private readonly door: TalkDoor;
	private readonly waiting: WaitingAnswers;
	private readonly live: LiveTalks;
	/** When this object last told a conversation it was on the open list; unknown after a restart. */
	private lastGrant?: number;
	/** When this instance came to be: any yes it does not remember was given before this. */
	private readonly bornAt = Date.now();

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
		// F54: the one enrolled phone key, keys waiting to be paired, the open conversations, and the latest picture from the Mac.
		sql.exec("CREATE TABLE IF NOT EXISTS talk_key (id INTEGER PRIMARY KEY CHECK (id = 1), key_id TEXT NOT NULL, public_key TEXT NOT NULL, enrolled_at INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS talk_pending (key_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, code TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
		// F54 ISC-1377: the approval key a waiting phone sent, carried to the Mac when he approves its code.
		try { sql.exec("ALTER TABLE talk_pending ADD COLUMN approve_key TEXT"); } catch { /* already there */ }
		sql.exec("CREATE TABLE IF NOT EXISTS talk_window (id INTEGER PRIMARY KEY CHECK (id = 1), until INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS talk_pack (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL, at INTEGER NOT NULL, tz TEXT)");
		sql.exec("CREATE TABLE IF NOT EXISTS talk_live (call_id TEXT PRIMARY KEY, gen INTEGER NOT NULL, at INTEGER NOT NULL)");
		sql.exec("CREATE TABLE IF NOT EXISTS talk_gen (id INTEGER PRIMARY KEY CHECK (id = 1), gen INTEGER NOT NULL)");
		// F54 ISC-583: the Mac's answers to app requests, each kept until the phone reports it shown.
		sql.exec("CREATE TABLE IF NOT EXISTS talk_waiting (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, at INTEGER NOT NULL, gen INTEGER NOT NULL)");
		// What each app conversation's build can do and the enrollment it ran under, so its answer is routed by the
		// conversation that asked and never reaches a phone enrolled later.
		sql.exec("CREATE TABLE IF NOT EXISTS talk_caps (call_id TEXT PRIMARY KEY, answer INTEGER NOT NULL, gen INTEGER NOT NULL, at INTEGER NOT NULL)");
		this.waiting = new WaitingAnswers(sqlWaitingStore((q, ...p) => sql.exec(q, ...p)));
		// Which enrollment each conversation id began under, kept past the conversation so the id is never reused across one.
		sql.exec("CREATE TABLE IF NOT EXISTS talk_bound (call_id TEXT PRIMARY KEY, gen INTEGER NOT NULL, at INTEGER NOT NULL)");
		const doorStore: DoorStore = {
			pending: now => sql.exec("SELECT key_id, public_key, code, created_at, expires_at, approve_key FROM talk_pending WHERE expires_at > ? ORDER BY created_at", now).toArray()
				.map((r: any) => ({ keyId: r.key_id as string, publicKey: r.public_key as string, code: r.code as string, createdAt: r.created_at as number, expiresAt: r.expires_at as number, ...(typeof r.approve_key === "string" ? { approveKey: r.approve_key as string } : {}) })),
			putPending: p => {
				invariant(/^[0-9a-f]{64}$/.test(p.keyId) && /^\d{8}$/.test(p.code), "talk pending: only a verified key under an issued code waits");
				sql.exec("INSERT INTO talk_pending (key_id, public_key, code, created_at, expires_at, approve_key) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key_id) DO UPDATE SET public_key = excluded.public_key, code = excluded.code, created_at = excluded.created_at, expires_at = excluded.expires_at, approve_key = excluded.approve_key", p.keyId, p.publicKey, p.code, p.createdAt, p.expiresAt, p.approveKey ?? null);
			},
			dropPendingBefore: now => { sql.exec("DELETE FROM talk_pending WHERE expires_at <= ?", now); },
			dropAllPending: () => { sql.exec("DELETE FROM talk_pending"); },
			window: () => ((sql.exec("SELECT until FROM talk_window WHERE id = 1").toArray()[0] as { until?: number } | undefined)?.until ?? 0),
			setWindow: until => { sql.exec("INSERT INTO talk_window (id, until) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET until = excluded.until", until); },
			clearKey: () => { sql.exec("DELETE FROM talk_key"); },
			gen: () => ((sql.exec("SELECT gen FROM talk_gen WHERE id = 1").toArray()[0] as { gen?: number } | undefined)?.gen ?? 0),
			setGen: gen => {
				invariant(Number.isInteger(gen) && gen > ((sql.exec("SELECT gen FROM talk_gen WHERE id = 1").toArray()[0] as { gen?: number } | undefined)?.gen ?? 0), "talk generation only ever goes up");
				sql.exec("INSERT INTO talk_gen (id, gen) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET gen = excluded.gen", gen);
			},
			key: () => { const r = sql.exec("SELECT key_id, public_key FROM talk_key WHERE id = 1").toArray()[0] as { key_id?: string; public_key?: string } | undefined; return r?.key_id && r.public_key ? { keyId: r.key_id, publicKey: r.public_key } : null; },
			setKey: (k, at) => {
				invariant(/^[0-9a-f]{64}$/.test(k.keyId) && k.publicKey.length > 0, "talk key: only a verified key and its hash are ever enrolled");
				sql.exec("INSERT INTO talk_key (id, key_id, public_key, enrolled_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET key_id = excluded.key_id, public_key = excluded.public_key, enrolled_at = excluded.enrolled_at", k.keyId, k.publicKey, at);
			},
		};
		this.door = new TalkDoor(doorStore);
		this.live = new LiveTalks({
			live: () => sql.exec("SELECT call_id, gen FROM talk_live ORDER BY at").toArray().map((r: any) => ({ callId: r.call_id as string, gen: r.gen as number })),
			add: (callId, gen, at) => { sql.exec("INSERT INTO talk_live (call_id, gen, at) VALUES (?, ?, ?) ON CONFLICT(call_id) DO UPDATE SET gen = excluded.gen, at = excluded.at", callId, gen, at); },
			remove: callId => { sql.exec("DELETE FROM talk_live WHERE call_id = ?", callId); },
			clear: () => { sql.exec("DELETE FROM talk_live"); },
			bound: callId => (sql.exec("SELECT gen FROM talk_bound WHERE call_id = ?", callId).toArray()[0] as { gen?: number } | undefined)?.gen,
			bind: (callId, gen, at) => {
				sql.exec("INSERT INTO talk_bound (call_id, gen, at) VALUES (?, ?, ?) ON CONFLICT(call_id) DO UPDATE SET at = excluded.at", callId, gen, at);
				// A conversation lasts an hour at most; its id is remembered for a week.
				sql.exec("DELETE FROM talk_bound WHERE at < ?", at - 7 * 24 * 3_600_000);
			},
		}, () => { const k = this.door.key(); return k ? { keyId: k.keyId, gen: this.door.gen() } : null; });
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
	/** The event is stored before this answers; "queued" and "offline" both mean the Inbox holds it. An `eventId` the
	 *  caller chooses makes a second offer of the same thing a no-op (the inbox takes each id once). */
	callEvent(type: "call.turn" | "call.ended" | "talk.started" | "talk.confirm", data: Record<string, unknown>, eventId: string = crypto.randomUUID()): "queued" | "offline" {
		this.core.enqueue({ eventId, body: JSON.stringify({ event_id: eventId, event_type: type, data }), principal: false, chatId: null });
		return this.core.status().bridge ? "queued" : "offline";
	}

	/** F54: a spoken request or a conversation's start from the app, for the bridge. Only a conversation on the open
	 *  list reaches the Mac, so one whose key was replaced or revoked hands off nothing even if its socket lingers. */
	talkEvent(type: "call.turn" | "talk.started" | "talk.confirm", callId: string, gen: number, data: Record<string, unknown>): "queued" | "offline" | "failed" {
		if (!TALK_CALL_ID.test(callId) || !this.live.has(callId, gen)) { this.auditEvent("talk_event_refused", { type }); return "failed"; }
		// Relay F54 ISC-1369: the bridge reads door "app" as a turn spoken through the {{DA_NAME}} app, which never approves by voice.
		return this.callEvent(type, { ...data, call_id: callId, door: "app" });
	}

	/** F54 ISC-570: the Mac opens pairing; until when. Reached only with the bridge token. */
	talkPairOpen(): number {
		this.auditEvent("talk_pair_opened", {});
		return this.door.openWindow(Date.now());
	}

	/** F54 ISC-570: a phone asks to be paired. Public, so it stores a key only while pairing is open. */
	talkPair(body: unknown): Promise<PairResult> { return this.door.request(body, Date.now); }

	/** F54 ISC-570, ISC-573: the Mac approves the code he read out. The key it names becomes the one enrolled key. */
	async talkApprove(code: string): Promise<{ ok: false } | { ok: true; approveKey?: string }> {
		const r = this.door.approve(code, Date.now());
		if (!r.ok) { this.auditEvent("talk_approve_rejected", {}); return { ok: false }; }
		this.auditEvent("talk_key_enrolled", { approve_key: !!r.approveKey });
		// ISC-573, ISC-594: nothing of the earlier enrollment outlives it. Its conversations are off the open list as of
		// the key change, their requests not yet taken by the Mac are dropped, and this returns only once none can send.
		this.dropTalkEvents();
		const old = this.live.all();
		// He is told every time a phone is set up, so a pairing he did not make is seen at once. The text is in the
		// outbox before anything is waited for.
		await this.core.queueText("📱 **{{DA_NAME}} app** Your phone is set up to talk to me. If that wasn't you, tell me and I'll shut it off.").catch(() => {});
		await this.silence(old, "unauthorized");
		return { ok: true, ...(r.approveKey ? { approveKey: r.approveKey } : {}) };
	}

	talkKey(): EnrolledKey | null { return this.door.key(); }

	/** Tells conversations that are already off the open list to stop. This is only the fast path: it makes them fall
	 *  silent at once when the message arrives. Nothing is concluded from it. */
	private async tellToStop(ids: string[], reason: string): Promise<void> {
		const told = await Promise.all(ids.map(async id => {
			for (let attempt = 0; attempt < 2; attempt++) {
				try { await this.env.TALK.get(this.env.TALK.idFromName(id)).revoke(reason); return true; } catch { /* told once more; the lease ends it regardless */ }
			}
			return false;
		}));
		if (!told.every(Boolean)) this.auditEvent("talk_revoke_undelivered", { n: told.filter(ok => !ok).length });
	}

	/** Resolves only when no conversation this object ever said yes to can still send: after every lease it gave has
	 *  run out, counted from the last yes (or, when that is not remembered, from when this instance began). It does not
	 *  depend on which conversations are known, were replaced, answered or were lost, and a second call made while the
	 *  first waits waits out the same moment. The caller has already emptied the open list, so no yes follows. */
	private async silence(ids: string[], reason: string): Promise<void> {
		const quietAt = silentBy(this.lastGrant ?? this.bornAt, Date.now());
		await this.tellToStop(ids, reason);
		const wait = quietAt - Date.now();
		if (wait > 0) await new Promise<void>(r => { setTimeout(r, wait); });
	}

	/** Requests from app conversations still held here are dropped when the key changes, so nothing a phone asked for
	 *  under the old enrollment is handed to the Mac afterwards. A request is past recall once this object has written
	 *  it to the Mac's socket; its answer is read to no conversation of the old enrollment and goes to him by text. */
	private dropTalkEvents(): void {
		// F54 ISC-583: answers stored for an enrollment that has ended go to him by text, never to another phone.
		this.textStrays();
		for (const row of this.ctx.storage.sql.exec("SELECT event_id, body FROM events").toArray() as { event_id: string; body: string }[]) {
			let e: { event_type?: unknown; data?: { call_id?: unknown } } | null;
			try { e = JSON.parse(row.body); } catch { continue; }
			if ((e?.event_type === "call.turn" || e?.event_type === "talk.started" || e?.event_type === "talk.confirm") && typeof e.data?.call_id === "string" && TALK_CALL_ID.test(e.data.call_id)) this.core.ack(row.event_id);
		}
	}

	/** ISC-594: a conversation asks whether it may go on sending. Yes only while it is on the open list under the
	 *  enrollment it holds; each yes is good for LEASE_MS on the conversation's own clock, counted from when it asked. */
	talkLease(callId: string, gen: number): boolean {
		const ok = this.live.has(callId, gen);
		if (ok) this.lastGrant = Date.now();
		return ok;
	}

	/** F54: a conversation opens only under the key that is enrolled right now, and under the one enrollment its id is
	 *  bound to. It replaces any other open one. The generation it is admitted under, or 0. */
	talkOpen(callId: string, keyId: string, owned: number | null): number {
		const r = this.live.open(callId, keyId, owned, Date.now());
		if (!r.ok) { this.auditEvent("talk_auth_rejected", { why: "key-changed" }); return 0; }
		if (r.replace.length) this.ctx.waitUntil(this.tellToStop(r.replace, "replaced"));
		return r.gen;
	}

	talkClosed(callId: string): void { this.live.closed(callId); }

	/** The enrollment in force now; it moves on at every pairing and revocation. */
	private enrollment(): number {
		return (this.ctx.storage.sql.exec("SELECT gen FROM talk_gen WHERE id = 1").toArray()[0] as { gen?: number } | undefined)?.gen ?? 0;
	}

	/** F54 ISC-583: whether the conversation that asked said its app shows answers itself, and ran under the enrollment
	 *  still in force. An answer for a phone since replaced takes the texted path, as its in-flight requests do. */
	private answerCap(callId: string, gen: number): boolean {
		const row = this.ctx.storage.sql.exec("SELECT answer, gen FROM talk_caps WHERE call_id = ?", callId).toArray()[0] as { answer?: number; gen?: number } | undefined;
		return row?.answer === 1 && row.gen === gen;
	}

	talkCaps(callId: string, gen: number, answer: boolean): void {
		if (!TALK_CALL_ID.test(callId) || !this.live.has(callId, gen)) return;
		this.ctx.storage.sql.exec("INSERT INTO talk_caps (call_id, answer, gen, at) VALUES (?, ?, ?, ?) ON CONFLICT(call_id) DO UPDATE SET answer = excluded.answer, gen = excluded.gen, at = excluded.at", callId, answer ? 1 : 0, gen, Date.now());
	}

	/** F54 ISC-583: answers stored under an enrollment no longer in force are shown to no phone. Each is texted to him,
	 *  and leaves the store only once that text is queued. */
	private textStrays(): void {
		for (const w of this.waiting.strays(this.enrollment())) this.ctx.waitUntil(this.core.queueText(`📞 ${w.text}`).then(() => { this.waiting.shown([w.id]); }, () => {}));
	}

	/** The stored answers a conversation open under the current enrollment should show. Nothing leaves the store here. */
	talkWaitingOpen(callId: string, gen: number): { id: number; text: string }[] {
		if (!TALK_CALL_ID.test(callId) || !this.live.has(callId, gen)) return [];
		this.textStrays();
		const rows = this.waiting.open(gen);
		if (rows.length) this.auditEvent("talk_waiting_given", { count: rows.length });
		return rows;
	}

	talkAnswersShown(callId: string, gen: number, ids: number[]): void {
		if (!TALK_CALL_ID.test(callId) || !this.live.has(callId, gen)) return;
		const n = this.waiting.shown(ids);
		if (n) this.auditEvent("talk_answers_shown", { count: n });
	}

	/** F54: forget the enrolled key and end every open conversation; how many. Returns only once none of them can send. */
	async talkRevoke(): Promise<{ ended: number }> {
		this.door.revoke();
		const ids = this.live.all();
		this.dropTalkEvents();
		await this.silence(ids, "unauthorized");
		this.auditEvent("talk_key_revoked", { ended: ids.length });
		return { ended: ids.length };
	}

	/** F54 ISC-580: the latest picture the Mac sent, for a conversation's first turn. Given only to a conversation on
	 *  the open list under the current enrollment. */
	talkPack(callId: string, gen: number): TalkContext | null {
		if (!this.live.has(callId, gen)) return null;
		const r = this.ctx.storage.sql.exec("SELECT text, at, tz FROM talk_pack WHERE id = 1").toArray()[0] as { text?: string; at?: number; tz?: string | null } | undefined;
		return r?.text && typeof r.at === "number" ? { text: r.text, at: r.at, ...(r.tz ? { tz: r.tz } : {}) } : null;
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
			const live = TALK_CALL_ID.test(f.call_id) && this.live.has(f.call_id);
			const gen = this.enrollment();
			if (TALK_CALL_ID.test(f.call_id) && this.answerCap(f.call_id, gen)) {
				// F54 ISC-583: what is asked in the app is answered in the app, never by
				// text. The answer is stored first, then shown and read by the open conversation; with none open it is
				// shown and read at his next one. It leaves the store only when the phone reports it on its screen.
				const stored = this.waiting.put(f.text, Date.now(), gen);
				if (live) await this.env.TALK.get(this.env.TALK.idFromName(f.call_id)).deliver(f.text, stored).catch(() => false);
				this.auditEvent("talk_answer", { to: live ? "conversation" : "waiting" });
			} else {
				// The phone line (F29), and an app build that cannot show answers: read when live, and always texted.
				if (!TALK_CALL_ID.test(f.call_id)) await this.env.CALL.get(this.env.CALL.idFromName(f.call_id)).deliver(f.text).catch(() => false);
				else if (live) await this.env.TALK.get(this.env.TALK.idFromName(f.call_id)).deliver(f.text).catch(() => false);
				await this.core.queueText(`📞 ${f.text}`);
			}
		}
		// F54 ISC-580: the Mac's picture of the day. Kept for the next conversation and given to the live one it was built for.
		// A picture dated ahead of this clock is refused: it would shut out every later one and never look old.
		if (f?.type === "talk_pack" && typeof f.text === "string" && f.text.trim() && f.text.length <= 40_000 && typeof f.at === "number" && f.at <= Date.now() + 60_000) {
			const tz = typeof f.tz === "string" && /^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2})$/.test(f.tz) ? f.tz : null;
			// A picture that arrives late never replaces a newer one.
			this.ctx.storage.sql.exec("INSERT INTO talk_pack (id, text, at, tz) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text, at = excluded.at, tz = excluded.tz WHERE excluded.at >= talk_pack.at", f.text, f.at, tz);
			// F55 ISC-1382: a picture sent for one conversation goes to it; one the Mac sends on its own (a refresh after
			// something happened) goes to every conversation open now, so a live one hears of it from its next turn.
			const targets = typeof f.call_id === "string"
				? (TALK_CALL_ID.test(f.call_id) && this.live.has(f.call_id) ? [f.call_id] : [])
				: (this.ctx.storage.sql.exec("SELECT call_id FROM talk_live").toArray() as { call_id: string }[]).map(r => r.call_id).filter(id => TALK_CALL_ID.test(id));
			for (const id of targets) await this.env.TALK.get(this.env.TALK.idFromName(id)).setPack({ text: f.text, at: f.at, ...(tz ? { tz } : {}) }).catch(() => {});
		}
		// F54 ISC-1368: the Mac's guard is waiting on his tap on Approve; the card goes to the open conversation, or comes down.
		if ((f?.type === "talk_confirm" || f?.type === "talk_confirm_clear") && typeof f.call_id === "string" && TALK_CALL_ID.test(f.call_id) && this.live.has(f.call_id)) {
			const talk = this.env.TALK.get(this.env.TALK.idFromName(f.call_id));
			if (f.type === "talk_confirm") await talk.confirm({ hold: f.hold, title: f.title, text: f.text, expires_at: f.expires_at }).catch(() => false);
			else await talk.confirmClear(f.hold).catch(() => {});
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
		// ISC-1366: every socket this Worker accepts says how it wants binary frames, never the runtime's default.
		(server as unknown as { binaryType: string }).binaryType = "arraybuffer";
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
