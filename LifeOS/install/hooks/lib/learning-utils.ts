/**
 * @version 1.0.2.4
 * Shared Learning Utilities
 *
 * Categorization logic for learnings across the hook system.
 * Used by: SatisfactionCapture, WorkCompletionLearning, LIFEOS/TOOLS/SessionHarvester (public issue #2725, @drpaulobernardy)
 */

import { createHash } from 'node:crypto';
import { getPSTDate } from './time';

/**
 * Stable filename for a work-completion learning (public PR #2368, @0ut5ider).
 *
 * The name is keyed on the session's START instant and identity, never the end-of-session
 * clock: a resumed session that ends again maps to the same file instead of being written
 * twice, and two same-title sessions ending in the same minute no longer collide.
 *
 * Shape: <principal-tz start date>_<first 16 hex of sha256(session_id \0 slug)>_work_<slug, 30 chars>.md
 *
 * @param meta   - carries session_id
 * @param slug   - the work-directory slug (or title) naming the run
 * @param origin - the session's start instant (created_at, else "now")
 */
export function learningFilename(meta: { session_id?: string }, slug: string, origin: Date): string {
  const hash = createHash('sha256')
    .update(`${meta.session_id ?? ''}\0${slug}`)
    .digest('hex')
    .slice(0, 16);
  const slugPart = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 30);
  return `${getPSTDate(origin)}_${hash}_work_${slugPart}.md`;
}

/**
 * Categorize learning as SYSTEM (tooling/infrastructure) or ALGORITHM (task execution)
 *
 * SYSTEM = hook failures, tooling issues, infrastructure problems, system errors
 * ALGORITHM = task execution issues, approach errors, method improvements
 *
 * Check ALGORITHM first because user feedback about task execution is more valuable.
 * Default to ALGORITHM since most learnings are about task quality, not infrastructure.
 *
 * @param content - The main content to analyze
 * @param comment - Optional user comment to include in analysis
 */
export function getLearningCategory(content: string, comment?: string): 'SYSTEM' | 'ALGORITHM' {
  const text = `${content} ${comment || ''}`.toLowerCase();

  // ALGORITHM indicators - task execution/approach issues (check first)
  const algorithmIndicators = [
    /over.?engineer/,
    /wrong approach/,
    /should have asked/,
    /didn't follow/,
    /missed the point/,
    /too complex/,
    /didn't understand/,
    /wrong direction/,
    /not what i wanted/,
    /approach|method|strategy|reasoning/
  ];

  // SYSTEM indicators - tooling/infrastructure issues
  const systemIndicators = [
    /hook|crash|broken/,
    /tool|config|deploy|path/,
    /import|module|file.*not.*found/,
    /typescript|javascript|npm|bun/
  ];

  // Check ALGORITHM first (user feedback about approach is valuable)
  for (const pattern of algorithmIndicators) {
    if (pattern.test(text)) return 'ALGORITHM';
  }

  for (const pattern of systemIndicators) {
    if (pattern.test(text)) return 'SYSTEM';
  }

  // Default: learnings reflect task quality → ALGORITHM
  return 'ALGORITHM';
}

/**
 * Determine if a response represents a learning moment
 */
export function isLearningCapture(text: string, summary?: string, analysis?: string): boolean {
  const learningIndicators = [
    /problem|issue|bug|error|failed|broken/i,
    /fixed|solved|resolved|discovered|realized|learned/i,
    /troubleshoot|debug|investigate|root cause/i,
    /lesson|takeaway|now we know|next time/i,
  ];

  const checkText = `${summary || ''} ${analysis || ''} ${text}`;

  let indicatorCount = 0;
  for (const pattern of learningIndicators) {
    if (pattern.test(checkText)) {
      indicatorCount++;
    }
  }

  // If 2+ learning indicators, consider it a learning
  return indicatorCount >= 2;
}
