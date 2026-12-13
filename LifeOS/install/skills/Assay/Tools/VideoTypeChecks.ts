/**
 * VideoTypeChecks — the code checks a video type binds in the catalog (USER/BUSINESS/YouTubeVideoTypes.md) beyond the
 * base video eval set: what a type must show that the base set does not measure. Each reads only the video's pixels:
 * frames sampled by ffmpeg, words read by tesseract, faces found by Apple Vision (LIFEOS/TOOLS/FaceBox.ts).
 *
 *   name-tags        the host's name and one other name in the lower band through the content (two-person types)
 *   two-up           two faces, one centred in each half of the frame (guest conversation)
 *   vertical-short   a portrait frame, 3 minutes or less (shorts)
 *   captions-burned  burned-in words that change through the clip (shorts)
 *   face-centered    the speaker's face horizontally centred, when a speaker is on screen (shorts)
 *   halo-card        the "100% written by me" card in the bottom-right corner (his-voice post video)
 *
 * VideoEval wires them in as type-only checks: they run only when the render's type binds them (or --check names
 * them). Every function here returns the base set's CheckResult shape and never throws for a video it cannot read:
 * that is an unavailable result, never a pass.
 */
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faceBox, type Face } from "../../../LIFEOS/TOOLS/FaceBox.ts";
import { lifeosPath } from "../../../LIFEOS/TOOLS/Paths.ts";

export type TypeCheckStatus = "pass" | "fail" | "unavailable";
export type TypeCheckResult = { status: TypeCheckStatus; detail: string; metrics?: Record<string, unknown> };
const pass = (detail: string, metrics?: Record<string, unknown>): TypeCheckResult => ({ status: "pass", detail, metrics });
const fail = (detail: string, metrics?: Record<string, unknown>): TypeCheckResult => ({ status: "fail", detail, metrics });
const unavailable = (detail: string): TypeCheckResult => ({ status: "unavailable", detail });

/** The bars, in one place. */
export const TYPE_BARS = {
  shortMaxSec: 180.05,
  nameTagShare: 0.8,
  twoUpShare: 0.75,
  twoUpTolerance: 0.12,
  faceCenterTolerance: 0.1,
  faceCenterShare: 0.8,
  captionFramesMin: 4,
  captionDistinctMin: 3,
  captionCentre: 0.15,
  twoUpSeam: 3,
  haloShare: 0.85,
  wordConf: 55,
} as const;

export type Probe = { w: number; h: number; duration: number };

/** Display width, height (rotation applied) and duration of the first video stream. */
export function probeVideo(video: string): Probe {
  const r = Bun.spawnSync(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation:stream_tags=rotate:format=duration", "-of", "json", video]);
  if (r.exitCode !== 0) throw new Error(`ffprobe could not read ${video}`);
  const j = JSON.parse(r.stdout.toString()) as { streams?: { width?: number; height?: number; tags?: { rotate?: string }; side_data_list?: { rotation?: number }[] }[]; format?: { duration?: string } };
  const s = j.streams?.[0];
  if (!s?.width || !s?.height) throw new Error(`no video stream in ${video}`);
  const rot = Math.abs(Number(s.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? s.tags?.rotate ?? 0)) % 180;
  const duration = Number(j.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`no duration on ${video}`);
  return rot === 90 ? { w: s.height, h: s.width, duration } : { w: s.width, h: s.height, duration };
}

/** `n` times spread evenly over [from, to] of the video, as fractions of its duration. */
export function spread(duration: number, n: number, from = 0.05, to = 0.95): number[] {
  return Array.from({ length: n }, (_, i) => duration * (from + ((to - from) * (i + 0.5)) / n));
}

/** One frame at `t` as a PNG, through `vf` (a filter chain), into `dir`. */
async function frame(video: string, t: number, dir: string, name: string, vf: string): Promise<string> {
  const out = join(dir, name);
  const p = Bun.spawn(["ffmpeg", "-v", "error", "-ss", t.toFixed(3), "-i", video, "-frames:v", "1", "-vf", vf, "-y", out], { stdout: "ignore", stderr: "pipe" });
  const code = await p.exited;
  if (code !== 0 || !existsSync(out)) throw new Error(`ffmpeg could not take a frame at ${t.toFixed(1)} s`);
  return out;
}

export type Word = { text: string; conf: number; x: number; y: number; w: number; h: number };

/** Parse tesseract TSV into words with their confidence. Pure. */
export function parseWords(tsv: string): Word[] {
  const out: Word[] = [];
  for (const line of tsv.split("\n").slice(1)) {
    const c = line.split("\t");
    if (c.length < 12 || c[0] !== "5") continue;
    const text = c.slice(11).join("\t").trim();
    if (!text) continue;
    out.push({ text, conf: Number(c[10]), x: Number(c[6]), y: Number(c[7]), w: Number(c[8]), h: Number(c[9]) });
  }
  return out;
}

/** The words tesseract reads in a PNG (sparse text mode). */
export async function ocrWords(png: string): Promise<Word[]> {
  const p = Bun.spawn(["tesseract", png, "stdout", "--psm", "11", "tsv"], { stdout: "pipe", stderr: "ignore" });
  const tsv = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(`tesseract failed on ${png}`);
  return parseWords(tsv);
}

/** A word reduced to its letters and digits, lower case. Pure. */
export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Words that are confident and real (two or more letters or digits). Pure. */
export const confident = (ws: Word[]) => ws.filter((w) => w.conf >= TYPE_BARS.wordConf && norm(w.text).length >= 2);

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "video-type-"));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Run `fn` over `items` at most `n` at a time, results in order. */
async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

// ---------- vertical-short ----------

/** A portrait frame, 3 minutes or less. Pure over the probe. */
export function verticalShortVerdict(p: Probe): TypeCheckResult {
  const portrait = p.h > p.w, short = p.duration <= TYPE_BARS.shortMaxSec;
  const m = { width: p.w, height: p.h, seconds: Number(p.duration.toFixed(2)) };
  if (portrait && short) return pass(`portrait ${p.w}x${p.h}, ${p.duration.toFixed(1)} s`, m);
  return fail([portrait ? "" : `not portrait (${p.w}x${p.h})`, short ? "" : `${p.duration.toFixed(2)} s is over the 180 s a short may run`].filter(Boolean).join("; "), m);
}

export async function verticalShort(video: string): Promise<TypeCheckResult> {
  try { return verticalShortVerdict(probeVideo(video)); } catch (e) { return unavailable((e as Error).message); }
}

// ---------- captions-burned ----------

/** A frame's caption words, kept only when they sit as a line centred across the frame (captions, not a screen's text). */
export function centredLine(words: Word[], width: number): string[] {
  if (words.length < 2) return [];
  const mid = words.reduce((s, w) => s + w.x + w.w / 2, 0) / words.length / width;
  return Math.abs(mid - 0.5) <= TYPE_BARS.captionCentre ? words.map((w) => norm(w.text)) : [];
}

/** Burned-in captions: a centred line of words on most sampled frames, and the words change through the clip. Pure over the reads. */
export function captionsVerdict(frames: string[][]): TypeCheckResult {
  const withWords = frames.filter((f) => f.length >= 2);
  const distinct = new Set(withWords.map((f) => f.join(" "))).size;
  const m = { frames: frames.length, withWords: withWords.length, distinct };
  if (withWords.length >= TYPE_BARS.captionFramesMin && distinct >= TYPE_BARS.captionDistinctMin) return pass(`words read on ${withWords.length} of ${frames.length} frames, ${distinct} different lines`, m);
  if (withWords.length < TYPE_BARS.captionFramesMin) return fail(`burned-in words read on only ${withWords.length} of ${frames.length} frames (needs ${TYPE_BARS.captionFramesMin})`, m);
  return fail(`the words on screen do not change (${distinct} different lines on ${withWords.length} frames): a title or diagram, not captions`, m);
}

export async function captionsBurned(video: string): Promise<TypeCheckResult> {
  try {
    const p = probeVideo(video);
    return await withDir(async (dir) => {
      const times = spread(p.duration, 6, 0.03, 0.97);
      // The caption band (below the face, above the platform's own controls), white caption ink kept as black on white.
      const vf = "scale=1080:-2,crop=iw:ih*0.42:0:ih*0.5,format=gray,lut=y='if(gt(val,200),0,255)'";
      const reads = await pool(times, 3, async (t, i) => centredLine(confident(await ocrWords(await frame(video, t, dir, `c${i}.png`, vf))), 1080));
      return captionsVerdict(reads);
    });
  } catch (e) { return unavailable((e as Error).message); }
}

// ---------- faces ----------

async function facesAt(video: string, times: number[], dir: string): Promise<(Face[] | null)[]> {
  return pool(times, 4, async (t, i) => faceBox(await frame(video, t, dir, `f${i}.png`, "scale=1280:-2"))?.faces ?? null);
}

/** The speaker centred: on frames with a face, the largest face's centre within the tolerance of the middle. Pure. */
export function faceCenteredVerdict(frames: (Face[] | null)[]): TypeCheckResult {
  if (frames.every((f) => f === null)) return unavailable("Apple Vision could not run on any frame");
  const faced = frames.filter((f): f is Face[] => !!f && f.length > 0);
  if (faced.length <= 1) return pass(`a face on ${faced.length} of ${frames.length} frames: not a talking-head clip, nothing to centre`, { faced: faced.length });
  const off = faced.map((f) => Math.abs(f[0].cx - 0.5));
  const ok = off.filter((d) => d <= TYPE_BARS.faceCenterTolerance).length;
  const m = { faced: faced.length, centred: ok, worst: Number(Math.max(...off).toFixed(3)) };
  if (ok / faced.length >= TYPE_BARS.faceCenterShare) return pass(`the speaker is centred on ${ok} of ${faced.length} frames with a face`, m);
  return fail(`the speaker is off centre on ${faced.length - ok} of ${faced.length} frames with a face (worst ${(Math.max(...off) * 100).toFixed(0)}% of the width from the middle)`, m);
}

export async function faceCentered(video: string): Promise<TypeCheckResult> {
  try { const p = probeVideo(video); return await withDir(async (dir) => faceCenteredVerdict(await facesAt(video, spread(p.duration, 8), dir))); }
  catch (e) { return unavailable((e as Error).message); }
}

/**
 * How hard the frame breaks at its vertical centre line: the mean step between the two middle columns over the median
 * step between neighbouring columns elsewhere. A two-up composite of two cameras breaks there; one wide shot does not. Pure.
 */
export function seamScore(gray: Uint8Array, w: number, h: number): number {
  const step = (x: number) => { let s = 0; for (let y = 0; y < h; y++) s += Math.abs(gray[y * w + x + 1] - gray[y * w + x]); return s / h; };
  const mid = Math.floor(w / 2) - 1;
  const rest = Array.from({ length: w - 1 }, (_, x) => x).filter((x) => Math.abs(x - mid) > 4).map(step).sort((a, b) => a - b);
  const base = Math.max(rest[Math.floor(rest.length / 2)], 0.5);
  return Math.max(step(mid - 1), step(mid), step(mid + 1)) / base;
}

/** Two-up: a face centred in each half, on a frame split at its centre line, on most frames. `seams` is each frame's seamScore. Pure. */
export function twoUpVerdict(frames: (Face[] | null)[], seams: number[] = frames.map(() => Infinity)): TypeCheckResult {
  if (frames.every((f) => f === null)) return unavailable("Apple Vision could not run on any frame");
  const tol = TYPE_BARS.twoUpTolerance;
  const good = frames.filter((f, i) => !!f && f.some((x) => Math.abs(x.cx - 0.25) <= tol) && f.some((x) => Math.abs(x.cx - 0.75) <= tol) && seams[i] >= TYPE_BARS.twoUpSeam).length;
  const m = { frames: frames.length, twoUp: good, seams: seams.map((s) => Number(s.toFixed(1))) };
  if (good / frames.length >= TYPE_BARS.twoUpShare) return pass(`one face centred in each half on ${good} of ${frames.length} frames`, m);
  return fail(`one face centred in each half on only ${good} of ${frames.length} frames (needs ${Math.ceil(frames.length * TYPE_BARS.twoUpShare)})`, m);
}

async function seamAt(video: string, t: number): Promise<number> {
  const w = 320, h = 180;
  const p = Bun.spawn(["ffmpeg", "-v", "error", "-ss", t.toFixed(3), "-i", video, "-frames:v", "1", "-vf", `scale=${w}:${h},format=gray`, "-f", "rawvideo", "-"], { stdout: "pipe", stderr: "ignore" });
  const raw = new Uint8Array(await new Response(p.stdout).arrayBuffer());
  if ((await p.exited) !== 0 || raw.length !== w * h) throw new Error(`ffmpeg could not take a frame at ${t.toFixed(1)} s`);
  return seamScore(raw, w, h);
}

export async function twoUp(video: string): Promise<TypeCheckResult> {
  try {
    const p = probeVideo(video);
    const times = spread(p.duration, 8, 0.1, 0.9);
    return await withDir(async (dir) => twoUpVerdict(await facesAt(video, times, dir), await pool(times, 4, (t) => seamAt(video, t))));
  } catch (e) { return unavailable((e as Error).message); }
}

// ---------- name-tags ----------

/**
 * Where the name-tag config lives: NameTags.json in the USER customizations of the install's camera-footage skill
 * (`camera_footage_skill` in the Assay USER config, read by VideoEval.cameraFootageSkill). Null when the install names
 * none. VideoEval imports this file, so it is loaded on demand, never statically.
 */
export async function nameTagsConfigPath(): Promise<string | null> {
  const { cameraFootageSkill } = await import("./VideoEval.ts");
  const skill = cameraFootageSkill();
  return skill ? lifeosPath("USER", "CUSTOMIZATIONS", "SKILLS", skill, "NameTags.json") : null;
}

/** The host's name and title from a name-tag config file, or null (no path, an unreadable file, or no host name). */
export function hostTag(path: string | null): { name: string; title: string } | null {
  if (!path) return null;
  try {
    const h = (JSON.parse(readFileSync(path, "utf8")) as { host?: { name?: unknown; title?: unknown } }).host;
    return typeof h?.name === "string" && h.name.trim() ? { name: h.name.trim(), title: typeof h.title === "string" ? h.title.trim() : "" } : null;
  } catch { return null; }
}

const STOP = new Set(["the", "and", "for", "with", "you", "this", "that", "are", "was", "but", "not", "have", "from", "they", "what", "your", "subscribe"]);

/**
 * Name tags: the host's name read on most frames of the content, and one other name, on the other half of the frame
 * from the host's (the guest's tag sits under the guest), read on as many. `frames` holds the confident words of each
 * frame's lower band, `width` that band's width in pixels. The host's title is never taken for a second name. Pure.
 */
export function nameTagsVerdict(frames: Word[][], host: { name: string; title: string } | string, width = 2880): TypeCheckResult {
  const h = typeof host === "string" ? { name: host, title: "" } : host;
  const hostTokens = h.name.split(/\s+/).map(norm).filter((t) => t.length >= 2);
  const own = new Set([...hostTokens, ...h.title.split(/\s+/).map(norm).filter(Boolean)]);
  const share = TYPE_BARS.nameTagShare;
  const need = Math.ceil(frames.length * share);
  const hostHits = frames.filter((f) => hostTokens.every((t) => f.some((w) => norm(w.text) === t))).length;
  const counts = new Map<string, number>();
  for (const f of frames) {
    const hw = f.filter((w) => hostTokens.includes(norm(w.text)));
    const hostX = hw.length ? hw.reduce((s, w) => s + w.x + w.w / 2, 0) / hw.length / width : null;
    const seen = new Set<string>();
    for (const w of f) {
      const t = norm(w.text);
      if (t.length < 3 || !/[a-z]/.test(t) || own.has(t) || STOP.has(t) || seen.has(t)) continue;
      // A second name sits under the other speaker: on the other half of the frame from the host's tag.
      if (hostX === null || (hostX < 0.5) === ((w.x + w.w / 2) / width < 0.5)) continue;
      seen.add(t);
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
  }
  const [guest, guestHits] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  const m = { frames: frames.length, host: hostHits, guestWord: guest || null, guest: guestHits };
  const problems: string[] = [];
  if (hostHits < need) problems.push(`the host's name (${h.name}) is read on ${hostHits} of ${frames.length} frames`);
  if (guestHits < need) problems.push(guest ? `no second name holds through the content (the steadiest word, "${guest}", is read on ${guestHits} of ${frames.length})` : "no second name is read in the lower band");
  if (problems.length) return fail(`${problems.join("; ")} (needs ${need} of ${frames.length})`, m);
  return pass(`the host's name on ${hostHits} and a second name ("${guest}") under the other speaker on ${guestHits} of ${frames.length} frames through the content`, m);
}

export async function nameTags(video: string, given?: { name: string; title: string } | null): Promise<TypeCheckResult> {
  const host = given !== undefined ? given : hostTag(await nameTagsConfigPath());
  if (!host) return unavailable("no host name in the camera-footage skill's NameTags.json (camera_footage_skill in the Assay USER config names the skill), so the host's tag cannot be looked for");
  try {
    const p = probeVideo(video);
    return await withDir(async (dir) => {
      // The middle of the content: clear of a bumper and a sponsor intro at the start and of an end card.
      const times = spread(p.duration, 10, 0.15, 0.9);
      const reads = await pool(times, 3, async (t, i) => confident(await ocrWords(await frame(video, t, dir, `n${i}.png`, "scale=1920:-2,crop=iw:ih*0.4:0:ih*0.6,scale=iw*1.5:-2,format=gray"))));
      return nameTagsVerdict(reads, host, 2880);
    });
  } catch (e) { return unavailable((e as Error).message); }
}

// ---------- halo-card ----------

/** The Halo card's line read in the bottom-right corner on most frames. `frames` holds each corner's text. Pure. */
export function haloVerdict(frames: string[]): TypeCheckResult {
  const hit = frames.filter((t) => /written\s*by\s*me/i.test(t) && !/\bnot\s+written/i.test(t)).length;
  const m = { frames: frames.length, card: hit };
  if (hit / frames.length >= TYPE_BARS.haloShare) return pass(`"written by me" read in the bottom-right corner on ${hit} of ${frames.length} frames`, m);
  return fail(`the Halo card ("100% written by me") is read in the bottom-right corner on only ${hit} of ${frames.length} frames`, m);
}

export async function haloCard(video: string): Promise<TypeCheckResult> {
  try {
    const p = probeVideo(video);
    return await withDir(async (dir) => {
      const times = spread(p.duration, 8, 0.04, 0.96);
      const reads = await pool(times, 4, async (t, i) => (await ocrWords(await frame(video, t, dir, `h${i}.png`, "scale=1920:-2,crop=iw*0.45:ih*0.3:iw*0.55:ih*0.7,scale=iw*2:-2,format=gray"))).map((w) => w.text).join(" "));
      return haloVerdict(reads);
    });
  } catch (e) { return unavailable((e as Error).message); }
}
