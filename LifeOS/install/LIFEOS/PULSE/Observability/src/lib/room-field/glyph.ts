// The header's Earth button drawn as Earth is right now (ThemeISA HALO-40): the same view as the backdrop,
// from Tranquility Base with north up, so the icon's lit side and phase match the big Earth behind the page.
// Pure maths over geometry.ts; the header loads it only after the backdrop has loaded astronomy-engine.

import { dot, northUpView, tranquility, type AstroLib } from "./geometry";
import { earthLitLabel } from "./orrery";

export interface EarthGlyph {
  /** lit fraction of Earth's face, 0..1 */
  lit: number;
  /** true while the lit part is growing */
  waxing: boolean;
  /** where the Sun lies across the face, degrees counterclockwise from the right (y up) */
  angleDeg: number;
  /** half-width of the terminator's ellipse, as a share of Earth's radius */
  rx: number;
  /** more than half lit: the terminator bulges away from the Sun */
  gibbous: boolean;
}

export function earthGlyph(A: AstroLib, date: Date): EarthGlyph {
  const T = tranquility(A, date);
  const { d, u, r } = northUpView(T);
  const s = T.sunFromEarth;
  // The Sun's direction in the drawing: right, up, and toward the viewer (d points from the site to Earth).
  const sx = dot(s, r), sy = dot(s, u), sz = -dot(s, d);
  const next = tranquility(A, new Date(date.getTime() + 3600_000)).earth.lit;
  return {
    lit: T.earth.lit,
    waxing: next > T.earth.lit,
    angleDeg: (Math.atan2(sy, sx) * 180) / Math.PI,
    rx: Math.min(1, Math.abs(sz)),
    gibbous: sz > 0,
  };
}

/**
 * The lit part of a disc of radius R centred on 0,0, with the Sun to the right (+x) in SVG coordinates:
 * the sunward half of the rim, then the terminator back to the top. Rotate it by -angleDeg to place it.
 */
export function litPath(g: Pick<EarthGlyph, "rx" | "gibbous">, R = 1): string {
  const rx = (Math.max(0, Math.min(1, g.rx)) * R).toFixed(3);
  return `M 0 ${-R} A ${R} ${R} 0 0 1 0 ${R} A ${rx} ${R} 0 0 ${g.gibbous ? 1 : 0} 0 ${-R} Z`;
}

/** "Earth from the Moon: 37% lit, waxing" */
export function glyphTitle(g: EarthGlyph): string {
  return `Earth from the Moon right now: ${earthLitLabel(g.lit)} lit, ${g.waxing ? "waxing" : "waning"}`;
}
