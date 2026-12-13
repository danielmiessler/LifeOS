#!/usr/bin/env bun
/**
 * @version 1.0.2.0
 * TimeContext.hook.ts — inject a LIVE, per-turn wall-clock line on UserPromptSubmit
 * so the assistant always knows the current time, date, and day of week.
 *
 * Ported from public PR #1511 (credit @anikinsasha). Why: the harness
 * `currentDate` context is date-only and anchored at session start, so on a
 * long-running session it goes stale — the model can believe it is still
 * "morning" hours after midnight, or reason from yesterday's date. This hook
 * recomputes the wall clock every turn and injects it as additionalContext, so
 * the value can never drift within a session.
 *
 * Timezone comes from settings.json `principal.timezone`. An empty or unusable value
 * resolves through TOOLS/lib/Timezone.ts principalTimezone() (LIFEOS_TIMEZONE, the
 * Location fix, LIFEOS_CONFIG.toml, then the OS zone, then UTC), as the settings
 * docs say: empty follows the OS clock (public issue #2598, @JohnnyDisco7). Fails open: any error is swallowed and the turn proceeds
 * without the line — a timestamp is nice-to-have, never worth blocking.
 */
import { readFileSync } from "node:fs";
import { hookCovers, composerCovers } from "./lib/function-hooks";
import { getClaudeDir } from "./lib/paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

const usableZone = (tz: unknown): tz is string => {
  if (typeof tz !== "string" || !tz.trim()) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
};

/** The zone the clock line is drawn in: settings.json principal.timezone when usable, else the principal's zone. */
export function clockZone(settingsZone: unknown, resolve: () => string = defaultResolve): string {
  if (usableZone(settingsZone)) return settingsZone;
  try { const tz = resolve(); if (usableZone(tz)) return tz; } catch { /* fall through to UTC */ }
  return "UTC";
}

// Loaded only when settings carries no usable zone, so the common path keeps the hook's small import set.
function defaultResolve(): string {
  const { principalTimezone } = require("../LIFEOS/TOOLS/lib/Timezone") as typeof import("../LIFEOS/TOOLS/lib/Timezone");
  return principalTimezone();
}

/** The live wall-clock block, or null on any failure (fail open). */
export function run(): string | null {
try {
  let settingsZone: unknown;
  try {
    const s = JSON.parse(readFileSync(`${getClaudeDir()}/settings.json`, "utf8"));
    settingsZone = s?.principal?.timezone;
  } catch {
    // unreadable settings: resolve the zone below
  }
  const TZ = clockZone(settingsZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
  }).formatToParts(new Date());
  const g = (t: string): string => parts.find((x) => x.type === t)?.value ?? "";
  const h = Number(g("hour"));
  const rel =
    h < 5 ? "late night" : h < 9 ? "early morning" : h < 12 ? "morning" :
    h < 17 ? "afternoon" : h < 21 ? "evening" : "late night";
  const line = `${g("weekday")} ${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")} ${g("timeZoneName")} (${rel})`;
  return `<time-now>\n🕐 Current time: ${line}\n(The harness date line is date-only and can be stale mid-session — trust this live value.)\n</time-now>\n`;
} catch {
  // fail open — never block a turn over a missing timestamp
  return null;
}
}

if (import.meta.main) {
  let input: { session_id?: string; prompt?: string; prompt_id?: string; transcript_path?: string } = {};
  try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { /* no stdin */ }
  // Router ISA F25 (superseding F24's every-prompt room line): one fast Assay judgment over the prompt and the start of
  // the previous reply, drawing a Fable line only when the work earns it and the budget is open. Started first so the
  // call overlaps the rest of this hook. Skip text-message sessions to keep their turn blocks cache-stable. Bounded at
  // 1.5 s and fails open: any error draws nothing.
  const texting = !!process.env.LIFEOS_TEXTING_SESSION;
  const fablePending: Promise<string | null> = texting
    ? Promise.resolve(null)
    : import("../LIFEOS/ROUTER/FableRoute").then((fr) => fr.fableRouteLine(input, { texting })).catch(() => null);
  // The ⏱️ SHAPE line and deadline row (hooks/lib/prompt-shape.ts) go in every session: the plugin draws no shape.
  const { shapeLine } = await import("./lib/prompt-shape");
  const shape = await shapeLine(input.prompt, input.session_id, input.prompt_id || crypto.randomUUID(), { transcriptPath: input.transcript_path });
  // Armed session: the LifeOSHooks plugin writes the time line from $.clock itself.
  // The presence block (hooks/lib/presence-context.ts) rides its composer's own cap: HookBridge prompt-context composes it when armed (public issue #2822).
  const covered = hookCovers(input.session_id ?? "", "prompt-context");
  // Text-message turns already carry `Now:` in the Relay turn block. A second clock line
  // before the prompt-cache breakpoint would invalidate the cached prefix on each minute change.
  // The plugin does not run in text-message sessions (public issue #2468 and PR #2469, @yziks).
  const out = covered || texting ? null : run();
  const reach = composerCovers(input.session_id ?? "", "PresenceContext") ? null : (await import("./lib/presence-context")).presenceContext();
  let fable = await fablePending;
  // Router ISA F40 (R393): while a router mode is on, every prompt in every session carries its card. One small file
  // read, the same text each time, and it fails open: a mode never blocks a turn.
  let mode: string | null = null;
  try {
    const m = await import("../LIFEOS/ROUTER/Mode");
    const on = m.activeMode();
    mode = on ? m.modeBlock(on) : null;
    // A mode that holds Fable never shares a prompt with a Fable line, even when it was turned on mid-judgment.
    if (on?.holdFable && fable) { fable = null; (await import("../LIFEOS/ROUTER/FableRoute")).clearVerdict(input.session_id); }
  } catch { /* no block */ }
  // Vigil ISA F32 (ISC-1429): while this Mac is busy or over its limit, every prompt says so, with where the work can
  // go and that nothing is cut to fit. One kernel read, and it fails open. Text-message turns keep their cached prefix.
  let load: string | null = null;
  if (!texting) { try { load = (await import("../LIFEOS/TOOLS/MachineLoad")).machineLoadContext("session"); } catch { /* no block */ } }
  if (out || reach || shape || fable || mode || load) process.stdout.write((out ?? "") + (reach ?? "") + (shape ? `${shape}\n` : "") + (fable ? `${fable}\n` : "") + (mode ?? "") + (load ?? ""));
}
