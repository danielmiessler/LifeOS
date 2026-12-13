// One phone call with {{DA_NAME}} (Relay ISA F29, remade by F44), without Cloudflare: the Call Durable Object wires it to Twilio's
// ConversationRelay socket, the model, the passphrase check and the inbox. Twilio hears the caller; {{DA_NAME}} speaks through
// Twilio's voice, or on ElevenLabs as audio links when CALL_VOICE names an ElevenLabs voice (ISC-396).
//
// Nothing reaches the model, and nothing reaches the Mac, until the caller has spoken the passphrase (ISC-390).
// After that a fast model holds the conversation and hands any real request to the Mac as a turn in {{PRINCIPAL_NAME}}'s
// thread (ISC-391); the Mac's answer is spoken when it comes back. The passphrase itself is never stored.
//
// F44: history holds what {{PRINCIPAL_NAME}} heard, not what the model wrote. A reply that stopped for any reason other than a
// finished turn or a tool call is dropped and retried once; a prompt that finds {{DA_NAME}} still silent gets a short filler; an
// interrupt rewrites the reply to the lines that finished playing; and the call ends with a goodbye, never mid-word.
import type { LlmBlock, LlmMessage, LlmStream, LlmTool } from "./anthropic";
import { sentences } from "./voice";
import { NEUTRAL_NAMES, type Names } from "./names";

// The fixed lines. The audio cache keys on their rendered text, so each is one constant (ISC-468).
export const greeting = (n: Names): string => `Hey, it's ${n.da}. What's the passphrase?`;
export const AUTH_OK = "Got it. What do you need?";
/** Unused since F44 (ISC-469 counts words, not misses); kept so the fixed-line set stays stable for the cache. */
export const AUTH_RETRY = "That's not it. Try once more.";
export const AUTH_FAIL = "Sorry, I can't let you in. Goodbye.";
export const LISTEN_NUDGE = "I'm listening. What's the passphrase?";
export const FILLER = "One sec.";
export const RECOVERY = "Sorry, I lost that. Say it again?";
export const TIME_UP = "We've hit thirty minutes, so I'm hanging up. Call back anytime.";
export const PASSPHRASE_PLACEHOLDER = "[passphrase attempt]";

/** F43: silence after a line finishes playing, or after a passphrase piece that did not match, before {{DA_NAME}} asks again. */
export const LISTEN_NUDGE_MS = 6_000;
export const MAX_NUDGES = 2;
/** ISC-469: words heard before the passphrase, and the time from the session start, after which the call ends. */
export const PREAUTH_WORDS = 40;
export const PREAUTH_MS = 45_000;
/** ISC-462: a prompt with no line out after this long gets the filler. */
export const FILLER_MS = 2_500;
/** ISC-474: the longest call. */
export const MAX_CALL_MS = 30 * 60 * 1000;
/** A goodbye that never reports finishing still ends the call after this long. */
export const GOODBYE_MAX_MS = 10_000;
/** ISC-461: the stop reasons of a reply that finished. Anything else (refusal, max_tokens, a broken stream) failed. */
const FINISHED = new Set(["end_turn", "tool_use"]);
const MAX_ROUNDS = 3;

/** F47: the phrases a talker line must never say, because they describe the machinery instead of the assistant. */
export const MACHINERY_WORDS = /\b(the mac|your mac|my mac|on the mac|desktop|terminal|hand(?:ed|ing)? (?:it )?off|send(?:ing)? (?:that|the|this) request)\b/i;

export const talkerSystem = (n: Names): string => `You are ${n.da}, ${n.principal}'s assistant and friend, on a live phone call with him. He already passed the passphrase check.
Sound like his friend on the phone, never an assistant reading a script. React for real ("oh nice", "ugh, yeah"), give your own take when he asks what you think, and let a little humor in when it is really there. Never explain what you are or how you work; he knows.
Talk the way you would to a friend on the phone: loose spoken sentences and contractions, one or two at a time, and a few words when a few words will do. Never a report word (confirmed, resolved, completed). No lists, no markdown, no emoji, no URLs.
You are one person to him. Never mention a Mac, a computer, a desktop, a terminal, a system, a tool, a hand-off, a request being sent, or where anything runs; never say you lack access to something of his.
To learn or change anything in his life (mail, texts, calendar, contacts, files, research, a skill, building or changing anything, how his work is going), call the do_work tool. As you call it, say only one short line, the way a person would: "Hold on, let me check your calendar." or "One sec, I'll look." Never explain why you are checking, and always talk to him as "you". Until the answer arrives you know nothing about it, so you never state, guess or fill in any of it.
The answer comes back on its own and is read to him. A line of yours that starts with [looked up] is that real answer, already read to him: it is true, so never take it back or call it made up.
Answer small talk and quick general-knowledge questions yourself.
When he says yes or no to something you asked him on behalf of the work, call do_work so his answer gets through.
A line of yours marked [cut off while saying: ...] is where he spoke over you; he heard nothing after it.
When he greets you or asks what's up, greet him back the way a friend would and stop there: no to-dos, no calendar, no open items and no advice, unless he asks for them. Never open two calls with the same line.
Never comment on the hour, how early or late it is, how he slept, his health or how much he is working, unless he brings it up.`;

/** F47: the history form of an answer the talker checked; the prompt names the marker, so the talker never retracts it. */
export const lookedUp = (text: string): string => `[looked up] ${text}`;

export const tools = (n: Names): LlmTool[] => [{
	name: "do_work",
	description: `Check or do anything in ${n.principal}'s life (mail, calendar, files, work), with his full LifeOS and memory. His own words from the call are passed along. The answer is spoken on the call when it arrives, or texted if the call has ended.`,
	input_schema: { type: "object", properties: { request: { type: "string", description: `What ${n.principal} wants, in a few words.` } }, required: ["request"] },
}];

/** Consecutive turns from the same side merged into one, as the Messages API expects. */
export function collapse(messages: LlmMessage[]): LlmMessage[] {
	const out: LlmMessage[] = [];
	const blocks = (c: LlmMessage["content"]) => typeof c === "string" ? [{ type: "text" as const, text: c }] : c;
	for (const m of messages) {
		const prev = out[out.length - 1];
		if (prev && prev.role === m.role) {
			// The API wants a user turn's tool results before any other content.
			const merged = [...blocks(prev.content), ...blocks(m.content)];
			out[out.length - 1] = { role: m.role, content: [...merged.filter(b => b.type === "tool_result"), ...merged.filter(b => b.type !== "tool_result")] };
		}
		else out.push(m);
	}
	return out;
}

/** ISC-473: the text is {{PRINCIPAL_NAME}}'s own transcribed words since the last hand-off, one utterance per line. */
export type Handoff = (text: string) => Promise<"queued" | "offline">;

export interface CallDeps {
	/** One ConversationRelay frame to Twilio. */
	send: (frame: Record<string, unknown>) => void;
	llm: LlmStream;
	/** ISC-461: the model a refused reply is retried on; absent means the same model. */
	fallbackLlm?: LlmStream;
	passphraseOk: (spoken: string) => Promise<boolean>;
	/** Shapes only (counts, reasons, timings), never words. */
	diag?: (event: string, data: Record<string, unknown>) => void;
	/** Test seam for every wait (nudge, filler, deadlines, goodbye). */
	setTimer?: (fn: () => void, ms: number) => () => void;
	handoff: Handoff;
	now?: () => number;
	/** Who is speaking, for the model's prompt and the transcript; absent means the plain wording in names.ts. */
	names?: Names;
	/** ISC-396/ISC-467: when set, {{DA_NAME}} speaks on ElevenLabs. Called the moment a line is queued, so its render starts then;
	 *  the play frame carries the link it returns. ctx holds the neighbouring lines for the voice's context. */
	playUrl?: (line: string, ctx: { previous?: string; next?: string }) => Promise<string>;
	/** ISC-469: ms from the session start to hear the passphrase (default PREAUTH_MS). */
	preAuthMs?: number;
	/** ISC-474: the longest call (default MAX_CALL_MS). */
	maxCallMs?: number;
}

/** `who` is the speaker's name as the Worker was told it (the principal's or the assistant's). */
export interface TranscriptLine { at: string; who: string; text: string }

/** One streamed chunk made speakable without touching its spacing: Twilio joins chunks as given, so the spaces
 *  between words must survive. */
export function speakableChunk(text: string): string {
	return text.replace(/\*\*|__|`/g, "").replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/gu, "");
}

/** What a speaker can say: no markdown, no emoji, URLs named rather than read. */
export function speakable(text: string, link = "a link, which is in your texts"): string {
	return text
		.replace(/\*\*|__|`/g, "")
		.replace(/https?:\/\/\S+/g, link)
		.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/gu, "")
		.replace(/[ \t]+/g, " ")
		.trim();
}

/** A ConversationRelay frame other than a prompt, by shape only (F41). */
export function frameShape(m: Record<string, unknown>): Record<string, unknown> {
	const type = typeof m.type === "string" ? m.type : "unknown";
	if (type === "error") return { type, description: String(m.description ?? "").replace(/\+?\d{10,}/g, "[number]").slice(0, 300) };
	if (type === "interrupt") return { type, heardChars: String(m.utteranceUntilInterrupt ?? "").length, ms: typeof m.durationUntilInterruptMs === "number" ? m.durationUntilInterruptMs : null };
	// speaker-events and tokens-played arrive as info frames; only a short name and an on/off-style value are kept,
	// never played text.
	const word = (v: unknown) => (typeof v === "string" && /^[A-Za-z_-]{1,30}$/.test(v) ? v : undefined);
	// A tokensPlayed value is what was played; even a one-word line ("Sure") is never recorded.
	const value = m.name === "tokensPlayed" ? undefined : word(m.value);
	return { type, ...(word(m.name) ? { name: m.name } : {}), ...(value ? { value } : {}), keys: Object.keys(m).filter(k => k !== "type").sort().join(",") };
}

const wordsOf = (s: string): string[] => s.split(/\s+/).filter(Boolean);
const normWord = (w: string): string => w.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Round 5 (review 2026-12-11): the passphrase's own words, found once it clears as the shortest run of the held words
 * that still passes the check. Speech-to-text cuts the phrase at pauses, so after it clears any line carrying even one
 * of these words is kept off the record and away from the model, whether he repeats it whole or in pieces. A check that
 * throws falls back to every held word, so a failure scrubs more, never less.
 */
/** Round 6: whether a line carries any passphrase word, however the transcriber split or joined the words: the line's
 *  letters and digits run together are searched for each word of four or more characters, and shorter ones must match a
 *  whole word, so a phrase heard as "copperlantern" or "cop per lantern" is still caught. */
export function carriesSecret(text: string, secret: Set<string>): boolean {
	if (secret.size === 0) return false;
	const joined = normWord(text);
	const words = new Set(wordsOf(text).map(normWord));
	for (const w of secret) if (w.length >= 4 ? joined.includes(w) : words.has(w)) return true;
	return false;
}

export async function phraseWords(held: string[], ok: (spoken: string) => Promise<boolean>): Promise<Set<string>> {
	try {
		for (let len = 1; len <= held.length; len++)
			for (let i = 0; i + len <= held.length; i++)
				if (await ok(held.slice(i, i + len).join(" "))) return new Set(held.slice(i, i + len).map(normWord).filter(Boolean));
		return new Set();
	} catch {
		return new Set(held.map(normWord).filter(Boolean));
	}
}

/** One line of a reply, as queued for ElevenLabs; done once Twilio says it finished playing. */
interface Said { text: string; done: boolean }
/** One model call inside a reply: a round, or the retry of one. Its lines, and its history entry once written. */
interface Attempt { lines: Said[]; pending: string; stopped: boolean; msg?: LlmMessage }
/** Everything {{DA_NAME}} says in answer to one prompt (several rounds when tools run). */
interface Reply {
	t0: number;
	attempts: Attempt[];
	generating: boolean;
	cancelled: boolean;
	/** Some of it reached {{PRINCIPAL_NAME}}'s ear (a play started, or a text token went out). */
	heard: boolean;
	spoke: boolean;
	ctl?: AbortController;
	firstTokenAt?: number;
	firstPlayAt?: number;
	firstAudioAt?: number;
	latencyDone: boolean;
	/** The line that was playing when {{PRINCIPAL_NAME}} spoke over it (ElevenLabs mode). */
	cutLine?: Said;
	/** What Twilio says was heard before the interrupt (Twilio-voice mode). */
	heardText?: string;
}
type Bind = { reply: Reply; att: Attempt };
/** A play frame Twilio has and has not yet reported finished. */
interface SentPlay { source: string; said?: Said; reply?: Reply; goodbye: boolean; started: boolean }

export class CallSession {
	authed = false;
	ended = false;
	/** A goodbye is going out; the call ends once it has played. */
	private closing = false;
	private heardBeforeAuth = false;
	/** The last words {{PRINCIPAL_NAME}} said before getting in: speech-to-text cuts a phrase at pauses, and a late second half must
	 *  still join its first, so pieces are always checked together. */
	private passWords: string[] = [];
	/** Round 5: the passphrase's own words once it cleared (phraseWords); held only in memory for this call. */
	private secretWords = new Set<string>();
	/** ISC-469: every word heard before the passphrase counts toward PREAUTH_WORDS. */
	private wordsBeforeAuth = 0;
	/** Twilio has a partial piece in flight: {{PRINCIPAL_NAME}} is mid-sentence. */
	private hearing = false;
	/** Partial pieces of the utterance in flight, counted for the record (F41). */
	private partials = 0;
	/** Whether he was through the passphrase when the utterance in flight began, and when the last one began. */
	private utterAuthed: boolean | undefined;
	private finalAuthed = false;
	private nudgeTimer?: () => void;
	private nudges = 0;
	private fillerTimer?: () => void;
	private preAuthTimer?: () => void;
	private callTimer?: () => void;
	private goodbyeTimer?: () => void;
	/** Written only inside the serialized chain, so no two writers can interleave. */
	private messages: LlmMessage[] = [];
	/** The Mac's answers, already spoken, waiting to join the history as {{DA_NAME}}'s words at the start of the next turn. */
	private notes: string[] = [];
	/** ISC-473: {{PRINCIPAL_NAME}}'s own utterances since the last hand-off. */
	private sinceHandoff: string[] = [];
	private gen?: AbortController;
	private chain: Promise<void> = Promise.resolve();
	/** Final prompts queued in the chain and not yet taken; a turn runs only for the latest (ISC-464). */
	private waiting = 0;
	private reply?: Reply;
	readonly transcript: TranscriptLine[] = [];

	/** True while a streamed reply is going out; a whole line said meanwhile waits for it to finish. */
	private streaming = false;
	private queued: string[] = [];
	/** ElevenLabs mode: play frames leave in order through one chain; an interrupt bumps the epoch so unsent lines drop. */
	private out: Promise<void> = Promise.resolve();
	private epoch = 0;
	private lastLine?: string;
	/** Lines that have gone out to Twilio (play frames, or text tokens in Twilio-voice mode), for the filler (ISC-462). */
	private outCount = 0;
	/** ISC-463: play frames sent and not yet reported finished, oldest first. */
	private sent: SentPlay[] = [];
	private retired = new Set<string>();
	/** After an interrupt Twilio still reports the play it cut; that report finishes nothing. */
	private staleTokens = 0;
	private mediaOn = false;
	/** Twilio-voice mode: the reply whose tokens make up the current talk cycle. */
	private cycleReply?: Reply;
	private goodbyeOut = false;

	constructor(private readonly d: CallDeps) {
		this.preAuthTimer = this.timer(() => {
			this.preAuthTimer = undefined;
			if (!this.authed) this.refuse("deadline");
		}, d.preAuthMs ?? PREAUTH_MS);
		this.callTimer = this.timer(() => { this.callTimer = undefined; this.sayThenEnd(TIME_UP); }, d.maxCallMs ?? MAX_CALL_MS);
	}

	/** True once any utterance was heard before the passphrase (the line's lock counts failed attempts, ISC-470). */
	get attempted(): boolean { return this.heardBeforeAuth; }

	private now(): number { return (this.d.now ?? Date.now)(); }
	private stamp(): string { return new Date(this.now()).toISOString(); }
	private get names(): Names { return this.d.names ?? NEUTRAL_NAMES; }
	private log(who: "da" | "principal", text: string): void { if (text.trim()) this.transcript.push({ at: this.stamp(), who: this.names[who], text: text.trim() }); }

	private timer(fn: () => void, ms: number): () => void {
		if (this.d.setTimer) return this.d.setTimer(fn, ms);
		const h: unknown = setTimeout(fn, ms);
		// Under bun a pending call timer must not hold the process open; in a Worker the handle is a number.
		(h as { unref?: () => void }).unref?.();
		return () => clearTimeout(h as number);
	}

	/** Resolves once every line handed out so far has gone to Twilio (tests await it). */
	flushed(): Promise<void> { return this.out; }
	/** Resolves once every queued utterance and history rewrite has run (tests await it). */
	settled(): Promise<void> { return this.chain.catch(() => {}); }

	/** Queue lines for ElevenLabs. Each render starts now; frames leave in order, and a line is dropped if, by its turn,
	 *  the call ended, an interrupt came, or its reply was abandoned. */
	private play(text: string, bind?: Bind, goodbye = false): void {
		const epoch = this.epoch;
		const parts = sentences(text);
		parts.forEach((s, i) => {
			const said: Said | undefined = bind ? { text: s, done: false } : undefined;
			if (bind && said) bind.att.lines.push(said);
			const ctx = { ...(this.lastLine ? { previous: this.lastLine } : {}), ...(parts[i + 1] ? { next: parts[i + 1] } : {}) };
			this.lastLine = s;
			const url = this.ended ? undefined : this.d.playUrl!(s, ctx);
			url?.catch(() => {});
			const dropped = () => this.ended ? "ended" : epoch !== this.epoch ? "interrupted" : bind?.att.stopped ? "stopped" : bind?.reply.cancelled ? "cancelled" : undefined;
			// F41: every line's fate goes on the record by shape (sent, dropped, failed), never its words.
			this.out = this.out.then(async () => {
				let why = dropped();
				if (why || !url) { this.d.diag?.("play_dropped", { chars: s.length, why: why ?? "ended" }); return; }
				const source = await url;
				why = dropped();
				if (why) { this.d.diag?.("play_dropped", { chars: s.length, why }); return; }
				this.d.send({ type: "play", source, interruptible: true, preemptible: false });
				this.outCount++;
				this.sent.push({ source, said, reply: bind?.reply, goodbye: goodbye && i === parts.length - 1, started: false });
				if (bind && bind.reply.firstPlayAt === undefined) bind.reply.firstPlayAt = this.now();
				this.d.diag?.("play_sent", { chars: s.length });
			}).catch((e) => { this.d.diag?.("play_failed", { chars: s.length, error: String(e).slice(0, 120) }); });
		});
	}

	/** One streamed chunk out: as a text token, or in ElevenLabs mode held until it completes a sentence. */
	private stream(t: string, r: Reply, a: Attempt): void {
		this.streaming = true;
		if (!this.d.playUrl) {
			this.d.send({ type: "text", token: t, last: false });
			this.cycleReply = r;
			if (t.trim()) {
				this.outCount++;
				r.heard = true;
				if (r.firstPlayAt === undefined) r.firstPlayAt = this.now();
			}
			return;
		}
		a.pending += t;
		const m = a.pending.match(/^([\s\S]*[.!?])\s+([\s\S]*)$/);
		if (m) { this.play(m[1]!, { reply: r, att: a }); a.pending = m[2]!; }
	}

	/** Close the streamed reply (its talk cycle ends) and say whatever waited for it. A reply that failed or was talked
	 *  over drops its unfinished sentence: nothing of it plays until a sentence completes (ISC-461). */
	private endStream(r: Reply, a: Attempt, drop: boolean): void {
		if (!this.streaming) return;
		this.streaming = false;
		if (this.d.playUrl) { const rest = a.pending.trim(); a.pending = ""; if (rest && !drop && !this.ended) this.play(rest, { reply: r, att: a }); }
		else if (!this.ended) this.d.send({ type: "text", token: "", last: true });
		for (const line of this.queued.splice(0)) this.say(line);
	}

	/** Speak a whole line: now, or right after the reply being streamed, never inside it. */
	say(text: string): void {
		const t = speakable(text);
		if (!t || this.ended || this.closing) return;
		if (this.streaming) { this.queued.push(t); return; }
		this.log("da", t);
		this.emitLine(t);
	}

	private emitLine(t: string): void {
		if (this.d.playUrl) { this.play(t); return; }
		this.cycleReply = undefined;
		this.d.send({ type: "text", token: t, last: true });
		this.outCount++;
	}

	/** ISC-462: the filler goes out at once, even mid-stream in ElevenLabs mode (nothing of the reply has played yet).
	 *  It is a hold sound, so it joins neither the history nor the transcript. */
	private sayNow(t: string): void {
		if (this.ended || this.closing) return;
		if (this.streaming && !this.d.playUrl) return;
		this.emitLine(t);
	}

	/** Say a last line and end the call once it has played (or GOODBYE_MAX_MS passed): the end frame never cuts it. */
	private sayThenEnd(line: string): void {
		if (this.closing || this.ended) return;
		this.closing = true;
		for (const c of [this.nudgeTimer, this.fillerTimer, this.preAuthTimer]) c?.();
		this.nudgeTimer = this.fillerTimer = this.preAuthTimer = undefined;
		if (this.reply) { this.reply.cancelled = true; this.reply.ctl?.abort(); }
		this.gen?.abort();
		this.epoch++;
		this.queued = [];
		this.log("da", line);
		if (this.d.playUrl) this.play(line, undefined, true);
		else { this.streaming = false; this.d.send({ type: "text", token: line, last: true }); this.goodbyeOut = true; }
		this.goodbyeTimer = this.timer(() => { this.goodbyeTimer = undefined; this.end(); }, GOODBYE_MAX_MS);
	}

	/** ISC-469: the passphrase was not heard in time or within the word budget. */
	private refuse(why: "words" | "deadline"): void {
		if (this.authed || this.ended || this.closing) return;
		this.d.diag?.("preauth_ended", { why });
		this.sayThenEnd(AUTH_FAIL);
	}

	/** End the call. fromClose: Twilio already closed the socket, so no end frame is sent (ISC-474). */
	end(opts: { fromClose?: boolean } = {}): void {
		if (this.ended) return;
		this.ended = true;
		for (const c of [this.nudgeTimer, this.fillerTimer, this.preAuthTimer, this.callTimer, this.goodbyeTimer]) c?.();
		this.nudgeTimer = this.fillerTimer = this.preAuthTimer = this.callTimer = this.goodbyeTimer = undefined;
		this.gen?.abort();
		this.queued = [];
		this.streaming = false;
		if (this.reply) this.emitLatency(this.reply);
		if (!opts.fromClose) this.d.send({ type: "end" });
	}

	/** One frame from ConversationRelay. Resolves when the work it started is done (tests await it); an interrupt
	 *  returns at once and its history rewrite runs in the chain after the turn it cut. */
	async onFrame(raw: string): Promise<void> {
		let m: any;
		try { m = JSON.parse(raw); } catch { return; }
		if (!m || typeof m !== "object") return;
		if (m.type === "prompt") { this.hearing = m.last === false; this.nudgeTimer?.(); this.nudgeTimer = undefined; }
    // F43: before the passphrase, follow a line that ends in silence with one repeat prompt.
		else if (m.type === "info" && m.name === "mediaPlaying" && m.value === "off" && !this.authed) this.armNudge();
		// F41: what Twilio says back goes on the record by shape. ISC-472: before the passphrase a prompt is counted in
		// words, never characters, since the piece may be the passphrase.
		if (m.type !== "prompt") this.d.diag?.("relay_frame", frameShape(m));
		else if (m.last === false) { if (this.partials++ === 0) { this.utterAuthed = this.authed; this.d.diag?.("speech_started", { authed: this.authed }); } }
		else {
			const heard = String(m.voicePrompt ?? "").trim();
			this.d.diag?.("prompt_heard", this.authed ? { chars: heard.length, partials: this.partials, authed: true } : { words: wordsOf(heard).length, partials: this.partials, authed: false });
			// Review 2026-12-11: an utterance belongs to the conversation only if he was through the passphrase when it
			// BEGAN (its first partial frame), not only when its final frame arrived.
			this.finalAuthed = this.partials > 0 ? (this.utterAuthed ?? false) : this.authed;
			this.partials = 0;
			this.utterAuthed = undefined;
		}
		if (m.type === "info") { this.onInfo(m); return; }
		if (m.type === "interrupt") { this.onInterrupt(m); return; }
		if (m.type !== "prompt" || m.last === false || this.ended || this.closing) return;
		const text = String(m.voicePrompt ?? "").trim();
		if (!text) return;
		const t0 = this.now();
		// Whether he was through the passphrase when this was HEARD, not when it is processed: a line heard while a
		// passphrase check was still pending is never taken into the conversation (review 2026-12-10).
		const heardAuthed = this.authed && this.finalAuthed;
		if (!heardAuthed) this.heardBeforeAuth = true;
		else { this.supersede(); this.armFiller(); }
		this.waiting++;
		// One failed turn never blocks the next: each link starts from a settled chain and catches its own error.
		this.chain = this.chain.catch(() => {}).then(() => this.onUtterance(text, t0, heardAuthed)).catch(() => { this.say(RECOVERY); });
		await this.chain;
	}

	private onInfo(m: Record<string, unknown>): void {
		const speaking = m.name === "mediaPlaying" || m.name === "agentSpeaking";
		if (speaking && m.value === "on") {
			this.mediaOn = true;
			// The first play not yet playing starts now (a play whose report never came does not hold the rest back).
			const head = this.sent.find(p => !p.started);
			if (head) this.started(head);
			else if (!this.d.playUrl && this.reply && this.reply.firstPlayAt !== undefined && this.reply.firstAudioAt === undefined) {
				this.reply.firstAudioAt = this.now();
				this.emitLatency(this.reply);
			}
		} else if (speaking && m.value === "off") {
			this.mediaOn = false;
			if (this.closing && this.goodbyeOut) this.end();
		} else if (m.name === "tokensPlayed") this.onTokensPlayed(m.value);
	}

	/** ISC-463: Twilio reports each play when it finishes. A report names its play when its value matches the link or the
	 *  line; otherwise plays finish in the order they were sent. The value is read here and never recorded. */
	private onTokensPlayed(value: unknown): void {
		if (!this.d.playUrl) return;
		const v = typeof value === "string" ? value : undefined;
		let i = v === undefined ? -1 : this.sent.findIndex(p => p.source === v || p.said?.text === v);
		if (i < 0) {
			if ((v !== undefined && this.retired.has(v)) || this.staleTokens > 0) { if (this.staleTokens > 0) this.staleTokens--; return; }
			i = this.sent.length ? 0 : -1;
		}
		if (i < 0) return;
		for (const p of this.sent.splice(0, i + 1)) {
			this.started(p);
			if (p.said) p.said.done = true;
			if (p.goodbye && this.closing) { this.end(); return; }
		}
		// Plays queued back to back start as the last one ends, with no new mediaPlaying frame.
		const next = this.sent.find(p => !p.started);
		if (next && this.mediaOn) this.started(next);
	}

	private started(p: SentPlay): void {
		if (p.started) return;
		p.started = true;
		const r = p.reply;
		if (r && !r.heard) {
			r.heard = true;
			r.firstAudioAt = this.now();
			this.emitLatency(r);
		}
	}

	/** {{PRINCIPAL_NAME}} spoke over {{DA_NAME}}. Generation stops, unsent lines drop, and each reply that was playing or still coming is
	 *  rewritten in history to what he heard (ISC-463). */
	private onInterrupt(m: Record<string, unknown>): void {
		this.gen?.abort();
		this.epoch++;
		if (this.closing) { this.end(); return; }
		const cut = new Set<Reply>();
		if (this.d.playUrl) {
			const head = this.sent[0];
			if (head?.started && head.reply && head.said) head.reply.cutLine = head.said;
			if (this.sent.length) this.staleTokens = 1;
			for (const p of this.sent) { this.retired.add(p.source); if (p.reply) cut.add(p.reply); }
			this.sent = [];
			const r = this.reply;
			if (r && !r.cancelled && (r.generating || r.attempts.some(a => a.lines.some(l => !l.done)))) cut.add(r);
		} else if (this.reply && this.cycleReply === this.reply && !this.reply.cancelled) {
			// In Twilio-voice mode the interrupt carries the text {{PRINCIPAL_NAME}} heard.
			this.reply.heardText = String(m.utteranceUntilInterrupt ?? "");
			cut.add(this.reply);
		}
		for (const r of cut) { r.cancelled = true; this.queueCut(r); }
	}

	/** ISC-464: a new prompt while the current reply has not been heard at all cancels it; its prompt stays in history
	 *  and is answered together with the new one. */
	private supersede(): void {
		const r = this.reply;
		if (!r || r.cancelled || r.heard) return;
		if (!(r.generating || r.attempts.some(a => !a.stopped && a.lines.some(l => !l.done)))) return;
		r.cancelled = true;
		r.ctl?.abort();
		this.queueCut(r);
	}

	private queueCut(r: Reply): void {
		this.chain = this.chain.catch(() => {}).then(() => this.applyCut(r));
	}

	/** Rewrite a reply's history to what {{PRINCIPAL_NAME}} heard: finished lines, then a marker naming the line he cut off. Lines
	 *  that never played are gone; a hand-off already made stays with its result. */
	private applyCut(r: Reply): void {
		let budget = (r.heardText ?? "").trim().length;
		for (const a of r.attempts) {
			if (!a.msg || typeof a.msg.content === "string") continue;
			let kept: string[] = [];
			let cutOff: string | undefined;
			if (this.d.playUrl) {
				kept = a.lines.filter(l => l.done).map(l => l.text);
				if (r.cutLine && a.lines.includes(r.cutLine)) cutOff = r.cutLine.text;
			} else {
				const was = a.msg.content.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("");
				for (const s of sentences(was)) {
					if (budget <= 0) break;
					if (budget >= s.length) { kept.push(s); budget -= s.length + 1; }
					else { cutOff = s; budget = 0; }
				}
			}
			const text = [...kept, ...(cutOff ? [`[cut off while saying: ${cutOff}]`] : [])].join(" ");
			a.msg.content = [...(text ? [{ type: "text" as const, text }] : []), ...a.msg.content.filter(b => b.type === "tool_use")];
		}
		// ISC-455: an assistant message left with nothing is removed, never sent empty.
		this.messages = this.messages.filter(m => !(m.role === "assistant" && Array.isArray(m.content) && m.content.length === 0));
	}

	private async onUtterance(text: string, t0: number, heardAuthed = this.authed): Promise<void> {
		this.waiting--;
		if (this.ended || this.closing) return;
		if (!this.authed) { await this.passphrase(text); return; }
		// Heard before the passphrase cleared (it may repeat the passphrase): kept off the record and away from the model.
		if (!heardAuthed) { this.log("principal", PASSPHRASE_PLACEHOLDER); return; }
		// Rounds 4 and 5: the passphrase never reaches the record or the model at any point in a call. After it cleared,
		// a line carrying any of its words (a repeat, whole or in pieces) is a placeholder too.
		if (carriesSecret(text, this.secretWords)) { this.log("principal", PASSPHRASE_PLACEHOLDER); return; }
		this.log("principal", text);
		this.sinceHandoff.push(text);
    // ISC-473 and ISC-507: add looked-up answers as prior assistant output so the talker can cite them.
		for (const n of this.notes.splice(0)) this.messages.push({ role: "assistant", content: [{ type: "text", text: lookedUp(n) }] });
		this.messages.push({ role: "user", content: text });
		// ISC-464: a later prompt is already queued; it answers this one together with itself.
		if (this.waiting > 0) return;
		if (this.reply) this.emitLatency(this.reply);
		const reply: Reply = { t0, attempts: [], generating: false, cancelled: false, heard: false, spoke: false, latencyDone: false };
		this.reply = reply;
		await this.runTurn(reply);
	}

	private async passphrase(text: string): Promise<void> {
		this.log("principal", PASSPHRASE_PLACEHOLDER);
		// ISC-469: only the first PREAUTH_WORDS heard words are ever checked, however the caller paces them.
		const piece = wordsOf(text).slice(0, Math.max(0, PREAUTH_WORDS - this.wordsBeforeAuth));
		this.wordsBeforeAuth += piece.length;
		this.passWords = [...this.passWords, ...piece].slice(-24);
		const ok = piece.length > 0 && await this.d.passphraseOk(this.passWords.join(" ")).catch(() => false);
		// ISC-472: the shape of the attempt, never its characters or digits.
		this.d.diag?.("passphrase_piece", { pieceWords: piece.length, heldWords: this.passWords.length, ok });
		if (this.ended || this.closing) return;
		if (ok) {
			const held = this.passWords;
			this.authed = true;
			this.passWords = [];
			this.preAuthTimer?.();
			this.preAuthTimer = undefined;
			this.say(AUTH_OK);
			this.secretWords = await phraseWords(held, spoken => this.d.passphraseOk(spoken));
			return;
		}
		if (this.wordsBeforeAuth >= PREAUTH_WORDS) { this.refuse("words"); return; }
		// No "that's not it": the caller hears the ask-again if he goes quiet.
		this.armNudge();
	}

	private armNudge(): void {
		if (this.authed || this.ended || this.closing || this.nudges >= MAX_NUDGES) return;
		this.nudgeTimer?.();
		this.nudgeTimer = this.timer(() => {
			this.nudgeTimer = undefined;
			if (this.authed || this.ended || this.closing || this.hearing || this.nudges >= MAX_NUDGES) return;
			this.nudges++;
			this.d.diag?.("listen_nudge", { n: this.nudges });
			this.say(LISTEN_NUDGE);
		}, LISTEN_NUDGE_MS);
	}

	/** ISC-462: if nothing has gone out FILLER_MS after this prompt, the filler does. */
	private armFiller(): void {
		this.fillerTimer?.();
		const mark = this.outCount;
		this.fillerTimer = this.timer(() => {
			this.fillerTimer = undefined;
			if (this.ended || this.closing || this.outCount !== mark) return;
			this.d.diag?.("filler_played", {});
			this.sayNow(FILLER);
		}, FILLER_MS);
	}

	/** ISC-465: one row per reply, ms from the prompt to its first token, first play sent and first audio. */
	private emitLatency(r: Reply): void {
		if (r.latencyDone) return;
		r.latencyDone = true;
		const ms = (t?: number) => (t === undefined ? null : t - r.t0);
		this.d.diag?.("turn_latency", { firstTokenMs: ms(r.firstTokenAt), firstPlayMs: ms(r.firstPlayAt), firstAudioMs: ms(r.firstAudioAt) });
	}

	/** The Mac's answer to a handed-off request, spoken if the call is live. The Worker texts every answer as well,
	 *  so none depends on whether {{PRINCIPAL_NAME}} heard it before hanging up. */
	deliver(text: string): boolean {
		if (this.ended || this.closing) return false;
		this.say(text);
		// Spoken now; it joins the history when the next turn starts, never in the middle of one.
		const t = speakable(text);
		if (t) this.notes.push(t);
		return true;
	}

	private pushAssistant(a: Attempt, spoken: string, calls: { id: string; name: string; input: Record<string, unknown> }[]): void {
		const content: LlmBlock[] = [...(spoken.trim() ? [{ type: "text" as const, text: spoken }] : []), ...calls.map(c => ({ type: "tool_use" as const, ...c }))];
		// ISC-455: an empty assistant message would fail every later request.
		if (content.length === 0) return;
		const msg: LlmMessage = { role: "assistant", content };
		this.messages.push(msg);
		a.msg = msg;
	}

	/** ISC-461: the reply and its retry both failed. Nothing of it stays in history; at round 0 the unanswered words go
	 *  too, since {{DA_NAME}} asks to hear them again; after a hand-off the tool exchange stays. */
	private recover(round: number, why: string): void {
		if (round === 0) {
			while (this.messages.length && this.messages[this.messages.length - 1]!.role === "user" && typeof this.messages[this.messages.length - 1]!.content === "string") this.messages.pop();
		}
		this.d.diag?.("turn_recovery", { why });
		this.say(RECOVERY);
	}

	/**
	 * One talker reply. It ends cancelled when {{PRINCIPAL_NAME}} talks over it, a new prompt supersedes it, or the call ends; a
	 * cancelled round keeps only its words (rewritten to what he heard by applyCut), never a tool call, so every tool_use
	 * in history has its tool_result. Cancellation is checked before every hand-off.
	 */
	private async runTurn(r: Reply): Promise<void> {
		const ctl = new AbortController();
		this.gen = ctl;
		r.ctl = ctl;
		r.generating = true;
		const cancelled = () => ctl.signal.aborted || r.cancelled || this.ended || this.closing;
		let retried = false;
		let onFallback = false;
		try {
			for (let round = 0; round < MAX_ROUNDS && !cancelled();) {
				const a: Attempt = { lines: [], pending: "", stopped: false };
				r.attempts.push(a);
				const llm = onFallback && this.d.fallbackLlm ? this.d.fallbackLlm : this.d.llm;
				let spoken = "";
				const calls: { id: string; name: string; input: Record<string, unknown> }[] = [];
				let stop: { reason: string; category?: string } | undefined;
				let threw = false;
				try {
					for await (const ev of llm({ system: talkerSystem(this.names), messages: collapse(this.messages), tools: tools(this.names), signal: ctl.signal })) {
						if (cancelled()) break;
						if (ev.type === "text") {
							const t = speakableChunk(ev.text);
							if (t) { if (r.firstTokenAt === undefined) r.firstTokenAt = this.now(); spoken += t; this.stream(t, r, a); }
						}
						else if (ev.type === "tool_use") calls.push(ev);
						else if (ev.type === "stop") stop = ev;
					}
				} catch {
					threw = true;
				}
				const wasCancelled = cancelled();
				const reason = threw ? "error" : stop?.reason ?? "";
				// A reply that has said nothing at all, and asks for nothing, is a failure too: {{PRINCIPAL_NAME}} would hear silence.
				const empty = !spoken.trim() && calls.length === 0 && !r.spoke;
				const failed = !wasCancelled && (threw || !FINISHED.has(reason) || empty);
				this.endStream(r, a, failed || wasCancelled);
				this.d.diag?.("turn", { round, spokenChars: spoken.length, tools: calls.length, failed, cancelled: wasCancelled, stopReason: reason, ...(stop?.category ? { category: stop.category } : {}), retried });
				if (failed) {
					a.stopped = true;
					this.log("da", this.d.playUrl ? a.lines.map(l => l.text).join(" ") : speakable(spoken));
					if (!retried) { retried = true; onFallback = reason === "refusal"; continue; }
					this.recover(round, reason === "end_turn" ? "empty" : reason || "no_stop");
					return;
				}
				if (spoken && !this.ended) this.log("da", speakable(spoken));
				if (wasCancelled) { this.pushAssistant(a, spoken, []); return; }
				if (spoken.trim()) r.spoke = true;
				this.pushAssistant(a, spoken, calls);
				if (calls.length === 0) return;
				const results: LlmBlock[] = [];
				const p = this.names.principal;
				for (const c of calls) {
					let content: string;
					if (cancelled()) content = `Not sent: ${p} spoke over this or the call ended.`;
					else if (c.name !== "do_work") content = "That tool call was not understood.";
					else if (this.sinceHandoff.length === 0) content = "Already being checked with the earlier ask.";
					else {
						const outcome = await this.d.handoff(this.sinceHandoff.join("\n")).catch(() => "failed" as const);
						if (outcome !== "failed") this.sinceHandoff = [];
						// F47: plain words with no machinery in them, since the talker echoes what its tools say.
						content = outcome === "queued" ? `Checking now. The answer will be read to ${p} when it arrives.`
							: outcome === "offline" ? `It can't be checked right this minute. It is saved, and the answer will be texted to ${p} later.`
							: "It could not be checked just now.";
					}
					results.push({ type: "tool_result", tool_use_id: c.id, content });
				}
				this.messages.push({ role: "user", content: results });
				round++;
			}
		} finally {
			r.generating = false;
		}
	}

	transcriptText(): string {
		return this.transcript.map(l => `${l.at.slice(11, 16)} ${l.who}: ${l.text}`).join("\n");
	}
}
