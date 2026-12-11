// Repaint pacing for the backdrop's open-field labels (ThemeISA HALO-37). A page fills in stages (its shell,
// then its data, then a dial drawn from that data), and the labels must be placed against the last stage.

export interface Timers {
  set(fn: () => void, ms: number): number;
  clear(id: number): void;
  now(): number;
}

/**
 * Calls `fn` once things settle after a burst of changes, no sooner than `settleMs` after the first change and
 * no more often than every `gapMs`. A change while a call is pending joins that call, since `fn` reads the
 * page when it runs; a change inside the gap is held for the next call, never dropped.
 */
export function heldRepaint(fn: () => void, settleMs: number, gapMs: number, t: Timers): { change(): void; cancel(): void } {
  let pending = 0, last = -Infinity;
  return {
    change() {
      if (pending) return;
      pending = t.set(() => { pending = 0; last = t.now(); fn(); }, Math.max(settleMs, last + gapMs - t.now()));
    },
    cancel() { if (pending) t.clear(pending); pending = 0; },
  };
}
