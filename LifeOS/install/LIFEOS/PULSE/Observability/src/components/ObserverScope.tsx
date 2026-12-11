"use client";

import { useObserverMode } from "@/contexts/ObserverModeContext";
import { OBSERVER_LABEL } from "../../../samples/overlay";

/**
 * Observer mode's page-wide mark (Pulse ISA F73, ISC-1446). While the daemon's answers confirm projection, one opaque line
 * under the header says that example data stands in for what was withheld, beside the "Example data" marks on each
 * stand-in. It sits in the page's flow, so it takes its own space and never covers content at any width; on a phone it
 * is the short form. Nothing here hides anything: the daemon withholds, apiFetch fills, and the cover over the main pane
 * is a class ObserverModeContext sets while projection is unconfirmed or a flip reloads the page.
 */
export default function ObserverScope() {
  const { observerMode, confirmed } = useObserverMode();
  if (!observerMode || !confirmed) return null;
  return (
    <div
      data-observer-mark=""
      role="status"
      className="relative z-40 w-full px-4 py-1 text-center text-[11.5px] leading-[18px] tracking-[0.1em] font-semibold uppercase whitespace-nowrap overflow-hidden text-ellipsis"
      style={{ background: "var(--abyss)", borderBottom: "1px solid color-mix(in srgb, var(--hand) 35%, var(--abyss))", color: "var(--hand)" }}
    >
      <span className="sm:hidden">Observer mode · {OBSERVER_LABEL}</span>
      <span className="hidden sm:inline">Observer mode · {OBSERVER_LABEL} stands in for private values</span>
    </div>
  );
}
