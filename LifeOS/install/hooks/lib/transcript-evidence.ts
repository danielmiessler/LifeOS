/**
 * @version 1.0.5.3
 * transcript-evidence.ts — ground-truth evidence extraction for VerificationGate.
 *
 * The message is a CLAIM; the transcript is the EVIDENCE. This module parses the
 * current turn's tool_use/tool_result entries from a Claude Code transcript JSONL
 * into an ordered event index, then answers "did the required verification
 * actually run, after the last mutation, and succeed?" — so a message that SAYS
 * "interceptor-verified" but whose transcript shows only a render capture cannot
 * pass, and a terse message that cites nothing but whose transcript shows a real
 * round-trip does.
 *
 * Default reads fail open on ambiguity (an unreadable
 * transcript or a bad line reads as no evidence, never a block); { strict: true } instead throws
 * TranscriptUnreadableError for callers that must fail closed (1.2.0 below) (public issue #2725, @drpaulobernardy).
 *
 * 1.2.0 (2026-10-15, LOSIntegrity S045/S046): two ambiguities no longer read as
 * evidence. A tool_use with no paired tool_result (an interrupted call, a cut
 * tail) is marked hasResult:false and is never credited as a pass, probe, view
 * or interaction (isAnswered is exported so every crediting consumer asks the same
 * question; spawnedAgent asks it too). An unreadable transcript is unknown, not
 * empty: callers that must fail closed pass { strict: true } and get a
 * TranscriptUnreadableError instead of an empty list that reads as "nothing
 * happened". Strict mode also refuses a current turn holding a line that is not a
 * JSON object, so a fail-closed gate needs no transcript reader of its own.
 *
 * 1.3.0 (2026-10-15, S046 review round 2): strict mode reads back past the 8 MiB
 * tail when the tail holds no turn opener, so a huge tool result can no longer
 * hide the turn's deploy; and "no opener found" is no longer the same answer as
 * "the first entry opens the turn", so corruption before a valid opener does not
 * reject the turn.
 *
 * 1.4.0 (2026-10-15, final review round): a tool_result answers a call only when a user-role entry
 * carries it after the call (an assistant-authored or earlier result block is not an answer); strict
 * mode reads back past the tail in the session window too, and refuses a current-turn tool_use whose
 * name or input is not well formed; MultiEdit is an edit like Edit and Write.
 */

import { normalize as posixNormalize } from "node:path/posix";
import { statSync } from "fs";
import { parseShell } from "./shell-parse";
import {
  countNewlinesBefore,
  forEachTranscriptLine,
  forEachTranscriptLineBackward,
  readTranscriptFrom,
  readTranscriptTailView,
} from "./transcript-tail";

export type EventKind =
  | "edit"              // Edit/MultiEdit/Write/NotebookEdit
  | "deploy"            // wrangler/cf/pages deploy, Airlock.ts deploy, bun run deploy
  | "probe"             // curl/http/WebFetch to a URL
  | "interceptor-nav"   // interceptor open|navigate|goto
  | "interceptor-interact" // interceptor click|type|fill|act|eval|submit
  | "interceptor-capture"  // interceptor screenshot|capture|scrub
  | "test-run"          // bun test / pytest / go test / vitest / npm test
  | "command"           // any other Bash command (fallback — carries its result/error)
  | "read-image"        // Read of a .png/.webp/.jpg (the model actually views it)
  | "agent-result"      // Agent/Task result text
  | "user-text";        // a user message (for userConfirmed / turn boundary)

export interface TxEvent {
  seq: number;
  callId?: string;
  command?: string;
  kind: EventKind;
  tool: string;
  /** File path, URL host, or command excerpt — kind-specific. */
  target: string;
  /** Raw text of the paired tool_result (or the user text). */
  resultText: string;
  /** True when the tool_result was an error or the result text signals failure. */
  isError: boolean;
  /** The tool_result's RAW `is_error` flag, with no text heuristic mixed in.
   * Ground truth for "the tool actually failed": a read-only command whose OUTPUT
   * quotes failure words (`rg -n "exit 1"`) sets `isError` but never this.
   * (ported from public PR #1738, @elhoim) */
  isToolError: boolean;
  /** Doc-only edits (.md / MEMORY / ISA) don't count as code mutations. */
  isCode: boolean;
  /** A paired tool_result exists. parseTurnEvents always sets it; a call with no
   * result is not evidence that anything ran, passed or was seen. Absent only on
   * events built by hand, which read as answered. */
  hasResult?: boolean;
  /** Verifier in command position and the harness's outcome for its foreground shell call. */
  verifier?: { runner: string; silent: boolean; succeeded: boolean };
}

/**
 * Thrown by parseTurnEvents({ strict: true }) when the current turn cannot be known: the
 * transcript is missing, unreadable or not a regular file, or a line from the turn's opening
 * message onward is not a valid transcript entry (a torn write, a corrupted tool_use).
 */
export class TranscriptUnreadableError extends Error {
  constructor(readonly path: string, readonly reason = "the transcript could not be read") {
    super(`transcript unreadable: ${path}: ${reason}`);
    this.name = "TranscriptUnreadableError";
  }
}

/**
 * The call was answered by a tool_result (or the event was built by hand). Every
 * consumer that CREDITS an event (a pass, a probe, a view, a delegation, an ISA
 * write) asks this; a consumer that counts an OBLIGATION (a deploy, a code edit)
 * does not, since an unanswered mutation may still have run.
 */
export function isAnswered(e: Pick<TxEvent, "hasResult">): boolean {
  return e.hasResult !== false;
}
const answered = isAnswered;

const CAP_BYTES = 8 * 1024 * 1024;

/** A view of the transcript: its text, and whether the first line is a cut-off fragment of a longer file. */
interface TranscriptView { text: string; cut: boolean }

/**
 * The transcript's last CAP_BYTES, or null when it is missing, unreadable or not a regular file. The whole file is
 * never loaded: a transcript can be far larger than RAM headroom.
 */
function tailOf(path: string): (TranscriptView & { size: number }) | null {
  const view = readTranscriptTailView(path, CAP_BYTES);
  return view === null ? null : { text: view.text, cut: view.cut, size: view.size };
}

function safeRead(path: string): string | null {
  const view = tailOf(path);
  return view === null ? null : view.text;
}

function eTLD1(host: string): string {
  const parts = host.replace(/^https?:\/\//, "").split("/")[0]!.split(":")[0]!.split(".");
  return parts.length <= 2 ? parts.join(".") : parts.slice(-2).join(".");
}

function extractHost(cmd: string): string {
  const m = cmd.match(/https?:\/\/([^\s"'/]+)/i);
  return m ? eTLD1(m[1]!) : "";
}

// cf CLI: `cf deploy` bare/bunx/pinned or through Airlock.ts, plus the
// cf shapes that move production traffic (triggers deploy, deployments create). `pages deploy` is
// already covered for either CLI; `cf builds deploy-hooks` and `deployments list` are reads.
const DEPLOY_RE = /\b(wrangler(@\S+)?\s+(pages\s+)?deploy|bun\s+run\s+deploy|pages\s+deploy)\b|(?:(?<![\w.-])cf(?:@\S+)?|\b(?:CfEnv|Airlock)\.ts)\s+(?:cf\s+)?(?:workers\s+triggers\s+)?deploy\b(?!-)|(?:(?<![\w.-])cf(?:@\S+)?|\b(?:CfEnv|Airlock)\.ts)\s+(?:cf\s+)?workers\s+deployments\s+create\b/i;
// Type and syntax checks such as `tsc --noEmit` and `bash -n` count as verifiers for T4.
function verifierInvocation(command: string): { runner: string; silent: boolean } | undefined {
  // Only a foreground verifier, optionally preceded by a successful cd, can own the shell's outcome.
  const line = command.trim();
  if (/[\r\n|;<>()[\]{}`$\\]/.test(line)) return;
  const parts = line.split("&&");
  if (parts.length > 2 || parts.some((part) => part.includes("&"))) return;
  const segments = parseShell(line);
  if (segments.length !== parts.length || segments.some((s) => s.commented || s.forked || s.subs.length)) return;
  if (parts.length === 2) {
    const prefix = segments[0]!.toks;
    if (prefix.length !== 2 || prefix[0]!.text !== "cd" || prefix[1]!.text.startsWith("-")) return;
  }
  const args = segments.at(-1)?.toks.map((tok) => tok.text) ?? [];
  if (args.some((arg) => /^(?:--dry-run|--help|--version|--list(?:Tests)?|--collect-only|-h|-V)(?:=|$)/.test(arg))) return;
  const program = args.shift() ?? "";
  // An arbitrary project executable with a runner's basename is not a known runner.
  const runnerPath = /^(?:\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/|(?:\.\/)?node_modules\/\.bin\/)?([a-z]+)$/;
  let runner = runnerPath.exec(program)?.[1] ?? "";
  if (runner === "bunx" || (runner === "bun" && args[0] === "x")) {
    if (runner === "bun") args.shift();
    if (args[0] === "--bun") args.shift();
    runner = (args.shift() ?? "").split("@")[0]!;
    if (!["tsc", "vitest", "jest"].includes(runner)) return;
  }
  if (runner === "tsc" || (runner === "bash" && args[0] === "-n" && args.length > 1) ||
      (runner === "bun" && args[0] === "build" && args.length > 1)) {
    return { runner, silent: true };
  }
  if (["pytest", "vitest", "jest"].includes(runner) ||
      (["bun", "go", "cargo", "deno", "npm"].includes(runner) && args[0] === "test") ||
      (runner === "npm" && args[0] === "run" && args[1] === "test")) {
    return { runner, silent: false };
  }
}
const INTERCEPTOR_RE = /\binterceptor\b|Capture\.sh|Interceptor\/Tools/i;
const NAV_RE = /\b(open|navigate|goto)\b/i;
const INTERACT_RE = /\b(click|type|fill|submit|act\b|keys)\b/i; // NOT eval — eval is a read, not an interaction (FN-A)
const CAPTURE_RE = /\b(screenshot|capture|scrub)\b/i;
const PROBE_RE = /\bcurl\b|\bhttpie\b/i; // not bare "http" — dodges `http.server` etc.
const IMG_RE = /\.(png|jpe?g|webp)\b/i;
// Narrow: an HTTP 4xx/5xx STATUS LINE, or explicit failure words — NOT a bare
// "500" (which matches "500.42 KiB" in normal wrangler output → FP-A) and not
// a bare "error"/"failed" (common in success/deprecation text).
const ERROR_MARKERS = /\bHTTP[/ ]?\d(\.\d)?\s+[45]\d\d\b|\b(internal server error|traceback|connection refused|timed out|command not found|permission denied)\b|"?is_error"?\s*[:=]\s*true|\bexit\s+(code\s+)?[1-9]\d*\b/i;
// A real HTTP success (2xx/3xx) status line or session marker — not a bare
// number like "250 records" (FN-C).
const HTTP_SUCCESS = /\bHTTP[/ ]?\d(\.\d)?\s+[23]\d\d\b|set-cookie|location:\s*\//i;

/** A positive test count in the verifier's report. The shell result is checked independently. */
export function testResultPassed(text: string, runner = "bun"): boolean {
  if (/\b[1-9]\d*\s+fail(?:ed|ing|ures?)?\b/i.test(text) || /\b0\s+pass(?:ed)?\b/i.test(text)) return false;
  const bunSummary = /^\s*[1-9]\d*\s+pass\b/m;
  const suiteSummary = /^(?:[ \t]*Tests:?[ \t]*|[ \t]*=+[ \t]*|test result: ok\.[ \t]*|ok[ \t]+\|[ \t]*|[ \t]*)[1-9]\d*[ \t]+passed\b/m;
  if (runner === "go") return /^ok[ \t]+\S+/m.test(text);
  if (runner === "bun") return bunSummary.test(text);
  return suiteSummary.test(text) || (runner === "npm" && bunSummary.test(text));
}

interface RawEntry { type?: string; role?: string; message?: any; content?: any; toolUseResult?: any; timestamp?: string; [k: string]: any }

// ── the turn boundary: one owner for "where did this run, and this prompt, begin" ──
//
// Each run-opening row carries a turnPosition with promptIndex and turnIndex. An interactive prompt
// advances both. A headless SDK prompt, notification, peer message or system wake only advances turnIndex.
// Ignore repeated marks on compaction summaries. A Stop gate uses the last run mark for changes, exemptions
// and dedupe, and the last caller prompt mark for evidence such as reads, ISA writes and commits.
// The row-shape rule survives only as a fallback for a transcript in which no row carries turnPosition at all.

/** Which slice a reader means: the model run this Stop ends, or everything since the prompt that run answers. */
export type TurnScope = "run" | "prompt";

/** Text the harness or a hook authored, never the principal. A typed prompt that merely starts with `[` or `<` is still his. */
const SYSTEM_TEXT = /^(?:<(?:task-notification|system-reminder|local-command-[a-z]+|command-(?:name|message|args)|user-prompt-submit-hook|bash-(?:input|stdout|stderr)|agent-message|teammate-message|cross-session-message)\b|\[SYSTEM NOTIFICATION|\[Request interrupted)/i;
/** Plain-text hand-backs the harness writes into the prompt slot. Anchored at the start and case-sensitive, so a typed prompt that quotes one later is still his. */
const HANDBACK_TEXT = /^(?:Another Claude session sent a message|\[Subagent hand-back\]|Base directory for this skill:|Stop hook feedback:)/;
/** Harness text that wakes the model for a new run with no prompt from the principal: a task notification or a peer's message. */
const WAKE_TEXT = /^(?:<(?:task-notification|teammate-message|cross-session-message|agent-message)\b|Another Claude session sent a message|\[SYSTEM NOTIFICATION|\[Subagent hand-back\])/i;

/** True when the text is harness- or hook-authored rather than the principal's words. Pure; prompt-shape re-exports it. */
export function isInjected(text: string): boolean {
  return SYSTEM_TEXT.test(text) || HANDBACK_TEXT.test(text);
}

type Mark = { promptIndex: number; turnIndex: number };

/** The row's turnPosition when it is a live run opener: well formed, not a compaction summary's repeat, not a sidechain. */
function markOf(e: RawEntry | null | undefined): Mark | null {
  if (!e || typeof e !== "object" || e.type === "api-request-blob" || e.isCompactSummary === true || e.isSidechain === true) return null;
  const tp = e.turnPosition;
  if (!tp || typeof tp !== "object" || !Number.isInteger(tp.promptIndex) || !Number.isInteger(tp.turnIndex)) return null;
  return { promptIndex: tp.promptIndex, turnIndex: tp.turnIndex };
}

/** A marked row the principal or a headless caller wrote: its origin says so, or it moved promptIndex past the mark before it. */
function opensPrompt(e: RawEntry, m: Mark, prev: Mark | null): boolean {
  if (e.turnOrigin === "human" || e.turnOrigin === "sdk") return true;
  return prev !== null && m.promptIndex > prev.promptIndex;
}

/** Every text of a user row, trimmed and non-empty, in order. */
function rowTexts(e: RawEntry): string[] {
  const c = e.message?.content ?? e.content;
  if (typeof c === "string") return c.trim() ? [c.trim()] : [];
  if (!Array.isArray(c)) return [];
  return c.filter((b: any) => b?.type === "text" && typeof b.text === "string" && b.text.trim()).map((b: any) => b.text.trim());
}

/**
 * Fallback only (a transcript with no turnPosition anywhere: an old build, a hand-made fixture): does this row open a
 * run (scope "run") or a prompt (scope "prompt")? A user-role row with text and no tool_result, written by neither the
 * harness nor a hook. A task notification or peer message opens a run, never a prompt.
 */
function opensByShape(e: RawEntry | null, scope: TurnScope): boolean {
  if (!e || typeof e !== "object" || e.type === "api-request-blob") return false;
  if (e.isMeta === true || e.isCompactSummary === true || e.isSidechain === true || e.isVisibleInTranscriptOnly === true) return false;
  const role = e.role ?? e.message?.role ?? e.type;
  if (role !== "user" && role !== "human") return false;
  const c = e.message?.content ?? e.content;
  if (Array.isArray(c) && c.some((b: any) => b?.type === "tool_result")) return false;
  const texts = rowTexts(e);
  if (!texts.length) return false;
  // Provenance the row states outranks its text: only a human or headless origin is a prompt.
  const origin = typeof e.turnOrigin === "string" ? e.turnOrigin : typeof e.origin?.kind === "string" ? e.origin.kind : undefined;
  const fromSystem = (origin !== undefined && origin !== "human" && origin !== "sdk") || e.promptSource === "system";
  if (scope === "run" && (fromSystem || texts.some((t) => WAKE_TEXT.test(t)))) return true;
  if (fromSystem) return false;
  // A row that leads with a reminder and then carries the principal's words is his prompt.
  return texts.some((t) => !isInjected(t));
}

/**
 * Where the run or the prompt opens, as an index into `rows` (file order; null for a line that is not an entry), or
 * -1 when nothing opens one. `whole`: the rows start at the top of the file. `certain` false means the answer could
 * lie before these rows, so the caller reads the whole file and asks again. `marked`: the harness's turnPosition
 * decided it, not the fallback.
 */
export function turnBoundary(rows: readonly (RawEntry | null)[], scope: TurnScope, whole = true): { index: number; certain: boolean; marked: boolean } {
  const marked: number[] = [];
  let anyMark = false;
  for (let k = 0; k < rows.length; k++) {
    const e = rows[k];
    if (e && typeof e === "object" && e.turnPosition && typeof e.turnPosition === "object") anyMark = true;
    if (markOf(e)) marked.push(k);
  }
  if (marked.length) {
    if (scope === "run") return { index: marked[marked.length - 1]!, certain: true, marked: true };
    for (let j = marked.length - 1; j >= 0; j--) {
      const k = marked[j]!;
      const prev = j > 0 ? markOf(rows[marked[j - 1]!]) : null;
      if (opensPrompt(rows[k]!, markOf(rows[k])!, prev)) return { index: k, certain: true, marked: true };
    }
    // No row here opened the prompt: from a tail it lies earlier; from the top of the file there is none (a session of
    // wakes only), and the answer is "no opener", never a guess.
    return whole ? { index: -1, certain: true, marked: true } : { index: -1, certain: false, marked: true };
  }
  if (!whole) return { index: -1, certain: false, marked: anyMark };
  // Marked only by compaction summaries: no live opener in this file.
  if (anyMark) return { index: -1, certain: true, marked: true };
  for (let k = rows.length - 1; k >= 0; k--) if (opensByShape(rows[k] ?? null, scope)) return { index: k, certain: true, marked: false };
  return { index: -1, certain: true, marked: false };
}

/** Epoch-ms of the opener: its own timestamp, else the first timestamped row after it (a harness row can carry none). */
function openerMs(rows: readonly (RawEntry | null)[], index: number): number | null {
  if (index < 0) return null;
  for (let k = index; k < rows.length; k++) {
    const ts = rows[k]?.timestamp;
    if (typeof ts === "string") { const ms = Date.parse(ts); if (Number.isFinite(ms)) return ms; }
  }
  return null;
}

/**
 * Where a run or prompt opens in one transcript file. `line` is 0-based in the whole file; null when unreadable or
 * nothing opens one. `offset` is the opener's byte offset in the file, so a caller can stream from its line start.
 */
export interface TurnStart { line: number; ms: number | null; marked: boolean; uuid: string | null; promptId: string | null; offset?: number | null }

function parseRows(text: string): (RawEntry | null)[] {
  return text.split("\n").map((l) => {
    const s = l.trim();
    if (!s) return null;
    try { const v = JSON.parse(s); return v && typeof v === "object" && !Array.isArray(v) ? (v as RawEntry) : null; } catch { return null; }
  });
}

/**
 * For a caller that already holds the whole transcript as lines: the index of the line that opens the run or the
 * prompt, or -1 when none does. The same rule as currentRun()/currentPrompt(), so no reader keeps a copy of its own.
 */
export function openingLine(lines: readonly string[], scope: TurnScope): number {
  return turnBoundary(parseRows(lines.join("\n")), scope, true).index;
}

interface BackwardBoundary { opener: RawEntry | null; offset: number; marked: boolean; ms: number | null }

/**
 * turnBoundary over the whole file, worked backward from its end in bounded memory: the same decision
 * turnBoundary(wholeFileRows, scope, true) makes, reading only the rows it needs (the newest marked rows, or
 * the last user-shaped row) and returning the opener's byte offset so a caller reads from there to EOF and
 * nowhere before it. `ms` is openerMs of that row: its timestamp, else the earliest timestamped row after it.
 */
function boundaryFromEnd(path: string, scope: TurnScope): BackwardBoundary {
  const none: BackwardBoundary = { opener: null, offset: -1, marked: false, ms: null };
  const tsOf = (e: RawEntry): number | null => {
    const ms = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  const st: {
    anyMark: boolean;
    sawMarked: boolean;
    after: number | null;
    candidate: { e: RawEntry; mark: Mark; offset: number; ms: number | null } | null;
    shape: { offset: number; e: RawEntry; ms: number | null } | null;
    hit: { offset: number; e: RawEntry; ms: number | null } | null;
  } = { anyMark: false, sawMarked: false, after: null, candidate: null, shape: null, hit: null };
  forEachTranscriptLineBackward(path, (line, offset) => {
    const s = line.trim();
    if (!s) return;
    let e: RawEntry | null = null;
    try {
      const v: unknown = JSON.parse(s);
      if (v && typeof v === "object" && !Array.isArray(v)) e = v as RawEntry;
    } catch { return; }
    if (!e) return;
    const after = st.after;
    const ts = tsOf(e);
    if (ts !== null) st.after = ts;
    if (e.turnPosition && typeof e.turnPosition === "object") st.anyMark = true;
    const m = markOf(e);
    if (m) {
      st.sawMarked = true;
      if (scope === "run") { st.hit = { offset, e, ms: ts ?? after }; return false; }
      if (st.candidate === null) { st.candidate = { e, mark: m, offset, ms: ts ?? after }; return; }
      // This row is the mark immediately before the candidate in file order: the candidate opens the prompt when
      // it is the principal's or a headless caller's, or when its promptIndex moved past this mark (opensPrompt).
      if (opensPrompt(st.candidate.e, st.candidate.mark, m)) { st.hit = { offset: st.candidate.offset, e: st.candidate.e, ms: st.candidate.ms }; return false; }
      st.candidate = { e, mark: m, offset, ms: ts ?? after };
      return;
    }
    if (st.shape === null && opensByShape(e, scope)) st.shape = { offset, e, ms: ts ?? after };
  });
  if (st.hit) return { opener: st.hit.e, offset: st.hit.offset, marked: true, ms: st.hit.ms };
  if (st.sawMarked) {
    // Only the earliest marked row is left untested (no mark before it); from the top of the file it opens the
    // prompt only when its origin says so.
    if (scope === "prompt" && st.candidate && opensPrompt(st.candidate.e, st.candidate.mark, null)) {
      return { opener: st.candidate.e, offset: st.candidate.offset, marked: true, ms: st.candidate.ms };
    }
    return none;
  }
  if (st.anyMark) return none; // marked only by compaction summaries: no live opener in this file
  if (st.shape) return { opener: st.shape.e, offset: st.shape.offset, marked: false, ms: st.shape.ms };
  return none;
}

function turnStartOf(transcriptPath: string, scope: TurnScope): TurnStart | null {
  const tail = tailOf(transcriptPath);
  if (!tail || tail.size === 0) return null;
  const rows = parseRows(tail.text);
  const b = turnBoundary(rows, scope, !tail.cut);
  if (b.certain) {
    if (b.index < 0) return null;
    const skipped = tail.cut ? countNewlinesBefore(transcriptPath, tail.size - CAP_BYTES) : 0;
    const e = rows[b.index]!;
    // The opener's byte offset, from the view's own line lengths: the partial first line's view length is exactly
    // its bytes in the file (the window start to the first newline), so the sum lands on the opener's line start.
    const viewLines = tail.text.split("\n");
    let openerOffset = tail.cut ? tail.size - CAP_BYTES : 0;
    for (let i = 0; i < b.index; i++) openerOffset += Buffer.byteLength(viewLines[i]!, "utf8") + 1;
    return {
      line: skipped + b.index, ms: openerMs(rows, b.index), marked: b.marked, offset: openerOffset,
      uuid: typeof e.uuid === "string" ? e.uuid : null, promptId: typeof e.promptId === "string" ? e.promptId : null,
    };
  }
  // The opener lies before the tail: scan back from the end of the file for it (bounded memory) instead of
  // reading the whole transcript.
  const found = boundaryFromEnd(transcriptPath, scope);
  if (!found.opener) return null;
  return {
    line: countNewlinesBefore(transcriptPath, found.offset), ms: found.ms, marked: found.marked, offset: found.offset,
    uuid: typeof found.opener.uuid === "string" ? found.opener.uuid : null,
    promptId: typeof found.opener.promptId === "string" ? found.opener.promptId : null,
  };
}

/** A peer's message in the prompt slot: a teammate, another agent or another session talking to this one. */
const PEER_TEXT = /^(?:<(?:teammate-message|cross-session-message|agent-message)\b|Another Claude session sent a message)/i;

/**
 * Whether a peer's message opened the run these rows end: true for a teammate, another agent or another session;
 * false for the principal's prompt, a headless prompt, or a task notification (the finish of work he started);
 * null when no row here opens a run. Only prompts and wakes carry the harness's mark, so the last marked row decides.
 */
export function wokenByPeer(rows: readonly (RawEntry | null)[]): boolean | null {
  for (let k = rows.length - 1; k >= 0; k--) {
    const e = rows[k];
    if (!markOf(e)) continue;
    const origin = typeof e!.turnOrigin === "string" ? e!.turnOrigin : typeof e!.origin?.kind === "string" ? e!.origin.kind : undefined;
    if (origin === "human" || origin === "sdk") return false;
    return e!.origin?.kind === "peer" || rowTexts(e!).some((t) => PEER_TEXT.test(t));
  }
  return null;
}

/** wokenByPeer for the run a transcript file ends; null when the file is unreadable or holds no run opener. */
export function runWokenByPeer(transcriptPath: string): boolean | null {
  const tail = tailOf(transcriptPath);
  if (!tail || tail.size === 0) return null;
  const got = wokenByPeer(parseRows(tail.text));
  if (got !== null || !tail.cut) return got;
  // No run mark in the tail: the last marked row lies earlier. Scan back for it instead of reading the file.
  const found: { verdict: boolean | null } = { verdict: null };
  forEachTranscriptLineBackward(transcriptPath, (line) => {
    const s = line.trim();
    if (!s) return;
    let e: RawEntry | null = null;
    try {
      const v: unknown = JSON.parse(s);
      if (v && typeof v === "object" && !Array.isArray(v)) e = v as RawEntry;
    } catch { return; }
    if (!markOf(e)) return;
    const origin = typeof e!.turnOrigin === "string" ? e!.turnOrigin : typeof e!.origin?.kind === "string" ? e!.origin.kind : undefined;
    found.verdict = origin === "human" || origin === "sdk" ? false : (e!.origin?.kind === "peer" || rowTexts(e!).some((t) => PEER_TEXT.test(t)));
    return false;
  });
  return found.verdict;
}

/** The run this Stop ends: its opening row. Use it for what a gate judges, its exemptions and its dedupe. */
export function currentRun(transcriptPath: string): TurnStart | null { return turnStartOf(transcriptPath, "run"); }
/** The prompt the current run answers: its opening row. Use it to credit work done since the principal asked. */
export function currentPrompt(transcriptPath: string): TurnStart | null { return turnStartOf(transcriptPath, "prompt"); }

/**
 * Epoch-ms when the run (default) or the prompt opened, or null when the transcript is unreadable or nothing opens
 * one. Lets a gate compare a file's mtime against "did this change during the turn" without caring which tool did
 * the writing (public issue #1871, @lockyer-tech).
 */
export function turnStartMs(transcriptPath: string, scope: TurnScope = "run"): number | null {
  return turnStartOf(transcriptPath, scope)?.ms ?? null;
}

/**
 * True when every role the entry states is user/human (and it states one): the only carrier of a
 * tool_result. The envelope `type` states a role, except the API's neutral `"message"` envelope
 * (`{"type":"message","role":"user",…}`), which names the object kind and leaves the role to `role`
 * (final review round 2: that shape lost a genuine user-role result HEAD accepted). Any other `type`
 * still counts, so a conflicting one keeps the entry from carrying results.
 */
function userCarried(e: RawEntry): boolean {
  const roles = [e.type === "message" ? undefined : e.type, e.role, e.message?.role].filter((r) => r !== undefined && r !== null);
  return roles.length > 0 && roles.every((r) => r === "user" || r === "human");
}

interface Scan {
  parsed: { i: number; entry: RawEntry }[];
  /**
   * tool_use_id -> {text, isError, line} from tool_result blocks. Only user-role entries carry
   * results (final review: an assistant-authored block answered a call); `line` lets the reader
   * require the result to come after its call.
   */
  results: Map<string, PairedResult>;
  /** Line indexes that are not a JSON object (strict mode reads every line, not just the prefiltered ones). */
  malformed: number[];
}

interface PairedResult {
  text: string;
  isError: boolean;
  line: number;
  shellSucceeded: boolean;
}

/** Every transcript entry in a view, with the tool results by id and (strict) the lines that are not entries. */
function scanLines(read: TranscriptView, strict: boolean): Scan {
  const lines = read.text.split("\n");
  const results = new Map<string, PairedResult>();
  const parsed: { i: number; entry: RawEntry }[] = [];
  const malformed: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const relevant = line.includes("tool_use") || line.includes("tool_result") || line.includes('"user"') || line.includes('"human"') || line.includes('"turnPosition"');
    if (!relevant && !strict) continue;
    let entry: RawEntry;
    try {
      const v: unknown = JSON.parse(line);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
      entry = v as RawEntry;
    } catch {
      if (strict && !(i === 0 && read.cut)) malformed.push(i);
      continue;
    }
    if (!relevant) continue;
    // An api-request-blob row is the harness's copy of what it sent the API (reminders, earlier turns' calls): never a
    // call, result or run opener in this transcript.
    if (entry.type === "api-request-blob") continue;
    parsed.push({ i, entry });
    const content = entry.message?.content ?? entry.content;
    if (Array.isArray(content) && userCarried(entry)) {
      for (const b of content) {
        if (b?.type === "tool_result" && b.tool_use_id) {
          let text = typeof b.content === "string" ? b.content
            : Array.isArray(b.content) ? b.content.map((c: any) => c?.text ?? "").join(" ") : "";
          // A call made from inside a script (the REPL tool) records an empty tool_result and keeps the command's real
          // output in the entry's toolUseResult. Read the tail of each stream for the verifier summary.
          // Only use this fallback for virtual entries with a single empty result.
          const tur = entry.toolUseResult;
          const single = content.filter((c: any) => c?.type === "tool_result").length === 1;
          const empty = typeof b.content === "string" ? b.content.trim() === "" : Array.isArray(b.content) && b.content.length === 0;
          if (empty && single && (entry as { isVirtual?: unknown }).isVirtual === true && tur && typeof tur === "object" && !Array.isArray(tur)
            && (typeof tur.stdout === "string" || typeof tur.stderr === "string")) {
            const out = typeof tur.stdout === "string" ? tur.stdout.slice(-2800) : "";
            const err = typeof tur.stderr === "string" ? tur.stderr.slice(-1100) : "";
            text = [out, err].filter((s) => s.length > 0).join("\n");
          }
          const isError = b.is_error === true || (single && tur?.interrupted === true);
          const exitCode = single ? tur?.exit_code ?? tur?.exitCode : undefined;
          // Claude's tool_result omits is_error for successful results, and some harnesses also supply a numeric status.
          const shellSucceeded = !isError && (exitCode === undefined || exitCode === 0) &&
            !(single && (tur?.backgroundTaskId || tur?.backgroundedByUser));
          results.set(b.tool_use_id, { text: String(text).slice(0, 4000), isError, line: i, shellSucceeded });
        }
      }
    }
  }
  return { parsed, results, malformed };
}

/**
 * Parse the current run (default) or prompt (opts.scope; see turnBoundary) into an
 * ordered event list. Returns [] when the transcript cannot be read and skips a
 * line it cannot parse (the caller fails open), unless `strict` is set: then the
 * turn must be knowable, and a missing, unreadable or non-file transcript, or a
 * line from the current turn's opening message onward that is not a JSON object
 * (a torn write, a corrupted tool_use), throws TranscriptUnreadableError. A gate
 * that must fail closed reads the turn through this one call, never a reader of
 * its own. A malformed line in an earlier turn, or the cut-off first line of a
 * tail read, does not count. An empty but readable file is still []. When the
 * opener lies before the 8 MiB tail, the opener is found by scanning back from the
 * end of the file and only the lines from it to EOF are read (a session window
 * still reads the whole transcript), so the turn is never cut short and the bytes
 * before it are never loaded.
 */
export function parseTurnEvents(
  transcriptPath: string,
  opts?: { sessionWindow?: boolean; strict?: boolean; scope?: TurnScope },
): TxEvent[] {
  const strict = opts?.strict === true;
  const scope: TurnScope = opts?.scope ?? "run";
  const tail = tailOf(transcriptPath);
  if (tail === null) {
    if (strict) throw new TranscriptUnreadableError(String(transcriptPath));
    return [];
  }
  if (tail.size === 0) return [];

  let read: TranscriptView = { text: tail.text, cut: tail.cut };
  let scan = scanLines(read, strict);
  // Line index in the whole file of the first line of `read` (nonzero only for an opener-to-EOF slice).
  let lineBase = 0;
  // Turn boundary: turnBoundary() above (the run by default; the caller names the scope).
  // `sessionWindow` keeps turnStart at 0 so the whole transcript counts as evidence.
  // Needed by VerificationGate's T5: a probe of the public repo three turns ago is
  // real evidence for a publicity claim now, and turn-scoping it would block honest
  // multi-turn work. The 8MB tail cap already bounds the scan.
  let bound = turnBoundary(scan.parsed.map((p) => p.entry), scope, !read.cut);
  // The tail cannot establish the turn boundary (or a strict session window has no opener in it). A session
  // window reads the whole transcript; otherwise find the opener by scanning back from the end of the file
  // (bounded memory) and read only from its line to EOF.
  if (read.cut && (!bound.certain || (strict && opts?.sessionWindow && bound.index < 0))) {
    const whole = opts?.sessionWindow === true;
    const found = whole ? null : boundaryFromEnd(transcriptPath, scope);
    const from = found?.opener ? found.offset : 0;
    const slice = readTranscriptFrom(transcriptPath, from);
    if (slice === null) {
      if (strict) throw new TranscriptUnreadableError(String(transcriptPath));
      return [];
    }
    lineBase = from > 0 ? countNewlinesBefore(transcriptPath, from) : 0;
    read = { text: slice.toString("utf-8"), cut: false };
    scan = scanLines(read, strict);
    bound = whole
      ? { index: -1, certain: true, marked: false }
      : { index: found?.opener ? 0 : -1, certain: true, marked: !!found?.marked };
  }
  const { parsed, results, malformed } = scan;
  const opener = opts?.sessionWindow ? -1 : bound.index;
  const turnStart = Math.max(0, opener);
  if (strict && malformed.length) {
    // The turn opens at its user message's line. With no opener anywhere (or the session window),
    // every line counts: the stricter reading. A malformed line before the opener is an earlier
    // turn's and leaves this one knowable.
    const fromLine = opener < 0 ? 0 : parsed[opener]!.i;
    const bad = malformed.find((i) => i >= fromLine);
    if (bad !== undefined) {
      throw new TranscriptUnreadableError(String(transcriptPath), `a line of the current turn is not a valid transcript entry (line ${bad + lineBase + 1})`);
    }
  }

  const events: TxEvent[] = [];
  let seq = 0;
  for (let k = turnStart; k < parsed.length; k++) {
    const e = parsed[k]!.entry;
    const content = e.message?.content ?? e.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type !== "tool_use") continue;
      if (strict && (typeof b.name !== "string" || !b.input || typeof b.input !== "object" || Array.isArray(b.input))) {
        // A call whose tool or input cannot be read could be any mutation (final review, Sol 17).
        throw new TranscriptUnreadableError(String(transcriptPath), `a tool_use of the current turn is not well formed (line ${parsed[k]!.i + lineBase + 1})`);
      }
      const name = String(b.name ?? "");
      const input = b.input ?? {};
      const paired = b.id ? results.get(b.id) : undefined;
      // A result answers the call only when it comes after the call (final review).
      const res = paired && paired.line > parsed[k]!.i ? paired : undefined;
      const resultText = res?.text ?? "";
      const isErrorFlag = res?.isError === true || (resultText ? ERROR_MARKERS.test(resultText) : false);
      const callId = typeof b.id === "string" && /^(?:toolu_|repl_)[A-Za-z0-9_-]{1,96}$/.test(b.id) ? b.id : undefined;
      const push = (kind: EventKind, target: string, isCode = false, verifier?: TxEvent["verifier"]) =>
        events.push({ seq: seq++, kind, tool: name, target, resultText, isError: isErrorFlag, isToolError: res?.isError === true, isCode, hasResult: res !== undefined, ...(callId ? { callId } : {}), ...(name === "Bash" ? { command: String(input.command ?? "") } : {}), ...(verifier ? { verifier } : {}) });

      if (name === "Edit" || name === "MultiEdit" || name === "Write" || name === "NotebookEdit") {
        const p = String(input.file_path ?? input.notebook_path ?? "");
        // Exempt probes in the harness's resolved scratchpad. A repository directory of the same name
        // or a path that leaves the scratchpad is still subject to the gate.
        const norm = p ? posixNormalize(p) : "";
        const sessionScratch = /^\/(?:private\/)?tmp\/claude-\d+\/[^/]+\/[^/]+\/scratchpad\//.test(norm);
        const isCode = !!p && !sessionScratch && !/\.(md|markdown|txt)$|\/MEMORY\/|\/ISA\.md$|ISA\.md$/i.test(p);
        push("edit", p, isCode);
      } else if (name === "Bash") {
        const cmd = String(input.command ?? "");
        const verifier = verifierInvocation(cmd);
        if (verifier) push("test-run", cmd.slice(0, 120), false, { ...verifier, succeeded: res?.shellSucceeded === true && input.run_in_background !== true });
        else if (DEPLOY_RE.test(cmd)) push("deploy", extractHost(cmd));
        else if (INTERCEPTOR_RE.test(cmd)) {
          // Capture-first: a `screenshot --type full` must read as a capture, not
          // an interaction; a capture saved to `navigate.png` must not read as nav.
          if (CAPTURE_RE.test(cmd)) push("interceptor-capture", extractHost(cmd));
          else if (INTERACT_RE.test(cmd)) push("interceptor-interact", extractHost(cmd));
          else if (NAV_RE.test(cmd)) push("interceptor-nav", extractHost(cmd));
          else push("interceptor-nav", extractHost(cmd));
        } else if (PROBE_RE.test(cmd)) push("probe", extractHost(cmd));
        // Fallback: a plain command's failure must still be visible evidence.
        // Kept long because ISAFoldGate matches PROD_MUTATION_RES against this
        // text — at 120 chars a real `cd … && wrangler d1 execute … --remote
        // --command "INSERT …"` was cut before its write verb and read as benign.
        // (ported from public PR #1738, @elhoim)
        else push("command", cmd.slice(0, 2000));
      } else if (name === "WebFetch") {
        push("probe", eTLD1(String(input.url ?? "")));
      } else if (name === "Read") {
        const p = String(input.file_path ?? "");
        if (IMG_RE.test(p)) push("read-image", p);
      } else if (name === "Agent" || name === "Task") {
        push("agent-result", String(input.description ?? name));
      }
    }
  }
  return events;
}

// ── Query API — everything the hook needs, all fail-open (absent ⇒ "no evidence"
// which only ever contributes to a PASS via the act-then-claim precondition). ──

export function lastCodeMutationSeq(ev: TxEvent[]): number {
  let s = -1;
  for (const e of ev) if ((e.kind === "edit" && e.isCode) || e.kind === "deploy") s = Math.max(s, e.seq);
  return s;
}
export function hadDeploy(ev: TxEvent[]): boolean { return ev.some((e) => e.kind === "deploy"); }
export function hadCodeEdit(ev: TxEvent[]): boolean { return ev.some((e) => e.kind === "edit" && e.isCode); }
export function hadFrontendEdit(ev: TxEvent[]): boolean {
  return ev.some((e) => e.kind === "edit" && /\.(tsx|jsx|vue|svelte|css|html|astro|png|svg|webp)$/i.test(e.target));
}
/** An Agent/Task call that came back. An unanswered dispatch delegated nothing (S045). */
export function spawnedAgent(ev: TxEvent[]): boolean { return ev.some((e) => e.kind === "agent-result" && answered(e)); }
/** Edits to auth/flow-adjacent files — lets a terse "verified" claim be typed as
 * a flow claim (T2) from what the session actually TOUCHED, not just its wording. */
export function hadFlowEdit(ev: TxEvent[]): boolean {
  return ev.some((e) => e.kind === "edit" && e.isCode && /(auth|login|oauth|sign[\s-]?in|callback|session|checkout|payment)/i.test(e.target));
}

/** A post-deploy probe (curl 2xx/3xx OR interceptor nav) of the claimed host. */
export function probedAfterDeploy(ev: TxEvent[], host?: string): boolean {
  // Anchor on the deploy's EXISTENCE (its stdout may carry error-ish text); the
  // probe's success is what matters. Use the LAST deploy (Math.max) so a
  // re-deploy after a probe isn't credited by the earlier probe (FN-D).
  const dep = ev.filter((e) => e.kind === "deploy").map((e) => e.seq);
  if (dep.length === 0) return false;
  const after = Math.max(...dep);
  return ev.some(
    (e) => e.seq > after && !e.isError && answered(e) &&
      (e.kind === "probe" || e.kind === "interceptor-nav" || e.kind === "interceptor-capture") &&
      (!host || !e.target || eTLD1(host) === e.target),
  );
}

/**
 * The flow was EXERCISED (not just rendered). Requires, after the last mutation:
 *  (a) an interceptor interaction (click/type/eval/submit) with a nav or capture, OR
 *  (b) a probe/round-trip whose result shows a success marker (2xx/3xx, Set-Cookie,
 *      redirect to an app path) and is NOT an error.
 * A capture shows what rendered. A successful interaction or probe establishes that the flow worked.
 */
export function flowExercised(ev: TxEvent[]): boolean {
  const after = lastCodeMutationSeq(ev);
  const post = ev.filter((e) => e.seq > after);
  const interacted = post.some((e) => e.kind === "interceptor-interact" && !e.isError && answered(e));
  const navved = post.some((e) => (e.kind === "interceptor-nav" || e.kind === "interceptor-capture") && !e.isError && answered(e));
  if (interacted && navved) return true;
  // A round-trip needs a real HTTP 2xx/3xx status line or a session marker —
  // not a bare number like "250 records" (FN-C).
  const roundTrip = post.some(
    (e) => (e.kind === "probe" || e.kind === "interceptor-nav") && !e.isError && answered(e) && HTTP_SUCCESS.test(e.resultText),
  );
  return roundTrip;
}

/** A pixel image was captured AND read (viewed) after the last frontend mutation. */
export function pixelViewed(ev: TxEvent[]): boolean {
  const after = lastCodeMutationSeq(ev);
  const captured = ev.some((e) => e.seq > after && e.kind === "interceptor-capture" && !e.isError && answered(e));
  const read = ev.some((e) => e.seq > after && e.kind === "read-image" && answered(e));
  return captured && read;
}

/** A verifier succeeded after the last mutation. Type and syntax checks need no test count. */
export function testPassedAfterEdit(ev: TxEvent[]): boolean {
  const after = lastCodeMutationSeq(ev);
  return ev.some(
    (e) =>
      e.seq > after &&
      e.kind === "test-run" &&
      !e.isError &&
      answered(e) &&
      e.verifier?.succeeded === true &&
      (e.verifier.silent || testResultPassed(e.resultText, e.verifier.runner)),
  );
}

// A runner named anywhere in a shell line that verifierInvocation refused (piped, chained, redirected, wrapped).
const RUNNER_HINT = /(?:^|[\s;&|(])(?:bun\s+test|bunx?\s+(?:--bun\s+)?(?:tsc|vitest|jest)\b|vitest\b|jest\b|pytest\b|npm\s+(?:run\s+)?test|go\s+test|cargo\s+test|deno\s+test|tsc\b|bash\s+-n\b|bun\s+build\b)/;

/**
 * Identify the first refused verifier after the last code mutation. Pipelines cannot verify an edit
 * because they report the last command's exit status.
 */
export function refusedVerifierAfterEdit(ev: TxEvent[]): string | null {
  const after = lastCodeMutationSeq(ev);
  const hit = ev.find((e) => e.seq > after && e.kind === "command" && RUNNER_HINT.test(e.target));
  return hit ? hit.target.replace(/\s+/g, " ").slice(0, 100) : null;
}

/** Evidence lives only inside a spawned agent's result text (pass-but-log). */
/** Scan an agent-result's TEXT for type-scoped evidence markers.
 *
 * DISPOSITION (2026-07-31): exported, zero call sites, deliberately retained.
 * This is the middle path for VerificationGate's sub-agent bypass — today any
 * spawned agent passes a claim unconditionally; wiring this would instead demand
 * the delegate at least REPORT evidence. Not wired yet because agent prose is
 * weaker than tool output (a hallucinating delegate writes "200 OK" having run
 * nothing), so the tighten/leave call waits on the `wouldBlock` counterfactual
 * the bypass now logs. Delete this if that corpus says the hole never bites.
 */
export function evidenceViaAgent(ev: TxEvent[], patt: RegExp): boolean {
  return ev.some((e) => e.kind === "agent-result" && answered(e) && patt.test(e.resultText));
}

/**
 * Media evidence must match the claim. A frame or direct media probe can verify a video or audio
 * artifact. A transcript or caption check can only verify the corresponding text.
 */
const MEDIA_PROBE = /\b(ffprobe|ffmpeg\s+-i|exiftool|mediainfo)\b/i;

export function mediaInspected(ev: TxEvent[]): boolean {
  const framed = ev.some((e) => e.kind === "read-image" && !e.isError && answered(e));
  const probed = ev.some((e) => MEDIA_PROBE.test(e.target) && !e.isError && answered(e));
  return framed || probed;
}


// ── tool calls with their full results (moved here from ISAFoldGate, 2026-12-05) ──

/** One tool call, paired with its result by id. */
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, any>;
  /** A tool_result for this call exists. An unanswered call is not evidence that anything ran. */
  answered: boolean;
  /** Answered and not an error. */
  ok: boolean;
  /** The full result text (parseTurnEvents keeps only its first 4,000 characters). */
  resultText: string;
  /** The call was made inside a subagent's sidechain, not by this session. */
  sidechain: boolean;
  /** Epoch-ms timestamp of the transcript entry that made the call; null when it carries none. */
  ts: number | null;
  /** Arrival position of this call's result among all results paired in scope (0 first); -1 when unanswered. */
  resultOrder: number;
  /** The working directory the transcript recorded on the entry that made the call; null when it carries none. */
  cwd?: string | null;
  /** Epoch-ms timestamp of the entry that carried the result; null when unanswered or it carries none. */
  resultTs: number | null;
}

/** A strict read refuses any malformed line in scope; a lenient one skips it and counts it in `malformed`. */
export type CallsRead = { ok: true; calls: ToolCall[]; malformed: number; /** Run or prompt scope: when its opener was written (epoch ms); null when unknown or session scope. */ openedMs: number | null } | { ok: false; reason: string };

function resultTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
  return "";
}

/**
 * The entry is written by `role` as the harness writes it: every role field it carries (`type`, `role`,
 * `message.role`) names that role, and it carries at least one. `human` names the user, and `type: "message"` is
 * the neutral envelope that names no role (S038). An api-request-blob row names no writer, so it carries nothing.
 */
function writtenBy(e: Record<string, any>, role: "assistant" | "user"): boolean {
  const named = [e.type === "message" ? null : e.type, e.role, e.message?.role]
    .filter((v): v is string => typeof v === "string")
    .map((v) => (v === "human" ? "user" : v));
  return named.length > 0 && named.every((v) => v === role);
}

function entryMs(e: Record<string, any>): number | null {
  const ms = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export interface CallsOptions {
  /** Skip and count malformed lines instead of refusing the transcript. */
  lenient?: boolean;
  /** What to keep of a call's result text (all of it by default). A session's results can total gigabytes. */
  keepResult?: (call: ToolCall, text: string) => string;
}

/**
 * Tool calls of the current run ("run"), of everything since the prompt ("prompt"), or of the whole session
 * ("session"), each paired with its result by id. parseTurnEvents is the judge of the turn's events; this reports
 * what it does not: a MultiEdit call and a result's full text. It refuses what strict parseTurnEvents refuses: a
 * transcript that is missing, unreadable or not a regular file, and a line in scope that is not a JSON object (the
 * cut-off first line of a tail read excepted). Session scope streams the whole file in bounded memory; run and
 * prompt scope read the 8 MiB tail and, when the opener is earlier, find it by scanning back from the end of the
 * file and read only from its line to EOF.
 */
export function transcriptToolCalls(path: unknown, scope: TurnScope | "session", opts: CallsOptions = {}): CallsRead {
  if (typeof path !== "string" || !path) return { ok: false, reason: "no transcript path was given" };
  let size = 0;
  try {
    const st = statSync(path);
    if (!st.isFile()) return { ok: false, reason: "the transcript is not a regular file" };
    size = st.size;
  } catch {
    return { ok: false, reason: "the transcript could not be read" };
  }
  const tail = tailOf(path);
  if (tail === null) return { ok: false, reason: "the transcript could not be read" };
  const rowsOf = (text: string, lineBase = 0) => {
    const rows: { line: number; entry: Record<string, any> | null }[] = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i]!.trim();
      if (!s) continue;
      let entry: Record<string, any> | null = null;
      try {
        const v = JSON.parse(s);
        entry = v && typeof v === "object" && !Array.isArray(v) ? v : null;
      } catch { entry = null; }
      rows.push({ line: lineBase + i + 1, entry });
    }
    return rows;
  };
  const calls: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();
  let arrived = 0;
  let malformed = 0;
  let openedMs: number | null = null;
  const where = scope === "session" ? "session" : scope === "run" ? "current run" : "current prompt";
  const st: { refusal: string | null } = { refusal: null };
  const take = (entry: Record<string, any> | null, line: number): void => {
    if (st.refusal !== null) return;
    if (!entry) {
      if (!opts.lenient) { st.refusal = `a line of the ${where} is not a valid transcript entry (line ${line})`; return; }
      malformed++;
      return;
    }
    const content = entry.message?.content ?? entry.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b?.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
        if (!writtenBy(entry, "assistant")) continue; // only the assistant makes a call
        if (byId.has(b.id)) continue; // a transcript can repeat an entry; one call per id
        const c: ToolCall = {
          id: b.id, name: b.name, input: b.input && typeof b.input === "object" ? b.input : {},
          answered: false, ok: false, resultText: "", sidechain: entry.isSidechain === true,
          ts: entryMs(entry), resultOrder: -1, resultTs: null,
          cwd: typeof entry.cwd === "string" ? entry.cwd : null,
        };
        calls.push(c);
        byId.set(b.id, c);
      } else if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
        const c = byId.get(b.tool_use_id);
        if (!c || c.answered) continue;
        // Only a user entry carries a result, and only from the same side of a sidechain as its call.
        if (!writtenBy(entry, "user") || (entry.isSidechain === true) !== c.sidechain) continue;
        c.answered = true;
        c.ok = b.is_error !== true;
        const text = resultTextOf(b.content);
        c.resultText = opts.keepResult ? opts.keepResult(c, text) : text;
        c.resultOrder = arrived++;
        c.resultTs = entryMs(entry);
      }
    }
  };
  const takeLine = (text: string, line: number): void => {
    const s = text.trim();
    if (!s) return;
    let entry: Record<string, any> | null = null;
    try {
      const v = JSON.parse(s);
      entry = v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch { entry = null; }
    take(entry, line);
  };
  if (scope === "session") {
    // Streamed oldest-first, one line at a time: a whole-session read never holds the file in memory.
    if (size > 0) {
      const read = forEachTranscriptLine(path, (text, index) => {
        takeLine(text, index + 1);
        if (st.refusal !== null) return false;
      });
      if (!read) return { ok: false, reason: "the transcript could not be read" };
    }
  } else {
    let rows: { line: number; entry: Record<string, any> | null }[];
    if (tail.cut) rows = rowsOf(tail.text.slice(tail.text.indexOf("\n") + 1));
    else rows = rowsOf(tail.text);
    let b = turnBoundary(rows.map((r) => r.entry as RawEntry | null), scope, !tail.cut);
    // The opener lies before the tail (one result can be larger than the cap): find it by scanning back from
    // the end of the file (bounded memory) and read only from its line to EOF.
    if (!b.certain) {
      const found = boundaryFromEnd(path, scope);
      const from = found.opener ? found.offset : 0;
      const slice = readTranscriptFrom(path, from);
      if (slice === null) return { ok: false, reason: "the transcript could not be read" };
      const lineBase = from > 0 ? countNewlinesBefore(path, from) : 0;
      rows = rowsOf(slice.toString("utf-8"), lineBase);
      b = { index: found.opener ? 0 : -1, certain: true, marked: !!found.opener && found.marked };
      openedMs = found.opener ? found.ms : null;
    } else {
      openedMs = openerMs(rows.map((r) => r.entry as RawEntry | null), b.index);
    }
    const start = Math.max(0, b.index);
    for (let k = start; k < rows.length && st.refusal === null; k++) take(rows[k]!.entry, rows[k]!.line);
  }
  if (st.refusal !== null) return { ok: false, reason: st.refusal };
  return { ok: true, calls, malformed, openedMs };
}
