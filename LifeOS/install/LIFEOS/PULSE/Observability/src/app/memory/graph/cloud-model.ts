// Cortex cloud model: everything the 3D memory graph computes from the live
// /api/memory/graph payload, kept free of DOM and WebGL so it can be tested
// (Pulse ISA F10: ISC-67 placement, ISC-68 focus lighting, ISC-70 panel figures).
// The graph-agnostic math lives in the shared cloud core (F13) and is re-exported here,
// so every Cortex caller keeps importing from this file.
import {
  clusterCenters as coreClusterCenters, hashStr, makePalette, presentTypes as corePresentTypes, seedPositions as coreSeedPositions, typeCounts,
  type CloudLayout, type CloudMatrix, type CloudPalette,
} from "../../../components/cloud/cloud-core";
import { SERIES } from "@/lib/halo-series";

export {
  adjacency, approach, bearingDeg, clusterSpread, countInView, hashStr, hexToRgb, litForFocus, matchSpan, motionPlan, mulberry32,
  scanCells, scanPool, typeCounts,
} from "../../../components/cloud/cloud-core";

export interface MemNode { id: string; title: string; category: string; backlinkCount: number; silo: string; type: string; tags: string[]; pagerank: number }
export interface MemEdge { source: string; target: string; kind: string }
export interface Theme { tag: string; count: number }
// themes is optional: the no-graph fallback answers 200 with nodes/edges only
// (public PR #1735).
export interface MemGraph { nodes: MemNode[]; edges: MemEdge[]; themes?: Theme[]; note?: string; built: string | null; nodeCount?: number; edgeCount?: number }

// Halo palette: the types are the cloud's clusters, so the coloured ones take series colours
// from lib/halo-series.ts (HALO-5); the rest take a neutral (bone, pewter, ash). People take
// bone; books share the rose series with blogs, their writing sibling. Halo white stays free
// for what is lit. Hex, not CSS vars, because the WebGL cloud parses them.
export const TYPES: Array<{ key: string; label: string; dir: string; short: string; color: string }> = [
  { key: "person", label: "People", dir: "people/", short: "per", color: "var(--bone)" },
  { key: "company", label: "Companies", dir: "companies/", short: "com", color: SERIES[3] },
  { key: "idea", label: "Ideas", dir: "ideas/", short: "ide", color: SERIES[1] },
  { key: "blog", label: "Blogs", dir: "blogs/", short: "blg", color: SERIES[6] },
  { key: "book", label: "Books", dir: "books/", short: "bok", color: SERIES[6] },
  { key: "research", label: "Research", dir: "research/", short: "res", color: SERIES[5] },
  { key: "isa", label: "ISAs", dir: "isas/", short: "isa", color: "var(--pewter)" },
  { key: "lesson", label: "Lessons", dir: "lessons/", short: "les", color: SERIES[2] },
  { key: "wisdom", label: "Wisdom", dir: "wisdom/", short: "wis", color: "var(--ash)" },
];
export const TYPE_BY_KEY: Record<string, (typeof TYPES)[number]> = Object.fromEntries(TYPES.map((t) => [t.key, t]));
export const FALLBACK_COLOR = "var(--pewter)";

export const KIND_ORDER = ["related", "wikilink", "inferred", "tag"] as const;
export const KIND_LABEL: Record<string, string> = { related: "Declared", wikilink: "Wikilinks", inferred: "Inferred", tag: "Shared tags" };
export const KIND_CODE: Record<string, string> = { related: "REL", wikilink: "WIK", inferred: "INF", tag: "TAG" };
/** Edge kinds drawn as lines. Shared-tag edges (most of the corpus) only shape clusters. */
export const DRAWN_KINDS = new Set(["related", "wikilink", "inferred"]);

/** Cortex's types as the shared cloud's palette (Pulse ISA F13: one renderer, two graphs). */
export const CORTEX_PALETTE: CloudPalette = makePalette(TYPES, FALLBACK_COLOR);
const TYPE_ORDER = TYPES.map((t) => t.key);

/** Types present in the payload, in legend order, unknown types last. */
export function presentTypes(nodes: ReadonlyArray<{ type: string }>): string[] {
  return corePresentTypes(nodes, TYPE_ORDER);
}
/** Cluster centres for Cortex's types (see the shared core for the placement rule). */
export function clusterCenters(nodes: ReadonlyArray<{ type: string }>): Map<string, [number, number, number]> {
  return coreClusterCenters(nodes, TYPE_ORDER);
}
/** Seed positions for Cortex's nodes: type centre, first-tag lobe, deterministic jitter. */
export function seedPositions(nodes: MemNode[]): Float32Array {
  return coreSeedPositions(nodes, TYPE_ORDER);
}

/**
 * How the memory graph shapes the cloud: declared links and wikilinks drawn in full, inferred
 * sampled; the layout also pulls on about 4,000 shared-tag edges, which never draw and stay dark
 * inside a lit set.
 */
export const CORTEX_LAYOUT: CloudLayout = {
  drawnEdges: (edges) => drawnEdges(edges),
  layoutEdges: (edges, drawn) => {
    const tagEdges = edges.filter((e) => e.kind === "tag");
    const tagStep = Math.max(1, Math.floor(tagEdges.length / 4000));
    return [...drawn, ...tagEdges.filter((e) => hashStr(`${e.source}|${e.target}`) % tagStep === 0)];
  },
  distance: { related: 20, wikilink: 20, inferred: 30, tag: 42 },
  strength: { related: 0.45, wikilink: 0.45, inferred: 0.07, tag: 0.012 },
  defaultDistance: 30,
  defaultStrength: 0.05,
  quietKinds: new Set(["tag"]),
};

export interface PanelStats {
  typeCounts: Record<string, number>;
  kindCounts: Record<string, number>;
  themes: Theme[];
  matrix: CloudMatrix;
  hubs: MemNode[];
}

/** Every figure the instrument panels draw, from the payload alone. */
export function panelStats(g: MemGraph, opts: { themeCols?: number; hubN?: number } = {}): PanelStats {
  const themeCols = opts.themeCols ?? 8;
  const hubN = opts.hubN ?? 40;
  const kindCounts: Record<string, number> = {};
  for (const e of g.edges) kindCounts[e.kind] = (kindCounts[e.kind] || 0) + 1;

  let themes = g.themes && g.themes.length ? g.themes.map((t) => ({ tag: t.tag.toLowerCase().trim(), count: t.count })) : null;
  if (!themes) {
    const tc: Record<string, number> = {};
    for (const n of g.nodes) for (const t of new Set(n.tags.map((x) => x.toLowerCase()))) tc[t] = (tc[t] || 0) + 1;
    themes = Object.entries(tc).map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).slice(0, 24);
  }

  const types = presentTypes(g.nodes);
  const cols = themes.slice(0, themeCols).map((t) => t.tag);
  const colIdx = new Map(cols.map((t, i) => [t, i]));
  const rowIdx = new Map(types.map((t, i) => [t, i]));
  const cells = types.map(() => cols.map(() => 0));
  for (const n of g.nodes) {
    const r = rowIdx.get(n.type);
    if (r === undefined) continue;
    for (const t of new Set(n.tags.map((x) => x.toLowerCase()))) {
      const c = colIdx.get(t);
      if (c !== undefined) cells[r][c]++;
    }
  }
  const max = Math.max(1, ...cells.flat());
  const hubs = [...g.nodes].sort((a, b) => b.backlinkCount - a.backlinkCount || b.pagerank - a.pagerank || a.id.localeCompare(b.id)).slice(0, hubN);
  return { typeCounts: typeCounts(g.nodes), kindCounts, themes, matrix: { types, themes: cols, cells, max }, hubs };
}

/** Short HUD code per node ("per:0007"): type prefix plus pagerank rank within its type. */
export function shortCodes(nodes: MemNode[]): Map<string, string> {
  const byType = new Map<string, MemNode[]>();
  for (const n of nodes) (byType.get(n.type) ?? byType.set(n.type, []).get(n.type)!).push(n);
  const out = new Map<string, string>();
  for (const [t, list] of byType) {
    const prefix = TYPE_BY_KEY[t]?.short ?? t.slice(0, 3);
    list.sort((a, b) => b.pagerank - a.pagerank || a.id.localeCompare(b.id)).forEach((n, i) => out.set(n.id, `${prefix}:${String(i + 1).padStart(4, "0")}`));
  }
  return out;
}

/** Edges drawn as lines: declared and wikilinks in full, inferred sampled to a cap. */
export function drawnEdges(edges: MemEdge[], inferredCap = 5000): MemEdge[] {
  const strong = edges.filter((e) => e.kind === "related" || e.kind === "wikilink");
  const inferred = edges.filter((e) => e.kind === "inferred");
  if (inferred.length <= inferredCap) return [...strong, ...inferred];
  const step = inferred.length / inferredCap;
  const picked: MemEdge[] = [];
  for (let i = 0; i < inferredCap; i++) picked.push(inferred[Math.floor(i * step)]);
  return [...strong, ...picked];
}

/**
 * Search (ISC-75): every node whose title or id contains the query, or one of whose tags starts
 * with it, in the order given (pass nodes by rank to get ranked hits). A leading "#" searches
 * tags only. Under two characters matches nothing, so a single keystroke never lights the cloud.
 */
export function searchHits(nodes: MemNode[], q: string): MemNode[] {
  const s = q.trim().toLowerCase();
  const tagOnly = s.startsWith("#");
  const tag = tagOnly ? s.slice(1) : s;
  if (tag.length < 2) return [];
  return nodes.filter((n) =>
    n.tags.some((t) => t.toLowerCase().startsWith(tag)) ||
    (!tagOnly && (n.title.toLowerCase().includes(s) || n.id.toLowerCase().includes(s))));
}

/**
 * Showcase redaction (`?redact=1`): every id and title becomes its type code ("Person 0004",
 * id "per:0004"), tags keep only the payload's theme tags, and edges are remapped, so a
 * recording shows the real shape of the memory with none of its names or note titles.
 */
export function redactGraph(g: MemGraph, keepTags: number = 16): MemGraph {
  const codes = shortCodes(g.nodes);
  const allowed = new Set((g.themes ?? []).slice(0, keepTags).map((t) => t.tag.toLowerCase().trim()));
  const singular: Record<string, string> = { person: "Person", company: "Company", idea: "Idea", blog: "Blog", book: "Book", research: "Research", isa: "ISA", lesson: "Lesson", wisdom: "Wisdom" };
  const nodes = g.nodes.map((n) => {
    const code = codes.get(n.id) ?? "unk:0000";
    return { ...n, id: code, title: `${singular[n.type] ?? "Item"} ${code.slice(4)}`, silo: "redacted", category: n.type, tags: n.tags.map((t) => t.toLowerCase().trim()).filter((t) => allowed.has(t)) };
  });
  const edges = g.edges.map((e) => ({ ...e, source: codes.get(e.source) ?? "unk:0000", target: codes.get(e.target) ?? "unk:0000" }));
  return { ...g, nodes, edges, themes: (g.themes ?? []).slice(0, keepTags).map((t) => ({ tag: t.tag.toLowerCase().trim(), count: t.count })), built: null, note: undefined };
}
