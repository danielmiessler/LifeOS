// Tranquility: the room is the Moon at Tranquility Base, and the sky holds Earth exactly as it stands
// there at this moment (ThemeISA HALO-25). Earth's phase, tilt, the face turned toward the flag, its
// day and night sides and the cities in the dark all come from the clock; the ground is sunlit
// through the lunar day and lit by earthshine through the night. Light and shadow come from one model
// (light.ts, HALO-41): every point sees the share of the Sun's disc the Moon, Earth and the horizon leave
// it, so eclipses of both kinds and the hour a sunrise takes are drawn as they happen.
//
// It draws two ways. Behind the instrument it is a quiet backdrop: a soft Earth the size of the page,
// stars, a ground and, in the bottom right, the true figures. Shown by itself (the command palette's "Show the background") it is
// drawn in full: coastlines, city lights, the flag, and a readout of the true figures.
// One liberty: Earth really hangs about 60 to 75 degrees up and 2 degrees wide, so it is drawn lower
// and far larger to share the view with the horizon. The readout gives the true numbers.

import { type FieldDesign, horizonY, rgba, rng } from "./engine";
import { type AstroLib, type V3, dot, northUpView, tranquility } from "./geometry";
import { earthDiameter } from "./strength";
import { type EarthStyle, drawTechEarth, landDots } from "./earth-styles";
import { LABEL_AIR, drawGroundHud, type Motion } from "./hud";
import { type Box, type IsFree, KNOCKOUT_FEATHER, knockoutBoxes, readField } from "./open-field";
import { sunCrossings } from "./geometry";
import { CUE_REACH, CUE_REACH_K, drawEarthCues, earthCues } from "./cues";
import { atmosphereRing, moonShadow, shadowOnFace, siteSun } from "./light";
import { skyPoints, skyScale, sunMarker, type SkyBox, type SkyPoint } from "./sky";
import { orrery, type Orrery } from "./orrery";
import { coveredTop, drawLitLabel, litFont, litLabelSize, litReach, type LitSpot } from "./lit-label";

export interface EarthData {
  /** coastlines as runs of [lat, lon] */
  coast: [number, number][][];
  /** land polygons as rings of [lon, lat] */
  land: [number, number][][][];
  /** [lat, lon, thousands of people] */
  places: [number, number, number][];
}

interface State {
  H: number;
  cx: number;
  /** Earth as the backdrop draws it: the viewer's size, in the middle of the page */
  R: number;
  cy: number;
  /** Earth in the full drawing: the same size when it fits the sky, else the largest that does */
  fullR: number;
  fullCy: number;
  /** the real stars and planets, placed on the last full paint (sky.ts, HALO-44) */
  sky: SkyPoint[];
  dust: Path2D;
  prints: Path2D;
  flag: [number, number];
  disc: HTMLCanvasElement;
  /** land dots for the dot-matrix style, spaced for this Earth's size */
  dots: Float32Array;
  /** the Sun's last and next horizon crossing, found once and kept until the next one passes */
  sunEvents: { prev: Date; next: Date; up: boolean } | null;
  /** the ground panel's orrery (HALO-49), recomputed every ten minutes */
  orr: { at: number; o: Orrery } | null;
  /** what the ground was last painted for; a change repaints the whole canvas */
  paintedFor: string;
  /** the page's open field as last read on a full paint, reused by the ticks between (HALO-37, HALO-38) */
  field: IsFree | null;
  /** the same read for words and sky objects: off the page's marks and out of its sections */
  label: IsFree | null;
  /** the page's text lines from that same read, which the backdrop is cleared under (open-field.ts knockoutBoxes) */
  text: Box[];
  /** where Earth's lit share was placed on the last full paint (HALO-51); a tick between redraws it there */
  lit?: LitSpot | null;
}

const MASK_W = 1024, MASK_H = 512;
/** star dots by magnitude class: brighter than 1, 2, 3, 4, and the rest down to 5 */
const STAR_SIZE = [3.6, 2.8, 2.1, 1.6, 1.2], STAR_ALPHA = [1, 0.94, 0.8, 0.64, 0.5];
const magClass = (m: number): number => (m < 1 ? 0 : m < 2 ? 1 : m < 3 ? 2 : m < 4 ? 3 : 4);
/** The backdrop's Earth is computed this many pixels across at most and scaled up, which keeps it soft and cheap. */
const BACKDROP_DISC = 440;
const FULL_DISC = 760;
const sstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Land as an equirectangular bitmap, so the per-pixel Earth can ask "land or sea" with one read. */
function landMask(land: EarthData["land"]): Uint8ClampedArray {
  const cv = document.createElement("canvas");
  cv.width = MASK_W;
  cv.height = MASK_H;
  const x = cv.getContext("2d", { willReadFrequently: true })!;
  x.fillStyle = "white";
  x.beginPath();
  for (const poly of land) for (const ring of poly) {
    ring.forEach(([lo, la], i) => {
      const X = ((lo + 180) / 360) * MASK_W, Y = ((90 - la) / 180) * MASK_H;
      if (i) x.lineTo(X, Y); else x.moveTo(X, Y);
    });
    x.closePath();
  }
  x.fill("evenodd");
  return x.getImageData(0, 0, MASK_W, MASK_H).data;
}

/** `clock` writes the readout's time in the principal's zone; `size` is the viewer's size setting, 0 to 1. */
export function makeTranquility(A: AstroLib, data: EarthData, clock: (d: Date) => string, size: () => number, style: () => EarthStyle = () => "shaded", motion: () => Motion | null = () => null): FieldDesign<State> {
  let mask: Uint8ClampedArray | null = null;

  return {
    label: "Tranquility",
    // Earth turns a quarter of a degree a minute; a redraw every 30 seconds is finer than a pixel.
    everyMs: 30_000,

    setup(c) {
      const r = rng(51), H = horizonY(c.h);
      const R = earthDiameter(size(), c.w, c.h) / 2, cx = c.w / 2, cy = c.h / 2;
      // (the HUD under the horizon needs about six rows; --ht-horizon leaves them on every screen)
      const fullR = Math.min(R, (H - 24) / 2), fullCy = Math.min(c.h / 2, H - fullR - 12);
      const dust = new Path2D();
      for (let i = 0; i < 1800; i++) {
        const v = Math.pow(r(), 1.7), x = r() * c.w, y = H + 3 + v * (c.h - H), z = 0.5 + 1.4 * ((y - H) / (c.h - H)) * r();
        dust.rect(x, y, z, z * 0.7);
      }
      const fx = c.w * 0.17, fy = H + (c.h - H) * 0.46;
      const prints = new Path2D();
      for (let i = 0; i < 18; i++) {
        const u = i / 17;
        const px = fx + 18 + u * c.w * 0.2 + Math.sin(u * 3) * 24, py = fy + 8 + u * (c.h - fy - 26) * 0.9;
        const sz = 0.7 + u * 1.6;
        prints.ellipse(px + (i % 2 ? 1 : -1) * 4 * (0.6 + u), py, sz * 1.5, sz * 0.55, 0.15, 0, Math.PI * 2);
        prints.closePath();
      }
      mask ??= landMask(data.land);
      // about 90 dots across Earth's face, whatever its size
      const dots = landDots(mask, Math.max(0.9, Math.min(3, 180 / Math.max(1, (2 * R) / 7))));
      return { H, cx, R, cy, fullR, fullCy, sky: [], dust, prints, flag: [fx, fy], disc: document.createElement("canvas"), dots, sunEvents: null, orr: null, paintedFor: "", field: null, label: null, text: [] };
    },

    invalidate(c) { c.state.paintedFor = ""; c.state.field = null; c.state.label = null; c.state.text = []; },

    draw(c, date) {
      const { ctx, w, h, pal, detail } = c, s = c.state, { H, cx } = s;
      const R = detail ? s.fullR : s.R, cy = detail ? s.fullCy : s.cy;
      const T = tranquility(A, date);
      // North up, east to the right: Earth as it is usually shown, day and night side by side.
      const { d, u, r } = northUpView(T), sun = T.sunFromEarth, light = pal.light;
      const land = mask!;
      // How much sunlight reaches the ground (past Earth and above the horizon), and the Moon's shadow on Earth.
      const sunAt = siteSun(T), sunLight = sunAt.light, shade = moonShadow(T);
      // Light Earth's air bends around its limb when the Sun is behind it: a red ring, and a dim copper on the ground.
      const air = atmosphereRing(T, { d, u, r }), copper = air.mean * (1 - sunAt.pastEarth);
      const mixc = (a: readonly number[], b: readonly number[], t: number): number[] => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

      // The real sky (HALO-44): stars to magnitude 5 and the five bright planets at their true places around
      // Earth, the brightest named. Placed on a full paint (they move about a quarter of a degree an hour).
      const skyBox: SkyBox = { cx, cy, R, left: 22, top: 22, right: w - 22, bottom: H - 22, scale: skyScale(w, H, R) };
      const paintStars = (): void => {
        const paths = STAR_SIZE.map(() => new Path2D());
        const glow = new Path2D();
        for (const p of s.sky) if (!p.planet) {
          const k = magClass(p.mag), z = STAR_SIZE[k];
          paths[k].moveTo(p.x + z / 2, p.y); paths[k].arc(p.x, p.y, z / 2, 0, Math.PI * 2);
          if (k <= 1) { glow.moveTo(p.x + z * 1.6, p.y); glow.arc(p.x, p.y, z * 1.6, 0, Math.PI * 2); }
        }
        ctx.fillStyle = rgba(pal.line, 0.16 * pal.k); ctx.fill(glow);
        paths.forEach((p, k) => { ctx.fillStyle = rgba(pal.line, STAR_ALPHA[k] * pal.k); ctx.fill(p); });
        ctx.font = `10px ${pal.mono}`; ctx.textAlign = "left";
        for (const p of s.sky) {
          if (p.planet) { // a planet: a steady dot inside a ring, a little warm; behind the pages, only on open field
            const z = Math.max(2.8, Math.min(5, 3.4 - 0.4 * p.mag));
            if (!openSky(p.x - z - 8 - LABEL_AIR, p.y - z - 8 - LABEL_AIR, 2 * z + 16 + 2 * LABEL_AIR, 2 * z + 16 + 2 * LABEL_AIR)) continue;
            ctx.fillStyle = rgba(pal.warm, 0.2 * pal.k); ctx.beginPath(); ctx.arc(p.x, p.y, z + 7, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = rgba(pal.warm, pal.k); ctx.beginPath(); ctx.arc(p.x, p.y, z, 0, Math.PI * 2); ctx.fill();
            ctx.strokeStyle = rgba(pal.warm, 0.7 * pal.k); ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(p.x, p.y, z + 4, 0, Math.PI * 2); ctx.stroke();
          }
          if (!p.name) continue;
          ctx.font = p.planet ? `11px ${pal.mono}` : `10px ${pal.mono}`;
          const label = p.planet ? p.name.toUpperCase() : p.name, tw = ctx.measureText(label).width, lx = p.x + (p.planet ? 12 : 7), ly = p.y + 3.5;
          // a star's or planet's name keeps the panel labels' air off the page (Pulse ISA F67, wave 9: SATURN beside /docs' "01 Start Here")
          if (!detail && !(s.label && s.label(lx - 2 - LABEL_AIR, ly - 10 - LABEL_AIR, tw + 4 + 2 * LABEL_AIR, 13 + 2 * LABEL_AIR))) continue;
          ctx.fillStyle = p.planet ? rgba(pal.warm, 0.95 * pal.k) : rgba(pal.line, 0.72 * pal.k);
          ctx.fillText(label, lx, ly);
        }
      };

      // The ground, the horizon and the stars change only with the theme, the window, the Sun crossing
      // the horizon or Earth's phase moving on, so a tick normally repaints Earth's own box and no more.
      const look = style();
      const paintFor = [pal.line, pal.warm, pal.ground, light, Math.round(sunLight * 40), Math.round(copper * 40), Math.round(T.earth.lit * 40), detail, look, Math.floor(date.getTime() / 60_000)].join("|");
      // Earth's lit share, the number at its top (HALO-51): how far Earth's own marks reach there (the pole's tick and
      // N, or the instrument's bearing ring), and how far the number can sit from the centre
      const rim = look === "instrument" ? R * 1.07 + 22 : R + 24;
      ctx.font = litFont(litLabelSize(R), pal.mono);
      const box = Math.max(look === "instrument" ? R * 1.2 + 40 : R + 26, R * (1 + CUE_REACH_K) + CUE_REACH, litReach(rim, ctx.measureText("100%").width, litLabelSize(R), LABEL_AIR));
      // A large Earth reaches over the ground, so its box cannot be repainted without the ground under it.
      const full = detail || s.paintedFor !== paintFor || cy + box > H - 24;
      // Behind the pages the page is read once per full paint, the whole window, and every mark that could land on it
      // (the ground panel's labels and marks, the rotation ring, the planets and the Sun) draws only on open field;
      // the backdrop is then cleared under the page's text (HALO-37, Pulse ISA F67).
      if (detail) { s.field = () => true; s.label = () => true; s.text = []; }
      else if (full || !s.field) { const read = readField(0); s.field = read.free; s.label = read.label; s.text = read.text; }
      const open = (x: number, y: number, bw: number, bh: number): boolean => detail || !s.field || s.field(x, y, bw, bh);
      // words and sky objects (a planet's disc, a name, the Sun and its label) keep out of the page's sections too
      const openSky = (x: number, y: number, bw: number, bh: number): boolean => detail || !s.label || s.label(x, y, bw, bh);
      if (full) {
        s.paintedFor = paintFor;
        s.sky = skyPoints(A, date, T, { d, u, r }, skyBox);
        ctx.clearRect(0, 0, w, h);
        paintStars();


        // sunlit through the lunar day, earthshine through the night
        // (in proportion to the share of the Sun that reaches it, so an eclipse or a rising Sun dims it smoothly)
        const shine = 0.01 + 0.022 * T.earth.lit, tone = shine + (0.055 - shine) * sunLight;
        const gcol = mixc(pal.line, [(pal.line[0] + pal.warm[0]) / 2, (pal.line[1] + pal.warm[1]) / 2, (pal.line[2] + pal.warm[2]) / 2], sunLight);
        const gg = ctx.createLinearGradient(0, H, 0, h);
        gg.addColorStop(0, rgba(gcol, tone * 0.35 * pal.k)); gg.addColorStop(1, rgba(gcol, tone * pal.k));
        ctx.fillStyle = gg; ctx.fillRect(0, H + 1, w, h - H);
        if (copper > 0.005) { ctx.fillStyle = rgba(pal.warm, Math.min(0.09, copper * 0.12) * pal.k); ctx.fillRect(0, H + 1, w, h - H); }
        ctx.fillStyle = rgba(gcol, (0.07 + 0.1 * T.earth.lit + (0.26 - 0.07 - 0.1 * T.earth.lit) * sunLight) * pal.k); ctx.fill(s.dust);

        // Bootprints near the old flag's place; the flag itself is now the site plate in the HUD.
        ctx.fillStyle = rgba(gcol, (0.06 + 0.06 * T.earth.lit + (0.16 - 0.06 - 0.06 * T.earth.lit) * sunLight) * pal.k); ctx.fill(s.prints);
      } else {
        ctx.save();
        ctx.beginPath(); ctx.rect(cx - box, cy - box, 2 * box, 2 * box); ctx.clip();
        ctx.clearRect(cx - box, cy - box, 2 * box, 2 * box);
        paintStars();
        ctx.restore();
      }

      const paintEarth = (): void => {
      if (look !== "shaded") {
        drawTechEarth({ ctx, T, view: { d, u, r }, cx, cy, R, ink: pal.line, warm: pal.warm, k: pal.k, mono: pal.mono, detail, coast: data.coast, places: data.places, mask: land, dots: s.dots, shade }, look);
        return;
      }
      // Earth, per pixel: land and ocean, the real sun, a warm twilight band, a glint on the ocean
      // and a thin lit rim.
      const N = Math.round(Math.min(2 * R * (detail ? c.dpr : 1), detail ? FULL_DISC : BACKDROP_DISC)), disc = s.disc;
      // Both sides: a new canvas is 300 by 150, so a 300-pixel disc would pass a width-only check half as tall.
      if (disc.width !== N || disc.height !== N) { disc.width = N; disc.height = N; }
      const dx = disc.getContext("2d")!;
      const img = dx.createImageData(N, N), px = img.data;
      const [C0, C1, C2] = T.C;
      const inView = (a: V3): V3 => [dot(a, r), dot(a, u), dot(a, d)];
      const a0 = inView(C0), a1 = inView(C1), a2 = inView(C2), sv = inView(sun);
      const half: V3 = [sun[0] - d[0], sun[1] - d[1], sun[2] - d[2]];
      const hm = Math.hypot(half[0], half[1], half[2]);
      const hv = inView([half[0] / hm, half[1] / hm, half[2] / hm]);
      const paper = pal.ground, ink = pal.line, warm = pal.warm;
      const L0 = (x: number, y: number, z: number): number => x * sv[0] + y * sv[1] - z * sv[2];
      const soil = [ink[0] * 0.55 + warm[0] * 0.45, ink[1] * 0.55 + warm[1] * 0.45, ink[2] * 0.55 + warm[2] * 0.45];
      const gast = T.gast, feather = (N / 2) * 0.9;
      for (let j = 0; j < N; j++) {
        const y = 1 - (2 * (j + 0.5)) / N;
        for (let i = 0; i < N; i++) {
          const x = (2 * (i + 0.5)) / N - 1, rr = x * x + y * y, o = (j * N + i) * 4;
          if (rr > 1) { px[o + 3] = 0; continue; }
          const z = Math.sqrt(1 - rr);
          const X = x * a0[0] + y * a0[1] - z * a0[2], Y = x * a1[0] + y * a1[1] - z * a1[2], Z = x * a2[0] + y * a2[1] - z * a2[2];
          let la = Math.asin(Z);
          la += 0.00335 * Math.sin(2 * la);
          let lo = Math.atan2(Y, X) - gast;
          lo = lo - 2 * Math.PI * Math.floor((lo + Math.PI) / (2 * Math.PI));
          // Land as a share from 0 to 1, read between the mask's pixels so a coast stays smooth however far Earth is scaled up.
          const mx = (lo / (2 * Math.PI) + 0.5) * MASK_W - 0.5, my = Math.max(0, Math.min(MASK_H - 1.001, (0.5 - la / Math.PI) * MASK_H - 0.5));
          const x0 = Math.floor(mx), y0 = my | 0, tx = mx - x0, ty = my - y0;
          const xa = ((x0 % MASK_W) + MASK_W) % MASK_W, xb = (xa + 1) % MASK_W, ra = y0 * MASK_W, rb = (y0 + 1) * MASK_W;
          const share = ((land[(ra + xa) * 4] * (1 - tx) + land[(ra + xb) * 4] * tx) * (1 - ty) + (land[(rb + xa) * 4] * (1 - tx) + land[(rb + xb) * 4] * tx) * ty) / 255;
          const isLand = share > 0.5;
          // the share of the Sun this point sees past the Moon: 1 except inside the Moon's shadow
          const vis = shade && L0(x, y, z) > -0.04 ? shade([x * r[0] + y * u[0] - z * d[0], x * r[1] + y * u[1] - z * d[1], x * r[2] + y * u[2] - z * d[2]]) : 1;
          const Lg = L0(x, y, z), L = Lg * vis;
          const day = sstep(-0.04, 0.1, Lg) * vis;
          const tw = Math.max(0, 1 - Math.abs(Lg - 0.005) / 0.035) * vis, twv = tw * tw;
          const lit = Math.max(0, L), al = (day * (0.14 + 0.26 * lit) + 0.03) * share, ao = (day * (0.06 + 0.14 * lit) + 0.018) * (1 - share);
          let m0 = soil[0] * al + ink[0] * ao, m1 = soil[1] * al + ink[1] * ao, m2 = soil[2] * al + ink[2] * ao;
          const tw2 = twv * 0.09 * (isLand ? 1.2 : 0.8);
          m0 += warm[0] * tw2; m1 += warm[1] * tw2; m2 += warm[2] * tw2;
          let sp = 0;
          if (!isLand && L > 0) {
            const nh = x * hv[0] + y * hv[1] - z * hv[2];
            if (nh > 0.996) { sp = Math.pow(nh, 900) * 0.45 * vis; m0 += 255 * sp; m1 += 255 * sp; m2 += 255 * sp; }
          }
          let rim = 0;
          if (rr > 0.955 && L > -0.02) { rim = sstep(0.955, 0.995, rr) * 0.28 * sstep(-0.02, 0.2, L); m0 += ink[0] * rim; m1 += ink[1] * rim; m2 += ink[2] * rim; }
          if (light) {
            const dk = 0.2 * (1 - day) + (0.05 + 0.08 * share) * day + 0.03 + rim * 0.6, wt = twv * 0.18;
            for (let q = 0; q < 3; q++) {
              let v = paper[q] - (paper[q] - ink[q]) * dk;
              v = v * (1 - wt) + warm[q] * wt;
              px[o + q] = v + (255 - v) * sp * 1.4;
            }
          } else { px[o] = paper[0] + m0; px[o + 1] = paper[1] + m1; px[o + 2] = paper[2] + m2; }
          px[o + 3] = 255 * Math.min(1, (1 - Math.sqrt(rr)) * feather);
        }
      }
      dx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(disc, cx - R, cy - R, 2 * R, 2 * R);
      if (!detail) return;

      // Coastlines, stronger on the day side; cities glow only in the dark, sized by population.
      const place = (la: number, lo: number): [number, number, number] | null => {
        const p = T.ef(la, lo);
        return -dot(p, d) > 0.02 ? [cx + R * dot(p, r), cy - R * dot(p, u), dot(p, sun)] : null;
      };
      const dayPath = new Path2D(), nightPath = new Path2D();
      for (const line of data.coast) {
        let prev: [number, number, number] | null = null;
        for (const [la, lo] of line) {
          const q = place(la, lo);
          if (q && prev) { const P = q[2] > 0 && prev[2] > 0 ? dayPath : nightPath; P.moveTo(prev[0], prev[1]); P.lineTo(q[0], q[1]); }
          prev = q;
        }
      }
      ctx.lineWidth = 0.6;
      ctx.strokeStyle = rgba(pal.line, 0.3 * pal.k); ctx.stroke(dayPath);
      ctx.strokeStyle = rgba(pal.line, 0.07 * pal.k); ctx.stroke(nightPath);
      const LEVELS = 6, lights = Array.from({ length: LEVELS }, () => new Path2D()), halo = new Path2D();
      const grow = R / 120;
      for (const [la, lo, pop] of data.places) {
        const q = place(la, lo);
        if (!q || q[2] > -0.01) continue;
        const night = sstep(-0.01, -0.12, q[2]), g = Math.log10(pop / 250), sz = (0.7 + 0.45 * g) * Math.sqrt(grow);
        const a = Math.min(1, (0.3 + 0.28 * g) * night);
        lights[Math.min(LEVELS - 1, (a * LEVELS) | 0)].rect(q[0] - sz / 2, q[1] - sz / 2, sz, sz);
        if (g > 1.2 && night > 0.5) halo.rect(q[0] - sz * 1.3, q[1] - sz * 1.3, sz * 2.6, sz * 2.6);
      }
      lights.forEach((p, i) => { ctx.fillStyle = rgba(warm, ((i + 0.5) / LEVELS) * pal.k); ctx.fill(p); });
      ctx.fillStyle = rgba(warm, 0.07 * pal.k); ctx.fill(halo);
      { // a tick where Earth's north pole points
        const np = T.ef(90, 0), nx = dot(np, r), ny = dot(np, u), m = Math.hypot(nx, ny) || 1;
        const ex = cx + (R * nx) / m, ey = cy - (R * ny) / m;
        ctx.strokeStyle = rgba(pal.line, 0.32 * pal.k); ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(ex + (3 * nx) / m, ey - (3 * ny) / m); ctx.lineTo(ex + (9 * nx) / m, ey - (9 * ny) / m); ctx.stroke();
        ctx.font = `9px ${pal.mono}`; ctx.fillStyle = rgba(pal.line, 0.36 * pal.k); ctx.textAlign = "center";
        ctx.fillText("N", ex + (16 * nx) / m, ey - (16 * ny) / m + 3); ctx.textAlign = "left";
      }
      };
      // The Sun in the sky (HALO-43): at its true spot and size on the drawing's scale when that is in view, so
      // during an eclipse it sits behind Earth; otherwise a mark at the sky's edge pointing the way it lies.
      const sm = sunMarker(T, { d, u, r }, skyBox);
      const sunOpen = sm.edge ? openSky(sm.x - 30, sm.y - 30, 60, 60) : openSky(sm.x - sm.sunR * 3, sm.y - sm.sunR * 3, sm.sunR * 6, sm.sunR * 6);
      if (!sm.edge && sunOpen) { // drawn before Earth, so Earth covers it where it really does
        const g = ctx.createRadialGradient(sm.x, sm.y, 0, sm.x, sm.y, sm.sunR * 3);
        g.addColorStop(0, rgba(pal.warm, 0.22 * pal.k)); g.addColorStop(1, rgba(pal.warm, 0));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sm.x, sm.y, sm.sunR * 3, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = rgba(pal.warm, 0.85 * pal.k); ctx.beginPath(); ctx.arc(sm.x, sm.y, sm.sunR, 0, Math.PI * 2); ctx.fill();
      }
      paintEarth();
      const sunKm = `${Math.round(sm.distKm).toLocaleString("en-US")} km`;
      // A Sun label sits on a plate of the room's own ground, so it reads over Earth's scanlines, the rotation ring
      // and the stars wherever the Sun lands (ThemeISA HALO-46).
      const sunPlate = (x: number, y: number, tw: number): void => {
        ctx.fillStyle = rgba(pal.ground, 0.86); ctx.beginPath(); ctx.roundRect(x - 5, y - 11, tw + 10, 16, 3); ctx.fill();
        ctx.strokeStyle = rgba(pal.warm, 0.3 * pal.k); ctx.lineWidth = 1; ctx.stroke();
      };
      if (!sm.edge && sunOpen && sm.sunR <= 7.5 && openSky(sm.x + 10 - LABEL_AIR, sm.y - 8 - LABEL_AIR, 150 + 2 * LABEL_AIR, 14 + 2 * LABEL_AIR)) {
        const label = `SUN · ${sunKm}`;
        ctx.font = `10px ${pal.mono}`; ctx.textAlign = "left"; sunPlate(sm.x + 12, sm.y + 4, ctx.measureText(label).width);
        ctx.fillStyle = rgba(pal.warm, 0.9 * pal.k); ctx.fillText(label, sm.x + 12, sm.y + 4);
      }
      if (sm.edge && sunOpen) {
        const ux = Math.cos(sm.pa), uy = -Math.sin(sm.pa), px = -uy, py = ux;
        ctx.fillStyle = rgba(pal.warm, 0.8 * pal.k);
        ctx.beginPath(); ctx.arc(sm.x - 16 * ux, sm.y - 16 * uy, 7, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = rgba(pal.warm, 0.18 * pal.k); ctx.beginPath(); ctx.arc(sm.x - 16 * ux, sm.y - 16 * uy, 12, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = rgba(pal.warm, 0.8 * pal.k);
        ctx.beginPath(); ctx.moveTo(sm.x, sm.y); ctx.lineTo(sm.x - 7 * ux + 6 * px, sm.y - 7 * uy + 6 * py); ctx.lineTo(sm.x - 7 * ux - 6 * px, sm.y - 7 * uy - 6 * py); ctx.closePath(); ctx.fill();
        {
          const label = `SUN · ${sunKm} · ${Math.round(sm.fromEarthDeg)}° from Earth${T.sun.alt < 0 ? " · below horizon" : ""}`;
          ctx.font = `10px ${pal.mono}`;
          // on a side edge the label sits just above the mark, ending at it; on the top or bottom edge, inward of it
          const tw = ctx.measureText(label).width, side = Math.abs(ux) > Math.abs(uy);
          const lx = Math.max(8, Math.min(w - 8 - tw, side ? (ux > 0 ? sm.x - tw : sm.x) : sm.x - tw / 2));
          const ly = Math.max(14, Math.min(H - 6, side ? sm.y - 22 : sm.y - 30 * uy + 3));
          // the label's own box is tested, with the panel labels' air: a fixed box around the mark let a long label
          // reach past it onto the page (Pulse ISA F67, wave 9)
          if (openSky(lx - LABEL_AIR, ly - 10 - LABEL_AIR, tw + 2 * LABEL_AIR, 13 + 2 * LABEL_AIR)) {
            sunPlate(lx, ly, tw); ctx.fillStyle = rgba(pal.warm, 0.9 * pal.k); ctx.textAlign = "left"; ctx.fillText(label, lx, ly);
          }
        }
      }
      // the atmosphere's ring, brightest where the bent light is shallowest; outshone while much of the Sun is in view
      if (air.mean > 0.002) {
        const n = air.ring.length, show = 0.3 + 0.7 * (1 - sunAt.pastEarth), wRing = Math.max(1.5, R * 0.018);
        ctx.save(); ctx.lineWidth = wRing; ctx.lineCap = "butt";
        for (let k = 0; k < n; k++) {
          const v = air.ring[k];
          if (v < 0.01) continue;
          const a0 = (2 * Math.PI * k) / n, a1 = (2 * Math.PI * (k + 1)) / n;
          ctx.strokeStyle = rgba(pal.warm, Math.min(1, v * 0.95 * show) * pal.k);
          // canvas angles run clockwise with y down; the ring's run counterclockwise with y up
          ctx.beginPath(); ctx.arc(cx, cy, R + wRing * 0.6, -a1, -a0); ctx.stroke();
        }
        ctx.restore();
      }
      // which way Earth turns (HALO-38); named only in the full view
      drawEarthCues({ ctx, cues: earthCues(T, { d, u, r }), cx, cy, R, ink: pal.line, k: pal.k, mono: pal.mono, labels: detail, isFree: s.field ?? (() => true) });
      if (full) {
        const now = date.getTime();
        if (!s.sunEvents || now >= s.sunEvents.next.getTime() || now < s.sunEvents.prev.getTime()) s.sunEvents = sunCrossings(A, date);
        const waxing = tranquility(A, new Date(now + 3600_000)).earth.lit > T.earth.lit;
        if (!s.orr || Math.abs(now - s.orr.at) > 600_000) s.orr = { at: now, o: orrery(A, date) };
        drawGroundHud({ ctx, T, date, w, h, H, cx, ink: pal.line, warm: pal.warm, k: pal.k, mono: pal.mono, detail, clock, sun: s.sunEvents, waxing, sunSide: dot(sun, r), isFree: detail ? undefined : s.field ?? undefined, labelFree: detail ? undefined : s.label ?? undefined, eclipse: { sunBehindEarth: 1 - sunAt.pastEarth, shadowOnEarth: shadowOnFace(shade, { d, u, r }) }, motion: motion(), orrery: s.orr.o });
      }
      // Behind the pages, clear the backdrop under every line of the page's text above the horizon, so no scanline,
      // ring or star runs through a word. A tick repaints Earth's box, so the clearing is done on every draw; a cleared
      // pixel cleared again stays clear.
      if (!detail) {
        const boxes = knockoutBoxes(s.text, H);
        if (boxes.length) {
          // Feathered (KNOCKOUT_FEATHER): each box grows by the feather and is cleared through a blur, so its edge fades.
          // A tick that repaints only Earth's box clears only inside that box, so a soft edge outside it is never
          // cleared twice and sharpened. Nothing is cleared below the horizon.
          const f = KNOCKOUT_FEATHER, hole = new Path2D();
          for (const b of boxes) hole.rect(b.x - f, b.y - f, b.w + 2 * f, b.h + 2 * f);
          ctx.save();
          ctx.beginPath();
          if (full) ctx.rect(0, 0, w, H); else ctx.rect(cx - box, cy - box, 2 * box, Math.max(0, Math.min(2 * box, H - (cy - box))));
          ctx.clip();
          ctx.globalCompositeOperation = "destination-out";
          ctx.filter = `blur(${f / 2}px)`;
          ctx.fillStyle = "#000";
          ctx.fill(hole);
          ctx.restore();
        }
      }
      // How much of Earth is lit, as a number at its top (HALO-51), drawn last so the clearing under the page's text
      // never dims its edge. In the full view the page can still be showing (/background keeps its header and its
      // note), so the number reads the page there too; once the reveal has faded the page out, everything is open.
      // The page is searched for its spot on a full paint; a tick redraws it where it was.
      const pageShows = document.documentElement.dataset.roomReveal !== "on";
      s.lit = drawLitLabel({ ctx, lit: T.earth.lit, cx, cy, R, rim, w, top: coveredTop(document), bottom: H - 8, open: detail ? (pageShows ? readField(0).label : () => true) : openSky, air: LABEL_AIR, ink: pal.line, ground: pal.ground, k: pal.k, mono: pal.mono }, full ? undefined : s.lit);
    },
  };
}
