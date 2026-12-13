/**
 * JudgeCall — Assay's one judge transport. Every model call a judge makes inside Assay goes through here:
 * text judges (Judge.ts, Panel.ts) through `judgeText`, image judges (VisionJudge.ts) through `judgeImage`.
 * A new vendor or model is added once, here. Vendor comes from the model id, never a lane name, and judge
 * strength is read from the same model registry (AssaySystem.md § One eval system, § Judge strength).
 */
import "../TOOLS/LoadSecrets.ts"; // keys from .env, not the shell (injection-defense ISC-7; Assay ISC-395)
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { getEnvPath } from '../TOOLS/Paths';
import { inference, inferenceDisabledBy, openAiModelForLevel, type InferenceOptions, type InferenceResult } from '../TOOLS/Inference';
import { CROSS_VENDOR, CURRENT, EFFORT_MODEL, STRONGEST, type EffortLevel } from '../TOOLS/models';
import { assertEvaluatorVendor, type MaterialClass } from '../TOOLS/lib/EvaluatorEgress';
import { stripPrivateContent } from '../TOOLS/CaptureEnvelope';
import { redact } from '../TOOLS/lib/Boundary';
import { guardVisionRequest, openAiVision, type VisionResponse } from '../../skills/Assay/Tools/OpenAIVision';
import { anthropicVision } from '../../skills/Assay/Tools/AnthropicVision';
import { agyCall, noteKeyCall, scratchFiles } from '../TOOLS/lib/AgyCall';
import { geminiApiTokens, keyBlockedReason, type PlanFailure, type Tokens } from '../TOOLS/lib/WorkerRun';

export type JudgeVendor = 'anthropic' | 'openai' | 'google' | 'meta' | 'xai' | string;

/** Vendor of a model id (or a tier alias). Unknown ids are their own vendor, so they never pass as another's. */
export function vendorOf(model: string): JudgeVendor {
  const id = model.toLowerCase();
  if (/^(claude|anthropic|opus|sonnet|haiku|fable)/.test(id)) return 'anthropic';
  if (/^(gpt|o\d|chatgpt|codex|sol\b|astra\b)/.test(id)) return 'openai';
  if (/^gemini|^gemma/.test(id)) return 'google';
  if (/^llama/.test(id)) return 'meta';
  if (/^grok/.test(id)) return 'xai';
  return id.match(/^[a-z]+/)?.[0] ?? id;
}

/** A registry name (a Claude tier in CURRENT, or any CROSS_VENDOR key) to its model id; an id passes through. */
export function judgeModelId(name: string): string | undefined {
  return (CURRENT as Record<string, string>)[name] ?? (CROSS_VENDOR as Record<string, string>)[name];
}

// ---- Judge strength -------------------------------------------------------------------------------------

const LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'max'];
/**
 * The capability rung of a model, read from the registry's own level tables: a Claude tier through EFFORT_MODEL,
 * an OpenAI id through the openai<Level> keys, and any vendor's declared strongest model (STRONGEST) as `max`.
 * A model the registry gives no rung (an older Gemini, Grok) is `null`, unrated, never guessed.
 */
export function levelOfModel(model: string): EffortLevel | null {
  const id = (judgeModelId(model) ?? model).toLowerCase();
  let best: EffortLevel | null = null;
  for (const l of LEVELS) {
    const claude = CURRENT[EFFORT_MODEL[l]]?.toLowerCase();
    let openai = ''; try { openai = openAiModelForLevel(l).toLowerCase(); } catch { /* unset rung */ }
    if (id === claude || id === openai || id === EFFORT_MODEL[l]) best = l;
  }
  if (Object.values(STRONGEST).some((k) => judgeModelId(k)?.toLowerCase() === id)) best = 'max';
  return best;
}

/**
 * The judge-strength rule: a judge is at least as capable as the work it grades. A judge below the strongest
 * rated producer it grades is `below`; either side unrated is `unrated` (stated, never treated as a pass).
 */
export function judgeStrength(judgeModel: string, producerModels: string[]): { status: 'ok' | 'below' | 'unrated'; judge: EffortLevel | null; work: EffortLevel | null } {
  const judge = levelOfModel(judgeModel);
  const rated = producerModels.map(levelOfModel).filter((x): x is EffortLevel => x !== null);
  const work = rated.length ? rated.reduce((a, b) => (LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a)) : null;
  if (!judge || !work) return { status: 'unrated', judge, work };
  return { status: LEVELS.indexOf(judge) >= LEVELS.indexOf(work) ? 'ok' : 'below', judge, work };
}

/** The strongest judge the registry offers for a vendor (models.ts STRONGEST), named by its shortest registry key. */
export function strongestJudge(vendor: 'anthropic' | 'openai' | 'google'): string {
  const id = judgeModelId(STRONGEST[vendor]);
  if (!id) throw new Error(`models.ts STRONGEST.${vendor} names no model`);
  const names = [...Object.keys(CURRENT).filter((k) => (CURRENT as Record<string, string>)[k] === id), ...Object.keys(CROSS_VENDOR).filter((k) => CROSS_VENDOR[k] === id)];
  return names.sort((a, b) => a.length - b.length)[0] ?? STRONGEST[vendor];
}

// ---- Text judges ----------------------------------------------------------------------------------------

/**
 * One text judge call. Takes the same options as Inference.ts and returns its result shape, so every caller and its
 * tests keep one contract. A Google model goes to Gemini (search off); Anthropic and OpenAI go through Inference.
 */
export async function judgeText(o: InferenceOptions & { caller?: string }, deps: { geminiText?: GeminiTextFn } = {}): Promise<InferenceResult> {
  const id = o.model ? judgeModelId(o.model) ?? o.model : undefined;
  if (id && vendorOf(id) === 'google') return geminiText(o, id, o.caller ?? 'JudgeCall', deps.geminiText);
  return inference(o);
}

type GeminiTextFn = typeof import('../TOOLS/GeminiSearch').geminiText;

/**
 * A Google text judge call, in this process: the caller's `timeout` and `signal` reach the call (a stalled or cancelled
 * call ends as a failed one), and the prompts never ride argv. No reply text is a failed call, never an empty answer.
 */
async function geminiText(o: InferenceOptions, model: string, caller: string, run?: GeminiTextFn): Promise<InferenceResult> {
  const disabled = inferenceDisabledBy();
  const level = (o.level ?? 'high') as InferenceResult['level'];
  if (disabled) return { success: false, output: '', error: `inference disabled in this context (LIFEOS_INFERENCE_DISABLED=${disabled})`, latencyMs: 0, level };
  const started = Date.now();
  const failed = (error: string): InferenceResult => ({ success: false, output: '', error: error.slice(0, 300), latencyMs: Date.now() - started, level, executedModel: model });
  if (o.signal?.aborted) return failed('aborted');
  try {
    assertEvaluatorVendor('google', 'assay-text-judge');
    const ask = run ?? (await import('../TOOLS/GeminiSearch')).geminiText;
    const scrub = (text: string) => redact(stripPrivateContent(text));
    const r = await ask({ caller, model, system: scrub(o.systemPrompt), user: scrub(o.userPrompt), maxTokens: 32_000, timeoutMs: o.timeout, signal: o.signal });
    if (!r.text.trim()) return failed(`Gemini returned an empty response${r.finishReason ? `: finishReason ${r.finishReason}` : ''}`);
    return { success: true, output: r.text, latencyMs: Date.now() - started, level, executedModel: model };
  } catch (e) {
    return failed(o.signal?.aborted ? 'aborted' : e instanceof Error ? e.message : String(e));
  }
}

/**
 * What a named judge asks with: the model id it runs on and its transport options. The registry name resolves to its
 * model, and transport follows the model's vendor. A `pin` keeps a Claude seat on one exact model id when its tier has
 * moved on, so a benchmark's seat stays the model its verdicts were graded with (ISC-416; Gauntlet ISC-420); the seat's
 * rung still comes from its registry name. Pure, so the pin is checked without a model call.
 */
export function judgeRequest(name: string, pin?: string): { id: string; options: Partial<InferenceOptions> } {
  const seat = judgeModelId(name);
  if (!seat) throw new Error(`no judge named ${name}: not a model in models.ts`);
  const id = pin ?? seat;
  const vendor = vendorOf(id);
  if (pin && (vendor !== 'anthropic' || vendorOf(seat) !== 'anthropic')) throw new Error(`judge ${name}: only a Claude seat takes a pin (${pin})`);
  if (vendor === 'anthropic') return { id, options: { vendor: 'anthropic', model: pin ?? name, effort: 'high', level: (levelOfModel(seat) ?? 'high') as InferenceOptions['level'] } };
  if (vendor === 'openai') {
    // The named model is sent, never only its rung: a judge named for a model no rung serves (Sol since 2026-12-13,
    // Router F48) still runs that model, and a rung that moves never swaps the judge under its name.
    return { id, options: { vendor: 'openai', model: id, level: (levelOfModel(id) ?? 'high') as InferenceOptions['level'] } };
  }
  if (vendor === 'google') return { id, options: { model: id } };
  throw new Error(`no judge transport for ${name} (${id}, vendor ${vendor})`);
}

/** A named judge as a plain ask, built from `judgeRequest`. */
export function namedJudge(name: string, system = 'You are a careful, impartial judge. Reply with JSON only.', pin?: string): { name: string; ask: (prompt: string) => Promise<{ ok: boolean; text: string; model: string; error?: string }> } {
  const { id, options } = judgeRequest(name, pin);
  return { name, async ask(prompt) {
    const r = await judgeText({ systemPrompt: system, userPrompt: prompt, timeout: 1_200_000, allowVendorFallback: false, maxAttempts: 1, persistSession: false, ...options } as InferenceOptions);
    return { ok: r.success, text: r.output, model: r.executedModel ?? `${id} (unverified)`, error: r.error };
  } };
}

// ---- Image judges ---------------------------------------------------------------------------------------

export type VisionProvider = 'google' | 'openai' | 'anthropic';
const API = 'https://generativelanguage.googleapis.com';
/** The most one Gemini image call on the plan may run: the agy child is stopped at it, where its own default is 30 minutes.
 * Five minutes is the Anthropic vision seat's order (ANTHROPIC_CALL_MS 170 s, the motion seat 300 s), and under the 370 s
 * bound ArtDirection's Critique puts around a call, so a stalled child ends here instead of outliving that bound. */
export const GEMINI_PLAN_TIMEOUT_MS = 300_000;

/** The Google key: the environment first, then the install's .env (getEnvPath honours CLAUDE_CONFIG_DIR). Never printed. */
function googleKey(): string {
  if (process.env.GOOGLE_API_KEY) return process.env.GOOGLE_API_KEY;
  try {
    for (const line of readFileSync(getEnvPath(), 'utf-8').split('\n')) {
      const m = line.match(/^GOOGLE_API_KEY=(.*)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* fall through */ }
  return '';
}

export function mime(file: string): string {
  const e = extname(file).toLowerCase();
  return e === '.png' ? 'image/png' : e === '.webp' ? 'image/webp' : 'image/jpeg';
}

/** Preserve the provider's model metadata; absence is unknown, never the requested model. */
export function visionResponseOf(j: { modelVersion?: unknown; candidates?: { content?: { parts?: { text?: string }[] } }[] }): { text: string; executed_model?: string } {
  return {
    text: j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '',
    ...(typeof j.modelVersion === 'string' && j.modelVersion.trim() ? { executed_model: j.modelVersion } : {}),
  };
}

/** One fresh, single-turn request: no history, no prior turns, nothing from whichever call generated the image (ISC-31). Pure. */
export function geminiBody(parts: unknown[]): { contents: { parts: unknown[] }[]; generationConfig: { temperature: number } } {
  return { contents: [{ parts }], generationConfig: { temperature: 0.1 } };
}

export function imgPart(file: string): unknown {
  return { inline_data: { mime_type: mime(file), data: Buffer.from(readFileSync(file)).toString('base64') } };
}

/**
 * Every Gemini call is Google egress, checked by the shared evaluator-egress assertion before any key read or network
 * call (LIFEOS/TOOLS/lib/EvaluatorEgress.ts). The install's provider rulings live in its USER Assay PREFERENCES.md.
 */
export async function gemini(parts: unknown[], observed?: { executed_model?: string }, deps: { publicMaterial?: boolean; fetch?: typeof fetch; caller?: string; agy?: typeof agyCall } = {}): Promise<string> {
  const material: MaterialClass = deps.publicMaterial ? 'public' : 'private';
  const caller = deps.caller ?? 'VisionJudge';
  assertEvaluatorVendor('google', caller, material);
  const disabled = inferenceDisabledBy();
  if (disabled) throw new Error(`inference disabled in this context (LIFEOS_INFERENCE_DISABLED=${disabled}); this probe must be deterministic`);
  // The plan first (Router ISA F36, Assay ISC-446): the same Gemini model on the Antigravity plan, the image parts as
  // files it reads. A test's injected fetch stays on the key path.
  let fallback: PlanFailure | undefined;
  if (!deps.fetch) {
    type Part = { text?: string; inline_data?: { mime_type?: string; data?: string }; inlineData?: { mimeType?: string; data?: string } };
    const ps = parts as Part[];
    const inline = (p: Part) => p?.inline_data ? { mime: p.inline_data.mime_type, data: p.inline_data.data } : p?.inlineData ? { mime: p.inlineData.mimeType, data: p.inlineData.data } : null;
    // A part the plan cannot be handed (a Files API reference, anything but text and inline bytes) keeps the call on the key.
    const other = ps.some((p) => typeof p?.text !== 'string' && !inline(p)?.data);
    const media = ps.flatMap((p, n) => { const d = inline(p); return d?.data ? [{ name: `image-${n}.${(d.mime ?? 'image/png').split('/')[1] ?? 'png'}`, bytes: Buffer.from(d.data, 'base64') }] : []; });
    const text = ps.map((p) => p?.text ?? '').filter(Boolean).join('\n\n');
    const scratch = other ? null : scratchFiles(media);
    if (!scratch) fallback = { code: 'key-only', reason: 'a part is neither text nor inline bytes, so only the API can take it' };
    else try {
      const plan = await (deps.agy ?? agyCall)({ caller, model: CROSS_VENDOR.gemini, level: 'medium', prompt: text, files: scratch.files, timeoutMs: GEMINI_PLAN_TIMEOUT_MS });
      if (plan.served) { if (observed) observed.executed_model = plan.model; return plan.text; }
      fallback = plan;
    } finally { scratch.cleanup(); }
  }
  const blocked = fallback && keyBlockedReason(fallback);
  if (blocked) throw new Error(blocked);
  const key = googleKey();
  if (!key) throw new Error(`GOOGLE_API_KEY missing${fallback ? ` and the plan could not serve (${fallback.reason})` : ''}`);
  const started = Date.now();
  let tokens: Tokens | null = null;
  try {
    const r = await (deps.fetch ?? fetch)(`${API}/v1beta/models/${CROSS_VENDOR.gemini}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(geminiBody(parts)),
      signal: AbortSignal.timeout(60_000),
    });
    const j = await r.json().catch(() => null) as (Parameters<typeof visionResponseOf>[0] & { usageMetadata?: unknown }) | null;
    tokens = geminiApiTokens(j?.usageMetadata);
    // The status only: a response body can echo private request content.
    if (!r.ok) throw new Error(`gemini ${r.status}`);
    if (!j) throw new Error('gemini returned invalid JSON');
    const response = visionResponseOf(j);
    if (observed && response.executed_model) observed.executed_model = response.executed_model;
    return response.text;
  } finally {
    if (fallback) noteKeyCall(caller, CROSS_VENDOR.gemini, fallback.code, fallback.reason, Date.now() - started, tokens);
  }
}

/** One image judge call by provider: OpenAI through codex, Anthropic through Inference's image path, Google through Gemini. */
export async function judgeImage(provider: VisionProvider, file: string | string[], prompt: string, allowIdentity: boolean, opts: { publicMaterial?: boolean; assertIdentityFree?: boolean; caller?: string } = {}): Promise<VisionResponse> {
  // Several images go in one call, in order (the frames of one clip are read together).
  if (provider === 'openai') return openAiVision(file, prompt, allowIdentity, opts);
  if (provider === 'anthropic') return anthropicVision(file, prompt, allowIdentity);
  const files = typeof file === 'string' ? [file] : file;
  for (const f of files) guardVisionRequest(f, allowIdentity);
  const observed: { executed_model?: string } = {};
  const text = await gemini([{ text: prompt }, ...files.map((f) => imgPart(f))], observed, { publicMaterial: opts.publicMaterial, caller: opts.caller ?? 'VisionJudge' });
  return { text, ...observed };
}
