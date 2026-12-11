/**
 * ImagePerception: prompts and decoders for Nano Banana 3's promptable dense visual perception.
 *
 * The model answers a perception prompt with an ordinary RGB image: a flat-colour segmentation map,
 * a metric depth map drawn along a rainbow colour curve, or a surface-normal map. This file holds the
 * vendor's prompts and turns those RGB maps back into masks, metres and unit vectors.
 *
 * Source: github.com/google-gemini/cookbook, notebook "Promptable_visual_perception.ipynb",
 * Apache License 2.0, ported 2026-12-09. Prompt strings are the notebook's own, collapsed to one line
 * the way its _clean_prompt does. Plotting, reporting, COCO-RLE export and network helpers are not ported.
 *
 * Pure and dependency-free: no file, network or process access. Callers decode image files to raw RGB
 * (3 bytes per pixel, row-major, top-left origin) before calling in.
 */

export type Rgb = readonly [number, number, number];

/** 3 bytes per pixel, row-major, top-left origin. */
export interface RawRgb {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Inclusive pixel bounds. */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** mask: one byte per pixel, 0 or 255. */
export interface Segment {
  label: string;
  color: Rgb;
  mask: Uint8Array;
  pixels: number;
  box: Box;
}

/** 0-1000 coordinates: box [ymin, xmin, ymax, xmax], point [y, x]. */
export interface BoxPointTarget {
  label?: string;
  box?: readonly [number, number, number, number];
  point?: readonly [number, number];
  color?: Rgb;
}

type LegendEntry = { label: string; color: Rgb };

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

function checkImage(img: RawRgb, fn: string): void {
  const { width, height } = img;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`${fn}: width and height must be positive integers, got ${width}x${height}.`);
  }
  if (!(img.data instanceof Uint8Array) || img.data.length !== width * height * 3) {
    throw new Error(
      `${fn}: expected ${width * height * 3} bytes (3 per pixel, RGB without alpha) for ${width}x${height}, ` +
        `got ${img.data?.length}. Convert the image to raw 8-bit RGB first.`,
    );
  }
}

function checkRgb(c: Rgb, what: string): void {
  if (!Array.isArray(c) || c.length !== 3 || !c.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
    throw new Error(`${what} must be three integers 0-255, got ${JSON.stringify(c)}.`);
  }
}

/** Python's round(): halves go to the even neighbour. The notebook's palette and band sizes depend on it. */
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function formatEnglishList(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return items.slice(0, -1).join(", ") + ", and " + items[items.length - 1];
}

function rgbToHex(c: Rgb): string {
  return "#" + c.map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join("");
}

/** Python json.dumps with its default separators and ensure_ascii, so the prompt matches the notebook's byte for byte. */
function pyJson(v: unknown): string {
  if (typeof v === "string") {
    let s = '"';
    for (const ch of v) {
      const code = ch.codePointAt(0)!;
      if (ch === '"') s += '\\"';
      else if (ch === "\\") s += "\\\\";
      else if (ch === "\n") s += "\\n";
      else if (ch === "\r") s += "\\r";
      else if (ch === "\t") s += "\\t";
      else if (ch === "\b") s += "\\b";
      else if (ch === "\f") s += "\\f";
      else if (code >= 0x20 && code <= 0x7e) s += ch;
      else {
        // ensure_ascii writes UTF-16 code units, so a character outside the BMP becomes a surrogate pair.
        for (let i = 0; i < ch.length; i++) s += "\\u" + ch.charCodeAt(i).toString(16).padStart(4, "0");
      }
    }
    return s + '"';
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`pyJson: number must be finite, got ${v}.`);
    return String(v);
  }
  if (Array.isArray(v)) return "[" + v.map(pyJson).join(", ") + "]";
  if (v !== null && typeof v === "object") {
    return "{" + Object.entries(v).map(([k, x]) => `${pyJson(k)}: ${pyJson(x)}`).join(", ") + "}";
  }
  throw new Error(`pyJson: unsupported value ${String(v)}.`);
}

function boxOf(mask: Uint8Array, width: number, height: number): Box | null {
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x] !== 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

/** The notebook's _is_empty_mask: every channel of every pixel within 10 of black. */
function isEmptyMap(img: RawRgb): boolean {
  const d = img.data;
  for (let i = 0; i < d.length; i++) if (d[i] >= 10) return false;
  return true;
}

/** Half-width of row dy in the notebook's elliptical structuring element (it mirrors OpenCV's MORPH_ELLIPSE). */
function ellipseHalfWidth(radius: number, dy: number): number {
  return Math.floor(radius * Math.sqrt(Math.max(0, 1 - (dy / radius) ** 2)) + 0.5);
}

/** Elliptical dilation of a 0/nonzero mask, zero beyond the edges; returns 0/1. */
function dilateBits(src: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const out = new Uint8Array(width * height);
  if (radius <= 0) {
    for (let i = 0; i < src.length; i++) out[i] = src[i] !== 0 ? 1 : 0;
    return out;
  }
  // Per-row prefix counts make each horizontal window test O(1), so the cost is pixels x (2r+1).
  const stride = width + 1;
  const prefix = new Int32Array(stride * height);
  for (let y = 0; y < height; y++) {
    let acc = 0;
    for (let x = 0; x < width; x++) {
      if (src[y * width + x] !== 0) acc++;
      prefix[y * stride + x + 1] = acc;
    }
  }
  const half: number[] = [];
  for (let dy = -radius; dy <= radius; dy++) half.push(ellipseHalfWidth(radius, dy));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let dy = -radius; dy <= radius; dy++) {
        const sy = y + dy;
        if (sy < 0 || sy >= height) continue;
        const hw = half[dy + radius];
        const a = Math.max(0, x - hw);
        const b = Math.min(width - 1, x + hw);
        if (prefix[sy * stride + b + 1] - prefix[sy * stride + a] > 0) {
          out[y * width + x] = 1;
          break;
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Segmentation prompts
// ---------------------------------------------------------------------------------------------

/** k maximally separated non-black colours by farthest-point sampling on an RGB grid (generate_distinct_rgb_colors). */
export function distinctColors(k: number): Rgb[] {
  if (!Number.isInteger(k) || k < 0) throw new Error(`distinctColors: k must be a whole number of colours, got ${k}.`);
  if (k === 0) return [];
  let s = 2;
  while (s ** 3 - 1 < k) s++;
  const vals: number[] = [];
  for (let i = 0; i < s; i++) vals.push(roundHalfEven((i * 255.0) / (s - 1)));
  const candidates: Rgb[] = [];
  for (const r of vals) for (const g of vals) for (const b of vals) if (r !== 0 || g !== 0 || b !== 0) candidates.push([r, g, b]);
  const norm2 = (c: Rgb) => c[0] ** 2 + c[1] ** 2 + c[2] ** 2;
  const lexCmp = (a: Rgb, b: Rgb) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (k >= candidates.length) {
    return [...candidates].sort((a, b) => norm2(b) - norm2(a) || lexCmp(a, b)).slice(0, k);
  }
  const dist = (a: Rgb, b: Rgb) => Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
  const first: Rgb = [255, 0, 0];
  const selected: Rgb[] = [first];
  const pool: { c: Rgb; d: number }[] = [];
  for (const c of candidates) {
    if (lexCmp(c, first) === 0) continue;
    pool.push({ c, d: Math.min(dist(c, first), Math.sqrt(norm2(c))) });
  }
  while (selected.length < k) {
    let bi = 0;
    for (let i = 1; i < pool.length; i++) {
      const a = pool[i], b = pool[bi];
      if (a.d > b.d || (a.d === b.d && (norm2(a.c) > norm2(b.c) || (norm2(a.c) === norm2(b.c) && lexCmp(a.c, b.c) > 0)))) bi = i;
    }
    const best = pool[bi].c;
    selected.push(best);
    pool.splice(bi, 1);
    for (const p of pool) p.d = Math.min(p.d, dist(p.c, best));
  }
  return selected;
}

/** Open-vocabulary instance segmentation: every instance in its own colour on black (prompt_instance_seg). */
export function instanceSegPrompt(targets: string | readonly string[], allowAbstention = true): string {
  const target =
    typeof targets === "string" ? targets.trim() : formatEnglishList(targets.map((t) => t.trim()).filter((t) => t));
  if (!target) throw new Error("instanceSegPrompt: name at least one kind of object to segment.");
  let base =
    "Based on this image, generate an image of the corresponding instance segmentation map, where each instance of " +
    `"${target}" is segmented in a distinct color, and the rest of the pixels are solid black.`;
  if (allowAbstention) base += ` If there is no instance of "${target}" visible in the image, just reply "Nothing to segment."`;
  return base;
}

/** Semantic segmentation with a fixed palette, plus the legend to decode it with (prompt_semantic_seg). */
export function semanticSegPrompt(
  classes: readonly string[],
  opts: { fullScene?: boolean; palette?: readonly Rgb[] } = {},
): { prompt: string; legend: { label: string; color: Rgb }[] } {
  const names = classes.map((c) => c.trim()).filter((c) => c);
  if (names.length === 0) throw new Error("semanticSegPrompt: give at least one class name.");
  const colors = opts.palette ? [...opts.palette] : distinctColors(names.length);
  if (colors.length < names.length) {
    throw new Error(`semanticSegPrompt: palette has ${colors.length} colors, but ${names.length} classes were requested.`);
  }
  colors.forEach((c, i) => checkRgb(c, `semanticSegPrompt: palette[${i}]`));
  const legend = names.map((label, i) => ({ label, color: colors[i] }));
  const lines = legend.map((e) => `${e.label}: RGB(${e.color[0]}, ${e.color[1]}, ${e.color[2]})`);
  let header: string;
  if (opts.fullScene) {
    header =
      "[TASK: SEMANTIC_SEGMENTATION] Generate a semantic segmentation map where each pixel is assigned one of the " +
      "following RGB colors (do not use black (0, 0, 0) or any unlisted color):";
  } else {
    header =
      "[TASK: SEMANTIC_SEGMENTATION] Generate a semantic segmentation map where each pixel is assigned one of the " +
      "following RGB colors, and fill all other pixels with solid black RGB(0, 0, 0) (do not use any unlisted color):";
    lines.push("segmentation background: RGB(0, 0, 0)");
  }
  return { prompt: header + "\n" + lines.join("\n"), legend };
}

/**
 * White-on-black mask of what a phrase or a question points at. A description ending in "?" takes the
 * notebook's reasoning-question wording (prompt_reasoning_seg), any other its referring wording
 * (prompt_referring_seg).
 */
export function referringSegPrompt(description: string): string {
  const text = description.trim();
  if (!text) throw new Error("referringSegPrompt: describe the object or region to segment.");
  if (text.endsWith("?")) {
    return (
      "[TASK: REFERRING_SEGMENTATION] Answer the question by generating an image of the segmentation mask where only " +
      `the exact concrete visible object(s) or part(s) answering "${text}" are filled with solid white and the rest of ` +
      "the image is filled with solid black. Look closely at small or subtle details so the exact answering object or " +
      "part is cleanly highlighted."
    );
  }
  return (
    "[TASK: REFERRING_SEGMENTATION] Generate an image of the segmentation mask where only the exact object(s) or region " +
    `described as "${text}" are filled with solid white and the rest of the image is filled with solid black.`
  );
}

function checkCoords(v: readonly number[], n: number, what: string): void {
  if (!Array.isArray(v) || v.length !== n || !v.every((x) => Number.isFinite(x) && x >= 0 && x <= 1000)) {
    throw new Error(`${what} must be ${n} numbers on the 0-1000 scale, got ${JSON.stringify(v)}.`);
  }
}

/** Interactive segmentation from boxes and points, as the notebook's Color JSON spec (prompt_color_json_seg). */
export function boxPointSegPrompt(
  targets: readonly BoxPointTarget[],
): { prompt: string; legend: { label: string; color: Rgb }[] } {
  if (targets.length === 0) throw new Error("boxPointSegPrompt: give at least one box or point.");
  const auto = distinctColors(targets.filter((t) => t.color === undefined).length);
  let autoIdx = 0;
  const specs: string[] = [];
  const legend: LegendEntry[] = [];
  targets.forEach((t, i) => {
    const n = i + 1;
    if (t.box === undefined && t.point === undefined) {
      throw new Error(`boxPointSegPrompt: target ${n} needs a box or a point to say which object it means.`);
    }
    if (t.box !== undefined) {
      checkCoords(t.box, 4, `boxPointSegPrompt: target ${n} box`);
      if (t.box[0] > t.box[2] || t.box[1] > t.box[3]) {
        throw new Error(`boxPointSegPrompt: target ${n} box is [ymin, xmin, ymax, xmax]; got min above max.`);
      }
    }
    if (t.point !== undefined) checkCoords(t.point, 2, `boxPointSegPrompt: target ${n} point`);
    if (t.color !== undefined) checkRgb(t.color, `boxPointSegPrompt: target ${n} color`);
    const color = t.color ?? auto[autoIdx++];
    const item: Record<string, unknown> = {};
    if (t.label !== undefined) item.label = t.label;
    if (t.box !== undefined) item.box_2d = [...t.box];
    if (t.point !== undefined) item.point = [...t.point];
    item.mask_hex_color = rgbToHex(color);
    specs.push(pyJson(item));
    const label = t.label !== undefined ? t.label : t.box !== undefined ? `box_${n}` : `point_${n}`;
    legend.push({ label, color });
  });
  specs.push(pyJson({ label: "segmentation background", mask_hex_color: "#000000" }));
  const jsonSpec = "[\n  " + specs.join(",\n  ") + "\n]";
  const prompt =
    "[TASK: INSTANCE_SEGMENTATION] Generate an image of the flat, solid-color segmentation mask for the objects " +
    "listed below (coordinates are 0-1000 with y vertical 0=top and x horizontal 0=left; \"point\": [y, x], " +
    "\"box_2d\": [ymin, xmin, ymax, xmax]). Fill only the single target instance at each point or box with its exact " +
    "solid mask_hex_color, and fill everything else with solid black (#000000):\n```json\n" +
    jsonSpec +
    "\n```";
  return { prompt, legend };
}

// ---------------------------------------------------------------------------------------------
// Segmentation decoders
// ---------------------------------------------------------------------------------------------

/** Binary mask by strict thresholding of the mean channel value (decode_binary_mask). */
export function decodeBinaryMask(
  img: RawRgb,
  opts: { threshold?: number } = {},
): { mask: Uint8Array; pixels: number; box: Box | null } {
  checkImage(img, "decodeBinaryMask");
  const threshold = opts.threshold ?? 127;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255) {
    throw new Error(`decodeBinaryMask: threshold must be 0-255, got ${threshold}.`);
  }
  const n = img.width * img.height;
  const mask = new Uint8Array(n);
  if (isEmptyMap(img)) return { mask, pixels: 0, box: null };
  const d = img.data;
  let pixels = 0;
  for (let i = 0; i < n; i++) {
    // The notebook takes the float mean and casts to uint8, which truncates.
    const gray = Math.floor((d[3 * i] + d[3 * i + 1] + d[3 * i + 2]) / 3);
    if (gray > threshold) {
      mask[i] = 255;
      pixels++;
    }
  }
  return { mask, pixels, box: pixels ? boxOf(mask, img.width, img.height) : null };
}

/** Drop labelled pixels with fewer than minNeighbors same-label 8-neighbours; edges replicate, as numpy's "edge" pad. */
function speckleFilter(labels: Int32Array, width: number, height: number, minNeighbors: number): Int32Array {
  if (minNeighbors <= 0) return labels;
  const out = labels.slice();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = labels[y * width + x];
      if (v <= 0) continue;
      let same = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const sy = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          if (dy === 0 && dx === 0) continue;
          const sx = Math.min(width - 1, Math.max(0, x + dx));
          if (labels[sy * width + sx] === v) same++;
        }
      }
      if (same < minNeighbors) out[y * width + x] = 0;
    }
  }
  return out;
}

/**
 * Semantic or box/point maps: each pixel goes to the nearest legend colour (or black) when within
 * tolerance (decode_palette_masks). Segments come back in legend order; a class under minPixels is left out.
 */
export function decodePaletteMasks(
  img: RawRgb,
  legend: readonly { label: string; color: Rgb }[],
  opts: { tolerance?: number; minPixels?: number } = {},
): Segment[] {
  checkImage(img, "decodePaletteMasks");
  legend.forEach((e, i) => checkRgb(e.color, `decodePaletteMasks: legend[${i}].color`));
  const tolerance = opts.tolerance ?? 140;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error(`decodePaletteMasks: tolerance must be >= 0, got ${tolerance}.`);
  const { width, height } = img;
  const n = width * height;
  if (legend.length === 0 || isEmptyMap(img)) return [];
  const palette: Rgb[] = [[0, 0, 0], ...legend.map((e) => e.color)];
  const maxD2 = tolerance * tolerance;
  const d = img.data;
  const cache = new Map<number, number>();
  const labels = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const r = d[3 * i], g = d[3 * i + 1], b = d[3 * i + 2];
    const key = (r << 16) | (g << 8) | b;
    let lab = cache.get(key);
    if (lab === undefined) {
      let bi = 0;
      let bd = Infinity;
      for (let p = 0; p < palette.length; p++) {
        const c = palette[p];
        const dd = (r - c[0]) ** 2 + (g - c[1]) ** 2 + (b - c[2]) ** 2;
        if (dd < bd) {
          bd = dd;
          bi = p;
        }
      }
      lab = bd <= maxD2 ? bi : 0;
      cache.set(key, lab);
    }
    labels[i] = lab;
  }
  const cleaned = speckleFilter(labels, width, height, 1);
  const minPx = opts.minPixels ?? Math.max(1, Math.floor(1e-4 * n));
  const out: Segment[] = [];
  legend.forEach((entry, li) => {
    const id = li + 1;
    const mask = new Uint8Array(n);
    let pixels = 0;
    for (let i = 0; i < n; i++) {
      if (cleaned[i] === id) {
        mask[i] = 255;
        pixels++;
      }
    }
    if (pixels === 0 || pixels < minPx) return;
    out.push({ label: entry.label, color: entry.color, mask, pixels, box: boxOf(mask, width, height)! });
  });
  return out;
}

const INSTANCE_MERGE_TOL = 22;
const INSTANCE_MERGE_BBOX_FACTOR = 5;
const INSTANCE_BAND_DIAG_PCT = 0.15;
const INSTANCE_MAX_COMPONENTS = 1500;

/**
 * Flat-colour instance maps with unknown colours (decode_instance_masks): flood-fill from pixels whose whole
 * 3x3 neighbourhood shares a colour, merge regions of near-equal colour, then hand each pixel near a region
 * to the closest region colour. Labels "instance_1", "instance_2", ... largest first.
 *
 * The notebook shrinks maps above 512 px a side before decoding, because its flood fill runs in Python
 * loops. Here it runs on typed arrays at the map's own resolution, so masks keep their full detail.
 */
export function decodeInstanceMasks(img: RawRgb, opts: { minPixels?: number; tolerance?: number } = {}): Segment[] {
  checkImage(img, "decodeInstanceMasks");
  const colorTol = opts.tolerance ?? 36;
  if (!Number.isFinite(colorTol) || colorTol < 0) throw new Error(`decodeInstanceMasks: tolerance must be >= 0, got ${colorTol}.`);
  if (opts.minPixels !== undefined && (!Number.isFinite(opts.minPixels) || opts.minPixels < 0)) {
    throw new Error(`decodeInstanceMasks: minPixels must be >= 0, got ${opts.minPixels}.`);
  }
  const { width: w, height: h } = img;
  const n = w * h;
  if (h < 3 || w < 3 || isEmptyMap(img)) return [];
  const d = img.data;
  const tolSqF = colorTol * colorTol;
  const tolSqInt = Math.floor(tolSqF);
  const band = Math.max(1, roundHalfEven((INSTANCE_BAND_DIAG_PCT / 100) * Math.hypot(h, w)));
  const minArea = opts.minPixels ?? Math.floor(1e-4 * n);
  const minPx = Math.min(Math.max(20, Math.floor(minArea / 5)), Math.max(1, minArea));

  // Step 1: background test, 3x3 cores, 8-connected flood fill from each core.
  const isBg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (d[3 * i] ** 2 + d[3 * i + 1] ** 2 + d[3 * i + 2] ** 2 <= tolSqInt) isBg[i] = 1;
  }
  const pw = w + 2, ph = h + 2;
  const lbl = new Int32Array(pw * ph).fill(-1);
  const pr = new Uint8Array(pw * ph), pg = new Uint8Array(pw * ph), pb = new Uint8Array(pw * ph);
  for (let x = 0; x < pw; x++) {
    lbl[x] = 0;
    lbl[(ph - 1) * pw + x] = 0;
  }
  for (let y = 0; y < ph; y++) {
    lbl[y * pw] = 0;
    lbl[y * pw + pw - 1] = 0;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, p = (y + 1) * pw + (x + 1);
      pr[p] = d[3 * i];
      pg[p] = d[3 * i + 1];
      pb[p] = d[3 * i + 2];
      if (isBg[i]) lbl[p] = 0;
    }
  }
  const nb = [-pw - 1, -pw, -pw + 1, -1, 1, pw - 1, pw, pw + 1];
  const queue = new Int32Array(n);
  const cnt: number[] = [], sums: [number, number, number][] = [], boxes: [number, number, number, number][] = [];
  let cur = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (isBg[i]) continue;
      const seed = (y + 1) * pw + (x + 1);
      let core = true;
      for (const off of nb) {
        const q = seed + off;
        const qi = (Math.floor(q / pw) - 1) * w + (q % pw) - 1;
        if (isBg[qi] || (pr[q] - pr[seed]) ** 2 + (pg[q] - pg[seed]) ** 2 + (pb[q] - pb[seed]) ** 2 > tolSqF) {
          core = false;
          break;
        }
      }
      if (!core || lbl[seed] !== -1) continue;
      let touchesBg = false;
      for (const off of nb) if (lbl[seed + off] === 0) touchesBg = true;
      if (touchesBg) continue;
      const sr = pr[seed], sg = pg[seed], sb = pb[seed];
      const id = cur + 1;
      lbl[seed] = id;
      let head = 0, tail = 0;
      queue[tail++] = seed;
      let rs = 0, gs = 0, bs = 0;
      let y0 = Math.floor(seed / pw), y1 = y0, x0 = seed - y0 * pw, x1 = x0;
      while (head < tail) {
        const idx = queue[head++];
        rs += pr[idx];
        gs += pg[idx];
        bs += pb[idx];
        const cr = Math.floor(idx / pw), cc = idx - cr * pw;
        if (cr < y0) y0 = cr;
        if (cr > y1) y1 = cr;
        if (cc < x0) x0 = cc;
        if (cc > x1) x1 = cc;
        for (const off of nb) {
          const q = idx + off;
          if (lbl[q] === -1 && (pr[q] - sr) ** 2 + (pg[q] - sg) ** 2 + (pb[q] - sb) ** 2 <= tolSqF) {
            lbl[q] = id;
            queue[tail++] = q;
          }
        }
      }
      if (tail < minPx) {
        for (let k = 0; k < tail; k++) lbl[queue[k]] = 0;
        continue;
      }
      cnt.push(tail);
      sums.push([rs, gs, bs]);
      // Padded rows and columns: y0 - 1 is the first image row, y1 the exclusive end.
      boxes.push([y0 - 1, y1, x0 - 1, x1]);
      cur++;
      if (cur > INSTANCE_MAX_COMPONENTS) {
        throw new Error(
          `decodeInstanceMasks: more than ${INSTANCE_MAX_COMPONENTS} colour regions; this is not a flat-colour ` +
            "instance map. Ask again with the instance segmentation prompt, or decode it as a palette map.",
        );
      }
    }
  }
  const m = cnt.length;
  if (m === 0) return [];
  const labelsW = new Int32Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = lbl[(y + 1) * pw + (x + 1)];
      labelsW[y * w + x] = v > 0 ? v : 0;
    }
  }

  // Step 2: union regions with near-equal mean colour whose joint box stays compact.
  const means = sums.map((s, i) => [s[0] / cnt[i], s[1] / cnt[i], s[2] / cnt[i]]);
  const bArea = boxes.map((b) => (b[1] - b[0]) * (b[3] - b[2]));
  const parent = Array.from({ length: m }, (_, i) => i);
  const find = (a: number): number => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  const mergeSq = INSTANCE_MERGE_TOL * INSTANCE_MERGE_TOL;
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      const dd = (means[i][0] - means[j][0]) ** 2 + (means[i][1] - means[j][1]) ** 2 + (means[i][2] - means[j][2]) ** 2;
      if (dd > mergeSq) continue;
      const bi = boxes[i], bj = boxes[j];
      const comb = (Math.max(bi[1], bj[1]) - Math.min(bi[0], bj[0])) * (Math.max(bi[3], bj[3]) - Math.min(bi[2], bj[2]));
      if (comb <= INSTANCE_MERGE_BBOX_FACTOR * (bArea[i] + bArea[j])) {
        const ri = find(i), rj = find(j);
        if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);
      }
    }
  }
  const roots = [...new Set(Array.from({ length: m }, (_, i) => find(i)))].sort((a, b) => a - b);
  const rootIndex = new Map(roots.map((r, gi) => [r, gi]));
  const ng = roots.length;
  const gIdx = Array.from({ length: m }, (_, i) => rootIndex.get(find(i))!);
  const gCnt = new Array<number>(ng).fill(0);
  const gSum = Array.from({ length: ng }, () => [0, 0, 0]);
  const gBox = Array.from({ length: ng }, () => [h, 0, w, 0]);
  for (let i = 0; i < m; i++) {
    const g = gIdx[i];
    gCnt[g] += cnt[i];
    for (let c = 0; c < 3; c++) gSum[g][c] += sums[i][c];
    gBox[g][0] = Math.min(gBox[g][0], boxes[i][0]);
    gBox[g][1] = Math.max(gBox[g][1], boxes[i][1]);
    gBox[g][2] = Math.min(gBox[g][2], boxes[i][2]);
    gBox[g][3] = Math.max(gBox[g][3], boxes[i][3]);
  }
  let valid = gCnt.map((c) => c >= minArea);
  if (!valid.some(Boolean)) valid = gCnt.map((c, g) => c * 4 >= (gBox[g][1] - gBox[g][0]) * (gBox[g][3] - gBox[g][2]));
  if (!valid.some(Boolean)) return [];
  const remap = new Int32Array(ng);
  const kept: number[] = [];
  for (let g = 0; g < ng; g++) {
    if (valid[g]) {
      kept.push(g);
      remap[g] = kept.length;
    }
  }
  for (let i = 0; i < n; i++) {
    const v = labelsW[i];
    labelsW[i] = v > 0 ? remap[gIdx[v - 1]] : 0;
  }

  // Step 3: inside each region's box grown by the band, a pixel within the band's ellipse of the region
  // goes to the region when its colour is closer to the region's mean than to black or to an earlier claim.
  const best = new Float64Array(n);
  for (let i = 0; i < n; i++) best[i] = d[3 * i] ** 2 + d[3 * i + 1] ** 2 + d[3 * i + 2] ** 2;
  const arg = new Int32Array(n);
  const fMeans = kept.map((g) => gSum[g].map((s) => s / gCnt[g]));
  kept.forEach((g, ki) => {
    const k = ki + 1;
    const by0 = Math.max(0, gBox[g][0] - band), by1 = Math.min(h, gBox[g][1] + band);
    const bx0 = Math.max(0, gBox[g][2] - band), bx1 = Math.min(w, gBox[g][3] + band);
    const cw = bx1 - bx0, chh = by1 - by0;
    if (cw <= 0 || chh <= 0) return;
    const crop = new Uint8Array(cw * chh);
    for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) crop[y * cw + x] = labelsW[(by0 + y) * w + bx0 + x] === k ? 1 : 0;
    const dil = dilateBits(crop, cw, chh, band);
    const [mr, mg, mb] = fMeans[ki];
    for (let y = 0; y < chh; y++) {
      for (let x = 0; x < cw; x++) {
        if (!dil[y * cw + x]) continue;
        const i = (by0 + y) * w + bx0 + x;
        const dd = (d[3 * i] - mr) ** 2 + (d[3 * i + 1] - mg) ** 2 + (d[3 * i + 2] - mb) ** 2;
        if (dd < best[i]) {
          best[i] = dd;
          arg[i] = k;
        }
      }
    }
  });

  const found: { color: Rgb; mask: Uint8Array; pixels: number }[] = [];
  kept.forEach((_, ki) => {
    const k = ki + 1;
    const mask = new Uint8Array(n);
    let pixels = 0;
    for (let i = 0; i < n; i++) {
      if (arg[i] === k) {
        mask[i] = 255;
        pixels++;
      }
    }
    if (pixels === 0) return;
    const [mr, mg, mb] = fMeans[ki];
    found.push({ color: [roundHalfEven(mr), roundHalfEven(mg), roundHalfEven(mb)], mask, pixels });
  });
  found.sort((a, b) => b.pixels - a.pixels);
  return found.map((f, i) => ({ label: `instance_${i + 1}`, color: f.color, mask: f.mask, pixels: f.pixels, box: boxOf(f.mask, w, h)! }));
}

/** Elliptical dilation of a 0/255 mask by radius pixels, as the notebook's _dilate_ellipse_bool; returns 0/255. */
export function dilateMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || mask.length !== width * height) {
    throw new Error(`dilateMask: mask must hold width x height bytes, got ${mask.length} for ${width}x${height}.`);
  }
  if (!Number.isInteger(radius) || radius < 0) throw new Error(`dilateMask: radius must be a whole number >= 0, got ${radius}.`);
  const bits = dilateBits(mask, width, height, radius);
  for (let i = 0; i < bits.length; i++) bits[i] = bits[i] ? 255 : 0;
  return bits;
}

// ---------------------------------------------------------------------------------------------
// Depth
// ---------------------------------------------------------------------------------------------

const DEPTH_PROMPT_TEXT = {
  default: "[TASK: MONOCULAR_METRIC_DEPTH] Produce a metric depth visualization for this image using strictly this continuous rainbow color gradient in meters (do not use any other colormap): black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Along receding ground planes, start at the true physical distance of the bottom image border (~1m on close-ups, ~2m in rooms, ~5-7m cyan/sky blue in street scenes) and blend smoothly without original colors, textures, or shadows.",
  strict: "[TASK: MONOCULAR_METRIC_DEPTH] Produce a pixel-aligned metric depth map registered 1:1 to this image, using a continuous rainbow color gradient for true distance in meters: black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Calibrate foreground ground distance to camera geometry (close-ups ~0.5-2m, indoor rooms ~1.5-8m, large halls ~2.5-20m, outdoor streets starting around ~5-7m cyan/sky blue at the bottom border and receding to 30-80m+ pale pink and white sky) with sharp silhouettes and smooth planar gradients, zero textures, original colors, or shadows.",
  concise: "Generate a metric depth map for this image, represented using the rainbow colormap (black at 0m, red, yellow, green, cyan, blue, magenta, and white at infinity), with smooth gradients and no original colors, textures, or shadows.",
  natural: "Produce a metric depth visualization for this image, using a continuous rainbow color gradient to encode distance: 0.1m away is dark maroon, 0.3m is dark red, 0.5m is crimson, 1m is red-orange, 2.5m is yellow-green, 4.5m is aquamarine (green-cyan), 6m is sky blue, 10m is blue-violet, 14m is violet, 20m is pink-magenta, 30m is light pink, 40m is pale pink, 60m is very pale pink, and 100m or more is almost white, with colors blending smoothly between these points. Estimate distances in true metric units. No original colors, no shadows, just a clean computer-vision depth map represented using the rainbow colormap. All surfaces, textures and patterns are completely replaced by solid smooth RGB color gradients representing distance from the camera.",
  far: "[TASK: MONOCULAR_METRIC_DEPTH] Produce a metric depth visualization for this wide outdoor or aerial scene using strictly this continuous 10x-scaled rainbow color gradient in meters (do not use any other colormap): black at 0m, dark red at 3.8m, red at 8.0m, orange at 12.8m, yellow at 18.3m, yellow-green at 24.7m, green at 32.3m, aquamarine at 41.4m, cyan at 52.8m, sky blue at 67.3m, blue at 87.1m, violet at 116m, magenta at 165m, pink at 274m, pale pink at 500m, and white at infinity. Blend smoothly across receding terrain and structures without original colors, textures, or shadows.",
} as const;

/**
 * The notebook's DEPTH_PROMPTS with DEPTH_PROMPT_SCALES: default_calibrated, scene_calibrated_strict,
 * concise_rainbow, natural_language_anti_shading, far_scene_10x_500m. The far preset draws a 10x-stretched
 * gradient, so its decoded depth is multiplied by its scale.
 */
export const DEPTH_PRESETS: Readonly<Record<"default" | "strict" | "concise" | "natural" | "far", { prompt: string; scale: number }>> =
  Object.freeze({
    default: Object.freeze({ prompt: DEPTH_PROMPT_TEXT.default, scale: 1 }),
    strict: Object.freeze({ prompt: DEPTH_PROMPT_TEXT.strict, scale: 1 }),
    concise: Object.freeze({ prompt: DEPTH_PROMPT_TEXT.concise, scale: 1 }),
    natural: Object.freeze({ prompt: DEPTH_PROMPT_TEXT.natural, scale: 1 }),
    far: Object.freeze({ prompt: DEPTH_PROMPT_TEXT.far, scale: 10 }),
  });

/** The notebook's DEPTH_STEERING_SUFFIXES: none, glass_see_through, glass_first_surface, painting_flat, painting_3d_scene. */
export const DEPTH_STEERING: Readonly<Record<"none" | "glass-through" | "glass-surface" | "painting-flat" | "painting-scene", string>> =
  Object.freeze({
    none: "",
    "glass-through": "In the case of transparent surfaces (e.g. glass, window), ignore them. Predict the depth of the scene visible through these transparent objects.",
    "glass-surface": "In the case of transparent surfaces (e.g. glass, window), you will predict the depth of the first surface, even if it is transparent.",
    "painting-flat": "Consider the painting as a flat surface.",
    "painting-scene": "You will not consider the painting as a flat surface, estimate the depth of the scene represented in the painting.",
  });

/** A depth preset with an optional steering sentence appended (build_depth_prompt). */
export function depthPrompt(preset: keyof typeof DEPTH_PRESETS = "default", steering: keyof typeof DEPTH_STEERING = "none"): string {
  if (!Object.hasOwn(DEPTH_PRESETS, preset)) {
    throw new Error(`depthPrompt: unknown preset "${preset}"; use one of ${Object.keys(DEPTH_PRESETS).join(", ")}.`);
  }
  if (!Object.hasOwn(DEPTH_STEERING, steering)) {
    throw new Error(`depthPrompt: unknown steering "${steering}"; use one of ${Object.keys(DEPTH_STEERING).join(", ")}.`);
  }
  return `${DEPTH_PRESETS[preset].prompt} ${DEPTH_STEERING[steering]}`.trim();
}

/**
 * The rounded-corner Hilbert curve the model draws depth along: black, red, yellow, green, cyan, blue,
 * magenta, white, each step one unit along one RGB axis. Corners are rounded with quarter circles so the
 * curve has no kinks; distance along it (w in 0..1) maps to metres through an inverse Barron power transform.
 */
const HILBERT_CONTROLS: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 1, 1],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
];
const HILBERT_CORNER_RADIUS = 10 / 255;
const HILBERT_TOTAL_LEN = 7;
const BARRON_SCALE = 0.3;
const BARRON_P = -3;
// float32 nextafter(1, 0): the notebook clamps w here so white decodes to a large finite distance, not infinity.
const W_MAX = 1 - 2 ** -24;
const OFF_CURVE_RESIDUAL = 0.15;

type V3 = [number, number, number];
interface HilbertGeometry {
  r: number;
  segStart: V3[];
  segDir: V3[];
  segLen: number[];
  segCum: number[];
  arcCenter: V3[];
  arcU: V3[];
  arcV: V3[];
  arcCum: number[];
}

function buildHilbertGeometry(r: number): HilbertGeometry {
  const c = HILBERT_CONTROLS;
  const unit: V3[] = [];
  for (let i = 0; i < 7; i++) unit.push([c[i + 1][0] - c[i][0], c[i + 1][1] - c[i][1], c[i + 1][2] - c[i][2]]);
  const segStart: V3[] = [], segDir: V3[] = [], segLen: number[] = [];
  for (let i = 0; i < 7; i++) {
    // Each straight piece stops r short of every rounded corner it meets.
    const s: V3 = [c[i][0], c[i][1], c[i][2]];
    const e: V3 = [c[i + 1][0], c[i + 1][1], c[i + 1][2]];
    for (let k = 0; k < 3; k++) {
      if (i >= 1) s[k] += r * unit[i][k];
      if (i <= 5) e[k] -= r * unit[i][k];
    }
    const v: V3 = [e[0] - s[0], e[1] - s[1], e[2] - s[2]];
    const len = Math.hypot(v[0], v[1], v[2]);
    segStart.push(s);
    segLen.push(len);
    segDir.push(len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0]);
  }
  const arcCenter: V3[] = [], arcU: V3[] = [], arcV: V3[] = [];
  for (let j = 0; j < 6; j++) {
    const corner = c[j + 1], din = unit[j], dout = unit[j + 1];
    arcU.push([-dout[0], -dout[1], -dout[2]]);
    arcV.push([din[0], din[1], din[2]]);
    arcCenter.push([0, 1, 2].map((k) => corner[k] - r * din[k] + r * dout[k]) as V3);
  }
  // The notebook counts each arc as 2r long (the two straight legs it replaces), so the whole curve is 7.
  const pieces: number[] = [segLen[0]];
  for (let j = 0; j < 6; j++) pieces.push(2 * r, segLen[j + 1]);
  const cum: number[] = [0];
  for (let i = 0; i < pieces.length - 1; i++) cum.push(cum[i] + pieces[i]);
  return {
    r,
    segStart,
    segDir,
    segLen,
    segCum: cum.filter((_, i) => i % 2 === 0),
    arcCenter,
    arcU,
    arcV,
    arcCum: cum.filter((_, i) => i % 2 === 1),
  };
}

const HILBERT = buildHilbertGeometry(HILBERT_CORNER_RADIUS);

/** Nearest point on the curve to an RGB colour in 0..1: its position w and its distance from the curve. */
function projectOnHilbert(p: V3, g: HilbertGeometry): { w: number; dist: number } {
  let bestD = Infinity;
  let bestW = 0;
  for (let i = 0; i < 7; i++) {
    const s = g.segStart[i], dir = g.segDir[i];
    const t = Math.min(g.segLen[i], Math.max(0, (p[0] - s[0]) * dir[0] + (p[1] - s[1]) * dir[1] + (p[2] - s[2]) * dir[2]));
    const d2 = (p[0] - s[0] - t * dir[0]) ** 2 + (p[1] - s[1] - t * dir[1]) ** 2 + (p[2] - s[2] - t * dir[2]) ** 2;
    if (d2 < bestD) {
      bestD = d2;
      bestW = (g.segCum[i] + t) / HILBERT_TOTAL_LEN;
    }
  }
  const halfPi = Math.PI / 2;
  for (let j = 0; j < 6; j++) {
    const ce = g.arcCenter[j], u = g.arcU[j], v = g.arcV[j];
    const dx = p[0] - ce[0], dy = p[1] - ce[1], dz = p[2] - ce[2];
    const uc = dx * u[0] + dy * u[1] + dz * u[2];
    const vc = dx * v[0] + dy * v[1] + dz * v[2];
    const theta = Math.atan2(vc, uc);
    let th: number;
    if (theta >= 0 && theta <= halfPi) th = theta;
    else {
      const d0 = Math.min(Math.abs(theta), Math.abs(theta - 2 * Math.PI));
      const dPi2 = Math.min(Math.abs(theta - halfPi), Math.abs(theta + 1.5 * Math.PI));
      th = d0 < dPi2 ? 0 : halfPi;
    }
    const pu = g.r * Math.cos(th), pv = g.r * Math.sin(th);
    const qx = ce[0] + pu * u[0] + pv * v[0], qy = ce[1] + pu * u[1] + pv * v[1], qz = ce[2] + pu * u[2] + pv * v[2];
    const d2 = (p[0] - qx) ** 2 + (p[1] - qy) ** 2 + (p[2] - qz) ** 2;
    if (d2 < bestD) {
      bestD = d2;
      bestW = (g.arcCum[j] + g.r * (1 + Math.sin(th) - Math.cos(th))) / HILBERT_TOTAL_LEN;
    }
  }
  return { w: Math.min(1, Math.max(0, bestW)), dist: Math.sqrt(Math.max(0, bestD)) };
}

/** Inverse Barron power transform, w in 0..1 to metres: (-p/scale) * ((1 - w)^(1/(p+1)) - 1), here 10 * ((1 - w)^-0.5 - 1). */
function inverseBarron(w: number): number {
  const ws = Math.min(W_MAX, Math.max(0, w));
  return (-BARRON_P / BARRON_SCALE) * ((1 - ws) ** (1 / (BARRON_P + 1)) - 1);
}

/**
 * Metric depth from the model's rainbow depth map (decode_hilbert_depth). residual is each pixel's distance
 * from the colour curve in 0..1 RGB units: a large residual means the pixel is not a depth colour at all.
 * Each distinct colour is decoded once and mapped back, so a 2K map costs one projection per colour.
 */
export function decodeDepth(
  img: RawRgb,
  opts: { depthScale?: number; clipMaxM?: number } = {},
): { depthM: Float32Array; residual: Float32Array } {
  checkImage(img, "decodeDepth");
  const depthScale = opts.depthScale ?? 1;
  if (!Number.isFinite(depthScale) || depthScale <= 0) {
    throw new Error(`decodeDepth: depthScale must be a positive number, got ${depthScale}; the far preset uses 10.`);
  }
  const clip = opts.clipMaxM;
  if (clip !== undefined && (!Number.isFinite(clip) || clip <= 0)) {
    throw new Error(`decodeDepth: clipMaxM must be a positive number of metres, got ${clip}.`);
  }
  const n = img.width * img.height;
  const d = img.data;
  const depthM = new Float32Array(n);
  const residual = new Float32Array(n);
  const cache = new Map<number, number>();
  const uDepth: number[] = [];
  const uRes: number[] = [];
  for (let i = 0; i < n; i++) {
    const r = d[3 * i], g = d[3 * i + 1], b = d[3 * i + 2];
    const key = (r << 16) | (g << 8) | b;
    let u = cache.get(key);
    if (u === undefined) {
      const { w, dist } = projectOnHilbert([r / 255, g / 255, b / 255], HILBERT);
      let m = inverseBarron(w) * depthScale;
      if (clip !== undefined) m = Math.min(clip, Math.max(0, m));
      u = uDepth.length;
      uDepth.push(m);
      uRes.push(dist);
      cache.set(key, u);
    }
    depthM[i] = uDepth[u];
    residual[i] = uRes[u];
  }
  return { depthM, residual };
}

function sortedFinite(a: Float32Array): Float32Array {
  let k = 0;
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) if (Number.isFinite(a[i])) out[k++] = a[i];
  return out.subarray(0, k).sort();
}

/** numpy's default (linear) percentile over sorted values. */
function percentileSorted(s: Float32Array, q: number): number {
  const pos = (q / 100) * (s.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Summary of a decoded depth map. offCurveFrac is the share of pixels whose residual is above 0.15. */
export function depthStats(
  depthM: Float32Array,
  residual: Float32Array,
): { minM: number; medianM: number; maxM: number; meanResidual: number; offCurveFrac: number } {
  if (depthM.length !== residual.length) {
    throw new Error(`depthStats: depthM has ${depthM.length} values but residual has ${residual.length}; pass both from one decodeDepth call.`);
  }
  const s = sortedFinite(depthM);
  if (s.length === 0) throw new Error("depthStats: the depth map has no finite values.");
  let sum = 0, off = 0;
  for (let i = 0; i < residual.length; i++) {
    sum += residual[i];
    if (residual[i] > OFF_CURVE_RESIDUAL) off++;
  }
  return {
    minM: s[0],
    medianM: percentileSorted(s, 50),
    maxM: s[s.length - 1],
    meanResidual: sum / residual.length,
    offCurveFrac: off / residual.length,
  };
}

/**
 * 16-bit greyscale for viewing or compositing: inverse depth scaled so the near distance is 65535 and the far
 * distance 0. Inverse depth spends the grey levels on what is close, where depth differences are visible.
 * near and far default to the 1st and 99th percentile of the finite depths; NaN becomes 0.
 */
export function depthToGray16(depthM: Float32Array, opts: { nearM?: number; farM?: number } = {}): Uint16Array {
  const out = new Uint16Array(depthM.length);
  if (depthM.length === 0) return out;
  const s = sortedFinite(depthM);
  if (s.length === 0) return out;
  const near = opts.nearM ?? percentileSorted(s, 1);
  const far = opts.farM ?? percentileSorted(s, 99);
  if (!Number.isFinite(near) || !Number.isFinite(far) || near < 0 || far < near) {
    throw new Error(`depthToGray16: need 0 <= nearM <= farM, got nearM ${near} and farM ${far}.`);
  }
  // A black pixel decodes to 0 m; flooring at a micrometre keeps 1/depth finite.
  const eps = 1e-6;
  const invNear = 1 / Math.max(near, eps);
  const invFar = 1 / Math.max(far, eps);
  const span = invNear - invFar;
  for (let i = 0; i < depthM.length; i++) {
    const dm = depthM[i];
    if (Number.isNaN(dm)) continue;
    let t: number;
    if (span <= 0) t = dm <= near ? 1 : 0;
    else t = (1 / Math.max(dm, eps) - invFar) / span;
    out[i] = Math.round(Math.min(1, Math.max(0, t)) * 65535);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Surface normals
// ---------------------------------------------------------------------------------------------

/** The notebook's NORMAL_PROMPTS: default_8_anchor, structural_9_anchor, plain_natural_language, anti_wall_drift, concise_legend. */
export const NORMAL_PRESETS: Readonly<Record<"default" | "structural" | "plain" | "anti-wall-drift" | "concise", string>> = Object.freeze({
  default: "Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218), blending smoothly across curves while stripping away all lighting, shadows, and textures.",
  structural: "[TASK: SURFACE_NORMAL_ESTIMATION] Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted down+camera is indigo-violet (128, 37, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218). Preserve flat planes, smooth curved surfaces, thin structures, and sharp orientation boundaries while stripping away all lighting, shadows, and textures.",
  plain: "Make an image that colors every pixel of this scene by the direction the visible surface faces, relative to the camera. A surface facing the camera is seen head-on, for example a wall directly ahead. Paint these surfaces light blue. A surface facing left is turned toward the left edge of the image, like the wall on the right side of a room. Paint these pinkish red. Surfaces facing right, like the left wall, are teal. Upward-facing surfaces such as floors and tabletops are light green. Downward-facing surfaces such as ceilings are purple. Tilted surfaces mix these colors. A floor seen at a slant, facing both up and toward the camera, is pale cyan. A right wall seen at an angle is orchid pink. A left wall seen at an angle is medium blue.",
  "anti-wall-drift": "[TASK: SURFACE_NORMAL_ESTIMATION] Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted down+camera is indigo-violet (128, 37, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218). Surfaces facing directly toward the camera (+Z) must be solid, uniform light blue (128, 128, 255), not pink, purple, violet, or magenta. Strip away all lighting, shadows, and textures.",
  concise: "Generate a camera-relative surface normal map: light blue facing camera, pinkish-red facing left, teal facing right, light green facing up, purple facing down. Slanted surfaces interpolate smoothly. No textures, lighting, or shadows.",
});

/**
 * The notebook's NORMAL_STEERING_SUFFIXES: none, mirror_first_surface, mirror_reflection, remove_occluder,
 * photo_depicted_3d, photo_physical_print. remove-occluder carries an {occluder} slot that normalPrompt fills.
 */
export const NORMAL_STEERING: Readonly<
  Record<"none" | "mirror-surface" | "mirror-reflection" | "remove-occluder" | "photo-scene" | "photo-print", string>
> = Object.freeze({
  none: "",
  "mirror-surface": "In the case of reflective surfaces (e.g. mirror, water surface), you will predict the surface normals of the first surface, even if it is reflective.",
  "mirror-reflection": "In the case of reflections (e.g. through a mirror), you will not predict the surface normal of the mirror surface. You will instead estimate the surface normals of the object through the mirror.",
  "remove-occluder": "I want to visualize the surface normals as if the closest {occluder} to us had disappeared. Consider it transparent for this task. Predict the normals of the surfaces behind it.",
  "photo-scene": "Ignore the physical damage, cracks, creases, and flat paper surface of the photograph, and instead predict the surface normals of the 3D scene depicted inside the photograph.",
  "photo-print": "Predict the surface normals of the physical surface of the photograph itself (a flat paper surface with the raised and recessed damaged cracks and creases), not the 3D scene depicted inside the photograph.",
});

/** A normals preset with an optional steering sentence appended (build_normal_prompt). */
export function normalPrompt(
  preset: keyof typeof NORMAL_PRESETS = "default",
  steering: keyof typeof NORMAL_STEERING = "none",
  occluder = "object",
): string {
  if (!Object.hasOwn(NORMAL_PRESETS, preset)) {
    throw new Error(`normalPrompt: unknown preset "${preset}"; use one of ${Object.keys(NORMAL_PRESETS).join(", ")}.`);
  }
  if (!Object.hasOwn(NORMAL_STEERING, steering)) {
    throw new Error(`normalPrompt: unknown steering "${steering}"; use one of ${Object.keys(NORMAL_STEERING).join(", ")}.`);
  }
  let suffix = NORMAL_STEERING[steering];
  if (suffix.includes("{occluder}")) {
    const word = occluder.trim();
    if (!word) throw new Error("normalPrompt: remove-occluder needs the occluding object's name.");
    suffix = suffix.replace("{occluder}", word);
  }
  return `${NORMAL_PRESETS[preset]} ${suffix}`.trim();
}

/**
 * Unit normals from the model's normal map (decode_surface_normals). The map encodes R = (1 - nx)/2,
 * G = (1 + ny)/2, B = (1 + nz)/2. "opengl" gives +x right, +y up, +z toward the viewer; "opencv" the
 * negation of the raw vector; "raw" the vector as encoded. validFrac is the share of pixels whose raw vector
 * has length 0.5-1.2; unitNormFrac the share within 0.2 of unit length. Under half near unit length means the
 * model drew something other than a normal map, and degenerate is true.
 */
export function decodeNormals(
  img: RawRgb,
  convention: "opengl" | "opencv" | "raw" = "opengl",
): { normals: Float32Array; validFrac: number; unitNormFrac: number; degenerate: boolean } {
  checkImage(img, "decodeNormals");
  if (convention !== "opengl" && convention !== "opencv" && convention !== "raw") {
    throw new Error(`decodeNormals: convention must be opengl, opencv or raw, got "${convention}".`);
  }
  const n = img.width * img.height;
  const d = img.data;
  const normals = new Float32Array(n * 3);
  let valid = 0, unitish = 0;
  for (let i = 0; i < n; i++) {
    const x = (d[3 * i] / 255) * 2 - 1, y = (d[3 * i + 1] / 255) * 2 - 1, z = (d[3 * i + 2] / 255) * 2 - 1;
    const len = Math.hypot(x, y, z);
    if (len >= 0.5 && len <= 1.2) valid++;
    if (Math.abs(len - 1) < 0.2) unitish++;
    const s = len < 1e-6 ? 1 : len;
    let ux = x / s, uy = y / s, uz = z / s;
    if (convention === "opengl") ux = -ux;
    else if (convention === "opencv") {
      ux = -ux;
      uy = -uy;
      uz = -uz;
    }
    normals[3 * i] = ux;
    normals[3 * i + 1] = uy;
    normals[3 * i + 2] = uz;
  }
  const unitNormFrac = unitish / n;
  return { normals, validFrac: valid / n, unitNormFrac, degenerate: unitNormFrac < 0.5 };
}

const RELIGHT_LIGHT_COLOR: V3 = [1.0, 0.95, 0.85];
const RELIGHT_SPEC_STRENGTH = 0.25;
const RELIGHT_SHININESS = 32;

/**
 * Blinn-Phong relighting of an image from its OpenGL normals (relight_with_normals): base * (ambient +
 * intensity * diffuse * warm light colour) + specular, viewer on +z. ambient defaults to 0.18 and intensity
 * to 1; intensity scales the diffuse light only, the notebook's specular strength (0.25) and shininess (32)
 * stay fixed. The base image must be the same size as the normal map.
 */
export function relight(
  base: RawRgb,
  normals: Float32Array,
  light: { direction: readonly [number, number, number]; ambient?: number; intensity?: number },
): RawRgb {
  checkImage(base, "relight");
  const n = base.width * base.height;
  if (normals.length !== n * 3) {
    throw new Error(`relight: normals hold ${normals.length / 3} pixels but the base image has ${n}; resize the base to the normal map first.`);
  }
  const [lx, ly, lz] = light.direction;
  const ll = Math.hypot(lx, ly, lz);
  if (![lx, ly, lz].every(Number.isFinite) || ll < 1e-8) throw new Error("relight: light direction must be a non-zero vector.");
  const ambient = light.ambient ?? 0.18;
  const intensity = light.intensity ?? 1;
  if (!Number.isFinite(ambient) || ambient < 0) throw new Error(`relight: ambient must be >= 0, got ${ambient}.`);
  if (!Number.isFinite(intensity) || intensity < 0) throw new Error(`relight: intensity must be >= 0, got ${intensity}.`);
  const L: V3 = [lx / ll, ly / ll, lz / ll];
  const hv: V3 = [L[0], L[1], L[2] + 1];
  const hl = Math.hypot(hv[0], hv[1], hv[2]);
  const H: V3 | null = hl < 1e-8 ? null : [hv[0] / hl, hv[1] / hl, hv[2] / hl];
  const out = new Uint8Array(n * 3);
  const src = base.data;
  for (let i = 0; i < n; i++) {
    const nx = normals[3 * i], ny = normals[3 * i + 1], nz = normals[3 * i + 2];
    const diffuse = Math.min(1, Math.max(0, nx * L[0] + ny * L[1] + nz * L[2]));
    const spec = H ? Math.min(1, Math.max(0, nx * H[0] + ny * H[1] + nz * H[2])) ** RELIGHT_SHININESS * RELIGHT_SPEC_STRENGTH : 0;
    for (let c = 0; c < 3; c++) {
      const irradiance = ambient + intensity * diffuse * RELIGHT_LIGHT_COLOR[c];
      const v = (src[3 * i + c] / 255) * irradiance + spec;
      // numpy's astype(uint8) after the clip truncates; NaN from a broken normal lands on 0.
      out[3 * i + c] = Number.isNaN(v) ? 0 : Math.floor(Math.min(255, Math.max(0, v * 255)));
    }
  }
  return { width: base.width, height: base.height, data: out };
}
