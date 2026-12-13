/**
 * Eol — line-ending normalization for text that LifeOS parses by line.
 *
 * Every frontmatter and section parser here matches "---\n" and splits on "\n". A file saved with
 * CRLF endings (Git for Windows with core.autocrlf=true, or a Windows editor) then reads as having
 * no frontmatter, and a writer that adds one when it finds none stacks a second block above the
 * first. Reading through these helpers gives every parser LF text, whatever wrote the file.
 * public issue #3246, @chris-wickes
 */
import { readFileSync } from "node:fs";

/** `text` with every CRLF line ending turned into LF. A lone CR is left as it is. */
export function toLf(text: string): string {
  return text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text;
}

/** A UTF-8 text file read with its line endings normalized to LF. */
export function readTextLf(path: string): string {
  return toLf(readFileSync(path, "utf-8"));
}
