// Hearing {{PRINCIPAL_NAME}} on the app door (Relay ISA F54 ISC-592), without Cloudflare: Deepgram Flux on our Workers AI binding
// transcribes the phone's audio and says when his turn has started and ended. The Worker runs no silence timer of its
// own. A stream that drops is reopened by the next audio, so a transcriber hiccup never ends a conversation.

export const FLUX_MODEL = "@cf/deepgram/flux";
/** Every value is a string: the Workers AI binding refuses numbers and booleans here. */
export function fluxOptions(keyterm?: string): Record<string, string> {
	return { encoding: "linear16", sample_rate: "16000", eot_threshold: "0.7", eot_timeout_ms: "5000", mip_opt_out: "true", ...(keyterm ? { keyterm } : {}) };
}

/** The largest binary frame the phone may send: 256 ms of 16 kHz PCM16. */
export const MAX_AUDIO_FRAME = 8_192;
export type AudioDrop = "type" | "empty" | "size" | "odd";
/** One binary frame from the phone as audio for the transcriber, or why it is not audio. A frame that is not an
 *  ArrayBuffer (the runtime hands binary frames over as Blob unless the socket asks otherwise) is refused by name,
 *  never by arithmetic on a missing byteLength (ISC-1366). */
export function audioFrame(data: unknown): ArrayBuffer | AudioDrop {
	if (!(data instanceof ArrayBuffer)) return "type";
	if (data.byteLength === 0) return "empty";
	if (data.byteLength > MAX_AUDIO_FRAME) return "size";
	if (data.byteLength % 2 !== 0) return "odd";
	return data;
}

export type FluxEvent = { type: "start" } | { type: "partial"; text: string } | { type: "end"; text: string };

const MAX_MESSAGE_CHARS = 65_536;

/** One Flux message as what the session needs to know. Anything else, or anything malformed, is nothing. */
export function fluxEvents(data: string): FluxEvent[] {
	if (data.length > MAX_MESSAGE_CHARS) return [];
	let m: Record<string, unknown>;
	try { const j = JSON.parse(data); if (!j || typeof j !== "object") return []; m = j as Record<string, unknown>; } catch { return []; }
	const event = typeof m.event === "string" ? m.event : "";
	const text = typeof m.transcript === "string" ? m.transcript.trim() : "";
	if (event === "StartOfTurn") return [{ type: "start" }, ...(text ? [{ type: "partial" as const, text }] : [])];
	if (event === "Update" || event === "EagerEndOfTurn" || event === "TurnResumed") return text ? [{ type: "partial", text }] : [];
	if (event === "EndOfTurn") return [{ type: "end", text }];
	return [];
}

/** Five seconds of 20 ms frames held while the stream opens. */
const PENDING_FRAMES = 250;
export const MAX_FLUX_RETRIES = 5;
export const FLUX_RETRY_MS = 500;

export interface FluxSocket { send(data: ArrayBuffer | string): void; close(code?: number, reason?: string): void; addEventListener(type: "message" | "close" | "error", fn: (e: any) => void): void }

export class FluxStream {
	private socket?: FluxSocket;
	private opening = false;
	private queue: ArrayBuffer[] = [];
	private failures = 0;
	private retryAt = 0;
	private closed = false;
	private stopped = false;

	constructor(
		private readonly open: () => Promise<FluxSocket>,
		private readonly on: (e: FluxEvent) => void,
		private readonly diag: (event: string, data: Record<string, unknown>) => void = () => {},
		private readonly now: () => number = Date.now,
	) {}

	/** True once the stream has failed to open MAX_FLUX_RETRIES times in a row; the session tells him it cannot hear. */
	get down(): boolean { return this.stopped; }

	push(frame: ArrayBuffer): void {
		if (this.closed || this.stopped) return;
		if (this.socket) { try { this.socket.send(frame); return; } catch { this.drop("send"); } }
		if (this.queue.length >= PENDING_FRAMES) this.queue.shift();
		this.queue.push(frame);
		void this.connect();
	}

	private drop(why: string): void {
		const s = this.socket;
		this.socket = undefined;
		this.diag("stt_dropped", { why });
		try { s?.close(1000, "reopen"); } catch { /* already closed */ }
	}

	private async connect(): Promise<void> {
		if (this.opening || this.socket || this.closed || this.stopped || this.now() < this.retryAt) return;
		this.opening = true;
		try {
			const s = await this.open();
			if (this.closed) { try { s.close(1000, "ended"); } catch { /* closed */ } return; }
			s.addEventListener("message", (e: { data?: unknown }) => { if (this.socket === s && typeof e.data === "string") for (const ev of fluxEvents(e.data)) this.on(ev); });
			const gone = (why: string) => () => { if (this.socket === s) { this.socket = undefined; this.diag("stt_dropped", { why }); } };
			s.addEventListener("close", gone("close"));
			s.addEventListener("error", gone("error"));
			this.socket = s;
			if (this.failures > 0) this.diag("stt_recovered", { after: this.failures });
			this.failures = 0;
			for (const f of this.queue.splice(0)) s.send(f);
		} catch (e) {
			this.failures++;
			this.retryAt = this.now() + FLUX_RETRY_MS * 2 ** (this.failures - 1);
			this.diag("stt_open_failed", { n: this.failures, error: String(e).slice(0, 120) });
			if (this.failures >= MAX_FLUX_RETRIES) { this.stopped = true; this.queue = []; this.diag("stt_stopped", {}); }
		} finally {
			this.opening = false;
		}
	}

	close(): void {
		this.closed = true;
		this.queue = [];
		const s = this.socket;
		this.socket = undefined;
		try { s?.close(1000, "ended"); } catch { /* already closed */ }
	}
}
