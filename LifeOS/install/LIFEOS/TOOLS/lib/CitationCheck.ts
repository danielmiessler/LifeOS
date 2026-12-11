/**
 * CitationCheck — checks a `path:line` — `snippet` citation by its content, never by a file's date.
 * public issue #2221 and PR #2688, @drpaulobernardy (re-implemented here, not applied).
 *
 * A doc that says "see `hooks/Foo.hook.ts:128` — `if (!session)`" makes a claim about code. The snippet makes the claim
 * checkable: a line number alone cannot tell "the code moved" from "the code is gone", and an mtime moves whenever
 * anything in the file is touched. States:
 *   ok        line N holds the snippet.
 *   moved     it does not, but exactly one other line does: the claim holds, only the number is old.
 *   ambiguous several other lines hold it, so the citation cannot be re-pointed.          rotten
 *   changed   no line holds it.                                                          rotten
 *   gone      the cited path does not exist.                                             rotten
 *   dir       the cited path is a directory, which has no lines.                         rotten
 *   outside   the path resolves (symlinks followed) outside every allowed root.          rotten
 *
 * It checks that the citation still points at the same code, not that the sentence beside it is true. The snippet
 * convention is optional: a `path:line` pointer with no snippet is counted, never checked.
 */

import { readFileSync, realpathSync, statSync } from 'fs';
import { isAbsolute, join, relative, sep } from 'path';

export type CitationState = 'ok' | 'moved' | 'ambiguous' | 'changed' | 'gone' | 'dir' | 'outside';
export interface CitationResult { state: CitationState; foundAt?: number[] }
export const isRotten = (s: CitationState): boolean => s !== 'ok' && s !== 'moved';

/** `path:line` — `snippet`; the snippet in double backticks when it holds a backtick. The path has a dot or a slash,
 *  so `step:2` — `x` or `localhost:8080` — `x` is not a citation. */
export const CITATION_RE = /`([^`\s]*[./][^`\s]*?):(\d+)`\s*[—–-]\s*(?:``\s?(.+?)\s?``|`([^`]+)`)/g;
/** A `path:line` pointer with no snippet after it. */
export const POINTER_RE = /`([^`\s]*[./][^`\s]*?):(\d+)`(?!\s*[—–-]\s*`)/g;

const within = (real: string, base: string): boolean => {
  const rel = relative(base, real);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
};

/**
 * The state of one citation. `path` is relative to `root`, absolute, or starts with `~/.claude/` (read as `root`).
 * It resolves through realpathSync and must land inside realpath(root) or one of `extraRoots` (the real targets of
 * symlinked trees inside root, such as LIFEOS/USER). An unreadable root or file throws: a citation that could not be
 * read is never reported as fine.
 */
export function checkCitation(root: string, path: string, line: number, snippet: string, extraRoots: readonly string[] = []): CitationResult {
  const rootReal = realpathSync(root);
  const allowed = [rootReal, ...extraRoots];
  const rel = path.startsWith('~/.claude/') ? path.slice('~/.claude/'.length) : path;
  let real: string;
  try {
    real = realpathSync(isAbsolute(rel) ? rel : join(rootReal, rel));
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { state: 'gone' };
    throw e;
  }
  if (!allowed.some((base) => within(real, base))) return { state: 'outside' };
  if (statSync(real).isDirectory()) return { state: 'dir' };
  const lines = readFileSync(real, 'utf-8').split('\n');
  if (lines[line - 1]?.includes(snippet)) return { state: 'ok' };
  const foundAt = lines.flatMap((l, i) => (l.includes(snippet) ? [i + 1] : []));
  if (foundAt.length > 1) return { state: 'ambiguous', foundAt };
  return foundAt.length === 1 ? { state: 'moved', foundAt } : { state: 'changed' };
}

export interface Citation { line: number; path: string; citedLine: number; snippet: string }

/**
 * The citations in a markdown text, and how many `path:line` pointers in it carry no snippet. Fenced blocks are
 * examples and are skipped. A fence is three or more backticks or tildes (CommonMark): it closes only on the same
 * character, at least as long, with nothing after it, so a four-backtick fence can hold a three-backtick example.
 */
export function findCitations(text: string): { citations: Citation[]; withoutSnippet: number } {
  const citations: Citation[] = [];
  let withoutSnippet = 0;
  let fence: { char: string; size: number } | null = null;
  text.split('\n').forEach((lineText, i) => {
    const f = /^\s*(`{3,}|~{3,})(.*)$/.exec(lineText);
    if (!fence && f && !(f[1][0] === '`' && f[2].includes('`'))) { fence = { char: f[1][0], size: f[1].length }; return; }
    if (fence && f && f[1][0] === fence.char && f[1].length >= fence.size && !f[2].trim()) { fence = null; return; }
    if (fence) return;
    for (const m of lineText.matchAll(CITATION_RE)) {
      citations.push({ line: i + 1, path: m[1], citedLine: Number(m[2]), snippet: m[3] ?? m[4] });
    }
    withoutSnippet += [...lineText.matchAll(POINTER_RE)].length;
  });
  return { citations, withoutSnippet };
}
