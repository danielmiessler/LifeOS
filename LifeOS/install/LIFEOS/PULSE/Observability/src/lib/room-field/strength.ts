// The viewer's own backdrop settings, from the theme picker (ThemeISA HALO-29, HALO-30).
// Strength: how much of the backdrop shows. A theme gives a default (--room-field-strength in
// globals.css); a stored value overrides it on this browser. It is set on <body>, never on <html>, so
// a theme preview's snapshot of the root leaves it alone.
// Size: how large Earth is drawn, from a quarter of the page's width to larger than the whole page.

export const BACKDROP_KEY = "pulse-backdrop";
const VAR = "--room-field-strength";

/** A stored value as a strength from 0 to 1, or null when there is none or it is not a number in range. */
export function parseBackdrop(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

export function readBackdrop(): number | null {
  try { return parseBackdrop(localStorage.getItem(BACKDROP_KEY)); } catch { return null; }
}

/** The theme's own strength for the mode showing now. */
export function themeBackdrop(): number {
  const n = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(VAR));
  return Number.isFinite(n) ? n : 0.5;
}

/** Show the backdrop at this strength; null goes back to the theme's default. */
export function applyBackdrop(strength: number | null): void {
  if (strength === null) document.body.style.removeProperty(VAR);
  else document.body.style.setProperty(VAR, String(strength));
}

export function saveBackdrop(strength: number | null): void {
  try {
    if (strength === null) localStorage.removeItem(BACKDROP_KEY);
    else localStorage.setItem(BACKDROP_KEY, String(strength));
  } catch { /* private window: the setting lasts this page */ }
}

export const BACKDROP_SIZE_KEY = "pulse-backdrop-size";
/** Fired on window when the size setting changes, so the canvas lays the scene out again. */
export const BACKDROP_SIZE_EVENT = "pulse:room:size";
/** Where the size slider rests by default: Earth about four fifths of a desktop window's height across. */
export const DEFAULT_BACKDROP_SIZE = 0.45;

export function readBackdropSize(): number {
  try { return parseBackdrop(localStorage.getItem(BACKDROP_SIZE_KEY)) ?? DEFAULT_BACKDROP_SIZE; } catch { return DEFAULT_BACKDROP_SIZE; }
}

/** Remember the size (null: the default) and tell the canvas. */
export function saveBackdropSize(size: number | null): void {
  try {
    if (size === null) localStorage.removeItem(BACKDROP_SIZE_KEY);
    else localStorage.setItem(BACKDROP_SIZE_KEY, String(size));
  } catch { /* private window: the setting lasts this page */ }
  window.dispatchEvent(new CustomEvent(BACKDROP_SIZE_EVENT));
}

/**
 * Earth's diameter in CSS pixels for a size setting from 0 to 1. At 0 it is a quarter of the page's
 * width; at 1 it is a quarter larger than the page's longer side, so it runs past every edge. Each step
 * of the slider grows it by the same proportion.
 */
export function earthDiameter(size: number, w: number, h: number): number {
  const smallest = w * 0.25, largest = Math.max(w, h) * 1.25;
  return smallest * Math.pow(largest / smallest, Math.max(0, Math.min(1, size)));
}

export const BACKDROP_STYLE_KEY = "pulse-backdrop-style";

/** The stored Earth style's id, or null for the default; the caller checks it is a known style. */
export function readBackdropStyleRaw(): string | null {
  try { return localStorage.getItem(BACKDROP_STYLE_KEY); } catch { return null; }
}
