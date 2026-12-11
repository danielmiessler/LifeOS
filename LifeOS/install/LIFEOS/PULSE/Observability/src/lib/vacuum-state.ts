/**
 * What a vacuum is doing, in words and marks (Pulse ISA ISC-843).
 * Pure: one robot record from the house cache and the clock in, the card's view out.
 */

export type VacTone = "ok" | "halo" | "warn" | "err" | "quiet";
/** Where the robot is in its run: 0 docked, 1 cleaning, 2 heading home, null when unknown. */
export type VacStep = 0 | 1 | 2 | null;

export interface VacuumReading {
  reachable: boolean;
  phase?: string | null;
  battery?: number | null;
  binFull?: boolean | null;
  binPresent?: boolean | null;
  error?: string | number | null;
  minutes?: number | null;
  phaseSince?: string | null;
  lastSeen?: string | null;
  last?: { phase: string | null; label?: string | null; battery: number | null } | null;
  /** The robot missed the last poll: these values are its last reading, from lastSeen. */
  stale?: boolean;
}

export interface VacuumView {
  tone: VacTone;
  word: string;
  detail: string;
  step: VacStep;
  moving: boolean;
  battery: number | null;
  bin: "ok" | "full" | "missing" | null;
}

export function spanWords(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60000);
  if (min < 1) return "under a minute";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

const PHASE: Record<string, { word: string; tone: VacTone; step: VacStep; moving: boolean }> = {
  run: { word: "Cleaning", tone: "ok", step: 1, moving: true },
  new: { word: "Starting", tone: "ok", step: 1, moving: true },
  pause: { word: "Paused", tone: "warn", step: 1, moving: false },
  stop: { word: "Stopped mid-floor", tone: "warn", step: 1, moving: false },
  hmUsrDock: { word: "Heading home", tone: "halo", step: 2, moving: true },
  hmPostMsn: { word: "Heading home", tone: "halo", step: 2, moving: true },
  hmMidMsn: { word: "Going to recharge", tone: "halo", step: 2, moving: true },
  evac: { word: "Emptying its bin", tone: "halo", step: 0, moving: false },
  charge: { word: "Charging", tone: "quiet", step: 0, moving: false },
  stuck: { word: "Stuck", tone: "err", step: null, moving: false },
};

function phaseWord(phase: string | null | undefined): string {
  if (!phase) return "Status unknown";
  return PHASE[phase]?.word ?? phase.charAt(0).toUpperCase() + phase.slice(1);
}

export function vacuumView(v: VacuumReading, now: number): VacuumView {
  if (!v.reachable) {
    const heard = v.lastSeen && Number.isFinite(Date.parse(v.lastSeen)) ? now - Date.parse(v.lastSeen) : null;
    const was = v.last?.phase ? `, ${phaseWord(v.last.phase).toLowerCase()} then` : "";
    return {
      tone: "quiet",
      word: "Out of reach",
      detail: heard === null ? "Not answering on the network" : `Last heard ${spanWords(heard)} ago${was}`,
      step: null,
      moving: false,
      battery: null,
      bin: null,
    };
  }
  const base = (v.phase && PHASE[v.phase]) || { word: phaseWord(v.phase), tone: "quiet" as VacTone, step: null, moving: false };
  // A held reading stops its clock at the last read, so "For N min" never counts past what was seen.
  const seenAt = v.stale && v.lastSeen && Number.isFinite(Date.parse(v.lastSeen)) ? Date.parse(v.lastSeen) : now;
  const since = v.phaseSince && Number.isFinite(Date.parse(v.phaseSince)) ? seenAt - Date.parse(v.phaseSince) : 0;
  const elapsed = Math.max(since, (typeof v.minutes === "number" ? v.minutes : 0) * 60000);
  const battery = typeof v.battery === "number" ? v.battery : null;
  let word = base.word;
  let detail: string;
  switch (v.phase) {
    case "run": detail = elapsed < 60000 ? "Just started" : `For ${spanWords(elapsed)}`; break;
    case "new": detail = "Leaving the dock"; break;
    case "pause": case "stop": detail = elapsed < 60000 ? "Just now" : `For ${spanWords(elapsed)}`; break;
    case "hmPostMsn": detail = "Finished the floor"; break;
    case "hmUsrDock": detail = "Sent back to the dock"; break;
    case "hmMidMsn": detail = "Will finish the floor after"; break;
    case "evac": detail = "On the dock"; break;
    case "charge":
      if (battery !== null && battery >= 100) { word = "Docked"; detail = "Fully charged"; }
      else detail = battery === null ? "On the dock" : `${battery}% and filling`;
      break;
    case "stuck": detail = "Needs a hand to get free"; break;
    default: detail = "Reported by the robot";
  }
  const code = v.error;
  const failing = !!code && code !== 0 && code !== "0" && v.phase !== "stuck";
  const heard = v.stale && v.lastSeen && Number.isFinite(Date.parse(v.lastSeen)) ? now - Date.parse(v.lastSeen) : null;
  return {
    tone: failing ? "err" : base.tone,
    word,
    detail: heard !== null ? `Last known, read ${spanWords(heard)} ago` : failing ? `Reports error ${code}` : detail,
    step: base.step,
    // A held reading is not live: no sweep or pulse until the robot answers again.
    moving: heard === null && base.moving,
    battery,
    bin: v.binPresent === false ? "missing" : v.binFull ? "full" : v.binFull === false ? "ok" : null,
  };
}

/** Theme series colours, so cleaning reads green and heading home blue in every theme (--ok is near-white in Halo). */
export const TONE_COLOR: Record<VacTone, string> = {
  ok: "var(--series-3)",
  halo: "var(--series-2)",
  warn: "var(--warn)",
  err: "var(--flare)",
  quiet: "var(--ash)",
};

// ── Commands (Pulse ISA ISC-847) ──

export type VacAction = "clean" | "pause" | "resume" | "stop" | "dock" | "locate";

export interface VacCommand {
  action: VacAction;
  /** The button's verb. */
  label: string;
  /** What the card says while it is on its way. */
  sending: string;
  primary?: boolean;
  /** Phases that prove the robot did it; empty when the robot reports no state for it (Find beeps). */
  expect: string[];
}

const C: Record<VacAction, VacCommand> = {
  clean: { action: "clean", label: "Start cleaning", sending: "Starting", primary: true, expect: ["run", "new"] },
  resume: { action: "resume", label: "Resume", sending: "Resuming", primary: true, expect: ["run"] },
  pause: { action: "pause", label: "Pause", sending: "Pausing", expect: ["pause"] },
  stop: { action: "stop", label: "Stop", sending: "Stopping", expect: ["stop", "pause"] },
  dock: { action: "dock", label: "Send home", sending: "Sending home", expect: ["hmUsrDock", "hmPostMsn", "charge", "evac"] },
  locate: { action: "locate", label: "Find it", sending: "Beeping", expect: [] },
};

/** The commands that make sense for what the robot is doing now, the likely one first. */
export function commandsFor(v: VacuumReading): VacCommand[] {
  if (!v.reachable) return [C.clean, C.dock, C.locate];
  switch (v.phase) {
    case "run": case "new": return [C.pause, C.stop, C.dock, C.locate];
    case "pause": return [C.resume, C.dock, C.locate];
    // A stop ends the mission on these robots, so the way on is a new run, not a resume.
    case "stop": return [C.clean, C.dock, C.locate];
    case "hmUsrDock": case "hmPostMsn": case "hmMidMsn": return [C.stop, C.locate];
    case "stuck": return [C.locate, C.stop];
    default: return [C.clean, C.locate];
  }
}

/** Whether the robot's reported phase proves the command took. Null when the command has no state to prove. */
export function commandConfirmed(action: VacAction, phase: string | null | undefined): boolean | null {
  const want = C[action].expect;
  if (!want.length) return null;
  return !!phase && want.includes(phase);
}

/** A failed command's reason in plain words: never a path, a stack or a socket code. */
export function plainCommandError(raw: unknown): string {
  const s = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|timed? ?out|connack|unreachable/i.test(s)) return "The robot didn't answer";
  if (/not installed/i.test(s)) return "House controls aren't installed on this machine";
  if (/unsupported|bad target/i.test(s)) return "That command isn't allowed";
  return "The command didn't go through";
}

/**
 * Whether a fresh reading proves the command: the phase moved away from where it was at the press, to one the
 * command asks for. A held (stale) or unchanged reading proves nothing, so a robot that docks on its own, or the
 * pre-press reading, never confirms. Null when the command has no state to prove (Find it).
 */
export function commandProof(action: VacAction, before: string | null, r: VacuumReading): boolean | null {
  const fresh = r.reachable && !r.stale;
  const expected = commandConfirmed(action, fresh ? r.phase : null);
  if (expected === null) return null;
  return expected && r.phase !== before;
}
