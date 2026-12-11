// What the income-by-month strip reads out. The bar scale is floored at 1 so an empty run never divides by zero, but that floor
// is a drawing detail: a run of $0 months has a best month of $0, never $1.

export interface IncomeStats {
  avg: number;
  /** The highest month's income, for the "best" readout. */
  best: number;
  /** The divisor the bars are scaled by: the best month, never below 1. */
  scale: number;
  /** True when no month booked anything. */
  empty: boolean;
}

export function incomeStats(incomes: readonly number[]): IncomeStats {
  const best = Math.max(0, ...incomes);
  const avg = incomes.length === 0 ? 0 : incomes.reduce((s, v) => s + v, 0) / incomes.length;
  return { avg, best, scale: Math.max(1, best), empty: best === 0 };
}
