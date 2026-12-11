// Open field (ThemeISA HALO-37): behind the pages, the ground panel's labels draw only where the page shows
// nothing of its own. Before a paint the page is read once for everything it draws inside the panel's band:
// the line boxes of its text, its SVG marks (a dial's ring and ticks, a chart's bars, SVG text), its images
// and canvases, any box with a background, shadow or blur (a panel's glass), and the strips of its borders.
// A label then draws only when its own box, with a small gap, touches none of them.
// The first version sampled six points per label through elementFromPoint and read CSS backgrounds only, so
// an SVG dial (no CSS background, no text node of its own) and text falling between the sample points
// counted as open field.

export interface Box { x: number; y: number; w: number; h: number }
export type IsFree = (x: number, y: number, w: number, h: number) => boolean;

/** How far a label keeps from anything of the page's, in CSS pixels. */
export const LABEL_GAP = 6;

/** Whether a label's box clears every mark of the page by at least the gap. */
export function clearOf(marks: readonly Box[], gap: number = LABEL_GAP): IsFree {
  return (x, y, w, h) => !marks.some((m) => x < m.x + m.w + gap && x + w + gap > m.x && y < m.y + m.h + gap && y + h + gap > m.y);
}

/** The computed style an element is read through: the subset of CSSStyleDeclaration this module uses. */
export type MarkStyle = Pick<CSSStyleDeclaration,
  | "display" | "visibility" | "opacity" | "fill" | "stroke"
  | "backgroundColor" | "backgroundImage" | "boxShadow" | "backdropFilter"
  | "borderTopWidth" | "borderRightWidth" | "borderBottomWidth" | "borderLeftWidth"
  | "borderTopColor" | "borderRightColor" | "borderBottomColor" | "borderLeftColor">
  // A border drawn through border-image (Halo's section rule: a transparent border-top with a gradient image) paints
  // though its colour is transparent; read when present.
  & Partial<Pick<CSSStyleDeclaration, "borderImageSource">>;

export interface MarkElement {
  namespaceURI: string | null;
  localName: string;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

const SVG_NS = "http://www.w3.org/2000/svg";
/** SVG elements that paint something themselves; groups and the svg root only hold them. */
const SVG_PAINTED = new Set(["path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "text", "tspan", "textPath", "image", "use", "foreignObject"]);
/** HTML elements that paint their whole box whatever their CSS says. */
const REPLACED = new Set(["img", "video", "canvas", "iframe", "embed", "object", "input", "textarea", "select", "progress", "meter"]);

/** No paint: "none", "transparent", or a colour whose alpha is zero (rgba(r, g, b, 0) or rgb(r g b / 0)); opaque black is paint. */
export const transparent = (c: string | undefined | null): boolean =>
  !c || c === "transparent" || c === "none" || /^rgba?\(\s*[^,]+,[^,]+,[^,]+,\s*0(\.0+)?\s*\)$/.test(c) || /\/\s*0(\.0+)?%?\s*\)$/.test(c);

const hidden = (cs: MarkStyle): boolean => cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse" || parseFloat(cs.opacity) === 0;

/**
 * What an element itself paints on screen, as boxes in CSS pixels: its whole box for an SVG mark, a replaced
 * element or a box with a background, shadow or blur; a strip for each visible border side; nothing for a
 * plain wrapper. Its text is read separately, from its text nodes.
 */
export function elementMarks(el: MarkElement, cs: MarkStyle): Box[] {
  if (hidden(cs)) return [];
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return [];
  const whole: Box = { x: r.left, y: r.top, w: r.width, h: r.height };
  if (el.namespaceURI === SVG_NS) {
    if (!SVG_PAINTED.has(el.localName)) return [];
    // an outline-only ring has fill none and a stroke; a filled bar has a fill; text is filled too
    return transparent(cs.fill) && transparent(cs.stroke) ? [] : [whole];
  }
  if (REPLACED.has(el.localName)) return [whole];
  if (!transparent(cs.backgroundColor) || (cs.backgroundImage && cs.backgroundImage !== "none") || (cs.boxShadow && cs.boxShadow !== "none") || (cs.backdropFilter && cs.backdropFilter !== "none")) return [whole];
  const out: Box[] = [];
  // A side with width paints when its colour does, or when a border image draws over it: Halo's section rule is a
  // transparent border-top under a gradient border image, and reading only the colour left every section rule out of
  // the read, so the panel's labels sat on them (Pulse ISA F67, wave 9 /styleguide 02 and 03 headers).
  const imaged = !!cs.borderImageSource && cs.borderImageSource !== "none";
  const side = (width: string, colour: string): number => (parseFloat(width) > 0 && (imaged || !transparent(colour)) ? parseFloat(width) : 0);
  const t = side(cs.borderTopWidth, cs.borderTopColor), b = side(cs.borderBottomWidth, cs.borderBottomColor);
  const l = side(cs.borderLeftWidth, cs.borderLeftColor), rt = side(cs.borderRightWidth, cs.borderRightColor);
  if (t) out.push({ x: r.left, y: r.top, w: r.width, h: t });
  if (b) out.push({ x: r.left, y: r.top + r.height - b, w: r.width, h: b });
  if (l) out.push({ x: r.left, y: r.top, w: l, h: r.height });
  if (rt) out.push({ x: r.left + r.width - rt, y: r.top, w: rt, h: r.height });
  return out;
}

const meets = (b: Box, top: number, bottom: number, right: number): boolean => b.y < bottom && b.y + b.h > top && b.x < right && b.x + b.w > 0;

/**
 * Everything the page paints between `top` and the bottom of the window, read once. The room's own canvas
 * is left out. A box is read for its style only when it reaches the band, so the walk stays cheap on a
 * long page.
 */
export function pageMarks(top: number, skip?: Element | null): Box[] {
  return pageRead(top, skip).marks;
}

/**
 * The page as read once: every mark it paints, among them the line boxes of its text on their own, and the whole boxes
 * of its sections (`areas`). A Halo section draws only a hairline and its contents, so the empty stretch inside one is
 * open to a mark; but a label or a bright planet there reads as part of the section (Pulse ISA F67, wave 9 round 2:
 * SATURN inside /docs' Start Here), so labels and sky objects keep out of the areas too.
 */
export interface PageRead { marks: Box[]; text: Box[]; areas: Box[] }

/** Elements whose whole box is a page section: Halo's hairline section, or anything marked as one. */
export const AREA_SELECTOR = ".halo-section, [data-room-area]";

/** Everything the page paints between `top` and the bottom of the window, with its text lines kept apart too. */
export function pageRead(top: number, skip?: Element | null): PageRead {
  const bottom = window.innerHeight, right = window.innerWidth;
  const marks: Box[] = [];
  const text: Box[] = [];
  const areas: Box[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n === skip ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 3) {
      if (!n.textContent || !n.textContent.trim()) continue;
      range.selectNodeContents(n);
      const lines = Array.from(range.getClientRects()).map((q) => ({ x: q.left, y: q.top, w: q.width, h: q.height })).filter((q) => q.w > 0 && meets(q, top, bottom, right));
      if (!lines.length) continue;
      const parent = n.parentElement;
      if (parent && hidden(getComputedStyle(parent))) continue;
      marks.push(...lines);
      text.push(...lines);
      continue;
    }
    const el = n as Element;
    const r = el.getBoundingClientRect();
    if (!meets({ x: r.left, y: r.top, w: r.width, h: r.height }, top, bottom, right)) continue;
    if (el.matches?.(AREA_SELECTOR)) areas.push({ x: r.left, y: r.top, w: r.width, h: r.height });
    for (const m of elementMarks(el, getComputedStyle(el))) if (meets(m, top, bottom, right)) marks.push(m);
  }
  range.detach();
  return { marks, text, areas };
}

/** The live check behind the pages: the page read once from `top` down, each label tested against it. */
export function openField(top: number): IsFree {
  return readField(top).free;
}

/**
 * The open-field checks and the page's text lines, from one read of the page: `free` for a mark (a line, a tick),
 * `label` for words and sky objects, which keep out of the page's sections as well as off its marks.
 */
export function readField(top: number): { free: IsFree; label: IsFree; text: Box[] } {
  const { marks, text, areas } = pageRead(top, document.querySelector("canvas.room-field"));
  return { free: clearOf(marks), label: clearOf([...marks, ...areas]), text };
}

/**
 * How far past its box a cleared line of text fades back into the backdrop, in CSS pixels: the clearing is feathered, so
 * at 390, where the page's lines sit over Earth, it reads as a soft shade and not a hard-edged dark slab behind each
 * heading (Pulse ISA F67, wave 9).
 */
export const KNOCKOUT_FEATHER = 10;

/** How far the backdrop is cleared around a line of page text, in CSS pixels: a little air past the glyphs. */
export const KNOCKOUT_PAD = { x: 5, y: 2 } as const;

/**
 * Above the horizon, clear the backdrop under every line of page text so the Earth, rotation ring and stars
 * cannot run through the words (Pulse ISA F67, wave 5). Below the horizon, the panel's marks stay in open field (hud.ts).
 * The boxes, in CSS pixels, clipped to the area above `horizon`; nothing when there is no text.
 */
export function knockoutBoxes(text: readonly Box[], horizon: number): Box[] {
  const out: Box[] = [];
  for (const t of text) {
    const y0 = t.y - KNOCKOUT_PAD.y, y1 = Math.min(horizon, t.y + t.h + KNOCKOUT_PAD.y);
    if (y1 <= y0 || t.w <= 0) continue;
    out.push({ x: t.x - KNOCKOUT_PAD.x, y: y0, w: t.w + 2 * KNOCKOUT_PAD.x, h: y1 - y0 });
  }
  return out;
}
