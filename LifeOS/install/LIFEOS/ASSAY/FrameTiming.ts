/**
 * FrameTiming — the code-tier timing check for video suites (Assay ISA F-motion, ISC-470): does the clip play at an even
 * speed, read from the frames themselves? Two defects a judge watching frames misses or reads as style:
 *
 *   - held pictures: the same picture shown for longer than MAX_HOLD_S, or fewer than MIN_DISTINCT_PER_S distinct pictures
 *     a second (a clip reduced to a low rate and held, "stepped" timing);
 *   - a wandering speed: a clip played at one speed repeats frames on a fixed cadence (a 25 fps source shown at 30 repeats
 *     every 6th frame, 24 fps every 5th) or not at all. When the repeats come at irregular intervals, the playback speed is
 *     changing under the picture: slowing (frames repeat close together) and lurching (none repeat).
 *
 * It measures repeats, never the size of the motion, so an animal's own gait rhythm (strides that speed up and slow down
 * every step) cannot trip it: magnitude-based measures (frame-change periodicity, step-to-step change ratios, spectral
 * peaks) score a good clip of a walking animal as high as a pulsing control. Its limit, stated: a speed change
 * baked into the motion itself, rendered with no repeated frames, shows no repeats and passes here; a clip we render from
 * joint data is checked for that on the joint data, before render.
 */
import { execFileSync } from 'node:child_process';
import { invariant } from '../TOOLS/Invariant.ts';
import { probeClip } from './MotionJudge.ts';
import type { AssertResult } from '../../skills/Assay/Tools/Assertions.ts';

/** Frames are compared at this size, in grey: big enough to see a limb move, small enough to read a clip in a second. */
export const COMPARE_W = 96;
export const COMPARE_H = 72;
/** A repeated frame's difference from the one before is encoder noise: 0.002-0.42 (0-255 grey, mean squared) measured on dev and synthetic clips. Never more than this. */
export const REPEAT_MSE = 1;
/**
 * A repeat is a dip: a frame (or a run of frames) whose change is tiny beside the motion on both sides. Encoder noise on a
 * repeat scales with the picture's detail, so no fixed level separates it from slow motion; its context does. A candidate
 * is under REPEAT_REL of the largest change in the REPEAT_WINDOW frames before it and of the largest after; a run of
 * candidates counts as repeats only when the change just before the run and just after it are each more than DIP_RATIO
 * times the run's largest change. A pose settling gradually into rest before a cut should stay distinct
 * from a cadence of near-identical frames interleaved with clear changes.
 */
export const REPEAT_REL = 0.1;
export const REPEAT_WINDOW = 8;
export const DIP_RATIO = 10;
/** The longest one picture may stay on screen. A 25 fps source shown at 30 holds one for 67 ms; a held animation pose is a defect past this. */
export const MAX_HOLD_S = 0.1;
/** Fewer distinct pictures a second than this reads as stepped timing whatever the poses (the realism rubric's own bar). */
export const MIN_DISTINCT_PER_S = 15;
/** Repeat intervals spread wider than this (their coefficient of variation) mean the speed wanders. */
export const MAX_CADENCE_CV = 0.5;
/** Fewer repeat intervals than this cannot show a cadence, so the cadence test is not applied. */
export const MIN_INTERVALS = 8;

export interface FrameTiming {
  frames: number;
  fps: number;
  repeats: number;
  distinctPerS: number;
  longestHoldS: number;
  /** The gaps between repeats. period: the fixed period of a pulldown (every gap a whole multiple of it), else null. */
  cadence: { intervals: number; median: number; cv: number; period: number | null } | null;
  held: boolean;
  wandering: boolean;
}

/** Mean squared difference between each frame and the next, in grey at COMPARE_W x COMPARE_H. Throws when ffmpeg cannot read the clip. */
export function frameChanges(file: string): number[] {
  const size = COMPARE_W * COMPARE_H;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-an', '-vf', `scale=${COMPARE_W}:${COMPARE_H}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
  const n = Math.floor(buf.length / size);
  if (n < 2) throw new Error(`${file}: fewer than two frames`);
  const out: number[] = [];
  for (let i = 1; i < n; i++) {
    let s = 0;
    for (let k = 0; k < size; k++) { const d = buf[i * size + k]! - buf[(i - 1) * size + k]!; s += d * d; }
    out.push(s / size);
  }
  return out;
}

const quantile = (a: number[], p: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0; };

/**
 * The period of a pulldown cadence, or null. A clip shot at one rate and shown at another repeats a frame on a fixed period
 * (25 to 30 every 6th, 24 to 30 every 5th). Where the subject all but stops, a repeated frame looks like its neighbours and
 * goes unfound, so the gaps between the repeats that are found jump to 12, 18 and so on: still whole multiples of the
 * period, every repeat on one phase of it. Speed that truly wanders puts repeats off that grid. The period is the shortest
 * gap, at least 2 (every gap is a multiple of 1), and at least half the gaps must be exactly one period. Pure.
 */
export function pulldownPeriod(gaps: number[]): number | null {
  if (!gaps.length) return null;
  const period = Math.min(...gaps);
  if (period < 2 || !gaps.every((g) => g % period === 0)) return null;
  return gaps.filter((g) => g === period).length * 2 >= gaps.length ? period : null;
}

/** The timing read of a frame-change series at a frame rate. Pure. */
export function frameTimingOf(changes: number[], fps: number): FrameTiming {
  invariant(changes.length > 0 && fps > 0, 'frame timing needs a change series and a frame rate');
  const candidate = changes.map((c, i) => {
    const before = changes.slice(Math.max(0, i - REPEAT_WINDOW), i), after = changes.slice(i + 1, i + 1 + REPEAT_WINDOW);
    const sides = [before, after].filter((s) => s.length).map((s) => Math.max(...s));
    const context = sides.length ? Math.min(...sides) : 0;
    return c < REPEAT_MSE && c < REPEAT_REL * context;
  });
  const isRepeat = candidate.map(() => false);
  for (let s = 0; s < changes.length; ) {
    if (!candidate[s]) { s++; continue; }
    let e = s;
    while (e + 1 < changes.length && candidate[e + 1]) e++;
    const level = Math.max(...changes.slice(s, e + 1));
    const edges = [s > 0 ? changes[s - 1]! : null, e + 1 < changes.length ? changes[e + 1]! : null].filter((x): x is number => x !== null);
    if (edges.length && edges.every((x) => x > DIP_RATIO * level)) for (let k = s; k <= e; k++) isRepeat[k] = true;
    s = e + 1;
  }
  let run = 0, longest = 0;
  for (const r of isRepeat) { run = r ? run + 1 : 0; longest = Math.max(longest, run); }
  const repeats = isRepeat.filter(Boolean).length;
  const frames = changes.length + 1;
  const distinctPerS = (frames - repeats) / (frames / fps);
  // A run of r repeats shows one picture for r + 1 frames.
  const longestHoldS = longest ? (longest + 1) / fps : 1 / fps;
  const at = isRepeat.flatMap((r, i) => (r ? [i] : []));
  const raw = at.slice(1).map((x, i) => x - at[i]!);
  let cadence: FrameTiming['cadence'] = null;
  if (raw.length >= MIN_INTERVALS) {
    const median = quantile(raw, 0.5);
    const mean = raw.reduce((a, b) => a + b, 0) / raw.length;
    const sd = Math.sqrt(raw.reduce((a, b) => a + (b - mean) ** 2, 0) / raw.length);
    cadence = { intervals: raw.length, median, cv: mean > 0 ? sd / mean : 0, period: pulldownPeriod(raw) };
  }
  return {
    frames, fps, repeats, distinctPerS, longestHoldS, cadence,
    held: longestHoldS > MAX_HOLD_S + 1e-9 || distinctPerS < MIN_DISTINCT_PER_S,
    wandering: !!cadence && cadence.period === null && cadence.cv > MAX_CADENCE_CV,
  };
}

/** The clip's timing read from its own frames. */
export function frameTiming(file: string): FrameTiming {
  return frameTimingOf(frameChanges(file), probeClip(file).fps);
}

/** The `frame-timing` assert: passes when the clip plays at an even speed with no held pictures. Unavailable, never failed, when the clip cannot be read. */
export function evaluateFrameTiming(file: string, a: { type: string; weight?: number }): AssertResult {
  const weight = a.weight ?? 1;
  const negated = a.type.startsWith('not-');
  let t: FrameTiming;
  try { t = frameTiming(file); }
  catch (e) { return { type: a.type, passed: false, score: 0, weight, unavailable: true, reason: `frame timing unavailable: ${(e as Error).message}` }; }
  const faults = [
    ...(t.held ? [`held pictures: longest hold ${t.longestHoldS.toFixed(3)} s (max ${MAX_HOLD_S}), ${t.distinctPerS.toFixed(1)} distinct pictures a second (min ${MIN_DISTINCT_PER_S})`] : []),
    ...(t.wandering ? [`speed wanders: frames repeat at irregular intervals (cadence spread ${t.cadence!.cv.toFixed(2)}, max ${MAX_CADENCE_CV}, over ${t.cadence!.intervals} intervals)`] : []),
  ];
  const even = faults.length === 0;
  const passed = negated ? !even : even;
  const facts = `${t.distinctPerS.toFixed(1)} distinct/s, longest hold ${t.longestHoldS.toFixed(3)} s, ${t.cadence ? `cadence spread ${t.cadence.cv.toFixed(2)} over ${t.cadence.intervals} repeat intervals` : `${t.repeats} repeats, too few for a cadence`}`;
  return { type: a.type, passed, score: passed ? 1 : 0, weight, reason: even ? `even timing: ${facts}` : `${faults.join('; ')} [${facts}]` };
}
