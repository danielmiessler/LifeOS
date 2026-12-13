#!/usr/bin/env bun
/**
 * Verify.ts — reads the rendered file back. A clean plan proves nothing; the render does.
 *
 *   bun Verify.ts --run <slug|dir> [--check duration|format|encode|readscale|concept|frames|detail|sheet|type|presence|disclaimer|clearance|speech|loudness|pii] [--whisper-model base.en]
 *
 * Assay's video eval set (skills/Assay/Tools/VideoEval.ts) runs detail and speech from here one at a time through
 * verify(…, { only, persist: false, video }), so its partial runs never touch Out/verify.json, and reuses encodeVerdict
 * and loudnessCheck. Out/verify.json records the sha256 of the video it measured and of Script.json, so the eval stage
 * that follows takes this run's format, encode, detail, speech and pii results for those exact bytes instead of running
 * whisper and the PII upload a second time.
 *
 * Checks (all run by default; results in Out/verify.json, exit 1 on any failure):
 *   format    1920x1080, 30 fps, h264 video + aac audio
 *   duration  container duration = timeline total ± 0.5 s; a house render (below): the composition's duration plus the
 *             channel bumper it opens on, both from its steps.json, ± 0.5 s
 *   frames    one frame at every beat midpoint and 0.6 s into every chapter → Out/frames/ (for reading)
 *   sheet     the studio review pass, one look each: Out/review/contact-sheet.png (a frame every 5 s, 8 across),
 *             motion-strip.png (8 frames across every beat, one row per beat), waveform.png, spectrogram.png
 *   presence  the presence signal carries materially more accent between a frame inside a beat gap and a frame
 *             mid-word: the bars over the avatar (essay) or the signal of the presenter's badge design (voice)
 *   disclaimer voice only: with configured text, the drawn green check is in the disclaimer zone at 0.2 s and 3 s and
 *             gone by 8 s; with none, there is no check at 0.2 s
 *   clearance voice page runs only: at every word midpoint the highlighted sentence lies wholly outside the badge box
 *   speech    transcript of the rendered audio vs the script narration, WER ≤ 0.08 (Transcribe.ts: mlx_whisper, else CPU
 *             whisper base.en or --whisper-model; run beside the other checks, the detail names the engine)
 *   loudness  integrated loudness −16 ± 2 LUFS (ebur128); voice mode −14 ± 1 LUFS and true peak ≤ −0.5 dBTP
 *   pii       Explicit --check pii only: uploads the video for a VideoPiiGate report → Out/pii.json (findings are for the user; never auto-fail)
 *   encode    the encoder's own record in the stream: x264 rate control CRF at or below ENCODE_CRF_MAX (text needs a low QP)
 *   readscale voice page runs only: the reading camera never enlarges page pixels (read scale ≤ READ.maxScale)
 *   concept   voice concept runs only: every beat is a bespoke scene, no post capture was staged, and every beat-midpoint
 *             frame holds ink (more than 0.5% of the pixels off the ground in the safe box left of the badge column)
 *
 * A house render (the concept picture's engine, LIFEOS/TOOLS/HyperFrames/House) is told by its bytes: the render row for
 * them names the house composition they came from (houseCompositionOf), and there is no Out/render.json. Its checks read
 * that composition: every time lands after the channel bumper steps.json names; concept holds a whole render that lands
 * steps and ink on the composition's ground at every beat midpoint; presence holds the voice bars round the Halo card to
 * the narration; disclaimer holds the card's green check (and a lower-third, when the composition draws one) to what the
 * composition declares. Every other run is measured as before.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { isImageUrl } from "./Capture.ts";
import { cardSeconds } from "./Motion.ts";

/** The moment that shows a beat's own visual: its midpoint, or for a chapter-opening beat the midpoint of what follows the chapter card. */
export const beatFrameTime = (b: { start: number; end: number }, opensChapter: boolean): number => ((opensChapter ? Math.min(b.end - 0.25, b.start + cardSeconds) : b.start) + b.end) / 2;
import { join } from "node:path";
import { getLifeosDir } from "../../../LIFEOS/TOOLS/Paths.ts";
import { runMode, type RunMode } from "./Build.ts";
import { runPicture } from "./Lib.ts";
import { KEEP_OUT, PLATE_FOOT, SAFE } from "./Theme.ts";
import { ENCODE_CRF_MAX, FPS, HEIGHT, OUTPUT_SCALE, TARGET_LUFS, VOICE_TARGET_LUFS, VOICE_TRUE_PEAK, WIDTH, argValue, ensureDir, hasFlag, loadScript, loadTimeline, normalizeText, resolveRunDir, runPaths, writeJson, type Timeline, loadPalette, configuredFaces, houseTypeProblems, houseTypeRolesPath } from "./Lib.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { sha256File } from "../../../LIFEOS/TOOLS/lib/ProofReceipt.ts";
import { renderOf } from "../../../LIFEOS/TOOLS/lib/RenderProvenance.ts";
import { badgeSignalRect, DEFAULT_BADGE, DEFAULT_PALETTE, DISCLAIMER, DISCLAIMER_ZONE, isBadgeVariant, READ, VOICE_LAYOUT, type BadgeVariant, type Rect } from "./Theme.ts";
import { bylineSkin, skinOf } from "./PagePresence.ts";
import type { EssayProps as StagedProps } from "./CompositionTypes.ts";
import { markRectsOnFrame, readCamera, readFrameAt, readLayout } from "./ReadCamera.ts";
import { presenterConfig } from "./Setup.ts";
import { transcribe, type Transcript } from "./Transcribe.ts";

/**
 * The nine signal bars only: the bottom band of the 200 px presence circle (bars x 1733–1827, baseline y 1016,
 * tops to y 970), over the dark scrim, and clear of the accent ring (inner edge x 1722/1837 at the crop's last row).
 * Geometry lives in PagePresence.ts PRESENCE.
 */
export const PRESENCE_REGION = { x: 1725, y: 968, w: 110, h: 50 };

/** A crop of the frame, in frame pixels. */
export type PresenceRegion = Rect;

/**
 * The region the presence check measures, by run mode. Essay: PRESENCE_REGION, the bars over the DA avatar,
 * unchanged. Voice: the signal rect of the badge design the run wears (Theme VOICE_LAYOUT.badge.signals), which
 * by construction holds the audio marks on an opaque backing and never the portrait or the name line.
 */
export function presenceRegion(mode: RunMode, badge: BadgeVariant = DEFAULT_BADGE): PresenceRegion {
  if (mode === "essay") return PRESENCE_REGION;
  return badgeSignalRect(badge);
}

/** The props a run was last rendered with (Out/render.json names them), or undefined before the first render. */
export function renderedProps(runDir: string): StagedProps | undefined {
  const rec = join(runPaths(runDir).out, "render.json");
  if (!existsSync(rec)) return undefined;
  const propsPath = (JSON.parse(readFileSync(rec, "utf8")) as { props?: unknown }).props;
  if (typeof propsPath !== "string" || !existsSync(propsPath)) return undefined;
  return JSON.parse(readFileSync(propsPath, "utf8")) as StagedProps;
}

/** The accent a run was rendered in: the rendered props' accent, else the configured one. */
export function runAccent(props: StagedProps | undefined): string {
  return typeof props?.accent === "string" && /^#[\da-f]{6}$/i.test(props.accent) ? props.accent : loadPalette().accent;
}

/**
 * The colour the presence check counts: the byline's trace colour (its skin's, from the run's ground and palette), or
 * the run's accent for every other design and for essay runs.
 */
export function presenceColor(props: StagedProps | undefined, badge: BadgeVariant | undefined): string {
  if (badge !== "byline") return runAccent(props);
  const palette = props?.palette ?? loadPalette();
  const ground = props?.picture === "concept" ? palette.paper : props?.post?.paper ?? palette.paper;
  return bylineSkin(skinOf(ground), palette.paperInk ?? DEFAULT_PALETTE.paperInk, palette.darkInk ?? DEFAULT_PALETTE.darkInk).trace;
}

/** When the disclaimer check samples (seconds): whole at the first two, gone by the last (Theme DISCLAIMER: hidden from 5.1 s). */
export const DISCLAIMER_PROBES = [0.2, 3, 8] as const;
/** The drawn check covers ~1200 px of green at 1080p; a frame showing the mark counts at least this many. */
export const DISCLAIMER_MARK_MIN_PX = 600;

/**
 * Where the disclaimer's drawn check can sit, at frame scale: the mark square of every plate the fit rule can draw, from
 * the widest plate's (x 960 − maxW/2 + padL) to the narrowest's (a plate whose text has no width), centred on a one-line
 * (DISCLAIMER.h) or two-line (two.h) plate standing on PLATE_FOOT. The plate's text sits right of it, so the band holds
 * the mark and at most the start of the words.
 */
export const DISCLAIMER_MARK_BAND: Rect = (() => {
  const D = DISCLAIMER;
  const x0 = D.centreX - D.maxW / 2 + D.padL;
  const x1 = D.centreX - (D.padL + D.mark + D.gap + D.padR) / 2 + D.padL + D.mark;
  const y0 = PLATE_FOOT - D.two.h / 2 - D.mark / 2, y1 = PLATE_FOOT - D.h / 2 + D.mark / 2;
  return { x: Math.floor(x0), y: Math.floor(y0), w: Math.ceil(x1 - x0), h: Math.ceil(y1 - y0) };
})();

/** How far green must stand above both red and blue (0–1) for a pixel to count as the mark's green (DISCLAIMER.disc clears it by 0.28). */
export const MARK_GREEN_LEAD = 0.18;

/**
 * Fraction of a crop that is the disclaimer mark's green, by hue: green at least MARK_GREEN_LEAD above both red and blue.
 * The house inks (near-black, greys), the teals, the accent purples and every paper read as none, and the test survives
 * the encode's colour shift; the band (DISCLAIMER_MARK_BAND) keeps scene ink beside the plate out of the count.
 */
export async function markArea(png: string): Promise<number> {
  const r = await sh(["magick", png, "-alpha", "off", "-fx", `g - max(r, b) >= ${MARK_GREEN_LEAD} ? 1 : 0`, "-format", "%[fx:mean]", "info:"]);
  return Number(r.out.trim());
}

/**
 * The disclaimer verdict from the green-mark area (px) in the disclaimer zone at DISCLAIMER_PROBES. With text configured
 * the mark is there at the first two probes and under 1% of the first by the last; with none, the first shows no mark.
 */
export function disclaimerVerdict(expected: boolean, areas: number[]): { ok: boolean; detail: string } {
  const [a0, a1, a2] = areas;
  const at = DISCLAIMER_PROBES.map((t, i) => `${t}s ${Math.round(areas[i] ?? NaN)} px`).join(", ");
  if (!expected) return { ok: a0 < DISCLAIMER_MARK_MIN_PX / 20, detail: `no disclaimer configured: green mark area ${at} (must be none at ${DISCLAIMER_PROBES[0]}s)` };
  const ok = a0 >= DISCLAIMER_MARK_MIN_PX && a1 >= DISCLAIMER_MARK_MIN_PX && a2 < a0 * 0.01;
  return { ok, detail: `green mark area ${at} (need ≥ ${DISCLAIMER_MARK_MIN_PX} px at ${DISCLAIMER_PROBES[0]}s and ${DISCLAIMER_PROBES[1]}s, under 1% of the first at ${DISCLAIMER_PROBES[2]}s)` };
}

/** The badge a voice run wears: the rendered props' choice, else the configured one. */
export function runBadge(props: StagedProps | undefined): BadgeVariant {
  if (isBadgeVariant(props?.badge)) return props.badge;
  return presenterConfig()?.badge ?? DEFAULT_BADGE;
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Word midpoints at which the highlighted sentence touches the badge box, from the same camera the render uses.
 * Empty means the badge never covers the line being read.
 */
export function badgeCollisions(props: Pick<StagedProps, "post" | "timeline" | "script">): { t: number; sentence: string }[] {
  if (!props.post) return [];
  const words = props.timeline.beats.flatMap((b) => b.words);
  const cam = readCamera(props.post, words);
  const box = VOICE_LAYOUT.badge.box;
  const reading = props.timeline.beats.filter((b, i) => props.script.beats[i]?.visual.type === "read");
  const hits: { t: number; sentence: string }[] = [];
  for (const b of reading) for (const w of b.words) {
    const t = (w.s + w.e) / 2;
    const rects = markRectsOnFrame(cam, t);
    if (rects.some((r) => overlaps(r, box))) hits.push({ t, sentence: readFrameAt(cam, t).current?.id ?? "?" });
  }
  return hits;
}
export const WER_MAX = 0.08;

/**
 * The encoder's settings as x264 records them in the stream (its "options:" SEI), or null when the stream carries
 * none (another encoder, or a stripped stream): the rate-control mode, and the rate factor when it is CRF.
 */
export function x264Settings(bytes: string): { rc: string; crf: number | null } | null {
  const m = /x264 - core \d+[^\0]*?options: ([^\0]*)/.exec(bytes);
  if (!m) return null;
  const rc = /(?:^| )rc=(\w+)/.exec(m[1])?.[1];
  if (!rc) return null;
  const crf = /(?:^| )crf=([\d.]+)/.exec(m[1]);
  return { rc, crf: crf ? Number(crf[1]) : null };
}

/** The encode floor: CRF rate control at or below `max`. A bitrate-targeted or unreadable encode fails. */
export function encodeVerdict(s: ReturnType<typeof x264Settings>, max = ENCODE_CRF_MAX): { ok: boolean; detail: string } {
  if (!s) return { ok: false, detail: "no x264 settings record in the stream: the encoder and its rate control cannot be checked" };
  if (s.rc !== "crf" || s.crf === null) return { ok: false, detail: `rate control is ${s.rc}, not CRF: a bitrate target starves text on flat paper` };
  return { ok: s.crf <= max, detail: `x264 CRF ${s.crf} (floor: CRF ≤ ${max})` };
}

/** The reading camera may shrink page pixels, never enlarge them: a capture too coarse for the layout fails here. */
export function readScaleVerdict(scale: number, max: number = READ.maxScale): { ok: boolean; detail: string } {
  return { ok: scale <= max + 1e-9, detail: `read scale ${scale.toFixed(3)} page px per frame px (must be ≤ ${max})` };
}

// ---------- pure ----------

/** Word error rate via Levenshtein over normalized tokens. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const r = normalizeText(reference).split(" ").filter(Boolean);
  const h = normalizeText(hypothesis).split(" ").filter(Boolean);
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[h.length] / r.length;
}

/** A time inside a beat gap (silence) and candidate mid-word times: the longest word of several beats. */
export const PRESENCE_RATIO_MIN = 1.5;
/**
 * Fraction of the crop painted in the accent colour (the signal marks), via a fuzzy colour mask. Everything
 * outside the accent's fuzz goes black first and only then is the accent turned white, so a light backing
 * (the voice badges sit on paper and card stock) can never be mistaken for signal.
 */
export async function accentArea(png: string, accent: string): Promise<number> {
  const r = await sh(["magick", png, "-fuzz", "30%", "-fill", "black", "+opaque", accent, "-fill", "white", "-opaque", accent, "-format", "%[fx:mean]", "info:"]);
  return Number(r.out.trim());
}

/**
 * `pauseCandidates` are the midpoints of the longest gaps between aligned words, longest first. A gap in the word
 * list is not always silence: alignment can drop words it could not match, and the audio keeps speaking through the
 * hole (dropped words can make a multi-second "pause" the check samples mid-speech, failing a render whose badge
 * moved correctly). Verify takes the quietest of them, the mirror of taking the strongest speech sample.
 */
export function presenceSampleTimes(tl: Timeline, candidates = 5): { pause: number; pauseCandidates: number[]; speech: number; speechCandidates: number[] } {
  const n = tl.beats.length;
  const gapAfter = tl.beats[Math.min(1, n - 1)];
  const words = tl.beats.flatMap(b => b.words);
  const pauses = words.map((w, i) => ({ start: w.e, end: words[i + 1]?.s ?? tl.total })).concat([{ start: 0, end: words[0]?.s ?? 0 }]);
  const longest = pauses.sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, candidates);
  const pauseCandidates = tl.gap > 0 ? [gapAfter.end + tl.gap / 2] : longest.map((p) => (p.start + p.end) / 2);
  const pause = pauseCandidates[0];
  const picks = Array.from({ length: Math.min(candidates, n) }, (_, i) => tl.beats[Math.floor(((i + 1) * n) / (Math.min(candidates, n) + 1))]);
  const speechCandidates = picks.map((b) => {
    // The last word's alignment end absorbs the chunk's trailing silence, so it is never a candidate;
    // among the rest, the longest word with a sane duration is the loudest bet.
    const inner = b.words.slice(0, -1).filter((w) => w.e - w.s <= 1.5);
    const longest = [...inner].sort((a, c) => (c.e - c.s) - (a.e - a.s))[0];
    return longest ? (longest.s + longest.e) / 2 : (b.start + b.end) / 2;
  });
  return { pause, pauseCandidates, speech: speechCandidates[0], speechCandidates };
}

/** Sample times for the motion strip: n evenly spaced frames inside [start, end). */
export function stripTimes(start: number, end: number, n = 8): number[] {
  const span = end - start;
  return Array.from({ length: n }, (_, i) => start + (span * (i + 0.5)) / n);
}

// ---------- live ----------

/**
 * Cut the presence region out of a frame. accentArea's %[fx:mean] averages every channel, so an alpha channel
 * (a PNG frame with one, or any drawing step) would add 0.25 to both crops and squash the speech/pause ratio
 * toward 1; the crop is always written without alpha.
 */
export async function cropPresence(frame: string, region: PresenceRegion, out: string): Promise<void> {
  await sh(["magick", frame, "-crop", `${region.w}x${region.h}+${region.x}+${region.y}`, "+repage", "-alpha", "off", out]);
}

async function sh(cmd: string[], opts: { allowFail?: boolean; cwd?: string } = {}): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", cwd: opts.cwd });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0 && !opts.allowFail) throw new Error(`${cmd.slice(0, 2).join(" ")} failed (${code}): ${err.slice(-400)}`);
  return { code, out, err };
}

/** The studio review pass: contact sheet, per-beat motion strip, waveform, spectrogram. All from the rendered file. */
export async function reviewSheets(video: string, tl: Timeline, dir: string, opts: { every?: number; across?: number; accent?: string; lead?: number } = {}): Promise<string[]> {
  // lead: seconds the file runs before timeline time 0 (a house render's channel bumper), so the strip shows each beat's own frames
  const every = opts.every ?? 5, across = opts.across ?? 8, accent = opts.accent ?? loadPalette().accent, lead = opts.lead ?? 0;
  const contact = join(dir, "contact-sheet.png");
  const stampFont = configuredFaces().find((face) => face.id === "mono")?.path;
  invariant(stampFont, "Config.json fonts has no mono face to draw the review-sheet labels");
  const rows = Math.max(1, Math.ceil(tl.total / every / across));
  // Timestamps are drawn by ImageMagick, not ffmpeg's drawtext: some ffmpeg builds (Homebrew's, for one) ship without
  // drawtext, and the sheet would fail the whole verify stage on one.
  const cells = join(dir, ".contact-cells");
  rmSync(cells, { recursive: true, force: true });
  ensureDir(cells);
  await sh(["ffmpeg", "-y", "-v", "error", "-i", video, "-vf", `fps=1/${every}:start_time=0,scale=240:-1`, join(cells, "c%04d.png")]);
  const frames = readdirSync(cells).filter((f) => f.endsWith(".png")).sort();
  // A named face, never ImageMagick's default: a build with no fonts registered fails every unnamed -annotate and montage with
  // "unable to read font `'" (ImageMagick 7.1.2-32, 2026-10-24). The run's own mono face draws the stamps.
  for (const [i, f] of frames.entries()) {
    const s = i * every;
    const stamp = `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;
    await sh(["magick", join(cells, f), "-font", stampFont, "-gravity", "NorthWest", "-fill", "white", "-undercolor", "#00000099", "-pointsize", "16", "-annotate", "+6+6", stamp, join(cells, f)]);
  }
  await sh(["magick", "montage", "-font", stampFont, ...frames.map((f) => join(cells, f)), "-tile", `${across}x${rows}`, "-geometry", "+2+2", "-background", "black", contact]);
  rmSync(cells, { recursive: true, force: true });
  const strip = join(dir, "motion-strip.png");
  // One input-seeked grab per cell, tiled by ImageMagick. A single select='eq(n,…)+…' expression over every cell ran
  // ffmpeg out of memory on a long render with many beats ("Cannot allocate memory" at filter init), and it
  // decoded the whole video to find them; a seek per cell holds one frame at a time.
  const stripCells = join(dir, ".strip-cells");
  rmSync(stripCells, { recursive: true, force: true });
  ensureDir(stripCells);
  const grabs: string[] = [];
  for (const [bi, b] of tl.beats.entries()) {
    for (const [ci, t] of stripTimes(b.start, b.end + tl.gap, across).entries()) {
      const cell = join(stripCells, `b${String(bi).padStart(3, "0")}c${ci}.png`);
      await sh(["ffmpeg", "-y", "-v", "error", "-ss", Math.min(t + lead, tl.total + lead - 1 / tl.fps).toFixed(3), "-i", video, "-frames:v", "1", "-vf", "scale=200:-1", cell]);
      grabs.push(cell);
    }
  }
  await sh(["magick", "montage", "-font", stampFont, ...grabs, "-tile", `${across}x${tl.beats.length}`, "-geometry", "+2+2", "-background", "black", strip]);
  rmSync(stripCells, { recursive: true, force: true });
  const wave = join(dir, "waveform.png");
  await sh(["ffmpeg", "-y", "-v", "error", "-i", video, "-filter_complex", `[0:a]showwavespic=s=1920x240:colors=${accent}|${accent}`, "-frames:v", "1", wave]);
  const spec = join(dir, "spectrogram.png");
  await sh(["ffmpeg", "-y", "-v", "error", "-i", video, "-lavfi", "showspectrumpic=s=1920x480:legend=0", spec]);
  return [contact, strip, wave, spec];
}

/** Minimum fraction of source edge detail a shown image must retain. */
export const DETAIL_MIN = 0.85;

/** The raster formats the detail check reads a downloaded source as. */
export type RasterFormat = "png" | "jpeg" | "webp" | "gif";

/** A downloaded image's format by its magic bytes, or null for anything else (SVG, MVG, MSL, text, an unknown coder). */
export function rasterFormat(bytes: Uint8Array): RasterFormat | null {
  const at = (i: number, ...want: number[]): boolean => want.every((b, k) => bytes[i + k] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpeg";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "gif";
  return null;
}

/**
 * Where a downloaded detail source is written and the argument ImageMagick reads it by: the file carries its format's
 * extension and the argument pins the coder (`png:/…/.detail-b1.png`), so ImageMagick never chooses a coder from
 * the bytes of a remote file. Null when the bytes are not PNG, JPEG, WebP or GIF.
 */
export function pinnedSource(dir: string, id: string, bytes: Uint8Array): { path: string; arg: string } | null {
  const format = rasterFormat(bytes);
  if (!format) return null;
  const path = join(dir, `.detail-${id}.${format}`);
  return { path, arg: `${format}:${path}` };
}

async function extractFrame(video: string, t: number, out: string, scaleWidth?: number): Promise<void> {
  // Frames come back in composition pixels (WIDTH wide) whatever the output scale, so every geometric check holds.
  const vf = ["-vf", `scale=${scaleWidth ?? WIDTH}:-1:flags=lanczos`];
  await sh(["ffmpeg", "-y", "-v", "error", "-ss", t.toFixed(3), "-i", video, "-frames:v", "1", ...vf, out]);
}

type Check = { name: string; ok: boolean; detail: string };

/** The speech verdict: WER of a transcript against the script's narration, naming the engine and model that heard it. */
export function speechCheck(reference: string, heard: Pick<Transcript, "text" | "engine" | "model" | "seconds" | "cached">): Check {
  const wer = wordErrorRate(reference, heard.text);
  return { name: "speech", ok: wer <= WER_MAX, detail: `WER ${(wer * 100).toFixed(1)}% (${heard.engine} ${heard.model}, ${heard.cached ? "cached" : `${heard.seconds}s`}), max ${WER_MAX * 100}%` };
}

/**
 * Concept runs (run.json picture "concept"): every beat draws a bespoke scene on flat paper. `conceptStageProblems` reads
 * what the render was staged with: every Script beat a scene, the picture "concept", and no post capture staged
 * (props.post absent and no "post" capture). `conceptInkVerdict` holds each beat-midpoint frame to more than
 * CONCEPT_INK_MIN of its pixels off the ground inside CONCEPT_INK_RECT, the safe box left of the badge column.
 */
export const CONCEPT_INK_MIN = 0.005;
export const CONCEPT_INK_RECT: Rect = { x: SAFE.x, y: SAFE.y, w: KEEP_OUT.x - SAFE.x, h: SAFE.h };

export function conceptStageProblems(script: { beats: { id: string; visual: { type: string } }[] }, props: Pick<StagedProps, "picture" | "post" | "captures"> | undefined): string[] {
  const out = script.beats.filter((b) => b.visual.type !== "scene").map((b) => `beat ${b.id} is ${b.visual.type}, not a scene`);
  if (!props) return [...out, "no Out/render.json props to read the staging from"];
  if (props.picture !== "concept") out.push(`rendered with picture ${JSON.stringify(props.picture ?? "page")}, not "concept"`);
  if (props.post || props.captures?.post) out.push("the post capture (Assets/post.png) was staged");
  return out;
}

export function conceptInkVerdict(rows: readonly { id: string; fraction: number }[], min = CONCEPT_INK_MIN): { ok: boolean; detail: string } {
  const bare = rows.filter((r) => !(r.fraction > min));
  const lowest = [...rows].sort((a, b) => a.fraction - b.fraction)[0];
  return { ok: rows.length > 0 && bare.length === 0, detail: rows.length === 0 ? "no beats measured" : bare.length ? `${bare.length} beat midpoint(s) with ink at or under ${(min * 100).toFixed(1)}%: ${bare.map((r) => `${r.id} ${(r.fraction * 100).toFixed(2)}%`).join(", ")}` : `ink in every beat midpoint (lowest ${lowest.id} ${(lowest.fraction * 100).toFixed(2)}%, need > ${(min * 100).toFixed(1)}%)` };
}

/** The share of a frame's pixels inside `rect` (frame px of a 1920-wide PNG) more than `level` percent (10 by default) off `ground`. */
export async function inkFraction(png: string, ground: string, rect: Rect, level = 10): Promise<number> {
  const r = await sh(["magick", png, "-crop", `${rect.w}x${rect.h}+${rect.x}+${rect.y}`, "+repage", "(", "+clone", "-fill", ground, "-colorize", "100", ")", "-compose", "difference", "-composite", "-colorspace", "Gray", "-threshold", `${level}%`, "-format", "%[fx:mean]", "info:"]);
  const v = Number(r.out.trim());
  invariant(Number.isFinite(v), `ink measure failed on ${png}: ${r.err.slice(-200)}`);
  return v;
}

// ---------- house renders (the concept picture's engine, LIFEOS/TOOLS/HyperFrames/House) ----------

/**
 * A house-engine composition as Verify reads it. House/Render.ts (and Run.ts's build after it) record the composition in
 * the render row for the bytes they write, so the bytes say which composition they came from; its index.html carries the
 * ground layer and the presence band, and its steps.json the steps, the duration and the channel bumper a whole render
 * opens on. Every time the composition names lands `lead` seconds later in the file.
 */
export interface HouseComposition {
  dir: string;
  /** Seconds of channel bumper before composition time 0 (steps.json bumper.seconds on a whole render, else 0). */
  lead: number;
  /** The composition's own length in seconds (steps.json duration), bumper excluded. */
  duration: number;
  steps: number;
  /** Rendered from a --from/--to window rather than whole. */
  windowed: boolean;
  /** The page background the boards are drawn on. */
  ground: string;
  /** The Halo card (#pr-badge), in frame px. */
  card: Rect | null;
  /** Top of the card's text column (#pr-text), px below the card's top edge. */
  textTop: number | null;
  /** The voice bars round the portrait: centre, the radius they stand on and the length they reach at full level. */
  ring: { cx: number; cy: number; radius: number; len: number } | null;
  /** The card draws its line with a green check (#pr-lcheck). */
  checkLine: boolean;
  /** Top edge of the channel watermark (#pr-mark), in frame px. */
  markTop: number | null;
  /** The lower-third disclaimer (#pr-disc) when the composition draws one: its row and its window in composition seconds. */
  disclaimer: { row: Rect; from: number; to: number } | { unreadable: string } | null;
}

const num = String.raw`(-?\d+(?:\.\d+)?)`;
const cssBox = (html: string, sel: string, props: string[]): number[] | null => {
  const rule = new RegExp(`${sel.replace(/[#.]/g, (c) => "\\" + c)}\\{([^}]*)\\}`).exec(html)?.[1];
  if (rule === undefined) return null;
  const vals = props.map((p) => new RegExp(`(?:^|;)${p}:${num}px`).exec(rule)?.[1]);
  return vals.every((v) => v !== undefined) ? vals.map(Number) : null;
};

/**
 * A house composition from its index.html and parsed steps.json, or null when the page is not one (no ground layer).
 * Throws when a page with a ground layer comes with a steps.json that is not House/Compile.ts's shape.
 */
export function readHouseComposition(dir: string, html: string, steps: unknown): HouseComposition | null {
  if (!html.includes("// ground:")) return null;
  const m = steps as { window?: unknown; duration?: unknown; bumper?: { seconds?: unknown } | null; steps?: unknown } | null;
  invariant(m && typeof m.duration === "number" && m.duration > 0 && Array.isArray(m.steps), `${dir}/steps.json is not a house composition's steps (duration and steps)`);
  const windowed = m.window !== null && m.window !== undefined;
  const bumper = windowed ? 0 : m.bumper?.seconds ?? 0;
  invariant(typeof bumper === "number" && bumper >= 0, `${dir}/steps.json bumper.seconds is not a length`);
  const ground = /html,body\{[^}]*background:(#[0-9a-fA-F]{6})/.exec(html)?.[1] ?? null;
  invariant(ground, `${dir}/index.html names no page background (html,body{background:#rrggbb})`);
  const badge = cssBox(html, "#pr-badge", ["left", "top", "width", "height"]);
  const card = badge ? { x: badge[0], y: badge[1], w: badge[2], h: badge[3] } : null;
  const orbit = cssBox(html, "#pr-orbit", ["left", "top"]);
  const radius = new RegExp(`class="pr-rb" style="transform:rotate\\([^)]*\\) translateY\\(${num}px\\)"`).exec(html)?.[1];
  const len = new RegExp(`\\bLEN = ${num}\\b`).exec(html)?.[1];
  const ring = card && orbit && radius !== undefined && len !== undefined ? { cx: card.x + orbit[0], cy: card.y + orbit[1], radius: Number(radius), len: Number(len) } : null;
  let disclaimer: HouseComposition["disclaimer"] = null;
  if (html.includes('id="pr-disc"')) {
    const row = cssBox(html, "#pr-discrow", ["top", "height"]);
    // Presence.ts: the plate comes in at `from` (only when from > 0) and leaves over its exit, starting at to − exit.
    const enter = new RegExp(`tl\\.fromTo\\('#pr-disc', \\{ autoAlpha: 0[^\\n]*?\\}, ${num}\\);`).exec(html)?.[1];
    const exit = new RegExp(`tl\\.fromTo\\('#pr-disc', \\{ autoAlpha: 1, y: 0 \\}, \\{[^}]*?duration: ${num}[^}]*\\}, ${num}\\);`).exec(html);
    disclaimer = !row ? { unreadable: "no #pr-discrow top and height in its CSS" } : !exit ? { unreadable: "no exit tween for #pr-disc in its timeline" }
      : { row: { x: 0, y: row[0], w: WIDTH, h: row[1] }, from: enter === undefined ? 0 : Number(enter), to: Number(exit[2]) + Number(exit[1]) };
  }
  return {
    dir, lead: bumper, duration: m.duration, steps: m.steps.length, windowed, ground, card,
    textTop: cssBox(html, "#pr-text", ["top"])?.[0] ?? null, ring, checkLine: html.includes('id="pr-lcheck"'),
    markTop: cssBox(html, "#pr-mark", ["top"])?.[0] ?? null, disclaimer,
  };
}

/** The house composition the render row for these bytes names, or null (no row, a row with no composition, or not a house page). */
export function houseCompositionOf(sha256: string, lookup: (sha: string) => { composition?: string } | null = renderOf): HouseComposition | null {
  const dir = lookup(sha256)?.composition;
  if (!dir) return null;
  const html = join(dir, "index.html"), steps = join(dir, "steps.json");
  if (!existsSync(html) || !existsSync(steps)) return null;
  return readHouseComposition(dir, readFileSync(html, "utf8"), JSON.parse(readFileSync(steps, "utf8")));
}

/** A house render's length: the composition's own seconds plus the bumper the file opens on, both from steps.json. */
export function houseDurationVerdict(rendered: number, h: Pick<HouseComposition, "duration" | "lead">, timelineTotal: number): { ok: boolean; detail: string } {
  const want = h.duration + h.lead;
  return { ok: Math.abs(rendered - want) <= 0.5, detail: `rendered ${rendered.toFixed(2)}s vs house composition ${h.duration.toFixed(2)}s + ${h.lead.toFixed(2)}s bumper = ${want.toFixed(2)}s (steps.json; narration timeline ${timelineTotal.toFixed(2)}s)` };
}

/**
 * Board ink on a house frame is a pixel at least HOUSE_INK_LEVEL off the ground: the ground's own traces, dot grid and
 * gradient stay under it (0.02% of the frame on the reference render), while a heading alone clears CONCEPT_INK_MIN.
 */
export const HOUSE_INK_LEVEL = 30;
/** Where a house frame's boards are measured: the safe box, left of the Halo card and above the channel watermark. */
export function houseInkRect(h: Pick<HouseComposition, "card" | "markTop">): Rect {
  const right = Math.min(SAFE.x + SAFE.w, h.card?.x ?? KEEP_OUT.x), bottom = Math.min(SAFE.y + SAFE.h, h.markTop ?? SAFE.y + SAFE.h);
  return { x: SAFE.x, y: SAFE.y, w: right - SAFE.x, h: bottom - SAFE.y };
}

/** What stops a house composition from being a concept run's picture: a windowed render, or a composition that lands no step. */
export function houseConceptProblems(h: Pick<HouseComposition, "dir" | "windowed" | "steps">): string[] {
  const out: string[] = [];
  if (h.windowed) out.push(`the house composition at ${h.dir} was rendered from a window, not whole`);
  if (h.steps === 0) out.push(`the house composition at ${h.dir} lands no step`);
  return out;
}

/** A voice bar counts where it is lighter than this (percent luma): the turning glow behind the bars stays under it. */
export const HOUSE_RING_LEVEL = 55;
/** Mid-word, the bars must cover at least this share of the ring beyond their resting length (3.4% on the reference render's best sample; a still ring reads 0). */
export const HOUSE_RING_MIN = 0.005;

/**
 * The share of the ring beyond the bars' resting length (radius + 5 to radius + len + 2, the full reach) that is bar,
 * in a 1920-wide frame. At rest every bar is a 4 px tick inside radius + 4, so a quiet frame reads near 0.
 */
export async function ringArea(png: string, ring: NonNullable<HouseComposition["ring"]>): Promise<number> {
  const r0 = ring.radius + 5, r1 = ring.radius + ring.len + 2, s = 2 * Math.ceil(r1) + 8, c = s / 2;
  const r = await sh(["magick", png, "-crop", `${s}x${s}+${Math.round(ring.cx - c)}+${Math.round(ring.cy - c)}`, "+repage", "-alpha", "off", "-colorspace", "Gray", "-threshold", `${HOUSE_RING_LEVEL}%`,
    "(", "-size", `${s}x${s}`, "xc:black", "-fill", "white", "-draw", `circle ${c},${c} ${c},${c - r1}`, "-fill", "black", "-draw", `circle ${c},${c} ${c},${c - r0}`, ")",
    "-compose", "multiply", "-composite", "-format", "%[fx:mean]", "info:"]);
  const v = Number(r.out.trim());
  invariant(Number.isFinite(v), `ring measure failed on ${png}: ${r.err.slice(-200)}`);
  return (v * s * s) / (Math.PI * (r1 * r1 - r0 * r0));
}

/** The house presence verdict: the bars reach out mid-word (HOUSE_RING_MIN) and cover PRESENCE_RATIO_MIN times what they cover in the pause. */
export function houseRingVerdict(pauseArea: number, speechArea: number, pause: number, speech: number, of: number): { ok: boolean; detail: string } {
  const ratio = speechArea / Math.max(pauseArea, 1e-6);
  return { ok: speechArea >= HOUSE_RING_MIN && ratio >= PRESENCE_RATIO_MIN, detail: `house voice bars cover ${(speechArea * 100).toFixed(2)}% of their reach at speech@${speech.toFixed(2)}s vs ${(pauseArea * 100).toFixed(2)}% at pause@${pause.toFixed(2)}s (file time; ×${ratio.toFixed(2)}, best of ${of}; need ≥ ${HOUSE_RING_MIN * 100}% and ≥ ×${PRESENCE_RATIO_MIN})` };
}

/** The Halo card's 28 px check measures about 60 px of the mark's green at 1080p; a frame without it reads 0. */
export const HOUSE_CHECK_MIN_PX = 30;
/** Where the card's check can sit: the left half of its text column (the check leads a centred line, so it never passes the centre by more than its own width). */
export function houseCheckBand(h: Pick<HouseComposition, "card" | "textTop">): Rect | null {
  if (!h.card || h.textTop === null) return null;
  return { x: h.card.x, y: h.card.y + h.textTop, w: Math.round(h.card.w / 2) + 10, h: h.card.h - h.textTop };
}
/** Where the lower-third's check can sit: the left half of the widest plate the row allows (centred, kept 24 px off the card). */
export function houseDisclaimerBand(h: Pick<HouseComposition, "card">, row: Rect): Rect {
  const half = Math.max(0, (h.card?.x ?? WIDTH) - 24 - WIDTH / 2);
  return { x: Math.round(WIDTH / 2 - half), y: row.y, w: Math.round(half), h: row.h };
}

/** When the house disclaimer check samples, in file seconds: the card from just after the bumper to the end; the lower-third once drawn and once gone. */
export function houseDisclaimerProbes(h: Pick<HouseComposition, "lead" | "duration" | "disclaimer">): { card: number[]; lower: { shown: number; gone: number | null } | null } {
  const end = h.lead + h.duration;
  const card = [h.lead + 0.5, h.lead + 3, h.lead + h.duration / 2, end - 0.5].map((t) => Math.min(t, end - 0.1));
  const d = h.disclaimer;
  const lower = d && "row" in d ? { shown: h.lead + d.from + 0.8, gone: h.lead + d.to + 0.5 < end - 0.1 ? h.lead + d.to + 0.5 : null } : null;
  return { card, lower };
}

/**
 * The house disclaimer verdict from the green-mark area (px) at houseDisclaimerProbes. A card that declares its check line
 * shows the check at every card probe and one that declares none shows none; a declared lower-third shows its check once
 * drawn and none once gone; an unreadable lower-third fails.
 */
export function houseDisclaimerVerdict(h: Pick<HouseComposition, "checkLine" | "disclaimer">, card: number[], lower: { shown: number; gone: number | null } | null): { ok: boolean; detail: string } {
  const parts: string[] = [];
  let ok = true;
  const px = (a: number) => `${Math.round(a)} px`;
  if (h.checkLine) { const low = Math.min(...card); ok &&= card.length > 0 && low >= HOUSE_CHECK_MIN_PX; parts.push(`card check line: green mark ${card.map(px).join(", ")} (need ≥ ${HOUSE_CHECK_MIN_PX} px at every probe)`); }
  else { ok &&= (card[0] ?? 0) < HOUSE_CHECK_MIN_PX / 4; parts.push(`no card check line declared: green mark ${px(card[0] ?? NaN)} at the first probe (must be none)`); }
  const d = h.disclaimer;
  if (d && "unreadable" in d) { ok = false; parts.push(`the composition draws a lower-third whose window cannot be read: ${d.unreadable}`); }
  else if (d) {
    const shown = lower?.shown ?? 0, gone = lower?.gone ?? null;
    ok &&= shown >= HOUSE_CHECK_MIN_PX && (gone === null || gone < HOUSE_CHECK_MIN_PX / 4);
    parts.push(`lower-third ${d.from.toFixed(2)}–${d.to.toFixed(2)}s: green mark ${px(shown)} once drawn${gone === null ? "" : `, ${px(gone)} once gone`}`);
  }
  return { ok, detail: parts.join("; ") };
}

/**
 * `video` reads another rendered file of the run in place of Out/essay.mp4; `persist: false` leaves Out/verify.json
 * alone, so a caller running one check (Assay's video eval set, `skills/Assay/Tools/VideoEval.ts`) never overwrites the
 * full record with a partial one.
 */
export async function verify(runDir: string, opts: { only?: string; whisperModel?: string; log?: (s: string) => void; video?: string; persist?: boolean } = {}): Promise<{ ok: boolean; checks: Check[] }> {
  const log = opts.log ?? ((s) => console.log(s));
  const paths = { ...runPaths(runDir), ...(opts.video ? { video: opts.video } : {}) };
  const script = loadScript(runDir);
  const tl = loadTimeline(runDir);
  const checks: Check[] = [];
  const want = (n: string) => !opts.only || opts.only === n;
  if (!existsSync(paths.video)) return { ok: false, checks: [{ name: "exists", ok: false, detail: `${paths.video} missing` }] };
  ensureDir(paths.frames);
  // The video's sha256, once: it binds Out/verify.json and finds a house render's composition through its render row.
  let shaMemo: Promise<string> | undefined, houseMemo: Promise<HouseComposition | null> | undefined;
  const videoSha = () => (shaMemo ??= sha256File(paths.video));
  const house = () => (houseMemo ??= videoSha().then((s) => houseCompositionOf(s)));
  // The speech transcription (mlx on the GPU, or CPU whisper) runs beside the frame, sheet and presence work; its check
  // still lands in its usual place in `checks`. The no-op catch only keeps an early failure from reading as unhandled
  // before the await below rethrows it.
  const speech = want("speech") ? (async () => {
    const wav = join(paths.out, "rendered-audio.wav");
    await sh(["ffmpeg", "-y", "-v", "error", "-i", paths.video, "-vn", "-ar", "16000", "-ac", "1", wav]);
    const heard = await transcribe(wav, { outDir: ensureDir(join(paths.out, "whisper")), words: false, quality: "fast", ...(opts.whisperModel ? { cpuModel: opts.whisperModel } : {}) });
    return speechCheck(script.beats.map((b) => b.narration).join(" "), heard);
  })() : null;
  speech?.catch(() => {});

  if (want("format")) {
    const { out } = await sh(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate", "-of", "json", paths.video]);
    const streams = (JSON.parse(out).streams as any[]);
    const v = streams.find((s) => s.codec_type === "video");
    const a = streams.find((s) => s.codec_type === "audio");
    const fps = v ? (() => { const [n, d] = String(v.r_frame_rate).split("/").map(Number); return n / d; })() : 0;
    const ok = !!v && v.codec_name === "h264" && v.width === WIDTH * OUTPUT_SCALE && v.height === HEIGHT * OUTPUT_SCALE && Math.round(fps) === FPS && !!a && a.codec_name === "aac";
    checks.push({ name: "format", ok, detail: `${v?.codec_name} ${v?.width}x${v?.height}@${fps.toFixed(2)} + ${a?.codec_name}` });
  }
  if (want("encode")) {
    // x264's SEI rides in the first frame, which faststart puts right after the small moov: the first 16 MB hold it.
    const head = Buffer.from(await Bun.file(paths.video).slice(0, 16 * 1024 * 1024).arrayBuffer()).toString("latin1");
    const { out } = await sh(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=bit_rate", "-of", "csv=p=0", paths.video]);
    const v = encodeVerdict(x264Settings(head));
    checks.push({ name: "encode", ok: v.ok, detail: `${v.detail}; video ${(Number(out.trim()) / 1e6).toFixed(2)} Mbps` });
  }
  if (want("readscale") && runMode(runDir) === "voice" && runPicture(runDir) === "page") {
    const props = renderedProps(runDir);
    if (!props?.post) checks.push({ name: "readscale", ok: false, detail: "no Out/render.json post to measure the reading layout from" });
    else checks.push({ name: "readscale", ...readScaleVerdict(readLayout(props.post).scale) });
  }
  if (want("duration")) {
    const { out } = await sh(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", paths.video]);
    const d = Number(out.trim());
    const h = await house();
    checks.push(h ? { name: "duration", ...houseDurationVerdict(d, h, tl.total) } : { name: "duration", ok: Math.abs(d - tl.total) <= 0.5, detail: `rendered ${d.toFixed(2)}s vs timeline ${tl.total.toFixed(2)}s` });
  }
  if (want("frames")) {
    let n = 0;
    // A chapter-opening beat's frame is taken from the part after its chapter card, so it shows the beat's own visual.
    const opensChapter = new Set(script.beats.filter((b) => b.chapter).map((b) => b.id));
    // A house render draws no chapter cards: each beat's frame is its midpoint, after the bumper.
    const h = await house();
    for (const b of tl.beats) { await extractFrame(paths.video, h ? (b.start + b.end) / 2 + h.lead : beatFrameTime(b, opensChapter.has(b.id)), join(paths.frames, `${b.id}.png`), 960); n++; }
    let c = 0;
    if (!h) for (const b of script.beats) if (b.chapter) { const t = tl.beats.find((x) => x.id === b.id)!; await extractFrame(paths.video, t.start + 0.6, join(paths.frames, `chapter-${++c}-${b.id}.png`), 960); }
    checks.push({ name: "frames", ok: n === tl.beats.length, detail: `${n} beat frames + ${c} chapter frames in Out/frames/` });
  }
  const houseConcept = want("concept") && runMode(runDir) === "voice" && runPicture(runDir) === "concept" ? await house() : null;
  if (houseConcept) {
    // A house render: a whole render that lands steps, with board ink on the composition's own ground at every beat midpoint.
    const h = houseConcept, rect = houseInkRect(h);
    const rows: { id: string; fraction: number }[] = [];
    for (const b of tl.beats) {
      const f = join(paths.frames, `concept-${b.id}.png`);
      await extractFrame(paths.video, (b.start + b.end) / 2 + h.lead, f, WIDTH);
      rows.push({ id: b.id, fraction: await inkFraction(f, h.ground, rect, HOUSE_INK_LEVEL) });
    }
    const staged = houseConceptProblems(h), ink = conceptInkVerdict(rows);
    checks.push({ name: "concept", ok: staged.length === 0 && ink.ok, detail: [`house composition ${h.dir}: ${h.steps} steps on ground ${h.ground}, ink ${HOUSE_INK_LEVEL}% off it`, ...staged, ink.detail].join("; ") });
  } else if (want("concept") && runMode(runDir) === "voice" && runPicture(runDir) === "concept") {
    const props = renderedProps(runDir);
    const staged = conceptStageProblems(script, props);
    const opensChapter = new Set(script.beats.filter((b) => b.chapter).map((b) => b.id));
    const ground = props?.palette?.paper ?? loadPalette().paper;
    const rows: { id: string; fraction: number }[] = [];
    for (const b of tl.beats) {
      const f = join(paths.frames, `concept-${b.id}.png`);
      await extractFrame(paths.video, beatFrameTime(b, opensChapter.has(b.id)), f, WIDTH);
      rows.push({ id: b.id, fraction: await inkFraction(f, ground, CONCEPT_INK_RECT) });
    }
    const ink = conceptInkVerdict(rows);
    checks.push({ name: "concept", ok: staged.length === 0 && ink.ok, detail: [...staged, ink.detail].join("; ") });
  }
  if (want("detail")) {
    // Compare the image's on-screen edge energy with the original resized to the same width.
    const rows: string[] = [];
    let worst = Infinity;
    for (const b of script.beats) {
      const v = b.visual as { type?: string; url?: string };
      const metaPath = join(paths.assets, `${b.id}.meta.json`);
      if (v.type !== "screenshot" || !v.url || !isImageUrl(v.url) || !existsSync(metaPath)) continue;
      const beat = tl.beats.find((x) => x.id === b.id);
      if (!beat) continue;
      const frame = join(paths.out, `.detail-${b.id}.png`);
      await sh(["ffmpeg", "-y", "-v", "error", "-ss", ((beat.start + beat.end) / 2).toFixed(3), "-i", paths.video, "-frames:v", "1", frame]);
      const box = (await sh(["magick", frame, "-colorspace", "gray", "-threshold", "75%", "-format", "%@", "info:"])).out.trim().match(/^(\d+)x(\d+)\+(\d+)\+(\d+)$/);
      if (!box) { rows.push(`${b.id}: image not found on screen`); worst = 0; continue; }
      const [w, hgt, x, y] = box.slice(1).map(Number), inset = 12 * OUTPUT_SCALE;
      const lap = async (args: string[]) => Number((await sh(["magick", ...args, "-colorspace", "gray", "-morphology", "Convolve", "Laplacian:0", "-format", "%[fx:standard_deviation]", "info:"])).out.trim());
      const shown = await lap([frame, "-crop", `${w - 2 * inset}x${hgt - 2 * inset}+${x + inset}+${y + inset}`, "+repage"]);
      // The source is the original file at its URL, not the captured asset, so a lossy capture step fails here too.
      const res = await fetch(v.url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) { rows.push(`${b.id}: source ${res.status}`); worst = 0; rmSync(frame, { force: true }); continue; }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const original = pinnedSource(paths.out, b.id, bytes);
      if (!original) { rows.push(`${b.id}: source is not a PNG, JPEG, WebP or GIF image`); worst = 0; rmSync(frame, { force: true }); continue; }
      await Bun.write(original.path, bytes);
      const source = await lap([original.arg, "-resize", `${w}x`]);
      rmSync(original.path, { force: true });
      rmSync(frame, { force: true });
      const ratio = source > 0 ? shown / source : 0;
      worst = Math.min(worst, ratio);
      rows.push(`${b.id} ${(ratio * 100).toFixed(0)}%`);
    }
    checks.push({ name: "detail", ok: worst === Infinity || worst >= DETAIL_MIN, detail: rows.length ? `shown edge detail vs source (need ≥ ${DETAIL_MIN * 100}%): ${rows.join(", ")}` : "no screenshots of image files" });
  }
  if (want("sheet")) {
    const review = ensureDir(join(paths.out, "review"));
    const files = await reviewSheets(paths.video, tl, review, { accent: runAccent(renderedProps(runDir)), lead: (await house())?.lead ?? 0 });
    const sizes = await Promise.all(files.map(async (f) => (await sh(["magick", "identify", "-format", "%w %h", f])).out.trim()));
    const ok = files.every((f) => existsSync(f)) && sizes.every((s) => Number(s.split(" ")[0]) > 0);
    checks.push({ name: "sheet", ok, detail: files.map((f, i) => `${f.split("/").pop()} ${sizes[i]}`).join(", ") });
  }
  if (want("type")) {
    // The house type system. An install with no
    // TypeRoles.json has no house system to hold, and the check says so instead of passing.
    const path = houseTypeRolesPath();
    if (!existsSync(path)) checks.push({ name: "type", ok: true, detail: `skipped: no house type system at ${path}` });
    else {
      const problems = houseTypeProblems(configuredFaces(), JSON.parse(readFileSync(path, "utf8")));
      checks.push({ name: "type", ok: problems.length === 0, detail: problems.length ? problems.join("; ") : "every type role is in its house face and case" });
    }
  }
  const housePresence = want("presence") ? await house() : null;
  if (housePresence) {
    // A house render: the voice bars round the Halo card's portrait reach out mid-word and rest in the pause.
    const h = housePresence;
    const { pauseCandidates, speechCandidates } = presenceSampleTimes(tl);
    if (!h.ring) checks.push({ name: "presence", ok: false, detail: `the house composition at ${h.dir} draws no voice bars round its card` });
    else {
      let pause = { area: Infinity, t: pauseCandidates[0] + h.lead }, speech = { area: -1, t: speechCandidates[0] + h.lead };
      for (const [i, t0] of pauseCandidates.entries()) {
        const f = join(paths.frames, `presence-pause-${i}.png`);
        await extractFrame(paths.video, t0 + h.lead, f);
        const area = await ringArea(f, h.ring);
        if (area < pause.area) pause = { area, t: t0 + h.lead };
      }
      for (const [i, t0] of speechCandidates.entries()) {
        const f = join(paths.frames, `presence-speech-${i}.png`);
        await extractFrame(paths.video, t0 + h.lead, f);
        const area = await ringArea(f, h.ring);
        if (area > speech.area) speech = { area, t: t0 + h.lead };
      }
      checks.push({ name: "presence", ...houseRingVerdict(pause.area, speech.area, pause.t, speech.t, speechCandidates.length) });
    }
  } else if (want("presence")) {
    const { pauseCandidates, speechCandidates } = presenceSampleTimes(tl);
    const mode = runMode(runDir);
    const staged = renderedProps(runDir);
    const badge = mode === "voice" ? runBadge(staged) : undefined;
    const accent = presenceColor(staged, badge);
    const region = presenceRegion(mode, badge);
    // A gap in the aligned words can hide speech the aligner dropped; the quietest of the longest gaps is the pause.
    const ca = join(paths.frames, "presence-pause-crop.png");
    let pause = pauseCandidates[0], pauseArea = Infinity;
    for (const [i, t] of pauseCandidates.entries()) {
      const a = join(paths.frames, `presence-pause-${i}.png`), c = join(paths.frames, `presence-pause-${i}-crop.png`);
      await extractFrame(paths.video, t, a);
      await cropPresence(a, region, c);
      const area = await accentArea(c, accent);
      if (area < pauseArea) { pauseArea = area; pause = t; copyFileSync(c, ca); }
    }
    // The voice is quiet at some instants even mid-word; take the strongest of several mid-word samples.
    // The measure is the accent-coloured area of the signal: at rest it is a row (essay) or ring (voice) of dots, mid-word the marks rise,
    // so the speech crop carries materially more accent pixels than the pause crop. RMSE over the crop is
    // reported too, but it flattens once the bars are a small part of the region (0.043 on a good render).
    let best = { ratio: 0, rmse: 0, t: speechCandidates[0] };
    for (const [i, t] of speechCandidates.entries()) {
      const b = join(paths.frames, `presence-speech-${i}.png`);
      const cb = join(paths.frames, `presence-speech-${i}-crop.png`);
      await extractFrame(paths.video, t, b);
      await cropPresence(b, region, cb);
      const r = await sh(["magick", "compare", "-metric", "RMSE", ca, cb, "null:"], { allowFail: true });
      const rmse = Number((r.err.match(/\(([\d.]+)\)/) ?? [])[1] ?? NaN);
      const ratio = (await accentArea(cb, accent)) / Math.max(pauseArea, 1e-6);
      if (ratio > best.ratio) best = { ratio, rmse, t };
    }
    checks.push({ name: "presence", ok: best.ratio >= PRESENCE_RATIO_MIN, detail: `${mode === "voice" ? `badge ${badge} signal` : "bars"} area ×${best.ratio.toFixed(2)} (RMSE ${best.rmse.toFixed(4)}) between pause@${pause.toFixed(2)}s and speech@${best.t.toFixed(2)}s (best of ${speechCandidates.length}; need ≥ ×${PRESENCE_RATIO_MIN})` });
  }
  const houseDisclaimer = want("disclaimer") && runMode(runDir) === "voice" ? await house() : null;
  if (houseDisclaimer) {
    // A house render: the green check the composition's presence declares, read where it draws it, after the bumper.
    const h = houseDisclaimer, band = houseCheckBand(h);
    const greenAt = async (t: number, r: Rect, name: string) => {
      const f = join(paths.frames, `${name}.png`), c = join(paths.frames, `${name}-crop.png`);
      await extractFrame(paths.video, t, f);
      await cropPresence(f, r, c);
      return (await markArea(c)) * r.w * r.h;
    };
    if (!band) checks.push({ name: "disclaimer", ok: false, detail: `the house composition at ${h.dir} has no Halo card text column (#pr-badge, #pr-text) to read its check line from` });
    else {
      const probes = houseDisclaimerProbes(h), d = h.disclaimer;
      const card: number[] = [];
      for (const [i, t] of probes.card.entries()) card.push(await greenAt(t, band, `disclaimer-card-${i}`));
      let lower: { shown: number; gone: number | null } | null = null;
      if (d && "row" in d && probes.lower) {
        const lb = houseDisclaimerBand(h, d.row);
        lower = { shown: await greenAt(probes.lower.shown, lb, "disclaimer-lower-shown"), gone: probes.lower.gone === null ? null : await greenAt(probes.lower.gone, lb, "disclaimer-lower-gone") };
      }
      const v = houseDisclaimerVerdict(h, card, lower);
      checks.push({ name: "disclaimer", ok: v.ok, detail: `${v.detail} at ${probes.card.map((t) => `${t.toFixed(1)}s`).join(", ")}` });
    }
  } else if (want("disclaimer") && runMode(runDir) === "voice") {
    const props = renderedProps(runDir);
    if (!props) checks.push({ name: "disclaimer", ok: false, detail: "no Out/render.json props to read the configured disclaimer from" });
    else {
      const areas: number[] = [];
      for (const t of DISCLAIMER_PROBES) {
        const f = join(paths.frames, `disclaimer-${t}.png`), c = join(paths.frames, `disclaimer-${t}-crop.png`);
        await extractFrame(paths.video, Math.min(t, tl.total - 1 / tl.fps), f);
        await cropPresence(f, DISCLAIMER_MARK_BAND, c);
        areas.push((await markArea(c)) * DISCLAIMER_MARK_BAND.w * DISCLAIMER_MARK_BAND.h);
      }
      checks.push({ name: "disclaimer", ...disclaimerVerdict(!!props.disclaimer, areas) });
    }
  }
  if (want("clearance") && runMode(runDir) === "voice" && runPicture(runDir) === "page") {
    const props = renderedProps(runDir);
    if (!props) checks.push({ name: "clearance", ok: false, detail: "no Out/render.json props to replay the reading camera from" });
    else {
      const hits = badgeCollisions(props);
      const words = props.timeline.beats.reduce((n, b, i) => n + (props.script.beats[i]?.visual.type === "read" ? b.words.length : 0), 0);
      checks.push({ name: "clearance", ok: hits.length === 0, detail: hits.length === 0 ? `highlighted sentence clear of the badge at all ${words} read-word midpoints` : `${hits.length} word midpoint(s) with the highlight under the badge, first at ${hits[0].t.toFixed(2)}s (${hits[0].sentence})` });
    }
  }
  if (speech) checks.push(await speech);
  if (want("loudness")) {
    const mode = runMode(runDir);
    const r = await sh(["ffmpeg", "-v", "info", "-i", paths.video, "-vn", "-af", `ebur128=framelog=quiet${mode === "voice" ? ":peak=true" : ""}`, "-f", "null", "-"], { allowFail: true });
    checks.push(loudnessCheck(mode, r.err));
  }
  if (opts.only === "pii") {
    const gate = join(getLifeosDir(), "TOOLS", "VideoPiiGate.ts");
    const report = join(paths.out, "pii.json");
    // A report left by an earlier run must never stand in for this one (a gate that exits non-zero without writing
    // a report would otherwise leave a stale CLEAN one to be read as its result).
    rmSync(report, { force: true });
    const r = await sh(["bun", gate, paths.video, "--low", "--json", "--out", report], { allowFail: true });
    const ran = existsSync(report);
    let findings = -1;
    if (ran) { try { findings = (JSON.parse(readFileSync(report, "utf8")).findings ?? []).length; } catch { /* keep -1 */ } }
    checks.push({ name: "pii", ok: ran && r.code !== 2, detail: ran && r.code === 2 ? `gate exited 2 (${r.err.slice(-200).trim()})` : ran ? `${findings} finding(s) for review in Out/pii.json` : `gate did not run (${r.err.slice(-200)})` });
  }
  const ok = checks.every((c) => c.ok);
  if (opts.persist !== false) {
    // The bytes measured, so a later reader (the eval stage) can tell these results are for the file it holds.
    const [sha256, scriptSha256] = [await videoSha(), createHash("sha256").update(readFileSync(runPaths(runDir).script)).digest("hex")];
    invariant(/^[0-9a-f]{64}$/.test(sha256) && /^[0-9a-f]{64}$/.test(scriptSha256), "verify.json binds the video and script sha256");
    writeJson(paths.verify, { verifiedAt: new Date().toISOString(), ok, sha256, scriptSha256, video: paths.video, checks });
  }
  for (const c of checks) log(`${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
  return { ok, checks };
}

/**
 * Essay mode: integrated −16 ± 2 LUFS. Voice mode: the house delivery lock Clean applies (−14 LUFS, −1 dBTP), with
 * ±1 LU and 0.5 dB of true-peak room for the render's AAC re-encode of the locked track, which moves integrated
 * loudness by tenths and can raise inter-sample peaks a few tenths above the lock.
 */
export function loudnessCheck(mode: RunMode, ebur128Log: string): Check {
  const I = Number(ebur128Log.match(/I:\s+(-?[\d.]+) LUFS/)?.[1] ?? NaN);
  if (mode !== "voice") return { name: "loudness", ok: Math.abs(I - TARGET_LUFS) <= 2, detail: `integrated ${I} LUFS (target ${TARGET_LUFS} ± 2)` };
  const tp = Number(ebur128Log.match(/True peak:\s+Peak:\s+(-?[\d.]+)/)?.[1] ?? NaN);
  const ok = Math.abs(I - VOICE_TARGET_LUFS) <= 1 && tp <= VOICE_TRUE_PEAK + 0.5;
  return { name: "loudness", ok, detail: `integrated ${I} LUFS, true peak ${tp} dBTP (target ${VOICE_TARGET_LUFS} ± 1 LUFS, ≤ ${VOICE_TRUE_PEAK + 0.5} dBTP)` };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const runArg = argValue(argv, "--run");
  if (!runArg) { console.error("usage: Verify.ts --run <slug|dir> [--check name] [--whisper-model m]"); process.exit(2); }
  const r = await verify(resolveRunDir(runArg), { only: argValue(argv, "--check"), whisperModel: argValue(argv, "--whisper-model") });
  process.exit(r.ok ? 0 : 1);
}
