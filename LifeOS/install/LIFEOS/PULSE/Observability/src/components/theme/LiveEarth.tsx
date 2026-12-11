"use client";

// The header's Earth button, drawn as Earth is right now (ThemeISA HALO-40): its phase and lit side as seen
// from Tranquility Base, north up, matching the backdrop. It waits for the backdrop to load astronomy-engine
// (RoomField does that when the browser is idle) and shows the plain Earth glyph until then or if it never loads.

import { useEffect, useState } from "react";
import { Earth } from "lucide-react";
import type { EarthGlyph } from "@/lib/room-field/glyph";

export function useEarthGlyph(): { glyph: EarthGlyph; path: string; title: string } | null {
  const [state, setState] = useState<{ glyph: EarthGlyph; path: string; title: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async (): Promise<void> => {
      const A = window.Astronomy;
      let ok = false;
      if (A) {
        try {
          const m = await import("@/lib/room-field/glyph");
          const glyph = m.earthGlyph(A, new Date());
          if (!cancelled) setState({ glyph, path: m.litPath(glyph), title: m.glyphTitle(glyph) });
          ok = true;
        } catch (error) {
          console.warn("[live earth] not drawn:", error);
        }
      }
      // Earth's phase moves about a degree an hour; once a minute is plenty. Until the library is in, look again soon.
      if (!cancelled) timer = window.setTimeout(() => void tick(), ok ? 60_000 : 2_000);
    };
    void tick();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, []);
  return state;
}

export function LiveEarth({ className = "w-4 h-4" }: { className?: string }) {
  const live = useEarthGlyph();
  if (!live) return <Earth className={className} strokeWidth={1.6} aria-hidden />;
  return (
    <svg viewBox="-1.25 -1.25 2.5 2.5" className={className} aria-hidden data-earth-lit={live.glyph.lit.toFixed(3)}>
      <title>{live.title}</title>
      <circle r={1} fill="currentColor" fillOpacity={0.14} stroke="currentColor" strokeOpacity={0.55} strokeWidth={0.13} />
      <path d={live.path} transform={`rotate(${(-live.glyph.angleDeg).toFixed(1)})`} fill="currentColor" />
    </svg>
  );
}
