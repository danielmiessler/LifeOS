/**
 * The House Efficiency tab's view (Pulse ISA F56): the measured lighting loads drawn as bars against the brightest
 * state, and live whole-house draw split by where it comes from. Pure: the efficiency answer in, view rows out.
 */

export interface LightState { state: string; label: string; watts: number | null; runs: number[]; spread: number; dropped?: number; at?: string }
export interface LightTest { at: string; method: string; lightsMeasured: number | null; lightsTotal: number | null; houseWithLightsOffW: number; offRangeW: number; states: LightState[] }
export interface LiveDraw { at: string; loadW: number; solarW: number; gridW: number; batteryW: number; chargePct: number | null }
export interface Efficiency { ok: boolean; configured?: boolean; reason?: string; live: LiveDraw | null; liveError: string | null; floorKw: number | null; floorMonth?: string | null; lights: LightTest | null }

/** Watts as kilowatts with two decimals, the unit the house is read in. */
export function kw(w: number): string {
  return (w / 1000).toFixed(2);
}

export interface LightBar { key: string; label: string; watts: number; pct: number; savedW: number; runs: number[]; dropped: number; unsure: boolean; belowNoise: boolean }

/**
 * One bar per lighting state, brightest first. pct is the share of the brightest state's draw; savedW is what the
 * state saves against it. A state whose runs disagree by more than half its own draw (or 60 W) is marked unsure,
 * because the house's other loads moved under it. A state at or under zero is below what the test can resolve and
 * draws as 0 W marked belowNoise. A state with no clean run has no bar (see unmeasured).
 */
export function lightBars(test: LightTest): LightBar[] {
  const measured = test.states.filter((s): s is LightState & { watts: number } => typeof s.watts === "number");
  const max = Math.max(1, ...measured.map((s) => s.watts));
  return measured
    .sort((a, b) => b.watts - a.watts)
    .map((s) => ({ key: s.state, label: s.label, watts: Math.max(0, s.watts), pct: Math.max(0, Math.min(100, (s.watts / max) * 100)), savedW: Math.max(0, max - Math.max(0, s.watts)), runs: s.runs, dropped: s.dropped ?? 0, unsure: s.runs.length > 1 && s.spread > Math.max(60, Math.abs(s.watts) / 2), belowNoise: s.watts <= 0 }));
}

/** States the test tried but could not measure cleanly, by label. */
export function unmeasured(test: LightTest): string[] {
  return test.states.filter((s) => s.watts === null).map((s) => s.label);
}

/** Where the house's draw is coming from right now: solar, the battery and the grid, in watts, never negative. */
export function liveSources(l: LiveDraw): { solarW: number; batteryW: number; gridW: number; exportingW: number; chargingW: number } {
  const exportingW = Math.max(0, -l.gridW);
  const chargingW = Math.max(0, -l.batteryW);
  return { solarW: Math.max(0, l.solarW - exportingW - chargingW), batteryW: Math.max(0, l.batteryW), gridW: Math.max(0, l.gridW), exportingW, chargingW };
}
