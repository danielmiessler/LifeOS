"use client";

/**
 * The observer-mode error boundary (Pulse ISA F73, ISC-1470). While observer mode is on, the daemon withholds whatever the
 * policy does not serve, so a page can meet an answer shaped unlike the one it was written for. A section that throws then
 * draws one opaque placeholder, "Hidden while observer mode is on", in its own place, and the rest of the page keeps
 * drawing: never the framework's "Application error", and never the error's text on screen (it may hold a value).
 *
 * With observer mode off the boundary rethrows, so a real bug surfaces exactly as before. It wraps every page's main
 * content (layout.tsx) and every Region section (atlasMarks.tsx), and resets when the page changes.
 */
import { Component, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { useObserverMode } from "@/contexts/ObserverModeContext";

export const OBSERVER_CAUGHT_TEXT = "Hidden while observer mode is on";

type Variant = "page" | "section";

/** What a caught section draws: a fixed line on an opaque block, nothing from the error or the data. */
export function ObserverCaught({ variant }: { variant: Variant }) {
  return (
    <div
      data-observer-caught={variant}
      role="img"
      aria-label={OBSERVER_CAUGHT_TEXT}
      className={"flex items-center justify-center rounded-md bg-[color:var(--surface-3)] border border-[color:var(--line-2)] text-[13px] font-semibold text-pewter " + (variant === "page" ? "min-h-[40vh] m-6" : "min-h-[88px]")}
    >
      {OBSERVER_CAUGHT_TEXT}
    </div>
  );
}

interface CatchProps { observer: boolean; variant: Variant; children: ReactNode }

/** The boundary itself. Exported for its test; pages use ObserverBoundary. */
export class ObserverCatch extends Component<CatchProps, { error: unknown }> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error: error ?? new Error("render failed") };
  }

  componentDidCatch(error: unknown): void {
    // The console, never the page: the message may name a withheld value's place but stays off the stream.
    if (this.props.observer) console.error("[observer] a " + this.props.variant + " could not draw with observer mode on; it shows a placeholder", error);
  }

  render(): ReactNode {
    if (this.state.error) {
      if (!this.props.observer) throw this.state.error;
      return <ObserverCaught variant={this.props.variant} />;
    }
    return this.props.children;
  }
}

/** Wrap content so an exception under observer mode draws the placeholder; keyed by the page so a new page starts clean. */
export default function ObserverBoundary({ variant = "section", children }: { variant?: Variant; children: ReactNode }) {
  const { observerMode } = useObserverMode();
  const pathname = usePathname();
  return <ObserverCatch key={pathname ?? ""} observer={observerMode} variant={variant}>{children}</ObserverCatch>;
}
