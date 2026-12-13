// The lit share on the big Earth (ThemeISA HALO-51): how much of Earth is lit as we see it from the Moon, as one
// number at the top of the globe. It is the PHASE figure, the same whole percent the orrery's dial prints.
// One rule places it everywhere: over Earth's north edge when that spot is in view and open; else the first open
// spot down Earth's own centre line, on a plate of the room's ground so it reads over the lines; else along the
// upper edge, nearest the top first. Behind the pages "open" is the page's open field (HALO-37), and the page's
// sticky header is never open, so a header or a page lying over the top of Earth moves the number, never hides it.

import { rgba } from "./engine";
import { type IsFree } from "./open-field";
import { earthLitLabel } from "./orrery";

/** how far along the upper edge the number may slide from the top, in degrees, nearest first */
export const LIT_SLIDE_DEG = [8, 16, 24, 32, 40, 48] as const;
/** air between the number and Earth's outermost mark */
export const LIT_PAD = 6;
/** the plate's margin around the number, across and down */
export const PLATE_X = 6, PLATE_Y = 4;
/** Earth's own rotation ring and its name cross the centre line in a band about the middle (cues.ts): from this share
 *  of the radius above the centre to RING_BELOW of it, plus RING_LABEL px, below. The number never sits in the band. */
export const LIT_DEEPEST = 0.1, RING_BELOW = 0.3, RING_LABEL = 44;
const EDGE = 8;
/** the disc is searched on a grid this fine: rows down, columns out from the centre line */
const ROW = 8, COL = 28;

/** The number's type size for an Earth of radius R. */
export function litLabelSize(R: number): number {
  return Math.max(12, Math.min(22, Math.round(R * 0.05)));
}

export function litFont(fs: number, mono: string): string {
  return `600 ${fs}px ${mono}`;
}

/** How far from Earth's centre any spot's box can reach: the tick's repaint box must cover it. */
export function litReach(rim: number, tw: number, fs: number, air: number): number {
  return rim + LIT_PAD + tw + fs + air;
}

export interface LitFrame {
  cx: number;
  cy: number;
  R: number;
  /** the outermost radius Earth's own marks reach at its top (the pole's tick and N, or the instrument's bearing ring) */
  rim: number;
  fs: number;
  /** the number's width at that size */
  tw: number;
  /** the window's width */
  w: number;
  /** nothing draws above this y (the sticky header's bottom while the page shows, else the window's top) */
  top: number;
  /** nothing draws below this y (the horizon) */
  bottom: number;
  /** whether a box is open field */
  open: IsFree;
  /** the air a word keeps from the page */
  air: number;
}

export interface LitSpot {
  /** the number's centre across */
  x: number;
  /** the number's centre down */
  yc: number;
  where: "above" | "inside" | "beside";
}

/** Where the number goes, or null when no spot is in view and open. */
export function litLabelSpot(f: LitFrame): LitSpot | null {
  const { cx, cy, R, rim, fs, tw, w, top, bottom, open, air } = f;
  const fits = (x: number, yc: number, mx: number, my: number): boolean =>
    x - tw / 2 - mx >= EDGE && x + tw / 2 + mx <= w - EDGE && yc - fs / 2 - my >= Math.max(EDGE, top) && yc + fs / 2 + my <= bottom
    && open(x - tw / 2 - mx - air, yc - fs / 2 - my - air, tw + 2 * (mx + air), fs + 2 * (my + air));
  // over the north edge
  const above = cy - rim - LIT_PAD - fs / 2;
  if (fits(cx, above, 0, 0)) return { x: cx, yc: above, where: "above" };
  // On the disc, on a plate that lies wholly inside it: the highest open spot, and on its row the one nearest the
  // centre line. The page can cover the centre line all the way down (/background's note at a narrow window), so a
  // row is tried across its whole chord. Rows run from `from` to `to`.
  const halfW = tw / 2 + PLATE_X + 3, halfH = fs / 2 + PLATE_Y, Rin = R - 3;
  const onDisc = (from: number, to: number): LitSpot | null => {
    for (let yc = from; yc <= to; yc += ROW) {
      const dy = Math.max(Math.abs(yc - halfH - cy), Math.abs(yc + halfH - cy));
      if (dy >= Rin) continue;
      const reach = Math.sqrt(Rin * Rin - dy * dy) - halfW;
      for (let dx = 0; dx <= reach; dx += COL) for (const side of dx ? [1, -1] : [1]) if (fits(cx + side * dx, yc, PLATE_X, PLATE_Y)) return { x: cx + side * dx, yc, where: "inside" };
    }
    return null;
  };
  const roof = Math.max(cy - Rin, Math.max(EDGE, top)) + halfH, bandTop = cy - R * LIT_DEEPEST, bandBottom = cy + R * RING_BELOW + RING_LABEL;
  // the upper half first, the plate's foot clear of the ring's band
  const upper = halfW < Rin ? onDisc(roof, bandTop - halfH) : null;
  if (upper) return upper;
  // along the upper edge, nearest the top first, the right side before the left
  for (const deg of LIT_SLIDE_DEG) for (const side of [1, -1]) {
    const t = (side * deg * Math.PI) / 180, sx = Math.sin(t), sy = Math.cos(t);
    const D = rim + LIT_PAD + (tw / 2) * Math.abs(sx) + (fs / 2) * sy, x = cx + D * sx, yc = cy - D * sy;
    if (fits(x, yc, 0, 0)) return { x, yc, where: "beside" };
  }
  // the whole upper half covered (a phone, where the page's own card lies over it): on down the disc, below the band
  return halfW < Rin ? onDisc(Math.max(roof, bandBottom + halfH), Math.min(cy + Rin, bottom) - halfH) : null;
}

/** the app's sticky header (AppHeader.tsx), by its own class: a page's inner <header> is not it */
export const HEADER = "header.pulse-app-header";

/** The bottom of the page's sticky header while the page shows; 0 once the reveal has faded the page out. */
export function coveredTop(doc: { documentElement: { dataset: Record<string, string | undefined> }; querySelector(s: string): { getBoundingClientRect(): { bottom: number } } | null }): number {
  if (doc.documentElement.dataset.roomReveal === "on") return 0;
  const bottom = doc.querySelector(HEADER)?.getBoundingClientRect().bottom ?? 0;
  return bottom > 0 ? bottom : 0;
}

export interface LitPaint extends Omit<LitFrame, "fs" | "tw"> {
  ctx: CanvasRenderingContext2D;
  /** Earth's lit fraction as seen from the Moon, 0 to 1 */
  lit: number;
  ink: readonly number[];
  ground: readonly number[];
  k: number;
  mono: string;
}

/**
 * Draws the number at its spot; returns the spot, or null when it had nowhere to go. `placed` is the spot found on
 * the last full paint: a tick between reuses it, so the page is searched once a paint, never once a tick.
 */
export function drawLitLabel(p: LitPaint, placed?: LitSpot | null): LitSpot | null {
  const { ctx, ink, k } = p, text = earthLitLabel(p.lit), fs = litLabelSize(p.R);
  ctx.save();
  ctx.font = litFont(fs, p.mono);
  const tw = ctx.measureText(text).width, spot = placed !== undefined ? placed : litLabelSpot({ ...p, fs, tw });
  if (spot) {
    if (spot.where === "inside") {
      ctx.fillStyle = rgba(p.ground, 0.86);
      ctx.beginPath(); ctx.roundRect(spot.x - tw / 2 - PLATE_X, spot.yc - fs / 2 - PLATE_Y, tw + 2 * PLATE_X, fs + 2 * PLATE_Y, 4); ctx.fill();
      ctx.strokeStyle = rgba(ink, 0.3 * k); ctx.lineWidth = 1; ctx.stroke();
    }
    ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillStyle = rgba(ink, 0.9 * k);
    ctx.fillText(text, spot.x, spot.yc + fs * 0.06);
  }
  ctx.restore();
  return spot;
}
