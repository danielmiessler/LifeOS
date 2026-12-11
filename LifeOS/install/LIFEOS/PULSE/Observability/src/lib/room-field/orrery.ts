// The ground panel's orrery (ThemeISA HALO-49): the Sun, Earth and the Moon seen from above, both orbits in one
// disc, plus the same disc seen side-on. From above, the Moon's orbit is drawn in the plane of Earth's: it is tilted
// only 5.1° to it, which moves its place in a top-down view by under 0.4%. Its size is the one thing that cannot be
// drawn true (its orbit is 1/390 the size of Earth's), so the ring around Earth is enlarged and the dial says by how
// much. The side-on view puts the tilt back: the Moon's height above or below the plane over four weeks, which is
// why most new moons cast no shadow on Earth. A hairline from the Moon to Earth is our line of sight from Tranquility,
// and one line of words says where the Sun is from where we stand, facing Earth ("Sun behind us, slightly right").
// Positions come from astronomy-engine, the same library the scene uses.

import { type AstroLib } from "./geometry";
import { rgba } from "./engine";

/** The obliquity of the ecliptic at J2000, degrees: turns J2000 equatorial vectors into ecliptic ones. */
const OBLIQUITY = 23.4392911;
const DAY = 86_400_000;
/** The side-on view covers this many days either side of now. */
export const SIDE_DAYS = 14;

export interface Orrery {
  /** where Earth is around the Sun: heliocentric ecliptic longitude, degrees (J2000) */
  earthLon: number;
  /** where the Sun is from Earth: geocentric ecliptic longitude, degrees */
  sunLon: number;
  /** where the Moon is from Earth: geocentric ecliptic longitude and latitude, degrees */
  moonLon: number;
  moonLat: number;
  /** the Moon's distance over the Sun's, both from Earth: how small the Moon's orbit really is next to Earth's */
  ratio: number;
  /** the Moon's latitude from SIDE_DAYS before to SIDE_DAYS after, one sample a day */
  latWave: number[];
}

const deg = (r: number): number => (r * 180) / Math.PI;
const norm = (a: number): number => ((a % 360) + 360) % 360;

/** A J2000 equatorial vector as ecliptic longitude, latitude (degrees) and length. */
export function ecliptic(v: { x: number; y: number; z: number }): { lon: number; lat: number; r: number } {
  const e = (OBLIQUITY * Math.PI) / 180, c = Math.cos(e), s = Math.sin(e);
  const x = v.x, y = v.y * c + v.z * s, z = -v.y * s + v.z * c, r = Math.hypot(x, y, z);
  return { lon: norm(deg(Math.atan2(y, x))), lat: deg(Math.asin(z / r)), r };
}

export function orrery(A: AstroLib, date: Date): Orrery {
  const t = A.MakeTime(date);
  const sun = ecliptic(A.GeoVector(A.Body.Sun, t, false)), moon = ecliptic(A.GeoMoon(t));
  const latWave: number[] = [];
  for (let d = -SIDE_DAYS; d <= SIDE_DAYS; d++) latWave.push(ecliptic(A.GeoMoon(A.MakeTime(new Date(date.getTime() + d * DAY)))).lat);
  return { earthLon: norm(sun.lon + 180), sunLon: sun.lon, moonLon: moon.lon, moonLat: moon.lat, ratio: moon.r / sun.r, latWave };
}

/** How many times the drawn Moon ring is enlarged against Earth's orbit, rounded to a figure worth printing. */
export function enlargement(ringR: number, orbitR: number, ratio: number): number {
  const x = ringR / orbitR / ratio;
  return x >= 100 ? Math.round(x / 10) * 10 : Math.round(x);
}

export interface OrreryBox { x: number; y: number; w: number; h: number }
/** Widths each part needs at full size (CSS px). */
export const DIAL_W = 80, SIDE_W = 66, GAP = 14;
/** Both views side by side at full size. */
export const BOTH_W = DIAL_W + GAP + SIDE_W;
/** How far the Sun's line of words may run past the box on each side: the columns either side stand 16 px off. */
export const CAPTION_OVERHANG = 12;
/** The smallest the drawing is scaled to before the side-on view gives way (a phone's left side is about 130 px). */
export const MIN_SCALE = 0.72;

/** What the box has room for: both views or the dial alone, and the scale they draw at; null when nothing fits. */
export function orreryFit(w: number): { parts: "both" | "dial"; sc: number } | null {
  if (w >= BOTH_W * MIN_SCALE) return { parts: "both", sc: Math.min(1, w / BOTH_W) };
  if (w >= DIAL_W * MIN_SCALE) return { parts: "dial", sc: Math.min(1, w / DIAL_W) };
  return null;
}

/**
 * Where the Sun is from where we stand at Tranquility, facing Earth, in plain words: the main part and, when it
 * leans to one side, which. `angle` is the angle between Earth and the Sun as the Moon sees them (0° the Sun in
 * Earth's direction, 180° straight behind us); `right` is the side it lies on in the scene above.
 */
export function sunFromUs(angle: number, right: boolean): [string, string] {
  const a = Math.max(0, Math.min(180, angle)), side = right ? "RIGHT" : "LEFT";
  if (a <= 8) return ["SUN ON THE FAR SIDE OF EARTH", ""];
  if (a <= 35) return ["SUN AHEAD OF US", `JUST ${side} OF EARTH`];
  if (a <= 70) return ["SUN AHEAD OF US", `TO THE ${side}`];
  if (a <= 110) return [`SUN TO OUR ${side}`, ""];
  if (a <= 150) return ["SUN BEHIND US", `TO THE ${side}`];
  if (a <= 172) return ["SUN BEHIND US", `SLIGHTLY ${side}`];
  return ["SUN BEHIND US", ""];
}

/** Earth's lit share as the dial prints it over Earth: a whole percent, never 0% or 100% while any of it is lit or dark. */
export function earthLitLabel(lit: number): string {
  const l = Math.max(0, Math.min(1, lit)), p = Math.round(l * 100);
  return `${l > 0 && l < 1 ? Math.max(1, Math.min(99, p)) : p}%`;
}

export interface OrreryPaint {
  ctx: CanvasRenderingContext2D;
  ink: readonly number[];
  warm: readonly number[];
  k: number;
  mono: string;
  /** draws a label only where it lands on open field; returns whether it was drawn */
  text: (s: string, x: number, y: number, a: number, colour?: readonly number[], align?: CanvasTextAlign) => boolean;
}

/**
 * Draws the orrery centred across its box, from the box's top. Returns false when the box has no room for it.
 * Its full height (dial, a row of labels, two lines of words) is 103 px at the panel's 11 px type, inside the
 * 104 px the ground leaves under the bearing labels on a landscape window.
 */
export function drawOrrery(p: OrreryPaint, o: Orrery, box: OrreryBox, fs = 10, caption?: [string, string], earthLit?: number): boolean {
  const fit = orreryFit(box.w);
  if (!fit) return false;
  const { ctx, ink, warm, k } = p, sc = fit.sc, dialW = DIAL_W * sc, sideW = SIDE_W * sc, gap = GAP * sc;
  const total = fit.parts === "both" ? dialW + gap + sideW : dialW;
  // From above, ecliptic north up: longitude runs anticlockwise, 0° (the March equinox direction) to the right.
  const R = 24 * sc, r = 8 * sc, x0 = box.x + (box.w - total) / 2, cx = x0 + dialW / 2, cy = box.y + R + r + 1;
  const labelY = cy + R + r + fs, mid = box.x + box.w / 2, small = sc < 0.85;
  const at = (x: number, y: number, rad: number, lon: number): [number, number] =>
    [x + rad * Math.cos((lon * Math.PI) / 180), y - rad * Math.sin((lon * Math.PI) / 180)];
  /** screen angle toward the Sun from any body here: light arrives parallel, from the Sun's true direction */
  const sunA = -(o.sunLon * Math.PI) / 180;
  const body = (x: number, y: number, rad: number): void => {
    ctx.beginPath(); ctx.arc(x, y, rad, 0, Math.PI * 2); ctx.strokeStyle = rgba(ink, 0.7 * k); ctx.lineWidth = 1; ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, rad, sunA - Math.PI / 2, sunA + Math.PI / 2); ctx.closePath(); ctx.fillStyle = rgba(ink, 0.85 * k); ctx.fill();
  };
  ctx.save();
  ctx.lineWidth = 1;
  // Earth's year: the orbit, which way it runs, and the Sun at the centre
  ctx.strokeStyle = rgba(ink, 0.32 * k); ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
  const ahead = o.earthLon + 48, [ax, ay] = at(cx, cy, R, ahead), tang = -((ahead * Math.PI) / 180) - Math.PI / 2;
  ctx.strokeStyle = rgba(ink, 0.45 * k); ctx.beginPath();
  ctx.moveTo(ax - 4 * Math.cos(tang - 0.5), ay - 4 * Math.sin(tang - 0.5)); ctx.lineTo(ax, ay); ctx.lineTo(ax - 4 * Math.cos(tang + 0.5), ay - 4 * Math.sin(tang + 0.5)); ctx.stroke();
  const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, 10);
  glow.addColorStop(0, rgba(warm, 0.3 * k)); glow.addColorStop(1, rgba(warm, 0));
  ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(cx, cy, 10, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = rgba(warm, 0.9 * k); ctx.beginPath(); ctx.arc(cx, cy, 3.4, 0, Math.PI * 2); ctx.fill();
  // Earth on its orbit, the Moon's month around it, enlarged and marked so
  const [ex, ey] = at(cx, cy, R, o.earthLon);
  ctx.save(); ctx.setLineDash([2, 2]); ctx.strokeStyle = rgba(ink, 0.42 * k); ctx.beginPath(); ctx.arc(ex, ey, r, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  const [mx, my] = at(ex, ey, r, o.moonLon);
  // our line of sight: from where we stand on the Moon to Earth
  ctx.strokeStyle = rgba(ink, 0.55 * k); ctx.beginPath(); ctx.moveTo(mx, my); ctx.lineTo(ex, ey); ctx.stroke();
  body(ex, ey, 2.8);
  body(mx, my, 2);
  // how much of Earth is lit as we see it from the Moon (the PHASE figure), over Earth's ring; under it when the
  // ring sits at the top of the dial and the row above belongs to the bearing labels (HALO-50)
  if (earthLit !== undefined) {
    const pct = earthLitLabel(earthLit), above = ey - r - 3, below = ey + r + fs - 1;
    if (above - fs + 2 < box.y || !p.text(pct, ex, above, 0.8, ink, "center")) p.text(pct, ex, below, 0.8, ink, "center");
  }
  ctx.font = `${fs - 1}px ${p.mono}`;
  p.text(`MOON ×${enlargement(r, R, o.ratio)}`, cx, labelY, 0.4, ink, "center");
  if (fit.parts === "both") {
    // Side-on: the same disc edge-on, the Moon's height above or below it over four weeks, today marked
    const sx0 = x0 + dialW + gap, sx1 = sx0 + sideW, kLat = 3.2 * sc, n = o.latWave.length - 1, smid = sx0 + sideW / 2;
    ctx.strokeStyle = rgba(ink, 0.45 * k); ctx.beginPath(); ctx.moveTo(sx0, cy); ctx.lineTo(sx1, cy); ctx.stroke();
    ctx.strokeStyle = rgba(ink, 0.22 * k); ctx.beginPath();
    for (const l of [5.1, -5.1]) { ctx.moveTo(sx0, cy - l * kLat); ctx.lineTo(sx0 + 4, cy - l * kLat); }
    ctx.stroke();
    ctx.strokeStyle = rgba(ink, 0.6 * k); ctx.beginPath();
    o.latWave.forEach((lat, i) => { const x = sx0 + (i / n) * sideW, y = cy - lat * kLat; if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.stroke();
    ctx.fillStyle = rgba(ink, k); ctx.beginPath(); ctx.arc(smid, cy - o.moonLat * kLat, 2.4, 0, Math.PI * 2); ctx.fill();
    // scaled down (a phone), the height rides in the header: the row under the views belongs to the site's name there
    const height = `${o.moonLat >= 0 ? "+" : "−"}${Math.abs(o.moonLat).toFixed(1)}°`;
    if (small) p.text(`SIDE ${height}`, smid, cy - R - r + fs - 2, 0.5, ink, "center");
    else { p.text("SIDE-ON", smid, cy - R + 2, 0.45, ink, "center"); p.text(`MOON ${height}`, smid, labelY, 0.55, ink, "center"); }
  }
  // where the Sun is from where we stand, in words: one line where it fits, two where it does not
  if (caption) {
    // one line may run a little into the gaps either side of the box; on a phone it is two lines from the left edge
    const [main, side] = caption, one = side ? `${main}, ${side}` : main, capY = labelY + fs + 3;
    if (!small && ctx.measureText(one).width <= box.w + 2 * CAPTION_OVERHANG) p.text(one, mid, capY, 0.75, warm, "center");
    else {
      const [x, align]: [number, CanvasTextAlign] = small ? [box.x, "left"] : [mid, "center"];
      p.text(main, x, capY, 0.75, warm, align);
      if (side) p.text(side, x, capY + fs + 2, 0.75, warm, align);
    }
  }
  ctx.restore();
  return true;
}
