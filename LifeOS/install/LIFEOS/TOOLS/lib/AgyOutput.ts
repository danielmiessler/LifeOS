/**
 * @version 1.0.0.0
 * AgyOutput: reading what agy printed. The plan call (AgyCall) and the worker lane (GeminiProgress) share it. It sits here,
 * in a module that loads no secret, so a plan call loads none either (Router R366; Harness model usage ISA ISC-8, moved
 * out of GeminiProgress.ts on 2026-12-09). GeminiProgress re-exports every name for its callers and tests.
 */
import { AGY_SIGNED_OUT } from "./AgyHome";

/** The shape of an agy conversation id. */
export const AGY_CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Why the plan cannot serve this run, read from agy's output; null when it can. Pure. */
export function agyUnavailable(text: string): string | null {
  if (/Authentication required|authentication failed or timed out|Please visit the URL to log in/i.test(text)) return `${AGY_SIGNED_OUT} (run: HOME=~/.cache/lifeos-agy-home ~/.local/bin/agy -p /quota)`;
  // Headless agy auto-denies any tool that needs its "command" permission, and Claude Code's auto-mode judge refuses both
  // ways to grant it (--dangerously-skip-permissions, a command(*) allow rule; 2026-11-20, 2026-11-22). The API-key
  // path runs those commands inside the same Seatbelt, so a run that needed one goes there.
  const denied = text.match(/required the "([^"]+)" permission that headless mode cannot prompt for/i);
  if (denied || /cannot prompt for, so (?:it was|they were) auto-denied/i.test(text)) return `a tool needed agy's ${denied?.[1] ?? "command"} permission, which a headless run cannot grant`;
  if (/RESOURCE_EXHAUSTED|quota (?:exceeded|exhausted)|limit (?:reached|exceeded)|rate limit|out of (?:quota|credits)/i.test(text)) return "the Antigravity plan's Gemini limit is reached";
  // Model availability varies by plan. Use API-key fallback when the signed-in plan cannot serve the lane.
  if (/invalid model selection|is not recognized as a known model/i.test(text)) return "the Antigravity plan does not offer this lane's model";
  return null;
}

/** agy's own stderr notice that it produced nothing because a tool's permission was auto-denied, as one line. */
export const AGY_DENIED_NOTICE = /^.*no output produced[^\n]*cannot prompt for, so (?:it was|they were) auto-denied[^\n]*$/m;

/** agy's own words in its stdout: every line that is not result JSON, whose `response` is the model's answer. Pure. */
export function agyOwnText(stdout: string): string {
  return stdout.split("\n").filter((l) => !l.trimStart().startsWith("{")).join("\n");
}

/**
 * Why the plan did not serve a finished run, or null when it did (Router R408). A run that ended SUCCESS with an answer
 * was served, whatever words passed through it: the model's answer and its tools' output are never agy speaking. When agy
 * gave a result (parseAgyJson found one, so `tokens` is set), its status and error are its word and nothing else is read.
 * Only a run with no result at all (a login prompt, a denied permission) is explained from what agy printed; that run has
 * already failed, and its stderr also carries tool output, so the reason there can be misnamed (Router R409, open). Pure.
 */
export function agyNotServed(parsed: { message: string; error: string | null; tokens: unknown }, stdout: string, stderr: string): string | null {
  if (!parsed.error && parsed.message.trim()) return null;
  if (parsed.tokens !== null) {
    if (parsed.error) return agyUnavailable(parsed.error);
    // With no answer or error, check stderr for agy's own tool-denial notice.
    // A matching notice sends the run to the API-key fallback.
    const notice = stderr.match(AGY_DENIED_NOTICE);
    return notice ? agyUnavailable(notice[0]) : null;
  }
  return agyUnavailable(agyOwnText(stdout)) ?? agyUnavailable(stderr);
}

/** The final message and tokens from agy's `--output-format json` stdout, and the structured answer agy returns beside
 *  the prose when it ran with `--json-schema` (Harness model usage ISA ISC-7). Pure. */
export function parseAgyJson(stdout: string): { message: string; error: string | null; tokens: { input: number; cached_input: number; output: number; reasoning_output: number } | null; conversation?: string; structured?: unknown } {
  // --output-format stream-json ends on {"event":"result","result":{...}}; --output-format json prints the inner object alone.
  const streamLine = stdout.split("\n").reverse().find((l) => l.startsWith('{"event":"result"'));
  const start = stdout.lastIndexOf('{"conversation_id"');
  if (!streamLine && start < 0) return { message: "", error: "agy printed no JSON", tokens: null };
  try {
    const j = (streamLine ? (JSON.parse(streamLine) as { result: unknown }).result : JSON.parse(stdout.slice(start).trim().split("\n")[0]!)) as { status?: string; response?: string; error?: string; usage?: Record<string, unknown>; conversation_id?: unknown; structured_output?: unknown };
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const u = j.usage ?? {};
    const tokens = { input: n(u.input_tokens), cached_input: n(u.cache_read_tokens), output: n(u.output_tokens) + n(u.thinking_tokens), reasoning_output: n(u.thinking_tokens) };
    const conversation = typeof j.conversation_id === "string" && AGY_CONVERSATION_ID.test(j.conversation_id) ? j.conversation_id : null;
    return { message: typeof j.response === "string" ? j.response : "", error: j.status === "SUCCESS" ? null : (j.error || `agy status ${j.status}`), tokens, ...(conversation ? { conversation } : {}), ...(j.structured_output !== undefined && j.structured_output !== null ? { structured: j.structured_output } : {}) };
  } catch (e) {
    return { message: "", error: `agy's JSON did not parse: ${String(e)}`, tokens: null };
  }
}

/** True when a value has the top-level shape a JSON schema asks for: its type, and every required key. The model
 *  enforces the rest of the schema; this stops a stray or truncated object standing in for the answer. Pure. */
export function fitsSchemaShape(value: unknown, schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return value !== undefined;
  const s = schema as { type?: unknown; required?: unknown };
  const types = Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type];
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value;
  if (types.length && !types.some((t) => t === kind || (t === "number" && kind === "integer"))) return false;
  if (Array.isArray(s.required) && kind === "object") return s.required.every((k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(value, k));
  return true;
}
