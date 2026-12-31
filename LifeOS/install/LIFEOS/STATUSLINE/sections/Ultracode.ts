import { closeSync, existsSync, openSync, readFileSync, readSync as readFd, statSync } from "node:fs";
import { join } from "node:path";
import { MIND_VENDOR, readMinds, type Minds } from "../../ROUTER/Minds";
import { readSessionShape } from "../../ROUTER/Shape";
import { invariant } from "../../TOOLS/Invariant";
import { obfuscation } from "../../TOOLS/Obfuscate";
import { ultracodeFromRows } from "../../TOOLS/UltracodeState";
import { sessionUse, type UseRow } from "../../FLEET/lib/use";
import { parseState as parseRouterMode } from "../../ROUTER/Mode";
import { RESET } from "../Ansi";
import { GLYPHS } from "../Glyphs";
import { mtime } from "../Cache";
import { docsStatePath, type State } from "../State";
import { doctrineDir, doctrinePath, doctrineView, readDoctrine, type DoctrineView } from "../../TOOLS/DoctrineMark";
import { isMuted, isOn, speechStanding, type SpeechStanding } from "../../TOOLS/VoiceMode";
import { phoneCallActive } from "../../RELAY/bridge/call-active";
import { getNotificationChannel } from "../../../hooks/lib/notification-channel";
import { readSync, syncDir, syncPath, syncView, type SyncView } from "../../TOOLS/lib/IsaSync";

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
/** The speech chip (Router ISA R477), drawn only while voice mode is on or the voice is silenced; a session that answers in text draws none. */
const SPEECH: Partial<Record<SpeechStanding, Tone & { icon: string; text: string }>> = {
  always: { bg: [190, 18, 60], fg: [255, 228, 230], icon: "🎤", text: "VOICE" },
  muted: { bg: [127, 29, 29], fg: [254, 226, 226], icon: "🔇", text: "MUTED" },
  call: { bg: [120, 53, 15], fg: [254, 243, 199], icon: "📞", text: "SILENT ON CALL" },
};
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
/** Router ISA F46 (R435): the thinking-skills chip, a magenta no other chip uses. */
const THINKING: Tone = { bg: [134, 25, 143], fg: [250, 232, 255] };
type RGB = [number, number, number];
/**
 * Router ISA R452: each second mind wears its maker's brand. Anthropic is Claude's clay with Anthropic's near-black ink; OpenAI is its own black on white; Google is the
 * Gemini sparkle's blue-to-violet-to-rose gradient, laid across the tag one cell at a time; xAI is its own white on black (R505).
 */
export const MIND_BRAND: Record<"anthropic" | "openai" | "google" | "xai", { stops: RGB[]; fg: RGB }> = {
  anthropic: { stops: [[217, 119, 87]], fg: [20, 20, 19] },
  openai: { stops: [[255, 255, 255]], fg: [0, 0, 0] },
  google: { stops: [[71, 150, 227], [145, 119, 199], [202, 102, 115]], fg: [255, 255, 255] },
  xai: { stops: [[0, 0, 0]], fg: [255, 255, 255] },
};
/** The colour at t (0..1) along a run of stops. */
function stopAt(stops: RGB[], t: number): RGB {
  if (stops.length === 1) return stops[0];
  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x)), f = x - i;
  return stops[i].map((c, k) => Math.round(c + (stops[i + 1][k] - c) * f)) as RGB;
}
/** A tag whose background runs through the stops cell by cell; one stop draws exactly as `tag` does. */
const brandTag = (stops: RGB[], fg: RGB, text: string, short = false): string => {
  if (stops.length === 1) return tag(stops[0], fg, text, short);
  const cells = [...(short ? text : ` ${text} `)];
  return ` ${cells.map((ch, i) => `\x1b[48;2;${stopAt(stops, cells.length === 1 ? 0 : i / (cells.length - 1)).join(";")}m\x1b[1;38;2;${fg.join(";")}m${ch}`).join("")}${RESET}`;
};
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
 * The thinking chip (Router ISA F46, R435): `✦ FirstPrinciples·Council +1` long, two names at most and then the rest counted; `✦3`, the count, short.
 * Nothing recorded draws nothing.
 */
export function thinkingChip(skills: string[], short: boolean): string {
  if (!skills.length) return "";
  if (short) return tag(THINKING.bg, THINKING.fg, `✦${skills.length}`, true);
  return tag(THINKING.bg, THINKING.fg, `✦ ${skills.slice(0, 2).join("·")}${skills.length > 2 ? ` +${skills.length - 2}` : ""}`);
}

/**
 * The minds chips (R435, R452): one tag per model in its maker's brand colours, the first carrying `◈`. Long, each model in
 * upper case (`◈ NEON`  `FABLE`), a running one followed by `…` and a failed one by `!`; short, each model's initial in its
 * own colours, flush (`◈NF`). Nothing recorded draws nothing.
 */
export function mindsChip(minds: Minds["minds"], short: boolean): string {
  if (!minds.length) return "";
  const mark = { running: "…", ok: "", failed: "!" };
  return minds.map((m, i) => {
    const brand = MIND_BRAND[MIND_VENDOR[m.name]];
    const name = short ? m.name[0] : `${m.name.toUpperCase()}${mark[m.state]}`;
    const t = brandTag(brand.stops, brand.fg, i === 0 ? (short ? `◈${name}` : `◈ ${name}`) : name, short);
    return short && i > 0 ? t.slice(1) : t;
  }).join("");
}

/**
 * The tightest chip form, the last resort on a very narrow pane (ISC-1125): the short chips with no space between them,
 * since each is its own coloured tag, and FLEET as its mark alone.
 */
export function tinyChips(m: ChipModes): string {
  // The docs and doctrine marks and the thinking and minds chips are passing notes, so the tightest form leaves them out.
  return modeChips({ ...m, docs: null, doctrine: null, sync: null, thinking: [], minds: [], ...(m.fleet ? { fleet: { machines: [], runs: 0, bare: true } } : {}) }, true).replace(/ (?=\x1b\[48;2;)/g, "");
}

/** This session's FLEET chip: shown while the session asked for the fleet (Router R425) or has a live use row; null otherwise. */
export function fleetSessionChip(state: State, asked: boolean, obfuscate: boolean): FleetChip | null {
  const rows = sessionUse(state.sessionId, { root: state.root, nowMs: state.nowMs });
  if (!rows.length && !asked) return null;
  return { machines: fleetMachines(rows, state.nowMs, obfuscate), runs: rows.length };
}

/** The incremental cache line: `on|off \t transcript path \t byte offset already folded in`. */
function parseEngineCache(raw: string | null, transcript: string): { on: boolean; offset: number } | null {
  if (raw === null) return null;
  const [verdict, path, offset] = raw.trimEnd().split("\t");
  if ((verdict !== "on" && verdict !== "off") || path !== transcript || !/^\d+$/.test(offset ?? "")) return null;
  return { on: verdict === "on", offset: Number(offset) };
}

/**
 * The engine's own `/effort ultracode` rows say ultracode is on. The session cache stores the verdict with the byte
 * offset it has folded in, so a render reads only what was appended since the last one (a transcript can be over a
 * gigabyte, and the statusline renders every few seconds); the first scan streams the file in 1 MiB chunks instead
 * of loading it, and a row still being written is left for the next render.
 */
export function engineUltracode(state: State): boolean {
  if (!state.transcript || !mtime(state.transcript)) return false;
  let size: number;
  try {
    const st = statSync(state.transcript);
    if (!st.isFile()) return false;
    size = st.size;
  } catch { return false; }
  const key = `ultracode-${state.session}.txt`;
  let cached = parseEngineCache(state.cache.text(key), state.transcript);
  if (cached && cached.offset > size) cached = null; // truncated or replaced: fold from the start
  if (cached && cached.offset === size) return cached.on;
  let on = cached ? cached.on : false;
  let pos = cached ? cached.offset : 0;
  let foldedTo = pos;
  let fd: number;
  try { fd = openSync(state.transcript, "r"); } catch { return on; }
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let carry: Buffer = Buffer.alloc(0);
    while (pos < size) {
      const len = Math.min(chunk.length, size - pos);
      let got = 0;
      while (got < len) {
        const n = readFd(fd, chunk, got, len - got, pos + got);
        if (n <= 0) break;
        got += n;
      }
      if (got <= 0) break;
      pos += got;
      const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, got)]) : chunk.subarray(0, got);
      const last = data.lastIndexOf(10);
      if (last < 0) { carry = Buffer.from(data); continue; } // one line longer than a chunk: hold it
      on = ultracodeFromRows(data.subarray(0, last + 1).toString("utf8"), on);
      foldedTo = pos - (data.length - (last + 1));
      carry = Buffer.from(data.subarray(last + 1));
    }
  } finally { closeSync(fd); }
  state.cache.put(key, `${on ? "on" : "off"}\t${state.transcript}\t${foldedTo}\n`);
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
 * How this session speaks, from the facts the voice hook and the voice server act on, each through its own reader: the
 * channel, the phone-call hold, the mute and voice mode. The paths follow the statusline's own env and root, so a
 * fixture never sees the live install. A session with no id has no voice of its own, so it draws no chip.
 */
export function speechState(state: State): SpeechStanding | null {
  if (!state.sessionId) return null;
  const at = (name: string): string => join(state.root, "MEMORY", "STATE", name);
  return speechStanding({
    desktop: getNotificationChannel(state.env) === "desktop",
    onCall: phoneCallActive(at("phone-call-active.json"), state.nowMs) !== null,
    muted: isMuted(at("voice-mute.json")),
    voiceMode: isOn(state.sessionId, state.env.LIFEOS_VOICE_MODE_DIR || at("voice-mode")),
  });
}

export type DocsChip = { state: "running" | "synced" | "clean" | "flag" | "error"; n: number };
export type ChipModes = { mode?: { chip: string; short: string } | null; ultracode: boolean; ultrathink?: boolean; parallel: number | null; fast?: boolean; /** How the session speaks; a text session and null draw no chip. */ speech?: SpeechStanding | null; ghost?: boolean; docs?: DocsChip | null; doctrine?: DoctrineView | null; sync?: SyncView | null; fleet?: FleetChip | null; /** F46: the thinking skills this turn ran, in order. */ thinking?: string[]; /** F46: the second minds this turn used, with their state. */ minds?: Minds["minds"] };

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
 * This session's ISA and repo sync (LIFEOS/TOOLS/lib/IsaSync.ts, written by IsaCodeSyncGate at every Stop): one small
 * JSON read per render, folded by the module's own view.
 */
export function syncState(state: State): SyncView | null {
  const path = syncPath(syncDir(state.root, state.env), state.sessionId);
  return path ? syncView(readSync(path), state.nowMs) : null;
}

/**
 * The sync marks, in the docs marks' style: the word ISA with a green check when the ISA tells the
 * truth about this session's work, a red cross when it is owed, nothing when no ISA governs it (the word, since a glyph
 * read as the docs page beside it); then a git branch with a
 * green check when every commit is pushed and every file committed, or amber counts: `●N` files not committed, `↑N`
 * commits not pushed. When git could not say (no upstream, an error) the branch is not drawn: unknown is never green.
 */
export function syncChip(v: SyncView): string {
  const isaMark = v.isa === "owed" ? GLYPHS.cross : GLYPHS.check;
  const isa = v.isa ? ` ${isaMark.color}ISA ${isaMark.glyph}${RESET}` : "";
  let repo = "";
  if (v.ahead !== null && v.dirty !== null) {
    const clean = v.ahead === 0 && v.dirty === 0;
    const counts = [v.dirty ? `●${v.dirty}` : "", v.ahead ? `↑${v.ahead}` : ""].filter(Boolean).join(" ");
    repo = ` ${clean ? GLYPHS.check.color : GLYPHS.pen.color}${GLYPHS.repo.glyph} ${clean ? GLYPHS.check.glyph : counts}${RESET}`;
  }
  return isa || repo ? `${isa}${repo} ` : "";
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
 * The mode chips, each with its leading space, in a fixed order: `⚡ULTRACODE 🧠 ULTRATHINK ⇶ P3 🖥 FLEET … ✦ SKILLS ◈ MINDS ↯ FAST 🎤 VOICE 👻 OBFUSCATED`,
 * or `⚡UC 🧠 ⇶P3 ↯ 🎤 👻` in the short form (ULTRATHINK lasts one prompt, Router ISA F20, R211), then the docs chip (document and mark) when this session has a recent result. FAST is Claude Code's per-session fast mode (Router ISA F10, R142); the VOICE place
 * is the speech chip (R477): VOICE, MUTED or SILENT ON CALL, and nothing for a session that answers in text; the ghost shows while obfuscation (Obfuscate.ts: OBS running, or `ob`) hides the account emails.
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
  // F46: this turn's thinking skills and second minds, right after the fleet and before FAST. Short, each sits flush against the chip before it, as the fleet chip does.
  const thTag = thinkingChip(m.thinking ?? [], short), miTag = mindsChip(m.minds ?? [], short);
  const lead = rm || uc || ut || p || fl;
  const th = short && thTag && lead ? thTag.slice(1) : thTag;
  const mi = short && miTag && (lead || thTag) ? miTag.slice(1) : miTag;
  const fast = m.fast ? tag(FAST.bg, FAST.fg, `↯${short ? "" : " FAST"}`, short) : "";
  const sp = m.speech ? SPEECH[m.speech] : null;
  const voice = sp ? tag(sp.bg, sp.fg, short ? sp.icon : `${sp.icon} ${sp.text}`, short) : "";
  const g = m.ghost ? tag(GHOST.bg, GHOST.fg, `👻${short ? "" : " OBFUSCATED"}`, short) : "";
  const docs = m.docs ? docsChip(m.docs, short) : "";
  // Each mark already ends on a space; the doctrine mark drops its lead space when it follows the docs mark.
  const doctrine = m.doctrine ? (docs ? doctrineChip(m.doctrine).slice(1) : doctrineChip(m.doctrine)) : "";
  // The sync marks follow the other marks, and drop their lead space after one, as the doctrine mark does.
  const syncText = m.sync ? syncChip(m.sync) : "";
  const sync = syncText && (docs || doctrine) ? syncText.slice(1) : syncText;
  return rm + uc + ut + p + fl + th + mi + fast + voice + g + docs + doctrine + sync;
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

/**
 * This session's thinking skills and second minds (Router ISA F46): one small JSON read per render through Minds.readMinds, the
 * writer's own reader. The folder follows the statusline's env and root, so a fixture never sees the live install. Nothing
 * recorded, a missing or torn file and an unsafe id all read as no chip.
 */
export function thinkingAndMinds(state: State): { thinking: string[]; minds: Minds["minds"] } {
  if (!state.sessionId) return { thinking: [], minds: [] };
  const { skills, minds } = readMinds(state.sessionId, state.env.LIFEOS_SESSION_MINDS_DIR || join(state.root, "MEMORY", "STATE", "session-minds"));
  return { thinking: skills, minds };
}

/** Fills the chip text the header and SESSION rows draw: ultracode from the engine rows or the session-shape file, the rest from their own sources. */
export function prepareUltracode(state: State): string {
  invariant(typeof state.ultracode === "string" && typeof state.ultracodeShort === "string", "ultracode chips must be text");
  const modes = sessionModes(state);
  // The small file answers first; the transcript is consulted only when it does not already say on.
  const on = modes.ultracode || engineUltracode(state);
  const ghost = obfuscation({ env: state.env, now: state.nowMs }).on;
  const chips: ChipModes = {
    ultracode: on, ultrathink: modes.ultrathink === true, parallel: modes.parallel, fast: state.fastMode === true, speech: speechState(state),
    ghost,
    fleet: fleetSessionChip(state, modes.fleet === true, ghost),
    mode: routerModeChip(state),
    ...thinkingAndMinds(state),
    docs: docsState(state),
    doctrine: doctrineState(state),
    sync: syncState(state),
  };
  state.ultracode = modeChips(chips, false);
  state.ultracodeShort = modeChips(chips, true);
  state.ultracodeTiny = tinyChips(chips);
  return "";
}
