// Packs cards into columns of near-equal height (Pulse ISA F44, ISC-1082, the /watcher area cards). Longest card first
// into the shortest column, then each column keeps the cards' original order and the columns sit in the order of their
// first card, so the reading order stays close to the data's. Pure, so tests/glow-watcher.test.tsx pins it.

export function packColumns<T>(items: T[], n: number, weight: (t: T) => number): T[][] {
  const cols = Math.max(1, Math.floor(n));
  const bins: { at: number[]; h: number }[] = Array.from({ length: cols }, () => ({ at: [], h: 0 }));
  const order = items.map((t, i) => ({ i, w: weight(t) })).sort((a, b) => b.w - a.w || a.i - b.i);
  for (const { i, w } of order) {
    const bin = bins.reduce((m, b) => (b.h < m.h ? b : m), bins[0]!);
    bin.at.push(i);
    bin.h += w;
  }
  return bins
    .filter((b) => b.at.length > 0)
    .map((b) => b.at.sort((x, y) => x - y))
    .sort((a, b) => a[0]! - b[0]!)
    .map((ix) => ix.map((i) => items[i]!));
}
