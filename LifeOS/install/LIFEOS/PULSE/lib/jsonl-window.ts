/**
 * Bounded JSONL readers for the Pulse daemon.
 *
 * Repeated requests for recent log entries can allocate memory proportional
 * to the full log if each request reads, splits, and parses the entire file.
 * A bounded read keeps that work proportional to the requested window.
 *
 * Two readers, one rule: never hold a whole large file as one string per
 * request.
 *   readJsonlTail    — last N rows, byte-bounded from the end.
 *   readJsonlCached  — whole file parsed once per (size, mtime) for files a
 *                      caller genuinely needs entire (all-time totals) and
 *                      that are rewritten, not appended, so no window applies.
 * The windowed read of the tool logs (rows newer than a cutoff, walked backward
 * and extended by appended bytes) is ./tool-log-index.ts, which keeps three
 * numbers per row instead of the row and avoids blocking the event loop.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"

type Row = Record<string, any>

/** Parse the row timestamp to compare it with UTC cutoffs even if it uses an offset. Returns NaN on invalid input. */
export function rowTimeMs(r: Row, field?: string): number {
  const v = field ? r[field] : (r.timestamp ?? r.ts ?? r.lastTimestamp ?? r.firstTimestamp)
  return typeof v === "string" ? Date.parse(v) : NaN
}

function parseLines(text: string): Row[] {
  const out: Row[] = []
  for (const line of text.split("\n")) {
    const t = line.trim()
    if (!t) continue
    try { out.push(JSON.parse(t)) } catch { /* torn or corrupt line */ }
  }
  return out
}

function readRange(fd: number, start: number, end: number): string {
  const buf = Buffer.alloc(end - start)
  let off = 0
  while (off < buf.length) {
    const n = readSync(fd, buf, off, buf.length - off, start + off)
    if (n <= 0) break
    off += n
  }
  return buf.subarray(0, off).toString("utf-8")
}

/** Last `lastN` rows of a JSONL file, reading at most `lastN * bytesPerLine`
 * (min 1 MB) from the end. The first, possibly torn, line is dropped when the
 * read did not start at byte 0. */
export function readJsonlTail(path: string, lastN: number, bytesPerLine = 4096): Row[] {
  try {
    if (!existsSync(path)) return []
    const size = statSync(path).size
    const start = Math.max(0, size - Math.max(1024 * 1024, lastN * bytesPerLine))
    const fd = openSync(path, "r")
    let text: string
    try { text = readRange(fd, start, size) } finally { closeSync(fd) }
    if (start > 0) {
      const nl = text.indexOf("\n")
      text = nl === -1 ? "" : text.slice(nl + 1)
    }
    return parseLines(text).slice(-lastN)
  } catch {
    return []
  }
}

interface Whole { size: number; mtimeMs: number; rows: Row[] }
const wholes = new Map<string, Whole>()

/** The entire file, parsed once per (size, mtime). For files that are
 * rewritten or small and that a caller needs whole (all-time totals). The
 * parse still costs the file's size once per change, so keep it off logs
 * that grow without bound. */
export function readJsonlCached(path: string): Row[] {
  try {
    if (!existsSync(path)) return []
    const st = statSync(path)
    const c = wholes.get(path)
    if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.rows
    const fd = openSync(path, "r")
    let text: string
    try { text = readRange(fd, 0, st.size) } finally { closeSync(fd) }
    const rows = parseLines(text)
    wholes.set(path, { size: st.size, mtimeMs: st.mtimeMs, rows })
    return rows
  } catch {
    return []
  }
}

/** Test seam. */
export function _resetJsonlCaches(): void { wholes.clear() }
