#!/usr/bin/env bun
/**
 * Helm launch card — the card every new Helm shell prints
 * (zsh/splash.zsh calls it; doc: DOCUMENTATION/Terminal/Helm.md § Splash).
 *
 * The banner is the main piece: the LifeOS ascent climbing into a large block
 * HELM, the ascent's tallest column doubling as the H's left stem. Under it, a
 * short panel: the agents herdr is running and the workspaces they are working
 * in, then the terminal, herdr and Helm versions and the clock. The DA and LifeOS versions are the LifeOS banner's (Banner.ts);
 * this card is about the terminal and what is working in it.
 *
 * Usage: bun HelmSplash.ts [--width N] [--static]
 *   --width N   force the layout width (default: the pane's own columns)
 *   --static    skip the reveal animation (the static card is complete)
 *
 * Everything shown is read at runtime; any missing source simply drops its
 * element and the card re-centres around what remains.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getClaudeDir } from "./Paths";

// ── Types ──────────────────────────────────────────────────────────────────

type RGB = readonly [number, number, number];
type Pixel = RGB | null;

type AgentState = "working" | "done" | "idle";

interface Workspace {
  readonly label: string;
  readonly state: AgentState;
  readonly isa: { readonly done: number; readonly total: number } | null;
  readonly tabs: number;
  readonly panes: number;
}

interface Fleet {
  readonly workspaces: readonly Workspace[];
  readonly agents: Readonly<Record<AgentState, number>>;
}

interface CardData {
  readonly terminal: { readonly name: string; readonly version: string | null } | null;
  readonly herdrVersion: string | null;
  readonly helmVersion: string | null;
  readonly fleet: Fleet | null;
}

// ── Palette ────────────────────────────────────────────────────────────────

// Tokyo Night Storm, the Helm theme: its accents are Helm's colours, kept apart
// from the LifeOS blues on purpose. HELM_SPLASH_BG overrides the ground the
// reflection and horizon fade into, for anyone running a different theme.
const THEME = {
  bg: parseHex(process.env.HELM_SPLASH_BG ?? "") ?? ([0x24, 0x28, 0x3b] as RGB),
  fg: [0xc0, 0xca, 0xf5] as RGB,
  fgSoft: [0xa9, 0xb1, 0xd6] as RGB,
  comment: [0x56, 0x5f, 0x89] as RGB,
  faint: [0x3b, 0x42, 0x61] as RGB,
  purple: [0xbb, 0x9a, 0xf7] as RGB,   // the Helm cursor colour
  purpleLit: [0xdd, 0xcc, 0xff] as RGB,
  blue: [0x7a, 0xa2, 0xf7] as RGB,
  cyan: [0x7d, 0xcf, 0xff] as RGB,
  cyanLit: [0xd4, 0xf2, 0xff] as RGB,
  teal: [0x73, 0xda, 0xca] as RGB,
  amber: [0xe0, 0xaf, 0x68] as RGB,
  green: [0x9e, 0xce, 0x6a] as RGB,
} as const;

const STATE_STYLE: Readonly<Record<AgentState, { glyph: string; color: RGB; word: string }>> = {
  working: { glyph: "●", color: THEME.cyan, word: "WORKING" },
  done: { glyph: "✓", color: THEME.green, word: "DONE" },
  idle: { glyph: "○", color: THEME.comment, word: "IDLE" },
};

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const fgc = (c: RGB): string => `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;

function parseHex(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  const k = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

// ── Arguments and terminal ─────────────────────────────────────────────────

function parseArgs(argv: readonly string[]): { width: number | null; isStatic: boolean } {
  let width: number | null = null;
  let isStatic = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--static") isStatic = true;
    else if (a === "--width" || a.startsWith("--width=")) {
      const raw = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      const n = Number.parseInt(raw ?? "", 10);
      if (!Number.isFinite(n) || n < 20) {
        process.stderr.write(`helm-splash: --width needs a number of at least 20, got "${raw ?? ""}"\n`);
        process.exit(2);
      }
      width = n;
    }
  }
  return { width, isStatic };
}

function terminalWidth(forced: number | null): number {
  if (forced !== null) return forced;
  if (process.stdout.isTTY && process.stdout.columns > 0) return process.stdout.columns;
  const env = Number.parseInt(process.env.COLUMNS ?? "", 10);
  return Number.isFinite(env) && env > 0 ? env : 100;
}

function terminalRows(): number {
  if (process.stdout.isTTY && process.stdout.rows > 0) return process.stdout.rows;
  const env = Number.parseInt(process.env.LINES ?? "", 10);
  return Number.isFinite(env) && env > 0 ? env : 48;
}

// ── Install root ───────────────────────────────────────────────────────────

// The install root comes from Paths.ts, the one resolver; the splash ships beside it in LIFEOS/TOOLS.
const claudeDir = async (): Promise<string> => getClaudeDir();

// ── Data ───────────────────────────────────────────────────────────────────

function readText(path: string): string | null {
  try {
    const s = readFileSync(path, "utf-8").trim();
    return s.length > 0 ? s : null;
  } catch {
    return null;
  }
}

/** Runs a command and returns its stdout, or null on failure or after `ms`. */
async function run(cmd: readonly string[], ms = 250): Promise<string | null> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...cmd], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  } catch {
    return null; // not installed
  }
  const timer = setTimeout(() => proc.kill(), ms);
  try {
    const [out, code] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
    return code === 0 ? out : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const TERMINAL_APPS: ReadonlyArray<{ proc: string; name: string; app: string }> = [
  { proc: "ghostty", name: "GHOSTTY", app: "Ghostty.app" },
  { proc: "kitty", name: "KITTY", app: "kitty.app" },
];

/**
 * Which Helm terminal is running, read from the process table. Panes inside
 * herdr inherit the environment of whichever terminal started herdr's server,
 * so TERM_PROGRAM and KITTY_PID cannot say which terminal is in front now.
 * Rex identifies its own blocks. Only the optional Ghostty and kitty backends need discovery.
 */
async function readTerminal(): Promise<CardData["terminal"]> {
  if (process.env.REX_BLOCK || process.env.REX_SESSION) return { name: "REX", version: null };
  const out = await run(["pgrep", "-lx", "ghostty|kitty"]);
  if (!out) return null;
  const running = new Set(out.split("\n").map((l) => l.trim().split(/\s+/)[1]).filter(Boolean));
  const t = TERMINAL_APPS.find((a) => running.has(a.proc));
  if (!t) return null;
  const home = process.env.HOME ?? homedir();
  let version: string | null = null;
  for (const dir of ["/Applications", join(home, "Applications")]) {
    const plist = readText(join(dir, t.app, "Contents", "Info.plist"));
    const m = plist && /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    if (m) { version = m[1].trim(); break; }
  }
  return { name: t.name, version };
}

function readHelmVersion(root: string): string | null {
  const doc = readText(join(root, "LIFEOS", "DOCUMENTATION", "Terminal", "Helm.md"));
  const m = doc && /^---\n[\s\S]*?^version:\s*["']?([\w.-]+)["']?\s*$[\s\S]*?^---/m.exec(doc);
  return m ? m[1] : null;
}

function asState(s: unknown): AgentState {
  return s === "working" || s === "done" ? s : "idle";
}

function parseIsa(token: unknown): Workspace["isa"] {
  if (typeof token !== "string") return null;
  const m = /(\d+)\s*\/\s*(\d+)/.exec(token);
  if (!m) return null;
  const total = Number(m[2]);
  return total > 0 ? { done: Math.min(Number(m[1]), total), total } : null;
}

/** herdr's workspaces and agents over its CLI; null when herdr is absent or not running. */
async function readFleet(): Promise<{ fleet: Fleet | null; version: string | null }> {
  const [wsOut, agOut, verOut] = await Promise.all([
    run(["herdr", "workspace", "list"]),
    run(["herdr", "agent", "list"]),
    run(["herdr", "--version"]),
  ]);
  const version = verOut ? /(\d+\.\d+\.\d+[\w.-]*)/.exec(verOut)?.[1] ?? null : null;
  let workspaces: Workspace[] = [];
  try {
    const list = (JSON.parse(wsOut ?? "") as { result?: { workspaces?: unknown[] } }).result?.workspaces;
    if (!Array.isArray(list)) return { fleet: null, version };
    workspaces = list.map((w) => {
      const o = w as { label?: unknown; agent_status?: unknown; tokens?: { isa?: unknown }; tab_count?: unknown; pane_count?: unknown };
      return {
        label: typeof o.label === "string" ? o.label.trim() : "",
        state: asState(o.agent_status),
        isa: parseIsa(o.tokens?.isa),
        tabs: typeof o.tab_count === "number" ? o.tab_count : 0,
        panes: typeof o.pane_count === "number" ? o.pane_count : 0,
      };
    });
  } catch {
    return { fleet: null, version };
  }
  const agents: Record<AgentState, number> = { working: 0, done: 0, idle: 0 };
  try {
    const list = (JSON.parse(agOut ?? "") as { result?: { agents?: unknown[] } }).result?.agents;
    for (const a of Array.isArray(list) ? list : []) agents[asState((a as { agent_status?: unknown }).agent_status)]++;
  } catch {
    // No agent list: the workspace counts still stand.
  }
  return { fleet: { workspaces, agents }, version };
}

async function loadCardData(root: string): Promise<CardData> {
  const terminal = await readTerminal();
  const withHerdr = terminal?.name !== "REX" && (terminal?.name === "GHOSTTY" || terminal?.name === "KITTY" || process.env.HERDR_ENV === "1");
  const { fleet, version } = withHerdr ? await readFleet() : { fleet: null, version: null };
  return { terminal, herdrVersion: version, helmVersion: readHelmVersion(root), fleet };
}

// ── Pixel canvas ───────────────────────────────────────────────────────────

class Canvas {
  readonly px: Pixel[];
  constructor(readonly w: number, readonly h: number) {
    this.px = new Array<Pixel>(w * h).fill(null);
  }
  get(x: number, y: number): Pixel {
    return x >= 0 && y >= 0 && x < this.w && y < this.h ? this.px[y * this.w + x] : null;
  }
  set(x: number, y: number, c: Pixel): void {
    if (x >= 0 && y >= 0 && x < this.w && y < this.h) this.px[y * this.w + x] = c;
  }
  /** Paints every pixel whose centre passes `inside`, coloured by position (null skips it). */
  paint(x0: number, y0: number, w: number, h: number, inside: (x: number, y: number) => RGB | null): void {
    for (let y = Math.floor(y0); y < y0 + h; y++) {
      for (let x = Math.floor(x0); x < x0 + w; x++) {
        const c = inside(x + 0.5, y + 0.5);
        if (c) this.set(x, y, c);
      }
    }
  }
}

// ── The banner: the LifeOS ascent growing into HELM ────────────────────────

// The LifeOS mark (images/lifeos-logo.png): four columns by five rows, top row
// first, blocks climbing to the top-right. R royal, N navy, L pale. Its tallest
// column is the left stem of the H.
const ASCENT = ["...R", "...N", "..LL", ".NNL", "LLLL"] as const;

// Pulls a colour toward a grey of its own brightness, then toward the ground,
// so the mark sits back in the pane instead of shouting from it.
function mute(c: RGB, grey: number, ground: number): RGB {
  const lum = Math.round(0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]);
  return mix(mix(c, [lum, lum, lum], grey), THEME.bg, ground);
}

// Brand colours sampled from the logo, muted; navy is lifted so it reads on a dark ground.
const BRAND: Readonly<Record<string, RGB>> = {
  R: mute([0x16, 0x45, 0xff], 0.45, 0.28), // #0533FF
  N: mute([0x2a, 0x4a, 0xb8], 0.3, 0.2), // #00329A, lifted
  L: mute([0x95, 0xc5, 0xfd], 0.3, 0.2), // #95C5FD
};

// The letters in the same blocks, five tall. H's first column is the ascent's last.
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  H: ["X.X", "X.X", "XXX", "X.X", "X.X"],
  E: ["XXX", "X..", "XX.", "X..", "XXX"],
  L: ["X..", "X..", "X..", "X..", "XXX"],
  M: ["X...X", "XX.XX", "X.X.X", "X...X", "X...X"],
};

// The letters run steel blue to slate to a muted Helm purple, left to right, so
// the one bright thing on the card is the cursor after them.
const LETTER_STOPS: readonly RGB[] = [
  mute([0x5a, 0x7c, 0xe8], 0.35, 0.18),
  mute(THEME.blue, 0.4, 0.15),
  mute(THEME.purple, 0.35, 0.15),
];

/**
 * The banner's size, in half-block pixels, which are square: a block is `bw`
 * wide and `bh` tall, about the logo's 3:2, with one pixel between rows. Inside
 * a shape that pixel is a dim scanline, so HELM reads as solid letters with the
 * logo's rows still visible in them; the ascent keeps a clear pixel between its
 * columns. Letters stand half a block apart.
 */
export interface BannerScale { readonly bw: number; readonly bh: number }

// Smallest first, in steps of about 20 columns, so the banner grows with every pane size.
const SCALES: readonly BannerScale[] = [
  { bw: 2, bh: 2 }, { bw: 3, bh: 2 }, { bw: 4, bh: 2 }, { bw: 5, bh: 3 }, { bw: 6, bh: 4 },
  { bw: 7, bh: 5 }, { bw: 8, bh: 5 }, { bw: 9, bh: 6 }, { bw: 10, bh: 7 }, { bw: 11, bh: 7 }, { bw: 12, bh: 8 },
];

const BANNER_ROWS = 5;
const bannerPxH = (s: BannerScale): number => BANNER_ROWS * (s.bh + 1) - 1;
/** Text rows the banner takes at scale `s`. */
export const bannerTextRows = (s: BannerScale): number => Math.ceil(bannerPxH(s) / 2);
const letterGap = (bw: number): number => Math.max(1, Math.round(bw / 2));

// How much of the pane the banner may take: the screen decides its size.
const BANNER_MAX_WIDTH = 0.62;
const BANNER_MAX_HEIGHT = 1 / 3;

interface Block {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly colorAt: (x: number) => RGB;
  readonly order: number;
  /** Seams and the cursor appear once their neighbours have settled, never mid-rise. */
  readonly late: boolean;
}

function gradient(stops: readonly RGB[], t: number): RGB {
  const k = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(k));
  return mix(stops[i], stops[i + 1], k - i);
}

const bannerCache = new Map<string, { blocks: Block[]; width: number }>();

/** Every block of the banner at scale `s`, in arrival order, and the banner's width in pixels. */
function bannerBlocks(s: BannerScale): { blocks: Block[]; width: number } {
  const key = `${s.bw}x${s.bh}`;
  const hit = bannerCache.get(key);
  if (hit) return hit;
  const { bw, bh } = s;
  const pitch = bh + 1;
  const gap = letterGap(bw);
  // Each column: its x, its five cells, and whether each cell fuses into the next column.
  const cols: Array<{ x: number; cells: Array<RGB | "X" | null>; fuse: boolean[] }> = [];
  let x = 0;
  const H = GLYPHS.H;
  for (let c = 0; c < 4; c++) {
    // The last ascent column is the H's stem, fused to the crossbar.
    const fuse = ASCENT.map((_, r) => c === 3 && H[r][1] === "X");
    cols.push({ x, cells: ASCENT.map((row) => BRAND[row[c]] ?? null), fuse });
    x += c === 3 ? bw : bw + 1;
  }
  const lettersFrom = x;
  for (const [li, ch] of [..."HELM"].entries()) {
    const g = GLYPHS[ch];
    if (li > 0) x += gap;
    for (let c = li === 0 ? 1 : 0; c < g[0].length; c++) {
      cols.push({
        x,
        cells: g.map((row) => (row[c] === "X" ? "X" : null)),
        fuse: g.map((row) => row[c] === "X" && row[c + 1] === "X"),
      });
      x += bw;
    }
  }
  const lettersTo = x;
  const span = Math.max(1, lettersTo - lettersFrom);
  // Letters follow the gradient pixel by pixel, so no seam shows between columns,
  // and catch a little light toward the top.
  const letterAt = (row: number) => (px: number): RGB =>
    mix(gradient(LETTER_STOPS, (px - lettersFrom) / span), THEME.fg, 0.1 * (1 - row / (BANNER_ROWS - 1)));

  const base: Array<Omit<Block, "order">> = [];
  cols.forEach((col, ci) => {
    col.cells.forEach((cell, row) => {
      if (!cell) return;
      const next = cols[ci + 1]?.x;
      const w = col.fuse[row] && next !== undefined ? next - col.x : bw;
      const colorAt = cell === "X" ? letterAt(row) : () => cell;
      base.push({ x: col.x, y: row * pitch, w, h: bh, colorAt, late: false });
    });
  });
  // Arrival order is the climb: left to right, bottom to top.
  const blocks: Block[] = base.sort((a, b) => a.x - b.x || b.y - a.y).map((b, i) => ({ ...b, order: i }));

  // A scanline joins each block of a letter to the one under it where they overlap;
  // the ascent left of the H keeps the logo's clear rows.
  const stemX = lettersFrom - bw;
  const seams: Block[] = [];
  for (const a of blocks) {
    if (a.x < stemX) continue;
    for (const b of blocks) {
      if (b.y !== a.y + pitch) continue;
      const x0 = Math.max(a.x, b.x);
      const x1 = Math.min(a.x + a.w, b.x + b.w);
      if (x1 <= x0) continue;
      seams.push({
        x: x0, y: a.y + bh, w: x1 - x0, h: 1, late: true, order: Math.max(a.order, b.order),
        colorAt: (px) => mix(mix(a.colorAt(px), b.colorAt(px), 0.5), THEME.bg, 0.55),
      });
    }
  }
  // An underscore cursor waits after the word, in the Helm cursor colour, on the baseline.
  const cursorX = lettersTo + gap;
  const cursorW = 2 * bw;
  const cursorH = Math.max(1, Math.round(bh / 2));
  const cursor: Block = {
    x: cursorX, y: 4 * pitch + bh - cursorH, w: cursorW, h: cursorH, late: true, order: blocks.length,
    colorAt: () => THEME.purple,
  };
  const out = { blocks: [...blocks, ...seams, cursor], width: cursorX + cursorW };
  bannerCache.set(key, out);
  return out;
}

/**
 * The largest banner the pane holds: at most 62% of its columns and a third of
 * its rows, so it grows on a big screen and shrinks on a small one. A pane too
 * narrow for even the smallest at that share takes the smallest if it fits at
 * all, so a wider pane never gets a smaller banner; null when none fits.
 */
export function bannerScale(width: number, rows: number): BannerScale | null {
  const avail = Math.max(10, width - 4);
  const maxRows = Math.max(7, Math.floor(rows * BANNER_MAX_HEIGHT));
  const fits = SCALES.filter((s) => bannerBlocks(s).width <= avail && bannerTextRows(s) <= maxRows);
  const sized = fits.filter((s) => bannerBlocks(s).width <= width * BANNER_MAX_WIDTH);
  return sized.at(-1) ?? fits[0] ?? null;
}

const FLASH: RGB = [0xd8, 0xde, 0xf5];

/**
 * Draws the banner. `rise` in [0,1] brings the blocks up in climb order, each
 * emerging from the floor of its own slot so it never crosses another, flashing
 * pale on the way up and settling to its colour; seams and the cursor land last.
 */
function drawBanner(cv: Canvas, blocks: readonly Block[], rise: number): void {
  const last = Math.max(1, blocks.reduce((m, b) => Math.max(m, b.order), 0));
  const stagger = 0.7;
  for (const b of blocks) {
    const p = Math.max(0, Math.min(1, (rise - (stagger * b.order) / last) / (1 - stagger)));
    if (p <= 0 || (b.late && p < 1)) continue;
    const ease = 1 - Math.pow(1 - p, 3);
    const drop = b.late ? 0 : Math.round((1 - ease) * b.h);
    for (let dx = 0; dx < b.w; dx++) {
      const settled = b.colorAt(b.x + dx);
      const color = p < 1 ? mix(FLASH, settled, ease) : settled;
      for (let dy = 0; dy < b.h - drop; dy++) cv.set(b.x + dx, b.y + drop + dy, color);
    }
  }
}

/** Half-block rendering: each cell is two square pixels, top and bottom. */
function renderHalfBlocks(cv: Canvas): string[] {
  const fg = (c: RGB) => `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;
  const bg = (c: RGB) => `\x1b[48;2;${c[0]};${c[1]};${c[2]}m`;
  const lines: string[] = [];
  for (let y = 0; y < cv.h; y += 2) {
    let out = "";
    let cur = "";
    const emit = (sgr: string, ch: string) => {
      if (sgr !== cur) { out += RESET + sgr; cur = sgr; }
      out += ch;
    };
    for (let x = 0; x < cv.w; x++) {
      const top = cv.get(x, y);
      const bot = cv.get(x, y + 1);
      if (!top && !bot) emit("", " ");
      else if (top && bot) top.join() === bot.join() ? emit(fg(top), "█") : emit(fg(top) + bg(bot), "▀");
      else if (top) emit(fg(top), "▀");
      else emit(fg(bot!), "▄");
    }
    lines.push(out + RESET);
  }
  return lines;
}

// ── Text rows ──────────────────────────────────────────────────────────────

const visible = (s: string): number => Bun.stringWidth(s);
const dim = (s: string) => `${fgc(THEME.comment)}${s}${RESET}`;
const sep = `${fgc(THEME.faint)} · ${RESET}`;
// State colours sit back like everything else; the cursor is the card's one bright mark.
const quiet = (c: RGB): RGB => mute(c, 0.3, 0.25);

function truncate(s: string, max: number): string {
  if (visible(s) <= max) return s;
  let out = "";
  for (const ch of s) {
    if (visible(out + ch + "…") > max) break;
    out += ch;
  }
  return out + "…";
}

/** H E L M along the letter gradient, then the tagline in a whisper. */
function brandLine(withTagline: boolean): string {
  const letters = [..."HELM"].map((ch, i) => `${BOLD}${fgc(gradient(LETTER_STOPS, i / 3))}${ch}${RESET}`).join(" ");
  return withTagline ? `${letters}${fgc(THEME.purple)}▁${RESET}  ${dim("the LifeOS terminal")}` : letters;
}

/** A faint hairline, brightest in the middle and gone at the ends. */
function hairline(width: number): string {
  let out = "";
  for (let i = 0; i < width; i++) {
    const t = i / Math.max(1, width - 1);
    out += fgc(mix(THEME.bg, THEME.comment, Math.sin(Math.PI * t) * 0.6 + 0.1)) + "─";
  }
  return out + RESET;
}

/** ● 2 WORKING  ✓ 6 DONE  ○ 6 IDLE */
function agentLine(fleet: Fleet): string {
  const parts = (Object.keys(STATE_STYLE) as AgentState[])
    .filter((s) => fleet.agents[s] > 0)
    .map((s) => {
      const st = STATE_STYLE[s];
      return `${fgc(quiet(st.color))}${st.glyph}${RESET} ${fgc(THEME.fgSoft)}${fleet.agents[s]}${RESET} ${dim(st.word)}`;
    });
  return parts.length > 0 ? parts.join("  ") : dim("NO AGENTS RUNNING");
}

/** 14 WORKSPACES · 18 TABS · 25 PANES */
function layoutLine(fleet: Fleet): string {
  const n = (v: number, one: string, many: string) => `${fgc(THEME.fgSoft)}${v}${RESET} ${dim(v === 1 ? one : many)}`;
  const tabs = fleet.workspaces.reduce((s, w) => s + w.tabs, 0);
  const panes = fleet.workspaces.reduce((s, w) => s + w.panes, 0);
  return [n(fleet.workspaces.length, "WORKSPACE", "WORKSPACES"), n(tabs, "TAB", "TABS"), n(panes, "PANE", "PANES")].join(sep);
}

const STATE_RANK: Readonly<Record<AgentState, number>> = { working: 0, done: 1, idle: 2 };

/**
 * The workspaces agents are working in, one row each with ISA progress; when
 * none is working, the most recent finished one. At most `max` rows.
 */
function focusRows(fleet: Fleet, width: number, max: number): string[] {
  const ranked = [...fleet.workspaces]
    .filter((w) => w.label)
    .sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || Number(!!b.isa) - Number(!!a.isa));
  const working = ranked.filter((w) => w.state === "working");
  const shown = (working.length > 0 ? working : ranked).slice(0, max);
  if (shown.length === 0) return [];
  const barW = 8;
  const countW = Math.max(0, ...shown.map((w) => (w.isa ? `${w.isa.done}/${w.isa.total}`.length : 0)));
  const tail = countW > 0 ? 2 + barW + 1 + countW : 0;
  // The bar sits just past the longest label, not out at the panel's edge.
  const labelW = Math.min(Math.max(8, width - 2 - tail), Math.max(8, ...shown.map((w) => visible(w.label))));
  return shown.map((w) => {
    const st = STATE_STYLE[w.state];
    const label = truncate(w.label, labelW);
    let row = `${fgc(quiet(st.color))}▸${RESET} ${fgc(THEME.fgSoft)}${label}${RESET}`;
    if (w.isa) {
      row += " ".repeat(labelW - visible(label) + 2);
      const filled = Math.round((barW * w.isa.done) / w.isa.total);
      const full = w.isa.done >= w.isa.total;
      for (let i = 0; i < barW; i++) {
        row += i < filled ? fgc(quiet(full ? THEME.green : gradient(LETTER_STOPS, i / (barW - 1)))) + "▰" : `${fgc(THEME.faint)}▱`;
      }
      row += `${RESET} ${dim(`${w.isa.done}/${w.isa.total}`.padStart(countW))}`;
    }
    return row;
  });
}

/** Terminal, herdr and Helm versions and the clock, dropping the least important until it fits. */
function credits(data: CardData, width: number, now: Date): string {
  const items: Array<{ label: string; value: string; rank: number }> = [];
  if (data.terminal) items.push({ label: data.terminal.name, value: data.terminal.version ?? "", rank: 0 });
  if (data.herdrVersion) items.push({ label: "HERDR", value: data.herdrVersion, rank: 2 });
  if (data.helmVersion) items.push({ label: "HELM", value: data.helmVersion, rank: 3 });
  const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  items.push({ label: "", value: clock, rank: 1 });
  const render = (list: typeof items) =>
    list.map((i) => [i.label ? dim(i.label) : "", i.value ? `${fgc(THEME.fgSoft)}${i.value}${RESET}` : ""].filter(Boolean).join(" ")).join(sep);
  let list = [...items];
  while (list.length > 1 && visible(render(list)) > width) {
    const worst = list.reduce((a, b) => (b.rank > a.rank ? b : a));
    list = list.filter((i) => i !== worst);
  }
  return truncate(render(list), width);
}

// ── Card assembly ──────────────────────────────────────────────────────────

interface Frame {
  readonly rise: number;  // 0..1 of the blocks risen into place
  readonly text: number;  // 0..1 of the text block shown
}

const FINAL: Frame = { rise: 1, text: 1 };

// The banner grows with the pane; the panel under it stays a fixed, short block.
// HELM_PANEL_MAX_ROWS is the ceiling the tests hold on everything but the banner.
export const HELM_PANEL_MAX_ROWS = 7;
const PANEL_MAX = 50;

/** The panel under the banner, each line at most `w` wide. Without the banner it opens with H E L M. */
function textBlock(data: CardData, w: number, now: Date, withBrand: boolean): string[] {
  // One grid: the hairline and the focus rows share a width, so the block reads as a panel.
  const lines = withBrand ? [brandLine(w >= 34), hairline(w)] : [];
  if (data.fleet) {
    lines.push(agentLine(data.fleet), layoutLine(data.fleet), ...focusRows(data.fleet, w, 2));
  }
  lines.push(hairline(w), credits(data, w, now));
  return lines.map((l) => (visible(l) > w ? truncate(l.replace(/\x1b\[[0-9;]*m/g, ""), w) : l));
}

function composeCard(data: CardData, width: number, rows: number, f: Frame, now: Date): string[] {
  const avail = Math.max(10, width - 4);
  const scale = bannerScale(width, rows);
  const block = textBlock(data, Math.min(PANEL_MAX, avail), now, scale === null);
  const shown = Math.round(block.length * f.text);
  const blockW = Math.max(...block.map(visible));
  const blockPad = " ".repeat(Math.max(0, Math.floor((width - blockW) / 2)));
  const panel = block.map((l, i) => (i < shown ? blockPad + l : ""));
  if (!scale) return ["", ...panel, ""];

  const banner = bannerBlocks(scale);
  const cv = new Canvas(banner.width, bannerPxH(scale));
  drawBanner(cv, banner.blocks, f.rise);
  const pad = " ".repeat(Math.max(0, Math.floor((width - banner.width) / 2)));
  const art = renderHalfBlocks(cv).map((l) => (pad + l).replace(/\s+(\x1b\[0m)*$/, "") + RESET);
  const tagline = "the LifeOS terminal";
  const tagPad = " ".repeat(Math.max(0, Math.floor((width - tagline.length) / 2)));
  const tag = f.text > 0 ? `${tagPad}${dim(tagline)}` : "";
  // A blank row on each side of the tagline gives the banner room.
  return ["", ...art, "", tag, "", ...panel, ""];
}

// ── Main ───────────────────────────────────────────────────────────────────

// The blocks rise into place in climb order, up the ascent and on through H E L M,
// while the panel writes in, top to bottom.
const FRAMES: readonly Frame[] = Array.from({ length: 16 }, (_, i) => {
  const t = (i + 1) / 17;
  return { rise: t, text: t };
});
const FRAME_MS = 38; // 16 frames + final ≈ 650 ms

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const width = terminalWidth(args.width);
  const rows = terminalRows();
  const root = await claudeDir();
  const data = await loadCardData(root);
  const now = new Date();
  const animate = !args.isStatic && process.stdout.isTTY === true;

  const final = composeCard(data, width, rows, FINAL, now);
  if (!animate || final.length + 1 >= rows) {
    // Redrawing in place needs the whole card on screen; otherwise print it once.
    process.stdout.write(final.join("\n") + "\n");
    return;
  }

  const height = final.length;
  const restore = () => process.stdout.write("\x1b[?25h");
  process.on("SIGINT", () => { restore(); process.exit(130); });
  process.stdout.write("\x1b[?25l");
  try {
    let first = true;
    for (const f of FRAMES) {
      const lines = composeCard(data, width, rows, f, now);
      process.stdout.write((first ? "" : `\x1b[${height}A\r`) + lines.map((l) => l + "\x1b[K").join("\n") + "\n");
      first = false;
      await Bun.sleep(FRAME_MS);
    }
    process.stdout.write(`\x1b[${height}A\r` + final.map((l) => l + "\x1b[K").join("\n") + "\n");
  } finally {
    restore();
  }
}

if (import.meta.main) await main();
