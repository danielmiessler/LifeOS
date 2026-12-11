/**
 * What a bed side shows: whether the Pod is off, cooling, warming or holding, in plain words (Pulse ISA ISC-1108). Pure.
 *
 * The Pod reports levels from -100 (coldest) to 100 (hottest), 0 being about 27 °C with no work done. The target level
 * says which way it is working (below 0 it cools, above 0 it warms); the gap between the bed's own level and the target
 * says whether it is still getting there or holding.
 */
export type BedMode = "cool" | "warm" | "neutral";
export type BedWord = "Cooling" | "Warming" | "Holding" | "Off" | "Not answering" | "Priming";

export interface BedSideReading {
  on: boolean; state?: string | null;
  targetC: number | null; currentC?: number | null;
  targetLevel?: number | null; currentLevel?: number | null;
  nextStartAt?: string | null;
}
export interface BedDevice { online?: boolean | null; priming?: boolean | null }

export interface BedSideView {
  word: BedWord;
  /** One line: "Cooling to 20 °C", "Holding 20 °C", "Off". */
  headline: string;
  /** What that means right now: how far it has to go, what it is holding against, or when it starts. */
  detail: string;
  mode: BedMode | null;
  color: string;
  /** True while it is still moving toward the target. */
  live: boolean;
  /** The sleep phase in plain words ("Bedtime"), or null when off or unknown. */
  phase: string | null;
  /** HH:mm of the next scheduled start, only when it is off and the start is within a day. */
  nextStart: string | null;
}

/** Levels apart before it counts as still getting there; one table row on the cool side is about 8. */
export const RAMP_LEVELS = 3;

export const BED_COLOR: Record<BedMode | "off" | "quiet" | "warn", string> = {
  cool: "var(--series-2)", warm: "var(--series-4)", neutral: "var(--halo)", off: "var(--ash)", quiet: "var(--pewter)", warn: "var(--warn)",
};

const PHASES: Record<string, string> = { bedtime: "Bedtime", initial: "Early sleep", final: "Late sleep" };

/** "smart:bedtime" → "Bedtime"; an unknown kind reads as its own words, never a raw slug. */
export function bedPhase(state: string | null): string | null {
  if (!state || state === "off") return null;
  const tail = state.includes(":") ? state.slice(state.indexOf(":") + 1) : state;
  if (PHASES[tail]) return PHASES[tail];
  const words = tail.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : null;
}

export function bedMode(r: BedSideReading): BedMode | null {
  const lvl = r.targetLevel;
  if (typeof lvl === "number") return lvl < 0 ? "cool" : lvl > 0 ? "warm" : "neutral";
  if (typeof r.targetC === "number") return r.targetC < 27 ? "cool" : r.targetC > 27 ? "warm" : "neutral";
  return null;
}

function hhmm(iso: string, timeZone?: string): string {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, ...(timeZone ? { timeZone } : {}) });
}

const c = (v: number | null) => (v === null ? "—" : `${v} °C`);

export function bedSideView(r: BedSideReading, device: BedDevice, now: number, timeZone?: string): BedSideView {
  const phase = r.on ? bedPhase(r.state ?? null) : null;
  if (device.online === false) {
    return { word: "Not answering", headline: "Not answering", detail: "The Pod has not reported in, so its state is unknown.", mode: null, color: BED_COLOR.quiet, live: false, phase: null, nextStart: null };
  }
  if (device.priming) {
    return { word: "Priming", headline: "Priming", detail: "Filling and clearing its water lines; temperature control waits until it finishes.", mode: null, color: BED_COLOR.warn, live: true, phase: null, nextStart: null };
  }
  if (!r.on) {
    const at = r.nextStartAt ? new Date(r.nextStartAt).getTime() : NaN;
    const soon = Number.isFinite(at) && at > now && at - now <= 24 * 3600_000;
    const nextStart = soon ? hhmm(r.nextStartAt!, timeZone) : null;
    return {
      word: "Off", headline: "Off",
      detail: nextStart ? `Not cooling or warming. Starts at ${nextStart}.` : "Not cooling or warming.",
      mode: null, color: BED_COLOR.off, live: false, phase: null, nextStart,
    };
  }
  const mode = bedMode(r);
  const color = mode ? BED_COLOR[mode] : BED_COLOR.neutral;
  // Which way the bed still has to move: levels when the Pod gives them, whole degrees otherwise.
  let gap: number | null = null;
  if (typeof r.currentLevel === "number" && typeof r.targetLevel === "number") gap = Math.abs(r.currentLevel - r.targetLevel) >= RAMP_LEVELS ? r.currentLevel - r.targetLevel : 0;
  else if (typeof r.currentC === "number" && typeof r.targetC === "number") gap = Math.abs(r.currentC - r.targetC) >= 1 ? r.currentC - r.targetC : 0;
  const degrees = typeof r.currentC === "number" && typeof r.targetC === "number" ? Math.abs(r.currentC - r.targetC) : null;
  const toGo = degrees ? `, ${degrees} °C to go` : "";
  if (gap !== null && gap > 0) {
    return { word: "Cooling", headline: `Cooling to ${c(r.targetC)}`, detail: `Bringing the bed down from ${c(r.currentC ?? null)}${toGo}.`, mode, color: BED_COLOR.cool, live: true, phase, nextStart: null };
  }
  if (gap !== null && gap < 0) {
    return { word: "Warming", headline: `Warming to ${c(r.targetC)}`, detail: `Bringing the bed up from ${c(r.currentC ?? null)}${toGo}.`, mode, color: BED_COLOR.warm, live: true, phase, nextStart: null };
  }
  const holding = mode === "cool" ? "keeping it cool" : mode === "warm" ? "keeping it warm" : "at about room temperature";
  return {
    word: "Holding", headline: `Holding ${c(r.targetC)}`,
    detail: gap === null ? "On, but the bed's own temperature is not reported." : `At its target, ${holding}.`,
    mode, color, live: false, phase, nextStart: null,
  };
}

/** Where a temperature sits on the Pod's 13–44 °C scale, 0 to 1, for the track. */
export function trackPos(celsius: number): number {
  return Math.max(0, Math.min(1, (celsius - 13) / (44 - 13)));
}
