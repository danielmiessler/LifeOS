// Tranquility geometry: where Earth and the Sun sit in the sky at Tranquility Base at a given
// moment, and how Earth is turned and lit as seen from there. Pure maths over astronomy-engine,
// checked against NASA JPL Horizons in tests/room-field-tranquility.test.ts (ThemeISA HALO-25).

export type V3 = [number, number, number];
interface XYZ { x: number; y: number; z: number }

/** The part of astronomy-engine this uses (public/room-field/astronomy.browser.min.js). */
export interface AstroLib {
  MakeTime(date: Date): unknown;
  RotationAxis(body: string, time: unknown): { ra: number; dec: number; spin: number };
  GeoMoon(time: unknown): XYZ;
  GeoVector(body: string, time: unknown, aberration: boolean): XYZ;
  SiderealTime(time: unknown): number;
  Rotation_EQD_EQJ(time: unknown): unknown;
  RotateVector(rotation: unknown, vector: unknown): XYZ;
  Vector: new (x: number, y: number, z: number, time: unknown) => unknown;
  Body: { Moon: string; Sun: string };
  /** a body's apparent brightness and more; used for the planets' visual magnitude */
  Illumination?(body: string, time: unknown): { mag: number };
}

export interface TranquilityView {
  when: string;
  /** degrees above the local horizon, degrees east of north, apparent width in degrees, lit fraction 0..1 */
  earth: { alt: number; az: number; angDiam: number; lit: number; distKm: number };
  sun: { alt: number; az: number };
  /** the viewer's basis in Moon-fixed axes: d toward Earth, u the local up across the line of sight, r to the right */
  view: { d: V3; u: V3; r: V3 };
  /** Earth-fixed axes (x through 0°N 0°E at sidereal angle 0, z through the north pole) in Moon-fixed axes */
  C: [V3, V3, V3];
  /** Greenwich apparent sidereal time, radians */
  gast: number;
  /** unit vector from Earth toward the Sun */
  sunFromEarth: V3;
  /** unit vector from Earth toward the site */
  toSiteB: V3;
  /** a place on Earth (geodetic degrees) as a unit vector in Moon-fixed axes */
  ef(latDeg: number, lonDeg: number): V3;
  /** a direction from Earth's centre as the geodetic latitude and longitude it points over */
  toEF(direction: V3): { lat: number; lon: number };
  /** where the bodies are, in AU, Moon-fixed axes, from the Moon's centre: for light and shadow (light.ts) */
  bodies: { earth: V3; sun: V3; site: V3 };
  /** a J2000 equatorial vector in Moon-fixed axes: for the stars and planets (sky.ts) */
  fromJ2000(v: V3): V3;
}

/** Where Apollo 11 landed: 0.67408°N 23.47297°E (selenographic). */
export const SITE = { lat: 0.67408, lon: 23.47297 };
export const AU_KM = 149597870.7;
const MOON_RADIUS = 1737.4 / AU_KM;
const EARTH_RADIUS = 6378.1 / AU_KM;
/** radii in AU, for light and shadow (light.ts) */
export const RADII = {
  moon: MOON_RADIUS,
  earth: EARTH_RADIUS,
  sun: 695700 / AU_KM,
  /** Earth as a body that blocks sunlight: its mean radius plus 88 km of lower atmosphere, which is opaque
   *  to sunlight passing at a grazing angle (the same figure astronomy-engine's eclipse search uses) */
  earthShadow: (6371 + 88) / AU_KM,
};
const D2R = Math.PI / 180;
/** (1 - flattening)², which turns a geodetic latitude into a geocentric one */
const GC = Math.pow(1 - 1 / 298.257223563, 2);

export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const unit = (a: V3): V3 => scale(a, 1 / Math.hypot(a[0], a[1], a[2]));
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const rotZ = (v: V3, a: number): V3 => [Math.cos(a) * v[0] + Math.sin(a) * v[1], -Math.sin(a) * v[0] + Math.cos(a) * v[1], v[2]];
const rotX = (v: V3, a: number): V3 => [v[0], Math.cos(a) * v[1] + Math.sin(a) * v[2], -Math.sin(a) * v[1] + Math.cos(a) * v[2]];

export function tranquility(A: AstroLib, date: Date): TranquilityView {
  const t = A.MakeTime(date);
  // The IAU rotation model: the pole's right ascension and declination and the spin angle W.
  const axis = A.RotationAxis(A.Body.Moon, t);
  const ra = axis.ra * 15 * D2R, dec = axis.dec * D2R, W = axis.spin * D2R;
  // J2000 equatorial to Moon-fixed: Rz(W) · Rx(90° - dec) · Rz(90° + ra)
  const toBody = (v: V3): V3 => rotZ(rotX(rotZ(v, Math.PI / 2 + ra), Math.PI / 2 - dec), W);

  const gm = A.GeoMoon(t);
  const moon: V3 = [gm.x, gm.y, gm.z];
  const gs = A.GeoVector(A.Body.Sun, t, true);
  const earthB = toBody(scale(moon, -1));
  const sunB = toBody(sub([gs.x, gs.y, gs.z], moon));

  const la = SITE.lat * D2R, lo = SITE.lon * D2R;
  const up: V3 = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)];
  const east: V3 = [-Math.sin(lo), Math.cos(lo), 0];
  const north = cross(up, east);
  const site = scale(up, MOON_RADIUS);
  const horizon = (v: V3) => {
    const dir = unit(sub(v, site));
    return { alt: Math.asin(dot(dir, up)) / D2R, az: (Math.atan2(dot(dir, east), dot(dir, north)) / D2R + 360) % 360, dir };
  };
  const E = horizon(earthB), S = horizon(sunB);
  const earthDistance = Math.hypot(...sub(earthB, site));
  const angDiam = (2 * Math.asin(EARTH_RADIUS / earthDistance)) / D2R;

  const d = E.dir;
  const u = unit(sub(up, scale(d, dot(up, d))));
  const r = cross(d, u);

  // Earth-fixed to equator-of-date to J2000 to Moon-fixed.
  const gast = A.SiderealTime(t) * 15 * D2R;
  const eqdToEqj = A.Rotation_EQD_EQJ(t);
  const column = (k: number): V3 => {
    const e: V3 = [0, 0, 0];
    e[k] = 1;
    const v = A.RotateVector(eqdToEqj, new A.Vector(e[0], e[1], e[2], t));
    return toBody([v.x, v.y, v.z]);
  };
  const C0 = column(0), C1 = column(1), C2 = column(2);

  const ef = (latDeg: number, lonDeg: number): V3 => {
    const B = Math.atan(GC * Math.tan(latDeg * D2R)), L = lonDeg * D2R + gast;
    const x = Math.cos(B) * Math.cos(L), y = Math.cos(B) * Math.sin(L), z = Math.sin(B);
    return [C0[0] * x + C1[0] * y + C2[0] * z, C0[1] * x + C1[1] * y + C2[1] * z, C0[2] * x + C1[2] * y + C2[2] * z];
  };
  const toEF = (b: V3) => {
    const x = dot(C0, b), y = dot(C1, b), z = dot(C2, b);
    const geocentric = Math.asin(Math.max(-1, Math.min(1, z)));
    const lat = Math.atan(Math.tan(geocentric) / GC) / D2R;
    let lon = (Math.atan2(y, x) - gast) / D2R;
    lon = (((lon % 360) + 540) % 360) - 180;
    return { lat, lon };
  };

  const sunFromEarth = unit(sub(sunB, earthB));
  const toSiteB = unit(sub(site, earthB));
  // Earth's lit fraction from the site: the angle at Earth between the Sun and the site.
  const phase = Math.acos(Math.max(-1, Math.min(1, dot(sunFromEarth, toSiteB))));

  return {
    when: date.toISOString(),
    earth: { alt: E.alt, az: E.az, angDiam, lit: (1 + Math.cos(phase)) / 2, distKm: earthDistance * AU_KM },
    sun: { alt: S.alt, az: S.az },
    view: { d, u, r },
    C: [C0, C1, C2],
    gast, sunFromEarth, toSiteB, ef, toEF,
    bodies: { earth: earthB, sun: sunB, site },
    fromJ2000: toBody,
  };
}

/**
 * The drawing's view of Earth with its north pole straight up (ThemeISA HALO-31): the same line of
 * sight from the site, turned about it so north is up and east is to the right, the way Earth is
 * usually shown. The day and night sides then sit side by side instead of top and bottom.
 */
export function northUpView(T: Pick<TranquilityView, "view" | "C">): { d: V3; u: V3; r: V3 } {
  const d = T.view.d, pole = T.C[2];
  const u = unit(sub(pole, scale(d, dot(pole, d))));
  return { d, u, r: cross(d, u) };
}

/**
 * The Sun's last and next crossing of the horizon at the site around `date`: sunrise or sunset, to
 * within a few seconds. A lunar day and a lunar night each last about 14.8 Earth days.
 */
export function sunCrossings(A: AstroLib, date: Date): { prev: Date; next: Date; up: boolean } {
  const alt = (t: number): number => tranquility(A, new Date(t)).sun.alt;
  const now = date.getTime(), up = alt(now) > 0, STEP = 6 * 3600_000, LIMIT = 20 * 86400_000;
  const edge = (dir: 1 | -1): Date => {
    let a = now, b = now;
    for (let k = 0; k * STEP < LIMIT; k++) { b = a + dir * STEP; if ((alt(b) > 0) !== up) break; a = b; }
    for (let i = 0; i < 14; i++) { const m = (a + b) / 2; if ((alt(m) > 0) === up) a = m; else b = m; }
    return new Date((a + b) / 2);
  };
  return { prev: edge(-1), next: edge(1), up };
}
