// Ways to draw Earth in the room's backdrop (ThemeISA HALO-32). The shaded style lives in
// tranquility.ts; these are the technical ones, drawn from lines and dots instead of filled pixels, so
// the whole planet stays readable and the day side is told apart from the night side by brightness
// alone. Every position comes from the same Horizons-checked geometry.

import { rgba } from "./engine";
import { type TranquilityView, type V3, dot } from "./geometry";

export type EarthStyle = "shaded" | "graticule" | "dots" | "scan" | "instrument";

/** Scanlines is the style drawn until the viewer picks another (ThemeISA HALO-32). */
export const DEFAULT_EARTH_STYLE: EarthStyle = "scan";

export const EARTH_STYLES: { id: EarthStyle; label: string; blurb: string }[] = [
  { id: "shaded", label: "Shaded", blurb: "Lit land and ocean, the night side dark" },
  { id: "graticule", label: "Graticule", blurb: "Coastlines over a latitude and longitude net" },
  { id: "dots", label: "Dot matrix", blurb: "Land as an even field of dots" },
  { id: "scan", label: "Scanlines", blurb: "Land read out line by line, like a sensor sweep" },
  { id: "instrument", label: "Instrument", blurb: "Graticule plus a bearing ring and the Sun's mark" },
];

export function isEarthStyle(s: unknown): s is EarthStyle {
  return typeof s === "string" && EARTH_STYLES.some((x) => x.id === s);
}

export interface EarthFrame {
  ctx: CanvasRenderingContext2D;
  T: TranquilityView;
  view: { d: V3; u: V3; r: V3 };
  cx: number;
  cy: number;
  R: number;
  ink: readonly number[];
  warm: readonly number[];
  k: number;
  mono: string;
  detail: boolean;
  coast: [number, number][][];
  places: [number, number, number][];
  /** land mask, 1024 by 512, equirectangular, red channel */
  mask: Uint8ClampedArray;
  /** land dots as unit vectors in Earth-fixed axes, made once per layout */
  dots: Float32Array;
  /** the Moon's shadow (light.ts): the share of the Sun a surface point sees, or null when it touches no point */
  shade?: ((n: V3) => number) | null;
}

const MW = 1024, MH = 512;
const D2R = Math.PI / 180;
/** how much the night side keeps of the day side's brightness: a subtle difference, never black */
const NIGHT = 0.42;

/** Land dots spaced evenly on the sphere, `stepDeg` apart, as Earth-fixed unit vectors. */
export function landDots(mask: Uint8ClampedArray, stepDeg: number): Float32Array {
  const out: number[] = [];
  for (let la = -84; la <= 84; la += stepDeg) {
    const n = Math.max(1, Math.round((360 * Math.cos(la * D2R)) / stepDeg));
    for (let i = 0; i < n; i++) {
      const lo = -180 + (i + 0.5) * (360 / n);
      const mx = Math.min(MW - 1, ((lo + 180) / 360) * MW) | 0, my = Math.min(MH - 1, ((90 - la) / 180) * MH) | 0;
      if (mask[(my * MW + mx) * 4] > 127) {
        const c = Math.cos(la * D2R);
        out.push(c * Math.cos(lo * D2R), c * Math.sin(lo * D2R), Math.sin(la * D2R));
      }
    }
  }
  return Float32Array.from(out);
}

export function drawTechEarth(f: EarthFrame, style: Exclude<EarthStyle, "shaded">): void {
  const { ctx, T, cx, cy, R, ink, warm, k } = f, { d, u, r } = f.view, sun = T.sunFromEarth;
  // screen position of a Moon-frame unit vector, whether it faces the viewer, and how lit it is
  // how lit a point is: the Sun's height over it, less inside the Moon's shadow (light.ts, HALO-41)
  const shade = f.shade ?? null;
  const litAt = (p: V3): number => { const l = dot(p, sun); if (!shade || l <= 0) return l; const v = shade(p); return l * v - (1 - v) * 0.05; };
  const at = (p: V3): [number, number, boolean, number] => [cx + R * dot(p, r), cy - R * dot(p, u), -dot(p, d) > 0, litAt(p)];
  const sunImg = { x: dot(sun, r), y: dot(sun, u), z: -dot(sun, d) };

  // The disc: a faint fill brighter on the day side, so the whole planet reads and day and night differ gently.
  {
    const len = Math.hypot(sunImg.x, sunImg.y) || 1, nx = sunImg.x / len, ny = -sunImg.y / len;
    const t0 = -sunImg.z; // where the terminator crosses the Sun's axis, in radii from the centre
    const g = ctx.createLinearGradient(cx - nx * R, cy - ny * R, cx + nx * R, cy + ny * R);
    const at01 = (t: number): number => Math.max(0, Math.min(1, (t + 1) / 2));
    const day = 0.11 * k, night = day * NIGHT * 0.6;
    g.addColorStop(0, rgba(ink, night));
    g.addColorStop(at01(t0 - 0.06), rgba(ink, night));
    g.addColorStop(at01(t0 + 0.1), rgba(ink, day));
    g.addColorStop(1, rgba(ink, day));
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
    if (style !== "scan") { ctx.fillStyle = g; ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R); }
    else { ctx.fillStyle = rgba(ink, 0.03 * k); ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R); }
    ctx.restore();
  }

  // A line along the sphere, split into its day and night parts, hidden where it turns away.
  const trace = (pts: V3[], day: Path2D, night: Path2D): void => {
    let prev: [number, number, boolean, number] | null = null;
    for (const p of pts) {
      const q = at(p);
      if (prev && q[2] && prev[2]) { const P = q[3] + prev[3] > 0 ? day : night; P.moveTo(prev[0], prev[1]); P.lineTo(q[0], q[1]); }
      prev = q;
    }
  };
  const stroke = (p: Path2D, colour: readonly number[], alpha: number, width: number): void => {
    ctx.strokeStyle = rgba(colour, alpha * k); ctx.lineWidth = width; ctx.stroke(p);
  };
  const net = (stepDeg: number, dayA: number): void => {
    const day = new Path2D(), night = new Path2D(), dayMain = new Path2D(), nightMain = new Path2D();
    for (let lo = -180; lo < 180; lo += stepDeg) {
      const pts: V3[] = []; for (let la = -90; la <= 90; la += 3) pts.push(T.ef(la, lo));
      lo === 0 ? trace(pts, dayMain, nightMain) : trace(pts, day, night);
    }
    for (let la = -90 + stepDeg; la < 90; la += stepDeg) {
      const pts: V3[] = []; for (let lo = -180; lo <= 180; lo += 3) pts.push(T.ef(la, lo));
      la === 0 ? trace(pts, dayMain, nightMain) : trace(pts, day, night);
    }
    stroke(day, ink, dayA, 0.7); stroke(night, ink, dayA * NIGHT, 0.7);
    stroke(dayMain, ink, dayA * 1.8, 0.9); stroke(nightMain, ink, dayA * 1.8 * NIGHT, 0.9);
  };
  const coastlines = (dayA: number, width: number): void => {
    const day = new Path2D(), night = new Path2D();
    for (const line of f.coast) trace(line.map(([la, lo]) => T.ef(la, lo)), day, night);
    stroke(day, ink, dayA, width); stroke(night, ink, dayA * NIGHT, width);
  };
  const terminator = (alpha: number): void => {
    // the great circle facing the Sun's direction at right angles
    const a: V3 = Math.abs(sun[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    let e1: V3 = [sun[1] * a[2] - sun[2] * a[1], sun[2] * a[0] - sun[0] * a[2], sun[0] * a[1] - sun[1] * a[0]];
    const m = Math.hypot(...e1); e1 = [e1[0] / m, e1[1] / m, e1[2] / m];
    const e2: V3 = [sun[1] * e1[2] - sun[2] * e1[1], sun[2] * e1[0] - sun[0] * e1[2], sun[0] * e1[1] - sun[1] * e1[0]];
    const p = new Path2D(); let prev: [number, number, boolean, number] | null = null;
    for (let t = 0; t <= 360; t += 2) {
      const c = Math.cos(t * D2R), s = Math.sin(t * D2R);
      const q = at([c * e1[0] + s * e2[0], c * e1[1] + s * e2[1], c * e1[2] + s * e2[2]]);
      if (prev && q[2] && prev[2]) { p.moveTo(prev[0], prev[1]); p.lineTo(q[0], q[1]); }
      prev = q;
    }
    ctx.save(); ctx.setLineDash([5, 4]); stroke(p, warm, alpha, 1); ctx.restore();
  };
  const limb = (alpha: number): void => {
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.strokeStyle = rgba(ink, alpha * k); ctx.lineWidth = 1; ctx.stroke();
  };
  const cities = (alpha: number): void => {
    const p = new Path2D(), sz = Math.max(1, R / 260);
    for (const [la, lo, pop] of f.places) {
      const q = at(T.ef(la, lo));
      if (!q[2] || q[3] > -0.02) continue;
      const s = sz * (0.8 + 0.35 * Math.log10(pop / 250));
      p.rect(q[0] - s / 2, q[1] - s / 2, s, s);
    }
    ctx.fillStyle = rgba(warm, alpha * k); ctx.fill(p);
  };

  if (style === "graticule" || style === "instrument") {
    net(15, 0.16);
    coastlines(0.62, 0.9);
    terminator(0.5);
    cities(0.55);
    limb(0.45);
  }

  if (style === "dots") {
    net(30, 0.07);
    const [C0, C1, C2] = T.C, g = T.gast, cg = Math.cos(g), sg = Math.sin(g);
    const LEVELS = 5, paths = Array.from({ length: LEVELS }, () => new Path2D());
    const sz = Math.max(1.1, R / 170), half = sz / 2, D = f.dots;
    for (let i = 0; i < D.length; i += 3) {
      // Earth-fixed to the frame Earth turns in (by sidereal time), then to Moon-fixed
      const x0 = D[i], y0 = D[i + 1], z = D[i + 2], x = x0 * cg - y0 * sg, y = x0 * sg + y0 * cg;
      const p: V3 = [C0[0] * x + C1[0] * y + C2[0] * z, C0[1] * x + C1[1] * y + C2[1] * z, C0[2] * x + C1[2] * y + C2[2] * z];
      const facing = -dot(p, d);
      if (facing <= 0.02) continue;
      const lit = litAt(p), b = lit > 0.03 ? 1 : lit < -0.03 ? NIGHT : NIGHT + (1 - NIGHT) * ((lit + 0.03) / 0.06);
      const shade = b * (0.55 + 0.45 * Math.min(1, facing * 3));
      paths[Math.min(LEVELS - 1, (shade * LEVELS) | 0)].rect(cx + R * dot(p, r) - half, cy - R * dot(p, u) - half, sz, sz);
    }
    paths.forEach((p, i) => { ctx.fillStyle = rgba(ink, ((i + 0.6) / LEVELS) * 0.8 * k); ctx.fill(p); });
    cities(0.6);
    terminator(0.35);
    limb(0.4);
  }

  if (style === "scan") {
    const [C0, C1, C2] = T.C, m = f.mask;
    const a0: V3 = [dot(C0, r), dot(C0, u), dot(C0, d)], a1: V3 = [dot(C1, r), dot(C1, u), dot(C1, d)], a2: V3 = [dot(C2, r), dot(C2, u), dot(C2, d)];
    const sv: V3 = [dot(sun, r), dot(sun, u), dot(sun, d)];
    const gap = Math.max(3, R / 55), step = Math.max(1.2, R / 400);
    const landDay = new Path2D(), landNight = new Path2D(), seaDay = new Path2D(), seaNight = new Path2D(), landDim = new Path2D(), seaDim = new Path2D();
    for (let yy = cy - R + gap / 2; yy < cy + R; yy += gap) {
      const yn = (cy - yy) / R, hw = Math.sqrt(Math.max(0, 1 - yn * yn));
      let run: Path2D | null = null, runStart = 0;
      const close = (end: number): void => { if (run) { run.moveTo(runStart, yy); run.lineTo(end, yy); } };
      for (let xs = cx - hw * R; xs <= cx + hw * R; xs += step) {
        const xn = (xs - cx) / R, zz = Math.sqrt(Math.max(0, 1 - xn * xn - yn * yn));
        const X = xn * a0[0] + yn * a0[1] - zz * a0[2], Y = xn * a1[0] + yn * a1[1] - zz * a1[2], Z = xn * a2[0] + yn * a2[1] - zz * a2[2];
        let la = Math.asin(Math.max(-1, Math.min(1, Z))); la += 0.00335 * Math.sin(2 * la);
        let lo = Math.atan2(Y, X) - T.gast; lo -= 2 * Math.PI * Math.floor((lo + Math.PI) / (2 * Math.PI));
        const land = m[((Math.min(MH - 1, ((0.5 - la / Math.PI) * MH) | 0)) * MW + (((lo / (2 * Math.PI) + 0.5) * MW) | 0)) * 4] > 127;
        // day, night, or dimmed by the Moon's shadow: the share of the Sun this point sees
        let light = xn * sv[0] + yn * sv[1] - zz * sv[2] > 0 ? 1 : 0;
        if (light && shade) light = shade([xn * r[0] + yn * u[0] - zz * d[0], xn * r[1] + yn * u[1] - zz * d[1], xn * r[2] + yn * u[2] - zz * d[2]]);
        const want = light >= 0.66 ? (land ? landDay : seaDay) : light > 0.2 ? (land ? landDim : seaDim) : (land ? landNight : seaNight);
        if (want !== run) { close(xs); run = want; runStart = xs; }
      }
      close(cx + hw * R);
    }
    const w = Math.max(1, gap * 0.38);
    stroke(seaNight, ink, 0.07, w); stroke(seaDim, ink, 0.115, w); stroke(seaDay, ink, 0.16, w);
    stroke(landNight, ink, 0.62 * NIGHT, w); stroke(landDim, ink, 0.62 * (1 + NIGHT) / 2, w); stroke(landDay, ink, 0.62, w);
    cities(0.55);
    limb(0.4);
  }

  if (style === "instrument") {
    // a bearing ring outside the limb: a tick every 5°, longer every 30°, 0° at Earth's north
    const ring = new Path2D(), major = new Path2D(), R1 = R * 1.035;
    for (let a = 0; a < 360; a += 5) {
      const t = a * D2R, len = a % 30 === 0 ? R * 0.035 : R * 0.014, sx = Math.sin(t), sy = -Math.cos(t);
      (a % 30 === 0 ? major : ring).moveTo(cx + sx * R1, cy + sy * R1);
      (a % 30 === 0 ? major : ring).lineTo(cx + sx * (R1 + len), cy + sy * (R1 + len));
    }
    stroke(ring, ink, 0.3, 0.8); stroke(major, ink, 0.5, 1);
    const fs = Math.max(9, Math.min(13, R / 32));
    ctx.font = `${fs}px ${f.mono}`; ctx.textAlign = "center"; ctx.fillStyle = rgba(ink, 0.5 * k);
    for (let a = 0; a < 360; a += 30) {
      const t = a * D2R, rr = R1 + R * 0.035 + fs * 1.1;
      ctx.fillText(a === 0 ? "N" : String(a).padStart(3, "0"), cx + Math.sin(t) * rr, cy - Math.cos(t) * rr + fs * 0.35);
    }
    // crosshair at the point facing the flag
    const c = Math.max(6, R * 0.025);
    ctx.strokeStyle = rgba(ink, 0.55 * k); ctx.lineWidth = 1; ctx.beginPath();
    ctx.moveTo(cx - c, cy); ctx.lineTo(cx - c * 0.35, cy); ctx.moveTo(cx + c * 0.35, cy); ctx.lineTo(cx + c, cy);
    ctx.moveTo(cx, cy - c); ctx.lineTo(cx, cy - c * 0.35); ctx.moveTo(cx, cy + c * 0.35); ctx.lineTo(cx, cy + c); ctx.stroke();
    // the point under the Sun, when it faces us
    const sp = at(sun);
    if (sp[2]) {
      ctx.strokeStyle = rgba(warm, 0.75 * k); ctx.beginPath(); ctx.arc(sp[0], sp[1], Math.max(5, R * 0.018), 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.arc(sp[0], sp[1], 1.5, 0, Math.PI * 2); ctx.fillStyle = rgba(warm, 0.8 * k); ctx.fill();
    }
    const facing = T.toEF(T.toSiteB), sub = T.toEF(sun);
    const f1 = (n: number, pos: string, neg: string): string => `${Math.abs(n).toFixed(1)}°${n >= 0 ? pos : neg}`;
    ctx.textAlign = "left"; ctx.font = `${Math.max(9, fs - 1)}px ${f.mono}`; ctx.fillStyle = rgba(ink, 0.5 * k);
    ctx.fillText(`FACING ${f1(facing.lat, "N", "S")} ${f1(facing.lon, "E", "W")}`, cx + c * 1.4, cy - c * 0.6);
    if (sp[2]) { ctx.fillStyle = rgba(warm, 0.6 * k); ctx.fillText(`SUBSOLAR ${f1(sub.lat, "N", "S")} ${f1(sub.lon, "E", "W")}`, sp[0] + 10, sp[1] + 4); }
  }
}
