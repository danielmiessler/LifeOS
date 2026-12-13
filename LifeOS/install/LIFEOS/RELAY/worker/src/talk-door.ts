// The app door's front desk (Relay ISA F54), without Cloudflare: pairing a phone's key and the one enrolled key over a
// small store the Inbox object backs with its SQL, the route that admits or refuses a connection before anything else
// exists for it (ISC-571), the list of open conversations, and the small rules the Talk object keeps (replay, the
// reconnect window, where an answer goes).
//
// Pairing carries no secret. The phone sends its public key, signed; while the Mac holds pairing open the Worker
// answers with a code bound to that key; he reads the code to {{DA_NAME}} on a channel he already trusts; the Mac approves it.
// Whoever sees the code gains nothing, because the code only names a key whose private half never leaves his phone.
import { checkConnect, checkPair, newPairCode, PAIR_CODE, PAIR_TTL_MS, SID, wellFormedConnect, type EnrolledKey } from "./talk-auth";
import type { TalkHeaders } from "./names";

export interface Pending { keyId: string; publicKey: string; code: string; createdAt: number; expiresAt: number; /** F54 ISC-1377 */ approveKey?: string }

export interface DoorStore {
	/** Requests still waiting at `now`, oldest first. */
	pending(now: number): Pending[];
	putPending(p: Pending): void;
	dropPendingBefore(now: number): void;
	dropAllPending(): void;
	/** Until when pairing is open; 0 when shut. */
	window(): number;
	setWindow(until: number): void;
	clearKey(): void;
	key(): EnrolledKey | null;
	setKey(k: EnrolledKey, at: number): void;
	/** The enrollment's generation: it goes up every time the enrolled key is set or forgotten, and never comes down. */
	gen(): number;
	setGen(gen: number): void;
}

/** How many new keys may start waiting in any one minute. A key already waiting is always answered. */
export const NEW_PER_MINUTE = 10;
/** How many keys may wait at once. Pairing is open for ten minutes and takes at most NEW_PER_MINUTE new keys a minute,
 *  so the list cannot fill inside one opening: nobody can crowd his phone out by taking every place. Past it a new
 *  request is refused, never an older one pushed out. */
export const MAX_PENDING = 128;

export type PairResult =
	| { ok: true; state: "enrolled"; keyId: string }
	| { ok: true; state: "pending"; code: string; expiresAt: number }
	| { ok: false; why: "malformed" | "skew" | "signature" | "closed" | "full" | "busy" };

/** F54 ISC-583: the Mac's answers to requests made in the app. Each is stored whole when it arrives, under the
 *  enrollment it was asked under, and leaves only when a conversation reports the phone showed it. Reading the list
 *  removes nothing, nothing is dropped for its age, and a phone enrolled later is never handed one. */
export const WAITING_BATCH = 20;
export interface WaitingStore {
	add(text: string, at: number, gen: number): number;
	oldest(limit: number, gen: number): { id: number; text: string }[];
	strays(gen: number): { id: number; text: string }[];
	remove(id: number): void;
}
type SqlExec = (query: string, ...params: (string | number)[]) => { toArray(): unknown[] };
/** The store over `talk_waiting (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, at INTEGER, gen INTEGER)`. */
export function sqlWaitingStore(exec: SqlExec): WaitingStore {
	return {
		add: (text, at, gen) => Number((exec("INSERT INTO talk_waiting (text, at, gen) VALUES (?, ?, ?) RETURNING id", text, at, gen).toArray()[0] as { id: number }).id),
		oldest: (limit, gen) => exec("SELECT id, text FROM talk_waiting WHERE gen = ? ORDER BY id LIMIT ?", gen, limit).toArray() as { id: number; text: string }[],
		strays: gen => exec("SELECT id, text FROM talk_waiting WHERE gen <> ? ORDER BY id", gen).toArray() as { id: number; text: string }[],
		remove: id => { exec("DELETE FROM talk_waiting WHERE id = ?", id); },
	};
}
export class WaitingAnswers {
	constructor(private readonly s: WaitingStore) {}
	put(text: string, now: number, gen: number): number { return this.s.add(text, now, gen); }
	/** The oldest answers of this enrollment not yet reported shown. More than a batch wait for the conversation after. */
	open(gen: number): { id: number; text: string }[] { return this.s.oldest(WAITING_BATCH, gen); }
	/** Answers stored under any other enrollment. The caller sends them another way and then reports each shown. */
	strays(gen: number): { id: number; text: string }[] { return this.s.strays(gen); }
	shown(ids: unknown): number {
		let n = 0;
		for (const id of Array.isArray(ids) ? ids.slice(0, 100) : []) if (typeof id === "number" && Number.isSafeInteger(id)) { this.s.remove(id); n++; }
		return n;
	}
}

export class TalkDoor {
	constructor(private readonly s: DoorStore) {}

	/** The Mac opens pairing for a while. Outside that time a request stores nothing. */
	openWindow(now: number): number {
		const until = now + PAIR_TTL_MS;
		this.s.setWindow(until);
		return until;
	}

	/** ISC-570: a phone asks to be paired. Its key waits under a code only while the Mac holds pairing open; asking
	 *  again returns the same code, and the enrolled phone is simply told it is enrolled. */
	async request(body: unknown, clock: number | (() => number)): Promise<PairResult> {
		const at = () => typeof clock === "function" ? clock() : clock;
		const c = await checkPair(body, at());
		if (!c.ok) return c;
		// The time everything below is judged by is read after the signature was checked, not before.
		const now = at();
		if (this.s.key()?.keyId === c.keyId) return { ok: true, state: "enrolled", keyId: c.keyId };
		if (now >= this.s.window()) return { ok: false, why: "closed" };
		this.s.dropPendingBefore(now);
		const waiting = this.s.pending(now);
		const mine = waiting.find(p => p.keyId === c.keyId);
		if (mine) return { ok: true, state: "pending", code: mine.code, expiresAt: mine.expiresAt };
		if (waiting.filter(p => p.createdAt > now - 60_000).length >= NEW_PER_MINUTE) return { ok: false, why: "busy" };
		if (waiting.length >= MAX_PENDING) return { ok: false, why: "full" };
		let code = newPairCode();
		while (waiting.some(p => p.code === code)) code = newPairCode();
		const p: Pending = { keyId: c.keyId, publicKey: c.publicKey, code, createdAt: now, expiresAt: Math.min(now + PAIR_TTL_MS, this.s.window()), ...(c.approveKey ? { approveKey: c.approveKey } : {}) };
		this.s.putPending(p);
		return { ok: true, state: "pending", code, expiresAt: p.expiresAt };
	}

	/** ISC-570, ISC-573: the Mac approves the code he read off his phone. Exactly one waiting key must carry it; that
	 *  key replaces the earlier one, every other request is dropped and pairing shuts. */
	approve(code: string, now: number): { ok: true; keyId: string; approveKey?: string } | { ok: false; why: "code" } {
		if (!PAIR_CODE.test(code)) return { ok: false, why: "code" };
		const hit = this.s.pending(now).filter(p => p.code === code);
		if (hit.length !== 1) return { ok: false, why: "code" };
		this.s.setKey({ keyId: hit[0]!.keyId, publicKey: hit[0]!.publicKey }, now);
		this.s.setGen(this.s.gen() + 1);
		this.s.dropAllPending();
		this.s.setWindow(0);
		return { ok: true, keyId: hit[0]!.keyId, ...(hit[0]!.approveKey ? { approveKey: hit[0]!.approveKey } : {}) };
	}

	/** No phone holds the door until one is paired again. */
	revoke(): void { this.s.clearKey(); this.s.setGen(this.s.gen() + 1); this.s.dropAllPending(); this.s.setWindow(0); }

	gen(): number { return this.s.gen(); }

	key(): EnrolledKey | null { return this.s.key(); }
}

/** Where the Mac reaches one of its own app-door routes, from the bridge's inbox address (wss://host/bridge). */
export function talkBridgeUrl(inboxUrl: string, route: "talk-pair-open" | "talk-approve" | "talk-revoke"): string {
	const u = new URL(inboxUrl);
	u.protocol = u.protocol === "ws:" ? "http:" : "https:";
	u.pathname = `/bridge/${route}`;
	u.search = "";
	return u.toString();
}

/** ISC-572: a session takes a connection only when its signed time is later than the last one it took. */
export const laterThan = (last: number | undefined, time: number): boolean => time > (last ?? 0);

/** ISC-588: how long a dropped conversation waits for the same phone to come back. */
export const RECONNECT_MS = 60_000;

/** ISC-600: a record the Inbox did not take is offered again, less and less often, for as long as it takes. */
export const recordRetryMs = (tries: number): number => Math.min(30_000 * 2 ** Math.min(Math.max(tries - 1, 0), 10), 60 * 60_000);

/** The conversations open right now, each under the enrollment generation it was admitted in. This list, in the
 *  Inbox, is the one authority on whether a conversation may go on: admission, every hand-off to the Mac, every answer
 *  and picture sent to a conversation and every reply it gives are checked against it, and pairing a new phone or
 *  revoking empties it in the same step that changes the key. A conversation belongs to the enrollment it began under
 *  and is never carried into another. */
export interface LiveStore {
	live(): { callId: string; gen: number }[];
	add(callId: string, gen: number, at: number): void;
	remove(callId: string): void;
	clear(): void;
	/** The enrollment generation this conversation id was first admitted under, kept after the conversation is over. */
	bound(callId: string): number | undefined;
	bind(callId: string, gen: number, at: number): void;
}

/** How long a conversation may go on sending after the Inbox last said it was on the open list. The Inbox is asked
 *  again every LEASE_RENEW_MS; when it stops saying yes, by a key change or by not answering, the conversation falls
 *  silent on its own when this runs out. Ending every conversation therefore needs no message to arrive: the Inbox
 *  waits this long after the last yes it gave, and then knows none of them can send. */
export const LEASE_MS = 6_000;
export const LEASE_RENEW_MS = 2_000;
/** Allowed for the two objects' clocks running at slightly different rates over one lease. */
export const LEASE_MARGIN_MS = 500;

/** A conversation's side of the lease. */
export class Lease {
	private until = 0;
	constructor(private readonly now: () => number = Date.now) {}
	/** A yes extends the lease from the moment the question was asked: the Inbox cannot have said yes before that, so
	 *  the lease never outlasts the Inbox's yes by more than LEASE_MS, however long the answer took to arrive. */
	granted(askedAt: number): void { this.until = Math.max(this.until, askedAt + LEASE_MS); }
	denied(): void { this.until = 0; }
	held(): boolean { return this.now() < this.until; }
}

/** The Inbox's side: the moment by which no conversation it ever said yes to can still hold a lease. `lastGrant` is
 *  unknown after the Inbox restarted, and then the wait is counted from now, which can only be later. */
export const silentBy = (lastGrant: number | undefined, now: number): number => (lastGrant ?? now) + LEASE_MS + LEASE_MARGIN_MS;

export class LiveTalks {
	constructor(private readonly s: LiveStore, private readonly current: () => { keyId: string; gen: number } | null) {}

	/** A conversation asks to open under the key that signed it. It opens only if that is still the enrolled key and, when
	 *  it has been open before (`owned`), only under the same enrollment it began in. Every other open conversation is
	 *  returned to be ended, since one phone talks in one place. */
	open(callId: string, keyId: string, owned: number | null, now: number): { ok: true; gen: number; replace: string[] } | { ok: false } {
		const cur = this.current();
		if (!cur || cur.keyId !== keyId) return { ok: false };
		if (owned !== null && owned !== cur.gen) return { ok: false };
		// The binding is the Inbox's own: it holds even when the conversation's object lost what it was told.
		const bound = this.s.bound(callId);
		if (bound !== undefined && bound !== cur.gen) return { ok: false };
		this.s.bind(callId, cur.gen, now);
		const replace = this.s.live().filter(r => r.callId !== callId).map(r => r.callId);
		for (const id of replace) this.s.remove(id);
		this.s.add(callId, cur.gen, now);
		return { ok: true, gen: cur.gen, replace };
	}

	/** True while this conversation is on the list under the enrollment that is current now (and, when given, the one the
	 *  caller says it holds). */
	has(callId: string, gen?: number): boolean {
		const cur = this.current();
		return !!cur && (gen === undefined || gen === cur.gen) && this.s.live().some(r => r.callId === callId && r.gen === cur.gen);
	}

	closed(callId: string): void { this.s.remove(callId); }

	/** Every open conversation, taken off the list. Used when the key changes or is revoked. */
	all(): string[] { const ids = this.s.live().map(r => r.callId); this.s.clear(); return ids; }
}

/** A count per minute, held in one isolate: true while under the cap. */
export function minuteGate(cap: number): (now: number) => boolean {
	let minute = 0, n = 0;
	return now => {
		const m = Math.floor(now / 60_000);
		if (m !== minute) { minute = m; n = 0; }
		return ++n <= cap;
	};
}

/** Keeps strangers from costing the Inbox a read each. A caller naming a key that is not the one this isolate last saw
 *  enrolled is answered from that memory, which is refreshed at most every two seconds. A caller naming the enrolled
 *  key is always checked against the Inbox afresh, so a key replaced or revoked a moment ago is never taken on trust. */
export function keyCache(read: () => Promise<EnrolledKey | null>): (wantKeyId: string | null, now: number) => Promise<EnrolledKey | null> {
	let at = 0, key: EnrolledKey | null | undefined, reading: Promise<EnrolledKey | null> | undefined;
	return async (wantKeyId, now) => {
		const stranger = key !== undefined && key?.keyId !== wantKeyId && now >= at && now - at < 2_000;
		if (!stranger) {
			// Callers arriving together share one read.
			reading ??= read().finally(() => { reading = undefined; });
			key = await reading;
			at = now;
		}
		return key ?? null;
	};
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const MAX_PAIR_BYTES = 1_024;

export interface RouteDeps {
	now: () => number;
	/** The enrolled key, for a caller naming `keyId`. Asked only for a well-formed connection. */
	key: (keyId: string | null) => Promise<EnrolledKey | null>;
	pair: (body: unknown) => Promise<PairResult>;
	/** Hands an admitted connection to its conversation. Called only after the signature verified. */
	open: (sid: string, time: number, keyId: string, request: Request) => Promise<Response>;
	audit: (event: string, data?: Record<string, unknown>) => Promise<void> | void;
	/** The signed headers' names, from the install's DA_NAME (names.ts talkHeaders). */
	headers: TalkHeaders;
}

const PAIR_STATUS: Record<string, number> = { closed: 403, full: 429, busy: 429 };

/** Every public /talk/ route. A connection that does not verify gets 401 here and nothing else is ever made for it. */
export async function talkRoute(request: Request, url: URL, d: RouteDeps): Promise<Response> {
	if (request.method === "POST" && url.pathname === "/talk/pair") {
		// The size is refused from the header before a byte is read, and again after, for a sender that lied.
		const declared = Number(request.headers.get("Content-Length") ?? "0");
		if (!Number.isFinite(declared) || declared <= 0 || declared > MAX_PAIR_BYTES) return json({ error: "bad request" }, declared > MAX_PAIR_BYTES ? 413 : 400);
		const raw = await request.text();
		if (raw.length > MAX_PAIR_BYTES) return json({ error: "too large" }, 413);
		let body: unknown;
		try { body = JSON.parse(raw); } catch { return json({ error: "bad request" }, 400); }
		const r = await d.pair(body);
		if (!r.ok) { await d.audit("talk_pair_rejected", { why: r.why }); return json({ error: PAIR_STATUS[r.why] ? r.why : "unauthorized" }, PAIR_STATUS[r.why] ?? 401); }
		if (r.state === "enrolled") return json({ state: "enrolled", key_id: r.keyId });
		return json({ state: "pending", code: r.code, expires_in: Math.max(0, Math.round((r.expiresAt - d.now()) / 1000)) });
	}
	if (request.method === "GET" && url.pathname === "/talk/session") {
		const sid = url.searchParams.get("sid") ?? "";
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
		const h = { keyId: request.headers.get(d.headers.key), time: request.headers.get(d.headers.time), sig: request.headers.get(d.headers.sig) };
		if ([...url.searchParams.keys()].some(k => k !== "sid") || !SID.test(sid) || !wellFormedConnect(h, sid)) { await d.audit("talk_auth_rejected", { why: "malformed" }); return new Response("unauthorized", { status: 401 }); }
		const check = await checkConnect(h, sid, await d.key(h.keyId), d.now());
		if (!check.ok) { await d.audit("talk_auth_rejected", { why: check.why }); return new Response("unauthorized", { status: 401 }); }
		return d.open(sid, check.time, h.keyId!, request);
	}
	return new Response("not found", { status: 404 });
}