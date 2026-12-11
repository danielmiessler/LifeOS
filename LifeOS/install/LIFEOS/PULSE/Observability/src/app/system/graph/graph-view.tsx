// The /system/graph page's reading of one /api/wiki/graph answer (Pulse ISA F67). The graph always carries the
// documentation that ships, which is real on every install. When memory was never set up, the dashboard fills the
// graph's `memory` part from the shipped sample: its invented notes and links arrive in `knowledge` and draw beside the
// documentation, the heading counts the reader's own nodes apart from the sample's, and the sample's notes open nothing.
import { Network } from "lucide-react";
import SampleMark from "@/components/SampleMark";
import { KNOWLEDGE_CATEGORIES } from "@/components/wiki/KnowledgeGraph";
import { partSample, type SampleTag } from "@/lib/samples";

/** The one route the page reads; named here, beside the reading that marks its sample. */
export const GRAPH_ROUTE = "/api/wiki/graph";

export interface GraphNode { id: string; title: string; category: string; quality?: number; backlinkCount: number }
export interface GraphEdge { source: string; target: string }
export interface GraphData { nodes: GraphNode[]; edges: GraphEdge[]; knowledge?: { nodes: GraphNode[]; edges: GraphEdge[] } | null }

export interface GraphView {
  /** Everything the canvas draws: the reader's own nodes, then the sample's when memory was never set up. */
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** The reader's own census: documentation and notes, never the sample's. */
  own: { nodes: number; edges: number };
  sample: SampleTag | null;
  /** The sample's node ids, which open nothing when clicked. */
  sampleIds: ReadonlySet<string>;
}

/** The graph to draw from one answer. Pure. */
export function graphView(data: GraphData): GraphView {
  const sample = partSample(data, "memory");
  const extra = sample && data.knowledge ? data.knowledge : { nodes: [], edges: [] };
  const ownIds = new Set(data.nodes.map((n) => n.id));
  // A sample note never shadows a page of the reader's own that happens to share its slug.
  const nodes = extra.nodes.filter((n) => !ownIds.has(n.id));
  const sampleIds = new Set(nodes.map((n) => n.id));
  const edges = extra.edges.filter((e) => sampleIds.has(e.source) && sampleIds.has(e.target));
  return {
    nodes: [...data.nodes, ...nodes],
    edges: [...data.edges, ...edges],
    own: { nodes: data.nodes.length, edges: data.edges.length },
    sample,
    sampleIds,
  };
}

/** The heading: title, the reader's own census, the sample's under its mark, and the legend of the clusters drawn. */
export function GraphHeader({ view }: { view: GraphView }) {
  const extra = view.nodes.length - view.own.nodes;
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2 px-4 sm:px-6 pt-4 pb-3 border-b border-line-1 shrink-0">
      <Network className="w-4 h-4 text-pewter self-center" strokeWidth={1.6} />
      <h1 className="font-sans text-[17px] leading-[22px] font-bold text-halo">Knowledge graph</h1>
      <span className="font-mono text-[12.5px] text-pewter">
        {view.own.nodes} nodes · {view.own.edges} edges
      </span>
      {view.sample && (
        <>
          <span className="font-mono text-[12.5px] text-pewter">+ {extra} sample notes</span>
          <SampleMark sample={view.sample} className="self-center" />
        </>
      )}

      {/* Legend — dot colors are the graph node color scale (intentional) */}
      <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
        {KNOWLEDGE_CATEGORIES.filter((c) => view.nodes.some((n) => n.category === c.key)).map((item) => (
          <span key={item.label} className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ash whitespace-nowrap">
            <span aria-hidden className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: item.color }} />
            {item.label}
          </span>
        ))}
      </div>
    </div>
  );
}
