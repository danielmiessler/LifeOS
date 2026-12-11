/**
 * MotionJudge — judges that watch motion (Assay ISA F-motion, ISC-467 and ISC-469).
 *
 * A still frame sheet cannot show timing: on 2026-11-28 a realism panel's sheet seats passed a clip held at four pictures
 * a second and read dissolves and motion blur as broken bodies. So every seat on a video case is shown the clip
 * moving, the way its model can take it (MotionSeats.ts SEAT_SHOWN; the default panel is OpenAI and Anthropic, and Google
 * sits only when a suite names it):
 *
 *   - frames (Anthropic, OpenAI vision take images): the clip as ordered individual frames, every k-th source frame so the
 *     spacing is exactly even, at no fewer than MIN_MOTION_FPS a real second, each stamped with its real time, the times
 *     also listed in the prompt. Never a contact sheet. Measured 2026-11-28: both seats read back all 170 frames of a
 *     numbered 17 s probe in order (Opus 5.5 in 6 s, Sol in 11 s).
 *   - video (Google): the clip itself, slowed so the plan's sampler sees MIN_MOTION_FPS or more pictures a real second.
 *     The Antigravity plan reads a video at one picture a second and takes no frame rate (measured 2026-11-28 on a
 *     numbered 6 s clip: 6 numbers at full speed, 60 consecutive every-third frames when slowed tenfold). judgeVideo runs it
 *     on the plan first and keeps the API key as the recorded fallback (ISC-446, ISC-469); with no fps set the API also
 *     samples one a second, so both paths see the same pictures.
 *
 * A seat that cannot be shown the clip in motion (a source under 8 pictures a second, more frames than the seat takes)
 * makes the assert unavailable before any seat is called: it is never scored. Evidence is cut with ffmpeg into a cache
 * under the OS temp dir keyed by the clip's bytes, so a changed clip is always cut again.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CROSS_VENDOR } from '../TOOLS/models.ts';
import { inference, runCodexOnSubscription, type InferenceOptions, type InferenceResult } from '../TOOLS/Inference.ts';
import { assertEvaluatorVendor } from '../TOOLS/lib/EvaluatorEgress.ts';
import { invariant } from '../TOOLS/Invariant.ts';
import { cacheDir } from '../TOOLS/lib/CacheDir.ts';
import { recordWorkerRun, type WorkerRun } from '../TOOLS/lib/WorkerRun.ts';
import { judgeVideo as judgeVideoOnPlanFirst, type VideoJudgeOpts, type VideoJudgeResult } from './VideoJudge.ts';
import { SEAT_SHOWN, resolveMotionSeats, type MotionSeat } from './MotionSeats.ts';
import { frameTiming, MAX_CADENCE_CV, MAX_HOLD_S, MIN_DISTINCT_PER_S, type FrameTiming } from './FrameTiming.ts';
import { guardVisionRequest, OPENAI_VISION_TIMEOUT_MS, type VisionResponse } from '../../skills/Assay/Tools/OpenAIVision.ts';
import { ANTHROPIC_JUDGE_LEVEL, anthropicJudgeModel, IMAGE_UNAVAILABLE, IMAGE_UNAVAILABLE_ATTEMPTS } from '../../skills/Assay/Tools/AnthropicVision.ts';
import { buildVisionRubricPrompt, parseVisionRubricVerdict } from '../../skills/Assay/Tools/VisionJudge.ts';
import type { AssertResult } from '../../skills/Assay/Tools/Assertions.ts';

export { DEFAULT_MOTION_SEATS, MOTION_SEATS, SEAT_SHOWN, type MotionSeat } from './MotionSeats.ts';

/** The fewest pictures per real second any seat is shown (ISC-467, ISC-469). */
export const MIN_MOTION_FPS = 8;
/** Pictures per second the Antigravity plan samples from a video it reads (measured 2026-11-28; it takes no frame rate). */
export const PLAN_VIDEO_SAMPLE_FPS = 1;
/** The most frames one frame-seat call carries: the measured read-back (170 numbered frames, both vendors, in order). */
export const FRAME_SEAT_MAX_FRAMES = 170;
/** The narrowest a frame is cut (a narrower clip keeps its own size), and the width a full call of 16:9 frames gets. */
export const FRAME_MAX_WIDTH = 480;
/**
 * The frame pixels one frame-seat call may carry: a full call (FRAME_SEAT_MAX_FRAMES frames) of a 16:9 clip at
 * FRAME_MAX_WIDTH. A call with fewer frames spends it on bigger frames, so a full call costs what it always did and a short
 * one never costs more. Before this, every frame was 480 wide whatever the count: a wide render with two views side by side
 * reached the seats with each view 240 px wide, too small to show a head bob.
 */
export const FRAME_CALL_PIXEL_BUDGET = FRAME_SEAT_MAX_FRAMES * FRAME_MAX_WIDTH * 270;
/** No frame's long edge goes past this: above it the vision models scale the picture down themselves (Anthropic: 1568). */
export const FRAME_MAX_LONG_EDGE = 1568;

/**
 * How wide each of `count` frames of a width x height clip is cut: as wide as the call's pixel budget allows, never wider
 * than the clip or FRAME_MAX_LONG_EDGE on its long side, never narrower than min(clip width, FRAME_MAX_WIDTH), and even
 * (the encoder's need). Pure.
 */
export function frameWidth(width: number, height: number, count: number): number {
  invariant(width > 0 && height > 0 && count > 0, 'a frame size needs a clip size and a frame count');
  const floor = Math.min(width, FRAME_MAX_WIDTH);
  const budgeted = Math.floor(Math.sqrt((FRAME_CALL_PIXEL_BUDGET / count) * (width / height)));
  const longEdge = Math.floor(FRAME_MAX_LONG_EDGE * Math.min(1, width / height));
  const w = Math.max(floor, Math.min(budgeted, width, longEdge));
  return w - (w % 2);
}
/** One Anthropic motion call's ceiling: a rubric read over 160+ frames takes longer than one image. */
export const MOTION_ANTHROPIC_CALL_MS = 300_000;
/** The reasoning effort the Anthropic frame seat is called with, and the one its worker-run row records. */
const ANTHROPIC_FRAME_EFFORT = 'low';

const FONT_CANDIDATES = ['/System/Library/Fonts/Helvetica.ttc', '/System/Library/Fonts/Supplemental/Arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];
/** The font the time stamps are drawn in: ASSAY_MOTION_FONT, else the first system font present. Throws when there is none. */
function stampFont(): string {
  const font = [process.env.ASSAY_MOTION_FONT, ...FONT_CANDIDATES].find((f): f is string => !!f && existsSync(f));
  if (!font) throw new Error('no font to stamp frame times with (set ASSAY_MOTION_FONT)');
  return font;
}

const run = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
const sha16 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

export interface ClipInfo { fps: number; durationS: number; frames: number; width: number; height: number }

/** The clip's frame rate, length, frame count and size, from ffprobe. Throws on a file ffprobe cannot read as video. */
export function probeClip(file: string): ClipInfo {
  const out = JSON.parse(run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate,r_frame_rate,nb_frames,width,height:format=duration', '-of', 'json', file])) as
    { streams?: { avg_frame_rate?: string; r_frame_rate?: string; nb_frames?: string; width?: number; height?: number }[]; format?: { duration?: string } };
  const s = out.streams?.[0];
  if (!s) throw new Error(`${file}: no video stream`);
  const rate = (r?: string) => { const [n, d] = String(r ?? '').split('/').map(Number); return n && d ? n / d : NaN; };
  const fps = Number.isFinite(rate(s.avg_frame_rate)) ? rate(s.avg_frame_rate) : rate(s.r_frame_rate);
  const durationS = Number(out.format?.duration);
  if (!(fps > 0) || !(durationS > 0) || !(Number(s.width) > 0) || !(Number(s.height) > 0)) throw new Error(`${file}: ffprobe gave no frame rate, length or size`);
  const frames = Number(s.nb_frames) > 0 ? Number(s.nb_frames) : Math.round(durationS * fps);
  return { fps, durationS, frames, width: Number(s.width), height: Number(s.height) };
}

export type Sampling = { ok: true; step: number; rate: number; count: number } | { ok: false; reason: string };

/**
 * Which source frames a frame seat sees: every `step`-th, the largest step that keeps at least MIN_MOTION_FPS a real
 * second, so the frames are evenly spaced in time (30 fps → every 3rd, 10 a second; 24 fps → every 3rd, 8 a second).
 * Not ok when the source has fewer than MIN_MOTION_FPS pictures a second, or the clip needs more frames than a seat takes. Pure.
 */
export function motionSampling(fps: number, durationS: number, maxFrames = FRAME_SEAT_MAX_FRAMES): Sampling {
  if (!(fps > 0) || !(durationS > 0)) return { ok: false, reason: 'the clip has no frame rate or length' };
  if (fps < MIN_MOTION_FPS) return { ok: false, reason: `the clip has ${+fps.toFixed(2)} pictures a second, under the ${MIN_MOTION_FPS} a real second a seat must see` };
  const step = Math.max(1, Math.floor(fps / MIN_MOTION_FPS));
  const rate = fps / step;
  const count = Math.ceil(Math.round(durationS * fps) / step);
  if (count > maxFrames) return { ok: false, reason: `the clip needs ${count} frames at ${+rate.toFixed(2)} a second, over the ${maxFrames} one seat call takes` };
  return { ok: true, step, rate, count };
}

export type FrameEvidence = { ok: true; frames: { path: string; t: number }[]; rate: number; step: number; sourceFps: number; durationS: number } | { ok: false; reason: string };

/** Entries live in the owner-only LifeOS cache, never a fixed name on the shared OS temp dir another account could plant into. */
function cacheDirFor(file: string, tag: string, root?: string): string {
  return join(root ?? cacheDir('lifeos-assay-motion'), `${sha16(readFileSync(file))}-${tag}`);
}

/**
 * A cache entry is written in a sibling dir and renamed into place only once complete, so a half-cut entry is never read.
 * Keep complete entries available for concurrent readers. Discard the new cut when the cache key already
 * has a complete entry for the same bytes. A directory without a marker is never live (entries appear only by
 * rename), so it is moved aside, never deleted in place.
 */
export function publishCacheEntry(tmp: string, dir: string): void {
  invariant(existsSync(join(tmp, 'complete')), 'only a finished cut is published');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (existsSync(join(dir, 'complete'))) { rmSync(tmp, { recursive: true, force: true }); return; }
    try { renameSync(tmp, dir); return; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw e;
      // Lost the race to another publisher (it now holds complete), or a stale half entry sits there: move that aside.
      if (!existsSync(join(dir, 'complete'))) { try { renameSync(dir, `${dir}.stale-${process.pid}-${Date.now()}`); } catch { /* another process moved it */ } }
    }
  }
  invariant(existsSync(join(dir, 'complete')), 'a motion cache entry is published after three attempts');
  rmSync(tmp, { recursive: true, force: true });
}

/**
 * The clip as ordered individual frames for a frame seat: every `step`-th source frame, scaled to frameWidth() (the
 * call's pixel budget over its frame count), each stamped with its real time and named f<index>_t<seconds>.jpg. Cached by the clip's bytes.
 */
export function frameEvidence(file: string, o: { maxFrames?: number; cacheRoot?: string } = {}): FrameEvidence {
  const info = probeClip(file);
  const s = motionSampling(info.fps, info.durationS, o.maxFrames ?? FRAME_SEAT_MAX_FRAMES);
  if (!s.ok) return s;
  const width = frameWidth(info.width, info.height, s.count);
  const dir = cacheDirFor(file, `frames-s${s.step}-w${width}`, o.cacheRoot);
  const listing = () => readdirSync(dir).filter((f) => /^f\d{5}_t\d+\.\d{3}\.jpg$/.test(f)).sort();
  if (!existsSync(join(dir, 'complete'))) {
    const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(tmp, { recursive: true });
    const fontsize = Math.max(10, Math.round(Math.min(width, FRAME_MAX_WIDTH) / 24));
    const vf = [
      'setpts=PTS-STARTPTS',
      `select='not(mod(n\\,${s.step}))'`,
      `scale=${width}:-2`,
      `drawtext=fontfile=${stampFont()}:text='t=%{pts\\:flt}s':x=4:y=4:fontsize=${fontsize}:fontcolor=white:box=1:boxcolor=black@0.6`,
    ].join(',');
    run('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-an', '-vf', vf, '-fps_mode', 'passthrough', '-q:v', '3', join(tmp, 'raw%05d.jpg')]);
    const raw = readdirSync(tmp).filter((f) => f.startsWith('raw')).sort();
    // ffprobe's frame count and the cut can differ by a frame at the clip's end; more than that is a cut gone wrong.
    if (Math.abs(raw.length - s.count) > 1) { rmSync(tmp, { recursive: true, force: true }); throw new Error(`${file}: cut ${raw.length} frames, expected ${s.count}`); }
    raw.forEach((f, i) => renameSync(join(tmp, f), join(tmp, `f${String(i + 1).padStart(5, '0')}_t${((i * s.step) / info.fps).toFixed(3)}.jpg`)));
    writeFileSync(join(tmp, 'complete'), String(raw.length));
    publishCacheEntry(tmp, dir);
  }
  const names = listing();
  invariant(names.length > 0 && names.length === Number(readFileSync(join(dir, 'complete'), 'utf8')), 'a motion frame cache holds exactly the frames it recorded');
  const frames = names.map((n) => ({ path: join(dir, n), t: Number(n.match(/_t(\d+\.\d{3})\.jpg$/)![1]) }));
  for (let i = 1; i < frames.length; i++) invariant(frames[i]!.t > frames[i - 1]!.t, 'motion frames are in strictly increasing time order');
  return { ok: true, frames, rate: s.rate, step: s.step, sourceFps: info.fps, durationS: info.durationS };
}

export type SlowedEvidence = { ok: true; file: string; factor: number; rate: number; durationS: number } | { ok: false; reason: string };

/**
 * The clip for a video seat on the plan: slowed by `factor` (the frame seats' rate over the plan's one picture a second),
 * so the plan's sampler sees the same evenly spaced pictures, at least MIN_MOTION_FPS a real second. Every source frame is
 * kept and stamped with its real time before the slowing. Cached by the clip's bytes.
 */
export function slowedClipEvidence(file: string, o: { cacheRoot?: string } = {}): SlowedEvidence {
  const info = probeClip(file);
  const s = motionSampling(info.fps, info.durationS, Number.POSITIVE_INFINITY);
  if (!s.ok) return s;
  const factor = s.rate / PLAN_VIDEO_SAMPLE_FPS;
  invariant(factor * PLAN_VIDEO_SAMPLE_FPS >= MIN_MOTION_FPS, 'the slowed clip puts at least MIN_MOTION_FPS real-time pictures in each plan-sampled second');
  const dir = cacheDirFor(file, `slow-x${+factor.toFixed(4)}`, o.cacheRoot);
  const out = join(dir, 'slowed.mp4');
  if (!existsSync(join(dir, 'complete'))) {
    const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(tmp, { recursive: true });
    const fontsize = Math.max(10, Math.round(Math.min(info.width, 854) / 24));
    const vf = [
      'setpts=PTS-STARTPTS',
      `drawtext=fontfile=${stampFont()}:text='real t=%{pts\\:flt}s':x=4:y=4:fontsize=${fontsize}:fontcolor=white:box=1:boxcolor=black@0.6`,
      `setpts=${+factor.toFixed(4)}*PTS`,
      "scale='min(854,iw)':-2",
    ].join(',');
    run('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-an', '-vf', vf, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', join(tmp, 'slowed.mp4')]);
    const slowed = probeClip(join(tmp, 'slowed.mp4')).durationS;
    if (Math.abs(slowed - info.durationS * factor) > Math.max(1, factor / info.fps * 2)) { rmSync(tmp, { recursive: true, force: true }); throw new Error(`${file}: slowed clip runs ${slowed.toFixed(2)} s, expected ${(info.durationS * factor).toFixed(2)} s`); }
    writeFileSync(join(tmp, 'complete'), String(slowed));
    publishCacheEntry(tmp, dir);
  }
  invariant(existsSync(out), 'a slowed-clip cache entry holds its video');
  return { ok: true, file: out, factor, rate: s.rate, durationS: info.durationS };
}

const fmt = (n: number) => String(+n.toFixed(2));

/** What a frame seat is told about the evidence it sees. Pure. */
export function framesEvidenceBlock(frames: { t: number }[], rate: number, step: number, sourceFps: number): string {
  return `\n\n## MOTION EVIDENCE\nThe IMAGE to grade is one moving clip, shown as ${frames.length} individual frames attached in time order. They are sampled evenly at ${fmt(rate)} frames per real second (one every ${(1 / rate).toFixed(3)} s${step > 1 ? `, every ${step}th frame of the ${fmt(sourceFps)} fps source` : ', every frame of the source'}), so together they show the clip in motion; this is not a contact sheet. Each frame is stamped in its corner with its real time, and the list below gives the same times. Because the frames are evenly spaced in time, how far a body part moves from one frame to the next shows its speed there. Frame timing (held or repeated pictures, the playback speed) cannot be seen at this spacing; it is measured by code and given below.\nFrames: ${frames.map((f, i) => `${i + 1}: t=${f.t.toFixed(3)} s`).join(' · ')}`;
}

/** What a video seat is told about the slowed clip it watches. Pure. */
export function videoEvidenceBlock(factor: number, rate: number, durationS: number): string {
  return `\n\n## MOTION EVIDENCE\nThe IMAGE to grade is one moving clip, given as a video of ${durationS.toFixed(1)} real seconds. It is slowed to 1/${fmt(factor)} speed, so each real second plays over ${fmt(factor)} seconds and you see about ${fmt(rate)} pictures per real second. The stamp in the corner is the clip's real time. Judge speed, timing and spacing in real time, as the clip plays at full speed: the slowing is ours, so never count it as slowness, floatiness, slow motion or held frames. Frame timing (held or repeated pictures, the playback speed) is measured by code and given below.`;
}

/** Same clip, same timing: one measurement per clip file per process, shared by every trial and seat. */
const timingMemo = new Map<string, FrameTiming>();
function measuredTiming(clip: string, deps: MotionDeps): FrameTiming | null {
  if (deps.timing) return deps.timing(clip);
  const s = statSync(clip);
  const key = `${clip}:${s.size}:${s.mtimeMs}`;
  const hit = timingMemo.get(key);
  if (hit) return hit;
  try { const t = frameTiming(clip); timingMemo.set(key, t); return t; }
  catch { return null; }
}

const SAMPLES_ARE_SPARSE = 'The pictures you are shown are a sparse sample, too far apart to show frame timing: two samples that look alike are a body moving slowly or standing still, never a held, stepped, stuttering, dropped or repeated picture, and a speed that seems to change between samples is the creature\'s own movement, not the playback.';

/**
 * What every seat is told about the clip's frame timing (ISC-26): the code tier's measurement, stated as a fact the seat must
 * not contradict. Sparse visual samples cannot resolve repeated frames accurately. Pure.
 */
export function timingFactBlock(t: FrameTiming | null): string {
  if (!t) return `\n\n## FRAME TIMING (not measured)\nThe clip's frame timing could not be measured. ${SAMPLES_ARE_SPARSE} So say nothing about held, stepped, stuttering, dropped or repeated frames or the playback speed; judge timing only as the creature's own movement: its spacing, easing, weight and rhythm.`;
  const how = `The clip's frame timing was measured by code from every one of its ${t.frames} frames at ${fmt(t.fps)} fps, not from the pictures you see.`;
  const faults = [
    ...(t.held ? [`held pictures (the longest picture is held ${t.longestHoldS.toFixed(3)} s and there are ${t.distinctPerS.toFixed(1)} distinct pictures a second, where an even clip holds no picture longer than ${MAX_HOLD_S} s and shows at least ${MIN_DISTINCT_PER_S} a second)`] : []),
    ...(t.wandering ? [`a wandering playback speed (frames repeat at irregular intervals, cadence spread ${t.cadence!.cv.toFixed(2)} where an even clip stays under ${MAX_CADENCE_CV}), so the clip speeds up and slows down under the picture`] : []),
  ];
  const fact = faults.length
    ? `The clip has a timing fault in the clip itself: ${faults.join(', and ')}. This is stepped or uneven timing, and the rubric's rule on stepped timing applies to it.`
    : `The clip plays at an even speed: ${t.distinctPerS.toFixed(1)} distinct pictures a second, no picture held longer than ${t.longestHoldS.toFixed(3)} s${t.cadence ? ', and any repeated frames come at a steady cadence (a steady frame-rate conversion, not a fault)' : ''}. Its frame timing has no fault: never report or score down held, stepped, stuttering, dropped or repeated frames or an uneven playback speed in it.`;
  return `\n\n## FRAME TIMING (measured by code, a fact)\n${how} ${fact} Never contradict it. ${SAMPLES_ARE_SPARSE} Judge timing only as the creature's own movement: its spacing, easing, weight and rhythm.`;
}

const FRAMES_SYSTEM = `You are a motion judge. The frames of one video clip are attached to the user message, in time order. Look at all of them, in order, before answering, then answer exactly as the user message asks. If no frames are visible to you, reply with exactly ${IMAGE_UNAVAILABLE} and nothing else.`;
const FRAMES_PREAMBLE = 'The attached images are the frames of one video clip, in time order. Look at all of them, in order, before answering.\n\n';

/** The verdict a video seat returns, as a Gemini responseSchema: the same fields parseVisionRubricVerdict reads. */
export const MOTION_VERDICT_SCHEMA = {
  type: 'OBJECT',
  properties: { elements: { type: 'ARRAY', items: { type: 'STRING' } }, score: { type: 'INTEGER' }, pass: { type: 'BOOLEAN' }, reason: { type: 'STRING' } },
  required: ['elements', 'score', 'pass', 'reason'],
  propertyOrdering: ['elements', 'score', 'pass', 'reason'],
};

export interface MotionDeps {
  /** One frame-seat call: the frames in order and the prompt. Default: Anthropic through Inference.ts, OpenAI through codex. */
  frameSeat?: (provider: 'openai' | 'anthropic', frames: string[], prompt: string, opts: { allowIdentity: boolean; publicMaterial: boolean }) => Promise<VisionResponse>;
  /** One video-seat call. Default: Google through judgeVideo (the plan first, the key as the recorded fallback). */
  videoSeat?: (file: string, prompt: string, opts: { allowIdentity: boolean; publicMaterial: boolean }) => Promise<VisionResponse>;
  /** The video transport the default video seat uses (tests). */
  judgeVideo?: (file: string, opts: VideoJudgeOpts) => Promise<VideoJudgeResult>;
  /** Frames one frame-seat call carries (tests). */
  maxFrames?: number;
  inference?: (o: InferenceOptions) => Promise<InferenceResult>;
  codex?: typeof runCodexOnSubscription;
  /** Where each frame-seat call's worker-run row goes (tests). Default: Replay, through recordWorkerRun. */
  record?: (run: WorkerRun) => string;
  cacheRoot?: string;
  /** The clip's frame timing (tests). Default: FrameTiming's measurement of every frame, once per clip file. */
  timing?: (clip: string) => FrameTiming;
}

/**
 * One worker-run row per frame-seat call (ISC-475), the record the Google seat already leaves through AgyCall: runner, the
 * model asked for and the one that answered, and plan or key in the slug (`plan-motionjudge-<seat>` on a subscription,
 * `key-motionjudge-<seat>` with verdict `key` on an API key), so "is any judge still on the key" is one Replay query.
 */
function recordSeatCall(deps: MotionDeps, seat: 'openai' | 'anthropic', onKey: boolean, ok: boolean, model: string, observed: string | null, started: number, effort?: string): void {
  // The effort the call was given and nothing else: a seat whose call names none (the codex seat) records none.
  const row: WorkerRun = { agent: 'MotionJudge', runner: seat === 'openai' ? 'codex' : 'claude', model, observed_model: observed, ...(effort ? { effort } : {}), sandbox: 'read-only',
    slug: `${onKey ? 'key' : 'plan'}-motionjudge-${seat}`, verdict: onKey ? 'key' : ok ? 'success' : 'error', duration_ms: Date.now() - started, tokens: null };
  (deps.record ?? recordWorkerRun)(row);
}

/** Anthropic and OpenAI frame seats on the subscriptions. Neither falls back to another vendor. */
async function realFrameSeat(provider: 'openai' | 'anthropic', frames: string[], prompt: string, o: { publicMaterial: boolean }, deps: MotionDeps): Promise<VisionResponse> {
  assertEvaluatorVendor(provider, 'Assay.MotionJudge', o.publicMaterial ? 'public' : 'private');
  const started = Date.now();
  if (provider === 'openai') {
    // codex exec on the ChatGPT subscription login; runCodexOnSubscription never uses an API key.
    const r = await (deps.codex ?? runCodexOnSubscription)(FRAMES_PREAMBLE + prompt, CROSS_VENDOR.openaiJudge, OPENAI_VISION_TIMEOUT_MS, frames);
    recordSeatCall(deps, 'openai', false, r.ok, CROSS_VENDOR.openaiJudge, null, started);
    // Never include provider error bodies: they may echo private request content.
    if (!r.ok) throw new Error(/^Timeout/.test(r.error) ? `OpenAI motion (codex) timed out after ${OPENAI_VISION_TIMEOUT_MS / 1000} s` : 'OpenAI motion (codex) failed');
    return { text: r.output };
  }
  for (let attempt = 1; ; attempt++) {
    const result = await (deps.inference ?? inference)({ systemPrompt: FRAMES_SYSTEM, userPrompt: prompt, level: ANTHROPIC_JUDGE_LEVEL, effort: ANTHROPIC_FRAME_EFFORT, vendor: 'anthropic', allowVendorFallback: false, imagePaths: frames, timeout: MOTION_ANTHROPIC_CALL_MS });
    recordSeatCall(deps, 'anthropic', result?.vendor === 'anthropic-api', !!result?.success, anthropicJudgeModel(), typeof result?.executedModel === 'string' ? result.executedModel : null, started, ANTHROPIC_FRAME_EFFORT);
    if (!result || typeof result.success !== 'boolean') throw new Error('Anthropic motion: malformed inference result');
    if (!result.success) throw new Error(`Anthropic motion: ${result.error ?? 'call failed'}`);
    if (result.vendor !== undefined && result.vendor !== 'anthropic') throw new Error(`Anthropic motion: answered by vendor ${result.vendor}, refused`);
    const text = typeof result.output === 'string' ? result.output.trim() : '';
    if (!text) throw new Error('Anthropic motion returned no text');
    if (text === IMAGE_UNAVAILABLE) {
      if (attempt < IMAGE_UNAVAILABLE_ATTEMPTS) continue;
      throw new Error(`Anthropic motion: the judge could not see the frames (${attempt} attempts)`);
    }
    return { text, ...(typeof result.executedModel === 'string' && result.executedModel ? { executed_model: result.executedModel } : {}) };
  }
}

/** The Google video seat: judgeVideo with no fps, so the plan serves it and the key stays the recorded fallback (ISC-469). */
async function realVideoSeat(file: string, prompt: string, o: { publicMaterial: boolean }, deps: MotionDeps): Promise<VisionResponse> {
  const r = await (deps.judgeVideo ?? judgeVideoOnPlanFirst)(file, { prompt, schema: MOTION_VERDICT_SCHEMA, caller: 'MotionJudge', publicMaterial: o.publicMaterial });
  return { text: typeof r.parsed === 'object' && r.parsed !== null ? JSON.stringify(r.parsed) : r.text, ...(r.executedModel ? { executed_model: r.executedModel } : {}) };
}

function requestedModel(seat: MotionSeat): string {
  return seat === 'openai' ? CROSS_VENDOR.openaiJudge : seat === 'anthropic' ? anthropicJudgeModel() : CROSS_VENDOR.gemini;
}

type SeatEvidence = { seat: MotionSeat; kind: 'frames'; frames: string[]; rate: number; block: string } | { seat: MotionSeat; kind: 'video'; file: string; rate: number; factor: number; block: string };

/**
 * One motion-rubric verdict on one clip from every seat: a case passes only when every seat passes, its score is the
 * lowest seat's, and any seat that cannot be shown the clip in motion, or gives no verdict, leaves the assert with no
 * verdict (unavailable), never a score. Same contract as VisionJudge.judgeImageRubric, so ImageEvalRunner's trial and
 * threshold logic runs unchanged over it.
 */
export async function judgeMotionRubric(clip: string, rubric: string, anchors?: Record<string, string>, opts: { weight?: number; threshold?: number; allowIdentity?: boolean; reference?: string; suite?: string; publicMaterial?: boolean; seats?: readonly MotionSeat[] } = {}, deps: MotionDeps = {}): Promise<AssertResult> {
  const weight = opts.weight ?? 1;
  const threshold = opts.threshold ?? 0.6;
  const allowIdentity = opts.allowIdentity ?? false;
  const publicMaterial = opts.publicMaterial ?? false;
  const none = (reason: string): AssertResult => ({ type: 'vision-rubric', passed: false, score: 0, reason, weight, unavailable: true });
  try {
    guardVisionRequest(clip, allowIdentity);
    const seats = resolveMotionSeats(opts.seats);
    if (!seats) return none('judge error: motion seats must be a non-empty list of distinct seats (google, openai, anthropic)');
    // Every seat's evidence first: a seat that cannot be shown the clip moving stops the assert before anyone is asked.
    let frames: FrameEvidence | undefined;
    let slowed: SlowedEvidence | undefined;
    const evidence: SeatEvidence[] = [];
    const cannot: string[] = [];
    for (const seat of seats) {
      if (SEAT_SHOWN[seat] === 'frames') {
        frames ??= frameEvidence(clip, { maxFrames: deps.maxFrames, cacheRoot: deps.cacheRoot });
        if (!frames.ok) { cannot.push(`${seat}: ${frames.reason}`); continue; }
        evidence.push({ seat, kind: 'frames', frames: frames.frames.map((f) => f.path), rate: frames.rate, block: framesEvidenceBlock(frames.frames, frames.rate, frames.step, frames.sourceFps) });
      } else {
        slowed ??= slowedClipEvidence(clip, { cacheRoot: deps.cacheRoot });
        if (!slowed.ok) { cannot.push(`${seat}: ${slowed.reason}`); continue; }
        evidence.push({ seat, kind: 'video', file: slowed.file, rate: slowed.rate, factor: slowed.factor, block: videoEvidenceBlock(slowed.factor, slowed.rate, slowed.durationS) });
      }
    }
    if (cannot.length) return none(`evaluator unavailable: the clip cannot be shown in motion to ${cannot.join('; ')}`);
    const base = buildVisionRubricPrompt(rubric, anchors, opts.reference, opts.threshold);
    const timing = timingFactBlock(measuredTiming(clip, deps));
    const ask = (e: SeatEvidence): Promise<VisionResponse> => e.kind === 'frames'
      ? (deps.frameSeat ?? ((p, f, pr, o) => realFrameSeat(p, f, pr, o, deps)))(e.seat as 'openai' | 'anthropic', e.frames, base + e.block + timing, { allowIdentity, publicMaterial })
      : (deps.videoSeat ?? ((f, pr, o) => realVideoSeat(f, pr, o, deps)))(e.file, base + e.block + timing, { allowIdentity, publicMaterial });
    const attempt = async (e: SeatEvidence) => {
      // An unparseable reply is re-asked once, as on the image panel; a second miss names what came back.
      let response = await ask(e);
      let verdict = parseVisionRubricVerdict(response.text);
      if (!verdict) { response = await ask(e); verdict = parseVisionRubricVerdict(response.text); }
      if (!verdict) throw new Error(`${e.seat} judge returned unparseable verdict twice (last reply ${response.text.length} chars: ${JSON.stringify(response.text.slice(0, 120))})`);
      const unknown = /^unknown:/i.test(verdict.reason.trim());
      const score = unknown ? 0 : Math.max(0, Math.min(1, (verdict.score - 1) / 4));
      return { e, verdict, score, passed: !unknown && verdict.passed && score >= threshold, executed: response.executed_model };
    };
    const settled = await Promise.allSettled(evidence.map(attempt));
    const failed = settled.flatMap((r, i) => r.status === 'rejected' ? [`${evidence[i]!.seat}: ${(r.reason as Error)?.message ?? String(r.reason)}`] : []);
    if (failed.length) return none(`judge error: motion panel incomplete (${failed.join('; ')})`);
    const got = settled.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof attempt>>>).value);
    const panel = got.map((g) => ({
      provider: g.e.seat, requested_model: requestedModel(g.e.seat), ...(g.executed ? { executed_model: g.executed } : {}),
      score: g.score, passed: g.passed, raw_score: g.verdict.score, reason: g.verdict.reason,
      evidence: g.e.kind === 'frames' ? { kind: 'frames' as const, rate: g.e.rate, frames: g.e.frames.length } : { kind: 'video' as const, rate: g.e.rate, factor: g.e.factor },
    }));
    return {
      type: 'vision-rubric', passed: got.every((g) => g.passed), score: Math.min(...got.map((g) => g.score)), weight,
      reason: got.map((g) => `${g.e.seat} (${g.e.kind}, ${fmt(g.e.rate)}/s): ${g.verdict.reason || 'No reason supplied'} [score ${g.verdict.score}/5; model pass ${g.verdict.passed}; threshold ${threshold}]`).join(' | '),
      judge: { provider: 'panel', requested_model: got.map((g) => requestedModel(g.e.seat)).join('+'), panel },
    };
  } catch (e) {
    return none(`judge error: ${(e as Error).message}`);
  }
}
