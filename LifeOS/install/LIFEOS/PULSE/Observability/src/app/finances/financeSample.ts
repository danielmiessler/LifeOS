"use client";
/**
 * The finances source's Sample tag while /finances is drawn from its shipped sample (Pulse ISA F67), handed down every tab
 * so each card says in its own header that it is a sample. The page draws the one full mark (tag and action) in its header.
 */
import { createContext, useContext } from "react";
import type { SampleTag } from "@/lib/samples";

export const FinanceSampleContext = createContext<SampleTag | null>(null);

/** The finances sample's tag, or null while the page draws the reader's own numbers. */
export function useFinanceSample(): SampleTag | null {
  return useContext(FinanceSampleContext);
}
