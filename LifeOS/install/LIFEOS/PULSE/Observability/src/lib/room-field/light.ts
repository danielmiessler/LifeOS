// Light and shadow for the backdrop (ThemeISA HALO-41): one model for every case. A point receives the
// share of the Sun's disc it can see, with the Moon, Earth and the local horizon as the things that can
// cover it. Eclipses of every kind (total, annular, partial, the Moon's shadow crossing Earth, Earth
// covering the Sun as seen from the Moon) and a sunrise taking its hour fall out of that one question;
// nothing here knows the word eclipse. Checked against astronomy-engine's own eclipse predictions in
// tests/room-field-light.test.ts.
//
// Limits, said once: the Sun is a uniform disc (no limb darkening), Earth and the Moon are spheres, the
// horizon is a flat plane, and Earth's atmosphere blocks direct light as an 88 km shell. The light it bends
// into its shadow (the red ring and the coppery ground of a lunar eclipse) is atmosphereRing below: a simple
// refraction model, not a radiative-transfer one.

import { RADII, dot, type TranquilityView, type V3 } from "./geometry";

/** The share of a disc of angular radius a left uncovered by a disc of angular radius b, centres c apart. */
export function discVisible(a: number, b: number, c: number): number {
  if (c >= a + b) return 1;
  if (c <= Math.abs(a - b)) return b >= a ? 0 : 1 - (b * b) / (a * a);
  const ca = Math.max(-1, Math.min(1, (c * c + a * a - b * b) / (2 * c * a)));
  const cb = Math.max(-1, Math.min(1, (c * c + b * b - a * a) / (2 * c * b)));
  const overlap = a * a * Math.acos(ca) + b * b * Math.acos(cb) - 0.5 * Math.sqrt(Math.max(0, (-c + a + b) * (c + a - b) * (c - a + b) * (c + a + b)));
  return Math.max(0, Math.min(1, 1 - overlap / (Math.PI * a * a)));
}

/** The share of a disc of angular radius a still above a flat horizon when its centre stands h above it. */
export function aboveHorizon(a: number, h: number): number {
  if (h >= a) return 1;
  if (h <= -a) return 0;
  const d = Math.abs(h), seg = (a * a * Math.acos(d / a) - d * Math.sqrt(a * a - d * d)) / (Math.PI * a * a);
  return h >= 0 ? 1 - seg : seg;
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
/** the angle between two directions, accurate at the small angles eclipses live at */
function between(a: V3, b: V3): number {
  const cx = a[1] * b[2] - a[2] * b[1], cy = a[2] * b[0] - a[0] * b[2], cz = a[0] * b[1] - a[1] * b[0];
  return Math.atan2(Math.hypot(cx, cy, cz), dot(a, b));
}

/** How much of the Sun a point at P sees past one round body of radius rad centred at B (all in AU). */
export function sunPast(P: V3, sun: V3, B: V3, rad: number): number {
  const toSun = sub(sun, P), toBody = sub(B, P);
  return discVisible(Math.asin(RADII.sun / len(toSun)), Math.asin(Math.min(1, rad / len(toBody))), between(toSun, toBody));
}

/**
 * The Moon's shadow on Earth: for a point on Earth's surface, given as a unit vector from Earth's centre in
 * the backdrop's Moon-fixed axes, the share of the Sun it sees past the Moon. Null when no point on Earth
 * can have any of the Sun covered at this moment (a bound, not a guess: the Moon's widest possible offset
 * across Earth's face is added before deciding), so the usual frame pays nothing.
 */
export function moonShadow(T: Pick<TranquilityView, "bodies">): ((n: V3) => number) | null {
  const { earth: E, sun: S } = T.bodies, moon: V3 = [0, 0, 0];
  const dE = len(E), toSun = sub(S, E), toMoon = sub(moon, E);
  const sep = between(toSun, toMoon);
  const sunR = Math.asin(RADII.sun / (len(toSun) - RADII.earth));
  const moonR = Math.asin(RADII.moon / (dE - RADII.earth));
  const parallax = Math.asin(RADII.earth / (dE - RADII.earth));
  if (sep > sunR + moonR + parallax + 1e-4) return null;
  return (n: V3): number => sunPast([E[0] + RADII.earth * n[0], E[1] + RADII.earth * n[1], E[2] + RADII.earth * n[2]], S, moon, RADII.moon);
}

/** The deepest the Moon's shadow reaches on Earth's face toward the site: 0 none, 1 a total eclipse somewhere on it. */
export function shadowOnFace(shade: ((n: V3) => number) | null, view: { d: V3; u: V3; r: V3 }): number {
  if (!shade) return 0;
  const { d, u, r } = view;
  const at = (x: number, y: number): number => {
    const rr = x * x + y * y;
    if (rr > 1) return 1;
    const z = Math.sqrt(1 - rr);
    return shade([x * r[0] + y * u[0] - z * d[0], x * r[1] + y * u[1] - z * d[1], x * r[2] + y * u[2] - z * d[2]]);
  };
  // a coarse sweep of the face, then two finer sweeps around its darkest point (the umbra is a few hundred km)
  let best = { x: 0, y: 0, v: 1 }, step = 1 / 12;
  for (let i = -12; i <= 12; i++) for (let j = -12; j <= 12; j++) { const v = at(i * step, j * step); if (v < best.v) best = { x: i * step, y: j * step, v }; }
  for (let pass = 0; pass < 2 && best.v < 1; pass++) {
    const c = best, s = step / 6;
    for (let i = -8; i <= 8; i++) for (let j = -8; j <= 8; j++) { const v = at(c.x + i * s, c.y + j * s); if (v < best.v) best = { x: c.x + i * s, y: c.y + j * s, v }; }
    step = s;
  }
  return 1 - best.v;
}

/** The largest bend Earth's air gives a ray that grazes it: twice the 35.4' refraction at the horizon. */
export const MAX_BEND = (2 * 35.4 / 60) * (Math.PI / 180);

/**
 * Sunlight Earth's atmosphere bends toward the site, as a ring around Earth's limb: brightness at each of
 * `n` directions around the limb (0 = right, counterclockwise, matching the drawing's north-up view), and
 * the ring's mean. A ray from a point of the Sun's disc reaches the site past the limb at a direction when
 * the bend it needs (Earth's angular radius less that point's offset toward the direction) lies between 0
 * and MAX_BEND; deeper rays bend more and pass through more air, so they are dimmer and redder. Bends up to about 1.2°, so a Sun more than that past Earth's edge lights no ring. Zero
 * unless the Sun is at least partly behind Earth.
 */
export function atmosphereRing(T: Pick<TranquilityView, "bodies">, view: { d: V3; u: V3; r: V3 }, n = 72): { ring: Float32Array; mean: number } {
  const { earth: E, sun: S, site } = T.bodies, ring = new Float32Array(n);
  const toSun = sub(S, site), toEarth = sub(E, site), ls = len(toSun);
  const dirSun: V3 = [toSun[0] / ls, toSun[1] / ls, toSun[2] / ls];
  if (dot(dirSun, view.d) <= 0) return { ring, mean: 0 };
  const thetaE = Math.asin(RADII.earth / len(toEarth)), a = Math.asin(RADII.sun / ls);
  const sx = dot(dirSun, view.r), sy = dot(dirSun, view.u);
  if (Math.hypot(sx, sy) > thetaE + a) return { ring, mean: 0 };
  const STEPS = 24, dt = (2 * a) / STEPS, norm = (Math.PI * a) / 2;
  let total = 0;
  for (let k = 0; k < n; k++) {
    const phi = (2 * Math.PI * k) / n, ex = Math.cos(phi), ey = Math.sin(phi);
    const bendCentre = thetaE - (sx * ex + sy * ey);
    let sum = 0;
    for (let i = 0; i < STEPS; i++) {
      const t = -a + (i + 0.5) * dt, bend = bendCentre - t;
      if (bend <= 0 || bend > MAX_BEND) continue;
      const q = bend / MAX_BEND;
      sum += Math.sqrt(Math.max(0, 1 - (t / a) * (t / a))) * Math.exp(-3 * q * q) * dt;
    }
    ring[k] = Math.min(1, sum / norm);
    total += ring[k];
  }
  return { ring, mean: total / n };
}

/** The Sun as the site sees it: the share of its disc not behind Earth, the share above the horizon, and both together. */
export function siteSun(T: Pick<TranquilityView, "bodies" | "sun">): { pastEarth: number; aboveHorizon: number; light: number } {
  const { earth: E, sun: S, site } = T.bodies;
  const pastEarth = sunPast(site, S, E, RADII.earthShadow);
  const a = Math.asin(RADII.sun / len(sub(S, site)));
  const up = aboveHorizon(a, (T.sun.alt * Math.PI) / 180);
  return { pastEarth, aboveHorizon: up, light: pastEarth * up };
}
