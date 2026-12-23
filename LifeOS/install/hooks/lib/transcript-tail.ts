/**
 * transcript-tail.ts — the last complete lines of a transcript, read from a bounded tail.
 *
 * Prompt-time readers want only the recent end of a session (the last reply, the last few turns), but session
 * transcripts can grow to tens of megabytes. Reading them in full adds unnecessary latency to prompts.
 * A missing or unreadable file reads as no lines (native-unblock ISC-18).
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

/** A byte window for prompt-time hooks, or an exact line window even across large tool results. */
export function readTranscriptTail(path: string, limit: number | { lines: number } = TRANSCRIPT_TAIL_BYTES): string[] {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    const chunks: Buffer[] = [];
    const start = typeof limit === "number" ? Math.max(0, size - limit) : 0;
    let remaining = typeof limit === "number" ? Infinity : limit.lines;
    let end = size;
    while (end > start && remaining > 0) {
      const len = Math.min(end - start, TRANSCRIPT_TAIL_BYTES);
      const buf = Buffer.allocUnsafe(len);
      end -= len;
      for (let got = 0; got < len;) {
        const n = readSync(fd, buf, got, len - got, end + got);
        if (n <= 0) return [];
        got += n;
      }
      // Count delimiters from the end, ignoring a final newline. Decode only after joining split UTF-8.
      let from = 0;
      if (typeof limit !== "number") {
        let i = buf.lastIndexOf(10);
        while (i >= 0) {
          if (end + i !== size - 1 && --remaining === 0) {
            from = i + 1;
            break;
          }
          i = i > 0 ? buf.lastIndexOf(10, i - 1) : -1;
        }
      }
      chunks.push(buf.subarray(from));
    }
    const tail = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks.reverse());
    const lines = tail.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // the first line was cut by the byte window
    return lines.filter((l) => l.trim().length > 0);
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}
