#!/usr/bin/env bun
/**
 * Stats — the statistical layer for eval results.
 *
 * Implements Anthropic's "A Statistical Approach to Model Evaluations"
 * (anthropic.com/research/statistical-approach-to-model-evals, Nov 2024):
 *   1. Report SEM + 95% CI with every eval score, never a bare mean.
 *   2. Use PAIRED differences when comparing two configurations on the same
 *      cases — question-difficulty variance cancels, so smaller real effects
 *      become detectable.
 *   3. Reduce within-question variance by resampling (trials) and feeding
 *      question-level AVERAGES into the CLT — which is what EvalRunner's
 *      per-case mean over trials already produces.
 *   4. Cluster standard errors when cases are not independent (share a source
 *      document/scenario) — naive SEs can be 3x too small.
 *   5. Power analysis to size a suite before trusting a null result.
 *
 * Pure functions, zero dependencies, zero model calls.
 */

export interface Summary {
  n: number;
  mean: number;
  sem: number;
  ci95_lo: number;
  ci95_hi: number;
}

export interface PairedResult {
  n: number;
  mean_diff: number; // mean(b - a): positive = B better
  sem: number;
  ci95_lo: number;
  ci95_hi: number;
  significant: boolean; // 95% CI excludes 0
  correlation: number; // Pearson r between arms (sanity: frontier models correlate 0.3-0.7)
}

const Z95 = 1.959964;

export function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((s, x) => s + x, 0) / xs.length;
}

function sampleVariance(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1);
}

/** Standard error of the mean. 0 when n < 2 (report, don't crash, on tiny suites). */
export function sem(xs: number[]): number {
  return xs.length < 2 ? 0 : Math.sqrt(sampleVariance(xs) / xs.length);
}

/** Mean with SEM and the 95% confidence interval, clamped to [0,1] for scores. */
export function summarize(xs: number[], clamp01 = true): Summary {
  const m = mean(xs);
  const se = sem(xs);
  let lo = m - Z95 * se;
  let hi = m + Z95 * se;
  if (clamp01) {
    lo = Math.max(0, lo);
    hi = Math.min(1, hi);
  }
  return { n: xs.length, mean: m, sem: se, ci95_lo: lo, ci95_hi: hi };
}

/**
 * Paired-difference comparison of two arms over the SAME cases, index-aligned.
 * The sanctioned way to compare prompts/models/configs (Anthropic rec #4) —
 * two-sample comparisons throw away the pairing and need far more cases.
 */
export function pairedDiff(a: number[], b: number[]): PairedResult {
  if (a.length !== b.length) throw new Error(`pairedDiff: arms differ in length (${a.length} vs ${b.length}) — pair per-case scores, index-aligned`);
  const diffs = b.map((x, i) => x - a[i]);
  const md = mean(diffs);
  const se = sem(diffs);
  const lo = md - Z95 * se;
  const hi = md + Z95 * se;
  const ma = mean(a);
  const mb = mean(b);
  const cov = a.length < 2 ? 0 : a.reduce((s, x, i) => s + (x - ma) * (b[i] - mb), 0) / (a.length - 1);
  const denom = Math.sqrt(sampleVariance(a) * sampleVariance(b));
  return {
    n: a.length,
    mean_diff: md,
    sem: se,
    ci95_lo: lo,
    ci95_hi: hi,
    significant: a.length >= 2 && (lo > 0 || hi < 0),
    correlation: denom === 0 ? 0 : cov / denom,
  };
}

/**
 * Cluster-robust SEM (Anthropic rec #2): when several cases derive from the
 * same source (a shared document, scenario, or seed), their errors correlate
 * and the naive SEM understates uncertainty. Pass a parallel array of cluster
 * keys; independent cases just use their own index.
 */
export function clusteredSem(xs: number[], clusters: (string | number)[]): number {
  if (xs.length !== clusters.length) throw new Error('clusteredSem: values and clusters must align');
  if (xs.length < 2) return 0;
  const m = mean(xs);
  const byCluster = new Map<string | number, number>();
  for (let i = 0; i < xs.length; i++) {
    byCluster.set(clusters[i], (byCluster.get(clusters[i]) ?? 0) + (xs[i] - m));
  }
  const g = byCluster.size;
  if (g < 2) return sem(xs);
  const sumSq = [...byCluster.values()].reduce((s, v) => s + v * v, 0);
  // Cluster-robust variance of the mean with small-sample correction g/(g-1).
  return Math.sqrt((sumSq / (xs.length * xs.length)) * (g / (g - 1)));
}

/**
 * Paired power analysis (Anthropic rec #5): cases needed to detect a mean
 * paired difference `delta` given the sd of paired differences, at 5% alpha
 * and 80% power. Rule of thumb before trusting "no significant difference".
 */
export function pairedPowerN(delta: number, sdDiff: number, power = 0.8): number {
  if (delta <= 0 || sdDiff <= 0) throw new Error('pairedPowerN: delta and sdDiff must be > 0');
  const zBeta = power === 0.8 ? 0.8416 : power === 0.9 ? 1.2816 : 0.8416;
  return Math.ceil(((Z95 + zBeta) * sdDiff / delta) ** 2);
}

// ---- self-test ----------------------------------------------------------------
/**
 * Interval score (Gneiting & Raftery 2007) for a central (1 - alpha) prediction interval [lo, hi] and the truth y:
 * width plus 2/alpha times how far the truth falls outside. Proper: in expectation it is lowest when lo and hi are the
 * true alpha/2 and 1 - alpha/2 quantiles. Lower is better; 0 is a zero-width interval on the truth.
 */
export function intervalScore(lo: number, hi: number, y: number, alpha = 0.2): number {
  if (!(alpha > 0 && alpha < 1)) throw new Error(`intervalScore: alpha must be in (0,1), got ${alpha}`);
  if (![lo, hi, y].every(Number.isFinite)) throw new Error("intervalScore: lo, hi and y must be finite");
  const [a, b] = lo <= hi ? [lo, hi] : [hi, lo];
  return (b - a) + (2 / alpha) * Math.max(0, a - y) + (2 / alpha) * Math.max(0, y - b);
}

/** Two-reader capture–recapture: how many defects an artifact likely has, from what two independent readers found. */
export interface CaptureRecapture { found: number; estimate: number; missed: number; lincolnPetersen: number | null; se: number }

/**
 * Capture–recapture for two readers of one artifact (Lincoln 1930, Petersen 1896; applied to software inspection by
 * Eick et al., ICSE 1992). n1 and n2 are the findings each reader raised, shared the ones both raised. The estimate is
 * Chapman's (1951) bias-corrected form, defined even when the readers share nothing; Lincoln–Petersen is given when
 * shared > 0. It assumes independent readers and equally findable defects: correlated readers (two models from one
 * lab) and hard-to-find defects both push it low, so `missed` is a floor, never a count.
 */
export function captureRecapture(n1: number, n2: number, shared: number): CaptureRecapture {
  if (![n1, n2, shared].every((x) => Number.isInteger(x) && x >= 0)) throw new Error("captureRecapture: counts must be non-negative integers");
  if (shared > Math.min(n1, n2)) throw new Error(`captureRecapture: shared (${shared}) exceeds a reader's count (${n1}, ${n2})`);
  const found = n1 + n2 - shared;
  const estimate = ((n1 + 1) * (n2 + 1)) / (shared + 1) - 1;
  const variance = ((n1 + 1) * (n2 + 1) * (n1 - shared) * (n2 - shared)) / ((shared + 1) ** 2 * (shared + 2));
  return { found, estimate, missed: Math.max(0, estimate - found), lincolnPetersen: shared > 0 ? (n1 * n2) / shared : null, se: Math.sqrt(variance) };
}

/** Average ranks, ties sharing the mean of the ranks they span (1-based). */
function ranks(xs: number[]): number[] {
  const order = xs.map((x, i) => [x, i] as const).sort((p, q) => p[0] - q[0]);
  const r = new Array<number>(xs.length);
  for (let i = 0; i < order.length; ) {
    let j = i; while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    for (let k = i; k <= j; k++) r[order[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}

/** Spearman rank correlation of two aligned series (Pearson on average ranks); NaN when either series is constant. */
export function spearman(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error(`spearman: series differ in length (${a.length} vs ${b.length})`);
  if (a.length < 2) return NaN;
  const ra = ranks(a), rb = ranks(b), ma = mean(ra), mb = mean(rb);
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < ra.length; i++) { num += (ra[i] - ma) * (rb[i] - mb); da += (ra[i] - ma) ** 2; db += (rb[i] - mb) ** 2; }
  return da === 0 || db === 0 ? NaN : num / Math.sqrt(da * db);
}

// ── Item-response scale (Rasch, one parameter) ────────────────────────────────────────────────────────────────────
// A bench whose items are right-or-wrong puts every respondent and every item on one logit scale: P(right) =
// σ(ability − difficulty). Unlike a raw percentage it has no ceiling, and two item releases that share anchor items
// link onto the same scale, so a score next year reads like a score today. Fitted by penalised joint maximum
// likelihood (a N(0, prior²) prior on every parameter keeps perfect and zero scores finite), item mean fixed at 0.

export interface RaschParam { value: number; se: number }
export interface RaschFit { abilities: RaschParam[]; difficulties: RaschParam[]; iterations: number; converged: boolean }

/**
 * Fits the Rasch model to `x[person][item]` ∈ {0, 1, null} (null = not answered, left out of the likelihood).
 * Returns abilities and difficulties on one logit scale with standard errors from the observed information.
 */
export function raschFit(x: (0 | 1 | null)[][], o: { prior?: number; maxIter?: number; tol?: number } = {}): RaschFit {
  const P = x.length, I = P ? x[0].length : 0;
  if (P < 2 || I < 2) throw new Error(`raschFit: needs at least 2 persons and 2 items (got ${P}×${I})`);
  for (const row of x) if (row.length !== I) throw new Error('raschFit: every person needs the same number of items');
  const prior = o.prior ?? 2, maxIter = o.maxIter ?? 500, tol = o.tol ?? 1e-6, pen = 1 / (prior * prior);
  const sig = (z: number) => 1 / (1 + Math.exp(-z));
  const th = new Array(P).fill(0), b = new Array(I).fill(0);
  let iter = 0, converged = false;
  for (; iter < maxIter; iter++) {
    let maxStep = 0;
    for (let p = 0; p < P; p++) {
      let g = -th[p] * pen, h = pen;
      for (let i = 0; i < I; i++) { const v = x[p][i]; if (v === null) continue; const q = sig(th[p] - b[i]); g += v - q; h += q * (1 - q); }
      const step = Math.max(-1, Math.min(1, g / h)); th[p] += step; maxStep = Math.max(maxStep, Math.abs(step));
    }
    for (let i = 0; i < I; i++) {
      let g = -b[i] * pen, h = pen;
      for (let p = 0; p < P; p++) { const v = x[p][i]; if (v === null) continue; const q = sig(th[p] - b[i]); g -= v - q; h += q * (1 - q); }
      const step = Math.max(-1, Math.min(1, g / h)); b[i] += step; maxStep = Math.max(maxStep, Math.abs(step));
    }
    const mb = mean(b);
    for (let i = 0; i < I; i++) b[i] -= mb;
    for (let p = 0; p < P; p++) th[p] -= mb;
    if (maxStep < tol) { converged = true; break; }
  }
  const info = (isPerson: boolean, k: number) => {
    let h = pen;
    if (isPerson) for (let i = 0; i < I; i++) { if (x[k][i] === null) continue; const q = sig(th[k] - b[i]); h += q * (1 - q); }
    else for (let p = 0; p < P; p++) { if (x[p][k] === null) continue; const q = sig(th[p] - b[k]); h += q * (1 - q); }
    return 1 / Math.sqrt(h);
  };
  return { abilities: th.map((v, p) => ({ value: v, se: info(true, p) })), difficulties: b.map((v, i) => ({ value: v, se: info(false, i) })), iterations: iter + 1, converged };
}

/**
 * Mean-mean linking: the shift that puts a new release's scale onto the old one, from the anchor items both share.
 * Add the returned shift to every new ability and difficulty.
 */
export function raschLink(anchorOld: number[], anchorNew: number[]): number {
  if (anchorOld.length !== anchorNew.length || anchorOld.length === 0) throw new Error('raschLink: anchors must be non-empty and aligned');
  return mean(anchorOld.map((v, i) => v - anchorNew[i]));
}

/** A seeded uniform in [0, 1) (mulberry32), so simulations repeat exactly. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * How well the Rasch fit recovers known parameters at a given size: draws abilities and difficulties from N(0, spread²),
 * simulates responses, fits, and returns the mean Spearman between true and fitted values over `reps` draws.
 * Tells a bench whether its lane count can support an item-response headline before it claims one.
 */
export function raschRecovery(o: { persons: number; items: number; reps?: number; seed?: number; spread?: number }): { difficulty: number; ability: number } {
  const reps = o.reps ?? 50, spread = o.spread ?? 1.5, rnd = seededRandom(o.seed ?? 1);
  const normal = () => { const u = Math.max(rnd(), 1e-12), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  let d = 0, a = 0, n = 0;
  for (let r = 0; r < reps; r++) {
    const th = Array.from({ length: o.persons }, () => normal() * spread), b = Array.from({ length: o.items }, () => normal() * spread);
    const x = th.map((t) => b.map((bi) => (rnd() < 1 / (1 + Math.exp(-(t - bi))) ? 1 : 0) as 0 | 1));
    const fit = raschFit(x);
    const sd = spearman(b, fit.difficulties.map((p) => p.value)), sa = spearman(th, fit.abilities.map((p) => p.value));
    if (Number.isFinite(sd) && Number.isFinite(sa)) { d += sd; a += sa; n++; }
  }
  return { difficulty: d / n, ability: a / n };
}

if (import.meta.main) {
  let pass = 0;
  const total = 6;
  const s = summarize([0.8, 0.9, 1.0, 0.7, 0.6]);
  if (Math.abs(s.mean - 0.8) < 1e-9 && s.sem > 0.07 && s.sem < 0.071) pass++;
  console.log(`summarize: mean=${s.mean.toFixed(3)} sem=${s.sem.toFixed(4)} CI[${s.ci95_lo.toFixed(3)},${s.ci95_hi.toFixed(3)}]`);
  const p = pairedDiff([0.5, 0.6, 0.7, 0.5], [0.7, 0.8, 0.9, 0.7]);
  if (Math.abs(p.mean_diff - 0.2) < 1e-9 && p.significant) pass++;
  console.log(`pairedDiff clear-win: diff=${p.mean_diff.toFixed(3)} significant=${p.significant}`);
  const tie = pairedDiff([0.5, 0.9, 0.4, 0.8], [0.6, 0.7, 0.5, 0.7]);
  if (!tie.significant) pass++;
  console.log(`pairedDiff noisy-tie: diff=${tie.mean_diff.toFixed(3)} significant=${tie.significant}`);
  const cs = clusteredSem([1, 1, 0, 0], ['a', 'a', 'b', 'b']);
  const ns = sem([1, 1, 0, 0]);
  if (cs > ns) pass++;
  console.log(`clusteredSem ${cs.toFixed(4)} > naive ${ns.toFixed(4)} on clustered data`);
  const n = pairedPowerN(0.1, 0.2);
  if (n >= 30 && n <= 35) pass++;
  console.log(`pairedPowerN(delta=0.1, sd=0.2) = ${n} cases`);
  const empty = summarize([]);
  if (empty.n === 0 && empty.mean === 0 && empty.sem === 0) pass++;
  console.log(`empty input safe: ${JSON.stringify(empty)}`);
  console.log(`\n${pass}/${total} stats self-tests passed`);
  process.exit(pass === total ? 0 : 1);
}
