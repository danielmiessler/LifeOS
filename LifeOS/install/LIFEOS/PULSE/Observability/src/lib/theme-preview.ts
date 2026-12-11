// Helpers for the theme gallery (ThemeISA HALO-19, under Pulse ISA ISC-581): live preview that is never
// stored, and arrow-key movement across a grid of cards whose rows the browser lays out.
import { THEME_EVENT, type Mode } from "./themes";

/** What <html> carried before a preview began, so leaving without a pick puts back exactly that. */
export type RootSnapshot = { theme: string | undefined; mode: string | undefined; dark: boolean; colorScheme: string };

export function snapshotRoot(): RootSnapshot {
  const el = document.documentElement;
  return { theme: el.dataset.theme, mode: el.dataset.mode, dark: el.classList.contains("dark"), colorScheme: el.style.colorScheme };
}

let eventTimer: ReturnType<typeof setTimeout> | null = null;

/** Canvas views redraw on THEME_EVENT. A pointer sweeping across the gallery would make them redraw
 *  for every card it crosses, so the event waits until the preview has held for a moment; the CSS
 *  tokens switch at once either way. */
function announce(theme: string | undefined, mode: string | undefined): void {
  if (eventTimer) clearTimeout(eventTimer);
  eventTimer = setTimeout(() => {
    eventTimer = null;
    window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { theme, mode } }));
  }, 140);
}

/** Shows a theme on the whole page without storing it. Browser only. */
export function previewChoice(theme: string, mode: Mode): void {
  const el = document.documentElement;
  if (el.dataset.theme === theme && el.dataset.mode === mode) return;
  el.dataset.theme = theme;
  el.dataset.mode = mode;
  el.classList.toggle("dark", mode === "dark");
  el.style.colorScheme = mode;
  announce(theme, mode);
}

/** Puts <html> back to a snapshot taken before previewing. Browser only. */
export function restoreRoot(s: RootSnapshot): void {
  const el = document.documentElement;
  const same = el.dataset.theme === s.theme && el.dataset.mode === s.mode && el.classList.contains("dark") === s.dark && el.style.colorScheme === s.colorScheme;
  if (same) return;
  if (s.theme === undefined) delete el.dataset.theme; else el.dataset.theme = s.theme;
  if (s.mode === undefined) delete el.dataset.mode; else el.dataset.mode = s.mode;
  el.classList.toggle("dark", s.dark);
  el.style.colorScheme = s.colorScheme;
  announce(s.theme, s.mode);
}

/** Drops a pending redraw announcement, for when a real pick (which announces itself) replaces the preview. */
export function cancelPreviewAnnouncement(): void {
  if (eventTimer) clearTimeout(eventTimer);
  eventTimer = null;
}

/**
 * Columns for one gallery group, so no card sits alone on a short last row: the fewest rows that fit within
 * the columns there is room for, then the fewest columns that still fill those rows (9 cards in room for 4
 * become 3 by 3; 8 stay 4 by 2).
 */
export function balancedColumns(count: number, maxCols: number): number {
  const room = Math.max(1, Math.floor(maxCols));
  if (count <= 0) return room;
  const rows = Math.ceil(count / room);
  return Math.ceil(count / rows);
}

/** How many columns each card on a short last row spans, so that row fills edge to edge when it divides evenly (else 1). */
export function lastRowSpan(count: number, cols: number): number {
  const rest = count % cols;
  return rest > 0 && cols % rest === 0 ? cols / rest : 1;
}

export type Box = { x: number; y: number; w: number; h: number };
export type Step = "left" | "right" | "up" | "down" | "home" | "end";

/**
 * The card an arrow key lands on. Left and right walk the reading order; up and down move to the
 * nearest row above or below (across group headings too) and take the card closest in x.
 */
export function stepInGrid(boxes: readonly Box[], from: number, step: Step): number {
  const n = boxes.length;
  if (n === 0) return -1;
  const at = Math.min(Math.max(from, 0), n - 1);
  if (step === "home") return 0;
  if (step === "end") return n - 1;
  if (step === "left") return Math.max(0, at - 1);
  if (step === "right") return Math.min(n - 1, at + 1);
  const cur = boxes[at]!;
  const cy = cur.y + cur.h / 2;
  const cx = cur.x + cur.w / 2;
  const down = step === "down";
  const others = boxes
    .map((b, i) => ({ i, cy: b.y + b.h / 2, cx: b.x + b.w / 2 }))
    .filter((b) => (down ? b.cy > cy + cur.h / 2 : b.cy < cy - cur.h / 2));
  if (others.length === 0) return at;
  const rowY = down ? Math.min(...others.map((b) => b.cy)) : Math.max(...others.map((b) => b.cy));
  const row = others.filter((b) => Math.abs(b.cy - rowY) < cur.h / 2);
  row.sort((a, b) => Math.abs(a.cx - cx) - Math.abs(b.cx - cx) || a.i - b.i);
  return row[0]!.i;
}
