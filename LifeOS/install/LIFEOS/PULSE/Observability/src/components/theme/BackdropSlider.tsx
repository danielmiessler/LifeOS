"use client";

// The backdrop's two settings, in the theme picker (ThemeISA HALO-29, HALO-30): Background, how much of
// the room's scene shows behind the pages, from hidden to full; and Size, how large Earth is drawn, from
// a quarter of the page's width to larger than the whole page. Both move the page as they are dragged
// and are remembered on this browser; "Defaults" hands them back to the theme.
import { useEffect, useState } from "react";
import {
  BACKDROP_SIZE_KEY, DEFAULT_BACKDROP_SIZE, applyBackdrop, parseBackdrop, readBackdrop, saveBackdrop, saveBackdropSize, themeBackdrop,
} from "@/lib/room-field/strength";

function Slider({ label, name, percent, hint, onChange }: { label: string; name: string; percent: number; hint: string; onChange: (v: number) => void }) {
  return (
    <label className="flex items-center gap-2 min-w-0 text-[13px] font-semibold text-ash" {...{ [`data-backdrop-${name}`]: "" }}>
      <span className="shrink-0">{label}</span>
      <input
        type="range"
        min={0}
        max={100}
        step={5}
        value={percent}
        onChange={(e) => onChange(Number(e.target.value) / 100)}
        aria-label={hint}
        aria-valuetext={`${percent} percent`}
        className="w-24 min-w-0 h-1 cursor-pointer accent-[color:var(--hand)]"
      />
      <span className="shrink-0 w-9 text-right font-mono text-[12px] text-halo tabular-nums">{percent}%</span>
    </label>
  );
}

export function BackdropSlider() {
  const [strength, setStrength] = useState<number | null>(null);
  const [themeStrength, setThemeStrength] = useState(0.5);
  const [size, setSize] = useState<number | null>(null);
  useEffect(() => {
    setStrength(readBackdrop());
    setThemeStrength(themeBackdrop());
    try { setSize(parseBackdrop(localStorage.getItem(BACKDROP_SIZE_KEY))); } catch { /* storage blocked: the default stands */ }
  }, []);

  const pickStrength = (next: number | null): void => { applyBackdrop(next); saveBackdrop(next); setStrength(next); };
  const pickSize = (next: number | null): void => { saveBackdropSize(next); setSize(next); };

  return (
    <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2" data-backdrop-controls>
      <Slider label="Background" name="slider" percent={Math.round((strength ?? themeStrength) * 100)} hint="How much of the background shows" onChange={pickStrength} />
      <Slider label="Size" name="size" percent={Math.round((size ?? DEFAULT_BACKDROP_SIZE) * 100)} hint="How large the Earth in the background is" onChange={pickSize} />
      {(strength !== null || size !== null) && (
        <button type="button" onClick={() => { pickStrength(null); pickSize(null); }} className="shrink-0 font-mono text-[11px] text-pewter hover:text-halo transition-colors" title="Use the theme's own strength and the usual size">
          Defaults
        </button>
      )}
    </div>
  );
}
