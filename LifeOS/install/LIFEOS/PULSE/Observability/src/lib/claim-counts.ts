import type { AlgorithmState } from "@/types/algorithm";

/** Criterion counts with a legacy fallback: rows written before the progress
 *  normalization can carry 0/0 while their criteria[] are fully populated. */
export function claimCounts(s: AlgorithmState): { done: number; total: number } {
  if ((s.progress?.total ?? 0) > 0) return s.progress;
  const claims = s.criteria?.filter((c) => c.type !== "anti-criterion") ?? [];
  return { done: claims.filter((c) => c.status === "completed").length, total: claims.length };
}
