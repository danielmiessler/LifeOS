"use client";

// Mounts the room's backdrop (ThemeISA HALO-25): Tranquility, the view from the Moon, drawn large and
// quiet on one canvas behind every page. Everything it needs loads after first paint, when the browser
// is idle, so no page waits on it; if a load fails the room keeps its plain ground.
// The Easter egg: the command palette's "Show the background" opens /background, where the scene is drawn
// in full at full strength (HALO-36); that page's "See it alone" fades the instrument out, and any key or
// click brings it back. On any page, B or the Earth button in the header does the same fade in place
// (HALO-39); B held is a peek that ends when it is let go.

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import type { FieldHandle } from "@/lib/room-field/engine";
import type { AstroLib } from "@/lib/room-field/geometry";
import type { EarthData } from "@/lib/room-field/tranquility";
import { principalTz, tzFormat } from "@/lib/principal-tz";
import { PEEK_HOLD_MS, REVEAL_KEY, ROOM_REVEAL_EVENT, isRevealKey, isRoomPage } from "@/lib/room-field/reveal";
import { heldRepaint } from "@/lib/room-field/settle";
import { BACKDROP_SIZE_EVENT, applyBackdrop, readBackdrop, readBackdropSize, readBackdropStyleRaw } from "@/lib/room-field/strength";
import { DEFAULT_EARTH_STYLE, isEarthStyle, type EarthStyle } from "@/lib/room-field/earth-styles";
import type { Motion } from "@/lib/room-field/hud";

declare global {
  interface Window {
    Astronomy?: AstroLib;
    /** the live field, for probes: stats() and redrawAt(date) */
    __roomField?: FieldHandle;
  }
}

const ASTRONOMY_SRC = "/room-field/astronomy.browser.min.js";
const EARTH_SRC = "/room-field/earth.json";
/** The statusline's cosmos figures (how fast we are moving), refreshed every five minutes for the panel (HALO-45). */
const motion: { data: Motion | null } = { data: null };

function loadAstronomy(): Promise<AstroLib> {
  if (window.Astronomy) return Promise.resolve(window.Astronomy);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = ASTRONOMY_SRC;
    s.async = true;
    s.onload = () => (window.Astronomy ? resolve(window.Astronomy) : reject(new Error("astronomy library loaded without its global")));
    s.onerror = () => reject(new Error(`could not load ${ASTRONOMY_SRC}`));
    document.head.appendChild(s);
  });
}

/** "2031-03-04 20:07 CET": the readout's clock, 24-hour, in the principal's zone. */
function clock(d: Date): string {
  const parts = tzFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(d);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${get("timeZoneName") || principalTz()}`;
}

export default function RoomField() {
  const onRoomPage = isRoomPage(usePathname());
  const handleRef = useRef<FieldHandle | null>(null);
  const roomPageRef = useRef(onRoomPage);
  const revealedRef = useRef(false);

  // On /background the scene is drawn in full at full strength (globals.css, data-room-page).
  useEffect(() => {
    roomPageRef.current = onRoomPage;
    const root = document.documentElement;
    if (onRoomPage) root.dataset.roomPage = ""; else delete root.dataset.roomPage;
    handleRef.current?.setDetail(onRoomPage || revealedRef.current);
    return () => { delete root.dataset.roomPage; };
  }, [onRoomPage]);

  useEffect(() => {
    let cancelled = false;
    let fadeTimer: number | undefined;
    const root = document.documentElement;
    // The viewer's own backdrop strength, from the theme picker's slider, before the canvas first shows.
    applyBackdrop(readBackdrop());

    let revealedAt = 0;
    const hide = (e?: Event): void => {
      if (!revealedRef.current) return;
      // A held key repeats; only a fresh press ends the reveal.
      if (e instanceof KeyboardEvent && e.repeat) return;
      revealedRef.current = false;
      window.removeEventListener("keydown", hide, true);
      window.removeEventListener("pointerdown", hide, true);
      // "off" keeps the fade's transition in place while the instrument comes back. Set before the redraw,
      // which reads it for the panel's "Any key or click returns" line.
      root.dataset.roomReveal = "off";
      handleRef.current?.setDetail(roomPageRef.current);
      fadeTimer = window.setTimeout(() => { delete root.dataset.roomReveal; }, 700);
    };
    const toggle = (): void => {
      if (revealedRef.current) { hide(); return; }
      const handle = handleRef.current;
      if (!handle) return;
      revealedRef.current = true;
      revealedAt = performance.now();
      window.clearTimeout(fadeTimer);
      root.dataset.roomReveal = "on";
      handle.setDetail(true);
      // Registered a moment later, so the Enter or click that chose the command does not also dismiss it.
      window.setTimeout(() => {
        if (!revealedRef.current) return;
        window.addEventListener("keydown", hide, true);
        window.addEventListener("pointerdown", hide, true);
      }, 250);
    };
    window.addEventListener(ROOM_REVEAL_EVENT, toggle);
    // B on any page (HALO-39). Registered before hide ever is, so while the background shows, hide sees the
    // press first and this one stands aside instead of showing it again.
    const onRevealKey = (e: KeyboardEvent): void => {
      if (revealedRef.current || !isRevealKey(e)) return;
      e.preventDefault();
      toggle();
    };
    const onRevealKeyUp = (e: KeyboardEvent): void => {
      if (!revealedRef.current || e.key.toLowerCase() !== REVEAL_KEY) return;
      if (performance.now() - revealedAt >= PEEK_HOLD_MS) hide();
    };
    window.addEventListener("keydown", onRevealKey, true);
    window.addEventListener("keyup", onRevealKeyUp, true);
    // The size slider fires as it is dragged; lay out at most once a frame.
    let sizeFrame = 0;
    const resize = (): void => {
      if (sizeFrame) return;
      sizeFrame = requestAnimationFrame(() => { sizeFrame = 0; handleRef.current?.relayout(); });
    };
    window.addEventListener(BACKDROP_SIZE_EVENT, resize);
    // The panel's labels show only on open field, so a scroll or new page content repaints once it settles.
    // New content repaints at most every 1.5 s, and a change inside that window is held for the next repaint,
    // never dropped: a page fills in stages (its shell, then its data, then a dial), and dropping the later
    // stages left labels painted for the empty shell over the dial that came after (HALO-37, reopened). The gap
    // was 4 s; a page read in that window kept labels placed for its earlier layout (Pulse ISA F67, wave 9).
    let settle = 0;
    const onScroll = (): void => { window.clearTimeout(settle); settle = window.setTimeout(() => handleRef.current?.repaint(), 220); };
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    const content = heldRepaint(() => handleRef.current?.repaint(), 400, 1500, {
      set: (fn, ms) => window.setTimeout(fn, ms), clear: (id) => window.clearTimeout(id), now: () => performance.now(),
    });
    const contentWatch = new MutationObserver(() => content.change());
    const page = document.querySelector("[data-room-instrument]");
    if (page) contentWatch.observe(page, { childList: true, subtree: true });
    // Layout that moves with no change to the page's nodes (a web font swapping in, a chart sizing itself to its
    // data) repaints the same way, so no label stays where the page's text has since moved to.
    const layoutWatch = typeof ResizeObserver === "function" ? new ResizeObserver(() => content.change()) : null;
    if (page && layoutWatch) layoutWatch.observe(page);
    const onFonts = (): void => content.change();
    document.fonts?.addEventListener?.("loadingdone", onFonts);

    const start = async (): Promise<void> => {
      try {
        const [engine, design, A, earth] = await Promise.all([
          import("@/lib/room-field/engine"),
          import("@/lib/room-field/tranquility"),
          loadAstronomy(),
          fetch(EARTH_SRC).then((r) => {
            if (!r.ok) throw new Error(`${EARTH_SRC} answered ${r.status}`);
            return r.json() as Promise<EarthData>;
          }),
        ]);
        if (cancelled) return;
        const look = (): EarthStyle => { const s = readBackdropStyleRaw(); return isEarthStyle(s) ? s : DEFAULT_EARTH_STYLE; };
        const handle = engine.mountField(design.makeTranquility(A, earth, clock, readBackdropSize, look, () => motion.data));
        handleRef.current = handle;
        window.__roomField = handle;
        if (roomPageRef.current) handle.setDetail(true);
      } catch (error) {
        console.warn("[room field] not drawn:", error);
      }
    };

    const loadMotion = (): void => {
      fetch("/api/cosmos").then((r) => (r.ok ? r.json() : null)).then((j: Motion | null) => { if (j) motion.data = j; }).catch(() => { /* the panel leaves the rows out */ });
    };
    loadMotion();
    const motionTimer = window.setInterval(loadMotion, 5 * 60_000);
    const hasIdle = "requestIdleCallback" in window;
    const idle = hasIdle ? window.requestIdleCallback(() => void start(), { timeout: 2000 }) : window.setTimeout(() => void start(), 300);
    return () => {
      cancelled = true;
      window.clearInterval(motionTimer);
      window.removeEventListener(ROOM_REVEAL_EVENT, toggle);
      window.removeEventListener("keydown", onRevealKey, true);
      window.removeEventListener("keyup", onRevealKeyUp, true);
      window.removeEventListener(BACKDROP_SIZE_EVENT, resize);
      window.removeEventListener("scroll", onScroll, { capture: true });
      contentWatch.disconnect();
      layoutWatch?.disconnect();
      document.fonts?.removeEventListener?.("loadingdone", onFonts);
      window.clearTimeout(settle);
      content.cancel();
      cancelAnimationFrame(sizeFrame);
      window.removeEventListener("keydown", hide, true);
      window.removeEventListener("pointerdown", hide, true);
      window.clearTimeout(fadeTimer);
      delete root.dataset.roomReveal;
      if (hasIdle) window.cancelIdleCallback(idle); else window.clearTimeout(idle);
      const handle = handleRef.current;
      handleRef.current = null;
      revealedRef.current = false;
      handle?.stop();
      if (handle && window.__roomField === handle) delete window.__roomField;
    };
  }, []);

  return null;
}
