#!/usr/bin/env bun
/**
 * VisualRubric — an anchored rubric judged by seats that SEE the subject move. It is how an ISA `## Evals` rubric whose
 * subject is visual gets graded (Bunker's rubric child calls it; VisualSubject.ts says what counts as visual), and how a
 * caller grades clips by hand.
 *
 * Every seat watches motion (motion calibration: OpenAI and Anthropic reading a 16-frame
 * sheet spread over the clip could not see timing, missed pulsing speed and read cuts, dissolves and motion blur as a
 * broken body, while Gemini watching the video at 12 frames a second worked):
 *   openai, anthropic  dense ordered frames in ONE call: the clip's video cut into timestamped sheets at VIDEO_SEAT_FPS
 *                      frames a real second (fewer only to fit MAX_SHEETS_PER_CALL, never under MIN_SEAT_FPS), or the
 *                      manifest's own frame sheets; through VisionJudge.judgeImageRubric, one vendor per seat.
 *   gemini             the video through VideoJudge.judgeVideo on the Antigravity plan. The plan samples about one frame
 *                      a second and cannot be asked for more, and a frame rate on the key is paid per call, so it gets a
 *                      copy slowed to 1/VIDEO_SEAT_FPS: one frame a second of the copy is VIDEO_SEAT_FPS moments of each
 *                      real second, and the prompt says so.
 *
 * Code first: a clip whose video does not change between frames fails at level 1 before any seat is asked.
 *
 * Verdict. Each seat answers TRIALS times (one call moves a score by a point); its score is the median of the trials it
 * answered, and its spread and whether the trials straddle the bar are reported. A seat that answered no more than half
 * its trials (an error, nothing, an unparseable verdict twice, or UNKNOWN) is unavailable, never a pass. A clip reads
 * its lowest seat and passes only when every seat passes and two vendors answered; the rubric reads its weakest clip. Any
 * fail is a fail even beside an unavailable seat (the lowest can only go lower); otherwise anything unavailable makes
 * the result unavailable.
 *
 *   bun VisualRubric.ts --subject <manifest.json | media...> --dimension <d> --rubric "..." --anchors '{"1":"..",...}'
 *       [--threshold 0.6] [--trials 3] [--public] [--json] [--no-record]      exit 0 pass · 1 fail · 2 unavailable · 64 usage
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { judgeVideo } from '../../../LIFEOS/ASSAY/VideoJudge.ts';
import { invariant } from '../../../LIFEOS/TOOLS/Invariant.ts';
import { getClaudeDir } from '../../../LIFEOS/TOOLS/Paths';
import type { VisionResponse } from './OpenAIVision.ts';
import { buildVisionRubricPrompt, judgeImageRubric, parseVisionRubricVerdict, type VisionProvider } from './VisionJudge.ts';
import { clipsOfDirect, isMediaPath, parseVisualText, resolveVisualSubject, type VisualClip, type VisualSubject } from './VisualSubject.ts';

/** Moments of each real second every seat sees. The renderer floor creature-motion set for its sheets. */
export const VIDEO_SEAT_FPS = 10;
/** Below this a seat is not worth asking: a limb between two contacts is missed. */
export const MIN_SEAT_FPS = 4;
/** What the plan samples per second of the file it reads. */
export const PLAN_SAMPLE_FPS = 1;
/** The longest slowed copy the video seat is handed. */
export const MAX_SLOWED_SECONDS = 900;
/** A frame sheet is a 4x3 grid of timestamped frames; an image seat reads at most this many sheets in its one call. */
export const FRAMES_PER_SHEET = 12;
export const MAX_SHEETS_PER_CALL = 8;
/** Calls per seat; the seat's score is their median. */
export const TRIALS = 3;
/** Every seat answers an integer 1-5 (VISION_RUBRIC_SYSTEM). A rubric on fewer levels has its anchors placed on that
 * ladder (level L of S at 1 + 4(L-1)/(S-1)), the levels between them unwritten; more than five cannot be placed. */
export const SEAT_SCALE = 5;
export const MAX_VISUAL_SCALE = 5;
/** Motion probe: frames are compared at PROBE_WIDTH x PROBE_HEIGHT grey, PROBE_FPS a second, a pixel "changes" past PROBE_DELTA. */
export const PROBE_WIDTH = 320;
export const PROBE_HEIGHT = 180;
export const PROBE_FPS = 5;
export const PROBE_DELTA = 4;
/** A video whose largest frame-to-frame change touches fewer pixels than this share is held still. A frame counter or a
 * caption changes more than this, so only a truly frozen picture trips it; anything subtler is the seats' to judge. */
export const STILL_FRACTION = 0.0005;
/** Seat calls in flight at once. */
export const PARALLEL = 8;
const FFMPEG_TIMEOUT_MS = 5 * 60_000;
export type SeatId = 'openai' | 'anthropic' | 'gemini';
export const SEAT_VENDOR: Record<SeatId, string> = { openai: 'openai', anthropic: 'anthropic', gemini: 'google' };

export type Status = 'pass' | 'fail' | 'unavailable';
export interface VisualRubricSpec { dimension: string; rubric: string; anchors: Record<string, string>; threshold?: number }
/** One trial of one seat. */
export interface Part { trial: number; status: Status; level: number | null; score: number | null; reason: string; requested_model?: string; executed_model?: string }
export interface SeatVerdict {
  seat: SeatId; vendor: string; sees: string; status: Status; level: number | null; score: number | null; reason: string;
  /** Trials answered of those asked; the level spread across the answered ones; whether they fell on both sides of the bar. */
  answered: number; spread: number | null; split: boolean; parts: Part[];
}
export interface MotionMeasure { frames: number; max_changed: number; mean_changed: number; still: boolean }
export interface ClipVerdict { clip: string; kind: VisualClip['kind']; status: Status; level: number | null; score: number | null; reason: string; motion?: MotionMeasure; seats: SeatVerdict[] }
export interface VisualRubricResult {
  dimension: string; status: Status; score: number | null; level: number | null; scale: number; threshold: number; trials: number;
  weakest: string | null; vendors: string[]; max_spread: number | null; split: string[]; reason: string; clips: ClipVerdict[]; made: string;
}

/** Test seams. Each default is the real transport or tool. */
export interface VisualDeps {
  /** One image seat call (VisionJudge's request seam): the vendor, the images in order, the full prompt. */
  imageRequest?: (provider: VisionProvider, files: string | string[], prompt: string) => Promise<VisionResponse>;
  /** One video seat call: the (slowed) video, the prompt, the response schema. */
  videoRequest?: (file: string, prompt: string, schema: Record<string, unknown>) => Promise<{ text: string; requested_model?: string; executed_model?: string }>;
  measure?: (video: string) => Promise<MotionMeasure>;
  slow?: (video: string, factor: number, out: string) => Promise<void>;
  duration?: (video: string) => Promise<number>;
  frameSheets?: (video: string, fps: number, outDir: string) => Promise<string[]>;
}
export interface JudgeOpts { publicMaterial?: boolean; concurrency?: number; trials?: number }

/** A normalized 0..1 score as a level on the rubric's own scale. Pure. */
export const levelOn = (score: number, scale: number): number => Math.round(score * (scale - 1) + 1);

/** The rubric's anchors placed on the seats' 1-5 ladder, or why they cannot be. Pure. */
export function seatAnchors(anchors: Record<string, string>): { scale: number; anchors: Record<string, string> } | { error: string } {
  const keys = Object.keys(anchors);
  const scale = keys.length;
  const want = Array.from({ length: scale }, (_, i) => String(i + 1));
  if (scale < 2 || scale > MAX_VISUAL_SCALE || want.some((k) => !anchors[k]?.trim())) {
    return { error: `a visual rubric anchors every level 1..N with N from 2 to ${MAX_VISUAL_SCALE}; this one anchors ${keys.sort().join(', ') || 'nothing'}` };
  }
  if (scale === SEAT_SCALE) return { scale, anchors };
  const placed: Record<string, string> = {};
  for (const k of want) placed[String(Math.round(1 + ((SEAT_SCALE - 1) * (Number(k) - 1)) / (scale - 1)))] = anchors[k]!;
  return { scale, anchors: placed };
}

/** Weakest-wins: any fail fails at its lowest score; else any unavailable is unavailable; else pass at the lowest. Pure. */
export function combine(items: { status: Status; score: number | null }[]): { status: Status; score: number | null } {
  const seen = items.filter((i) => i.status !== 'unavailable' && i.score !== null).map((i) => i.score as number);
  if (!items.length) return { status: 'unavailable', score: null };
  if (items.some((i) => i.status === 'fail')) return { status: 'fail', score: Math.min(...seen) };
  if (items.some((i) => i.status === 'unavailable')) return { status: 'unavailable', score: null };
  return { status: 'pass', score: Math.min(...seen) };
}

/** One seat over its trials: the median of the answered trials, unavailable unless more than half answered. Pure. */
export function seatOverTrials(parts: Part[], threshold: number, scale: number): Pick<SeatVerdict, 'status' | 'score' | 'level' | 'answered' | 'spread' | 'split' | 'reason'> {
  const ok = parts.filter((p) => p.status !== 'unavailable' && p.score !== null);
  if (ok.length * 2 <= parts.length) {
    const why = parts.find((p) => p.status === 'unavailable')?.reason ?? 'no answer';
    return { status: 'unavailable', score: null, level: null, answered: ok.length, spread: null, split: false, reason: `answered ${ok.length} of ${parts.length} trials: ${why}` };
  }
  const scores = ok.map((p) => p.score as number).sort((a, b) => a - b);
  const median = scores[Math.floor((scores.length - 1) / 2)]!;
  const levels = ok.map((p) => p.level as number);
  const passes = ok.filter((p) => p.status === 'pass').length;
  const status: Status = median >= threshold && passes * 2 >= ok.length ? 'pass' : 'fail';
  const lead = ok.find((p) => p.score === median) ?? ok[0]!;
  return { status, score: median, level: levelOn(median, scale), answered: ok.length, spread: Math.max(...levels) - Math.min(...levels), split: passes > 0 && passes < ok.length,
    reason: `${lead.reason} (trials ${parts.map((p) => p.level ?? '–').join('/')})` };
}

/** The frame rate that fits a clip into one image call, or null when even MIN_SEAT_FPS does not fit. Pure. */
export function sheetFps(durationS: number): number | null {
  if (!(durationS > 0)) return null;
  const fps = Math.min(VIDEO_SEAT_FPS, Math.floor((MAX_SHEETS_PER_CALL * FRAMES_PER_SHEET) / durationS));
  return fps >= MIN_SEAT_FPS ? fps : null;
}

/** The slowdown that shows VIDEO_SEAT_FPS moments a real second, reduced toward MIN_SEAT_FPS to fit; null when nothing fits. Pure. */
export function slowFactor(durationS: number): number | null {
  if (!(durationS > 0)) return null;
  for (let f = Math.round(VIDEO_SEAT_FPS / PLAN_SAMPLE_FPS); f >= Math.round(MIN_SEAT_FPS / PLAN_SAMPLE_FPS); f--) {
    if (durationS * f <= MAX_SLOWED_SECONDS) return f;
  }
  return null;
}

/** What footage can carry that is not the subject's fault. */
const FOOTAGE_NOTE = 'Footage can carry a cut or a dissolve between shots, camera moves, motion blur and compression; none of these is a fault of the subject, so judge the subject across them.';

export function framesNote(clip: string, sheets: number, fps: number | null): string {
  const rate = fps ? `${fps} frames of each real second, ${FRAMES_PER_SHEET} to a sheet, each stamped with its time` : 'captioned with their time where the sheets carry captions';
  return `These ${sheets} image(s) are the frames of one clip ("${clip}") in time order: sheet by sheet, and within a sheet left to right, then top to bottom; ${rate}. Watch the motion through them as a sequence: judge the timing and spacing from how far the pose moves from frame to frame against the time stamps, as well as the poses themselves. ${FOOTAGE_NOTE} If every frame shows the same pose, the clip does not move.`;
}

export function videoNote(clip: string, factor: number): string {
  return `The IMAGE to grade is the attached video: one clip ("${clip}"), slowed to 1/${factor} of its real speed so that about ${factor * PLAN_SAMPLE_FPS} moments of each real second reach you. ${factor} seconds of this video are one second of real time, and any time printed on the frames is real time. Judge the motion as it looks at real speed: never call it slow, floaty or weightless because of the slowdown. ${FOOTAGE_NOTE} If the subject does not move at all, say so in the reason.`;
}

/** The video seat's answer shape: the same verdict VISION_RUBRIC_SYSTEM asks of the image seats. */
export const VIDEO_VERDICT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: { elements: { type: 'array', items: { type: 'string' } }, score: { type: 'integer' }, pass: { type: 'boolean' }, reason: { type: 'string' } },
  required: ['elements', 'score', 'pass', 'reason'],
};

// ── local tools: ffmpeg and ffprobe, argv only, bounded ─────────────────────

async function run(argv: string[], timeoutMs = FFMPEG_TIMEOUT_MS): Promise<{ code: number | null; stdout: Uint8Array; stderr: string }> {
  const p = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout: new Uint8Array(stdout), stderr };
  } finally { clearTimeout(timer); }
}

export async function videoDuration(video: string): Promise<number> {
  const r = await run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video], 60_000);
  const d = Number(new TextDecoder().decode(r.stdout).trim());
  if (r.code !== 0 || !(d > 0)) throw new Error(`ffprobe could not read the duration of ${video}`);
  return d;
}

/** How much the picture changes from frame to frame (the still check). Local; no egress. */
export async function measureMotion(video: string): Promise<MotionMeasure> {
  const r = await run(['ffmpeg', '-v', 'error', '-i', video, '-t', '120', '-an', '-vf', `fps=${PROBE_FPS},scale=${PROBE_WIDTH}:${PROBE_HEIGHT}:flags=area,format=gray`, '-f', 'rawvideo', '-']);
  if (r.code !== 0) throw new Error(`ffmpeg could not decode ${video}: ${r.stderr.trim().slice(0, 160)}`);
  const size = PROBE_WIDTH * PROBE_HEIGHT;
  const frames = Math.floor(r.stdout.length / size);
  if (frames < 1) throw new Error(`ffmpeg decoded no frames from ${video}`);
  const changes: number[] = [];
  for (let f = 1; f < frames; f++) {
    let n = 0;
    const a = (f - 1) * size, b = f * size;
    for (let i = 0; i < size; i++) if (Math.abs(r.stdout[a + i]! - r.stdout[b + i]!) > PROBE_DELTA) n++;
    changes.push(n / size);
  }
  const max = changes.length ? Math.max(...changes) : 0;
  const mean = changes.length ? changes.reduce((s, x) => s + x, 0) / changes.length : 0;
  return { frames, max_changed: max, mean_changed: mean, still: max < STILL_FRACTION };
}

/** A copy of `video` at 1/factor speed, every frame kept, no audio. */
export async function slowCopy(video: string, factor: number, out: string): Promise<void> {
  const r = await run(['ffmpeg', '-v', 'error', '-y', '-i', video, '-an', '-vf', `setpts=${factor}*PTS`, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', out]);
  if (r.code !== 0 || !existsSync(out)) throw new Error(`ffmpeg could not slow ${video}: ${r.stderr.trim().slice(0, 160)}`);
}

const SHEET_FONT = '/System/Library/Fonts/Helvetica.ttc';
/** The video cut into 4x3 sheets of frames at `fps` a real second, in order, each frame stamped with its time. */
export async function makeFrameSheets(video: string, fps: number, outDir: string): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const stamp = existsSync(SHEET_FONT) ? `,drawtext=fontfile=${SHEET_FONT}:text='%{pts\\:flt}':x=6:y=6:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6` : '';
  const r = await run(['ffmpeg', '-v', 'error', '-y', '-i', video, '-an', '-vf', `fps=${fps},scale=480:-2${stamp},tile=4x3:padding=4:color=black`, join(outDir, 'sheet-%02d.png')]);
  const sheets = existsSync(outDir) ? readdirSync(outDir).filter((f) => /^sheet-\d+\.png$/.test(f)).sort().map((f) => join(outDir, f)) : [];
  if (r.code !== 0 || !sheets.length) throw new Error(`ffmpeg could not cut frame sheets from ${video}: ${r.stderr.trim().slice(0, 160)}`);
  return sheets;
}

// ── seats ───────────────────────────────────────────────────────────────────

const UNKNOWN = /^\s*unknown:/i;

/** One trial of one image seat on the images of one clip, in one call, through VisionJudge's single-vendor rubric. */
async function imageTrial(trial: number, vendor: 'openai' | 'anthropic', files: string[], note: string, spec: VisualRubricSpec, threshold: number, scale: number, o: JudgeOpts, deps: VisualDeps): Promise<Part> {
  const config = vendor === 'openai' ? { provider: 'openai' as const, level: 'medium' as const } : { provider: 'anthropic' as const };
  const r = await judgeImageRubric(files.length === 1 ? files[0]! : files, `${note}\n\nDimension: ${spec.dimension}\n${spec.rubric}`, spec.anchors, { threshold, publicMaterial: o.publicMaterial }, {
    config, ...(deps.imageRequest ? { request: (p: VisionProvider, f: string | string[], pr: string) => deps.imageRequest!(p, f, pr) } : {}),
  });
  const judge = r.judge as { requested_model?: string; executed_model?: string } | undefined;
  const models = { ...(judge?.requested_model ? { requested_model: judge.requested_model } : {}), ...(judge?.executed_model ? { executed_model: judge.executed_model } : {}) };
  if (r.unavailable) return { trial, status: 'unavailable', level: null, score: null, reason: r.reason, ...models };
  if (UNKNOWN.test(r.reason)) return { trial, status: 'unavailable', level: null, score: null, reason: `could not see: ${r.reason}`, ...models };
  return { trial, status: r.passed ? 'pass' : 'fail', level: levelOn(r.score, scale), score: r.score, reason: r.reason, ...models };
}

/** One trial of the video seat on the (slowed) video. Unparseable twice, empty, an error or UNKNOWN is unavailable. */
async function videoTrial(trial: number, file: string, prompt: string, threshold: number, scale: number, o: JudgeOpts, deps: VisualDeps): Promise<Part> {
  const ask = deps.videoRequest ?? (async (f: string, p: string, schema: Record<string, unknown>) => {
    const r = await judgeVideo(f, { prompt: p, schema, caller: 'VisualRubric', publicMaterial: o.publicMaterial, displayName: 'clip.mp4' });
    return { text: r.text, requested_model: r.requestedModel, ...(r.executedModel ? { executed_model: r.executedModel } : {}) };
  });
  try {
    let answer = await ask(file, prompt, VIDEO_VERDICT_SCHEMA);
    let verdict = parseVisionRubricVerdict(answer.text ?? '');
    if (!verdict) { answer = await ask(file, prompt, VIDEO_VERDICT_SCHEMA); verdict = parseVisionRubricVerdict(answer.text ?? ''); }
    const models = { ...(answer.requested_model ? { requested_model: answer.requested_model } : {}), ...(answer.executed_model ? { executed_model: answer.executed_model } : {}) };
    if (!verdict) return { trial, status: 'unavailable', level: null, score: null, reason: `video seat returned no verdict twice (last reply ${(answer.text ?? '').length} chars)`, ...models };
    if (UNKNOWN.test(verdict.reason)) return { trial, status: 'unavailable', level: null, score: null, reason: `could not see: ${verdict.reason}`, ...models };
    const score = (verdict.score - 1) / (SEAT_SCALE - 1);
    return { trial, status: verdict.passed && score >= threshold ? 'pass' : 'fail', level: levelOn(score, scale), score, reason: verdict.reason, ...models };
  } catch (e) {
    return { trial, status: 'unavailable', level: null, score: null, reason: `video seat error: ${(e as Error).message.slice(0, 200)}` };
  }
}

function unavailableSeat(seat: SeatId, sees: string, reason: string): SeatVerdict {
  return { seat, vendor: SEAT_VENDOR[seat], sees, status: 'unavailable', level: null, score: null, reason, answered: 0, spread: null, split: false, parts: [] };
}

function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((res) => queue.push(res));
    active++;
    try { return await fn(); } finally { active--; queue.shift()?.(); }
  };
}

interface ClipCtx { spec: VisualRubricSpec; threshold: number; scale: number; trials: number; o: JudgeOpts; deps: VisualDeps; slot: ReturnType<typeof limiter> }

/** The images an image seat reads for a clip, in order, with the note that says what they are; or why it cannot see. */
async function imagesOf(clip: VisualClip, work: string, c: ClipCtx): Promise<{ files: string[]; note: string } | { error: string }> {
  if (clip.kind === 'image') return { files: clip.sheets, note: `This image is the image under judgment ("${clip.id}").` };
  if (clip.kind === 'set') return { files: clip.sheets, note: `These ${clip.sheets.length} images are judged together, in the order the subject names them: ${clip.sheets.map((s) => basename(s)).join(', ')}.` };
  if (clip.sheets.length && clip.sheets.length <= MAX_SHEETS_PER_CALL) return { files: clip.sheets, note: framesNote(clip.id, clip.sheets.length, null) };
  if (!clip.video) return { error: `the clip has ${clip.sheets.length} frame sheets, more than the ${MAX_SHEETS_PER_CALL} one call reads, and no video to cut denser ones from` };
  try {
    const fps = sheetFps(await (c.deps.duration ?? videoDuration)(clip.video));
    if (fps === null) return { error: `the clip is too long for ${MIN_SEAT_FPS} frames a second in ${MAX_SHEETS_PER_CALL} sheets` };
    const files = await (c.deps.frameSheets ?? makeFrameSheets)(clip.video, fps, join(work, 'sheets'));
    return { files, note: framesNote(clip.id, files.length, fps) };
  } catch (e) { return { error: (e as Error).message }; }
}

async function imageSeat(vendor: 'openai' | 'anthropic', clip: VisualClip, images: { files: string[]; note: string } | { error: string }, c: ClipCtx): Promise<SeatVerdict> {
  const sees = clip.kind === 'clip' ? 'frames in order' : clip.kind === 'set' ? 'images together' : 'image';
  if ('error' in images) return unavailableSeat(vendor, sees, images.error);
  const parts = await Promise.all(Array.from({ length: c.trials }, (_, t) => c.slot(() => imageTrial(t + 1, vendor, images.files, images.note, c.spec, c.threshold, c.scale, c.o, c.deps))));
  return { seat: vendor, vendor: SEAT_VENDOR[vendor], sees: `${sees} (${images.files.length} image${images.files.length === 1 ? '' : 's'})`, ...seatOverTrials(parts, c.threshold, c.scale), parts };
}

async function videoSeat(video: string, clip: VisualClip, work: string, c: ClipCtx): Promise<SeatVerdict> {
  let factor: number | null;
  try { factor = slowFactor(await (c.deps.duration ?? videoDuration)(video)); }
  catch (e) { return unavailableSeat('gemini', 'video', (e as Error).message); }
  if (factor === null) return unavailableSeat('gemini', 'video', `the clip is too long to slow to ${MIN_SEAT_FPS} moments a second within ${MAX_SLOWED_SECONDS} s`);
  const slowed = join(work, 'slowed.mp4');
  try { await (c.deps.slow ?? slowCopy)(video, factor, slowed); }
  catch (e) { return unavailableSeat('gemini', `video slowed 1/${factor}`, (e as Error).message); }
  const prompt = `${videoNote(clip.id, factor)}\n\n${buildVisionRubricPrompt(`Dimension: ${c.spec.dimension}\n${c.spec.rubric}`, c.spec.anchors, undefined, c.threshold)}`;
  const parts = await Promise.all(Array.from({ length: c.trials }, (_, t) => c.slot(() => videoTrial(t + 1, slowed, prompt, c.threshold, c.scale, c.o, c.deps))));
  return { seat: 'gemini', vendor: SEAT_VENDOR.gemini, sees: `video slowed 1/${factor} (${factor * PLAN_SAMPLE_FPS} moments a real second)`, ...seatOverTrials(parts, c.threshold, c.scale), parts };
}

async function judgeClip(clip: VisualClip, c: ClipCtx): Promise<ClipVerdict> {
  const base = { clip: clip.id, kind: clip.kind };
  if (clip.missing) return { ...base, status: 'unavailable', level: null, score: null, reason: `cannot be seen: ${clip.missing}`, seats: [] };
  let motion: MotionMeasure | undefined;
  if (clip.video) {
    try { motion = await (c.deps.measure ?? measureMotion)(clip.video); }
    catch (e) { return { ...base, status: 'unavailable', level: null, score: null, reason: `the video could not be read: ${(e as Error).message}`, seats: [] }; }
    if (motion.still) {
      return { ...base, status: 'fail', level: 1, score: 0, motion, seats: [],
        reason: `code: the video is held still (at most ${(motion.max_changed * 100).toFixed(3)}% of pixels change between frames, under ${STILL_FRACTION * 100}%); a clip that does not move is level 1 on every dimension` };
    }
  }
  const work = mkdtempSync(join(tmpdir(), 'visual-rubric-'));
  try {
    const images = await imagesOf(clip, work, c);
    const seats = await Promise.all([
      imageSeat('openai', clip, images, c),
      imageSeat('anthropic', clip, images, c),
      ...(clip.video ? [videoSeat(clip.video, clip, work, c)] : []),
    ]);
    const comb = combine(seats);
    const vendors = new Set(seats.filter((s) => s.status !== 'unavailable').map((s) => s.vendor));
    const lowest = seats.filter((s) => s.score !== null).sort((a, b) => (a.score ?? 0) - (b.score ?? 0))[0];
    if (comb.status === 'pass' && vendors.size < 2) {
      return { ...base, status: 'unavailable', level: null, score: null, ...(motion ? { motion } : {}), seats, reason: `only ${[...vendors].join(', ') || 'no vendor'} saw it; a clip needs seats from two vendors` };
    }
    const unavailable = seats.filter((s) => s.status === 'unavailable').map((s) => `${s.seat}: ${s.reason}`);
    const reason = comb.status === 'unavailable' ? `seat unavailable (${unavailable.join('; ')})` : `lowest seat ${lowest?.seat} at level ${lowest?.level}: ${lowest?.reason}`;
    return { ...base, status: comb.status, score: comb.score, level: comb.score === null ? null : levelOn(comb.score, c.scale), ...(motion ? { motion } : {}), seats, reason };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Judge one rubric (one dimension) over every clip of a visual subject. Never throws for a seat; a bad rubric reads unavailable. */
export async function judgeVisualRubric(subject: VisualSubject, spec: VisualRubricSpec, o: JudgeOpts = {}, deps: VisualDeps = {}): Promise<VisualRubricResult> {
  const threshold = spec.threshold ?? 0.6;
  const trials = o.trials ?? TRIALS;
  const placed = seatAnchors(spec.anchors);
  const head = { dimension: spec.dimension, threshold, trials, made: new Date().toISOString(), scale: 'error' in placed ? Object.keys(spec.anchors).length : placed.scale };
  const none = { status: 'unavailable' as const, score: null, level: null, weakest: null, vendors: [], max_spread: null, split: [], clips: [] };
  if ('error' in placed) return { ...head, ...none, reason: placed.error };
  if (!(Number.isInteger(trials) && trials >= 1)) return { ...head, ...none, reason: `trials must be a whole number of at least 1, got ${trials}` };
  if (!subject.clips.length) return { ...head, ...none, reason: 'the subject names nothing to see' };
  const ctx: ClipCtx = { spec: { ...spec, anchors: placed.anchors }, threshold, scale: placed.scale, trials, o, deps, slot: limiter(o.concurrency ?? PARALLEL) };
  const clips = await Promise.all(subject.clips.map((cl) => judgeClip(cl, ctx)));
  const comb = combine(clips);
  const seats = clips.flatMap((cl) => cl.seats);
  const vendors = [...new Set(seats.filter((s) => s.status !== 'unavailable').map((s) => s.vendor))].sort();
  const spreads = seats.map((s) => s.spread).filter((x): x is number => x !== null);
  const split = clips.flatMap((cl) => cl.seats.filter((s) => s.split).map((s) => `${cl.clip}/${s.seat}`));
  const weakest = clips.filter((cl) => cl.score !== null).sort((a, b) => (a.score ?? 0) - (b.score ?? 0))[0] ?? null;
  const per = clips.map((cl) => `${cl.clip} ${cl.seats.length ? cl.seats.map((s) => `${s.seat[0]}${s.level ?? '?'}${s.spread ? `±${s.spread}` : ''}`).join(' ') : cl.motion?.still ? 'held still' : 'unseen'} → ${cl.level ?? '?'}`).join('; ');
  const lead = comb.status === 'unavailable'
    ? `unavailable: ${clips.filter((cl) => cl.status === 'unavailable').map((cl) => `${cl.clip}: ${cl.reason}`).join('; ')}`
    : `weakest clip ${weakest?.clip} at level ${weakest?.level}: ${weakest?.reason}`;
  const shaky = split.length ? ` · trials straddle the bar on ${split.join(', ')}` : '';
  return { ...head, status: comb.status, score: comb.score, level: comb.score === null ? null : levelOn(comb.score, placed.scale), weakest: weakest?.clip ?? null, vendors,
    max_spread: spreads.length ? Math.max(...spreads) : null, split, clips,
    reason: `${lead}${shaky} · per clip, median of ${trials} trial(s) per seat, ±spread (o=openai a=anthropic g=gemini): ${per}` };
}

/** Where visual rubric run records go: Assay's results store, beside suite runs. */
export function visualResultsDir(root: string = getClaudeDir()): string {
  return join(root, 'LIFEOS', 'MEMORY', 'STATE', 'Evals-Results', 'visual-rubric');
}

/** Persist one run record (every clip, seat and trial) and return its path. */
export function recordVisualResult(result: VisualRubricResult, name: string, dir: string = visualResultsDir()): string {
  invariant(/^[A-Za-z0-9._-]+$/.test(name), `visual rubric record name must be a plain slug, got "${name}"`);
  invariant(result.status !== 'pass' || (result.clips.length > 0 && result.clips.every((c) => c.status === 'pass')), 'a passing visual rubric has every clip passing');
  invariant(result.status !== 'pass' || result.clips.every((c) => new Set(c.seats.filter((s) => s.status === 'pass').map((s) => s.vendor)).size >= 2), 'a passing visual rubric has passing seats from two vendors on every clip');
  invariant(result.clips.every((c) => c.seats.every((s) => s.status !== 'pass' || (s.score !== null && s.answered * 2 > s.parts.length))), 'a passing seat answered most of its trials and carries its score');
  const out = join(dir, name, `${result.made.replace(/[:.]/g, '-')}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  return out;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true,
    options: { subject: { type: 'string', multiple: true }, dimension: { type: 'string' }, rubric: { type: 'string' }, anchors: { type: 'string' }, threshold: { type: 'string' }, trials: { type: 'string' }, public: { type: 'boolean' }, json: { type: 'boolean' }, 'no-record': { type: 'boolean' } },
  });
  const subjects = [...(values.subject ?? []), ...positionals];
  if (!subjects.length || !values.dimension || !values.rubric || !values.anchors) {
    console.error('usage: bun VisualRubric.ts --subject <manifest.json | media...> --dimension <d> --rubric "..." --anchors \'{"1":"..",...}\' [--threshold 0.6] [--trials 3] [--public] [--json] [--no-record]');
    process.exit(64);
  }
  const cwd = process.cwd();
  let parsed;
  let baseDir = cwd;
  if (subjects.every(isMediaPath)) parsed = clipsOfDirect(subjects);
  else if (subjects.length === 1) {
    baseDir = dirname(resolve(cwd, subjects[0]!));
    parsed = parseVisualText(readFileSync(resolve(cwd, subjects[0]!), 'utf8'));
  }
  if (!parsed || 'error' in parsed) { console.error(`not a visual subject: ${parsed && 'error' in parsed ? parsed.error : 'give a manifest, or image and video files'}`); process.exit(64); }
  const subject = resolveVisualSubject(parsed, { baseDir, confineTo: cwd });
  const r = await judgeVisualRubric(subject, { dimension: values.dimension, rubric: values.rubric, anchors: JSON.parse(values.anchors), ...(values.threshold ? { threshold: Number(values.threshold) } : {}) },
    { publicMaterial: values.public, ...(values.trials ? { trials: Number(values.trials) } : {}) });
  const record = values['no-record'] ? null : recordVisualResult(r, `cli-${values.dimension.replace(/[^A-Za-z0-9._-]+/g, '-')}`);
  if (values.json) console.log(JSON.stringify({ ...r, ...(record ? { record } : {}) }, null, 2));
  else console.log(`${r.status.toUpperCase()} ${r.dimension} level ${r.level ?? '?'}/${r.scale} · ${r.reason}${record ? `\nrecord ${record}` : ''}`);
  process.exit(r.status === 'pass' ? 0 : r.status === 'fail' ? 1 : 2);
}
