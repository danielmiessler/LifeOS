"use client";
/**
 * The health source's Sample tag while /health is drawn from its shipped sample (Pulse ISA F67), handed down every tab so
 * each card says in its own header that it is a sample. The page draws the one full mark (tag and action) in its header.
 */
import { createContext, useContext } from "react";
import type { SampleTag } from "@/lib/samples";

export const HealthSampleContext = createContext<SampleTag | null>(null);

/** The health sample's tag, or null while the page draws the reader's own data. */
export function useHealthSample(): SampleTag | null {
  return useContext(HealthSampleContext);
}
