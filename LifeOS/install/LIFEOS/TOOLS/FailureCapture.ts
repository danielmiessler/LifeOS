#!/usr/bin/env bun
/**
 * @version 1.0.9.5
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * FailureCapture.ts - Full Context Failure Analysis System
 *
 * PURPOSE:
 * Creates comprehensive context dumps for low-sentiment events (ratings 1-3)
 * to enable retroactive learning system analysis.
 *
 * USAGE:
 *   bun FailureCapture.ts <transcript_path> <rating> <sentiment_summary> [detailed_context]
 *
 * Or as a module:
 *   import { captureFailure } from './FailureCapture'
 *   await captureFailure({ transcriptPath, rating, sentimentSummary, detailedContext })
 *
 * OUTPUT:
 * Creates a directory under MEMORY/LEARNING/FAILURES/<YYYY-MM>/ with:
 * - CONTEXT.md - Human-readable analysis with metadata
 * - transcript.jsonl - Raw conversation transcript (its newest CAPTURE_TRANSCRIPT_BYTES when longer)
 * - sentiment.json - Sentiment analysis details
 * - tool-calls.json - Extracted tool invocations
 *
 * NAMING:
 * Directory named: YYYY-MM-DD-HHMMSS_eight-word-description
 * Build the description locally from the redacted user complaint.
 */

import { principalTimezone, principalTimezoneShort } from './lib/Timezone';
import { existsSync, readdirSync, openSync, readSync, closeSync } from 'fs';
import { join, basename, isAbsolute, relative } from 'path';
import type { inference } from './Inference';
import { getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { invariant } from './Invariant';
import { atomicWrite, redact, redactStructured as boundaryRedactStructured } from './lib/Boundary';
import { stripPrivateContent } from './CaptureEnvelope';
import { readTranscriptTailView } from '../../hooks/lib/transcript-tail';

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


/** Read at call time, so a caller (or a test) that sets LIFEOS_DIR after import writes where it said. */
function lifeosDir(): string {
  return getLifeosDir();
}

interface FailureCaptureInput {
  transcriptPath: string;
  rating: number;
  sentimentSummary: string;
  detailedContext?: string;
  sessionId?: string;
  /**
   * 'rating'     — a real numeric rating from the principal (frontmatter keeps it).
   * 'correction' — a deterministic correction capture with NO numeric rating; the
   *   caller's `rating` is only the internal severity gate value and is NOT
   *   written as a rating because downstream analysis treats ratings as user feedback.
   */
  captureSource?: 'rating' | 'correction';
}

interface TranscriptEntry {
  type: string;
  message?: {
    role?: string;
    content?: unknown;
  };
  timestamp?: string;
  [key: string]: unknown;
}

interface ToolCall {
  name: string;
  input: unknown;
  output?: string;
  timestamp?: string;
}

/**
 * Extract text content from Claude's content format
 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(c => {
        if (typeof c === 'string') return c;
        if (c?.text) return c.text;
        if (c?.content) return contentToText(c.content);
        return '';
      })
      .join('\n')
      .trim();
  }
  return '';
}

/**
 * Local secret shapes, kept as a floor under the shared redactor (`redact` from lib/Boundary).
 * Shapes mirror hooks/lib/egress-shapes.ts SECRET_VALUE_SHAPES plus common auth/env/JWT
 * forms. Added for discussion #1365. Passphrases, PINs and verification codes come from the
 * shared redactor (ISA 20261015-boundary-primitives, C6): this list never covered them.
 */
const SECRET_SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{18,}/g,              // OpenAI / Anthropic and other sk-* keys
  /\bcsk-[A-Za-z0-9]{16,}/g,                          // Cerebras
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,                  // GitHub fine-grained PAT
  /\bghp_[A-Za-z0-9]{20,}/g,                          // GitHub classic PAT
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,                  // Slack
  /\bAKIA[0-9A-Z]{16}\b/g,                            // AWS access key id
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, // PEM block
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,             // Authorization: Bearer <token>
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  // Quoted-key forms: JSON `"password":"..."` and its string-escaped twin `\"password\":\"...\"`,
  // where the closing quote of the key sits BEFORE the colon (the plain KEY=value shape below
  // needs the colon right after the name and never matched these). Any value length: a key
  // named password/token/etc. holding a short value is still a credential.
  /\b[A-Za-z0-9_-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION)[A-Za-z0-9_-]*\\*["']\s*[=:]\s*\\*["'](?:[^"'\\\n]|\\(?!["']))+/gi,
  /\b[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*\\*["']?\s*[=:]\s*\\*["']?[A-Za-z0-9._/+~-]{12,}\\*["']?/gi, // KEY=value / KEY: value (optionally quoted key and value)
  /\b(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{32,}\b/g, // bare unprefixed key, matching egress-shapes BARE_TOKEN
  // Match unquoted numeric credentials of any length, such as the invented `"password": 1000`.
  // The patterns above require quotes or a longer value. TOKEN(?!S) preserves plural counters.
  /\b[A-Za-z0-9_-]*(?:KEY|TOKEN(?!S)|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION)[A-Za-z0-9_-]*\\*["']?\s*[=:]\s*-?\d[\d.]*(?![A-Za-z0-9._/+~-])/gi,
];

/**
 * Apply every local secret shape, then the shared redactor, replacing matches with [REDACTED].
 * A union of the two, so it only ever redacts more than either alone. Idempotent; run it on the
 * whole string before any cut.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const re of SECRET_SHAPES) out = out.replace(re, '[REDACTED]');
  return redact(out);
}

const sharedKeyCache = new Map<string, boolean>();

/**
 * True when the shared redactor treats `k` as a credential key (passphrase, PIN, passcode, password,
 * api key, …), judged by the key's words. Asked through Boundary's own structured walk, so this file
 * holds no second copy of the label rules: a number under a credential key is replaced, under any
 * other key it is returned as is.
 */
function isSharedSecretKey(k: string): boolean {
  let hit = sharedKeyCache.get(k);
  if (hit === undefined) {
    hit = (boundaryRedactStructured({ [k]: 0 }) as Record<string, unknown>)[k] !== 0;
    if (sharedKeyCache.size < 4096) sharedKeyCache.set(k, hit);
  }
  return hit;
}

/** Object keys whose value is a credential no matter what it looks like. */
const SENSITIVE_KEY = /(?:key|token|secret|password|passwd|credential|authorization)/i;

/**
 * A usage counter, not a credential: the key's only credential word is the plural "tokens"
 * (input_tokens, max_tokens, tokens_used). Only a NUMBER under such a key is kept; a string
 * under it is still redacted.
 */
function isTokenCountKey(k: string): boolean {
  return /tokens/i.test(k) && !/token(?!s)/i.test(k) && !/(?:key|secret|password|passwd|credential|authorization)/i.test(k);
}

/**
 * Redact strings, numbers and bigints under credential keys because PINs and
 * passwords can be numeric. Keep empty values, booleans such as has_api_key,
 * and numeric token counts.
 */
function redactsPrimitive(k: string, val: unknown): boolean {
  if (!SENSITIVE_KEY.test(k) && !isSharedSecretKey(k)) return false;
  if (val === null || val === '' || typeof val === 'boolean') return false;
  if (typeof val === 'number' && isTokenCountKey(k)) return false;
  return true;
}

function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  return !!block && typeof block === 'object'
    && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string';
}

/** A transcript message can split one private span across several text blocks. */
function stripPrivateTextBlocks(content: unknown[]): unknown[] {
  const texts = content.flatMap(block => typeof block === 'string' ? [block] : isTextBlock(block) ? [block.text] : []);
  if (texts.length < 2) return content;
  const joined = texts.join('\n');
  const clean = stripPrivateContent(joined);
  if (clean === joined || clean === texts.map(stripPrivateContent).join('\n')) return content;
  // Keep block metadata and tool events when a span crosses text boundaries.
  let rest = clean;
  return content.map(block => {
    if (typeof block !== 'string' && !isTextBlock(block)) return block;
    const text = rest;
    rest = '';
    return typeof block === 'string' ? text : { ...block, text };
  });
}

/**
 * Redact a structured value before it is serialized: strip private text before
 * credential redaction. Any property whose NAME says credential (password, apiKey,
 * access_token, Authorization, passphrase, PIN...) is replaced outright when its value is a
 * primitive (string, number or bigint), so neither quoting nor a numeric type
 * can hide it from the regexes. Under a key the shared redactor names a credential
 * (`credentials: {...}`, `pin: {value: ...}`), every primitive leaf below is replaced too.
 */
export function redactStructured<T>(value: T): T {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, under: string | null): unknown => {
    if (typeof v === 'string') {
      const text = stripPrivateContent(v);
      return under !== null && redactsPrimitive(under, text) ? '[REDACTED]' : redactSecrets(text);
    }
    if (under !== null && (v === null || typeof v !== 'object')) {
      return redactsPrimitive(under, v) ? '[REDACTED]' : v;
    }
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v as object)) return '[CIRCULAR]';
    seen.add(v as object);
    if (Array.isArray(v)) return v.map((x) => walk(x, under));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const key = stripPrivateContent(k);
      if (key === '__proto__') continue;
      const child = k === 'content' && Array.isArray(val) ? stripPrivateTextBlocks(val) : val;
      const primitive = child === null || typeof child !== 'object';
      if (primitive && (redactsPrimitive(k, child) || (key !== k && redactsPrimitive(key, child)))) {
        out[key] = '[REDACTED]';
      } else {
        const credentialKey = isSharedSecretKey(k) ? k : isSharedSecretKey(key) ? key : null;
        out[key] = walk(child, under ?? credentialKey);
      }
    }
    return out;
  };
  return walk(value, null) as T;
}

/**
 * Redact a JSONL transcript line by line: each line that parses as JSON is
 * redacted structurally and re-serialized; a line that does not parse falls
 * back to the text shapes.
 */
export function redactJsonLines(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t.startsWith('{') && !t.startsWith('[')) return redactSecrets(stripPrivateContent(line));
      try {
        return redactSecrets(JSON.stringify(redactStructured(JSON.parse(t))));
      } catch {
        return redactSecrets(stripPrivateContent(line));
      }
    })
    .join('\n');
}

/**
 * Text of a user turn: plain strings and text blocks only. A user row in a Claude Code
 * transcript also carries tool_result blocks (tool output, not something the user said), so
 * they are left out here and attached to their tool call by id instead.
 * public PR #2364, @0ut5ider
 */
function userTextOnly(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c: any) => {
      if (typeof c === 'string') return c;
      if (c?.type === 'text' && typeof c.text === 'string') return c.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * The most transcript one capture reads and copies. A capture explains the newest exchange, while a live session
 * can pass a gigabyte, so a longer transcript is captured from its end.
 */
export const CAPTURE_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/** The transcript text a capture keeps: all of it, or whole lines from its last `maxBytes`, and the bytes left out. */
export function captureWindow(transcriptPath: string, maxBytes: number = CAPTURE_TRANSCRIPT_BYTES): { text: string; omittedBytes: number } {
  const view = readTranscriptTailView(transcriptPath, maxBytes);
  if (!view) throw new Error(`transcript unreadable: ${transcriptPath}`);
  if (!view.cut) return { text: view.text, omittedBytes: 0 };
  const nl = view.text.indexOf('\n');
  const text = nl === -1 ? '' : view.text.slice(nl + 1);
  return { text, omittedBytes: view.size - Buffer.byteLength(text, 'utf8') };
}

/**
 * Parse transcript text and extract all relevant data
 */
export function parseTranscript(content: string): {
  entries: TranscriptEntry[];
  toolCalls: ToolCall[];
  conversations: { role: string; content: string; timestamp?: string }[];
} {
  const entries: TranscriptEntry[] = [];
  const toolCalls: ToolCall[] = [];
  const conversations: { role: string; content: string; timestamp?: string }[] = [];
  // tool_use id -> its call, so a later tool_result block finds the call it answers (public PR #2364, @0ut5ider)
  const toolCallsById = new Map<string, ToolCall>();

  try {
    const lines = content.trim().split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as TranscriptEntry;
        entries.push(entry);

        // Extract conversations
        if (entry.type === 'user' && entry.message?.content) {
          const text = userTextOnly(entry.message.content);
          if (text) {
            conversations.push({
              role: 'user',
              content: text,
              timestamp: entry.timestamp,
            });
          }

          // Claude Code writes tool results as tool_result blocks inside user rows (public PR #2364, @0ut5ider)
          if (Array.isArray(entry.message.content)) {
            for (const block of entry.message.content as any[]) {
              if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
                const call = toolCallsById.get(block.tool_use_id);
                if (call && !call.output) call.output = contentToText(block.content);
              }
            }
          }
        }

        if (entry.type === 'assistant' && entry.message?.content) {
          const text = contentToText(entry.message.content);
          if (text) {
            conversations.push({
              role: 'assistant',
              content: text,
              timestamp: entry.timestamp,
            });
          }

          // Extract tool calls
          if (Array.isArray(entry.message.content)) {
            for (const block of entry.message.content as any[]) {
              if (block.type === 'tool_use') {
                const call: ToolCall = {
                  name: block.name,
                  input: block.input,
                  timestamp: entry.timestamp,
                };
                toolCalls.push(call);
                if (typeof block.id === 'string') toolCallsById.set(block.id, call);
              }
            }
          }
        }

        // Legacy fallback: top-level tool_result/tool_output rows
        if (entry.type === 'tool_result' || entry.type === 'tool_output') {
          const lastToolCall = toolCalls[toolCalls.length - 1];
          if (lastToolCall && !lastToolCall.output) {
            lastToolCall.output = contentToText((entry as any).content || (entry as any).output);
          }
        }
      } catch {
        // Skip malformed lines
      }
    }
  } catch (err) {
    console.error(`[FailureCapture] Error parsing transcript: ${err}`);
  }

  return { entries, toolCalls, conversations };
}

const DESCRIPTION_FALLBACK = 'unspecified-failure-needs-manual-review';
const DESCRIPTION_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/**
 * Lower-case words the shared redactor removes from `raw`: present in the raw text and absent
 * from its redacted form. These are credential words (a passphrase's words, a PIN), and none of
 * them may appear in a directory name, even when a model echoes them back in kebab case.
 */
export function redactedAwayWords(raw: string): Set<string> {
  const kept = new Set(wordsOf(redactSecrets(raw)));
  return new Set(wordsOf(raw).filter((w) => !kept.has(w)));
}

/**
 * Turn any candidate text (a model reply, or the summary) into description words built only
 * from redacted text: redact it whole, drop the [REDACTED] marks and every word in `removed`, and
 * repeat until redaction leaves it unchanged. Empty when nothing safe is left.
 */
export function safeDescriptionWords(candidate: string, removed: Set<string>): string[] {
  let words = wordsOf(candidate);
  for (let pass = 0; pass < 4; pass++) {
    const spaced = words.join(' ');
    const clean = redactSecrets(spaced);
    words = wordsOf(clean.replace(/\[REDACTED\]/g, ' ')).filter((w) => !removed.has(w));
    if (clean === spaced && words.join(' ') === spaced) return words;
  }
  return [];
}

/** The fallback description: the first eight safe words of the summary. */
export function fallbackDescription(sentimentSummary: string, removed?: Set<string>): string {
  const summary = stripPrivateContent(sentimentSummary);
  const words = safeDescriptionWords(summary.replace(/[^A-Za-z0-9\s]/g, ''), removed ?? redactedAwayWords(summary)).slice(0, 8);
  return words.length > 0 ? words.join('-') : DESCRIPTION_FALLBACK;
}

/** A model's reply cleaned into a description: safe words only, about eight of them. */
export function cleanDescription(reply: string, sentimentSummary: string, removed: Set<string>): string {
  const words = safeDescriptionWords(stripPrivateContent(reply).replace(/[^A-Za-z0-9\s-]/g, ''), removed);
  if (words.length === 0) return fallbackDescription(sentimentSummary, removed);
  if (words.length > 10) return words.slice(0, 8).join('-');
  if (words.length < 5) return ['low', 'rating', 'failure', ...words].join('-');
  return words.join('-');
}

/**
 * Build the description locally by default. An injected inference implementation
 * can supply a label from redacted text.
 */
export async function generateDescription(
  sentimentSummary: string,
  conversations: { role: string; content: string }[],
  toolCalls: ToolCall[],
  infer?: typeof inference
): Promise<string> {
  sentimentSummary = stripPrivateContent(sentimentSummary);
  const recent = conversations.slice(-6).map(c => ({ ...c, content: stripPrivateContent(c.content) }));
  const removed = redactedAwayWords([sentimentSummary, ...recent.map((c) => c.content)].join('\n'));

  if (!infer) return fallbackDescription(sentimentSummary, removed);

  // Get last few exchanges for context
  const recentConvos = recent.map(c =>
    `${c.role.toUpperCase()}: ${redactSecrets(c.content).slice(0, 200)}`
  ).join('\n');

  const recentTools = toolCalls.slice(-5).map(t => redactStructured(t.name)).join(', ');

  const systemPrompt = `Generate a SHORT, SPECIFIC description of what went wrong in this AI assistant interaction.

REQUIREMENTS:
- EXACTLY 8 words (count them!)
- Use lowercase with hyphens between words (kebab-case)
- Be specific about the actual failure, not generic
- Focus on what the assistant did wrong or what frustrated the user

EXAMPLES OF GOOD DESCRIPTIONS:
- "assistant-deleted-users-file-without-asking-permission-first"
- "ignored-explicit-python-prohibition-and-used-it-anyway"
- "claimed-task-complete-when-build-was-still-failing"
- "overwrote-working-code-with-broken-implementation-silently"
- "asked-clarifying-question-instead-of-just-doing-task"

EXAMPLES OF BAD DESCRIPTIONS:
- "user-was-frustrated-with-assistant-response-quality" (too generic)
- "error" (too short, not descriptive)
- "the-assistant-made-a-mistake-on-this-task" (still too generic)

OUTPUT: Return ONLY the 8-word description, nothing else.`;

  const userPrompt = `SENTIMENT: ${redactSecrets(sentimentSummary)}

RECENT CONVERSATION:
${recentConvos}

TOOLS USED: ${recentTools || 'none'}

Generate the 8-word description:`;

  try {
    // Eight words for a folder name is labelling: the low level, with the headroom of the 30s window the medium
    // level had (v6.9.0 raised the window because subprocess cold-start dominates). No session is kept for it.
    const result = await infer({
      systemPrompt,
      userPrompt,
      level: 'low',
      timeout: 30_000,
      persistSession: false,
    });

    if (result.success && result.output) {
      return cleanDescription(result.output.trim(), sentimentSummary, removed);
    }
  } catch (err) {
    console.error(`[FailureCapture] Inference error: ${err}`);
  }

  // Fallback: derive from the redacted sentiment summary
  return fallbackDescription(sentimentSummary, removed);
}

/** Get timestamp components in the principal's configured time zone. */
function getPSTComponents(): {
  year: string;
  month: string;
  day: string;
  hours: string;
  minutes: string;
  seconds: string;
} {
  const now = new Date();
  const pst = new Date(now.toLocaleString('en-US', { timeZone: principalTimezone() }));

  return {
    year: pst.getFullYear().toString(),
    month: String(pst.getMonth() + 1).padStart(2, '0'),
    day: String(pst.getDate()).padStart(2, '0'),
    hours: String(pst.getHours()).padStart(2, '0'),
    minutes: String(pst.getMinutes()).padStart(2, '0'),
    seconds: String(pst.getSeconds()).padStart(2, '0'),
  };
}

/**
 * Create the full failure capture
 */

/**
 * Suppress duplicate captures. The same complaint can reach the capture path
 * more than once with different slugs. Keeping both would inflate downstream counts.
 *
 * The test is deliberately narrow: same session, same verbatim complaint,
 * inside a short window. Two genuinely separate complaints that happen to
 * repeat a phrase are minutes apart at worst and rarely identical to the byte.
 */
export const DUPLICATE_WINDOW_MS = 10 * 60_000;

function readHeadBytes(path: string, bytes = 1024): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf-8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Parses `YYYY-MM-DD-HHMMSS_slug` back into epoch ms (local time), or null. */
export function dirNameEpoch(dirName: string): number | null {
  const m = dirName.match(/^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})_/);
  if (!m) return null;
  const [, y, mo, d, h, mi, se] = m;
  const t = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)).getTime();
  return Number.isFinite(t) ? t : null;
}

/** True when this session already captured this exact complaint inside the window. */
export function isDuplicateCapture(
  monthDir: string,
  sessionId: string,
  sentimentSummary: string,
  nowMs: number,
  windowMs: number = DUPLICATE_WINDOW_MS,
): boolean {
  if (!sessionId || !sentimentSummary.trim() || !existsSync(monthDir)) return false;
  // CONTEXT.md stores the redacted summary, so the needle is redacted the same way.
  const needle = redactSecrets(sentimentSummary.trim());
  let names: string[];
  try { names = readdirSync(monthDir); } catch { return false; }
  for (const name of names) {
    const t = dirNameEpoch(name);
    if (t === null || nowMs - t > windowMs || t > nowMs) continue;
    const head = readHeadBytes(join(monthDir, name, 'CONTEXT.md'));
    if (!head) continue;
    if (!head.includes(sessionId)) continue;
    if (head.includes(needle.slice(0, 120))) return true;
  }
  return false;
}

export async function captureFailure(input: FailureCaptureInput): Promise<string | null> {
  const { transcriptPath, rating } = input;
  const sentimentSummary = stripPrivateContent(input.sentimentSummary ?? '');
  const detailedContext = stripPrivateContent(input.detailedContext ?? '');
  const sessionId = stripPrivateContent(input.sessionId ?? '');
  const captureSource = input.captureSource ?? 'rating';
  const isCorrection = captureSource === 'correction';

  // Only capture ratings 1-3
  if (rating > 3) {
    console.error(`[FailureCapture] Rating ${rating} is above threshold (1-3), skipping`);
    return null;
  }

  if (!existsSync(transcriptPath)) {
    console.error(`[FailureCapture] Transcript not found: ${transcriptPath}`);
    return null;
  }

  // Duplicate check runs BEFORE the transcript parse and the description
  // inference call — a suppressed capture should cost nothing.
  const nowComponents = getPSTComponents();
  const monthDirForDedupe = join(
    lifeosDir(), 'MEMORY', 'LEARNING', 'FAILURES',
    `${nowComponents.year}-${nowComponents.month}`,
  );
  if (isDuplicateCapture(monthDirForDedupe, sessionId, sentimentSummary, Date.now())) {
    console.error('[FailureCapture] Duplicate of a capture already written for this session in the last 10m — skipping');
    return null;
  }

  // One read serves the parse and the copy, so both describe the same moment of a transcript still being written.
  const { text: transcriptText, omittedBytes } = captureWindow(transcriptPath);
  const { entries, toolCalls, conversations } = parseTranscript(transcriptText);
  const omittedNote = omittedBytes > 0 ? `; the first ${Math.round(omittedBytes / 1024 / 1024)} MB of the session were left out` : '';

  // Generate description
  const description = await generateDescription(sentimentSummary, conversations, toolCalls);

  // Create directory structure
  const { year, month, day, hours, minutes, seconds } = getPSTComponents();
  const timestamp = `${year}-${month}-${day}-${hours}${minutes}${seconds}`;
  const dirName = `${timestamp}_${description}`;
  const yearMonth = `${year}-${month}`;

  const failuresDir = join(lifeosDir(), 'MEMORY', 'LEARNING', 'FAILURES', yearMonth);
  const failureDir = join(failuresDir, dirName);

  // The directory name is built only from redacted text (ISA 20261015-boundary-primitives, C6).
  invariant(DESCRIPTION_SHAPE.test(description), `FailureCapture: description is not kebab-case: ${JSON.stringify(description)}`);
  invariant(redactSecrets(description.replace(/-/g, ' ')) === description.replace(/-/g, ' '), 'FailureCapture: description still holds a redactable value');
  const rel = relative(failuresDir, failureDir);
  invariant(isAbsolute(failuresDir) && rel === dirName && !rel.includes('/') && !rel.startsWith('..'), `FailureCapture: capture dir escapes ${failuresDir}`);

  // Files are written whole and owner-only; atomicWrite creates the capture directory (0700).
  // 1. Copy transcript — private spans and credentials scrubbed before disk.
  const transcriptDest = join(failureDir, 'transcript.jsonl');
  atomicWrite(transcriptDest, redactJsonLines(transcriptText));

  // 2. Write sentiment.json — a correction capture has no numeric rating; the
  // caller's number only controls the internal severity gate.
  const sentimentData = {
    rating: isCorrection ? null : rating,
    capture_source: captureSource,
    summary: sentimentSummary,
    detailed_context: detailedContext || '',
    session_id: sessionId || '',
    captured_at: new Date().toISOString(),
    transcript_source: basename(transcriptPath),
    ...(omittedBytes > 0 ? { transcript_omitted_bytes: omittedBytes } : {}),
  };
  atomicWrite(
    join(failureDir, 'sentiment.json'),
    redactSecrets(JSON.stringify(redactStructured(sentimentData), null, 2)),
  );

  // 3. Write tool-calls.json
  atomicWrite(
    join(failureDir, 'tool-calls.json'),
    redactSecrets(JSON.stringify(redactStructured(toolCalls), null, 2)),
  );

  // 4. Write CONTEXT.md
  const contextMd = `---
capture_type: FAILURE_ANALYSIS
timestamp: ${year}-${month}-${day} ${hours}:${minutes}:${seconds} ${principalTimezoneShort()}
rating: ${isCorrection ? 'null' : rating}
capture_source: ${captureSource}
description: ${description}
session_id: ${sessionId || 'unknown'}
---

# Failure Analysis: ${description.replace(/-/g, ' ')}

**Date:** ${year}-${month}-${day}
**${isCorrection ? 'Signal:** explicit correction (no numeric rating)' : `Rating:** ${rating}/10`}
**Summary:** ${redactSecrets(sentimentSummary)}

---

## What Happened

${detailedContext || 'No detailed analysis available. Review the transcript for context.'}

---

## Conversation Summary

${conversations.slice(-10).map(c => { const clean = redactSecrets(stripPrivateContent(c.content)); return `**${c.role.toUpperCase()}:** ${clean.slice(0, 500)}${clean.length > 500 ? '...' : ''}`; }).join('\n\n')}

---

## Tool Calls (${toolCalls.length} total)

${toolCalls.length > 0 ? toolCalls.slice(-10).map(t => `- **${redactStructured(t.name)}**: ${String(JSON.stringify(redactStructured(t.input))).slice(0, 200)}...`).join('\n') : 'No tool calls recorded'}

---

## Files in This Capture

| File | Description |
|------|-------------|
| \`CONTEXT.md\` | This analysis document |
| \`transcript.jsonl\` | ${omittedBytes > 0 ? 'Newest part of the raw conversation' : 'Full raw conversation'} (${entries.length} entries${omittedNote}) |
| \`sentiment.json\` | Sentiment analysis metadata |
| \`tool-calls.json\` | Extracted tool invocations (${toolCalls.length} calls) |

---

## Learning System Notes

This failure has been captured for retroactive analysis. The learning system should:

1. Review the full transcript for root cause
2. Identify systemic issues that contributed
3. Determine if this failure type has occurred before
4. Propose improvements to prevent recurrence

**Action Required:** This capture needs manual review to extract learnings.
`;

  atomicWrite(join(failureDir, 'CONTEXT.md'), redactSecrets(contextMd));

  console.error(`[FailureCapture] Created failure capture at: ${failureDir}`);
  return failureDir;
}

// CLI
if (import.meta.main) {
  const args = process.argv.slice(2);

  if (args.length >= 3) {
    const [transcriptPath, rating, sentimentSummary, detailedContext] = args;
    captureFailure({
      transcriptPath,
      rating: parseInt(rating, 10),
      sentimentSummary,
      detailedContext,
    }).then(dir => {
      if (dir) {
        console.log(dir);
      } else {
        process.exit(1);
      }
    });
  } else {
    console.log(`Usage:
  bun FailureCapture.ts <transcript_path> <rating> <sentiment_summary> [detailed_context]
`);
    process.exit(1);
  }
}
