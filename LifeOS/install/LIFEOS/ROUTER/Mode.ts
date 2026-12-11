#!/usr/bin/env bun
/**
 * Mode.ts — router modes (Router ISA F40).
 *
 * A router mode is a second routing card the principal turns on for a while, for example when one vendor's
 * subscription is nearly spent and another has room. A mode is data: the install's router-modes.json names each mode's
 * label, statusline chip, reason for being, whether it holds the Fable judge, and the lines of its card. Turning one on
 * writes one state file holding the mode as it was turned on, and every door reads that one file: the prompt hook prints
 * the card on every prompt, FableRoute and the thinking lane read the Fable hold, the statusline draws the chip, and the
 * route ledger turns each flip into a marker on the /router page. Each flip leaves one row on Replay stream router-mode.
 *
 * A mode is advice plus two switches. It never dispatches work, blocks a tool call, changes the session's model or
 * effort, or edits PREFERENCES, and a model the principal names outranks its card.
 *
 * State: MEMORY/STATE/router-mode.json (LIFEOS_ROUTER_MODE_FILE overrides). Definitions: USER/CONFIG/router-modes.json
 * (LIFEOS_ROUTER_MODES_FILE overrides). A missing or malformed file of either kind reads as no mode on. Under
 * `bun test` the live state is never read unless a test names its own file.
 *
 * Usage: bun LIFEOS/ROUTER/Mode.ts status [--json] | on [name] [--reason "<why now>"] | off | toggle [name] [--reason "<why now>"] | reload | block
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { invariant } from "../TOOLS/Invariant";
import { lifeosPath } from "../TOOLS/Paths";

export const STREAM = "router-mode";
const WRITER = "tool:RouterMode";
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_TEXT = 300;
const MAX_CARD_LINES = 12;
const MAX_CARD_LINE = 600;

/** A mode as the install defines it. */
export interface ModeDef { label: string; chip: string; short: string; why: string; holdFable: boolean; card: string[] }
/** The mode in force: its definition as it stood when it was turned on, with when, why now and who. */
export interface ModeState extends ModeDef { mode: string; since: string; reason: string; by: string }
export interface ModeDefs { default: string | null; modes: Record<string, ModeDef> }
/** One recorded flip. */
export interface Flip { ts: string; mode: string; label: string; on: boolean; reason: string }
type Env = Record<string, string | undefined>;

/** A control character would break a statusline row, and the block's own tag inside a card would close the block early. */
const UNSAFE = /[\x00-\x1f\x7f]|<\/?router-mode/i;
const text = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.trim().length >= min && v.length <= max && !UNSAFE.test(v);

/** A well-formed definition, or null. Pure. */
export function parseDef(raw: unknown): ModeDef | null {
  const d = raw as Partial<ModeDef> | null;
  if (!d || typeof d !== "object") return null;
  if (!text(d.label, 40) || !text(d.chip, 24) || !text(d.short, 8) || !text(d.why, MAX_TEXT) || typeof d.holdFable !== "boolean") return null;
  if (!Array.isArray(d.card) || d.card.length < 1 || d.card.length > MAX_CARD_LINES || !d.card.every((l) => text(l, MAX_CARD_LINE))) return null;
  return { label: d.label, chip: d.chip, short: d.short, why: d.why, holdFable: d.holdFable, card: [...d.card] };
}

/** A well-formed state, or null: anything else reads as no mode on. Pure. */
export function parseState(raw: unknown): ModeState | null {
  const def = parseDef(raw);
  const s = raw as Partial<ModeState> | null;
  if (!def || !s) return null;
  if (typeof s.mode !== "string" || !NAME.test(s.mode) || typeof s.since !== "string" || !Number.isFinite(Date.parse(s.since))) return null;
  if (!text(s.reason, MAX_TEXT, 0) || !text(s.by, 40)) return null;
  return { ...def, mode: s.mode, since: s.since, reason: s.reason.trim(), by: s.by };
}

/** Where the state lives; null under `bun test` with no file named, so a test never reads the install's live mode. */
export function stateFile(env: Env = process.env): string | null {
  if (env.LIFEOS_ROUTER_MODE_FILE) return env.LIFEOS_ROUTER_MODE_FILE;
  if ((env.NODE_ENV ?? process.env.NODE_ENV) === "test") return null;
  return lifeosPath("MEMORY", "STATE", "router-mode.json");
}

export function defsFile(env: Env = process.env): string | null {
  if (env.LIFEOS_ROUTER_MODES_FILE) return env.LIFEOS_ROUTER_MODES_FILE;
  if ((env.NODE_ENV ?? process.env.NODE_ENV) === "test") return null;
  return lifeosPath("USER", "CONFIG", "router-modes.json");
}

function readJson(path: string | null): unknown {
  if (!path) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** The install's modes. A missing or unreadable file is no modes, the setup state, never an error. */
export function readDefs(env: Env = process.env): ModeDefs {
  const j = readJson(defsFile(env)) as { default?: unknown; modes?: unknown } | null;
  const modes: Record<string, ModeDef> = Object.create(null) as Record<string, ModeDef>;
  if (j && j.modes && typeof j.modes === "object") {
    for (const [name, raw] of Object.entries(j.modes as Record<string, unknown>)) {
      const def = NAME.test(name) && Object.hasOwn(j.modes as object, name) ? parseDef(raw) : null;
      if (def) modes[name] = def;
    }
  }
  const names = Object.keys(modes);
  const named = j && typeof j.default === "string" && modes[j.default] ? j.default : null;
  return { default: named ?? (names.length === 1 ? names[0]! : null), modes };
}

/** The mode in force, or null. One small file read; never throws. */
export function activeMode(env: Env = process.env): ModeState | null {
  return parseState(readJson(stateFile(env)));
}

/** The name of the mode in force when it holds the Fable judge and the thinking lane, else null. */
export function fableHold(env: Env = process.env): string | null {
  const m = activeMode(env);
  return m && m.holdFable ? m.mode : null;
}

/** A time in the machine's zone as YYYY-MM-DD HH:mm, 24-hour. */
function clock(iso: string): string {
  const d = new Date(iso);
  const p = (n: number): string => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

/** The block every prompt carries while a mode is on: the mode, since when, why, and its card. Pure over the state. */
export function modeBlock(m: ModeState): string {
  const why = m.why.trim().replace(/[.\s]+$/, "");
  const reason = m.reason ? " Turned on because: " + m.reason.replace(/[.\s]+$/, "") + "." : "";
  return [
    "<router-mode>",
    m.chip + " — " + m.label + " mode is on since " + clock(m.since) + ". " + why + "." + reason,
    "Until the principal turns it off, this card replaces the model lines of PREFERENCES § Routing. A model the principal names still wins, and every safety rule stands.",
    ...m.card.map((l) => "- " + l.trim()),
    "</router-mode>",
    "",
  ].join("\n");
}

export interface FlipDeps {
  env?: Env;
  now?: number;
  /** Writes the flip's Replay row and says whether it landed (nothing returned counts as landed); the real append by default. */
  record?: (flip: Flip & { by: string }) => boolean | void;
  /** Test seam: runs between an off's read of the state and its removal. */
  beforeRemove?: () => void;
}

const NOT_RECORDED = " The flip was not recorded, so the /router page will not mark it.";

function writeState(path: string, state: ModeState): void {
  invariant(path.length > 0, "a router mode state file has a path");
  invariant(parseState(state) !== null, "a router mode is written only when it is well formed");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp." + process.pid;
  writeFileSync(tmp, JSON.stringify(state, null, 1) + "\n");
  renameSync(tmp, path);
}

function recordFlip(flip: Flip & { by: string }): boolean {
  // Loaded on first use: the prompt hook, the statusline and the thinking lane read a mode without loading Replay.
  const { append } = require("../REPLAY/index") as typeof import("../REPLAY/index");
  const r = append({
    writer: WRITER, stream: STREAM, class: "system", kind: flip.on ? "on" : "off", ref: flip.mode, ts: flip.ts,
    data: { mode: flip.mode, label: flip.label, on: flip.on, reason: flip.reason, by: flip.by },
  });
  if (!r.ok && "refused" in r) { console.error("router mode: the record refused the flip: " + r.refused); return false; }
  return true;
}

export type FlipResult = { ok: true; changed: boolean; state: ModeState | null; line: string } | { ok: false; line: string };

/** Turn a mode on: the named one, else the install's default. Turning on the mode already on changes and records nothing. */
export function turnOn(name: string | undefined, reason: string, by: string, deps: FlipDeps = {}): FlipResult {
  const env = deps.env ?? process.env;
  const path = stateFile(env);
  if (!path) return { ok: false, line: "No state file to write: name one with LIFEOS_ROUTER_MODE_FILE." };
  const defs = readDefs(env);
  const names = Object.keys(defs.modes);
  if (names.length === 0) return { ok: false, line: "No router mode is defined yet. Define one in USER/CONFIG/router-modes.json." };
  const pick = name ?? defs.default;
  if (!pick) return { ok: false, line: "Several modes are defined and none is the default. Name one: " + names.join(", ") + "." };
  const def = NAME.test(pick) && Object.hasOwn(defs.modes, pick) ? defs.modes[pick] : undefined;
  if (!def) return { ok: false, line: "No mode named " + pick + ". Defined: " + names.join(", ") + "." };
  const current = activeMode(env);
  if (current && current.mode === pick) return { ok: true, changed: false, state: current, line: statusLine(current) };
  const defsPath = defsFile(env);
  invariant(!defsPath || resolve(defsPath) !== resolve(path), "a router mode's state file is never its definitions file");
  const ts = new Date(deps.now ?? Date.now()).toISOString();
  const record = deps.record ?? recordFlip;
  const state: ModeState = { ...def, mode: pick, since: ts, reason: reason.trim().replace(/\s+/g, " ").slice(0, MAX_TEXT), by };
  // The state first, then the record: a row is only ever written for a flip that happened.
  writeState(path, state);
  let landed = true;
  if (current) landed = record({ ts, mode: current.mode, label: current.label, on: false, reason: "replaced by " + pick, by }) !== false && landed;
  landed = record({ ts, mode: pick, label: def.label, on: true, reason: state.reason, by }) !== false && landed;
  return { ok: true, changed: true, state, line: statusLine(state) + (landed ? "" : NOT_RECORDED) };
}

/** Turn the mode off. With none on, nothing changes and nothing is recorded. */
export function turnOff(by: string, deps: FlipDeps = {}): FlipResult {
  const env = deps.env ?? process.env;
  const path = stateFile(env);
  const current = activeMode(env);
  if (!path || !current) return { ok: true, changed: false, state: null, line: statusLine(null) };
  invariant(path.length > 0, "a router mode state file has a path");
  deps.beforeRemove?.();
  // Removing the file is the flip: an off that finds it already gone lost the race to another off and records nothing.
  try { unlinkSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, changed: false, state: null, line: statusLine(null) };
    throw e;
  }
  const landed = (deps.record ?? recordFlip)({ ts: new Date(deps.now ?? Date.now()).toISOString(), mode: current.mode, label: current.label, on: false, reason: "", by }) !== false;
  return { ok: true, changed: true, state: null, line: statusLine(null) + (landed ? "" : NOT_RECORDED) };
}

/** Off when a mode is on, else on: the named mode or the install's default. */
export function toggle(name: string | undefined, reason: string, by: string, deps: FlipDeps = {}): FlipResult {
  return activeMode(deps.env ?? process.env) ? turnOff(by, deps) : turnOn(name, reason, by, deps);
}

/**
 * Load the mode's current definition into the state, keeping when it was turned on, why and by whom. An edit to a card or
 * a chip is not a flip, so nothing is recorded. With none on, or a mode no longer defined, nothing changes.
 */
export function reload(deps: FlipDeps = {}): FlipResult {
  const env = deps.env ?? process.env;
  const path = stateFile(env);
  const current = activeMode(env);
  if (!path || !current) return { ok: true, changed: false, state: null, line: statusLine(null) };
  const def = readDefs(env).modes[current.mode];
  if (!def) return { ok: false, line: "The mode that is on, " + current.mode + ", is no longer defined; it stays as it was turned on." };
  const state: ModeState = { ...def, mode: current.mode, since: current.since, reason: current.reason, by: current.by };
  const changed = JSON.stringify(state) !== JSON.stringify(current);
  if (changed) writeState(path, state);
  return { ok: true, changed, state, line: statusLine(state) };
}

/** One line a person reads. */
export function statusLine(m: ModeState | null): string {
  if (!m) return "Router mode: none. Routing follows PREFERENCES § Routing.";
  return m.short + " " + m.label + " mode is on since " + clock(m.since) + (m.reason ? " (" + m.reason + ")" : "") + "." + (m.holdFable ? " The Fable judge is held and the thinking lane answers Opus." : "");
}

/** The recorded flips since a time, oldest first, from Replay. */
export function flips(sinceMs: number): Flip[] {
  const { scan } = require("../REPLAY/index") as typeof import("../REPLAY/index");
  const out: Flip[] = [];
  for (const r of scan({ streams: [STREAM], classes: ["system"], fromDate: new Date(sinceMs).toISOString().slice(0, 10) }).rows) {
    const d = r.data as Partial<Flip> | null;
    if (!d || typeof d.mode !== "string" || !NAME.test(d.mode) || typeof d.on !== "boolean" || typeof r.ts !== "string") continue;
    if (Date.parse(r.ts) < sinceMs) continue;
    out.push({ ts: r.ts, mode: d.mode, label: text(d.label, 40) ? d.label : d.mode, on: d.on, reason: typeof d.reason === "string" ? d.reason.slice(0, MAX_TEXT) : "" });
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}

if (import.meta.main) {
  const USAGE = 'usage: Mode.ts status [--json] | on [name] [--reason "<why now>"] | off | toggle [name] [--reason "<why now>"] | reload | block';
  const bad = (why: string): never => { console.error(why + "\n" + USAGE); process.exit(2); };
  let parsed: { values: { reason?: string; json?: boolean }; positionals: string[] };
  // Strict: an unknown flag, or a flag standing where --reason's value belongs, is refused, never read as something else.
  try { parsed = parseArgs({ args: process.argv.slice(2), allowPositionals: true, strict: true, options: { reason: { type: "string" }, json: { type: "boolean", default: false } } }); }
  catch (e) { parsed = bad((e as Error).message); }
  const [cmd = "status", name, ...extra] = parsed.positionals;
  if (extra.length) bad("too many arguments: " + extra.join(" "));
  const reason = parsed.values.reason ?? "";
  const takesName = cmd === "on" || cmd === "toggle";
  if (name !== undefined && !takesName) bad(cmd + " takes no name");
  if (reason && !takesName) bad(cmd + " takes no --reason");
  const done = (r: FlipResult): void => { console.log(r.line); process.exit(r.ok ? 0 : 1); };
  if (cmd === "status") {
    const m = activeMode();
    const defs = readDefs();
    if (parsed.values.json) console.log(JSON.stringify({ on: !!m, mode: m, defined: Object.keys(defs.modes), default: defs.default }));
    else console.log(statusLine(m));
  } else if (cmd === "on") done(turnOn(name, reason, "principal"));
  else if (cmd === "off") done(turnOff("principal"));
  else if (cmd === "toggle") done(toggle(name, reason, "principal"));
  else if (cmd === "reload") done(reload());
  else if (cmd === "block") { const m = activeMode(); if (m) process.stdout.write(modeBlock(m)); }
  else bad("unknown command: " + cmd);
}
