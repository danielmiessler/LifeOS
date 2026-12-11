/**
 * generated-date — the date a hand-written document's machine-owned figures were last written.
 *
 * A document can carry fenced regions that code rewrites (`<!-- AUTOMATED:BEGIN name -->` …
 * `<!-- AUTOMATED:END name -->`, each with an `<!-- AUTOMATED:STAMP written <ISO> … -->` line).
 * When it does, its card is as current as the newest stamp; when it does not, the caller keeps
 * dating it by its own "Last updated" line. Pure: no I/O.
 */

const STAMP = /<!--\s*AUTOMATED:STAMP written (\d{4}-\d{2}-\d{2})T[^\s>]*/g;

/** The newest YYYY-MM-DD stamp in the content, or null when it carries no generated region. */
export function generatedDate(content: string | null | undefined): string | null {
  if (!content) return null;
  let newest: string | null = null;
  for (const m of content.matchAll(STAMP)) if (!newest || m[1] > newest) newest = m[1];
  return newest;
}

/** The freshness input for one document: dated by its generated stamp when it has one, else by its content. */
export function documentDateEntry(name: string, content: string): { name: string; sourceDate: string } | { name: string; content: string } {
  const stamp = generatedDate(content);
  return stamp ? { name: `${name} (generated figures)`, sourceDate: stamp } : { name, content };
}
