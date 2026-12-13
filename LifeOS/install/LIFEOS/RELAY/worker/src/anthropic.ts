// The call talker's model stream (Relay ISA F29): Anthropic Messages, streamed, parsed into text and tool_use events.
// Ported from LIFEOS/PULSE/modules/gptlive.ts parseAnthropicStream, which runs the outbound booking calls.

export type LlmBlock =
	| { type: "text"; text: string }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
	| { type: "tool_result"; tool_use_id: string; content: string };
export interface LlmMessage { role: "user" | "assistant"; content: string | LlmBlock[] }
export interface LlmTool { name: string; description: string; input_schema: Record<string, unknown> }
export type LlmEvent =
	| { type: "text"; text: string }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
	/** Why the reply ended: end_turn, tool_use, max_tokens, refusal, or "" when the stream broke before saying. category is
	 *  stop_details.category on a refusal (F44 ISC-460). */
	| { type: "stop"; reason: string; category?: string };
/** `system` is the long, slowly changing prompt (cached); `live` is a short tail that changes every turn (never cached). */
export type LlmStream = (req: { system: string; live?: string; messages: LlmMessage[]; tools: LlmTool[]; signal: AbortSignal }) => AsyncIterable<LlmEvent>;

export async function* parseAnthropicStream(body: ReadableStream<Uint8Array>): AsyncGenerator<LlmEvent> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const tools = new Map<number, { id: string; name: string; json: string }>();
	let buf = "";
	let reason = "";
	let category: string | undefined;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buf += decoder.decode(value, { stream: true });
		let cut: number;
		while ((cut = buf.indexOf("\n\n")) >= 0) {
			const frame = buf.slice(0, cut);
			buf = buf.slice(cut + 2);
			const data = frame.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("");
			if (!data) continue;
			let ev: any;
			try { ev = JSON.parse(data); } catch { continue; }
			if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") tools.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, json: "" });
			else if (ev.type === "content_block_delta") {
				if (ev.delta?.type === "text_delta" && ev.delta.text) yield { type: "text", text: ev.delta.text };
				else if (ev.delta?.type === "input_json_delta") { const t = tools.get(ev.index); if (t) t.json += ev.delta.partial_json ?? ""; }
			} else if (ev.type === "content_block_stop") {
				const t = tools.get(ev.index);
				if (!t) continue;
				tools.delete(ev.index);
				let input: Record<string, unknown> = {};
				try { input = t.json ? JSON.parse(t.json) : {}; } catch { input = {}; }
				yield { type: "tool_use", id: t.id, name: t.name, input };
			} else if (ev.type === "message_delta") {
				reason = ev.delta?.stop_reason ?? reason;
				const c = ev.delta?.stop_details?.category ?? ev.stop_details?.category;
				if (typeof c === "string" && c) category = c;
			}
			else if (ev.type === "error") throw new Error(`anthropic stream error: ${ev.error?.type ?? "unknown"}`);
		}
	}
	yield { type: "stop", reason, ...(category ? { category } : {}) };
}

/** Keep the talker's token budget for spoken replies by disabling thinking (F44 ISC-460).
 *  Claude Haiku 5.5 accepts {type: "disabled"} at the default effort. */
export function talkerBody(model: string, maxTokens: number, system: string, messages: LlmMessage[], tools: LlmTool[]): Record<string, unknown> {
	return { model, max_tokens: maxTokens, stream: true, thinking: { type: "disabled" }, system, messages, ...(tools.length ? { tools } : {}) };
}

export function anthropicStream(apiKey: string, model: string, maxTokens = 1024): LlmStream {
	return async function* ({ system, messages, tools, signal }) {
		const res = await fetch("https://api.anthropic.com/v1/messages", {
			method: "POST",
			signal,
			headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
			body: JSON.stringify(talkerBody(model, maxTokens, system, messages, tools)),
		});
		if (!res.ok || !res.body) throw new Error(`anthropic ${res.status}`);
		yield* parseAnthropicStream(res.body);
	};
}
