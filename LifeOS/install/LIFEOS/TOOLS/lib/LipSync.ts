#!/usr/bin/env bun
/**
 * LipSync.ts — is every person on screen in sync with the sound? Measured from the finished bytes.
 *
 * Frame, audio, and transcript checks each inspect one stream. This check compares picture and sound together
 * to catch drift between them.
 *
 * Method, deterministic and model-free except for finding the faces:
 *   1. Faces: Apple Vision (FaceBox) on frames spread through the video; boxes that recur in one place are
 *      one person, and the mouth band under that person's eye line is the region measured.
 *   2. Mouth motion: mean absolute frame difference inside the band, 30 times a second.
 *   3. Sound: log loudness of the whole mix, 30 times a second.
 *   4. Both have their slow drift removed, then are correlated at every lag within ±maxLag seconds.
 *      A talking mouth and its own voice share a sharp peak; the lag of that peak is how late the picture is.
 *      Each lag is scored on the best-matching half of the 20 s windows, so a person who speaks little is
 *      measured where they speak.
 * A person is in sync when the strongest peak sits within ±tolerance of zero and stands clear of the baseline: the
 * same score at lags of three seconds and more, where a mouth and its own voice are unrelated. A strong peak
 * elsewhere is out of sync. No clear peak anywhere is unconfirmed, which fails a video of 20 minutes or more.
 * The other speaker's voice in the mix is uncorrelated with this mouth, so it only lowers the peak.
 * The measure needs minutes of footage: under 120 s it does not read at all.
 *
 * Usage: bun LipSync.ts <video> [--max-lag 15] [--json]
 * Exit: 0 everyone in sync · 1 someone fails · 2 someone unconfirmed in a short video · 3 Vision unavailable · 4 too short
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faceBox, type Face } from "../FaceBox.ts";
import { invariant } from "../Invariant.ts";

export const LIP_SYNC = {
  /** Samples a second for both series. */
  rate: 30,
  /** A peak this close to zero is in sync (seconds): five frames. Broadcast practice tolerates about ±0.1 s, and the
   *  measure itself resolves one frame. */
  toleranceSec: 0.17,
  /** How far either way a slipped picture is looked for (seconds). */
  maxLagSec: 15,
  /** A person is in sync when the strongest peak is the near-zero one and stands this many baseline standard
   *  deviations high. The baseline is the same score at lags of baselineFromSec and beyond, where a mouth and its
   *  voice are unrelated. The threshold requires a distinct peak near zero to confirm sync. */
  minStrength: 3.5,
  baselineFromSec: 3,
  /** Reject a strong correlation peak away from zero as evidence of a timing offset. */
  wrongLagStrength: 6,
  /** Require confirmed sync for each on-screen person once the video reaches this duration. In shorter videos,
   *  a person who speaks little may have too little evidence to confirm sync. */
  confirmSec: 1200,
  /** The windows a score is taken over (seconds, half-overlapping), the share of them a lag is scored on, and the
   *  fewest that make a measure. */
  windowSec: 20,
  topShare: 0.5,
  minWindows: 8,
  /** Frames looked at to find the people on screen. */
  faceSamples: 12,
  /** A person is someone found in at least this share of those frames. */
  minPresence: 0.5,
  /** Two boxes whose centres are this close across the frame are one person (fraction of width). */
  sameFaceX: 0.14,
} as const;

export type Region = { x: number; y: number; w: number; h: number };
export type Person = { region: Region; centreX: number; presence: number };
export type SyncMeasure = { pictureLateSec: number; strength: number; nearZeroLateSec: number; nearZeroStrength: number; samples: number };
export type SyncVerdict = "in-sync" | "out-of-sync" | "unconfirmed";
export type PersonSync = Person & SyncMeasure & { verdict: SyncVerdict };
export type LipSyncReport = { status: "measured" | "too-short" | "no-vision"; seconds: number; people: PersonSync[]; ok: boolean; confirmed: boolean };

/** Remove drift slower than about a second, then scale to zero mean and unit spread. */
export function sharpen(x: Float64Array, halfWindow: number = LIP_SYNC.rate): Float64Array {
  const n = x.length, pre = new Float64Array(n + 1), out = new Float64Array(n);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + x[i];
  let mean = 0;
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - halfWindow), b = Math.min(n, i + halfWindow + 1); out[i] = x[i] - (pre[b] - pre[a]) / (b - a); mean += out[i]; }
  mean /= n || 1;
  let sd = 0;
  for (let i = 0; i < n; i++) { out[i] -= mean; sd += out[i] * out[i]; }
  sd = Math.sqrt(sd / (n || 1)) || 1;
  for (let i = 0; i < n; i++) out[i] /= sd;
  return out;
}

/** The shortest video the measure can read: room to look maxLag both ways plus minWindows half-overlapping windows. */
export function minSeconds(o: { maxLagSec?: number } = {}): number {
  return 2 * (o.maxLagSec ?? LIP_SYNC.maxLagSec) + LIP_SYNC.windowSec * (1 + (LIP_SYNC.minWindows - 1) / 2);
}

/**
 * Correlate mouth motion with loudness at every lag. A positive lag means the picture is late: the motion at
 * t + lag matches the sound at t.
 *
 * The score at a lag is the mean correlation over the best-matching half of the windows, so a person who speaks for
 * a fifth of the video is measured on the stretches where they speak, never diluted by the rest. Every lag gets the
 * same pick of its own best windows, so the pick favours none. Strength is how far a peak stands above the baseline
 * (the same score at lags of baselineFromSec and beyond, taken in blocks as wide as the tolerance band), in that
 * baseline's standard deviations.
 */
export function correlate(motion: Float64Array, loudness: Float64Array, o: { rate?: number; maxLagSec?: number; toleranceSec?: number } = {}): SyncMeasure {
  const rate = o.rate ?? LIP_SYNC.rate, maxLag = Math.round((o.maxLagSec ?? LIP_SYNC.maxLagSec) * rate), tol = Math.round((o.toleranceSec ?? LIP_SYNC.toleranceSec) * rate);
  const win = Math.round(LIP_SYNC.windowSec * rate), hop = win >> 1, far = Math.round(LIP_SYNC.baselineFromSec * rate), n = Math.min(motion.length, loudness.length);
  invariant(maxLag >= far + 8 * (2 * tol + 1), `lip sync needs to look at least ${((far + 8 * (2 * tol + 1)) / rate).toFixed(0)} s either way to have a baseline`);
  const starts: number[] = [];
  for (let w = maxLag; w + win + maxLag <= n; w += hop) starts.push(w);
  invariant(starts.length >= LIP_SYNC.minWindows, `lip sync needs at least ${minSeconds({ maxLagSec: maxLag / rate }).toFixed(0)} s of video (got ${(n / rate).toFixed(1)} s)`);
  const m = sharpen(motion.subarray(0, n), rate), a = sharpen(loudness.subarray(0, n), rate);
  const keep = Math.max(1, Math.round(LIP_SYNC.topShare * starts.length)), curve = new Float64Array(2 * maxLag + 1), cs = new Float64Array(starts.length);
  for (let k = -maxLag; k <= maxLag; k++) {
    for (let i = 0; i < starts.length; i++) { let q = 0; const w = starts[i]; for (let t = w; t < w + win; t++) q += m[t + k] * a[t]; cs[i] = q / win; }
    const sorted = cs.slice().sort();
    let top = 0;
    for (let i = sorted.length - keep; i < sorted.length; i++) top += sorted[i];
    curve[k + maxLag] = top / keep;
  }
  const blockMax = (centre: number) => { let b = centre - tol; for (let i = centre - tol; i <= centre + tol; i++) if (curve[i] > curve[b]) b = i; return b; };
  const base: number[] = [];
  for (let c = far + tol; c + tol <= maxLag; c += 2 * tol + 1) { base.push(curve[blockMax(maxLag + c)]); base.push(curve[blockMax(maxLag - c)]); }
  const mu = base.reduce((x, v) => x + v, 0) / base.length, noise = Math.sqrt(base.reduce((x, v) => x + (v - mu) ** 2, 0) / base.length) || 1;
  let best = 0;
  for (let i = 0; i < curve.length; i++) if (curve[i] > curve[best]) best = i;
  const near = blockMax(maxLag), r = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
  return { pictureLateSec: r((best - maxLag) / rate, 3), strength: r((curve[best] - mu) / noise, 1), nearZeroLateSec: r((near - maxLag) / rate, 3), nearZeroStrength: r((curve[near] - mu) / noise, 1), samples: n };
}

/** In sync: the strongest peak is the one near zero, and it stands clear of the baseline. */
export function inSync(m: SyncMeasure, o: { toleranceSec?: number; minStrength?: number } = {}): boolean {
  return Math.abs(m.pictureLateSec) <= (o.toleranceSec ?? LIP_SYNC.toleranceSec) + 1e-9 && m.strength >= (o.minStrength ?? LIP_SYNC.minStrength);
}

/** One person: in sync, out of sync (a strong match at the wrong lag), or unconfirmed (no strong match anywhere). */
export function syncVerdict(m: SyncMeasure): SyncVerdict {
  if (inSync(m)) return "in-sync";
  return Math.abs(m.pictureLateSec) > LIP_SYNC.toleranceSec + 1e-9 && m.strength >= LIP_SYNC.wrongLagStrength ? "out-of-sync" : "unconfirmed";
}

/** The whole video: ok when nobody fails; confirmed when everybody on screen was read in sync. An unconfirmed person
 *  fails a video long enough (confirmSec) that anyone who speaks in it would have been read. */
export function reportFrom(seconds: number, people: PersonSync[]): LipSyncReport {
  const long = seconds >= LIP_SYNC.confirmSec;
  const ok = people.every((p) => p.verdict === "in-sync" || (p.verdict === "unconfirmed" && !long));
  return { status: "measured", seconds, people, ok, confirmed: people.every((p) => p.verdict === "in-sync") };
}

/** Group face boxes from many frames into people, and give each the mouth band to measure (fractions of the frame). */
export function peopleFrom(framesFaces: Face[][], o: { minPresence?: number; sameFaceX?: number } = {}): Person[] {
  const same = o.sameFaceX ?? LIP_SYNC.sameFaceX, groups: { faces: Face[]; frames: Set<number> }[] = [];
  framesFaces.forEach((faces, fi) => {
    for (const f of faces) {
      const g = groups.find((x) => Math.abs(x.faces.reduce((s, y) => s + y.cx, 0) / x.faces.length - f.cx) <= same);
      if (g) { g.faces.push(f); g.frames.add(fi); } else groups.push({ faces: [f], frames: new Set([fi]) });
    }
  });
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return groups.map((g) => {
    const presence = g.frames.size / (framesFaces.length || 1);
    const cxs = g.faces.map((f) => f.cx), ws = g.faces.map((f) => f.w), hs = g.faces.map((f) => f.h), eyes = g.faces.map((f) => f.eyeY);
    const w = Math.max(...ws), h = Math.max(...hs);
    // The mouth band: from just under the eye line to the chin, wide enough for every place the head was found.
    const x0 = clamp(Math.min(...cxs) - 0.55 * w), x1 = clamp(Math.max(...cxs) + 0.55 * w), y0 = clamp(Math.min(...eyes) + 0.18 * h), y1 = clamp(Math.max(...eyes) + 0.78 * h);
    return { region: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, centreX: cxs.reduce((s, v) => s + v, 0) / cxs.length, presence };
  }).filter((p) => p.presence >= (o.minPresence ?? LIP_SYNC.minPresence) && p.region.w > 0.02 && p.region.h > 0.02).sort((a, b) => a.centreX - b.centreX);
}

const probe = (video: string, entries: string, stream?: string) => execFileSync("ffprobe", ["-v", "error", ...(stream ? ["-select_streams", stream] : []), "-show_entries", entries, "-of", "csv=p=0", video]).toString().trim().split("\n")[0];

/** Find the people on screen with Vision on evenly spaced frames. Null when a required frame cannot be inspected. */
export function findPeople(video: string, o: { samples?: number } = {}): Person[] | null {
  const duration = Number(probe(video, "format=duration")), n = o.samples ?? LIP_SYNC.faceSamples;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isInteger(n) || n <= 0) return null;
  const dir = mkdtempSync(join(tmpdir(), "lipsync-"));
  try {
    const frames: Face[][] = [];
    for (let i = 0; i < n; i++) {
      const t = (duration * (2 * i + 1)) / (2 * n), png = join(dir, `f${i}.png`);
      const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", t.toFixed(3), "-i", video, "-frames:v", "1", png]);
      if (r.status !== 0 || !existsSync(png)) return null;
      const fb = faceBox(png);
      if (!fb) return null;
      frames.push(fb.faces);
    }
    return peopleFrom(frames);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Mouth motion in each region and the loudness of the sound, all at LIP_SYNC.rate, for the whole video, in one decode. */
export function measureSeries(video: string, regions: Region[]): { motions: Float64Array[]; loudness: Float64Array } {
  invariant(regions.length > 0, "lip sync needs at least one region to measure");
  const [W, H] = probe(video, "stream=width,height", "v:0").split(",").map(Number), rate = LIP_SYNC.rate, TW = 48, TH = 36, SR = 15000, per = SR / rate, N = regions.length;
  invariant(W > 0 && H > 0, `could not read the frame size of ${video}`);
  const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
  const crops = regions.map((g, i) => { const cw = Math.min(W, even(g.w * W)), ch = Math.min(H, even(g.h * H)), cx = Math.min(W - cw, Math.max(0, Math.round(g.x * W))), cy = Math.min(H - ch, Math.max(0, Math.round(g.y * H))); return `[s${i}]crop=${cw}:${ch}:${cx}:${cy},scale=${TW}:${TH},format=gray[c${i}]`; });
  const graph = N === 1 ? crops[0].replace("[s0]", "[0:v:0]").replace("[c0]", `,fps=${rate}[o]`) : [`[0:v:0]fps=${rate},split=${N}${regions.map((_, i) => `[s${i}]`).join("")}`, ...crops, `${regions.map((_, i) => `[c${i}]`).join("")}hstack=inputs=${N}[o]`].join(";");
  const big = 2 ** 31 - 1;
  const v = spawnSync("ffmpeg", ["-v", "error", "-i", video, "-filter_complex", graph, "-map", "[o]", "-f", "rawvideo", "-"], { maxBuffer: big });
  invariant(v.status === 0, `ffmpeg could not read the picture of ${video}: ${v.stderr?.toString().slice(-200)}`);
  const row = TW * N, size = row * TH, frames = Math.floor(v.stdout.length / size), motions = regions.map(() => new Float64Array(frames));
  for (let t = 1; t < frames; t++) {
    const at = t * size, sums = new Float64Array(N);
    for (let y = 0; y < TH; y++) for (let x = 0; x < row; x++) { const i = at + y * row + x; sums[(x / TW) | 0] += Math.abs(v.stdout[i] - v.stdout[i - size]); }
    for (let p = 0; p < N; p++) motions[p][t] = sums[p] / (TW * TH);
  }
  const a = spawnSync("ffmpeg", ["-v", "error", "-i", video, "-map", "0:a:0", "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"], { maxBuffer: big });
  invariant(a.status === 0, `ffmpeg could not read the sound of ${video}: ${a.stderr?.toString().slice(-200)}`);
  const pcm = new Float32Array(a.stdout.buffer, a.stdout.byteOffset, Math.floor(a.stdout.length / 4)), loudness = new Float64Array(frames);
  for (let t = 0; t < frames; t++) { let q = 0; const at = t * per; for (let i = 0; i < per; i++) { const x = pcm[at + i] ?? 0; q += x * x; } loudness[t] = Math.log10(q / per + 1e-9); }
  return { motions, loudness };
}

/** Every person found on screen, with how late their picture runs against the sound. */
export function measureLipSync(video: string, o: { maxLagSec?: number } = {}): LipSyncReport {
  const seconds = Number(probe(video, "format=duration"));
  if (!(seconds >= minSeconds(o))) return { status: "too-short", seconds, people: [], ok: true, confirmed: false };
  const people = findPeople(video);
  if (!people) return { status: "no-vision", seconds, people: [], ok: false, confirmed: false };
  if (!people.length) return reportFrom(seconds, []);
  const s = measureSeries(video, people.map((p) => p.region));
  return reportFrom(seconds, people.map((p, i) => { const m = correlate(s.motions[i], s.loudness, { maxLagSec: o.maxLagSec }); return { ...p, ...m, verdict: syncVerdict(m) }; }));
}

/** One line a person can read about one person on screen. */
export function describe(p: PersonSync): string {
  const where = p.centreX < 0.4 ? "left" : p.centreX > 0.6 ? "right" : "centre", sign = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}`;
  if (p.verdict === "in-sync") return `${where}: in sync (${sign(p.pictureLateSec)} s, strength ${p.strength})`;
  if (p.verdict === "out-of-sync") return `${where}: OUT OF SYNC, picture ${p.pictureLateSec >= 0 ? "late" : "early"} by ${Math.abs(p.pictureLateSec).toFixed(2)} s (strength ${p.strength}; at zero ${p.nearZeroStrength})`;
  return `${where}: sync not confirmed, mouth never clearly follows the sound (at zero ${p.nearZeroStrength}, needs ${LIP_SYNC.minStrength}; strongest match ${p.strength} at ${sign(p.pictureLateSec)} s)`;
}

/** The whole report in one line. */
export function summarize(r: LipSyncReport): string {
  if (r.status === "too-short") return `${r.seconds.toFixed(0)} s is under the ${minSeconds().toFixed(0)} s this measure needs`;
  if (r.status === "no-vision") return "Apple Vision could not run to find the people on screen";
  if (!r.people.length) return "no person found on screen, so there is no lip sync to hold";
  return r.people.map(describe).join("; ");
}

if (import.meta.main) {
  const args = process.argv.slice(2), video = args.find((x) => !x.startsWith("--")), lag = args.indexOf("--max-lag");
  if (!video) { console.error("usage: LipSync.ts <video> [--max-lag 15] [--json]"); process.exit(2); }
  const r = measureLipSync(video, { maxLagSec: lag >= 0 ? Number(args[lag + 1]) : undefined });
  console.log(args.includes("--json") ? JSON.stringify(r) : summarize(r));
  // 0 everyone in sync · 1 someone fails · 2 nobody fails but someone is unconfirmed · 3 Vision unavailable · 4 too short
  process.exit(r.status === "no-vision" ? 3 : r.status === "too-short" ? 4 : !r.ok ? 1 : r.confirmed ? 0 : 2);
}
