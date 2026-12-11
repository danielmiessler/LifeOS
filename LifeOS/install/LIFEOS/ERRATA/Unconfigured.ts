/**
 * Unconfigured.ts — whether a stage error means "this judgment caller is not set up here".
 *
 * Shared by Errata.ts (daily, weekly) and Act.ts (dailyV4), which cannot import each other without a cycle.
 *
 * A judgment caller with no row in the Glance registry is an install that has not set that caller up (a fresh install
 * ships only the defaults row, and Setup/Glance.md says an empty registry is the right state). That is "not configured",
 * which a stage reports as skipped, never as a failure (public issues #2543 @IvanLeontev-stack, #2462 @DolphusCY,
 * #2862 @pana-ce). Only the registry-row-missing invariant counts; a row that exists but is malformed still fails loudly.
 */
export function isUnconfiguredCaller(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\berrata-[a-z]+ caller missing\b/.test(message);
}
