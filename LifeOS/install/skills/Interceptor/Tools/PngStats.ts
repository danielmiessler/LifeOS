/**
 * PngStats: the three numbers Viewport.ts reads off a screenshot (its height, how much it varies, and how opaque a band
 * of rows is), read from the PNG itself. It replaces three calls to ImageMagick, so a machine needs no extra program to
 * tell a real screenshot from a blank one (Fleet ISA F17: Linux fleet machines carry no ImageMagick).
 *
 * Reads 8 bit, non-interlaced PNGs of every colour type, which is what Chrome writes. Anything else (16 bit samples, a
 * transparency chunk on a colour type that has no palette, a file with no end chunk) throws, so a capture it could
 * misread is never counted as evidence.
 */
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

export interface PngStats {
  width: number;
  height: number;
  /** The mean of every channel's standard deviation (alpha included when the image has one), each on a 0 to 1 scale:
   *  the number ImageMagick's fx:standard_deviation gives, which the blank-screenshot threshold was set against. */
  stddev: number;
  /** Mean alpha, 0 to 1, over the rows asked for (all rows when no band is given); 1 when the image has no alpha. */
  alpha: number;
}

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Reads a PNG's stats; `band` limits the alpha mean to `rows` rows starting at row `top`. */
export function pngStats(file: string | Uint8Array, band?: { top: number; rows: number }): PngStats {
  const b = typeof file === "string" ? readFileSync(file) : Buffer.from(file);
  if (b.length < 33 || SIG.some((v, i) => b[i] !== v)) throw new Error("not a PNG");
  let off = 8, width = 0, height = 0, depth = 0, type = -1, interlace = 0;
  const idat: Buffer[] = [];
  let palette: Buffer | null = null, trns: Buffer | null = null, ended = false;
  while (off + 8 <= b.length) {
    const len = b.readUInt32BE(off), kind = b.toString("latin1", off + 4, off + 8), data = b.subarray(off + 8, off + 8 + len);
    if (kind === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]!; type = data[9]!; interlace = data[12]!; }
    else if (kind === "IDAT") idat.push(data);
    else if (kind === "PLTE") palette = data;
    else if (kind === "tRNS") trns = data;
    else if (kind === "IEND") { ended = true; break; }
    off += 12 + len;
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!width || !height || !channels) throw new Error("PNG header unreadable");
  if (interlace !== 0) throw new Error("interlaced PNG is not read");
  if (!ended) throw new Error("PNG has no end chunk");
  if (depth !== 8) throw new Error("PNG bit depth " + depth + " is not read");
  if (trns && type !== 3) throw new Error("PNG transparency chunk on colour type " + type + " is not read");
  if (type === 3 && !palette) throw new Error("palette PNG without a palette");
  const bytes = depth / 8, bpp = channels * bytes, stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error("PNG data is short");
  const hasAlpha = type === 4 || type === 6 || (type === 3 && trns != null);
  const sum = [0, 0, 0, 0], sq = [0, 0, 0, 0];
  let alphaSum = 0, alphaN = 0;
  const from = band ? Math.max(0, band.top) : 0, to = band ? Math.min(height, band.top + band.rows) : height;
  let prev = Buffer.alloc(stride), line = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1), filter = raw[start]!;
    for (let x = 0; x < stride; x++) {
      const v = raw[start + 1 + x]!, a = x >= bpp ? line[x - bpp]! : 0, up = prev[x]!, c = x >= bpp ? prev[x - bpp]! : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (a + up) >> 1;
      else if (filter === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      else if (filter !== 0) throw new Error("PNG filter " + filter + " is not known");
      line[x] = (v + add) & 255;
    }
    const inBand = y >= from && y < to;
    for (let x = 0; x < width; x++) {
      const i = x * bpp;
      let r: number, g: number, bl: number, al = 255;
      if (type === 3) { const k = line[i]! * 3; r = palette![k]!; g = palette![k + 1]!; bl = palette![k + 2]!; al = trns && line[i]! < trns.length ? trns[line[i]!]! : 255; }
      else if (type === 0 || type === 4) { r = g = bl = line[i]!; if (type === 4) al = line[i + bytes]!; }
      else { r = line[i]!; g = line[i + bytes]!; bl = line[i + 2 * bytes]!; if (type === 6) al = line[i + 3 * bytes]!; }
      sum[0]! += r; sum[1]! += g; sum[2]! += bl; sum[3]! += al; sq[0]! += r * r; sq[1]! += g * g; sq[2]! += bl * bl; sq[3]! += al * al;
      if (inBand) { alphaSum += al; alphaN++; }
    }
    const t = prev; prev = line; line = t;
  }
  const n = width * height;
  // A grey image has one colour channel; its three computed ones are equal, so it counts once.
  const colour = type === 0 || type === 4 ? [0] : [0, 1, 2];
  const sd = [...colour, ...(hasAlpha ? [3] : [])].map((k) => Math.sqrt(Math.max(0, sq[k]! / n - (sum[k]! / n) ** 2)) / 255);
  return { width, height, stddev: sd.reduce((a, v) => a + v, 0) / sd.length, alpha: alphaN ? alphaSum / alphaN / 255 : 1 };
}
