/**
 * SessionAsk.ts — the principal's ask behind an output: the last prompt they typed in that session at or before the
 * moment the output was made (assay-everywhere ISC-56).
 *
 * A receipt that names no ideal state measures nothing but the generic profile. Reply and send proofs wrote most such
 * receipts while the ask was right there in the session's transcript, so Proof
 * falls back to it before it writes `none`. Only the ask's sha256 reaches the receipt; the text never leaves the process.
 *
 * `askText` is the one test of whether a transcript row is an ask (moved here from Errata's Capture so Proof and Errata
 * read the same rule): harness-made rows, tool results, skill bodies and system frames are not asks.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { textRequest } from "../DeliveredContext";
import { getClaudeDir } from "../Paths";

/** Bytes read from the end of a transcript: enough for many turns, bounded so a send gate stays fast. */
export const ASK_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Prompt sources a person or a caller sent. The router's typedText keeps typed/queued/suggestion_accepted for
 * interactive sessions; "sdk" is the prompt a headless or Relay session was given. Anything else ("system") the
 * harness made.
 */
const ASK_SOURCES = new Set(["typed", "queued", "suggestion_accepted", "sdk"]);

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => (typeof c === "string" ? c : c?.type === "text" && c?.text ? c.text : ""))
      .filter(Boolean).join("\n").trim();
  }
  return "";
}

/**
 * The ask a user row carries, or null when the row is not one (Errata ISC-22). Not the ask: tool results, harness-made
 * rows (isMeta, which is how a skill body is injected; sidechains; a promptSource outside ASK_SOURCES), relay turns
 * (absence review A-7) and skill bodies by their text. A delivered-context frame yields only its current request.
 */
export function askText(e: any): string | null {
  if (e?.isMeta || e?.isSidechain) return null;
  if (typeof e?.promptSource === "string" && !ASK_SOURCES.has(e.promptSource)) return null;
  const raw = e?.message?.content;
  if (Array.isArray(raw) && raw.some((b: any) => b?.type === "tool_result")) return null;
  const text = textRequest(typeof raw === "string" ? raw : textOf(raw)).trim();
  if (!text) return null;
  if (/<(task-notification|teammate-message|system-reminder|cross-session-message|agent-message)/.test(text) || /^\[SYSTEM NOTIFICATION/.test(text)) return null;
  if (/^Base directory for this skill:/.test(text)) return null;
  return text;
}

/** The session's transcript under the harness projects dir, or null. Session ids are UUIDs; anything else is refused. */
export function sessionTranscript(sessionId: string, projectsDir = join(getClaudeDir(), "projects")): string | null {
  if (!/^[0-9a-f-]{36}$/.test(sessionId) || !existsSync(projectsDir)) return null;
  try {
    for (const dir of readdirSync(projectsDir)) {
      const p = join(projectsDir, dir, `${sessionId}.jsonl`);
      if (existsSync(p)) return p;
    }
  } catch { /* unreadable projects dir reads as none */ }
  return null;
}

function tailLines(path: string, maxBytes: number): string[] {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // the first line is cut mid-row
    return lines;
  } finally { closeSync(fd); }
}

export type SessionAskOptions = { projectsDir?: string; transcript?: string | null; maxBytes?: number };

/**
 * The last ask in the session at or before `at`, or null when none is readable. A row with no timestamp is taken only
 * when nothing timestamped follows it, so a later prompt is never mistaken for the one an output answered.
 */
export function sessionAskAt(sessionId: string | null | undefined, at: Date, o: SessionAskOptions = {}): { text: string; ts: string | null } | null {
  if (!sessionId) return null;
  const path = o.transcript !== undefined ? o.transcript : sessionTranscript(sessionId, o.projectsDir);
  if (!path || !existsSync(path)) return null;
  let lines: string[];
  try { lines = tailLines(path, o.maxBytes ?? ASK_TAIL_BYTES); } catch { return null; }
  const limit = at.getTime();
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let e: any;
    try { e = JSON.parse(lines[i]!); } catch { continue; }
    if (e?.type !== "user") continue;
    const t = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    if (!Number.isNaN(t) && t > limit) continue;
    const text = askText(e);
    if (text) return { text, ts: typeof e.timestamp === "string" ? e.timestamp : null };
  }
  return null;
}
