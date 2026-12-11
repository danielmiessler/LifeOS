/**
 * VoiceAttribution — which voice said each heard filler in a master cut from a multi-mic conversation, measured from
 * the audio, never declared by a caller.
 *
 * A two-person conversation is mixed by summing one single-mic track per speaker (the two-up compositor's
 * `--audio mix`, an unnormalised amix), and the master is that mix after cuts, a bumper in front and a level change.
 * For each filler span the census heard in the master, this finds where that stretch of master audio sits in the plain
 * sum of the tracks (waveform normalised cross-correlation), then reads each track's level over the aligned span: the
 * track that is clearly speaking there is the voice that said it. Anything not proven to be the guest's counts to the
 * host: an unaligned span, an overlap, a span where no track is clearly active, a track with no role.
 *
 * Pure over PCM (mono Float32 in -1..1 at one sample rate). The only I/O here is `decodePcm` (ffmpeg through execFile
 * argument arrays) and `resolveMix`/`measureVoices`, which read render rows through an injectable lookup, verify each
 * recorded track by sha256 and by audio, and decode it. Nothing here calls a speech recogniser or writes a file.
 *
 * Alignment (`alignSpan`): the master snippet [start - pad, end + pad], at least `minSnippet` long, is correlated
 * against the sum within ±`nearSearch` of the prior offset, then ±`farSearch`, then (when `globalFallback`) the
 * whole sum. A stage accepts when the best normalised correlation is ≥ `minPeak` and beats the best correlation at
 * least `sidelobeGap` away by ≥ `minMargin`, the span itself correlates ≥ `minPeak` at that offset (so loud context
 * across a seam cannot carry a quiet um to the wrong place), and, for a far or whole-sum accept, the `corroborate`
 * seconds just before or after the snippet correlate ≥ `minPeak` there too (a chance match agrees with nothing
 * around it). Each stage tries the full snippet, then the span with its context on one side only, for a span that
 * sits on a cut seam. FFT block processing keeps whole-file searches practical. The whole-sum fallback is on by
 * default because cuts can shift an offset beyond ±farSearch between fillers. A chain of local searches then loses
 * the alignment for later fillers.
 *
 * Speaker (`speakerAt`): a track's level L is the `levelPercentile` of its 20 ms frame levels (dBFS) over the frames
 * at or above `floorDb`. Over the aligned span a track's relative level is n = span RMS (dB) - L. A track wins when
 * n ≥ `activeDb` and it beats every other track by ≥ `winDb`; when no track is active the span is widened by
 * `widen` once; two active with none ahead is an overlap. A track is a voice when at least `voiceShare` of its frames
 * are active (≥ L + activeDb and ≥ `floorDb`); one voice is a solo recording.
 *
 * Thresholds live in DEFAULT_THRESHOLDS. VoiceAttribution.test.ts checks the alignment behavior.
 */
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { fileSha256, voiceRenders, type VoiceRender, type VoiceRole, type VoicesLookup } from "./RenderProvenance.ts";

// ── Contract ──

/** Mono PCM in -1..1. */
export interface Pcm { rate: number; samples: Float32Array }
/** One heard filler span in master seconds. */
export type Span = readonly [number, number];
/** A master time whose offset into the track sum is known (sum time = master time + offset). */
export interface Anchor { at: number; offset: number }
export interface VoiceTrackPcm { pcm: Pcm; role: VoiceRole }

export interface Thresholds {
  /** Context around a filler span, seconds, each side. */
  pad: number;
  /** Shortest snippet correlated, seconds. */
  minSnippet: number;
  /** First and second search radius around the prior offset, seconds. */
  nearSearch: number; farSearch: number;
  /** After both radii fail, search the whole sum. */
  globalFallback: boolean;
  /** Accept rule: peak normalised correlation, and its lead over the best correlation at least sidelobeGap away. */
  minPeak: number; minMargin: number; sidelobeGap: number;
  /** The span itself (widened to coreMin seconds) must also correlate at ≥ minPeak at the accepted offset. */
  coreMin: number;
  /** A far or global accept also needs this many seconds just before or after the snippet to correlate at ≥ minPeak there (0: off). */
  corroborate: number;
  /** Frame length for levels, seconds; the frame-level percentile that is a track's speaking level. */
  frame: number; levelPercentile: number;
  /** A track is active over a span at n ≥ activeDb; it wins by beating every other track by ≥ winDb. */
  activeDb: number; winDb: number;
  /** Widen a span with no active track by this much each side, once. */
  widen: number;
  /** A track is a voice when this share of its frames are active and at or above floorDb (dBFS). */
  voiceShare: number; floorDb: number;
  /** Probe snippets resolveMix correlates against a candidate mix, the count that must align, and their length. */
  probes: number; probesNeeded: number; probeLength: number;
}

export const DEFAULT_THRESHOLDS: Readonly<Thresholds> = Object.freeze({
  pad: 0.1, minSnippet: 0.4, nearSearch: 2, farSearch: 20, globalFallback: true,
  minPeak: 0.6, minMargin: 0.15, sidelobeGap: 0.02, coreMin: 0.2, corroborate: 1,
  frame: 0.02, levelPercentile: 0.9, activeDb: -20, winDb: 10, widen: 0.3,
  voiceShare: 0.05, floorDb: -55,
  probes: 9, probesNeeded: 3, probeLength: 2,
});

export type Voice = "host" | "guest";
/** Why a filler went to the voice it did. Only `won` with a guest-role track makes a guest filler. */
export type Reason = "won" | "overlap" | "silent" | "unaligned";
export interface FillerVoice {
  start: number; end: number; voice: Voice; reason: Reason;
  /** Index of the winning track, when one won. */
  track?: number;
  alignment?: Alignment;
  /** Each track's relative level over the span (dB against its own speaking level). */
  levels?: number[];
}
export interface TrackLevel { role: VoiceRole; level: number; activeShare: number; voice: boolean }
export interface Attribution {
  /** How many tracks are voices: 1 is a solo recording. */
  voices: number;
  tracks: TrackLevel[];
  fillers: FillerVoice[];
  host: number; guest: number;
  /** Of the host count: fillers that went to the host because nothing proved a voice (each also counted in host). */
  overlap: number; silent: number; unaligned: number;
}

export interface Alignment { offset: number; peak: number; margin: number; stage: "near" | "far" | "global"; snippet: "full" | "left" | "right" }

const thresholds = (o?: Partial<Thresholds>): Thresholds => ({ ...DEFAULT_THRESHOLDS, ...(o ?? {}) });

// ── Decode ──

/** Decode a media file's audio to mono s16 at `rate` via ffmpeg (execFile, argument array), as Float32 in -1..1. */
export function decodePcm(path: string, o: { rate?: number; timeoutMs?: number } = {}): Promise<Pcm> {
  const rate = o.rate ?? 8000;
  if (!Number.isInteger(rate) || rate < 1000 || rate > 48000) return Promise.reject(new RangeError(`decodePcm: rate must be an integer 1000..48000 (got ${rate})`));
  return new Promise((resolve, reject) => {
    // Media inputs are local recordings. A playlist or nested URL is outside that contract.
    execFile("ffmpeg", ["-v", "error", "-nostdin", "-protocol_whitelist", "file,pipe",
      "-format_whitelist", "aac,aiff,caf,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,ogg,wav",
      "-i", resolvePath(path), "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "-"],
      { encoding: "buffer", maxBuffer: 1 << 30, timeout: o.timeoutMs ?? 10 * 60_000 },
      (err, stdout, stderr) => {
        if (err) { reject(new Error(`decodePcm: ffmpeg could not decode ${path}: ${(stderr?.toString() || err.message).trim().slice(0, 400)}`)); return; }
        const n = Math.floor(stdout.length / 2);
        if (n === 0) { reject(new Error(`decodePcm: ${path} has no audio to decode`)); return; }
        const samples = new Float32Array(n);
        for (let i = 0; i < n; i++) samples[i] = stdout.readInt16LE(i * 2) / 32768;
        resolve({ rate, samples });
      });
  });
}

/** The plain sum of the tracks (the unnormalised mix), as long as the longest. */
export function sumTracks(tracks: Pcm[]): Pcm {
  if (tracks.length === 0) throw new RangeError("sumTracks: no tracks");
  const rate = tracks[0]!.rate;
  if (tracks.some((t) => t.rate !== rate)) throw new RangeError("sumTracks: every track must share one sample rate");
  const out = new Float32Array(Math.max(...tracks.map((t) => t.samples.length)));
  for (const t of tracks) for (let i = 0; i < t.samples.length; i++) out[i] = out[i]! + t.samples[i]!;
  return { rate, samples: out };
}

// ── FFT correlation ──

const fftTables = new Map<number, { cos: Float64Array; sin: Float64Array; rev: Uint32Array }>();
function tables(n: number) {
  let t = fftTables.get(n);
  if (t) return t;
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0, x = i; b < bits; b++, x >>= 1) r = (r << 1) | (x & 1); rev[i] = r; }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
  t = { cos, sin, rev };
  fftTables.set(n, t);
  return t;
}
/** In-place radix-2 complex FFT (forward: e^{-i}, inverse unscaled). n must be a power of two. */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length, { cos, sin, rev } = tables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i]!;
    if (j > i) { let t = re[i]!; re[i] = re[j]!; re[j] = t; t = im[i]!; im[i] = im[j]!; im[j] = t; }
  }
  const sg = inverse ? 1 : -1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0, w = 0; k < half; k++, w += step) {
        const wr = cos[w]!, wi = sg * sin[w]!;
        const a = start + k, b = a + half;
        const xr = re[b]! * wr - im[b]! * wi, xi = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - xr; im[b] = im[a]! - xi;
        re[a] = re[a]! + xr; im[a] = im[a]! + xi;
      }
    }
  }
}
const nextPow2 = (n: number) => { let p = 1; while (p < n) p <<= 1; return p; };

export interface SearchResult { lag: number; peak: number; second: number }

/**
 * The normalised cross-correlation of `snippet` against `ref` at every start index in [lo, hi] (clamped to where the
 * snippet fits): the best lag, its correlation, and the best correlation at least `gap` samples from it. Null when the
 * snippet is silent or nothing fits. FFT in blocks; the second peak near the best is recomputed exactly.
 */
export function nccSearch(snippet: Float32Array, ref: Float32Array, lo: number, hi: number, gap: number): SearchResult | null {
  const m = snippet.length;
  lo = Math.max(0, Math.floor(lo));
  hi = Math.min(ref.length - m, Math.ceil(hi));
  if (m < 2 || hi < lo) return null;
  let mean = 0;
  for (let j = 0; j < m; j++) mean += snippet[j]!;
  mean /= m;
  const s0 = new Float64Array(m);
  let sNorm = 0;
  for (let j = 0; j < m; j++) { const v = snippet[j]! - mean; s0[j] = v; sNorm += v * v; }
  sNorm = Math.sqrt(sNorm);
  if (sNorm < 1e-6) return null;

  const span = hi - lo + 1;
  const n = Math.min(nextPow2(span + m - 1), Math.max(1 << 17, nextPow2(4 * m)));
  const lagsPerBlock = n - m + 1;
  const sRe = new Float64Array(n), sIm = new Float64Array(n);
  sRe.set(s0);
  fft(sRe, sIm, false);
  const bin = Math.max(1, gap);
  const nBins = Math.ceil(span / bin);
  const binMax = new Float64Array(nBins).fill(-Infinity), binArg = new Int32Array(nBins);
  const re = new Float64Array(n), im = new Float64Array(n);
  const cs = new Float64Array(n + 1), cq = new Float64Array(n + 1);
  for (let b0 = lo; b0 <= hi; b0 += lagsPerBlock) {
    const lags = Math.min(lagsPerBlock, hi - b0 + 1), len = lags + m - 1;
    re.fill(0); im.fill(0);
    for (let i = 0; i < len; i++) re[i] = ref[b0 + i]!;
    for (let i = 0; i < len; i++) { cs[i + 1] = cs[i]! + re[i]!; cq[i + 1] = cq[i]! + re[i]! * re[i]!; }
    fft(re, im, false);
    for (let i = 0; i < n; i++) { // X · conj(S)
      const xr = re[i]!, xi = im[i]!, yr = sRe[i]!, yi = sIm[i]!;
      re[i] = xr * yr + xi * yi; im[i] = xi * yr - xr * yi;
    }
    fft(re, im, true);
    for (let k = 0; k < lags; k++) {
      const sum = cs[k + m]! - cs[k]!, sq = cq[k + m]! - cq[k]!;
      const v = sq - (sum * sum) / m;
      const c = v > 1e-9 ? re[k]! / n / (sNorm * Math.sqrt(v)) : 0;
      const lag = b0 + k, b = Math.floor((lag - lo) / bin);
      if (c > binMax[b]!) { binMax[b] = c; binArg[b] = lag; }
    }
  }
  let best = 0;
  for (let b = 1; b < nBins; b++) if (binMax[b]! > binMax[best]!) best = b;
  const lag = binArg[best]!, peak = binMax[best]!;
  // Bins three or more away hold only lags at least `gap` from the best; the lags nearer are recomputed exactly.
  let second = -Infinity;
  for (let b = 0; b < nBins; b++) if (Math.abs(b - best) >= 3 && binMax[b]! > second) second = binMax[b]!;
  for (let l = Math.max(lo, lag - 3 * bin); l <= Math.min(hi, lag + 3 * bin); l++) {
    if (Math.abs(l - lag) < gap) continue;
    let dot = 0, sum = 0, sq = 0;
    for (let j = 0; j < m; j++) { const r = ref[l + j]!; dot += s0[j]! * r; sum += r; sq += r * r; }
    const v = sq - (sum * sum) / m;
    const c = v > 1e-9 ? dot / (sNorm * Math.sqrt(v)) : 0;
    if (c > second) second = c;
  }
  return { lag, peak, second: Number.isFinite(second) ? second : 0 };
}

// ── Alignment ──

/**
 * The master snippets tried for a span, in order. `full` is [start - pad, end + pad], widened about its centre to
 * minSnippet. A cut seam inside that context gives it two offsets and no clean match. The `left` snippet
 * ([start - pad, end], grown leftward to minSnippet) and the `right` snippet ([start, end + pad], grown
 * rightward) each keep the span with context on one side only.
 */
function snippetsOf(master: Pcm, start: number, end: number, th: Thresholds): { from: number; samples: Float32Array; part: Alignment["snippet"] }[] {
  const dur = master.samples.length / master.rate, out: { from: number; samples: Float32Array; part: Alignment["snippet"] }[] = [];
  const add = (a: number, b: number, part: Alignment["snippet"]) => {
    const i0 = Math.max(0, Math.round(a * master.rate)), i1 = Math.min(master.samples.length, Math.round(b * master.rate));
    if (i1 - i0 < Math.round(th.minSnippet * master.rate * 0.5) || out.some((s) => s.from === i0 && s.samples.length === i1 - i0)) return;
    out.push({ from: i0, samples: master.samples.subarray(i0, i1), part });
  };
  let a = start - th.pad, b = end + th.pad;
  if (b - a < th.minSnippet) { const c = (start + end) / 2; a = c - th.minSnippet / 2; b = c + th.minSnippet / 2; }
  add(a, b, "full");
  add(Math.min(start - th.pad, end - th.minSnippet), end, "left");
  add(start, Math.min(dur, Math.max(end + th.pad, start + th.minSnippet)), "right");
  return out;
}

/**
 * Where the master audio of [start, end] sits in the track sum: the offset (sum time - master time) and how sure, or
 * null. For each snippet (full, then one-sided across a seam) it searches ±nearSearch then ±farSearch around `prior`
 * (or the whole sum with no prior), then the whole sum when globalFallback is on; the first search whose peak passes
 * the accept rule wins.
 */
export function alignSpan(master: Pcm, mix: Pcm, start: number, end: number, prior: number | null, o?: Partial<Thresholds>): Alignment | null {
  if (master.rate !== mix.rate) throw new RangeError("alignSpan: master and mix must share one sample rate");
  const th = thresholds(o);
  const rate = mix.rate, gap = Math.round(th.sidelobeGap * rate);
  const snippets = snippetsOf(master, start, end, th);
  const stages: Alignment["stage"][] = prior === null ? ["global"] : th.globalFallback ? ["near", "far", "global"] : ["near", "far"];
  // Stage-major: every snippet is tried near the prior before any is searched wider, so a span on a seam costs a few
  // local searches, and the whole sum is searched only when nothing local matched.
  for (const stage of stages) {
    for (const snip of snippets) {
      const c = snip.from + (prior ?? 0) * rate, radius = stage === "near" ? th.nearSearch * rate : th.farSearch * rate;
      const [lo, hi] = stage === "global" ? [0, mix.samples.length] : [c - radius, c + radius];
      const r = nccSearch(snip.samples, mix.samples, lo, hi, gap);
      if (!r || r.peak < th.minPeak || r.peak - r.second < th.minMargin) continue;
      const offset = r.lag - snip.from;
      // The context can carry the match on its own: loud speech across a seam outweighs a quiet um, and the snippet
      // then aligns at the context's offset while the um sits elsewhere. The span itself must match there too.
      if (windowNcc(master, mix, start, end, offset, th.coreMin) < th.minPeak) continue;
      // A wide search increases the odds of matching repeated sound by chance. Require adjacent audio to agree
      // at the same offset too. Either side can confirm the match even if a seam interrupts the other.
      if (stage !== "near" && th.corroborate > 0) {
        const s0 = snip.from / rate, s1 = s0 + snip.samples.length / rate;
        if (Math.max(windowNcc(master, mix, s0 - th.corroborate, s0, offset, 0), windowNcc(master, mix, s1, s1 + th.corroborate, offset, 0)) < th.minPeak) continue;
      }
      return { offset: offset / rate, peak: r.peak, margin: r.peak - r.second, stage, snippet: snip.part };
    }
  }
  return null;
}

/** The normalised correlation of master [start, end] (widened about its centre to minLen) with the sum `offset` samples on. */
function windowNcc(master: Pcm, mix: Pcm, start: number, end: number, offset: number, minLen: number): number {
  let a = start, b = end;
  if (b - a < minLen) { const c = (a + b) / 2; a = c - minLen / 2; b = c + minLen / 2; }
  const i0 = Math.max(0, Math.round(a * master.rate)), i1 = Math.min(master.samples.length, Math.round(b * master.rate));
  const n = i1 - i0;
  if (n < 2 || i0 + offset < 0 || i1 + offset > mix.samples.length) return 0;
  let sm = 0, sr = 0;
  for (let i = i0; i < i1; i++) { sm += master.samples[i]!; sr += mix.samples[i + offset]!; }
  sm /= n; sr /= n;
  let dot = 0, qm = 0, qr = 0;
  for (let i = i0; i < i1; i++) { const x = master.samples[i]! - sm, y = mix.samples[i + offset]! - sr; dot += x * y; qm += x * x; qr += y * y; }
  return qm > 1e-12 && qr > 1e-12 ? dot / Math.sqrt(qm * qr) : 0;
}

/** The prior offset for a master time: the latest anchor at or before it, else the earliest anchor, else null. */
export function priorFor(anchors: readonly Anchor[], at: number): number | null {
  let best: Anchor | null = null;
  for (const a of anchors) if (a.at <= at && (!best || a.at > best.at)) best = a;
  if (best) return best.offset;
  let first: Anchor | null = null;
  for (const a of anchors) if (!first || a.at < first.at) first = a;
  return first ? first.offset : null;
}

// ── Levels ──

const db = (meanSquare: number) => 10 * Math.log10(meanSquare + 1e-12);

/** Mean-square level (dBFS) of samples [i0, i1). */
function spanDb(x: Float32Array, i0: number, i1: number): number {
  i0 = Math.max(0, i0); i1 = Math.min(x.length, i1);
  if (i1 <= i0) return -120;
  let e = 0;
  for (let i = i0; i < i1; i++) e += x[i]! * x[i]!;
  return db(e / (i1 - i0));
}

/** A track's speaking level (the levelPercentile of its frame levels), its active share, and whether it is a voice. */
export function trackLevel(t: Pcm, role: VoiceRole, o?: Partial<Thresholds>): TrackLevel {
  const th = thresholds(o);
  const f = Math.max(1, Math.round(th.frame * t.rate)), n = Math.floor(t.samples.length / f);
  if (n === 0) return { role, level: -120, activeShare: 0, voice: false };
  const frames = new Float64Array(n);
  for (let k = 0; k < n; k++) frames[k] = spanDb(t.samples, k * f, (k + 1) * f);
  // The speaking level is taken over frames that carry sound: over every frame, a guest who talks under a tenth of
  // the call has the noise floor as their 90th percentile, and every breath would then read as speech.
  const sounding = Float64Array.from(frames.filter((x) => x >= th.floorDb)).sort();
  if (sounding.length === 0) return { role, level: -120, activeShare: 0, voice: false };
  const level = sounding[Math.min(sounding.length - 1, Math.floor(th.levelPercentile * sounding.length))]!;
  const bar = Math.max(level + th.activeDb, th.floorDb);
  let active = 0;
  for (let k = 0; k < n; k++) if (frames[k]! >= bar) active++;
  const activeShare = active / n;
  return { role, level, activeShare, voice: activeShare >= th.voiceShare };
}

/**
 * Which track speaks over [a, b] of the track timeline: each voice track's level there against its own speaking level,
 * the winner (active and ahead of every other track by winDb), or overlap (several active, none ahead), or silent.
 */
export function speakerAt(tracks: readonly Pcm[], levels: readonly TrackLevel[], a: number, b: number, o?: Partial<Thresholds>): { winner: number | null; state: "won" | "overlap" | "silent"; levels: number[] } {
  const th = thresholds(o);
  const rel = tracks.map((t, i) => (levels[i]!.voice ? spanDb(t.samples, Math.round(a * t.rate), Math.round(b * t.rate)) - levels[i]!.level : -Infinity));
  const active = rel.map((n, i) => (n >= th.activeDb ? i : -1)).filter((i) => i >= 0);
  if (active.length === 0) return { winner: null, state: "silent", levels: rel };
  const top = active.reduce((x, y) => (rel[y]! > rel[x]! ? y : x));
  const ahead = rel.every((n, i) => i === top || rel[top]! - n >= th.winDb);
  return ahead ? { winner: top, state: "won", levels: rel } : { winner: null, state: "overlap", levels: rel };
}

// ── Attribution ──

const voiceOf = (role: VoiceRole): Voice => (role === "guest" ? "guest" : "host");

/**
 * Attribute every filler span of a master to a voice. Spans are taken in time order; each aligned span becomes the
 * prior for the next, beside any `anchors` (resolveMix's probes). A span that does not align, overlaps, or finds no
 * active track counts to the host, as does a span won by a track whose role is not guest.
 */
export function attributeFillers(input: { master: Pcm; tracks: readonly VoiceTrackPcm[]; spans: readonly Span[]; anchors?: readonly Anchor[]; mix?: Pcm }, o?: Partial<Thresholds>): Attribution {
  const th = thresholds(o);
  const pcms = input.tracks.map((t) => t.pcm);
  const mix = input.mix ?? sumTracks(pcms);
  const levels = input.tracks.map((t) => trackLevel(t.pcm, t.role, th));
  const anchors: Anchor[] = [...(input.anchors ?? [])];
  const fillers: FillerVoice[] = [];
  for (const [start, end] of [...input.spans].sort((x, y) => x[0] - y[0])) {
    const al = alignSpan(input.master, mix, start, end, priorFor(anchors, start), th);
    if (!al) { fillers.push({ start, end, voice: "host", reason: "unaligned" }); continue; }
    anchors.push({ at: start, offset: al.offset });
    let s = speakerAt(pcms, levels, start + al.offset, end + al.offset, th);
    if (s.state === "silent") s = speakerAt(pcms, levels, start + al.offset - th.widen, end + al.offset + th.widen, th);
    const levelsRounded = s.levels.map((n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : -120));
    if (s.state === "won") fillers.push({ start, end, voice: voiceOf(input.tracks[s.winner!]!.role), reason: "won", track: s.winner!, alignment: al, levels: levelsRounded });
    else fillers.push({ start, end, voice: "host", reason: s.state, alignment: al, levels: levelsRounded });
  }
  const count = (f: (x: FillerVoice) => boolean) => fillers.filter(f).length;
  return {
    voices: levels.filter((l) => l.voice).length, tracks: levels, fillers,
    host: count((f) => f.voice === "host"), guest: count((f) => f.voice === "guest"),
    overlap: count((f) => f.reason === "overlap"), silent: count((f) => f.reason === "silent"), unaligned: count((f) => f.reason === "unaligned"),
  };
}

// ── Resolving the mix a master was cut from ──

export interface ResolvedMix { render: VoiceRender; tracks: (VoiceTrackPcm & { path: string; sha256: string })[]; mix: Pcm; anchors: Anchor[] }
export interface MixCandidate { sha256: string; artifact: string; why: string }
export interface ResolveOptions {
  /** The render rows with voices, newest first (default: the Replay render stream). */
  lookup?: VoicesLookup;
  /** sha256 of a file (default: a streamed read). */
  sha?: (path: string) => string;
  /** Decode a track at the master's rate (default: decodePcm). */
  decode?: (path: string, rate: number) => Promise<Pcm>;
  /** At most this many distinct candidate mixes are verified (default 8). */
  maxCandidates?: number;
  thresholds?: Partial<Thresholds>;
}

/**
 * The candidate mixes resolveMix verifies, in order: the render rows that recorded voice tracks, newest first, one per
 * distinct set of tracks (by sha256 and role), at most `max`. The voice-fillers check hashes this list as its input.
 */
export function mixCandidates(renders: readonly VoiceRender[], max = 8): VoiceRender[] {
  const seen = new Set<string>(), out: VoiceRender[] = [];
  for (const render of renders) {
    if (out.length >= max) break;
    const key = render.voices.map((v) => `${v.sha256}:${v.role}`).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(render);
  }
  return out;
}

/** Probe positions across the master: evenly spaced, skipping stretches quieter than the floor. */
function probeSpans(master: Pcm, th: Thresholds): Span[] {
  const dur = master.samples.length / master.rate, out: Span[] = [];
  if (dur < th.probeLength) return out;
  for (let k = 0; k < th.probes; k++) {
    const c = dur * ((k + 1) / (th.probes + 1));
    const a = Math.max(0, c - th.probeLength / 2), b = Math.min(dur, a + th.probeLength);
    if (spanDb(master.samples, Math.round(a * master.rate), Math.round(b * master.rate)) >= th.floorDb) out.push([a, b]);
  }
  return out;
}

/**
 * The mix this master was cut from, verified by audio: among the render rows that recorded voice tracks (newest first,
 * one per distinct set of tracks), the first whose every track is still at its path with its recorded sha256 and whose
 * track sum aligns at probesNeeded probe snippets of the master. Null when none does; `tried` says why each failed.
 */
export async function resolveMix(master: Pcm, o: ResolveOptions = {}): Promise<{ mix: ResolvedMix | null; tried: MixCandidate[] }> {
  const th = thresholds(o.thresholds);
  const sha = o.sha ?? fileSha256;
  const decode = o.decode ?? ((p: string, rate: number) => decodePcm(p, { rate }));
  const tried: MixCandidate[] = [];
  const probes = probeSpans(master, th);
  for (const render of mixCandidates((o.lookup ?? voiceRenders)(), o.maxCandidates ?? 8)) {
    const fail = (why: string) => { tried.push({ sha256: render.sha256, artifact: render.artifact, why }); };
    const missing = render.voices.find((v) => !existsSync(v.path) || !statSync(v.path).isFile());
    if (missing) { fail(`track ${missing.path} is not there any more`); continue; }
    let changed: string | undefined;
    for (const v of render.voices) { try { if (sha(v.path) !== v.sha256) { changed = v.path; break; } } catch { changed = v.path; break; } }
    if (changed) { fail(`track ${changed} changed since the mix was rendered (sha256 differs)`); continue; }
    let pcms: Pcm[];
    try { pcms = await Promise.all(render.voices.map((v) => decode(v.path, master.rate))); }
    catch (e) { fail(e instanceof Error ? e.message : String(e)); continue; }
    if (pcms.some((p) => p.rate !== master.rate)) { fail("a track decoded at another sample rate"); continue; }
    const mix = sumTracks(pcms);
    const anchors: Anchor[] = [];
    for (let k = 0; k < probes.length && anchors.length < th.probesNeeded; k++) {
      if (probes.length - k < th.probesNeeded - anchors.length) break;
      const [a, b] = probes[k]!;
      const al = alignSpan(master, mix, a, b, null, { ...th, pad: 0 });
      if (al) anchors.push({ at: a, offset: al.offset });
    }
    if (anchors.length < th.probesNeeded) { fail(`only ${anchors.length} of ${th.probesNeeded} probe snippets of the master align with this mix`); continue; }
    return { mix: { render, tracks: render.voices.map((v, i) => ({ pcm: pcms[i]!, role: v.role, path: v.path, sha256: v.sha256 })), mix, anchors }, tried };
  }
  return { mix: null, tried };
}

/**
 * The whole measurement for one master: decode it, resolve its mix by audio, attribute every span. `mix` null means no
 * recorded mix verified, and the caller holds every filler to the host bar.
 */
export async function measureVoices(masterPath: string, spans: readonly Span[], o: ResolveOptions & { rate?: number } = {}): Promise<{ attribution: Attribution | null; mix: ResolvedMix | null; tried: MixCandidate[] }> {
  const master = await decodePcm(masterPath, { rate: o.rate ?? 8000 });
  const { mix, tried } = await resolveMix(master, o);
  if (!mix) return { attribution: null, mix: null, tried };
  return { attribution: attributeFillers({ master, tracks: mix.tracks, spans, anchors: mix.anchors, mix: mix.mix }, o.thresholds), mix, tried };
}
