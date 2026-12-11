"use client";

/**
 * The small Sample mark each /router section carries in its own header when the page draws the shipped sample (Pulse ISA
 * F67): the view provides it once, and every section header reads it, so no section has to be told it is a sample.
 */
import { createContext, useContext, type ReactNode } from "react";

export const RouterSampleChip = createContext<ReactNode>(null);

/** The mark beside a section's title, or nothing on the reader's own data. */
export function SectionMark() {
  const mark = useContext(RouterSampleChip);
  return mark ? <span className="inline-flex shrink-0 items-center">{mark}</span> : null;
}
