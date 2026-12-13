/**
 * SceneContract.ts — the bespoke scene type (concept runs): the types every `<run>/Scenes/<beatId>.scene.ts` module is
 * written against, the registry the generated bundle entry fills, and `mountScene`, which turns a registered scene into
 * a Page.ts insert. Browser-safe: no node imports. Compose's bundler resolves a scene's only import,
 * `import type { Scene } from "videoessay:scene"`, to this file.
 *
 * A scene is built once (every element made through the kit, positioned in 1920x1080 frame pixels) and then painted by
 * `update(t)` as a pure function of beat-local seconds. The kit is the only door to the DOM: it refuses any tag outside
 * SceneTag and SvgTag, any href, src or on* attribute, any url() other than a local `url(#id)` reference (gradients,
 * clips and masks), and any font property whose value is not one of the house faces (type comes from kit.text and
 * kit.typeStyle). SceneCheck.ts lints the source and runs the scene in Chrome against the rest of the contract.
 */
import type { SceneModuleVisual } from "./CompositionTypes.ts";
import { cueOf, drawSeconds, mix, MOTION, progress, span, SWAP, type CurveName, type MOTION as MotionConsts } from "./Motion.ts";
import { css, enterStyle, exitStyle, finish, h, insertRoot, mixColor, reveal, setAttrs, svg, text, typeStyle, type Env, type Insert, type Style } from "./PageVisuals.ts";
import { schedule, typeSeconds, wipeStyle } from "./Scenes.ts";
import { COLLISION, FACES, family, FRAME, KEEP_OUT, SAFE, type Ink, type Rect, type TypeName } from "./Theme.ts";

export type { Ink, Rect, TypeName, CurveName, Style };

export interface SpokenWord { w: string; s: number; e: number }
export interface SceneMoment { cue: string; show: string; at: number | null }
export interface SceneOverlay { rect: Rect; from: number; to: number }
export interface SceneEnv {
  readonly id: string;
  readonly fps: 30;
  readonly seconds: number;
  readonly start: number;
  readonly exitAt: number;
  readonly words: readonly SpokenWord[];
  readonly concept: string;
  readonly moments: readonly SceneMoment[];
  readonly onScreenText: readonly string[];
  readonly ink: Readonly<Ink>;
  readonly highlight: string;
  readonly colors: readonly string[];
  readonly frame: Readonly<Rect>;
  readonly safe: Readonly<Rect>;
  readonly keepOut: Readonly<Rect>;
  readonly room: Readonly<Rect>;
  readonly overlays: readonly SceneOverlay[];
}
export type SceneTag = "div" | "span" | "code" | "p" | "b" | "i" | "em" | "strong";
export type SvgTag = "svg" | "g" | "path" | "line" | "rect" | "circle" | "ellipse" | "polyline" | "polygon" | "text" | "tspan" | "defs" | "linearGradient" | "radialGradient" | "stop" | "clipPath" | "mask" | "marker";
export type SceneChild = Node | string | null | undefined | false;
export interface SceneKit {
  h(tag: SceneTag, style?: Style, ...children: SceneChild[]): HTMLElement;
  svg(tag: SvgTag, attrs?: Record<string, string | number | undefined>, ...children: SceneChild[]): SVGElement;
  css(el: HTMLElement | SVGElement, s: Style): void;
  attrs(el: Element, a: Record<string, string | number | undefined>): void;
  text(role: TypeName, content: string, color: string, extra?: Style): HTMLElement;
  typeStyle(role: TypeName, color: string, extra?: Style): Style;
  progress(t: number, t0: number, dur: number, curve: CurveName): number;
  span(t: number, a: number, b: number): number;
  mix(a: number, b: number, k: number): number;
  mixColor(a: string, b: string, k: number): string;
  enterStyle(t: number, r: number, dur?: number, rise?: number): Style;
  exitStyle(t: number, x: number): Style;
  wipeStyle(t: number, r: number, dur: number): Style;
  typeSeconds(chars: number): number;
  drawSeconds(lengthPx: number): number;
  cue(phrase: string, after?: number): number | undefined;
  schedule(cues: readonly (string | undefined)[], o?: { end?: number; gap?: number; tail?: number }): { t: number; cued: boolean }[];
  reveal(el: Element, label: string): void;
  readonly MOTION: typeof MotionConsts;
}
export interface SceneInstance { root: HTMLElement; update(t: number): void; settle?: number; layout?(): void }
export type Scene = (kit: SceneKit, env: SceneEnv) => SceneInstance;

// ---------- guards ----------

export const SCENE_TAGS: ReadonlySet<string> = new Set<SceneTag>(["div", "span", "code", "p", "b", "i", "em", "strong"]);
export const SVG_TAGS: ReadonlySet<string> = new Set<SvgTag>(["svg", "g", "path", "line", "rect", "circle", "ellipse", "polyline", "polygon", "text", "tspan", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "marker"]);
/** Style keys that set type: only the house values kit.typeStyle writes are let through. */
export const FONT_KEYS: ReadonlySet<string> = new Set(["fontFamily", "font", "fontWeight", "fontStyle", "font-family", "font-weight", "font-style"]);
const HOUSE_FAMILIES = new Set(Object.values(FACES).map((f) => `"${f.family}"`));
const HOUSE_WEIGHTS = new Set(Object.values(FACES).map((f) => String(f.weight)));
const HOUSE_STYLES = new Set(["normal", "italic"]);

/** A url() that points anywhere but a local fragment (`url(#grad)`), or a value that names a scheme or a remote path. */
export function remoteRef(v: string): boolean {
  const s = v.trim().toLowerCase();
  if (/^(?:https?:|data:|javascript:|blob:|file:|\/\/)/.test(s)) return true;
  for (const m of s.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/g)) if (!m[2].startsWith("#")) return true;
  return /url\(/.test(s) && !/url\(\s*['"]?#/.test(s);
}

/** Why a style may not be set by a scene, or undefined when it may. */
export function styleProblem(s: Style): string | undefined {
  for (const [k, v] of Object.entries(s)) {
    if (v === undefined) continue;
    const value = String(v);
    if (FONT_KEYS.has(k)) {
      const ok = (k === "fontFamily" || k === "font-family") ? HOUSE_FAMILIES.has(value) : (k === "fontWeight" || k === "font-weight") ? HOUSE_WEIGHTS.has(value) : (k === "fontStyle" || k === "font-style") ? HOUSE_STYLES.has(value) : false;
      if (!ok) return `style key ${k} (${value}): type is set only through kit.text and kit.typeStyle`;
    }
    if (remoteRef(value)) return `style ${k} (${value}): only a local url(#id) reference is allowed`;
    if (/^(?:-webkit-)?(?:animation|transition)(?:$|[A-Z-])/.test(k)) return `style ${k}: CSS animations and transitions run on the wall clock; set every value from t in update`;
  }
  return undefined;
}

/** Why an attribute may not be set on a scene element, or undefined when it may. */
export function attrProblem(name: string, v: string | number | undefined): string | undefined {
  const k = name.toLowerCase();
  if (k === "href" || k === "xlink:href" || k === "src" || k === "srcset" || k.startsWith("on")) return `attribute ${name}: scenes load nothing and run no handlers`;
  if (k === "font-family" || k === "font" || k === "font-weight" || k === "font-style") return `attribute ${name}: type is set only through kit.text and kit.typeStyle`;
  if (v !== undefined && remoteRef(String(v))) return `attribute ${name} (${v}): only a local url(#id) reference is allowed`;
  return undefined;
}

const fail = (id: string, why: string): never => { throw new Error(`scene ${id}: ${why}`); };

/** The kit a scene builds with, bound to its env. Every door to the DOM checks its arguments and throws on a breach. */
export function sceneKit(env: SceneEnv): SceneKit {
  const id = env.id;
  const colors = new Set(env.colors.map((c) => c.toLowerCase()));
  const guardStyle = (s: Style = {}): Style => { const p = styleProblem(s); if (p) fail(id, p); return s; };
  const guardAttrs = (a: Record<string, string | number | undefined> = {}) => { for (const [k, v] of Object.entries(a)) { const p = attrProblem(k, v); if (p) fail(id, p); } return a; };
  return {
    h(tag, style = {}, ...children) {
      if (!SCENE_TAGS.has(tag)) fail(id, `tag <${tag}> is not a scene tag (${[...SCENE_TAGS].join(", ")})`);
      return h(tag, guardStyle(style), ...children);
    },
    svg(tag, attrs = {}, ...children) {
      if (!SVG_TAGS.has(tag)) fail(id, `svg tag <${tag}> is not a scene svg tag`);
      return svg(tag, guardAttrs(attrs), ...children);
    },
    css(el, s) { css(el, guardStyle(s)); },
    attrs(el, a) { setAttrs(el, guardAttrs(a)); },
    text(role, content, color, extra = {}) { return text(role, content, color, guardStyle(extra)); },
    typeStyle(role, color, extra = {}) { return typeStyle(role, color, guardStyle(extra)); },
    progress, span, mix,
    mixColor(a, b, k) {
      if (!colors.has(a.toLowerCase()) || !colors.has(b.toLowerCase())) fail(id, `mixColor(${a}, ${b}): both ends must be env.colors`);
      return mixColor(a, b, k);
    },
    enterStyle, exitStyle, wipeStyle, typeSeconds, drawSeconds,
    cue: (phrase, after) => cueOf(phrase, env.words, after),
    schedule: (cues, o) => schedule({ start: env.start, seconds: env.seconds, fps: env.fps, words: env.words }, cues, o),
    reveal,
    MOTION,
  };
}

// ---------- the registry the bundle entry fills ----------

const registry = new Map<string, Scene>();

/** Called once by the generated `scenes.entry.ts`: every staged scene module by its beat id. */
export function registerScenes(m: Record<string, Scene>): void {
  for (const [id, scene] of Object.entries(m)) {
    if (typeof scene !== "function") throw new Error(`scene ${id}: the module's default export is not a function`);
    if (registry.has(id) && registry.get(id) !== scene) throw new Error(`scene ${id} is registered twice`);
    registry.set(id, scene);
  }
}

export const registeredScenes = (): string[] => [...registry.keys()];

export function sceneFor(id: string): Scene {
  const s = registry.get(id);
  if (!s) throw new Error(`scene ${id} is not registered: Compose bundles every staged Scenes/<id>.scene.ts`);
  return s;
}

// ---------- env and mount ----------

/** Freeze a value and everything inside it. */
function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v as object)) deepFreeze(x); }
  return v;
}

/** Each moment's spoken time in this beat, resolved in order (each strictly after the one before it); null when unspoken. */
export function resolveMoments(moments: readonly { cue: string; show: string }[], words: readonly SpokenWord[]): SceneMoment[] {
  let after = -Infinity;
  return moments.map((m) => {
    const at = cueOf(m.cue, words, after);
    if (at !== undefined) after = at + 0.01;
    return { cue: m.cue, show: m.show, at: at ?? null };
  });
}

/** The always-clear room left of the badge keep-out, inside the graphics-safe box. */
export const SCENE_ROOM: Rect = { x: SAFE.x, y: SAFE.y, w: KEEP_OUT.x - COLLISION.pad - SAFE.x, h: SAFE.h };

/** The env a scene is built with: frozen, beat-local, every colour it may paint listed. */
export function sceneEnv(env: Pick<Env, "fps" | "seconds" | "start" | "words" | "ink" | "highlight">, beat: { id: string; visual: SceneModuleVisual }, overlays: readonly SceneOverlay[]): SceneEnv {
  if (env.fps !== 30) throw new Error(`scene ${beat.id}: scenes run at 30 fps, got ${env.fps}`);
  const words: SpokenWord[] = env.words.map((w) => ({ w: w.w, s: w.s, e: w.e ?? w.s }));
  const colors: string[] = [];
  for (const c of [...Object.values(env.ink), env.highlight]) if (!colors.some((x) => x.toLowerCase() === c.toLowerCase())) colors.push(c);
  return deepFreeze({
    id: beat.id,
    fps: 30 as const,
    seconds: env.seconds,
    start: env.start,
    exitAt: Math.max(env.start, env.seconds - SWAP),
    words,
    concept: beat.visual.concept,
    moments: resolveMoments(beat.visual.moments, words),
    onScreenText: [...beat.visual.onScreenText],
    ink: { ...env.ink },
    highlight: env.highlight,
    colors,
    frame: { x: 0, y: 0, w: FRAME.w, h: FRAME.h },
    safe: { ...SAFE },
    keepOut: { ...KEEP_OUT },
    room: { ...SCENE_ROOM },
    overlays: overlays.map((o) => ({ rect: { ...o.rect }, from: o.from, to: o.to })),
  });
}

/** Build a scene instance from its registered module, checking what it hands back. */
export function buildScene(scene: Scene, env: SceneEnv): SceneInstance {
  const inst = scene(sceneKit(env), env);
  if (!inst || typeof inst !== "object" || typeof inst.update !== "function") fail(env.id, "the scene must return { root, update(t) }");
  if (!(inst.root instanceof HTMLElement)) fail(env.id, "the scene's root must be an element made with kit.h");
  if (inst.settle !== undefined && !(Number.isFinite(inst.settle) && inst.settle >= 0)) fail(env.id, `settle must be a second ≥ 0, got ${inst.settle}`);
  if (inst.layout !== undefined && typeof inst.layout !== "function") fail(env.id, "layout must be a function");
  return inst;
}

/** What SceneCheck's bench reads back from a mounted scene: its env, its live instance, and a fresh build of the same scene. */
export interface MountedScene { env: SceneEnv; instance: SceneInstance; rebuild(): SceneInstance }
const mounted = new Map<string, MountedScene>();
export const mountedScene = (id: string): MountedScene | undefined => mounted.get(id);

/**
 * A scene beat as a Page.ts insert: the frozen env and the kit, the scene called once, `layout()` once after mount (Page
 * calls the insert's layout while the beat is displayed). The root carries the DOM contract through insertRoot
 * (data-ve-beat, data-ve-type "scene", data-ve-settle). It builds from env.start and settles at its own `settle`, never
 * past exitAt. Page owns the exit: the scene never fades its own root.
 */
export function mountScene(env: Env, beat: { id: string; visual: SceneModuleVisual }, overlays: SceneOverlay[]): Insert {
  const scene = sceneFor(beat.id);
  const senv = sceneEnv(env, beat, overlays);
  const instance = buildScene(scene, senv);
  mounted.set(beat.id, { env: senv, instance, rebuild: () => buildScene(scene, senv) });
  const root = insertRoot(beat.id, "scene", instance.root);
  const settle = Math.min(instance.settle ?? senv.exitAt, senv.exitAt);
  return finish(root, instance.root, senv.start, settle, () => { instance.layout?.(); }, (t) => instance.update(t));
}
