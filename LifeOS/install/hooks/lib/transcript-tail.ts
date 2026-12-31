/**
 * transcript-tail.ts — bounded-memory readers for Claude Code transcripts (JSONL).
 *
 * Prompt-time and Stop-time readers want only the recent end of a session (the last reply, the last few turns,
 * the current run), but session transcripts can grow past a gigabyte. Reading them in full adds latency and can hold
 * several gigabytes in one hook process, so these helpers read a bounded window or one line at a time.
 * A missing or unreadable file reads as no lines (native-unblock ISC-18).
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

/** A bounded tail of a transcript as text, plus whether earlier bytes were skipped and the full file size. */
export interface TranscriptTailView {
  /** The last `maxBytes` of the file decoded as UTF-8. When `cut`, the first line is a partial fragment. */
  text: string;
  /** True when the file is larger than the window, so earlier lines were not read. */
  cut: boolean;
  /** Full file size in bytes. */
  size: number;
}

export function readTranscriptTail(path: string, maxBytes = TRANSCRIPT_TAIL_BYTES): string[] {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, size - len + got);
      if (n <= 0) break;
      got += n;
    }
    const lines = buf.subarray(0, got).toString("utf8").split("\n");
    if (len < size) lines.shift(); // the first line was cut by the window
    return lines.filter((l) => l.trim().length > 0);
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/**
 * The last `maxBytes` of a file as text, read without loading the whole file. Unlike readTranscriptTail, the
 * cut-off first line is kept (callers that index lines skip or reject it themselves), matching the historical
 * "whole buffer, then slice its tail" view. Returns null when the path is missing, unreadable or not a file.
 */
export function readTranscriptTailView(path: string, maxBytes: number = TRANSCRIPT_TAIL_BYTES): TranscriptTailView | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const size = st.size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    for (let off = size - len; got < len;) {
      const n = readSync(fd, buf, got, len - got, off + got);
      if (n <= 0) break;
      got += n;
    }
    return { text: buf.subarray(0, got).toString("utf8"), cut: len < size, size };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Bytes from `offset` to the end of the file, or null when unreadable. */
export function readTranscriptFrom(path: string, offset: number): Buffer | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, Math.min(offset, size));
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    let got = 0;
    for (let off = start; got < len;) {
      const n = readSync(fd, buf, got, len - got, off + got);
      if (n <= 0) break;
      got += n;
    }
    return buf.subarray(0, got);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Number of newline bytes before `offset` (the 0-based line index of the line starting at `offset`). */
export function countNewlinesBefore(path: string, offset: number): number {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return 0; }
  try {
    const size = fstatSync(fd).size;
    const end = Math.max(0, Math.min(offset, size));
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let lines = 0;
    let pos = 0;
    while (pos < end) {
      const len = Math.min(chunk.length, end - pos);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, chunk, got, len - got, pos + got);
        if (n <= 0) return lines;
        got += n;
      }
      for (let i = chunk.indexOf(10, 0); i !== -1 && i < got; i = chunk.indexOf(10, i + 1)) lines++;
      pos += got;
    }
    return lines;
  } catch {
    return 0;
  } finally {
    closeSync(fd);
  }
}

/**
 * Visit a transcript's lines oldest-first, one line at a time, in bounded memory (1 MiB chunks).
 * `visit` returns false to stop reading early. Unreadable files visit nothing. `from` (a line start: 0, or an
 * offset this module reported) begins mid-file; `to` stops before the first line that starts at or after it — a
 * line that begins before `to` is still visited whole, so a window boundary never cuts a line in half. `index`
 * counts visited lines from 0. Returns false when the file could not be opened or read, or `visit` threw, so a caller
 * that must fail closed can tell a short read from a short file; stopping early counts as read.
 */
export function forEachTranscriptLine(
  path: string,
  visit: (line: string, index: number) => boolean | void,
  opts: { from?: number; to?: number } = {},
): boolean {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return false; }
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let carry: Buffer = Buffer.alloc(0);
  let index = 0;
  let stop = false;
  try {
    const size = fstatSync(fd).size;
    let pos = Math.max(0, Math.min(opts.from ?? 0, size));
    const to = opts.to === undefined ? Infinity : Math.max(0, opts.to);
    let lineStart = pos; // file offset where the line being accumulated began
    while (!stop) {
      const len = Math.min(chunk.length, size - pos);
      if (len <= 0) break;
      let got = 0;
      while (got < len) {
        const n = readSync(fd, chunk, got, len - got, pos + got);
        if (n <= 0) break;
        got += n;
      }
      if (got <= 0) break;
      pos += got;
      const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, got)]) : chunk.subarray(0, got);
      let start = 0;
      for (let nl = data.indexOf(10, start); nl !== -1; nl = data.indexOf(10, start)) {
        if (lineStart >= to) { stop = true; break; }
        if (visit(data.subarray(start, nl).toString("utf8"), index++) === false) { stop = true; break; }
        start = nl + 1;
        lineStart = pos - (data.length - start);
      }
      carry = Buffer.from(data.subarray(start));
      // Nothing is being carried and the reads have passed `to`: every later line starts at or after it.
      if (!stop && carry.length === 0 && pos >= to) break;
    }
    if (!stop && carry.length && lineStart < to) visit(carry.toString("utf8"), index++);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/**
 * Visit a transcript's lines from the end of the file toward the start, in bounded memory (1 MiB chunks).
 * `visit` gets each complete line and its byte offset in the file, and returns false to stop reading.
 * Lines are visited newest-first; the file's final trailing newline is not visited as a line.
 */
export function forEachTranscriptLineBackward(path: string, visit: (line: string, offset: number) => boolean | void): void {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return; }
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const prev = Buffer.allocUnsafe(1);
  try {
    let pos = fstatSync(fd).size;
    let tail: Buffer = Buffer.alloc(0);
    let stop = false;
    while (pos > 0 && !stop) {
      const len = Math.min(chunk.length, pos);
      const start = pos - len;
      pos = start;
      let got = 0;
      while (got < len) {
        const n = readSync(fd, chunk, got, len - got, start + got);
        if (n <= 0) break;
        got += n;
      }
      if (got <= 0) break;
      const data = tail.length ? Buffer.concat([chunk.subarray(0, got), tail]) : chunk.subarray(0, got);
      // Split on '\n' into segments; every segment except possibly the first is a complete line on its right.
      const segs: { from: number; to: number }[] = [];
      for (let s = 0, nl = data.indexOf(10); ; ) {
        if (nl === -1) { segs.push({ from: s, to: data.length }); break; }
        segs.push({ from: s, to: nl });
        s = nl + 1;
        nl = data.indexOf(10, s);
      }
      // The first segment starts mid-line unless the file or a newline precedes this chunk.
      let firstComplete = start === 0;
      if (!firstComplete) {
        try { readSync(fd, prev, 0, 1, start - 1); } catch { break; }
        firstComplete = prev[0] === 10;
      }
      for (let i = segs.length - 1; i >= 0; i--) {
        if (!firstComplete && i === 0) break; // carried into the next (earlier) chunk
        const seg = segs[i]!;
        if (seg.to === seg.from) continue;
        if (visit(data.subarray(seg.from, seg.to).toString("utf8"), start + seg.from) === false) { stop = true; break; }
      }
      tail = firstComplete ? Buffer.alloc(0) : Buffer.from(data.subarray(segs[0]!.from, segs[0]!.to));
    }
  } finally {
    closeSync(fd);
  }
}
