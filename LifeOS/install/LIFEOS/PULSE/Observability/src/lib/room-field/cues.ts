// A quiet cue around Earth (ThemeISA HALO-38): which way it turns. A thin ring circles Earth's middle like a
// planet's ring; its front half, crossing Earth's face, carries arrowheads the way the face turned toward us is
// moving, and its back half shows only where it passes outside the disc. The direction is read off the same
// Horizons-checked geometry as the drawing, so it can never disagree with it.

import { rgba } from "./engine";
import { type TranquilityView, type V3, dot } from "./geometry";
import { type IsFree } from "./open-field";

const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export interface Cues {
  /** screen direction (x right, y up) the face turned toward us is moving, unit length */
  spin: [number, number];
}

/** The cue for a view basis: north up and east right (northUpView) in the drawing. */
export function earthCues(T: Pick<TranquilityView, "C">, view: { d: V3; u: V3; r: V3 }): Cues {
  const { d, u, r } = view, pole = T.C[2];
  // the point facing us moves along pole × (toward us)
  const v = cross(pole, [-d[0], -d[1], -d[2]]);
  const sx = dot(v, r), sy = dot(v, u), sm = Math.hypot(sx, sy) || 1;
  return { spin: [sx / sm, sy / sm] };
}

export interface CueFrame {
  ctx: CanvasRenderingContext2D;
  cues: Cues;
  cx: number;
  cy: number;
  R: number;
  ink: readonly number[];
  k: number;
  mono: string;
  /** the full view (/background) names the ring; behind the pages it carries no text (HALO-27) */
  labels: boolean;
  /** behind the pages, a stretch of ring draws only where the page shows nothing (HALO-37's open-field read), so it never strikes through text */
  isFree: IsFree;
}

/** how far the ring reaches past Earth's edge, in pixels per pixel of radius, plus a fixed margin; the backdrop's repaint box must cover it */
export const RING_A = 1.2, RING_B = 0.26;
export const CUE_REACH_K = RING_A - 1, CUE_REACH = 14;

export function drawEarthCues(f: CueFrame): void {
  const { ctx, cues, cx, cy, R, ink, k, mono } = f;
  // the ring's axes follow the spin: its long axis along the motion, its front half on the side below the motion
  const ang = Math.atan2(-cues.spin[1], cues.spin[0]); // screen angle of the motion (y down)
  const ca = Math.cos(ang), sa = Math.sin(ang), A = R * RING_A, B = R * RING_B;
  // ring point at parameter t: front half for t in (0, π), running from the left end (t = π) to the right (t = 0)
  const pt = (t: number): [number, number] => {
    const x = A * Math.cos(t), y = B * Math.sin(t);
    return [cx + x * ca - y * sa, cy + x * sa + y * ca];
  };
  const inside = (p: [number, number]): boolean => (p[0] - cx) ** 2 + (p[1] - cy) ** 2 < R * R;
  const STEPS = 96;
  const front = new Path2D(), back = new Path2D();
  for (let i = 0; i < STEPS; i++) {
    const t0 = (i / STEPS) * 2 * Math.PI, t1 = ((i + 1) / STEPS) * 2 * Math.PI, p = pt(t0), q = pt(t1);
    const isFront = Math.sin((t0 + t1) / 2) > 0;
    // the back half is hidden behind Earth
    if (!isFront && (inside(p) || inside(q))) continue;
    if (!f.isFree(Math.min(p[0], q[0]) - 3, Math.min(p[1], q[1]) - 3, Math.abs(q[0] - p[0]) + 6, Math.abs(q[1] - p[1]) + 6)) continue;
    const P = isFront ? front : back;
    P.moveTo(p[0], p[1]); P.lineTo(q[0], q[1]);
  }
  ctx.save();
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  ctx.lineWidth = 1.2; ctx.strokeStyle = rgba(ink, 0.32 * k); ctx.stroke(back);
  ctx.lineWidth = 1.6; ctx.strokeStyle = rgba(ink, 0.7 * k); ctx.stroke(front);
  // arrowheads where the ring moves: three across the front (moving with decreasing t), one on each visible back end
  const head = (t: number, dir: 1 | -1, size: number, alpha: number): void => {
    const p = pt(t);
    if (!f.isFree(p[0] - size - 2, p[1] - size - 2, 2 * size + 4, 2 * size + 4)) return;
    const q = pt(t + dir * 0.02), dx = p[0] - q[0], dy = p[1] - q[1], m = Math.hypot(dx, dy) || 1, ux = dx / m, uy = dy / m;
    ctx.strokeStyle = rgba(ink, alpha * k); ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(p[0] - size * ux - size * 0.62 * uy, p[1] - size * uy + size * 0.62 * ux);
    ctx.lineTo(p[0], p[1]);
    ctx.lineTo(p[0] - size * ux + size * 0.62 * uy, p[1] - size * uy - size * 0.62 * ux);
    ctx.stroke();
  };
  // front: motion runs from t = π toward t = 0, so a head at t points toward smaller t
  for (const t of [Math.PI * 0.72, Math.PI * 0.5, Math.PI * 0.28]) head(t, 1, 8, 0.75);
  // back: motion runs from t = 2π toward π, visible just outside the disc at either end
  for (const t of [Math.PI * 1.06, Math.PI * 1.94]) if (!inside(pt(t))) head(t, 1, 6, 0.4);
  if (f.labels) {
    const p = pt(Math.PI * 0.5);
    ctx.font = `10px ${mono}`; ctx.fillStyle = rgba(ink, 0.6 * k); ctx.textAlign = "center";
    ctx.fillText("ROTATION · WEST TO EAST", p[0], p[1] + 26);
  }
  ctx.restore();
}
