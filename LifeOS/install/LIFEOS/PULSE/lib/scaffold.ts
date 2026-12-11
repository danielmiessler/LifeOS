/**
 * Never set up versus set up but empty, for a source read from the reader's own files (Pulse ISA F67, ISC-1327).
 *
 * The release seeds some USER files with placeholder rows that show the shape of the data: TELOS.md writes every entry as
 * `(sample) …`, and some scaffolds write `(sample — …)` variants. Those rows are the template, not the reader's. A source
 * is never set up when its file is absent or every row it holds is one of those placeholders; a file the reader has
 * emptied is set up and empty, which is theirs and is never replaced by a sample.
 *
 * Every module that answers `configured: false` for a USER-file source reads it through `scaffoldOnly()`, so the rule is
 * written once.
 */

/** A placeholder row from a shipped scaffold. \b, not a literal ")": the scaffold also writes "(sample — …)". */
export const SAMPLE_ENTRY_RE = /^\**\s*\(sample\b/i;

/** True when one row's text is a shipped placeholder. */
export function isSampleEntry(text: string): boolean {
  return SAMPLE_ENTRY_RE.test(text.trim());
}

/**
 * True when a USER-file source was never set up: `rows` is null (the file is absent) or holds at least one row and
 * every row is a shipped placeholder. An empty list is a file the reader emptied: set up, so false.
 */
export function scaffoldOnly(rows: readonly string[] | null | undefined): boolean {
  if (rows == null) return true;
  return rows.length > 0 && rows.every(isSampleEntry);
}
