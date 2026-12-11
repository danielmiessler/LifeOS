"use client";

/**
 * The small mark in the header of a card drawn from shipped sample data (Pulse ISA F67, ISC-1325): the word "Sample" and
 * nothing else. The page's one make-it-yours action is its SampleMark, drawn once per page, so a card says it is a sample
 * without repeating that action beside every card. It carries `data-sampled`, the calm-sample scope (globals.css).
 *
 * With observer mode on (Pulse ISA F73) it reads "Example data", as an observer stand-in's SampleMark does (ISC-1446): what
 * the card draws is invented either way, and it offers no action.
 */
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { OBSERVER_LABEL } from "../../../samples/overlay";

export default function SampleChip({ className }: { className?: string }) {
  const { observerMode } = useObserverMode();
  return (
    <span
      data-sample-chip
      data-sampled=""
      {...(observerMode ? { "data-observer-standin": "" } : {})}
      title={observerMode ? "Example data: observer mode is on, so the real values stay hidden." : "Invented sample data. None of it is yours."}
      className={"inline-flex items-center gap-1.5 rounded-full border border-[color:var(--line-2)] px-2 py-[1px] text-[11.5px] font-semibold uppercase tracking-[0.06em] text-ash whitespace-nowrap " + (className ?? "")}
    >
      <span aria-hidden className={"w-[5px] h-[5px] rounded-full shrink-0 " + (observerMode ? "bg-[color:var(--hand)]" : "bg-[color:var(--pewter)]")} />
      {observerMode ? OBSERVER_LABEL : "Sample"}
    </span>
  );
}
