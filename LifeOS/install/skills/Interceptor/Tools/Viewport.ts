#!/usr/bin/env bun
/**
 * Viewport — width-exact probes and screenshots in the Interceptor test profile.
 *
 * One browser, one window: everything runs in a tab of the pinned test context's existing window
 * (INTERCEPTOR_TEST_CONTEXT_ID), through the `interceptor` CLI. No second Chrome, no separate profile, no CDP
 * port, and no window of any kind: this tool never opens, moves, focuses or closes a window, and resizes one only as
 * the next bullet but one says (a Fleet machine's headless window, never a lit display's)
 * (a window opened in front of the principal's screen interrupts their work). OneBrowser.test.ts fails if it ever does again.
 *
 * - The test window stays where INTERCEPTOR_TEST_WINDOW_BOUNDS puts it, at its size.
 *   Every width, wide or phone, is reached by zooming the probe tab's host and loading the page fresh at that
 *   zoom, so its CSS viewport (`innerWidth`) is the asked width from the first layout; media queries and layout
 *   respond as they do on a screen that wide, and it works whether or not the window is painting (a zoom change
 *   on an already-loaded page does not re-lay out in a covered or locked window). Chrome zooms 25%–500%, so
 *   the reachable widths are the window's own CSS width / 5 up to its width / 0.25 (a 1500 px window: 300–6000).
 *   A width outside that fails (exit 13); no window is opened to reach it. The reported width is measured
 *   `innerWidth`, never the asked one. The CSS viewport height is the window's height at that zoom, measured
 *   and reported; there is no --height for probe or --pixel. One exception, set only by a --host run (ViewportHost.ts
 *   hostEnv, INTERCEPTOR_VIEWPORT_PHONE_HEIGHT): a phone width (under 500 px) on that machine's headless window would
 *   keep the window's height divided by the zoom, so the run makes the window as tall as the phone
 *   height needs at that zoom, and puts the home height back for every other width and on exit (Fleet ISC-245).
 * - The probe tab is made the test window's showing tab (`tab switch`, which only changes the window's active
 *   tab: no raise, no focus) so it lays out and paints for real when the window is on screen, and
 *   `interceptor tab keepalive` keeps it rendering when the window is not painting. Every run asserts the page
 *   reads visible and rAF is ticking before it reports anything, and exits non-zero when it is not.
 * - On exit, normal or by signal, the run puts back the zoom of the probe host and the tab the window was
 *   showing, then closes its own tab. A run killed outright (SIGKILL) leaves a journal that the next run reads
 *   and undoes first. Each width step and the end of the run check that the context's windows are the same set,
 *   the test window has the same bounds and focus state; a change fails the run (exit 14).
 *
 * - Devices: INTERCEPTOR_VIEWPORT_DEVICES in preferences.env names the screens the principal reads on, as
 *   "name=width[:touch],…" (default "desktop=1440,phone=390:touch"). `shot` with no --width shoots every one of
 *   them, so a layout check covers the principal's real screens without anyone remembering their sizes (a layout
 *   checked only at one phone width can still break on another device the principal reads on). A width is a device name, "devices" (all of them), or a number.
 * - Touch: a touch device, any width under 500 px, "N:touch" or --touch is laid out as a touch screen. Chrome on
 *   a Mac answers (hover: hover) and (pointer: fine), so rules a phone applies never fired here; after each load
 *   the run rewrites those conditions in the page's stylesheets so they match as they do on a phone, and reports
 *   how many it rewrote and how many stylesheets it could not read (cross-origin). Script that asks matchMedia
 *   for hover or pointer still gets the Mac's answer.
 *
 * Usage:
 *   Viewport.ts check
 *   Viewport.ts devices
 *   Viewport.ts <any of the above> --host <machine>   (run in that Fleet machine's own test browser: ViewportHost.ts)
 *   Viewport.ts probe <url> --widths 1440,390|devices|<name,…> --expr '<js>'|@file [--touch]
 *   Viewport.ts shot  <url> --out <path> [--width 390|<name>|devices] [--touch] [--before '<js>'|@file] [--full | --pixel] [--require-opaque] [--settle 800] [--render-wait 30000] [--height <crop px>]
 *
 * shot with one width writes --out. With several (no --width, or "devices") the first device is written to --out
 * and each other one beside it as <out stem>-<device>.<ext>; every path is printed.
 * probe prints JSON: { url, lifecycle: { visibility, rafTicksPerSecond }, results: [{ width, height, value }] }.
 * --expr is a bare expression or a zero-arg function; a returned Promise is awaited.
 * shot prints the saved path and refuses a page that did not render (exit 15): an error page, an HTTP error status, or a
 * part of the captured area still saying it is loading (aria-busy, or a "Loading…" label) after --render-wait ms
 * (default 30000; 0 skips the wait, never the error check). It refuses a blank frame too (same check as Capture.sh); a DOM shot turns backdrop-filter off
 * in the page first, and --require-opaque also refuses (exit 12) a DOM shot whose mean alpha below the first 300 px is
 * under 0.9, for a page with a solid root background that must come back opaque (a blank body under a drawn header). Default is a DOM
 * render (--height crops it, default the viewport height; --full keeps the whole page); --pixel is the
 * compositor frame (canvas, video and form state exactly as painted) of the test window's viewport at device
 * resolution, and needs the test window uncovered on a lit, unlocked display.
 *
 * Exit: 0 ok · 2 usage · 3 test context unavailable · 4 lifecycle not live · 5 page error
 *       · 10 Codex sandbox · 12 blank screenshot · 13 width out of reach · 15 page did not render
 *       · 14 test window changed during the run, or its showing tab or zoom could not be put back
 *       · other non-zero: PreflightIsolation.sh's own code.
 */

import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, readdirSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { serveFilePage } from "./LocalPage";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { pngStats } from "./PngStats.ts";

// Codex's macOS sandbox blocks the desktop services this command requires.
if (process.env.CODEX_SANDBOX === "seatbelt") {
  console.error("[Viewport] Codex sandbox blocks macOS desktop services. Re-run through approved execution outside the sandbox; no browser was launched.");
  process.exit(10);
}

const TOOLS = import.meta.dir;
const PREFS = join(getClaudeDir(),
  "LIFEOS", "USER", "CUSTOMIZATIONS", "SKILLS", "Interceptor", "preferences.env");
/** Below this width a page is laid out as a phone: overlay scrollbars, so the desktop scrollbar is hidden. */
const PHONE_BELOW = 500;
/** Chrome's page zoom range (chrome.tabs.setZoom clamps to it). */
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;
const MIN_STDDEV = Number(process.env.INTERCEPTOR_MIN_STDDEV ?? 0.017);

/**
 * The window height (outer, px) that gives a page `cssHeight` CSS px of viewport at `zoom`. The window's own chrome (the
 * tab strip a headless window still has) is the same px at any zoom; only the page area under it is scaled by the zoom
 * that makes the width. For example, zooming by a factor of four gives the page a quarter of its original CSS height
 * unless the window is made taller. Pure.
 */
export function windowHeightFor(cssHeight: number, zoom: number, chromeHeight: number): number {
  return Math.ceil(cssHeight * zoom) + chromeHeight;
}

/** A screen a page is checked on: a CSS viewport width, and whether it is a touch screen. */
export interface Device { name: string; width: number; touch: boolean }
/** The screens checked when INTERCEPTOR_VIEWPORT_DEVICES is unset. */
export const DEFAULT_DEVICES = "desktop=1440,phone=390:touch";

/** Parses "name=width[:touch],…", the INTERCEPTOR_VIEWPORT_DEVICES value. Throws on a malformed or repeated entry. */
export function parseDevices(spec: string): Device[] {
  const out = spec.split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const m = /^([a-z][a-z0-9-]*)=(\d+)(:touch)?$/i.exec(entry);
    if (!m || !(Number(m[2]) > 0)) throw new Error(`bad device "${entry}": want name=width or name=width:touch`);
    return { name: m[1], width: Number(m[2]), touch: Boolean(m[3]) };
  });
  if (!out.length) throw new Error("no devices given");
  if (new Set(out.map((d) => d.name)).size !== out.length) throw new Error("device names must be unique");
  return out;
}

/**
 * The screens a --width or --widths value names: each item a device name, "devices" (all of them), or a bare
 * width with an optional ":touch". A bare width under PHONE_BELOW is a phone, so it is touch. Throws on anything else.
 */
export function resolveTargets(arg: string, devices: Device[], touch = false): Device[] {
  const out = arg.split(",").map((s) => s.trim()).filter(Boolean).flatMap((item): Device[] => {
    if (item === "devices") return devices;
    const named = devices.find((d) => d.name === item);
    if (named) return [named];
    const m = /^(\d+)(:touch)?$/.exec(item);
    if (!m || !(Number(m[1]) > 0)) throw new Error(`"${item}" is neither a width nor a device (${devices.map((d) => d.name).join(", ")})`);
    return [{ name: m[1], width: Number(m[1]), touch: Boolean(m[2]) || Number(m[1]) < PHONE_BELOW }];
  });
  if (!out.length) throw new Error("no widths given");
  return touch ? out.map((d) => ({ ...d, touch: true })) : out;
}

/** Where a device's shot goes when a run shoots several: the first at `out`, the rest beside it, named for the device. */
export function shotPath(out: string, device: Device, index: number): string {
  if (index === 0) return out;
  const dot = out.lastIndexOf(".");
  return dot > out.lastIndexOf("/") ? `${out.slice(0, dot)}-${device.name}${out.slice(dot)}` : `${out}-${device.name}`;
}

/**
 * Run in the page: makes hover and pointer media conditions match as they do on a touch screen, by rewriting them
 * in every stylesheet the page may read. Returns how many conditions changed and how many stylesheets were unreadable.
 */
export const TOUCH_LAYOUT_JS = `(() => {
  const YES = "(min-width: 0px)", NO = "(max-width: 0px)";
  const sub = (t) => t
    .replace(/\\(\\s*(any-)?hover\\s*:\\s*none\\s*\\)/gi, YES).replace(/\\(\\s*(any-)?pointer\\s*:\\s*coarse\\s*\\)/gi, YES)
    .replace(/\\(\\s*(any-)?hover\\s*:\\s*hover\\s*\\)/gi, NO).replace(/\\(\\s*(any-)?pointer\\s*:\\s*fine\\s*\\)/gi, NO)
    .replace(/\\(\\s*(any-)?hover\\s*\\)/gi, NO);
  let rewritten = 0, unreadable = 0;
  const fix = (media) => { if (!media || !media.mediaText) return; const was = media.mediaText, now = sub(was); if (now !== was) { media.mediaText = now; rewritten++; } };
  const walk = (rules) => { for (const r of rules) { fix(r.media); if (r.cssRules) walk(r.cssRules); } };
  for (const sheet of document.styleSheets) { try { fix(sheet.media); walk(sheet.cssRules); } catch { unreadable++; } }
  return { rewritten, unreadable };
})()`;
/**
 * Run in the page before a DOM-render capture: turns off backdrop-filter. A backdrop filter in view can prevent the rest of the page from painting in a DOM capture. The DOM render paints no blur of its own, so
 * a capture loses nothing it could show. --pixel is the compositor's frame and keeps the blur.
 */
export const FLAT_BACKDROP_JS = `(() => {
  const style = document.createElement("style");
  style.id = "__viewport_flat_backdrop";
  style.textContent = "*, *::before, *::after { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }";
  document.head.appendChild(style);
})()`;

/**
 * Whether a DOM-render capture came back mostly see-through below its first 300 px. The DOM render leaves what it did
 * not draw transparent, so a rendered page with a solid root background is opaque there and a blank body under a drawn
 * header stays transparent. Only `--require-opaque` asks for this
 * check: a site whose body really is transparent would trip it. Pure.
 */
export const BLANK_BELOW_ALPHA = 0.9;
export function isBlankBody(meanAlphaBelowTop: number): boolean {
  return meanAlphaBelowTop < BLANK_BELOW_ALPHA;
}
const LOCK_DIR = join(homedir(), ".local", "share", "interceptor", "viewport-locks");
/** What a run changed and has not yet put back; read and undone by the next run after a SIGKILL. */
const JOURNAL = join(LOCK_DIR, "restore.json");

function die(msg: string, code = 1): never {
  console.error(`[Viewport] ${msg}`);
  process.exit(code);
}

function fail(msg: string, exit: number): Error {
  return Object.assign(new Error(msg), { exit });
}

function prefsValue(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  if (!existsSync(PREFS)) return undefined;
  const m = readFileSync(PREFS, "utf8").match(new RegExp(`^\\s*(?:export\\s+)?${key}=["']?([^"'\\n]*)`, "m"));
  return m?.[1]?.trim() || undefined;
}

// --host <machine>: the run goes to that Fleet machine's own test browser instead (ViewportHost.ts, Fleet ISA F17). The
// import path is computed, so the bundle of this file a machine runs never carries the host code.
// INTERCEPTOR_VIEWPORT_HOST in the environment is the same flag for a run that names no machine: a caller sets it once and
// every Viewport run under it runs on the selected host. With it unset, a run a
// scheduled job started (LIFEOS_NOTIFICATION_CHANNEL=headless) goes to `fleet` by itself when this machine has a Fleet
// roster: nothing unattended opens a tab in this machine's test window (Fleet ISA ISC-266). `local`, or an empty value,
// is the one way such a run stays here. `devices` opens nothing and always runs here. A file:// page, which only this
// machine can read, and a roster that cannot be read both end the run: neither ever falls back to this machine's window.
const HOST_FLAG = process.argv.includes("--host");
const HOST_RAW = process.env.INTERCEPTOR_VIEWPORT_HOST;
const HOST_NAMED = HOST_RAW === undefined || HOST_RAW.trim() === "local" ? "" : HOST_RAW.trim();
const UNATTENDED = HOST_RAW === undefined && process.env.LIFEOS_NOTIFICATION_CHANNEL === "headless";
if (import.meta.main && (HOST_FLAG || ((HOST_NAMED || UNATTENDED) && process.argv[2] !== "devices"))) {
  // A machine-side bundle carries no host code: an unattended run there finds no module and runs in its own browser.
  let host: any;
  try { host = await import(join(import.meta.dir, "ViewportHost.ts")); } catch (e) { if (HOST_FLAG || HOST_NAMED) throw e; }
  let name = HOST_NAMED;
  if (host && !HOST_FLAG && !name) {
    const fleet = host.fleetState();
    if (fleet === "broken") die("the Fleet roster cannot be read, and an unattended run never falls back to this machine's test window; fix the roster, or set INTERCEPTOR_VIEWPORT_HOST=local to run here", 3);
    if (fleet === "some") name = host.ANY_MACHINE;
  }
  if (host && (HOST_FLAG || name)) {
    if (!HOST_FLAG && process.argv.slice(3).some((a) => /^file:/i.test(a))) die("a file:// page opens only in this machine's test window, which an unattended run never drives; set INTERCEPTOR_VIEWPORT_HOST=local to run it here", 3);
    const argv = HOST_FLAG ? process.argv.slice(2) : [...process.argv.slice(2), "--host", name];
    process.exit(await host.hostMain(argv, host.hostEnv(prefsValue("INTERCEPTOR_VIEWPORT_DEVICES") ?? DEFAULT_DEVICES), { fleet: prefsValue("INTERCEPTOR_VIEWPORT_FLEET") }));
  }
}

const CTX = prefsValue("INTERCEPTOR_TEST_CONTEXT_ID") ?? die("INTERCEPTOR_TEST_CONTEXT_ID unset in preferences.env; refusing (never the working profile).", 3);
const DEVICES: Device[] = (() => {
  try { return parseDevices(prefsValue("INTERCEPTOR_VIEWPORT_DEVICES") ?? DEFAULT_DEVICES); }
  catch (e: any) { return die(`INTERCEPTOR_VIEWPORT_DEVICES: ${e.message}`, 2); }
})();
/**
 * The CSS px height a phone width (under PHONE_BELOW) gets, set only by a --host run (ViewportHost.ts hostEnv) on a
 * Fleet machine's headless test window, which nobody looks at. Unset, the window is never resized: a lit display's test
 * window keeps its size.
 */
const PHONE_HEIGHT: number | undefined = (() => {
  const v = prefsValue("INTERCEPTOR_VIEWPORT_PHONE_HEIGHT");
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < 400 || Number(v) > 4000) return die(`INTERCEPTOR_VIEWPORT_PHONE_HEIGHT: want 400 to 4000 CSS px, got "${v}"`, 2);
  return Number(v);
})();

function run(cmd: string[], cwd?: string): { code: number; out: string; err: string } {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() };
}

/**
 * Runs an interceptor verb on the test context and returns its parsed JSON body. The body is `any` on purpose:
 * each verb has its own shape, and every caller checks the fields it reads before trusting them.
 */
function ic(args: string[], cwd?: string): any {
  const r = run(["interceptor", ...args, "--context", CTX, "--json"], cwd);
  const text = r.out.slice(r.out.indexOf("{"));
  let body: any;
  try { body = JSON.parse(text); } catch { throw new Error(`interceptor ${args[0]}: ${(r.err || r.out).trim().slice(0, 300)}`); }
  if (body?.success === false) throw new Error(`interceptor ${args[0]}: ${JSON.stringify(body.error ?? body).slice(0, 300)}`);
  return body;
}

function preflight(): void {
  const r = run(["bash", join(TOOLS, "PreflightIsolation.sh")]);
  if (r.code !== 0) {
    process.stderr.write(r.err || r.out);
    process.exit(r.code);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Win { id: number; left: number; top: number; width: number; height: number; focused: boolean; activeTabId?: number; tabCount: number }

/** The test context's normal windows, read only. */
function listWindows(): Win[] {
  const rows: unknown = ic(["window", "list"])?.data;
  if (!Array.isArray(rows)) throw new Error("interceptor window list returned no window array");
  return rows
    .filter((w: any) => Number.isInteger(w?.id) && (w.type ?? "normal") === "normal")
    .map((w: any) => ({
      id: w.id, left: w.left, top: w.top, width: w.width, height: w.height, focused: w.focused === true,
      activeTabId: (Array.isArray(w.tabs) ? w.tabs : []).find((t: any) => t?.active)?.id,
      tabCount: Array.isArray(w.tabs) ? w.tabs.length : 0,
    }));
}

interface Probe {
  tabId: number;
  /** The test window the probe tab lives in, as it was before the run touched anything. */
  base: Win;
  /** Every window id of the context before the run. */
  windowIds: number[];
  /** The tab the test window was showing before the run, put back on exit. */
  priorTabId?: number;
  shown: boolean;
  /** Host the zoom was changed on, and the zoom it had before. */
  host?: string;
  originalZoom?: number;
  zoomTouched: boolean;
  /** innerWidth at 100% zoom: the test window's own CSS width. */
  baseWidth?: number;
  /** Window height minus innerHeight at 100% zoom: the window's own chrome, in px at any zoom. */
  chromeHeight?: number;
  /** The window height this run set for a phone width (PHONE_HEIGHT); undefined while the window is at its home height. */
  sizedHeight?: number;
  hideScrollbar?: boolean;
}

interface Journal { pid: number; probeTabId: number; priorTabId?: number; host?: string; originalZoom?: number; zoomTouched: boolean; window?: { id: number; left: number; top: number; width: number; height: number } }

function writeJournal(p: Probe): void {
  const j: Journal = { pid: process.pid, probeTabId: p.tabId, priorTabId: p.priorTabId, host: p.host, originalZoom: p.originalZoom, zoomTouched: p.zoomTouched,
    ...(p.sizedHeight !== undefined ? { window: { id: p.base.id, left: p.base.left, top: p.base.top, width: p.base.width, height: p.base.height } } : {}) };
  invariant(p.sizedHeight === undefined || PHONE_HEIGHT !== undefined, "the window was resized in a run that has no phone height to give it");
  invariant(Number.isInteger(j.probeTabId) && j.probeTabId > 0, `journal probe tab id ${j.probeTabId} is not a tab id`);
  invariant(j.priorTabId === undefined || (Number.isInteger(j.priorTabId) && j.priorTabId !== j.probeTabId), "journal prior tab must be another tab");
  invariant(!j.zoomTouched || (typeof j.host === "string" && typeof j.originalZoom === "number" && j.originalZoom > 0), "journal records a zoom change without the host and zoom to put back");
  mkdirSync(LOCK_DIR, { recursive: true });
  writeFileSync(JOURNAL, JSON.stringify(j));
}

function clearJournal(): void {
  try { unlinkSync(JOURNAL); } catch { /* none written */ }
}

/** chrome.tabs.setZoom(0) means "the profile default", which drops the per-host entry instead of pinning 100%. */
function zoomValueToRestore(original: number): number {
  return Math.abs(original - 1) < 1e-6 ? 0 : original;
}

/** Switches the test window back to a tab: first as the remembered switch-back, then by exact id. */
function switchBack(tabId: number): void {
  try { ic(["tab", "switch", String(tabId)]); }
  catch { ic(["tab", "switch", String(tabId), "--any-tab"]); }
}

/** Undoes what a run killed outright left behind (its journal), before this run changes anything. */
function recoverJournal(): void {
  if (!existsSync(JOURNAL)) return;
  let j: Journal;
  try { j = JSON.parse(readFileSync(JOURNAL, "utf8")); } catch { clearJournal(); return; }
  if (!Number.isInteger(j?.probeTabId)) { clearJournal(); return; }
  // The window first, whether or not the run's tab survived: a window left tall is the one thing a later run cannot measure around.
  let windowBack = false;
  if (j.window) {
    const now = listWindows().find((w) => w.id === j.window!.id);
    if (now && now.width === j.window.width && now.height !== j.window.height) { resizeWindow(j.window, j.window.height); windowBack = true; }
  }
  const tabs: any[] = ic(["tabs"])?.data ?? [];
  const probe = tabs.find((t) => t?.id === j.probeTabId);
  if (!probe) {
    console.error(`[Viewport] an earlier run (pid ${j.pid}) was killed and its tab is gone; ${j.zoomTouched ? `host ${j.host} may still be zoomed (it was ${j.originalZoom})` : "it changed no zoom"}${windowBack ? "; its window is back at its own height" : ""}`);
    clearJournal();
    return;
  }
  let host: string | undefined;
  try { host = new URL(String(probe.url)).host; } catch { /* not a URL */ }
  if (j.zoomTouched && typeof j.originalZoom === "number") {
    if (host === j.host) ic(["raw", JSON.stringify({ type: "tab_zoom_set", tabId: j.probeTabId, zoom: zoomValueToRestore(j.originalZoom) })]);
    else console.error(`[Viewport] an earlier run left host ${j.host} zoomed; its tab moved to ${host}, so that zoom stays until reset`);
  }
  if (probe.active && Number.isInteger(j.priorTabId)) {
    try { switchBack(j.priorTabId!); } catch { /* that tab closed meanwhile */ }
  }
  try { ic(["tab", "close", String(j.probeTabId)]); } catch { /* gone */ }
  console.error(`[Viewport] undid what an earlier run (pid ${j.pid}) left behind: its tab, the showing tab, the zoom${windowBack ? " and the window's height" : ""}`);
  clearJournal();
}

/**
 * Sets the test window's height, at its home left, top and width. Only a phone width of a run that has PHONE_HEIGHT calls
 * it (a Fleet machine's headless window); the run puts the home height back on every exit.
 */
function resizeWindow(w: Pick<Win, "id" | "left" | "top" | "width">, height: number): void {
  invariant(Number.isInteger(height) && height >= 400 && height <= 20000, `window height ${height} is not a plausible window height`);
  const args = ["window", "resize", String(w.id), "--left", String(w.left), "--top", String(w.top), "--width", String(w.width), "--height", String(height)];
  // Chrome answers "Invalid value for bounds" for a moment while it is busy (a loaded machine); one more try after a beat.
  try { ic(args); } catch { Bun.sleepSync(700); ic(args); }
}

/** The probe currently open, so a signal puts things back too. */
let open: Probe | undefined;

/**
 * Opens the probe tab in the test context's existing window, in the background. A tab that lands anywhere but a
 * window that already existed is closed at once and the run fails: this tool never brings a window into being.
 */
function openProbe(url: string): Probe {
  const before = listWindows();
  if (!before.length) throw new Error("the test context has no window; run EnsureTestProfile.sh (Viewport.ts never opens one)");
  const body = ic(["tab", "new", url, "--group", `viewport-${process.pid}`]);
  const tabId = body?.data?.tabId ?? body?.data?.id;
  const windowId = body?.data?.windowId;
  if (typeof tabId !== "number") throw new Error("test profile did not open a tab");
  const base = before.find((w) => w.id === windowId);
  if (!base) {
    try { ic(["tab", "close", String(tabId)]); } catch { /* gone */ }
    throw new Error(`the probe tab landed in window ${windowId}, which was not open before the run; closed it`);
  }
  open = {
    tabId, base, windowIds: before.map((w) => w.id), shown: false, zoomTouched: false,
    priorTabId: base.activeTabId !== tabId ? base.activeTabId : undefined,
  };
  return open;
}

/** Makes the probe tab the test window's showing tab. chrome.tabs.update({active}) never raises or focuses a window. */
function show(p: Probe): void {
  if (p.shown) return;
  writeJournal({ ...p, shown: true });
  ic(["tab", "switch", String(p.tabId)]);
  p.shown = true;
}

function setZoom(p: Probe, zoom: number): void {
  if (!p.zoomTouched) {
    const href = String(evaluate(p, "location.href"));
    p.host = new URL(href).host;
    p.originalZoom = currentZoom(p);
    p.zoomTouched = true;
    writeJournal(p);
  }
  ic(["raw", JSON.stringify({ type: "tab_zoom_set", tabId: p.tabId, zoom })]);
}

/**
 * Puts back what the run changed, in the order that keeps it true: the host's zoom, the tab the window was
 * showing (before the probe tab closes, or Chrome would pick a neighbour), then closes the probe tab.
 * Chrome keys zoom per host, so the zoom reached every test-profile tab on that host while the run held it.
 */
function closeProbe(p: Probe): string[] {
  const problems: string[] = [];
  if (p.sizedHeight !== undefined) {
    try {
      resizeWindow(p.base, p.base.height);
      p.sizedHeight = undefined;
      const now = listWindows().find((w) => w.id === p.base.id);
      if (now?.height !== p.base.height) problems.push(`test window is ${now?.height} px tall, not ${p.base.height} as before the run`);
    } catch (e: any) { problems.push(`window height not restored: ${e.message}`); }
  }
  if (p.zoomTouched && typeof p.originalZoom === "number") {
    try { ic(["raw", JSON.stringify({ type: "tab_zoom_set", tabId: p.tabId, zoom: zoomValueToRestore(p.originalZoom) })]); }
    catch (e: any) { problems.push(`zoom of ${p.host} not restored: ${e.message}`); }
  }
  if (p.shown && p.priorTabId !== undefined) {
    try {
      switchBack(p.priorTabId);
      const now = listWindows().find((w) => w.id === p.base.id)?.activeTabId;
      if (now !== p.priorTabId) problems.push(`test window shows tab ${now}, not ${p.priorTabId} as before the run`);
    } catch (e: any) { problems.push(`showing tab ${p.priorTabId} not restored: ${e.message}`); }
  }
  // Closing a window's last tab closes the window, and the test window must outlive every run.
  let tabsLeft = 0;
  try { tabsLeft = listWindows().find((w) => w.id === p.base.id)?.tabCount ?? 0; } catch { /* unreadable: keep the tab */ }
  try {
    if (tabsLeft > 1) ic(["tab", "close", String(p.tabId)]);
    else ic(["navigate", "about:blank", "--tab", String(p.tabId)]);
  } catch { /* already gone */ }
  if (problems.length) for (const m of problems) console.error(`[Viewport] ${m}`);
  else clearJournal();
  open = undefined;
  return problems;
}

/** Fails the run when a window appeared or vanished, or the test window moved, resized or took focus. */
function assertWindowsUnchanged(p: Probe): void {
  const now = listWindows();
  const added = now.filter((w) => !p.windowIds.includes(w.id)).map((w) => w.id);
  const removed = p.windowIds.filter((id) => !now.some((w) => w.id === id));
  const base = now.find((w) => w.id === p.base.id);
  const wantHeight = p.sizedHeight ?? p.base.height;
  const moved = base && (base.left !== p.base.left || base.top !== p.base.top || base.width !== p.base.width || base.height !== wantHeight);
  const focused = base && base.focused && !p.base.focused;
  if (added.length || removed.length || !base || moved || focused) {
    const what = [
      added.length && `window(s) ${added.join(", ")} appeared`,
      removed.length && `window(s) ${removed.join(", ")} closed`,
      moved && `the test window went from ${p.base.left},${p.base.top} ${p.base.width}x${wantHeight} to ${base!.left},${base!.top} ${base!.width}x${base!.height}`,
      focused && "the test window took focus",
    ].filter(Boolean).join("; ");
    throw fail(`the test context's windows changed during the run (${what}); Viewport.ts makes none of these changes, so another process did, and nothing measured meanwhile is evidence`, 14);
  }
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    if (open) closeProbe(open);
    releaseLock?.();
    process.exit(130);
  });
}

/** Loads the page at the asked width in the showing tab; keepalive keeps it rendering when the window is not painting. */
async function load(p: Probe, url: string, width: number, keepalive = true): Promise<number> {
  show(p);
  await waitReady(p);
  if (keepalive) ic(["tab", "keepalive", String(p.tabId)]);
  const measured = await setWidth(p, url, width);
  if (keepalive) await assertResponsive(p);
  return measured;
}

/**
 * keepalive fires the page's animation frames from a timer while the window is not painting. A page that draws
 * a canvas every frame can saturate its own main thread. Fail fast and say why instead of hanging.
 */
async function assertResponsive(p: Probe): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await sleep(700);
    const t0 = Date.now();
    evaluate(p, "1");
    const took = Date.now() - t0;
    if (took > 1000) {
      throw fail(`the page stops answering under keepalive (an eval took ${took} ms): it animates every frame and the test window is not painting. Wake and unlock the display the test window is on, and retry`, 4);
    }
  }
}

/**
 * Main-world eval. A page whose CSP forbids string eval goes
 * through Interceptor's own CSP recovery, which reloads the tab once and returns
 * { value, cspBypassApplied }. The isolated world is no fallback: it needs "Allow User Scripts" on.
 */
function evaluate(p: Probe, js: string): any {
  const t0 = Date.now();
  const trace = (how: string) => process.env.VIEWPORT_DEBUG && process.stderr.write(`[viewport] ${how} ${Date.now() - t0}ms ${js.replace(/\s+/g, " ").slice(0, 70)}\n`);
  try {
    const out = ic(["eval", js, "--main", "--no-reload", "--tab", String(p.tabId)])?.data;
    trace("eval");
    return out;
  } catch (e: any) {
    trace(`eval failed (${String(e?.message).slice(0, 60)})`);
    if (!/Content Security Policy|unsafe-eval/i.test(String(e?.message))) throw e;
    const data = ic(["eval", js, "--main", "--tab", String(p.tabId)])?.data;
    return data && typeof data === "object" && "cspBypassApplied" in data ? data.value : data;
  }
}

/**
 * innerWidth once it has stopped changing. A window that is not painting lays out only on Chrome's background
 * wake-ups (about one a second), so a read right after a zoom can return the previous layout's width.
 */
async function settledWidth(p: Probe, timeoutMs = 5000, expr = "innerWidth"): Promise<number> {
  let last = Number(evaluate(p, expr)), stable = 0;
  for (const end = Date.now() + timeoutMs; Date.now() < end && stable < 3; ) {
    await sleep(400);
    const now = Number(evaluate(p, expr));
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
  return last;
}

function currentZoom(p: Probe): number {
  const z = Number(ic(["raw", JSON.stringify({ type: "tab_zoom_get", tabId: p.tabId })])?.data?.zoom);
  return z > 0 ? z : 1;
}

/** The test window's own CSS width (innerWidth at 100% zoom), read once per run from a load at 100%. */
async function baseWidth(p: Probe, url: string): Promise<number> {
  if (p.baseWidth === undefined) {
    if (Math.abs(currentZoom(p) - 1) > 1e-6) {
      setZoom(p, 1);
      await navigate(p, url);
    }
    const w = await settledWidth(p);
    if (!(w > 0)) throw fail(`could not read the test window's width (innerWidth ${w})`, 4);
    p.baseWidth = w;
    p.chromeHeight = Math.max(0, p.base.height - Number(evaluate(p, "innerHeight")));
  }
  return p.baseWidth;
}

/**
 * Sets the CSS viewport to `width` by zooming the probe tab's host and loading the page at that zoom, never by
 * touching a window. Each width is a fresh load, so a page that reads its width once at load sees the asked one,
 * and the width takes even when the window is not painting: a zoom change on an already-loaded page re-lays it
 * out only while Chrome is producing frames, and in a covered or locked window the first change after a load
 * took and every later one was ignored (measured 2026-11-12, screen locked). Returns measured innerWidth.
 */
async function setWidth(p: Probe, url: string, width: number): Promise<number> {
  const full = await baseWidth(p, url);
  let zoom = full / width;
  if (zoom < MIN_ZOOM || zoom > MAX_ZOOM) {
    throw fail(`width ${width} is out of reach: the test window is ${full} CSS px wide and is never resized, and Chrome zooms ${MIN_ZOOM * 100}%–${MAX_ZOOM * 100}%, so widths ${Math.ceil(full / MAX_ZOOM)}–${Math.floor(full / MIN_ZOOM)} only. No window was opened`, 13);
  }
  // A phone width of a run with a phone height: the window is as tall as that height needs at this zoom, since the zoom
  // that makes the width would otherwise scale the window's height down with it. Every other width has the home height.
  const phoneHeight = width < PHONE_BELOW ? PHONE_HEIGHT : undefined;
  const loadAt = async (z: number): Promise<number> => {
    setZoom(p, z);
    const want = phoneHeight === undefined ? p.base.height : windowHeightFor(phoneHeight, z, p.chromeHeight!);
    if (want !== (p.sizedHeight ?? p.base.height)) {
      // The journal names the home height before the first change, so a run killed outright is undone by the next.
      if (want !== p.base.height) { p.sizedHeight = want; writeJournal(p); }
      resizeWindow(p.base, want);
      if (want === p.base.height) p.sizedHeight = undefined;
    }
    await navigate(p, url);
    // Phones overlay their scrollbar, and a screenshot is the page, not the window chrome: a desktop
    // scrollbar would steal ~8 px from the layout.
    evaluate(p, `document.documentElement.style.scrollbarWidth = ${p.hideScrollbar || width < PHONE_BELOW ? "\"none\"" : "\"\""}`);
    return settledWidth(p);
  };
  let measured = await loadAt(zoom);
  if (Math.abs(measured - width) > 1 && measured > 0) {
    zoom = zoom * (measured / width);
    if (zoom >= MIN_ZOOM && zoom <= MAX_ZOOM) measured = await loadAt(zoom);
  }
  // A width that never takes is a tab that is not laying out. Reporting the stale width as a result is the
  // silent failure this tool exists to prevent.
  if (Math.abs(measured - width) > 2) {
    throw fail(`asked width ${width} never took (innerWidth ${measured}); the test window is not laying out. Wake and unlock the display it is on, and retry`, 4);
  }
  if (phoneHeight !== undefined) {
    const h = await settledWidth(p, 5000, "innerHeight");
    if (!(h >= phoneHeight - 2)) {
      throw fail(`asked phone height ${phoneHeight} never took (innerHeight ${h} at width ${width}); the test window would not take a height of ${p.sizedHeight} px`, 13);
    }
  }
  assertWindowsUnchanged(p);
  return measured;
}

/** True when the tab is showing the page asked for (the fragment and a trailing slash aside). */
function showing(p: Probe, url: string): boolean {
  const norm = (u: string) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/$/, "") + x.search; } catch { return u; } };
  try { return norm(String(evaluate(p, "location.href"))) === norm(url); } catch { return false; }
}

/**
 * Goes to the page. The CLI gives a navigation 15 s to answer, and a heavy page on a busy machine can take longer while
 * the load itself is under way, so a slow answer is not a failure: the page is waited for, and asked for once more only
 * when the tab did not get there. A second slow answer, or any other error, stops the run.
 */
async function navigate(p: Probe, url: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { ic(["navigate", url, "--tab", String(p.tabId)]); break; }
    catch (e) {
      if (attempt > 0 || !/timeout/i.test(String((e as Error)?.message))) throw e;
      console.error("[Viewport] the page was slow to answer; waiting for it");
      await waitReady(p);
      if (showing(p, url)) break;
    }
  }
  await waitReady(p);
}

async function waitReady(p: Probe): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const s = evaluate(p, "({rs: document.readyState, href: location.href})");
      if (s?.rs === "complete" && s?.href !== "about:blank") break;
    } catch { /* mid-navigation */ }
    await sleep(400);
  }
  try { evaluate(p, "document.fonts && document.fonts.ready ? document.fonts.ready.then(() => 0) : 0"); } catch { /* no fonts API */ }
}

/** Lays the loaded page out as a touch screen (TOUCH_LAYOUT_JS) and says what it could not reach. */
function touchLayout(p: Probe, device: Device): { rewritten: number; unreadable: number } {
  const r = evaluate(p, TOUCH_LAYOUT_JS);
  if (!r || typeof r.rewritten !== "number") throw fail(`touch layout for ${device.name} did not run (${JSON.stringify(r)?.slice(0, 120)})`, 5);
  if (r.unreadable > 0) console.error(`[Viewport] ${device.name}: ${r.unreadable} cross-origin stylesheet(s) could not be read, so their hover and pointer rules are laid out as on a Mac`);
  return r;
}

/** The page must read visible and tick rAF, or nothing measured here is evidence. */
function assertLive(p: Probe): { visibility: string; rafTicksPerSecond: number } {
  const v = evaluate(p, `new Promise((r) => { let n = 0; (function t() { n++; requestAnimationFrame(t) })();
    setTimeout(() => r({ visibility: document.visibilityState, rafTicksPerSecond: n }), 1000) })`);
  if (v?.visibility !== "visible" || !(v?.rafTicksPerSecond >= 5)) {
    throw fail(`rendering lifecycle is NOT live (visibility=${v?.visibility}, rAF ticks in 1s=${v?.rafTicksPerSecond})${p.shown ? "; the test window is not on a lit, unlocked display" : ""}`, 4);
  }
  return v;
}

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

let releaseLock: (() => void) | undefined;

/**
 * Runs take turns, machine-wide: they share the test window's showing tab, and Chrome keys zoom per host, so two
 * probes at once would interfere with the active tab and each other's zoom.
 * A lock whose holder pid is gone is stale and taken over.
 */
async function windowLock(): Promise<() => void> {
  mkdirSync(LOCK_DIR, { recursive: true });
  const path = join(LOCK_DIR, "test-window.lock");
  const deadline = Date.now() + Number(process.env.VIEWPORT_LOCK_WAIT_MS ?? 180_000);
  for (;;) {
    try {
      const fd = openSync(path, "wx"); writeSync(fd, String(process.pid)); closeSync(fd);
      return () => { try { if (readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path); } catch { /* gone */ } };
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const holder = Number(readFileSync(path, "utf8").trim());
      let alive = false;
      try { if (holder > 0) { process.kill(holder, 0); alive = true; } } catch { /* dead */ }
      if (!alive) { try { unlinkSync(path); } catch { /* raced */ } continue; }
      if (Date.now() > deadline) die(`another Viewport run (pid ${holder}) is using the test window; runs take turns`, 4);
      await sleep(500);
    }
  }
}

async function withProbe<T>(url: string, fn: (p: Probe) => Promise<T>): Promise<T> {
  // Lock first, then preflight: its PinTestWindow step pins the test window home, and skips while any other run
  // holds the lock (so it never moves the window under a live run's measurements).
  releaseLock = await windowLock();
  process.env.INTERCEPTOR_PIN_LOCK_OWNER = String(process.pid);
  try {
    preflight();
    try { recoverJournal(); } catch (e: any) { console.error(`[Viewport] could not undo an earlier run's leftovers: ${e.message}`); }
    let p: Probe;
    try { p = openProbe(url); } catch (e: any) { die(e.message, 3); }
    let result: T;
    let problems: string[] = [];
    try { result = await fn(p); }
    finally { problems = closeProbe(p); }
    if (problems.length) throw fail(`the test window was not left as found (${problems.join("; ")}); the journal stays for the next run to retry`, 14);
    assertWindowsUnchanged(p);
    return result;
  } finally { releaseLock(); releaseLock = undefined; }
}

/**
 * What the page shows right now, for the render check: the document's HTTP status, whether it is an error page (a
 * framework's crash text on an otherwise empty page), what in the captured area still says it is loading, and how many
 * resources it has fetched so far. Only the viewport counts unless the whole page is captured.
 */
const renderStateJs = (wholePage: boolean) => String.raw`(() => { /* viewport-render-state */
  const nav = performance.getEntriesByType("navigation")[0];
  const status = nav && nav.responseStatus ? nav.responseStatus : 0;
  const text = ((document.body && document.body.innerText) || "").trim();
  const crash = text.length < 400 && /application error|client-side exception|internal server error|unhandled runtime error/i.test(text);
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && s.opacity !== "0"${wholePage ? "" : " && r.bottom > 0 && r.top < innerHeight"}; };
  const loading = [];
  for (const el of document.querySelectorAll('[aria-busy="true"]')) if (shown(el)) { loading.push("aria-busy " + el.tagName.toLowerCase()); if (loading.length >= 3) break; }
  const walk = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  for (let n; loading.length < 3 && (n = walk.nextNode());) { const t = n.nodeValue.trim(); if (t.length < 60 && /^(loading|fetching)\b/i.test(t) && n.parentElement && shown(n.parentElement)) loading.push(t); }
  return { status, error: status >= 400 || crash, text: text.slice(0, 160), loading, resources: performance.getEntriesByType("resource").length };
})()`;

/**
 * Waits until the page has rendered: no error, nothing in view still loading, and no new fetches for one beat. An error
 * page fails at once; a page still loading when the wait runs out fails with what was still loading. A page that keeps
 * fetching with nothing in view loading is captured, with a note.
 */
async function waitRendered(p: Probe, device: string, wholePage: boolean, maxMs: number): Promise<void> {
  const js = renderStateJs(wholePage);
  const deadline = Date.now() + maxMs;
  let last = -1;
  for (;;) {
    const s = evaluate(p, js);
    if (!s || typeof s.resources !== "number") throw fail(`could not read the page's state at ${device} (${JSON.stringify(s)?.slice(0, 120)})`, 5);
    if (s.error) throw fail(`the page at ${device} is an error page${s.status >= 400 ? ` (HTTP ${s.status})` : ""}: "${s.text}"; not evidence`, 15);
    // --render-wait 0: the error check only.
    if (maxMs === 0) return;
    if (!s.loading.length && s.resources === last) return;
    if (Date.now() >= deadline) {
      if (s.loading.length) throw fail(`the page at ${device} was still loading after ${maxMs} ms (${s.loading.join("; ")}); not evidence`, 15);
      console.error(`[Viewport] ${device}: the page was still fetching after ${maxMs} ms, with nothing in view loading; capturing`);
      return;
    }
    last = s.resources;
    await sleep(500);
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2];

  if (cmd === "check") {
    const live = await withProbe("https://example.com/", async (p) => { await load(p, "https://example.com/", 1200); return assertLive(p); });
    console.log(`[Viewport] READY — test profile ${CTX}, lifecycle live (visibility=${live.visibility}, ${live.rafTicksPerSecond} rAF ticks/s)`);
    return;
  }

  if (cmd === "probe") {
    const pageArg = process.argv[3];
    const exprArg = flag("expr");
    if (!pageArg || pageArg.startsWith("--") || !exprArg) die("usage: probe <url> --widths 1440,390|devices|<name,…> --expr <js|@file> [--touch]", 2);
    if (flag("height") !== undefined) die("--height: the test window is never resized, so the CSS viewport height is the window's at each width; probe reports it as `height`", 2);
    let targets: Device[];
    try { targets = resolveTargets(flag("widths") ?? "1440", DEVICES, process.argv.includes("--touch")); } catch (e: any) { die(`--widths: ${e.message}`, 2); }
    const expression = exprArg.startsWith("@") ? readFileSync(exprArg.slice(1), "utf8") : exprArg;
    // A local file goes through a loopback server for the run: the test tab refuses file:// (LocalPage.ts).
    const page = await serveFilePage(process.argv[3]!);
    const url = page.url;
    const report = await withProbe(url, async (p) => {
      let lifecycle: { visibility: string; rafTicksPerSecond: number } | undefined;
      const results: { device: string; width: number; height: number; touch?: { rewritten: number; unreadable: number }; value: unknown }[] = [];
      for (const [i, d] of targets.entries()) {
        p.hideScrollbar = d.touch; // a touch screen overlays its scrollbar
        const measured = i === 0 ? await load(p, url, d.width) : await setWidth(p, url, d.width);
        lifecycle ??= assertLive(p);
        const touch = d.touch ? touchLayout(p, d) : undefined;
        await sleep(700); // one beat for layout, one for the observer callbacks it triggers
        results.push({ device: d.name, width: measured, height: Number(evaluate(p, "innerHeight")), ...(touch ? { touch } : {}), value: evaluate(p, `(() => { const __f = (${expression}); return typeof __f === "function" ? __f() : __f })()`) });
      }
      return { url, lifecycle, results };
    }).finally(page.stop);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "shot") {
    const pageArg = process.argv[3];
    const out = flag("out");
    if (!pageArg || pageArg.startsWith("--") || !out) die("usage: shot <url> --out <path> [--width N|<device>|devices] [--touch] [--full | --pixel] [--require-opaque] [--height <crop px>]", 2);
    let targets: Device[];
    try { targets = resolveTargets(flag("width") ?? "devices", DEVICES, process.argv.includes("--touch")); } catch (e: any) { die(`--width: ${e.message}`, 2); }
    const pixel = process.argv.includes("--pixel");
    const full = process.argv.includes("--full");
    const requireOpaque = process.argv.includes("--require-opaque");
    if (pixel && requireOpaque) die("--require-opaque checks a DOM render; drop --pixel", 2);
    const cropHeight = flag("height") === undefined ? undefined : Number(flag("height"));
    if (pixel && full) die("--pixel captures the viewport only; drop --full", 2);
    if (pixel && cropHeight !== undefined) die("--pixel captures the test window's viewport as painted, whose height is fixed by the window (never resized); drop --height", 2);
    if (cropHeight !== undefined && !(cropHeight > 0)) die("--height must be a positive crop height in CSS px", 2);
    const renderWait = flag("render-wait") === undefined ? 30_000 : Number(flag("render-wait"));
    if (!(renderWait >= 0)) die("--render-wait must be milliseconds, 0 or more", 2);
    const beforeArg = flag("before");
    const before = beforeArg?.startsWith("@") ? readFileSync(beforeArg.slice(1), "utf8") : beforeArg;
    const saved: string[] = [];
    const page = await serveFilePage(process.argv[3]!);
    const url = page.url;
    await withProbe(url, async (p) => {
     p.hideScrollbar = true;
     for (const [i, d] of targets.entries()) {
      const out = shotPath(flag("out")!, d, i);
      // A compositor capture needs the window painting on screen, where it renders without keepalive;
      // under keepalive the capture is refused or times out (verified 2026-11-02).
      if (i === 0) { await load(p, url, d.width, !pixel); assertLive(p); } else await setWidth(p, url, d.width);
      if (d.touch) touchLayout(p, d);
      if (!pixel) evaluate(p, FLAT_BACKDROP_JS);
      // --before puts the page in the state to capture (open a menu, expand a row) once it is laid out.
      if (before) evaluate(p, `(() => { const __f = (${before}); return typeof __f === "function" ? __f() : __f })()`);
      // Nothing is captured until the page has rendered (exit 15 when it is an error page or never finishes loading).
      await waitRendered(p, d.name, full, renderWait);
      await sleep(Number(flag("settle") ?? 800));
      const pageHeight = Number(evaluate(p, "document.documentElement.scrollHeight"));
      const stage = mkdtempSync(join(dirname(out), ".viewport-stage-"));
      try {
        const args = pixel
          ? ["screenshot", "--tab", String(p.tabId), "--save", "--pixel", "--format", "png"]
          : ["screenshot", "--tab", String(p.tabId), "--save", "--scale", "1"];
        // DOM render captures the whole page; without --full, keep the viewport width and the crop height.
        if (!pixel && !full) {
          const vp = evaluate(p, "({w: innerWidth, h: innerHeight})");
          args.push("--region", `0,0,${vp.w},${cropHeight ?? vp.h}`);
        }
        const body = ic(args, stage);
        const fp = body?.filePath ?? body?.data?.filePath ?? readdirSync(stage).map((f) => join(stage, f))[0];
        if (!fp || !existsSync(fp)) throw new Error("screenshot returned no file");
        renameSync(fp, out);
      } finally { rmSync(stage, { recursive: true, force: true }); }
      // Read from the PNG itself (PngStats.ts), so a machine needs no ImageMagick to refuse a blank capture.
      const shot = pngStats(out);
      const sd = shot.stddev;
      if (!(sd >= MIN_STDDEV)) throw fail(`blank or near-uniform screenshot of ${d.name} (std-dev ${sd} < ${MIN_STDDEV}); not evidence`, 12);
      if (requireOpaque) {
        // The rows from 300 px down to the shorter of the image and the page: a crop taller than the page is transparent past its end by design.
        const rows = Math.min(shot.height, pageHeight) - 300;
        if (rows >= 50) {
          const alpha = pngStats(out, { top: 300, rows }).alpha;
          if (isBlankBody(alpha)) throw fail(`blank body in the DOM capture of ${d.name} (mean alpha ${alpha.toFixed(3)} below the first 300 px, under ${BLANK_BELOW_ALPHA}) and --require-opaque was given; not evidence`, 12);
        }
      }
      saved.push(out);
     }
    }).finally(page.stop);
    console.log(saved.join("\n"));
    return;
  }

  if (cmd === "devices") {
    console.log(JSON.stringify(DEVICES, null, 2));
    return;
  }

  die("usage: check | devices | probe <url> --widths .. --expr .. | shot <url> --out P [--width N|<device>|devices] [--full | --pixel]", 2);
}

if (import.meta.main) main().catch((e) => die(e.message, e.exit ?? 5));
