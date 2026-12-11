"use client";

// Cortex cloud: the whole memory graph drawn by the shared graph cloud (Pulse ISA F10, F13).
// The renderer lives in src/components/cloud/GraphCloud.tsx so /atlas draws with the same
// one; this binding hands it Cortex's types, palette, edge layout and words.
import GraphCloud, { type GraphCloudProps } from "../../../components/cloud/GraphCloud";
import { makePalette } from "../../../components/cloud/cloud-core";
import { CORTEX_LAYOUT, FALLBACK_COLOR, TYPES, type MemGraph } from "./cloud-model";

export type CortexCloudProps = Omit<GraphCloudProps, "graph" | "palette" | "layout" | "labels" | "layoutKey"> & { graph: MemGraph };

// Halo: no all-caps words. The name feeds the status line (lower-cased there) and the
// watermark, which the Cortex page hides (see CLOUD_HALO_CSS in ./page.tsx).
const LABELS = { name: "Cortex", noun: "records", cluster: "type" } as const;

/**
 * The cloud names each cluster from its palette's folder field; Cortex hands it the type's name in words there, so the
 * cloud reads "People" and "Books", never the folder "people/" (Pulse ISA F67 wave 9).
 */
export const CORTEX_CLOUD_PALETTE = makePalette(TYPES.map((t) => ({ ...t, dir: t.label })), FALLBACK_COLOR);

export default function CortexCloud(props: CortexCloudProps) {
  return <GraphCloud {...props} palette={CORTEX_CLOUD_PALETTE} layout={CORTEX_LAYOUT} labels={LABELS} layoutKey="cortex-layout-v2" />;
}
