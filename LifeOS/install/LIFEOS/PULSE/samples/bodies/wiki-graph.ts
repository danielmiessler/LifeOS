/**
 * The wiki-graph source's sample (Pulse ISA F67): the memory part of the /api/wiki/graph answer, for an install with no
 * note of its own yet. The graph also carries the documentation that ships, which is real on every install, so the
 * sample fills one field, `knowledge`, with the notes and links the page lays beside the documentation nodes. They are
 * the cortex sample's invented notes (people, companies, ideas, books, research, work, lessons and wisdom) and its
 * declared and wikilink edges, so a sampled /system/graph and /memory/graph draw the same memory.
 *
 * The graph is the same on every draw.
 */
import { routes as cortex } from "./cortex";

interface CortexNode { id: string; title: string; category: string; backlinkCount: number }
interface CortexEdge { source: string; target: string; kind: string }

function memory(now: Date): Record<string, unknown> {
  const graph = cortex["/api/memory/graph"](now) as { nodes: CortexNode[]; edges: CortexEdge[] };
  // Shared-tag edges are the memory graph's own grouping, not links a note makes, so the wiki graph leaves them out.
  const edges = graph.edges.filter((e) => e.kind !== "tag").map((e) => ({ source: e.source, target: e.target }));
  const nodes = graph.nodes.map((n) => ({ id: n.id, title: n.title, category: n.category, backlinkCount: n.backlinkCount }));
  return { knowledge: { nodes, edges } };
}

export const parts = {
  "/api/wiki/graph": { memory },
};
