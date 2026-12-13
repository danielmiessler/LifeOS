#!/usr/bin/env bun
/**
 * Compose.ts — turns a staged run into a HyperFrames project and renders it through the shared seam
 * (LIFEOS/TOOLS/HyperFrames). The only render path for essay, voice and thumbnail.
 *
 *   bun Compose.ts snapshot --run <slug|dir> --at 0.9,12,28 --out-dir <dir>   stills from the staged composition
 *
 * A project is the run's stage directory (public/runs/<slug>/, where Build.ts copies the captures, the
 * narration, the bed and the avatar) plus what this file writes into it:
 *
 *   index.html   the root (1920x1080, 30 fps, data-duration), <audio> for narration and bed, the embedded fonts
 *   essay.js     one script: the narration's per-frame spectrum from the seam's audioBands() (drives the presence
 *                layer), the staged props as base64 JSON (text in a script is data, never code the preflight
 *                reads), and Page.ts bundled for the browser. The registration gate stays inline in index.html, where
 *                HyperFrames' lint looks for `window.__timelines`
 *   vendor/      pinned GSAP from stageGsap()
 *
 * A clone run's badge carries no credit line (PagePresence creditContent) and needs no logo files.
 *
 * Code beats are tokenised here with shiki, so the page never highlights at render time.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { codeToTokens } from "shiki";
import { audioBands, audioBandsScript, autoWorkers, embedFonts, injectFonts, registerAfterFonts, render as hfRender, snapshot as hfSnapshot, stageGsap, type RenderResult } from "../../../LIFEOS/TOOLS/HyperFrames/HyperFrames.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { recordRenderOf, type RecordRenderResult } from "../../../LIFEOS/TOOLS/lib/RenderProvenance.ts";
import type { EssayProps } from "./CompositionTypes.ts";
import { ENCODE_CRF, FPS, HEIGHT, OUTPUT_SCALE, WIDTH, argValue, configuredFaces, publicDir, resolveRunDir, sha256 } from "./Lib.ts";
import { durationInFrames, type PageProps } from "./Page.ts";
import type { CodeToken } from "./PageVisuals.ts";
import { CORNER_LOGO_OPACITY, CORNER_LOGO_RECT, DEFAULT_PALETTE, FACES, FRAME } from "./Theme.ts";

export const COMPOSITION_ID = "essay";
/**
 * Every Theme FACES face, embedded from its Config.json file as a data URI under the family, weight and style the
 * page sets. Throws naming every missing face or file: the composition never falls back to a system or web font.
 */
export function essayFonts() {
  return embedFonts(configuredFaces().map((f) => ({ family: f.family, path: f.path, weight: f.weight, style: f.style })));
}

/** The one import a scene module may make (type-only); the bundler resolves it to SceneContract.ts. */
export const SCENE_SPECIFIER = "videoessay:scene";
const SCENE_CONTRACT = join(import.meta.dir, "SceneContract.ts");

/** The scene beats of a script, in order: the ids Compose must register. */
export const sceneBeatIds = (script: EssayProps["script"]): string[] => script.beats.filter((b) => b.visual.type === "scene").map((b) => b.id);

/**
 * Bundle Page.ts and the run's staged scenes for the browser into one iife (the body of `essay.js`). Writes two entries
 * into the stage dir: `scenes.entry.ts` imports each staged `scenes/<id>.scene.ts` and registers them by beat id
 * (SceneContract.registerScenes), and `essay.entry.ts` imports that, then Page.ts, so every scene is registered before
 * the page mounts. The staged ids must be exactly the script's scene beats, and each staged file must still hash to
 * `props.scenes`: a scene missing from the bundle would throw in mount and the page would never register its timeline.
 */
export async function bundlePage(props: Pick<EssayProps, "script" | "scenes">, stageDir: string, o: { bench?: boolean } = {}): Promise<string> {
  const ids = sceneBeatIds(props.script);
  const staged = Object.keys(props.scenes ?? {});
  invariant(ids.length === staged.length && ids.every((id) => staged.includes(id)), `staged scenes [${staged.join(", ")}] must equal the script's scene beats [${ids.join(", ")}]`);
  for (const id of ids) {
    const f = join(stageDir, "scenes", `${id}.scene.ts`);
    invariant(existsSync(f), `${f}: scene not staged`);
    invariant(sha256(readFileSync(f)) === props.scenes![id], `${f}: staged scene changed after staging (sha256 differs from props.scenes)`);
  }
  const scenesEntry = ids.length
    ? [`import { registerScenes } from ${JSON.stringify(SCENE_CONTRACT)};`, ...ids.map((id, k) => `import scene${k} from ${JSON.stringify(`./scenes/${id}.scene.ts`)};`), `registerScenes({ ${ids.map((id, k) => `${JSON.stringify(id)}: scene${k}`).join(", ")} });`, ""].join("\n")
    : "export {};\n";
  writeFileSync(join(stageDir, "scenes.entry.ts"), scenesEntry);
  const entry = join(stageDir, "essay.entry.ts");
  // The bench (SceneCheck.ts) also reads back the mounted scene and the page's own ink measure; a render never carries it.
  const bench = o.bench ? `import { mountedScene } from ${JSON.stringify(SCENE_CONTRACT)};\nimport { inkRects, keepOut } from ${JSON.stringify(join(import.meta.dir, "PageVisuals.ts"))};\n(window as unknown as Record<string, unknown>).__veSceneBench = { mountedScene, inkRects, keepOut };\n` : "";
  writeFileSync(entry, `import "./scenes.entry.ts";\nimport ${JSON.stringify(join(import.meta.dir, "Page.ts"))};\n${bench}`);
  const out = await Bun.build({
    entrypoints: [entry], target: "browser", format: "iife", minify: false,
    plugins: [{ name: SCENE_SPECIFIER, setup(build) { build.onResolve({ filter: /^videoessay:scene$/ }, () => ({ path: SCENE_CONTRACT })); } }],
  });
  if (!out.success) throw new Error(`Page.ts bundle failed:\n${out.logs.map(String).join("\n")}`);
  invariant(out.outputs.length === 1, `Page.ts bundle produced ${out.outputs.length} files, expected 1`);
  const js = await out.outputs[0].text();
  // Bun prints an identifier-safe key bare and the rest quoted: read both.
  const registered = [...js.matchAll(/registerScenes\(\{([\s\S]*?)\}\)/g)].flatMap((m) => [...m[1].matchAll(/(?:"([a-z][a-z0-9-]*)"|\b([a-z][a-z0-9]*))\s*:/g)].map((x) => x[1] ?? x[2]));
  invariant(registered.length === ids.length && ids.every((id) => registered.includes(id)), `the bundle registers [${registered.join(", ")}], expected [${ids.join(", ")}]`);
  return js;
}

async function highlight(props: EssayProps): Promise<Record<string, CodeToken[][]>> {
  const out: Record<string, CodeToken[][]> = {};
  for (const b of props.script.beats) {
    if (b.visual.type !== "code") continue;
    const v = b.visual;
    try {
      const r = await codeToTokens(v.code, { lang: v.lang as never, theme: "github-dark-default" });
      out[b.id] = r.tokens.map((line) => line.map((t) => ({ content: t.content, ...(t.color ? { color: t.color } : {}) })));
    } catch (e) {
      // An unknown language renders as plain text; say so rather than hide it.
      console.warn(`· ${b.id}: shiki could not highlight "${v.lang}" (${(e as Error).message}); plain text`);
    }
  }
  return out;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/**
 * The page's Content-Security-Policy. Nothing loads from anywhere but the staged project (fonts and images may also be
 * data: URIs), no script runs from a string (no 'unsafe-eval': eval and Function() throw), and no frame, object, worker,
 * form or base element can load or navigate. GSAP and the HyperFrames runtime need none of what it refuses: a staged
 * voice project under it passes HyperFrames check and snapshots with no CSP violation (2026-12-09).
 */
export const PAGE_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

function page(body: string, head = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=${WIDTH}, height=${HEIGHT}" />
<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}" />
<script src="./vendor/gsap.min.js"></script>
<style>
html, body { margin: 0; padding: 0; background: #000; }
#root { position: relative; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; }
#stage { position: absolute; left: 0; top: 0; width: ${WIDTH}px; height: ${HEIGHT}px; }
</style>
${head}</head>
<body>
${body}
</body>
</html>
`;
}

/**
 * The channel mark, bottom-left, mirroring the badge's 32 px inset on the right; faint like a YouTube watermark. It
 * replaces the channel's own YouTube watermark, which YouTube can only draw bottom-right, on top of the badge.
 */
const CORNER_LOGO = (() => {
  const r = CORNER_LOGO_RECT;
  return `<img id="corner-logo" src="corner-logo.png" alt="" style="position: absolute; left: ${r.x}px; bottom: ${FRAME.h - r.y - r.h}px; height: ${r.h}px; width: auto; max-width: ${r.w}px; object-fit: contain; object-position: left bottom; opacity: ${CORNER_LOGO_OPACITY}; z-index: 5; pointer-events: none" />`;
})();

/** Write the HyperFrames project for a staged essay or voice run into its stage directory. */
export async function composeEssay(dir: string, props: EssayProps): Promise<{ durationSec: number }> {
  invariant(existsSync(join(dir, "narration.wav")), `${dir}: narration.wav not staged`);
  invariant(existsSync(join(dir, "avatar.png")), `${dir}: avatar.png not staged`);
  const fps = props.timeline.fps;
  invariant(fps === FPS, `timeline fps ${fps} ≠ ${FPS}`);
  const frames = durationInFrames(props.timeline.total, fps);
  const durationSec = frames / fps;
  await stageGsap(dir);
  const bands = await audioBands({ wav: join(dir, "narration.wav"), fps, bands: 1 });
  invariant(bands.spectrum, "audioBands returned no spectrum lane");
  const pageProps: PageProps = { ...props, codeTokens: await highlight(props) };
  // The data and the page travel as one script, so the page can never boot without its data.
  const script = [
    audioBandsScript(bands, "__ESSAY_BANDS"),
    `window.__ESSAY_PROPS = "${b64(JSON.stringify(pageProps))}";`,
    await bundlePage(props, dir),
  ].join("\n");
  writeFileSync(join(dir, "essay.js"), script);
  const audio = [`<audio id="narration" src="narration.wav" data-start="0" data-duration="${durationSec}" data-volume="1"></audio>`];
  if (props.bed) {
    invariant(existsSync(join(dir, "bed.wav")), `${dir}: props.bed is set but bed.wav is not staged`);
    audio.push(`<audio id="bed" src="bed.wav" data-start="0" data-duration="${durationSec}" data-volume="1"></audio>`);
  }
  const body = `<div id="root" data-composition-id="${COMPOSITION_ID}" data-start="0" data-duration="${durationSec}" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="${fps}">
${audio.join("\n")}
<div id="stage"></div>
${existsSync(join(dir, "corner-logo.png")) ? CORNER_LOGO : ""}
</div>
<script src="essay.js"></script>
<script>
window.__essayReady.then(function () { var tl = window.__essayTimeline; ${registerAfterFonts(COMPOSITION_ID, "tl")} }, function (e) { console.error("[essay] " + e.message); });
</script>`;
  writeFileSync(join(dir, "index.html"), injectFonts(page(body), essayFonts()));
  return { durationSec };
}

/**
 * Chrome workers for an essay render: HyperFrames' own autoWorkers (one for a short render, else a third of the cores,
 * at most 8), capped at RENDER_WORKERS_MAX. The cap is measured, not guessed: the 45.3 s smoke render at scale 2 and
 * CRF 10 on the 24-core reference Mac under load ~73 captured in 61.8 s on 1 worker, 22.9 s on 4 and 26.6 s on 8
 * (2026-12-09), so past 4 the workers only contend. Workers split the frames inside one HyperFrames process and stream
 * them to the encoder (HF_CAPTURE_PARALLEL_STREAM), so there is no raw-frame spool to fill the disk.
 */
export const RENDER_WORKERS_MAX = 4;
export function renderWorkers(durationSec: number, cores?: number): number {
  return Math.min(RENDER_WORKERS_MAX, autoWorkers(durationSec, cores));
}

/**
 * Render a composed project to a validated mp4 with its audio; `workers` absent means renderWorkers(). The render's
 * wall-clock limit is the seam's own (120 s plus 3 s per second of video), so a stalled render fails in minutes.
 */
export async function renderEssay(dir: string, out: string, opts: { workers?: number; logPath?: string; durationSec?: number } = {}): Promise<RenderResult & { workers: number }> {
  const workers = opts.workers ?? renderWorkers(opts.durationSec ?? 0);
  const r = await hfRender({ projectDir: dir, out, fps: FPS, workers, quality: "high", crf: ENCODE_CRF, scale: OUTPUT_SCALE, expectAudio: true, logPath: opts.logPath });
  return { ...r, workers };
}

/**
 * The render row for a finished essay or voice run (pipeline VideoEssay, the run's own intent), written once the run's
 * Out/essay.mp4 is final: after Build.ts re-muxed the audio of record. The HyperFrames seam's own row for the pre-mux
 * encode names other bytes. VideoEval and the release gates admit a VideoEssay intent only for bytes carrying this row,
 * and its artifact is how a gate finds the run dir. Never throws (RenderProvenance.recordRenderOf).
 */
export function recordEssayRender(video: string, intent: string | null): RecordRenderResult {
  return recordRenderOf(video, { pipeline: "VideoEssay", intent });
}

/**
 * A bench project for one scene beat (SceneCheck.ts): the same page, props and bundle path as the render, with no
 * audio. The presence signal rides a zero spectrum, so the badge sits at rest; fonts are embedded and GSAP staged as
 * for a render. `dir` holds avatar.png (and corner-logo.png when the run wears one) and `scenes/<id>.scene.ts`.
 */
export async function composeBench(dir: string, props: EssayProps): Promise<{ entry: string; durationSec: number }> {
  invariant(existsSync(join(dir, "avatar.png")), `${dir}: avatar.png not staged`);
  const fps = props.timeline.fps;
  invariant(fps === FPS, `timeline fps ${fps} ≠ ${FPS}`);
  const frames = durationInFrames(props.timeline.total, fps);
  const durationSec = frames / fps;
  await stageGsap(dir);
  const zero = { spectrum: { values: Array.from({ length: frames }, () => new Array(32).fill(0)) } };
  const pageProps: PageProps = { ...props, codeTokens: await highlight(props) };
  writeFileSync(join(dir, "essay.js"), [`window.__ESSAY_BANDS = ${JSON.stringify(zero)};`, `window.__ESSAY_PROPS = "${b64(JSON.stringify(pageProps))}";`, await bundlePage(props, dir, { bench: true })].join("\n"));
  const body = `<div id="root" data-composition-id="${COMPOSITION_ID}" data-start="0" data-duration="${durationSec}" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="${fps}">
<div id="stage"></div>
${existsSync(join(dir, "corner-logo.png")) ? CORNER_LOGO : ""}
</div>
<script src="essay.js"></script>`;
  const entry = join(dir, "index.html");
  writeFileSync(entry, injectFonts(page(body), essayFonts()));
  return { entry, durationSec };
}

/** Stills of a composed project at the given times (seconds), copied to `outDir/t<time>.png`. */
export async function snapshotEssay(dir: string, times: number[], outDir: string): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const tmp = join(dir, "snapshots");
  rmSync(tmp, { recursive: true, force: true });
  const r = await hfSnapshot({ projectDir: dir, times, outDir: tmp });
  invariant(r.files.length === times.length, `snapshot returned ${r.files.length} files for ${times.length} times`);
  return r.files.map((f, i) => { const dest = join(outDir, `t${times[i]}.png`); copyFileSync(f, dest); return dest; });
}

// ---------- thumbnail ----------

/**
 * `ground` and `ink` are the dark palette's (Config.json colors.darkInk); absent means Theme DEFAULT_PALETTE. `background` is an
 * image file staged in the project dir (an explainer's post header, say): it fills the frame under a ground-coloured gradient,
 * darkest behind the title, so the type still reads at 320 px.
 */
export interface ThumbnailProps { white: string[]; accent: string[]; accentColor: string; daLabel: string; ground?: string; ink?: string; background?: string }
export const THUMB_BORDER = 28;

/** `#rrggbb` at `alpha` as an rgba() value, for the accent glows. */
const rgba = (hex: string, alpha: number): string => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The DA house thumbnail as static HTML: accent border, stacked one-word-per-line title filling the left half (light
 * lines, then accent lines) in the bold condensed caps face, the avatar cut-out bleeding off the right over accent
 * glows, dark authored ground, the DA label in the small-caps face. Its timeline is a one-second no-op, registered after the fonts load, so the
 * seam's snapshot captures it with every face in place.
 */
export function thumbnailHtml(p: ThumbnailProps): string {
  const lines = [...p.white.map((t) => ({ t, accent: false })), ...p.accent.map((t) => ({ t, accent: true }))];
  const longest = Math.max(1, ...lines.map((l) => l.t.length));
  // Size the longest line to ~52% of the width, taking a condensed caps face at ~0.5 em a character.
  const fontSize = Math.min(320, Math.max(140, (1920 * 0.52) / (longest * 0.5)));
  const lineHeight = fontSize * 0.92;
  // Single quotes: this lands inside a double-quoted style attribute, where a double quote would end it.
  const face = (id: keyof typeof FACES) => `font-family: '${FACES[id].family}'; font-weight: ${FACES[id].weight}; font-style: ${FACES[id].style}; font-synthesis: none`;
  const B = THUMB_BORDER;
  const ground = p.ground ?? DEFAULT_PALETTE.darkInk.ground, ink = p.ink ?? DEFAULT_PALETTE.darkInk.ink;
  const title = lines.map((l) => `<div style="${face("kickerBold")}; font-size: ${fontSize}px; line-height: ${lineHeight}px; letter-spacing: ${fontSize * 0.01}px; color: ${l.accent ? p.accentColor : ink}; text-shadow: 0 8px 30px rgba(0,0,0,0.6); text-transform: uppercase">${esc(l.t)}</div>`).join("\n");
  const body = `<div id="root" data-composition-id="thumbnail" data-start="0" data-duration="1" data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="${FPS}">
<div id="stage" style="background: ${p.accentColor}">
<div style="position: absolute; left: ${B}px; top: ${B}px; right: ${B}px; bottom: ${B}px; background: ${ground}; overflow: hidden">
${p.background ? `<img id="plate" src="${esc(p.background)}" style="position: absolute; left: 0; top: 0; width: 100%; height: 100%; object-fit: cover" />
<div style="position: absolute; left: 0; top: 0; right: 0; bottom: 0; background: linear-gradient(90deg, ${rgba(ground, 0.93)} 0%, ${rgba(ground, 0.86)} 38%, ${rgba(ground, 0.66)} 62%, ${rgba(ground, 0.62)} 100%)"></div>\n` : ""}<div style="position: absolute; left: 0; top: 0; right: 0; bottom: 0; background: radial-gradient(1100px 700px at 15% 20%, ${rgba(p.accentColor, 0.22)}, transparent 60%), radial-gradient(900px 900px at 82% 70%, ${rgba(p.accentColor, 0.28)}, transparent 62%)"></div>
<div style="position: absolute; right: -60px; bottom: -80px; width: 920px; height: 920px; border-radius: 50%; background: radial-gradient(circle, ${rgba(p.accentColor, 0.45)}, transparent 62%)"></div>
<img src="avatar-cut.png" style="position: absolute; right: 20px; bottom: -40px; height: 1040px; width: 1040px; object-fit: contain; filter: drop-shadow(0 30px 60px rgba(0,0,0,0.6))" />
<div style="position: absolute; left: 96px; top: 0; bottom: 0; display: flex; flex-direction: column; justify-content: center">
${title}
</div>
<div style="position: absolute; top: 34px; right: 44px; ${face("caps")}; font-size: 36px; letter-spacing: 0.08em; text-transform: uppercase; color: ${ink}; background: rgba(8,7,12,0.7); padding: 14px 28px; border-radius: 999px; border: 2px solid ${p.accentColor}">${esc(p.daLabel)}</div>
</div>
</div>
</div>
<script>
var tl = gsap.timeline({ paused: true });
var hold = { v: 0 };
tl.to(hold, { v: 1, duration: 1, ease: "none" }, 0);
Promise.all(Array.prototype.map.call(document.querySelectorAll("img"), function (im) { return im.decode(); })).then(function () { ${registerAfterFonts("thumbnail", "tl")} }, function () { console.error("[thumbnail] an image failed to load"); });
</script>`;
  return page(body);
}

/** Compose the thumbnail project in `dir` (avatar-cut.png already staged there) and snapshot it to `out`. */
export async function renderThumbnail(dir: string, p: ThumbnailProps, out: string): Promise<void> {
  invariant(existsSync(join(dir, "avatar-cut.png")), `${dir}: avatar-cut.png not staged`);
  invariant(!p.background || existsSync(join(dir, p.background)), `${dir}: background ${p.background} not staged`);
  invariant([p.accentColor, p.ground ?? "#000000", p.ink ?? "#000000"].every((c) => /^#[\da-f]{6}$/i.test(c)), `thumbnail colours must be #rrggbb: ${p.accentColor}, ${p.ground}, ${p.ink}`);
  await stageGsap(dir);
  writeFileSync(join(dir, "index.html"), injectFonts(thumbnailHtml(p), essayFonts()));
  const tmp = join(dir, "snapshots");
  rmSync(tmp, { recursive: true, force: true });
  const r = await hfSnapshot({ projectDir: dir, times: [0], outDir: tmp });
  invariant(r.files.length === 1, `thumbnail snapshot returned ${r.files.length} files`);
  copyFileSync(r.files[0], out);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const runArg = argValue(argv, "--run");
  const at = argValue(argv, "--at");
  const outDir = argValue(argv, "--out-dir");
  if (argv[0] !== "snapshot" || !runArg || !at || !outDir) { console.error("usage: Compose.ts snapshot --run <slug|dir> --at 0.9,12 --out-dir <dir>"); process.exit(2); }
  const { stageRun } = await import("./Build.ts");
  const { props } = stageRun(resolveRunDir(runArg));
  const dir = join(publicDir(), "runs", props.script.slug);
  await composeEssay(dir, props);
  const files = await snapshotEssay(dir, at.split(",").map(Number), resolve(outDir));
  for (const f of files) console.log(`✓ ${f}`);
}

