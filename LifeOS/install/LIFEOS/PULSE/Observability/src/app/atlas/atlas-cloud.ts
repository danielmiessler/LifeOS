// Atlas map model (Pulse ISA F13): turns the redacted /api/atlas snapshot into the graph the
// shared 3D cloud draws, with the estate's asset kinds as its clusters. Pure, no DOM or WebGL.
//
// What reaches the cloud is narrower than the snapshot: a node carries its key, name, kind,
// status, first and last seen and which collectors saw it. No asset attrs are copied, so no
// credential detail can be drawn even if a snapshot ever carried some (Atlas ISA A3, ISC-491).
import {
  kindLabel, makePalette, presentTypes,
  type CloudEdge, type CloudLayout, type CloudMatrix, type CloudNode, type CloudPalette,
} from "../../components/cloud/cloud-core";
import { seriesColor } from "@/lib/halo-series";

export interface AtlasAsset {
  id: number; kind: string; canonical_key: string; display_name: string; status: string;
  first_observed_at: string; last_observed_at: string; attrs?: string;
}
export interface AtlasEdgeRow { kind: string; src: number; dst: number; status: string; attrs?: string | null }
export interface AtlasObservation { asset_id: number; collector: string; fresh: number; last_seen: string }

export interface AtlasSource { collector: string; fresh: boolean; lastSeen: string }
export interface AtlasNode extends CloudNode {
  /** The asset's canonical key; also the node id. */
  key: string;
  status: string;
  firstSeen: string;
  lastSeen: string;
  sources: AtlasSource[];
}
export interface AtlasCloudEdge extends CloudEdge { stale: boolean }
export interface AtlasMapGraph { nodes: AtlasNode[]; edges: AtlasCloudEdge[]; droppedEdges: number }
// The estate's kinds are the cloud's clusters, so they are true series (HALO-5): each takes its
// colour from the shared series ladder in lib/halo-series.ts, cycling by kind order. Status and
// decoration never use these. Hex because the cloud is WebGL and consumers append hex alpha.
export const ATLAS_KINDS = [
  { key: "project", label: "Projects", dir: "projects/", short: "prj", color: seriesColor(0) },
  { key: "repo", label: "Repos", dir: "repos/", short: "rep", color: seriesColor(1) },
  { key: "code", label: "Code", dir: "code/", short: "cod", color: seriesColor(2) },
  { key: "workflow", label: "Workflows", dir: "workflows/", short: "wfl", color: seriesColor(3) },
  { key: "tool", label: "Tools", dir: "tools/", short: "tol", color: seriesColor(4) },
  { key: "worker", label: "Workers", dir: "workers/", short: "wkr", color: seriesColor(5) },
  { key: "domain", label: "Domains", dir: "domains/", short: "dom", color: seriesColor(6) },
  { key: "dns_record", label: "DNS records", dir: "dns/", short: "dns", color: seriesColor(7) },
  { key: "target", label: "Targets", dir: "targets/", short: "tgt", color: seriesColor(8) },
  { key: "d1_database", label: "D1 databases", dir: "d1/", short: "d1d", color: seriesColor(9) },
  { key: "r2_bucket", label: "R2 buckets", dir: "r2/", short: "r2b", color: seriesColor(10) },
  { key: "kv_namespace", label: "KV namespaces", dir: "kv/", short: "kvn", color: seriesColor(11) },
  { key: "vectorize_index", label: "Vector indexes", dir: "vectorize/", short: "vec", color: seriesColor(12) },
  { key: "service", label: "Services", dir: "services/", short: "svc", color: seriesColor(13) },
  { key: "machine", label: "Machines", dir: "machines/", short: "mac", color: seriesColor(14) },
  { key: "device", label: "Gear", dir: "gear/", short: "dev", color: seriesColor(15) },
  { key: "system", label: "Systems", dir: "systems/", short: "sys", color: seriesColor(16) },
  { key: "credential", label: "Credentials", dir: "credentials/", short: "crd", color: seriesColor(17) },
  { key: "model", label: "Models", dir: "models/", short: "mdl", color: seriesColor(18) },
  { key: "model-source", label: "Model sources", dir: "model-sources/", short: "msr", color: seriesColor(19) },
  { key: "registry-snapshot", label: "Registry snapshots", dir: "registry/", short: "reg", color: seriesColor(20) },
  { key: "ingest", label: "Ingest points", dir: "ingest/", short: "ing", color: seriesColor(21) },
  { key: "capability", label: "Capabilities", dir: "capabilities/", short: "cap", color: seriesColor(22) },
  { key: "control", label: "Controls", dir: "controls/", short: "ctl", color: seriesColor(23) },
];
export const ATLAS_PALETTE: CloudPalette = makePalette(ATLAS_KINDS, "var(--slate)");
const KIND_ORDER = ATLAS_KINDS.map((k) => k.key);

/** Kinds present in the snapshot, in legend order, unknown kinds last. */
export const atlasKinds = (nodes: ReadonlyArray<{ type: string }>): string[] => presentTypes(nodes, KIND_ORDER);

/** Edge kinds that tie an asset to what it is part of; they pull hardest in the layout. */
const STRUCTURAL = ["OWNS", "SERVES", "DEPLOYED_FROM", "ROUTE", "RUNS_ON"];

/**
 * How the estate shapes the cloud: every active edge is drawn, stale edges only pull the
 * layout. Structural edges hold an asset near its owner; dependency and usage edges are loose,
 * so the kind clusters still read as clusters. Credential HOLDS edges are loosest, because one
 * credential is held by many workers and would otherwise drag them all into one knot.
 */
export const ATLAS_LAYOUT: CloudLayout = {
  // the cloud hands back the edges it was given, which buildAtlasGraph made as AtlasCloudEdge
  drawnEdges: (edges) => edges.filter((e) => !(e as Partial<AtlasCloudEdge>).stale),
  layoutEdges: (edges) => edges,
  distance: { ...Object.fromEntries(STRUCTURAL.map((k) => [k, 18])), HOLDS: 34, USES: 30, CALLS: 26, DEPENDS_ON: 26 },
  strength: { ...Object.fromEntries(STRUCTURAL.map((k) => [k, 0.22])), HOLDS: 0.025, USES: 0.05, CALLS: 0.08, DEPENDS_ON: 0.08 },
  defaultDistance: 24,
  defaultStrength: 0.1,
  quietKinds: new Set<string>(),
};

/**
 * A dot's weight from its edge count, on a log scale. Most of the estate has one or two edges and a
 * few hubs have hundreds, so Cortex's square-root scale left most assets as pinpricks; on a log
 * scale one edge already reads as a dot and the hubs still stand out. 0 edges → 0, the max → 1.
 */
export function atlasNodeWeight(links: number, maxLinks: number): number {
  if (maxLinks <= 0 || links <= 0) return 0;
  return Math.log1p(Math.min(links, maxLinks)) / Math.log1p(maxLinks);
}
/** The smallest Atlas dot's base size, so an asset with no edges still reads as part of the cloud. */
export const ATLAS_MIN_NODE_SIZE = 3.4;

/**
 * Kinds that get a cluster label in the cloud: those holding at least `share` of the estate, at
 * most `cap` of them, largest first. Two dozen labels over one cloud bury each other, and a kind
 * of three assets has no cluster to name; every kind still has its chip and its panel row.
 */
export function labelKinds(counts: Record<string, number>, share = 0.02, cap = 12): string[] {
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  if (!total) return [];
  return Object.keys(counts).filter((k) => counts[k] / total >= share)
    .sort((a, b) => counts[b] - counts[a] || a.localeCompare(b)).slice(0, cap);
}

/**
 * Each asset's map node id: its canonical key, or `key#id` for a repeat of a key already taken.
 * Canonical keys are unique in Atlas; a repeat is kept apart rather than merged.
 */
export function assetNodeKeys(assets: ReadonlyArray<{ id: number; canonical_key: string }>): Map<number, string> {
  const out = new Map<number, string>();
  const used = new Set<string>();
  for (const a of assets) {
    const key = used.has(a.canonical_key) ? `${a.canonical_key}#${a.id}` : a.canonical_key;
    used.add(key);
    out.set(a.id, key);
  }
  return out;
}

/** The asset a map node id names (see assetNodeKeys), or null. */
export function assetForKey<A extends { id: number; canonical_key: string }>(assets: A[], key: string | null): A | null {
  if (!key) return null;
  const keys = assetNodeKeys(assets);
  return assets.find((a) => keys.get(a.id) === key) ?? null;
}

/**
 * The cloud's graph from the snapshot rows. Every asset becomes a node (none capped), keyed by
 * its canonical key; an edge whose end is not an asset is dropped and counted. A node's size is
 * its edge count, and its tags are the collectors that saw it, so sources form lobes inside a kind.
 */
export function buildAtlasGraph(assets: AtlasAsset[], edges: AtlasEdgeRow[], observations: AtlasObservation[]): AtlasMapGraph {
  const idToKey = assetNodeKeys(assets);
  const sourcesById = new Map<number, AtlasSource[]>();
  for (const o of observations) {
    if (!idToKey.has(o.asset_id)) continue;
    const list = sourcesById.get(o.asset_id) ?? [];
    list.push({ collector: o.collector, fresh: o.fresh === 1, lastSeen: o.last_seen });
    sourcesById.set(o.asset_id, list);
  }
  const outEdges: AtlasCloudEdge[] = [];
  const degree = new Map<string, number>();
  let dropped = 0;
  for (const e of edges) {
    const s = idToKey.get(e.src), t = idToKey.get(e.dst);
    if (!s || !t) { dropped++; continue; }
    outEdges.push({ source: s, target: t, kind: e.kind, stale: e.status !== "active" });
    if (s === t) continue;
    degree.set(s, (degree.get(s) ?? 0) + 1);
    degree.set(t, (degree.get(t) ?? 0) + 1);
  }
  const nodes: AtlasNode[] = assets.map((a) => {
    const key = idToKey.get(a.id)!;
    const sources = (sourcesById.get(a.id) ?? []).sort((x, y) => Number(y.fresh) - Number(x.fresh) || x.collector.localeCompare(y.collector));
    return {
      id: key, key, title: a.display_name || a.canonical_key, type: a.kind, status: a.status,
      firstSeen: a.first_observed_at, lastSeen: a.last_observed_at, sources,
      tags: sources.map((s) => s.collector), backlinkCount: degree.get(key) ?? 0,
    };
  });
  return { nodes, edges: outEdges, droppedEdges: dropped };
}

/** Nodes ranked for labels, hubs and search: most connected first, then by key. */
export function rankNodes(nodes: AtlasNode[]): AtlasNode[] {
  return [...nodes].sort((a, b) => b.backlinkCount - a.backlinkCount || a.key.localeCompare(b.key));
}

/** Short HUD code per asset ("wkr:0007"): kind code plus rank by edge count within its kind. */
export function atlasCodes(byRank: AtlasNode[]): Map<string, string> {
  const seen = new Map<string, number>();
  const out = new Map<string, string>();
  for (const n of byRank) {
    const i = (seen.get(n.type) ?? 0) + 1;
    seen.set(n.type, i);
    out.set(n.id, `${ATLAS_PALETTE.byKey[n.type]?.short ?? n.type.slice(0, 3)}:${String(i).padStart(4, "0")}`);
  }
  return out;
}

/**
 * Search (ISC-489): every asset whose key, name or kind (its code or its label) contains the
 * query, case-insensitive, in the order given. Under two characters matches nothing, so a single
 * keystroke never lights the cloud.
 */
export function atlasSearch(nodes: AtlasNode[], q: string): AtlasNode[] {
  const s = q.trim().toLowerCase();
  if (s.length < 2) return [];
  return nodes.filter((n) =>
    n.key.toLowerCase().includes(s) || n.title.toLowerCase().includes(s) ||
    n.type.toLowerCase().includes(s) || kindLabel(ATLAS_PALETTE, n.type).toLowerCase().includes(s));
}

/** One link of a focused asset, as its card and Connections panel list it. */
export interface AtlasLink { id: string; kind: string; dir: "out" | "in"; stale: boolean }

/**
 * Every direct link of an asset across every edge kind, one row per neighbour (the first edge
 * seen names it, active before stale), most connected neighbour first.
 */
export function linksOf(focus: string, edges: AtlasCloudEdge[], degreeOf: (id: string) => number): AtlasLink[] {
  const byId = new Map<string, AtlasLink>();
  for (const e of edges) {
    if (e.source === e.target) continue;
    const other = e.source === focus ? e.target : e.target === focus ? e.source : null;
    if (!other) continue;
    const row: AtlasLink = { id: other, kind: e.kind, dir: e.source === focus ? "out" : "in", stale: e.stale };
    const have = byId.get(other);
    if (!have || (have.stale && !e.stale)) byId.set(other, row);
  }
  return [...byId.values()].sort((a, b) => Number(a.stale) - Number(b.stale) || degreeOf(b.id) - degreeOf(a.id) || a.id.localeCompare(b.id));
}

export interface AtlasStats {
  kindCounts: Record<string, number>;
  /** Edge kind → count, every status. */
  edgeKindCounts: Record<string, number>;
  /** Edge kinds by count, largest first. */
  edgeKinds: string[];
  staleEdges: number;
  /** Collector → assets it has seen. */
  sourceCounts: Record<string, number>;
  /** Kind × collector, the eight busiest collectors. */
  matrix: CloudMatrix;
  hubs: AtlasNode[];
}

/** Every figure the Atlas instrument panels draw, from the snapshot alone. */
export function atlasStats(g: AtlasMapGraph, byRank: AtlasNode[], opts: { sourceCols?: number; hubN?: number } = {}): AtlasStats {
  const sourceCols = opts.sourceCols ?? 8;
  const hubN = opts.hubN ?? 40;
  const kindCounts: Record<string, number> = {};
  for (const n of g.nodes) kindCounts[n.type] = (kindCounts[n.type] ?? 0) + 1;
  const edgeKindCounts: Record<string, number> = {};
  let staleEdges = 0;
  for (const e of g.edges) { edgeKindCounts[e.kind] = (edgeKindCounts[e.kind] ?? 0) + 1; if (e.stale) staleEdges++; }
  const edgeKinds = Object.keys(edgeKindCounts).sort((a, b) => edgeKindCounts[b] - edgeKindCounts[a] || a.localeCompare(b));
  const sourceCounts: Record<string, number> = {};
  for (const n of g.nodes) for (const c of new Set(n.tags)) sourceCounts[c] = (sourceCounts[c] ?? 0) + 1;
  const cols = Object.keys(sourceCounts).sort((a, b) => sourceCounts[b] - sourceCounts[a] || a.localeCompare(b)).slice(0, sourceCols);
  const types = atlasKinds(g.nodes);
  const colIdx = new Map(cols.map((c, i) => [c, i]));
  const rowIdx = new Map(types.map((t, i) => [t, i]));
  const cells = types.map(() => cols.map(() => 0));
  for (const n of g.nodes) {
    const r = rowIdx.get(n.type);
    if (r === undefined) continue;
    for (const c of new Set(n.tags)) { const j = colIdx.get(c); if (j !== undefined) cells[r][j]++; }
  }
  const max = Math.max(1, ...cells.flat());
  return { kindCounts, edgeKindCounts, edgeKinds, staleEdges, sourceCounts, matrix: { types, themes: cols, cells, max }, hubs: byRank.slice(0, hubN) };
}
