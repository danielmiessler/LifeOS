#!/usr/bin/env bun
/**
 * AuthorScenes.ts — the `scenes` stage of a concept run: one bespoke scene module per storyboard beat, authored by
 * one model call each, all at once, each linted and previewed on one shared SceneBench before it is kept.
 *
 *   bun AuthorScenes.ts --run <slug|dir> [--beats a,b] [--force] [--concurrency 8]
 *
 * Reads Meaning/Storyboard.json, Script.json and Narration/timeline.json (the storyboard step's output). For every scene
 * beat, capped at --concurrency at a time: the prompt hands over the SceneContract types verbatim, the beat's storyboard
 * entry, its words on beat-local time, the env numbers, the ink and type role names and one worked example
 * (SceneExample.scene.ts); the model answers `{ "module": "<ts source>" }`. The candidate is written to
 * Scenes/.candidates/<id>.<attempt>.scene.ts and linted (SceneCheck: static and runtime); a failure goes back with its
 * problem list, at most twice. A pass is previewed at each moment and just before the exit (Scenes/preview/<id>/), moved
 * to Scenes/<id>.scene.ts and recorded in Scenes/manifest.json.
 *
 * Hand-written wins: a scene file with no manifest entry, or whose bytes differ from the generated sha recorded, is
 * `hand`. It is never overwritten and is re-linted every run; a failing hand scene fails the stage. A generated scene is
 * re-authored only when its beat changed (beatSha256) or with --force.
 *
 * Exit: 0 every scene passes · 1 a beat failed after its retries (each named, with its last lint report) · 2 usage.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { inferenceModel, type Lane, type ModelCall, type ModelResponse } from "../../../LIFEOS/TOOLS/VideoMeaning/engine.ts";
import type { MeaningMap } from "../../../LIFEOS/TOOLS/VideoMeaning/schema.ts";
import type { AlignmentResult } from "./Align.ts";
import { argValue, hasFlag, readJson, resolveRunDir, runPaths, writeJson, type Post, type RunMeta, type Script, type Timeline } from "./Lib.ts";
import { cardSeconds, GAP, SWAP } from "./Motion.ts";
import type { SceneLintReport, SceneProblem } from "./SceneCheck.ts";
import { readStoryboard, resolveMoments, storyboardPaths, type AuthoredBeat, type AuthoredStoryboard } from "./Storyboard.ts";
import * as Theme from "./Theme.ts";

export const SCENE_LANE: Lane = { vendor: "anthropic", level: "high", timeout: 240_000 };
/** A failing candidate goes back with its lint output at most this many times. */
export const SCENE_RETRIES = 2;
export const DEFAULT_CONCURRENCY = 8;
export const MAX_SCENE_BYTES = 24 * 1024;
export const MAX_SCENE_LINES = 400;
export const INK_ROLES = ["ground", "ink", "secondary", "muted", "rule", "connector", "accent", "codeGround"] as const;

/** The SceneBench calls this stage makes (SceneCheck.ts); tests hand in a fake. */
export interface Bench {
  lint(beat: string, file: string): Promise<SceneLintReport>;
  preview(beat: string, file: string, times: number[], o?: { guides?: boolean; outDir?: string }): Promise<string[]>;
  close(): Promise<void>;
}

export const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const shaText = (s: string) => createHash("sha256").update(s).digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const r2 = (n: number) => Math.round(n * 100) / 100;

// ─────────────────────────────────────────────────────────────── paths and manifest

export function scenePaths(runDir: string) {
  const dir = join(runDir, "Scenes");
  return {
    dir, candidates: join(dir, ".candidates"), lint: join(dir, "lint"), preview: join(dir, "preview"), manifest: join(dir, "manifest.json"),
    module: (id: string) => join(dir, `${id}.scene.ts`),
    candidate: (id: string, attempt: number) => join(dir, ".candidates", `${id}.${attempt}.scene.ts`),
    lintReport: (id: string) => join(dir, "lint", `${id}.json`),
    previewDir: (id: string) => join(dir, "preview", id),
  };
}

/**
 * One scene's record. It extends SceneCheck's SceneManifestEntry (file, sha256, lint {ok, at, report, problems}, the
 * fields Build checks before staging) with how the scene came to be: its beat's sha, generated or hand, the attempts,
 * the model and the seconds it took, and the sha of the bytes its lint report is of.
 */
export interface ManifestEntry { file: string; sha256: string; beatSha256: string; origin: "generated" | "hand"; attempts: number; lint: { ok: boolean; sha256: string; at: string; report: string; problems: number }; model: string | null; seconds: number }
/** Scenes/manifest.json: SceneCheck's version-1 manifest (`scenes`, read by Build and SceneCheck), plus the storyboard it was made from. */
export interface Manifest { version: 1; storyboardSha256: string; scenes: Record<string, ManifestEntry> }

export function readManifest(runDir: string): Manifest | null {
  const p = scenePaths(runDir).manifest;
  return existsSync(p) ? readJson<Manifest>(p) : null;
}

/**
 * Write Scenes/manifest.json. Every entry's file on disk has the recorded sha, and its lint record is the lint report
 * on disk for that beat (same ok, same sha); a passing lint is of the file recorded.
 */
export function writeManifest(runDir: string, m: Manifest): void {
  const sp = scenePaths(runDir);
  invariant(m.version === 1 && /^[0-9a-f]{64}$/.test(m.storyboardSha256), "a scene manifest names the storyboard it was made from");
  for (const [id, e] of Object.entries(m.scenes)) {
    const file = join(runDir, e.file);
    invariant(e.file === relative(runDir, sp.module(id)), `manifest ${id}: file must be Scenes/${id}.scene.ts, got ${e.file}`);
    invariant(existsSync(file) && sha(file) === e.sha256, `manifest ${id}: the sha recorded is not the sha of ${e.file} on disk`);
    const report = existsSync(sp.lintReport(id)) ? readJson<SceneLintReport>(sp.lintReport(id)) : null;
    invariant(report !== null && report.ok === e.lint.ok && report.sha256 === e.lint.sha256, `manifest ${id}: lint ${e.lint.ok ? "ok" : "failed"} does not match Scenes/lint/${id}.json`);
    invariant(!e.lint.ok || e.lint.sha256 === e.sha256, `manifest ${id}: a passing lint must be of the file recorded`);
  }
  const tmp = `${sp.manifest}.${process.pid}.tmp`;
  mkdirSync(sp.dir, { recursive: true });
  writeFileSync(tmp, JSON.stringify(m, null, 2) + "\n");
  renameSync(tmp, sp.manifest);
}

/** Whether a recorded entry is still true of the disk: its file has the recorded sha and its lint report is the one recorded. */
export function entryHolds(runDir: string, id: string, e: ManifestEntry): boolean {
  const sp = scenePaths(runDir), file = join(runDir, e.file);
  // An entry SceneCheck wrote on its own (no origin) was not authored by this stage: the scene reads as hand-written.
  if (e.origin !== "generated" && e.origin !== "hand") return false;
  if (e.file !== relative(runDir, sp.module(id)) || !existsSync(file) || sha(file) !== e.sha256 || !existsSync(sp.lintReport(id))) return false;
  const report = readJson<SceneLintReport>(sp.lintReport(id));
  return report.ok === e.lint.ok && report.sha256 === e.lint.sha256 && (!e.lint.ok || e.lint.sha256 === e.sha256);
}

// ─────────────────────────────────────────────────────────────── jobs

export interface SceneJob {
  id: string;
  beat: AuthoredBeat;
  seconds: number;
  start: number;
  exitAt: number;
  chapter?: string;
  words: { w: string; s: number; e: number }[];
  moments: { cue: string; show: string; at: number | null }[];
  overlays: { rect: Theme.Rect; from: number; to: number }[];
  previous?: { id: string; concept: string };
  next?: { id: string; concept: string };
  beatSha256: string;
}

interface ThemeOverlays { DISCLAIMER_ZONE?: Theme.Rect; disclaimerWindow?: { from: number; to: number } | ((total: number) => { from: number; to: number }) }

/** The overlay windows a beat's scene must keep clear (the disclaimer zone over its window on the first beat), as Theme states them. */
export function beatOverlays(beatStart: number, seconds: number, total: number, theme: ThemeOverlays = Theme as unknown as ThemeOverlays): SceneJob["overlays"] {
  const zone = theme.DISCLAIMER_ZONE, win = typeof theme.disclaimerWindow === "function" ? theme.disclaimerWindow(total) : theme.disclaimerWindow;
  if (!zone || !win) return [];
  const from = Math.max(0, win.from - beatStart), to = Math.min(seconds, win.to - beatStart);
  return to > from ? [{ rect: { ...zone }, from: r2(from), to: r2(to) }] : [];
}

/** Every scene beat of the run, with what its author needs: the storyboard entry, beat-local words and moments, and the env numbers. */
export function sceneJobs(runDir: string, storyboard: AuthoredStoryboard, script: Script, timeline: Timeline): SceneJob[] {
  const byId = new Map(storyboard.beats.map(b => [b.id, b]));
  const scenes = script.beats.map((b, i) => ({ b, i })).filter(({ b }) => (b.visual as { type: string }).type === "scene");
  return scenes.map(({ b, i }) => {
    const sb = byId.get(b.id);
    invariant(sb !== undefined, `Script beat ${b.id} is a scene with no storyboard beat: re-run the storyboard step`);
    const tl = timeline.beats.find(t => t.id === b.id);
    invariant(tl !== undefined, `Script beat ${b.id} has no timeline beat`);
    const seconds = tl.end - tl.start;
    const start = b.chapter ? cardSeconds + GAP : 0;
    const words = tl.words.map(w => ({ w: w.w, s: r2(w.s - tl.start), e: r2((w.e ?? w.s) - tl.start) }));
    const at = resolveMoments(sb.moments.map(m => m.cue), words);
    const moments = sb.moments.map((m, k) => ({ cue: m.cue, show: m.show, at: at[k] }));
    const prev = i > 0 ? byId.get(script.beats[i - 1].id) : undefined, next = byId.get(script.beats[i + 1]?.id ?? "");
    const job = {
      id: b.id, beat: sb, seconds: r2(seconds), start: r2(start), exitAt: r2(Math.max(start, seconds - SWAP)),
      ...(b.chapter ? { chapter: b.chapter } : {}),
      words, moments, overlays: beatOverlays(tl.start, seconds, timeline.total),
      ...(prev ? { previous: { id: prev.id, concept: prev.concept } } : {}),
      ...(next ? { next: { id: next.id, concept: next.concept } } : {}),
    };
    return { ...job, beatSha256: shaText(JSON.stringify({ beat: sb, visual: b.visual, chapter: b.chapter ?? null, seconds: job.seconds, start: job.start, words })) };
  });
}

// ─────────────────────────────────────────────────────────────── prompt

/** The exported type declarations of SceneContract.ts, verbatim: every `export interface` and `export type` statement. */
export function contractTypeBlock(src: string): string {
  const out: string[] = [];
  const re = /^export (?:interface|type) /gm;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (/^export type \{/.test(src.slice(m.index))) continue;
    let i = m.index, depth = 0, seen = false;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === "{") { depth++; seen = true; }
      else if (c === "}") { depth--; if (depth === 0 && src.startsWith("interface", m.index + 7)) { i++; break; } }
      else if (c === ";" && depth === 0) { i++; break; }
      else if (c === "\n" && depth === 0 && seen && !src.startsWith("interface", m.index + 7)) break;
    }
    out.push(src.slice(m.index, i).trimEnd());
  }
  return out.join("\n");
}

export const SCENE_SYSTEM = `You write one animated scene for a narrated explainer video: a TypeScript module that acts out one beat's idea as a picture while the author's words for that beat are spoken. The scene is drawn with DOM and SVG on a 1920x1080 frame, in a small ink palette on a plain paper ground, as a pure function of time.

The outcome: a viewer with the sound off understands the beat's idea from the picture, and each piece of the picture lands on the spoken words it belongs to (env.moments, kit.cue, kit.schedule). Something visibly moves at least every 3 seconds (a breath, a drift, a build), and the composition is calm, legible and well spaced, with nothing drawn outside env.room or over an overlay during its window.

The contract (a lint enforces every line; a breach is sent back to you):
- The only import is \`import type { Scene } from "videoessay:scene";\`. The module's top level holds only const declarations of literals, pure helper functions and \`export default scene\`. Nothing runs at load.
- Build every element once, through kit.h and kit.svg only, positioned absolutely in frame pixels. update(t) sets every moving style, attribute and transform absolutely from t (beat-local seconds): no accumulated state, no reading the DOM back. Never fade or hide the root: the page owns the exit.
- Colours: only env.ink roles, env.highlight, kit.mixColor of two of those, "transparent", "none", "currentColor", and opacity. Never write a colour literal (no #hex, rgb(), hsl(), or colour names).
- Type: only kit.text(role, content, colour) or kit.typeStyle(role, colour). Never set fontFamily, font, fontWeight or fontStyle. Visible text must be one of env.onScreenText (or a prefix of one, for a typing effect), never any other words, and never in all lowercase.
- Names: read only your own names, kit, env, and these globals: Math.<member> (any but random; never alias or destructure Math), Number, String, Boolean, Array.from/isArray/of, Object.keys/values/entries/freeze/fromEntries, JSON, new Map, new Set, new Error, Infinity, NaN, undefined, isFinite, isNaN, parseFloat, parseInt. Nothing else (no document, window, Date, performance, timers, Reflect, Proxy, Event, fetch, Image, Promise, eval, Function), and no \`this\` or \`arguments\`.
- Touch only your own elements, and only through the kit: never .style, .setAttribute, .parentNode, .parentElement, .closest, .ownerDocument, siblings, .animate or addEventListener (use kit.css and kit.attrs), and never innerHTML or outerHTML. No async, await or generators; no url(), href or src; no CSS animation or transition keys (every value comes from t in update).
- Never write the strings constructor, prototype or __proto__, and never a computed key that is not a literal, in a member access or an object literal (write rings.forEach((r, k) => ...) instead of rings[k]).
- Tags: div, span, code, p, b, i, em, strong; svg, g, path, line, rect, circle, ellipse, polyline, polygon, text, tspan, defs, linearGradient, radialGradient, stop, clipPath, mask, marker.
- Ink stays inside env.safe, never meets env.keepOut (the presenter badge), and never meets an overlay rect between its from and to. Keep within env.room to be sure. Nothing appears before env.start.
- At most 400 lines and 24 KB. update(t) must be cheap (well under 8 ms).

Answer with one JSON object and nothing else: {"module": "<the complete TypeScript source of the module>"}`;

const sanitize = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null).replace(/#[0-9a-fA-F]{3,8}\b/g, "(a palette colour)"));

export function sceneUserPrompt(job: SceneJob, o: { contract: string; example: string; storyboard: AuthoredStoryboard }): string {
  const type = Object.entries(Theme.TYPE).map(([name, r]) => `${name} (${r.size} px${"transform" in r && r.transform ? `, ${r.transform}` : ""})`).join(", ");
  const room = { x: Theme.SAFE.x, y: Theme.SAFE.y, w: Theme.KEEP_OUT.x - Theme.COLLISION.pad - Theme.SAFE.x, h: Theme.SAFE.h };
  const { direction, ...beat } = job.beat;
  return [
    "The types your module is written against (SceneContract.ts, verbatim):",
    "```ts", o.contract, "```",
    "Style is Record<string, string | number | undefined> of camelCase CSS properties (numbers are px where CSS takes a length).",
    `CurveName is one of: enter, exit, draw, camera, highlight.`,
    "",
    `The video argues: ${o.storyboard.thesis}`,
    `Its motif, shared by every beat: ${o.storyboard.motif}`,
    ...(o.storyboard.world ? ["The director's world for the whole video (recurring objects keep this look in every beat):", JSON.stringify(sanitize(o.storyboard.world), null, 2)] : []),
    "",
    `This beat (${job.id}) from the storyboard:`,
    JSON.stringify(beat, null, 2),
    ...(direction ? ["The director's notes for this beat (picture, camera and motion as planned; positions are frame pixels):", JSON.stringify(sanitize(direction), null, 2)] : []),
    ...(job.previous ? [`The beat before (${job.previous.id}): ${job.previous.concept}`] : []),
    ...(job.next ? [`The beat after (${job.next.id}): ${job.next.concept}`] : []),
    "",
    "The words spoken in this beat, on beat-local seconds (env.words):",
    job.words.map(w => `${w.s.toFixed(2)} ${w.w}`).join("\n"),
    "",
    "Its moments as resolved on those words (env.moments; at is null when the cue is not spoken):",
    JSON.stringify(job.moments),
    "",
    "The env numbers:",
    JSON.stringify({ fps: 30, seconds: job.seconds, start: job.start, exitAt: job.exitAt, frame: { x: 0, y: 0, w: Theme.FRAME.w, h: Theme.FRAME.h }, safe: Theme.SAFE, room, keepOut: Theme.KEEP_OUT, overlays: job.overlays, onScreenText: job.beat.onScreenText }, null, 2),
    `The ink roles (env.ink, each a colour on the ground): ${INK_ROLES.join(", ")}; plus env.highlight. env.ink.ground is the paper itself.`,
    `The type roles for kit.text and kit.typeStyle (Theme TYPE): ${type}.`,
    "",
    "A worked example of a complete, passing module (invented content for a different beat):",
    "```ts", o.example, "```",
    "",
    "Write this beat's scene now, as the JSON object.",
  ].join("\n");
}

export function retryPrompt(base: string, module: string | null, problems: readonly { rule: string; detail: string; at?: number; line?: number }[]): string {
  return [
    base,
    "",
    module !== null ? "Your previous module:" : "Your previous answer was not usable.",
    ...(module !== null ? ["```ts", module, "```"] : []),
    "It failed these checks; fix every one and answer with the whole corrected module as the JSON object:",
    ...problems.map(p => `- [${p.rule}]${p.line !== undefined ? ` line ${p.line}` : ""}${p.at !== undefined ? ` at t=${p.at}` : ""} ${p.detail}`),
  ].join("\n");
}

// ─────────────────────────────────────────────────────────────── the stage

export interface AuthorOptions { beats?: string[]; force: boolean; concurrency: number }
export interface AuthorDeps {
  model?: ModelCall;
  openBench?: (runDir: string) => Promise<Bench>;
  contract?: string;
  example?: string;
  log?: (s: string) => void;
}
export interface BeatResult { id: string; ok: boolean; origin: "generated" | "hand"; action: "authored" | "kept" | "linted"; attempts: number; problems: { rule: string; detail: string; at?: number; line?: number }[]; report?: SceneLintReport }
export interface AuthorResult { code: 0 | 1 | 2; results: BeatResult[]; message?: string }

/** Run `work` over `items` with at most `limit` in flight. */
export async function pool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  invariant(Number.isInteger(limit) && limit >= 1, `concurrency must be a whole number ≥ 1, got ${limit}`);
  const out: R[] = new Array(items.length);
  let next = 0;
  const lane = async () => { for (let i = next++; i < items.length; i = next++) out[i] = await work(items[i]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

async function defaultBench(runDir: string): Promise<Bench> {
  const mod = (await import("./SceneCheck.ts")) as { SceneBench?: { open(dir: string, o?: { tabs?: number }): Promise<Bench> } };
  invariant(mod.SceneBench !== undefined, "SceneCheck.ts exports no SceneBench: the scene bench has not landed");
  return mod.SceneBench.open(runDir);
}

const answerModule = (r: ModelResponse): string | null => (r.ok && isObj(r.parsed) && typeof r.parsed.module === "string" && r.parsed.module.trim() ? r.parsed.module : null);

export async function authorScenes(runDir: string, opts: AuthorOptions, deps: AuthorDeps = {}): Promise<AuthorResult> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const paths = runPaths(runDir), sp = scenePaths(runDir), sbp = storyboardPaths(runDir);
  for (const f of [sbp.file, paths.script, paths.timeline]) if (!existsSync(f)) return { code: 2, results: [], message: `${f} is missing: run the storyboard step first (Meaning.ts --step storyboard)` };
  const ctx = {
    post: readJson<Post>(join(paths.source, "post.json")),
    words: readJson<AlignmentResult>(join(paths.narration, "words.json")),
    map: existsSync(join(runDir, "Meaning", "MeaningMap.json")) ? readJson<MeaningMap>(join(runDir, "Meaning", "MeaningMap.json")) : undefined,
    meta: readJson<RunMeta>(paths.meta),
  };
  const { storyboard } = readStoryboard(readJson<unknown>(sbp.file), ctx);
  const all = sceneJobs(runDir, storyboard, readJson<Script>(paths.script), readJson<Timeline>(paths.timeline));
  if (!all.length) return { code: 2, results: [], message: "Script.json has no scene beats: this is not a concept run's script" };
  const unknown = (opts.beats ?? []).filter(id => !all.some(j => j.id === id));
  if (unknown.length) return { code: 2, results: [], message: `--beats names no scene beat: ${unknown.join(", ")} (scene beats: ${all.map(j => j.id).join(", ")})` };
  const jobs = opts.beats?.length ? all.filter(j => opts.beats!.includes(j.id)) : all;

  const storyboardSha256 = sha(sbp.file);
  const prior = readManifest(runDir);
  // Only entries still true of the disk carry over: a file edited since its record has no entry (so it reads as hand-written).
  const manifest: Manifest = { version: 1, storyboardSha256, scenes: Object.fromEntries(Object.entries(prior?.scenes ?? {}).filter(([id, e]) => all.some(j => j.id === id) && entryHolds(runDir, id, e))) };
  for (const d of [sp.dir, sp.candidates, sp.lint, sp.preview]) mkdirSync(d, { recursive: true });

  // What each beat needs: a hand file is re-linted, a current generated one is kept, anything else is authored.
  type Plan = { job: SceneJob; kind: "hand" | "keep" | "author" };
  const plans: Plan[] = jobs.map(job => {
    // An entry this run cannot vouch for is gone already, so e is either true of the disk or absent.
    const file = sp.module(job.id), e = manifest.scenes[job.id];
    if (existsSync(file) && (!e || e.origin === "hand" || e.sha256 !== sha(file))) return { job, kind: "hand" };
    if (existsSync(file) && e && !opts.force && e.beatSha256 === job.beatSha256 && e.lint.ok && e.lint.sha256 === e.sha256) return { job, kind: "keep" };
    return { job, kind: "author" };
  });
  const contract = deps.contract ?? contractTypeBlock(readFileSync(join(import.meta.dir, "SceneContract.ts"), "utf8"));
  const example = deps.example ?? readFileSync(join(import.meta.dir, "SceneExample.scene.ts"), "utf8");
  const model = deps.model ?? inferenceModel();
  const needBench = plans.some(p => p.kind !== "keep");
  const bench = needBench ? await (deps.openBench ?? defaultBench)(runDir) : null;
  const record = (id: string, e: ManifestEntry) => { manifest.scenes[id] = e; writeManifest(runDir, manifest); };
  // A beat's lint report is about to be replaced: its old entry stops being true of the disk until the beat records again.
  const forget = (id: string) => { delete manifest.scenes[id]; };
  const lintRecord = (id: string, report: SceneLintReport): ManifestEntry["lint"] => ({ ok: report.ok, sha256: report.sha256, at: new Date().toISOString(), report: relative(runDir, sp.lintReport(id)), problems: report.problems.length });
  const lintTo = async (id: string, file: string): Promise<SceneLintReport> => {
    const report = await bench!.lint(id, file);
    invariant(report.sha256 === sha(file), `the lint report for ${id} is not of ${file} as it is on disk`);
    writeJson(sp.lintReport(id), report);
    return report;
  };

  const runOne = async ({ job, kind }: Plan): Promise<BeatResult> => {
    const t0 = Date.now(), file = sp.module(job.id), rel = relative(runDir, file);
    if (kind === "keep") { log(`scenes: ${job.id} is current (generated, lint ok, beat unchanged)`); return { id: job.id, ok: true, origin: "generated", action: "kept", attempts: 0, problems: [] }; }
    if (kind === "hand") {
      forget(job.id);
      const report = await lintTo(job.id, file);
      record(job.id, { file: rel, sha256: sha(file), beatSha256: job.beatSha256, origin: "hand", attempts: 0, lint: lintRecord(job.id, report), model: null, seconds: r2((Date.now() - t0) / 1000) });
      log(`scenes: ${job.id} is hand-written, so it wins (never overwritten); re-linted: ${report.ok ? "pass" : `${report.problems.length} problem(s)`}`);
      return { id: job.id, ok: report.ok, origin: "hand", action: "linted", attempts: 0, problems: report.problems, report };
    }
    const base = sceneUserPrompt(job, { contract, example, storyboard });
    const old = manifest.scenes[job.id];
    let module: string | null = null, problems: BeatResult["problems"] = [], report: SceneLintReport | undefined, executed: string | null = null;
    for (let attempt = 1; attempt <= 1 + SCENE_RETRIES; attempt++) {
      const user = attempt === 1 ? base : retryPrompt(base, module, problems);
      const r = await model({ pass: "direct", system: SCENE_SYSTEM, user, lane: SCENE_LANE }).catch((e: unknown): ModelResponse => ({ ok: false, output: "", error: e instanceof Error ? e.message : String(e) }));
      executed = r.executedModel ?? executed;
      const answer = answerModule(r);
      if (answer === null) { module = null; report = undefined; problems = [{ rule: "answer", detail: `the answer was not {"module": "<source>"}${r.error ? `: ${r.error}` : ""}` }]; log(`scenes: ${job.id} attempt ${attempt}: no module in the answer`); continue; }
      module = answer;
      const candidate = sp.candidate(job.id, attempt);
      writeFileSync(candidate, module);
      const lines = module.split("\n").length, bytes = Buffer.byteLength(module, "utf8");
      if (bytes > MAX_SCENE_BYTES || lines > MAX_SCENE_LINES) { report = undefined; problems = [{ rule: "size", detail: `${lines} lines, ${bytes} bytes: a scene is at most ${MAX_SCENE_LINES} lines and ${MAX_SCENE_BYTES} bytes` }]; log(`scenes: ${job.id} attempt ${attempt}: too large`); continue; }
      forget(job.id);
      report = await lintTo(job.id, candidate);
      if (!report.ok) { problems = report.problems; log(`scenes: ${job.id} attempt ${attempt}: lint found ${report.problems.length} problem(s): ${[...new Set(report.problems.map(p => p.rule))].join(", ")}`); continue; }
      const times = [...new Set([...job.moments.flatMap(m => (m.at === null ? [] : [r2(m.at)])), r2(Math.max(0, job.exitAt - 0.1))])].sort((a, b) => a - b);
      const shots = await bench!.preview(job.id, candidate, times, { outDir: sp.previewDir(job.id) });
      renameSync(candidate, file);
      record(job.id, { file: rel, sha256: sha(file), beatSha256: job.beatSha256, origin: "generated", attempts: attempt, lint: lintRecord(job.id, report), model: executed ?? `${SCENE_LANE.vendor}/${SCENE_LANE.level}`, seconds: r2((Date.now() - t0) / 1000) });
      log(`scenes: ✓ ${job.id} authored in ${attempt} attempt(s), ${r2((Date.now() - t0) / 1000)} s; ${shots.length} preview(s) in ${relative(runDir, sp.previewDir(job.id))}`);
      return { id: job.id, ok: true, origin: "generated", action: "authored", attempts: attempt, problems: [], report };
    }
    // The old generated scene (if any) stays on disk; its entry now says its lint report is the failed candidate's, so
    // nothing builds it and the next run re-authors it. With no new report written, the old entry still holds as it was.
    const lastReport = existsSync(sp.lintReport(job.id)) ? readJson<SceneLintReport>(sp.lintReport(job.id)) : null;
    if (old && existsSync(file)) record(job.id, lastReport && lastReport.sha256 !== old.lint.sha256 ? { ...old, lint: lintRecord(job.id, lastReport) } : old);
    return { id: job.id, ok: false, origin: "generated", action: "authored", attempts: 1 + SCENE_RETRIES, problems, ...(report ? { report } : {}) };
  };

  let results: BeatResult[];
  try {
    results = await pool(plans, opts.concurrency, p => runOne(p).catch((e: unknown): BeatResult => ({ id: p.job.id, ok: false, origin: p.kind === "hand" ? "hand" : "generated", action: p.kind === "hand" ? "linted" : "authored", attempts: 0, problems: [{ rule: "throws", detail: e instanceof Error ? e.message : String(e) }] })));
  } finally {
    await bench?.close();
  }
  if (!prior || JSON.stringify(prior) !== JSON.stringify(manifest)) writeManifest(runDir, manifest);
  const failed = results.filter(r => !r.ok);
  return { code: failed.length ? 1 : 0, results };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const run = argValue(argv, "--run");
  const concurrency = Number(argValue(argv, "--concurrency") ?? DEFAULT_CONCURRENCY);
  const beatsArg = argValue(argv, "--beats");
  if (!run || !Number.isInteger(concurrency) || concurrency < 1 || (hasFlag(argv, "--beats") && !beatsArg)) {
    console.error("usage: AuthorScenes.ts --run <slug|dir> [--beats a,b] [--force] [--concurrency 8]");
    process.exit(2);
  }
  const dir = resolveRunDir(run);
  const t0 = Date.now();
  const r = await authorScenes(dir, { beats: beatsArg?.split(",").map(s => s.trim()).filter(Boolean), force: hasFlag(argv, "--force"), concurrency });
  if (r.code === 2) { console.error(`✗ ${r.message}`); process.exit(2); }
  const failed = r.results.filter(x => !x.ok);
  for (const f of failed) {
    console.error(`✗ scene ${f.id} (${f.origin}) failed${f.origin === "generated" ? ` after ${f.attempts} attempt(s)` : ""}; last lint report${f.report ? ` (Scenes/lint/${f.id}.json)` : ""}:`);
    for (const p of f.problems) console.error(`    [${p.rule}]${p.line !== undefined ? ` line ${p.line}` : ""}${p.at !== undefined ? ` t=${p.at}` : ""} ${p.detail}`);
  }
  const counts = (a: BeatResult["action"]) => r.results.filter(x => x.ok && x.action === a).length;
  console.log(`${failed.length ? "✗" : "✓"} scenes: ${counts("authored")} authored, ${counts("kept")} kept, ${counts("linted")} hand-written re-linted, ${failed.length} failed, in ${Math.round((Date.now() - t0) / 1000)} s`);
  process.exit(r.code);
}
