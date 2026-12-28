/**
 * @version 1.0.0.0
 * transcript-cache.ts: one read and one parse of a transcript, shared by every reader in a hook process.
 *
 * StopGates runs its gates in one process, and each gate read the transcript whole and parsed the same lines again.
 * Nothing here judges anything: a reader gets the bytes and the entries it would have produced itself.
 *
 * Bytes are kept per file version (device, inode, size, mtime and ctime in nanoseconds), so a transcript that grew
 * between two gates is read again. Entries are kept per text. Callers must not change what they get back. Everything
 * is dropped after a few seconds, so a long-lived importer never holds a transcript.
 */

import { readFileSync, statSync } from "node:fs";

const KEEP_MS = 5000;
/** A Stop reads at most two texts of one transcript: the whole file and its tail. */
const KEEP_TEXTS = 2;

/** One line of a transcript: its entry, null when it is not a JSON object, undefined when it is blank. */
export type TranscriptLine = Record<string, any> | null | undefined;

let bytes: { fileVersion: string; buf: Buffer } | null = null;
let parsed: { text: string; lines: readonly TranscriptLine[] }[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function releaseLater(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { bytes = null; parsed = []; timer = null; }, KEEP_MS);
  timer.unref?.();
}

/** The file's bytes, as readFileSync returns them; throws what statSync or readFileSync throws. */
export function transcriptBytes(path: string): Buffer {
  const st = statSync(path, { bigint: true });
  const fileVersion = `${path}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  if (bytes?.fileVersion === fileVersion) return bytes.buf;
  const buf = readFileSync(path);
  bytes = { fileVersion, buf };
  releaseLater();
  return buf;
}

const texts = new WeakMap<Buffer, string>();

/** The whole buffer as text, decoded once. */
export function wholeText(buf: Buffer): string {
  let text = texts.get(buf);
  if (text === undefined) texts.set(buf, (text = buf.toString("utf-8")));
  return text;
}

/** Every line of `text`, by line index, parsed once. A final newline adds no line, so a trimmed copy finds the same parse. */
export function transcriptLines(content: string): readonly TranscriptLine[] {
  const text = content.endsWith("\n") ? content.slice(0, -1) : content;
  const known = parsed.find((p) => p.text === text);
  if (known) return known.lines;
  const lines = text.split("\n").map((line): TranscriptLine => {
    const s = line.trim();
    if (!s) return undefined;
    try {
      const v = JSON.parse(s);
      return v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch { return null; }
  });
  parsed = [{ text, lines }, ...parsed].slice(0, KEEP_TEXTS);
  releaseLater();
  return lines;
}
