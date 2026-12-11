/**
 * One lock for everything that read-modify-writes the proposal queue or the files a proposal lands in:
 * a human decision (memory-proposals.resolve), markProposal, the reviewer's auto-apply, and
 * `ProposalGC --apply`. Without it a decision landing between ProposalGC's read and its rename was
 * overwritten, and a row appended between markProposal's read and its rename was dropped
 * (public issue #2501, @drpaulobernardy).
 *
 * The lock file is `<queuePath>.lock`, taken through the shared Boundary.withLock. It is re-entrant
 * inside one process: resolve() holds it and calls applyProposalEdit()/markProposal(), which ask for the
 * same lock and ride on the outer hold instead of waiting on themselves.
 */

import { withLock } from "./Boundary";

const held = new Map<string, number>();

export function withProposalQueueLock<T>(queuePath: string, fn: () => T, opts: { timeoutMs?: number } = {}): T {
  const lockPath = `${queuePath}.lock`;
  const depth = held.get(lockPath) ?? 0;
  if (depth > 0) {
    held.set(lockPath, depth + 1);
    try { return fn(); } finally { held.set(lockPath, depth); }
  }
  return withLock(lockPath, () => {
    held.set(lockPath, 1);
    try { return fn(); } finally { held.delete(lockPath); }
  }, { timeoutMs: opts.timeoutMs ?? 10_000 });
}
