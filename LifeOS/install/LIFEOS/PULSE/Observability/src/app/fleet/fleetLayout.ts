/**
 * Placement for the fleet map (ISC-724, ISC-735). Pure functions: given each machine's hull radius they return where every
 * node sits and the box it occupies, so no two nodes draw over each other and every node stays inside the map, for any
 * number of machines; and the connector segments that join the coordinator to each machine without crossing any name or
 * caption. A node box is the whole node: the skiff orbit and rings round the machine picture, the name and the caption.
 * The coordinator sits in the middle cell of a grid and every other machine takes the nearest free cell. Two modes: "wide"
 * (a wide screen: full nodes with captions) and "narrow" (a phone: three columns of smaller nodes, no captions, no connectors).
 * fleetLayout.test.ts proves the boxes are disjoint and the connectors clear of every label.
 */

export type MapMode = "wide" | "narrow";
export interface Box { x: number; y: number; w: number; h: number }
export interface PlacedNode {
  /** Where the hull centre is drawn, in map units. */
  x: number; y: number;
  box: Box;
}
export interface FleetLayout { W: number; H: number; cols: number; rows: number; mode: MapMode; nodes: PlacedNode[] }

interface Metrics {
  /** Half the width every node reserves. */
  halfW: number;
  hullMin: number; hullMax: number; hullBase: number; hullPerCore: number;
  orbitGap: number; boatR: number;
  nameMaxW: number; nameSizes: readonly number[]; nameBelow: number; nodeBelow: number;
  /** 0 means no caption is drawn. */
  captionMax: number;
  /** Caption type size, and the gap from the name baseline to the caption baseline. */
  captionFs: number; captionBelow: number;
  maxCols: number;
}
const M: Record<MapMode, Metrics> = {
  // Wide nodes are compact, leaving room for more boxes,
  // and the page draws the map at its own size, never stretched to the panel (ISC-911). Type sizes stay on the page ramp (ISC-725).
  wide: { halfW: 84, hullMin: 32, hullMax: 42, hullBase: 26, hullPerCore: 0.35, orbitGap: 23, boatR: 6, nameMaxW: 150, nameSizes: [15, 13, 11], nameBelow: 46, nodeBelow: 68, captionMax: 20, captionFs: 13, captionBelow: 18, maxCols: 99 },
  narrow: { halfW: 62, hullMin: 31, hullMax: 35, hullBase: 30, hullPerCore: 0.2, orbitGap: 22, boatR: 5, nameMaxW: 120, nameSizes: [15, 12], nameBelow: 42, nodeBelow: 48, captionMax: 0, captionFs: 0, captionBelow: 0, maxCols: 3 },
};
const NAME_ADVANCE = 0.58;
const CAPTION_ADVANCE = 0.62;
const MARGIN = 6;
const GAP = 12;
/** The widest a wide map may be drawn, as a multiple of its height, and the narrowest. */
const MAX_ASPECT = 3;
const MIN_ASPECT = 0.6;
const IDEAL_ASPECT = 1.3;
/** Clear space round a label that a connector keeps. */
const LABEL_PAD = 4;
/** A connector piece shorter than this is not drawn. */
const MIN_SEGMENT = 6;

export const halfWidth = (mode: MapMode = "wide"): number => M[mode].halfW;
export const captionMax = (mode: MapMode = "wide"): number => M[mode].captionMax;
/** The caption as drawn: cut to what fits under the node. */
export const captionText = (caption: string, mode: MapMode = "wide"): string => {
  const max = M[mode].captionMax;
  return max === 0 ? "" : caption.length > max ? caption.slice(0, max - 1) + "…" : caption;
};

/** Hull radius from the core count: the machine picture sits inside it, so it is big. */
export const hullRadius = (cores: number | null | undefined, mode: MapMode = "wide"): number => {
  const m = M[mode];
  return Math.max(m.hullMin, Math.min(m.hullMax, m.hullBase + (cores ?? 8) * m.hullPerCore));
};
/** How much of the hull's diameter the drawn machine fills along its longer axis (the picture is the big part). */
export const ART_FILL = 0.88;
/** Half the drawn machine's longer axis. */
export const pictureHalf = (r: number): number => ART_FILL * r;
/** The size box to hand the art so its drawn longer axis is ART_FILL of the hull diameter, given `fit`: the drawn longer axis over the
 *  box, which the page measures from the art itself (a drawing never fills its whole box). */
export const pictureBox = (r: number, fit: number): number => Math.round((2 * pictureHalf(r)) / Math.max(0.2, fit));
/** Radius of the dotted skiff orbit, and of a boat on it. */
export const orbitRadius = (r: number, mode: MapMode = "wide"): number => r + M[mode].orbitGap;
export const boatRadius = (mode: MapMode = "wide"): number => M[mode].boatR;

/** The percentage pill: 24 high, as wide as its text (13 px mono is 7.8 units a character, the 11 px unit and its space 27) and its padding. */
export const PILL_H = 24;
export const pillWidth = (chars: number, hasUnit: boolean): number => 18 + chars * 7.8 + (hasUnit ? 27 : 0);
/** Clear space the pill keeps from the picture. */
export const PILL_GAP = 6;
/** The pill's centre: pushed down the picture's lower right until its box clears the picture's box by PILL_GAP, and kept inside the node. */
export function pillCentre(r: number, pw: number, mode: MapMode = "wide"): { x: number; y: number } {
  const c = pictureHalf(r) + PILL_H / 2 + PILL_GAP;
  return { x: Math.min(c, M[mode].halfW - pw / 2 - 2), y: c };
}

/** Name size and width: the largest size on the mode's type ramp that fits, and a name too long for the smallest is cut. */
export function nameMetrics(name: string, mode: MapMode = "wide"): { text: string; fs: number; w: number } {
  const m = M[mode], smallest = m.nameSizes[m.nameSizes.length - 1]!;
  const maxChars = Math.floor(m.nameMaxW / (smallest * NAME_ADVANCE));
  const text = name.length > maxChars ? name.slice(0, maxChars - 1) + "…" : name;
  const fs = m.nameSizes.find((f) => text.length * f * NAME_ADVANCE <= m.nameMaxW) ?? smallest;
  return { text, fs, w: text.length * fs * NAME_ADVANCE };
}
/** Baselines of the name and the caption below the anchor. */
export const nameY = (r: number, mode: MapMode = "wide"): number => r + M[mode].nameBelow;
export const captionY = (r: number): number => r + M.wide.nameBelow + M.wide.captionBelow;
export const captionFs = (): number => M.wide.captionFs;

/** The name is centred on the anchor, so it reaches half its width each way. */
export const labelHalfExtent = (w: number): number => w / 2;

/** Distance from the anchor to the top and bottom of a node: the skiff orbit and boats above, the label below. */
export const nodeTop = (r: number, mode: MapMode = "wide"): number => orbitRadius(r, mode) + M[mode].boatR;
export const nodeBottom = (r: number, mode: MapMode = "wide"): number => r + M[mode].nodeBelow;

/** The grid for `n` machines: odd columns and rows so the coordinator has a middle cell, the fewest cells that hold everyone,
 *  and in wide mode the shape nearest a gentle landscape. */
function gridFor(n: number, cellW: number, cellH: number, mode: MapMode): { cols: number; rows: number } {
  const maxCols = M[mode].maxCols;
  let best: { cols: number; rows: number; cells: number; skew: number } | null = null;
  for (let cols = 1; cols <= Math.min(maxCols, 2 * n + 1); cols += 2) for (let rows = 1; rows <= 2 * n + 1; rows += 2) {
    const cells = cols * rows;
    if (cells < n) continue;
    const aspect = (cols * cellW) / (rows * cellH);
    if (mode === "wide" && (aspect > MAX_ASPECT || (aspect < MIN_ASPECT && cells > 1))) continue;
    // On a phone every machine past the first row of three is worth a full-width row, so prefer three columns whenever there are two or more.
    if (mode === "narrow" && n > 1 && cols < 3) continue;
    const skew = Math.abs(Math.log(aspect / IDEAL_ASPECT));
    if (!best || cells < best.cells || (cells === best.cells && skew < best.skew)) best = { cols, rows, cells, skew };
  }
  if (!best) throw new Error(`fleet layout: no grid for ${n} machines`);
  return best;
}

/** The cells every machine after the coordinator takes: the nearest to the middle first, listed clockwise from the top so the
 *  machines go round the coordinator in order. */
function slotsFor(count: number, cols: number, rows: number): { col: number; row: number }[] {
  const mc = (cols - 1) / 2, mr = (rows - 1) / 2;
  const all: { col: number; row: number; d: number; ang: number }[] = [];
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    if (col === mc && row === mr) continue;
    const dx = col - mc, dy = row - mr;
    const ang = (Math.atan2(dy, dx) + Math.PI / 2 + 2 * Math.PI) % (2 * Math.PI);
    all.push({ col, row, d: Math.round(Math.hypot(dx, dy) * 1000) / 1000, ang });
  }
  const nearest = all.sort((a, b) => a.d - b.d || a.ang - b.ang).slice(0, count);
  return nearest.sort((a, b) => a.ang - b.ang || a.d - b.d).map(({ col, row }) => ({ col, row }));
}

/** Place `radii.length` machines (the first is the coordinator, in the middle). Each row is as tall as its tallest node, and
 *  the nodes in a row share one anchor line, so no row carries dead space above it. */
export function layoutFleet(radii: number[], mode: MapMode = "wide"): FleetLayout {
  const n = radii.length, m = M[mode];
  const cellW = 2 * m.halfW + GAP;
  if (n === 0) return { W: 2 * MARGIN + cellW, H: 2 * MARGIN, cols: 1, rows: 0, mode, nodes: [] };
  const cellH = Math.max(...radii.map((r) => nodeTop(r, mode) + nodeBottom(r, mode))) + GAP;
  const { cols, rows } = gridFor(n, cellW, cellH, mode);
  const cells = [{ col: (cols - 1) / 2, row: (rows - 1) / 2 }, ...slotsFor(n - 1, cols, rows)];
  const rowTop = new Array<number>(rows).fill(0), rowBottom = new Array<number>(rows).fill(0), used = new Array<boolean>(rows).fill(false);
  cells.forEach((c, i) => { used[c.row] = true; rowTop[c.row] = Math.max(rowTop[c.row]!, nodeTop(radii[i]!, mode)); rowBottom[c.row] = Math.max(rowBottom[c.row]!, nodeBottom(radii[i]!, mode)); });
  const rowY = new Array<number>(rows).fill(0);
  let y = MARGIN;
  for (let r = 0; r < rows; r++) { rowY[r] = y; if (used[r]) y += rowTop[r]! + rowBottom[r]! + GAP; }
  const W = 2 * MARGIN + cols * cellW, H = y - GAP + MARGIN;
  const nodes: PlacedNode[] = radii.map((r, i) => {
    const c = cells[i]!;
    const cx = MARGIN + (c.col + 0.5) * cellW, ay = rowY[c.row]! + rowTop[c.row]!;
    const top = nodeTop(r, mode), bottom = nodeBottom(r, mode);
    return { x: cx, y: ay, box: { x: cx - m.halfW, y: ay - top, w: 2 * m.halfW, h: top + bottom } };
  });
  return { W, H, cols, rows, mode, nodes };
}

export interface LabelSpec { r: number; name: string; caption: string }
export type Segment = [x1: number, y1: number, x2: number, y2: number];

/** The parts of the line from the coordinator to each other machine that are visible: the line is cut where it would cross any
 *  node's name or caption, or run over any node's ring (the rings are opaque). Entry i is the connector to node i + 1. Wide mode only:
 *  on a phone the nodes are too close for connectors and none are drawn. */
export function connectorSegments(l: FleetLayout, labels: LabelSpec[]): Segment[][] {
  if (l.mode === "narrow" || l.nodes.length < 2) return [];
  type Rect = { x0: number; y0: number; x1: number; y1: number };
  const rects: Rect[] = [], discs: { x: number; y: number; r: number }[] = [];
  l.nodes.forEach((nd, i) => {
    const s = labels[i]!, nm = nameMetrics(s.name, "wide"), cap = captionText(s.caption, "wide");
    const ny = nameY(s.r, "wide"), cy = captionY(s.r), nh = nm.w / 2 + LABEL_PAD, cfs = M.wide.captionFs, ch = (cap.length * cfs * CAPTION_ADVANCE) / 2 + LABEL_PAD;
    rects.push({ x0: nd.x - nh, x1: nd.x + nh, y0: nd.y + ny - nm.fs * 0.85 - LABEL_PAD, y1: nd.y + ny + nm.fs * 0.25 + LABEL_PAD });
    if (cap) rects.push({ x0: nd.x - ch, x1: nd.x + ch, y0: nd.y + cy - cfs * 0.85 - LABEL_PAD, y1: nd.y + cy + cfs * 0.25 + LABEL_PAD });
    discs.push({ x: nd.x, y: nd.y, r: s.r + 17 });
  });
  const c = l.nodes[0]!;
  return l.nodes.slice(1).map((nd) => {
    const dx = nd.x - c.x, dy = nd.y - c.y;
    const cut: [number, number][] = [];
    for (const rc of rects) {
      let t0 = 0, t1 = 1;
      for (const [p, d, lo, hi] of [[c.x, dx, rc.x0, rc.x1], [c.y, dy, rc.y0, rc.y1]] as const) {
        if (Math.abs(d) < 1e-9) { if (p < lo || p > hi) { t0 = 1; t1 = 0; } continue; }
        const a = (lo - p) / d, b = (hi - p) / d;
        t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
      }
      if (t0 < t1) cut.push([t0, t1]);
    }
    for (const dc of discs) {
      const fx = c.x - dc.x, fy = c.y - dc.y, a = dx * dx + dy * dy, b = 2 * (fx * dx + fy * dy), k = fx * fx + fy * fy - dc.r * dc.r, disc = b * b - 4 * a * k;
      if (disc <= 0) continue;
      const sq = Math.sqrt(disc);
      cut.push([(-b - sq) / (2 * a), (-b + sq) / (2 * a)]);
    }
    cut.sort((p, q) => p[0] - q[0]);
    const len = Math.hypot(dx, dy), out: Segment[] = [];
    let at = 0;
    const emit = (a: number, b: number) => { if ((b - a) * len >= MIN_SEGMENT) out.push([c.x + dx * a, c.y + dy * a, c.x + dx * b, c.y + dy * b]); };
    for (const [a, b] of cut) { if (a > at) emit(at, Math.min(a, 1)); at = Math.max(at, b); if (at >= 1) break; }
    if (at < 1) emit(at, 1);
    return out;
  });
}
