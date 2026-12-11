import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readSessionShape } from "../../ROUTER/Shape";
import { invariant } from "../../TOOLS/Invariant";
import { obfuscation } from "../../TOOLS/Obfuscate";
import { ultracodeFromRows } from "../../TOOLS/UltracodeState";
import { sessionUse, type UseRow } from "../../FLEET/lib/use";
import { parseState as parseRouterMode } from "../../ROUTER/Mode";
import { RESET } from "../Ansi";
import { GLYPHS } from "../Glyphs";
import { mtime, readText } from "../Cache";
import { docsStatePath, type State } from "../State";
import { doctrineDir, doctrinePath, doctrineView, readDoctrine, type DoctrineView } from "../../TOOLS/DoctrineMark";

/**
 * Every mode chip is its own tag: a solid background in a hue no other chip and no SESSION text uses
 * (P2 had been the SESSION name's exact sky blue). Each tag
 * pads its text with one space a side, as the LifeOSHooks band draws its ULTRACODE and FAST tags; the short form keeps the
 * colour but drops the padding, so a narrow pane still fits every chip (R143).
 */
const tag = (bg: [number, number, number], fg: [number, number, number], text: string, short = false): string =>
  ` \x1b[48;2;${bg.join(";")}m\x1b[1;38;2;${fg.join(";")}m${short ? text : ` ${text} `}${RESET}`;
type Tone = { bg: [number, number, number]; fg: [number, number, number] };
const UC: Tone = { bg: [91, 33, 182], fg: [237, 233, 254] };
/** F20 (R211): ultrathink, a cyan no other chip uses. */
const UT: Tone = { bg: [14, 116, 144], fg: [207, 250, 254] };
/** The parallel tag per level: the lanes icon and P1, P2 or P3, its green deepening to bright as the level climbs. */
const PARALLEL: Record<1 | 2 | 3, Tone> = {
  1: { bg: [6, 95, 70], fg: [209, 250, 229] },
  2: { bg: [4, 120, 87], fg: [236, 253, 245] },
  3: { bg: [16, 185, 129], fg: [2, 44, 34] },
};
const FAST: Tone = { bg: [180, 83, 9], fg: [254, 243, 199] };
const VOICE: Tone = { bg: [190, 18, 60], fg: [255, 228, 230] };
const GHOST: Tone = { bg: [71, 85, 105], fg: [226, 232, 240] };
/** Fleet ISA ISC-1124: the FLEET chip, a deep blue no other chip uses; the Fleet area marks this session's machines in it (ISC-1126). */
export const FLEET_TONE: Tone = { bg: [30, 64, 175], fg: [219, 234, 254] };
/** The Fleet header's own symbol (StatusLinePool FLEET_SYMBOL), drawn by the glyph table as the monitor in the Fleet cyan. */
const FLEET_MARK = String.fromCodePoint(0x1f5a5, 0xfe0f);
/**
 * A router mode (Router ISA F40, R394): the one light pill among the dark chips, dark text on near-white, so a changed
 * routing card is never missed and no hue fights the chip's own glyph. A mode's chip text carries a plain glyph, never an emoji, for the same reason.
 */
const MODE: Tone = { bg: [226, 232, 240], fg: [15, 23, 42] };
const DOCS_STATES = new Set(["running", "synced", "clean", "flag", "error"]);
/** How long a finished docs result stays on the line. */
const DOCS_TTL_MS = 15 * 60_000;
const DOCS_RUNNING_TTL_MS = 5 * 60_000;

/** `⇶ P2` long, `⇶P2` short, each as a tag. */
export function parallelChip(level: number, short: boolean): string {
  const tone = PARALLEL[level as 1 | 2 | 3];
  if (!tone) return "";
  return tag(tone.bg, tone.fg, `⇶${short ? "" : " "}P${level}`, short);
}
/** "40s", "3m", "1h", "2h5m": how long a fleet run has been out. */
export function fleetAge(s: number): string {
  if (s < 60) return `${Math.max(0, Math.floor(s))}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h}h${r}m` : `${h}h`;
}

/**
 * What each machine is doing for this session (ISC-1124), grouped by machine in the order the session first used them:
 * a worker by its lane, a skiff and a job by their own names (their kind word alone under obfuscation), a browser check
 * as `browser`; two runs of one kind read `sol×2`, different ones join with `+`, the age is the oldest run's.
 */
export function fleetMachines(rows: UseRow[], nowMs: number, obfuscate: boolean): FleetChip["machines"] {
  const what = (r: UseRow): string => {
    // A worker's label is `slug/lane`: only the lane is drawn, never the slug, and a label without one reads `worker`.
    if (r.kind === "worker") return r.label.includes("/") ? r.label.split("/").pop() || "worker" : "worker";
    if (r.kind === "browser") return "browser";
    return obfuscate || r.label === r.kind ? r.kind : `${r.kind} ${r.label}`;
  };
  const by = new Map<string, { whats: Map<string, number>; at: number }>();
  for (const r of rows) {
    const m = by.get(r.host) ?? { whats: new Map<string, number>(), at: Date.parse(r.at) };
    m.whats.set(what(r), (m.whats.get(what(r)) ?? 0) + 1);
    m.at = Math.min(m.at, Date.parse(r.at));
    by.set(r.host, m);
  }
  return [...by].map(([host, m]) => ({
    host,
    what: [...m.whats].map(([w, n]) => (n > 1 ? `${w}×${n}` : w)).join("+"),
    ageS: Math.max(0, Math.round((nowMs - m.at) / 1000)),
  }));
}

/** A label cut to `n` cells at most, keeping its start. */
const cut = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/**
 * The FLEET chip (Fleet ISA ISC-1124): `🖥 FLEET host-a sol 3m · host-b skiff 1m +1` long; short, `🖥F` while only asked
 * and `🖥2` (the live run count) once runs are out. Two machines at most are named, so the long form stays within about fifty cells.
 */
export function fleetChipText(f: FleetChip, short: boolean): string {
  if (short) return tag(FLEET_TONE.bg, FLEET_TONE.fg, f.bare ? FLEET_MARK : `${FLEET_MARK}${f.runs || "F"}`, true);
  const named = f.machines.slice(0, 2).map((m) => `${cut(m.host, 10)} ${cut(m.what, 14)} ${fleetAge(m.ageS)}`);
  const more = f.machines.length > 2 ? ` +${f.machines.length - 2}` : "";
  return tag(FLEET_TONE.bg, FLEET_TONE.fg, `${FLEET_MARK} FLEET${named.length ? ` ${named.join(" · ")}${more}` : ""}`);
}

/**
 * The tightest chip form, the last resort on a very narrow pane (ISC-1125): the short chips with no space between them,
 * since each is its own coloured tag, and FLEET as its mark alone.
 */
export function tinyChips(m: ChipModes): string {
  // The docs and doctrine marks are passing notes, so the tightest form leaves them out.
  return modeChips({ ...m, docs: null, doctrine: null, ...(m.fleet ? { fleet: { machines: [], runs: 0, bare: true } } : {}) }, true).replace(/ (?=\x1b\[48;2;)/g, "");
}

/** This session's FLEET chip: shown while the session asked for the fleet (Router R425) or has a live use row; null otherwise. */
export function fleetSessionChip(state: State, asked: boolean, obfuscate: boolean): FleetChip | null {
  const rows = sessionUse(state.sessionId, { root: state.root, nowMs: state.nowMs });
  if (!rows.length && !asked) return null;
  return { machines: fleetMachines(rows, state.nowMs, obfuscate), runs: rows.length };
}

/** VoiceMode.ts names a session state file only for this id shape; anything else is off, as there. */
const VOICE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The engine's own `/effort ultracode` rows say ultracode is on. The legacy session cache is shared; misses use the helper's pure transcript parser. */
export function engineUltracode(state: State): boolean {
  if (!state.transcript || !mtime(state.transcript)) return false;
  const key = `ultracode-${state.session}.txt`;
  const cached = state.cache.text(key)?.trimEnd().split("\t");
  if (cached && cached[1] === state.transcript && mtime(state.transcript) <= mtime(state.cache.path(key)) && /^(on|off)$/.test(cached[0])) return cached[0] === "on";
  const rows = readText(state.transcript);
  if (rows === null) return false;
  const on = ultracodeFromRows(rows.slice(0, rows.lastIndexOf("\n") + 1));
  state.cache.put(key, `${on ? "on" : "off"}\t${state.transcript}\n`);
  return on;
}

/** The engine-only chip, kept for callers of the original export. */
export function ultracode(state: State): string {
  return engineUltracode(state) ? tag(UC.bg, UC.fg, "⚡ULTRACODE") : "";
}

export type SessionModes = { ultracode: boolean; parallel: 1 | 2 | 3 | null; ultrathink?: boolean; fleet?: boolean };
/** This session's fleet use for the FLEET chip (Fleet ISA ISC-1124): one entry per machine, oldest first, and the live run count. */
export type FleetChip = { machines: { host: string; what: string; ageS: number }[]; runs: number; /** The tightest form: the mark alone. */ bare?: boolean };

/**
 * The session's standing modes from the session-shape file the dispatch hook writes (Router ISA F7, R119): one small JSON
 * read per refresh, never a transcript. The read goes through Shape.readSessionShape, the writer's own reader, so the
 * session-id check and the confinement to the shape dir are the same on both sides. Missing, malformed, an unsafe id or a
 * path that leaves the dir all read as nothing on.
 */
export function sessionModes(state: State): SessionModes {
  if (!state.sessionId) return { ultracode: false, parallel: null };
  const dir = state.env.LIFEOS_SESSION_SHAPE_DIR || join(state.root, "MEMORY", "STATE", "session-shape");
  const { ultracode, parallel, ultrathink, fleet } = readSessionShape(state.sessionId, dir);
  return { ultracode, parallel, ...(ultrathink ? { ultrathink: true } : {}), ...(fleet ? { fleet: true } : {}) };
}

/**
 * Voice mode is on for this session (VoiceMode.ts `isOn`): its per-session state file exists. One stat per render, no
 * read. The dir follows the statusline's own env and root, so a fixture never sees the live install.
 */
export function voiceOn(state: State): boolean {
  if (!state.sessionId || !VOICE_ID.test(state.sessionId)) return false;
  const dir = state.env.LIFEOS_VOICE_MODE_DIR || join(state.root, "MEMORY", "STATE", "voice-mode");
  return existsSync(join(dir, `${state.sessionId}.json`));
}

export type DocsChip = { state: "running" | "synced" | "clean" | "flag" | "error"; n: number };
export type ChipModes = { mode?: { chip: string; short: string } | null; ultracode: boolean; ultrathink?: boolean; parallel: number | null; fast?: boolean; voice?: boolean; ghost?: boolean; docs?: DocsChip | null; doctrine?: DoctrineView | null; fleet?: FleetChip | null };

/**
 * This session's doctrine mark (LIFEOS/TOOLS/DoctrineMark.ts, ISA 20261025-doctrine-mark): one small JSON read per
 * render, folded by the module's own view, so the hooks and the line agree on what the three facts mean.
 */
export function doctrineState(state: State): DoctrineView | null {
  const path = doctrinePath(doctrineDir(state.root, state.env), state.sessionId);
  return path && existsSync(path) ? doctrineView(readDoctrine(path), state.nowMs) : null;
}

/**
 * The balance scale and the docs marks' pen, check or cross, in the mark's colour with no badge and no words: orange pen while a "from now on" turn has not yet touched doctrine, green check once a doctrine file was
 * written, red cross when a "from now on" turn ended without one.
 */
export function doctrineChip(d: DoctrineView): string {
  const mark = { writing: GLYPHS.pen, updated: GLYPHS.check, missed: GLYPHS.cross }[d.state];
  const n = d.added ?? 0, abs = Math.abs(n);
  // The startup characters the change added or cut, so growth is seen when it happens (2026-12-05).
  const size = n === 0 ? "" : ` ${n > 0 ? "+" : "-"}${abs < 1000 ? abs : (abs / 1000).toFixed(1).replace(/\.0$/, "") + "k"}`;
  return ` ${mark.color}${GLYPHS.doctrine.glyph} ${mark.glyph}${size}${RESET} `;
}

/**
 * This session's per-turn doc sync result (hooks/MicroIntegrity.hook.ts, ISA 20261024-micro-integrity): one small JSON
 * read per render. Missing, malformed, an unsafe id, or a finished result older than 15 minutes all read as no chip.
 */
export function docsState(state: State): DocsChip | null {
  const path = docsStatePath(state.root, state.sessionId);
  if (!path) return null;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { state?: unknown; updated?: unknown; flags?: unknown; at?: unknown };
    if (typeof j.state !== "string" || !DOCS_STATES.has(j.state)) return null;
    const at = typeof j.at === "string" ? Date.parse(j.at) : NaN;
    // A run killed at its hook timeout never writes a final state, so "running" ages out too.
    if (!Number.isFinite(at) || state.nowMs - at > (j.state === "running" ? DOCS_RUNNING_TTL_MS : DOCS_TTL_MS)) return null;
    const n = j.state === "flag" ? (Array.isArray(j.flags) ? j.flags.length : 0) : Array.isArray(j.updated) ? j.updated.length : 0;
    return { state: j.state as DocsChip["state"], n };
  } catch { return null; }
}

/**
 * The Nerd Font document page and one mark, drawn in the mark's colour with no badge behind them and no words: orange with a pen while docs are being written, green with a check when they are in line, red with a cross
 * when a mismatch is left unaddressed (a flag, or a check that failed). Each glyph is followed by a space, the second cell
 * kitty draws it across; both forms are the same, since there is no text to drop.
 */
export function docsChip(d: DocsChip, _short: boolean): string {
  const mark = { running: GLYPHS.pen, synced: GLYPHS.check, clean: GLYPHS.check, flag: GLYPHS.cross, error: GLYPHS.cross }[d.state];
  return ` ${mark.color}${GLYPHS.doc.glyph} ${mark.glyph}${RESET} `;
}

/**
 * The mode chips, each with its leading space, in a fixed order: `⚡ULTRACODE 🧠 ULTRATHINK ⇶ P3 🖥 FLEET … ↯ FAST 🎤 VOICE 👻 OBFUSCATED`,
 * or `⚡UC 🧠 ⇶P3 ↯ 🎤 👻` in the short form (ULTRATHINK lasts one prompt, Router ISA F20, R211), then the docs chip (document and mark) when this session has a recent result. FAST is Claude Code's per-session fast mode (Router ISA F10, R142); VOICE is
 * this session's voice mode; the ghost shows while obfuscation (Obfuscate.ts: OBS running, or `ob`) hides the account emails.
 */
export function modeChips(m: ChipModes, short: boolean): string {
  // R394: the router mode leads, because it changes who does the work for every chip after it.
  const rm = m.mode ? tag(MODE.bg, MODE.fg, short ? m.mode.short : m.mode.chip, short) : "";
  const uc = m.ultracode ? tag(UC.bg, UC.fg, `⚡${short ? "UC" : "ULTRACODE"}`, short) : "";
  // R211: short, the brain sits flush against ⚡UC (no lead space), so every mode on still fits a 22-column phone row.
  const utTag = m.ultrathink ? tag(UT.bg, UT.fg, `🧠${short ? "" : " ULTRATHINK"}`, short) : "";
  const ut = short && uc && utTag ? utTag.slice(1) : utTag;
  const p = m.parallel ? parallelChip(m.parallel, short) : "";
  // Fleet ISA ISC-1124: right after the level, since `p3` says how hard the work splits and `f` where the parts run.
  const flTag = m.fleet ? fleetChipText(m.fleet, short) : "";
  // Short, it sits flush against the chip before it (as the brain does after ⚡UC), so every mode on still fits 22 columns (ISC-1125).
  const fl = short && flTag && (rm || uc || ut || p) ? flTag.slice(1) : flTag;
  const fast = m.fast ? tag(FAST.bg, FAST.fg, `↯${short ? "" : " FAST"}`, short) : "";
  const voice = m.voice ? tag(VOICE.bg, VOICE.fg, `🎤${short ? "" : " VOICE"}`, short) : "";
  const g = m.ghost ? tag(GHOST.bg, GHOST.fg, `👻${short ? "" : " OBFUSCATED"}`, short) : "";
  const docs = m.docs ? docsChip(m.docs, short) : "";
  // Each mark already ends on a space; the doctrine mark drops its lead space when it follows the docs mark.
  const doctrine = m.doctrine ? (docs ? doctrineChip(m.doctrine).slice(1) : doctrineChip(m.doctrine)) : "";
  return rm + uc + ut + p + fl + fast + voice + g + docs + doctrine;
}

/**
 * The router mode in force (LIFEOS/ROUTER/Mode.ts state file, a `wake:` input): one small JSON read per render, parsed by
 * the writer's own reader. Missing or malformed reads as no mode. The path follows the statusline's own root and env, so a
 * fixture never sees the live install.
 */
export function routerModeChip(state: State): { chip: string; short: string } | null {
  const path = state.env.LIFEOS_ROUTER_MODE_FILE || join(state.root, "MEMORY", "STATE", "router-mode.json");
  try {
    const m = parseRouterMode(JSON.parse(readFileSync(path, "utf8")));
    return m ? { chip: m.chip, short: m.short } : null;
  } catch { return null; }
}

/** Fills the chip text the header and SESSION rows draw: ultracode from the engine rows or the session-shape file, the rest from their own sources. */
export function prepareUltracode(state: State): string {
  invariant(typeof state.ultracode === "string" && typeof state.ultracodeShort === "string", "ultracode chips must be text");
  const modes = sessionModes(state);
  // The small file answers first; the transcript is consulted only when it does not already say on.
  const on = modes.ultracode || engineUltracode(state);
  const ghost = obfuscation({ env: state.env, now: state.nowMs }).on;
  const chips: ChipModes = {
    ultracode: on, ultrathink: modes.ultrathink === true, parallel: modes.parallel, fast: state.fastMode === true, voice: voiceOn(state),
    ghost,
    fleet: fleetSessionChip(state, modes.fleet === true, ghost),
    mode: routerModeChip(state),
    docs: docsState(state),
    doctrine: doctrineState(state),
  };
  state.ultracode = modeChips(chips, false);
  state.ultracodeShort = modeChips(chips, true);
  state.ultracodeTiny = tinyChips(chips);
  return "";
}
