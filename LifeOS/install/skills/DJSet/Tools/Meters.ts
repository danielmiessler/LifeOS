/**
 * Meters.ts — reads the mixer's level meters straight off the pixels and checks them against the audio. No model.
 *
 * Two tests, both physical:
 *   sync     — does the master meter rise and fall with the sound? A video whose sound was laid over other footage fails.
 *   channels — when a second track is heard arriving, are two channel meters lit? A pre-recorded mix played from one
 *              deck lights one channel while two tracks are heard. (DJM-style channel meters read before the fader,
 *              so a deck that is playing shows level even with its fader down.)
 * A model supplies only where the meters are (boxes on one still frame); everything after is arithmetic.
 */

export type Box = { label: string; x: number; y: number; w: number; h: number }; // pixels in the source frame
export type MeterTrace = { label: string; lit: number[] };
export type SyncReading = { r: number; lagSecs: number; nullMean: number; nullMax: number; z: number; verdict: "in_sync" | "out_of_sync" | "cannot_tell"; secs: number; pulse: number; readable: boolean };

/** Minimum source-pixel height needed to distinguish individual meter LED steps. */
export const MIN_METER_HEIGHT = 48;

/**
 * How strongly a trace pulses at a beat rate: the highest autocorrelation of the raw trace over lags of 0.3 to 1.0 s
 * (60 to 200 BPM). A meter in a working mixer bounces with every kick; a box on panel graphics or a stray light does not.
 */
export function pulse(trace: number[], rate: number): number {
  const n = trace.length;
  if (n < rate * 30) return 0;
  const m = trace.reduce((a, x) => a + x, 0) / n;
  const d = trace.map((x) => x - m);
  const v = d.reduce((a, x) => a + x * x, 0);
  if (!v) return 0;
  let best = 0;
  for (let lag = Math.max(1, Math.round(0.3 * rate)); lag <= Math.round(1.0 * rate); lag++) {
    let s = 0; for (let i = 0; i + lag < n; i++) s += d[i] * d[i + lag];
    best = Math.max(best, s / v);
  }
  return +best.toFixed(3);
}
export const MIN_PULSE = 0.15;
export const readableBox = (b: { h: number }) => b.h >= MIN_METER_HEIGHT;
export type ChannelReading = { t: number; active: string[] };

/** Lit LED pixels in one RGB frame: green, amber and red segments; skin and grey panel do not count. */
export function litPixels(rgb: Uint8Array, from: number, to: number): number {
  let lit = 0;
  for (let i = from; i + 2 < to; i += 3) {
    const r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
    if (g > 110 && g > r + 25 && g > b + 25) lit++;                 // green
    else if (r > 200 && g > 90 && b < 70 && r > g + 40) lit++;      // amber / orange
    else if (r > 190 && g < 80 && b < 80) lit++;                    // red
  }
  return lit;
}

export function smooth(x: number[], k: number): number[] {
  const out = new Array(x.length);
  let s = 0, n = 0, lo = 0, hi = -1;
  for (let i = 0; i < x.length; i++) {
    while (hi < Math.min(x.length - 1, i + k)) { hi++; s += x[hi]; n++; }
    while (lo < i - k) { s -= x[lo]; n--; lo++; }
    out[i] = s / n;
  }
  return out;
}

export function corr(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 10) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let sab = 0, sa = 0, sb = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; sa += x * x; sb += y * y; }
  return sa && sb ? sab / Math.sqrt(sa * sb) : 0;
}

const lagged = (m: number[], e: number[], lag: number) => (lag >= 0 ? corr(m.slice(lag), e) : corr(m, e.slice(-lag)));

/**
 * Master meter against the audio envelope, both sampled at `rate` per second. The best correlation within ±4 s of lag
 * is compared with the same search against the audio shifted by 17 to 131 s (primes, so a shift rarely lands on a whole number of phrases), which keeps the
 * music's own statistics and breaks only the alignment. `out_of_sync` needs a meter that visibly moves and an aligned
 * reading no better than chance.
 */
export function syncTest(meter: number[], envelope: number[], rate: number, boxReadable = true): SyncReading {
  const n = Math.min(meter.length, envelope.length), secs = n / rate;
  const m = smooth(meter.slice(0, n), Math.round(rate / 2)), e = smooth(envelope.slice(0, n), Math.round(rate / 2));
  const maxLag = Math.round(4 * rate);
  const best = (env: number[]) => { let b = -1, at = 0; for (let lag = -maxLag; lag <= maxLag; lag++) { const c = lagged(m, env, lag); if (c > b) { b = c; at = lag; } } return { b, at }; };
  const { b: r, at } = best(e);
  const shifts = [17, 23, 37, 53, 71, 89, 107, 131].map((s) => Math.round(s * rate)).filter((s) => n - s > 60 * rate);
  const nulls = shifts.map((s) => best([...e.slice(s), ...e.slice(0, s)]).b);
  const nullMean = nulls.length ? nulls.reduce((a, x) => a + x, 0) / nulls.length : 0;
  const sd = nulls.length > 1 ? Math.sqrt(nulls.reduce((a, x) => a + (x - nullMean) ** 2, 0) / (nulls.length - 1)) : 0;
  const nullMax = nulls.length ? Math.max(...nulls) : 0;
  const z = sd > 0 ? (r - nullMean) / sd : 0;
  const moves = (() => { const s = [...meter].sort((a, b) => a - b); return s.length > 10 && s[Math.floor(s.length * 0.9)] - s[Math.floor(s.length * 0.1)] >= 8; })();
  const p = pulse(meter.slice(0, n), rate);
  const readable = boxReadable && p >= MIN_PULSE;
  let verdict: SyncReading["verdict"] = "cannot_tell";
  // Out of sync is an accusation, so it needs a meter that is big enough to read and visibly pulsing with a beat.
  if (nulls.length >= 3 && secs >= 120) {
    // A best lag pinned at the edge of the search is an alignment found by stretching, never one the footage shows.
    if (r >= 0.12 && z >= 3 && Math.abs(at) < maxLag) verdict = "in_sync";
    else if (moves && readable && z < 1) verdict = "out_of_sync";
  }
  return { r: +r.toFixed(3), lagSecs: +(at / rate).toFixed(2), nullMean: +nullMean.toFixed(3), nullMax: +nullMax.toFixed(3), z: +z.toFixed(1), verdict, secs: Math.round(secs), pulse: p, readable };
}

/** Which channel meters are lit around each time: mean lit over ±1 s above a fifth of that channel's own loud level. */
export function channelsAt(traces: MeterTrace[], times: number[], rate: number): ChannelReading[] {
  const loud = traces.map((t) => { const s = [...t.lit].sort((a, b) => a - b); return s[Math.floor(s.length * 0.95)] ?? 0; });
  return times.map((t) => {
    const i0 = Math.max(0, Math.round((t - 1) * rate)), i1 = Math.round((t + 1) * rate);
    const active = traces.filter((tr, k) => {
      if (loud[k] < 12) return false;
      const seg = tr.lit.slice(i0, i1 + 1);
      return seg.length > 0 && seg.reduce((a, x) => a + x, 0) / seg.length > loud[k] / 5;
    }).map((tr) => tr.label);
    return { t, active };
  });
}

/** Pixel boxes from model boxes (0–1000, [ymin, xmin, ymax, xmax]), grown by a quarter so a loose box still holds the LEDs. */
export function toPixelBox(label: string, b: number[], width: number, height: number): Box | null {
  if (b.length !== 4 || b.some((v) => !Number.isFinite(v))) return null;
  const [y0, x0, y1, x1] = b.map((v) => Math.min(1000, Math.max(0, v)));
  if (y1 <= y0 || x1 <= x0) return null;
  const gx = (x1 - x0) * 0.125, gy = (y1 - y0) * 0.125;
  const x = Math.max(0, Math.floor(((x0 - gx) / 1000) * width)), y = Math.max(0, Math.floor(((y0 - gy) / 1000) * height));
  const w = Math.min(width - x, Math.ceil(((x1 - x0 + 2 * gx) / 1000) * width)), h = Math.min(height - y, Math.ceil(((y1 - y0 + 2 * gy) / 1000) * height));
  return w >= 2 && h >= 6 ? { label, x, y, w, h } : null;
}
