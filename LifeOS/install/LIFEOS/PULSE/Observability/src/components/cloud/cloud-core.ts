// Graph cloud core: the pure math behind the shared 3D cloud that /memory/graph (Cortex,
// Pulse ISA F10) and /atlas (the estate map, F13) both draw. No DOM, no WebGL, so every
// figure is testable. A page supplies its own kinds and palette; the cloud supplies the rest.

/** One drawable node. `backlinkCount` is its link count and sets the dot's size. */
export interface CloudNode { id: string; title: string; type: string; tags: string[]; backlinkCount: number }
export interface CloudEdge { source: string; target: string; kind: string }
export interface CloudGraph<N extends CloudNode = CloudNode, E extends CloudEdge = CloudEdge> { nodes: N[]; edges: E[] }

/** One cluster kind: its legend label, its cluster label ("people/"), its 3-letter code and colour. */
export interface CloudKind { key: string; label: string; dir: string; short: string; color: string }
export interface CloudPalette {
  /** Legend order; clusters are placed in this order, unknown kinds after it, sorted. */
  kinds: CloudKind[];
  byKey: Record<string, CloudKind>;
  fallback: string;
}

export function makePalette(kinds: CloudKind[], fallback = "var(--pewter)"): CloudPalette {
  return { kinds, byKey: Object.fromEntries(kinds.map((k) => [k.key, k])), fallback };
}
export const kindColor = (p: CloudPalette, t: string): string => p.byKey[t]?.color ?? p.fallback;
export const kindLabel = (p: CloudPalette, t: string): string => p.byKey[t]?.label ?? t;
export const kindDir = (p: CloudPalette, t: string): string => p.byKey[t]?.dir ?? `${t}/`;
export const kindShort = (p: CloudPalette, t: string): string => p.byKey[t]?.short ?? t.slice(0, 3);

/**
 * How a graph's edges shape the cloud: which are drawn as lines, which pull the force
 * layout (with a rest length and a strength per edge kind), and which kinds stay dark
 * when a whole set is lit (Cortex's shared-tag edges would otherwise flood the view).
 */
export interface CloudLayout {
  drawnEdges: (edges: CloudEdge[]) => CloudEdge[];
  layoutEdges: (edges: CloudEdge[], drawn: CloudEdge[]) => CloudEdge[];
  distance: Record<string, number>;
  strength: Record<string, number>;
  defaultDistance: number;
  defaultStrength: number;
  quietKinds: ReadonlySet<string>;
}

/** Deterministic PRNG so the same graph always lays out the same way. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function unitDir(seed: number): [number, number, number] {
  const r = mulberry32(seed);
  const z = r() * 2 - 1;
  const a = r() * Math.PI * 2;
  const s = Math.sqrt(1 - z * z);
  return [s * Math.cos(a), s * Math.sin(a), z];
}

export function typeCounts(nodes: ReadonlyArray<{ type: string }>): Record<string, number> {
  const m: Record<string, number> = {};
  for (const n of nodes) m[n.type] = (m[n.type] || 0) + 1;
  return m;
}

/** Kinds present in the payload, in legend order, unknown kinds last. */
export function presentTypes(nodes: ReadonlyArray<{ type: string }>, order: readonly string[]): string[] {
  const counts = typeCounts(nodes);
  const knownSet = new Set(order);
  const known = order.filter((k) => counts[k]);
  const extra = Object.keys(counts).filter((k) => !knownSet.has(k)).sort();
  return [...known, ...extra];
}

/**
 * Cluster centres on a Fibonacci sphere, one per present kind, pushed out in
 * proportion to the kind's size so a big kind does not swallow a small one.
 */
export function clusterCenters(nodes: ReadonlyArray<{ type: string }>, order: readonly string[]): Map<string, [number, number, number]> {
  const types = presentTypes(nodes, order);
  const counts = typeCounts(nodes);
  const out = new Map<string, [number, number, number]>();
  const golden = Math.PI * (3 - Math.sqrt(5));
  const n = types.length;
  types.forEach((t, i) => {
    const y = n === 1 ? 0 : 1 - (i / (n - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const th = golden * i;
    const R = 150 + Math.sqrt(counts[t]) * 4.2;
    out.set(t, [Math.cos(th) * r * R, y * R * 0.62, Math.sin(th) * r * R]);
  });
  return out;
}

/** Spread of a kind's blob, so its density reads the same at any size. */
export function clusterSpread(count: number): number {
  return 26 + Math.sqrt(count) * 2.6;
}

/**
 * Seed position for every node: its kind's centre, offset toward its first
 * tag's direction (so sub-groups form lobes inside a kind), plus a deterministic
 * gaussian jitter. The force layout refines from here.
 */
export function seedPositions(nodes: ReadonlyArray<{ id: string; type: string; tags: string[] }>, order: readonly string[]): Float32Array {
  const centers = clusterCenters(nodes, order);
  const counts = typeCounts(nodes);
  const out = new Float32Array(nodes.length * 3);
  nodes.forEach((n, i) => {
    const c = centers.get(n.type) ?? [0, 0, 0];
    const spread = clusterSpread(counts[n.type] ?? 1);
    const tag = (n.tags[0] ?? "").toLowerCase();
    const lobe = tag ? unitDir(hashStr(tag)) : [0, 0, 0];
    const r = mulberry32(hashStr(n.id));
    const g = () => { const u = Math.max(r(), 1e-9), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    for (let k = 0; k < 3; k++) out[i * 3 + k] = c[k] + lobe[k] * spread * 0.9 + g() * spread * 0.55;
  });
  return out;
}

/** Undirected adjacency: id → (neighbour id → first edge kind seen). */
export function adjacency(edges: ReadonlyArray<CloudEdge>): Map<string, Map<string, string>> {
  const m = new Map<string, Map<string, string>>();
  const add = (a: string, b: string, k: string) => {
    let s = m.get(a);
    if (!s) { s = new Map(); m.set(a, s); }
    if (!s.has(b)) s.set(b, k);
  };
  for (const e of edges) { if (e.source === e.target) continue; add(e.source, e.target, e.kind); add(e.target, e.source, e.kind); }
  return m;
}

/** The lit set for a focus: the node and every direct neighbour, any edge kind. */
export function litForFocus(focus: string, adj: Map<string, Map<string, string>>): Set<string> {
  const s = new Set<string>([focus]);
  for (const id of adj.get(focus)?.keys() ?? []) s.add(id);
  return s;
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/**
 * How many visible nodes the camera sees: projected through a column-major 4×4
 * view-projection matrix (three.js layout) into clip space, inside the frustum.
 */
export function countInView(pos: Float32Array, vis: Float32Array, m: ArrayLike<number>): number {
  let c = 0;
  for (let i = 0; i < vis.length; i++) {
    if (vis[i] === 0) continue;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (w <= 0) continue;
    const cx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
    const cy = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
    const cz = (m[2] * x + m[6] * y + m[10] * z + m[14]) / w;
    if (cx >= -1 && cx <= 1 && cy >= -1 && cy <= 1 && cz >= -1 && cz <= 1) c++;
  }
  return c;
}

/** A row × column count matrix for the scanning matrix panel. */
export interface CloudMatrix { types: string[]; themes: string[]; cells: number[][]; max: number }

/** The matrix scanner's path: every non-empty cell, row by row. */
export function scanCells(matrix: CloudMatrix): Array<{ type: string; tag: string; v: number; r: number; c: number }> {
  const out: Array<{ type: string; tag: string; v: number; r: number; c: number }> = [];
  matrix.cells.forEach((row, r) => row.forEach((v, c) => { if (v > 0) out.push({ type: matrix.types[r], tag: matrix.themes[c], v, r, c }); }));
  return out;
}

/** The node scanner's path: the lit set by rank when something is lit, else the hub ranking. */
export function scanPool<N extends { id: string; type: string }>(byRank: N[], lit: Set<string> | null, hidden: Set<string>, hubs: N[], cap = 40): string[] {
  const src = lit ? byRank.filter((n) => lit.has(n.id)) : hubs;
  return src.filter((n) => !hidden.has(n.type)).slice(0, cap).map((n) => n.id);
}

/**
 * Frame-rate independent easing: the share of the remaining distance covered in dt seconds
 * at rate k. Two half-steps cover exactly what one full step does.
 */
export function approach(dt: number, k: number): number {
  return 1 - Math.exp(-Math.max(0, dt) * k);
}

/** How the cloud moves: a slow orbit whose angle is speed × elapsed seconds, none under reduced motion. */
export function motionPlan(reducedMotion: boolean): { autoRotate: boolean; autoRotateSpeed: number; degPerSecond: number } {
  const autoRotateSpeed = 0.7; // OrbitControls: 2π/60 × speed radians per second when update(dt) gets seconds
  return { autoRotate: !reducedMotion, autoRotateSpeed, degPerSecond: reducedMotion ? 0 : 6 * autoRotateSpeed };
}

/** A cluster's bearing around the orbit target, in the same convention as the camera's azimuth. */
export function bearingDeg(cx: number, cz: number, tx: number, tz: number): number {
  const d = (Math.atan2(cx - tx, cz - tz) * 180) / Math.PI;
  return ((d % 360) + 360) % 360;
}

/**
 * Where each kind's cluster label sits when a page asks for its "core" rather than its centroid:
 * the member nearest the kind's per-axis median. A centroid is dragged by members that edges pulled
 * far away (one credential held by fifty workers), so it can land in empty space; the core is always
 * a real member inside the densest part of its kind. `types[i]` is node i's kind, `pos` its xyz.
 */
export function clusterCores(types: ReadonlyArray<string>, pos: ArrayLike<number>): Map<string, [number, number, number]> {
  const members = new Map<string, number[]>();
  types.forEach((t, i) => { const m = members.get(t); if (m) m.push(i); else members.set(t, [i]); });
  const out = new Map<string, [number, number, number]>();
  for (const [t, ix] of members) {
    const med = [0, 1, 2].map((k) => { const v = ix.map((i) => pos[i * 3 + k]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; });
    let best = ix[0], bestD = Infinity;
    for (const i of ix) {
      const d = (pos[i * 3] - med[0]) ** 2 + (pos[i * 3 + 1] - med[1]) ** 2 + (pos[i * 3 + 2] - med[2]) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    out.set(t, [pos[best * 3], pos[best * 3 + 1], pos[best * 3 + 2]]);
  }
  return out;
}

/** Bands an overlay must keep clear of inside the canvas: the HUD readout on top, the caption at the bottom. */
export interface SafeArea { top: number; bottom: number; side: number }

/**
 * Keeps a w×h overlay at (x, y) inside a W×H canvas and out of its top and bottom bands. An
 * overlay taller than the space between the bands keeps its top edge on the top band.
 */
export function clampBox(x: number, y: number, w: number, h: number, W: number, H: number, safe: SafeArea): [number, number] {
  const cx = Math.max(safe.side, Math.min(W - w - safe.side, x));
  const cy = Math.max(safe.top, Math.min(H - h - safe.bottom, y));
  return [Math.max(safe.side, cx), cy];
}

/** Splits text around the first case-insensitive occurrence of the query, for drawing the match. */
export function matchSpan(text: string, q: string): [string, string, string] {
  const s = q.trim().replace(/^#/, "");
  const i = s ? text.toLowerCase().indexOf(s.toLowerCase()) : -1;
  if (i < 0) return [text, "", ""];
  return [text.slice(0, i), text.slice(i, i + s.length), text.slice(i + s.length)];
}
