// Who may open the app door (Relay ISA F54), without Cloudflare: the phone holds a P-256 key in its Secure Enclave,
// enrolls the public half once with a one-time code, and signs every connection over its session id and the time.
// Nothing here is a shared secret: the Worker stores only the public key, and a signature is good for one session id
// inside a short window, so a captured request opens nothing later.
import { safeEqual } from "./sig";

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array): string => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");

/** How far the phone's clock may sit from the Worker's. */
export const TALK_SKEW_MS = 60_000;
/** How long a pairing code, and the window pairing is open for, last. */
export const PAIR_TTL_MS = 10 * 60_000;
export const PAIR_CODE = /^\d{8}$/;
/** A session id as the phone sends it: a uuid in either case. It is signed exactly as sent. */
export const SID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const KEY_ID = /^[0-9a-f]{64}$/;
const EPOCH_MS = /^\d{13}$/;

/** The call id a talk session carries to the Mac and the record: never shaped like a Twilio call sid. */
export const talkCallId = (sid: string): string => `KV${sid.toLowerCase().replace(/-/g, "")}`;
export const TALK_CALL_ID = /^KV[0-9a-f]{32}$/;

export const connectMessage = (sid: string, time: string): string => `talk:${sid}:${time}`;
export const pairMessage = (time: string): string => `pair:${time}`;

export function fromBase64(s: string): Uint8Array | null {
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
	try { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); } catch { return null; }
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

/** The id of a public key: the hash of its 65 uncompressed bytes. */
export const keyIdOf = (publicKey: Uint8Array): Promise<string> => sha256Hex(publicKey);

/**
 * An ECDSA signature as iOS writes it (DER: SEQUENCE of two INTEGERs) turned into the 64 raw bytes WebCrypto checks.
 * Anything that is not exactly that shape is null.
 */
export function derToRaw(der: Uint8Array): Uint8Array | null {
	if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
	let at = 2;
	const out = new Uint8Array(64);
	for (let part = 0; part < 2; part++) {
		if (der[at] !== 0x02) return null;
		const len = der[at + 1]!;
		at += 2;
		if (len < 1 || len > 33 || at + len > der.length) return null;
		let int = der.subarray(at, at + len);
		at += len;
		if (int.length === 33) { if (int[0] !== 0) return null; int = int.subarray(1); }
		out.set(int, part * 32 + (32 - int.length));
	}
	return at === der.length ? out : null;
}

/** True when `sigDerB64` is the key's signature of `message`. Never throws. */
export async function verifyP256(publicKey: Uint8Array, message: string, sigDerB64: string): Promise<boolean> {
	try {
		if (publicKey.length !== 65 || publicKey[0] !== 4) return false;
		const der = fromBase64(sigDerB64);
		const raw = der && derToRaw(der);
		if (!raw) return false;
		const key = await crypto.subtle.importKey("raw", publicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
		return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, enc.encode(message));
	} catch { return false; }
}

export interface EnrolledKey { keyId: string; publicKey: string }
export type ConnectCheck = { ok: true; time: number } | { ok: false; why: "malformed" | "not-enrolled" | "unknown-key" | "skew" | "signature" };
export type ConnectHeaders = { keyId: string | null; time: string | null; sig: string | null };

/** The shape a connection's headers must have before anything is looked up for it. */
export const wellFormedConnect = (h: ConnectHeaders, sid: string): boolean =>
	!!h.keyId && !!h.time && !!h.sig && KEY_ID.test(h.keyId) && EPOCH_MS.test(h.time) && SID.test(sid) && h.sig.length <= 128;

/** One connection's headers checked against the enrolled phone: shape, the key, the clock, then the signature. */
export async function checkConnect(h: ConnectHeaders, sid: string, enrolled: EnrolledKey | null, nowMs: number): Promise<ConnectCheck> {
	if (!wellFormedConnect(h, sid) || !h.keyId || !h.time || !h.sig) return { ok: false, why: "malformed" };
	if (!enrolled) return { ok: false, why: "not-enrolled" };
	if (!safeEqual(h.keyId, enrolled.keyId)) return { ok: false, why: "unknown-key" };
	const time = Number(h.time);
	if (Math.abs(nowMs - time) > TALK_SKEW_MS) return { ok: false, why: "skew" };
	const pub = fromBase64(enrolled.publicKey);
	if (!pub || !(await verifyP256(pub, connectMessage(sid, h.time), h.sig))) return { ok: false, why: "signature" };
	return { ok: true, time };
}

export type PairCheck = { ok: true; keyId: string; publicKey: string; approveKey?: string } | { ok: false; why: "malformed" | "skew" | "signature" };
/** F54 ISC-1377: what the approval key signs at pairing, binding it to this request's device key. */
export const pairApproveMessage = (time: string, publicKey: string): string => `pair-approve:${time}:${publicKey}`;

/** A pairing request: a public key and proof the sender holds its private half. It carries no secret and by itself
 *  grants nothing: the Mac must approve the code the Worker issues for that key. */
export async function checkPair(body: unknown, nowMs: number): Promise<PairCheck> {
	const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	const { public_key, time, sig } = b;
	if (typeof public_key !== "string" || public_key.length > 128 || typeof sig !== "string" || sig.length > 128) return { ok: false, why: "malformed" };
	const t = typeof time === "number" ? String(time) : typeof time === "string" ? time : "";
	if (!EPOCH_MS.test(t)) return { ok: false, why: "malformed" };
	const pub = fromBase64(public_key);
	if (!pub || pub.length !== 65 || pub[0] !== 4) return { ok: false, why: "malformed" };
	if (Math.abs(nowMs - Number(t)) > TALK_SKEW_MS) return { ok: false, why: "skew" };
	if (!(await verifyP256(pub, pairMessage(t), sig))) return { ok: false, why: "signature" };
	// F54 ISC-1377: an approval key, when sent, must be a different point that proves it signed this request; it is
	// carried to the Mac only through the pairing he approves.
	const { approve_key, approve_sig } = b;
	if (approve_key === undefined && approve_sig === undefined) return { ok: true, keyId: await keyIdOf(pub), publicKey: public_key };
	if (typeof approve_key !== "string" || approve_key.length > 128 || typeof approve_sig !== "string" || approve_sig.length > 128 || approve_key === public_key) return { ok: false, why: "malformed" };
	const apub = fromBase64(approve_key);
	if (!apub || apub.length !== 65 || apub[0] !== 4) return { ok: false, why: "malformed" };
	if (!(await verifyP256(apub, pairApproveMessage(t, public_key), approve_sig))) return { ok: false, why: "signature" };
	return { ok: true, keyId: await keyIdOf(pub), publicKey: public_key, approveKey: approve_key };
}

/** Eight digits, uniform. The code only names a waiting key to the Mac; knowing it opens nothing without that key. */
export function newPairCode(): string {
	const u = new Uint32Array(1);
	do crypto.getRandomValues(u); while (u[0]! >= 4_200_000_000);
	return String(u[0]! % 100_000_000).padStart(8, "0");
}
