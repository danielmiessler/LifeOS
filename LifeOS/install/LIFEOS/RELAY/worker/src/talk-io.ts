// The app door's model and voice calls (Relay ISA F54), without Cloudflare: the talker request with its prompt cached,
// and one line of {{DA_NAME}}'s voice streamed as 24 kHz PCM through the same body the phone line builds (ISC-593).
import { parseAnthropicStream, type LlmStream } from "./anthropic";
import { callPronunciations, callVoicePace, callVoiceSettings, elevenSayBody, parseCallVoice } from "./voice";

/** Each model family turns hidden thinking off its own way, and the API refuses the others' (measured 2026-12-06 on
 *  Earshot): Sonnet 5.5 takes "between_tools", Opus 5.5 only low effort, Haiku 5.5 "disabled". */
export function quickReply(model: string): Record<string, unknown> {
	if (/sonnet-5/.test(model)) return { thinking: { type: "between_tools" }, output_config: { effort: "low" } };
	if (/opus-5/.test(model)) return { output_config: { effort: "low" } };
	return { thinking: { type: "disabled" } };
}

/** The talker request: the system prompt (rules plus the picture from the Mac) is one cached block, so every turn
 *  after the first reads it from cache and the first word comes sooner. The live tail (the time now, how fresh the
 *  picture is) follows it uncached, so a clock that moves every minute never spoils the cache (F55 ISC-1383). */
export function talkBody(model: string, maxTokens: number, system: string, messages: unknown[], tools: unknown[], live?: string): Record<string, unknown> {
	const blocks: Record<string, unknown>[] = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
	if (live?.trim()) blocks.push({ type: "text", text: live });
	return { model, max_tokens: maxTokens, stream: true, ...quickReply(model), system: blocks, messages, ...(tools.length ? { tools } : {}) };
}

/** A reply or a line that has not finished in this long is abandoned, so a stalled provider is a failed turn, never a hung one. */
export const TALK_LLM_MS = 25_000;
export const TALK_VOICE_MS = 15_000;
const within = (signal: AbortSignal, ms: number): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

export function talkLlm(apiKey: string, model: string, maxTokens = 1024): LlmStream {
	return async function* ({ system, live, messages, tools, signal }) {
		const res = await fetch("https://api.anthropic.com/v1/messages", {
			method: "POST",
			signal: within(signal, TALK_LLM_MS),
			headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
			body: JSON.stringify(talkBody(model, maxTokens, system, messages, tools, live)),
		});
		if (!res.ok || !res.body) throw new Error(`anthropic ${res.status}`);
		yield* parseAnthropicStream(res.body);
	};
}

export const TALK_AUDIO_FORMAT = "pcm_24000";
/** The longest frame sent to the phone: 100 ms of 24 kHz PCM16. */
export const TALK_FRAME_BYTES = 4_800;

export interface VoiceEnv { CALL_VOICE: string; ELEVENLABS_API_KEY: string; ELEVENLABS_MODEL?: string; ELEVENLABS_VOICE_SETTINGS?: string; ELEVENLABS_VOICE_PACE?: string; PRONUNCIATIONS?: string }

/** ISC-593: the ElevenLabs request for one app line. The body is the phone line's own builder, so pace, pronunciation
 *  and neighbouring-line context are one rule; only the endpoint (streamed) and the format (24 kHz PCM) differ. */
export function elevenTalkRequest(env: VoiceEnv, line: string, ctx: { previous?: string; next?: string }): { url: string; body: Record<string, unknown> } | null {
	const cv = parseCallVoice(env.CALL_VOICE);
	if (!cv) return null;
	return {
		url: `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cv.voiceId)}/stream?output_format=${TALK_AUDIO_FORMAT}`,
		body: elevenSayBody(line, env.ELEVENLABS_MODEL, callVoiceSettings(env.ELEVENLABS_VOICE_SETTINGS), callPronunciations(env.PRONUNCIATIONS), { pace: callVoicePace(env.ELEVENLABS_VOICE_PACE), ...ctx }),
	};
}

/** A byte stream re-cut into frames of an even length no longer than `max`, so no frame ever splits a 16-bit sample. */
export async function* evenFrames(body: AsyncIterable<Uint8Array>, max = TALK_FRAME_BYTES): AsyncGenerator<Uint8Array> {
	let held = new Uint8Array(0);
	for await (const chunk of body) {
		const all = new Uint8Array(held.byteLength + chunk.byteLength);
		all.set(held); all.set(chunk, held.byteLength);
		let at = 0;
		while (all.byteLength - at >= max) { yield all.slice(at, at + max); at += max; }
		const rest = all.byteLength - at;
		const even = rest - (rest % 2);
		if (even > 0) { yield all.slice(at, at + even); at += even; }
		held = all.slice(at);
	}
	// A trailing odd byte is half a sample: it is dropped, never sent.
}

async function* bytesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = stream.getReader();
	try { for (;;) { const { done, value } = await reader.read(); if (done) return; if (value?.byteLength) yield value; } }
	finally { reader.releaseLock(); }
}

/** One line in {{DA_NAME}}'s voice, as it renders. Throws when the voice is not configured or ElevenLabs refuses. */
export async function* elevenTalk(env: VoiceEnv, line: string, ctx: { previous?: string; next?: string }, signal: AbortSignal): AsyncGenerator<Uint8Array> {
	const req = elevenTalkRequest(env, line, ctx);
	if (!req) throw new Error("no ElevenLabs voice configured");
	const res = await fetch(req.url, { method: "POST", signal: within(signal, TALK_VOICE_MS), headers: { "xi-api-key": env.ELEVENLABS_API_KEY, "Content-Type": "application/json" }, body: JSON.stringify(req.body) });
	if (!res.ok || !res.body) throw new Error(`eleven ${res.status}`);
	yield* evenFrames(bytesOf(res.body));
}
