/**
 * Format caps shared by every hook that enforces the response format.
 * FormatGate (blocks) and DriftReminder (nags) must measure against the same
 * number, so it lives here once instead of as a literal in each hook.
 * public issue #2166, @IvanLeontev-stack
 */

/** Maximum em-dashes allowed in authored prose (code and blockquotes excluded). */
export const EM_DASH_MAX = 2;

/**
 * Bullets touching each other: two list items at the same indent with no blank line between them
 * (constitution § Format Rules, Layout: "bullets ... with a blank line between items"). Returns how many
 * such pairs the prose has. Fenced code is skipped; a sub-bullet directly under its parent is nesting, not a
 * packed pair. Pure.
 */
export function packedBulletPairs(text: string): number {
  const lines = text.replace(/```[\s\S]*?```/g, "").split("\n");
  const item = /^(\s*)(?:[-*+]|\d+\.)\s+\S/;
  let pairs = 0;
  for (let i = 1; i < lines.length; i++) {
    const a = item.exec(lines[i - 1]);
    const b = item.exec(lines[i]);
    if (a && b && a[1].length === b[1].length) pairs++;
  }
  return pairs;
}

/**
 * The length budget, in words. A line cap let one
 * bullet wrap to three rows and still count as one line, so the budget counts what is read: words above ❓ OPEN.
 * Fenced code, the lone ◆ line, the OPEN section and the closer are not counted. Rich-format ISA F18.
 */
export const WORD_CAP = 100;

/** A bullet past this many words wraps beyond one terminal row (about 100 columns). */
export const BULLET_MAX_WORDS = 18;

/** The answer's lines above its ❓ OPEN field, with fenced code, the ◆ line and the closer removed. Pure. */
function linesAboveOpen(text: string): string[] {
  const noFence = text.replace(/```[\s\S]*?```/g, "");
  const open = noFence.search(/^\s*❓ OPEN/m);
  const head = open >= 0 ? noFence.slice(0, open) : noFence;
  return head.split("\n").filter((l) => !/🗣️/u.test(l) && l.trim() !== "◆");
}

function wordsIn(s: string): number {
  return s.replace(/`[^`\n]*`/g, "x").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Words a reader meets above ❓ OPEN. Pure. */
export function wordsAboveOpen(text: string): number {
  return wordsIn(linesAboveOpen(text).join("\n"));
}

/** List items above ❓ OPEN longer than BULLET_MAX_WORDS. Pure. */
export function longBullets(text: string): number {
  return linesAboveOpen(text).filter((l) => /^\s*(?:[-*+]|\d+\.)\s+\S/.test(l) && wordsIn(l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")) > BULLET_MAX_WORDS).length;
}

/** List items that open on a bolded lead-in (`- **Label:** text`), which DA_IDENTITY bans. Pure. */
export function boldLeadBullets(text: string): number {
  return text.replace(/```[\s\S]*?```/g, "").split("\n").filter((l) => /^\s*(?:[-*+]|\d+\.)\s+\*\*[^*]+\*\*/.test(l)).length;
}

/**
 * Asks typed outside ❓ OPEN: a line above it, alone or as a bold header, that hands the principal a list of
 * calls (`**What I need from you:**`, `Your call:`). Asks belong in ❓ OPEN, where the tab light and the
 * pick colour read them (Constitution § Output Format). Pure.
 */
export function asksOutsideOpen(text: string): number {
  const ASK = /(need[s]?\b.{0,30}\bfrom you|your (?:call|calls|decision)s?\s*:|for you to (?:decide|answer)|waiting on you\s*:)/i;
  return linesAboveOpen(text).filter((l) => { const x = l.replace(/[*_]/g, "").trim(); return ASK.test(x) && /:$/.test(x); }).length;
}
