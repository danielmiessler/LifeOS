/**
 * depth.ts — two small shared pieces that outlived the router (moved from the retired LIFEOS/ROUTER/Depth.ts, 2026-11-10):
 * a Unicode-safe phrase matcher, and the roster of named thinking skills.
 *
 * Consumers: hooks/AlgorithmNudge.hook.ts (boundedPhraseRe) and LIFEOS/EVIDENCE/Decisions.ts (THINKING_SKILLS).
 */

const regexCache = new Map<string, RegExp | null>();

/** Word-boundary test that survives non-ASCII text. JS `\b` is ASCII-only, so a phrase or prompt
 *  carrying accents, umlauts, CJK, or Cyrillic either never matched or matched mid-word.
 *  Metacharacters are escaped; a malformed phrase yields null. (public issue #1787, @xmasyx —
 *  extended to the depth matcher in public issue #1865, @jlacour-git.) */
export function boundedPhraseRe(phrase: string): RegExp | null {
  const cached = regexCache.get(phrase);
  if (cached !== undefined) return cached;
  let result: RegExp | null = null;
  try {
    const esc = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = new RegExp(`(?<![\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])`, "u");
  } catch { /* invalid regex */ }
  regexCache.set(phrase, result);
  return result;
}

/** The named thinking skills (Algorithm § Spend: the class that carries a default). */
export const THINKING_SKILLS = [
  "FirstPrinciples", "SystemsThinking", "IterativeDepth", "ApertureOscillation",
  "RedTeam", "Council", "RootCauseAnalysis", "BeCreative", "Science",
] as const;
export type ThinkingSkill = (typeof THINKING_SKILLS)[number];
