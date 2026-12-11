// The room field: one fixed canvas behind every page that draws the room's floor (ThemeISA HALO-25).
// It is cheap on purpose: a design says how often it redraws, nothing is drawn while the tab is
// hidden, reduced motion gets one still frame, and the canvas never exceeds twice the CSS pixels.

export type RGB = [number, number, number];

export interface Palette {
  light: boolean;
  /** the room's light (--glow) */
  line: RGB;
  /** the warm series colour, for sunlight and city lights */
  warm: RGB;
  /** the room's ground (--abyss) */
  ground: RGB;
  /** light themes draw a little stronger so a line survives on paper */
  k: number;
  /** the number face */
  mono: string;
}

export interface FieldBase {
  cv: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  dpr: number;
  pal: Palette;
  /** false: the quiet backdrop behind the instrument. true: the room shown by itself, drawn in full. */
  detail: boolean;
}

export interface FieldCtx<S> extends FieldBase {
  state: S;
}

export interface FieldDesign<S> {
  label: string;
  /** milliseconds between redraws; 0 draws once */
  everyMs: number;
  setup(c: FieldBase): S;
  draw(c: FieldCtx<S>, now: Date): void;
  /** Forget anything cached, so the next draw paints everything again. */
  invalidate?(c: FieldCtx<S>): void;
}

export interface FieldStats {
  label: string;
  frames: number;
  lastDrawMs: number;
  /** script time spent drawing, averaged over the last minute */
  scriptMsPerSec: number;
  canvasPx: number;
  paused: boolean;
  reducedMotion: boolean;
}

export interface FieldHandle {
  stats(): FieldStats;
  /** Draw the field as it would look at this moment; null returns to the live clock. */
  redrawAt(when: Date | null): void;
  /** Switch between the quiet backdrop and the full drawing. */
  setDetail(on: boolean): void;
  /** Lay the scene out again and redraw, after a setting the design reads has changed. */
  relayout(): void;
  /** Redraw everything once, after the page under the canvas has changed (a scroll, new content). */
  repaint(): void;
  stop(): void;
}

/** The canvas never holds more pixels than this, whatever the window and screen density. */
const MAX_CANVAS_PX = 4_000_000;

/** A small seeded generator, so the stars and dust land in the same place on every load. */
export function rng(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const rgba = (c: readonly number[], a: number): string => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;

/** The horizon's y in CSS pixels, read from the same --ht-horizon the room's CSS uses. */
export function horizonY(h: number): number {
  const v = getComputedStyle(document.documentElement).getPropertyValue("--ht-horizon").trim();
  const n = parseFloat(v);
  if (v.endsWith("px") && n > 0) return n;
  if (v.endsWith("vh") || v.endsWith("%")) return (h * n) / 100;
  return Math.round(Math.min(h * 0.88, h - 128));
}

function readPalette(probe: CanvasRenderingContext2D): Palette {
  const cs = getComputedStyle(document.documentElement);
  const colour = (name: string, fallback: RGB): RGB => {
    const raw = cs.getPropertyValue(name).trim();
    if (!raw) return fallback;
    probe.fillStyle = "black";
    probe.fillStyle = raw;
    const s = String(probe.fillStyle);
    if (s[0] === "#") return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
    const m = s.match(/[\d.]+/g);
    return m ? [Number(m[0]), Number(m[1]), Number(m[2])] : fallback;
  };
  const light = document.documentElement.dataset.mode === "light";
  return {
    light,
    line: colour("--glow", [170, 196, 255]),
    warm: colour("--series-4", [255, 199, 90]),
    ground: colour("--abyss", light ? [244, 247, 253] : [3, 6, 18]),
    k: light ? 1.35 : 1,
    mono: cs.getPropertyValue("--mono").trim() || "ui-monospace, monospace",
  };
}

export function mountField<S>(design: FieldDesign<S>): FieldHandle {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const probe = document.createElement("canvas").getContext("2d")!;
  const cv = document.createElement("canvas");
  cv.className = "room-field";
  cv.setAttribute("aria-hidden", "true");
  // Its strength and fades are CSS (globals.css, .room-field), so a theme sets how quiet the backdrop is.
  Object.assign(cv.style, { position: "fixed", inset: "0", width: "100%", height: "100%", zIndex: "-1", pointerEvents: "none" });
  document.body.appendChild(cv);
  const ctx = cv.getContext("2d", { alpha: true })!;

  let c: FieldCtx<S>;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let raf: number | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  let dead = false;
  let frames = 0;
  let lastDrawMs = 0;
  let pinned: Date | null = null;
  let detail = false;
  let recent: [number, number][] = [];

  function size(): void {
    const w = window.innerWidth, h = window.innerHeight;
    // Drawing cost follows the pixel count, so a large window draws at a lower density.
    const dpr = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PX / (w * h)));
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const base: FieldBase = { cv, ctx, w, h, dpr, pal: readPalette(probe), detail };
    c = { ...base, state: design.setup(base) };
  }

  function frame(): void {
    raf = null;
    if (dead || document.hidden) return;
    const t0 = performance.now();
    design.draw(c, pinned ?? new Date());
    lastDrawMs = performance.now() - t0;
    frames++;
    recent.push([t0, lastDrawMs]);
    if (frames === 1) cv.dataset.on = "";
    schedule();
  }

  function schedule(): void {
    if (dead || !design.everyMs || reduced.matches || document.hidden) return;
    timer = setTimeout(() => { timer = null; raf = requestAnimationFrame(frame); }, design.everyMs);
  }

  function kick(): void {
    if (timer) { clearTimeout(timer); timer = null; }
    if (raf) { cancelAnimationFrame(raf); raf = null; }
    if (!document.hidden) frame();
  }

  const onVisibility = (): void => {
    if (document.hidden) { if (timer) { clearTimeout(timer); timer = null; } }
    else kick();
  };
  const onResize = (): void => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { size(); kick(); }, 150);
  };
  // A theme or mode change re-reads the colours and redraws once.
  const themeWatch = new MutationObserver(() => { c.pal = readPalette(probe); kick(); });
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-mode", "class", "style"] });
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("resize", onResize);
  reduced.addEventListener("change", kick);

  size();
  kick();

  return {
    stats() {
      const now = performance.now();
      recent = recent.filter((x) => now - x[0] < 60_000);
      return {
        label: design.label, frames, lastDrawMs: +lastDrawMs.toFixed(2),
        scriptMsPerSec: +(recent.reduce((a, x) => a + x[1], 0) / 60).toFixed(3),
        canvasPx: cv.width * cv.height, paused: document.hidden, reducedMotion: reduced.matches,
      };
    },
    redrawAt(when) { pinned = when; kick(); },
    setDetail(on) { detail = on; c.detail = on; kick(); },
    relayout() { size(); kick(); },
    repaint() { design.invalidate?.(c); kick(); },
    stop() {
      dead = true;
      if (timer) clearTimeout(timer);
      if (raf) cancelAnimationFrame(raf);
      if (resizeTimer) clearTimeout(resizeTimer);
      themeWatch.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("resize", onResize);
      reduced.removeEventListener("change", kick);
      cv.remove();
    },
  };
}
