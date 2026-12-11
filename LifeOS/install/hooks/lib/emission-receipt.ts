/**
 * emission-receipt.ts — the native path's delivery receipt for queued memory (ISC-14).
 *
 * MemoryTurnStart (native registration, no plugin) writes the emissionId of each emission here, with
 * where the session transcript ended when the hook ran. On the session's next prompt the hook reads it
 * back and acknowledges the emission only when the transcript shows that its output reached the
 * conversation (`deliveredSince`); a prompt another hook blocked is not delivery, so its chunks go out
 * again. The plugin path never uses this file: HookBridge prompt-context hands the module the id and
 * the module acknowledges it after `next()` accepted the prompt (public issue #2608, @nbost130).
 *
 * Idempotent: acknowledging the same id twice is a no-op in the queue.
 */

import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve as pathResolve } from "node:path";

export interface EmissionFile {
  emissionId: string;
  createdAt: string;
  /** The session transcript the hook was told about, when it had one. */
  transcript?: string;
  /** The transcript's size in bytes when the hook ran: the emission's attachment lands after it. */
  offset?: number;
}

export function getEmissionPath(sessionId: string, claudeDir: string): string {
  return pathResolve(claudeDir, "LIFEOS/MEMORY/STATE/memory-emit", `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

export function readEmission(sessionId: string, claudeDir: string): EmissionFile | null {
  try {
    const path = getEmissionPath(sessionId, claudeDir);
    if (!existsSync(path)) return null;
    const data = JSON.parse(readFileSync(path, "utf8")) as EmissionFile;
    return data && typeof data.emissionId === "string" ? data : null;
  } catch { return null; }
}

export function writeEmission(sessionId: string, claudeDir: string, data: EmissionFile): void {
  try {
    const path = getEmissionPath(sessionId, claudeDir);
    mkdirSync(pathResolve(claudeDir, "LIFEOS/MEMORY/STATE/memory-emit"), { recursive: true });
    writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  } catch { /* best-effort */ }
}

export function clearEmission(sessionId: string, claudeDir: string): void {
  try {
    const path = getEmissionPath(sessionId, claudeDir);
    if (existsSync(path)) unlinkSync(path);
  } catch { /* best-effort */ }
}

/** The transcript's size now, or undefined when there is no readable transcript. */
export function transcriptOffset(transcript: unknown): number | undefined {
  if (typeof transcript !== "string" || !transcript) return undefined;
  try { return statSync(transcript).size; } catch { return undefined; }
}

/** At most this much of the transcript after the receipt's offset is read; one turn's lines fit well inside it. */
const DELIVERY_WINDOW_BYTES = 8 * 1024 * 1024;

/**
 * Whether the emission a receipt names reached the conversation: true when the transcript, from the
 * receipt's offset on, holds a UserPromptSubmit hook attachment whose command is `hookFile`; false when
 * the transcript is readable and holds none (the prompt was blocked, so nothing was delivered); null when
 * the receipt has no transcript or it cannot be read, and the caller takes the next prompt's arrival as
 * delivery.
 */
export function deliveredSince(receipt: EmissionFile, hookFile: string): boolean | null {
  if (typeof receipt.transcript !== "string" || typeof receipt.offset !== "number" || receipt.offset < 0) return null;
  let fd: number;
  try { fd = openSync(receipt.transcript, "r"); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    if (size < receipt.offset) return null; // rewritten under us: the offset means nothing
    const len = Math.min(size - receipt.offset, DELIVERY_WINDOW_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, receipt.offset);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes(hookFile) || !line.includes("UserPromptSubmit")) continue;
      try {
        const row = JSON.parse(line) as { attachment?: { hookEvent?: unknown; command?: unknown } };
        if (row.attachment?.hookEvent === "UserPromptSubmit" && typeof row.attachment.command === "string" && row.attachment.command.includes(hookFile)) return true;
      } catch { /* a partial last line */ }
    }
    return false;
  } catch { return null; } finally { try { closeSync(fd); } catch { /* closed */ } }
}
