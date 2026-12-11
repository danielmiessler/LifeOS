// The sky around Earth as the landing site sees it (ThemeISA HALO-43, HALO-44): the Sun, the planets and
// the stars, each in its true direction from Earth. One placement serves them all. The position angle
// around Earth is exact. Inside Earth's real angular radius the distance is at Earth's drawn scale, so an
// eclipse sits where it really is; beyond Earth's limb it is the stereographic distance at the sky's own
// scale, added to Earth's drawn radius, so the much enlarged Earth hides nothing that is not really
// behind it and the constellations keep their shapes away from it.

import { AU_KM, dot, RADII, type AstroLib, type TranquilityView, type V3 } from "./geometry";
import { STAR_NAMES, STARS } from "./stars-data";

export interface SkyBox { cx: number; cy: number; R: number; left: number; top: number; right: number; bottom: number; scale: number }
type View = { d: V3; u: V3; r: V3 };

const D2R = Math.PI / 180;
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const between = (a: V3, b: V3): number => {
  const cx = a[1] * b[2] - a[2] * b[1], cy = a[2] * b[0] - a[0] * b[2], cz = a[0] * b[1] - a[1] * b[0];
  return Math.atan2(Math.hypot(cx, cy, cz), dot(a, b));
};

/** The sky's scale in pixels per radian: from Earth's drawn limb to the far edge of the screen's longer
 * side is about 60° of sky. */
export function skyScale(w: number, h: number, R: number): number {
  return Math.max(80, Math.max(w, h) / 2 - R) / (2 * Math.tan((60 * D2R) / 2));
}

/** Earth's real angular radius from the site, radians. */
export function earthRadiusAngle(T: Pick<TranquilityView, "bodies">): number {
  return Math.asin(RADII.earth / len(sub(T.bodies.earth, T.bodies.site)));
}

/** Where a direction from the site lands on screen: its angle from Earth, position angle (0 = right,
 * counterclockwise), distance from Earth's drawn centre in pixels, and the point. */
export function place(dir: V3, T: Pick<TranquilityView, "bodies">, view: View, box: SkyBox): { sep: number; pa: number; rho: number; x: number; y: number } {
  const toEarth = sub(T.bodies.earth, T.bodies.site), thetaE = earthRadiusAngle(T);
  const sep = between(dir, toEarth), pa = Math.atan2(dot(dir, view.u), dot(dir, view.r));
  const stereo = (a: number): number => 2 * Math.tan(Math.min(a, 179 * D2R) / 2);
  const rho = sep <= thetaE ? (box.R * sep) / thetaE : box.R + box.scale * (stereo(sep) - stereo(thetaE));
  return { sep, pa, rho, x: box.cx + rho * Math.cos(pa), y: box.cy - rho * Math.sin(pa) };
}

const inBox = (p: { x: number; y: number }, b: SkyBox): boolean => p.x >= b.left && p.x <= b.right && p.y >= b.top && p.y <= b.bottom;

/**
 * The Sun's mark: its true place by the rule above, drawn at its true size on Earth's scale while it is
 * near enough to be part of an eclipse and at a visible minimum otherwise. When its place is off the sky
 * box it moves in along the same direction to the box's edge, and `edge` says so. `distKm` is the Sun's
 * distance from the landing site, from the same vector.
 */
export function sunMarker(T: Pick<TranquilityView, "bodies">, view: View, box: SkyBox): { x: number; y: number; edge: boolean; fromEarthDeg: number; pa: number; sunR: number; distKm: number } {
  const { sun: S, site } = T.bodies, toSun = sub(S, site), ls = len(toSun);
  const dir: V3 = [toSun[0] / ls, toSun[1] / ls, toSun[2] / ls];
  const p = place(dir, T, view, box), thetaE = earthRadiusAngle(T), aS = Math.asin(RADII.sun / ls);
  // true size on Earth's scale while touching Earth's disc, easing to a 7 px mark by 2° clear of it
  const trueR = (box.R * aS) / thetaE, ease = Math.max(0, Math.min(1, 1 - (p.sep - thetaE - aS) / (2 * D2R)));
  const sunR = Math.max(7, 7 + (trueR - 7) * ease);
  const out = { fromEarthDeg: p.sep / D2R, pa: p.pa, sunR, distKm: ls * AU_KM };
  if (inBox(p, box)) return { x: p.x, y: p.y, edge: false, ...out };
  const ex = Math.cos(p.pa), ey = -Math.sin(p.pa);
  let t = Infinity;
  if (ex > 1e-9) t = Math.min(t, (box.right - box.cx) / ex); else if (ex < -1e-9) t = Math.min(t, (box.left - box.cx) / ex);
  if (ey > 1e-9) t = Math.min(t, (box.bottom - box.cy) / ey); else if (ey < -1e-9) t = Math.min(t, (box.top - box.cy) / ey);
  t = Math.max(0, Math.min(t, p.rho));
  return { x: box.cx + t * ex, y: box.cy + t * ey, edge: true, ...out };
}

let catalog: { dir: V3; mag: number; name?: string }[] | null = null;
/** The bundled stars as J2000 unit vectors, parsed once. */
function stars(): { dir: V3; mag: number; name?: string }[] {
  if (catalog) return catalog;
  const names = new Map(STAR_NAMES);
  catalog = STARS.split(";").map((s, i) => {
    const [ra, dec, mag] = s.split(",").map(Number), a = ra * D2R, b = dec * D2R;
    return { dir: [Math.cos(b) * Math.cos(a), Math.cos(b) * Math.sin(a), Math.sin(b)] as V3, mag, name: names.get(i) };
  });
  return catalog;
}

export interface SkyPoint { x: number; y: number; mag: number; name?: string; planet?: boolean; sep: number }

export const PLANETS = ["Mercury", "Venus", "Mars", "Jupiter", "Saturn"] as const;

/** The stars and the five bright planets inside the sky box, at their true places for this moment. */
export function skyPoints(A: AstroLib, date: Date, T: Pick<TranquilityView, "bodies" | "fromJ2000">, view: View, box: SkyBox): SkyPoint[] {
  const out: SkyPoint[] = [];
  for (const s of stars()) {
    const p = place(T.fromJ2000(s.dir), T, view, box);
    if (p.sep > earthRadiusAngle(T) && inBox(p, box)) out.push({ x: p.x, y: p.y, mag: s.mag, name: s.name, sep: p.sep });
  }
  const t = A.MakeTime(date), gm = A.GeoMoon(t);
  for (const name of PLANETS) {
    const g = A.GeoVector(name, t, true);
    const fromSite = sub(T.fromJ2000([g.x - gm.x, g.y - gm.y, g.z - gm.z]), T.bodies.site), l = len(fromSite);
    const p = place([fromSite[0] / l, fromSite[1] / l, fromSite[2] / l], T, view, box);
    let mag = 1;
    try { mag = A.Illumination?.(name, t).mag ?? 1; } catch { /* keep the default */ }
    if (p.sep > earthRadiusAngle(T) && inBox(p, box)) out.push({ x: p.x, y: p.y, mag, name, planet: true, sep: p.sep });
  }
  return out;
}
