// Plain words for the titles of the shipped documentation, shared by /docs and /system (Pulse ISA F67). The index answers
// each page's own heading, and a few read as machine text to a new reader: a file name ("eval-guide"), a heading with its
// markdown kept ("The TELOS Risk Register (## Risks (RN))"), or a stub left where a page moved ("… — Moved").

/** A heading quoted in parentheses with its markdown, in code backticks or not, one level of nested parentheses allowed. */
const QUOTED_HEADING = /\s*\(\s*`?\s*#+[^()]*(?:\([^()]*\)[^()]*)*\)\s*/g;
/** A bare file name: lower-case words joined by hyphens or underscores. */
const FILE_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/;

/** A page left behind where a document moved: it holds a pointer, not documentation. Pure. */
export function isStubDoc(title: string): boolean {
  return /[—–-]\s*moved\s*$/i.test(title.trim());
}

/** A document title in words: a quoted markdown heading dropped, a file name written as words. Pure. */
export function docTitle(title: string): string {
  let t = title.replace(QUOTED_HEADING, " ").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  if (FILE_NAME.test(t)) {
    t = t.replace(/[-_]+/g, " ");
    t = t.charAt(0).toUpperCase() + t.slice(1);
  }
  return t || title;
}

/**
 * The line under a documentation section: its first few documents in words, leaving out moved stubs and a title that only
 * repeats the section's name. Null when nothing is left to say beyond the name. Pure.
 */
export function sectionBlurb(section: string, titles: readonly string[], show = 3): string | null {
  const name = section.trim().toLowerCase();
  const words = titles.filter((t) => !isStubDoc(t)).map(docTitle).filter((t) => t.toLowerCase() !== name);
  if (!words.length) return null;
  return words.slice(0, show).join(" · ") + (words.length > show ? " · …" : "");
}
