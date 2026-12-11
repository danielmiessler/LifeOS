#!/usr/bin/env bun
/**
 * ScreenTour — build a silent screen-tour film from one real capture of a page. A framed window holds the capture and
 * one paused GSAP timeline moves the camera through a list of moves (scroll, zoom to a part), with highlight boxes
 * that fade in on the parts the film is about.
 *
 *   bun ScreenTour.ts --spec <tour.json> --dir <project> [--force]
 *
 * Contract: ScreenTour.help.md. Exit: 0 written, 1 invalid spec or an existing project without --force, 2 usage.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { recordIntent, stageGsap } from "../../../LIFEOS/TOOLS/HyperFrames/HyperFrames.ts";
import { embedFonts, injectFonts, registerAfterFonts, roleFaces, type FontFaceSpec } from "../../../LIFEOS/TOOLS/HyperFrames/fonts.ts";
import { LIFEOS_THEME } from "./Theme.ts";

/** A spec the tool refuses, with the reason in words. */
export class TourError extends Error {}

type Rect = [number, number, number, number];
export type Move = { at: number; for: number; zoom?: number; scroll?: number; focus?: Rect };
export type Highlight = { from: number; to: number; rect: Rect };
export type Tour = {
  label: string;
  shot: string;
  pageWidth: number;
  duration?: number;
  size?: { width: number; height: number; fps?: number };
  colors?: { ground?: string; deep?: string; accent?: string; border?: string; text?: string };
  font?: { family: string; file: string; weight?: number };
  moves: Move[];
  highlights?: Highlight[];
};
export type Frame = { W: number; H: number; fps: number; duration: number; winW: number; winH: number; k: number; worldH: number; pageWidth: number; pageHeight: number };

const HEX = /^#[0-9a-fA-F]{3,8}$/;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function rect(v: unknown, what: string, f: Frame): Rect {
  if (!Array.isArray(v) || v.length !== 4 || !v.every(num)) throw new TourError(what + " must be [x1, y1, x2, y2] in page pixels");
  const [a, b, c, d] = v as Rect;
  if (c <= a || d <= b) throw new TourError(what + " has no area");
  if (a < 0 || b < 0 || c > f.pageWidth + 1 || d > f.pageHeight + 1) throw new TourError(what + " is outside the page (" + f.pageWidth + " x " + Math.round(f.pageHeight) + ")");
  return [a, b, c, d];
}

/** The film's frame and the capture's place in it. Coordinates in a spec are page pixels at pageWidth. */
export function frame(t: Tour, image: { width: number; height: number }): Frame {
  const W = t.size?.width ?? 1440, H = t.size?.height ?? 1080, fps = t.size?.fps ?? 30, duration = t.duration ?? 10;
  if (![W, H, fps, duration].every(num) || W % 2 || H % 2 || W < 640 || H < 360) throw new TourError("size needs even width and height of at least 640 x 360");
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) throw new TourError("size.fps must be a whole number from 1 to 60");
  if (duration < 10 || duration > 60) throw new TourError("duration must be 10 to 60 seconds (X takes nothing shorter in a thread film)");
  const pageWidth = t.pageWidth;
  if (!num(pageWidth) || pageWidth <= 0 || pageWidth > image.width) throw new TourError("pageWidth is required: the CSS width the capture was taken at (the width the Viewport probe reports), never more than the image's pixel width");
  const winW = W - 120, winH = H - 180;
  return { W, H, fps, duration, winW, winH, k: winW / pageWidth, worldH: (image.height / image.width) * winW, pageWidth, pageHeight: (image.height / image.width) * pageWidth };
}

/** Where the capture sits for one move: scrolled to a page offset, or centred on a part, never past the capture's edge. */
export function camera(m: Move, f: Frame): { x: number; y: number; scale: number } {
  const z = m.zoom ?? 1;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(Math.min(lo, hi), v));
  let x = (f.winW - f.winW * z) / 2, y = -(m.scroll ?? 0) * f.k * z;
  if (m.focus) {
    const [a, b, c, d] = m.focus.map((v) => v * f.k);
    x = f.winW / 2 - ((a + c) / 2) * z;
    y = f.winH / 2 - ((b + d) / 2) * z;
  }
  return { x: +clamp(x, f.winW - f.winW * z, 0).toFixed(1), y: +clamp(y, f.winH - f.worldH * z, 0).toFixed(1), scale: z };
}

/** Refuse a spec that would render wrong or fail the film eval; return it with defaults filled. */
export function validate(raw: unknown, f: Frame): Tour {
  const t = raw as Tour;
  if (typeof t?.label !== "string" || !t.label.trim()) throw new TourError("label is required: the product's name, then the page address");
  if (!/[A-Z]/.test(t.label)) throw new TourError("label has no capital letter; the film eval's type check fails an all-lowercase label, so write the product name before the address");
  if (!Array.isArray(t.moves) || t.moves.length === 0) throw new TourError("moves needs at least one camera move");
  let end = 0;
  const moves = t.moves.map((m, i) => {
    const what = "move " + (i + 1);
    if (!num(m.at) || !num(m.for) || m.at < 0 || m.for <= 0) throw new TourError(what + " needs at >= 0 and for > 0 (seconds)");
    if (m.at < end - 0.001) throw new TourError(what + " starts before the move before it ends");
    if (m.at + m.for > f.duration) throw new TourError(what + " runs past the film's " + f.duration + " s");
    if ((m.scroll === undefined) === (m.focus === undefined)) throw new TourError(what + " needs exactly one of scroll or focus");
    const zoom = m.zoom ?? 1;
    if (!num(zoom) || zoom < 1 || zoom > 3) throw new TourError(what + " zoom must be 1 to 3");
    if (m.scroll !== undefined && (!num(m.scroll) || m.scroll < 0 || m.scroll > f.pageHeight)) throw new TourError(what + " scroll is outside the page");
    end = m.at + m.for;
    return { at: m.at, for: m.for, zoom, ...(m.focus ? { focus: rect(m.focus, what + " focus", f) } : { scroll: m.scroll }) };
  });
  const stops = [0, ...moves.flatMap((m) => [m.at, m.at + m.for]), f.duration];
  for (let i = 0; i < stops.length; i += 2) {
    if (stops[i + 1] - stops[i] > 4) throw new TourError("the camera holds still for " + (stops[i + 1] - stops[i]).toFixed(1) + " s from " + stops[i] + " s; the film eval fails a still stretch over 4 s, so add a move there");
  }
  const moving = moves.reduce((s, m) => s + m.for, 0);
  if (moving < f.duration / 2) throw new TourError("the camera moves for " + moving.toFixed(1) + " of " + f.duration + " s; the film eval wants motion in at least half the film");
  if (t.font !== undefined) {
    if (typeof t.font.family !== "string" || !/^[\w .-]+$/.test(t.font.family)) throw new TourError("font.family must be a plain family name");
    if (typeof t.font.file !== "string" || !t.font.file) throw new TourError("font.file is required: the face's .woff2, as a path beside the spec");
    const w = t.font.weight ?? 400;
    if (!Number.isInteger(w) || w < 100 || w > 900) throw new TourError("font.weight must be a whole number from 100 to 900");
  }
  const highlights = (t.highlights ?? []).map((h, i) => {
    const what = "highlight " + (i + 1);
    if (!num(h.from) || !num(h.to) || h.from < 0 || h.to - h.from < 0.9 || h.to > f.duration) throw new TourError(what + " needs 0 <= from, at least 0.9 s on screen, and to <= " + f.duration);
    return { from: h.from, to: h.to, rect: rect(h.rect, what + " rect", f) };
  });
  for (const [k, v] of Object.entries(t.colors ?? {})) if (typeof v !== "string" || !HEX.test(v)) throw new TourError("colors." + k + " must be a hex colour");
  return { ...t, moves, highlights };
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The composition. Pure: the same tour, frame and faces give the same bytes. */
export function buildTourHtml(t: Tour, f: Frame, faces: readonly FontFaceSpec[], weight = 400, transform = "none"): string {
  const c = LIFEOS_THEME.colors;
  const ground = t.colors?.ground ?? c.background, deep = t.colors?.deep ?? c.backgroundDark, accent = t.colors?.accent ?? c.accent;
  const border = t.colors?.border ?? c.backgroundAlt, text = t.colors?.text ?? c.text;
  const px = (n: number) => n.toFixed(1) + "px";
  const boxes = (t.highlights ?? []).map((h, i) => {
    const [a, b, cc, d] = h.rect.map((v) => v * f.k);
    return '<div class="hl" id="hl' + i + '" style="left:' + px(a - 6) + ";top:" + px(b - 6) + ";width:" + px(cc - a + 12) + ";height:" + px(d - b + 12) + '"></div>';
  }).join("\n      ");
  const tl: string[] = [
    'tl.from("#win",{y:28,duration:0.8,ease:"power3.out"},0.05);',
    'tl.from("#bar",{y:-10,duration:0.6,ease:"power2.out"},0.2);',
  ];
  for (const m of t.moves) {
    const cam = camera(m, f);
    tl.push('tl.to("#world",{x:' + cam.x + ",y:" + cam.y + ",scale:" + cam.scale + ",duration:" + m.for + ',ease:"power2.inOut"},' + m.at + ");");
  }
  (t.highlights ?? []).forEach((h, i) => {
    tl.push('tl.fromTo("#hl' + i + '",{opacity:0,scale:1.04},{opacity:1,scale:1,duration:0.45,ease:"power2.out"},' + h.from + ");");
    if (h.to <= f.duration - 0.5) tl.push('tl.to("#hl' + i + '",{opacity:0,duration:0.4,ease:"power2.in"},' + h.to + ");");
  });
  const family = "'" + faces[0].family.replace(/[^\w .-]/g, "") + "',monospace";
  const html = '<!doctype html>\n<html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=' + f.W + ", height=" + f.H + '" />\n' +
    '<script src="./vendor/gsap.min.js"></script>\n<style>\n' +
    "body{margin:0;background:" + deep + "}\n" +
    "#root{position:relative;width:" + f.W + "px;height:" + f.H + "px;overflow:hidden;background:radial-gradient(ellipse at 25% 10%,color-mix(in srgb," + accent + " 8%,transparent),transparent 55%)," + ground + ";font-family:" + family + ";font-weight:" + weight + ";color:" + text + "}\n" +
    "#bar{position:absolute;left:60px;top:58px;display:flex;align-items:center;gap:14px;font-size:26px;text-transform:" + transform + ";color:" + accent + "}\n" +
    "#bar .dot{width:12px;height:12px;border-radius:50%;background:" + accent + "}\n" +
    "#win{position:absolute;left:60px;top:120px;width:" + f.winW + "px;height:" + f.winH + "px;border-radius:20px;overflow:hidden;border:1px solid " + border + ";box-shadow:0 30px 80px rgba(0,0,0,.45);background:" + ground + "}\n" +
    "#world{position:absolute;left:0;top:0;width:" + f.winW + "px;height:" + px(f.worldH) + ";transform-origin:0 0}\n" +
    "#world img{display:block;width:" + f.winW + "px;height:" + px(f.worldH) + "}\n" +
    ".hl{position:absolute;border:4px solid " + accent + ";border-radius:12px;box-shadow:0 0 0 9999px color-mix(in srgb," + deep + " 35%,transparent),0 0 28px color-mix(in srgb," + accent + " 55%,transparent);opacity:0}\n" +
    "</style></head><body>\n" +
    '<div id="root" data-composition-id="main" data-start="0" data-duration="' + f.duration + '" data-width="' + f.W + '" data-height="' + f.H + '" data-fps="' + f.fps + '">\n' +
    '  <div id="bar" class="clip" data-start="0" data-duration="' + f.duration + '" data-track-index="2"><span class="dot"></span><span>' + escapeHtml(t.label) + "</span></div>\n" +
    '  <div id="win" class="clip" data-start="0" data-duration="' + f.duration + '" data-track-index="1">\n    <div id="world">\n      <img src="assets/shot.png" alt="" />\n      ' + boxes + "\n    </div>\n  </div>\n</div>\n" +
    "<script>\nconst tl = gsap.timeline({ paused: true });\n" + tl.join("\n") + "\ntl.to({}, {duration:0.01}, " + (f.duration - 0.01).toFixed(2) + ");\n" + registerAfterFonts("main", "tl") + "\n</script></body></html>\n";
  return injectFonts(html, embedFonts(faces));
}

function imageSize(file: string): { width: number; height: number } {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" }).trim();
  const [width, height] = out.split(",").map(Number);
  if (!num(width) || !num(height) || width <= 0 || height <= 0) throw new TourError(file + " is not a readable image");
  return { width, height };
}

/** The intent every screen tour is made for; its Evals section declares what the seam runs on the final render. */
export const SCREEN_TOUR_INTENT = join(import.meta.dir, "..", "Intents", "ScreenTour.md");

function projectAsset(base: string, file: string, kind: "capture" | "font"): string {
  if (isAbsolute(file)) throw new TourError(`${kind} must be a relative path in the tour project`);
  const path = resolve(base, file);
  const inside = (candidate: string) => {
    const rel = relative(base, candidate);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  };
  if (!inside(path)) throw new TourError(`${kind} must stay inside the tour project`);
  if (!existsSync(path)) throw new TourError(`${kind} file not found: ${file}`);
  const real = realpathSync(path);
  if (!inside(real) || !statSync(real).isFile()) throw new TourError(`${kind} must be a file inside the tour project`);
  return real;
}

export async function buildTour(specPath: string, dir: string, force = false): Promise<{ index: string; intent: string; frame: Frame }> {
  const abs = resolve(specPath), base = realpathSync(dirname(abs));
  let raw: Tour;
  try { raw = JSON.parse(readFileSync(abs, "utf8")) as Tour; } catch (e) { throw new TourError(abs + ": not valid JSON (" + (e as Error).message + ")"); }
  if (typeof raw?.shot !== "string") throw new TourError("shot is required: the capture, as a path beside the spec");
  const shot = projectAsset(base, raw.shot, "capture");
  const f = frame(raw, imageSize(shot));
  const t = validate(raw, f);
  const src = t.font && projectAsset(base, t.font.file, "font");
  if (src && (!src.toLowerCase().endsWith(".woff2") || await Bun.file(src).slice(0, 4).text() !== "wOF2")) {
    throw new TourError("font file must be a WOFF2 font");
  }
  const out = resolve(dir), index = join(out, "index.html");
  if (existsSync(index) && !force) throw new TourError(index + " exists; pass --force to replace it");
  mkdirSync(join(out, "assets"), { recursive: true });
  copyFileSync(shot, join(out, "assets", "shot.png"));
  const role = roleFaces("code");
  let faces: readonly FontFaceSpec[] = role.faces;
  let weight = Number(role.faces[0]?.weight ?? 400) || 400, transform: string = role.textTransform;
  // A rebuild without a font must not leave the last build's face behind for the film eval to hold the film to.
  rmSync(join(out, "TypeRoles.json"), { force: true });
  rmSync(join(out, "fonts"), { recursive: true, force: true });
  if (t.font && src) {
    weight = t.font.weight ?? 400;
    transform = "none";
    mkdirSync(join(out, "fonts"), { recursive: true });
    const rel = "fonts/" + basename(src);
    copyFileSync(src, join(out, rel));
    faces = [{ family: t.font.family, path: join(out, rel), weight: t.font.weight ?? 400 }];
    writeFileSync(join(out, "TypeRoles.json"), JSON.stringify({ product: { case: "sentence", faces: [{ family: t.font.family, file: rel, weight: t.font.weight ?? 400 }] } }, null, 2));
  }
  const html = buildTourHtml(t, f, faces, weight, transform);
  invariant(html.includes('data-composition-id="main"') && html.includes("__timelines"), "ScreenTour HTML lost its root or timeline registration");
  invariant(html.split('tl.to("#world"').length - 1 === t.moves.length, "ScreenTour HTML lost a camera move");
  writeFileSync(index, html);
  await stageGsap(out);
  return { index, intent: recordIntent(out, SCREEN_TOUR_INTENT), frame: f };
}

const USAGE = "usage: bun ScreenTour.ts --spec <tour.json> --dir <project> [--force]";

if (import.meta.main) {
  const a = process.argv.slice(2);
  const get = (flag: string) => { const i = a.indexOf(flag); return i >= 0 ? a[i + 1] : undefined; };
  const spec = get("--spec"), dir = get("--dir");
  if (!spec || !dir) { console.error("✗ --spec and --dir are required\n" + USAGE); process.exit(2); }
  try {
    const r = await buildTour(spec, dir, a.includes("--force"));
    console.log("✓ " + r.index + "\n✓ " + r.intent + "\n  " + r.frame.W + "x" + r.frame.H + " at " + r.frame.fps + " fps, " + r.frame.duration + " s; page " + r.frame.pageWidth + " x " + Math.round(r.frame.pageHeight) + " px");
  } catch (e) {
    console.error("✗ " + (e as Error).message);
    process.exit(1);
  }
}
