"use client";

/**
 * A page's one Sample notice set apart from its header figures (Pulse ISA F67, ISC-1325). On a page whose title band
 * already holds a row of stats, the full SampleMark (the tag and the one make-it-yours action) lost itself among them;
 * here it stands on its own calm strip under the header with one plain sentence saying the figures are invented. Cards
 * below carry only the small SampleChip in their headers, so the action is offered once per page.
 */
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";

export default function SampleStrip({ sample, note, className }: { sample: SampleTag | null; note: string; className?: string }) {
  if (!sample) return null;
  return (
    <div
      data-sample-strip={sample.part ?? sample.source}
      className={"flex flex-wrap items-center gap-x-5 gap-y-2 min-w-0 rounded-lg px-4 py-2.5 " + (className ?? "")}
      style={{ background: "color-mix(in srgb, var(--abyss) 78%, transparent)", boxShadow: "inset 0 0 0 1px var(--line-2)" }}
    >
      <SampleMark sample={sample} />
      <span className="flex-1 basis-[260px] min-w-0 text-[13.5px] leading-snug text-ash">{note}</span>
    </div>
  );
}
