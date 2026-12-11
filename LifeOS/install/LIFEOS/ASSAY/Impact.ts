/**
 * @version 1.0.0.0
 * Impact.ts — Assay's one rule for whether a before-and-after change in a rate is real (Assay ISA F-impact).
 *
 * A rate (complaints per output, failures per exchange) moved between two windows. The move counts only when it is at
 * least the minimum detectable change: the smallest relative change a two-sided test at α 0.05 with power 0.8 could
 * tell from chance, given the counts. Anything smaller is `underpowered`. Errata's `impact`, and through it HillClimb
 * verify, call this; `LIFEOS/TOOLS/ChangeImpact.ts` takes `mdePct` from here (ISC-410, ISC-411).
 */

/**
 * Minimum detectable relative change, in percent, between two Poisson counts: z 1.96 + 0.84 = 2.8 times the standard
 * error of the log rate ratio, from the before count and the count the after window would expect at the before rate.
 * Infinity when the before window has no events, so a rise from zero is never "detectable" on one window's evidence.
 */
export function mdePct(beforeCount: number, beforeN: number, afterN: number): number {
  if (beforeCount <= 0 || beforeN <= 0 || afterN <= 0) return Infinity;
  const expectedAfter = beforeCount * afterN / beforeN;
  return Math.round(1000 * 2.8 * Math.sqrt(1 / beforeCount + 1 / expectedAfter)) / 10;
}

export interface RateWindow { events: number; n: number }
export type RateVerdict = "lower" | "higher" | "unchanged" | "underpowered" | "insufficient-data";
export interface RateChange { verdict: RateVerdict; change_pct: number | null; mde_pct: number }

/** Whether a rate really moved between two windows: lower or higher only past its detectable size. */
export function rateVerdict(before: RateWindow, after: RateWindow): RateChange {
  if (before.n <= 0 || after.n <= 0) return { verdict: "insufficient-data", change_pct: null, mde_pct: Infinity };
  const b = before.events / before.n, a = after.events / after.n;
  const mde = mdePct(before.events, before.n, after.n);
  if (b === 0) return { verdict: a === 0 ? "unchanged" : "underpowered", change_pct: null, mde_pct: mde };
  const change = Math.round(1000 * (a - b) / b) / 10;
  if (change === 0) return { verdict: "unchanged", change_pct: 0, mde_pct: mde };
  if (Math.abs(change) < mde) return { verdict: "underpowered", change_pct: change, mde_pct: mde };
  return { verdict: change < 0 ? "lower" : "higher", change_pct: change, mde_pct: mde };
}

// ── Paired arms (Replay ISA ISC-334) ──────────────────────────────────────────

export interface Arm { pass: number; n: number }
export type ProportionVerdict = "better" | "worse" | "unchanged" | "underpowered" | "insufficient-data";
export interface ProportionChange { verdict: ProportionVerdict; control_rate: number | null; treatment_rate: number | null; p_better: number | null; p_worse: number | null }

const lnFact = (() => { const t = [0]; return (n: number): number => { for (let i = t.length; i <= n; i++) t[i] = t[i - 1]! + Math.log(i); return t[n]!; }; })();
const lnChoose = (n: number, k: number): number => lnFact(n) - lnFact(k) - lnFact(n - k);

/** One-sided Fisher exact: the chance of at least `a` treatment passes when `a + c` passes fall at random across arms of sizes nT and nC. */
export function fisherAtLeast(a: number, nT: number, c: number, nC: number): number {
  const m = a + c, N = nT + nC;
  let p = 0;
  for (let x = a; x <= Math.min(m, nT); x++) p += Math.exp(lnChoose(nT, x) + lnChoose(nC, m - x) - lnChoose(N, m));
  return Math.min(1, p);
}

/** Whether a treatment arm passed more often than its control past chance: `better` or `worse` only at one-sided Fisher p under `alpha`. */
export function proportionVerdict(control: Arm, treatment: Arm, alpha = 0.05): ProportionChange {
  const ok = (a: Arm) => Number.isInteger(a.pass) && Number.isInteger(a.n) && a.n > 0 && a.pass >= 0 && a.pass <= a.n;
  if (!ok(control) || !ok(treatment)) return { verdict: "insufficient-data", control_rate: null, treatment_rate: null, p_better: null, p_worse: null };
  const cr = control.pass / control.n, tr = treatment.pass / treatment.n;
  const pBetter = fisherAtLeast(treatment.pass, treatment.n, control.pass, control.n);
  const pWorse = fisherAtLeast(control.pass, control.n, treatment.pass, treatment.n);
  const r = (x: number) => Math.round(x * 10000) / 10000;
  const verdict: ProportionVerdict = tr > cr && pBetter < alpha ? "better" : tr < cr && pWorse < alpha ? "worse" : tr === cr ? "unchanged" : "underpowered";
  return { verdict, control_rate: r(cr), treatment_rate: r(tr), p_better: r(pBetter), p_worse: r(pWorse) };
}
