"use client";

import { useEffect } from "react";

// Page look settings: density, narrative tone, palette and accent hue. The page draws the defaults below.

export interface TweakVals {
  density: "compact" | "comfortable" | "spacious";
  narrativeTone: "operator" | "terse";
  paletteMode: "tokyo-night" | "tokyo-mono" | "cb-safe";
  accentHue: number;
}

const TWEAK_DEFAULTS = {
  density: "comfortable",
  narrativeTone: "operator",
  paletteMode: "tokyo-night",
  accentHue: 265,
} as const satisfies TweakVals;

export function useTweaks(): { vals: TweakVals } {
  const vals: TweakVals = TWEAK_DEFAULTS;
  useEffect(() => {
    document.documentElement.dataset.density = vals.density;
    document.documentElement.dataset.palette = vals.paletteMode;
    document.documentElement.style.setProperty("--accent", `oklch(72% 0.17 ${vals.accentHue})`);
    document.documentElement.style.setProperty("--accent-2", `oklch(80% 0.13 ${vals.accentHue})`);
  }, [vals]);
  return { vals };
}
