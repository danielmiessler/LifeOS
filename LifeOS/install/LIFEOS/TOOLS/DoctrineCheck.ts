/**
 * @version 1.0.0.0
 * DoctrineCheck.ts — the one test of whether a text is Algorithm doctrine.
 *
 * Every writer that can move the Algorithm's LATEST pointer calls `doctrineRefusal()` before it moves it:
 * the Pulse Algorithm tab's versioned save and `private-maintenance-tooling-not-included/Tools/BumpAlgorithmVersion.ts`. On 2026-11-04 the
 * resident Algorithm became three 626-byte files of "x" (the tab's test fixture) and nothing refused them, because
 * the save checked only length (Pulse ISA F12, ISC-481/485).
 *
 * The rule is shape, never wording: a title, the completion section, and at least ten numbered criteria in it.
 * Every real version from 8.0.0.0 on passes (ISC-486); the scan over the 78 on disk on 2026-11-05 found none failing.
 */

/** Where the Algorithm's doctrine lives, relative to the install root: the Constitution since 2026-11-06.
 *  8.1.0.0 was the last standalone `LIFEOS/ALGORITHM/v*.md` file; those files are history. Every reader of
 *  the live doctrine resolves it through this one constant. */
export const ALGORITHM_HOME = "LIFEOS/CONSTITUTION.md";

/** The section every Algorithm version has carried since 8.0.0.0; the run's definition of done lives under it. */
export const COMPLETION_HEADING = "## A run is complete when";
/** Fewest numbered completion criteria a real version has carried since 8.0.0.0 is above this. */
export const MIN_CRITERIA = 10;

/** Null when `content` is Algorithm doctrine; otherwise one plain sentence naming what is missing. */
export function doctrineRefusal(content: unknown): string | null {
  if (typeof content !== "string" || !content.trim()) return "the doctrine is empty";
  if (!/^# (The Algorithm \S+|The LifeOS Constitution)/m.test(content)) return 'the doctrine has no "# The Algorithm <version>" or "# The LifeOS Constitution" title';
  const at = content.search(new RegExp(`^${COMPLETION_HEADING}`, "m"));
  if (at < 0) return `the doctrine has no "${COMPLETION_HEADING}" section`;
  const section = content.slice(at).split(/\n## /)[0] ?? "";
  const criteria = (section.match(/^\d+\. /gm) ?? []).length;
  if (criteria < MIN_CRITERIA) {
    return `the "${COMPLETION_HEADING}" section has ${criteria} numbered criteria; real doctrine has at least ${MIN_CRITERIA}`;
  }
  return null;
}
