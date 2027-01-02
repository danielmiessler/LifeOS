#!/usr/bin/env bun
/**
 * FaceBoxYuNet.ts — face geometry without Apple Vision, for Linux and for a Mac with no Swift compiler.
 *
 * Runs YuNet (OpenCV Zoo, MIT, FaceBoxYuNet.LICENSE) on the CPU through onnxruntime-web. ffmpeg decodes the
 * image. Nothing leaves the machine. Prints the same JSON as FaceBox.swift, so FaceBox.ts can use either.
 *
 * Usage:  bun FaceBoxYuNet.ts <image>      exits 1, printing nothing to stdout, when it cannot inspect the image
 *
 * The identity guard reads "no faces" as leave to send an image out, so this looks for reasons to say yes:
 * the whole image in all four orientations, then overlapping full-size tiles for small faces.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Face, FaceBoxResult } from "./FaceBox.ts";

const MODEL = join(import.meta.dir, "FaceBoxYuNet.onnx");
const MODEL_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4";
const SIZE = 640, STEP = 480, MIN_SCORE = 0.55;

type Box = { x: number; y: number; w: number; h: number; eyeY: number; score: number };
type Infer = (bgr: Uint8Array) => Promise<Record<string, Float32Array>>;

async function load(): Promise<Infer> {
  const bytes = readFileSync(MODEL);
  if (createHash("sha256").update(bytes).digest("hex") !== MODEL_SHA256) throw new Error("FaceBoxYuNet.onnx does not match its pinned hash");
  const ort = await import("onnxruntime-web");
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create(new Uint8Array(bytes), { executionProviders: ["wasm"] });
  return async (bgr) => {
    const n = SIZE * SIZE, x = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) { x[i] = bgr[i * 3]; x[n + i] = bgr[i * 3 + 1]; x[2 * n + i] = bgr[i * 3 + 2]; }
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", x, [1, 3, SIZE, SIZE]) });
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.data as Float32Array]));
  };
}

/** Boxes in the pixels of one SIZE × SIZE view. */
function decode(out: Record<string, Float32Array>): Box[] {
  const found: Box[] = [], unit = (v: number) => Math.min(1, Math.max(0, v));
  for (const s of [8, 16, 32]) {
    const cls = out[`cls_${s}`], obj = out[`obj_${s}`], box = out[`bbox_${s}`], kps = out[`kps_${s}`], cols = SIZE / s;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(unit(cls[i]) * unit(obj[i]));
      if (score < MIN_SCORE) continue;
      const col = i % cols, row = Math.floor(i / cols), w = Math.exp(box[i * 4 + 2]) * s, h = Math.exp(box[i * 4 + 3]) * s;
      found.push({ x: (col + box[i * 4]) * s - w / 2, y: (row + box[i * 4 + 1]) * s - h / 2, w, h, score, eyeY: ((kps[i * 10 + 1] + kps[i * 10 + 3]) / 2 + row) * s });
    }
  }
  return found;
}

/** Quarter-turn the square view clockwise. */
function turn(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) out.set(src.subarray((y * SIZE + x) * 3, (y * SIZE + x) * 3 + 3), (x * SIZE + SIZE - 1 - y) * 3);
  return out;
}
/** Undo one clockwise quarter-turn of a box; a turned face has no level eye line, so it takes FaceBox.swift's fallback. */
const unturn = (b: Box): Box => ({ x: b.y, y: SIZE - b.x - b.w, w: b.h, h: b.w, score: b.score, eyeY: SIZE - b.x - b.w + b.w * 0.42 });

/** Keep the best box of each overlapping group, including a part-face cut off by a tile edge. */
function merge(boxes: Box[]): Box[] {
  const kept: Box[] = [];
  for (const b of boxes.sort((p, q) => q.score - p.score)) {
    const same = kept.some((k) => {
      const shared = Math.max(0, Math.min(b.x + b.w, k.x + k.w) - Math.max(b.x, k.x)) * Math.max(0, Math.min(b.y + b.h, k.y + k.h) - Math.max(b.y, k.y));
      return shared > 0.4 * Math.min(b.w * b.h, k.w * k.h);
    });
    if (!same) kept.push(b);
  }
  return kept;
}

const starts = (length: number) => { const at = [0]; while (at[at.length - 1] + SIZE < length) at.push(Math.min(at[at.length - 1] + STEP, length - SIZE)); return at; };

export async function yuNetFaces(image: string): Promise<FaceBoxResult> {
  const quiet = { stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"], maxBuffer: 2 ** 31 - 1, timeout: 60_000 };
  // Stored pixels, like Vision's: an EXIF turn is not applied, and the four orientations below cover it.
  const [W, H] = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", image], quiet).toString().trim().split(",").map(Number);
  const raw = (filter: string[]) => new Uint8Array(execFileSync("ffmpeg", ["-v", "error", "-noautorotate", "-i", image, "-frames:v", "1", ...filter, "-pix_fmt", "bgr24", "-f", "rawvideo", "-"], quiet));
  if (!(W > 0 && H > 0)) throw new Error("no image size");
  const k = Math.min(SIZE / W, SIZE / H), sw = Math.max(1, Math.round(W * k)), sh = Math.max(1, Math.round(H * k));
  const full = raw([]), small = raw(["-vf", `scale=${sw}:${sh}`]);
  if (full.length !== W * H * 3 || small.length !== sw * sh * 3) throw new Error("image did not decode to its stated size");

  const infer = await load(), found: Box[] = [];
  const view = (src: Uint8Array, sw: number, sh: number, left: number, top: number) => {
    const out = new Uint8Array(SIZE * SIZE * 3), w = Math.min(SIZE, sw - left);
    for (let y = 0; y < Math.min(SIZE, sh - top); y++) out.set(src.subarray(((top + y) * sw + left) * 3, ((top + y) * sw + left + w) * 3), y * SIZE * 3);
    return out;
  };
  let whole = view(small, sw, sh, 0, 0);
  for (let turns = 0; turns < 4; turns++) {
    for (let b of decode(await infer(whole))) {
      for (let t = 0; t < turns; t++) b = unturn(b);
      found.push({ x: b.x / k, y: b.y / k, w: b.w / k, h: b.h / k, eyeY: b.eyeY / k, score: b.score });
    }
    whole = turn(whole);
  }
  if (Math.max(W, H) > SIZE) for (const top of starts(H)) for (const left of starts(W))
    for (const b of decode(await infer(view(full, W, H, left, top)))) found.push({ ...b, x: b.x + left, y: b.y + top, eyeY: b.eyeY + top });

  const faces: Face[] = merge(found).map((b) => ({ x: b.x / W, y: b.y / H, w: b.w / W, h: b.h / H, cx: (b.x + b.w / 2) / W, cy: (b.y + b.h / 2) / H, eyeY: b.eyeY / H }));
  return { w: W, h: H, faces: faces.sort((a, b) => b.w * b.h - a.w * a.h) };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await yuNetFaces(process.argv[2] ?? ""))); }
  catch (error) { console.error(`FaceBoxYuNet: ${error instanceof Error ? error.message.slice(0, 300) : "failed"}`); process.exit(1); }
}
