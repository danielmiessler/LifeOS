/**
 * FoldText — the one accent fold for slugs, keys, hashes and search terms (public issue #2505, @drpaulobernardy).
 *
 * NFKD decomposition, then every combining mark (`\p{M}`) removed, then lowercase:
 * "Ação" → "acao", "Zoë" → "zoe", "ﬁ" → "fi", "²" → "2". Letters of scripts without
 * marks to strip (Cyrillic, Han, Greek) are kept, only lowercased. Callers keep their own
 * follow-up regex (slug hyphens, token split). Write a new fold by importing this, never
 * by pasting `normalize("NFKD")` next to the code that needs it: a copy that decomposes
 * without stripping marks turns "ação" into "ac-a-o" (FoldText.test.ts guards that class).
 */

/** Lowercase with accents folded away. Lowercasing runs last, so a compatibility form that decomposes to a capital ("ℌ" → "H") still comes out lowercase. */
export function foldAccents(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}
