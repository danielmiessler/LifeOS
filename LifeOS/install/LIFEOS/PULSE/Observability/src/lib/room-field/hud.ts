// The ground's instrument panel (ThemeISA HALO-34): what you would want to know standing at the flag.
// A horizon scale with real bearings, Earth and the Sun marked where they stand, a plate naming the site
// in place of a drawn flag, and the live figures with small gauges: Earth's phase, how far through the
// lunar day or night we are, and the time to the next sunrise or sunset. Everything is computed.

import { rgba } from "./engine";
import { type TranquilityView } from "./geometry";
import { type IsFree } from "./open-field";
import { BOTH_W, DIAL_W, MIN_SCALE, drawOrrery, earthLitLabel, sunFromUs, type Orrery } from "./orrery";

/** The statusline's cosmos figures (LIFEOS/TOOLS/Cosmos.ts, served at /api/cosmos): how fast Earth, and the Moon with it, is moving. */
export interface Motion {
  orbit?: { kms?: number };
  galaxy?: { kms?: number; direction?: string };
  cmb?: { kms?: number; direction?: string };
  solarWind?: { kms?: number; kp?: number };
}

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const toward = (d: unknown): string => (typeof d === "string" && d.startsWith("toward ") ? ` → ${d.slice(7)}` : "");
/** The panel's motion rows, the same figures and order as the statusline's cosmos line; empty without data. */
export function motionRows(m: Motion | null | undefined): [string, string][] {
  if (!m) return [];
  const out: [string, string][] = [];
  if (num(m.orbit?.kms)) out.push(["ORBIT", `${m.orbit!.kms!.toFixed(1)} km/s around the Sun`]);
  if (num(m.galaxy?.kms)) out.push(["GALAXY", `${Math.round(m.galaxy!.kms!)} km/s${toward(m.galaxy!.direction)}`]);
  if (num(m.cmb?.kms)) out.push(["CMB", `${Math.round(m.cmb!.kms!)} km/s${toward(m.cmb!.direction)}`]);
  if (num(m.solarWind?.kms)) out.push(["WIND", `${Math.round(m.solarWind!.kms!)} km/s${num(m.solarWind!.kp) ? ` · Kp ${m.solarWind!.kp!.toFixed(1)}/9` : ""}`]);
  return out;
}

export interface HudFrame {
  ctx: CanvasRenderingContext2D;
  T: TranquilityView;
  date: Date;
  w: number;
  h: number;
  H: number;
  cx: number;
  ink: readonly number[];
  warm: readonly number[];
  k: number;
  mono: string;
  detail: boolean;
  clock: (d: Date) => string;
  sun: { prev: Date; next: Date; up: boolean };
  /** true while Earth's lit share is growing */
  waxing: boolean;
  /** which way the Sun lies across Earth's face in the drawing: +1 right, -1 left */
  sunSide: number;
  /** Behind the pages: whether a box of the screen is open field (open-field.ts), so a label never lands on the page. */
  isFree?: IsFree;
  /** Behind the pages, for words only: open field that also lies outside the page's sections (open-field.ts readField). */
  labelFree?: IsFree;
  /** light.ts: the share of the Sun behind Earth as the site sees it, and the deepest the Moon's shadow reaches on Earth's face */
  eclipse?: { sunBehindEarth: number; shadowOnEarth: number };
  /** how fast we are moving (HALO-45), drawn as a middle column when the panel is wide enough */
  motion?: Motion | null;
  /** the Sun, Earth and Moon from above and side-on (HALO-49), drawn between the site plate and the motion column */
  orrery?: Orrery | null;
}

/**
 * The phase disc's terminator (HALO-34): the lit half is drawn on the Sun's side (+1 right, -1 left), then the
 * terminator ellipse runs from the bottom back to the top. Through the lit half it cuts a crescent (under half lit);
 * through the dark half it adds a gibbous bulge (over half lit). Canvas angles grow clockwise, so this says which way.
 * Found 2026-12-07 by the orrery's critique: the old test had the two cases swapped, so 98% lit drew a thin crescent.
 */
/** The PHASE row's words. One figure everywhere (the dial, the number on Earth, the header icon): earthLitLabel. */
export function phaseText(lit: number, waxing: boolean): string {
  return `${earthLitLabel(lit)} lit · ${waxing ? "waxing" : "waning"}`;
}

export function terminatorAnticlockwise(lit: number, sunSide: number): boolean {
  return (lit > 0.5) !== (sunSide > 0);
}

/** The site plate ends here, and the motion column is this wide when there is room and at least this wide when not. */
const PLATE_RIGHT = 28 + 352, FIGURES_W = 330, MOTION_W = 330, MOTION_MIN = 270, COL_GAP = 16;

/**
 * Where the diagram and the motion column go in the wide panel's middle, between the site plate and the figures.
 * The diagram comes first: it has a place at every width the wide panel is drawn at where even its dial fits
 * (about 820 px and up), and the motion column joins it where both fit (about 1,170 px and up), centred on the
 * page when that still leaves the diagram nine tenths of its full size. Found 2026-12-07: the diagram had been given only the
 * gap a centred motion column left, which closes below about 1,260 px, so on a narrower window it drew nothing.
 */
export function panelLayout(w: number): { orrery: { x: number; w: number } | null; motion: { x: number; w: number } | null } {
  const left = PLATE_RIGHT, right = w - 28 - FIGURES_W - COL_GAP, span = right - left;
  if (span >= BOTH_W * MIN_SCALE + COL_GAP + MOTION_MIN) {
    const centred = Math.round(w / 2 - MOTION_W / 2);
    if (centred - COL_GAP - left >= BOTH_W * 0.9 && centred + MOTION_W <= right) return { orrery: { x: left, w: centred - COL_GAP - left }, motion: { x: centred, w: MOTION_W } };
    const mw = Math.max(MOTION_MIN, Math.min(MOTION_W, span - COL_GAP - BOTH_W));
    return { orrery: { x: left, w: span - COL_GAP - mw }, motion: { x: right - mw, w: mw } };
  }
  if (span >= DIAL_W * MIN_SCALE) return { orrery: { x: left, w: span }, motion: null };
  return { orrery: null, motion: null };
}

/** Apollo 11's touchdown at Tranquility Base. */
const LANDED = Date.UTC(1969, 6, 20, 20, 17, 40);
const CARDINAL: Record<number, string> = { 0: "N", 45: "NE", 90: "E", 135: "SE", 180: "S", 225: "SW", 270: "W", 315: "NW" };

const span = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000)), d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
  return d > 0 ? `${d}d ${String(hh).padStart(2, "0")}h` : `${hh}h ${String(mm).padStart(2, "0")}m`;
};
const since = (from: number, to: number): string => {
  const a = new Date(from), b = new Date(to);
  let y = b.getUTCFullYear() - a.getUTCFullYear();
  const anniversary = Date.UTC(a.getUTCFullYear() + y, a.getUTCMonth(), a.getUTCDate(), a.getUTCHours(), a.getUTCMinutes());
  if (anniversary > to) y--;
  const last = Date.UTC(a.getUTCFullYear() + y, a.getUTCMonth(), a.getUTCDate(), a.getUTCHours(), a.getUTCMinutes());
  return `${y} years ${Math.floor((to - last) / 86400_000)} days`;
};

/**
 * Behind the pages a panel label keeps this much more air around it than a mark does (CSS pixels, each side), so it
 * never sits in the thin gutter just over a section's rule or under a line of the page and read as part of the page
 * (Pulse ISA F67, wave 9: telemetry text against /styleguide's 02 and 03 headers).
 */
export const LABEL_AIR = 8;

/** Horizon pixels are tested in steps this wide when the line is broken into open runs. */
const RUN_STEP = 4;

/**
 * The stretches of [0, w) where `open(x, width)` holds for every step, as [start, end) pairs: how a line drawn behind
 * the pages is broken around what the page draws.
 */
export function openRuns(w: number, open: (x: number, width: number) => boolean, step: number = RUN_STEP): [number, number][] {
  const runs: [number, number][] = [];
  let start = -1;
  for (let x = 0; x < w; x += step) {
    const wd = Math.min(step, w - x);
    if (open(x, wd)) { if (start < 0) start = x; }
    else if (start >= 0) { runs.push([start, x]); start = -1; }
  }
  if (start >= 0) runs.push([start, w]);
  return runs;
}

export function drawGroundHud(f: HudFrame): void {
  const { ctx, T, w, H, cx, ink, warm, k, mono } = f;
  const narrow = w < 760;
  const fs = narrow ? 10 : 11, line = fs + 5;
  /** whether a mark of the panel (the horizon line, a tick, Earth's or the Sun's place on the scale) may draw here */
  const markFree = f.isFree ?? (() => true);
  // Behind the pages on a phone the page fills the width, so the only open field is the gap between its lines, and a
  // label there reads as stray text in the page (Pulse ISA F67, wave 5 at 390). The labels show there only in the full
  // view; the marks still draw on open field.
  const wordFree = f.labelFree ?? markFree;
  const free: IsFree = !f.isFree ? markFree
    : narrow ? () => false
    : (x, y, bw, bh) => wordFree(x - LABEL_AIR, y - LABEL_AIR, bw + 2 * LABEL_AIR, bh + 2 * LABEL_AIR);
  /** draws a label only where it lands on open field; returns whether it was drawn */
  const text = (s: string, x: number, y: number, a: number, colour: readonly number[] = ink, align: CanvasTextAlign = "left"): boolean => {
    const wd = ctx.measureText(s).width, left = align === "center" ? x - wd / 2 : align === "right" ? x - wd : x;
    if (!free(left, y - fs, wd, fs + 3)) return false;
    ctx.textAlign = align; ctx.fillStyle = rgba(colour, a * k); ctx.fillText(s, x, y);
    return true;
  };
  ctx.save();
  ctx.font = `${fs}px ${mono}`;

  // The horizon as a bearing scale: the view looks along Earth's bearing, about 100° across.
  const fov = narrow ? 70 : 100, ppd = w / fov, az0 = T.earth.az;
  const xOf = (az: number): number => cx + (((az - az0 + 540) % 360) - 180) * ppd;
  const edge = ctx.createLinearGradient(0, 0, w, 0);
  edge.addColorStop(0.02, rgba(ink, 0)); edge.addColorStop(0.5, rgba(ink, 0.5 * k)); edge.addColorStop(0.98, rgba(ink, 0));
  ctx.fillStyle = edge;
  // The horizon line draws in runs, broken wherever the page has text or a panel, so it never strikes through either.
  for (const [x0, x1] of openRuns(w, (x, wd) => markFree(x, H - 1, wd, 3))) ctx.fillRect(x0, Math.round(H), x1 - x0, 1);
  const earthLabel = `EARTH ${T.earth.az.toFixed(1)}° · ${T.earth.alt.toFixed(1)}° up`;
  const dAz = ((T.sun.az - az0 + 540) % 360) - 180, sx = xOf(T.sun.az);
  const sunWord = T.sun.alt > 0 ? `${T.sun.alt.toFixed(1)}° up` : `${(-T.sun.alt).toFixed(1)}° below`;
  const sunLabel = `SUN ${T.sun.az.toFixed(0)}° · ${sunWord}`;
  const wE = ctx.measureText(earthLabel).width, wS = ctx.measureText(sunLabel).width;
  // When the Sun stands near Earth's bearing, both labels share the centre row, side by side.
  const sunNear = Math.abs(sx - cx) < wE / 2 + wS / 2 + 40;
  const total = sunNear ? wE + 24 + wS : wE;
  // bearing numbers stay clear of the label row under the centre
  const clear = total / 2 + 24;
  const minor = new Path2D(), major = new Path2D();
  for (let a = Math.ceil((az0 - fov / 2) / 5) * 5; a <= az0 + fov / 2; a += 5) {
    const x = Math.round(xOf(a)) + 0.5, n = ((a % 360) + 360) % 360, big = n % 15 === 0;
    if (!markFree(x - 1, H, 2, big ? 7 : 4)) continue;
    (big ? major : minor).moveTo(x, H + 1); (big ? major : minor).lineTo(x, H + (big ? 6 : 3));
    if (n % 15 === 0 && Math.abs(x - cx) > clear) text(CARDINAL[n] ?? String(n).padStart(3, "0"), x, H + 16, CARDINAL[n] ? 0.55 : 0.32, ink, "center");
  }
  ctx.strokeStyle = rgba(ink, 0.3 * k); ctx.lineWidth = 1; ctx.stroke(minor);
  ctx.strokeStyle = rgba(ink, 0.5 * k); ctx.stroke(major);

  // Earth's mark on the horizon, straight below it.
  if (markFree(cx - 5, H - 8, 10, 8)) { ctx.strokeStyle = rgba(ink, 0.6 * k); ctx.beginPath(); ctx.moveTo(cx, H - 7); ctx.lineTo(cx - 4, H - 1); ctx.lineTo(cx + 4, H - 1); ctx.closePath(); ctx.stroke(); }
  const labelX = cx - total / 2;
  text(earthLabel, labelX, H + 16, 0.62, ink, "left");
  if (sunNear) text(sunLabel, labelX + wE + 24, H + 16, 0.62, warm, "left");

  // The Sun on the scale if it is in view, otherwise an arrow at the side it lies toward.
  if (Math.abs(dAz) < fov / 2 - 4) {
    if (markFree(sx - 5, H - 9, 10, 10)) {
      ctx.beginPath(); ctx.arc(sx, H - 4, 3.2, 0, Math.PI * 2);
      if (T.sun.alt > 0) { ctx.fillStyle = rgba(warm, 0.85 * k); ctx.fill(); } else { ctx.strokeStyle = rgba(warm, 0.8 * k); ctx.stroke(); }
    }
    if (!sunNear) text(sunLabel, sx, H + 16, 0.6, warm, "center");
  } else {
    const right = dAz > 0;
    text(right ? `SUN ${T.sun.az.toFixed(0)}° · ${sunWord} ▸` : `◂ SUN ${T.sun.az.toFixed(0)}° · ${sunWord}`, right ? w - 28 : 28, H - 8, 0.6, warm, right ? "right" : "left");
  }

  const row0 = H + 36;
  // The site plate, where the flag stood.
  if (!narrow && free(28, row0 - fs - 3, 340, 3 * line + 2)) {
    const x = 28;
    ctx.strokeStyle = rgba(ink, 0.55 * k); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x + 0.5, row0 + 3 * line - 4); ctx.lineTo(x + 0.5, row0 - fs - 2); ctx.lineTo(x + 13, row0 - fs - 2); ctx.lineTo(x + 13, row0 - 3); ctx.lineTo(x + 0.5, row0 - 3); ctx.stroke();
    ctx.fillStyle = rgba(ink, 0.25 * k); ctx.fillRect(x + 1, row0 - fs - 1.5, 5, 4);
    const tx = x + 20;
    text("TRANQUILITY BASE", tx, row0, 0.7);
    text("Apollo 11 landed here 20 Jul 1969, 20:17 UTC", tx, row0 + line, 0.5);
    text(`${since(LANDED, f.date.getTime())} ago · 0.674°N 23.473°E`, tx, row0 + 2 * line, 0.4);
  }

  // An eclipse takes the day-or-night row while it lasts (light.ts): the Sun behind Earth as the site sees
  // it, or the Moon's shadow on Earth's face, with a gauge of how much of the Sun is covered.
  const behind = f.eclipse?.sunBehindEarth ?? 0, shadow = f.eclipse?.shadowOnEarth ?? 0;
  const eclipse = behind >= 0.005 && T.sun.alt > -0.3 ? { share: behind, text: `Sun ${Math.round(behind * 100)}% behind Earth` }
    : shadow >= 0.005 ? { share: shadow, text: `our shadow on Earth · ${Math.round(shadow * 100)}%` } : null;
  // The live figures, right-aligned, each with a small gauge.
  const rx = w - (narrow ? 20 : 28), gx = rx - (narrow ? 210 : 330);
  const rows: [string, string][] = [
    ["EARTH", narrow
      ? `${Math.round(f.T.earth.distKm).toLocaleString("en-US")} km · ${(f.T.earth.distKm / 299792.458).toFixed(2)} s`
      : `${Math.round(f.T.earth.distKm).toLocaleString("en-US")} km · light ${(f.T.earth.distKm / 299792.458).toFixed(2)} s · ${T.earth.angDiam.toFixed(2)}° wide`],
    ["PHASE", phaseText(T.earth.lit, f.waxing)],
    eclipse
      ? ["ECLIPSE", eclipse.text]
      : [f.sun.up ? "DAY" : "NIGHT", `${f.sun.up ? "sunset" : "sunrise"} in ${span(f.sun.next.getTime() - f.date.getTime())}`],
    ["TIME", f.clock(f.date)],
  ];
  // The figures stand as one block or not at all: one row left alone between a page's lines read as the page's own
  // text (Pulse ISA F67, wave 9: a lone TIME row inside /styleguide's Crystal column).
  const block = free(gx, row0 - fs, rx - gx, (rows.length - 1) * line + fs + 3);
  const shown = rows.map(() => block);
  rows.forEach(([label, value], i) => {
    if (!shown[i]) return;
    const y = row0 + i * line;
    text(label, gx, y, 0.45);
    text(value, rx, y, 0.62, i === 2 ? warm : ink, "right");
  });
  // phase disc beside PHASE
  if (shown[1]) {
    const r = 4.5, px = gx + 52, py = row0 + line - fs / 2 + 1, lit = T.earth.lit, s = f.sunSide >= 0 ? 1 : -1;
    ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fillStyle = rgba(ink, 0.12 * k); ctx.fill(); ctx.strokeStyle = rgba(ink, 0.45 * k); ctx.stroke();
    ctx.beginPath(); ctx.arc(px, py, r, -Math.PI / 2, Math.PI / 2, s < 0);
    ctx.ellipse(px, py, r * Math.abs(2 * lit - 1), r, 0, Math.PI / 2, -Math.PI / 2, terminatorAnticlockwise(lit, s));
    ctx.fillStyle = rgba(ink, 0.6 * k); ctx.fill();
  }
  // lunar day or night progress beside DAY/NIGHT, or how much of the Sun an eclipse covers
  if (shown[2] && eclipse) {
    const bx = gx + 62, by = row0 + 2 * line - fs / 2 + 1, bw = narrow ? 34 : 54;
    ctx.fillStyle = rgba(ink, 0.16 * k); ctx.fillRect(bx, by - 1, bw, 2);
    ctx.fillStyle = rgba(warm, 0.7 * k); ctx.fillRect(bx, by - 1, bw * eclipse.share, 2);
  } else if (shown[2]) {
    const total = f.sun.next.getTime() - f.sun.prev.getTime(), done = Math.max(0, Math.min(1, (f.date.getTime() - f.sun.prev.getTime()) / total));
    const bx = gx + 46, by = row0 + 2 * line - fs / 2 + 1, bw = narrow ? 40 : 64;
    ctx.fillStyle = rgba(ink, 0.16 * k); ctx.fillRect(bx, by - 1, bw, 2);
    ctx.fillStyle = rgba(warm, 0.7 * k); ctx.fillRect(bx, by - 1, bw * done, 2);
    ctx.fillRect(bx + bw * done - 0.5, by - 3, 1, 6);
  }
  // The middle of the panel, between the site plate and the figures (panelLayout): the Sun, Earth and Moon from above
  // (HALO-49) and the statusline's cosmos figures (HALO-45). The diagram always has a place; the motion column shows
  // where both fit. On a phone the diagram takes the left side the site plate leaves, in the full view only: behind
  // the pages there the panel shows marks, never a drawing.
  const lay = narrow ? null : panelLayout(w);
  const moving = motionRows(f.motion);
  if (lay?.motion && moving.length && free(lay.motion.x, row0 - fs, lay.motion.w, (moving.length - 1) * line + fs + 3)) {
    const { x: mx, w: mw } = lay.motion;
    moving.forEach(([label, value], i) => {
      const y = row0 + i * line;
      text(label, mx, y, 0.45);
      text(value, mx + mw, y, 0.62, ink, "right");
    });
  }
  const slot = narrow ? { x: 16, w: gx - 12 - 16 } : lay?.orrery;
  if (f.orrery && slot && (!narrow || !f.isFree)) {
    const top = H + 22, box = { x: slot.x, y: top, w: slot.w, h: Math.min(104, f.h - top - 2) };
    if (box.h >= 80 && markFree(box.x, box.y, box.w, box.h)) {
      // the angle between Earth and the Sun as the Moon sees them, and the side the Sun lies on in the scene above
      const e = T.bodies.earth, s = T.bodies.sun;
      const angle = (Math.acos(Math.max(-1, Math.min(1, (e[0] * s[0] + e[1] * s[1] + e[2] * s[2]) / (Math.hypot(...e) * Math.hypot(...s))))) * 180) / Math.PI;
      ctx.font = `${fs - 1}px ${mono}`;
      drawOrrery({ ctx, ink, warm, k, mono, text: (s2, x, y, a, colour = ink, align = "left") => text(s2, x, y, a, colour, align) }, f.orrery, box, fs, sunFromUs(angle, f.sunSide >= 0), T.earth.lit);
      ctx.font = `${fs}px ${mono}`;
    }
  }
  // on a phone the site's name sits under the figures, since the two columns would collide
  if (narrow) text("TRANQUILITY BASE · APOLLO 11 · 1969", rx, row0 + 4 * line, 0.5, ink, "right");
  // (in the full view every label shows; behind the pages a label waits for open field)
  // Only while the instrument is faded away ("See it alone"); /background draws in full with its page still up.
  if (f.detail && document.documentElement.dataset.roomReveal === "on") text("Any key or click returns", rx, row0 + (narrow ? 5 : 4) * line, 0.4, ink, "right");
  ctx.restore();
}
