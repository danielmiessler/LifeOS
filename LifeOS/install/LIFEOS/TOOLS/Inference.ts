#!/usr/bin/env bun
/**
 * @version 1.0.9.14
 * ============================================================================
 * INFERENCE - Unified inference tool with four run levels
 * ============================================================================
 *
 * PURPOSE:
 * Single inference tool with configurable speed/capability trade-offs. The
 * four levels mirror the system-wide effort abstraction in models.ts
 * (EFFORT_MODEL) — consumers state INTENT; the mapping resolves the model:
 * - low:    quick tasks, simple generation, basic classification
 * - medium: balanced reasoning, typical analysis
 * - high:   deep reasoning, strategic decisions, complex analysis
 * - max:    keystone decisions — hardest Algorithm dispatch (max=Fable, 2026-07-01)
 *
 * USAGE:
 *   bun Inference.ts --level low <system_prompt> <user_prompt>
 *   bun Inference.ts --level medium <system_prompt> <user_prompt>
 *   bun Inference.ts --level high <system_prompt> <user_prompt>
 *   bun Inference.ts --level max <system_prompt> <user_prompt>
 *   bun Inference.ts --json --level low <system_prompt> <user_prompt>
 *
 * SCOPE: a STANDALONE inference utility — reach for it whenever you would otherwise wire
 * your own `claude` subprocess (hooks, services, scripts, batch calls). It is NOT part of
 * intelligence selection for the Algorithm, second looks, or agent dispatch; those ride
 * native routing (tier aliases on dispatch, /model). A second look is a non-forked dispatch
 * pattern, never a subprocess — do not add an advisor mode here.
 *
 * OPTIONS:
 *   --level <low|medium|high|max>  Run level (default: medium)
 *                                  These four are the ONLY accepted names;
 *                                  any other name hard-errors.
 *   --json                         Expect and parse JSON response
 *   --timeout <ms>                 Custom timeout (default varies by level)
 *   --vendor <openai|anthropic|anthropic-api|google>  Vendor override (see VENDOR below)
 *   --no-fallback                              Fail instead of falling back to another vendor (allowVendorFallback:false); use it where each answer must come from the vendor named
 *
 * DEFAULTS BY LEVEL (models resolve via models.ts EFFORT_MODEL — edit the
 * mapping there on a lineup change; never hardcode model names here):
 *   low:      haiku-tier,  timeout=15s,  effort=high
 *   medium:   sonnet-tier, timeout=30s,  effort=high
 *   high:     opus-tier,   timeout=90s,  effort=high
 *   max:      fable-tier,  timeout=120s, effort=high   (effort ceiling)
 *
 * BILLING: Uses Claude CLI with subscription (not API key)
 * CACHE: Uses --exclude-dynamic-system-prompt-sections for cross-invocation prompt cache hits
 *
 */

import { spawn, spawnSync } from "child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { join, resolve as resolvePath, win32 as winPath } from "path";
import { homedir, tmpdir } from "os";
import { randomUUID } from "crypto";
import { modelForEffort, pinnedModelForEffort, parseClaudeId, resolveCarrierId, EFFORT_MODEL, UNIFORM_HARNESS_EFFORT, CROSS_VENDOR, GOOGLE_LANE_LEVEL, OPENAI_LANE_EFFORT, anthropicApiLane, type EffortLevel, type HarnessEffort } from './models';
import { DEFAULT_MAX_TOKENS, KEY_NAME, emptyUsage, addUsage, loadAnthropicApiKey, postMessages, recordAnthropicUsage, refusalError, textOf } from './AnthropicApi';
import { recordModelUse } from "./lib/ModelUse";
import { claudeChildEnv } from "./lib/ClaudeChildEnv";
import { inferenceEndpoint, postInference } from "../FLEET/jobs/inference-endpoint";
import { codexChildEnv } from "./lib/CodexChildEnv";
import { codexHomesRoot } from "./lib/CacheDir";
import { withModelSlot } from "./ModelSlots";
import { findRollout, observedModelOf, threadIdFromText } from "./CodexObserved";
import { lifeosPath, getEnvPath } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { readFileSync } from "fs";

/**
 * VENDOR (1.8.0, 2026-09-07 — PREFERENCES § Model selection: unattended and helper
 * inference off the Anthropic subscription). `openai` runs every level (Luna, Sol, Astra) through `codex exec` on the
 * ChatGPT subscription and never touches an API key (2026-10-12, SUBSCRIPTION_ONLY_LEVELS).
 * `anthropic` is the claude CLI on the subscription, unchanged. `anthropic-api` (1.9.0, 2026-10-07, HAI-5) is
 * the Anthropic Messages API, pay per token on ANTHROPIC_API_KEY_LIFEOS: low → CURRENT.haiku, medium →
 * CURRENT.sonnet (models.ts anthropicApiLane); high and max fail. It never falls back to the subscription,
 * whatever the config's `fallback` says. `google` runs on Antigravity through GeminiSearch.ts with search grounding
 * off: high and max use Carbon, low and medium use Hydrogen. GeminiSearch owns the Google API key fallback.
 * Resolution order:
 * options.vendor / --vendor → LIFEOS_INFERENCE_VENDOR → LIFEOS/USER/CONFIG/inference-vendor.json
 * `default` → anthropic. That file's `fallback` names the vendor tried when the default fails.
 */
export type InferenceVendor = 'openai' | 'anthropic' | 'anthropic-api' | 'google';
const VENDORS: readonly InferenceVendor[] = ['openai', 'anthropic', 'anthropic-api', 'google'];
type VendorConfig = { default: InferenceVendor; fallback?: InferenceVendor; byLevel?: Partial<Record<EffortLevel, InferenceVendor>> };
let vendorConfig: VendorConfig | null = null;
export function loadVendorConfig(): VendorConfig {
  if (vendorConfig) return vendorConfig;
  try {
    const j = JSON.parse(readFileSync(lifeosPath('USER', 'CONFIG', 'inference-vendor.json'), 'utf8'));
    const byLevel: Partial<Record<EffortLevel, InferenceVendor>> = {};
    for (const [l, v] of Object.entries(j.byLevel ?? {})) if (VENDORS.includes(v as InferenceVendor)) byLevel[l as EffortLevel] = v as InferenceVendor;
    vendorConfig = { default: VENDORS.includes(j.default) ? j.default : 'anthropic', fallback: VENDORS.includes(j.fallback) ? j.fallback : undefined, byLevel };
  } catch { vendorConfig = { default: 'anthropic' }; }
  return vendorConfig;
}
/** Vendor for a call: explicit, then LIFEOS_INFERENCE_VENDOR, then the config's per-level pick, then its default. */
export function resolveVendor(explicit?: string, level?: EffortLevel): InferenceVendor {
  const cfg = loadVendorConfig();
  const v = explicit ?? process.env.LIFEOS_INFERENCE_VENDOR ?? (level ? cfg.byLevel?.[level] : undefined) ?? cfg.default;
  if (!VENDORS.includes(v as InferenceVendor)) throw new Error(`[Inference] unknown vendor '${v}' — use ${VENDORS.join(' | ')}`);
  return v as InferenceVendor;
}
export function openAiModelForLevel(level: EffortLevel): string {
  const key = { low: 'openaiLow', medium: 'openaiMedium', high: 'openaiHigh', max: 'openaiMax' }[level];
  const id = CROSS_VENDOR[key];
  if (!id) throw new Error(`[Inference] models.ts CROSS_VENDOR.${key} missing`);
  return id;
}
/** The OpenAI model a call runs on: an explicit OpenAI model id when the caller pinned one (a replay's control arm,
 *  a calibration chain), else the lane model for the level. An explicit model is honored, never silently dropped. */
export function openAiModelFor(model: string | undefined, level: EffortLevel): string {
  return model && /^(?:gpt|o\d|codex|chatgpt)/i.test(model) ? model : openAiModelForLevel(level);
}
export function loadOpenAiKey(): string | undefined {
  try { return readFileSync(getEnvPath(), 'utf8').match(/^OPENAI_API_KEY_OPTIN=["']?([^"'\n]+)/m)?.[1]; } catch { return undefined; }
}

/**
 * Resolve the claude binary explicitly. launchd jobs can have a minimal PATH without the directory containing the CLI.
 */
export function resolveClaudeBin(): string {  // exported for algorithm.ts (PR #1460, author asdf8675309)
  const fromPath = typeof Bun !== "undefined" ? Bun.which("claude") : null;
  if (fromPath) return fromPath;
  const fallback = join(homedir(), ".local", "bin", "claude");
  if (existsSync(fallback)) return fallback;
  // Windows native installer puts claude.exe here (public issue #2057, @cammcd)
  const winFallback = join(homedir(), ".local", "bin", "claude.exe");
  return process.platform === "win32" && existsSync(winFallback) ? winFallback : "claude";
}

/**
 * How to launch the claude CLI without a shell. On Windows npm installs `claude.cmd`,
 * a cmd-shim that Node/Bun cannot spawn directly (EINVAL), and `shell: true` would
 * push the system prompt (an argv item) through cmd.exe. Instead read the shim, find the
 * real target it launches, and spawn that: an `.exe` directly, a `.js` through `node`.
 * Non-win32 platforms and any non-.cmd/.bat bin pass through byte-identical.
 * public issue #2057, @cammcd (the reporter's shell:true patch deliberately not taken)
 */
export function claudeSpawnTarget(
  bin: string,
  platform: NodeJS.Platform = process.platform,
  readShim: (path: string) => string = (p) => readFileSync(p, 'utf8'),
  exists: (path: string) => boolean = existsSync,
): { cmd: string; prefixArgs: string[] } {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(bin)) return { cmd: bin, prefixArgs: [] };
  let text: string;
  try { text = readShim(bin); } catch (e) {
    throw new Error(`claude: cannot read the cmd shim ${bin}: ${(e as Error).message}`);
  }
  // npm shim line: "%_prog%"  "%dp0%\node_modules\...\cli.js" %*  (the node.exe probe is not the target)
  const targets = [...text.matchAll(/"%dp0%\\([^"%\r\n]+)"/gi)]
    .map((m) => m[1])
    .filter((rel) => !/^node(?:\.exe)?$/i.test(rel));
  const rel = targets[targets.length - 1];
  if (!rel) throw new Error(`claude: cannot find the launch target in the cmd shim ${bin}`);
  const target = winPath.join(winPath.dirname(bin), rel);
  if (!exists(target)) throw new Error(`claude: cmd shim ${bin} points at ${target}, which does not exist`);
  if (/\.exe$/i.test(target)) return { cmd: target, prefixArgs: [] };
  if (/\.[cm]?js$/i.test(target)) return { cmd: 'node', prefixArgs: [target] };
  throw new Error(`claude: unsupported launch target ${target} in the cmd shim ${bin}`);
}

/**
 * Byte threshold above which the system prompt rides a 0600 temp file instead
 * of argv. Windows launches `claude.cmd` through cmd.exe, whose WHOLE command
 * line caps at 8191 characters, so the Linux-sized 100 KB threshold never fires
 * there and every real system prompt dies with "command line is too long"
 * (contributor evidence: 6000 passes, 9000 fails). darwin/linux keep 100_000,
 * byte-identical to before. public issue #2003, @aveneri
 */
export function systemPromptSpillBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? 6_000 : 100_000;
}

/**
 * Shape-tolerant parse of `claude --output-format json` stdout.
 *
 * The envelope is not always the whole of stdout: MCP servers and plugins log
 * to stdout ahead of it, and some CLI builds emit a JSON ARRAY of stream events
 * whose last `type:"result"` element is the envelope. `--strict-mcp-config`
 * removes the usual source of the noise; this parse is the backstop so a stray
 * line can never turn a successful call into "Failed to parse claude JSON
 * envelope" (public issue #1994, @spec-vova; public PR #1976, @Drizzt321).
 *
 * Order: whole stdout → last parseable line, scanning from the end. An array
 * at either step resolves to its last `type:"result"` element (else its last
 * object). Returns null when nothing parses to an object.
 */
/** A deadline-killed call whose CLI streamed output in the last STREAM_FRESH_MS, with no retry after it: the model was still producing. */
export const DEADLINE_STREAMING = "(streaming:";
/** A deadline-killed call whose CLI had gone quiet or was retrying the API: the transport stalled, whatever the model. */
export const DEADLINE_STALLED = "(stalled:";
/** How recent the last streamed output must be for a deadline hit to count as the model still producing. */
export const STREAM_FRESH_MS = 60_000;

/**
 * Reads a claude stream-json stdout as it arrives: when output last streamed (any `stream_event`: text, thinking or tool
 * input) and each `system/api_retry` the CLI sent (code.claude.com headless docs, "Handle API retries").
 */
export function streamWatch(startedAt: number, now: () => number = Date.now) {
  let carry = "", lastOutputAt: number | null = null;
  const retries: { at: number; error: string; status: number | null }[] = [];
  return {
    feed(chunk: string): void {
      const lines = (carry + chunk).split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        if (line.includes('"stream_event"')) { lastOutputAt = now(); continue; }
        if (!line.includes('"api_retry"')) continue;
        try {
          const e = JSON.parse(line) as { subtype?: string; error?: string; error_status?: number | null };
          if (e.subtype === "api_retry") retries.push({ at: now(), error: String(e.error ?? "unknown"), status: e.error_status ?? null });
        } catch { /* a partial or foreign line carries no retry */ }
      }
    },
    /** The words a deadline error carries: streaming when output arrived in the last STREAM_FRESH_MS and no retry followed it. */
    verdict(killedAt = now()): string {
      const since = lastOutputAt ?? startedAt, after = retries.filter((r) => r.at >= since);
      if (lastOutputAt !== null && killedAt - lastOutputAt <= STREAM_FRESH_MS && after.length === 0)
        return `${DEADLINE_STREAMING} last output ${Math.round((killedAt - lastOutputAt) / 1000)} s before the deadline)`;
      const why = after.length ? `; ${after.length} CLI retr${after.length === 1 ? "y" : "ies"}: ${[...new Set(after.map((r) => r.status ? `${r.error} ${r.status}` : r.error))].join(", ")}` : "";
      return `${DEADLINE_STALLED} ${lastOutputAt === null ? "no output streamed" : `no output for ${Math.round((killedAt - lastOutputAt) / 1000)} s`}${why})`;
    },
  };
}

export function parseClaudeEnvelope(stdout: string): Record<string, unknown> | null {
  const asObject = (v: unknown): Record<string, unknown> | null => {
    if (Array.isArray(v)) {
      const objs = v.filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null);
      const result = [...objs].reverse().find((e) => e.type === 'result');
      return result ?? objs[objs.length - 1] ?? null;
    }
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  };
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try { return asObject(JSON.parse(trimmed)); } catch { /* fall through to line scan */ }
  const lines = trimmed.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || (line[0] !== '{' && line[0] !== '[')) continue;
    try {
      const parsed = asObject(JSON.parse(line));
      if (parsed) return parsed;
    } catch { /* not this line */ }
  }
  return null;
}

/**
 * One-way switch: `--exclude-dynamic-system-prompt-sections` exists from
 * claude-code v2.1.98; an older CLI rejects the whole invocation with
 * "error: unknown option". On that exact stderr the attempt is retried once
 * without the flag and the switch stays off for the rest of the process, so
 * the retry cannot recur and no version probe is needed. Never widened to any
 * other unknown option — a typo elsewhere must still fail loud.
 * public issue #2004, @aveneri
 */
let excludeDynamicSectionsSupported = true;
const EXCLUDE_DYNAMIC_FLAG = '--exclude-dynamic-system-prompt-sections';

/** The run levels — IS models.ts EffortLevel, not a copy of it. Declaring the
 * names twice is what let the 2026-06-10 rename break callers silently: a
 * consumer typed against a stale copy still type-checked (public PR #1648,
 * @elhoim). Aliasing binds this surface to the single source of truth, so a
 * level renamed in models.ts breaks stale call sites at the type level. */
export type InferenceLevel = EffortLevel;

/** Derived from EFFORT_MODEL's keys — the runtime validator follows the same
 * source of truth as the type, so the two can never disagree.
 *
 * Sorted ascending rather than left in object-key order: this list is the
 * user-facing error text, and deriving it flipped the message to
 * "max | high | medium | low", breaking the contract test that pins the
 * ascending form. Derivation is the win; key order is an implementation
 * detail that must not leak into the message. */
const LEVEL_ORDER: readonly string[] = ['low', 'medium', 'high', 'max'];
const VALID_LEVELS: readonly InferenceLevel[] = (Object.keys(EFFORT_MODEL) as InferenceLevel[])
  .slice()
  .sort((a, b) => LEVEL_ORDER.indexOf(a) - LEVEL_ORDER.indexOf(b));

/** Validate a level name. Throws on anything outside the four canonical names — aliasing an
 * unknown name to a default is how a caller silently gets the wrong model, so fail loud. */
export function normalizeLevel(level: string | undefined): InferenceLevel {
  if (!level) return 'medium';
  if ((VALID_LEVELS as readonly string[]).includes(level)) return level as InferenceLevel;
  throw new Error(`[Inference] unknown level '${level}' — use ${VALID_LEVELS.join(' | ')} (legacy fast/standard/smart names were removed 2026-06-10)`);
}

export interface InferenceOptions {
  systemPrompt: string;
  userPrompt: string;
  level?: InferenceLevel;
  expectJson?: boolean;
  timeout?: number;
  /** Optional image file paths, every one attached as an inline image block (stream-json input) with no tool enabled.
   * PNG, JPEG, GIF and WebP up to INLINE_IMAGE_MAX_BYTES go as they are; any other file is converted to a JPEG that
   * fits (shrinkImageForInline), or the call fails with an ImageInputError reason. Routes through subscription. */
  imagePaths?: string[];
  /** Optional cap (ms) for the max→high fallback attempt. Set it when a max-level caller
   * runs under a hook ceiling, so the top-rung attempt plus its fallback both fit inside
   * that budget. No caller sets it today; it exists for the next hook-bound max caller.
   * Callers WITHOUT a ceiling omit it, letting the fallback inherit the full `timeout` and
   * degrade gracefully instead of failing on a too-tight retry. */
  fallbackTimeoutMs?: number;
  /** Optional reasoning-effort override for this call (default: UNIFORM_HARNESS_EFFORT). Classification-shaped
   * batch work runs fine at `low`; the default stays `high` so no existing caller changes behaviour. */
  effort?: HarnessEffort;
  /** Vendor override for this call (default: resolveVendor()). */
  vendor?: InferenceVendor;
  /** Explicit model id overriding the level's model: a Claude id on the anthropic lane (the eval subject, the carrier, via LIFEOS/ROUTER/EvalRoute.ts), a Google id on the google lane (a Council seat that names its Google model). A lane ignores an id from another lab. The level still sets timeout and effort. */
  model?: string;
  /** Set false where a caller requires a specific vendor and must fail rather than silently switch. */
  allowVendorFallback?: boolean;
  /** Bound transient retry work for latency-sensitive callers. Defaults to three attempts. */
  maxAttempts?: number;
  /** JSON Schema for `expectJson` on the anthropic-api lane: sent as output_config.format so the answer is schema-valid JSON. Without it the text is parsed. Ignored by the other lanes. */
  jsonSchema?: Record<string, unknown>;
  /** OpenAI `service_tier`. `flex` halves the token price for jobs nobody is waiting on; a 400 naming service_tier drops the tier once and retries at default price (PREFERENCES § Model selection). Ignored on the anthropic lane. */
  serviceTier?: "flex";
  /** Set false for calls whose transcript nobody reads (Tex thread compactions): the claude CLI lane then passes
   * `--no-session-persistence`, so the call writes no Claude Code transcript (Tex ISA ISC-236). Omitted, the CLI
   * keeps its own default. Ignored by the other lanes, which never write a transcript. */
  persistSession?: boolean;
  /** Claude CLI lane only: read the reply as stream-json with partial messages, so a call killed at its timeout says in its
   * error whether output was still arriving or the CLI had stalled or was retrying (DEADLINE_STREAMING / DEADLINE_STALLED).
   * A benchmark scores a deadline hit as the model's only when the model was still producing (Gauntlet, 2026-11-12). */
  streamEvidence?: boolean;
  /** Claude CLI lane only: every stdout chunk as it arrives, for a caller that must see what a long call was producing
   * (Gauntlet ISC-479: what Opus streams through a 10-minute Ship call). Read-only; the reply is parsed as before. */
  streamTap?: (chunk: string) => void;
  /** Claude CLI lane with streamEvidence only: given the reply text streamed so far, the index to end the reply at, or null
   * to keep going. On an index the child is stopped and the call succeeds with the text up to it, as a native tool API
   * stops at its first tool call (Gauntlet ISC-479: Opus ran 218k characters past its first call until a 10-minute kill). */
  stopAt?: (text: string) => number | null;
  /** Cancels the call. A call aborted before it starts never runs; a running claude or codex child is killed and the call
   * fails with `aborted`, and no fallback attempt follows. The pay-per-token API lanes are only checked before they start. */
  signal?: AbortSignal;
}

/** Tokens a vendor reported for one call. Input counts cache reads and writes as well as fresh tokens. */
export interface InferenceUsage {
  input_tokens: number; output_tokens: number;
  /** The thinking share of output_tokens (`usage.output_tokens_details.thinking_tokens`), present only when the envelope reports it; never added on top of output_tokens, which already counts thinking. */
  reasoning_tokens?: number;
}

/** Token totals from a claude CLI JSON envelope: its `usage` block, else the sum of `modelUsage`. Undefined when neither carries numbers. */
export function claudeEnvelopeUsage(envelope: Record<string, unknown>): InferenceUsage | undefined {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const u = envelope.usage as Record<string, unknown> | undefined;
  if (u && typeof u === 'object' && (typeof u.input_tokens === 'number' || typeof u.output_tokens === 'number')) {
    const thinking = (u.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens;
    return { input_tokens: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens), output_tokens: n(u.output_tokens), ...(typeof thinking === 'number' && Number.isFinite(thinking) && thinking >= 0 ? { reasoning_tokens: thinking } : {}) };
  }
  const per = envelope.modelUsage as Record<string, Record<string, unknown>> | undefined;
  if (!per || typeof per !== 'object') return undefined;
  const rows = Object.values(per).filter((r) => r && typeof r === 'object' && (typeof r.inputTokens === 'number' || typeof r.outputTokens === 'number'));
  if (!rows.length) return undefined;
  return rows.reduce<InferenceUsage>((acc, r) => ({ input_tokens: acc.input_tokens + n(r.inputTokens) + n(r.cacheReadInputTokens) + n(r.cacheCreationInputTokens), output_tokens: acc.output_tokens + n(r.outputTokens) }), { input_tokens: 0, output_tokens: 0 });
}

const ABORTED = 'aborted';

export interface InferenceResult {
  success: boolean;
  output: string;
  parsed?: unknown;
  error?: string;
  latencyMs: number;
  level: InferenceLevel;
  /** Which vendor produced the answer (openai | anthropic | anthropic-api | google). */
  vendor?: InferenceVendor;
  /** The model sent to the OpenAI route. */
  requestedModel?: string;
  /** The model that ACTUALLY generated the answer, read back from the claude
   * JSON envelope's `modelUsage` map (the key with the most output tokens).
   * undefined when modelUsage is absent (older CLI / error envelopes). This is
   * PROOF of what ran — the requested model is never trusted as the executed one.
   * A `max` call that silently ran Opus instead of Fable is visible here. */
  executedModel?: string;
  /** True when `executedModel`'s family does not match the requested tier
   * (`EFFORT_MODEL[level]`) — a silent downgrade (e.g. max asked Fable, ran
   * Opus). undefined when executedModel is unknown. Logged to
   * MEMORY/OBSERVABILITY/model-verification.jsonl. */
  modelDowngraded?: boolean;
  /** Tokens the vendor reported (claude CLI envelope). Absent when the lane reports none (codex exec): never a guessed zero. */
  usage?: InferenceUsage;
}

// Level configurations — models resolve via models.ts EFFORT_MODEL (the single
// edit point on a lineup change). No model names appear here. `effort` is the
// REASONING-EFFORT axis (the CLI `--effort` flag), resolved through
// models.ts UNIFORM_HARNESS_EFFORT — the one source of truth for the model-rung
// → reasoning-effort mapping. Reasoning ceiling is `high` (max also resolves to
// high). These are two distinct axes; see THREE LEVEL AXES in models.ts.
const LEVEL_CONFIG: Record<InferenceLevel, { model: string; defaultTimeout: number; effort: HarnessEffort }> = {
  // Low is Haiku on the subscription, not the EFFORT_MODEL low rung (2026-10-12).
  low: { model: 'haiku', defaultTimeout: 15000, effort: UNIFORM_HARNESS_EFFORT },
  medium: { model: modelForEffort('medium'), defaultTimeout: 30000, effort: UNIFORM_HARNESS_EFFORT },
  high: { model: modelForEffort('high'), defaultTimeout: 90000, effort: UNIFORM_HARNESS_EFFORT },
  // `max` uses a PINNED id, not an alias: the top-rung CLI alias cannot be verified from a
  // nested-session-blocked context, so resolve it explicitly. inference() adds a max→high
  // fallback below, which is a real degrade because the two rungs are distinct models.
  //
  // Every `effort` field reads UNIFORM_HARNESS_EFFORT DIRECTLY — it is a scalar, not a
  // per-level record. Indexing it (`.low`, `.max`) yields undefined, which spawns
  // `--effort undefined` on every call and silently drops the effort setting rather than
  // failing. tsc catches that shape; keep this file inside `bun run test` so something does.
  max: { model: pinnedModelForEffort('max'), defaultTimeout: 120000, effort: UNIFORM_HARNESS_EFFORT },
};

/** Determine which model actually produced the answer, and whether the requested
 * tier was silently downgraded, from a claude JSON envelope's `modelUsage` map
 * (keyed by executed model id). The integrity primitive behind executed-model
 * verification: the system reports what RAN, not what it requested.
 *
 * How the answer model is identified: Claude Code fires a background haiku pass
 * (conversation title / summary) on every turn that SHARES this envelope and can
 * have token counts comparable to a short answer. So we FILTER haiku first (unless
 * haiku was requested), then take the highest-OUTPUT model among the rest as the
 * author. Presence alone is not enough — a mid-run fallback (a small fable
 * safety-classifier pass, then opus authoring the answer) leaves BOTH in the
 * envelope, and family-presence would call that "fable ran"; output picks the
 * real author. Returns {} when modelUsage is absent (older CLI / error
 * envelopes) — never guesses. */
export function verifyExecutedModel(modelUsage: unknown, expectedTier: string): { executed?: string; downgraded?: boolean } {
  if (!modelUsage || typeof modelUsage !== 'object') return {};
  const keys = Object.keys(modelUsage as Record<string, unknown>);
  if (keys.length === 0) return {};
  // Background utility model in Claude Code is haiku (title/summary). Filter it so
  // it can't be mistaken for the answer — UNLESS haiku was the requested tier.
  const answerKeys = expectedTier === 'haiku' ? keys : keys.filter((k) => !k.includes('haiku'));
  const pool = answerKeys.length > 0 ? answerKeys : keys; // only-haiku (downgrade-to-haiku) edge
  // The ANSWER model is the highest-OUTPUT model in the pool. A mid-run fallback
  // (small fable classifier pass + opus answer) leaves both, so presence alone
  // would misreport authorship; output identifies who actually answered.
  let executed = pool[0];
  let bestOut = -1;
  for (const k of pool) {
    const u = (modelUsage as Record<string, { outputTokens?: unknown }>)[k];
    const out = u && typeof u.outputTokens === 'number' ? u.outputTokens : 0;
    if (out > bestOut) { bestOut = out; executed = k; }
  }
  const downgraded = executed ? !executed.includes(expectedTier) : undefined;
  return { executed, downgraded };
}

/** The tier a call should run on: a pinned model's own tier, whether it is pinned
 * by full id or by tier alias ("fable", "opus[1m]"), else the level's default.
 * An alias used to fall through to EFFORT_MODEL[level] and log a false downgrade
 * (public issue #2748, @IvanLeontev-stack). */
export function expectedTierFor(pinnedModel: string | undefined, level: InferenceLevel): string {
  const pinnedTier = pinnedModel ? parseClaudeId(resolveCarrierId(pinnedModel) ?? pinnedModel)?.tier : null;
  if (pinnedTier) return pinnedTier;
  // The level's own model, not the EFFORT_MODEL rung: low asks for Haiku while that table's low rung is Sonnet, and
  // reading the table logged every low call as a downgrade.
  const asked = LEVEL_CONFIG[level].model;
  return parseClaudeId(resolveCarrierId(asked) ?? asked)?.tier ?? EFFORT_MODEL[level];
}

/** Append a model-verification record. The system NEVER claims a model ran
 * without this proof — a `max` (Fable) call that silently executes Opus is the
 * exact drift this catches and makes auditable. Logging must never break inference. */
function logModelVerification(entry: Record<string, unknown>): void {
  try {
    const dir = lifeosPath('MEMORY', 'OBSERVABILITY');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'model-verification.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* observability must never break inference */ }
}

/**
 * Image input for the claude CLI. File mentions are switched off for every headless child (ClaudeChildEnv,
 * GHSA-3vv7-x96m-jjhp), so an `@path` in the prompt stays text, and a model that had to call Read to see an image
 * sometimes skipped the call at low effort and answered blind. So every image goes in as a base64 image block through
 * `--input-format stream-json`, attached on every call, and the child runs with no tools at all (`--tools ""`).
 * A file the API cannot take as it is (a format such as HEIC or TIFF, or over the inline byte cap) is converted to a
 * JPEG that fits before the call (shrinkImageForInline: macOS `sips`, else ImageMagick); when no converter is present
 * or the result still does not fit, the call is refused with an ImageInputError. No image is ever handed to the model
 * as a path to read: the CLI's Read tool is not confined by the working folder or by path allow rules, so a grant for
 * one image's folder would let injected prompt text read every file beside it (release review b342d54a, 5dfa6043).
 */
export type InlineImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
/** Raw-byte cap for an inline image: its base64 form must stay under the Messages API's 5 MB image limit. */
export const INLINE_IMAGE_MAX_BYTES = 3_750_000;
export interface InlineImage { path: string; media_type: InlineImageMediaType; data: string }
export interface ImageInputPlan { inline: InlineImage[]; viaRead: string[] }

/** The image format from its magic bytes, or null when it is not one the API takes inline. */
export function sniffImageMediaType(bytes: Uint8Array): InlineImageMediaType | null {
  const at = (i: number, ...sig: number[]) => sig.every((b, k) => bytes[i + k] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** Split image paths into files the API takes inline as they are and files that need converting first
 *  (`viaRead`, the name its preflight callers read; nothing in it is read through a tool). Throws when a file cannot be read. */
export function planImageInput(paths: string[], read: (p: string) => Uint8Array = (p) => readFileSync(p)): ImageInputPlan {
  const plan: ImageInputPlan = { inline: [], viaRead: [] };
  for (const p of paths) {
    const bytes = read(p);
    const inline = asInline(p, bytes);
    if (inline) plan.inline.push(inline);
    else plan.viaRead.push(p);
  }
  return plan;
}

/** The bytes as an inline image, or null when the API would not take them as they are. Pure. */
function asInline(path: string, bytes: Uint8Array): InlineImage | null {
  const media = sniffImageMediaType(bytes);
  if (!media || bytes.length === 0 || bytes.length > INLINE_IMAGE_MAX_BYTES) return null;
  return { path, media_type: media, data: Buffer.from(bytes).toString('base64') };
}

/** Why an image could not be made to fit inline. A typed failure the caller turns into a refused call. */
export type ImageInputFailure = 'no-converter' | 'convert-failed' | 'too-large';
export class ImageInputError extends Error {
  constructor(readonly kind: ImageInputFailure, readonly path: string, detail: string) {
    super(`${path}: ${detail}`);
    this.name = 'ImageInputError';
  }
}

/** An image converter on this machine: macOS `sips` (always present there), or ImageMagick. */
export type ImageConverter = { tool: 'sips' | 'magick' | 'convert'; bin: string };

/** The converter to use, or null when none is installed. sips on macOS; ImageMagick (v7 `magick`, v6 `convert`) elsewhere,
 *  never Windows' unrelated `convert.exe`. Pure given its lookups. */
export function findImageConverter(
  platform: string = process.platform,
  which: (name: string) => string | null = (n) => Bun.which(n),
  exists: (p: string) => boolean = existsSync,
): ImageConverter | null {
  if (platform === 'darwin' && exists('/usr/bin/sips')) return { tool: 'sips', bin: '/usr/bin/sips' };
  const magick = which('magick');
  if (magick) return { tool: 'magick', bin: magick };
  const convert = platform === 'win32' ? null : which('convert');
  return convert ? { tool: 'convert', bin: convert } : null;
}

/** Longest-side sizes tried in turn until the JPEG fits; 1568 is the size the API itself scales a large image to. */
export const SHRINK_SIDES = [2048, 1568, 1024, 768, 512] as const;

/** The argv that writes `input` as a JPEG no larger than `side` on its longest edge. The input is an absolute path, so
 *  ImageMagick never reads a leading "coder:" prefix from it; `[0]` takes the first frame. Pure. */
export function converterArgv(c: ImageConverter, input: string, output: string, side: number): string[] {
  if (c.tool === 'sips') return [c.bin, '-s', 'format', 'jpeg', '-s', 'formatOptions', '85', '-Z', String(side), input, '--out', output];
  return [c.bin, ...(c.tool === 'magick' ? ['convert'] : []), `${input}[0]`, '-auto-orient', '-resize', `${side}x${side}>`, '-quality', '85', `jpeg:${output}`];
}

type RunConverter = (argv: string[]) => { status: number | null; stdout: string; stderr: string };
const runConverterSync: RunConverter = (argv) => {
  const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.error ? r.error.message : (r.stderr ?? '') };
};

/** The sides to try for an image whose longest edge is `longest` (unknown: all of them). sips -Z enlarges a smaller
 *  image, so no side above the image's own is tried; the image's own size comes first when it is under the top step. Pure. */
export function shrinkSides(longest: number | null): number[] {
  if (longest === null || !Number.isFinite(longest) || longest <= 0) return [...SHRINK_SIDES];
  return [...new Set([Math.min(longest, SHRINK_SIDES[0]), ...SHRINK_SIDES.filter((s) => s < longest)])];
}

/**
 * Converts one image the API cannot take as it is into a JPEG that fits the inline cap, stepping down SHRINK_SIDES until it
 * does. The JPEG is written in a private temp folder that is removed before this returns. Throws ImageInputError when no
 * converter is installed, the converter fails, or even the smallest step is over the cap.
 */
export function shrinkImageForInline(
  path: string,
  deps: { converter?: ImageConverter | null; run?: RunConverter; read?: (p: string) => Uint8Array } = {},
): InlineImage {
  const converter = deps.converter === undefined ? findImageConverter() : deps.converter;
  if (!converter) throw new ImageInputError('no-converter', path, 'not a PNG, JPEG, GIF or WebP within the inline limit, and no image converter (sips or ImageMagick) is installed to make it one');
  const run = deps.run ?? runConverterSync;
  const read = deps.read ?? ((p: string) => readFileSync(p));
  const input = resolvePath(path);
  let longest: number | null = null;
  if (converter.tool === 'sips') {
    const probe = run([converter.bin, '-g', 'pixelWidth', '-g', 'pixelHeight', input]);
    const dims = [...probe.stdout.matchAll(/pixel(?:Width|Height):\s*(\d+)/g)].map((m) => Number(m[1]));
    if (probe.status !== 0 || dims.length !== 2) throw new ImageInputError('convert-failed', path, `sips could not read the image (${probe.stderr.trim().slice(0, 160) || `exit ${probe.status}`})`);
    longest = Math.max(...dims);
  }
  const dir = mkdtempSync(join(tmpdir(), 'lifeos-inline-image-'));
  try {
    const output = join(dir, 'image.jpg');
    let last = 0;
    for (const side of shrinkSides(longest)) {
      const r = run(converterArgv(converter, input, output, side));
      if (r.status !== 0 || !existsSync(output)) throw new ImageInputError('convert-failed', path, `${converter.tool} could not convert the image (${r.stderr.trim().slice(0, 160) || `exit ${r.status}`})`);
      const bytes = read(output);
      const inline = asInline(path, bytes);
      if (inline) return inline;
      if (sniffImageMediaType(bytes) !== 'image/jpeg') throw new ImageInputError('convert-failed', path, `${converter.tool} did not write a JPEG`);
      last = bytes.length;
      unlinkSync(output);
    }
    throw new ImageInputError('too-large', path, `still ${last} bytes at ${SHRINK_SIDES.at(-1)}px, over the ${INLINE_IMAGE_MAX_BYTES}-byte inline limit`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every image as an inline block, in the order given: as it is when the API takes it, else converted to fit.
 *  Throws the read error for an unreadable file and ImageInputError for one that cannot be made to fit. */
export function inlineImages(
  paths: string[],
  read: (p: string) => Uint8Array = (p) => readFileSync(p),
  shrink: (p: string) => InlineImage = (p) => shrinkImageForInline(p),
): InlineImage[] {
  return paths.map((p) => asInline(p, read(p)) ?? shrink(p));
}

/** One stream-json user message: the inline images first, then the prompt text. */
export function streamJsonUserMessage(images: InlineImage[], text: string): string {
  const content = [
    ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } })),
    { type: 'text', text },
  ];
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}

/**
 * The CLI arguments and stdin payload for one claude spawn's prompt and images. Pure, so the image
 * attachment contract is testable without spawning the CLI. The child never has a tool: images ride inline.
 */
export function claudePromptInput(userPrompt: string, images: InlineImage[]): { args: string[]; stdin: string } {
  // #1158: `claude --print` parses a leading-slash prompt ("/interview") as a CLI slash command →
  // "Unknown command: /X" → downstream JSON-parse failure. Prefix such prompts so they reach the model as text.
  const text = /^\s*\//.test(userPrompt) ? `User message: ${userPrompt}` : userPrompt;
  const args = [
    '--tools', '',
    // stream-json input needs stream-json output, and print-mode stream-json output needs --verbose;
    // parseClaudeEnvelope takes the trailing `type:"result"` line, which carries the same envelope fields.
    ...(images.length ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']),
  ];
  return { args, stdin: images.length ? streamJsonUserMessage(images, text) : text };
}

/**
 * Run inference with configurable level
 */
// Every claude CLI child holds one machine-wide model slot (ModelSlots.ts), so no caller's fan-out can peg the machine.
async function inferenceAttempt(options: InferenceOptions, modelOverride?: string): Promise<InferenceResult> {
  return withModelSlot(`claude ${modelOverride ?? options.level ?? ""}`.trim(), () => claudeCliAttempt(options, modelOverride));
}
async function claudeCliAttempt(options: InferenceOptions, modelOverride?: string): Promise<InferenceResult> {
  const level = normalizeLevel(options.level);
  const config = LEVEL_CONFIG[level];
  const startTime = Date.now();
  const timeout = options.timeout || config.defaultTimeout;
  const model = modelOverride ?? options.model ?? config.model;
  const endpoint = inferenceEndpoint(process.env);
  if (endpoint) {
    if (options.imagePaths?.length) {
      return { success: false, output: '', error: 'Fleet inference does not support images', latencyMs: Date.now() - startTime, level };
    }
    const reply = await postInference(endpoint, {
      system: options.systemPrompt, user: claudePromptInput(options.userPrompt, []).stdin, model, timeoutMs: timeout,
    }, options.signal);
    const latencyMs = Date.now() - startTime;
    if (!reply.ok) return { success: false, output: '', error: reply.error, latencyMs, level };
    const output = reply.text.trim();
    if (!options.expectJson) return { success: true, output, latencyMs, level };
    const parsed = parseLooseJson(output);
    return parsed === null ? { success: false, output, error: 'Failed to parse JSON response', latencyMs, level }
      : { success: true, output, parsed, latencyMs, level };
  }

  return new Promise((resolve) => {
    // Unset CLAUDECODE so nested `claude` invocations don't trigger the
    // nested-session guard (hooks run inside Claude Code's environment).
    // BILLING and nesting: subscription only, no nested-session guard, no local-proxy base URL, never the desktop
    // voice channel, USER filled for a launchd-style environment. One rule for every headless claude child:
    // lib/ClaudeChildEnv.ts (public issue #2525, @drpaulobernardy).
    const env = claudeChildEnv(process.env, { fillUser: true });

    let images: InlineImage[] = [];
    if (options.imagePaths && options.imagePaths.length > 0) {
      try {
        images = inlineImages(options.imagePaths);
      } catch (e) {
        // A missing, unreadable or unconvertible image fails the call, never reaches the model as a blind prompt.
        const what = e instanceof ImageInputError ? `image not usable inline (${e.kind})` : 'image unreadable';
        resolve({ success: false, output: '', error: `${what}: ${e instanceof Error ? e.message : String(e)}`, latencyMs: Date.now() - startTime, level });
        return;
      }
    }
    const promptInput = claudePromptInput(options.userPrompt, images);

    // Large system prompts must not ride argv (public issue #1534, @christauff):
    // Linux's per-arg MAX_ARG_STRLEN (~128 KiB) kills the exec with E2BIG, and
    // macOS has no per-arg cap so the bug only bites Linux installs. Route big
    // prompts through a 0600 temp file + --system-prompt-file (verified
    // supported by the installed claude CLI). Byte length, not char count —
    // the kernel limit is bytes.
    let systemPromptFile: string | null = null;
    let systemPromptArgs = ['--system-prompt', options.systemPrompt];
    if (Buffer.byteLength(options.systemPrompt, 'utf8') > systemPromptSpillBytes()) {  // public issue #2003, @aveneri
      systemPromptFile = join(tmpdir(), `lifeos-sysprompt-${randomUUID()}.md`);
      writeFileSync(systemPromptFile, options.systemPrompt, { mode: 0o600 });
      systemPromptArgs = ['--system-prompt-file', systemPromptFile];
    }
    const cleanupSystemPromptFile = () => {
      if (systemPromptFile) {
        try { unlinkSync(systemPromptFile); } catch { /* already gone */ }
        systemPromptFile = null;
      }
    };

    const args = [
      '--print',
      '--model', model,
      '--effort', options.effort ?? config.effort,  // per-call override (additive, 2026-08-31); default stays the uniform level
      ...promptInput.args,
      // v3.23 C2: cache-friendly prompt prefix (claude-code v2.1.98+); dropped
      // for the rest of the process once an older CLI rejects it (public issue #2004, @aveneri)
      ...(excludeDynamicSectionsSupported ? [EXCLUDE_DYNAMIC_FLAG] : []),
      '--safe-mode', // public PR #2120, @pai-scaffolde: replace --setting-sources '' with --safe-mode
      // No --mcp-config is ever passed here, so strict mode loads NO MCP servers:
      // the user's servers were starting inside every inference child, logging
      // to stdout ahead of the JSON envelope and breaking the parse (public issue #1994, @spec-vova)
      '--strict-mcp-config',
      // Pin verbose off so a user-level `verbose:true` cannot switch the envelope
      // to the streamed-array shape (public PR #1976, @Drizzt321)
      '--settings', options.streamEvidence ? '{"verbose":true}' : '{"verbose":false}',
      ...(options.persistSession === false ? ['--no-session-persistence'] : []),
      ...systemPromptArgs,
    ];

    if (options.streamEvidence) {
      // stream-json output needs --verbose in print mode; partial messages make each delta a line we can time.
      const at = args.indexOf('--output-format');
      if (at >= 0 && args[at + 1] === 'json') args.splice(at, 2, '--output-format', 'stream-json', '--verbose');
      if (!args.includes('--verbose')) args.push('--verbose');
      args.push('--include-partial-messages');
    }
    const watch = options.streamEvidence ? streamWatch(startTime) : null;
    // stopAt: the reply's text as it streams, and the model the CLI says it runs (system/init), so a stopped call still names it.
    let streamed = '', streamCarry = '', initModel: string | undefined, stopped = false;
    let stdout = '';
    let stderr = '';

    // public issue #2057, @cammcd: shell-free launch of npm's claude.cmd on Windows (see claudeSpawnTarget)
    const spawnTarget = claudeSpawnTarget(resolveClaudeBin());
    const proc = spawn(spawnTarget.cmd, [...spawnTarget.prefixArgs, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Write prompt via stdin to avoid ARG_MAX limits on large inputs. The #1158
    // leading-slash guard lives in claudePromptInput so it covers every caller.
    // A child that dies before reading its prompt (killed on a timeout, an abort or an overloaded machine) closes the
    // pipe, and an unhandled EPIPE on this stream crashed the caller's exit code although the 'close' handler below
    // already reports the failed call (stdin errors are handled here to keep the caller alive).
    proc.stdin.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'EPIPE') stderr += `stdin: ${e.message}\n`; });
    proc.stdin.write(promptInput.stdin);
    proc.stdin.end();

    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      stdout += chunk;
      watch?.feed(chunk);
      try { options.streamTap?.(chunk); } catch { /* a tap never breaks the call */ }
      if (!options.stopAt || !options.streamEvidence || stopped) return;
      const lines = (streamCarry + chunk).split('\n');
      streamCarry = lines.pop() ?? '';
      for (const line of lines) {
        if (line.includes('"text_delta"')) { try { streamed += String(JSON.parse(line).event?.delta?.text ?? ''); } catch { /* partial */ } }
        else if (initModel === undefined && line.includes('"init"')) { try { const e = JSON.parse(line); if (e.type === 'system' && e.subtype === 'init' && typeof e.model === 'string') initModel = e.model; } catch { /* partial */ } }
      }
      const cut = options.stopAt(streamed);
      if (cut === null) return;
      stopped = true;
      clearTimeout(timeoutId);
      proc.kill('SIGTERM');
      cleanupSystemPromptFile();
      resolve({ success: true, output: streamed.slice(0, cut), latencyMs: Date.now() - startTime, level, ...(initModel ? { executedModel: initModel } : {}) });
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    // Handle timeout
    const timeoutId = setTimeout(() => {
      proc.kill('SIGTERM');
      cleanupSystemPromptFile();
      resolve({
        success: false,
        output: '',
        error: `Timeout after ${timeout}ms${watch ? ` ${watch.verdict()}` : ''}`,
        latencyMs: Date.now() - startTime,
        level,
      });
    }, timeout);

    // The caller's cancellation kills the child at once; the close handler below then does nothing.
    const onAbort = () => {
      clearTimeout(timeoutId);
      proc.kill('SIGTERM');
      cleanupSystemPromptFile();
      resolve({ success: false, output: '', error: ABORTED, latencyMs: Date.now() - startTime, level });
    };
    if (options.signal?.aborted) onAbort(); else options.signal?.addEventListener('abort', onAbort, { once: true });

    proc.on('close', (code) => {
      clearTimeout(timeoutId);
      if (stopped) return;
      options.signal?.removeEventListener('abort', onAbort);
      cleanupSystemPromptFile();
      if (options.signal?.aborted) return;
      const latencyMs = Date.now() - startTime;

      const rawEnvelope = stdout.trim();

      // Older CLI rejected the cache flag: flip the one-way switch and retry this
      // attempt once without it (public issue #2004, @aveneri). Scoped to THIS
      // flag's name so any other unknown option still fails loud below.
      if (code !== 0 && excludeDynamicSectionsSupported && /unknown option/i.test(stderr) && stderr.includes(EXCLUDE_DYNAMIC_FLAG)) {
        excludeDynamicSectionsSupported = false;
        console.error(`[Inference] installed claude CLI rejects ${EXCLUDE_DYNAMIC_FLAG}; retrying once without it (claude-code < 2.1.98)`);
        resolve(inferenceAttempt(options, modelOverride));
        return;
      }

      if (code !== 0 && !rawEnvelope) {
        resolve({
          success: false,
          output: stdout,
          error: stderr || `Process exited with code ${code}`,
          latencyMs,
          level,
        });
        return;
      }

      // Shape-tolerant: stray stdout lines or a stream-event array no longer
      // fail the call (public issue #1994, @spec-vova; public PR #1976, @Drizzt321)
      const envelope = parseClaudeEnvelope(rawEnvelope);
      if (!envelope) {
        resolve({
          success: false,
          output: stdout,
          error: "Failed to parse claude JSON envelope",
          latencyMs,
          level,
        });
        return;
      }
      const stopReason = envelope.stop_reason;
      const resultText = typeof envelope.result === 'string' ? envelope.result : undefined;

      // EXECUTED-MODEL VERIFICATION (integrity linchpin). Read back which model
      // actually ran from `modelUsage`, compare it to the requested tier, and log
      // any silent downgrade. A `max` call that runs Opus instead of Fable is
      // caught HERE instead of being reported as Fable. Logged for max (Fable
      // audit trail) and for any downgrade at any level.
      const expectedTier = expectedTierFor(modelOverride ? undefined : options.model, level);
      const { executed: executedModel, downgraded: modelDowngraded } = verifyExecutedModel(envelope.modelUsage, expectedTier);
      const usage = claudeEnvelopeUsage(envelope);
      // The ladder lights the model that answered; the subprocess transcript is not this session's, so nothing double counts.
      if (executedModel) recordModelUse(executedModel, Number((envelope.modelUsage as Record<string, { outputTokens?: number }> | undefined)?.[executedModel]?.outputTokens ?? 0), process.env, options.effort ?? config.effort);
      if (executedModel && (modelDowngraded || level === 'max')) {
        logModelVerification({ level, requested: model, expected_tier: expectedTier, executed: executedModel, downgraded: !!modelDowngraded, latency_ms: latencyMs });
      }

      // 2026-06 Fable contract: refusals arrive as HTTP-200 JSON with stop_reason:"refusal".
      if (stopReason === 'refusal') {
        resolve({
          success: false,
          output: resultText ?? '',
          error: `refusal: claude JSON envelope stop_reason=${String(stopReason)}`,
          latencyMs,
          level,
        });
        return;
      }

      if (envelope.is_error === true) {
        resolve({
          success: false,
          output: resultText ?? '',
          error: `api error: claude JSON envelope is_error=true api_error_status=${String(envelope.api_error_status)}`,
          latencyMs,
          level,
        });
        return;
      }

      if (resultText === undefined) {
        resolve({
          success: false,
          output: stdout,
          error: 'Claude JSON envelope missing result field',
          latencyMs,
          level,
        });
        return;
      }

      if (code !== 0) {
        resolve({
          success: false,
          output: resultText,
          error: stderr || `Process exited with code ${code}`,
          latencyMs,
          level,
        });
        return;
      }

      const output = resultText.trim();

      // Parse JSON if requested
      if (options.expectJson) {
        // Try both object and array matches — use whichever parses successfully.
        // The greedy object regex /\{[\s\S]*\}/ can capture invalid substrings
        // when the LLM wraps a JSON array inside markdown or explanatory text
        // that happens to contain braces. By trying both candidates and
        // validating with JSON.parse, we handle arrays and objects reliably.
        for (const candidate of jsonCandidates(output)) {
          if (!candidate) continue;
          try {
            const parsed = JSON.parse(candidate);
            resolve({
              success: true,
              output,
              parsed,
              executedModel,
              modelDowngraded,
              ...(usage ? { usage } : {}),
              latencyMs,
              level,
            });
            return;
          } catch { /* try next candidate */ }
        }
        resolve({
          success: false,
          output,
          error: 'Failed to parse JSON response',
          // The tokens were spent even though the answer did not parse; callers that sum cost need them.
          ...(usage ? { usage } : {}),
          latencyMs,
          level,
        });
        return;
      }

      resolve({
        success: true,
        output,
        executedModel,
        modelDowngraded,
        ...(usage ? { usage } : {}),
        latencyMs,
        level,
      });
    });

    proc.on('error', (err) => {
      clearTimeout(timeoutId);
      options.signal?.removeEventListener('abort', onAbort);
      cleanupSystemPromptFile();
      resolve({
        success: false,
        output: '',
        error: err.message,
        latencyMs: Date.now() - startTime,
        level,
      });
    });
  });
}

/**
 * Run inference with configurable level.
 *
 * max → top-rung model (classifier + deep skills). Because the
 * classifier is the highest-leverage decision in LifeOS, a max-model failure must
 * NOT hard-break it: this wrapper retries once on the `high` model when the
 * max attempt fails, so a top-rung outage degrades one rung rather than to a
 * fail-safe-E3-on-everything state. The retry only fires for level max; all
 * other levels are a single attempt (unchanged behavior). A fired fallback
 * logs to stderr so a silent "always falling back" state is visible in
 * observability.
 */
/**
 * The outermost {…} and […] spans, the one that opens first tried first. Trying
 * the object first turned a one-item array `[{…}]` into its bare element, so
 * callers expecting an array (the lifelog idea sweep) failed on any one-idea day.
 */
function jsonCandidates(output: string): string[] {
  // The span from the first opener to the last closer, as the greedy patterns `{…}` and `[…]` matched it, found by
  // position: on a reply of many openers and no closer the patterns backtracked in quadratic time and held the
  // event loop for seconds (Astra's audit of the Council's xAI seat, 2026-12-13, Router R511).
  const span = (open: string, close: string): { index: number; text: string } | null => {
    const a = output.indexOf(open), b = output.lastIndexOf(close);
    return a >= 0 && b > a ? { index: a, text: output.slice(a, b + 1) } : null;
  };
  return [span("{", "}"), span("[", "]")]
    .filter((m): m is { index: number; text: string } => m !== null)
    .sort((x, y) => x.index - y.index)
    .map((m) => m.text);
}

/** Extract the JSON object/array a model wrapped in prose; null when neither parses. */
export function parseLooseJson(output: string): unknown {
  for (const candidate of jsonCandidates(output)) {
    if (!candidate) continue;
    try { return JSON.parse(candidate); } catch { /* try next */ }
  }
  return null;
}

/** Every OpenAI level runs through codex on the ChatGPT subscription; LifeOS holds no OpenAI API key (2026-10-12). */
export const SUBSCRIPTION_ONLY_LEVELS: ReadonlySet<EffortLevel> = new Set<EffortLevel>(["low", "medium", "high", "max"]);

/**
 * The `codex exec` argv for one subscription call: read-only, no tools needed, answer written to `finalFile`.
 * Text in, text out: the shell tools and web search are off, because --sandbox read-only fences writes but not
 * reads (the flags Gauntlet Bench already passes; public issue #2649, @rain77-work). Approval is pinned to never, the
 * documented headless value, so no run waits on a human it cannot reach (Harness model usage ISA ISC-11). No `--ephemeral`: the run's
 * session log is how the lane proves which model answered (Router R422), and the isolated home it lands in is
 * removed when the call ends.
 */
export function codexInferenceArgv(codex: string, model: string, finalFile: string, cwd: string, images: string[] = [], effort?: string): string[] {
  return [codex, "exec", "--model", model, ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
    "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "shell_snapshot",
    ...CODEX_TEXT_ONLY_FEATURES_OFF.flatMap((f) => ["-c", `features.${f}=false`]),
    "--sandbox", "read-only", "--skip-git-repo-check", "--json", "--cd", cwd, "-o", finalFile, ...images.flatMap((i) => ["-i", i]), "-"];
}

/**
 * The other codex features that hand a text-only turn a way to read this machine or carry text off it: the ChatGPT
 * apps and plugin connectors, the local browser and computer-use tools (the screen), code mode, image generation,
 * sub-agents, and view_image (a local image by path; `-i` attachments do not need it). Turning these features off keeps text-only turns from discovering unrelated tools. Set through
 * `-c features.<name>=false`, which an older codex that lacks a name ignores, where `--disable <name>` exits
 * "Unknown feature flag". public issue #2649, @rain77-work
 */
export const CODEX_TEXT_ONLY_FEATURES_OFF = [
  "apps", "plugins", "remote_plugin", "browser_use", "browser_use_external", "in_app_browser", "computer_use",
  "code_mode_host", "image_generation", "multi_agent", "multi_agent_v2", "view_image",
] as const;

/**
 * Whether a codex auth.json is a ChatGPT subscription login. `codex login --with-api-key` writes the same file with
 * an API key and no tokens, and codex then bills the API, so the file existing proves nothing. An `auth_mode`, when
 * present, must be a ChatGPT mode; without one, the file must hold ChatGPT tokens and no API key.
 */
export function codexSubscriptionAuth(text: string, source = "~/.codex/auth.json"): { ok: true } | { ok: false; error: string } {
  let j: Record<string, unknown>;
  try { j = JSON.parse(text) as Record<string, unknown>; } catch { return { ok: false, error: `${source} is not valid JSON` }; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, error: `${source} does not contain a Codex login` };
  const tokens = j.tokens as Record<string, unknown> | null | undefined;
  const hasTokens = !!tokens && typeof tokens === "object" && typeof tokens.access_token === "string" && tokens.access_token.length > 0;
  const mode = typeof j.auth_mode === "string" ? j.auth_mode : undefined;
  const hasKey = typeof j.OPENAI_API_KEY === "string" && j.OPENAI_API_KEY.length > 0;
  if (mode !== undefined ? /^chatgpt/i.test(mode) && hasTokens : hasTokens && !hasKey) return { ok: true };
  return { ok: false, error: `${source} is not a ChatGPT subscription login (API-key auth); run codex login with ChatGPT for this account; an API key is never used` };
}

/**
 * One `codex exec` turn on the ChatGPT subscription: an isolated codex home holding only the login, every
 * OpenAI API key stripped from the child, images attached with -i. No subscription login means an error,
 * never a fallback onto an API key. Shared by the high/max Inference lanes and the OpenAI vision judge.
 */
/** Output tokens across a codex --json event stream: the sum of every turn.completed usage (R202). Pure. */
export function codexStreamOutputTokens(text: string): number {
  let total = 0;
  for (const line of text.split("\n")) {
    if (!line.includes("turn.completed")) continue;
    try { const e = JSON.parse(line) as { type?: string; usage?: { output_tokens?: number } }; if (e.type === "turn.completed") total += Number(e.usage?.output_tokens ?? 0) || 0; } catch { /* a torn line */ }
  }
  return total;
}

/** How long a codex run gets between SIGTERM and SIGKILL, and again between SIGKILL and giving up on its exit. */
export const CODEX_KILL_GRACE_MS = 3_000;

/** The last `max` characters of a stream, read to its end so the writer never blocks on a full pipe. Never rejects. */
export async function readTail(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const decoder = new TextDecoder();
  let tail = "";
  try {
    for await (const chunk of stream) tail = (tail + decoder.decode(chunk, { stream: true })).slice(-max);
  } catch { /* a stream that dies mid-read keeps what it had */ }
  return tail;
}

/** `p`'s value, or `fallback` when it has not settled within `ms`. */
export async function settleWithin<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p, new Promise<T>((res) => { t = setTimeout(() => res(fallback), ms); })]); }
  finally { clearTimeout(t); }
}

export async function runCodexOnSubscription(prompt: string, model: string, timeoutMs: number, images: string[] = [], effort?: string, signal?: AbortSignal): Promise<{ ok: true; output: string; observedModel?: string } | { ok: false; error: string }> {
  return withModelSlot(`codex ${model}`, () => codexSubscriptionRun(prompt, model, timeoutMs, images, effort, signal));
}
async function codexSubscriptionRun(prompt: string, model: string, timeoutMs: number, images: string[], effort: string | undefined, signal: AbortSignal | undefined): Promise<{ ok: true; output: string; observedModel?: string } | { ok: false; error: string }> {
  if (signal?.aborted) return { ok: false, error: ABORTED };
  const codex = Bun.which("codex") ?? join(homedir(), ".bun", "bin", "codex");
  if (!existsSync(codex)) return { ok: false, error: "codex CLI not found" };
  const selectedHome = process.env.CODEX_HOME;
  const auth = join(selectedHome ? resolvePath(selectedHome) : join(homedir(), ".codex"), "auth.json");
  let authText: string;
  try { authText = readFileSync(auth, "utf8"); }
  catch { return { ok: false, error: `cannot read a ChatGPT subscription login at ${auth}; run codex login for this account; an API key is never used` }; }
  const login = codexSubscriptionAuth(authText, auth);
  if (!login.ok) return login;
  const { buildIsolatedHome, newIsolatedHomePath, removeIsolatedHome } = await import("../ASSAY/AgenticJudge");
  const home = newIsolatedHomePath("inference", codexHomesRoot());
  const work = join(home, "work");
  try {
    await buildIsolatedHome(home, auth);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    await Bun.write(join(home, "config.toml"), "");
    const finalFile = join(home, "final.txt");
    // An allowlist, not a copy of the parent: codex's shell can read what it inherits (GHSA-c8vr-g5rg-3g85, @Steffen025).
    // The subscription login is required above, so the OpenAI key variables never pass.
    const env = codexChildEnv(process.env, { home, authConfigured: true });
    // Its own process group, so a deadline reaches the native child a Node wrapper leaves behind (public issue #3168).
    const proc = Bun.spawn(codexInferenceArgv(codex, model, finalFile, work, images.map((i) => resolvePath(i)), effort), { stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe", env, detached: process.platform !== "win32" });
    const events = new Response(proc.stdout).text(); // drained alongside the run so a full pipe never stalls codex
    const stderrTail = readTail(proc.stderr, 300); // drained from the start: an unread stderr pipe fills and stalls codex
    const killTree = (sig: NodeJS.Signals) => {
      try { process.kill(-proc.pid, sig); } catch { try { proc.kill(sig); } catch { /* already gone */ } }
    };
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = () => { killTree("SIGTERM"); escalation ??= setTimeout(() => killTree("SIGKILL"), CODEX_KILL_GRACE_MS); };
    // A timer kill is reported as the timeout it is, never as the provider exit 143 (Gauntlet, 2026-11-13).
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const onAbort = () => stop();
    signal?.addEventListener("abort", onAbort, { once: true });
    // The exit wait has its own ceiling: the deadline, the SIGTERM grace and the SIGKILL grace. Past it the run is given up on.
    let ceiling: ReturnType<typeof setTimeout> | undefined;
    const giveUp = new Promise<"gave-up">((res) => { ceiling = setTimeout(() => res("gave-up"), timeoutMs + 2 * CODEX_KILL_GRACE_MS); });
    const exit = await Promise.race([proc.exited, giveUp]);
    clearTimeout(timer);
    clearTimeout(escalation);
    clearTimeout(ceiling);
    signal?.removeEventListener("abort", onAbort);
    const code = exit === "gave-up" ? null : exit;
    if (code === null) { timedOut = !signal?.aborted; killTree("SIGKILL"); }
    if (signal?.aborted) return { ok: false, error: ABORTED };
    const output = existsSync(finalFile) ? readFileSync(finalFile, "utf8").trim() : "";
    // The ladder lights this model with the effort it ran at; until 2026-11-01 this path recorded nothing (R202).
    // A descendant that survived can hold the pipe open, so the read after exit is bounded too.
    const eventText = await settleWithin(events.catch(() => ""), CODEX_KILL_GRACE_MS, "");
    recordModelUse(model, codexStreamOutputTokens(eventText), process.env, effort);
    if (timedOut) return { ok: false, error: `Timeout after ${timeoutMs}ms` };
    if (code !== 0 || !output) return { ok: false, error: code !== 0 ? `exit ${code}: ${(await settleWithin(stderrTail, CODEX_KILL_GRACE_MS, "")).trim()}` : "empty answer" };
    // The model codex itself logged for this thread (Router R422); read before the home is removed, never the id asked for.
    const threadId = threadIdFromText(eventText);
    const rollout = threadId ? findRollout(home, threadId) : null;
    const observedModel = rollout ? observedModelOf(rollout) ?? undefined : undefined;
    return { ok: true, output, ...(observedModel ? { observedModel } : {}) };
  } finally {
    await removeIsolatedHome(home);
  }
}

/**
 * High and max use `codex exec` with the ChatGPT subscription. The call requires a subscription login.
 */
async function openAiCodexAttempt(options: InferenceOptions, level: EffortLevel, model: string, timeout: number): Promise<InferenceResult> {
  const startTime = Date.now();
  const request = { level, vendor: "openai" as const, requestedModel: model };
  if (options.imagePaths && options.imagePaths.length > 0) return { ...request, success: false, output: "", error: "openai-codex: does not take imagePaths", latencyMs: 0 };
  const prompt = `${options.systemPrompt}\n\n---\n\n${options.userPrompt}${options.expectJson ? "\n\nRespond with JSON only — no prose, no code fences." : ""}`;
  const r = await runCodexOnSubscription(prompt, model, timeout, [], OPENAI_LANE_EFFORT[level], options.signal);
  const latencyMs = Date.now() - startTime;
  if (!r.ok) return { ...request, success: false, output: "", error: `openai-codex: ${r.error}`, latencyMs };
  const answer = { ...request, output: r.output, latencyMs, ...(r.observedModel ? { executedModel: r.observedModel } : {}) };
  if (options.expectJson) {
    const parsed = parseLooseJson(r.output);
    return parsed === null ? { ...answer, success: false, error: "Failed to parse JSON response" } : { ...answer, success: true, parsed };
  }
  return { ...answer, success: true };
}

/** The slowest a codex turn's default deadline may be set: `codex exec` spends seconds starting before it answers. */
export const CODEX_DEFAULT_FLOOR_MS = 60_000;

/**
 * The deadline for one codex turn. A caller's explicit timeout is a deadline and is kept exactly, however
 * short; only the level default is raised to CODEX_DEFAULT_FLOOR_MS (review round 3: `Math.max(timeout,
 * 60_000)` let a 5-second caller wait a full minute on a stalled child).
 */
export function codexTimeoutMs(explicitMs: number | undefined, level: EffortLevel): number {
  if (explicitMs && explicitMs > 0) return explicitMs;
  return Math.max(LEVEL_CONFIG[level].defaultTimeout * 2, CODEX_DEFAULT_FLOOR_MS);
}

/** OpenAI lane: one Responses API call, no tools. Images are not supported here (anthropic lane handles them). */
async function openAiAttempt(options: InferenceOptions): Promise<InferenceResult> {
  const level = normalizeLevel(options.level);
  const startTime = Date.now();
  const timeout = options.timeout || LEVEL_CONFIG[level].defaultTimeout * 2;
  const model = openAiModelFor(options.model, level);
  if (SUBSCRIPTION_ONLY_LEVELS.has(level)) return openAiCodexAttempt(options, level, model, codexTimeoutMs(options.timeout, level));
  const key = loadOpenAiKey();
  if (!key) return { success: false, output: '', error: 'OPENAI_API_KEY_OPTIN missing from .env', latencyMs: 0, level, vendor: 'openai' };
  if (options.imagePaths && options.imagePaths.length > 0) return { success: false, output: '', error: 'openai lane does not take imagePaths', latencyMs: 0, level, vendor: 'openai' };
  const instructions = options.expectJson ? `${options.systemPrompt}\n\nRespond with JSON only — no prose, no code fences.` : options.systemPrompt;
  let last = '';
  let tier = options.serviceTier;
  const maxAttempts = Math.max(1, Math.min(3, Math.floor(options.maxAttempts ?? 3)));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeout),
        // json_object mode requires the word "json" in an input message, not only in instructions.
        body: JSON.stringify({ model, instructions, input: [{ role: 'user', content: options.expectJson ? `${options.userPrompt}\n\n(Answer as JSON.)` : options.userPrompt }], store: false, ...(tier ? { service_tier: tier } : {}), ...(OPENAI_LANE_EFFORT[level] ? { reasoning: { effort: OPENAI_LANE_EFFORT[level] } } : {}), ...(options.expectJson ? { text: { format: { type: 'json_object' } } } : {}) }),
      });
    } catch (e) { last = String(e); await Bun.sleep(1500 * (attempt + 1)); continue; }
    const j = await res.json().catch(() => ({})) as any;
    const text: string = typeof j.output_text === 'string' ? j.output_text : (j.output ?? []).filter((x: any) => x.type === 'message').flatMap((m: any) => (m.content ?? []).map((c: any) => c.text ?? '')).join('\n');
    if (res.ok && !j.error && text) {
      const output = text.trim();
      const latencyMs = Date.now() - startTime;
      try { appendFileSync(join(lifeosPath('MEMORY', 'OBSERVABILITY'), 'openai-usage.jsonl'), JSON.stringify({ ts: new Date().toISOString(), vendor: 'openai', model, job: 'inference', level, input: j.usage?.input_tokens ?? 0, output: j.usage?.output_tokens ?? 0, cached: j.usage?.input_tokens_details?.cached_tokens ?? 0, reasoning: j.usage?.output_tokens_details?.reasoning_tokens ?? 0, calls: 1 }) + '\n'); } catch { /* observability never breaks inference */ }
      recordModelUse(j.model ?? model, Number(j.usage?.output_tokens ?? 0), process.env, OPENAI_LANE_EFFORT[level]);
      const answer = { output, latencyMs, level, vendor: 'openai' as const, requestedModel: model,
        ...(typeof j.model === 'string' && j.model ? { executedModel: j.model } : {}) };
      if (options.expectJson) {
        const parsed = parseLooseJson(output);
        return parsed === null ? { ...answer, success: false, error: 'Failed to parse JSON response' } : { ...answer, success: true, parsed };
      }
      return { ...answer, success: true };
    }
    last = j.error?.message ?? `HTTP ${res.status}`;
    if (tier && res.status === 400 && /service_tier/i.test(String(last))) { tier = undefined; continue; } // model rejects flex: retry once at default price, never onto the fallback vendor
    if (res.status === 400 || res.status === 401 || res.status === 403) break; // not retryable
    await Bun.sleep(1500 * (attempt + 1));
  }
  return { success: false, output: '', error: `openai: ${last.slice(0, 300)}`, latencyMs: Date.now() - startTime, level, vendor: 'openai' };
}

/**
 * anthropic-api lane: one Messages API call, no tools, pay per token. Haiku 5.5 / Sonnet 5.5 rules:
 * no sampling params, no prefill (the last message is the user's), effort in output_config, text read
 * by block type because thinking blocks come first, refusal is an error. Never the subscription.
 */
async function anthropicApiAttempt(options: InferenceOptions): Promise<InferenceResult> {
  const level = normalizeLevel(options.level);
  const fail = (error: string, latencyMs = 0, output = ''): InferenceResult => ({ success: false, output, error, latencyMs, level, vendor: 'anthropic-api' });
  let lane: { model: string; effort: HarnessEffort };
  try { lane = anthropicApiLane(level); } catch (e) { return fail(`[Inference] ${(e as Error).message}`); }
  if (options.model) return fail('anthropic-api serves its lane models only; an explicit model override belongs to the anthropic lane');
  if (options.imagePaths && options.imagePaths.length > 0) return fail('anthropic-api lane does not take imagePaths');
  const key = loadAnthropicApiKey();
  if (!key) return fail(`${KEY_NAME} missing (env or .env); anthropic-api never falls back to the subscription`);
  const startTime = Date.now();
  const timeout = options.timeout || LEVEL_CONFIG[level].defaultTimeout * 2;
  const json = !!options.expectJson;
  const system = json && !options.jsonSchema ? `${options.systemPrompt}\n\nRespond with JSON only — no prose, no code fences.` : options.systemPrompt;
  const outputConfig: Record<string, unknown> = { effort: options.effort ?? lane.effort };
  if (json && options.jsonSchema) outputConfig.format = { type: 'json_schema', schema: options.jsonSchema };
  const body = { model: lane.model, max_tokens: DEFAULT_MAX_TOKENS, system, messages: [{ role: 'user', content: options.userPrompt }], output_config: outputConfig };
  const r = await postMessages(key, body, { timeoutMs: timeout, maxAttempts: options.maxAttempts });
  const latencyMs = Date.now() - startTime;
  if (!r.ok) return fail(`anthropic-api: ${r.error}`, latencyMs);
  const usage = emptyUsage();
  addUsage(usage, r.body.usage);
  recordAnthropicUsage(lane.model, 'inference', level, usage);
  recordModelUse(r.body.model || lane.model, Number(r.body.usage?.output_tokens ?? 0), process.env, String(outputConfig.effort));
  const output = textOf(r.body.content);
  // Only the model the API reported; the id asked for is never stood in for it (Router R422 class sweep).
  const executedModel: string | undefined = r.body.model || undefined;
  const refusal = refusalError(r.body);
  if (refusal) return { ...fail(refusal, latencyMs, output), executedModel };
  if (r.body.stop_reason === 'max_tokens') return { ...fail(`max_tokens ${DEFAULT_MAX_TOKENS} reached before the answer finished`, latencyMs, output), executedModel };
  if (r.body.stop_reason !== 'end_turn' && r.body.stop_reason !== 'stop_sequence') return { ...fail(`unexpected stop_reason ${String(r.body.stop_reason)}`, latencyMs, output), executedModel };
  if (!output) return { ...fail('response carried no text block', latencyMs), executedModel };
  if (json) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(output); } catch { parsed = parseLooseJson(output); }
    if (parsed === null) return { ...fail('Failed to parse JSON response', latencyMs, output), executedModel };
    return { success: true, output, parsed, latencyMs, level, vendor: 'anthropic-api', executedModel };
  }
  return { success: true, output, latencyMs, level, vendor: 'anthropic-api', executedModel };
}

/** The Google plan model from the registry for this level. */
export function googleModelForLevel(level: EffortLevel): string {
  const id = GOOGLE_LANE_LEVEL[level];
  if (!id) throw new Error(`[Inference] models.ts GOOGLE_LANE_LEVEL.${level} missing`);
  return id;
}
const GOOGLE_DEFAULT_TIMEOUT_MS: Record<EffortLevel, number> = { low: 60_000, medium: 90_000, high: 300_000, max: 600_000 };

/**
 * Google lane. `executedModel` is the model version Google reported, and absent when the response names none: the id
 * asked for never stands in for it (Router R422 class sweep). A truncated answer (finishReason MAX_TOKENS) is a failure, never a short success. `deps.fetch`
 * is the transport a test replaces.
 */
export async function googleAttempt(options: InferenceOptions, deps: { fetch?: typeof fetch } = {}): Promise<InferenceResult> {
  const level = normalizeLevel(options.level);
  const started = Date.now();
  const fail = (error: string, output = '', executedModel?: string): InferenceResult => ({ success: false, output, error: `google: ${error}`, latencyMs: Date.now() - started, level, vendor: 'google', ...(executedModel ? { executedModel } : {}) });
  if (options.imagePaths && options.imagePaths.length > 0) return fail('lane does not take imagePaths');
  let model: string;
  // A Google id given by the caller is the model asked for; an id from another lab is not this lane's to run, so the level's model stands.
  try { model = options.model?.startsWith('gemini-') ? options.model : googleModelForLevel(level); } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
  let r: { text: string; modelVersion?: string; outputTokens: number; finishReason?: string };
  try {
    // Loaded on first use: the other lanes never pay for the Google client or its key read.
    const { geminiText } = await import('./GeminiSearch');
    r = await geminiText({
      caller: 'Inference',
      model,
      system: `${options.systemPrompt}${options.expectJson ? '\n\nRespond with JSON only — no prose, no code fences.' : ''}`,
      user: options.userPrompt,
      // Every level names its thinking level, so the plan never thinks at its high default for a low or medium call
      // (Router R459); Google's top setting is high, so max asks for high too.
      thinkingLevel: level === 'max' ? 'high' : level,
      timeoutMs: options.timeout ?? GOOGLE_DEFAULT_TIMEOUT_MS[level],
      signal: options.signal,
      fetch: deps.fetch,
    });
  } catch (e) {
    return fail(options.signal?.aborted ? ABORTED : (e instanceof Error ? e.message : String(e)));
  }
  const executedModel = r.modelVersion;
  if (r.finishReason === 'MAX_TOKENS') return fail('output token cap reached before the answer finished', r.text, executedModel);
  if (!r.text) return fail(`response carried no text${r.finishReason ? ` (finishReason ${r.finishReason})` : ''}`, '', executedModel);
  if (options.expectJson) {
    const parsed = parseLooseJson(r.text);
    if (parsed === null) return fail('Failed to parse JSON response', r.text, executedModel);
    return { success: true, output: r.text, parsed, latencyMs: Date.now() - started, level, vendor: 'google', executedModel };
  }
  return { success: true, output: r.text, latencyMs: Date.now() - started, level, vendor: 'google', executedModel };
}

// Liveness-lane kill switch (20260908-universal-eval-reeval ISC-42). The deploy
// liveness runner sets this for every liveness row; a probe body that reaches
// inference from there is a contract violation and must fail loudly rather
// than spend. Key stripping cannot do this alone: the Anthropic lane runs the
// claude CLI on OAuth, which no env key controls.
export const INFERENCE_DISABLED_FLAG = 'LIFEOS_INFERENCE_DISABLED';
export function inferenceDisabledBy(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[INFERENCE_DISABLED_FLAG];
  return v && v !== '0' && v.toLowerCase() !== 'false' ? v : null;
}

export async function inference(options: InferenceOptions): Promise<InferenceResult> {
  const disabled = inferenceDisabledBy();
  if (disabled) {
    return { success: false, output: "", latencyMs: 0, level: normalizeLevel(options.level), error: `inference disabled in this context (${INFERENCE_DISABLED_FLAG}=${disabled}); a ${disabled} probe must be deterministic`, vendor: resolveVendor(options.vendor) };
  }
  const level = normalizeLevel(options.level);
  const vendor = resolveVendor(options.vendor, level);
  if (options.signal?.aborted) return { success: false, output: "", latencyMs: 0, level, error: ABORTED, vendor };
  // Pay-per-token by design: no fallback, least of all onto the subscription.
  if (vendor === 'anthropic-api') return anthropicApiAttempt({ ...options, level });
  if (vendor === 'google') return googleAttempt({ ...options, level });
  if (vendor === 'openai') {
    const r = await openAiAttempt({ ...options, level });
    const fb = loadVendorConfig().fallback;
    if (r.success || options.signal?.aborted || options.allowVendorFallback === false || fb !== 'anthropic') return r;
    console.error(`[Inference] openai lane failed (${r.error}); falling back to anthropic`);
    const a = await inferenceAnthropic({ ...options, level });
    return { ...a, vendor: 'anthropic' };
  }
  const a = await inferenceAnthropic({ ...options, level });
  return { ...a, vendor: 'anthropic' };
}

async function inferenceAnthropic(options: InferenceOptions): Promise<InferenceResult> {
  const level = normalizeLevel(options.level);
  const config = LEVEL_CONFIG[level];
  // Validate once here; inferenceAttempt re-validation is then a no-op.
  const normalized: InferenceOptions = { ...options, level };
  const first = await inferenceAttempt(normalized);
  if (first.success || level !== 'max' || options.signal?.aborted) return first;
  // The fallback only buys resilience if it resolves to a DIFFERENT model than
  // the one that just failed. Compare at the TIER level (EFFORT_MODEL), not the
  // model string — `config.model` may be a pinned ID while
  // modelForEffort returns an alias ("opus"), so a string compare would miss the
  // collision. Under a lineup where max and high share a tier (today both →
  // opus), retrying 'high' would hit the same failing model — a no-op fallback
  // that re-times-out (the bug the task-intelligence review found: the max-level
  // callers and classifier had no real degraded path). Pick the first distinct lower
  // rung so a top-rung outage degrades to a model that can actually answer.
  const fallbackLevel: EffortLevel =
    EFFORT_MODEL.high !== EFFORT_MODEL.max ? 'high'
    : EFFORT_MODEL.medium !== EFFORT_MODEL.max ? 'medium'
    : 'low';
  console.error(`[Inference] max-level model failed (${first.error}); falling back to ${modelForEffort(fallbackLevel)} (level=${fallbackLevel}, distinct from max)`);
  // The retry uses `fallbackTimeoutMs` when the caller set one — the pattern
  // exists for hook callers with a hard wall-clock ceiling, where the max attempt
  // plus fallback must both fit inside it. Callers without a ceiling omit
  // it, so the fallback inherits the full `timeout` and degrades gracefully.
  const fallbackTimeout = options.fallbackTimeoutMs ?? options.timeout ?? config.defaultTimeout;
  return inferenceAttempt({ ...normalized, timeout: fallbackTimeout }, modelForEffort(fallbackLevel));
}


/**
 * CLI entry point
 */
async function main() {
  const args = process.argv.slice(2);

  // Parse flags
  let expectJson = false;
  let timeout: number | undefined;
  let level: InferenceLevel = 'medium';
  let vendor: string | undefined;
  let noFallback = false;
  const imagePaths: string[] = [];
  const positionalArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') {
      expectJson = true;
    } else if (args[i] === '--no-fallback') {
      noFallback = true;
    } else if (args[i] === '--vendor' && args[i + 1]) {
      vendor = args[i + 1];
      i++;
    } else if (args[i] === '--level' && args[i + 1]) {
      const requestedLevel = args[i + 1].toLowerCase();
      if ((VALID_LEVELS as readonly string[]).includes(requestedLevel)) {
        level = requestedLevel as InferenceLevel;
      } else {
        console.error(`Invalid level: ${args[i + 1]}. Use ${VALID_LEVELS.join(', ')}. (Legacy fast/standard/smart were removed 2026-06-10.)`);
        process.exit(1);
      }
      i++;
    } else if (args[i] === '--timeout' && args[i + 1]) {
      timeout = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--image' && args[i + 1]) {
      imagePaths.push(args[i + 1]);
      i++;
    } else {
      positionalArgs.push(args[i]);
    }
  }

  if (positionalArgs.length < 2) {
    console.error('Usage: bun Inference.ts [--level low|medium|high|max] [--vendor openai|anthropic|anthropic-api|google] [--no-fallback] [--json] [--timeout <ms>] [--image <path>]... <system_prompt> <user_prompt>');
    process.exit(1);
  }

  const [systemPrompt, userPrompt] = positionalArgs;

  const result = await inference({
    systemPrompt,
    userPrompt,
    level,
    expectJson,
    timeout,
    vendor: vendor as InferenceVendor | undefined,
    ...(noFallback ? { allowVendorFallback: false } : {}),
    ...(imagePaths.length ? { imagePaths } : {}),
  });

  // Executed-model verification surfaced to the caller (stderr only — stdout stays
  // the clean answer). Proof of what RAN, so a Fable request that degraded to Opus
  // is never silently reported as Fable.
  if (result.executedModel) {
    console.error(`[model] vendor=${result.vendor ?? '?'} requested=${result.requestedModel ?? level} → executed=${result.executedModel}${result.modelDowngraded ? '  ⚠️ DOWNGRADED from requested tier' : ''}`);
  } else if (result.requestedModel) {
    console.error(`[model] vendor=${result.vendor ?? '?'} requested=${result.requestedModel}`);
  }

  if (result.success) {
    if (expectJson && result.parsed) {
      console.log(JSON.stringify(result.parsed));
    } else {
      console.log(result.output);
    }
  } else {
    // #1323: on failure (e.g. --json parse miss) the raw model output was
    // silently dropped. Preserve it on stdout so callers can recover it;
    // exit code + stderr still signal the failure.
    if (result.output) {
      console.log(result.output);
    }
    console.error(`Error: ${result.error}`);
    process.exit(1);
  }
}

// Run if executed directly
if (import.meta.main) {
  // An unexpected failure is a failed run: log why and exit non-zero, never 0 (S089).
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
