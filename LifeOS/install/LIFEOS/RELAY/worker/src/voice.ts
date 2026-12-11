// The phone line's front door (Relay ISA F29, F44), without Cloudflare: who may get through, the TwiML that connects an
// allowed call to the talker, the short-lived single-use token that proves the relay socket belongs to that call, the
// signed links Twilio fetches {{DA_NAME}}'s lines from, the mu-law WAV those lines are served as, the lock that two failed
// passphrase calls set, and the spoken passphrase check against the same salted hash the text countersign uses.
import { safeEqual } from "./sig";
import { pronounce } from "../../../TOOLS/PronounceCore";
import { OPENING_CONTEXT, withPace } from "../../../TOOLS/ElevenPace";
import { invariant } from "../../../TOOLS/Invariant";

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array): string => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const randomHex = (bytes: number): string => hex(crypto.getRandomValues(new Uint8Array(bytes)));

async function sha256Hex(s: string): Promise<string> {
	return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** The carrier's top caller-ID grade. */
export const STIR_PASS_A = "TN-Validation-Passed-A";

/** How a call's caller ID arrived: A-attested, with no grade, or forwarded by the Linq line (its grade is the forwarder's). */
export type Stir = "A" | "absent" | "forwarded";
export type Admission = { allow: true; stir: Stir } | { allow: false; reason: "not-allowlisted" | "stir-not-A" | "stir-failed" };

/**
 * ISC-389, ISC-472: admit configured caller numbers. Direct calls must carry grade A when attested. Forwarding
 * carriers can re-sign calls at a lower grade. Refuse failed verification and shorten the passphrase window for
 * calls admitted without grade A.
 */
export function admitCall(params: Record<string, string>, principalHandles: string): Admission {
	const principals = principalHandles.split(",").map(s => s.trim()).filter(Boolean);
	const from = params.From ?? params.Caller ?? "";
	if (!from || !principals.includes(from)) return { allow: false, reason: "not-allowlisted" };
	const verstat = params.StirVerstat;
	if (params.ForwardedFrom) {
		if (verstat && /Failed/i.test(verstat)) return { allow: false, reason: "stir-failed" };
		return { allow: true, stir: "forwarded" };
	}
	if (verstat && verstat !== STIR_PASS_A) return { allow: false, reason: "stir-not-A" };
	return { allow: true, stir: verstat ? "A" : "absent" };
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function refuseTwiml(): string {
	return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>This number is not taking calls.</Say><Hangup/></Response>`;
}

/**
 * A greeting is optional: when {{DA_NAME}} speaks in ElevenLabs, the Worker plays it once the socket is up instead.
 * `parameters` reach the relay socket's setup message as customParameters (the call token's parts, ISC-471).
 */
export function connectTwiml(o: { relayUrl: string; parameters: Record<string, string>; greeting?: string; ttsProvider: string; voice: string }): string {
	const attrs = [
		`url="${xml(o.relayUrl)}"`, ...(o.greeting ? [`welcomeGreeting="${xml(o.greeting)}"`, `welcomeGreetingInterruptible="speech"`] : []),
		`language="en-US"`, `ttsProvider="${xml(o.ttsProvider)}"`, `voice="${xml(o.voice)}"`,
		// ISC-395: Deepgram, named explicitly. Older accounts default to Google, which mis-hears spoken
		// passphrases.
		`transcriptionProvider="Deepgram"`, `speechModel="nova-3-general"`,
		`interruptible="speech"`, `interruptSensitivity="medium"`, `profanityFilter="false"`,
		// ISC-472: a "yeah" or "mm-hm" while {{DA_NAME}} talks is feedback, not a turn; it no longer cuts him off mid-line.
		`ignoreBackchannel="true"`,
		// F41: partial transcripts show whether Twilio hears the caller at all, and call-core already holds a passphrase miss while one is in flight.
		`partialPrompts="true"`,
		// F42: Twilio's default since May 2025 is `none`, which holds the caller's words back while it believes {{DA_NAME}} is
		// speaking; one play it thinks is unfinished then silences the call. Speech always reaches us, and Twilio says
		// when it thinks {{DA_NAME}} starts and stops speaking, so a stuck "speaking" state is on the record.
		`reportInputDuringAgentSpeech="speech"`, `events="speaker-events tokens-played"`,
	].join(" ");
	const params = Object.entries(o.parameters).map(([k, v]) => `<Parameter name="${xml(k)}" value="${xml(v)}"/>`).join("");
	return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay ${attrs}>${params}</ConversationRelay></Connect></Response>`;
}

// ── Keys (ISC-471): one secret, two derived keys, so a call token can never pass as an audio link or the reverse ──

export const CALL_TOKEN_INFO: string = "relay-call-token";
export const SAY_LINK_INFO = "relay-say-link";
const HKDF_SALT = enc.encode("lifeos-tex/f44");

/** HKDF-SHA256(secret, info): 32 bytes. Exported so a test can show the two purposes get different keys. */
export async function derivedKeyBytes(secret: string, info: string): Promise<Uint8Array> {
	if (!secret) throw new Error("no bridge secret configured");
	const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: enc.encode(info) }, base, 256));
}

const keyMemo = new Map<string, Promise<CryptoKey>>();
function derivedKey(secret: string, info: string): Promise<CryptoKey> {
	const k = `${info}\u0000${secret}`;
	let p = keyMemo.get(k);
	if (!p) {
		p = derivedKeyBytes(secret, info).then(b => crypto.subtle.importKey("raw", b, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]));
		// A failed derivation is not remembered, so a later call with the secret set does not inherit the failure.
		p.catch(() => keyMemo.delete(k));
		keyMemo.set(k, p);
	}
	return p;
}

async function mac(secret: string, info: string, data: string): Promise<string> {
	return hex(await crypto.subtle.sign("HMAC", await derivedKey(secret, info), enc.encode(data)));
}

const CALL_SID = /^CA[0-9a-f]{32}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const EPOCH = /^\d{1,12}$/;

// ── The relay socket's call token (ISC-471) ──

/** Seconds a call token lives after its TwiML is issued. Twilio opens the socket within a second or two. */
export const CALL_TOKEN_TTL_S = 60;

/** The parts Twilio carries into the setup message as <Parameter>s. `stir` is signed too, so it cannot be raised. */
export interface CallTokenParts { token: string; exp: string; nonce: string; stir: Stir }

export async function issueCallToken(secret: string, callSid: string, stir: Stir, nowMs: number): Promise<CallTokenParts> {
	const exp = String(Math.floor(nowMs / 1000) + CALL_TOKEN_TTL_S);
	const nonce = randomHex(16);
	return { token: await mac(secret, CALL_TOKEN_INFO, `call:${callSid}:${exp}:${nonce}:${stir}`), exp, nonce, stir };
}

export type CallTokenCheck = { ok: true; nonce: string; stir: Stir } | { ok: false; why: "malformed" | "signature" | "expired" };

/**
 * A setup's customParameters checked against the call it claims: shape, signature under the call-token key, then
 * expiry. Whether the nonce was used before is the Call object's to check, since only it holds the call's storage.
 */
export async function verifyCallToken(secret: string, callSid: string, p: unknown, nowMs: number): Promise<CallTokenCheck> {
	const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
	const { token, exp, nonce, stir } = o;
	if (!secret || !callSid || typeof token !== "string" || typeof exp !== "string" || typeof nonce !== "string" || typeof stir !== "string") return { ok: false, why: "malformed" };
	if (!HEX64.test(token) || !EPOCH.test(exp) || !HEX32.test(nonce) || !(stir === "A" || stir === "absent" || stir === "forwarded")) return { ok: false, why: "malformed" };
	if (!safeEqual(token, await mac(secret, CALL_TOKEN_INFO, `call:${callSid}:${exp}:${nonce}:${stir}`))) return { ok: false, why: "signature" };
	if (nowMs > Number(exp) * 1000) return { ok: false, why: "expired" };
	return { ok: true, nonce, stir };
}

// ── The audio link Twilio fetches a line from (ISC-467) ──

/**
 * Seconds an audio link stays valid. Twilio fetches a play's link when it reaches that play, and a long answer queues
 * several plays at once, so this is the outer bound; the Call object also refuses any link once its call has ended.
 */
export const SAY_LINK_TTL_S = 600;

/** A link that names the call, an opaque render id and an expiry, signed under the say-link key; never the words. */
export async function sayLink(secret: string, host: string, callSid: string, id: string, nowMs: number): Promise<string> {
	const e = String(Math.floor(nowMs / 1000) + SAY_LINK_TTL_S);
	const t = await mac(secret, SAY_LINK_INFO, `say:${callSid}:${id}:${e}`);
	return `https://${host}/voice/say?c=${encodeURIComponent(callSid)}&i=${id}&e=${e}&t=${t}`;
}

export type SayLinkCheck = { ok: true; callSid: string; id: string } | { ok: false; why: "malformed" | "signature" | "expired" };

export async function verifySayLink(secret: string, params: URLSearchParams, nowMs: number): Promise<SayLinkCheck> {
	const c = params.get("c") ?? "", i = params.get("i") ?? "", e = params.get("e") ?? "", t = params.get("t") ?? "";
	if (!secret || !CALL_SID.test(c) || !HEX32.test(i) || !EPOCH.test(e) || !HEX64.test(t)) return { ok: false, why: "malformed" };
	if (!safeEqual(t, await mac(secret, SAY_LINK_INFO, `say:${c}:${i}:${e}`))) return { ok: false, why: "signature" };
	if (nowMs > Number(e) * 1000) return { ok: false, why: "expired" };
	return { ok: true, callSid: c, id: i };
}

/** An opaque id for one pending render. */
export const renderId = (): string => randomHex(16);

// ── Voice ──

/**
 * ISC-396: {{DA_NAME}}'s call voice is his ElevenLabs voice. ConversationRelay's own ElevenLabs provider cannot reach a private
 * voice, but it plays any audio URL, so each line becomes a link back to this Worker that serves it from ElevenLabs.
 */
export type CallVoice = { kind: "eleven"; voiceId: string };

/**
 * CALL_VOICE must be an ElevenLabs voice in "Eleven:<voice id>" form. Missing or unsupported values return null,
 * and the call is refused with call_voice_unconfigured.
 */
export function parseCallVoice(v: string): CallVoice | null {
	const [provider, rest = ""] = (v || "").split(/:(.*)/s);
	return provider === "Eleven" && rest ? { kind: "eleven", voiceId: rest } : null;
}

/** Model used when the ELEVENLABS_MODEL secret is absent: the low-latency model {{DA_NAME}}'s closers use. */
export const DEFAULT_ELEVEN_MODEL = "eleven_v4_turbo";
/**
 * ISC-466: what Twilio's play frame gets. The phone line is 8 kHz mu-law, so ElevenLabs renders exactly that and Twilio
 * plays it without an MP3 decode or a resample (Twilio <Play> docs: other files "potentially sound worse than files
 * that are in lossless 8kbps formats"). Replaces ISC-404's and ISC-457's mp3_44100_192.
 */
export const ELEVEN_OUTPUT_FORMAT = "ulaw_8000";

/** The ElevenLabs endpoint for one call line. */
export function elevenSayUrl(cv: Extract<CallVoice, { kind: "eleven" }>, format: string = ELEVEN_OUTPUT_FORMAT): string {
	return `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cv.voiceId)}?output_format=${format}`;
}

/** The MP3 format the line used before F44, kept as the one-secret way back (CALL_AUDIO=mp3) if a carrier refuses mu-law WAV. */
export const MP3_OUTPUT_FORMAT = "mp3_44100_192";
/** The call audio format: mu-law (ISC-466) unless the CALL_AUDIO secret says "mp3". */
export function callAudioFormat(raw: string | undefined): string { return (raw ?? "").trim().toLowerCase() === "mp3" ? MP3_OUTPUT_FORMAT : ELEVEN_OUTPUT_FORMAT; }

/** The voice settings the ELEVENLABS_VOICE_SETTINGS secret carries (deploy.ts pushes [da.voices.main]'s); missing or malformed is none. */
export function callVoiceSettings(raw: string | undefined): Record<string, unknown> | undefined {
	if (!raw) return undefined;
	try {
		const j = JSON.parse(raw) as unknown;
		return j && typeof j === "object" && !Array.isArray(j) && Object.keys(j).length ? (j as Record<string, unknown>) : undefined;
	} catch { return undefined; }
}

/** The main voice's pace from the ELEVENLABS_VOICE_PACE secret ({"pace": "..."}; deploy.ts pushes it); missing or malformed is none. */
export function callVoicePace(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	try {
		const j = JSON.parse(raw) as { pace?: unknown };
		return typeof j?.pace === "string" && j.pace.trim() ? j.pace.trim() : undefined;
	} catch { return undefined; }
}

/**
 * The principal's pronunciation rules as the PRONUNCIATIONS secret carries them (deploy.ts pushes USER/PRINCIPAL/
 * PRONUNCIATIONS.json), parsed once per value; missing or malformed is no rules, so a call never fails on them.
 */
let rulesMemo: { raw: string; map: Record<string, string> } = { raw: "", map: {} };
export function callPronunciations(raw: string | undefined): Record<string, string> {
	if (!raw) return {};
	if (rulesMemo.raw === raw) return rulesMemo.map;
	let map: Record<string, string> = {};
	try {
		const j = JSON.parse(raw) as unknown;
		if (j && typeof j === "object" && !Array.isArray(j)) map = Object.fromEntries(Object.entries(j as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>;
	} catch { /* malformed: no rules */ }
	rulesMemo = { raw, map };
	return map;
}

/**
 * The ElevenLabs request body for one call line: the main voice's pace merged the way ElevenTTS merges it (one shared
 * rule, ElevenPace.ts), then the one LifeOS pronunciation pass (Relay ISC-405), and the neighbouring lines as context
 * so a sentence rendered on its own still sounds like the middle of a reply (ISC-466). No speed: v4 ignores it.
 */
export function elevenSayBody(
	line: string, model: string | undefined, settings: Record<string, unknown> | undefined, rules: Record<string, string> = {},
	o: { pace?: string; previous?: string; next?: string } = {},
): Record<string, unknown> {
	const text = withPace(line, o.pace);
	return {
		text: pronounce(text, rules), model_id: model || DEFAULT_ELEVEN_MODEL,
		...(settings ? { voice_settings: settings } : {}),
		// A call's first line has no previous line; it still never starts cold (ElevenLabs voice ISA ISC-46).
		previous_text: o.previous || OPENING_CONTEXT,
		...(o.next ? { next_text: o.next } : {}),
	};
}

// ── The served audio: 8 kHz mu-law in a WAV container (ISC-466) ──

export const MULAW_RATE = 8000;
const WAV_HEADER_BYTES = 58;

/**
 * Raw 8-bit mu-law samples as a WAVE_FORMAT_MULAW file: RIFF, an 18-byte fmt chunk (tag 7, mono, 8000 Hz, 8000 bytes/s,
 * block align 1, 8 bits, cbSize 0), the fact chunk non-PCM formats carry (sample count), then data, padded to even.
 */
export function mulawWav(samples: Uint8Array): Uint8Array {
	const n = samples.byteLength, pad = n & 1;
	const out = new Uint8Array(WAV_HEADER_BYTES + n + pad);
	const v = new DataView(out.buffer);
	const ascii = (at: number, s: string) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
	ascii(0, "RIFF"); v.setUint32(4, WAV_HEADER_BYTES - 8 + n + pad, true); ascii(8, "WAVE");
	ascii(12, "fmt "); v.setUint32(16, 18, true);
	v.setUint16(20, 7, true); v.setUint16(22, 1, true); v.setUint32(24, MULAW_RATE, true); v.setUint32(28, MULAW_RATE, true);
	v.setUint16(32, 1, true); v.setUint16(34, 8, true); v.setUint16(36, 0, true);
	ascii(38, "fact"); v.setUint32(42, 4, true); v.setUint32(46, n, true);
	ascii(50, "data"); v.setUint32(54, n, true);
	out.set(samples, WAV_HEADER_BYTES);
	return out;
}

const isRiff = (b: Uint8Array) => b.byteLength >= 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WAVE";

/** ElevenLabs' ulaw_8000 body as a playable WAV: raw samples get the header; a body that already is a WAV passes as is. */
export function asMulawWav(body: Uint8Array): Uint8Array { return isRiff(body) ? body : mulawWav(body); }

// ── Rendering a line (ISC-467, ISC-468) ──

export type ElevenResult = { ok: true; bytes: Uint8Array } | { ok: false; status: number; error?: string };
export type Render = { ok: true; wav: Uint8Array; from: "eleven" | "cache" } | { ok: false; status: number; error?: string; empty?: true };

/** One place a rendered fixed line is kept. get resolves null on a miss. */
export interface VoiceCacheTier { get(key: string): Promise<Uint8Array | null>; put(key: string, wav: Uint8Array): Promise<void> }

export interface LineVoice { voiceId: string; model?: string; settings?: Record<string, unknown>; pace?: string; rules: Record<string, string>; format?: string }

export interface LineRenderDeps {
	/** One ElevenLabs request for this body; never rejects (a failure is a value). */
	eleven: (body: Record<string, unknown>) => Promise<ElevenResult>;
	/** Fixed-line caches, fastest first. */
	cache: VoiceCacheTier[];
	diag?: (event: string, data: Record<string, unknown>) => void;
}

/**
 * The fixed lines {{DA_NAME}} says on every call (greeting, passphrase replies, ask-again, filler, recovery, goodbye), and each
 * sentence of them, since a line is played sentence by sentence. Only text in this set is ever cached: every other line
 * can carry a private answer from the Mac.
 */
export function fixedLineSet(lines: string[]): Set<string> {
	return new Set(lines.filter(l => typeof l === "string" && l.trim()).flatMap(l => [l, ...sentences(l)]));
}

/** The cache key: everything that changes the audio (the exact request body, the voice and the format), hashed. */
export async function fixedLineKey(body: Record<string, unknown>, voiceId: string, format = ELEVEN_OUTPUT_FORMAT): Promise<string> {
	return sha256Hex(JSON.stringify({ voiceId, format, body }));
}

function toRender(r: ElevenResult, format: string = ELEVEN_OUTPUT_FORMAT): Render {
	if (!r.ok) return { ok: false, status: r.status, ...(r.error ? { error: r.error } : {}) };
	if (r.bytes.byteLength === 0) return { ok: false, status: 200, empty: true };
	return { ok: true, wav: format.startsWith("ulaw") ? asMulawWav(r.bytes) : r.bytes, from: "eleven" };
}

/**
 * One call line, rendered. A fixed line renders with no neighbouring context (so every call's copy is the same audio)
 * and is looked up in each cache tier first; a hit fills the faster tiers it missed, a fresh render fills them all.
 * Never rejects: a failure is a Render the /voice/say answer turns into a 502.
 */
export async function renderCallLine(line: string, ctx: { previous?: string; next?: string }, fixed: boolean, v: LineVoice, d: LineRenderDeps): Promise<Render> {
	const body = elevenSayBody(line, v.model, v.settings, v.rules, fixed ? { pace: v.pace } : { pace: v.pace, ...ctx });
	const format = v.format ?? ELEVEN_OUTPUT_FORMAT;
	if (!fixed) return toRender(await d.eleven(body), format);
	const key = await fixedLineKey(body, v.voiceId, format);
	const fail = (op: string, tier: number) => (e: unknown) => { d.diag?.("voice_cache_failed", { op, tier, error: String(e).slice(0, 120) }); return null; };
	const fill = (tiers: number, wav: Uint8Array) => { for (let j = 0; j < tiers; j++) void d.cache[j]!.put(key, wav).catch(fail("put", j)); };
	for (let i = 0; i < d.cache.length; i++) {
		const hit = await d.cache[i]!.get(key).catch(fail("get", i));
		if (hit && hit.byteLength > (format.startsWith("ulaw") ? WAV_HEADER_BYTES : 0)) { fill(i, hit); return { ok: true, wav: hit, from: "cache" }; }
	}
	const r = toRender(await d.eleven(body), format);
	if (r.ok) fill(d.cache.length, r.wav);
	return r;
}

/** The renders a call has started, by opaque id. Bounded: a call keeps its most recent lines only. */
export class LineRenders {
	private readonly m = new Map<string, Promise<Render>>();
	constructor(private readonly max = 64) {}
	add(p: Promise<Render>): string {
		const id = renderId();
		this.m.set(id, p);
		while (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
		return id;
	}
	get(id: string): Promise<Render> | undefined { return this.m.get(id); }
	clear(): void { this.m.clear(); }
	get size(): number { return this.m.size; }
}

export type SayAnswer =
	| { status: 200; body: Uint8Array | null; headers: Record<string, string> }
	| { status: 403; why: "ended" | "unknown" }
	| { status: 502; failure: Record<string, unknown> };

/**
 * What a verified /voice/say request gets from its call: nothing once the call has ended or for an id the call never
 * issued, headers alone for a HEAD (which never waits on or starts a render), else the line's WAV with its length.
 */
export async function answerSay(method: "GET" | "HEAD", live: boolean, render: Promise<Render> | undefined, format: string = ELEVEN_OUTPUT_FORMAT): Promise<SayAnswer> {
	if (!live) return { status: 403, why: "ended" };
	if (!render) return { status: 403, why: "unknown" };
	const type = format.startsWith("ulaw") ? "audio/wav" : "audio/mpeg";
	if (method === "HEAD") return { status: 200, body: null, headers: { "Content-Type": type, "Cache-Control": "no-store" } };
	const r = await render;
	if (!r.ok) return { status: 502, failure: { status: r.status, ...(r.error ? { error: r.error } : {}), ...(r.empty ? { empty: true } : {}) } };
	return { status: 200, body: r.wav, headers: { "Content-Type": isRiff(r.wav) ? "audio/wav" : "audio/mpeg", "Content-Length": String(r.wav.byteLength), "Cache-Control": "no-store" } };
}

// ── The line lock (ISC-470) ──

export const LOCK_AFTER_FAILED_CALLS = 2;
export const LOCK_WINDOW_MS = 24 * 60 * 60_000;
/** Plain and true: the line reopens only from the Mac (deploy.ts call-unlock, or the bridge's call_unlock frame). */
export const LOCKED_TEXT = "Your phone line is locked after two failed passphrase calls. It stays locked until it's reopened from your Mac.";

/** The Worker route the Mac reopens the line on, from the bridge's inbox URL (wss://<host>/bridge). */
export function callUnlockUrl(inboxUrl: string): string {
	const u = new URL(inboxUrl);
	invariant(u.protocol === "wss:" || u.protocol === "https:", "callUnlockUrl: the inbox URL is not wss or https");
	return `https://${u.host}/bridge/call-unlock`;
}

export interface LockStore {
	failures(): number[];
	addFailure(at: number): void;
	dropFailuresBefore(at: number): void;
	clearFailures(): void;
	lockedAt(): number | undefined;
	setLockedAt(at: number | undefined): void;
}

/**
 * Two calls in 24 h that end without the passphrase lock the line until the bridge unlocks it. The lock never lapses
 * on its own, and an unlock forgets the failures behind it, so the next miss starts a fresh count.
 */
export class CallLock {
	constructor(private readonly s: LockStore, private readonly now: () => number = Date.now) {}

	locked(): boolean { return this.s.lockedAt() !== undefined; }

	/** One call ended without the passphrase. True only when this one engaged the lock, so {{PRINCIPAL_NAME}} is texted once per lock. */
	recordFailure(): boolean {
		const now = this.now();
		invariant(Number.isFinite(now) && now > 0, "CallLock.recordFailure: clock returned a non-positive time");
		this.s.dropFailuresBefore(now - LOCK_WINDOW_MS);
		this.s.addFailure(now);
		if (this.locked() || this.s.failures().length < LOCK_AFTER_FAILED_CALLS) return false;
		this.s.setLockedAt(now);
		return true;
	}

	/** Reopen the line; true when it was locked. */
	unlock(): boolean {
		const was = this.locked();
		this.s.setLockedAt(undefined);
		this.s.clearFailures();
		return was;
	}
}

// ── Speech ──

/** Text split into short spoken lines at sentence ends, so the first one plays while the rest render. */
export function sentences(text: string, max = 280): string[] {
	const out: string[] = [];
	for (const part of text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? []) {
		let p = part.trim();
		while (p.length > max) { const cut = p.lastIndexOf(" ", max) > 0 ? p.lastIndexOf(" ", max) : max; out.push(p.slice(0, cut).trim()); p = p.slice(cut).trim(); }
		if (p) out.push(p);
	}
	return out;
}

/** "<salt>:<sha256 hex>" → its parts; the hash is the last 64 hex characters, so a salt may hold a colon. */
export function splitPassphraseCheck(v: string): { salt: string; hash: string } {
	const m = v.match(/^(.*):([0-9a-f]{64})$/i);
	return m ? { salt: m[1]!, hash: m[2]!.toLowerCase() } : { salt: "", hash: "" };
}

/** The text countersign's normalization (hooks/lib/texting-guard-core.ts normalizePhrase). */
export function normalizePhrase(s: string): string { return s.toLowerCase().replace(/[^a-z0-9]/g, ""); }

/**
 * ISC-390: compare the salted hash of the normalized passphrase. Speech recognition can include surrounding
 * words, so check consecutive runs of up to 12 words.
 */
export async function passphraseMatches(spoken: string, hashHex: string, salt = ""): Promise<boolean> {
	if (!hashHex) return false;
	const words = spoken.split(/\s+/).map(normalizePhrase).filter(Boolean).slice(0, 40);
	for (let i = 0; i < words.length; i++) {
		let joined = "";
		for (let j = i; j < Math.min(words.length, i + 12); j++) {
			joined += words[j];
			if (safeEqual(await sha256Hex(`${salt}${joined}`), hashHex.toLowerCase())) return true;
		}
	}
	return false;
}
