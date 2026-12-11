"use client";

import { useMemo } from "react";
import { useApi } from "@/lib/api";
import { useRouter } from "next/navigation";
import { wikiPageUrl } from "@/lib/wiki-links";
import KnowledgeGraph from "@/components/wiki/KnowledgeGraph";
import { PageShell } from "@/components/ui/chrome";
import { GRAPH_ROUTE, GraphHeader, graphView, type GraphData } from "./graph-view";

// The legend is the canvas's own category list (KnowledgeGraph.tsx KNOWLEDGE_CATEGORIES), shown for the
// categories this graph holds, largest first, so every cluster on the field has its colour named here.
// A memory never set up draws the shipped sample's notes beside the documentation, under the Sample mark (graph-view.tsx).

export default function GraphPage() {
  const router = useRouter();

  const { data, isLoading, isError } = useApi<GraphData>(GRAPH_ROUTE, { staleTime: 60_000 });
  const view = useMemo(() => (data ? graphView(data) : null), [data]);

  const handleNodeClick = (slug: string, category: string) => {
    // A sample note has no page to open.
    if (view?.sampleIds.has(slug)) return;
    router.push(wikiPageUrl(category, slug));
  };

  if (isError) {
    return (
      <div className="flex items-center justify-center min-h-[320px] px-6 text-center">
        <div className="text-[14px] font-semibold text-ash">The knowledge graph could not be read right now.</div>
      </div>
    );
  }

  if (isLoading || !view) {
    return (
      <div className="flex items-center justify-center min-h-[320px]">
        <div className="text-[14px] font-semibold text-ash">
          Loading graph...
        </div>
      </div>
    );
  }

  return (
    // Halo: the page is one viewport tall, which is exactly the floor the app's main element sets, so the
    // graph fills the frame to its foot and leaves no empty band under it; the window scrolls.
    <PageShell fullBleed className="h-screen min-h-[480px]">
      {/* Heading: Jura title with the mono census on its baseline, legend on the right */}
      <GraphHeader view={view} />

      {/* Graph */}
      <div className="flex-1 overflow-hidden">
        <KnowledgeGraph
          nodes={view.nodes}
          edges={view.edges}
          onNodeClick={handleNodeClick}
        />
      </div>
    </PageShell>
  );
}
