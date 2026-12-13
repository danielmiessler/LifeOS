/**
 * @version 1.0.0.0
 * AgyOutput: reading what agy printed. The plan call (AgyCall) and the worker lane (GeminiProgress) share it. It sits here,
 * in a module that loads no secret, so a plan call loads none either (Router R366; Harness model usage ISA ISC-8, moved
 * out of GeminiProgress.ts on 2026-12-09). GeminiProgress re-exports every name for its callers and tests.
 */
import { AGY_SIGNED_OUT } from "./AgyHome";
import type { PlanFailure, Tokens } from "./WorkerRun";

/** The shape of an agy conversation id. */
export const AGY_CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Why the plan cannot serve this run, read from agy's output; null when it can. Pure. */
export function agyUnavailable(text: string): PlanFailure | null {
  if (/Authentication required|authentication failed or timed out|Please visit the URL to log in/i.test(text)) return { code: "signed-out", reason: `${AGY_SIGNED_OUT} (run: HOME=~/.cache/lifeos-agy-home ~/.local/bin/agy -p /quota)` };
  // Headless agy auto-denies any tool that needs its "command" permission, and Claude Code's auto-mode judge refuses both
  // ways to grant it (--dangerously-skip-permissions, a command(*) allow rule; 2026-11-20, 2026-11-22).
  const denied = text.match(/required the "([^"]+)" permission that headless mode cannot prompt for/i);
  if (denied || /cannot prompt for, so (?:it was|they were) auto-denied/i.test(text)) return { code: "tool-denied", reason: `a tool needed agy's ${denied?.[1] ?? "command"} permission, which a headless run cannot grant` };
  if (/RESOURCE_EXHAUSTED|quota (?:exceeded|exhausted)|limit (?:reached|exceeded)|rate limit|out of (?:quota|credits)/i.test(text)) return { code: "plan-limit", reason: "the Antigravity plan's Gemini limit is reached" };
  // Model availability varies by plan. A lane the plan does not offer is the one plan failure keyAllowed admits to the key.
  if (/invalid model selection|is not recognized as a known model/i.test(text)) return { code: "model-not-on-plan", reason: "the Antigravity plan does not offer this lane's model" };
  return null;
}

/** agy's own stderr notice that it produced nothing because a tool's permission was auto-denied, as one line. */
export const AGY_DENIED_NOTICE = /^.*no output produced[^\n]*cannot prompt for, so (?:it was|they were) auto-denied[^\n]*$/m;

/** agy's own words in its stdout: every line that is not result JSON, whose `response` is the model's answer. Pure. */
export function agyOwnText(stdout: string): string {
  return stdout.split("\n").filter((l) => !l.trimStart().startsWith("{")).join("\n");
}

export function hasAnswer(parsed: { message: string; structured?: unknown }): boolean {
  return parsed.message.trim().length > 0 || parsed.structured !== undefined;
}

/**
 * A refusal agy named in a finished run (Router R408). A run that ended SUCCESS with an answer
 * was served, whatever words passed through it: the model's answer and its tools' output are never agy speaking. When agy
 * gave a result (parseAgyJson found one, so `tokens` is set), its status and error are its word and nothing else is read.
 * Only a run with no result at all (a login prompt, a denied permission) is explained from what agy printed; that run has
 * already failed, and its stderr also carries tool output, so the reason there can be misnamed (Router R409, open). Pure.
 */
export function agyNotServed(parsed: AgyParsed, stdout: string, stderr: string): PlanFailure | null {
  if (!parsed.error && hasAnswer(parsed)) return null;
  if (parsed.tokens !== null) {
    if (parsed.error) return agyUnavailable(parsed.error);
    // With no answer or error, check stderr for agy's own tool-denial notice.
    const notice = stderr.match(AGY_DENIED_NOTICE);
    return notice ? agyUnavailable(notice[0]) : null;
  }
  const own = agyUnavailable(agyOwnText(stdout));
  if (own) return own;
  const err = agyUnavailable(stderr);
  // stderr also carries tool output (R409), so it is never the word that admits the paid key: a model the plan does not
  // serve is known from the plan catalog or agy's own result, never from a line a tool may have printed (Router R458).
  return err?.code === "model-not-on-plan" ? { code: "agy-error", reason: "agy gave no result, and the model error it printed on stderr is not agy's own result" } : err;
}

type AgyParsed = {
  message: string;
  tokens: Tokens | null;
  conversation?: string;
  structured?: unknown;
} & ({ error: null; errorCode?: never } | { error: string; errorCode: "no-answer" | "agy-error" });

/** The final message and tokens from agy's `--output-format json` stdout, and the structured answer agy returns beside
 *  the prose when it ran with `--json-schema` (Harness model usage ISA ISC-7). Pure. */
export function parseAgyJson(stdout: string): AgyParsed {
  // --output-format stream-json ends on {"event":"result","result":{...}}; --output-format json prints the inner object alone.
  const streamLine = stdout.split("\n").reverse().find((l) => l.startsWith('{"event":"result"'));
  const start = stdout.lastIndexOf('{"conversation_id"');
  if (!streamLine && start < 0) return { message: "", error: "agy printed no JSON", errorCode: "no-answer", tokens: null };
  try {
    const j = (streamLine ? (JSON.parse(streamLine) as { result: unknown }).result : JSON.parse(stdout.slice(start).trim().split("\n")[0]!)) as { status?: string; response?: string; error?: string; usage?: Record<string, unknown>; conversation_id?: unknown; structured_output?: unknown };
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const u = j.usage ?? {};
    const tokens = { input: n(u.input_tokens), cached_input: n(u.cache_read_tokens), output: n(u.output_tokens) + n(u.thinking_tokens), reasoning_output: n(u.thinking_tokens) };
    // A streamed run names its conversation in the first (init) event; the result may not repeat it (ISC-9).
    const initId = streamLine ? (() => { const l = stdout.split("\n").find((x) => x.startsWith('{"event":"init"')); try { return l ? (JSON.parse(l) as { conversation_id?: unknown }).conversation_id : undefined; } catch { return undefined; } })() : undefined;
    const convId = typeof j.conversation_id === "string" ? j.conversation_id : initId;
    const conversation = typeof convId === "string" && AGY_CONVERSATION_ID.test(convId) ? convId : null;
    const answer = { message: typeof j.response === "string" ? j.response : "", tokens, ...(conversation ? { conversation } : {}), ...(j.structured_output !== undefined && j.structured_output !== null ? { structured: j.structured_output } : {}) };
    return j.status === "SUCCESS" ? { ...answer, error: null } : { ...answer, error: j.error || `agy status ${j.status}`, errorCode: "agy-error" };
  } catch (e) {
    return { message: "", error: `agy's JSON did not parse: ${String(e)}`, errorCode: "no-answer", tokens: null };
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
