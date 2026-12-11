/**
 * What a thermostat card shows and which change proves a command (Pulse ISA ISC-851). Pure.
 */
export type ThMode = "off" | "heat" | "cool" | "auto";
export interface ThReading {
  id: string; name: string; online?: boolean;
  currentC: number | null; targetC: number | null; heatC?: number | null; coolC?: number | null;
  mode: string | null; running?: string | null; humidity?: number | null; minC?: number; maxC?: number;
}

export const MODES: { mode: ThMode; label: string }[] = [
  { mode: "off", label: "Off" }, { mode: "heat", label: "Heat" }, { mode: "cool", label: "Cool" }, { mode: "auto", label: "Auto" },
];

/** Cooling reads blue, heating amber, idle quiet: theme series colours, so every theme keeps the meaning. */
export function thermostatTone(r: ThReading): { color: string; word: string; live: boolean } {
  if (r.online === false) return { color: "var(--pewter)", word: "Not answering", live: false };
  if (r.running === "cooling") return { color: "var(--series-2)", word: "Cooling", live: true };
  if (r.running === "heating") return { color: "var(--series-4)", word: "Heating", live: true };
  if (r.running === "fan") return { color: "var(--series-6)", word: "Fan only", live: true };
  if (r.mode === "off") return { color: "var(--ash)", word: "Off", live: false };
  return { color: r.mode === "cool" ? "var(--series-2)" : r.mode === "heat" ? "var(--series-4)" : "var(--halo)", word: "Holding", live: false };
}

/** The number the stepper moves: the active setpoint in heat or cool, the middle of the band in auto, none when off. */
export function stepperValue(r: ThReading): number | null {
  if (r.mode === "heat") return r.heatC ?? r.targetC;
  if (r.mode === "cool") return r.coolC ?? r.targetC;
  if (r.mode === "auto" && typeof r.heatC === "number" && typeof r.coolC === "number") return (r.heatC + r.coolC) / 2;
  return null;
}

export function stepTarget(value: number, delta: number, r: ThReading): number {
  const lo = Math.max(10, r.minC ?? 10), hi = Math.min(32, r.maxC ?? 32);
  return Math.min(hi, Math.max(lo, Math.round((value + delta) * 2) / 2));
}

/** A change is proven only by a fresh reading that shows it: the mode it asked for, or the target within 0.25 °C. */
export function changeProven(change: { mode?: ThMode; targetC?: number }, r: ThReading): boolean {
  if (r.online === false) return false;
  if (change.mode && r.mode !== change.mode) return false;
  if (change.targetC !== undefined) {
    const v = stepperValue(r);
    if (v === null || Math.abs(v - change.targetC) > 0.25) return false;
  }
  return true;
}
