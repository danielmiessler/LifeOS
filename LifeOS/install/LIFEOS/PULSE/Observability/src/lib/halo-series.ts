// The one place Pulse names colours for distinguishable data series (ThemeISA HALO-5, HALO-13).
// Each theme defines its own eight series colours (--series-1..8, src/lib/themes.ts), so a chart
// with several series that must be told apart takes them from here, as theme variables, and only
// for the series themselves. Status, emphasis and decoration never do: they use the role tokens.
// A canvas painter passes these through resolveColor() (src/lib/themes.ts) at draw time.
export const SERIES = [
  "var(--series-1)",
  "var(--series-2)",
  "var(--series-3)",
  "var(--series-4)",
  "var(--series-5)",
  "var(--series-6)",
  "var(--series-7)",
  "var(--series-8)",
] as const;

/** Series colour by index, cycling. */
export const seriesColor = (i: number): string => SERIES[((i % SERIES.length) + SERIES.length) % SERIES.length];
