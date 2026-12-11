/**
 * Agreement.ts — inter-labeler agreement for Errata's gold sets: Cohen's kappa for two labelers and the
 * 2-of-N majority label. Pure, no I/O.
 *
 * Moved here from the retired LIFEOS/ROUTER/LaneConsensus.ts on 2026-11-10 when the learned router was cut; Eval.ts and
 * CalibrateAct.ts were its only live consumers.
 */

/** Cohen's kappa for two labelers over their shared ids. */
export function kappa(a: Map<string, string>, b: Map<string, string>): { agree: number; n: number; kappa: number } {
  const ids = [...a.keys()].filter(id => b.has(id));
  const n = ids.length; const agree = ids.filter(id => a.get(id) === b.get(id)).length;
  const cats = new Set([...ids.map(id => a.get(id)!), ...ids.map(id => b.get(id)!)]);
  let pe = 0; for (const c of cats) pe += (ids.filter(id => a.get(id) === c).length / n) * (ids.filter(id => b.get(id) === c).length / n);
  const po = agree / n;
  return { agree, n, kappa: pe === 1 ? 1 : (po - pe) / (1 - pe) };
}

/** The label at least two sets agree on, per id of the first set; null when no label has two votes (contested). */
export function majority(sets: Map<string, string>[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const id of sets[0].keys()) {
    const votes = sets.map(s => s.get(id)).filter((v): v is string => !!v);
    const count = new Map<string, number>(); for (const v of votes) count.set(v, (count.get(v) ?? 0) + 1);
    const [top, k] = [...count.entries()].sort((x, y) => y[1] - x[1])[0] ?? [null, 0];
    out.set(id, k >= 2 ? top : null);
  }
  return out;
}
