"use client";

// Graph cloud: a whole graph as one 3D WebGL particle cloud. The one renderer behind the
// Cortex memory graph (/memory/graph, Pulse ISA F10) and the Atlas estate map (/atlas, F13):
// each page passes its graph, its kinds and palette, and how its edges shape the layout.
// Shaded spheres with a tight bloom on the brightest, a faint link web, a slow orbit,
// a lit focus with rings and a starburst, and DOM labels the render loop moves.
// React owns what the labels say; the loop only positions them, so a frame never
// re-renders React. All motion advances by elapsed seconds (ISC-69).
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { forceLink, forceManyBody, forceSimulation, forceX, forceY, forceZ } from "d3-force-3d";
import {
  approach, bearingDeg, clampBox, clusterCenters, clusterCores, countInView, hashStr, kindColor, kindDir, kindLabel, motionPlan, presentTypes, seedPositions,
  type CloudGraph, type CloudLayout, type CloudPalette, type SafeArea,
} from "./cloud-core";
import type { CloudBus, ScanStep } from "./live";
import { capturing } from "./capture-clock";
import { THEME_EVENT, resolveColor } from "@/lib/themes";
import { openWebGL } from "./webgl";

/** The words the cloud draws about its graph: watermark name, what a node is, what a cluster is. */
export interface CloudLabels { name: string; noun: string; cluster: string }

export interface GraphCloudProps {
  graph: CloudGraph;
  palette: CloudPalette;
  layout: CloudLayout;
  labels: CloudLabels;
  /** localStorage prefix for the settled layout; one prefix per page. */
  layoutKey: string;
  /** Lit node ids (focus + neighbours, a type, a theme), or null for none. */
  lit: Set<string> | null;
  litColor: string;
  focus: string | null;
  hidden: Set<string>;
  /** Ids the camera should frame; null frames the whole cloud. Changes when flyKey changes. */
  fly: string[] | null;
  flyKey: string;
  /** Node ids to label with their title, and node ids to mark with a small code. */
  labelIds: string[];
  codeIds: string[];
  codes: Map<string, string>;
  titles: Map<string, string>;
  focusTitle: string | null;
  focusCard: ReactNode;
  onPick: (id: string) => void;
  /** A click on empty space: closes the focus. */
  onBackground?: () => void;
  /** The browser refused the cloud a WebGL2 context, or lost it while drawing: the page can put its still picture in its place. */
  onNoGl?: () => void;
  fpsEl: React.RefObject<HTMLSpanElement | null>;
  bus: CloudBus;
  // ── optional tuning; every default is the cloud as /memory/graph draws it ──
  /** Kinds that get a cluster label; every present kind when absent. */
  clusterLabels?: readonly string[];
  /** "core" puts a cluster label on the member nearest its kind's median (clusterCores); default the centroid. */
  clusterAnchor?: "centroid" | "core";
  /** A node's weight in [0, 1] from its link count, which sets its dot size and brightness; default sqrt(links / max). */
  nodeWeight?: (links: number, maxLinks: number) => number;
  /** The smallest dot's base size; default 1.7. */
  nodeMinSize?: number;
  /** When set, the focus card and the hover popup stay inside the canvas and clear of these bands. */
  safeArea?: SafeArea;
}

// The cloud draws on its own field (--field), never on the room behind the page, and is lit in the
// theme's halo. Every colour here is a theme role resolved at paint time (tc), and the scene repaints
// itself on THEME_EVENT. Crisp on purpose (ThemeISA HALO-16): no ambient fog around nodes, no wide
// bloom, and the dense web blends normally so a crowded cluster never adds up to a white haze.
/** A theme colour (var(--role), a color-mix, a hex) as a THREE.Color against the live theme. */
function tc(css: string, into: THREE.Color = new THREE.Color()): THREE.Color {
  const v = resolveColor(css).trim();
  const m = v.match(/^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/) ?? v.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  if (m) {
    const k = v.startsWith("color(") ? 1 : 255;
    return into.setRGB(Number(m[1]) / k, Number(m[2]) / k, Number(m[3]) / k, THREE.SRGBColorSpace);
  }
  return into.set(v);
}
/** The link web's resting opacity; it blends normally, so a dense cluster tends to ash, never to white. */
const EDGE_OPACITY = 0.13;
/** On a light field the web is drawn in dark ash, which needs more opacity to read than light lines on a dark field. */
const EDGE_OPACITY_LIGHT = 0.24;
/** A node's brightness gain spans GAIN_MIN (no links) to about GAIN_MIN + GAIN_SPAN (the most linked). */
const GAIN_MIN = 0.34;
const GAIN_SPAN = 1.47;
/** Bloom at rest, dark themes only (bloom is off in light themes). */
const BLOOM_STRENGTH = 0.38;

const isLight = () => typeof document !== "undefined" && document.documentElement.dataset.mode === "light";

const SPHERE_VERT = /* glsl */ `
attribute float aSize; attribute vec3 aColor; attribute float aLit; attribute float aVis;
uniform float uScale; uniform float uMaxPx; uniform float uLitMix; uniform float uHasLit; uniform vec3 uLitColor; uniform float uCamDist; uniform float uSizeMul;
varying vec3 vColor; varying float vLit; varying float vHot; varying float vNear;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float lit = min(aLit, 1.0) * uLitMix;
  float hot = max(aLit - 1.0, 0.0) * uLitMix;
  float dim = mix(1.0, mix(0.12, 1.0, min(aLit, 1.0)), uHasLit * uLitMix);
  float depth = -mv.z;
  float far = clamp((depth - uCamDist * 0.55) / (uCamDist * 1.5), 0.0, 1.0);
  vColor = mix(aColor, uLitColor, lit * 0.5) * dim * mix(1.0, 0.32, far);
  vLit = lit; vHot = hot;
  vNear = mix(smoothstep(uCamDist * 0.12, uCamDist * 0.42, depth), 1.0, max(lit, hot));
  gl_PointSize = min(aVis * aSize * uSizeMul * (1.0 + lit * 0.55 + hot * 0.9) * uScale / max(depth, 1.0), uMaxPx);
  gl_Position = projectionMatrix * mv;
}`;

const SPHERE_FRAG = /* glsl */ `
varying vec3 vColor; varying float vLit; varying float vHot; varying float vNear;
uniform vec3 uSpec; uniform vec3 uRim;
void main() {
  vec2 uv = gl_PointCoord * 2.0 - 1.0; uv.y = -uv.y;
  float r2 = dot(uv, uv);
  if (r2 > 1.0) discard;
  vec3 n = vec3(uv, sqrt(1.0 - r2));
  vec3 L = normalize(vec3(-0.45, 0.6, 0.65));
  float diff = max(dot(n, L), 0.0);
  float spec = pow(max(dot(reflect(-L, n), vec3(0.0, 0.0, 1.0)), 0.0), 22.0);
  float rim = pow(1.0 - n.z, 2.2);
  vec3 c = vColor * (0.22 + 0.9 * diff) + uSpec * spec * (0.35 + vLit * 0.6) + uRim * rim * 0.42 + vColor * rim * 0.3;
  c += vColor * (vLit * 0.18 + vHot * 1.3);
  gl_FragColor = vec4(c, smoothstep(1.0, 0.8, r2) * vNear);
}`;

const HAZE_FRAG = /* glsl */ `
varying vec3 vColor; varying float vLit; varying float vHot; varying float vNear;
void main() {
  vec2 uv = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(uv, uv);
  if (r2 > 1.0) discard;
  float a = exp(-r2 * 4.5) * (vLit * 0.02 + vHot * 0.28);
  a *= vNear;
  gl_FragColor = vec4(vColor * a * 3.0, a);
}`;

function glowTexture(kind: "burst" | "streak"): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = kind === "burst" ? 256 : 1024;
  c.height = kind === "burst" ? 256 : 32;
  const g = c.getContext("2d")!;
  // canvas gradients cannot take var(); every stop is resolved against the live theme
  const rc = (css: string) => resolveColor(css);
  const clear = (css: string) => rc(`color-mix(in srgb, ${css} 0%, transparent)`);
  const mix = (css: string, pct: number) => rc(`color-mix(in srgb, ${css} ${pct}%, transparent)`);
  if (kind === "burst") {
    const r = g.createRadialGradient(128, 128, 0, 128, 128, 128);
    r.addColorStop(0, rc("var(--halo)"));
    r.addColorStop(0.08, mix("var(--halo)", 95));
    r.addColorStop(0.25, mix("var(--bone)", 35));
    r.addColorStop(1, clear("var(--lapis)"));
    g.fillStyle = r;
    g.fillRect(0, 0, 256, 256);
    const v = g.createLinearGradient(128, 0, 128, 256);
    v.addColorStop(0, clear("var(--bone)")); v.addColorStop(0.5, mix("var(--bone)", 55)); v.addColorStop(1, clear("var(--bone)"));
    g.fillStyle = v; g.fillRect(126, 0, 4, 256);
  } else {
    const h = g.createLinearGradient(0, 0, 1024, 0);
    h.addColorStop(0, clear("var(--lapis)")); h.addColorStop(0.42, mix("var(--bone)", 50));
    h.addColorStop(0.5, rc("var(--halo)")); h.addColorStop(0.58, mix("var(--bone)", 50)); h.addColorStop(1, clear("var(--lapis)"));
    g.fillStyle = h;
    g.fillRect(0, 14, 1024, 4);
    g.globalAlpha = 0.25; g.fillRect(0, 10, 1024, 12);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function circle(segments = 128, arc = Math.PI * 2): THREE.BufferGeometry {
  const pts: number[] = [];
  for (let i = 0; i <= segments; i++) { const a = (i / segments) * arc; pts.push(Math.cos(a), Math.sin(a), 0); }
  return new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
}

function readCache(key: string, n: number): Float32Array | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const arr = JSON.parse(raw) as number[];
    return Array.isArray(arr) && arr.length === n * 3 ? Float32Array.from(arr) : null;
  } catch { return null; }
}
function writeCache(prefix: string, key: string, pos: Float32Array) {
  try {
    for (let i = 0; i < window.localStorage.length; i++) { const k = window.localStorage.key(i); if (k && k.startsWith(prefix) && k !== key) window.localStorage.removeItem(k); }
    window.localStorage.setItem(key, JSON.stringify(Array.from(pos, (v) => Math.round(v * 10) / 10)));
  } catch { /* storage full or blocked: the next visit lays out again */ }
}

// Everything the scene needs between frames; mutated by the loop and the prop effects.
interface Scene {
  renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; controls: OrbitControls;
  composer: EffectComposer; bloom: UnrealBloomPass;
  geo: THREE.BufferGeometry; sphereMat: THREE.ShaderMaterial; hazeMat: THREE.ShaderMaterial;
  pos: Float32Array; idx: Map<string, number>; ids: string[];
  edgeIdx: Uint32Array; allEdgeIdx: Uint32Array; edgeGeo: THREE.BufferGeometry; edgeMat: THREE.LineBasicMaterial;
  hiIdx: Uint32Array; hiGeo: THREE.BufferGeometry; hiMat: THREE.LineBasicMaterial;
  rings: THREE.Group; burst: THREE.Sprite; streak: THREE.Sprite;
  centroids: Map<string, THREE.Vector3>;
  sim: { tick: () => void; alpha: () => number; alphaMin: () => number; stop: () => void } | null;
  simNodes: Array<{ x: number; y: number; z: number }>;
  ticks: number; totalTicks: number; cacheKey: string;
  litTarget: number; litMix: number; hasLit: number;
  flyTarget: THREE.Vector3 | null; flyDist: number;
  focusIdx: number; reduced: boolean;
  hoverIdx: number; pointer: { x: number; y: number } | null; down: { x: number; y: number } | null;
  labelEls: HTMLElement[]; disposed: boolean; raf: number;
}

export default function GraphCloud(props: GraphCloudProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const hudRef = useRef<HTMLSpanElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const hoverRef = useRef<HTMLDivElement>(null);
  const leaderRef = useRef<SVGPolylineElement>(null);
  const leaderDotRef = useRef<SVGCircleElement>(null);
  const S = useRef<Scene | null>(null);
  const P = useRef(props);
  P.current = props;
  const [noGl, setNoGl] = useState(false);

  // ── build the scene once per graph ──────────────────────────────────────
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const { graph, palette, layout, labels, layoutKey } = P.current;
    const order = palette.kinds.map((k) => k.key);
    const nodes = graph.nodes;
    const n = nodes.length;

    // The context is opened here first, so a browser or a busy GPU that refuses one reads as a quiet fallback, not as the
    // console errors Three logs when its own constructor cannot get a context.
    const canvas = document.createElement("canvas");
    const gl = openWebGL(canvas, { antialias: true, powerPreference: "high-performance" });
    let renderer: THREE.WebGLRenderer;
    try {
      if (!gl) throw new Error("no WebGL2 context");
      renderer = new THREE.WebGLRenderer({ canvas, context: gl, antialias: true, powerPreference: "high-performance" });
    } catch {
      setNoGl(true);
      P.current.onNoGl?.();
      return;
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    host.appendChild(renderer.domElement);
    renderer.domElement.style.display = "block";

    const scene = new THREE.Scene();
    // The field is the scene background, not the renderer's clear colour: setClearColor encodes for the screen at
    // call time, and the composer's OutputPass encodes again, which lifted the field to a hazy navy (HALO-16).
    const field = tc("var(--field)");
    scene.background = field;
    const camera = new THREE.PerspectiveCamera(50, 1, 1, 6000);
    camera.position.set(0, 120, 900);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.rotateSpeed = 0.5;
    controls.zoomSpeed = 0.8;
    controls.minDistance = 30;
    controls.maxDistance = 2600;
    const plan = motionPlan(reduced);
    controls.autoRotate = plan.autoRotate;
    controls.autoRotateSpeed = plan.autoRotateSpeed;

    // nodes
    const idx = new Map<string, number>();
    const ids = nodes.map((nd, i) => { idx.set(nd.id, i); return nd.id; });
    const cacheKey = `${layoutKey}:${n}:${graph.edges.length}:${hashStr(ids.join("|"))}`;
    const cached = readCache(cacheKey, n);
    const pos = cached ?? seedPositions(nodes, order);
    const maxBack = Math.max(1, ...nodes.map((nd) => nd.backlinkCount));
    const sizes = new Float32Array(n), colors = new Float32Array(n * 3), litA = new Float32Array(n), vis = new Float32Array(n).fill(1);
    const tmp = new THREE.Color();
    const weight = P.current.nodeWeight ?? ((b: number, m: number) => Math.sqrt(Math.min(b, m) / m));
    const minSize = P.current.nodeMinSize ?? 1.7;
    const gain = new Float32Array(n);
    nodes.forEach((nd, i) => {
      const jitter = (hashStr(nd.id) % 1000) / 1000;
      const w = Math.max(0, Math.min(1, weight(nd.backlinkCount, maxBack)));
      sizes[i] = minSize + 12 * Math.pow(w, 1.35) + jitter * 1.5;
      gain[i] = GAIN_MIN + 1.25 * Math.pow(w, 0.8) + jitter * 0.22;
    });
    // node colours follow the theme. Dark: the kind colour pulled toward the slate track and brightened by weight,
    // so heavy nodes glow. Light: slate is a pale tint there, so the same recipe washed every node into the white
    // field; instead the kind colour is pulled toward the dark ash ink and heavy nodes get darker, never lighter.
    const paintNodes = (): void => {
      const light = isLight();
      const steel = tc(light ? "var(--ash)" : "var(--slate)");
      const byType = new Map<string, THREE.Color>();
      nodes.forEach((nd, i) => {
        let base = byType.get(nd.type);
        if (!base) { base = tc(kindColor(P.current.palette, nd.type)).lerp(steel, light ? 0.3 : 0.6); byType.set(nd.type, base); }
        tmp.copy(base).multiplyScalar(light ? 1.05 - 0.3 * Math.min(1, (gain[i] - GAIN_MIN) / GAIN_SPAN) : gain[i]);
        colors.set([tmp.r, tmp.g, tmp.b], i * 3);
      });
    };
    paintNodes();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geo.setAttribute("aLit", new THREE.BufferAttribute(litA, 1));
    geo.setAttribute("aVis", new THREE.BufferAttribute(vis, 1));
    const uniforms = () => ({
      uScale: { value: 1 }, uLitMix: { value: 0 }, uHasLit: { value: 0 }, uCamDist: { value: 900 },
      uLitColor: { value: tc("var(--halo)") }, uSpec: { value: tc("var(--halo)") }, uRim: { value: tc("var(--bone)") }, uSizeMul: { value: 1 }, uMaxPx: { value: 64 },
    });
    const sphereMat = new THREE.ShaderMaterial({ vertexShader: SPHERE_VERT, fragmentShader: SPHERE_FRAG, uniforms: uniforms(), transparent: true, depthWrite: true });
    const hazeU = uniforms(); hazeU.uSizeMul.value = 2.2;
    const hazeMat = new THREE.ShaderMaterial({ vertexShader: SPHERE_VERT, fragmentShader: HAZE_FRAG, uniforms: hazeU, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
    const haze = new THREE.Points(geo, hazeMat); haze.renderOrder = 1; haze.frustumCulled = false;
    const spheres = new THREE.Points(geo, sphereMat); spheres.renderOrder = 2; spheres.frustumCulled = false;
    scene.add(haze, spheres);

    // link web
    const drawn = layout.drawnEdges(graph.edges);
    const pairs: number[] = [];
    for (const e of drawn) { const a = idx.get(e.source), b = idx.get(e.target); if (a !== undefined && b !== undefined) pairs.push(a, b); }
    const allEdgeIdx = Uint32Array.from(pairs), edgeIdx = allEdgeIdx;
    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(edgeIdx.length * 3), 3));
    const edgeMat = new THREE.LineBasicMaterial({ color: tc("var(--ash)"), transparent: true, opacity: EDGE_OPACITY, depthWrite: false });
    const edgeLines = new THREE.LineSegments(edgeGeo, edgeMat); edgeLines.frustumCulled = false;
    const hiGeo = new THREE.BufferGeometry();
    hiGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
    const hiMat = new THREE.LineBasicMaterial({ color: tc("var(--halo)"), transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
    const hiLines = new THREE.LineSegments(hiGeo, hiMat); hiLines.frustumCulled = false;
    scene.add(edgeLines, hiLines);

    // motes: fine particles scattered around real nodes, so the cloud reads as dust
    const moteN = Math.min(6000, n * 2), moteIdx = new Uint32Array(moteN), moteOff = new Float32Array(moteN * 3), motePos = new Float32Array(moteN * 3);
    { let r = 99991; const rr = () => ((r = (r * 48271) % 2147483647) / 2147483647);
      for (let i = 0; i < moteN; i++) { moteIdx[i] = Math.floor(rr() * n); const g = () => (rr() + rr() + rr() - 1.5) * 16; moteOff[i * 3] = g(); moteOff[i * 3 + 1] = g(); moteOff[i * 3 + 2] = g(); } }
    const moteGeo = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(motePos, 3));
    const moteMat = new THREE.PointsMaterial({ color: tc("var(--freedom)"), size: 1.5, sizeAttenuation: false, transparent: true, opacity: 0.28, depthWrite: false });
    const motes = new THREE.Points(moteGeo, moteMat); motes.frustumCulled = false; scene.add(motes);
    const syncMotes = () => { for (let i = 0; i < moteN; i++) { const p = moteIdx[i] * 3; motePos[i * 3] = pos[p] + moteOff[i * 3]; motePos[i * 3 + 1] = pos[p + 1] + moteOff[i * 3 + 1]; motePos[i * 3 + 2] = pos[p + 2] + moteOff[i * 3 + 2]; } moteGeo.getAttribute("position").needsUpdate = true; };
    // dust
    const dustN = 2200, dust = new Float32Array(dustN * 3);
    const rnd = (() => { let s = 7; return () => ((s = (s * 16807) % 2147483647) / 2147483647); })();
    for (let i = 0; i < dustN; i++) {
      const z = rnd() * 2 - 1, a = rnd() * Math.PI * 2, r = 380 + rnd() * 1400, s = Math.sqrt(1 - z * z);
      dust.set([s * Math.cos(a) * r, z * r * 0.6, s * Math.sin(a) * r], i * 3);
    }
    const dustGeo = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(dust, 3));
    const dustMat = new THREE.PointsMaterial({ color: tc("var(--slate)"), size: 1.6, sizeAttenuation: false, transparent: true, opacity: 0.3, depthWrite: false });
    scene.add(new THREE.Points(dustGeo, dustMat));

    // focus marker: rings, an arc, a starburst and a horizontal streak
    const rings = new THREE.Group();
    const ringMat = (o: number) => new THREE.LineBasicMaterial({ color: tc("var(--freedom)"), transparent: true, opacity: o, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false });
    [[1, 0.7], [1.7, 0.4], [2.7, 0.22], [4.2, 0.12]].forEach(([r, o]) => { const l = new THREE.LineLoop(circle(), ringMat(o)); l.scale.setScalar(r); rings.add(l); });
    const arc = new THREE.Line(circle(48, Math.PI * 0.6), ringMat(0.85)); arc.scale.setScalar(2.2); arc.name = "arc"; rings.add(arc);
    rings.visible = false; rings.renderOrder = 5;
    const burstMat = new THREE.SpriteMaterial({ map: glowTexture("burst"), blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true });
    const streakMat = new THREE.SpriteMaterial({ map: glowTexture("streak"), blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, transparent: true, opacity: 0.8 });
    const burst = new THREE.Sprite(burstMat);
    const streak = new THREE.Sprite(streakMat);
    burst.visible = streak.visible = false;
    scene.add(rings, burst, streak);

    // bloom
    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    // tight and high: only the brightest spheres and the focus spark, never a wash over the field
    const bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), BLOOM_STRENGTH, 0.15, 0.82);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());

    // force layout, seeded on kind clusters, run a few milliseconds a frame
    const centers = clusterCenters(nodes, order);
    let sim: Scene["sim"] = null;
    const simNodes = nodes.map((nd, i) => ({ id: nd.id, type: nd.type, x: pos[i * 3], y: pos[i * 3 + 1], z: pos[i * 3 + 2] }));
    if (!cached) {
      const links = layout.layoutEdges(graph.edges, drawn)
        .filter((e) => idx.has(e.source) && idx.has(e.target) && e.source !== e.target)
        .map((e) => ({ source: e.source, target: e.target, kind: e.kind }));
      const DIST = layout.distance, STR = layout.strength;
      const c = (t: string, k: 0 | 1 | 2) => centers.get(t)?.[k] ?? 0;
      sim = forceSimulation(simNodes, 3)
        .force("link", forceLink(links).id((d: { id: string }) => d.id).distance((l: { kind: string }) => DIST[l.kind] ?? layout.defaultDistance).strength((l: { kind: string }) => STR[l.kind] ?? layout.defaultStrength))
        .force("charge", forceManyBody().strength(-9).theta(0.9).distanceMax(170))
        .force("cx", forceX((d: { type: string }) => c(d.type, 0)).strength(0.035))
        .force("cy", forceY((d: { type: string }) => c(d.type, 1)).strength(0.035))
        .force("cz", forceZ((d: { type: string }) => c(d.type, 2)).strength(0.035))
        .alphaDecay(0.026).velocityDecay(0.42)
        .stop();
    }

    const s: Scene = {
      renderer, scene, camera, controls, composer, bloom, geo, sphereMat, hazeMat, pos, idx, ids,
      edgeIdx, allEdgeIdx, edgeGeo, edgeMat, hiIdx: new Uint32Array(0), hiGeo, hiMat, rings, burst, streak,
      centroids: new Map(), sim, simNodes, ticks: 0, totalTicks: Math.ceil(Math.log(0.001) / Math.log(1 - 0.026)), cacheKey,
      litTarget: 0, litMix: 0, hasLit: 0, flyTarget: new THREE.Vector3(), flyDist: 760,
      focusIdx: -1, reduced, hoverIdx: -1, pointer: null, down: null, labelEls: [], disposed: false, raf: 0,
    };
    S.current = s;
    // THEME_EVENT: re-resolve every painted colour against the new theme and mode, in place
    const ringMats: THREE.LineBasicMaterial[] = [];
    rings.traverse((o) => { const m = (o as THREE.Line).material as THREE.LineBasicMaterial | undefined; if (m) ringMats.push(m); });
    const onTheme = () => {
      if (s.disposed) return;
      const light = isLight();
      const blending = light ? THREE.NormalBlending : THREE.AdditiveBlending;
      tc("var(--field)", field);
      paintNodes();
      (geo.getAttribute("aColor") as THREE.BufferAttribute).needsUpdate = true;
      for (const m of [sphereMat, hazeMat]) {
        tc(P.current.litColor, m.uniforms.uLitColor.value as THREE.Color);
        tc("var(--halo)", m.uniforms.uSpec.value as THREE.Color);
        tc("var(--bone)", m.uniforms.uRim.value as THREE.Color);
      }
      hazeMat.blending = blending; hazeMat.needsUpdate = true;
      tc("var(--ash)", edgeMat.color); tc(P.current.litColor, hiMat.color);
      tc("var(--freedom)", moteMat.color); tc("var(--slate)", dustMat.color);
      for (const m of ringMats) { tc("var(--freedom)", m.color); m.blending = blending; m.needsUpdate = true; }
      hiMat.blending = blending; hiMat.needsUpdate = true;
      for (const m of [burstMat, streakMat]) { m.map?.dispose(); m.blending = blending; m.needsUpdate = true; }
      burstMat.map = glowTexture("burst"); streakMat.map = glowTexture("streak");
      // Bloom brightens everything above its threshold. A light room sits above any useful threshold, so the
      // whole canvas would saturate to white: bloom is off in light themes.
      bloom.enabled = !light;
    };
    window.addEventListener(THEME_EVENT, onTheme);
    onTheme();
    const bus = P.current.bus;
    bus.event("LOADER", `${n.toLocaleString()} ${labels.noun} · ${graph.edges.length.toLocaleString()} links · ${(edgeIdx.length / 2).toLocaleString()} drawn`);
    if (cached) bus.event("CACHE", "layout restored from the last visit");
    else bus.event("LAYOUT", `force layout started, seeded on ${labels.cluster} clusters`);
    const layoutT0 = performance.now();
    let quadrant = -1, lastFps = 0, teleT = 0;

    const syncEdges = (g: THREE.BufferGeometry, ix: Uint32Array) => {
      const arr = g.getAttribute("position").array as Float32Array;
      for (let i = 0; i < ix.length; i++) { const p = ix[i] * 3; arr[i * 3] = pos[p]; arr[i * 3 + 1] = pos[p + 1]; arr[i * 3 + 2] = pos[p + 2]; }
      g.getAttribute("position").needsUpdate = true;
      g.setDrawRange(0, ix.length);
    };
    const nodeTypes = nodes.map((nd) => nd.type);
    const computeCentroids = () => {
      if (P.current.clusterAnchor === "core") {
        for (const [t, c] of clusterCores(nodeTypes, pos)) s.centroids.set(t, new THREE.Vector3(c[0], c[1], c[2]));
        return;
      }
      const acc = new Map<string, [number, number, number, number]>();
      nodes.forEach((nd, i) => {
        const a = acc.get(nd.type) ?? [0, 0, 0, 0];
        a[0] += pos[i * 3]; a[1] += pos[i * 3 + 1]; a[2] += pos[i * 3 + 2]; a[3]++;
        acc.set(nd.type, a);
      });
      for (const [t, a] of acc) s.centroids.set(t, new THREE.Vector3(a[0] / a[3], a[1] / a[3], a[2] / a[3]));
    };
    syncEdges(edgeGeo, edgeIdx);
    syncMotes();
    computeCentroids();
    applyAll();

    // sizing
    const resize = () => {
      const w = host.clientWidth, h = host.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = w + "px";
      renderer.domElement.style.height = h + "px";
      composer.setSize(w, h);
      bloom.setSize(Math.round(w / 2), Math.round(h / 2));
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      const scale = renderer.domElement.height / (2 * Math.tan((camera.fov * Math.PI) / 360));
      sphereMat.uniforms.uScale.value = scale;
      if (S.current && Math.abs(((S.current as Scene & { aspect?: number }).aspect ?? 0) - camera.aspect) > 0.15) { (S.current as Scene & { aspect?: number }).aspect = camera.aspect; (S.current as Scene & { frame?: () => void }).frame?.(); }
      hazeMat.uniforms.uScale.value = scale;
      sphereMat.uniforms.uMaxPx.value = 46 * renderer.getPixelRatio();
      hazeMat.uniforms.uMaxPx.value = 120 * renderer.getPixelRatio();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);
    resize();

    // picking in screen space: the node whose drawn disc is closest to the pointer, measured in its
    // own radii, so a click lands on the dot it is aimed at; while something is lit, dimmed dots yield
    const vp = new THREE.Matrix4(), v = new THREE.Vector3();
    const nearest = (px: number, py: number): number => {
      const w = host.clientWidth, h = host.clientHeight;
      vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const scale = sphereMat.uniforms.uScale.value / renderer.getPixelRatio();
      const litArr = geo.getAttribute("aLit").array as Float32Array;
      let best = -1, bestS = Infinity;
      for (let i = 0; i < n; i++) {
        if (vis[i] === 0) continue;
        v.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]).applyMatrix4(vp);
        if (v.z > 1 || v.z < -1) continue;
        const sx = (v.x + 1) * 0.5 * w, sy = (1 - v.y) * 0.5 * h;
        const depth = Math.hypot(pos[i * 3] - camera.position.x, pos[i * 3 + 1] - camera.position.y, pos[i * 3 + 2] - camera.position.z);
        const r = Math.max(6, (sizes[i] * scale) / depth / 2 + 3);
        const d = Math.hypot(sx - px, sy - py);
        if (d >= r) continue;
        const sc = d / r + (s.hasLit && litArr[i] === 0 ? 0.75 : 0) + v.z * 0.02;
        if (sc < bestS) { best = i; bestS = sc; }
      }
      return best;
    };
    const local = (e: PointerEvent) => { const r = host.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const onDown = (e: PointerEvent) => { s.down = e.isPrimary ? local(e) : null; };
    const onUp = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      const p = local(e);
      if (s.down && Math.hypot(p.x - s.down.x, p.y - s.down.y) < 5) { const i = nearest(p.x, p.y); if (i >= 0) P.current.onPick(ids[i]); else P.current.onBackground?.(); }
      s.down = null;
    };
    const onMove = (e: PointerEvent) => { s.pointer = local(e); };
    const onLeave = () => { s.pointer = null; };
    const onCancel = () => { s.down = null; s.pointer = null; };
    const onLost = (e: Event) => { e.preventDefault(); setNoGl(true); P.current.onNoGl?.(); };
    const el = renderer.domElement;
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", onLeave);
    el.addEventListener("pointercancel", onCancel);
    el.addEventListener("webglcontextlost", onLost);
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMq = () => { s.reduced = mq.matches; controls.autoRotate = motionPlan(mq.matches).autoRotate; };
    mq.addEventListener("change", onMq);
    controls.addEventListener("start", () => { s.flyTarget = null; });

    // frame loop
    let last = performance.now(), hudT = 0, fpsAcc = 0, fpsN = 0, t = 0, hoverT = 0;
    const proj = new THREE.Vector3();
    const loop = () => {
      if (s.disposed) return;
      s.raf = requestAnimationFrame(loop);
      const now = performance.now();
      const raw = (now - last) / 1000;
      const dt = Math.min(0.05, raw);
      last = now; t += dt;

      // layout: a few milliseconds of ticks per frame, the cloud assembling as it goes
      if (s.sim) {
        const t0 = performance.now();
        // a fixed budget under the capture clock, where performance.now() stands still inside a frame
        const budget = capturing() ? 4 : Infinity;
        let n2 = 0;
        do { s.sim.tick(); s.ticks++; n2++; } while (n2 < budget && performance.now() - t0 < 9 && s.sim.alpha() > s.sim.alphaMin());
        const done = s.sim.alpha() <= s.sim.alphaMin();
        if (!s.reduced || done) {
          simNodes.forEach((d, i) => { pos[i * 3] = d.x; pos[i * 3 + 1] = d.y; pos[i * 3 + 2] = d.z; });
          geo.getAttribute("position").needsUpdate = true;
          syncEdges(edgeGeo, s.edgeIdx);
          syncMotes();
          if (s.ticks % 12 === 0 || done) computeCentroids();
        }
        if (done) { s.sim.stop(); s.sim = null; writeCache(layoutKey, cacheKey, pos); computeCentroids(); frame(); bus.event("LAYOUT", `settled in ${((performance.now() - layoutT0) / 1000).toFixed(1)} s · ${s.ticks} ticks`); }
      }

      // camera flight, exponential approach by elapsed time
      if (s.flyTarget) {
        const k = s.reduced ? 1 : approach(dt, 2.4);
        controls.target.lerp(s.flyTarget, k);
        const off = camera.position.clone().sub(controls.target);
        const len = off.length() + (s.flyDist - off.length()) * k;
        camera.position.copy(controls.target).add(off.setLength(len));
        if (controls.target.distanceTo(s.flyTarget) < 0.5 && Math.abs(len - s.flyDist) < 1) s.flyTarget = null;
      }
      controls.update(dt);

      // lighting transitions
      s.litMix += (s.litTarget - s.litMix) * approach(dt, 5);
      const camDist = camera.position.distanceTo(controls.target);
      for (const m of [sphereMat, hazeMat]) { m.uniforms.uLitMix.value = s.litMix; m.uniforms.uHasLit.value = s.hasLit; m.uniforms.uCamDist.value = camDist; }
      edgeMat.opacity = (isLight() ? EDGE_OPACITY_LIGHT : EDGE_OPACITY) * (1 - 0.7 * s.hasLit * s.litMix);
      bloom.strength = BLOOM_STRENGTH * (1 - 0.35 * s.hasLit * s.litMix);
      hiMat.opacity = 0.85 * s.litMix * (s.hiIdx.length ? 1 : 0);
      if (s.hiIdx.length) syncEdges(s.hiGeo, s.hiIdx);

      // focus marker
      if (s.focusIdx >= 0) {
        const f = new THREE.Vector3(pos[s.focusIdx * 3], pos[s.focusIdx * 3 + 1], pos[s.focusIdx * 3 + 2]);
        rings.position.copy(f); burst.position.copy(f); streak.position.copy(f);
        rings.quaternion.copy(camera.quaternion);
        const base = Math.max(9, sizes[s.focusIdx] * 1.6);
        const pulse = s.reduced ? 1 : 1 + 0.06 * Math.sin(t * 1.8);
        rings.scale.setScalar(base * pulse * s.litMix);
        const arcObj = rings.getObjectByName("arc");
        if (arcObj && !s.reduced) arcObj.rotation.z = t * 0.9;
        const b = camDist * 0.16 * s.litMix;
        burst.scale.set(b, b, 1);
        streak.scale.set(camDist * 1.4 * s.litMix, camDist * 0.045, 1);
      }

      composer.render();

      // labels follow their anchors
      vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const w = host.clientWidth, h = host.clientHeight;
      const placed: number[] = [];
      let cardBox: { nx: number; ny: number; x: number; y: number; w: number; h: number } | null = null;
      const hide = (el3: HTMLElement) => { el3.style.opacity = "0"; el3.style.pointerEvents = "none"; };
      for (const lab of s.labelEls) {
        const a = lab.dataset.anchor ?? "";
        let ok = false;
        if (a.startsWith("c:")) { const c = s.centroids.get(a.slice(2)); if (c && !P.current.hidden.has(a.slice(2))) { proj.copy(c); ok = true; } }
        else if (a.startsWith("n:")) { const i = idx.get(a.slice(2)); if (i !== undefined && vis[i] !== 0) { proj.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]); ok = true; } }
        let wd = 0;
        if (ok) { wd = proj.distanceTo(camera.position); proj.applyMatrix4(vp); ok = proj.z < 1 && proj.z > -1; }
        if (!ok) { hide(lab); continue; }
        const nx = (proj.x + 1) * 0.5 * w, ny = (1 - proj.y) * 0.5 * h;
        let x = nx + Number(lab.dataset.ox ?? 0);
        let y = ny + Number(lab.dataset.oy ?? 0);
        if (lab.dataset.flip && x < 8) { x = nx + 44; y = ny + 26; }
        if (lab.dataset.clamp) {
          const lw = lab.offsetWidth, lh = lab.offsetHeight, sa = P.current.safeArea;
          if (sa) [x, y] = clampBox(x, y, lw, lh, w, h, sa);
          else { x = Math.max(8, Math.min(w - lw - 8, x)); y = Math.max(8, Math.min(h - lh - 8, y)); }
        }
        if (lab.dataset.clamp) {
          placed.push(x - 6, y - 6, x + lab.offsetWidth + 6, y + lab.offsetHeight + 6);
        } else {
          if (!lab.dataset.w) { lab.dataset.w = String(lab.offsetWidth); lab.dataset.h = String(lab.offsetHeight); }
          const lw = Number(lab.dataset.w), lh = Number(lab.dataset.h);
          if (!lw || x < 2 || x + lw > w - 2 || y < 18 || y + lh > h - 18) { hide(lab); continue; }
          let hit = false;
          for (let q = 0; q < placed.length; q += 4) if (x < placed[q + 2] + 4 && x + lw + 4 > placed[q] && y < placed[q + 3] + 2 && y + lh + 2 > placed[q + 1]) { hit = true; break; }
          if (hit) { hide(lab); continue; }
          placed.push(x, y, x + lw, y + lh);
        }
        lab.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`;
        const fade = lab.dataset.fade ? Math.max(0.3, Math.min(1, 1.35 - wd / (camDist * 1.8))) : 1;
        lab.style.opacity = String(fade);
        lab.style.pointerEvents = "";
        if (lab.dataset.leader) cardBox = { nx, ny, x, y, w: lab.offsetWidth, h: lab.offsetHeight };
      }
      // a leader line from the focused node to its card
      const ld = leaderRef.current, dot = leaderDotRef.current;
      if (ld && dot) {
        if (cardBox && s.focusIdx >= 0 && s.litMix > 0.05) {
          const c = cardBox, right = c.x + c.w < c.nx;
          const ex = right ? c.x + c.w : c.x, ey = Math.max(c.y + 10, Math.min(c.y + c.h - 10, c.ny));
          const mx = right ? ex + Math.min(28, (c.nx - ex) / 2) : ex - Math.min(28, (ex - c.nx) / 2);
          ld.setAttribute("points", `${c.nx.toFixed(1)},${c.ny.toFixed(1)} ${mx.toFixed(1)},${ey.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}`);
          dot.setAttribute("cx", ex.toFixed(1)); dot.setAttribute("cy", ey.toFixed(1));
          ld.style.opacity = dot.style.opacity = String(Math.min(1, s.litMix));
        } else { ld.style.opacity = "0"; dot.style.opacity = "0"; }
      }

      // hover chip, at most every 50 ms
      hoverT += dt;
      if (hoverT > 0.05) {
        hoverT = 0;
        const hi = s.pointer && !s.down ? nearest(s.pointer.x, s.pointer.y) : -1;
        el.style.cursor = hi >= 0 ? "pointer" : "grab";
        const chip = hoverRef.current;
        if (hi !== s.hoverIdx) {
          const hotId = hi >= 0 ? `n:${ids[hi]}` : "";
          for (const lab of s.labelEls) { if (lab.dataset.pick) lab.dataset.hot = lab.dataset.anchor === hotId ? "1" : ""; }
        }
        if (chip) {
          if (hi >= 0 && hi !== s.focusIdx) {
            if (hi !== s.hoverIdx) {
              const nd = P.current.graph.nodes[hi];
              const col = kindColor(P.current.palette, nd.type);
              const set = (sel: string, txt: string) => { const e2 = chip.querySelector<HTMLElement>(sel); if (e2) e2.textContent = txt; };
              set("[data-t]", (P.current.titles.get(ids[hi]) ?? ids[hi]).slice(0, 48));
              set("[data-k]", `${kindLabel(P.current.palette, nd.type).toUpperCase()}  ${P.current.codes.get(ids[hi]) ?? ""}`);
              set("[data-n]", `${nd.backlinkCount} LINKS · CLICK TO FOCUS`);
              chip.style.setProperty("--tc", col);
            }
            proj.set(pos[hi * 3], pos[hi * 3 + 1], pos[hi * 3 + 2]).applyMatrix4(vp);
            const cx = (proj.x + 1) * 0.5 * w, cy = (1 - proj.y) * 0.5 * h, cw = chip.offsetWidth || 200;
            let tx = cx + 16 + cw > w - 6 ? cx - 16 - cw : cx + 16, ty = Math.max(6, cy - 46);
            const sa = P.current.safeArea;
            if (sa) [tx, ty] = clampBox(tx, ty, cw, chip.offsetHeight || 48, w, h, sa);
            chip.style.transform = `translate3d(${tx.toFixed(1)}px,${ty.toFixed(1)}px,0)`;
            chip.style.opacity = "1";
          } else chip.style.opacity = "0";
        }
        s.hoverIdx = hi;
      }

      // HUD readouts, ten times a second
      fpsAcc += raw; fpsN++; hudT += dt;
      if (hudT > 0.1) {
        hudT = 0;
        const az = ((THREE.MathUtils.radToDeg(controls.getAzimuthalAngle()) % 360) + 360) % 360;
        const el2 = 90 - THREE.MathUtils.radToDeg(controls.getPolarAngle());
        if (hudRef.current) hudRef.current.textContent = `AZ ${az.toFixed(1)}°  EL ${el2.toFixed(1)}°  Z ${Math.round(camDist)}`;
        teleT += 0.1;
        if (teleT >= 0.2) {
          teleT = 0;
          const inView = countInView(pos, vis, vp.elements);
          const typeAz: Record<string, number> = {};
          for (const [ty, c] of s.centroids) typeAz[ty] = bearingDeg(c.x, c.z, controls.target.x, controls.target.z);
          bus.emitTele({ typeAz, az, el: el2, z: camDist, inView, fps: lastFps, layout: s.sim ? Math.min(99, Math.round((s.ticks / s.totalTicks) * 100)) : null, t });
          const q = Math.floor(az / 90);
          if (quadrant >= 0 && q !== quadrant) bus.event("ORBIT", `az ${(q * 90).toString().padStart(3, "0")}° · ${inView.toLocaleString()} in view`);
          quadrant = q;
        }
        if (statusRef.current) {
          statusRef.current.textContent = s.sim
            ? `Layout ${Math.min(99, Math.round((s.ticks / s.totalTicks) * 100))}%  ::  assembling ${n.toLocaleString()} ${labels.noun}`
            : `${t.toFixed(2)}  ${labels.name.toLowerCase()}  ::  ${n.toLocaleString()} ${labels.noun}  ·  ${(s.edgeIdx.length / 2).toLocaleString()} links drawn`;
        }
        if (fpsAcc > 0.5) { lastFps = Math.round(fpsN / fpsAcc); if (P.current.fpsEl.current) P.current.fpsEl.current.textContent = `${lastFps}FPS`; fpsAcc = 0; fpsN = 0; }
      }
    };

    // frame the whole cloud, or the current fly target
    function frame() {
      const fo = P.current.focus, fi = fo ? idx.get(fo) : undefined;
      if (fi !== undefined) {
        const fc = new THREE.Vector3(pos[fi * 3], pos[fi * 3 + 1], pos[fi * 3 + 2]);
        const near = [...(P.current.lit ?? [])].map((id) => idx.get(id)).filter((i): i is number => i !== undefined && i !== fi)
          .map((i) => Math.hypot(pos[i * 3] - fc.x, pos[i * 3 + 1] - fc.y, pos[i * 3 + 2] - fc.z)).sort((a, b) => a - b);
        const d = near.length ? near[Math.floor(near.length * 0.7)] : 60;
        s.flyTarget = fc;
        s.flyDist = Math.max(380, Math.min(1400, (d * 2.2 + 120) / Math.min(1, camera.aspect * 1.15)));
        return;
      }
      const ids2 = P.current.fly;
      const sel = ids2 && ids2.length ? ids2.map((id) => idx.get(id)).filter((i): i is number => i !== undefined) : null;
      const list = sel && sel.length ? sel : null;
      const c = new THREE.Vector3();
      let count = 0;
      const take = list ?? [...Array(n).keys()].filter((i) => vis[i] !== 0);
      for (const i of take) { c.x += pos[i * 3]; c.y += pos[i * 3 + 1]; c.z += pos[i * 3 + 2]; count++; }
      if (!count) return;
      c.divideScalar(count);
      if (take.length > 8) {
        const mid = (k: number) => { const v = take.map((i) => pos[i * 3 + k]).sort((a, b) => a - b); return (v[Math.floor(v.length * 0.05)] + v[Math.floor(v.length * 0.95)]) / 2; };
        c.set(mid(0), mid(1), mid(2));
      }
      const ds = take.map((i) => Math.hypot(pos[i * 3] - c.x, pos[i * 3 + 1] - c.y, pos[i * 3 + 2] - c.z)).sort((a, b) => a - b);
      const r = ds[Math.floor(ds.length * 0.9)] ?? 40;
      s.flyTarget = c;
      s.flyDist = Math.max(list && list.length === 1 ? 260 : 340, Math.min(3200, (r * (list && list.length === 1 ? 6 : list ? 2.45 : 1.95) + (list ? 70 : 40)) / Math.min(1, camera.aspect * 1.15)));
    }
    s.raf = requestAnimationFrame(loop);
    (s as Scene & { frame?: () => void }).frame = frame;
    frame();

    return () => {
      s.disposed = true;
      window.removeEventListener(THEME_EVENT, onTheme);
      cancelAnimationFrame(s.raf);
      ro.disconnect();
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
      el.removeEventListener("pointercancel", onCancel);
      el.removeEventListener("webglcontextlost", onLost);
      mq.removeEventListener("change", onMq);
      s.sim?.stop();
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose?.();
        const mat = m.material as THREE.Material | THREE.Material[] | undefined;
        (Array.isArray(mat) ? mat : mat ? [mat] : []).forEach((x) => { (x as THREE.SpriteMaterial).map?.dispose(); x.dispose(); });
      });
      composer.dispose();
      renderer.forceContextLoss();
      renderer.dispose();
      el.remove();
      S.current = null;
    };
    // the scene is rebuilt only when the graph itself changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.graph]);

  // ── apply props to the live scene ──────────────────────────────────────
  function applyAll() { applyLit(); applyHidden(); applyFocus(); }

  function applyLit() {
    const s = S.current; if (!s) return;
    const { lit, focus, litColor, graph, hidden } = P.current;
    const a = s.geo.getAttribute("aLit") as THREE.BufferAttribute;
    const arr = a.array as Float32Array;
    arr.fill(0);
    if (lit) for (const id of lit) { const i = s.idx.get(id); if (i !== undefined) arr[i] = 1; }
    const fi = focus ? s.idx.get(focus) : undefined;
    if (fi !== undefined) arr[fi] = 2;
    a.needsUpdate = true;
    s.hasLit = lit ? 1 : 0;
    s.litMix = 0; s.litTarget = 1;
    for (const m of [s.sphereMat, s.hazeMat]) tc(litColor, m.uniforms.uLitColor.value as THREE.Color);
    tc(litColor, s.hiMat.color);
    // highlighted links: the focus's own links (every kind), else links inside the lit set
    const pairs: number[] = [];
    if (lit) {
      for (const e of graph.edges) {
        if (pairs.length >= 8000) break;
        const inFocus = focus ? (e.source === focus || e.target === focus) : lit.has(e.source) && lit.has(e.target) && !P.current.layout.quietKinds.has(e.kind);
        if (!inFocus) continue;
        const x = s.idx.get(e.source), y = s.idx.get(e.target);
        if (x === undefined || y === undefined || hidden.has(graph.nodes[x].type) || hidden.has(graph.nodes[y].type)) continue;
        pairs.push(x, y);
      }
    }
    s.hiIdx = Uint32Array.from(pairs);
    if (pairs.length * 3 > (s.hiGeo.getAttribute("position").array as Float32Array).length) {
      s.hiGeo.dispose();
      s.hiGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(pairs.length * 3), 3));
    }
  }

  function applyHidden() {
    const s = S.current; if (!s) return;
    const { hidden, graph } = P.current;
    const a = s.geo.getAttribute("aVis") as THREE.BufferAttribute;
    const arr = a.array as Float32Array;
    graph.nodes.forEach((nd, i) => { arr[i] = hidden.has(nd.type) ? 0 : 1; });
    a.needsUpdate = true;
    const keep: number[] = [];
    for (let i = 0; i < s.allEdgeIdx.length; i += 2) if (arr[s.allEdgeIdx[i]] && arr[s.allEdgeIdx[i + 1]]) keep.push(s.allEdgeIdx[i], s.allEdgeIdx[i + 1]);
    s.edgeIdx = Uint32Array.from(keep);
    const g2 = s.edgeGeo, src = g2.getAttribute("position").array as Float32Array;
    for (let i = 0; i < s.edgeIdx.length; i++) { const p = s.edgeIdx[i] * 3; src[i * 3] = s.pos[p]; src[i * 3 + 1] = s.pos[p + 1]; src[i * 3 + 2] = s.pos[p + 2]; }
    g2.getAttribute("position").needsUpdate = true;
    g2.setDrawRange(0, s.edgeIdx.length);
    if (hostRef.current) { hostRef.current.dataset.drawn = String(s.ids.length); hostRef.current.dataset.visible = String(arr.reduce((t, v) => t + v, 0)); }
  }

  function applyFocus() {
    const s = S.current; if (!s) return;
    const { focus } = P.current;
    const i = focus ? s.idx.get(focus) : undefined;
    s.focusIdx = i ?? -1;
    s.rings.visible = s.burst.visible = s.streak.visible = s.focusIdx >= 0;
  }

  const litKey = props.lit ? `${props.lit.size}:${props.litColor}:${props.focus ?? ""}` : "none";
  useEffect(() => { applyLit(); applyFocus(); }, [litKey, props.lit]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { applyHidden(); applyLit(); }, [props.hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { (S.current as (Scene & { frame?: () => void }) | null)?.frame?.(); }, [props.flyKey]);
  // the scanner marks the node it is reading
  const scanRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bus = props.bus;
    const f = (st: ScanStep | null) => {
      const el = scanRef.current;
      if (!el) return;
      el.dataset.anchor = st ? `n:${st.id}` : "";
      el.textContent = st ? `SCAN ▸ ${(P.current.titles.get(st.id) ?? st.id).slice(0, 38)}` : "";
      delete el.dataset.w;
    };
    bus.scan.add(f);
    f(bus.lastScan);
    return () => { bus.scan.delete(f); };
  }, [props.bus]);
  // React re-rendered the labels: hand the loop the current set
  useEffect(() => {
    if (S.current && overlayRef.current) S.current.labelEls = Array.from(overlayRef.current.querySelectorAll<HTMLElement>("[data-anchor]")).sort((a, b) => Number(b.dataset.prio ?? 0) - Number(a.dataset.prio ?? 0));
  });

  const { graph, labelIds, codeIds, codes, titles, focus, focusTitle, focusCard, palette, labels } = props;
  const present = presentTypes(graph.nodes, palette.kinds.map((k) => k.key));
  const types = props.clusterLabels ? present.filter((t) => props.clusterLabels!.includes(t)) : present;
  const mono = { fontFamily: "var(--font-mono)" } as const;

  return (
    <div className="absolute inset-0 overflow-hidden" style={{ background: "var(--field)" }}>
      {/* the field is painted on the host too, so a page that clears the outer box still never shows the room */}
      <div ref={hostRef} className="absolute inset-0" style={{ background: "var(--field)" }} />
      {/* watermark */}
      <div className="pointer-events-none absolute left-0 right-0 bottom-[14%] text-center select-none text-[clamp(28px,6vw,84px)] tracking-[0.3em] text-[color:color-mix(in_srgb,var(--halo)_4.5%,transparent)]" style={mono}>{labels.name}</div>

      <div ref={overlayRef} className="pointer-events-none absolute inset-0" style={mono}>
        {types.map((t) => (
          <div key={t} data-prio="3" data-anchor={`c:${t}`} data-oy={-10} className="absolute left-0 top-0 whitespace-nowrap px-1.5 py-0.5 text-[12px] font-semibold text-halo bg-[color:color-mix(in_srgb,var(--midnight)_85%,transparent)] border border-line-2" style={{ opacity: 0 }}>
            {kindDir(palette, t)}
          </div>
        ))}
        {labelIds.filter((id) => id !== focus).map((id, li) => (
          <div key={`l:${id}`} data-prio="2" data-anchor={`n:${id}`} data-pick={id} data-ox={-6} data-oy={-9} data-fade="1"
            onClick={() => props.onPick(id)} title="Click to focus"
            className={(li >= 4 ? "hidden sm:flex " : "flex ") + "group pointer-events-auto cursor-pointer absolute left-0 top-0 items-center whitespace-nowrap"} style={{ opacity: 0 }}>
            <span className="w-3 h-3 shrink-0 rounded-full border-[1.5px] border-[color:color-mix(in_srgb,var(--bone)_80%,transparent)] group-hover:border-[color:var(--halo)] group-data-[hot=1]:border-[color:var(--halo)] group-data-[hot=1]:shadow-[0_0_10px_color-mix(in_srgb,var(--halo)_60%,transparent)]" />
            <span className="w-2.5 h-px bg-[color:color-mix(in_srgb,var(--bone)_60%,transparent)]" />
            <span className="px-1.5 py-[1px] text-[12px] text-bone bg-[color:color-mix(in_srgb,var(--midnight)_85%,transparent)] border border-line-2 group-hover:text-halo group-hover:border-line-3 group-hover:bg-[color:color-mix(in_srgb,var(--lapis)_60%,transparent)] group-data-[hot=1]:text-halo group-data-[hot=1]:border-line-3 group-data-[hot=1]:bg-[color:color-mix(in_srgb,var(--lapis)_60%,transparent)]">
              {(titles.get(id) ?? id).slice(0, 34)}
            </span>
          </div>
        ))}
        {codeIds.filter((id) => id !== focus).map((id) => (
          <div key={`k:${id}`} data-prio="1" data-anchor={`n:${id}`} data-pick={id} data-ox={-4} data-oy={-6} data-fade="1"
            onClick={() => props.onPick(id)} title={titles.get(id) ?? id}
            className="group hidden sm:flex pointer-events-auto cursor-pointer absolute left-0 top-0 items-center whitespace-nowrap" style={{ opacity: 0 }}>
            <span className="w-2 h-2 shrink-0 rounded-full border border-[color:color-mix(in_srgb,var(--ash)_80%,transparent)] group-hover:border-[color:var(--halo)] group-data-[hot=1]:border-[color:var(--halo)]" />
            <span className="w-1.5 h-px bg-[color:color-mix(in_srgb,var(--ash)_50%,transparent)]" />
            <span className="px-1 text-[12px] text-ash bg-[color:color-mix(in_srgb,var(--midnight)_70%,transparent)] group-hover:text-halo group-data-[hot=1]:text-halo">{codes.get(id)}</span>
          </div>
        ))}
        {focus && focusTitle && (
          <>
            {/* the card names the focus; a leader line joins it to the dot */}
            <div key={`fk:${focus}`} data-prio="5" data-anchor={`n:${focus}`} data-ox={-340} data-oy={-120} data-clamp="1" data-flip="1" data-leader="1" className="pointer-events-auto absolute left-0 top-0 w-[288px]" style={{ opacity: 0 }}>
              {focusCard}
            </div>
          </>
        )}
        <div ref={scanRef} data-prio="4" data-anchor="" data-ox={-6} data-oy={14} className="absolute left-0 top-0 whitespace-nowrap px-1.5 py-0.5 text-[12px] text-abyss bg-halo shadow-[0_0_14px_color-mix(in_srgb,var(--halo)_45%,transparent)]" style={{ opacity: 0 }} />
        <svg className="absolute inset-0 w-full h-full overflow-visible">
          <polyline ref={leaderRef} fill="none" stroke="var(--freedom)" strokeWidth="1" strokeOpacity="0.75" points="" style={{ opacity: 0, filter: "drop-shadow(0 0 3px color-mix(in srgb, var(--bone) 70%, transparent))" }} />
          <circle ref={leaderDotRef} r="2.5" fill="var(--freedom)" style={{ opacity: 0 }} />
        </svg>
        <div ref={hoverRef} className="absolute left-0 top-0 whitespace-nowrap min-w-[180px] glass-raised rounded-md border border-line-2 transition-opacity duration-150" style={{ opacity: 0 }}>
          <div className="h-[2px]" style={{ background: "linear-gradient(90deg, var(--tc, var(--freedom)), transparent)" }} />
          <div className="px-2 pt-1 pb-1.5">
            <div data-k className="text-[12px]" style={{ color: "var(--tc, var(--freedom))" }} />
            <div data-t className="font-sans text-[13.5px] font-bold text-halo" />
            <div data-n className="text-[12px] text-ash" />
          </div>
        </div>
      </div>

      {/* HUD */}
      <div className="pointer-events-none absolute left-3 top-2 hidden sm:block text-[12px] text-ash" style={mono}>
        GRAPH / {graph.nodes.length.toLocaleString()} {labels.noun.toUpperCase()} · {graph.edges.length.toLocaleString()} LINKS
      </div>
      <span ref={hudRef} className="pointer-events-none absolute right-3 top-2 text-[12px] text-ash" style={mono} />
      <span ref={statusRef} className="pointer-events-none absolute left-3 bottom-2 text-[12px] text-ash" style={mono} />
      {noGl && (
        <div className="absolute inset-0 flex items-center justify-center text-[12px] text-ash" style={mono}>
          This browser could not start WebGL, so the cloud cannot draw. The panels below still work.
        </div>
      )}
    </div>
  );
}
