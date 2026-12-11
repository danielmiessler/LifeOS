/**
 * A compact, asynchronous window over an append-only JSONL log: the rows at or after a cutoff,
 * each kept as one time and two short strings, never as the row.
 *
 * Born 2026-11-30 with the Performance tab's tool logs (./tool-log-index.ts) and shared since with
 * the workflow run ledger (../modules/workflows.ts, ?since counts). Both logs take tens of
 * thousands of rows a day, and reading them as whole objects, synchronously, on every poll held the
 * Pulse server for seconds. Here the file is read in CHUNK pieces with an await between each, so a
 * cold build never holds the event loop longer than one chunk's parse, and a warm call reads only
 * the bytes appended since.
 *
 * Window rules (the ones jsonl-window's readJsonlSince had; Performance/failures-parity.test.ts
 * holds that reader as its oracle):
 *   - walk CHUNK pieces backward from the last complete line and stop after a piece whose newest
 *     stop time is older than the cutoff (a straggler alone does not stop the walk);
 *   - a later call reads only the appended bytes, up to the last newline;
 *   - a new inode, a shrunk file, changed head bytes, or the same size with a new mtime starts over;
 *   - a cutoff older than the window already held re-walks;
 *   - once rows older than the cutoff outnumber live ones they are dropped and the window then
 *     covers exactly [cutoff, end].
 */
import { open, stat, type FileHandle } from "node:fs/promises"

const CHUNK = 4 * 1024 * 1024
const HEAD = 1024

/** What the window keeps of one row: its time (NaN keeps it out of every window) and two strings. */
export interface CompactRow { t: number; key: string; tag: string }

export interface WindowSpec {
  /** A unique name; windows over one path are cached per spec. */
  name: string
  /** One parsed line to what the window keeps, or null to keep nothing (it still counts as a parsed row). */
  project(row: unknown): CompactRow | null
  /** The time that decides when the backward walk may stop: the newest time the row carries, or NaN. */
  stopTime(row: unknown): number
}

class Columns {
  n = 0
  t = new Float64Array(1024)
  key = new Int32Array(1024)
  tag = new Int32Array(1024)
  push(t: number, key: number, tag: number): void {
    if (this.n === this.t.length) {
      const cap = this.n * 2
      const t2 = new Float64Array(cap); t2.set(this.t); this.t = t2
      const k2 = new Int32Array(cap); k2.set(this.key); this.key = k2
      const g2 = new Int32Array(cap); g2.set(this.tag); this.tag = g2
    }
    this.t[this.n] = t; this.key[this.n] = key; this.tag[this.n] = tag
    this.n++
  }
  append(o: Columns): void { for (let i = 0; i < o.n; i++) this.push(o.t[i], o.key[i], o.tag[i]) }
}

class Strings {
  list: string[] = []
  ids = new Map<string, number>()
  id(s: string): number {
    let i = this.ids.get(s)
    if (i === undefined) { i = this.list.length; this.list.push(s); this.ids.set(s, i) }
    return i
  }
}

interface Window {
  cols: Columns; strings: Strings
  /** Byte boundary read so far; always just after a newline. */
  size: number
  oldestMs: number; complete: boolean
  ino: number; statSize: number; mtimeMs: number; headLen: number; head: string
}

const windows = new Map<string, Window>()
const queues = new Map<string, Promise<unknown>>()

/** Parse complete lines into `into`. Returns the rows parsed and the newest and oldest stop times. */
function ingest(spec: WindowSpec, text: string, into: Columns, strings: Strings): { rows: number; newest: number; oldest: number } {
  let rows = 0
  let newest = Number.NEGATIVE_INFINITY
  let oldest = Number.POSITIVE_INFINITY
  for (const line of text.split("\n")) {
    const s = line.trim()
    if (!s) continue
    let r: unknown
    try { r = JSON.parse(s) } catch { continue } // torn or corrupt line
    rows++
    const st = spec.stopTime(r)
    if (!Number.isNaN(st)) {
      if (st > newest) newest = st
      if (st < oldest) oldest = st
    }
    const c = spec.project(r)
    if (c) into.push(c.t, strings.id(c.key), strings.id(c.tag))
  }
  return { rows, newest, oldest }
}

async function readRange(fh: FileHandle, start: number, end: number): Promise<string> {
  const buf = Buffer.alloc(end - start)
  let off = 0
  while (off < buf.length) {
    const { bytesRead } = await fh.read(buf, off, buf.length - off, start + off)
    if (bytesRead <= 0) break
    off += bytesRead
  }
  return buf.subarray(0, off).toString("utf-8")
}

async function walkBackward(spec: WindowSpec, fh: FileHandle, size: number, cutoffMs: number): Promise<Window> {
  const strings = new Strings()
  const pieces: Columns[] = []
  let oldestMs = Number.POSITIVE_INFINITY
  let end = size
  let boundaryEnd = size
  if (size > 0) {
    // Trim a torn final line so the boundary sits on a newline.
    const tail = await readRange(fh, Math.max(0, size - 64 * 1024), size)
    const cut = tail.lastIndexOf("\n")
    boundaryEnd = cut === -1 ? Math.max(0, size - 64 * 1024) : size - Buffer.byteLength(tail.slice(cut + 1), "utf-8")
    end = boundaryEnd
  }
  let carry = ""
  while (end > 0) {
    const start = Math.max(0, end - CHUNK)
    let text = (await readRange(fh, start, end)) + carry
    if (start > 0) {
      const nl = text.indexOf("\n")
      carry = nl === -1 ? text : text.slice(0, nl)
      text = nl === -1 ? "" : text.slice(nl + 1)
    } else {
      carry = ""
    }
    const piece = new Columns()
    const got = ingest(spec, text, piece, strings)
    pieces.push(piece)
    if (got.oldest < oldestMs) oldestMs = got.oldest
    end = start
    if (got.rows > 0 && got.newest < cutoffMs) break
  }
  const cols = new Columns()
  for (let i = pieces.length - 1; i >= 0; i--) cols.append(pieces[i])
  return { cols, strings, size: boundaryEnd, oldestMs, complete: end === 0, ino: 0, statSize: 0, mtimeMs: 0, headLen: 0, head: "" }
}

/** Read [from, to) forward in CHUNK pieces, ingesting complete lines; returns the new boundary (after the last newline). */
async function extend(spec: WindowSpec, fh: FileHandle, win: Window, from: number, to: number): Promise<number> {
  let pos = from
  let boundary = from
  let carry = ""
  while (pos < to) {
    const next = Math.min(to, pos + CHUNK)
    const text = carry + (await readRange(fh, pos, next))
    pos = next
    const lastNl = text.lastIndexOf("\n")
    if (lastNl === -1) { carry = text; continue }
    const complete = text.slice(0, lastNl + 1)
    carry = text.slice(lastNl + 1)
    ingest(spec, complete, win.cols, win.strings)
    boundary += Buffer.byteLength(complete, "utf-8")
  }
  return boundary
}

function evictBefore(win: Window, cutoffMs: number): void {
  const kept = new Columns()
  const c = win.cols
  for (let i = 0; i < c.n; i++) if (c.t[i] >= cutoffMs) kept.push(c.t[i], c.key[i], c.tag[i])
  win.cols = kept
  win.oldestMs = cutoffMs
  win.complete = false
}

async function refresh(spec: WindowSpec, path: string, id: string, cutoffMs: number): Promise<Window | null> {
  let st
  try { st = await stat(path) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") { windows.delete(id); return null }
    throw e
  }
  const fh = await open(path, "r")
  try {
    const cached = windows.get(id)
    const sameFile = cached !== undefined && st.ino === cached.ino && st.size >= cached.statSize
      && !(st.size === cached.statSize && st.mtimeMs !== cached.mtimeMs)
      && (await readRange(fh, 0, cached.headLen)) === cached.head
    let win: Window
    if (cached && sameFile && (cached.complete || cached.oldestMs <= cutoffMs)) {
      win = cached
      if (st.size > win.size) win.size = await extend(spec, fh, win, win.size, st.size)
      win.mtimeMs = st.mtimeMs
      win.statSize = st.size
    } else {
      win = await walkBackward(spec, fh, st.size, cutoffMs)
      win.ino = st.ino
      win.mtimeMs = st.mtimeMs
      win.statSize = st.size
      win.headLen = Math.min(win.size, HEAD)
      win.head = await readRange(fh, 0, win.headLen)
      windows.set(id, win)
    }
    let live = 0
    const c = win.cols
    for (let i = 0; i < c.n; i++) if (c.t[i] >= cutoffMs) live++
    if (live * 2 < c.n) evictBefore(win, cutoffMs)
    return win
  } finally {
    await fh.close()
  }
}

/**
 * Visit every kept row of the log at path whose time is at or after cutoffMs, in file order.
 * Returns the number of rows visited; a missing file visits none. Calls for one (spec, path) run
 * one at a time, so concurrent requests share one read; other errors reject.
 */
export function scanJsonlWindow(spec: WindowSpec, path: string, cutoffMs: number, visit: (key: string, tag: string, t: number) => void): Promise<number> {
  const id = spec.name + "|" + path
  const run = (queues.get(id) ?? Promise.resolve()).then(async () => {
    const win = await refresh(spec, path, id, cutoffMs)
    if (!win) return 0
    const { cols: c, strings } = win
    let n = 0
    for (let i = 0; i < c.n; i++) {
      const t = c.t[i]
      if (!(t >= cutoffMs)) continue
      visit(strings.list[c.key[i]], strings.list[c.tag[i]], t)
      n++
    }
    return n
  })
  queues.set(id, run.catch(() => undefined))
  return run
}

/** Test seam. */
export function _resetJsonlWindows(): void { windows.clear(); queues.clear() }
