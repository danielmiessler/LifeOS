/**
 * The `atlas` slice's live side (Census ISA F10, ISC-47): what `Replay.ts compare things-atlas`
 * diffs the things fold against, and the one mapping Atlas's writer (ATLAS/Observe.ts) uses to turn
 * an Atlas asset into an observed RES.
 *
 * The slice covers several GENERA kinds at once (every kind ATLAS_KIND_MAP names), so its name is
 * `atlas`, not a kind; it declares the kinds it covers in `kinds`.
 *
 * Mapping, the same as the resolver's atlas adapter (Census/sources/atlas.ts):
 *  - kind: ATLAS_KIND_MAP; a `skip` mapping is a named decision and writes nothing.
 *  - id: `<RES kind>:<canonical key>` with a leading `<atlas kind>:` or `<RES kind>:` taken off.
 *  - state: Atlas's status read through atlasState (active, stale, expired, or the kind's state in
 *    the same bucket).
 *  - title: the asset's display name.
 *  - data: `atlas_kind`, `species` when the mapping names one, and for a credential only its
 *    `vendor` and `tier`. No other attr is copied: attrs stay in the graph, and a credential RES
 *    never carries more than its name, vendor and tier, never a value.
 *
 * Atlas keeps no database of its own (Atlas ISA F7): its graph is this slice's `extra` fold over the
 * subject-less `asset`, `edge` and `sync` rows Atlas writes (ATLAS/Graph.ts), and every Atlas query
 * reads that fold incrementally from the slice's checkpoint. So the compare checks the two things
 * that can still disagree, both against the cold rebuild compareDef folds from the whole record:
 *
 *  - `assets`: the RES the `observe` stream's subject rows folded to (minus those the writer marked
 *    `data.absent`) against the RES Atlas's graph maps to. They disagree when a RES row was refused
 *    or withheld, or a graph row landed without its RES row.
 *  - `graph`: the cold fold's graph against the checkpointed graph Atlas reads, every asset and edge
 *    with its attrs, observations and derived last time, and each collector's run totals. They
 *    disagree when the incremental read drifted from the record.
 *
 * Every asset is in `graph`, including the kinds ATLAS_KIND_MAP skips and the keys the subject guard
 * refuses: neither is a RES, and both are still part of the graph.
 *
 * This file imports only types from views/things.ts: the things view imports the live sources
 * while it loads, so a runtime import back would be a cycle; live() loads it when it runs.
 *
 * @version 2.0.0.0
 */
import { invariant } from "../../TOOLS/Invariant";
import { ATLAS_KIND_MAP, validSubject } from "../genera";
import { ATLAS_RES_KINDS, atlasState } from "../sources/atlas";
import { foldGraphRow, initGraph, renderGraph, type Attrs, type GraphState, type GraphView } from "../estate/Graph";
import type { LiveSource, ThingsState, ThingsView } from "../../REPLAY/views/things";

/** One Atlas asset as the mapping reads it. */
export interface AtlasAsset {
  kind: string;
  canonical_key: string;
  display_name: string;
  status: string;
  /** The asset's attrs, as an object or as JSON text. */
  attrs: Attrs | string;
}

/** An asset as an observed RES: the fields an observe row carries and the slice compares. */
export interface ObservedRes {
  id: string;
  kind: string;
  title: string;
  state: string;
  data: Record<string, unknown>;
}

export type AtlasMapResult = { res: ObservedRes } | { skip: string } | { unmapped: string };

/** The only attrs a credential RES carries (its name is the title). */
export const CREDENTIAL_FIELDS = ["vendor", "tier"] as const;

/** `<kind>:<key>` for an asset: the canonical key with a leading atlas-kind or RES-kind prefix taken off. */
export function atlasId(atlasKind: string, resKind: string, canonical: string): string {
  let key = canonical;
  for (const prefix of [`${atlasKind}:`, `${resKind}:`]) {
    if (key.startsWith(prefix) && key.length > prefix.length) {
      key = key.slice(prefix.length);
      break;
    }
  }
  // A hostname with capitals (a Mac on its default name) is outside the lowercase `machine` grammar:
  // key machines in lowercase; the canonical key stays the atlas: alias. Public issue #2852, @bnkath2o.
  if (resKind === "machine") key = key.toLowerCase();
  return `${resKind}:${key}`;
}

function parseAttrs(raw: Attrs | string): Record<string, unknown> {
  if (typeof raw !== "string") return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** One Atlas asset as an observed RES, a named skip, or an unmapped record with its reason. */
export function mapAsset(a: AtlasAsset): AtlasMapResult {
  const m = Object.hasOwn(ATLAS_KIND_MAP, a.kind) ? ATLAS_KIND_MAP[a.kind] : undefined;
  if (!m) return { unmapped: `atlas kind "${a.kind}" has no mapping in ATLAS_KIND_MAP` };
  if ("skip" in m) return { skip: m.skip };
  const id = atlasId(a.kind, m.kind, a.canonical_key);
  const bad = validSubject(id);
  if (bad) return { unmapped: bad };
  const state = atlasState(m.kind, a.status);
  if (state === null) return { unmapped: `${m.kind} has no state for atlas status "${a.status}"` };
  const data: Record<string, unknown> = { atlas_kind: a.kind };
  if (m.species) data.species = m.species;
  if (m.kind === "credential") {
    const attrs = parseAttrs(a.attrs);
    for (const f of CREDENTIAL_FIELDS) if (typeof attrs[f] === "string" && attrs[f]) data[f] = attrs[f];
  }
  return { res: { id, kind: m.kind, title: a.display_name || id.slice(m.kind.length + 1), state, data } };
}

export interface AtlasRead {
  res: Map<string, ObservedRes>;
  skipped: number;
  unmapped: number;
}

/** Map every asset of an Atlas graph. Two assets mapping to one id keep the first (by canonical key) and count the second unmapped. */
export function mapGraphAssets(graph: GraphState): AtlasRead {
  invariant(!!graph && graph.v === 1 && typeof graph.assets === "object", "atlas slice: mapGraphAssets needs a v1 graph state");
  const out: AtlasRead = { res: new Map(), skipped: 0, unmapped: 0 };
  for (const key of Object.keys(graph.assets).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const a = graph.assets[key]!;
    const m = mapAsset({ kind: a.kind, canonical_key: key, display_name: a.name, status: a.status, attrs: a.attrs });
    if ("skip" in m) out.skipped++;
    else if ("unmapped" in m) out.unmapped++;
    else if (out.res.has(m.res.id)) out.unmapped++;
    else out.res.set(m.res.id, m.res);
  }
  return out;
}

export interface AtlasSlice {
  assets: Record<string, { kind: string; title: string; state: string; data: Record<string, unknown> }>;
  graph: GraphView;
}

function resOf(entries: Iterable<ObservedRes>): AtlasSlice["assets"] {
  const assets: AtlasSlice["assets"] = {};
  for (const r of [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    assets[r.id] = { kind: r.kind, title: r.title, state: r.state, data: r.data };
  }
  return assets;
}

/** The record side: Atlas's observed RES in the things view, minus those marked absent, and the graph fold. */
export function projectAtlas(view: ThingsView, state?: Pick<ThingsState, "ext">): AtlasSlice {
  const out: ObservedRes[] = [];
  for (const r of Object.values(view.res)) {
    const d = r.data ?? {};
    if (typeof d.atlas_kind !== "string" || d.absent === true) continue;
    out.push({ id: r.id, kind: r.kind, title: r.title, state: r.state ?? "", data: { ...d } });
  }
  return { assets: resOf(out), graph: renderGraph(state?.ext as GraphState | undefined) };
}

/** Atlas's own side: the graph as Atlas reads it (the slice's checkpoint, read forward), and the RES that graph maps to. */
export function graphSide(graph: GraphState | undefined): AtlasSlice {
  const g = graph ?? initGraph();
  return { assets: resOf(mapGraphAssets(g).res.values()), graph: renderGraph(g) };
}

export interface AtlasSourceOptions {
  /** The record (default replayDir()). */
  recordDir?: string;
  /** Where the slice's checkpoint lives (default viewsDir()). */
  outDir?: string;
}

/** The atlas slice (tests pass a temp record and views dir). */
export function atlasSource(opts: AtlasSourceOptions = {}): LiveSource & { kinds: readonly string[] } {
  const src: LiveSource & { kinds: readonly string[] } = {
    kind: "atlas",
    kinds: ATLAS_RES_KINDS,
    // Atlas writes only the observe stream; the slice folds nothing else.
    streams: ["observe"],
    project: (view: ThingsView, state: ThingsState) => projectAtlas(view, state),
    live: async () => {
      const { sliceView } = await import("../../REPLAY/views/things");
      const { readViewDef } = await import("../../REPLAY/lib/views");
      const read = readViewDef(sliceView(src), { recordDir: opts.recordDir, outDir: opts.outDir });
      return graphSide(read.state.ext as GraphState | undefined);
    },
    extra: { init: initGraph, fold: (ext, row) => foldGraphRow(ext as GraphState, row as { kind?: string; subject?: unknown; data: unknown; ts?: unknown }) },
  };
  return src;
}

export default atlasSource();
